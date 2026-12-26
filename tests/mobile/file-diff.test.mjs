import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { diffRows } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/FileDiff.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'file-diff-test' }).content;
const compiled = ts.transpileModule(script, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture(t, input) {
  const frames = new Set(), scrolls = [], focus = [];
  class Button {
    constructor(parentElement) { this.parentElement = parentElement; }
    focus() { focus.push(this.parentElement.index); }
  }
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'HTMLButtonElement', 'requestAnimationFrame', 'cancelAnimationFrame', compiled)(
    name => name === 'vue' ? vue : { diffRows }, module, module.exports, Button,
    callback => { frames.add(callback); return callback; }, callback => frames.delete(callback),
  );
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const props = vue.shallowReactive(input);
  const app = scope.run(() => module.exports.default.setup(props, { expose() {} }));
  const children = app.rows.value.map(({ number }, index) => {
    const row = {
      index, scrollIntoView() { scrolls.push(index); },
      get nextElementSibling() { return children[index + 1]; },
      get previousElementSibling() { return children[index - 1]; },
      querySelector(selector) { return selector === 'button' ? button : null; },
    };
    const button = number == null ? null : new Button(row);
    return row;
  });
  app.code.value = vue.markRaw({ children });
  return { app, props, scope, frames, scrolls, focus, children };
}

test('大段差异等面板打开后定位，切换摘录或关闭时撤销尚未执行的滚动', async t => {
  const text = Array.from({ length: 2000 }, (_, i) => '+内容' + (i + 1)).join('\n');
  const f = fixture(t, { text, sourceLine: { number: 1800, text: '+内容1800' } });
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  assert.deepEqual(f.scrolls, []);
  f.props.sourceLine = { number: 2000, text: '+内容2000' };
  await vue.nextTick();
  for (const callback of f.frames) callback();
  f.frames.clear();
  assert.deepEqual(f.scrolls, [1999]);
  f.props.sourceLine = { number: 2000, text: '+内容不同' };
  await vue.nextTick();
  assert.equal(f.app.sourceIndex.value, -1);
  assert.equal(f.frames.size, 0);
  f.props.sourceLine = { number: 1, text: '+内容1' };
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  f.scope.stop();
  assert.equal(f.frames.size, 0);
});

test('上下键跳过段头和无行号说明，取消批注回到同号的原行按钮', async t => {
  const text = '@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n@@ -8 +8 @@\n context';
  const { app, focus, children } = fixture(t, { text, addQuote: () => assert.fail('取消时不能加入草稿') });
  const move = (index, key) => app.move({ target: children[index].querySelector('button'), key, preventDefault() {} });
  move(2, 'ArrowDown');
  move(5, 'ArrowDown');
  move(5, 'ArrowUp');
  move(2, 'ArrowUp');
  move(1, 'ArrowUp');
  assert.deepEqual(focus, [5, 2, 1]);
  app.select(1);
  await vue.nextTick();
  app.keys({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(focus, [5, 2, 1, 1]);
  assert.equal(app.line.value, undefined);
});

test('组合输入不提交，加入草稿失败保留批注，重试仍传递原行号、完整原文和删除标记', async t => {
  const calls = [];
  const original = '-  ' + '长行'.repeat(200);
  const { app } = fixture(t, { text: '@@ -37 +16 @@\n' + original + '\n+替换',
    addQuote(...args) { calls.push(args); return calls.length > 1; } });
  app.field.value = { focus() {} };
  app.select(1);
  await vue.nextTick();
  app.comment.value = '  保留缩进  ';
  const enter = { key: 'Enter', target: app.field.value, preventDefault() {}, stopPropagation() {} };
  app.keys({ ...enter, isComposing: true });
  assert.equal(calls.length, 0);
  app.keys(enter);
  assert.equal(app.comment.value, '  保留缩进  ');
  assert.equal(app.line.value.text, original);
  app.keys(enter);
  const quote = [37, original, true, '保留缩进'];
  assert.deepEqual(calls, [quote, quote]);
  assert.equal(app.comment.value, '');
  assert.equal(app.line.value, undefined);
});
