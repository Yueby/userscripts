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

interface EdgeIndicatorModel {
  deviceId: string;
  name: string;
  color: string;
  borderTint: string;
  glowTint: string;
  direction: 'top' | 'bottom';
  xRatio: number;
  targetKey: string | null;
  targetLabel: string | null;
  yContent?: number;
  isFocus: boolean;
}

interface OverlayLayoutModel {
  cursors: CursorRenderModel[];
  topIndicators: EdgeIndicatorModel[];
  bottomIndicators: EdgeIndicatorModel[];
  topDockTop: number;
  bottomDockBottom: number;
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

const overlayLayout = computed<OverlayLayoutModel>(() => {
  // 依赖 layoutTick 以在滚动/窗口缩放时同步重算坐标
  void layoutTick.value;

  const empty: OverlayLayoutModel = {
    cursors: [],
    topIndicators: [],
    bottomIndicators: [],
    topDockTop: 8,
    bottomDockBottom: 8
  };

  const rootEl = props.rootEl;
  if (!props.enabled || !rootEl || props.cursors.length === 0) return empty;

  const rootRect = rootEl.getBoundingClientRect();
  if (rootRect.width <= 0 || rootRect.height <= 0) return empty;

  const scrollEl = getActiveScrollContainer(rootEl);
  const scrollRect = scrollEl.getBoundingClientRect();
  const scrollTopInRoot = Math.max(0, scrollRect.top - rootRect.top);
  const scrollBottomInRoot = Math.min(rootRect.height, scrollRect.bottom - rootRect.top);

  const cursors: CursorRenderModel[] = [];
  const topIndicators: EdgeIndicatorModel[] = [];
  const bottomIndicators: EdgeIndicatorModel[] = [];

  for (const cursor of props.cursors) {
    if (!cursor.visible) continue;

    const color = cursor.color || '#3b82f6';
    const name = cursor.name || cursor.ipMasked || '协作者';
    const isFocus = cursor.interaction === 'focus';
    const isClick = cursor.interaction === 'click';
    const isActive = isFocus || isClick;

    const el = cursor.targetKey ? resolveTargetKey(cursor.targetKey, rootEl) : null;
    const isInsideScroll = !el || scrollEl === rootEl || scrollEl.contains(el);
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
        !isInsideScroll
        || (elRect.bottom > scrollRect.top + 2 && elRect.top < scrollRect.bottom - 2);

      if (withinRoot && withinScroll) {
        highlight = {
          left,
          top,
          width,
          height,
          badgeLeft: left + width > rootRect.width - 10 || left + width < 84,
          badgeBelow: top < scrollTopInRoot + 22,
          isFocus,
          isActive
        };
      }

      if (typeof cursor.targetRx === 'number' && typeof cursor.targetRy === 'number') {
        x = left + clamp01(cursor.targetRx) * width;
        y = top + clamp01(cursor.targetRy) * height;
      } else {
        x = clamp01(cursor.xRatio ?? 0.5) * rootRect.width;
        y = scrollTopInRoot + ((cursor.yContent ?? 0) - scrollEl.scrollTop);
      }
    } else {
      x = clamp01(cursor.xRatio ?? 0.5) * rootRect.width;
      y = scrollTopInRoot + ((cursor.yContent ?? 0) - scrollEl.scrollTop);
    }

    let offscreenDirection: 'top' | 'bottom' | null = null;
    if (isInsideScroll) {
      if (y < scrollTopInRoot + 4) {
        offscreenDirection = 'top';
      } else if (y > scrollBottomInRoot - 4) {
        offscreenDirection = 'bottom';
      }
    } else if (y < -4) {
      offscreenDirection = 'top';
    } else if (y > rootRect.height + 4) {
      offscreenDirection = 'bottom';
    }

    if (offscreenDirection) {
      const indicator: EdgeIndicatorModel = {
        deviceId: cursor.deviceId,
        name,
        color,
        borderTint: toAlphaColor(color, 0.45),
        glowTint: toAlphaColor(color, 0.22),
        direction: offscreenDirection,
        xRatio: clamp01(x / rootRect.width),
        targetKey: cursor.targetKey ?? null,
        targetLabel: cursor.targetLabel ?? null,
        yContent: cursor.yContent,
        isFocus
      };
      if (offscreenDirection === 'top') {
        topIndicators.push(indicator);
      } else {
        bottomIndicators.push(indicator);
      }
    }

    const pointerVisible =
      offscreenDirection === null
      && x >= -24
      && x <= rootRect.width + 24
      && y >= -24
      && y <= rootRect.height + 24;

    if (!pointerVisible && !highlight) continue;

    cursors.push({
      deviceId: cursor.deviceId,
      name,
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

  return {
    cursors,
    topIndicators,
    bottomIndicators,
    topDockTop: scrollTopInRoot + 8,
    bottomDockBottom: Math.max(8, rootRect.height - scrollBottomInRoot + 8)
  };
});

const hasOverlayContent = computed(() => {
  const layout = overlayLayout.value;
  return (
    layout.cursors.length > 0
    || layout.topIndicators.length > 0
    || layout.bottomIndicators.length > 0
  );
});

function formatIndicatorTitle(item: EdgeIndicatorModel): string {
  const directionText = item.direction === 'top' ? '上方' : '下方';
  const labelPart = item.targetLabel ? ` · ${item.targetLabel}` : '';
  const statePart = item.isFocus ? '（编辑中）' : '';
  return `点击定位到${directionText}：${item.name}${labelPart}${statePart}`;
}

function locateSidebarPeer(item: EdgeIndicatorModel): void {
  const rootEl = props.rootEl;
  if (!rootEl) return;

  const scrollEl = getActiveScrollContainer(rootEl);
  const el = item.targetKey ? resolveTargetKey(item.targetKey, rootEl) : null;

  if (el && (scrollEl === rootEl || scrollEl.contains(el))) {
    const elRect = el.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const elCenterInContent = (elRect.top - scrollRect.top) + scrollEl.scrollTop + elRect.height / 2;
    const targetTop = Math.max(0, elCenterInContent - scrollEl.clientHeight / 2);
    scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    return;
  }

  if (typeof item.yContent === 'number' && Number.isFinite(item.yContent)) {
    const targetTop = Math.max(0, item.yContent - scrollEl.clientHeight / 2);
    scrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
  }
}
</script>

<template>
  <div
    v-if="enabled && hasOverlayContent"
    data-collab-overlay="true"
    class="collab-cursor-overlay"
  >
    <!-- 控件操作高亮层（在指针下方） -->
    <div aria-hidden="true">
      <template v-for="item in overlayLayout.cursors" :key="`hl-${item.deviceId}`">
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
      <template v-for="item in overlayLayout.cursors" :key="`ptr-${item.deviceId}`">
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

    <!-- 顶部越界可点击指示条 -->
    <div
      v-if="overlayLayout.topIndicators.length > 0"
      class="collab-edge-dock collab-edge-dock-top"
      :class="{ 'is-single': overlayLayout.topIndicators.length === 1 }"
      :style="{ top: `${overlayLayout.topDockTop}px` }"
    >
      <template v-if="overlayLayout.topIndicators.length === 1">
        <div
          v-for="item in overlayLayout.topIndicators"
          :key="`edge-top-${item.deviceId}`"
          class="collab-edge-single-anchor collab-edge-single-top"
          :style="{
            left: `${item.xRatio * 100}%`,
            transform: `translateX(${-item.xRatio * 100}%)`
          }"
        >
          <button
            type="button"
            class="collab-edge-pill"
            data-collab-overlay="true"
            :title="formatIndicatorTitle(item)"
            :aria-label="formatIndicatorTitle(item)"
            :style="{
              '--peer-color': item.color,
              '--peer-border': item.borderTint,
              '--peer-glow': item.glowTint
            }"
            @click="locateSidebarPeer(item)"
          >
            <span class="collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
            <svg class="collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M6 10V2.25M6 2.25L2.75 5.5M6 2.25L9.25 5.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span class="collab-edge-name">{{ item.name }}</span>
            <template v-if="item.targetLabel">
              <span class="collab-edge-sep" aria-hidden="true">·</span>
              <span class="collab-edge-label">{{ item.targetLabel }}</span>
            </template>
            <span v-if="item.isFocus" class="collab-edge-focus-dot" title="编辑中"></span>
          </button>
        </div>
      </template>
      <template v-else>
        <button
          v-for="item in overlayLayout.topIndicators"
          :key="`edge-top-${item.deviceId}`"
          type="button"
          class="collab-edge-pill"
          data-collab-overlay="true"
          :title="formatIndicatorTitle(item)"
          :aria-label="formatIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locateSidebarPeer(item)"
        >
          <span class="collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <svg class="collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 10V2.25M6 2.25L2.75 5.5M6 2.25L9.25 5.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="collab-edge-sep" aria-hidden="true">·</span>
            <span class="collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="collab-edge-focus-dot" title="编辑中"></span>
        </button>
      </template>
    </div>

    <!-- 底部越界可点击指示条 -->
    <div
      v-if="overlayLayout.bottomIndicators.length > 0"
      class="collab-edge-dock collab-edge-dock-bottom"
      :class="{ 'is-single': overlayLayout.bottomIndicators.length === 1 }"
      :style="{ bottom: `${overlayLayout.bottomDockBottom}px` }"
    >
      <template v-if="overlayLayout.bottomIndicators.length === 1">
        <div
          v-for="item in overlayLayout.bottomIndicators"
          :key="`edge-bottom-${item.deviceId}`"
          class="collab-edge-single-anchor collab-edge-single-bottom"
          :style="{
            left: `${item.xRatio * 100}%`,
            transform: `translateX(${-item.xRatio * 100}%)`
          }"
        >
          <button
            type="button"
            class="collab-edge-pill"
            data-collab-overlay="true"
            :title="formatIndicatorTitle(item)"
            :aria-label="formatIndicatorTitle(item)"
            :style="{
              '--peer-color': item.color,
              '--peer-border': item.borderTint,
              '--peer-glow': item.glowTint
            }"
            @click="locateSidebarPeer(item)"
          >
            <span class="collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
            <svg class="collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M6 2V9.75M6 9.75L2.75 6.5M6 9.75L9.25 6.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span class="collab-edge-name">{{ item.name }}</span>
            <template v-if="item.targetLabel">
              <span class="collab-edge-sep" aria-hidden="true">·</span>
              <span class="collab-edge-label">{{ item.targetLabel }}</span>
            </template>
            <span v-if="item.isFocus" class="collab-edge-focus-dot" title="编辑中"></span>
          </button>
        </div>
      </template>
      <template v-else>
        <button
          v-for="item in overlayLayout.bottomIndicators"
          :key="`edge-bottom-${item.deviceId}`"
          type="button"
          class="collab-edge-pill"
          data-collab-overlay="true"
          :title="formatIndicatorTitle(item)"
          :aria-label="formatIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locateSidebarPeer(item)"
        >
          <span class="collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <svg class="collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 2V9.75M6 9.75L2.75 6.5M6 9.75L9.25 6.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="collab-edge-sep" aria-hidden="true">·</span>
            <span class="collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="collab-edge-focus-dot" title="编辑中"></span>
        </button>
      </template>
    </div>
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

/* ====== 越界可点击定位指示条 ====== */
.collab-edge-dock {
  position: absolute;
  left: 10px;
  right: 10px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  pointer-events: none;
  z-index: 2;
}

.collab-edge-dock.is-single {
  display: block;
  height: 0;
}

.collab-edge-single-anchor {
  position: absolute;
  max-width: 100%;
  pointer-events: none;
  transition: left 110ms linear, transform 110ms linear;
}

.collab-edge-single-top {
  top: 0;
}

.collab-edge-single-bottom {
  bottom: 0;
}

.collab-edge-pill {
  appearance: none;
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: min(260px, 100%);
  height: 26px;
  padding: 0 9px 0 7px;
  border-radius: 999px;
  border: 1.5px solid var(--peer-border, rgba(59, 130, 246, 0.45));
  background: rgba(255, 255, 255, 0.92);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: #0f172a;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  box-shadow:
    0 3px 10px rgba(15, 23, 42, 0.1),
    0 1px 2px rgba(15, 23, 42, 0.06),
    inset 0 0 0 1px rgba(255, 255, 255, 0.7);
  pointer-events: auto;
  cursor: pointer;
  box-sizing: border-box;
  transition:
    transform 150ms cubic-bezier(0.2, 0, 0, 1),
    box-shadow 150ms ease,
    border-color 150ms ease,
    background-color 150ms ease;
}

.collab-edge-pill:hover {
  background: #ffffff;
  border-color: var(--peer-color, #3b82f6);
  transform: translateY(-1.5px);
  box-shadow:
    0 6px 16px rgba(15, 23, 42, 0.14),
    0 0 0 2.5px var(--peer-glow, rgba(59, 130, 246, 0.22));
}

.collab-edge-pill:active {
  transform: translateY(0);
}

.collab-edge-pill:focus {
  outline: none;
}

.collab-edge-pill:focus-visible {
  border-color: var(--peer-color, #3b82f6);
  box-shadow:
    0 4px 12px rgba(15, 23, 42, 0.12),
    0 0 0 3px var(--peer-glow, rgba(59, 130, 246, 0.28));
}

.collab-edge-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.9);
}

.collab-edge-arrow {
  display: block;
  flex-shrink: 0;
  color: var(--peer-color, #3b82f6);
}

.collab-edge-name {
  font-weight: 600;
  color: #0f172a;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 96px;
}

.collab-edge-sep {
  color: #94a3b8;
  flex-shrink: 0;
}

.collab-edge-label {
  color: #475569;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 112px;
}

.collab-edge-focus-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--peer-color, #3b82f6);
  flex-shrink: 0;
  animation: collab-editing-pulse 1.2s ease-in-out infinite;
}
</style>
