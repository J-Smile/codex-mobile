import test from 'node:test';
import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { preview } from '../fixtures/markdown-preview.mjs';
import { previewFile } from '../../apps/mobile/src/features/conversation/preview/filePreview.ts';
import { flushPendingMarkdown, markdownStreamRenderDelay } from '../../apps/mobile/src/features/conversation/preview/markdownRenderThrottle.ts';
import { requestItem } from '../../apps/mobile/src/api.ts';
import { quoteKey, useConversationDisclosure, useConversationHistory, useConversationItemDetail } from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as subagentPresentation from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';

const compiled = Object.fromEntries(['ActivityGroup', 'ItemView', 'TurnView', 'FileChangeSummary', 'CollapseMotion'].map(name => {
  const directory = name === 'CollapseMotion' ? 'components' : 'features/conversation';
  const source = readFileSync(new URL('../../apps/mobile/src/' + directory + '/' + name + '.vue', import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const id = name + '-connection-test';
  const script = compileScript(descriptor, { id });
  const template = compileTemplate({
    id, filename: name + '.vue', source: descriptor.template.content,
    compilerOptions: { bindingMetadata: script.bindings, expressionPlugins: ['typescript'] },
  }).code;
  return [name, ts.transpileModule(script.content + '\n' + template, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText];
}));
const activityGroupSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/ActivityGroup.vue', import.meta.url), 'utf8');
const activityIconSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/ActivityIcon.vue', import.meta.url), 'utf8');

function loadView(t, component, {
  requestItem, copyText, runtime = vue, ResizeObserver = globalThis.ResizeObserver, useItemDetail = useConversationItemDetail, useDisclosure = () => vue.ref(),
}) {
  const previous = { matchMedia: globalThis.matchMedia, document: globalThis.document };
  globalThis.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => null });
  function load(name) {
    const module = { exports: {} };
    new Function('require', 'module', 'exports', 'ResizeObserver', compiled[name])(dependency, module, module.exports, ResizeObserver);
    return { ...module.exports.default, render: module.exports.render };
  }
  function dependency(name) {
    if (component === 'TurnView' && name === '../../components/CollapseMotion.vue') return { __esModule: true, default: load('CollapseMotion') };
    if (component === 'TurnView' || component === 'FileChangeSummary') {
      if (name === './SubagentActivity.vue') return { __esModule: true, default: 'subagent-activity' };
      if (name === './ActivityGroup.vue') return { __esModule: true, default: load('ActivityGroup') };
      if (name === './ItemView.vue') return { __esModule: true, default: load('ItemView') };
      if (name === './ActivityIcon.vue') return { __esModule: true, default: 'activity-icon' };
      if (name === '../../components/CollapseMotion.vue') return { __esModule: true, default: ({ open }, { slots }) => open ? slots.default() : null };
    }
    if (name === 'vue') return runtime;
    if (name === './itemPresentation') return presentation;
    if (name === './subagentPresentation') return subagentPresentation;
    if (name === './useConversationHistory') return {
      quoteKey,
      useConversationDisclosure: useDisclosure,
      useConversationItemDetail: useItemDetail,
    };
    if (name === './preview/filePreview') return { previewFile };
    if (name === './preview/MarkdownPreview.vue') return { __esModule: true, default: 'md-preview' };
    if (name === '@element-plus/icons-vue') return { CopyDocument: 'copy-icon', ArrowDown: 'down-icon' };
    if (name === '@lucide/vue') return { TextQuote: 'quote-icon' };
    if (name === './clipboard') return { copyText };
    if (name === '../../api') return { requestItem };
    return {};
  }
  t.after(() => { Object.assign(globalThis, previous); });
  return load(component);
}

function fixture(t, component, input, requestItem, copyText) {
  const runtime = { ...vue, useId: () => 'activity-test', onUnmounted: vue.onScopeDispose };
  const details = vue.shallowReactive(new Map());
  const view = loadView(t, component, {
    runtime, requestItem, copyText,
    useItemDetail: key => ({
      detail: vue.computed(() => details.get(key())?.item),
      version: vue.computed(() => details.get(key())?.version),
      save(item, version) { details.set(key(), { item, version }); },
    }),
  });
  function setup(values) {
    const scope = vue.effectScope();
    t.after(() => scope.stop());
    const props = (component === 'TurnView' ? vue.shallowReactive : vue.reactive)({ threadId: 'isolated-chat', theme: 'light', live: true, ...values });
    const app = scope.run(() => view.setup(props, { expose() {}, emit() {} }));
    const render = view.render && (() => view.render({}, [], props, vue.proxyRefs(app)));
    return { app, props, scope, render };
  }
  return { ...setup(input), setup };
}

function mockItemRequests(t) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    const { pathname, searchParams } = new URL(url, 'https://example.test');
    requests.push({
      pathname, itemId: searchParams.get('itemId'), version: searchParams.get('version'),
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

test('执行中的文件摘要按更正后的条目顺序展开，同路径新编辑不沿用已撤下的差异', async t => {
  const path = 'src/shared.ts';
  const edit = (id, additions, file = path) => ({
    id, type: 'fileChange', status: 'completed', changes: [{ path: file, additions, deletions: 1, diff: '+' + id }],
  });
  const turn = { id: 'live', status: 'inProgress' };
  const items = [edit('first', 2), edit('second', 3), edit('other', 1, 'src/other.ts')];
  const { app, props, render } = fixture(t, 'FileChangeSummary', { items, compact: true, turnId: turn.id });
  app.expandedFiles.add(path);
  function expandedItems() {
    const nodes = [render()];
    for (const node of nodes) if (Array.isArray(node?.children)) nodes.push(...node.children);
    return nodes.filter(node => node?.props?.item).map(({ key, props }) =>
      [key, props['change-path'], props.item.id, props.item.changes[0].diff]);
  }
  async function update(itemOrder, item) {
    const [next] = mergeStreamUpdate([{ ...turn, items: props.items }], {
      turns: [{ ...turn, itemOrder }], updates: item ? [{ turnId: turn.id, item }] : [],
    });
    props.items = next.items;
    await vue.nextTick();
  }

  const first = ['first', path, 'first', '+first'];
  const second = ['second', path, 'second', '+second'];
  assert.deepEqual(expandedItems(), [first, second]);
  const summary = app.files.value;
  await update(['first', 'second', 'other', 'answer'], { id: 'answer', type: 'agentMessage', text: '' });
  for (const [offset, text] of ['正', '文'].entries()) {
    const [next] = mergeStreamUpdate([{ ...turn, items: props.items }], {
      textAppends: [{ turnId: turn.id, itemId: 'answer', offset, text }],
    });
    props.items = next.items;
    assert.equal(app.files.value, summary, '连续追加正文时复用编辑摘要');
  }
  await update(['other', 'second', 'first']);
  assert.deepEqual(expandedItems(), [second, first]);
  assert.deepEqual(app.files.value.map(file => [file.path, file.additions, file.deletions]), [
    ['src/other.ts', 1, 1], [path, 5, 2],
  ]);
  await update(['other', 'second']);
  assert.deepEqual(expandedItems(), [second]);
  assert.deepEqual(app.counts.value, { additions: 4, deletions: 2 });
  await update(['other', 'second'], edit('second', 6));
  assert.deepEqual(app.counts.value, { additions: 7, deletions: 2 }, '同 ID 同路径换版仍重算增删');
  await update(['other', 'new'], edit('new', 7));
  assert.deepEqual(expandedItems(), [['new', path, 'new', '+new']]);
  assert.deepEqual(app.counts.value, { additions: 8, deletions: 2 });

  await update(['other']);
  assert.deepEqual(app.files.value.map(file => file.path), ['src/other.ts']);
  await update(['other', 'later'], edit('later', 4));
  assert.deepEqual(expandedItems(), [], '路径中断后再次出现应保持收起');
  app.expandedFiles.add(path);
  assert.deepEqual(expandedItems(), [['later', path, 'later', '+later']]);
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

test('活动组入口保留层级状态、失败说明和减弱动画下的可读文字', () => {
  assert.match(activityGroupSource, /<button[^>]*type="button"[^>]*:aria-label="toggleLabel"[^>]*:aria-describedby="failed && !running \? failureId : undefined"/s);
  assert.match(activityGroupSource, /:data-activity-state="activityState"/);
  assert.match(activityGroupSource, /function preventRepeatedEnter\(event: KeyboardEvent\)/);
  assert.match(activityGroupSource, /\.activity-title\.execution-sheen \{ animation: none; background: none; color: inherit;/);
  assert.match(activityIconSource, /class="activity-icon activity-icon-command"[^>]*focusable="false"/);
  assert.match(activityIconSource, /class="activity-icon activity-icon-connection"/);
});

// 桥接按码点截取预览，流式追加的偏移仍按完整前缀的 UTF-16 长度计算。
function messagePreview(text) {
  return [...text].slice(0, 2048).join('');
}

function deferredAnswer(version, full = '预览') {
  return { id: 'answer', type: 'agentMessage', text: messagePreview(full), detailsAvailable: true, detailVersion: version,
    deferredText: { version, length: full.length, tail: '' } };
}

function replyPreviewProps(render) {
  return render().children.find(node => node.type === 'md-preview').props;
}

function notifyReplyRendered(render) {
  const props = replyPreviewProps(render);
  assert.equal(typeof props.onRendered, 'function', 'Markdown 预览夹具必须保存排版完成回调');
  props.onRendered();
}

function bindReplyPreview(t, view) {
  const input = () => replyPreviewProps(view.render);
  const initial = input();
  const current = preview(t, initial['model-value'], { assistant: true, formatLinks: initial['format-links'] }, undefined,
    (name, ...args) => name === 'rendered' && input().onRendered?.(...args));
  view.scope.run(() => vue.watch(input, props => {
    Object.assign(current.props, {
      deferred: props.deferred, modelValue: props['model-value'], streaming: props.streaming, live: props.live,
    });
  }, { immediate: true }));
  return current;
}

function replyMarkdown(render) {
  const { 'model-value': text, deferred } = replyPreviewProps(render);
  return { text, deferred };
}

function historyTurn(t, items, readItem = requestItem, copyText) {
  const initialTurn = { id: 'older', status: 'completed', items };
  const measuring = new Set();
  let notify;
  const TurnView = loadView(t, 'TurnView', {
    requestItem: readItem, copyText, useDisclosure: useConversationDisclosure,
    ResizeObserver: class {
      constructor(callback) { notify = entry => callback([entry], this); }
      observe(element) { measuring.add(element); }
      unobserve(element) { measuring.delete(element); }
    },
  });
  const host = { children: [] };
  const elements = { 'md-preview': [], button: [], summary: [], pre: [] };
  const modelUpdates = [];
  // Vue 移除片段时从起始锚点逐个取下一个兄弟，直到结束锚点。
  function remove(node) {
    const siblings = node.parent.children;
    const index = siblings.indexOf(node);
    assert.notEqual(index, -1);
    siblings.splice(index, 1);
    node.parent = null;
  }
  const renderer = vue.createRenderer({
    createElement(type) {
      if (type === 'section') return {
        children: [],
        classList: { add() {}, remove() {} },
        style: {
          contentVisibility: '', containIntrinsicBlockSize: '',
          removeProperty(name) {
            if (name === 'content-visibility') this.contentVisibility = '';
            if (name === 'contain-intrinsic-block-size') this.containIntrinsicBlockSize = '';
          },
        },
      };
      const element = type === 'div' ? { contains: () => false, getBoundingClientRect() {}, closest: () => null } : {};
      element.children = [];
      elements[type]?.push(element);
      return element;
    },
    createText: text => ({ text }), createComment: () => ({}),
    setText(node, text) { node.text = text; },
    setElementText(element, value) {
      for (const child of element.children) child.parent = null;
      element.children.length = 0;
      element.text = value;
    },
    insert(node, parent, anchor) {
      if (node.parent) remove(node);
      const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
      assert.notEqual(index, -1);
      parent.children.splice(index, 0, node);
      node.parent = parent;
    },
    remove,
    parentNode: node => node.parent,
    nextSibling(node) {
      const siblings = node.parent.children;
      return siblings[siblings.indexOf(node) + 1] ?? null;
    },
    patchProp(element, key, _, value) {
      element[key] = value;
      if (key === 'model-value') modelUpdates.push(value);
    },
  });
  const previousWindow = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { history: { state: null } });
  const turnProps = vue.shallowRef(null);
  let history;
  const page = renderer.createApp({
    setup() {
      history = useConversationHistory({ capture: () => undefined, activate() {}, restoreDraft() {}, onLinkError: assert.fail });
      return () => turnProps.value && vue.h(TurnView, turnProps.value);
    },
  });
  t.after(() => {
    page.unmount();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    assert.equal(measuring.size, 0);
  });
  page.mount(host);
  function measure(height) {
    assert.equal(measuring.size, 1);
    const [target] = measuring;
    notify({ target, contentRect: { height } });
  }
  const render = async (live, layoutWidth = 402, turn = initialTurn) => {
    turnProps.value = { turn, threadId: 'history', live, theme: 'light', deferLayout: true, layoutWidth };
    await vue.nextTick();
    for (const preview of elements['md-preview']) {
      if (!preview.parent) continue;
      if (typeof preview.onRendered === 'function') preview.onRendered();
    }
    await vue.nextTick();
  };
  const unmount = async () => {
    turnProps.value = null;
    await vue.nextTick();
    for (const list of Object.values(elements)) list.length = 0;
    modelUpdates.length = 0;
    assert.equal(measuring.size, 0);
  };
  return {
    render, unmount, measure, measuring, previews: elements['md-preview'], elements, modelUpdates, initialTurn,
    loadedItem: history.loadedItem,
    retry: () => elements.button.find(button => button.parent && button.text === '重新读取完整消息'),
  };
}

test('已完成轮次延后布局时，长回复在测高前展示首段并各读一次，卸载取消尚未发出的读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const full = '正文'.repeat(3000);
  const version = `text:${Buffer.byteLength(full)}:shared`;
  // 最近十二轮之前的一轮，过程回复和最终回复的原文合计不到 36 KiB。
  const items = ['commentary', 'final_answer'].map(phase => ({ ...deferredAnswer(version, full), id: phase, phase }));
  const { render, unmount, measuring, previews } = historyTurn(t, items);
  const mount = async live => {
    await render(live);
    assert.equal(measuring.size, 1);
    assert.deepEqual(previews.map(node => node['model-value']), [messagePreview(full), messagePreview(full)]);
  };

  await mount(false);
  await unmount();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 0);
  await mount(false);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.itemId, entry.version]),
    items.map(item => ['/api/threads/history/item', item.id, version]));
  await unmount();
  await mount(true);
  t.mock.timers.tick(0);
  assert.equal(requests.length, 2, '重进时复用各自的在途请求');
  await requests[1].respond({ item: { id: items[1].id, type: 'agentMessage', text: full } });
  assert.deepEqual(previews.map(node => node['model-value']), [messagePreview(full), full]);
  await requests[0].respond({ item: { id: items[0].id, type: 'agentMessage', text: full } });
  assert.deepEqual(previews.map(node => node['model-value']), [full, full]);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
});

function setPageHidden(hidden) {
  document.hidden = hidden;
  document.dispatchEvent(new Event('visibilitychange'));
  return vue.nextTick();
}

test('上翻后已排队的历史长回复在后台读完，回前台和重新挂载复用同版全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const full = '历史正文'.repeat(1500);
  const item = deferredAnswer('text:history', full);
  const { render, previews, unmount } = historyTurn(t, [item]);
  await render(true);
  assert.equal(requests.length, 0);
  await setPageHidden(true);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.itemId, entry.version]),
    [['/api/threads/history/item', item.id, item.detailVersion]]);
  await requests[0].respond({ item: { id: item.id, type: item.type, text: full } });
  assert.equal(previews[0]['model-value'], full);

  await setPageHidden(false);
  await render(false);
  await render(true);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 1);
  await unmount();
  await render(true);
  assert.equal(previews[0]['model-value'], full);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 1);
});

test('历史长回复后台同版读取失败，回前台不重发，手动重试成功后页面才能取到全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const full = '历史正文'.repeat(1500);
  const item = deferredAnswer('text:retry', full);
  const { render, retry, loadedItem, modelUpdates } = historyTurn(t, [item]);
  await render(true);
  await setPageHidden(true);
  t.mock.timers.tick(0);
  assert.equal(requests.length, 1);
  await requests[0].respond({ message: '正文读取失败' }, 404);
  assert.equal(loadedItem('history', item), item);

  await setPageHidden(false);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 1);
  assert.equal(loadedItem('history', item), item);
  const button = retry();
  assert.ok(button, '回前台仍可手动重试');
  button.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  assert.equal(retry(), undefined, '重试在途不显示旧失败的重试按钮');
  const target = ['/api/threads/history/item', item.id, item.detailVersion];
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.itemId, entry.version]), [target, target]);
  assert.equal(loadedItem('history', item), item, '重试在途页面仍读到原摘要对象');
  assert.deepEqual(modelUpdates, [item.text]);

  await requests[1].respond({ item: { id: item.id, type: item.type, text: full } });
  t.mock.timers.tick(250);
  const loaded = loadedItem('history', item);
  assert.notEqual(loaded, item);
  assert.equal(loaded.text, full);
  assert.equal(loadedItem('other', item), item);
  assert.deepEqual(modelUpdates, [item.text, full]);
  assert.equal(retry(), undefined);
  assert.equal(requests.length, 2);
});

test('长回复手动重试在途时重进同版，新挂载共用请求，失败后可再重试并接住全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const readItem = t.mock.fn(requestItem);
  const full = '重进后的长回复'.repeat(1000);
  const item = deferredAnswer('text:reopen', full);
  const { render, unmount, initialTurn, retry, loadedItem, modelUpdates } = historyTurn(t, [item], readItem);
  await render(true);
  t.mock.timers.tick(0);
  await requests[0].respond({ message: '首读失败' }, 404);

  async function retryAndReopen() {
    const previous = readItem.mock.callCount();
    const button = retry();
    assert.ok(button, '当前挂载应提供手动重试');
    button.onClick();
    await vue.nextTick();
    t.mock.timers.tick(0);
    assert.equal(readItem.mock.callCount(), previous + 1, '卸载前手动重试已经发出');
    const pending = readItem.mock.calls[previous].result;
    await unmount();
    const turn = structuredClone(initialTurn);
    await render(true, 402, turn);
    t.mock.timers.tick(0);
    assert.equal(readItem.mock.callCount(), previous + 2);
    assert.equal(readItem.mock.calls[previous + 1].result, pending, '新实例复用同一在途 Promise');
    assert.equal(retry(), undefined);
    assert.equal(loadedItem('history', turn.items[0]), turn.items[0]);
    return turn.items[0];
  }

  const reopened = await retryAndReopen();
  assert.equal(requests.length, 2);
  await requests[1].respond({ message: '重试仍失败' }, 404);
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2, '新挂载收到失败后仍等用户重试');
  assert.equal(loadedItem('history', reopened), reopened);
  assert.deepEqual(modelUpdates, [item.text]);

  const current = await retryAndReopen();
  assert.equal(requests.length, 3);
  await requests[2].respond({ item: { id: item.id, type: item.type, text: full } });
  t.mock.timers.tick(250);
  const key = ['history', item.id, item.detailVersion];
  assert.deepEqual(readItem.mock.calls.map(call => call.arguments), [key, key, key, key, key]);
  assert.equal(loadedItem('history', current).text, full);
  assert.deepEqual(modelUpdates, [item.text, full]);
  assert.equal(retry(), undefined);
  assert.equal(requests.length, 3);
});

test('后台旧版返回后补读第二版，回前台等第二版超时后只读最终版', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const prefix = '正文'.repeat(3000);
  const item = deferredAnswer('text:first', prefix + '甲');
  const { app, props, render } = fixture(t, 'ItemView', { item, streaming: true }, requestItem);
  let turns = [{ id: 'turn', status: 'inProgress', items: [item] }];
  async function correct(version, suffix) {
    turns = mergeStreamUpdate(turns, {
      connection: 'live', updates: [{ turnId: 'turn', item: deferredAnswer(version, prefix + suffix) }],
    });
    props.item = turns[0].items[0];
    await vue.nextTick();
    t.mock.timers.tick(0);
  }

  t.mock.timers.tick(0);
  assert.equal(requests.length, 1);
  await setPageHidden(true);
  await correct('text:second', '乙');
  assert.equal(requests.length, 1);
  await requests[0].respond({ item: { text: prefix + '甲' } });
  assert.equal(app.detail.value, undefined);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.version), ['text:first', 'text:second']);

  await correct('text:third', '丙');
  await correct('text:latest', '丁');
  await setPageHidden(false);
  t.mock.timers.tick(34_999);
  assert.equal(requests.length, 2, '回前台不会绕过本条仍在途的旧版读取');
  assert.deepEqual(replyMarkdown(render), { text: messagePreview(prefix), deferred: false });
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(retryButton(render().children), undefined, '旧版超时不应让新版显示重试');
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.version), ['text:first', 'text:second', 'text:latest']);
  await requests[2].respond({ item: { text: prefix + '丁' } });
  t.mock.timers.tick(250);
  assert.deepEqual(replyMarkdown(render), { text: prefix + '丁', deferred: true });
  assert.equal(requests.length, 3);
});

test('历史长回复在宽度变化前后到齐，变宽时撤下旧占位，零高度继续等待且不重读', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const full = '旧轮正文'.repeat(1500);
  const version = `text:${Buffer.byteLength(full)}:shared`;
  const items = ['first', 'second'].map(id => ({ ...deferredAnswer(version, full), id }));
  const { render, measure, measuring, previews } = historyTurn(t, items);
  await render(false);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.itemId), ['first', 'second']);
  const [section] = measuring;
  measure(120);
  const { style } = section;
  assert.equal(measuring.size, 0);
  assert.equal(style.containIntrinsicBlockSize, 'auto 120px');
  await requests[0].respond({ item: { id: 'first', type: 'agentMessage', text: full } });
  assert.deepEqual(previews.map(node => node['model-value']), [full, messagePreview(full)]);
  assert.equal(measuring.size, 0);
  assert.equal(style.containIntrinsicBlockSize, 'auto 120px');
  assert.equal(style.contentVisibility, 'auto');

  function assertWaitingForHeight() {
    assert.ok(measuring.has(section));
    assert.equal(style.containIntrinsicBlockSize, '');
    assert.equal(style.contentVisibility, '');
  }
  await render(false, 874);
  assertWaitingForHeight();
  measure(0);
  assertWaitingForHeight();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 2, '宽度变化不重读已完成或仍在途的同版回复');
  await requests[1].respond({ item: { id: 'second', type: 'agentMessage', text: full } });
  assert.deepEqual(previews.map(node => node['model-value']), [full, full]);
  assertWaitingForHeight();
  measure(196);
  assert.equal(measuring.size, 0);
  assert.equal(style.containIntrinsicBlockSize, 'auto 196px');
  assert.equal(style.contentVisibility, 'auto');
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
});

test('运行组完成自动收起时暂停等待项换版读取，反向展开只取一次并保留在途结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress',
    receiverThreadIds: ['child'], detailsAvailable: true, detailVersion: 'v1',
  };
  const command = { id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'inProgress' };
  const finalWait = { ...wait, status: 'completed', detailVersion: 'v2' };
  const { render, initialTurn, elements, loadedItem } = historyTurn(t, [finalWait, { ...command, status: 'completed' }]);
  await render(true, 402, { ...initialTurn, status: 'inProgress', items: [wait, command] });
  elements.summary[0].onClick({ preventDefault() {} });
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[0].respond({ item: { ...wait, prompt: '执行中' } });

  await render(true);
  const toggle = elements.button.find(node => node.class === 'activity-toggle');
  assert.equal(toggle['aria-expanded'], false);
  assert.deepEqual(elements.summary.map(node => node['aria-expanded']), [true, false]);
  t.mock.timers.tick(50);
  assert.deepEqual(requests.map(entry => entry.version), ['v1'], '外组已收起，内卡仍挂载时不取终态');

  async function toggleGroup() {
    toggle.onClick();
    await vue.nextTick();
  }
  await toggleGroup();
  document.activeElement = toggle;
  assert.equal(keydown(toggle, { isComposing: true }), false);
  assert.equal(keydown(toggle, { keyCode: 229 }), false);
  assert.equal(keydown(toggle, { key: ' ' }), false);
  enter(toggle);
  await vue.nextTick();
  enter(toggle, true);
  await vue.nextTick();
  assert.equal(toggle['aria-expanded'], false, '按住 Enter 收起后不会反复展开');
  assert.equal(document.activeElement, toggle);
  t.mock.timers.tick(50);
  assert.equal(requests.length, 1, '反向展开后立即再收起会撤销排队的读取');
  enter(toggle);
  await vue.nextTick();
  assert.equal(toggle['aria-expanded'], true, '松开再按可以重新展开');
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.itemId, entry.version]), [['wait', 'v1'], ['wait', 'v2']]);
  await toggleGroup();
  await requests[1].respond({ item: { ...finalWait, prompt: '最终结果' } });
  assert.equal(loadedItem('history', finalWait).prompt, '最终结果');

  t.mock.timers.tick(320);
  await vue.nextTick();
  await toggleGroup();
  t.mock.timers.tick(250);
  assert.deepEqual(elements.summary.slice(2).map(node => node['aria-expanded']), [true, false], '退场结束后重挂仍保留内卡选择');
  assert.equal(requests.length, 2, '重挂复用退场期间收到的同版详情');
});

test('历史快照补文件数后保留已展开活动和长回复，同版不重读，换版只取变化的详情', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const command = { id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'completed', detailsAvailable: true, detailVersion: 'history:5' };
  const prefix = '历史正文'.repeat(1500);
  const full = prefix + '甲';
  const version = 'text:' + Buffer.byteLength(full) + ':first';
  const { render, initialTurn, elements, modelUpdates } = historyTurn(t, [
    command, { ...command, id: 'closed', detailVersion: 'history:8' }, deferredAnswer(version, full),
  ]);
  await render(false);
  t.mock.timers.tick(0);
  const toggles = () => elements.button.filter(node => node.class === 'activity-toggle');
  enter(toggles()[0]);
  await vue.nextTick();
  enter(toggles()[0], true);
  await vue.nextTick();
  assert.equal(toggles()[0]['aria-expanded'], true, '按住 Enter 展开后仍可选择组内工具');
  elements.summary[0].onClick({ preventDefault() {} });
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.itemId, entry.version]), [['answer', version], ['cmd', 'history:5']]);
  await requests[0].respond({ item: { id: 'answer', type: 'agentMessage', text: full } });
  await requests[1].respond({ item: { ...command, aggregatedOutput: '原输出' } });

  // 按创建次数核对控件，重新挂载后再展开也会多出一组。
  function checkActivity(output) {
    assert.deepEqual(toggles().map(node => node['aria-expanded']), [true]);
    assert.deepEqual(elements.summary.map(node => node['aria-expanded']), [true, false]);
    const current = elements.pre.findLast(node => node.class === 'command-output');
    assert.equal(current.text, output);
    return current;
  }
  checkActivity('原输出');
  // 文件数保存在页面，轮次组件只收到重新反序列化的轮次和条目。
  await render(false, 402, structuredClone(initialTurn));
  t.mock.timers.tick(250);
  checkActivity('原输出');
  assert.equal(requests.length, 2);
  assert.deepEqual(modelUpdates, [messagePreview(full), full]);

  const corrected = structuredClone(initialTurn);
  const next = prefix + '乙';
  corrected.items[2] = deferredAnswer('text:' + Buffer.byteLength(next) + ':corrected', next);
  await render(false, 402, corrected);
  t.mock.timers.tick(0);
  assert.equal(modelUpdates.at(-1), messagePreview(next));
  assert.equal(requests[2].version, corrected.items[2].detailVersion);
  await requests[2].respond({ item: { id: 'answer', type: 'agentMessage', text: next } });
  assert.equal(modelUpdates.at(-1), next);
  const previousOutput = checkActivity('原输出');

  const revised = structuredClone(corrected);
  revised.items[0].detailVersion = 'history:6';
  await render(false, 402, revised);
  assert.equal(previousOutput.parent, null, '换版等待读取时应移除旧命令输出');
  t.mock.timers.tick(0);
  assert.equal(requests[3].version, 'history:6');
  await requests[3].respond({ item: { ...revised.items[0], aggregatedOutput: '新输出' } });
  t.mock.timers.tick(250);
  checkActivity('新输出');
  assert.deepEqual(requests.map(entry => entry.itemId), ['answer', 'cmd', 'answer', 'cmd']);
  assert.deepEqual(modelUpdates, [messagePreview(full), full, messagePreview(next), next]);
});

test('长正文自动读取全文，追加不重取，迟到更正版本和切聊天回执被丢弃', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const { app, props, render } = fixture(t, 'ItemView', { item: deferredAnswer('v1'), streaming: true },
    (...args) => new Promise(resolve => pending.push({ args, resolve })));
  const settle = async () => { await Promise.resolve(); await vue.nextTick(); };
  t.mock.timers.tick(0);
  assert.equal(pending.length, 1);
  props.item.deferredText.tail = '🙂';
  pending[0].resolve({ id: 'answer', type: 'agentMessage', text: '完整正文' });
  await settle();
  assert.equal(app.displayText.value, '完整正文🙂');
  assert.deepEqual(replyMarkdown(render), { text: '完整正文🙂', deferred: true });
  t.mock.timers.tick(1000);
  assert.equal(pending.length, 1);
  props.item = deferredAnswer('v2');
  await settle();
  assert.deepEqual(replyMarkdown(render), { text: '预览', deferred: false }, '换版预览不应等待旧全文的排版窗口');
  t.mock.timers.tick(0);
  props.item = deferredAnswer('v3');
  await settle();
  pending[1].resolve({ id: 'answer', type: 'agentMessage', text: '旧更正' });
  await settle();
  assert.equal(app.displayText.value, '预览');
  assert.deepEqual(replyMarkdown(render), { text: '预览', deferred: false });
  t.mock.timers.tick(0);
  assert.equal(pending[2].args[2], 'v3');
  props.threadId = 'another';
  props.item = { id: 'answer', type: 'agentMessage', text: '新聊天' };
  pending[2].resolve({ id: 'answer', type: 'agentMessage', text: '上个聊天' });
  await settle();
  assert.equal(app.displayText.value, '新聊天');
});

test('长回复尾段并入新版前缀，旧读取迟到不回退，新版读取前后的追加各保留一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const preview = '甲'.repeat(2047) + '🙂';
  const first = preview + '乙'.repeat(3952);
  const tail = '🙂'.repeat(32768);
  assert.equal(Buffer.byteLength(tail), 128 * 1024);
  const second = first + tail + '越界';
  const item = deferredAnswer('text:first', first);
  const { app, props } = fixture(t, 'ItemView', { item, streaming: true }, requestItem);
  let turns = [{ id: 'turn', status: 'inProgress', items: [item] }];
  function update(change) {
    turns = mergeStreamUpdate(turns, { connection: 'live', ...change });
    props.item = turns[0].items[0];
    return vue.nextTick();
  }

  t.mock.timers.tick(0);
  await update({ textAppends: [{ turnId: 'turn', itemId: 'answer', offset: first.length, text: tail }] });
  assert.equal(props.item.deferredText.tail, tail);
  await update({ updates: [{ turnId: 'turn', item: deferredAnswer('text:second', second) }] });
  await requests[0].respond({ item: { text: first } });
  assert.equal(app.detail.value, undefined, '已过期的首读结果不写入当前详情缓存');
  assert.equal(app.displayText.value, preview);
  assert.equal(app.detailReady.value, false);
  t.mock.timers.tick(0);
  const suffix = '新版🙂';
  await update({ textAppends: [{ turnId: 'turn', itemId: 'answer', offset: second.length, text: suffix }] });
  await requests[1].respond({ item: { text: second } });
  assert.equal(app.displayText.value, second + suffix);
  await update({ textAppends: [{ turnId: 'turn', itemId: 'answer', offset: second.length + suffix.length, text: '结束' }] });
  t.mock.timers.tick(250);
  assert.equal(app.displayText.value, second + suffix + '结束');
  assert.deepEqual(requests.map(entry => entry.version), ['text:first', 'text:second']);
});

test('重进同一聊天已读到更正版长回复，卸载前的旧版迟到成功不覆盖缓存或触发补读', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const prefix = '共'.repeat(6000);
  const old = prefix + '旧版';
  const edited = prefix + '更正';
  const first = fixture(t, 'ItemView', { item: deferredAnswer('text:old', old) }, requestItem);
  t.mock.timers.tick(0);
  first.scope.stop();

  const item = deferredAnswer('text:edited', edited);
  item.deferredText.tail = '重进时的尾段';
  const current = first.setup({ item, streaming: true });
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.version), ['text:old', 'text:edited']);
  await requests[1].respond({ item: { text: edited } });
  const expected = { text: edited + item.deferredText.tail, deferred: true };
  assert.deepEqual(replyMarkdown(current.render), expected);
  await requests[0].respond({ item: { text: old } });
  assert.deepEqual(replyMarkdown(current.render), expected);
  current.scope.stop();

  const reopened = first.setup({ item: { ...item, deferredText: { ...item.deferredText, tail: '最终尾段' } } });
  assert.deepEqual(replyMarkdown(reopened.render), { text: edited + '最终尾段', deferred: true });
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2, '再进同版时直接复用已读前缀并按当前快照拼接尾段');
});

test('长计划整条更新时复用同版前缀，改写和撤回尾段不残留旧步骤', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const full = '计划正文'.repeat(1500);
  const plan = { ...deferredAnswer('text:plan', full), id: 'steps', type: 'plan' };
  const view = fixture(t, 'ItemView', { item: plan, streaming: true }, requestItem);
  t.mock.timers.tick(0);
  await requests[0].respond({ item: { id: plan.id, type: plan.type, text: full } });
  const current = bindReplyPreview(t, view);
  const rendered = () => current.render().props['model-value'];

  let turns = [{ id: 'turn', status: 'inProgress', items: [plan] }];
  async function updateSteps(tail) {
    const item = { ...plan, deferredText: { ...plan.deferredText, tail } };
    turns = mergeStreamUpdate(turns, { connection: 'live', updates: [{ turnId: 'turn', item }] });
    view.props.item = turns[0].items[0];
    await vue.nextTick();
    assert.equal(view.app.displayText.value, full + tail);
    assert.deepEqual(replyMarkdown(view.render), { text: full + tail, deferred: true });
  }

  await updateSteps('\n1. 旧步骤');
  t.mock.timers.tick(40);
  await updateSteps('\n1. 修改后的步骤🙂');
  assert.equal(rendered(), full);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 1);
  await updateSteps('');
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  const latest = '\n1. 重新安排';
  await updateSteps(latest);
  t.mock.timers.tick(markdownStreamRenderDelay - 1);
  assert.equal(rendered(), full, '已撤回的旧窗口不能提前交付新步骤');
  t.mock.timers.tick(1);
  assert.equal(rendered(), full + latest);
  await updateSteps('');
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.equal(rendered(), full);
  assert.deepEqual(requests.map(entry => entry.version), ['text:plan']);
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

function retryButton(children) {
  return children.find(node => node.type === 'button' && node.children === '重新读取完整消息');
}

test('同一聊天的两条同版长回复各自追加，逆序返回和单条重试不影响另一条全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const prefix = '共同前缀'.repeat(1500);
  const preview = prefix.slice(0, 2048);
  const version = `text:${Buffer.byteLength(prefix)}:shared`;
  const items = ['first', 'second'].map(id => ({ ...deferredAnswer(version, prefix), id }));
  const first = fixture(t, 'ItemView', { item: items[0], streaming: true }, requestItem);
  const second = first.setup({ item: items[1], streaming: true });
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.pathname, entry.itemId]), [
    ['/api/threads/isolated-chat/item', 'first'], ['/api/threads/isolated-chat/item', 'second'],
  ]);

  const [turn] = mergeStreamUpdate([{ id: 'turn', status: 'inProgress', items }], {
    connection: 'live', textAppends: [
      { turnId: 'turn', itemId: 'second', offset: prefix.length, text: '乙🙂' },
      { turnId: 'turn', itemId: 'first', offset: prefix.length, text: '甲' },
    ],
  });
  first.props.item = turn.items[0];
  second.props.item = turn.items[1];
  await vue.nextTick();
  await requests[1].respond({ item: { id: 'second', type: 'agentMessage', text: prefix } });
  const secondFull = { text: prefix + '乙🙂', deferred: true };
  assert.deepEqual(replyMarkdown(second.render), secondFull);
  assert.deepEqual(replyMarkdown(first.render), { text: preview, deferred: false });

  await requests[0].respond({ message: '首条读取失败' }, 404);
  assert.equal(first.app.detailError.value, '首条读取失败');
  assert.deepEqual(replyMarkdown(first.render), { text: preview, deferred: false });
  assert.equal(retryButton(second.render().children), undefined);
  assert.deepEqual(replyMarkdown(second.render), secondFull);
  retryButton(first.render().children).props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => entry.itemId), ['first', 'second', 'first']);
  assert.deepEqual(replyMarkdown(second.render), secondFull);
  await requests[2].respond({ item: { id: 'first', type: 'agentMessage', text: prefix } });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(entry => entry.version), [version, version, version]);
  assert.equal(retryButton(first.render().children), undefined);
  assert.deepEqual(replyMarkdown(first.render), { text: prefix + '甲', deferred: true });
  assert.deepEqual(replyMarkdown(second.render), secondFull);
  assert.equal(second.app.detail.value.id, 'second');
});

function replyAction(render, label) {
  return render().children.flatMap(node => node.children)
    .find(node => node?.props?.['aria-label'] === label);
}

test('长回复只给实际排版的内容转换链接，查找和回前台取最新尾段，复制保留原链接', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const copied = [];
  const full = '正文'.repeat(3000) + '[来源](codex://threads/origin)';
  const formatted = '正文'.repeat(3000) + '[来源](/?thread=origin)';
  const item = deferredAnswer('text:links', full);
  const view = fixture(t, 'ItemView', { item, streaming: true }, requestItem, async text => copied.push(text));
  t.mock.timers.tick(0);
  await requests[0].respond({ item: { text: full } });
  const links = t.mock.method(view.app, 'markdown');
  const current = bindReplyPreview(t, view);
  const rendered = () => current.render().props['model-value'];
  async function update(tail) {
    view.props.item = { ...item, deferredText: { ...item.deferredText, tail } };
    await vue.nextTick();
  }

  assert.equal(rendered(), formatted);
  await update('甲');
  await update('甲乙');
  assert.equal(links.mock.callCount(), 1);
  flushPendingMarkdown();
  assert.equal(rendered(), formatted + '甲乙');
  assert.equal(links.mock.callCount(), 2);

  document.hidden = true;
  await update('甲乙丙');
  await update('甲乙丙丁');
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.equal(rendered(), formatted + '甲乙');
  assert.equal(links.mock.callCount(), 2);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(rendered(), formatted + '甲乙丙丁');
  view.props.streaming = false;
  await vue.nextTick();
  notifyReplyRendered(view.render);
  await replyAction(view.render, '复制回复').props.onClick();
  assert.deepEqual(copied, [full + '甲乙丙丁']);
  assert.equal(links.mock.callCount(), 3);
});

test('长回复在排版窗口内结束时立即复制最新尾段，不补读或提前刷新另一条回复', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const copied = [];
  const full = '正文'.repeat(3000);
  const item = deferredAnswer('text:copy', full);
  const view = fixture(t, 'ItemView', { item, streaming: true }, requestItem, async text => copied.push(text));
  t.mock.timers.tick(0);
  await requests[0].respond({ item: { text: full } });

  const current = bindReplyPreview(t, view);
  const other = preview(t, '另一条', { assistant: true, deferred: true, streaming: true, live: true });
  const tail = '同版追加🙂';
  view.props.item = mergeStreamUpdate([{ id: 'turn', status: 'inProgress', items: [item] }], {
    connection: 'live', textAppends: [{ turnId: 'turn', itemId: item.id, offset: full.length, text: tail }],
  })[0].items[0];
  other.props.modelValue += '甲';
  await vue.nextTick();
  const elapsed = 40;
  t.mock.timers.tick(elapsed);
  assert.equal(replyPreviewProps(view.render)['model-value'], full + tail);
  assert.equal(current.render().props['model-value'], full);
  assert.equal(replyAction(view.render, '复制回复'), undefined);

  view.props.streaming = false;
  await vue.nextTick();
  assert.equal(current.render().props['model-value'], full + tail);
  notifyReplyRendered(view.render);
  await replyAction(view.render, '复制回复').props.onClick();
  assert.deepEqual(copied, [full + tail]);
  assert.equal(view.app.copied.value, true);
  other.props.modelValue += '乙';
  t.mock.timers.tick(markdownStreamRenderDelay - elapsed - 1);
  assert.equal(other.render().props['model-value'], '另一条');
  t.mock.timers.tick(1);
  assert.equal(other.render().props['model-value'], '另一条甲乙');
  assert.equal(current.render().props['model-value'], full + tail);
  assert.equal(requests.length, 1);
});

test('长正文重试中换版只补读新版，同版追加不自动重试，手动重试后排版和复制保留跨段引用', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const { app, props, render } = fixture(t, 'ItemView', { item: deferredAnswer('v1'), streaming: true }, requestItem);
  const copied = [];
  app.copy = value => copied.push(value);
  const preview = '新'.repeat(2040);
  const body = '正文'.repeat(2000);
  // 预览截在第一处引用中，第二处引用由追加尾段补齐。
  const full = preview + '\uE200cite\uE202turn1view0\uE201' + body + '\uE200cite\uE202turn2';
  const tail = 'view0\uE202turn3view1\uE201🙂';
  const expected = preview + '〔1 处网页引用〕' + body + '〔2 处网页引用〕🙂';
  t.mock.timers.tick(0);
  await requests[0].respond({ message: '首次失败' }, 404);
  assert.equal(app.detailError.value, '首次失败');
  retryButton(render().children).props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  props.item = deferredAnswer('v2', full);
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2);
  await requests[1].respond({ message: '旧重试失败' }, 404);
  assert.equal(app.detailError.value, '');
  assert.equal(app.displayText.value, preview);
  t.mock.timers.tick(0);
  assert.equal(requests[2]?.version, 'v2');
  await requests[2].respond({ message: '新版失败' }, 404);
  assert.equal(app.detailError.value, '新版失败');
  const turns = [{ id: 'turn', status: 'inProgress', items: [props.item] }];
  props.item = mergeStreamUpdate(turns, {
    connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: props.item.deferredText.length, text: tail }],
  })[0].items[0];
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(requests.length, 3, '流式尾段不改变详情版本');
  assert.equal(app.detailError.value, '新版失败');
  retryButton(render().children).props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(replyAction(render, '复制回复'), undefined);
  props.streaming = false;
  await vue.nextTick();
  assert.equal(replyAction(render, '复制回复'), undefined, '结束流式后仍需等待本次排版完成');
  notifyReplyRendered(render);
  assert.ok(replyAction(render, '复制回复'), '排版完成后才能复制当前预览');
  assert.deepEqual(replyMarkdown(render), { text: preview, deferred: false });
  replyAction(render, '复制回复').props.onClick();
  assert.deepEqual(copied, [preview]);
  await requests[3].respond({ item: { text: full } });
  t.mock.timers.tick(250);
  assert.deepEqual(requests.map(entry => entry.version), ['v1', 'v1', 'v2', 'v2']);
  assert.equal(app.displayText.value, expected);
  assert.deepEqual(replyMarkdown(render), { text: expected, deferred: true });
  assert.equal(retryButton(render().children), undefined);
  await vue.nextTick();
  assert.equal(replyAction(render, '复制回复'), undefined, '全文变化后要等待重新排版');
  notifyReplyRendered(render);
  assert.ok(replyAction(render, '复制回复'), '全文排版完成后才能复制最新正文');
  replyAction(render, '复制回复').props.onClick();
  assert.deepEqual(copied, [preview, expected]);
  assert.equal(app.detailError.value, '');
});

test('长回复重试时引用当前预览，全文返回不追加引用，再次点击只取本条选区或最新全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const quotes = [];
  const app = vue.createSSRApp({}).provide(quoteKey, (...args) => {
    quotes.push(args);
    return true;
  });
  const prefix = '预'.repeat(2048);
  const full = prefix + '正'.repeat(4000) + '末尾🙂';
  const item = deferredAnswer('text:quote', full);
  const { render, setup } = app.runWithContext(() => fixture(t, 'ItemView', { item }, requestItem));
  const previous = globalThis.window;
  let selection = null;
  globalThis.window = { getSelection: () => selection };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const textNode = {};
  const article = { contains: node => node === textNode };
  const event = { currentTarget: { closest: selector => selector === 'article' ? article : null } };
  const quote = () => replyAction(render, '引用到草稿').props.onClick(event);

  t.mock.timers.tick(0);
  await requests[0].respond({ message: '未读到全文' }, 404);
  retryButton(render().children).props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(replyAction(render, '引用到草稿'), undefined, '重试中的正文尚未排版时不能引用');
  notifyReplyRendered(render);
  assert.ok(replyAction(render, '引用到草稿'), '排版完成后才能引用当前预览');
  quote();
  assert.deepEqual(quotes, [['isolated-chat', 'answer', '回复', prefix]]);
  await requests[1].respond({ item: { text: full } });
  assert.equal(quotes.length, 1, '补齐详情不能再次向草稿投递');
  await vue.nextTick();
  assert.equal(replyAction(render, '引用到草稿'), undefined, '正文变化后要等待重新排版');
  notifyReplyRendered(render);
  assert.ok(replyAction(render, '引用到草稿'));

  selection = { isCollapsed: false, anchorNode: textNode, focusNode: textNode, toString: () => '  末尾🙂  ' };
  quote();
  assert.deepEqual(quotes[1], ['isolated-chat', 'answer', '回复', '末尾🙂']);
  selection.focusNode = {};
  quote();
  assert.deepEqual(quotes[2], ['isolated-chat', 'answer', '回复', full], '跨消息的选区不能带入本条引用');

  const user = app.runWithContext(() => setup({ item: userMessage('问题') }));
  selection.focusNode = textNode;
  for (const [button, id, label] of [
    [replyAction(render, '引用到草稿').props, 'answer', '回复'],
    [userBubble(user).quote.props, 'user', '消息'],
  ]) {
    assert.equal(keydown(button, { isComposing: true }), false);
    assert.equal(keydown(button, { keyCode: 229 }), false);
    assert.equal(keydown(button, { key: ' ' }), false);
    const before = quotes.length;
    for (const repeat of [false, true, true, false]) {
      const prevented = keydown(button, { repeat });
      assert.equal(prevented, repeat);
      if (!prevented) button.onClick(event);
    }
    const expected = ['isolated-chat', id, label, '末尾🙂'];
    assert.deepEqual(quotes.slice(before), [expected, expected]);
  }
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(request => request.version), ['text:quote', 'text:quote']);
});

function userMessage(text, supplement = '补充说明') {
  return { id: 'user', type: 'userMessage', content: [{ type: 'text', text }, { type: 'inputText', text: supplement }] };
}

function deferredMessage(detailVersion, text, supplement) {
  const message = userMessage(text, supplement);
  for (const part of message.content) part.text = messagePreview(part.text);
  return { ...message, deferredBody: true, detailsAvailable: true, detailVersion };
}

function userBubble(view) {
  const children = view.render().children[0].children;
  const nodes = children.flatMap(node => node.children);
  const preview = nodes.find(node => node?.type === 'md-preview' && node.props.id === 'user-' + view.props.item.id);
  return {
    text: preview?.props['model-value'],
    answers: nodes.filter(node => node?.props?.class === 'question-reply').map(row => {
      const [question, answer] = row.children;
      return {
        question: question.type === 'blockquote' ? question.children : undefined,
        id: answer.props.id,
        answer: answer.props['model-value'],
      };
    }),
    copy: nodes.find(node => node?.props?.['aria-label'] === '复制消息'),
    quote: nodes.find(node => node?.props?.['aria-label'] === '引用到草稿'),
    retry: retryButton(children),
  };
}

for (const [label, prefix, preview, complete] of [
  ['长回复', 'text:18000', deferredAnswer, text => ({ id: 'answer', type: 'agentMessage', text })],
  ['用户长消息', 'body', deferredMessage, userMessage],
]) {
  test(label + '首读中改短，旧版 409 不留下错误或重试，恢复长正文只读取新版一次', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const requests = mockItemRequests(t);
    const first = preview(prefix + ':old', '旧'.repeat(6000));
    const view = fixture(t, 'ItemView', { item: first, streaming: true }, requestItem);
    let turns = [{ id: 'turn', status: 'inProgress', items: [first] }];
    function replaceItem(item) {
      turns = mergeStreamUpdate(turns, { connection: 'live', updates: [{ turnId: 'turn', item }] });
      view.props.item = turns[0].items[0];
      return vue.nextTick();
    }
    function checkContent(text, deferred) {
      assert.equal(view.app.detailError.value, '');
      if (first.type === 'agentMessage') {
        assert.deepEqual(replyMarkdown(view.render), { text, deferred });
        assert.equal(retryButton(view.render().children), undefined);
      } else {
        const bubble = userBubble(view);
        assert.equal(bubble.text, text + '\n补充说明');
        assert.equal(bubble.retry, undefined);
      }
    }

    t.mock.timers.tick(0);
    assert.deepEqual(requests.map(entry => entry.version), [first.detailVersion]);
    await replaceItem(complete('更正后的短正文'));
    checkContent('更正后的短正文', false);
    const message = first.type === 'agentMessage' ? '正文已更正，正在读取最新版本。' : '消息已更正，正在读取最新版本。';
    await requests[0].respond({ message }, 409);
    t.mock.timers.tick(250);
    checkContent('更正后的短正文', false);
    assert.equal(requests.length, 1);

    const full = '新'.repeat(6000);
    const latest = preview(prefix + ':new', full);
    await replaceItem(latest);
    t.mock.timers.tick(0);
    checkContent(messagePreview(full), false);
    assert.deepEqual(requests.map(entry => entry.version), [first.detailVersion, latest.detailVersion]);
    await requests[1].respond({ item: complete(full) });
    t.mock.timers.tick(250);
    checkContent(full, true);
    assert.equal(requests.length, 2);
  });
}

test('多段用户消息总量超限但预览完整，重试成功清除错误且同文只交付一次排版输入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const content = ['甲', '乙', '丙'].map((word, index) => ({
    type: index === 1 ? 'inputText' : 'text', text: word.repeat(2048),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(content)) > 16 * 1024);
  const full = { id: 'user', type: 'userMessage', content };
  const item = { ...full, deferredBody: true, detailsAvailable: true, detailVersion: 'body:parts' };
  const text = content.map(part => part.text).join('\n');
  const view = fixture(t, 'ItemView', { item }, requestItem);
  const inputs = [];
  view.scope.run(() => vue.watch(() => userBubble(view).text, value => inputs.push(value), { immediate: true }));

  t.mock.timers.tick(0);
  await requests[0].respond({ message: '正文暂未保存' }, 404);
  view.props.item = structuredClone(item);
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(requests.length, 1);
  assert.equal(view.app.detailError.value, '正文暂未保存');
  assert.equal(view.app.detailReady.value, false);
  assert.equal(userBubble(view).text, text);
  const article = { focus: t.mock.fn() };
  assert.equal(view.render().props.tabindex, -1);
  view.app.retryButton.value = { closest: selector => selector === 'article' ? article : null };
  document.activeElement = view.app.retryButton.value;
  userBubble(view).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(article.focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
  assert.equal(userBubble(view).retry, undefined);
  await requests[1].respond({ item: full });
  view.props.item = structuredClone(item);
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(view.app.detailReady.value, true);
  assert.equal(view.app.detailError.value, '');
  assert.equal(userBubble(view).retry, undefined);
  assert.equal(view.app.userCopy.value, text);
  assert.deepEqual(requests.map(entry => entry.version), ['body:parts', 'body:parts']);
  assert.deepEqual(inputs, [text]);
});

test('多段问答重试成功后撤下截断原文，按原顺序排版和复制两段问答', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const first = { question: '如何复现？', answer: '第一步'.repeat(2000) + '\n第一段末尾' };
  const second = { question: '在哪台设备？', answer: '手机' };
  const parts = [first, second].map(entry =>
    '<send_user_message_question_reply>\n' + JSON.stringify([entry]) + '\n</send_user_message_question_reply>');
  const full = userMessage(...parts);
  assert.ok(Buffer.byteLength(JSON.stringify(full.content)) > 16 * 1024);
  const item = deferredMessage('body:answers', ...parts);
  const preview = parts[0].slice(0, 2048);
  const view = fixture(t, 'ItemView', { item }, requestItem);
  const copied = [];
  view.app.copy = value => copied.push(value);
  const bubble = vue.computed(() => userBubble(view));
  const inputs = [];
  view.scope.run(() => vue.watch([
    () => bubble.value.text, () => bubble.value.answers[0]?.answer, () => bubble.value.answers[1]?.answer,
  ], values => inputs.push(values), { immediate: true }));

  t.mock.timers.tick(0);
  await requests[0].respond({ message: '正文暂未保存' }, 404);
  assert.equal(view.app.detailError.value, '正文暂未保存');
  assert.equal(bubble.value.text, preview);
  assert.deepEqual(bubble.value.answers, [{ ...second, id: 'answer-user-0' }]);
  bubble.value.copy.props.onClick();
  assert.deepEqual(copied, [preview + '\n在哪台设备？\n手机']);

  bubble.value.retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(bubble.value.retry, undefined);
  await requests[1].respond({ item: full });
  view.props.item = structuredClone(item);
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.equal(view.app.detailReady.value, true);
  assert.equal(view.app.detailError.value, '');
  assert.equal(bubble.value.retry, undefined);
  assert.equal(bubble.value.text, undefined);
  assert.deepEqual(bubble.value.answers, [{ ...first, id: 'answer-user-0' }, { ...second, id: 'answer-user-1' }]);
  bubble.value.copy.props.onClick();
  assert.equal(copied[1], '如何复现？\n' + first.answer + '\n在哪台设备？\n手机');
  assert.deepEqual(inputs, [[preview, second.answer, undefined], [undefined, first.answer, second.answer]]);
  assert.deepEqual(requests.map(request => request.version), ['body:answers', 'body:answers']);
});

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

  const excerpt = '新'.repeat(2047) + '🙂';
  const full = excerpt + '正文'.repeat(2000) + '🙂';
  const preview = excerpt + '\n补充说明';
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

test('回到已读的用户长消息立即撤下其他版本的重试入口，迟到的成功不替换当前全文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const prefix = '同'.repeat(6000);
  const original = deferredMessage('body:original', prefix + '原文');
  const edited = deferredMessage('body:edited', prefix + '更正');
  const view = fixture(t, 'ItemView', { item: original }, requestItem);
  async function show(item) {
    view.props.item = item;
    await vue.nextTick();
    t.mock.timers.tick(0);
  }
  t.mock.timers.tick(0);
  await requests[0].respond({ item: userMessage(prefix + '原文') });
  await show(edited);
  await requests[1].respond({ message: '更正尚未保存' }, 404);
  assert.ok(userBubble(view).retry);
  await show(original);
  assert.equal(view.app.detailError.value, '');
  assert.equal(userBubble(view).retry, undefined);
  assert.equal(userBubble(view).text, prefix + '原文\n补充说明');
  assert.equal(requests.length, 2, '返回同一已读版本无需重新拉取');

  await show(edited);
  assert.equal(userBubble(view).text, prefix.slice(0, 2048) + '\n补充说明');
  await show(original);
  await requests[2].respond({ item: userMessage(prefix + '更正') });
  t.mock.timers.tick(250);
  assert.equal(userBubble(view).text, prefix + '原文\n补充说明');
  assert.equal(view.app.userCopy.value, prefix + '原文\n补充说明');
  assert.deepEqual(requests.map(entry => entry.version), ['body:original', 'body:edited', 'body:edited']);
});

test('清空聊天不发起空编号读取，重进原聊天复用在途请求，只有新实例显示超时和重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const reply = { question: '如何复现？', answer: '复现步骤'.repeat(2000) + '回答末尾' };
  const full = '<send_user_message_question_reply>\n' + JSON.stringify([reply]) + '\n</send_user_message_question_reply>\n附注';
  const item = deferredMessage('body:1', full);
  const first = fixture(t, 'ItemView', { threadId: 'A', item }, requestItem);
  t.mock.timers.tick(0);
  first.scope.stop();
  const hidden = first.setup({ threadId: '', item, live: false });
  t.mock.timers.tick(34_999);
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
  assert.equal(userBubble(reopened).retry, undefined);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(first.app.detailError.value, '');
  assert.equal(hidden.app.detailError.value, '');
  t.mock.timers.tick(250);
  assert.equal(requests.length, 2, '共用的首读超时后等待手动重试');
  assert.match(reopened.app.detailError.value, /请求超时/);
  assert.equal(userBubble(reopened).text, full.slice(0, 2048) + '\n补充说明');
  assert.deepEqual(reopened.app.userReply.value.answers, [], 'A 的预览不应沿用 B 已解析的问答');
  userBubble(reopened).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[2].respond({ message: '正文暂未保存' }, 404);
  assert.equal(reopened.app.detailError.value, '正文暂未保存');
  userBubble(reopened).retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await requests[3].respond({ item: userMessage(full) });
  assert.equal(reopened.app.detailError.value, '');
  assert.deepEqual(reopened.app.userReply.value.answers, [reply]);
  assert.equal(userBubble(reopened).text, '附注\n补充说明');
  assert.equal(reopened.app.userCopy.value, reply.question + '\n' + reply.answer + '\n\n附注\n补充说明');
  assert.equal(userBubble(reopened).retry, undefined);
  assert.deepEqual(requests.map(entry => entry.pathname), [
    '/api/threads/A/item', '/api/threads/B/item', '/api/threads/A/item', '/api/threads/A/item',
  ]);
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

test('同一编辑多行共用路径查找，摘要取首项，详情按原顺序保留同路径各段', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paths = Array.from({ length: 19 }, (_, i) => 'src/' + i + '.ts');
  let summaryReads = 0, detailReads = 0;
  const item = {
    id: 'batch', type: 'fileChange', status: 'completed', detailsAvailable: true, detailVersion: 'v1',
    changes: [
      { get path() { summaryReads++; return 'other/0.ts'; } },
      ...paths.map((path, additions) => ({ path, additions })),
    ],
  };
  const detail = { changes: [
    { get path() { detailReads++; return 'other/0.ts'; }, diff: '+同名文件' },
    ...paths.map(path => ({ path, diff: '+' + path })),
    { path: paths[0], diff: '+第二段' },
  ] };
  const input = changePath => ({ item, changePath, initiallyExpanded: true });
  const first = fixture(t, 'ItemView', input(paths[0]), async () => detail);
  t.mock.timers.tick(0);
  await setImmediate();
  for (const [i, path] of paths.entries()) {
    const { app } = i === 0 ? first : first.setup(input(path));
    assert.equal(app.change.value.additions, i);
    assert.deepEqual(app.changes.value.map(entry => entry.diff), i === 0 ? ['+' + path, '+第二段'] : ['+' + path]);
  }
  assert.equal(summaryReads, 1, '其他目录的同名文件不随每一行重复查找');
  assert.equal(detailReads, 1, '共享详情只按路径分组一次');

  first.props.item = { ...item, changes: [{ path: paths[0], additions: 8 }, ...item.changes.slice(1)] };
  assert.equal(first.app.change.value.additions, 8);
  assert.deepEqual(first.app.changes.value.map(entry => entry.diff), ['+src/0.ts', '+第二段']);
});

test('同一编辑只显示文件名的路径不读详情，可展开的路径仍按需读取并复用', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = mockItemRequests(t);
  const item = { id: 'mixed', type: 'fileChange', status: 'completed', detailsAvailable: true, detailVersion: 'v1',
    changes: [{ path: 'report.pdf' }, { path: 'main.ts' }] };
  const view = fixture(t, 'ItemView', { item, changePath: 'report.pdf', initiallyExpanded: true }, requestItem);
  t.mock.timers.tick(0);
  assert.equal(requests.length, 0);
  assert.equal(view.app.label.value, 'report.pdf');

  view.props.changePath = 'main.ts';
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(entry => [entry.itemId, entry.version]), [['mixed', 'v1']]);
  await requests[0].respond({ item: { changes: [item.changes[0], { path: 'main.ts', diff: '+更新' }] } });
  const activity = view.setup({ item, changePath: 'main.ts' });
  activity.app.open.value = true;
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(requests.length, 1);
  assert.equal(activity.app.changes.value[0].diff, '+更新');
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

function keydown(control, options) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat: true }, options);
  control.onKeydown(event);
  return event.defaultPrevented;
}
function enter(control, repeat = false) {
  // 仅未被阻止的 Enter 会继续触发原生点击。
  const prevented = keydown(control, { repeat });
  assert.equal(prevented, repeat);
  if (!prevented) return control.onClick({ preventDefault() {} });
}

test('消息、回复、命令输出和文件改动按住 Enter 只复制一次，失败后松开可重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes = [];
  const { render, elements } = historyTurn(t, [
    userMessage('问题', '补充'),
    { id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'completed', aggregatedOutput: '输出' },
    { id: 'answer', type: 'agentMessage', text: '回复' },
    { id: 'file', type: 'fileChange', status: 'completed', changes: [{ path: 'old.ts', kind: 'delete', diff: '-旧行' }] },
  ], requestItem, async text => {
    writes.push(text);
    if (writes.length === 1) throw new Error('剪贴板暂不可用');
  });
  await render(true);
  for (const summary of elements.summary.filter(node => node.onClick)) enter(summary);
  await vue.nextTick();

  const byLabel = label => elements.button.find(button => button['aria-label'] === label);
  const output = elements.button.find(button => button.children.some(child => child.text === '复制输出'));
  for (const [button, text] of [
    [byLabel('复制消息'), '问题\n补充'], [byLabel('复制回复'), '回复'],
    [output, '输出'], [byLabel('复制文件改动'), '-旧行'],
  ]) {
    assert.ok(button, text);
    assert.equal(keydown(button, { isComposing: true }), false);
    assert.equal(keydown(button, { keyCode: 229 }), false);
    assert.equal(keydown(button, { key: ' ' }), false);
    await enter(button);
    enter(button, true);
    assert.deepEqual(writes, [text]);
    await enter(button);
    enter(button, true);
    assert.deepEqual(writes, [text, text]);
    t.mock.timers.tick(1500);
    await vue.nextTick();
    enter(button, true);
    await button.onClick();
    assert.deepEqual(writes.splice(0), [text, text, text]);
  }
});

test('按住 Enter 展开工具或重试时不重复折叠，失败后松开再按仍能重试', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const requests = mockItemRequests(t);
  const item = { id: 'cmd', type: 'commandExecution', command: 'pwd', status: 'inProgress', detailsAvailable: true, detailVersion: 'v1' };
  const { render, elements, initialTurn } = historyTurn(t, [item]);
  await render(true, 402, { ...initialTurn, status: 'inProgress' });
  const summary = elements.summary[0];
  summary.focus = () => { document.activeElement = summary; };

  enter(summary);
  await vue.nextTick();
  enter(summary, true);
  await vue.nextTick();
  assert.equal(summary['aria-expanded'], true);
  t.mock.timers.tick(0);
  for (const index of [0, 1]) {
    await requests[index].respond({ message: '输出读取失败' }, 404);
    const retry = elements.button.findLast(node => node.text === '重试');
    for (const control of [summary, retry]) {
      assert.equal(keydown(control, { isComposing: true }), false);
      assert.equal(keydown(control, { keyCode: 229 }), false);
      assert.equal(keydown(control, { key: ' ' }), false);
    }
    document.activeElement = vue.reactive(retry);
    enter(retry);
    await vue.nextTick();
    t.mock.timers.tick(249);
    enter(retry, true);
    await vue.nextTick();
    assert.equal(requests.length, index + 1);
    t.mock.timers.tick(1);
    assert.equal(document.activeElement, summary);
    enter(summary, true);
    await vue.nextTick();
    assert.equal(summary['aria-expanded'], true);
    assert.equal(requests.length, index + 2);
  }
  await requests[2].respond({ item: { ...item, aggregatedOutput: '当前输出' } });
  enter(summary);
  await vue.nextTick();
  assert.equal(summary['aria-expanded'], false);
  assert.deepEqual(requests.map(entry => entry.version), ['v1', 'v1', 'v1']);
});

test('工具重试只在发出时接住仍在按钮上的焦点，移焦或收起后不抢回', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const requests = mockItemRequests(t);
  const item = { id: 'cmd', type: 'commandExecution', status: 'inProgress', detailsAvailable: true, detailVersion: 'v1' };
  const { app } = fixture(t, 'ItemView', { item, initiallyExpanded: true }, requestItem);
  const focus = t.mock.fn();
  app.summary.value = { focus };
  t.mock.timers.tick(0);
  for (const action of ['移焦', '持焦', '收起']) {
    await requests.at(-1).respond({ message: '输出读取失败' }, 404);
    assert.equal(app.detailError.value, '输出读取失败');
    app.retryButton.value = {};
    document.activeElement = app.retryButton.value;
    app.retry.value++;
    await vue.nextTick();
    t.mock.timers.tick(249);
    if (action === '移焦') document.activeElement = {};
    if (action === '收起') app.open.value = false;
    await vue.nextTick();
    t.mock.timers.tick(1);
    if (action !== '收起') assert.equal(app.detailError.value, '');
    assert.equal(focus.mock.callCount(), action === '移焦' ? 0 : 1);
  }
  assert.deepEqual(focus.mock.calls[0].arguments, [{ preventScroll: true }]);
  assert.deepEqual(requests.map(entry => entry.version), ['v1', 'v1', 'v1']);
  assert.equal(app.detailError.value, '输出读取失败');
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

test('长执行组按正文可读高度显示末尾收起，输出变短、视口变高和关闭后释放入口', async t => {
  const observed = new Set();
  let measure;
  const view = loadView(t, 'ActivityGroup', {
    runtime: { ...vue, useId: () => 'long-group' },
    ResizeObserver: class {
      constructor(callback) { measure = callback; }
      observe(node) { observed.add(node); }
      disconnect() { observed.clear(); }
    },
  });
  const style = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ scrollPaddingTop: '12px', scrollPaddingBottom: '18px' });
  t.after(() => {
    if (style) globalThis.getComputedStyle = style;
    else delete globalThis.getComputedStyle;
  });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const props = vue.reactive({ threadId: 'fixture', running: false, live: true,
    items: ['a', 'b'].map(id => ({ id, type: 'commandExecution', status: 'completed' })) });
  const group = scope.run(() => view.setup(props, { expose() {}, emit() {} }));
  const viewport = { clientHeight: 430 };
  const list = vue.markRaw({ offsetHeight: 356, closest: selector => selector === '.conversation-scroll' ? viewport : null });
  const calls = [];
  group.records.value = list;
  group.toggle.value = vue.markRaw({
    offsetHeight: 44,
    focus(options) { calls.push(['focus', options.preventScroll]); },
    scrollIntoView(options) { calls.push(['scroll', options.block, options.behavior]); },
  });
  await vue.nextTick();
  assert.equal(observed.size, 0);
  group.expandedByUser.value = true;
  await vue.nextTick();
  assert.deepEqual(observed, new Set([viewport, list]));
  measure();
  assert.equal(group.showCollapse.value, false, '一屏内只用原标题收起');
  list.offsetHeight += 1;
  measure();
  assert.equal(group.showCollapse.value, true);
  viewport.clientHeight = 650;
  measure();
  assert.equal(group.showCollapse.value, false);
  list.offsetHeight = 850;
  measure();
  assert.equal(group.showCollapse.value, true);
  list.offsetHeight = 120;
  measure();
  assert.equal(group.showCollapse.value, false);
  list.offsetHeight = 850;
  measure();
  group.collapseFromEnd();
  await vue.nextTick();
  assert.equal(group.expanded.value, false);
  assert.deepEqual(calls, [['focus', true], ['scroll', 'start', 'instant']]);
  assert.equal(group.showCollapse.value, false);
  assert.equal(observed.size, 0);
  group.toggle.value = undefined;
  props.summaryHidden = true;
  await vue.nextTick();
  assert.equal(group.expanded.value, true);
  assert.equal(observed.size, 0, '没有摘要的运行组不显示额外入口');
});
