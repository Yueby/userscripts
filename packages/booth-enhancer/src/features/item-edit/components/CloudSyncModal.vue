<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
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
  decodeInviteCode,
  isItemRecordKey,
  type ConnectRoomParams,
  type HealthInfo,
  type InitialSyncStrategy,
  type InviteMemberResult,
  type RecordMeta,
  type RevisionDetail,
  type RevisionMeta,
  type RoomInspectResult,
  type SyncMember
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

// ====== 本地统计（打开弹窗时刷新） ======
const localStats = ref(storage.getLocalDataStats());

function refreshLocalStats(): void {
  localStats.value = storage.getLocalDataStats();
}

// ====== 剪贴板复制 + 按钮反馈 ======
const copiedKey = ref<string | null>(null);
let copiedResetTimer: ReturnType<typeof setTimeout> | null = null;

async function copyText(text: string, feedbackKey: string, successMessage: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error('Clipboard API unavailable');
    }
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }

  copiedKey.value = feedbackKey;
  if (copiedResetTimer !== null) clearTimeout(copiedResetTimer);
  copiedResetTimer = setTimeout(() => {
    if (copiedKey.value === feedbackKey) copiedKey.value = null;
  }, 2000);
  toast.success(successMessage);
}

onUnmounted(() => {
  if (copiedResetTimer !== null) clearTimeout(copiedResetTimer);
});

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

// ====== Stage A: 未连接引导 ======
const onboardingMode = ref<'join' | 'create'>('join');

// Mode 1: 加入协作房间
const inviteCodeInput = ref('');
const showManualEntry = ref(false);
const manualForm = reactive({
  serverUrl: '',
  roomId: '',
  token: ''
});
const inspecting = ref(false);
const joinError = ref<string | null>(null);

const parsedInvite = computed(() => {
  const raw = inviteCodeInput.value.trim();
  if (!raw) return null;
  return decodeInviteCode(raw);
});

const hasInvalidInviteInput = computed(() => {
  return inviteCodeInput.value.trim().length > 0 && !parsedInvite.value;
});

const canInspect = computed(() => {
  if (inspecting.value) return false;
  if (parsedInvite.value) return true;
  if (showManualEntry.value) {
    return Boolean(
      manualForm.serverUrl.trim()
      && manualForm.roomId.trim()
      && manualForm.token.trim()
    );
  }
  return false;
});

// Mode 2: 创建新房间
const createForm = reactive({
  serverUrl: '',
  roomName: '',
  ownerName: '',
  adminSecret: '',
  pushLocal: true
});
const healthChecking = ref(false);
const healthInfo = ref<HealthInfo | null>(null);
const healthError = ref<string | null>(null);
const creating = ref(false);
const createError = ref<string | null>(null);

// 一次性创建成功卡片
const createdInviteCode = ref<string | null>(null);
const createdRoomName = ref('');

watch(() => createForm.serverUrl, () => {
  healthInfo.value = null;
  healthError.value = null;
});

const canCreateRoom = computed(() => {
  if (creating.value) return false;
  if (!createForm.serverUrl.trim() || !createForm.roomName.trim() || !createForm.ownerName.trim()) {
    return false;
  }
  if (healthInfo.value?.adminSecretRequired && !createForm.adminSecret.trim()) {
    return false;
  }
  return true;
});

async function handleCheckHealth(): Promise<void> {
  const url = createForm.serverUrl.trim();
  if (!url) {
    healthError.value = '请先填写 Worker 服务器地址';
    return;
  }
  healthChecking.value = true;
  healthError.value = null;
  healthInfo.value = null;
  try {
    healthInfo.value = await cloudSync.checkHealth(url);
  } catch (error) {
    healthError.value = getFriendlyError(error, '无法连接到服务器，请检查地址');
  } finally {
    healthChecking.value = false;
  }
}

async function handleCreateRoom(): Promise<void> {
  if (!canCreateRoom.value) return;
  creating.value = true;
  createError.value = null;
  try {
    const roomName = createForm.roomName.trim();
    const { inviteCode } = await cloudSync.createRoomAndConnect({
      serverUrl: createForm.serverUrl.trim(),
      roomName,
      ownerName: createForm.ownerName.trim(),
      adminSecret: createForm.adminSecret.trim() || undefined,
      pushLocal: createForm.pushLocal,
      autoSync: true
    });
    createdRoomName.value = roomName;
    createdInviteCode.value = inviteCode;
    createForm.adminSecret = '';
    toast.success('房间创建成功，已开启云端同步');
  } catch (error) {
    createError.value = getFriendlyError(error, '创建房间失败，请检查服务器地址和密钥');
  } finally {
    creating.value = false;
  }
}

function finishCreateOnboarding(targetTab: 'status' | 'members'): void {
  createdInviteCode.value = null;
  dashboardTab.value = targetTab;
}

// ====== Stage B: 首次同步策略确认 ======
const pendingInspect = ref<RoomInspectResult | null>(null);
const pendingConnectParams = ref<ConnectRoomParams | null>(null);
const selectedStrategy = ref<InitialSyncStrategy>('merge');
const connecting = ref(false);
const strategyError = ref<string | null>(null);

const recommendedStrategy = computed<InitialSyncStrategy>(() => {
  const inspect = pendingInspect.value;
  if (!inspect) return 'merge';
  const hasLocal = inspect.localStats.hasData;
  const hasRemote = inspect.remoteStats.totalRecords > 0;
  if (!hasLocal && hasRemote) return 'pull';
  if (hasLocal && !hasRemote) return 'push';
  return 'merge';
});

const strategyOptions = computed(() => [
  {
    id: 'merge' as InitialSyncStrategy,
    title: '智能合并',
    desc: '按节点与商品 ID 合并两边数据，双方改动都保留（执行前自动留本地备份）。'
  },
  {
    id: 'pull' as InitialSyncStrategy,
    title: '以云端为准（拉取覆盖）',
    desc: '拉取云端完整数据覆盖本机，适合新设备或协作者首次加入（覆盖前自动留本地备份）。'
  },
  {
    id: 'push' as InitialSyncStrategy,
    title: '用本机覆盖云端',
    desc: '将本机数据推送到云端；云端已有同名记录将被本机版本替换。'
  }
]);

const remoteSharedLabels = computed(() => {
  const stats = pendingInspect.value?.remoteStats;
  if (!stats) return [];
  const list: string[] = [];
  if (stats.hasTagTree) list.push('标签库');
  if (stats.hasItemTree) list.push('商品库');
  if (stats.hasTemplates) list.push('全局模板');
  return list;
});

async function handleInspectRoom(): Promise<void> {
  if (!canInspect.value) return;
  inspecting.value = true;
  joinError.value = null;
  try {
    const params: ConnectRoomParams = parsedInvite.value
      ? {
          serverUrl: parsedInvite.value.serverUrl,
          roomId: parsedInvite.value.roomId,
          token: parsedInvite.value.token,
          autoSync: true
        }
      : {
          serverUrl: manualForm.serverUrl.trim(),
          roomId: manualForm.roomId.trim(),
          token: manualForm.token.trim(),
          autoSync: true
        };
    const result = await cloudSync.inspectRoom(params);
    pendingConnectParams.value = params;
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
    joinError.value = getFriendlyError(error, '连接检查失败，请核对邀请码或服务器信息');
  } finally {
    inspecting.value = false;
  }
}

function handleBackToOnboarding(): void {
  pendingInspect.value = null;
  pendingConnectParams.value = null;
  strategyError.value = null;
}

async function handleConfirmConnect(): Promise<void> {
  if (!pendingConnectParams.value || connecting.value) return;
  connecting.value = true;
  strategyError.value = null;
  try {
    await cloudSync.connectWithStrategy(pendingConnectParams.value, selectedStrategy.value);
    pendingInspect.value = null;
    pendingConnectParams.value = null;
    inviteCodeInput.value = '';
    manualForm.token = '';
    dashboardTab.value = 'status';
    toast.success('已连接云端协作房间');
  } catch (error) {
    strategyError.value = getFriendlyError(error, '同步连接失败，请重试');
  } finally {
    connecting.value = false;
  }
}

// ====== Stage C: 已连接控制台 ======
const dashboardTab = ref<'status' | 'members' | 'history'>('status');

const isOwner = computed(() => (state.me?.role ?? state.config?.role) === 'owner');
const myMemberId = computed(() => state.me?.memberId ?? state.config?.memberId ?? '');
const roomDisplayName = computed(() => state.config?.roomName || '未命名房间');

// 顶部状态徽章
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

// 房间改名（仅房主）
const editingRoomName = ref(false);
const roomNameDraft = ref('');
const renamingRoom = ref(false);

function startEditRoomName(): void {
  if (!isOwner.value) return;
  roomNameDraft.value = roomDisplayName.value;
  editingRoomName.value = true;
}

function cancelEditRoomName(): void {
  editingRoomName.value = false;
}

async function saveRoomName(): Promise<void> {
  const nextName = roomNameDraft.value.trim();
  if (!nextName) {
    toast.warning('房间名称不能为空');
    return;
  }
  if (nextName === roomDisplayName.value) {
    editingRoomName.value = false;
    return;
  }
  renamingRoom.value = true;
  try {
    await cloudSync.renameRoom(nextName);
    editingRoomName.value = false;
    toast.success('房间名称已更新');
  } catch (error) {
    toast.error(getFriendlyError(error, '修改房间名称失败'));
  } finally {
    renamingRoom.value = false;
  }
}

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

// 自动同步开关
function handleAutoSyncToggle(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked;
  cloudSync.setAutoSync(checked);
  toast.info(checked ? '已开启自动同步' : '已暂停自动同步，可随时手动点击立即同步');
}

// 复制房主备份连接码
const ownerInviteCode = computed(() => cloudSync.getCurrentOwnerInviteCode());

function handleCopyOwnerCode(): void {
  const code = cloudSync.getCurrentOwnerInviteCode();
  if (!code) {
    toast.warning('当前连接无法生成房主连接码');
    return;
  }
  void copyText(code, 'owner-code', '已复制房主连接码，可用于在其他电脑登录此房间');
}

// 退出协作房间（二次确认）
const confirmDisconnect = ref(false);

function handleConfirmDisconnect(): void {
  confirmDisconnect.value = false;
  editingRoomName.value = false;
  generatedInvite.value = null;
  confirmRevokeId.value = null;
  cloudSync.disconnect();
  refreshLocalStats();
  toast.info('已退出协作房间，本机数据已完整保留');
}

// 在线协作者列表（自己排最前，同商品协作者紧随其后）
const sortedPresence = computed(() => {
  const list = [...state.presence];
  return list.sort((a, b) => {
    const aMe = a.memberId === myMemberId.value ? 1 : 0;
    const bMe = b.memberId === myMemberId.value ? 1 : 0;
    if (aMe !== bMe) return bMe - aMe;
    const aSame = props.currentItemId && a.activeItemId === props.currentItemId ? 1 : 0;
    const bSame = props.currentItemId && b.activeItemId === props.currentItemId ? 1 : 0;
    if (aSame !== bSame) return bSame - aSame;
    return b.lastActiveAt - a.lastActiveAt;
  });
});

// 云端数据分片映射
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

// ====== Tab 2: 成员与邀请 ======
const inviteName = ref('');
const inviting = ref(false);
const inviteError = ref<string | null>(null);
const generatedInvite = ref<InviteMemberResult | null>(null);
const confirmRevokeId = ref<string | null>(null);
const revokingId = ref<string | null>(null);

const onlineMemberIdSet = computed(() => new Set(state.presence.map(peer => peer.memberId)));

const activeMemberCount = computed(() => state.members.filter(m => !m.revoked).length);

const sortedMembers = computed<SyncMember[]>(() => {
  return [...state.members].sort((a, b) => {
    if (a.revoked !== b.revoked) return a.revoked ? 1 : -1;
    if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
    const aOnline = onlineMemberIdSet.value.has(a.memberId) ? 1 : 0;
    const bOnline = onlineMemberIdSet.value.has(b.memberId) ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    return b.lastSeen - a.lastSeen;
  });
});

async function handleInviteMember(): Promise<void> {
  const name = inviteName.value.trim();
  if (!name || inviting.value) return;
  inviting.value = true;
  inviteError.value = null;
  try {
    const result = await cloudSync.inviteMember(name);
    generatedInvite.value = result;
    inviteName.value = '';
    toast.success(`已为「${result.member.name}」生成邀请码`);
  } catch (error) {
    inviteError.value = getFriendlyError(error, '生成邀请码失败，请稍后重试');
  } finally {
    inviting.value = false;
  }
}

async function handleRevokeMember(member: SyncMember): Promise<void> {
  if (revokingId.value) return;
  revokingId.value = member.memberId;
  try {
    await cloudSync.revokeMember(member.memberId);
    confirmRevokeId.value = null;
    toast.success(`已撤销「${member.name}」的访问权限`);
  } catch (error) {
    toast.error(getFriendlyError(error, '撤销权限失败'));
  } finally {
    revokingId.value = null;
  }
}

// ====== Tab 3: 历史与回滚 ======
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

// ====== 弹窗标题与生命周期监听 ======
const activeStage = computed<'created' | 'strategy' | 'onboarding' | 'dashboard'>(() => {
  if (createdInviteCode.value) return 'created';
  if (pendingInspect.value) return 'strategy';
  if (!state.configured) return 'onboarding';
  return 'dashboard';
});

const modalTitle = computed(() => {
  switch (activeStage.value) {
    case 'created':
      return '房间创建成功';
    case 'strategy':
      return '确认首次同步方式';
    default:
      return '云端协作同步';
  }
});

watch(
  () => props.show,
  (visible) => {
    if (visible) {
      startTick();
      refreshLocalStats();
      confirmDisconnect.value = false;
      confirmRevokeId.value = null;
      confirmRestoreRevId.value = null;
      if (state.configured && dashboardTab.value === 'history') {
        void loadRevisions();
      }
    } else {
      stopTick();
      createdInviteCode.value = null;
      editingRoomName.value = false;
      confirmDisconnect.value = false;
      confirmRevokeId.value = null;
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

const isBusy = computed(() => inspecting.value || creating.value || connecting.value);

const isTokenRevokedError = computed(() => {
  const err = state.error || '';
  return err.includes('令牌') || err.includes('撤销');
});

watch(parsedInvite, (val) => {
  if (val) {
    showManualEntry.value = false;
    joinError.value = null;
  }
});

function handleReconnectWithNewInvite(): void {
  cloudSync.disconnect();
  refreshLocalStats();
  onboardingMode.value = 'join';
  toast.info('已断开旧连接，请粘贴新的邀请码');
}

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
      <!-- ==================== 创建成功一次性卡片 ==================== -->
      <template v-if="activeStage === 'created'">
        <div class="cs-success-hero">
          <div class="cs-success-badge" v-html="withSize(icons.check, 22, 2.5)"></div>
          <div class="cs-success-title">「{{ createdRoomName }}」已就绪</div>
          <p class="cs-success-desc">
            已自动连接并开启云端同步。下方是你专属的<strong>房主备份连接码</strong>，可用于在你的其他电脑上直接登录此房间。
          </p>
        </div>

        <div class="cs-invite-box cs-invite-box-emerald">
          <div class="cs-invite-box-head">
            <span class="cs-inline-icon" v-html="withSize(icons.key, 14)"></span>
            <span>房主备份连接码</span>
          </div>
          <div class="cs-code-preview">{{ createdInviteCode }}</div>
          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-success cs-full-btn"
            @click="copyText(createdInviteCode!, 'created-owner-code', '已复制房主连接码')"
          >
            <span
              class="cs-btn-icon"
              v-html="withSize(copiedKey === 'created-owner-code' ? icons.check : icons.copy, 14)"
            ></span>
            <span>{{ copiedKey === 'created-owner-code' ? '已复制到剪贴板' : '复制房主连接码' }}</span>
          </button>
          <p class="cs-tip-text">
            此连接码包含房主管理权限，请勿发给协作者；邀请他人请使用下方「去邀请协作者」生成独立邀请码。
          </p>
        </div>

        <div class="cs-action-pair">
          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-primary cs-flex-1"
            @click="finishCreateOnboarding('members')"
          >
            <span class="cs-btn-icon" v-html="withSize(icons.users, 14)"></span>
            <span>去邀请协作者</span>
          </button>
          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-secondary cs-flex-1"
            @click="finishCreateOnboarding('status')"
          >
            <span>进入同步面板</span>
          </button>
        </div>
      </template>

      <!-- ==================== Stage B: 首次同步策略确认 ==================== -->
      <template v-else-if="activeStage === 'strategy' && pendingInspect">
        <div class="cs-stage-intro">
          已识别房间 <strong>{{ pendingInspect.summary.room.roomName }}</strong>
          <span class="cs-identity-chip">
            <span class="cs-dot" :style="{ backgroundColor: pendingInspect.summary.me.color }"></span>
            {{ pendingInspect.summary.me.name }}
            （{{ pendingInspect.summary.me.role === 'owner' ? '房主' : '协作者' }}）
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
                <span>商品配置</span>
                <strong>{{ pendingInspect.localStats.itemConfigCount }}</strong>
              </div>
            </template>
            <div v-else class="cs-compare-empty">本机暂无数据</div>
          </div>

          <div class="cs-compare-card cs-compare-card-cloud">
            <div class="cs-compare-title">云端房间</div>
            <template v-if="pendingInspect.remoteStats.totalRecords > 0">
              <div class="cs-stat-line">
                <span>共享数据</span>
                <strong>{{ remoteSharedLabels.length ? remoteSharedLabels.join(' · ') : '暂无' }}</strong>
              </div>
              <div class="cs-stat-line">
                <span>商品配置</span>
                <strong>{{ pendingInspect.remoteStats.itemConfigCount }} 个</strong>
              </div>
              <div class="cs-stat-line">
                <span>当前在线</span>
                <strong>{{ pendingInspect.summary.presence.length }} 人</strong>
              </div>
            </template>
            <div v-else class="cs-compare-empty">云端房间为空</div>
          </div>
        </div>

        <!-- 3张可选策略卡片 -->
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

      <!-- ==================== Stage A: 未连接引导 ==================== -->
      <template v-else-if="activeStage === 'onboarding'">
        <!-- 顶部模式切换 -->
        <div class="cs-segmented" role="tablist">
          <button
            type="button"
            role="tab"
            class="cs-seg-btn"
            :class="{ active: onboardingMode === 'join' }"
            :aria-selected="onboardingMode === 'join'"
            @click="onboardingMode = 'join'; joinError = null"
          >
            加入协作房间
          </button>
          <button
            type="button"
            role="tab"
            class="cs-seg-btn"
            :class="{ active: onboardingMode === 'create' }"
            :aria-selected="onboardingMode === 'create'"
            @click="onboardingMode = 'create'; createError = null"
          >
            创建新房间
          </button>
        </div>

        <!-- Mode 1: 加入协作房间 -->
        <div v-if="onboardingMode === 'join'" class="cs-section-stack">
          <div class="form-group">
            <div class="cs-label-row">
              <label for="cs-invite-code">协作邀请码</label>
              <button
                v-if="inviteCodeInput.trim()"
                type="button"
                class="cs-link-btn"
                @click="inviteCodeInput = ''; joinError = null"
              >
                清空
              </button>
            </div>
            <textarea
              id="cs-invite-code"
              v-model="inviteCodeInput"
              rows="3"
              class="cs-mono-input"
              placeholder="粘贴房主发给你的 be-sync://v1/... 邀请码"
              spellcheck="false"
            ></textarea>
          </div>

          <!-- 实时解析预览卡片 -->
          <div v-if="parsedInvite" class="cs-parsed-card">
            <div class="cs-parsed-head">
              <span class="cs-parsed-icon" v-html="withSize(icons.shield, 14)"></span>
              <span>已识别有效邀请码</span>
            </div>
            <div class="cs-parsed-grid">
              <div class="cs-parsed-row">
                <span class="cs-parsed-label">房间名称</span>
                <strong class="cs-parsed-val">{{ parsedInvite.roomName }}</strong>
              </div>
              <div class="cs-parsed-row">
                <span class="cs-parsed-label">你的昵称</span>
                <strong class="cs-parsed-val">{{ parsedInvite.memberName }}</strong>
              </div>
              <div class="cs-parsed-row">
                <span class="cs-parsed-label">服务器</span>
                <span class="cs-parsed-val cs-mono-text">{{ extractHost(parsedInvite.serverUrl) }}</span>
              </div>
            </div>
          </div>

          <div v-else-if="hasInvalidInviteInput" class="cs-inline-warn">
            <span class="cs-inline-icon" v-html="withSize(icons.alertCircle, 14)"></span>
            <span>未能识别该邀请码，请确认完整粘贴了 <code>be-sync://v1/...</code> 开头的内容。</span>
          </div>

          <!-- 可折叠手动输入 -->
          <div class="cs-collapse-block">
            <button
              type="button"
              class="cs-collapse-trigger"
              @click="showManualEntry = !showManualEntry"
            >
              <span>或手动输入服务器 / 房间 ID / 令牌</span>
              <span
                class="cs-chevron"
                :class="{ open: showManualEntry }"
                v-html="withSize(icons.chevronDown, 14)"
              ></span>
            </button>
            <div v-if="showManualEntry" class="cs-collapse-body">
              <div class="form-group">
                <label for="cs-manual-url">服务器地址</label>
                <input
                  id="cs-manual-url"
                  v-model="manualForm.serverUrl"
                  type="url"
                  placeholder="https://booth-sync.你的域名.com"
                />
              </div>
              <div class="form-group">
                <label for="cs-manual-room">房间 ID</label>
                <input
                  id="cs-manual-room"
                  v-model="manualForm.roomId"
                  type="text"
                  placeholder="输入房间 ID"
                  spellcheck="false"
                />
              </div>
              <div class="form-group">
                <label for="cs-manual-token">成员令牌</label>
                <input
                  id="cs-manual-token"
                  v-model="manualForm.token"
                  type="password"
                  placeholder="输入成员访问令牌"
                  autocomplete="off"
                />
              </div>
            </div>
          </div>

          <div v-if="joinError" class="cs-alert cs-alert-danger">
            <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
            <span>{{ joinError }}</span>
          </div>

          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-primary cs-full-btn"
            :disabled="!canInspect"
            @click="handleInspectRoom"
          >
            <span v-if="inspecting" class="cs-spinner"></span>
            <span>{{ inspecting ? '正在连接并检查房间...' : '连接并检查数据' }}</span>
          </button>
        </div>

        <!-- Mode 2: 创建新房间 -->
        <div v-else class="cs-section-stack">
          <div class="form-group">
            <label for="cs-create-url">Worker 服务器地址 <span class="required">*</span></label>
            <div class="cs-input-row">
              <div class="cs-input-grow">
                <input
                  id="cs-create-url"
                  v-model="createForm.serverUrl"
                  type="url"
                  placeholder="https://booth-sync.你的域名.com"
                />
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-md booth-btn-secondary cs-shrink-0"
                :disabled="healthChecking || !createForm.serverUrl.trim()"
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
                :class="healthInfo.adminSecretRequired ? 'cs-pill-amber' : 'cs-pill-muted'"
              >
                {{ healthInfo.adminSecretRequired ? '需要管理员密钥' : '未设管理员密钥' }}
              </span>
            </div>
            <div v-else-if="healthError" class="cs-field-error">{{ healthError }}</div>
          </div>

          <div class="cs-two-col-fields">
            <div class="form-group">
              <label for="cs-create-room-name">房间名称 <span class="required">*</span></label>
              <input
                id="cs-create-room-name"
                v-model="createForm.roomName"
                type="text"
                placeholder="例如：我的 BOOTH 店铺"
              />
            </div>
            <div class="form-group">
              <label for="cs-create-owner-name">我的昵称 <span class="required">*</span></label>
              <input
                id="cs-create-owner-name"
                v-model="createForm.ownerName"
                type="text"
                placeholder="例如：Yueby"
              />
            </div>
          </div>

          <div
            class="form-group"
            :class="{ 'cs-secret-highlight': healthInfo?.adminSecretRequired }"
          >
            <label for="cs-create-secret">
              管理员密钥
              <span v-if="healthInfo?.adminSecretRequired" class="required">*</span>
              <span v-else class="label-hint">（服务端设置 ADMIN_SECRET 时填写）</span>
            </label>
            <input
              id="cs-create-secret"
              v-model="createForm.adminSecret"
              type="password"
              :placeholder="healthInfo?.adminSecretRequired ? '请输入服务端配置的 ADMIN_SECRET' : '未设置可留空'"
              autocomplete="off"
            />
          </div>

          <!-- 立即上传本地数据勾选卡片 -->
          <label class="cs-checkbox-card" :class="{ checked: createForm.pushLocal }">
            <input v-model="createForm.pushLocal" type="checkbox" />
            <div class="cs-checkbox-content">
              <div class="cs-checkbox-title">创建后立即将本地数据上传到云端</div>
              <div class="cs-checkbox-sub">
                <template v-if="localStats.hasData">
                  本机现有：标签预设 {{ localStats.tagPresetCount }} · 模型 {{ localStats.itemCount }} · 商品配置 {{ localStats.itemConfigCount }}
                </template>
                <template v-else>
                  本机暂无自定义数据，将创建空白云端房间
                </template>
              </div>
            </div>
          </label>

          <div v-if="createError" class="cs-alert cs-alert-danger">
            <span class="cs-alert-icon" v-html="withSize(icons.alertCircle, 15)"></span>
            <span>{{ createError }}</span>
          </div>

          <button
            type="button"
            class="booth-btn booth-btn-md booth-btn-primary cs-full-btn"
            :disabled="!canCreateRoom"
            @click="handleCreateRoom"
          >
            <span v-if="creating" class="cs-spinner"></span>
            <span>{{ creating ? '正在创建并同步...' : '创建并开启同步' }}</span>
          </button>

          <!-- 自部署引导折叠卡片 -->
          <details class="cs-deploy-guide">
            <summary class="cs-deploy-summary">
              <span class="cs-inline-icon" v-html="withSize(icons.info, 14)"></span>
              <span>如何免费自部署 Cloudflare 同步服务？</span>
            </summary>
            <ol class="cs-deploy-steps">
              <li>
                <strong>零配置免费部署</strong>：进入仓库 <code>workers/cloud-sync</code> 目录运行 <code>npx wrangler deploy</code>，Cloudflare Workers 免费套餐自带 Durable Objects SQLite，无需额外数据库。
              </li>
              <li>
                <strong>设置管理员密钥（推荐）</strong>：运行 <code>npx wrangler secret put ADMIN_SECRET</code>，避免服务被陌生人随意建房。
              </li>
              <li>
                <strong>绑定自定义域名（推荐）</strong>：在 Cloudflare 控制台为 Worker 绑定自定义域名，连接更稳且避免 <code>workers.dev</code> 网络受限。
              </li>
            </ol>
          </details>
        </div>
      </template>

      <!-- ==================== Stage C: 已连接控制台 ==================== -->
      <template v-else>
        <!-- 顶部摘要条 -->
        <div class="cs-header-strip">
          <div class="cs-header-main">
            <div v-if="!editingRoomName" class="cs-room-title-row">
              <span class="cs-room-name" :title="roomDisplayName">{{ roomDisplayName }}</span>
              <button
                v-if="isOwner"
                type="button"
                class="cs-icon-mini"
                title="重命名房间"
                @click="startEditRoomName"
              >
                <span v-html="withSize(icons.edit, 13)"></span>
              </button>
            </div>
            <div v-else class="cs-rename-row">
              <div class="cs-input-grow">
                <input
                  v-model="roomNameDraft"
                  type="text"
                  placeholder="输入新的房间名称"
                  @keyup.enter="saveRoomName"
                  @keyup.esc="cancelEditRoomName"
                />
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-primary cs-shrink-0"
                :disabled="renamingRoom"
                title="保存"
                @click="saveRoomName"
              >
                <span v-html="withSize(icons.check, 13)"></span>
              </button>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-secondary cs-shrink-0"
                :disabled="renamingRoom"
                title="取消"
                @click="cancelEditRoomName"
              >
                <span v-html="withSize(icons.close, 13)"></span>
              </button>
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
            v-if="isTokenRevokedError"
            type="button"
            class="booth-btn booth-btn-sm booth-btn-danger cs-shrink-0"
            @click="handleReconnectWithNewInvite"
          >
            更换邀请码
          </button>
          <button
            v-else
            type="button"
            class="booth-btn booth-btn-sm booth-btn-secondary cs-shrink-0"
            :disabled="manualSyncing"
            @click="handleSyncNow"
          >
            重试连接
          </button>
        </div>

        <!-- 3 栏控制台导航 -->
        <div class="cs-dash-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            class="cs-dash-tab"
            :class="{ active: dashboardTab === 'status' }"
            @click="dashboardTab = 'status'"
          >
            <span class="cs-tab-svg" v-html="withSize(icons.cloud, 14)"></span>
            <span>状态</span>
          </button>
          <button
            type="button"
            role="tab"
            class="cs-dash-tab"
            :class="{ active: dashboardTab === 'members' }"
            @click="dashboardTab = 'members'"
          >
            <span class="cs-tab-svg" v-html="withSize(icons.users, 14)"></span>
            <span>成员</span>
            <span v-if="activeMemberCount > 0" class="cs-tab-count">{{ activeMemberCount }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="cs-dash-tab"
            :class="{ active: dashboardTab === 'history' }"
            @click="dashboardTab = 'history'"
          >
            <span class="cs-tab-svg" v-html="withSize(icons.history, 14)"></span>
            <span>历史</span>
          </button>
        </div>

        <!-- ===== Tab 1: 同步总览 ===== -->
        <div v-if="dashboardTab === 'status'" class="cs-section-stack">
          <!-- 在线协作者卡片 -->
          <section class="cs-card">
            <div class="cs-card-head">
              <span class="cs-card-title">在线协作者</span>
              <span class="cs-card-meta">{{ sortedPresence.length }} 人在线</span>
            </div>

            <div v-if="sortedPresence.length > 0" class="cs-list">
              <div
                v-for="peer in sortedPresence"
                :key="`${peer.memberId}-${peer.transport}`"
                class="cs-peer-row"
              >
                <span class="cs-avatar-dot" :style="{ backgroundColor: peer.color }"></span>
                <div class="cs-peer-info">
                  <div class="cs-peer-name-row">
                    <span class="cs-peer-name">{{ peer.name }}</span>
                    <span v-if="peer.memberId === myMemberId" class="cs-pill cs-pill-primary">我</span>
                    <span class="cs-transport-tag">{{ peer.transport === 'ws' ? '实时' : '轮询' }}</span>
                  </div>
                  <div class="cs-peer-activity-row">
                    <span
                      v-if="peer.activeItemId"
                      class="cs-activity-pill"
                      :class="{
                        warn: peer.activeItemId === currentItemId && peer.memberId !== myMemberId
                      }"
                    >
                      {{ peer.activeItemId === currentItemId && peer.memberId !== myMemberId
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
              当前暂无其他协作者在线
            </div>
          </section>

          <!-- 云端数据分片列表 -->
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
                      {{ slice.meta.updatedByName }} · {{ formatRelativeTime(slice.meta.updatedAt) }}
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
                      {{ currentItemMeta.updatedByName }} · {{ formatRelativeTime(currentItemMeta.updatedAt) }}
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
                  <span class="cs-slice-name">商品配置</span>
                  <span class="cs-slice-sub">
                    <template v-if="itemRemoteRecords.length > 0">
                      最近更新：{{ itemRemoteRecords[0].updatedByName }} · {{ formatRelativeTime(itemRemoteRecords[0].updatedAt) }}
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

          <!-- 设置与快捷操作 -->
          <section class="cs-card">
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

            <div class="cs-quick-actions">
              <button
                v-if="isOwner && ownerInviteCode"
                type="button"
                class="booth-btn booth-btn-sm booth-btn-secondary cs-flex-1"
                @click="handleCopyOwnerCode"
              >
                <span
                  class="cs-btn-icon"
                  v-html="withSize(copiedKey === 'owner-code' ? icons.check : icons.key, 13)"
                ></span>
                <span>{{ copiedKey === 'owner-code' ? '已复制连接码' : '复制我的连接码' }}</span>
              </button>

              <button
                type="button"
                class="booth-btn booth-btn-sm cs-danger-outline-btn"
                :class="{ 'cs-flex-1': !(isOwner && ownerInviteCode) }"
                @click="confirmDisconnect = !confirmDisconnect"
              >
                <span class="cs-btn-icon" v-html="withSize(icons.logOut, 13)"></span>
                <span>退出协作房间</span>
              </button>
            </div>

            <!-- 退出房间内联二次确认 -->
            <div v-if="confirmDisconnect" class="cs-inline-confirm">
              <p class="cs-confirm-text">
                退出后将断开云端同步连接，<strong>本机已有数据会完整保留</strong>，可随时通过邀请码重新加入。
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
                  确认退出
                </button>
              </div>
            </div>
          </section>
        </div>

        <!-- ===== Tab 2: 成员与邀请 ===== -->
        <div v-else-if="dashboardTab === 'members'" class="cs-section-stack">
          <!-- 房主邀请框 -->
          <section v-if="isOwner" class="cs-card">
            <div class="cs-card-head">
              <span class="cs-card-title">邀请新协作者</span>
            </div>
            <div class="cs-input-row">
              <div class="cs-input-grow">
                <input
                  v-model="inviteName"
                  type="text"
                  placeholder="输入协作者昵称，如：小明"
                  @keyup.enter="handleInviteMember"
                />
              </div>
              <button
                type="button"
                class="booth-btn booth-btn-md booth-btn-primary cs-shrink-0"
                :disabled="inviting || !inviteName.trim()"
                @click="handleInviteMember"
              >
                <span v-if="inviting" class="cs-spinner"></span>
                <span>{{ inviting ? '生成中' : '生成邀请码' }}</span>
              </button>
            </div>

            <div v-if="inviteError" class="cs-field-error">{{ inviteError }}</div>

            <!-- 生成结果高亮盒 -->
            <div v-if="generatedInvite" class="cs-invite-box cs-invite-box-emerald cs-mt-sm">
              <div class="cs-invite-box-head">
                <span class="cs-invite-box-title">
                  已为「{{ generatedInvite.member.name }}」生成邀请码
                </span>
                <button
                  type="button"
                  class="cs-icon-mini"
                  title="收起"
                  @click="generatedInvite = null"
                >
                  <span v-html="withSize(icons.close, 13)"></span>
                </button>
              </div>
              <div class="cs-code-preview">{{ generatedInvite.inviteCode }}</div>
              <button
                type="button"
                class="booth-btn booth-btn-sm booth-btn-success cs-full-btn"
                @click="copyText(generatedInvite.inviteCode, 'member-invite', '已复制邀请码，发给协作者即可加入')"
              >
                <span
                  class="cs-btn-icon"
                  v-html="withSize(copiedKey === 'member-invite' ? icons.check : icons.copy, 13)"
                ></span>
                <span>{{ copiedKey === 'member-invite' ? '已复制邀请码' : '复制邀请码' }}</span>
              </button>
              <p class="cs-tip-text">令牌仅显示一次，发给协作者粘贴即可加入。</p>
            </div>
          </section>

          <div v-else class="cs-info-strip">
            <span class="cs-inline-icon" v-html="withSize(icons.info, 14)"></span>
            <span>仅房主可生成邀请码或撤销成员权限。</span>
          </div>

          <!-- 成员列表 -->
          <section class="cs-card">
            <div class="cs-card-head">
              <span class="cs-card-title">房间成员</span>
              <span class="cs-card-meta">共 {{ state.members.length }} 位（有效 {{ activeMemberCount }}）</span>
            </div>

            <div v-if="sortedMembers.length > 0" class="cs-list">
              <div
                v-for="member in sortedMembers"
                :key="member.memberId"
                class="cs-member-item"
                :class="{ revoked: member.revoked }"
              >
                <div class="cs-member-top">
                  <span
                    class="cs-avatar-dot"
                    :style="{ backgroundColor: member.revoked ? '#9ca3af' : member.color }"
                  ></span>
                  <div class="cs-member-info">
                    <div class="cs-peer-name-row">
                      <span class="cs-peer-name">{{ member.name }}</span>
                      <span v-if="member.memberId === myMemberId" class="cs-pill cs-pill-primary">我</span>
                      <span
                        class="cs-pill"
                        :class="member.role === 'owner' ? 'cs-pill-amber' : 'cs-pill-muted'"
                      >
                        {{ member.role === 'owner' ? '房主' : '协作者' }}
                      </span>
                      <span v-if="member.revoked" class="cs-pill cs-pill-danger">已撤销</span>
                    </div>
                    <div class="cs-member-sub">
                      <template v-if="!member.revoked && onlineMemberIdSet.has(member.memberId)">
                        <span class="cs-online-indicator">● 当前在线</span>
                      </template>
                      <template v-else>
                        上次活跃：{{ member.lastSeen ? formatRelativeTime(member.lastSeen) : '尚未上线' }}
                      </template>
                    </div>
                  </div>

                  <div
                    v-if="isOwner && !member.revoked && member.role !== 'owner' && confirmRevokeId !== member.memberId"
                    class="cs-shrink-0"
                  >
                    <button
                      type="button"
                      class="booth-btn booth-btn-sm booth-btn-ghost cs-revoke-trigger"
                      @click="confirmRevokeId = member.memberId"
                    >
                      撤销权限
                    </button>
                  </div>
                </div>

                <!-- 撤销权限二次确认 -->
                <div v-if="confirmRevokeId === member.memberId" class="cs-inline-confirm cs-inline-confirm-compact">
                  <span class="cs-confirm-text">确认撤销「{{ member.name }}」的访问权限？</span>
                  <div class="cs-confirm-btns">
                    <button
                      type="button"
                      class="booth-btn booth-btn-sm booth-btn-secondary"
                      :disabled="revokingId === member.memberId"
                      @click="confirmRevokeId = null"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      class="booth-btn booth-btn-sm booth-btn-danger"
                      :disabled="revokingId === member.memberId"
                      @click="handleRevokeMember(member)"
                    >
                      {{ revokingId === member.memberId ? '处理中...' : '确认撤销' }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="cs-empty-inline">暂无成员记录</div>
          </section>
        </div>

        <!-- ===== Tab 3: 历史与回滚 ===== -->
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
        @click="handleBackToOnboarding"
      >
        返回修改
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

/* ====== Segmented Switcher ====== */
.cs-segmented {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  background: var(--be-color-bg-tertiary);
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
}

.cs-seg-btn {
  padding: 7px 10px;
  border: none;
  border-radius: var(--be-radius);
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--be-transition-normal);
  white-space: nowrap;
}

.cs-seg-btn:hover:not(.active) {
  color: var(--be-color-text);
}

.cs-seg-btn.active {
  background: var(--be-color-bg);
  color: var(--be-color-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

/* ====== Form Helpers ====== */
.cs-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.cs-label-row label {
  margin-bottom: 0;
}

.cs-link-btn {
  border: none;
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 11px;
  padding: 0;
  cursor: pointer;
  transition: color var(--be-transition-normal);
}

.cs-link-btn:hover {
  color: var(--be-color-primary);
}

.cs-mono-input {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px !important;
  word-break: break-all;
}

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

.cs-flex-1 {
  flex: 1;
  min-width: 0;
}

.cs-two-col-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
}

.cs-two-col-fields .form-group {
  margin-bottom: 0;
  min-width: 0;
}

.cs-secret-highlight {
  padding: 10px;
  border-radius: var(--be-radius-md);
  background: #fffbeb;
  border: 1px solid #fde68a;
}

.cs-health-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.cs-field-error {
  margin-top: 5px;
  font-size: 11px;
  color: var(--be-color-danger);
  line-height: 1.45;
}

.cs-full-btn {
  width: 100%;
  gap: 6px;
}

.cs-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cs-inline-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* ====== Parsed Invite Preview ====== */
.cs-parsed-card {
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-parsed-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #15803d;
}

.cs-parsed-icon {
  display: inline-flex;
  color: #16a34a;
}

.cs-parsed-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-parsed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}

.cs-parsed-label {
  color: #166534;
  opacity: 0.8;
  flex-shrink: 0;
}

.cs-parsed-val {
  color: #14532d;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cs-inline-warn {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--be-radius);
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
  font-size: 11px;
  line-height: 1.5;
}

.cs-inline-warn code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: rgba(146, 64, 14, 0.08);
  padding: 1px 4px;
  border-radius: 3px;
}

/* ====== Collapsible Manual Entry ====== */
.cs-collapse-block {
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius-md);
  background: var(--be-color-bg-secondary);
  overflow: hidden;
}

.cs-collapse-trigger {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border: none;
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: color var(--be-transition-normal), background var(--be-transition-normal);
}

.cs-collapse-trigger:hover {
  color: var(--be-color-text);
  background: var(--be-color-bg-tertiary);
}

.cs-chevron {
  display: inline-flex;
  transition: transform 0.2s ease;
}

.cs-chevron.open {
  transform: rotate(180deg);
}

.cs-collapse-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
}

/* ====== Checkbox Card ====== */
.cs-checkbox-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg-secondary);
  cursor: pointer;
  transition: border-color var(--be-transition-normal), background var(--be-transition-normal);
}

.cs-checkbox-card.checked {
  border-color: #bfdbfe;
  background: #eff6ff;
}

.cs-checkbox-card input[type="checkbox"] {
  margin: 2px 0 0;
  width: 15px;
  height: 15px;
  accent-color: var(--be-color-primary);
  flex-shrink: 0;
  cursor: pointer;
}

.cs-checkbox-content {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cs-checkbox-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--be-color-text);
}

.cs-checkbox-sub {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  line-height: 1.45;
}

/* ====== Deploy Guide Details ====== */
.cs-deploy-guide {
  border: 1px solid var(--be-color-border);
  border-radius: var(--be-radius-md);
  background: var(--be-color-bg-secondary);
  font-size: 11px;
  color: var(--be-color-text-secondary);
}

.cs-deploy-summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 12px;
  cursor: pointer;
  font-weight: 500;
  color: var(--be-color-text);
  list-style: none;
  user-select: none;
}

.cs-deploy-summary::-webkit-details-marker {
  display: none;
}

.cs-deploy-steps {
  margin: 0;
  padding: 0 12px 12px 28px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  line-height: 1.55;
}

.cs-deploy-steps code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  padding: 1px 4px;
  border-radius: 3px;
  color: var(--be-color-text);
}

/* ====== Creation Success Card ====== */
.cs-success-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
  padding: 8px 4px 4px;
}

.cs-success-badge {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: #dcfce7;
  color: #16a34a;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cs-success-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--be-color-text);
}

.cs-success-desc {
  margin: 0;
  font-size: 12px;
  color: var(--be-color-text-secondary);
  line-height: 1.55;
}

.cs-invite-box {
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-invite-box-emerald {
  background: #f0fdf4;
  border: 1px solid #86efac;
}

.cs-invite-box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: #166534;
}

.cs-invite-box-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-code-preview {
  padding: 8px 10px;
  background: #ffffff;
  border: 1px solid #bbf7d0;
  border-radius: var(--be-radius);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  color: #14532d;
  word-break: break-all;
  line-height: 1.45;
  max-height: 76px;
  overflow-y: auto;
  user-select: all;
}

.cs-tip-text {
  margin: 0;
  font-size: 11px;
  color: #166534;
  opacity: 0.85;
  line-height: 1.45;
}

.cs-action-pair {
  display: flex;
  gap: 8px;
}

.cs-mt-sm {
  margin-top: 8px;
}

/* ====== Stage B: Strategy Confirmation ====== */
.cs-stage-intro {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--be-color-text);
  line-height: 1.5;
}

.cs-identity-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-bg-tertiary);
  font-size: 11px;
  color: var(--be-color-text-secondary);
}

.cs-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.cs-compare-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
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
  min-width: 0;
}

.cs-compare-card-cloud {
  background: #f8fbff;
  border-color: #dbeafe;
}

.cs-compare-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--be-color-text-secondary);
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
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-compare-empty {
  font-size: 12px;
  color: var(--be-color-text-muted);
  padding: 10px 0;
}

.cs-strategy-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-strategy-card {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1.5px solid var(--be-color-border);
  background: var(--be-color-bg);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--be-transition-normal), background var(--be-transition-normal), box-shadow var(--be-transition-normal);
}

.cs-strategy-card:hover {
  border-color: var(--be-color-border-hover);
  background: var(--be-color-bg-hover);
}

.cs-strategy-card.selected {
  border-color: var(--be-color-primary);
  background: #eff6ff;
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.12);
}

.cs-radio-mark {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1.5px solid var(--be-color-gray-300);
  background: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
  color: #fff;
  transition: all var(--be-transition-normal);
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
  color: var(--be-color-text);
}

.cs-strategy-desc {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  line-height: 1.45;
}

/* ====== Stage C: Header Strip ====== */
.cs-header-strip {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border);
}

.cs-header-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-room-title-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.cs-room-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--be-color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-rename-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.cs-icon-mini {
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--be-radius-sm);
  background: transparent;
  color: var(--be-color-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--be-transition-normal), color var(--be-transition-normal);
}

.cs-icon-mini:hover {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text);
}

.cs-status-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.cs-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--be-radius-full);
  font-size: 11px;
  font-weight: 500;
}

.cs-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.cs-status-pill.tone-success {
  background: #dcfce7;
  color: #15803d;
}

.cs-status-pill.tone-info {
  background: #dbeafe;
  color: #1d4ed8;
}

.cs-status-pill.tone-primary {
  background: #dbeafe;
  color: #2563eb;
}

.cs-status-pill.tone-danger {
  background: #fee2e2;
  color: #b91c1c;
}

.cs-status-pill.tone-muted {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-secondary);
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

/* ====== Dashboard Tabs ====== */
.cs-dash-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  border-bottom: 1px solid var(--be-color-border);
}

.cs-dash-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 8px 6px;
  border: none;
  background: transparent;
  color: var(--be-color-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: color var(--be-transition-normal), background var(--be-transition-normal);
  border-radius: var(--be-radius-sm) var(--be-radius-sm) 0 0;
}

.cs-dash-tab:hover:not(.active) {
  color: var(--be-color-text);
  background: var(--be-color-bg-secondary);
}

.cs-dash-tab.active {
  color: var(--be-color-primary);
  font-weight: 600;
}

.cs-dash-tab.active::after {
  content: '';
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: -1px;
  height: 2px;
  background: var(--be-color-primary);
  border-radius: 2px 2px 0 0;
}

.cs-tab-svg {
  display: inline-flex;
}

.cs-tab-count {
  padding: 0 5px;
  min-width: 16px;
  height: 16px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-secondary);
  font-size: 10px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cs-dash-tab.active .cs-tab-count {
  background: #dbeafe;
  color: var(--be-color-primary);
}

/* ====== Cards & Lists ====== */
.cs-card {
  padding: 10px 12px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  color: var(--be-color-text);
}

.cs-card-meta {
  font-size: 11px;
  color: var(--be-color-text-muted);
}

.cs-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-peer-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 6px 8px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
}

.cs-avatar-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
  margin-top: 4px;
  box-shadow: 0 0 0 2px #fff, 0 0 0 3px rgba(15, 23, 42, 0.08);
}

.cs-peer-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.cs-peer-name-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.cs-peer-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 150px;
}

.cs-transport-tag {
  margin-left: auto;
  font-size: 10px;
  color: var(--be-color-text-muted);
}

.cs-peer-activity-row {
  display: flex;
  align-items: center;
}

.cs-activity-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--be-radius-full);
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  font-size: 11px;
  color: var(--be-color-text-secondary);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-activity-pill.warn {
  background: #fffbeb;
  border-color: #fde68a;
  color: #b45309;
  font-weight: 500;
}

/* ====== Data Slices ====== */
.cs-slice-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-slice-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  text-align: left;
  cursor: pointer;
  transition: background var(--be-transition-normal), border-color var(--be-transition-normal);
}

.cs-slice-row:hover {
  background: #f1f5f9;
  border-color: var(--be-color-border);
}

.cs-slice-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-slice-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--be-color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  gap: 4px;
  flex-shrink: 0;
}

.cs-ver-badge {
  padding: 1px 6px;
  border-radius: var(--be-radius-sm);
  background: #eff6ff;
  color: #1d4ed8;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  font-weight: 600;
}

.cs-ver-badge.empty {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-muted);
  font-family: inherit;
  font-weight: 500;
}

.cs-row-arrow {
  display: inline-flex;
  color: var(--be-color-text-muted);
}

/* ====== Settings & Actions ====== */
.cs-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.cs-setting-info {
  min-width: 0;
}

.cs-setting-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-text);
}

.cs-setting-desc {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  margin-top: 1px;
}

.cs-quick-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--be-color-border-light);
}

.cs-quick-actions .booth-btn {
  gap: 5px;
}

.cs-danger-outline-btn {
  background: #fff;
  color: #dc2626;
  border: 1px solid #fecaca;
}

.cs-danger-outline-btn:hover:not(:disabled) {
  background: #fef2f2;
  border-color: #fca5a5;
  color: #b91c1c;
}

.cs-inline-confirm {
  padding: 9px 10px;
  border-radius: var(--be-radius);
  background: #fef2f2;
  border: 1px solid #fecaca;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-inline-confirm-compact {
  margin-top: 6px;
  padding: 8px 10px;
  background: var(--be-color-bg-secondary);
  border-color: var(--be-color-border);
}

.cs-confirm-text {
  margin: 0;
  font-size: 11.5px;
  color: var(--be-color-text);
  line-height: 1.45;
}

.cs-confirm-btns {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

/* ====== Members ====== */
.cs-member-item {
  padding: 8px 10px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
}

.cs-member-item.revoked {
  opacity: 0.65;
}

.cs-member-top {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}

.cs-member-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.cs-member-sub {
  font-size: 11px;
  color: var(--be-color-text-secondary);
}

.cs-online-indicator {
  color: #16a34a;
  font-weight: 500;
}

.cs-revoke-trigger {
  color: #dc2626;
}

.cs-revoke-trigger:hover:not(:disabled) {
  background: #fef2f2;
  border-color: #fecaca;
  color: #b91c1c;
}

.cs-info-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border);
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
}

/* ====== History & Revisions ====== */
.cs-history-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-rev-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-rev-card {
  padding: 9px 10px;
  border-radius: var(--be-radius-md);
  border: 1px solid var(--be-color-border);
  background: var(--be-color-bg);
}

.cs-rev-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
}

.cs-rev-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 11.5px;
}

.cs-rev-author {
  font-weight: 500;
  color: var(--be-color-text);
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--be-radius);
  background: var(--be-color-bg-secondary);
  border: 1px solid var(--be-color-border-light);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-rev-summary-loading {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--be-color-text-secondary);
}

.cs-summary-headline {
  font-size: 12px;
  font-weight: 600;
  color: var(--be-color-text);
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
  background: var(--be-color-bg);
  border: 1px solid var(--be-color-border);
  font-size: 11px;
}

.cs-summary-chip-label {
  color: var(--be-color-text-secondary);
}

.cs-summary-samples {
  font-size: 11px;
  color: var(--be-color-text-secondary);
  line-height: 1.45;
  word-break: break-word;
}

/* ====== Pills & Alerts & Empty States ====== */
.cs-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--be-radius-full);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.cs-pill-primary {
  background: #dbeafe;
  color: #1d4ed8;
}

.cs-pill-success {
  background: #dcfce7;
  color: #15803d;
}

.cs-pill-amber {
  background: #fef3c7;
  color: #b45309;
}

.cs-pill-danger {
  background: #fee2e2;
  color: #b91c1c;
}

.cs-pill-muted {
  background: var(--be-color-bg-tertiary);
  color: var(--be-color-text-secondary);
}

.cs-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border-radius: var(--be-radius-md);
  font-size: 11.5px;
  line-height: 1.5;
}

.cs-alert-danger {
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
}

.cs-alert-actionable {
  align-items: center;
  justify-content: space-between;
}

.cs-alert-body {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}

.cs-alert-icon {
  display: inline-flex;
  flex-shrink: 0;
  margin-top: 1px;
  color: #dc2626;
}

.cs-empty-inline {
  font-size: 11.5px;
  color: var(--be-color-text-muted);
  text-align: center;
  padding: 8px 4px;
}

.cs-empty-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 20px 12px;
  border-radius: var(--be-radius-md);
  border: 1px dashed var(--be-color-border);
  background: var(--be-color-bg-secondary);
  text-align: center;
  font-size: 12px;
  color: var(--be-color-text-secondary);
}

.cs-empty-title {
  font-weight: 500;
  color: var(--be-color-text);
}

.cs-empty-sub {
  font-size: 11px;
  color: var(--be-color-text-muted);
}

/* ====== Animations ====== */
.cs-spinner {
  width: 13px;
  height: 13px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
  border-radius: 50%;
  animation: cs-spin 0.65s linear infinite;
  display: inline-block;
  flex-shrink: 0;
}

.cs-spinner-dark {
  border-color: rgba(59, 130, 246, 0.25);
  border-top-color: var(--be-color-primary);
}

.spinning {
  animation: cs-spin 0.8s linear infinite;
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
    opacity: 0.45;
    transform: scale(0.85);
  }
}
</style>
