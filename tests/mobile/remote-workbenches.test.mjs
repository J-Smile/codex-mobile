import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import { formatDesktopName } from '../../apps/mobile/src/features/relay/devices.ts';
import { dispatchFailed, dispatchLabels } from '../../apps/mobile/src/features/workbench/workbench.ts';
import { bindRelayDesktop, relayDesktop, RelayError } from '../../apps/mobile/src/transport.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/workbench/RemoteWorkbenches.vue', import.meta.url), 'utf8');
const descriptor = parse(source).descriptor;
const id = 'remote-workbenches';
const script = compileScript(descriptor, { id });
const template = compileTemplate({
  id, filename: descriptor.filename, source: descriptor.template.content,
  compilerOptions: { bindingMetadata: script.bindings, expressionPlugins: ['typescript'] },
});
const compiled = ts.transpileModule(script.content + '\n' + template.code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const device = id => ({
  id, name: '同名电脑', online: true, status: '在线', paired: { id, publicKey: id, phone: { publicKey: Uint8Array.of(1) } },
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
    './workbench': { dispatchFailed, dispatchLabels } };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => imports[name], module, module.exports);
  const props = vue.shallowReactive({ current: 'a', rows: [
    device('a'), device('b'), device('c'), { ...device('d'), paired: undefined },
  ] });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const component = module.exports.default;
  let writing = false;
  const state = scope.run(() => component.setup(props, {
    expose() {}, emit(event, value) { if (event === 'writing') writing = value; },
  }));
  // 让模板复用已读取的摘要，核对折叠标题时不再创建一份空状态。
  const view = { ...component, setup: () => state, render: module.exports.render };
  return { calls, props, scope, ...state, get writing() { return writing; }, render: () => renderToString(vue.createSSRApp(view, props)) };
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

test('折叠标题按组统计待验收，刷新后保留总数，切换同名电脑和失效时清除旧提示', async t => {
  const f = fixture(t);
  const title = '项目'.repeat(60);
  const tasks = ['review', 'linked', 'accepted', 'returned', 'unassigned', 'review'].map((status, index) =>
    ({ id: String(index), title: '任务' + index, status }));
  tasks[1].dispatchPhase = 'completed';
  const group = { threadId: 't', title, cwd: '/demo', revision: 3, tasks };
  const read = async response => {
    const request = f.readSummary();
    f.calls.at(-1).resolve(response);
    await request;
    const html = await f.render();
    return [...html.matchAll(/<details class="remote-group"><summary>(.*?)<\/summary>/gs)]
      .map(match => match[1].replace(/<[^>]*>/g, ''));
  };
  f.selected.value = 'b';
  const headers = await read(Response.json({ groups: [group, { ...group, threadId: 'empty', title: '', tasks: [] }] }));
  assert.equal(headers.length, 2);
  assert.match(headers[0], /^2 项待验收/);
  assert.ok(headers[0].includes(title));
  assert.match(headers[0], /版本 3 · 6 项任务/);
  assert.match(headers[1], /未命名对话.*0 项任务/);
  assert.doesNotMatch(headers[1], /待验收/);
  for (const task of tasks) if (task.status === 'review') task.status = 'accepted';
  const [updated] = await read(Response.json({ groups: [{ ...group, revision: 4 }] }));
  assert.match(updated, /版本 4 · 6 项任务/);
  assert.doesNotMatch(updated, /待验收/);
  assert.match((await read(result('电脑乙')))[0], /1 项待验收/);
  f.selected.value = 'c';
  assert.doesNotMatch(await f.render(), /电脑乙|待验收/);
  assert.match((await read(result('电脑丙')))[0], /1 项待验收.*电脑丙/);
  assert.deepEqual(await read(new Response(null, { status: 403 })), []);
  assert.doesNotMatch(await f.render(), /电脑丙|待验收/);
  assert.deepEqual(f.calls.map(call => call.connection.desktop.id), ['b', 'b', 'b', 'c', 'c']);
  assert.ok(f.calls.every(call => call.options.method === 'GET' && call.url === '/api/workbench/summary'));
});

test('只筛所选电脑的待验任务，同机刷新归零后可切回全部，换机重置', async t => {
  const f = fixture(t);
  const group = { threadId: 'one', title: '第一组', cwd: '/demo', revision: 1, tasks: [
    { id: '1', title: '等待核收', status: 'review' },
    { id: '2', title: '待回收', status: 'linked', dispatchPhase: 'completed' },
  ] };
  const other = { ...group, threadId: 'two', title: '第二组', tasks: [{ id: '3', title: '返工', status: 'returned' }] };
  const third = { ...group, threadId: 'three', title: '第三组', tasks: [{ id: '4', title: '检查结果', status: 'review' }] };
  const refresh = async groups => {
    const request = f.readSummary();
    f.calls.at(-1).resolve(Response.json({ groups }));
    await request;
    return f.render();
  };
  f.selected.value = 'b';
  const all = await refresh([group, other, third]);
  assert.match(all, /aria-pressed="true">全部 4/);
  assert.match(all, /aria-pressed="false">待验收 2/);
  f.taskFilter.value = 'review';
  const filtered = await f.render();
  assert.match(filtered, /aria-pressed="true">待验收 2/);
  assert.match(filtered, /第一组.*2 项任务.*等待核收.*第三组.*检查结果/s);
  assert.doesNotMatch(filtered, /待回收|第二组|返工/);
  assert.equal(f.calls.length, 1);
  group.tasks[0].status = 'accepted';
  group.revision++;
  const empty = await refresh([group, other]);
  assert.match(empty, /aria-pressed="true">待验收 0/);
  assert.match(empty, /没有待验收的任务/);
  assert.doesNotMatch(empty, /remote-group/);
  f.taskFilter.value = 'all';
  assert.match(await f.render(), /已接受.*待回收回复.*已退回/s);
  assert.equal(f.calls.length, 2);
  f.taskFilter.value = 'review';
  assert.match(await refresh([third]), /检查结果/);
  f.selected.value = 'c';
  assert.doesNotMatch(await f.render(), /remote-filters|检查结果/);
  assert.match(await refresh([other]), /aria-pressed="true">全部 1/);
  f.taskFilter.value = 'review';
  f.props.rows = [device('b'), { ...device('c'), online: false }];
  assert.equal(f.taskFilter.value, 'all');
  assert.doesNotMatch(await f.render(), /remote-filters|没有待验收的任务/);
  assert.deepEqual(f.calls.map(call => call.connection.desktop.id), ['b', 'b', 'b', 'c']);
  assert.ok(f.calls.every(call => call.options.method === 'GET' && call.url === '/api/workbench/summary'));
});

test('待核对只列送达未知和待回收回复，按组定位，刷新归零不混入待验收', async t => {
  const f = fixture(t);
  const group = { threadId: 'one', title: '第一组', cwd: '/demo', revision: 1, tasks: [
    { id: '1', title: '等验收', status: 'review' },
    { id: '2', title: '丢失回执', status: 'linked', dispatchPhase: 'unknown' },
    { id: '3', title: '等回复', status: 'linked', dispatchPhase: 'completed' },
  ] };
  const other = { ...group, threadId: 'two', title: '第二组', tasks: [
    ...['not-dispatched', 'accepted', 'queued', 'running', 'failed', 'interrupted', undefined]
      .map((dispatchPhase, i) => ({ id: String(i), title: '其他进度', status: 'linked', dispatchPhase })),
  ] };
  const third = { ...group, threadId: 'three', title: '第三组', tasks: [group.tasks[1]] };
  f.selected.value = 'b';
  const request = f.readSummary();
  f.calls[0].resolve(Response.json({ groups: [group, other, third] }));
  await request;
  const all = await f.render();
  assert.match(all, /全部 11/);
  assert.match(all, /待验收 1/);
  assert.match(all, /aria-pressed="false">待核对 3/);
  assert.match(all, /1 项待验收.*2 项待核对.*第一组/s);
  assert.match(all, /1 项待核对.*第三组/s);
  f.taskFilter.value = 'check';
  const filtered = await f.render();
  assert.match(filtered, /aria-pressed="true">待核对 3/);
  assert.match(filtered, /第一组.*3 项任务.*丢失回执.*派发待核对.*等回复.*待回收回复.*第三组.*丢失回执/s);
  assert.doesNotMatch(filtered, /等验收|第二组|其他进度/);
  assert.equal(f.calls.length, 1);
  const refresh = f.readSummary();
  f.calls[1].resolve(result('重新核对后'));
  await refresh;
  const empty = await f.render();
  assert.match(empty, /aria-pressed="true">待核对 0/);
  assert.match(empty, /没有待核对的任务/);
  assert.doesNotMatch(empty, /remote-group|丢失回执/);
  f.taskFilter.value = 'review';
  assert.match(await f.render(), /重新核对后.*设计/s);
  assert.equal(f.calls.length, 2);
});

test('异常只列未派发、失败和中断，退回或重新关联后不再计入旧异常', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  const tasks = ['not-dispatched', 'failed', 'interrupted', 'running', 'completed', 'unknown', undefined]
    .map((dispatchPhase, i) => ({ id: String(i), title: '任务' + i, status: 'linked', dispatchPhase }));
  const group = { threadId: 'one', title: '混合进度', cwd: '/demo', revision: 1, tasks };
  const other = { ...group, threadId: 'two', title: '等待验收', tasks: [{ id: '8', title: '交付', status: 'review' }] };
  const request = f.readSummary();
  f.calls[0].resolve(Response.json({ groups: [group, other] }));
  await request;
  assert.match(await f.render(), /2 项待核对.*3 项异常.*混合进度/s);
  f.taskFilter.value = 'failed';
  const filtered = await f.render();
  assert.match(filtered, /aria-pressed="true">异常 3/);
  assert.match(filtered, /3 项异常.*混合进度.*7 项任务.*任务0.*未派发.*任务1.*执行失败.*任务2.*已中断/s);
  assert.doesNotMatch(filtered, /等待验收|项待核对|任务[3-6]/);
  assert.equal(f.calls.length, 1);
  const refresh = f.readSummary();
  f.calls[1].resolve(Response.json({ groups: [{ ...group, revision: 2, tasks: [
    { id: '0', title: '任务0', status: 'returned' }, tasks[6], tasks[3],
  ] }] }));
  await refresh;
  const empty = await f.render();
  assert.match(empty, /aria-pressed="true">异常 0/);
  assert.match(empty, /没有异常的任务/);
  assert.doesNotMatch(empty, /remote-group|执行失败/);
  f.taskFilter.value = 'all';
  assert.match(await f.render(), /已退回.*已关联.*执行中/s);
  assert.equal(f.calls.length, 2);
});

test('待核对遇拒绝时撤下旧结果，手动恢复后只看新记录，换配对清空筛选', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  const read = async response => {
    const request = f.readSummary();
    f.calls.at(-1).resolve(response);
    await request;
    return f.render();
  };
  const summary = title => Response.json({ groups: [{ threadId: 't', title, cwd: '/demo', revision: 1,
    tasks: [{ id: '1', title: '核对进度', status: 'linked', dispatchPhase: 'unknown' }] }] });
  await read(summary('原记录'));
  f.taskFilter.value = 'check';
  const denied = await read(new Response(null, { status: 403 }));
  assert.match(denied, /没有读取权限/);
  assert.doesNotMatch(denied, /原记录|待核对|核对进度|remote-filters/);
  const restored = await read(summary('新记录'));
  assert.match(restored, /aria-pressed="true">待核对 1.*新记录/s);
  assert.doesNotMatch(restored, /原记录/);
  f.props.rows = [{ ...device('b'), paired: { id: 'b', publicKey: 'new' } }];
  assert.doesNotMatch(await f.render(), /新记录|待核对|remote-filters/);
  assert.equal(f.calls.length, 3);
  assert.match(await read(result('新配对')), /aria-pressed="true">全部 1/);
  assert.ok(f.calls.every(call => call.options.method === 'GET' && call.url === '/api/workbench/summary'));
});

test('跨机摘要区分关联、执行和验收，不接受未知阶段或相互冲突的进度', async t => {
  const f = fixture(t);
  f.selected.value = 'b';
  for (const [status, phase, valid, flags] of [
    ['linked', undefined, true], ['linked', 'running', true], ['linked', 'unknown', true],
    ['review', 'running', false], ['linked', 'other', false],
    ['review', undefined, true, { collected: true }], ['linked', undefined, true, { continued: true }],
    ['linked', undefined, false, { collected: true }], ['review', undefined, false, { collected: 'false' }],
    ['linked', 'accepted', false, { continued: true }],
  ]) {
    const request = f.readSummary();
    const data = await result('目标项目').json();
    const task = data.groups[0].tasks[0];
    Object.assign(task, { status, dispatchPhase: phase }, flags);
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

const remoteTask = {
  threadId: 'leader', taskId: 'task', revision: 4, title: '核对首页', scope: '只读', acceptance: '列出结果',
  projectId: 'project', workerId: 'worker', attemptId: 'version', sourceCount: 1,
};

async function openRemoteTask(f, phase) {
  f.selected.value = 'b';
  const summary = f.readSummary();
  f.calls.at(-1).resolve(Response.json({ supportsTaskActions: true, groups: [
    { threadId: 'leader', title: '测试组', cwd: '/demo', revision: 4, tasks: [
      { id: 'task', title: '核对首页', status: 'linked', dispatchPhase: phase },
      { id: 'continued', title: '仅接手', status: 'linked', continued: true },
    ] },
  ] }));
  await summary;
  const group = f.groups.value[0];
  const task = group.tasks[0];
  const read = f.inspectTask(group, task);
  const call = f.calls.at(-1);
  assert.equal(call.options.method, 'GET');
  assert.equal(call.url, '/api/workbench/task?threadId=leader&taskId=task');
  call.resolve(Response.json(phase ? { ...remoteTask, phase, requestId: 'original' } : remoteTask));
  await read;
  return { group, task, confirm: () => f.inspectTask(group, task, f.detail.value) };
}

test('跨机派发只确认目标已登记的执行版本，收件回执不算交付，核对后待验收', async t => {
  const f = fixture(t);
  t.after(bindRelayDesktop('account', 'a', () => assert.fail('不得使用当前工作区传输')));
  const { group, task, confirm } = await openRemoteTask(f);
  const html = await f.render();
  assert.equal(html.match(/核对派发目标/g).length, 1);
  assert.match(html, /同名电脑 · b.*项目 project.*worker.*确认派发本次任务/s);
  const preview = f.detail.value;
  assert.equal(f.writing, false);
  const sent = confirm();
  assert.equal(f.writing, true);
  await f.inspectTask(group, task, preview);
  assert.equal(f.calls.length, 3);
  const write = f.calls[2];
  assert.equal(write.options.method, 'POST');
  assert.deepEqual(JSON.parse(write.options.body), { threadId: 'leader', revision: 4, taskId: 'task', attemptId: 'version',
    action: 'dispatch', confirm: 'send-task', expectedProjectId: 'project' });
  const accepted = { ...remoteTask, requestId: 'original', phase: 'accepted', revision: 6 };
  write.resolve(Response.json(accepted));
  await sent;
  assert.equal(f.writing, false);
  assert.equal(task.status, 'linked');
  assert.match(await f.render(), /已接收.*original.*核对进度与结果/s);
  const collected = confirm();
  assert.deepEqual(JSON.parse(f.calls[3].options.body), {
    action: 'collect', threadId: 'leader', revision: 6, taskId: 'task', attemptId: 'version',
  });
  f.calls[3].resolve(Response.json({ ...accepted, revision: 7, phase: 'completed', result: '合成结果', evidence: '轮次记录' }));
  await collected;
  assert.equal(task.status, 'review');
  assert.match(await f.render(), /待人工验收.*合成结果.*轮次记录/s);
  assert.ok(f.calls.every(call => call.connection.desktop.id === 'b' && call.connection.closed));
  assert.equal(relayDesktop(), 'a');
});

test('从待核对取回原回执后仍可查看任务、继续核对并读到交付', async t => {
  const f = fixture(t);
  const { confirm } = await openRemoteTask(f, 'unknown');
  f.taskFilter.value = 'check';
  const check = confirm();
  const accepted = { ...remoteTask, revision: 5, phase: 'accepted', requestId: 'original' };
  f.calls.at(-1).resolve(Response.json(accepted));
  await check;
  const html = await f.render();
  assert.match(html, /待核对 0/);
  assert.match(html, /已接收.*original.*核对进度与结果/s);
  const collect = confirm();
  f.calls.at(-1).resolve(Response.json({ ...accepted, revision: 6, phase: 'completed', result: '合成结果', evidence: '原轮次' }));
  await collect;
  assert.match(await f.render(), /待验收 1.*original.*待人工验收.*合成结果/s);
  assert.deepEqual(f.calls.slice(2).map(call => JSON.parse(call.options.body).action), ['collect', 'collect']);
});

test('从待核对直接查到失败或交付后，原编号和最新结果仍可见', async t => {
  for (const [phase, delivery, expected] of [
    ['failed', {}, /执行失败.*original.*关闭记录/s],
    ['completed', { result: '隔离交付', evidence: '原轮次' }, /待验收.*original.*待人工验收.*隔离交付.*原轮次/s],
  ]) {
    const f = fixture(t);
    const { confirm } = await openRemoteTask(f, 'unknown');
    f.taskFilter.value = 'check';
    const check = confirm();
    assert.equal(JSON.parse(f.calls.at(-1).options.body).action, 'collect');
    f.calls.at(-1).resolve(Response.json({ ...remoteTask, revision: 5, requestId: 'original', phase, ...delivery }));
    await check;
    const html = await f.render();
    assert.match(html, expected);
    assert.match(html, /待核对 0/);
    assert.doesNotMatch(html, /没有待核对的任务|确认派发本次任务/);
    assert.equal(f.calls.length, 3);
  }
});

test('等待派发时切换筛选，回执更新原任务但不覆盖用户的新选择', async t => {
  const f = fixture(t);
  const { confirm, task } = await openRemoteTask(f);
  const dispatch = confirm();
  f.taskFilter.value = 'check';
  f.calls.at(-1).resolve(Response.json({ ...remoteTask, revision: 6, phase: 'accepted', requestId: 'original' }));
  await dispatch;
  assert.equal(task.dispatchPhase, 'accepted');
  assert.equal(f.taskFilter.value, 'check');
  assert.match(await f.render(), /没有待核对的任务/);
  assert.equal(f.detail.value, undefined);
  assert.equal(f.writing, false);
});

test('同一电脑目录刷新保留确认，更换手机身份或授权方式必须重新读取', async t => {
  for (const changed of [{ phone: { publicKey: Uint8Array.of(2) } }, { authorization: 'account' }]) {
    const f = fixture(t);
    const { group, task } = await openRemoteTask(f);
    const preview = f.detail.value;
    f.props.rows = [device('a'), device('b')];
    assert.equal(f.detail.value, preview);
    const next = device('b');
    Object.assign(next.paired, changed);
    f.props.rows = [device('a'), next];
    assert.equal(f.detail.value, undefined);
    f.inspectTask(group, task, preview);
    assert.equal(f.calls.length, 2);
    assert.equal(f.groups.value, undefined);
    assert.doesNotMatch(await f.render(), /核对首页|确认派发本次任务/);
  }
});

test('派发回执不能直接充当交付，核对结果必须有同一版本的执行证据', async t => {
  for (const [phase, changes] of [
    [undefined, { result: '提前交付', evidence: '错误轮次' }],
    [undefined, { phase: 'completed' }],
    ['unknown', { result: '缺失证据' }],
    ['accepted', { result: '错误版本', evidence: '错误轮次', workerId: 'other' }],
    ['accepted', { result: '错误项目', evidence: '错误轮次', projectId: 'other' }],
    ['accepted', { result: '范围有变', evidence: '错误轮次', scope: '已改为写入' }],
  ]) {
    const f = fixture(t);
    const { confirm } = await openRemoteTask(f, phase);
    const write = confirm();
    f.calls.at(-1).resolve(Response.json({ ...remoteTask, revision: 6, requestId: 'original', phase: 'completed', ...changes }));
    await write;
    assert.match(f.error.value, /不匹配/);
    assert.equal(f.detail.value, undefined);
    assert.equal(f.groups.value, undefined);
  }
});

test('派发期间目录先报离线，迟到回执不恢复旧确认，恢复在线只手动重读', async t => {
  const f = fixture(t);
  const { confirm } = await openRemoteTask(f);
  const dispatch = confirm();
  const send = f.calls.at(-1);
  f.props.rows = [{ ...device('b'), online: false, status: '离线' }];
  assert.equal(send.options.signal.aborted, true);
  assert.equal(f.writing, false);
  const offline = await f.render();
  f.props.rows = [device('b')];
  send.resolve(Response.json({ ...remoteTask, revision: 6, phase: 'accepted', requestId: 'late' }));
  await dispatch;
  assert.match(offline, /离线.*原派发编号.*勿重复发送/);
  const html = await f.render();
  assert.match(html, />读取<\/button>/);
  assert.doesNotMatch(html, /已接收|确认派发本次任务|late/);
  assert.equal(f.calls.length, 3);
});

test('跨机发送断线只允许重读，原编号未知时只核对，迟到和错配结果均不得冒充成功', async t => {
  const f = fixture(t);
  const initial = await openRemoteTask(f);
  const send = initial.confirm();
  f.calls.at(-1).reject(new Error('断线'));
  await send;
  assert.equal(f.groups.value, undefined);
  assert.match(f.error.value, /勿重复发送/);
  const second = await openRemoteTask(f, 'unknown');
  assert.doesNotMatch(await f.render(), /确认派发本次任务/);
  const check = second.confirm();
  assert.equal(JSON.parse(f.calls.at(-1).options.body).action, 'collect');
  f.calls.at(-1).resolve(Response.json({ ...remoteTask, revision: 5, requestId: 'wrong', phase: 'completed', result: '错配', evidence: '其他轮次' }));
  await check;
  assert.match(f.error.value, /不匹配/);
  const third = await openRemoteTask(f, 'unknown');
  const late = third.confirm();
  f.selected.value = 'c';
  assert.equal(f.writing, false);
  f.calls.at(-1).resolve(Response.json({ ...remoteTask, revision: 5, requestId: 'original', phase: 'completed', result: '迟到' }));
  await late;
  assert.equal(f.detail.value, undefined);
  assert.doesNotMatch(await f.render(), /错配|迟到/);
  assert.equal(f.calls.filter(c => c.options.body && JSON.parse(c.options.body).action === 'dispatch').length, 1);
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
