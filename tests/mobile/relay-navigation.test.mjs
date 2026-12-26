import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';
import { ref, shallowRef, computed, watch, effectScope, nextTick } from 'vue';
import { relayLinkAccountError } from '../../apps/mobile/src/features/conversation/links.ts';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/RelayHome.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('RelayHome.ts', source, ts.ScriptTarget.Latest, true);
const methods = ['initialize', 'attachDesktop', 'switchRemote', 'choose', 'directoryUrl', 'closePicker', 'openPicker', 'notifiedThreadOpened'];
const actionsSource = stripTypeScriptTypes(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.includes(node.name?.text)).map(node => node.getText(ast)).join('\n'));
const accountWatch = stripTypeScriptTypes(ast.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(ast) === 'watch' && node.getText(ast).includes('readAccount(')).getText(ast));
const pickerSource = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/DesktopPicker.vue', import.meta.url), 'utf8');
const pickerAst = ts.createSourceFile('DesktopPicker.ts', pickerSource, ts.ScriptTarget.Latest, true);
const pickerActions = stripTypeScriptTypes(pickerAst.statements
  .filter(node => ts.isFunctionDeclaration(node) && ['refresh', 'receive'].includes(node.name?.text))
  .map(node => node.getText(pickerAst)).join('\n'));

test('只有可见列表和显示延迟的电脑参与测速，互访同步和失败提示不抢占探测', () => {
  const setup = ast.statements.find(node => ts.isVariableStatement(node) && node.getText(ast).includes('useRelayLatency('));
  const optionsSource = setup.declarationList.declarations[0].initializer.arguments[0].getText(ast);
  const active = ref(), pickerOpen = ref(false), binding = ref(), scanOpen = ref(false), pageVisible = ref(true);
  const deviceRows = ref([
    { online: true, paired: { id: 'ready' } },
    { online: true, paired: { id: 'synced' } },
    { online: true, paired: { id: 'checking' } },
    { online: true, paired: { id: 'failed' } },
    { online: false, paired: { id: 'offline' } },
    { online: true },
  ]);
  const bindings = {
    active, pickerOpen, binding, scanOpen, pageVisible, deviceRows, account: ref({ id: 'account' }),
    loading: ref(false), pairing: ref(false), changingAccount: ref(false), currentConnection() {}, accessSample() {},
    accessState: desktop => ({ synced: 'done', checking: 'checking', failed: 'failed' })[desktop.id],
  };
  const options = new Function(...Object.keys(bindings), 'return ' + stripTypeScriptTypes('(' + optionsSource + ')'))(...Object.values(bindings));
  assert.equal(options.visibleAccount(), 'account');
  assert.deepEqual(options.desktops(), [{ id: 'ready' }, { id: 'synced' }]);
  binding.value = { name: '待确认电脑' };
  assert.equal(options.visibleAccount(), undefined);
  binding.value = undefined;
  active.value = { id: 'ready' };
  assert.equal(options.visibleAccount(), undefined);
  pickerOpen.value = true;
  assert.equal(options.visibleAccount(), 'account');
  scanOpen.value = true;
  assert.equal(options.visibleAccount(), undefined);
  scanOpen.value = false;
  pageVisible.value = false;
  assert.equal(options.visibleAccount(), undefined);
});

test('设备目录打开时同步外观，进入聊天和卸载后让出浏览器栏', t => {
  const registration = ast.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'watch' && node.expression.arguments[0].getText(ast) === 'active');
  const active = ref(), preference = ref('light'), changes = [];
  const bindings = { active, watch, effectScope, useBrowserTheme(surface) {
    watch(preference, value => changes.push([surface(), value]), { immediate: true, flush: 'sync' });
  } };
  const scope = effectScope();
  t.after(() => scope.stop());
  scope.run(() => new Function(...Object.keys(bindings), registration.getText(ast))(...Object.values(bindings)));
  preference.value = 'dopamine';
  active.value = { id: 'desktop' };
  preference.value = 'dark';
  assert.deepEqual(changes, [['pairing', 'light'], ['pairing', 'dopamine']]);
  active.value = undefined;
  assert.deepEqual(changes.at(-1), ['pairing', 'dark']);
  scope.stop();
  preference.value = 'light';
  assert.equal(changes.length, 3);
});

test('账号目录推送取消迟到检查，多次断线只有一次读取，后台释放后拒收旧事件', async t => {
  const account = ref(), pageVisible = ref(true), statusKnown = ref(false), sources = [], pending = [];
  const EventSource = class extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor() { super(); this.readyState = EventSource.CONNECTING; sources.push(this); }
    close() { this.closed = true; this.readyState = EventSource.CLOSED; }
    send(value) { this.dispatchEvent(new MessageEvent('account', { data: JSON.stringify(value) })); }
  };
  const bindings = { watch, account, pageVisible, statusKnown, loading: ref(false), removing: ref(''), active: ref(), accountPath: '/relay/account', EventSource,
    readAccount: signal => new Promise(resolve => pending.push({ signal, resolve })), releaseConnection() {}, choose() {}, location: { reload() { assert.fail('有效推送不能退出账号'); } },
  };
  const scope = effectScope();
  scope.run(() => new Function(...Object.keys(bindings), accountWatch)(...Object.values(bindings)));
  t.after(() => scope.stop());
  const directory = { id: 'account', accountEvents: true, desktops: [{ id: 'pc', online: true }] };
  account.value = directory;
  await nextTick();
  sources[0].send(directory);
  sources[0].onerror();
  sources[0].onerror();
  assert.equal(pending.length, 1);
  sources[0].send({ ...directory, desktops: [{ id: 'pc', online: false }] });
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve(directory);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(account.value.desktops[0].online, false);
  assert.equal(statusKnown.value, true);
  pageVisible.value = false;
  await nextTick();
  assert.equal(sources[0].closed, true);
  sources[0].send(directory);
  sources[0].onerror();
  assert.equal(account.value.desktops[0].online, false);
  assert.equal(statusKnown.value, true);
  assert.equal(pending.length, 1);
  pageVisible.value = true;
  await nextTick();
  assert.equal(sources.length, 2);
  sources[1].send(directory);
  assert.equal(account.value.desktops[0].online, true);
});

test('账号目录流区分 CONNECTING 与 CLOSED，关闭后按既有定时回读恢复且持续失败不紧循环', async t => {
  const account = ref(), pageVisible = ref(true), statusKnown = ref(false), sources = [], pending = [], scheduled = [];
  const EventSource = class extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor() { super(); this.readyState = EventSource.CONNECTING; sources.push(this); }
    close() { this.closed = true; this.readyState = EventSource.CLOSED; }
    send(value) { this.dispatchEvent(new MessageEvent('account', { data: JSON.stringify(value) })); }
    fail(readyState) { this.readyState = readyState; this.onerror?.(); }
  };
  const setTimeout = (callback, delay) => {
    const timer = { callback, delay, cancelled: false };
    scheduled.push(timer);
    return timer;
  };
  const clearTimeout = timer => { if (timer) timer.cancelled = true; };
  const runTimer = timer => { timer.cancelled = true; timer.callback(); };
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  const bindings = {
    watch, account, pageVisible, statusKnown, loading: ref(false), removing: ref(''), active: ref(),
    accountPath: '/relay/account', EventSource, setTimeout, clearTimeout,
    readAccount: signal => new Promise((resolve, reject) => pending.push({ signal, resolve, reject })),
    releaseConnection() {}, choose() {}, location: { reload() { assert.fail('有效推送不能退出账号'); } },
  };
  const scope = effectScope();
  scope.run(() => new Function(...Object.keys(bindings), accountWatch)(...Object.values(bindings)));
  t.after(() => scope.stop());
  const directory = { id: 'account', accountEvents: true, desktops: [{ id: 'pc', online: true }] };
  account.value = directory;
  await nextTick();
  assert.equal(sources.length, 1);

  sources[0].fail(EventSource.CONNECTING);
  assert.equal(sources.length, 1);
  assert.equal(pending.length, 1);
  pending[0].resolve(directory);
  await flush();
  assert.equal(sources.length, 1);

  sources[0].fail(EventSource.CLOSED);
  assert.equal(sources[0].closed, true);
  assert.equal(pending.length, 2);
  pending[1].resolve(directory);
  await flush();
  assert.equal(sources.length, 1);
  const firstRetry = scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(firstRetry);

  runTimer(firstRetry);
  assert.equal(pending.length, 3);
  pending[2].resolve(directory);
  await flush();
  assert.equal(sources.length, 2);

  const firstReplacement = sources[1];
  firstReplacement.fail(EventSource.CLOSED);
  assert.equal(pending.length, 4);
  pending[3].resolve(directory);
  await flush();
  assert.equal(sources.length, 2);
  const secondRetry = scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(secondRetry);
  runTimer(secondRetry);
  assert.equal(pending.length, 5);
  pending[4].resolve(directory);
  await flush();
  assert.equal(sources.length, 3);

  const secondReplacement = sources[2];
  secondReplacement.fail(EventSource.CLOSED);
  assert.equal(pending.length, 6);
  pending[5].resolve(directory);
  await flush();
  assert.equal(sources.length, 3);
  const thirdRetry = scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(thirdRetry);
  runTimer(thirdRetry);
  assert.equal(pending.length, 7);
  pending[6].resolve(directory);
  await flush();
  assert.equal(sources.length, 4);

  sources[0].send({ ...directory, desktops: [{ id: 'pc', online: false }] });
  firstReplacement.send({ ...directory, desktops: [{ id: 'pc', online: false }] });
  secondReplacement.send({ ...directory, desktops: [{ id: 'pc', online: false }] });
  assert.equal(account.value.desktops[0].online, true);
  const recovered = sources[3];
  pageVisible.value = false;
  await nextTick();
  assert.equal(recovered.closed, true);
  recovered.send({ ...directory, desktops: [{ id: 'pc', online: false }] });
  assert.equal(account.value.desktops[0].online, true);
  pageVisible.value = true;
  await nextTick();
  assert.equal(sources.length, 5);
});

test('电脑列表收到已配对结果后清理待同步刷新，不再向宿主发旧请求', () => {
  const props = { open: true, computers: undefined };
  const loading = ref(false), error = ref(''), rows = shallowRef([]);
  const scheduled = [];
  let navigations = 0;
  const bindings = {
    props, loading, error, rows,
    navigateDesktopHost: () => { navigations++; },
    setTimeout: callback => { const timer = { callback, cancelled: false }; scheduled.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cancelled = true; },
  };
  const actions = new Function(...Object.keys(bindings), 'let retry;\n' + pickerActions + '\nreturn { refresh, receive };')(...Object.values(bindings));
  actions.receive({ detail: { desktops: [{ id: 'remote', name: '远程电脑', paired: false }] } });
  assert.equal(scheduled.length, 1);
  actions.receive({ detail: { desktops: [{ id: 'remote', name: '远程电脑', paired: true }] } });
  assert.equal(scheduled[0].cancelled, true);
  if (!scheduled[0].cancelled) scheduled[0].callback();
  assert.equal(navigations, 0);
});

test('无推送时复用首访快照，切后台停止轮询，回前台和移除完成后立即核对目录', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = ref(), pageVisible = ref(true), removing = ref(''), pending = [];
  const bindings = {
    watch, account, pageVisible, removing, loading: ref(false), statusKnown: ref(false), active: ref(),
    readAccount: signal => new Promise(resolve => pending.push({ signal, resolve })),
  };
  const scope = effectScope();
  scope.run(() => new Function(...Object.keys(bindings), accountWatch)(...Object.values(bindings)));
  t.after(() => scope.stop());
  account.value = { id: 'account', desktops: [] };
  await nextTick();
  t.mock.timers.tick(9_999);
  assert.deepEqual(pending, []);
  t.mock.timers.tick(1);
  assert.equal(pending.length, 1);
  pageVisible.value = false;
  await nextTick();
  assert.ok(pending[0].signal.aborted);
  t.mock.timers.tick(30_000);
  assert.equal(pending.length, 1);
  pageVisible.value = true;
  await nextTick();
  assert.equal(pending.length, 2);
  removing.value = 'pc';
  await nextTick();
  assert.ok(pending[1].signal.aborted);
  removing.value = '';
  await nextTick();
  assert.equal(pending.length, 3);
  pending[2].resolve({ id: 'account', desktops: [{ id: 'pc', online: true }] });
  pending[0].resolve({ id: 'account', desktops: [] });
  await nextTick();
  assert.equal(account.value.desktops[0].online, true);
});

function fixture(url, pairedIds = ['current', 'previous']) {
  const saved = new Map([['active:account', 'previous']]);
  const state = { workspaceApp: ref({ prepareDeviceSwitch: () => true }), loading: ref(false), accountError: ref(''), error: ref(''), account: ref(), desktops: ref([]), active: ref(), statusKnown: ref(false), pendingPairingLink: ref(), pickerOpen: ref(true), scanOpen: ref(true), pairingTarget: ref({}), remove: ref('previous') };
  state.binding = ref();
  const location = { href: url, origin: 'https://mobile.example', replace(href) { this.href = href; }, reload() {} };
  const history = { state: {}, replaceState(_, __, href) { location.href = href; } };
  const sessions = [];
  const worker = { controller: {}, register: async () => { throw new Error('已有控制器时不应阻塞进入聊天'); } };
  const bindings = { ...state, nextTick, location, history, props: { desktopWorkspace: false }, connectionDesktops: computed(() => state.desktops.value), window: { isSecureContext: true }, navigator: { serviceWorker: worker },
    desktopStatus: computed(() => state.account.value?.desktops.find(row => row.id === state.active.value?.id)?.online ? 'online' : 'offline'),
    request: async path => { sessions.push([state.active.value.id, path]); return { capabilities: {} }; },
    selectionKey: id => 'active:' + id, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
    readAccount: async () => ({ id: 'account', desktops: [{ id: 'current', name: '当前电脑', online: true }, { id: 'previous', name: '原电脑', online: false }] }),
    loadDesktops: async () => pairedIds.map(id => ({ id })), incomingLink: () => false, relayLinkAccountError,
    RelayConnection: class { request() {} close() {} }, bindRelayDesktop: () => () => {}, listenForRelayMedia: () => () => {}, cancelApproval() {} };
  const actions = new Function(...Object.keys(bindings), 'let initializationFailed, activeConnection, initialSession, releaseConnection, removalTrigger;\n' + actionsSource + '\nreturn { initialize, switchRemote, choose, openPicker, notifiedThreadOpened, session: () => initialSession };')(...Object.values(bindings));
  return { ...state, ...actions, saved, location, sessions, worker };
}

test('云端首次进入复用预取结果，401 不读取旧账号，重试才重新查询', async () => {
  const f = fixture('https://mobile.example/?desktop=current');
  await f.initialize(Promise.resolve(undefined));
  assert.equal(f.account.value, undefined);
  assert.deepEqual(f.sessions, []);
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
  assert.deepEqual(f.sessions, [['current', '/api/session']]);
});

test('通知冷启动优先链接所属电脑，保存后普通入口仍恢复同一台', async () => {
  const f = fixture('https://mobile.example/?desktop=current#thread=notice&account=account');
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
  assert.deepEqual(f.sessions, [['current', '/api/session']]);
  assert.deepEqual(await f.session(), { capabilities: {} });
  assert.equal(f.saved.get('active:account'), 'current');
  assert.equal(new URL(f.location.href).hash, '#thread=notice&account=account');
  f.location.href = 'https://mobile.example/';
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
});

test('通知首次接入等待 Worker 就绪，离线电脑不抢先请求会话', async () => {
  const f = fixture('https://mobile.example/?desktop=previous#thread=notice&account=account');
  const ready = Promise.withResolvers();
  f.worker.controller = null;
  f.worker.register = () => ready.promise;
  const attaching = f.initialize();
  await nextTick();
  assert.equal(f.active.value, undefined);
  f.worker.controller = {};
  ready.resolve();
  await attaching;
  assert.equal(f.active.value.id, 'previous');
  assert.equal(f.session(), undefined);
  assert.deepEqual(f.sessions, []);
});

test('通知目标的账号已切换、电脑已移除或手机未配对时说明原因并保留原电脑选择', async () => {
  for (const [target, account, paired, reason] of [
    ['current', 'former-account', ['current', 'previous'], /另一个账号/],
    ['removed', 'account', ['removed', 'previous'], /找不到链接指定的电脑/],
    ['current', 'account', ['previous'], /重新扫码.*当前电脑/],
  ]) {
    const f = fixture(`https://mobile.example/?desktop=${target}#thread=same-id&account=${account}`, paired);
    await f.initialize();
    assert.equal(f.active.value, undefined);
    assert.deepEqual(f.sessions, []);
    assert.match(f.error.value, reason);
    assert.equal(f.saved.get('active:account'), 'previous');
  }
});

test('已连接时用设备面板解释账号不匹配，保留当前配对和工作区', async () => {
  const f = fixture('https://mobile.example/?desktop=current');
  await f.initialize();
  const message = relayLinkAccountError(new URL('https://mobile.example/?desktop=current#thread=notice&account=former'), 'account');
  f.binding.value = { id: 'unconfirmed' };
  f.openPicker(message);
  assert.match(f.error.value, /另一个账号/);
  assert.equal(f.pickerOpen.value, true);
  assert.equal(f.scanOpen.value, false);
  assert.equal(f.binding.value, undefined);
  assert.equal(f.active.value.id, 'current');
  f.openPicker();
  assert.equal(f.error.value, '');
});

test('通知进入收起电脑列表、扫码、尚未确认的绑定与移除，保留当前配对', async () => {
  const f = fixture('https://mobile.example/?desktop=current');
  await f.initialize();
  f.saved.set('active:account', 'previous');
  f.binding.value = { id: 'previous' };
  f.notifiedThreadOpened();
  assert.equal(f.pickerOpen.value, false); assert.equal(f.scanOpen.value, false);
  assert.equal(f.binding.value, undefined);
  assert.equal(f.remove.value, ''); assert.equal(f.pairingTarget.value, undefined);
  assert.equal(f.active.value.id, 'current'); assert.equal(f.saved.get('active:account'), 'current');
  f.choose({ id: 'previous' });
  assert.equal(new URL(f.location.href).searchParams.get('desktop'), 'previous');
  assert.equal(f.saved.get('active:account'), 'previous');
});

test('桌面切换先检查未完成的操作，再原地换到指定电脑并清除原对话地址', async () => {
  const f = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=current#thread=original');
  f.location.replace = () => assert.fail('切换远程电脑不能重新加载页面');
  await f.initialize();
  f.workspaceApp.value.prepareDeviceSwitch = () => false;
  await f.switchRemote('previous');
  assert.equal(f.active.value.id, 'current');
  assert.equal(new URL(f.location.href).hash, '#thread=original');
  f.workspaceApp.value.prepareDeviceSwitch = () => true;
  await f.switchRemote('missing');
  assert.equal(f.active.value.id, 'current');
  await f.switchRemote('previous');
  assert.equal(f.active.value.id, 'previous');
  assert.equal(f.saved.get('active:account'), 'previous');
  assert.equal(f.location.href, 'https://mobile.example/?workspace=desktop&client=native&desktop=previous');
});

test('未完成操作阻止切换电脑，不改变选择缓存或地址', async () => {
  const f = fixture('https://mobile.example/?desktop=current&client=native');
  await f.initialize();
  f.workspaceApp.value.prepareDeviceSwitch = () => false;
  f.choose({ id: 'previous' });
  assert.equal(new URL(f.location.href).searchParams.get('desktop'), 'current');
  assert.equal(f.saved.get('active:account'), 'current');
  f.workspaceApp.value.prepareDeviceSwitch = () => true;
  f.choose({ id: 'previous' });
  assert.equal(new URL(f.location.href).searchParams.get('client'), 'native');
  assert.equal(new URL(f.location.href).searchParams.get('desktop'), 'previous');
});
