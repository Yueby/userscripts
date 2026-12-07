import { GM_getValue, GM_setValue, GM_xmlhttpRequest } from '$';
import { isGenericModelTag } from '../features/item-edit/utils/fileNameMatcher';
import { extractNameTokens } from '../features/item-edit/utils/tagWorkflow';
import { enqueueTagRequest, normalizeTag, parseTagCount, recordTagHeat, uniqueTags } from './tagHeat';

export interface ProbeTag {
  tag: string;
  count: number;
  ratio: number;
  isQuery?: true;
}

export interface ProbeResult {
  query: string;
  sampled: number;
  failed: number;
  tags: ProbeTag[];
  fetchedAt: number;
  requestedSample?: number;
  filterCrowded?: boolean;
  crowdedSkipped?: number;
  crowdedFallback?: boolean;
}

export interface BoothItemMeta {
  itemId: string;
  itemName: string;
  authorName: string;
  itemUrl: string;
  tags: string[];
}

export interface KnownModelRef {
  id: string;
  name: string;
  tags?: string[];
}

export const PROBE_SAMPLE_DEFAULT = 20;

const CACHE_KEY = 'booth-enhancer-tag-probe-v1';
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const CACHE_LIMIT = 50;
const ITEMS_URL = 'https://booth.pm/ja/items';
const MAX_ITEM_TAGS_DEFAULT = 50;

type ProbeCache = Record<string, ProbeResult>;

function normalizeSample(sample = PROBE_SAMPLE_DEFAULT): number {
  return Number.isNaN(sample) ? PROBE_SAMPLE_DEFAULT : Math.max(5, Math.min(40, Math.trunc(sample)));
}

export function getCachedProbe(
  query: string,
  opts?: { sample?: number; filterCrowded?: boolean },
): ProbeResult | null {
  const key = normalizeTag(query);
  const stored = GM_getValue<ProbeCache>(CACHE_KEY, {});
  if (!Object.prototype.hasOwnProperty.call(stored, key)) return null;
  const result = stored[key];
  if (opts && (
    result.requestedSample !== normalizeSample(opts.sample) ||
    result.filterCrowded !== (opts.filterCrowded ?? true)
  )) return null;
  return Date.now() - result.fetchedAt < CACHE_TTL ? result : null;
}

function cacheProbe(key: string, result: ProbeResult): void {
  const stored = GM_getValue<ProbeCache>(CACHE_KEY, {});
  const newest = Object.entries({ ...stored, [key]: result })
    .sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt)
    .slice(0, CACHE_LIMIT);
  GM_setValue(CACHE_KEY, Object.fromEntries(newest));
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a === b ? 0 : 1;
}

export function buildOtherModelTagMap(
  query: string,
  knownModels: KnownModelRef[],
  excludeIds?: ReadonlySet<string>,
): Map<string, string> {
  const normalizedQuery = normalizeTag(query);
  const tagOwners = new Map<string, Set<string>>();
  for (const model of knownModels) {
    for (const tag of model.tags ?? []) {
      const key = normalizeTag(tag);
      const owners = tagOwners.get(key) ?? new Set<string>();
      owners.add(model.id);
      tagOwners.set(key, owners);
    }
  }

  const matchesQuery = (key: string) => key === normalizedQuery
    || (normalizedQuery.length >= 2 && key.includes(normalizedQuery));
  const otherModelTags = new Map<string, string>();
  for (const model of knownModels) {
    const name = model.name.trim();
    const nameKey = normalizeTag(name);
    if (!nameKey || excludeIds?.has(model.id) || matchesQuery(nameKey)
      || (nameKey.length >= 2 && normalizedQuery.includes(nameKey))) continue;

    const segments = extractNameTokens(name).map(normalizeTag);
    const identifiers = [nameKey, ...segments];
    for (const tag of model.tags ?? []) {
      const key = normalizeTag(tag);
      if (tagOwners.get(key)?.size === 1 && (key.endsWith('対応') || segments.some(segment => key.includes(segment)))) {
        identifiers.push(key);
      }
    }

    for (const key of identifiers) {
      if (key && !matchesQuery(key) && !isGenericModelTag(key) && !otherModelTags.has(key)) {
        otherModelTags.set(key, name);
      }
    }
  }
  return otherModelTags;
}

export function aggregateProbeTags(listOfTagArrays: string[][], sampled: number): ProbeTag[] {
  const totals = new Map<string, { count: number; spellings: Map<string, number> }>();

  for (const tags of listOfTagArrays) {
    const seen = new Set<string>();
    for (const tag of new Set(tags.map(tag => tag.trim()))) {
      const key = normalizeTag(tag);
      if (!key) continue;
      let total = totals.get(key);
      if (!total) {
        total = { count: 0, spellings: new Map() };
        totals.set(key, total);
      }
      if (!seen.has(key)) {
        seen.add(key);
        total.count++;
      }
      total.spellings.set(tag, (total.spellings.get(tag) ?? 0) + 1);
    }
  }

  return [...totals.entries()]
    .sort(([a, left], [b, right]) => right.count - left.count || compareText(a, b))
    .map(([, { count, spellings }]) => {
      const [[tag]] = [...spellings.entries()]
        .sort(([a, left], [b, right]) => right - left || compareText(a, b));
      return { tag, count, ratio: sampled > 0 ? count / sampled : 0 };
    });
}

function abortError(): DOMException {
  return new DOMException('请求已取消', 'AbortError');
}

async function requestPage(url: string, signal: AbortSignal): Promise<string> {
  let request: ReturnType<typeof GM_xmlhttpRequest> | undefined;
  const abort = () => request?.abort();

  try {
    return await new Promise((resolve, reject) => {
      request = GM_xmlhttpRequest({
        method: 'GET',
        url,
        anonymous: true,
        timeout: 12000,
        onload(response) {
          if (response.status === 200) resolve(response.responseText);
          else reject(new Error('HTTP 状态码 ' + response.status));
        },
        onerror: () => reject(new Error('网络请求失败')),
        ontimeout: () => reject(new Error('请求超时')),
        onabort: () => reject(abortError()),
      });
      signal.addEventListener('abort', abort, { once: true });
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const requests = new Map<string, {
  controller: AbortController;
  promise: Promise<string>;
  waiters: number;
}>();

function fetchPage(url: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(abortError());

  let pending = requests.get(url);
  if (!pending) {
    const controller = new AbortController();
    const promise = enqueueTagRequest(() => requestPage(url, controller.signal), controller.signal);
    pending = { controller, promise, waiters: 0 };
    requests.set(url, pending);
  }
  const request = pending;
  request.waiters++;

  return new Promise((resolve, reject) => {
    const release = () => {
      signal?.removeEventListener('abort', cancel);
      if (--request.waiters === 0) requests.delete(url);
    };
    const cancel = () => {
      release();
      reject(abortError());
      if (request.waiters === 0) request.controller.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    void request.promise.then(
      body => {
        if (signal?.aborted) return;
        release();
        resolve(body);
      },
      error => {
        if (signal?.aborted) return;
        release();
        reject(error);
      },
    );
  });
}

type ProductData = { name?: unknown; shop?: { name?: unknown }; url?: unknown; tags?: unknown };

function parseProductTags(item: ProductData | null): string[] {
  if (!Array.isArray(item?.tags)) throw new Error('商品缺少标签数据');
  return (item.tags as unknown[]).flatMap(tag => {
    if (!tag || typeof tag !== 'object') return [];
    const { name } = tag as { name?: unknown };
    return typeof name === 'string' ? [name] : [];
  });
}

async function fetchProductTags(id: string, signal?: AbortSignal): Promise<string[]> {
  const json = await fetchPage(ITEMS_URL + '/' + id + '.json', signal);
  return parseProductTags(JSON.parse(json) as ProductData | null);
}

export function extractBoothItemId(input: string): string | null {
  const value = input.trim();
  if (/^\d+$/.test(value)) return value;

  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.hostname !== 'booth.pm' && !url.hostname.endsWith('.booth.pm')) return null;
    return url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?items\/(\d+)(?:\/edit)?\/?$/i)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function fetchBoothItemMeta(urlOrId: string, signal?: AbortSignal): Promise<BoothItemMeta> {
  const itemId = extractBoothItemId(urlOrId);
  if (!itemId) throw new Error('请输入有效的 BOOTH 商品链接或商品 ID');

  const fallbackUrl = ITEMS_URL + '/' + itemId;
  const json = await fetchPage(fallbackUrl + '.json', signal);
  let item: ProductData | null;
  try {
    item = JSON.parse(json) as ProductData | null;
  } catch {
    throw new Error('无法读取 BOOTH 商品数据');
  }

  const itemName = typeof item?.name === 'string' ? item.name.trim() : '';
  if (!itemName) throw new Error('BOOTH 商品缺少名称');
  const authorName = typeof item?.shop?.name === 'string' ? item.shop.name.trim() : '';
  const itemUrl = (typeof item?.url === 'string' && item.url.trim()) || fallbackUrl;
  return { itemId, itemName, authorName, itemUrl, tags: uniqueTags(parseProductTags(item)) };
}

export async function probeModelTags(
  query: string,
  opts?: {
    sample?: number;
    filterCrowded?: boolean;
    maxItemTags?: number;
    force?: boolean;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<ProbeResult> {
  const signal = opts?.signal;
  if (signal?.aborted) throw abortError();

  query = query.trim();
  const key = normalizeTag(query);
  const requestedSample = normalizeSample(opts?.sample);
  const filterCrowded = opts?.filterCrowded ?? true;
  const maxItemTags = opts?.maxItemTags ?? MAX_ITEM_TAGS_DEFAULT;
  const canCache = !filterCrowded || maxItemTags === MAX_ITEM_TAGS_DEFAULT;
  if (!opts?.force && canCache) {
    const cached = getCachedProbe(query, { sample: requestedSample, filterCrowded });
    if (cached) return cached;
  }

  let html: string;
  try {
    html = await fetchPage(ITEMS_URL + '?tags%5B%5D=' + encodeURIComponent(query) + '&sort=popularity', signal);
  } catch {
    if (signal?.aborted) throw abortError();
    throw new Error('无法获取该标签的商品列表');
  }
  if (signal?.aborted) throw abortError();
  try {
    recordTagHeat(query, parseTagCount(html));
  } catch {
    // 搜索结果数量无法识别时仍可探测商品标签。
  }

  const ids = [...new Set([...html.matchAll(/data-product-id="(\d+)"/g)].map(match => match[1]))]
    .slice(0, requestedSample);
  let done = 0;
  opts?.onProgress?.(done, ids.length);
  const results = await Promise.all(ids.map(async id => {
    let tags: string[] | null = null;
    try {
      tags = await fetchProductTags(id, signal);
    } catch {
      if (signal?.aborted) throw abortError();
    }
    if (signal?.aborted) throw abortError();
    opts?.onProgress?.(++done, ids.length);
    return tags;
  }));
  if (signal?.aborted) throw abortError();

  const successful = results.filter(result => result !== null);
  if (ids.length > 0 && successful.length === 0) throw new Error('无法获取任何样本商品的标签');

  let samples = successful;
  let crowdedFallback = false;
  if (filterCrowded) {
    const filtered = successful.filter(tags => tags.length <= maxItemTags);
    if (filtered.length >= 3 || (successful.length < 3 && filtered.length >= 1)) {
      samples = filtered;
    } else {
      crowdedFallback = filtered.length < successful.length;
    }
  }

  const sampled = samples.length;
  const tags = aggregateProbeTags(samples, sampled);
  const queryTag = tags.find(({ tag }) => normalizeTag(tag) === key);
  if (queryTag) queryTag.isQuery = true;

  const result: ProbeResult = {
    query, sampled, failed: ids.length - successful.length, tags, fetchedAt: Date.now(),
    requestedSample, filterCrowded, crowdedSkipped: successful.length - sampled, crowdedFallback,
  };
  if (canCache) cacheProbe(key, result);
  return result;
}
