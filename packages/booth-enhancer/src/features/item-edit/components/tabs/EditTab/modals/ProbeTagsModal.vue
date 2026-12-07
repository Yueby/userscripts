<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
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
import {
  buildOtherModelTagMap,
  getCachedProbe,
  PROBE_SAMPLE_DEFAULT,
  probeModelTags,
  type KnownModelRef,
  type ProbeResult,
  type ProbeTag,
} from '../../../../../../utils/tagProbe';
import { icons, withSize } from '../../../ui/icons';
import Modal from '../../../ui/Modal.vue';
import { toast } from '../../../ui/Toast';

export interface ProbeQuickQuery {
  id: string;
  label: string;
  query: string;
  unmatched?: boolean;
  itemUrl?: string;
}

export interface ProbeConfirmMeta {
  query: string;
  saveAsPreset: boolean;
  presetName: string;
  quickQueryId?: string;
}

type TierKey = 'core' | 'common' | 'longtail';
type TierFilter = 'all' | TierKey;

interface ProbeRow {
  tag: string;
  key: string;
  count: number;
  ratio: number;
  percent: number;
  tier: TierKey;
  isQuery: boolean;
  isExisting: boolean;
  isOfficial: boolean;
  suspectedOtherModel?: string;
  heat: { count: number; stale: boolean } | null;
  heatText?: string;
  heatLevel: 'hot' | 'warm' | 'cold' | 'none' | 'unknown';
  heatStale?: boolean;
  heatTitle: string;
}

const props = withDefaults(defineProps<{
  show: boolean;
  initialQuery?: string;
  existingTags: string[];
  protectedLimit?: number;
  knownModels?: KnownModelRef[];
  excludeModelIds?: string[];
  quickQueries?: ProbeQuickQuery[];
  allowSavePreset?: boolean;
  presetNameHint?: string;
  officialTags?: string[];
}>(), {
  initialQuery: '',
  protectedLimit: TAG_LIMIT,
  allowSavePreset: false,
});

const emit = defineEmits<{
  confirm: [tags: string[], meta: ProbeConfirmMeta];
  close: [];
}>();

const SAMPLE_OPTIONS = [10, 20, 30, 40] as const;
const CORE_RATIO_THRESHOLD = 0.7;
const COMMON_RATIO_THRESHOLD = 0.3;
const HEAT_QUERY_LIMIT = 60;

const queryInput = ref('');
const sampleSize = ref<number>(PROBE_SAMPLE_DEFAULT);
const filterCrowded = ref(true);
const activeQuickQueryId = ref<string | undefined>(undefined);
const saveAsPreset = ref(false);
const probeResult = ref<ProbeResult | null>(null);
const loadedFromCache = ref(false);
const probing = ref(false);
const probingQuery = ref('');
const probeDone = ref(0);
const probeTotal = ref(0);
const probeError = ref('');
const lastProbeForce = ref(false);

const selectedKeys = ref<Set<string>>(new Set());
const activeTier = ref<TierFilter>('all');
const longTailExpanded = ref(false);

const heatRefreshing = ref(false);
const heatDone = ref(0);
const heatTotal = ref(0);

let probeController: AbortController | null = null;
let heatController: AbortController | null = null;

function classifyTier(ratio: number): TierKey {
  if (ratio >= CORE_RATIO_THRESHOLD) return 'core';
  if (ratio >= COMMON_RATIO_THRESHOLD) return 'common';
  return 'longtail';
}

function formatAge(timestamp: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  if (minutes === 0) return '不到 1 分钟';
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} 天`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时`;
  return `${minutes} 分钟`;
}

const trimmedQuery = computed(() => queryInput.value.trim());
const tagLimit = computed(() => Math.max(1, props.protectedLimit));

const existingKeySet = computed(() => new Set(
  props.existingTags.map(normalizeTag).filter(Boolean),
));

const officialKeySet = computed(() => new Set(
  (props.officialTags ?? []).map(normalizeTag).filter(Boolean),
));

const unaddedOfficialTags = computed(() => (
  uniqueTags(props.officialTags ?? []).filter(tag => !existingKeySet.value.has(normalizeTag(tag)))
));

const activeQuickQuery = computed(() => (
  props.quickQueries?.find(item => item.id === activeQuickQueryId.value)
));

const resolvedPresetName = computed(() => (
  activeQuickQuery.value?.label?.trim()
  || props.presetNameHint?.trim()
  || probeResult.value?.query?.trim()
  || trimmedQuery.value
));

const otherModelMap = computed(() => {
  if (!props.knownModels?.length) return new Map<string, string>();
  const query = probeResult.value?.query || trimmedQuery.value;
  if (!query) return new Map<string, string>();
  const excludeIds = new Set(props.excludeModelIds ?? []);
  if (activeQuickQueryId.value) excludeIds.add(activeQuickQueryId.value);
  return buildOtherModelTagMap(query, props.knownModels, excludeIds);
});

const rows = computed<ProbeRow[]>(() => {
  void tagHeatVersion.value;
  const result = probeResult.value;
  if (!result || result.sampled === 0) return [];
  const otherModels = otherModelMap.value;
  const officialSet = officialKeySet.value;
  return result.tags.map((item: ProbeTag) => {
    const key = normalizeTag(item.tag);
    const heat = getTagHeat(item.tag);
    return {
      tag: item.tag,
      key,
      count: item.count,
      ratio: item.ratio,
      percent: Math.max(0, Math.min(100, Math.round(item.ratio * 100))),
      tier: classifyTier(item.ratio),
      isQuery: Boolean(item.isQuery),
      isExisting: existingKeySet.value.has(key),
      isOfficial: officialSet.has(key),
      suspectedOtherModel: otherModels.get(key),
      heat,
      heatText: heat ? formatHeat(heat.count) : undefined,
      heatLevel: heat ? heatLevel(heat.count) : 'unknown',
      heatStale: heat?.stale,
      heatTitle: getTagHeatTitle(item.tag) ?? '未查询热度，可点击上方「查询热度」获取',
    };
  });
});

const coreRows = computed(() => rows.value.filter(row => row.tier === 'core'));
const commonRows = computed(() => rows.value.filter(row => row.tier === 'common'));
const longTailRows = computed(() => rows.value.filter(row => row.tier === 'longtail'));

const coreSelectableRows = computed(() => (
  coreRows.value.filter(row => !row.isExisting && !row.suspectedOtherModel)
));
const longTailSelectedCount = computed(() => longTailRows.value.filter(row => selectedKeys.value.has(row.key)).length);

const selectedRows = computed(() => rows.value.filter(row => !row.isExisting && selectedKeys.value.has(row.key)));
const selectedTags = computed(() => selectedRows.value.map(row => row.tag));
const selectedCount = computed(() => selectedRows.value.length);
const selectedSuspectedCount = computed(() => (
  selectedRows.value.filter(row => Boolean(row.suspectedOtherModel)).length
));

const isExactCoreSelection = computed(() => {
  if (coreSelectableRows.value.length === 0) return false;
  if (selectedCount.value !== coreSelectableRows.value.length) return false;
  return coreSelectableRows.value.every(row => selectedKeys.value.has(row.key));
});

const hasResults = computed(() => Boolean(probeResult.value && probeResult.value.sampled > 0));
const isEmptyResult = computed(() => Boolean(probeResult.value && probeResult.value.sampled === 0));

const cacheAgeText = computed(() => (
  probeResult.value ? formatAge(probeResult.value.fetchedAt) : ''
));

const probePercent = computed(() => (
  probeTotal.value > 0 ? Math.min(100, Math.round((probeDone.value / probeTotal.value) * 100)) : 0
));

const heatPercent = computed(() => (
  heatTotal.value > 0 ? Math.min(100, Math.round((heatDone.value / heatTotal.value) * 100)) : 0
));

const tierTabs = computed(() => [
  { id: 'all' as TierFilter, label: '全部', count: rows.value.length },
  { id: 'core' as TierFilter, label: '核心', count: coreRows.value.length },
  { id: 'common' as TierFilter, label: '常见', count: commonRows.value.length },
  { id: 'longtail' as TierFilter, label: '长尾', count: longTailRows.value.length },
]);

const visibleTierGroups = computed(() => {
  const allGroups: Array<{
    tier: TierKey;
    label: string;
    range: string;
    items: ProbeRow[];
    collapsible: boolean;
    expanded: boolean;
  }> = [
    {
      tier: 'core',
      label: '核心',
      range: '≥70%',
      items: coreRows.value,
      collapsible: false,
      expanded: true,
    },
    {
      tier: 'common',
      label: '常见',
      range: '30%–70%',
      items: commonRows.value,
      collapsible: false,
      expanded: true,
    },
    {
      tier: 'longtail',
      label: '长尾',
      range: '<30%',
      items: longTailRows.value,
      collapsible: activeTier.value === 'all',
      expanded: activeTier.value === 'longtail' || longTailExpanded.value,
    },
  ];

  if (activeTier.value === 'all') {
    return allGroups.filter(group => group.items.length > 0);
  }
  return allGroups.filter(group => group.tier === activeTier.value);
});

const prioritizedHeatCandidates = computed(() => {
  void tagHeatVersion.value;
  const ordered = uniqueTags([
    ...selectedTags.value,
    ...coreRows.value.map(row => row.tag),
    ...commonRows.value.map(row => row.tag),
    ...longTailRows.value.map(row => row.tag),
  ]);
  const pending = ordered.filter(tag => getTagHeat(tag)?.stale !== false);
  return {
    pending: pending.slice(0, HEAT_QUERY_LIMIT),
    allCapped: ordered.slice(0, HEAT_QUERY_LIMIT),
  };
});

const heatButtonText = computed(() => {
  if (heatRefreshing.value) return '取消查询';
  return prioritizedHeatCandidates.value.pending.length > 0 ? '查询热度' : '刷新热度';
});

const heatButtonTitle = computed(() => {
  if (heatRefreshing.value) return `热度查询中 ${heatDone.value}/${heatTotal.value}，点击取消`;
  const pendingCount = prioritizedHeatCandidates.value.pending.length;
  if (pendingCount > 0) {
    return `查询前 ${pendingCount} 个未缓存标签的热度（优先已勾选与高频项，上限 ${HEAT_QUERY_LIMIT}）`;
  }
  const cappedCount = prioritizedHeatCandidates.value.allCapped.length;
  return `强制刷新前 ${cappedCount} 个标签的热度（上限 ${HEAT_QUERY_LIMIT}）`;
});

// 容量与超限状态
const existingCount = computed(() => props.existingTags.length);
const totalAfterAdd = computed(() => existingCount.value + selectedCount.value);
const overflowCount = computed(() => Math.max(0, totalAfterAdd.value - tagLimit.value));
const isOverflow = computed(() => totalAfterAdd.value > tagLimit.value);

const capacityBars = computed(() => {
  const existing = Math.min(100, (existingCount.value / tagLimit.value) * 100);
  const adding = Math.min(100 - existing, (selectedCount.value / tagLimit.value) * 100);
  return { existing, adding };
});

function applyDefaultSelection(): void {
  selectedKeys.value = new Set(coreSelectableRows.value.map(row => row.key));
}

function selectCore(): void {
  if (probing.value || coreSelectableRows.value.length === 0) return;
  applyDefaultSelection();
}

function clearSelection(): void {
  if (probing.value || selectedCount.value === 0) return;
  selectedKeys.value = new Set();
}

function toggleRow(row: ProbeRow): void {
  if (probing.value || row.isExisting) return;
  const next = new Set(selectedKeys.value);
  if (next.has(row.key)) next.delete(row.key);
  else next.add(row.key);
  selectedKeys.value = next;
}

function abortProbe(): void {
  if (!probeController) return;
  probeController.abort();
  probeController = null;
  probing.value = false;
  probingQuery.value = '';
  probeDone.value = 0;
  probeTotal.value = 0;
}

function abortHeat(): void {
  if (!heatController) return;
  heatController.abort();
  heatController = null;
  heatRefreshing.value = false;
  heatDone.value = 0;
  heatTotal.value = 0;
}

function cancelProbe(): void {
  abortProbe();
}

function loadCachedForQuery(query: string): boolean {
  const trimmed = query.trim();
  const cached = trimmed
    ? getCachedProbe(trimmed, { sample: sampleSize.value, filterCrowded: filterCrowded.value })
    : null;
  activeTier.value = 'all';
  longTailExpanded.value = false;
  if (cached) {
    probeResult.value = cached;
    loadedFromCache.value = true;
    applyDefaultSelection();
    return true;
  }
  probeResult.value = null;
  loadedFromCache.value = false;
  selectedKeys.value = new Set();
  return false;
}

function selectQuickQuery(item: ProbeQuickQuery): void {
  if (probing.value) return;
  abortHeat();
  probeError.value = '';
  activeQuickQueryId.value = item.id;
  queryInput.value = item.query;
  if (props.allowSavePreset) {
    saveAsPreset.value = Boolean(item.unmatched);
  }
  loadCachedForQuery(item.query);
}

function handleQueryInput(): void {
  const currentKey = normalizeTag(queryInput.value);
  const matched = props.quickQueries?.find(item => normalizeTag(item.query) === currentKey);
  activeQuickQueryId.value = matched?.id;
}

function handleApplyOfficialTags(): void {
  if (probing.value || unaddedOfficialTags.value.length === 0) return;
  const tagsToEmit = [...unaddedOfficialTags.value];
  abortProbe();
  abortHeat();
  emit('confirm', tagsToEmit, {
    query: trimmedQuery.value,
    saveAsPreset: Boolean(props.allowSavePreset && saveAsPreset.value),
    presetName: resolvedPresetName.value,
    quickQueryId: activeQuickQueryId.value,
  });
  emit('close');
}

async function handleProbe(force: boolean): Promise<void> {
  const query = trimmedQuery.value;
  if (!query || probing.value) return;

  abortHeat();
  probeError.value = '';
  lastProbeForce.value = force;

  if (!force) {
    const cached = getCachedProbe(query, {
      sample: sampleSize.value,
      filterCrowded: filterCrowded.value,
    });
    if (cached) {
      probeResult.value = cached;
      loadedFromCache.value = true;
      activeTier.value = 'all';
      longTailExpanded.value = false;
      applyDefaultSelection();
      return;
    }
  }

  abortProbe();
  const controller = new AbortController();
  probeController = controller;
  probing.value = true;
  probingQuery.value = query;
  probeDone.value = 0;
  probeTotal.value = 0;

  try {
    const result = await probeModelTags(query, {
      sample: sampleSize.value,
      filterCrowded: filterCrowded.value,
      force,
      signal: controller.signal,
      onProgress(done, total) {
        if (controller.signal.aborted) return;
        probeDone.value = done;
        probeTotal.value = total;
      },
    });
    if (controller.signal.aborted) return;

    probeResult.value = result;
    loadedFromCache.value = false;
    activeTier.value = 'all';
    longTailExpanded.value = false;
    applyDefaultSelection();
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      return;
    }
    probeError.value = error instanceof Error ? error.message : '探测请求失败，请稍后重试';
  } finally {
    if (probeController === controller) {
      probeController = null;
      probing.value = false;
      probingQuery.value = '';
      probeDone.value = 0;
      probeTotal.value = 0;
    }
  }
}

async function handleQueryHeat(): Promise<void> {
  if (heatRefreshing.value) {
    abortHeat();
    return;
  }
  if (!hasResults.value || probing.value) return;

  const { pending, allCapped } = prioritizedHeatCandidates.value;
  const force = pending.length === 0;
  const targets = force ? allCapped : pending;
  if (targets.length === 0) return;

  const controller = new AbortController();
  heatController = controller;
  heatRefreshing.value = true;
  heatDone.value = 0;
  heatTotal.value = targets.length;

  try {
    const { ok, failed } = await refreshTagHeat(targets, {
      force,
      signal: controller.signal,
      onProgress(done, total) {
        if (controller.signal.aborted) return;
        heatDone.value = done;
        heatTotal.value = total;
      },
    });
    if (controller.signal.aborted) return;

    if (failed.length) {
      toast.error(`已获取 ${ok} 个标签热度，${failed.length} 个失败`);
    } else if (ok > 0) {
      toast.success(`已获取 ${ok} 个标签热度`);
    }
  } catch {
    if (!controller.signal.aborted) {
      toast.error('查询标签热度失败');
    }
  } finally {
    if (heatController === controller) {
      heatController = null;
      heatRefreshing.value = false;
      heatDone.value = 0;
      heatTotal.value = 0;
    }
  }
}

function handleClose(): void {
  abortProbe();
  abortHeat();
  emit('close');
}

function handleConfirm(): void {
  if (selectedCount.value === 0 || probing.value) return;
  const tagsToEmit = [...selectedTags.value];
  const meta: ProbeConfirmMeta = {
    query: probeResult.value?.query || trimmedQuery.value,
    saveAsPreset: Boolean(props.allowSavePreset && saveAsPreset.value),
    presetName: resolvedPresetName.value,
    quickQueryId: activeQuickQueryId.value,
  };
  abortProbe();
  abortHeat();
  emit('confirm', tagsToEmit, meta);
  emit('close');
}

// 若外部已有标签列表更新，移除已变为「已有」的勾选
watch(existingKeySet, (existing) => {
  let changed = false;
  const next = new Set<string>();
  for (const key of selectedKeys.value) {
    if (existing.has(key)) changed = true;
    else next.add(key);
  }
  if (changed) selectedKeys.value = next;
});

watch(() => props.show, (isOpen) => {
  if (isOpen) {
    abortProbe();
    abortHeat();
    probeError.value = '';
    activeTier.value = 'all';
    longTailExpanded.value = false;
    sampleSize.value = PROBE_SAMPLE_DEFAULT;
    filterCrowded.value = true;
    queryInput.value = props.initialQuery.trim();

    const matchedQuick = props.quickQueries?.find(
      item => normalizeTag(item.query) === normalizeTag(queryInput.value),
    );
    activeQuickQueryId.value = matchedQuick?.id;
    saveAsPreset.value = Boolean(props.allowSavePreset && matchedQuick?.unmatched);

    loadCachedForQuery(queryInput.value);
  } else {
    abortProbe();
    abortHeat();
  }
});

onUnmounted(() => {
  abortProbe();
  abortHeat();
});
</script>

<template>
  <Modal
    :show="show"
    title="探测推荐标签"
    size="lg"
    :teleport-to="'.booth-enhancer-sidebar'"
    @close="handleClose"
  >
    <div class="probe-tags-body">
      <!-- 顶部探测控制区 -->
      <div class="probe-controls">
        <!-- 适配模型快速切换 -->
        <div v-if="quickQueries && quickQueries.length > 0" class="quick-queries-row">
          <span class="option-label">适配模型</span>
          <div class="quick-queries-pills">
            <button
              v-for="item in quickQueries"
              :key="item.id"
              type="button"
              class="quick-query-pill"
              :class="{
                'is-active': activeQuickQueryId === item.id,
                'is-unmatched': item.unmatched,
              }"
              :title="item.unmatched ? `${item.label}（未关联标签预设，点击切换）` : `${item.label}（点击切换）`"
              :disabled="probing"
              @click="selectQuickQuery(item)"
            >
              <span v-if="item.unmatched" class="quick-query-dot" aria-hidden="true"></span>
              <span class="quick-query-label">{{ item.label }}</span>
            </button>
          </div>
        </div>

        <div class="probe-query-row">
          <input
            v-model="queryInput"
            type="text"
            class="probe-query-input"
            placeholder="输入模型名或标签，如 ショコラ"
            aria-label="模型名或标签"
            :disabled="probing"
            @input="handleQueryInput"
            @keydown.enter.prevent="handleProbe(false)"
          />
          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-primary probe-submit-btn"
            aria-label="开始探测推荐标签"
            :disabled="!trimmedQuery || probing"
            @click="handleProbe(false)"
          >
            <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 13)"></span>
            <span>探测</span>
          </button>
        </div>

        <div class="probe-options-row">
          <div class="probe-options-left">
            <div class="sample-control">
              <span class="option-label">采样</span>
              <div class="sample-segmented" role="radiogroup" aria-label="采样商品数量">
                <button
                  v-for="size in SAMPLE_OPTIONS"
                  :key="size"
                  type="button"
                  role="radio"
                  class="booth-btn booth-btn-sm segment-btn"
                  :class="{ 'is-active': sampleSize === size }"
                  :aria-checked="sampleSize === size"
                  :aria-label="`采样 ${size} 件商品`"
                  :disabled="probing"
                  @click="sampleSize = size"
                >{{ size }}</button>
              </div>
            </div>

            <label
              class="crowded-filter-toggle"
              :class="{ 'is-disabled': probing }"
              title="过滤标签超过 50 个的多模型合集商品，减少跨模型干扰"
            >
              <input
                v-model="filterCrowded"
                type="checkbox"
                class="inline-check-input"
                :disabled="probing"
              />
              <span class="inline-check-box" aria-hidden="true">
                <span v-if="filterCrowded" class="inline-check-mark" v-html="withSize(icons.check, 9, 3)"></span>
              </span>
              <span>过滤多模型合集</span>
            </label>
          </div>

          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-ghost force-probe-btn"
            title="忽略缓存，按当前采样量重新从 BOOTH 抓取"
            aria-label="强制重新探测"
            :disabled="!trimmedQuery || probing"
            @click="handleProbe(true)"
          >
            <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.refresh, 12)"></span>
            <span>重新探测</span>
          </button>
        </div>
      </div>

      <!-- 探测中状态 -->
      <div v-if="probing" class="probe-status-card" aria-live="polite">
        <div class="status-card-top">
          <div class="status-card-left">
            <span class="progress-pill">
              <template v-if="probeTotal > 0">{{ probeDone }}/{{ probeTotal }}</template>
              <template v-else>检索中</template>
            </span>
            <span class="status-msg">
              <template v-if="probeTotal > 0">正在分析「{{ probingQuery }}」样本商品标签...</template>
              <template v-else>正在检索「{{ probingQuery }}」热门商品列表...</template>
            </span>
          </div>
          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-ghost cancel-btn"
            aria-label="取消探测"
            @click="cancelProbe"
          >取消</button>
        </div>
        <div class="progress-track" aria-hidden="true">
          <span
            class="progress-fill"
            :class="{ 'is-indeterminate': probeTotal === 0 }"
            :style="probeTotal > 0 ? { width: `${probePercent}%` } : undefined"
          ></span>
        </div>
      </div>

      <!-- 探测失败 -->
      <div v-else-if="probeError" class="probe-error-card" role="alert">
        <span class="error-icon" aria-hidden="true" v-html="withSize(icons.alertCircle, 16)"></span>
        <div class="error-body">
          <div class="error-title">探测失败</div>
          <div class="error-desc">{{ probeError }}</div>
        </div>
        <button
          type="button"
          class="booth-btn booth-btn-sm booth-btn-secondary retry-btn"
          aria-label="重试探测"
          @click="handleProbe(lastProbeForce)"
        >重试</button>
      </div>

      <!-- 初始状态（未命中缓存且未发起请求） -->
      <div v-else-if="!probeResult" class="probe-placeholder">
        <div class="placeholder-icon" aria-hidden="true" v-html="withSize(icons.radar, 24)"></div>
        <div class="placeholder-title">探测热门商品共现标签</div>
        <p class="placeholder-desc">
          输入模型名后点击「探测」，统计 BOOTH 热门商品中高频出现的标签供勾选添加
        </p>
        <button
          v-if="unaddedOfficialTags.length > 0"
          type="button"
          class="booth-btn booth-btn-sm booth-btn-secondary official-quick-btn"
          @click="handleApplyOfficialTags"
        >
          直接采用官方页 {{ unaddedOfficialTags.length }} 个标签
        </button>
      </div>

      <!-- 空结果（该标签下没有商品） -->
      <div v-else-if="isEmptyResult" class="probe-placeholder">
        <div class="placeholder-icon is-muted" aria-hidden="true" v-html="withSize(icons.search, 22)"></div>
        <div class="placeholder-title">「{{ probeResult.query }}」下没有商品</div>
        <p class="placeholder-desc">
          BOOTH 暂无使用该标签的商品，请检查拼写或改用模型日文原名后重试
        </p>
      </div>

      <!-- 探测结果 -->
      <template v-else-if="hasResults && probeResult">
        <!-- 样本摘要与热度查询栏 -->
        <div class="result-meta-block">
          <div class="result-meta-row">
            <div class="result-meta-left" aria-live="polite">
              <template v-if="heatRefreshing">
                <span class="progress-pill">{{ heatDone }}/{{ heatTotal }}</span>
                <span class="meta-msg">正在查询标签热度...</span>
              </template>
              <template v-else>
                <span class="meta-msg">
                  样本 <strong>{{ probeResult.sampled }}</strong> 件<template v-if="probeResult.failed > 0">（{{ probeResult.failed }} 失败）</template>
                  · <strong>{{ rows.length }}</strong> 个标签<template v-if="probeResult.crowdedSkipped && probeResult.crowdedSkipped > 0"> · 已过滤 {{ probeResult.crowdedSkipped }} 个多模型合集</template>
                </span>
                <span
                  v-if="probeResult.crowdedFallback"
                  class="fallback-pill"
                  title="符合单模型条件的样本不足 3 件，已自动使用全部样本统计"
                >单模型样本不足，已回退全量样本</span>
                <span
                  v-if="loadedFromCache"
                  class="cache-pill"
                  :title="`结果来自本地缓存（${cacheAgeText}前抓取），可点击「重新探测」刷新`"
                >缓存于 {{ cacheAgeText }}前</span>
              </template>
            </div>

            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-ghost heat-query-btn"
              :class="{ 'is-refreshing': heatRefreshing }"
              :title="heatButtonTitle"
              :aria-label="heatButtonTitle"
              @click="handleQueryHeat"
            >
              <span
                class="btn-icon"
                aria-hidden="true"
                v-html="withSize(heatRefreshing ? icons.close : icons.refresh, 12)"
              ></span>
              <span>{{ heatButtonText }}</span>
            </button>
          </div>

          <div v-if="heatRefreshing && heatTotal > 0" class="progress-track" aria-hidden="true">
            <span class="progress-fill" :style="{ width: `${heatPercent}%` }"></span>
          </div>
        </div>

        <!-- 分段筛选与快速选择 -->
        <div class="tier-toolbar">
          <div class="tier-tabs" role="tablist" aria-label="按出现频率筛选">
            <button
              v-for="tab in tierTabs"
              :key="tab.id"
              type="button"
              role="tab"
              class="tier-tab"
              :class="{ 'is-active': activeTier === tab.id }"
              :aria-selected="activeTier === tab.id"
              @click="activeTier = tab.id"
            >
              <span>{{ tab.label }}</span>
              <span class="tier-tab-count">{{ tab.count }}</span>
            </button>
          </div>

          <div class="quick-actions">
            <button
              type="button"
              class="booth-btn booth-btn-sm quick-core-btn"
              title="勾选所有未已有的核心标签（出现率 ≥ 70%）"
              :disabled="coreSelectableRows.length === 0 || isExactCoreSelection"
              @click="selectCore"
            >选中核心</button>
            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-ghost bulk-btn"
              title="清空已选标签"
              :disabled="selectedCount === 0"
              @click="clearSelection"
            >清空</button>
          </div>
        </div>

        <!-- 结果列表 -->
        <div class="probe-tags-list" role="group" aria-label="探测推荐标签列表">
          <template v-for="group in visibleTierGroups" :key="group.tier">
            <!-- 分组标题（长尾可折叠） -->
            <button
              v-if="group.collapsible"
              type="button"
              class="tier-group-header is-collapsible"
              :aria-expanded="group.expanded"
              @click="longTailExpanded = !longTailExpanded"
            >
              <span class="tier-group-left">
                <span
                  class="tier-chevron"
                  aria-hidden="true"
                  v-html="withSize(group.expanded ? icons.chevronDown : icons.chevronRight, 12)"
                ></span>
                <span class="tier-group-title">{{ group.label }}</span>
                <span class="tier-group-range">{{ group.range }}</span>
                <span class="tier-group-count">{{ group.items.length }}</span>
                <span v-if="!group.expanded && longTailSelectedCount > 0" class="tier-selected-pill">
                  已选 {{ longTailSelectedCount }}
                </span>
              </span>
              <span class="tier-toggle-hint">{{ group.expanded ? '收起' : '点击展开' }}</span>
            </button>

            <div v-else class="tier-group-header">
              <span class="tier-group-left">
                <span class="tier-dot" :data-tier="group.tier" aria-hidden="true"></span>
                <span class="tier-group-title">{{ group.label }}</span>
                <span class="tier-group-range">{{ group.range }}</span>
                <span class="tier-group-count">{{ group.items.length }}</span>
              </span>
            </div>

            <template v-if="group.expanded">
              <div v-if="group.items.length === 0" class="tier-empty-hint">
                该分段暂无标签
              </div>

              <label
                v-for="row in group.items"
                :key="row.key"
                class="probe-tag-row"
                :class="{
                  'is-selected': !row.isExisting && selectedKeys.has(row.key),
                  'is-existing': row.isExisting,
                  'is-suspected-other': !row.isExisting && Boolean(row.suspectedOtherModel),
                }"
              >
                <input
                  type="checkbox"
                  class="row-checkbox-input"
                  :checked="!row.isExisting && selectedKeys.has(row.key)"
                  :disabled="row.isExisting"
                  :aria-label="row.isExisting ? `${row.tag}（已有）` : row.tag"
                  @change="toggleRow(row)"
                />
                <span class="row-checkbox" aria-hidden="true">
                  <span
                    v-if="!row.isExisting && selectedKeys.has(row.key)"
                    class="row-checkbox-check"
                    v-html="withSize(icons.check, 10, 2.8)"
                  ></span>
                </span>

                <span class="row-main">
                  <span class="row-tag-text" :title="row.tag">{{ row.tag }}</span>
                  <span
                    v-if="row.isQuery"
                    class="tag-pill tag-pill--query"
                    title="本次探测的查询标签"
                  >查询词</span>
                  <span
                    v-if="row.isOfficial"
                    class="tag-pill tag-pill--official"
                    title="模型官方 BOOTH 页面自带的标签"
                  >官方页</span>
                  <span
                    v-if="row.suspectedOtherModel"
                    class="tag-pill tag-pill--other-model"
                    :title="`该标签属于已知其他模型「${row.suspectedOtherModel}」，已默认排除勾选`"
                  >疑似其他模型 · {{ row.suspectedOtherModel }}</span>
                  <span
                    v-if="row.isExisting"
                    class="tag-pill tag-pill--existing"
                    title="目标中已包含该标签，不可重复勾选"
                  >已有</span>
                </span>

                <span
                  class="row-freq"
                  :title="`在 ${probeResult.sampled} 件样本商品中出现 ${row.count} 次（${row.percent}%）`"
                >
                  <span class="row-freq-text">{{ row.count }}/{{ probeResult.sampled }}</span>
                  <span class="row-freq-track" aria-hidden="true">
                    <span
                      class="row-freq-fill"
                      :data-tier="row.tier"
                      :style="{ width: `${row.percent}%` }"
                    ></span>
                  </span>
                </span>

                <span
                  class="tag-heat"
                  :data-level="row.heatLevel"
                  :data-stale="row.heatStale || undefined"
                  :title="row.heatTitle"
                >{{ row.heatText ?? '—' }}</span>
              </label>
            </template>
          </template>
        </div>
      </template>
    </div>

    <template #footer>
      <div class="probe-modal-footer">
        <!-- 底部容量与超限警告条 -->
        <div
          class="tag-capacity"
          :class="{ 'is-overflow': isOverflow }"
        >
          <div class="tag-capacity-row">
            <div class="tag-capacity-metrics">
              <span class="capacity-metric">
                <span class="capacity-dot capacity-dot--add" aria-hidden="true"></span>
                <span>已选 <strong>{{ selectedCount }}</strong> 个</span>
              </span>
              <span class="capacity-sep" aria-hidden="true">·</span>
              <span class="capacity-metric">
                <span class="capacity-dot capacity-dot--existing" aria-hidden="true"></span>
                <span>合并后 <strong>{{ totalAfterAdd }}</strong>/{{ tagLimit }}</span>
              </span>
            </div>
            <span v-if="isOverflow" class="capacity-overflow-pill">
              超出 {{ overflowCount }}
            </span>
          </div>

          <div class="tag-capacity-bar" aria-hidden="true">
            <span
              v-if="capacityBars.existing > 0"
              class="tag-capacity-segment tag-capacity-segment--existing"
              :style="{ width: `${capacityBars.existing}%` }"
            ></span>
            <span
              v-if="capacityBars.adding > 0"
              class="tag-capacity-segment tag-capacity-segment--add"
              :style="{ width: `${capacityBars.adding}%` }"
            ></span>
          </div>

          <div v-if="isOverflow" class="tag-capacity-warning">
            <span class="warning-icon" aria-hidden="true" v-html="withSize(icons.alertCircle, 12)"></span>
            <span>
              将超过 {{ tagLimit }} 个标签上限（超出 {{ overflowCount }} 个），仍可确认，应用时会按热度截断或后续清理
            </span>
          </div>
        </div>

        <label
          v-if="allowSavePreset"
          class="save-preset-row"
          :class="{ 'is-disabled': probing }"
        >
          <input
            v-model="saveAsPreset"
            type="checkbox"
            class="inline-check-input"
            :disabled="probing"
          />
          <span class="inline-check-box" aria-hidden="true">
            <span v-if="saveAsPreset" class="inline-check-mark" v-html="withSize(icons.check, 9, 3)"></span>
          </span>
          <span class="save-preset-text">同时保存为标签预设</span>
          <span v-if="resolvedPresetName" class="save-preset-name" :title="resolvedPresetName">
            （{{ resolvedPresetName }}）
          </span>
        </label>

        <div class="footer-action-row">
          <span class="footer-hint" :class="{ 'is-warning': selectedSuspectedCount > 0 }">
            <span
              class="footer-hint-icon"
              aria-hidden="true"
              v-html="withSize(selectedSuspectedCount > 0 ? icons.alertCircle : icons.info, 12)"
            ></span>
            <span v-if="selectedSuspectedCount > 0">
              已勾选 {{ selectedSuspectedCount }} 个疑似其他模型标签，请注意核对
            </span>
            <span v-else>
              高频项常含跨模型共现词，已自动跳过已知其他模型标签
            </span>
          </span>
          <div class="footer-actions">
            <button
              type="button"
              class="booth-btn booth-btn-md booth-btn-secondary"
              @click="handleClose"
            >取消</button>
            <button
              type="button"
              class="booth-btn booth-btn-md booth-btn-primary"
              :disabled="selectedCount === 0 || probing"
              @click="handleConfirm"
            >添加 {{ selectedCount }} 个标签</button>
          </div>
        </div>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.probe-tags-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.btn-icon.is-spinning {
  animation: probe-spin 0.9s linear infinite;
}

/* 顶部探测控制区 */
.probe-controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius);
}

.probe-query-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.probe-tags-body input.probe-query-input[type="text"] {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 4px 10px;
  font-size: 12px;
}

.probe-submit-btn {
  height: 30px;
  padding: 0 10px;
  gap: 4px;
  font-size: 12px;
  flex-shrink: 0;
}

.probe-submit-btn:hover:not(:disabled),
.probe-submit-btn:active:not(:disabled) {
  transform: none;
}

.probe-options-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.probe-options-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

/* 适配模型快速切换条 */
.quick-queries-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.quick-queries-pills {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 1px 0;
}

.quick-queries-pills::-webkit-scrollbar {
  display: none;
}

.quick-query-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  max-width: 140px;
  padding: 0 7px;
  border-radius: var(--be-radius-full);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
  color: var(--be-color-text-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.quick-query-pill:hover:not(:disabled) {
  background: var(--be-color-gray-100);
  border-color: var(--be-color-border-hover);
  color: var(--be-color-text);
}

.quick-query-pill.is-unmatched {
  border-color: #fde68a;
  background: #fffbeb;
  color: #92400e;
}

.quick-query-pill.is-unmatched:hover:not(:disabled) {
  background: #fef3c7;
  border-color: #fcd34d;
  color: #78350f;
}

.quick-query-pill.is-active {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #1d4ed8;
  font-weight: 600;
}

.quick-query-pill.is-active.is-unmatched {
  background: #eff6ff;
  border-color: #60a5fa;
  color: #1d4ed8;
}

.quick-query-pill:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.quick-query-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #f59e0b;
  flex-shrink: 0;
}

.quick-query-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 内联紧凑复选框（过滤多模型合集 / 同时保存为预设） */
.crowded-filter-toggle,
.save-preset-row {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--be-color-text-secondary);
  cursor: pointer;
  user-select: none;
  line-height: 1.3;
}

.crowded-filter-toggle:hover:not(.is-disabled),
.save-preset-row:hover:not(.is-disabled) {
  color: var(--be-color-text);
}

.crowded-filter-toggle.is-disabled,
.save-preset-row.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.inline-check-input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}

.inline-check-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  border-radius: 3px;
  border: 1.5px solid var(--be-color-gray-300);
  background: var(--be-color-bg);
  color: #ffffff;
  flex-shrink: 0;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.inline-check-input:checked + .inline-check-box {
  background: var(--be-color-primary);
  border-color: var(--be-color-primary);
}

.inline-check-input:focus-visible + .inline-check-box {
  border-color: var(--be-color-primary);
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
}

.inline-check-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.official-quick-btn {
  margin-top: 4px;
  height: 26px;
  padding: 0 10px;
  font-size: 11px;
}

.sample-control {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.option-label {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  white-space: nowrap;
}

.sample-segmented {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--be-color-gray-300);
  border-radius: var(--be-radius);
  background: var(--be-color-bg);
  overflow: hidden;
}

.sample-segmented .segment-btn {
  min-width: 30px;
  min-height: 22px;
  height: 22px;
  padding: 0 7px;
  border: none;
  border-right: 1px solid var(--be-color-border);
  border-radius: 0;
  background: transparent;
  color: var(--be-color-gray-600);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.sample-segmented .segment-btn:last-child {
  border-right: none;
}

.sample-segmented .segment-btn:hover:not(:disabled) {
  background: var(--be-color-gray-100);
  color: var(--be-color-gray-800);
  transform: none;
}

.sample-segmented .segment-btn:active:not(:disabled) {
  transform: none;
}

.sample-segmented .segment-btn.is-active {
  background: #eff6ff;
  color: #2563eb;
  font-weight: 600;
}

.sample-segmented .segment-btn.is-active:hover:not(:disabled) {
  background: #dbeafe;
  color: #1d4ed8;
}

.force-probe-btn {
  height: 24px;
  padding: 0 8px;
  gap: 4px;
  font-size: 11px;
  flex-shrink: 0;
}

.force-probe-btn:hover:not(:disabled),
.force-probe-btn:active:not(:disabled) {
  transform: none;
}

/* 探测进度卡片 */
.probe-status-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 10px;
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius);
}

.status-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.status-card-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.progress-pill {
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

.status-msg {
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cancel-btn {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  flex-shrink: 0;
}

.cancel-btn:hover:not(:disabled),
.cancel-btn:active:not(:disabled) {
  transform: none;
}

.progress-track {
  position: relative;
  width: 100%;
  height: 3px;
  border-radius: var(--be-radius-full);
  background: #dbeafe;
  overflow: hidden;
}

.progress-fill {
  display: block;
  height: 100%;
  background: #3b82f6;
  border-radius: var(--be-radius-full);
  transition: width 0.2s ease;
}

.progress-fill.is-indeterminate {
  width: 35%;
  animation: probe-indeterminate 1.2s ease-in-out infinite;
}

/* 错误状态 */
.probe-error-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: var(--be-radius);
  color: #991b1b;
}

.error-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #dc2626;
  flex-shrink: 0;
}

.error-body {
  flex: 1;
  min-width: 0;
}

.error-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
}

.error-desc {
  font-size: 11px;
  color: #b91c1c;
  line-height: 1.4;
  margin-top: 2px;
  word-break: break-word;
}

.retry-btn {
  height: 26px;
  padding: 0 10px;
  font-size: 11px;
  flex-shrink: 0;
}

.retry-btn:hover:not(:disabled),
.retry-btn:active:not(:disabled) {
  transform: none;
}

/* 初始态 & 空态 */
.probe-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 6px;
  padding: 28px 16px;
  background: var(--be-color-bg-secondary);
  border: 1px dashed var(--be-color-border-hover);
  border-radius: var(--be-radius);
}

.placeholder-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  background: rgba(59, 130, 246, 0.08);
  color: var(--be-color-primary);
  margin-bottom: 2px;
}

.placeholder-icon.is-muted {
  background: var(--be-color-gray-100);
  color: var(--be-color-text-muted);
}

.placeholder-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--be-color-text);
}

.placeholder-desc {
  margin: 0;
  max-width: 310px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--be-color-text-secondary);
}

/* 样本摘要 & 热度查询栏 */
.result-meta-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.result-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.result-meta-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
  flex: 1;
  font-size: 11px;
  color: var(--be-color-text-secondary);
  font-variant-numeric: tabular-nums;
}

.meta-msg {
  min-width: 0;
  line-height: 1.4;
}

.meta-msg strong {
  font-weight: 600;
  color: var(--be-color-text);
}

.cache-pill {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-gray-100);
  border: 1px solid var(--be-color-border);
  color: var(--be-color-text-secondary);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
}

.fallback-pill {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 6px;
  border-radius: var(--be-radius-full);
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #b45309;
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
}

.heat-query-btn {
  height: 24px;
  padding: 0 8px;
  gap: 4px;
  font-size: 11px;
  flex-shrink: 0;
}

.heat-query-btn:hover:not(:disabled),
.heat-query-btn:active:not(:disabled) {
  transform: none;
}

.heat-query-btn.is-refreshing {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

/* 分段筛选与快速选择 */
.tier-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.tier-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--be-color-gray-100);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius);
}

.tier-tab {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: var(--be-radius-sm);
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}

.tier-tab:hover {
  color: var(--be-color-text);
}

.tier-tab.is-active {
  background: var(--be-color-bg);
  border-color: var(--be-color-border);
  color: #2563eb;
  font-weight: 600;
  box-shadow: var(--be-shadow-sm);
}

.tier-tab:focus {
  outline: none;
}

.tier-tab:focus-visible {
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
}

.tier-tab-count {
  font-size: 10px;
  color: var(--be-color-text-muted);
  font-variant-numeric: tabular-nums;
}

.tier-tab.is-active .tier-tab-count {
  color: #60a5fa;
}

.quick-actions {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: auto;
}

.quick-core-btn {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

.quick-core-btn:hover:not(:disabled) {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
  transform: none;
}

.quick-core-btn:active:not(:disabled) {
  background: #bfdbfe;
  transform: none;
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

/* 结果列表 */
.probe-tags-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: clamp(160px, 36vh, 300px);
  overflow-y: auto;
  padding: 3px;
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
}

.tier-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 4px 6px;
  margin-top: 2px;
  border: none;
  border-radius: var(--be-radius-sm);
  background: transparent;
  font-family: inherit;
  font-size: 11px;
  color: var(--be-color-text-secondary);
  text-align: left;
}

.tier-group-header:first-child {
  margin-top: 0;
}

.tier-group-header.is-collapsible {
  cursor: pointer;
  background: var(--be-color-gray-100);
  border: 1px solid var(--be-color-border-light);
  transition: background 0.12s ease, border-color 0.12s ease;
}

.tier-group-header.is-collapsible:hover {
  background: var(--be-color-gray-200);
  border-color: var(--be-color-border);
}

.tier-group-header.is-collapsible:focus {
  outline: none;
}

.tier-group-header.is-collapsible:focus-visible {
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
}

.tier-group-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.tier-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--be-color-text-secondary);
}

.tier-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.tier-dot[data-tier="core"] {
  background: #2563eb;
}

.tier-dot[data-tier="common"] {
  background: #60a5fa;
}

.tier-dot[data-tier="longtail"] {
  background: #94a3b8;
}

.tier-group-title {
  font-weight: 600;
  color: var(--be-color-text);
}

.tier-group-range {
  font-size: 10px;
  color: var(--be-color-text-muted);
  font-variant-numeric: tabular-nums;
}

.tier-group-count {
  display: inline-flex;
  align-items: center;
  height: 15px;
  padding: 0 5px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  color: var(--be-color-text-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.tier-selected-pill {
  display: inline-flex;
  align-items: center;
  height: 15px;
  padding: 0 5px;
  border-radius: var(--be-radius-full);
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
  font-size: 9.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.tier-toggle-hint {
  font-size: 10px;
  color: var(--be-color-text-muted);
  flex-shrink: 0;
}

.tier-empty-hint {
  padding: 14px 8px;
  text-align: center;
  font-size: 11.5px;
  color: var(--be-color-text-muted);
}

/* 标签行 */
.probe-tag-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 4px 8px;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius-sm);
  cursor: pointer;
  user-select: none;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.probe-tag-row:hover:not(.is-existing) {
  background: var(--be-color-bg-hover);
  border-color: var(--be-color-border);
}

.probe-tag-row.is-selected {
  background: #eff6ff;
  border-color: #bfdbfe;
}

.probe-tag-row.is-selected:hover {
  background: #dbeafe;
  border-color: #93c5fd;
}

.probe-tag-row.is-existing {
  background: var(--be-color-bg-secondary);
  border-color: var(--be-color-border-light);
  cursor: default;
  opacity: 0.65;
}

.probe-tag-row.is-suspected-other {
  background: #fafafa;
  border-color: var(--be-color-border-light);
  opacity: 0.72;
}

.probe-tag-row.is-suspected-other:hover {
  opacity: 0.95;
  background: #fffbeb;
  border-color: #fde68a;
}

.probe-tag-row.is-suspected-other.is-selected {
  opacity: 1;
  background: #fffbeb;
  border-color: #fcd34d;
}

.probe-tag-row.is-suspected-other.is-selected:hover {
  background: #fef3c7;
  border-color: #f59e0b;
}

.probe-tag-row.is-suspected-other.is-selected .row-checkbox {
  background: #d97706;
  border-color: #d97706;
}

.probe-tag-row.is-suspected-other.is-selected .row-tag-text {
  color: #92400e;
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

.probe-tag-row:hover:not(.is-existing) .row-checkbox {
  border-color: var(--be-color-gray-400);
}

.probe-tag-row.is-selected .row-checkbox {
  background: var(--be-color-primary);
  border-color: var(--be-color-primary);
}

.probe-tag-row.is-existing .row-checkbox {
  background: var(--be-color-gray-100);
  border-color: var(--be-color-gray-300);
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
  gap: 5px;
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

.probe-tag-row.is-selected .row-tag-text {
  color: #1e3a8a;
  font-weight: 500;
}

.tag-pill {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--be-radius-full);
  font-size: 9.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

.tag-pill--query {
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
}

.tag-pill--official {
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #047857;
}

.tag-pill--other-model {
  max-width: 148px;
  overflow: hidden;
  text-overflow: ellipsis;
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #b45309;
}

.tag-pill--existing {
  background: #f1f5f9;
  border: 1px solid #cbd5e1;
  color: #64748b;
}

/* 频次比例列 */
.row-freq {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  width: 44px;
  flex-shrink: 0;
}

.row-freq-text {
  font-size: 10px;
  font-weight: 600;
  color: var(--be-color-text-secondary);
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}

.row-freq-track {
  width: 100%;
  height: 3px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-gray-200);
  overflow: hidden;
}

.row-freq-fill {
  display: block;
  height: 100%;
  border-radius: var(--be-radius-full);
}

.row-freq-fill[data-tier="core"] {
  background: #2563eb;
}

.row-freq-fill[data-tier="common"] {
  background: #60a5fa;
}

.row-freq-fill[data-tier="longtail"] {
  background: #94a3b8;
}

/* 与 CleanTagsModal / SelectTagModal / TagsSection 一致的四级热度胶囊 */
.tag-heat {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  flex-shrink: 0;
  min-width: 52px;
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

/* 底部容量条与操作栏 */
.probe-modal-footer {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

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

.capacity-dot--add {
  background: #3b82f6;
}

.tag-capacity.is-overflow .capacity-dot--add {
  background: #f59e0b;
}

.capacity-overflow-pill {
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

.tag-capacity-segment--existing + .tag-capacity-segment--add {
  box-shadow: inset 1px 0 0 #ffffff;
}

.tag-capacity-segment--add {
  background: #3b82f6;
}

.tag-capacity.is-overflow .tag-capacity-segment--add {
  background: #f59e0b;
}

.tag-capacity-warning {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding-top: 2px;
  font-size: 10.5px;
  line-height: 1.45;
  color: #92400e;
}

.warning-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
  color: #d97706;
}

.save-preset-row {
  display: flex;
  width: 100%;
  padding: 5px 8px;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius-sm);
  font-size: 11px;
  color: var(--be-color-text);
  min-width: 0;
}

.save-preset-text {
  font-weight: 500;
  flex-shrink: 0;
}

.save-preset-name {
  color: var(--be-color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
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
  flex: 1 1 130px;
  min-width: 0;
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--be-color-text-secondary);
}

.footer-hint.is-warning {
  color: #b45309;
}

.footer-hint.is-warning .footer-hint-icon {
  color: #d97706;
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

@keyframes probe-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes probe-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(300%);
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
  .progress-fill.is-indeterminate,
  .tag-heat {
    animation: none;
  }

  .probe-tag-row,
  .row-checkbox,
  .tier-tab,
  .tier-group-header.is-collapsible,
  .tag-capacity,
  .tag-capacity-segment,
  .progress-fill {
    transition: none;
  }
}
</style>
