export type MemberRole = 'owner' | 'editor';

export interface SyncMember {
  memberId: string;
  name: string;
  role: MemberRole;
  color: string;
  createdAt: number;
  lastSeen: number;
  revoked: boolean;
}

export interface RecordMeta {
  key: string;
  version: number;
  updatedBy: string;
  updatedByName: string;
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
  updatedAt: number;
  size: number;
}

export interface RevisionDetail extends RevisionMeta {
  payload: unknown;
}

export interface PresencePeer {
  memberId: string;
  name: string;
  color: string;
  activeItemId: string | null;
  activeTab: string | null;
  lastActiveAt: number;
  transport: 'ws' | 'http';
}

export interface RoomSummary {
  room: { roomId: string; roomName: string; createdAt: number };
  me: SyncMember;
  members: SyncMember[];
  records: RecordMeta[];
  presence: PresencePeer[];
}

export type WsServerEvent =
  | { type: 'welcome'; presence: PresencePeer[]; records: RecordMeta[] }
  | { type: 'presence_update'; presence: PresencePeer[] }
  | ({ type: 'record_updated' | 'record_deleted' } & Omit<RecordMeta, 'size'>)
  | { type: 'pong' };

export type WsClientMessage =
  | { type: 'ping' }
  | { type: 'presence'; activeItemId?: string | null; activeTab?: string | null };

export interface HealthInfo {
  ok: boolean;
  service: string;
  version: string;
  adminSecretRequired: boolean;
}

export interface InviteMemberResult {
  member: SyncMember;
  token: string;
  inviteCode: string;
}

export interface CreateRoomResult extends InviteMemberResult {
  roomId: string;
  roomName: string;
}

export interface CreateRoomParams {
  roomName: string;
  ownerName: string;
  adminSecret?: string;
}

export interface ConnectRoomParams {
  serverUrl: string;
  roomId: string;
  token: string;
  autoSync?: boolean;
}

export interface CreateAndConnectParams extends CreateRoomParams {
  serverUrl: string;
  pushLocal?: boolean;
  autoSync?: boolean;
}

export const sharedRecordKeys = ['tagTree', 'itemTree', 'globalTemplates'] as const;
export type SharedRecordKey = (typeof sharedRecordKeys)[number];

export function isItemRecordKey(key: string): key is `item:${string}` {
  return /^item:[A-Za-z0-9_-]{1,64}$/.test(key);
}

export type RecordWriteResult<T> =
  | { ok: true; record: T }
  | { ok: false; conflict: true; current: RemoteRecord | null };

export interface InvitePayload {
  v: 1;
  serverUrl: string;
  roomId: string;
  roomName: string;
  token: string;
  memberName: string;
}

const invitePrefix = 'be-sync://v1/';

export function encodeInviteCode(data: InvitePayload): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(data))) binary += String.fromCharCode(byte);
  return invitePrefix + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeInviteCode(code: string): InvitePayload | null {
  code = code.trim();
  if (!code.startsWith(invitePrefix)) return null;
  const encoded = code.slice(invitePrefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const data: Partial<InvitePayload> | null = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!data || data.v !== 1 || typeof data.serverUrl !== 'string'
      || typeof data.roomId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(data.roomId)
      || typeof data.roomName !== 'string' || !data.roomName.trim()
      || typeof data.token !== 'string' || !data.token.trim()
      || typeof data.memberName !== 'string' || !data.memberName.trim()) return null;
    const { serverUrl, roomId, roomName, token, memberName } = data;
    if (!/^https?:\/\//i.test(serverUrl)) return null;
    normalizeServerUrl(serverUrl);
    return { v: 1, serverUrl, roomId, roomName, token, memberName };
  } catch {
    return null;
  }
}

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
  roomId: string;
  roomName: string;
  token: string;
  memberId: string;
  memberName: string;
  role: MemberRole;
  color: string;
  autoSync: boolean;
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

export interface RoomInspectResult {
  summary: RoomSummary;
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
  status: SyncConnectionState;
  transport: SyncTransport;
  error: string | null;
  lastSyncAt: number | null;
  syncingKeys: string[];
  me: SyncMember | null;
  members: SyncMember[];
  presence: PresencePeer[];
  remoteRecords: RecordMeta[];
  lastRemoteUpdate: { key: string; updatedByName: string; updatedAt: number } | null;
}
