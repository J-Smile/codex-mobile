import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

function compileSetup(descriptor, id) {
  const script = compileScript(descriptor, { id }).content;
  return ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}
const source = readFileSync(new URL('../../apps/mobile/src/components/NativeSheet.vue', import.meta.url), 'utf8');
const compiled = compileSetup(parse(source).descriptor, 'native-sheet-test');
const spring = Symbol('Motion.spring');

function fixture(t, { reduced = false, touch = true, keyboard = false, deferFrame = false } = {}) {
  const animations = [];
  const viewport = Object.assign(new EventTarget(), { width: 390, height: keyboard ? 504 : 844 });
  const screen = { orientation: { type: 'portrait-primary' } };
  const window = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, visualViewport: viewport, screen });
  const document = { body: { isConnected: true, closest: () => null }, documentElement: { clientHeight: 844 } };
  function viewportListeners() {
    return [getEventListeners(window, 'resize').length, getEventListeners(viewport, 'resize').length,
      getEventListeners(viewport, 'scroll').length];
  }
  function resizeViewport(width, height, orientation) {
    screen.orientation.type = orientation;
    viewport.width = window.innerWidth = width;
    viewport.height = window.innerHeight = document.documentElement.clientHeight = height;
    window.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('resize'));
  }
  let frameId = 0;
  const frames = new Map();
  const requestFrame = callback => {
    const id = ++frameId;
    frames.set(id, callback);
    if (!deferFrame) queueMicrotask(() => { if (frames.delete(id)) callback(0); });
    return id;
  };
  function surface() {
    return vue.markRaw({
      style: { transform: 'none', opacity: '1' }, heightReads: 0, animation: null,
      get offsetHeight() { this.heightReads++; return 500; },
      querySelector() { return null; }, closest() { return null; }, contains() { return false; },
    });
  }
  // 模拟 Motion 的公开边界：停止保留当前位置，也可以单独送达旧动画的完成通知。
  function animateMini(element, keyframes, options) {
    const { promise, resolve } = Promise.withResolvers();
    const current = Object.fromEntries(Object.entries(keyframes).map(([key, values]) => [key, values[0]]));
    const animation = {
      keyframes, options, current, stopped: false, finished: promise,
      stop() {
        this.stopped = true;
        if (element.animation !== this) return;
        for (const [key, value] of Object.entries(current)) element.style[key] = String(value);
        element.animation = null;
      },
      cancel() {
        this.cancelled = true;
        if (element.animation === this) element.animation = null;
      },
      complete() {
        if (element.animation === this) {
          for (const [key, values] of Object.entries(keyframes)) element.style[key] = String(values.at(-1));
          element.animation = null;
        }
        resolve();
      },
    };
    element.animation = animation;
    animations.push(animation);
    return animation;
  }
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'matchMedia', 'getComputedStyle', 'DOMMatrixReadOnly', 'window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', compiled)(
    name => name === 'motion-v' ? { animateMini, spring }
      : { ...vue, onMounted(callback) { callback(); }, onBeforeUnmount: vue.onScopeDispose }, module, module.exports,
    query => ({ matches: query.includes('reduced-motion') ? reduced : touch }),
    element => ({ ...element.style, ...element.animation?.current }),
    class { constructor(transform) { this.m42 = Number(/translate3d\(0,\s*([\d.]+)px/.exec(transform)?.[1] || 0); } },
    window, document, requestFrame, id => frames.delete(id),
  );
  function mount(afterClose) {
    const events = [];
    const panel = surface(), shade = surface();
    const dialog = { open: false, shown: 0, closed: 0, showModal() { this.open = true; this.shown++; }, close() { if (this.open) { this.open = false; this.closed++; } } };
    const handle = { captured: false, setPointerCapture() { this.captured = true; }, hasPointerCapture() { return this.captured; }, releasePointerCapture() { this.captured = false; } };
    const props = vue.reactive({ open: false, labelledby: 'sheet-title', panelClass: '', dismissible: true });
    const scope = vue.effectScope();
    const app = scope.run(() => module.exports.default.setup(props, {
      expose() {},
      emit(name) {
        events.push(name);
        if (name === 'close') props.open = false;
        if (name === 'after-close') afterClose?.();
      },
    }));
    app.dialog.value = dialog;
    app.panel.value = panel;
    app.shade.value = shade;
    const unmount = () => scope.stop();
    t.after(unmount);
    const pointer = (clientY, timeStamp, clientX = 100) => ({ pointerId: 1, isPrimary: true, button: 0, currentTarget: handle, clientX, clientY, timeStamp, detail: 1 });
    return {
      mount, unmount, app, props, panel, shade, dialog, handle, events, pointer,
      viewport, window, document, resizeViewport, viewportListeners,
      get animations() { return animations.filter(animation => animation === panel.animation || animation === shade.animation); },
      async paint() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0)); await settled(); },
      async open() { props.open = true; await settled(); },
      async finish() { this.animations.forEach(animation => animation.complete()); await settled(); },
    };
  }
  return mount();
}
async function settled() { await vue.nextTick(); await setImmediate(); await vue.nextTick(); }

test('closing retains the native modal until its exit finishes, then releases it', async t => {
  const sheet = fixture(t);
  await sheet.open();
  assert.equal(sheet.dialog.open, true);
  assert.equal(sheet.app.present.value, true);
  sheet.props.open = false;
  await settled();
  assert.equal(sheet.dialog.open, true);
  assert.deepEqual(sheet.panel.animation.options, { duration: .2, ease: 'easeIn' });
  assert.equal(sheet.shade.animation.options.duration, .2);
  assert.equal(sheet.panel.heightReads, 0);
  sheet.shade.animation.complete();
  await settled();
  assert.equal(sheet.dialog.open, true);
  await sheet.finish();
  assert.equal(sheet.dialog.open, false);
  assert.equal(sheet.app.present.value, false);
  assert.deepEqual(sheet.events, ['after-close']);
});

test('normal and reduced-motion exits restore the opener only after native close, before after-close', async t => {
  for (const reduced of [false, true]) {
    const sheet = fixture(t, { reduced });
    const restored = [];
    const opener = {
      isConnected: true,
      closest: () => null,
      getClientRects: () => [{}],
      focus(options) {
        restored.push({ options, dialogOpen: sheet.dialog.open, events: [...sheet.events] });
        sheet.document.activeElement = this;
      },
    };
    sheet.document.activeElement = opener;
    await sheet.open();
    await sheet.finish();
    sheet.document.activeElement = sheet.dialog;
    const nativeClose = sheet.dialog.close.bind(sheet.dialog);
    sheet.dialog.close = () => { nativeClose(); sheet.document.activeElement = {}; };
    sheet.props.open = false;
    await settled();
    assert.deepEqual(restored, []);
    await sheet.finish();
    assert.equal(sheet.document.activeElement, opener);
    assert.deepEqual(restored, [{ options: { preventScroll: true }, dialogOpen: false, events: [] }]);
    assert.deepEqual(sheet.events, ['after-close']);
  }
});

async function openParentSheet(t, afterClose) {
  const first = fixture(t), second = first.mount(afterClose);
  const { document } = first;
  const opener = {
    isConnected: true, getClientRects: () => [{}], closest: () => null,
    focus() { document.activeElement = this; },
  };
  const child = {
    ...opener,
    closest(selector) {
      if (selector === '.native-sheet-panel') return first.panel;
      return this.disabled && selector.includes(':disabled') ? this : null;
    },
  };
  opener.focus();
  await first.open();
  await first.finish();
  first.panel.isConnected = true;
  first.panel.closest = selector => selector === 'dialog[open]' && first.dialog.open ? first.dialog : null;
  child.focus();
  return { first, second, document, opener, child };
}

test('嵌套面板返回上层按钮，设置切换到在线升级后返回最初的入口', async t => {
  for (const switching of [false, true]) {
    let focusAtClose;
    const { first, second, document, opener, child } = await openParentSheet(t, () => {
      focusAtClose = document.activeElement;
    });
    if (switching) {
      first.props.open = false;
      first.panel.inert = true;
    }
    await second.open();
    await second.finish();
    const field = { isConnected: true };
    document.activeElement = field;
    if (switching) {
      await first.finish();
      assert.equal(document.activeElement, field);
      child.isConnected = false;
    }
    second.props.open = false;
    await settled();
    document.activeElement = document.body;
    await second.finish();
    assert.equal(focusAtClose, switching ? opener : child);
    assert.equal(document.activeElement, focusAtClose);
    assert.equal(first.dialog.open, !switching);
    assert.deepEqual(second.events, ['after-close']);
  }
});

test('搜索行移除后，关闭回调可先聚焦更新后的相邻行或取消按钮', async t => {
  for (const hasNeighbor of [true, false]) {
    const { first, second, document, opener, child } = await openParentSheet(t, () => {
      if (document.activeElement !== document.body) return;
      if (hasNeighbor) void vue.nextTick(() => neighbor.focus());
      else cancel.focus();
    });
    const neighbor = { ...opener }, cancel = { ...opener }, search = { ...opener };
    const focusSearch = t.mock.method(search, 'focus');
    first.panel.querySelector = () => search;
    await second.open();
    await second.finish();
    child.isConnected = false;
    second.props.open = false;
    await settled();
    document.activeElement = document.body;
    await second.finish();
    assert.equal(focusSearch.mock.callCount(), 0);
    assert.equal(document.activeElement, hasNeighbor ? neighbor : cancel);
    assert.deepEqual(second.events, ['after-close']);
  }
});

test('内层离场中入口禁用或移除，等遮罩退出再回到上层抓手，最后返回原入口', async t => {
  for (const disabled of [true, false]) {
    const { first, second, document, opener, child } = await openParentSheet(t);
    const handle = { ...opener };
    const hiddenField = { focus() {} };
    first.panel.querySelector = selector => selector.startsWith('[autofocus]') ? hiddenField : handle;
    await second.open();
    await second.finish();
    second.props.open = false;
    await settled();
    if (disabled) child.disabled = true;
    else child.isConnected = false;
    child.focus = () => assert.fail('不应聚焦失效的入口');
    document.activeElement = document.body;

    second.panel.animation.complete();
    await settled();
    assert.equal(second.dialog.open, true);
    assert.equal(document.activeElement, document.body);
    await second.finish();
    assert.equal(second.dialog.open, false);
    assert.equal(second.app.present.value, false);
    assert.deepEqual(second.events, ['after-close']);
    assert.equal(first.dialog.open, true);
    assert.equal(document.activeElement, handle);

    first.props.open = false;
    await settled();
    document.activeElement = document.body;
    await first.finish();
    assert.equal(first.dialog.open, false);
    assert.equal(document.activeElement, opener);
  }
});

test('内层离场超时只恢复一次焦点，保留已选控件并跳过正在退出的上层', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['autofocus', 'busy', 'selected', 'leaving', 'unmounted']) {
    const { first, second, document, opener, child } = await openParentSheet(t);
    await second.open();
    await second.finish();
    second.props.open = false;
    await settled();
    const exiting = second.animations;
    child.isConnected = false;
    const field = { ...opener };
    if (mode === 'autofocus') first.panel.querySelector = selector => selector.startsWith('[autofocus]') ? field : null;
    first.dialog.focus = () => { document.activeElement = first.dialog; };
    if (mode === 'leaving') {
      first.props.open = false;
      first.panel.inert = true;
      await settled();
      await first.finish();
    } else if (mode === 'unmounted') {
      first.unmount();
      first.panel.isConnected = false;
    }
    document.activeElement = mode === 'selected' ? field : document.body;
    t.mock.timers.tick(320);
    assert.equal(second.dialog.open, false);
    assert.equal(second.app.present.value, false);
    if (mode === 'autofocus' || mode === 'busy') assert.equal(document.activeElement, document.body);
    await vue.nextTick();
    const expected = { autofocus: field, busy: first.dialog, selected: field, leaving: opener, unmounted: opener };
    assert.equal(document.activeElement, expected[mode]);
    field.focus();
    exiting.forEach(animation => animation.complete());
    await settled();
    assert.equal(document.activeElement, field);
    assert.deepEqual(second.events, ['after-close']);
  }
});

test('等待上层回焦期间内层重开、上层失效或焦点移走，取消旧面板的兜底', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const change of ['reopen', 'leaving', 'removed', 'closed', 'selected']) {
    const { first, second, document, opener, child } = await openParentSheet(t);
    first.panel.querySelector = () => opener;
    await second.open();
    await second.finish();
    second.props.open = false;
    await settled();
    const exiting = second.animations;
    child.isConnected = false;
    document.activeElement = document.body;
    t.mock.timers.tick(320);
    assert.deepEqual(second.events, ['after-close']);

    const field = { ...opener };
    if (change === 'reopen') second.props.open = true;
    else if (change === 'leaving') first.panel.inert = true;
    else if (change === 'removed') first.panel.isConnected = false;
    else if (change === 'closed') first.dialog.close();
    else field.focus();
    exiting.forEach(animation => animation.complete());
    await settled();
    assert.equal(document.activeElement, change === 'selected' ? field : document.body);
    assert.equal(second.dialog.open, change === 'reopen');
    assert.deepEqual(second.events, ['after-close']);
  }
});

test('原生关闭清除准备或入场动画，不抢走用户的新焦点，也不重复通知', async t => {
  for (const keyboard of [false, true]) {
    const sheet = fixture(t, { keyboard });
    sheet.document.activeElement = { isConnected: true, closest: () => null, getClientRects: () => [{}],
      focus() { assert.fail('焦点已移到其他控件'); } };
    await sheet.open();
    const entering = sheet.animations;
    assert.equal(entering.length, keyboard ? 1 : 2);
    sheet.dialog.close();
    sheet.document.activeElement = { isConnected: true };
    sheet.app.nativeClosed();
    await settled();
    assert.ok(entering.every(animation => animation.cancelled));
    assert.equal(sheet.app.present.value, false);
    assert.equal(sheet.app.ready.value, false);
    assert.equal(getEventListeners(sheet.viewport, 'scroll').length, 0);
    entering.forEach(animation => animation.complete());
    sheet.app.nativeClosed();
    await settled();
    assert.deepEqual(sheet.events, ['close', 'after-close']);
  }
});

test('最外层入口被禁用、移除或隐藏时，关闭后不再聚焦失效的入口', async t => {
  for (const change of ['disabled', 'removed', 'hidden']) {
    const sheet = fixture(t);
    let restored = false;
    const opener = { isConnected: true, closest: () => null, getClientRects: () => [{}], focus() { restored = true; } };
    sheet.document.activeElement = opener;
    await sheet.open();
    await sheet.finish();
    sheet.props.open = false;
    await settled();
    if (change === 'disabled') opener.closest = selector => selector.includes(':disabled') ? opener : null;
    if (change === 'removed') opener.isConnected = false;
    if (change === 'hidden') opener.getClientRects = () => [];
    sheet.document.activeElement = sheet.document.body;
    await sheet.finish();
    assert.equal(restored, false);
    assert.deepEqual(sheet.events, ['after-close']);
  }
});

test('a fresh sheet prepares its entry before becoming visible and focuses only after it arrives', async t => {
  const sheet = fixture(t);
  const stages = [], focus = [];
  const showModal = sheet.dialog.showModal.bind(sheet.dialog);
  sheet.dialog.showModal = () => { stages.push({ ready: sheet.app.ready.value, animations: sheet.animations.length }); showModal(); };
  sheet.panel.querySelector = selector => selector.startsWith('[autofocus]') ? { focus: options => focus.push({ options, transform: sheet.panel.style.transform }) } : null;
  await sheet.open();
  assert.deepEqual(stages, [{ ready: false, animations: 0 }]);
  assert.equal(sheet.app.ready.value, true);
  assert.deepEqual(sheet.panel.animation.keyframes.transform, ['translateY(calc(100% + 24px))', 'none']);
  assert.deepEqual(sheet.panel.animation.options, { type: spring, duration: .3, bounce: 0 });
  assert.equal(sheet.panel.heightReads, 0);
  assert.deepEqual(focus, []);
  await sheet.finish();
  assert.deepEqual(focus, [{ options: { preventScroll: true }, transform: 'none' }]);
  sheet.props.open = false;
  await settled();
  await sheet.finish();
  assert.equal(sheet.app.ready.value, false);
});

test('entry completion preserves a field the user already focused in the sheet', async t => {
  const sheet = fixture(t);
  const field = {}, handle = {};
  sheet.panel.contains = target => target === field;
  sheet.panel.querySelector = () => ({ focus() { sheet.document.activeElement = handle; } });
  await sheet.open();
  sheet.document.activeElement = field;
  await sheet.finish();
  assert.equal(sheet.document.activeElement, field);
});

test('closing during entry cancels its pending autofocus and a later opening can focus normally', async t => {
  const sheet = fixture(t);
  const focus = [];
  sheet.panel.querySelector = selector => selector.startsWith('[autofocus]') ? { focus: options => focus.push(options) } : null;
  await sheet.open();
  sheet.panel.animation.current.transform = 'translate3d(0, 115px, 0)';
  sheet.shade.animation.current.opacity = .5;
  sheet.props.open = false;
  await settled();
  assert.equal(sheet.panel.animation.keyframes.transform[0], 'translate3d(0, 115px, 0)');
  assert.deepEqual(sheet.shade.animation.keyframes.opacity, [.5, 0]);
  await sheet.finish();
  assert.deepEqual(focus, []);
  assert.equal(sheet.dialog.open, false);
  await sheet.open();
  await sheet.finish();
  assert.deepEqual(focus, [{ preventScroll: true }]);
});

test('多个触屏面板共用视口基准，最后一个面板卸载时一并释放键盘监听', async t => {
  const sheet = fixture(t, { keyboard: true, deferFrame: true });
  const other = sheet.mount();
  assert.deepEqual(sheet.viewportListeners(), [1, 1, 0]);
  sheet.unmount();
  assert.deepEqual(sheet.viewportListeners(), [1, 1, 0]);
  await other.open();
  assert.deepEqual(sheet.viewportListeners(), [2, 2, 1]);
  other.unmount();
  await other.paint();
  assert.deepEqual(sheet.viewportListeners(), [0, 0, 0]);
  assert.equal(other.dialog.open, false);
  assert.equal(other.animations.length, 0);
  assert.deepEqual(other.events, []);
});

test('桌面窗口只降低高度时下一帧即可入场，不等待软键盘收起', async t => {
  const sheet = fixture(t, { touch: false, deferFrame: true });
  sheet.viewport.height = sheet.window.innerHeight = sheet.document.documentElement.clientHeight = 540;
  sheet.viewport.dispatchEvent(new Event('resize'));
  await sheet.open();
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(getEventListeners(sheet.window, 'resize').length, 0);
});

test('keyboard dismissal also waits when innerHeight and the layout viewport shrink with the keyboard', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { deferFrame: true });
  const resize = height => {
    sheet.window.innerHeight = height;
    sheet.document.documentElement.clientHeight = height;
    sheet.viewport.height = height;
    sheet.viewport.dispatchEvent(new Event('resize'));
    sheet.window.dispatchEvent(new Event('resize'));
  };
  resize(504);
  await sheet.open();
  t.mock.timers.tick(700);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  for (const height of [550, 640, 760, 844]) {
    resize(height);
    t.mock.timers.tick(100);
    await sheet.paint();
    assert.equal(sheet.animations.length, 1);
  }
  t.mock.timers.tick(20);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(sheet.animations.length, 2);
});

test('rotating a closed sheet resets the viewport reference before a normal landscape entry', async t => {
  const sheet = fixture(t, { deferFrame: true });
  sheet.resizeViewport(844, 390, 'landscape-primary');
  await sheet.open();
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(sheet.animations.length, 2);
});

test('键盘压缩布局时旋转和快速重开都等高度稳定，取消准备后只留共享监听', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { deferFrame: true });
  sheet.resizeViewport(390, 504, 'portrait-primary');
  await sheet.open();
  sheet.resizeViewport(844, 210, 'landscape-primary');
  t.mock.timers.tick(150);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  assert.deepEqual(sheet.viewportListeners(), [2, 2, 1]);
  sheet.props.open = false;
  await settled();
  assert.deepEqual(sheet.viewportListeners(), [1, 1, 0]);
  assert.equal(sheet.dialog.open, false);

  await sheet.open();
  t.mock.timers.tick(860);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  assert.deepEqual(sheet.viewportListeners(), [2, 2, 1]);
  sheet.resizeViewport(844, 390, 'landscape-primary');
  t.mock.timers.tick(120);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.deepEqual(sheet.viewportListeners(), [1, 1, 0]);
  assert.deepEqual(sheet.events, ['after-close']);
});

test('带键盘转回竖屏后沿用原可用高度，浏览器栏不会让同宽重开多等一秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { deferFrame: true });
  sheet.resizeViewport(360, 700, 'portrait-primary');
  sheet.resizeViewport(360, 370, 'portrait-primary');
  sheet.resizeViewport(844, 150, 'landscape-primary');
  sheet.resizeViewport(360, 370, 'portrait-primary');
  await sheet.open();
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  sheet.resizeViewport(360, 700, 'portrait-primary');
  t.mock.timers.tick(120);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  await sheet.finish();
  sheet.props.open = false;
  await settled();
  await sheet.finish();
  await sheet.open();
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(getEventListeners(sheet.viewport, 'scroll').length, 0);
});

test('keyboard dismissal settles before entry, and a hidden preparation can close without leaving a modal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { keyboard: true, deferFrame: true });
  await sheet.open();
  assert.equal(sheet.dialog.open, true);
  assert.equal(sheet.app.ready.value, false);
  assert.equal(sheet.animations.length, 1);
  sheet.viewport.height = 700;
  sheet.viewport.dispatchEvent(new Event('resize'));
  t.mock.timers.tick(60);
  sheet.viewport.height = 844;
  sheet.viewport.dispatchEvent(new Event('resize'));
  t.mock.timers.tick(119);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  t.mock.timers.tick(1);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(sheet.animations.length, 2);
  await sheet.finish();
  sheet.props.open = false;
  await settled();
  await sheet.finish();

  sheet.viewport.height = 504;
  await sheet.open();
  sheet.props.open = false;
  await settled();
  assert.equal(sheet.dialog.open, false);
  assert.equal(sheet.app.ready.value, false);
  t.mock.timers.tick(600);
  await sheet.paint();
  assert.equal(sheet.dialog.open, false);
  assert.equal(sheet.app.present.value, false);
});

test('keyboard preparation acknowledges the click with a cancellable shade before the panel appears', async t => {
  const sheet = fixture(t, { keyboard: true, deferFrame: true });
  await sheet.open();
  assert.equal(sheet.app.ready.value, false);
  assert.equal(sheet.animations.length, 1);
  assert.equal(sheet.shade.animation.options.duration, .15);
  assert.deepEqual(sheet.shade.animation.keyframes, { opacity: [0, 1] });
  assert.equal(sheet.panel.animation, null);
  sheet.app.pressedBackdrop = true;
  sheet.app.backdropClick();
  await settled();
  assert.equal(sheet.dialog.open, false);
  assert.equal(sheet.animations.length, 0);
  assert.deepEqual(sheet.events, ['close', 'after-close']);
});

test('panel entry continues the visible preparation shade without resetting its opacity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { keyboard: true, deferFrame: true });
  await sheet.open();
  const feedback = sheet.shade.animation;
  feedback.current.opacity = .7;
  sheet.viewport.height = 844;
  sheet.viewport.dispatchEvent(new Event('resize'));
  t.mock.timers.tick(120);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.ok(sheet.panel.animation);
  assert.equal(sheet.shade.animation, feedback);
  assert.equal(feedback.current.opacity, .7);
});

test('reopening during exit cancels stale completion and queued native close events', async t => {
  const sheet = fixture(t);
  await sheet.open();
  await sheet.finish();
  sheet.props.open = false;
  await settled();
  const exiting = sheet.animations;
  sheet.panel.animation.current.transform = 'translate3d(0, 80px, 0)';
  sheet.shade.animation.current.opacity = .42;
  await sheet.open();
  assert.ok(exiting.every(animation => animation.stopped));
  assert.equal(sheet.panel.animation.keyframes.transform[0], 'translate3d(0, 80px, 0)');
  assert.equal(sheet.shade.animation.keyframes.opacity[0], .42);
  exiting.forEach(animation => animation.complete());
  sheet.app.nativeClosed();
  await sheet.finish();
  assert.equal(sheet.dialog.open, true);
  assert.equal(sheet.dialog.closed, 0);
  assert.equal(sheet.app.present.value, true);
  assert.deepEqual(sheet.events, []);
});

test('离场动画丢失完成通知也能释放遮罩，迟到的通知不重复关闭', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reduced of [false, true]) {
    const sheet = fixture(t, { reduced });
    await sheet.open();
    await sheet.finish();
    sheet.props.open = false;
    await settled();
    const shade = sheet.shade.animation;
    sheet.panel.animation.complete();
    t.mock.timers.tick(200);
    await settled();
    assert.equal(sheet.dialog.open, true);
    t.mock.timers.tick(120);
    assert.equal(sheet.dialog.open, false);
    assert.equal(sheet.app.present.value, false);
    assert.equal(shade.cancelled, true);
    shade.complete();
    await settled();
    assert.deepEqual(sheet.events, ['after-close']);
  }
});

test('快速关开再关闭时旧超时不能提前释放新遮罩，卸载后不再触发回调', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t);
  await sheet.open();
  sheet.props.open = false;
  await settled();
  t.mock.timers.tick(150);
  await sheet.open();
  sheet.props.open = false;
  await settled();
  t.mock.timers.tick(170);
  assert.equal(sheet.dialog.open, true);
  sheet.unmount();
  t.mock.timers.tick(500);
  assert.equal(sheet.dialog.open, false);
  assert.deepEqual(sheet.events, []);
});

test('late and slow keyboard dismissal never starts a sheet against a moving bottom edge', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sheet = fixture(t, { keyboard: true, deferFrame: true });
  await sheet.open();
  t.mock.timers.tick(700);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, false);
  for (const height of [550, 640, 760, 844]) {
    sheet.viewport.height = height;
    sheet.viewport.dispatchEvent(new Event('resize'));
    t.mock.timers.tick(100);
    await sheet.paint();
    assert.equal(sheet.animations.length, 1);
  }
  t.mock.timers.tick(20);
  await sheet.paint();
  assert.equal(sheet.app.ready.value, true);
  assert.equal(sheet.animations.length, 2);
});

test('open then close before rendering never leaves a modal in the top layer', async t => {
  const sheet = fixture(t);
  sheet.props.open = true;
  sheet.props.open = false;
  await settled();
  assert.equal(sheet.dialog.open, false);
  assert.equal(sheet.app.present.value, false);
});

test('轻点抓手不测量高度或启动回弹，点击后只关闭一次并恢复入口', async t => {
  for (const reduced of [false, true]) {
    const sheet = fixture(t, { reduced });
    const opener = { isConnected: true, closest: () => null, getClientRects: () => [1],
      focus() { sheet.document.activeElement = this; } };
    sheet.document.activeElement = opener;
    await sheet.open();
    await sheet.finish();
    sheet.document.activeElement = sheet.document.body;
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(104, 40, 103));
    sheet.app.endDrag(sheet.pointer(104, 60, 103));
    assert.equal(sheet.handle.captured, false);
    assert.equal(sheet.panel.heightReads, 0);
    assert.equal(sheet.animations.length, 0);
    assert.deepEqual(sheet.events, []);
    sheet.app.handleClick({ detail: 1 });
    await settled();
    assert.deepEqual(sheet.events, ['close']);
    assert.equal(sheet.dialog.open, true);
    await sheet.finish();
    assert.equal(sheet.dialog.closed, 1);
    assert.equal(sheet.document.activeElement, opener);
    assert.deepEqual(sheet.events, ['close', 'after-close']);
  }
});

test('入场时按下抓手后丢失捕获，保留入场动画并忽略随后到达的点击', async t => {
  const sheet = fixture(t);
  await sheet.open();
  const entry = sheet.animations;
  assert.equal(entry.length, 2);
  const release = t.mock.method(sheet.handle, 'releasePointerCapture');
  sheet.app.beginDrag(sheet.pointer(100, 0));
  assert.equal(sheet.handle.captured, true);
  sheet.handle.captured = false;
  sheet.app.endDrag(sheet.pointer(100, 30), true);
  sheet.app.handleClick({ detail: 1 });
  assert.equal(release.mock.callCount(), 0);
  assert.equal(sheet.panel.heightReads, 0);
  assert.ok(entry.every(animation => !animation.stopped && !animation.cancelled));
  await sheet.finish();
  assert.deepEqual(sheet.events, []);
  assert.equal(sheet.dialog.open, true);
  sheet.app.beginDrag(sheet.pointer(100, 300));
  sheet.app.endDrag(sheet.pointer(100, 320));
  assert.equal(release.mock.callCount(), 1);
  sheet.app.handleClick({ detail: 1 });
  await settled();
  await sheet.finish();
  assert.deepEqual(sheet.events, ['close', 'after-close']);
});

test('拖动中切换聊天，受控关闭或卸载都释放抓手，只有离场完成才通知调用方', async t => {
  for (const unmount of [false, true]) {
    const sheet = fixture(t);
    await sheet.open();
    await sheet.finish();
    const release = t.mock.method(sheet.handle, 'releasePointerCapture');
    const down = sheet.pointer(100, 0);
    sheet.app.beginDrag(down);
    sheet.app.moveDrag(sheet.pointer(220, 150));
    assert.equal(sheet.handle.captured, true);
    assert.equal(sheet.app.dragging.value, true);

    if (unmount) sheet.unmount();
    else sheet.props.open = false;
    await settled();
    assert.equal(sheet.handle.captured, false);
    assert.equal(sheet.app.dragging.value, false);
    assert.equal(release.mock.callCount(), 1);
    assert.deepEqual(release.mock.calls[0].arguments, [down.pointerId]);
    assert.equal(sheet.dialog.open, !unmount);
    assert.deepEqual(sheet.events, []);
    if (!unmount) {
      sheet.app.endDrag(sheet.pointer(220, 160), true);
      assert.equal(sheet.panel.animation.keyframes.transform[0], 'translate3d(0, 120px, 0)');
      await sheet.finish();
    }
    assert.equal(sheet.dialog.closed, 1);
    assert.equal(sheet.animations.length, 0);
    assert.deepEqual(sheet.events, unmount ? [] : ['after-close']);
  }
});

test('松手与最后一次移动不同，反向或横移回弹，越过下拉阈值只关闭一次', async t => {
  for (const [lastY, releaseY, releaseX, dismiss] of [
    [250, 110, 100, false],
    [250, 250, 300, false],
    [130, 240, 100, true],
  ]) {
    const sheet = fixture(t);
    await sheet.open();
    await sheet.finish();
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(lastY, 200));
    sheet.app.endDrag(sheet.pointer(releaseY, 250, releaseX));
    sheet.app.handleClick({ detail: 1 });
    await settled();
    assert.equal(sheet.panel.heightReads, 1);
    assert.equal(sheet.handle.captured, false);
    await sheet.finish();
    assert.equal(sheet.dialog.open, !dismiss);
    assert.deepEqual(sheet.events, dismiss ? ['close', 'after-close'] : []);
    if (!dismiss) assert.equal(sheet.panel.style.transform, 'none');
  }
});

test('a short drag returns home and its synthesized click does not dismiss', async t => {
  const sheet = fixture(t);
  await sheet.open();
  await sheet.finish();
  sheet.app.beginDrag(sheet.pointer(100, 0));
  sheet.app.moveDrag(sheet.pointer(140, 600));
  assert.equal(sheet.shade.style.opacity, '0.92');
  sheet.app.endDrag(sheet.pointer(140, 620));
  assert.deepEqual(sheet.panel.animation.keyframes.transform, ['translate3d(0, 40px, 0)', 'none']);
  assert.equal(sheet.panel.animation.options.type, spring);
  assert.deepEqual(sheet.shade.animation.keyframes.opacity, [.92, 1]);
  assert.equal(sheet.panel.heightReads, 1);
  sheet.app.handleClick({ detail: 1 });
  await sheet.finish();
  assert.equal(sheet.handle.captured, false);
  assert.equal(sheet.panel.style.transform, 'none');
  assert.equal(sheet.dialog.open, true);
  assert.deepEqual(sheet.events, []);
  sheet.app.handleClick({ detail: 0 });
  assert.deepEqual(sheet.events, ['close']);
});

test('按下抓手不打断入场，开始拖动时沿用当时的面板位置和遮罩透明度', async t => {
  const sheet = fixture(t);
  await sheet.open();
  sheet.app.beginDrag(sheet.pointer(100, 0));
  assert.equal(sheet.panel.heightReads, 0);
  sheet.panel.animation.current.transform = 'translate3d(0, 90px, 0)';
  sheet.shade.animation.current.opacity = .5;
  sheet.app.moveDrag(sheet.pointer(130, 200));
  assert.equal(sheet.panel.style.transform, 'translate3d(0, 120px, 0)');
  assert.equal(sheet.shade.style.opacity, '0.44');
  sheet.app.endDrag(sheet.pointer(130, 220), true);
  assert.equal(sheet.panel.animation.keyframes.transform[0], 'translate3d(0, 120px, 0)');
  assert.equal(sheet.shade.animation.keyframes.opacity[0], .44);
  await sheet.finish();
  assert.equal(sheet.dialog.open, true);
});

test('入场和回弹连续被抓手接管后，只在最终落位时聚焦一次', async t => {
  for (const reduced of [false, true]) {
    const sheet = fixture(t, { reduced });
    const focus = [];
    sheet.panel.querySelector = selector => selector.startsWith('[autofocus]')
      ? { focus: options => focus.push(options) } : null;
    await sheet.open();
    sheet.document.activeElement = sheet.app.dialog.value;
    for (const cancelled of [true, false]) {
      const previous = sheet.animations;
      sheet.app.beginDrag(sheet.pointer(100, 0));
      sheet.app.moveDrag(sheet.pointer(118, 80));
      sheet.app.endDrag(sheet.pointer(118, 100), cancelled);
      previous.forEach(animation => animation.complete());
      await settled();
      assert.deepEqual(focus, []);
      assert.equal(sheet.handle.captured, false);
    }
    await sheet.finish();
    assert.deepEqual(focus, [{ preventScroll: true }]);
    assert.deepEqual(sheet.events, []);
  }
});

test('回弹时已选其他控件或面板开始退出，迟到的回弹不能再聚焦', async t => {
  for (const closing of [false, true]) {
    const sheet = fixture(t);
    sheet.panel.querySelector = () => ({ focus() { assert.fail('不应重新聚焦'); } });
    await sheet.open();
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(118, 8));
    sheet.app.endDrag(sheet.pointer(118, 10), true);
    const rebound = sheet.animations;
    if (closing) sheet.props.open = false;
    else sheet.document.activeElement = { isConnected: true };
    await settled();
    rebound.forEach(animation => animation.complete());
    await settled();
    await sheet.finish();
    assert.equal(sheet.dialog.open, !closing);
    assert.deepEqual(sheet.events, closing ? ['after-close'] : []);
  }
});

test('回弹丢失完成通知时恢复位置和遮罩，旧计时不打断再次拖动', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reduced of [false, true]) {
    const sheet = fixture(t, { reduced });
    let focused = 0;
    sheet.panel.querySelector = selector => selector.startsWith('.native-sheet-handle')
      ? { focus() { focused++; } } : null;
    await sheet.open();
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(360, 100));
    sheet.app.endDrag(sheet.pointer(360, 120), true);
    t.mock.timers.tick(200);
    sheet.app.beginDrag(sheet.pointer(100, 200));
    sheet.app.moveDrag(sheet.pointer(130, 230));
    t.mock.timers.tick(230);
    assert.equal(sheet.handle.captured, true);
    assert.notEqual(sheet.panel.style.transform, 'none');
    assert.equal(focused, 0);
    sheet.app.endDrag(sheet.pointer(130, 440), true);
    const pending = sheet.animations;
    assert.equal(pending.length, 2);
    t.mock.timers.tick(320);
    assert.equal(focused, 0);
    t.mock.timers.tick(100);
    assert.ok(pending.every(animation => animation.cancelled));
    assert.equal(sheet.panel.style.transform, 'none');
    assert.equal(sheet.panel.style.opacity, '1');
    assert.equal(sheet.shade.style.opacity, '1');
    assert.equal(sheet.dialog.open, true);
    assert.equal(focused, 1);
    pending.forEach(animation => animation.complete());
    await settled();
    assert.equal(focused, 1);
    assert.deepEqual(sheet.events, []);
  }
});

test('distance or a recent downward flick dismisses; a paused flick does not', async t => {
  for (const [distance, moveTime, releaseTime, dismissed] of [[140, 500, 510, true], [40, 40, 55, true], [40, 40, 200, false]]) {
    const sheet = fixture(t);
    await sheet.open();
    await sheet.finish();
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(100 + distance, moveTime));
    sheet.app.endDrag(sheet.pointer(100 + distance, releaseTime));
    assert.equal(sheet.events.includes('close'), dismissed);
    assert.equal(sheet.handle.captured, false);
  }
});

test('horizontal or mostly horizontal handle drags do not become close clicks', async t => {
  for (const distance of [2, 120]) {
    const sheet = fixture(t);
    await sheet.open();
    await sheet.finish();
    sheet.app.beginDrag(sheet.pointer(100, 0, 100));
    sheet.app.moveDrag(sheet.pointer(100 + distance, 100, 300));
    sheet.app.endDrag(sheet.pointer(100 + distance, 120, 300));
    sheet.app.handleClick({ detail: 1 });
    await sheet.finish();
    assert.equal(sheet.panel.style.transform, 'none');
    assert.deepEqual(sheet.events, []);
  }
});

test('cancelled or reversed drags return home without dismissing the sheet', async t => {
  for (const cancelled of [true, false]) {
    const sheet = fixture(t);
    await sheet.open();
    await sheet.finish();
    sheet.app.beginDrag(sheet.pointer(100, 0));
    sheet.app.moveDrag(sheet.pointer(300, 100));
    if (!cancelled) sheet.app.moveDrag(sheet.pointer(120, 150));
    sheet.app.endDrag(sheet.pointer(cancelled ? 300 : 120, 160), cancelled);
    sheet.app.handleClick({ detail: 1 });
    await sheet.finish();
    assert.equal(sheet.panel.style.transform, 'none');
    assert.deepEqual(sheet.events, []);
  }
});

test('busy sheets reject gesture and Escape dismissal but still close when controlled by the parent', async t => {
  const sheet = fixture(t);
  await sheet.open();
  await sheet.finish();
  sheet.props.dismissible = false;
  sheet.app.beginDrag(sheet.pointer(100, 0));
  sheet.app.moveDrag(sheet.pointer(300, 100));
  sheet.app.endDrag(sheet.pointer(300, 120));
  sheet.app.requestClose();
  assert.deepEqual(sheet.events, []);
  assert.equal(sheet.handle.captured, false);
  sheet.props.open = false;
  await settled();
  await sheet.finish();
  assert.equal(sheet.dialog.open, false);
});

test('reduced motion keeps opacity feedback and removes entry and exit movement', async t => {
  const sheet = fixture(t, { reduced: true });
  await sheet.open();
  for (const open of [true, false]) {
    sheet.props.open = open;
    await settled();
    for (const animation of [sheet.panel.animation, sheet.shade.animation]) {
      assert.deepEqual(animation.keyframes, { opacity: open ? [0, 1] : [1, 0] });
      assert.equal(animation.options.duration, .1);
    }
    assert.equal(sheet.panel.style.transform, 'none');
    assert.equal(sheet.panel.heightReads, 0);
    await sheet.finish();
  }
  assert.equal(sheet.dialog.open, false);
});

const collapseSource = readFileSync(new URL('../../apps/mobile/src/components/CollapseMotion.vue', import.meta.url), 'utf8');
const collapseSetup = compileSetup(parse(collapseSource).descriptor, 'collapse-motion-test');
function collapseFixture(t, reduced) {
  const module = { exports: {} };
  const field = {}, document = { activeElement: field, body: {} };
  new Function('require', 'module', 'exports', 'document', 'matchMedia', collapseSetup)(
    () => ({ ...vue, onBeforeUnmount: vue.onScopeDispose }), module, module.exports, document, () => ({ matches: reduced }),
  );
  const events = [];
  const toggle = vue.markRaw({ focus() { document.activeElement = this; } });
  const props = vue.reactive({ open: true, focusTarget: null });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit(name) { events.push(name); } }));
  app.container.value = { contains: target => target === field, getBoundingClientRect() {} };
  const end = (propertyName, target = app.container.value) => app.onTransitionEnd({ target, propertyName });
  return { app, props, document, field, toggle, events, end };
}

test('嵌套折叠先回焦，内层过渡结束不能提前卸载外层内容', async t => {
  for (const reduced of [false, true]) {
    const { app, props, document, field, toggle, events, end } = collapseFixture(t, reduced);
    props.focusTarget = toggle;
    props.open = false;
    await vue.nextTick();
    assert.equal(document.activeElement, toggle);
    const property = reduced ? 'opacity' : 'grid-template-rows';
    end(property, field);
    if (!reduced) end('opacity');
    assert.equal(app.mounted.value, true);
    assert.deepEqual(events, []);
    end(property);
    assert.equal(app.mounted.value, false);
    assert.deepEqual(events, ['after-close']);
  }
});

test('折叠超时后迟到的过渡事件只通知一次，反向展开保留内容和焦点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, props, document, field, toggle, events, end } = collapseFixture(t, true);
  props.open = false;
  await vue.nextTick();
  props.focusTarget = toggle;
  await settled();
  assert.equal(document.activeElement, toggle);
  t.mock.timers.tick(320);
  end('grid-template-rows');
  assert.equal(app.mounted.value, false);
  assert.deepEqual(events, ['after-close']);
  props.open = true;
  await settled();
  document.activeElement = field;
  props.focusTarget = null;
  props.open = false;
  await vue.nextTick();
  const editor = {};
  document.activeElement = editor;
  props.focusTarget = toggle;
  await settled();
  assert.equal(document.activeElement, editor);
  props.open = true;
  await settled();
  end('opacity');
  t.mock.timers.tick(320);
  assert.equal(app.mounted.value, true);
  assert.equal(app.expanded.value, true);
  assert.deepEqual(events, ['after-close']);
});

const permissionTemplate = parse(readFileSync(new URL('../../apps/mobile/src/features/settings/PermissionSettings.vue', import.meta.url), 'utf8')).descriptor;
const permissionSetup = compileSetup(permissionTemplate, 'sheet-permissions');
function permissionFixture(t) {
  const requests = [], cleanup = [];
  const api = { threadUrl: (id, action) => '/threads/' + id + '/' + action, request(url, options) {
    const request = { url, ...options, ...Promise.withResolvers() };
    requests.push(request);
    return request.promise;
  } };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', permissionSetup)(name => name === 'vue'
    ? { ...vue, useId: () => 'permission-test', onBeforeUnmount: fn => cleanup.push(fn) }
    : name === '../../api' ? api : {}, module, module.exports);
  const props = vue.reactive({ thread: { id: 'sample', permissionProfile: ':danger-full-access' }, connected: true, active: false, newThread: false });
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(props, { expose() {} }));
  t.after(() => { cleanup.forEach(fn => fn()); scope.stop(); });
  const icon = () => vue.h('svg');
  const view = { ...module.exports.default, template: permissionTemplate.template.content,
    setup: () => ({ ...state, NativeSheet: (_, { slots }) => slots.default() }),
    components: { Check: icon, Close: icon, Loading: icon, Lock: icon, Warning: icon } };
  return { props, state, requests, async open() { state.open.value = true; await settled(); }, async render() {
    const html = await renderToString(vue.createSSRApp(view, props));
    return { html, radios: html.match(/<input type="radio"[^>]*>/g) ?? [], footer: html.match(/<footer[^>]*>(.*?)<\/footer>/s)?.[1] };
  } };
}

test('权限读取时三行和按钮已就位，真实配置到达后才能选择或保存', async t => {
  const f = permissionFixture(t);
  await f.open();
  const waiting = await f.render();
  assert.deepEqual(waiting.radios.map(tag => /value="([^"]+)"/.exec(tag)[1]), ['read-only', 'workspace-write', 'full-access']);
  assert.ok(waiting.radios.every(tag => tag.includes('disabled') && !tag.includes('checked')));
  assert.match(waiting.footer, /type="submit"[^>]*disabled.*正在读取权限/s);
  f.state.selected.value = 'full-access';
  await f.state.apply();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve({ permissions: { mode: 'read-only', profile: ':read-only' } });
  await settled();
  const loaded = await f.render();
  assert.equal(loaded.radios.length, 3);
  assert.ok(loaded.radios.every(tag => !tag.includes('disabled')));
  assert.deepEqual(loaded.radios.filter(tag => tag.includes('checked')), [loaded.radios[0]]);
  assert.match(loaded.footer, /disabled.*应用权限/s);
  f.state.selected.value = 'workspace-write';
  assert.doesNotMatch((await f.render()).footer, /disabled/);
  const saving = f.state.apply();
  assert.equal(f.requests[1].method, 'POST');
  assert.deepEqual(JSON.parse(f.requests[1].body), { permissions: 'workspace-write' });
  f.requests[1].resolve({ applied: true });
  await saving;
  const exiting = await f.render();
  assert.equal(f.state.open.value, false);
  assert.match(exiting.radios[1], /checked/);
});

test('无有效权限配置时保留禁用的选项并可重试，自定义权限不被预选为标准选项', async t => {
  const f = permissionFixture(t);
  await f.open();
  f.requests[0].resolve({ permissions: {} });
  await settled();
  const failed = await f.render();
  assert.match(failed.html, /role="alert"[^>]*>未能读取当前权限/);
  assert.equal(failed.radios.length, 3);
  assert.ok(failed.radios.every(tag => tag.includes('disabled') && !tag.includes('checked')));
  assert.match(failed.footer, /type="button"[^>]*>重新读取权限/);
  const retry = f.state.readSettings();
  assert.match((await f.render()).footer, /disabled.*正在读取权限/s);
  assert.equal(f.requests[1].url, f.requests[0].url);
  f.requests[1].resolve({ permissions: { mode: 'custom', profile: 'team-policy' } });
  await retry;
  const custom = await f.render();
  assert.match(custom.html, /当前使用自定义权限：team-policy/);
  assert.ok(custom.radios.every(tag => !tag.includes('checked') && !tag.includes('disabled')));
  assert.match(custom.footer, /disabled.*应用权限/s);
});

for (const draft of ['', 'read-only']) {
  test('已有聊天断连后重读权限，忽略迟到结果并' + (draft ? '保留未提交选择' : '跟随最新配置'), async t => {
    const f = permissionFixture(t);
    await f.open();
    f.requests[0].resolve({ permissions: { mode: 'workspace-write' } });
    await settled();
    if (draft) f.state.selected.value = draft;

    for (let i = 1; i <= 2; i++) {
      f.props.connected = false;
      await settled();
      assert.equal(f.requests.length, i);
      assert.ok(f.requests[i - 1].signal.aborted);
      f.props.connected = true;
      await settled();
      assert.equal(f.requests.length, i + 1, '每次重连只读一次');
      assert.equal(f.state.canApply.value, false);
    }
    f.requests[2].resolve({ permissions: { mode: 'full-access' } });
    await settled();
    f.requests[1].resolve({ permissions: { mode: 'workspace-write' } });
    await settled();
    assert.equal(f.state.permissions.value.mode, 'full-access');
    assert.equal(f.state.selected.value, draft || 'full-access');
    assert.equal(f.state.canApply.value, !!draft);
    assert.deepEqual(f.requests.map(request => request.method ?? 'GET'), ['GET', 'GET', 'GET']);
  });
}

test('已有聊天保存失败时断连，恢复后只重读一次权限且不自动保存', async t => {
  const f = permissionFixture(t);
  await f.open();
  f.requests[0].resolve({ permissions: { mode: 'workspace-write' } });
  await settled();
  f.state.selected.value = 'read-only';
  const saving = f.state.apply();
  assert.equal(f.requests[1].method, 'POST');
  f.props.connected = false;
  await settled();
  assert.equal(f.state.saving.value, true);
  assert.equal(f.requests.length, 2, '保存期间断连不取消或重发 POST');
  f.requests[1].reject(new Error('保存期间连接中断'));
  await saving;
  await settled();
  assert.equal(f.state.saving.value, false);
  assert.equal(f.state.error.value, '保存期间连接中断');
  assert.equal(f.state.selected.value, 'read-only');
  f.props.connected = true;
  await settled();
  assert.equal(f.requests.length, 3, '恢复连接后只发起一次权限读取');
  assert.equal(f.requests[2].method ?? 'GET', 'GET');
  f.requests[2].resolve({ permissions: { mode: 'read-only', profile: ':read-only' } });
  await settled();
  assert.equal(f.state.selected.value, 'read-only', '恢复读取保留未提交选择');
  assert.equal(f.state.canApply.value, false, '当前权限匹配时不重复提交');
  assert.deepEqual(f.requests.map(request => request.method ?? 'GET'), ['GET', 'POST', 'GET']);
});

test('切换对话会取消读取并保持退场内容，旧响应不能选中重开后的权限', async t => {
  const f = permissionFixture(t);
  await f.open();
  const first = f.requests[0];
  const waiting = await f.render();
  f.props.newThread = true;
  await settled();
  assert.ok(first.signal.aborted);
  assert.equal(f.state.open.value, false);
  const exiting = await f.render();
  assert.deepEqual(exiting.radios, waiting.radios);
  assert.equal(exiting.footer, waiting.footer);
  await f.open();
  const defaults = await f.render();
  assert.deepEqual(defaults.radios, []);
  assert.match(defaults.footer, /知道了/);
  assert.equal(f.requests.length, 1);
  f.props.newThread = false;
  await settled();
  await f.open();
  first.resolve({ permissions: { mode: 'full-access' } });
  await settled();
  assert.deepEqual((await f.render()).radios, waiting.radios);
  f.requests[1].reject(new Error('连接中断'));
  await settled();
  assert.match((await f.render()).footer, /重新读取权限/);
});

test('桌面新聊天只展示已知权限预览，不发出修改，切到已有聊天按实际权限显示', async t => {
  const f = permissionFixture(t);
  Object.assign(f.props, { desktop: true, newThread: true, preview: 'auto-unknown' });
  await settled();
  assert.equal(f.state.label.value, '桌面默认');
  f.props.preview = 'workspace-write';
  await f.open();
  assert.equal(f.state.label.value, '工作区访问');
  await f.state.apply();
  assert.equal(f.requests.length, 0);
  f.props.newThread = false;
  await settled();
  assert.equal(f.state.label.value, '完全访问');
  assert.equal(f.state.open.value, false);
});
