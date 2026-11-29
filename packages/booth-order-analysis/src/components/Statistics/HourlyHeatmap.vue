<template>
    <div class="heatmap-container">
        <div class="heatmap-header">
            <h4>时段分布</h4>
            <span class="heatmap-info">{{ timezoneLabel }}</span>
        </div>

        <div class="heatmap-scroll">
            <div class="heatmap-grid">
                <!-- 小时刻度 -->
                <div class="corner"></div>
                <div v-for="hour in 24" :key="'h' + hour" class="hour-label">{{ (hour - 1) % 3 === 0 ? hour - 1 : '' }}</div>

                <template v-for="row in rows" :key="row.weekday">
                    <div class="weekday-label">{{ WEEKDAY_NAMES[row.weekday] }}</div>
                    <div v-for="hour in 24" :key="row.weekday + '-' + hour" class="cell"
                        :class="{ selected: isCellSelected(row.weekday, hour - 1), clickable: !privacyMode }"
                        :style="{ background: cellColor(distribution.matrix[row.weekday][hour - 1]) }"
                        :title="cellTitle(row.weekday, hour - 1)"
                        @click="selectCell(row.weekday, hour - 1)"></div>
                </template>
            </div>
        </div>

        <div v-if="selectedCaption" class="heatmap-selected">
            <span>{{ selectedCaption }}</span>
            <button type="button" class="booth-btn booth-btn-ghost booth-btn-icon booth-btn-sm clear-selected"
                @click="selectedCell = null" aria-label="关闭选中时段提示">×</button>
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
import { computed, ref, watch } from 'vue';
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

const selectedCell = ref<{ weekday: number; hour: number } | null>(null);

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

const isCellSelected = (weekday: number, hour: number) => {
    return selectedCell.value?.weekday === weekday && selectedCell.value?.hour === hour;
};

const selectCell = (weekday: number, hour: number) => {
    // 隐私模式下不显示具体数字提示
    if (props.privacyMode) return;
    if (isCellSelected(weekday, hour)) {
        selectedCell.value = null;
    } else {
        selectedCell.value = { weekday, hour };
    }
};

const selectedCaption = computed(() => {
    if (props.privacyMode || !selectedCell.value) return '';
    const { weekday, hour } = selectedCell.value;
    const count = distribution.value.matrix[weekday]?.[hour] ?? 0;
    return `${WEEKDAY_NAMES[weekday]} ${pad(hour)}:00 - ${pad(hour + 1)}:00：${count} 单`;
});

watch(() => props.privacyMode, (masked) => {
    if (masked) selectedCell.value = null;
});

watch(() => props.orders, () => {
    selectedCell.value = null;
});
</script>

<style scoped>
.heatmap-container {
    background: white;
    border-radius: 8px;
    padding: 16px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
}

.heatmap-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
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

.heatmap-scroll {
    width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-x: contain;
}

.heatmap-grid {
    display: grid;
    grid-template-columns: 36px repeat(24, minmax(0, 1fr));
    gap: 3px;
    align-items: center;
}

.hour-label {
    font-size: 11px;
    color: #9ca3af;
    text-align: center;
    white-space: nowrap;
    overflow: visible;
}

.weekday-label {
    font-size: 12px;
    color: #6b7280;
    white-space: nowrap;
}

.cell {
    aspect-ratio: 1 / 1;
    max-height: 26px;
    width: 100%;
    border-radius: 4px;
}

.cell.clickable {
    cursor: pointer;
}

.cell.clickable:hover:not(.selected) {
    outline: 1px solid #3b82f6;
    outline-offset: -1px;
}

.cell.selected {
    outline: 2px solid #1d4ed8;
    outline-offset: -1px;
    position: relative;
    z-index: 1;
}

.heatmap-selected {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 12px;
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    border-radius: 6px;
    font-size: 12px;
    color: #1e40af;
    font-weight: 500;
}

.clear-selected {
    min-width: 24px !important;
    min-height: 24px !important;
    padding: 0 !important;
    color: #3b82f6;
    font-size: 16px;
    line-height: 1;
    flex-shrink: 0;
}

.clear-selected:hover:not(:disabled) {
    background: #dbeafe;
    border-color: #bfdbfe;
    color: #1d4ed8;
}

.heatmap-footer {
    margin-top: auto; /* 卡片被拉高到与旁边等高时，说明文字贴底 */
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    font-size: 12px;
    color: #6b7280;
}

.legend {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
}

.legend i {
    display: inline-block;
    width: 12px;
    height: 12px;
    border-radius: 4px;
}

/* 响应式设计 */
@media (max-width: 768px) {
    .heatmap-container {
        padding: 12px;
    }

    .heatmap-header h4 {
        font-size: 14px;
    }

    .heatmap-scroll {
        padding-bottom: 4px;
    }

    .heatmap-grid {
        grid-template-columns: 38px repeat(24, minmax(22px, 1fr));
        min-width: 600px;
    }

    .corner,
    .weekday-label {
        position: sticky;
        left: 0;
        background: white;
        z-index: 2;
        padding-right: 4px;
    }

    .cell {
        min-height: 22px;
    }

    .heatmap-footer {
        font-size: 11px;
    }
}

@media (hover: none), (pointer: coarse) {
    .cell.clickable:hover:not(.selected) {
        outline: none;
    }
}
</style>
