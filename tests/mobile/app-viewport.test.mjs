import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { ref } from 'vue';

const source = readFileSync(new URL('../../apps/mobile/src/useAppViewport.ts', import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/, '').replace('export function', 'function');
const mount = new Function('window', 'document', 'matchMedia', 'ref', 'onMounted', 'onScopeDispose',
  stripTypeScriptTypes(source) + '\nreturn useAppViewport;');

function fixture(t, touch = true) {
  const styles = new Map(), styleWrites = [], styleRemovals = [], resizes = [];
  const shell = ref({}), documentScrolls = [];
  const viewport = Object.assign(new EventTarget(), { offsetTop: 0 });
  const screen = { orientation: { type: 'portrait-primary' } };
  const document = Object.assign(new EventTarget(), {
    activeElement: null,
    documentElement: { style: {
      setProperty: (key, value) => { styles.set(key, value); styleWrites.push([key, value]); },
      removeProperty: key => { styles.delete(key); styleRemovals.push(key); },
    } },
  });
  let frame;
  let rafRequests = 0;
  let nextTimer = 1;
  const pendingTimers = new Map(), canceledTimers = [];
  let dispose = () => {};
  const window = Object.assign(new EventTarget(), {
    visualViewport: viewport, screen, scrollY: 0,
    scrollTo(options) { documentScrolls.push(options); this.scrollY = options.top; },
    clearTimeout(timer) {
      if (pendingTimers.delete(timer)) canceledTimers.push(timer);
    },
    setTimeout(callback, delay) {
      const timer = nextTimer++;
      pendingTimers.set(timer, { callback, delay });
      return timer;
    },
    requestAnimationFrame(callback) { frame = callback; return ++rafRequests; },
    cancelAnimationFrame() { frame = undefined; },
  });
  const useViewport = mount(window, document, () => ({ matches: touch }), ref, callback => callback(), cleanup => {
    dispose = cleanup;
    t.after(cleanup);
  });
  const state = useViewport({
    composerFocused: () => !!document.activeElement?.isContentEditable,
    hasFixedShell: () => !!shell.value,
    onResize: changed => resizes.push(changed),
  });
  function resize(width, height, orientation = screen.orientation.type, visible = height, flushNow = true) {
    screen.orientation.type = orientation;
    window.innerWidth = viewport.width = width;
    window.innerHeight = document.documentElement.clientHeight = height;
    viewport.height = visible;
    window.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('resize'));
    if (flushNow) flush();
  }
  function flush() {
    const measure = frame;
    frame = undefined;
    measure();
  }
  function setViewportOffset(offsetTop) {
    viewport.offsetTop = offsetTop;
    viewport.dispatchEvent(new Event('scroll'));
    flush();
  }
  function fireTimer(expectedDelay) {
    const entry = pendingTimers.entries().next().value;
    if (!entry) throw new Error('没有待执行的计时器');
    const [timer, { callback, delay }] = entry;
    assert.equal(delay, expectedDelay);
    pendingTimers.delete(timer);
    callback();
  }
  return {
    ...state,
    window,
    document,
    shell,
    documentScrolls,
    viewport,
    setHidden(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    resize,
    setViewportOffset,
    flush,
    fireTimer,
    dispose,
    hasPendingFrame: () => frame !== undefined,
    pendingTimerCount: () => pendingTimers.size,
    rafRequests: () => rafRequests,
    canceledTimers,
    styles,
    styleWrites,
    styleRemovals,
    resizes,
  };
}

test('带键盘旋转保留短屏布局，转回时按上次实际高度恢复安全区', t => {
  const app = fixture(t);
  app.resize(390, 710);
  app.document.activeElement = { isContentEditable: true };
  app.resize(390, 420);
  app.resize(844, 198, 'landscape-primary');
  assert.equal(app.shortKeyboardViewport.value, true);
  assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  app.resize(844, 204);
  assert.equal(app.styles.get('--app-height'), '204px');
  app.resize(390, 420, 'portrait-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.shortKeyboardViewport.value, false);
  app.resize(390, 710);
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, true, false, true, false], '只有变宽或变窄才重新对齐横向页面');
});

test('问题输入框旋转后键盘仍在，恢复完整横屏高度时退出键盘布局', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { matches: selector => selector.includes('textarea') };
  app.resize(390, 844, 'portrait-primary', 420);
  app.resize(844, 198, 'landscape-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.shortKeyboardViewport.value, false);
  app.resize(844, 390);
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
});

test('同方向宽度变化保留键盘基线，随后旋转仍按旋转路径测量', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { isContentEditable: true };
  app.resize(390, 420);
  app.resize(430, 420, 'portrait-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styles.get('--app-height'), '420px');
  assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  app.resize(844, 198, 'landscape-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.shortKeyboardViewport.value, true);
  assert.equal(app.styles.get('--app-height'), '198px');
});

test('带键盘转横屏时宽度和方向分帧到达，持焦收起键盘后只恢复一次安全区', t => {
  for (const { widthFirst, adjustHeight } of [
    { widthFirst: true },
    { widthFirst: false },
    { widthFirst: false, adjustHeight: true },
  ]) {
    const app = fixture(t);
    const composer = { isContentEditable: true };
    app.resize(390, 844);
    app.document.activeElement = composer;
    app.resize(390, 420);
    app.resize(430, 420);
    if (adjustHeight) app.resize(430, 400);
    const callbacks = app.resizes.length;

    if (widthFirst) app.resize(844, 198);
    const writes = app.styleWrites.length;
    app.window.screen.orientation.type = 'landscape-primary';
    app.window.dispatchEvent(new Event('orientationchange'));
    app.flush();
    assert.equal(app.keyboardOpen.value, true);
    assert.equal(app.styleWrites.length, writes, '只有方向更新时不重写布局');
    if (!widthFirst) app.resize(844, 198);
    assert.equal(app.shortKeyboardViewport.value, true);
    assert.equal(app.styles.get('--app-height'), '198px');
    assert.deepEqual(app.styleRemovals, []);

    app.resize(844, 334);
    assert.equal(app.keyboardOpen.value, true, '按转走前的 430px 计算，键盘仍占 96px');
    app.resize(844, 430);
    assert.equal(app.keyboardOpen.value, false, '横屏恢复后不能继续使用竖屏高度');
    app.fireTimer(350);
    app.flush();
    assert.equal(app.document.activeElement, composer);
    assert.equal(app.styles.size, 0);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
    assert.deepEqual(app.resizes.slice(callbacks), [true, false, false], '只有宽度变化才重新对齐聊天');
  }
});

test('横屏持焦先回到竖屏宽度，下一帧区分转回竖屏和同方向收键盘', t => {
  for (const rotateBack of [true, false]) {
    const app = fixture(t);
    const composer = { isContentEditable: true };
    app.resize(390, 844);
    app.document.activeElement = composer;
    app.resize(390, 420);
    app.resize(844, 198, 'landscape-primary');
    app.resize(390, 420);
    assert.equal(app.keyboardOpen.value, true, '方向未确认前不能按 390px 横屏高度收起键盘');
    assert.equal(app.shortKeyboardViewport.value, false);
    assert.equal(app.styles.get('--app-height'), '420px');
    assert.deepEqual(app.styleRemovals, []);
    const writes = app.styleWrites.length;

    if (rotateBack) {
      app.window.screen.orientation.type = 'portrait-primary';
      app.window.dispatchEvent(new Event('orientationchange'));
    }
    app.flush();
    assert.equal(app.hasPendingFrame(), false, '同宽确认只测量一帧');
    assert.equal(app.keyboardOpen.value, rotateBack);
    assert.equal(app.styleWrites.length, writes);
    assert.deepEqual(app.resizes, [true, false, true, true]);
    if (rotateBack) {
      assert.deepEqual(app.styleRemovals, []);
      app.resize(390, 844);
      app.fireTimer(350);
      app.flush();
      assert.deepEqual(app.resizes, [true, false, true, true, false]);
    }
    assert.equal(app.document.activeElement, composer);
    assert.equal(app.keyboardOpen.value, false);
    assert.equal(app.styles.size, 0);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
  }
});

test('转回竖屏的确认帧被切后台打断，持焦恢复沿用原竖屏高度且不重复对齐', t => {
  const app = fixture(t);
  const composer = { isContentEditable: true };
  app.resize(390, 710);
  app.document.activeElement = composer;
  app.resize(390, 420);
  app.resize(844, 198, 'landscape-primary');
  app.resize(390, 420);
  assert.equal(app.hasPendingFrame(), true);
  const writes = app.styleWrites.length;

  app.setHidden(true);
  assert.equal(app.hasPendingFrame(), false);
  // 后台转屏完成，只有回前台的 visibilitychange 通知重新测量。
  app.window.screen.orientation.type = 'portrait-primary';
  app.setHidden(false);
  app.flush();
  assert.equal(app.keyboardOpen.value, true);
  app.fireTimer(350);
  app.flush();
  assert.equal(app.document.activeElement, composer);
  assert.equal(app.styleWrites.length, writes);
  assert.deepEqual(app.styleRemovals, []);
  assert.deepEqual(app.resizes, [true, false, true, true]);

  app.resize(390, 614);
  assert.equal(app.keyboardOpen.value, true, '距原竖屏高度仍差 96px');
  app.resize(390, 710);
  assert.equal(app.keyboardOpen.value, false, '不能误用横屏宽度 844px 作为竖屏高度');
  assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
  assert.deepEqual(app.resizes, [true, false, true, true, false, false]);
});

test('键盘展开时横竖屏都改宽，转回初始宽度或旋转前宽度都能恢复安全区', t => {
  for (const returnWidth of [390, 430]) {
    const app = fixture(t);
    app.resize(390, 710);
    app.document.activeElement = { isContentEditable: true };
    app.resize(390, 420);
    app.resize(430, 420);
    app.resize(844, 198, 'landscape-primary');
    app.resize(820, 198);
    assert.equal(app.shortKeyboardViewport.value, true);
    app.resize(returnWidth, 420, 'portrait-primary');
    assert.equal(app.keyboardOpen.value, true);
    assert.equal(app.shortKeyboardViewport.value, false);
    assert.equal(app.styles.get('--app-height'), '420px');
    assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
    assert.deepEqual(app.styleRemovals, []);

    app.resize(returnWidth, 710);
    app.resize(returnWidth, 710);
    assert.equal(app.keyboardOpen.value, false, `转回 ${returnWidth}px 时应使用完整高度 710px`);
    assert.equal(app.styles.size, 0);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
    assert.deepEqual(app.resizes, [true, false, true, true, true, true, false]);
  }
});

test('320px 竖屏带键盘旋转改宽，先在横屏收起再转回时不重复清理或回焦', t => {
  for (const field of [{ isContentEditable: true }, { matches: selector => selector.includes('textarea') }]) {
    const app = fixture(t);
    app.resize(320, 568);
    field.focus = () => assert.fail('视口恢复不应主动回焦当前输入项');
    app.document.activeElement = field;
    app.viewport.offsetTop = 24;
    app.resize(320, 568, 'portrait-primary', 224);
    assert.equal(app.styles.get('--viewport-top'), '24px');
    const writes = app.styleWrites.length;

    app.resize(568, 320, 'landscape-primary', 224);
    app.resize(540, 224);
    assert.equal(app.keyboardOpen.value, true);
    assert.equal(app.shortKeyboardViewport.value, !!field.isContentEditable);
    assert.equal(app.styles.get('--app-height'), '224px');
    assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
    assert.deepEqual(app.styleWrites.slice(writes), [['--viewport-top', '0px']]);

    app.resize(540, 320);
    assert.equal(app.keyboardOpen.value, false);
    assert.equal(app.shortKeyboardViewport.value, false);
    assert.equal(app.styles.size, 0);
    app.resize(320, 568, 'portrait-primary');
    assert.equal(app.styles.size, 0);
    assert.equal(app.document.activeElement, field);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
    assert.deepEqual(app.resizes, [true, false, true, true, false, true]);
  }
});

test('横屏收键盘后切到另一输入框，转回较矮的竖屏时按新高度识别下一次键盘', t => {
  const app = fixture(t);
  app.resize(390, 710);
  app.document.activeElement = { isContentEditable: true, focus: () => assert.fail('不能抢回普通输入框焦点') };
  app.resize(390, 420);
  app.viewport.offsetTop = 44;
  app.resize(844, 390, 'landscape-primary', 198);
  assert.equal(app.styles.get('--viewport-top'), '44px');
  app.resize(844, 390);
  assert.equal(app.styles.size, 0);

  const answer = { matches: selector => selector.includes('textarea') };
  app.document.dispatchEvent(new Event('focusout'));
  app.document.activeElement = answer;
  app.document.dispatchEvent(new Event('focusin'));
  app.resize(390, 600, 'portrait-primary', 600, false);
  app.window.dispatchEvent(new Event('orientationchange'));
  app.flush();
  assert.equal(app.keyboardOpen.value, false, '完整高度从 710px 变为 600px，不能误判为键盘');
  assert.equal(app.styles.size, 0);

  app.viewport.offsetTop = 0;
  app.resize(390, 504);
  app.fireTimer(350);
  app.flush();
  assert.equal(app.document.activeElement, answer);
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styles.get('--app-height'), '504px');
  assert.equal(app.styles.get('--viewport-top'), '0px');
  assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
  assert.deepEqual(app.resizes, [true, false, true, false, true, false]);
});

test('横屏翻转 180° 并改宽后，键盘收起时仍按横屏高度恢复', t => {
  const app = fixture(t);
  app.resize(844, 390, 'landscape-primary');
  app.document.activeElement = { isContentEditable: true };
  app.resize(844, 198);
  const writes = app.styleWrites.length;
  app.resize(820, 198, 'landscape-secondary');
  assert.equal(app.shortKeyboardViewport.value, true);
  assert.equal(app.styleWrites.length, writes);
  app.resize(820, 390);
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, true, false]);
});

test('连续旋转按新布局限制顶部偏移，越界滚动和最后的稳定帧不重复回调', t => {
  const app = fixture(t);
  app.resize(390, 710);
  app.document.activeElement = { matches: selector => selector.includes('textarea') };
  app.resize(390, 710, 'portrait-primary', 420);
  app.setViewportOffset(240);
  assert.equal(app.styles.get('--viewport-top'), '240px');

  app.resize(844, 390, 'landscape-primary', 198, false);
  app.window.dispatchEvent(new Event('orientationchange'));
  app.flush();
  assert.equal(app.styles.get('--app-height'), '198px');
  assert.equal(app.styles.get('--viewport-top'), '192px');
  const writes = app.styleWrites.length;
  app.setViewportOffset(250);
  assert.equal(app.styleWrites.length, writes);

  app.resize(390, 710, 'portrait-primary', 420, false);
  app.window.dispatchEvent(new Event('orientationchange'));
  app.flush();
  assert.equal(app.styles.get('--viewport-top'), '250px');
  assert.equal(app.pendingTimerCount(), 1);
  app.setViewportOffset(-8);
  assert.equal(app.styles.get('--viewport-top'), '0px');
  app.fireTimer(350);
  app.flush();
  assert.deepEqual(app.styleWrites.slice(writes), [
    ['--app-height', '420px'],
    ['--viewport-top', '250px'],
    ['--viewport-top', '0px'],
  ]);
  assert.deepEqual(app.styleRemovals, []);
  assert.deepEqual(app.resizes, [true, false, true, true]);

  app.resize(390, 710);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, true, true, false]);
});

test('相同几何值的重复调度不重复写视口样式，收放后仍可重新应用', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { isContentEditable: true };
  app.resize(390, 420);
  const openWrites = app.styleWrites.length;

  app.resize(430, 420, 'portrait-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styleWrites.length, openWrites, '同方向宽度变化不重复写入相同几何值');

  // 布局视口必须比可视视口高，否则顶部偏移会被限制为 0。
  app.resize(430, 844, 'portrait-primary', 420);
  app.setViewportOffset(8);
  assert.equal(app.styleWrites.length, openWrites + 1, '只有顶部偏移变化时只写入顶部');
  assert.deepEqual(app.styleWrites.at(-1), ['--viewport-top', '8px']);

  app.resize(430, 844, 'portrait-primary', 410);
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styleWrites.length, openWrites + 2, '只有可视高度变化时只写入高度');
  assert.deepEqual(app.styleWrites.at(-1), ['--app-height', '410px']);

  app.document.dispatchEvent(new Event('focusin'));
  app.flush();
  assert.equal(app.styleWrites.length, openWrites + 2, '重复调度不重复写入相同几何值');

  app.resize(430, 844, 'portrait-primary');
  assert.equal(app.keyboardOpen.value, false);
  assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);

  app.document.dispatchEvent(new Event('focusin'));
  app.flush();
  assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible'], '恢复后的重复调度不重复移除样式');

  app.resize(430, 420, 'portrait-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styleWrites.length, openWrites + 5, '键盘再次打开时重新应用视口几何值');
});

test('focusout 先保留键盘几何，稳定计时器后清理并回调一次高度变化', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { isContentEditable: true };
  app.resize(390, 844, 'portrait-primary', 420);
  app.document.activeElement = null;
  const writes = app.styleWrites.length;

  app.document.dispatchEvent(new Event('focusout'));
  assert.equal(app.pendingTimerCount(), 1);
  app.flush();
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styleWrites.length, writes, '失焦过渡不重复写入相同几何值');

  app.fireTimer(350);
  app.flush();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, false]);
});

test('移焦按钮后旋转或改宽，缺少最终 resize 时在稳定帧归位并更新键盘基线', t => {
  for (const [width, height, orientation] of [
    [844, 390, 'landscape-primary'],
    [430, 710, 'portrait-primary'],
  ]) {
    const app = fixture(t);
    const composer = { isContentEditable: true, scrollTop: 36 };
    const button = { matches: () => false };
    app.resize(390, 844);
    app.document.activeElement = composer;
    app.window.scrollY = 120;
    app.viewport.offsetTop = 120;
    app.resize(390, 844, 'portrait-primary', 420);
    app.document.dispatchEvent(new Event('focusout'));
    app.document.activeElement = button;
    app.document.dispatchEvent(new Event('focusin'));

    app.resize(width, height, orientation, height - 96, false);
    if (orientation === 'landscape-primary') app.window.dispatchEvent(new Event('orientationchange'));
    app.flush();
    assert.equal(app.keyboardOpen.value, true, '移焦后键盘仍占用 96px，不能提前退出键盘布局');
    assert.equal(app.styles.get('--viewport-top'), '96px');
    assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
    assert.deepEqual(app.styleRemovals, []);
    assert.deepEqual(app.documentScrolls, []);
    assert.equal(app.pendingTimerCount(), 1);

    app.viewport.height = height;
    app.viewport.offsetTop = 0;
    app.fireTimer(350);
    app.flush();
    assert.equal(app.keyboardOpen.value, false);
    assert.equal(app.document.activeElement, button);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
    assert.deepEqual(app.documentScrolls, [{ top: 0, behavior: 'instant' }]);
    assert.equal(composer.scrollTop, 36);
    assert.deepEqual(app.resizes, [true, false, true, false], '只在改宽时让聊天重新对齐');

    app.document.dispatchEvent(new Event('focusout'));
    app.document.activeElement = composer;
    app.document.dispatchEvent(new Event('focusin'));
    app.flush();
    assert.equal(app.keyboardOpen.value, false, '完整高度下重新聚焦不能沿用先前的竖屏高度');
    app.resize(width, height - 96);
    assert.equal(app.keyboardOpen.value, true);
    assert.equal(app.styles.get('--viewport-top'), '0px');
    assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  }
});

test('聊天正文接焦后只归位文档，收键盘的稳定帧不重复滚动', t => {
  const app = fixture(t);
  const composer = { isContentEditable: true, scrollTop: 36 };
  const scroller = { matches: () => false, scrollTop: 480 };
  app.resize(390, 844);
  app.document.activeElement = composer;
  app.window.scrollY = 62;
  app.resize(390, 844, 'portrait-primary', 420);

  app.document.dispatchEvent(new Event('focusout'));
  app.document.activeElement = scroller;
  app.document.dispatchEvent(new Event('focusin'));
  app.flush();
  assert.equal(app.window.scrollY, 62, '键盘仍占用视口时保留文档偏移');
  assert.deepEqual(app.documentScrolls, []);

  app.resize(390, 844);
  assert.equal(app.window.scrollY, 0);
  app.fireTimer(350);
  app.flush();
  assert.deepEqual(app.documentScrolls, [{ top: 0, behavior: 'instant' }]);
  assert.deepEqual(app.resizes, [true, false, false], '稳定帧不再触发正文和编辑器的尺寸处理');
  assert.equal(scroller.scrollTop, 480);
  assert.equal(composer.scrollTop, 36);
});

test('连接密钥页没有固定外壳，键盘收起和稳定帧都保留文档位置', t => {
  const app = fixture(t);
  app.shell.value = undefined;
  app.resize(390, 844);
  app.document.activeElement = { matches: selector => selector.includes('input') };
  app.resize(390, 844, 'portrait-primary', 420);
  assert.equal(app.keyboardOpen.value, true);

  app.window.scrollY = 62;
  app.document.activeElement = null;
  app.document.dispatchEvent(new Event('focusout'));
  app.resize(390, 844);
  app.fireTimer(350);
  app.flush();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  assert.equal(app.window.scrollY, 62);
  assert.deepEqual(app.documentScrolls, []);
});

test('加号菜单接焦后随键盘收起恢复视口，Escape 回到入口时不重复清理', t => {
  for (const finalResize of [true, false]) {
    const app = fixture(t);
    app.resize(844, 390, 'landscape-primary');
    app.document.activeElement = { isContentEditable: true };
    app.viewport.offsetTop = 24;
    app.resize(844, 390, 'landscape-primary', 198);

    app.document.dispatchEvent(new Event('focusout'));
    app.document.activeElement = { matches: () => false };
    app.document.dispatchEvent(new Event('focusin'));
    app.flush();
    assert.equal(app.shortKeyboardViewport.value, true);
    assert.equal(app.styles.get('--viewport-top'), '24px');

    app.viewport.height = 294;
    app.viewport.dispatchEvent(new Event('resize'));
    app.setViewportOffset(8);
    assert.equal(app.styles.get('--app-height'), '294px');
    assert.equal(app.styles.get('--viewport-top'), '8px');
    assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
    assert.deepEqual(app.styleRemovals, []);
    const writes = app.styleWrites.length;

    app.viewport.height = 390;
    app.viewport.offsetTop = 0;
    if (finalResize) {
      app.viewport.dispatchEvent(new Event('resize'));
    } else {
      assert.equal(app.hasPendingFrame(), false, '无最终 resize 时应由失焦稳定计时器触发测量');
      app.fireTimer(350);
    }
    app.flush();
    assert.equal(app.keyboardOpen.value, false);
    assert.equal(app.shortKeyboardViewport.value, false);
    assert.equal(app.styles.size, 0);

    // 菜单处理 Escape，视口只接收菜单项失焦和加号按钮回焦事件。
    const trigger = { matches: () => false };
    app.document.dispatchEvent(new Event('focusout'));
    app.document.activeElement = trigger;
    app.document.dispatchEvent(new Event('focusin'));
    app.flush();
    app.fireTimer(350);
    app.flush();
    assert.equal(app.document.activeElement, trigger);
    assert.equal(app.pendingTimerCount(), 0);
    assert.equal(app.styleWrites.length, writes);
    assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
    assert.deepEqual(app.resizes, [true, false, false, false]);
  }
});

function switchQuestion(t) {
  const app = fixture(t);
  app.resize(844, 390, 'landscape-primary');
  app.document.activeElement = { matches: selector => selector.includes('textarea') };
  app.resize(844, 390, 'landscape-primary', 198);
  app.setViewportOffset(12);
  // 切题先将焦点移到新题正文，键盘尚未收起。
  app.document.dispatchEvent(new Event('focusout'));
  app.document.activeElement = { matches: () => false };
  app.document.dispatchEvent(new Event('focusin'));
  assert.equal(app.pendingTimerCount(), 1, '题目正文获得焦点时仍处于收键盘过渡期');
  return app;
}

test('切题后 350ms 内聚焦另一输入框，可视高度不变时保留键盘布局', t => {
  const app = switchQuestion(t);
  const writes = app.styleWrites.length;
  app.flush();
  assert.equal(app.keyboardOpen.value, true);

  app.document.dispatchEvent(new Event('focusout'));
  app.document.activeElement = { matches: selector => selector.includes('input') };
  app.document.dispatchEvent(new Event('focusin'));
  app.flush();
  assert.equal(app.canceledTimers.length, 1, '原失焦计时器已取消');
  assert.equal(app.pendingTimerCount(), 1);
  app.fireTimer(350);
  app.flush();
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.shortKeyboardViewport.value, false);
  assert.equal(app.styles.get('--viewport-top'), '12px');
  assert.equal(app.styleWrites.length, writes);
  assert.deepEqual(app.styleRemovals, []);
  assert.deepEqual(app.resizes, [true, false]);
});

test('切题失焦后立即转后台，回到题目正文时即使可视高度未恢复也只清理一次', t => {
  const app = switchQuestion(t);
  const writes = app.styleWrites.length;
  app.setHidden(true);
  app.viewport.dispatchEvent(new Event('resize'));
  assert.equal(app.hasPendingFrame(), false);
  assert.equal(app.pendingTimerCount(), 0);
  assert.equal(app.styles.get('--viewport-top'), '12px');
  assert.deepEqual(app.styleRemovals, []);

  app.setHidden(false);
  app.flush();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  app.fireTimer(350);
  app.flush();
  assert.equal(app.styleWrites.length, writes);
  assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
  assert.deepEqual(app.resizes, [true, false, false]);
});

test('带输入焦点回前台时沿用相同几何，键盘随后无 resize 收起也能恢复安全区', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { matches: selector => selector.includes('textarea') };
  app.resize(390, 844, 'portrait-primary', 420);
  const writes = app.styleWrites.length;
  app.setHidden(true);
  app.setHidden(false);
  app.flush();
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  assert.equal(app.styleWrites.length, writes);
  assert.deepEqual(app.styleRemovals, []);

  app.viewport.height = 844;
  app.fireTimer(350);
  app.flush();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, false]);
});

test('后台转横屏后 pageshow 与 visibilitychange 先后到达，按当前焦点恢复且只对齐一次', t => {
  for (const pageShowFirst of [true, false]) {
    for (const keepFocus of [true, false]) {
      const app = fixture(t);
      app.resize(390, 844);
      app.document.activeElement = { isContentEditable: true };
      app.viewport.offsetTop = 240;
      app.resize(390, 844, 'portrait-primary', 420);
      app.window.scrollY = 62;

      app.setHidden(true);
      app.resize(844, 390, 'landscape-primary', 198, false);
      app.window.dispatchEvent(new Event('orientationchange'));
      if (!keepFocus) {
        app.document.activeElement = null;
        app.document.dispatchEvent(new Event('focusout'));
      }
      if (pageShowFirst) app.window.dispatchEvent(new Event('pageshow'));
      assert.equal(app.hasPendingFrame(), false, '页面仍隐藏时不测量横屏尺寸');
      assert.equal(app.pendingTimerCount(), 0);
      app.setHidden(false);
      if (!pageShowFirst) app.window.dispatchEvent(new Event('pageshow'));
      app.flush();
      assert.equal(app.canceledTimers.length, pageShowFirst ? 0 : 1, '仅可见时迟到的 pageshow 重排稳定帧');
      assert.equal(app.pendingTimerCount(), 1);
      assert.equal(app.keyboardOpen.value, keepFocus);
      assert.equal(app.window.scrollY, keepFocus ? 62 : 0);
      assert.equal(app.styles.get('--viewport-top'), keepFocus ? '192px' : undefined);
      assert.deepEqual(app.resizes, [true, false, true]);

      // 返回后只更新浏览器几何值，不再派发 resize 或 scroll。
      app.viewport.offsetTop = 0;
      if (!keepFocus) app.viewport.height = 390;
      app.fireTimer(350);
      app.flush();
      assert.deepEqual(app.resizes, [true, false, true], '稳定帧不重复通知聊天重新对齐');
      if (keepFocus) {
        assert.equal(app.styles.get('--app-height'), '198px');
        assert.equal(app.styles.get('--viewport-top'), '0px');
        assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
        assert.deepEqual(app.styleRemovals, []);
        assert.deepEqual(app.documentScrolls, []);
      } else {
        assert.equal(app.styles.size, 0);
        assert.deepEqual(app.styleRemovals, ['--app-height', '--viewport-top', '--safe-bottom-visible']);
        assert.deepEqual(app.documentScrolls, [{ top: 0, behavior: 'instant' }]);
      }
    }
  }
});

test('窗口与 visualViewport 同帧只回调一次，随后仅窗口缩高时重新限制顶部偏移', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { isContentEditable: true };
  const requests = app.rafRequests();

  app.viewport.offsetTop = 24;
  app.resize(390, 710, 'portrait-primary', 420, false);
  assert.equal(app.hasPendingFrame(), true);
  assert.equal(app.rafRequests(), requests + 1);
  app.flush();
  assert.equal(app.styles.get('--viewport-top'), '24px');
  assert.deepEqual(app.resizes, [true, false]);

  // 可视高度未变，布局高度追上后不再有向下偏移的空间。
  const writes = app.styleWrites.length;
  app.window.innerHeight = app.document.documentElement.clientHeight = 420;
  app.window.dispatchEvent(new Event('resize'));
  app.flush();
  assert.deepEqual(app.styleWrites.slice(writes), [['--viewport-top', '0px']]);
  assert.deepEqual(app.styleRemovals, []);
  assert.deepEqual(app.resizes, [true, false]);
});

test('卸载时取消未执行帧和收键盘计时器，移除监听后不再调度', t => {
  const app = fixture(t);
  app.resize(390, 844);
  app.document.activeElement = { isContentEditable: true };
  app.resize(390, 420);
  app.document.activeElement = null;
  app.document.dispatchEvent(new Event('focusout'));
  assert.equal(app.hasPendingFrame(), true);
  assert.equal(app.pendingTimerCount(), 1);
  const requests = app.rafRequests();
  const removals = app.styleRemovals.length;

  app.dispose();
  assert.equal(app.hasPendingFrame(), false);
  assert.equal(app.pendingTimerCount(), 0);
  assert.equal(app.canceledTimers.length, 1);
  assert.equal(app.styleRemovals.length, removals + 3);

  app.window.dispatchEvent(new Event('resize'));
  app.viewport.dispatchEvent(new Event('resize'));
  app.viewport.dispatchEvent(new Event('scroll'));
  app.document.dispatchEvent(new Event('focusin'));
  assert.equal(app.rafRequests(), requests, '卸载后监听已移除');
});

test('触屏横屏键盘分两次各缩短 96px 时仍保持键盘布局', t => {
  const app = fixture(t);
  app.resize(844, 390, 'landscape-primary');
  app.document.activeElement = { isContentEditable: true };
  app.resize(844, 294, 'landscape-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.styles.get('--safe-bottom-visible'), '0px');
  app.resize(844, 198, 'landscape-primary');
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.shortKeyboardViewport.value, true);
  assert.equal(app.styles.get('--app-height'), '198px');
});

test('分段弹出键盘时在 resize 帧前隐藏，回前台只应用最后一段高度', t => {
  const app = fixture(t);
  app.resize(844, 390, 'landscape-primary');
  app.document.activeElement = { isContentEditable: true };
  app.resize(844, 294);
  const writes = app.styleWrites.length;

  app.resize(844, 246, 'landscape-primary', 246, false);
  assert.equal(app.hasPendingFrame(), true);
  app.setHidden(true);
  app.resize(844, 390, 'landscape-primary', 390, false);
  assert.equal(app.hasPendingFrame(), false);
  assert.equal(app.styles.get('--app-height'), '294px');
  assert.deepEqual(app.resizes, [true, false]);

  app.setHidden(false);
  app.resize(844, 198);
  assert.equal(app.keyboardOpen.value, true);
  app.fireTimer(350);
  app.flush();
  assert.deepEqual(app.styleWrites.slice(writes), [['--app-height', '198px']]);
  assert.deepEqual(app.styleRemovals, []);
  assert.deepEqual(app.resizes, [true, false, false]);
});

test('无触屏桌面聚焦时单独调低窗口高度不触发软键盘', t => {
  const app = fixture(t, false);
  app.resize(1280, 900, 'landscape-primary');
  app.document.activeElement = { isContentEditable: true };
  app.resize(1280, 540);
  app.resize(1280, 280);
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.shortKeyboardViewport.value, false);
  assert.equal(app.styles.size, 0);
  assert.deepEqual(app.resizes, [true, false, false]);
});
