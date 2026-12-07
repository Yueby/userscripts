<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import type { ItemEditAPI } from '../../../../api/item-edit';
import {
  compareTagHeat,
  formatHeat,
  getTagHeat,
  getTagHeatTitle,
  heatLevel,
  normalizeTag,
  refreshTagHeat,
  tagHeatVersion,
  uniqueTags,
} from '../../../../utils/tagHeat';
import { tagSearchFilter, useStorage, useTreeTab } from '../../composables';
import type { Node } from '../../config-types';
import {
  applyTagsToPage,
  buildKnownModelsFromTrees,
  buildTagGroupsForNodes,
  formatApplyTagsToast,
} from '../../utils/tagWorkflow';
import { icons, withSize } from '../ui/icons';
import Modal from '../ui/Modal.vue';
import { toast } from '../ui/Toast';
import type { ContextMenuItem } from '../ui/tree/Tree.vue';
import Tree from '../ui/tree/Tree.vue';
import ProbeTagsModal from './EditTab/modals/ProbeTagsModal.vue';

const props = defineProps<{
  api: ItemEditAPI;
}>();

const HEAT_REFRESH_LIMIT = 120;

// 使用 Composables
const { data, createNode, renameNode } = useStorage();

// 树形数据
const tree = computed(() => data.value.tagTree);
const knownModels = computed(() => buildKnownModelsFromTrees(data.value.itemTree, data.value.tagTree));

// 节点热度刷新状态
const refreshingNodeHeat = ref(false);
let nodeHeatController: AbortController | null = null;

onUnmounted(() => {
  nodeHeatController?.abort();
  nodeHeatController = null;
});

// 读取单个标签的本地缓存热度（不触发网络请求）
function getTagHeatMeta(tag: string) {
  void tagHeatVersion.value;
  const heat = getTagHeat(tag);
  return {
    count: heat ? formatHeat(heat.count) : undefined,
    level: heat ? heatLevel(heat.count) : undefined,
    stale: heat?.stale,
    title: getTagHeatTitle(tag),
  };
}

// 扫描本地已缓存的 0 热度标签（纯本地扫描，无网络请求）
const zeroHeatSummary = computed(() => {
  void tagHeatVersion.value;
  let totalRefs = 0;
  const sampleTags = new Set<string>();
  const affectedNodeIds: string[] = [];

  for (const node of Object.values(tree.value.nodes)) {
    const tags = node.data?.tags;
    if (!Array.isArray(tags) || tags.length === 0) continue;
    let nodeZeroCount = 0;
    for (const tag of tags) {
      const heat = getTagHeat(tag);
      if (heat && heatLevel(heat.count) === 'none') {
        nodeZeroCount++;
        totalRefs++;
        sampleTags.add(tag);
      }
    }
    if (nodeZeroCount > 0) {
      affectedNodeIds.push(node.id);
    }
  }

  return {
    totalRefs,
    uniqueTags: Array.from(sampleTags),
    affectedNodeIds,
    affectedNodeCount: affectedNodeIds.length,
  };
});

async function handleCleanZeroHeatTags(): Promise<void> {
  const summary = zeroHeatSummary.value;
  if (summary.totalRefs === 0) return;

  const preview = summary.uniqueTags.slice(0, 8).join('、');
  const overflow = summary.uniqueTags.length > 8
    ? ` 等 ${summary.uniqueTags.length} 个标签`
    : '';
  const confirmed = await treeTab.modal.openModal({
    type: 'delete',
    title: '清理 0 热度标签',
    formData: {
      message: `将从 ${summary.affectedNodeCount} 个标签预设中移除 ${summary.totalRefs} 处 0 热度标签：\n${preview}${overflow}\n\n确定继续清理吗？`,
    },
  });

  if (!confirmed) return;

  let removedRefs = 0;
  let cleanedNodes = 0;
  for (const nodeId of summary.affectedNodeIds) {
    const node = tree.value.nodes[nodeId];
    const tags = node?.data?.tags;
    if (!node || !Array.isArray(tags)) continue;
    const kept = tags.filter(tag => {
      const heat = getTagHeat(tag);
      return !(heat && heatLevel(heat.count) === 'none');
    });
    const diff = tags.length - kept.length;
    if (diff > 0) {
      node.data = { tags: kept };
      node.updatedAt = Date.now();
      removedRefs += diff;
      cleanedNodes++;
    }
  }

  if (removedRefs > 0) {
    toast.success(`已从 ${cleanedNodes} 个预设中清理 ${removedRefs} 处 0 热度标签`);
  }
}

// 检查节点本身是否包含标签
function hasTags(node: Node | null): boolean {
  if (!node) return false;
  return node.data?.tags && Array.isArray(node.data.tags) && node.data.tags.length > 0;
}

// 检查节点是否有子节点
function hasChildren(node: Node | null): boolean {
  return Boolean(node?.children && node.children.length > 0);
}

// 递归检查节点是否包含标签（包括子节点）
function hasTagsRecursive(node: Node | null): boolean {
  if (!node) return false;
  
  const nodeHasTags = hasTags(node);
  if (nodeHasTags) return true;
  
  if (!hasChildren(node)) return false;
  
  return node.children!.some((childId: string) => {
    const childNode = tree.value.nodes[childId];
    return childNode && hasTagsRecursive(childNode);
  });
}

// 检查节点是否应该显示递归选项（有子节点且子节点有标签）
function shouldShowRecursiveOption(node: Node | null, selection?: Node[]): boolean {
  if (selection && selection.length > 0) {
    return selection.some(n => hasChildren(n) && hasTagsRecursive(n));
  }
  return hasChildren(node) && hasTagsRecursive(node);
}

// 提取单个节点的标签（不递归）
function extractTagsFromNode(node: Node, tagsSet: Set<string>): void {
  if (node.data?.tags && Array.isArray(node.data.tags)) {
    node.data.tags.forEach((tag: string) => tagsSet.add(tag));
  }
}

// 递归提取节点及其子节点的所有标签
function extractTagsRecursive(node: Node, tagsSet: Set<string>): void {
  extractTagsFromNode(node, tagsSet);
  
  if (node.children && node.children.length > 0) {
    node.children.forEach((childId: string) => {
      const childNode = tree.value.nodes[childId];
      if (childNode) {
        extractTagsRecursive(childNode, tagsSet);
      }
    });
  }
}

// 收集目标节点列表
function getTargetNodes(node: Node | null, selection?: Node[]): Node[] {
  if (selection && selection.length > 0) return selection;
  return node ? [node] : [];
}

// 递归收集节点及其子节点 ID
function collectNodeIdsRecursive(node: Node, result: Set<string>): void {
  if (hasTags(node)) {
    result.add(node.id);
  }
  if (node.children && node.children.length > 0) {
    node.children.forEach((childId: string) => {
      const childNode = tree.value.nodes[childId];
      if (childNode) {
        collectNodeIdsRecursive(childNode, result);
      }
    });
  }
}

async function applyTagGroupsFromNodeIds(nodeIds: string[]): Promise<void> {
  const groups = buildTagGroupsForNodes(nodeIds, tree.value);
  if (groups.length === 0) return;
  const result = await applyTagsToPage(props.api, groups);
  const notice = formatApplyTagsToast(result);
  toast[notice.type](notice.message);
}

async function handleRefreshNodeHeat(nodes: Node[]): Promise<void> {
  if (refreshingNodeHeat.value) {
    toast.info('正在刷新标签热度，请稍候');
    return;
  }

  const allTags = uniqueTags(nodes.flatMap(n => n.data?.tags ?? []));
  if (allTags.length === 0) return;

  const targets = allTags.slice(0, HEAT_REFRESH_LIMIT);
  const capped = allTags.length > HEAT_REFRESH_LIMIT;

  nodeHeatController?.abort();
  const controller = new AbortController();
  nodeHeatController = controller;
  refreshingNodeHeat.value = true;
  let lastToast = -Infinity;

  try {
    const { ok, failed } = await refreshTagHeat(targets, {
      force: true,
      signal: controller.signal,
      onProgress(done, total) {
        if (controller.signal.aborted) return;
        if (done < total && Date.now() - lastToast >= 3000) {
          lastToast = Date.now();
          toast.info(`正在刷新节点标签热度 ${done}/${total}`);
        }
      },
    });
    if (controller.signal.aborted) return;

    const capNote = capped ? `（单次上限 ${HEAT_REFRESH_LIMIT} 个）` : '';
    if (failed.length) {
      toast.error(`已刷新 ${ok} 个标签热度，${failed.length} 个失败${capNote}`);
    } else {
      toast.success(`已刷新 ${ok} 个标签热度${capNote}`);
    }
  } catch {
    if (!controller.signal.aborted) {
      toast.error('刷新节点标签热度失败');
    }
  } finally {
    if (nodeHeatController === controller) {
      nodeHeatController = null;
      refreshingNodeHeat.value = false;
    }
  }
}

function handleSortNodeTagsByHeat(nodes: Node[]): void {
  let sortedNodes = 0;
  for (const n of nodes) {
    const tags = n.data?.tags;
    if (!Array.isArray(tags) || tags.length === 0) continue;
    n.data = { tags: [...tags].sort(compareTagHeat) };
    n.updatedAt = Date.now();
    sortedNodes++;
  }
  if (sortedNodes > 0) {
    toast.success(`已按热度排序 ${sortedNodes} 个预设的标签`);
  }
}

// 自定义右键菜单项（导出/导入功能已移至顶栏菜单）
const customMenuItems = computed<ContextMenuItem[]>(() => [
  {
    label: '探测推荐标签',
    action: (node) => {
      if (node?.data?.tags) {
        openProbeForNode(node);
      }
    },
    show: (node, selection) => (
      (!selection || selection.length <= 1) && Boolean(node?.data?.tags)
    ),
  },
  {
    label: '刷新节点标签热度',
    action: (node, selection) => {
      void handleRefreshNodeHeat(getTargetNodes(node, selection));
    },
    show: (node, selection) => getTargetNodes(node, selection).some(hasTags),
  },
  {
    label: '按热度排序标签',
    action: (node, selection) => {
      handleSortNodeTagsByHeat(getTargetNodes(node, selection));
    },
    show: (node, selection) => getTargetNodes(node, selection).some(hasTags),
    separator: true,
  },
  {
    label: '应用当前节点标签',
    action: (node, selection) => {
      const nodeIds = getTargetNodes(node, selection)
        .filter(hasTags)
        .map(n => n.id);
      if (nodeIds.length > 0) {
        void applyTagGroupsFromNodeIds(nodeIds);
      }
    },
    show: (node, selection) => {
      if (selection && selection.length > 0) {
        return selection.some(hasTags);
      }
      return hasTags(node);
    },
  },
  {
    label: '应用所有标签（递归）',
    action: (node, selection) => {
      const nodeIds = new Set<string>();
      getTargetNodes(node, selection).forEach(n => collectNodeIdsRecursive(n, nodeIds));
      if (nodeIds.size > 0) {
        void applyTagGroupsFromNodeIds(Array.from(nodeIds));
      }
    },
    show: shouldShowRecursiveOption,
    separator: true,
  },
  {
    label: '移除当前节点标签',
    action: (node, selection) => {
      const tagsToRemove = new Set<string>();

      if (selection && selection.length > 0) {
        selection.forEach(n => extractTagsFromNode(n, tagsToRemove));
      } else if (node) {
        extractTagsFromNode(node, tagsToRemove);
      }

      if (tagsToRemove.size > 0) {
        props.api.removeTags(Array.from(tagsToRemove));
      }
    },
    show: (node, selection) => {
      if (selection && selection.length > 0) {
        return selection.some(hasTags);
      }
      return hasTags(node);
    },
    danger: true,
  },
  {
    label: '移除所有标签（递归）',
    action: (node, selection) => {
      const tagsToRemove = new Set<string>();

      if (selection && selection.length > 0) {
        selection.forEach(n => extractTagsRecursive(n, tagsToRemove));
      } else if (node) {
        extractTagsRecursive(node, tagsToRemove);
      }

      if (tagsToRemove.size > 0) {
        props.api.removeTags(Array.from(tagsToRemove));
      }
    },
    show: shouldShowRecursiveOption,
    danger: true,
  },
]);

// 删除单个标签
const handleDeleteTag = (node: Node, tagIndex: number) => {
  const tags = node.data?.tags;
  if (tags && Array.isArray(tags)) {
    const newTags = [...tags];
    newTags.splice(tagIndex, 1);
    
    // 更新节点数据
    node.data = { tags: newTags };
  }
};

// 解析标签文本，支持 JSON 数组和普通文本
const parseTags = (tagsText: string): string[] => {
  const trimmed = tagsText.trim();
  
  // 尝试解析为 JSON 数组
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map(tag => String(tag).trim())
          .filter(tag => tag.length > 0);
      }
    } catch (e) {
      // JSON 解析失败，继续尝试普通文本解析
      console.warn('JSON 解析失败，尝试普通文本解析:', e);
    }
  }
  
  // 普通文本解析：支持逗号、换行分隔（保留空格）
  return trimmed
    .split(/[,\n]+/)
    .map(tag => tag.trim())
    .filter(tag => tag.length > 0);
};

// === 树操作回调（传递给 Tree） ===
// 使用 TreeTab composable 处理基础树操作
const treeTab = useTreeTab({
  tree: () => data.value.tagTree,
  onCreateFolder: (parentId) => {
    const newNode = createNode(tree.value, '新建文件夹', undefined, parentId);
  return newNode.id;
  },
  onCreateItem: (parentId) => {
    const tagData = { tags: [] };
    const newNode = createNode(tree.value, '新建 Tag 预设', tagData, parentId);
  return newNode.id;
  },
  onEditItem: async (nodeId) => {
    const node = data.value.tagTree.nodes[nodeId];
  if (!node || !node.data) return;
  
    const result = await treeTab.modal.openModal({
    type: 'createTag',
    title: '编辑 Tag 预设',
    formData: {
      name: node.name,
      tagsText: node.data.tags.join('\n')
    }
  });
  
  if (result && result.name && result.tagsText) {
    const tags = parseTags(result.tagsText);
    if (tags.length > 0) {
        renameNode(tree.value, nodeId, result.name.trim());
      node.data.tags = tags;
    }
  }
  }
});

// 探测推荐标签 Modal 状态
const showProbeModal = ref(false);
const probeMode = ref<'node' | 'editModal'>('node');
const probeTargetNodeId = ref<string | null>(null);

const probeInitialQuery = computed(() => {
  if (probeMode.value === 'editModal') {
    return String(treeTab.modal.state.value.formData?.name ?? '').trim();
  }
  if (!probeTargetNodeId.value) return '';
  return tree.value.nodes[probeTargetNodeId.value]?.name?.trim() ?? '';
});

const probeExistingTags = computed(() => {
  if (probeMode.value === 'editModal') {
    return parseTags(String(treeTab.modal.state.value.formData?.tagsText ?? ''));
  }
  if (!probeTargetNodeId.value) return [];
  const tags = tree.value.nodes[probeTargetNodeId.value]?.data?.tags;
  return Array.isArray(tags) ? tags : [];
});

const probeExcludeIds = computed(() => (
  probeTargetNodeId.value ? [probeTargetNodeId.value] : []
));

function openProbeForNode(node: Node): void {
  if (!node.data?.tags) return;
  probeMode.value = 'node';
  probeTargetNodeId.value = node.id;
  showProbeModal.value = true;
}

function openProbeForEditModal(): void {
  probeMode.value = 'editModal';
  probeTargetNodeId.value = null;
  showProbeModal.value = true;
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

function handleProbeConfirm(tags: string[]): void {
  if (probeMode.value === 'editModal') {
    const formData = treeTab.modal.state.value.formData;
    if (!formData) return;
    const existing = parseTags(String(formData.tagsText ?? ''));
    const { merged, added } = mergeUniqueTags(existing, tags);
    if (added.length === 0) {
      toast.info('所选标签均已存在');
      return;
    }
    formData.tagsText = merged.join('\n');
    toast.success(`已填入 ${added.length} 个推荐标签`);
    return;
  }

  if (!probeTargetNodeId.value) return;
  const node = tree.value.nodes[probeTargetNodeId.value];
  if (!node || !node.data) return;

  const existing = Array.isArray(node.data.tags) ? node.data.tags : [];
  const { merged, added } = mergeUniqueTags(existing, tags);
  if (added.length === 0) {
    toast.info('所选标签均已存在');
    return;
  }

  node.data = { tags: merged };
  node.updatedAt = Date.now();
  toast.success(`已向「${node.name}」添加 ${added.length} 个标签`);
}
</script>

<template>
  <div class="tag-preset-tab">
    <!-- 本地缓存 0 热度健康检查条 -->
    <div v-if="zeroHeatSummary.totalRefs > 0" class="tag-health-banner">
      <div class="tag-health-left">
        <span class="tag-health-icon" aria-hidden="true" v-html="withSize(icons.alertCircle, 13)"></span>
        <span class="tag-health-text">
          发现 <strong>{{ zeroHeatSummary.totalRefs }}</strong> 个 0 热度标签（涉及 {{ zeroHeatSummary.affectedNodeCount }} 个预设）
        </span>
      </div>
      <button
        type="button"
        class="tag-health-clean-btn"
        @click="handleCleanZeroHeatTags"
      >
        <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.broom, 11)"></span>
        <span>一键清理</span>
      </button>
    </div>

    <!-- 文件树（内置搜索） -->
    <Tree
      :tree="treeTab.tree.value"
      search-placeholder="搜索 Tag..."
      :search-filter="tagSearchFilter"
      :custom-menu-items="customMenuItems"
      :on-create-folder="treeTab.handleCreateFolder"
      :on-create-item="treeTab.handleCreateItem"
      :on-rename="treeTab.handleRename"
      :on-delete="treeTab.handleDelete"
      :on-edit="treeTab.handleEditItem"
      @selection-change="treeTab.handleSelect"
    >
      
      <!-- 上层右侧：探测推荐入口（仅 Tag 预设节点显示） -->
      <template #header="{ node }">
        <button
          v-if="node.data?.tags"
          type="button"
          class="booth-btn booth-btn-sm booth-btn-ghost tag-node-probe-btn"
          title="探测推荐标签"
          :aria-label="`探测「${node.name}」的推荐标签`"
          @click.stop="openProbeForNode(node)"
        >
          <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 12)"></span>
          <span>探测</span>
        </button>
      </template>

      <!-- 下层：Tag 标签列表（仅 Tag 预设显示） -->
      <template #default="{ node }">
        <div v-if="node.data?.tags" class="tag-custom-content">
          <div v-if="node.data.tags.length > 0" class="tag-badges-wrapper">
            <template v-for="(tag, index) in node.data.tags" :key="`${index}-${tag}`">
              <span
                v-for="meta in [getTagHeatMeta(tag)]"
                :key="tag"
                class="tag-badge"
                :class="{ 'has-heat': meta.count !== undefined }"
                :data-level="meta.level"
                :title="meta.title"
              >
                <span class="tag-text">{{ tag }}</span>
                <span
                  v-if="meta.count !== undefined"
                  class="tag-heat"
                  :data-stale="meta.stale || undefined"
                >{{ meta.count }}</span>
                <button
                  class="tag-delete-btn"
                  @click.stop="handleDeleteTag(node, index as number)"
                  title="删除此标签"
                >
                  <span v-html="withSize(icons.close, 11)"></span>
                </button>
              </span>
            </template>
          </div>
          <div v-else class="tag-empty-row">
            <span class="tag-empty-text">暂无标签</span>
            <button
              type="button"
              class="tag-empty-probe-link"
              @click.stop="openProbeForNode(node)"
            >
              <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 11)"></span>
              <span>探测推荐标签</span>
            </button>
          </div>
        </div>
      </template>
    </Tree>

    <!-- Modal -->
    <Modal
      :show="treeTab.modal.state.value.show"
      :title="treeTab.modal.state.value.title"
      :close-on-esc="!showProbeModal"
      :teleport-to="'.booth-enhancer-sidebar'"
      @close="treeTab.modal.closeModal"
    >
      <!-- 创建文件夹 -->
      <div v-if="treeTab.modal.state.value.type === 'createFolder'">
        <input
          v-model="treeTab.modal.state.value.inputValue"
          type="text"
          placeholder="文件夹名称"
          @keyup.enter="treeTab.modal.confirmModal()"
        />
      </div>
      
      <!-- 创建 Tag 预设 -->
      <div v-else-if="treeTab.modal.state.value.type === 'createTag'">
        <div class="form-group">
          <label>预设名称 <span class="required">*</span></label>
          <input
            v-model="treeTab.modal.state.value.formData.name"
            type="text"
            placeholder="例如：イチゴ配布物"
          />
        </div>
        
        <div class="form-group">
          <div class="form-label-row">
            <label>标签列表 <span class="required">*</span></label>
            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-ghost modal-probe-btn"
              title="根据预设名称探测 BOOTH 热门商品共现标签"
              aria-label="探测推荐标签"
              @click="openProbeForEditModal"
            >
              <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 12)"></span>
              <span>探测推荐</span>
            </button>
          </div>
          <textarea
            v-model="treeTab.modal.state.value.formData.tagsText"
            class="modal-textarea-code-small"
            placeholder='支持两种格式：&#10;1. JSON 数组（从 Booth 复制）：["アクセサリー","眼鏡","イチゴ"]&#10;2. 普通文本（逗号/换行/空格分隔）：アクセサリー,眼鏡,イチゴ'
            rows="4"
          ></textarea>
          <small class="form-hint-small">
            💡 直接粘贴从 Booth "复制标签"功能得到的 JSON 数据，或手动输入
          </small>
        </div>
      </div>
      
      <!-- 重命名 -->
      <div v-else-if="treeTab.modal.state.value.type === 'rename'">
        <input
          v-model="treeTab.modal.state.value.inputValue"
          type="text"
          placeholder="新名称"
          @keyup.enter="treeTab.modal.confirmModal()"
        />
      </div>
      
      <!-- 删除确认 -->
      <div v-else-if="treeTab.modal.state.value.type === 'delete'">
        <p class="modal-message">{{ treeTab.modal.state.value.formData.message }}</p>
      </div>
      
      <!-- 通用输入框 -->
      <div v-else-if="treeTab.modal.state.value.type === 'input'">
        <p v-if="treeTab.modal.state.value.message" class="modal-message-with-margin">
          {{ treeTab.modal.state.value.message }}
        </p>
        <input
          v-model="treeTab.modal.state.value.inputValue"
          type="text"
          :placeholder="treeTab.modal.state.value.placeholder"
          @keyup.enter="treeTab.modal.confirmModal()"
        />
      </div>
      
      <!-- 通用文本域 -->
      <div v-else-if="treeTab.modal.state.value.type === 'textarea'">
        <p v-if="treeTab.modal.state.value.message" class="modal-message-with-margin">
          {{ treeTab.modal.state.value.message }}
        </p>
        <textarea
          v-model="treeTab.modal.state.value.inputValue"
          class="modal-textarea-code"
          :placeholder="treeTab.modal.state.value.placeholder"
          rows="4"
        ></textarea>
      </div>
      
      <!-- 通用提示框 -->
      <div v-else-if="treeTab.modal.state.value.type === 'alert'">
        <p class="modal-message">{{ treeTab.modal.state.value.message }}</p>
      </div>

      <template #footer>
        <button 
          v-if="treeTab.modal.state.value.type !== 'alert'"
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-secondary" 
          @click="treeTab.modal.closeModal"
          title="取消"
        >
          <span v-html="withSize(icons.close, 16)"></span>
        </button>
        <button 
          v-if="treeTab.modal.state.value.type === 'createTag'"
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-primary"
          @click="treeTab.modal.confirmModal(treeTab.modal.state.value.formData)"
          title="确定"
        >
          <span v-html="withSize(icons.check, 16)"></span>
        </button>
        <button 
          v-else-if="treeTab.modal.state.value.type === 'delete'"
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-danger"
          @click="treeTab.modal.confirmModal(true)"
          title="删除"
        >
          <span v-html="withSize(icons.trash, 16)"></span>
        </button>
        <button 
          v-else-if="treeTab.modal.state.value.type === 'alert'"
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-primary"
          @click="treeTab.modal.confirmModal()"
          title="确定"
        >
          <span v-html="withSize(icons.check, 16)"></span>
        </button>
        <button 
          v-else
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-primary"
          @click="treeTab.modal.confirmModal()"
          title="确定"
        >
          <span v-html="withSize(icons.check, 16)"></span>
        </button>
      </template>
    </Modal>

    <!-- 探测推荐标签 Modal -->
    <ProbeTagsModal
      :show="showProbeModal"
      :initial-query="probeInitialQuery"
      :existing-tags="probeExistingTags"
      :known-models="knownModels"
      :exclude-model-ids="probeExcludeIds"
      @close="showProbeModal = false"
      @confirm="handleProbeConfirm"
    />
  </div>
</template>

<style scoped>
.tag-preset-tab {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
}

/* 0 热度健康提示条 */
.tag-health-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  flex-shrink: 0;
}

.tag-health-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.tag-health-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #d97706;
  flex-shrink: 0;
}

.tag-health-text {
  font-size: 11px;
  line-height: 1.4;
  color: #92400e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-health-text strong {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tag-health-clean-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--be-radius-sm);
  border: 1px solid #fcd34d;
  background: #ffffff;
  color: #b45309;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.tag-health-clean-btn:hover {
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.toolbar {
  flex-shrink: 0;
  background: #fff;
  border-bottom: 1px solid #e0e0e0;
}

.tree-container {
  flex: 1;
  overflow-y: auto;
  padding: 4px;
  min-height: 0;
  scrollbar-width: thin;
  scrollbar-color: #cbd5e1 #f5f5f5;
}

.tree-container::-webkit-scrollbar {
  width: 6px;
}

.tree-container::-webkit-scrollbar-track {
  background: #f5f5f5;
  border-radius: 3px;
}

.tree-container::-webkit-scrollbar-thumb {
  background: #cbd5e1;
  border-radius: 3px;
}

.tree-container::-webkit-scrollbar-thumb:hover {
  background: #94a3b8;
}

/* 文件夹内容样式 */
.folder-content {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 6px 8px;
}

.folder-content .icon {
  color: #fbbf24;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-right: 8px;
  flex-shrink: 0;
}

.folder-content .name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  color: #334155;
}

.folder-content .count {
  font-size: 12px;
  color: #94a3b8;
  margin-left: 4px;
}

/* Tag 预设下层自定义内容 */
.tag-custom-content {
  width: 100%;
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
  padding: 2px 4px 2px 6px;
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
}

/* hot (≥ 1,000) */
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

/* warm (100–999) */
.tag-badge[data-level="warm"] {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
}

.tag-badge[data-level="warm"]:hover .tag-heat {
  background: #bfdbfe;
}

/* cold (1–99) */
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

/* none (0) */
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

.tag-delete-btn {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  border-radius: 50%;
  color: currentColor;
  cursor: pointer;
  transition: all 0.15s ease;
  opacity: 0.55;
}

.tag-badge:hover .tag-delete-btn {
  opacity: 0.8;
}

.tag-delete-btn:hover {
  opacity: 1 !important;
  background: #3b82f6;
  color: white;
}

.tag-badge[data-level="none"] .tag-delete-btn:hover,
.tag-badge[data-level="cold"] .tag-delete-btn:hover {
  background: #64748b;
  color: white;
}

/* Modal 内容样式 */
.modal-message {
  color: #6b7280;
  font-size: 13px;
  line-height: 1.6;
  margin: 0;
  white-space: pre-line;
}

.modal-message-with-margin {
  color: #6b7280;
  font-size: 13px;
  line-height: 1.6;
  margin: 0 0 12px 0;
}

.modal-textarea-code {
  font-family: 'Consolas', 'Monaco', monospace;
  line-height: 1.5;
}

.modal-textarea-code-small {
  font-family: 'Consolas', 'Monaco', monospace;
  line-height: 1.5;
  font-size: 11px;
}

.form-hint-small {
  display: block;
  margin-top: 6px;
  color: #6b7280;
  font-size: 11px;
}

.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.tag-node-probe-btn {
  position: relative;
  z-index: 2;
  min-height: 20px;
  height: 20px;
  padding: 0 6px;
  gap: 3px;
  font-size: 10px;
  color: #64748b;
  opacity: 0.78;
}

.tag-node-probe-btn:hover:not(:disabled) {
  opacity: 1;
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
  transform: none;
}

.tag-node-probe-btn:active:not(:disabled) {
  transform: none;
}

.tag-empty-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: #9ca3af;
}

.tag-empty-probe-link {
  position: relative;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border: 1px solid #bfdbfe;
  border-radius: 6px;
  background: #eff6ff;
  color: #2563eb;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.tag-empty-probe-link:hover {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.form-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.form-label-row label {
  margin-bottom: 0;
}

.modal-probe-btn {
  min-height: 22px;
  height: 22px;
  padding: 0 7px;
  gap: 4px;
  font-size: 11px;
  color: #2563eb;
  background: #eff6ff;
  border-color: #bfdbfe;
}

.modal-probe-btn:hover:not(:disabled) {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
  transform: none;
}

.modal-probe-btn:active:not(:disabled) {
  transform: none;
}
</style>
