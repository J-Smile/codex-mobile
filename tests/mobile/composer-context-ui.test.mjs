import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import { threadContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useComposerShortcuts } from '../../apps/mobile/src/features/composer/useComposerShortcuts.ts';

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

  const view = { ...module.exports.default, template: descriptor.template.content, components: { Close: {}, Search: {} } };
  const inlineView = { ...view, render: vue.compile(descriptor.template.content), setup: () => ({ ...app, icons: { plugin: 'svg', browser: 'svg', file: 'svg', thread: 'svg' } }) };
  async function highlightedInlineOption() {
    const html = await renderToString(vue.createSSRApp(inlineView, { searchFirst: false, ...props }));
    assert.match(html, /role="listbox"/);
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const selected = buttons.filter(button => button.includes('aria-selected="true"'));
    assert.equal(selected.length, 1);
    assert.match(selected[0], /role="option"/);
    assert.deepEqual(buttons.filter(button => /class="[^"]*\bhighlighted\b/.test(button)), selected);
    assert.deepEqual(buttons.filter(button => button.includes('id="' + app.activeOption.value + '"')), selected);
    return selected[0];
  }

  function mountInline() {
    // 挂载真实行内模板，让 Vue 在连续两次渲染间复用已挂载的候选行。
    const host = { children: [] };
    function remove(node) {
      const siblings = node.parent.children;
      siblings.splice(siblings.indexOf(node), 1);
      node.parent = null;
    }
    const renderer = vue.createRenderer({
      createElement: tag => ({ tag, children: [], ownerDocument: { getElementById: () => null } }),
      createComment: () => ({}), createText: text => ({ text }),
      setText(node, text) { node.text = text; },
      setElementText(node, text) { node.text = text; },
      patchProp(node, key, _, value) { node[key] = value; },
      insert(node, parent, anchor) {
        if (node.parent) remove(node);
        node.parent = parent;
        const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
        parent.children.splice(index, 0, node);
      },
      remove,
      parentNode: node => node.parent,
      nextSibling(node) {
        const siblings = node.parent.children;
        return siblings[siblings.indexOf(node) + 1] ?? null;
      },
    });
    const root = renderer.createApp({ render: () => vue.h(inlineView, { searchFirst: false, ...props }) });
    root.mount(host);
    t.after(() => root.unmount());
    return function activeButton() {
      const nodes = [...host.children];
      for (const node of nodes) if (node.children) nodes.push(...node.children);
      const buttons = nodes.filter(node => node.tag === 'button');
      const selected = buttons.filter(button => button['aria-selected']);
      assert.equal(selected.length, 1);
      assert.equal(buttons.filter(button => button.id === app.activeOption.value).length, 1);
      assert.equal(buttons.filter(button => /\bhighlighted\b/.test(button.class)).length, 1);
      assert.equal(selected[0].role, 'option');
      assert.equal(selected[0].id, app.activeOption.value);
      assert.match(selected[0].class, /\bhighlighted\b/);
      return selected[0];
    };
  }

  // 复用同一次 setup，只替换面板容器，从真实模板获取当前可见控件的回调。
  function mountPanel() {
    const panel = {
      buttons: new Map(),
      async press(key) {
        const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
        panel.search.onKeydown(event);
        assert.ok(event.defaultPrevented, '搜索框应接管 ' + key);
        await vue.nextTick();
      },
    };
    function capture(_, { attrs, slots }) {
      panel.sheet = attrs;
      panel.buttons.clear();
      panel.search = undefined;
      panel.status = undefined;
      const nodes = [...slots.default()];
      for (const node of nodes) {
        if (node.props?.ref === 'results') panel.results = node.props;
        if (node.type === 'button') panel.buttons.set(node.props['aria-label'] ?? node.children, node.props);
        else if (node.type === 'input') panel.search = node.props;
        else if (node.type === 'p' && node.props?.role === 'status') panel.status = node;
        else if (Array.isArray(node.children)) nodes.push(...node.children);
      }
      return null;
    }
    const panelView = { ...view, setup: () => ({ ...app, NativeSheet: capture, DesktopComposerPopover: capture }) };
    const host = {};
    const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null });
    const root = renderer.createApp({ render: () => vue.h(panelView, { searchFirst: true, ...props }) });
    root.mount(host);
    t.after(() => root.unmount());
    assert.equal(panel.search.ref, 'searchInput', '聚焦目标应绑定到面板搜索框');
    return panel;
  }
  function press(key, options = {}) {
    let prevented = false;
    app.navigate({ key, preventDefault() { prevented = true; }, ...options });
    return prevented;
  }
  return { app, props, calls, chatCalls, events, scope, press, mountPanel, mountInline, highlightedInlineOption, document, frames, flushFrame };
}

function highlightedButton(panel) {
  const buttons = [...panel.buttons.values()];
  const highlighted = buttons.filter(button => button.class?.includes('highlighted'));
  const activeId = panel.search['aria-activedescendant'];
  assert.ok(activeId);
  assert.equal(highlighted.length, 1);
  const targets = buttons.filter(button => button.id === activeId);
  assert.equal(targets.length, 1);
  assert.equal(targets[0], highlighted[0]);
  return highlighted[0];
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
  assert.equal(panel.search['aria-activedescendant'], undefined, '面板重试仍由独立按钮处理');
  const focus = [];
  app.searchInput.value = { focus(options) { focus.push([options, app.contextRetry.value]); } };
  clickRetry(panel, '重新读取上下文', 0);
  assert.deepEqual(focus, [[{ preventScroll: true }, 0]], '先将焦点交还搜索框，再触发文件重试');
  await vue.nextTick();
  assert.equal(panel.buttons.has('重新读取上下文'), false);
  assert.equal(app.error.value, '');
  assert.equal(app.loading.value, true);
  t.mock.timers.tick(1);
  await settled();
  assert.equal(calls.length, 2, '主动重试无需再次等待输入防抖');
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

  props.sourceThreadId = 'source-c';
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(calls.length, 4);
  assert.deepEqual(app.catalog.value.files, [file]);
  props.threadId = '';
  await vue.nextTick();
  assert.equal(calls[3].signal.aborted, true);
  assert.deepEqual(app.catalog.value.files, []);
  t.mock.timers.tick(150); await settled();
  assert.deepEqual(Object.fromEntries(new URL(calls[4].url, 'http://local').searchParams), {
    query: 'review', projectId: 'project-b', sourceThreadId: 'source-c',
  });
});

test('已有聊天补齐项目归属不重复读取文件或重置键盘选择', async t => {
  const files = Promise.withResolvers();
  const chats = [{ id: 'first', title: '界面设计', cwd: '/first' }, { id: 'second', title: '界面实现', cwd: '/second' }];
  const { app, props, calls, chatCalls, events, mountPanel } = fixture(t,
    { open: true, threadId: 'target', projectId: 'other' },
    () => files.promise, async () => ({ threads: chats, nextCursor: null }));
  app.query.value = '界面'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, chats[1].cwd);
  props.projectId = 'project-a'; await vue.nextTick();
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(highlightedButton(panel).title, chats[1].cwd);
  t.mock.timers.tick(150); await settled();
  assert.equal(calls.length, 1);
  assert.equal(chatCalls.length, 1);

  files.resolve(references); await settled();
  assert.equal(highlightedButton(panel).title, chats[1].cwd);
  assert.equal(highlightedButton(panel).id, 'context-test-option-2');
  await panel.press('Enter');
  assert.deepEqual(events, [['select', threadContext(chats[1]).mention]]);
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

test('长路径只暂停超限的聊天搜索，缩短到 200 个 UTF-16 单元后恢复查询', async t => {
  const path = 'src/' + 'a'.repeat(194) + '📂';
  const nested = indexFile(path);
  const old = Promise.withResolvers();
  const chat = { id: 'new', title: '目录聊天', cwd: '/current' };
  const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true },
    async () => ({ ...references, files: [nested] }),
    async () => chatCalls.length === 1 ? old.promise : { threads: [chat], nextCursor: null });
  app.query.value = 'src'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  app.query.value = path + '/'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(chatCalls[0].signal.aborted, true);
  assert.equal(chatCalls.length, 1);
  assert.equal(new URL(calls[1].url, 'http://local').searchParams.get('query'), path + '/');
  assert.equal(highlightedButton(panel).title, nested.description);
  assert.ok(panel.status);
  assert.equal(app.chatAction.value, '');
  assert.equal(app.chatLoading.value, false);

  app.query.value = ' ' + path + ' '; await vue.nextTick(); t.mock.timers.tick(149);
  assert.equal(chatCalls.length, 1);
  t.mock.timers.tick(1); await settled();
  old.reject(new Error('已取消')); await settled();
  assert.equal(chatCalls.length, 2);
  assert.equal(new URL(chatCalls[1].url, 'http://local').searchParams.get('query'), path);
  assert.equal(panel.status, undefined);
  assert.equal(app.chatError.value, '');
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, chat.cwd);
  await panel.press('Enter');
  assert.deepEqual(events, [['select', threadContext(chat).mention]]);
});

test('文件重试保留聊天高亮，点选同名文件时使用点中行的完整长路径', async t => {
  const nested = indexFile('src/' + 'nested/'.repeat(24) + 'components');
  const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, {}, async () => calls.length === 1
    ? { ...references, files: [], fileMessage: '无法搜索这个项目的文件' }
    : { ...references, files: [indexFile('src'), nested] },
    async () => ({ threads: [{ id: 'chat', title: 'index.ts', cwd: '/fixture' }], nextCursor: null }));
  app.query.value = 'index'; props.open = true;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(app.contextError.value, '无法搜索这个项目的文件');
  assert.equal(app.entries.value[0].id, 'chat');
  app.searchInput.value = { focus() { assert.fail('触屏重试文件不应唤起键盘'); } };
  const panel = mountPanel();
  clickRetry(panel, '重新读取上下文', 1);
  await vue.nextTick();
  assert.ok(!app.contextError.value);
  t.mock.timers.tick(150); await settled();
  assert.equal(chatCalls.length, 1);
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(app.entries.value[app.highlighted.value].id, 'chat');
  assert.equal(highlightedButton(panel).title, '/fixture');
  const target = [...panel.buttons.values()].find(button => button.title === nested.description);
  assert.equal(target?.id, 'context-test-option-1');
  target.onClick({ detail: 1 });
  assert.deepEqual(events, [['select', nested.mention]]);
});

const plugin = { id: 'ui@test', kind: 'plugin', label: 'UI', description: '界面工具', mention: '[UI](plugin://ui@test)' };
const tab = { id: 'tab', kind: 'browser', label: 'UI 预览', description: 'https://example.test/',
  mention: '[UI 预览](plugin://browser@openai-bundled?tabId=tab)' };
const mixedCatalog = { mode: 'context', plugins: [plugin], browserTabs: [tab], files: [file] };

test('文件重试期间仅聊天可选，插件、标签页和文件补齐后保留聊天高亮与分组顺序', async t => {
  const chat = { id: 'chat', title: 'UI 讨论', cwd: '/fixture' };
  const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true, threadId: 'self' },
    async () => calls.length === 1
      ? { mode: 'context', plugins: [plugin], browserTabs: [], files: [], fileMessage: '文件读取失败' }
      : mixedCatalog,
    async () => ({ threads: [chat], nextCursor: null }));
  app.query.value = 'UI'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, chat.cwd);
  clickRetry(panel, '重新读取上下文', 1); await vue.nextTick();
  assert.equal(highlightedButton(panel).id, 'context-test-option-0');
  assert.equal(highlightedButton(panel).title, chat.cwd);

  t.mock.timers.tick(150); await settled();
  assert.equal(highlightedButton(panel).id, 'context-test-option-3');
  assert.equal(highlightedButton(panel).title, chat.cwd);
  for (const [index, entry] of [plugin, tab, file, threadContext(chat)].entries()) {
    await panel.press('ArrowDown');
    const active = highlightedButton(panel);
    assert.equal(active.id, 'context-test-option-' + index);
    assert.equal(active.title, entry.description);
  }
  await panel.press('Enter');
  assert.deepEqual(events, [['select', threadContext(chat).mention]]);
  assert.equal(chatCalls.length, 1);
});

for (const changeSelection of [false, true]) {
  test('文件搜索失败时选中标签页，重试后回车确认' + (changeSelection ? '等待时改选的聊天' : '同一标签页的最新引用'), async t => {
    const retry = Promise.withResolvers();
    const chats = [{ id: 'first', title: 'UI 讨论', cwd: '/first' }, { id: 'next', title: 'UI 实现', cwd: '/next' }];
    const updated = { ...tab, description: 'https://example.test/ui',
      mention: '[UI 预览](plugin://browser@openai-bundled?tabId=tab&url=https%3A%2F%2Fexample.test%2Fui)' };
    const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true, threadId: 'self' },
      async () => calls.length === 1 ? { ...mixedCatalog, files: [], fileMessage: '文件搜索失败' } : retry.promise,
      async () => ({ threads: chats, nextCursor: null }));
    app.query.value = 'UI'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    await panel.press('ArrowDown');
    assert.equal(highlightedButton(panel).title, tab.description);
    clickRetry(panel, '重新读取上下文', 1);
    await vue.nextTick(); t.mock.timers.tick(1); await settled();
    assert.equal(calls.length, 2);
    assert.equal(highlightedButton(panel).title, chats[0].cwd);
    if (changeSelection) await panel.press('ArrowDown');

    retry.resolve({ ...mixedCatalog, plugins: [], browserTabs: [updated] }); await settled();
    const target = changeSelection ? threadContext(chats[1]) : updated;
    assert.equal(highlightedButton(panel).title, target.description);
    assert.equal(highlightedButton(panel).id, changeSelection ? 'context-test-option-3' : 'context-test-option-0');
    await panel.press('Enter');
    assert.deepEqual(events, [['select', target.mention]]);
    assert.equal(chatCalls.length, 1);
  });
}

test('大目录空页按需继续，补页失败从原游标重试并排除自己和跨页重复项', async t => {
  const pending = [];
  const { app, props, calls, chatCalls, events, press } = fixture(t, { threadId: 'self', inlineQuery: ' review ' },
    async () => ({ ...references, files: [] }), () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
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

function trackIdReads(entries) {
  let reads = 0;
  for (const entry of entries) {
    const id = entry.id;
    Object.defineProperty(entry, 'id', { get() { reads++; return id; } });
  }
  return () => reads;
}

for (const mode of ['references', 'context']) {
  test(mode + ' 仅聊天命中时方向键只重读高亮变化的两行，同 ID 更新后点击和 Tab 使用新引用', async t => {
    const chats = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: '界面 ' + i, cwd: '/fixture/' + i }));
    const updated = { ...chats[1], title: '界面验收', cwd: '/fixture/updated' };
    const { app, props, mountInline, chatCalls, events, press } = fixture(t, { open: true, inlineQuery: '界面' },
      async () => ({ ...references, mode, files: [] }),
      async () => ({ threads: chatCalls.length === 1 ? chats : [{ id: 'new', title: '界面验收准备' }, updated], nextCursor: null }));
    t.mock.timers.tick(150); await settled();
    const reads = [];
    for (const entry of app.entries.value) {
      const { label, id } = entry;
      Object.defineProperty(entry, 'label', { get() { reads.push(id); return label; } });
    }

    const activeButton = mountInline();
    assert.equal(activeButton().title, chats[0].cwd);
    assert.equal(reads.length, chats.length);
    reads.length = 0;
    press('ArrowDown'); await vue.nextTick();
    assert.equal(activeButton().title, chats[1].cwd);
    assert.deepEqual(reads, [chats[0].id, chats[1].id]);

    props.inlineQuery = '界面验收'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const current = activeButton();
    assert.equal(current.title, updated.cwd);
    assert.equal(current.id, 'context-test-option-1');
    current.onClick();
    press('Tab');
    assert.deepEqual(events, [['select', threadContext(updated).mention], ['select', threadContext(updated).mention]]);
  });
}

test('内联补齐前置分组后聊天跟随新位置，补页按钮由同位置的新聊天接替', async t => {
  const files = Promise.withResolvers();
  const more = Promise.withResolvers();
  const chats = [{ id: 'first', title: 'UI 设计', cwd: '/first' }, { id: 'second', title: 'UI 开发', cwd: '/second' }];
  const added = { id: 'next', title: 'UI 验收', cwd: '/next' };
  const { calls, chatCalls, events, input, keydown, mountInline } = planComposer(t,
    () => files.promise,
    () => chatCalls.length === 1 ? { threads: chats, nextCursor: 'page-2' } : more.promise);
  await input('@UI');
  t.mock.timers.tick(150); await settled();
  const activeButton = mountInline();
  keydown('ArrowDown'); await vue.nextTick();
  assert.equal(activeButton().title, chats[1].cwd);
  assert.equal(activeButton().id, 'context-test-option-1');

  const catalog = structuredClone(mixedCatalog);
  files.resolve(catalog); await settled();
  const catalogReads = trackIdReads([...catalog.plugins, ...catalog.browserTabs, ...catalog.files]);
  assert.equal(activeButton().title, chats[1].cwd);
  assert.equal(activeButton().id, 'context-test-option-4');
  keydown('ArrowDown'); await vue.nextTick();
  const actionId = activeButton().id;
  assert.match(activeButton().class, /chat-action/);
  keydown('Enter'); await vue.nextTick();
  assert.ok(activeButton().disabled);
  assert.deepEqual(events, []);

  more.resolve({ threads: [chats[1], added], nextCursor: null }); await settled();
  assert.equal(catalogReads(), 0, '追加聊天时不重读已补齐的插件、标签页和文件 ID');
  const current = activeButton();
  assert.equal(current.id, actionId);
  assert.equal(current.title, added.cwd);
  assert.doesNotMatch(current.class, /chat-action/);
  keydown('Tab');
  assert.deepEqual(events, [['select', threadContext(added).mention]]);
  assert.equal(calls.length, 1);
  assert.equal(chatCalls.length, 2);
});

test('仅聊天命中时文件空结果、重试、重复页和新增页均不重读历史 ID', async t => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: '目录 ' + i }));
  const duplicate = { ...rows[0], title: '跨页重复' };
  const added = { id: 'added', title: '新聊天' };
  const pages = [
    { threads: rows, nextCursor: 'duplicates' },
    { threads: [duplicate, rows.at(-1)], nextCursor: 'more' },
    { threads: [duplicate, added, { ...added, title: '页内重复' }], nextCursor: null },
  ];
  const files = Promise.withResolvers();
  const { app, calls, events, press } = fixture(t, { open: true, inlineQuery: '目录' },
    async () => calls.length === 1 ? files.promise : { ...references, files: [] }, async () => pages.shift());
  t.mock.timers.tick(150); await settled();
  const history = app.entries.value;
  assert.equal(history.length, rows.length);
  assert.equal(app.activeOption.value, 'context-test-option-0');

  // 不挂载模板，只统计补页去重和键盘索引读取的历史 ID。
  const historyReads = trackIdReads(history);
  const keyScan = t.mock.method(vue.toRaw(app.chatsByKey), 'keys');
  files.resolve({ ...references, files: [], fileMessage: '文件搜索失败' }); await settled();
  assert.equal(app.contextError.value, '文件搜索失败');
  assert.equal(historyReads(), 0, '文件失败不重建聊天索引');
  app.contextRetry.value++;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(calls.length, 2);
  assert.equal(app.contextError.value, undefined);
  assert.equal(app.activeOption.value, 'context-test-option-0');
  assert.equal(historyReads(), 0, '重试未命中文件不重建聊天索引');

  app.continueChats({ detail: 1 }); await settled();
  assert.equal(app.chatCursor.value, 'more');
  assert.equal(historyReads(), 0);
  app.continueChats({ detail: 1 }); await settled();
  assert.equal(app.activeOption.value, 'context-test-option-0');
  assert.equal(historyReads(), 0, '补页只为新聊天生成行键和组内位置');
  assert.deepEqual(app.entries.value, [...rows, added].map(threadContext));
  press('ArrowUp'); await vue.nextTick();
  assert.equal(app.activeOption.value, 'context-test-option-30');
  press('Enter');
  press('ArrowDown'); await vue.nextTick();
  press('Enter');
  assert.deepEqual(events, [['select', threadContext(added).mention], ['select', threadContext(rows[0]).mention]]);
  assert.equal(keyScan.mock.callCount(), 0, '补页和跨页循环选择不再遍历已载聊天键');
});

for (const filesPending of [false, true]) {
  test('纯重复末页移除补页按钮后' + (filesPending ? '迟到文件保留键盘改选的聊天' : '回车确认首项且不再请求'), async t => {
    const chat = { id: 'chat', title: '原聊天', cwd: '/fixture/chat' };
    const other = { id: 'other', title: '另一聊天', cwd: '/fixture/other' };
    const files = Promise.withResolvers();
    if (!filesPending) files.resolve({ ...references, files: [] });
    const { app, chatCalls, events, mountPanel } = fixture(t, { open: true }, () => files.promise,
      async () => chatCalls.length === 1
        ? { threads: [chat, other], nextCursor: 'last' }
        : { threads: [{ ...chat, title: '重复聊天' }], nextCursor: null });
    app.query.value = '聊天'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    await panel.press('ArrowUp');
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    await panel.press('Enter'); await settled();
    assert.deepEqual(events, []);
    assert.equal(panel.buttons.has('继续搜索聊天'), false);
    assert.equal(highlightedButton(panel).title, chat.cwd);
    if (filesPending) {
      await panel.press('ArrowDown');
      assert.equal(highlightedButton(panel).title, other.cwd);
      files.resolve({ ...references, files: [indexFile('聊天')] }); await settled();
      assert.equal(highlightedButton(panel).id, 'context-test-option-2');
      assert.equal(highlightedButton(panel).title, other.cwd);
    }
    await panel.press('Enter');
    assert.deepEqual(events, [['select', threadContext(filesPending ? other : chat).mention]]);
    assert.equal(chatCalls.length, 2);
  });
}

function panelViewport(app, panel) {
  // 用行号模拟四行视窗，只按模板中实际高亮的按钮定位。
  const visibleRows = 4;
  const results = vue.markRaw({
    scrollTop: 0,
    ownerDocument: {
      getElementById(id) {
        const button = highlightedButton(panel);
        assert.equal(id, button.id);
        return { id, scrollIntoView: options => results.scrollButton(button, options) };
      },
    },
    contains: element => element.id === panel.search['aria-activedescendant'],
    scrollButton(button, { block }) {
      const visible = [...panel.buttons.values()].filter(item => item.id);
      if (panel.buttons.has('重新读取上下文')) visible.unshift('文件错误提示');
      const retry = panel.buttons.get('重试聊天搜索');
      if (retry) visible.splice(visible.indexOf(retry), 0, '补页错误提示');
      const row = visible.indexOf(button);
      assert.equal(block, 'nearest');
      results.scrolledTo = button.id;
      results.scrollTop = Math.min(results.scrollTop, Math.max(0, visible.length - visibleRows));
      if (row < results.scrollTop) results.scrollTop = row;
      else if (row >= results.scrollTop + visibleRows) results.scrollTop = row + 1 - visibleRows;
    },
  });
  app.results.value = results;
  return { results, visibleRows };
}

async function panelWaitingForFiles(t) {
  const files = Promise.withResolvers();
  const chats = Array.from({ length: 8 }, (_, i) => ({ id: 'chat-' + i, title: '界面 ' + i, cwd: '/fixture/' + i }));
  const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true },
    async () => {
      if (calls.length === 1) return files.promise;
      return { ...references, files: [], fileMessage: '文件仍不可用' };
    }, async () => ({ threads: chats, nextCursor: null }));
  app.query.value = '界面'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  return { panel, files, chats, calls, chatCalls, events, ...panelViewport(app, panel) };
}

test('短屏文件错误显隐时，键盘选中的末条聊天保持可见且回车引用不变', async t => {
  const { panel, files, chats, calls, chatCalls, events, results, visibleRows } = await panelWaitingForFiles(t);
  await panel.press('ArrowUp');
  const active = highlightedButton(panel);
  assert.equal(active.title, chats.at(-1).cwd);
  const bottom = chats.length - visibleRows;
  assert.equal(results.scrollTop, bottom);

  files.reject(new Error('文件读取失败')); await settled();
  assert.equal(highlightedButton(panel).id, active.id);
  assert.equal(results.scrollTop, bottom + 1);
  clickRetry(panel, '重新读取上下文', 0); await vue.nextTick();
  assert.equal(results.scrollTop, bottom);
  t.mock.timers.tick(1); await settled();
  assert.equal(results.scrollTop, bottom + 1);
  assert.equal(highlightedButton(panel).id, active.id);
  await panel.press('Enter');
  assert.deepEqual(events, [['select', threadContext(chats.at(-1)).mention]]);
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 1);
});

for (const [name, gesture, success] of [
  ['指针浏览后文件失败', 'onPointerdown', false],
  ['滚轮浏览后文件失败', 'onWheelPassive', false],
  ['指针浏览后文件插入聊天上方', 'onPointerdown', true],
]) {
  test(name + '不拉回高亮聊天，方向键恢复定位', async t => {
    const { panel, files, chats, results, visibleRows } = await panelWaitingForFiles(t);
    panel.results[gesture]();
    results.scrollTop = chats.length - visibleRows;
    if (success) files.resolve({ ...references, files: [indexFile('界面')] });
    else files.reject(new Error('文件读取失败'));
    await settled();
    assert.equal(highlightedButton(panel).title, chats[0].cwd);
    assert.equal(highlightedButton(panel).id, success ? 'context-test-option-1' : 'context-test-option-0');
    assert.equal(results.scrollTop, chats.length - visibleRows);
    assert.equal(results.scrolledTo, undefined);
    await panel.press('ArrowDown');
    assert.equal(highlightedButton(panel).title, chats[1].cwd);
    assert.equal(results.scrollTop, 2, '文件或错误提示和第一条聊天位于高亮项上方');
  });
}

for (const [target, keys, index] of [
  ['首条新增聊天', [], 32],
  ['原末项聊天', ['ArrowUp'], 31],
  ['第二个文件', ['ArrowDown', 'ArrowDown'], 1],
]) {
  test(`混合目录在底部补页重试后，高亮、键盘定位与回车引用都指向${target}`, async t => {
    const files = [{ ...otherFile, description: otherFile.label }, { ...file }];
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, title: 'vue ' + i, cwd: '/fixture/' + i }));
    const initial = [...files, ...rows.map(threadContext)];
    const pending = [];
    const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { threadId: 'self' },
      async () => ({ ...references, files }), () => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    app.query.value = 'vue'; props.open = true;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    pending[0].resolve({ threads: rows, nextCursor: 'duplicates' }); await settled();
    const panel = mountPanel();

    const firstPage = app.entries.value;
    assert.deepEqual(firstPage, initial);
    const historyReads = trackIdReads(firstPage);

    const { results, visibleRows } = panelViewport(app, panel);
    await panel.press('ArrowUp');
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    const bottom = initial.length + 1 - visibleRows;
    assert.equal(results.scrollTop, bottom);
    await panel.press('Enter');
    const self = { id: 'self', title: '当前聊天' };
    pending[1].resolve({ threads: [rows[0], self, rows.at(-1)], nextCursor: 'page-3+/=' }); await settled();
    assert.equal(app.entries.value, firstPage);
    assert.equal(historyReads(), 0, '挂载后纯重复补页不重读历史 ID');
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    assert.equal(results.scrollTop, bottom);
    assert.equal(chatCalls.length, 2);

    await panel.press('Enter');
    assert.equal(new URL(chatCalls[2].url, 'http://local').searchParams.get('cursor'), 'page-3+/=');
    pending[2].reject(new Error('补页失败')); await settled();
    assert.equal(highlightedButton(panel), panel.buttons.get('重试聊天搜索'));
    assert.equal(results.scrollTop, bottom + 1, '错误提示占一行后重试按钮仍在视窗内');
    await panel.press('Enter');
    assert.equal(results.scrollTop, bottom, '错误提示移除后仍定位正在查找的按钮');
    assert.equal(chatCalls[3].url, chatCalls[2].url);
    assert.equal(highlightedButton(panel), panel.buttons.get('正在查找…'));
    for (const key of keys) await panel.press(key);
    const active = highlightedButton(panel);
    assert.equal(active.id, 'context-test-option-' + index);
    assert.equal(results.scrolledTo, active.id);
    const position = results.scrollTop;
    if (keys.length) assert.equal(position, index === 1 ? 0 : bottom);

    assert.equal(historyReads(), 0, '补页失败、重试和键盘改选不重读历史 ID');
    const added = { id: 'added', title: '新聊天 vue', cwd: '/fixture/added' };
    const later = { id: 'later', title: '另一条 vue 聊天' };
    pending[3].resolve({ threads: [rows[0], self, added, added, later], nextCursor: null }); await settled();
    assert.equal(historyReads(), 0, '新增页到达后模板和键盘索引复用文件和历史聊天行键');
    const merged = [...initial, threadContext(added), threadContext(later)];
    assert.deepEqual(app.entries.value, merged);
    assert.equal(app.chatAction.value, '');
    const current = highlightedButton(panel);
    assert.equal(current.id, active.id);
    assert.equal(current.title, merged[index].description);
    assert.ok(index >= results.scrollTop && index < results.scrollTop + visibleRows, '高亮项应在模拟视窗内');
    if (keys.length) assert.equal(results.scrollTop, position);
    assert.deepEqual(events, []);
    await panel.press('Enter');
    assert.deepEqual(events, [['select', merged[index].mention]]);
    assert.equal(calls.length, 1);
    assert.equal(chatCalls.length, 4);
  });
}

test('换词时取消旧补页并重置游标，同 ID 聊天换序后 Tab 确认新引用', async t => {
  const pending = [];
  const { app, props, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t,
    { open: true, inlineQuery: 'first' }, async () => references,
    () => new Promise(resolve => pending.push(resolve)));
  t.mock.timers.tick(150); await settled();
  const files = app.catalog.value.files;
  assert.equal(app.entries.value, files, '仅文件命中时直接复用文件列表');
  const previous = { id: 'new', title: '上次查询' };
  pending[0]({ threads: [previous], nextCursor: 'cursor' }); await settled();
  assert.deepEqual(files, [file], '首条聊天到达后不改写原文件列表');
  assert.equal(press('ArrowDown'), true);
  assert.equal(app.activeOption.value, 'context-test-option-1');
  assert.match(await highlightedInlineOption(), /上次查询/);
  app.continueChats({ detail: 1 });
  props.inlineQuery = 'ne'; await vue.nextTick(); t.mock.timers.tick(149);
  assert.equal(chatCalls[1].signal.aborted, true);
  props.inlineQuery = 'new'; await vue.nextTick(); t.mock.timers.tick(149);
  assert.equal(calls.length, 1, '连续换词不读取中间词的文件');
  assert.equal(chatCalls.length, 2, '连续换词不读取中间词的聊天');
  t.mock.timers.tick(1); await settled();
  assert.equal(new URL(calls[1].url, 'http://local').searchParams.get('query'), 'new');
  assert.equal(new URL(chatCalls[2].url, 'http://local').searchParams.get('query'), 'new');
  assert.equal(new URL(chatCalls[2].url, 'http://local').searchParams.has('cursor'), false);
  pending[1]({ threads: [{ id: 'old', title: '已取消' }], nextCursor: 'stale' }); await settled();
  assert.equal(app.chatLoading.value, true);
  assert.equal(app.chatAction.value, '');
  assert.deepEqual(app.entries.value, [file]);
  const first = { id: 'first', title: '首条聊天' };
  const current = { ...previous, title: '当前查询' };
  pending[2]({ threads: [first, current], nextCursor: null }); await settled();
  props.inlineQuery = ' new '; await vue.nextTick(); t.mock.timers.tick(200); await settled();
  assert.equal(calls.length, 2, '首尾空格不重查文件');
  assert.equal(chatCalls.length, 3, '首尾空格不重查聊天');
  assert.deepEqual(app.entries.value, [file, threadContext(first), threadContext(current)]);
  assert.equal(app.activeOption.value, 'context-test-option-2');
  assert.match(await highlightedInlineOption(), /当前查询/);
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', threadContext(current).mention]]);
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
    if (!chatFirst) await panel.press('ArrowDown');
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
    await panel.press('Enter');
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

function indexFile(dir) {
  const description = dir + '/index.ts';
  const id = '/fixture/' + description;
  return { kind: 'file', id, label: 'index.ts', description, mention: '[index.ts](<' + id + '>)' };
}

test('换词时聊天先到，同名文件重新排序后键盘高亮和回车跟随完整路径', async t => {
  const [source, target, docs] = ['src', 'tests', 'docs'].map(indexFile);
  const nextFiles = Promise.withResolvers();
  const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true },
    async () => calls.length === 1 ? { ...references, files: [source, target] } : nextFiles.promise,
    async () => ({ threads: chatCalls.length === 1 ? [] : [{ id: 'chat', title: 'index.ts', cwd: '/fixture' }], nextCursor: null }));
  app.query.value = 'index'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, target.description);
  app.query.value = 'index.ts'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(highlightedButton(panel).title, '/fixture');
  nextFiles.resolve({ ...references, files: [docs, source, { ...target }] });
  await settled();
  const active = highlightedButton(panel);
  assert.equal(active.id, 'context-test-option-2');
  assert.equal(active.title, target.description);
  await panel.press('Enter');
  assert.deepEqual(events, [['select', target.mention]]);
});

test('换词后原路径消失，旧响应迟到不改变键盘改选的同名文件', async t => {
  const [source, previous, current] = ['src', 'tests', 'src/lib'].map(indexFile);
  const stale = Promise.withResolvers();
  const pages = [
    { ...references, files: [source, previous, current] },
    stale.promise,
    { ...references, files: [source, current] },
  ];
  const { app, calls, events, mountPanel } = fixture(t, { open: true }, () => pages.shift());
  async function search(query) {
    app.query.value = query;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
  }
  await search('index');
  const panel = mountPanel();
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, previous.description);

  await search('s/index');
  assert.equal(panel.search['aria-activedescendant'], undefined);
  await search('src/');
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(highlightedButton(panel).title, source.description);
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, current.description);

  stale.resolve({ ...references, files: [previous] }); await settled();
  assert.deepEqual(app.entries.value, [source, current]);
  const active = highlightedButton(panel);
  assert.equal(active.id, 'context-test-option-1');
  assert.equal(active.title, current.description);
  await panel.press('Enter');
  assert.deepEqual(events, [['select', current.mention]]);
});

for (const filesFirst of [true, false]) {
  test('文件首批与聊天补页交错，' + (filesFirst ? '文件' : '补页') + '先到时高亮跟随去重后的首条新聊天', async t => {
    const source = indexFile('src');
    const first = { id: 'first', title: source.label, cwd: '/fixture/first' };
    const added = { id: 'added', title: source.label, cwd: '/fixture/added' };
    const files = Promise.withResolvers();
    const more = Promise.withResolvers();
    const { app, calls, chatCalls, events, mountPanel } = fixture(t, { open: true, threadId: 'self' },
      () => files.promise, async () => chatCalls.length === 1 ? { threads: [first], nextCursor: 'next' } : more.promise);
    app.query.value = 'index'; await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    const historyReads = trackIdReads(app.entries.value);
    await panel.press('ArrowUp');
    assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
    await panel.press('Enter');
    assert.equal(highlightedButton(panel), panel.buttons.get('正在查找…'));

    const filePage = { ...references, files: [source] };
    const chatPage = { threads: [
      { ...first, title: '跨页重复' }, { id: 'self', title: '当前聊天' },
      added, { ...added, title: '页内重复' },
    ], nextCursor: null };
    if (filesFirst) files.resolve(filePage);
    else more.resolve(chatPage);
    await settled();
    const interim = highlightedButton(panel);
    if (filesFirst) {
      assert.equal(interim, panel.buttons.get('正在查找…'));
      assert.equal(interim.id, 'context-test-option-2');
      more.resolve(chatPage);
    } else {
      assert.equal(interim.title, added.cwd);
      assert.equal(interim.id, 'context-test-option-1');
      files.resolve(filePage);
    }
    await settled();
    assert.equal(historyReads(), 0, '文件插入和聊天补页交错时复用首批聊天行键');
    assert.deepEqual(app.entries.value, [source, threadContext(first), threadContext(added)]);
    const active = highlightedButton(panel);
    assert.equal(active.id, 'context-test-option-2');
    assert.equal(active.title, added.cwd);
    await panel.press('Enter');
    assert.deepEqual(events, [['select', threadContext(added).mention]]);
    assert.equal(calls.length, 1);
    assert.equal(chatCalls.length, 2);
  });
}

for (const changeSelection of [false, true]) {
  test('换词且聊天先返回，文件补齐后' + (changeSelection ? '以等待期间的新选择为准' : '恢复仍匹配的文件高亮'), async t => {
    const pending = [];
    const { app, props, events, press } = fixture(t, { open: true }, () => new Promise(resolve => pending.push(resolve)),
      async () => ({ threads: [{ id: 'chat1', title: '聊天一' }, { id: 'chat2', title: '聊天二' }], nextCursor: null }));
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
  let reads = 0;
  const files = Array.from({ length: 40 }, (_, index) => {
    const entry = indexFile('src/' + index);
    return { ...entry, get id() { reads++; return entry.id; } };
  });
  const { app, props, events, press, mountPanel } = fixture(t, {}, async () => ({ ...references, files }));
  props.open = true; app.query.value = 'index';
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  const panel = mountPanel();
  assert.ok(reads >= files.length);
  reads = 0;
  await panel.press('ArrowUp');
  assert.equal(app.activeOption.value, 'context-test-option-39');
  assert.equal(highlightedButton(panel).title, files[39].description);
  assert.equal(press('Tab'), false);
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    assert.equal(press('Enter', options), false);
  }
  assert.equal(press('Enter', { repeat: true }), true);
  assert.deepEqual(events, []);
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel).title, files[0].description);
  assert.equal(reads, 0, '方向键切换高亮时模板复用行键，不重读整页 ID');
  await panel.press('Enter');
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
  await panel.press('ArrowDown');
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
      await panel.press('Enter');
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
    await panel.press('Enter');
    assert.deepEqual(events, [['select', detail === 0 ? threadContext(target).mention : file.mention]]);
  });
}

test('聊天重试中键盘已改选文件，错误返回不再触发滚动', async t => {
  const { app, panel, retry, events } = await failedChatSearch(t);
  await panel.press('ArrowDown');
  assert.equal(highlightedButton(panel), panel.buttons.get('重试聊天搜索'));
  await panel.press('Enter');
  await panel.press('ArrowUp');
  assert.equal(highlightedButton(panel).title, file.description);
  app.results.value = { ownerDocument: { getElementById() { assert.fail('聊天错误不应重新定位已改选的文件'); } } };
  retry.reject(new Error('聊天仍不可用')); await settled();
  assert.ok(panel.buttons.has('重试聊天搜索'));
  assert.equal(highlightedButton(panel).title, file.description);
  await panel.press('Enter');
  assert.deepEqual(events, [['select', file.mention]]);
});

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

test('手机按住 Enter 打开上下文不会误关，主动关闭保留搜索词到离场结束再清空并通知一次', async t => {
  const { app, props, events, mountPanel, frames } = fixture(t, { open: true, searchFirst: false }, async () => references);
  app.query.value = 'review';
  app.searchInput.value = {};
  const panel = mountPanel();
  const close = panel.buttons.get('关闭上下文选择');
  assert.equal(close.autofocus, true);
  assert.equal(panel.search.autofocus, false);
  function enterPrevented(options) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', ...options });
    close.onKeydown(event);
    return event.defaultPrevented;
  }
  assert.equal(enterPrevented({ repeat: true }), true);
  assert.equal(enterPrevented({ repeat: true, isComposing: true }), false);
  assert.equal(enterPrevented({ repeat: true, keyCode: 229 }), false);
  assert.equal(enterPrevented({ repeat: false }), false);
  assert.deepEqual(events, []);
  close.onClick();
  props.open = false; await vue.nextTick();
  assert.deepEqual(events, [['close']]);
  assert.equal(app.query.value, 'review');
  assert.equal(frames.size, 0);
  panel.sheet.onAfterClose();
  assert.equal(app.query.value, '');
  assert.deepEqual(events, [['close'], ['after-close']]);
});

test('面板离场前同词同项目重开，旧补页成功晚到不覆盖新游标和键盘改选', async t => {
  const current = { id: 'current', title: 'review', cwd: '/fixture/current' };
  const added = { id: 'added', title: 'review', cwd: '/fixture/added' };
  const pending = [];
  const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { projectId: 'project' },
    async () => references, () => new Promise(resolve => pending.push(resolve)));
  app.query.value = 'review';
  props.open = true;
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  pending[0]({ threads: [{ ...current, title: '旧 review' }], nextCursor: 'old' }); await settled();
  const panel = mountPanel();
  await panel.press('ArrowUp');
  await panel.press('Enter');
  assert.equal(new URL(chatCalls[1].url, 'http://local').searchParams.get('cursor'), 'old');

  panel.buttons.get('关闭上下文选择').onClick();
  props.open = false; await vue.nextTick();
  assert.equal(chatCalls[1].signal.aborted, true);
  assert.equal(panel.search['aria-activedescendant'], undefined);
  // NativeSheet 在离场中重开会取消 after-close，沿用搜索词并从首页重查。
  props.open = true; await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(chatCalls[2].url, chatCalls[0].url);
  pending[2]({ threads: [current], nextCursor: 'fresh' }); await settled();
  await panel.press('ArrowUp');
  assert.equal(highlightedButton(panel), panel.buttons.get('继续搜索聊天'));
  await panel.press('Enter');
  assert.equal(new URL(chatCalls[3].url, 'http://local').searchParams.get('cursor'), 'fresh');
  await panel.press('ArrowUp');
  assert.equal(highlightedButton(panel).title, current.cwd);

  pending[1]({ threads: [{ ...added, title: '旧补页' }], nextCursor: 'stale' }); await settled();
  assert.deepEqual(app.entries.value, [file, threadContext(current)]);
  assert.equal(app.chatCursor.value, 'fresh');
  assert.equal(panel.buttons.get('正在查找…').disabled, true);
  assert.equal(highlightedButton(panel).title, current.cwd);
  pending[3]({ threads: [added], nextCursor: null }); await settled();
  assert.deepEqual(app.entries.value, [file, threadContext(current), threadContext(added)]);
  assert.equal(app.chatAction.value, '');
  assert.equal(highlightedButton(panel).title, current.cwd);
  await panel.press('Enter');
  assert.deepEqual(events, [['close'], ['select', threadContext(current).mention]]);
});

for (const succeeds of [true, false]) {
  test(`同词切聊天后，旧补页${succeeds ? '成功' : '失败'}回执晚到不打断新补页，回车跳过当前聊天`, async t => {
    const first = { id: 'first', title: 'UI 设计' };
    const second = { id: 'second', title: 'UI 实现' };
    const target = { id: 'target', title: 'UI 验收', cwd: '/fixture/target' };
    const oldPage = Promise.withResolvers();
    const newPage = Promise.withResolvers();
    const pages = [
      { threads: [first, second], nextCursor: 'old' }, oldPage.promise,
      { threads: [first, second], nextCursor: 'new' }, newPage.promise,
    ];
    const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { threadId: first.id },
      () => references, () => pages.shift());
    app.query.value = 'UI'; props.open = true;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    assert.deepEqual(app.entries.value, [file, threadContext(second)]);
    await panel.press('ArrowUp');
    await panel.press('Enter');

    props.threadId = second.id; await vue.nextTick();
    assert.equal(chatCalls[1].signal.aborted, true);
    assert.equal(app.chatCursor.value, null);
    assert.deepEqual(app.entries.value, []);
    t.mock.timers.tick(150); await settled();
    assert.deepEqual(app.entries.value, [file, threadContext(first)]);
    await panel.press('ArrowUp');
    await panel.press('Enter');
    assert.equal(chatCalls.length, 4);
    if (succeeds) oldPage.resolve({ threads: [{ ...target, title: 'UI 旧标题' }], nextCursor: 'stale' });
    else oldPage.reject(new Error('旧补页失败'));
    await settled();
    assert.equal(app.chatError.value, '');
    assert.equal(app.chatLoading.value, true);
    assert.equal(app.chatCursor.value, 'new');
    assert.deepEqual(app.entries.value, [file, threadContext(first)]);
    await panel.press('Enter');

    newPage.resolve({ threads: [second, target], nextCursor: null }); await settled();
    assert.deepEqual(app.entries.value, [file, threadContext(first), threadContext(target)]);
    assert.equal(highlightedButton(panel).title, target.cwd);
    await panel.press('Enter');
    assert.deepEqual(events, [['select', threadContext(target).mention]]);
    assert.deepEqual(chatCalls.map(call => Object.fromEntries(new URL(call.url, 'http://local').searchParams)), [
      { query: 'UI' }, { query: 'UI', cursor: 'old' }, { query: 'UI' }, { query: 'UI', cursor: 'new' },
    ]);
    assert.equal(calls.length, 2);
  });
}

test('内联同词切聊天后旧文件重试晚到，Tab 只引用新聊天的同名文件', async t => {
  const retry = Promise.withResolvers();
  const current = indexFile('new');
  const { app, props, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t,
    { open: true, threadId: 'first', inlineQuery: 'index' }, async () => {
      if (calls.length === 1) throw new Error('文件读取失败');
      return calls.length === 2 ? retry.promise : { ...references, files: [current] };
    });
  t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  assert.equal(press('Enter'), true);
  await vue.nextTick(); t.mock.timers.tick(1); await settled();

  props.threadId = 'second'; await vue.nextTick();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(press('Tab'), false);
  t.mock.timers.tick(150); await settled();
  assert.deepEqual(app.entries.value, [current]);
  retry.resolve({ ...references, files: [indexFile('old')] }); await settled();
  assert.ok((await highlightedInlineOption()).includes('title="' + current.description + '"'));
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', current.mention]]);
  assert.deepEqual(calls.map(call => Object.fromEntries(new URL(call.url, 'http://local').searchParams)), [
    { query: 'index', threadId: 'first' }, { query: 'index', threadId: 'first' }, { query: 'index', threadId: 'second' },
  ]);
  assert.equal(chatCalls.length, 2);
});

test('上下文候选模板为长路径保留可收缩文本区并允许面板搜索键盘操作', () => {
  assert.match(source, /@keydown="navigate\(\$event\)"/);
  assert.match(source, /:aria-activedescendant="activeOption"/);
  assert.match(source, /\.context-result-copy \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;/s);
  assert.doesNotMatch(source, /entries\.indexOf\(entry\)/);
});

for (const change of ['projectId', 'sourceThreadId']) {
  test(`切换 ${change} 后新文件保留首条聊天高亮，进行中的补页保留键盘改选`, async t => {
    const first = { id: 'first', title: 'UI 设计', cwd: '/fixture/first' };
    const second = { id: 'second', title: 'UI 实现', cwd: '/fixture/second' };
    const previous = Promise.withResolvers();
    const more = Promise.withResolvers();
    const { app, props, calls, chatCalls, events, mountPanel } = fixture(t, { projectId: 'project', sourceThreadId: 'source' },
      () => calls.length === 1 ? previous.promise : references,
      () => chatCalls.length === 1 ? { threads: [first, second], nextCursor: 'next' } : more.promise);
    app.query.value = 'UI'; props.open = true;
    await vue.nextTick(); t.mock.timers.tick(150); await settled();
    const panel = mountPanel();
    await panel.press('ArrowUp');
    await panel.press('Enter');
    assert.equal(highlightedButton(panel), panel.buttons.get('正在查找…'));

    props[change] = 'next'; await vue.nextTick();
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(chatCalls[1].signal.aborted, false);
    assert.equal(highlightedButton(panel).title, first.cwd);
    t.mock.timers.tick(150); await settled();
    assert.equal(highlightedButton(panel).id, 'context-test-option-1');
    assert.equal(highlightedButton(panel).title, first.cwd);

    await panel.press('ArrowDown');
    const added = { id: 'added', title: 'UI 验收' };
    more.resolve({ threads: [first, added], nextCursor: null }); await settled();
    previous.resolve({ ...references, files: [otherFile] }); await settled();
    assert.equal(chatCalls.length, 2);
    assert.deepEqual(app.entries.value, [file, ...[first, second, added].map(threadContext)]);
    assert.equal(highlightedButton(panel).title, second.cwd);
    await panel.press('Enter');
    assert.deepEqual(events, [['select', threadContext(second).mention]]);
  });
}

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

    await panel.press('ArrowDown');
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
    await panel.press('Enter');
    assert.deepEqual(events, [['select', selected.mention]]);
  });
}

test('面板关闭取消防抖，清空只读默认上下文，卸载取消文件和聊天读取', async t => {
  const files = Promise.withResolvers();
  const chats = Promise.withResolvers();
  const { app, props, calls, chatCalls, scope } = fixture(t, {},
    async () => calls.length === 1 ? { ...references, files: [] } : files.promise, () => chats.promise);
  app.query.value = 'review';
  props.open = true;
  await vue.nextTick();
  t.mock.timers.tick(149);
  props.open = false;
  await vue.nextTick();
  t.mock.timers.tick(1);
  await settled();
  assert.equal(calls.length + chatCalls.length, 0);
  assert.equal(app.loading.value, false);

  props.open = true;
  await vue.nextTick(); t.mock.timers.tick(149);
  app.query.value = '  ';
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url, 'http://local').searchParams.get('query'), '');
  assert.equal(chatCalls.length, 0);
  assert.equal(app.activeOption.value, undefined);

  app.query.value = 'review';
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  scope.stop();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(chatCalls[0].signal.aborted, true);
  files.resolve(references);
  chats.reject(new Error('卸载后聊天读取失败'));
  await settled();
  assert.deepEqual(app.catalog.value.files, []);
  assert.equal(app.error.value, '');
  assert.equal(app.chatError.value, '');
});

test('内联仅有上下文错误时可用 Enter 重试，等待中 Tab 不重复查询或写入草稿', async t => {
  const retry = Promise.withResolvers();
  const { app, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t,
    { open: true, inlineQuery: 'review', projectId: 'project', sourceThreadId: 'source' }, async () => {
      if (calls.length === 1) throw new Error('上下文读取失败');
      return retry.promise;
    });
  t.mock.timers.tick(149);
  assert.equal(calls.length, 0, '首次输入仍需防抖');
  t.mock.timers.tick(1); await settled();
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  const retryId = app.activeOption.value;
  assert.equal(press('Enter'), true);
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 2, '键盘重试跳过输入防抖');
  assert.ok(!app.contextError.value);
  assert.match(await highlightedInlineOption(), /\bdisabled\b/);
  assert.equal(app.activeOption.value, retryId);
  assert.equal(press('Tab'), true);
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(calls[1].signal.aborted, false);
  assert.equal(chatCalls.length, 1);
  assert.deepEqual(events, []);

  retry.resolve(references); await settled();
  assert.match(await highlightedInlineOption(), /UI \[review\]\.vue/);
  assert.notEqual(app.activeOption.value, retryId, '首个文件不能沿用重试按钮的活动 ID');
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', file.mention]]);
});

test('键盘重试中换词恢复防抖，旧失败不再显示或占用新词的高亮', async t => {
  const stale = Promise.withResolvers();
  const { app, props, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t,
    { open: true, inlineQuery: 'old' }, async () => {
      if (calls.length === 1) throw new Error('读取失败');
      if (calls.length === 2) return stale.promise;
      return references;
    });
  t.mock.timers.tick(150); await settled();
  assert.equal(press('Tab'), true);
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 2);

  props.inlineQuery = 'review';
  await vue.nextTick(); t.mock.timers.tick(149);
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 1);
  assert.equal(app.activeOption.value, undefined);
  t.mock.timers.tick(1); await settled();
  assert.equal(new URL(calls[2].url, 'http://local').searchParams.get('query'), 'review');
  assert.equal(chatCalls.length, 2);
  stale.reject(new Error('旧重试失败')); await settled();
  assert.ok(!app.contextError.value);
  assert.match(await highlightedInlineOption(), /UI \[review\]\.vue/);
  assert.equal(press('Enter'), true);
  assert.deepEqual(events, [['select', file.mention]]);
});

test('内联从首条聊天向上选文件重试，保留补页游标和重试期间的键盘改选', async t => {
  const retry = Promise.withResolvers();
  const chats = [{ id: 'one', title: '界面评审' }, { id: 'two', title: '界面实现' }];
  const { app, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t, { open: true, inlineQuery: '界面' },
    () => calls.length === 1 ? { mode: 'context', plugins: [], browserTabs: [], files: [], fileMessage: '文件搜索失败' } : retry.promise,
    async () => ({ threads: chats, nextCursor: 'next' }));
  t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /界面评审/);
  press('ArrowUp');
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  press('ArrowUp');
  assert.match(await highlightedInlineOption(), /继续搜索聊天/);
  press('ArrowDown');
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  assert.equal(press('Tab'), true);
  await vue.nextTick(); t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /\bdisabled\b/);
  press('ArrowDown');
  press('ArrowDown');
  assert.match(await highlightedInlineOption(), /界面实现/);

  assert.equal(app.activeOption.value, 'context-test-option-1');
  retry.resolve(mixedCatalog); await settled();
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 1);
  assert.equal(app.chatCursor.value, 'next');
  assert.equal(app.activeOption.value, 'context-test-option-4');
  assert.match(await highlightedInlineOption(), /界面实现/);
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', threadContext(chats[1]).mention]]);
});

test('内联文件重试期间改选聊天，部分结果仍保留重试入口并由 Tab 确认聊天', async t => {
  const retry = Promise.withResolvers();
  const chat = { id: 'chat', title: 'UI 讨论', cwd: '/fixture/chat' };
  const partial = { ...mixedCatalog, fileMessage: '仍有文件未读取' };
  const { app, calls, chatCalls, events, input, keydown, mountInline } = planComposer(t,
    async () => calls.length === 1
      ? { mode: 'context', plugins: [plugin], browserTabs: [], files: [], fileMessage: '首次读取失败' }
      : retry.promise,
    async () => ({ threads: [chat], nextCursor: null }));

  await input('@UI');
  t.mock.timers.tick(150); await settled();
  const activeButton = mountInline();
  assert.equal(chatCalls.length, 1);
  keydown('ArrowDown'); await vue.nextTick();
  assert.equal(activeButton().title, chat.cwd);
  assert.equal(activeButton().id, 'context-test-option-1');
  keydown('ArrowDown'); await vue.nextTick();
  assert.match(activeButton().id, /-retry$/);
  assert.match(activeButton().text, /重新读取上下文/);

  keydown('Enter');
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 1);
  assert.equal(app.activeOption.value, 'context-test-retry');
  assert.equal(activeButton().disabled, true);
  keydown('ArrowUp'); await vue.nextTick();
  assert.equal(activeButton().title, chat.cwd);
  assert.equal(activeButton().id, 'context-test-option-0');

  retry.resolve(partial); await settled();
  assert.equal(app.contextError.value, partial.fileMessage);
  assert.equal(app.retryIndex.value, 4);
  assert.equal(app.activeOption.value, 'context-test-option-3');
  assert.equal(activeButton().title, chat.cwd);
  assert.equal(activeButton().id, 'context-test-option-3');
  keydown('ArrowDown'); await vue.nextTick();
  assert.match(activeButton().id, /-retry$/);
  assert.equal(activeButton().disabled, false);
  keydown('ArrowUp'); await vue.nextTick();
  assert.equal(activeButton().id, 'context-test-option-3');
  keydown('Tab');
  assert.deepEqual(events, [['select', threadContext(chat).mention]]);
  assert.equal(chatCalls.length, 1);
});

test('内联部分文件结果再次重试不重查聊天，并保留改选聊天的 Tab 归属', async t => {
  const firstRetry = Promise.withResolvers();
  const secondRetry = Promise.withResolvers();
  const chat = { id: 'chat', title: 'UI 讨论', cwd: '/fixture/chat' };
  const partial = { ...mixedCatalog, fileMessage: '仍有文件未读取' };
  const { app, calls, chatCalls, events, input, keydown, mountInline } = planComposer(t,
    async () => {
      if (calls.length === 1) return { mode: 'context', plugins: [plugin], browserTabs: [], files: [], fileMessage: '首次读取失败' };
      return calls.length === 2 ? firstRetry.promise : secondRetry.promise;
    },
    async () => ({ threads: [chat], nextCursor: null }));

  await input('@UI');
  t.mock.timers.tick(150); await settled();
  const activeButton = mountInline();
  keydown('ArrowDown');
  keydown('ArrowDown');
  keydown('Enter');
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  keydown('ArrowUp');
  firstRetry.resolve(partial); await settled();
  assert.equal(app.contextError.value, partial.fileMessage);
  assert.equal(activeButton().title, chat.cwd);
  assert.equal(activeButton().id, 'context-test-option-3');

  keydown('ArrowDown'); await vue.nextTick();
  assert.match(activeButton().id, /-retry$/);
  keydown('Enter');
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 3);
  assert.equal(chatCalls.length, 1);
  assert.equal(activeButton().disabled, true);
  keydown('ArrowUp'); await vue.nextTick();
  assert.equal(activeButton().id, 'context-test-option-0');

  secondRetry.resolve(mixedCatalog); await settled();
  assert.equal(app.contextError.value, undefined);
  assert.equal(app.activeOption.value, 'context-test-option-3');
  assert.equal(activeButton().title, chat.cwd);
  keydown('Tab');
  assert.deepEqual(events, [['select', threadContext(chat).mention]]);
  assert.equal(chatCalls.length, 1);
});

test('内联文件与聊天同时失败，键盘重试只查询聊天并确认返回的引用', async t => {
  const retry = Promise.withResolvers();
  const target = { id: 'result', title: '检查界面', cwd: '/fixture/result' };
  const { app, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t, { open: true, inlineQuery: '检查' },
    async () => ({ ...references, files: [], fileMessage: '文件搜索失败' }), async () => {
      if (chatCalls.length === 1) throw new Error('聊天搜索失败');
      return retry.promise;
    });
  t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /重试聊天搜索/);
  assert.equal(press('Enter'), true);
  const waiting = await highlightedInlineOption();
  assert.match(waiting, /正在查找…/);
  assert.match(waiting, /\bdisabled\b/);
  assert.equal(press('Tab'), true);
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[1].url, chatCalls[0].url);
  assert.deepEqual(events, []);

  retry.resolve({ threads: [target], nextCursor: null }); await settled();
  assert.match(await highlightedInlineOption(), /检查界面/);
  assert.equal(app.contextError.value, '文件搜索失败');
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', threadContext(target).mention]]);
  assert.equal(calls.length, 1);
});

for (const chatFirst of [true, false]) {
  test('内联双路键盘重试，' + (chatFirst ? '聊天' : '文件') + '先恢复不抢走后选的重试项', async t => {
    const files = Promise.withResolvers();
    const chats = Promise.withResolvers();
    const target = { id: 'chat', title: 'review 讨论' };
    const { calls, chatCalls, events, press, highlightedInlineOption } = fixture(t,
      { open: true, inlineQuery: 'review' }, async () => {
        if (calls.length === 1) throw new Error('文件查询失败');
        return files.promise;
      }, async () => {
        if (chatCalls.length === 1) throw new Error('聊天查询失败');
        return chats.promise;
      });
    t.mock.timers.tick(150); await settled();
    if (!chatFirst) press('ArrowUp');
    assert.match(await highlightedInlineOption(), chatFirst ? /重试聊天搜索/ : /重新读取上下文/);
    press('Enter');
    await vue.nextTick(); t.mock.timers.tick(1); await settled();
    press(chatFirst ? 'ArrowUp' : 'ArrowDown');
    assert.match(await highlightedInlineOption(), chatFirst ? /重新读取上下文/ : /重试聊天搜索/);
    press('Tab');
    await vue.nextTick(); t.mock.timers.tick(1); await settled();

    const chatPage = { threads: [target], nextCursor: null };
    if (chatFirst) chats.resolve(chatPage);
    else files.resolve(references);
    await settled();
    const waiting = await highlightedInlineOption();
    assert.match(waiting, chatFirst ? /重新读取上下文/ : /正在查找…/);
    assert.match(waiting, /\bdisabled\b/);
    assert.equal(press('Enter'), true);
    assert.deepEqual(events, []);
    if (chatFirst) files.resolve(references);
    else chats.resolve(chatPage);
    await settled();
    assert.match(await highlightedInlineOption(), chatFirst ? /UI \[review\]\.vue/ : /review 讨论/);
    assert.equal(press('Tab'), true);
    assert.deepEqual(events, [['select', chatFirst ? file.mention : threadContext(target).mention]]);
    assert.equal(calls.length, 2);
    assert.equal(chatCalls.length, 2);
  });
}

test('内联组合输入时旧文件先返回不误选，提交新词后迟到的旧聊天不影响 Tab 确认', async t => {
  const oldChats = Promise.withResolvers();
  const target = { id: 'project', title: '项目说明' };
  const { app, props, calls, chatCalls, events, press, highlightedInlineOption } = fixture(t, { open: true, inlineQuery: '项' },
    async () => ({ ...references, files: calls.length === 1 ? [indexFile('选项'), indexFile('项目')] : [indexFile('项目')] }),
    async () => chatCalls.length === 1 ? oldChats.promise : { threads: [target], nextCursor: null });

  // 组合结束前正文仍是上次提交的词，文件候选此时可以返回。
  t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /title="选项\/index.ts"/);
  assert.equal(press('ArrowDown', { isComposing: true }), false);
  assert.equal(press('Enter', { isComposing: true }), false);
  assert.equal(press('Tab', { keyCode: 229 }), false);
  assert.equal(app.activeOption.value, 'context-test-option-0');
  assert.deepEqual(events, []);

  props.inlineQuery = '项目'; await vue.nextTick();
  assert.equal(chatCalls[0].signal.aborted, true);
  assert.equal(app.activeOption.value, undefined);
  assert.equal(press('Enter'), true);
  t.mock.timers.tick(150); await settled();
  assert.equal(press('ArrowDown'), true);
  oldChats.resolve({ threads: [{ id: 'old', title: '旧选项' }], nextCursor: 'stale' }); await settled();
  assert.equal(app.chatAction.value, '');
  assert.equal(app.activeOption.value, 'context-test-option-1');
  assert.match(await highlightedInlineOption(), /项目说明/);
  assert.equal(press('Tab'), true);
  assert.deepEqual(events, [['select', threadContext(target).mention]]);
});

function planComposer(t, read, readChats) {
  const context = fixture(t, {}, read, readChats);
  const text = vue.ref('');
  const canReference = vue.ref(true);
  const actions = [];
  const shortcuts = context.scope.run(() => useComposerShortcuts({
    draftKey: vue.ref('chat'), text, picker: vue.shallowRef(context.app), editor: vue.ref(),
    canReference: () => canReference.value, canRecall: () => false, turns: () => [],
    commands: () => [{ id: 'plan', label: '规划', enabled: true, run: () => actions.push(text.value) }],
  }));
  context.scope.run(() => vue.watchEffect(() => {
    const inline = shortcuts.inline.value;
    context.props.open = !!inline;
    context.props.inlineQuery = inline?.query;
    context.props.commands = inline ? shortcuts.commands.value : undefined;
  }));
  return {
    ...context, actions, text, canReference,
    async input(value) {
      text.value = value;
      shortcuts.input(value.length);
      await vue.nextTick();
    },
    keydown(key) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
      const before = context.events.length;
      shortcuts.keydown(event);
      assert.ok(event.defaultPrevented, '内联候选应接管 ' + key);
      const emitted = context.events[before];
      if (emitted?.[0] === 'command') shortcuts.command(emitted[1]);
    },
  };
}

test('撤回引用能力后清空行内候选，继续输入不查目录且仍可执行规划命令', async t => {
  const chat = { id: 'chat', title: 'UI 讨论' };
  const { app, props, calls, chatCalls, events, actions, text, canReference, input, keydown, highlightedInlineOption } =
    planComposer(t, async () => references, async () => ({ threads: [chat] }));
  await input('说明 @UI');
  t.mock.timers.tick(150); await settled();
  assert.deepEqual(app.entries.value, [file, threadContext(chat)]);
  keydown('ArrowDown'); await vue.nextTick();
  assert.match(await highlightedInlineOption(), /UI 讨论/);

  canReference.value = false; await vue.nextTick();
  assert.equal(props.open, false);
  assert.equal(app.activeOption.value, undefined);
  assert.deepEqual(app.entries.value, []);
  assert.equal(text.value, '说明 @UI');
  await input('说明 @UI2');
  t.mock.timers.tick(150); await settled();
  assert.equal(props.open, false);
  assert.equal(calls.length, 1);
  assert.equal(chatCalls.length, 1);

  await input('说明 /plan');
  assert.match(await highlightedInlineOption(), /\/plan/);
  keydown('Enter');
  assert.deepEqual(events, [['command', 'plan']]);
  assert.deepEqual(actions, ['说明 ']);
});

test('内联超限词重试后缩至 200 个 UTF-16 单元，迟到文件不抢占新结果的 Tab', async t => {
  const query = 'a'.repeat(198) + '📂';
  const retry = Promise.withResolvers();
  const files = Promise.withResolvers();
  const current = indexFile(query);
  const chat = { id: 'current', title: '当前聊天' };
  const { app, calls, chatCalls, events, input, keydown, highlightedInlineOption } = planComposer(t,
    async () => {
      if (calls.length === 1) throw new Error('读取失败');
      return calls.length === 2 ? retry.promise : files.promise;
    }, async () => ({ threads: [chat], nextCursor: null }));
  await input('查看 @' + query + 'x');
  t.mock.timers.tick(150); await settled();
  assert.equal(new URL(calls[0].url, 'http://local').searchParams.get('query'), query + 'x');
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  const retryId = app.activeOption.value;
  keydown('Enter');
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls[1].url, calls[0].url);
  assert.equal(calls[1].signal.aborted, false);
  assert.match(await highlightedInlineOption(), /\bdisabled\b/);
  assert.equal(chatCalls.length, 0);

  await input('查看 @' + query);
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(app.activeOption.value, undefined);
  t.mock.timers.tick(149);
  assert.equal(calls.length, 2);
  assert.equal(chatCalls.length, 0);
  t.mock.timers.tick(1); await settled();
  assert.equal(calls.length, 3);
  assert.equal(chatCalls.length, 1);
  for (const call of [calls[2], chatCalls[0]]) {
    assert.equal(new URL(call.url, 'http://local').searchParams.get('query'), query);
  }
  assert.match(await highlightedInlineOption(), /当前聊天/);
  files.resolve({ ...references, files: [current] }); await settled();
  assert.match(await highlightedInlineOption(), /当前聊天/);
  keydown('ArrowUp');
  assert.match(await highlightedInlineOption(), /index\.ts/);
  const fileId = app.activeOption.value;
  assert.notEqual(fileId, retryId);
  retry.resolve({ ...references, files: [indexFile(query + 'x')] }); await settled();
  assert.equal(app.activeOption.value, fileId);
  assert.ok((await highlightedInlineOption()).includes('title="' + current.description + '"'));
  keydown('Tab');
  assert.deepEqual(events, [['select', current.mention]]);
});

test('内联聊天加载提示消失后仍定位键盘选中的同名文件并由 Tab 确认', async t => {
  const chats = Promise.withResolvers();
  const files = [indexFile('src'), indexFile('docs')];
  const { app, events, input, keydown, highlightedInlineOption } = planComposer(t,
    async () => ({ ...references, files }), () => chats.promise);
  await input('@index');
  t.mock.timers.tick(150); await settled();
  keydown('ArrowDown'); await vue.nextTick();
  assert.match(await highlightedInlineOption(), /title="docs\/index.ts"/);
  const active = app.activeOption.value;
  const positions = [];
  app.results.value = {
    ownerDocument: {
      getElementById(id) {
        return { id, scrollIntoView: options => positions.push([id, options.block]) };
      },
    },
    contains: element => element.id === active,
  };
  chats.resolve({ threads: [], nextCursor: null }); await settled();
  assert.deepEqual(positions, [[active, 'nearest']]);
  assert.match(await highlightedInlineOption(), /title="docs\/index.ts"/);
  keydown('Tab');
  assert.deepEqual(events, [['select', files[1].mention]]);
});

test('内联 Escape 关闭在途文件重试和聊天搜索，保留触发词且旧回执不能重开候选', async t => {
  const retry = Promise.withResolvers();
  const chats = Promise.withResolvers();
  const { app, props, calls, chatCalls, events, text, input, keydown, highlightedInlineOption } = planComposer(t,
    async () => {
      if (calls.length === 1) throw new Error('文件查询失败');
      return retry.promise;
    }, () => chats.promise);
  await input('说明 @plan');
  t.mock.timers.tick(150); await settled();
  assert.match(await highlightedInlineOption(), /重新读取上下文/);
  keydown('Tab');
  await vue.nextTick(); t.mock.timers.tick(1); await settled();
  assert.equal(calls[1].signal.aborted, false);
  assert.equal(chatCalls[0].signal.aborted, false);

  keydown('Escape'); await vue.nextTick();
  assert.equal(props.open, false);
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(chatCalls[0].signal.aborted, true);
  assert.equal(app.activeOption.value, undefined);
  retry.reject(new Error('已取消的重试失败'));
  chats.resolve({ threads: [{ id: 'old', title: '旧计划' }], nextCursor: 'stale' });
  t.mock.timers.tick(150); await settled();
  assert.deepEqual(app.entries.value, []);
  assert.ok(!app.contextError.value);
  assert.equal(app.chatAction.value, '');
  assert.equal(app.activeOption.value, undefined);
  assert.equal(text.value, '说明 @plan');
  assert.deepEqual(events, []);
});

test('内联从 @plan 切换到 /plan 时即使查询词相同也取消两路读取', async t => {
  const files = Promise.withResolvers();
  const chats = Promise.withResolvers();
  const { app, calls, chatCalls, events, actions, input, keydown, highlightedInlineOption } = planComposer(t,
    () => files.promise, () => chats.promise);
  await input('@plan');
  t.mock.timers.tick(150); await settled();
  await input('/plan');
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(chatCalls[0].signal.aborted, true);

  files.resolve({ ...references, files: [indexFile('plan')] });
  chats.reject(new Error('旧聊天查询失败'));
  t.mock.timers.tick(150); await settled();
  assert.equal(calls.length, 1);
  assert.equal(chatCalls.length, 1);
  assert.deepEqual(app.entries.value, []);
  assert.equal(app.chatError.value, '');
  assert.match(await highlightedInlineOption(), /\/plan/);
  keydown('Enter');
  assert.deepEqual(events, [['command', 'plan']]);
  assert.deepEqual(actions, [''], '命令只执行一次，执行前已消费 /plan');
});

for (const succeeds of [true, false]) {
  test('内联文件重试时 @plan 切 /plan 再回 @plan，旧重试' + (succeeds ? '成功' : '失败') + '不影响新引用', async t => {
    const retry = Promise.withResolvers();
    const current = indexFile('plan');
    const { app, calls, chatCalls, events, actions, input, keydown, highlightedInlineOption } = planComposer(t,
      async () => {
        if (calls.length === 1) throw new Error('读取失败');
        if (calls.length === 2) return retry.promise;
        return { ...references, files: [current] };
      }, async () => ({ threads: chatCalls.length === 1 ? [{ id: 'plan', title: '原计划聊天' }] : [], nextCursor: null }));
    await input('@plan');
    t.mock.timers.tick(150); await settled();
    assert.match(await highlightedInlineOption(), /原计划聊天/);
    keydown('ArrowUp');
    assert.match(await highlightedInlineOption(), /重新读取上下文/);
    const retryId = app.activeOption.value;
    keydown('Enter');
    await vue.nextTick(); t.mock.timers.tick(1); await settled();
    assert.match(await highlightedInlineOption(), /\bdisabled\b/);
    assert.equal(app.activeOption.value, retryId);
    assert.equal(calls[1].signal.aborted, false);

    await input('/plan');
    assert.equal(calls[1].signal.aborted, true);
    assert.deepEqual(app.entries.value, []);
    assert.match(await highlightedInlineOption(), /\/plan/);
    assert.notEqual(app.activeOption.value, retryId);

    await input('@plan');
    t.mock.timers.tick(149);
    assert.equal(app.activeOption.value, undefined);
    assert.equal(calls.length, 2);
    assert.equal(chatCalls.length, 1);
    t.mock.timers.tick(1); await settled();
    assert.equal(calls.length, 3);
    assert.equal(chatCalls.length, 2);
    assert.equal(calls[2].url, calls[0].url);
    assert.equal(chatCalls[1].url, chatCalls[0].url);
    assert.match(await highlightedInlineOption(), /title="plan\/index.ts"/);

    if (succeeds) retry.resolve({ ...references, files: [indexFile('old-plan')] });
    else retry.reject(new Error('旧重试失败'));
    await settled();
    assert.ok(!app.contextError.value);
    assert.notEqual(app.activeOption.value, retryId);
    assert.match(await highlightedInlineOption(), /title="plan\/index.ts"/);
    keydown('Tab');
    assert.deepEqual(events, [['select', current.mention]]);
    assert.deepEqual(actions, []);
  });
}

test('斜杠不触发上下文查询，方向键循环选择，输入法和换行不执行命令', async t => {
  const f = fixture(t, { inlineQuery: '', open: true, commands: [{ id: 'model' }, { id: 'plan' }] }, async () => references);
  t.mock.timers.tick(200);
  assert.equal(f.calls.length + f.chatCalls.length, 0);
  f.press('ArrowUp');
  await settled();
  f.press('Enter', { isComposing: true });
  f.press('Enter', { shiftKey: true });
  assert.deepEqual(f.events, []);
  f.press('Tab');
  assert.deepEqual(f.events, [['command', 'plan']]);
  f.props.commands = undefined;
  f.props.inlineQuery = 'review';
  await settled();
  t.mock.timers.tick(150);
  await settled();
  assert.equal(f.calls.length, 1);
  f.press('Enter');
  assert.deepEqual(f.events.at(-1), ['select', file.mention]);
});
