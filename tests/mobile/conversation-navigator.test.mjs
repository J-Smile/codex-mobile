import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as markdown from '../../apps/mobile/src/features/conversation/preview/markdownRenderThrottle.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/ConversationNavigator.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: 'navigator' });
const template = compileTemplate({
  id: 'navigator', filename: 'ConversationNavigator.vue', source: descriptor.template.content,
  compilerOptions: { bindingMetadata: script.bindings, expressionPlugins: ['typescript'] },
});
const compiled = ts.transpileModule(script.content + '\n' + template.code,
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
  const body = {};
  const document = { body, activeElement: body, addEventListener() {}, removeEventListener() {} };
  const icon = () => vue.h('svg');
  const imports = {
    vue: { ...vue, onBeforeUnmount: callback => t.after(callback), withDirectives: node => node },
    '@lucide/vue': { Search: icon, X: icon, ArrowLeft: icon },
    './itemPresentation': presentation, './preview/markdownRenderThrottle': markdown,
  };
  new Function('require', 'module', 'exports', 'document', compiled)(
    name => imports[name] || {}, module, module.exports, document);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const nav = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  const view = { ...module.exports.default, template: descriptor.template.content, setup: () => ({ ...nav }),
    components: { Search: icon, X: icon, ArrowLeft: icon } };
  const cache = [];
  const renderTree = () => module.exports.render({}, cache, props, vue.proxyRefs(nav));
  function press(key, options = {}) {
    const event = { key, target: document.activeElement, ...options, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; } };
    if (event.target === nav.field.value) nav.keys(event);
    renderTree().props.onKeydown(event);
    return event.defaultPrevented;
  }
  function olderButton() {
    const panel = renderTree().children.find(node => node.props?.id === 'chat-find');
    const button = panel.children.find(node => node.props?.class?.includes('find-older'));
    button.el = {};
    return button;
  }
  function resultButtons() {
    renderTree();
    const buttons = cache.find(entry => Array.isArray(entry) && entry[0]?.props?.role === 'option') ?? [];
    // 编译器只复用已挂载的节点。用占位元素区分首次构造与下一次渲染。
    for (const button of buttons) button.el ??= {};
    return buttons;
  }
  return { nav, props, details, reads, events, document, press, resultButtons, olderButton, renderTree,
    render: () => renderToString(vue.createSSRApp(view, props)) };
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

test('同轮连续追加时刻度和我的提问只提取一次长正文，迟到详情、更正和撤下仍更新定位', async t => {
  const { props, nav, details, events } = fixture(t, true);
  const extracted = [];
  function content(answer) {
    const text = '# Files mentioned by the user:\n- image.png\n## My request:\n'
      + '<send_user_message_question_reply>' + JSON.stringify([{ question: '检查对象', answer }])
      + '</send_user_message_question_reply>\n' + '甲'.repeat(6000);
    return [{ type: 'image' }, { type: 'inputText', get text() { extracted.push(answer); return text; } }];
  }
  async function update(reply, ...questions) {
    props.turns = [{ id: 'live', itemsPartial: true, items: [
      ...questions, { id: 'reply', type: 'agentMessage', text: reply },
    ] }];
    await vue.nextTick();
  }
  const first = { id: 'first', type: 'userMessage', content: content('目录') };
  const second = message('second', 'userMessage');
  await update('检', first, second);
  const rail = nav.prompts.value;
  assert.deepEqual(rail.map(row => row.rowId), ['first']);
  assert.match(rail[0].text, /^检查对象\n目录\n\n甲/);
  for (const reply of ['检查', '检查中']) {
    await update(reply, first, second);
    assert.equal(nav.prompts.value, rail);
  }
  assert.deepEqual(extracted, ['目录']);

  await nav.find(true);
  nav.query.value = '检查';
  await vue.nextTick();
  details.set('second', { content: content('日志') });
  await vue.nextTick();
  const results = nav.results.value;
  assert.deepEqual(results.map(row => row.rowId), ['second', 'first']);
  assert.equal(nav.cursor.value, 1);
  for (const reply of ['检查中，正在读取', '检查中，正在读取文件']) {
    await update(reply, { ...first }, second);
    assert.equal(nav.results.value, results);
  }
  assert.deepEqual(extracted, ['目录', '日志']);

  nav.query.value = '日志';
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['second']);
  details.set('second', { content: content('配置') });
  await vue.nextTick();
  assert.deepEqual(nav.results.value, []);
  nav.query.value = '检查';
  await vue.nextTick();
  assert.match(nav.results.value[0].text, /^检查对象\n配置/);
  await update('检查中，正在读取文件。已完成', first);
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['first']);
  assert.deepEqual(extracted, ['目录', '日志', '配置']);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'live', 'first']]);
});

test('桌面跟随最新轮时不遍历前面的提问，默认定位本轮第一条并保留手选目标', async t => {
  const { props, nav, events } = fixture(t, true);
  const question = id => ({ id, type: 'userMessage', content: [{ type: 'text', text: id }] });
  const history = Array.from({ length: 32 }, (_, i) => ({ id: 'turn-' + i, items: [question('q-' + i)] }));
  props.turns = [...history, { id: 'latest', items: [question('first'), question('second')] }];
  await vue.nextTick();
  const prompts = nav.prompts.value;
  let historyReads = 0;
  for (const row of prompts.slice(0, history.length)) {
    const turnId = row.turnId;
    Object.defineProperty(row, 'turnId', { get() { historyReads++; return turnId; } });
  }

  props.readingTurn = 'latest';
  assert.equal(nav.current.value.rowId, 'first');
  assert.ok(historyReads <= 1, '只需确认上一轮的边界');
  nav.jump(prompts.at(-1));
  assert.equal(nav.current.value.rowId, 'second');
  assert.deepEqual(events, [['locate', 'latest', 'second']]);
  props.readingTurn = 'turn-0';
  assert.equal(nav.current.value.rowId, 'q-0');
  props.readingTurn = 'latest';
  assert.equal(nav.current.value.rowId, 'second');
  props.readingTurn = 'without-question';
  assert.equal(nav.current.value, prompts.at(-1));
});

test('桌面查找实时接收提问和回复，隐藏刻度在关闭时才同步新提问和阅读位置', async t => {
  const { props, nav } = fixture(t, true);
  const question = id => ({ id, items: [{ id: 'q-' + id, type: 'userMessage', content: [{ type: 'text', text: id }] }] });
  props.turns = [question('a'), question('b')];
  await vue.nextTick();
  const rail = nav.prompts.value;
  assert.equal(nav.current.value.rowId, 'q-b');
  await nav.find(true);
  props.turns = [...props.turns, question('c')];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['q-c', 'q-b', 'q-a']);
  assert.equal(nav.prompts.value, rail);
  nav.all.value = true;
  props.readingTurn = 'a';
  props.turns = [...props.turns, { id: 'live', items: [{ id: 'reply', type: 'agentMessage', text: '新回复' }] }];
  await vue.nextTick();
  assert.equal(nav.results.value[0].rowId, 'reply');
  assert.equal(nav.prompts.value, rail);
  nav.close();
  await vue.nextTick();
  assert.deepEqual(nav.prompts.value.map(row => row.rowId), ['q-a', 'q-b', 'q-c']);
  assert.equal(nav.current.value.rowId, 'q-a');
});

function trackTextReads(nav, turnId) {
  const reread = [];
  for (const row of nav.rows.value.filter(row => row.turnId === turnId)) {
    const text = row.text;
    Object.defineProperty(row, 'text', { get() { reread.push(row.rowId); return text; } });
  }
  return reread;
}

test('逐字查找多条长回复时复用小写正文，按原文高亮，等长更正后重新匹配', async t => {
  const { props, nav } = fixture(t);
  const prefix = '甲A'.repeat(174_997);
  const reply = (id, end) => ({ id, type: 'agentMessage', text: prefix + end });
  const history = { id: 'old', items: [reply('a', 'ABCD01'), reply('b', 'ABCD02')] };
  const latest = { id: 'latest', items: [reply('c', 'RePlY!')] };
  props.turns = [history, latest];
  await nav.find();
  // 未命中行无需截取摘录，读取原文只发生在转小写时。
  const reads = trackTextReads(nav, history.id);
  for (const word of ['r', 're', 'rep', 'repl', 'reply']) {
    nav.query.value = word;
    await vue.nextTick();
    assert.deepEqual(nav.results.value.map(row => row.match), ['RePlY'.slice(0, word.length)]);
  }
  assert.deepEqual(reads, ['b', 'a']);
  assert.equal(nav.results.value[0].after, '!');

  props.turns = [{ ...history, items: [reply('a', 'REPLY?'), history.items[1]] }, latest];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => [row.rowId, row.match, row.after]), [['c', 'RePlY', '!'], ['a', 'REPLY', '?']]);
});

test('切到我的提问后只查提问，关闭时释放桌面刻度仍在使用的行的小写正文', async t => {
  const { props, nav } = fixture(t, true);
  props.turns = [{ id: 'turn', items: [
    { id: 'q', type: 'userMessage', content: [{ type: 'text', text: 'QUESTION' }] },
    { id: 'a', type: 'agentMessage', text: 'REPLY' },
  ] }];
  await nav.find();
  nav.query.value = 'rep';
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['a']);
  nav.all.value = false;
  await vue.nextTick();
  assert.deepEqual(nav.results.value, []);
  const question = nav.rows.value[0];
  const reads = trackTextReads(nav, 'turn');
  nav.query.value = 'reply';
  await vue.nextTick();
  assert.deepEqual(reads, []);
  nav.close();
  await vue.nextTick();
  assert.equal(nav.prompts.value[0], question);
  await nav.find(true);
  assert.equal(nav.rows.value[0], question);
  assert.deepEqual(reads, ['q']);
});

test('全部正文同轮连续追加时只匹配变化的回复，保留长提问和已结束回复的命中与未命中', async t => {
  const { props, nav, events } = fixture(t);
  const question = { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '甲'.repeat(6000) + 'Key' }] };
  const done = { id: 'done', type: 'agentMessage', text: 'KEY 已核对' };
  const miss = { id: 'miss', type: 'agentMessage', text: '未命中'.repeat(2000) };
  const turn = text => ({ id: 'live', status: 'inProgress', items: [
    question, done, miss, { id: 'stream', type: 'agentMessage', text },
  ] });
  props.turns = [turn('正')];
  await nav.find();
  nav.query.value = 'key';
  await vue.nextTick();
  const original = nav.results.value;
  assert.deepEqual(original.map(row => row.match), ['KEY', 'Key']);

  for (const text of ['正在', '正在生成', '正在生成回复']) {
    props.turns = [turn(text)];
    // 先求出本轮行，再记录匹配读取，排除复用前的原文比较。
    const reads = trackTextReads(nav, 'live');
    await vue.nextTick();
    assert.equal(nav.results.value, original);
    assert.deepEqual(reads, ['stream']);
  }

  props.turns = [turn('正在生成回复 key')];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['stream', 'done', 'q']);
  assert.equal(nav.results.value[1], original[0]);
  assert.equal(nav.results.value[2], original[1]);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'live', 'done']]);
});

test('流式尾轮未命中时保留结果列表，命中后只增加新摘录，换词或补齐旧详情重新匹配', async t => {
  const { props, nav, details } = fixture(t);
  const old = { id: 'old', items: [message('a'), message('b')] };
  const live = text => ({ id: 'live', items: [{ id: 'c', type: 'agentMessage', text }] });
  details.set('a', { text: '旧正文里的 KEY' });
  props.turns = [old, live('正在生成')];
  await nav.find();
  nav.query.value = 'key';
  await vue.nextTick();
  const original = nav.results.value;
  assert.deepEqual(original.map(row => row.match), ['KEY']);
  const reread = trackTextReads(nav, old.id);
  props.turns = [old, live('正在生成回复')];
  await vue.nextTick();
  assert.equal(nav.results.value, original);
  props.turns = [old, live('回复带有 key')];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['c', 'a']);
  assert.equal(nav.results.value[1], original[0]);
  assert.deepEqual(reread, [], '旧轮命中和未命中的两条正文都不应重读');
  assert.equal(nav.cursor.value, 1);
  details.set('b', { text: '补齐的 Key' });
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.match), ['key', 'Key', 'KEY']);
  assert.equal(nav.cursor.value, 2);
  const before = nav.results.value;
  details.set('a', { text: '旧正文已更正' });
  await vue.nextTick();
  assert.equal(nav.results.value.length, 2);
  assert.equal(nav.results.value[0], before[0]);
  assert.equal(nav.results.value[1], before[1]);
  assert.equal(before.length, 3, '命中仅截短时保留旧列表供选中目标核对');
  assert.equal(nav.cursor.value, 0);
  nav.query.value = '补齐';
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.rowId), ['b']);
  assert.equal(nav.cursor.value, 0);
});

test('全文查找持续打开时尾轮同文替换再等长更正，保留键盘目标且不重读缓存前缀', async t => {
  const { props, nav, details, reads, events } = fixture(t);
  const cached = { id: 'cached', items: [message('hit'), message('miss')] };
  details.set('hit', { text: '检查目录' });
  details.set('miss', { text: '保存记录' });
  const tail = (first, target, last) => ({ id: 'tail', items: [
    { id: 'first', type: 'agentMessage', text: first },
    { id: 'target', type: 'agentMessage', text: target },
    { id: 'logs', type: 'agentMessage', text: '检查日志' },
    { id: 'last', type: 'agentMessage', text: last },
  ] });
  const original = tail('检查版本', '检查配置', '保存备份');
  props.turns = [cached, original];
  await nav.find();
  nav.query.value = '检查';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(nav.results.value[nav.cursor.value].rowId, 'target');
  assert.deepEqual(reads, ['hit', 'miss']);
  reads.length = 0;
  const reread = trackTextReads(nav, cached.id);

  props.turns = [cached, structuredClone(original)];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => [row.rowId, row.after]), [
    ['logs', '日志'], ['target', '配置'], ['first', '版本'], ['hit', '目录'],
  ]);
  assert.equal(nav.cursor.value, 1);

  // 新旧命中各四条，原目标的序号和摘录都改变。
  props.turns = [cached, tail('记录版本', '检查权限', '检查备份')];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => [row.rowId, row.after]), [
    ['last', '备份'], ['logs', '日志'], ['target', '权限'], ['hit', '目录'],
  ]);
  assert.equal(nav.cursor.value, 2);
  assert.deepEqual(reads, [], '缓存前缀不重新解析详情');
  assert.deepEqual(reread, [], '缓存前缀的命中行和未命中行都不重新匹配');
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'tail', 'target']]);
});

test('全文查找中同首条的部分轮替换或移除已选回复，回车只定位当前命中', async t => {
  const partial = (...ids) => [{
    id: 'long', status: 'completed', itemsPartial: true,
    items: [{ id: 'head', type: 'agentMessage', text: '保留的开头' },
      ...ids.map(id => ({ id, type: 'agentMessage', text: '命中 ' + id }))],
  }];
  async function selectTarget() {
    const { nav, props, events } = fixture(t);
    props.turns = partial('target', 'latest');
    await nav.find();
    nav.query.value = '命中';
    await vue.nextTick();
    nav.keys({ key: 'ArrowDown', preventDefault() {} });
    assert.equal(nav.results.value[nav.cursor.value].rowId, 'target');
    return { nav, props, events };
  }
  const enter = { key: 'Enter', preventDefault() {} };
  const replaced = await selectTarget();
  replaced.props.turns = partial('replacement', 'latest');
  await vue.nextTick();
  assert.deepEqual(replaced.nav.results.value.map(row => row.rowId), ['latest', 'replacement']);
  assert.equal(replaced.nav.cursor.value, 0);
  replaced.nav.keys(enter);
  assert.deepEqual(replaced.events, [['locate', 'long', 'latest']]);

  const removed = await selectTarget();
  removed.props.turns = partial();
  await vue.nextTick();
  assert.deepEqual(removed.nav.results.value, []);
  removed.nav.keys(enter);
  assert.deepEqual(removed.events, []);
  assert.equal(removed.nav.open.value, true);
  // 原条目随尾部恢复，但不应把空结果前的选中序号带回来。
  removed.props.turns = partial('target', 'new');
  await vue.nextTick();
  assert.deepEqual(removed.nav.results.value.map(row => row.rowId), ['new', 'target']);
  assert.equal(removed.nav.cursor.value, 0);
  removed.nav.keys(enter);
  assert.deepEqual(removed.events, [['locate', 'long', 'new']]);
});

test('查找词跨过长回复全文和流式尾段，详情到达后命中，继续追加仍定位原消息', async t => {
  const { props, nav, details, events } = fixture(t);
  const prefix = '甲'.repeat(6000) + '交付';
  const reply = { ...message('reply'), text: prefix.slice(0, 2048) };
  const turn = tail => ({ id: 'live', items: [{
    ...reply, deferredText: { version: reply.detailVersion, length: prefix.length, tail },
  }] });
  props.turns = [turn('完成')];
  await nav.find();
  nav.query.value = '交付完成';
  await vue.nextTick();
  assert.deepEqual(nav.results.value, []);

  details.set('reply', { text: prefix });
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.match), ['交付完成']);
  props.turns = [turn('完成，已核对')];
  await vue.nextTick();
  assert.deepEqual(nav.results.value.map(row => row.after), ['，已核对']);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'live', 'reply']]);
});

test('手机查找中新增命中不改变键盘目标，关闭后停止提取，重开读取当前版本', async t => {
  const { props, nav, details, reads, events, render } = fixture(t);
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
  const html = await render();
  assert.match(html, /aria-controls="chat-find-results"/);
  assert.match(html, /id="chat-find-results"[^>]*role="listbox"/);
  assert.match(html, /aria-activedescendant="chat-find-result-2"/);
  const selected = html.match(/<button\b[^>]*aria-selected="true"[^>]*>/g);
  assert.equal(selected?.length, 1);
  assert.match(selected[0], /role="option"/);
  assert.match(selected[0], /id="chat-find-result-2"/);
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

test('关闭期间插入新命中，重开仍保留同一轮的键盘目标和回车后的下一条', async t => {
  const { nav, props, events } = fixture(t);
  const turn = id => ({ id, items: [{ type: 'agentMessage', id: 'reply', text: '命中 ' + id }] });
  props.turns = ['a', 'b', 'c'].map(turn);
  await nav.find();
  nav.query.value = '命中';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  nav.close();
  await vue.nextTick();
  assert.deepEqual(nav.results.value, []);
  props.turns = [...props.turns, turn('d')];
  await nav.find();
  assert.equal(nav.results.value[nav.cursor.value].turnId, 'b');
  nav.keys({ key: 'Enter', preventDefault() {} });
  await vue.nextTick();
  props.turns = [...props.turns, turn('e')];
  await nav.find();
  assert.equal(nav.results.value[nav.cursor.value].turnId, 'a');
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['locate', 'b', 'reply'], ['locate', 'a', 'reply']]);
});

test('桌面重开时原命中已消失、范围改变或查询为空都从首条开始', async t => {
  const { nav, props } = fixture(t, true);
  const turn = id => ({ id, items: [{ type: 'userMessage', id: 'q', content: [{ type: 'text', text: '提问 ' + id }] }] });
  props.turns = ['a', 'b', 'c'].map(turn);
  await nav.find(true);
  nav.query.value = '提问';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  nav.close();
  await vue.nextTick();
  props.turns = [turn('a'), turn('c')];
  await vue.nextTick();
  await nav.find(true);
  assert.equal(nav.results.value[nav.cursor.value].turnId, 'c');
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  nav.close();
  await vue.nextTick();
  await nav.find();
  assert.equal(nav.cursor.value, 0);
  nav.query.value = '';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  nav.close();
  await vue.nextTick();
  await nav.find();
  assert.equal(nav.cursor.value, 0);
});

test('方向键只重建两个选项，插入、更正和换词更新行号、高亮和点击目标，关闭后移除缓存按钮', async t => {
  const { nav, props, events, resultButtons } = fixture(t);
  const turn = (id, text = 'Key ' + id) => ({ id, items: [{ id: 'same', type: 'agentMessage', text }] });
  const turns = Array.from({ length: 64 }, (_, index) => turn('turn-' + index));
  props.turns = turns;
  await nav.find();
  nav.query.value = 'key';
  await vue.nextTick();
  const initial = resultButtons();
  assert.equal(initial.length, 64);
  nav.keys({ key: 'ArrowDown', preventDefault() {} });
  await vue.nextTick();
  const moved = resultButtons();
  assert.deepEqual(moved.flatMap((node, i) => node === initial[i] ? [] : [i]), [0, 1]);
  assert.equal(moved[0].props.tabindex, -1);
  assert.equal(moved[1].props.tabindex, 0);
  assert.equal(moved[1].props.class, 'match-current');

  props.turns = [...turns, turn('new')];
  await vue.nextTick();
  const inserted = resultButtons();
  assert.equal(inserted[2].props.id, 'chat-find-result-2');
  assert.equal(inserted[2].props['aria-selected'], true);
  inserted[3].props.onFocus();
  assert.equal(nav.cursor.value, 3);
  const focused = resultButtons();
  props.turns = [...turns.with(61, turn('turn-61', 'KEY 更正')), turn('new')];
  await vue.nextTick();
  const corrected = resultButtons();
  assert.notEqual(corrected[3], focused[3]);
  assert.equal(corrected[3].props['aria-selected'], true);
  nav.query.value = 'ey';
  await vue.nextTick();
  const changed = resultButtons();
  assert.equal(changed[0].props['aria-selected'], true);
  assert.equal(changed[3].children[1].children.find(node => node.type === 'mark').children, 'EY');
  changed[3].props.onClick();
  assert.deepEqual(events, [['locate', 'turn-61', 'same']]);
  await vue.nextTick();
  assert.deepEqual(resultButtons(), []);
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

test('首条仍被选中时换词和切换范围重新显示命中，流式追加未命中时不打断浏览', async t => {
  const { nav, props } = fixture(t);
  props.turns = [{ id: 'turn', items: [
    { type: 'userMessage', id: 'q', content: [{ type: 'text', text: '目标提问' }] },
    { type: 'agentMessage', id: 'a', text: '目标回复' },
    { type: 'agentMessage', id: 'b', text: '其他回复' },
  ] }];
  const revealed = [];
  nav.root.value = {
    querySelector(selector) {
      assert.equal(selector, '.match-current');
      return { scrollIntoView() { revealed.push(nav.results.value[nav.cursor.value].rowId); } };
    },
  };
  await nav.find();
  nav.query.value = '目标';
  await vue.nextTick();
  props.turns = [...props.turns, { id: 'live', items: [{ id: 'c', type: 'agentMessage', text: '生成中' }] }];
  await vue.nextTick();
  nav.all.value = false;
  await vue.nextTick();
  assert.deepEqual(revealed, ['b', 'a', 'q']);
});

test('按住 Enter 打开提问查找不会直接跳转，定位后回到刻度入口也不重复激活', async t => {
  const { nav, props, document, events, press } = fixture(t, true);
  props.turns = ['first', 'second'].map(id => ({
    id, items: [{ type: 'userMessage', id: 'q', content: [{ type: 'text', text: id }] }],
  }));
  await vue.nextTick();
  const trigger = { isConnected: true, focus() { document.activeElement = this; } };
  nav.root.value = { querySelector() {} };
  nav.field.value = { focus() { document.activeElement = this; }, select() {} };
  await nav.find(true, trigger);
  assert.equal(document.activeElement, nav.field.value);
  assert.equal(press('Enter', { repeat: true }), true);
  assert.equal(press('Enter', { repeat: true, shiftKey: true }), true);
  assert.equal(press('Enter', { repeat: true, isComposing: true }), false);
  assert.equal(press('Enter', { repeat: true, keyCode: 229 }), false);
  assert.equal(press('PageDown', { repeat: true }), false);
  assert.equal(nav.open.value, true);
  assert.equal(nav.cursor.value, 0);
  assert.deepEqual(events, []);
  assert.equal(press('ArrowDown', { repeat: true }), true);
  assert.equal(nav.cursor.value, 1);
  assert.equal(press('Enter'), true);
  document.activeElement = document.body;
  await vue.nextTick();
  assert.deepEqual(events, [['locate', 'first', 'q']]);
  assert.equal(document.activeElement, trigger);
  assert.equal(press('Enter', { repeat: true }), true);
  assert.equal(press('Enter'), false);
});

test('关闭查找只在焦点空闲时返回入口，立即重开或卸载不抢焦点', async t => {
  const { nav, document } = fixture(t);
  nav.root.value = { querySelector() {} };
  const focused = [];
  const first = { isConnected: true, focus(options) { focused.push(['first', options]); } };
  const second = { isConnected: true, focus(options) { focused.push(['second', options]); } };
  await nav.find(false, first);
  nav.close(true);
  await vue.nextTick();
  assert.deepEqual(focused, [['first', { preventScroll: true }]]);
  focused.length = 0;
  await nav.find(false, first);
  nav.close(true);
  document.activeElement = second;
  await vue.nextTick();
  document.activeElement = document.body;
  await nav.find(false, first);
  nav.close(true);
  await nav.find(true, second);
  nav.close(true);
  nav.root.value = null;
  await vue.nextTick();
  assert.deepEqual(focused, []);
});

test('点击回到刚才时把按钮作为回焦凭据交给页面', t => {
  const { props, events, renderTree } = fixture(t);
  props.canReturn = true;
  const trigger = {};
  const button = renderTree().children.find(node => node?.props?.class === 'read-return');
  button.props.onClick({ currentTarget: trigger });
  assert.deepEqual(events, [['back', trigger]]);
});

test('加载历史失败时显示错误和重试，末页无命中时回到已选范围', async t => {
  const { props, nav, render, olderButton, document } = fixture(t);
  props.error = '历史读取失败';
  await nav.find(true);
  const failed = await render();
  assert.match(failed, /历史读取失败/);
  assert.match(failed, /重试加载历史/);
  assert.doesNotMatch(failed, /aria-activedescendant|role="option"/);
  assert.doesNotMatch(failed, /没有匹配/);
  const focused = [];
  nav.root.value = { querySelector: selector => ({ focus: () => focused.push(selector) }) };
  const retry = olderButton();
  document.activeElement = retry.el;
  props.error = '';
  const transfer = retry.props.onVnodeBeforeUnmount(retry);
  document.activeElement = document.body;
  await transfer;
  assert.deepEqual(focused, ['.find-meta button[aria-pressed="true"]']);
  assert.match(await render(), /没有匹配的正文/);
});

test('历史加载失败和重试保留已有命中，补入更早的同编号消息后仍定位选中的轮次', async t => {
  const { props, nav, render, events, olderButton, document, press, resultButtons } = fixture(t);
  const turn = id => ({ id, items: [{ type: 'agentMessage', id: 'reply', text: '回复 ' + id }] });
  props.turns = [turn('target'), turn('latest')];
  props.more = true;
  await nav.find();
  nav.query.value = '回复';
  await vue.nextTick();
  nav.keys({ key: 'ArrowDown', preventDefault() {} });

  olderButton().props.onClick();
  props.error = '历史读取失败';
  const failed = await render();
  assert.match(failed, /历史读取失败/);
  assert.match(failed, /重试加载历史/);
  assert.match(failed, /aria-activedescendant="chat-find-result-1"/);
  assert.equal(failed.match(/role="option"/g)?.length, 2);

  const retry = olderButton();
  document.activeElement = retry.el;
  assert.equal(press('Enter', { repeat: true }), true, '按住加载键不自动重试');
  assert.equal(press('Enter'), false);
  retry.props.onClick();
  assert.deepEqual(events, [['older'], ['older']]);
  props.error = '';
  props.loading = true;
  props.turns = [...props.turns, turn('incoming')];
  await vue.nextTick();
  const retrying = await render();
  const loading = olderButton();
  assert.match(retrying, /<button[^>]*aria-disabled="true"[^>]*>加载中…<\/button>/);
  assert.equal(loading.props.disabled, undefined, '加载期间不禁用当前聚焦的原生按钮');
  loading.props.onClick();
  assert.equal(events.length, 2, '等待重试时不重复请求');
  assert.doesNotMatch(retrying, /历史读取失败|重试加载历史/);
  assert.match(retrying, /aria-activedescendant="chat-find-result-2"/);

  const focused = [];
  nav.root.value = { querySelector: selector => ({
    focus: () => focused.push([selector, nav.results.value[nav.cursor.value].turnId]),
  }) };
  document.activeElement = loading.el;
  props.turns = [turn('older'), ...props.turns];
  props.loading = false;
  props.more = false;
  const transfer = loading.props.onVnodeBeforeUnmount(loading);
  document.activeElement = document.body;
  await transfer;
  assert.deepEqual(focused, [['.match-current', 'target']]);
  document.activeElement = resultButtons()[nav.cursor.value].el;
  assert.equal(press('Enter', { repeat: true }), true, '补页回焦不自动跳到命中');
  assert.equal(press('Enter'), false);
  const recovered = await render();
  assert.equal(recovered.match(/role="option"/g)?.length, 4);
  assert.doesNotMatch(recovered, /加载中…|加载更早的消息|重试加载历史/);
  nav.keys({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(events, [['older'], ['older'], ['locate', 'target', 'reply']]);
});

for (const action of ['提前移焦', '移除后移焦', '关闭查找']) {
  test(`查找末页移除加载按钮时不抢焦点（${action}）`, async t => {
    const { nav, props, document, olderButton } = fixture(t, true);
    props.loading = true;
    await nav.find();
    const loading = olderButton();
    document.activeElement = action === '提前移焦' ? {} : loading.el;
    nav.root.value = { querySelector: () => ({ focus: () => assert.fail('不应接管焦点') }) };
    props.loading = false;
    if (action === '关闭查找') nav.close();
    const transfer = loading.props.onVnodeBeforeUnmount(loading);
    document.activeElement = action === '移除后移焦' ? {} : document.body;
    await transfer;
  });
}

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
