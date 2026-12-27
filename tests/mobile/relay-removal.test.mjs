import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { ref } from 'vue';
import { removeAccountDesktop } from '../../apps/mobile/src/features/relay/devices.ts';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/relay/RelayHome.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('RelayHome.ts', source, ts.ScriptTarget.Latest, true);
const methods = ast.statements.filter(node => ts.isFunctionDeclaration(node) && ['forget', 'removeFromAccount'].includes(node.name?.text));
const compiled = ts.transpileModule(methods.map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture(removeAccountDesktop, forgetDesktop = async () => {}) {
  const state = { account: ref({id:'account',desktops:[{id:'pending'},{id:'active'}]}), desktops:ref([{id:'active'}]), active:ref({id:'active'}),
    removing:ref(''), remove:ref('pending'), scanOpen:ref(true), pairing:ref(false), changingAccount:ref(false), error:ref('') };
  let released = 0, navigated = 0;
  const bindings = {...state, removeAccountDesktop, forgetDesktop, releaseConnection:()=>released++, choose:()=>navigated++};
  const actions = new Function(...Object.keys(bindings),'let removalTrigger;'+compiled+';return { forget, removeFromAccount };')(...Object.values(bindings));
  return {...state,...actions,get released(){return released;},get navigated(){return navigated;}};
}
test('仅移除此手机配对时连续确认只写一次，失败可重试且不删除云端电脑', async t => {
  const saving = Promise.withResolvers();
  const local = t.mock.fn(async () => {});
  local.mock.mockImplementationOnce(() => saving.promise);
  const cloud = t.mock.fn(async () => {});
  const f = fixture(cloud, local);
  const desktop = f.desktops.value[0];
  f.remove.value = desktop.id;
  const pending = f.forget(desktop);
  await f.forget(desktop);
  await f.removeFromAccount(desktop.id);
  assert.equal(f.removing.value, 'phone');
  assert.deepEqual(local.mock.calls.map(call => call.arguments), [['account', 'active']]);
  assert.equal(cloud.mock.callCount(), 0);
  assert.equal(f.desktops.value[0], desktop);
  saving.reject(Error('存储失败'));
  await pending;
  assert.match(f.error.value, /本机保存的配对/);
  assert.equal(f.removing.value, '');
  assert.equal(f.remove.value, desktop.id);
  assert.equal(f.desktops.value[0], desktop);
  assert.equal(f.navigated, 0);
  await f.forget(desktop);
  assert.deepEqual(local.mock.calls.map(call => call.arguments), [['account', 'active'], ['account', 'active']]);
  assert.equal(cloud.mock.callCount(), 0);
  assert.deepEqual(f.account.value.desktops, [{id:'pending'}, {id:'active'}]);
  assert.deepEqual(f.desktops.value, []);
  assert.equal(f.remove.value, '');
  assert.equal(f.removing.value, '');
  assert.equal(f.error.value, '');
  assert.equal(f.navigated, 1);
});
test('仅移除其他电脑的手机配对时保留当前电脑和云端列表', async t => {
  const cloud = t.mock.fn();
  const f = fixture(cloud);
  f.desktops.value.push({ id: 'pending' });
  await f.forget(f.desktops.value[1]);
  assert.deepEqual(f.desktops.value, [{id:'active'}]);
  assert.deepEqual(f.account.value.desktops, [{id:'pending'}, {id:'active'}]);
  assert.equal(cloud.mock.callCount(), 0);
  assert.equal(f.released, 0);
  assert.equal(f.navigated, 0);
});
test('云端移除期间保留目录并阻止重复确认和本机清除，失败后可重试', async t => {
  const request = Promise.withResolvers();
  const cloud = t.mock.fn(async () => {});
  cloud.mock.mockImplementationOnce(() => request.promise);
  const local = t.mock.fn();
  const f = fixture(cloud, local);
  const pending = f.removeFromAccount('pending');
  await f.removeFromAccount('pending');
  await f.forget(f.desktops.value[0]);
  assert.equal(f.removing.value, 'account');
  assert.equal(local.mock.callCount(), 0);
  assert.equal(f.scanOpen.value, false);
  assert.equal(cloud.mock.callCount(), 1);
  assert.equal(f.account.value.desktops.length, 2);
  request.reject(Error('服务器暂不可用'));
  await pending;
  assert.equal(f.error.value, '服务器暂不可用');
  assert.equal(f.remove.value, 'pending');
  await f.removeFromAccount('pending');
  assert.equal(cloud.mock.callCount(), 2);
  assert.deepEqual(local.mock.calls.map(call => call.arguments), [['account', 'pending']]);
  assert.deepEqual(f.account.value.desktops, [{id:'active'}]);
  assert.equal(f.released, 0);
});
test('云端移除当前电脑后，即使本地缓存清理失败也断开并返回目录', async () => {
  const f=fixture(async()=>{},async()=>{throw Error('存储失败');});await f.removeFromAccount('active');
  assert.equal(f.released,1);assert.equal(f.navigated,1);assert.deepEqual(f.desktops.value,[]);
  assert.match(f.error.value,/云账号移除/);assert.equal(f.removing.value,'');
});
test('移除接口认证失败不伪报成功，404可视为已移除', async t => {
  let status=401;const calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{calls.push({url,init});return new Response(null,{status});});
  await assert.rejects(removeAccountDesktop('pending'),/登录已过期/);
  status=503;await assert.rejects(removeAccountDesktop('pending'),/无法从云账号移除/);
  status=404;await removeAccountDesktop('pending');
  assert.equal(calls.length,3);assert.equal(calls[0].init.method,'DELETE');
});
