<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { compareTagHeat, formatHeat, getTagHeat, getTagHeatTitle, heatLevel, refreshTagHeat, uniqueTags } from '../../../../../../utils/tagHeat';
import type { ItemEditConfig, NodeTree, TagData } from '../../../../config-types';
import { icons, withSize } from '../../../ui/icons';
import Modal from '../../../ui/Modal.vue';
import { toast } from '../../../ui/Toast';

const props = defineProps<{
  show: boolean;
  itemConfig: ItemEditConfig;
  tagTree: NodeTree<TagData>;
}>();

const emit = defineEmits<{
  close: [];
  save: [];
}>();

// 搜索和选择状态
const tagSearchKeyword = ref('');
const selectedTagNodeIds = ref<Set<string>>(new Set());
const sortByHeat = ref(false);

// 递归收集标签节点（按树的层级顺序）
function collectTagNodesInOrder(nodeIds: string[], result: string[] = []): string[] {
  for (const nodeId of nodeIds) {
    const node = props.tagTree.nodes[nodeId];
    if (!node) continue;
    
    // 如果当前节点有标签，添加到结果
    if (node.data?.tags && node.data.tags.length > 0) {
      result.push(nodeId);
    }
    
    // 递归处理子节点
    if (node.children && node.children.length > 0) {
      collectTagNodesInOrder(node.children, result);
    }
  }
  return result;
}

// 过滤后的标签节点（用于 Modal，按树的顺序）
const filteredTagNodes = computed(() => {
  // 从根节点开始递归收集
  const orderedNodeIds = collectTagNodesInOrder(props.tagTree.rootIds || []);
  
  const keyword = tagSearchKeyword.value.toLowerCase().trim();
  if (!keyword) {
    return orderedNodeIds;
  }
  
  // 根据关键词过滤
  return orderedNodeIds.filter(nodeId => {
    const node = props.tagTree.nodes[nodeId];
    if (!node) return false;
    
    const nodeName = node.name.toLowerCase();
    const tagsText = node.data?.tags?.join(' ').toLowerCase() || '';
    
    return nodeName.includes(keyword) || tagsText.includes(keyword);
  });
});

const visibleTags = computed(() => props.show
  ? filteredTagNodes.value.flatMap(id => props.tagTree.nodes[id]?.data?.tags ?? [])
  : []);

const tagBadgesByNode = computed(() => Object.fromEntries(filteredTagNodes.value.map(id => {
  const tags = uniqueTags(props.tagTree.nodes[id]?.data?.tags ?? []);
  if (sortByHeat.value) tags.sort(compareTagHeat);
  return [id, tags.map(tag => {
    const heat = getTagHeat(tag);
    return {
      tag,
      count: heat ? formatHeat(heat.count) : undefined,
      level: heat ? heatLevel(heat.count) : undefined,
      stale: heat?.stale,
      title: getTagHeatTitle(tag),
    };
  })];
})));

// 预设库可能有几百个标签，静默刷新每次最多补查 60 个没有缓存（或已过期）的，避免短时间内大量请求 booth.pm
const AUTO_REFRESH_LIMIT = 60;

watch(visibleTags, (tags, _, onCleanup) => {
  const pending = uniqueTags(tags)
    .filter(tag => getTagHeat(tag)?.stale !== false)
    .slice(0, AUTO_REFRESH_LIMIT);
  if (!pending.length) return;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    void refreshTagHeat(pending, { signal: controller.signal }).catch(() => {});
  }, 800);
  onCleanup(() => {
    clearTimeout(timer);
    controller.abort();
  });
}, { immediate: true });

// 判断标签节点是否已选中
function isTagNodeSelected(nodeId: string): boolean {
  return selectedTagNodeIds.value.has(nodeId);
}

// 切换标签节点选中状态
function toggleTagNode(nodeId: string): void {
  if (selectedTagNodeIds.value.has(nodeId)) {
    selectedTagNodeIds.value.delete(nodeId);
  } else {
    selectedTagNodeIds.value.add(nodeId);
  }
}

// 确认选择标签节点
function confirmSelectTagNodes(): void {
  const newIds = Array.from(selectedTagNodeIds.value);
  
  if (!props.itemConfig.tagNodeIds) {
    props.itemConfig.tagNodeIds = [];
  }
  props.itemConfig.tagNodeIds.splice(0, props.itemConfig.tagNodeIds.length, ...newIds);
  
  toast.success(`已选择 ${newIds.length} 个标签预设`);
  emit('save');
  emit('close');
}

// 监听 modal 显示状态，初始化选择
watch(() => props.show, (isOpen) => {
  if (isOpen) {
    selectedTagNodeIds.value = new Set(props.itemConfig.tagNodeIds || []);
    tagSearchKeyword.value = '';
  }
});
</script>

<template>
  <Modal
    :show="show"
    title="选择标签预设"
    :teleport-to="'.booth-enhancer-sidebar'"
    @close="emit('close')"
  >
    <div class="be-flex be-flex-column be-gap-sm">
      <!-- 搜索与排序工具栏 -->
      <div class="tag-modal-toolbar">
        <input
          v-model="tagSearchKeyword"
          type="text"
          class="be-flex-1 be-min-w-0"
          placeholder="搜索标签预设或标签内容..."
        />
        <button
          type="button"
          class="booth-btn booth-btn-sm heat-sort-btn be-flex-shrink-0"
          :class="{ 'is-active': sortByHeat }"
          :aria-pressed="sortByHeat"
          :title="sortByHeat ? '已按标签热度从高到低排序，点击恢复默认顺序' : '按标签热度从高到低排序'"
          @click="sortByHeat = !sortByHeat"
        >
          <span class="sort-icon" aria-hidden="true">
            <span></span>
            <span></span>
            <span></span>
          </span>
          <span>热度排序</span>
        </button>
      </div>

      <!-- 计数与选择提示 -->
      <div class="tag-modal-meta">
        <span>点击卡片选择或取消（已选 <strong>{{ selectedTagNodeIds.size }}</strong>）</span>
        <span class="tag-modal-count">{{ filteredTagNodes.length }} 个预设</span>
      </div>
      
      <div 
        v-if="filteredTagNodes.length > 0"
        class="tag-select-list"
      >
        <button
          v-for="nodeId in filteredTagNodes"
          :key="nodeId"
          class="tag-select-card"
          :class="{ 'is-selected': isTagNodeSelected(nodeId) }"
          type="button"
          @click="toggleTagNode(nodeId)"
        >
          <div class="tag-select-card__header">
            <span class="tag-select-card__name">{{ tagTree.nodes[nodeId].name }}</span>
            <span
              v-if="isTagNodeSelected(nodeId)"
              class="tag-select-card__check"
              aria-hidden="true"
              v-html="withSize(icons.check, 12)"
            ></span>
          </div>
          <div class="tag-select-card__tags">
            <span
              v-for="badge in tagBadgesByNode[nodeId]"
              :key="badge.tag"
              class="tag-badge-preview"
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
        </button>
      </div>
      
      <div v-else class="empty-hint">
        {{ tagSearchKeyword ? '未找到匹配的标签预设' : '暂无标签预设，请先在 Tag 标签页创建' }}
      </div>
    </div>
    
    <template #footer>
      <button 
        class="booth-btn booth-btn-md booth-btn-icon booth-btn-secondary"
        type="button"
        title="取消"
        @click="emit('close')"
      >
        <span v-html="withSize(icons.close, 16)"></span>
      </button>
      <button 
        class="booth-btn booth-btn-md booth-btn-icon booth-btn-primary"
        type="button"
        title="确认"
        @click="confirmSelectTagNodes"
      >
        <span v-html="withSize(icons.check, 16)"></span>
      </button>
    </template>
  </Modal>
</template>

<style scoped>
/* 搜索与热度排序工具栏 */
.tag-modal-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.heat-sort-btn {
  height: 32px;
  padding: 0 10px;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  background: var(--be-color-bg);
  color: var(--be-color-gray-600);
  border: 1px solid var(--be-color-gray-300);
}

.heat-sort-btn:hover:not(:disabled) {
  background: var(--be-color-bg-secondary);
  border-color: var(--be-color-gray-400);
  color: var(--be-color-gray-800);
  transform: none;
}

.heat-sort-btn:active:not(:disabled) {
  background: var(--be-color-gray-100);
  transform: none;
}

.heat-sort-btn.is-active {
  background: #eff6ff;
  color: #2563eb;
  border-color: #93c5fd;
  font-weight: 600;
}

.heat-sort-btn.is-active:hover:not(:disabled) {
  background: #dbeafe;
  border-color: #60a5fa;
  color: #1d4ed8;
}

/* 三条递减横线表示按热度降序排序 */
.sort-icon {
  display: inline-flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  width: 11px;
  height: 11px;
  flex-shrink: 0;
}

.sort-icon > span {
  display: block;
  height: 1.5px;
  border-radius: 1px;
  background: currentColor;
}

.sort-icon > span:nth-child(1) {
  width: 11px;
}

.sort-icon > span:nth-child(2) {
  width: 7.5px;
}

.sort-icon > span:nth-child(3) {
  width: 4px;
}

.tag-modal-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--be-color-text-secondary);
  font-variant-numeric: tabular-nums;
}

.tag-modal-meta strong {
  color: var(--be-color-text);
  font-weight: 600;
}

.tag-modal-count {
  flex-shrink: 0;
  color: var(--be-color-text-muted);
}

/* 预设卡片网格 */
.tag-select-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  max-height: 400px;
  overflow-y: auto;
  padding: 2px;
}

.tag-select-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  width: 100%;
  min-width: 0;
  padding: 8px 9px;
  text-align: left;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius);
  cursor: pointer;
  font-family: inherit;
  transition: background var(--be-transition-normal), border-color var(--be-transition-normal);
}

.tag-select-card:hover {
  background: var(--be-color-bg-hover);
  border-color: var(--be-color-border-hover);
}

.tag-select-card:focus {
  outline: none;
}

.tag-select-card:focus-visible {
  border-color: var(--be-color-primary);
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
}

.tag-select-card.is-selected {
  background: rgba(59, 130, 246, 0.08);
  border-color: rgba(59, 130, 246, 0.45);
}

.tag-select-card.is-selected:hover {
  background: rgba(59, 130, 246, 0.12);
}

.tag-select-card__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.tag-select-card__name {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-text);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.tag-select-card__check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: #2563eb;
}

.tag-select-card__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 4px;
  width: 100%;
}

.empty-hint {
  padding: 40px 20px;
  text-align: center;
  color: #9ca3af;
  font-size: 13px;
}

/* 与 TagsSection 共享的热度徽章视觉语言 */
.tag-badge-preview {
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

.tag-badge-preview.has-heat {
  padding: 2px 3px 2px 6px;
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

/* hot (≥ 1,000) */
.tag-badge-preview[data-level="hot"] {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.tag-badge-preview[data-level="hot"] .tag-heat {
  background: #2563eb;
  color: #ffffff;
}

/* warm (100–999) */
.tag-badge-preview[data-level="warm"] {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

/* cold (1–99) */
.tag-badge-preview[data-level="cold"] {
  background: #f8fafc;
  border-color: #cbd5e1;
  color: #3b82f6;
}

.tag-badge-preview[data-level="cold"] .tag-heat {
  background: #e2e8f0;
  color: #475569;
  font-weight: 500;
}

/* none (0) */
.tag-badge-preview[data-level="none"] {
  background: #f9fafb;
  border-style: dashed;
  border-color: #cbd5e1;
  color: #6b7280;
}

.tag-badge-preview[data-level="none"] .tag-heat {
  background: #f3f4f6;
  color: #6b7280;
  font-weight: 500;
}

/* stale */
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

@keyframes tag-heat-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .tag-heat {
    animation: none;
  }

  .tag-select-card,
  .tag-badge-preview {
    transition: none;
  }
}
</style>
