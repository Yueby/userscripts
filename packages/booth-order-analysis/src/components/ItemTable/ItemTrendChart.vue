<template>
    <div class="trend-chart">
        <div class="trend-header">
            <h5>销量趋势</h5>
            <Selector :model-value="currentGranularity" :options="granularityOptions"
                @change="handleGranularityChange" />
        </div>
        <div v-if="trend.buckets.length === 0" class="trend-empty">所选时间段内没有销量</div>
        <div v-else class="trend-wrapper">
            <canvas ref="chartCanvas"></canvas>
        </div>
    </div>
</template>

<script setup lang="ts">
import { Chart, type ChartConfiguration } from 'chart.js/auto';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import type { Order } from '../../types/order';
import { DataAnalyzer } from '../../utils/analysis/data-analyzer';
import { OrderManager, type TrendGranularity } from '../../utils/booth/order-manager';
import Selector from '../common/Selector/index.vue';

interface Props {
    itemId: string;
    orders: Order[];
    mondayAsFirstDay?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
    mondayAsFirstDay: true
});

const orderManager = OrderManager.getInstance();

const chartCanvas = ref<HTMLCanvasElement>();
let chart: Chart | null = null;

const granularityOptions = [
    { value: 'day', label: '按日' },
    { value: 'week', label: '按周' },
    { value: 'month', label: '按月' }
];

// 用户手动选择的粒度；没选过时按数据跨度自动决定（避免全部时间的日粒度有上千个点）
const chosenGranularity = ref<TrendGranularity | null>(null);

const dailyTrend = computed(() => orderManager.getItemTrend(props.itemId, props.orders, 'day', props.mondayAsFirstDay));

const currentGranularity = computed<TrendGranularity>(() => {
    if (chosenGranularity.value) return chosenGranularity.value;

    const days = dailyTrend.value.buckets.length;
    return days <= 62 ? 'day' : days <= 400 ? 'week' : 'month';
});

const trend = computed(() => {
    if (currentGranularity.value === 'day') return dailyTrend.value;
    return orderManager.getItemTrend(props.itemId, props.orders, currentGranularity.value, props.mondayAsFirstDay);
});

const handleGranularityChange = (value: string | number | (string | number)[]) => {
    if (typeof value === 'string') {
        chosenGranularity.value = value as TrendGranularity;
    }
};

// 时间桶的显示标签
const formatBucket = (bucket: string): string => {
    const parts = bucket.split('-').map(Number);
    if (currentGranularity.value === 'month') return `${parts[0]}/${parts[1]}`;
    const label = `${parts[1]}/${parts[2]}`;
    return currentGranularity.value === 'week' ? `${label} 起` : label;
};

const createChartConfig = (): ChartConfiguration => {
    const colors = DataAnalyzer.getChartColors(trend.value.variants.length);
    const single = trend.value.variants.length <= 1;

    const barDatasets = trend.value.variants.map((variant, index) => ({
        type: 'bar' as const,
        label: single ? '销量' : variant.name,
        data: variant.quantity,
        backgroundColor: colors[index],
        stack: 'quantity',
        yAxisID: 'y',
        order: 2
    }));

    return {
        type: 'bar',
        data: {
            labels: trend.value.buckets.map(formatBucket),
            datasets: [
                ...barDatasets,
                {
                    type: 'line' as const,
                    label: '收入 (JPY)',
                    data: trend.value.revenue,
                    // 用深灰色，避免和变体柱状图的配色（含橙色）混淆
                    borderColor: '#374151',
                    backgroundColor: '#374151',
                    borderWidth: 2,
                    pointRadius: trend.value.buckets.length > 60 ? 0 : 2,
                    tension: 0.3,
                    yAxisID: 'y1',
                    order: 1
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: {
                    position: 'top',
                    labels: { usePointStyle: true, padding: 14, font: { size: 11 } }
                },
                tooltip: {
                    callbacks: {
                        label: (context) => {
                            const value = context.parsed.y ?? 0;
                            return context.dataset.yAxisID === 'y1'
                                ? `${context.dataset.label}: ¥${value.toLocaleString()}`
                                : `${context.dataset.label}: ${value} 个`;
                        }
                    }
                }
            },
            scales: {
                x: { stacked: true, grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true } },
                y: {
                    stacked: true,
                    position: 'left',
                    beginAtZero: true,
                    title: { display: true, text: '销量', font: { size: 11 } },
                    ticks: { precision: 0 }
                },
                y1: {
                    position: 'right',
                    beginAtZero: true,
                    grid: { drawOnChartArea: false },
                    title: { display: true, text: '收入 (JPY)', font: { size: 11 } },
                    ticks: { callback: (value) => '¥' + Number(value).toLocaleString() }
                }
            }
        }
    };
};

const destroyChart = () => {
    if (chart) {
        chart.destroy();
        chart = null;
    }
};

// 数据点数量或变体数变化时直接重建，比逐项更新数据集更简单可靠
const renderChart = () => {
    destroyChart();
    if (!chartCanvas.value || trend.value.buckets.length === 0) return;
    chart = new Chart(chartCanvas.value, createChartConfig());
};

watch(trend, () => nextTick(renderChart));

onMounted(() => nextTick(renderChart));
onUnmounted(destroyChart);
</script>

<style scoped>
.trend-chart {
    padding: 16px;
    background: #f8fafc;
    border-radius: 8px;
    border: 1px solid #e5e7eb;
}

.trend-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 12px;
}

.trend-header h5 {
    margin: 0;
    color: #374151;
    font-size: 14px;
    font-weight: 600;
}

.trend-wrapper {
    position: relative;
    height: 260px;
    width: 100%;
}

.trend-empty {
    text-align: center;
    padding: 24px;
    color: #9ca3af;
    font-size: 13px;
}

canvas {
    width: 100% !important;
    height: 100% !important;
}
</style>
