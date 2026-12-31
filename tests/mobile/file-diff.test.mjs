import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as conversationHistory from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { previewFile } from '../../apps/mobile/src/features/conversation/preview/filePreview.ts';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';

function compileView(name) {
  const filename = name + '.vue';
  const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/' + filename, import.meta.url), 'utf8');
  const { descriptor } = parse(source, { filename });
  const id = 'file-diff-test-' + name;
  const script = compileScript(descriptor, { id });
  const template = compileTemplate({
    id, filename, source: descriptor.template.content,
    compilerOptions: { bindingMetadata: script.bindings, expressionPlugins: ['typescript'] },
  });
  return ts.transpileModule(script.content + '\n' + template.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

const compiled = compileView('FileDiff');

function fixture(t, initialInput, initialPanel) {
  const frames = new Set(), scrolls = [], focus = [];
  const active = { value: undefined };
  function runFrame() {
    const pending = [...frames];
    frames.clear();
    for (const callback of pending) callback();
  }
  const counts = { parses: 0, visited: 0 };
  const runtime = { ...vue, renderList(rows, ...args) {
    counts.visited += rows.length;
    return vue.renderList(rows, ...args);
  } };
  class Button {
    constructor(parentElement) { this.parentElement = parentElement; }
    focus() { active.value = this; focus.push(this.parentElement.index); }
  }
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'HTMLButtonElement', 'requestAnimationFrame', 'cancelAnimationFrame', 'document', compiled)(
    name => name === 'vue' ? runtime : { diffRows(text) { counts.parses++; return presentation.diffRows(text); } },
    module, module.exports, Button,
    callback => { frames.add(callback); return callback; }, callback => frames.delete(callback),
    { get activeElement() { return active.value; } },
  );
  function mount(input, panel) {
    const scope = vue.effectScope();
    t.after(() => scope.stop());
    const props = vue.shallowReactive(input);
    const app = scope.run(() => module.exports.default.setup(props, { expose() {} }));
    const children = vue.computed(() => app.rows.value.map(({ number }, index) => {
      const row = {
        index, scrollIntoView() { scrolls.push(index); },
        get nextElementSibling() { return children.value[index + 1]; },
        get previousElementSibling() { return children.value[index - 1]; },
        querySelector(selector) { return selector === 'button' && app.visible.value && props.addQuote ? button : null; },
      };
      const button = number == null ? null : new Button(row);
      return row;
    }));
    app.code.value = vue.markRaw({
      get children() { return children.value; },
      closest(selector) { return selector === '[inert]' && panel?.inert ? panel : null; },
      parentElement: { parentElement: panel, hasAttribute: () => false, focus() { active.value = this; focus.push('diff'); } },
    });
    const cache = [];
    const render = () => module.exports.render({}, cache, props, vue.proxyRefs(app));
    return { app, props, scope, mount, frames, runFrame, scrolls, focus, active, render, counts, get children() { return children.value; } };
  }
  return mount(initialInput, initialPanel);
}

function disclosure(tagName, parentElement) {
  return Object.assign(new EventTarget(), {
    tagName, parentElement, open: false,
    matches(selector) { return selector === ':popover-open' && this.open; },
    hasAttribute(name) { return tagName === 'DETAILS' ? name === 'open' && this.open : name === 'popover'; },
    toggle(open) { this.open = open; this.dispatchEvent(new Event('toggle')); },
  });
}

function lineButtons(node) {
  if (node?.props?.class === 'line-quote') return [node];
  return Array.isArray(node?.children) ? node.children.flatMap(lineButtons) : [];
}

function allNodes(node, result = []) {
  if (!node || typeof node !== 'object') return result;
  result.push(node);
  if (Array.isArray(node.children)) for (const child of node.children) allNodes(child, result);
  return result;
}

function tabStops(node) {
  return allNodes(node).filter(entry => entry.props && Number(entry.props.tabindex) === 0);
}

const largeDiff = Array.from({ length: 2000 }, (_, i) => '+内容' + (i + 1)).join('\n');

test('折叠摘要和关闭浮层跳过隐藏换版，重展只解析最新差异，回调换引用不遍历原行', async t => {
  const popover = disclosure('DIV');
  const details = disclosure('DETAILS', popover);
  const f = fixture(t, { text: largeDiff, addQuote: () => false }, details);
  f.render();
  details.toggle(true);
  f.props.text = largeDiff + '\n+中间版';
  f.render();
  assert.deepEqual(f.counts, { parses: 0, visited: 0 });
  f.props.text = largeDiff + '\n+最终版';
  popover.toggle(true);
  f.render();
  assert.equal(f.app.rows.value.at(-1).text, '+最终版');
  assert.deepEqual(f.counts, { parses: 1, visited: 2001 });
  f.props.addQuote = () => true;
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 2001 });
  details.toggle(false);
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 4002 });
  f.props.text = '+未显示';
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 4002 });
  f.props.text = largeDiff + '\n+最终版';
  details.toggle(true);
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 6003 });
  f.props.sourceLine = { number: 2001, text: '+最终版' };
  f.render();
  await vue.nextTick();
  assert.deepEqual(f.counts, { parses: 1, visited: 8004 });
  assert.equal(f.frames.size, 1);
  popover.toggle(false);
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  details.toggle(false);
  popover.toggle(true);
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  details.toggle(true);
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  f.runFrame();
  assert.deepEqual(f.scrolls, [2000]);
  f.scope.stop();
  for (const panel of [details, popover]) assert.equal(getEventListeners(panel, 'toggle').length, 0);
});

test('正文工具持续展开时同文不重解析，等长更正重挂后只显示新版且不定位', async t => {
  const card = disclosure('DETAILS');
  card.toggle(true);
  const original = '@@ -7 +7 @@\n-old\n+甲';
  const corrected = '@@ -7 +7 @@\n-old\n+乙';
  const input = text => ({ text, addQuote: () => true });
  async function check(view, text, parses) {
    const code = allNodes(view.render()).find(node => node.type === 'code');
    await vue.nextTick();
    assert.equal(allNodes(code).filter(node => node.type === vue.Text).map(node => node.children).join(''), text);
    assert.deepEqual(view.counts, { parses, visited: parses * 3 });
    assert.equal(getEventListeners(card, 'toggle').length, 1);
    assert.equal(card.open, true);
    assert.equal(view.frames.size, 0);
    assert.deepEqual(view.scrolls, []);
  }

  const first = fixture(t, input(original), card);
  await check(first, original, 1);
  Object.assign(first.props, input(original));
  await check(first, original, 1);

  // ItemView 等待新版本详情时撤下 FileDiff，外层工具保持展开。正文不传来源行。
  first.scope.stop();
  assert.equal(getEventListeners(card, 'toggle').length, 0);
  const current = first.mount(input(corrected), card);
  await check(current, corrected, 2);
});

test('大段差异末行连续输入批注不再遍历列表，更换回调后只向当前入口提交', t => {
  const f = fixture(t, { text: largeDiff, addQuote: () => assert.fail('不应调用旧入口') });
  lineButtons(f.render()).at(-1).props.onClick();
  const input = allNodes(f.render()).find(node => node.type === 'input');
  const afterSelection = { ...f.counts };
  for (const comment of ['保', '保留', '保留末行']) {
    input.props['onUpdate:modelValue'](comment);
    f.render();
    assert.equal(f.app.comment.value, comment);
    assert.deepEqual(f.counts, afterSelection);
  }
  const calls = [];
  f.props.addQuote = (...args) => { calls.push(args); return true; };
  const nodes = allNodes(f.render());
  assert.deepEqual(f.counts, afterSelection);
  nodes.find(node => node.type === 'button' && node.children === '加入草稿').props.onClick();
  assert.deepEqual(calls, [[2000, '+内容2000', false, '保留末行']]);
});

test('外层折叠与内层浮层交错开合，重挂只为可见的新实例解析和定位', async t => {
  // 反向嵌套和来源行组合用于隔离验证，实际紧凑摘要的浮层在文件折叠外层。
  const details = disclosure('DETAILS');
  const popover = disclosure('DIV', details);
  const listeners = () => [details, popover].map(panel => getEventListeners(panel, 'toggle').length);
  details.toggle(true);
  popover.toggle(true);
  const previous = fixture(t, { text: '+旧版', sourceLine: { number: 1, text: '+旧版' } }, popover);
  previous.render();
  await vue.nextTick();
  assert.deepEqual(listeners(), [1, 1]);
  assert.equal(previous.frames.size, 1);

  details.toggle(false);
  previous.scope.stop();
  assert.deepEqual(listeners(), [0, 0]);
  assert.equal(previous.frames.size, 0);
  const current = fixture(t, { text: '+初版', sourceLine: { number: 1, text: '+初版' } }, popover);
  current.render();
  assert.deepEqual(listeners(), [1, 1]);
  popover.toggle(false);
  details.toggle(true);
  current.props.text = '+中间版';
  current.render();
  await vue.nextTick();
  assert.deepEqual(current.counts, { parses: 0, visited: 0 });
  assert.equal(current.frames.size, 0);

  current.props.text = '+首行\n+终版';
  current.props.sourceLine = { number: 2, text: '+终版' };
  popover.toggle(true);
  current.render();
  await vue.nextTick();
  assert.deepEqual(current.counts, { parses: 1, visited: 2 });
  assert.equal(current.frames.size, 1);
  previous.runFrame();
  current.runFrame();
  assert.deepEqual(previous.scrolls, []);
  assert.deepEqual(current.scrolls, [1]);
  current.scope.stop();
  assert.deepEqual(listeners(), [0, 0]);
});

test('紧凑摘要隐藏时移除一个文件，另一个文件保留浮层监听并延后解析', t => {
  const popover = disclosure('DIV');
  popover.toggle(true);
  const mountFile = text => {
    const file = disclosure('DETAILS', popover);
    const card = disclosure('DETAILS', file);
    file.toggle(true);
    card.toggle(true);
    const diff = fixture(t, { text, addQuote: () => true }, card);
    diff.render();
    return { file, card, diff };
  };
  const removed = mountFile('+删除的文件');
  const kept = mountFile('+保留的文件');
  const panels = [popover, removed.file, removed.card, kept.file, kept.card];
  const listeners = () => panels.map(panel => getEventListeners(panel, 'toggle').length);
  assert.deepEqual(listeners(), [2, 1, 1, 1, 1]);

  popover.toggle(false);
  removed.diff.scope.stop();
  assert.deepEqual(listeners(), [1, 0, 0, 1, 1]);
  const { diff } = kept;
  diff.render();
  const hidden = { ...diff.counts };
  for (const text of ['+中间版', '+保留的文件\n+新增内容']) {
    diff.props.text = text;
    diff.render();
  }
  assert.deepEqual(diff.counts, hidden);
  popover.toggle(true);
  assert.equal(lineButtons(diff.render()).length, 2);
  assert.equal(diff.counts.parses, 2);
  assert.equal(diff.app.rows.value.at(-1).text, '+新增内容');
  diff.scope.stop();
  assert.deepEqual(listeners(), [0, 0, 0, 0, 0]);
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

test('浮层关闭时撤回或恢复批注能力不遍历行，重展后内层明细同步按钮并保留意见', t => {
  const popover = disclosure('DIV');
  const details = disclosure('DETAILS', popover);
  popover.toggle(true);
  details.toggle(true);
  const calls = [];
  const f = fixture(t, {
    text: '@@ -7 +7 @@\n-old\n+new', addQuote(...args) { calls.push(args); return true; },
  }, details);
  const buttons = lineButtons(f.render());
  assert.equal(buttons.length, 2);
  buttons[0].props.onClick();
  f.app.comment.value = '暂不丢失';
  popover.toggle(false);
  assert.equal(lineButtons(f.render()).length, 0);
  f.props.addQuote = undefined;
  f.props.text = '@@ -6,2 +6,2 @@\n base\n-old\n+new';
  assert.equal(lineButtons(f.render()).length, 0);
  assert.deepEqual(f.counts, { parses: 1, visited: 6 });
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '暂不丢失');
  f.props.addQuote = (...args) => { calls.push(args); return true; };
  f.render();
  assert.deepEqual(f.counts, { parses: 1, visited: 6 });
  popover.toggle(true);
  assert.deepEqual(lineButtons(f.render()).map(button => button.props['aria-pressed']), [false, true, false]);
  assert.deepEqual(f.counts, { parses: 2, visited: 10 });
  f.app.add();
  assert.deepEqual(calls, [[7, '-old', true, '暂不丢失']]);
  assert.equal(f.app.line.value, undefined);
});

test('七位旧行号给整段留出宽度，长行只读和可批注时保持原文，换版后跟随新行号', t => {
  const old = '-' + '保留\t空白 '.repeat(200);
  const f = fixture(t, { text: '@@ -1000000 +4 @@\n' + old + '\n+new' });
  function check() {
    const nodes = allNodes(f.render());
    const output = nodes.find(node => node.type === 'pre');
    assert.equal(output.props.style['--line-digits'], '7ch');
    const removed = nodes.find(node => node.props?.class?.includes('diff-removed'));
    assert.equal(removed.props['data-line'], 1000000);
    assert.ok(removed.children.some(child => child.children === old + '\n'));
    assert.equal(tabStops(output).length, 1);
  }
  check();
  f.props.addQuote = () => false;
  check();
  assert.equal(lineButtons(f.render())[0].props['aria-label'], '批注原第 1000000 行');
  f.props.text = '+短行';
  assert.equal(allNodes(f.render()).find(node => node.type === 'pre').props.style['--line-digits'], '1ch');
});

test('长行浮层重开后取消批注，回焦当前行且只有首行进入 Tab 顺序', async t => {
  const popover = disclosure('DIV');
  popover.toggle(true);
  const f = fixture(t, {
    text: '+首行\n+' + '长行内容'.repeat(128),
    addQuote: () => assert.fail('取消不应提交'),
  }, popover);
  const output = f.app.code.value.parentElement;
  f.render();
  output.scrollLeft = 180;
  popover.toggle(false);
  assert.deepEqual(tabStops(f.render()), []);
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  popover.toggle(true);
  const tree = f.render();
  const buttons = lineButtons(tree);
  assert.deepEqual(tabStops(tree), [buttons[0]]);
  assert.equal(output.scrollLeft, 180);

  buttons[1].props.onClick();
  await vue.nextTick();
  output.scrollLeft = 320;
  const cancel = allNodes(f.render()).find(node => node.type === 'button' && node.children === '取消');
  f.active.value = cancel;
  f.app.note.value = { contains: target => target === cancel };
  cancel.props.onClick();
  await vue.nextTick();
  f.runFrame();
  assert.deepEqual(f.focus, [1]);
  assert.deepEqual(f.scrolls, []);
  assert.equal(output.scrollLeft, 320);
  const after = f.render();
  assert.deepEqual(tabStops(after), [lineButtons(after)[0]]);
});

test('回看摘录遇到重复段落撤销迟到定位，唯一恢复才重新高亮并滚动', async t => {
  const block = '@@ -7 +7 @@\n-old\n+new';
  const f = fixture(t, { text: block, sourceLine: { number: 7, text: '-old' } });
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  f.props.text = block + '\n' + block;
  await vue.nextTick();
  f.runFrame();
  assert.deepEqual(f.scrolls, []);
  const nodes = allNodes(f.render());
  assert.equal(nodes.some(node => node.props?.class?.includes('quoted-line')), false);
  assert.equal(nodes.find(node => node.props?.role === 'status').children, '原行缺失或重复，草稿保留了摘录。');
  f.props.text = 'diff file\n' + block;
  await vue.nextTick();
  f.runFrame();
  assert.deepEqual(f.scrolls, [2]);
  assert.equal(allNodes(f.render()).filter(node => node.props?.class?.includes('quoted-line')).length, 1);
});

test('来源行收起时停止定位，隐藏换版和替换来源后只滚动到最新匹配行', async t => {
  const details = disclosure('DETAILS');
  details.toggle(true);
  const motion = { parentElement: details, hasAttribute: () => false, inert: false };
  const f = fixture(t, { text: '+甲\n+乙', sourceLine: { number: 2, text: '+乙' } }, motion);
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  motion.inert = true;
  f.runFrame();
  assert.deepEqual(f.scrolls, []);
  // 已跳过的定位帧与退场完成后的重挂不同，反向展开时仍是同一份明细。
  motion.inert = false;
  await vue.nextTick();
  const highlighted = allNodes(f.render()).filter(node => node.props?.class?.includes('quoted-line'));
  assert.deepEqual(highlighted.map(node => node.props['data-line']), [2]);
  f.props.sourceLine = { number: 1, text: '+甲' };
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  f.runFrame();
  assert.deepEqual(f.scrolls, [0]);
  details.toggle(false);
  await vue.nextTick();
  details.toggle(true);
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  details.toggle(false);
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  f.props.text = '+甲\n+乙\n+丙';
  f.props.sourceLine = { number: 3, text: '+丙' };
  f.render();
  await vue.nextTick();
  assert.equal(f.counts.parses, 1);
  assert.equal(f.frames.size, 0);
  details.toggle(true);
  await vue.nextTick();
  f.runFrame();
  assert.deepEqual(f.scrolls, [0, 2]);
});

test('同路径不同记录切换时，A 的迟到详情不影响 B 的定位、批注或提交', async t => {
  const panelA = disclosure('DETAILS');
  const panelB = disclosure('DETAILS');
  panelA.toggle(true);
  panelB.toggle(true);
  const callsA = [];
  const callsB = [];
  const a = fixture(t, {
    text: '@@ -1 +1 @@\n-old\n+A',
    sourceLine: { number: 1, text: '-old' },
    addQuote(...args) { callsA.push(args); return true; },
  }, panelA);
  const b = fixture(t, {
    text: '@@ -1 +1 @@\n-old\n+B',
    addQuote(...args) { callsB.push(args); return true; },
  }, panelB);
  a.render();
  b.render();
  await vue.nextTick();
  a.runFrame();
  assert.deepEqual(a.scrolls, [1]);
  assert.deepEqual(b.scrolls, []);

  const aButtons = lineButtons(a.render());
  aButtons[0].props.onClick();
  a.app.comment.value = 'A 旧意见';

  // App 按 item.id 保留两个 ItemView。切换来源只改变 sourceLine 归属。
  a.props.sourceLine = undefined;
  b.props.sourceLine = { number: 1, text: '-old' };
  a.props.text = '@@ -1 +1 @@\n-old\n+A迟到详情';
  a.render();
  b.render();
  await vue.nextTick();
  assert.equal(a.frames.size, 0);
  assert.equal(b.frames.size, 1);
  assert.equal(a.app.comment.value, 'A 旧意见');
  assert.equal(b.app.line.value, undefined);
  assert.equal(b.app.comment.value, '');
  b.runFrame();
  assert.deepEqual(a.scrolls, [1]);
  assert.deepEqual(b.scrolls, [1]);

  const bButtons = lineButtons(b.render());
  bButtons[0].props.onClick();
  b.app.comment.value = 'B 新意见';
  b.app.add();
  assert.deepEqual(callsA, []);
  assert.deepEqual(callsB, [[1, '-old', true, 'B 新意见']]);
});

const compiledItemView = compileView('ItemView');
const compiledSummary = compileView('FileChangeSummary');

function mountFileSummary(t, items, { compact = false, requestItem } = {}) {
  const document = { activeElement: null };
  const imports = {
    vue, './itemPresentation': presentation, './useConversationHistory': conversationHistory,
    './preview/filePreview': { previewFile }, '../../api': { threadUrl, requestItem },
    '@element-plus/icons-vue': { ArrowDown: 'arrow-down', CopyDocument: 'copy-icon', DocumentAdd: 'document-add' },
    './ActivityIcon.vue': { __esModule: true, default: 'activity-icon' },
    '../../components/CollapseMotion.vue': { __esModule: true, default: ({ open }, { slots }) => open ? slots.default() : null },
  };
  function load(code) {
    const module = { exports: {} };
    new Function('require', 'module', 'exports', 'window', 'document', code)(
      name => imports[name] ?? {}, module, module.exports, new EventTarget(), document,
    );
    return { __esModule: true, default: { ...module.exports.default, render: module.exports.render } };
  }
  imports['./FileDiff.vue'] = load(compiled);
  imports['./ItemView.vue'] = load(compiledItemView);
  const summary = load(compiledSummary).default;

  // 让 Vue 按摘要模板的键决定复用或卸载。模拟祖先浮层与重试时的焦点归属，不处理布局。
  const body = { children: [] };
  const popover = disclosure('DIV');
  const element = type => vue.markRaw(Object.assign(new EventTarget(), {
    type, props: {}, children: [], closest: () => null, querySelector: () => null,
    focus() { document.activeElement = this; },
    parentElement: compact && type === 'code' ? popover : null,
  }));
  function remove(node) {
    const siblings = node.parent.children;
    siblings.splice(siblings.indexOf(node), 1);
    node.parent = null;
  }
  const renderer = vue.createRenderer({
    querySelector: () => body, createElement: element,
    createText: () => element('text'), createComment: () => element('comment'),
    setText(node, text) { node.children = text; },
    setElementText(node, text) { node.children = text; },
    patchProp(node, name, _, value) { node.props[name] = value; },
    insert(node, parent, anchor) {
      if (node.parent) remove(node);
      node.parent = parent;
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node);
    },
    remove, parentNode: node => node.parent,
    nextSibling(node) {
      const siblings = node.parent.children;
      return siblings[siblings.indexOf(node) + 1] ?? null;
    },
  });
  const app = renderer.createApp(() => vue.h(summary, {
    items: items.value, compact, threadId: 'chat', turnId: 'live', theme: 'light',
  }));
  const quotes = [];
  app.provide(conversationHistory.quoteKey, (...args) => {
    quotes.push(args);
    // 首次拒收，让旧意见仍可重试，之后若有残留调用也会被记录。
    return quotes.length > 1;
  });
  const root = { children: [] };
  app.mount(root);
  t.after(() => app.unmount());
  return { root, body, document, popover, quotes };
}

async function mountCompactSummary(t, items, path, requestItem) {
  const { root, body, document, popover, quotes } = mountFileSummary(t, items, { compact: true, requestItem });
  const file = allNodes(body).find(node => node.type === 'summary' && node.props.title === path).parent;
  const panel = file.parent;
  async function toggleSummary(open) {
    const event = { target: panel, newState: open ? 'open' : 'closed' };
    if (!open) panel.props.onBeforetoggle(event);
    popover.toggle(open);
    panel.props.onToggle(event);
    await vue.nextTick();
  }
  await toggleSummary(true);
  file.props.onToggle({ target: { open: true } });
  await vue.nextTick();

  const commentInput = () => allNodes(body).find(node => node.type === 'input');
  async function selectOriginalLine() {
    const buttons = lineButtons(body);
    assert.equal(buttons.length, 2);
    buttons[0].props.onClick();
    await vue.nextTick();
    return commentInput();
  }
  async function annotate(input, comment) {
    input.value = comment;
    input.dispatchEvent(new Event('input'));
    await vue.nextTick();
    return allNodes(body).find(node => node.children === '加入草稿').props.onClick;
  }
  return { root, body, document, quotes, commentInput, selectOriginalLine, annotate, toggleSummary };
}

test('紧凑摘要同路径换编辑后，旧批注不能投给新条目，新引用只带当前记录和文件', async t => {
  const path = 'src/shared.ts';
  const edit = id => ({
    id, type: 'fileChange', status: 'completed',
    changes: [{ path: 'other/shared.ts', diff: '+另一文件' }, { path, diff: '@@ -7 +7 @@\n-old\n+new' }],
  });
  const items = vue.shallowRef([edit('first')]);
  const { quotes, commentInput, selectOriginalLine, annotate } = await mountCompactSummary(t, items, path);

  const first = await selectOriginalLine();
  assert.equal(first.value, '');
  const submitOld = await annotate(first, '旧意见');
  submitOld();
  await vue.nextTick();
  assert.deepEqual(quotes, [['chat', 'first', path + ' · 原第 7 行', '-old', '旧意见']]);
  assert.equal(commentInput().value, '旧意见');

  // 路径、行号和原文完全相同，只有记录 ID 改变。
  items.value = [edit('second')];
  await vue.nextTick();
  assert.equal(commentInput(), undefined);
  submitOld();
  assert.equal(quotes.length, 1);

  const second = await selectOriginalLine();
  assert.equal(second.value, '');
  const submitNew = await annotate(second, '新意见');
  submitNew();
  await vue.nextTick();
  assert.equal(quotes.length, 2);
  assert.deepEqual(quotes[1], ['chat', 'second', path + ' · 原第 7 行', '-old', '新意见']);
  assert.equal(commentInput(), undefined);
});

async function mountDeferredSummary(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const path = 'src/shared.ts';
  const summary = detailVersion => ({
    id: 'edit', type: 'fileChange', status: 'completed', detailsAvailable: true, detailVersion,
    changes: [{ path, kind: 'update', additions: 1, deletions: 1 }],
  });
  const detail = original => ({
    id: 'edit', type: 'fileChange', status: 'completed',
    changes: [{ path, kind: 'update', diff: '@@ -7 +7 @@\n-' + original + '\n+new' }],
  });
  const items = vue.shallowRef([summary('v1')]);
  const requests = [];
  const view = await mountCompactSummary(t, items, path, (...args) => {
    const request = Promise.withResolvers();
    requests.push({ args, ...request });
    return request.promise;
  });
  async function settle() {
    await Promise.resolve();
    await vue.nextTick();
  }
  return { ...view, path, items, summary, detail, requests, settle };
}

function summaryEnter(control, activate) {
  function prevented(options) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat: true }, options);
    control.props.onKeydown(event);
    return event.defaultPrevented;
  }
  assert.equal(prevented({ key: ' ' }), false);
  assert.equal(prevented({ isComposing: true }), false);
  assert.equal(prevented({ keyCode: 229 }), false);
  return async (repeat = false) => {
    // 原生控件仅在按键未被阻止时触发点击或切换。
    const blocked = prevented({ repeat });
    assert.equal(blocked, repeat, '只阻止长按产生的重复 Enter');
    if (!blocked) await activate();
    await vue.nextTick();
  };
}

test('紧凑浮层和文件标题按住 Enter 只切换一次，详情只读一次，批注不被重复按键卸载', async t => {
  const { root, body, path, requests, detail, settle, toggleSummary,
    selectOriginalLine, annotate, commentInput } = await mountDeferredSummary(t);
  const trigger = allNodes(root).find(node => node.props?.class === 'file-summary-compact');
  const title = allNodes(body).find(node => node.type === 'summary' && node.props.title === path);
  const expanded = () => allNodes(title.parent).some(node => node.props?.class === 'file-summary-details');
  const pressTrigger = summaryEnter(trigger, () => toggleSummary(!trigger.props['aria-expanded']));
  const pressTitle = summaryEnter(title, () => title.parent.props.onToggle({ target: { open: !expanded() } }));

  await pressTrigger();
  await pressTrigger(true);
  t.mock.timers.tick(0);
  assert.equal(trigger.props['aria-expanded'], false);
  assert.equal(requests.length, 0);
  await pressTrigger();
  await pressTrigger(true);
  assert.equal(trigger.props['aria-expanded'], true);
  await pressTitle();
  await pressTitle(true);
  assert.equal(expanded(), false);
  await pressTitle();
  t.mock.timers.tick(0);
  await pressTitle(true);
  assert.equal(expanded(), true);
  assert.equal(requests.length, 1);
  requests[0].resolve(detail('old'));
  await settle();
  const input = await selectOriginalLine();
  await annotate(input, '保留意见');
  title.focus();
  await pressTitle(true);
  t.mock.timers.tick(0);
  assert.equal(commentInput(), input);
  assert.equal(input.value, '保留意见');
  assert.deepEqual(requests.map(request => request.args), [['chat', 'edit', 'v1']]);
  await pressTitle();
  assert.equal(expanded(), false);
});

test('正文和浮层区分目录和文件名，保留完整路径，未知行数不冒充零', t => {
  const changes = [
    { path: 'C:\\work\\client\\index.ts', additions: 0, deletions: 1 },
    { path: '/work/server/index.ts' },
    { path: 'README.md', additions: 3, deletions: 0 },
  ];
  const items = vue.shallowRef([{ id: 'edit', type: 'fileChange', status: 'completed', changes }]);
  for (const compact of [false, true]) {
    const { root, body } = mountFileSummary(t, items, { compact });
    const nodes = allNodes(compact ? body : root);
    const titles = nodes.filter(node => node.type === 'summary');
    assert.deepEqual(titles.map(title => title.props.title), changes.map(change => change.path));
    assert.deepEqual(titles.map(title => {
      const label = allNodes(title).find(node => node.type === 'bdi');
      assert.equal(label.props.dir, 'ltr');
      assert.equal(label.parent.props.dir, 'rtl');
      const [directory, name] = label.children;
      assert.equal(name.type, 'strong');
      return [String(directory.children), name.children];
    }), [['client/', 'index.ts'], ['server/', 'index.ts'], ['', 'README.md']]);
    assert.equal(nodes.filter(node => node.children === '行数未知').length, 1);
    assert.deepEqual(nodes.filter(node => node.props?.class === 'lines-added').map(node => node.children), ['+0', '+3']);
    assert.equal(nodes.some(node => node.props?.class === 'file-summary-details'), false);
  }
});

test('正文文件列表按住 Enter 只展开或收起一次，点按仍可显示全部', async t => {
  const changes = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(path => ({ path }));
  const items = vue.shallowRef([{ id: 'edit', type: 'fileChange', status: 'completed', changes }]);
  const { root } = mountFileSummary(t, items);
  const more = allNodes(root).find(node => node.props?.class === 'file-summary-more');
  const count = () => allNodes(root).filter(node => node.type === 'details').length;
  const pressMore = summaryEnter(more, () => more.props.onClick());
  assert.equal(count(), 3);
  await pressMore();
  await pressMore(true);
  assert.equal(count(), 4);
  await pressMore();
  await pressMore(true);
  assert.equal(count(), 3);
  more.props.onClick();
  await vue.nextTick();
  assert.equal(count(), 4);
});

test('紧凑摘要关闭撤销排队读取，隐藏换版和旧回执不补读，重开只取最新版并保留同版失败', async t => {
  const { body, document, items, summary, detail, requests, settle, toggleSummary } = await mountDeferredSummary(t);
  const versions = () => requests.map(request => request.args[2]);
  await toggleSummary(false);
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), []);
  await toggleSummary(true);
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1']);

  await toggleSummary(false);
  items.value = [summary('v2')];
  await vue.nextTick();
  requests[0].resolve(detail('old'));
  await settle();
  t.mock.timers.tick(0);
  items.value = [summary('v3')];
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1']);
  await toggleSummary(true);
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1', 'v3']);

  await toggleSummary(false);
  requests[1].reject(new Error('详情暂不可读'));
  await settle();
  await toggleSummary(true);
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1', 'v3']);
  const retry = allNodes(body).find(node => node.type === 'button' && node.children === '重试');
  retry.focus();
  retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1', 'v3', 'v3']);
  assert.equal(document.activeElement?.type, 'summary', '重试按钮撤下前将焦点交给明细标题');
  await toggleSummary(false);
  requests[2].resolve(detail('current'));
  await settle();
  assert.equal(allNodes(body).some(node => node.type === 'span' && node.props.class?.includes('diff-line')), false);
  await toggleSummary(true);
  t.mock.timers.tick(0);
  assert.deepEqual(versions(), ['v1', 'v3', 'v3']);
  assert.equal(lineButtons(body).length, 2);
});

test('紧凑摘要同一编辑拒收批注后，同版保留选行，换版失败重试不能把旧意见投给同号更正行', async t => {
  const { body, quotes, commentInput, selectOriginalLine, annotate, toggleSummary,
    path, items, summary, detail, requests, settle } = await mountDeferredSummary(t);
  t.mock.timers.tick(0);
  requests[0].resolve(detail('old'));
  await settle();
  const originalInput = await selectOriginalLine();
  const submitOld = await annotate(originalInput, '旧意见');
  submitOld();
  assert.deepEqual(quotes, [['chat', 'edit', path + ' · 原第 7 行', '-old', '旧意见']]);
  function checkOldSubmit(stage) {
    submitOld();
    assert.equal(quotes.length, 1, stage + '时旧按钮不应再次调用引用入口');
  }

  await toggleSummary(false);
  items.value = [summary('v1')];
  await vue.nextTick();
  await toggleSummary(true);
  t.mock.timers.tick(0);
  assert.equal(requests.length, 1);
  assert.equal(commentInput().value, '旧意见');
  assert.deepEqual(lineButtons(body).map(button => button.props['aria-pressed']), [true, false]);

  const turn = { id: 'live', status: 'inProgress', items: items.value };
  const [updated] = mergeStreamUpdate([turn], {
    connection: 'live', updates: [{ turnId: turn.id, item: summary('v2') }],
  });
  items.value = updated.items;
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  checkOldSubmit('新版读取中');
  requests[1].reject(new Error('新版暂不可读'));
  await settle();
  checkOldSubmit('新版读取失败');
  allNodes(body).find(node => node.type === 'button' && node.children === '重试').props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  await vue.nextTick();
  checkOldSubmit('手动重试中');
  assert.deepEqual(requests.map(request => request.args), [
    ['chat', 'edit', 'v1'], ['chat', 'edit', 'v2'], ['chat', 'edit', 'v2'],
  ]);
  requests[2].resolve(detail('fix'));
  await settle();

  // 只约束旧引用失效与重新选行，不规定跨版本是否恢复未提交的文字。
  checkOldSubmit('新版就绪');
  assert.deepEqual(lineButtons(body).map(button => button.props['aria-pressed']), [false, false]);
  const correctedInput = await selectOriginalLine();
  const submitNew = await annotate(correctedInput, '更正意见');
  submitNew();
  await vue.nextTick();
  assert.equal(quotes.length, 2);
  assert.deepEqual(quotes[1], ['chat', 'edit', path + ' · 原第 7 行', '-fix', '更正意见']);
  assert.equal(commentInput(), undefined);
});

test('正文与审阅批注同一行，审阅取消、加入草稿并卸载后正文仍保留自己的意见', t => {
  const calls = [];
  const input = {
    text: '@@ -7 +7 @@\n-old\n+new',
    addQuote(...args) { calls.push(args); return true; },
  };
  function edit(view, comment) {
    lineButtons(view.render())[0].props.onClick();
    const nodes = allNodes(view.render());
    nodes.find(node => node.type === 'input').props['onUpdate:modelValue'](comment);
  }
  const body = fixture(t, { ...input });
  edit(body, '正文意见');
  const review = body.mount({ ...input, sourceLine: { number: 7, text: '-old' } });
  assert.equal(review.app.line.value, undefined);
  edit(review, '撤销这条');
  allNodes(review.render()).find(node => node.children === '取消').props.onClick();
  assert.deepEqual(calls, []);
  assert.equal(review.app.line.value, undefined);
  assert.equal(review.app.comment.value, '');
  assert.equal(body.app.comment.value, '正文意见');
  edit(review, '审阅意见');
  allNodes(review.render()).find(node => node.children === '加入草稿').props.onClick();
  assert.deepEqual(calls, [[7, '-old', true, '审阅意见']]);
  assert.equal(review.app.line.value, undefined);
  review.scope.stop();

  const tree = body.render();
  assert.deepEqual(lineButtons(tree).map(button => button.props['aria-pressed']), [true, false]);
  allNodes(tree).find(node => node.children === '加入草稿').props.onClick();
  assert.deepEqual(calls, [[7, '-old', true, '审阅意见'], [7, '-old', true, '正文意见']]);
});

test('大段差异在定位前收起又重展只滚动到最新摘录，离开后撤销待执行的滚动', async t => {
  const last = '+' + '末行内容'.repeat(128);
  const text = Array.from({ length: 1999 }, (_, i) => '+内容' + (i + 1)).concat(last).join('\n');
  const details = disclosure('DETAILS');
  details.toggle(true);
  const motion = { parentElement: details, hasAttribute: () => false, inert: false };
  const f = fixture(t, { text, sourceLine: { number: 1800, text: '+内容1800' } }, motion);
  const output = f.app.code.value.parentElement;
  const locate = t.mock.method(f.children[1999], 'scrollIntoView');
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  assert.deepEqual(f.scrolls, []);
  output.scrollLeft = 120;
  // 退场尚未完成时反向展开，外层 details 仍打开，不会触发 toggle。
  motion.inert = true;
  f.props.sourceLine = { number: 2000, text: last };
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  motion.inert = false;
  await vue.nextTick();
  assert.equal(output.scrollLeft, 120);
  // 定位帧执行前用户又横滑了一次。夹具只核对组件的写入和定位参数。
  output.scrollLeft = 240;
  f.runFrame();
  assert.deepEqual(f.scrolls, [1999]);
  assert.equal(f.frames.size, 0);
  const [options] = locate.mock.calls[0].arguments;
  assert.equal(options.block, 'center');
  assert.equal(options.inline ?? 'nearest', 'nearest');
  assert.equal(output.scrollLeft, 240);
  assert.deepEqual(tabStops(f.render()).map(node => node.props.class), ['diff-output']);
  f.props.sourceLine = { number: 2000, text: '+内容不同' };
  await vue.nextTick();
  assert.equal(f.app.sourceIndex.value, -1);
  assert.equal(f.frames.size, 0);
  f.props.sourceLine = { number: 1, text: '+内容1' };
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  f.props.sourceLine = undefined;
  await vue.nextTick();
  assert.equal(f.frames.size, 0);
  f.props.sourceLine = { number: 1, text: '+内容1' };
  await vue.nextTick();
  assert.equal(f.frames.size, 1);
  motion.inert = true;
  f.scope.stop();
  motion.inert = false;
  assert.equal(f.frames.size, 0);
  f.runFrame();
  assert.deepEqual(f.scrolls, [1999]);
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

test('选行回焦只在当前按钮仍持有焦点且面板可见时执行', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const f = fixture(t, { text: '@@ -1 +1 @@\n-old\n+new', addQuote: () => true }, panel);
  f.render();
  f.app.field.value = { focus() { f.active.value = this; f.focus.push('field'); } };
  const origin = f.children[1].querySelector('button');

  f.active.value = origin;
  lineButtons(f.render())[0].props.onClick();
  f.active.value = 'other-panel';
  await vue.nextTick();
  assert.deepEqual(f.focus, []);

  f.active.value = origin;
  lineButtons(f.render())[0].props.onClick();
  panel.toggle(false);
  await vue.nextTick();
  assert.deepEqual(f.focus, []);

  panel.toggle(true);
  f.active.value = origin;
  lineButtons(f.render())[0].props.onClick();
  await vue.nextTick();
  assert.deepEqual(f.focus, ['field']);
});

test('取消批注在焦点已外移或明细收起时不抢回行号按钮', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const f = fixture(t, { text: '@@ -1 +1 @@\n-old\n+new', addQuote: () => true }, panel);
  f.render();
  f.app.field.value = { focus() {} };
  f.app.note.value = { contains(target) { return target === f.app.field.value; } };
  f.app.select(1);
  f.active.value = 'other-panel';
  f.app.keys({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(f.focus, []);

  f.app.select(1);
  f.active.value = f.app.field.value;
  f.app.keys({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(f.focus, [1]);

  f.app.select(1);
  panel.inert = true;
  f.app.keys({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(f.focus, [1]);
});

test('收起或撤回批注能力后，Enter 和残留提交回调都保留原输入', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const calls = [];
  const f = fixture(t, {
    text: '@@ -1 +1 @@\n-old\n+new',
    addQuote(...args) { calls.push(args); return true; },
  }, panel);
  f.render();
  const button = lineButtons(f.render())[0];
  f.active.value = f.children[1].querySelector('button');
  f.app.field.value = { focus() { f.active.value = this; } };
  button.props.onClick();
  await vue.nextTick();
  assert.equal(f.active.value, f.app.field.value);
  f.app.comment.value = '保留原意见';
  const enter = { key: 'Enter', target: f.app.field.value, preventDefault() {}, stopPropagation() {} };

  panel.inert = true;
  f.app.keys(enter);
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '保留原意见');

  panel.inert = false;
  panel.toggle(false);
  f.app.keys(enter);
  button.props.onClick();
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '保留原意见');
  await vue.nextTick();

  panel.toggle(true);
  f.props.addQuote = undefined;
  f.app.keys(enter);
  f.app.add();
  assert.deepEqual(calls, []);
  assert.equal(f.app.comment.value, '保留原意见');
});

test('行批注放行组合输入和 229 的 Enter 与 Escape，普通回车提交、退出键取消并阻止冒泡', t => {
  const calls = [];
  const { app, render } = fixture(t, {
    text: '+新行',
    addQuote(...args) { calls.push(args); return false; },
  });
  lineButtons(render())[0].props.onClick();
  const nodes = allNodes(render());
  const note = nodes.find(node => node.props?.class === 'line-note');
  app.field.value = { focus() {} };
  nodes.find(node => node.type === 'input').props['onUpdate:modelValue']('保留意见');
  let prevented = 0, stopped = 0;
  const press = (key, flags) => note.props.onKeydown({
    key, ...flags, target: app.field.value,
    preventDefault() { prevented++; }, stopPropagation() { stopped++; },
  });
  for (const flags of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
    press('Enter', flags);
    press('Enter', { ...flags, repeat: true });
    press('Escape', flags);
    assert.deepEqual(calls, []);
    assert.equal(app.line.value.text, '+新行');
    assert.equal(app.comment.value, '保留意见');
    assert.deepEqual([prevented, stopped], [0, 0]);
  }
  press('Enter', { repeat: true });
  assert.deepEqual(calls, []);
  assert.deepEqual([prevented, stopped], [1, 1]);
  press('Enter');
  assert.deepEqual(calls, [[1, '+新行', false, '保留意见']]);
  assert.deepEqual([prevented, stopped], [2, 2]);
  assert.equal(app.comment.value, '保留意见');
  press('Escape');
  assert.deepEqual([prevented, stopped], [3, 3]);
  assert.equal(calls.length, 1);
  assert.equal(app.line.value, undefined);
  assert.equal(app.comment.value, '');
});

test('选行及加入草稿失败后按住 Enter 均保留批注，松开再按才提交原行和意见', async t => {
  const calls = [];
  const original = '-  ' + '长行'.repeat(200);
  const { app, active, children, focus: focusLog, render } = fixture(t, { text: '@@ -37 +16 @@\n' + original + '\n+替换',
    addQuote(...args) { calls.push(args); return calls.length > 1; } });
  app.field.value = { focus() { active.value = this; focusLog.push('field'); } };
  active.value = children[1].querySelector('button');
  lineButtons(render())[0].props.onClick();
  await vue.nextTick();
  assert.equal(active.value, app.field.value);
  const enter = { key: 'Enter', target: app.field.value, preventDefault() {}, stopPropagation() {} };
  app.keys({ ...enter, repeat: true });
  assert.deepEqual(calls, [], '行号上的回车移入输入框后不能提交尚未编辑的摘录');
  assert.equal(app.line.value.text, original);
  app.comment.value = '  保留缩进  ';
  app.keys(enter);
  await vue.nextTick();
  app.keys({ ...enter, repeat: true });
  const quote = [37, original, true, '保留缩进'];
  assert.deepEqual(calls, [quote], '失败后按住 Enter 不自动重试');
  assert.equal(active.value, app.field.value);
  assert.deepEqual(focusLog, ['field']);
  assert.equal(app.comment.value, '  保留缩进  ');
  assert.equal(app.line.value.text, original);
  app.keys(enter);
  assert.deepEqual(calls, [quote, quote]);
  assert.equal(app.comment.value, '');
  assert.equal(app.line.value, undefined);
});

test('拒收后保留批注并返回原行，换版后回到唯一匹配的删除行，重试成功再清除', async t => {
  const calls = [];
  const f = fixture(t, {
    text: '@@ -7 +7 @@\n-old\n+new',
    addQuote(...args) { calls.push(args); return calls.length > 1; },
    onDraftChange(draft) {
      f.props.draft = draft;
      f.props.sourceLine = draft && { number: draft.number, text: draft.text };
    },
  });
  lineButtons(f.render())[0].props.onClick();
  await vue.nextTick();
  f.app.field.value = { focus() {} };
  f.active.value = f.app.field.value;
  f.app.note.value = { contains: target => target === f.app.field.value };
  f.runFrame();
  assert.deepEqual(f.scrolls, [], '同步选中行时不把正在输入的批注框滚出视野');
  f.render();
  const visited = f.counts.visited;
  f.app.comment.value = '核对原值';
  await vue.nextTick();
  f.render();
  assert.equal(f.counts.visited, visited, '仅变更意见时不重新渲染差异列表');
  assert.equal(f.frames.size, 0);
  f.app.add();
  const getNote = () => allNodes(f.render()).find(node => node.props?.class === 'line-note');
  const back = () => allNodes(getNote()).find(node => node.children === '回到原第 7 行');
  assert.ok(allNodes(getNote()).some(node => node.props?.role === 'alert'));
  back().props.onClick();
  assert.deepEqual(f.focus, [1]);
  assert.equal(f.props.draft.comment, '核对原值');
  f.props.text = '@@ -7 +7 @@\n-other\n+new';
  await vue.nextTick();
  assert.equal(back().props.disabled, true);
  assert.equal(allNodes(f.render()).filter(node => node.props?.role === 'status').length, 1);
  f.props.text = '@@ -6,2 +6,2 @@\n base\n-old\n+new';
  await vue.nextTick();
  assert.equal(back().props.disabled, false);
  back().props.onClick();
  assert.deepEqual(f.focus, [1, 2]);
  assert.equal(f.app.comment.value, '核对原值');
  f.app.add();
  await vue.nextTick();
  const quote = [7, '-old', true, '核对原值'];
  assert.deepEqual(calls, [quote, quote]);
  assert.equal(getNote(), undefined);
  assert.equal(f.props.draft, undefined);
});

test('受控审阅批注在加入失败后关闭重开仍保留，换版禁用，取消或成功只清对应草稿', async t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const calls = [];
  let draft;
  const f = fixture(t, {
    text: '@@ -7 +7 @@\n-old\n+new',
    draft,
    onDraftChange(value) { draft = value; f.props.draft = value; },
    addQuote(...args) { calls.push(args); return false; },
  }, panel);
  const buttons = lineButtons(f.render());
  buttons[0].props.onClick();
  f.app.comment.value = '保留这条意见';
  await vue.nextTick();
  assert.deepEqual(draft, { number: 7, text: '-old', removed: true, comment: '保留这条意见' });

  panel.toggle(false);
  panel.toggle(true);
  await vue.nextTick();
  assert.equal(f.app.line.value.text, '-old');
  assert.equal(f.app.comment.value, '保留这条意见');

  f.props.text = '@@ -8 +8 @@\n-other\n+new';
  f.render();
  await vue.nextTick();
  assert.equal(f.app.selectedIndex.value, -1, '换版失配时不误加旧行');
  f.app.add();
  assert.deepEqual(calls, []);

  f.props.text = '@@ -7 +7 @@\n-old\n+new';
  panel.toggle(false);
  panel.toggle(true);
  f.props.addQuote = (...args) => { calls.push(args); return true; };
  await vue.nextTick();
  f.app.add();
  assert.deepEqual(calls, [[7, '-old', true, '保留这条意见']]);
  assert.equal(draft, undefined, '成功后清理父级审阅草稿');
  f.app.add();
  assert.equal(calls.length, 1, '成功后重复点击不重复加入');

  f.props.draft = { number: 7, text: '-old', removed: true, comment: '取消这条意见' };
  await vue.nextTick();
  f.app.cancel();
  assert.equal(draft, undefined, '取消后清理父级审阅草稿');
});

test('批注按钮只放行首次 Enter 的默认点击，取消回焦不重开，成功后旧回调不重复加入', t => {
  const calls = [];
  const { app, render, active, children } = fixture(t, {
    text: '@@ -1 +1 @@\n-old\n+new',
    addQuote(...args) { calls.push(args); return true; },
  });
  app.field.value = { focus() {} };
  function heldEnter(container, target) {
    let prevented = false, stopped = false;
    container.props.onKeydown({
      key: 'Enter', repeat: true, target,
      preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
    });
    assert.ok(prevented && stopped, '长按不能触发默认点击或冒泡');
  }
  function enterOnButton(label) {
    lineButtons(render())[0].props.onClick();
    app.comment.value = '只提交一次';
    const nodes = allNodes(render());
    const note = nodes.find(node => node.props?.class === 'line-note');
    const button = nodes.find(node => node.type === 'button' && node.children === label);
    heldEnter(note, button);
    note.props.onKeydown({
      key: 'Enter', target: button,
      preventDefault() { assert.fail('不能拦截按钮点击'); },
      stopPropagation() { assert.fail('不能截断按钮按键'); },
    });
    assert.deepEqual(calls, []);
    assert.equal(app.comment.value, '只提交一次');
    return button.props;
  }

  const cancel = enterOnButton('取消');
  cancel.onClick();
  assert.equal(active.value, children[1].querySelector('button'));
  heldEnter(allNodes(render()).find(node => node.type === 'code'), active.value);
  assert.deepEqual(calls, []);
  assert.equal(app.line.value, undefined);

  const submit = enterOnButton('加入草稿');
  assert.equal(submit.disabled, false);
  submit.onClick();
  const quote = [1, '-old', true, '只提交一次'];
  assert.deepEqual(calls, [quote]);
  submit.onClick();
  assert.deepEqual(calls, [quote]);
  assert.equal(app.line.value, undefined);
});

test('换版后跟随同号删增中的原行，回看仍独立定位新增行', async t => {
  const calls = [];
  const { app, props, render } = fixture(t, {
    text: '@@ -23,2 +23,2 @@\n-a\n-x\n+b\n+x', sourceLine: { number: 24, text: '+x' },
    addQuote(...args) { calls.push(args); return true; },
  });
  app.select(2);
  app.comment.value = '只改删除行';
  function checkSource(missing) {
    const tree = render();
    const nodes = allNodes(tree);
    const highlighted = nodes.filter(node => node.props?.class?.includes('quoted-line'));
    const labels = highlighted.map(row => lineButtons(row)[0].props['aria-label']);
    assert.deepEqual(labels, missing ? [] : ['批注第 24 行']);
    const status = nodes.find(node => node.props?.role === 'status');
    assert.equal(status?.children, missing ? '原行缺失或重复，草稿保留了摘录。' : undefined);
    assert.deepEqual(lineButtons(tree).map(button => button.props['aria-pressed']), [true, false]);
  }

  const updated = '@@ -24 +24 @@\n-x\n+x';
  props.text = updated;
  await vue.nextTick();
  assert.equal(app.sourceIndex.value, 2);
  assert.equal(app.selectedIndex.value, 1);
  checkSource(false);
  props.text = '@@ -24 +24 @@\n-x\n+changed';
  await vue.nextTick();
  checkSource(true);
  props.text = updated;
  await vue.nextTick();
  checkSource(false);
  app.add();
  assert.deepEqual(calls, [[24, '-x', true, '只改删除行']]);
});

test('原行消失或重复时保留输入并拦住按钮和 Enter，唯一恢复后可重试', async t => {
  const calls = [];
  const original = '@@ -7 +7 @@\n-old\n+new';
  const { app, props, render } = fixture(t, {
    text: original, addQuote(...args) { calls.push(args); return calls.length > 1; },
  });
  app.field.value = { focus() {} };
  lineButtons(render())[0].props.onClick();
  app.comment.value = '  保留意见  ';
  const enter = { key: 'Enter', target: app.field.value, preventDefault() {}, stopPropagation() {} };
  function checkNote(unmatched) {
    const tree = render();
    const nodes = allNodes(tree);
    const submit = nodes.find(node => node.type === 'button' && node.children === '加入草稿');
    assert.equal(submit.props.disabled, unmatched);
    const status = nodes.find(node => node.props?.role === 'status');
    assert.equal(status?.children, unmatched ? '原行缺失或重复，批注已保留。可重新选择行号。' : undefined);
    const pressed = lineButtons(tree).filter(button => button.props['aria-pressed']);
    assert.deepEqual(pressed.map(button => button.props['aria-label']), unmatched ? [] : ['批注原第 7 行']);
    return submit.props;
  }

  const originalSubmit = checkNote(false);
  for (const text of [
    'update', '@@ -7 +7 @@\n-other\n+new', '@@ -7 +7 @@\n-old \n+new',
    '@@ -8 +8 @@\n-old\n+new', original + '\n' + original,
  ]) {
    props.text = text;
    await vue.nextTick();
    assert.equal(app.selectedIndex.value, -1);
    checkNote(true);
    originalSubmit.onClick();
    app.keys(enter);
    assert.deepEqual(calls, []);
    assert.equal(app.line.value.number, 7);
    assert.equal(app.line.value.text, '-old');
    assert.equal(app.comment.value, '  保留意见  ');
  }
  props.text = '@@ -6,2 +6,2 @@\n base\n-old\n+new';
  await vue.nextTick();
  assert.equal(app.selectedIndex.value, 2);
  checkNote(false);
  app.keys(enter);
  assert.deepEqual(calls, [[7, '-old', true, '保留意见']]);
  assert.equal(app.comment.value, '  保留意见  ');
  checkNote(false).onClick();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(app.line.value, undefined);
  assert.equal(app.comment.value, '');
  assert.ok(!allNodes(render()).some(node => node.props?.class === 'line-note'));
});

test('多段同文按行号定位，Escape 回到换位后的按钮，原行或批注能力消失时回到差异容器', async t => {
  const { app, props, focus, render } = fixture(t, {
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
  lineButtons(render())[0].props.onClick();
  props.addQuote = undefined;
  await vue.nextTick();
  assert.equal(app.selectedIndex.value, 1);
  assert.equal(lineButtons(render()).length, 0);
  app.keys(escape);
  assert.deepEqual(focus, [1, 'diff', 'diff']);
});

test('批注能力恢复后主动改选行号沿用输入，旧行恢复时不会抢回批注', async t => {
  const calls = [];
  const { app, props, render } = fixture(t, {
    text: '+旧行', addQuote: () => assert.fail('不能调用已撤回的批注回调'),
  });
  app.field.value = { focus() {} };
  let tree = render();
  assert.deepEqual(tabStops(tree).map(node => node.props.class), ['line-quote']);
  lineButtons(tree)[0].props.onClick();
  app.comment.value = '确认新行';
  props.addQuote = undefined;
  tree = render();
  assert.equal(lineButtons(tree).length, 0);
  assert.deepEqual(tabStops(tree).map(node => node.props.class), ['diff-output']);
  app.keys({ key: 'Enter', target: app.field.value, preventDefault() {}, stopPropagation() {} });
  assert.equal(app.line.value.text, '+旧行');
  assert.equal(app.comment.value, '确认新行');
  props.text = '+替代行\n+新行';
  props.addQuote = (...args) => { calls.push(args); return true; };
  await vue.nextTick();
  tree = render();
  const buttons = lineButtons(tree);
  assert.equal(buttons.length, 2);
  assert.deepEqual(tabStops(tree).map(node => node.props.class), ['line-quote']);
  assert.equal(buttons.filter(button => Number(button.props.tabindex) === 0).length, 1);
  assert.equal(app.selectedIndex.value, -1);
  buttons[1].props.onClick();
  props.text = '+旧行\n+新行';
  await vue.nextTick();
  tree = render();
  assert.deepEqual(lineButtons(tree).map(button => button.props['aria-pressed']), [false, true]);
  assert.deepEqual(tabStops(tree).map(node => node.props.class), ['line-quote']);
  assert.deepEqual(calls, []);
  app.add();
  assert.deepEqual(calls, [[2, '+新行', false, '确认新行']]);
});

test('可批注差异没有行号时 Tab 进入滚动区，换版和重开后只保留当前入口', t => {
  const panel = disclosure('DETAILS');
  panel.toggle(true);
  const header = '+++ b/' + '长路径/'.repeat(64) + '文件\n@@ -7 +8 @@';
  const f = fixture(t, { text: header, addQuote: () => true }, panel);
  let tree = f.render();
  assert.equal(lineButtons(tree).length, 0);
  assert.deepEqual(tabStops(tree).map(node => node.props.class), ['diff-output']);

  f.props.text = header + '\n-old\n+new';
  tree = f.render();
  assert.deepEqual(tabStops(tree), [lineButtons(tree)[0]]);
  f.props.text = 'update';
  assert.deepEqual(tabStops(f.render()).map(node => node.props.class), ['diff-output']);

  panel.toggle(false);
  assert.deepEqual(tabStops(f.render()), []);
  f.props.text = '+首行\n+第二行';
  panel.toggle(true);
  tree = f.render();
  assert.deepEqual(tabStops(tree), [lineButtons(tree)[0]]);

  panel.toggle(false);
  assert.deepEqual(tabStops(f.render()), []);
  f.props.addQuote = undefined;
  panel.toggle(true);
  assert.deepEqual(tabStops(f.render()).map(node => node.props.class), ['diff-output']);
});

test('实际模板在大文件头尾跨无行号段头与多段导航，只有一个可达 Tab 入口', t => {
  const head = Array.from({ length: 1024 }, (_, index) => '+头' + (index + 1));
  const tail = Array.from({ length: 1024 }, (_, index) => '+尾' + (index + 1));
  const text = [
    '@@ -1 +1 @@', ...head,
    '\\ No newline at end of file',
    '@@ -5000 +7000 @@', ' context', '-old', '+new',
    '\\ No newline at end of file',
    '@@ -9000 +11000 @@', ...tail,
  ].join('\n');
  const f = fixture(t, { text, addQuote: () => true });
  const tree = f.render();
  const buttons = lineButtons(tree);
  assert.equal(buttons.length, 2051);
  assert.equal(buttons[0].props['data-line'], 1);
  assert.equal(buttons.at(-1).props['data-line'], 12023);
  assert.equal(buttons.filter(button => Number(button.props.tabindex) === 0).length, 1);
  assert.equal(buttons[0].props.tabindex, 0);
  assert(buttons.slice(1).every(button => Number(button.props.tabindex) === -1));
  assert.deepEqual(tabStops(tree), [buttons[0]]);

  const code = allNodes(tree).find(node => node.type === 'code');
  assert.equal(typeof code?.props?.onKeydown, 'function');
  const rowIndex = (number, rowText) => f.app.rows.value.findIndex(row => row.number === number && row.text === rowText);
  const headFirst = rowIndex(1, '+头1');
  const headSecond = rowIndex(2, '+头2');
  const headLast = rowIndex(1024, '+头1024');
  const context = rowIndex(7000, ' context');
  const removed = rowIndex(5001, '-old');
  const added = rowIndex(7001, '+new');
  const tailFirst = rowIndex(11000, '+尾1');
  const tailLast = rowIndex(12023, '+尾1024');
  const press = (index, key) => {
    const event = {
      key, target: f.children[index].querySelector('button'), defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    code.props.onKeydown(event);
    return event.defaultPrevented;
  };
  for (const key of ['ArrowLeft', 'ArrowRight', 'PageDown', 'Enter']) {
    assert.equal(press(headFirst, key), false, key);
  }
  // 正文根据 defaultPrevented 区分行号导航和阅读滚动，首尾也不能漏掉。
  assert.equal(press(headFirst, 'ArrowUp'), true);
  for (const index of [headFirst, headLast, context, removed, added]) {
    assert.equal(press(index, 'ArrowDown'), true);
  }
  assert.equal(press(tailFirst, 'ArrowUp'), true);
  assert.equal(press(tailLast, 'ArrowDown'), true);
  assert.deepEqual(f.focus, [headSecond, context, removed, added, tailFirst, added]);
});
