import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';
import { ref, shallowRef, computed, watch, effectScope, nextTick } from 'vue';
import { request, threadUrl } from '../../apps/mobile/src/api.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';
import { relayLinkAccountError } from '../../apps/mobile/src/features/conversation/links.ts';
import { RelayConnection } from '../../apps/mobile/src/features/relay/connection.ts';
import { useDesktopAccess } from '../../apps/mobile/src/features/relay/useDesktopAccess.ts';
import { useRelayLatency } from '../../apps/mobile/src/features/relay/useRelayLatency.ts';
import { formatDesktopName } from '../../apps/mobile/src/features/relay/devices.ts';

function relayScriptAst(component) {
  const source = fs.readFileSync(new URL(`../../apps/mobile/src/features/relay/${component}.vue`, import.meta.url), 'utf8');
  const script = source.split('<script setup lang="ts">')[1].split('</script>')[0];
  return ts.createSourceFile(`${component}.ts`, script, ts.ScriptTarget.Latest, true);
}

const ast = relayScriptAst('RelayHome');
const methods = ['desktopLabel', 'initialize', 'retryInitialization', 'updateVisibility', 'attachDesktop', 'switchRemote', 'choose', 'directoryUrl', 'closePicker', 'openPicker', 'notifiedThreadOpened',
  'selectDesktop', 'scanForDesktop', 'closeScan', 'resetPairingTarget', 'incomingLink', 'add', 'removeFromAccount', 'signOut'];
const actionsSource = stripTypeScriptTypes(ast.statements.filter(node => ts.isFunctionDeclaration(node) ? methods.includes(node.name?.text)
  : ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => ['connectionDesktops', 'desktopPickerMessage', 'desktopStatus', 'pairingSession'].includes(entry.name.getText(ast))))
  .map(node => node.getText(ast)).join('\n'));
const latencySource = stripTypeScriptTypes(ast.statements.filter(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(entry => ['changingAccount', 'deviceRows', 'currentConnection'].includes(entry.name.getText(ast))
    || ['useDesktopAccess', 'useRelayLatency'].includes(entry.initializer?.expression?.getText(ast))))
  .map(node => node.getText(ast)).join('\n'));
const accountWatch = stripTypeScriptTypes(ast.statements.filter(node => ts.isFunctionDeclaration(node) ? ['canReadDirectory', 'signOut', 'directoryUrl'].includes(node.name?.text)
  : ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(ast) === 'watch'
    && node.getText(ast).includes('readAccount(')).map(node => node.getText(ast)).join('\n'));
const pickerAst = relayScriptAst('DesktopPicker');
const pickerActions = stripTypeScriptTypes(pickerAst.statements.filter(node => {
  if (ts.isVariableStatement(node)) return !['props', 'emit'].includes(node.declarationList.declarations[0].name.getText(pickerAst));
  if (ts.isFunctionDeclaration(node)) return ['cancelRetry', 'refresh', 'receive'].includes(node.name?.text);
  return ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(pickerAst) === 'watch';
}).map(node => node.getText(pickerAst)).join('\n'));

test('同名电脑仅附稳定短标识，唯一名称保留原文案', () => {
  const desktops = [
    { id: 'a'.repeat(64), name: '同名电脑' },
    { id: 'b'.repeat(64), name: '同名电脑' },
    { id: 'c'.repeat(64), name: '唯一电脑' },
  ];
  assert.equal(formatDesktopName(desktops[0].name, desktops[0].id, desktops), '同名电脑 · aaaaaaaa');
  assert.equal(formatDesktopName(desktops[1].name, desktops[1].id, desktops), '同名电脑 · bbbbbbbb');
  assert.equal(formatDesktopName(desktops[2].name, desktops[2].id, desktops), '唯一电脑');
  assert.equal(formatDesktopName('同名电脑', desktops[0].id, [desktops[0]]), '同名电脑');
});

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
  const bindings = { workspaceApp: ref(), props: {},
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
  const { account, pageVisible, statusKnown, sources, pending, directory, effects } = directoryFixture(t);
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
  assert.deepEqual(effects, []);
});

function directoryFixture(t, {
  account = ref(), active = ref(), statusKnown = ref(false), loading = ref(false),
  pageVisible = ref(true), accountAction = ref(''), removing = ref(''),
} = {}) {
  const sources = [], pending = [], scheduled = [];
  const effects = [];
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
  const logout = Promise.withResolvers();
  const bindings = { workspaceApp: ref(), props: {},
    watch, account, active, pageVisible, statusKnown, accountAction, loading, removing,
    changingAccount: computed(() => !!accountAction.value), error: ref(''),
    fetch: t.mock.fn(() => logout.promise), localStorage: { setItem: t.mock.fn() }, accountChangeKey: 'account-change',
    accountPath: '/relay/account', EventSource, setTimeout, clearTimeout,
    readAccount: signal => new Promise((resolve, reject) => pending.push({ signal, resolve, reject })),
    releaseConnection() { effects.push('release'); }, choose() { effects.push('choose'); },
    location: { origin: 'https://mobile.example', href: 'https://mobile.example/?desktop=pc',
      reload() { effects.push('reload'); }, replace(url) { effects.push(url); } },
  };
  const scope = effectScope();
  const signOut = scope.run(() => new Function(...Object.keys(bindings), accountWatch + '\nreturn signOut;')(...Object.values(bindings)));
  t.after(() => scope.stop());
  const directory = { id: 'account', accountEvents: true, desktops: [{ id: 'pc', online: true }] };
  return { ...bindings, sources, pending, scheduled, effects, directory, runTimer, flush, signOut, logout };
}

test('账号目录流区分 CONNECTING 与 CLOSED，关闭后按既有定时回读恢复且持续失败不紧循环', async t => {
  const { account, pageVisible, sources, pending, scheduled, directory, EventSource, runTimer, flush, effects } = directoryFixture(t);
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
  firstReplacement.fail(EventSource.CONNECTING);
  assert.equal(pending.length, 4);
  firstReplacement.fail(EventSource.CLOSED);
  assert.equal(firstReplacement.closed, true);
  assert.equal(pending.length, 4, '原生重连转为关闭时沿用在途补查');
  assert.equal(pending[3].signal.aborted, false);
  assert.deepEqual(scheduled.filter(timer => !timer.cancelled).map(timer => timer.delay), [8_000]);
  pending[3].resolve(directory);
  await flush();
  assert.equal(sources.length, 2);
  const retries = scheduled.filter(timer => !timer.cancelled);
  assert.deepEqual(retries.map(timer => timer.delay), [10_000]);
  runTimer(retries[0]);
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
  assert.deepEqual(effects, []);
});

for (const ok of [false, true]) {
  test(`退出时暂停目录且只提交一次，${ok ? '成功后只释放一次' : '失败后只恢复一条订阅'}，旧流与迟到回读失效`, async t => {
    const f = directoryFixture(t);
    f.account.value = f.directory;
    f.active.value = { id: 'pc' };
    await nextTick();
    const old = f.sources[0];
    old.fail(f.EventSource.CONNECTING);
    const leaving = f.signOut();
    const repeated = f.signOut();
    await nextTick();
    assert.deepEqual(f.fetch.mock.calls.map(call => call.arguments), [['/relay/account', { method: 'DELETE' }]]);
    assert.equal(old.closed, true);
    assert.equal(f.pending[0].signal.aborted, true);
    f.logout.resolve({ ok });
    await Promise.all([leaving, repeated]);
    await nextTick();
    if (!ok) {
      assert.match(f.error.value, /退出失败/);
      f.sources[1].send(f.directory);
    }
    old.send({ ...f.directory, desktops: [] });
    old.fail(f.EventSource.CLOSED);
    f.pending[0].resolve(undefined);
    await f.flush();
    assert.equal(f.pending.length, 1);
    assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
    assert.equal(f.localStorage.setItem.mock.callCount(), ok ? 1 : 0);
    assert.equal(f.sources.length, ok ? 1 : 2);
    assert.deepEqual(f.effects, ok ? ['release', 'https://mobile.example/'] : []);
    if (!ok) {
      assert.equal(f.statusKnown.value, true);
      assert.equal(f.active.value.id, 'pc');
    }
  });
}

test('旧账号的补查与新账号切换在同一轮完成，迟到的未登录结果不能关闭新电脑', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  await nextTick();
  f.sources[0].fail(f.EventSource.CONNECTING);
  f.pending[0].resolve(undefined);
  f.account.value = { ...f.directory, id: 'next', desktops: [{ id: 'next-pc', online: true }] };
  f.active.value = { id: 'next-pc' };
  await f.flush();
  assert.equal(f.sources[0].closed, true);
  assert.equal(f.sources.length, 2);
  assert.equal(f.account.value.id, 'next');
  assert.equal(f.active.value.id, 'next-pc');
  assert.deepEqual(f.effects, []);
});

test('不同账号切换到同 ID 电脑时，旧流、回退和迟到读取不能影响新订阅', async t => {
  const f = directoryFixture(t);
  const sharedDesktop = { id: 'same-desktop', name: '同一电脑', online: true };
  const previous = { ...f.directory, id: 'previous-account', desktops: [sharedDesktop] };
  const current = { ...f.directory, id: 'current-account', desktops: [sharedDesktop] };
  f.account.value = previous;
  await nextTick();

  const old = f.sources[0];
  old.fail(f.EventSource.CLOSED);
  f.pending[0].resolve(previous);
  await f.flush();
  const staleRetry = f.scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(staleRetry);
  f.runTimer(staleRetry);
  assert.equal(f.pending.length, 2);

  f.account.value = current;
  f.active.value = sharedDesktop;
  await nextTick();
  assert.equal(old.closed, true);
  assert.equal(f.pending[1].signal.aborted, true);
  assert.equal(f.sources.length, 2);
  const active = f.sources[1];
  active.fail(f.EventSource.CONNECTING);
  const currentRead = f.pending[2];

  old.send({ ...current, desktops: [] });
  f.pending[1].resolve({ ...current, desktops: [] });
  await f.flush();
  assert.equal(f.account.value.id, 'current-account');
  assert.deepEqual(f.account.value.desktops, [sharedDesktop]);
  assert.equal(f.pending.length, 3);
  assert.equal(currentRead.signal.aborted, false, '旧账号的回包不能取消新账号的补查');

  active.send({ ...current, desktops: [{ ...sharedDesktop, online: false }] });
  assert.equal(currentRead.signal.aborted, true, '只有当前订阅能接管新账号的补查');
  currentRead.resolve({ ...current, desktops: [] });
  await f.flush();
  assert.equal(f.account.value.desktops[0].online, false);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
  assert.deepEqual(f.effects, []);
});

test('目录原生重连先返回新账号时只重载一次，旧补查不能恢复同编号电脑', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  f.active.value = { id: 'pc' };
  await nextTick();
  const [stream] = f.sources;
  stream.fail(f.EventSource.CONNECTING);
  stream.send({ ...f.directory, id: 'next' });
  assert.equal(f.pending[0].signal.aborted, true);
  f.pending[0].resolve(f.directory);
  await f.flush();
  assert.equal(stream.closed, true);
  assert.equal(f.account.value, undefined);
  assert.equal(f.active.value, undefined);
  assert.deepEqual(f.effects, ['release', 'reload']);
  assert.equal(f.sources.length, 1);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
});

test('轮询发现会话换号时仅释放并重载，不用另一账号的能力抢先建流', async t => {
  const f = directoryFixture(t);
  f.account.value = { ...f.directory, accountEvents: false };
  await nextTick();
  f.runTimer(f.scheduled.find(timer => timer.delay === 10_000));
  f.pending[0].resolve({ ...f.directory, id: 'next' });
  await f.flush();
  assert.deepEqual(f.effects, ['release', 'reload']);
  assert.equal(f.sources.length, 0);
  assert.equal(f.account.value, undefined);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
});

test('推送取消的旧补查晚于新断流回读结束，不能重新推迟已安排的重连', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  await nextTick();
  const current = f.sources[0];
  current.fail(f.EventSource.CONNECTING);
  current.send(f.directory);
  current.fail(f.EventSource.CLOSED);
  f.pending[1].resolve(f.directory);
  await f.flush();
  const retry = f.scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(retry);
  assert.equal(f.pending[0].signal.aborted, true);
  f.pending[0].reject(new Error('旧读取已取消'));
  await f.flush();
  assert.equal(retry.cancelled, false);
  assert.equal(f.scheduled.filter(timer => timer.delay === 10_000).length, 1);
  f.runTimer(retry);
  assert.equal(f.pending.length, 3);
  f.pending[2].resolve(f.directory);
  await f.flush();
  assert.equal(f.sources.length, 2);
  assert.deepEqual(f.effects, []);
});

test('流关闭后补查超时，只等待一次十秒回退再读取并恢复订阅', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  await nextTick();
  const old = f.sources[0];
  old.send(f.directory);
  old.fail(f.EventSource.CLOSED);
  const liveTimers = () => f.scheduled.filter(timer => !timer.cancelled);
  assert.deepEqual(liveTimers().map(timer => timer.delay), [8_000]);
  f.runTimer(liveTimers()[0]);
  assert.equal(f.pending[0].signal.aborted, true);
  f.pending[0].reject(f.pending[0].signal.reason);
  await f.flush();
  old.fail(f.EventSource.CLOSED);
  assert.equal(f.statusKnown.value, false);
  assert.equal(f.sources.length, 1);
  assert.equal(f.pending.length, 1);
  assert.deepEqual(liveTimers().map(timer => timer.delay), [10_000]);
  f.runTimer(liveTimers()[0]);
  assert.equal(f.pending.length, 2);
  f.pending[1].resolve(f.directory);
  await f.flush();
  assert.equal(f.sources.length, 2);
  assert.equal(f.statusKnown.value, true);
  assert.deepEqual(liveTimers(), []);
  assert.deepEqual(f.effects, []);
});

test('推送降级到轮询后退出账号，已取消的定时器不能干扰退出失败后的恢复', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  await nextTick();
  const old = f.sources[0];
  old.fail(f.EventSource.CONNECTING);
  f.pending[0].resolve({ ...f.directory, accountEvents: false });
  await f.flush();
  assert.equal(old.closed, true);
  const timer = f.scheduled.find(entry => !entry.cancelled && entry.delay === 10_000);
  assert.ok(timer);
  f.accountAction.value = 'sign-out';
  await nextTick();
  assert.equal(timer.cancelled, true);
  f.accountAction.value = '';
  await nextTick();
  assert.equal(f.pending.length, 2);
  f.pending[1].resolve(f.directory);
  await f.flush();
  f.runTimer(timer);
  old.fail(f.EventSource.CLOSED);
  assert.equal(f.pending.length, 2);
  assert.equal(f.sources.length, 2);
  assert.deepEqual(f.scheduled.filter(entry => !entry.cancelled), []);
  assert.deepEqual(f.effects, []);
});

test('同一前台目录降级为轮询，读取失败后只安排一次回读，恢复推送即停止轮询', async t => {
  const f = directoryFixture(t);
  f.account.value = f.directory;
  f.active.value = { id: 'pc' };
  await nextTick();
  const old = f.sources[0];
  old.fail(f.EventSource.CONNECTING);
  f.pending[0].resolve({ ...f.directory, accountEvents: false });
  await f.flush();
  assert.equal(old.closed, true);

  const poll = () => {
    const timers = f.scheduled.filter(timer => !timer.cancelled);
    assert.deepEqual(timers.map(timer => timer.delay), [10_000]);
    f.runTimer(timers[0]);
  };
  poll();
  f.pending[1].reject(new Error('目录读取失败'));
  await f.flush();
  assert.equal(f.statusKnown.value, false);
  assert.deepEqual(f.account.value.desktops, f.directory.desktops);
  poll();
  f.pending[2].resolve(f.directory);
  await f.flush();
  assert.equal(f.sources.length, 2);
  f.sources[1].send({ ...f.directory, desktops: [{ id: 'pc', online: false }] });
  old.send({ ...f.directory, desktops: [] });
  old.fail(f.EventSource.CLOSED);
  assert.equal(f.statusKnown.value, true);
  assert.equal(f.account.value.desktops[0].online, false);
  assert.equal(f.pending.length, 3);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
  assert.deepEqual(f.effects, []);
});

test('回前台从轮询升级到推送后，后台取消的旧读取失败不清在线状态或重开轮询', async t => {
  const f = directoryFixture(t);
  f.account.value = { ...f.directory, accountEvents: false };
  await nextTick();
  f.runTimer(f.scheduled.find(timer => timer.delay === 10_000));
  f.pageVisible.value = false;
  await nextTick();
  assert.equal(f.pending[0].signal.aborted, true);
  f.pageVisible.value = true;
  await nextTick();
  f.pending[1].resolve(f.directory);
  await f.flush();
  f.sources[0].send(f.directory);
  f.pending[0].reject(new Error('后台取消的旧读取'));
  await f.flush();
  assert.equal(f.statusKnown.value, true);
  assert.equal(f.account.value.desktops[0].online, true);
  assert.equal(f.pending.length, 2);
  assert.equal(f.sources.length, 1);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);
  assert.deepEqual(f.effects, []);
});

function pickerFixture(t, { hidden = false, computers } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = effectScope();
  t.after(() => scope.stop());
  const props = ref({ open: true, computers }).value;
  const document = Object.assign(new EventTarget(), { hidden });
  const window = new EventTarget();
  const requests = [];
  const bindings = { props, document, window, watch, computed, ref, shallowRef, formatDesktopName, navigateDesktopHost: path => requests.push(path) };
  const refresh = scope.run(() => new Function(...Object.keys(bindings), pickerActions + '\nreturn refresh;')(...Object.values(bindings)));
  return {
    props, requests, document, window, refresh,
    reply(detail) { window.dispatchEvent(new CustomEvent('codex-workspace-computers', { detail })); },
    hide(value) { document.hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
  };
}

test('电脑列表收到已配对结果后清理待同步刷新，不再向宿主发旧请求', t => {
  const f = pickerFixture(t);
  f.reply({ desktops: [{ id: 'remote', paired: false }] });
  t.mock.timers.tick(4_999);
  assert.deepEqual(f.requests, ['computers']);
  t.mock.timers.tick(1);
  assert.equal(f.requests.length, 2);
  f.refresh();
  assert.equal(f.requests.length, 2, '自动刷新尚未回包时手动操作不重复读取');
  f.reply({ desktops: [{ id: 'remote', paired: false }] });
  f.reply({ desktops: [{ id: 'remote', paired: true }] });
  t.mock.timers.tick(5_000);
  f.hide(true);
  f.hide(false);
  assert.equal(f.requests.length, 2);
});

test('本机电脑列表后台暂停待同步刷新，前台复用在途读取，关闭后不再唤醒', async t => {
  const f = pickerFixture(t, { hidden: true });
  const pending = { desktops: [{ id: 'remote', paired: false }] };
  assert.deepEqual(f.requests, []);
  f.hide(false);
  f.reply(pending);
  t.mock.timers.tick(4_999);
  f.hide(true);
  t.mock.timers.tick(30_000);
  assert.deepEqual(f.requests, ['computers']);
  f.hide(false);
  f.hide(true);
  f.hide(false);
  assert.equal(f.requests.length, 2, '等待宿主回包时不重复读取');
  f.hide(true);
  f.reply(pending);
  t.mock.timers.tick(30_000);
  assert.equal(f.requests.length, 2, '后台回包不续排刷新');
  f.hide(false);
  assert.equal(f.requests.length, 3);
  f.reply(pending);
  f.props.open = false;
  await nextTick();
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0);
  assert.equal(getEventListeners(f.window, 'codex-workspace-computers').length, 0);
  t.mock.timers.tick(5_000);
  assert.equal(f.requests.length, 3);
});

test('本机目录为空或读取失败时保留手动刷新', t => {
  const f = pickerFixture(t);
  for (const detail of [{ desktops: [] }, { error: '读取失败' }]) {
    const count = f.requests.length;
    f.reply(detail);
    f.hide(true);
    f.hide(false);
    t.mock.timers.tick(10_000);
    assert.equal(f.requests.length, count);
    f.refresh();
    f.refresh();
    assert.equal(f.requests.length, count + 1, '空列表或失败后可重试，连续操作只发一次');
  }
});

test('已有云站目录的切换面板不监听本机目录或发起宿主刷新', t => {
  const f = pickerFixture(t, { computers: () => [{ id: 'remote', paired: false }] });
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0);
  assert.equal(getEventListeners(f.window, 'codex-workspace-computers').length, 0);
  f.hide(true);
  f.hide(false);
  assert.deepEqual(f.requests, []);
});

test('无推送时复用首访快照，后台和云端移除暂停目录读取，仅清除手机配对不中断读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = ref(), pageVisible = ref(true), removing = ref(''), pending = [];
  const bindings = { workspaceApp: ref(), props: {},
    watch, account, pageVisible, removing, accountAction: ref(''), loading: ref(false), statusKnown: ref(false), active: ref(),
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
  removing.value = 'phone';
  await nextTick();
  assert.equal(pending[1].signal.aborted, false);
  removing.value = '';
  await nextTick();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].signal.aborted, false);
  removing.value = 'account';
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

function fixture(url, pairedIds = ['current', 'previous'], pairingBindings) {
  const saved = new Map([['active:account', 'previous']]);
  const state = { workspaceApp: ref({ prepareDeviceSwitch: () => true }), loading: ref(false), accountError: ref(''), error: ref(''), account: ref(), desktops: shallowRef([]), active: ref(), statusKnown: ref(false), pendingPairingLink: ref(), pickerOpen: ref(true), scanOpen: ref(true), pairingTarget: ref({}), remove: ref('previous') };
  state.binding = ref();
  state.pairing = ref(false);
  state.removing = ref('');
  const location = { href: url, origin: 'https://mobile.example', replace(href) { this.href = href; }, reload() {} };
  const history = { state: {}, replaceState(_, __, href) { location.href = href; } };
  const sessions = [], sessionReplies = [];
  const worker = Object.assign(new EventTarget(), {
    controller: {}, register: async () => { throw new Error('已有控制器时不应阻塞进入聊天'); },
  });
  const desktopWorkspace = new URL(url).searchParams.get('workspace') === 'desktop';
  const bindings = { ...state, computed, nextTick, formatDesktopName, location, history, props: { desktopWorkspace }, nativeWorkspace: desktopWorkspace, legacyLogin: false, workspaceIdentity: ref({}),
    createPhoneIdentity: () => ({}), loadClientIdentity: async (_, identity) => identity,
    window: { isSecureContext: true }, navigator: { serviceWorker: worker },
    request: async path => { sessions.push([state.active.value.id, path]); return sessionReplies.shift() ?? { capabilities: {} }; },
    selectionKey: id => 'active:' + id, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
    readAccount: async () => ({ id: 'account', sourceDesktopId: desktopWorkspace ? 'local' : undefined, desktops: [
      { id: 'current', name: '当前电脑', online: true, publicKey: desktopWorkspace || pairedIds.includes('current') ? 'current-key' : undefined },
      { id: 'previous', name: '原电脑', online: false, publicKey: desktopWorkspace || pairedIds.includes('previous') ? 'previous-key' : undefined },
    ] }),
    loadDesktops: async () => pairedIds.map(id => ({ id })), relayLinkAccountError,
    RelayConnection: class { request() {} close() {} }, bindRelayDesktop: () => () => {}, listenForRelayMedia: () => () => {}, cancelApproval() {}, ...pairingBindings };
  const actions = new Function(...Object.keys(bindings),
    'let initializationFailed, activeConnection, initialSession, releaseConnection, removalTrigger, approvalRequest;\n'
    + actionsSource + (pairingBindings ? '\n' + pairingWatch : '')
    + (bindings.useRelayLatency ? '\n' + latencySource : '')
    + '\nreturn { initialize, retryInitialization, updateVisibility, switchRemote, choose, desktopPickerMessage, openPicker, closePicker, selectDesktop, scanForDesktop, closeScan, incomingLink, add, removeFromAccount, signOut, notifiedThreadOpened, session: () => initialSession, connection: () => activeConnection };')(...Object.values(bindings));
  return { ...state, ...actions, saved, location, sessions, sessionReplies, worker };
}

test('云端首次进入复用预取结果，401 不读取旧账号，重试才重新查询', async t => {
  const f = fixture('https://mobile.example/?desktop=current');
  const register = t.mock.method(f.worker, 'register');
  await f.initialize(Promise.resolve(undefined));
  assert.equal(f.account.value, undefined);
  assert.deepEqual(f.sessions, []);
  await f.initialize();
  assert.equal(f.active.value.id, 'current');
  assert.deepEqual(f.sessions, [['current', '/api/session']]);
  assert.equal(register.mock.callCount(), 0, '已有控制器时首次进入和重试都不应重新注册');
});

function retryFixture(t, url, pairedIds, overrides) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const pageVisible = ref(true);
  const app = scope.run(() => fixture(url, pairedIds, {
    watch, pageVisible, changingAccount: ref(false), ...overrides,
  }));
  return { ...app, pageVisible };
}

test('非安全入口同时缺少 Service Worker 时优先提示 HTTPS，不读取账号', async t => {
  const readAccount = t.mock.fn();
  const app = retryFixture(t, 'http://mobile.example/', [], {
    window: { isSecureContext: false }, navigator: {}, readAccount,
  });
  await app.initialize();
  assert.match(app.accountError.value, /HTTPS/);
  assert.doesNotMatch(app.accountError.value, /Service Worker/);
  assert.equal(readAccount.mock.callCount(), 0);
  assert.equal(app.loading.value, false);
});

for (const desktop of [false, true]) {
  test(`HTTPS 下的${desktop ? '桌面工作区' : '普通网页'}缺少 Service Worker 时提示换用浏览器，恢复后可重试`, async t => {
    const navigator = {};
    const url = 'https://mobile.example/?desktop=current' + (desktop ? '&workspace=desktop&client=native' : '');
    const app = retryFixture(t, url, ['current'], { navigator });
    await app.initialize();
    const message = desktop ? app.desktopPickerMessage.value : app.accountError.value;
    assert.match(message, /Service Worker/);
    assert.match(message, desktop ? /返回本机.*浏览器.*云端首页/ : /Safari.*Chrome.*打开此页/);
    assert.doesNotMatch(message, /HTTPS/);
    assert.equal(app.account.value, undefined);
    assert.deepEqual(app.sessions, []);

    navigator.serviceWorker = app.worker;
    app.retryInitialization();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.accountError.value, '');
    assert.deepEqual(app.sessions, [['current', '/api/session']]);
  });
}

test('首访账号预取失败后，回前台与连续重试只读取一次新目录并预取一次会话', async t => {
  const retry = Promise.withResolvers();
  const readAccount = t.mock.fn(() => retry.promise);
  const document = { hidden: false };
  const changingAccount = ref(false);
  const app = retryFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    readAccount, document, changingAccount,
  });
  await app.initialize(Promise.reject(new Error('账号目录暂不可用')));
  assert.equal(app.accountError.value, '账号目录暂不可用');
  changingAccount.value = true;
  app.retryInitialization();
  changingAccount.value = false;
  document.hidden = true;
  app.updateVisibility();
  app.retryInitialization();
  assert.equal(readAccount.mock.callCount(), 0, '后台或账号操作期间不重新读取目录');

  document.hidden = false;
  app.updateVisibility();
  assert.equal(app.loading.value, true);
  app.retryInitialization();
  assert.equal(readAccount.mock.callCount(), 1);
  assert.deepEqual(app.sessions, []);
  retry.resolve({ id: 'account', desktops: [{ id: 'current', name: '当前电脑', online: true }] });
  await new Promise(resolve => setImmediate(resolve));
  app.retryInitialization();
  assert.equal(readAccount.mock.callCount(), 1);
  assert.equal(app.accountError.value, '');
  assert.equal(app.loading.value, false);
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
});

test('桌面预取过期后，普通账号目录不能接管同编号电脑，恢复设备会话才预取', async t => {
  const target = { id: 'current', name: '远程电脑', online: true, publicKey: 'remote-key' };
  const readAccount = t.mock.fn(async () => ({ id: 'next', sourceDesktopId: 'local', desktops: [target] }));
  readAccount.mock.mockImplementationOnce(async () => ({ id: 'account', desktops: [target] }));
  const loadDesktops = t.mock.fn(async () => [target]);
  const app = retryFixture(t, 'https://mobile.example/?workspace=desktop&client=native&desktop=current', [], {
    readAccount, loadDesktops,
  });
  await app.initialize(Promise.resolve(undefined));
  assert.match(app.accountError.value, /电脑连接已过期/);
  assert.equal(readAccount.mock.callCount(), 0);
  app.retryInitialization();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(app.accountError.value, /返回客户端/);
  assert.equal(app.account.value, undefined);
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);

  app.retryInitialization();
  app.retryInitialization();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readAccount.mock.callCount(), 2);
  assert.equal(loadDesktops.mock.callCount(), 0);
  assert.equal(app.accountError.value, '');
  assert.equal(app.active.value.authorization, 'account');
  assert.equal(app.active.value.publicKey, target.publicKey);
  assert.equal(app.saved.get('active:account'), 'previous');
  assert.equal(app.saved.get('active:next'), 'current');
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
});

test('桌面直达只在目标缺少互访公钥时提示同步，补齐后主动选择才预取', async t => {
  const target = { id: 'previous', name: '目标电脑', online: true };
  const other = { id: 'current', name: '另一台电脑', online: true };
  const directory = {
    id: 'account', accountEvents: true, sourceDesktopId: 'local',
    desktops: [other, target],
  };
  const app = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=previous', []);
  const f = directoryFixture(t, app);

  await app.initialize(Promise.resolve(directory));
  await nextTick();
  const hint = '请在「目标电脑」的客户端登录账号并开启远程访问。';
  assert.equal(app.desktopPickerMessage.value, hint);
  const ready = { ...other, publicKey: 'current-key' };
  f.sources[0].send({ ...directory, desktops: [ready, target] });
  await nextTick();
  assert.equal(app.desktopPickerMessage.value, hint);
  await app.switchRemote(target.id);
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);

  f.sources[0].send({ ...directory, desktops: [ready, { ...target, publicKey: 'previous-key' }] });
  await nextTick();
  assert.equal(app.desktopPickerMessage.value, '');
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);

  await app.switchRemote(target.id);
  assert.equal(app.active.value.id, target.id);
  assert.deepEqual(app.sessions, [[target.id, '/api/session']]);
});

test('桌面直达公钥补齐后的断流回读不能覆盖新目录或重复预取', async t => {
  const target = { id: 'previous', name: '目标电脑', online: true };
  const directory = {
    id: 'account', accountEvents: true, sourceDesktopId: 'local',
    desktops: [{ id: 'current', name: '本机', online: true, publicKey: 'current-key' }, target],
  };
  const app = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=previous', []);
  const f = directoryFixture(t, app);
  const recovered = () => ({
    ...directory,
    desktops: directory.desktops.map(desktop => desktop.id === target.id
      ? { ...desktop, publicKey: 'previous-key' }
      : desktop),
  });

  await app.initialize(Promise.resolve(directory));
  await nextTick();
  const first = f.sources[0];
  first.fail(f.EventSource.CLOSED);
  f.pending[0].resolve(directory);
  await f.flush();
  const retry = f.scheduled.find(timer => !timer.cancelled && timer.delay === 10_000);
  assert.ok(retry);
  f.runTimer(retry);
  f.pending[1].resolve(directory);
  await f.flush();
  assert.equal(f.sources.length, 2);

  const current = f.sources[1];
  current.fail(f.EventSource.CONNECTING);
  assert.equal(f.pending.length, 3);
  app.openPicker('当前账号与链接不匹配');
  current.send(recovered());
  assert.equal(f.pending[2].signal.aborted, true);
  f.pending[2].resolve(directory);
  await f.flush();
  assert.equal(app.desktopPickerMessage.value, '当前账号与链接不匹配');
  assert.equal(app.account.value.desktops.find(desktop => desktop.id === target.id).publicKey, 'previous-key');
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);
  assert.deepEqual(f.scheduled.filter(timer => !timer.cancelled), []);

  await app.switchRemote(target.id);
  assert.deepEqual(app.sessions, [[target.id, '/api/session']]);
});

test('桌面直达目标移除后同编号带新公钥重现，移除期间不预取且选择使用当前目录', async t => {
  const target = { id: 'previous', name: '目标电脑', online: true };
  const current = { id: 'current', name: '本机', online: true, publicKey: 'current-key' };
  const directory = { id: 'account', accountEvents: true, sourceDesktopId: 'local', desktops: [current, target] };
  const app = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=previous', []);
  const f = directoryFixture(t, app);

  await app.initialize(Promise.resolve(directory));
  await nextTick();
  f.sources[0].send({ ...directory, desktops: [current] });
  await nextTick();
  await app.switchRemote(target.id);
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);

  const reappeared = { ...target, publicKey: 'reappeared-key' };
  f.sources[0].send({ ...directory, desktops: [current, reappeared] });
  await nextTick();
  assert.equal(app.active.value, undefined);
  assert.deepEqual(app.sessions, []);

  await app.switchRemote(target.id);
  assert.equal(app.active.value.publicKey, reappeared.publicKey);
  assert.deepEqual(app.sessions, [[target.id, '/api/session']]);
});

test('手机配对读取失败后换号重试，同编号电脑不继承旧选择，目录只订阅新账号', async t => {
  const first = Promise.withResolvers();
  const desktop = { id: 'previous', name: '共用电脑', online: true };
  const directory = { id: 'account', accountEvents: true, desktops: [desktop] };
  const loadDesktops = t.mock.fn(async () => [desktop]);
  loadDesktops.mock.mockImplementationOnce(() => first.promise);
  const app = retryFixture(t, 'https://mobile.example/', [], {
    loadDesktops,
    readAccount: async () => ({ ...directory, id: 'next' }),
  });
  const { sources } = directoryFixture(t, app);
  const opening = app.initialize(Promise.resolve(directory));
  await nextTick();
  assert.equal(app.loading.value, true);
  assert.equal(app.account.value, undefined);
  first.reject(new Error('本机配对暂时不可读'));
  await opening;
  assert.match(app.accountError.value, /本机配对暂时不可读/);
  assert.equal(sources.length, 0);
  assert.deepEqual(app.sessions, []);

  app.retryInitialization();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadDesktops.mock.calls.map(call => call.arguments), [['account'], ['next']]);
  assert.equal(app.accountError.value, '');
  assert.equal(app.account.value.id, 'next');
  assert.equal(sources.length, 1);
  assert.deepEqual(app.desktops.value, [desktop]);
  assert.equal(app.active.value, undefined);
  assert.equal(app.saved.get('active:account'), 'previous');
  assert.equal(app.saved.has('active:next'), false);
  assert.deepEqual(app.sessions, []);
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

test('首访等待 Worker 注册时切后台，接管后回前台只绑定链接电脑一次并开启一条目录流', async t => {
  const document = { hidden: false };
  const desktops = ['previous', 'current'].map(id => ({ id, name: id, online: true }));
  const readAccount = t.mock.fn(async () => ({ id: 'account', accountEvents: true, desktops }));
  const bindRelayDesktop = t.mock.fn(() => () => {});
  const app = retryFixture(t, 'https://mobile.example/?desktop=current', ['previous', 'current'], {
    document, readAccount, bindRelayDesktop, RelayConnection,
  });
  const directory = directoryFixture(t, app);
  const registration = Promise.withResolvers();
  app.worker.controller = null;
  app.worker.register = t.mock.fn(() => registration.promise);
  const opening = app.initialize(readAccount());
  await nextTick();
  assert.equal(app.worker.register.mock.callCount(), 1);
  document.hidden = true;
  app.updateVisibility();
  registration.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getEventListeners(app.worker, 'controllerchange').length, 1);
  assert.equal(bindRelayDesktop.mock.callCount(), 0);
  assert.deepEqual(app.sessions, []);

  app.worker.controller = {};
  app.worker.dispatchEvent(new Event('controllerchange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(directory.sources.length, 0);
  assert.equal(directory.pending.length, 0);

  document.hidden = false;
  app.updateVisibility();
  app.retryInitialization();
  await opening;
  await nextTick();
  assert.equal(readAccount.mock.callCount(), 1);
  assert.deepEqual(bindRelayDesktop.mock.calls.map(call => call.arguments.slice(0, 2)), [['account', 'current']]);
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
  assert.equal(app.active.value.id, 'current');
  assert.equal(directory.sources.length, 1);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.effects, []);
});

test('首访目录已预取但 Worker 尚未接管时，旧账号通知不能打开同编号电脑', async () => {
  const f = fixture('https://mobile.example/?desktop=current#thread=same-id&account=account');
  f.worker.controller = null;
  f.worker.register = async () => {};
  const snapshot = { id: 'account', desktops: [{ id: 'current', online: true }] };
  const opening = f.initialize(Promise.resolve(snapshot));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.loading.value, true);
  assert.deepEqual(f.sessions, []);

  f.location.href = 'https://mobile.example/?desktop=current#thread=same-id&account=former';
  f.worker.controller = {};
  f.worker.dispatchEvent(new Event('controllerchange'));
  await opening;
  assert.equal(getEventListeners(f.worker, 'controllerchange').length, 0);
  assert.deepEqual(f.account.value, snapshot);
  assert.match(f.error.value, /另一个账号/);
  assert.equal(f.active.value, undefined);
  assert.equal(f.saved.get('active:account'), 'previous');
  assert.deepEqual(f.sessions, []);
});

test('Worker 接管超时后清理监听，迟到事件不启用旧快照，重试只加载新账号配对', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const desktops = [{ id: 'current', online: true }];
  const loadDesktops = t.mock.fn(async () => [{ id: 'current' }]);
  const app = retryFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    loadDesktops,
    readAccount: async () => ({ id: 'next', desktops }),
  });
  app.worker.controller = null;
  app.worker.register = async () => {};
  const opening = app.initialize(Promise.resolve({ id: 'account', desktops }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getEventListeners(app.worker, 'controllerchange').length, 1);
  t.mock.timers.tick(15_000);
  await opening;
  assert.match(app.accountError.value, /网页组件加载失败/);
  assert.equal(getEventListeners(app.worker, 'controllerchange').length, 0);
  app.worker.controller = {};
  app.worker.dispatchEvent(new Event('controllerchange'));
  assert.equal(loadDesktops.mock.callCount(), 0);
  assert.deepEqual(app.sessions, []);

  app.retryInitialization();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(loadDesktops.mock.calls.map(call => call.arguments), [['next']]);
  assert.equal(app.accountError.value, '');
  assert.equal(app.saved.get('active:account'), 'previous');
  assert.equal(app.saved.get('active:next'), 'current');
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
});

test('通知目标的账号已切换、电脑已移除或手机未配对时说明原因并保留原电脑选择', async () => {
  for (const [target, account, paired, reason] of [
    ['current', 'former-account', ['current', 'previous'], /另一个账号/],
    ['removed', 'account', ['removed', 'previous'], /找不到链接指定的电脑/],
    ['current', 'account', ['previous'], /当前电脑.*登录账号并开启远程访问/],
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

test('扫码窗挂载前关闭列表、点回当前电脑或切换被拦截时取消扫码', async () => {
  for (const exit of ['close', 'current', 'blocked']) {
    const f = fixture('https://mobile.example/?desktop=current');
    await f.initialize();
    const target = { id: 'pending', name: '待配对电脑' };
    f.account.value.desktops.push(target);
    f.openPicker();
    f.selectDesktop(target);
    assert.equal(f.scanOpen.value, true);
    assert.equal(f.pairingTarget.value.id, target.id);
    if (exit === 'close') f.closePicker();
    if (exit === 'current') f.selectDesktop(f.active.value, f.active.value);
    if (exit === 'blocked') {
      f.workspaceApp.value.prepareDeviceSwitch = () => false;
      f.selectDesktop({ id: 'previous' }, { id: 'previous' });
    }
    await nextTick();
    assert.equal(f.pickerOpen.value, false);
    assert.equal(f.scanOpen.value, false);
    assert.equal(f.pairingTarget.value, undefined);
    assert.equal(f.saved.get('active:account'), 'current');
    f.openPicker();
    assert.equal(f.scanOpen.value, false);
    assert.equal(f.pairingTarget.value, undefined);
  }
});

test('主目录退出指定电脑的扫码后，主动添加电脑可以不指定目标', async () => {
  const f = fixture('https://mobile.example/', []);
  await f.initialize();
  assert.equal(f.active.value, undefined);
  f.closePicker();
  f.selectDesktop(f.account.value.desktops[0]);
  f.closeScan();
  assert.equal(f.pairingTarget.value, undefined);
  f.scanForDesktop();
  assert.equal(f.scanOpen.value, true);
  assert.equal(f.pairingTarget.value, undefined);
});

const pairingWatch = stripTypeScriptTypes(ast.statements.find(node =>
  ts.isExpressionStatement(node) && node.getText(ast).startsWith('watch(account,')).getText(ast));

async function pairingFixture(t, { url = 'https://mobile.example/?desktop=current', ...overrides } = {}) {
  const bindings = { workspaceApp: ref(), props: {},
    watch, link: ref('粘贴内容'), changingAccount: ref(false), approval: ref(),
    directoryFeedback: ref(), pickerFeedback: ref({ focus: t.mock.fn() }), forgetDesktop: async () => {}, ...overrides,
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const app = scope.run(() => fixture(url, ['current'], bindings));
  const { sources, flush } = directoryFixture(t, app);
  const current = { id: 'current', name: '当前电脑', online: true };
  const target = { id: 'pending', name: '待配对电脑', online: true };
  const directory = { id: 'account', accountEvents: true, desktops: [current, target] };
  await app.initialize(Promise.resolve(directory));
  await nextTick();
  app.openPicker();
  app.selectDesktop(target);
  return { ...app, ...bindings, target, flush,
    push: (desktops, id = directory.id) => sources[0].send({ ...directory, id, desktops: [current, ...desktops] }) };
}

async function latencyFixture(t, url, pairedIds, overrides) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const health = [], probes = [], closed = [];
  const pendingRequest = signal => {
    const request = Promise.withResolvers();
    signal.addEventListener('abort', () => request.reject(signal.reason), { once: true });
    return request;
  };
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    health.push({ url, signal });
    return pendingRequest(signal).promise;
  });
  const previousLocation = globalThis.location;
  globalThis.location = new URL(url);
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  });
  t.mock.getter(RelayConnection.prototype, 'hasTunnel', () => true);
  t.mock.method(RelayConnection.prototype, 'close', function () { closed.push(this); });
  t.mock.method(RelayConnection.prototype, 'measureLatency', function (signal) {
    const { promise, resolve } = pendingRequest(signal);
    probes.push({ connection: this, signal, resolve });
    return promise;
  });
  const accountAction = ref(''), pageVisible = ref(!overrides?.document?.hidden);
  const app = scope.run(() => fixture(url, pairedIds, {
    watch, approval: ref(), accountAction, pageVisible, useDesktopAccess, useRelayLatency, RelayConnection, ...overrides,
  }));
  const directory = directoryFixture(t, { ...app, accountAction, pageVisible });
  app.closePicker();
  await app.initialize();
  await nextTick();
  return { ...app, health, probes, closed, directory };
}

async function openDesktopLatencyList(t) {
  const desktops = ['current', 'second', 'third', 'fourth'].map(id => ({ id, name: id, publicKey: id + '-key', online: true }));
  const snapshot = { id: 'account', sourceDesktopId: 'local', accountEvents: true, desktops };
  const app = await latencyFixture(t, 'https://mobile.example/?workspace=desktop&client=native&desktop=current', [], {
    readAccount: async () => snapshot,
  });
  app.openPicker();
  await nextTick();
  const original = app.connection();
  const temporary = app.probes.find(probe => probe.connection !== original)?.connection;
  assert.equal(app.probes.length, 2);
  assert.ok(app.probes.some(probe => probe.connection === original));
  assert.equal(temporary?.desktop.id, desktops[1].id);
  assert.ok(app.probes.every(probe => !probe.signal.aborted));
  assert.equal(app.closed.length, 0);
  return { ...app, snapshot, stream: app.directory.sources[0], original, temporary };
}

test('同账号测速排队时改名、重排或重复推送不重测，切到排队电脑沿用目录流', async t => {
  const app = await openDesktopLatencyList(t);
  const { directory, probes, health, closed, snapshot, stream } = app;
  const [current, second, third, target] = snapshot.desktops;
  assert.deepEqual(probes.map(probe => probe.connection.desktop.id), [current.id, second.id]);

  const renamed = { ...target, name: '新名称' };
  const reordered = { ...snapshot, desktops: [third, second, current, renamed] };
  stream.send({ ...snapshot, desktops: [current, second, third, renamed] });
  await nextTick();
  stream.send(reordered);
  await nextTick();
  stream.send(reordered);
  await nextTick();
  assert.equal(probes.length, 2);
  assert.ok(probes.every(probe => !probe.signal.aborted));
  assert.deepEqual(closed, []);

  probes[1].resolve(24);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(probes.map(probe => probe.connection.desktop.id), [current.id, second.id, third.id]);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], probes[1].connection);
  assert.ok(!probes[0].signal.aborted && !probes[2].signal.aborted);
  assert.equal(health[0].signal.aborted, false);
  assert.deepEqual(app.sessions, [[current.id, '/api/session']]);

  await app.switchRemote(target.id);
  stream.send(reordered);
  await nextTick();
  assert.equal(app.active.value.name, renamed.name);
  assert.deepEqual(app.sessions, [[current.id, '/api/session'], [target.id, '/api/session']]);
  assert.equal(directory.sources.length, 1);
  assert.notEqual(stream.readyState, directory.EventSource.CLOSED);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.effects, []);
  assert.equal(health.length, 1);
  assert.ok(health[0].signal.aborted && probes[0].signal.aborted && probes[2].signal.aborted);
  assert.equal(probes.length, 3);
  assert.equal(closed.length, 3);
  assert.ok(probes.every(probe => closed.includes(probe.connection)));
});

test('两台电脑测速期间首次补齐互访公钥，重复推送后只在空出名额时探测目标一次', async t => {
  const current = { id: 'current', name: '当前电脑', publicKey: 'current-key', online: true };
  const target = { id: 'target', name: '待同步电脑', online: true };
  const second = { id: 'second', name: '另一台电脑', publicKey: 'second-key', online: true };
  const snapshot = { id: 'account', sourceDesktopId: 'local', accountEvents: true, desktops: [current, target] };
  const app = await latencyFixture(t, 'https://mobile.example/?workspace=desktop&client=native&desktop=current', [], {
    readAccount: async () => snapshot,
  });
  const { directory, probes, health, closed } = app;
  const [stream] = directory.sources;
  const original = app.connection();
  app.openPicker();
  await nextTick();
  assert.equal(probes.length, 1, '有空位时也不探测缺公钥的在线电脑');
  assert.equal(probes[0].connection, original);

  stream.send({ ...snapshot, desktops: [current, target, second] });
  await nextTick();
  assert.equal(probes.length, 2);
  assert.equal(probes[1].connection.desktop.id, second.id);
  const ready = { ...target, publicKey: 'target-key' };
  const updated = { ...snapshot, desktops: [current, ready, second] };
  stream.send(updated);
  await nextTick();
  stream.send(updated);
  await nextTick();
  assert.equal(probes.length, 2);
  assert.ok(probes.every(probe => !probe.signal.aborted));
  assert.equal(closed.length, 0);

  probes[1].resolve(24);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes.length, 3);
  assert.equal(probes[2].connection.desktop.id, target.id);
  assert.equal(probes[2].connection.desktop.publicKey, ready.publicKey);
  probes[2].resolve(18);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes.length, 3);
  assert.equal(closed.length, 2);
  assert.ok(closed.includes(probes[1].connection) && closed.includes(probes[2].connection));
  assert.equal(closed.includes(original), false);
  assert.equal(app.connection(), original);
  assert.equal(probes[0].signal.aborted, false);
  assert.equal(health.length, 1);
  assert.equal(directory.sources.length, 1);
  assert.notEqual(stream.readyState, directory.EventSource.CLOSED);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.effects, []);
  assert.deepEqual(app.sessions, [[current.id, '/api/session']]);
});

test('切到正在测速的电脑时释放临时连接和原聊天连接，保留新聊天且不再补位', async t => {
  const app = await openDesktopLatencyList(t);
  const { directory, probes, health, closed, snapshot, stream, original, temporary } = app;
  const [current, target] = snapshot.desktops;

  const switching = app.switchRemote(target.id);
  stream.send(snapshot);
  await switching;
  await new Promise(resolve => setImmediate(resolve));

  const selected = app.connection();
  assert.equal(selected?.desktop.id, target.id);
  assert.notEqual(selected, temporary);
  assert.equal(closed.length, 2);
  assert.ok(closed.includes(original));
  assert.ok(closed.includes(temporary));
  assert.ok(!closed.includes(selected));
  assert.equal(probes.length, 2);
  assert.ok(probes.every(probe => probe.signal.aborted));
  assert.equal(health.length, 1);
  assert.ok(health[0].signal.aborted);
  assert.deepEqual(app.sessions, [[current.id, '/api/session'], [target.id, '/api/session']]);
  assert.equal(directory.sources.length, 1);
  assert.notEqual(stream.readyState, directory.EventSource.CLOSED);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.effects, []);
});

test('切机被拦截后只关闭临时测速连接，重开列表复用原聊天并按新目录测速', async t => {
  const app = await openDesktopLatencyList(t);
  const { directory, probes, health, closed, snapshot, stream, original, temporary } = app;
  const [current, target, retained] = snapshot.desktops;

  app.workspaceApp.value.prepareDeviceSwitch = () => false;
  await app.switchRemote(target.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.pickerOpen.value, false);
  assert.equal(app.connection(), original);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], temporary);
  assert.ok(probes.every(probe => probe.signal.aborted));
  assert.ok(health[0].signal.aborted);

  stream.send({ ...snapshot, desktops: [current, retained] });
  await nextTick();
  assert.equal(probes.length, 2, '列表关闭时不应给原来排队的电脑补位');
  assert.equal(health.length, 1);
  app.openPicker();
  await nextTick();
  const reopened = probes.slice(2);
  assert.equal(reopened.length, 2);
  assert.ok(reopened.some(probe => probe.connection === original));
  assert.ok(reopened.some(probe => probe.connection.desktop.id === retained.id));
  assert.ok(reopened.every(probe => !probe.signal.aborted));
  assert.equal(health.length, 2);
  assert.equal(health[1].signal.aborted, false);
  assert.equal(directory.sources.length, 1);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.effects, []);
  assert.deepEqual(app.sessions, [[current.id, '/api/session']]);
});

test('目录推送另一账号的同编号电脑时取消整轮测速，不补位或提前订阅新账号', async t => {
  const app = await openDesktopLatencyList(t);
  const { directory, probes, health, closed, snapshot, stream, temporary } = app;
  assert.equal(health.length, 1);
  assert.equal(health[0].signal.aborted, false);

  stream.send({ ...snapshot, id: 'next' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.account.value, undefined);
  assert.equal(app.active.value, undefined);
  assert.equal(stream.closed, true);
  // 目录夹具仅记录聊天释放与重载，测速清理直接核对临时连接对象。
  assert.deepEqual(directory.effects, ['release', 'reload']);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], temporary);
  assert.ok(health[0].signal.aborted);
  assert.ok(probes.every(probe => probe.signal.aborted));

  t.mock.timers.tick(30_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes.length, 2);
  assert.equal(health.length, 1);
  assert.equal(directory.sources.length, 1);
  assert.equal(directory.pending.length, 0);
  assert.deepEqual(directory.scheduled.filter(timer => !timer.cancelled), []);
  assert.deepEqual(app.sessions, [[snapshot.desktops[0].id, '/api/session']]);
});

test('可见列表断流时只停电脑测速，补查后只恢复在线电脑并保留聊天隧道', async t => {
  const current = { id: 'current', online: true, publicKey: 'current-key' };
  const previous = { id: 'previous', online: true, publicKey: 'previous-key' };
  const snapshot = { id: 'account', accountEvents: true, desktops: [current, previous] };
  const app = await latencyFixture(t, 'https://mobile.example/?desktop=current', ['current', 'previous'], {
    readAccount: async () => snapshot,
  });
  const { health, probes, closed, directory } = app;
  const [stream] = directory.sources;
  app.openPicker();
  await nextTick();
  assert.deepEqual(probes.map(probe => probe.connection.desktop.id), ['current', 'previous']);
  stream.fail(directory.EventSource.CONNECTING);
  await nextTick();
  assert.equal(app.statusKnown.value, false);
  assert.ok(probes.every(probe => probe.signal.aborted));
  assert.equal(health[0].signal.aborted, false);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], probes[1].connection);

  const recovered = { ...snapshot, desktops: [current, { ...previous, online: false }] };
  directory.pending[0].resolve(recovered);
  await directory.flush();
  assert.equal(app.statusKnown.value, true);
  assert.deepEqual(probes.map(probe => probe.connection.desktop.id), ['current', 'previous', 'current']);
  stream.send(recovered);
  await nextTick();
  assert.equal(probes.length, 3);
  assert.equal(probes[2].signal.aborted, false);
  assert.equal(health.length, 1);
  assert.equal(health[0].signal.aborted, false);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], probes[1].connection);
  assert.deepEqual(directory.effects, []);
});

test('断流后切后台取消补查，回前台仅新订阅能恢复电脑测速', async t => {
  const document = { hidden: false };
  const snapshot = { id: 'account', accountEvents: true, desktops: [{ id: 'current', online: true, publicKey: 'current-key' }] };
  const app = await latencyFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    document, readAccount: async () => snapshot,
  });
  const { directory, health, probes } = app;
  const resume = t.mock.method(RelayConnection.prototype, 'resume');
  app.openPicker();
  await nextTick();
  directory.sources[0].fail(directory.EventSource.CONNECTING);
  document.hidden = true;
  app.updateVisibility();
  await nextTick();
  assert.equal(directory.sources[0].closed, true);
  assert.ok(directory.pending[0].signal.aborted && health[0].signal.aborted && probes[0].signal.aborted);
  assert.equal(resume.mock.callCount(), 0);

  document.hidden = false;
  app.updateVisibility();
  await nextTick();
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(directory.sources.length, 2);
  directory.pending[0].resolve(snapshot);
  await directory.flush();
  assert.equal(app.statusKnown.value, false);
  assert.equal(probes.length, 1);
  assert.equal(health.length, 2);
  directory.sources[1].send(snapshot);
  await nextTick();
  assert.equal(probes.length, 2);
  assert.ok(!probes[1].signal.aborted && !health[1].signal.aborted);
  assert.equal(health.length, 2);
  assert.deepEqual(app.closed, []);
});

test('扫码和绑定确认暂停列表测速，返回列表只恢复一次，互访检查不关闭聊天隧道', async t => {
  const invitation = Promise.withResolvers();
  const app = await latencyFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    readPairingInvitation: () => invitation.promise,
  });
  const { health, probes } = app;
  const [current] = app.account.value.desktops;
  app.openPicker();
  app.scanForDesktop();
  app.account.value = { ...app.account.value, desktops: [{ ...current, publicKey: undefined }] };
  await nextTick();
  assert.equal(health.length, 0);
  assert.equal(probes.length, 1, '当前电脑缺少公钥时，扫码期间只有互访检查');
  app.account.value = { ...app.account.value, desktops: [current] };
  await nextTick();
  assert.ok(probes[0].signal.aborted);

  app.closeScan();
  await nextTick();
  assert.equal(health.length, 1);
  assert.equal(probes.length, 2);
  app.scanForDesktop();
  await nextTick();
  assert.ok(health[0].signal.aborted && probes[1].signal.aborted);
  const checking = app.add('fixture-link');
  await nextTick();
  assert.equal(health.length, 1, '从扫码切到链接校验时不重启测速');
  invitation.resolve({ id: 'pending', version: 3, expiresAt: Date.now() + 60_000 });
  await checking;
  await nextTick();
  assert.equal(app.binding.value.id, 'pending');
  t.mock.timers.tick(30_000);
  app.closePicker();
  await nextTick();
  assert.equal(health.length, 1, '取消绑定回到聊天时列表仍然隐藏');
  app.openPicker();
  await nextTick();
  assert.deepEqual(health.map(call => call.url), ['/relay/health', '/relay/health']);
  assert.equal(probes.length, 3);
  assert.deepEqual(app.closed, []);
});

test('从主目录扫码进入绑定确认，取消后仅恢复一次中转测速', async t => {
  const app = await latencyFixture(t, 'https://mobile.example/', []);
  assert.equal(app.health.length, 1);
  app.scanForDesktop();
  await nextTick();
  assert.equal(app.health[0].signal.aborted, true);
  await app.add({ id: 'pending', version: 3, expiresAt: Date.now() + 60_000 });
  await nextTick();
  assert.equal(app.binding.value.id, 'pending');
  assert.equal(app.health.length, 1);
  app.closePicker();
  await nextTick();
  assert.deepEqual(app.health.map(call => call.url), ['/relay/health', '/relay/health']);
});

async function startDesktopGrant(t, document) {
  const current = { id: 'current', name: '当前电脑', online: true, publicKey: 'current-key' };
  const target = { id: 'pending', name: '新电脑', online: true };
  const snapshot = { id: 'account', accountEvents: true, desktops: [current, target] };
  const saved = Promise.withResolvers();
  const grant = Promise.withResolvers();
  const pair = t.mock.method(RelayConnection.prototype, 'pair', async () => {});
  const saveDesktop = t.mock.fn(() => saved.promise);
  const grantDesktopAccess = t.mock.fn(() => grant.promise);
  const url = 'https://mobile.example/?desktop=current';
  const app = await latencyFixture(t, url, [current.id], {
    document, readAccount: async () => snapshot, createPhoneIdentity: () => ({}), link: ref(''), saveDesktop, grantDesktopAccess,
  });
  app.openPicker();
  app.selectDesktop(target);
  await app.add({ ...target, version: 3, publicKey: 'new-key', ticket: 'ticket', expiresAt: Date.now() + 60_000 });
  const confirming = app.add(app.binding.value, true);
  await app.directory.flush();
  assert.equal(pair.mock.callCount(), 1);
  const pairingConnection = pair.mock.calls[0].this;
  assert.equal(saveDesktop.mock.callCount(), 1);
  assert.deepEqual(saveDesktop.mock.calls[0].arguments, [snapshot.id, pairingConnection.desktop]);
  assert.equal(grantDesktopAccess.mock.callCount(), 0);
  assert.equal(app.location.href, url);

  saved.resolve();
  await app.directory.flush();
  assert.equal(grantDesktopAccess.mock.callCount(), 1);
  assert.deepEqual(grantDesktopAccess.mock.calls[0].arguments.slice(0, 2), [target.id, 'new-key']);
  assert.equal(app.probes.length, 0, '直接授权期间不另起互访检查');
  return { app, snapshot, grant, confirming, pairingConnection };
}

for (const synced of [true, false]) {
  test(`确认配对后${synced ? '目录先于授权回执补齐公钥' : '互访授权超时'}，保留配对并跳转到新电脑`, async t => {
    const { app, snapshot, grant, confirming, pairingConnection } = await startDesktopGrant(t);
    const [current, target] = snapshot.desktops;
    if (synced) {
      app.directory.sources[0].send({ ...snapshot, desktops: [current, { ...target, publicKey: 'new-key' }] });
      await nextTick();
      grant.resolve();
    } else grant.reject(new DOMException('互访授权超时', 'TimeoutError'));
    await confirming;
    await nextTick();
    assert.equal(app.error.value, '');
    assert.equal(app.pairing.value, false);
    assert.equal(app.desktops.value.find(item => item.id === target.id)?.publicKey, 'new-key');
    assert.equal(app.saved.get('active:account'), target.id);
    assert.equal(app.location.href, 'https://mobile.example/?desktop=pending');
    assert.deepEqual(app.sessions, [[current.id, '/api/session']]);
    assert.equal(app.closed.length, 1);
    assert.equal(app.closed[0], pairingConnection);
    if (synced) assert.equal(app.probes.length, 0, '目录已同步时原页不再探测');
  });
}

test('互访授权超时且切机被拦截，原页验证新配对后只补一次授权，保留原聊天', async t => {
  const { app, snapshot, grant, confirming, pairingConnection } = await startDesktopGrant(t);
  const [current, target] = snapshot.desktops;
  const { health: requests } = app;
  const original = app.connection();
  app.workspaceApp.value.prepareDeviceSwitch = () => false;
  grant.reject(new DOMException('互访授权超时', 'TimeoutError'));
  await confirming;
  await nextTick();
  assert.equal(app.location.href, 'https://mobile.example/?desktop=current');
  assert.equal(app.saved.get('active:account'), current.id);
  assert.equal(app.probes.length, 1);
  const [probe] = app.probes;
  assert.notEqual(probe.connection, pairingConnection);
  assert.equal(probe.connection.desktop, app.desktops.value.find(item => item.id === target.id));
  assert.equal(requests.length, 0, '验证新配对前不能补授权');

  probe.resolve(12);
  await app.directory.flush();
  const [stream] = app.directory.sources;
  stream.send(snapshot);
  await nextTick();
  assert.equal(app.probes.length, 1);
  assert.deepEqual(requests.map(call => call.url), ['/relay/account/desktops/pending/access']);
  stream.send({ ...snapshot, desktops: [current, { ...target, publicKey: 'new-key' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(requests[0].signal.aborted);
  assert.equal(app.closed.length, 2);
  assert.equal(app.closed[0], pairingConnection);
  assert.equal(app.closed[1], probe.connection);
  assert.equal(app.connection(), original);
  assert.deepEqual(app.sessions, [[current.id, '/api/session']]);
});

test('已保存配对后切后台，旧目录迟到且授权超时，原页不另起探测或补授权', async t => {
  const document = { hidden: false };
  const { app, snapshot, grant, confirming } = await startDesktopGrant(t, document);
  const [current, target] = snapshot.desktops;
  const [stream] = app.directory.sources;
  document.hidden = true;
  app.updateVisibility();
  await nextTick();
  assert.equal(stream.closed, true);
  stream.send({ ...snapshot, desktops: [current, { ...target, publicKey: 'new-key' }] });
  grant.reject(new DOMException('互访授权超时', 'TimeoutError'));
  await confirming;
  await nextTick();
  assert.deepEqual(app.account.value, snapshot, '已关闭的旧目录流不能覆盖原页快照');
  assert.equal(app.desktops.value.find(item => item.id === target.id)?.publicKey, 'new-key');
  assert.equal(app.directory.sources.length, 1);
  assert.deepEqual(app.directory.pending, []);
  assert.deepEqual(app.probes, []);
  assert.deepEqual(app.health, []);
  assert.deepEqual(app.sessions, [[current.id, '/api/session']]);
});

for (const hidden of [false, true]) {
  test(`配对后新页${hidden ? '从后台恢复' : '直接进入'}时缺互访公钥，目录补齐后保留目标会话且不补授权`, async t => {
    const document = { hidden };
    const target = { id: 'pending', name: '新电脑', online: true };
    const snapshot = { id: 'account', accountEvents: true, desktops: [target] };
    const app = await latencyFixture(t, 'https://mobile.example/?desktop=pending', [], {
      document, readAccount: async () => snapshot, loadDesktops: async () => [{ ...target, publicKey: 'new-key', phone: {} }],
    });
    if (hidden) {
      assert.deepEqual(app.directory.sources, []);
      assert.deepEqual(app.probes, []);
      assert.deepEqual(app.health, []);
      document.hidden = false;
      app.updateVisibility();
      await nextTick();
    } else {
      assert.deepEqual(app.sessions, [[target.id, '/api/session']]);
      assert.equal(app.probes.length, 1);
    }

    assert.equal(app.directory.sources.length, 1);
    app.directory.sources[0].send({ ...snapshot, desktops: [{ ...target, publicKey: 'new-key' }] });
    await nextTick();
    await app.directory.flush();
    // 回前台时允许等新目录再判断，不要求先按旧快照探测。
    assert.ok(app.probes.length <= 1);
    for (const probe of app.probes) {
      assert.equal(probe.connection, app.connection());
      assert.ok(probe.signal.aborted);
    }
    assert.deepEqual(app.health, [], '目录补齐后不再提交授权');
    assert.deepEqual(app.closed, []);
    assert.deepEqual(app.sessions, [[target.id, '/api/session']]);
  });
}

test('聊天的设备列表退出账号时停止测速，退出失败后只恢复一轮并保留聊天连接', async t => {
  const logout = Promise.withResolvers();
  const app = await latencyFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    accountPath: '/relay/account', fetch: () => logout.promise,
  });
  app.openPicker();
  await nextTick();
  const leaving = app.signOut();
  await nextTick();
  assert.ok(app.health[0].signal.aborted && app.probes[0].signal.aborted);
  t.mock.timers.tick(30_000);
  assert.equal(app.health.length, 1);
  logout.resolve({ ok: false });
  await leaving;
  await nextTick();
  assert.match(app.error.value, /退出失败/);
  assert.equal(app.health.length, 2);
  assert.equal(app.probes.length, 2);
  assert.ok(!app.health[1].signal.aborted && !app.probes[1].signal.aborted);
  assert.deepEqual(app.closed, []);
});

test('移除失败保留指定电脑供重试，成功后解除扫码和粘贴目标，保留链接草稿', async t => {
  const checked = [];
  const removeAccountDesktop = t.mock.fn(async () => {});
  removeAccountDesktop.mock.mockImplementationOnce(async () => { throw Error('移除失败'); });
  const f = await pairingFixture(t, {
    removeAccountDesktop,
    readPairingInvitation: async (_, target) => { checked.push(target?.id); throw Error('链接已过期'); },
  });
  await f.removeFromAccount(f.target.id);
  assert.equal(f.scanOpen.value, false);
  assert.equal(f.pairingTarget.value.id, f.target.id);
  await f.add();
  assert.equal(f.error.value, '链接已过期');
  assert.equal(f.pickerFeedback.value.focus.mock.callCount(), 1);
  await f.removeFromAccount(f.target.id);
  assert.equal(f.pairingTarget.value, undefined);
  assert.equal(f.pickerOpen.value, true);
  assert.equal(f.link.value, '粘贴内容');
  await f.add();
  assert.deepEqual(checked, [f.target.id, undefined]);
});

test('移除失败后重新扫码仍指向原电脑，收到邀请只进入绑定确认', async t => {
  const f = await pairingFixture(t, {
    removeAccountDesktop: async () => { throw Error('移除失败'); },
  });
  await f.removeFromAccount(f.target.id);
  assert.equal(f.error.value, '移除失败');
  f.scanOpen.value = true;
  assert.equal(f.pairingTarget.value.id, f.target.id);
  const invitation = { id: f.target.id, version: 3, expiresAt: Date.now() + 60_000 };
  await f.add(invitation);
  assert.equal(f.scanOpen.value, false);
  assert.deepEqual(f.binding.value, invitation);
  assert.equal(f.active.value.id, 'current');
  assert.equal(f.saved.get('active:account'), 'current');
});

test('未登录时扫码，旧账号邀请进入确认，新版邀请保留到登录后处理', async t => {
  for (const version of [2, 3]) {
    const scope = effectScope();
    t.after(() => scope.stop());
    const f = scope.run(() => fixture('https://mobile.example/', [], { watch, approval: ref() }));
    await f.initialize(Promise.resolve(undefined));
    f.pickerOpen.value = false;
    f.pairingTarget.value = undefined;
    f.scanOpen.value = true;
    const invitation = { id: 'login', version, expiresAt: Date.now() + 60_000 };
    if (version === 2) invitation.accountId = 'legacy';
    await f.add(invitation);
    assert.equal(f.scanOpen.value, false);
    assert.equal(f.account.value, undefined);
    assert.deepEqual(f.binding.value, version === 2 ? invitation : undefined);
    assert.deepEqual(f.pendingPairingLink.value, version === 3 ? invitation : undefined);
    assert.deepEqual(f.sessions, []);
  }
});

test('登录时新链接优先于登录前的扫码邀请，两者都先于恢复上次使用的电脑', async t => {
  for (const incoming of [false, true]) {
    const scanned = { id: 'scanned', version: 3, expiresAt: Date.now() + 60_000 };
    const linked = { ...scanned, id: 'linked' };
    const readPairingInvitation = t.mock.fn(async () => linked);
    const scope = effectScope();
    t.after(() => scope.stop());
    const f = scope.run(() => fixture('https://mobile.example/', ['previous'], { watch, approval: ref(), readPairingInvitation }));
    f.closePicker();
    await f.initialize(Promise.resolve(undefined));
    f.scanOpen.value = true;
    await f.add(scanned);
    assert.deepEqual(f.pendingPairingLink.value, scanned);
    if (incoming) f.location.href += '#pair=linked';
    await f.initialize();
    await nextTick();
    assert.deepEqual(f.binding.value, incoming ? linked : scanned);
    assert.equal(readPairingInvitation.mock.callCount(), incoming ? 1 : 0);
    assert.equal(f.location.href, 'https://mobile.example/');
    assert.equal(f.saved.get('active:account'), 'previous');
    assert.equal(f.active.value, undefined);
    assert.deepEqual(f.sessions, []);
  }
});

test('已打开扫码窗时收到链接，按所选电脑校验，旧扫码回执不抢先进入确认', async t => {
  const pending = Promise.withResolvers();
  const readPairingInvitation = t.mock.fn(() => pending.promise);
  const f = await pairingFixture(t, { url: 'https://mobile.example/', readPairingInvitation });
  f.closePicker();
  f.selectDesktop(f.target);
  const invitation = { id: f.target.id, name: '链接邀请', version: 3, expiresAt: Date.now() + 60_000 };
  const href = 'https://mobile.example/#pair=invitation';
  f.location.href = href;
  assert.equal(f.incomingLink(), true);
  assert.equal(f.location.href, 'https://mobile.example/');
  assert.equal(f.scanOpen.value, false);
  assert.equal(f.pickerOpen.value, true);
  assert.equal(f.pairing.value, true);
  assert.deepEqual(readPairingInvitation.mock.calls[0].arguments, [href, f.target]);
  await f.add({ ...invitation, name: '旧扫码结果' });
  assert.equal(f.binding.value, undefined);
  pending.resolve(invitation);
  await f.flush();
  assert.deepEqual(f.binding.value, invitation);
  assert.equal(f.pickerOpen.value, false);
  assert.equal(f.pairing.value, false);
  assert.equal(f.link.value, '粘贴内容');
  assert.deepEqual(f.sessions, []);
});

test('列表内关闭扫码保留目标，链接不匹配时显示错误，退出确认后新链接不沿用旧目标', async t => {
  const invitation = { id: 'other', version: 3, expiresAt: Date.now() + 60_000 };
  const readPairingInvitation = t.mock.fn(async (_, target) => {
    if (target && target.id !== invitation.id) throw Error('请扫描指定电脑');
    return invitation;
  });
  const f = await pairingFixture(t, { url: 'https://mobile.example/', readPairingInvitation });
  f.closeScan();
  assert.equal(f.pickerOpen.value, true);
  assert.equal(f.pairingTarget.value.id, f.target.id);
  f.location.href += '#pair=other';
  f.incomingLink();
  await f.flush();
  assert.equal(f.binding.value, undefined);
  assert.equal(f.error.value, '请扫描指定电脑');
  assert.equal(f.pickerFeedback.value.focus.mock.callCount(), 1);
  f.selectDesktop(f.target);
  await f.add({ ...invitation, id: f.target.id });
  assert.equal(f.binding.value.id, f.target.id);
  f.closePicker();
  assert.equal(f.binding.value, undefined);
  assert.equal(f.pairingTarget.value, undefined);
  f.location.href += '#pair=other';
  f.incomingLink();
  await f.flush();
  assert.deepEqual(f.binding.value, invitation);
  assert.equal(f.error.value, '');
  assert.deepEqual(f.sessions, []);
});

test('新的配对链接撤下旧确认，校验失败可见，关闭再打开不会收到迟到的确认', async t => {
  for (const exit of [false, true]) {
    const pending = Promise.withResolvers();
    const f = await pairingFixture(t, { url: 'https://mobile.example/', readPairingInvitation: () => pending.promise });
    const invitation = { id: f.target.id, version: 3, expiresAt: Date.now() + 60_000 };
    await f.add(invitation);
    assert.deepEqual(f.binding.value, invitation);
    f.location.href += '#pair=replacement';
    f.incomingLink();
    assert.equal(f.binding.value, undefined);
    assert.equal(f.pickerOpen.value, true);
    if (exit) {
      f.closePicker();
      f.openPicker('新提示');
      pending.resolve(invitation);
    } else {
      pending.reject(Error('新链接已过期'));
    }
    await f.flush();
    assert.equal(f.binding.value, undefined);
    assert.equal(f.error.value, exit ? '新提示' : '新链接已过期');
    assert.equal(f.pickerFeedback.value.focus.mock.callCount(), exit ? 0 : 1);
    assert.equal(f.pairing.value, false);
    assert.deepEqual(f.sessions, []);
  }
});

test('核对期间邀请过期，已登录用户回到设备列表，旧账号扫码回到登录页', async t => {
  for (const loggedIn of [true, false]) {
    const scope = effectScope();
    t.after(() => scope.stop());
    const directoryFeedback = ref({ focus: t.mock.fn() }), pickerFeedback = ref({ focus: t.mock.fn() });
    const f = scope.run(() => fixture('https://mobile.example/', [], { watch, approval: ref(), directoryFeedback, pickerFeedback }));
    f.closePicker();
    await f.initialize(loggedIn ? undefined : Promise.resolve(undefined));
    f.scanOpen.value = true;
    const invitation = { id: 'pending', version: loggedIn ? 3 : 2, accountId: 'account', expiresAt: Date.now() + 60_000 };
    await f.add(invitation);
    assert.deepEqual(f.binding.value, invitation);
    f.binding.value.expiresAt = 0;
    await f.add(f.binding.value, true);
    assert.equal(f.binding.value, undefined);
    assert.equal(f.pickerOpen.value, loggedIn);
    assert.match(loggedIn ? f.error.value : f.accountError.value, /二维码已过期/);
    assert.equal(pickerFeedback.value.focus.mock.callCount(), loggedIn ? 1 : 0);
    assert.equal(directoryFeedback.value.focus.mock.callCount(), loggedIn ? 0 : 1);
    assert.deepEqual(f.sessions, []);
  }
});

test('聊天内确认添加电脑失败时可重试，通知已打开聊天时不重弹列表或覆盖新提示', async t => {
  for (const exit of [false, true]) {
    const pending = Promise.withResolvers();
    const readAccount = t.mock.fn(() => pending.promise);
    const f = await pairingFixture(t, { readAccount, createPhoneIdentity: () => ({}) });
    f.openPicker();
    f.scanOpen.value = true;
    await f.add({ id: 'new', version: 3, expiresAt: Date.now() + 60_000 });
    assert.equal(readAccount.mock.callCount(), 0);
    const confirming = f.add(f.binding.value, true);
    assert.equal(readAccount.mock.callCount(), 1);
    if (exit) {
      f.notifiedThreadOpened();
      f.error.value = '新提示';
    }
    pending.reject(Error('无法读取账号'));
    await confirming;
    assert.equal(f.pickerOpen.value, !exit);
    assert.equal(f.error.value, exit ? '新提示' : '无法读取账号');
    assert.equal(f.pickerFeedback.value.focus.mock.callCount(), exit ? 0 : 1);
    assert.equal(f.pairing.value, false);
    assert.equal(f.link.value, '粘贴内容');
    assert.equal(f.active.value.id, 'current');
    if (!exit) {
      await f.add({ id: 'retry', version: 3, expiresAt: Date.now() + 60_000 });
      assert.equal(f.binding.value.id, 'retry');
      assert.equal(f.error.value, '');
      assert.equal(readAccount.mock.callCount(), 1);
    }
  }
});

test('目录推送保留同一电脑的扫码，移除目标时收起扫码或待确认的绑定', async t => {
  for (const confirm of [false, true]) {
    const f = await pairingFixture(t);
    f.push([{ ...f.target, name: '已改名', online: false }]);
    assert.equal(f.scanOpen.value, true);
    if (confirm) {
      await f.add({ id: f.target.id, version: 3, expiresAt: Date.now() + 60_000 });
      assert.equal(f.binding.value.id, f.target.id);
    }
    f.push([]);
    assert.equal(f.scanOpen.value, false);
    assert.equal(f.pairingTarget.value, undefined);
    assert.equal(f.binding.value, undefined);
    assert.equal(f.active.value.id, 'current');
  }
});

test('主动扫码添加新电脑时，目录推送不取消扫码或尚未入库的邀请', async t => {
  const f = await pairingFixture(t);
  f.closePicker();
  f.openPicker();
  f.scanOpen.value = true;
  f.push([]);
  assert.deepEqual(f.account.value.desktops.map(device => device.id), ['current']);
  assert.equal(f.scanOpen.value, true);
  const invitation = { id: 'new', version: 3, expiresAt: Date.now() + 60_000 };
  await f.add(invitation);
  f.push([f.target]);
  assert.deepEqual(f.binding.value, invitation);
  assert.equal(f.scanOpen.value, false);
  assert.equal(f.active.value.id, 'current');
});

test('主动添加未指定电脑时账号失效，扫码、待确认和校验中的邀请都不带到登录页', async t => {
  for (const stage of ['scan', 'confirm', 'checking']) {
    const pending = Promise.withResolvers();
    const f = await pairingFixture(t, { readPairingInvitation: () => pending.promise });
    const invitation = { id: 'new', version: 3, expiresAt: Date.now() + 60_000 };
    f.openPicker();
    f.scanOpen.value = true;
    if (stage === 'confirm') {
      await f.add(invitation);
      assert.deepEqual(f.binding.value, invitation);
    }
    if (stage === 'checking') f.closeScan();
    const checking = stage === 'checking' ? f.add() : undefined;
    f.push([f.target], 'other-account');
    assert.equal(f.account.value, undefined);
    assert.equal(f.scanOpen.value, false);
    assert.equal(f.pickerOpen.value, false);
    pending.resolve(invitation);
    await checking;
    assert.equal(f.binding.value, undefined);
    assert.equal(f.pendingPairingLink.value, undefined);
    assert.equal(f.accountError.value, '');
    assert.equal(f.pairing.value, false);
    assert.equal(f.pickerFeedback.value.focus.mock.callCount(), 0);
  }
});

test('粘贴校验期间目录移除目标或关闭后重开列表，旧结果不弹确认也不覆盖新提示', async t => {
  for (const outcome of ['removed', 'reopened']) {
    const pending = Promise.withResolvers();
    const f = await pairingFixture(t, { readPairingInvitation: () => pending.promise });
    const adding = f.add();
    if (outcome === 'removed') {
      f.push([]);
      pending.resolve({ id: f.target.id, version: 3, expiresAt: Date.now() + 60_000 });
    } else {
      f.closePicker();
      f.openPicker('新提示');
      pending.reject(Error('旧链接已过期'));
    }
    await adding;
    assert.equal(f.binding.value, undefined);
    assert.equal(f.error.value, outcome === 'removed' ? '' : '新提示');
    assert.equal(f.pickerFeedback.value.focus.mock.callCount(), 0);
    assert.equal(f.pairing.value, false);
  }
});

test('未指定电脑时重开列表也丢弃旧粘贴结果，重新提交只展示新邀请', async t => {
  const pending = Promise.withResolvers();
  const invitation = { id: 'new', version: 3, expiresAt: Date.now() + 60_000 };
  const readPairingInvitation = t.mock.fn(async () => invitation);
  readPairingInvitation.mock.mockImplementationOnce(() => pending.promise);
  const f = await pairingFixture(t, { readPairingInvitation });
  f.closePicker();
  f.openPicker();
  const old = f.add();
  f.closePicker();
  f.openPicker();
  pending.resolve({ ...invitation, id: 'old' });
  await old;
  assert.equal(f.binding.value, undefined);
  assert.equal(f.pickerOpen.value, true);
  f.link.value = '新链接';
  await f.add();
  assert.deepEqual(f.binding.value, invitation);
  assert.equal(f.pickerOpen.value, false);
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

test('桌面切换先检查未完成的操作，再原地换到指定电脑并清除原对话地址', async t => {
  const f = await latencyFixture(t, 'https://mobile.example/?workspace=desktop&client=native&desktop=current#thread=original', []);
  f.location.replace = () => assert.fail('切换远程电脑不能重新加载页面');
  f.openPicker();
  await nextTick();
  f.workspaceApp.value.prepareDeviceSwitch = () => false;
  await f.switchRemote('previous');
  assert.ok(f.health[0].signal.aborted && f.probes[0].signal.aborted);
  assert.deepEqual(f.closed, [], '切换被拦截时仅停止列表测速');
  assert.equal(f.active.value.id, 'current');
  assert.equal(new URL(f.location.href).hash, '#thread=original');
  f.workspaceApp.value.prepareDeviceSwitch = () => true;
  await f.switchRemote('missing');
  assert.equal(f.active.value.id, 'current');
  f.openPicker();
  await nextTick();
  const original = f.connection();
  const switching = f.switchRemote('previous');
  assert.deepEqual(f.closed, [], '卸载旧工作区之前保留聊天连接');
  await switching;
  await nextTick();
  assert.equal(f.closed.length, 1);
  assert.equal(f.closed[0], original);
  assert.equal(f.health.length, 2, '两次打开各测一次，切换间隙不另开一轮');
  assert.equal(f.probes.length, 2);
  assert.ok(f.health[1].signal.aborted && f.probes[1].signal.aborted);
  assert.equal(f.active.value.id, 'previous');
  assert.equal(f.saved.get('active:account'), 'previous');
  assert.equal(f.location.href, 'https://mobile.example/?workspace=desktop&client=native&desktop=previous');
});

test('切换在线电脑后原会话预取晚到，新电脑的会话、地址与选择保持一致', async () => {
  const app = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=current#thread=old');
  const first = Promise.withResolvers();
  const current = { capabilities: { send: true } };
  app.sessionReplies.push(first.promise, current);
  await app.initialize();
  const oldSession = app.session();
  app.account.value = { ...app.account.value, desktops: app.account.value.desktops.map(row => ({ ...row, online: true })) };
  await app.switchRemote('previous');
  const selected = app.session();
  assert.equal(await selected, current);
  first.resolve({ capabilities: { send: false } });
  await oldSession;
  assert.equal(app.session(), selected);
  assert.equal(app.active.value.id, 'previous');
  assert.equal(app.saved.get('active:account'), 'previous');
  assert.equal(app.location.href, 'https://mobile.example/?workspace=desktop&client=native&desktop=previous');
  assert.deepEqual(app.sessions, [['current', '/api/session'], ['previous', '/api/session']]);
});

test('同账号切机后同一聊天的审核配置与导航各走对应连接，旧导航失败不在新电脑重放', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { querySelector: () => ({}) };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', assert.fail);
  const hooks = threadUrl('isolated-chat', 'hooks');
  const open = threadUrl('isolated-chat', 'open');
  const config = command => ({
    sources: [{ path: '/fixture/.codex/hooks.json', config: { hooks: { Stop: [{ command }] } } }],
  });
  const navigation = Promise.withResolvers();
  let navigationSignal;
  const calls = [];
  // 从收到请求的连接取设备 ID，不能用当前选中项代替传输归属。
  t.mock.method(RelayConnection.prototype, 'request', async function (url, { method = 'GET', signal }) {
    const { id } = this.desktop;
    calls.push([id, method, url]);
    if (url === hooks) return Response.json(config(id));
    if (id === 'B') return Response.json({ ok: true });
    navigationSignal = signal;
    return navigation.promise;
  });
  const app = retryFixture(t, 'https://mobile.example/?workspace=desktop&client=native&desktop=A', [], {
    RelayConnection,
    bindRelayDesktop: (...args) => {
      const release = bindRelayDesktop(...args);
      t.after(release);
      return release;
    },
  });
  await app.initialize(Promise.resolve({
    id: 'account', sourceDesktopId: 'local',
    desktops: ['A', 'B'].map(id => ({ id, name: id, online: true, publicKey: id + '-key' })),
  }));
  assert.deepEqual(await request(hooks), config('A'));
  const controller = new AbortController();
  const opening = assert.rejects(request(open, { method: 'POST', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(navigationSignal.aborted, false);
  controller.abort();
  assert.equal(navigationSignal.aborted, true);
  await app.switchRemote('B');
  const current = await request(hooks);
  navigation.reject(new Error('原电脑连接已关闭'));
  await opening;
  assert.deepEqual(current, config('B'));
  assert.deepEqual(calls, [['A', 'GET', hooks], ['A', 'POST', open], ['B', 'GET', hooks]]);
  assert.deepEqual(await request(open, { method: 'POST' }), { ok: true });
  assert.deepEqual(calls, [['A', 'GET', hooks], ['A', 'POST', open], ['B', 'GET', hooks], ['B', 'POST', open]]);
});

test('同账号切换电脑复用目录流，状态未知不预取，迟到的旧读取不能移除新电脑', async t => {
  const app = fixture('https://mobile.example/?workspace=desktop&client=native&desktop=current');
  const f = directoryFixture(t, app);
  const current = { id: 'current', name: '原电脑', online: true, publicKey: 'current-key' };
  const previous = { id: 'previous', name: '目标电脑', online: true, publicKey: 'previous-key' };
  const directory = { ...f.directory, sourceDesktopId: 'local', desktops: [current, previous] };
  await app.initialize(Promise.resolve(directory));
  await nextTick();
  const stream = f.sources[0];
  stream.fail(f.EventSource.CONNECTING);
  await app.switchRemote('previous');
  assert.equal(app.session(), undefined);
  stream.send({ ...directory, desktops: [previous] });
  assert.equal(f.pending[0].signal.aborted, true);
  f.pending[0].resolve({ ...directory, desktops: [current] });
  await f.flush();
  assert.notEqual(stream.readyState, f.EventSource.CLOSED);
  assert.equal(f.sources.length, 1);
  assert.equal(f.pending.length, 1);
  assert.equal(app.active.value.id, 'previous');
  assert.deepEqual(app.account.value.desktops, [previous]);
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
  assert.deepEqual(f.effects, []);

  // 相同的移除结果由当前订阅确认后，仍应释放连接并返回电脑选择。
  stream.send({ ...directory, desktops: [current] });
  assert.deepEqual(f.effects, ['release', 'choose']);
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
  assert.equal(new URL(f.location.href).searchParams.get('client'), null);
  assert.equal(new URL(f.location.href).searchParams.get('desktop'), 'previous');
});

test('普通网页切换已配对电脑被拦时保留原地址，重选只跳转一次且不带原聊天或通知片段', async t => {
  for (const hash of ['#thread=same-id&project=work', '#thread=same-id&account=account']) {
    const url = 'https://mobile.example/?desktop=A' + hash;
    const app = fixture(url, ['A', 'B']);
    const target = { id: 'B', name: '电脑 B', online: true };
    await app.initialize(Promise.resolve({
      id: 'account', desktops: [{ id: 'A', name: '电脑 A', online: true }, target],
    }));
    const paired = app.desktops.value.find(desktop => desktop.id === target.id);
    const replace = t.mock.method(app.location, 'replace');
    app.openPicker();
    app.workspaceApp.value.prepareDeviceSwitch = () => false;
    app.selectDesktop(target, paired);
    assert.equal(app.pickerOpen.value, false);
    assert.equal(replace.mock.callCount(), 0);
    assert.equal(app.location.href, url);
    assert.equal(app.saved.get('active:account'), 'A');

    app.openPicker();
    app.workspaceApp.value.prepareDeviceSwitch = () => true;
    app.selectDesktop(target, paired);
    assert.deepEqual(replace.mock.calls.map(call => call.arguments), [['https://mobile.example/?desktop=B']]);
    assert.equal(app.saved.get('active:account'), 'B');
    assert.equal(app.active.value.id, 'A');
    assert.deepEqual(app.sessions, [['A', '/api/session']]);
  }
});

test('在线电脑首屏预取未完成时快速收起再打开列表，只刷新新一轮测速并保留聊天连接', async t => {
  const session = Promise.withResolvers();
  const prefetch = t.mock.fn(() => session.promise);
  const app = await latencyFixture(t, 'https://mobile.example/?desktop=current', ['current'], {
    request: prefetch,
    readAccount: async () => ({ id: 'account', accountEvents: true, desktops: [
      { id: 'current', name: '当前电脑', online: true, publicKey: 'current-key' },
    ] }),
  });
  const { probes, health, closed } = app;
  const original = app.connection();
  assert.equal(app.session(), session.promise);
  assert.equal(health.length, 0);
  assert.equal(probes.length, 0);
  app.openPicker();
  await nextTick();
  t.mock.timers.tick(250);
  app.closePicker();
  await nextTick();
  assert.ok(health[0].signal.aborted && probes[0].signal.aborted);
  app.openPicker();
  await nextTick();
  assert.equal(app.session(), session.promise);
  session.resolve({ capabilities: {} });
  await app.session();

  // 越过旧轮的超时点，新轮仍有自己的五秒预算。
  t.mock.timers.tick(4_999);
  assert.ok(!health[1].signal.aborted && !probes[1].signal.aborted);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(health[1].signal.aborted && probes[1].signal.aborted);
  t.mock.timers.tick(9_999);
  assert.equal(health.length, 2);
  assert.equal(probes.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(health.map(call => call.url), ['/relay/health', '/relay/health', '/relay/health']);
  assert.equal(probes.length, 3);
  assert.ok(probes.every(probe => probe.connection === original));
  assert.deepEqual(closed, []);
  assert.equal(app.directory.sources.length, 1);
  assert.deepEqual(prefetch.mock.calls.map(call => call.arguments), [['/api/session']]);
});


test('同账号网页没有旧手机配对也能连接已开启远程访问的电脑，桌面布局不授予原生身份', async () => {
  const app = fixture('https://mobile.example/?desktop=current', [], {
    watch, props: { desktopWorkspace: true }, nativeWorkspace: false,
    readAccount: async () => ({ id: 'account', desktops: [{ id: 'current', name: '已授权电脑', online: true, publicKey: 'current-key' }] }),
  });
  await app.initialize();
  assert.equal(app.active.value.authorization, 'account');
  assert.equal(app.active.value.name, '已授权电脑');
  assert.deepEqual(app.sessions, [['current', '/api/session']]);
});
