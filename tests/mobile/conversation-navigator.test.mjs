import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as markdown from '../../apps/mobile/src/features/conversation/preview/markdownRenderThrottle.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/ConversationNavigator.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const compiled = ts.transpileModule(compileScript(descriptor, { id: 'navigator' }).content,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, desktop = false) {
  const reads = [], events = [], details = vue.shallowReactive(new Map());
  const props = vue.shallowReactive({
    desktop, turns: [], more: false, loading: false, error: '', canReturn: false,
    resolve(item) {
      reads.push(item.id);
      return presentation.presentedItem(item, details.get(item.id), 'v1');
    },
  });
  const module = { exports: {} };
  const document = { addEventListener() {}, removeEventListener() {} };
  const imports = {
    vue: { ...vue, onBeforeUnmount: callback => t.after(callback) },
    './itemPresentation': presentation, './preview/markdownRenderThrottle': markdown,
  };
  new Function('require', 'module', 'exports', 'document', compiled)(
    name => imports[name] || {}, module, module.exports, document);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const nav = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  const icon = () => vue.h('svg');
  const view = { ...module.exports.default, template: descriptor.template.content, setup: () => ({ ...nav }),
    components: { Search: icon, X: icon, ArrowLeft: icon } };
  return { nav, props, details, reads, events, render: () => renderToString(vue.createSSRApp(view, props)) };
}

function message(id, type = 'agentMessage') {
  const item = { id, type, detailsAvailable: true, detailVersion: 'v1' };
  return type === 'userMessage' ? { ...item, deferredBody: true }
    : { ...item, text: '节选', deferredText: { version: 'v1', tail: '' } };
}

test('桌面提问刻度与查找共享正文，尾轮更新和迟到详情只重读对应轮次', async t => {
  const { props, nav, reads, details } = fixture(t, true);
  const history = { id: 'old', items: [message('q', 'userMessage'), message('a')] };
  const live = { id: 'live', items: [message('b')] };
  details.set('q', { content: [{ type: 'text', text: '提问' }] });
  props.turns = [history, live];
  await vue.nextTick();
  const rail = nav.prompts.value;
  assert.deepEqual(reads, ['q']);
  props.turns = [history, { ...live }];
  await vue.nextTick();
  assert.equal(nav.prompts.value, rail);
  assert.deepEqual(reads, ['q']);

  reads.length = 0;
  await nav.find();
  assert.deepEqual(nav.prompts.value.map(row => row.text), ['提问']);
  assert.deepEqual(reads, ['q', 'a', 'b']);
  reads.length = 0;
  nav.query.value = '答';
  await vue.nextTick();
  assert.deepEqual(reads, []);
  details.set('b', { text: '新答复' });
  await vue.nextTick();
  assert.deepEqual(reads, ['b']);
  assert.equal(nav.results.value[0].text, '新答复');
  reads.length = 0;
  props.turns = [history, { ...live, items: [{
    ...message('b'), detailVersion: 'v2', deferredText: { version: 'v2', tail: '' },
  }] }];
  await vue.nextTick();
  assert.deepEqual(reads, ['b']);
  assert.deepEqual(nav.results.value, []);
});

test('手机查找中新增命中不改变键盘目标，关闭后停止提取，重开读取当前版本', async t => {
  const { props, nav, details, reads, events } = fixture(t);
  props.turns = ['a', 'b', 'c'].map(id => ({ id: 'turn-' + id, items: [message(id)] }));
  details.set('a', { text: '回复 A' });
  details.set('b', { text: '回复 B' });
  await vue.nextTick();
  assert.deepEqual(reads, []);
  await nav.find();
  nav.query.value = '回复';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(nav.results.value[nav.cursor.value].rowId, 'a');
  details.set('c', { text: '回复 C' });
  await vue.nextTick();
  assert.equal(nav.cursor.value, 2);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'turn-a', 'a']]);
  await vue.nextTick();
  reads.length = 0;
  details.set('a', { text: '内容已替换' });
  await vue.nextTick();
  assert.deepEqual(reads, []);
  await nav.find();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['c', 'b']);
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  details.delete('b');
  await vue.nextTick();
  assert.equal(nav.cursor.value, 0);
  assert.equal(nav.results.value[0].rowId, 'c');
});

test('更改关键词和范围从首条开始，相同消息编号按轮次定位，Shift+Enter 从头回绕', async t => {
  const { nav, props, events } = fixture(t);
  const turn = id => ({ id, items: [
    { type: 'userMessage', id: 'q', content: [{ type: 'text', text: '问题 ' + id }] },
    { type: 'agentMessage', id: 'a', text: '回复 ' + id },
  ] });
  props.turns = [turn('first'), turn('second')];
  await nav.find();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  nav.query.value = '问题';
  await vue.nextTick();
  assert.equal(nav.cursor.value, 0);
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  props.turns = [...props.turns, turn('third')];
  await vue.nextTick();
  assert.equal(nav.results.value[nav.cursor.value].turnId, 'first');
  nav.all.value = false;
  await vue.nextTick();
  assert.equal(nav.cursor.value, 0);
  nav.keys({ key: 'Enter', shiftKey: true, preventDefault() {} });
  assert.deepEqual(events, [['locate', 'first', 'q']]);
});

test('加载历史失败时显示错误和重试，恢复后才提示没有匹配的正文', async t => {
  const { props, nav, render } = fixture(t);
  props.error = '历史读取失败';
  await nav.find();
  const failed = await render();
  assert.match(failed, /历史读取失败/);
  assert.match(failed, /重试加载历史/);
  assert.doesNotMatch(failed, /没有匹配/);
  props.error = '';
  assert.match(await render(), /没有匹配的正文/);
});

test('全篇查找和定位回复时立即交付待排版正文，仅看提问不打断合并', async t => {
  const { nav, props, events } = fixture(t, true);
  props.turns = [{ id: 'turn', items: [{ id: 'reply', type: 'agentMessage', text: '最新正文' }] }];
  const rendered = [];
  const scheduler = markdown.createMarkdownRenderScheduler('初稿', value => rendered.push(value));
  t.after(scheduler.dispose);
  scheduler.update('第一段', true);
  await nav.find(true);
  assert.deepEqual(rendered, []);
  nav.all.value = true;
  await vue.nextTick();
  assert.deepEqual(rendered, ['第一段']);
  scheduler.update('最新正文', true);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(rendered, ['第一段', '最新正文']);
  assert.deepEqual(events, [['locate', 'turn', 'reply']]);
});
