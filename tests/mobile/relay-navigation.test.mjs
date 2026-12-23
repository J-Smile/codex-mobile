import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ref, computed, watch, effectScope, nextTick } from 'vue';
import { relayLinkAccountError } from '../../apps/mobile/src/features/conversation/links.ts';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/RelayHome.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('RelayHome.ts', source, ts.ScriptTarget.Latest, true);
const methods = ['initialize', 'attachDesktop', 'switchRemote', 'choose', 'directoryUrl', 'closePicker', 'openPicker', 'notifiedThreadOpened'];
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.includes(node.name?.text)).map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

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
  const statement = ast.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'watch' && node.getText(ast).includes('accountId, _, onCleanup'));
  const code = ts.transpileModule(statement.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const account = ref(), pageVisible = ref(true), statusKnown = ref(false), sources = [], pending = [];
  const EventSource = class extends EventTarget {
    constructor() { super(); sources.push(this); }
    close() { this.closed = true; }
    send(value) { this.dispatchEvent(new MessageEvent('account', { data: JSON.stringify(value) })); }
  };
  const bindings = { watch, account, pageVisible, statusKnown, loading: ref(false), removing: ref(''), active: ref(), accountPath: '/relay/account', EventSource,
    readAccount: signal => new Promise(resolve => pending.push({ signal, resolve })), releaseConnection() {}, choose() {}, location: { reload() { assert.fail('有效推送不能退出账号'); } },
  };
  const scope = effectScope();
  scope.run(() => new Function(...Object.keys(bindings), code)(...Object.values(bindings)));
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
  const actions = new Function(...Object.keys(bindings), 'let initializationFailed, activeConnection, initialSession, releaseConnection, removalTrigger;\n' + compiled + '\nreturn { initialize, switchRemote, choose, openPicker, notifiedThreadOpened, session: () => initialSession };')(...Object.values(bindings));
  return { ...state, ...actions, saved, location, sessions, worker };
}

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
