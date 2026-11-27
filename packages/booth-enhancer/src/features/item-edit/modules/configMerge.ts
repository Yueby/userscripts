/**
 * 多标签页数据合并（三方合并：base = 本页上次与存储同步时的版本，local = 本页当前，remote = 存储里最新）。
 * 规则统一为：本页相对 base 改过的条目以本页为准，没改过的条目取 remote（含 remote 的新增/删除）。
 * 这样多个标签页同时改同一份共享数据（标签树/商品树/模板）时，各改各的互不覆盖。
 */
import type { GlobalTemplateConfig, Node, NodeTree } from '../config-types';

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** 按 id 合并数组（用于各类模板列表） */
export function mergeById<T extends { id: string }>(
  base: T[] | undefined,
  local: T[],
  remote: T[]
): T[] {
  // 有元素没有 id 时无法按条目合并，退回以本页为准
  if (![...local, ...remote].every(x => x && typeof x.id === 'string')) return local;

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

  const nodes: Record<string, Node<T>> = {};
  ids.forEach(id => {
    const l = local.nodes[id];
    const r = remote.nodes[id];
    const b = baseNodes[id];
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
