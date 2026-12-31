import test from 'node:test';
import assert from 'node:assert/strict';
import { readLoginConfig, startWebLogin, restoreLoginDestination, approveLogin } from '../../apps/mobile/src/features/relay/login.ts';

for (const name of ['location', 'sessionStorage', 'history', 'window', 'isTauri']) {
  if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value: undefined, writable: true, configurable: true });
}

test('登录跳转保留目标聊天，返回后恢复一次；拒绝外站或认证接口回跳', t => {
  const saved = new Map();
  const destination = { origin: 'https://codex.example', pathname: '/', search: '?desktop=pc', hash: '#thread=chat', assign: t.mock.fn() };
  t.mock.property(globalThis, 'location', destination);
  t.mock.property(globalThis, 'sessionStorage', { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) });
  const replace = t.mock.fn();
  t.mock.property(globalThis, 'history', { replaceState: replace });
  startWebLogin();
  assert.equal(destination.assign.mock.calls[0].arguments[0], '/relay/auth/web');
  restoreLoginDestination();
  assert.equal(replace.mock.calls[0].arguments[2], 'https://codex.example/?desktop=pc#thread=chat');
  restoreLoginDestination();
  assert.equal(replace.mock.callCount(), 1);
  for (const value of ['https://unrelated.example/', '//unrelated.example/', '/relay/auth/web']) {
    saved.set('codex-mobile-login-return', value);
    restoreLoginDestination();
    assert.equal(replace.mock.callCount(), 1);
    assert.equal(saved.size, 0);
  }
});

test('URL 参数不能伪装原生宿主，宿主标识可以在干净地址发起导航', async t => {
  const location = { href: 'https://codex.example/?workspace=desktop&client=native', search: '?workspace=desktop&client=native' };
  const window = {};
  t.mock.property(globalThis, 'window', window);
  t.mock.property(globalThis, 'location', location);
  const { navigateDesktopHost } = await import('../../apps/mobile/src/desktopHost.ts?browser');
  assert.equal(navigateDesktopHost('local'), false);
  t.mock.property(globalThis, 'isTauri', true);
  location.search = '';
  const native = await import('../../apps/mobile/src/desktopHost.ts?native');
  assert.equal(native.navigateDesktopHost('local'), true);
  assert.equal(location.href, 'codex-mobile://workspace/local');
});

test('旧中转可继续使用原入口，配置读取失败不会被当成未登录', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  assert.equal(await readLoginConfig(), undefined);
  globalThis.fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(readLoginConfig, /登录配置/);
});

test('批准只提交当前请求，取消或过期后不会继续跳转', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ redirect: 'https://codex.example/relay/auth/complete/synthetic' })));
  assert.equal((await approveLogin('synthetic')).redirect, 'https://codex.example/relay/auth/complete/synthetic');
  assert.deepEqual(fetch.mock.calls[0].arguments, ['/relay/auth/approve/synthetic', { method: 'POST', redirect: 'error' }]);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 410 }));
  await assert.rejects(() => approveLogin('cancelled'), /过期或取消/);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 409 }));
  await assert.rejects(() => approveLogin('different-account'), /关联其他账号/);
});
