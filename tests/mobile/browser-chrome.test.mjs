import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { useBrowserTheme } from '../../apps/mobile/src/browserChrome.ts';

test('网页主题跟随页面和系统，恢复前台后同步并保留手动选择', async t => {
  const originals = new Map(['document', 'window', 'localStorage', 'getComputedStyle']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const root = { dataset: {} };
  const meta = new Map();
  const media = Object.assign(new EventTarget(), { matches: true });
  const stored = new Map();
  globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => media });
  globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) };
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false, documentElement: root,
    querySelector: selector => ({ setAttribute: (_, value) => meta.set(selector, value) }),
  });
  const colors = { light: ['#f7f7f8', '#fff'], dark: ['#151517', '#1c1c1e'], dopamine: ['#ffb7cf', '#fbf1e8'] };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => colors[root.dataset.theme][root.dataset.surface === 'navigation' ? 0 : 1] });
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  });
  const surface = ref('navigation');
  const { preference, colorScheme: theme } = scope.run(() => useBrowserTheme(() => surface.value));
  assert.equal(preference.value, 'system');
  assert.equal(meta.get('meta[name="theme-color"]'), '#151517');
  assert.equal(meta.get('meta[name="color-scheme"]'), 'dark');
  assert.equal(stored.size, 0);
  surface.value = 'chat';
  await nextTick();
  assert.equal(meta.get('meta[name="theme-color"]'), '#1c1c1e');

  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'codex-mobile-theme', newValue: 'light' }));
  await nextTick();
  assert.equal(theme.value, 'light', '客户端设置可同步到现有聊天，无需重建页面');
  media.matches = true;
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'codex-mobile-theme', newValue: null }));
  await nextTick();
  assert.equal(theme.value, 'dark', '清除手动外观后恢复系统主题');
  media.matches = false;

  document.hidden = true;
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  await nextTick();
  assert.equal(theme.value, 'dark');
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await nextTick();
  assert.equal(theme.value, 'light');
  assert.equal(meta.get('meta[name="theme-color"]'), '#fff');
  assert.equal(meta.get('meta[name="color-scheme"]'), 'light');

  preference.value = 'dark';
  await nextTick();
  window.dispatchEvent(new Event('pageshow'));
  await nextTick();
  assert.equal(stored.get('codex-mobile-theme'), 'dark');
  assert.equal(theme.value, 'dark');
  assert.equal(meta.get('meta[name="theme-color"]'), '#1c1c1e');

  preference.value = 'dopamine';
  surface.value = 'navigation';
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  await nextTick();
  assert.equal(stored.get('codex-mobile-theme'), 'dopamine');
  assert.equal(root.dataset.theme, 'dopamine');
  assert.equal(theme.value, 'light');
  assert.equal(meta.get('meta[name="color-scheme"]'), 'light');
  assert.equal(meta.get('meta[name="theme-color"]'), '#ffb7cf');
  surface.value = 'chat';
  await nextTick();
  assert.equal(meta.get('meta[name="theme-color"]'), '#fbf1e8');
  preference.value = 'system';
  await nextTick();
  assert.equal(stored.size, 0);
  assert.equal(theme.value, 'dark');
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'codex-mobile-theme', newValue: 'dopamine' }));
  await nextTick();
  assert.equal(preference.value, 'dopamine');
  assert.equal(root.dataset.theme, 'dopamine');
  window.dispatchEvent(Object.assign(new Event('storage'), { key: null, newValue: null }));
  await nextTick();
  assert.equal(preference.value, 'system');
  assert.equal(theme.value, 'dark');
});
