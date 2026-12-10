import { GM_addValueChangeListener, GM_deleteValue, GM_getValue, GM_setValue } from '$';
import { reactive } from 'vue';
import type { GlobalTemplateConfig, ItemData, NodeTree, SingleItemConfig, TagData } from '../../config-types';
import { ConfigStorage } from '../ConfigStorage';
import { mergeItemConfig, mergeNodeTree, mergeTemplates } from '../configMerge';
import { CloudSyncClient, CloudSyncError, invalidTokenMessage } from './CloudSyncClient';
import {
  encodeInviteCode, isItemRecordKey, normalizeServerUrl, sharedRecordKeys,
  type CloudBaseStore, type ConnectRoomParams, type CreateAndConnectParams, type CreateRoomInviteResult,
  type InitialSyncStrategy, type InspectInviteParams, type InvitePreviewResult, type JoinWithInviteParams,
  type PresencePeer, type RecordMeta, type RemoteRecord, type RoomInspectResult, type RoomInviteInfo,
  type RoomSummary, type SyncConfig, type SyncMember, type SyncState,
  type WsClientMessage, type WsServerEvent
} from './types';

const configKey = 'booth-enhancer-cloud-sync-v1';
const cloudBaseKey = 'booth-enhancer-cloud-base-v1';
const autoPushDelay = 1200;
const httpPollInterval = 8000;
const heartbeatInterval = 20_000;
const maxWriteAttempts = 3;

type LocalRecord = NonNullable<ReturnType<ConfigStorage['getSyncableRecord']>>;
type Timer = ReturnType<typeof setTimeout>;

interface Session {
  config: SyncConfig;
  client: CloudSyncClient;
  base: CloudBaseStore;
  revoked: boolean;
}

interface StoredBase {
  serverUrl: string;
  roomId: string;
  records: CloudBaseStore;
}

function readStored<T>(key: string): T | null {
  try {
    const value = GM_getValue(key, null);
    return typeof value === 'string' ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergePayload(key: string, base: LocalRecord | undefined, local: LocalRecord, remote: LocalRecord): LocalRecord {
  if (same(local, remote)) return local;
  if (key === 'globalTemplates') {
    return mergeTemplates(base as GlobalTemplateConfig | undefined, local as GlobalTemplateConfig, remote as GlobalTemplateConfig);
  }
  if (isItemRecordKey(key)) {
    return mergeItemConfig(base as SingleItemConfig | undefined, local as SingleItemConfig, remote as SingleItemConfig);
  }
  return key === 'tagTree'
    ? mergeNodeTree(base as NodeTree<TagData> | undefined, local as NodeTree<TagData>, remote as NodeTree<TagData>)
    : mergeNodeTree(base as NodeTree<ItemData> | undefined, local as NodeTree<ItemData>, remote as NodeTree<ItemData>);
}

function sameRoom(a: Pick<SyncConfig, 'serverUrl' | 'roomId'>, b: Pick<SyncConfig, 'serverUrl' | 'roomId'>): boolean {
  return a.serverUrl === b.serverUrl && a.roomId === b.roomId;
}

export class CloudSyncManager {
  private static instance: CloudSyncManager | undefined;

  readonly state = reactive<SyncState>({
    configured: false,
    config: null,
    status: 'disconnected',
    transport: 'none',
    error: null,
    lastSyncAt: null,
    syncingKeys: [],
    me: null,
    members: [],
    presence: [],
    remoteRecords: [],
    lastRemoteUpdate: null
  });

  private readonly storage = ConfigStorage.getInstance();
  private readonly clientId = crypto.randomUUID();
  private session: Session | null = null;
  private generation = 0;
  private started = false;
  private activeItemId: string | null = null;
  private activeTab: string | null = null;
  private unsubscribeSave: (() => void) | null = null;
  private operation: Promise<unknown> = Promise.resolve();
  private syncJob: Promise<void> | null = null;
  private syncRequested = false;
  private manualSyncRequested = false;
  private pushTimer: Timer | undefined;
  private transportGeneration = 0;
  private transportTimer: Timer | undefined;
  private socket: WebSocket | null = null;
  private socketDrops = 0;
  private httpPolling = false;
  private httpPollPending = false;

  private constructor() {
    this.loadConfig();
    GM_addValueChangeListener(configKey, (_key, _previous, _value, remote) => {
      if (remote) this.loadConfig();
    });
  }

  static getInstance(): CloudSyncManager {
    return this.instance ??= new CloudSyncManager();
  }

  private loadConfig(): void {
    const config = readStored<SyncConfig>(configKey);
    if (this.session && config && sameRoom(this.session.config, config) && this.session.config.token === config.token) {
      const autoSyncEnabled = config.autoSync && !this.session.config.autoSync;
      this.session.config = config;
      this.state.config = config;
      if (!config.enabled) {
        this.stopTransport();
        this.clearPushTimer();
        this.state.status = 'disconnected';
      } else if (this.started && this.state.transport === 'none' && this.state.status === 'disconnected') {
        this.startTransport();
      }
      if (autoSyncEnabled) this.schedulePush();
      return;
    }
    this.generation++;
    let session: Session | null = null;
    if (config?.serverUrl && config.roomId && config.token) {
      try {
        const client = new CloudSyncClient(config);
        session = { config, client, base: this.readBase(config), revoked: false };
      } catch {
        // A malformed stored connection can be replaced by connecting again.
      }
    }
    this.setSession(session);
  }

  private readBase(config: SyncConfig): CloudBaseStore {
    const base = readStored<StoredBase>(cloudBaseKey);
    return base && sameRoom(base, config) ? base.records ?? {} : {};
  }

  private writeBase(config: SyncConfig, records: CloudBaseStore): void {
    const { serverUrl, roomId } = config;
    GM_setValue(cloudBaseKey, JSON.stringify({ serverUrl, roomId, records }));
  }

  private setSession(session: Session | null, summary?: RoomSummary): void {
    this.stopTransport();
    this.clearPushTimer();
    this.syncRequested = false;
    this.manualSyncRequested = false;
    this.session = session;
    this.state.config = session?.config ?? null;
    this.state.configured = session !== null;
    this.state.status = 'disconnected';
    this.state.error = null;
    this.state.lastSyncAt = null;
    this.state.syncingKeys = [];
    this.state.me = null;
    this.state.members = [];
    this.state.presence = [];
    this.state.remoteRecords = [];
    this.state.lastRemoteUpdate = null;
    if (session && summary) this.applySummary(session, summary);
    if (this.started) this.startTransport();
  }

  private commitConnection(session: Session, summary: RoomSummary): void {
    this.writeBase(session.config, session.base);
    this.writeConfig(session.config);
    this.generation++;
    this.setSession(session, summary);
    this.activate();
    this.state.lastSyncAt = Date.now();
  }

  private writeConfig(config: SyncConfig): void {
    GM_setValue(configKey, JSON.stringify(config));
  }

  private createSession(client: CloudSyncClient, room: RoomSummary['room'], me: SyncMember, token: string, autoSync: boolean): Session {
    const config: SyncConfig = {
      enabled: true,
      autoSync,
      serverUrl: client.serverUrl,
      roomId: room.roomId,
      roomName: room.roomName,
      token,
      memberId: me.memberId,
      memberName: me.name,
      role: me.role,
      color: me.color
    };
    return { config, client, base: {}, revoked: false };
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operation.then(work);
    this.operation = result.catch(() => undefined);
    return result;
  }

  private ensureGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('同步连接已更改，请重试。');
  }

  private requireSession(): Session {
    if (this.session?.revoked) throw new CloudSyncError(401, invalidTokenMessage);
    if (!this.session?.config.enabled) throw new Error('请先连接云同步房间。');
    return this.session;
  }

  private ensureSession(session: Session): void {
    if (session !== this.session) throw new Error('同步连接已更改，请重试。');
    this.requireSession();
  }

  private reportError(session: Session, error: unknown): void {
    if (session !== this.session) return;
    if (error instanceof CloudSyncError && error.status === 401) {
      session.revoked = true;
      this.stopTransport();
      this.clearPushTimer();
      this.state.presence = [];
      this.state.error = invalidTokenMessage;
    } else if (!session.revoked) {
      this.state.error = error instanceof Error ? error.message : '云同步失败，请重试。';
    }
    this.state.status = 'error';
  }

  start(activeItemId: string | null, activeTab: string): void {
    this.updateActivity(activeItemId, activeTab);
    this.activate();
  }

  private activate(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribeSave = this.storage.onLocalSave(keys => {
      if (keys.some(key => isItemRecordKey(key) || sharedRecordKeys.some(shared => shared === key))) {
        this.schedulePush();
      }
    });
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.startTransport();
  }

  stop(): void {
    this.started = false;
    this.unsubscribeSave?.();
    this.unsubscribeSave = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.stopTransport();
    this.clearPushTimer();
    this.syncRequested = this.manualSyncRequested;
    this.state.presence = [];
    if (this.state.status !== 'error') this.state.status = 'disconnected';
  }

  updateActivity(activeItemId: string | null, activeTab: string): void {
    if (this.activeItemId === activeItemId && this.activeTab === activeTab) return;
    this.activeItemId = activeItemId;
    this.activeTab = activeTab;
    if (this.state.transport === 'ws') this.sendActivity();
    if (this.session && this.state.transport === 'http') this.scheduleHttpPoll(this.session, 0);
  }

  async inspectRoom(params: ConnectRoomParams): Promise<RoomInspectResult> {
    const { serverUrl, roomId, token } = params;
    const summary = await CloudSyncClient.getSummaryFor(serverUrl, roomId, token);
    const keys = new Set(summary.records.map(record => record.key));
    return {
      summary,
      remoteStats: {
        hasTagTree: keys.has('tagTree'),
        hasItemTree: keys.has('itemTree'),
        hasTemplates: keys.has('globalTemplates'),
        itemConfigCount: summary.records.filter(record => isItemRecordKey(record.key)).length,
        totalRecords: summary.records.length
      },
      localStats: this.storage.getLocalDataStats()
    };
  }

  async inspectInvite({ serverUrl, roomId, inviteToken }: InspectInviteParams): Promise<InvitePreviewResult> {
    const preview = await CloudSyncClient.previewInvite(serverUrl, roomId, inviteToken);
    return { ...preview, localStats: this.storage.getLocalDataStats() };
  }

  async joinWithInviteAndConnect(params: JoinWithInviteParams, strategy: InitialSyncStrategy): Promise<void> {
    const generation = this.generation;
    const { serverUrl, roomId, inviteToken, memberName, autoSync } = params;
    const { token } = await CloudSyncClient.joinWithInvite(serverUrl, roomId, inviteToken, memberName);
    this.ensureGeneration(generation);
    await this.connectWithStrategy({ serverUrl, roomId, token, autoSync }, strategy);
  }

  createRoomAndConnect(params: CreateAndConnectParams): Promise<{ inviteCode: string; ownerCode: string }> {
    const generation = this.generation;
    return this.enqueue(async () => {
      this.ensureGeneration(generation);
      const serverUrl = normalizeServerUrl(params.serverUrl);
      const result = await CloudSyncClient.createRoom(serverUrl, params);
      this.ensureGeneration(generation);
      const client = new CloudSyncClient({ serverUrl, roomId: result.roomId, token: result.token });
      const room = { roomId: result.roomId, roomName: result.roomName, createdAt: result.member.createdAt };
      const summary: RoomSummary = { room, me: result.member, members: [result.member], records: [], presence: [] };
      const session = this.createSession(client, room, result.member, result.token, params.autoSync ?? true);
      this.storage.flushNow();
      const keys = this.storage.listSyncableKeys().filter(key => this.storage.hasSyncableData(key));
      if (params.pushLocal === false) {
        for (const key of keys) {
          session.base[key] = { version: 0, snapshot: JSON.stringify(this.storage.getSyncableRecord(key)) };
        }
      }
      this.commitConnection(session, summary);
      if (params.pushLocal !== false) {
        try {
          for (const key of keys) await this.pushRecord(session, key, () => this.ensureSession(session));
        } catch (error) {
          this.reportError(session, error);
        }
      }
      this.ensureSession(session);
      return { inviteCode: result.inviteCode, ownerCode: result.ownerCode };
    });
  }

  connectWithStrategy(params: ConnectRoomParams, strategy: InitialSyncStrategy): Promise<void> {
    const generation = this.generation;
    return this.enqueue(async () => {
      const check = () => this.ensureGeneration(generation);
      check();
      const client = new CloudSyncClient(params);
      const summary = await client.getSummary();
      const incoming = await client.getRecords();
      check();
      const session = this.createSession(client, summary.room, summary.me, params.token, params.autoSync ?? true);
      const remote = new Map(incoming.map(record => [record.key, record]));
      const payloads = new Map(incoming.map(record => [
        record.key, this.storage.normalizeCloudRecord(record.key, record.payload)
      ]));
      if (strategy !== 'push') this.storage.backupBeforeCloudSync();
      else this.storage.flushNow();
      // A failed switch must never upload partially applied data to the previous room.
      if (this.session?.config.enabled && !sameRoom(this.session.config, session.config)) {
        this.updateConfig(this.session, { enabled: false });
        this.stopTransport();
        this.clearPushTimer();
        this.state.status = 'disconnected';
      }
      const keys = new Set([...this.storage.listSyncableKeys(), ...remote.keys()]);
      const metadata = new Map(incoming.map(({ payload: _payload, ...record }) => [record.key, record]));
      for (const key of keys) {
        check();
        const record = remote.get(key);
        const payload = payloads.get(key);
        if (strategy === 'pull') {
          if (payload === undefined) this.storage.deleteCloudRecord(key);
          else this.storage.applyCloudRecord(key, payload);
          this.setBase(session, key, record, payload);
        } else if (strategy === 'merge') {
          if (record && payload) this.integrateRemote(session, key, record, payload);
          if (this.isDirty(session, key)) {
            const updated = await this.pushRecord(session, key, check);
            if (updated) metadata.set(key, updated);
            else metadata.delete(key);
          }
        } else if (this.storage.hasSyncableData(key)) {
          this.setBase(session, key, record, payload);
          const updated = await this.pushRecord(session, key, check);
          if (updated) metadata.set(key, updated);
          else metadata.delete(key);
        }
      }
      check();
      this.commitConnection(session, { ...summary, records: [...metadata.values()] });
    });
  }

  syncNow(): Promise<void> {
    try {
      this.requireSession();
      return this.requestSync(true);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private requestSync(manual = false): Promise<void> {
    this.syncRequested = true;
    this.manualSyncRequested ||= manual;
    if (this.syncJob) return this.syncJob;
    this.syncJob = this.enqueue(async () => {
      try {
        while (this.syncRequested) {
          this.syncRequested = false;
          const forcePush = this.manualSyncRequested;
          this.manualSyncRequested = false;
          const session = this.session;
          if (!session?.config.enabled || session.revoked) return;
          try {
            await this.syncSession(session, forcePush);
          } catch (error) {
            if (session !== this.session || !session.config.enabled) continue;
            this.reportError(session, error);
            throw error;
          } finally {
            if (session === this.session) this.state.syncingKeys = [];
          }
        }
      } finally {
        this.syncJob = null;
      }
    });
    return this.syncJob;
  }

  private async syncSession(session: Session, forcePush: boolean): Promise<void> {
    this.state.status = 'syncing';
    session.base = this.readBase(session.config);
    this.storage.flushNow();
    const summary = await session.client.getSummary();
    this.ensureSession(session);
    this.applySummary(session, summary);
    const metadata = new Map(summary.records.map(record => [record.key, record]));
    const changed = summary.records.filter(record => {
      const base = session.base[record.key];
      return base?.version !== record.version || base.updatedAt !== record.updatedAt;
    }).map(record => record.key);
    const removed = Object.keys(session.base).filter(key => session.base[key].version > 0 && !metadata.has(key));
    this.state.syncingKeys = [...changed, ...removed];
    const incoming = new Map((await session.client.getRecords(changed)).map(record => [record.key, record]));
    this.ensureSession(session);
    // Another tab may have applied a newer snapshot while these requests were in flight.
    if (!same(session.base, this.readBase(session.config))) {
      this.syncRequested = true;
      this.manualSyncRequested ||= forcePush;
      return;
    }
    this.storage.flushNow();
    for (const key of [...changed, ...removed]) {
      const record = incoming.get(key);
      this.integrateRemote(session, key, record);
      this.updateMetadata(key, record);
    }

    if (forcePush || this.started && session.config.autoSync) {
      const keys = new Set([...this.storage.listSyncableKeys(), ...Object.keys(session.base)]);
      for (const key of keys) {
        if (!forcePush && (!this.started || !session.config.autoSync)) break;
        if (!this.isDirty(session, key)) continue;
        this.state.syncingKeys = [key];
        await this.pushRecord(session, key, () => this.ensureSession(session));
      }
    }
    this.ensureSession(session);
    this.state.error = null;
    this.state.lastSyncAt = Date.now();
    this.state.status = this.started || this.state.transport !== 'none' ? 'connected' : 'disconnected';
  }

  private setBase(session: Session, key: string, record?: RecordMeta, payload?: LocalRecord): void {
    if (record && payload) {
      session.base[key] = { version: record.version, updatedAt: record.updatedAt, snapshot: JSON.stringify(payload) };
    } else {
      delete session.base[key];
    }
    if (session === this.session) {
      const stored = this.readBase(session.config);
      const entry = session.base[key];
      if (entry) stored[key] = entry;
      else delete stored[key];
      this.writeBase(session.config, stored);
    }
  }

  private integrateRemote(session: Session, key: string, record?: RemoteRecord, normalized?: LocalRecord): void {
    const local = this.storage.getSyncableRecord(key);
    const base = session.base[key];
    const clean = base && JSON.stringify(local) === base.snapshot;
    if (record) {
      const remote = normalized ?? this.storage.normalizeCloudRecord(key, record.payload);
      if (clean || !base?.version && !this.storage.hasSyncableData(key)) {
        if (!same(local, remote)) this.storage.applyCloudRecord(key, remote);
      } else if (local !== undefined) {
        const ancestor = base?.version ? JSON.parse(base.snapshot) as LocalRecord : undefined;
        const merged = mergePayload(key, ancestor, local, remote);
        if (!same(local, merged)) this.storage.applyCloudRecord(key, merged);
      }
      this.setBase(session, key, record, remote);
    } else if (base?.version) {
      if (clean) this.storage.deleteCloudRecord(key);
      this.setBase(session, key);
    }
  }

  private isDirty(session: Session, key: string): boolean {
    const base = session.base[key];
    const local = this.storage.getSyncableRecord(key);
    if (!base) return this.storage.hasSyncableData(key);
    if (!base.version && local === undefined) return false;
    return JSON.stringify(local) !== base.snapshot;
  }

  private async pushRecord(session: Session, key: string, check: () => void): Promise<RecordMeta | undefined> {
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      check();
      const payload = this.storage.getSyncableRecord(key);
      const baseVersion = session.base[key]?.version ?? 0;
      if (payload === undefined && baseVersion === 0) return;
      // Keep the exact submitted snapshot even if the reactive payload changes during the request.
      const submitted: LocalRecord | undefined = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
      const result = submitted === undefined
        ? await session.client.deleteRecord(key, baseVersion)
        : await session.client.putRecord(key, submitted, baseVersion);
      check();
      if (result.ok) {
        const { record } = result;
        this.setBase(session, key, record, submitted);
        if (session === this.session) this.updateMetadata(key, record);
        return record;
      }
      const record = result.current ?? undefined;
      this.storage.flushNow();
      this.integrateRemote(session, key, record);
      if (session === this.session) this.updateMetadata(key, record);
      if (!this.isDirty(session, key)) return record;
    }
    throw new CloudSyncError(409, `云端记录 ${key} 多次更新，请稍后重试。`);
  }

  private applySummary(session: Session, summary: RoomSummary): void {
    this.state.me = summary.me;
    this.state.members = summary.members;
    this.state.presence = summary.presence;
    this.state.remoteRecords = summary.records;
    if (session.config.roomName !== summary.room.roomName) {
      this.updateConfig(session, { roomName: summary.room.roomName });
    }
  }

  private updateMetadata(key: string, record?: RecordMeta): void {
    const records = this.state.remoteRecords.filter(entry => entry.key !== key);
    if (record) {
      const { version, updatedBy, updatedByName, updatedAt, size } = record;
      records.push({ key, version, updatedBy, updatedByName, updatedAt, size });
    }
    this.state.remoteRecords = records.sort((a, b) => a.key.localeCompare(b.key));
  }

  private schedulePush(): void {
    const { session } = this;
    if (!this.started || !session?.config.enabled || session.revoked || !session.config.autoSync) return;
    this.clearPushTimer();
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      if (session === this.session && session.config.autoSync) this.backgroundSync();
    }, autoPushDelay);
  }

  private clearPushTimer(): void {
    clearTimeout(this.pushTimer);
    this.pushTimer = undefined;
  }

  private backgroundSync(): void {
    void this.requestSync().catch(() => { /* The sync state exposes the error. */ });
  }

  private startTransport(): void {
    const { session } = this;
    if (!session?.config.enabled || session.revoked) return;
    this.socketDrops = 0;
    this.openSocket(session);
  }

  private stopTransport(): void {
    this.transportGeneration++;
    clearTimeout(this.transportTimer);
    this.transportTimer = undefined;
    this.httpPolling = false;
    this.httpPollPending = false;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.state.transport = 'none';
  }

  private openSocket(session: Session): void {
    const generation = ++this.transportGeneration;
    const current = () => generation === this.transportGeneration && session === this.session;
    if (this.state.status !== 'syncing') this.state.status = 'connecting';
    const socket = session.client.openWebSocket(this.clientId, {
      onOpen: connection => {
        if (!current()) return;
        this.socket = connection;
        this.state.transport = 'ws';
        this.sendActivity();
        const heartbeat = () => {
          if (!current()) return;
          this.sendSocket({ type: 'ping' });
          this.transportTimer = setTimeout(heartbeat, heartbeatInterval);
        };
        this.transportTimer = setTimeout(heartbeat, heartbeatInterval);
      },
      onMessage: event => {
        if (current()) this.onSocketMessage(session, event);
      },
      onClose: code => {
        if (!current()) return;
        if (code === 4003) {
          this.reportError(session, new CloudSyncError(401, invalidTokenMessage));
        } else if (++this.socketDrops >= 2) {
          this.startHttp(session);
        } else {
          this.stopTransport();
          this.state.status = 'connecting';
          this.transportTimer = setTimeout(() => this.openSocket(session), 1000);
        }
      },
      onOpenFailure: () => {
        if (current()) this.startHttp(session);
      }
    });
    if (current()) this.socket = socket;
  }

  private onSocketMessage(session: Session, event: WsServerEvent): void {
    switch (event.type) {
      case 'welcome':
        this.state.remoteRecords = event.records;
        this.state.presence = event.presence;
        this.backgroundSync();
        break;
      case 'presence_update':
        this.state.presence = event.presence;
        break;
      case 'record_updated':
      case 'record_deleted':
        if (event.updatedBy !== session.config.memberId) {
          this.state.lastRemoteUpdate = {
            key: event.key, updatedByName: event.updatedByName, updatedAt: event.updatedAt
          };
        }
        this.backgroundSync();
        break;
      case 'pong':
        this.socketDrops = 0;
        break;
    }
  }

  private sendSocket(message: WsClientMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      this.socket.close();
    }
  }

  private sendActivity(): void {
    this.sendSocket({ type: 'presence', activeItemId: this.activeItemId, activeTab: this.activeTab });
  }

  private startHttp(session: Session): void {
    this.stopTransport();
    this.state.transport = 'http';
    this.scheduleHttpPoll(session, 0);
  }

  private scheduleHttpPoll(session: Session, delay: number): void {
    clearTimeout(this.transportTimer);
    this.transportTimer = undefined;
    if (document.hidden) return;
    if (this.httpPolling) {
      this.httpPollPending = true;
      return;
    }
    const generation = this.transportGeneration;
    this.transportTimer = setTimeout(() => void this.pollHttp(session, generation), delay);
  }

  private async pollHttp(session: Session, generation: number): Promise<void> {
    if (generation !== this.transportGeneration || document.hidden) return;
    this.httpPolling = true;
    try {
      const { presence, records } = await session.client.sendHttpPresence(this.clientId, this.activeItemId, this.activeTab);
      if (generation !== this.transportGeneration || document.hidden) return;
      this.state.presence = presence;
      const previous = new Map(this.state.remoteRecords.map(record => [record.key, record]));
      const updated = records.find(record => record.updatedBy !== session.config.memberId && (
        record.version !== previous.get(record.key)?.version || record.updatedAt !== previous.get(record.key)?.updatedAt
      ));
      if (updated) {
        const { key, updatedByName, updatedAt } = updated;
        this.state.lastRemoteUpdate = { key, updatedByName, updatedAt };
      }
      await this.requestSync();
    } catch (error) {
      if (generation === this.transportGeneration) this.reportError(session, error);
    } finally {
      if (generation === this.transportGeneration) {
        this.httpPolling = false;
        const delay = this.httpPollPending ? 0 : httpPollInterval;
        this.httpPollPending = false;
        this.scheduleHttpPoll(session, delay);
      }
    }
  }

  private onVisibilityChange = (): void => {
    const { session } = this;
    if (!session?.config.enabled || session.revoked) return;
    if (this.state.transport === 'http') {
      this.scheduleHttpPoll(session, 0);
    } else if (!document.hidden) {
      this.sendActivity();
      this.backgroundSync();
    }
  };

  getOtherOnlinePeers(): PresencePeer[] {
    const memberId = this.state.config?.memberId;
    return this.state.presence.filter(peer => peer.memberId !== memberId);
  }

  getPeersOnItem(itemId: string): PresencePeer[] {
    return this.getOtherOnlinePeers().filter(peer => peer.activeItemId === itemId);
  }

  private async useClient<T>(work: (session: Session) => Promise<T>): Promise<T> {
    const session = this.requireSession();
    try {
      const result = await work(session);
      this.ensureSession(session);
      return result;
    } catch (error) {
      if (error instanceof CloudSyncError && error.status === 401) this.reportError(session, error);
      throw error;
    }
  }

  inviteMember(name: string) {
    return this.useClient(async session => {
      const result = await session.client.inviteMember(name);
      this.ensureSession(session);
      this.state.members = [...this.state.members.filter(member => member.memberId !== result.member.memberId), result.member];
      return result;
    });
  }

  listInvites(): Promise<RoomInviteInfo[]> {
    return this.useClient(session => session.client.listInvites());
  }

  createRoomInvite(rotate?: boolean): Promise<CreateRoomInviteResult> {
    return this.useClient(session => session.client.createRoomInvite(rotate));
  }

  revokeInvite(inviteId: string): Promise<void> {
    return this.useClient(session => session.client.revokeInvite(inviteId));
  }

  revokeMember(memberId: string): Promise<void> {
    return this.useClient(async session => {
      await session.client.revokeMember(memberId);
      this.ensureSession(session);
      this.state.members = this.state.members.map(member => member.memberId === memberId ? { ...member, revoked: true } : member);
      this.state.presence = this.state.presence.filter(peer => peer.memberId !== memberId);
    });
  }

  renameRoom(name: string): Promise<RoomSummary['room']> {
    return this.useClient(session => this.enqueue(async () => {
      this.ensureSession(session);
      const room = await session.client.renameRoom(name);
      this.ensureSession(session);
      this.updateConfig(session, { roomName: room.roomName });
      return room;
    }));
  }

  listRevisions(key: string) {
    return this.useClient(session => session.client.listRevisions(key));
  }

  getRevision(key: string, revId: number) {
    return this.useClient(session => session.client.getRevision(key, revId));
  }

  restoreRevision(key: string, revId: number): Promise<RemoteRecord> {
    return this.useClient(session => this.enqueue(async () => {
      this.ensureSession(session);
      this.storage.flushNow();
      const before = JSON.stringify(this.storage.getSyncableRecord(key));
      const record = await session.client.restoreRevision(key, revId);
      this.ensureSession(session);
      this.storage.flushNow();
      const local = this.storage.getSyncableRecord(key);
      const remote = this.storage.normalizeCloudRecord(key, record.payload);
      if (JSON.stringify(local) === before) {
        this.storage.applyCloudRecord(key, remote);
      } else if (local !== undefined) {
        const base = before === undefined ? undefined : JSON.parse(before) as LocalRecord;
        this.storage.applyCloudRecord(key, mergePayload(key, base, local, remote));
      }
      this.setBase(session, key, record, remote);
      this.updateMetadata(key, record);
      return record;
    }));
  }

  private updateConfig(session: Session, patch: Partial<SyncConfig>): void {
    const config = { ...session.config, ...patch };
    this.writeConfig(config);
    session.config = config;
    this.state.config = config;
  }

  setAutoSync(enabled: boolean): void {
    const { session } = this;
    if (!session || session.config.autoSync === enabled) return;
    this.updateConfig(session, { autoSync: enabled });
    if (enabled) this.schedulePush();
    else this.clearPushTimer();
  }

  disconnect(): void {
    this.generation++;
    GM_deleteValue(configKey);
    GM_deleteValue(cloudBaseKey);
    this.setSession(null);
  }

  getCurrentOwnerInviteCode(): string | null {
    const config = this.session?.config;
    if (!config?.enabled || config.role !== 'owner' || this.session?.revoked) return null;
    const { serverUrl, roomId, roomName, token, memberName } = config;
    return encodeInviteCode({ v: 1, kind: 'member', serverUrl, roomId, roomName, token, memberName });
  }
}
