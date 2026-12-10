<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import type { ItemEditAPI } from '../../api/item-edit';
import CloudSyncModal from './components/CloudSyncModal.vue';
import CollabCursorOverlay from './components/CollabCursorOverlay.vue';
import PageCursorOverlay from './components/PageCursorOverlay.vue';
import { IconButton, Modal, TabBar, toast } from './components/ui';
import type { MenuItem } from './components/ui/ContextMenu.vue';
import ContextMenu from './components/ui/ContextMenu.vue';
import { icons, withSize } from './components/ui/icons';
import { useCloudSync, useStorage } from './composables';
import {
  computePageTargetKey,
  computeTargetKey,
  findHighlightableControl,
  findPageHighlightableControl,
  getActiveScrollContainer,
  getBoothPageRoot,
  inferPageControlLabel,
  inferSidebarControlLabel,
  isInsidePluginUi,
  type CursorPayload,
  type CursorSurface
} from './modules/sync';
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

// 云端协作同步
const cloudSync = useCloudSync();
const showCloudSyncModal = ref(false);
const dismissedCollisionSignature = ref<string | null>(null);
let lastRemoteToastAt = 0;
let lastRemoteUpdateToken = '';
let lastDbResetAt = 0;

function formatPeerLabel(peer: { name: string; ipMasked?: string }): string {
  if (!peer.ipMasked || peer.name === peer.ipMasked) return peer.name;
  return `${peer.name} (${peer.ipMasked})`;
}

const peersOnCurrentItem = computed(() => {
  return props.itemId ? cloudSync.getPeersOnItem(props.itemId) : [];
});

const collisionSignature = computed(() => {
  return peersOnCurrentItem.value
    .map(peer => peer.deviceId)
    .sort()
    .join(',');
});

watch(collisionSignature, (nextSignature) => {
  if (!nextSignature || nextSignature !== dismissedCollisionSignature.value) {
    dismissedCollisionSignature.value = null;
  }
});

const showCollisionBanner = computed(() => {
  return peersOnCurrentItem.value.length > 0
    && dismissedCollisionSignature.value !== collisionSignature.value;
});

const collisionBannerText = computed(() => {
  const peers = peersOnCurrentItem.value;
  if (peers.length === 0) return '';
  if (peers.length === 1) {
    return `${formatPeerLabel(peers[0])} 正在编辑此商品 · 请避免同时点 BOOTH 保存`;
  }
  const names = peers.slice(0, 2).map(formatPeerLabel).join('、');
  const suffix = peers.length > 2 ? ` 等 ${peers.length} 人` : '';
  return `${names}${suffix} 正在编辑此商品 · 请避免同时点 BOOTH 保存`;
});

const cloudSyncStatusClass = computed(() => {
  if (!cloudSync.configured.value) return '';
  const status = cloudSync.status.value;
  if (status === 'error') return 'status-error';
  if (status === 'syncing' || status === 'connecting') return 'status-syncing';
  if (status === 'connected') return 'status-connected';
  return 'status-idle';
});

const cloudSyncOnlineCount = computed(() => {
  const others = cloudSync.otherOnlinePeers.value.length;
  return others > 0 ? others + 1 : 0;
});

const cloudSyncTooltip = computed(() => {
  if (!cloudSync.configured.value) return '云端协作同步（点击开启）';
  const status = cloudSync.status.value;
  if (status === 'error') {
    return `云同步异常：${cloudSync.error.value || '请点击查看详情'}`;
  }
  if (status === 'syncing') return '正在同步云端数据...';
  if (status === 'connecting') return '正在连接云端同步...';
  const others = cloudSync.otherOnlinePeers.value;
  if (others.length > 0) {
    const names = ['我', ...others.map(peer => peer.name)].join('、');
    return `云同步已连接（${others.length + 1} 人在线：${names}）`;
  }
  const mode = cloudSync.transport.value === 'ws' ? 'WebSocket 实时' : 'HTTP 轮询';
  return `云同步已连接（${mode}）`;
});

function getFriendlyRecordName(key: string): string {
  if (key === 'tagTree') return '标签库';
  if (key === 'itemTree') return '商品库';
  if (key === 'globalTemplates') return '全局模板';
  if (key.startsWith('item:')) {
    const id = key.slice(5);
    return id === props.itemId ? '当前商品' : `商品 #${id}`;
  }
  return key;
}

watch(
  [() => props.itemId, () => data.value.ui.activeTab],
  ([itemId, activeTab]) => {
    cloudSync.updateActivity(itemId || null, activeTab);
  }
);

watch(
  cloudSync.lastRemoteUpdate,
  (update) => {
    if (!update?.updatedByName) return;
    const token = `${update.key}:${update.updatedAt}:${update.updatedByName}`;
    if (token === lastRemoteUpdateToken) return;
    lastRemoteUpdateToken = token;

    const now = Date.now();
    if (now - lastRemoteToastAt < 2500) return;
    lastRemoteToastAt = now;

    toast.info(`已同步 ${update.updatedByName} 更新的「${getFriendlyRecordName(update.key)}」`, 3000);
  }
);

watch(
  cloudSync.lastDbReset,
  (reset) => {
    if (!reset || reset.at === lastDbResetAt) return;
    lastDbResetAt = reset.at;
    const actor = formatPeerLabel({ name: reset.byName, ipMasked: reset.byIp });
    toast.warning(`${actor} 重置了云端数据库，本机数据已保留`, 5000);
  }
);

// ====== 协作者虚拟鼠标 & 控件高亮上报 ======
type OutgoingCursorPayload = Omit<CursorPayload, 'activeItemId' | 'activeTab'>;
const CURSOR_MOVE_THROTTLE_MS = 75;
let localCursorSentVisible = false;
let localCursorSurface: CursorSurface | null = null;
let lastCursorMoveSentAt = 0;
let trailingMoveTimer: ReturnType<typeof setTimeout> | null = null;
let trailingMovePayload: OutgoingCursorPayload | null = null;
let detachCursorTracking: (() => void) | null = null;

const collabCursorsEnabled = computed(() => {
  return Boolean(cloudSync.configured.value && cloudSync.config.value?.showCursors !== false);
});

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function canEmitCursorBase(): boolean {
  return Boolean(
    cloudSync.configured.value
    && cloudSync.transport.value === 'ws'
    && cloudSync.config.value?.showCursors !== false
  );
}

function canEmitSidebarCursor(): boolean {
  return canEmitCursorBase() && (
    cloudSync.hasOtherPeerOnSameContext()
    || cloudSync.hasOtherPeerOnSameItem()
  );
}

function canEmitPageCursor(): boolean {
  return canEmitCursorBase() && cloudSync.hasOtherPeerOnSameItem();
}

function clearTrailingCursorMove(): void {
  if (trailingMoveTimer !== null) {
    clearTimeout(trailingMoveTimer);
    trailingMoveTimer = null;
  }
  trailingMovePayload = null;
}

function emitCursorHidden(surface?: CursorSurface): void {
  clearTrailingCursorMove();
  if (!localCursorSentVisible) return;
  const lastSurface = surface ?? localCursorSurface ?? 'sidebar';
  localCursorSentVisible = false;
  localCursorSurface = null;
  cloudSync.sendCursor({ visible: false, surface: lastSurface });
}

function emitCursorPayload(payload: OutgoingCursorPayload): void {
  cloudSync.sendCursor(payload);
  localCursorSentVisible = payload.visible;
  localCursorSurface = payload.visible ? (payload.surface ?? 'sidebar') : null;
}

function buildSidebarCursorPayload(
  target: EventTarget | null,
  interaction: NonNullable<CursorPayload['interaction']>,
  clientX?: number,
  clientY?: number
): OutgoingCursorPayload | null {
  const rootEl = sidebarRef.value;
  if (!rootEl || !data.value.ui.sidebarOpen) return null;
  if (!(target instanceof Element) || !rootEl.contains(target)) return null;
  if (target.closest('.modal-container, [data-collab-overlay]')) {
    return null;
  }

  const rootRect = rootEl.getBoundingClientRect();
  if (rootRect.width <= 0 || rootRect.height <= 0) return null;

  const control = findHighlightableControl(target, rootEl);
  const targetKey = control ? computeTargetKey(control, rootEl) : null;
  const targetLabel = inferSidebarControlLabel(control, rootEl);

  let targetRx: number | undefined;
  let targetRy: number | undefined;
  if (control && targetKey) {
    const elRect = control.getBoundingClientRect();
    if (typeof clientX === 'number' && typeof clientY === 'number' && elRect.width > 0 && elRect.height > 0) {
      targetRx = clamp01((clientX - elRect.left) / elRect.width);
      targetRy = clamp01((clientY - elRect.top) / elRect.height);
    } else {
      targetRx = 0.5;
      targetRy = 0.5;
    }
  }

  let px = clientX;
  let py = clientY;
  if (typeof px !== 'number' || typeof py !== 'number') {
    const refRect = (control ?? (target instanceof HTMLElement ? target : null))?.getBoundingClientRect() ?? rootRect;
    px = refRect.left + refRect.width / 2;
    py = refRect.top + refRect.height / 2;
  }

  const scrollEl = getActiveScrollContainer(rootEl);
  const scrollRect = scrollEl.getBoundingClientRect();
  const xRatio = clamp01((px - rootRect.left) / rootRect.width);
  const yContent = Math.max(0, (py - scrollRect.top) + scrollEl.scrollTop);

  return {
    visible: true,
    surface: 'sidebar',
    xRatio,
    yContent,
    targetKey,
    targetLabel,
    targetRx,
    targetRy,
    interaction: interaction === 'move' && control ? 'hover' : interaction
  };
}

function buildPageCursorPayload(
  target: EventTarget | null,
  interaction: NonNullable<CursorPayload['interaction']>,
  clientX?: number,
  clientY?: number
): OutgoingCursorPayload | null {
  if (!(target instanceof Element) || isInsidePluginUi(target)) return null;

  const pageRoot = getBoothPageRoot();
  if (!pageRoot.contains(target)) return null;

  const pageRootRect = pageRoot.getBoundingClientRect();
  if (pageRootRect.width <= 0 || pageRootRect.height <= 0) return null;

  const control = findPageHighlightableControl(target, pageRoot);
  const targetKey = control ? computePageTargetKey(control, pageRoot) : null;
  const targetLabel = inferPageControlLabel(control, pageRoot);

  let targetRx: number | undefined;
  let targetRy: number | undefined;
  if (control && targetKey) {
    const elRect = control.getBoundingClientRect();
    if (typeof clientX === 'number' && typeof clientY === 'number' && elRect.width > 0 && elRect.height > 0) {
      targetRx = clamp01((clientX - elRect.left) / elRect.width);
      targetRy = clamp01((clientY - elRect.top) / elRect.height);
    } else {
      targetRx = 0.5;
      targetRy = 0.5;
    }
  }

  let px = clientX;
  let py = clientY;
  if (typeof px !== 'number' || typeof py !== 'number') {
    const refRect = (control ?? (target instanceof HTMLElement ? target : null))?.getBoundingClientRect() ?? pageRootRect;
    px = refRect.left + refRect.width / 2;
    py = refRect.top + refRect.height / 2;
  }

  const xRatio = clamp01((px - pageRootRect.left) / pageRootRect.width);
  const yContent = Math.max(0, py - pageRootRect.top);

  return {
    visible: true,
    surface: 'page',
    xRatio,
    yContent,
    targetKey,
    targetLabel,
    targetRx,
    targetRy,
    interaction: interaction === 'move' && control ? 'hover' : interaction
  };
}

function resolveCursorPayload(
  target: EventTarget | null,
  interaction: NonNullable<CursorPayload['interaction']>,
  clientX?: number,
  clientY?: number
): { payload: OutgoingCursorPayload | null; shouldHide: boolean } {
  const rootEl = sidebarRef.value;
  if (data.value.ui.sidebarOpen && rootEl && target instanceof Element && rootEl.contains(target)) {
    if (!canEmitSidebarCursor()) {
      return { payload: null, shouldHide: localCursorSentVisible };
    }
    const payload = buildSidebarCursorPayload(target, interaction, clientX, clientY);
    return { payload, shouldHide: payload === null };
  }

  if (isInsidePluginUi(target)) {
    return { payload: null, shouldHide: true };
  }

  if (!canEmitPageCursor()) {
    return { payload: null, shouldHide: localCursorSentVisible };
  }

  const payload = buildPageCursorPayload(target, interaction, clientX, clientY);
  return { payload, shouldHide: payload === null };
}

function attachCursorTracking(): () => void {
  const handlePointerMove = (event: PointerEvent) => {
    if (!canEmitCursorBase()) {
      clearTrailingCursorMove();
      return;
    }

    const { payload, shouldHide } = resolveCursorPayload(event.target, 'move', event.clientX, event.clientY);
    if (!payload) {
      if (shouldHide) emitCursorHidden();
      else clearTrailingCursorMove();
      return;
    }

    const now = Date.now();
    const elapsed = now - lastCursorMoveSentAt;
    const surfaceChanged = localCursorSurface !== null && payload.surface !== localCursorSurface;
    if (surfaceChanged || elapsed >= CURSOR_MOVE_THROTTLE_MS) {
      clearTrailingCursorMove();
      lastCursorMoveSentAt = now;
      emitCursorPayload(payload);
      return;
    }

    trailingMovePayload = payload;
    if (trailingMoveTimer === null) {
      trailingMoveTimer = setTimeout(() => {
        trailingMoveTimer = null;
        const next = trailingMovePayload;
        trailingMovePayload = null;
        if (!next) return;
        const canEmitNext = next.surface === 'page'
          ? canEmitPageCursor()
          : canEmitSidebarCursor();
        if (canEmitNext) {
          lastCursorMoveSentAt = Date.now();
          emitCursorPayload(next);
        }
      }, CURSOR_MOVE_THROTTLE_MS - elapsed);
    }
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (!canEmitCursorBase()) return;
    clearTrailingCursorMove();
    const { payload, shouldHide } = resolveCursorPayload(event.target, 'click', event.clientX, event.clientY);
    if (!payload) {
      if (shouldHide) emitCursorHidden();
      return;
    }
    lastCursorMoveSentAt = Date.now();
    emitCursorPayload(payload);
  };

  const handleFocusIn = (event: FocusEvent) => {
    if (!canEmitCursorBase()) return;
    const { payload } = resolveCursorPayload(event.target, 'focus');
    if (!payload) return;
    emitCursorPayload(payload);
  };

  const handlePointerLeave = () => {
    emitCursorHidden();
  };

  const handleWindowBlur = () => {
    emitCursorHidden();
  };

  document.addEventListener('pointermove', handlePointerMove, { passive: true });
  document.addEventListener('pointerdown', handlePointerDown, { passive: true });
  document.addEventListener('focusin', handleFocusIn, { passive: true });
  document.documentElement.addEventListener('pointerleave', handlePointerLeave, { passive: true });
  window.addEventListener('blur', handleWindowBlur);

  return () => {
    clearTrailingCursorMove();
    document.removeEventListener('pointermove', handlePointerMove);
    document.removeEventListener('pointerdown', handlePointerDown);
    document.removeEventListener('focusin', handleFocusIn);
    document.documentElement.removeEventListener('pointerleave', handlePointerLeave);
    window.removeEventListener('blur', handleWindowBlur);
  };
}

watch(showCloudSyncModal, (open) => {
  if (open) emitCursorHidden();
});

// 标签页配置
const tabs = [
  { id: 'tags', label: '标签' },
  { id: 'items', label: '商品' },
  { id: 'edit', label: '编辑' }
];

// 监听侧边栏开关状态
watch(() => data.value.ui.sidebarOpen, (isOpen) => {
  if (!isOpen && localCursorSurface === 'sidebar') {
    emitCursorHidden('sidebar');
  }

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

// 设置 Toast 容器并启动云同步
onMounted(() => {
  if (sidebarRef.value) {
    toast.setContainer(sidebarRef.value);
  }
  detachCursorTracking = attachCursorTracking();

  cloudSync.start(props.itemId || null, data.value.ui.activeTab);

  // 配置读取失败时原始数据已自动备份，告知用户而不是静默用空配置
  if (storage.loadRecoveryKey) {
    toast.error(
      `配置读取失败，已用空配置启动；原始数据已备份在脚本存储「${storage.loadRecoveryKey}」中`,
      10000
    );
  }
});

onUnmounted(() => {
  emitCursorHidden();
  detachCursorTracking?.();
  detachCursorTracking = null;
  cloudSync.stop();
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
        <button
          type="button"
          class="cloud-sync-btn"
          :class="[cloudSyncStatusClass, { configured: cloudSync.configured.value }]"
          :title="cloudSyncTooltip"
          :aria-label="cloudSyncTooltip"
          @click="showCloudSyncModal = true"
        >
          <span
            class="cloud-sync-icon"
            v-html="cloudSync.status.value === 'error' ? icons.cloudOff : icons.cloud"
          ></span>
          <span v-if="cloudSync.configured.value" class="cloud-sync-dot"></span>
          <span v-if="cloudSyncOnlineCount > 0" class="cloud-sync-badge">
            {{ cloudSyncOnlineCount > 9 ? '9+' : cloudSyncOnlineCount }}
          </span>
        </button>
        <IconButton :icon="icons.moreVertical" title="更多操作" @click="toggleMenu" />
        <IconButton :icon="icons.close" title="关闭" @click="closeSidebar" />
      </template>
    </TabBar>

    <!-- 同商品协作防冲突提醒横幅 -->
    <Transition name="collab-banner">
      <div v-if="showCollisionBanner" class="collab-banner" role="status">
        <div class="collab-banner-dots">
          <span
            v-for="peer in peersOnCurrentItem.slice(0, 3)"
            :key="peer.deviceId"
            class="collab-peer-dot"
            :style="{ backgroundColor: peer.color }"
            :title="formatPeerLabel(peer)"
          ></span>
        </div>
        <span class="collab-banner-text" :title="collisionBannerText">
          {{ collisionBannerText }}
        </span>
        <button
          type="button"
          class="collab-banner-detail"
          @click="showCloudSyncModal = true"
        >
          详情
        </button>
        <button
          type="button"
          class="collab-banner-close"
          title="暂时收起"
          aria-label="暂时收起"
          @click="dismissedCollisionSignature = collisionSignature"
        >
          <span v-html="withSize(icons.close, 13)"></span>
        </button>
      </div>
    </Transition>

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

    <!-- 云端协作同步弹窗 -->
    <CloudSyncModal
      :show="showCloudSyncModal"
      :current-item-id="props.itemId"
      @close="showCloudSyncModal = false"
    />

    <!-- 内容区 -->
    <div class="sidebar-content">
      <component
        :is="getTabComponent()"
        :key="data.ui.activeTab"
        :api="props.api"
      />
    </div>

    <!-- 侧边栏协作者虚拟鼠标与操作高亮层 -->
    <CollabCursorOverlay
      :root-el="sidebarRef"
      :cursors="cloudSync.visibleSidebarCursors.value"
      :enabled="collabCursorsEnabled"
    />

    <!-- BOOTH 原生页面协作者虚拟鼠标、高亮、四向定位条与侧边栏收起提示 -->
    <PageCursorOverlay
      :page-cursors="cloudSync.visiblePageCursors.value"
      :sidebar-peers="cloudSync.sidebarPeersOnSameItem.value"
      :sidebar-open="data.ui.sidebarOpen"
      :enabled="collabCursorsEnabled"
      @open-sidebar="data.ui.sidebarOpen = true"
    />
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

/* ====== 顶栏云同步按钮 ====== */
.cloud-sync-btn {
  position: relative;
  width: 30px;
  height: 30px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  background: transparent;
  color: var(--be-color-text-secondary);
  border-radius: var(--be-radius);
  cursor: pointer;
  transition: background var(--be-transition-normal),
              color var(--be-transition-normal),
              border-color var(--be-transition-normal),
              transform var(--be-transition-fast);
}

.cloud-sync-btn:hover {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text);
  border-color: var(--be-color-border);
  transform: translateY(-1px);
}

.cloud-sync-btn:active {
  transform: translateY(0);
}

.cloud-sync-btn:focus {
  outline: none;
}

.cloud-sync-btn:focus-visible {
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
}

.cloud-sync-btn.status-connected {
  color: #059669;
}

.cloud-sync-btn.status-syncing {
  color: var(--be-color-primary);
}

.cloud-sync-btn.status-error {
  color: var(--be-color-danger);
}

.cloud-sync-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cloud-sync-icon :deep(svg) {
  width: 16px;
  height: 16px;
  stroke-width: 2;
}

.cloud-sync-dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  border: 1.5px solid #ffffff;
  background: var(--be-color-gray-400);
  pointer-events: none;
}

.cloud-sync-btn.status-connected .cloud-sync-dot {
  background: var(--be-color-success);
}

.cloud-sync-btn.status-syncing .cloud-sync-dot {
  background: var(--be-color-primary);
  animation: cloud-dot-pulse 1.2s ease-in-out infinite;
}

.cloud-sync-btn.status-error .cloud-sync-dot {
  background: var(--be-color-danger);
}

.cloud-sync-badge {
  position: absolute;
  top: 1px;
  right: 1px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-primary);
  color: #ffffff;
  border: 1.5px solid #ffffff;
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

@keyframes cloud-dot-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.8);
  }
}

/* ====== 同商品协作提醒横幅 ====== */
.collab-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  color: #92400e;
  font-size: 11.5px;
  line-height: 1.4;
  flex-shrink: 0;
}

.collab-banner-dots {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.collab-peer-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1.5px solid #fffbeb;
  box-shadow: 0 0 0 1px rgba(146, 64, 14, 0.16);
}

.collab-peer-dot + .collab-peer-dot {
  margin-left: -3px;
}

.collab-banner-text {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  line-height: 1.35;
  word-break: break-word;
}

.collab-banner-detail {
  border: none;
  background: rgba(245, 158, 11, 0.16);
  color: #92400e;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: var(--be-radius-sm);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--be-transition-normal), color var(--be-transition-normal);
}

.collab-banner-detail:hover {
  background: rgba(245, 158, 11, 0.28);
  color: #78350f;
}

.collab-banner-close {
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: var(--be-radius-sm);
  background: transparent;
  color: #b45309;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--be-transition-normal), color var(--be-transition-normal);
}

.collab-banner-close:hover {
  background: rgba(245, 158, 11, 0.2);
  color: #78350f;
}

.collab-banner-enter-active,
.collab-banner-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.collab-banner-enter-from,
.collab-banner-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
