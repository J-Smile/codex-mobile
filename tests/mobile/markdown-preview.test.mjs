import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as vue from 'vue';
import { cacheMarkdownInlines } from '../../apps/mobile/src/features/conversation/preview/markdownCache.ts';
import { previewFile } from '../../apps/mobile/src/features/conversation/preview/filePreview.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/preview/markdownPreview.ts', import.meta.url), 'utf8');

test('PDF 和 Office 的本机或网络链接不可操作，其他本机文件保留预览', () => {
  for (const path of ['/D:/项目/说明.PDF', 'relative%20note.%64ocx', 'https://example.test/表.XLSX?v=1', 'slides.pptx#page=1', 'sandbox:/mnt/data/report.pdf']) {
    assert.equal(previewFile(path)?.kind, 'disabled', path);
  }
  assert.deepEqual(previewFile('/D:/项目/页面%20A.html'), { name: '页面 A.html', kind: 'html', line: undefined, column: undefined });
  assert.deepEqual(previewFile('./app.ts#L2C4'), { name: 'app.ts', kind: 'text', line: 2, column: 4 });
  assert.deepEqual(previewFile('C:/project/app.ts:12:3'), { name: 'app.ts', kind: 'text', line: 12, column: 3 });
  assert.equal(previewFile('https://example.test/page.html'), undefined);
});
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function fixture(failedImport, previewCss) {
  const inlineConfigs = [];
  const configReady = Promise.withResolvers();
  const calls = [];
  const renderer = { name: 'MdPreview' };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return vue;
    if (name === './markdownCache') return { cacheMarkdownInlines };
    calls.push(name);
    if (name === failedImport) throw new Error('资源请求失败');
    if (name === 'md-editor-v3/lib/preview.css' && previewCss) return previewCss.promise;
    if (name === 'md-editor-v3') {
      return { MdPreview: renderer, config(options) {
        inlineConfigs.push(options.markdownItConfig);
        configReady.resolve();
      } };
    }
    return {};
  }, module, module.exports);
  return {
    ...module.exports,
    calls,
    renderer,
    inlineConfigs,
    configReady: configReady.promise,
    recover: () => { failedImport = undefined; },
  };
}

test('预加载与消息渲染共用一次 Markdown 和样式加载，只注册一次行内缓存', async () => {
  const f = fixture();
  assert.deepEqual(f.calls, []);
  const first = f.preloadMarkdownPreview();
  assert.equal(f.preloadMarkdownPreview(), first);
  assert.equal(await first, f.renderer);
  assert.deepEqual(f.inlineConfigs, [cacheMarkdownInlines]);
  assert.equal(f.markdownPreview.value, f.renderer);
  assert.deepEqual(f.calls.sort(), ['md-editor-v3', 'md-editor-v3/lib/preview.css']);
  await f.preloadMarkdownPreview();
  assert.deepEqual(f.inlineConfigs, [cacheMarkdownInlines]);
  assert.equal(f.calls.length, 2);
});

test('Markdown 模块先返回时，样式未完成前不发布组件', async () => {
  const css = Promise.withResolvers();
  const f = fixture(undefined, css);
  const loading = f.preloadMarkdownPreview();
  await f.configReady;
  assert.deepEqual(f.calls.sort(), ['md-editor-v3', 'md-editor-v3/lib/preview.css']);
  assert.deepEqual(f.inlineConfigs, [cacheMarkdownInlines]);
  assert.equal(f.markdownPreview.value, undefined);
  assert.equal(f.markdownPreviewFailed.value, false);
  css.resolve();
  assert.equal(await loading, f.renderer);
  assert.equal(f.markdownPreview.value, f.renderer);
});

for (const [resource, failedImport] of [['模块', 'md-editor-v3'], ['样式', 'md-editor-v3/lib/preview.css']]) {
  test('Markdown ' + resource + '加载失败保留共享错误，不在同一页面重复导入', async () => {
    const f = fixture(failedImport);
    const loading = f.preloadMarkdownPreview();
    await assert.rejects(loading, /资源请求失败/);
    assert.equal(f.markdownPreviewFailed.value, true);
    assert.equal(f.markdownPreview.value, undefined);
    assert.equal(f.calls.length, 2);
    f.recover();
    assert.equal(f.preloadMarkdownPreview(), loading);
    assert.equal(f.markdownPreviewFailed.value, true);
    assert.equal(f.calls.length, 2);
  });
}
