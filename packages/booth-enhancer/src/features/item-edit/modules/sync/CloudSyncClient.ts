import { GM_xmlhttpRequest } from '$';
import {
  normalizeServerUrl, type DeviceIdentity, type HealthInfo, type PresencePeer, type RecordMeta,
  type RecordWriteResult, type RemoteRecord, type RevisionDetail, type RevisionMeta, type SpaceSummary, type WsServerEvent
} from './types';

const requestTimeout = 15_000;
const socketOpenTimeout = 6_000;

type Conflict = Extract<RecordWriteResult<RecordMeta>, { conflict: true }>;
type DeleteRecordResult = { ok: true; record?: never } | Conflict;
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

interface ClientParams {
  serverUrl: string;
  password: string;
  deviceId: string;
  nickname?: string;
  tabId?: string;
}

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

function httpError(status: number, response: unknown): CloudSyncError {
  const error = response as { error?: unknown } | null;
  const detail = typeof error?.error === 'string' ? error.error : undefined;
  const messages: Record<number, string> = {
    401: '访问密码错误',
    403: detail && detail !== '访问密码错误' ? detail : '确认密码错误',
    404: '记录不存在',
    409: '云端记录已更新，请重新同步后再试。',
    413: '单条数据超过 2 MB 上限',
    503: detail || '服务端尚未配置访问密码，请检查服务器设置。'
  };
  return new CloudSyncError(status, messages[status] ?? detail ?? `同步请求失败（HTTP ${status}）。`);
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
  options: { headers?: Record<string, string>; body?: unknown; acceptConflict?: boolean } = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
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
            reject(httpError(status, response));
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
  private readonly password: string;
  private readonly deviceId: string;
  private readonly tabId: string;
  private nickname: string;

  constructor({ serverUrl, password, deviceId, nickname = '', tabId = crypto.randomUUID() }: ClientParams) {
    this.serverUrl = normalizeServerUrl(serverUrl);
    this.password = password;
    this.deviceId = deviceId;
    this.tabId = tabId;
    this.nickname = nickname.trim();
  }

  static async checkHealth(serverUrl: string): Promise<HealthInfo> {
    const health = await request<HealthInfo>(`${normalizeServerUrl(serverUrl)}/api/health`, 'GET');
    if (health?.ok !== true || health.service !== 'booth-enhancer-sync') {
      throw new Error('此地址未提供 BOOTH 云同步服务。');
    }
    return health;
  }

  static getSummaryFor(params: ClientParams): Promise<SpaceSummary> {
    return new CloudSyncClient(params).getSummary();
  }

  setNickname(nickname: string): void {
    this.nickname = nickname.trim();
  }

  private request<T>(path: string, method: HttpMethod = 'GET', body?: unknown, acceptConflict = false): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.password}`,
      'X-Device-Id': this.deviceId,
      'X-Tab-Id': this.tabId
    };
    if (this.nickname) headers['X-Device-Name'] = encodeURIComponent(this.nickname);
    return request(`${this.serverUrl}/api${path}`, method, { headers, body, acceptConflict });
  }

  private recordPath(key: string): string {
    return `/records/${encodeURIComponent(key)}`;
  }

  getSummary(): Promise<SpaceSummary> {
    return this.request('/summary');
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

  sendHttpPresence(
    activeItemId: string | null,
    activeTab: string | null,
    name?: string
  ): Promise<{ me: DeviceIdentity; presence: PresencePeer[]; records: RecordMeta[] }> {
    return this.request('/presence', 'POST', { activeItemId, activeTab, name });
  }

  resetDatabase(password: string): Promise<{ ok: true; resetAt: number }> {
    return this.request('/reset', 'POST', { password });
  }

  openWebSocket(callbacks: WebSocketCallbacks): WebSocket | null {
    let socket: WebSocket;
    try {
      const url = this.serverUrl.replace(/^http/, 'ws');
      const query = [
        `password=${encodeURIComponent(this.password)}`,
        `deviceId=${encodeURIComponent(this.deviceId)}`,
        `tabId=${encodeURIComponent(this.tabId)}`,
        `name=${encodeURIComponent(this.nickname)}`
      ].join('&');
      socket = new WebSocket(`${url}/api/ws?${query}`);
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
      if (opened) callbacks.onClose?.(code);
      else failOpen();
    });
    return socket;
  }
}
