import { GM_addValueChangeListener, GM_deleteValue, GM_getValue, GM_setValue } from '$';
import { reactive } from 'vue';
import type { GlobalTemplateConfig, ItemData, NodeTree, SingleItemConfig, TagData } from '../../config-types';
import { ConfigStorage } from '../ConfigStorage';
import { mergeItemConfig, mergeNodeTree, mergeTemplates } from '../configMerge';
import { CloudSyncClient, CloudSyncError } from './CloudSyncClient';
import {
  isItemRecordKey, sharedRecordKeys,
  type CloudBaseStore, type ConnectSpaceParams, type CursorPayload, type DeviceIdentity, type InitialSyncStrategy,
  type PeerCursorEvent, type PresencePeer, type RecordMeta, type RemoteCursorState, type RemoteRecord,
  type SpaceInspectResult, type SpaceSummary, type SyncConfig, type SyncState, type WsClientMessage, type WsServerEvent
} from './types';

const deviceIdKey = 'booth-enhancer-cloud-device-id-v1';
const configKey = 'booth-enhancer-cloud-sync-v2';
const cloudBaseKey = 'booth-enhancer-cloud-base-v2';
const autoPushDelay = 1200;
const httpPollInterval = 8000;
const heartbeatInterval = 20_000;
const cursorExpiryInterval = 2000;
const cursorLifetime = 6500;
const maxWriteAttempts = 3;
const invalidPasswordMessage = '访问密码错误';

type LocalRecord = NonNullable<ReturnType<ConfigStorage['getSyncableRecord']>>;
type Timer = ReturnType<typeof setTimeout>;
type Activity = Pick<PresencePeer, 'activeItemId' | 'activeTab'>;
type OutgoingCursor = Omit<CursorPayload, keyof Activity>;
type DatabaseReset = NonNullable<SyncState['lastDbReset']>;

interface Session {
  config: SyncConfig;
  client: CloudSyncClient;
  base: CloudBaseStore;
  authFailed: boolean;
  resetAt: number | null;
}

interface StoredBase {
  serverUrl: string;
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

function getDeviceId(): string {
  const stored = GM_getValue(deviceIdKey, '');
  if (typeof stored === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(stored)) return stored;
  const deviceId = crypto.randomUUID();
  GM_setValue(deviceIdKey, deviceId);
  return deviceId;
}

function displayName(nickname: string, ipMasked: string): string {
  return Array.from(nickname).slice(0, 40).join('') || ipMasked;
}

export class CloudSyncManager {
  private static instance: CloudSyncManager | undefined;
  private readonly deviceId = getDeviceId();

  readonly state = reactive<SyncState>({
    configured: false,
    config: null,
    deviceId: this.deviceId,
    status: 'disconnected',
    transport: 'none',
    error: null,
    lastSyncAt: null,
    syncingKeys: [],
    me: null,
    presence: [],
    remoteRecords: [],
    remoteCursors: Object.create(null),
    lastRemoteUpdate: null,
    lastDbReset: null
  });

  private readonly storage = ConfigStorage.getInstance();
  private readonly tabId = crypto.randomUUID();
  private session: Session | null = null;
  private generation = 0;
  private started = false;
  private readonly activity = reactive<Activity>({ activeItemId: null, activeTab: null });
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
  private cursorVisible = false;
  private cursorTimer: Timer | undefined;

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
    if (config) config.deviceId = this.deviceId;
    const { session } = this;
    if (session && config && session.config.serverUrl === config.serverUrl && session.config.password === config.password) {
      const previous = session.config;
      if (previous.showCursors && !config.showCursors) this.disableCursors();
      session.config = config;
      this.state.config = config;
      const nicknameChanged = previous.nickname !== config.nickname;
      if (nicknameChanged) this.updateNickname(session);
      if (!config.enabled) {
        this.stopTransport();
        this.clearPushTimer();
        this.state.status = 'disconnected';
      } else if (this.started && this.state.transport === 'none' && this.state.status === 'disconnected') {
        this.startTransport();
      }
      if (config.autoSync && !previous.autoSync) this.schedulePush();
      if (!config.autoSync) this.clearPushTimer();
      return;
    }
    this.generation++;
    let nextSession: Session | null = null;
    if (config?.serverUrl && config.password) {
      try {
        const client = new CloudSyncClient({ ...config, tabId: this.tabId });
        nextSession = { config, client, base: this.readBase(config), authFailed: false, resetAt: null };
      } catch {
        // A malformed stored connection can be replaced by connecting again.
      }
    }
    this.setSession(nextSession);
  }

  private readBase(config: SyncConfig): CloudBaseStore {
    const base = readStored<StoredBase>(cloudBaseKey);
    return base?.serverUrl === config.serverUrl ? base.records ?? {} : {};
  }

  private writeBase(config: SyncConfig, records: CloudBaseStore): void {
    GM_setValue(cloudBaseKey, JSON.stringify({ serverUrl: config.serverUrl, records }));
  }

  private setSession(session: Session | null, summary?: SpaceSummary): void {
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
    this.state.presence = [];
    this.state.remoteRecords = [];
    this.state.lastRemoteUpdate = null;
    this.state.lastDbReset = null;
    if (session && summary) this.applySummary(session, summary);
    if (this.started) this.startTransport();
  }

  private commitConnection(session: Session, summary: SpaceSummary): void {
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


  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operation.then(work);
    this.operation = result.catch(() => undefined);
    return result;
  }

  private ensureGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error('同步连接已更改，请重试。');
  }

  private requireSession(): Session {
    if (this.session?.authFailed) throw new CloudSyncError(401, invalidPasswordMessage);
    if (!this.session?.config.enabled) throw new Error('请先连接云同步服务器。');
    return this.session;
  }

  private ensureSession(session: Session, resetAt = session.resetAt): void {
    if (session !== this.session) throw new Error('同步连接已更改，请重试。');
    this.requireSession();
    if (resetAt !== session.resetAt) throw new Error('云端数据库已重置，请重试。');
  }

  private reportError(session: Session, error: unknown): void {
    if (session !== this.session) return;
    if (error instanceof CloudSyncError && error.status === 401) {
      session.authFailed = true;
      this.stopTransport();
      this.clearPushTimer();
      this.state.presence = [];
      this.state.error = invalidPasswordMessage;
    } else if (!session.authFailed) {
      this.state.error = error instanceof Error ? error.message : '云同步失败，请重试。';
    }
    this.state.status = 'error';
  }

  start(activeItemId: string | null, activeTab: string | null): void {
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

  updateActivity(activeItemId: string | null, activeTab: string | null): void {
    if (this.activity.activeItemId === activeItemId && this.activity.activeTab === activeTab) return;
    if (this.cursorVisible) this.sendCursor({ visible: false });
    this.activity.activeItemId = activeItemId;
    this.activity.activeTab = activeTab;
    for (const cursor of Object.values(this.state.remoteCursors)) {
      if (!this.isSameItem(cursor) && (cursor.surface === 'page' || !this.isSameContext(cursor))) {
        this.removeCursor(cursor.deviceId);
      }
    }
    if (this.state.transport === 'ws') this.sendActivity();
    if (this.session && this.state.transport === 'http') this.scheduleHttpPoll(this.session, 0);
  }

  async inspectSpace(params: Pick<ConnectSpaceParams, 'serverUrl' | 'password' | 'nickname'>): Promise<SpaceInspectResult> {
    const summary = await CloudSyncClient.getSummaryFor({ ...params, deviceId: this.deviceId, tabId: this.tabId });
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


  connectWithStrategy(params: ConnectSpaceParams, strategy: InitialSyncStrategy): Promise<void> {
    const generation = this.generation;
    return this.enqueue(async () => {
      const client = new CloudSyncClient({ ...params, deviceId: this.deviceId, tabId: this.tabId });
      const previous = this.session?.config.serverUrl === client.serverUrl ? this.session : null;
      const resetAt = previous?.resetAt;
      const check = () => {
        this.ensureGeneration(generation);
        if (previous && previous.resetAt !== resetAt) throw new Error('云端数据库已重置，请重试。');
      };
      check();
      const summary = await client.getSummary();
      const incoming = await client.getRecords();
      check();
      const config: SyncConfig = {
        enabled: true,
        serverUrl: client.serverUrl,
        password: params.password,
        nickname: params.nickname?.trim() ?? '',
        deviceId: this.deviceId,
        autoSync: params.autoSync ?? true,
        showCursors: params.showCursors ?? true
      };
      const session: Session = { config, client, base: {}, authFailed: false, resetAt: null };
      const remote = new Map(incoming.map(record => [record.key, record]));
      const payloads = new Map(incoming.map(record => [
        record.key, this.storage.normalizeCloudRecord(record.key, record.payload)
      ]));
      if (strategy !== 'push') this.storage.backupBeforeCloudSync();
      else this.storage.flushNow();
      // A failed switch must never upload partially applied data to the previous server.
      if (this.session?.config.enabled && this.session.config.serverUrl !== config.serverUrl) {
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
          if (!session?.config.enabled || session.authFailed) return;
          const resetAt = session.resetAt;
          try {
            await this.syncSession(session, forcePush, resetAt);
          } catch (error) {
            if (session !== this.session || !session.config.enabled || resetAt !== session.resetAt) continue;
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

  private async syncSession(session: Session, forcePush: boolean, resetAt: number | null): Promise<void> {
    this.state.status = 'syncing';
    session.base = this.readBase(session.config);
    this.storage.flushNow();
    const summary = await session.client.getSummary();
    this.ensureSession(session, resetAt);
    this.applySummary(session, summary);
    const metadata = new Map(summary.records.map(record => [record.key, record]));
    const changed = summary.records.filter(record => {
      const base = session.base[record.key];
      return base?.version !== record.version || base.updatedAt !== record.updatedAt;
    }).map(record => record.key);
    const removed = Object.keys(session.base).filter(key => session.base[key].version > 0 && !metadata.has(key));
    this.state.syncingKeys = [...changed, ...removed];
    const incoming = new Map((await session.client.getRecords(changed)).map(record => [record.key, record]));
    this.ensureSession(session, resetAt);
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
        await this.pushRecord(session, key, () => this.ensureSession(session, resetAt));
      }
    }
    this.ensureSession(session, resetAt);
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

  private applyIdentity(session: Session, me: DeviceIdentity): void {
    this.state.me = { ...me, name: displayName(session.config.nickname, me.ipMasked) };
  }

  private applySummary(session: Session, summary: SpaceSummary): void {
    this.applyIdentity(session, summary.me);
    this.state.presence = summary.presence;
    this.state.remoteRecords = summary.records;
  }

  private updateMetadata(key: string, record?: RecordMeta): void {
    const records = this.state.remoteRecords.filter(entry => entry.key !== key);
    if (record) {
      const { version, updatedByDevice, updatedByName, updatedByIp, updatedAt, size } = record;
      records.push({ key, version, updatedByDevice, updatedByName, updatedByIp, updatedAt, size });
    }
    this.state.remoteRecords = records.sort((a, b) => a.key.localeCompare(b.key));
  }

  private schedulePush(): void {
    const { session } = this;
    if (!this.started || !session?.config.enabled || session.authFailed || !session.config.autoSync) return;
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
    if (!session?.config.enabled || session.authFailed) return;
    this.socketDrops = 0;
    this.openSocket(session);
  }

  private stopTransport(): void {
    if (this.cursorVisible) this.sendCursor({ visible: false });
    this.cursorVisible = false;
    this.clearCursors();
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
    const socket = session.client.openWebSocket({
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
      onClose: () => {
        if (!current()) return;
        if (++this.socketDrops >= 2) {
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
        this.applyIdentity(session, event.me);
        this.state.remoteRecords = event.records;
        this.state.presence = event.presence;
        this.backgroundSync();
        break;
      case 'presence_update':
        this.state.presence = event.presence;
        break;
      case 'record_updated':
      case 'record_deleted':
        if (event.updatedByDevice !== this.deviceId) {
          this.state.lastRemoteUpdate = {
            key: event.key, updatedByName: event.updatedByName, updatedByIp: event.updatedByIp, updatedAt: event.updatedAt
          };
        }
        this.backgroundSync();
        break;
      case 'db_reset': {
        const { byName, byIp, at } = event;
        this.applyDatabaseReset(session, { byName, byIp, at });
        break;
      }
      case 'cursor':
        this.receiveCursor(event);
        break;
      case 'pong':
        this.socketDrops = 0;
        break;
    }
  }

  private sendSocket(message: WsClientMessage): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      socket.close();
      return false;
    }
  }

  private sendActivity(): void {
    this.sendSocket({ type: 'presence', ...this.activity, name: this.session?.config.nickname });
  }

  private isSameContext({ activeItemId, activeTab }: Activity): boolean {
    return activeTab === this.activity.activeTab
      && (activeTab !== 'edit' || activeItemId === this.activity.activeItemId);
  }

  private isSameItem({ activeItemId }: Pick<Activity, 'activeItemId'>): boolean {
    return activeItemId !== null && activeItemId === this.activity.activeItemId;
  }

  hasOtherPeerOnSameContext(): boolean {
    return this.state.presence.some(peer => peer.deviceId !== this.deviceId && this.isSameContext(peer));
  }

  hasOtherPeerOnSameItem(): boolean {
    return this.state.presence.some(peer => peer.deviceId !== this.deviceId && this.isSameItem(peer));
  }

  getVisibleSidebarCursors(): RemoteCursorState[] {
    return Object.values(this.state.remoteCursors).filter(cursor =>
      cursor.visible && (cursor.surface ?? 'sidebar') === 'sidebar' && this.isSameContext(cursor));
  }

  getVisiblePageCursors(): RemoteCursorState[] {
    return Object.values(this.state.remoteCursors).filter(cursor =>
      cursor.visible && cursor.surface === 'page' && this.isSameItem(cursor));
  }

  getSidebarPeersOnSameItem(): RemoteCursorState[] {
    return Object.values(this.state.remoteCursors).filter(cursor =>
      cursor.visible && (cursor.surface ?? 'sidebar') === 'sidebar' && this.isSameItem(cursor));
  }

  getVisibleRemoteCursors(): RemoteCursorState[] {
    return this.getVisibleSidebarCursors();
  }

  sendCursor(payload: OutgoingCursor): void {
    if (this.session?.config.showCursors === false) return;
    const surface = payload.surface ?? 'sidebar';
    if (payload.visible && !this.hasOtherPeerOnSameItem()
      && (surface === 'page' || !this.hasOtherPeerOnSameContext())) return;
    if (this.sendSocket({ type: 'cursor', ...payload, surface, ...this.activity, ts: Date.now() })) {
      this.cursorVisible = payload.visible;
    }
  }

  private receiveCursor(event: PeerCursorEvent): void {
    if (event.deviceId === this.deviceId || this.session?.config.showCursors === false) return;
    if (!event.visible) {
      this.removeCursor(event.deviceId);
      return;
    }
    const previous = this.state.remoteCursors[event.deviceId];
    this.state.remoteCursors[event.deviceId] = {
      ...event,
      receivedAt: Date.now(),
      clickSeq: (previous?.clickSeq ?? 0) + (event.interaction === 'click' ? 1 : 0)
    };
    this.scheduleCursorExpiry();
  }

  private scheduleCursorExpiry(): void {
    if (this.cursorTimer !== undefined || !Object.keys(this.state.remoteCursors).length) return;
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = undefined;
      const cutoff = Date.now() - cursorLifetime;
      for (const cursor of Object.values(this.state.remoteCursors)) {
        if (cursor.receivedAt < cutoff) this.removeCursor(cursor.deviceId);
      }
      this.scheduleCursorExpiry();
    }, cursorExpiryInterval);
  }

  private removeCursor(deviceId: string): void {
    delete this.state.remoteCursors[deviceId];
    if (!Object.keys(this.state.remoteCursors).length) {
      clearTimeout(this.cursorTimer);
      this.cursorTimer = undefined;
    }
  }

  private clearCursors(): void {
    clearTimeout(this.cursorTimer);
    this.cursorTimer = undefined;
    this.state.remoteCursors = Object.create(null);
  }

  private disableCursors(): void {
    this.sendCursor({ visible: false });
    this.cursorVisible = false;
    this.clearCursors();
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
    const resetAt = session.resetAt;
    try {
      const { activeItemId, activeTab } = this.activity;
      const { me, presence, records } = await session.client.sendHttpPresence(activeItemId, activeTab, session.config.nickname);
      if (generation !== this.transportGeneration || resetAt !== session.resetAt || document.hidden) return;
      this.applyIdentity(session, me);
      this.state.presence = presence;
      const previous = new Map(this.state.remoteRecords.map(record => [record.key, record]));
      const updated = records.find(record => record.updatedByDevice !== this.deviceId && (
        record.version !== previous.get(record.key)?.version || record.updatedAt !== previous.get(record.key)?.updatedAt
      ));
      if (updated) {
        const { key, updatedByName, updatedByIp, updatedAt } = updated;
        this.state.lastRemoteUpdate = { key, updatedByName, updatedByIp, updatedAt };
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
    if (!session?.config.enabled || session.authFailed) return;
    if (this.state.transport === 'http') {
      this.scheduleHttpPoll(session, 0);
    } else if (!document.hidden) {
      this.sendActivity();
      this.backgroundSync();
    }
  };

  getOtherOnlinePeers(): PresencePeer[] {
    return this.state.presence.filter(peer => peer.deviceId !== this.deviceId);
  }

  getPeersOnItem(itemId: string | null): PresencePeer[] {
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


  listRevisions(key: string) {
    return this.useClient(session => session.client.listRevisions(key));
  }

  getRevision(key: string, revId: number) {
    return this.useClient(session => session.client.getRevision(key, revId));
  }

  restoreRevision(key: string, revId: number): Promise<RemoteRecord> {
    return this.useClient(session => this.enqueue(async () => {
      this.ensureSession(session);
      const resetAt = session.resetAt;
      this.storage.flushNow();
      const before = JSON.stringify(this.storage.getSyncableRecord(key));
      const record = await session.client.restoreRevision(key, revId);
      this.ensureSession(session, resetAt);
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

  private updateNickname(session: Session): void {
    session.client.setNickname(session.config.nickname);
    if (this.state.me) this.applyIdentity(session, this.state.me);
    if (this.state.transport === 'ws') this.sendActivity();
    if (this.state.transport === 'http') this.scheduleHttpPoll(session, 0);
  }

  setNickname(nickname: string): void {
    const { session } = this;
    const trimmed = nickname.trim();
    if (!session || session.config.nickname === trimmed) return;
    this.updateConfig(session, { nickname: trimmed });
    this.updateNickname(session);
  }

  setAutoSync(enabled: boolean): void {
    const { session } = this;
    if (!session || session.config.autoSync === enabled) return;
    this.updateConfig(session, { autoSync: enabled });
    if (enabled) this.schedulePush();
    else this.clearPushTimer();
  }

  setShowCursors(enabled: boolean): void {
    const { session } = this;
    if (!session || session.config.showCursors === enabled) return;
    if (!enabled) this.disableCursors();
    this.updateConfig(session, { showCursors: enabled });
  }

  private applyDatabaseReset(session: Session, reset: DatabaseReset, local = false): void {
    if (session.resetAt !== null && reset.at < session.resetAt) return;
    if (reset.at === session.resetAt) {
      // The socket broadcast can arrive before the initiating HTTP response.
      if (local && !Object.keys(this.readBase(session.config)).length) GM_deleteValue(cloudBaseKey);
      return;
    }
    session.resetAt = reset.at;
    session.base = {};
    if (local) GM_deleteValue(cloudBaseKey);
    else this.writeBase(session.config, session.base);
    this.clearPushTimer();
    this.syncRequested = this.manualSyncRequested;
    this.state.syncingKeys = [];
    this.state.remoteRecords = [];
    this.state.lastRemoteUpdate = null;
    this.state.lastDbReset = reset;
    if (this.state.status === 'syncing') {
      this.state.status = this.state.transport === 'none' ? 'disconnected' : 'connected';
    }
  }

  resetDatabase(confirmPassword: string): Promise<void> {
    return this.useClient(session => this.enqueue(async () => {
      this.ensureSession(session);
      const { resetAt } = await session.client.resetDatabase(confirmPassword);
      this.ensureSession(session);
      const byIp = this.state.me?.ipMasked ?? '未知 IP';
      this.applyDatabaseReset(session, { byName: displayName(session.config.nickname, byIp), byIp, at: resetAt }, true);
    }));
  }

  disconnect(): void {
    this.generation++;
    GM_deleteValue(configKey);
    GM_deleteValue(cloudBaseKey);
    this.setSession(null);
  }
}
