import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { effectScope, nextTick, onScopeDispose, ref, watch } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/settings/useNotifications.ts', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, desktop = '', account = '', options = {}) {
  const authenticated = ref(true), calls = [];
  const listeners = new Map(), opened = [], document = Object.assign(new EventTarget(), { hidden: options.hidden ?? false });
  const registrationScopes = [], statusWaiters = [];
  let permissions = 0, removed = 0, unsubscribeAttempts = 0;
  function syntheticSubscription(endpoint) {
    return {
      endpoint, toJSON: () => ({ endpoint, keys: {} }),
      unsubscribe: async () => { removed++; subscription = null; return true; },
    };
  }
  let subscription = options.endpoint ? syntheticSubscription(options.endpoint) : null;
  const registered = { active: true, scope: desktop ? `https://mobile.example/relay-push/${account}/${desktop}/` : 'https://mobile.example/', pushManager: {
    getSubscription: t.mock.fn(async () => subscription),
    subscribe: async () => subscription = syntheticSubscription('https://web.push.apple.com/test'),
  } };
  const bindings = {
    exports: {}, ref, watch, onScopeDispose, relayDesktop: () => desktop, relayAccount: () => account, document, location: { origin: 'https://mobile.example' },
    window: { isSecureContext: true, PushManager: {}, Notification: {} },
    navigator: { serviceWorker: {
      getRegistration: async scope => {
        registrationScopes.push(scope);
        if (options.registrationReady) await options.registrationReady;
        return registered;
      },
      addEventListener: (name, handler) => listeners.set(name, handler), removeEventListener: name => listeners.delete(name) } },
    Notification: { requestPermission: () => { permissions++; return Promise.resolve(options.permission || 'granted'); } }, atob,
    request: async (url, requestOptions = {}) => {
      calls.push([url, requestOptions.body ? JSON.parse(requestOptions.body) : null]);
      if (url.endsWith('/status') && options.deferStatus) {
        // 记录取消信号，仍允许用例交付已经在途的旧响应。
        const { promise, resolve, reject } = Promise.withResolvers();
        statusWaiters.push({ signal: requestOptions.signal, resolve, reject });
        return promise;
      }
      if (url.endsWith('/test')) return options.onTest?.();
      if (url.endsWith('/unsubscribe')) {
        unsubscribeAttempts++;
        return options.onUnsubscribe?.(unsubscribeAttempts);
      }
      if (url.endsWith('/key')) return options.keyResponse || { publicKey: 'AA' };
      return options.statusResult || { enabled: false, error: '' };
    },
  };
  const useNotifications = new Function(...Object.keys(bindings), compiled + '\nreturn exports.useNotifications;')(...Object.values(bindings));
  const scope = effectScope();
  const app = scope.run(() => useNotifications(() => authenticated.value, threadId => opened.push(threadId)));
  t.after(() => scope.stop());
  return { ...app, calls, authenticated, permissions: () => permissions, removed: () => removed, opened, listeners, registrationScopes, statusWaiters,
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
    getSubscription: () => subscription, setSubscription: value => { subscription = value; },
    dispose: () => scope.stop(),
    receive: (data, ports = []) => listeners.get('message')?.({ data, ports }) };
}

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

test('测试通知发现本地订阅已失效时关闭开关并保留失败反馈', async t => {
  const f = fixture(t);
  await setImmediate();
  await f.toggle();
  f.setSubscription(null);
  await f.sendTest();
  assert.equal(f.enabled.value, false);
  assert.equal(f.notice.value, '');
  assert.match(f.error.value, /订阅已失效/);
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
  subscription.resolve();
  await setImmediate();
  await checkPending(2, 1, 1);
  assert.equal(f.statusWaiters[0].signal.aborted, false);
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  assert.equal(f.enabled.value, true);
  assert.equal(f.busy.value, false);
  await f.toggle();
  assert.deepEqual(f.calls.map(([url]) => url), ['/api/notifications/status', '/api/notifications/unsubscribe']);
  assert.equal(f.removed(), 1);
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

test('登录过程中保留最新通知目标，在初始化地址恢复后定位', async t => {
  const f = fixture(t);
  f.authenticated.value = false;
  f.receive({ type: 'codex-open-thread', threadId: 'first-notice' });
  await nextTick();
  f.receive({ type: 'codex-open-thread', threadId: 'latest-notice' });
  await nextTick();
  assert.deepEqual(f.opened, []);
  f.authenticated.value = true;
  f.opened.push('restored-old-url');
  await nextTick();
  assert.deepEqual(f.opened, ['restored-old-url', 'latest-notice']);
});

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

test('权限被撤回时前后台恢复不自动请求授权，手动开启只请求一次并保留失败', async t => {
  const f = fixture(t, 'new-desktop', 'new-account', { hidden: true, permission: 'denied' });
  f.setHidden(false);
  await setImmediate();
  assert.equal(f.permissions(), 0);
  assert.equal(f.enabled.value, false);
  await f.toggle();
  assert.equal(f.permissions(), 1);
  assert.match(f.error.value, /通知未获允许/);
  assert.equal(f.calls.some(([url]) => url.endsWith('/subscribe')), false);
});

test('关闭请求在途时回到前台不并发核对，关闭成功后忽略之前的开启状态', async t => {
  const unsubscribe = Promise.withResolvers();
  const f = fixture(t, 'office', 'current', {
    endpoint: 'https://web.push.apple.com/existing',
    deferStatus: true,
    onUnsubscribe: () => unsubscribe.promise,
  });
  await setImmediate();
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await setImmediate();
  f.setHidden(true);
  f.setHidden(false);
  await setImmediate();
  const previous = f.statusWaiters[1];
  const closing = f.toggle();
  await setImmediate();
  assert.equal(previous.signal.aborted, true);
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
