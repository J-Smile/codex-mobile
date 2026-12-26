import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as imageZoom from '../../apps/mobile/src/features/conversation/preview/imageZoom.ts';

// 由 CI 执行组件脚本，模拟原生对话框的焦点和已移除节点的迟到通知。
function fixture(t, name, props = {}) {
  const source = readFileSync(new URL(`../../apps/mobile/src/features/conversation/preview/${name}.vue`, import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: name }).content;
  const compiled = ts.transpileModule(script, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const document = { body: {}, activeElement: null };
  let beforeUnmount;
  function unmount() {
    beforeUnmount?.();
    beforeUnmount = undefined;
  }
  t.after(unmount);
  const frames = new Map();
  let frameId = 0;
  function nextFrame() {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback();
  }
  class Image {
    constructor(src, id) {
      this.src = src;
      this.isConnected = true;
      this.dataset = { imageId: id };
      vue.markRaw(this);
    }
    getAttribute(key) { return key === 'role' ? 'button' : null; }
    focus() { document.activeElement = this; }
    removeAttribute(key) { delete this[key]; }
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
  const imports = {
    vue: { ...vue, useId: () => 'preview-title', onBeforeUnmount: callback => { beforeUnmount = callback; } },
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
    'cancelAnimationFrame', 'requestAnimationFrame', compiled)(
    key => imports[key] || {}, module, module.exports, document, Image, Media, { escape: value => value },
    id => frames.delete(id), callback => {
      frames.set(++frameId, callback);
      return frameId;
    },
  );
  const preview = module.exports.default.setup(props, { expose() {} });
  const closeButton = vue.markRaw({ focus() { document.activeElement = this; } });
  if (name === 'FilePreview') preview.closeButton.value = closeButton;
  preview.dialog.value = vue.markRaw({ showModal: () => closeButton.focus(), close() {}, contains: el => el === closeButton });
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
  function openFile(name, kind, line) {
    const url = '/fixture/' + name;
    return preview.open(url, { name, kind, line }, fileButton(url));
  }
  return { preview, document, Image, Media, closeButton, fileButton, openFile, requests, nextFrame, unmount };
}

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
