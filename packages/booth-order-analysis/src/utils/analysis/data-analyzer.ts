import { formatInTimeZone } from 'date-fns-tz';
import type { Order, OrderStats } from '../../types/order';
import type { UserSettings } from '../../types/settings';
import { calculateNetAmount } from '../booth/booth-fee-calculator';
import { ItemManager } from '../booth/item-manager';
import { logger } from '../core/logger';

// 图表数据接口
export interface ChartDataPoint {
  date: string;
  revenue: number;
  orders: number;
}

export interface PaymentMethodData {
  method: string;
  count: number;
  percentage: number;
}

export interface ProductSalesData {
  itemId: string;
  name: string;
  totalQuantity: number;
  totalRevenue: number;
  orderCount: number;
  averagePrice: number;
}

// 时段分布：7（星期）× 24（小时）的订单数矩阵
export interface HourlyDistribution {
  matrix: number[][];    // matrix[星期][小时]，星期 0=周一 ... 6=周日
  max: number;           // 单个格子的最大订单数（用于计算颜色深浅）
  total: number;         // 订单总数
  peak: { weekday: number; hour: number; count: number } | null; // 订单最集中的时段
}

// 一起购买的商品组合
export interface CoPurchasePair {
  itemIdA: string;
  itemIdB: string;
  nameA: string;
  nameB: string;
  count: number;         // 同时包含这两个商品的订单数
  rateA: number;         // 买了 A 的订单里，有多大比例同时买了 B（0~1）
  rateB: number;         // 买了 B 的订单里，有多大比例同时买了 A（0~1）
}

export interface CoPurchaseResult {
  pairs: CoPurchasePair[];
  multiItemOrders: number; // 包含 2 种及以上不同商品的订单数
  totalOrders: number;
}

// 时间周期类型
export type TimePeriod = 'all' | 'today' | 'yesterday' | 'thisWeek' | 'lastWeek' | 'thisMonth' | 'lastMonth' | 'custom';

// 自定义时间范围
export interface CustomDateRange {
  startDate: string; // YYYY-MM-DD 格式
  endDate: string;   // YYYY-MM-DD 格式
}

// 过滤选项
export interface FilterOptions {
  period: TimePeriod;
  customRange?: CustomDateRange;
}

// 周期对比结果：当前所选周期对应的"上一个周期"的统计
export interface PeriodComparison {
  label: string;       // 对比对象的名称，如 "上周同期"
  partial: boolean;    // 当前周期还没结束（对比的是上一周期的相同时长）
  previous: OrderStats;
}

/**
 * 数据分析器
 * 整合图表数据处理、订单分析和数据过滤功能
 */
export class DataAnalyzer {
  /**
   * 计算订单统计信息
   */
  static calculateStats(orders: Order[]): OrderStats {
    // 只统计已完成的订单
    const completedOrders = orders.filter(order => order.state === 'Completed');

    const totalOrders = completedOrders.length;
    const totalRevenue = completedOrders.reduce((sum, order) => sum + order.totalPrice, 0);

    // 计算到手金额
    const totalNetRevenue = completedOrders.reduce((sum, order) => {
      return sum + calculateNetAmount(order.totalPrice, order.createdAt);
    }, 0);

    const stats = {
      totalOrders,
      totalRevenue,
      totalNetRevenue
    };

    return stats;
  }

  /**
   * 根据时间周期过滤订单数据
   */
  static filterOrdersByPeriod(orders: Order[], options: FilterOptions, userSettings?: UserSettings): Order[] {
    const { period, customRange } = options;

    // 首先过滤出已完成的订单
    const completedOrders = orders.filter(order => order.state === 'Completed');

    let filteredOrders: Order[];

    switch (period) {
      case 'all':
        filteredOrders = completedOrders;
        break;
      case 'today':
        filteredOrders = this.filterByToday(completedOrders);
        break;
      case 'yesterday':
        filteredOrders = this.filterByYesterday(completedOrders);
        break;
      case 'thisWeek':
        filteredOrders = this.filterByThisWeek(completedOrders, userSettings);
        break;
      case 'lastWeek':
        filteredOrders = this.filterByLastWeek(completedOrders, userSettings);
        break;
      case 'thisMonth':
        filteredOrders = this.filterByThisMonth(completedOrders);
        break;
      case 'lastMonth':
        filteredOrders = this.filterByLastMonth(completedOrders);
        break;
      case 'custom':
        if (customRange) {
          filteredOrders = this.filterByCustomRange(completedOrders, customRange);
        } else {
          filteredOrders = completedOrders;
        }
        break;
      default:
        filteredOrders = completedOrders;
    }

    return filteredOrders;
  }

  /**
   * 计算当前所选周期与"上一个周期"的对比
   * - 今日/昨日/本周/上周/本月/上月：对比前一天/周/月
   * - 自定义：对比紧邻其前、长度相同的一段时间
   * - 当前周期还没结束时（今日/本周/本月），上一周期只取相同时长，避免拿不完整的数据和完整周期比
   * - 全部：没有可对比的对象，返回 null
   * 日期运算都是日本时间的"墙上时间"（用 UTC 毫秒表示），与订单 createdAt 的时区一致
   */
  static getPeriodComparison(orders: Order[], options: FilterOptions, userSettings?: UserSettings): PeriodComparison | null {
    const { period, customRange } = options;
    const DAY = 24 * 60 * 60 * 1000;

    const dayMs = (date: string) => Date.parse(`${date}T00:00:00Z`);
    const monthStartMs = (offset: number) => {
      const [year, month] = this.getCurrentJSTMonth().split('-').map(Number);
      return Date.UTC(year, month - 1 + offset, 1);
    };
    const today = dayMs(this.getCurrentJSTDate());
    const weekStart = dayMs(this.getJSTWeekRange(0, userSettings).start);

    let curStart: number, curEnd: number, prevStart: number, prevEnd: number;
    let label: string;

    switch (period) {
      case 'today':
        [curStart, curEnd, prevStart, prevEnd, label] = [today, today + DAY, today - DAY, today, '昨日'];
        break;
      case 'yesterday':
        [curStart, curEnd, prevStart, prevEnd, label] = [today - DAY, today, today - 2 * DAY, today - DAY, '前日'];
        break;
      case 'thisWeek':
        [curStart, curEnd, prevStart, prevEnd, label] = [weekStart, weekStart + 7 * DAY, weekStart - 7 * DAY, weekStart, '上周'];
        break;
      case 'lastWeek':
        [curStart, curEnd, prevStart, prevEnd, label] = [weekStart - 7 * DAY, weekStart, weekStart - 14 * DAY, weekStart - 7 * DAY, '上上周'];
        break;
      case 'thisMonth':
        [curStart, curEnd, prevStart, prevEnd, label] = [monthStartMs(0), monthStartMs(1), monthStartMs(-1), monthStartMs(0), '上月'];
        break;
      case 'lastMonth':
        [curStart, curEnd, prevStart, prevEnd, label] = [monthStartMs(-1), monthStartMs(0), monthStartMs(-2), monthStartMs(-1), '上上月'];
        break;
      case 'custom': {
        if (!customRange?.startDate || !customRange?.endDate) return null;
        curStart = dayMs(customRange.startDate);
        curEnd = dayMs(customRange.endDate) + DAY;
        if (!(curEnd > curStart)) return null;
        const length = curEnd - curStart;
        prevStart = curStart - length;
        prevEnd = curStart;
        label = `前 ${Math.round(length / DAY)} 天`;
        break;
      }
      default:
        return null;
    }

    // 当前周期尚未结束：上一周期只取相同的已过时长
    const nowWall = Date.parse(formatInTimeZone(new Date(), 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ss") + 'Z');
    const partial = nowWall < curEnd;
    if (partial) {
      if (nowWall <= curStart) return null; // 周期还没开始（自定义了未来的日期）
      prevEnd = Math.min(prevEnd, prevStart + (nowWall - curStart));
      label += period === 'today' ? '同时刻' : '同期';
    }

    // createdAt 是 "YYYY-MM-DD HH:mm:ss" 的日本时间，可以直接按字符串比较
    const toWallString = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const startStr = toWallString(prevStart);
    const endStr = toWallString(prevEnd);
    const previousOrders = orders.filter(order =>
      order.state === 'Completed' && order.createdAt >= startStr && order.createdAt < endStr
    );

    return { label, partial, previous: this.calculateStats(previousOrders) };
  }

  /**
   * 生成收入走势图数据
   */
  static generateRevenueTrendData(orders: Order[]): ChartDataPoint[] {
    if (!orders || orders.length === 0) {
      return [];
    }

    // 按日期分组
    const dailyData = new Map<string, { revenue: number; orders: number; }>();

    orders.forEach(order => {
      const dateStr = this.extractDateFromOrder(order.createdAt);
      if (!dateStr) return;

      const existing = dailyData.get(dateStr) || { revenue: 0, orders: 0 };
      existing.revenue += order.totalPrice;
      existing.orders += 1;
      dailyData.set(dateStr, existing);
    });

    // 转换为数组并排序
    const result: ChartDataPoint[] = Array.from(dailyData.entries())
      .map(([date, data]) => ({
        date,
        revenue: data.revenue,
        orders: data.orders
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return result;
  }

  /**
   * 生成支付方式统计数据
   */
  static generatePaymentMethodData(orders: Order[]): PaymentMethodData[] {
    if (!orders || orders.length === 0) {
      return [];
    }

    // 统计支付方式
    const methodCount = new Map<string, number>();
    const totalOrders = orders.length;

    orders.forEach(order => {
      const method = order.paymentMethod || '未知';
      methodCount.set(method, (methodCount.get(method) || 0) + 1);
    });

    // 转换为数组并计算百分比
    const result: PaymentMethodData[] = Array.from(methodCount.entries())
      .map(([method, count]) => ({
        method,
        count,
        percentage: Math.round((count / totalOrders) * 100)
      }))
      .sort((a, b) => b.count - a.count); // 按数量降序排列

    return result;
  }

  /**
   * 生成商品销量排行榜数据
   */
  static generateProductSalesRanking(orders: Order[]): ProductSalesData[] {
    if (!orders || orders.length === 0) {
      return [];
    }

    const itemManager = ItemManager.getInstance();

    // 统计每个商品的销量数据
    const productStats = new Map<string, {
      name: string;
      totalQuantity: number;
      totalRevenue: number;
      orderCount: number;
    }>();

    orders.forEach(order => {
      order.items.forEach(item => {
        const existing = productStats.get(item.itemId) || {
          name: item.name, // 默认使用订单中的名称
          totalQuantity: 0,
          totalRevenue: 0,
          orderCount: 0
        };

        existing.totalQuantity += item.quantity;
        // 按商品数量比例分配订单总收入
        const itemRatio = item.quantity / order.items.reduce((sum, i) => sum + i.quantity, 0);
        existing.totalRevenue += order.totalPrice * itemRatio;
        existing.orderCount += 1;

        productStats.set(item.itemId, existing);
      });
    });

    // 转换为数组并计算平均价格，使用 ItemManager 中的商品名称
    const result: ProductSalesData[] = Array.from(productStats.entries())
      .map(([itemId, stats]) => {
        // 优先使用 ItemManager 中的商品名称，如果没有则使用订单中的名称
        const itemName = itemManager.getItemName(itemId) || stats.name;
        
        return {
          itemId,
          name: itemName,
          totalQuantity: stats.totalQuantity,
          totalRevenue: Math.round(stats.totalRevenue),
          orderCount: stats.orderCount,
          averagePrice: stats.totalQuantity > 0 ? Math.round(stats.totalRevenue / stats.totalQuantity) : 0
        };
      })
      .sort((a, b) => b.totalQuantity - a.totalQuantity); // 按销量降序排列

    return result;
  }

  /**
   * 生成时段分布（按星期和小时统计订单数）
   * 订单时间是日本时间，这里转换成 timezone 指定的时区后再统计，和用户习惯的时间一致
   */
  static generateHourlyDistribution(orders: Order[], timezone: string): HourlyDistribution {
    const matrix = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
    let total = 0;

    // 同一个 Intl 实例复用，逐单创建会慢很多
    let formatter: Intl.DateTimeFormat | null = null;
    if (timezone !== 'Asia/Tokyo') {
      try {
        formatter = new Intl.DateTimeFormat('en-US', {
          timeZone: timezone, hourCycle: 'h23',
          year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit'
        });
      } catch {
        logger.warn('无效的时区，时段分布按日本时间统计:', timezone);
      }
    }

    orders.forEach(order => {
      let dateStr = order.createdAt?.slice(0, 10);
      let hour = Number(order.createdAt?.slice(11, 13));
      if (!dateStr || Number.isNaN(hour)) return;

      if (formatter) {
        const instant = Date.parse(order.createdAt.trim().replace(' ', 'T') + '+09:00');
        if (Number.isNaN(instant)) return;

        const parts: Record<string, string> = {};
        formatter.formatToParts(instant).forEach(part => { parts[part.type] = part.value; });
        dateStr = `${parts.year}-${parts.month}-${parts.day}`;
        hour = Number(parts.hour);
      }

      // 星期在日期字符串上算：getUTCDay 0=周日，转成 0=周一
      const weekday = (new Date(`${dateStr}T00:00:00Z`).getUTCDay() + 6) % 7;
      matrix[weekday][hour] += 1;
      total += 1;
    });

    let max = 0;
    let peak: HourlyDistribution['peak'] = null;
    matrix.forEach((row, weekday) => row.forEach((count, hour) => {
      if (count > max) {
        max = count;
        peak = { weekday, hour, count };
      }
    }));

    return { matrix, max, total, peak };
  }

  /**
   * 统计经常一起购买的商品组合（按商品，不区分变体）
   * @param limit 返回的组合数量上限
   */
  static generateCoPurchasePairs(orders: Order[], limit = 10): CoPurchaseResult {
    const itemManager = ItemManager.getInstance();

    const orderCountByItem = new Map<string, number>(); // 商品 -> 包含它的订单数
    const names = new Map<string, string>();            // 商品 -> 订单里出现的名称（兜底用）
    const pairCounts = new Map<string, { a: string; b: string; count: number }>();
    let multiItemOrders = 0;

    orders.forEach(order => {
      // 同一个订单里同商品的多个变体只算一次
      const itemIds = [...new Set((order.items ?? []).map(item => item.itemId))].sort();
      (order.items ?? []).forEach(item => { if (!names.has(item.itemId)) names.set(item.itemId, item.name); });

      itemIds.forEach(id => orderCountByItem.set(id, (orderCountByItem.get(id) || 0) + 1));
      if (itemIds.length < 2) return;
      multiItemOrders += 1;

      for (let i = 0; i < itemIds.length; i++) {
        for (let j = i + 1; j < itemIds.length; j++) {
          const key = `${itemIds[i]}|${itemIds[j]}`;
          const pair = pairCounts.get(key);
          if (pair) {
            pair.count += 1;
          } else {
            pairCounts.set(key, { a: itemIds[i], b: itemIds[j], count: 1 });
          }
        }
      }
    });

    const nameOf = (itemId: string) => itemManager.getItemName(itemId) || names.get(itemId) || itemId;

    const pairs = [...pairCounts.values()]
      .sort((x, y) => y.count - x.count)
      .slice(0, limit)
      .map(pair => ({
        itemIdA: pair.a,
        itemIdB: pair.b,
        nameA: nameOf(pair.a),
        nameB: nameOf(pair.b),
        count: pair.count,
        rateA: pair.count / (orderCountByItem.get(pair.a) || 1),
        rateB: pair.count / (orderCountByItem.get(pair.b) || 1)
      }));

    return { pairs, multiItemOrders, totalOrders: orders.length };
  }

  /**
   * 获取时间周期的显示名称
   */
  static getPeriodDisplayName(period: TimePeriod): string {
    const periodNames: Record<TimePeriod, string> = {
      all: '全部',
      today: '今日',
      yesterday: '昨日',
      thisWeek: '本周',
      lastWeek: '上周',
      thisMonth: '本月',
      lastMonth: '上月',
      custom: '自定义'
    };
    return periodNames[period];
  }

  /**
   * 获取所有可用的时间周期选项
   */
  static getAvailablePeriods(): Array<{ value: TimePeriod; label: string; }> {
    return [
      { value: 'all', label: '全部' },
      { value: 'today', label: '今日' },
      { value: 'yesterday', label: '昨日' },
      { value: 'thisWeek', label: '本周' },
      { value: 'lastWeek', label: '上周' },
      { value: 'thisMonth', label: '本月' },
      { value: 'lastMonth', label: '上月' },
      { value: 'custom', label: '自定义' }
    ];
  }

  /**
   * 格式化日期为显示格式
   */
  static formatDateRange(period: TimePeriod, customRange?: CustomDateRange, userSettings?: UserSettings): string {
    switch (period) {
      case 'all':
        return '全部';
      case 'today':
        return this.getCurrentJSTDate();
      case 'yesterday':
        return this.getJSTDateWithOffset(-1);
      case 'thisWeek':
        const thisWeekRange = this.getThisWeekJSTRange(userSettings);
        return `${thisWeekRange.start.substring(5)} 至 ${thisWeekRange.end.substring(5)}`;
      case 'lastWeek':
        const lastWeekRange = this.getLastWeekJSTRange(userSettings);
        return `${lastWeekRange.start.substring(5)} 至 ${lastWeekRange.end.substring(5)}`;
      case 'thisMonth':
        return this.getCurrentJSTMonth().replace('-', '年') + '月';
      case 'lastMonth':
        return this.getJSTMonthWithOffset(-1).replace('-', '年') + '月';
      case 'custom':
        if (customRange) {
          return `${customRange.startDate} 至 ${customRange.endDate}`;
        }
        return '自定义';
      default:
        return '全部';
    }
  }

  /**
   * 获取图表颜色配置
   */
  static getChartColors(count: number): string[] {
    const colors = [
      '#3b82f6', // 蓝色
      '#ef4444', // 红色
      '#10b981', // 绿色
      '#f59e0b', // 橙色
      '#8b5cf6', // 紫色
      '#06b6d4', // 青色
      '#f97316', // 橙红色
      '#84cc16', // 黄绿色
      '#ec4899', // 粉色
      '#6366f1'  // 靛蓝色
    ];

    // 如果颜色不够，循环使用
    const result: string[] = [];
    for (let i = 0; i < count; i++) {
      result.push(colors[i % colors.length]);
    }

    return result;
  }

  /**
   * 格式化日期用于图表显示
   */
  static formatDateForDisplay(dateString: string): string {
    try {
      const date = new Date(dateString);
      const month = date.getMonth() + 1;
      const day = date.getDate();
      return `${month}/${day}`;
    } catch (error) {
      logger.error('日期格式化失败:', dateString, error);
      return dateString;
    }
  }

  // 私有方法：时间过滤
  private static filterByToday(orders: Order[]): Order[] {
    const jstToday = this.getCurrentJSTDate();
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      return orderDateStr === jstToday;
    });

    return filtered;
  }

  private static filterByYesterday(orders: Order[]): Order[] {
    const jstYesterday = this.getJSTDateWithOffset(-1);
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      return orderDateStr === jstYesterday;
    });

    return filtered;
  }

  private static filterByThisWeek(orders: Order[], userSettings?: UserSettings): Order[] {
    const weekRange = this.getThisWeekJSTRange(userSettings);
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      return orderDateStr >= weekRange.start && orderDateStr <= weekRange.end;
    });

    return filtered;
  }

  private static filterByLastWeek(orders: Order[], userSettings?: UserSettings): Order[] {
    const weekRange = this.getLastWeekJSTRange(userSettings);
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      return orderDateStr >= weekRange.start && orderDateStr <= weekRange.end;
    });

    return filtered;
  }

  private static filterByThisMonth(orders: Order[]): Order[] {
    const jstThisMonth = this.getCurrentJSTMonth();
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      const orderMonth = orderDateStr.substring(0, 7); // 提取年月部分 "2025-08"
      return orderMonth === jstThisMonth;
    });

    return filtered;
  }

  private static filterByLastMonth(orders: Order[]): Order[] {
    const jstLastMonth = this.getJSTMonthWithOffset(-1);
    
    const filtered = orders.filter(order => {
      const orderDateStr = this.parseOrderDate(order.createdAt);
      const orderMonth = orderDateStr.substring(0, 7); // 提取年月部分 "2025-08"
      return orderMonth === jstLastMonth;
    });

    return filtered;
  }

  private static filterByCustomRange(orders: Order[], range: CustomDateRange): Order[] {
    try {
      const filtered = orders.filter(order => {
        try {
          const orderDateStr = order.createdAt.split(' ')[0]; // 提取日期部分 YYYY-MM-DD
          return orderDateStr >= range.startDate && orderDateStr <= range.endDate;
        } catch {
          return false;
        }
      });

      return filtered;
    } catch (error) {
      logger.error('自定义日期范围解析失败:', error);
      return [];
    }
  }

  // 私有方法：日期处理
  private static extractDateFromOrder(createdAt: string): string | null {
    if (!createdAt) return null;

    // 解析 YYYY-MM-DD HH:mm:ss 格式
    const parts = createdAt.split(' ');
    if (parts.length !== 2) return null;

    return parts[0]; // 返回日期部分 YYYY-MM-DD
  }

  // 时区转换相关方法
  private static getCurrentJSTDate(): string {
    const now = new Date();
    return formatInTimeZone(now, 'Asia/Tokyo', 'yyyy-MM-dd');
  }

  private static getJSTDateWithOffset(offsetDays: number): string {
    const now = new Date();
    const targetDate = new Date(now.getTime() + offsetDays * 24 * 60 * 60 * 1000);
    return formatInTimeZone(targetDate, 'Asia/Tokyo', 'yyyy-MM-dd');
  }

  private static getCurrentJSTMonth(): string {
    const now = new Date();
    return formatInTimeZone(now, 'Asia/Tokyo', 'yyyy-MM');
  }

  private static getJSTMonthWithOffset(offsetMonths: number): string {
    // 以日本时间的"当前年月"为基准做月份偏移，避免用浏览器本地时区造成月初/月末错位
    const [year, month] = this.getCurrentJSTMonth().split('-').map(Number);
    return new Date(Date.UTC(year, month - 1 + offsetMonths, 1)).toISOString().slice(0, 7);
  }

  /**
   * 获取日本时间下的周范围（含首尾）
   * @param weeksAgo 0=本周，1=上周
   */
  private static getJSTWeekRange(weeksAgo: number, userSettings?: UserSettings): { start: string; end: string } {
    const now = new Date();
    const [year, month, day] = formatInTimeZone(now, 'Asia/Tokyo', 'yyyy-MM-dd').split('-').map(Number);
    const isoDayOfWeek = Number(formatInTimeZone(now, 'Asia/Tokyo', 'i')); // 1=周一 ... 7=周日

    // 根据用户设置决定一周的第一天，计算今天距离本周第一天几天
    const mondayAsFirstDay = userSettings?.mondayAsFirstDay ?? true;
    const daysSinceWeekStart = mondayAsFirstDay ? isoDayOfWeek - 1 : isoDayOfWeek % 7;

    // 日期运算全部在 UTC 日期上进行，不受浏览器时区影响
    const DAY_MS = 24 * 60 * 60 * 1000;
    const startMs = Date.UTC(year, month - 1, day) - (daysSinceWeekStart + weeksAgo * 7) * DAY_MS;
    const toDateString = (ms: number) => new Date(ms).toISOString().slice(0, 10);

    return { start: toDateString(startMs), end: toDateString(startMs + 6 * DAY_MS) };
  }

  private static getThisWeekJSTRange(userSettings?: UserSettings): { start: string; end: string } {
    return this.getJSTWeekRange(0, userSettings);
  }

  private static getLastWeekJSTRange(userSettings?: UserSettings): { start: string; end: string } {
    return this.getJSTWeekRange(1, userSettings);
  }

  private static parseOrderDate(orderDateStr: string): string {
    try {
      // 解析订单时间格式: "2025-08-02 16:57:21"
      return orderDateStr.split(' ')[0]; // 提取日期部分 "2025-08-02"
    } catch {
      return '';
    }
  }
}

