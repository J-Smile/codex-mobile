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
  let beforeWidthChange: { width: number; height: number } | undefined;
  let frame = 0, settleTimer = 0;
  let keyboardTransition: 'closing' | 'resuming' | undefined;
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
    // 转屏时方向与尺寸可能分帧更新。只改宽后若方向先到，仍等新高度或下一次改宽。
    const fromWidth = !widthChanged && beforeWidthChange && visibleHeight !== beforeWidthChange.height
      ? beforeWidthChange.width : width;
    let returningHeight = 0;
    if (fromWidth !== nextWidth) {
      beforeWidthChange = undefined;
      const nextLandscape = window.screen?.orientation?.type?.startsWith('landscape');
      const previous = previousViewport && (nextWidth === previousViewport.restingWidth || nextWidth === previousViewport.width)
        ? previousViewport : undefined;
      if (nextLandscape !== landscape) {
        previousViewport = { width: fromWidth, restingWidth, restingHeight };
        restingWidth = previous?.restingWidth ?? nextWidth;
        restingHeight = previous?.restingHeight ?? fromWidth;
        landscape = nextLandscape;
      } else if (widthChanged && keyboardOpen.value) {
        beforeWidthChange = { width, height };
        returningHeight = previous?.restingHeight ?? 0;
      }
      if (!keyboardOpen.value) restingHeight = layoutHeight;
    }
    // 只有触屏需要用历史高度识别 resizes-content，普通桌面缩窗随当前布局变化。
    const baseline = touch.matches ? Math.max(layoutHeight, restingHeight) : layoutHeight;
    // 触屏键盘在横屏会分两次各缩短约 96px，等到超过 100px 会漏掉第一段。
    const keyboardThreshold = visibleHeight + 96;
    const shortened = baseline >= keyboardThreshold;
    let open = shortened && (!!editing || keyboardTransition === 'closing');
    if (open) {
      restingHeight = baseline;
    } else if (touch.matches && editing && returningHeight >= keyboardThreshold) {
      // 宽度先回到另一方向时，下一帧确认方向。若只是缩窗，按当前布局退出键盘状态。
      open = true;
      schedule();
    }
    if (open) {
      const top = Math.min(Math.max(0, viewport?.offsetTop || 0), Math.max(0, layoutHeight - visibleHeight));
      applyGeometry(visibleHeight, top);
    } else {
      restingWidth = nextWidth;
      // 回前台时焦点可能晚于首帧。先撤下键盘样式，等高度恢复或稳定帧再更新基准。
      if (keyboardTransition !== 'resuming' || !shortened) {
        restingHeight = layoutHeight;
        keyboardTransition = undefined;
      }
      beforeWidthChange = undefined;
      clearGeometry();
      // 只归位固定外壳所在的文档，正文和输入框各自保留滚动位置。
      if (window.scrollY && options.hasFixedShell()) window.scrollTo({ top: 0, behavior: 'instant' });
    }
    keyboardOpen.value = open;
    shortKeyboardViewport.value = open && visibleHeight < 320 && (shortKeyboardViewport.value || options.composerFocused());
    const nextHeight = open ? visibleHeight : layoutHeight;
    if (widthChanged || nextHeight !== height) {
      width = nextWidth;
      height = nextHeight;
      options.onResize(widthChanged);
    }
  }

  function schedule() {
    if (!frame && !document.hidden) frame = window.requestAnimationFrame(measure);
  }

  function recover(event: Event) {
    window.clearTimeout(settleTimer);
    const hidden = document.hidden;
    // 普通键鼠窗口复用已排队的测量帧。已有软键盘或收放过渡时仍需等最终高度。
    if (!hidden && !touch.matches && !keyboardOpen.value && !keyboardTransition) {
      schedule();
      return;
    }
    // 待执行帧会读取最新焦点和视口尺寸。隐藏时必须取消，旋转时要让方向变化重新排帧。
    if (frame && (hidden || event.type === 'orientationchange')) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
    if (hidden) return;
    // 旋转可能发生在失焦后的收键盘动画中，保留过渡状态直到高度恢复或稳定帧。
    if (keyboardOpen.value && event.type !== 'orientationchange') {
      keyboardTransition = event.type === 'focusout' ? 'closing' : 'resuming';
    }
    schedule();
    // 回前台或失焦时，WebKit 可能要到转场结束才给出最终尺寸，且没有后续 resize。
    settleTimer = window.setTimeout(() => { keyboardTransition = undefined; schedule(); }, 350);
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
