<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Order, OrderStats } from '../../types/order';
import type { Currency, UserSettings } from '../../types/settings';
import { DataAnalyzer, type CustomDateRange, type PeriodComparison, type TimePeriod } from '../../utils/analysis/data-analyzer';
import { CurrencyManager } from '../../utils/currency/currency-manager';

import MaskedText from '../common/MaskedText/index.vue';
import CoPurchase from './CoPurchase.vue';
import HourlyHeatmap from './HourlyHeatmap.vue';
import ItemRanking from './ItemRanking.vue';
import PaymentMethodChart from './PaymentMethodChart.vue';
import RevenueTrendChart from './RevenueTrendChart.vue';

// 概览页：统计卡片 + 各类图表。时间筛选在页面顶部的筛选栏，这里只负责展示
interface Props {
  statistics: OrderStats;
  comparison?: PeriodComparison | null;
  orders: Order[];
  modelValue?: TimePeriod;
  customRange?: CustomDateRange;
  targetCurrency?: Currency;
  userSettings?: UserSettings;
}

const props = defineProps<Props>();

const privacyMode = computed(() => props.userSettings?.privacyMode || false);

// 格式化日元显示（主要显示）
const formatJPY = (amount: number) => {
  return CurrencyManager.formatCurrencyWithCode(amount, 'JPY');
};

// 格式化转换后的货币显示（辅助显示）
const formatConverted = (amount: number) => {
  const targetCurrency = props.targetCurrency || 'CNY';
  if (targetCurrency === 'JPY') {
    return null; // 如果目标货币就是日元，不显示转换金额
  }
  const convertedAmount = CurrencyManager.convertFromJPYSync(amount, targetCurrency);
  return CurrencyManager.formatCurrencyWithCode(convertedAmount, targetCurrency);
};

// 与上一周期的变化（用于统计卡片下方的涨跌标记）
interface Delta {
  trend: 'up' | 'down' | 'flat';
  text: string;   // 如 "▲ 12.3%"
  title: string;  // 悬停提示：上一周期的具体数值
}

const calcDelta = (current: number, previous: number, format: (n: number) => string): Delta | null => {
  if (!props.comparison) return null;
  if (previous === 0) {
    // 上一周期没有数据：无法算百分比
    return current === 0 ? null : { trend: 'up', text: '▲ 新增', title: '' };
  }

  const diff = current - previous;
  const pct = (diff / previous) * 100;
  const pctText = Math.abs(pct) >= 100 ? Math.abs(pct).toFixed(0) : Math.abs(pct).toFixed(1);
  const trend = diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat';
  const arrow = trend === 'up' ? '▲' : trend === 'down' ? '▼' : '—';
  const sign = diff > 0 ? '+' : diff < 0 ? '-' : '';

  return {
    trend,
    text: trend === 'flat' ? '— 持平' : `${arrow} ${pctText}%`,
    // 隐私模式下不暴露具体数值
    title: props.userSettings?.privacyMode
      ? ''
      : `${props.comparison.label}：${format(previous)}（${sign}${format(Math.abs(diff))}）`
  };
};

const deltas = computed(() => {
  const previous = props.comparison?.previous;
  if (!previous) return null;

  return {
    orders: calcDelta(props.statistics.totalOrders, previous.totalOrders, n => `${n.toLocaleString()} 单`),
    revenue: calcDelta(props.statistics.totalRevenue, previous.totalRevenue, formatJPY),
    netRevenue: calcDelta(props.statistics.totalNetRevenue, previous.totalNetRevenue, formatJPY)
  };
});

// 触屏设备无法悬停查看 title，点击涨跌标记可展开上期明细
type DeltaKey = 'orders' | 'revenue' | 'netRevenue';
const expandedDelta = ref<DeltaKey | null>(null);

const toggleDelta = (key: DeltaKey, title?: string) => {
  if (privacyMode.value || !title) return;
  expandedDelta.value = expandedDelta.value === key ? null : key;
};

watch([privacyMode, () => props.comparison], () => {
  expandedDelta.value = null;
});

// 计算图表数据
const revenueTrendData = computed(() => {
  // 在只有一天数据范围的筛选时不显示走势图
  if (props.modelValue === 'today' || props.modelValue === 'yesterday') {
    return [];
  }

  // 检查自定义日期范围是否只有一天
  if (props.modelValue === 'custom' && props.customRange) {
    const startDate = new Date(props.customRange.startDate);
    const endDate = new Date(props.customRange.endDate);
    const timeDiff = endDate.getTime() - startDate.getTime();
    const daysDiff = timeDiff / (1000 * 3600 * 24);

    if (daysDiff <= 1) {
      return [];
    }
  }

  return DataAnalyzer.generateRevenueTrendData(props.orders);
});

const paymentMethodData = computed(() => {
  return DataAnalyzer.generatePaymentMethodData(props.orders);
});

// 计算商品销量排行榜数据
const productRankingData = computed(() => {
  return DataAnalyzer.generateProductSalesRanking(props.orders);
});
</script>

<template>
  <div class="dashboard">
    <!-- 第一行：核心指标 -->
    <div class="stats-grid">
      <div class="stat-card orders-card">
        <div class="stat-content">
          <div class="stat-value">
            <MaskedText :value="statistics.totalOrders" :masked="privacyMode" />
          </div>
          <div v-if="deltas?.orders" class="stat-delta" :class="[deltas.orders.trend, { clickable: !!deltas.orders.title && !privacyMode }]"
            :title="deltas.orders.title" @click="toggleDelta('orders', deltas.orders.title)">
            <span class="stat-delta-badge">{{ deltas.orders.text }}</span>
            <span class="stat-delta-label">较{{ comparison?.label }}</span>
          </div>
          <div v-if="expandedDelta === 'orders' && deltas?.orders?.title && !privacyMode" class="stat-delta-detail">
            {{ deltas.orders.title }}
          </div>
        </div>
        <div class="stat-label">总订单数</div>
      </div>
      <div class="stat-card revenue-card">
        <div class="stat-content">
          <div class="stat-value">
            <MaskedText :value="formatJPY(statistics.totalRevenue)" :masked="privacyMode" />
          </div>
          <div v-if="!privacyMode && formatConverted(statistics.totalRevenue)" class="stat-converted">{{
            formatConverted(statistics.totalRevenue) }}</div>
          <div v-if="deltas?.revenue" class="stat-delta" :class="[deltas.revenue.trend, { clickable: !!deltas.revenue.title && !privacyMode }]"
            :title="deltas.revenue.title" @click="toggleDelta('revenue', deltas.revenue.title)">
            <span class="stat-delta-badge">{{ deltas.revenue.text }}</span>
            <span class="stat-delta-label">较{{ comparison?.label }}</span>
          </div>
          <div v-if="expandedDelta === 'revenue' && deltas?.revenue?.title && !privacyMode" class="stat-delta-detail">
            {{ deltas.revenue.title }}
          </div>
        </div>
        <div class="stat-label">总收入</div>
      </div>
      <div class="stat-card net-revenue-card">
        <div class="stat-content">
          <div class="stat-value">
            <MaskedText :value="formatJPY(statistics.totalNetRevenue)" :masked="privacyMode" />
          </div>
          <div v-if="!privacyMode && formatConverted(statistics.totalNetRevenue)" class="stat-converted">{{
            formatConverted(statistics.totalNetRevenue) }}</div>
          <div v-if="deltas?.netRevenue" class="stat-delta" :class="[deltas.netRevenue.trend, { clickable: !!deltas.netRevenue.title && !privacyMode }]"
            :title="deltas.netRevenue.title" @click="toggleDelta('netRevenue', deltas.netRevenue.title)">
            <span class="stat-delta-badge">{{ deltas.netRevenue.text }}</span>
            <span class="stat-delta-label">较{{ comparison?.label }}</span>
          </div>
          <div v-if="expandedDelta === 'netRevenue' && deltas?.netRevenue?.title && !privacyMode" class="stat-delta-detail">
            {{ deltas.netRevenue.title }}
          </div>
        </div>
        <div class="stat-label">到手收入</div>
      </div>
    </div>

    <!-- 第二行：收入走势 + 支付方式 -->
    <div v-if="revenueTrendData.length > 0 || paymentMethodData.length > 0" class="dash-row dash-row-trend">
      <RevenueTrendChart v-if="revenueTrendData.length > 0" :data-points="revenueTrendData"
        :target-currency="targetCurrency" :privacy-mode="privacyMode" />
      <PaymentMethodChart v-if="paymentMethodData.length > 0" :payment-data="paymentMethodData"
        :privacy-mode="privacyMode" />
    </div>

    <!-- 第三行：商品排行 + 关联购买 -->
    <div v-if="productRankingData.length > 0 || orders.length > 0" class="dash-row dash-row-even">
      <ItemRanking v-if="productRankingData.length > 0" :product-data="productRankingData"
        :target-currency="targetCurrency" :max-items="10" :user-settings="userSettings" />
      <CoPurchase v-if="orders.length > 0" :orders="orders" :privacy-mode="privacyMode" />
    </div>

    <!-- 第四行：时段分布 -->
    <HourlyHeatmap v-if="orders.length > 0" :orders="orders" :timezone="userSettings?.timezone || 'Asia/Shanghai'"
      :timezone-name="userSettings?.displayName" :monday-as-first-day="userSettings?.mondayAsFirstDay ?? true"
      :privacy-mode="privacyMode" />
  </div>
</template>

<style scoped>
.dashboard {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* 第一行：统计卡片 */
.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 16px;
}

.stat-card {
  background: linear-gradient(135deg, #ffffff 0%, #f8fafc 100%);
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 20px 16px;
  text-align: center;
  transition: all 0.3s ease;
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 120px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
}

.stat-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
}

.stat-card::before {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  background: linear-gradient(90deg, #3b82f6, #10b981);
}

/* 不同卡片的颜色主题 */
.orders-card::before {
  background: linear-gradient(90deg, #3b82f6, #1d4ed8);
}

.revenue-card::before {
  background: linear-gradient(90deg, #10b981, #059669);
}

.net-revenue-card::before {
  background: linear-gradient(90deg, #f59e0b, #d97706);
}

.stat-card:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 25px rgba(0, 0, 0, 0.1);
  border-color: #d1d5db;
}

.stat-value {
  font-size: 28px;
  font-weight: 800;
  color: #1f2937;
  margin-bottom: 4px;
  line-height: 1.2;
  letter-spacing: -0.5px;
}

.stat-converted {
  font-size: 12px;
  font-weight: 600;
  color: #6b7280;
  margin-bottom: 8px;
  background: rgba(107, 114, 128, 0.1);
  padding: 4px 10px;
  border-radius: 16px;
  display: inline-block;
  border: 1px solid rgba(107, 114, 128, 0.2);
  width: fit-content;
  min-width: min-content;
}

/* 与上一周期的涨跌 */
.stat-delta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin-bottom: 8px;
  cursor: default;
}

.stat-delta-badge {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid transparent;
  white-space: nowrap;
}

.stat-delta.up .stat-delta-badge {
  color: #059669;
  background: #ecfdf5;
  border-color: #d1fae5;
}

.stat-delta.down .stat-delta-badge {
  color: #dc2626;
  background: #fef2f2;
  border-color: #fecaca;
}

.stat-delta.flat .stat-delta-badge {
  color: #6b7280;
  background: #f3f4f6;
  border-color: #e5e7eb;
}

.stat-delta-label {
  font-size: 11px;
  font-weight: 500;
  color: #9ca3af;
}

.stat-delta.clickable {
  cursor: pointer;
}

.stat-delta-detail {
  font-size: 11px;
  color: #6b7280;
  background: #f8fafc;
  border: 1px solid #e5e7eb;
  border-radius: 4px;
  padding: 4px 8px;
  margin-bottom: 8px;
  line-height: 1.4;
  max-width: 100%;
  word-break: break-word;
}

.stat-label {
  font-size: 13px;
  color: #6b7280;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin-top: auto;
}

/* 图表行：卡片等高，只有一个时占满整行 */
.dash-row {
  display: grid;
  gap: 16px;
  align-items: stretch;
}

.dash-row-trend {
  grid-template-columns: 3fr 2fr;
}

.dash-row-even {
  grid-template-columns: 1fr 1fr;
}

.dash-row:has(> :only-child) {
  grid-template-columns: 1fr;
}

.dash-row {
  grid-auto-rows: 340px;
}

.dash-row > * {
  min-width: 0;
  box-sizing: border-box;
}

/* 响应式设计 */
@media (max-width: 1099px) {
  .dash-row-trend,
  .dash-row-even {
    grid-template-columns: 1fr;
  }

  .dash-row {
    grid-auto-rows: auto;
  }
}

@media (max-width: 768px) {
  .dashboard {
    gap: 12px;
  }

  .dash-row {
    gap: 12px;
  }

  .stats-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .stat-card {
    padding: 12px 8px;
    min-height: 104px;
  }

  .stat-value {
    font-size: clamp(18px, 3.2vw, 24px);
    word-break: break-word;
  }

  .stat-converted {
    font-size: 11px;
    padding: 2px 8px;
  }

  .stat-delta {
    gap: 2px 4px;
  }

  .stat-delta-badge {
    font-size: 11px;
  }
}

/* 竖屏小手机：改为紧凑横向卡片，省纵向空间且大数字/涨跌不溢出 */
@media (max-width: 480px) {
  .stats-grid {
    grid-template-columns: 1fr;
    gap: 8px;
  }

  .stat-card {
    flex-direction: row-reverse;
    align-items: center;
    justify-content: space-between;
    text-align: right;
    min-height: auto;
    padding: 12px 16px;
    gap: 12px;
  }

  .stat-label {
    margin-top: 0;
    text-align: left;
    flex-shrink: 0;
    font-size: 13px;
  }

  .stat-content {
    align-items: flex-end;
    min-width: 0;
  }

  .stat-value {
    font-size: clamp(20px, 6vw, 24px);
  }

  .stat-converted {
    margin-bottom: 4px;
  }

  .stat-delta {
    margin-bottom: 0;
    justify-content: flex-end;
  }

  .stat-delta-detail {
    margin-top: 4px;
    margin-bottom: 0;
    text-align: right;
  }
}

@media (hover: none), (pointer: coarse) {
  .stat-card:hover {
    transform: none;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
    border-color: #e5e7eb;
  }
}
</style>
