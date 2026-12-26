import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { threadContext } from '../../apps/mobile/src/features/composer/composerContext.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/composer/ComposerContext.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: 'context-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
async function settled() { await vue.nextTick(); await setImmediate(); await vue.nextTick(); }

function fixture(t, initialProps, read, readChats = async () => ({ threads: [] })) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], chatCalls = [];
  const events = [];
  const document = { body: {} };
  const frames = new Set();
  function requestFrame(callback) {
    frames.add(callback);
    return callback;
  }
  function flushFrame() {
    assert.equal(frames.size, 1);
    const [callback] = frames;
    frames.clear();
    callback();
  }
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', compiled)(
    name => name === 'vue' ? { ...vue, useId: () => 'context-test' }
    : name === './composerContext' ? { threadContext }
    : name === '../../api' ? { request: (url, options) => {
      if (url.startsWith('/api/thread-catalog')) { chatCalls.push({ url, ...options }); return readChats(url, options); }
      calls.push({ url, ...options });
      return read(url, options);
    } } : {}, module, module.exports, document, requestFrame, callback => frames.delete(callback));
  const scope = vue.effectScope();
  const props = vue.reactive({ open: false, threads: [], ...initialProps });
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  t.after(() => scope.stop());

  // 复用同一次 setup，只替换面板容器，从真实模板获取当前可见控件的回调。
  function mountPanel() {
    const panel = { buttons: new Map() };
    function capture(_, { attrs, slots }) {
      panel.sheet = attrs;
      panel.buttons.clear();
      panel.search = undefined;
      const nodes = [...slots.default()];
      for (const node of nodes) {
        if (node.type === 'button') panel.buttons.set(node.props['aria-label'] ?? node.children, node.props);
        else if (node.type === 'input') panel.search = node.props;
        else if (Array.isArray(node.children)) nodes.push(...node.children);
      }
      return null;
    }
    const view = { ...module.exports.default, template: descriptor.template.content,
      components: { Close: {}, Search: {} },
      setup: () => ({ ...app, NativeSheet: capture, DesktopComposerPopover: capture }) };
    const host = {};
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null });
    const root = renderer.createApp({ render: () => vue.h(view, { searchFirst: true, ...props }) });
    root.mount(host);
    t.after(() => root.unmount());
    assert.equal(panel.search.ref, 'searchInput', '聚焦目标应绑定到面板搜索框');
    return panel;
  }
  return { app, props, calls, chatCalls, events, scope, mountPanel, document, frames, flushFrame };
}

function highlightedButton(panel) {
  const matches = [...panel.buttons.values()].filter(button => button.class?.includes('highlighted'));
  assert.equal(matches.length, 1);
  assert.equal(panel.search['aria-activedescendant'], matches[0].id);
  return matches[0];
}

function clickRetry(panel, label, detail) {
  const button = panel.buttons.get(label);
  assert.ok(button && !button.disabled, label + '应可用');
  if (detail === 1) {
    const press = new Event('mousedown', { cancelable: true });
    button.onMousedown(press);
    assert.ok(press.defaultPrevented, '按下重试按钮时保留已有焦点');
  }
  button.onClick({ detail });
}

const file = { id: '/fixture/UI [review].vue', kind: 'file', label: 'UI [review].vue', description: 'UI [review].vue', mention: '[UI \\[review\\].vue](</fixture/UI [review].vue>)' };
const otherFile = { ...file, id: 'other', label: 'another.vue', mention: '[another.vue](</fixture/another.vue>)' };
const references = { mode: 'references', plugins: [], browserTabs: [], files: [file], pluginMessage: '当前连接未开放插件上下文。', browserMessage: '当前连接未开放浏览器上下文。' };

test('上下文读取失败后可以按原搜索与项目重试，等待期间不残留上次错误', async t => {
  const catalog = { plugins: [{ id: 'pdf', kind: 'plugin', label: 'PDF', description: '文档', mention: '[PDF](plugin://pdf@test)' }], browserTabs: [], files: [] };
  const { app, props, calls, chatCalls, mountPanel } = fixture(t, { projectId: 'project-a' }, async () => {
    if (calls.length === 1) throw new Error('上下文暂时无法读取');
    return catalog;
  });
  app.query.value = ' pdf ';
  props.open = true;
  await vue.nextTick();
  assert.equal(app.loading.value, true);
  t.mock.timers.tick(150);
  await settled();
  assert.equal(app.error.value, '上下文暂时无法读取');
  assert.equal(app.loading.value, false);
  const panel = mountPanel();
  const focus = [];
  app.searchInput.value = { focus(options) { focus.push([options, app.contextRetry.value]); } };
  clickRetry(panel, '重新读取上下文', 0);
  assert.deepEqual(focus, [[{ preventScroll: true }, 0]], '先将焦点交还搜索框，再触发文件重试');
  await vue.nextTick();
  assert.equal(panel.buttons.has('重新读取上下文'), false);
  assert.equal(app.error.value, '');
  assert.equal(app.loading.value, true);
  t.mock.timers.tick(150);
  await settled();
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 1);
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(new URL(calls[1].url, 'http://local').searchParams.get('projectId'), 'project-a');
  assert.equal(new URL(calls[1].url, 'http://local').searchParams.get('query'), 'pdf');
  assert.deepEqual(app.catalog.value, catalog);
  assert.equal(app.loading.value, false);
  assert.equal(app.error.value, '');
});

test('文件引用模式沿用真实来源项目，已有聊天查询只传目标聊天且不展示插件和浏览器类别', async t => {
  const { app, props, calls } = fixture(t, { projectId: 'project-a', sourceThreadId: 'source-a' }, async () => references);
  app.query.value = 'review';
  props.open = true;
  await vue.nextTick();
  t.mock.timers.tick(150);
  await settled();
  assert.deepEqual(Object.fromEntries(new URL(calls[0].url, 'http://local').searchParams), {
    query: 'review', projectId: 'project-a', sourceThreadId: 'source-a',
  });
  assert.deepEqual(app.sections.value.map(section => section.id), ['files']);
  assert.deepEqual(app.sections.value[0].items, [file]);
  props.sourceThreadId = 'source-b';
  await vue.nextTick();
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(app.catalog.value.files, [], '来源改变立即清除旧文件候选');
  t.mock.timers.tick(150);
  await settled();
  assert.equal(new URL(calls[1].url, 'http://local').searchParams.get('sourceThreadId'), 'source-b');
  props.projectId = 'project-b';
  await vue.nextTick();
  assert.deepEqual(app.catalog.value.files, []);
  t.mock.timers.tick(150);
  await settled();
  assert.deepEqual(Object.fromEntries(new URL(calls[2].url, 'http://local').searchParams), {
    query: 'review', projectId: 'project-b', sourceThreadId: 'source-b',
  });
  props.threadId = 'target-chat';
  await vue.nextTick();
  t.mock.timers.tick(150);
  await settled();
  assert.deepEqual(Object.fromEntries(new URL(calls[3].url, 'http://local').searchParams), { query: 'review', threadId: 'target-chat' });
});

test('文件读取失败后仍可选择完整目录中未加载的聊天，并排除当前聊天', async t => {
  const target = { id: 'target-chat', title: 'UI [review]', cwd: '/fixture/target' };
  const { app, props, calls, chatCalls, events } = fixture(t, { threadId: 'current-chat' },
    async () => { throw new Error('文件列表读取失败'); },
    async () => ({ threads: [{ id: 'current-chat', title: '当前聊天' }, target] }));
  app.query.value = 'REVIEW'; props.open = true;
  await vue.nextTick();
  assert.equal(app.chatLoading.value, true);
  t.mock.timers.tick(150); await settled();
  assert.equal(app.error.value, '文件列表读取失败');
  assert.deepEqual(app.entries.value, [threadContext(target)]);
  assert.equal(new URL(chatCalls[0].url, 'http://local').searchParams.get('query'), 'REVIEW');
  app.select(app.entries.value[0]);
  assert.deepEqual(events, [['select', threadContext(target).mention]]);
  app.contextRetry.value++; await vue.nextTick();
  assert.equal(app.error.value, ''); assert.equal(app.chatLoading.value, false);
  t.mock.timers.tick(150); await settled();
  assert.equal(calls[0].url, calls[1].url);
  assert.equal(chatCalls.length, 1);
  assert.deepEqual(app.entries.value, [threadContext(target)]);
});

test('聊天目录失败可重试，变更查询和关闭会取消旧目录，迟到结果不覆盖新查询', async t => {
  const pending = [];
  const { app, props, chatCalls, mountPanel } = fixture(t, {}, async () => references,
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  app.query.value = 'first'; props.open = true;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  pending[0].reject(new Error('目录不可用')); await settled();
  assert.equal(app.chatError.value, '目录不可用');
  assert.deepEqual(app.catalog.value.files, [file]);
  clickRetry(mountPanel(), '重试聊天搜索', 0); await settled();
  assert.equal(app.chatError.value, '');
  app.query.value = 'second'; await vue.nextTick();
  assert.equal(chatCalls[1].signal.aborted, true);
  t.mock.timers.tick(150); await settled();
  const target = { id: 'new', title: '新查询' };
  pending[2].resolve({ threads: [target] }); await settled();
  pending[1].resolve({ threads: [{ id: 'old', title: '旧查询' }] }); await settled();
  assert.deepEqual(app.entries.value, [file, threadContext(target)]);
  app.query.value = 'third'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  props.open = false; await vue.nextTick();
  assert.equal(chatCalls[3].signal.aborted, true);
  pending[3].reject(new Error('关闭后的错误')); await settled();
  assert.deepEqual(app.entries.value, []); assert.equal(app.chatError.value, '');
  assert.equal(app.chatLoading.value, false);
});

test('文件搜索部分失败时保留聊天，按原条件重试文件也不重查聊天', async t => {
  const { app, props, calls, chatCalls, mountPanel } = fixture(t, {}, async () => calls.length === 1
    ? { ...references, files: [], fileMessage: '无法搜索这个项目的文件' } : references,
    async () => ({ threads: [{ id: 'chat', title: '匹配聊天' }], nextCursor: null }));
  app.query.value = 'review'; props.open = true;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(app.contextError.value, '无法搜索这个项目的文件');
  assert.equal(app.entries.value[0].id, 'chat');
  app.searchInput.value = { focus() { assert.fail('触屏重试文件不应唤起键盘'); } };
  clickRetry(mountPanel(), '重新读取上下文', 1);
  await vue.nextTick();
  assert.ok(!app.contextError.value);
  t.mock.timers.tick(150); await settled();
  assert.equal(chatCalls.length, 1);
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(app.entries.value[app.highlighted.value].id, 'chat');
});

test('大目录空页按需继续，补页失败从原游标重试并排除自己和跨页重复项', async t => {
  const pending = [];
  const { app, props, calls, chatCalls, events } = fixture(t, { threadId: 'self', inlineQuery: ' review ' },
    async () => ({ ...references, files: [] }), () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  const press = key => app.navigate({ key, preventDefault() {} });
  props.open = true;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  pending[0].resolve({ threads: [], nextCursor: '第一页+/=' }); await settled();
  assert.equal(chatCalls.length, 1);
  assert.equal(app.chatAction.value, '继续搜索聊天');
  assert.equal(app.activeOption.value, 'context-test-option-0');
  press('Enter'); await settled();
  assert.deepEqual(Object.fromEntries(new URL(chatCalls[1].url, 'http://local').searchParams), { query: 'review', cursor: '第一页+/=' });
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: '匹配 ' + i }));
  pending[1].resolve({ threads: rows, nextCursor: 'page-3' }); await settled();
  assert.equal(app.entries.value.length, 30);
  press('ArrowUp'); press('Tab'); await settled(); press('Enter');
  assert.equal(chatCalls.length, 3, '等待补页时不能重复请求或选中其他候选');
  assert.deepEqual(events, []);
  pending[2].reject(new Error('补页暂时失败')); await settled();
  assert.equal(app.chatAction.value, '重试聊天搜索');
  assert.equal(app.entries.value.length, 30);
  assert.equal(app.highlighted.value, 30);
  press('Enter'); await settled();
  assert.equal(chatCalls[3].url, chatCalls[2].url);
  assert.equal(app.chatError.value, '');
  const target = { id: 'later', title: '后续 [聊天]' };
  pending[3].resolve({ threads: [rows[0], { id: 'self', title: '当前聊天' }, target], nextCursor: null });
  await settled();
  assert.equal(app.entries.value.length, 31);
  assert.equal(app.chatAction.value, '');
  assert.equal(app.activeOption.value, 'context-test-option-30');
  press('Enter');
  assert.deepEqual(events, [['select', threadContext(target).mention]]);
  assert.equal(calls.length, 1, '补页和重试不应重新读取上下文');
});

test('聊天补页只按返回的 ID 去重，纯重复页不重读历史，新增页只更新一次候选索引', async t => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: '目录 ' + i }));
  const duplicate = { ...rows[0], title: '跨页重复' };
  const added = { id: 'added', title: '新聊天' };
  const pages = [
    { threads: rows, nextCursor: 'duplicates' },
    { threads: [duplicate, rows.at(-1)], nextCursor: 'more' },
    { threads: [duplicate, added, { ...added, title: '页内重复' }], nextCursor: null },
  ];
  const { app, events } = fixture(t, { open: true, inlineQuery: '目录' },
    async () => ({ ...references, files: [] }), async () => pages.shift());
  t.mock.timers.tick(150); await settled();
  const history = app.entries.value;
  assert.equal(history.length, rows.length);
  assert.equal(app.activeOption.value, 'context-test-option-0');

  // 不挂载模板，只统计补页去重和键盘索引读取的历史 ID。
  let reads = 0;
  for (const entry of history) {
    const id = entry.id;
    Object.defineProperty(entry, 'id', { get() { reads++; return id; } });
  }
  app.continueChats({ detail: 1 }); await settled();
  assert.equal(app.chatCursor.value, 'more');
  assert.equal(reads, 0);
  app.continueChats({ detail: 1 }); await settled();
  assert.equal(app.activeOption.value, 'context-test-option-0');
  assert.ok(reads <= history.length, '新增候选只需一次历史索引读取');
  assert.deepEqual(app.entries.value, [...rows, added].map(threadContext));
  app.navigate({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['select', threadContext(rows[0]).mention]]);
});

test('仅含重复聊天的末页移除补页按钮，回车确认当前首项且不再请求', async t => {
  const chat = { id: 'chat', title: '原聊天', cwd: '/fixture/chat' };
  const { app, chatCalls, events, mountPanel } = fixture(t, { open: true },
    async () => ({ ...references, files: [] }),
    async () => chatCalls.length === 1
      ? { threads: [chat], nextCursor: 'last' }
      : { threads: [{ ...chat, title: '重复聊天' }], nextCursor: null });
  app.query.value = '聊天'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  const press = key => panel.search.onKeydown({ key, preventDefault() {} });
  press('ArrowUp'); await vue.nextTick();
  assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
  press('Enter'); await settled();
  assert.deepEqual(events, []);
  assert.equal(panel.buttons.has('继续搜索聊天'), false);
  assert.equal(highlightedButton(panel).title, chat.cwd);
  press('Enter');
  assert.deepEqual(events, [['select', threadContext(chat).mention]]);
  assert.equal(chatCalls.length, 2);
});

for (const [target, keys, index] of [
  ['首条新增聊天', [], 32],
  ['原末项聊天', ['ArrowUp'], 31],
  ['第二个文件', ['ArrowDown', 'ArrowDown'], 1],
]) {
  test(`混合目录在底部补页重试后，高亮、键盘定位与回车引用都指向${target}`, async t => {
    const files = [{ ...otherFile, description: otherFile.label }, file];
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: 'vue ' + i, cwd: '/fixture/' + i }));
    const initial = [...files, ...rows.map(threadContext)];
    const pending = [];
    const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { threadId: 'self' },
      async () => ({ ...references, files }), () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    app.query.value = 'vue'; props.open = true;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    pending[0].resolve({ threads: rows, nextCursor: 'duplicates' }); await settled();
    const panel = mountPanel();
    const press = async key => {
      panel.search.onKeydown({ key, preventDefault() {} });
      await vue.nextTick();
    };

    // 用行号模拟四行视窗，只按模板中实际高亮的按钮定位。
    const visibleRows = 4;
    let scrolledTo;
    const results = vue.markRaw({
      scrollTop: 0,
      querySelector(selector) {
        assert.equal(selector, '.highlighted');
        const button = highlightedButton(panel);
        const row = [...panel.buttons.values()].filter(item => item.id).indexOf(button);
        return { scrollIntoView({ block }) {
          assert.equal(block, 'nearest');
          scrolledTo = button.id;
          if (row < results.scrollTop) results.scrollTop = row;
          else if (row >= results.scrollTop + visibleRows) results.scrollTop = row + 1 - visibleRows;
        } };
      },
    });
    app.results.value = results;
    await press('ArrowUp');
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    const bottom = initial.length + 1 - visibleRows;
    assert.equal(results.scrollTop, bottom);
    await press('Enter');
    const self = { id: 'self', title: '当前聊天' };
    pending[1].resolve({ threads: [rows[0], self, rows.at(-1)], nextCursor: 'page-3+/=' }); await settled();
    assert.deepEqual(app.entries.value, initial);
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    assert.equal(results.scrollTop, bottom);
    assert.equal(chatCalls.length, 2);

    await press('Enter');
    assert.equal(new URL(chatCalls[2].url, 'http://local').searchParams.get('cursor'), 'page-3+/=');
    pending[2].reject(new Error('补页失败')); await settled();
    assert.equal(highlightedButton(panel), panel.buttons.get('重试聊天搜索'));
    await press('Enter');
    assert.equal(chatCalls[3].url, chatCalls[2].url);
    assert.equal(highlightedButton(panel), panel.buttons.get('正在查找…'));
    for (const key of keys) await press(key);
    const active = highlightedButton(panel);
    assert.equal(active.id, 'context-test-option-' + index);
    assert.equal(scrolledTo, active.id);
    const position = results.scrollTop;
    if (keys.length) assert.equal(position, index === 1 ? 0 : bottom);

    const added = { id: 'added', title: '新聊天 vue', cwd: '/fixture/added' };
    const later = { id: 'later', title: '另一条 vue 聊天' };
    pending[3].resolve({ threads: [rows[0], self, added, added, later], nextCursor: null }); await settled();
    const merged = [...initial, threadContext(added), threadContext(later)];
    assert.deepEqual(app.entries.value, merged);
    assert.equal(app.chatAction.value, '');
    const current = highlightedButton(panel);
    assert.equal(current.id, active.id);
    assert.equal(current.title, merged[index].description);
    assert.ok(index >= results.scrollTop && index < results.scrollTop + visibleRows, '高亮项应在模拟视窗内');
    if (keys.length) assert.equal(results.scrollTop, position);
    assert.deepEqual(events, []);
    await press('Enter');
    assert.deepEqual(events, [['select', merged[index].mention]]);
    assert.equal(calls.length, 1);
    assert.equal(chatCalls.length, 4);
  });
}

test('换词时取消在途补页，旧页不能写回、清除新请求状态或复用旧游标', async t => {
  const pending = [];
  const { app, props, calls, chatCalls } = fixture(t, { open: true, inlineQuery: 'first' }, async () => references,
    () => new Promise(resolve => pending.push(resolve)));
  t.mock.timers.tick(150); await settled();
  pending[0]({ threads: [{ id: 'new', title: '上次查询' }], nextCursor: 'cursor' }); await settled();
  void app.loadChats();
  props.inlineQuery = 'new'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(chatCalls[1].signal.aborted, true);
  assert.equal(new URL(chatCalls[2].url, 'http://local').searchParams.has('cursor'), false);
  pending[1]({ threads: [{ id: 'old', title: '已取消' }], nextCursor: 'stale' }); await settled();
  assert.equal(app.chatLoading.value, true);
  assert.equal(app.chatAction.value, '');
  assert.deepEqual(app.entries.value, [file]);
  pending[2]({ threads: [{ id: 'new', title: '当前查询' }], nextCursor: null }); await settled();
  props.inlineQuery = ' new '; await vue.nextTick(); t.mock.timers.tick(200); await settled();
  assert.equal(calls.length, 2, '首尾空格不重查文件');
  assert.equal(chatCalls.length, 3, '首尾空格不重查聊天');
  assert.deepEqual(app.entries.value, [file, threadContext({ id: 'new', title: '当前查询' })]);
});

for (const chatFirst of [true, false]) {
  test('双路重试期间旧键暂缺，回车确认先返回的' + (chatFirst ? '聊天' : '文件'), async t => {
    const oldChat = { id: 'chat', title: '旧标题', cwd: '/fixture/old' };
    const currentChat = { ...oldChat, title: '新标题', cwd: '/fixture/current' };
    const failedFiles = Promise.withResolvers();
    const files = Promise.withResolvers();
    const chats = Promise.withResolvers();
    const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { open: true }, async () => {
      if (calls.length === 1) return { ...references, files: [otherFile] };
      return calls.length === 2 ? failedFiles.promise : files.promise;
    }, async () => {
      if (chatCalls.length === 1) return { threads: [oldChat], nextCursor: null };
      if (chatCalls.length === 2) throw new Error('聊天目录不可用');
      return chats.promise;
    });
    app.query.value = '旧词'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    if (!chatFirst) panel.search.onKeydown({ key: 'ArrowDown', preventDefault() {} });
    const oldKey = app.selectedKey.value;
    assert.equal(oldKey, chatFirst ? 'file:' + otherFile.id : 'thread:' + oldChat.id);

    // 在另一路仍等待时触屏重试，让旧键一直保留到首批新结果可选。
    app.query.value = '新词'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    assert.equal(highlightedButton(panel), panel.buttons.get('重试聊天搜索'));
    clickRetry(panel, '重试聊天搜索', 1);
    failedFiles.reject(new Error('文件目录不可用')); await settled();
    clickRetry(panel, '重新读取上下文', 1);
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    assert.equal(panel.search['aria-activedescendant'], undefined);
    if (chatFirst) chats.resolve({ threads: [currentChat], nextCursor: null });
    else files.resolve(references);
    await settled();
    const expected = chatFirst ? threadContext(currentChat) : file;
    assert.equal(app.selectedKey.value, oldKey);
    assert.equal(highlightedButton(panel).title, expected.description);
    const enter = new Event('keydown', { cancelable: true });
    Object.defineProperty(enter, 'key', { value: 'Enter' });
    panel.search.onKeydown(enter);
    assert.ok(enter.defaultPrevented);
    assert.deepEqual(events, [['select', expected.mention]]);

    props.open = false; await vue.nextTick();
    assert.equal((chatFirst ? calls : chatCalls)[2].signal.aborted, true);
    if (chatFirst) files.resolve({ ...references, files: [otherFile] });
    else chats.resolve({ threads: [currentChat], nextCursor: null });
    await settled();
    assert.deepEqual(app.entries.value, []);
    assert.deepEqual(events, [['select', expected.mention]]);
  });
}

for (const changeSelection of [false, true]) {
  test('换词且聊天先返回，文件补齐后' + (changeSelection ? '以等待期间的新选择为准' : '恢复仍匹配的文件高亮'), async t => {
    const pending = [];
    const { app, props, events } = fixture(t, { open: true }, () => new Promise(resolve => pending.push(resolve)),
      async () => ({ threads: [{ id: 'chat1', title: '聊天一' }, { id: 'chat2', title: '聊天二' }], nextCursor: null }));
    const press = key => app.navigate({ key, preventDefault() {} });
    app.query.value = 'vue'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    pending[0]({ ...references, files: [otherFile, file] }); await settled();
    press('ArrowUp');
    assert.equal(app.entries.value[app.highlighted.value].id, file.id);
    app.query.value = 'review'; await vue.nextTick();
    assert.equal(app.activeOption.value, undefined);
    press('Enter'); assert.deepEqual(events, []);
    t.mock.timers.tick(150); await settled();
    if (changeSelection) press('ArrowDown');
    const updated = { ...file, mention: '[最新引用](</fixture/current.vue>)' };
    pending[1]({ ...references, files: [otherFile, updated] }); await settled();
    assert.equal(app.activeOption.value, 'context-test-option-' + (changeSelection ? 3 : 1));
    press('Enter');
    assert.deepEqual(events, [['select', changeSelection ? '[聊天二](codex://threads/chat2)' : updated.mention]]);
  });
}

test('面板搜索键盘循环在大结果集里指向正确引用，Tab、组合输入和长按不误选', async t => {
  const files = Array.from({ length: 40 }, (_, index) => ({ ...file, id: 'file-' + index, mention: '[文件](</fixture/' + index + '>)' }));
  const { app, props, events } = fixture(t, {}, async () => ({ ...references, files }));
  props.open = true; app.query.value = 'file';
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const press = (key, options = {}) => {
    let prevented = false;
    app.navigate({ key, preventDefault() { prevented = true; }, ...options });
    return prevented;
  };
  assert.equal(press('ArrowUp'), true);
  assert.equal(app.activeOption.value, 'context-test-option-39');
  assert.equal(press('Tab'), false);
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    assert.equal(press('Enter', options), false);
  }
  assert.equal(press('Enter', { repeat: true }), true);
  assert.deepEqual(events, []);
  press('ArrowDown'); press('Enter');
  assert.deepEqual(events, [['select', files[0].mention]]);
});

async function failedChatSearch(t, props) {
  const retry = Promise.withResolvers();
  const order = [];
  const context = fixture(t, { open: true, ...props }, async () => ({ ...references, files: [otherFile, file] }), async () => {
    if (context.chatCalls.length === 1) throw new Error('暂不可用');
    order.push('请求');
    return retry.promise;
  });
  const { app, document } = context;
  app.query.value = 'vue';
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = context.mountPanel();
  panel.search.onKeydown({ key: 'ArrowDown', preventDefault() {} });
  await vue.nextTick();
  assert.equal(app.entries.value[app.highlighted.value].id, file.id, '从第二项重试才能区分保留高亮和自动回到首项');
  app.searchInput.value = { focus(options) {
    assert.deepEqual(options, { preventScroll: true });
    assert.equal(app.entries.value[app.highlighted.value].id, file.id);
    document.activeElement = this;
    order.push('聚焦');
  } };
  return { ...context, panel, retry, order };
}

for (const detail of [0, 1]) {
  test(detail === 0 ? '键盘重试聊天先聚焦搜索框，回车选中重试返回的聊天' : '触屏重试聊天不唤起键盘，保留文件高亮', async t => {
    const { app, chatCalls, calls, events, panel, retry, order } = await failedChatSearch(t);
    const enter = () => {
      let prevented = false;
      panel.search.onKeydown({ key: 'Enter', preventDefault() { prevented = true; } });
      assert.ok(prevented, '搜索框回车不能提交编辑区表单');
    };
    clickRetry(panel, '重试聊天搜索', detail);
    const expected = detail === 0 ? ['聚焦', '请求'] : ['请求'];
    assert.deepEqual(order, expected);
    assert.equal(chatCalls.length, 2);
    assert.equal(chatCalls[1].url, chatCalls[0].url);
    assert.equal(app.chatError.value, '');
    assert.equal(app.chatLoading.value, true);
    await vue.nextTick();
    if (detail === 0) {
      const waiting = panel.buttons.get('正在查找…');
      assert.equal(waiting.disabled, true);
      assert.equal(panel.search['aria-activedescendant'], waiting.id);
      enter();
      assert.equal(chatCalls.length, 2);
      assert.deepEqual(events, []);
    }
    const target = { id: 'chat', title: '匹配 vue' };
    retry.resolve({ threads: [target], nextCursor: null });
    await settled();
    assert.equal(app.chatLoading.value, false);
    assert.equal(app.chatAction.value, '');
    assert.equal(calls.length, 1);
    assert.deepEqual(order, expected, '结果返回不再聚焦或发起新请求');
    enter();
    assert.deepEqual(events, [['select', detail === 0 ? threadContext(target).mention : file.mention]]);
  });
}

for (const direct of [true, false]) {
  test(direct ? '桌面直接关闭即使没有浮层回调也在下一帧通知恢复' : '桌面焦点已空闲时浮层先回调，下一帧只通知一次', async t => {
    const { app, props, events, mountPanel, document, flushFrame } = fixture(t, { open: true, anchor: {} }, async () => references);
    app.query.value = 'review';
    app.searchInput.value = {};
    const panel = mountPanel();
    const close = panel.buttons.get('关闭上下文选择');
    document.activeElement = direct ? close : document.body;
    if (direct) close.onClick();
    else panel.sheet.onClose();
    assert.deepEqual(events, [['close']]);
    props.open = false; await vue.nextTick();
    assert.equal(app.query.value, '');
    // 浮层卸载前仅在焦点已经空闲时发出 after-close，直接关闭时按钮仍持有焦点。
    if (!direct) panel.sheet.onAfterClose();
    assert.deepEqual(events, [['close']]);
    app.searchInput.value = null;
    document.activeElement = document.body;
    flushFrame();
    assert.deepEqual(events, [['close'], ['after-close']]);
  });
}

test('桌面重试中点到其他输入框，关闭和迟到结果都不抢回焦点', async t => {
  const { app, props, events, chatCalls, panel, document, flushFrame, retry } = await failedChatSearch(t, { anchor: {} });
  document.activeElement = panel.buttons.get('重试聊天搜索');
  clickRetry(panel, '重试聊天搜索', 0);
  await vue.nextTick();
  assert.equal(document.activeElement, app.searchInput.value);
  panel.sheet.onClose();
  props.open = false; await vue.nextTick();
  assert.equal(chatCalls[1].signal.aborted, true);
  assert.deepEqual(events, [['close']]);
  app.searchInput.value = null;
  const otherInput = { tagName: 'INPUT' };
  document.activeElement = otherInput;
  flushFrame();
  assert.deepEqual(events, [['close']]);
  retry.resolve({ threads: [{ id: 'old', title: '已关闭' }], nextCursor: null });
  await settled();
  assert.deepEqual(app.entries.value, []);
  assert.deepEqual(events, [['close']]);
  assert.equal(document.activeElement, otherInput);
});

test('桌面重开和卸载都取消待处理的焦点恢复', async t => {
  const { app, props, events, document, frames, scope } = fixture(t, { open: true, anchor: {} }, async () => references);
  app.searchInput.value = {};
  document.activeElement = document.body;
  props.open = false; await vue.nextTick();
  assert.equal(frames.size, 1);
  props.open = true; await vue.nextTick();
  assert.equal(frames.size, 0);
  props.open = false; await vue.nextTick();
  assert.equal(frames.size, 1);
  scope.stop();
  assert.equal(frames.size, 0);
  assert.deepEqual(events, []);
});

test('手机直接关闭保留搜索词到面板离场结束，再清空并通知一次', async t => {
  const { app, props, events, mountPanel, frames } = fixture(t, { open: true }, async () => references);
  app.query.value = 'review';
  app.searchInput.value = {};
  const panel = mountPanel();
  panel.buttons.get('关闭上下文选择').onClick();
  props.open = false; await vue.nextTick();
  assert.deepEqual(events, [['close']]);
  assert.equal(app.query.value, 'review');
  assert.equal(frames.size, 0);
  panel.sheet.onAfterClose();
  assert.equal(app.query.value, '');
  assert.deepEqual(events, [['close'], ['after-close']]);
});

test('上下文候选模板为长路径保留可收缩文本区并允许面板搜索键盘操作', () => {
  assert.match(source, /@keydown="navigate\(\$event\)"/);
  assert.match(source, /:aria-activedescendant="activeOption"/);
  assert.match(source, /\.context-result-copy \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;/s);
  assert.doesNotMatch(source, /entries\.indexOf\(entry\)/);
});

for (const change of ['query', 'threadId', 'projectId', 'sourceThreadId', 'close']) {
  test(`引用候选${change}变更取消旧请求，迟到成功和失败不能污染当前结果`, async t => {
    const pending = [];
    const { app, props, calls } = fixture(t, { projectId: 'project-a', sourceThreadId: 'source-a' }, () =>
      new Promise((resolve, reject) => pending.push({ resolve, reject })));
    app.query.value = 'review';
    props.open = true;
    await vue.nextTick();
    t.mock.timers.tick(150);
    await settled();
    pending[0].resolve(references);
    await settled();
    assert.deepEqual(app.catalog.value.files, [file]);

    app.contextRetry.value++;
    await vue.nextTick();
    assert.deepEqual(app.catalog.value.files, []);
    t.mock.timers.tick(150);
    await settled();
    if (change === 'query') app.query.value = 'new-file';
    else if (change === 'close') props.open = false;
    else props[change] = 'changed-target';
    await vue.nextTick();
    assert.equal(calls[1].signal.aborted, true);
    assert.deepEqual(app.catalog.value.files, []);
    assert.equal(app.error.value, '');
    assert.equal(app.loading.value, change !== 'close');
    pending[1].resolve(references);
    await settled();
    assert.deepEqual(app.catalog.value.files, [], '被取消的成功回执不能重新填充旧文件候选');

    if (change === 'close') {
      t.mock.timers.tick(150);
      await settled();
      assert.equal(calls.length, 2, '关闭后不继续查找');
      props.open = true;
      await vue.nextTick();
    }
    t.mock.timers.tick(150);
    await settled();
    const current = { ...references, files: [{ ...file, id: '/fixture/new.vue', label: 'new.vue' }] };
    app.contextRetry.value++;
    await vue.nextTick();
    assert.equal(calls[2].signal.aborted, true);
    t.mock.timers.tick(150);
    await settled();
    pending[3].resolve(current);
    await settled();
    pending[2].reject(new Error('旧目标的迟到错误'));
    await settled();
    assert.deepEqual(app.catalog.value, current);
    assert.equal(app.error.value, '');
    assert.equal(app.loading.value, false);
  });

  test(`引用候选${change}切换后原请求才失败，保留新焦点、选中项和仍有效的聊天错误`, async t => {
    const firstFiles = Promise.withResolvers();
    const firstChats = Promise.withResolvers();
    const keepChatSearch = change === 'projectId' || change === 'sourceThreadId';
    const target = { id: 'new-chat', title: '新聊天 vue' };
    const files = keepChatSearch ? [otherFile, file] : [otherFile];
    const selected = keepChatSearch ? file : threadContext(target);
    const initial = change === 'threadId' ? { threadId: 'old-chat' } : { projectId: 'project-a', sourceThreadId: 'source-a' };
    const { app, props, calls, chatCalls, events, document, mountPanel } = fixture(t, initial,
      async () => calls.length === 1 ? firstFiles.promise : { ...references, files },
      async () => chatCalls.length === 1 ? firstChats.promise : { threads: [target], nextCursor: null });
    app.query.value = 'v'; props.open = true;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();

    if (change === 'query') app.query.value = 'vue';
    else if (change === 'close') {
      props.open = false; await vue.nextTick();
      props.open = true;
    } else props[change] = 'changed-target';
    await vue.nextTick();
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(chatCalls[0].signal.aborted, !keepChatSearch);
    t.mock.timers.tick(150); await settled();
    assert.equal(calls.length, 2);
    assert.equal(chatCalls.length, keepChatSearch ? 1 : 2);
    assert.equal(app.loading.value, false);
    assert.equal(app.chatLoading.value, keepChatSearch);
    assert.deepEqual(app.entries.value, [otherFile, selected]);

    const press = key => panel.search.onKeydown({ key, preventDefault() {} });
    press('ArrowDown'); await vue.nextTick();
    assert.equal(panel.search['aria-activedescendant'], 'context-test-option-1');
    const otherInput = { tagName: 'INPUT' };
    app.searchInput.value = { focus() { document.activeElement = this; } };
    document.activeElement = otherInput;

    function checkAfterFailure() {
      assert.equal(app.error.value, '');
      assert.equal(panel.buttons.has('重新读取上下文'), false);
      assert.equal(app.chatError.value, keepChatSearch ? '聊天目录不可用' : '');
      const retry = panel.buttons.get('重试聊天搜索');
      if (keepChatSearch) assert.ok(retry && !retry.disabled);
      else assert.equal(retry, undefined);
      assert.equal(app.loading.value, false);
      assert.equal(app.chatLoading.value, false);
      assert.deepEqual(events, []);
      assert.equal(document.activeElement, otherInput);
      assert.equal(panel.search['aria-activedescendant'], 'context-test-option-1');
      assert.deepEqual(app.entries.value, [otherFile, selected]);
    }
    firstChats.reject(new Error('聊天目录不可用')); await settled();
    checkAfterFailure();
    firstFiles.reject(new Error('旧文件请求失败')); await settled();
    checkAfterFailure();

    app.searchInput.value.focus();
    press('Enter');
    assert.deepEqual(events, [['select', selected.mention]]);
  });
}

test('关闭搜索防抖和卸载在途读取均结束当前寿命，不额外请求或写回结果', async t => {
  let finish;
  const { app, props, calls, scope } = fixture(t, {}, () => new Promise(resolve => { finish = resolve; }));
  app.query.value = 'review';
  props.open = true;
  await vue.nextTick();
  t.mock.timers.tick(149);
  props.open = false;
  await vue.nextTick();
  t.mock.timers.tick(1);
  await settled();
  assert.equal(calls.length, 0);
  assert.equal(app.loading.value, false);
  props.open = true;
  await vue.nextTick();
  t.mock.timers.tick(150);
  await settled();
  scope.stop();
  assert.equal(calls[0].signal.aborted, true);
  finish(references);
  await settled();
  assert.deepEqual(app.catalog.value.files, []);
  assert.equal(app.error.value, '');
});

test('斜杠不触发上下文查询，方向键循环选择，输入法和换行不执行命令', async t => {
  const f = fixture(t, { inlineQuery: '', open: true, commands: [{ id: 'model' }, { id: 'plan' }] }, async () => references);
  t.mock.timers.tick(200);
  assert.equal(f.calls.length + f.chatCalls.length, 0);
  const key = (key, options) => f.app.navigate({ key, preventDefault() {}, ...options });
  key('ArrowUp');
  await settled();
  key('Enter', { isComposing: true });
  key('Enter', { shiftKey: true });
  assert.deepEqual(f.events, []);
  key('Tab');
  assert.deepEqual(f.events, [['command', 'plan']]);
  f.props.commands = undefined;
  f.props.inlineQuery = 'review';
  await settled();
  t.mock.timers.tick(150);
  await settled();
  assert.equal(f.calls.length, 1);
  key('Enter');
  assert.deepEqual(f.events.at(-1), ['select', file.mention]);
});
