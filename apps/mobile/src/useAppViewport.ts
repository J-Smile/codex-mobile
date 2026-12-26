import { onMounted, onScopeDispose, ref } from 'vue';

export function useAppViewport(options: {
  composerFocused: () => boolean;
  hasFixedShell: () => boolean;
  onResize: (widthChanged: boolean) => void;
}) {
  const keyboardOpen = ref(false);
  const shortKeyboardViewport = ref(false);
  const viewport = window.visualViewport;
  const root = document.documentElement;
  const touch = matchMedia('(any-pointer: coarse)');
  let width = 0, height = 0;
  let restingWidth = 0, restingHeight = 0;
  let landscape: boolean | undefined;
  let previousViewport: { width: number; restingWidth: number; restingHeight: number } | undefined;
  let frame = 0, settleTimer = 0;
  let closingKeyboard = false;
  let appliedHeight: number | undefined;
  let appliedTop: number | undefined;

  function clearGeometry() {
    if (appliedHeight === undefined) return;
    root.style.removeProperty('--app-height');
    root.style.removeProperty('--viewport-top');
    root.style.removeProperty('--safe-bottom-visible');
    appliedHeight = undefined;
    appliedTop = undefined;
  }

  function applyGeometry(height: number, top: number) {
    const entering = appliedHeight === undefined;
    if (entering || appliedHeight !== height) {
      root.style.setProperty('--app-height', `${height}px`);
    }
    if (entering || appliedTop !== top) {
      root.style.setProperty('--viewport-top', `${top}px`);
    }
    if (entering) {
      root.style.setProperty('--safe-bottom-visible', '0px');
    }
    appliedHeight = height;
    appliedTop = top;
  }

  function measure() {
    frame = 0;
    const nextWidth = viewport?.width || window.innerWidth;
    const layoutHeight = Math.max(window.innerHeight, root.clientHeight);
    const visibleHeight = viewport?.height || window.innerHeight;
    const widthChanged = nextWidth !== width;
    const focused = document.activeElement as HTMLElement | null;
    const editing = focused?.isContentEditable || focused?.matches('input, textarea, select');
    if (widthChanged) {
      const nextLandscape = window.screen?.orientation?.type?.startsWith('landscape');
      if (nextLandscape !== landscape) {
        // 同方向改宽不覆盖另一方向的记录。转回时匹配完整布局宽度或离开时的宽度。
        const previous = previousViewport;
        previousViewport = { width, restingWidth, restingHeight };
        if (previous && (nextWidth === previous.restingWidth || nextWidth === previous.width)) {
          restingWidth = previous.restingWidth;
          restingHeight = previous.restingHeight;
        } else {
          restingWidth = nextWidth;
          restingHeight = width;
        }
        landscape = nextLandscape;
      }
      if (!keyboardOpen.value) restingHeight = layoutHeight;
    }
    // 只有触屏需要用历史高度识别 resizes-content，普通桌面缩窗随当前布局变化。
    const baseline = touch.matches ? Math.max(layoutHeight, restingHeight) : layoutHeight;
    // 触屏键盘在横屏会分两次各缩短约 96px，等到超过 100px 会漏掉第一段。
    const open = !!(editing || closingKeyboard) && baseline - visibleHeight >= 96;
    if (open) {
      restingHeight = baseline;
      const top = Math.min(Math.max(0, viewport?.offsetTop || 0), Math.max(0, layoutHeight - visibleHeight));
      applyGeometry(visibleHeight, top);
    } else {
      restingWidth = nextWidth;
      restingHeight = layoutHeight;
      closingKeyboard = false;
      clearGeometry();
      // 只归位固定外壳所在的文档，正文和输入框各自保留滚动位置。
      if (window.scrollY && options.hasFixedShell()) window.scrollTo({ top: 0, behavior: 'instant' });
    }
    keyboardOpen.value = open;
    shortKeyboardViewport.value = open && visibleHeight < 320 && (options.composerFocused() || shortKeyboardViewport.value);
    const nextHeight = open ? visibleHeight : layoutHeight;
    if (widthChanged || nextHeight !== height) {
      width = nextWidth;
      height = nextHeight;
      options.onResize(widthChanged);
    }
  }

  function schedule() {
    if (!document.hidden && !frame) frame = window.requestAnimationFrame(measure);
  }

  function recover(event: Event) {
    window.clearTimeout(settleTimer);
    window.cancelAnimationFrame(frame);
    frame = 0;
    if (document.hidden) return;
    closingKeyboard = event.type === 'focusout' && keyboardOpen.value;
    schedule();
    // 回前台或失焦时，WebKit 可能要到转场结束才给出最终尺寸，且没有后续 resize。
    settleTimer = window.setTimeout(() => { closingKeyboard = false; schedule(); }, 350);
  }

  onMounted(() => {
    window.addEventListener('resize', schedule);
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    window.addEventListener('orientationchange', recover);
    window.addEventListener('pageshow', recover);
    document.addEventListener('visibilitychange', recover);
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', recover);
    schedule();
  });
  onScopeDispose(() => {
    window.removeEventListener('resize', schedule);
    viewport?.removeEventListener('resize', schedule);
    viewport?.removeEventListener('scroll', schedule);
    window.removeEventListener('orientationchange', recover);
    window.removeEventListener('pageshow', recover);
    document.removeEventListener('visibilitychange', recover);
    document.removeEventListener('focusin', schedule);
    document.removeEventListener('focusout', recover);
    window.clearTimeout(settleTimer);
    window.cancelAnimationFrame(frame);
    clearGeometry();
  });
  return { keyboardOpen, shortKeyboardViewport };
}
