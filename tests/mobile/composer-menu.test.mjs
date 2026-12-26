import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer, nextTick } from 'vue';
import { useComposerMenu } from '../../apps/mobile/src/features/composer/useComposerMenu.ts';

test('原生关闭后跳过待执行的视口测量，重开和 Escape 只跟随当前入口', async t => {
  class Scroller extends EventTarget {
    contains(button) { return button === this.child; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 390, bottom: 844 }; }
  }
  const scroller = new Scroller();
  scroller.visualViewport = new EventTarget();
  let pendingFrame, frameRequests = 0;
  const globals = {
    window: scroller, Element: Scroller, innerWidth: 390,
    requestAnimationFrame(callback) { pendingFrame = callback; return ++frameRequests; },
    cancelAnimationFrame(id) { if (id === frameRequests) pendingFrame = undefined; },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }

  let controls;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
  const app = renderer.createApp({ setup() {
    controls = useComposerMenu();
    return () => null;
  } });
  app.mount({});
  let visible = false;
  const events = [];
  const writes = [];
  const style = new Proxy({}, {
    set(target, key, value) {
      writes.push(key);
      return Reflect.set(target, key, value);
    },
  });
  controls.menu.value = {
    style, matches: () => visible,
    getBoundingClientRect: () => ({ width: 208, height: 142 }),
    showPopover() { visible = true; events.push('open'); },
    hidePopover() { visible = false; events.push('close'); },
    querySelector: () => ({ focus() { events.push('focus'); } }),
  };
  let top = 500, measurements = 0;
  const button = {
    isConnected: true,
    getBoundingClientRect() {
      measurements++;
      return { top, bottom: top + 44, left: 320, right: 364 };
    },
  };
  const other = {
    ...button,
    getBoundingClientRect: () => ({ top: 400, bottom: 444, left: 708, right: 752 }),
    focus(options) { events.push(['focus-other', options]); },
  };
  try {
    controls.showMenu(button);
    await nextTick();
    scroller.child = button;
    assert.equal(style.right, '26px');
    assert.match(style.top, /354px\)$/);
    writes.length = 0;
    scroller.dispatchEvent(new Event('scroll'));
    assert.deepEqual(writes, [], '入口位置不变时不重复写入样式');
    top -= 20;
    scroller.dispatchEvent(new Event('scroll'));
    assert.deepEqual(writes, ['top'], '纵向滚动只更新垂直位置');
    assert.match(style.top, /334px\)$/);
    scroller.dispatchEvent(new Event('resize'));
    scroller.visualViewport.dispatchEvent(new Event('resize'));
    scroller.visualViewport.dispatchEvent(new Event('scroll'));
    assert.equal(frameRequests, 1, '同帧视口变化只预约一次测量');
    controls.closeMenu();
    const beforeClosedScroll = measurements;
    scroller.dispatchEvent(new Event('scroll'));
    pendingFrame();
    pendingFrame = undefined;
    assert.equal(measurements, beforeClosedScroll, '关闭通知到达前不再测量已隐藏菜单的入口');
    controls.showMenu(button);
    await nextTick();
    assert.deepEqual(events, ['open', 'focus', 'close', 'open', 'focus']);
    scroller.visualViewport.dispatchEvent(new Event('resize'));
    assert.equal(frameRequests, 2);
    controls.showMenu(other);
    await nextTick();
    assert.equal(pendingFrame, undefined, '切换入口取消上一入口的待执行测量');
    assert.equal(style.right, '8px', '换入口后重新计算右侧边距');
    scroller.dispatchEvent(new Event('scroll'));
    assert.equal(visible, true);
    controls.closeMenuOnEscape();
    assert.deepEqual(events.slice(-2), [['focus-other', { preventScroll: true }], 'close']);
    controls.showMenu(other);
    scroller.child = other;
    scroller.dispatchEvent(new Event('scroll'));
    assert.equal(visible, false);
    assert.deepEqual(events.slice(-2), ['focus', 'close'], '滑出区域自动关闭时不主动回焦');
  } finally {
    app.unmount();
  }
});
