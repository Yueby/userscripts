<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import type { ItemEditAPI } from '../../api/item-edit';
import { IconButton, Modal, TabBar, toast } from './components/ui';
import type { MenuItem } from './components/ui/ContextMenu.vue';
import ContextMenu from './components/ui/ContextMenu.vue';
import { icons, withSize } from './components/ui/icons';
import { useStorage } from './composables';
import './styles/index.css';
import { cleanMissingFileIds } from './utils/fileCleanup';
import { downloadJSON, readJSONFile, triggerFileInput } from './utils/exportHelper';

const props = defineProps<{
  api: ItemEditAPI;
  itemId: string;
}>();

// 异步加载标签页组件
const TagTab = defineAsyncComponent(() => import('./components/tabs/TagTab.vue'));
const ItemTab = defineAsyncComponent(() => import('./components/tabs/ItemTab.vue'));
const EditTab = defineAsyncComponent(() => import('./components/tabs/EditTab.vue'));

const {
  storage,
  data,
  exportTags, 
  exportItems, 
  exportTemplates, 
  exportAllItems, 
  importAllFromJSON,
  importTags,
  importItems,
  exportSingleItem,
  importSingleItem
} = useStorage();

// 获取当前 Tab 组件
function getTabComponent() {
  const activeTab = data.value.ui.activeTab;
  switch (activeTab) {
    case 'tags':
      return TagTab;
    case 'items':
      return ItemTab;
    case 'edit':
      return EditTab;
    default:
      return TagTab;
  }
}

// 根元素引用（用于 Toast 容器）
const sidebarRef = ref<HTMLElement | null>(null);

// 下拉菜单状态
const showMenu = ref(false);
const menuPosition = ref({ x: 0, y: 0 });

// 导入冲突对话框状态
const showImportConflictDialog = ref(false);
const pendingImportConfig = ref<any>(null);

// 标签页配置
const tabs = [
  { id: 'tags', label: '标签' },
  { id: 'items', label: '商品' },
  { id: 'edit', label: '编辑' }
];

// 监听侧边栏开关状态
watch(() => data.value.ui.sidebarOpen, (isOpen) => {
  const panelRoot = document.getElementById('booth-enhancer-panel-root');
  const toggleBtn = document.querySelector('.booth-enhancer-toggle');
  
  if (panelRoot) {
    panelRoot.classList.toggle('panel-open', isOpen);
  }
  
  if (toggleBtn) {
    // 使用与 index.ts 创建按钮时一致的尺寸/stroke
    toggleBtn.innerHTML = withSize(
      isOpen ? icons.chevronRight : icons.chevronLeft,
      20,
      2.5
    );
  }
});

const closeSidebar = () => {
  data.value.ui.sidebarOpen = false;
};

// 处理 Tab 切换
const handleTabChange = (tab: string) => {
  data.value.ui.activeTab = tab as 'tags' | 'items' | 'edit';
};

// 生成时间戳（用于文件名）
function generateTimestamp(): string {
  return new Date().toISOString().slice(0, 10);
}

// 导出/导入功能
const handleExport = async () => {
  try {
    const exportData = {
      version: '1.0',
      exportTime: Date.now(),
      data: {
        tags: exportTags(),
        items: exportItems(),
        templates: exportTemplates(),
        itemConfigs: exportAllItems()
      }
    };
    
    downloadJSON(exportData, `booth-backup-${generateTimestamp()}.json`);
    toast.success('导出成功');
  } catch (error) {
    console.error('导出失败:', error);
    toast.error('导出失败：' + (error as Error).message);
  }
};

const handleImport = () => {
  triggerFileInput('.json,application/json', async (file) => {
    try {
      const importData = await readJSONFile(file);
      const result = importAllFromJSON(importData);
      if (result.success) {
        toast.success('导入成功');
      } else {
        toast.warning(`导入部分完成，失败项: ${result.failedParts.join('、')}`, 5000);
      }
    } catch (error) {
      console.error('导入失败:', error);
      toast.error('导入失败：' + (error as Error).message);
    }
  });
};

// 切换下拉菜单
const toggleMenu = (event: MouseEvent) => {
  const target = event.currentTarget as HTMLElement;
  const rect = target.getBoundingClientRect();
  menuPosition.value = {
    x: rect.left - 100,
    y: rect.bottom + 4
  };
  showMenu.value = !showMenu.value;
};

// 关闭菜单
const closeMenu = () => {
  showMenu.value = false;
};

const boothSaveButtonSelector =
  '#js-mount-point-manage-item-edit > div.bg-white > div > div > div > div';

function clickBoothSaveButton(index: 1 | 2, label: string): void {
  const button = document.querySelector<HTMLButtonElement>(
    `${boothSaveButtonSelector}:nth-child(${index}) > button`
  );

  if (!button) {
    toast.error(`找不到 BOOTH 的“${label}”按钮`);
    return;
  }

  button.click();
}

const saveAsPrivate = () => clickBoothSaveButton(1, '保存为私密');
const saveAndPublish = () => clickBoothSaveButton(2, '保存并公开');

function findOpenFileDialog(): HTMLElement | null {
  const dialogs = document.querySelectorAll<HTMLElement>(
    'body > div.fixed.top-0.left-0.right-0'
  );

  return Array.from(dialogs).find(dialog =>
    dialog.textContent?.includes('Add/Edit Files')
    && !dialog.classList.contains('hidden')
  ) || null;
}

function findSingleItemFileButton(): HTMLElement | null {
  const headings = document.querySelectorAll<HTMLElement>(
    'h1, h2, h3, h4, [role="heading"]'
  );
  const fileHeading = Array.from(headings).find(heading =>
    /作品文件|digital files|downloadable files/i.test(heading.textContent?.trim() || '')
  );

  let container = fileHeading?.parentElement || null;
  for (let depth = 0; container && depth < 6; depth++) {
    const button = Array.from(
      container.querySelectorAll<HTMLElement>('button, [role="button"], .cursor-pointer')
    ).find(candidate => /^(Add\/Edit Files|Edit)$/i.test(candidate.textContent?.trim() || ''));
    if (button) return button;
    container = container.parentElement;
  }

  const addFileButton = Array.from(
    document.querySelectorAll<HTMLButtonElement>('button')
  ).find(button => button.textContent?.trim() === 'Add/Edit Files');
  if (addFileButton) return addFileButton;

  const downloadIcon = document.querySelector<HTMLElement>('i.icon-downloadables');
  return downloadIcon?.closest<HTMLElement>('button, [role="button"], .cursor-pointer')
    || null;
}

function toggleFilePanel(): void {
  const openDialog = findOpenFileDialog();
  if (openDialog) {
    const closeButton = Array.from(
      openDialog.querySelectorAll<HTMLButtonElement>('button')
    ).find(button =>
      Boolean(button.querySelector('pixiv-icon[name="32/BoothClose"]'))
      || /close|关闭/i.test(button.getAttribute('aria-label') || button.title)
    );

    if (!closeButton) {
      toast.error('找不到 BOOTH 文件面板的关闭按钮');
      return;
    }

    closeButton.click();
    return;
  }

  const firstVariationFileButton = props.api.variations.length > 0
    ? props.api.findVariationEditButton(0)
    : null;
  const openButton = firstVariationFileButton || findSingleItemFileButton();

  if (!openButton) {
    toast.error('找不到 BOOTH 的文件选择入口');
    return;
  }

  openButton.click();
}

// 导出当前 Tab 数据
function handleTabExport() {
  const activeTab = data.value.ui.activeTab;
  if (activeTab === 'edit') return;
  
  try {
    const timestamp = generateTimestamp();
    const exportData = activeTab === 'tags' ? exportTags() : exportItems();
    const fileName = `booth-${activeTab}-${timestamp}.json`;
    
    downloadJSON(exportData, fileName);
    toast.success(`${currentTabLabel.value}数据导出成功`);
  } catch (error) {
    console.error('导出失败:', error);
    toast.error('导出失败：' + (error as Error).message);
  }
}

// 导入当前 Tab 数据
function handleTabImport() {
  const activeTab = data.value.ui.activeTab;
  if (activeTab === 'edit') return;
  
  triggerFileInput('.json,application/json', async (file) => {
    try {
      const importData = await readJSONFile(file);
      
      if (activeTab === 'tags') {
        importTags(importData);
      } else {
        importItems(importData);
      }
      
      toast.success(`${currentTabLabel.value}数据导入成功`);
    } catch (error) {
      console.error('导入失败:', error);
      toast.error('导入失败：' + (error as Error).message);
    }
  });
}

// 获取当前 Tab 名称
const currentTabLabel = computed(() => {
  switch (data.value.ui.activeTab) {
    case 'tags': return '标签';
    case 'items': return '商品';
    case 'edit': return '编辑';
    default: return '';
  }
});

// 导出当前商品配置
function handleEditExport() {
  if (!props.itemId) {
    toast.error('无法获取当前商品ID');
    return;
  }
  
  try {
    const config = exportSingleItem(props.itemId);
    if (!config) {
      toast.error('当前商品没有配置数据');
      return;
    }
    
    const timestamp = generateTimestamp();
    downloadJSON(config, `booth-item-${props.itemId}-${timestamp}.json`);
    toast.success('商品配置导出成功');
  } catch (error) {
    console.error('导出失败:', error);
    toast.error('导出失败：' + (error as Error).message);
  }
}

/**
 * 导入商品配置
 */
function handleEditImport() {
  triggerFileInput('.json,application/json', async (file) => {
    try {
      const config = await readJSONFile(file);
      
      // 将导入的配置应用到当前商品
      config.itemId = props.itemId;

      // 先补齐/迁移旧格式（备份可能来自旧版本），再做后续清理
      storage.normalizeItemConfig(config);

      // 清理无效的文件ID（使用统一的 cleanMissingFileIds）
      const availableFileIds = new Set(props.api.files.map(f => f.id));
      const cleanupResult = cleanMissingFileIds(config, availableFileIds);
      const removedCount = cleanupResult.total;
      
      // 直接替换当前商品配置
      importSingleItem(config, { replace: true });
      
      // 显示结果提示
      const message = removedCount > 0 
        ? `当前商品配置已成功替换（已清理 ${removedCount} 个无效文件引用）`
        : '当前商品配置已成功替换';
      
      toast.success(message, 3000);
      console.log('[导入成功]', message, config.itemId, config.itemName);
    } catch (error) {
      console.error('导入失败:', error);
      toast.error('导入失败：' + (error as Error).message);
    }
  });
}

// 确认替换已有配置
function confirmReplaceConfig() {
  if (pendingImportConfig.value) {
    importSingleItem(pendingImportConfig.value, { replace: true });
    toast.success('商品配置导入成功');
  }
  showImportConflictDialog.value = false;
  pendingImportConfig.value = null;
}

// 取消导入
function cancelImport() {
  showImportConflictDialog.value = false;
  pendingImportConfig.value = null;
}

// 菜单项配置
const menuItems = computed<MenuItem[]>(() => {
  const isEditTab = data.value.ui.activeTab === 'edit';
  
  // 根据当前 Tab 确定导出/导入标签
  const exportLabel = isEditTab 
    ? '导出当前商品 (JSON)' 
    : `导出${currentTabLabel.value}数据 (JSON)`;
  
  const importLabel = isEditTab 
    ? '导入商品配置 (JSON)' 
    : `导入${currentTabLabel.value}数据 (JSON)`;
  
  const exportAction = isEditTab ? handleEditExport : handleTabExport;
  const importAction = isEditTab ? handleEditImport : handleTabImport;
  
  return [
    {
      label: '导出完整备份 (JSON)',
      icon: withSize(icons.upload, 14),
      action: handleExport
    },
    {
      label: '导入完整备份 (JSON)',
      icon: withSize(icons.download, 14),
      action: handleImport
    },
    {
      label: '-',
      icon: '',
      action: () => {}
    },
    {
      label: exportLabel,
      icon: withSize(icons.upload, 14),
      action: exportAction
    },
    {
      label: importLabel,
      icon: withSize(icons.download, 14),
      action: importAction
    }
  ];
});

// 设置 Toast 容器
onMounted(() => {
  if (sidebarRef.value) {
    toast.setContainer(sidebarRef.value);
  }

  // 配置读取失败时原始数据已自动备份，告知用户而不是静默用空配置
  if (storage.loadRecoveryKey) {
    toast.error(
      `配置读取失败，已用空配置启动；原始数据已备份在脚本存储「${storage.loadRecoveryKey}」中`,
      10000
    );
  }
});

onUnmounted(() => {
  toast.setContainer(null);
});
</script>

<template>
  <div ref="sidebarRef" class="booth-enhancer-sidebar">
    <!-- 标签栏（包含操作按钮） -->
    <TabBar
      :active-tab="data.ui.activeTab"
      :tabs="tabs"
      @update:active-tab="handleTabChange"
    >
      <template #actions>
        <IconButton :icon="icons.folder" title="打开/关闭文件选择面板" @click="toggleFilePanel" />
        <IconButton :icon="icons.lock" title="保存为私密" @click="saveAsPrivate" />
        <IconButton :icon="icons.upload" title="保存并公开" @click="saveAndPublish" />
        <IconButton :icon="icons.moreVertical" title="更多操作" @click="toggleMenu" />
        <IconButton :icon="icons.close" title="关闭" @click="closeSidebar" />
      </template>
    </TabBar>

    <!-- 下拉菜单 -->
    <ContextMenu
      :show="showMenu"
      :x="menuPosition.x"
      :y="menuPosition.y"
      :items="menuItems"
      @close="closeMenu"
    />

    <!-- 导入冲突确认 Modal -->
    <Modal
      :show="showImportConflictDialog"
      title="导入确认"
      :teleport-to="'.booth-enhancer-sidebar'"
      @close="cancelImport"
    >
      <div class="modal-content">
        <p>商品 ID <strong>{{ pendingImportConfig?.itemId }}</strong> 已存在配置。</p>
        <p>是否要替换现有配置？</p>
      </div>

      <template #footer>
        <button class="booth-btn booth-btn-md booth-btn-icon booth-btn-secondary" @click="cancelImport" title="取消">
          <span v-html="withSize(icons.close, 16)"></span>
        </button>
        <button class="booth-btn booth-btn-md booth-btn-icon booth-btn-danger" @click="confirmReplaceConfig" title="替换">
          <span v-html="withSize(icons.check, 16)"></span>
        </button>
      </template>
    </Modal>

    <!-- 内容区 -->
    <div class="sidebar-content">
      <component
        :is="getTabComponent()"
        :key="data.ui.activeTab"
        :api="props.api"
      />
    </div>
  </div>
</template>

<style scoped>
.booth-enhancer-sidebar {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: rgba(255, 255, 255, 0.98);
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius-lg) 0 0 var(--be-radius-lg);
  box-shadow: -6px 0 24px rgba(15, 23, 42, 0.08);
  font-size: var(--be-font-size-base);
  color: var(--be-color-text);
  overflow: hidden;
}

.sidebar-content {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: #fff;
  min-height: 0;
  position: relative;
}

/* Tab 切换动画 */
.tab-slide-enter-active {
  transition: opacity 0.2s ease-out, transform 0.2s ease-out;
}

.tab-slide-leave-active {
  transition: opacity 0.15s ease-in, transform 0.15s ease-in;
}

.tab-slide-enter-from {
  opacity: 0;
  transform: translateX(15px);
}

.tab-slide-leave-to {
  opacity: 0;
  transform: translateX(-10px);
}

.tab-slide-enter-to,
.tab-slide-leave-from {
  opacity: 1;
  transform: translateX(0);
}

/* 确保过渡元素占满容器 */
.sidebar-content > * {
  width: 100%;
  height: 100%;
}
</style>
