import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as api from '../../apps/mobile/src/api.ts';
import { catalogStatus } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';
import * as workbench from '../../apps/mobile/src/features/workbench/workbench.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/workbench/WorkbenchPanel.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'workbench-test' });
const compiled = ts.transpileModule(script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

const first = { id: 's1', threadId: 'main', turnId: 'turn-1', itemId: 'user-1', text: '核对首页' };
const correction = { id: 's2', threadId: 'main', turnId: 'turn-2', itemId: 'user-2', text: '改为核对详情', supersedes: 's1' };
const pending = { id: 't1', title: '详情', scope: '移动端', acceptance: '可返回', attempts: [] };
const group = { id: 'group', threadId: 'main', enabled: true, revision: 4, sources: [first, correction], tasks: [pending], handoffs: [] };
const response = value => Response.json({ group: value });
const failure = status => Response.json({ message: '模拟失败' }, { status });

// 使用实际面板脚本及请求层，只替换聊天目录、消息详情缓存和网络。
function panel(t, reply, overrides = {}) {
  const calls = [], events = [], copies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options, input: options.body && JSON.parse(options.body) });
    return reply(calls.at(-1), calls.length);
  });
  const module = { exports: {} };
  const detail = vue.shallowRef(), version = vue.ref();
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return { ...vue, useId: () => 'workbench-test' };
    if (name === '../../api') return api;
    if (name === './workbench') return workbench;
    if (name === '../threads/useThreadCatalog') return { catalogStatus, useThreadCatalog: () => ({ stale: vue.ref(false), threads: vue.ref([]) }) };
    if (name === '../conversation/clipboard') return { copyText: async text => { copies.push(text); } };
    if (name === '../conversation/useConversationHistory') return {
      useConversationItemDetail: () => ({ detail, version, save(item, value) { detail.value = item; version.value = value; } }),
    };
    if (name === '../../transport') return { desktopStorageKey: key => key };
    return {};
  }, module, module.exports);
  const props = vue.reactive({ threadId: 'main', knownThread: () => undefined, turns: [], threads: [
    { id: 'main' }, { id: 'a', title: '同名' }, { id: 'b', title: '同名' }, { id: 'old', archived: true },
  ], ...overrides });
  const scope = vue.effectScope();
  const app = scope.run(() => vue.proxyRefs(module.exports.default.setup(props, {
    expose() {}, emit: name => events.push(name),
  })));
  t.after(() => scope.stop());
  return { app, calls, events, copies, dispose: () => scope.stop() };
}

const stopped = {
  id: 'v1', threadId: 'a', sourceIds: ['s2'], dispatch: {
    requestId: 'request-1', leaderThreadId: 'main', turnId: 'turn-3', projectId: 'project', phase: 'failed',
    candidates: ['hint'], stop: {
      turnLimit: true, latest: true, completedAt: 1_800_000_000,
      lastCompleted: { kind: 'fileChange', id: 'edit-1' }, pending: null,
    },
  },
};
const continued = { id: 'v2', threadId: 'hint', sourceIds: ['s2'], continuedFrom: stopped.id };
const limited = { ...group, supportsTakeover: true, tasks: [{ ...pending, attempts: [stopped] }] };
const taken = { ...limited, revision: 5, tasks: [{ ...pending, attempts: [stopped, continued] }] };

test('同轮到限的五节草稿按需复制，候选不默认选中，取消和改选不发送', async t => {
  const { app, calls, copies } = panel(t, (_, n) => response(n === 1 ? limited : taken), {
    canDispatch: true, threads: [{ id: 'main' }, { id: 'a' }, { id: 'cross', projectId: 'other' }, { id: 'b' }],
  });
  await setImmediate();
  app.show('takeover', app.group.tasks[0]);
  assert.match(workbench.attemptStatus(app.current), /轮次上限/);
  assert.equal(app.takeoverWarning, '');
  assert.equal(app.takeoverText.match(/^### \d\./gm).length, 5);
  for (const text of ['移动端', '可返回', 'edit-1', 'codex://threads/a', 'turn-3', 'request-1', '操作回执', 'user-2', '修订版']) {
    assert.ok(app.takeoverText.includes(text), text);
  }
  assert.ok(!app.takeoverText.includes(correction.text));
  assert.deepEqual(app.targets.map(thread => thread.id), ['hint', 'b']);
  assert.equal(app.targetId, '');
  assert.equal(copies.length, 0);
  app.takeoverText += '\n本地补充';
  await app.copyDraft();
  assert.deepEqual(copies, [app.takeoverText]);
  assert.match(app.copyStatus, /已复制/);
  app.takeoverText += '改动';
  await vue.nextTick();
  assert.equal(app.copyStatus, '');
  app.targetId = 'b';
  await vue.nextTick();
  app.confirmed = true;
  app.targetId = 'hint';
  await vue.nextTick();
  assert.equal(app.confirmed, false);
  app.submit();
  app.onEscape({ preventDefault() {} });
  assert.equal(app.page, 'overview');
  assert.equal(calls.length, 1);
  app.show('takeover', app.group.tasks[0]);
  app.targetId = 'hint';
  await vue.nextTick();
  app.confirmed = true;
  app.submit();
  app.submit();
  await setImmediate();
  assert.deepEqual(calls[1].input, { action: 'takeover', threadId: 'main', revision: 4, taskId: 't1',
    attemptId: 'v1', targetThreadId: 'hint', confirm: 'existing-worker' });
  assert.equal(app.page, 'overview');
  assert.deepEqual(app.task.attempts, [stopped, continued]);
  assert.match(workbench.attemptStatus(app.current), /已接手/);
  app.show('dispatch', app.task);
  app.confirmed = true;
  app.submit();
  assert.equal(calls.length, 2);
});

test('普通失败、主动停止、缺少证据、未决操作与旧版电脑只可核对', async t => {
  const { app, calls } = panel(t, () => response(limited));
  await setImmediate();
  for (const [change, reason] of [
    [{ phase: 'unknown' }, /未确认/],
    [{ phase: 'interrupted' }, /中断/],
    [{ stop: undefined }, /未确认/],
    [{ stop: { ...stopped.dispatch.stop, turnLimit: false } }, /未确认/],
    [{ stop: { ...stopped.dispatch.stop, latest: false } }, /其他轮次/],
    [{ turnId: undefined }, /待核对/],
    [{ stop: { ...stopped.dispatch.stop, pending: { kind: 'commandExecution', id: 'running' } } }, /未决/],
  ]) {
    const version = { ...stopped, dispatch: { ...stopped.dispatch, ...change } };
    assert.match(workbench.takeoverBlock(version), reason);
  }
  const old = { ...stopped, sourceIds: ['s1'] };
  const revised = { ...pending, attempts: [old] };
  app.group = { ...limited, tasks: [revised] };
  app.show('takeover', revised);
  assert.match(app.takeoverText, /已有修订.*user-2/);
  assert.match(app.takeoverWarning, /修订/);
  app.group = { ...limited, supportsTakeover: undefined };
  app.show('takeover', app.group.tasks[0]);
  assert.match(app.takeoverWarning, /人工核对/);
  assert.equal(app.picking, false);
  app.targetId = 'hint';
  app.confirmed = true;
  app.submit();
  assert.equal(calls.length, 1);
});

for (const status of [409, 503]) {
  test(`接手返回 ${status} 后只读回最新记录，保留原执行版且不重放`, async t => {
    const { app, calls } = panel(t, (_, n) => n === 1 ? response(limited) : n === 2 ? failure(status) : response(taken));
    await setImmediate();
    app.show('takeover', app.group.tasks[0]);
    app.targetId = 'hint';
    await vue.nextTick();
    app.confirmed = true;
    app.submit();
    await setImmediate();
    assert.equal(app.confirmed, false);
    if (status === 503) {
      assert.equal(app.stale, true);
      assert.match(app.error, /结果未确认/);
      app.submit();
      await app.reread();
    }
    assert.deepEqual(calls.map(call => call.input?.action), [undefined, 'takeover', undefined]);
    assert.equal(app.page, 'overview');
    assert.deepEqual(app.task.attempts, [stopped, continued]);
  });
}

test('待审批对话不可接手，核对期间版本变化保留手写内容并清空选择', async t => {
  const { app, calls } = panel(t, () => response(limited), { threads: [
    { id: 'b', status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
  ] });
  await setImmediate();
  app.show('takeover', app.group.tasks[0]);
  app.takeoverText = '已人工检查工作区';
  app.targetId = 'b';
  await vue.nextTick();
  assert.equal(app.targetStatus, '待审批');
  app.confirmed = true;
  app.submit();
  assert.equal(calls.length, 1);
  app.targetId = 'hint';
  await vue.nextTick();
  app.confirmed = true;
  assert.equal(app.canSubmit, true);
  app.group = { ...limited, revision: 5 };
  await vue.nextTick();
  assert.equal(app.takeoverText, '已人工检查工作区');
  assert.equal(app.targetId, '');
  assert.equal(app.confirmed, false);
  assert.match(app.takeoverWarning, /旧版/);
  assert.equal(app.canSubmit, false);
});

test('切换电脑返回时保留旧草稿文字，不能沿用旧版选择、确认或写入', async t => {
  const key = 'codex-mobile-workbench-drafts:main';
  const values = new Map([[key, JSON.stringify({ version: 'group:3', page: 'takeover', taskId: 't1',
    targetId: 'hint', takeoverText: '先检查旧回执', confirmed: true })]]);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: name => values.get(name), setItem: (name, value) => values.set(name, value), removeItem: name => values.delete(name),
  } });
  t.after(() => { delete globalThis.sessionStorage; });
  const { app, calls } = panel(t, () => response(limited));
  await setImmediate();
  assert.equal(app.takeoverText, '先检查旧回执');
  assert.match(app.takeoverWarning, /旧版/);
  assert.equal(app.picking, false);
  assert.equal(app.confirmed, false);
  assert.equal(app.targetId, '');
  assert.equal(app.prepareDeviceSwitch(), true);
  assert.equal(JSON.parse(values.get(key)).version, 'group:3');
  app.show('overview', app.task);
  assert.equal(values.has(key), false);
  app.show('takeover', app.task);
  app.targetId = 'hint';
  await vue.nextTick();
  app.confirmed = true;
  app.takeoverText = '补充核对记录';
  assert.equal(app.prepareDeviceSwitch(), true);
  const draft = JSON.parse(values.get(key));
  assert.equal(draft.takeoverText, '补充核对记录');
  assert.equal(draft.version, 'group:4');
  assert.equal(draft.confirmed, false);
  assert.equal(calls.length, 1);
});

test('派发确认只用于本次，取消、切换电脑和请求失败后都要重新确认', async t => {
  const task = { ...pending, attempts: [{ id: 'v1', threadId: 'a', sourceIds: ['s2'] }] };
  const next = { ...pending, id: 't2', attempts: [{ id: 'v2', threadId: 'b', sourceIds: ['s2'] }] };
  const value = { ...group, tasks: [task, next] };
  const key = 'codex-mobile-workbench-drafts:main';
  const values = new Map([[key, JSON.stringify({ page: 'dispatch', taskId: task.id, version: 'group:4', confirmed: true })]]);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: name => values.get(name) ?? null, setItem: (name, data) => values.set(name, data),
    removeItem: name => values.delete(name),
  } });
  t.after(() => { delete globalThis.sessionStorage; });
  const { app, calls } = panel(t, call => call.input ? failure(400) : response(value), { canDispatch: true });
  await setImmediate();
  assert.equal(app.page, 'dispatch');
  assert.equal(app.confirmed, false, '旧草稿不恢复发送授权');
  app.confirmed = true;
  assert.equal(app.prepareDeviceSwitch(), true);
  assert.equal(JSON.parse(values.get(key)).confirmed, false);
  app.show('overview', task);
  app.show('dispatch', next);
  app.submit();
  assert.equal(calls.length, 1);
  app.confirmed = true;
  app.submit();
  await setImmediate();
  assert.equal(app.confirmed, false);
  app.submit();
  assert.deepEqual(calls.slice(1).map(c => c.input.taskId), [next.id]);
});

test('派发须确认，未知回执只核对同一版，失败不能接受', async t => {
  const attempt = { id: 'v1', threadId: 'a', sourceIds: ['s2'] };
  const task = { ...pending, attempts: [attempt] };
  const { app, calls } = panel(t, (_, n) => {
    const dispatch = n === 1 ? undefined : { phase: n === 2 ? 'unknown' : 'failed', requestId: 'r1' };
    return response({ ...group, revision: 3 + n, tasks: [{ ...task, attempts: [{ ...attempt, dispatch }] }] });
  }, { canDispatch: true });
  await setImmediate();
  app.show('dispatch', task);
  app.submit();
  assert.equal(calls.length, 1);
  app.confirmed = true;
  app.submit();
  app.submit();
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input, { action: 'dispatch', confirm: 'send-task', threadId: 'main',
    taskId: 't1', attemptId: 'v1', revision: 4 });
  assert.equal(workbench.attemptStatus(app.current), '派发待核对');
  app.show('dispatch', task);
  app.confirmed = true;
  app.submit();
  assert.equal(calls.length, 2);
  await app.sync({ action: 'collect', taskId: task.id, attemptId: attempt.id });
  assert.equal(workbench.dispatchFailed(app.current.dispatch.phase), true);
  app.show('review', task);
  app.submit('accept');
  assert.equal(calls.length, 3);
});

test('只选本对话尚未登记的用户条目，修订提交标识，不用预览或手写文字替代原文', async t => {
  const text = '  收窄范围\n保留空白  ';
  const { app, calls } = panel(t, (_, count) => count === 1 ? response(group) : failure(400), {
    turns: [
      { id: 'turn-1', items: [{ id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: first.text }] }] },
      { id: 'turn-3', items: [
        { id: 'assistant', type: 'agentMessage', text: '建议' },
        { id: 'image', type: 'userMessage', content: [{ type: 'image' }] },
        { id: 'real', type: 'userMessage', content: [{ type: 'text', text }] },
      ] },
    ],
  });
  await setImmediate();
  app.show('addSource');
  assert.equal(app.messages.length, 1);
  assert.deepEqual(app.latestSources.map(source => source.id), ['s2']);
  app.messageKey = app.messages[0].key;
  assert.equal(app.original, text);
  app.supersedes = 's2';
  app.submit();
  app.submit();
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input, { action: 'addSource', threadId: 'main', revision: 4,
    turnId: 'turn-3', itemId: 'real', supersedes: 's2' });
  assert.equal(app.original, text, '校验失败保留选择');
  assert.equal(app.error, '模拟失败');
});

test('长消息完整详情到达前不能登记，切换条目后旧详情不能覆盖新选择', async t => {
  const long = { id: 'long', type: 'userMessage', content: [{ type: 'text', text: '摘要' }], deferredBody: true, detailVersion: 'v1' };
  const other = { id: 'other', type: 'userMessage', content: [{ type: 'text', text: '第二条' }] };
  let finish;
  const { app, calls } = panel(t, (_, count) => count === 1 ? response(group) : new Promise(resolve => { finish = resolve; }),
    { turns: [{ id: 'turn', items: [other, long] }] });
  await setImmediate();
  app.show('addSource');
  app.messageKey = app.messages[0].key;
  await vue.nextTick();
  assert.equal(app.canSubmit, false);
  assert.match(calls[1].url, /itemId=long&version=v1/);
  app.messageKey = app.messages[1].key;
  await vue.nextTick();
  finish(Response.json({ item: { id: 'long', type: 'userMessage', content: [{ type: 'text', text: '完整正文' }] } }));
  await setImmediate();
  assert.equal(app.original, '第二条');
});

test('只按每项最新版统计待验收，筛选不发请求，也不缩小换主核对范围', async t => {
  const linked = { id: 'v1', threadId: 'a', sourceIds: ['s2'] };
  const ready = { ...linked, result: '已交付', evidence: '检查记录' };
  const returned = { ...ready, decision: 'return', feedback: '重新检查' };
  const tasks = [
    pending,
    { ...pending, id: 'linked', attempts: [returned, { ...linked, id: 'v2' }] },
    { ...pending, id: 'review', attempts: [returned, { ...ready, id: 'v3', threadId: 'b' }] },
    { ...pending, id: 'returned', attempts: [{ ...linked, decision: 'return', feedback: '重新关联' }] },
    { ...pending, id: 'accepted', attempts: [{ ...ready, decision: 'accept' }] },
  ];
  const { app, calls } = panel(t, () => response({ ...group, tasks }));
  await setImmediate();
  const ids = () => app.visibleTasks.map(({ entry }) => entry.id);
  assert.deepEqual(ids(), tasks.map(item => item.id));
  app.taskFilter = 'pending';
  assert.deepEqual(ids(), ['t1', 'linked', 'review', 'returned']);
  app.taskFilter = 'accepted';
  assert.deepEqual(ids(), ['accepted']);
  app.taskFilter = 'review';
  assert.deepEqual(ids(), ['review']);
  assert.equal(app.visibleTasks[0].last.id, 'v3');
  assert.deepEqual(app.deliveryFields(tasks[3].attempts[0]), [['验收意见', '重新关联']]);
  app.show('handoff');
  app.targetId = 'a';
  await vue.nextTick();
  app.sourceIds = ['s1', 's2'];
  app.confirmed = true;
  app.checkedTasks = ['review'];
  assert.equal(app.canSubmit, false);
  app.checkedTasks = ['t1', 'linked', 'review', 'returned'];
  assert.equal(app.canSubmit, true);
  assert.equal(calls.length, 1);
});

test('手动关联后按版本登记交付，退回保留反馈，另一执行者重交后只接受新版', async t => {
  const a = { id: 'v1', threadId: 'a', sourceIds: ['s2'] };
  const delivered = { ...a, result: '完成', evidence: '截图', unverified: '横屏' };
  const returned = { ...delivered, decision: 'return', feedback: '补横屏' };
  const b = { id: 'v2', threadId: 'b', sourceIds: ['s2'], result: '横屏完成', evidence: '记录', unverified: '' };
  const versions = [[], [a], [delivered], [returned], [returned, { id: 'v2', threadId: 'b', sourceIds: ['s2'] }],
    [returned, b], [returned, { ...b, decision: 'accept', feedback: '' }]];
  const { app, calls } = panel(t, (_, n) => response({ ...group, revision: n + 3, tasks: [{ ...pending, attempts: versions[n - 1] }] }));
  await setImmediate();
  for (const id of ['a', 'b']) {
    app.show('link', app.group.tasks[0]);
    assert.deepEqual(app.targets.map(thread => thread.id), ['a', 'b']);
    app.targetId = id;
    assert.equal(app.canSubmit, false);
    app.sourceIds = ['s2'];
    app.submit();
    await setImmediate();
    app.show('deliver', app.group.tasks[0]);
    const delivery = id === 'a' ? delivered : b;
    app.result = delivery.result;
    app.evidence = delivery.evidence;
    app.unverified = delivery.unverified;
    app.submit();
    await setImmediate();
    app.show('review', app.group.tasks[0]);
    app.submit('return');
    assert.equal(app.busy, false, '缺少意见不能退回');
    if (id === 'a') app.feedback = '补横屏';
    app.submit(id === 'a' ? 'return' : 'accept');
    await setImmediate();
  }
  assert.deepEqual(calls.slice(1).map(({ input: i }) => [i.revision, i.action, i.targetThreadId || i.attemptId, i.decision]), [
    [4, 'link', 'a', undefined], [5, 'deliver', 'v1', undefined], [6, 'review', 'v1', 'return'],
    [7, 'link', 'b', undefined], [8, 'deliver', 'v2', undefined], [9, 'review', 'v2', 'accept'],
  ]);
  assert.ok(calls.every(call => call.url.split('?')[0] === '/api/workbench'));
  assert.equal(app.pending.length, 0);
  assert.deepEqual(app.group.tasks[0].attempts[0], returned);
  const [previous, current] = app.group.tasks[0].attempts;
  assert.deepEqual(app.deliveryFields(previous), [
    ['交付结果', '完成'], ['验证证据', '截图'], ['未验证项', '横屏'], ['验收意见', '补横屏'],
  ]);
  assert.deepEqual(app.deliveryFields(current), [
    ['交付结果', '横屏完成'], ['验证证据', '记录'], ['未验证项', '未填写'],
  ]);
});

test('抽屉返回定位原任务，按住 Escape 不连关，验收后回到空筛选入口', async t => {
  const attempt = { id: 'v1', threadId: 'a', sourceIds: ['s2'], result: '交付', evidence: '检查记录' };
  const { app, calls } = panel(t, (_, n) => response({ ...group, revision: n + 3,
    tasks: [{ ...pending, attempts: [n === 1 ? attempt : { ...attempt, decision: 'accept' }] }],
  }));
  await setImmediate();
  const doc = { body: {} };
  const control = () => vue.markRaw({ focus() { doc.activeElement = this; }, scrollIntoView() {} });
  const heading = control(), summary = control(), filter = control();
  app.panel = vue.markRaw({
    ownerDocument: doc, closest: () => null, contains: el => [heading, summary, filter].includes(el),
    scrollIntoView() {},
    querySelector(selector) {
      if (selector === '.current-task > summary' && app.visibleTasks.some(({ entry }) => entry.id === app.taskId)) return summary;
      if (selector === '.task-filters [aria-pressed="true"]') return filter;
    },
  });
  app.heading = heading;
  app.taskFilter = 'review';
  app.show('review', app.group.tasks[0]);
  await vue.nextTick();
  assert.equal(doc.activeElement, heading);
  app.onEscape({ isComposing: true });
  assert.equal(app.page, 'review');
  app.onEscape({ preventDefault() {} });
  await vue.nextTick();
  assert.equal(doc.activeElement, summary);
  app.onEscape({ repeat: true, preventDefault() {} });
  assert.equal(app.open, true);
  app.show('review', app.group.tasks[0]);
  await vue.nextTick();
  app.submit('accept');
  await setImmediate();
  assert.equal(calls.length, 2);
  assert.equal(app.taskFilter, 'review');
  assert.deepEqual(app.visibleTasks, []);
  assert.equal(doc.activeElement, filter);
  app.onEscape({ preventDefault() {} });
  assert.equal(app.open, false);
});

test('桌面验收遇到冲突只重读，更新筛选后不抢回已移至聊天的焦点', async t => {
  const attempt = { id: 'v1', threadId: 'a', sourceIds: ['s2'], result: '交付', evidence: '记录' };
  const { app, calls } = panel(t, (_, n) => {
    if (n === 2) return failure(409);
    return response({ ...group, revision: n === 1 ? 4 : 5,
      tasks: [{ ...pending, attempts: [n === 1 ? attempt : { ...attempt, decision: 'return', feedback: '另一端已退回' }] }],
    });
  }, { docked: true });
  await setImmediate();
  const doc = { activeElement: { contains: () => false } };
  const moved = () => assert.fail('聊天已获得焦点');
  const control = vue.markRaw({ focus: moved, scrollIntoView: moved });
  app.panel = vue.markRaw({ ownerDocument: doc, closest: () => null, contains: () => false, querySelector: () => control });
  app.heading = control;
  app.taskFilter = 'review';
  app.show('review', app.group.tasks[0]);
  app.submit('accept');
  await setImmediate();
  app.alert = control;
  await vue.nextTick();
  assert.match(app.error, /已刷新/);
  assert.equal(app.page, 'overview');
  assert.equal(app.taskFilter, 'review');
  assert.deepEqual(app.visibleTasks, []);
  assert.equal(app.pending[0].last.feedback, '另一端已退回');
  assert.deepEqual(calls.map(call => call.input?.action), [undefined, 'review', undefined]);
});

test('交付依据已有修订，不能接受旧版，仍可按原执行记录退回', async t => {
  const attempt = { id: 'a1', threadId: 'a', sourceIds: ['s1'], result: '完成', evidence: '检查记录' };
  const { app, calls } = panel(t, (_, count) => count === 1
    ? response({ ...group, tasks: [{ ...pending, attempts: [attempt] }] }) : failure(400));
  await setImmediate();
  app.show('review', app.group.tasks[0]);
  app.submit('accept');
  assert.equal(calls.length, 1);
  app.feedback = '请核对修订';
  app.submit('return');
  await setImmediate();
  assert.deepEqual(calls[1].input, { threadId: 'main', revision: 4, action: 'review',
    taskId: pending.id, attemptId: attempt.id, decision: 'return', feedback: '请核对修订' });
});

test('换主需要核对全部修订及未决任务，改选接手者须重新核对，换主成功后旧主只读', async t => {
  const { app, calls } = panel(t, (_, count) => count === 1 ? response(group)
    : response({ ...group, revision: 5, threadId: 'b', handoffs: [{ from: 'main', to: 'b', sourceIds: ['s1', 's2'] }] }));
  await setImmediate();
  app.show('handoff');
  app.targetId = 'a';
  await vue.nextTick();
  app.confirmed = true;
  app.sourceIds = ['s2'];
  app.submit();
  app.sourceIds = ['s2', 's1'];
  app.submit();
  assert.equal(calls.length, 1);
  app.checkedTasks = ['t1'];
  assert.equal(app.canSubmit, true);
  app.targetId = 'b';
  await vue.nextTick();
  assert.equal(app.canSubmit, false);
  assert.deepEqual(app.sourceIds, []);
  assert.deepEqual(app.checkedTasks, []);
  app.sourceIds = ['s2', 's1'];
  app.checkedTasks = ['t1'];
  app.confirmed = true;
  app.submit();
  await setImmediate();
  assert.deepEqual(calls[1].input, { threadId: 'main', revision: 4, action: 'handoff', targetThreadId: 'b', sourceIds: ['s1', 's2'] });
  assert.equal(app.owner, false);
  assert.equal(app.writable, false);
  assert.equal(await app.sync({ action: 'setEnabled', enabled: false }), false);
  assert.equal(calls.length, 2);
});

test('启用冲突只重读，停用后仍可读，重新启用使用最新版本', async t => {
  const { app, calls } = panel(t, (_, n) => [
    response(null), failure(409), response(group), response({ ...group, revision: 5, enabled: false }),
    response({ ...group, revision: 6 }),
  ][n - 1]);
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workbench?threadId=main');
  await app.sync({ action: 'create' });
  assert.deepEqual(calls[1].input, { threadId: 'main', revision: 0, action: 'create' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].input, undefined);
  assert.match(app.error, /已刷新/);
  await app.sync({ action: 'setEnabled', enabled: false });
  assert.equal(app.writable, false);
  assert.deepEqual(app.group.tasks, [pending]);
  assert.equal(await app.sync({ action: 'addTask', title: '越界' }), false);
  await app.sync({ action: 'setEnabled', enabled: true });
  assert.equal(calls[4].input.revision, 5);
  assert.equal(app.writable, true);
});

test('读取被拒后移除旧记录，手动重读通过前禁止写入', async t => {
  const { app, calls } = panel(t, (_, n) => n === 2 ? failure(403) : response(group));
  await setImmediate();
  assert.equal(app.group.revision, 4);
  assert.equal(await app.sync(), false);
  assert.equal(app.group, undefined);
  assert.deepEqual(app.visibleTasks, []);
  assert.equal(app.stale, true);
  assert.equal(app.writable, false);
  assert.equal(await app.sync({ action: 'create' }), false);
  assert.equal(calls.length, 2);
  await app.reread();
  assert.equal(app.writable, true);
  assert.equal(app.error, '');
});

test('新关联目标被拒后隐藏原组，同版重读后保留选择且没有重发', async t => {
  const { app, calls } = panel(t, (_, n) => n === 2 ? failure(403) : n === 3 ? failure(503) : response(group));
  await setImmediate();
  app.show('link', pending);
  app.targetId = 'a';
  app.sourceIds = ['s2'];
  app.submit();
  await setImmediate();
  assert.equal(app.group, undefined);
  assert.equal(app.writable, false);
  assert.equal(app.canSubmit, false);
  assert.match(app.error, /模拟失败/);
  assert.doesNotMatch(app.error, /结果未确认/);
  app.submit();
  assert.equal(calls.length, 2);
  await app.reread();
  assert.equal(app.group, undefined);
  assert.equal(app.stale, true);
  await app.reread();
  assert.equal(app.page, 'link');
  assert.equal(app.task.id, pending.id);
  assert.equal(app.targetId, 'a');
  assert.deepEqual(app.sourceIds, ['s2']);
  assert.equal(app.canSubmit, true);
  assert.deepEqual(calls.map(call => call.input?.action), [undefined, 'link', undefined, undefined]);
});

for (const reason of ['组不可读', '已换主']) {
  test(`写入被拒后重读发现${reason}，丢弃旧表单并回到概览`, async t => {
    const { app, calls } = panel(t, (_, n) => {
      if (n === 1) return response(group);
      if (n === 2 || reason === '组不可读') return failure(403);
      return response({ ...group, revision: 5, threadId: 'b' });
    });
    await setImmediate();
    app.show('addTask');
    app.title = '核对';
    app.scope = '界面';
    app.acceptance = '可读';
    app.submit();
    await setImmediate();
    assert.equal(app.group, undefined);
    assert.equal(app.stale, true);
    await app.reread();
    assert.equal(app.page, 'overview');
    assert.equal(app.title, '');
    assert.equal(app.writable, false);
    assert.equal(app.group?.threadId, reason === '已换主' ? 'b' : undefined);
    assert.deepEqual(calls.map(call => call.input?.action), [undefined, 'addTask', undefined]);
  });
}

test('写入结果不明时保留输入、禁止重发，核对后只写一次', async t => {
  const { app, calls } = panel(t, (_, n) => {
    if (n === 2) throw new TypeError('offline');
    return response(n === 4 ? { ...group, revision: 5 } : group);
  });
  await setImmediate();
  app.show('addTask');
  app.title = '检查';
  app.scope = '界面';
  app.acceptance = '可读';
  app.submit();
  await setImmediate();
  assert.equal(app.stale, true);
  app.submit();
  assert.equal(calls.length, 2);
  await app.reread();
  assert.equal(app.title, '检查');
  app.submit();
  await setImmediate();
  assert.deepEqual(calls[3].input, { threadId: 'main', revision: 4, action: 'addTask', title: '检查', scope: '界面', acceptance: '可读' });
  assert.equal(app.page, 'overview');
});

test('切聊后旧请求即使迟到也不重读或触发失效，当前授权失效交回登录入口', async t => {
  let finish;
  const { app, calls, events, dispose } = panel(t, (_, n) => n === 1 ? response(group) : new Promise(resolve => { finish = resolve; }));
  await setImmediate();
  const saving = app.sync({ action: 'setEnabled', enabled: false });
  dispose();
  assert.equal(calls[1].options.signal.aborted, true);
  let expired = false;
  const next = vue.effectScope();
  t.after(() => next.stop());
  const oldReply = finish;
  const current = next.run(() => workbench.useWorkbench('next', () => { expired = true; }));
  oldReply(failure(409));
  await saving;
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, '/api/workbench?threadId=next');
  assert.equal(current.busy.value, true);
  assert.deepEqual(events, []);
  finish(failure(401));
  await setImmediate();
  assert.equal(expired, true);
  assert.equal(current.group.value, undefined);
});

test('空闲工作台允许切换，填写内容按当前电脑和对话保存', async t => {
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
  });
  t.after(() => { delete globalThis.sessionStorage; });
  const { app } = panel(t, () => response(group));
  await setImmediate();
  app.show('addTask');
  app.title = '切换后继续';
  app.scope = '原电脑';
  app.acceptance = '回来核对';
  assert.equal(app.prepareDeviceSwitch(), true);
  const saved = JSON.parse(values.get('codex-mobile-workbench-drafts:main'));
  assert.equal(saved.page, 'addTask');
  assert.equal(saved.title, '切换后继续');
  assert.equal(saved.scope, '原电脑');
  assert.equal(saved.acceptance, '回来核对');
});

test('工作台版本变化时只恢复文字，选择和确认必须重新核对', async t => {
  const values = new Map([['codex-mobile-workbench-drafts:main', JSON.stringify({
    version: 'group:3', page: 'handoff', taskId: 't1', taskFilter: 'pending', messageKey: '',
    sourceIds: ['s1', 's2'], checkedTasks: ['t1'], supersedes: '', targetId: 'a', targetQuery: '',
    title: '保留标题', scope: '保留范围', acceptance: '保留验收', result: '', evidence: '', unverified: '', feedback: '', confirmed: true,
  })]]);
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) },
  });
  t.after(() => { delete globalThis.sessionStorage; });
  const { app } = panel(t, () => response(group));
  await setImmediate();
  assert.equal(app.page, 'handoff');
  assert.equal(app.title, '保留标题');
  assert.equal(app.scope, '保留范围');
  assert.equal(app.acceptance, '保留验收');
  assert.deepEqual(app.sourceIds, []);
  assert.deepEqual(app.checkedTasks, []);
  assert.equal(app.targetId, '');
  assert.equal(app.confirmed, false);
  assert.match(app.error, /记录已变化/);
});

test('同一版本恢复工作台草稿时保留换主选择，记录更新后重新回到概览', async t => {
  const values = new Map([['codex-mobile-workbench-drafts:main', JSON.stringify({
    version: 'group:4', page: 'handoff', taskId: 't1', taskFilter: 'pending', messageKey: '',
    sourceIds: ['s1', 's2'], checkedTasks: ['t1'], supersedes: '', targetId: 'a', targetQuery: '',
    title: '保留标题', scope: '保留范围', acceptance: '保留验收', result: '', evidence: '', unverified: '', feedback: '', confirmed: true,
  })]]);
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) },
  });
  t.after(() => { delete globalThis.sessionStorage; });
  const { app } = panel(t, () => response(group));
  await setImmediate();
  await vue.nextTick();
  assert.equal(app.page, 'handoff');
  assert.equal(app.targetId, 'a');
  assert.deepEqual(app.sourceIds, ['s1', 's2']);
  assert.deepEqual(app.checkedTasks, ['t1']);
  assert.equal(app.confirmed, true);
  assert.equal(app.canSubmit, true);

  app.group = { ...group, revision: 5 };
  await vue.nextTick();
  assert.equal(app.page, 'overview');
  assert.deepEqual(app.sourceIds, []);
  assert.deepEqual(app.checkedTasks, []);
  assert.equal(app.confirmed, false);
});

test('工作台写入期间不能切换，结果不明仍保留原表单', async t => {
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) },
  });
  t.after(() => { delete globalThis.sessionStorage; });
  let finish;
  const { app } = panel(t, (_, count) => count === 1 ? response(group) : new Promise(resolve => { finish = resolve; }));
  await setImmediate();
  app.remoteWriting = true;
  assert.equal(app.prepareDeviceSwitch(), false);
  app.remoteWriting = false;
  assert.equal(app.prepareDeviceSwitch(), true);
  app.show('addTask');
  app.title = '等待回执';
  app.scope = '工作台';
  app.acceptance = '不重发';
  app.submit();
  assert.equal(app.prepareDeviceSwitch(), false);
  assert.match(app.error, /正在写入/);
  finish(failure(503));
  await setImmediate();
  assert.equal(app.title, '等待回执');
  assert.equal(app.scope, '工作台');
  assert.equal(app.acceptance, '不重发');
});
