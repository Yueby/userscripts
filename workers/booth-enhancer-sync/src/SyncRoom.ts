import { DurableObject } from 'cloudflare:workers';
import type {
  CursorPayload, DeviceIdentity, Env, PresencePeer, RecordMeta, RemoteRecord,
  RevisionDetail, RevisionMeta, SpaceSummary, WsServerEvent,
} from './types';
import {
  displayName, errorResponse, getDeviceIdentity, getServerPassword, isValidRecordKey,
  jsonResponse, readJsonObject, verifyPassword,
} from './utils';

const presenceTtl = 35_000;
const maxRecordSize = 2 * 1024 * 1024;
const revisionLimit = 20;

const recordColumns = `key, version, updated_by_device AS updatedByDevice, updated_by_name AS updatedByName,
  updated_by_ip AS updatedByIp, updated_at AS updatedAt, size`;
const revisionColumns = `id, key, version, updated_by_name AS updatedByName, updated_by_ip AS updatedByIp,
  updated_at AS updatedAt, size`;
const presenceColumns = `device_id AS deviceId, name, ip_masked AS ipMasked, color, active_item_id AS activeItemId,
  active_tab AS activeTab, last_active_at AS lastActiveAt, 'http' AS transport`;

type SqlRow<T> = { [Column in keyof T]: T[Column] };
type RecordRow = SqlRow<RecordMeta> & { payload: string };
type RevisionRow = SqlRow<RevisionMeta> & { payload: string };
type SocketPeer = PresencePeer & { tabId: string | null; transport: 'ws' };
type Activity = Pick<PresencePeer, 'activeItemId' | 'activeTab'>;

function recordFromRow(row: RecordRow): RemoteRecord {
  return { ...row, payload: JSON.parse(row.payload) };
}

function parseVersion(value: unknown, minimum = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : null;
}

function parseUrlVersion(value: string | null, minimum = 0): number | null {
  return value !== null && /^\d+$/.test(value) ? parseVersion(Number(value), minimum) : null;
}

function isPresenceField(value: unknown): value is string | null | undefined {
  return value == null || (typeof value === 'string' && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value));
}

function parseActivity(body: Record<string, unknown>): Activity | null {
  const { activeItemId, activeTab } = body;
  if (!isPresenceField(activeItemId) || !isPresenceField(activeTab)) return null;
  return { activeItemId: activeItemId ?? null, activeTab: activeTab ?? null };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRatio(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function parseCursor(body: Record<string, unknown>): CursorPayload | null {
  const activity = parseActivity(body);
  const { visible, surface, xRatio, yContent, targetKey, targetLabel, targetRx, targetRy, interaction, ts } = body;
  if (!activity || body.activeItemId === undefined || body.activeTab === undefined || typeof visible !== 'boolean') return null;
  if (surface !== undefined && surface !== 'sidebar' && surface !== 'page') return null;
  if (xRatio !== undefined && !isRatio(xRatio)) return null;
  if (yContent !== undefined && !isFiniteNumber(yContent)) return null;
  if (targetKey != null && (typeof targetKey !== 'string' || targetKey.length > 200)) return null;
  if (!isPresenceField(targetLabel) || (typeof targetLabel === 'string' && targetLabel.length > 40)) return null;
  if (targetRx !== undefined && !isRatio(targetRx)) return null;
  if (targetRy !== undefined && !isRatio(targetRy)) return null;
  if (interaction !== undefined && interaction !== 'move' && interaction !== 'hover'
    && interaction !== 'focus' && interaction !== 'click') return null;
  if (ts !== undefined && !isFiniteNumber(ts)) return null;
  return {
    ...activity, visible, surface: surface === 'page' ? 'page' : 'sidebar',
    xRatio, yContent, targetKey, targetLabel, targetRx, targetRy, interaction, ts,
  };
}

function presenceSignature(presence: PresencePeer[]): string {
  return JSON.stringify(presence.map(({ lastActiveAt, ...peer }) => peer));
}

function socketPeer(socket: WebSocket): SocketPeer | null {
  return socket.deserializeAttachment() as SocketPeer | null;
}

export class SyncRoom extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS records (
        key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_by_device TEXT NOT NULL,
        updated_by_name TEXT NOT NULL,
        updated_by_ip TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        size INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        version INTEGER NOT NULL,
        payload TEXT NOT NULL,
        updated_by_name TEXT NOT NULL,
        updated_by_ip TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        size INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS revisions_key_id ON revisions (key, id DESC);
      CREATE TABLE IF NOT EXISTS http_presence (
        tab_key TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        name TEXT NOT NULL,
        ip_masked TEXT NOT NULL,
        color TEXT NOT NULL,
        active_item_id TEXT,
        active_tab TEXT,
        last_active_at INTEGER NOT NULL
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const path = url.pathname;
    const isWebSocket = method === 'GET' && path === '/ws';
    const { me, tabId } = getDeviceIdentity(request, isWebSocket ? url.searchParams : undefined);

    if (isWebSocket) return this.upgrade(request, me, tabId);
    if (method === 'GET' && path === '/summary') {
      const summary: SpaceSummary = {
        me, records: this.getRecordMetadata(), presence: this.getPresence(), serverTime: Date.now(),
      };
      return jsonResponse(summary);
    }
    if (method === 'GET' && path === '/records') return this.listRecords(url.searchParams.get('keys'));

    let body: Record<string, unknown> = {};
    if (method === 'POST' || method === 'PUT') {
      const parsed = await readJsonObject(request);
      if (!parsed) return errorResponse('请求正文必须是 JSON 对象', 400);
      body = parsed;
    }
    if (method === 'POST' && path === '/presence') return this.updateHttpPresence(me, tabId, body);
    if (method === 'POST' && path === '/reset') return this.resetDatabase(me, body.password);

    const recordPath = /^\/records\/([^/]+)(?:\/(revisions|restore)(?:\/([^/]+))?)?$/.exec(path);
    if (!recordPath) return errorResponse('接口不存在', 404);

    let key: string;
    try {
      key = decodeURIComponent(recordPath[1]);
    } catch {
      return errorResponse('记录键无效', 400);
    }
    if (!isValidRecordKey(key)) return errorResponse('记录键无效', 400);

    const [, , action, revisionId] = recordPath;
    if (action === 'revisions' && method === 'GET') {
      return revisionId === undefined ? this.listRevisions(key) : this.getRevision(key, revisionId);
    }
    if (action === 'restore' && method === 'POST' && revisionId === undefined) {
      return this.restoreRecord(key, me, body);
    }
    if (!action) {
      switch (method) {
        case 'GET': {
          const row = this.getRecord(key);
          return row ? jsonResponse({ record: recordFromRow(row) }) : errorResponse('记录不存在', 404);
        }
        case 'PUT':
          return this.putRecord(key, me, body);
        case 'DELETE':
          return this.deleteRecord(key, me, parseUrlVersion(url.searchParams.get('baseVersion')));
      }
    }
    return errorResponse('接口不存在', 404);
  }

  private async resetDatabase(me: DeviceIdentity, candidate: unknown): Promise<Response> {
    const password = getServerPassword(this.env);
    if (!password || !await verifyPassword(candidate, password)) return errorResponse('访问密码错误', 403);

    const resetAt = await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      this.ensureSchema();
      const at = Date.now();
      this.broadcast({ type: 'db_reset', byDevice: me.deviceId, byName: me.name, byIp: me.ipMasked, at });
      this.broadcastPresence();
      return at;
    });
    return jsonResponse({ ok: true, resetAt });
  }

  private getRecordMetadata(): RecordMeta[] {
    return this.sql.exec<SqlRow<RecordMeta>>(`SELECT ${recordColumns} FROM records ORDER BY key`).toArray();
  }

  private getRecord(key: string): RecordRow | undefined {
    return this.sql.exec<RecordRow>(
      `SELECT ${recordColumns}, payload FROM records WHERE key = ?`, key,
    ).toArray()[0];
  }

  private listRecords(keyFilter: string | null): Response {
    const keys = keyFilter ? keyFilter.split(',') : [];
    if (keys.some((key) => !isValidRecordKey(key))) return errorResponse('记录键无效', 400);
    const rows = keyFilter === null
      ? this.sql.exec<RecordRow>(`SELECT ${recordColumns}, payload FROM records ORDER BY key`)
      : this.sql.exec<RecordRow>(
        `SELECT ${recordColumns}, payload FROM records WHERE key IN (SELECT value FROM json_each(?)) ORDER BY key`,
        JSON.stringify(keys),
      );
    return jsonResponse({ records: Array.from(rows, recordFromRow) });
  }

  private conflict(row: RecordRow | undefined): Response {
    return errorResponse('conflict', 409, {
      message: '云端已有更新版本',
      current: row ? recordFromRow(row) : null,
    });
  }

  private archiveRecord(row: RecordRow): void {
    this.sql.exec(
      `INSERT INTO revisions (key, version, payload, updated_by_name, updated_by_ip, updated_at, size)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.key, row.version, row.payload, row.updatedByName, row.updatedByIp, row.updatedAt, row.size,
    );
    this.sql.exec(
      `DELETE FROM revisions WHERE key = ? AND id IN (
        SELECT id FROM revisions WHERE key = ? ORDER BY id DESC LIMIT -1 OFFSET ?
      )`, row.key, row.key, revisionLimit,
    );
  }

  private saveRecord(key: string, payload: string, size: number, version: number, me: DeviceIdentity): RecordMeta {
    const record = {
      key, version, updatedByDevice: me.deviceId, updatedByName: me.name, updatedByIp: me.ipMasked,
      updatedAt: Date.now(), size,
    };
    this.sql.exec(
      `INSERT INTO records (key, payload, version, updated_by_device, updated_by_name, updated_by_ip, updated_at, size)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, version = excluded.version,
          updated_by_device = excluded.updated_by_device, updated_by_name = excluded.updated_by_name,
          updated_by_ip = excluded.updated_by_ip, updated_at = excluded.updated_at, size = excluded.size`,
      key, payload, version, record.updatedByDevice, record.updatedByName, record.updatedByIp, record.updatedAt, size,
    );
    this.archiveRecord({ ...record, payload });
    return record;
  }

  private broadcastUpdate(record: RecordMeta): void {
    const { size, ...meta } = record;
    this.broadcast({ type: 'record_updated', ...meta });
  }

  private putRecord(key: string, me: DeviceIdentity, body: Record<string, unknown>): Response {
    const baseVersion = parseVersion(body.baseVersion);
    if (baseVersion === null || !Object.hasOwn(body, 'payload')) return errorResponse('记录更新参数无效', 400);
    const payload = JSON.stringify(body.payload);
    const size = new TextEncoder().encode(payload).byteLength;
    if (size > maxRecordSize) return errorResponse('记录大小不能超过 2 MB', 413);

    const current = this.getRecord(key);
    if ((current?.version ?? 0) !== baseVersion) return this.conflict(current);
    const record = this.ctx.storage.transactionSync(() => this.saveRecord(key, payload, size, baseVersion + 1, me));
    this.broadcastUpdate(record);
    return jsonResponse({ record });
  }

  private deleteRecord(key: string, me: DeviceIdentity, baseVersion: number | null): Response {
    if (baseVersion === null) return errorResponse('记录版本无效', 400);
    const current = this.getRecord(key);
    if ((current?.version ?? 0) !== baseVersion) return this.conflict(current);
    if (current) {
      this.ctx.storage.transactionSync(() => {
        this.archiveRecord(current);
        this.sql.exec('DELETE FROM records WHERE key = ?', key);
      });
      this.broadcast({
        type: 'record_deleted', key, version: baseVersion + 1,
        updatedByDevice: me.deviceId, updatedByName: me.name, updatedByIp: me.ipMasked, updatedAt: Date.now(),
      });
    }
    return jsonResponse({ ok: true });
  }

  private listRevisions(key: string): Response {
    const revisions = this.sql.exec<SqlRow<RevisionMeta>>(
      `SELECT ${revisionColumns} FROM revisions WHERE key = ? ORDER BY id DESC LIMIT ?`, key, revisionLimit,
    ).toArray();
    return jsonResponse({ revisions });
  }

  private findRevision(key: string, id: number): RevisionRow | undefined {
    return this.sql.exec<RevisionRow>(
      `SELECT ${revisionColumns}, payload FROM revisions WHERE key = ? AND id = ?`, key, id,
    ).toArray()[0];
  }

  private getRevision(key: string, revisionId: string): Response {
    const id = parseUrlVersion(revisionId, 1);
    if (id === null) return errorResponse('历史版本编号无效', 400);
    const row = this.findRevision(key, id);
    if (!row) return errorResponse('历史版本不存在', 404);
    const revision: RevisionDetail = { ...row, payload: JSON.parse(row.payload) };
    return jsonResponse({ revision });
  }

  private restoreRecord(key: string, me: DeviceIdentity, body: Record<string, unknown>): Response {
    const id = parseVersion(body.revisionId, 1);
    if (id === null) return errorResponse('历史版本编号无效', 400);
    const revision = this.findRevision(key, id);
    if (!revision) return errorResponse('历史版本不存在', 404);
    const { version } = this.sql.exec<{ version: number }>(
      'SELECT version FROM records WHERE key = ?', key,
    ).toArray()[0] ?? { version: 0 };
    const record = this.ctx.storage.transactionSync(() =>
      this.saveRecord(key, revision.payload, revision.size, version + 1, me));
    this.broadcastUpdate(record);
    return jsonResponse({ record: { ...record, payload: JSON.parse(revision.payload) } });
  }

  private getPresence(excludedSocket?: WebSocket): PresencePeer[] {
    const freshest = new Map<string, PresencePeer>();
    const include = (peer: PresencePeer) => {
      const previous = freshest.get(peer.deviceId);
      if (!previous || peer.lastActiveAt > previous.lastActiveAt) freshest.set(peer.deviceId, peer);
    };
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== excludedSocket && socket.readyState === WebSocket.OPEN) {
        const peer = socketPeer(socket);
        if (peer) {
          const { tabId, ...presence } = peer;
          include(presence);
        }
      }
    }
    for (const peer of this.sql.exec<SqlRow<PresencePeer>>(
      `SELECT ${presenceColumns} FROM http_presence WHERE last_active_at > ?`, Date.now() - presenceTtl,
    )) include(peer);
    return [...freshest.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  private updateHttpPresence(me: DeviceIdentity, tabId: string | null, body: Record<string, unknown>): Response {
    const activity = parseActivity(body);
    if (!activity || (body.name !== undefined && typeof body.name !== 'string')) {
      return errorResponse('在线状态参数无效', 400);
    }
    if (typeof body.name === 'string') me = { ...me, name: displayName(body.name, me.ipMasked) };

    const before = presenceSignature(this.getPresence());
    const now = Date.now();
    const expired = this.ctx.storage.transactionSync(() => {
      const removed = this.sql.exec('DELETE FROM http_presence WHERE last_active_at <= ?', now - presenceTtl);
      this.sql.exec(
        `INSERT INTO http_presence (tab_key, device_id, name, ip_masked, color, active_item_id, active_tab, last_active_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tab_key) DO UPDATE SET name = excluded.name, ip_masked = excluded.ip_masked,
            color = excluded.color, active_item_id = excluded.active_item_id,
            active_tab = excluded.active_tab, last_active_at = excluded.last_active_at`,
        JSON.stringify([me.deviceId, tabId]), me.deviceId, me.name, me.ipMasked, me.color,
        activity.activeItemId, activity.activeTab, now,
      );
      return removed.rowsWritten;
    });
    const presence = this.getPresence();
    if (expired || before !== presenceSignature(presence)) this.broadcast({ type: 'presence_update', presence });
    return jsonResponse({ me, presence, records: this.getRecordMetadata() });
  }

  private upgrade(request: Request, me: DeviceIdentity, tabId: string | null): Response {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return errorResponse('需要 WebSocket 升级', 426);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [me.deviceId]);
    const peer: SocketPeer = {
      ...me, tabId, activeItemId: null, activeTab: null, lastActiveAt: Date.now(), transport: 'ws',
    };
    server.serializeAttachment(peer);
    const presence = this.getPresence();
    server.send(JSON.stringify({ type: 'welcome', me, presence, records: this.getRecordMetadata() } satisfies WsServerEvent));
    this.broadcast({ type: 'presence_update', presence }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const peer = socketPeer(socket);
    if (!peer || typeof message !== 'string') return;

    let data: Record<string, unknown> | null;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;

    if (data.type === 'cursor') {
      const cursor = parseCursor(data);
      if (!cursor) return;
      const { deviceId, name, ipMasked, color } = peer;
      this.broadcast({ type: 'cursor', ...cursor, deviceId, name, ipMasked, color }, socket);
    } else if (data.type === 'ping') {
      socket.serializeAttachment({ ...peer, lastActiveAt: Date.now() });
      socket.send(JSON.stringify({ type: 'pong' } satisfies WsServerEvent));
    } else if (data.type === 'presence') {
      const activity = parseActivity(data);
      if (!activity || (data.name !== undefined && typeof data.name !== 'string')) return;
      const name = typeof data.name === 'string' ? displayName(data.name, peer.ipMasked) : peer.name;
      socket.serializeAttachment({
        ...peer,
        activeItemId: data.activeItemId === undefined ? peer.activeItemId : activity.activeItemId,
        activeTab: data.activeTab === undefined ? peer.activeTab : activity.activeTab,
        name,
        lastActiveAt: Date.now(),
      });
      this.broadcastPresence();
    }
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    if (code === 1004 || code === 1005 || code === 1006 || code === 1015) socket.close();
    else socket.close(code, reason);
    this.disconnect(socket);
  }

  webSocketError(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'WebSocket error');
    this.disconnect(socket);
  }

  private disconnect(socket: WebSocket): void {
    this.broadcastPresence(socket);
    const peer = socketPeer(socket);
    if (peer) {
      const { deviceId, name, ipMasked, color } = peer;
      this.broadcast({
        type: 'cursor', visible: false, deviceId, name, ipMasked, color, activeItemId: null, activeTab: null,
      }, socket);
    }
  }

  private broadcastPresence(excludedSocket?: WebSocket): void {
    this.broadcast({ type: 'presence_update', presence: this.getPresence(excludedSocket) }, excludedSocket);
  }

  private broadcast(event: WsServerEvent, skip?: WebSocket): void {
    const data = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === skip || socket.readyState !== WebSocket.OPEN) continue;
      if (event.type === 'cursor') {
        const peer = socketPeer(socket);
        if (!peer || peer.deviceId === event.deviceId) continue;
        if (event.visible) {
          const sameItem = event.activeItemId !== null && peer.activeItemId === event.activeItemId;
          const sameContext = peer.activeTab === event.activeTab
            && (event.activeTab !== 'edit' || peer.activeItemId === event.activeItemId);
          const relay = event.surface === 'page' ? sameItem : sameContext || (event.activeTab === 'edit' && sameItem);
          if (!relay) continue;
        }
      }
      try {
        socket.send(data);
      } catch {
        // A socket can disconnect between checking its state and sending.
      }
    }
  }
}
