import { GM_addValueChangeListener, GM_deleteValue, GM_getValue, GM_listValues, GM_setValue } from '$';
import { ref, watch, type Ref } from 'vue';
import {
  AppData,
  createDefaultData,
  createDefaultGlobalTemplates,
  createDefaultItemConfig,
  Node,
  NodeTree,
  type GlobalTemplateConfig,
  type ItemData,
  type ItemsData,
  type SingleItemConfig,
  type TagData,
  type TagsData,
  type TemplatesData
} from '../config-types';
import { mergeNodeTree, mergeTemplates } from './configMerge';
import { isItemRecordKey, sharedRecordKeys } from './sync/types';

// 旧版（单个大 JSON）的存储 key：只用于迁移和备份，迁移后保持原样不删除
const STORAGE_KEY = 'booth-enhancer-config-v4';
// 新版：每块数据一个 key（标签树 / 商品树 / 模板 / ui / 每个商品一个），
// 多个标签页改不同商品时写的是不同的 key，互不影响。
const KEY_PREFIX = 'booth-enhancer-config-v5:';
const ITEM_KEY_PREFIX = `${KEY_PREFIX}item:`;
const BACKUP_PREFIX = 'booth-enhancer-backup-corrupt-';
const SAVE_DEBOUNCE = 200;

// 当前数据 schema 版本，用于增量迁移
const CURRENT_SCHEMA_VERSION = 2;

// 共享数据块（所有标签页都会改，写入时做三方合并）；商品配置按商品 id 单独存；ui 只写不同步
const SECTION_KEYS = sharedRecordKeys;
type SectionKey = (typeof SECTION_KEYS)[number];
const DEFAULT_DATA = createDefaultData();

const sectionKey = (key: SectionKey) => `${KEY_PREFIX}${key}`;
const itemKey = (id: string) => `${ITEM_KEY_PREFIX}${id}`;
const UI_KEY = `${KEY_PREFIX}ui`;
const MIGRATED_KEY = `${KEY_PREFIX}migrated`;

interface ConfigSnapshot {
  sections: Record<string, string>;
  items: Record<string, string>;
  ui: string;
}

/**
 * 导入结果
 */
export interface ImportResult {
  success: boolean;
  failedParts: string[];
}

export class ConfigStorage {
  private static instance: ConfigStorage;
  private _data: Ref<AppData>;
  private _saveTimer: number | null = null;
  private _saveListeners = new Set<(changedKeys: string[]) => void>();
  /** 上次与存储同步时本页数据的快照，用于判断本页改动了哪些部分 */
  private _base: ConfigSnapshot = { sections: {}, items: {}, ui: '' };
  /** 加载失败时原始数据被备份到的 key（有值表示本次加载发生过恢复） */
  loadRecoveryKey: string | null = null;

  private constructor() {
    this._data = ref(this.load());
    this._base = this.snapshot(this._data.value);

    // 监听数据变化并自动保存
    watch(
      this._data,
      () => this.saveWithDebounce(),
      { deep: true }
    );

    // 防抖窗口内关闭/切走页面时，把未写入的改动刷进存储
    window.addEventListener('pagehide', () => this.flushPendingSave());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.flushPendingSave();
    });

    // 其他标签页写入存储后，把它们的改动实时同步进本页，避免本页一直停留在旧数据上
    try {
      SECTION_KEYS.forEach(key => {
        GM_addValueChangeListener(sectionKey(key), (_name, _old, newValue, remote) => {
          if (remote) this.applyRemoteSection(key, newValue);
        });
      });
      // 商品配置只同步本页正在编辑的那个商品；其他商品由各自的标签页负责写入
      const currentId = window.location.pathname.match(/\/items\/(\d+)\/edit/)?.[1];
      if (currentId) {
        GM_addValueChangeListener(itemKey(currentId), (_name, _old, newValue, remote) => {
          if (remote) this.applyRemoteItem(currentId, newValue);
        });
      }
    } catch (e) {
      console.error('Failed to listen config changes:', e);
    }
  }

  static getInstance(): ConfigStorage {
    if (!ConfigStorage.instance) {
      ConfigStorage.instance = new ConfigStorage();
    }
    return ConfigStorage.instance;
  }

  get data(): Ref<AppData> {
    return this._data;
  }

  /**
   * 迁移旧数据：把 fileItemMap 中的 string 值转换为 string[]
   * 只在 schemaVersion < 1 时执行
   */
  private migrateFileItemMap(config: SingleItemConfig): void {
    if (!Array.isArray(config.variations)) return;
    config.variations.forEach(variation => {
      if (!variation || !variation.fileItemMap) return;
      Object.keys(variation.fileItemMap).forEach(fileId => {
        const value = variation.fileItemMap![fileId];
        if (typeof value === 'string') {
          variation.fileItemMap![fileId] = [value] as any;
        }
      });
    });
  }

  /**
   * 确保 globalTemplates 有所有必需的字段
   * 向后兼容老用户数据（如增加了 discountIndicatorTemplates 之后）
   * 只补齐缺失的数组字段，不覆盖已有内容
   */
  private normalizeGlobalTemplates(templates: GlobalTemplateConfig | undefined | null): GlobalTemplateConfig {
    const defaults = createDefaultGlobalTemplates();
    if (!templates || typeof templates !== 'object') return defaults;
    // 对每个字段，若用户数据里缺失或不是数组则用默认值
    (Object.keys(defaults) as Array<keyof GlobalTemplateConfig>).forEach(key => {
      if (!Array.isArray(templates[key])) {
        (templates as any)[key] = defaults[key];
      }
    });
    // 旧折扣模板：{ template } → { header, periodTemplate }
    templates.discountTemplates.forEach((tpl: any) => {
      if (tpl && tpl.template !== undefined && tpl.periodTemplate === undefined) {
        // 把旧的 template 整体作为 periodTemplate，header 留空
        tpl.periodTemplate = tpl.template;
        tpl.header = '';
        delete tpl.template;
      }
    });
    return templates;
  }

  /**
   * 补齐并迁移单个商品配置（幂等）。
   * load 和所有导入路径都必须经过这里，否则旧备份/残缺数据会在使用时抛 TypeError。
   */
  normalizeItemConfig(config: SingleItemConfig): SingleItemConfig {
    const defaults = createDefaultItemConfig(config.itemId);
    (Object.keys(defaults) as Array<keyof SingleItemConfig>).forEach(key => {
      if (config[key] === undefined || config[key] === null) {
        (config as any)[key] = (defaults as any)[key];
      }
    });
    if (!Array.isArray(config.variations)) config.variations = [];
    if (!Array.isArray(config.sections)) config.sections = [];
    if (!Array.isArray(config.tagNodeIds)) config.tagNodeIds = [];

    // 旧格式 fileItemMap：string → string[]
    this.migrateFileItemMap(config);

    // 旧格式折扣：单时段 → periods[]
    const d = config.discount as any;
    if (d && typeof d === 'object') {
      if (d.discountPercent !== undefined && !d.periods) {
        d.periods = [];
        if (d.discountPercent > 0) {
          d.periods.push({
            id: 'legacy-discount',
            discountPercent: d.discountPercent,
            startDate: d.startDate,
            endDate: d.endDate
          });
        }
        delete d.discountPercent;
        delete d.startDate;
        delete d.endDate;
      }
      if (!Array.isArray(d.periods)) d.periods = [];
    }
    return config;
  }
  /**
   * 把任意来源的数据补齐并迁移成当前结构（幂等）。
   * load 与导入都走这里，避免旧版本/残缺数据在使用时抛错。
   */
  private normalize(raw: any): AppData {
    const defaults = createDefaultData();
    const data = (raw && typeof raw === 'object' ? raw : {}) as AppData & { schemaVersion?: number };

    if (!data.tagTree || typeof data.tagTree.nodes !== 'object') data.tagTree = defaults.tagTree;
    if (!data.itemTree || typeof data.itemTree.nodes !== 'object') data.itemTree = defaults.itemTree;
    data.itemConfigs = Object.assign(Object.create(null), data.itemConfigs);
    data.ui = { ...defaults.ui, ...(data.ui || {}) };

    data.globalTemplates = this.normalizeGlobalTemplates(data.globalTemplates);
    Object.entries(data.itemConfigs).forEach(([id, config]) => {
      if (!config || typeof config !== 'object') {
        delete data.itemConfigs[id];
        return;
      }
      if (!config.itemId) config.itemId = id;
      this.normalizeItemConfig(config);
    });

    data.schemaVersion = CURRENT_SCHEMA_VERSION;
    return data;
  }

  private load(): AppData {
    let keys: string[] = [];
    try {
      keys = GM_listValues().filter(k => k.startsWith(KEY_PREFIX));
    } catch (e) {
      console.error('Failed to list config keys:', e);
    }

    // 旧版整份数据存在且尚未迁移完成 → 迁移；否则按 key 读取
    const migrated = keys.includes(MIGRATED_KEY);
    let data: AppData | null = null;
    if (!migrated) data = this.migrateLegacy();
    if (!data && keys.length > 0) data = this.loadFromKeys(keys);
    if (!data) data = this.normalize(createDefaultData());

    // 每次打开页面时，侧边栏默认关闭（不保存窗口打开状态）
    data.ui.sidebarOpen = false;
    return data;
  }

  /** 读取单个 key 的 JSON；解析失败时备份原文并记录恢复信息，返回 undefined（该部分用默认值） */
  private readPart(key: string): unknown {
    let text: unknown = null;
    try {
      text = GM_getValue(key, null);
    } catch (e) {
      console.error(`Failed to read ${key}:`, e);
    }
    if (typeof text !== 'string') return undefined;
    try {
      return JSON.parse(text);
    } catch (e) {
      console.error(`Failed to parse ${key}, original backed up:`, e);
      const backupKey = `${BACKUP_PREFIX}${key.slice(KEY_PREFIX.length)}`;
      try {
        GM_setValue(backupKey, text);
      } catch {
        /* ignore */
      }
      this.loadRecoveryKey = backupKey;
      return undefined;
    }
  }

  private loadFromKeys(keys: string[]): AppData {
    const raw: Record<string, any> = {};
    SECTION_KEYS.forEach(key => {
      raw[key] = this.readPart(sectionKey(key));
    });
    raw.ui = this.readPart(UI_KEY);
    raw.itemConfigs = Object.create(null);
    keys
      .filter(k => k.startsWith(ITEM_KEY_PREFIX))
      .forEach(k => {
        const config = this.readPart(k);
        if (config) raw.itemConfigs[k.slice(ITEM_KEY_PREFIX.length)] = config;
      });
    return this.normalize(raw);
  }

  /**
   * 从旧版（v4 单个大 JSON）迁移到按 key 存储。
   * 旧数据原样保留（不删除），迁移完成后才写入 MIGRATED_KEY 标记，中途失败下次会重新迁移。
   * 没有旧数据时返回 null。
   */
  private migrateLegacy(): AppData | null {
    let stored: unknown = null;
    try {
      stored = GM_getValue(STORAGE_KEY, null);
    } catch (e) {
      console.error('Failed to read legacy config:', e);
    }
    if (!stored) return null;

    try {
      const parsed = JSON.parse(stored as string) as AppData & { schemaVersion?: number };
      // 迁移会改写数据结构，先把原始字符串留一份，出问题时还能手动找回
      if ((parsed.schemaVersion ?? 0) < CURRENT_SCHEMA_VERSION) {
        this.backupRaw(stored as string, 'pre-migration');
      }
      const data = this.normalize(parsed);
      this.writeAll(data);
      return data;
    } catch (e) {
      // 解析/迁移失败：绝不能静默回退到空数据后再覆盖存储。旧数据本来就没动，再单独备份一份。
      console.error('Failed to migrate legacy config, original data backed up:', e);
      this.backupRaw(stored as string, 'corrupt');
      this.loadRecoveryKey = `${STORAGE_KEY}-corrupt-backup`;
      return null;
    }
  }

  /** 把完整数据按 key 写入存储（仅迁移时使用） */
  private writeAll(data: AppData): void {
    SECTION_KEYS.forEach(key => GM_setValue(sectionKey(key), JSON.stringify(data[key])));
    GM_setValue(UI_KEY, JSON.stringify(data.ui));
    Object.entries(data.itemConfigs).forEach(([id, config]) => {
      GM_setValue(itemKey(id), JSON.stringify(config));
    });
    GM_setValue(MIGRATED_KEY, '1');
  }

  /** 备份原始存储字符串（每种原因只保留最近一份，避免占用无限增长） */
  private backupRaw(raw: string, reason: 'corrupt' | 'pre-migration' | 'pre-import'): void {
    try {
      GM_setValue(`${STORAGE_KEY}-${reason}-backup`, raw);
    } catch (e) {
      console.error('Failed to backup config:', e);
    }
  }

  // ===== 保存与多标签页同步 =====
  //
  // 存储按块拆分成多个 key：商品配置每个商品一个 key，只有改了它的标签页才会写，
  // 十几个标签页各改各的商品时互不干扰。
  // 标签树 / 商品树 / 全局模板是所有标签页共享的，写入前先读出最新版本做三方合并
  // （base = 本页上次同步的版本，local = 本页当前，remote = 存储里最新），按节点/条目合并而不是整块覆盖。

  private snapshot(data: AppData): ConfigSnapshot {
    const sections: Record<string, string> = {};
    SECTION_KEYS.forEach(key => {
      sections[key] = JSON.stringify(data[key]);
    });
    const items: Record<string, string> = Object.create(null);
    Object.entries(data.itemConfigs).forEach(([id, config]) => {
      items[id] = JSON.stringify(config);
    });
    return { sections, items, ui: JSON.stringify(data.ui) };
  }

  private mergeSection(key: SectionKey, baseStr: string | undefined, local: any, remote: any): any {
    const base = baseStr ? JSON.parse(baseStr) : undefined;
    return key === 'globalTemplates'
      ? mergeTemplates(base, local, this.normalizeGlobalTemplates(remote))
      : mergeNodeTree(base, local, remote);
  }

  private save(): void {
    const local = this._data.value;
    const changedSyncKeys: string[] = [];

    SECTION_KEYS.forEach(key => {
      try {
        let localStr = JSON.stringify(local[key]);
        if (localStr === this._base.sections[key]) return; // 本页没改

        const storedRaw = GM_getValue(sectionKey(key), null);
        if (typeof storedRaw === 'string' && storedRaw !== this._base.sections[key]) {
          // 其他标签页在本页上次同步之后写过：合并后再写，本页也同步成合并结果
          const merged = this.mergeSection(key, this._base.sections[key], local[key], JSON.parse(storedRaw));
          (local as any)[key] = merged;
          localStr = JSON.stringify(local[key]);
        }
        GM_setValue(sectionKey(key), localStr);
        this._base.sections[key] = localStr;
        changedSyncKeys.push(key);
      } catch (e) {
        console.error(`Failed to save ${key}:`, e);
      }
    });

    const ids = new Set([...Object.keys(local.itemConfigs), ...Object.keys(this._base.items)]);
    ids.forEach(id => {
      try {
        const config = local.itemConfigs[id];
        const str = config ? JSON.stringify(config) : undefined;
        if (str === this._base.items[id]) return;
        if (str !== undefined) {
          GM_setValue(itemKey(id), str);
          this._base.items[id] = str;
        } else {
          GM_deleteValue(itemKey(id));
          delete this._base.items[id];
        }
        changedSyncKeys.push(`item:${id}`);
      } catch (e) {
        console.error(`Failed to save item ${id}:`, e);
      }
    });

    try {
      const uiStr = JSON.stringify(local.ui);
      if (uiStr !== this._base.ui) {
        GM_setValue(UI_KEY, uiStr);
        this._base.ui = uiStr;
      }
    } catch (e) {
      console.error('Failed to save ui:', e);
    }

    if (changedSyncKeys.length > 0) {
      for (const listener of this._saveListeners) {
        try {
          listener(changedSyncKeys);
        } catch (e) {
          console.error('Failed to notify config save listener:', e);
        }
      }
    }
  }

  /**
   * 其他标签页改了共享数据块：本页没改过就直接换成最新的；
   * 本页也改过就三方合并，合并结果随后由 watch 触发保存写回。
   */
  private applyRemoteSection(key: SectionKey, newValue: unknown): void {
    const stored = typeof newValue === 'string' ? newValue : JSON.stringify(DEFAULT_DATA[key]);
    if (stored === this._base.sections[key]) return;

    let remote: any;
    try {
      remote = JSON.parse(stored);
    } catch (e) {
      console.error(`Ignoring unreadable remote ${key}:`, e);
      return;
    }
    if (!remote || typeof remote !== 'object') return;
    if (key === 'globalTemplates') remote = this.normalizeGlobalTemplates(remote);
    else if (typeof remote.nodes !== 'object') return;

    const local = this._data.value;
    const dirty = JSON.stringify(local[key]) !== this._base.sections[key];
    if (dirty) {
      (local as any)[key] = this.mergeSection(key, this._base.sections[key], local[key], remote);
      this._base.sections[key] = JSON.stringify(remote); // 已并入 remote，之后的差异才算本页改动
    } else {
      (local as any)[key] = remote;
      this._base.sections[key] = JSON.stringify(local[key]);
    }
  }

  /** 其他标签页改了/删了本页正在编辑的商品配置；本页有未保存改动时以本页为准 */
  private applyRemoteItem(id: string, newValue: unknown): void {
    const local = this._data.value;
    const current = local.itemConfigs[id];
    const currentStr = current ? JSON.stringify(current) : undefined;
    if (currentStr !== this._base.items[id]) return; // 本页有未保存改动

    if (typeof newValue === 'string') {
      if (newValue === currentStr) return;
      try {
        const parsed = this.normalizeItemConfig(JSON.parse(newValue));
        local.itemConfigs[id] = parsed;
        this._base.items[id] = JSON.stringify(local.itemConfigs[id]);
      } catch (e) {
        console.error(`Ignoring unreadable remote item ${id}:`, e);
      }
    } else if (current) {
      delete local.itemConfigs[id];
      delete this._base.items[id];
    }
  }

  /** 导出前把其他标签页已写入、但本页还没同步到的数据拉进来，保证备份是最新的 */
  private refreshFromStorage(): void {
    try {
      SECTION_KEYS.forEach(key => this.applyRemoteSection(key, GM_getValue(sectionKey(key), null)));
      const storedItems = new Set(GM_listValues().filter(k => k.startsWith(ITEM_KEY_PREFIX)));
      storedItems.forEach(k => this.applyRemoteItem(k.slice(ITEM_KEY_PREFIX.length), GM_getValue(k, null)));
      Object.keys(this._base.items).forEach(id => {
        if (!storedItems.has(itemKey(id))) this.applyRemoteItem(id, null);
      });
    } catch (e) {
      console.error('Failed to refresh from storage:', e);
    }
  }

  private saveWithDebounce() {
    if (this._saveTimer) window.clearTimeout(this._saveTimer);
    this._saveTimer = window.setTimeout(() => {
      this._saveTimer = null;
      this.save();
    }, SAVE_DEBOUNCE);
  }

  /** 页面关闭/切走时把尚未写入的改动立即写入（防抖窗口内关闭页面不丢数据） */
  private flushPendingSave(force = false): void {
    if (this._saveTimer) {
      window.clearTimeout(this._saveTimer);
      this._saveTimer = null;
      this.save();
    } else if (force) {
      this.save();
    }
  }

  onLocalSave(listener: (changedKeys: string[]) => void): () => void {
    this._saveListeners.add(listener);
    return () => this._saveListeners.delete(listener);
  }

  flushNow(): void {
    this.refreshFromStorage();
    this.flushPendingSave(true);
  }

  listSyncableKeys(): string[] {
    this.refreshFromStorage();
    return [...SECTION_KEYS, ...Object.keys(this._data.value.itemConfigs).map(id => `item:${id}`).filter(isItemRecordKey)];
  }

  getSyncableRecord(key: string): AppData[SectionKey] | SingleItemConfig | undefined {
    const data = this._data.value;
    if (key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates') return data[key];
    if (isItemRecordKey(key)) {
      const id = key.slice(5);
      return Object.prototype.hasOwnProperty.call(data.itemConfigs, id) ? data.itemConfigs[id] : undefined;
    }
  }

  hasSyncableData(key: string): boolean {
    const record = this.getSyncableRecord(key);
    if (key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates') {
      return JSON.stringify(record) !== JSON.stringify(DEFAULT_DATA[key]);
    }
    return record !== undefined;
  }

  getLocalDataStats() {
    this.refreshFromStorage();
    const { tagTree, itemTree, globalTemplates, itemConfigs } = this._data.value;
    const tagPresetCount = Object.values(tagTree.nodes).filter(node => Array.isArray(node?.data?.tags)).length;
    const itemCount = Object.values(itemTree.nodes).filter(node => node?.data).length;
    const templateCount = Object.values(globalTemplates).reduce((sum, templates) => sum + templates.length, 0);
    const itemConfigCount = Object.keys(itemConfigs).length;
    return {
      tagPresetCount, itemCount, templateCount, itemConfigCount,
      hasData: itemConfigCount > 0 || SECTION_KEYS.some(key => this.hasSyncableData(key))
    };
  }

  normalizeCloudRecord(key: string, payload: unknown): AppData[SectionKey] | SingleItemConfig {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error(`无效的云端记录：${key}`);
    }
    const record = JSON.parse(JSON.stringify(payload));
    if (isItemRecordKey(key)) return this.normalizeItemConfig({ ...record, itemId: key.slice(5) });
    if (key === 'globalTemplates') return this.normalizeGlobalTemplates(record);
    if (key === 'tagTree' || key === 'itemTree') {
      const isIdList = (value: unknown): value is string[] =>
        Array.isArray(value) && value.every(id => typeof id === 'string');
      if (!record.nodes || typeof record.nodes !== 'object' || Array.isArray(record.nodes)
        || !isIdList(record.rootIds) || !Object.entries(record.nodes).every(([id, value]) => {
          const node = value as Partial<Node> | null;
          return node && node.id === id && (node.parentId === null || typeof node.parentId === 'string')
            && typeof node.name === 'string' && isIdList(node.children);
        })) {
        throw new Error(`无效的云端节点树：${key}`);
      }
      return record;
    }
    throw new Error(`无效的云端记录键：${key}`);
  }

  applyCloudRecord(key: string, payload: unknown): void {
    const record = this.normalizeCloudRecord(key, payload);
    const raw = JSON.stringify(record);
    const data = this._data.value;
    // Update the baseline before mutating reactive data so the debounced save has nothing to write.
    if (isItemRecordKey(key)) {
      const id = key.slice(5);
      GM_setValue(itemKey(id), raw);
      this._base.items[id] = raw;
      data.itemConfigs[id] = record as SingleItemConfig;
    } else if (key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates') {
      GM_setValue(sectionKey(key), raw);
      this._base.sections[key] = raw;
      if (key === 'tagTree') data.tagTree = record as NodeTree<TagData>;
      else if (key === 'itemTree') data.itemTree = record as NodeTree<ItemData>;
      else data.globalTemplates = record as GlobalTemplateConfig;
    }
  }

  deleteCloudRecord(key: string): void {
    if (isItemRecordKey(key)) {
      const id = key.slice(5);
      GM_deleteValue(itemKey(id));
      delete this._base.items[id];
      delete this._data.value.itemConfigs[id];
    } else if (key === 'tagTree' || key === 'itemTree' || key === 'globalTemplates') {
      const defaults = createDefaultData();
      GM_deleteValue(sectionKey(key));
      this._base.sections[key] = JSON.stringify(defaults[key]);
      if (key === 'tagTree') this._data.value.tagTree = defaults.tagTree;
      else if (key === 'itemTree') this._data.value.itemTree = defaults.itemTree;
      else this._data.value.globalTemplates = defaults.globalTemplates;
    }
  }

  backupBeforeCloudSync(): void {
    this.flushNow();
    GM_setValue('booth-enhancer-cloud-pre-sync-backup', JSON.stringify(this._data.value));
  }

  // === Unity 风格节点操作 ===

  /**
   * 创建节点
   */
  createNode<T>(tree: NodeTree<T>, name: string, data?: T, parentId: string | null = null): Node<T> {
    const id = crypto.randomUUID();
    const node: Node<T> = {
      id,
      parentId,
      name,
      children: [],
      expanded: true,
      data,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    tree.nodes[id] = node;
    
    if (parentId) {
      const parent = tree.nodes[parentId];
      if (parent) parent.children.push(id);
    } else {
      tree.rootIds.push(id);
    }

    this.saveWithDebounce();
    return node;
  }

  /**
   * 删除节点
   */
  deleteNode<T>(tree: NodeTree<T>, id: string) {
    const node = tree.nodes[id];
    if (!node) return;

    // 递归删除所有子节点
    [...node.children].forEach((childId: string) => this.deleteNode(tree, childId));

    // 从父节点移除引用
    if (node.parentId) {
      const parent = tree.nodes[node.parentId];
      if (parent) {
        parent.children = parent.children.filter((cid: string) => cid !== id);
      }
    } else {
      tree.rootIds = tree.rootIds.filter((rid: string) => rid !== id);
    }

    delete tree.nodes[id];
    this.saveWithDebounce();
  }

  /**
   * 移动节点
   */
  moveNode<T>(tree: NodeTree<T>, id: string, targetParentId: string | null) {
    const node = tree.nodes[id];
    if (!node) return;
    if (node.id === targetParentId) return;
    
    // 检查循环引用
    if (targetParentId) {
      let current = tree.nodes[targetParentId];
      while (current) {
        if (current.id === id) return;
        if (!current.parentId) break;
        current = tree.nodes[current.parentId];
      }
    }

    // 从旧父节点移除
    if (node.parentId) {
      const oldParent = tree.nodes[node.parentId];
      if (oldParent) {
        oldParent.children = oldParent.children.filter((cid: string) => cid !== id);
      }
    } else {
      tree.rootIds = tree.rootIds.filter((rid: string) => rid !== id);
    }

    // 添加到新父节点
    if (targetParentId) {
      const newParent = tree.nodes[targetParentId];
      if (newParent) {
        newParent.children.push(id);
      }
    } else {
      tree.rootIds.push(id);
    }

    node.parentId = targetParentId;
    node.updatedAt = Date.now();
    
    this.saveWithDebounce();
  }

  /**
   * 在指定位置插入节点（用于排序）
   */
  insertNodeAt<T>(
    tree: NodeTree<T>, 
    nodeId: string, 
    targetParentId: string | null, 
    index: number
  ) {
    const node = tree.nodes[nodeId];
    if (!node) return;
    
    // 检查循环引用
    if (targetParentId) {
      if (nodeId === targetParentId) return;
      let current = tree.nodes[targetParentId];
      while (current) {
        if (current.id === nodeId) return;
        if (!current.parentId) break;
        current = tree.nodes[current.parentId];
      }
    }

    // 从旧位置移除
    if (node.parentId) {
      const oldParent = tree.nodes[node.parentId];
      if (oldParent) {
        oldParent.children = oldParent.children.filter((cid: string) => cid !== nodeId);
      }
    } else {
      tree.rootIds = tree.rootIds.filter((rid: string) => rid !== nodeId);
    }

    // 插入到新位置
    if (targetParentId) {
      const newParent = tree.nodes[targetParentId];
      if (newParent) {
        newParent.children.splice(index, 0, nodeId);
      }
    } else {
      tree.rootIds.splice(index, 0, nodeId);
    }

    node.parentId = targetParentId;
    node.updatedAt = Date.now();
    
    this.saveWithDebounce();
  }

  /**
   * 重命名节点
   */
  renameNode<T>(tree: NodeTree<T>, id: string, newName: string) {
    const node = tree.nodes[id];
    if (!node) return;
    
    node.name = newName;
    node.updatedAt = Date.now();
    this.saveWithDebounce();
  }

  // ===== 导出方法 =====

  exportTags(): TagsData {
    this.refreshFromStorage();
    return { tagTree: this._data.value.tagTree };
  }

  exportItems(): ItemsData {
    this.refreshFromStorage();
    return { itemTree: this._data.value.itemTree };
  }

  exportTemplates(): TemplatesData {
    this.refreshFromStorage();
    return { globalTemplates: this._data.value.globalTemplates };
  }

  exportSingleItem(itemId: string): SingleItemConfig | null {
    const config = this._data.value.itemConfigs[itemId];
    return config || null;
  }

  exportAllItems(): Record<string, SingleItemConfig> {
    this.refreshFromStorage();
    return { ...this._data.value.itemConfigs };
  }

  // ===== 导入方法 =====

  importTags(data: TagsData): void {
    if (!data.tagTree || !data.tagTree.nodes) {
      throw new Error('无效的标签数据格式');
    }
    this._data.value.tagTree = data.tagTree;
  }

  importItems(data: ItemsData): void {
    if (!data.itemTree || !data.itemTree.nodes) {
      throw new Error('无效的商品数据格式');
    }
    this._data.value.itemTree = data.itemTree;
  }

  importTemplates(data: TemplatesData): void {
    if (!data.globalTemplates) {
      throw new Error('无效的模板数据格式');
    }
    // 导入的可能是旧版本备份，必须补齐并迁移后才能使用
    this._data.value.globalTemplates = this.normalizeGlobalTemplates(data.globalTemplates);
  }

  importSingleItem(config: SingleItemConfig, options?: { replace?: boolean }): boolean {
    if (!config.itemId) {
      throw new Error('商品配置缺少 itemId');
    }
    
    const exists = !!this._data.value.itemConfigs[config.itemId];
    
    // 如果已存在且不强制替换，返回 false 让调用方处理
    if (exists && !options?.replace) {
      return false;
    }
    
    // 导入的可能是旧版本备份，必须补齐并迁移后才能使用
    this._data.value.itemConfigs[config.itemId] = this.normalizeItemConfig(config);
    return true;
  }

  importAllFromZip(files: Record<string, any>): ImportResult {
    const errors: string[] = [];
    
    // 导入全局数据
    if (files['tags.json']) {
      try {
        this.importTags(files['tags.json']);
      } catch (e) {
        errors.push('标签数据');
      }
    }
    
    if (files['items.json']) {
      try {
        this.importItems(files['items.json']);
      } catch (e) {
        errors.push('商品列表');
      }
    }
    
    if (files['templates.json']) {
      try {
        this.importTemplates(files['templates.json']);
      } catch (e) {
        errors.push('全局模板');
      }
    }
    
    // 导入所有商品配置（item-*.json）
    for (const [filename, data] of Object.entries(files)) {
      if (filename.startsWith('item-') && filename.endsWith('.json')) {
        try {
          this.importSingleItem(data as SingleItemConfig, { replace: true });
        } catch (e) {
          errors.push(`商品配置 ${filename}`);
        }
      }
    }
    
    return { success: errors.length === 0, failedParts: errors };
  }

  importAllFromJSON(importData: any): ImportResult {
    const errors: string[] = [];
    
    // 检查数据格式
    if (!importData.data) {
      throw new Error('无效的备份文件格式');
    }
    
    const { tags, items, templates, itemConfigs } = importData.data;

    // 导入会整体覆盖现有数据：先备份当前存储，并保存内存快照，任一部分失败就整体回滚，
    // 避免留下新旧混合的半成品数据。
    const backupRaw = JSON.stringify(this._data.value);
    this.backupRaw(backupRaw, 'pre-import');
    const rollbackTo = JSON.parse(backupRaw) as AppData;

    // 导入全局数据
    if (tags) {
      try {
        this.importTags(tags);
      } catch (e) {
        errors.push('标签数据');
      }
    }
    
    if (items) {
      try {
        this.importItems(items);
      } catch (e) {
        errors.push('商品列表');
      }
    }
    
    if (templates) {
      try {
        this.importTemplates(templates);
      } catch (e) {
        errors.push('全局模板');
      }
    }
    
    // 导入所有商品配置
    if (itemConfigs) {
      for (const [itemId, config] of Object.entries(itemConfigs)) {
        try {
          this.importSingleItem(config as SingleItemConfig, { replace: true });
        } catch (e) {
          errors.push(`商品配置 ${itemId}`);
        }
      }
    }

    if (errors.length > 0) {
      // 回滚到导入前的状态（导入前的完整数据另有一份存储备份）
      this._data.value.tagTree = rollbackTo.tagTree;
      this._data.value.itemTree = rollbackTo.itemTree;
      this._data.value.globalTemplates = rollbackTo.globalTemplates;
      this._data.value.itemConfigs = rollbackTo.itemConfigs;
    }

    return { success: errors.length === 0, failedParts: errors };
  }

  /**
   * 导出数据为 JSON（保留用于向后兼容）
   */
  exportData(): string {
    return JSON.stringify(this._data.value, null, 2);
  }
}
