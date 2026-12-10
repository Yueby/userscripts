export interface Env {
  SYNC_ROOM: DurableObjectNamespace;
  ADMIN_SECRET?: string;
}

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

export interface RoomInviteInfo {
  inviteId: string;
  createdAt: number;
  useCount: number;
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
