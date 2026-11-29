<template>
    <div class="heatmap-container">
        <div class="heatmap-header">
            <h4>时段分布</h4>
            <span class="heatmap-info">{{ timezoneLabel }}</span>
        </div>

        <div class="heatmap-grid">
            <!-- 小时刻度 -->
            <div class="corner"></div>
            <div v-for="hour in 24" :key="'h' + hour" class="hour-label">{{ (hour - 1) % 3 === 0 ? hour - 1 : '' }}</div>

            <template v-for="row in rows" :key="row.weekday">
                <div class="weekday-label">{{ WEEKDAY_NAMES[row.weekday] }}</div>
                <div v-for="hour in 24" :key="row.weekday + '-' + hour" class="cell"
                    :style="{ background: cellColor(distribution.matrix[row.weekday][hour - 1]) }"
                    :title="cellTitle(row.weekday, hour - 1)"></div>
            </template>
        </div>

        <div class="heatmap-footer">
            <span v-if="distribution.peak && !privacyMode" class="peak">
                最集中：{{ WEEKDAY_NAMES[distribution.peak.weekday] }} {{ pad(distribution.peak.hour) }}:00 - {{ pad(distribution.peak.hour + 1) }}:00，共 {{ distribution.peak.count }} 单
            </span>
            <span v-else-if="!distribution.peak" class="peak">暂无数据</span>
            <span v-else></span>
            <span class="legend">少 <i v-for="level in LEGEND_LEVELS" :key="level"
                    :style="{ background: levelColor(level) }"></i> 多</span>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { Order } from '../../types/order';
import { DataAnalyzer } from '../../utils/analysis/data-analyzer';

interface Props {
    orders: Order[];
    timezone: string;
    timezoneName?: string;
    mondayAsFirstDay?: boolean;
    privacyMode?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
    timezoneName: '',
    mondayAsFirstDay: true,
    privacyMode: false
});

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const LEGEND_LEVELS = [0.1, 0.3, 0.5, 0.75, 1];

const distribution = computed(() => DataAnalyzer.generateHourlyDistribution(props.orders, props.timezone));

// 行顺序：以周一或周日开头（矩阵里 0=周一，6=周日）
const rows = computed(() => {
    const order = props.mondayAsFirstDay ? [0, 1, 2, 3, 4, 5, 6] : [6, 0, 1, 2, 3, 4, 5];
    return order.map(weekday => ({ weekday }));
});

const timezoneLabel = computed(() => props.timezoneName || props.timezone);

const pad = (hour: number) => String(hour % 24).padStart(2, '0');

// 颜色：订单数相对最大值的比例（线性，高低峰对比才明显），0 单为浅灰
const levelColor = (ratio: number) => `rgba(59, 130, 246, ${(0.08 + 0.92 * ratio).toFixed(2)})`;

const cellColor = (count: number) => {
    if (!count || distribution.value.max === 0) return '#f1f5f9';
    return levelColor(count / distribution.value.max);
};

const cellTitle = (weekday: number, hour: number) => {
    // 隐私模式下不暴露具体订单数
    if (props.privacyMode) return '';
    return `${WEEKDAY_NAMES[weekday]} ${pad(hour)}:00 - ${pad(hour + 1)}:00：${distribution.value.matrix[weekday][hour]} 单`;
};
</script>

<style scoped>
.heatmap-container {
    background: white;
    border-radius: 8px;
    padding: 16px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    display: flex;
    flex-direction: column;
    gap: 10px;
}

.heatmap-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
}

.heatmap-header h4 {
    margin: 0;
    color: #374151;
    font-size: 16px;
    font-weight: 600;
}

.heatmap-info {
    font-size: 12px;
    color: #6b7280;
    background: #f3f4f6;
    padding: 2px 6px;
    border-radius: 4px;
}

.heatmap-grid {
    display: grid;
    grid-template-columns: 36px repeat(24, minmax(0, 1fr));
    gap: 3px;
    align-items: center;
}

.hour-label {
    font-size: 10px;
    color: #9ca3af;
    text-align: center;
    white-space: nowrap;
    overflow: visible;
}

.weekday-label {
    font-size: 12px;
    color: #6b7280;
}

.cell {
    aspect-ratio: 1 / 1;
    max-height: 26px;
    width: 100%;
    border-radius: 3px;
}

.heatmap-footer {
    margin-top: auto; /* 卡片被拉高到与旁边等高时，说明文字贴底 */
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: #6b7280;
}

.legend {
    display: flex;
    align-items: center;
    gap: 3px;
}

.legend i {
    display: inline-block;
    width: 14px;
    height: 10px;
    border-radius: 2px;
}
</style>
