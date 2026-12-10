import { DurableObject } from 'cloudflare:workers';
import type {
  Env, PresencePeer, RecordMeta, RemoteRecord, RevisionDetail, RevisionMeta,
  RoomInviteInfo, RoomSummary, SyncMember, WsServerEvent,
} from './types';
import {
  errorResponse, isValidRecordKey, isValidRoomId, jsonResponse, parseName,
  pickMemberColor, randomMemberId, randomToken, readJsonObject, sha256Hex,
} from './utils';

const presenceTtl = 35_000;
const lastSeenInterval = 15_000;
const maxRecordSize = 2 * 1024 * 1024;
const revisionLimit = 20;

const roomColumns = 'room_id AS roomId, room_name AS roomName, created_at AS createdAt';
const memberColumns = `member_id AS memberId, name, role, color,
  created_at AS createdAt, last_seen AS lastSeen, revoked`;
const inviteColumns = 'invite_id AS inviteId, created_at AS createdAt, use_count AS useCount, revoked';
const recordColumns = `key, version, updated_by AS updatedBy, updated_by_name AS updatedByName,
  updated_at AS updatedAt, size`;
const revisionColumns = 'id, key, version, updated_by_name AS updatedByName, updated_at AS updatedAt, size';
const presenceColumns = `member_id AS memberId, name, color, active_item_id AS activeItemId,
  active_tab AS activeTab, last_active_at AS lastActiveAt, 'http' AS transport`;

type Room = RoomSummary['room'];
type SqlRow<T> = { [Column in keyof T]: T[Column] };
type MemberRow = Omit<SyncMember, 'revoked'> & { revoked: number };
type InviteRow = Omit<RoomInviteInfo, 'revoked'> & { revoked: number };
type RecordRow = SqlRow<RecordMeta> & { payload: string };
type RevisionRow = SqlRow<RevisionMeta> & { payload: string };
type HttpPresenceRow = Omit<PresencePeer, 'transport'> & { transport: 'http' };
type Activity = Pick<PresencePeer, 'activeItemId' | 'activeTab'>;

function memberFromRow(row: MemberRow): SyncMember {
  return { ...row, revoked: row.revoked !== 0 };
}

function recordFromRow(row: RecordRow): RemoteRecord {
  return { ...row, payload: JSON.parse(row.payload) };
}

function parseVersion(value: unknown, minimum = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : null;
}

function parseUrlVersion(value: string, minimum = 0): number | null {
  return /^\d+$/.test(value) ? parseVersion(Number(value), minimum) : null;
}

function isPresenceField(value: unknown): value is string | null | undefined {
  return value == null || (typeof value === 'string' && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value));
}

function parseActivity(body: Record<string, unknown>): Activity | null {
  const { activeItemId, activeTab } = body;
  if (!isPresenceField(activeItemId) || !isPresenceField(activeTab)) return null;
  return { activeItemId: activeItemId ?? null, activeTab: activeTab ?? null };
}

function presenceSignature(presence: PresencePeer[]): string {
  return JSON.stringify(presence.map(({ memberId, activeItemId, activeTab, transport }) =>
    [memberId, activeItemId, activeTab, transport]));
}

export class SyncRoom extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          room_id TEXT NOT NULL,
          room_name TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS members (
          token_hash TEXT PRIMARY KEY,
          member_id TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          role TEXT NOT NULL,
          color TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS invites (
          token_hash TEXT PRIMARY KEY,
          invite_id TEXT UNIQUE NOT NULL,
          created_at INTEGER NOT NULL,
          use_count INTEGER NOT NULL DEFAULT 0,
          revoked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS records (
          key TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          version INTEGER NOT NULL,
          updated_by TEXT NOT NULL,
          updated_by_name TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          size INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS revisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT NOT NULL,
          version INTEGER NOT NULL,
          payload TEXT NOT NULL,
          updated_by_name TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          size INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS revisions_key_id ON revisions (key, id DESC);
        CREATE TABLE IF NOT EXISTS http_presence (
          client_id TEXT PRIMARY KEY,
          member_id TEXT NOT NULL,
          name TEXT NOT NULL,
          color TEXT NOT NULL,
          active_item_id TEXT,
          active_tab TEXT,
          last_active_at INTEGER NOT NULL
        );
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const path = url.pathname;
    if (method === 'POST' && path === '/internal/init') return this.initialize(request);

    const room = this.getRoom();
    if (!room) return errorResponse('房间不存在', 404);
    if (method === 'POST' && path === '/join') return this.joinWithInvite(request, room);
    if (method === 'POST' && path === '/invite-preview') return this.previewInvite(request, room);
    const wsRoute = method === 'GET' && path === '/ws';
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '');
    const token = bearer?.[1] ?? (wsRoute ? url.searchParams.get('token') : null);
    if (!token) return errorResponse('成员令牌无效', 401);

    const tokenHash = await sha256Hex(token);
    let member = this.getActiveMember('token_hash', tokenHash);
    if (!member) return errorResponse('成员令牌无效', 401);

    let body: Record<string, unknown> = {};
    const queryVersion = url.searchParams.get('baseVersion');
    if (method === 'POST' || method === 'PUT' || method === 'PATCH'
      || (method === 'DELETE' && path.startsWith('/records/') && queryVersion === null && request.body !== null)) {
      const parsed = await readJsonObject(request);
      // Request streaming can yield while the owner revokes this member.
      member = this.getActiveMember('token_hash', tokenHash);
      if (!member) return errorResponse('成员令牌无效', 401);
      if (!parsed) return errorResponse('请求正文必须是 JSON 对象', 400);
      body = parsed;
    }
    this.touchMember(member);

    if (wsRoute) return this.upgrade(request, member);
    if (method === 'GET' && path === '/summary') {
      const summary: RoomSummary = {
        room: this.getRoom() ?? room, me: member, members: this.getMembers(),
        records: this.getRecordMetadata(), presence: this.getPresence(),
      };
      return jsonResponse(summary);
    }
    if (method === 'GET' && path === '/records') return this.listRecords(url.searchParams.get('keys'));
    if (method === 'GET' && path === '/members') return jsonResponse({ members: this.getMembers() });
    if (method === 'POST' && path === '/members') return this.createMember(member, body);
    if (method === 'PATCH' && path === '/room') return this.renameRoom(member, body);
    if (method === 'POST' && path === '/presence') return this.updateHttpPresence(member, body);
    if (method === 'GET' && path === '/invites') return this.listInvites(member);
    if (method === 'POST' && path === '/invites') return this.createInvite(member, body);

    const invitePath = /^\/invites\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'DELETE' && invitePath) return this.revokeInvite(member, invitePath[1]);

    const memberPath = /^\/members\/([A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'DELETE' && memberPath) return this.revokeMember(member, memberPath[1]);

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
      return this.restoreRecord(key, member, body);
    }
    if (!action) {
      switch (method) {
        case 'GET': {
          const row = this.getRecord(key);
          return row ? jsonResponse({ record: recordFromRow(row) }) : errorResponse('记录不存在', 404);
        }
        case 'PUT':
          return this.putRecord(key, member, body);
        case 'DELETE': {
          const baseVersion = queryVersion === null ? parseVersion(body.baseVersion) : parseUrlVersion(queryVersion);
          return this.deleteRecord(key, member, baseVersion);
        }
      }
    }
    return errorResponse('接口不存在', 404);
  }

  private async initialize(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    const roomName = parseName(body?.roomName);
    const ownerName = parseName(body?.ownerName);
    const { roomId, token, initialInviteToken } = body ?? {};
    if (!roomName || !ownerName || typeof roomId !== 'string' || !isValidRoomId(roomId)
      || typeof token !== 'string' || !token
      || (initialInviteToken !== undefined && (typeof initialInviteToken !== 'string' || !initialInviteToken.trim()))) {
      return errorResponse('房间初始化参数无效', 400);
    }

    const tokenHash = await sha256Hex(token);
    const inviteTokenHash = initialInviteToken === undefined ? undefined : await sha256Hex(initialInviteToken);
    const result = this.ctx.storage.transactionSync(() => {
      if (this.getRoom()) return null;
      const now = Date.now();
      this.sql.exec('INSERT INTO room_meta VALUES (1, ?, ?, ?)', roomId, roomName, now);
      if (inviteTokenHash) this.insertInvite(inviteTokenHash, now);
      return this.insertMember(tokenHash, ownerName, 'owner', 0, now);
    });
    return result ? jsonResponse({ member: result }, 201) : errorResponse('房间已初始化', 409);
  }

  private getRoom(): Room | undefined {
    return this.sql.exec<Room>(`SELECT ${roomColumns} FROM room_meta WHERE id = 1`).toArray()[0];
  }

  private insertInvite(tokenHash: string, createdAt: number): RoomInviteInfo {
    const inviteId = randomMemberId();
    this.sql.exec('INSERT INTO invites (token_hash, invite_id, created_at) VALUES (?, ?, ?)', tokenHash, inviteId, createdAt);
    return { inviteId, createdAt, useCount: 0, revoked: false };
  }

  private getActiveInviteId(tokenHash: string): string | undefined {
    return this.sql.exec<{ inviteId: string }>(
      'SELECT invite_id AS inviteId FROM invites WHERE token_hash = ? AND revoked = 0', tokenHash,
    ).toArray()[0]?.inviteId;
  }

  private async joinWithInvite(request: Request, room: Room): Promise<Response> {
    const body = await readJsonObject(request);
    const name = parseName(body?.memberName);
    if (!name) return errorResponse('成员名称无效', 400);
    const inviteToken = body?.inviteToken;
    if (typeof inviteToken !== 'string' || !inviteToken.trim()) return errorResponse('缺少邀请码令牌', 400);

    const inviteTokenHash = await sha256Hex(inviteToken);
    if (!this.getActiveInviteId(inviteTokenHash)) return errorResponse('邀请码无效或已失效', 401);
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    const member = this.ctx.storage.transactionSync(() => {
      const inviteId = this.getActiveInviteId(inviteTokenHash);
      if (!inviteId) return null;
      const editor = this.insertEditor(tokenHash, name);
      this.sql.exec('UPDATE invites SET use_count = use_count + 1 WHERE invite_id = ?', inviteId);
      return editor;
    });
    if (!member) return errorResponse('邀请码无效或已失效', 401);
    return jsonResponse({ roomId: room.roomId, roomName: this.getRoom()?.roomName ?? room.roomName, token, member }, 201);
  }

  private async previewInvite(request: Request, room: Room): Promise<Response> {
    const body = await readJsonObject(request);
    const inviteToken = body?.inviteToken;
    if (typeof inviteToken !== 'string' || !inviteToken.trim() || !this.getActiveInviteId(await sha256Hex(inviteToken))) {
      return errorResponse('邀请码无效或已失效', 401);
    }

    const { tagTrees, itemTrees, templates, itemConfigCount, totalRecords } = this.sql.exec<{
      tagTrees: number; itemTrees: number; templates: number; itemConfigCount: number; totalRecords: number;
    }>(`SELECT COUNT(*) FILTER (WHERE key = 'tagTree') AS tagTrees,
      COUNT(*) FILTER (WHERE key = 'itemTree') AS itemTrees,
      COUNT(*) FILTER (WHERE key = 'globalTemplates') AS templates,
      COUNT(*) FILTER (WHERE key LIKE 'item:%') AS itemConfigCount,
      COUNT(*) AS totalRecords FROM records`).one();
    const { count: activeMemberCount } = this.sql.exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM members WHERE revoked = 0',
    ).one();
    return jsonResponse({
      room: this.getRoom() ?? room,
      remoteStats: { hasTagTree: tagTrees > 0, hasItemTree: itemTrees > 0, hasTemplates: templates > 0, itemConfigCount, totalRecords },
      activeMemberCount,
    });
  }

  private listInvites(member: SyncMember): Response {
    if (member.role !== 'owner') return errorResponse('仅房主可以管理邀请码', 403);
    const invites = this.sql.exec<InviteRow>(
      `SELECT ${inviteColumns} FROM invites ORDER BY created_at DESC, rowid DESC`,
    ).toArray().map(row => ({ ...row, revoked: row.revoked !== 0 }));
    return jsonResponse({ invites });
  }

  private async createInvite(member: SyncMember, body: Record<string, unknown>): Promise<Response> {
    if (member.role !== 'owner') return errorResponse('仅房主可以管理邀请码', 403);
    if (body.rotate !== undefined && typeof body.rotate !== 'boolean') return errorResponse('邀请码参数无效', 400);
    const inviteToken = randomToken();
    const tokenHash = await sha256Hex(inviteToken);
    const invite = this.ctx.storage.transactionSync(() => {
      if (body.rotate === true) this.sql.exec('UPDATE invites SET revoked = 1 WHERE revoked = 0');
      return this.insertInvite(tokenHash, Date.now());
    });
    return jsonResponse({ invite, inviteToken }, 201);
  }

  private revokeInvite(member: SyncMember, inviteId: string): Response {
    if (member.role !== 'owner') return errorResponse('仅房主可以管理邀请码', 403);
    this.sql.exec('UPDATE invites SET revoked = 1 WHERE invite_id = ?', inviteId);
    return jsonResponse({ ok: true });
  }

  private getActiveMember(column: 'token_hash' | 'member_id', value: string): SyncMember | undefined {
    const row = this.sql.exec<MemberRow>(
      `SELECT ${memberColumns} FROM members WHERE ${column} = ? AND revoked = 0`, value,
    ).toArray()[0];
    return row && memberFromRow(row);
  }

  private touchMember(member: SyncMember): void {
    const now = Date.now();
    if (now - member.lastSeen > lastSeenInterval) {
      this.sql.exec('UPDATE members SET last_seen = ? WHERE member_id = ?', now, member.memberId);
      member.lastSeen = now;
    }
  }

  private getMembers(): SyncMember[] {
    return this.sql.exec<MemberRow>(
      `SELECT ${memberColumns} FROM members ORDER BY created_at, member_id`,
    ).toArray().map(memberFromRow);
  }

  private insertMember(tokenHash: string, name: string, role: SyncMember['role'], index: number, now: number): SyncMember {
    const memberId = randomMemberId();
    const color = pickMemberColor(index);
    this.sql.exec(
      'INSERT INTO members (token_hash, member_id, name, role, color, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
      tokenHash, memberId, name, role, color, now, now,
    );
    return { memberId, name, role, color, createdAt: now, lastSeen: now, revoked: false };
  }

  private async createMember(member: SyncMember, body: Record<string, unknown>): Promise<Response> {
    if (member.role !== 'owner') return errorResponse('仅房主可以添加成员', 403);
    const name = parseName(body.name);
    if (!name) return errorResponse('成员名称无效', 400);
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    return jsonResponse({ member: this.insertEditor(tokenHash, name), token }, 201);
  }

  private insertEditor(tokenHash: string, name: string): SyncMember {
    const { count } = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM members').one();
    return this.insertMember(tokenHash, name, 'editor', count, Date.now());
  }

  private revokeMember(member: SyncMember, memberId: string): Response {
    if (member.role !== 'owner') return errorResponse('仅房主可以撤销成员', 403);
    if (member.memberId === memberId) return errorResponse('不能撤销自己的权限', 400);

    const exists = this.ctx.storage.transactionSync(() => {
      const result = this.sql.exec('UPDATE members SET revoked = 1 WHERE member_id = ?', memberId);
      if (result.rowsWritten === 0) return false;
      this.sql.exec('DELETE FROM http_presence WHERE member_id = ?', memberId);
      return true;
    });
    if (!exists) return errorResponse('成员不存在', 404);
    for (const socket of this.ctx.getWebSockets(memberId)) {
      if (socket.readyState === WebSocket.OPEN) socket.close(4003, 'Member revoked');
    }
    this.broadcastPresence(undefined, memberId);
    return jsonResponse({ ok: true });
  }

  private renameRoom(member: SyncMember, body: Record<string, unknown>): Response {
    if (member.role !== 'owner') return errorResponse('仅房主可以重命名房间', 403);
    const roomName = parseName(body.roomName);
    if (!roomName) return errorResponse('房间名称无效', 400);
    const room = this.sql.exec<Room>(
      `UPDATE room_meta SET room_name = ? WHERE id = 1 RETURNING ${roomColumns}`, roomName,
    ).one();
    return jsonResponse({ room });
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
    const keys = keyFilter === null || keyFilter === '' ? [] : keyFilter.split(',');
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
      `INSERT INTO revisions (key, version, payload, updated_by_name, updated_at, size)
        VALUES (?, ?, ?, ?, ?, ?)`,
      row.key, row.version, row.payload, row.updatedByName, row.updatedAt, row.size,
    );
    this.sql.exec(
      `DELETE FROM revisions WHERE key = ? AND id IN (
        SELECT id FROM revisions WHERE key = ? ORDER BY id DESC LIMIT -1 OFFSET ?
      )`, row.key, row.key, revisionLimit,
    );
  }

  private saveRecord(key: string, payload: string, size: number, version: number, member: SyncMember): RecordMeta {
    const record = {
      key, version, updatedBy: member.memberId, updatedByName: member.name, updatedAt: Date.now(), size,
    };
    this.sql.exec(
      `INSERT INTO records (key, payload, version, updated_by, updated_by_name, updated_at, size)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, version = excluded.version,
          updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name,
          updated_at = excluded.updated_at, size = excluded.size`,
      key, payload, version, record.updatedBy, record.updatedByName, record.updatedAt, size,
    );
    this.archiveRecord({ ...record, payload });
    return record;
  }

  private broadcastRecord(type: 'record_updated' | 'record_deleted', record: Omit<RecordMeta, 'size'>): void {
    const { key, version, updatedBy, updatedByName, updatedAt } = record;
    this.broadcast({ type, key, version, updatedBy, updatedByName, updatedAt });
  }

  private putRecord(key: string, member: SyncMember, body: Record<string, unknown>): Response {
    const baseVersion = parseVersion(body.baseVersion);
    if (baseVersion === null || !Object.hasOwn(body, 'payload')) return errorResponse('记录更新参数无效', 400);
    const payload = JSON.stringify(body.payload);
    const size = new TextEncoder().encode(payload).byteLength;
    if (size > maxRecordSize) return errorResponse('记录大小不能超过 2 MB', 413);

    const current = this.getRecord(key);
    if ((current?.version ?? 0) !== baseVersion) return this.conflict(current);
    const record = this.ctx.storage.transactionSync(() => this.saveRecord(key, payload, size, baseVersion + 1, member));
    this.broadcastRecord('record_updated', record);
    return jsonResponse({ record });
  }

  private deleteRecord(key: string, member: SyncMember, baseVersion: number | null): Response {
    if (baseVersion === null) return errorResponse('记录版本无效', 400);
    const current = this.getRecord(key);
    if ((current?.version ?? 0) !== baseVersion) return this.conflict(current);
    if (current) {
      this.ctx.storage.transactionSync(() => {
        this.archiveRecord(current);
        this.sql.exec('DELETE FROM records WHERE key = ?', key);
      });
      this.broadcastRecord('record_deleted', {
        key, version: baseVersion + 1, updatedBy: member.memberId,
        updatedByName: member.name, updatedAt: Date.now(),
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

  private restoreRecord(key: string, member: SyncMember, body: Record<string, unknown>): Response {
    const id = parseVersion(body.revisionId, 1);
    if (id === null) return errorResponse('历史版本编号无效', 400);
    const revision = this.findRevision(key, id);
    if (!revision) return errorResponse('历史版本不存在', 404);
    const { version } = this.sql.exec<{ version: number }>(
      'SELECT version FROM records WHERE key = ?', key,
    ).toArray()[0] ?? { version: 0 };
    const record = this.ctx.storage.transactionSync(() =>
      this.saveRecord(key, revision.payload, revision.size, version + 1, member));
    this.broadcastRecord('record_updated', record);
    return jsonResponse({ record: { ...record, payload: JSON.parse(revision.payload) } });
  }

  private getPresence(excludedSocket?: WebSocket, excludedMemberId?: string): PresencePeer[] {
    const freshest = new Map<string, PresencePeer>();
    const include = (peer: PresencePeer) => {
      const previous = freshest.get(peer.memberId);
      if (peer.memberId !== excludedMemberId && (!previous || peer.lastActiveAt > previous.lastActiveAt)) {
        freshest.set(peer.memberId, peer);
      }
    };
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== excludedSocket && socket.readyState === WebSocket.OPEN) {
        const peer = socket.deserializeAttachment() as PresencePeer | null;
        if (peer) include(peer);
      }
    }
    for (const peer of this.sql.exec<HttpPresenceRow>(
      `SELECT ${presenceColumns} FROM http_presence WHERE last_active_at > ?`, Date.now() - presenceTtl,
    )) include(peer);
    return [...freshest.values()].sort((a, b) => a.memberId.localeCompare(b.memberId));
  }

  private updateHttpPresence(member: SyncMember, body: Record<string, unknown>): Response {
    const { clientId } = body;
    const activity = parseActivity(body);
    if (!activity || (clientId !== undefined && (typeof clientId !== 'string' || !clientId || clientId.length > 128))) {
      return errorResponse('在线状态参数无效', 400);
    }
    const before = presenceSignature(this.getPresence());
    const now = Date.now();
    const expired = this.ctx.storage.transactionSync(() => {
      const removed = this.sql.exec('DELETE FROM http_presence WHERE last_active_at <= ?', now - presenceTtl);
      this.sql.exec(
        `INSERT INTO http_presence VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET active_item_id = excluded.active_item_id,
            active_tab = excluded.active_tab, last_active_at = excluded.last_active_at`,
        JSON.stringify([member.memberId, clientId ?? null]), member.memberId, member.name, member.color,
        activity.activeItemId, activity.activeTab, now,
      );
      return removed.rowsWritten;
    });
    const presence = this.getPresence();
    if (expired || before !== presenceSignature(presence)) this.broadcast({ type: 'presence_update', presence });
    return jsonResponse({ presence, records: this.getRecordMetadata() });
  }

  private upgrade(request: Request, member: SyncMember): Response {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return errorResponse('需要 WebSocket 升级', 426);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [member.memberId]);
    const peer: PresencePeer = {
      memberId: member.memberId, name: member.name, color: member.color,
      activeItemId: null, activeTab: null, lastActiveAt: Date.now(), transport: 'ws',
    };
    server.serializeAttachment(peer);
    const presence = this.getPresence();
    server.send(JSON.stringify({ type: 'welcome', presence, records: this.getRecordMetadata() } satisfies WsServerEvent));
    this.broadcast({ type: 'presence_update', presence }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    const peer = socket.deserializeAttachment() as PresencePeer | null;
    const member = peer && this.getActiveMember('member_id', peer.memberId);
    if (!peer || !member) {
      socket.close(4003, 'Member revoked');
      return;
    }
    if (typeof message !== 'string') return;
    let data: Record<string, unknown> | null;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (!data || typeof data !== 'object') return;
    this.touchMember(member);

    if (data.type === 'ping') {
      const before = presenceSignature(this.getPresence());
      socket.serializeAttachment({ ...peer, lastActiveAt: Date.now() });
      socket.send(JSON.stringify({ type: 'pong' } satisfies WsServerEvent));
      const presence = this.getPresence();
      if (before !== presenceSignature(presence)) this.broadcast({ type: 'presence_update', presence });
    } else if (data.type === 'presence') {
      const activity = parseActivity(data);
      if (!activity) return;
      socket.serializeAttachment({ ...peer, ...activity, lastActiveAt: Date.now() });
      this.broadcastPresence();
    }
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    // The configured compatibility date requires completing the close handshake.
    if (code === 1004 || code === 1005 || code === 1006 || code === 1015) socket.close();
    else socket.close(code, reason);
    this.broadcastPresence(socket);
  }

  webSocketError(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'WebSocket error');
    this.broadcastPresence(socket);
  }

  private broadcastPresence(excludedSocket?: WebSocket, excludedMemberId?: string): void {
    this.broadcast({ type: 'presence_update', presence: this.getPresence(excludedSocket, excludedMemberId) }, excludedSocket);
  }

  private broadcast(event: WsServerEvent, skip?: WebSocket): void {
    const data = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === skip || socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(data);
      } catch {
        // A disconnected peer must not prevent delivery to other sockets.
      }
    }
  }
}
