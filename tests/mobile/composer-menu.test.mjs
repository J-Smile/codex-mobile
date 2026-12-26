import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer, nextTick } from 'vue';
import { useComposerMenu } from '../../apps/mobile/src/features/composer/useComposerMenu.ts';

test('菜单关闭通知到达前可以原位重开，切换入口后只跟随当前按钮', async t => {
  class Scroller extends EventTarget {
    contains(button) { return button === this.child; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 390, bottom: 844 }; }
  }
  const scroller = new Scroller();
  const globals = { window: scroller, Element: Scroller, innerWidth: 390, cancelAnimationFrame() {} };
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
  controls.menu.value = {
    style: {}, matches: () => visible,
    getBoundingClientRect: () => ({ width: 208, height: 142 }),
    showPopover() { visible = true; events.push('open'); },
    hidePopover() { visible = false; events.push('close'); },
    querySelector: () => ({ focus() { events.push('focus'); } }),
  };
  const button = { isConnected: true, getBoundingClientRect: () => ({ top: 500, bottom: 544, left: 320, right: 364 }) };
  const other = { ...button, getBoundingClientRect: () => ({ top: 400, bottom: 444, left: 708, right: 752 }) };
  try {
    controls.showMenu(button);
    await nextTick();
    controls.closeMenu();
    controls.showMenu(button);
    await nextTick();
    assert.deepEqual(events, ['open', 'focus', 'close', 'open', 'focus']);
    controls.showMenu(other);
    await nextTick();
    scroller.child = button;
    scroller.dispatchEvent(new Event('scroll'));
    assert.equal(visible, true);
    scroller.child = other;
    scroller.dispatchEvent(new Event('scroll'));
    assert.equal(visible, false);
  } finally {
    app.unmount();
  }
});
