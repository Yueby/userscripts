<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import {
  getActiveScrollContainer,
  resolveTargetKey,
  type RemoteCursorState
} from '../modules/sync';

const props = defineProps<{
  rootEl: HTMLElement | null;
  cursors: readonly RemoteCursorState[];
  enabled: boolean;
}>();

interface HighlightRenderModel {
  left: number;
  top: number;
  width: number;
  height: number;
  badgeLeft: boolean;
  badgeBelow: boolean;
  isFocus: boolean;
  isActive: boolean;
}

interface CursorRenderModel {
  deviceId: string;
  name: string;
  color: string;
  bgTint: string;
  glowTint: string;
  x: number;
  y: number;
  pointerVisible: boolean;
  flipLeft: boolean;
  flipUp: boolean;
  clickSeq: number;
  interaction: RemoteCursorState['interaction'];
  highlight: HighlightRenderModel | null;
}

const layoutTick = ref(0);
let rafId: number | null = null;

function scheduleLayoutUpdate(): void {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    layoutTick.value++;
  });
}

function cancelLayoutUpdate(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function toAlphaColor(color: string, alpha: number): string {
  const hex = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    const full = raw.length === 3
      ? raw.split('').map(ch => ch + ch).join('')
      : raw;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

watch(
  [() => props.rootEl, () => props.enabled, () => props.cursors.length > 0],
  ([rootEl, enabled, hasCursors], _prev, onCleanup) => {
    if (!rootEl || !enabled || !hasCursors) {
      cancelLayoutUpdate();
      return;
    }

    const handleScroll = () => scheduleLayoutUpdate();
    const handleResize = () => scheduleLayoutUpdate();
    const handleTransitionEnd = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-collab-overlay]')) return;
      scheduleLayoutUpdate();
    };

    rootEl.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    rootEl.addEventListener('transitionend', handleTransitionEnd, { passive: true });
    window.addEventListener('resize', handleResize, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleLayoutUpdate());
      resizeObserver.observe(rootEl);
    }

    scheduleLayoutUpdate();

    onCleanup(() => {
      cancelLayoutUpdate();
      rootEl.removeEventListener('scroll', handleScroll, true);
      rootEl.removeEventListener('transitionend', handleTransitionEnd);
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
    });
  },
  { immediate: true }
);

onUnmounted(cancelLayoutUpdate);

const renderedCursors = computed<CursorRenderModel[]>(() => {
  // 依赖 layoutTick 以在滚动/窗口缩放时同步重算坐标
  void layoutTick.value;

  const rootEl = props.rootEl;
  if (!props.enabled || !rootEl || props.cursors.length === 0) return [];

  const rootRect = rootEl.getBoundingClientRect();
  if (rootRect.width <= 0 || rootRect.height <= 0) return [];

  const scrollEl = getActiveScrollContainer(rootEl);
  const scrollRect = scrollEl.getBoundingClientRect();

  const items: CursorRenderModel[] = [];

  for (const cursor of props.cursors) {
    if (!cursor.visible) continue;

    const color = cursor.color || '#3b82f6';
    const isFocus = cursor.interaction === 'focus';
    const isClick = cursor.interaction === 'click';
    const isActive = isFocus || isClick;

    const el = cursor.targetKey ? resolveTargetKey(cursor.targetKey, rootEl) : null;
    let highlight: HighlightRenderModel | null = null;
    let x = 0;
    let y = 0;

    if (el) {
      const elRect = el.getBoundingClientRect();
      const left = elRect.left - rootRect.left;
      const top = elRect.top - rootRect.top;
      const width = elRect.width;
      const height = elRect.height;

      const withinRoot =
        left + width > 0
        && left < rootRect.width
        && top + height > 0
        && top < rootRect.height;

      // 若元素位于滚动容器内部，避免滚动到 TabBar 下方时仍露出高亮框
      const withinScroll =
        scrollEl === rootEl
        || !scrollEl.contains(el)
        || (elRect.bottom > scrollRect.top + 2 && elRect.top < scrollRect.bottom - 2);

      if (withinRoot && withinScroll) {
        highlight = {
          left,
          top,
          width,
          height,
          badgeLeft: left + width > rootRect.width - 10 || left + width < 84,
          badgeBelow: top < 22,
          isFocus,
          isActive
        };
      }

      if (typeof cursor.targetRx === 'number' && typeof cursor.targetRy === 'number') {
        x = left + clamp01(cursor.targetRx) * width;
        y = top + clamp01(cursor.targetRy) * height;
      } else {
        x = clamp01(cursor.xRatio ?? 0.5) * rootRect.width;
        y = (scrollRect.top - rootRect.top) + ((cursor.yContent ?? 0) - scrollEl.scrollTop);
      }
    } else {
      x = clamp01(cursor.xRatio ?? 0.5) * rootRect.width;
      y = (scrollRect.top - rootRect.top) + ((cursor.yContent ?? 0) - scrollEl.scrollTop);
    }

    const pointerVisible =
      x >= -24
      && x <= rootRect.width + 24
      && y >= -24
      && y <= rootRect.height + 24;

    if (!pointerVisible && !highlight) continue;

    items.push({
      deviceId: cursor.deviceId,
      name: cursor.name || cursor.ipMasked || '协作者',
      color,
      bgTint: toAlphaColor(color, isActive ? 0.14 : 0.09),
      glowTint: toAlphaColor(color, isActive ? 0.28 : 0.16),
      x,
      y,
      pointerVisible,
      flipLeft: x > rootRect.width - 110,
      flipUp: y > rootRect.height - 34,
      clickSeq: cursor.clickSeq,
      interaction: cursor.interaction,
      highlight
    });
  }

  return items;
});
</script>

<template>
  <div
    v-if="enabled && renderedCursors.length > 0"
    data-collab-overlay="true"
    class="collab-cursor-overlay"
    aria-hidden="true"
  >
    <!-- 控件操作高亮层（在指针下方） -->
    <template v-for="item in renderedCursors" :key="`hl-${item.deviceId}`">
      <div
        v-if="item.highlight"
        class="collab-highlight-box"
        :class="{
          'is-active': item.highlight.isActive,
          'is-focus': item.highlight.isFocus
        }"
        :style="{
          left: `${item.highlight.left}px`,
          top: `${item.highlight.top}px`,
          width: `${item.highlight.width}px`,
          height: `${item.highlight.height}px`,
          borderColor: item.color,
          backgroundColor: item.bgTint,
          '--peer-color': item.color,
          '--peer-glow': item.glowTint
        }"
      >
        <span
          class="collab-highlight-badge"
          :class="{
            'align-left': item.highlight.badgeLeft,
            'align-below': item.highlight.badgeBelow
          }"
          :style="{ backgroundColor: item.color }"
        >
          <span v-if="item.highlight.isFocus" class="collab-editing-dot"></span>
          <span class="collab-badge-name">{{ item.name }}</span>
          <span v-if="item.highlight.isFocus" class="collab-badge-state">编辑中</span>
        </span>
      </div>
    </template>

    <!-- 虚拟鼠标指针层 -->
    <template v-for="item in renderedCursors" :key="`ptr-${item.deviceId}`">
      <div
        v-if="item.pointerVisible"
        class="collab-pointer"
        :style="{
          transform: `translate3d(${item.x}px, ${item.y}px, 0)`
        }"
      >
        <!-- 点击涟漪（以指针尖端 (0, 0) 为圆心） -->
        <span
          v-if="item.clickSeq > 0"
          :key="item.clickSeq"
          class="collab-click-ripple"
          :style="{ borderColor: item.color }"
        ></span>

        <!-- Figma 风格鼠标指针，尖端精确对齐 (0, 0) -->
        <svg
          class="collab-cursor-svg"
          width="20"
          height="20"
          viewBox="0 0 20 20"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M1.5 1.5L7.6 17.4L10.3 11.1L16.8 9.2L1.5 1.5Z"
            :fill="item.color"
            stroke="#ffffff"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
        </svg>

        <!-- 协作者姓名胶囊 -->
        <span
          class="collab-name-pill"
          :class="{
            'flip-left': item.flipLeft,
            'flip-up': item.flipUp
          }"
          :style="{ backgroundColor: item.color }"
        >
          {{ item.name }}
        </span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.collab-cursor-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 1400;
  user-select: none;
}

/* ====== 交互控件高亮框 ====== */
.collab-highlight-box {
  position: absolute;
  box-sizing: border-box;
  border: 2px solid var(--peer-color, #3b82f6);
  border-radius: 6px;
  pointer-events: none;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.7);
  transition:
    left 95ms cubic-bezier(0.2, 0, 0, 1),
    top 95ms cubic-bezier(0.2, 0, 0, 1),
    width 95ms cubic-bezier(0.2, 0, 0, 1),
    height 95ms cubic-bezier(0.2, 0, 0, 1),
    background-color 140ms ease,
    box-shadow 140ms ease,
    opacity 160ms ease;
}

.collab-highlight-box.is-active {
  box-shadow:
    0 0 0 2.5px var(--peer-glow, rgba(59, 130, 246, 0.25)),
    0 3px 10px var(--peer-glow, rgba(59, 130, 246, 0.2));
}

.collab-highlight-badge {
  position: absolute;
  bottom: calc(100% + 2px);
  right: -2px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 150px;
  padding: 1.5px 6px;
  border-radius: 999px;
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.22);
}

.collab-highlight-badge.align-left {
  left: -2px;
  right: auto;
}

.collab-highlight-badge.align-below {
  top: calc(100% + 2px);
  bottom: auto;
}

.collab-badge-name {
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 96px;
}

.collab-badge-state {
  opacity: 0.92;
  font-weight: 500;
}

.collab-editing-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #ffffff;
  flex-shrink: 0;
  animation: collab-editing-pulse 1.2s ease-in-out infinite;
}

@keyframes collab-editing-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.75);
  }
}

/* ====== Figma 风格虚拟指针 ====== */
.collab-pointer {
  position: absolute;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  pointer-events: none;
  will-change: transform;
  transition: transform 85ms linear, opacity 180ms ease;
}

.collab-cursor-svg {
  display: block;
  transform: translate(-1.5px, -1.5px);
  filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.25));
}

.collab-name-pill {
  position: absolute;
  left: 13px;
  top: 13px;
  max-width: 132px;
  padding: 2px 7px;
  border-radius: 999px;
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.18);
  transition: left 120ms ease, right 120ms ease, top 120ms ease;
}

.collab-name-pill.flip-left {
  left: auto;
  right: 6px;
}

.collab-name-pill.flip-up {
  top: -21px;
}

/* ====== 点击涟漪 ====== */
.collab-click-ripple {
  position: absolute;
  left: 0;
  top: 0;
  width: 24px;
  height: 24px;
  margin-left: -12px;
  margin-top: -12px;
  border-radius: 50%;
  border: 2px solid;
  box-sizing: border-box;
  pointer-events: none;
  animation: collab-click-ripple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

@keyframes collab-click-ripple {
  0% {
    transform: scale(0.25);
    opacity: 0.92;
  }
  70% {
    opacity: 0.45;
  }
  100% {
    transform: scale(2.15);
    opacity: 0;
  }
}
</style>
