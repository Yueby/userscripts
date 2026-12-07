import type { ItemEditAPI } from '../../../api/item-edit';
import {
  normalizeTag, pickTagsWithinLimit, pickTagsWithinLimitByGroups, refreshTagHeat, TAG_LIMIT, uniqueTags,
} from '../../../utils/tagHeat';
import type { TagGroup } from '../../../utils/tagHeat';
import type { KnownModelRef } from '../../../utils/tagProbe';
import type { ItemData, Node, NodeTree, SingleItemConfig, TagData } from '../config-types';
import { isGenericModelTag } from './fileNameMatcher';

export function extractNameTokens(name: string): string[] {
  return uniqueTags(name.split(/[-–—|/／『』「」()（）【】]/))
    .filter(token => normalizeTag(token).length >= 2 && !isGenericModelTag(token));
}

export function collectAdaptedItemNodes(
  itemConfig: SingleItemConfig,
  itemTree: NodeTree<ItemData>,
): Node<ItemData>[] {
  const ids = new Set(
    itemConfig.variations
      .filter(variation => !variation.isFullset)
      .flatMap(variation => Object.values(variation.fileItemMap ?? {}).flat()),
  );
  return [...ids].flatMap(id => {
    const node = itemTree.nodes[id];
    return node?.data ? [node] : [];
  });
}

function modelNameKeys(name: string): string[] {
  return uniqueTags([name, ...extractNameTokens(name)])
    .filter(token => !isGenericModelTag(token))
    .map(token => normalizeTag(token).replace(/\s*対応$/, ''))
    .filter(Boolean);
}

function containsName(text: string, name: string): boolean {
  if (name.length < 2) return false;
  if (!/^[a-z0-9]/.test(name) && !/[a-z0-9]$/.test(name)) return text.includes(name);

  for (let index = text.indexOf(name); index !== -1; index = text.indexOf(name, index + 1)) {
    const joinedStart = /^[a-z0-9]/.test(name) && /[a-z0-9]/.test(text.charAt(index - 1));
    const joinedEnd = /[a-z0-9]$/.test(name) && /[a-z0-9]/.test(text.charAt(index + name.length));
    if (!joinedStart && !joinedEnd) return true;
  }
  return false;
}

export function resolveTagNodeIdsForItem(itemNode: Node<ItemData>, tagTree: NodeTree<TagData>): string[] {
  const explicit = [...new Set(itemNode.data?.tagNodeIds ?? [])]
    .filter(id => tagTree.nodes[id]?.data?.tags?.length);
  if (explicit.length) return explicit;

  const itemKeys = [itemNode.data?.itemName ?? '', itemNode.name].flatMap(modelNameKeys);
  return Object.entries(tagTree.nodes).flatMap(([id, node]) => {
    if (!node.data?.tags?.length) return [];
    const matches = modelNameKeys(node.name).some(tagKey => itemKeys.some(itemKey =>
      itemKey === tagKey || containsName(itemKey, tagKey) || containsName(tagKey, itemKey),
    ));
    return matches ? [id] : [];
  });
}

export function findUnmatchedAdaptedItems(
  itemConfig: SingleItemConfig,
  itemTree: NodeTree<ItemData>,
  tagTree: NodeTree<TagData>,
): Node<ItemData>[] {
  const selected = new Set(itemConfig.tagNodeIds ?? []);
  return collectAdaptedItemNodes(itemConfig, itemTree)
    .filter(node => !resolveTagNodeIdsForItem(node, tagTree).some(id => selected.has(id)));
}

export function buildTagGroupsForNodes(
  nodeIds: string[],
  tagTree: NodeTree<TagData>,
  minKeepPerNode = 2,
): TagGroup[] {
  return [...new Set(nodeIds)].flatMap(id => {
    const tags = tagTree.nodes[id]?.data?.tags;
    return tags?.length ? [{ id, tags, minKeep: minKeepPerNode }] : [];
  });
}

export function planGroupedTags(
  groups: TagGroup[],
  existingTags: string[],
  existingCount = existingTags.length,
  limit = TAG_LIMIT,
) {
  const existing = new Set(existingTags.map(normalizeTag));
  const filtered = groups.map(group => ({
    ...group,
    tags: group.tags.filter(tag => !existing.has(normalizeTag(tag))),
  }));
  return pickTagsWithinLimitByGroups(filtered, existingCount, limit);
}

export function buildKnownModelsFromTrees(
  itemTree: NodeTree<ItemData>,
  tagTree: NodeTree<TagData>,
): KnownModelRef[] {
  const items = Object.values(itemTree.nodes).flatMap(node => {
    const name = node.data?.itemName?.trim();
    return name ? [{ id: node.id, name }] : [];
  });
  const presets = Object.values(tagTree.nodes).flatMap(node => {
    const name = node.name.trim();
    const tags = node.data?.tags;
    return name && tags?.length ? [{ id: node.id, name, tags }] : [];
  });
  return [...items, ...presets];
}

interface ApplyTagsResult {
  added: string[];
  dropped: string[];
  failed: string[];
  alreadyExists: boolean;
}

function isGroupedInput(input: string[] | TagGroup[]): input is TagGroup[] {
  return typeof input[0] === 'object';
}

export async function applyTagsToPage(
  api: ItemEditAPI,
  input: string[] | TagGroup[],
  opts?: { refreshHeatOnOverflow?: boolean; limit?: number },
): Promise<ApplyTagsResult> {
  const plan = () => {
    const existingTags = api.getTagTexts();
    const existingCount = api.getTagCount();
    if (isGroupedInput(input)) return planGroupedTags(input, existingTags, existingCount, opts?.limit);

    const existing = new Set(existingTags.map(normalizeTag));
    const candidates = input.filter(tag => !existing.has(normalizeTag(tag)));
    return pickTagsWithinLimit(candidates, existingCount, opts?.limit);
  };

  let { picked, dropped } = plan();
  if (opts?.refreshHeatOnOverflow !== false && picked.length && dropped.length) {
    await refreshTagHeat([...picked, ...dropped]).catch(() => {});
    ({ picked, dropped } = plan());
  }

  const { added, failed } = picked.length
    ? await api.addTags(picked)
    : { added: [], failed: [] };
  return { added, dropped, failed, alreadyExists: !added.length && !dropped.length && !failed.length };
}

export function formatApplyTagsToast(
  { added, dropped, failed, alreadyExists }: ApplyTagsResult,
): { type: 'success' | 'warning' | 'error' | 'info'; message: string } {
  if (alreadyExists) return { type: 'info', message: '所有标签已存在，无需添加' };

  const message = ['已添加 ' + added.length + ' 个标签'];
  if (dropped.length) message.push(dropped.length + ' 个标签超出上限，已省略');
  if (failed.length) message.push(failed.length + ' 个标签添加失败：' + failed.join('、'));
  const type = failed.length ? 'error' : dropped.length ? 'warning' : 'success';
  return { type, message: message.join('，') };
}
