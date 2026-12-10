export interface Env {
  SYNC_ROOM: DurableObjectNamespace;
  SYNC_PASSWORD?: string;
  ADMIN_SECRET?: string;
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

export interface DeviceIdentity {
  deviceId: string;
  name: string;
  ipMasked: string;
  color: string;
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
  targetKey?: string | null; // Semantic locator for the highlighted control.
  targetLabel?: string | null; // Up to 40 characters without control characters.
  targetRx?: number; // Horizontal position within the target (0–1).
  targetRy?: number; // Vertical position within the target (0–1).
  interaction?: 'move' | 'hover' | 'focus' | 'click';
  ts?: number;
}

export interface PeerCursorEvent extends CursorPayload, DeviceIdentity {
  type: 'cursor';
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
