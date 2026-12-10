import { GM_xmlhttpRequest } from '$';
import {
  encodeInviteCode, normalizeServerUrl,
  type ConnectRoomParams, type CreateRoomInviteResult, type CreateRoomParams, type CreateRoomResult, type HealthInfo,
  type InviteMemberResult, type InvitePreviewResult, type JoinRoomResult, type PresencePeer, type RecordMeta,
  type RecordWriteResult, type RemoteRecord, type RevisionDetail, type RevisionMeta, type RoomInviteInfo, type RoomSummary, type SyncMember,
  type WsServerEvent
} from './types';

const requestTimeout = 15_000;
const socketOpenTimeout = 6_000;
export const invalidTokenMessage = '成员令牌无效或已被撤销，请使用新的邀请码重新连接。';

type Conflict = Extract<RecordWriteResult<RecordMeta>, { conflict: true }>;
type DeleteRecordResult = { ok: true; record?: never } | Conflict;
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface WebSocketCallbacks {
  onOpen?: (socket: WebSocket) => void;
  onMessage?: (event: WsServerEvent) => void;
  onClose?: (code: number) => void;
  onOpenFailure?: () => void;
}

export class CloudSyncError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'CloudSyncError';
  }
}

function httpError(status: number, response: unknown, hasMemberToken: boolean): CloudSyncError {
  const error = response as { error?: unknown } | null;
  const detail = typeof error?.error === 'string' ? error.error : undefined;
  const messages: Record<number, string> = {
    401: hasMemberToken ? invalidTokenMessage : detail || invalidTokenMessage,
    403: detail || '没有执行此操作的权限，请检查房主权限或管理员密钥。',
    404: detail || '找不到同步房间或记录，请检查服务器地址和房间 ID。',
    409: '云端记录已更新，请重新同步后再试。',
    413: '云端记录不能超过 2 MB，请缩小记录后重试。'
  };
  return new CloudSyncError(status, messages[status] ?? detail ?? `同步请求失败（HTTP ${status}）。`);
}

function roomApiPath(roomId: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(roomId)) throw new Error('房间 ID 无效。');
  return `/api/rooms/${roomId}`;
}

function networkError(url: string, timedOut = false): CloudSyncError {
  const host = new URL(url).hostname;
  const hint = host === 'workers.dev' || host.endsWith('.workers.dev')
    ? '如果当前网络无法访问 workers.dev，请为 Cloudflare Worker 配置自定义域名。'
    : '';
  const message = timedOut ? '同步请求超时，请检查网络后重试。' : '无法连接同步服务器，请检查网络和服务器地址。';
  return new CloudSyncError(0, message + hint);
}

function request<T>(
  url: string,
  method: HttpMethod,
  options: { token?: string; body?: unknown; acceptConflict?: boolean } = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const data = options.body === undefined ? undefined : JSON.stringify(options.body);
    try {
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data,
        anonymous: true,
        timeout: requestTimeout,
        onload: ({ status, responseText }) => {
          if (!status) {
            reject(networkError(url));
            return;
          }
          let response: unknown;
          try {
            response = JSON.parse(responseText);
          } catch {
            if (status >= 200 && status < 300) {
              reject(new CloudSyncError(status, '同步服务器返回了无效的数据，请检查服务器地址。'));
              return;
            }
          }
          if (status === 409 && options.acceptConflict && response && typeof response === 'object'
            && 'current' in response) {
            const conflict: Conflict = { ok: false, conflict: true, current: response.current as RemoteRecord | null };
            resolve(conflict as T);
          } else if (status >= 200 && status < 300) {
            resolve(response as T);
          } else {
            reject(httpError(status, response, options.token !== undefined));
          }
        },
        ontimeout: () => reject(networkError(url, true)),
        onerror: () => reject(networkError(url)),
        onabort: () => reject(networkError(url))
      });
    } catch {
      reject(networkError(url));
    }
  });
}

export class CloudSyncClient {
  readonly serverUrl: string;
  private readonly roomId: string;
  private readonly roomUrl: string;
  private readonly token: string;
  private roomName = '';

  constructor({ serverUrl, roomId, token }: ConnectRoomParams) {
    const path = roomApiPath(roomId);
    this.serverUrl = normalizeServerUrl(serverUrl);
    this.roomId = roomId;
    this.roomUrl = `${this.serverUrl}${path}`;
    this.token = token;
  }

  static async checkHealth(serverUrl: string): Promise<HealthInfo> {
    const health = await request<HealthInfo>(`${normalizeServerUrl(serverUrl)}/api/health`, 'GET');
    if (health?.ok !== true || health.service !== 'booth-enhancer-sync') {
      throw new Error('此地址未提供 BOOTH 云同步服务。');
    }
    return health;
  }

  static createRoom(serverUrl: string, params: CreateRoomParams): Promise<CreateRoomResult> {
    const { roomName, ownerName, adminSecret } = params;
    return request(`${normalizeServerUrl(serverUrl)}/api/rooms`, 'POST', {
      body: { roomName, ownerName, adminSecret }
    });
  }

  static getSummaryFor(serverUrl: string, roomId: string, token: string): Promise<RoomSummary> {
    return new CloudSyncClient({ serverUrl, roomId, token }).getSummary();
  }

  static previewInvite(serverUrl: string, roomId: string, inviteToken: string): Promise<Omit<InvitePreviewResult, 'localStats'>> {
    return request(`${normalizeServerUrl(serverUrl)}${roomApiPath(roomId)}/invite-preview`, 'POST', {
      body: { inviteToken }
    });
  }

  static joinWithInvite(serverUrl: string, roomId: string, inviteToken: string, memberName: string): Promise<JoinRoomResult> {
    return request(`${normalizeServerUrl(serverUrl)}${roomApiPath(roomId)}/join`, 'POST', {
      body: { inviteToken, memberName }
    });
  }

  private request<T>(path: string, method: HttpMethod = 'GET', body?: unknown, acceptConflict = false): Promise<T> {
    return request(`${this.roomUrl}${path}`, method, { token: this.token, body, acceptConflict });
  }

  private recordPath(key: string): string {
    return `/records/${encodeURIComponent(key)}`;
  }

  async getSummary(): Promise<RoomSummary> {
    const summary = await this.request<RoomSummary>('/summary');
    this.roomName = summary.room.roomName;
    return summary;
  }

  async getRecords(keys?: readonly string[]): Promise<RemoteRecord[]> {
    if (keys?.length === 0) return [];
    if (keys && keys.length > 50) {
      const records: RemoteRecord[] = [];
      for (let offset = 0; offset < keys.length; offset += 50) {
        records.push(...await this.getRecords(keys.slice(offset, offset + 50)));
      }
      return records;
    }
    const query = keys ? `?keys=${encodeURIComponent(keys.join(','))}` : '';
    const { records } = await this.request<{ records: RemoteRecord[] }>(`/records${query}`);
    return records;
  }

  async getRecord(key: string): Promise<RemoteRecord> {
    const { record } = await this.request<{ record: RemoteRecord }>(this.recordPath(key));
    return record;
  }

  async putRecord(key: string, payload: unknown, baseVersion: number): Promise<RecordWriteResult<RecordMeta>> {
    const result = await this.request<{ record: RecordMeta } | Conflict>(
      this.recordPath(key), 'PUT', { payload, baseVersion }, true
    );
    return 'conflict' in result ? result : { ok: true, record: result.record };
  }

  deleteRecord(key: string, baseVersion: number): Promise<DeleteRecordResult> {
    return this.request(`${this.recordPath(key)}?baseVersion=${baseVersion}`, 'DELETE', undefined, true);
  }

  async listRevisions(key: string): Promise<RevisionMeta[]> {
    const { revisions } = await this.request<{ revisions: RevisionMeta[] }>(`${this.recordPath(key)}/revisions`);
    return revisions;
  }

  async getRevision(key: string, revisionId: number): Promise<RevisionDetail> {
    const { revision } = await this.request<{ revision: RevisionDetail }>(`${this.recordPath(key)}/revisions/${revisionId}`);
    return revision;
  }

  async restoreRevision(key: string, revisionId: number): Promise<RemoteRecord> {
    const { record } = await this.request<{ record: RemoteRecord }>(
      `${this.recordPath(key)}/restore`, 'POST', { revisionId }
    );
    return record;
  }

  async listMembers(): Promise<SyncMember[]> {
    const { members } = await this.request<{ members: SyncMember[] }>('/members');
    return members;
  }

  async listInvites(): Promise<RoomInviteInfo[]> {
    const { invites } = await this.request<{ invites: RoomInviteInfo[] }>('/invites');
    return invites;
  }

  async createRoomInvite(rotate?: boolean): Promise<CreateRoomInviteResult> {
    const roomName = this.roomName || (await this.getSummary()).room.roomName;
    const { invite, inviteToken } = await this.request<Omit<CreateRoomInviteResult, 'inviteCode'>>(
      '/invites', 'POST', { rotate }
    );
    const inviteCode = encodeInviteCode({
      v: 1, kind: 'invite', serverUrl: this.serverUrl, roomId: this.roomId, roomName, inviteToken
    });
    return { invite, inviteToken, inviteCode };
  }

  async revokeInvite(inviteId: string): Promise<void> {
    await this.request(`/invites/${encodeURIComponent(inviteId)}`, 'DELETE');
  }

  async inviteMember(name: string): Promise<InviteMemberResult> {
    const roomName = this.roomName || (await this.getSummary()).room.roomName;
    const { member, token } = await this.request<Omit<InviteMemberResult, 'inviteCode'>>('/members', 'POST', { name });
    const inviteCode = encodeInviteCode({
      v: 1, kind: 'member', serverUrl: this.serverUrl, roomId: this.roomId, roomName, token, memberName: member.name
    });
    return { member, token, inviteCode };
  }

  async revokeMember(memberId: string): Promise<void> {
    await this.request(`/members/${encodeURIComponent(memberId)}`, 'DELETE');
  }

  async renameRoom(roomName: string): Promise<RoomSummary['room']> {
    const { room } = await this.request<{ room: RoomSummary['room'] }>('/room', 'PATCH', { roomName });
    this.roomName = room.roomName;
    return room;
  }

  sendHttpPresence(
    clientId: string,
    activeItemId: string | null,
    activeTab: string | null
  ): Promise<{ presence: PresencePeer[]; records: RecordMeta[] }> {
    return this.request('/presence', 'POST', { clientId, activeItemId, activeTab });
  }

  openWebSocket(clientId: string, callbacks: WebSocketCallbacks): WebSocket | null {
    let socket: WebSocket;
    try {
      const url = this.roomUrl.replace(/^http/, 'ws');
      socket = new WebSocket(`${url}/ws?token=${encodeURIComponent(this.token)}&clientId=${encodeURIComponent(clientId)}`);
    } catch {
      callbacks.onOpenFailure?.();
      return null;
    }

    let opened = false;
    let failed = false;
    const failOpen = () => {
      if (opened || failed) return;
      failed = true;
      clearTimeout(timeout);
      callbacks.onOpenFailure?.();
    };
    const timeout = setTimeout(() => {
      failOpen();
      socket.close();
    }, socketOpenTimeout);

    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      if (failed) return;
      opened = true;
      callbacks.onOpen?.(socket);
    });
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || failed) return;
      let event: WsServerEvent;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (event?.type) callbacks.onMessage?.(event);
    });
    socket.addEventListener('close', ({ code }) => {
      clearTimeout(timeout);
      if (failed) return;
      if (opened || code === 4003) callbacks.onClose?.(code);
      else failOpen();
    });
    return socket;
  }
}
