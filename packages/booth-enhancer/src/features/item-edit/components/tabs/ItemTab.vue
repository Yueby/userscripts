<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { normalizeTag, uniqueTags } from '../../../../utils/tagHeat';
import {
  extractBoothItemId,
  fetchBoothItemMeta,
  type BoothItemMeta,
} from '../../../../utils/tagProbe';
import { itemDataSearchFilter, useStorage, useTreeTab } from '../../composables';
import type { ItemData, Node, TagData } from '../../config-types';
import {
  buildKnownModelsFromTrees,
  extractNameTokens,
  resolveTagNodeIdsForItem,
} from '../../utils/tagWorkflow';
import { icons, withSize } from '../ui/icons';
import Modal from '../ui/Modal.vue';
import { toast } from '../ui/Toast';
import { Tree, type ContextMenuItem } from '../ui/tree';
import ProbeTagsModal from './EditTab/modals/ProbeTagsModal.vue';

// 使用 Composables
const { data, createNode, renameNode } = useStorage();

function getCleanModelName(rawName: string): string {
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

function findSameNameTagNode(nameCandidates: string[]): Node<TagData> | undefined {
  const keys = new Set(nameCandidates.map(normalizeTag).filter(Boolean));
  if (keys.size === 0) return undefined;
  return Object.values(data.value.tagTree.nodes).find(
    node => Boolean(node.data?.tags) && keys.has(normalizeTag(node.name)),
  );
}

// BOOTH 商品链接拉取状态
const fetchingMeta = ref(false);
const fetchMetaError = ref('');
const fetchedMeta = ref<BoothItemMeta | null>(null);
let fetchController: AbortController | null = null;

// 关联标签预设选择器状态
const showTagPicker = ref(false);
const tagPickerSearch = ref('');

function abortFetchMeta(): void {
  if (!fetchController) return;
  fetchController.abort();
  fetchController = null;
  fetchingMeta.value = false;
}

function resetItemModalHelperState(): void {
  abortFetchMeta();
  fetchMetaError.value = '';
  fetchedMeta.value = null;
  showTagPicker.value = false;
  tagPickerSearch.value = '';
}

// 使用 TreeTab composable
const treeTab = useTreeTab({
  tree: () => data.value.itemTree,
  onCreateFolder: (parentId) => {
    const newNode = createNode(data.value.itemTree, '新建文件夹', undefined, parentId);
    return newNode.id;
  },
  onCreateItem: (parentId) => {
    const itemData: ItemData = {
      authorName: '',
      itemName: '',
      itemUrl: '',
    };
    const newNode = createNode(data.value.itemTree, '新建商品数据', itemData, parentId);
    return newNode.id;
  },
  onEditItem: async (nodeId) => {
    const node = data.value.itemTree.nodes[nodeId];
    if (!node || !node.data) return;

    resetItemModalHelperState();
    const validLinkedIds = (node.data.tagNodeIds ?? []).filter(
      id => Boolean(data.value.tagTree.nodes[id]?.data?.tags),
    );

    const result = await treeTab.modal.openModal({
      type: 'createItem',
      title: '编辑商品数据',
      formData: {
        name: node.data.itemName || node.name,
        authorName: node.data.authorName || '',
        itemUrl: node.data.itemUrl || '',
        tagNodeIds: [...validLinkedIds],
        syncOfficialTags: true,
      },
    });

    const syncedMeta = fetchedMeta.value;
    resetItemModalHelperState();

    if (result?.name?.trim()) {
      const trimmedName = result.name.trim();
      renameNode(data.value.itemTree, nodeId, trimmedName);
      node.data.authorName = String(result.authorName ?? '').trim();
      node.data.itemName = trimmedName;
      node.data.itemUrl = String(result.itemUrl ?? '').trim();

      const nextTagNodeIds = [...new Set<string>(
        Array.isArray(result.tagNodeIds) ? result.tagNodeIds : [],
      )].filter(id => Boolean(data.value.tagTree.nodes[id]?.data?.tags));

      if (result.syncOfficialTags && syncedMeta && syncedMeta.tags.length > 0) {
        const cleanName = getCleanModelName(trimmedName);
        let targetTagNode = findSameNameTagNode([cleanName, trimmedName]);
        if (targetTagNode && targetTagNode.data) {
          const { merged } = mergeUniqueTags(targetTagNode.data.tags, syncedMeta.tags);
          targetTagNode.data = { tags: merged };
          targetTagNode.updatedAt = Date.now();
        } else {
          targetTagNode = createNode(
            data.value.tagTree,
            cleanName || trimmedName,
            { tags: uniqueTags(syncedMeta.tags) },
            null,
          );
        }
        if (targetTagNode && !nextTagNodeIds.includes(targetTagNode.id)) {
          nextTagNodeIds.push(targetTagNode.id);
        }
        toast.success(`已同步官方标签至预设「${targetTagNode.name}」`);
      }

      if (nextTagNodeIds.length > 0) {
        node.data.tagNodeIds = nextTagNodeIds;
      } else {
        delete node.data.tagNodeIds;
      }
      node.updatedAt = Date.now();
    }
  },
});

const canFetchBoothUrl = computed(() => {
  if (treeTab.modal.state.value.type !== 'createItem') return false;
  return Boolean(extractBoothItemId(String(treeTab.modal.state.value.formData?.itemUrl ?? '')));
});

async function handleFetchBoothMeta(): Promise<void> {
  const formData = treeTab.modal.state.value.formData;
  if (!formData || fetchingMeta.value) return;
  const rawUrl = String(formData.itemUrl ?? '').trim();
  if (!extractBoothItemId(rawUrl)) {
    fetchMetaError.value = '请输入有效的 BOOTH 商品链接或商品 ID';
    return;
  }

  abortFetchMeta();
  fetchMetaError.value = '';
  const controller = new AbortController();
  fetchController = controller;
  fetchingMeta.value = true;

  try {
    const meta = await fetchBoothItemMeta(rawUrl, controller.signal);
    if (controller.signal.aborted) return;

    formData.name = meta.itemName;
    if (meta.authorName) formData.authorName = meta.authorName;
    formData.itemUrl = meta.itemUrl;
    fetchedMeta.value = meta;
    toast.success(
      meta.tags.length > 0
        ? `已获取商品信息与 ${meta.tags.length} 个官方标签`
        : '已获取 BOOTH 商品信息',
    );
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      return;
    }
    fetchMetaError.value = error instanceof Error ? error.message : '获取商品信息失败，请稍后重试';
  } finally {
    if (fetchController === controller) {
      fetchController = null;
      fetchingMeta.value = false;
    }
  }
}

function handleUrlEnter(): void {
  if (canFetchBoothUrl.value && !fetchingMeta.value) {
    void handleFetchBoothMeta();
  }
}

// 标签预设节点列表（用于 Modal 选择器）
const allTagPresetNodes = computed(() => (
  Object.values(data.value.tagTree.nodes)
    .filter((node): node is Node<TagData> => Boolean(node.data?.tags))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
));

const filteredTagPresetNodes = computed(() => {
  const keyword = normalizeTag(tagPickerSearch.value);
  if (!keyword) return allTagPresetNodes.value;
  return allTagPresetNodes.value.filter(node => (
    normalizeTag(node.name).includes(keyword)
    || (node.data?.tags ?? []).some(tag => normalizeTag(tag).includes(keyword))
  ));
});

const selectedFormTagNodes = computed(() => {
  const ids: string[] = Array.isArray(treeTab.modal.state.value.formData?.tagNodeIds)
    ? treeTab.modal.state.value.formData.tagNodeIds
    : [];
  return ids
    .map(id => data.value.tagTree.nodes[id])
    .filter((node): node is Node<TagData> => Boolean(node?.data?.tags));
});

function isFormTagNodeSelected(tagNodeId: string): boolean {
  const ids: string[] = Array.isArray(treeTab.modal.state.value.formData?.tagNodeIds)
    ? treeTab.modal.state.value.formData.tagNodeIds
    : [];
  return ids.includes(tagNodeId);
}

function toggleFormTagNode(tagNodeId: string): void {
  const formData = treeTab.modal.state.value.formData;
  if (!formData) return;
  if (!Array.isArray(formData.tagNodeIds)) {
    formData.tagNodeIds = [];
  }
  const index = formData.tagNodeIds.indexOf(tagNodeId);
  if (index >= 0) {
    formData.tagNodeIds.splice(index, 1);
  } else {
    formData.tagNodeIds.push(tagNodeId);
  }
}

// 商品节点关联标签摘要
function getItemTagLinkSummary(node: Node<ItemData>) {
  const explicitIds = (node.data?.tagNodeIds ?? []).filter(
    id => Boolean(data.value.tagTree.nodes[id]?.data?.tags?.length),
  );
  const resolvedIds = resolveTagNodeIdsForItem(node, data.value.tagTree);
  const presetNames = resolvedIds
    .map(id => data.value.tagTree.nodes[id]?.name)
    .filter((name): name is string => Boolean(name));
  const tagCount = uniqueTags(
    resolvedIds.flatMap(id => data.value.tagTree.nodes[id]?.data?.tags ?? []),
  ).length;
  const mode: 'explicit' | 'auto' | 'none' = explicitIds.length > 0
    ? 'explicit'
    : resolvedIds.length > 0
      ? 'auto'
      : 'none';
  return {
    mode,
    presetCount: resolvedIds.length,
    tagCount,
    title: mode === 'explicit'
      ? `已显式关联标签预设：${presetNames.join('、')}`
      : mode === 'auto'
        ? `按名称自动匹配标签预设：${presetNames.join('、')}（编辑可固定关联）`
        : '尚未关联任何标签预设',
  };
}

// 探测推荐标签 Modal 状态
const showProbeModal = ref(false);
const probeTargetItemId = ref<string | null>(null);

const knownModels = computed(() => buildKnownModelsFromTrees(data.value.itemTree, data.value.tagTree));

const probeTargetNode = computed(() => (
  probeTargetItemId.value ? data.value.itemTree.nodes[probeTargetItemId.value] ?? null : null
));

const probeInitialQuery = computed(() => {
  const node = probeTargetNode.value;
  if (!node) return '';
  return getCleanModelName(node.data?.itemName || node.name);
});

const probeExistingTags = computed(() => {
  const node = probeTargetNode.value;
  if (!node?.data) return [];
  const linkedIds = resolveTagNodeIdsForItem(node, data.value.tagTree);
  return uniqueTags(linkedIds.flatMap(id => data.value.tagTree.nodes[id]?.data?.tags ?? []));
});

const probeExcludeIds = computed(() => {
  const node = probeTargetNode.value;
  if (!node) return [];
  return [node.id, ...resolveTagNodeIdsForItem(node, data.value.tagTree)];
});

function openProbeForItem(node: Node<ItemData>): void {
  if (!node.data) return;
  probeTargetItemId.value = node.id;
  showProbeModal.value = true;
}

function handleProbeConfirm(tags: string[]): void {
  if (!probeTargetItemId.value) return;
  const itemNode = data.value.itemTree.nodes[probeTargetItemId.value];
  if (!itemNode?.data) return;

  const cleanName = getCleanModelName(itemNode.data.itemName || itemNode.name);
  const explicitIds = (itemNode.data.tagNodeIds ?? []).filter(
    id => Boolean(data.value.tagTree.nodes[id]?.data?.tags),
  );

  let targetTagNode = explicitIds.length > 0
    ? data.value.tagTree.nodes[explicitIds[0]]
    : findSameNameTagNode([cleanName, itemNode.data.itemName || '', itemNode.name]);

  let addedCount = 0;
  if (targetTagNode?.data) {
    const { merged, added } = mergeUniqueTags(targetTagNode.data.tags, tags);
    addedCount = added.length;
    if (addedCount > 0) {
      targetTagNode.data = { tags: merged };
      targetTagNode.updatedAt = Date.now();
    }
  } else {
    const initialTags = uniqueTags(tags);
    addedCount = initialTags.length;
    targetTagNode = createNode(
      data.value.tagTree,
      cleanName || itemNode.name,
      { tags: initialTags },
      null,
    );
  }

  const nextLinkedIds = [...new Set([...explicitIds, targetTagNode.id])];
  itemNode.data.tagNodeIds = nextLinkedIds;
  itemNode.updatedAt = Date.now();

  if (addedCount > 0) {
    toast.success(`已为「${itemNode.name}」关联标签预设并写入 ${addedCount} 个标签`);
  } else {
    toast.info(`已确认关联标签预设「${targetTagNode.name}」，所选标签均已存在`);
  }
}

watch(() => treeTab.modal.state.value.show, (isOpen) => {
  if (!isOpen) {
    abortFetchMeta();
  }
});

onUnmounted(() => {
  abortFetchMeta();
});

// 自定义右键菜单项
const customMenuItems = computed<ContextMenuItem[]>(() => [
  {
    label: '探测并关联标签预设',
    action: (node) => {
      if (node?.data) {
        openProbeForItem(node);
      }
    },
    show: (node, selection) => (
      (!selection || selection.length <= 1) && Boolean(node?.data)
    ),
  },
]);
</script>

<template>
  <div class="item-data-tab">
    <!-- 文件树（内置搜索） -->
    <Tree
      :tree="treeTab.tree.value"
      search-placeholder="搜索商品数据..."
      :search-filter="itemDataSearchFilter"
      :on-create-folder="treeTab.handleCreateFolder"
      :on-create-item="treeTab.handleCreateItem"
      :on-rename="treeTab.handleRename"
      :on-delete="treeTab.handleDelete"
      :on-edit="treeTab.handleEditItem"
      :custom-menu-items="customMenuItems"
      @selection-change="treeTab.handleSelect"
    >
      <!-- 上层右侧：探测推荐入口（仅商品数据节点显示） -->
      <template #header="{ node }">
        <button
          v-if="node.data"
          type="button"
          class="booth-btn booth-btn-sm booth-btn-ghost item-node-probe-btn"
          title="探测并关联标签预设"
          :aria-label="`探测「${node.name}」的推荐标签`"
          @click.stop="openProbeForItem(node)"
        >
          <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 12)"></span>
          <span>探测</span>
        </button>
      </template>

      <!-- 下层：自定义内容（仅商品数据显示） -->
      <template #default="{ node }">
        <div v-if="node.data" class="item-custom-block">
          <div v-if="node.data.authorName || node.data.itemUrl" class="item-custom-content">
            <span class="item-field">{{ node.data.authorName || '—' }}</span>
            <span class="item-separator">·</span>
            <span class="item-field">{{ node.data.itemName || node.name }}</span>
          </div>

          <div class="item-tag-status-row">
            <template v-for="summary in [getItemTagLinkSummary(node)]" :key="node.id">
              <span
                v-if="summary.mode === 'explicit'"
                class="item-tag-pill item-tag-pill--explicit"
                :title="summary.title"
              >
                <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.link, 10)"></span>
                <span>
                  <template v-if="summary.presetCount > 1">已关联 {{ summary.presetCount }} 个预设 · {{ summary.tagCount }} 标签</template>
                  <template v-else>标签预设 · {{ summary.tagCount }} 标签</template>
                </span>
              </span>
              <span
                v-else-if="summary.mode === 'auto'"
                class="item-tag-pill item-tag-pill--auto"
                :title="summary.title"
              >
                <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.tag, 10)"></span>
                <span>自动匹配 · {{ summary.tagCount }} 标签</span>
              </span>
              <button
                v-else
                type="button"
                class="item-empty-probe-link"
                title="探测热门商品共现标签并创建关联预设"
                @click.stop="openProbeForItem(node)"
              >
                <span class="btn-icon" aria-hidden="true" v-html="withSize(icons.radar, 11)"></span>
                <span>探测并创建标签</span>
              </button>
            </template>
          </div>
        </div>
      </template>
    </Tree>

    <!-- CRUD Modal -->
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
      
      <!-- 创建/编辑商品数据 -->
      <div v-else-if="treeTab.modal.state.value.type === 'createItem'" class="item-edit-form">
        <div class="form-group">
          <label>商品链接</label>
          <div class="url-fetch-row">
            <input
              v-model="treeTab.modal.state.value.formData.itemUrl"
              type="text"
              placeholder="粘贴 BOOTH 链接或商品 ID，如 https://booth.pm/ja/items/5888479"
              :disabled="fetchingMeta"
              @keydown.enter.prevent="handleUrlEnter"
            />
            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-secondary url-fetch-btn"
              title="从 BOOTH 自动获取商品名称、作者和官方标签"
              :disabled="!canFetchBoothUrl || fetchingMeta"
              @click="handleFetchBoothMeta"
            >
              <span
                class="btn-icon"
                :class="{ 'is-spinning': fetchingMeta }"
                aria-hidden="true"
                v-html="withSize(fetchingMeta ? icons.refresh : icons.download, 12)"
              ></span>
              <span>{{ fetchingMeta ? '获取中' : '获取信息' }}</span>
            </button>
          </div>
          <div v-if="fetchMetaError" class="fetch-meta-error" role="alert">
            {{ fetchMetaError }}
          </div>
          <div v-else-if="fetchedMeta && fetchedMeta.tags.length > 0" class="fetched-tags-card">
            <div class="fetched-tags-header">
              <span class="fetched-tags-title">已获取官方标签（{{ fetchedMeta.tags.length }} 个）</span>
            </div>
            <div class="fetched-tags-preview">
              <span
                v-for="tag in fetchedMeta.tags.slice(0, 6)"
                :key="tag"
                class="fetched-tag-chip"
              >{{ tag }}</span>
              <span v-if="fetchedMeta.tags.length > 6" class="fetched-tag-more">
                +{{ fetchedMeta.tags.length - 6 }}
              </span>
            </div>
            <label class="sync-tags-checkbox">
              <input
                v-model="treeTab.modal.state.value.formData.syncOfficialTags"
                type="checkbox"
                class="inline-check-input"
              />
              <span class="inline-check-box" aria-hidden="true">
                <span
                  v-if="treeTab.modal.state.value.formData.syncOfficialTags"
                  class="inline-check-mark"
                  v-html="withSize(icons.check, 9, 3)"
                ></span>
              </span>
              <span>保存时同步创建/关联同名标签预设</span>
            </label>
          </div>
        </div>

        <div class="form-group">
          <label>商品名称 <span class="required">*</span></label>
          <input
            v-model="treeTab.modal.state.value.formData.name"
            type="text"
            placeholder="例如：イチゴ - Ichigo"
          />
        </div>
        
        <div class="form-group">
          <label>作者名称</label>
          <input
            v-model="treeTab.modal.state.value.formData.authorName"
            type="text"
            placeholder="例如：みゅ"
          />
        </div>

        <div class="form-group">
          <div class="form-label-row">
            <label>关联标签预设</label>
            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-ghost picker-toggle-btn"
              @click="showTagPicker = !showTagPicker"
            >
              <span>{{ showTagPicker ? '收起列表' : '选择预设' }}</span>
              <span
                class="btn-icon"
                aria-hidden="true"
                v-html="withSize(showTagPicker ? icons.chevronUp : icons.chevronDown, 12)"
              ></span>
            </button>
          </div>

          <div v-if="selectedFormTagNodes.length > 0" class="linked-presets-list">
            <span
              v-for="tagNode in selectedFormTagNodes"
              :key="tagNode.id"
              class="linked-preset-pill"
            >
              <span class="linked-preset-name" :title="tagNode.name">{{ tagNode.name }}</span>
              <span class="linked-preset-count">{{ tagNode.data?.tags?.length ?? 0 }}</span>
              <button
                type="button"
                class="linked-preset-remove"
                title="取消关联"
                @click="toggleFormTagNode(tagNode.id)"
              >
                <span v-html="withSize(icons.close, 10)"></span>
              </button>
            </span>
          </div>
          <div v-else class="linked-presets-empty">
            未手动关联，编辑商品时将按名称自动匹配标签预设
          </div>

          <div v-if="showTagPicker" class="tag-picker-panel">
            <input
              v-model="tagPickerSearch"
              type="text"
              class="tag-picker-search"
              placeholder="搜索标签预设名称或标签..."
            />
            <div v-if="filteredTagPresetNodes.length > 0" class="tag-picker-list">
              <button
                v-for="tagNode in filteredTagPresetNodes"
                :key="tagNode.id"
                type="button"
                class="tag-picker-option"
                :class="{ 'is-selected': isFormTagNodeSelected(tagNode.id) }"
                @click="toggleFormTagNode(tagNode.id)"
              >
                <span class="picker-check-box" aria-hidden="true">
                  <span
                    v-if="isFormTagNodeSelected(tagNode.id)"
                    class="inline-check-mark"
                    v-html="withSize(icons.check, 9, 3)"
                  ></span>
                </span>
                <span class="picker-option-name" :title="tagNode.name">{{ tagNode.name }}</span>
                <span class="picker-option-count">{{ tagNode.data?.tags?.length ?? 0 }} 标签</span>
              </button>
            </div>
            <div v-else class="tag-picker-empty">
              {{ allTagPresetNodes.length === 0 ? '暂无标签预设，可先通过探测创建' : '未找到匹配的标签预设' }}
            </div>
          </div>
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
          v-if="treeTab.modal.state.value.type === 'createItem'"
          class="booth-btn booth-btn-md booth-btn-icon booth-btn-primary"
          :disabled="!treeTab.modal.state.value.formData?.name?.trim()"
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
.item-data-tab {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #fff;
}

.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.btn-icon.is-spinning {
  animation: item-spin 0.9s linear infinite;
}

.item-node-probe-btn {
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

.item-node-probe-btn:hover:not(:disabled) {
  opacity: 1;
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #2563eb;
  transform: none;
}

.item-node-probe-btn:active:not(:disabled) {
  transform: none;
}

/* 商品数据下层自定义内容 */
.item-custom-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
}

.item-custom-content {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: #94a3b8;
  line-height: 1.4;
}

.item-field {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-separator {
  flex-shrink: 0;
}

.item-tag-status-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.item-tag-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 6px;
  font-size: 10px;
  line-height: 1.35;
  white-space: nowrap;
}

.item-tag-pill--explicit {
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #1d4ed8;
  font-weight: 500;
}

.item-tag-pill--auto {
  background: #f8fafc;
  border: 1px dashed #cbd5e1;
  color: #475569;
}

.item-empty-probe-link {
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

.item-empty-probe-link:hover {
  background: #dbeafe;
  border-color: #93c5fd;
  color: #1d4ed8;
}

/* 编辑商品 Modal 增强表单 */
.item-edit-form {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.url-fetch-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.url-fetch-row input {
  flex: 1;
  min-width: 0;
}

.url-fetch-btn {
  height: 30px;
  padding: 0 9px;
  gap: 4px;
  font-size: 11px;
  flex-shrink: 0;
  white-space: nowrap;
}

.url-fetch-btn:hover:not(:disabled),
.url-fetch-btn:active:not(:disabled) {
  transform: none;
}

.fetch-meta-error {
  margin-top: 5px;
  padding: 5px 8px;
  border-radius: var(--be-radius-sm);
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
  font-size: 11px;
  line-height: 1.4;
}

.fetched-tags-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
  padding: 7px 8px;
  border-radius: var(--be-radius-sm);
  background: #f8fafc;
  border: 1px solid #dbeafe;
}

.fetched-tags-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.fetched-tags-title {
  font-size: 11px;
  font-weight: 600;
  color: #1e40af;
}

.fetched-tags-preview {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.fetched-tag-chip {
  padding: 1px 6px;
  border-radius: 6px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #2563eb;
  font-size: 10px;
  line-height: 1.35;
}

.fetched-tag-more {
  padding: 1px 5px;
  border-radius: 6px;
  background: #e2e8f0;
  color: #475569;
  font-size: 10px;
  line-height: 1.35;
}

.sync-tags-checkbox {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: #334155;
  cursor: pointer;
  user-select: none;
}

.inline-check-input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}

.inline-check-box,
.picker-check-box {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  border-radius: 3px;
  border: 1.5px solid #cbd5e1;
  background: #ffffff;
  color: #ffffff;
  flex-shrink: 0;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.inline-check-input:checked + .inline-check-box,
.tag-picker-option.is-selected .picker-check-box {
  background: #3b82f6;
  border-color: #3b82f6;
}

.inline-check-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.form-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}

.form-label-row label {
  margin-bottom: 0;
}

.picker-toggle-btn {
  min-height: 22px;
  height: 22px;
  padding: 0 7px;
  gap: 3px;
  font-size: 11px;
  color: #2563eb;
}

.linked-presets-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.linked-preset-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 4px 2px 7px;
  border-radius: 8px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  color: #1d4ed8;
  font-size: 11px;
  line-height: 1.3;
}

.linked-preset-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 160px;
}

.linked-preset-count {
  padding: 0 4px;
  border-radius: 4px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 9.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.linked-preset-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: #3b82f6;
  cursor: pointer;
}

.linked-preset-remove:hover {
  background: #3b82f6;
  color: #ffffff;
}

.linked-presets-empty {
  font-size: 11px;
  color: #94a3b8;
  line-height: 1.45;
}

.tag-picker-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
  padding: 6px;
  border-radius: var(--be-radius-sm);
  background: #f8fafc;
  border: 1px solid #e2e8f0;
}

.tag-picker-search {
  height: 26px !important;
  padding: 2px 8px !important;
  font-size: 11px !important;
}

.tag-picker-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 132px;
  overflow-y: auto;
}

.tag-picker-option {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: var(--be-radius-sm);
  background: transparent;
  color: #334155;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.tag-picker-option:hover {
  background: #ffffff;
  border-color: #e2e8f0;
}

.tag-picker-option.is-selected {
  background: #eff6ff;
  border-color: #bfdbfe;
  color: #1e3a8a;
}

.picker-option-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker-option-count {
  flex-shrink: 0;
  font-size: 10px;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

.tag-picker-empty {
  padding: 10px 6px;
  text-align: center;
  font-size: 11px;
  color: #94a3b8;
}

/* Modal 内容样式 */
.modal-message {
  color: #6b7280;
  font-size: 13px;
  line-height: 1.6;
  margin: 0;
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

@keyframes item-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .btn-icon.is-spinning {
    animation: none;
  }
}
</style>
