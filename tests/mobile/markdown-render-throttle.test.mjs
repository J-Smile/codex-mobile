import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { useTextReveal } from '../../apps/mobile/src/features/conversation/useTextReveal.ts';
import { createMarkdownRenderScheduler, flushPendingMarkdown, markdownStreamRenderDelay } from '../../apps/mobile/src/features/conversation/preview/markdownRenderThrottle.ts';

const previewSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/preview/MarkdownPreview.vue', import.meta.url), 'utf8');

function mockVisibility(t) {
  const page = Object.assign(new EventTarget(), { hidden: false });
  const original = globalThis.document;
  globalThis.document = page;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  return page;
}

test('长正文流式追加按时间窗合并，完成时立即刷新最新全文', t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const values = [];
  const scheduler = createMarkdownRenderScheduler('历史正文', value => values.push(value));
  scheduler.update('历史正文', false);
  scheduler.update('历史正文一', true);
  scheduler.update('历史正文二', true);
  assert.deepEqual(values, []);
  t.mock.timers.tick(markdownStreamRenderDelay - 1);
  assert.deepEqual(values, []);
  t.mock.timers.tick(1);
  assert.deepEqual(values, ['历史正文二']);
  scheduler.update('完成后的完整正文', true);
  scheduler.update('完成后的完整正文', false);
  assert.deepEqual(values, ['历史正文二', '完成后的完整正文']);
  scheduler.dispose();
});

test('连续追加只按窗口处理最新正文，避免每片都重做全文', t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const base = '# 大正文\n\n' + '完整正文。'.repeat(70_000) + '\n\n全文边界🙂';
  const suffix = '追加仍在🙂';
  const values = [];
  const scheduler = createMarkdownRenderScheduler(base, value => values.push(value));
  let latest = base;
  for (let index = 0; index < 30; index++) {
    latest += '\n\n' + suffix;
    scheduler.update(latest, true);
    t.mock.timers.tick(40);
  }
  scheduler.update(latest, false);
  const work = values.reduce((total, value) => total + value.length, 0);
  const naive = Array.from({ length: 30 }, (_, index) => base.length + (index + 1) * (suffix.length + 2))
    .reduce((total, length) => total + length, 0);
  assert.equal(values.at(-1), latest);
  assert.ok(values.length < 30);
  assert.ok(work < naive * 0.6, `窗口合并仍处理过多正文：${work}/${naive}`);
  scheduler.dispose();
});

test('查找立即显示窗口内的最新正文，继续追加仍限频，结束后旧回调不重排', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const values = [];
  const scheduler = createMarkdownRenderScheduler('摘要', value => values.push(value));
  t.after(scheduler.dispose);
  scheduler.update('完整正文', true);
  scheduler.update('完整正文含查找词', true);
  t.mock.timers.tick(40);
  flushPendingMarkdown();
  flushPendingMarkdown();
  assert.deepEqual(values, ['完整正文含查找词']);
  scheduler.update('完整正文含查找词和追加', true);
  t.mock.timers.tick(markdownStreamRenderDelay - 1);
  assert.equal(values.length, 1, '查找前的定时器不能提前刷新下一批追加');
  scheduler.update('更正后的最终正文', false);
  flushPendingMarkdown();
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.deepEqual(values, ['完整正文含查找词', '更正后的最终正文']);
});

test('后台只保留各条最新正文，恢复可见时合并刷新并跳过已卸载或撤回的更新', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = mockVisibility(t);
  const values = [];
  const first = createMarkdownRenderScheduler('甲', value => values.push(value));
  const second = createMarkdownRenderScheduler('乙', value => values.push(value));
  const removed = createMarkdownRenderScheduler('丙', value => values.push(value));
  t.after(() => {
    first.dispose();
    second.dispose();
    removed.dispose();
  });
  const listeners = () => getEventListeners(page, 'visibilitychange').length;
  assert.equal(listeners(), 0);
  first.update('甲一', true);
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(markdownStreamRenderDelay);
  first.update('甲二', true);
  second.update('乙一', true);
  removed.update('丙一', true);
  assert.equal(listeners(), 1);
  removed.dispose();
  flushPendingMarkdown();
  t.mock.timers.tick(markdownStreamRenderDelay * 2);
  assert.deepEqual(values, []);
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(values, ['甲二', '乙一']);
  assert.equal(listeners(), 0);
  first.update('甲三', true);
  first.update('甲二', true);
  assert.equal(listeners(), 0, '恢复已显示的正文时取消本轮等待');
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.deepEqual(values, ['甲二', '乙一']);
  page.hidden = true;
  second.update('乙二', true);
  second.update('乙完成', false);
  assert.equal(listeners(), 0, '轮次结束无需等待页面重新可见');
  assert.equal(values.at(-1), '乙完成');
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(values, ['甲二', '乙一', '乙完成']);
});

test('卸载时清理待执行的正文刷新', t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const values = [];
  const scheduler = createMarkdownRenderScheduler('初始', value => values.push(value));
  scheduler.update('待刷新', true);
  scheduler.dispose();
  flushPendingMarkdown();
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.deepEqual(values, []);
});

const script = compileScript(parse(previewSource).descriptor, { id: 'markdown-preview' }).content;
const compiled = ts.transpileModule(script, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const imports = {
  vue, '../useTextReveal': { useTextReveal },
  './markdownPreview': { markdownPreview: vue.shallowRef({}) },
  './markdownRenderThrottle': { createMarkdownRenderScheduler },
};
const previewModule = { exports: {} };
new Function('require', 'module', 'exports', compiled)(name => imports[name] || {}, previewModule, previewModule.exports);
const streamingReply = { assistant: true, deferred: true, streaming: true, live: true };

function preview(t, modelValue, attributes) {
  const props = vue.shallowReactive({ modelValue, ...attributes });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const { renderedValue } = scope.run(() => previewModule.exports.default.setup(props, { expose() {}, emit() {} }));
  return { props, renderedValue, scope };
}

test('用户全文立即排版，长回复退出实时展示时立即交付最新输入，返回后重新计时', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = mockVisibility(t);
  const reply = preview(t, '初稿', streamingReply);
  const user = preview(t, '用户预览');
  reply.props.modelValue = '离开前的追加';
  t.mock.timers.tick(40);
  user.props.modelValue = '用户全文'.repeat(2000);
  assert.equal(user.renderedValue.value, user.props.modelValue);
  assert.equal(reply.renderedValue.value, '初稿');
  reply.props.live = false;
  assert.equal(reply.renderedValue.value, '离开前的追加');
  assert.equal(getEventListeners(page, 'visibilitychange').length, 0);
  reply.props.live = true;
  reply.props.modelValue = '返回后的追加';
  t.mock.timers.tick(markdownStreamRenderDelay - 1);
  assert.equal(reply.renderedValue.value, '离开前的追加');
  t.mock.timers.tick(1);
  assert.equal(reply.renderedValue.value, '返回后的追加');
  assert.equal(getEventListeners(page, 'visibilitychange').length, 0);
});

test('切聊天销毁旧正文作用域，恢复可见、查找和轮次完成只更新新聊天', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = mockVisibility(t);
  const old = preview(t, '旧聊天', streamingReply);
  old.props.modelValue = '旧聊天待排版';
  t.mock.timers.tick(40);
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(getEventListeners(page, 'visibilitychange').length, 1);
  old.scope.stop();
  assert.equal(getEventListeners(page, 'visibilitychange').length, 0);

  const current = preview(t, '新聊天', streamingReply);
  current.props.modelValue = '新聊天后台追加';
  flushPendingMarkdown();
  assert.equal(current.renderedValue.value, '新聊天');
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(current.renderedValue.value, '新聊天后台追加');
  current.props.modelValue = '新聊天命中查找词';
  t.mock.timers.tick(markdownStreamRenderDelay - 1);
  assert.equal(current.renderedValue.value, '新聊天后台追加');
  flushPendingMarkdown();
  assert.equal(current.renderedValue.value, '新聊天命中查找词');
  current.props.modelValue = '新聊天最终正文';
  assert.equal(current.renderedValue.value, '新聊天命中查找词');
  current.props.streaming = false;
  assert.equal(current.renderedValue.value, '新聊天最终正文');
  assert.equal(getEventListeners(page, 'visibilitychange').length, 0);
  t.mock.timers.tick(markdownStreamRenderDelay);
  assert.equal(old.renderedValue.value, '旧聊天');
  assert.equal(current.renderedValue.value, '新聊天最终正文');
});

test('节流只接入长助手正文的排版输入，数据源和完成事件仍走原路径', () => {
  const item = readFileSync(new URL('../../apps/mobile/src/features/conversation/ItemView.vue', import.meta.url), 'utf8');
  assert.match(previewSource, /createMarkdownRenderScheduler/);
  assert.match(previewSource, /!!props\.assistant && !!props\.deferred && !!streaming && props\.live !== false/);
  assert.match(previewSource, /:model-value="renderedValue"/);
  assert.match(item, /:deferred="deferred"/);
  assert.match(item, /@click="copy\(displayText\)"/);
});
