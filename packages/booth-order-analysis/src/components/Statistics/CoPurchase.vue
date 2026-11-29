<template>
    <div class="copurchase-container">
        <div class="copurchase-header">
            <h4>关联购买</h4>
            <span class="copurchase-info">
                多商品订单 {{ privacyMode ? '**' : result.multiItemOrders }} / {{ privacyMode ? '**' : result.totalOrders }}
            </span>
        </div>

        <div v-if="result.pairs.length === 0" class="copurchase-empty">所选时间段内没有一起购买的商品</div>
        <div v-else class="pair-list">
            <div v-for="pair in result.pairs" :key="pair.itemIdA + '-' + pair.itemIdB" class="pair-row">
                <div class="pair-items">
                    <div class="pair-item">
                        <ItemIcon :item-id="pair.itemIdA" size="28px" :privacy-mode="privacyMode" />
                        <span class="pair-name" :title="privacyMode ? '' : pair.nameA">{{ displayName(pair.nameA) }}</span>
                    </div>
                    <div class="pair-item">
                        <ItemIcon :item-id="pair.itemIdB" size="28px" :privacy-mode="privacyMode" />
                        <span class="pair-name" :title="privacyMode ? '' : pair.nameB">{{ displayName(pair.nameB) }}</span>
                    </div>
                </div>
                <div class="pair-stats">
                    <span class="pair-count">{{ privacyMode ? '**' : pair.count }} 单</span>
                    <span class="pair-rate" :title="privacyMode ? '' : '买了其中一个的订单里，同时买另一个的比例'">
                        {{ privacyMode ? '**' : percent(pair.rateA) }} / {{ privacyMode ? '**' : percent(pair.rateB) }}
                    </span>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { Order } from '../../types/order';
import { DataAnalyzer } from '../../utils/analysis/data-analyzer';
import ItemIcon from '../common/ItemIcon/index.vue';

interface Props {
    orders: Order[];
    maxPairs?: number;
    privacyMode?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
    maxPairs: 10,
    privacyMode: false
});

const result = computed(() => DataAnalyzer.generateCoPurchasePairs(props.orders, props.maxPairs));

// 去掉商品名前面的活动前缀（如 "[🔥SALE 30%OFF] "），列表里更容易看出是哪个商品
const displayName = (name: string) => {
    if (props.privacyMode) return '商品';
    return name.replace(/^\[[^\]]*\]\s*/, '');
};

const percent = (rate: number) => `${Math.round(rate * 100)}%`;
</script>

<style scoped>
.copurchase-container {
    background: white;
    border-radius: 8px;
    padding: 16px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
    box-sizing: border-box;
}

.copurchase-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
}

.copurchase-header h4 {
    margin: 0;
    color: #374151;
    font-size: 16px;
    font-weight: 600;
}

.copurchase-info {
    font-size: 12px;
    color: #6b7280;
    background: #f3f4f6;
    padding: 2px 6px;
    border-radius: 4px;
}

.copurchase-empty {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 24px;
    color: #9ca3af;
    font-size: 13px;
}

.pair-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1;
    min-height: 0; /* 卡片高度由外层决定，列表内部滚动 */
    overflow-y: auto;
    padding-right: 4px;
}

.pair-list::-webkit-scrollbar {
    width: 4px;
}

.pair-list::-webkit-scrollbar-track {
    background: #f1f5f9;
    border-radius: 2px;
}

.pair-list::-webkit-scrollbar-thumb {
    background: #cbd5e1;
    border-radius: 2px;
}

.pair-list::-webkit-scrollbar-thumb:hover {
    background: #94a3b8;
}

.pair-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 6px 8px;
    background: #f8fafc;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    transition: background-color 0.15s ease, border-color 0.15s ease;
}

.pair-row:hover {
    background: #f1f5f9;
    border-color: #d1d5db;
}

.pair-items {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    flex: 1;
}

.pair-item {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.pair-name {
    font-size: 12px;
    color: #374151;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pair-stats {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    flex-shrink: 0;
}

.pair-count {
    font-size: 13px;
    font-weight: 700;
    color: #1f2937;
    white-space: nowrap;
}

.pair-rate {
    font-size: 11px;
    color: #6b7280;
    cursor: default;
    white-space: nowrap;
}

/* 响应式设计 */
@media (max-width: 1099px) {
    .copurchase-container {
        height: auto;
        max-height: 380px;
    }
}

@media (max-width: 768px) {
    .copurchase-container {
        padding: 12px;
        max-height: 360px;
    }

    .copurchase-header {
        gap: 8px;
        flex-wrap: wrap;
    }

    .copurchase-header h4 {
        font-size: 14px;
    }

    .pair-list {
        -webkit-overflow-scrolling: touch;
        overscroll-behavior: contain;
    }

    .pair-row {
        padding: 8px;
        gap: 8px;
    }

    .pair-name {
        font-size: 12px;
    }

    .pair-count {
        font-size: 13px;
    }
}

@media (hover: none), (pointer: coarse) {
    .pair-row:hover {
        background: #f8fafc;
        border-color: #e5e7eb;
    }
}
</style>
