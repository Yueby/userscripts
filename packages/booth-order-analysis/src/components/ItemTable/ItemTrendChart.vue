<template>
    <div class="trend-chart">
        <div class="trend-header">
            <div class="trend-title-group">
                <h5>销量趋势</h5>
                <span v-if="trend.buckets.length > 0" class="trend-info">{{ trend.buckets.length }} 个数据点</span>
            </div>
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
import { useViewport } from '../../composables/useViewport';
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

const { isPhone, isSmallPhone } = useViewport();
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
    const compact = isPhone.value;
    const veryCompact = isSmallPhone.value;

    const formatCompactJPY = (value: string | number) => {
        const num = Number(value);
        if (!compact) return '¥' + num.toLocaleString();
        if (Math.abs(num) >= 10000) {
            const wan = num / 10000;
            return '¥' + (Number.isInteger(wan) ? wan.toFixed(0) : wan.toFixed(1)) + '万';
        }
        return '¥' + num.toLocaleString();
    };

    const barDatasets = trend.value.variants.map((variant, index) => ({
        type: 'bar' as const,
        label: single ? '销量' : variant.name,
        data: variant.quantity,
        backgroundColor: colors[index],
        borderRadius: 4,
        maxBarThickness: 32,
        stack: 'quantity',
        yAxisID: 'y',
        order: 2
    }));

    // 1~2 个变体时柱状图未用到绿色，收入折线沿用项目标志性的 #10b981；多变体时改用深灰避免与第 3 个变体撞色
    const lineColor = trend.value.variants.length <= 2 ? '#10b981' : '#374151';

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
                    borderColor: lineColor,
                    backgroundColor: lineColor,
                    borderWidth: 2,
                    pointRadius: trend.value.buckets.length > 60 ? 0 : (compact ? 2 : 3),
                    tension: 0.4,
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
                    position: compact ? 'bottom' : 'top',
                    labels: {
                        usePointStyle: true,
                        padding: compact ? 10 : 16,
                        boxWidth: compact ? 8 : 10,
                        font: { size: compact ? 11 : 12 }
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(0, 0, 0, 0.8)',
                    titleColor: '#ffffff',
                    bodyColor: '#ffffff',
                    borderColor: '#3b82f6',
                    borderWidth: 1,
                    cornerRadius: 8,
                    displayColors: true,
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
                x: {
                    stacked: true,
                    grid: { display: false },
                    ticks: {
                        maxRotation: 0,
                        autoSkip: true,
                        ...(compact ? { maxTicksLimit: veryCompact ? 5 : 7, font: { size: 11 } } : {})
                    }
                },
                y: {
                    stacked: true,
                    position: 'left',
                    beginAtZero: true,
                    grid: { color: 'rgba(0, 0, 0, 0.1)' },
                    title: { display: !compact, text: '销量', font: { size: 12 } },
                    ticks: {
                        precision: 0,
                        ...(compact ? { maxTicksLimit: 5, font: { size: 11 } } : {})
                    }
                },
                y1: {
                    position: 'right',
                    beginAtZero: true,
                    grid: { drawOnChartArea: false },
                    title: { display: !compact, text: '收入 (JPY)', font: { size: 12 } },
                    ticks: {
                        ...(compact ? { maxTicksLimit: 5, font: { size: 11 } } : {}),
                        callback: formatCompactJPY
                    }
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

watch([trend, isPhone, isSmallPhone], () => nextTick(renderChart));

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
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 12px;
}

.trend-title-group {
    display: flex;
    align-items: center;
    gap: 8px;
}

.trend-header h5 {
    margin: 0;
    color: #374151;
    font-size: 14px;
    font-weight: 600;
}

.trend-info {
    font-size: 12px;
    color: #6b7280;
    background: #f3f4f6;
    padding: 2px 6px;
    border-radius: 4px;
}

.trend-wrapper {
    position: relative;
    height: 260px;
    width: 100%;
    padding: 12px;
    background: white;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    box-sizing: border-box;
}

.trend-empty {
    text-align: center;
    padding: 24px;
    color: #9ca3af;
    font-size: 13px;
    background: white;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
}

canvas {
    width: 100% !important;
    height: 100% !important;
}

@media (max-width: 768px) {
    .trend-chart {
        padding: 12px;
    }

    .trend-wrapper {
        height: 220px;
        padding: 8px;
    }
}

@media (max-width: 480px) {
    .trend-wrapper {
        height: 200px;
    }
}
</style>
