import { onUpdated, ref, shallowRef, watch, type Ref } from 'vue';

export function useComposerMenu(viewport?: Ref<HTMLElement | undefined>) {
  const menu = ref<HTMLElement>();
  const anchor = shallowRef<HTMLButtonElement>();
  function closeMenu() { menu.value?.hidePopover(); }
  function closeMenuOnEscape() {
    // 触屏打开时入口可能没有获得焦点，避免原生关闭把焦点还给先前的输入框。
    anchor.value?.focus({ preventScroll: true });
    closeMenu();
  }

  function position(container: Element | undefined = viewport?.value) {
    const button = anchor.value;
    const panel = menu.value;
    // 原生关闭到 toggle 清理入口之间，滚动和视口回调仍可能到达。
    if (!button || !panel?.matches(':popover-open')) return;
    if (!button.isConnected || button.disabled) return closeMenu();
    const rect = button.getBoundingClientRect();
    if (container) {
      const bounds = container.getBoundingClientRect();
      const top = bounds.top + container.clientTop;
      if (rect.bottom <= top || rect.top >= top + container.clientHeight
        || rect.right <= bounds.left || rect.left >= bounds.right) return closeMenu();
    }
    const { width, height } = panel.getBoundingClientRect();
    const right = Math.max(8, Math.min(innerWidth - width - 8, innerWidth - rect.right)) + 'px';
    const top = `max(calc(var(--viewport-top, 0px) + var(--safe-top-visible) + 8px), ${rect.top - height - 4}px)`;
    if (panel.style.right !== right) panel.style.right = right;
    if (panel.style.top !== top) panel.style.top = top;
    return true;
  }
  // 队列重排也能把入口移出可见区，此时不一定触发滚动。
  onUpdated(position);

  function showMenu(button: HTMLButtonElement) {
    const panel = menu.value;
    if (!panel || !button.isConnected || button.disabled) return;
    anchor.value = button;
    // 原生 toggle 异步到达，同一入口连续打开时仍需执行显示和聚焦。
    if (!panel.matches(':popover-open')) panel.showPopover();
    if (position()) panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }

  watch(anchor, (button, _, cleanup) => {
    if (!button) return;
    const scroll = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(button)) position(event.target);
    };
    // 键盘收起时等页面更新可视高度，再对齐实际入口。
    const width = innerWidth;
    let frame = 0;
    const resize = () => {
      if (innerWidth !== width) return closeMenu();
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; position(); });
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener('resize', resize, { signal });
    window.addEventListener('scroll', scroll, { capture: true, signal });
    window.visualViewport?.addEventListener('resize', resize, { signal });
    window.visualViewport?.addEventListener('scroll', resize, { signal });
    cleanup(() => {
      cancelAnimationFrame(frame);
      controller.abort();
    });
  }, { flush: 'post' });
  return { menu, anchor, showMenu, closeMenu, closeMenuOnEscape };
}
