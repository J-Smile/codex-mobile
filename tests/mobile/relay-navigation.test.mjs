import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ref } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/RelayHome.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('RelayHome.ts', source, ts.ScriptTarget.Latest, true);
const methods = ['initialize', 'choose', 'directoryUrl', 'closePicker', 'notifiedThreadOpened'];
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.includes(node.name?.text)).map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture(url) {
  const saved = new Map([['active:account', 'previous']]);
  const state = { loading: ref(false), accountError: ref(''), account: ref(), desktops: ref([]), active: ref(), statusKnown: ref(false), pendingPairingLink: ref(), pickerOpen: ref(true), scanOpen: ref(true), pairingTarget: ref({}), remove: ref('previous') };
  const location = { href: url, origin: 'https://mobile.example', replace(href) { this.href = href; }, reload() {} };
  const history = { state: {}, replaceState(_, __, href) { location.href = href; } };
  const bindings = { ...state, location, history, props: { desktopWorkspace: false }, window: { isSecureContext: true }, navigator: { serviceWorker: { controller: {}, register: async () => {} } },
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
