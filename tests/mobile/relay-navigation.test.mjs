import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ref, computed, watch, effectScope, nextTick } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/RelayHome.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('RelayHome.ts', source, ts.ScriptTarget.Latest, true);
const methods = ['initialize', 'choose', 'directoryUrl', 'closePicker', 'notifiedThreadOpened'];
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.includes(node.name?.text)).map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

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
function fixture(url) {
  const saved = new Map([['active:account', 'previous']]);
  const state = { workspaceApp: ref({ prepareDeviceSwitch: () => true }), loading: ref(false), accountError: ref(''), account: ref(), desktops: ref([]), active: ref(), statusKnown: ref(false), pendingPairingLink: ref(), pickerOpen: ref(true), scanOpen: ref(true), pairingTarget: ref({}), remove: ref('previous') };
  const location = { href: url, origin: 'https://mobile.example', replace(href) { this.href = href; }, reload() {} };
  const history = { state: {}, replaceState(_, __, href) { location.href = href; } };
  const bindings = { ...state, location, history, props: { desktopWorkspace: false }, connectionDesktops: computed(() => state.desktops.value), window: { isSecureContext: true }, navigator: { serviceWorker: { controller: {}, register: async () => {} } },
    selectionKey: id => 'active:' + id, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
    readAccount: async () => ({ id: 'account', desktops: [{ id: 'current', name: '当前电脑' }, { id: 'previous', name: '原电脑' }] }),
    loadDesktops: async () => [{ id: 'current' }, { id: 'previous' }], incomingLink: () => false,
    RelayConnection: class { request() {} close() {} }, bindRelayDesktop: () => () => {}, listenForRelayMedia: () => () => {}, cancelApproval() {} };
  const actions = new Function(...Object.keys(bindings), 'let initializationFailed, activeConnection, releaseConnection, removalTrigger;\n' + compiled + '\nreturn { initialize, choose, notifiedThreadOpened };')(...Object.values(bindings));
  return { ...state, ...actions, saved, location };
}

test('通知冷启动优先链接所属电脑，保存后普通入口仍恢复同一台', async () => {
  const f = fixture('https://mobile.example/?desktop=current#thread=notice');
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
  assert.equal(f.saved.get('active:account'), 'current');
  assert.equal(new URL(f.location.href).hash, '#thread=notice');
  f.location.href = 'https://mobile.example/';
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
});

test('通知进入清理电脑列表、扫码和移除状态，保留当前配对', async () => {
  const f = fixture('https://mobile.example/?desktop=current');
  await f.initialize();
  f.saved.set('active:account', 'previous');
  f.notifiedThreadOpened();
  assert.equal(f.pickerOpen.value, false); assert.equal(f.scanOpen.value, false);
  assert.equal(f.remove.value, ''); assert.equal(f.pairingTarget.value, undefined);
  assert.equal(f.active.value.id, 'current'); assert.equal(f.saved.get('active:account'), 'current');
  f.choose({ id: 'previous' });
  assert.equal(new URL(f.location.href).searchParams.get('desktop'), 'previous');
  assert.equal(f.saved.get('active:account'), 'previous');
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
