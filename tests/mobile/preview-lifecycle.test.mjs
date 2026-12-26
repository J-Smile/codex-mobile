import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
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
  class Image {
    constructor(src, id) {
      this.src = src;
      this.dataset = { imageId: id };
      vue.markRaw(this);
    }
    getAttribute(key) { return key === 'role' ? 'button' : null; }
    focus() { document.activeElement = this; }
    removeAttribute(key) { delete this[key]; }
  }
  const imports = {
    vue: { ...vue, useId: () => 'preview-title', onBeforeUnmount: callback => t.after(callback) },
    './imageZoom': imageZoom,
    '../../../relayMedia': { mediaUrl: url => url },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'document', 'HTMLImageElement', 'HTMLMediaElement', 'CSS',
    'cancelAnimationFrame', 'requestAnimationFrame', compiled)(
    key => imports[key] || {}, module, module.exports, document, Image, class {}, { escape: value => value },
    () => {}, callback => callback(),
  );
  const preview = module.exports.default.setup(props, { expose() {} });
  const closeButton = vue.markRaw({ focus() { document.activeElement = this; } });
  preview.dialog.value = vue.markRaw({ showModal: () => closeButton.focus(), close() {}, contains: el => el === closeButton });
  return { preview, document, Image, closeButton };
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

test('审阅中较早的差异晚到，关闭预览只滚动已回焦的原文件行', async t => {
  const { preview, document } = fixture(t, 'FilePreview', { theme: 'light' });
  const other = {};
  const scrolls = [];
  const heading = { scrollIntoView(options) { scrolls.push(options); } };
  const opener = {
    focus() { document.activeElement = this; },
    closest(selector) { return selector === 'dialog[open] .file-diff-heading' ? heading : null; },
  };
  for (const focus of [opener, document.body, other]) {
    await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
    preview.dialog.value.close = () => { document.activeElement = focus; };
    scrolls.length = 0;
    preview.close();
    assert.equal(document.activeElement, focus === other ? other : opener);
    assert.deepEqual(scrolls, focus === other ? [] : [{ block: 'nearest', inline: 'nearest' }]);
  }
});

test('普通对话入口关闭文件预览不寻找审阅标题，用户移焦后保持新焦点', async t => {
  const { preview, document } = fixture(t, 'FilePreview', { theme: 'light' });
  const other = {};
  const opener = {
    focus() { document.activeElement = this; },
    closest(selector) {
      assert.equal(selector, 'dialog[open] .file-diff-heading');
      return null;
    },
  };
  await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
  document.activeElement = opener;
  preview.close();
  assert.equal(document.activeElement, opener);

  await preview.open('/fixture/chart.png', { name: 'chart.png', kind: 'image' }, opener);
  document.activeElement = other;
  preview.close();
  assert.equal(document.activeElement, other);
});

test('播放控件失败后恢复键盘焦点，旧媒体错误不覆盖重试或下一次文件预览', async t => {
  const { preview, document, closeButton } = fixture(t, 'FilePreview', { theme: 'light' });
  preview.closeButton.value = closeButton;
  const opener = {
    focus() { document.activeElement = this; },
    closest() { return null; },
  };
  const open = kind => preview.open('/fixture/' + kind, { name: kind, kind }, opener);
  await open('audio');
  const old = vue.markRaw({ removeAttribute() {} });
  preview.media.value = old;
  document.activeElement = old;
  preview.mediaFailed({ currentTarget: old }, '音频失败');
  assert.equal(document.activeElement, closeButton);
  assert.equal(preview.error.value, '音频失败');
  document.activeElement = {};
  await preview.load();
  assert.equal(document.activeElement, closeButton);
  preview.media.value = vue.markRaw({ removeAttribute() {} });
  preview.mediaFailed({ currentTarget: old }, '迟到错误');
  assert.equal(preview.error.value, '');
  preview.close();
  await open('video');
  const current = vue.markRaw({ removeAttribute() {} });
  preview.media.value = current;
  document.activeElement = current;
  preview.mediaFailed({ currentTarget: old }, '迟到错误');
  assert.equal(preview.error.value, '');
  assert.equal(document.activeElement, current);
  preview.mediaFailed({ currentTarget: current }, '视频失败');
  assert.equal(document.activeElement, closeButton);
  assert.equal(preview.error.value, '视频失败');
});
