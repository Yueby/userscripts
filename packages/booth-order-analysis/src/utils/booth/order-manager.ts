import type { BoothItem, HTMLParsedVariant } from '../../types/item';
import type { Order, OrderItem, VariantSalesStats } from '../../types/order';
import { calculateBoothFee } from './booth-fee-calculator';
import { ItemManager } from './item-manager';

// 订单中某一行商品分摊到的金额
interface AllocatedLine {
  item: OrderItem;
  variant: HTMLParsedVariant | null; // 匹配到的商品变体（匹配不到为 null）
  revenue: number; // 分摊到的订单金额
  boothFee: number; // 分摊到的手续费
}

// 销量趋势的统计粒度
export type TrendGranularity = 'day' | 'week' | 'month';

// 单个商品的销量趋势（每个时间桶一个数据点）
export interface ItemTrend {
  buckets: string[];   // 时间桶：日 "YYYY-MM-DD"、周 = 该周第一天的日期、月 "YYYY-MM"
  quantity: number[];  // 每个桶的总销量
  revenue: number[];   // 每个桶分摊到该商品的收入
  // 各变体的销量，按总销量降序；变体太多时尾部合并为 "其他"
  variants: Array<{ name: string; quantity: number[] }>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// 趋势图最多单独列出的变体数
const MAX_TREND_VARIANTS = 6;

/**
 * 订单管理器
 * 专门用于处理订单数据的分析和统计
 * 符合Booth的设计：一个商品ID对应多个变体
 */
export class OrderManager {
  private static instance: OrderManager;
  private itemManager: ItemManager;
  private variantCache: Map<string, VariantSalesStats[]> = new Map();
  // 各缓存的有效性标记：订单数组引用 + 商品数据版本号都一致才算命中
  // （不能只比较订单条数：切换时间段后条数相同但内容不同）
  private variantCacheKey: { orders: Order[]; itemVersion: number } | null = null;
  private salesStatsCacheKey: { orders: Order[]; itemVersion: number } | null = null;
  private itemsWithStatsCacheKey: { orders: Order[]; itemVersion: number } | null = null;
  private cachedItemsWithStats: Array<{
    itemId: string;
    item: BoothItem;
    salesStats: {
      totalQuantity: number;
      totalRevenue: number;
      totalBoothFee: number;
      totalNetRevenue: number;
      orderCount: number;
    };
    variantStats: VariantSalesStats[];
  }> | null = null;
  private cachedSalesStats: Map<string, {
    totalQuantity: number;
    totalRevenue: number;
    totalBoothFee: number;
    totalNetRevenue: number;
    orderCount: number;
  }> | null = null;

  private constructor() {
    this.itemManager = ItemManager.getInstance();
  }

  /**
   * 获取单例实例
   */
  static getInstance(): OrderManager {
    if (!OrderManager.instance) {
      OrderManager.instance = new OrderManager();
    }
    return OrderManager.instance;
  }

  /**
   * 获取商品的销售统计
   */
  getItemSalesStats(itemId: string, orders: Order[]): {
    totalQuantity: number;
    totalRevenue: number;
    totalBoothFee: number;
    totalNetRevenue: number;
    orderCount: number;
  } {
    let totalQuantity = 0;
    let totalRevenue = 0;
    let totalBoothFee = 0;
    let orderCount = 0;

    orders.forEach(order => {
      // 先快速判断订单里有没有这个商品，避免对无关订单做分摊计算
      if (!order.items?.some(item => item.itemId === itemId)) return;

      this.allocateOrder(order).forEach(line => {
        if (line.item.itemId !== itemId) return;
        totalQuantity += line.item.quantity || 0;
        totalRevenue += line.revenue;
        totalBoothFee += line.boothFee;
        orderCount += 1;
      });
    });

    const totalNetRevenue = totalRevenue - totalBoothFee;

    return {
      totalQuantity,
      totalRevenue,
      totalBoothFee,
      totalNetRevenue,
      orderCount
    };
  }

  /**
   * 获取所有商品的销售统计（带缓存优化）
   */
  getAllItemSalesStats(orders: Order[]): Map<string, {
    totalQuantity: number;
    totalRevenue: number;
    totalBoothFee: number;
    totalNetRevenue: number;
    orderCount: number;
  }> {
    // 检查缓存
    if (this.cachedSalesStats && this.isCacheValid(this.salesStatsCacheKey, orders)) {
      return this.cachedSalesStats;
    }

    const stats = new Map<string, {
      totalQuantity: number;
      totalRevenue: number;
      totalBoothFee: number;
      totalNetRevenue: number;
      orderCount: number;
    }>();

    // 初始化所有商品的统计
    const allItems = this.itemManager.getAllBoothItems();
    allItems.forEach((_item, itemId) => {
      stats.set(itemId, {
        totalQuantity: 0,
        totalRevenue: 0,
        totalBoothFee: 0,
        totalNetRevenue: 0,
        orderCount: 0
      });
    });

    // 统计订单数据
    orders.forEach(order => {
      this.allocateOrder(order).forEach(line => {
        const currentStats = stats.get(line.item.itemId);
        if (!currentStats) return;

        currentStats.totalQuantity += line.item.quantity || 0;
        currentStats.totalRevenue += line.revenue;
        currentStats.totalBoothFee += line.boothFee;
        currentStats.orderCount += 1;
      });
    });

    // 计算净收入
    stats.forEach(stat => {
      stat.totalNetRevenue = stat.totalRevenue - stat.totalBoothFee;
    });

    // 更新缓存
    this.salesStatsCacheKey = this.makeCacheKey(orders);
    this.cachedSalesStats = stats;

    return stats;
  }

  /**
   * 缓存是否对当前订单数组和商品数据有效
   */
  private isCacheValid(key: { orders: Order[]; itemVersion: number } | null, orders: Order[]): boolean {
    return !!key && key.orders === orders && key.itemVersion === this.itemManager.getDataVersion();
  }

  private makeCacheKey(orders: Order[]): { orders: Order[]; itemVersion: number } {
    return { orders, itemVersion: this.itemManager.getDataVersion() };
  }

  /**
   * 把订单行（"商品名 (变体名)"）匹配到商品的变体
   * 只比较行尾的 "(变体名)"，不依赖商品名，所以商品改名（如加 SALE 前缀）后历史订单依然能匹配
   */
  private matchVariant(boothItem: BoothItem | null, lineName: string): HTMLParsedVariant | null {
    if (!boothItem || boothItem.variants.length === 0) return null;

    let best: HTMLParsedVariant | null = null;
    for (const variant of boothItem.variants) {
      if (variant.name && lineName.endsWith(`(${variant.name})`)) {
        // 多个变体名互为后缀时（如 "Sio" 与 "Sio (しお)"）取最长的
        if (!best || variant.name.length > best.name.length) best = variant;
      }
    }
    if (best) return best;

    // 单变体商品没有变体名，订单行就是商品名
    return boothItem.variants.length === 1 ? boothItem.variants[0] : null;
  }

  /**
   * 把订单总额和手续费分摊到订单内的每个商品行
   * CSV 里没有单品价格，所以按"变体当前价格 × 数量"的比例分摊；
   * 只要有一行查不到价格，整单退回按数量比例分摊
   */
  private allocateOrder(order: Order): AllocatedLine[] {
    const items = order.items ?? [];
    if (items.length === 0) return [];

    const variants = items.map(item => this.matchVariant(this.itemManager.getBoothItem(item.itemId), item.name));

    const quantityWeights = items.map(item => item.quantity || 0);
    const priceWeights = items.map((item, i) => (item.quantity || 0) * (variants[i]?.price || 0));
    const hasAllPrices = priceWeights.every(weight => weight > 0);
    const weights = hasAllPrices ? priceWeights : quantityWeights;
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);

    const orderBoothFee = calculateBoothFee(order.totalPrice, order.createdAt);

    return items.map((item, i) => {
      const share = totalWeight > 0 ? weights[i] / totalWeight : 0;
      return {
        item,
        variant: variants[i],
        revenue: share * order.totalPrice,
        boothFee: share * orderBoothFee
      };
    });
  }

  /**
   * 获取商品的变体销售统计（优化版本，使用缓存）
   */
  getItemVariantStats(itemId: string, orders: Order[]): VariantSalesStats[] {
    // 订单数组或商品数据变化时重新预处理
    if (!this.isCacheValid(this.variantCacheKey, orders)) {
      this.preprocessAllItemVariants(orders);
    }

    // 从缓存中获取变体数据（没有销量的商品不在缓存里，直接视为无变体销售）
    return this.variantCache.get(itemId) ?? [];
  }

  /**
   * 获取商品的销量趋势
   * 区间从该商品第一笔销售开始，到传入订单的最后一天结束（中间没有销量的时间桶补 0）
   * @param orders 已按时间段过滤的订单
   * @param mondayAsFirstDay 按周统计时，一周是否从周一开始
   */
  getItemTrend(itemId: string, orders: Order[], granularity: TrendGranularity, mondayAsFirstDay = true): ItemTrend {
    // 订单 createdAt 是 "YYYY-MM-DD HH:mm:ss"（日本时间），日期运算全部在 UTC 日期上进行
    const bucketOf = (date: string): string => {
      if (granularity === 'day') return date;
      if (granularity === 'month') return date.slice(0, 7);

      const ms = Date.parse(`${date}T00:00:00Z`);
      const dow = new Date(ms).getUTCDay(); // 0=周日
      const sinceWeekStart = mondayAsFirstDay ? (dow + 6) % 7 : dow;
      return new Date(ms - sinceWeekStart * DAY_MS).toISOString().slice(0, 10);
    };

    // 先汇总：桶 -> { 总销量, 收入, 变体名 -> 销量 }
    type Cell = { quantity: number; revenue: number; byVariant: Map<string, number> };
    const cells = new Map<string, Cell>();
    const variantTotals = new Map<string, number>();
    let firstBucket = null as string | null; // 在回调里赋值，用 as 避免被收窄成 null
    let lastDate = '';

    orders.forEach(order => {
      const date = order.createdAt?.split(' ')[0];
      if (!date) return;
      if (date > lastDate) lastDate = date;

      if (!order.items?.some(item => item.itemId === itemId)) return;

      this.allocateOrder(order).forEach(line => {
        if (line.item.itemId !== itemId) return;

        const bucket = bucketOf(date);
        if (!firstBucket || bucket < firstBucket) firstBucket = bucket;

        let cell = cells.get(bucket);
        if (!cell) {
          cell = { quantity: 0, revenue: 0, byVariant: new Map() };
          cells.set(bucket, cell);
        }

        const quantity = line.item.quantity || 0;
        const variantName = line.variant?.name || '默认';
        cell.quantity += quantity;
        cell.revenue += line.revenue;
        cell.byVariant.set(variantName, (cell.byVariant.get(variantName) || 0) + quantity);
        variantTotals.set(variantName, (variantTotals.get(variantName) || 0) + quantity);
      });
    });

    if (!firstBucket) return { buckets: [], quantity: [], revenue: [], variants: [] };

    // 补齐 firstBucket ~ lastDate 之间所有时间桶
    const buckets: string[] = [];
    const lastBucket = bucketOf(lastDate);
    if (granularity === 'month') {
      let [year, month] = firstBucket.split('-').map(Number);
      while (true) {
        const key = `${year}-${String(month).padStart(2, '0')}`;
        if (key > lastBucket) break;
        buckets.push(key);
        month += 1;
        if (month > 12) { month = 1; year += 1; }
      }
    } else {
      const step = granularity === 'day' ? DAY_MS : 7 * DAY_MS;
      for (let ms = Date.parse(`${firstBucket}T00:00:00Z`); ; ms += step) {
        const key = new Date(ms).toISOString().slice(0, 10);
        if (key > lastBucket) break;
        buckets.push(key);
      }
    }

    // 变体按总销量降序，超出上限的合并为 "其他"
    const ranked = [...variantTotals.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    const shown = ranked.length > MAX_TREND_VARIANTS ? ranked.slice(0, MAX_TREND_VARIANTS - 1) : ranked;
    const shownSet = new Set(shown);
    const hasOthers = ranked.length > shown.length;

    const variants = shown.map(name => ({
      name,
      quantity: buckets.map(bucket => cells.get(bucket)?.byVariant.get(name) || 0)
    }));
    if (hasOthers) {
      variants.push({
        name: '其他',
        quantity: buckets.map(bucket => {
          let sum = 0;
          cells.get(bucket)?.byVariant.forEach((quantity, name) => {
            if (!shownSet.has(name)) sum += quantity;
          });
          return sum;
        })
      });
    }

    return {
      buckets,
      quantity: buckets.map(bucket => cells.get(bucket)?.quantity || 0),
      revenue: buckets.map(bucket => Math.round(cells.get(bucket)?.revenue || 0)),
      variants
    };
  }

  /**
   * 获取商品的完整信息（包括销售统计和变体信息）
   */
  getItemWithStats(itemId: string, orders: Order[]): {
    item: BoothItem;
    salesStats: {
      totalQuantity: number;
      totalRevenue: number;
      totalBoothFee: number;
      totalNetRevenue: number;
      orderCount: number;
    };
    variantStats: VariantSalesStats[];
  } | null {
    const boothItem = this.itemManager.getBoothItem(itemId);
    if (!boothItem) return null;

    const salesStats = this.getItemSalesStats(itemId, orders);
    const variantStats = this.getItemVariantStats(itemId, orders);

    return {
      item: boothItem,
      salesStats,
      variantStats
    };
  }

  /**
   * 预处理所有商品的变体数据
   * 在订单分析阶段就完成变体数据的填充，提高后续使用效率
   */
  preprocessAllItemVariants(orders: Order[]): Map<string, VariantSalesStats[]> {
    // 同一份订单 + 同一份商品数据已处理过，直接复用
    if (this.isCacheValid(this.variantCacheKey, orders)) {
      return this.variantCache;
    }

    // 清空之前的缓存
    this.variantCache.clear();

    // 单次遍历订单：itemId -> 变体 -> 统计
    const statsByItem = new Map<string, Map<HTMLParsedVariant, VariantSalesStats>>();

    orders.forEach(order => {
      this.allocateOrder(order).forEach(line => {
        if (!line.variant) return;

        let byVariant = statsByItem.get(line.item.itemId);
        if (!byVariant) {
          byVariant = new Map();
          statsByItem.set(line.item.itemId, byVariant);
        }

        let stats = byVariant.get(line.variant);
        if (!stats) {
          stats = {
            itemId: line.item.itemId,
            variantName: line.variant.name,
            totalQuantity: 0,
            totalRevenue: 0,
            totalBoothFee: 0,
            totalNetRevenue: 0,
            orderCount: 0
          };
          byVariant.set(line.variant, stats);
        }

        stats.totalQuantity += line.item.quantity || 0;
        stats.totalRevenue += line.revenue;
        stats.totalBoothFee += line.boothFee;
        stats.orderCount += 1;
      });
    });

    // 按商品页上的变体顺序输出，只保留有销量的变体
    const allVariantsMap = new Map<string, VariantSalesStats[]>();
    statsByItem.forEach((byVariant, itemId) => {
      const boothItem = this.itemManager.getBoothItem(itemId);
      const ordered = (boothItem?.variants ?? [])
        .map(variant => byVariant.get(variant))
        .filter((stats): stats is VariantSalesStats => !!stats && stats.totalQuantity > 0);

      ordered.forEach(stats => {
        stats.totalNetRevenue = stats.totalRevenue - stats.totalBoothFee;
      });

      if (ordered.length > 0) {
        allVariantsMap.set(itemId, ordered);
        this.variantCache.set(itemId, ordered);
      }
    });
    this.variantCacheKey = this.makeCacheKey(orders);
    return allVariantsMap;
  }

  /**
   * 获取所有商品的销售统计（优化版本）
   */
  getAllItemsWithStats(orders: Order[]): Array<{
    itemId: string;
    item: BoothItem;
    salesStats: {
      totalQuantity: number;
      totalRevenue: number;
      totalBoothFee: number;
      totalNetRevenue: number;
      orderCount: number;
    };
    variantStats: VariantSalesStats[];
  }> {
    // 检查缓存
    if (this.cachedItemsWithStats && this.isCacheValid(this.itemsWithStatsCacheKey, orders)) {
      return this.cachedItemsWithStats;
    }

    // 如果没有订单数据，返回空数组
    if (!orders || orders.length === 0) {
      return [];
    }

    // 预计算所有商品的销售统计，避免重复计算
    const allSalesStats = this.getAllItemSalesStats(orders);

    // 预处理所有商品的变体数据（内部带缓存，不会重复计算）
    this.preprocessAllItemVariants(orders);

    const result: Array<{
      itemId: string;
      item: BoothItem;
      salesStats: {
        totalQuantity: number;
        totalRevenue: number;
        totalBoothFee: number;
        totalNetRevenue: number;
        orderCount: number;
      };
      variantStats: VariantSalesStats[];
    }> = [];

    // 获取所有BoothItem
    const allBoothItems = this.itemManager.getAllBoothItems();

    // 使用预计算的销售统计，避免重复计算
    // 保持item数组的原始顺序，不进行排序
    allBoothItems.forEach((boothItem, itemId) => {
      const salesStats = allSalesStats.get(itemId) || {
        totalQuantity: 0,
        totalRevenue: 0,
        totalBoothFee: 0,
        totalNetRevenue: 0,
        orderCount: 0
      };

      // 使用预处理的变体数据
      const variantStats = this.variantCache.get(itemId) || [];

      result.push({
        itemId,
        item: boothItem,
        salesStats,
        variantStats
      });
    });

    // 更新缓存
    this.itemsWithStatsCacheKey = this.makeCacheKey(orders);
    this.cachedItemsWithStats = result;

    return result;
  }

  /**
   * 分析订单中的商品变体关系
   */
  analyzeOrderVariants(orders: Order[]): Map<string, string[]> {
    const relationships = new Map<string, string[]>();

    orders.forEach(order => {
      order.items?.forEach((item: OrderItem) => {
        if (item.variants && item.variants.length > 0) {
          const itemId = item.itemId;
          const variantNames = item.variants.map(v => v.variantName);

          if (!relationships.has(itemId)) {
            relationships.set(itemId, []);
          }

          const existingVariants = relationships.get(itemId)!;
          variantNames.forEach(variantName => {
            if (!existingVariants.includes(variantName)) {
              existingVariants.push(variantName);
            }
          });
        }
      });
    });

    return relationships;
  }

  /**
   * 获取订单统计摘要
   */
  getOrderSummary(orders: Order[]): {
    totalOrders: number;
    totalItems: number;
    totalRevenue: number;
    totalNetRevenue: number;
    uniqueItems: number;
  } {
    const uniqueItems = new Set<string>();
    let totalItems = 0;
    let totalRevenue = 0;
    let totalNetRevenue = 0;

    orders.forEach(order => {
      totalRevenue += order.totalPrice;
      const orderBoothFee = calculateBoothFee(order.totalPrice, order.createdAt);
      totalNetRevenue += order.totalPrice - orderBoothFee;

      order.items?.forEach((item: OrderItem) => {
        uniqueItems.add(item.itemId);
        totalItems += item.quantity || 0;
      });
    });

    return {
      totalOrders: orders.length,
      totalItems,
      totalRevenue,
      totalNetRevenue,
      uniqueItems: uniqueItems.size
    };
  }

  /**
   * 获取变体统计摘要
   */
  getVariantSummary(itemId: string, orders: Order[]): {
    totalVariants: number;
    totalVariantQuantity: number;
    totalVariantRevenue: number;
    totalVariantNetRevenue: number;
  } {
    const variants = this.getItemVariantStats(itemId, orders);

    const summary = {
      totalVariants: variants.length,
      totalVariantQuantity: 0,
      totalVariantRevenue: 0,
      totalVariantNetRevenue: 0
    };

    variants.forEach(variant => {
      summary.totalVariantQuantity += variant.totalQuantity;
      summary.totalVariantRevenue += variant.totalRevenue;
      summary.totalVariantNetRevenue += variant.totalNetRevenue;
    });

    return summary;
  }

  /**
   * 分析所有商品的变体关系
   */
  analyzeAllVariantRelationships(orders: Order[]): Map<string, VariantSalesStats[]> {
    const relationships = new Map<string, VariantSalesStats[]>();
    const allItemIds = this.itemManager.getAllItemIds();

    allItemIds.forEach(itemId => {
      const variantStats = this.getItemVariantStats(itemId, orders);
      if (variantStats.length > 0) {
        relationships.set(itemId, variantStats);
      }
    });

    return relationships;
  }
} 