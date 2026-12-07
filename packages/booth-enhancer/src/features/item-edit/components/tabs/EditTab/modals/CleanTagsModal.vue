<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import type { ItemEditAPI } from '../../../../../../api/item-edit';
import {
  formatHeat,
  getTagHeat,
  getTagHeatTitle,
  heatLevel,
  normalizeTag,
  refreshTagHeat,
  TAG_LIMIT,
  tagHeatVersion,
  uniqueTags,
} from '../../../../../../utils/tagHeat';
import { icons, withSize } from '../../../ui/icons';
import Modal from '../../../ui/Modal.vue';
import { toast } from '../../../ui/Toast';

const props = withDefaults(defineProps<{
  show: boolean;
  api: ItemEditAPI;
  pageTags: string[];
  protectedTags: string[];
  suggestedCount?: number;
}>(), {
  suggestedCount: 0,
});

const emit = defineEmits<{
  close: [];
}>();

const AUTO_REFRESH_LIMIT = 60;

const selectedKeys = ref<Set<string>>(new Set());
const freeSlotsInput = ref(5);
const hasManualSelection = ref(false);
const autoRefreshing = ref(false);
const manualRefreshing = ref(false);
const refreshDone = ref(0);
const refreshTotal = ref(0);
const removing = ref(false);

let refreshController: AbortController | null = null;

// 按热度从低到高排序，未知热度排最后（与 compareTagHeat 降序且未知=-1 语义不同，故单独定义）
function compareTagHeatAscUnknownLast(a: string, b: string): number {
  const heatA = getTagHeat(a)?.count;
  const heatB = getTagHeat(b)?.count;
  if (heatA === undefined && heatB === undefined) return 0;
  if (heatA === undefined) return 1;
  if (heatB === undefined) return -1;
  return heatA - heatB;
}

const protectedKeySet = computed(() => new Set(
  props.protectedTags.map(normalizeTag).filter(Boolean),
));

const uniquePageTags = computed(() => uniqueTags(props.pageTags));

const rows = computed(() => {
  void tagHeatVersion.value;
  return [...uniquePageTags.value]
    .sort(compareTagHeatAscUnknownLast)
    .map(tag => {
      const key = normalizeTag(tag);
      const heat = getTagHeat(tag);
      return {
        tag,
        key,
        heat,
        count: heat ? formatHeat(heat.count) : undefined,
        level: heat ? heatLevel(heat.count) : 'unknown',
        stale: heat?.stale,
        title: getTagHeatTitle(tag) ?? '暂无热度数据，可点击上方刷新热度',
        isProtected: protectedKeySet.value.has(key),
      };
    });
});

const knownHeatCount = computed(() => rows.value.filter(row => row.heat !== null).length);
const eligibleColdestRows = computed(() => rows.value.filter(row => row.heat !== null && !row.isProtected));
const nonProtectedRows = computed(() => rows.value.filter(row => !row.isProtected));

const selectedRows = computed(() => rows.value.filter(row => selectedKeys.value.has(row.key)));
const selectedTags = computed(() => selectedRows.value.map(row => row.tag));
const selectedCount = computed(() => selectedRows.value.length);
const selectedProtectedCount = computed(() => selectedRows.value.filter(row => row.isProtected).length);

const removedPageTagCount = computed(() => props.pageTags.filter(
  tag => selectedKeys.value.has(normalizeTag(tag)),
).length);
const afterPageCount = computed(() => Math.max(0, props.pageTags.length - removedPageTagCount.value));

const capacityBars = computed(() => {
  const kept = Math.min(100, (afterPageCount.value / TAG_LIMIT) * 100);
  const removingWidth = Math.min(100 - kept, (removedPageTagCount.value / TAG_LIMIT) * 100);
  return { kept, removing: removingWidth };
});

const refreshing = computed(() => autoRefreshing.value || manualRefreshing.value);
const refreshPercent = computed(() => (
  refreshTotal.value > 0 ? Math.min(100, Math.round((refreshDone.value / refreshTotal.value) * 100)) : 0
));

const maxStepCount = computed(() => Math.max(
  1,
  eligibleColdestRows.value.length || nonProtectedRows.value.length || rows.value.length,
));

const allNonProtectedSelected = computed(() => (
  nonProtectedRows.value.length > 0
  && nonProtectedRows.value.every(row => selectedKeys.value.has(row.key))
));

const quickSelectDisabled = computed(() => eligibleColdestRows.value.length === 0 || removing.value);
const quickSelectTitle = computed(() => {
  if (!rows.value.length) return '当前页面暂无标签';
  if (!eligibleColdestRows.value.length) {
    return knownHeatCount.value === 0
      ? '暂无已知热度标签，请先等待或点击刷新热度'
      : '已知热度的标签均为待应用标签，请手动勾选';
  }
  const actual = Math.min(freeSlotsInput.value, eligibleColdestRows.value.length);
  return `自动勾选热度最低的 ${actual} 个非待应用标签`;
});

function clampStepCount(value: number): number {
  const parsed = Number.isFinite(value) ? Math.floor(value) : 1;
  return Math.max(1, Math.min(maxStepCount.value, parsed));
}

function selectColdest(count: number, markManual = true): void {
  const target = Math.max(0, Math.min(count, eligibleColdestRows.value.length));
  selectedKeys.value = new Set(eligibleColdestRows.value.slice(0, target).map(row => row.key));
  if (markManual) hasManualSelection.value = true;
}

function stepFreeCount(delta: number): void {
  if (quickSelectDisabled.value) return;
  freeSlotsInput.value = clampStepCount(freeSlotsInput.value + delta);
  selectColdest(freeSlotsInput.value, true);
}

function handleFreeInput(event: Event): void {
  const raw = (event.target as HTMLInputElement).value;
  if (raw === '') return;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return;
  freeSlotsInput.value = clampStepCount(parsed);
  if (!quickSelectDisabled.value) {
    selectColdest(freeSlotsInput.value, true);
  }
}

function handleFreeBlur(): void {
  freeSlotsInput.value = clampStepCount(freeSlotsInput.value);
}

function applyQuickSelect(): void {
  if (quickSelectDisabled.value) return;
  freeSlotsInput.value = clampStepCount(freeSlotsInput.value);
  selectColdest(freeSlotsInput.value, true);
}

function toggleRow(key: string): void {
  if (removing.value) return;
  const next = new Set(selectedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  selectedKeys.value = next;
  hasManualSelection.value = true;
}

function selectAll(): void {
  if (removing.value || !nonProtectedRows.value.length) return;
  selectedKeys.value = new Set(nonProtectedRows.value.map(row => row.key));
  hasManualSelection.value = true;
}

function clearSelection(): void {
  if (removing.value || selectedCount.value === 0) return;
  selectedKeys.value = new Set();
  hasManualSelection.value = true;
}

function abortRefresh(): void {
  if (!refreshController) return;
  refreshController.abort();
  refreshController = null;
  autoRefreshing.value = false;
  manualRefreshing.value = false;
  refreshDone.value = 0;
  refreshTotal.value = 0;
}

async function runRefresh(mode: 'auto' | 'manual'): Promise<void> {
  if (!uniquePageTags.value.length) {
    if (mode === 'manual') toast.info('当前页面暂无可刷新的标签');
    return;
  }

  abortRefresh();

  const targets = mode === 'auto'
    ? uniquePageTags.value.filter(tag => getTagHeat(tag)?.stale !== false).slice(0, AUTO_REFRESH_LIMIT)
    : uniquePageTags.value;

  if (!targets.length) {
    if (mode === 'manual') toast.info('暂无需要刷新的标签');
    return;
  }

  const controller = new AbortController();
  refreshController = controller;
  refreshDone.value = 0;
  refreshTotal.value = targets.length;
  if (mode === 'auto') autoRefreshing.value = true;
  else manualRefreshing.value = true;

  try {
    const { ok, failed } = await refreshTagHeat(targets, {
      force: mode === 'manual',
      signal: controller.signal,
      onProgress(done, total) {
        if (controller.signal.aborted) return;
        refreshDone.value = done;
        refreshTotal.value = total;
      },
    });
    if (controller.signal.aborted) return;

    if (mode === 'auto' && !hasManualSelection.value && props.suggestedCount > 0 && eligibleColdestRows.value.length > 0) {
      selectColdest(freeSlotsInput.value, false);
    }

    if (mode === 'manual') {
      if (failed.length) toast.error(`已刷新 ${ok} 个标签的热度，${failed.length} 个刷新失败`);
      else toast.success(`已刷新 ${ok} 个标签的热度`);
    }
  } catch {
    if (!controller.signal.aborted && mode === 'manual') {
      toast.error('刷新标签热度失败');
    }
  } finally {
    if (refreshController === controller) {
      refreshController = null;
      autoRefreshing.value = false;
      manualRefreshing.value = false;
      refreshDone.value = 0;
      refreshTotal.value = 0;
    }
  }
}

function handleClose(): void {
  if (removing.value) return;
  abortRefresh();
  emit('close');
}

async function handleConfirmRemove(): Promise<void> {
  if (removing.value || selectedCount.value === 0) return;
  abortRefresh();
  removing.value = true;
  const toRemove = [...selectedTags.value];
  try {
    const removed = await props.api.removeTags(toRemove);
    if (removed.length < toRemove.length) {
      toast.warning(
        removed.length > 0
          ? `已移除 ${removed.length} 个低热度标签（所选 ${toRemove.length} 个，部分可能已不存在）`
          : '未能移除所选标签，请检查页面状态后重试',
      );
    } else {
      toast.success(`已移除 ${removed.length} 个低热度标签`);
    }
    emit('close');
  } catch {
    toast.error('移除标签失败，请重试');
  } finally {
    removing.value = false;
  }
}

watch(() => props.show, (isOpen) => {
  if (isOpen) {
    selectedKeys.value = new Set();
    hasManualSelection.value = false;
    const defaultCount = props.suggestedCount > 0
      ? props.suggestedCount
      : Math.min(5, Math.max(1, uniquePageTags.value.length));
    freeSlotsInput.value = Math.max(1, Math.min(defaultCount, Math.max(1, uniquePageTags.value.length)));

    if (props.suggestedCount > 0 && eligibleColdestRows.value.length > 0) {
      selectColdest(freeSlotsInput.value, false);
    }
    void runRefresh('auto');
  } else {
    abortRefresh();
  }
});

onUnmounted(() => {
  abortRefresh();
});
</script>

<template>
  <Modal
    :show="show"
    title="清理低热度标签"
    size="lg"
    :close-on-click-outside="!removing"
    :close-on-esc="!removing"
    :teleport-to="'.booth-enhancer-sidebar'"
    @close="handleClose"
  >
    <div class="clean-tags-body">
      <!-- 快速选择工具栏 -->
      <div class="quick-toolbar">
        <div class="quick-free-group">
          <span class="quick-label">腾出</span>
          <div class="quick-stepper">
            <button
              type="button"
              class="booth-btn booth-btn-sm stepper-btn"
              title="减少数量"
              aria-label="减少腾出名额数"
              :disabled="quickSelectDisabled || freeSlotsInput <= 1"
              @click="stepFreeCount(-1)"
            >-</button>
            <input
              :value="freeSlotsInput"
              type="number"
              min="1"
              :max="maxStepCount"
              step="1"
              class="stepper-input"
              aria-label="腾出名额数量"
              :disabled="quickSelectDisabled"
              @input="handleFreeInput"
              @blur="handleFreeBlur"
              @keydown.enter.prevent="applyQuickSelect"
            />
            <button
              type="button"
              class="booth-btn booth-btn-sm stepper-btn"
              title="增加数量"
              aria-label="增加腾出名额数"
              :disabled="quickSelectDisabled || freeSlotsInput >= maxStepCount"
              @click="stepFreeCount(1)"
            >+</button>
          </div>
          <span class="quick-label">个名额</span>
          <button
            type="button"
            class="booth-btn booth-btn-sm quick-apply-btn"
            :title="quickSelectTitle"
            :disabled="quickSelectDisabled"
            @click="applyQuickSelect"
          >选最冷</button>
        </div>

        <div class="quick-bulk-actions">
          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-ghost bulk-btn"
            title="全选非「待应用」的页面标签"
            :disabled="removing || !nonProtectedRows.length || allNonProtectedSelected"
            @click="selectAll"
          >全选</button>
          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-ghost bulk-btn"
            title="清空已选标签"
            :disabled="removing || selectedCount === 0"
            @click="clearSelection"
          >清空</button>
        </div>
      </div>

      <!-- 热度状态与刷新条 -->
      <div class="heat-status-block">
        <div class="heat-status-row">
          <div class="heat-status-text" aria-live="polite">
            <template v-if="refreshing">
              <span class="refresh-progress-pill">{{ refreshDone }}/{{ refreshTotal }}</span>
              <span class="heat-status-msg">正在获取页面标签热度...</span>
            </template>
            <template v-else-if="rows.length === 0">
              <span class="heat-status-msg">当前页面暂无标签</span>
            </template>
            <template v-else-if="knownHeatCount === 0">
              <span class="heat-status-msg is-muted">暂无热度数据，点击「刷新热度」获取</span>
            </template>
            <template v-else>
              <span class="heat-status-msg">
                共 <strong>{{ rows.length }}</strong> 个页面标签 · 已知热度 <strong>{{ knownHeatCount }}</strong>
                <template v-if="knownHeatCount < rows.length">（未知排最后）</template>
              </span>
            </template>
          </div>
          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-ghost heat-refresh-btn"
            :class="{ 'is-refreshing': refreshing }"
            :title="refreshing ? `热度获取中 ${refreshDone}/${refreshTotal}` : '重新获取当前页面所有标签的热度'"
            :disabled="refreshing || removing || !rows.length"
            @click="runRefresh('manual')"
          >
            <span
              class="btn-icon"
              :class="{ 'is-spinning': refreshing }"
              v-html="withSize(icons.refresh, 12)"
            ></span>
            <span>刷新热度</span>
          </button>
        </div>
        <div v-if="refreshing && refreshTotal > 0" class="refresh-progress-track" aria-hidden="true">
          <span class="refresh-progress-fill" :style="{ width: `${refreshPercent}%` }"></span>
        </div>
      </div>

      <!-- 页面标签列表（按热度从低到高，未知排最后） -->
      <div v-if="rows.length > 0" class="clean-tags-list" role="group" aria-label="页面标签列表">
        <label
          v-for="row in rows"
          :key="row.key"
          class="clean-tag-row"
          :class="{
            'is-selected': selectedKeys.has(row.key),
            'is-protected': row.isProtected,
            'is-disabled': removing,
          }"
        >
          <input
            type="checkbox"
            class="row-checkbox-input"
            :checked="selectedKeys.has(row.key)"
            :disabled="removing"
            @change="toggleRow(row.key)"
          />
          <span class="row-checkbox" aria-hidden="true">
            <span
              v-if="selectedKeys.has(row.key)"
              class="row-checkbox-check"
              v-html="withSize(icons.check, 10, 2.8)"
            ></span>
          </span>

          <span class="row-main">
            <span class="row-tag-text" :title="row.tag">{{ row.tag }}</span>
            <span
              v-if="row.isProtected"
              class="tag-protected-pill"
              title="该标签位于当前待应用列表中，默认不自动勾选"
            >待应用</span>
          </span>

          <span
            class="tag-heat"
            :data-level="row.level"
            :data-stale="row.stale || undefined"
            :title="row.title"
          >{{ row.count ?? '未知' }}</span>
        </label>
      </div>

      <div v-else class="empty-hint">
        当前页面还没有任何标签，无需清理
      </div>
    </div>

    <template #footer>
      <div class="clean-modal-footer">
        <!-- 底部容量预览条（固定在 Footer 上方，始终可见） -->
        <div
          class="tag-capacity"
          :class="{
            'is-overflow': afterPageCount >= TAG_LIMIT,
            'has-selection': selectedCount > 0,
          }"
        >
          <div class="tag-capacity-row">
            <div class="tag-capacity-metrics">
              <span class="capacity-metric">
                <span class="capacity-dot capacity-dot--removing" aria-hidden="true"></span>
                <span>已选 <strong>{{ selectedCount }}</strong> 个</span>
              </span>
              <span class="capacity-sep" aria-hidden="true">·</span>
              <span class="capacity-metric">
                <span class="capacity-dot capacity-dot--existing" aria-hidden="true"></span>
                <span>清理后页面标签 <strong>{{ afterPageCount }}</strong>/{{ TAG_LIMIT }}</span>
              </span>
            </div>
            <span
              v-if="selectedProtectedCount > 0"
              class="capacity-warning-pill"
              title="已勾选的标签中包含当前待应用的标签"
            >含 {{ selectedProtectedCount }} 个待应用</span>
          </div>

          <div class="tag-capacity-bar" aria-hidden="true">
            <span
              v-if="capacityBars.kept > 0"
              class="tag-capacity-segment tag-capacity-segment--existing"
              :style="{ width: `${capacityBars.kept}%` }"
            ></span>
            <span
              v-if="capacityBars.removing > 0"
              class="tag-capacity-segment tag-capacity-segment--removing"
              :style="{ width: `${capacityBars.removing}%` }"
            ></span>
          </div>
        </div>

        <div class="footer-action-row">
          <span class="footer-hint">
            <span class="footer-hint-icon" aria-hidden="true" v-html="withSize(icons.info, 12)"></span>
            <span>移除不可撤销，保存商品前可刷新页面还原</span>
          </span>
          <div class="footer-actions">
            <button
              type="button"
              class="booth-btn booth-btn-md booth-btn-secondary"
              :disabled="removing"
              @click="handleClose"
            >取消</button>
            <button
              type="button"
              class="booth-btn booth-btn-md booth-btn-danger"
              :disabled="selectedCount === 0 || removing"
              @click="handleConfirmRemove"
            >{{ removing ? '移除中...' : `移除 ${selectedCount} 个标签` }}</button>
          </div>
        </div>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.clean-tags-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 快速选择工具栏 */
.quick-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding: 6px 8px;
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius);
}

.quick-free-group {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.quick-label {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  white-space: nowrap;
}

.quick-stepper {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--be-color-gray-300);
  border-radius: var(--be-radius);
  background: var(--be-color-bg);
  overflow: hidden;
}

.quick-stepper .stepper-btn {
  min-width: 22px;
  width: 22px;
  min-height: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--be-color-gray-700);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
}

.quick-stepper .stepper-btn:hover:not(:disabled) {
  background: var(--be-color-gray-100);
  transform: none;
}

.quick-stepper .stepper-btn:active:not(:disabled) {
  background: var(--be-color-gray-200);
  transform: none;
}

.quick-stepper .stepper-btn:disabled {
  background: transparent;
  opacity: 0.4;
}

/* 高权重覆盖全局 .booth-enhancer-sidebar input 规则 */
.clean-tags-body .quick-stepper input.stepper-input[type="number"] {
  width: 38px;
  height: 24px;
  padding: 0 3px;
  border: none;
  border-left: 1px solid var(--be-color-border);
  border-right: 1px solid var(--be-color-border);
  border-radius: 0;
  box-shadow: none;
  background: var(--be-color-bg);
  color: var(--be-color-text);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: center;
  line-height: 24px;
  -moz-appearance: textfield;
}

.clean-tags-body .quick-stepper input.stepper-input[type="number"]::-webkit-inner-spin-button,
.clean-tags-body .quick-stepper input.stepper-input[type="number"]::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.clean-tags-body .quick-stepper input.stepper-input[type="number"]:focus {
  border-color: var(--be-color-primary);
  box-shadow: none;
}

.clean-tags-body .quick-stepper input.stepper-input[type="number"]:disabled {
  background: var(--be-color-bg-secondary);
  color: var(--be-color-text-muted);
}

.quick-apply-btn {
  height: 26px;
  padding: 0 8px;
  font-size: 11px;
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

.quick-apply-btn:hover:not(:disabled) {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
  transform: none;
}

.quick-apply-btn:active:not(:disabled) {
  background: #bfdbfe;
  transform: none;
}

.quick-bulk-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}

.bulk-btn {
  height: 24px;
  padding: 0 7px;
  font-size: 11px;
}

.bulk-btn:hover:not(:disabled),
.bulk-btn:active:not(:disabled) {
  transform: none;
}

/* 热度刷新状态行 */
.heat-status-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.heat-status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.heat-status-text {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  font-size: 11px;
  color: var(--be-color-text-secondary);
  font-variant-numeric: tabular-nums;
}

.heat-status-msg {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.heat-status-msg strong {
  font-weight: 600;
  color: var(--be-color-text);
}

.heat-status-msg.is-muted {
  color: var(--be-color-text-muted);
  white-space: normal;
  line-height: 1.35;
}

.refresh-progress-pill {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: var(--be-radius-full);
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  flex-shrink: 0;
}

.heat-refresh-btn {
  height: 24px;
  padding: 0 8px;
  gap: 4px;
  font-size: 11px;
  flex-shrink: 0;
}

.heat-refresh-btn:hover:not(:disabled),
.heat-refresh-btn:active:not(:disabled) {
  transform: none;
}

.heat-refresh-btn.is-refreshing:disabled {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
  opacity: 0.9;
}

.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.btn-icon.is-spinning {
  animation: tag-heat-spin 0.9s linear infinite;
}

.refresh-progress-track {
  width: 100%;
  height: 2px;
  border-radius: var(--be-radius-full);
  background: #dbeafe;
  overflow: hidden;
}

.refresh-progress-fill {
  display: block;
  height: 100%;
  background: #3b82f6;
  transition: width 0.2s ease;
}

/* 页面标签列表 */
.clean-tags-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: clamp(160px, 38vh, 300px);
  overflow-y: auto;
  padding: 2px;
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
}

.clean-tag-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 4px 8px;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius-sm);
  cursor: pointer;
  user-select: none;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.clean-tag-row:hover {
  background: var(--be-color-bg-hover);
  border-color: var(--be-color-border);
}

.clean-tag-row.is-selected {
  background: #fef2f2;
  border-color: #fecaca;
}

.clean-tag-row.is-selected:hover {
  background: #fee2e2;
  border-color: #fca5a5;
}

.clean-tag-row.is-disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

.row-checkbox-input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}

.row-checkbox {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  border: 1.5px solid var(--be-color-gray-300);
  background: var(--be-color-bg);
  color: #ffffff;
  flex-shrink: 0;
  transition: background 0.12s ease, border-color 0.12s ease, box-shadow 0.12s ease;
}

.clean-tag-row:hover .row-checkbox {
  border-color: var(--be-color-gray-400);
}

.clean-tag-row.is-selected .row-checkbox {
  background: var(--be-color-danger);
  border-color: var(--be-color-danger);
}

.row-checkbox-input:focus-visible + .row-checkbox {
  border-color: var(--be-color-primary);
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
}

.row-checkbox-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.row-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.row-tag-text {
  font-size: 12px;
  color: var(--be-color-text);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.clean-tag-row.is-selected .row-tag-text {
  color: #991b1b;
}

.tag-protected-pill {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--be-radius-full);
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
  font-size: 9.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

/* 与 TagsSection / SelectTagModal 一致的四级热度胶囊 */
.tag-heat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  height: 16px;
  padding: 0 5px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
  line-height: 1;
  background: #dbeafe;
  color: #1d4ed8;
  animation: tag-heat-in 0.18s ease-out;
}

.tag-heat[data-level="hot"] {
  background: #2563eb;
  color: #ffffff;
}

.tag-heat[data-level="warm"] {
  background: #dbeafe;
  color: #1d4ed8;
}

.tag-heat[data-level="cold"] {
  background: #e2e8f0;
  color: #475569;
  font-weight: 500;
}

.tag-heat[data-level="none"] {
  background: #f3f4f6;
  border: 1px dashed #cbd5e1;
  color: #6b7280;
  font-weight: 500;
}

.tag-heat[data-level="unknown"] {
  background: transparent;
  border: 1px dashed #d1d5db;
  color: #9ca3af;
  font-weight: 500;
}

.tag-heat[data-stale] {
  opacity: 0.65;
}

.tag-heat[data-stale]::before {
  content: '';
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.7;
  flex-shrink: 0;
}

/* 底部容量状态卡片（复用 TagsSection 视觉语言） */
.tag-capacity {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius-sm);
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tag-capacity.is-overflow {
  background: #fffbeb;
  border-color: #fde68a;
}

.tag-capacity-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.tag-capacity-metrics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--be-color-text-secondary);
  font-variant-numeric: tabular-nums;
}

.capacity-metric {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}

.capacity-metric strong {
  font-weight: 600;
  color: var(--be-color-text);
}

.capacity-sep {
  color: var(--be-color-gray-300);
}

.tag-capacity.is-overflow .capacity-sep {
  color: #d97706;
  opacity: 0.45;
}

.capacity-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.capacity-dot--existing {
  background: #94a3b8;
}

.tag-capacity.is-overflow .capacity-dot--existing {
  background: #f59e0b;
}

.capacity-dot--removing {
  background: #ef4444;
}

.capacity-warning-pill {
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: var(--be-radius-full);
  background: #fef3c7;
  border: 1px solid #fcd34d;
  color: #b45309;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.tag-capacity-bar {
  display: flex;
  width: 100%;
  height: 4px;
  border-radius: var(--be-radius-full);
  background: #e5e7eb;
  overflow: hidden;
}

.tag-capacity.is-overflow .tag-capacity-bar {
  background: #fde68a;
}

.tag-capacity-segment {
  height: 100%;
  transition: width 0.2s ease;
}

.tag-capacity-segment--existing {
  background: #94a3b8;
}

.tag-capacity.is-overflow .tag-capacity-segment--existing {
  background: #f59e0b;
}

.tag-capacity-segment--existing + .tag-capacity-segment--removing {
  box-shadow: inset 1px 0 0 #ffffff;
}

.tag-capacity-segment--removing {
  background: #fca5a5;
}

/* Footer 布局 */
.clean-modal-footer {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.footer-action-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.footer-hint {
  display: inline-flex;
  align-items: flex-start;
  gap: 4px;
  flex: 1 1 140px;
  min-width: 0;
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--be-color-text-secondary);
}

.footer-hint-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--be-color-text-muted);
}

.footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-shrink: 0;
}

@keyframes tag-heat-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes tag-heat-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .btn-icon.is-spinning,
  .tag-heat {
    animation: none;
  }

  .clean-tag-row,
  .row-checkbox,
  .tag-capacity,
  .tag-capacity-segment,
  .refresh-progress-fill {
    transition: none;
  }
}
</style>
