<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ExchangeRateStatus, ItemTable, OrderTable, Settings, Statistics } from './components';
import Selector, { type SelectorOption } from './components/common/Selector/index.vue';
import DateFilter from './components/Statistics/DateFilter.vue';
import type { UserSettings as SettingsType } from './types/settings';
import { DataAnalyzer, type CustomDateRange, type TimePeriod } from './utils/analysis/data-analyzer';
import { DataLoader } from './utils/core/data-loader';
import { logger } from './utils/core/logger';
import { SettingsManager } from './utils/settings/settings-manager';

const dataLoader = DataLoader.getInstance();
const isLoading = ref(false);

// 设置状态
const showSettings = ref(false);
const userSettings = ref<SettingsType>({
  timezone: 'Asia/Shanghai',
  displayName: '中国标准时间',
  targetCurrency: 'CNY',
  privacyMode: false,
  mondayAsFirstDay: true,
  defaultTimeFilter: 'all'
});

// 过滤器状态
const selectedPeriod = ref<TimePeriod>('all');
const customRange = ref<CustomDateRange | undefined>();

// 页面：概览 / 订单列表 / 商品列表
type PageKey = 'dashboard' | 'orders' | 'items';
const activePage = ref<PageKey>('dashboard');

// 页面切换沿用项目通用的 Selector 控件（灰色轨道 + 选中蓝底）
const pageOptions: SelectorOption[] = [
  { value: 'dashboard', label: '概览' },
  { value: 'orders', label: '订单列表' },
  { value: 'items', label: '商品列表' }
];

const handlePageChange = (value: string | number | (string | number)[]) => {
  if (typeof value === 'string') {
    activePage.value = value as PageKey;
  }
};

// 获取订单数据（统一使用原始数据）
const orders = computed(() => {
  return dataLoader.getOrders();
});

// 根据过滤器获取过滤后的订单
const filteredOrders = computed(() => {
  if (orders.value.length === 0) return [];

  const result = DataAnalyzer.filterOrdersByPeriod(orders.value, {
    period: selectedPeriod.value,
    customRange: customRange.value
  }, userSettings.value);

  return result;
});

// 计算统计数据（基于过滤后的数据）
const statistics = computed(() => {
  if (filteredOrders.value.length === 0) {
    return {
      totalOrders: 0,
      totalRevenue: 0,
      totalNetRevenue: 0
    };
  }

  return DataAnalyzer.calculateStats(filteredOrders.value);
});

// 与上一个周期的对比（"全部"没有可对比的对象）
const comparison = computed(() => {
  if (orders.value.length === 0) return null;

  return DataAnalyzer.getPeriodComparison(orders.value, {
    period: selectedPeriod.value,
    customRange: customRange.value
  }, userSettings.value);
});

// 刷新数据
const refreshData = async () => {
  if (isLoading.value) return;

  isLoading.value = true;
  const result = await dataLoader.loadOrdersFromCSV();

  if (result.success) {
    // 数据刷新成功
  } else {
    logger.error('数据刷新失败:', result.error);
  }

  isLoading.value = false;
};

// 打开设置
const openSettings = () => {
  showSettings.value = true;
};

// 关闭设置
const closeSettings = () => {
  showSettings.value = false;
};

// 处理设置变化
const handleSettingsChanged = (newSettings: SettingsType) => {
  userSettings.value = newSettings;
};

// 处理时间筛选变化
const handlePeriodChange = (period: TimePeriod) => {
  selectedPeriod.value = period;
};

// 处理自定义日期范围变化
const handleCustomRangeChange = (range: CustomDateRange) => {
  customRange.value = range;
};

// 关闭面板：交给挂载方处理（淡出、卸载 Vue 应用、移除 DOM）
const emit = defineEmits<{ close: [] }>();
const closePanel = () => {
  emit('close');
};

onMounted(() => {
  // 加载用户设置
  userSettings.value = SettingsManager.getSettings();
});
</script>

<template>
  <div class="analysis-content">
    <!-- 顶栏 -->
    <div class="header">
      <div class="header-left">
        <h1 class="title">Booth 订单分析</h1>
        <nav class="page-nav">
          <Selector :model-value="activePage" :options="pageOptions" @change="handlePageChange" />
        </nav>
      </div>
      <div class="header-right">
        <ExchangeRateStatus :target-currency="userSettings.targetCurrency" />
        <button @click="openSettings" class="booth-btn booth-btn-secondary booth-btn-icon booth-btn-sm" title="设置">
          <svg class="settings-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1 1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z"/>
          </svg>
        </button>
        <button @click="refreshData" :disabled="isLoading" class="booth-btn booth-btn-success booth-btn-icon booth-btn-sm" title="刷新数据">
          <svg v-if="!isLoading" class="refresh-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>
            <path d="M21 3v5h-5"/>
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>
            <path d="M3 21v-5h5"/>
          </svg>
          <svg v-else class="refresh-icon loading" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/>
            <path d="M21 3v5h-5"/>
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/>
            <path d="M3 21v-5h5"/>
          </svg>
        </button>
        <button @click="closePanel" class="booth-btn booth-btn-ghost booth-btn-icon booth-btn-sm close-btn" title="关闭" aria-label="关闭">
          ×
        </button>
      </div>
    </div>

    <!-- 筛选栏：三个页面共用同一个时间范围 -->
    <div class="filter-bar">
      <DateFilter :model-value="selectedPeriod" :custom-range="customRange" :user-settings="userSettings"
        @update:model-value="handlePeriodChange" @update:custom-range="handleCustomRangeChange" />
    </div>

    <!-- 页面内容 -->
    <div class="content">
      <div class="page">
        <Statistics v-if="activePage === 'dashboard'" :statistics="statistics" :comparison="comparison"
          :orders="filteredOrders" :model-value="selectedPeriod" :custom-range="customRange"
          :target-currency="userSettings.targetCurrency" :user-settings="userSettings" />

        <OrderTable v-else-if="activePage === 'orders'" :orders="filteredOrders"
          :target-currency="userSettings.targetCurrency" :user-settings="userSettings" />

        <ItemTable v-else-if="activePage === 'items'" :user-settings="userSettings" :selected-period="selectedPeriod"
          :custom-range="customRange" :target-currency="userSettings.targetCurrency" />
      </div>

      <Settings :visible="showSettings" @close="closeSettings" @settings-changed="handleSettingsChanged" />
    </div>
  </div>
</template>

<style scoped>
.analysis-content {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
}

/* 顶栏 */
.header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 24px;
  background: rgba(248, 250, 252, 0.8);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid rgba(229, 231, 235, 0.6);
  flex-shrink: 0;
}

.header-left {
  display: flex;
  align-items: center;
}

.title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: #374151;
}

.header-right {
  display: flex;
  gap: 8px;
  align-items: center;
}

.settings-icon {
  width: 18px;
  height: 18px;
}

.refresh-icon {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}

.refresh-icon.loading {
  animation: spin 1s linear infinite;
  transform-origin: center;
}

@keyframes spin {
  0% {
    transform: rotate(0deg);
  }

  100% {
    transform: rotate(360deg);
  }
}

/* 内容区域 */
.content {
  flex: 1;
  padding: 20px;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}

/* 页面内容限制最大宽度并居中，超宽屏幕上不会被拉得过长 */
.page {
  max-width: 1600px;
  margin: 0 auto;
}

/* 顶栏里的页面导航：直接使用项目通用的 Selector 控件，不再自定义样式 */
.page-nav {
  display: flex;
  margin-left: 32px;
}

/* 筛选栏 */
.filter-bar {
  flex-shrink: 0;
  padding: 12px 24px;
  background: white;
  border-bottom: 1px solid #e5e7eb;
}

/*
 * 统一响应式断点规范（全项目遵循）：
 * - Desktop:     >= 1100px
 * - Tablet:      769px - 1099px (@media (max-width: 1099px))
 * - Phone:       <= 768px       (@media (max-width: 768px))
 * - Small phone: <= 480px       (@media (max-width: 480px))
 */

/* Tablet: 769px - 1099px */
@media (max-width: 1099px) {
  .header {
    padding: 12px 16px;
    gap: 12px;
  }

  .title {
    font-size: 16px;
    white-space: nowrap;
  }

  .page-nav {
    margin-left: 16px;
  }

  .filter-bar {
    padding: 8px 16px;
  }

  .content {
    padding: 16px;
  }
}

/* Phone: <= 768px */
@media (max-width: 768px) {
  .header {
    flex-wrap: wrap;
    row-gap: 10px;
    column-gap: 8px;
    padding: calc(10px + env(safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right, 0px)) 10px max(12px, env(safe-area-inset-left, 0px));
  }

  /* 拆开左侧容器，让标题与右侧操作占第一行，页面导航占第二行 */
  .header-left {
    display: contents;
  }

  .title {
    order: 1;
    font-size: 16px;
    white-space: nowrap;
  }

  .header-right {
    order: 2;
    margin-left: auto;
    gap: 6px;
    min-width: 0;
  }

  .header-right .booth-btn-icon {
    min-width: 36px;
    min-height: 36px;
  }

  .close-btn {
    font-size: 18px;
    line-height: 1;
  }

  /* 手机上导航独占一行，Selector 撑满宽度、三个选项等分 */
  .page-nav {
    order: 3;
    flex-basis: 100%;
    margin-left: 0;
  }

  .page-nav :deep(.selector-container),
  .page-nav :deep(.selector-controls) {
    display: flex;
    width: 100%;
  }

  .page-nav :deep(.selector-controls .booth-btn) {
    flex: 1;
    justify-content: center;
  }

  .filter-bar {
    padding: 8px max(12px, env(safe-area-inset-right, 0px)) 8px max(12px, env(safe-area-inset-left, 0px));
  }

  .content {
    padding: 12px max(12px, env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  }

  .settings-icon,
  .refresh-icon {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
  }
}

/* Small phone: <= 480px */
@media (max-width: 480px) {
  .header {
    padding: calc(8px + env(safe-area-inset-top, 0px)) max(10px, env(safe-area-inset-right, 0px)) 8px max(10px, env(safe-area-inset-left, 0px));
    row-gap: 8px;
  }

  .title {
    font-size: 14px;
  }

  .header-right {
    gap: 4px;
  }

  .header-right .booth-btn-icon {
    min-width: 32px;
    min-height: 32px;
    padding: 4px;
  }

  .filter-bar {
    padding: 8px max(10px, env(safe-area-inset-right, 0px)) 8px max(10px, env(safe-area-inset-left, 0px));
  }

  .content {
    padding: 10px max(10px, env(safe-area-inset-right, 0px)) calc(14px + env(safe-area-inset-bottom, 0px)) max(10px, env(safe-area-inset-left, 0px));
  }

  .settings-icon,
  .refresh-icon {
    width: 14px;
    height: 14px;
  }
}

</style>
