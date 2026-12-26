import test from 'node:test';
import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { requestItem } from '../../apps/mobile/src/api.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as subagentPresentation from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';

const compiled = Object.fromEntries(['ActivityGroup', 'ItemView', 'TurnView', 'FileChangeSummary'].map(name => {
  const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/' + name + '.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const id = name + '-connection-test';
  const script = compileScript(descriptor, { id });
  const template = name === 'ItemView' ? compileTemplate({
    id, filename: name + '.vue', source: descriptor.template.content,
    compilerOptions: { bindingMetadata: script.bindings },
  }).code : '';
  return [name, ts.transpileModule(script.content + '\n' + template, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText];
}));

function fixture(t, component, input, requestItem) {
  const previous = { matchMedia: globalThis.matchMedia, document: globalThis.document };
  globalThis.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => null });
  const details = vue.shallowReactive(new Map());
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled[component])(name => {
    if (name === 'vue') return { ...vue, useId: () => 'activity-test', onUnmounted: vue.onScopeDispose };
    if (name === './itemPresentation') return presentation;
    if (name === './subagentPresentation') return subagentPresentation;
    if (name === './useConversationHistory') return {
      useConversationDisclosure: () => vue.ref(),
      useConversationItemDetail: key => ({
        detail: vue.computed(() => details.get(key())?.item),
        version: vue.computed(() => details.get(key())?.version),
        save(item, version) { details.set(key(), { item, version }); },
      }),
    };
    if (name === './preview/MarkdownPreview.vue') return { __esModule: true, default: 'md-preview' };
    if (name === '@element-plus/icons-vue') return { CopyDocument: 'copy-icon' };
    if (name === '../../api') return { requestItem };
    return {};
  }, module, module.exports);
  function setup(values) {
    const scope = vue.effectScope();
    t.after(() => scope.stop());
    const props = (component === 'TurnView' ? vue.shallowReactive : vue.reactive)({ threadId: 'isolated-chat', theme: 'light', live: true, ...values });
    const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit() {} }));
    const render = module.exports.render && (() => module.exports.render({}, [], props, vue.proxyRefs(app)));
    return { app, props, scope, render };
  }
  t.after(() => { Object.assign(globalThis, previous); });
  return { ...setup(input), setup };
}

function mockItemRequests(t) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', url => {
    const { promise, resolve } = Promise.withResolvers();
    const { pathname, searchParams } = new URL(url, 'https://example.test');
    requests.push({
      pathname, version: searchParams.get('version'),
      respond(body, status = 200) {
        resolve(Response.json(body, { status }));
        return setImmediate();
      },
    });
    return promise;
  });
  return requests;
}

test('历史文件摘要和关闭的桌面浮层不监听窗口，展开、关闭和卸载按需绑定清理', async t => {
  const previous = globalThis.window;
  const window = new EventTarget();
  globalThis.window = window;
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const counts = () => ['scroll', 'resize'].map(name => getEventListeners(window, name).length);
  const items = [{ id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'a.vue' }] }];
  const history = fixture(t, 'FileChangeSummary', { items });
  assert.equal(history.app.files.value.length, 1);
  const { app, props, scope } = fixture(t, 'FileChangeSummary', { items, compact: true, turnId: 'live' });
  assert.deepEqual(counts(), [0, 0]);
  const toggle = newState => app.syncSummary({ target: app.content.value, newState });
  app.content.value = { focus() {}, hidePopover() { toggle('closed'); } };
  toggle('open');
  await vue.nextTick();
  assert.deepEqual(counts(), [1, 1]);
  window.dispatchEvent(new Event('resize'));
  await vue.nextTick();
  assert.deepEqual(counts(), [0, 0]);
  toggle('open');
  await vue.nextTick();
  props.turnId = 'next';
  await vue.nextTick();
  assert.deepEqual(counts(), [0, 0]);
  toggle('open');
  await vue.nextTick();
  assert.deepEqual(counts(), [1, 1]);
  scope.stop();
  assert.deepEqual(counts(), [0, 0]);
});

test('文件摘要同轮保留路径展开，切换轮次清理同路径旧展开', async t => {
  const items = [{ id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'same.ts' }] }];
  const { app, props } = fixture(t, 'FileChangeSummary', { items, compact: true, turnId: 'turn-one' });
  app.expandedFiles.add('same.ts');
  await vue.nextTick();
  assert.equal(app.expandedFiles.has('same.ts'), true);
  props.items = [{ id: 'next-file', type: 'fileChange', status: 'completed', changes: [{ path: 'same.ts' }] }];
  await vue.nextTick();
  assert.equal(app.expandedFiles.has('same.ts'), true, '同轮数据更新不应清理路径展开');
  props.turnId = 'turn-two';
  await vue.nextTick();
  assert.equal(app.expandedFiles.has('same.ts'), false, '跨轮同路径不得沿用旧展开');
});

test('文件摘要同轮清空先复位浮层、展开和焦点，恢复路径不读取隐藏旧详情', async t => {
  const previousWindow = globalThis.window;
  const window = new EventTarget();
  globalThis.window = Object.assign(window, { innerWidth: 390, innerHeight: 640 });
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  const makeItems = paths => [{ id: 'file-' + paths.join('-'), type: 'fileChange', status: 'completed', changes: paths.map(path => ({ path })) }];
  const f = fixture(t, 'FileChangeSummary', { items: makeItems(['a.ts', 'b.ts', 'c.ts', 'd.ts']), compact: true, turnId: 'turn-one' });
  let hidden = 0, focused = 0;
  const panel = { nodeType: 1, hidePopover() { hidden++; }, contains(node) { return node === panel; }, focus() {} };
  f.app.content.value = panel;
  f.app.trigger.value = { focus() { focused++; }, getBoundingClientRect() { return { left: 100, top: 500, right: 140, bottom: 540, width: 40, height: 40 }; }, closest() { return null; } };
  globalThis.document.activeElement = panel;
  f.app.expandedFiles.add('b.ts');
  f.app.summaryOpen.value = true;
  await vue.nextTick();
  assert.deepEqual(['scroll', 'resize'].map(name => getEventListeners(window, name).length), [1, 1]);
  f.props.items = makeItems(['b.ts']);
  await vue.nextTick();
  assert.equal(f.app.expandedFiles.has('b.ts'), true, '同轮仍存在的路径保留展开');
  f.props.items = [];
  await vue.nextTick();
  assert.equal(f.app.expandedFiles.size, 0, '同轮清空时不得保留隐藏详情展开状态');
  assert.equal(f.app.summaryOpen.value, false, '节点卸载前必须复位浮层状态');
  assert.equal(hidden, 1, '没有 toggle 事件时也必须主动关闭浮层');
  assert.equal(focused, 1, '面板内焦点应回到摘要入口');
  assert.deepEqual(['scroll', 'resize'].map(name => getEventListeners(window, name).length), [0, 0]);
  f.props.items = makeItems(['a.ts', 'b.ts', 'c.ts']);
  await vue.nextTick();
  assert.equal(f.app.expandedFiles.size, 0, '恢复文件后不得自动读取已隐藏的旧详情');
});

test('文件浮层只为真实祖先滚动定位，跳过浮层内部和无关滚动', t => {
  const previousWindow = globalThis.window;
  const previousWidth = globalThis.innerWidth;
  const previousHeight = globalThis.innerHeight;
  const window = new EventTarget();
  globalThis.window = Object.assign(window, { innerWidth: 390, innerHeight: 640 });
  globalThis.innerWidth = 390;
  globalThis.innerHeight = 640;
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    if (previousWidth === undefined) delete globalThis.innerWidth; else globalThis.innerWidth = previousWidth;
    if (previousHeight === undefined) delete globalThis.innerHeight; else globalThis.innerHeight = previousHeight;
  });
  const f = fixture(t, 'FileChangeSummary', { items: [{ id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'a.ts' }] }], compact: true });
  let reads = 0;
  const trigger = { getBoundingClientRect() { reads++; return { left: 100, top: 500, right: 140, bottom: 540, width: 40, height: 40 }; }, closest() { return null; } };
  const internal = { nodeType: 1 };
  const panel = { contains(node) { return node === internal; } };
  const unrelated = { nodeType: 1, contains() { return false; } };
  f.app.trigger.value = trigger;
  f.app.content.value = panel;
  const ancestor = { nodeType: 1, contains(node) { return node === f.app.trigger.value; } };
  f.app.summaryOpen.value = true;
  return vue.nextTick().then(() => {
    const onScroll = getEventListeners(window, 'scroll')[0];
    onScroll({ target: internal });
    onScroll({ target: unrelated });
    assert.equal(reads, 0, '浮层内部和无关滚动不应读取入口位置');
    onScroll({ target: ancestor });
    assert.equal(reads, 1, '真实祖先滚动仍需读取入口位置');
  });
});

test('断线的执行摘要等待同步，保持缓存状态和展开选择，恢复后重新显示执行状态', t => {
  const item = { id: 'cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress' };
  const { app, props } = fixture(t, 'ActivityGroup', { items: [item], running: true });
  assert.equal(app.label.value, '正在运行 npm test');
  assert.equal(app.expanded.value, true);
  props.live = false;
  assert.equal(app.label.value, '等待连接同步…');
  assert.equal(app.expanded.value, true);
  assert.equal(props.items[0].status, 'inProgress');
  app.expandedByUser.value = false;
  props.live = true;
  assert.equal(app.label.value, '正在运行 npm test');
  assert.equal(app.expanded.value, false);
  props.items[0].status = 'completed';
  props.running = false;
  props.live = false;
  assert.equal(app.label.value, '已运行 npm test');
  props.items[0].status = 'failed';
  assert.equal(app.label.value, '未成功 npm test');
});

function deferredAnswer(version, text = '预览') {
  return { id: 'answer', type: 'agentMessage', text, detailsAvailable: true, detailVersion: version,
    deferredText: { version, length: 10, tail: '' } };
}

test('长正文自动读取全文，追加不重取，迟到更正版本和切聊天回执被丢弃', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const { app, props } = fixture(t, 'ItemView', { item: deferredAnswer('v1') }, (...args) => new Promise(resolve => pending.push({ args, resolve })));
  const settle = async () => { await Promise.resolve(); await vue.nextTick(); };
  t.mock.timers.tick(0);
  assert.equal(pending.length, 1);
  props.item.deferredText.tail = '🙂';
  pending[0].resolve({ id: 'answer', type: 'agentMessage', text: '完整正文' });
  await settle();
  assert.equal(app.displayText.value, '完整正文🙂');
  t.mock.timers.tick(1000);
  assert.equal(pending.length, 1);
  props.item = deferredAnswer('v2');
  await settle();
  t.mock.timers.tick(0);
  props.item = deferredAnswer('v3');
  await settle();
  pending[1].resolve({ id: 'answer', type: 'agentMessage', text: '旧更正' });
  await settle();
  assert.equal(app.displayText.value, '预览');
  t.mock.timers.tick(0);
  assert.equal(pending[2].args[2], 'v3');
  props.threadId = 'another';
  props.item = { id: 'answer', type: 'agentMessage', text: '新聊天' };
  pending[2].resolve({ id: 'answer', type: 'agentMessage', text: '上个聊天' });
  await settle();
  assert.equal(app.displayText.value, '新聊天');
});

test('切到同编号同版本的 B 后，A 的迟到失败和重新进入不会覆盖 B 或重读 B', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const input = threadId => ({ threadId, item: deferredAnswer('v1', threadId + ' 预览') });
  const first = fixture(t, 'ItemView', input('A'), requestItem);
  t.mock.timers.tick(0);
  first.scope.stop();
  const second = first.setup(input('B'));
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.pathname), ['/api/threads/A/item', '/api/threads/B/item']);
  await requests[1].respond({ item: { text: 'B 正文' } });
  assert.equal(second.app.displayText.value, 'B 正文');
  await requests[0].respond({ message: 'A 迟到失败' }, 404);
  assert.equal(first.app.detailError.value, '');
  assert.equal(second.app.detailError.value, '');
  assert.equal(second.app.displayText.value, 'B 正文');

  second.scope.stop();
  const reopened = first.setup(input('A'));
  assert.equal(reopened.app.displayText.value, 'A 预览');
  t.mock.timers.tick(0);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].pathname, '/api/threads/A/item');
  await requests[2].respond({ message: 'A 当前失败' }, 404);
  assert.equal(reopened.app.detailError.value, 'A 当前失败');
  reopened.app.retry.value++;
  await vue.nextTick();
  reopened.scope.stop();
  const restored = first.setup(input('B'));
  t.mock.timers.tick(250);
  assert.equal(requests.length, 3, '切走时取消 A 已排队的重试，返回 B 直接复用其全文');
  assert.equal(restored.app.displayText.value, 'B 正文');
  assert.equal(restored.app.detailError.value, '');
});

test('长正文重试中换版只补读新版，同版追加不自动重试，手动重试保留尾段', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const { app, props } = fixture(t, 'ItemView', { item: deferredAnswer('v1') }, requestItem);
  t.mock.timers.tick(0);
  await requests[0].respond({ message: '首次失败' }, 404);
  assert.equal(app.detailError.value, '首次失败');
  app.retry.value++;
  await vue.nextTick();
  t.mock.timers.tick(0);
  props.item = deferredAnswer('v2', '新预览');
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
  await requests[1].respond({ message: '旧重试失败' }, 404);
  assert.equal(app.detailError.value, '');
  assert.equal(app.displayText.value, '新预览');
  t.mock.timers.tick(0);
  assert.equal(requests[2]?.version, 'v2');
  await requests[2].respond({ message: '新版失败' }, 404);
  assert.equal(app.detailError.value, '新版失败');
  const turns = [{ id: 'turn', status: 'inProgress', items: [props.item] }];
  props.item = mergeStreamUpdate(turns, {
    connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: props.item.deferredText.length, text: '🙂' }],
  })[0].items[0];
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(requests.length, 3, '流式尾段不改变详情版本');
  assert.equal(app.detailError.value, '新版失败');
  app.retry.value++;
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[3].respond({ item: { text: '第二版完整回复已更新' } });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(entry => entry.version), ['v1', 'v1', 'v2', 'v2']);
  assert.equal(app.displayText.value, '第二版完整回复已更新🙂');
  assert.equal(app.detailError.value, '');
});

function userMessage(text) {
  return { id: 'user', type: 'userMessage', content: [{ type: 'text', text }, { type: 'inputText', text: '补充说明' }] };
}

function deferredMessage(detailVersion, text) {
  return { ...userMessage(text.slice(0, 2048)), deferredBody: true, detailsAvailable: true, detailVersion };
}

function userBubble(view) {
  const children = view.render().children[0].children;
  const preview = children.flatMap(node => node.children)
    .find(node => node?.type === 'md-preview' && node.props.id === 'user-' + view.props.item.id);
  return {
    text: preview.props['model-value'],
    retry: children.find(node => node.type === 'button' && node.children === '重新读取完整消息'),
  };
}

test('用户长消息重试中换版，切到同编号的 B 后只保留 B 的重试入口、正文和复制内容', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const first = fixture(t, 'ItemView', { threadId: 'A', item: deferredMessage('body:1', '旧'.repeat(6000)) }, requestItem);
  t.mock.timers.tick(0);
  await requests[0].respond({ message: 'A 首读失败' }, 404);
  userBubble(first).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(userBubble(first).retry, undefined);

  const full = '新'.repeat(6000) + '🙂';
  const preview = full.slice(0, 2048) + '\n补充说明';
  first.props.item = deferredMessage('body:2', full);
  await vue.nextTick();
  assert.equal(userBubble(first).text, preview);
  await requests[1].respond({ message: '消息已更正，正在读取最新版本。' }, 409);
  assert.equal(first.app.detailError.value, '');
  t.mock.timers.tick(0);
  assert.equal(requests[2].version, 'body:2');
  first.scope.stop();

  const second = first.setup({ threadId: 'B', item: deferredMessage('body:2', full) });
  t.mock.timers.tick(0);
  await requests[3].respond({ message: 'B 首读失败' }, 404);
  await requests[2].respond({ message: 'A 迟到失败' }, 404);
  t.mock.timers.tick(250);
  assert.equal(first.app.detailError.value, '');
  assert.equal(second.app.detailError.value, 'B 首读失败');
  assert.equal(userBubble(second).text, preview);
  assert.equal(second.app.userCopy.value, preview);
  assert.equal(requests.length, 4);
  userBubble(second).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[4].respond({ item: userMessage(full) });
  t.mock.timers.tick(250);
  assert.equal(userBubble(second).text, full + '\n补充说明');
  assert.equal(second.app.userCopy.value, full + '\n补充说明');
  assert.equal(userBubble(second).retry, undefined);
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.version]), [
    ['/api/threads/A/item', 'body:1'], ['/api/threads/A/item', 'body:1'], ['/api/threads/A/item', 'body:2'],
    ['/api/threads/B/item', 'body:2'], ['/api/threads/B/item', 'body:2'],
  ]);
});

test('用户长消息同前缀换版不显示已缓存的旧尾段，更正为短消息时撤销排队的重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const prefix = '同'.repeat(6000);
  const view = fixture(t, 'ItemView', { item: deferredMessage('body:1', prefix + '旧尾段') }, requestItem);
  t.mock.timers.tick(0);
  await requests[0].respond({ item: userMessage(prefix + '旧尾段') });
  assert.equal(userBubble(view).text, prefix + '旧尾段\n补充说明');

  view.props.item = deferredMessage('body:2', prefix + '新尾段');
  await vue.nextTick();
  assert.equal(userBubble(view).text, prefix.slice(0, 2048) + '\n补充说明');
  t.mock.timers.tick(0);
  await requests[1].respond({ message: '新版未保存' }, 404);
  assert.equal(view.app.userCopy.value, prefix.slice(0, 2048) + '\n补充说明');
  userBubble(view).retry.props.onClick();
  await vue.nextTick();
  view.props.item = userMessage('更正后的短消息');
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(userBubble(view).text, '更正后的短消息\n补充说明');
  assert.equal(view.app.userCopy.value, '更正后的短消息\n补充说明');
  assert.equal(view.app.detailError.value, '');
  assert.equal(userBubble(view).retry, undefined);
  assert.deepEqual(requests.map(entry => entry.version), ['body:1', 'body:2']);
});

test('清空聊天不发起空编号读取，重进原聊天复用在途请求，只有新实例显示失败和重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const reply = { question: '如何复现？', answer: '复现步骤'.repeat(2000) + '回答末尾' };
  const full = '<send_user_message_question_reply>\n' + JSON.stringify([reply]) + '\n</send_user_message_question_reply>\n附注';
  const item = deferredMessage('body:1', full);
  const first = fixture(t, 'ItemView', { threadId: 'A', item }, requestItem);
  t.mock.timers.tick(0);
  first.scope.stop();
  const hidden = first.setup({ threadId: '', item, live: false });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(entry => entry.pathname), ['/api/threads/A/item']);

  hidden.scope.stop();
  const history = first.setup({ threadId: 'B', item, live: false });
  t.mock.timers.tick(0);
  await requests[1].respond({ item: userMessage(full) });
  assert.deepEqual(history.app.userReply.value.answers, [reply]);
  assert.equal(userBubble(history).text, '附注\n补充说明');
  history.scope.stop();
  const reopened = first.setup({ threadId: 'A', item, live: false });
  t.mock.timers.tick(0);
  assert.equal(requests.length, 2, 'A 仍在读取，重进时共用首读');
  await requests[0].respond({ message: '正文暂未保存' }, 404);
  assert.equal(first.app.detailError.value, '');
  assert.equal(hidden.app.detailError.value, '');
  assert.equal(reopened.app.detailError.value, '正文暂未保存');
  assert.deepEqual(reopened.app.userReply.value.answers, [], 'A 的预览不应沿用 B 已解析的问答');
  userBubble(reopened).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[2].respond({ item: userMessage(full) });
  assert.deepEqual(reopened.app.userReply.value.answers, [reply]);
  assert.equal(userBubble(reopened).text, '附注\n补充说明');
  assert.equal(reopened.app.userCopy.value, reply.question + '\n' + reply.answer + '\n\n附注\n补充说明');
  assert.equal(userBubble(reopened).retry, undefined);
  assert.deepEqual(requests.map(entry => entry.pathname), ['/api/threads/A/item', '/api/threads/B/item', '/api/threads/A/item']);
});

test('工具重开复用在途读取，收起时换版和切聊天取消未开始的读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const command = detailVersion => ({ id: 'cmd', type: 'commandExecution', status: 'completed', detailsAvailable: true, detailVersion });
  const first = fixture(t, 'ItemView', { threadId: 'A', item: command('v1') }, requestItem);
  async function toggle(view, open) {
    view.app.open.value = open;
    await vue.nextTick();
  }
  await toggle(first, true);
  t.mock.timers.tick(0);
  await toggle(first, false);
  await toggle(first, true);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 1);
  await requests[0].respond({ message: 'A 读取失败' }, 404);
  assert.equal(first.app.detailError.value, 'A 读取失败');
  await toggle(first, false);
  first.props.item = command('v2');
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(first.app.detailError.value, '');
  assert.equal(requests.length, 1);
  await toggle(first, true);
  first.scope.stop();

  const second = first.setup({ threadId: 'B', item: command('v2') });
  await toggle(second, true);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.version]), [
    ['/api/threads/A/item', 'v1'], ['/api/threads/B/item', 'v2'],
  ]);
  await requests[1].respond({ item: { aggregatedOutput: 'B 输出' } });
  await toggle(second, false);
  await toggle(second, true);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
  assert.equal(second.app.commandOutput.value, 'B 输出');
  assert.equal(second.app.detailError.value, '');
});

test('工具运行时合并读取，同一版本完成立即补取，失败重试仍取当前版本', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const calls = [];
  const item = { id: 'cmd', type: 'commandExecution', status: 'inProgress', detailsAvailable: true, detailVersion: 'v1' };
  const { app, props } = fixture(t, 'ItemView', { item }, async (_, id, version) => {
    calls.push(version);
    if (calls.length === 2) throw new Error('读取失败');
    return { id, type: 'commandExecution', aggregatedOutput: version };
  });
  app.open.value = true;
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  props.item = { ...item, detailVersion: 'v2' };
  await vue.nextTick();
  t.mock.timers.tick(50);
  assert.deepEqual(calls, ['v1']);
  props.item = { ...props.item, status: 'completed' };
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  assert.deepEqual(calls, ['v1', 'v2']);
  assert.equal(app.detailError.value, '读取失败');
  app.retry.value++;
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  assert.deepEqual(calls, ['v1', 'v2', 'v2']);
  assert.equal(app.commandOutput.value, 'v2');
});

test('活动和文件摘要共用同版详情，一处重试成功清除两处错误并取消另一处排队读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const path = 'src/example.ts';
  const file = detailVersion => ({ id: 'files', type: 'fileChange', status: 'completed', detailsAvailable: true,
    detailVersion, changes: [{ path, kind: 'update' }] });
  const requests = mockItemRequests(t);
  const input = { item: file('v1'), changePath: path };
  const activity = fixture(t, 'ItemView', input, requestItem);
  const summary = activity.setup({ ...input, initiallyExpanded: true });
  activity.app.open.value = true;
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 1);
  await requests[0].respond({ message: '详情暂不可用' }, 404);
  for (const { app } of [activity, summary]) {
    assert.equal(app.detailError.value, '详情暂不可用');
    assert.equal(app.detailReady.value, false);
  }

  summary.app.retry.value++;
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 2);
  assert.equal(activity.app.detailError.value, '详情暂不可用');
  await requests[1].respond({ item: { changes: [{ path, diff: '+第一版' }] } });
  for (const { app } of [activity, summary]) {
    assert.equal(app.detailError.value, '');
    assert.equal(app.item.value.changes[0].diff, '+第一版');
  }

  activity.props.item = file('v2');
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 3);
  summary.props.item = activity.props.item;
  await vue.nextTick();
  assert.equal(summary.app.detailReady.value, false);
  await requests[2].respond({ item: { changes: [{ path, diff: '+第二版' }] } });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(request => request.version), ['v1', 'v1', 'v2']);
  assert.equal(summary.app.item.value.changes[0].diff, '+第二版');
});

test('运行中换版立即清除旧错误，限频等待后仍保留当前版本的真实失败', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const versions = [];
  const item = { id: 'cmd', type: 'commandExecution', status: 'inProgress', detailsAvailable: true, detailVersion: 'v1' };
  const { app, props } = fixture(t, 'ItemView', { item, initiallyExpanded: true }, async (_, id, version) => {
    versions.push(version);
    throw new Error(version + ' 读取失败');
  });
  t.mock.timers.tick(0);
  await vue.nextTick();
  assert.equal(app.detailError.value, 'v1 读取失败');
  props.item = { ...item, detailVersion: 'v2' };
  await vue.nextTick();
  t.mock.timers.tick(249);
  assert.equal(app.detailError.value, '');
  assert.deepEqual(versions, ['v1']);
  t.mock.timers.tick(1);
  await vue.nextTick();
  assert.deepEqual(versions, ['v1', 'v2']);
  assert.equal(app.detailError.value, 'v2 读取失败');

  app.retry.value++;
  await vue.nextTick();
  t.mock.timers.tick(50);
  props.item = { ...item, detailVersion: 'v3' };
  await vue.nextTick();
  t.mock.timers.tick(199);
  assert.equal(app.detailError.value, '');
  assert.deepEqual(versions, ['v1', 'v2']);
  t.mock.timers.tick(1);
  await vue.nextTick();
  assert.deepEqual(versions, ['v1', 'v2', 'v3'], '排队的 v2 重试被 v3 取代，读取窗口不重新计时');
  assert.equal(app.detailError.value, 'v3 读取失败');
});

test('详情换版读取期间不显示旧详情或无输出占位', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const make = detailVersion => ({ id: 'cmd', type: 'commandExecution', status: 'completed', command: 'printf ok', detailsAvailable: true, detailVersion });
  const { app, props } = fixture(t, 'ItemView', { item: make('v1') }, (...args) => new Promise((resolve, reject) => pending.push({ args, resolve, reject })));
  const settle = async () => { await Promise.resolve(); await vue.nextTick(); };
  app.open.value = true;
  await settle();
  t.mock.timers.tick(0);
  await settle();
  assert.equal(pending.length, 1);
  pending[0].resolve({ id: 'cmd', type: 'commandExecution', aggregatedOutput: '' });
  await settle();
  assert.equal(app.detailReady.value, true);
  props.item = make('v2');
  await settle();
  t.mock.timers.tick(0);
  await settle();
  assert.equal(pending.length, 2);
  assert.equal(app.loading.value, true);
  assert.equal(app.detailReady.value, false);
  assert.equal(app.commandOutput.value, '');
});

test('工具等待同步不清空输出或详情展开，恢复连接后使用实际完成状态', async t => {
  const { app, props } = fixture(t, 'ItemView', { item: {
    id: 'cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress', aggregatedOutput: '第一行\n仍保留的输出',
  } });
  app.open.value = true;
  await vue.nextTick();
  props.live = false;
  assert.equal(app.awaitingSync.value, true);
  assert.equal(app.activityPrefix.value, '等待同步');
  assert.equal(app.toolStatus.value, '等待同步');
  assert.equal(app.commandOutput.value, '第一行\n仍保留的输出');
  assert.equal(app.detailsOpen.value, true);
  assert.equal(props.item.status, 'inProgress');
  props.live = true;
  assert.equal(app.activityPrefix.value, '正在运行');
  props.item.status = 'completed';
  assert.equal(app.activityPrefix.value, '已运行');
  assert.equal(app.toolStatus.value, '完成');
  assert.equal(app.detailsOpen.value, true);
});

test('拒绝工具显示已拒绝，失败和不支持预览的文件不互相误报', t => {
  const declined = fixture(t, 'ItemView', { item: { id: 'declined', type: 'commandExecution', status: 'declined', exitCode: 1, command: 'npm test' } });
  assert.equal(declined.app.activityPrefix.value, '已拒绝');
  assert.equal(declined.app.toolStatus.value, '已拒绝');
  const unsupported = fixture(t, 'ItemView', { item: { id: 'pdf', type: 'fileChange', status: 'completed', changes: [{ path: '/fixture/report.pdf', kind: 'update' }] } });
  assert.equal(unsupported.app.activityPrefix.value, '已编辑');
  assert.equal(unsupported.app.toolStatus.value, '完成');
});

test('运行过程保留最新运行项，隐藏重复摘要并保留断线和完成状态', t => {
  const { app, props } = fixture(t, 'ActivityGroup', { groupProgress: true, summaryHidden: true, running: true, items: [
    { id: 'old', type: 'commandExecution', command: 'npm run build', status: 'inProgress' },
    { id: 'current', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
  ] });
  assert.equal(app.latestRunning.value.id, 'current');
  assert.equal(app.expanded.value, true);
  props.items[1].status = 'completed';
  assert.equal(app.latestRunning.value.id, 'old');
  props.live = false;
  assert.equal(app.label.value, '等待连接同步…');
  props.items[0].status = 'completed';
  props.running = false;
  assert.equal(app.label.value, '运行了 2 个命令');
});

test('桌面过程完成后默认收起，失败自动展开，用户选择在状态变化后保留', t => {
  const { app, props } = fixture(t, 'ActivityGroup', { running: true, items: [
    { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '检查中' },
    { id: 'cmd', type: 'commandExecution', status: 'inProgress' },
    { id: 'image', type: 'imageView', path: '/fixture/check.png' },
  ] });
  assert.equal(app.expanded.value, true);
  props.items[1].status = 'completed';
  props.running = false;
  assert.equal(app.expanded.value, false);
  assert.equal(app.rows.value.length, 3);
  props.items[1].status = 'failed';
  assert.equal(app.expanded.value, true);
  assert.equal(app.label.value, '运行了命令 · 已查看 1 张图像');
  assert.equal(app.failureCount.value, 1);
  props.completed = true;
  assert.equal(app.expanded.value, false, '整轮完成后，过程中的失败记录仍可从摘要展开');
  assert.equal(app.label.value, '运行了命令 · 已查看 1 张图像');
  assert.equal(app.failureCount.value, 1);
  app.expandedByUser.value = true;
  assert.equal(app.expanded.value, true);
  app.expandedByUser.value = false;
  assert.equal(app.expanded.value, false);
  props.running = true;
  assert.equal(app.expanded.value, false);
});

test('连接展示变化不清空已渲染正文，恢复后的文本继续更新', async t => {
  const { app, props } = fixture(t, 'ItemView', { item: { id: 'reply', type: 'agentMessage', text: '已有正文' }, streaming: true });
  props.live = false;
  await vue.nextTick();
  assert.equal(app.displayText.value, '已有正文');
  props.live = true;
  props.item.text += '，连接恢复后继续。';
  await vue.nextTick();
  assert.equal(app.displayText.value, '已有正文，连接恢复后继续。');
});

test('桌面完成耗时放在回复前，过程摘要保留失败记录而不冒充成功', t => {
  const { app } = fixture(t, 'TurnView', { desktopWorkspace: true, turn: { id: 'done', status: 'completed', durationMs: 82000, items: [
    { id: 'user', type: 'userMessage', content: [] }, { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: '完成' },
  ] } });
  assert.equal(app.summaryIndex.value, 1);
  assert.equal(app.duration.value, '用时 1 分钟 22 秒');
  const { app: group } = fixture(t, 'ActivityGroup', { running: false, completed: true, summary: app.duration.value,
    items: [{ id: 'cmd', type: 'commandExecution', status: 'failed' }] });
  assert.equal(group.label.value, '用时 1 分钟 22 秒');
  assert.equal(group.failureCount.value, 1);
  assert.equal(group.expanded.value, false);
});

test('当前轮次追加文字不刷新已有工具分组，工具结果、顺序及失败状态仍及时更新', async t => {
  const command = { id: 'cmd', type: 'commandExecution', status: 'completed' };
  const answer = { id: 'reply', type: 'agentMessage', text: '已有正文' };
  const { app, props } = fixture(t, 'TurnView', { turn: { id: 'turn', status: 'inProgress', items: [command, answer] } });
  const original = app.blocks.value;
  let changes = 0;
  const stop = vue.watch(() => app.blocks.value[0].items, () => changes++);
  t.after(stop);
  for (let index = 0; index < 20; index++) {
    props.turn = { ...props.turn, items: [command, { ...answer, text: '已有正文' + index }] };
    await vue.nextTick();
  }
  assert.equal(changes, 0);
  assert.equal(app.blocks.value[0], original[0]);
  assert.equal(app.blocks.value[1].items[0].text, '已有正文19');
  const latest = app.blocks.value;
  props.turn = { ...props.turn, items: [...props.turn.items, { id: 'hidden', type: 'reasoning', summary: ['思考更新'] }] };
  await vue.nextTick();
  assert.equal(app.blocks.value, latest);
  const failed = { ...command, status: 'failed', exitCode: 1 };
  props.turn = { ...props.turn, status: 'failed', error: { message: '命令失败' }, items: [failed, answer] };
  await vue.nextTick();
  assert.equal(changes, 1);
  assert.equal(app.blocks.value[0].items[0], failed);
  assert.equal(app.failed.value, true);
  assert.equal(app.failureMessage.value, '命令失败');
  props.turn = { ...props.turn, error: { message: 'exceeded retry limit, last status: 429 Too Many Requests' } };
  assert.match(app.failureMessage.value, /请求受限（429）/);
  props.turn = { ...props.turn, error: '第 429 行命令失败' };
  assert.equal(app.failureMessage.value, '第 429 行命令失败');
  const changed = app.blocks.value[0];
  const user = { id: 'user', type: 'userMessage', content: [] };
  props.turn = { ...props.turn, items: [user, failed, answer] };
  assert.deepEqual(app.blocks.value.map(block => block.id), ['user', 'cmd', 'reply']);
  assert.equal(app.blocks.value[1], changed);
  props.turn = { ...props.turn, items: [user, answer] };
  assert.deepEqual(app.blocks.value.map(block => block.id), ['user', 'reply']);
  assert.deepEqual(original[0].items, [command]);
});
