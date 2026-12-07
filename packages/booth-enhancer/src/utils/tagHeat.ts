import { GM_getValue, GM_setValue, GM_xmlhttpRequest } from '$';
import { ref } from 'vue';

export const TAG_LIMIT = 100;
export const HOT_HEAT_THRESHOLD = 1000;
export const WARM_HEAT_THRESHOLD = 100;
export const COLD_HEAT_THRESHOLD = 1;

const CACHE_KEY = 'booth-enhancer-tag-heat-v1';
const CACHE_TTL = 24 * 60 * 60 * 1000;
const CACHE_LIMIT = 2000;
const REQUEST_CONCURRENCY = 3;
const REQUEST_SPACING = 150;

type CacheEntry = { count: number; at: number };

const stored = GM_getValue<Record<string, CacheEntry>>(CACHE_KEY, {});
const cache = new Map(
  Object.entries(stored)
    .sort(([, a], [, b]) => a.at - b.at)
    .slice(-CACHE_LIMIT),
);
export const tagHeatVersion = ref(0);
let unsavedEntries = 0;

export function normalizeTag(tag: string): string {
  return tag.trim().normalize('NFKC').toLowerCase();
}

export function uniqueTags(tags: string[]): string[] {
  const unique = new Map<string, string>();
  for (const tag of tags) {
    const key = normalizeTag(tag);
    if (key && !unique.has(key)) unique.set(key, tag.trim());
  }
  return [...unique.values()];
}

export function parseTagCount(html: string): number {
  const page = new DOMParser().parseFromString(html, 'text/html');
  const body = (page.body.textContent ?? '').replace(/\s+/g, ' ');
  const match = body.match(/対象商品\s*([\d,]+)\s*件/)
    ?? body.match(/通販・ダウンロード商品は\s*([\d,]+)\s*件/)
    ?? page.title.match(/([\d,]+)点を通販/);
  if (match) {
    const count = Number(match[1].replace(/,/g, ''));
    if (/\d/.test(match[1]) && Number.isSafeInteger(count)) return count;
  }
  if (/該当する商品が見つかりません|検索条件に一致する商品が見つかりません/.test(body)) {
    return 0;
  }
  throw new Error('未能识别 BOOTH 搜索结果中的商品数量');
}

export function fetchTagCount(tag: string): Promise<number> {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: 'GET',
      url: 'https://booth.pm/ja/items?tags%5B%5D=' + encodeURIComponent(tag),
      anonymous: true,
      timeout: 12000,
      onload(response) {
        if (response.status !== 200) {
          reject(new Error(`HTTP 状态码 ${response.status}`));
          return;
        }
        try {
          resolve(parseTagCount(response.responseText));
        } catch (error) {
          reject(error);
        }
      },
      onerror: () => reject(new Error('网络请求失败')),
      ontimeout: () => reject(new Error('请求超时')),
      onabort: () => reject(new Error('请求已取消')),
    });
  });
}

export function getTagHeat(tag: string): { count: number; stale: boolean } | null {
  void tagHeatVersion.value;
  const entry = cache.get(normalizeTag(tag));
  return entry ? { count: entry.count, stale: Date.now() - entry.at >= CACHE_TTL } : null;
}

export function formatHeat(count: number): string {
  return count.toLocaleString('en-US');
}

export function heatLevel(count: number): 'hot' | 'warm' | 'cold' | 'none' {
  if (count >= HOT_HEAT_THRESHOLD) return 'hot';
  if (count >= WARM_HEAT_THRESHOLD) return 'warm';
  if (count >= COLD_HEAT_THRESHOLD) return 'cold';
  return 'none';
}

export function getTagHeatTitle(tag: string): string | undefined {
  const heat = getTagHeat(tag);
  const entry = cache.get(normalizeTag(tag));
  if (!heat || !entry) return undefined;

  const minutes = Math.max(0, Math.floor((Date.now() - entry.at) / 60000));
  let age = minutes === 0 ? '不到 1 分钟' : `${minutes} 分钟`;
  if (minutes >= 1440) age = `${Math.floor(minutes / 1440)} 天`;
  else if (minutes >= 60) age = `${Math.floor(minutes / 60)} 小时`;
  const description = heat.count === 0
    ? '无商品使用该标签（零结果）'
    : `约 ${formatHeat(heat.count)} 件商品使用该标签`;
  return `${description}（数据于 ${age}前获取${heat.stale ? '，已过期' : ''}）`;
}

function saveCache(): void {
  if (unsavedEntries === 0) return;
  GM_setValue(CACHE_KEY, Object.fromEntries(cache));
  unsavedEntries = 0;
}

function cacheCount(key: string, count: number): void {
  cache.delete(key);
  cache.set(key, { count, at: Date.now() });
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  tagHeatVersion.value++;
  unsavedEntries++;
}

export function recordTagHeat(tag: string, count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) return;
  const key = normalizeTag(tag);
  if (!key) return;
  cacheCount(key, count);
  saveCache();
}

const requests = new Map<string, {
  promise: Promise<boolean>;
  signals: Set<AbortSignal | undefined>;
}>();
const queue: Array<() => Promise<void>> = [];
let running = 0;
let startTimer: ReturnType<typeof setTimeout> | undefined;
let nextStart = 0;

function drainQueue(): void {
  if (running >= REQUEST_CONCURRENCY || queue.length === 0 || startTimer !== undefined) return;
  startTimer = setTimeout(() => {
    startTimer = undefined;
    const run = queue.shift();
    if (!run) return;

    running++;
    nextStart = performance.now() + REQUEST_SPACING;
    void run().finally(() => {
      running--;
      drainQueue();
    });
    drainQueue();
  }, Math.max(0, nextStart - performance.now()));
}

function requestTagHeat(tag: string, signal?: AbortSignal): Promise<boolean> {
  const key = normalizeTag(tag);
  const pending = requests.get(key);
  if (pending) {
    pending.signals.add(signal);
    return pending.promise;
  }

  const signals = new Set([signal]);
  const promise = new Promise<boolean>((resolve, reject) => {
    queue.push(async () => {
      try {
        if ([...signals].every(waiter => waiter?.aborted)) {
          resolve(false);
          return;
        }
        cacheCount(key, await fetchTagCount(tag));
        if (unsavedEntries >= 10) saveCache();
        resolve(true);
      } catch (error) {
        reject(error);
      } finally {
        requests.delete(key);
      }
    });
    drainQueue();
  });
  requests.set(key, { promise, signals });
  return promise;
}

export async function refreshTagHeat(
  tags: string[],
  opts?: { force?: boolean; onProgress?(done: number, total: number): void; signal?: AbortSignal },
): Promise<{ ok: number; failed: string[] }> {
  const needsRefresh = (tag: string) => opts?.force || getTagHeat(tag)?.stale !== false;
  const pending = uniqueTags(tags).filter(needsRefresh);
  const failed: string[] = [];
  let ok = 0;
  let done = 0;
  let index = 0;

  async function worker(): Promise<void> {
    while (!opts?.signal?.aborted && index < pending.length) {
      const tag = pending[index++];
      try {
        if (needsRefresh(tag) && !(await requestTagHeat(tag, opts?.signal))) return;
        ok++;
      } catch {
        failed.push(tag);
      }
      opts?.onProgress?.(++done, pending.length);
    }
  }

  opts?.onProgress?.(0, pending.length);
  try {
    await Promise.all(Array.from({ length: Math.min(REQUEST_CONCURRENCY, pending.length) }, worker));
  } finally {
    saveCache();
  }
  return { ok, failed };
}

export function compareTagHeat(a: string, b: string): number {
  return (getTagHeat(b)?.count ?? -1) - (getTagHeat(a)?.count ?? -1);
}

export function pickTagsWithinLimit(
  tags: string[],
  existingCount: number,
  limit = TAG_LIMIT,
  protectedTags: string[] = [],
): { picked: string[]; dropped: string[] } {
  const remaining = Math.max(0, limit - existingCount);
  const unique = uniqueTags(tags);
  if (unique.length <= remaining) return { picked: unique, dropped: [] };

  const protectedKeys = new Set(protectedTags.map(normalizeTag));
  const first: string[] = [];
  const ranked: string[] = [];
  for (const tag of unique) {
    (protectedKeys.has(normalizeTag(tag)) ? first : ranked).push(tag);
  }
  const ordered = [...first, ...ranked.sort(compareTagHeat)];
  return { picked: ordered.slice(0, remaining), dropped: ordered.slice(remaining) };
}

export interface TagGroup {
  id: string;
  tags: string[];
  minKeep?: number;
}

export function pickTagsWithinLimitByGroups(
  groups: TagGroup[],
  existingCount: number,
  limit = TAG_LIMIT,
): { picked: string[]; dropped: string[]; guaranteedKeys: Set<string> } {
  const remaining = Math.max(0, limit - existingCount);
  const allUnique = uniqueTags(groups.flatMap(group => group.tags));
  const guaranteedKeys = new Set<string>();
  if (allUnique.length <= remaining) {
    return { picked: allUnique, dropped: [], guaranteedKeys };
  }

  const canonicalTags = new Map(allUnique.map(tag => [normalizeTag(tag), tag]));
  const picked: string[] = [];
  for (const { tags, minKeep = 0 } of groups) {
    if (picked.length >= remaining) break;
    if (minKeep <= 0) continue;

    const candidates = uniqueTags(tags)
      .map(normalizeTag)
      .filter(key => !guaranteedKeys.has(key))
      .map(key => canonicalTags.get(key)!)
      .sort(compareTagHeat);
    for (const tag of candidates.slice(0, Math.min(minKeep, remaining - picked.length))) {
      picked.push(tag);
      guaranteedKeys.add(normalizeTag(tag));
    }
  }

  const ranked = allUnique.filter(tag => !guaranteedKeys.has(normalizeTag(tag))).sort(compareTagHeat);
  const fillCount = remaining - picked.length;
  return { picked: [...picked, ...ranked.slice(0, fillCount)], dropped: ranked.slice(fillCount), guaranteedKeys };
}

export function enqueueTagRequest<T>(request: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();

    const cancel = () => {
      const index = queue.indexOf(run);
      if (index !== -1) queue.splice(index, 1);
      reject(signal.reason);
    };
    const run = async () => {
      signal.removeEventListener('abort', cancel);
      try {
        resolve(await request());
      } catch (error) {
        reject(error);
      }
    };

    signal.addEventListener('abort', cancel, { once: true });
    queue.push(run);
    drainQueue();
  });
}
