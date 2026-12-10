export interface DeviceIdentity {
  deviceId: string;
  name: string;
  ipMasked: string;
  color: string;
}

export interface RecordMeta {
  key: string;
  version: number;
  updatedByDevice: string;
  updatedByName: string;
  updatedByIp: string;
  updatedAt: number;
  size: number;
}

export interface RemoteRecord extends RecordMeta {
  payload: unknown;
}

export interface RevisionMeta {
  id: number;
  key: string;
  version: number;
  updatedByName: string;
  updatedByIp: string;
  updatedAt: number;
  size: number;
}

export interface RevisionDetail extends RevisionMeta {
  payload: unknown;
}

export interface PresencePeer extends DeviceIdentity {
  activeItemId: string | null;
  activeTab: string | null;
  lastActiveAt: number;
  transport: 'ws' | 'http';
}

export type CursorSurface = 'sidebar' | 'page';

export interface CursorPayload {
  visible: boolean;
  activeItemId: string | null;
  activeTab: string | null;
  surface?: CursorSurface; // Defaults to 'sidebar'.
  xRatio?: number; // Position relative to the sidebar width (0–1).
  yContent?: number; // Pixel offset in the scroll container's content.
  targetKey?: string | null;
  targetLabel?: string | null;
  targetRx?: number;
  targetRy?: number;
  interaction?: 'move' | 'hover' | 'focus' | 'click';
  ts?: number;
}

export interface PeerCursorEvent extends CursorPayload, DeviceIdentity {
  type: 'cursor';
}

export interface RemoteCursorState extends PeerCursorEvent {
  receivedAt: number;
  clickSeq: number;
}

export interface SpaceSummary {
  me: DeviceIdentity;
  records: RecordMeta[];
  presence: PresencePeer[];
  serverTime: number;
}

export type WsServerEvent =
  | { type: 'welcome'; me: SpaceSummary['me']; presence: PresencePeer[]; records: RecordMeta[] }
  | { type: 'presence_update'; presence: PresencePeer[] }
  | ({ type: 'record_updated' | 'record_deleted' } & Omit<RecordMeta, 'size'>)
  | { type: 'db_reset'; byDevice: string; byName: string; byIp: string; at: number }
  | PeerCursorEvent
  | { type: 'pong' };

export type WsClientMessage =
  | { type: 'ping' }
  | { type: 'presence'; activeItemId?: string | null; activeTab?: string | null; name?: string }
  | ({ type: 'cursor' } & CursorPayload);

export interface HealthInfo {
  ok: boolean;
  service: string;
  version: string;
  passwordConfigured: boolean;
}

export interface ConnectSpaceParams {
  serverUrl: string;
  password: string;
  nickname?: string;
  autoSync?: boolean;
  showCursors?: boolean;
}

export const sharedRecordKeys = ['tagTree', 'itemTree', 'globalTemplates'] as const;
export type SharedRecordKey = (typeof sharedRecordKeys)[number];

export function isItemRecordKey(key: string): key is `item:${string}` {
  return /^item:[A-Za-z0-9_-]{1,64}$/.test(key);
}

export type RecordWriteResult<T> =
  | { ok: true; record: T }
  | { ok: false; conflict: true; current: RemoteRecord | null };

export function normalizeServerUrl(url: string): string {
  const input = url.trim();
  try {
    if (!input || (/^[a-z][a-z\d+.-]*:\/\//i.test(input) && !/^https?:\/\//i.test(input))) {
      throw new Error();
    }
    const parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !/^\/*$/.test(parsed.pathname)) {
      throw new Error();
    }
    return parsed.origin;
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS 服务器地址');
  }
}

export interface SyncConfig {
  enabled: boolean;
  serverUrl: string;
  password: string;
  nickname: string;
  deviceId: string;
  autoSync: boolean;
  showCursors: boolean;
}

export interface CloudBaseEntry {
  version: number;
  snapshot: string;
  updatedAt?: number;
}

export type CloudBaseStore = Record<string, CloudBaseEntry>;
export type SyncConnectionState = 'disconnected' | 'connecting' | 'connected' | 'syncing' | 'error';
export type SyncTransport = 'none' | 'ws' | 'http';
export type InitialSyncStrategy = 'merge' | 'pull' | 'push';

export interface SpaceInspectResult {
  summary: SpaceSummary;
  remoteStats: {
    hasTagTree: boolean;
    hasItemTree: boolean;
    hasTemplates: boolean;
    itemConfigCount: number;
    totalRecords: number;
  };
  localStats: {
    tagPresetCount: number;
    itemCount: number;
    templateCount: number;
    itemConfigCount: number;
    hasData: boolean;
  };
}

export interface SyncState {
  configured: boolean;
  config: SyncConfig | null;
  deviceId: string;
  status: SyncConnectionState;
  transport: SyncTransport;
  error: string | null;
  lastSyncAt: number | null;
  syncingKeys: string[];
  me: DeviceIdentity | null;
  presence: PresencePeer[];
  remoteRecords: RecordMeta[];
  remoteCursors: Record<string, RemoteCursorState>;
  lastRemoteUpdate: { key: string; updatedByName: string; updatedByIp: string; updatedAt: number } | null;
  lastDbReset: { byName: string; byIp: string; at: number } | null;
}
