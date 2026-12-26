import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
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

function environment(name, runtime = vue) {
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
  const requests = [];
  const icon = () => null;
  const imports = {
    vue: runtime,
    '@element-plus/icons-vue': { Close: icon, Document: icon, Loading: icon, ZoomIn: icon, ZoomOut: icon },
    './imageZoom': imageZoom,
    '../../../api': {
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
  new Function('require', 'module', 'exports', 'document', 'HTMLImageElement', 'HTMLMediaElement', 'CSS',
    'ResizeObserver', 'cancelAnimationFrame', 'requestAnimationFrame', previews.get(name))(
    key => imports[key] || {}, module, module.exports, document, Image, Media, { escape: value => value },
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
  return { component, document, Image, Media, fileButton, requests, nextFrame, observers };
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
function chatFixture(t, name) {
  const env = environment(name);
  const { component, document, Image, Media } = env;
  const scrolls = [];
  const htmlFrames = [];
  const targetLines = [];
  const root = {};
  const renderer = vue.createRenderer({
    createElement(tag) {
      if (tag === 'img') return Object.assign(new Image(), { offsetWidth: 320, offsetHeight: 240 });
      if (tag === 'video' || tag === 'audio') return new Media();
      const element = vue.markRaw({ focus() { document.activeElement = this; } });
      if (tag === 'div') Object.assign(element, { clientWidth: 320, clientHeight: 240 });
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
    createText: () => ({}), createComment: () => ({}), setElementText() {}, setText() {},
    insert(node, parent) { node.parent = parent; }, remove() {},
    parentNode: node => node.parent, nextSibling: () => null,
  });
  t.after(() => renderer.render(null, root));
  function enter(key) {
    const node = vue.h(component, name === 'FilePreview' ? { key, theme: 'light' } : { key });
    renderer.render(node, root);
    return node.component.setupState;
  }
  return { ...env, enter, scrolls, htmlFrames };
}

test('切聊天后同路径文件只定位 B 的目标行，A 的读取和关闭晚到不改变 B', async t => {
  const { enter, fileButton, document, requests, nextFrame, scrolls } = chatFixture(t, 'FilePreview');
  const file = { name: 'main.ts', kind: 'text', line: 2 };
  for (const failed of [false, true]) {
    const a = enter('a');
    const urlA = '/api/threads/a/attachment?path=main.ts&preview=file';
    await a.open(urlA, file, fileButton(urlA));
    const old = requests.at(-1);
    const dialog = a.dialog;
    const b = enter('b');
    const dialogB = b.dialog;
    assert.equal(old.signal.aborted, true);
    const urlB = '/api/threads/b/attachment?path=main.ts&preview=file';
    const opener = fileButton(urlB);
    await b.open(urlB, file, opener);
    const current = requests.at(-1);
    assert.equal(current.url, urlB);
    current.resolve('B\n目标行');
    await setImmediate();
    assert.equal(scrolls.length, 1);
    const body = scrolls.pop();
    assert.equal(body.parent, b.dialog);
    body.scrollTop = 120;
    b.closeButton.focus();
    if (failed) old.reject(new Error('A 的旧错误'));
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
    b.close();
    dialogB.onClose({ currentTarget: dialogB });
    assert.equal(nextFrame(), 1);
    assert.equal(document.activeElement, opener);
  }
  assert.equal(requests.length, 4);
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
  a.dialog.onCancel({ preventDefault() {}, currentTarget: a.dialog });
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
  assert.deepEqual(old.messages, []);
  assert.deepEqual(current.messages, [{ type: 'codex-html-preview', html: '<p>b</p>' }]);
  b.dialog.onCancel({ preventDefault() {}, currentTarget: b.dialog });
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, openerB);
});

test('同聊天正文、审阅和附件入口快速换源后，旧回调不抢 B 的焦点或位置', async t => {
  const { preview, document, requests, fileButton, nextFrame } = fixture(t, 'FilePreview', { theme: 'light' });
  const headingA = { scrollIntoView() { assert.fail('旧来源不应滚动'); } };
  const headingB = { scrolls: 0, scrollIntoView() { this.scrolls++; } };
  const openerA = fileButton('/a/main.ts', headingA);
  const openerB = fileButton('/b/main.ts', headingB);
  await preview.open('/a/main.ts', { name: 'main.ts', kind: 'text', line: 2 }, openerA);
  const old = requests[0];
  preview.close();
  await preview.open('/b/main.ts', { name: 'main.ts', kind: 'text', line: 1 }, openerB);
  assert.equal(old.signal.aborted, true);
  const current = requests[1];
  current.resolve('B 当前正文');
  old.resolve('A 迟到正文');
  await setImmediate();
  assert.deepEqual(preview.content.value, { kind: 'text', text: 'B 当前正文' });
  assert.equal(preview.error.value, '');
  assert.equal(nextFrame(), 0);
  document.activeElement = document.body;
  preview.close();
  assert.equal(nextFrame(), 1);
  assert.equal(document.activeElement, openerB);
  assert.equal(headingB.scrolls, 1);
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

test('大图换源后取消旧指针，迟到手势和尺寸回调不改变新图', async t => {
  const { enter, Image, nextFrame, observers } = chatFixture(t, 'ImagePreview');
  const a = enter('a');
  const oldTarget = new Image('/a/shared.png');
  await a.openImage({ target: oldTarget, preventDefault() {} });
  const old = a.image;
  old.onLoad({ currentTarget: old, type: 'load' });
  a.pointerDown({ pointerId: 1, pointerType: 'touch', button: 0, clientX: 0, clientY: 0 });
  a.pointerDown({ pointerId: 2, pointerType: 'touch', button: 0, clientX: 100, clientY: 0 });
  a.pointerMove({ pointerId: 2, clientX: 180, clientY: 0 });
  assert.equal(a.pointers.size, 2);
  const b = enter('b');
  assert.equal(a.pointers.size, 0);
  assert.equal(observers[0].disconnects, 1);
  const current = b.image;
  current.onLoad({ currentTarget: current, type: 'load' });
  const before = { ...b.transform };
  a.pointerMove({ pointerId: 2, clientX: 400, clientY: 0 });
  a.pointerEnd({ pointerId: 1 });
  old.onError({ currentTarget: old, type: 'error' });
  assert.deepEqual(b.transform, before);
  assert.equal(current.releases, 0);
  assert.equal(nextFrame(), 0);
  b.close();
  enter('c');
  assert.equal(current.releases, 1);
});

test('原图关闭后立即重开相同地址，旧图片加载或失败都不改变新图状态', async t => {
  const { preview, Image } = fixture(t, 'ImagePreview');
  const target = new Image('blob:shared');
  const open = () => preview.openImage({ target, preventDefault() {} });
  await open();
  const old = new Image(target.src);
  preview.image.value = old;
  preview.updateImageStatus({ currentTarget: old, type: 'load' });
  preview.zoom(2);
  preview.close();
  assert.equal(old.src, undefined);
  assert.equal(target.src, 'blob:shared');
  await open();
  const current = new Image(target.src);
  preview.image.value = current;
  assert.equal(preview.transform.value.scale, 1);
  preview.updateImageStatus({ currentTarget: old, type: 'load' });
  assert.equal(preview.status.value, 'loading');
  preview.updateImageStatus({ currentTarget: current, type: 'load' });
  preview.updateImageStatus({ currentTarget: old, type: 'error' });
  assert.equal(preview.status.value, 'ready');
  preview.updateImageStatus({ currentTarget: current, type: 'error' });
  preview.updateImageStatus({ currentTarget: old, type: 'load' });
  assert.equal(preview.status.value, 'error');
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

test('播放控件失败后恢复键盘焦点，旧媒体错误不覆盖重试或下一次文件预览', async t => {
  const { preview, document, closeButton, openFile, requests, Media } = fixture(t, 'FilePreview', { theme: 'light' });
  await openFile('audio', 'audio');
  const old = new Media('/fixture/audio');
  preview.media.value = old;
  document.activeElement = old;
  preview.mediaFailed({ currentTarget: old }, '音频失败');
  assert.deepEqual(old.loads, [undefined]);
  assert.equal(document.activeElement, closeButton);
  assert.equal(preview.error.value, '音频失败');
  document.activeElement = {};
  await preview.load();
  assert.equal(document.activeElement, closeButton);
  const retry = new Media('/fixture/audio');
  preview.media.value = retry;
  preview.mediaFailed({ currentTarget: old }, '迟到错误');
  assert.equal(preview.error.value, '');
  assert.equal(retry.src, '/fixture/audio');
  preview.close();
  assert.deepEqual(retry.loads, [undefined]);
  await openFile('video', 'video');
  assert.equal(requests.length, 0);
  const current = new Media('/fixture/video');
  preview.media.value = current;
  document.activeElement = current;
  preview.mediaFailed({ currentTarget: old }, '迟到错误');
  assert.equal(preview.error.value, '');
  assert.equal(document.activeElement, current);
  assert.equal(current.src, '/fixture/video');
  preview.mediaFailed({ currentTarget: current }, '视频失败');
  assert.deepEqual(current.loads, [undefined]);
  assert.equal(document.activeElement, closeButton);
  assert.equal(preview.error.value, '视频失败');
});
