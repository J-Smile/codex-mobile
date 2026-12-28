import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { effectScope, nextTick, onScopeDispose, ref, watch } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/settings/useNotifications.ts', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, desktop = '', account = '', options = {}) {
  const authenticated = ref(options.authenticated ?? true), calls = [];
  const listeners = new Map(), opened = [];
  const document = options.document ?? Object.assign(new EventTarget(), { hidden: options.hidden ?? false });
  const registrationScopes = [], statusWaiters = [];
  let permissions = 0, removed = 0, unsubscribeAttempts = 0;
  function syntheticSubscription(endpoint, keys = {}) {
    return {
      endpoint, toJSON: () => ({ endpoint, keys }),
      unsubscribe: async () => { removed++; subscription = null; return true; },
    };
  }
  let subscription = options.endpoint ? syntheticSubscription(options.endpoint, options.keys) : null;
  const registered = { active: true, scope: desktop ? `https://mobile.example/relay-push/${account}/${desktop}/` : 'https://mobile.example/', pushManager: {
    getSubscription: t.mock.fn(async () => subscription),
    subscribe: async () => subscription = syntheticSubscription('https://web.push.apple.com/test'),
  } };
  const register = t.mock.fn(async () => registered);
  const bindings = {
    exports: {}, ref, watch, onScopeDispose, relayDesktop: () => desktop, relayAccount: () => account, document, location: { origin: 'https://mobile.example' },
    window: {
      isSecureContext: options.secure ?? true, PushManager: {},
      Notification: { requestPermission: () => { permissions++; return Promise.resolve(options.permission || 'granted'); } },
    },
    navigator: { serviceWorker: {
      getRegistration: async scope => {
        registrationScopes.push(scope);
        if (options.registrationReady) await options.registrationReady;
        return 'registration' in options ? options.registration : registered;
      },
      register,
      addEventListener: (name, handler) => listeners.set(name, handler),
      removeEventListener(name, handler) {
        if (listeners.get(name) === handler) listeners.delete(name);
      },
    } },
    atob,
    request: async (url, requestOptions = {}) => {
      calls.push([url, requestOptions.body ? JSON.parse(requestOptions.body) : null]);
      if (url.endsWith('/status') && options.deferStatus) {
        // 记录取消信号，仍允许用例交付已经在途的旧响应。
        const { promise, resolve, reject } = Promise.withResolvers();
        statusWaiters.push({ signal: requestOptions.signal, resolve, reject });
        return promise;
      }
      if (url.endsWith('/subscribe')) return options.onSubscribe?.(requestOptions.method);
      if (url.endsWith('/test')) return options.onTest?.();
      if (url.endsWith('/unsubscribe')) {
        unsubscribeAttempts++;
        return options.onUnsubscribe?.(unsubscribeAttempts);
      }
      if (url.endsWith('/key')) return options.keyResponse || { publicKey: 'AA' };
      return options.statusResult || { enabled: false, error: '' };
    },
  };
  if (options.missing === 'serviceWorker') delete bindings.navigator.serviceWorker;
  else if (options.missing) delete bindings.window[options.missing];
  bindings.Notification = bindings.window.Notification;
  const useNotifications = new Function(...Object.keys(bindings), compiled + '\nreturn exports.useNotifications;')(...Object.values(bindings));
  const scope = effectScope();
  const app = scope.run(() => useNotifications(() => authenticated.value, threadId => opened.push(threadId)));
  t.after(() => scope.stop());
  return { ...app, calls, authenticated, permissions: () => permissions, removed: () => removed, opened, listeners, document, registrationScopes, statusWaiters, register, registered,
    setHidden: hidden => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
    subscriptionReads: () => registered.pushManager.getSubscription.mock.callCount(),
    deferSubscriptionRead() {
      const pending = Promise.withResolvers();
      registered.pushManager.getSubscription.mock.mockImplementationOnce(async () => {
        const value = subscription;
        await pending.promise;
        return value;
      });
      return pending;
    },
    getSubscription: () => subscription,
    setSubscription: (endpoint, keys) => { subscription = endpoint ? syntheticSubscription(endpoint, keys) : null; },
    dispose: () => scope.stop(),
    receive: (data, ports = []) => listeners.get('message')?.({ data, ports }) };
}

test('非安全页面同时缺少 Service Worker 时优先提示 HTTPS', t => {
  const f = fixture(t, '', '', { secure: false, missing: 'serviceWorker' });
  assert.match(f.hint, /HTTPS/);
});

for (const options of [{ secure: false }, { missing: 'serviceWorker' }, { missing: 'PushManager' }, { missing: 'Notification' }]) {
  test(`${options.missing ? '缺少 ' + options.missing : '非安全上下文'} 时，首次连接、重登和回前台都不申请权限或注册通知`, async t => {
    const f = fixture(t, '', '', { ...options, authenticated: false });
    f.authenticated.value = true;
    await setImmediate();
    assert.equal(f.supported, false);
    if (options.secure === false) {
      assert.match(f.hint, /HTTPS/);
      assert.doesNotMatch(f.hint, /iOS|Safari|主屏幕/);
    } else {
      assert.match(f.hint, /^当前环境不支持网页推送。/);
      assert.match(f.hint, /若使用 iOS 16\.4 或更新版本，.*Safari.*添加到主屏幕.*网页 App 开启通知/);
    }
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.listeners.has('message'), options.missing !== 'serviceWorker');
    await f.toggle();
    await f.sendTest();
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    f.authenticated.value = false;
    f.authenticated.value = true;
    f.setHidden(true);
    f.setHidden(false);
    await setImmediate();
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
    assert.equal(f.permissions(), 0);
    assert.equal(f.registrationScopes.length, 0);
    assert.equal(f.register.mock.callCount(), 0);
    assert.equal(f.subscriptionReads(), 0);
    assert.deepEqual(f.calls, []);
  });
}

test('缺少推送能力时已有 Worker 仍只确认本账号本电脑的点击，登录后再打开对话', async t => {
  const f = fixture(t, 'office', 'current', { authenticated: false, missing: 'PushManager' });
  const acknowledgements = [];
  const ports = [{ postMessage: value => acknowledgements.push(value) }];
  const click = { type: 'codex-open-thread', threadId: 'target', desktop: 'office', account: 'current' };
  f.receive({ ...click, account: 'former' }, ports);
  f.receive({ ...click, desktop: 'laptop' }, ports);
  assert.deepEqual(acknowledgements, []);
  f.receive(click, ports);
  await nextTick();
  assert.deepEqual(acknowledgements, [true]);
  assert.deepEqual(f.opened, []);
  f.authenticated.value = true;
  await nextTick();
  assert.deepEqual(f.opened, ['target']);
  assert.equal(f.permissions(), 0);
  assert.equal(f.registrationScopes.length, 0);
  assert.equal(f.register.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
});

test('列表页无需选中对话即可开启所有通知，测试和关闭也不提交对话编号', async t => {
  const f = fixture(t);
  await setImmediate();
  assert.equal(f.registrationScopes.length, 1);
  assert.equal(f.subscriptionReads(), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.permissions(), 1);
  assert.match(f.hint, /自动包含新对话/);
  assert.deepEqual(f.calls.find(([url]) => url.endsWith('/subscribe'))[1], { subscription: { endpoint: 'https://web.push.apple.com/test', keys: {} } });
  await f.sendTest();
  assert.equal(f.notice.value, '测试通知已发送。');
  assert.deepEqual(f.calls.find(([url]) => url.endsWith('/test'))[1], { endpoint: 'https://web.push.apple.com/test' });
  await f.toggle();
  assert.equal(f.enabled.value, false);
  assert.equal(f.removed(), 1);
  assert.deepEqual(f.calls.find(([url]) => url.endsWith('/unsubscribe'))[1], { endpoint: 'https://web.push.apple.com/test' });
});

test('发送测试前已确认订阅消失时不重复查询，提示失效后可手动重新开启', async t => {
  const f = fixture(t);
  await setImmediate();
  await f.toggle();
  const reads = f.subscriptionReads();
  const registrations = f.registrationScopes.length;
  f.setSubscription(null);
  await f.sendTest();
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.notice.value, '');
  assert.match(f.error.value, /订阅已失效/);
  assert.equal(f.registrationScopes.length, registrations + 1);
  assert.equal(f.subscriptionReads(), reads + 1);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.deepEqual(f.calls.slice(2).map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
});

test('发送测试通知时切回前台不会提前查询，发送失败后核对一次并保留开启状态', async t => {
  const delivery = Promise.withResolvers();
  const f = fixture(t, '', '', {
    onTest: () => delivery.promise,
    statusResult: { enabled: true, error: '系统推送未送达，请发送测试通知检查。' },
  });
  await setImmediate();
  await f.toggle();
  const sending = f.sendTest();
  await setImmediate();
  assert.equal(f.calls.at(-1)[0], '/api/notifications/test');
  await f.sendTest();
  await f.toggle();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/test')).length, 1);
  assert.equal(f.calls.some(([url]) => url.endsWith('/unsubscribe')), false);
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.calls.some(([url]) => url.endsWith('/status')), false);
  delivery.reject(new Error('系统通知发送失败，请检查通知设置。'));
  await sending;
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 1);
  assert.equal(f.busy.value, false);
  assert.equal(f.enabled.value, true);
  assert.equal(f.notice.value, '');
  assert.equal(f.error.value, '系统推送未送达，请发送测试通知检查。');
});

test('开启回执丢失只补查一次，电脑确认开启后清除回执错误', async t => {
  const delivery = Promise.withResolvers();
  const f = fixture(t, '', '', { onSubscribe: () => delivery.promise, deferStatus: true });
  await setImmediate();
  const opening = f.toggle();
  await setImmediate();
  assert.equal(f.busy.value, true);
  await f.toggle();
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.statusWaiters.length, 0);
  delivery.reject(new Error('开启回执丢失。'));
  await opening;
  await setImmediate();
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '开启回执丢失。');
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/key', '/api/notifications/subscribe', '/api/notifications/status',
  ]);
  assert.deepEqual(f.calls[2][1], f.calls[1][1]);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.permissions(), 1);
});

for (const { outcome, change } of [
  { outcome: '电脑仍关闭' },
  { outcome: '补查失败' },
  { outcome: '补查失败', change: '同地址换密钥' },
  { outcome: '补查失败', change: '更换地址' },
]) {
  const expectation = change ? `${change}后先核对再手动登记新订阅` : '首次登记和手动重试共用一份浏览器订阅';
  test(`开启回执丢失且${outcome}，${expectation}`, async t => {
    const submit = t.mock.fn();
    submit.mock.mockImplementationOnce(() => { throw new Error('开启回执丢失。'); });
    const f = fixture(t, 'office', 'current', { deferStatus: true, onSubscribe: submit });
    const create = t.mock.method(f.registered.pushManager, 'subscribe');
    if (change) {
      create.mock.mockImplementationOnce(async () => {
        f.setSubscription('https://web.push.apple.com/original', { p256dh: 'key', auth: 'original' });
        return f.getSubscription();
      });
    }
    await setImmediate();
    await f.toggle();
    await setImmediate();
    const original = f.getSubscription();
    await f.toggle();
    assert.equal(f.permissions(), 1);
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(f.statusWaiters.length, 1);
    if (outcome === '电脑仍关闭') f.statusWaiters[0].resolve({ enabled: false, error: '' });
    else f.statusWaiters[0].reject(new Error('状态核对失败。'));
    await setImmediate();
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, outcome === '电脑仍关闭' ? '开启回执丢失。' : '状态核对失败。');
    assert.equal(submit.mock.callCount(), 1);

    const body = { subscription: original.toJSON() };
    const expected = [
      ['/api/notifications/key', null], ['/api/notifications/subscribe', body],
      ['/api/notifications/status', body],
    ];
    let current = original;
    if (change) {
      const sameEndpoint = change === '同地址换密钥';
      const keys = body.subscription.keys;
      if (sameEndpoint) f.setSubscription(original.endpoint, { ...keys, auth: 'replacement' });
      else f.setSubscription('https://web.push.apple.com/replacement', keys);
      current = f.getSubscription();
      const checking = f.toggle();
      await setImmediate();
      expected.push(['/api/notifications/status', { subscription: current.toJSON() }]);
      assert.deepEqual(f.calls, expected);
      assert.equal(f.enabled.value, undefined);
      assert.equal(f.busy.value, true);
      assert.equal(f.error.value, '');

      const mismatch = '通知订阅不匹配，请重新开启。';
      if (sameEndpoint) f.statusWaiters[1].reject(Object.assign(new Error(mismatch), { status: 400 }));
      else f.statusWaiters[1].resolve({ enabled: false, error: '' });
      await checking;
      assert.equal(f.enabled.value, false);
      assert.equal(f.busy.value, false);
      assert.equal(f.error.value, sameEndpoint ? mismatch : '');
      assert.equal(submit.mock.callCount(), 1);
    }

    const retry = f.toggle();
    await f.toggle();
    await retry;
    assert.equal(f.permissions(), change ? 3 : 2);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(f.getSubscription(), current);
    assert.equal(f.removed(), 0);
    assert.deepEqual(submit.mock.calls.map(call => call.arguments[0]), ['POST', 'POST']);
    expected.push(['/api/notifications/subscribe', { subscription: current.toJSON() }]);
    assert.deepEqual(f.calls, expected);
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
  });
}

test('开启回执丢失后隐藏页面取消补查，回前台确认开启后忽略迟到的关闭结果', async t => {
  const f = fixture(t, 'office', 'current', {
    onSubscribe: () => { throw new Error('开启回执丢失。'); },
    deferStatus: true,
  });
  const create = t.mock.method(f.registered.pushManager, 'subscribe');
  await setImmediate();
  await f.toggle();
  await setImmediate();
  const body = { subscription: f.getSubscription().toJSON() };
  assert.equal(f.error.value, '开启回执丢失。');
  assert.equal(f.statusWaiters.length, 1);
  const previous = f.statusWaiters[0];
  assert.equal(previous.signal.aborted, false);
  f.setHidden(true);
  assert.equal(previous.signal.aborted, true);

  f.setHidden(false);
  await setImmediate();
  assert.equal(f.statusWaiters.length, 2);
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);

  previous.resolve({ enabled: false, error: '旧核对迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
  assert.equal(f.permissions(), 1);
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(f.calls, [
    ['/api/notifications/key', null],
    ['/api/notifications/subscribe', body],
    ['/api/notifications/status', body],
    ['/api/notifications/status', body],
  ]);
});

test('开启回执丢失后回前台补查期间点击开关不重复登记，确认失败后仍可手动重试', async t => {
  const submit = t.mock.fn();
  submit.mock.mockImplementationOnce(() => { throw new Error('开启回执丢失。'); });
  const f = fixture(t, 'office', 'current', { onSubscribe: submit, deferStatus: true });
  const create = t.mock.method(f.registered.pushManager, 'subscribe');
  await setImmediate();
  await f.toggle();
  await setImmediate();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(f.statusWaiters.length, 1);

  f.setHidden(true);
  assert.equal(f.statusWaiters[0].signal.aborted, true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.statusWaiters.length, 2);
  assert.equal(f.statusWaiters[1].signal.aborted, false);

  await f.toggle();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/subscribe')).length, 1);
  assert.equal(f.statusWaiters[1].signal.aborted, false);

  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '开启回执丢失。');
  assert.equal(f.busy.value, false);

  await f.toggle();
  assert.equal(submit.mock.callCount(), 2);
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/key', '/api/notifications/subscribe',
    '/api/notifications/status', '/api/notifications/status', '/api/notifications/subscribe',
  ]);
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
});

test('开启失败后切换登录，旧补查不能覆盖新登录明确关闭的状态', async t => {
  const f = fixture(t, '', '', {
    onSubscribe: () => { throw new Error('开启回执丢失。'); },
    deferStatus: true,
  });
  await setImmediate();
  await f.toggle();
  await setImmediate();
  const old = f.statusWaiters[0];
  f.authenticated.value = false;
  f.authenticated.value = true;
  await setImmediate();
  assert.equal(old.signal.aborted, true);
  assert.equal(f.statusWaiters.length, 2);
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await setImmediate();
  old.resolve({ enabled: true, error: '旧登录迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
});

test('测试成功后电脑因 404 或 410 删除记录，回到前台清掉开关和旧提示，保留浏览器订阅', async t => {
  const f = fixture(t, '', '', { deferStatus: true });
  await setImmediate();
  await f.toggle();
  const original = f.getSubscription();
  await f.sendTest();
  assert.equal(f.notice.value, '测试通知已发送。');
  f.setHidden(true);
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.statusWaiters.length, 1);
  f.statusWaiters[0].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.notice.value, '');
  assert.equal(f.error.value, '');
  assert.equal(f.getSubscription(), original);
  assert.equal(f.removed(), 0);
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.getSubscription(), original);
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/key', '/api/notifications/subscribe', '/api/notifications/test',
    '/api/notifications/status', '/api/notifications/subscribe',
  ]);
  assert.deepEqual(f.calls.at(-1)[1], f.calls[1][1]);
});

test('测试失败补查未决时关闭再开启，迟到的无记录回执不关闭新订阅', async t => {
  const f = fixture(t, '', '', {
    onTest: () => { throw new Error('系统通知发送失败，请检查通知设置。'); },
    deferStatus: true,
  });
  await setImmediate();
  await f.toggle();
  await f.sendTest();
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  const pending = f.statusWaiters[0];
  await f.toggle();
  assert.equal(pending.signal.aborted, true);
  assert.equal(f.removed(), 1);
  assert.equal(f.getSubscription(), null);
  await f.toggle();
  pending.resolve({ enabled: false, error: '旧订阅已失效' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.notice.value, '');
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/key', '/api/notifications/subscribe', '/api/notifications/test',
    '/api/notifications/status', '/api/notifications/unsubscribe',
    '/api/notifications/key', '/api/notifications/subscribe',
  ]);
});

test('服务端已删除订阅时测试失败会按状态关闭开关并保留错误', async t => {
  const f = fixture(t, '', '', {
    onTest: () => { throw new Error('系统通知发送失败，请检查通知设置。'); },
  });
  await setImmediate();
  await f.toggle();
  await f.sendTest();
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '系统通知发送失败，请检查通知设置。');
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 1);
});

// 只接入现有 worker 的点击入口，让消息和确认端口交给真实的页面监听器。
function clickNotification(windows, data, openWindow = () => assert.fail('已有对应电脑窗口，不应新开')) {
  let click, pending;
  const self = {
    location: { origin: 'https://mobile.example' },
    clients: { matchAll: async () => windows, openWindow },
    addEventListener(name, handler) { if (name === 'notificationclick') click = handler; },
  };
  const worker = fs.readFileSync(new URL('../../shared/public/sw.js', import.meta.url), 'utf8');
  vm.runInNewContext(worker.replace('__RELAY_WEB__', 'true'), {
    self, __BUILD_ASSETS__: [], URL, URLSearchParams, MessageChannel, setTimeout, clearTimeout,
  });
  click({ notification: { data, close() {} }, waitUntil: promise => { pending = promise; } });
  return pending;
}

for (const { scenario, reused, otherDesktop } of [
  { scenario: '新窗口获得完整目标，单次传递且无需回执' },
  { scenario: '系统复用匹配页面，确认一次后保留窗口', reused: true },
  { scenario: '系统复用其他电脑窗口，不确认且只回退一次', reused: true, otherDesktop: true },
]) {
  test(`没有匹配的电脑窗口时，${scenario}`, async t => {
    const data = { desktop: 'office', account: 'current', threadId: '同名 /?&聊天' };
    const page = fixture(t, otherDesktop ? 'laptop' : 'office', 'current');
    const opened = [], messages = [], acknowledgements = [], navigated = [];
    const other = { url: 'https://mobile.example/?desktop=laptop#thread=previous',
      focus: () => assert.fail('不能直接聚焦其他电脑') };
    if (otherDesktop) t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = clickNotification([other], data, async url => {
      opened.push(url);
      return {
        url: otherDesktop ? other.url : reused ? 'https://mobile.example/?desktop=office#thread=previous' : url,
        postMessage(message, ports = []) {
          messages.push({ ...message });
          assert.equal(ports.length, reused ? 1 : 0);
          page.receive(message, ports.map(port => ({
            postMessage(value) { acknowledgements.push(value); port.postMessage(value); },
          })));
        },
        navigate(target) { navigated.push(target); },
      };
    });
    if (otherDesktop) {
      await setImmediate();
      assert.deepEqual(navigated, []);
      t.mock.timers.tick(1000);
    }
    await pending;
    await nextTick();
    assert.equal(opened.length, 1);
    const url = new URL(opened[0]);
    assert.equal(url.origin + url.pathname + url.search, 'https://mobile.example/?desktop=office');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(url.hash.slice(1))), { thread: data.threadId, account: data.account });
    assert.deepEqual(messages, [{ type: 'codex-open-thread', ...data }]);
    assert.deepEqual(acknowledgements, reused && !otherDesktop ? [true] : []);
    assert.deepEqual(navigated, otherDesktop ? opened : []);
    assert.deepEqual(page.opened, otherDesktop ? [] : [data.threadId]);
  });
}

for (const connected of [true, false]) {
  test(`两台电脑有同名聊天，匹配的后台窗口${connected ? '已登录' : '正在登录'}时确认消息且只打开一次`, async t => {
    const hidden = fixture(t, 'office', 'current', { hidden: true });
    hidden.authenticated.value = connected;
    const events = [];
    const windows = [
      { url: 'https://mobile.example/?desktop=laptop#thread=same-id', postMessage: () => assert.fail('不能向另一台电脑投递'),
        focus: () => assert.fail('不能占用另一台电脑的活动窗口') },
      { url: 'https://mobile.example/?desktop=office#thread=previous',
        async focus() { events.push('focus'); return this; },
        postMessage(message, ports) { events.push('message'); hidden.receive(message, ports); },
        navigate: () => assert.fail('正确窗口已经确认，不能回退刷新') },
    ];
    await clickNotification(windows, { desktop: 'office', account: 'current', threadId: 'same-id' });
    await nextTick();
    assert.deepEqual(events, ['focus', 'message']);
    assert.deepEqual(hidden.opened, connected ? ['same-id'] : []);
    hidden.setHidden(false);
    hidden.authenticated.value = true;
    await setImmediate();
    assert.deepEqual(hidden.opened, ['same-id']);
    assert.equal(hidden.permissions(), 0);
    assert.equal(hidden.calls.length, 0);
  });
}

test('后台首次登录只打开一次通知目标，回前台才核对最新订阅', async t => {
  const f = fixture(t, 'office', 'current', {
    authenticated: false, hidden: true, endpoint: 'https://web.push.apple.com/previous', deferStatus: true,
  });
  f.receive({ type: 'codex-open-thread', desktop: 'office', account: 'current', threadId: 'target' });
  await nextTick();
  assert.deepEqual(f.opened, []);
  f.authenticated.value = true;
  await setImmediate();
  assert.deepEqual(f.opened, ['target']);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.registrationScopes.length, 0);
  assert.equal(f.subscriptionReads(), 0);
  assert.deepEqual(f.calls, []);

  f.setSubscription('https://web.push.apple.com/current');
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.subscriptionReads(), 1);
  assert.deepEqual(f.calls, [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.deepEqual(f.registrationScopes, ['/relay-push/current/office/']);
  assert.equal(f.subscriptionReads(), 2);
  assert.equal(f.calls.length, 1);
  assert.equal(f.permissions(), 0);
  assert.equal(f.register.mock.callCount(), 0);
  assert.deepEqual(f.opened, ['target']);
});

test('同电脑旧账号窗口排在前面时只回退一次，保留后方窗口的聊天，切回匹配账号可重试', async t => {
  const data = { desktop: 'office', account: 'current', threadId: 'same-id' };
  const old = fixture(t, 'office', 'former');
  const reading = fixture(t, 'office', 'current');
  reading.receive({ type: 'codex-open-thread', ...data, threadId: 'reading' });
  await nextTick();
  const other = {
    url: 'https://mobile.example/?desktop=office#thread=reading&account=current',
    focus: () => assert.fail('不应重复聚焦第二个窗口'),
    postMessage: reading.receive,
    navigate: () => assert.fail('不应覆盖后方窗口的聊天'),
  };
  const navigated = [];
  const target = {
    url: 'https://mobile.example/?desktop=office#thread=same-id&account=former',
    async focus() { return this; },
    postMessage: old.receive,
    navigate(url) { navigated.push(url); },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = clickNotification([target, other], data);
  await setImmediate();
  t.mock.timers.tick(999);
  await setImmediate();
  assert.deepEqual(navigated, []);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(old.opened, []);
  assert.deepEqual(reading.opened, ['reading']);
  assert.equal(navigated.length, 1);
  const fallback = new URL(navigated[0]);
  assert.equal(fallback.search, '?desktop=office');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(fallback.hash.slice(1))), { thread: 'same-id', account: 'current' });
  old.dispose();
  t.mock.timers.reset();
  const current = fixture(t, 'office', 'current');
  target.url = fallback.href;
  target.postMessage = current.receive;
  await clickNotification([target, other], data);
  await nextTick();
  assert.deepEqual(current.opened, ['same-id']);
  assert.deepEqual(reading.opened, ['reading']);
  assert.equal(navigated.length, 1);
});

test('同一聊天编号只有通知所属的账号和电脑可以接收并确认', async t => {
  const local = fixture(t);
  const remote = fixture(t, 'office', 'current');
  const acknowledgements = [];
  const send = (page, scope) => page.receive({ type: 'codex-open-thread', threadId: 'same-id', ...scope },
    [{ postMessage: value => acknowledgements.push(value) }]);
  send(remote, { desktop: 'laptop', account: 'current' });
  send(remote, { desktop: 'office', account: 'former' });
  send(remote, {});
  send(local, { desktop: 'office', account: 'current' });
  await nextTick();
  assert.deepEqual(acknowledgements, []);
  assert.deepEqual(remote.opened, []);
  assert.deepEqual(local.opened, []);
  send(remote, { desktop: 'office', account: 'current' });
  await nextTick();
  assert.deepEqual(remote.opened, ['same-id']);
  assert.deepEqual(acknowledgements, [true]);
});

test('首次核对完成前，注册、订阅读取和状态请求三个阶段都不能操作开关', async t => {
  const registration = Promise.withResolvers();
  const f = fixture(t, '', '', {
    endpoint: 'https://web.push.apple.com/existing',
    registrationReady: registration.promise,
    deferStatus: true,
  });
  const subscription = f.deferSubscriptionRead();
  async function checkPending(registrations, reads, requests) {
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.busy.value, true);
    assert.equal(f.error.value, '');
    await f.toggle();
    await f.sendTest();
    assert.equal(f.permissions(), 0);
    assert.equal(f.removed(), 0);
    assert.equal(f.registrationScopes.length, registrations);
    assert.equal(f.subscriptionReads(), reads);
    assert.equal(f.calls.length, requests);
  }
  await checkPending(1, 0, 0);
  f.setHidden(true);
  assert.equal(f.busy.value, false);
  f.setHidden(false);
  f.setHidden(false);
  registration.resolve();
  await setImmediate();
  await checkPending(2, 1, 0);
  f.setHidden(true);
  assert.equal(f.busy.value, false);
  const resumed = f.deferSubscriptionRead();
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  subscription.resolve();
  await setImmediate();
  await checkPending(3, 2, 0);
  resumed.resolve();
  await setImmediate();
  await checkPending(3, 2, 1);
  assert.equal(f.statusWaiters[0].signal.aborted, false);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.subscriptionReads(), 3);
  assert.equal(f.calls.length, 1);
  await f.toggle();
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/unsubscribe']);
  assert.equal(f.removed(), 1);
});

test('首次读取订阅时同页重新登录，迟到的旧订阅不提交给新会话', async t => {
  const f = fixture(t, '', '', { authenticated: false, endpoint: 'https://web.push.apple.com/old', deferStatus: true });
  const previous = f.deferSubscriptionRead();
  f.authenticated.value = true;
  await setImmediate();
  assert.equal(f.subscriptionReads(), 1);
  assert.deepEqual(f.calls, []);

  f.authenticated.value = false;
  f.setSubscription('https://web.push.apple.com/current');
  f.authenticated.value = true;
  await setImmediate();
  assert.equal(f.statusWaiters.length, 1);
  previous.resolve();
  await setImmediate();
  assert.deepEqual(f.calls, [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
  assert.equal(f.statusWaiters[0].signal.aborted, false);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.subscriptionReads(), 3);
  assert.equal(f.permissions(), 0);
});

test('首次核对失败后点击只重查，明确关闭后再点击才请求授权', async t => {
  const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  await setImmediate();
  f.statusWaiters[0].reject(new Error('状态读取失败。'));
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '状态读取失败。');
  const retry = f.toggle();
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.permissions(), 0);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/status']);
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await retry;
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
  await f.toggle();
  assert.equal(f.permissions(), 1);
  assert.equal(f.calls.at(-1)[0], '/api/notifications/subscribe');
});

test('首次收到电脑状态后复查订阅失败，连续点击只重查一次，不采纳未核实的开关值', async t => {
  const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  await setImmediate();
  const reading = f.deferSubscriptionRead();
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 2);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  reading.reject(new Error('无法复查订阅。'));
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '无法复查订阅。');

  const retry = f.toggle();
  await f.toggle();
  await f.sendTest();
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.permissions(), 0);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/status']);
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await retry;
  assert.equal(f.subscriptionReads(), 4);
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
});

async function confirmInitialStatus(f, enabled) {
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled, error: '' });
  await setImmediate();
}

for (const enabled of [true, false]) {
  test(`回前台收到相反状态后复查订阅失败，保留已确认的${enabled ? '开启' : '关闭'}直到下次核实`, async t => {
    const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
    await confirmInitialStatus(f, enabled);
    if (enabled) await f.sendTest();
    const reads = f.subscriptionReads();
    f.setHidden(true);
    f.setHidden(false);
    await setImmediate();
    const reading = f.deferSubscriptionRead();
    const result = { enabled: !enabled, error: enabled ? '' : '系统推送未送达，请发送测试通知检查。' };
    f.statusWaiters[1].resolve(result);
    await setImmediate();
    assert.equal(f.subscriptionReads(), reads + 2);
    assert.equal(f.enabled.value, enabled);
    assert.equal(f.busy.value, false);
    reading.reject(new Error('无法复查订阅。'));
    await setImmediate();
    assert.equal(f.enabled.value, enabled);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '无法复查订阅。');
    assert.equal(f.notice.value, '');

    f.setHidden(true);
    f.setHidden(false);
    f.setHidden(false);
    await setImmediate();
    assert.equal(f.statusWaiters.length, 3);
    f.statusWaiters[2].resolve(result);
    await setImmediate();
    assert.equal(f.subscriptionReads(), reads + 4);
    assert.equal(f.enabled.value, !enabled);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, result.error);
    assert.equal(f.permissions(), 0);
    assert.equal(f.removed(), 0);
  });
}

test('收到状态后复查订阅时隐藏页面，旧读取迟到失败不结束新查询或覆盖提示', async t => {
  const f = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  await setImmediate();
  const reading = f.deferSubscriptionRead();
  f.statusWaiters[0].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 2);
  f.setHidden(true);
  assert.equal(f.statusWaiters[0].signal.aborted, true);
  assert.equal(f.busy.value, false);
  f.setHidden(false);
  await setImmediate();
  reading.reject(new Error('旧订阅复查失败。'));
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  assert.equal(f.error.value, '');
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.statusWaiters.length, 2);
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 4);
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
});

test('本地读取失败不发请求，重查时电脑报告密钥不匹配也要等本地复查通过', async t => {
  const f = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  const initial = f.deferSubscriptionRead();
  await setImmediate();
  initial.reject(new Error('本地订阅读取失败。'));
  await setImmediate();
  assert.equal(f.calls.length, 0);
  assert.equal(f.subscriptionReads(), 1);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '本地订阅读取失败。');

  const retry = f.toggle();
  await setImmediate();
  const reading = f.deferSubscriptionRead();
  const mismatch = Object.assign(new Error('通知订阅不匹配，请重新开启。'), { status: 400 });
  f.statusWaiters[0].reject(mismatch);
  await setImmediate();
  assert.equal(f.subscriptionReads(), 3);
  assert.equal(f.busy.value, true);
  assert.equal(f.enabled.value, undefined);
  reading.reject(new Error('本地复查失败。'));
  await retry;
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '本地复查失败。');
  assert.equal(f.calls.length, 1);

  const confirm = f.toggle();
  f.setHidden(false);
  await setImmediate();
  f.statusWaiters[1].reject(mismatch);
  await confirm;
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, mismatch.message);
  assert.equal(f.subscriptionReads(), 5);
  assert.equal(f.permissions(), 0);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/status']);
});

test('首次核对密钥不匹配后可手动登记当前订阅，连续点击和开启回执丢失不重复提交', async t => {
  const endpoint = 'https://web.push.apple.com/existing';
  const keys = { p256dh: 'current', auth: 'current' };
  const f = fixture(t, '', '', {
    endpoint, keys, deferStatus: true,
    onSubscribe: () => { throw new Error('开启回执丢失。'); },
  });
  await setImmediate();
  const mismatch = Object.assign(new Error('通知订阅不匹配，请重新开启。'), { status: 400 });
  f.statusWaiters[0].reject(mismatch);
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, mismatch.message);
  assert.equal(f.busy.value, false);
  assert.equal(f.permissions(), 0);
  assert.equal(f.calls.length, 1);
  const opening = f.toggle();
  await f.toggle();
  await opening;
  await setImmediate();
  await f.toggle();
  assert.deepEqual(f.calls, [
    ['/api/notifications/status', { subscription: { endpoint, keys } }],
    ['/api/notifications/subscribe', { subscription: { endpoint, keys } }],
    ['/api/notifications/status', { subscription: { endpoint, keys } }],
  ]);
  assert.equal(f.permissions(), 1);
  assert.equal(f.removed(), 0);
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
});

test('首次核对期间换地址只补查新地址，密钥顺序变化不重复查询', async t => {
  const keys = { p256dh: 'key', auth: 'auth' };
  const endpoint = 'https://web.push.apple.com/new';
  const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/old', keys, deferStatus: true });
  await setImmediate();
  f.setSubscription(endpoint, keys);
  f.statusWaiters[0].resolve({ enabled: true, error: '旧地址回执' });
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, true);
  f.setHidden(false);
  await f.toggle();
  f.setSubscription(endpoint, { auth: 'auth', p256dh: 'key' });
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.permissions(), 0);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/status']);
  assert.deepEqual(f.calls[1][1], { subscription: { endpoint, keys } });
});

async function startForegroundCheck(f) {
  await confirmInitialStatus(f, true);
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  return f.statusWaiters[1];
}

test('电脑状态在途时本地订阅消失，丢弃旧回执且不向电脑补查空订阅', async t => {
  const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  const previous = await startForegroundCheck(f);
  f.setSubscription(null);
  previous.resolve({ enabled: true, error: '旧订阅投递失败。' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.subscriptionReads(), 4);
  assert.equal(f.calls.length, 2);
  assert.equal(f.permissions(), 0);
  assert.equal(f.removed(), 0);
});

test('前台复查未完时发送测试通知，旧复查迟到不能清除本次失败或打断补查', async t => {
  const f = fixture(t, 'office', 'current', {
    endpoint: 'https://web.push.apple.com/existing', deferStatus: true,
    onTest: () => { throw new Error('本次测试失败。'); },
  });
  const previous = await startForegroundCheck(f);
  const reading = f.deferSubscriptionRead();
  previous.resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 4);
  await f.sendTest();
  await setImmediate();
  assert.equal(previous.signal.aborted, true);
  assert.equal(f.error.value, '本次测试失败。');
  reading.resolve();
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '本次测试失败。');
  f.setHidden(false);
  await setImmediate();
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/status', '/api/notifications/status', '/api/notifications/test', '/api/notifications/status',
  ]);
  f.statusWaiters[2].resolve({ enabled: true, error: '电脑报告投递失败。' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '电脑报告投递失败。');
  assert.equal(f.notice.value, '');
});

test('前台发现密钥变化立即隔离旧状态，连续换密钥最多补查一次，再点击只重查', async t => {
  const endpoint = 'https://web.push.apple.com/existing';
  const f = fixture(t, '', '', { endpoint, keys: { p256dh: 'a', auth: 'a' }, deferStatus: true });
  await confirmInitialStatus(f, true);
  await f.sendTest();
  assert.equal(f.notice.value, '测试通知已发送。');
  f.setHidden(true);
  f.setSubscription(endpoint, { p256dh: 'a', auth: 'b' });
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.notice.value, '');
  assert.equal(f.busy.value, true);
  f.setSubscription(endpoint, { p256dh: 'b', auth: 'b' });
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  f.setSubscription(endpoint, { p256dh: 'c', auth: 'b' });
  f.statusWaiters[2].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.statusWaiters.length, 3);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.match(f.error.value, /订阅已变化/);
  const retry = f.toggle();
  await setImmediate();
  assert.deepEqual(f.calls.at(-1), ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]);
  f.statusWaiters[3].resolve({ enabled: false, error: '' });
  await retry;
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.permissions(), 0);
  assert.equal(f.calls.length, 5);
});

for (const action of ['toggle', 'sendTest']) {
  test(`手动 ${action} 前浏览器替换订阅，只核对新订阅且不沿用旧操作`, async t => {
    const endpoint = 'https://web.push.apple.com/existing';
    const f = fixture(t, '', '', { endpoint, keys: { p256dh: 'a', auth: 'a' }, deferStatus: true });
    await confirmInitialStatus(f, true);
    f.setSubscription(endpoint, { p256dh: 'b', auth: 'a' });
    const actionResult = f[action]();
    await setImmediate();
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(f.subscriptionReads(), 3);
    assert.equal(f.busy.value, true);
    await f.toggle();
    await f.sendTest();
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/status']);
    assert.deepEqual(f.calls[1][1], { subscription: f.getSubscription().toJSON() });
    f.statusWaiters[1].reject(Object.assign(new Error('其他参数错误。'), { status: 400 }));
    await actionResult;
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(f.subscriptionReads(), 4);
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.error.value, '其他参数错误。');
    assert.equal(f.busy.value, false);
    assert.equal(f.removed(), 0);
    assert.equal(f.permissions(), 0);
  });
}

test('手动测试发现新订阅后密钥再变只补查一次，补查期间订阅清空则丢弃旧提示', async t => {
  const endpoint = 'https://web.push.apple.com/existing';
  const f = fixture(t, '', '', { endpoint, keys: { p256dh: 'a', auth: 'a' }, deferStatus: true });
  await confirmInitialStatus(f, true);
  f.setSubscription(endpoint, { p256dh: 'b', auth: 'a' });
  const first = f.getSubscription().toJSON();
  const action = f.sendTest();
  await setImmediate();
  assert.equal(f.subscriptionReads(), 3);
  f.setSubscription(endpoint, { p256dh: 'b', auth: 'b' });
  f.statusWaiters[1].resolve({ enabled: true, error: '旧密钥投递失败。' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 4);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  assert.equal(f.error.value, '');
  assert.deepEqual(f.calls.slice(1), [
    ['/api/notifications/status', { subscription: first }],
    ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }],
  ]);

  f.setSubscription(null);
  f.statusWaiters[2].resolve({ enabled: true, error: '已清空订阅的错误。' });
  await action;
  assert.equal(f.registrationScopes.length, 2);
  assert.equal(f.subscriptionReads(), 5);
  assert.equal(f.calls.length, 3);
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.notice.value, '');
});

test('手动读取期间隐藏，回到前台重新读取最新订阅，不向电脑发送后台发现的中间订阅', async t => {
  const f = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/original', deferStatus: true });
  await confirmInitialStatus(f, true);
  f.setSubscription('https://web.push.apple.com/intermediate');
  const reading = f.deferSubscriptionRead();
  const action = f.sendTest();
  await setImmediate();
  f.setHidden(true);
  f.setSubscription('https://web.push.apple.com/current');
  reading.resolve();
  await action;
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.subscriptionReads(), 3);

  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.registrationScopes.length, 3);
  assert.equal(f.subscriptionReads(), 4);
  assert.deepEqual(f.calls.slice(1), [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
});

test('用本轮读数核对新密钥时重登，旧状态迟到不复查旧订阅或打断新登录', async t => {
  const endpoint = 'https://web.push.apple.com/existing';
  const f = fixture(t, 'office', 'current', { endpoint, keys: { p256dh: 'key', auth: 'a' }, deferStatus: true });
  await confirmInitialStatus(f, true);
  f.setSubscription(endpoint, { p256dh: 'key', auth: 'b' });
  const action = f.sendTest();
  await setImmediate();
  assert.equal(f.subscriptionReads(), 3);
  assert.deepEqual(f.calls[1], ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]);
  f.authenticated.value = false;
  f.setSubscription(endpoint, { p256dh: 'key', auth: 'c' });
  f.authenticated.value = true;
  await setImmediate();
  assert.equal(f.statusWaiters[1].signal.aborted, true);
  assert.deepEqual(f.calls[2], ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]);
  f.statusWaiters[1].resolve({ enabled: false, error: '旧登录错误。' });
  await action;
  assert.equal(f.subscriptionReads(), 4);
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  assert.equal(f.error.value, '');
  f.statusWaiters[2].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.subscriptionReads(), 5);
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.calls.length, 3);
});

// 先确认初始开关，再停在电脑收到本次操作、回执尚未返回的时刻。
async function startPendingAction(t, operation, desktop = '', account = '') {
  const delivery = Promise.withResolvers();
  const page = fixture(t, desktop, account, {
    endpoint: 'https://web.push.apple.com/existing', deferStatus: true,
    onSubscribe: () => delivery.promise, onUnsubscribe: () => delivery.promise, onTest: () => delivery.promise,
  });
  await confirmInitialStatus(page, operation !== 'subscribe');
  const action = operation === 'test' ? page.sendTest() : page.toggle();
  await setImmediate();
  assert.equal(page.calls.at(-1)[0], '/api/notifications/' + operation);
  return { page, action, delivery };
}

for (const operation of ['subscribe', 'unsubscribe', 'test']) {
  test(`${operation} 在途时更换地址并回前台，成功回执只触发一次新地址核对`, async t => {
    const { page: f, action, delivery } = await startPendingAction(t, operation);
    f.setHidden(true);
    f.setSubscription('https://web.push.apple.com/new');
    f.setHidden(false);
    assert.equal(f.statusWaiters.length, 1);
    delivery.resolve();
    await action;
    await setImmediate();
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.busy.value, true);
    assert.equal(f.notice.value, '');
    assert.equal(f.removed(), 0);
    assert.equal(f.calls.length, 3);
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(f.subscriptionReads(), 4);
    assert.deepEqual(f.calls[2], ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]);
    f.statusWaiters[1].resolve({ enabled: false, error: '' });
    await setImmediate();
    assert.equal(f.subscriptionReads(), 5);
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
  });

  test(`${operation} 回执前浏览器清空订阅，前台复查后直接关闭，不重复读取`, async t => {
    const { page: f, action, delivery } = await startPendingAction(t, operation);
    f.setHidden(true);
    f.setSubscription(null);
    f.setHidden(false);
    delivery.resolve();
    await action;
    await setImmediate();
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(f.subscriptionReads(), 4);
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/' + operation]);
    assert.equal(f.removed(), 0);
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
  });
}

test('测试通知回执在后台确认订阅消失，回前台仍重新核对新订阅', async t => {
  const { page: f, action, delivery } = await startPendingAction(t, 'test');
  f.setHidden(true);
  f.setSubscription(null);
  delivery.resolve();
  await action;
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.notice.value, '');

  f.setSubscription('https://web.push.apple.com/replacement');
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2], ['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]);
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.notice.value, '');
});

for (const operation of ['subscribe', 'unsubscribe', 'test']) {
  test(`${operation} 成功后复查浏览器订阅异常，只补查状态且不重复操作`, async t => {
    const { page: f, action, delivery } = await startPendingAction(t, operation, 'office', 'current');
    const original = f.getSubscription();
    const confirmation = f.deferSubscriptionRead();
    delivery.resolve();
    await setImmediate();
    const reading = f.deferSubscriptionRead();
    confirmation.reject(new Error('无法复查当前订阅。'));
    await action;
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.busy.value, true);
    assert.equal(f.error.value, '无法复查当前订阅。');
    assert.equal(f.notice.value, '');
    reading.resolve();
    await setImmediate();
    await f.toggle();
    await f.sendTest();
    assert.equal(f.busy.value, true);
    assert.equal(f.permissions(), operation === 'subscribe' ? 1 : 0);
    assert.deepEqual(f.calls.map(([url]) => url), [
      '/api/notifications/status', '/api/notifications/' + operation, '/api/notifications/status',
    ]);
    assert.deepEqual(f.calls[2][1], { subscription: original.toJSON() });
    f.statusWaiters[1].resolve({ enabled: operation !== 'unsubscribe', error: '' });
    await setImmediate();
    assert.equal(f.enabled.value, operation !== 'unsubscribe');
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
    assert.equal(f.removed(), 0);
    if (operation === 'unsubscribe') {
      await f.toggle();
      assert.equal(f.enabled.value, true);
      assert.equal(f.permissions(), 1);
      assert.equal(f.calls.length, 4);
      assert.deepEqual(f.calls[3], ['/api/notifications/subscribe', { subscription: original.toJSON() }]);
    }
    assert.equal(f.getSubscription(), original);
  });
}

test('电脑确认关闭后在后台复查失败，回前台只补查一次，再失败可手动核对并复用原订阅', async t => {
  const { page: f, action: closing, delivery } = await startPendingAction(t, 'unsubscribe');
  const original = f.getSubscription();
  const confirmation = f.deferSubscriptionRead();
  delivery.resolve();
  await setImmediate();
  const reads = f.subscriptionReads();
  f.setHidden(true);
  confirmation.reject(new Error('复查失败。'));
  await closing;
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '复查失败。');
  assert.equal(f.subscriptionReads(), reads);
  const reading = f.deferSubscriptionRead();
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.subscriptionReads(), reads + 1);
  reading.reject(new Error('补查失败。'));
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '补查失败。');
  const retry = f.toggle();
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.permissions(), 0);
  assert.equal(f.removed(), 0);
  assert.equal(f.calls.at(-1)[0], '/api/notifications/status');
  f.statusWaiters[1].resolve({ enabled: false, error: '' });
  await retry;
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.permissions(), 1);
  assert.equal(f.getSubscription(), original);
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/status', '/api/notifications/unsubscribe', '/api/notifications/status', '/api/notifications/subscribe',
  ]);
});

test('回到前台只补一次状态核对，电脑通知使用账号和电脑隔离的注册作用域', async t => {
  const f = fixture(t, 'office', 'current', {
    endpoint: 'https://web.push.apple.com/existing',
    deferStatus: true,
  });
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 1);
  assert.deepEqual(f.registrationScopes, ['/relay-push/current/office/']);
  f.setHidden(true);
  assert.equal(f.statusWaiters.at(-1).signal.aborted, true);
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  f.statusWaiters[0].resolve({ enabled: false, error: '旧状态迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, true);
  assert.equal(f.subscriptionReads(), 2);
  f.statusWaiters[1].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.busy.value, false);
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  f.dispose();
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
});

test('直连根注册未就绪时点击只核对，已有活动 Worker 时开启通知无需等待新版激活', async t => {
  const options = { registration: undefined };
  const f = fixture(t, '', '', options);
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.match(f.error.value, /正在准备通知/);
  const installing = Object.assign(new EventTarget(), { state: 'installing' });
  options.registration = { ...f.registered, active: null, installing };
  await f.toggle();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.subscriptionReads(), 0);
  assert.equal(f.permissions(), 0);
  assert.equal(getEventListeners(installing, 'statechange').length, 0);
  assert.deepEqual(f.calls, []);
  f.setHidden(true);
  const waiting = Object.assign(new EventTarget(), { state: 'installed' });
  options.registration = { ...f.registered, waiting };
  f.setHidden(false);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.subscriptionReads(), 1);
  assert.equal(f.permissions(), 0);
  const opening = f.toggle();
  await setImmediate();
  assert.equal(getEventListeners(waiting, 'statechange').length, 0);
  assert.equal(f.enabled.value, true);
  await opening;
  assert.deepEqual(f.registrationScopes, [undefined, undefined, undefined, undefined]);
  assert.equal(f.register.mock.callCount(), 0);
  assert.equal(f.permissions(), 1);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
  assert.equal(f.busy.value, false);
});

for (const scope of [undefined, '/', '/relay-push/current/', '/relay-push/other/office/']) {
  test(`云端查询返回 ${scope ?? '空注册'}，只在手动开启时为当前账号和电脑注册`, async t => {
    const read = t.mock.fn();
    const registration = scope && { scope: 'https://mobile.example' + scope, active: true, pushManager: { getSubscription: read } };
    const f = fixture(t, 'office', 'current', { registration });
    await setImmediate();
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.register.mock.callCount(), 0);
    assert.equal(f.permissions(), 0);
    assert.equal(f.subscriptionReads(), 0);
    assert.deepEqual(f.calls, []);
    await f.toggle();
    const target = '/relay-push/current/office/';
    assert.deepEqual(f.registrationScopes, [target, target]);
    assert.equal(f.register.mock.callCount(), 1);
    assert.deepEqual(f.register.mock.calls[0].arguments, ['/sw.js', { scope: target }]);
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
    assert.equal(f.enabled.value, true);
    assert.equal(f.error.value, '');
  });
}

test('同账号同页换机只保留新电脑的可见性监听，根注册换回专属注册后只核对一次', async t => {
  const old = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/office', deferStatus: true });
  const visibilityListeners = () => getEventListeners(old.document, 'visibilitychange').length;
  await confirmInitialStatus(old, true);
  assert.equal(visibilityListeners(), 1);
  old.dispose();
  assert.equal(visibilityListeners(), 0);

  const readRoot = t.mock.fn();
  const options = {
    document: old.document,
    registration: { scope: 'https://mobile.example/', active: true, pushManager: { getSubscription: readRoot } },
    endpoint: 'https://web.push.apple.com/laptop', deferStatus: true,
  };
  const current = fixture(t, 'laptop', 'current', options);
  await setImmediate();
  assert.equal(visibilityListeners(), 1);
  assert.equal(current.enabled.value, false);
  assert.equal(current.busy.value, false);
  assert.equal(current.subscriptionReads(), 0);
  assert.deepEqual(current.calls, []);

  current.setHidden(true);
  options.registration = current.registered;
  current.setHidden(false);
  current.setHidden(false);
  await setImmediate();
  assert.equal(current.enabled.value, undefined);
  assert.equal(current.busy.value, true);
  assert.equal(current.subscriptionReads(), 1);
  assert.deepEqual(current.calls, [['/api/notifications/status', { subscription: current.getSubscription().toJSON() }]]);
  current.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  const scope = '/relay-push/current/laptop/';
  assert.deepEqual(current.registrationScopes, [scope, scope]);
  assert.equal(readRoot.mock.callCount(), 0);
  assert.equal(current.register.mock.callCount(), 0);
  assert.equal(current.permissions(), 0);
  assert.equal(current.subscriptionReads(), 2);
  assert.equal(current.calls.length, 1);
  assert.equal(current.enabled.value, true);
  assert.equal(current.busy.value, false);
  assert.equal(old.calls.length, 1);
  assert.equal(old.enabled.value, true);
  current.dispose();
  assert.equal(visibilityListeners(), 0);
});

test('专属注册读取失败只重查，创建被拒后保留提示，手动重试不借用根订阅', async t => {
  const lookup = Promise.withResolvers();
  const read = t.mock.fn();
  const options = {
    registrationReady: lookup.promise,
    registration: { scope: 'https://mobile.example/', active: true, pushManager: { getSubscription: read } },
  };
  const f = fixture(t, 'office', 'current', options);
  lookup.reject(new Error('无法读取通知注册。'));
  await setImmediate();
  assert.equal(f.enabled.value, undefined);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '无法读取通知注册。');
  options.registrationReady = undefined;
  await f.toggle();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.permissions(), 0);
  assert.equal(f.register.mock.callCount(), 0);
  f.register.mock.mockImplementationOnce(async () => { throw new Error('无法创建通知注册。'); });
  await f.toggle();
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '无法创建通知注册。');
  assert.equal(f.register.mock.callCount(), 1);
  assert.equal(f.permissions(), 1);
  assert.deepEqual(f.calls, []);
  await f.toggle();
  assert.equal(f.register.mock.callCount(), 2);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
});

for (const action of ['toggle', 'sendTest']) {
  test(`云端 ${action} 时只剩根作用域，不读根订阅或重建已消失的专属注册`, async t => {
    const options = { endpoint: 'https://web.push.apple.com/current', statusResult: { enabled: true, error: '' } };
    const f = fixture(t, 'office', 'current', options);
    await setImmediate();
    assert.equal(f.enabled.value, true);
    const read = t.mock.fn();
    options.registration = { scope: 'https://mobile.example/', active: true, pushManager: { getSubscription: read } };
    await f[action]();
    await setImmediate();
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, action === 'sendTest' ? '订阅已失效，请重新开启通知。' : '');
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(f.register.mock.callCount(), 0);
    assert.equal(f.removed(), 0);
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status']);
  });
}

for (const result of ['激活', '超时', '失效']) {
  test(`等待专属注册${result}后释放监听，只有激活成功才订阅，失败可手动重试`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const options = { registration: undefined };
    const f = fixture(t, 'office', 'current', options);
    await setImmediate();
    const worker = Object.assign(new EventTarget(), { state: 'installed' });
    Object.assign(f.registered, { active: null, waiting: worker });
    const opening = f.toggle();
    await setImmediate();
    options.registration = f.registered;
    f.setHidden(true);
    f.setHidden(false);
    await f.toggle();
    t.mock.timers.tick(4_999);
    await setImmediate();
    assert.equal(f.busy.value, true);
    assert.equal(f.permissions(), 1);
    assert.equal(f.registrationScopes.length, 2);
    assert.equal(getEventListeners(worker, 'statechange').length, 1);
    assert.equal(f.subscriptionReads(), 0);
    assert.deepEqual(f.calls, []);
    if (result === '超时') {
      t.mock.timers.tick(1);
    } else {
      worker.state = result === '激活' ? 'activated' : 'redundant';
      f.registered.waiting = null;
      if (result === '激活') f.registered.active = worker;
      worker.dispatchEvent(new Event('statechange'));
    }
    await opening;
    assert.equal(getEventListeners(worker, 'statechange').length, 0);
    assert.equal(f.busy.value, false);
    if (result !== '激活') {
      assert.equal(f.enabled.value, false);
      assert.match(f.error.value, /正在准备通知/);
      assert.equal(f.subscriptionReads(), 0);
      assert.deepEqual(f.calls, []);
      if (result === '失效') options.registration = undefined;
      Object.assign(f.registered, { waiting: null, active: true });
      await f.toggle();
    }
    assert.equal(f.register.mock.callCount(), result === '失效' ? 2 : 1);
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
  });
}

for (const stage of ['注册返回前', '等待激活时']) {
  for (const transition of ['重登', '卸载']) {
    test(`云端开启通知在${stage}${transition}，旧注册不再监听激活或读取订阅`, async t => {
      const options = { registration: undefined, deferStatus: true };
      const f = fixture(t, 'office', 'current', options);
      await setImmediate();
      const worker = Object.assign(new EventTarget(), { state: 'installing' });
      const pending = { ...f.registered, active: null, installing: worker };
      const registration = Promise.withResolvers();
      f.register.mock.mockImplementationOnce(() => registration.promise);
      const settled = t.mock.fn();
      const opening = f.toggle().then(settled);
      if (stage === '等待激活时') registration.resolve(pending);
      await setImmediate();
      assert.equal(f.register.mock.callCount(), 1);
      assert.equal(f.busy.value, true);
      assert.equal(getEventListeners(worker, 'statechange').length, stage === '等待激活时' ? 1 : 0);
      if (transition === '重登') {
        f.authenticated.value = false;
        options.registration = f.registered;
        f.setSubscription('https://web.push.apple.com/new-login');
        f.authenticated.value = true;
      } else {
        f.dispose();
      }
      if (stage === '注册返回前') registration.resolve(pending);
      await setImmediate();
      assert.equal(getEventListeners(worker, 'statechange').length, 0);
      assert.equal(settled.mock.callCount(), 1);
      pending.active = worker;
      worker.state = 'activated';
      worker.dispatchEvent(new Event('statechange'));
      await opening;
      assert.equal(f.error.value, '');
      assert.equal(f.permissions(), 1);
      if (transition === '重登') {
        assert.equal(f.subscriptionReads(), 1);
        assert.deepEqual(f.calls, [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
        assert.equal(f.enabled.value, undefined);
        assert.equal(f.busy.value, true);
        assert.equal(f.statusWaiters[0].signal.aborted, false);
        f.statusWaiters[0].resolve({ enabled: true, error: '' });
        await setImmediate();
        assert.equal(f.enabled.value, true);
      } else {
        assert.equal(f.subscriptionReads(), 0);
        assert.deepEqual(f.calls, []);
        assert.equal(f.enabled.value, false);
      }
      assert.equal(f.busy.value, false);
    });
  }
}

test('确认关闭后回到前台仍可手动开启，迟到的关闭结果不会覆盖新订阅', async t => {
  const f = fixture(t, '', '', {
    endpoint: 'https://web.push.apple.com/existing',
    deferStatus: true,
  });
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled: false, error: '' });
  await setImmediate();
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  assert.equal(f.statusWaiters[1].signal.aborted, true);
  f.statusWaiters[1].resolve({ enabled: false, error: '旧状态迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
});

test('退出登录清理全局开关，未登录不会发起订阅', async t => {
  const f = fixture(t);
  await setImmediate();
  await f.toggle();
  f.authenticated.value = false;
  await nextTick();
  assert.equal(f.enabled.value, false);
  const count = f.calls.length;
  await f.toggle();
  assert.equal(f.calls.length, count);
});

test('开启通知等待公钥时注销，不创建本地订阅或向电脑提交订阅', async t => {
  const key = Promise.withResolvers();
  const f = fixture(t, '', '', { keyResponse: key.promise });
  await setImmediate();
  const opening = f.toggle();
  await setImmediate();
  assert.equal(f.calls.at(-1)[0], '/api/notifications/key');
  f.authenticated.value = false;
  key.resolve({ publicKey: 'AA' });
  await opening;
  assert.equal(f.getSubscription(), null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
});

test('退订后本地订阅已消失，重新开启时公钥获取失败，回到前台保留新错误', async t => {
  const key = Promise.withResolvers();
  const options = { endpoint: 'https://web.push.apple.com/old', statusResult: { enabled: true, error: '' }, keyResponse: key.promise };
  const f = fixture(t, 'office', 'current', options);
  await setImmediate();
  t.mock.method(f.getSubscription(), 'unsubscribe', async () => { f.setSubscription(null); return false; });
  await f.toggle();
  const opening = f.toggle();
  await setImmediate();
  assert.equal(f.calls.at(-1)[0], '/api/notifications/key');
  key.reject(new Error('公钥获取失败。'));
  await opening;
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, false);
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '公钥获取失败。');
  assert.equal(f.getSubscription(), null);
  options.keyResponse = undefined;
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/status', '/api/notifications/unsubscribe', '/api/notifications/key',
    '/api/notifications/key', '/api/notifications/subscribe',
  ]);
});

test('浏览器创建订阅失败时不向电脑登记，切回前台不自动重试，手动重试只提交成功的订阅', async t => {
  const f = fixture(t, 'office', 'current');
  const creation = Promise.withResolvers();
  const create = t.mock.method(f.registered.pushManager, 'subscribe');
  create.mock.mockImplementationOnce(() => creation.promise);
  await setImmediate();
  const opening = f.toggle();
  await setImmediate();
  assert.equal(create.mock.callCount(), 1);
  assert.equal(f.busy.value, true);
  await f.toggle();
  creation.reject(new Error('浏览器无法创建订阅。'));
  await opening;
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.getSubscription(), null);
  assert.equal(f.busy.value, false);
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '浏览器无法创建订阅。');
  assert.equal(f.permissions(), 1);
  assert.deepEqual(f.calls, [['/api/notifications/key', null]]);
  await f.toggle();
  assert.equal(create.mock.callCount(), 2);
  assert.equal(f.permissions(), 2);
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '');
  assert.deepEqual(f.calls, [
    ['/api/notifications/key', null], ['/api/notifications/key', null],
    ['/api/notifications/subscribe', { subscription: f.getSubscription().toJSON() }],
  ]);
});

for (const transition of ['重登', '卸载']) {
  test(`浏览器完成本地订阅前${transition}，旧操作不再登记或清理订阅`, async t => {
    const f = fixture(t, 'office', 'current', { deferStatus: true });
    const creation = Promise.withResolvers();
    const create = t.mock.method(f.registered.pushManager, 'subscribe', () => creation.promise);
    await setImmediate();
    const opening = f.toggle();
    await setImmediate();
    assert.equal(create.mock.callCount(), 1);
    if (transition === '重登') f.authenticated.value = false;
    else f.dispose();
    f.setSubscription('https://web.push.apple.com/local');
    const local = f.getSubscription();
    if (transition === '重登') f.authenticated.value = true;
    await setImmediate();
    creation.resolve(local);
    await opening;
    assert.equal(f.getSubscription(), local);
    assert.equal(f.removed(), 0);
    assert.equal(f.permissions(), 1);
    assert.equal(f.error.value, '');
    if (transition === '重登') {
      assert.equal(f.busy.value, true);
      assert.equal(f.enabled.value, undefined);
      assert.deepEqual(f.calls, [
        ['/api/notifications/key', null], ['/api/notifications/status', { subscription: local.toJSON() }],
      ]);
      f.statusWaiters[0].resolve({ enabled: false, error: '' });
      await setImmediate();
      await f.toggle();
      assert.equal(f.enabled.value, true);
      assert.equal(create.mock.callCount(), 1);
      assert.equal(f.calls.length, 3);
      assert.deepEqual(f.calls[2], ['/api/notifications/subscribe', { subscription: local.toJSON() }]);
    } else {
      assert.deepEqual(f.calls, [['/api/notifications/key', null]]);
    }
    assert.equal(f.busy.value, false);
  });
}

test('关闭通知读取订阅时注销，旧结果不会反向开启或继续退订', async t => {
  const f = fixture(t);
  await setImmediate();
  await f.toggle();
  const count = f.calls.length;
  const read = f.deferSubscriptionRead();
  const closing = f.toggle();
  await setImmediate();
  assert.equal(f.busy.value, true);
  f.authenticated.value = false;
  await nextTick();
  assert.equal(f.busy.value, false);
  read.resolve();
  await closing;
  assert.equal(f.calls.length, count);
  assert.equal(f.permissions(), 1);
  assert.equal(f.removed(), 0);
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
});

for (const outcome of ['成功', '失败']) {
  test(`同一实例重新登录后旧关闭读取${outcome}，不影响新登录的测试通知`, async t => {
    const delivery = Promise.withResolvers();
    const f = fixture(t, '', '', {
      endpoint: 'https://web.push.apple.com/existing',
      statusResult: { enabled: true, error: '' },
      onTest: () => delivery.promise,
    });
    await setImmediate();
    const read = f.deferSubscriptionRead();
    const closing = f.toggle();
    await setImmediate();
    f.authenticated.value = false;
    await nextTick();
    f.authenticated.value = true;
    await setImmediate();
    const sending = f.sendTest();
    await setImmediate();
    assert.equal(f.calls.at(-1)[0], '/api/notifications/test');
    if (outcome === '成功') read.resolve();
    else read.reject(new Error('旧登录订阅读取失败。'));
    await closing;
    await setImmediate();
    assert.deepEqual(f.calls.map(([url]) => url), [
      '/api/notifications/status', '/api/notifications/status', '/api/notifications/test',
    ]);
    assert.equal(f.removed(), 0);
    assert.equal(f.error.value, '');
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, true);
    delivery.resolve();
    await sending;
    assert.equal(f.notice.value, '测试通知已发送。');
    assert.equal(f.busy.value, false);
  });
}

test('关闭请求已发出后重新登录，迟到的成功回执不移除本地订阅', async t => {
  const unsubscribe = Promise.withResolvers();
  const f = fixture(t, '', '', {
    endpoint: 'https://web.push.apple.com/existing',
    statusResult: { enabled: true, error: '' },
    onUnsubscribe: () => unsubscribe.promise,
  });
  await setImmediate();
  const closing = f.toggle();
  await setImmediate();
  assert.equal(f.calls.at(-1)[0], '/api/notifications/unsubscribe');
  f.authenticated.value = false;
  f.authenticated.value = true;
  await setImmediate();
  unsubscribe.resolve();
  await closing;
  assert.equal(f.removed(), 0);
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
});

for (const operation of ['subscribe', 'unsubscribe', 'test']) {
  for (const { stage, switchDesktop, afterResponse, readFailed } of [
    { stage: '请求发出后同页重登' },
    { stage: '请求发出后卸载切换电脑', switchDesktop: true },
    { stage: '回执后复查浏览器订阅时重登', afterResponse: true },
    { stage: '重登后旧操作才收到订阅复查错误', afterResponse: true, readFailed: true },
  ]) {
    test(`${operation} ${stage}，旧结果不干扰新登录核对`, async t => {
      const { page: old, action, delivery } = await startPendingAction(t, operation, 'office', 'current');
      const endpoint = old.getSubscription().endpoint;
      let confirmation;
      if (afterResponse) {
        const before = old.subscriptionReads();
        confirmation = old.deferSubscriptionRead();
        delivery.resolve();
        await setImmediate();
        assert.equal(old.subscriptionReads(), before + 1);
        assert.equal(old.busy.value, true);
      }
      let current = old;
      if (switchDesktop) {
        old.dispose();
        current = fixture(t, 'laptop', 'current', { endpoint, deferStatus: true });
      } else {
        old.authenticated.value = false;
        old.authenticated.value = true;
      }
      await setImmediate();
      const pending = current.statusWaiters.at(-1);
      const reads = old.subscriptionReads();
      if (readFailed) confirmation.reject(new Error('旧登录复查失败。'));
      else if (confirmation) confirmation.resolve();
      else if (operation === 'test' && switchDesktop) delivery.reject(new Error('旧电脑测试失败。'));
      else delivery.resolve();
      await action;
      await setImmediate();
      assert.equal(old.removed(), 0);
      assert.equal(old.subscriptionReads(), reads);
      assert.equal(old.error.value, '');
      assert.equal(old.notice.value, '');
      assert.equal(old.calls.length, switchDesktop ? 2 : 3);
      if (switchDesktop) {
        assert.equal(old.busy.value, false);
        assert.equal(old.enabled.value, operation !== 'subscribe');
        assert.deepEqual(current.registrationScopes, ['/relay-push/current/laptop/']);
      }
      assert.equal(pending.signal.aborted, false);
      assert.equal(current.enabled.value, undefined);
      assert.equal(current.busy.value, true);
      assert.equal(current.notice.value, '');
      assert.equal(current.error.value, '');
      pending.resolve({ enabled: true, error: '' });
      await setImmediate();
      assert.equal(current.enabled.value, true);
      assert.equal(current.busy.value, false);
      assert.equal(current.calls.length, switchDesktop ? 1 : 3);
    });
  }
}

test('测试通知等待订阅读取时卸载，不再提交测试或写回提示', async t => {
  const f = fixture(t);
  await setImmediate();
  await f.toggle();
  const read = f.deferSubscriptionRead();
  const sending = f.sendTest();
  await setImmediate();
  f.dispose();
  read.resolve();
  await sending;
  assert.equal(f.calls.some(([url]) => url.endsWith('/test')), false);
  assert.equal(f.notice.value, '');
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
});

test('通知点击打开指定对话，多次点击同一对话仍可定位，销毁后移除监听', async t => {
  const f = fixture(t);
  const acknowledgements = [];
  f.receive({ type: 'codex-open-thread', threadId: 'not-the-previous-chat' }, [{ postMessage: value => acknowledgements.push(value) }]);
  await nextTick();
  f.receive({ type: 'codex-open-thread', threadId: 'not-the-previous-chat' });
  await nextTick();
  assert.deepEqual(f.opened, ['not-the-previous-chat', 'not-the-previous-chat']);
  assert.deepEqual(acknowledgements, [true]);
  f.receive({ type: 'other-event', threadId: 'ignore' });
  f.receive({ type: 'codex-open-thread', threadId: null });
  await nextTick();
  assert.equal(f.opened.length, 2);
  f.dispose();
  assert.equal(f.listeners.has('message'), false);
});

test('通知已确认但尚未导航时同页退出并重登，不打开旧登录的目标', async t => {
  const f = fixture(t, 'office', 'current');
  const acknowledgements = [];
  const message = { type: 'codex-open-thread', desktop: 'office', account: 'current', threadId: 'same-id' };
  f.receive(message, [{ postMessage: value => acknowledgements.push(value) }]);
  assert.deepEqual(acknowledgements, [true]);
  f.authenticated.value = false;
  f.authenticated.value = true;
  await nextTick();
  assert.deepEqual(f.opened, []);
  f.receive(message);
  await nextTick();
  assert.deepEqual(f.opened, ['same-id']);
});

test('登录前同页换机，旧电脑的迟到通知不覆盖新电脑已确认的目标', async t => {
  const old = fixture(t, 'office', 'current', { authenticated: false });
  const message = { type: 'codex-open-thread', desktop: 'office', account: 'current', threadId: 'office-chat' };
  const acknowledgements = [];
  const ports = [{ postMessage: value => acknowledgements.push(value) }];
  old.receive(message, ports);
  await nextTick();
  assert.deepEqual(acknowledgements, [true]);
  assert.deepEqual(old.opened, []);
  assert.equal(old.busy.value, false);
  old.dispose();

  const registration = Promise.withResolvers();
  const current = fixture(t, 'laptop', 'current', {
    document: old.document, authenticated: false, registrationReady: registration.promise,
  });
  current.receive({ ...message, desktop: 'laptop', threadId: 'laptop-chat' }, ports);
  await nextTick();
  assert.deepEqual(acknowledgements, [true, true]);
  current.receive({ ...message, threadId: 'late-office-chat' }, ports);
  await nextTick();
  assert.deepEqual(current.opened, []);
  assert.deepEqual(current.registrationScopes, []);

  current.authenticated.value = true;
  await nextTick();
  assert.deepEqual(current.registrationScopes, ['/relay-push/current/laptop/']);
  assert.equal(current.busy.value, true);
  assert.deepEqual(current.opened, ['laptop-chat']);
  registration.resolve();
  await setImmediate();
  assert.deepEqual(acknowledgements, [true, true]);
  assert.deepEqual(old.registrationScopes, []);
  assert.deepEqual(old.opened, []);
  assert.deepEqual(current.opened, ['laptop-chat']);
  assert.equal(current.busy.value, false);
  assert.deepEqual(current.calls, []);
});

test('首次登录前不查询订阅，恢复地址后立即打开最新通知目标，不等状态回执', async t => {
  const f = fixture(t, '', '', { authenticated: false, endpoint: 'https://web.push.apple.com/existing', deferStatus: true });
  f.setHidden(true);
  f.setHidden(false);
  await f.toggle();
  await f.sendTest();
  f.receive({ type: 'codex-open-thread', threadId: 'first-notice' });
  await nextTick();
  f.receive({ type: 'codex-open-thread', threadId: 'latest-notice' });
  await nextTick();
  assert.deepEqual(f.opened, []);
  assert.equal(f.permissions(), 0);
  assert.equal(f.registrationScopes.length, 0);
  assert.equal(f.subscriptionReads(), 0);
  assert.deepEqual(f.calls, []);
  f.authenticated.value = true;
  f.opened.push('restored-old-url');
  await nextTick();
  assert.deepEqual(f.opened, ['restored-old-url', 'latest-notice']);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.registrationScopes.length, 1);
  assert.equal(f.subscriptionReads(), 1);
  assert.deepEqual(f.calls, [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.permissions(), 0);
  assert.deepEqual(f.opened, ['restored-old-url', 'latest-notice']);
});

for (const stage of ['注册', '订阅']) {
  test(`同账号切换电脑后，旧实例回前台时发起的${stage}读取迟到，不干扰新电脑核对通知`, async t => {
    const options = {};
    const old = fixture(t, 'office', 'current', options);
    await setImmediate();
    assert.equal(old.enabled.value, false);
    old.setHidden(true);
    old.setSubscription('https://web.push.apple.com/office');
    const pending = stage === '注册' ? Promise.withResolvers() : old.deferSubscriptionRead();
    if (stage === '注册') options.registrationReady = pending.promise;
    old.setHidden(false);
    await setImmediate();
    // 已确认开关的普通前台核对不阻止切换电脑。
    assert.equal(old.busy.value, false);
    assert.deepEqual(old.registrationScopes, ['/relay-push/current/office/', '/relay-push/current/office/']);
    const reads = stage === '注册' ? 1 : 2;
    assert.equal(old.subscriptionReads(), reads);
    assert.deepEqual(old.calls, []);

    old.dispose();
    const current = fixture(t, 'laptop', 'current', {
      hidden: true, endpoint: 'https://web.push.apple.com/laptop', deferStatus: true,
    });
    current.setHidden(false);
    await setImmediate();
    assert.equal(current.statusWaiters.length, 1);
    pending.resolve();
    await setImmediate();
    assert.equal(old.registrationScopes.length, 2);
    assert.equal(old.subscriptionReads(), reads);
    assert.deepEqual(old.calls, []);
    assert.equal(old.enabled.value, false);
    assert.equal(current.statusWaiters[0].signal.aborted, false);
    assert.equal(current.enabled.value, undefined);
    assert.equal(current.busy.value, true);
    assert.equal(current.subscriptionReads(), 1);
    current.statusWaiters[0].resolve({ enabled: true, error: '' });
    await setImmediate();
    assert.deepEqual(current.registrationScopes, ['/relay-push/current/laptop/']);
    assert.deepEqual(current.calls, [['/api/notifications/status', { subscription: current.getSubscription().toJSON() }]]);
    assert.equal(current.subscriptionReads(), 2);
    assert.equal(current.enabled.value, true);
    assert.equal(current.busy.value, false);
    assert.equal(current.error.value, '');
  });
}

test('同账号换机后旧电脑的开启补查迟到，不再读旧订阅或打断新电脑首次核对', async t => {
  const { page: old, action, delivery } = await startPendingAction(t, 'subscribe', 'office', 'current');
  delivery.reject(new Error('开启回执丢失。'));
  await action;
  await setImmediate();
  assert.equal(old.busy.value, false);
  assert.equal(old.error.value, '开启回执丢失。');
  const body = { subscription: old.getSubscription().toJSON() };
  const reads = old.subscriptionReads();
  assert.equal(old.statusWaiters.length, 2);
  const previous = old.statusWaiters[1];
  assert.equal(previous.signal.aborted, false);
  old.dispose();
  assert.equal(previous.signal.aborted, true);

  const current = fixture(t, 'laptop', 'current', {
    document: old.document, endpoint: 'https://web.push.apple.com/laptop', deferStatus: true,
  });
  await setImmediate();
  assert.equal(current.statusWaiters.length, 1);
  previous.resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(old.subscriptionReads(), reads);
  assert.equal(old.enabled.value, false);
  assert.equal(old.permissions(), 1);
  assert.deepEqual(old.calls, [
    ['/api/notifications/status', body],
    ['/api/notifications/subscribe', body],
    ['/api/notifications/status', body],
  ]);
  assert.equal(current.statusWaiters[0].signal.aborted, false);
  assert.equal(current.subscriptionReads(), 1);
  assert.equal(current.enabled.value, undefined);
  assert.equal(current.busy.value, true);
  assert.equal(current.error.value, '');

  current.statusWaiters[0].resolve({ enabled: false, error: '' });
  await setImmediate();
  assert.deepEqual(current.registrationScopes, ['/relay-push/current/laptop/']);
  assert.deepEqual(current.calls, [['/api/notifications/status', { subscription: current.getSubscription().toJSON() }]]);
  assert.equal(current.subscriptionReads(), 2);
  assert.equal(current.permissions(), 0);
  assert.equal(current.enabled.value, false);
  assert.equal(current.busy.value, false);
  assert.equal(current.error.value, '');
});

test('同账号切换电脑后旧实例复查读到已替换的订阅，不再发起补查', async t => {
  const old = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/office', deferStatus: true });
  const previous = await startForegroundCheck(old);
  old.setSubscription('https://web.push.apple.com/replaced');
  const reading = old.deferSubscriptionRead();
  previous.resolve({ enabled: false, error: '旧电脑的通知已关闭。' });
  await setImmediate();
  assert.equal(old.subscriptionReads(), 4);
  assert.equal(old.busy.value, false);
  old.dispose();
  assert.equal(previous.signal.aborted, true);

  const current = fixture(t, 'laptop', 'current', { endpoint: 'https://web.push.apple.com/laptop', deferStatus: true });
  await confirmInitialStatus(current, false);
  reading.resolve();
  await setImmediate();
  assert.equal(old.calls.length, 2);
  assert.equal(old.enabled.value, true);
  assert.equal(old.error.value, '');
  assert.deepEqual(current.calls, [['/api/notifications/status', { subscription: current.getSubscription().toJSON() }]]);
  assert.equal(current.enabled.value, false);
  assert.equal(current.busy.value, false);
  assert.equal(current.error.value, '');
});

for (const [desktop, account] of [['other', 'current'], ['office', 'other']]) {
  test(`切至 ${account}/${desktop} 时取消旧查询，首次复查期间只确认并打开新通知一次`, async t => {
    const old = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/old', deferStatus: true });
    await setImmediate();
    old.statusWaiters[0].resolve({ enabled: true, error: '' });
    await setImmediate();
    old.setHidden(true);
    old.setHidden(false);
    await setImmediate();
    const previous = old.statusWaiters[1];
    const listener = old.listeners.get('message');
    const message = { type: 'codex-open-thread', desktop: 'office', account: 'current', threadId: 'same-id' };
    old.receive(message);
    old.dispose();
    assert.equal(old.listeners.has('message'), false);
    assert.equal(previous.signal.aborted, true);
    const current = fixture(t, desktop, account, { endpoint: 'https://web.push.apple.com/new', deferStatus: true });
    const acknowledgements = [];
    const ports = [{ postMessage: value => acknowledgements.push(value) }];
    listener({ data: message, ports });
    current.receive(message, ports);
    previous.reject(new Error('旧电脑状态失败。'));
    await setImmediate();
    assert.deepEqual(acknowledgements, []);
    assert.deepEqual(old.opened, []);
    assert.deepEqual(current.opened, []);
    assert.equal(old.error.value, '');
    assert.equal(current.enabled.value, undefined);
    assert.equal(current.busy.value, true);
    assert.equal(current.error.value, '');
    assert.deepEqual(current.registrationScopes, [`/relay-push/${account}/${desktop}/`]);
    const reading = current.deferSubscriptionRead();
    current.statusWaiters[0].resolve({ enabled: false, error: '' });
    await setImmediate();
    assert.equal(current.subscriptionReads(), 2);

    const target = {
      url: `https://mobile.example/?desktop=${desktop}`,
      async focus() { return this; },
      postMessage(data, [port]) {
        current.receive(data, [{
          postMessage(value) { acknowledgements.push(value); port.postMessage(value); },
        }]);
      },
      navigate: () => assert.fail('当前窗口已确认通知，不应回退导航'),
    };
    await clickNotification([target], { desktop, account, threadId: message.threadId });
    await nextTick();
    assert.deepEqual(acknowledgements, [true]);
    assert.deepEqual(current.opened, ['same-id']);
    assert.equal(current.enabled.value, undefined);
    assert.equal(current.busy.value, true);

    reading.resolve();
    await setImmediate();
    assert.deepEqual(acknowledgements, [true]);
    assert.deepEqual(current.opened, ['same-id']);
    assert.equal(current.subscriptionReads(), 2);
    assert.equal(current.enabled.value, false);
    assert.equal(current.busy.value, false);
    assert.equal(current.calls.length, 1);
  });
}

test('前后台切换并更换电脑账号时，旧状态回执不污染新实例且不重复授权', async t => {
  const old = fixture(t, 'old-desktop', 'old-account', {
    endpoint: 'https://web.push.apple.com/old',
    deferStatus: true,
  });
  await setImmediate();
  old.setHidden(true);
  assert.equal(old.statusWaiters[0].signal.aborted, true);
  old.dispose();
  assert.equal(old.listeners.has('message'), false);

  const next = fixture(t, 'new-desktop', 'new-account', {
    endpoint: 'https://web.push.apple.com/new',
    statusResult: { enabled: true, error: '' },
  });
  await setImmediate();
  old.statusWaiters[0].resolve({ enabled: false, error: '旧电脑迟到状态' });
  await setImmediate();
  assert.equal(old.error.value, '');
  assert.deepEqual(next.registrationScopes, ['/relay-push/new-account/new-desktop/']);
  assert.equal(next.enabled.value, true);
  assert.equal(next.error.value, '');
  assert.equal(next.permissions(), 0);
});

for (const permission of ['denied', 'default']) {
  test(`无本地订阅时手动开启通知返回 ${permission}，回前台不自动申请，重试获准后只登记一次`, async t => {
    const options = { hidden: true, permission };
    const f = fixture(t, 'new-desktop', 'new-account', options);
    f.setHidden(false);
    await setImmediate();
    assert.equal(f.permissions(), 0);
    assert.equal(f.enabled.value, false);
    await f.toggle();
    assert.equal(f.permissions(), 1);
    assert.match(f.error.value, /^通知未获允许。.*重试.*浏览器或系统设置.*若使用 iPhone.*网页 App/);
    assert.doesNotMatch(f.error.value, /拒绝|永久/);
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, false);
    assert.equal(f.register.mock.callCount(), 0);
    assert.equal(f.getSubscription(), null);
    assert.equal(f.calls.length, 0);
    f.setHidden(true);
    options.permission = 'granted';
    f.setHidden(false);
    await setImmediate();
    assert.equal(f.permissions(), 1);
    assert.equal(f.calls.length, 0);
    const retry = f.toggle();
    await f.toggle();
    await retry;
    assert.equal(f.permissions(), 2);
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/key', '/api/notifications/subscribe']);
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
  });
}

test('权限恢复时仍有浏览器订阅，手动重试可以取消普通前台查询，迟到的关闭状态不回写', async t => {
  const options = { endpoint: 'https://web.push.apple.com/existing', permission: 'denied', deferStatus: true };
  const f = fixture(t, 'office', 'current', options);
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled: false, error: '' });
  await setImmediate();
  await f.toggle();
  assert.match(f.error.value, /通知未获允许/);
  assert.equal(f.permissions(), 1);
  assert.equal(f.calls.length, 1);
  f.setHidden(true);
  options.permission = 'granted';
  f.setHidden(false);
  await setImmediate();
  const previous = f.statusWaiters[1];
  assert.equal(f.permissions(), 1);
  assert.equal(f.busy.value, false);
  const original = f.getSubscription();
  const retry = f.toggle();
  assert.equal(previous.signal.aborted, true);
  assert.equal(f.permissions(), 2);
  assert.equal(f.error.value, '');
  await f.toggle();
  await retry;
  previous.resolve({ enabled: false, error: '旧查询迟到' });
  await setImmediate();
  assert.deepEqual(f.calls.map(([url]) => url), [
    '/api/notifications/status', '/api/notifications/status', '/api/notifications/subscribe',
  ]);
  assert.deepEqual(f.calls[2][1], { subscription: original.toJSON() });
  assert.equal(f.getSubscription(), original);
  assert.equal(f.removed(), 0);
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.notice.value, '');
});

for (const decision of ['granted', 'denied']) {
  test(`重新登录后才收到旧权限结果 ${decision}，不为旧登录注册或改写新登录提示`, async t => {
    const permission = Promise.withResolvers();
    const f = fixture(t, 'office', 'current', { permission: permission.promise, deferStatus: true });
    await setImmediate();
    const opening = f.toggle();
    assert.equal(f.permissions(), 1);
    f.authenticated.value = false;
    f.setSubscription('https://web.push.apple.com/new-login');
    f.authenticated.value = true;
    await setImmediate();
    const pending = f.statusWaiters[0];
    permission.resolve(decision);
    await opening;
    assert.equal(f.busy.value, true);
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.error.value, '');
    assert.equal(pending.signal.aborted, false);
    assert.deepEqual(f.calls, [['/api/notifications/status', { subscription: f.getSubscription().toJSON() }]]);
    assert.equal(f.registrationScopes.length, 2);
    pending.resolve({ enabled: true, error: '新登录的推送提示' });
    await setImmediate();
    assert.equal(f.enabled.value, true);
    assert.equal(f.error.value, '新登录的推送提示');
    assert.equal(f.busy.value, false);
  });
}

test('关闭请求在途时回到前台不并发核对，关闭成功后忽略之前的开启状态', async t => {
  const unsubscribe = Promise.withResolvers();
  const f = fixture(t, 'office', 'current', {
    endpoint: 'https://web.push.apple.com/existing',
    deferStatus: true,
    onUnsubscribe: () => unsubscribe.promise,
  });
  const previous = await startForegroundCheck(f);
  const closing = f.toggle();
  await setImmediate();
  assert.equal(previous.signal.aborted, true);
  await f.toggle();
  await f.sendTest();
  assert.equal(f.calls.at(-1)[0], '/api/notifications/unsubscribe');
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.busy.value, true);
  assert.equal(f.enabled.value, true);
  assert.equal(f.removed(), 0);
  assert.equal(f.statusWaiters.length, 2);
  unsubscribe.resolve();
  await closing;
  assert.equal(f.enabled.value, false);
  assert.equal(f.busy.value, false);
  previous.resolve({ enabled: true, error: '旧开启状态' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.removed(), 1);
  assert.equal(f.permissions(), 0);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/unsubscribe')).length, 1);
});

for (const result of ['返回 false 且保留订阅', '返回 false 且订阅已消失', '抛错']) {
  test(`电脑已关闭，浏览器退订${result}，再次开启只提交一次当前订阅`, async t => {
    const f = fixture(t, 'office', 'current', { endpoint: 'https://web.push.apple.com/old', deferStatus: true });
    await setImmediate();
    f.statusWaiters[0].resolve({ enabled: true, error: '' });
    await setImmediate();
    const original = f.getSubscription();
    const cleanup = Promise.withResolvers();
    const unsubscribe = t.mock.method(original, 'unsubscribe', () => cleanup.promise);
    const closing = f.toggle();
    await setImmediate();
    assert.equal(unsubscribe.mock.callCount(), 1);
    assert.equal(f.enabled.value, false);
    assert.equal(f.busy.value, true);
    await f.toggle();
    await f.sendTest();
    f.setHidden(true);
    f.setHidden(false);
    await setImmediate();
    assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/unsubscribe']);
    assert.deepEqual(f.calls[1][1], { endpoint: original.endpoint });
    const missing = result === '返回 false 且订阅已消失';
    if (missing) f.setSubscription(null);
    if (result === '抛错') cleanup.reject(new Error('浏览器退订失败。'));
    else cleanup.resolve(false);
    await closing;
    await setImmediate();
    assert.equal(f.busy.value, false);
    assert.equal(f.enabled.value, false);
    assert.equal(f.notice.value, '');
    assert.equal(f.getSubscription(), missing ? null : original);
    if (result === '抛错') {
      assert.equal(f.error.value, '浏览器退订失败。');
      assert.equal(f.statusWaiters.length, 2);
      f.statusWaiters[1].resolve({ enabled: false, error: '' });
      await setImmediate();
    }
    assert.equal(f.error.value, '');
    await f.sendTest();
    const opening = f.toggle();
    await setImmediate();
    assert.deepEqual(f.calls.map(([url]) => url), [
      '/api/notifications/status', '/api/notifications/unsubscribe',
      ...(result === '抛错' ? ['/api/notifications/status'] : []),
      ...(missing ? ['/api/notifications/key'] : []),
      '/api/notifications/subscribe',
    ]);
    await opening;
    assert.deepEqual(f.calls.at(-1)[1], { subscription: f.getSubscription().toJSON() });
    if (!missing) assert.equal(f.getSubscription(), original);
    assert.equal(unsubscribe.mock.callCount(), 1);
    assert.equal(f.permissions(), 1);
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
  });
}

test('电脑已关闭但浏览器退订抛错，立即重开取消补查，迟到的关闭回执不覆盖新状态', async t => {
  const { page, action: closing, delivery } = await startPendingAction(t, 'unsubscribe');
  const original = page.getSubscription();
  const remove = t.mock.method(original, 'unsubscribe', async () => { throw new Error('本地退订失败。'); });
  delivery.resolve();
  await closing;
  await setImmediate();
  const previous = page.statusWaiters[1];
  assert.equal(page.enabled.value, false);
  assert.equal(page.busy.value, false);
  assert.equal(page.error.value, '本地退订失败。');
  await page.toggle();
  assert.equal(previous.signal.aborted, true);
  previous.resolve({ enabled: false, error: '旧的关闭状态' });
  await setImmediate();
  assert.equal(page.getSubscription(), original);
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(page.permissions(), 1);
  assert.equal(page.enabled.value, true);
  assert.equal(page.busy.value, false);
  assert.equal(page.error.value, '');
  assert.equal(page.notice.value, '');
  assert.deepEqual(page.calls.map(([url]) => url), [
    '/api/notifications/status', '/api/notifications/unsubscribe', '/api/notifications/status', '/api/notifications/subscribe',
  ]);
  assert.deepEqual(page.calls.at(-1)[1], { subscription: original.toJSON() });
});

for (const result of [true, false, '抛错']) {
  test(`浏览器退订在重登后才返回 ${result}，不影响新登录的订阅和状态核对`, async t => {
    const f = fixture(t, '', '', { endpoint: 'https://web.push.apple.com/old', deferStatus: true });
    await setImmediate();
    f.statusWaiters[0].resolve({ enabled: true, error: '' });
    await setImmediate();
    const cleanup = Promise.withResolvers();
    const unsubscribe = t.mock.method(f.getSubscription(), 'unsubscribe', () => cleanup.promise);
    const closing = f.toggle();
    await setImmediate();
    assert.equal(unsubscribe.mock.callCount(), 1);
    f.authenticated.value = false;
    f.setSubscription('https://web.push.apple.com/current');
    const current = f.getSubscription();
    f.authenticated.value = true;
    await setImmediate();
    const pending = f.statusWaiters[1];
    if (result === '抛错') cleanup.reject(new Error('旧退订失败。'));
    else cleanup.resolve(result);
    await closing;
    await setImmediate();
    assert.equal(pending.signal.aborted, false);
    assert.equal(f.enabled.value, undefined);
    assert.equal(f.busy.value, true);
    assert.equal(f.error.value, '');
    assert.equal(f.notice.value, '');
    assert.equal(f.getSubscription(), current);
    pending.resolve({ enabled: true, error: '新登录的提示' });
    await setImmediate();
    assert.equal(f.enabled.value, true);
    assert.equal(f.busy.value, false);
    assert.equal(f.error.value, '新登录的提示');
    assert.equal(f.permissions(), 0);
    assert.deepEqual(f.calls.map(([url]) => url), [
      '/api/notifications/status', '/api/notifications/unsubscribe', '/api/notifications/status',
    ]);
    assert.deepEqual(f.calls[2][1], { subscription: current.toJSON() });
  });
}

test('关闭失败后在状态核对返回前重试成功，旧回执不恢复开关或错误', async t => {
  const f = fixture(t, '', '', {
    endpoint: 'https://web.push.apple.com/existing',
    onUnsubscribe: attempt => { if (attempt === 1) throw new Error('关闭请求网络中断。'); },
    deferStatus: true,
  });
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  await f.toggle();
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '关闭请求网络中断。');
  assert.equal(f.busy.value, false);
  assert.equal(f.removed(), 0);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/unsubscribe')).length, 1);
  await f.toggle();
  assert.equal(f.statusWaiters[1].signal.aborted, true);
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.removed(), 1);
  f.statusWaiters[1].resolve({ enabled: true, error: '旧核对迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.busy.value, false);
  assert.equal(f.removed(), 1);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/unsubscribe')).length, 2);
  assert.equal(f.permissions(), 0);
});

test('关闭请求已生效但回执丢失时前后台恢复按服务端状态关闭开关', async t => {
  const f = fixture(t, '', '', {
    endpoint: 'https://web.push.apple.com/existing',
    onUnsubscribe: () => { throw new Error('关闭回执丢失。'); },
    deferStatus: true,
  });
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  await f.toggle();
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  assert.equal(f.error.value, '关闭回执丢失。');
  f.setHidden(true);
  assert.equal(f.statusWaiters.at(-1).signal.aborted, true);
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 3);
  f.statusWaiters[2].resolve({ enabled: false, error: '' });
  await setImmediate();
  f.statusWaiters[1].resolve({ enabled: true, error: '旧核对迟到' });
  await setImmediate();
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.removed(), 0);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/unsubscribe')).length, 1);
  assert.equal(f.permissions(), 0);
});
