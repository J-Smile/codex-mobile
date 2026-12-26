import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { diffRows } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/FileDiff.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: 'file-diff-test' });
const template = compileTemplate({
  id: 'file-diff-test', filename: 'FileDiff.vue', source: descriptor.template.content,
  compilerOptions: { bindingMetadata: script.bindings },
});
const compiled = ts.transpileModule(script.content + '\n' + template.code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture(t, input, panel) {
  const frames = new Set(), scrolls = [], focus = [];
  const counts = { parses: 0, visited: 0 };
  const runtime = { ...vue, renderList(rows, ...args) {
    counts.visited += rows.length;
    return vue.renderList(rows, ...args);
  } };
  class Button {
    constructor(parentElement) { this.parentElement = parentElement; }
    focus() { focus.push(this.parentElement.index); }
  }
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'HTMLButtonElement', 'requestAnimationFrame', 'cancelAnimationFrame', compiled)(
    name => name === 'vue' ? runtime : { diffRows(text) { counts.parses++; return diffRows(text); } },
    module, module.exports, Button,
    callback => { frames.add(callback); return callback; }, callback => frames.delete(callback),
  );
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const props = vue.shallowReactive(input);
  const app = scope.run(() => module.exports.default.setup(props, { expose() {} }));
  const children = vue.computed(() => app.rows.value.map(({ number }, index) => {
    const row = {
      index, scrollIntoView() { scrolls.push(index); },
      get nextElementSibling() { return children.value[index + 1]; },
      get previousElementSibling() { return children.value[index - 1]; },
      querySelector(selector) { return selector === 'button' ? button : null; },
    };
    const button = number == null ? null : new Button(row);
    return row;
  }));
  app.code.value = vue.markRaw({
    get children() { return children.value; },
    parentElement: { parentElement: panel, hasAttribute: () => false, focus() { focus.push('diff'); } },
  });
  const cache = [];
  const render = () => module.exports.render({}, cache, props, vue.proxyRefs(app));
  return { app, props, scope, frames, scrolls, focus, render, counts, get children() { return children.value; } };
}

function disclosure(tagName, parentElement) {
  return Object.assign(new EventTarget(), {
    tagName, parentElement, open: false,
    matches(selector) { return selector === ':popover-open' && this.open; },
    hasAttribute(name) { return tagName === 'DETAILS' ? name === 'open' && this.open : name === 'popover'; },
    toggle(open) { this.open = open; this.dispatchEvent(new Event('toggle')); },
  });
}

function countClass(node, className) {
  if (!node || typeof node !== 'object') return 0;
  const own = typeof node.props?.class === 'string' && node.props.class.split(/\s+/).includes(className) ? 1 : 0;
  return own + (Array.isArray(node.children) ? node.children.reduce((total, child) => total + countClass(child, className), 0) : 0);
}

test('折叠摘要和关闭浮层跳过隐藏换版，重展只解析最新差异，回调换引用不遍历原行', async t => {
  const popover = disclosure('DIV');
  const details = disclosure('DETAILS', popover);
  const text = Array.from({ length: 2000 }, (_, i) => '+内容' + (i + 1)).join('\n');
  const f = fixture(t, { text, addQuote: () => false }, details);
  f.render();
  details.toggle(true);
  f.props.text = text + '\n+中间版';
  f.render();
  assert.deepEqual(f.counts, { parses: 0, visited: 0 });
  f.props.text = text + '\n+最终版';
  popover.toggle(true);
  f.render();
  assert.equal(f.app.rows.value.at(-1).text, '+最终版');
  assert.deepEqual(f.counts, { parses: 1, visited: 2001 });
  f.props.addQuote = () => true;
  f.render();
  details.toggle(false);
  f.props.text = '+未显示';
  f.render();
  f.props.text = text + '\n+最终版';
  details.toggle(true);
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 2001 });
  f.props.sourceLine = { number: 2001, text: '+最终版' };
  f.render();
  await vue.nextTick();
  assert.deepEqual(f.counts, { parses: 1, visited: 4002 });
  assert.equal(f.frames.size, 1);
  popover.toggle(false);
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  popover.toggle(true);
  await vue.nextTick();
  for (const callback of f.frames) callback();
  assert.deepEqual(f.scrolls, [2000]);
  f.scope.stop();
  for (const panel of [details, popover]) assert.equal(getEventListeners(panel, 'toggle').length, 0);
});

test('仍挂载的差异收起后保留意见，隐藏换版不可加入，重展按最新唯一原行提交', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const calls = [];
  const original = '@@ -7 +7 @@\n-old\n+new';
  const f = fixture(t, { text: original, addQuote(...args) { calls.push(args); return true; } }, panel);
  f.app.select(1);
  f.app.comment.value = '保留这条意见';
  await vue.nextTick();
  panel.toggle(false);
  f.props.text = original + '\n' + original;
  f.app.add();
  assert.equal(f.counts.parses, 1);
  panel.toggle(true);
  assert.equal(f.app.selectedIndex.value, -1);
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '保留这条意见');
  panel.toggle(false);
  f.props.text = '@@ -6,2 +6,2 @@\n base\n-old\n+new';
  panel.toggle(true);
  assert.equal(f.app.selectedIndex.value, 2);
  f.app.add();
  assert.deepEqual(calls, [[7, '-old', true, '保留这条意见']]);
  assert.equal(f.app.comment.value, '');
});

test('隐藏期间撤回或恢复批注能力不遍历行，重展后模板同步按钮并保留意见', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const calls = [];
  const f = fixture(t, {
    text: '@@ -7 +7 @@\n-old\n+new', addQuote(...args) { calls.push(args); return true; },
  }, panel);
  assert.equal(countClass(f.render(), 'line-quote'), 2);
  f.app.select(1);
  f.app.comment.value = '暂不丢失';
  panel.toggle(false);
  f.props.addQuote = undefined;
  f.props.text = '@@ -7 +7 @@\n-隐藏版\n+new';
  assert.equal(countClass(f.render(), 'line-quote'), 0);
  assert.deepEqual(f.counts, { parses: 1, visited: 3 });
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '暂不丢失');
  f.props.addQuote = (...args) => { calls.push(args); return true; };
  panel.toggle(true);
  assert.equal(countClass(f.render(), 'line-quote'), 2);
  assert.deepEqual(f.counts, { parses: 2, visited: 6 });
  f.app.add();
  assert.deepEqual(calls, [[7, '-隐藏版', true, '暂不丢失']]);
  assert.equal(f.app.line.value, undefined);
});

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

test('换版后跟随同号删增中的原行，回看仍独立定位新增行', async t => {
  const calls = [];
  const { app, props } = fixture(t, {
    text: '@@ -23,2 +23,2 @@\n-a\n-x\n+b\n+x', sourceLine: { number: 24, text: '+x' },
    addQuote(...args) { calls.push(args); return true; },
  });
  app.select(2);
  app.comment.value = '只改删除行';
  props.text = '@@ -24 +24 @@\n-x\n+x';
  await vue.nextTick();
  assert.equal(app.sourceIndex.value, 2);
  assert.equal(app.selectedIndex.value, 1);
  app.add();
  assert.deepEqual(calls, [[24, '-x', true, '只改删除行']]);
});

test('原行消失或重复时保留输入并拦住按钮和 Enter，唯一恢复后可重试', async t => {
  const calls = [];
  const original = '@@ -7 +7 @@\n-old\n+new';
  const { app, props } = fixture(t, {
    text: original, addQuote(...args) { calls.push(args); return calls.length > 1; },
  });
  app.field.value = { focus() {} };
  app.select(1);
  app.comment.value = '  保留意见  ';
  const enter = { key: 'Enter', target: app.field.value, preventDefault() {}, stopPropagation() {} };
  for (const text of [
    'update', '@@ -7 +7 @@\n-other\n+new', '@@ -7 +7 @@\n-old \n+new',
    '@@ -8 +8 @@\n-old\n+new', original + '\n' + original,
  ]) {
    props.text = text;
    await vue.nextTick();
    assert.equal(app.selectedIndex.value, -1);
    app.add();
    app.keys(enter);
    assert.deepEqual(calls, []);
    assert.equal(app.line.value.number, 7);
    assert.equal(app.line.value.text, '-old');
    assert.equal(app.comment.value, '  保留意见  ');
  }
  props.text = '@@ -6,2 +6,2 @@\n base\n-old\n+new';
  await vue.nextTick();
  assert.equal(app.selectedIndex.value, 2);
  app.keys(enter);
  assert.deepEqual(calls, [[7, '-old', true, '保留意见']]);
  assert.equal(app.comment.value, '  保留意见  ');
  app.add();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(app.line.value, undefined);
  assert.equal(app.comment.value, '');
});

test('多段同文按行号定位，Escape 回到换位后的按钮或无法定位时的差异容器', async t => {
  const { app, props, focus } = fixture(t, {
    text: '@@ -11 +11 @@\n-old\n+a\n@@ -40 +40 @@\n-old\n+b',
    addQuote: () => assert.fail('取消不应提交'),
  });
  const escape = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
  app.select(4);
  props.text = '@@ -40 +40 @@\n-old\n+b\n@@ -55 +55 @@\n-old\n+c';
  await vue.nextTick();
  app.keys(escape);
  assert.deepEqual(focus, [1]);
  app.select(1);
  app.comment.value = '暂不加入';
  props.text = '@@ -55 +55 @@\n-old\n+c';
  await vue.nextTick();
  app.keys(escape);
  assert.deepEqual(focus, [1, 'diff']);
  assert.equal(app.line.value, undefined);
  assert.equal(app.comment.value, '');
});

test('原行丢失后主动改选行号沿用输入，旧行恢复时不会抢回批注', async t => {
  const calls = [];
  const { app, props } = fixture(t, {
    text: '+旧行', addQuote(...args) { calls.push(args); return true; },
  });
  app.select(0);
  app.comment.value = '确认新行';
  props.text = '+替代行\n+新行';
  await vue.nextTick();
  assert.equal(app.selectedIndex.value, -1);
  app.select(1);
  props.text = '+旧行\n+新行';
  await vue.nextTick();
  app.add();
  assert.deepEqual(calls, [[2, '+新行', false, '确认新行']]);
});
