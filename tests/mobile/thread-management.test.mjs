import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import * as api from '../../apps/mobile/src/api.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/threads/ThreadManagement.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const compiled = ts.transpileModule(compileScript(descriptor, { id: 'management' }).content,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function loadManagement(runtime, respond) {
  const calls = [], module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => name === 'vue' ? runtime
    : name === '../../api' ? { threadUrl: api.threadUrl, request: async (url, options) => {
      const call = { url, input: JSON.parse(options.body) };
      calls.push(call);
      return respond(call, options);
    } } : {}, module, module.exports);
  return { component: module.exports.default, calls };
}

function fixture(t, respond) {
  const props = vue.reactive({ open: true, connected: true, thread: { id: 'chat', title: '原名' },
    capabilities: { threadRename: true, threadPin: true, threadReadState: true, threadArchive: true, threadDelete: true } });
  const events = [], cleanup = [];
  const { component, calls } = loadManagement({ ...vue, useId: () => 'management', onBeforeUnmount: callback => cleanup.push(callback) }, respond);
  const scope = vue.effectScope();
  const app = scope.run(() => component.setup(props, { expose() {}, emit: (...event) => events.push(event) }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  const icon = () => vue.h('svg');
  const sheet = (_, { attrs, slots }) => vue.h('dialog',
    { closedby: attrs.closedby, 'data-dismissible': attrs.dismissible }, slots.default());
  const view = { ...component, template: descriptor.template.content, setup: () => ({ ...app }),
    components: { NativeSheet: sheet, ChatDotRound: icon, Close: icon, Delete: icon,
      FolderOpened: icon, Loading: icon, Top: icon } };
  return { props, calls, events, app, view, render: () => renderToString(vue.createSSRApp(view, props)) };
}

test('正文更新只改变时间时不重绘管理内容，改名、归档和置顶仍分别更新', async t => {
  const f = fixture(t);
  let renders = 0;
  // 在面板内读取真实模板插槽，只统计管理内容的渲染，不挂载原生对话框。
  f.view.components.NativeSheet = {
    inheritAttrs: false, emits: ['close', 'after-close'],
    setup: (_, { slots }) => () => {
      slots.default();
      renders++;
      return null;
    },
  };
  const host = {};
  const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null });
  const page = renderer.createApp({ render: () => vue.h(f.view, { ...f.props }) });
  page.mount(host);
  t.after(() => page.unmount());
  assert.equal(renders, 1);
  for (const updatedAt of [1, 2]) {
    f.props.thread = { ...f.props.thread, updatedAt };
    await vue.nextTick();
    assert.equal(renders, 1);
  }
  for (const change of [{ title: '新名称' }, { archived: true }, { pinnedIndex: 0 }]) {
    const before = renders;
    f.props.thread = { ...f.props.thread, ...change };
    await vue.nextTick();
    assert.equal(renders, before + 1);
  }
});

test('从直达链接打开管理面板，详情到达前只可关闭，到达后按目标状态取消置顶', async t => {
  const result = { threadId: 'linked', pinned: false };
  const f = fixture(t, () => result);
  f.props.open = false;
  f.props.thread = null;
  await vue.nextTick();
  f.props.open = true;
  await vue.nextTick();
  const waiting = await f.render();
  assert.match(waiting, /aria-label="关闭聊天管理"/);
  assert.doesNotMatch(waiting, /聊天名称|标为未读|置顶|归档聊天|恢复聊天|删除聊天/);
  await f.app.apply('pin');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);

  f.props.thread = { id: 'linked', title: '链接目标', pinnedIndex: 0 };
  await vue.nextTick();
  assert.equal(f.app.title.value, '链接目标');
  assert.match(await f.render(), /取消置顶/);
  await f.app.apply('pin');
  assert.deepEqual(f.calls, [{ url: '/api/threads/linked/manage?action=pin', input: { pinned: false } }]);
  assert.deepEqual(f.events, [['close'], ['changed', result]]);
});

test('未编辑时跟随同一聊天改名，已有输入不被推送覆盖，提交前去掉首尾空白', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  assert.equal(f.app.title.value, '原名');
  f.props.thread = { id: 'chat', title: '桌面名称' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '桌面名称');
  assert.equal(f.app.canRename.value, false);

  f.app.title.value = '编辑中的名称';
  f.props.thread = { id: 'chat', title: '编辑中的名称' };
  await vue.nextTick();
  assert.equal(f.app.canRename.value, false);
  await f.app.apply('rename');
  f.props.thread = { id: 'chat', title: '同步名称' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '编辑中的名称');
  assert.equal(f.app.canRename.value, true);

  f.app.title.value = '同步名称';
  f.props.thread = { id: 'chat', title: '最新名称' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '最新名称');
  assert.equal(f.app.canRename.value, false);
  assert.deepEqual(f.calls, []);

  f.app.title.value = '  新名称  ';
  f.props.thread.title = '桌面再次改名';
  await vue.nextTick();
  assert.equal(f.app.title.value, '  新名称  ');
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title: '新名称' } }]);
});

test('原名含首尾空白时，未编辑或推送与草稿相同不提交，手动去掉空白后可保存', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  f.props.thread = { id: 'chat', title: '　原名  ' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '　原名  ');
  assert.deepEqual(buttonStates(await f.render(), ['保存名称']), { 保存名称: '禁用' });
  await f.app.apply('rename');

  f.app.title.value = '  新名　';
  f.props.thread = { id: 'chat', title: '  新名　' };
  await vue.nextTick();
  await f.app.apply('rename');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);

  f.app.title.value = '新名';
  assert.deepEqual(buttonStates(await f.render(), ['保存名称']), { 保存名称: '可用' });
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title: '新名' } }]);
});

test('改名按去空白后的码点校验，超限保留原文，修正后完整提交第 200 个字符', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  const title = '甲'.repeat(199) + '😀';
  const longDraft = `  ${title}乙  `;
  f.app.title.value = longDraft;
  const invalid = await f.render();
  assert.doesNotMatch(invalid, /<input[^>]*maxlength=/i);
  assert.match(invalid, /aria-invalid="true"/);
  assert.match(invalid, /aria-describedby="management-limit"/);
  assert.match(invalid, /id="management-limit"[^>]*>聊天名称最多 200 个字符/);
  assert.equal(f.app.canRename.value, false);
  await f.app.apply('rename');
  assert.equal(f.app.title.value, longDraft);
  assert.deepEqual(f.calls, []);

  f.app.title.value = `  ${title}  `;
  assert.equal(f.app.canRename.value, true);
  assert.doesNotMatch(await f.render(), /management-limit|aria-invalid="true"/);
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', title }]]);
});

test('空白、未改名和输入法组词期间不提交旧名称，结束组词后只保存用户确认的名称', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  for (const value of ['', '　 ', '  原名  ']) {
    f.app.title.value = value;
    assert.equal(f.app.canRename.value, false);
    await f.app.apply('rename');
  }
  f.app.title.value = '已有输入';
  f.app.composingTitle.value = true;
  assert.equal(f.app.canRename.value, false);
  await f.app.apply('rename');
  f.app.title.value = '已有输入法候选词';
  f.app.composingTitle.value = false;
  assert.equal(f.app.canRename.value, true);
  assert.deepEqual(f.calls, []);
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title: '已有输入法候选词' } }]);
});

test('正文改名失败后继续组词，同值快照保留草稿和错误，不移焦或重发', async t => {
  const f = fixture(t, () => { throw new Error('改名失败'); });
  f.props.capabilities = { native: true, threadRename: true };
  f.app.title.value = '  改名草稿  ';
  await f.app.apply('rename');
  const document = { body: {}, activeElement: null };
  const failure = feedbackElement(document, {});
  f.app.feedback.value = failure;
  await vue.nextTick();
  assert.equal(document.activeElement, failure);

  const nameInput = {};
  document.activeElement = nameInput;
  f.app.composingTitle.value = true;
  await vue.nextTick();
  f.props.thread = { ...f.props.thread };
  f.props.capabilities = { ...f.props.capabilities };
  await vue.nextTick();
  const html = await f.render();
  assert.match(html, /<input\b[^>]*value="  改名草稿  "/);
  assert.doesNotMatch(html, /<input\b[^>]*\b(disabled|readonly)\b/);
  assert.match(html, /role="alert"[^>]*>改名失败/);
  assert.deepEqual(buttonStates(html, ['保存名称']), { 保存名称: '禁用' });
  assert.equal(document.activeElement, nameInput);
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title: '改名草稿' } }]);
  assert.deepEqual(f.events, []);
  f.app.composingTitle.value = false;
  assert.equal(f.app.canRename.value, true);
});

test('组词中撤权保留输入，恢复权限或切换聊天后可继续改名', async t => {
  const f = fixture(t, call => ({ threadId: 'other', ...call.input }));
  f.app.title.value = '保留的草稿';
  f.app.composingTitle.value = true;
  f.props.capabilities.threadRename = false;
  await vue.nextTick();
  await f.app.apply('rename');
  assert.deepEqual(f.calls, []);
  f.props.capabilities.threadRename = true;
  await vue.nextTick();
  assert.equal(f.app.title.value, '保留的草稿');
  assert.equal(f.app.canRename.value, true);

  f.app.composingTitle.value = true;
  f.props.thread = { id: 'other', title: '另一聊天' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '另一聊天');
  f.app.title.value = '新名称';
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/other/manage?action=rename', input: { title: '新名称' } }]);
});

for (const failed of [false, true]) {
  test(`改名迟到${failed ? '失败' : '成功'}不覆盖另一聊天的超限输入或关闭面板`, async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    f.app.title.value = '第一条新名称';
    const saving = f.app.apply('rename');
    f.props.thread = { id: 'other', title: '另一聊天' };
    await vue.nextTick();
    const draft = '😀'.repeat(201);
    f.app.title.value = draft;
    if (failed) pending.reject(new Error('第一条改名失败'));
    else pending.resolve({ threadId: 'chat', title: '第一条新名称' });
    await saving;
    assert.equal(f.app.title.value, draft);
    assert.equal(f.app.error.value, '');
    assert.equal(f.app.canRename.value, false);
    assert.deepEqual(f.events, failed ? [] : [['changed', { threadId: 'chat', title: '第一条新名称' }]]);
    f.app.title.value = '😀'.repeat(200);
    assert.equal(f.app.canRename.value, true);
  });
}

test('改名等待时不能关闭或重复提交，失败后可关闭并保留输入，重试成功只关闭一次', async t => {
  let pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  f.props.thread = { id: 'listed', title: '原名' };
  await vue.nextTick();
  const title = '聊天标题'.repeat(49);
  const draft = `  ${title}  `;
  const request = { url: '/api/threads/listed/manage?action=rename', input: { title } };
  const closeButton = /<button\b[^>]*aria-label="关闭聊天管理"[^>]*>/;
  f.app.title.value = draft;

  const saving = Promise.all([f.app.apply('rename'), f.app.apply('rename')]);
  assert.equal(f.app.canRename.value, false);
  assert.deepEqual(f.calls, [request]);
  const waiting = await f.render();
  assert.match(waiting, /closedby="none"/);
  assert.match(waiting, /data-dismissible="false"/);
  assert.match(waiting.match(closeButton)?.[0], /\bdisabled\b/);

  pending.reject(new Error('改名失败'));
  await saving;
  const failed = await f.render();
  assert.doesNotMatch(failed, /closedby="none"/);
  assert.match(failed, /data-dismissible="true"/);
  assert.doesNotMatch(failed.match(closeButton)?.[0], /\bdisabled\b/);
  assert.equal(f.app.title.value, draft);
  assert.equal(f.app.error.value, '改名失败');
  assert.equal(f.app.canRename.value, true);
  assert.deepEqual(f.events, []);

  pending = Promise.withResolvers();
  const retrying = Promise.all([f.app.apply('rename'), f.app.apply('rename')]);
  assert.equal(f.app.error.value, '');
  assert.deepEqual(f.calls, [request, request]);
  assert.deepEqual(f.events, []);
  pending.resolve({ threadId: 'listed', title });
  await retrying;
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'listed', title }]]);
});

test('改名收到部分 JSON 后仍锁定到 65 秒，超时解锁并保留输入，提示确认结果且不自动重发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => new Response(new ReadableStream({
    start(body) {
      body.enqueue(new TextEncoder().encode('{"threadId":"chat","title":'));
      signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
    },
  }), { headers: { 'Content-Type': 'application/json' } }));
  const f = fixture(t, ({ url }, options) => api.request(url, options));
  const draft = '  待确认的新名称  ';
  f.app.title.value = draft;
  const saving = f.app.apply('rename');
  await setImmediate();
  const call = fetch.mock.calls[0];
  const [url, options] = call.arguments;
  const response = await call.result;
  assert.equal(url, '/api/threads/chat/manage?action=rename');
  assert.equal(options.method, 'POST');
  assert.deepEqual(JSON.parse(options.body), { title: draft.trim() });
  assert.equal(response.bodyUsed, true);

  t.mock.timers.tick(64_999);
  assert.equal(options.signal.aborted, false);
  assert.equal(f.app.busy.value, 'rename');
  assert.match(await f.render(), /data-dismissible="false"/);

  t.mock.timers.tick(1);
  assert.equal(options.signal.aborted, true);
  await saving;
  assert.equal(f.app.busy.value, undefined);
  const failed = await f.render();
  assert.match(failed, /data-dismissible="true"/);
  assert.match(failed, /role="alert"[^>]*>[^<]*操作可能已提交[^<]*刷新确认/);
  assert.equal(f.app.title.value, draft);
  assert.equal(f.app.canRename.value, true);
  t.mock.timers.tick(65_000);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(f.events, []);
});

test('改名时目录先同步去空白后的标题，失败保留原输入和错误，改成新名称后才能再提交', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, call => call.input.title === '同步名称' ? pending.promise : { threadId: 'chat', ...call.input });
  const url = '/api/threads/chat/manage?action=rename';
  const draft = '  同步名称  ';
  f.app.title.value = draft;
  const saving = f.app.apply('rename');
  f.props.thread = { id: 'chat', title: '同步名称' };
  await vue.nextTick();
  assert.equal(f.app.busy.value, 'rename');
  assert.deepEqual(f.events, []);

  pending.reject(new Error('官方尚未确认改名'));
  await saving;
  assert.equal(f.app.busy.value, undefined);
  assert.equal(f.app.title.value, draft);
  assert.equal(f.app.canRename.value, false);
  await f.app.apply('rename');
  assert.equal(f.app.error.value, '官方尚未确认改名');
  assert.deepEqual(f.calls, [{ url, input: { title: '同步名称' } }]);
  assert.deepEqual(f.events, []);

  f.app.title.value = '  再次改名  ';
  assert.equal(f.app.canRename.value, true);
  await f.app.apply('rename');
  assert.equal(f.app.error.value, '');
  assert.deepEqual(f.calls, [{ url, input: { title: '同步名称' } }, { url, input: { title: '再次改名' } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', title: '再次改名' }]]);
});

for (const failed of [false, true]) {
  test(`通知打断后关闭已下传但未 after-close，迟到改名${failed ? '失败' : '成功'}不关闭新面板`, async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    f.app.title.value = '提交中的新名称';
    const saving = f.app.apply('rename');

    // 模拟 openNotifiedThread 先关闭管理面板并切到通知聊天，NativeSheet 尚未 after-close。
    f.props.open = false;
    f.props.thread = { id: 'other', title: '通知打开的聊天' };
    await vue.nextTick();
    assert.equal(f.app.title.value, '提交中的新名称');

    // 关闭动画期间再次打开原聊天，输入框仍由在途请求锁定，不能伪造重开期间编辑。
    f.props.thread = { id: 'chat', title: '重开时的目录名称' };
    f.props.open = true;
    await vue.nextTick();
    assert.equal(f.app.busy.value, 'rename');
    assert.equal(f.app.title.value, '重开时的目录名称');
    assert.equal(f.app.canRename.value, false);
    await f.app.apply('rename');
    assert.equal(f.calls.length, 1);

    if (failed) pending.reject(new Error('迟到改名失败'));
    else pending.resolve({ threadId: 'chat', title: '提交中的新名称' });
    await saving;

    assert.equal(f.app.error.value, '');
    assert.equal(f.app.busy.value, undefined);
    assert.deepEqual(f.events, failed
      ? []
      : [['changed', { threadId: 'chat', title: '提交中的新名称' }]]);
    f.app.title.value = '解锁后新草稿';
    assert.equal(f.app.canRename.value, true);
  });

  test(`通知切到 B 后，A 改名迟到${failed ? '失败' : '成功'}不解锁 B，B 改名失败可改稿重试`, async t => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    const resultA = { threadId: 'chat', title: 'A 新名称' };
    const retryResult = { threadId: 'other', title: 'B 修订名称' };
    const replies = [first.promise, second.promise, retryResult];
    const f = fixture(t, () => replies.shift());
    f.app.title.value = resultA.title;
    const savingA = f.app.apply('rename');

    // 通知直接关闭 A，离场结束后用户从 B 的正文菜单重新打开管理。
    f.props.open = false;
    f.props.thread = null;
    await vue.nextTick();
    f.app.afterClose();
    f.props.thread = { id: 'other', title: 'B 原名' };
    f.props.open = true;
    await vue.nextTick();
    assert.equal(f.app.title.value, 'B 原名');
    const draft = '  B 新名称  ';
    f.app.title.value = draft;
    const savingB = f.app.apply('rename');
    const urlB = '/api/threads/other/manage?action=rename';
    const requests = [
      { url: '/api/threads/chat/manage?action=rename', input: { title: resultA.title } },
      { url: urlB, input: { title: draft.trim() } },
    ];
    assert.deepEqual(f.calls, requests);

    if (failed) first.reject(new Error('A 改名失败'));
    else first.resolve(resultA);
    await savingA;
    const events = [['after-close']];
    if (!failed) events.push(['changed', resultA]);
    assert.deepEqual(f.events, events);
    assert.equal(f.app.error.value, '');
    assert.equal(f.app.title.value, draft);
    assert.equal(f.app.busy.value, 'rename');
    const waiting = await f.render();
    assert.match(waiting, /<input\b[^>]*\bdisabled\b/);
    assert.deepEqual(buttonStates(waiting, ['保存名称']), { 保存名称: '禁用' });
    await f.app.apply('rename');
    assert.deepEqual(f.calls, requests);

    second.reject(new Error('B 改名失败'));
    await savingB;
    const rejected = await f.render();
    assert.match(rejected, /role="alert"[^>]*>B 改名失败/);
    assert.match(rejected, /<input\b[^>]*value="  B 新名称  "/);
    assert.doesNotMatch(rejected, /<input\b[^>]*\bdisabled\b/);
    assert.deepEqual(buttonStates(rejected, ['保存名称']), { 保存名称: '可用' });
    assert.deepEqual(f.events, events);
    assert.deepEqual(f.calls, requests);

    f.app.title.value = retryResult.title;
    await f.app.apply('rename');
    assert.equal(f.app.error.value, '');
    assert.deepEqual(f.calls, [...requests, { url: urlB, input: { title: retryResult.title } }]);
    assert.deepEqual(f.events, [...events, ['close'], ['changed', retryResult]]);
  });
}

for (const { capability, blocked, hidden, allowed, input } of [
  { capability: 'threadPin', blocked: 'pin', hidden: ['置顶聊天', '取消置顶'], allowed: 'archive', input: { archived: false } },
  { capability: 'threadArchive', blocked: 'archive', hidden: ['归档聊天', '恢复聊天'], allowed: 'read', input: { read: false } },
  { capability: 'threadReadState', blocked: 'read', hidden: ['标为未读并返回列表'], allowed: 'pin', input: { pinned: false } },
]) {
  test(`单独撤回 ${capability} 后隐藏对应入口并拦截旧回调，仍可执行 ${allowed}`, async t => {
    const result = { threadId: 'listed', ...input };
    const f = fixture(t, () => result);
    f.props.thread = { id: 'listed', title: '列表聊天' };
    await vue.nextTick();
    const labels = ['置顶聊天', '取消置顶', '归档聊天', '恢复聊天', '标为未读并返回列表'];
    const normal = { 置顶聊天: '可用', 归档聊天: '可用', 标为未读并返回列表: '可用' };
    const archived = { 取消置顶: '可用', 恢复聊天: '可用', 标为未读并返回列表: '可用' };
    assert.deepEqual(buttonStates(await f.render(), labels), normal);
    const previousClick = f.app.apply.bind(null, blocked);

    f.props.capabilities = { ...f.props.capabilities, [capability]: false };
    await vue.nextTick();
    for (const label of hidden) {
      delete normal[label];
      delete archived[label];
    }
    assert.deepEqual(buttonStates(await f.render(), labels), normal);
    await previousClick();
    f.props.thread = { ...f.props.thread, pinnedIndex: 0, archived: true };
    await vue.nextTick();
    assert.deepEqual(buttonStates(await f.render(), labels), archived);
    await previousClick();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.events, []);

    await f.app.apply(allowed);
    assert.deepEqual(f.calls, [{ url: `/api/threads/listed/manage?action=${allowed}`, input }]);
    assert.deepEqual(f.events, [['close'], ['changed', result]]);
  });
}

test('置顶序号从零开始也能取消，按钮与提交方向一致', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  for (const pinnedIndex of [0, 1, null, undefined]) {
    f.props.thread.pinnedIndex = pinnedIndex;
    const pinned = pinnedIndex === 0 || pinnedIndex === 1;
    assert.match(await f.render(), pinned ? /取消置顶/ : /置顶聊天/);
    await f.app.apply('pin');
    assert.deepEqual(f.calls.at(-1), { url: '/api/threads/chat/manage?action=pin', input: { pinned: !pinned } });
  }
});

for (const { initial, pushed, firstPin, nextPin } of [
  { initial: null, pushed: 0, firstPin: true, nextPin: false },
  { initial: 0, pushed: null, firstPin: false, nextPin: true },
  { initial: 1, pushed: 0, firstPin: false, nextPin: false },
]) {
  test(`置顶序号从${initial ?? '未置顶'}变为${pushed ?? '未置顶'}后请求失败，保留草稿并按最新行操作，回执不影响 B`, async t => {
    let pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    f.props.thread.pinnedIndex = initial;
    f.app.title.value = 'A 未保存的名称';
    const url = '/api/threads/chat/manage?action=pin';
    const first = f.app.apply('pin');
    f.props.thread = { id: 'chat', title: 'A 目录新名', pinnedIndex: pushed };
    await vue.nextTick();
    assert.equal(f.app.busy.value, 'pin');
    assert.equal(f.app.target.value.pinnedIndex, pushed);
    const duplicate = f.app.apply('pin');
    const firstRequest = { url, input: { pinned: firstPin } };
    assert.deepEqual(f.calls, [firstRequest]);

    pending.reject(new Error('置顶状态未确认'));
    await Promise.all([first, duplicate]);
    assert.equal(f.app.busy.value, undefined);
    assert.equal(f.app.target.value.pinnedIndex, pushed);
    assert.equal(f.app.title.value, 'A 未保存的名称');
    const failed = await f.render();
    assert.match(failed, /A 目录新名/);
    assert.match(failed, nextPin ? /置顶聊天/ : /取消置顶/);
    assert.match(failed, /置顶状态未确认/);
    assert.deepEqual(f.calls, [firstRequest]);
    assert.deepEqual(f.events, []);

    pending = Promise.withResolvers();
    const next = f.app.apply('pin');
    assert.equal(f.app.error.value, '');
    assert.equal(f.app.title.value, 'A 未保存的名称');
    assert.deepEqual(f.calls, [firstRequest, { url, input: { pinned: nextPin } }]);
    f.props.thread = { id: 'other', title: 'B 聊天', pinnedIndex: 2 };
    await vue.nextTick();
    assert.equal(f.app.busy.value, undefined);
    assert.equal(f.app.title.value, 'B 聊天');
    f.app.title.value = 'B 未保存的名称';
    const result = { threadId: 'chat', pinned: nextPin };
    pending.resolve(result);
    await next;
    assert.deepEqual(f.events, [['changed', result]]);
    assert.equal(f.calls.length, 2);
    assert.equal(f.app.target.value.id, 'other');
    assert.equal(f.app.target.value.pinnedIndex, 2);
    assert.equal(f.app.title.value, 'B 未保存的名称');
    assert.equal(f.app.busy.value, undefined);
    assert.equal(f.app.error.value, '');
    assert.match(await f.render(), /取消置顶/);
  });
}

test('编辑时跟随同一聊天的置顶和归档变化，恢复推送先于回执也保留草稿和提交状态', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  f.props.thread = { id: 'listed', title: '列表名称', archived: false };
  f.props.pending = '有待处理请求';
  await vue.nextTick();
  f.app.title.value = '正在编辑';
  assert.match(await f.render(), /有待处理请求/);

  f.props.thread = { id: 'listed', title: '桌面改名', pinnedIndex: 0, archived: true };
  await vue.nextTick();
  const updated = await f.render();
  assert.match(updated, /桌面改名/);
  assert.match(updated, /取消置顶/);
  assert.match(updated, /恢复聊天/);
  assert.doesNotMatch(updated, /有待处理请求|归档聊天/);
  assert.equal(f.app.title.value, '正在编辑');
  f.props.pending = '投递待确认';
  await vue.nextTick();
  assert.doesNotMatch(await f.render(), /归档或删除前请核对/);
  const restoring = f.app.apply('archive');
  f.props.thread = { id: 'listed', title: '桌面改名', archived: false };
  await vue.nextTick();
  const restored = await f.render();
  assert.match(restored, /归档聊天/);
  assert.match(restored, /归档或删除前请核对，投递待确认。/);
  assert.doesNotMatch(restored, /有待处理请求/);
  assert.equal(f.app.title.value, '正在编辑');
  assert.equal(f.app.busy.value, 'archive');
  assert.deepEqual(f.events, []);
  pending.resolve({ threadId: 'listed', archived: false });
  await restoring;
  assert.deepEqual(f.calls, [{ url: '/api/threads/listed/manage?action=archive', input: { archived: false } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'listed', archived: false }]]);
});

test('归档推送先到而请求失败时保留草稿，手动恢复按最新归档状态提交', async t => {
  const pending = Promise.withResolvers();
  const restored = { threadId: 'chat', archived: false };
  const f = fixture(t, call => call.input.archived ? pending.promise : restored);
  const url = '/api/threads/chat/manage?action=archive';
  const request = { url, input: { archived: true } };
  f.props.pending = '有待处理请求';
  f.app.title.value = '未保存的名称';
  await vue.nextTick();
  assert.match(await f.render(), /有待处理请求/);

  const archiving = f.app.apply('archive');
  f.props.thread = { ...f.props.thread, archived: true };
  await vue.nextTick();
  const waiting = await f.render();
  assert.match(waiting, /恢复聊天/);
  assert.match(waiting, /closedby="none"/);
  assert.doesNotMatch(waiting, /归档聊天|有待处理请求/);
  const duplicate = f.app.apply('archive');
  assert.deepEqual(f.calls, [request]);

  pending.reject(new Error('归档结果未确认'));
  await Promise.all([archiving, duplicate]);
  const failed = await f.render();
  assert.match(failed, /role="alert"[^>]*>归档结果未确认/);
  assert.match(failed, /恢复聊天/);
  assert.doesNotMatch(failed, /closedby="none"|归档聊天|有待处理请求/);
  assert.equal(f.app.title.value, '未保存的名称');
  assert.deepEqual(f.calls, [request]);
  assert.deepEqual(f.events, []);

  await f.app.apply('archive');
  assert.deepEqual(f.calls, [request, { url, input: { archived: false } }]);
  assert.deepEqual(f.events, [['close'], ['changed', restored]]);
});

test('通知打断归档后从正文重开同一聊天，迟到成功后能编辑新草稿并只恢复一次', async t => {
  const archive = Promise.withResolvers();
  const restore = Promise.withResolvers();
  const f = fixture(t, call => call.input.archived ? archive.promise : restore.promise);
  const url = '/api/threads/chat/manage?action=archive';
  const request = { url, input: { archived: true } };
  const labels = ['归档聊天', '恢复聊天'];
  const archiving = f.app.apply('archive');

  // 通知关闭面板时父级不再传目标，离场完成后从原聊天正文重新打开。
  f.props.open = false;
  f.props.thread = null;
  await vue.nextTick();
  f.app.afterClose();
  f.props.thread = { id: 'chat', title: '正文最新名称' };
  f.props.open = true;
  await vue.nextTick();
  const waiting = await f.render();
  assert.match(waiting, /<input\b[^>]*\bdisabled\b/);
  assert.deepEqual(buttonStates(waiting, labels), { 归档聊天: '禁用' });
  assert.deepEqual(f.calls, [request]);

  const archiveResult = { threadId: 'chat', archived: true };
  archive.resolve(archiveResult);
  await archiving;
  const events = [['after-close'], ['changed', archiveResult]];
  assert.deepEqual(f.events, events);
  // managedThread 返回列表，保留重开时的正文目标并回传归档状态。
  f.props.thread = { ...f.props.thread, archived: archiveResult.archived };
  await vue.nextTick();
  const ready = await f.render();
  assert.match(ready, /<input\b[^>]*value="正文最新名称"/);
  assert.doesNotMatch(ready, /<input\b[^>]*\b(disabled|readonly)\b|closedby="none"/);
  assert.deepEqual(buttonStates(ready, labels), { 恢复聊天: '可用' });
  f.app.title.value = '解锁后新草稿';
  await vue.nextTick();
  assert.equal(f.app.title.value, '解锁后新草稿');
  assert.equal(f.app.canRename.value, true);
  assert.deepEqual(f.calls, [request]);

  const restoring = f.app.apply('archive');
  const duplicate = f.app.apply('archive');
  const pending = await f.render();
  assert.match(pending, /<input\b[^>]*value="解锁后新草稿"/);
  assert.deepEqual(buttonStates(pending, labels), { 恢复聊天: '禁用' });
  assert.deepEqual(f.events, events);
  const requests = [request, { url, input: { archived: false } }];
  assert.deepEqual(f.calls, requests);

  const restored = { threadId: 'chat', archived: false };
  restore.resolve(restored);
  await Promise.all([restoring, duplicate]);
  assert.deepEqual(f.calls, requests);
  assert.deepEqual(f.events, [...events, ['close'], ['changed', restored]]);
});

for (const action of ['delete', 'archive']) {
  for (const failed of [false, true]) {
    test(`A 聊天${action === 'delete' ? '删除' : '归档'}在途切到 B 后，迟到${failed ? '失败' : '成功'}不改变 B 的删除确认`, async t => {
      const pending = Promise.withResolvers();
      const f = fixture(t, () => pending.promise);
      const document = { body: {}, activeElement: null };
      let focusCalls = 0;
      const cancel = { ownerDocument: document, focus: () => { focusCalls++; document.activeElement = cancel; } };
      f.app.cancelButton.value = cancel;
      if (action === 'delete') await f.app.setDeleteConfirmation(true);
      const applying = f.app.apply(action);

      f.props.thread = { id: 'other', title: 'B 聊天', archived: false };
      await vue.nextTick();
      await f.app.setDeleteConfirmation(true);
      assert.equal(f.app.confirmingDelete.value, true);
      assert.equal(f.app.busy.value, undefined);
      assert.equal(f.app.title.value, 'B 聊天');
      assert.match(await f.render(), /永久删除“B 聊天”/);
      const focusBeforeLateResult = focusCalls;

      const result = action === 'delete' ? { threadId: 'chat', deleted: true } : { threadId: 'chat', archived: true };
      if (failed) pending.reject(new Error('A 操作失败'));
      else pending.resolve(result);
      await applying;

      assert.equal(f.app.confirmingDelete.value, true);
      assert.equal(f.app.busy.value, undefined);
      assert.equal(focusCalls, focusBeforeLateResult);
      assert.equal(document.activeElement, cancel);
      assert.equal(f.app.title.value, 'B 聊天');
      assert.deepEqual(f.calls, [{
        url: `/api/threads/chat/manage?action=${action}`,
        input: action === 'delete' ? { confirm: 'delete-thread' } : { archived: true },
      }]);
      assert.deepEqual(f.events, failed ? [] : [['changed', result]]);
      assert.match(await f.render(), /永久删除“B 聊天”/);
    });
  }
}

test('同一聊天补齐和更新标题时，删除确认跟随真实标题，保留改名草稿且只在确认后提交', async t => {
  const f = fixture(t, () => ({ threadId: 'other', deleted: true }));
  f.props.thread = { id: 'other', title: '' };
  await vue.nextTick();
  f.app.title.value = '未保存的名称';
  let focusCalls = 0;
  f.app.cancelButton.value = { focus: () => { focusCalls++; } };
  await f.app.setDeleteConfirmation(true);
  assert.match(await f.render(), /永久删除“未命名聊天”/);

  f.props.thread = { id: 'other', title: 'B 聊天' };
  await vue.nextTick();
  assert.match(await f.render(), /永久删除“B 聊天”/);
  f.props.thread = { id: 'other', title: 'B 更新后的名称' };
  f.props.pending = '待审批';
  await vue.nextTick();
  const refreshed = await f.render();
  assert.match(refreshed, /永久删除“B 更新后的名称”/);
  assert.match(refreshed, /待审批/);
  assert.equal(f.app.title.value, '未保存的名称');
  assert.equal(focusCalls, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);

  await f.app.apply('delete');
  assert.deepEqual(f.calls, [{ url: '/api/threads/other/manage?action=delete', input: { confirm: 'delete-thread' } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'other', deleted: true }]]);
});

test('待处理提醒更新或清空时保留本聊天的删除确认，切到同名聊天须重新确认', async t => {
  const result = { threadId: 'other', deleted: true };
  const f = fixture(t, () => result);
  f.props.pending = '任务执行中';
  await f.app.setDeleteConfirmation(true);
  assert.match(await f.render(), /任务执行中/);

  f.props.pending = '投递待确认';
  await vue.nextTick();
  const updated = await f.render();
  assert.match(updated, /投递待确认/);
  assert.doesNotMatch(updated, /任务执行中/);
  assert.match(updated, /永久删除“原名”/);
  f.props.pending = '';
  await vue.nextTick();
  const cleared = await f.render();
  assert.doesNotMatch(cleared, /归档或删除前请核对/);
  assert.match(cleared, /永久删除“原名”/);

  f.props.thread = { id: 'other', title: '原名' };
  await vue.nextTick();
  assert.deepEqual(deleteButtonStates(await f.render()), { 删除聊天: '可用' });
  await f.app.apply('delete');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);
  await f.app.setDeleteConfirmation(true);
  await f.app.apply('delete');
  assert.deepEqual(f.calls, [{ url: '/api/threads/other/manage?action=delete', input: { confirm: 'delete-thread' } }]);
  assert.deepEqual(f.events, [['close'], ['changed', result]]);
});

test('删除先聚焦取消，取消后返回入口，撤权再恢复也须重新确认', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  const focus = [];
  const focusOptions = [];
  f.app.cancelButton.value = { focus: options => { focus.push('取消'); focusOptions.push(options); } };
  f.app.deleteButton.value = { focus: options => { focus.push('删除聊天'); focusOptions.push(options); } };
  await f.app.setDeleteConfirmation(true);
  assert.match(await f.render(), /永久删除“原名”.*无法恢复/);
  await f.app.setDeleteConfirmation(false);
  assert.deepEqual(focus, ['取消', '删除聊天']);
  assert.deepEqual(focusOptions, [undefined, { preventScroll: true }]);
  await f.app.apply('delete');
  await f.app.setDeleteConfirmation(true);
  f.props.capabilities.threadDelete = false;
  await vue.nextTick();
  const revoked = await f.render();
  assert.deepEqual(deleteButtonStates(revoked), {});
  assert.doesNotMatch(revoked, /确认删除|永久删除/);
  assert.match(revoked, /role="status"[^>]*>当前连接不支持删除聊天/);
  f.props.capabilities.threadDelete = true;
  await vue.nextTick();
  const restored = await f.render();
  assert.deepEqual(deleteButtonStates(restored), { 删除聊天: '可用' });
  assert.doesNotMatch(restored, /当前连接不支持删除聊天/);
  await f.app.apply('delete');
  assert.deepEqual(f.calls, []);
  await f.app.setDeleteConfirmation(true);
  const deleting = f.app.apply('delete');
  const waiting = await f.render();
  assert.match(waiting, /closedby="none"/);
  assert.match(waiting, /等待官方删除结果/);
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } }]);
  assert.deepEqual(f.events, []);
  pending.resolve({ threadId: 'chat', deleted: true });
  await deleting;
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', deleted: true }]]);
});

function buttonStates(html, labels) {
  const states = {};
  for (const [, attributes, content] of html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)) {
    const label = content.replace(/<[^>]*>/g, '').trim();
    if (labels.includes(label)) states[label] = /\bdisabled\b/.test(attributes) ? '禁用' : '可用';
  }
  return states;
}

function deleteButtonStates(html) {
  return buttonStates(html, ['删除聊天', '取消', '确认删除']);
}

test('电脑代排消息阻止删除后，队列提醒消失不自动重发，用户再次确认才重试', async t => {
  const result = { threadId: 'chat', deleted: true };
  const request = { url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } };
  let queued = true;
  const f = fixture(t, () => {
    if (queued) throw new Error('请等电脑代排的消息发完或先取消，再归档或删除聊天。');
    return result;
  });
  f.props.pending = '队列中还有消息';
  await f.app.setDeleteConfirmation(true);
  await f.app.apply('delete');
  const failed = await f.render();
  assert.match(failed, /role="status"[^>]*>归档或删除前请核对，队列中还有消息/);
  assert.match(failed, /role="alert"[^>]*>请等电脑代排的消息发完或先取消/);

  queued = false;
  f.props.pending = '';
  await vue.nextTick();
  const cleared = await f.render();
  assert.doesNotMatch(cleared, /队列中还有消息/);
  assert.deepEqual(deleteButtonStates(cleared), { 取消: '可用', 确认删除: '可用' });
  assert.deepEqual(f.calls, [request]);
  assert.deepEqual(f.events, []);

  await f.app.apply('delete');
  assert.deepEqual(f.calls, [request, request]);
  assert.deepEqual(f.events, [['close'], ['changed', result]]);
});

for (const { name, revoked, cancel } of [
  { name: '断连保留确认', revoked: false, cancel: false },
  { name: '断连且失败后主动取消', revoked: false, cancel: true },
  { name: '撤权清除确认', revoked: true, cancel: false },
]) {
  test(`删除等待时${name}，恢复后不自动重发或丢失草稿`, async t => {
    let pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    const request = { url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } };
    f.app.title.value = '尚未保存的名称';
    await f.app.setDeleteConfirmation(true);
    const deleting = f.app.apply('delete');
    if (revoked) f.props.capabilities.threadDelete = false;
    else f.props.connected = false;
    await vue.nextTick();
    const waiting = await f.render();
    assert.match(waiting, /等待官方删除结果/);
    assert.match(waiting, /closedby="none"/);
    assert.deepEqual(deleteButtonStates(waiting), revoked ? {} : { 取消: '禁用', 确认删除: '禁用' });
    assert.deepEqual(f.calls, [request]);

    pending.reject(new Error('官方删除失败'));
    await deleting;
    const failed = await f.render();
    assert.match(failed, /role="alert"[^>]*>官方删除失败/);
    assert.doesNotMatch(failed, /等待官方删除结果|closedby="none"/);
    assert.deepEqual(deleteButtonStates(failed), revoked ? {} : { 取消: '可用', 确认删除: '禁用' });
    assert.equal(f.app.title.value, '尚未保存的名称');
    await f.app.apply('delete');
    assert.deepEqual(f.calls, [request]);

    if (cancel) {
      await f.app.setDeleteConfirmation(false);
      assert.deepEqual(deleteButtonStates(await f.render()), { 删除聊天: '禁用' });
    }
    if (revoked) f.props.capabilities.threadDelete = true;
    else f.props.connected = true;
    await vue.nextTick();
    if (revoked || cancel) {
      assert.deepEqual(deleteButtonStates(await f.render()), { 删除聊天: '可用' });
      await f.app.apply('delete');
      assert.deepEqual(f.calls, [request]);
      await f.app.setDeleteConfirmation(true);
    }
    const restored = await f.render();
    assert.deepEqual(deleteButtonStates(restored), { 取消: '可用', 确认删除: '可用' });
    assert.match(restored, /永久删除“原名”/);
    assert.deepEqual(f.calls, [request]);
    assert.equal(f.app.title.value, '尚未保存的名称');
    assert.deepEqual(f.events, []);

    pending = Promise.withResolvers();
    const retry = f.app.apply('delete');
    assert.deepEqual(f.calls, [request, request]);
    assert.equal(f.app.error.value, '');
    pending.resolve({ threadId: 'chat', deleted: true });
    await retry;
    assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', deleted: true }]]);
  });
}

async function reopenDuringDelete(t, respond) {
  const f = fixture(t, respond);
  const request = { url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } };
  await f.app.setDeleteConfirmation(true);
  const deleting = f.app.apply('delete');
  f.props.open = false;
  f.props.thread = { id: 'other', title: '通知打开的聊天' };
  await vue.nextTick();
  f.app.afterClose();

  f.props.thread = { id: 'chat', title: '重开时的名称' };
  f.props.open = true;
  await vue.nextTick();
  const waiting = await f.render();
  assert.match(waiting, /等待官方删除结果/);
  assert.deepEqual(deleteButtonStates(waiting), { 删除聊天: '禁用' });
  assert.deepEqual(f.calls, [request]);
  return { f, request, deleting };
}

test('通知打断删除后重开同一聊天，旧请求成功只上报删除结果，由父级核对目标再关闭', async t => {
  const pending = Promise.withResolvers();
  const { f, request, deleting } = await reopenDuringDelete(t, () => pending.promise);
  const archiving = f.app.apply('archive');
  assert.deepEqual(f.calls, [request]);
  assert.deepEqual(f.events, [['after-close']]);

  const result = { threadId: 'chat', deleted: true };
  pending.resolve(result);
  await Promise.all([deleting, archiving]);
  assert.deepEqual(f.calls, [request]);
  assert.deepEqual(f.events, [['after-close'], ['changed', result]]);
  assert.equal(f.app.busy.value, undefined);
});

test('通知打断删除，关闭完成后重开同一聊天，旧请求失败后必须重新确认', async t => {
  let pending = Promise.withResolvers();
  const { f, request, deleting } = await reopenDuringDelete(t, () => pending.promise);
  pending.reject(new Error('旧删除失败'));
  await deleting;
  const reopened = await f.render();
  assert.doesNotMatch(reopened, /等待官方删除结果|旧删除失败|closedby="none"/);
  assert.deepEqual(deleteButtonStates(reopened), { 删除聊天: '可用' });
  await f.app.apply('delete');
  assert.deepEqual(f.events, [['after-close']]);
  assert.deepEqual(f.calls, [request]);

  await f.app.setDeleteConfirmation(true);
  assert.match(await f.render(), /永久删除“重开时的名称”/);
  assert.deepEqual(f.calls, [request]);
  pending = Promise.withResolvers();
  const retry = f.app.apply('delete');
  assert.deepEqual(f.calls, [request, request]);
  pending.resolve({ threadId: 'chat', deleted: true });
  await retry;
  assert.deepEqual(f.events, [['after-close'], ['close'], ['changed', { threadId: 'chat', deleted: true }]]);
});

function feedbackElement(ownerDocument, dialog) {
  return vue.markRaw({ ownerDocument, closest: () => dialog, focus() { ownerDocument.activeElement = this; } });
}

for (const failed of [false, true]) {
  test(`管理组件卸载后旧删除${failed ? '失败' : '成功'}，不抢焦点或影响同一聊天的新实例`, async t => {
    const pending = Promise.withResolvers();
    const pinned = { threadId: 'chat', pinned: true };
    const { component, calls } = loadManagement(vue, call => call.url.endsWith('action=delete') ? pending.promise : pinned);
    const events = [], host = {};
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null });
    // 认证失效会移除整个组件。由 Vue 管理卸载和父级事件，不能用普通离场的 afterClose 代替。
    let current;
    const panel = { ...component, setup(props, context) {
      current = component.setup(props, context);
      return () => null;
    } };
    const mount = () => renderer.render(vue.h(panel, {
      open: true, connected: true, thread: { id: 'chat', title: '原名' }, capabilities: { threadDelete: true, threadPin: true },
      onClose: () => events.push('close'), onChanged: result => events.push(result),
    }), host);
    t.after(() => renderer.render(null, host));
    mount();
    const previous = current;
    await previous.setDeleteConfirmation(true);
    const deleting = previous.apply('delete');
    assert.equal(previous.busy.value, 'delete');
    const body = {}, document = { body, activeElement: body };
    previous.feedback.value = feedbackElement(document, {});
    renderer.render(null, host);
    await vue.nextTick();
    mount();
    assert.notEqual(current, previous);
    assert.equal(current.confirmingDelete.value, false);
    assert.equal(current.busy.value, undefined);

    if (failed) pending.reject(new Error('旧删除失败'));
    else pending.resolve({ threadId: 'chat', deleted: true });
    await deleting;
    await vue.nextTick();
    assert.equal(previous.error.value, '');
    assert.equal(current.error.value, '');
    assert.equal(document.activeElement, body);
    assert.deepEqual(events, []);
    assert.deepEqual(calls, [{ url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } }]);

    await current.apply('pin');
    assert.deepEqual(events, ['close', pinned]);
  });
}

test('焦点空闲时聚焦新错误，同一提示只改文字时不重新聚焦', async t => {
  const f = fixture(t, () => { throw new Error('置顶失败'); });
  const body = {};
  const document = { body, activeElement: body };
  await f.app.apply('pin');
  const message = feedbackElement(document, {});
  f.app.feedback.value = message;
  await vue.nextTick();
  assert.equal(document.activeElement, message);

  document.activeElement = body;
  f.app.error.value = '置顶未确认';
  await vue.nextTick();
  assert.match(await f.render(), /role="alert"[^>]*>置顶未确认/);
  assert.equal(document.activeElement, body);
});

for (const moved of [false, true]) {
  test(`名称超限且删除从等待转为失败时，${moved ? '保留另一面板已接管的焦点' : '焦点跟随等待提示移到错误提示'}`, async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    const dialog = {};
    const document = { body: {}, activeElement: dialog };
    f.app.title.value = '甲'.repeat(201);
    assert.deepEqual(buttonStates(await f.render(), ['保存名称', '删除聊天']), { 保存名称: '禁用', 删除聊天: '可用' });
    await f.app.setDeleteConfirmation(true);
    assert.deepEqual(deleteButtonStates(await f.render()), { 取消: '可用', 确认删除: '可用' });
    const deleting = f.app.apply('delete');
    const waiting = feedbackElement(document, dialog);
    f.app.feedback.value = waiting;
    await vue.nextTick();
    assert.equal(document.activeElement, waiting);
    const waitingHtml = await f.render();
    assert.match(waitingHtml, /<input\b[^>]*\bdisabled\b/);
    assert.match(waitingHtml, /<p[^>]*tabindex="-1"[^>]*role="status"[^>]*>等待官方删除结果/);

    pending.reject(new Error('删除失败'));
    await deleting;
    const failure = feedbackElement(document, dialog);
    f.app.feedback.value = failure;
    const outside = {};
    if (moved) document.activeElement = outside;
    await vue.nextTick();
    assert.equal(document.activeElement, moved ? outside : failure);
    const failedHtml = await f.render();
    assert.doesNotMatch(failedHtml, /<input\b[^>]*\bdisabled\b/);
    assert.match(failedHtml, /<p[^>]*tabindex="-1"[^>]*role="alert"[^>]*>删除失败/);
    assert.doesNotMatch(failedHtml, /等待官方删除结果/);
    for (const html of [waitingHtml, failedHtml]) {
      assert.match(html, /<input[^>]*aria-invalid="true"[^>]*aria-describedby="management-limit"/);
      assert.match(html, /<p[^>]*id="management-limit"[^>]*role="status"[^>]*>聊天名称最多 200 个字符/);
      assert.match(html, /<div[^>]*role="group"[^>]*aria-describedby="management-warning"/);
      assert.match(html, /<p[^>]*id="management-warning"[^>]*>永久删除“原名”/);
    }
    assert.deepEqual(f.events, []);
    if (moved) return;

    const nameInput = {};
    document.activeElement = nameInput;
    f.app.title.value = '改短后的草稿';
    await vue.nextTick();
    const corrected = await f.render();
    assert.doesNotMatch(corrected, /management-limit/);
    assert.doesNotMatch(corrected.match(/<input\b[^>]*>/)?.[0], /aria-invalid="true"|aria-describedby=/);
    assert.match(corrected, /<div[^>]*role="group"[^>]*aria-describedby="management-warning"/);
    assert.match(corrected, /role="alert"[^>]*>删除失败/);
    assert.equal(document.activeElement, nameInput);
    assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } }]);
  });
}

test('删除失败后改短草稿并保存，仍展开的确认不能再次删除，只回报改名结果', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, ({ url }) => {
    if (url.endsWith('action=delete')) throw new Error('删除失败');
    return pending.promise;
  });
  f.app.title.value = '甲'.repeat(201);
  await f.app.setDeleteConfirmation(true);
  await f.app.apply('delete');
  assert.equal(f.app.error.value, '删除失败');

  f.app.title.value = '改短后的草稿';
  const labels = ['保存名称', '取消', '确认删除'];
  assert.deepEqual(buttonStates(await f.render(), labels), { 保存名称: '可用', 取消: '可用', 确认删除: '可用' });
  const saving = f.app.apply('rename');
  const waiting = await f.render();
  assert.deepEqual(buttonStates(waiting, labels), { 保存名称: '禁用', 取消: '禁用', 确认删除: '禁用' });
  assert.doesNotMatch(waiting, /删除失败|等待官方删除结果/);
  await f.app.apply('delete');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.events, []);

  const result = { threadId: 'chat', title: '改短后的草稿' };
  pending.resolve(result);
  await saving;
  assert.deepEqual(f.calls, [
    { url: '/api/threads/chat/manage?action=delete', input: { confirm: 'delete-thread' } },
    { url: '/api/threads/chat/manage?action=rename', input: { title: result.title } },
  ]);
  assert.deepEqual(f.events, [['close'], ['changed', result]]);
});

test('关闭时跳过待聚焦的错误，重开另一聊天后保留已聚焦的首个控件', async t => {
  const f = fixture(t, call => { throw new Error(call.url.includes('/chat/') ? 'A 置顶失败' : 'B 置顶失败'); });
  const dialog = {};
  const body = {};
  const document = { body, activeElement: body };
  await f.app.apply('pin');
  assert.equal(f.app.error.value, 'A 置顶失败');
  f.app.feedback.value = feedbackElement(document, dialog);
  f.props.open = false;
  await vue.nextTick();
  assert.equal(document.activeElement, document.body);

  f.props.thread = { id: 'other', title: '另一聊天' };
  f.props.open = true;
  f.app.feedback.value = undefined;
  await vue.nextTick();
  assert.equal(f.app.error.value, '');
  await f.app.apply('pin');
  const firstControl = {};
  f.app.feedback.value = feedbackElement(document, dialog);
  document.activeElement = firstControl;
  await vue.nextTick();
  assert.equal(document.activeElement, firstControl);
  assert.equal(f.app.error.value, 'B 置顶失败');
  assert.deepEqual(f.events, []);
});

test('取消删除确认后只在入口可用且焦点未被接管时回焦', async t => {
  const f = fixture(t, () => ({ threadId: 'chat', deleted: true }));
  const document = { body: {}, activeElement: null };
  const focusCalls = [];
  const cancel = { ownerDocument: document, focus: () => { document.activeElement = cancel; focusCalls.push('取消'); } };
  const remove = { ownerDocument: document, disabled: false, focus: () => { document.activeElement = remove; focusCalls.push('删除聊天'); } };
  f.app.cancelButton.value = cancel;
  f.app.deleteButton.value = remove;

  await f.app.setDeleteConfirmation(true);
  assert.equal(document.activeElement, cancel);
  f.props.connected = false;
  await f.app.setDeleteConfirmation(false);
  assert.deepEqual(focusCalls, ['取消']);

  f.props.connected = true;
  remove.disabled = true;
  await f.app.setDeleteConfirmation(true);
  document.activeElement = cancel;
  await f.app.setDeleteConfirmation(false);
  assert.deepEqual(focusCalls, ['取消', '取消']);

  remove.disabled = false;
  const outside = {};
  await f.app.setDeleteConfirmation(true);
  const interrupted = f.app.setDeleteConfirmation(false);
  document.activeElement = outside;
  await interrupted;
  assert.deepEqual(focusCalls, ['取消', '取消', '取消']);
  assert.equal(document.activeElement, outside);

  focusCalls.length = 0;
  await f.app.setDeleteConfirmation(true);
  const returning = f.app.setDeleteConfirmation(false);
  document.activeElement = document.body;
  await returning;
  assert.equal(document.activeElement, remove);
  assert.deepEqual(focusCalls, ['取消', '删除聊天']);
  assert.deepEqual(f.calls, []);
});

test('撤回删除权限立即清除确认，不提交也不改变现有焦点', async t => {
  const f = fixture(t, () => ({ threadId: 'chat', deleted: true }));
  const document = { body: {}, activeElement: null };
  const outside = {};
  let focusCalls = 0;
  const cancel = { ownerDocument: document, focus: () => { focusCalls++; document.activeElement = cancel; } };
  f.app.cancelButton.value = cancel;
  await f.app.setDeleteConfirmation(true);
  assert.equal(focusCalls, 1);
  document.activeElement = outside;
  const beforeRevoke = focusCalls;
  f.props.capabilities.threadDelete = false;
  await vue.nextTick();
  assert.equal(f.app.confirmingDelete.value, false);
  assert.equal(focusCalls, beforeRevoke);
  assert.equal(document.activeElement, outside);
  await f.app.apply('delete');
  assert.deepEqual(f.calls, []);
});

test('标未读先收到目录更新再失败，保留未读状态，只有手动重试成功才关闭', async t => {
  let pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  const reading = f.app.apply('read');
  f.props.thread = { ...f.props.thread, isUnread: true };
  await vue.nextTick();
  assert.equal(f.app.busy.value, 'read');
  assert.deepEqual(f.events, []);
  const duplicate = f.app.apply('read');
  const request = { url: '/api/threads/chat/manage?action=read', input: { read: false } };
  assert.deepEqual(f.calls, [request]);

  pending.reject(new Error('未读状态尚未确认'));
  await Promise.all([reading, duplicate]);
  assert.equal(f.app.target.value.isUnread, true);
  assert.equal(f.app.busy.value, undefined);
  assert.equal(f.app.error.value, '未读状态尚未确认');
  assert.deepEqual(f.calls, [request]);
  assert.deepEqual(f.events, []);

  pending = Promise.withResolvers();
  const retry = f.app.apply('read');
  assert.deepEqual(f.calls, [request, request]);
  pending.resolve({ threadId: 'chat', read: false });
  await retry;
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', read: false }]]);
});

test('标未读在途撤回权限时隐藏入口仍锁定面板，迟到失败解锁且恢复后只允许主动重试', async t => {
  let pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  f.app.title.value = '未保存的名称';
  const marking = f.app.apply('read');
  const request = { url: '/api/threads/chat/manage?action=read', input: { read: false } };
  assert.deepEqual(f.calls, [request]);
  assert.equal(f.app.busy.value, 'read');

  f.props.capabilities = { ...f.props.capabilities, threadReadState: false };
  await vue.nextTick();
  const revoked = await f.render();
  assert.doesNotMatch(revoked, /标为未读并返回列表/);
  assert.match(revoked, /closedby="none"/);
  assert.match(revoked.match(/aria-label="关闭聊天管理"[^>]*>/)?.[0] ?? '', /\bdisabled\b/);
  assert.deepEqual(buttonStates(revoked, ['置顶聊天', '归档聊天']), { 置顶聊天: '禁用', 归档聊天: '禁用' });
  await f.app.apply('read');
  assert.deepEqual(f.calls, [request]);

  f.props.capabilities = { ...f.props.capabilities, threadReadState: true };
  await vue.nextTick();
  const restored = await f.render();
  assert.match(restored, /标为未读并返回列表/);
  assert.deepEqual(buttonStates(restored, ['标为未读并返回列表']), { 标为未读并返回列表: '禁用' });
  assert.deepEqual(f.calls, [request]);
  assert.equal(f.app.title.value, '未保存的名称');

  pending.reject(new Error('未读标记失败'));
  await marking;
  assert.equal(f.app.busy.value, undefined);
  assert.equal(f.app.title.value, '未保存的名称');
  assert.equal(f.app.canRename.value, true);
  assert.equal(f.app.error.value, '未读标记失败');
  const failed = await f.render();
  assert.match(failed, /role="alert"[^>]*>未读标记失败/);
  assert.doesNotMatch(failed, /closedby="none"/);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.calls, [request]);

  pending = Promise.withResolvers();
  const retrying = f.app.apply('read');
  const duplicate = f.app.apply('read');
  assert.deepEqual(f.calls, [request, request]);
  assert.deepEqual(f.events, []);
  pending.resolve({ threadId: 'chat', read: false });
  await Promise.all([retrying, duplicate]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', read: false }]]);
});

test('标未读失败时权限仍撤回，解除锁后允许其他操作，恢复入口不自动重发', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, call => call.url.endsWith('action=read')
    ? pending.promise
    : { threadId: 'chat', pinned: call.input.pinned });
  f.app.title.value = '未保存的名称';
  const marking = f.app.apply('read');
  const readRequest = { url: '/api/threads/chat/manage?action=read', input: { read: false } };
  assert.deepEqual(f.calls, [readRequest]);

  f.props.capabilities = { ...f.props.capabilities, threadReadState: false };
  await vue.nextTick();
  pending.reject(new Error('未读标记失败'));
  await marking;
  assert.equal(f.app.busy.value, undefined);
  assert.equal(f.app.title.value, '未保存的名称');
  assert.equal(f.app.canRename.value, true);
  const failed = await f.render();
  assert.doesNotMatch(failed, /标为未读并返回列表|closedby="none"/);
  assert.match(failed, /role="alert"[^>]*>未读标记失败/);
  assert.deepEqual(buttonStates(failed, ['置顶聊天', '归档聊天']), { 置顶聊天: '可用', 归档聊天: '可用' });
  await f.app.apply('read');
  assert.deepEqual(f.calls, [readRequest]);

  f.props.capabilities = { ...f.props.capabilities, threadReadState: true };
  await vue.nextTick();
  assert.match(await f.render(), /标为未读并返回列表/);
  assert.deepEqual(f.calls, [readRequest]);

  await f.app.apply('pin');
  const pinRequest = { url: '/api/threads/chat/manage?action=pin', input: { pinned: true } };
  const pinResult = { threadId: 'chat', pinned: true };
  assert.deepEqual(f.calls, [readRequest, pinRequest]);
  assert.deepEqual(f.events, [['close'], ['changed', pinResult]]);
});

for (const failed of [false, true]) {
  test(`A 标未读在途切到 B，A 迟到${failed ? '失败' : '成功'}不关闭或解锁正在标未读的 B`, async t => {
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    const f = fixture(t, call => call.url.includes('/chat/') ? first.promise : second.promise);
    const markingA = f.app.apply('read');
    f.props.thread = { ...f.props.thread, isUnread: true };
    await vue.nextTick();
    f.props.open = false;
    f.props.thread = { id: 'other', title: 'B 聊天', isUnread: false };
    await vue.nextTick();
    f.props.open = true;
    await vue.nextTick();
    const markingB = f.app.apply('read');
    assert.deepEqual(f.calls, [
      { url: '/api/threads/chat/manage?action=read', input: { read: false } },
      { url: '/api/threads/other/manage?action=read', input: { read: false } },
    ]);

    const resultA = { threadId: 'chat', read: false };
    if (failed) first.reject(new Error('A 未读状态尚未确认'));
    else first.resolve(resultA);
    await markingA;
    const eventsA = failed ? [] : [['changed', resultA]];
    assert.deepEqual(f.events, eventsA);
    assert.equal(f.app.target.value.id, 'other');
    assert.equal(f.app.target.value.isUnread, false);
    assert.equal(f.app.error.value, '');
    assert.equal(f.app.busy.value, 'read');

    const resultB = { threadId: 'other', read: false };
    second.resolve(resultB);
    await markingB;
    assert.deepEqual(f.events, [...eventsA, ['close'], ['changed', resultB]]);
    assert.equal(f.calls.length, 2);
  });
}

for (const { action, name, finishClose } of [
  { action: 'archive', name: '归档成功后切到 B，关闭完成后重开', finishClose: true },
  { action: 'rename', name: '改名成功后切到 B，离场中快速重开', finishClose: false },
]) {
  test(`A ${name}时删除和改名入口只属于 B`, async t => {
    const f = fixture(t, ({ url, input }) => {
      if (url.endsWith('action=pin')) throw new Error('A 置顶失败');
      return { threadId: url.includes('/chat/') ? 'chat' : 'other', ...input };
    });
    await f.app.apply('pin');
    assert.match(await f.render(), /role="alert"[^>]*>A 置顶失败/);
    f.app.title.value = 'A 新名称';
    const input = action === 'archive' ? { archived: true } : { title: 'A 新名称' };
    await f.app.apply(action);
    const events = [['close'], ['changed', { threadId: 'chat', ...input }]];
    assert.deepEqual(f.events, events);
    assert.equal(f.app.busy.value, undefined);
    assert.equal(f.app.error.value, '');

    // 成功已触发 close，通知随即切到 B。快速重开时 NativeSheet 不会发出旧的 after-close。
    f.props.open = false;
    f.props.thread = { id: 'other', title: 'B 聊天' };
    await vue.nextTick();
    if (finishClose) {
      f.app.afterClose();
      events.push(['after-close']);
    }
    f.props.open = true;
    await vue.nextTick();
    const reopened = await f.render();
    assert.doesNotMatch(reopened, /role="alert"|等待官方删除结果|closedby="none"|A 新名称/);
    assert.equal(f.app.title.value, 'B 聊天');
    assert.deepEqual(deleteButtonStates(reopened), { 删除聊天: '可用' });
    await f.app.apply('delete');
    await f.app.setDeleteConfirmation(true);
    assert.match(await f.render(), /永久删除“B 聊天”/);
    await f.app.setDeleteConfirmation(false);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.events, events);

    f.app.title.value = 'B 新名称';
    assert.equal(f.app.canRename.value, true);
    await f.app.apply('rename');
    assert.deepEqual(f.calls.slice(1), [
      { url: `/api/threads/chat/manage?action=${action}`, input },
      { url: '/api/threads/other/manage?action=rename', input: { title: 'B 新名称' } },
    ]);
    assert.deepEqual(f.events, [...events, ['close'], ['changed', { threadId: 'other', title: 'B 新名称' }]]);
  });
}

test('离场保持原聊天和提示但不再允许提交，快速重开与关闭完成均清理确认', async t => {
  const f = fixture(t, () => ({ threadId: 'chat', deleted: true }));
  f.props.pending = '任务执行中';
  f.app.title.value = '未保存的名称';
  await f.app.setDeleteConfirmation(true);
  f.props.open = false;
  f.props.thread = null;
  f.props.pending = '';
  await vue.nextTick();
  const closing = await f.render();
  assert.match(closing, /永久删除“原名”/);
  assert.match(closing, /归档或删除前请核对，任务执行中。/);

  // 离场期间即使下一目标先于打开状态传入，也要等重开才切换。
  f.props.thread = { id: 'other', title: '当前正文' };
  f.props.pending = '另一聊天的提示';
  await vue.nextTick();
  const leaving = await f.render();
  assert.match(leaving, /任务执行中/);
  assert.match(leaving, /永久删除“原名”/);
  assert.doesNotMatch(leaving, /当前正文|另一聊天的提示/);
  await f.app.apply('delete');
  assert.deepEqual(f.calls, []);

  f.props.open = true;
  await vue.nextTick();
  assert.equal(f.app.title.value, '当前正文');
  const reopened = await f.render();
  assert.match(reopened, /归档或删除前请核对，另一聊天的提示。/);
  assert.doesNotMatch(reopened, /永久删除|任务执行中/);
  f.props.pending = '队列中还有消息';
  await vue.nextTick();
  const updated = await f.render();
  assert.match(updated, /归档或删除前请核对，队列中还有消息。/);
  assert.doesNotMatch(updated, /另一聊天的提示|任务执行中/);
  f.props.pending = '';
  await vue.nextTick();
  assert.doesNotMatch(await f.render(), /归档或删除前请核对/);
  await f.app.setDeleteConfirmation(true);
  f.props.open = false;
  await vue.nextTick();
  f.app.afterClose();
  assert.equal(f.app.confirmingDelete.value, false);
  assert.equal(f.app.title.value, '');
  assert.deepEqual(f.events, [['after-close']]);
});

test('切聊天可单独归档，迟到的置顶成功不关闭或解锁另一聊天', async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const f = fixture(t, call => call.url.endsWith('pin') ? first.promise : second.promise);
  const pending = f.app.apply('pin');
  await f.app.apply('pin');
  assert.equal(f.calls.length, 1);
  f.props.thread = { id: 'other', title: '另一聊天' };
  await vue.nextTick();
  assert.match(await f.render(), /归档聊天/);
  const archive = f.app.apply('archive');
  assert.deepEqual(f.calls[1], { url: '/api/threads/other/manage?action=archive', input: { archived: true } });
  first.resolve({ threadId: 'chat', pinned: true });
  await pending;
  assert.deepEqual(f.events, [['changed', { threadId: 'chat', pinned: true }]]);
  assert.equal(f.app.title.value, '另一聊天');
  assert.equal(f.app.busy.value, 'archive');
  second.resolve({ threadId: 'other', archived: true });
  await archive;
  assert.deepEqual(f.events.slice(1), [['close'], ['changed', { threadId: 'other', archived: true }]]);
});

test('通知打断后重开同一聊天，旧回执只更新原操作，不关闭重开的面板', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  f.app.title.value = '未保存的输入';
  const pinning = f.app.apply('pin');
  f.props.open = false;
  f.props.thread = { id: 'other', title: '通知打开的聊天' };
  await vue.nextTick();
  f.app.afterClose();

  f.props.thread = { id: 'chat', title: '最新名称', pinnedIndex: 0 };
  f.props.open = true;
  await vue.nextTick();
  assert.equal(f.app.title.value, '最新名称');
  assert.equal(f.app.busy.value, 'pin');
  await f.app.apply('archive');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=pin', input: { pinned: true } }]);

  pending.resolve({ threadId: 'chat', pinned: true });
  await pinning;
  assert.deepEqual(f.events, [['after-close'], ['changed', { threadId: 'chat', pinned: true }]]);
  assert.ok(!f.app.busy.value);
  assert.match(await f.render(), /取消置顶/);
});

test('切走又返回仍防重复提交，迟到失败不恢复删除确认或覆盖新草稿', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  await f.app.setDeleteConfirmation(true);
  const removing = f.app.apply('delete');
  f.props.thread = { id: 'other', title: '另一聊天' };
  await vue.nextTick();
  assert.equal(f.app.confirmingDelete.value, false);
  f.props.thread = { id: 'chat', title: '原名' };
  await vue.nextTick();
  assert.equal(f.app.busy.value, 'delete');
  assert.match(await f.render(), /等待官方删除结果/);
  await f.app.apply('archive');
  assert.equal(f.calls.length, 1);
  f.props.thread = { id: 'other', title: '另一聊天' };
  await vue.nextTick();
  f.app.title.value = '新草稿';
  pending.reject(new Error('先前删除失败'));
  await removing;
  assert.equal(f.app.title.value, '新草稿');
  assert.equal(f.app.error.value, '');
  assert.deepEqual(f.events, []);
});

test('管理权限仍在但连接不可用时可继续编辑名称，连接恢复后只提交主动保存的新草稿', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  const labels = ['保存名称', '置顶聊天', '标为未读并返回列表', '归档聊天', '删除聊天'];
  f.app.title.value = '原草稿';
  f.props.connected = false;
  const disconnected = await f.render();
  assert.match(disconnected, /role="status"[^>]*>连接恢复后可管理聊天/);
  assert.doesNotMatch(disconnected.match(/<input\b[^>]*>/)?.[0], /\b(disabled|readonly)\b/);
  assert.deepEqual(buttonStates(disconnected, labels), {
    保存名称: '禁用', 置顶聊天: '禁用', 标为未读并返回列表: '禁用', 归档聊天: '禁用', 删除聊天: '禁用',
  });
  assert.equal(f.app.title.value, '原草稿');
  f.app.title.value = '更新的名称';
  for (const action of ['rename', 'pin', 'read', 'archive']) await f.app.apply(action);

  f.props.connected = true;
  const connected = await f.render();
  assert.doesNotMatch(connected, /连接恢复后可管理聊天/);
  assert.deepEqual(buttonStates(connected, labels), {
    保存名称: '可用', 置顶聊天: '可用', 标为未读并返回列表: '可用', 归档聊天: '可用', 删除聊天: '可用',
  });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.events, []);
  await f.app.apply('rename');
  assert.deepEqual(f.calls, [{ url: '/api/threads/chat/manage?action=rename', input: { title: '更新的名称' } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'chat', title: '更新的名称' }]]);
});

test('失败保留名称，断开禁止写入，恢复后可提交恢复归档', async t => {
  let fail = true;
  const f = fixture(t, async () => { if (fail) throw new Error('官方暂时不可用'); return { threadId: 'chat', archived: false }; });
  f.app.title.value = '保留的名称';
  await f.app.apply('rename');
  assert.equal(f.app.title.value, '保留的名称');
  assert.match(f.app.error.value, /官方暂时/);
  assert.doesNotMatch(await f.render(), /closedby="none"/);
  f.props.connected = false;
  await f.app.apply('archive');
  assert.equal(f.calls.length, 1);
  f.props.connected = true;
  f.props.thread.archived = true;
  assert.match(await f.render(), /恢复聊天/);
  fail = false;
  await f.app.apply('archive');
  assert.deepEqual(f.calls.at(-1).input, { archived: false });
});
