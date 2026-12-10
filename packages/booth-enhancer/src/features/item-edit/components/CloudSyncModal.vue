<script setup lang="ts">
import { computed, nextTick, onUnmounted, reactive, ref, watch } from 'vue';
import type {
  GlobalTemplateConfig,
  ItemData,
  NodeTree,
  SingleItemConfig,
  TagData
} from '../config-types';
import { useCloudSync } from '../composables';
import { ConfigStorage } from '../modules/ConfigStorage';
import {
  isItemRecordKey,
  type HealthInfo,
  type InitialSyncStrategy,
  type RecordMeta,
  type RevisionDetail,
  type RevisionMeta,
  type SpaceInspectResult
} from '../modules/sync';
import { Modal, toast } from './ui';
import { icons, withSize } from './ui/icons';

const props = defineProps<{
  show: boolean;
  currentItemId: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

const storage = ConfigStorage.getInstance();
const cloudSync = useCloudSync();
const { state } = cloudSync;

const eyeOffIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path>
  <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path>
  <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"></path>
  <line x1="1" y1="1" x2="23" y2="23"></line>
</svg>`;

// ====== 实时相对时间心跳 ======
const nowTick = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;

function startTick(): void {
  stopTick();
  nowTick.value = Date.now();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 30_000);
}

function stopTick(): void {
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

onUnmounted(stopTick);

// ====== 通用格式化 ======
function formatRelativeTime(timestamp: number | null | undefined, now = nowTick.value): string {
  if (!timestamp) return '尚未同步';
  const diff = Math.max(0, now - timestamp);
  if (diff < 15_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function extractHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function getFriendlyError(error: unknown, fallback = '操作失败，请稍后重试'): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

function formatActor(name: string, ipMasked?: string): string {
  if (!ipMasked || name === ipMasked) return name;
  return `${name} (${ipMasked})`;
}

function getTabActivityLabel(tab: string | null): string {
  switch (tab) {
    case 'tags':
      return '查看标签库';
    case 'items':
      return '查看商品库';
    case 'edit':
      return '编辑页面';
    default:
      return '在线';
  }
}

// ====== Stage A: 未连接（极简 3 输入） ======
const connectForm = reactive({
  serverUrl: '',
  password: '',
  nickname: ''
});
const showPassword = ref(false);
const healthChecking = ref(false);
const healthInfo = ref<HealthInfo | null>(null);
const healthError = ref<string | null>(null);
const inspecting = ref(false);
const inspectError = ref<string | null>(null);

watch(() => connectForm.serverUrl, () => {
  healthInfo.value = null;
  healthError.value = null;
});

const canInspect = computed(() => {
  return !inspecting.value
    && Boolean(connectForm.serverUrl.trim())
    && Boolean(connectForm.password);
});

async function handleCheckHealth(): Promise<void> {
  const url = connectForm.serverUrl.trim();
  if (!url || healthChecking.value) return;
  healthChecking.value = true;
  healthError.value = null;
  healthInfo.value = null;
  try {
    healthInfo.value = await cloudSync.checkHealth(url);
  } catch (error) {
    healthError.value = getFriendlyError(error, '无法连接到服务器，请检查 Worker 地址');
  } finally {
    healthChecking.value = false;
  }
}

// ====== Stage B: 首次同步策略确认 ======
const pendingInspect = ref<SpaceInspectResult | null>(null);
const selectedStrategy = ref<InitialSyncStrategy>('merge');
const connecting = ref(false);
const strategyError = ref<string | null>(null);

const recommendedStrategy = computed<InitialSyncStrategy>(() => {
  const result = pendingInspect.value;
  if (!result) return 'merge';
  const hasLocal = result.localStats.hasData;
  const hasRemote = result.remoteStats.totalRecords > 0;
  if (!hasLocal && hasRemote) return 'pull';
  if (hasLocal && !hasRemote) return 'push';
  return 'merge';
});

const strategyOptions: Array<{
  id: InitialSyncStrategy;
  title: string;
  desc: string;
}> = [
  {
    id: 'merge',
    title: '智能合并',
    desc: '按节点与商品 ID 自动合并本机与云端数据，双方改动都保留（执行前自动留本地备份）。'
  },
  {
    id: 'pull',
    title: '以云端为准（拉取覆盖）',
    desc: '拉取云端完整数据覆盖本机，适合新设备或首次接入团队数据（覆盖前自动留本地备份）。'
  },
  {
    id: 'push',
    title: '用本机覆盖云端',
    desc: '将本机全部配置推送到云端，并覆盖云端同名记录。'
  }
];

async function handleInspectSpace(): Promise<void> {
  if (!canInspect.value) return;
  inspecting.value = true;
  inspectError.value = null;
  try {
    const result = await cloudSync.inspectSpace({
      serverUrl: connectForm.serverUrl.trim(),
      password: connectForm.password,
      nickname: connectForm.nickname.trim() || undefined
    });
    pendingInspect.value = result;
    strategyError.value = null;
    if (!result.localStats.hasData && result.remoteStats.totalRecords > 0) {
      selectedStrategy.value = 'pull';
    } else if (result.localStats.hasData && result.remoteStats.totalRecords === 0) {
      selectedStrategy.value = 'push';
    } else {
      selectedStrategy.value = 'merge';
    }
  } catch (error) {
    inspectError.value = getFriendlyError(error, '连接检查失败，请核对 Worker 地址与访问密码');
  } finally {
    inspecting.value = false;
  }
}

function handleBackToForm(): void {
  pendingInspect.value = null;
  strategyError.value = null;
}

async function handleConfirmConnect(): Promise<void> {
  if (!pendingInspect.value || connecting.value) return;
  connecting.value = true;
  strategyError.value = null;
  try {
    await cloudSync.connectWithStrategy(
      {
        serverUrl: connectForm.serverUrl.trim(),
        password: connectForm.password,
        nickname: connectForm.nickname.trim() || undefined,
        autoSync: true,
        showCursors: true
      },
      selectedStrategy.value
    );
    pendingInspect.value = null;
    connectForm.password = '';
    showPassword.value = false;
    dashboardTab.value = 'status';
    toast.success('已连接云端同步空间');
  } catch (error) {
    strategyError.value = getFriendlyError(error, '同步连接失败，请重试');
  } finally {
    connecting.value = false;
  }
}

// ====== Stage C: 已连接控制台（2 Tabs） ======
const dashboardTab = ref<'status' | 'history'>('status');

const serverHost = computed(() => {
  return extractHost(state.config?.serverUrl || '');
});

const statusMeta = computed(() => {
  if (state.status === 'error') {
    return { label: '连接异常', tone: 'danger', pulse: false };
  }
  if (state.status === 'syncing') {
    return { label: '同步中', tone: 'primary', pulse: true };
  }
  if (state.status === 'connecting') {
    return { label: '连接中', tone: 'primary', pulse: true };
  }
  if (state.status === 'connected') {
    if (state.transport === 'ws') {
      return { label: 'WebSocket 实时', tone: 'success', pulse: false };
    }
    if (state.transport === 'http') {
      return { label: 'HTTP 轮询', tone: 'info', pulse: false };
    }
    return { label: '已连接', tone: 'success', pulse: false };
  }
  return { label: '未连接', tone: 'muted', pulse: false };
});

const isPasswordError = computed(() => {
  const err = state.error || '';
  return err.includes('密码') || err.includes('401');
});

// 立即同步
const manualSyncing = ref(false);

async function handleSyncNow(): Promise<void> {
  if (manualSyncing.value || state.status === 'syncing') return;
  manualSyncing.value = true;
  try {
    await cloudSync.syncNow();
    toast.success('已完成云端同步');
  } catch (error) {
    toast.error(getFriendlyError(error, '同步失败，请稍后重试'));
  } finally {
    manualSyncing.value = false;
  }
}

function handleEditConnection(): void {
  const previousUrl = state.config?.serverUrl || '';
  const previousNickname = state.config?.nickname || '';
  cloudSync.disconnect();
  connectForm.serverUrl = previousUrl;
  connectForm.nickname = previousNickname;
  connectForm.password = '';
  inspectError.value = null;
  toast.info('已断开旧连接，请重新输入访问密码');
}

// 我的身份 + 在线昵称编辑（无需重连）
const editingNickname = ref(false);
const nicknameDraft = ref('');
const nicknameInputRef = ref<HTMLInputElement | null>(null);

const myDisplayName = computed(() => {
  return state.me?.name || state.config?.nickname || state.me?.ipMasked || '当前设备';
});

const myIpMasked = computed(() => state.me?.ipMasked || '');

const myColor = computed(() => state.me?.color || '#3b82f6');

function startEditNickname(): void {
  nicknameDraft.value = state.config?.nickname || '';
  editingNickname.value = true;
  void nextTick(() => {
    nicknameInputRef.value?.focus();
    nicknameInputRef.value?.select();
  });
}

function cancelEditNickname(): void {
  editingNickname.value = false;
}

function saveNickname(): void {
  const trimmed = nicknameDraft.value.trim();
  cloudSync.setNickname(trimmed);
  editingNickname.value = false;
  toast.success(trimmed ? `昵称已更新为「${trimmed}」` : '已恢复默认脱敏 IP 显示');
}

// 在线设备排序：本机第一，同商品设备其次，其余按最近活跃时间倒序
const sortedPresence = computed(() => {
  return [...state.presence].sort((a, b) => {
    const aMe = a.deviceId === state.deviceId ? 1 : 0;
    const bMe = b.deviceId === state.deviceId ? 1 : 0;
    if (aMe !== bMe) return bMe - aMe;
    const aSame = props.currentItemId && a.activeItemId === props.currentItemId ? 1 : 0;
    const bSame = props.currentItemId && b.activeItemId === props.currentItemId ? 1 : 0;
    if (aSame !== bSame) return bSame - aSame;
    return b.lastActiveAt - a.lastActiveAt;
  });
});

// 云端数据分片
const remoteRecordMap = computed(() => {
  const map = new Map<string, RecordMeta>();
  for (const record of state.remoteRecords) {
    map.set(record.key, record);
  }
  return map;
});

const itemRemoteRecords = computed(() => {
  return state.remoteRecords
    .filter(record => isItemRecordKey(record.key))
    .sort((a, b) => b.updatedAt - a.updatedAt);
});

const sharedSlices = computed(() => [
  { key: 'tagTree', label: '标签预设库', meta: remoteRecordMap.value.get('tagTree') ?? null },
  { key: 'itemTree', label: '商品模型库', meta: remoteRecordMap.value.get('itemTree') ?? null },
  { key: 'globalTemplates', label: '全局模板', meta: remoteRecordMap.value.get('globalTemplates') ?? null }
]);

const currentItemRecordKey = computed(() => {
  return props.currentItemId ? `item:${props.currentItemId}` : '';
});

const currentItemMeta = computed(() => {
  return currentItemRecordKey.value ? (remoteRecordMap.value.get(currentItemRecordKey.value) ?? null) : null;
});

function openHistoryForKey(key: string): void {
  selectedHistoryKey.value = key;
  dashboardTab.value = 'history';
}

// 开关设置
function handleAutoSyncToggle(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked;
  cloudSync.setAutoSync(checked);
  toast.info(checked ? '已开启自动同步' : '已暂停自动同步，可随时点击立即同步');
}

function handleShowCursorsToggle(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked;
  cloudSync.setShowCursors(checked);
  toast.info(checked ? '已开启协作者虚拟鼠标与操作高亮' : '已隐藏协作者虚拟鼠标与操作高亮');
}

// 断开连接
const confirmDisconnect = ref(false);

function handleConfirmDisconnect(): void {
  const previousUrl = state.config?.serverUrl || '';
  const previousNickname = state.config?.nickname || '';
  confirmDisconnect.value = false;
  showResetPanel.value = false;
  resetConfirmPassword.value = '';
  resetError.value = null;
  editingNickname.value = false;
  cloudSync.disconnect();
  connectForm.serverUrl = previousUrl;
  connectForm.nickname = previousNickname;
  connectForm.password = '';
  toast.info('已断开云端同步，本机数据已完整保留');
}

// 危险区：重置云端数据库
const showResetPanel = ref(false);
const resetConfirmPassword = ref('');
const resettingDb = ref(false);
const resetError = ref<string | null>(null);

function toggleResetPanel(): void {
  showResetPanel.value = !showResetPanel.value;
  resetConfirmPassword.value = '';
  resetError.value = null;
}

async function handleConfirmResetDatabase(): Promise<void> {
  if (!resetConfirmPassword.value || resettingDb.value) return;
  resettingDb.value = true;
  resetError.value = null;
  try {
    await cloudSync.resetDatabase(resetConfirmPassword.value);
    showResetPanel.value = false;
    resetConfirmPassword.value = '';
    revisions.value = [];
    toast.success('云端数据库已清空并重置，本机数据已完整保留');
  } catch (error) {
    resetError.value = getFriendlyError(error, '重置失败，请确认访问密码是否正确');
  } finally {
    resettingDb.value = false;
  }
}

// ====== Tab 2: 历史版本 ======
const selectedHistoryKey = ref('tagTree');
const revisions = ref<RevisionMeta[]>([]);
const revisionsLoading = ref(false);
const revisionsError = ref<string | null>(null);

const expandedRevId = ref<number | null>(null);
const loadingRevDetailId = ref<number | null>(null);
const revisionDetailCache = reactive<Record<string, RevisionDetail>>({});
const revisionDetailError = ref<string | null>(null);

const confirmRestoreRevId = ref<number | null>(null);
const restoringRevId = ref<number | null>(null);

interface RevisionSummaryBlock {
  headline: string;
  metrics: Array<{ label: string; value: string }>;
  samples: string[];
}

function getLocalItemDisplayName(itemId: string): string {
  const name = storage.data.value.itemConfigs[itemId]?.itemName?.trim();
  return name ? `商品 #${itemId} · ${name}` : `商品 #${itemId}`;
}

const historyKeyOptions = computed(() => {
  const options: Array<{ value: string; label: string }> = [
    { value: 'tagTree', label: '标签预设库' },
    { value: 'itemTree', label: '商品模型库' },
    { value: 'globalTemplates', label: '全局模板' }
  ];
  const seen = new Set(options.map(item => item.value));

  if (props.currentItemId) {
    const key = `item:${props.currentItemId}`;
    const localName = storage.data.value.itemConfigs[props.currentItemId]?.itemName?.trim();
    options.push({
      value: key,
      label: localName ? `当前商品 (#${props.currentItemId} · ${localName})` : `当前商品 (#${props.currentItemId})`
    });
    seen.add(key);
  }

  for (const record of itemRemoteRecords.value) {
    if (seen.has(record.key)) continue;
    const id = record.key.slice(5);
    options.push({
      value: record.key,
      label: getLocalItemDisplayName(id)
    });
    seen.add(record.key);
  }

  return options;
});

function summarizeRevisionPayload(key: string, payload: unknown): RevisionSummaryBlock {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { headline: '数据快照', metrics: [{ label: '状态', value: '暂无可解析摘要' }], samples: [] };
  }

  if (key === 'tagTree') {
    const tree = payload as Partial<NodeTree<TagData>>;
    const nodes = tree.nodes && typeof tree.nodes === 'object' ? Object.values(tree.nodes) : [];
    const presetNodes = nodes.filter(node => Array.isArray(node?.data?.tags) && node.data.tags.length > 0);
    const uniqueTags = new Set<string>();
    for (const node of presetNodes) {
      for (const tag of node.data?.tags ?? []) uniqueTags.add(tag);
    }
    const samples = nodes
      .filter(node => node?.name)
      .slice(0, 5)
      .map(node => node.name);
    return {
      headline: '标签预设库快照',
      metrics: [
        { label: '全部节点', value: `${nodes.length} 个` },
        { label: '标签预设', value: `${presetNodes.length} 个` },
        { label: '去重标签', value: `${uniqueTags.size} 个` }
      ],
      samples
    };
  }

  if (key === 'itemTree') {
    const tree = payload as Partial<NodeTree<ItemData>>;
    const nodes = tree.nodes && typeof tree.nodes === 'object' ? Object.values(tree.nodes) : [];
    const itemNodes = nodes.filter(node => Boolean(node?.data));
    const samples = itemNodes
      .slice(0, 5)
      .map(node => node.data?.itemName || node.name)
      .filter((name): name is string => Boolean(name));
    return {
      headline: '商品模型库快照',
      metrics: [
        { label: '全部节点', value: `${nodes.length} 个` },
        { label: '模型条目', value: `${itemNodes.length} 个` }
      ],
      samples
    };
  }

  if (key === 'globalTemplates') {
    const tpl = payload as Partial<GlobalTemplateConfig>;
    const count = (arr: unknown) => (Array.isArray(arr) ? arr.length : 0);
    return {
      headline: '全局模板快照',
      metrics: [
        { label: '商品名模板', value: `${count(tpl.nameTemplates)}` },
        { label: '描述模板', value: `${count(tpl.descriptionTemplates)}` },
        { label: '折扣模板', value: `${count(tpl.discountTemplates)}` },
        { label: '折扣标识', value: `${count(tpl.discountIndicatorTemplates)}` },
        { label: '日志模板', value: `${count(tpl.logTemplates)}` },
        { label: '商品信息', value: `${count(tpl.itemInfoTemplates)}` },
        { label: '段落模板', value: `${count(tpl.sectionTemplates)}` }
      ],
      samples: []
    };
  }

  if (isItemRecordKey(key)) {
    const item = payload as Partial<SingleItemConfig>;
    const variations = Array.isArray(item.variations) ? item.variations : [];
    const sections = Array.isArray(item.sections) ? item.sections : [];
    const tagNodeIds = Array.isArray(item.tagNodeIds) ? item.tagNodeIds : [];
    const metrics: Array<{ label: string; value: string }> = [
      { label: '商品类型', value: item.itemType === 'adaptation' ? '适配商品' : '普通商品' },
      { label: '变体数量', value: `${variations.length} 个` },
      { label: '正文段落', value: `${sections.length} 段` },
      { label: '关联标签组', value: `${tagNodeIds.length} 组` }
    ];
    if (item.discount?.enabled) {
      const periodCount = Array.isArray(item.discount.periods) ? item.discount.periods.length : 0;
      metrics.push({ label: '折扣活动', value: `已开启 (${periodCount} 时段)` });
    }
    const samples = variations
      .map(v => v?.name?.trim())
      .filter((name): name is string => Boolean(name))
      .slice(0, 4);
    return {
      headline: item.itemName?.trim() || `商品 #${key.slice(5)}（未命名）`,
      metrics,
      samples
    };
  }

  return { headline: '云端记录快照', metrics: [{ label: '状态', value: '已保存' }], samples: [] };
}

function getRevisionCacheKey(key: string, revId: number): string {
  return `${key}:${revId}`;
}

function getRevisionSummary(key: string, revId: number): RevisionSummaryBlock | null {
  const detail = revisionDetailCache[getRevisionCacheKey(key, revId)];
  if (!detail) return null;
  return summarizeRevisionPayload(key, detail.payload);
}

async function loadRevisions(): Promise<void> {
  if (!state.configured) return;
  const key = selectedHistoryKey.value;
  revisionsLoading.value = true;
  revisionsError.value = null;
  expandedRevId.value = null;
  confirmRestoreRevId.value = null;
  revisionDetailError.value = null;
  try {
    const list = await cloudSync.listRevisions(key);
    if (selectedHistoryKey.value === key) {
      revisions.value = list;
    }
  } catch (error) {
    if (selectedHistoryKey.value === key) {
      revisionsError.value = getFriendlyError(error, '加载历史版本失败');
      revisions.value = [];
    }
  } finally {
    if (selectedHistoryKey.value === key) {
      revisionsLoading.value = false;
    }
  }
}

async function toggleRevisionSummary(rev: RevisionMeta): Promise<void> {
  if (expandedRevId.value === rev.id) {
    expandedRevId.value = null;
    revisionDetailError.value = null;
    return;
  }
  expandedRevId.value = rev.id;
  confirmRestoreRevId.value = null;
  revisionDetailError.value = null;

  const cacheKey = getRevisionCacheKey(selectedHistoryKey.value, rev.id);
  if (revisionDetailCache[cacheKey]) return;

  loadingRevDetailId.value = rev.id;
  try {
    const detail = await cloudSync.getRevision(selectedHistoryKey.value, rev.id);
    revisionDetailCache[cacheKey] = detail;
  } catch (error) {
    revisionDetailError.value = getFriendlyError(error, '获取版本摘要失败');
  } finally {
    if (loadingRevDetailId.value === rev.id) {
      loadingRevDetailId.value = null;
    }
  }
}

async function handleRestoreRevision(rev: RevisionMeta): Promise<void> {
  if (restoringRevId.value !== null) return;
  restoringRevId.value = rev.id;
  try {
    await cloudSync.restoreRevision(selectedHistoryKey.value, rev.id);
    confirmRestoreRevId.value = null;
    toast.success(`已恢复到 v${rev.version}，并自动生成新版本`);
    await loadRevisions();
  } catch (error) {
    toast.error(getFriendlyError(error, '恢复版本失败，请稍后重试'));
  } finally {
    restoringRevId.value = null;
  }
}

// ====== 阶段切换与生命周期 ======
const activeStage = computed<'strategy' | 'onboarding' | 'dashboard'>(() => {
  if (pendingInspect.value) return 'strategy';
  if (!state.configured) return 'onboarding';
  return 'dashboard';
});

const modalTitle = computed(() => {
  if (activeStage.value === 'strategy') return '确认首次同步方式';
  return '云端协作同步';
});

const isBusy = computed(() => inspecting.value || connecting.value || resettingDb.value);

watch(
  () => props.show,
  (visible) => {
    if (visible) {
      startTick();
      confirmDisconnect.value = false;
      showResetPanel.value = false;
      resetConfirmPassword.value = '';
      resetError.value = null;
      confirmRestoreRevId.value = null;
      if (state.configured && dashboardTab.value === 'history') {
        void loadRevisions();
      }
    } else {
      stopTick();
      editingNickname.value = false;
      confirmDisconnect.value = false;
      showResetPanel.value = false;
      resetConfirmPassword.value = '';
      resetError.value = null;
      confirmRestoreRevId.value = null;
    }
  },
  { immediate: true }
);

watch(
  [dashboardTab, selectedHistoryKey, () => state.configured],
  ([tab, , configured]) => {
    if (props.show && configured && tab === 'history') {
      void loadRevisions();
    }
  }
);

function handleClose(): void {
  if (isBusy.value) return;
  emit('close');
}
</script>

<template>
  <Modal
    :show="show"
    :title="modalTitle"
    size="lg"
    :close-on-click-outside="!isBusy"
    :close-on-esc="!isBusy"
    :teleport-to="'.booth-enhancer-sidebar'"
    @close="handleClose"
  >
    <div class="cs-root">
      <!-- ==================== Stage B: 首次同步策略确认 ==================== -->
      <template v-if="activeStage === 'strategy' && pendingInspect">
        <div class="cs-stage-intro">
          <span class="cs-identity-chip">
            <span class="cs-dot" :style="{ backgroundColor: pendingInspect.summary.me.color }"></span>
            <span>
              将以「{{ formatActor(pendingInspect.summary.me.name, pendingInspect.summary.me.ipMasked) }}」身份连接
            </span>
          </span>
        </div>

        <!-- 2列数据对比卡片 -->
        <div class="cs-compare-grid">
          <div class="cs-compare-card">
            <div class="cs-compare-title">本机数据</div>
            <template v-if="pendingInspect.localStats.hasData">
              <div class="cs-stat-line">
                <span>标签预设</span>
                <strong>{{ pendingInspect.localStats.tagPresetCount }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>商品模型</span>
                <strong>{{ pendingInspect.localStats.itemCount }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>全局模板</span>
                <strong>{{ pendingInspect.localStats.templateCount }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>商品配置</span>
                <strong>{{ pendingInspect.localStats.itemConfigCount }}</strong>
              </div>
            </template>
            <div v-else class="cs-compare-empty">本机暂无数据</div>
          </div>

          <div class="cs-compare-card cs-compare-card-cloud">
            <div class="cs-compare-title">云端空间</div>
            <template v-if="pendingInspect.remoteStats.totalRecords > 0">
              <div class="cs-stat-line">
                <span>标签预设库</span>
                <strong>{{ pendingInspect.remoteStats.hasTagTree ? '已有' : '空' }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>商品模型库</span>
                <strong>{{ pendingInspect.remoteStats.hasItemTree ? '已有' : '空' }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>全局模板</span>
                <strong>{{ pendingInspect.remoteStats.hasTemplates ? '已有' : '空' }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>商品配置</span>
                <strong>{{ pendingInspect.remoteStats.itemConfigCount }} 个</strong>
              </div>
            </template>
            <div v-else class="cs-compare-empty">云端空间为空</div>
            <div v-if="pendingInspect.summary.presence.length > 0" class="cs-stat-line cs-stat-line-divider">
              <span>当前在线</span>
              <strong>{{ pendingInspect.summary.presence.length }} 台设备</strong>
            </div>
          </div>
        </div>

        <!-- 3 项策略选择 -->
        <div class="cs-strategy-list">
          <button
            v-for="opt in strategyOptions"
            :key="opt.id"
            type="button"
            class="cs-strategy-card"
            :class="{ selected: selectedStrategy === opt.id }"
            @click="selectedStrategy = opt.id"
          >
            <span class="cs-radio-mark" :class="{ checked: selectedStrategy === opt.id }">
              <span v-if="selectedStrategy === opt.id" v-html="withSize(icons.check, 11, 2.8)"></span>
            </span>
            <span class="cs-strategy-body">
              <span class="cs-strategy-head">
                <span class="cs-strategy-name">{{ opt.title }}</span>
                <span v-if="recommendedStrategy === opt.id" class="cs-pill cs-pill-primary">推荐</span>
              </span>
              <span class="cs-strategy-desc">{{ opt.desc }}</span>
            </span>
          </button>
        </div>

        <div v-if="strategyError" class="cs-alert cs-alert-danger">
          <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
          <span>{{ strategyError }}</span>
        </div>
      </template>

      <!-- ==================== Stage A: 未连接（极简 3 输入） ==================== -->
      <template v-else-if="activeStage === 'onboarding'">
        <div class="cs-hero-note">
          <span class="cs-hero-icon" v-html="withSize(icons.cloud, 16)"></span>
          <span>输入自部署的 Cloudflare Worker 地址与访问密码，即可与队友实时同步商品配置与在线状态。</span>
        </div>

        <div class="cs-section-stack">
          <!-- 1. Worker 服务器地址 -->
          <div class="form-group">
            <label for="cs-server-url">Worker 服务器地址 <span class="required">*</span></label>
            <div class="cs-input-row">
              <div class="cs-input-grow">
                <input
                  id="cs-server-url"
                  v-model="connectForm.serverUrl"
                  type="url"
                  placeholder="https://booth-enhancer-sync.xxx.workers.dev"
                  spellcheck="false"
                  @keyup.enter="handleInspectSpace"
                />
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-md booth-btn-secondary cs-shrink-0"
                :disabled="healthChecking || !connectForm.serverUrl.trim()"
                @click="handleCheckHealth"
              >
                <span v-if="healthChecking" class="cs-spinner cs-spinner-dark"></span>
                <span>{{ healthChecking ? '测试中' : '测试连接' }}</span>
              </button>
            </div>

            <div v-if="healthInfo" class="cs-health-row">
              <span class="cs-pill cs-pill-success">
                <span class="cs-inline-icon" v-html="withSize(icons.check, 11, 2.6)"></span>
                服务正常 v{{ healthInfo.version }}
              </span>
              <span
                class="cs-pill"
                :class="healthInfo.passwordConfigured ? 'cs-pill-success' : 'cs-pill-amber'"
              >
                {{ healthInfo.passwordConfigured ? '已启用密码保护' : '服务端尚未设置访问密码' }}
              </span>
            </div>
            <div v-else-if="healthError" class="cs-field-error">{{ healthError }}</div>
          </div>

          <!-- 2. 访问密码 -->
          <div class="form-group">
            <label for="cs-password">访问密码 <span class="required">*</span></label>
            <div class="cs-password-wrap">
              <input
                id="cs-password"
                v-model="connectForm.password"
                :type="showPassword ? 'text' : 'password'"
                class="cs-password-input"
                placeholder="输入 Cloudflare Worker 访问密码"
                autocomplete="off"
                @keyup.enter="handleInspectSpace"
              />
              <button
                type="button"
                class="cs-eye-btn"
                :title="showPassword ? '隐藏密码' : '显示密码'"
                :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                @click="showPassword = !showPassword"
              >
                <span v-html="withSize(showPassword ? eyeOffIcon : icons.eye, 15)"></span>
              </button>
            </div>
          </div>

          <!-- 3. 我的昵称 -->
          <div class="form-group">
            <label for="cs-nickname">
              我的昵称
              <span class="label-hint">（选填）</span>
            </label>
            <input
              id="cs-nickname"
              v-model="connectForm.nickname"
              type="text"
              maxlength="40"
              placeholder="选填（如：Yueby），不填默认显示脱敏 IP"
              @keyup.enter="handleInspectSpace"
            />
          </div>

          <div v-if="inspectError" class="cs-alert cs-alert-danger">
            <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
            <span>{{ inspectError }}</span>
          </div>

          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-primary cs-full-btn"
            :disabled="!canInspect"
            @click="handleInspectSpace"
          >
            <span v-if="inspecting" class="cs-spinner"></span>
            <span>{{ inspecting ? '正在连接并检查数据...' : '连接并检查数据' }}</span>
          </button>

          <!-- 折叠自部署指南 -->
          <details class="cs-deploy-guide">
            <summary class="cs-deploy-summary">
              <span class="cs-inline-icon" v-html="withSize(icons.info, 14)"></span>
              <span>如何 1 分钟免费自部署 Cloudflare 同步服务？</span>
            </summary>
            <ol class="cs-deploy-steps">
              <li>
                进入同步服务目录：<code>cd workers/booth-enhancer-sync</code>
              </li>
              <li>
                登录 Cloudflare 并设置访问密码：<code>npx wrangler login && npx wrangler secret put SYNC_PASSWORD</code>
              </li>
              <li>
                一键部署：<code>npx wrangler deploy</code>（免费套餐自带 Durable Objects SQLite，无需额外数据库）
              </li>
            </ol>
          </details>
        </div>
      </template>

      <!-- ==================== Stage C: 已连接控制台（2 Tabs） ==================== -->
      <template v-else>
        <!-- 顶部状态条 -->
        <div class="cs-header-strip">
          <div class="cs-header-main">
            <div class="cs-server-row">
              <span class="cs-server-icon" v-html="withSize(icons.cloud, 13)"></span>
              <span class="cs-server-host cs-mono-text" :title="state.config?.serverUrl">{{ serverHost }}</span>
            </div>
            <div class="cs-status-meta-row">
              <span class="cs-status-pill" :class="[`tone-${statusMeta.tone}`, { pulse: statusMeta.pulse }]">
                <span class="cs-status-dot"></span>
                <span>{{ statusMeta.label }}</span>
              </span>
              <span class="cs-last-sync">
                {{ state.status === 'syncing' ? '正在同步数据...' : `上次同步：${formatRelativeTime(state.lastSyncAt)}` }}
              </span>
            </div>
          </div>

          <button
            type="button"
            class="booth-btn booth-btn-sm booth-btn-secondary cs-sync-now-btn cs-shrink-0"
            :disabled="manualSyncing || state.status === 'syncing'"
            @click="handleSyncNow"
          >
            <span
              class="cs-btn-icon"
              :class="{ spinning: manualSyncing || state.status === 'syncing' }"
              v-html="withSize(icons.refresh, 13)"
            ></span>
            <span>立即同步</span>
          </button>
        </div>

        <!-- 异常告警条 -->
        <div v-if="state.error" class="cs-alert cs-alert-danger cs-alert-actionable">
          <div class="cs-alert-body">
            <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
            <span>{{ state.error }}</span>
          </div>
          <button
            v-if="isPasswordError"
            type="button"
            class="booth-btn booth-btn-sm booth-btn-danger cs-shrink-0"
            @click="handleEditConnection"
          >
            修改连接
          </button>
          <button
            v-else
            type="button"
            class="booth-btn booth-btn-sm booth-btn-secondary cs-shrink-0"
            :disabled="manualSyncing"
            @click="handleSyncNow"
          >
            重试
          </button>
        </div>

        <!-- 2 Tab 导航 -->
        <div class="cs-dash-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="cs-dash-tab"
            :class="{ active: dashboardTab === 'status' }"
            :aria-selected="dashboardTab === 'status'"
            @click="dashboardTab = 'status'"
          >
            <span class="cs-tab-svg" v-html="withSize(icons.cloud, 14)"></span>
            <span>同步状态</span>
          </button>
          <button
            type="button"
            role="tab"
            class="cs-dash-tab"
            :class="{ active: dashboardTab === 'history' }"
            :aria-selected="dashboardTab === 'history'"
            @click="dashboardTab = 'history'"
          >
            <span class="cs-tab-svg" v-html="withSize(icons.history, 14)"></span>
            <span>历史版本</span>
          </button>
        </div>

        <!-- ===== Tab 1: 同步状态 ===== -->
        <div v-if="dashboardTab === 'status'" class="cs-section-stack">
          <!-- 我的身份卡片（实时改昵称） -->
          <section class="cs-card cs-identity-card">
            <div class="cs-card-head">
              <span class="cs-card-title">我的身份</span>
              <span class="cs-card-meta">实时生效，无需重连</span>
            </div>

            <div v-if="!editingNickname" class="cs-me-row">
              <span class="cs-avatar-dot" :style="{ backgroundColor: myColor }"></span>
              <div class="cs-me-info">
                <span class="cs-peer-name">{{ myDisplayName }}</span>
                <span v-if="myIpMasked" class="cs-ip-chip">{{ myIpMasked }}</span>
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-ghost cs-shrink-0"
                title="修改昵称"
                @click="startEditNickname"
              >
                <span class="cs-btn-icon" v-html="withSize(icons.edit, 13)"></span>
                <span>改昵称</span>
              </button>
            </div>

            <div v-else class="cs-nickname-edit-row">
              <span class="cs-avatar-dot" :style="{ backgroundColor: myColor }"></span>
              <div class="cs-input-grow">
                <input
                  ref="nicknameInputRef"
                  v-model="nicknameDraft"
                  type="text"
                  maxlength="40"
                  placeholder="输入昵称（留空则显示脱敏 IP）"
                  @keyup.enter="saveNickname"
                  @keyup.esc="cancelEditNickname"
                />
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-primary cs-shrink-0"
                title="保存昵称"
                @click="saveNickname"
              >
                <span v-html="withSize(icons.check, 13)"></span>
              </button>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-secondary cs-shrink-0"
                title="取消"
                @click="cancelEditNickname"
              >
                <span v-html="withSize(icons.close, 13)"></span>
              </button>
            </div>
          </section>

          <!-- 在线设备卡片 -->
          <section class="cs-card">
            <div class="cs-card-head">
              <span class="cs-card-title">在线设备</span>
              <span class="cs-card-meta">{{ sortedPresence.length }} 台在线</span>
            </div>

            <div v-if="sortedPresence.length > 0" class="cs-list">
              <div
                v-for="peer in sortedPresence"
                :key="peer.deviceId"
                class="cs-peer-row"
              >
                <span class="cs-avatar-dot" :style="{ backgroundColor: peer.color }"></span>
                <div class="cs-peer-info">
                  <div class="cs-peer-name-row">
                    <span class="cs-peer-name">{{ peer.name }}</span>
                    <span v-if="peer.ipMasked && peer.name !== peer.ipMasked" class="cs-ip-chip">
                      {{ peer.ipMasked }}
                    </span>
                    <span v-if="peer.deviceId === state.deviceId" class="cs-pill cs-pill-primary">本机</span>
                    <span class="cs-transport-tag">{{ peer.transport === 'ws' ? '实时' : '轮询' }}</span>
                  </div>
                  <div class="cs-peer-activity-row">
                    <span
                      v-if="peer.activeItemId"
                      class="cs-activity-pill"
                      :class="{
                        warn: peer.activeItemId === currentItemId && peer.deviceId !== state.deviceId
                      }"
                    >
                      {{ peer.activeItemId === currentItemId && peer.deviceId !== state.deviceId
                        ? `正在编辑当前商品 #${peer.activeItemId}`
                        : `正在编辑 #${peer.activeItemId}` }}
                    </span>
                    <span v-else class="cs-activity-pill">
                      {{ getTabActivityLabel(peer.activeTab) }}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="cs-empty-inline">
              当前暂无其他设备在线
            </div>
          </section>

          <!-- 云端数据分片 -->
          <section class="cs-card">
            <div class="cs-card-head">
              <span class="cs-card-title">云端数据分片</span>
              <span class="cs-card-meta">点击查看历史</span>
            </div>

            <div class="cs-slice-list">
              <button
                v-for="slice in sharedSlices"
                :key="slice.key"
                type="button"
                class="cs-slice-row"
                @click="openHistoryForKey(slice.key)"
              >
                <div class="cs-slice-left">
                  <span class="cs-slice-name">{{ slice.label }}</span>
                  <span class="cs-slice-sub">
                    <template v-if="slice.meta">
                      {{ formatActor(slice.meta.updatedByName, slice.meta.updatedByIp) }} · {{ formatRelativeTime(slice.meta.updatedAt) }}
                    </template>
                    <template v-else>尚未同步到云端</template>
                  </span>
                </div>
                <div class="cs-slice-right">
                  <span class="cs-ver-badge" :class="{ empty: !slice.meta }">
                    {{ slice.meta ? `v${slice.meta.version}` : '空' }}
                  </span>
                  <span class="cs-row-arrow" v-html="withSize(icons.chevronRight, 13)"></span>
                </div>
              </button>

              <!-- 当前商品分片 -->
              <button
                v-if="currentItemId"
                type="button"
                class="cs-slice-row"
                @click="openHistoryForKey(currentItemRecordKey)"
              >
                <div class="cs-slice-left">
                  <span class="cs-slice-name">当前商品 (#{{ currentItemId }})</span>
                  <span class="cs-slice-sub">
                    <template v-if="currentItemMeta">
                      {{ formatActor(currentItemMeta.updatedByName, currentItemMeta.updatedByIp) }} · {{ formatRelativeTime(currentItemMeta.updatedAt) }}
                    </template>
                    <template v-else>本地尚未上传此商品配置</template>
                  </span>
                </div>
                <div class="cs-slice-right">
                  <span class="cs-ver-badge" :class="{ empty: !currentItemMeta }">
                    {{ currentItemMeta ? `v${currentItemMeta.version}` : '未上传' }}
                  </span>
                  <span class="cs-row-arrow" v-html="withSize(icons.chevronRight, 13)"></span>
                </div>
              </button>

              <!-- 商品配置总览行 -->
              <button
                type="button"
                class="cs-slice-row"
                @click="openHistoryForKey(itemRemoteRecords[0]?.key || currentItemRecordKey || 'tagTree')"
              >
                <div class="cs-slice-left">
                  <span class="cs-slice-name">商品配置总览</span>
                  <span class="cs-slice-sub">
                    <template v-if="itemRemoteRecords.length > 0">
                      最近更新：{{ formatActor(itemRemoteRecords[0].updatedByName, itemRemoteRecords[0].updatedByIp) }} · {{ formatRelativeTime(itemRemoteRecords[0].updatedAt) }}
                    </template>
                    <template v-else>云端暂无已保存的商品配置</template>
                  </span>
                </div>
                <div class="cs-slice-right">
                  <span class="cs-ver-badge">{{ itemRemoteRecords.length }} 个</span>
                  <span class="cs-row-arrow" v-html="withSize(icons.chevronRight, 13)"></span>
                </div>
              </button>
            </div>
          </section>

          <!-- 开关与连接操作 -->
          <section class="cs-card">
            <div class="cs-setting-list">
              <div class="cs-setting-row">
                <div class="cs-setting-info">
                  <div class="cs-setting-title">自动同步</div>
                  <div class="cs-setting-desc">本地修改保存后自动推送到云端</div>
                </div>
                <label class="booth-toggle booth-toggle-sm" aria-label="自动同步开关">
                  <input
                    type="checkbox"
                    :checked="state.config?.autoSync ?? true"
                    @change="handleAutoSyncToggle"
                  />
                  <span class="toggle-slider"></span>
                </label>
              </div>

              <div class="cs-setting-row">
                <div class="cs-setting-info">
                  <div class="cs-setting-title">显示协作者虚拟鼠标与操作高亮</div>
                  <div class="cs-setting-desc">仅在多人同屏且 WebSocket 实时连接时生效</div>
                </div>
                <label class="booth-toggle booth-toggle-sm" aria-label="协作者虚拟鼠标开关">
                  <input
                    type="checkbox"
                    :checked="state.config?.showCursors ?? true"
                    @change="handleShowCursorsToggle"
                  />
                  <span class="toggle-slider"></span>
                </label>
              </div>
            </div>

            <div class="cs-card-footer-row">
              <button
                type="button"
                class="booth-btn booth-btn-sm cs-danger-outline-btn cs-full-btn"
                @click="confirmDisconnect = !confirmDisconnect"
              >
                <span class="cs-btn-icon" v-html="withSize(icons.logOut, 13)"></span>
                <span>断开连接</span>
              </button>
            </div>

            <!-- 断开连接内联确认 -->
            <div v-if="confirmDisconnect" class="cs-inline-confirm">
              <p class="cs-confirm-text">
                断开后将停止云端同步，<strong>本机数据会完整保留</strong>，可随时重新输入地址与密码连接。
              </p>
              <div class="cs-confirm-btns">
                <button
                  type="button"
                  class="booth-btn booth-btn-sm booth-btn-secondary"
                  @click="confirmDisconnect = false"
                >
                  取消
                </button>
                <button
                  type="button"
                  class="booth-btn booth-btn-sm booth-btn-danger"
                  @click="handleConfirmDisconnect"
                >
                  确认断开
                </button>
              </div>
            </div>
          </section>

          <!-- 危险区：重置云端数据库 -->
          <section class="cs-danger-zone">
            <div class="cs-danger-zone-head">
              <div class="cs-danger-zone-info">
                <span class="cs-danger-zone-title">危险操作</span>
                <span class="cs-danger-zone-sub">清空云端所有分片与历史版本，不影响本机数据</span>
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-sm cs-danger-outline-btn cs-shrink-0"
                @click="toggleResetPanel"
              >
                <span class="cs-btn-icon" v-html="withSize(icons.trash, 13)"></span>
                <span>{{ showResetPanel ? '收起' : '清空并重置云端数据库' }}</span>
              </button>
            </div>

            <div v-if="showResetPanel" class="cs-reset-panel">
              <p class="cs-reset-warn">
                将彻底清空云端全部配置与历史版本，并通知其他在线设备（不会删除你本机的数据）。此操作不可撤销。
              </p>
              <div class="form-group cs-mb-0">
                <label for="cs-reset-confirm-pwd">再次输入访问密码确认 <span class="required">*</span></label>
                <input
                  id="cs-reset-confirm-pwd"
                  v-model="resetConfirmPassword"
                  type="password"
                  placeholder="请输入当前空间的访问密码"
                  autocomplete="off"
                  @keyup.enter="handleConfirmResetDatabase"
                />
              </div>
              <div v-if="resetError" class="cs-field-error">{{ resetError }}</div>
              <div class="cs-confirm-btns">
                <button
                  type="button"
                  class="booth-btn booth-btn-sm booth-btn-secondary"
                  :disabled="resettingDb"
                  @click="toggleResetPanel"
                >
                  取消
                </button>
                <button
                  type="button"
                  class="booth-btn booth-btn-sm booth-btn-danger"
                  :disabled="resettingDb || !resetConfirmPassword"
                  @click="handleConfirmResetDatabase"
                >
                  <span v-if="resettingDb" class="cs-spinner"></span>
                  <span>{{ resettingDb ? '正在清空...' : '确认清空云端' }}</span>
                </button>
              </div>
            </div>
          </section>
        </div>

        <!-- ===== Tab 2: 历史版本 ===== -->
        <div v-else class="cs-section-stack">
          <div class="cs-history-toolbar">
            <div class="cs-input-grow">
              <select v-model="selectedHistoryKey" aria-label="选择数据分片">
                <option
                  v-for="opt in historyKeyOptions"
                  :key="opt.value"
                  :value="opt.value"
                >
                  {{ opt.label }}
                </option>
              </select>
            </div>
            <button
              type="button"
              class="booth-btn booth-btn-md booth-btn-icon booth-btn-secondary cs-shrink-0"
              title="刷新历史记录"
              :disabled="revisionsLoading"
              @click="loadRevisions"
            >
              <span
                class="cs-btn-icon"
                :class="{ spinning: revisionsLoading }"
                v-html="withSize(icons.refresh, 14)"
              ></span>
            </button>
          </div>

          <div v-if="revisionsLoading" class="cs-empty-card">
            <span class="cs-spinner cs-spinner-dark"></span>
            <span>正在加载历史版本...</span>
          </div>

          <div v-else-if="revisionsError" class="cs-alert cs-alert-danger cs-alert-actionable">
            <div class="cs-alert-body">
              <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
              <span>{{ revisionsError }}</span>
            </div>
            <button
              type="button"
              class="booth-btn booth-btn-sm booth-btn-secondary cs-shrink-0"
              @click="loadRevisions"
            >
              重试
            </button>
          </div>

          <div v-else-if="revisions.length === 0" class="cs-empty-card">
            <span class="cs-empty-title">该分片暂无历史版本</span>
            <span class="cs-empty-sub">每次云端更新前都会自动保留历史快照，方便随时回滚。</span>
          </div>

          <div v-else class="cs-rev-list">
            <div
              v-for="rev in revisions"
              :key="rev.id"
              class="cs-rev-card"
            >
              <div class="cs-rev-top">
                <div class="cs-rev-meta">
                  <span class="cs-ver-badge">v{{ rev.version }}</span>
                  <span class="cs-rev-author">{{ rev.updatedByName }}</span>
                  <span v-if="rev.updatedByIp && rev.updatedByName !== rev.updatedByIp" class="cs-ip-chip">
                    {{ rev.updatedByIp }}
                  </span>
                  <span class="cs-rev-dot">·</span>
                  <span class="cs-rev-time">{{ formatRelativeTime(rev.updatedAt) }}</span>
                  <span class="cs-rev-size">{{ formatBytes(rev.size) }}</span>
                </div>
                <div class="cs-rev-actions">
                  <button
                    type="button"
                    class="booth-btn booth-btn-sm booth-btn-ghost"
                    :class="{ 'cs-btn-active': expandedRevId === rev.id }"
                    @click="toggleRevisionSummary(rev)"
                  >
                    {{ expandedRevId === rev.id ? '收起' : '摘要' }}
                  </button>
                  <button
                    type="button"
                    class="booth-btn booth-btn-sm booth-btn-secondary"
                    @click="confirmRestoreRevId = confirmRestoreRevId === rev.id ? null : rev.id; expandedRevId = null"
                  >
                    恢复
                  </button>
                </div>
              </div>

              <!-- 摘要展开卡片 -->
              <div v-if="expandedRevId === rev.id" class="cs-rev-summary">
                <div v-if="loadingRevDetailId === rev.id" class="cs-rev-summary-loading">
                  <span class="cs-spinner cs-spinner-dark"></span>
                  <span>正在读取版本内容...</span>
                </div>
                <div v-else-if="revisionDetailError" class="cs-field-error">
                  {{ revisionDetailError }}
                </div>
                <template v-else-if="getRevisionSummary(selectedHistoryKey, rev.id)">
                  <div class="cs-summary-headline">
                    {{ getRevisionSummary(selectedHistoryKey, rev.id)!.headline }}
                  </div>
                  <div class="cs-summary-metrics">
                    <div
                      v-for="metric in getRevisionSummary(selectedHistoryKey, rev.id)!.metrics"
                      :key="metric.label"
                      class="cs-summary-chip"
                    >
                      <span class="cs-summary-chip-label">{{ metric.label }}</span>
                      <strong>{{ metric.value }}</strong>
                    </div>
                  </div>
                  <div
                    v-if="getRevisionSummary(selectedHistoryKey, rev.id)!.samples.length > 0"
                    class="cs-summary-samples"
                  >
                    包含：{{ getRevisionSummary(selectedHistoryKey, rev.id)!.samples.join('、') }}
                  </div>
                </template>
              </div>

              <!-- 恢复确认 -->
              <div v-if="confirmRestoreRevId === rev.id" class="cs-inline-confirm cs-inline-confirm-compact">
                <span class="cs-confirm-text">
                  恢复到 <strong>v{{ rev.version }}</strong> 后将生成新版本，不会丢失当前记录。
                </span>
                <div class="cs-confirm-btns">
                  <button
                    type="button"
                    class="booth-btn booth-btn-sm booth-btn-secondary"
                    :disabled="restoringRevId === rev.id"
                    @click="confirmRestoreRevId = null"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="booth-btn booth-btn-sm booth-btn-primary"
                    :disabled="restoringRevId === rev.id"
                    @click="handleRestoreRevision(rev)"
                  >
                    {{ restoringRevId === rev.id ? '恢复中...' : '确认恢复' }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- Stage B 底部操作栏固定在 Modal footer -->
    <template v-if="activeStage === 'strategy'" #footer>
      <button
        type="button"
        class="booth-btn booth-btn-md booth-btn-secondary"
        :disabled="connecting"
        @click="handleBackToForm"
      >
        返回
      </button>
      <button
        type="button"
        class="booth-btn booth-btn-md booth-btn-primary"
        :disabled="connecting"
        @click="handleConfirmConnect"
      >
        <span v-if="connecting" class="cs-spinner"></span>
        <span>{{ connecting ? '正在同步...' : '确认并开始同步' }}</span>
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.cs-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.cs-section-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

/* ====== Stage A Hero Note ====== */
.cs-hero-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  background: linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%);
  border: 1px solid #dbeafe;
  color: #1e40af;
  font-size: 12px;
  line-height: 1.5;
}

.cs-hero-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--be-color-primary);
  margin-top: 1px;
  flex-shrink: 0;
}

/* ====== Form Helpers ====== */
.cs-mono-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
}

.cs-input-row {
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}

.cs-input-grow {
  flex: 1;
  min-width: 0;
}

.cs-shrink-0 {
  flex-shrink: 0;
}

.cs-mb-0 {
  margin-bottom: 0 !important;
}

.cs-full-btn {
  width: 100%;
  gap: 6px;
}

.cs-password-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.cs-password-input {
  padding-right: 34px !important;
}

.cs-eye-btn {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--be-radius-sm);
  background: transparent;
  color: var(--be-color-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background var(--be-transition-fast), color var(--be-transition-fast);
}

.cs-eye-btn:hover {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text);
}

.cs-health-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.cs-field-error {
  margin-top: 5px;
  font-size: 11.5px;
  color: var(--be-color-danger);
  line-height: 1.4;
}

/* ====== Pills & Badges ====== */
.cs-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: var(--be-radius-full);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}

.cs-pill-primary {
  background: #eff6ff;
  color: #2563eb;
  border: 1px solid #bfdbfe;
}

.cs-pill-success {
  background: #ecfdf5;
  color: #059669;
  border: 1px solid #a7f3d0;
}

.cs-pill-amber {
  background: #fffbeb;
  color: #b45309;
  border: 1px solid #fde68a;
}

.cs-ip-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--be-radius-sm);
  background: var(--be-color-bg-tertiary);
  border: 1px solid var(--be-color-border);
  color: var(--be-color-text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  line-height: 1.35;
  white-space: nowrap;
}

.cs-inline-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.cs-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-right: 4px;
  flex-shrink: 0;
}

.cs-btn-icon:last-child {
  margin-right: 0;
}

.cs-btn-icon.spinning {
  animation: cs-spin 0.9s linear infinite;
}

/* ====== Alerts ====== */
.cs-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: var(--be-radius-md);
  font-size: 12px;
  line-height: 1.45;
}

.cs-alert-danger {
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
}

.cs-alert-actionable {
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.cs-alert-body {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  min-width: 0;
  word-break: break-word;
}

.cs-alert-icon {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  margin-top: 1px;
}

/* ====== Deploy Guide Details ====== */
.cs-deploy-guide {
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius-md);
  background: var(--be-color-bg-secondary);
  overflow: hidden;
}

.cs-deploy-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  font-size: 12px;
  font-weight: 500;
  color: var(--be-color-text-secondary);
  cursor: pointer;
  user-select: none;
  list-style: none;
  transition: color var(--be-transition-fast), background var(--be-transition-fast);
}

.cs-deploy-summary::-webkit-details-marker {
  display: none;
}

.cs-deploy-summary:hover {
  color: var(--be-color-text);
  background: var(--be-color-bg-tertiary);
}

.cs-deploy-steps {
  margin: 0;
  padding: 2px 14px 12px 28px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--be-color-text-secondary);
}

.cs-deploy-steps code {
  padding: 1px 5px;
  border-radius: 4px;
  background: #eef2f6;
  color: #1e293b;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  word-break: break-all;
}

/* ====== Stage B: Strategy Confirmation ====== */
.cs-stage-intro {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.cs-identity-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border);
  color: var(--be-color-text);
  font-size: 12px;
  font-weight: 500;
}

.cs-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.cs-compare-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.cs-compare-card {
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg-secondary);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.cs-compare-card-cloud {
  background: linear-gradient(180deg, #f8fbff 0%, #f8fafc 100%);
  border-color: #dbeafe;
}

.cs-compare-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--be-color-text);
  margin-bottom: 2px;
}

.cs-stat-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
}

.cs-stat-line strong {
  color: var(--be-color-text);
  font-weight: 600;
}

.cs-stat-line-divider {
  margin-top: 3px;
  padding-top: 5px;
  border-top: 1px dashed var(--be-color-border);
}

.cs-compare-empty {
  font-size: 11.5px;
  color: var(--be-color-text-muted);
  padding: 6px 0;
}

.cs-strategy-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-strategy-card {
  width: 100%;
  text-align: left;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
  cursor: pointer;
  transition: border-color var(--be-transition-fast), background var(--be-transition-fast), box-shadow var(--be-transition-fast);
}

.cs-strategy-card:hover {
  border-color: #93c5fd;
  background: #f8fbff;
}

.cs-strategy-card.selected {
  border-color: var(--be-color-primary);
  background: #eff6ff;
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.12);
}

.cs-radio-mark {
  width: 18px;
  height: 18px;
  margin-top: 1px;
  border-radius: 50%;
  border: 1.5px solid var(--be-color-gray-300);
  background: #ffffff;
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: all var(--be-transition-fast);
}

.cs-radio-mark.checked {
  border-color: var(--be-color-primary);
  background: var(--be-color-primary);
}

.cs-strategy-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.cs-strategy-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-strategy-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-strategy-desc {
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
  line-height: 1.45;
}

/* ====== Stage C: Header Strip ====== */
.cs-header-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border);
}

.cs-header-main {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.cs-server-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cs-server-icon {
  display: inline-flex;
  color: var(--be-color-text-secondary);
  flex-shrink: 0;
}

.cs-server-host {
  color: var(--be-color-gray-800);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-status-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.cs-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--be-radius-full);
  font-size: 11px;
  font-weight: 600;
}

.cs-status-pill.tone-success {
  background: #ecfdf5;
  color: #047857;
}

.cs-status-pill.tone-info {
  background: #eff6ff;
  color: #1d4ed8;
}

.cs-status-pill.tone-primary {
  background: #eff6ff;
  color: #2563eb;
}

.cs-status-pill.tone-danger {
  background: #fef2f2;
  color: #b91c1c;
}

.cs-status-pill.tone-muted {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-secondary);
}

.cs-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.cs-status-pill.pulse .cs-status-dot {
  animation: cs-pulse 1.2s ease-in-out infinite;
}

.cs-last-sync {
  font-size: 11px;
  color: var(--be-color-text-secondary);
}

.cs-sync-now-btn {
  gap: 4px;
}

/* ====== Dashboard 2 Tabs ====== */
.cs-dash-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  background: var(--be-color-bg-tertiary);
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
}

.cs-dash-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 10px;
  border: none;
  border-radius: var(--be-radius);
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--be-transition-normal);
}

.cs-dash-tab:hover:not(.active) {
  color: var(--be-color-text);
}

.cs-dash-tab.active {
  background: var(--be-color-bg);
  color: var(--be-color-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.cs-tab-svg {
  display: inline-flex;
  align-items: center;
}

/* ====== Cards & Lists ====== */
.cs-card {
  padding: 11px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.cs-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-card-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-card-meta {
  font-size: 11px;
  color: var(--be-color-text-muted);
}

/* ====== My Identity Card ====== */
.cs-me-row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.cs-me-info {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-nickname-edit-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-avatar-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
  box-shadow: 0 0 0 2px rgba(15, 23, 42, 0.06);
}

/* ====== Presence List ====== */
.cs-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-peer-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 9px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
}

.cs-peer-row .cs-avatar-dot {
  margin-top: 5px;
}

.cs-peer-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-peer-name-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-peer-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--be-color-gray-800);
  word-break: break-word;
}

.cs-transport-tag {
  margin-left: auto;
  font-size: 10px;
  font-weight: 500;
  color: var(--be-color-text-muted);
  padding: 1px 5px;
  border-radius: 4px;
  background: #ffffff;
  border: 1px solid var(--be-color-border);
}

.cs-peer-activity-row {
  display: flex;
  align-items: center;
}

.cs-activity-pill {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 7px;
  border-radius: var(--be-radius-sm);
  background: #ffffff;
  border: 1px solid var(--be-color-border);
  color: var(--be-color-text-secondary);
  font-size: 11px;
}

.cs-activity-pill.warn {
  background: #fffbeb;
  border-color: #fde68a;
  color: #b45309;
  font-weight: 600;
}

.cs-empty-inline {
  padding: 8px 4px;
  text-align: center;
  font-size: 11.5px;
  color: var(--be-color-text-muted);
}

/* ====== Cloud Slices ====== */
.cs-slice-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.cs-slice-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 9px;
  border-radius: var(--be-radius);
  border: 1px solid var(--be-color-border-light);
  background: var(--be-color-bg-secondary);
  text-align: left;
  cursor: pointer;
  transition: background var(--be-transition-fast), border-color var(--be-transition-fast);
}

.cs-slice-row:hover {
  background: #eff6ff;
  border-color: #bfdbfe;
}

.cs-slice-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-slice-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-slice-sub {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-slice-right {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.cs-ver-badge {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 6px;
  border-radius: var(--be-radius-sm);
  background: #eff6ff;
  color: #2563eb;
  font-size: 10.5px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.cs-ver-badge.empty {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-muted);
}

.cs-row-arrow {
  display: inline-flex;
  color: var(--be-color-text-muted);
}

/* ====== Settings & Disconnect ====== */
.cs-setting-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cs-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.cs-setting-row + .cs-setting-row {
  padding-top: 10px;
  border-top: 1px solid var(--be-color-border-light);
}

.cs-setting-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-setting-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-setting-desc {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  line-height: 1.4;
}

.cs-card-footer-row {
  padding-top: 9px;
  border-top: 1px solid var(--be-color-border-light);
}

.cs-danger-outline-btn {
  background: #ffffff;
  color: #dc2626;
  border: 1px solid #fecaca;
}

.cs-danger-outline-btn:hover:not(:disabled) {
  background: #fef2f2;
  border-color: #f87171;
  color: #b91c1c;
}

.cs-inline-confirm {
  padding: 9px 10px;
  border-radius: var(--be-radius);
  background: #fff7ed;
  border: 1px solid #fed7aa;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-inline-confirm-compact {
  margin-top: 6px;
}

.cs-confirm-text {
  margin: 0;
  font-size: 11.5px;
  color: #9a3412;
  line-height: 1.45;
}

.cs-confirm-btns {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

/* ====== Danger Zone (Reset DB) ====== */
.cs-danger-zone {
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid #fecaca;
  background: #fffafa;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cs-danger-zone-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.cs-danger-zone-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-danger-zone-title {
  font-size: 12px;
  font-weight: 600;
  color: #b91c1c;
}

.cs-danger-zone-sub {
  font-size: 11px;
  color: #991b1b;
  opacity: 0.8;
}

.cs-reset-panel {
  padding-top: 9px;
  border-top: 1px dashed #fca5a5;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-reset-warn {
  margin: 0;
  font-size: 11.5px;
  color: #991b1b;
  line-height: 1.5;
}

/* ====== Tab 2: History ====== */
.cs-history-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-empty-card {
  padding: 22px 14px;
  border-radius: var(--be-radius-md);
  border: 1px dashed var(--be-color-border);
  background: var(--be-color-bg-secondary);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
  color: var(--be-color-text-secondary);
  font-size: 12px;
}

.cs-empty-title {
  font-weight: 600;
  color: var(--be-color-text);
}

.cs-empty-sub {
  font-size: 11px;
  color: var(--be-color-text-muted);
}

.cs-rev-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-rev-card {
  padding: 9px 11px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-rev-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-rev-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
}

.cs-rev-author {
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-rev-dot {
  color: var(--be-color-text-muted);
}

.cs-rev-time {
  color: var(--be-color-text-secondary);
}

.cs-rev-size {
  font-size: 10.5px;
  color: var(--be-color-text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.cs-rev-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.cs-btn-active {
  background: #eff6ff;
  color: var(--be-color-primary);
  border-color: #bfdbfe;
}

.cs-rev-summary {
  margin-top: 2px;
  padding: 9px 10px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-rev-summary-loading {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
}

.cs-summary-headline {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-gray-800);
}

.cs-summary-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-summary-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--be-radius-sm);
  background: #ffffff;
  border: 1px solid var(--be-color-border);
  font-size: 11px;
}

.cs-summary-chip-label {
  color: var(--be-color-text-secondary);
}

.cs-summary-chip strong {
  color: var(--be-color-gray-800);
  font-weight: 600;
}

.cs-summary-samples {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  line-height: 1.45;
  word-break: break-word;
}

/* ====== Spinners & Keyframes ====== */
.cs-spinner {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
  animation: cs-spin 0.7s linear infinite;
  display: inline-block;
  flex-shrink: 0;
}

.cs-spinner-dark {
  border-color: rgba(59, 130, 246, 0.22);
  border-top-color: var(--be-color-primary);
}

@keyframes cs-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes cs-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.75);
  }
}
</style>
