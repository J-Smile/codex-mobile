import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as composerContext from '../../apps/mobile/src/features/composer/composerContext.ts';
import * as itemPresentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/composer/MessageQueue.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'message-queue-editor' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

async function startCopy(t) {
  const clipboard = Promise.withResolvers();
  const copyText = t.mock.fn(() => clipboard.promise);
  const select = t.mock.fn();
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return vue;
    if (name === './useComposerMenu') return { useComposerMenu: () => ({ closeMenu() {} }) };
    if (name === './composerContext') return composerContext;
    if (name === '../conversation/itemPresentation') return itemPresentation;
    if (name === '../conversation/clipboard') return { copyText };
    return {};
  }, module, module.exports);
  const props = vue.reactive({
    capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿', status: 'queued' }] },
  });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit() {} }));
  app.edit(props.queue.messages[0]);
  props.queue = { revision: 'r2', messages: [] };
  app.editor.value = { select };
  await vue.nextTick();
  const copying = app.copyEdits();
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments), [['原稿']]);
  assert.equal(app.copyStatus.value, '', '等待复制结果时不提前提示');
  assert.equal(select.mock.callCount(), 0);
  return { app, clipboard, copying, select };
}

test('队列原稿复制成功时提示已复制，不选中正文', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '已复制修改');
  assert.equal(select.mock.callCount(), 0);
});

test('队列原稿复制失败时选中正文，提示手动复制', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  clipboard.reject(new Error('复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  assert.equal(select.mock.callCount(), 1);
});

test('复制期间改稿，旧稿复制成功或失败都不提示、不选中新稿', async t => {
  for (const failed of [false, true]) {
    const { app, clipboard, copying, select } = await startCopy(t);
    app.editing.value.prompt = '新稿';
    await vue.nextTick();
    if (failed) clipboard.reject(new Error('旧稿复制失败'));
    else clipboard.resolve();
    await copying;
    assert.equal(app.editing.value.prompt, '新稿');
    assert.equal(app.copyStatus.value, '');
    assert.equal(select.mock.callCount(), 0);
  }
});
