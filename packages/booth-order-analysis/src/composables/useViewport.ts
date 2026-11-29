import { onMounted, onUnmounted, ref } from 'vue';

/**
 * 统一响应式断点（与 App.vue 中的 CSS 断点保持一致）：
 * - desktop: >= 1100px
 * - tablet:  769px - 1099px
 * - phone:   <= 768px
 * - small:   <= 480px
 */
export const BREAKPOINTS = {
  tabletMax: 1099,
  phoneMax: 768,
  smallPhoneMax: 480
} as const;

export function useViewport() {
  const isTablet = ref(false);
  const isPhone = ref(false);
  const isSmallPhone = ref(false);
  const isCoarsePointer = ref(false);

  const cleanups: Array<() => void> = [];

  const bindQuery = (query: string, target: typeof isPhone) => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(query);
    target.value = mql.matches;

    const handler = (event: MediaQueryListEvent) => {
      target.value = event.matches;
    };

    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler);
      cleanups.push(() => mql.removeEventListener('change', handler));
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handler);
      cleanups.push(() => mql.removeListener(handler));
    }
  };

  // 初始化时立即同步一次，避免首帧闪烁
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    isTablet.value = window.matchMedia(`(max-width: ${BREAKPOINTS.tabletMax}px)`).matches;
    isPhone.value = window.matchMedia(`(max-width: ${BREAKPOINTS.phoneMax}px)`).matches;
    isSmallPhone.value = window.matchMedia(`(max-width: ${BREAKPOINTS.smallPhoneMax}px)`).matches;
    isCoarsePointer.value = window.matchMedia('(hover: none), (pointer: coarse)').matches;
  }

  onMounted(() => {
    bindQuery(`(max-width: ${BREAKPOINTS.tabletMax}px)`, isTablet);
    bindQuery(`(max-width: ${BREAKPOINTS.phoneMax}px)`, isPhone);
    bindQuery(`(max-width: ${BREAKPOINTS.smallPhoneMax}px)`, isSmallPhone);
    bindQuery('(hover: none), (pointer: coarse)', isCoarsePointer);
  });

  onUnmounted(() => {
    cleanups.forEach(fn => fn());
    cleanups.length = 0;
  });

  return {
    isTablet,
    isPhone,
    isSmallPhone,
    isCoarsePointer
  };
}
