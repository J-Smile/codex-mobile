import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { effectScope, nextTick, onScopeDispose, ref, watch } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/settings/useNotifications.ts', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, desktop = '', account = '', options = {}) {
  const authenticated = ref(true), calls = [];
  const listeners = new Map(), opened = [], document = Object.assign(new EventTarget(), { hidden: options.hidden ?? false });
  const registrationScopes = [], statusWaiters = [], statusAborts = [];
  let subscription = options.subscription || null, permissions = 0, removed = 0, unsubscribeAttempts = 0;
  const registered = { active: true, scope: desktop ? `https://mobile.example/relay-push/${account}/${desktop}/` : 'https://mobile.example/', pushManager: {
    getSubscription: async () => subscription,
    subscribe: async () => subscription = { endpoint: 'https://web.push.apple.com/test', toJSON: () => ({ endpoint: 'https://web.push.apple.com/test', keys: {} }), unsubscribe: async () => { removed++; subscription = null; } },
  } };
  const bindings = {
    exports: {}, ref, watch, onScopeDispose, relayDesktop: () => desktop, relayAccount: () => account, document, location: { origin: 'https://mobile.example' },
    window: { isSecureContext: true, PushManager: {}, Notification: {} },
    navigator: { serviceWorker: { getRegistration: async scope => { registrationScopes.push(scope); return registered; },
      addEventListener: (name, handler) => listeners.set(name, handler), removeEventListener: name => listeners.delete(name) } },
    Notification: { requestPermission: () => { permissions++; return Promise.resolve(options.permission || 'granted'); } }, atob,
    request: async (url, requestOptions = {}) => {
      calls.push([url, requestOptions.body ? JSON.parse(requestOptions.body) : null]);
      if (url.endsWith('/status') && options.deferStatus) {
        return await new Promise((resolve, reject) => {
          const abort = () => { statusAborts.push(true); const failure = new Error('aborted'); failure.name = 'AbortError'; reject(failure); };
          requestOptions.signal?.addEventListener('abort', abort, { once: true });
          statusWaiters.push({ resolve: value => { requestOptions.signal?.removeEventListener('abort', abort); resolve(value); }, reject });
        });
      }
      if (url.endsWith('/test') && options.testFailure) throw options.testFailure;
      if (url.endsWith('/unsubscribe')) {
        unsubscribeAttempts++;
        options.onUnsubscribe?.(unsubscribeAttempts);
        if (options.unsubscribeFailure && unsubscribeAttempts <= (options.unsubscribeFailureCount ?? 1)) throw options.unsubscribeFailure;
      }
      const statusResult = typeof options.statusResult === 'function' ? options.statusResult() : options.statusResult;
      return url.endsWith('/key') ? { publicKey: 'AA' } : (statusResult || { enabled: false, error: '' });
    },
  };
  const useNotifications = new Function(...Object.keys(bindings), compiled + '\nreturn exports.useNotifications;')(...Object.values(bindings));
  const scope = effectScope();
  const app = scope.run(() => useNotifications(() => authenticated.value, threadId => opened.push(threadId)));
  t.after(() => scope.stop());
  return { ...app, calls, authenticated, permissions: () => permissions, removed: () => removed, opened, listeners, document, registrationScopes, statusWaiters, statusAborts,
    setSubscription: value => { subscription = value; }, dispose: () => scope.stop(),
    receive: (data, ports = []) => listeners.get('message')?.({ data, ports }) };
}

test('列表页无需选中对话即可开启所有通知，测试和关闭也不提交对话编号', async t => {
  const f = fixture(t);
  await nextTick();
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
  await f.toggle();
  f.setSubscription(null);
  await f.sendTest();
  assert.equal(f.enabled.value, false);
  assert.equal(f.notice.value, '');
  assert.match(f.error.value, /订阅已失效/);
});

test('推送服务暂时失败时保留已开启状态并展示失败反馈', async t => {
  const f = fixture(t, '', '', {
    testFailure: new Error('系统通知发送失败，请检查通知设置。'),
    statusResult: { enabled: true, error: '系统推送未送达，请发送测试通知检查。' },
  });
  await f.toggle();
  await f.sendTest();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, true);
  assert.equal(f.notice.value, '');
  assert.equal(f.error.value, '系统推送未送达，请发送测试通知检查。');
});

test('服务端已删除订阅时测试失败会按状态关闭开关并保留错误', async t => {
  const f = fixture(t, '', '', { testFailure: new Error('系统通知发送失败，请检查通知设置。') });
  await f.toggle();
  await f.sendTest();
  await new Promise(resolve => setImmediate(resolve));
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

test('回到前台只补一次状态核对，电脑通知使用账号和电脑隔离的注册作用域', async t => {
  const f = fixture(t, 'office', 'current', {
    subscription: { endpoint: 'https://web.push.apple.com/existing', toJSON: () => ({ endpoint: 'https://web.push.apple.com/existing', keys: {} }) },
    deferStatus: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 1);
  assert.deepEqual(f.registrationScopes, ['/relay-push/current/office/']);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.statusAborts.length, 1);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.document.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  f.statusWaiters.at(-1).resolve({ enabled: true, error: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, true);
  f.dispose();
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
});

test('手动切换会取消旧状态请求，迟到的关闭结果不会覆盖已开启的订阅', async t => {
  const f = fixture(t, '', '', {
    subscription: { endpoint: 'https://web.push.apple.com/existing', toJSON: () => ({ endpoint: 'https://web.push.apple.com/existing', keys: {} }) },
    deferStatus: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  await f.toggle();
  assert.equal(f.enabled.value, true);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 1);
  f.statusWaiters[0].resolve({ enabled: false, error: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, true);
});

test('退出登录清理全局开关，未登录不会发起订阅', async t => {
  const f = fixture(t);
  await nextTick();
  await f.toggle();
  f.authenticated.value = false;
  await nextTick();
  assert.equal(f.enabled.value, false);
  const count = f.calls.length;
  await f.toggle();
  assert.equal(f.calls.length, count);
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
    subscription: { endpoint: 'https://web.push.apple.com/old', toJSON: () => ({ endpoint: 'https://web.push.apple.com/old', keys: {} }) },
    deferStatus: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  old.document.hidden = true;
  old.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(old.statusAborts.length, 1);
  old.dispose();
  assert.equal(old.listeners.has('message'), false);

  const next = fixture(t, 'new-desktop', 'new-account', {
    subscription: { endpoint: 'https://web.push.apple.com/new', toJSON: () => ({ endpoint: 'https://web.push.apple.com/new', keys: {} }) },
    statusResult: { enabled: true, error: '' },
  });
  await new Promise(resolve => setImmediate(resolve));
  old.statusWaiters[0].resolve({ enabled: false, error: '旧电脑迟到状态' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(next.registrationScopes, ['/relay-push/new-account/new-desktop/']);
  assert.equal(next.enabled.value, true);
  assert.equal(next.error.value, '');
  assert.equal(next.permissions(), 0);
});

test('权限被撤回时前后台恢复不自动请求授权，手动开启只请求一次并保留失败', async t => {
  const f = fixture(t, 'new-desktop', 'new-account', { hidden: true, permission: 'denied' });
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.permissions(), 0);
  assert.equal(f.enabled.value, false);
  await f.toggle();
  assert.equal(f.permissions(), 1);
  assert.match(f.error.value, /通知未获允许/);
  assert.equal(f.calls.some(([url]) => url.endsWith('/subscribe')), false);
});

test('关闭失败后服务端仍开启时核对状态并允许手动重试', async t => {
  let serverEnabled = true;
  let unsubscribed = false;
  const f = fixture(t, '', '', {
    subscription: { endpoint: 'https://web.push.apple.com/existing', toJSON: () => ({ endpoint: 'https://web.push.apple.com/existing', keys: {} }), unsubscribe: async () => { unsubscribed = true; } },
    unsubscribeFailure: new Error('关闭请求网络中断。'),
    onUnsubscribe: attempt => { if (attempt === 2) serverEnabled = false; },
    deferStatus: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await new Promise(resolve => setImmediate(resolve));
  await f.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, true);
  assert.equal(f.error.value, '关闭请求网络中断。');
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  await f.toggle();
  assert.equal(f.enabled.value, false);
  assert.equal(unsubscribed, true);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/unsubscribe')).length, 2);
  assert.equal(f.statusAborts.length, 1);
  f.statusWaiters[1].resolve({ enabled: true, error: '旧核对迟到' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, false);
});

test('关闭请求已生效但回执丢失时前后台恢复按服务端状态关闭开关', async t => {
  let serverEnabled = true;
  const f = fixture(t, '', '', {
    subscription: { endpoint: 'https://web.push.apple.com/existing', toJSON: () => ({ endpoint: 'https://web.push.apple.com/existing', keys: {} }) },
    unsubscribeFailure: new Error('关闭回执丢失。'),
    onUnsubscribe: () => { serverEnabled = false; },
    deferStatus: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  f.statusWaiters[0].resolve({ enabled: true, error: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, true);
  await f.toggle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 2);
  assert.equal(f.error.value, '关闭回执丢失。');
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.statusAborts.length, 1);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(([url]) => url.endsWith('/status')).length, 3);
  f.statusWaiters.at(-1).resolve({ enabled: serverEnabled, error: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.enabled.value, false);
  assert.equal(f.error.value, '');
  assert.equal(f.removed(), 0);
});
