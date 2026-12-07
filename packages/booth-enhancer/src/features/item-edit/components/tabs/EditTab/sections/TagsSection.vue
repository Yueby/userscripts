<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { ItemEditAPI } from '../../../../../../api/item-edit';
import {
  formatHeat, getTagHeat, getTagHeatTitle, heatLevel, normalizeTag,
  refreshTagHeat, TAG_LIMIT, uniqueTags,
} from '../../../../../../utils/tagHeat';
import { useStorage } from '../../../../composables';
import type { ItemData, ItemEditConfig, Node, NodeTree, TagData } from '../../../../config-types';
import {
  applyTagsToPage,
  buildKnownModelsFromTrees,
  buildTagGroupsForNodes,
  collectAdaptedItemNodes,
  extractNameTokens,
  findUnmatchedAdaptedItems,
  formatApplyTagsToast,
  planGroupedTags,
  resolveTagNodeIdsForItem,
} from '../../../../utils/tagWorkflow';
import { ContextMenu, PreviewBox, SectionHeader, type MenuItem } from '../../../ui';
import { icons, withSize } from '../../../ui/icons';
import { toast } from '../../../ui/Toast';
import CleanTagsModal from '../modals/CleanTagsModal.vue';
import ProbeTagsModal, { type ProbeConfirmMeta, type ProbeQuickQuery } from '../modals/ProbeTagsModal.vue';
import SelectTagModal from '../modals/SelectTagModal.vue';

const props = defineProps<{
  itemConfig: ItemEditConfig;
  api: ItemEditAPI;
  itemTree: NodeTree<ItemData>;
  tagTree: NodeTree<TagData>;
}>();

const emit = defineEmits<{
  applied: [];
}>();

const { createNode } = useStorage();

// Modal 与菜单状态
const showSelectTagModal = ref(false);
const showCleanTagsModal = ref(false);
const showProbeTagsModal = ref(false);
const probeTargetItemId = ref<string | null>(null);
const moreMenu = ref({ show: false, x: 0, y: 0 });
const NEAR_LIMIT_THRESHOLD = 90;

function getCleanProbeQuery(rawName: string): string {
  const stripped = rawName
    .replace(/^\s*(?:【[^】]*】|\[[^\]]*\])+\s*/g, '')
    .trim();
  const base = stripped || rawName.trim();
  const tokens = extractNameTokens(base);
  return tokens[0] || base;
}

function mergeUniqueTags(existing: string[], incoming: string[]): { merged: string[]; added: string[] } {
  const seen = new Set(existing.map(normalizeTag).filter(Boolean));
  const added: string[] = [];
  for (const raw of incoming) {
    const trimmed = raw.trim();
    const key = normalizeTag(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(trimmed);
  }
  return { merged: [...existing, ...added], added };
}

const allTags = computed(() => uniqueTags(
  (props.itemConfig.tagNodeIds || []).flatMap(id => props.tagTree.nodes[id]?.data?.tags ?? []),
));
const tagGroups = computed(() => buildTagGroupsForNodes(
  props.itemConfig.tagNodeIds || [],
  props.tagTree,
  2,
));
const badges = computed(() => allTags.value.map(tag => {
  const heat = getTagHeat(tag);
  return {
    tag,
    count: heat ? formatHeat(heat.count) : undefined,
    level: heat ? heatLevel(heat.count) : undefined,
    stale: heat?.stale,
    title: getTagHeatTitle(tag),
  };
}));

const adaptedItems = computed(() => collectAdaptedItemNodes(props.itemConfig, props.itemTree));
const unmatchedItems = computed(() => (
  findUnmatchedAdaptedItems(props.itemConfig, props.itemTree, props.tagTree)
));
const knownModels = computed(() => buildKnownModelsFromTrees(props.itemTree, props.tagTree));

const pageTags = ref(props.api.getTagTexts());
const applyPlan = computed(() => (
  planGroupedTags(tagGroups.value, pageTags.value, pageTags.value.length)
));
const applying = ref(false);
const refreshing = ref(false);
const refreshStatus = ref('');
let tagObserver: MutationObserver | undefined;

// 仅用于视图展示的计算属性
const remainingSlots = computed(() => Math.max(0, TAG_LIMIT - pageTags.value.length - applyPlan.value.picked.length));
const capacityBars = computed(() => {
  const existing = Math.min(100, (pageTags.value.length / TAG_LIMIT) * 100);
  const add = Math.min(100 - existing, (applyPlan.value.picked.length / TAG_LIMIT) * 100);
  return { existing, add };
});
const refreshProgress = computed(() => refreshStatus.value.match(/\d+\/\d+/)?.[0] ?? '');
const needsCleanAttention = computed(() => (
  pageTags.value.length >= NEAR_LIMIT_THRESHOLD || applyPlan.value.dropped.length > 0
));
const showCapacityStatus = computed(() => (
  allTags.value.length > 0 || pageTags.value.length >= NEAR_LIMIT_THRESHOLD
));
const suggestedCleanCount = computed(() => {
  if (applyPlan.value.dropped.length > 0) return applyPlan.value.dropped.length;
  if (pageTags.value.length >= NEAR_LIMIT_THRESHOLD) {
    return Math.max(1, pageTags.value.length - (NEAR_LIMIT_THRESHOLD - 10));
  }
  return 0;
});

const probeQuickQueries = computed<ProbeQuickQuery[]>(() => {
  const unmatchedSet = new Set(unmatchedItems.value.map(item => item.id));
  const ordered = [
    ...unmatchedItems.value,
    ...adaptedItems.value.filter(item => !unmatchedSet.has(item.id)),
  ];
  return ordered.map(item => {
    const label = (item.data?.itemName || item.name || '').trim();
    return {
      id: item.id,
      label,
      query: getCleanProbeQuery(label),
      unmatched: unmatchedSet.has(item.id),
      itemUrl: item.data?.itemUrl,
    };
  }).filter(item => Boolean(item.query));
});

const probeInitialQuery = computed(() => {
  if (probeTargetItemId.value) {
    const target = props.itemTree.nodes[probeTargetItemId.value];
    const targetName = (target?.data?.itemName || target?.name || '').trim();
    if (targetName) return getCleanProbeQuery(targetName);
  }
  if (unmatchedItems.value.length > 0) {
    const first = unmatchedItems.value[0];
    const firstName = (first.data?.itemName || first.name || '').trim();
    if (firstName) return getCleanProbeQuery(firstName);
  }
  if (adaptedItems.value.length > 0) {
    const first = adaptedItems.value[0];
    const firstName = (first.data?.itemName || first.name || '').trim();
    if (firstName) return getCleanProbeQuery(firstName);
  }
  for (const id of props.itemConfig.tagNodeIds || []) {
    const name = props.tagTree.nodes[id]?.name?.trim();
    if (name) return name;
  }
  return props.itemConfig.itemName?.trim() || props.api.name?.trim() || '';
});

const probePresetNameHint = computed(() => {
  if (probeTargetItemId.value) {
    const target = props.itemTree.nodes[probeTargetItemId.value];
    const name = (target?.data?.itemName || target?.name || '').trim();
    if (name) return name;
  }
  return undefined;
});

const moreMenuItems = computed<MenuItem[]>(() => [
  {
    label: refreshing.value ? (refreshStatus.value || '正在刷新标签热度...') : '刷新标签热度',
    icon: withSize(icons.refresh, 14),
    disabled: refreshing.value || !allTags.value.length,
    action: () => {
      void handleRefreshHeat();
    },
  },
  {
    label: needsCleanAttention.value ? '清理低热度标签（建议）' : '清理低热度标签',
    icon: withSize(icons.broom, 14),
    disabled: !pageTags.value.length,
    separator: true,
    action: () => {
      openCleanTagsModal();
    },
  },
  {
    label: '按 Variations 重新匹配（覆盖手动选择）',
    icon: withSize(icons.magic, 14),
    action: () => {
      handleResync();
    },
  },
]);

function toggleMoreMenu(event: MouseEvent): void {
  if (moreMenu.value.show) {
    moreMenu.value.show = false;
    return;
  }
  const btn = event.currentTarget as HTMLElement | null;
  const rect = btn?.getBoundingClientRect();
  moreMenu.value = {
    show: true,
    x: rect ? rect.left : event.clientX,
    y: rect ? rect.bottom + 4 : event.clientY,
  };
}

function openCleanTagsModal(): void {
  pageTags.value = props.api.getTagTexts();
  showCleanTagsModal.value = true;
}

function openProbeTagsModal(itemNode?: Node<ItemData>): void {
  probeTargetItemId.value = itemNode?.id ?? null;
  pageTags.value = props.api.getTagTexts();
  showProbeTagsModal.value = true;
}

watch(allTags, (tags, _, onCleanup) => {
  if (!tags.length) return;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    void refreshTagHeat(tags, { signal: controller.signal }).catch(() => {});
  }, 800);
  onCleanup(() => {
    clearTimeout(timer);
    controller.abort();
  });
}, { immediate: true });

async function handleRefreshHeat(): Promise<void> {
  if (refreshing.value || !allTags.value.length) return;
  refreshing.value = true;
  let lastToast = -Infinity;
  try {
    const { ok, failed } = await refreshTagHeat(allTags.value, {
      force: true,
      onProgress(done, total) {
        refreshStatus.value = `热度刷新中 ${done}/${total}`;
        if (done < total && Date.now() - lastToast >= 3000) {
          lastToast = Date.now();
          toast.info(refreshStatus.value);
        }
      },
    });
    if (failed.length) toast.error(`已刷新 ${ok} 个标签的热度，${failed.length} 个刷新失败`);
    else toast.success(`已刷新 ${ok} 个标签的热度`);
  } catch {
    toast.error('保存标签热度失败');
  } finally {
    refreshing.value = false;
    refreshStatus.value = '';
  }
}

// 智能匹配标签节点（优先使用模型显式关联，再按模型名安全匹配）
// @param mode - 'merge': 只添加新匹配（保留手动选择）；'replace': 完全替换（覆盖手动选择）
// @param silent - 是否静默（不显示 toast）
function smartFetchTags(mode: 'merge' | 'replace' = 'merge', silent = false): void {
  const matchedNodeIds = new Set<string>();

  for (const itemNode of collectAdaptedItemNodes(props.itemConfig, props.itemTree)) {
    for (const tagNodeId of resolveTagNodeIdsForItem(itemNode, props.tagTree)) {
      matchedNodeIds.add(tagNodeId);
    }
  }
  
  if (!props.itemConfig.tagNodeIds) {
    props.itemConfig.tagNodeIds = [];
  }
  
  const existing = props.itemConfig.tagNodeIds;
  let finalIds: string[];
  let addedCount = 0;
  
  if (mode === 'replace') {
    finalIds = Array.from(matchedNodeIds);
    addedCount = matchedNodeIds.size;
  } else {
    // merge: 保留已有的，只添加新匹配
    const existingSet = new Set(existing);
    const newlyAdded: string[] = [];
    matchedNodeIds.forEach(id => {
      if (!existingSet.has(id)) {
        newlyAdded.push(id);
      }
    });
    finalIds = [...existing, ...newlyAdded];
    addedCount = newlyAdded.length;
  }
  
  // 使用变异方法更新，确保触发响应式
  props.itemConfig.tagNodeIds.splice(0, props.itemConfig.tagNodeIds.length, ...finalIds);
  
  if (!silent) {
    if (mode === 'replace') {
      toast.success(`已匹配 ${matchedNodeIds.size} 个标签节点`);
    } else if (addedCount > 0) {
      toast.success(`已新增 ${addedCount} 个匹配的标签节点`);
    } else {
      toast.info('未发现新的匹配');
    }
  }
}

// 手动触发完全重新匹配（清空后重新匹配）
function handleResync(): void {
  smartFetchTags('replace', false);
}

// 自动监听 variations 变化（merge 模式，避免覆盖手动选择）
watch(
  () => props.itemConfig.variations,
  () => {
    smartFetchTags('merge', true);
  },
  { deep: true }
);

// 首次挂载：如果 config 里还没有 tagNodeIds，自动跑一次匹配
// （合并模式下不会覆盖任何东西，对有手动选择的 config 无影响）
onMounted(() => {
  if ((props.itemConfig.tagNodeIds?.length ?? 0) === 0) {
    smartFetchTags('merge', true);
  }
  pageTags.value = props.api.getTagTexts();
  const container = document.getElementById('item_tag');
  if (container) {
    tagObserver = new MutationObserver(() => {
      pageTags.value = props.api.getTagTexts();
    });
    tagObserver.observe(container.parentElement ?? container, {
      childList: true, subtree: true, characterData: true,
    });
  }
});
onUnmounted(() => tagObserver?.disconnect());

// 应用指定标签列表到页面（不修改预设树）
async function applyTagList(tags: string[]): Promise<void> {
  if (applying.value) return;
  if (tags.length === 0) {
    toast.info('没有可应用的标签');
    return;
  }

  applying.value = true;
  try {
    const result = await applyTagsToPage(props.api, tags);
    const notice = formatApplyTagsToast(result);
    toast[notice.type](notice.message);
    if (result.added.length) emit('applied');
  } finally {
    applying.value = false;
  }
}

// 按预设分组保底配额应用标签到页面
async function applyTags(): Promise<void> {
  if (applying.value) return;
  if (tagGroups.value.length === 0) {
    toast.info('没有可应用的标签');
    return;
  }

  applying.value = true;
  try {
    const result = await applyTagsToPage(props.api, tagGroups.value);
    const notice = formatApplyTagsToast(result);
    toast[notice.type](notice.message);
    if (result.added.length) emit('applied');
  } finally {
    applying.value = false;
  }
}

function saveProbedTagsAsPreset(tags: string[], meta: ProbeConfirmMeta): void {
  const presetName = meta.presetName.trim() || meta.query.trim();
  if (!presetName || tags.length === 0) return;

  const itemNode = meta.quickQueryId ? props.itemTree.nodes[meta.quickQueryId] : undefined;
  const explicitItemTagIds = (itemNode?.data?.tagNodeIds ?? []).filter(
    id => Boolean(props.tagTree.nodes[id]?.data?.tags),
  );

  const normalizedNameKeys = new Set(
    [presetName, getCleanProbeQuery(presetName), meta.query].map(normalizeTag).filter(Boolean),
  );

  let targetTagNode = explicitItemTagIds.length > 0
    ? props.tagTree.nodes[explicitItemTagIds[0]]
    : Object.values(props.tagTree.nodes).find(
      node => Boolean(node.data?.tags) && normalizedNameKeys.has(normalizeTag(node.name)),
    );

  if (targetTagNode?.data) {
    const { merged, added } = mergeUniqueTags(targetTagNode.data.tags, tags);
    if (added.length > 0) {
      targetTagNode.data = { tags: merged };
      targetTagNode.updatedAt = Date.now();
    }
  } else {
    targetTagNode = createNode(
      props.tagTree,
      getCleanProbeQuery(presetName) || presetName,
      { tags: uniqueTags(tags) },
      null,
    );
  }

  if (!props.itemConfig.tagNodeIds) {
    props.itemConfig.tagNodeIds = [];
  }
  if (!props.itemConfig.tagNodeIds.includes(targetTagNode.id)) {
    props.itemConfig.tagNodeIds.push(targetTagNode.id);
  }

  if (itemNode?.data) {
    const nextItemLinks = [...new Set([...(itemNode.data.tagNodeIds ?? []), targetTagNode.id])];
    itemNode.data.tagNodeIds = nextItemLinks;
    itemNode.updatedAt = Date.now();
  }

  toast.info(`已同步保存至标签预设「${targetTagNode.name}」`);
}

// 探测推荐标签确认后直接应用到页面（按需同步保存为预设）
function handleProbeConfirm(tags: string[], meta?: ProbeConfirmMeta): void {
  if (meta?.saveAsPreset) {
    saveProbedTagsAsPreset(tags, meta);
  }
  void applyTagList(tags);
}

// 暴露方法给父组件
defineExpose({
  applyTags
});
</script>

<template>
  <SectionHeader title="Tags" collapsible section-id="edit-tags">
    <template #actions>
      <span
        v-if="refreshing && refreshProgress"
        class="refresh-progress"
        aria-live="polite"
      >{{ refreshProgress }}</span>
      <button
        class="booth-btn booth-btn-sm booth-btn-ghost"
        type="button"
        title="探测推荐标签"
        aria-label="探测推荐标签"
        :disabled="applying"
        @click="openProbeTagsModal()"
      >
        <span class="btn-icon" v-html="withSize(icons.radar, 14)"></span>
      </button>
      <button
        class="booth-btn booth-btn-sm booth-btn-ghost more-actions-btn"
        :class="{ 'has-attention': needsCleanAttention && pageTags.length > 0 }"
        type="button"
        title="更多标签操作"
        aria-label="更多标签操作"
        @click.stop="toggleMoreMenu($event)"
      >
        <span class="btn-icon" v-html="withSize(icons.moreVertical, 14)"></span>
        <span v-if="needsCleanAttention && pageTags.length > 0" class="more-attention-dot" aria-hidden="true"></span>
      </button>
      <button 
        class="booth-btn booth-btn-sm booth-btn-secondary" 
        type="button"
        title="选择标签预设"
        @click="showSelectTagModal = true"
      >
        <span class="btn-icon" v-html="withSize(icons.edit, 14)"></span>
      </button>
      <button 
        class="booth-btn booth-btn-sm booth-btn-primary" 
        type="button"
        title="应用到页面"
        :disabled="applying"
        @click="applyTags"
      >
        <span class="btn-icon" v-html="withSize(icons.send, 14)"></span>
      </button>
    </template>
    
    <PreviewBox>
      <div v-if="allTags.length > 0" class="tag-badges-wrapper">
        <span
          v-for="badge in badges"
          :key="badge.tag"
          class="tag-badge"
          :class="{ 'has-heat': badge.count !== undefined }"
          :data-level="badge.level"
          :title="badge.title"
        >
          <span class="tag-text">{{ badge.tag }}</span>
          <span
            v-if="badge.count !== undefined"
            class="tag-heat"
            :data-stale="badge.stale || undefined"
          >{{ badge.count }}</span>
        </span>
      </div>
      <div v-else class="tags-empty-state">
        <span class="be-text-secondary">标签会根据 Variations 自动匹配，也可手动选择或</span>
        <button
          type="button"
          class="empty-probe-link"
          :disabled="applying"
          @click="openProbeTagsModal()"
        >
          <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 11)"></span>
          <span>探测推荐标签</span>
        </button>
      </div>
    </PreviewBox>

    <!-- 未关联标签的适配模型提示条 -->
    <div v-if="unmatchedItems.length > 0" class="unmatched-models-strip">
      <div class="unmatched-models-label">
        <span class="unmatched-dot" aria-hidden="true"></span>
        <span>有 <strong>{{ unmatchedItems.length }}</strong> 个适配模型未关联标签：</span>
      </div>
      <div class="unmatched-models-pills">
        <button
          v-for="item in unmatchedItems.slice(0, 4)"
          :key="item.id"
          type="button"
          class="unmatched-model-pill"
          :title="`点击为「${item.data?.itemName || item.name}」探测推荐标签`"
          :disabled="applying"
          @click="openProbeTagsModal(item)"
        >
          <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 10)"></span>
          <span class="unmatched-model-name">{{ item.data?.itemName || item.name }}</span>
        </button>
        <button
          v-if="unmatchedItems.length > 4"
          type="button"
          class="unmatched-model-pill unmatched-model-pill--more"
          title="在探测窗口中查看全部适配模型"
          :disabled="applying"
          @click="openProbeTagsModal()"
        >+{{ unmatchedItems.length - 4 }}</button>
      </div>
    </div>

    <!-- 标签容量与上限状态条 -->
    <div
      v-if="showCapacityStatus"
      class="tag-capacity"
      :class="{
        'is-overflow': applyPlan.dropped.length > 0,
        'is-near-limit': !applyPlan.dropped.length && pageTags.length >= NEAR_LIMIT_THRESHOLD,
      }"
    >
      <div class="tag-capacity-row">
        <div class="tag-capacity-metrics">
          <span class="capacity-metric">
            <span class="capacity-dot capacity-dot--existing" aria-hidden="true"></span>
            <span>已有 <strong>{{ pageTags.length }}</strong>/{{ TAG_LIMIT }}</span>
          </span>
          <span class="capacity-sep" aria-hidden="true">·</span>
          <span class="capacity-metric">
            <span class="capacity-dot capacity-dot--add" aria-hidden="true"></span>
            <span>本次添加 <strong>{{ applyPlan.picked.length }}</strong></span>
          </span>
          <span class="capacity-sep" aria-hidden="true">·</span>
          <span class="capacity-metric">
            <span>剩余 <strong>{{ remainingSlots }}</strong></span>
          </span>
        </div>
        <span v-if="applyPlan.dropped.length" class="capacity-overflow-pill">
          超出 {{ applyPlan.dropped.length }}
        </span>
      </div>

      <div class="tag-capacity-bar" aria-hidden="true">
        <span
          v-if="capacityBars.existing > 0"
          class="tag-capacity-segment tag-capacity-segment--existing"
          :style="{ width: `${capacityBars.existing}%` }"
        ></span>
        <span
          v-if="capacityBars.add > 0"
          class="tag-capacity-segment tag-capacity-segment--add"
          :style="{ width: `${capacityBars.add}%` }"
        ></span>
      </div>

      <div v-if="applyPlan.dropped.length" class="tag-capacity-warning">
        <span class="warning-icon" aria-hidden="true" v-html="withSize(icons.alertCircle, 12)"></span>
        <span class="warning-body">
          <span>超出的 {{ applyPlan.dropped.length }} 个标签按热度从低到高省略（每个预设保底保留 2 个核心高热标签）</span>
          <button
            type="button"
            class="capacity-clean-link"
            @click="openCleanTagsModal"
          >
            <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.broom, 11)"></span>
            <span>清理低热度标签</span>
          </button>
        </span>
      </div>

      <div v-else-if="pageTags.length >= NEAR_LIMIT_THRESHOLD" class="tag-capacity-warning">
        <span class="warning-icon" aria-hidden="true" v-html="withSize(icons.alertCircle, 12)"></span>
        <span class="warning-body">
          <span>页面标签接近上限（{{ pageTags.length }}/{{ TAG_LIMIT }}），可清理低热度标签腾出名额</span>
          <button
            type="button"
            class="capacity-clean-link"
            @click="openCleanTagsModal"
          >
            <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.broom, 11)"></span>
            <span>清理低热度标签</span>
          </button>
        </span>
      </div>
    </div>
  </SectionHeader>

  <!-- 选择标签预设 Modal -->
  <SelectTagModal
    :show="showSelectTagModal"
    :item-config="itemConfig"
    :tag-tree="tagTree"
    @close="showSelectTagModal = false"
    @save="showSelectTagModal = false"
  />

  <!-- 清理低热度标签 Modal -->
  <CleanTagsModal
    :show="showCleanTagsModal"
    :api="api"
    :page-tags="pageTags"
    :protected-tags="allTags"
    :suggested-count="suggestedCleanCount"
    @close="showCleanTagsModal = false"
  />

  <!-- 更多操作菜单 -->
  <ContextMenu
    :show="moreMenu.show"
    :x="moreMenu.x"
    :y="moreMenu.y"
    :items="moreMenuItems"
    @close="moreMenu.show = false"
  />

  <!-- 探测推荐标签 Modal（确认后直接应用到页面，可同步保存为预设） -->
  <ProbeTagsModal
    :show="showProbeTagsModal"
    :initial-query="probeInitialQuery"
    :existing-tags="pageTags"
    :known-models="knownModels"
    :quick-queries="probeQuickQueries"
    :allow-save-preset="true"
    :preset-name-hint="probePresetNameHint"
    @close="showProbeTagsModal = false"
    @confirm="handleProbeConfirm"
  />
</template>

<style scoped>
/* 头部操作图标与刷新进度 */
.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.refresh-progress {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--be-radius-full);
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  white-space: nowrap;
}

.more-actions-btn {
  position: relative;
}

.more-attention-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #f59e0b;
  box-shadow: 0 0 0 1.5px #ffffff;
}

/* 未关联标签的适配模型提示条 */
.unmatched-models-strip {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 6px;
  padding: 6px 8px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: var(--be-radius-sm);
}

.unmatched-models-label {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: #92400e;
  line-height: 1.4;
}

.unmatched-models-label strong {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.unmatched-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #f59e0b;
  flex-shrink: 0;
}

.unmatched-models-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.unmatched-model-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 150px;
  padding: 2px 7px;
  border-radius: var(--be-radius-full);
  border: 1px solid #fcd34d;
  background: #ffffff;
  color: #b45309;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.unmatched-model-pill:hover:not(:disabled) {
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.unmatched-model-pill:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.unmatched-model-pill--more {
  padding: 2px 6px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.unmatched-model-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 标签徽章与热度层级 */
.tags-empty-state {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  font-size: 11.5px;
  line-height: 1.5;
}

.empty-probe-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--be-radius-sm);
  border: 1px solid #bfdbfe;
  background: #eff6ff;
  color: #2563eb;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.empty-probe-link:hover:not(:disabled) {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.empty-probe-link:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.empty-probe-link:focus {
  outline: none;
}

.empty-probe-link:focus-visible {
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.3);
}

.tag-badges-wrapper {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.tag-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 6px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 8px;
  font-size: 10px;
  color: #2563eb;
  line-height: 14px;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.tag-badge.has-heat {
  padding: 2px 3px 2px 6px;
}

.tag-badge:hover {
  background: #dbeafe;
  border-color: #93c5fd;
}

.tag-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tag-heat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  height: 14px;
  padding: 0 4px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
  line-height: 1;
  background: #dbeafe;
  color: #1d4ed8;
  animation: tag-heat-in 0.18s ease-out;
}

/* hot (≥ 1,000)：深蓝实心数字胶囊，一眼区分高热标签 */
.tag-badge[data-level="hot"] {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.tag-badge[data-level="hot"]:hover {
  background: #dbeafe;
  border-color: #60a5fa;
}

.tag-badge[data-level="hot"] .tag-heat {
  background: #2563eb;
  color: #ffffff;
}

/* warm (100–999)：浅蓝底胶囊 */
.tag-badge[data-level="warm"] {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

.tag-badge[data-level="warm"]:hover .tag-heat {
  background: #bfdbfe;
}

/* cold (1–99)：低调灰蓝胶囊 */
.tag-badge[data-level="cold"] {
  background: #f8fafc;
  border-color: #cbd5e1;
  color: #3b82f6;
}

.tag-badge[data-level="cold"]:hover {
  background: #f1f5f9;
  border-color: #94a3b8;
}

.tag-badge[data-level="cold"] .tag-heat {
  background: #e2e8f0;
  color: #475569;
  font-weight: 500;
}

/* none (0)：虚线灰底，标识无人使用的冷门/拼写错误标签 */
.tag-badge[data-level="none"] {
  background: #f9fafb;
  border-style: dashed;
  border-color: #cbd5e1;
  color: #6b7280;
}

.tag-badge[data-level="none"]:hover {
  background: #f3f4f6;
  border-color: #9ca3af;
}

.tag-badge[data-level="none"] .tag-heat {
  background: #f3f4f6;
  color: #6b7280;
  font-weight: 500;
}

/* stale：缓存已过期，轻微淡化并带小圆点提示 */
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

/* 标签容量状态条 */
.tag-capacity {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 6px;
  padding: 6px 8px;
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
  border-radius: var(--be-radius-sm);
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tag-capacity.is-overflow,
.tag-capacity.is-near-limit {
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
  line-height: 1.5;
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

.warning-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  flex: 1;
  min-width: 0;
}

.capacity-clean-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--be-radius-sm);
  border: 1px solid #fcd34d;
  background: #ffffff;
  color: #b45309;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.capacity-clean-link:hover {
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.capacity-clean-link:focus {
  outline: none;
}

.capacity-clean-link:focus-visible {
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35);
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

  .tag-badge,
  .tag-capacity,
  .tag-capacity-segment,
  .capacity-clean-link,
  .empty-probe-link {
    transition: none;
  }
}
</style>
