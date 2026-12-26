import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

const source = readFileSync(new URL('../../apps/mobile/src/features/threads/ThreadManagement.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const compiled = ts.transpileModule(compileScript(descriptor, { id: 'management' }).content,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function fixture(t, respond) {
  const props = vue.reactive({ open: true, connected: true, thread: { id: 'chat', title: '原名' },
    capabilities: { threadRename: true, threadPin: true, threadReadState: true, threadArchive: true, threadDelete: true } });
  const calls = [], events = [], cleanup = [], module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => name === 'vue'
    ? { ...vue, useId: () => 'management', onBeforeUnmount: callback => cleanup.push(callback) }
    : name === '../../api' ? { threadUrl: (id, action) => `/api/threads/${id}/${action}`,
      request: async (url, options) => { calls.push({ url, input: JSON.parse(options.body) }); return respond(calls.at(-1)); } } : {}, module, module.exports);
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...event) => events.push(event) }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  const icon = () => vue.h('svg');
  const sheet = (_, { attrs, slots }) => vue.h('dialog', { closedby: attrs.closedby }, slots.default());
  const view = { ...module.exports.default, template: descriptor.template.content, setup: () => ({ ...app }),
    components: { NativeSheet: sheet, ChatDotRound: icon, Close: icon, Delete: icon,
      FolderOpened: icon, Loading: icon, Top: icon } };
  return { props, calls, events, app, render: () => renderToString(vue.createSSRApp(view, props)) };
}

test('未编辑时跟随同一聊天改名，已有输入不被推送覆盖，提交前去掉首尾空白', async t => {
  const f = fixture(t, call => ({ threadId: 'chat', ...call.input }));
  assert.equal(f.app.title.value, '原名');
  f.props.thread = { id: 'chat', title: '桌面名称' };
  await vue.nextTick();
  assert.equal(f.app.title.value, '桌面名称');
  assert.equal(f.app.canRename.value, false);
  f.app.title.value = '  新名称  ';
  f.props.thread.title = '桌面再次改名';
  await vue.nextTick();
  assert.equal(f.app.title.value, '  新名称  ');
  await f.app.apply('rename');
  assert.deepEqual(f.calls[0], { url: '/api/threads/chat/manage?action=rename', input: { title: '新名称' } });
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

test('改名失败保留原输入，重试同一聊天时防止重复提交，成功只关闭一次', async t => {
  let pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  f.props.thread = { id: 'listed', title: '原名' };
  await vue.nextTick();
  const title = '聊天标题'.repeat(49);
  const draft = `  ${title}  `;
  const request = { url: '/api/threads/listed/manage?action=rename', input: { title } };
  f.app.title.value = draft;

  const saving = Promise.all([f.app.apply('rename'), f.app.apply('rename')]);
  assert.equal(f.app.canRename.value, false);
  assert.deepEqual(f.calls, [request]);
  pending.reject(new Error('改名失败'));
  await saving;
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
  const restoring = f.app.apply('archive');
  f.props.thread = { id: 'listed', title: '桌面改名', archived: false };
  await vue.nextTick();
  assert.match(await f.render(), /归档聊天/);
  assert.equal(f.app.title.value, '正在编辑');
  assert.equal(f.app.busy.value, 'archive');
  assert.deepEqual(f.events, []);
  pending.resolve({ threadId: 'listed', archived: false });
  await restoring;
  assert.deepEqual(f.calls, [{ url: '/api/threads/listed/manage?action=archive', input: { archived: false } }]);
  assert.deepEqual(f.events, [['close'], ['changed', { threadId: 'listed', archived: false }]]);
});

test('删除先聚焦取消，取消后返回入口，撤权再恢复也须重新确认', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  const focus = [];
  f.app.cancelButton.value = { focus: () => focus.push('取消') };
  f.app.deleteButton.value = { focus: () => focus.push('删除聊天') };
  await f.app.setDeleteConfirmation(true);
  assert.match(await f.render(), /永久删除“原名”.*无法恢复/);
  await f.app.setDeleteConfirmation(false);
  assert.deepEqual(focus, ['取消', '删除聊天']);
  await f.app.apply('delete');
  await f.app.setDeleteConfirmation(true);
  f.props.capabilities.threadDelete = false;
  await vue.nextTick();
  assert.doesNotMatch(await f.render(), /确认删除|删除聊天/);
  f.props.capabilities.threadDelete = true;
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

test('标未读复用官方读状态操作，失败不关闭面板也不伪造成功', async t => {
  let fail = true;
  const f = fixture(t, async () => {
    if (fail) throw new Error('未读状态尚未确认');
    return { threadId: 'chat', read: false };
  });
  await f.app.apply('read');
  assert.deepEqual(f.calls[0].input, { read: false });
  assert.equal(f.calls[0].url, '/api/threads/chat/manage?action=read');
  assert.deepEqual(f.events, []);
  fail = false;
  await f.app.apply('read');
  assert.deepEqual(f.events.at(-1), ['changed', { threadId: 'chat', read: false }]);
});

test('离场保持原聊天和提示但不再允许提交，快速重开与关闭完成均清理确认', async t => {
  const f = fixture(t, () => ({ threadId: 'chat', deleted: true }));
  f.props.pending = '任务执行中';
  f.app.title.value = '未保存的名称';
  await f.app.setDeleteConfirmation(true);
  f.props.open = false;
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
  assert.doesNotMatch(await f.render(), /永久删除|任务执行中/);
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
