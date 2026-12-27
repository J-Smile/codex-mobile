import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { request, threadUrl } from '../../apps/mobile/src/api.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { conversationBlocks, turnFileChanges } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { previewFile } from '../../apps/mobile/src/features/conversation/preview/filePreview.ts';
import * as imageZoom from '../../apps/mobile/src/features/conversation/preview/imageZoom.ts';

// 由 CI 编译一次，单实例和切聊天用例共用组件、请求及媒体模拟。
const previews = new Map(['FilePreview', 'ImagePreview'].map(name => {
  const source = readFileSync(new URL(`../../apps/mobile/src/features/conversation/preview/${name}.vue`, import.meta.url), 'utf8');
  const { descriptor } = parse(source);
  const script = compileScript(descriptor, { id: name });
  const template = compileTemplate({
    id: name, filename: name + '.vue', source: descriptor.template.content,
    compilerOptions: { bindingMetadata: script.bindings },
  });
  const compiled = ts.transpileModule(script.content + '\n' + template.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return [name, compiled];
}));

function environment(name, runtime = vue, api) {
  const document = { body: { children: [] }, activeElement: null };
  document.querySelector = selector => selector === 'body' ? document.body : null;
  const frames = new Map();
  let frameId = 0;
  function nextFrame() {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback();
    return pending.length;
  }
  const observers = [];
  class StageObserver {
    disconnects = 0;
    constructor(notify) {
      this.notify = notify;
      observers.push(this);
    }
    observe(stage) { this.stage = stage; }
    disconnect() { this.disconnects++; }
  }
  class Image {
    releases = 0;
    constructor(src, id) {
      this.src = src;
      this.isConnected = true;
      this.dataset = { imageId: id };
      vue.markRaw(this);
    }
    getAttribute(key) { return key === 'role' ? 'button' : null; }
    focus() { document.activeElement = this; }
    removeAttribute(key) {
      if (key === 'src') this.releases++;
      delete this[key];
    }
  }
  class Media {
    constructor(src) {
      this.src = src;
      this.loads = [];
      vue.markRaw(this);
    }
    removeAttribute(key) { delete this[key]; }
    load() { this.loads.push(this.src); }
  }
  class Button {
    constructor(disabled = false) {
      this.disabled = disabled;
    }
    focus() { document.activeElement = this; }
  }
  const requests = [];
  const icon = () => null;
  const imports = {
    vue: runtime,
    '@element-plus/icons-vue': { Close: icon, Document: icon, Loading: icon, ZoomIn: icon, ZoomOut: icon },
    './imageZoom': imageZoom,
    '../../../api': api ?? {
      request(url, { signal }, read) {
        // 取消后仍允许读完或报错，独立检查预览是否丢弃迟到结果。
        const { promise, resolve, reject } = Promise.withResolvers();
        requests.push({ url, signal, resolve, reject });
        return read({ text: () => promise });
      },
    },
    '../../../relayMedia': { mediaUrl: url => url },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'document', 'HTMLImageElement', 'HTMLMediaElement', 'HTMLButtonElement', 'CSS',
    'ResizeObserver', 'cancelAnimationFrame', 'requestAnimationFrame', previews.get(name))(
    key => imports[key] || {}, module, module.exports, document, Image, Media, Button, { escape: value => value },
    StageObserver,
    id => frames.delete(id), callback => {
      frames.set(++frameId, callback);
      return frameId;
    },
  );
  function fileButton(url, heading = null) {
    return {
      dataset: { filePreview: url },
      isConnected: true,
      focus() { document.activeElement = this; },
      closest(selector) {
        assert.equal(selector, 'dialog[open] .file-diff-heading');
        return heading;
      },
    };
  }
  const component = { ...module.exports.default, render: module.exports.render };
  return { component, document, Image, Media, Button, fileButton, requests, nextFrame, observers };
}

function fixture(t, name, props = {}) {
  let beforeUnmount;
  function unmount() {
    beforeUnmount?.();
    beforeUnmount = undefined;
  }
  t.after(unmount);
  const env = environment(name, { ...vue, useId: () => 'preview-title', onBeforeUnmount: callback => { beforeUnmount = callback; } });
  const { component, document, fileButton } = env;
  const preview = component.setup(props, { expose() {} });
  const closeButton = vue.markRaw({ focus() { document.activeElement = this; } });
  if (name === 'FilePreview') preview.closeButton.value = closeButton;
  preview.dialog.value = vue.markRaw({ showModal: () => closeButton.focus(), close() {}, contains: el => el === closeButton });
  function openFile(name, kind, line) {
    const url = '/fixture/' + name;
    return preview.open(url, { name, kind, line }, fileButton(url));
  }
  return { ...env, preview, closeButton, openFile, unmount };
}

// 与 App 一样按聊天 ID 替换实例。保留旧节点的事件入口，切换后再派发。
function chatFixture(t, name, api) {
  const env = environment(name, vue, api);
  const { component, document, Image, Media } = env;
  const scrolls = [];
  const htmlFrames = [];
  const buttons = [];
  const targetLines = [];
  const renderedText = [];
  const root = {};
  const renderer = vue.createRenderer({
    createElement(tag) {
      if (tag === 'img') return Object.assign(new Image(), { offsetWidth: 320, offsetHeight: 240 });
      if (tag === 'video' || tag === 'audio') return new Media();
      const element = vue.markRaw({ focus() { document.activeElement = this; } });
      if (tag === 'button') buttons.push(element);
      if (tag === 'div') Object.assign(element, { clientWidth: 320, clientHeight: 240, setPointerCapture() {} });
      if (tag === 'div') element.getBoundingClientRect = () => ({
        left: 0, top: 0, width: element.clientWidth, height: element.clientHeight,
      });
      if (tag === 'iframe') {
        element.messages = [];
        element.contentWindow = { postMessage: message => element.messages.push(message) };
        htmlFrames.push(element);
      }
      if (tag === 'dialog') {
        element.showModal = () => element.focus();
        element.close = () => { document.activeElement = document.body; };
        element.querySelector = selector => {
          assert.equal(selector, '[data-target-line]');
          return targetLines.find(line => line.parent.parent === element);
        };
      }
      return element;
    },
    querySelector: () => document.body,
    patchProp(element, key, _, value) {
      element[key] = value;
      if (key === 'data-target-line' && value) {
        targetLines.push(element);
        element.scrollIntoView = () => scrolls.push(element.parent);
      }
    },
    createText: text => ({ text }), createComment: () => ({}),
    setText(node, text) { node.text = text; },
    setElementText(element, text) { element.text = text; },
    insert(node, parent) {
      node.parent = parent;
      if (node.class === 'source-number') parent.lineNumber = node;
      if (node.text) renderedText.push(node);
    },
    remove(node) {
      node.removed = true;
      if (node instanceof Image) node.isConnected = false;
    },
    parentNode: node => node.parent, nextSibling: () => null,
  });
  t.after(() => renderer.render(null, root));
  function enter(key, images, slots) {
    const node = vue.h(component, name === 'FilePreview' ? { key, theme: 'light' } : { key, images }, slots);
    renderer.render(node, root);
    return node.component.setupState;
  }
  return { ...env, enter, scrolls, htmlFrames, buttons, renderedText };
}

function cancelDialog(dialog) {
  let prevented = false;
  dialog.onCancel({ currentTarget: dialog, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
}

// 共用 ItemView 和 App 的实际方法，每个用例单独绑定当前聊天和预览实例。
const linkMethods = ['features/conversation/ItemView.vue', 'App.vue'].flatMap(path => {
  const source = readFileSync(new URL('../../apps/mobile/src/' + path, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(path + '.ts', parse(source).descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
  return ast.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['assetUrl', 'markdown', 'openConversationLink'].includes(node.name?.text)).map(node => node.getText(ast));
});
const bindLinks = new Function('{ props, threadUrl, previewFile, selectedId, filePreview, Element, location }',
  stripTypeScriptTypes(linkMethods.join('\n')) + '\nreturn { assetUrl, markdown, openConversationLink };');

function conversationLinkFixture(t) {
  const chat = chatFixture(t, 'FilePreview');
  class Element {
    constructor(url, heading) { this.button = chat.fileButton(url, heading); }
    closest(selector) {
      assert.equal(selector, 'button.file-preview-link');
      return this.button;
    }
  }
  const props = { threadId: 'a', item: { id: '正文 1', type: 'agentMessage' } };
  const selectedId = vue.ref('a');
  const filePreview = vue.shallowRef(chat.enter('a'));
  const location = { origin: 'https://example.test' };
  const { assetUrl, markdown, openConversationLink } = bindLinks({ props, threadUrl, previewFile, selectedId, filePreview, Element, location });
  function fileEntry(item, path, headings) {
    props.item = item;
    const heading = headings ? { scrollIntoView() { headings.push(item.id); } } : null;
    return new Element(assetUrl(path) + '&preview=file', heading);
  }
  function requestedFiles() {
    return chat.requests.map(({ url }) => {
      const query = new URL(url, location.origin).searchParams;
      return [query.get('itemId'), query.get('path')];
    });
  }
  return { ...chat, props, selectedId, filePreview, location, Element, markdown, openConversationLink, fileEntry, requestedFiles };
}

test('正文链接保留编码井号和行列，换聊天后只接受当前入口并按记录回焦同路径改动', async t => {
  const { enter, requests, scrolls, document, nextFrame, props, selectedId, filePreview, location,
    Element, markdown, openConversationLink, fileEntry } = conversationLinkFixture(t);
  const reference = '资料/报告 %23L7.ts#L2C4';
  const link = markdown('[定位](<' + reference + '>)');
  const target = new Element(/^\[定位\]\((.+)\)$/.exec(link)[1]);
  openConversationLink({ target });
  await vue.nextTick();
  const query = new URL(requests[0].url, location.origin).searchParams;
  assert.equal(query.get('itemId'), '正文 1');
  assert.equal(query.get('path'), reference);
  assert.equal(filePreview.value.selected.name, '报告 #L7.ts');
  assert.equal(filePreview.value.selected.line, 2);
  assert.equal(filePreview.value.selected.column, 4);
  requests[0].resolve('首行\n第二行内容');
  await setImmediate();
  assert.equal(scrolls.length, 1);

  selectedId.value = 'b';
  filePreview.value = enter('b');
  openConversationLink({ target });
  await vue.nextTick();
  assert.equal(filePreview.value.selected, undefined);
  assert.equal(requests.length, 1);

  props.threadId = 'b';
  const path = '资料/报告 (新版).ts';
  const headings = [];
  // 审阅详情按 item.id 挂载，同一路径的两笔编辑各有自己的预览按钮。
  for (const id of ['改动 2', '改动 3']) {
    const entry = fileEntry({ id, type: 'fileChange' }, path, headings);
    openConversationLink({ target: entry });
    await vue.nextTick();
    const request = requests.at(-1);
    const current = new URL(request.url, location.origin);
    assert.equal(current.pathname, '/api/threads/b/attachment');
    assert.equal(current.searchParams.get('itemId'), id);
    assert.equal(current.searchParams.get('path'), path);
    assert.equal(filePreview.value.selected.name, '报告 (新版).ts');
    assert.equal(filePreview.value.selected.line, undefined);
    request.resolve(id);
    await setImmediate();
    assert.equal(filePreview.value.content.text, id);
    cancelDialog(filePreview.value.dialog);
    await vue.nextTick();
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, entry.button);
  }
  assert.equal(requests.length, 3);
  assert.deepEqual(headings, ['改动 2', '改动 3']);
  assert.equal(scrolls.length, 1);
});

test('固定轮截短撤下末笔编辑，迟到正文不交付，主动打开同路径保留项后才回焦该行', async t => {
  const { filePreview, fileEntry, openConversationLink, requests, requestedFiles, nextFrame, document } = conversationLinkFixture(t);
  const preview = filePreview.value;
  const path = '/fixture/src/shared.ts';
  const turn = { id: 'partial', status: 'completed', itemsPartial: true };
  const items = ['keep', 'tail'].map(id => ({ id, type: 'fileChange', status: 'completed', changes: [{ path }] }));
  const headings = [];
  const [keep, tail] = items.map(item => fileEntry(item, path, headings));
  openConversationLink({ target: tail });
  await vue.nextTick();
  const [old] = requests;
  assert.equal(old.signal.aborted, false);

  const [updated] = mergeStreamUpdate([{ ...turn, items }], { turns: [{ ...turn, itemOrder: ['keep'] }] });
  const [file] = turnFileChanges(updated.items);
  assert.equal(file.path, path);
  assert.deepEqual(file.items, [items[0]]);
  // 审阅详情按 item.id 挂载，保留原按钮，只移除被截去的末笔。
  tail.button.isConnected = false;
  const received = [];
  const stop = vue.watch(() => preview.content, value => received.push(value), { flush: 'sync' });
  old.resolve('已撤下的正文');
  await setImmediate();
  stop();
  assert.deepEqual(received, [], '不可短暂显示已撤下的正文');
  assert.equal(old.signal.aborted, true);
  assert.equal(preview.dialog, null);
  assert.equal(preview.content, undefined);
  assert.equal(preview.error, '');
  assert.equal(requests.length, 1);
  nextFrame();
  assert.equal(document.activeElement, document.body);
  assert.deepEqual(headings, []);

  openConversationLink({ target: keep });
  await vue.nextTick();
  assert.deepEqual(requestedFiles(), [['tail', path], ['keep', path]]);
  requests[1].resolve('保留项正文');
  await setImmediate();
  assert.deepEqual(preview.content, { kind: 'text', text: '保留项正文' });
  cancelDialog(preview.dialog);
  await vue.nextTick();
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, keep.button);
  assert.deepEqual(headings, ['keep']);
});

test('执行中摘要同路径替换编辑，关闭旧预览后迟到错误不污染新记录或抢回焦点', async t => {
  const { filePreview, fileEntry, openConversationLink, requests, requestedFiles, nextFrame, document } = conversationLinkFixture(t);
  const preview = filePreview.value;
  const path = 'src/shared.ts';
  const edit = (id, file = path) => ({ id, type: 'fileChange', status: 'completed', changes: [{ path: file }] });
  const turn = { id: 'live', status: 'inProgress' };
  const items = [edit('other', 'src/other.ts'), edit('second')];
  const previous = fileEntry(items[1], path);
  openConversationLink({ target: previous });
  await vue.nextTick();
  const [old] = requests;
  const [updated] = mergeStreamUpdate([{ ...turn, items }], {
    turns: [{ ...turn, itemOrder: ['other', 'new'] }], updates: [{ turnId: turn.id, item: edit('new') }],
  });
  const file = turnFileChanges(updated.items).find(file => file.path === path);
  assert.deepEqual(file.items.map(item => item.id), ['new']);
  previous.button.isConnected = false;
  const current = fileEntry(file.items[0], file.path);
  cancelDialog(preview.dialog);
  await vue.nextTick();
  assert.equal(old.signal.aborted, true);
  openConversationLink({ target: current });
  await vue.nextTick();
  assert.deepEqual(requestedFiles(), [['second', path], ['new', path]]);
  requests[1].resolve('新编辑正文');
  await setImmediate();
  old.reject(new Error('已撤下的读取失败'));
  await setImmediate();
  assert.deepEqual(preview.content, { kind: 'text', text: '新编辑正文' });
  assert.equal(preview.error, '');
  assert.equal(nextFrame(), 0);
  assert.equal(document.activeElement, preview.dialog);
  cancelDialog(preview.dialog);
  await vue.nextTick();
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, current.button);
});

test('首次渲染前入口移除或改指时不读取旧文件，下一次打开只读取并回焦当前入口', async t => {
  const first = '/api/threads/a/attachment?itemId=1&path=old.ts&preview=file';
  const next = '/api/threads/a/attachment?itemId=1&path=new.ts&preview=file';
  for (const change of ['移除', '改指']) {
    const { enter, fileButton, requests, document, nextFrame } = chatFixture(t, 'FilePreview');
    const preview = enter('a');
    const opener = fileButton(first);
    const opening = preview.open(first, previewFile('old.ts'), opener);
    assert.equal(preview.selected.url, first);
    if (change === '移除') opener.isConnected = false;
    else opener.dataset.filePreview = next;
    await opening;
    await vue.nextTick();
    assert.equal(requests.length, 0);
    assert.equal(preview.dialog, null);
    assert.equal(preview.selected, undefined);
    nextFrame();
    assert.equal(document.activeElement, document.body);

    const current = change === '移除' ? fileButton(next) : opener;
    await preview.open(next, previewFile('new.ts'), current);
    assert.deepEqual(requests.map(request => request.url), [next]);
    requests[0].resolve('新正文');
    await setImmediate();
    assert.deepEqual(preview.content, { kind: 'text', text: '新正文' });
    preview.closeButton.onClick();
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, current);
  }
});

test('成功响应头到达前入口撤下或改指，取消请求且不读取旧正文', async t => {
  const { enter, fileButton, document, nextFrame } = chatFixture(t, 'FilePreview', { request });
  const preview = enter('a');
  const text = t.mock.fn(async () => '旧正文');
  const pending = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => {
    const { promise, resolve } = Promise.withResolvers();
    pending.push({ signal, resolve });
    return promise;
  });

  async function open(name) {
    const url = '/fixture/' + name;
    const opener = fileButton(url);
    await preview.open(url, previewFile(name), opener);
    return { opener, ...pending.at(-1) };
  }

  for (const name of ['a.txt', 'b.md', 'c.html']) {
    const { opener, signal, resolve } = await open(name);
    if (name === 'b.md') opener.dataset.filePreview = '/fixture/new.md';
    else opener.isConnected = false;
    assert.equal(signal.aborted, false);
    resolve({ ok: true, text });
    await setImmediate();
    assert.equal(text.mock.callCount(), 0);
    assert.equal(signal.aborted, true);
    assert.equal(preview.dialog, null);
    nextFrame();
    assert.equal(document.activeElement, document.body);
  }

  const old = await open('old.txt');
  preview.close();
  const current = await open('current.txt');
  old.resolve({ ok: true, text });
  current.resolve({ ok: true, text: async () => '新正文' });
  await setImmediate();
  assert.equal(text.mock.callCount(), 0);
  assert.deepEqual(preview.content, { kind: 'text', text: '新正文' });
});

test('切聊天后同路径文件只定位 B 的目标行，A 的读取和关闭晚到不改变 B', async t => {
  const { enter, fileButton, document, requests, nextFrame, scrolls } = chatFixture(t, 'FilePreview');
  const file = { name: 'main.ts', kind: 'text', line: 2 };
  for (const [exit, outcome] of [['unmount', 'resolve'], ['unmount', 'reject'], ['cancel', 'reject']]) {
    const a = enter('a');
    const urlA = '/api/threads/a/attachment?path=main.ts&preview=file';
    await a.open(urlA, file, fileButton(urlA));
    const old = requests.at(-1);
    const dialog = a.dialog;
    if (exit === 'cancel') {
      cancelDialog(dialog);
      assert.equal(old.signal.aborted, true);
    }
    const b = enter('b');
    assert.equal(old.signal.aborted, true);
    const urlB = '/api/threads/b/attachment?path=main.ts&preview=file';
    const opener = fileButton(urlB);
    await b.open(urlB, file, opener);
    const dialogB = b.dialog;
    const current = requests.at(-1);
    assert.equal(current.url, urlB);
    current.resolve('B\n目标行');
    await setImmediate();
    assert.equal(scrolls.length, 1);
    const body = scrolls.pop();
    assert.equal(body.parent, b.dialog);
    body.scrollTop = 120;
    b.closeButton.focus();
    if (outcome === 'reject') old.reject(new Error('A 的旧错误'));
    else old.resolve('A\n旧行');
    dialog.onClose({ currentTarget: dialog });
    await setImmediate();
    assert.equal(nextFrame(), 0);
    assert.equal(a.content, undefined);
    assert.equal(a.error, '');
    assert.equal(b.error, '');
    assert.deepEqual(b.content, { kind: 'text', text: 'B\n目标行' });
    assert.equal(document.activeElement, b.closeButton);
    assert.equal(body.scrollTop, 120);
    assert.deepEqual(scrolls, []);
    b.closeButton.onClick();
    dialogB.onClose({ currentTarget: dialogB });
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, opener);
  }
  assert.equal(requests.length, 6);
});

test('目标行已渲染但定位前切聊天，只有新聊天的同路径文件滚动', async t => {
  const { enter, fileButton, requests, renderedText, scrolls } = chatFixture(t, 'FilePreview');
  const file = previewFile('notes.md#L2');
  const first = '/api/threads/a/attachment?itemId=1&path=notes.md%23L2&preview=file';
  const next = '/api/threads/b/attachment?itemId=1&path=notes.md%23L2&preview=file';
  const a = enter('a');
  await a.open(first, file, fileButton(first));
  let b;
  vue.watch(() => a.content, () => {
    b = enter('b');
    void b.open(next, file, fileButton(next));
  }, { flush: 'post', once: true });
  requests[0].resolve('标题\n旧目标');
  await setImmediate();
  assert.ok(renderedText.some(node => node.text === '旧目标' && node.parent['data-target-line']));
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(requests.map(request => request.url), [first, next]);
  assert.equal(requests[1].signal.aborted, false);
  assert.deepEqual(scrolls, []);

  requests[1].resolve('标题\n新目标');
  await setImmediate();
  assert.equal(scrolls.length, 1);
  assert.equal(scrolls[0].parent, b.dialog);
});

test('同一聊天目标行已渲染时原入口被移除，定位前关闭且不回焦', async t => {
  const { enter, fileButton, requests, renderedText, scrolls, nextFrame, document } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const url = '/api/threads/a/attachment?itemId=1&path=main.ts%23L2&preview=file';
  const opener = fileButton(url);
  await preview.open(url, previewFile('main.ts#L2'), opener);
  vue.watch(() => preview.content, () => { opener.isConnected = false; }, { flush: 'post', once: true });
  requests[0].resolve('首行\n目标行');
  await setImmediate();
  assert.ok(renderedText.some(node => node.text === '目标行' && node.parent['data-target-line']));
  assert.deepEqual(scrolls, []);
  assert.equal(preview.dialog, null);
  assert.equal(preview.content, undefined);
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, document.body);
});

test('正文写入时关闭并同址重开，旧定位结束后新读取仍能取消且不重复', async t => {
  const { enter, fileButton, requests, nextFrame, scrolls } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const url = '/api/threads/a/attachment?itemId=1&path=notes.md%23L2&preview=file';
  const file = previewFile('notes.md#L2');
  const opener = fileButton(url);
  await preview.open(url, file, opener);
  // 在旧定位登记 nextTick 前先登记重开，让新读取先于旧 finally 开始。
  const stop = vue.watch(() => preview.content, () => {
    stop();
    preview.closeButton.onClick();
    void preview.open(url, file, opener);
  }, { flush: 'sync' });
  requests[0].resolve('标题\n旧目标');
  await setImmediate();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(preview.content, undefined);
  assert.deepEqual(scrolls, []);
  assert.equal(nextFrame(), 0);
  assert.deepEqual(requests.map(request => request.url), [url, url]);
  assert.equal(requests[1].signal.aborted, false);
  void preview.load();
  assert.equal(requests.length, 2);
  cancelDialog(preview.dialog);
  assert.equal(requests[1].signal.aborted, true);
});

test('长文件名只拆最后一个扩展名，正文链接别名与完整文件名和行列提示并存', async t => {
  const stem = '预览示例'.repeat(20) + '.spec';
  const name = stem + '.ts';
  const path = './' + name + '#L12C3';
  const url = '/api/threads/a/attachment?path=' + encodeURIComponent(path) + '&preview=file';
  for (const title of [name, '查看实现']) {
    const { enter, fileButton, renderedText } = chatFixture(t, 'FilePreview');
    const opener = fileButton(url);
    opener.textContent = title;
    await enter('a').open(url, previewFile(path), opener);
    const parts = renderedText.filter(node => node.parent.class === 'file-preview-name');
    assert.deepEqual(parts.map(node => node.text), [stem, '.ts']);
    assert.equal(parts[0].parent.title, name);
    assert.equal(parts[0].parent['aria-label'], title === name ? name : undefined);
    const heading = renderedText.filter(node => node.parent.class === 'file-preview-heading');
    assert.deepEqual(heading.map(node => node.text), title === name ? ['第 12 行，第 3 列'] : [title, '第 12 行，第 3 列']);
  }
});

test('普通文本保留原文，越界行号保留行列提示但不高亮或滚动', async t => {
  const text = '首行\r\n\r\n\n末行\n';
  for (const path of ['./main.ts', './main.ts:9:3']) {
    const { enter, fileButton, requests, renderedText, scrolls } = chatFixture(t, 'FilePreview');
    const preview = enter('a');
    const url = '/api/threads/a/attachment?path=' + encodeURIComponent(path) + '&preview=file';
    await preview.open(url, previewFile(path), fileButton(url));
    requests[0].resolve(text);
    await setImmediate();
    assert.deepEqual(scrolls, []);
    const rows = renderedText.filter(node => node.parent.class === 'source-line');
    const location = renderedText.find(node => node.class === 'file-preview-location');
    if (path === './main.ts') {
      assert.equal(location, undefined);
      assert.deepEqual(rows, []);
      assert.ok(renderedText.some(node => node.text === text));
    } else {
      assert.equal(location.text, '第 9 行，第 3 列');
      // 行号不进入正文。按 LF 拆分，CR 保留，空串由一个空格占位。
      assert.deepEqual(rows.map(node => node.text), ['首行\r', '\r', ' ', '末行', ' ']);
      assert.ok(rows.every(node => node.parent.lineNumber?.['aria-hidden'] === 'true'));
      assert.ok(rows.every(node => !node.parent['data-target-line']));
    }
  }
});

test('正文超时后从按钮重试，空文件也结束等待并保留关闭焦点', async t => {
  const { enter, fileButton, requests, buttons, renderedText, document } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const url = '/fixture/empty.txt';
  await preview.open(url, previewFile('empty.txt'), fileButton(url));
  const statusText = () => renderedText.findLast(node => node.parent.role === 'status');
  const loading = statusText();
  assert.match(loading.text, /正在加载预览/);
  const message = '请求超时，请刷新后重试。';
  requests[0].reject(new Error(message));
  await setImmediate();
  assert.equal(loading.parent.removed, true);
  const alert = renderedText.find(node => node.role === 'alert');
  assert.equal(alert.text, message);

  const retry = buttons.find(button => button.text === '重试');
  retry.focus();
  const pending = retry.onClick();
  await vue.nextTick();
  assert.equal(document.activeElement, preview.closeButton);
  assert.equal(alert.removed, true);
  assert.equal(retry.removed, true);
  const waiting = statusText();
  assert.notEqual(waiting, loading);
  assert.deepEqual(requests.map(request => request.url), [url, url]);
  requests[1].resolve('');
  await pending;
  await vue.nextTick();
  const state = waiting.parent.parent;
  assert.equal(state.class, 'file-preview-state');
  assert.equal(state.removed, true);
  assert.deepEqual(preview.content, { kind: 'text', text: '' });
  assert.equal(preview.error, '');
  assert.equal(document.activeElement, preview.closeButton);
});

test('正文重试期间原按钮改指另一行，旧结果不滚动，重开后只定位新的空行', async t => {
  const { enter, fileButton, requests, renderedText, scrolls } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const first = '/api/threads/a/attachment?path=notes.md%23L1&preview=file';
  const next = '/api/threads/a/attachment?path=notes.md%23L3C5&preview=file';
  const opener = fileButton(first);
  await preview.open(first, previewFile('notes.md#L1'), opener);
  requests[0].reject(new Error('首次读取失败'));
  await setImmediate();
  const retry = preview.load();
  opener.dataset.filePreview = next;
  requests[1].resolve('旧正文');
  await retry;
  await vue.nextTick();
  assert.equal(preview.selected, undefined);
  assert.deepEqual(scrolls, []);

  await preview.open(next, previewFile('notes.md#L3C5'), opener);
  requests[2].resolve('标题\r\n正文\r\n\n末行');
  await setImmediate();
  assert.deepEqual(requests.map(request => request.url), [first, first, next]);
  assert.equal(preview.content.kind, 'text');
  const rows = renderedText.filter(node => node.parent.class === 'source-line');
  assert.deepEqual(rows.map(node => node.text), ['标题\r', '正文\r', ' ', '末行']);
  assert.deepEqual(rows.map(node => !!node.parent['data-target-line']), [false, false, true, false]);
  assert.equal(scrolls.length, 1);
  assert.equal(scrolls[0], rows[2].parent.parent);
});

test('同名 HTML 换聊天后旧沙箱加载完成，只有新沙箱收到 B 的正文', async t => {
  const { enter, fileButton, document, requests, htmlFrames } = chatFixture(t, 'FilePreview');
  const file = { name: 'index.html', kind: 'html' };
  for (const key of ['a', 'b']) {
    const url = '/' + key + '/index.html';
    await enter(key).open(url, file, fileButton(url));
    requests.at(-1).resolve('<p>' + key + '</p>');
    await setImmediate();
  }
  const [old, current] = htmlFrames;
  const focused = document.activeElement;
  old.onLoad({ target: old, currentTarget: old });
  current.onLoad({ target: current, currentTarget: current });
  assert.deepEqual(old.messages, []);
  assert.deepEqual(current.messages, [{ type: 'codex-html-preview', html: '<p>b</p>' }]);
  assert.equal(document.activeElement, focused);
});

test('HTML 正文返回后、沙箱首次加载前入口移除或改指，关闭时不交付正文也不回焦', async t => {
  const { enter, fileButton, document, requests, nextFrame } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const url = '/a/index.html';
  for (const change of ['移除', '改指']) {
    const opener = fileButton(url);
    await preview.open(url, { name: 'index.html', kind: 'html' }, opener);
    requests.at(-1).resolve('<p>原正文</p>');
    await setImmediate();
    const frame = preview.htmlFrame;
    assert.equal(preview.content.text, '<p>原正文</p>');
    if (change === '移除') opener.isConnected = false;
    else opener.dataset.filePreview = '/a/other.html';
    frame.onLoad({ target: frame, currentTarget: frame });
    await vue.nextTick();
    assert.deepEqual(frame.messages, []);
    assert.equal(preview.dialog, null);
    assert.equal(preview.content, undefined);
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, document.body);
  }
});

test('HTML 沙箱失焦后按 Escape 关闭，重开另一记录时旧沙箱不抢焦点', async t => {
  const { enter, fileButton, document, requests, htmlFrames, nextFrame } = chatFixture(t, 'FilePreview');
  const file = { name: 'index.html', kind: 'html' };
  const openerA = fileButton('/a/index.html');
  const a = enter('a');
  await a.open('/a/index.html', file, openerA);
  requests[0].resolve('<p>a</p>');
  await setImmediate();
  const old = htmlFrames[0];
  old.onLoad({ target: old, currentTarget: old });
  a.closeButton.focus();
  cancelDialog(a.dialog);
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, openerA);

  const openerB = fileButton('/b/index.html');
  const b = enter('b');
  await b.open('/b/index.html', file, openerB);
  requests[1].resolve('<p>b</p>');
  await setImmediate();
  const current = htmlFrames[1];
  old.onLoad({ target: old, currentTarget: old });
  current.onLoad({ target: current, currentTarget: current });
  assert.deepEqual(old.messages, [{ type: 'codex-html-preview', html: '<p>a</p>' }]);
  assert.deepEqual(current.messages, [{ type: 'codex-html-preview', html: '<p>b</p>' }]);
  assert.equal(document.activeElement, b.dialog);
  cancelDialog(b.dialog);
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, openerB);
});

test('同聊天正文、审阅和附件入口快速换源后，旧回调不抢 B 的焦点或位置', async t => {
  for (const entry of ['正文', '审阅', '附件']) {
    const { filePreview, document, requests, nextFrame, scrolls, renderedText, Element, markdown,
      fileEntry, openConversationLink } = conversationLinkFixture(t);
    const preview = filePreview.value;
    const headings = [];
    const path = 'b/main.ts#L1';
    let current;
    if (entry === '正文') {
      const link = markdown('[正文](' + path + ')');
      current = new Element(/^\[正文\]\((.+)\)$/.exec(link)[1]);
    } else if (entry === '审阅') {
      current = fileEntry({ id: 'B', type: 'fileChange' }, path, headings);
    } else {
      current = fileEntry({ id: '附件' }, path);
    }
    const previous = fileEntry({ id: 'A', type: 'fileChange' }, 'a/main.ts#L2', headings);
    openConversationLink({ target: previous });
    await vue.nextTick();
    assert.equal(preview.selected.line, 2);
    preview.close();
    openConversationLink({ target: current });
    await vue.nextTick();
    assert.equal(preview.selected.line, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].url, current.button.dataset.filePreview);
    requests[1].resolve('B 当前正文');
    await setImmediate();
    assert.equal(preview.error, '');
    const row = renderedText.find(node => node.text === 'B 当前正文' && node.parent['data-target-line']);
    assert.ok(row);
    assert.equal(scrolls.length, 1);
    const body = scrolls.pop();
    assert.equal(body, row.parent.parent);
    assert.equal(body.parent, preview.dialog);

    body.scrollTop = 120;
    preview.closeButton.focus();
    requests[0].resolve('A\n迟到正文');
    await setImmediate();
    assert.deepEqual(preview.content, { kind: 'text', text: 'B 当前正文' });
    assert.equal(preview.error, '');
    assert.equal(nextFrame(), 0);
    assert.equal(document.activeElement, preview.closeButton);
    assert.equal(body.scrollTop, 120);
    assert.deepEqual(scrolls, []);
    assert.deepEqual(headings, []);
    preview.close();
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, current.button);
    assert.deepEqual(headings, entry === '审阅' ? ['B'] : []);
  }
});

test('文件媒体未报错也未主动关闭时直接切聊天，移除来源并只重置一次音视频', async t => {
  for (const name of ['clip.mp4', 'track.mp3', 'chart.png']) {
    const { enter, fileButton, nextFrame } = chatFixture(t, 'FilePreview');
    const preview = enter('a');
    const url = '/api/threads/a/attachment?itemId=1&path=' + name + '&preview=file';
    await preview.open(url, previewFile(name), fileButton(url));
    const media = preview.media;
    assert.equal(media.src, url);
    enter('b');
    assert.equal(media.src, undefined);
    if (name === 'chart.png') assert.equal(media.releases, 1);
    else assert.deepEqual(media.loads, [undefined]);
    assert.equal(nextFrame(), 0);
  }
});

test('同聊天视频入口移除或改指后才报错，只释放旧视频且不回焦失效入口', async t => {
  const first = '/a/old.mp4';
  const next = '/a/new.mp4';
  for (const change of ['移除', '改指']) {
    const { enter, fileButton, document, nextFrame } = chatFixture(t, 'FilePreview');
    const preview = enter('a');
    const opener = fileButton(first);
    await preview.open(first, previewFile('old.mp4'), opener);
    const old = preview.media;
    if (change === '移除') opener.isConnected = false;
    else opener.dataset.filePreview = next;
    old.onError({ currentTarget: old });
    await vue.nextTick();
    assert.deepEqual(old.loads, [undefined]);
    assert.equal(preview.dialog, null);
    assert.equal(preview.error, '');
    nextFrame();
    assert.equal(document.activeElement, document.body);

    await preview.open(next, previewFile('new.mp4'), change === '移除' ? fileButton(next) : opener);
    const current = preview.media;
    old.onError({ currentTarget: old });
    await vue.nextTick();
    assert.deepEqual(old.loads, [undefined]);
    assert.deepEqual(current.loads, []);
    assert.equal(current.src, next);
    assert.equal(preview.media, current);
    assert.equal(preview.error, '');
  }
});

test('A 视频刚报错就切聊天只重置一次，迟到错误和关闭不释放 B 的同名视频', async t => {
  const { enter, document, fileButton, nextFrame } = chatFixture(t, 'FilePreview');
  const file = { name: 'clip.mp4', kind: 'video' };
  const a = enter('a');
  await a.open('/a/clip.mp4', file, fileButton('/a/clip.mp4'));
  const dialog = a.dialog;
  const old = a.media;
  old.onError({ currentTarget: old });
  const b = enter('b');
  assert.deepEqual(old.loads, [undefined]);
  await b.open('/b/clip.mp4', file, fileButton('/b/clip.mp4'));
  const current = b.media;
  assert.notEqual(old, current);
  b.closeButton.focus();
  old.onError({ currentTarget: old });
  dialog.onClose({ currentTarget: dialog });
  nextFrame();
  assert.deepEqual(old.loads, [undefined]);
  assert.deepEqual(current.loads, []);
  assert.equal(current.src, '/b/clip.mp4');
  assert.equal(b.error, '');
  assert.equal(document.activeElement, b.closeButton);
  b.close();
  enter('c');
  assert.deepEqual(current.loads, [undefined]);
  assert.equal(nextFrame(), 0);
});

test('打开同源正文大图后切聊天，A 的加载、错误和关闭不影响 B 的缩放与焦点', async t => {
  const { enter, Image, document, nextFrame, observers } = chatFixture(t, 'ImagePreview');
  const open = preview => preview.openImage({ target: new Image('/shared.png'), preventDefault() {} });
  const a = enter('a');
  await open(a);
  const dialog = a.dialog;
  const old = a.image;
  assert.equal(observers[0].stage, a.stage);
  observers[0].notify();
  const b = enter('b');
  assert.equal(observers[0].disconnects, 1);
  await open(b);
  const current = b.image;
  assert.notEqual(old, current);
  assert.equal(document.activeElement, b.dialog);
  old.onLoad({ currentTarget: old, type: 'load' });
  assert.equal(b.status, 'loading');
  current.onLoad({ currentTarget: current, type: 'load' });
  b.zoom(2, { x: -100, y: 0 });
  old.onError({ currentTarget: old, type: 'error' });
  dialog.onClose({ currentTarget: dialog });
  assert.equal(nextFrame(), 0);
  assert.equal(old.releases, 1);
  assert.equal(current.releases, 0);
  assert.equal(current.src, '/shared.png');
  assert.equal(b.status, 'ready');
  assert.deepEqual(b.transform, { scale: 2, x: 100, y: 0 });
  assert.equal(document.activeElement, b.dialog);
  assert.equal(observers[1].stage, b.stage);
  b.stage.clientWidth = 600;
  observers[1].notify();
  observers[1].notify();
  assert.equal(nextFrame(), 1);
  assert.deepEqual(b.transform, { scale: 2, x: 20, y: 0 });
  observers[1].notify();
  b.close();
  enter('c');
  assert.equal(nextFrame(), 0);
  assert.equal(observers[1].disconnects, 1);
  assert.equal(current.releases, 1);
});

test('大图按 Escape 后立即切聊天，旧指针、错误和关闭事件不改变新图', async t => {
  const { enter, Image, document, buttons, nextFrame, observers } = chatFixture(t, 'ImagePreview');
  const a = enter('a');
  const oldTarget = new Image('/a/shared.png');
  await a.openImage({ target: oldTarget, preventDefault() {} });
  const dialog = a.dialog;
  const old = a.image;
  old.onLoad({ currentTarget: old, type: 'load' });
  a.pointerDown({ pointerId: 1, pointerType: 'touch', button: 0, clientX: 0, clientY: 0 });
  a.pointerDown({ pointerId: 2, pointerType: 'touch', button: 0, clientX: 100, clientY: 0 });
  a.pointerMove({ pointerId: 2, clientX: 180, clientY: 0 });
  assert.equal(a.pointers.size, 2);
  cancelDialog(dialog);
  assert.equal(document.activeElement, oldTarget);
  const b = enter('b');
  assert.equal(old.releases, 1);
  assert.equal(a.pointers.size, 0);
  assert.equal(observers[0].disconnects, 1);
  const target = new Image('/b/shared.png');
  await b.openImage({ target, preventDefault() {} });
  const current = b.image;
  current.onLoad({ currentTarget: current, type: 'load' });
  b.zoom(2);
  a.pointerMove({ pointerId: 2, clientX: 400, clientY: 0 });
  a.pointerEnd({ pointerId: 1 });
  old.onError({ currentTarget: old, type: 'error' });
  dialog.onClose({ currentTarget: dialog });
  assert.equal(b.status, 'ready');
  assert.deepEqual(b.transform, { scale: 2, x: 0, y: 0 });
  assert.equal(document.activeElement, b.dialog);
  assert.equal(current.releases, 0);
  assert.equal(nextFrame(), 0);
  const closeButton = buttons.find(button => button['aria-label'] === '关闭图片预览' && button.parent.parent === b.dialog);
  closeButton.focus();
  closeButton.onClick();
  enter('c');
  assert.equal(document.activeElement, target);
  assert.equal(observers[1].disconnects, 1);
  assert.equal(current.releases, 1);
});

test('双指缩放中断后单指接续拖动，还原后从当前触点重新缩放，关闭清空触点', async t => {
  const { enter, Image, buttons } = chatFixture(t, 'ImagePreview');
  const preview = enter('a');
  await preview.openImage({ target: new Image('/photo.png'), preventDefault() {} });
  const { image, stage } = preview;
  image.onLoad({ currentTarget: image, type: 'load' });
  function touch(pointerId, clientX, clientY = 120) {
    return { pointerId, pointerType: 'touch', clientX, clientY, preventDefault() {} };
  }

  // 两指从画布中心两侧等距起步，左指移远后指距翻倍，中心左移 40px。
  stage.onPointerdown(touch(1, 120));
  stage.onPointerdown(touch(2, 200));
  stage.onPointermove(touch(1, 40));
  assert.deepEqual(preview.transform, { scale: 2, x: -40, y: 0 });
  stage.onPointercancel({ pointerId: 2 });
  assert.equal(preview.pointers.size, 1);
  stage.onLostpointercapture({ pointerId: 2 });
  stage.onPointermove(touch(2, 300));
  stage.onPointermove(touch(1, 56, 132));
  assert.deepEqual(preview.transform, { scale: 2, x: -24, y: 12 });
  stage.onPointerup({ pointerId: 1 });
  assert.equal(preview.pointers.size, 0);

  await vue.nextTick();
  const reset = buttons.find(button => button.text === '还原');
  assert.equal(reset.disabled, false);
  reset.onClick();
  await vue.nextTick();
  assert.equal(reset.disabled, true);
  stage.onPointerdown(touch(1, 40));
  stage.onPointermove(touch(1, 120));
  assert.deepEqual(preview.transform, { scale: 1, x: 0, y: 0 });
  stage.onPointerdown(touch(2, 200));
  stage.onPointermove(touch(2, 280));
  assert.deepEqual(preview.transform, { scale: 2, x: 40, y: 0 });
  stage.onLostpointercapture({ pointerId: 1 });
  stage.onPointermove(touch(2, 272, 104));
  assert.deepEqual(preview.transform, { scale: 2, x: 32, y: -16 });

  preview.close();
  assert.equal(preview.pointers.size, 0);
  const closed = { ...preview.transform };
  stage.onPointermove(touch(2, 180));
  stage.onLostpointercapture({ pointerId: 2 });
  assert.deepEqual(preview.transform, closed);
  assert.equal(image.releases, 1);
});

test('图片未就绪或滚轮越过倍率边界时只阻止页面滚动，反向缩放仍以指针为中心', async t => {
  const { enter, Image } = chatFixture(t, 'ImagePreview');
  const preview = enter('a');
  await preview.openImage({ target: new Image('/photo.png'), preventDefault() {} });
  const { image, stage } = preview;
  const bounds = t.mock.method(stage, 'getBoundingClientRect');
  let reads = 0;
  for (const [node, key] of [[stage, 'clientWidth'], [stage, 'clientHeight'], [image, 'offsetWidth'], [image, 'offsetHeight']]) {
    const size = node[key];
    Object.defineProperty(node, key, { get() { reads++; return size; } });
  }
  const preventDefault = t.mock.fn();
  function wheel(deltaY) {
    stage.onWheel({ clientX: 180, clientY: 120, deltaY, preventDefault });
  }
  function unchanged(deltaY) {
    const before = preview.transform;
    const measurements = reads;
    const calls = bounds.mock.callCount();
    const prevented = preventDefault.mock.callCount();
    wheel(deltaY);
    assert.equal(preventDefault.mock.callCount(), prevented + 1);
    assert.equal(bounds.mock.callCount(), calls);
    assert.equal(reads, measurements);
    assert.equal(preview.transform, before);
  }
  unchanged(-120);
  image.onLoad({ currentTarget: image, type: 'load' });
  unchanged(120);
  preview.zoom(8);
  unchanged(-120);
  preview.zoom(8, { x: 0, y: 0 }, { x: 12, y: 0 });
  assert.equal(preview.transform.x, 12);
  wheel(120);
  const { scale, x } = preview.transform;
  assert.ok(scale < 8 && scale > 1);
  assert.ok(Math.abs((20 - 12) * scale / 8 + x - 20) < 1e-6);
  unchanged(0);
  image.onError({ currentTarget: image, type: 'error' });
  unchanged(120);
});

test('画布偏移时滚轮以鼠标为中心缩放，双击还原或放大，只有主键能拖动', async t => {
  const { enter, Image } = chatFixture(t, 'ImagePreview');
  const preview = enter('a');
  await preview.openImage({ target: new Image('/photo.png'), preventDefault() {} });
  const { image, stage } = preview;
  image.onLoad({ currentTarget: image, type: 'load' });
  stage.getBoundingClientRect = () => ({ left: 40, top: 20, width: 320, height: 240 });
  let prevented = 0;
  const cursor = { clientX: 260, clientY: 110, preventDefault() { prevented++; } };
  stage.onWheel({ ...cursor, deltaY: -120 });
  const { scale, x, y } = preview.transform;
  assert.ok(scale > 1);
  // 鼠标在画布中心右侧 60px、上方 30px，缩放后仍指向同一处细节。
  assert.ok(Math.abs(60 * scale + x - 60) < 1e-6);
  assert.ok(Math.abs(-30 * scale + y + 30) < 1e-6);
  stage.onDblclick(cursor);
  assert.deepEqual(preview.transform, { scale: 1, x: 0, y: 0 });
  stage.onDblclick(cursor);
  assert.deepEqual(preview.transform, { scale: 2, x: 0, y: 0 });
  assert.equal(prevented, 3);

  const mouse = { ...cursor, pointerId: 1, pointerType: 'mouse' };
  stage.onPointerdown({ ...mouse, button: 2 });
  stage.onPointermove({ ...mouse, clientX: 240 });
  assert.equal(preview.pointers.size, 0);
  assert.deepEqual(preview.transform, { scale: 2, x: 0, y: 0 });
  stage.onPointerdown({ ...mouse, button: 0 });
  stage.onPointermove({ ...mouse, clientX: 240 });
  stage.onPointerup(mouse);
  assert.deepEqual(preview.transform, { scale: 2, x: -20, y: 0 });
});

test('大图加载中和失败时隐藏手势提示并禁用缩放，关闭重试成功后才可操作', async t => {
  const { enter, Image, buttons, renderedText, document } = chatFixture(t, 'ImagePreview');
  const preview = enter('a');
  const target = new Image('/photo.png');
  const open = () => preview.gallery.onClick({ target, preventDefault() {} });
  await open();
  const controls = buttons.filter(button => button.parent['aria-label'] === '缩放图片');
  const close = buttons.find(button => button['aria-label'] === '关闭图片预览');
  const hint = () => renderedText.find(node => node.class === 'image-preview-hint' && node.parent === preview.dialog);
  function assertUnavailable() {
    assert.deepEqual(controls.map(button => button.disabled), [true, true, true]);
    assert.notEqual(close.disabled, true);
    assert.equal(preview.image.parent.style.visibility, 'hidden');
    assert.equal(hint().style.visibility, 'hidden');
    preview.dialog.onKeydown({ key: 'ArrowRight', preventDefault: assert.fail });
    assert.deepEqual(preview.transform, { scale: 1, x: 0, y: 0 });
  }

  const loading = renderedText.find(node => node.parent.role === 'status');
  assert.match(loading.text, /正在加载图片/);
  assertUnavailable();
  preview.image.onError({ currentTarget: preview.image, type: 'error' });
  await vue.nextTick();
  assert.equal(loading.parent.removed, true);
  assert.match(renderedText.find(node => node.role === 'alert').text, /图片加载失败，请关闭后重试/);
  assertUnavailable();
  close.onClick();
  await vue.nextTick();
  assert.equal(document.activeElement, target);

  await open();
  preview.image.onLoad({ currentTarget: preview.image, type: 'load' });
  await vue.nextTick();
  assert.equal(preview.image.parent.style.visibility, 'visible');
  assert.equal(hint().style.visibility, 'visible');
  const zoomIn = buttons.findLast(button => button['aria-label'] === '放大图片');
  assert.equal(zoomIn.disabled, false);
  zoomIn.onClick();
  assert.equal(preview.transform.scale, 1.5);
});

test('缩放按钮到上下限失焦时只回到控件组，用户移焦后不抢焦点', async t => {
  const { preview, Button, document } = fixture(t, 'ImagePreview');
  const controls = { focus() { document.activeElement = this; } };
  const lower = new Button(true);
  document.activeElement = lower;
  preview.keepZoomFocus({ target: lower, currentTarget: controls, relatedTarget: null });
  assert.equal(document.activeElement, controls);

  const upper = new Button(true);
  document.activeElement = upper;
  preview.keepZoomFocus({ target: upper, currentTarget: controls, relatedTarget: null });
  assert.equal(document.activeElement, controls);

  const other = {};
  document.activeElement = other;
  preview.keepZoomFocus({ target: lower, currentTarget: controls, relatedTarget: other });
  assert.equal(document.activeElement, other);

  const enabled = new Button(false);
  preview.keepZoomFocus({ target: enabled, currentTarget: controls, relatedTarget: null });
  assert.equal(document.activeElement, other);
});

test('放大后方向键平移，Alt、Ctrl、Meta 和未放大状态不改变图片', async t => {
  const { preview } = fixture(t, 'ImagePreview');
  preview.status.value = 'ready';
  preview.image.value = { offsetWidth: 400, offsetHeight: 400 };
  preview.stage.value = { clientWidth: 100, clientHeight: 100 };
  preview.transform.value = { scale: 2, x: 0, y: 0 };
  let prevented = 0;
  const key = name => ({ key: name, altKey: false, ctrlKey: false, metaKey: false, preventDefault() { prevented++; } });

  preview.panWithKeyboard(key('ArrowLeft'));
  assert.deepEqual(preview.transform.value, { scale: 2, x: 64, y: 0 });
  preview.panWithKeyboard(key('ArrowRight'));
  preview.panWithKeyboard(key('ArrowUp'));
  preview.panWithKeyboard(key('ArrowDown'));
  assert.deepEqual(preview.transform.value, { scale: 2, x: 0, y: 0 });
  assert.equal(prevented, 4);

  for (const modifier of ['altKey', 'ctrlKey', 'metaKey']) {
    preview.transform.value = { scale: 2, x: 10, y: -20 };
    const event = key('ArrowLeft');
    event[modifier] = true;
    preview.panWithKeyboard(event);
    assert.deepEqual(preview.transform.value, { scale: 2, x: 10, y: -20 });
  }
  preview.transform.value = { scale: 1, x: 10, y: -20 };
  preview.panWithKeyboard(key('ArrowLeft'));
  assert.deepEqual(preview.transform.value, { scale: 1, x: 10, y: -20 });
  assert.equal(prevented, 4);
});

test('同聊天正文重绘保留已放大的原图和位置，关闭时只回焦仍同源的入口', async t => {
  for (const nextSrc of ['/a.png', '/b.png', null]) {
    const { enter, document, observers } = chatFixture(t, 'ImagePreview');
    // 同一条消息按序号复用缩略图，移除图片时正文插槽不再提供该节点。
    function renderMessage(src) {
      const thumbnail = src ? vue.h('img', { key: 0, src, role: 'button' }) : null;
      const preview = enter('chat', undefined, { default: () => thumbnail });
      return { preview, target: thumbnail?.el };
    }
    const { preview, target } = renderMessage('/a.png');
    await preview.gallery.onClick({ target, preventDefault() {} });
    const large = preview.image;
    large.onLoad({ currentTarget: large, type: 'load' });
    preview.zoom(2, { x: -30, y: 25 });
    await vue.nextTick();

    const updated = renderMessage(nextSrc);
    assert.equal(updated.preview, preview);
    if (nextSrc) {
      assert.equal(updated.target, target);
      assert.equal(target.src, nextSrc);
    } else assert.equal(target.isConnected, false);
    assert.equal(preview.image, large);
    assert.equal(large.src, '/a.png');
    assert.equal(large.releases, 0);
    assert.equal(preview.status, 'ready');
    assert.deepEqual(preview.transform, { scale: 2, x: 30, y: -25 });
    assert.equal(document.activeElement, preview.dialog);
    assert.equal(observers.length, 1);
    assert.equal(observers[0].disconnects, 0);

    cancelDialog(preview.dialog);
    await vue.nextTick();
    assert.equal(large.releases, 1);
    assert.equal(target.releases, 0);
    assert.equal(observers[0].disconnects, 1);
    assert.equal(document.activeElement, nextSrc === '/a.png' ? target : document.body);
  }
});

test('执行轮替换同路径本地图或同址消息附件，重开当前缩略图时还原缩放并独立释放大图', async t => {
  const local = id => ({ id, type: 'imageView', path: '/fixture/shared.png' });
  const attachment = id => ({ id, type: 'userMessage', content: [{ type: 'image', url: 'https://example.test/shared.png' }] });
  for (const makeItem of [local, attachment]) {
    const { enter, document, observers, nextFrame } = chatFixture(t, 'ImagePreview');
    const turn = { id: 'live', status: 'inProgress', items: [makeItem('old')] };
    let blocks = [];
    function renderTurn(items) {
      blocks = conversationBlocks(items, blocks, 'thread');
      // ImageGroup 按记录挂载，用户附件随所属消息替换。这里只模拟最终的缩略图节点。
      const [item] = blocks[0].items;
      const { assetUrl } = bindLinks({ props: { threadId: 'a', item }, threadUrl });
      const src = item.type === 'imageView' ? assetUrl(item.path) : item.content[0].url;
      const thumbnail = vue.h('img', { key: item.id, src, role: 'button' });
      const preview = enter('a', undefined, { default: () => thumbnail });
      return { preview, target: thumbnail.el };
    }
    const { preview, target } = renderTurn(turn.items);
    await preview.gallery.onClick({ target, preventDefault() {} });
    const oldDialog = preview.dialog;
    const old = preview.image;
    old.onLoad({ currentTarget: old, type: 'load' });
    preview.zoom(2, { x: -30, y: 25 });
    assert.deepEqual(preview.transform, { scale: 2, x: 30, y: -25 });
    observers[0].notify();

    const [updated] = mergeStreamUpdate([turn], {
      turns: [{ id: turn.id, status: turn.status, itemOrder: ['new'] }],
      updates: [{ turnId: turn.id, item: makeItem('new') }],
    });
    const current = renderTurn(updated.items);
    await vue.nextTick();
    assert.equal(current.preview, preview);
    assert.equal(target.isConnected, false);
    assert.notEqual(current.target, target);
    assert.equal(current.target.isConnected, true);
    if (makeItem === local) {
      const sources = [target, current.target].map(image => new URL(image.src, 'https://example.test').searchParams);
      assert.deepEqual(sources.map(query => query.get('itemId')), ['old', 'new']);
      assert.deepEqual(sources.map(query => query.get('path')), [turn.items[0].path, turn.items[0].path]);
    } else assert.equal(current.target.src, target.src);
    // 撤下后的关闭时机和备用回焦位置不在本例中约定。
    if (preview.dialog) cancelDialog(preview.dialog);
    await vue.nextTick();
    assert.equal(old.releases, 1);
    assert.equal(target.releases, 0);
    assert.equal(observers[0].disconnects, 1);
    assert.equal(nextFrame(), 0);

    preview.gallery.onKeydown({ key: 'Enter', target: current.target, preventDefault() {} });
    await vue.nextTick();
    const large = preview.image;
    assert.notEqual(large, old);
    assert.equal(large.src, current.target.src);
    assert.deepEqual(preview.transform, { scale: 1, x: 0, y: 0 });
    old.onLoad({ currentTarget: old, type: 'load' });
    assert.equal(preview.status, 'loading');
    large.onLoad({ currentTarget: large, type: 'load' });
    old.onError({ currentTarget: old, type: 'error' });
    oldDialog.onClose({ currentTarget: oldDialog });
    assert.equal(preview.status, 'ready');
    assert.equal(large.releases, 0);
    assert.equal(document.activeElement, preview.dialog);
    cancelDialog(preview.dialog);
    await vue.nextTick();
    assert.equal(document.activeElement, current.target);
    assert.equal(current.target.releases, 0);
    assert.equal(large.releases, 1);
    assert.equal(old.releases, 1);
    assert.equal(observers[1].disconnects, 1);
  }
});

test('正文大图按实际图源回焦，重开 B 时只保留 B 的替代文字、加载状态和缩放', async t => {
  const { enter, Image, document } = chatFixture(t, 'ImagePreview');
  const a = enter('a');
  const targetA = new Image('/a.png');
  targetA.currentSrc = '/a@2x.png';
  targetA.alt = '页面截图';
  await a.gallery.onClick({ target: targetA, preventDefault() {} });
  const old = a.image;
  assert.equal(old.src, targetA.currentSrc);
  assert.equal(old.alt, '页面截图');
  old.onLoad({ currentTarget: old, type: 'load' });
  a.zoom(2);
  assert.equal(a.transform.scale, 2);
  targetA.currentSrc = '/a@3x.png';
  a.close();
  await vue.nextTick();
  assert.equal(a.image, null);
  assert.equal(targetA.src, '/a.png');
  assert.equal(document.activeElement, document.body);
  assert.equal(old.releases, 1);

  const targetB = new Image('/b.png');
  targetB.currentSrc = '';
  targetB.alt = '';
  await a.gallery.onClick({ target: targetB, preventDefault() {} });
  const current = a.image;
  assert.notEqual(current, old);
  assert.equal(current.src, targetB.src);
  assert.equal(current.alt, '图片');
  assert.equal(document.activeElement, a.dialog);
  assert.equal(a.status, 'loading');
  assert.equal(a.transform.scale, 1);
  old.onError({ currentTarget: old, type: 'error' });
  assert.equal(a.status, 'loading');
  current.onLoad({ currentTarget: current, type: 'load' });
  a.zoom(2);
  assert.equal(a.status, 'ready');
  assert.equal(a.transform.scale, 2);
  assert.equal(current.releases, 0);
});

test('同址重开后旧图事件不改变当前提示，放大后当前图报错仍禁用缩放和平移', async t => {
  const { enter, Image, buttons, renderedText, document } = chatFixture(t, 'ImagePreview');
  const preview = enter('a');
  const target = new Image('blob:shared');
  const open = () => preview.gallery.onClick({ target, preventDefault() {} });
  await open();
  const old = preview.image;
  old.onLoad({ currentTarget: old, type: 'load' });
  preview.zoom(2);
  preview.close();
  await vue.nextTick();
  assert.equal(old.src, undefined);
  assert.equal(target.src, 'blob:shared');
  await open();
  const current = preview.image;
  assert.notEqual(current, old);
  assert.equal(preview.transform.scale, 1);
  const close = buttons.findLast(button => button['aria-label'] === '关闭图片预览');
  const controls = buttons.filter(button => button.parent['aria-label'] === '缩放图片' && button.parent.parent === close.parent);
  assert.ok('autofocus' in close);
  const loading = renderedText.find(node => node.parent.role === 'status' && node.parent.parent === preview.stage);
  old.onLoad({ currentTarget: old, type: 'load' });
  await vue.nextTick();
  assert.equal(preview.status, 'loading');
  assert.ok(!loading.parent.removed);
  assert.deepEqual(controls.map(button => button.disabled), [true, true, true]);

  current.onLoad({ currentTarget: current, type: 'load' });
  preview.zoom(2);
  old.onError({ currentTarget: old, type: 'error' });
  await vue.nextTick();
  assert.equal(preview.status, 'ready');
  assert.equal(loading.parent.removed, true);
  assert.deepEqual(controls.map(button => button.disabled), [false, false, false]);

  current.onError({ currentTarget: current, type: 'error' });
  await vue.nextTick();
  const alert = renderedText.find(node => node.role === 'alert' && node.parent === preview.stage);
  old.onLoad({ currentTarget: old, type: 'load' });
  await vue.nextTick();
  assert.equal(preview.status, 'error');
  assert.match(alert.text, /图片加载失败/);
  assert.ok(!alert.removed);
  assert.deepEqual(controls.map(button => button.disabled), [true, true, true]);
  assert.equal(preview.transform.scale, 2);
  preview.dialog.onKeydown({ key: 'ArrowRight', preventDefault: assert.fail });
  assert.deepEqual(preview.transform, { scale: 2, x: 0, y: 0 });
  assert.notEqual(close.disabled, true);
  close.focus();
  close.onClick();
  assert.equal(document.activeElement, target);
});

test('草稿区空格只从缩略图打开预览，旁边按钮的按键和点击保持原操作', async t => {
  const { enter, Image, Button, document } = chatFixture(t, 'ImagePreview');
  const preview = enter('draft', [{ id: 'a', url: '/a.png' }]);
  const action = new Button();
  const thumbnail = new Image('blob:local', 'a');
  let prevented = 0;
  function preventDefault() { prevented++; }

  action.focus();
  preview.gallery.onKeydown({ target: action, key: 'Enter', preventDefault });
  preview.gallery.onKeydown({ target: action, key: ' ', preventDefault });
  await preview.gallery.onClick({ target: action, preventDefault });
  assert.equal(document.activeElement, action);
  assert.equal(preview.selected, null);
  thumbnail.focus();
  preview.gallery.onKeydown({ target: thumbnail, key: 'Tab', preventDefault });
  assert.equal(prevented, 0);
  assert.equal(preview.selected, null);

  preview.gallery.onKeydown({ target: thumbnail, key: ' ', preventDefault });
  await vue.nextTick();
  assert.equal(prevented, 1);
  assert.equal(preview.selected.draft.id, 'a');
  assert.equal(preview.image.src, 'blob:local');
  assert.equal(document.activeElement, preview.dialog);
});

test('草稿标注定位只测一次图片宽高，画布变化后重新约束，切换标注保持倍率，下一张图重置位置', async t => {
  const { enter, Image, buttons, document, observers, nextFrame } = chatFixture(t, 'ImagePreview');
  const drafts = [
    { id: 'a', url: '/a.png', notes: [
      { x: 50, y: 50, text: '中心' },
      { x: 99, y: 1, text: '右上角' },
      { x: 37.5, y: 62.5, text: '左下细节' },
    ] },
    { id: 'b', url: '/b.png', notes: [{ x: 1, y: 99, text: '左下角' }] },
  ];
  const preview = enter('draft', drafts);
  const thumbnails = drafts.map(draft => new Image(draft.url, draft.id));
  preview.gallery.querySelector = selector => thumbnails.find(image => selector === `img[data-image-id="${image.dataset.imageId}"]`);
  async function openDraft(target) {
    await preview.gallery.onClick({ target, preventDefault() {} });
    const image = preview.image;
    Object.assign(image, { offsetWidth: 240, offsetHeight: 160 });
    image.onLoad({ currentTarget: image, type: 'load' });
    await vue.nextTick();
    return buttons.filter(button => button.parent['aria-label'] === '图片标注' && button.parent.parent === preview.dialog);
  }

  const notes = await openDraft(thumbnails[0]);
  assert.deepEqual(notes.map(button => button['aria-pressed']), [true, false, false]);
  const { offsetWidth, offsetHeight } = preview.image;
  const reads = { width: 0, height: 0 };
  Object.defineProperties(preview.image, {
    offsetWidth: { get() { reads.width++; return offsetWidth; } },
    offsetHeight: { get() { reads.height++; return offsetHeight; } },
  });
  preview.zoom(2);
  const centered = preview.transform;
  observers[0].notify();
  assert.equal(nextFrame(), 1);
  assert.equal(preview.transform, centered);
  assert.deepEqual(reads, { width: 0, height: 0 });
  notes[1].onClick();
  await vue.nextTick();
  assert.deepEqual(reads, { width: 1, height: 1 });
  // 图片放大到 480 × 320，画布为 320 × 240，靠边定位不能露出空白。
  assert.deepEqual(preview.transform, { scale: 2, x: -80, y: 40 });
  assert.deepEqual(notes.map(button => button['aria-pressed']), [false, true, false]);

  Object.assign(preview.stage, { clientWidth: 400, clientHeight: 280 });
  observers[0].notify();
  assert.equal(nextFrame(), 1);
  assert.deepEqual(reads, { width: 2, height: 2 });
  assert.deepEqual(preview.transform, { scale: 2, x: -40, y: 20 });

  preview.zoom(3);
  notes[2].onClick();
  await vue.nextTick();
  assert.deepEqual(preview.transform, { scale: 3, x: 90, y: -60 });
  assert.deepEqual(notes.map(button => button['aria-pressed']), [false, false, true]);
  preview.close();
  await vue.nextTick();
  assert.equal(document.activeElement, thumbnails[0]);

  const nextNotes = await openDraft(thumbnails[1]);
  assert.equal(preview.image.src, '/b.png');
  assert.deepEqual(nextNotes.map(button => button['aria-pressed']), [true]);
  assert.deepEqual(preview.transform, { scale: 1, x: 0, y: 0 });
});

test('上传期间打开草稿，缩略图替换后恢复对应入口，保留已移到其他控件的焦点', async t => {
  const draft = vue.reactive({ id: 'uploading' });
  const { preview, Image, document, closeButton } = fixture(t, 'ImagePreview', { images: [draft] });
  const original = new Image('blob:draft', draft.id);
  const uploaded = new Image(original.src, 'uploaded');
  const other = new Image(original.src, 'other');
  preview.gallery.value = vue.markRaw({
    querySelector: selector => selector === 'img[data-image-id="uploaded"]' ? uploaded : null,
  });
  for (const focus of [original, closeButton, document.body, other]) {
    draft.id = 'uploading';
    await preview.openImage({ target: original, preventDefault() {} });
    draft.id = 'uploaded';
    document.activeElement = focus;
    preview.close();
    assert.equal(document.activeElement, focus === other ? other : uploaded);
  }
});

test('正文图片关闭后只补回仍在原位的同一来源，不抢用户的新焦点', async t => {
  const { preview, document, Image } = fixture(t, 'ImagePreview');
  const opener = new Image('blob:original');
  const open = () => preview.openImage({ target: opener, preventDefault() {} });
  preview.dialog.value.close = () => { document.activeElement = document.body; };
  await open();
  preview.close();
  assert.equal(document.activeElement, opener);

  await open();
  opener.src = 'blob:replacement';
  preview.close();
  assert.equal(document.activeElement, document.body);

  await open();
  opener.isConnected = false;
  preview.close();
  assert.equal(document.activeElement, document.body);

  opener.isConnected = true;
  const other = {};
  preview.dialog.value.close = () => { document.activeElement = other; };
  await open();
  preview.close();
  assert.equal(document.activeElement, other);
});

test('切换草稿卸载图片预览时释放大图，不回焦旧草稿或清理其原图', async t => {
  const draft = { id: 'draft' };
  const { preview, document, Image, unmount } = fixture(t, 'ImagePreview', { images: [draft] });
  const target = new Image('blob:draft', draft.id);
  preview.gallery.value = vue.markRaw({ querySelector: () => target });
  preview.dialog.value.close = () => { document.activeElement = document.body; };
  await preview.openImage({ target, preventDefault() {} });
  const large = new Image(target.src);
  preview.image.value = large;
  unmount();
  assert.equal(large.src, undefined);
  assert.equal(target.src, 'blob:draft');
  assert.equal(document.activeElement, document.body);
});

test('关闭文件中止读取，迟到的正文和错误都不能恢复已关闭的预览', async t => {
  const { preview, openFile, requests } = fixture(t, 'FilePreview', { theme: 'light' });
  for (const failed of [false, true]) {
    await openFile('notes.txt', 'text');
    const current = requests.at(-1);
    assert.equal(current.signal.aborted, false);
    preview.close();
    assert.equal(current.signal.aborted, true);
    if (failed) current.reject(new Error('旧文件读取失败'));
    else current.resolve('旧文件正文');
    await setImmediate();
    assert.equal(preview.selected.value, undefined);
    assert.equal(preview.content.value, undefined);
    assert.equal(preview.error.value, '');
  }
});

test('同址重开后旧请求先结束，仍只读取一次新正文，卸载时能取消新请求', async t => {
  const { preview, openFile, requests, unmount } = fixture(t, 'FilePreview', { theme: 'light' });
  await openFile('notes.md', 'markdown');
  preview.close();
  await openFile('notes.md', 'markdown');
  const [old, current] = requests;
  assert.equal(old.signal.aborted, true);
  old.resolve('上一版');
  await setImmediate();
  assert.equal(preview.content.value, undefined);
  void preview.load();
  assert.equal(requests.length, 2);
  assert.equal(current.signal.aborted, false);
  unmount();
  assert.equal(current.signal.aborted, true);
  current.reject(new Error('卸载后才返回的错误'));
  await setImmediate();
  assert.equal(preview.error.value, '');
  assert.equal(preview.content.value, undefined);
});

test('连续换源后旧正文和旧错误晚于新文件返回，只保留当前文件', async t => {
  const { preview, openFile, requests } = fixture(t, 'FilePreview', { theme: 'light' });
  await openFile('a.txt', 'text');
  preview.close();
  await openFile('b.html', 'html');
  preview.close();
  await openFile('c.md', 'markdown');
  assert.deepEqual(requests.map(entry => entry.url), ['/fixture/a.txt', '/fixture/b.html', '/fixture/c.md']);
  assert.deepEqual(requests.map(entry => entry.signal.aborted), [true, true, false]);
  requests[2].resolve('# 当前文件');
  await setImmediate();
  requests[0].resolve('过期正文');
  requests[1].reject(new Error('过期错误'));
  await setImmediate();
  assert.deepEqual(preview.content.value, { kind: 'markdown', text: '# 当前文件' });
  assert.equal(preview.error.value, '');
});

test('正文换成图片后旧请求失败不覆盖图片错误，重试和卸载只处理图片资源', async t => {
  const { preview, openFile, requests, Image, unmount } = fixture(t, 'FilePreview', { theme: 'light' });
  await openFile('notes.txt', 'text');
  preview.close();
  await openFile('chart.png', 'image');
  const failed = new Image('/fixture/chart.png');
  preview.media.value = failed;
  preview.mediaFailed({ currentTarget: failed }, '无法显示此图片。');
  assert.equal(failed.src, undefined);
  requests[0].reject(new Error('旧正文读取失败'));
  await setImmediate();
  assert.equal(preview.error.value, '无法显示此图片。');
  await preview.load();
  assert.equal(requests.length, 1);
  assert.equal(preview.error.value, '');
  assert.deepEqual(preview.content.value, { kind: 'image', url: '/fixture/chart.png' });
  const current = new Image(preview.content.value.url);
  preview.media.value = current;
  unmount();
  assert.equal(current.src, undefined);
});

test('当前文件读取失败后可重试，重复点击只发一次请求并定位指定行', async t => {
  const { preview, openFile, requests, document, closeButton } = fixture(t, 'FilePreview', { theme: 'light' });
  const scrolls = [];
  preview.dialog.value.querySelector = selector => {
    assert.equal(selector, '[data-target-line]');
    return { scrollIntoView: options => scrolls.push(options) };
  };
  await openFile('notes.md', 'markdown', 2);
  requests[0].reject(new Error('正文读取失败'));
  await setImmediate();
  assert.equal(preview.error.value, '正文读取失败');
  assert.equal(preview.content.value, undefined);
  assert.deepEqual(scrolls, []);
  document.activeElement = {};
  const retry = preview.load();
  void preview.load();
  assert.equal(document.activeElement, closeButton);
  assert.equal(preview.error.value, '');
  assert.deepEqual(requests.map(entry => entry.url), ['/fixture/notes.md', '/fixture/notes.md']);
  requests[1].resolve('标题\n目标行');
  await retry;
  assert.equal(preview.error.value, '');
  assert.deepEqual(preview.content.value, { kind: 'text', text: '标题\n目标行' });
  assert.deepEqual(scrolls, [{ block: 'center' }]);
});

test('正文重试中撤回来源，迟到旧错误关闭预览且不污染下一条来源', async t => {
  const { preview, document, requests, fileButton } = fixture(t, 'FilePreview', { theme: 'light' });
  const openerA = fileButton('/fixture/a.md');
  await preview.open('/fixture/a.md', { name: 'a.md', kind: 'markdown' }, openerA);
  requests[0].reject(new Error('首次读取失败'));
  await setImmediate();
  const retry = preview.load();
  assert.equal(requests.length, 2);
  openerA.isConnected = false;
  requests[1].reject(new Error('撤回来源后的旧错误'));
  await retry;
  assert.equal(preview.selected.value, undefined);
  assert.equal(preview.error.value, '');

  const openerB = fileButton('/fixture/b.md');
  await preview.open('/fixture/b.md', { name: 'b.md', kind: 'markdown' }, openerB);
  requests[2].reject(new Error('当前文件读取失败'));
  await setImmediate();
  assert.equal(preview.error.value, '当前文件读取失败');
  assert.equal(document.activeElement, preview.closeButton.value);
});

test('同帧先后关闭两个文件只回焦后者，切换聊天卸载时取消未执行的回焦', async t => {
  const { preview, document, fileButton, nextFrame, unmount } = fixture(t, 'FilePreview', { theme: 'light' });
  preview.dialog.value.close = () => { document.activeElement = document.body; };
  async function openAndClose(name) {
    const opener = fileButton('/fixture/' + name);
    await preview.open('/fixture/' + name, { name, kind: 'image' }, opener);
    preview.close();
    return opener;
  }
  await openAndClose('a.png');
  const last = await openAndClose('b.png');
  nextFrame();
  assert.equal(document.activeElement, last);
  await openAndClose('c.png');
  unmount();
  nextFrame();
  assert.equal(document.activeElement, document.body);
});

test('审阅中较早的差异晚到，关闭预览只滚动已回焦的原文件行', async t => {
  const { preview, document, fileButton, nextFrame } = fixture(t, 'FilePreview', { theme: 'light' });
  const other = {};
  const scrolls = [];
  const heading = { scrollIntoView(options) { scrolls.push(options); } };
  const opener = fileButton('/fixture/chart.png', heading);
  for (const focus of [opener, document.body, other]) {
    await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
    preview.dialog.value.close = () => { document.activeElement = focus; };
    scrolls.length = 0;
    preview.close();
    nextFrame();
    assert.equal(document.activeElement, focus === other ? other : opener);
    assert.deepEqual(scrolls, focus === other ? [] : [{ block: 'nearest', inline: 'nearest' }]);
  }
});

test('审阅按序号复用文件按钮后，旧回焦不聚焦或滚动另一条文件', async t => {
  const { preview, document, fileButton, nextFrame } = fixture(t, 'FilePreview', { theme: 'light' });
  const opener = fileButton('/fixture/a.png', { scrollIntoView() { assert.fail('不应滚动另一文件'); } });
  for (const focus of [document.body, opener]) {
    opener.dataset.filePreview = '/fixture/a.png';
    await preview.open(opener.dataset.filePreview, { name: 'a.png', kind: 'image' }, opener);
    preview.dialog.value.close = () => { document.activeElement = focus; };
    preview.close();
    opener.dataset.filePreview = '/fixture/b.png';
    nextFrame();
    assert.equal(document.activeElement, focus);
  }
});

test('普通对话入口关闭文件预览不寻找审阅标题，用户移焦后保持新焦点', async t => {
  const { preview, document, fileButton, nextFrame } = fixture(t, 'FilePreview', { theme: 'light' });
  const other = {};
  const opener = fileButton('/fixture/chart.png');
  await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
  document.activeElement = opener;
  preview.close();
  nextFrame();
  assert.equal(document.activeElement, opener);

  await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
  preview.close();
  document.activeElement = other;
  nextFrame();
  assert.equal(document.activeElement, other);
});

test('音频重试后按 Escape 再打开视频，旧媒体错误和关闭事件不抢焦点或释放视频', async t => {
  const { enter, document, fileButton, buttons, nextFrame, requests } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  await preview.open('/fixture/audio', { name: 'audio', kind: 'audio' }, fileButton('/fixture/audio'));
  const dialog = preview.dialog;
  const old = preview.media;
  document.activeElement = old;
  old.onError({ currentTarget: old });
  await vue.nextTick();
  assert.deepEqual(old.loads, [undefined]);
  assert.equal(document.activeElement, preview.closeButton);
  assert.match(preview.error, /音频/);

  const retryButton = buttons.find(button => button.text === '重试');
  retryButton.focus();
  retryButton.onClick();
  await vue.nextTick();
  assert.equal(document.activeElement, preview.closeButton);
  const retry = preview.media;
  assert.notEqual(retry, old);
  old.onError({ currentTarget: old });
  assert.equal(preview.error, '');
  assert.equal(retry.src, '/fixture/audio');
  cancelDialog(dialog);
  await vue.nextTick();
  assert.deepEqual(retry.loads, [undefined]);

  const opener = fileButton('/fixture/video');
  await preview.open('/fixture/video', { name: 'video', kind: 'video' }, opener);
  assert.equal(requests.length, 0);
  const current = preview.media;
  document.activeElement = current;
  old.onError({ currentTarget: old });
  retry.onError({ currentTarget: retry });
  dialog.onClose({ currentTarget: dialog });
  assert.equal(nextFrame(), 0);
  assert.deepEqual(old.loads, [undefined]);
  assert.deepEqual(retry.loads, [undefined]);
  assert.deepEqual(current.loads, []);
  assert.equal(preview.error, '');
  assert.equal(document.activeElement, current);
  assert.equal(current.src, '/fixture/video');
  current.onError({ currentTarget: current });
  assert.equal(document.activeElement, preview.closeButton);
  assert.match(preview.error, /视频/);
  preview.closeButton.onClick();
  assert.deepEqual(current.loads, [undefined]);
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, opener);
});

test('文件预览按住 Enter 不重复关闭或重读，松开后仍可操作', async t => {
  const { enter, fileButton, buttons, requests, document, nextFrame } = chatFixture(t, 'FilePreview');
  const preview = enter('a');
  const opener = fileButton('/fixture/main.ts');
  await preview.open('/fixture/main.ts', { name: 'main.ts', kind: 'text' }, opener);
  const closeButton = buttons[0];
  assert.equal(typeof closeButton.onKeydown, 'function');
  let prevented = false;
  closeButton.onKeydown({ key: 'Enter', repeat: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(preview.selected.url, '/fixture/main.ts');

  requests[0].reject(new Error('读取失败'));
  await setImmediate();
  const retryButton = buttons.find(button => button.text === '重试');
  assert.ok(retryButton);
  prevented = false;
  retryButton.onKeydown({ key: 'Enter', repeat: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const beforeRetry = requests.length;
  retryButton.onClick();
  assert.equal(requests.length, beforeRetry + 1);
  assert.equal(document.activeElement, closeButton);

  preview.close();
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, opener);
});
