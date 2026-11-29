<template>
    <DataTable :data="sortedItems" :columns="itemColumns" :config="tableConfig" :display="displayConfig">
        <!-- 头部控制区域 -->
        <template #header-controls>
            <Selector v-model="sortMode" :options="sortOptions" @change="handleSortChange" />
        </template>

        <!-- 自定义单元格渲染 -->
        <template #cell="{ item, column }">
            <!-- 商品ID -->
            <template v-if="column.key === 'itemId'">
                <MaskedText :value="item.itemId" :masked="props.userSettings?.privacyMode || false" />
            </template>

            <!-- 商品图标 -->
            <template v-else-if="column.key === 'icon'">
                <ItemIcon :item-id="item.itemId" size="40px" :privacy-mode="props.userSettings?.privacyMode || false" />
            </template>

            <!-- 商品名称 -->
            <template v-else-if="column.key === 'name'">
                <MaskedText :value="item.item.name" :masked="props.userSettings?.privacyMode || false" mask-char="商品" />
            </template>

            <!-- 点赞数 -->
            <template v-else-if="column.key === 'favorites'">
                <div v-if="item.item.favorites > 0" class="favorites-cell">
                    <svg class="heart-icon" viewBox="0 0 16 16" fill="currentColor">
                        <path d="M8 1.314C12.438-3.248 23.534 4.735 8 15-7.534 4.736 3.562-3.248 8 1.314z" />
                    </svg>
                    <MaskedText :value="item.item.favorites || 0" :masked="props.userSettings?.privacyMode || false" />
                </div>
                <span v-else class="no-favorites">-</span>
            </template>

            <!-- 总销量 -->
            <template v-else-if="column.key === 'totalQuantity'">
                <MaskedText :value="getNestedValue(item, 'salesStats.totalQuantity') || 0"
                    :masked="props.userSettings?.privacyMode || false" />
            </template>

            <!-- 总收入 -->
            <template v-else-if="column.key === 'totalRevenue'">
                <div class="price-cell">
                    <div class="price-main">
                        <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalRevenue') || 0)"
                            :masked="props.userSettings?.privacyMode || false" />
                    </div>
                    <div v-if="!(props.userSettings?.privacyMode || false) && getNestedValue(item, 'salesStats.totalRevenue') && targetCurrency && CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalRevenue'), targetCurrency as any)"
                        class="price-converted">
                        {{ CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalRevenue'),
                            targetCurrency as any) }}
                    </div>
                </div>
            </template>

            <!-- 总手续费 -->
            <template v-else-if="column.key === 'totalBoothFee'">
                <div class="price-cell">
                    <div class="price-main">
                        <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalBoothFee') || 0)"
                            :masked="props.userSettings?.privacyMode || false" />
                    </div>
                    <div v-if="!(props.userSettings?.privacyMode || false) && getNestedValue(item, 'salesStats.totalBoothFee') && targetCurrency && CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalBoothFee'), targetCurrency as any)"
                        class="price-converted">
                        {{ CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalBoothFee'),
                            targetCurrency as any) }}
                    </div>
                </div>
            </template>

            <!-- 净收入 -->
            <template v-else-if="column.key === 'totalNetRevenue'">
                <div class="price-cell">
                    <div class="price-main">
                        <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalNetRevenue') || 0)"
                            :masked="props.userSettings?.privacyMode || false" />
                    </div>
                    <div v-if="!(props.userSettings?.privacyMode || false) && getNestedValue(item, 'salesStats.totalNetRevenue') && targetCurrency && CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalNetRevenue'), targetCurrency as any)"
                        class="price-converted">
                        {{ CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalNetRevenue'),
                            targetCurrency as any) }}
                    </div>
                </div>
            </template>

            <!-- 商品链接 -->
            <template v-else-if="column.key === 'link'">
                <a v-if="!(props.userSettings?.privacyMode || false) && item.item.url" :href="item.item.url"
                    target="_blank" class="item-link">
                    查看商品
                </a>
                <span v-else-if="props.userSettings?.privacyMode || false" class="item-link-masked">
                    ****
                </span>
                <span v-else class="no-link">
                    无链接
                </span>
            </template>

            <!-- 操作按钮 -->
            <template v-else-if="column.key === 'action'">
                <button class="booth-btn booth-btn-primary booth-btn-sm"
                    :disabled="props.userSettings?.privacyMode || false" @click="showSalesDetails(item)">
                    查看详情
                </button>
            </template>
        </template>

        <!-- 手机端卡片视图 -->
        <template #mobile-card="{ item }">
            <div class="item-card">
                <div class="item-card-top">
                    <ItemIcon :item-id="item.itemId" size="48px" :privacy-mode="props.userSettings?.privacyMode || false" />
                    <div class="item-card-head">
                        <div class="item-card-name">
                            <MaskedText :value="item.item.name" :masked="props.userSettings?.privacyMode || false" mask-char="商品" />
                        </div>
                        <div class="item-card-sub">
                            <span class="item-card-id">
                                ID: <MaskedText :value="item.itemId" :masked="props.userSettings?.privacyMode || false" />
                            </span>
                            <span v-if="item.item.favorites > 0" class="favorites-item">
                                <svg class="heart-icon" viewBox="0 0 16 16" fill="currentColor">
                                    <path d="M8 1.314C12.438-3.248 23.534 4.735 8 15-7.534 4.736 3.562-3.248 8 1.314z" />
                                </svg>
                                <MaskedText :value="item.item.favorites || 0" :masked="props.userSettings?.privacyMode || false" />
                            </span>
                        </div>
                    </div>
                </div>

                <div class="item-card-metrics">
                    <div class="metric-cell">
                        <span class="metric-label">销量</span>
                        <span class="metric-value">
                            <MaskedText :value="getNestedValue(item, 'salesStats.totalQuantity') || 0"
                                :masked="props.userSettings?.privacyMode || false" />
                        </span>
                    </div>
                    <div class="metric-cell">
                        <span class="metric-label">总收入</span>
                        <span class="metric-value">
                            <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalRevenue') || 0)"
                                :masked="props.userSettings?.privacyMode || false" />
                        </span>
                        <span v-if="!(props.userSettings?.privacyMode || false) && getNestedValue(item, 'salesStats.totalRevenue') && targetCurrency && CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalRevenue'), targetCurrency as any)"
                            class="metric-sub">
                            {{ CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalRevenue'), targetCurrency as any) }}
                        </span>
                    </div>
                    <div class="metric-cell">
                        <span class="metric-label">手续费</span>
                        <span class="metric-value">
                            <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalBoothFee') || 0)"
                                :masked="props.userSettings?.privacyMode || false" />
                        </span>
                    </div>
                    <div class="metric-cell">
                        <span class="metric-label">净收入</span>
                        <span class="metric-value metric-net">
                            <MaskedText :value="formatJPY(getNestedValue(item, 'salesStats.totalNetRevenue') || 0)"
                                :masked="props.userSettings?.privacyMode || false" />
                        </span>
                        <span v-if="!(props.userSettings?.privacyMode || false) && getNestedValue(item, 'salesStats.totalNetRevenue') && targetCurrency && CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalNetRevenue'), targetCurrency as any)"
                            class="metric-sub">
                            {{ CurrencyManager.formatConverted(getNestedValue(item, 'salesStats.totalNetRevenue'), targetCurrency as any) }}
                        </span>
                    </div>
                </div>

                <div class="item-card-actions">
                    <a v-if="!(props.userSettings?.privacyMode || false) && item.item.url" :href="item.item.url"
                        target="_blank" class="item-link">
                        查看商品
                    </a>
                    <span v-else-if="props.userSettings?.privacyMode || false" class="item-link-masked">****</span>
                    <span v-else class="no-link">无链接</span>

                    <button class="booth-btn booth-btn-primary booth-btn-md"
                        :disabled="props.userSettings?.privacyMode || false" @click="showSalesDetails(item)">
                        查看详情
                    </button>
                </div>
            </div>
        </template>
    </DataTable>

    <!-- 销量详情弹窗 -->
    <Modal :visible="showSalesModal" title="销量详情" size="large" @close="closeSalesModal">
        <div v-if="selectedItem" class="sales-details">
            <div class="item-info">
                <div class="item-icon">
                    <ItemIcon :item-id="selectedItem.itemId" size="60px"
                        :privacy-mode="userSettings?.privacyMode || false" />
                </div>
                <div class="item-details">
                    <div class="item-header">
                        <h4>{{ userSettings?.privacyMode ? '商品' : selectedItem.item.name }}</h4>
                        <span class="item-id">ID: {{ userSettings?.privacyMode ? '****' : selectedItem.itemId }}</span>
                    </div>

                    <!-- 商品状态、链接和点赞数 -->
                    <div class="item-meta">
                        <div class="meta-left">
                            <span v-if="selectedItem.item.state" class="item-state">
                                <span class="state-dot"></span>
                                {{ userSettings?.privacyMode ? '****' : selectedItem.item.state }}
                            </span>
                            <a v-if="!(userSettings?.privacyMode || false) && selectedItem.item.url"
                                :href="selectedItem.item.url" target="_blank" class="item-link">
                                查看商品页面
                            </a>
                        </div>
                        <div v-if="selectedItem.item.favorites > 0" class="meta-right">
                            <span class="favorites-item">
                                <svg class="heart-icon" viewBox="0 0 16 16" fill="currentColor">
                                    <path
                                        d="M8 1.314C12.438-3.248 23.534 4.735 8 15-7.534 4.736 3.562-3.248 8 1.314z" />
                                </svg>
                                <MaskedText :value="selectedItem.item.favorites || 0"
                                    :masked="userSettings?.privacyMode || false" />
                            </span>
                        </div>
                    </div>
                </div>
            </div>

            <div class="sales-summary">
                <div class="summary-item">
                    <span class="summary-label">总销量:</span>
                    <span class="summary-value">
                        <MaskedText :value="selectedItem.salesStats.totalQuantity"
                            :masked="userSettings?.privacyMode || false" />
                    </span>
                </div>
                <div class="summary-item">
                    <span class="summary-label">总收入:</span>
                    <span class="summary-value">
                        <MaskedText :value="formatJPY(selectedItem.salesStats.totalRevenue)"
                            :masked="userSettings?.privacyMode || false" />
                    </span>
                </div>
                <div class="summary-item">
                    <span class="summary-label">净收入:</span>
                    <span class="summary-value">
                        <MaskedText :value="formatJPY(selectedItem.salesStats.totalNetRevenue)"
                            :masked="userSettings?.privacyMode || false" />
                    </span>
                </div>
            </div>

            <ItemTrendChart :key="selectedItem.itemId" :item-id="selectedItem.itemId" :orders="filteredOrders"
                :monday-as-first-day="userSettings?.mondayAsFirstDay ?? true" />

            <div class="variant-sales" v-if="selectedItem.item.variants && selectedItem.item.variants.length > 1">
                <h5>变体销量详情</h5>
                <div class="variant-summary">
                    <div class="summary-stats">
                        <span class="summary-stat">
                            变体数量: <strong>
                                <MaskedText :value="selectedItem.item.variants.length"
                                    :masked="userSettings?.privacyMode || false" />
                            </strong>
                        </span>
                        <span class="summary-stat">
                            变体总销量: <strong>
                                <MaskedText :value="getVariantTotalQuantity(selectedItem.itemId)"
                                    :masked="userSettings?.privacyMode || false" />
                            </strong>
                        </span>
                        <span class="summary-stat">
                            变体总收入: <strong>
                                <MaskedText :value="formatJPY(getVariantTotalRevenue(selectedItem.itemId))"
                                    :masked="userSettings?.privacyMode || false" />
                            </strong>
                        </span>
                    </div>
                </div>
                <div class="variant-list">
                    <div v-for="htmlVariant in selectedItem.item.variants" :key="htmlVariant.name" class="variant-item">
                        <div class="variant-info">
                            <div class="variant-details">
                                <span class="variant-name">{{ userSettings?.privacyMode ? '变体商品' : htmlVariant.name
                                    }}</span>
                                <span v-if="!userSettings?.privacyMode" class="variant-source">
                                    变体价格: {{ formatJPY(htmlVariant.price) }}
                                </span>
                            </div>
                        </div>
                        <div class="variant-stats">
                            <span class="variant-quantity">
                                销量:
                                <MaskedText
                                    :value="getVariantSalesStats(selectedItem.itemId, htmlVariant.name)?.totalQuantity || 0"
                                    :masked="userSettings?.privacyMode || false" />
                                <span class="variant-share">（{{ getVariantShare(selectedItem.itemId, htmlVariant.name) }}）</span>
                            </span>
                            <span class="variant-revenue">
                                收入:
                                <MaskedText
                                    :value="formatJPY(getVariantSalesStats(selectedItem.itemId, htmlVariant.name)?.totalRevenue || 0)"
                                    :masked="userSettings?.privacyMode || false" />
                            </span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </Modal>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BoothItem } from '../../types/item';
import type { VariantSalesStats } from '../../types/order';
import type { UserSettings } from '../../types/settings';
import type { CustomDateRange, TimePeriod } from '../../utils/analysis/data-analyzer';
import { DataAnalyzer } from '../../utils/analysis/data-analyzer';
import { ItemManager } from '../../utils/booth/item-manager';
import { OrderManager } from '../../utils/booth/order-manager';
import { DataLoader } from '../../utils/core/data-loader';
import { getNestedValue } from '../../utils/core/object-utils';
import { CurrencyManager } from '../../utils/currency/currency-manager';
import DataTable from '../common/DataTable/index.vue';
import ItemTrendChart from './ItemTrendChart.vue';
import ItemIcon from '../common/ItemIcon/index.vue';
import MaskedText from '../common/MaskedText/index.vue';
import Modal from '../common/Modal/index.vue';
import Selector from '../common/Selector/index.vue';

interface Props {
    userSettings?: UserSettings;
    selectedPeriod?: TimePeriod;
    customRange?: CustomDateRange;
    targetCurrency?: string;
}

const props = defineProps<Props>();

// 弹窗状态
const showSalesModal = ref(false);
const selectedItem = ref<any>(null);

// 排序状态
const sortMode = ref<'original' | 'sales' | 'revenue'>('original');

// 获取订单数据
const dataLoader = DataLoader.getInstance();
const orders = computed(() => dataLoader.getOrders());

// 根据过滤器获取过滤后的订单
const filteredOrders = computed(() => {
    if (orders.value.length === 0) return [];

    const result = DataAnalyzer.filterOrdersByPeriod(orders.value, {
        period: props.selectedPeriod || 'all',
        customRange: props.customRange
    }, props.userSettings);

    return result;
});

// 获取商品数据（包含销量统计）
const items = computed(() => {
    const itemManager = ItemManager.getInstance();
    const orderManager = OrderManager.getInstance();

    // 读取商品数据版本号，让商品数据（异步加载完成/重新加载）变化时本列表自动重算
    itemManager.getDataVersion();

    // 获取所有基础商品信息
    const allBoothItems = itemManager.getAllBoothItems();
    
    // 获取销售统计数据（使用OrderManager的缓存机制）
    const salesStatsMap = orderManager.getAllItemSalesStats(filteredOrders.value);
    
    // 获取变体统计数据（使用OrderManager的缓存机制）
    const variantStatsMap = orderManager.preprocessAllItemVariants(filteredOrders.value);
    
    // 合并数据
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

    allBoothItems.forEach((boothItem, itemId) => {
        const salesStats = salesStatsMap.get(itemId) || {
            totalQuantity: 0,
            totalRevenue: 0,
            totalBoothFee: 0,
            totalNetRevenue: 0,
            orderCount: 0
        };

        // 使用预处理的变体数据，避免重复计算
        const variantStats = variantStatsMap.get(itemId) || [];

        result.push({
            itemId,
            item: boothItem,
            salesStats,
            variantStats
        });
    });

    return result;
});

// 根据排序模式获取排序后的商品数据
const sortedItems = computed(() => {
    if (sortMode.value === 'original') {
        return items.value;
    } else if (sortMode.value === 'sales') {
        return [...items.value].sort((a, b) => b.salesStats.totalQuantity - a.salesStats.totalQuantity);
    } else if (sortMode.value === 'revenue') {
        return [...items.value].sort((a, b) => b.salesStats.totalRevenue - a.salesStats.totalRevenue);
    }
    return items.value;
});

// 排序选项配置
const sortOptions = [
    { value: 'original', label: '默认' },
    { value: 'sales', label: '销量' },
    { value: 'revenue', label: '收入' }
];

// 处理排序变化
const handleSortChange = (value: string | number | (string | number)[]) => {
    if (typeof value === 'string' || typeof value === 'number') {
        sortMode.value = value as 'original' | 'sales' | 'revenue';
    }
};

// 表格列配置
const itemColumns = [
    { key: 'itemId', label: '商品ID', width: '80px' },
    { key: 'icon', label: '图标', width: '60px' },
    { key: 'name', label: '商品名称', width: '300px' },
    { key: 'favorites', label: '点赞数', width: '80px' },
    { key: 'totalQuantity', label: '销量', width: '80px' },
    { key: 'totalRevenue', label: '总收入', width: '100px' },
    { key: 'totalBoothFee', label: '手续费', width: '80px' },
    { key: 'totalNetRevenue', label: '净收入', width: '100px' },
    { key: 'link', label: '链接', width: '120px' },
    { key: 'action', label: '操作', width: '100px' }
];

// DataTable 配置
const tableConfig = computed(() => ({
    pageSize: 50,
    privacyMode: props.userSettings?.privacyMode || false,
    scrollable: false,
    showPagination: true,
    getItemKey: (item: any) => item.itemId
}));

const displayConfig = {
    title: '商品列表',
    itemLabel: '个商品',
    emptyIcon: '📦',
    emptyText: '暂无商品数据',
    emptyHint: '请先加载数据'
};

// 获取商品的变体信息（使用缓存优化性能）
const getItemVariants = (itemId: string) => {
    // 直接从items computed中获取变体数据，避免重复计算
    const item = items.value.find(item => item.itemId === itemId);
    return item?.variantStats || [];
};

// 计算变体总销量（缓存计算结果）
const getVariantTotalQuantity = (itemId: string) => {
    const variants = getItemVariants(itemId);
    return variants.reduce((sum, variant) => sum + variant.totalQuantity, 0);
};

// 计算变体总收入（缓存计算结果）
const getVariantTotalRevenue = (itemId: string) => {
    const variants = getItemVariants(itemId);
    return variants.reduce((sum, variant) => sum + variant.totalRevenue, 0);
};

// 获取变体销售统计
const getVariantSalesStats = (itemId: string, variantName: string) => {
    const variants = getItemVariants(itemId);
    return variants.find(variant => variant.variantName === variantName);
};

// 变体销量占该商品总销量的比例
const getVariantShare = (itemId: string, variantName: string) => {
    const total = getVariantTotalQuantity(itemId);
    const quantity = getVariantSalesStats(itemId, variantName)?.totalQuantity || 0;
    return total > 0 ? `${((quantity / total) * 100).toFixed(1)}%` : '0%';
};

// 显示销量详情
const showSalesDetails = (item: any) => {
    selectedItem.value = item;
    showSalesModal.value = true;
};

// 关闭销量详情弹窗
const closeSalesModal = () => {
    showSalesModal.value = false;
    selectedItem.value = null;
};

// 格式化日元金额（主要显示）
const formatJPY = (price: number) => {
    return CurrencyManager.formatCurrencyWithCode(price, 'JPY');
};

</script>

<style scoped>
/* 继承DataTable的样式，只保留弹窗相关样式 */

/* 商品链接样式 */
.item-link {
    color: #3b82f6;
    text-decoration: none;
    font-weight: 500;
    transition: color 0.2s;
}

.item-link:hover {
    color: #2563eb;
    text-decoration: underline;
}

.item-link-masked {
    color: #9ca3af;
    font-style: italic;
}

.no-link {
    color: #9ca3af;
    font-style: italic;
}

/* 价格单元格样式 */
.price-cell {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    padding-top: 8px;
}

.price-main {
    font-weight: 500;
    color: #374151;
}

.price-converted {
    font-size: 12px;
    color: #6b7280;
    margin-top: 2px;
}

.sales-details {
    display: flex;
    flex-direction: column;
    gap: 20px;
}

.item-info {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    padding: 16px;
    background: #f8fafc;
    border-radius: 8px;
    border: 1px solid #e5e7eb;
}

.item-details {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.item-header {
    display: flex;
    align-items: baseline;
    gap: 12px;
    flex-wrap: wrap;
}

.item-details h4 {
    margin: 0;
    color: #374151;
    font-size: 16px;
    font-weight: 600;
    word-break: break-word;
}

.item-id {
    color: #6b7280;
    font-size: 12px;
    font-weight: 500;
    background: #f3f4f6;
    padding: 2px 6px;
    border-radius: 4px;
}

.item-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.meta-left {
    display: flex;
    align-items: center;
    gap: 8px;
}

.meta-right {
    display: flex;
    align-items: center;
    gap: 8px;
}

.item-state {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    color: #6b7280;
    font-weight: 500;
}

.state-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #10b981;
    flex-shrink: 0;
}

.item-link {
    color: #3b82f6;
    text-decoration: none;
    font-size: 12px;
    font-weight: 500;
    padding: 2px 6px;
    border-radius: 4px;
    background: #eff6ff;
    border: 1px solid #dbeafe;
    transition: all 0.2s;
}

.item-link:hover {
    background: #dbeafe;
    color: #2563eb;
    text-decoration: none;
}

.favorites-item {
    display: flex;
    align-items: center;
    gap: 4px;
}

.heart-icon {
    width: 12px;
    height: 12px;
    color: #ef4444;
    flex-shrink: 0;
}

.favorites-cell {
    display: flex;
    align-items: center;
    gap: 4px;
    justify-content: center;
}

.no-favorites {
    color: #9ca3af;
    font-style: italic;
}

.sales-summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 12px;
    padding: 16px;
    background: #f8fafc;
    border-radius: 8px;
    border: 1px solid #e5e7eb;
}

.summary-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px;
    background: white;
    border-radius: 6px;
    border: 1px solid #e5e7eb;
}

.summary-label {
    font-size: 11px;
    color: #6b7280;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.5px;
}

.summary-value {
    font-size: 16px;
    color: #374151;
    font-weight: 600;
}

.variant-sales h5 {
    margin: 0 0 12px 0;
    color: #374151;
    font-size: 14px;
    font-weight: 600;
    padding-bottom: 6px;
    border-bottom: 1px solid #e5e7eb;
}

.variant-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.variant-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 12px;
    background: #f9fafb;
    border-radius: 6px;
    border: 1px solid #e5e7eb;
}

.variant-info {
    display: flex;
    align-items: center;
    flex: 1;
}

.variant-details {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.variant-name {
    font-size: 14px;
    color: #374151;
    font-weight: 500;
}

.variant-source {
    font-size: 11px;
    color: #059669;
    font-weight: 500;
}

.variant-stats {
    display: flex;
    flex-direction: column;
    gap: 4px;
    text-align: right;
    min-width: 100px;
}

.variant-quantity,
.variant-revenue {
    font-size: 12px;
    color: #6b7280;
    font-weight: 500;
}

.variant-share {
    color: #3b82f6;
}

.variant-summary {
    background: #f0f9ff;
    border: 1px solid #bae6fd;
    border-radius: 6px;
    padding: 12px;
    margin-bottom: 16px;
}

.summary-stats {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
}

.summary-stat {
    font-size: 12px;
    color: #0369a1;
    font-weight: 500;
}

.summary-stat strong {
    color: #0c4a6e;
    font-weight: 600;
}

.no-variants {
    text-align: center;
    padding: 20px;
    color: #9ca3af;
    font-style: italic;
}

/* 手机端商品卡片样式 */
.item-card {
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 8px;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.item-card-top {
    display: flex;
    align-items: flex-start;
    gap: 12px;
}

.item-card-head {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.item-card-name {
    font-size: 14px;
    font-weight: 600;
    color: #1f2937;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
}

.item-card-sub {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
    color: #6b7280;
}

.item-card-id {
    background: #f3f4f6;
    color: #6b7280;
    padding: 2px 6px;
    border-radius: 4px;
    font-size: 11px;
}

.item-card-metrics {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    padding: 8px;
    background: #f8fafc;
    border-radius: 6px;
    border: 1px solid #e5e7eb;
}

.metric-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.metric-label {
    font-size: 11px;
    color: #9ca3af;
}

.metric-value {
    font-size: 13px;
    font-weight: 600;
    color: #374151;
    word-break: break-all;
}

.metric-value.metric-net {
    color: #059669;
    font-weight: 700;
}

.metric-sub {
    font-size: 11px;
    color: #6b7280;
    word-break: break-all;
}

.item-card-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid #f3f4f6;
}

.item-card-actions .item-link {
    padding: 6px 10px;
    border-radius: 6px;
}

/* 响应式设计 */
@media (max-width: 768px) {
    .sales-details {
        gap: 16px;
    }

    .item-info {
        padding: 12px;
        gap: 12px;
    }

    .item-details h4 {
        font-size: 14px;
    }

    .sales-summary {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 8px;
        padding: 12px;
    }

    .summary-value {
        font-size: 14px;
        word-break: break-all;
    }

    .variant-summary {
        padding: 12px;
        margin-bottom: 12px;
    }

    .summary-stats {
        gap: 8px 12px;
    }

    .variant-item {
        flex-direction: column;
        align-items: flex-start;
        gap: 6px;
        padding: 12px;
    }

    .variant-stats {
        flex-direction: row;
        flex-wrap: wrap;
        gap: 4px 12px;
        text-align: left;
        width: 100%;
        min-width: 0;
    }
}

@media (max-width: 480px) {
    .item-card {
        padding: 12px;
    }

    .item-card-metrics {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .sales-summary {
        grid-template-columns: 1fr;
    }

    .summary-item {
        flex-direction: row;
        justify-content: space-between;
        align-items: center;
        padding: 8px 12px;
    }
}
</style>