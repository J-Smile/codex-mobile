import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import { formatDesktopName } from '../../apps/mobile/src/features/relay/devices.ts';
import { dispatchLabels } from '../../apps/mobile/src/features/workbench/workbench.ts';
import { bindRelayDesktop, relayDesktop, RelayError } from '../../apps/mobile/src/transport.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/workbench/RemoteWorkbenches.vue', import.meta.url), 'utf8');
const descriptor = parse(source).descriptor;
function compile(inlineTemplate) {
  const script = compileScript(descriptor, { id: 'remote-workbenches', inlineTemplate });
  return ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}
const setup = compile(false);
const view = compile(true);
const device = id => ({
  id, name: '同名电脑', online: true, status: '在线', paired: { id, publicKey: id },
});
const result = title => Response.json({ groups: [{ threadId: 't', title, cwd: '/demo', revision: 3, tasks: [
  { id: '1', title: '设计', status: 'review' },
] }] });

function fixture(t) {
  const calls = [];
  class RelayConnection {
    constructor(desktop) { this.desktop = desktop; }
    request(url, options) {
      const deferred = Promise.withResolvers();
      calls.push({ ...deferred, url, options, connection: this });
      return deferred.promise;
    }
    close() { this.closed = true; }
  }
  const imports = { vue, '../../transport': { RelayError }, '../relay/connection': { RelayConnection }, '../relay/devices': { formatDesktopName },
    './workbench': { dispatchLabels } };
  function load(script) {
    const module = { exports: {} };
    new Function('require', 'module', 'exports', script)(name => imports[name], module, module.exports);
    return module.exports.default;
  }
  const props = vue.shallowReactive({ current: 'a', rows: [
    device('a'), device('b'), device('c'), { ...device('d'), paired: undefined },
  ] });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const state = scope.run(() => load(setup).setup(props, { expose() {} }));
  return { calls, props, scope, ...state, render: () => renderToString(vue.createSSRApp(load(view), props)) };
}

test('跨机只显示其他已配对电脑，明确读取后只请求摘要，当前传输不变', async t => {
  const f = fixture(t);
  t.after(bindRelayDesktop('account', 'a', () => assert.fail('不应使用当前聊天传输')));
  const html = await f.render();
  assert.match(html, /同名电脑 · b/);
  assert.match(html, /同名电脑 · c/);
  assert.doesNotMatch(html, /同名电脑 · [ad]/);
  f.selected.value = 'b';
  assert.equal(f.calls.length, 0);
  const request = f.readSummary();
  await f.readSummary();
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.connection.desktop.id, 'b');
  assert.equal(call.url, '/api/workbench/summary');
  assert.equal(call.options.method, 'GET');
  assert.equal(call.options.body, undefined);
  assert.equal(relayDesktop(), 'a');
  f.props.rows = f.props.rows.map(row => ({ ...row }));
  assert.equal(call.options.signal.aborted, false);
  call.resolve(result('目标项目'));
  await request;
  assert.equal(f.groups.value[0].title, '目标项目');
  assert.equal(call.connection.closed, true);
  assert.equal(relayDesktop(), 'a');
});

test('跨机摘要区分关联、执行和验收，不接受未知阶段或相互冲突的进度', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  for (const [status, phase, valid] of [
    ['linked', undefined, true], ['linked', 'running', true], ['linked', 'unknown', true],
    ['review', 'running', false], ['linked', 'other', false],
  ]) {
    const request = f.readSummary();
    const data = await result('目标项目').json();
    const task = data.groups[0].tasks[0];
    task.status = status;
    task.dispatchPhase = phase;
    f.calls.at(-1).resolve(Response.json(data));
    await request;
    if (valid) {
      assert.equal(f.groups.value[0].tasks[0].dispatchPhase, phase);
      assert.equal(f.error.value, '');
    } else {
      assert.equal(f.groups.value, undefined);
      assert.match(f.error.value, /格式不兼容/);
    }
  }
});

test('跨机切换、掉线、撤权与卸载清除结果，晚到的旧响应不会覆盖或解除新请求', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  const old = f.readSummary();
  f.selected.value = 'c';
  const current = f.readSummary();
  assert.equal(f.calls[0].options.signal.aborted, true);
  f.calls[0].resolve(result('旧摘要'));
  await old;
  assert.ok(f.pending.value);
  assert.equal(f.groups.value, undefined);
  f.calls[1].resolve(result('新摘要'));
  await current;
  assert.equal(f.groups.value[0].title, '新摘要');
  f.props.rows = [{ ...device('c'), online: false, status: '状态未知' }];
  assert.equal(f.groups.value, undefined);
  await f.readSummary();
  f.props.rows = [device('c')];
  assert.equal(f.calls.length, 2);
  const revoked = f.readSummary();
  f.props.rows = [{ ...device('c'), paired: undefined }];
  assert.equal(f.selected.value, '');
  assert.equal(f.calls[2].options.signal.aborted, true);
  f.calls[2].reject(new RelayError('旧错误', 403));
  await revoked;
  assert.equal(f.error.value, '');
  f.props.rows = [device('b')];
  f.selected.value = 'b';
  const closing = f.readSummary();
  f.scope.stop();
  assert.equal(f.calls[3].options.signal.aborted, true);
  f.calls[3].resolve(result('原账号'));
  await closing;
  assert.equal(f.groups.value, undefined);
  assert.equal(f.calls[3].connection.closed, true);
});

test('拒绝、旧版、错误格式与超时不冒充空列表，手动重试可恢复', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [response, message] of [
    [new Response(null, { status: 403 }), /权限/],
    [new Response(null, { status: 404 }), /不支持/],
    [Response.json({ groups: [{}] }), /不兼容/],
  ]) {
    const reading = f.readSummary();
    f.calls.at(-1).resolve(response);
    await reading;
    assert.match(f.error.value, message);
    assert.equal(f.groups.value, undefined);
  }
  const timeout = f.readSummary();
  t.mock.timers.tick(35_000);
  assert.equal(f.calls.at(-1).options.signal.aborted, true);
  f.calls.at(-1).reject(new Error('超时'));
  await timeout;
  assert.match(f.error.value, /超时/);
  const retry = f.readSummary();
  f.calls.at(-1).resolve(Response.json({ groups: [] }));
  await retry;
  assert.equal(f.error.value, '');
  assert.deepEqual(f.groups.value, []);
});
