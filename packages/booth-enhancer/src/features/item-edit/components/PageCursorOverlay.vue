<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import {
  getBoothPageRoot,
  resolvePageTargetKey,
  type RemoteCursorState
} from '../modules/sync';

const props = defineProps<{
  pageCursors: readonly RemoteCursorState[];
  sidebarPeers: readonly RemoteCursorState[];
  sidebarOpen: boolean;
  enabled: boolean;
}>();

const emit = defineEmits<{
  (e: 'open-sidebar'): void;
}>();

type EdgeDirection = 'top' | 'bottom' | 'left' | 'right';

interface PageHighlightModel {
  left: number;
  top: number;
  width: number;
  height: number;
  badgeLeft: boolean;
  badgeBelow: boolean;
  isFocus: boolean;
  isActive: boolean;
}

interface PageCursorModel {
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
  highlight: PageHighlightModel | null;
}

interface PageEdgeIndicatorModel {
  deviceId: string;
  name: string;
  color: string;
  borderTint: string;
  glowTint: string;
  direction: EdgeDirection;
  targetKey: string | null;
  targetLabel: string | null;
  yContent?: number;
  fallbackY: number;
  isFocus: boolean;
}

interface PageOverlayLayout {
  cursors: PageCursorModel[];
  topIndicators: PageEdgeIndicatorModel[];
  bottomIndicators: PageEdgeIndicatorModel[];
  leftIndicators: PageEdgeIndicatorModel[];
  rightIndicators: PageEdgeIndicatorModel[];
  horizontalDockRight: number;
  rightDockRight: number;
}

const layoutTick = ref(0);
let rafId: number | null = null;
let sidebarTransitionTimer: ReturnType<typeof setTimeout> | null = null;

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

function clearSidebarTransitionTimer(): void {
  if (sidebarTransitionTimer !== null) {
    clearTimeout(sidebarTransitionTimer);
    sidebarTransitionTimer = null;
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

const shouldTrackViewport = computed(() => {
  return props.enabled && (
    props.pageCursors.length > 0
    || (!props.sidebarOpen && props.sidebarPeers.length > 0)
  );
});

watch(
  shouldTrackViewport,
  (active, _prev, onCleanup) => {
    if (!active) {
      cancelLayoutUpdate();
      return;
    }

    const handleScroll = () => scheduleLayoutUpdate();
    const handleResize = () => scheduleLayoutUpdate();

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize, { passive: true });
    scheduleLayoutUpdate();

    onCleanup(() => {
      cancelLayoutUpdate();
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
    });
  },
  { immediate: true }
);

watch(
  () => props.sidebarOpen,
  (_open, _prev, onCleanup) => {
    clearSidebarTransitionTimer();
    if (!shouldTrackViewport.value) return;

    scheduleLayoutUpdate();
    sidebarTransitionTimer = setTimeout(() => {
      sidebarTransitionTimer = null;
      scheduleLayoutUpdate();
    }, 320);

    onCleanup(() => {
      clearSidebarTransitionTimer();
    });
  }
);

onUnmounted(() => {
  cancelLayoutUpdate();
  clearSidebarTransitionTimer();
});

function getOpenSidebarRect(vw: number): DOMRect | null {
  if (!props.sidebarOpen) return null;
  const panelEl = document.getElementById('booth-enhancer-panel-root');
  if (!panelEl) return null;
  const rect = panelEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || rect.left >= vw - 8) return null;
  return rect;
}

const showClosedSidebarHint = computed(() => {
  return props.enabled && !props.sidebarOpen && props.sidebarPeers.length > 0;
});

const closedSidebarHintModel = computed(() => {
  const peers = props.sidebarPeers;
  if (!showClosedSidebarHint.value || peers.length === 0) return null;

  const first = peers[0];
  const primaryName = first.name || first.ipMasked || '协作者';
  const primaryColor = first.color || '#3b82f6';
  const dots = peers.slice(0, 2).map(peer => ({
    deviceId: peer.deviceId,
    color: peer.color || '#3b82f6'
  }));
  const peerText = peers.length === 1
    ? primaryName
    : `${primaryName} 等 ${peers.length} 人`;
  const anyEditing = peers.some(peer => peer.interaction === 'focus');

  return {
    dots,
    peerText,
    primaryColor,
    borderTint: toAlphaColor(primaryColor, 0.48),
    glowTint: toAlphaColor(primaryColor, 0.22),
    anyEditing,
    title: `${peerText} 正在插件侧边栏协作，点击展开侧边栏`
  };
});

const pageLayout = computed<PageOverlayLayout>(() => {
  void layoutTick.value;

  const empty: PageOverlayLayout = {
    cursors: [],
    topIndicators: [],
    bottomIndicators: [],
    leftIndicators: [],
    rightIndicators: [],
    horizontalDockRight: 16,
    rightDockRight: 40
  };

  if (!props.enabled || props.pageCursors.length === 0) return empty;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return empty;

  const panelRect = getOpenSidebarRect(vw);
  const pageRoot = getBoothPageRoot();
  const pageRootRect = pageRoot.getBoundingClientRect();

  const panelRightOcclusion = panelRect ? Math.max(0, vw - panelRect.left) : 0;
  const horizontalDockRight = panelRightOcclusion > 0 && vw - panelRightOcclusion >= 220
    ? panelRightOcclusion + 16
    : 16;
  const rightDockRight = panelRect
    ? Math.max(16, panelRightOcclusion + 12)
    : (vw <= 768 ? 48 : 40);

  const cursors: PageCursorModel[] = [];
  const topIndicators: PageEdgeIndicatorModel[] = [];
  const bottomIndicators: PageEdgeIndicatorModel[] = [];
  const leftIndicators: PageEdgeIndicatorModel[] = [];
  const rightIndicators: PageEdgeIndicatorModel[] = [];

  for (const cursor of props.pageCursors) {
    if (!cursor.visible) continue;

    const color = cursor.color || '#3b82f6';
    const name = cursor.name || cursor.ipMasked || '协作者';
    const isFocus = cursor.interaction === 'focus';
    const isClick = cursor.interaction === 'click';
    const isActive = isFocus || isClick;

    const el = cursor.targetKey ? resolvePageTargetKey(cursor.targetKey, pageRoot) : null;
    let highlight: PageHighlightModel | null = null;
    let x = 0;
    let y = 0;

    if (el) {
      const elRect = el.getBoundingClientRect();
      if (typeof cursor.targetRx === 'number' && typeof cursor.targetRy === 'number') {
        x = elRect.left + clamp01(cursor.targetRx) * elRect.width;
        y = elRect.top + clamp01(cursor.targetRy) * elRect.height;
      } else {
        x = elRect.left + elRect.width * 0.5;
        y = elRect.top + elRect.height * 0.5;
      }

      const intersectsViewport =
        elRect.width > 0
        && elRect.height > 0
        && elRect.right > 0
        && elRect.left < vw
        && elRect.bottom > 0
        && elRect.top < vh;

      const fullyBehindSidebar =
        panelRect !== null
        && elRect.left >= panelRect.left
        && elRect.top >= panelRect.top
        && elRect.bottom <= panelRect.bottom;

      if (intersectsViewport && !fullyBehindSidebar) {
        const elRightBoundary =
          panelRect !== null && elRect.bottom > panelRect.top && elRect.top < panelRect.bottom
            ? panelRect.left
            : vw;
        highlight = {
          left: elRect.left,
          top: elRect.top,
          width: elRect.width,
          height: elRect.height,
          badgeLeft: elRect.left + elRect.width > elRightBoundary - 12 || elRect.left + elRect.width < 96,
          badgeBelow: elRect.top < 24,
          isFocus,
          isActive
        };
      }
    } else {
      x = pageRootRect.left + clamp01(cursor.xRatio ?? 0.5) * pageRootRect.width;
      y = pageRootRect.top + (cursor.yContent ?? 0);
    }

    const inSidebarVerticalRange =
      panelRect !== null
      && y >= panelRect.top - 6
      && y <= panelRect.bottom + 6;
    const effectiveRight = inSidebarVerticalRange && panelRect ? panelRect.left : vw;

    let offscreenDirection: EdgeDirection | null = null;
    if (y < 8) {
      offscreenDirection = 'top';
    } else if (y > vh - 8) {
      offscreenDirection = 'bottom';
    } else if (x < 8) {
      offscreenDirection = 'left';
    } else if (x > effectiveRight - 8) {
      offscreenDirection = 'right';
    }

    if (offscreenDirection) {
      const indicator: PageEdgeIndicatorModel = {
        deviceId: cursor.deviceId,
        name,
        color,
        borderTint: toAlphaColor(color, 0.45),
        glowTint: toAlphaColor(color, 0.22),
        direction: offscreenDirection,
        targetKey: cursor.targetKey ?? null,
        targetLabel: cursor.targetLabel ?? null,
        yContent: cursor.yContent,
        fallbackY: y,
        isFocus
      };

      if (offscreenDirection === 'top') topIndicators.push(indicator);
      else if (offscreenDirection === 'bottom') bottomIndicators.push(indicator);
      else if (offscreenDirection === 'left') leftIndicators.push(indicator);
      else rightIndicators.push(indicator);
    }

    const pointerVisible = offscreenDirection === null;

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
      flipLeft: x > effectiveRight - 120,
      flipUp: y > vh - 36,
      clickSeq: cursor.clickSeq,
      highlight
    });
  }

  return {
    cursors,
    topIndicators,
    bottomIndicators,
    leftIndicators,
    rightIndicators,
    horizontalDockRight,
    rightDockRight
  };
});

const hasPageOverlay = computed(() => {
  if (!props.enabled) return false;
  if (showClosedSidebarHint.value) return true;
  const layout = pageLayout.value;
  return (
    layout.cursors.length > 0
    || layout.topIndicators.length > 0
    || layout.bottomIndicators.length > 0
    || layout.leftIndicators.length > 0
    || layout.rightIndicators.length > 0
  );
});

const directionLabels: Record<EdgeDirection, string> = {
  top: '上方',
  bottom: '下方',
  left: '左侧',
  right: '右侧'
};

function formatPageIndicatorTitle(item: PageEdgeIndicatorModel): string {
  const labelPart = item.targetLabel ? ` · ${item.targetLabel}` : '';
  const statePart = item.isFocus ? '（编辑中）' : '';
  return `点击定位到页面${directionLabels[item.direction]}：${item.name}${labelPart}${statePart}`;
}

function locatePagePeer(item: PageEdgeIndicatorModel): void {
  const pageRoot = getBoothPageRoot();
  const el = item.targetKey ? resolvePageTargetKey(item.targetKey, pageRoot) : null;
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    return;
  }

  let viewportY = item.fallbackY;
  if (typeof item.yContent === 'number' && Number.isFinite(item.yContent)) {
    viewportY = pageRoot.getBoundingClientRect().top + item.yContent;
  }
  const targetTop = Math.max(0, window.scrollY + viewportY - window.innerHeight * 0.42);
  window.scrollTo({ top: targetTop, behavior: 'smooth' });
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="hasPageOverlay"
      data-collab-overlay="true"
      class="page-collab-overlay"
    >
      <!-- 原生页面控件高亮层 & 虚拟指针层 -->
      <div aria-hidden="true">
        <template v-for="item in pageLayout.cursors" :key="`page-hl-${item.deviceId}`">
          <div
            v-if="item.highlight"
            class="page-collab-highlight-box"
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
              class="page-collab-highlight-badge"
              :class="{
                'align-left': item.highlight.badgeLeft,
                'align-below': item.highlight.badgeBelow
              }"
              :style="{ backgroundColor: item.color }"
            >
              <span v-if="item.highlight.isFocus" class="page-collab-editing-dot"></span>
              <span class="page-collab-badge-name">{{ item.name }}</span>
              <span v-if="item.highlight.isFocus" class="page-collab-badge-state">编辑中</span>
            </span>
          </div>
        </template>

        <template v-for="item in pageLayout.cursors" :key="`page-ptr-${item.deviceId}`">
          <div
            v-if="item.pointerVisible"
            class="page-collab-pointer"
            :style="{
              transform: `translate3d(${item.x}px, ${item.y}px, 0)`
            }"
          >
            <span
              v-if="item.clickSeq > 0"
              :key="item.clickSeq"
              class="page-collab-click-ripple"
              :style="{ borderColor: item.color }"
            ></span>

            <svg
              class="page-collab-cursor-svg"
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

            <span
              class="page-collab-name-pill"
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

      <!-- 顶部越界定位栈 -->
      <div
        v-if="pageLayout.topIndicators.length > 0"
        class="page-collab-edge-dock page-collab-edge-top"
        :style="{ right: `${pageLayout.horizontalDockRight}px` }"
      >
        <button
          v-for="item in pageLayout.topIndicators"
          :key="`page-edge-top-${item.deviceId}`"
          type="button"
          class="page-collab-edge-pill"
          data-collab-overlay="true"
          :title="formatPageIndicatorTitle(item)"
          :aria-label="formatPageIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locatePagePeer(item)"
        >
          <span class="page-collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <svg class="page-collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 10V2.25M6 2.25L2.75 5.5M6 2.25L9.25 5.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="page-collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="page-collab-edge-sep" aria-hidden="true">·</span>
            <span class="page-collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="page-collab-edge-focus-dot" title="编辑中"></span>
        </button>
      </div>

      <!-- 底部越界定位栈 -->
      <div
        v-if="pageLayout.bottomIndicators.length > 0"
        class="page-collab-edge-dock page-collab-edge-bottom"
        :style="{ right: `${pageLayout.horizontalDockRight}px` }"
      >
        <button
          v-for="item in pageLayout.bottomIndicators"
          :key="`page-edge-bottom-${item.deviceId}`"
          type="button"
          class="page-collab-edge-pill"
          data-collab-overlay="true"
          :title="formatPageIndicatorTitle(item)"
          :aria-label="formatPageIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locatePagePeer(item)"
        >
          <span class="page-collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <svg class="page-collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 2V9.75M6 9.75L2.75 6.5M6 9.75L9.25 6.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="page-collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="page-collab-edge-sep" aria-hidden="true">·</span>
            <span class="page-collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="page-collab-edge-focus-dot" title="编辑中"></span>
        </button>
      </div>

      <!-- 左侧越界定位栈 -->
      <div
        v-if="pageLayout.leftIndicators.length > 0"
        class="page-collab-edge-dock page-collab-edge-left"
      >
        <button
          v-for="item in pageLayout.leftIndicators"
          :key="`page-edge-left-${item.deviceId}`"
          type="button"
          class="page-collab-edge-pill"
          data-collab-overlay="true"
          :title="formatPageIndicatorTitle(item)"
          :aria-label="formatPageIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locatePagePeer(item)"
        >
          <span class="page-collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <svg class="page-collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M10 6H2.25M2.25 6L5.5 2.75M2.25 6L5.5 9.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span class="page-collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="page-collab-edge-sep" aria-hidden="true">·</span>
            <span class="page-collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="page-collab-edge-focus-dot" title="编辑中"></span>
        </button>
      </div>

      <!-- 右侧越界定位栈（自动避开打开的侧边栏与收起提示） -->
      <div
        v-if="pageLayout.rightIndicators.length > 0"
        class="page-collab-edge-dock page-collab-edge-right"
        :class="{ 'below-sidebar-hint': showClosedSidebarHint }"
        :style="{ right: `${pageLayout.rightDockRight}px` }"
      >
        <button
          v-for="item in pageLayout.rightIndicators"
          :key="`page-edge-right-${item.deviceId}`"
          type="button"
          class="page-collab-edge-pill"
          data-collab-overlay="true"
          :title="formatPageIndicatorTitle(item)"
          :aria-label="formatPageIndicatorTitle(item)"
          :style="{
            '--peer-color': item.color,
            '--peer-border': item.borderTint,
            '--peer-glow': item.glowTint
          }"
          @click="locatePagePeer(item)"
        >
          <span class="page-collab-edge-dot" :style="{ backgroundColor: item.color }"></span>
          <span class="page-collab-edge-name">{{ item.name }}</span>
          <template v-if="item.targetLabel">
            <span class="page-collab-edge-sep" aria-hidden="true">·</span>
            <span class="page-collab-edge-label">{{ item.targetLabel }}</span>
          </template>
          <span v-if="item.isFocus" class="page-collab-edge-focus-dot" title="编辑中"></span>
          <svg class="page-collab-edge-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 6H9.75M9.75 6L6.5 2.75M9.75 6L6.5 9.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </div>

      <!-- 侧边栏收起时：同商品协作者在插件侧边栏内活动的入口提示 -->
      <Transition name="page-collab-hint">
        <button
          v-if="closedSidebarHintModel"
          type="button"
          class="page-collab-sidebar-hint"
          data-collab-overlay="true"
          :title="closedSidebarHintModel.title"
          :aria-label="closedSidebarHintModel.title"
          :style="{
            '--peer-color': closedSidebarHintModel.primaryColor,
            '--peer-border': closedSidebarHintModel.borderTint,
            '--peer-glow': closedSidebarHintModel.glowTint
          }"
          @click="emit('open-sidebar')"
        >
          <span class="page-collab-hint-dots" aria-hidden="true">
            <span
              v-for="dot in closedSidebarHintModel.dots"
              :key="dot.deviceId"
              class="page-collab-hint-dot"
              :style="{ backgroundColor: dot.color }"
            ></span>
          </span>
          <span class="page-collab-hint-name">{{ closedSidebarHintModel.peerText }}</span>
          <span class="page-collab-edge-sep" aria-hidden="true">·</span>
          <span class="page-collab-hint-target">插件侧边栏</span>
          <span v-if="closedSidebarHintModel.anyEditing" class="page-collab-edge-focus-dot" title="编辑中"></span>
          <svg class="page-collab-hint-arrow" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2.25 6H9.75M9.75 6L6.5 2.75M9.75 6L6.5 9.25" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </Transition>
    </div>
  </Teleport>
</template>

<style scoped>
.page-collab-overlay {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 990;
  overflow: hidden;
  user-select: none;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans SC', 'Hiragino Sans', sans-serif;
  line-height: 1.35;
  -webkit-font-smoothing: antialiased;
}

.page-collab-overlay *,
.page-collab-overlay *::before,
.page-collab-overlay *::after {
  box-sizing: border-box;
}

/* ====== BOOTH 原生页面控件高亮框 ====== */
.page-collab-highlight-box {
  position: fixed;
  border-width: 2px;
  border-style: solid;
  border-color: var(--peer-color, #3b82f6);
  border-radius: 6px;
  pointer-events: none;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72);
  transition:
    left 95ms cubic-bezier(0.2, 0, 0, 1),
    top 95ms cubic-bezier(0.2, 0, 0, 1),
    width 95ms cubic-bezier(0.2, 0, 0, 1),
    height 95ms cubic-bezier(0.2, 0, 0, 1),
    background-color 140ms ease,
    box-shadow 140ms ease,
    opacity 160ms ease;
}

.page-collab-highlight-box.is-active {
  box-shadow:
    0 0 0 2.5px var(--peer-glow, rgba(59, 130, 246, 0.25)),
    0 3px 10px var(--peer-glow, rgba(59, 130, 246, 0.2));
}

.page-collab-highlight-badge {
  position: absolute;
  bottom: calc(100% + 2px);
  right: -2px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 168px;
  padding: 2px 7px;
  border-radius: 999px;
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  letter-spacing: 0;
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.22);
}

.page-collab-highlight-badge.align-left {
  left: -2px;
  right: auto;
}

.page-collab-highlight-badge.align-below {
  top: calc(100% + 2px);
  bottom: auto;
}

.page-collab-badge-name {
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 104px;
}

.page-collab-badge-state {
  opacity: 0.92;
  font-weight: 500;
}

.page-collab-editing-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #ffffff;
  flex-shrink: 0;
  animation: page-collab-editing-pulse 1.2s ease-in-out infinite;
}

@keyframes page-collab-editing-pulse {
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
.page-collab-pointer {
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  pointer-events: none;
  will-change: transform;
  transition: transform 85ms linear, opacity 180ms ease;
}

.page-collab-cursor-svg {
  display: block;
  transform: translate(-1.5px, -1.5px);
  filter: drop-shadow(0 2px 4px rgba(15, 23, 42, 0.25));
}

.page-collab-name-pill {
  position: absolute;
  left: 13px;
  top: 13px;
  max-width: 140px;
  padding: 2px 7px;
  border-radius: 999px;
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: 0;
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.18);
  transition: left 120ms ease, right 120ms ease, top 120ms ease;
}

.page-collab-name-pill.flip-left {
  left: auto;
  right: 6px;
}

.page-collab-name-pill.flip-up {
  top: -21px;
}

/* ====== 点击涟漪 ====== */
.page-collab-click-ripple {
  position: absolute;
  left: 0;
  top: 0;
  width: 24px;
  height: 24px;
  margin-left: -12px;
  margin-top: -12px;
  border-radius: 50%;
  border-width: 2px;
  border-style: solid;
  pointer-events: none;
  animation: page-collab-click-ripple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

@keyframes page-collab-click-ripple {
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

/* ====== 四向越界定位栈 ====== */
.page-collab-edge-dock {
  position: fixed;
  display: flex;
  gap: 8px;
  pointer-events: none;
  z-index: 2;
}

.page-collab-edge-top {
  top: 12px;
  left: 16px;
  flex-wrap: wrap;
  justify-content: center;
  transition: right 260ms ease;
}

.page-collab-edge-bottom {
  bottom: 16px;
  left: 16px;
  flex-wrap: wrap;
  justify-content: center;
  transition: right 260ms ease;
}

.page-collab-edge-left {
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  flex-direction: column;
  align-items: flex-start;
  max-height: calc(100vh - 96px);
}

.page-collab-edge-right {
  top: 50%;
  transform: translateY(-50%);
  flex-direction: column;
  align-items: flex-end;
  max-height: calc(100vh - 96px);
  transition: right 260ms ease, top 200ms ease;
}

.page-collab-edge-right.below-sidebar-hint {
  top: calc(50% + 44px);
  transform: none;
  max-height: calc(50vh - 72px);
}

.page-collab-edge-pill {
  appearance: none;
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: min(280px, calc(100vw - 48px));
  height: 28px;
  padding: 0 10px 0 8px;
  border-radius: 999px;
  border-width: 1.5px;
  border-style: solid;
  border-color: var(--peer-border, rgba(59, 130, 246, 0.45));
  background: rgba(255, 255, 255, 0.93);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #0f172a;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  text-transform: none;
  text-decoration: none;
  white-space: nowrap;
  box-shadow:
    0 4px 12px rgba(15, 23, 42, 0.11),
    0 1px 2px rgba(15, 23, 42, 0.06),
    inset 0 0 0 1px rgba(255, 255, 255, 0.75);
  pointer-events: auto;
  cursor: pointer;
  transition:
    transform 150ms cubic-bezier(0.2, 0, 0, 1),
    box-shadow 150ms ease,
    border-color 150ms ease,
    background-color 150ms ease;
}

.page-collab-edge-pill:hover {
  background: #ffffff;
  border-color: var(--peer-color, #3b82f6);
  transform: translateY(-1.5px);
  box-shadow:
    0 7px 18px rgba(15, 23, 42, 0.15),
    0 0 0 2.5px var(--peer-glow, rgba(59, 130, 246, 0.22));
}

.page-collab-edge-pill:active {
  transform: translateY(0);
}

.page-collab-edge-pill:focus {
  outline: none;
}

.page-collab-edge-pill:focus-visible {
  border-color: var(--peer-color, #3b82f6);
  box-shadow:
    0 4px 14px rgba(15, 23, 42, 0.14),
    0 0 0 3px var(--peer-glow, rgba(59, 130, 246, 0.28));
}

.page-collab-edge-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.92);
}

.page-collab-edge-arrow {
  display: block;
  flex-shrink: 0;
  color: var(--peer-color, #3b82f6);
}

.page-collab-edge-name {
  font-weight: 600;
  color: #0f172a;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100px;
}

.page-collab-edge-sep {
  color: #94a3b8;
  flex-shrink: 0;
}

.page-collab-edge-label {
  color: #475569;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 120px;
}

.page-collab-edge-focus-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--peer-color, #3b82f6);
  flex-shrink: 0;
  animation: page-collab-editing-pulse 1.2s ease-in-out infinite;
}

/* ====== 侧边栏收起时的协作者活动提示胶囊 ====== */
.page-collab-sidebar-hint {
  appearance: none;
  margin: 0;
  position: fixed;
  right: 38px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: min(260px, calc(100vw - 56px));
  height: 32px;
  padding: 0 10px 0 9px;
  border-radius: 999px;
  border-width: 1.5px;
  border-style: solid;
  border-color: var(--peer-border, rgba(59, 130, 246, 0.45));
  background: rgba(255, 255, 255, 0.95);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #0f172a;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0;
  text-transform: none;
  text-decoration: none;
  white-space: nowrap;
  box-shadow:
    0 6px 18px rgba(15, 23, 42, 0.13),
    0 1px 3px rgba(15, 23, 42, 0.08),
    inset 0 0 0 1px rgba(255, 255, 255, 0.8);
  pointer-events: auto;
  cursor: pointer;
  z-index: 3;
  transition:
    transform 160ms cubic-bezier(0.2, 0, 0, 1),
    box-shadow 160ms ease,
    border-color 160ms ease,
    background-color 160ms ease;
}

.page-collab-sidebar-hint:hover {
  background: #ffffff;
  border-color: var(--peer-color, #3b82f6);
  transform: translateY(-50%) translateX(-2px);
  box-shadow:
    0 8px 22px rgba(15, 23, 42, 0.16),
    0 0 0 2.5px var(--peer-glow, rgba(59, 130, 246, 0.22));
}

.page-collab-sidebar-hint:active {
  transform: translateY(-50%) translateX(0);
}

.page-collab-sidebar-hint:focus {
  outline: none;
}

.page-collab-sidebar-hint:focus-visible {
  border-color: var(--peer-color, #3b82f6);
  box-shadow:
    0 6px 18px rgba(15, 23, 42, 0.15),
    0 0 0 3px var(--peer-glow, rgba(59, 130, 246, 0.28));
}

.page-collab-hint-dots {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.page-collab-hint-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1.5px solid #ffffff;
  box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.12);
}

.page-collab-hint-dot + .page-collab-hint-dot {
  margin-left: -4px;
}

.page-collab-hint-name {
  font-weight: 600;
  color: #0f172a;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 112px;
}

.page-collab-hint-target {
  color: #475569;
  font-weight: 500;
  flex-shrink: 0;
}

.page-collab-hint-arrow {
  display: block;
  flex-shrink: 0;
  color: var(--peer-color, #3b82f6);
  transition: transform 160ms ease;
}

.page-collab-sidebar-hint:hover .page-collab-hint-arrow {
  transform: translateX(1.5px);
}

.page-collab-hint-enter-active,
.page-collab-hint-leave-active {
  transition: opacity 200ms ease, transform 200ms ease;
}

.page-collab-hint-enter-from,
.page-collab-hint-leave-to {
  opacity: 0;
  transform: translateY(-50%) translateX(8px);
}

@media (max-width: 768px) {
  .page-collab-sidebar-hint {
    right: 48px;
  }
}
</style>
