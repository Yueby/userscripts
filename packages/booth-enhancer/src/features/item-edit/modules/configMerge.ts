/**
 * 多标签页数据合并（三方合并：base = 本页上次与存储同步时的版本，local = 本页当前，remote = 存储里最新）。
 * 规则统一为：本页相对 base 改过的条目以本页为准，没改过的条目取 remote（含 remote 的新增/删除）。
 * 这样多个标签页同时改同一份共享数据（标签树/商品树/模板）时，各改各的互不覆盖。
 */
import type { GlobalTemplateConfig, Node, NodeTree, SingleItemConfig, VariationData } from '../config-types';
import { createDefaultSingleItemConfig } from '../config-types';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(v: T): T => v === undefined ? v : JSON.parse(JSON.stringify(v));

/** 按 id 合并数组（用于各类模板列表） */
export function mergeById<T extends { id: string }>(
  base: T[] | undefined,
  local: T[],
  remote: T[]
): T[] {
  // 有元素没有 id 时无法按条目合并，退回以本页为准
  if (![...(base ?? []), ...local, ...remote].every(x => x && typeof x.id === 'string')) return local;

  const baseMap = new Map((base || []).map(x => [x.id, x]));
  const remoteMap = new Map(remote.map(x => [x.id, x]));
  const localIds = new Set(local.map(x => x.id));
  const out: T[] = [];

  for (const item of local) {
    const baseItem = baseMap.get(item.id);
    if (!baseItem || !same(item, baseItem)) {
      out.push(item); // 本页新增或改过
      continue;
    }
    const remoteItem = remoteMap.get(item.id);
    if (remoteItem) out.push(remoteItem); // 本页没动：取最新；remote 已删除则丢弃
  }
  for (const item of remote) {
    if (!localIds.has(item.id) && !baseMap.has(item.id)) out.push(item); // remote 新增
  }
  return out;
}

export function mergeStringSet(base: string[] | undefined, local: string[], remote: string[]): string[] {
  const baseSet = new Set(base);
  const remoteSet = new Set(remote);
  return [...new Set([
    ...local.filter(value => !baseSet.has(value) || remoteSet.has(value)),
    ...remote.filter(value => !baseSet.has(value))
  ])];
}

export function mergeVariations(
  base: VariationData[] | undefined,
  local: VariationData[],
  remote: VariationData[]
): VariationData[] {
  const withIds = (variations: VariationData[]) => {
    const counts = new Map<string, number>();
    return variations.map(value => {
      const name = (value.name || '').trim().toLowerCase();
      const key = `${value.isFullset ? 'fullset' : 'normal'}:${name}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      // Escape literal # so a name ending in #2 stays distinct from a duplicate.
      const id = key.replace(/#/g, '##');
      return { id: count === 1 ? id : `${id}#${count}`, value };
    });
  };
  return mergeById(base && withIds(base), withIds(local), withIds(remote))
    .map(({ value }) => clone(value));
}

export function mergeItemConfig(
  base: SingleItemConfig | undefined,
  local: SingleItemConfig,
  remote: SingleItemConfig
): SingleItemConfig {
  const itemId = local.itemId || remote.itemId;
  const defaults = createDefaultSingleItemConfig(itemId);
  const pick = <T>(previous: T | undefined, current: T | undefined, incoming: T | undefined, fallback: T): T => {
    if (base) return clone((same(current, previous) ? incoming : current) ?? fallback);
    const nonEmpty = current != null && (typeof current !== 'string' || !!current.trim());
    return clone(nonEmpty && !same(current, fallback) ? current : incoming ?? current ?? fallback);
  };
  const pickField = <K extends keyof SingleItemConfig>(key: K) =>
    pick(base?.[key], local[key], remote[key], defaults[key]);
  const pickTemplate = (key: keyof SingleItemConfig['selectedTemplates']) => pick(
    base?.selectedTemplates?.[key],
    local.selectedTemplates?.[key],
    remote.selectedTemplates?.[key],
    defaults.selectedTemplates[key]
  );
  const pickPrice = (key: keyof SingleItemConfig['pricing']) => pick(
    base?.pricing?.[key],
    local.pricing?.[key],
    remote.pricing?.[key],
    defaults.pricing[key]
  );
  const commonFiles = local.commonFiles || remote.commonFiles
    ? mergeStringSet(base?.commonFiles, local.commonFiles ?? [], remote.commonFiles ?? [])
    : undefined;
  return {
    itemId,
    itemName: pickField('itemName'),
    itemType: pickField('itemType'),
    itemTypeName: pickField('itemTypeName'),
    useSmartLogic: pickField('useSmartLogic'),
    customDescription: pickField('customDescription'),
    selectedTemplates: {
      nameTemplateId: pickTemplate('nameTemplateId'),
      descriptionTemplateId: pickTemplate('descriptionTemplateId'),
      discountTemplateId: pickTemplate('discountTemplateId'),
      discountIndicatorTemplateId: pickTemplate('discountIndicatorTemplateId')
    },
    discount: {
      enabled: pick(base?.discount?.enabled, local.discount?.enabled, remote.discount?.enabled, false),
      periods: clone(mergeById(base?.discount?.periods, local.discount?.periods ?? [], remote.discount?.periods ?? []))
    },
    pricing: {
      normalVariationPrice: pickPrice('normalVariationPrice'),
      fullsetPrice: pickPrice('fullsetPrice')
    },
    sections: clone(mergeById(base?.sections, local.sections ?? [], remote.sections ?? [])),
    variations: mergeVariations(base?.variations, local.variations ?? [], remote.variations ?? []),
    commonFiles,
    tagNodeIds: mergeStringSet(base?.tagNodeIds, local.tagNodeIds ?? [], remote.tagNodeIds ?? [])
  };
}

/** 合并全局模板：每类模板列表各自按 id 合并 */
export function mergeTemplates(
  base: GlobalTemplateConfig | undefined,
  local: GlobalTemplateConfig,
  remote: GlobalTemplateConfig
): GlobalTemplateConfig {
  const out = { ...local } as any;
  (Object.keys(local) as Array<keyof GlobalTemplateConfig>).forEach(key => {
    const l = local[key] as any[];
    const r = remote[key] as any[] | undefined;
    if (!Array.isArray(l) || !Array.isArray(r)) return;
    out[key] = mergeById(base?.[key] as any[] | undefined, l, r);
  });
  return out;
}

/** 合并节点树：按节点 id 三方合并，再根据 parentId 重建 children / rootIds 保证结构一致 */
export function mergeNodeTree<T>(
  base: NodeTree<T> | undefined,
  local: NodeTree<T>,
  remote: NodeTree<T>
): NodeTree<T> {
  const baseNodes = base?.nodes ?? {};
  const ids = new Set([
    ...Object.keys(local.nodes),
    ...Object.keys(remote.nodes),
    ...Object.keys(baseNodes)
  ]);

  const nodes: Record<string, Node<T>> = Object.create(null);
  const getNode = (source: Record<string, Node<T>>, id: string) =>
    Object.prototype.hasOwnProperty.call(source, id) ? source[id] : undefined;
  ids.forEach(id => {
    const l = getNode(local.nodes, id);
    const r = getNode(remote.nodes, id);
    const b = getNode(baseNodes, id);
    if (!same(l, b)) {
      if (l) nodes[id] = clone(l); // 本页新增/改过；本页删除则不保留
    } else if (r) {
      nodes[id] = clone(r); // 本页没动：取最新；remote 已删除则不保留
    }
  });

  // 父节点已不存在（被另一页删除）的节点提到根
  Object.values(nodes).forEach(n => {
    if (n.parentId && !nodes[n.parentId]) n.parentId = null;
  });

  // 按 parentId 分组，作为 children / rootIds 的权威来源
  const byParent = new Map<string | null, Node<T>[]>();
  Object.values(nodes).forEach(n => {
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  });

  const orderChildren = (preferred: string[], parentId: string | null): string[] => {
    const actual = byParent.get(parentId) ?? [];
    const actualIds = new Set(actual.map(n => n.id));
    const out: string[] = [];
    const seen = new Set<string>();
    preferred.forEach(id => {
      if (actualIds.has(id) && !seen.has(id)) {
        out.push(id);
        seen.add(id);
      }
    });
    actual
      .filter(n => !seen.has(n.id))
      .sort((a, b) => a.createdAt - b.createdAt)
      .forEach(n => out.push(n.id));
    return out;
  };

  Object.values(nodes).forEach(n => {
    n.children = orderChildren(n.children || [], n.id);
  });

  const rootPreferred = same(local.rootIds, base?.rootIds) ? remote.rootIds : local.rootIds;
  return { rootIds: orderChildren(rootPreferred || [], null), nodes };
}
