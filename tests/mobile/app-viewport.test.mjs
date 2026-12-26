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
  const styles = new Map(), resizes = [];
  const viewport = Object.assign(new EventTarget(), { offsetTop: 0 });
  const screen = { orientation: { type: 'portrait-primary' } };
  const document = Object.assign(new EventTarget(), {
    activeElement: null,
    documentElement: { style: {
      setProperty: (key, value) => styles.set(key, value),
      removeProperty: key => styles.delete(key),
    } },
  });
  let frame;
  const window = Object.assign(new EventTarget(), {
    visualViewport: viewport, screen, clearTimeout, setTimeout,
    requestAnimationFrame(callback) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; },
  });
  const useViewport = mount(window, document, () => ({ matches: touch }), ref, callback => callback(), cleanup => t.after(cleanup));
  const state = useViewport({
    composerFocused: () => !!document.activeElement?.isContentEditable,
    hasFixedShell: () => true,
    onResize: changed => resizes.push(changed),
  });
  function resize(width, height, orientation = screen.orientation.type, visible = height) {
    screen.orientation.type = orientation;
    window.innerWidth = viewport.width = width;
    window.innerHeight = document.documentElement.clientHeight = height;
    viewport.height = visible;
    window.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('resize'));
    const measure = frame;
    frame = undefined;
    measure();
  }
  return { ...state, document, resize, styles, resizes };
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
