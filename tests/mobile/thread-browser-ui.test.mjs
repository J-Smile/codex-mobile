import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { navigationMessages } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/threads/ThreadBrowser.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'thread-browser-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const entries = (count = 500) => Array.from({ length: count }, (_, index) => ({ id: 'chat-' + index, title: '聊天 ' + index }));

class RowFocusEvent extends Event {}

function rowButton(index) {
  return Object.assign(new EventTarget(), {
    isConnected: true,
    dataset: { rowIndex: String(index) },
    focus() {
      document.activeElement = this;
      this.dispatchEvent(new RowFocusEvent('focus'));
    },
  });
}

function fixture(t, overrides = {}) {
  const previous = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { body: {}, activeElement: null });
  const catalog = { visiblePinIndex: thread => thread.pinnedIndex, threads: vue.shallowRef(entries()), statuses: vue.shallowRef(), attentionIds: vue.shallowRef(),
    nextCursor: vue.ref('next'), loading: vue.ref(false), error: vue.ref(''), stale: vue.ref(false), pending: vue.ref(), position: vue.ref(0), resetVersion: vue.ref(0),
    load() { loaded++; }, refresh() { refreshed++; }, setBrowsing() {}, applyPending() {} };
  let loaded = 0, refreshed = 0;
  const emitted = [];
  let resize;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'ResizeObserver', 'FocusEvent', 'window', 'matchMedia', compiled)(name => name === 'vue'
    ? { ...vue, onMounted() {}, onBeforeUnmount() {} } : name === './useThreadCatalog' ? { threadActive: () => false, relativeTime: () => '' } : {},
  module, module.exports, class { constructor(callback) { resize = callback; } observe() {} disconnect() {} }, RowFocusEvent, { innerWidth: 1280, innerHeight: 900 }, () => ({ matches: false }));
  const scope = vue.effectScope();
  const componentProps = vue.shallowReactive({ catalog, active: true, projects: [], ...overrides });
  const app = scope.run(() => module.exports.default.setup(componentProps, { expose() {}, emit: (...args) => emitted.push(args) }));
  const element = { scrollTop: 0, clientHeight: 520, get scrollHeight() { return app.rows.value.length * app.rowHeight.value; }, contains() { return false; } };
  app.list.value = element;
  t.after(() => { scope.stop(); globalThis.document = previous; });
  return { app, props: componentProps, catalog, element, emitted, loaded: () => loaded, refreshed: () => refreshed, resize: () => resize?.() };
}

test('500条聊天只渲染可见窗口，手动靠近末尾才补页', async t => {
  const f = fixture(t); await vue.nextTick();
  assert.ok(f.app.visibleRows.value.length <= 15);
  assert.equal(f.loaded(), 0);
  f.element.scrollTop = 31_450;
  f.catalog.retrying = true; f.app.onScroll();
  assert.equal(f.loaded(), 0, '自动补页不能中断目录的重试');
  f.catalog.retrying = false; f.app.onScroll();
  assert.ok(f.app.start.value > 450); assert.ok(f.app.visibleRows.value.length <= 20);
  assert.equal(f.loaded(), 1);
  f.props.active = false; f.app.onScroll(); assert.equal(f.loaded(), 1);
});

test('大目录只读取一次置顶序号，折叠复用分组，搜索与归档沿用目录顺序', async t => {
  const f = fixture(t);
  let reads = 0;
  const threads = entries(5000).map((thread, index) => ({
    ...thread,
    get pinnedIndex() {
      reads++;
      if (index === 4100) return 0;
      if (index === 42) return 1;
    },
  }));
  f.catalog.threads.value = threads;
  await vue.nextTick();
  assert.deepEqual(f.app.rows.value.slice(0, 4), [null, threads[4100], threads[42], threads[0]]);
  assert.equal(f.app.rows.value.length, threads.length + 1);
  assert.equal(reads, threads.length);
  f.props.pinnedOpen = false;
  assert.equal(f.app.rows.value[43], threads[43], '移除置顶后其余聊天相对顺序不变');
  f.props.pinnedOpen = true;
  assert.equal(f.app.rows.value[1], threads[4100]);
  f.props.archived = true;
  assert.equal(f.app.rows.value, threads);
  f.props.archived = false;
  f.props.searchMode = true;
  assert.equal(f.app.rows.value, threads);
  assert.equal(reads, threads.length, '折叠、展开和切换范围无需重读置顶序号');
});

test('按项目分组只用已加载聊天，保留官方置顶顺序、同名项目和未分配项目', async t => {
  const projects = ['a', 'b'].map(projectId => ({ projectId, label: '同名', path: '/demo/' + projectId }));
  const f = fixture(t, { projects });
  f.catalog.nextCursor.value = null;
  const threads = ['b', 'a', 'b', null, 'a', 'a'].map((projectId, index) => ({
    id: 't' + index, projectId, title: '合成聊天 ' + index,
  }));
  threads[1].pinnedIndex = 1;
  threads[4].pinnedIndex = 0;
  f.catalog.threads.value = threads;
  await vue.nextTick();
  const order = () => f.app.rows.value.map(row => row === null ? '置顶' : row.id ?? row.projectId);
  assert.deepEqual(order(), ['置顶', 't4', 't1', 't0', 't2', 't3', 't5']);
  f.app.toggleGrouping();
  await vue.nextTick();
  assert.deepEqual(order(), ['置顶', 't4', 't1', 'b', 't0', 't2', '', 't3', 'a', 't5']);
  const groups = f.app.displayRows.value.filter(row => row.group).map(row => row.group);
  assert.deepEqual(groups.map(g => [g.name, g.path, g.count]), [
    ['置顶', undefined, 2], ['同名', '/demo/b', 2], ['未分配项目', undefined, 1], ['同名', '/demo/a', 1],
  ]);
  f.app.toggleGroup(groups[1].row);
  assert.deepEqual(order(), ['置顶', 't4', 't1', 'b', '', 't3', 'a', 't5']);
  f.props.project = projects[0];
  await vue.nextTick();
  assert.equal(f.app.grouped.value, false);
  assert.deepEqual(order(), ['置顶', 't4', 't1', 't0', 't2', 't3', 't5']);
  f.props.project = null;
  f.props.archived = true;
  assert.equal(f.app.canGroup.value, false);
  assert.equal(f.app.rows.value, threads);
  f.props.archived = false;
  f.props.searchMode = true;
  assert.equal(f.app.canGroup.value, false);
  assert.equal(f.app.rows.value, threads);
  assert.equal(f.loaded(), 0);
  assert.deepEqual(f.emitted, []);
});

test('项目和置顶折叠后只汇总已确认的运行和待处理，连接失败即撤回，恢复按本次结果展示', async t => {
  const f = fixture(t, { desktop: true, pinnedOpen: false });
  f.catalog.nextCursor.value = null;
  const rows = entries(5).map(row => ({ ...row, projectId: 'demo', status: 'active' }));
  rows[0].pinnedIndex = 0;
  f.catalog.threads.value = rows;
  f.catalog.statuses.value = new Map([
    ['chat-0', '待回答'], ['chat-1', '执行中'], ['chat-2', '待审批'], ['chat-3', '待回答'],
  ]);
  f.app.toggleGrouping();
  await vue.nextTick();
  const group = f.app.rows.value[1];
  assert.equal(f.app.displayRows.value[2].executing, true);
  assert.equal(f.app.displayRows.value[3].attention, '待审批');
  assert.equal(f.app.displayRows.value[4].attention, '待回答');
  assert.equal(f.app.displayRows.value[5].executing, false);
  f.app.toggleGroup(group);
  const counts = () => f.app.displayRows.value.map(({ group }) => [group.running, group.waiting]);
  assert.deepEqual(counts(), [[0, 1], [1, 2]]);
  f.catalog.statuses.value = undefined;
  f.catalog.error.value = '连接失败';
  await vue.nextTick();
  assert.deepEqual(counts(), [[0, 0], [0, 0]]);
  f.catalog.error.value = '';
  f.catalog.statuses.value = new Map([['chat-3', '执行中']]);
  assert.deepEqual(counts(), [[0, 0], [1, 0]]);
  f.app.toggleGroup(group);
  assert.equal(f.app.displayRows.value[4].executing, true);
  assert.equal(f.app.displayRows.value[4].attention, undefined);
  assert.deepEqual(f.emitted, []);
});

test('分组左右键进入和返回，收展不打开聊天，菜单键连按不重复管理，触屏保留整行', async t => {
  const f = fixture(t, { desktop: true });
  f.catalog.nextCursor.value = null;
  const threads = entries(3).map((row, i) => ({ ...row, projectId: i < 2 ? 'a' : 'b' }));
  f.catalog.threads.value = threads;
  f.app.toggleGrouping();
  await vue.nextTick();
  const buttons = Array.from({ length: 5 }, (_, index) => rowButton(index));
  f.element.querySelector = selector => buttons[Number(selector.match(/\d+/)[0])];
  async function key(index, key, options = {}) {
    const target = buttons[index];
    target.focus();
    f.app.resultKeys({ key, target, currentTarget: target, preventDefault() {}, ...options }, f.app.rows.value[index]);
    await vue.nextTick();
    return document.activeElement;
  }
  assert.equal(await key(0, 'ArrowRight'), buttons[1]);
  assert.equal(await key(2, 'ArrowLeft'), buttons[0]);
  assert.equal(await key(0, 'ArrowLeft'), buttons[0]);
  assert.equal(f.app.rows.value.length, 3);
  await key(0, 'ArrowRight', { repeat: true });
  await key(0, 'ArrowRight', { altKey: true });
  assert.equal(f.app.rows.value.length, 3);
  assert.equal(await key(0, 'ArrowDown'), buttons[1]);
  assert.equal(await key(0, 'ArrowRight'), buttons[0]);
  assert.equal(f.app.rows.value.length, 5);
  await key(0, 'ContextMenu');
  await key(1, 'ContextMenu', { repeat: true });
  assert.deepEqual(f.emitted, []);
  await key(1, 'ContextMenu');
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0][1], threads[0]);
  f.app.coarse.value = true;
  assert.equal(f.app.rowHeight.value, 46);
  f.props.desktop = false;
  assert.equal(f.app.rowHeight.value, 64);
});

test('向前面的项目补页保持原行位置，不因仍在底部连续加载，退出分组恢复最近活动书签', async t => {
  const f = fixture(t, { desktop: true });
  const threads = entries(12).map((row, index) => ({ ...row, projectId: index < 6 ? 'a' : 'b' }));
  f.element.clientHeight = 96;
  f.catalog.nextCursor.value = null;
  f.catalog.threads.value = threads;
  await vue.nextTick();
  const height = f.app.rowHeight.value;
  f.element.scrollTop = 4 * height;
  f.app.onScroll();
  f.app.toggleGrouping();
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 0);
  f.catalog.nextCursor.value = '下一页';
  f.element.scrollTop = 10 * height;
  f.app.onScroll();
  assert.equal(f.loaded(), 1);
  // 浏览器先将焦点行滚入视野，补页到达时 scroll 事件还在等待。
  const focused = rowButton(12);
  f.element.contains = target => target === focused;
  focused.focus();
  f.element.scrollTop = 11 * height;
  const anchor = f.app.rows.value[12];
  f.catalog.threads.value = [...threads, { id: 'extra-1', projectId: 'a' }, { id: 'extra-2', projectId: 'a' }];
  await vue.nextTick();
  await vue.nextTick();
  f.app.onScroll();
  assert.equal(f.element.scrollTop, 13 * height);
  assert.equal(f.app.rows.value[14], anchor);
  assert.equal(f.loaded(), 1);
  f.catalog.nextCursor.value = null;
  f.app.toggleGrouping();
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 4 * height);
  assert.equal(f.app.rows.value, f.catalog.threads.value);
});

test('列表深处预览和打开管理只读取渲染窗口内的聊天编号', async t => {
  const f = fixture(t, { desktop: true });
  let reads = 0;
  const threads = entries(5000).map(({ id, title }) => ({
    title,
    get id() { reads++; return id; },
  }));
  f.catalog.threads.value = threads;
  await vue.nextTick();
  const index = 4200;
  f.element.scrollTop = index * f.app.rowHeight.value;
  f.app.onScroll();
  f.app.preview.value = { id: 'chat-4200', top: 0, left: 0 };
  assert.equal(f.app.previewThread.value, threads[index]);
  f.app.manage(threads[index], { currentTarget: rowButton(index) });
  assert.equal(f.emitted[0][1], threads[index]);
  assert.ok(reads <= f.app.visibleRows.value.length, '不从目录开头扫描到第 4201 条');
});

test('键盘预览移出旧行不取消，同条提问更正时原位更新，实际滚动或切换目录时收起', async t => {
  const selectedId = 'chat-1';
  const history = text => [{ id: 'turn', items: [{ id: 'question', type: 'userMessage', content: [{ type: 'text', text }] }] }];
  const turns = vue.shallowRef(history('原提问'));
  const f = fixture(t, {
    desktop: true, selectedId,
    recentQuestion: id => id === selectedId ? navigationMessages(turns.value, false).at(-1)?.text : undefined,
  });
  const navigation = Object.assign(new EventTarget(), { scrollTop: 0 });
  f.element.parentElement = { closest: selector => selector === '.navigation-content' ? navigation : null };
  await vue.nextTick();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousRow = rowButton(0);
  const target = rowButton(1);
  target.matches = selector => selector === ':focus-visible' && document.activeElement === target;
  target.getBoundingClientRect = () => ({ right: 280, top: 64 });
  target.addEventListener('focus', event => f.app.schedulePreview(event, 'chat-1'));
  f.element.querySelector = () => target;
  async function moveFocus() {
    previousRow.focus();
    await f.app.focusRow(1);
    assert.equal(document.activeElement, target);
  }

  await moveFocus();
  f.app.leavePreview({ currentTarget: previousRow });
  f.app.onScroll();
  assert.equal(f.app.preview.value, undefined);
  t.mock.timers.tick(1000);
  assert.equal(f.app.previewThread.value?.id, selectedId, '移出旧行和同位置通知保留新行计时器');

  const preview = f.app.preview.value;
  const questions = [];
  t.after(vue.watch(f.app.latestQuestion, question => questions.push(question), { immediate: true }));
  turns.value = history('更正后的提问');
  f.catalog.threads.value = f.catalog.threads.value.with(1, { ...f.catalog.threads.value[1] });
  await vue.nextTick();
  assert.deepEqual(questions, ['原提问', '更正后的提问'], '上次阅读无需等待下一次预览');
  assert.equal(f.app.previewThread.value, f.catalog.threads.value[1]);
  assert.equal(document.activeElement, target);
  t.mock.timers.tick(1000);
  assert.equal(f.app.preview.value, preview, '同一条消息更正不重启预览');

  f.element.scrollTop = 8;
  f.app.onScroll();
  assert.equal(f.app.preview.value, undefined, '真实滚动收起已显示的预览');

  await moveFocus();
  f.element.scrollTop = 16;
  f.app.onScroll();
  t.mock.timers.tick(1000);
  assert.equal(f.app.preview.value, undefined, '真实滚动取消未显示的预览');

  await moveFocus();
  navigation.scrollTop = 24;
  navigation.dispatchEvent(new Event('scroll'));
  t.mock.timers.tick(1000);
  assert.equal(f.app.preview.value, undefined, '侧栏外层滚动取消等待中的预览');

  await moveFocus();
  navigation.dispatchEvent(new Event('scroll'));
  t.mock.timers.tick(1000);
  assert.equal(f.app.previewThread.value?.id, selectedId, '外层同位置通知保留新行预览');
  navigation.scrollTop = 0;
  navigation.dispatchEvent(new Event('scroll'));
  assert.equal(f.app.preview.value, undefined, '只有外层滚动也收起已显示的预览');
  assert.equal(document.activeElement, target);
  assert.equal(f.catalog.position.value, 16);
  assert.equal(f.loaded(), 0);

  await moveFocus();
  f.catalog.resetVersion.value++;
  await vue.nextTick();
  t.mock.timers.tick(1000);
  assert.equal(f.app.preview.value, undefined, '目录切换时旧按钮即使仍连接也不再预览');
});

test('返回普通列表保留中段位置，按新提示打开待回答聊天而不应用待定排序', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  const threads = f.catalog.threads.value;
  const index = 250;
  const top = index * f.app.rowHeight.value;
  f.element.scrollTop = top;
  f.app.onScroll();
  f.catalog.statuses.value = new Map([[threads[index].id, '待回答']]);
  const offset = index - f.app.start.value;
  assert.equal(f.app.displayRows.value[offset].attention, '待回答');

  f.props.active = false;
  f.props.selectedId = threads[index + 2].id;
  await vue.nextTick();
  f.element.scrollTop = 0;
  // 目录保留浏览顺序，最新快照中待回答的聊天已排到最前。
  const waiting = { ...threads[index + 1], title: '需要确认的新问题' };
  const current = threads.slice();
  current[index + 1] = waiting;
  f.catalog.threads.value = current;
  f.catalog.statuses.value = new Map([[waiting.id, '待回答']]);
  f.catalog.pending.value = { threads: [waiting, ...current.filter(thread => thread !== waiting)] };
  f.catalog.applyPending = () => assert.fail('返回列表不能自动应用新顺序');
  await vue.nextTick();
  f.props.active = true;
  await vue.nextTick();
  await vue.nextTick();

  assert.equal(f.element.scrollTop, top);
  assert.equal(f.app.showUpdate.value, true);
  const rows = f.app.displayRows.value;
  assert.equal(rows[offset].thread.id, threads[index].id);
  assert.equal(rows[offset].attention, undefined);
  assert.equal(rows[offset + 1].attention, '待回答');
  assert.deepEqual(f.emitted, []);
  f.app.select(rows[offset + 1].thread);
  assert.deepEqual(f.emitted, [['select', waiting]]);
});

test('Tab 滚到补页重试后先停用再收到滚动通知，返回保留位置且不自动重试', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  const height = f.element.clientHeight;
  const retryTop = f.element.scrollHeight - height;
  const previousTop = retryTop - 134;
  f.element.scrollTop = previousTop;
  f.app.onScroll();
  assert.equal(f.loaded(), 1);
  f.catalog.error.value = '补页失败';
  await vue.nextTick();
  assert.equal(f.catalog.position.value, previousTop);

  // 首次 Tab 滚到错误区，通知还没到就打开搜索。再次打开时列表已隐藏，读到的高度和位置都为零。
  for (const [clientHeight, scrollTop] of [[height, retryTop], [0, 0]]) {
    f.element.clientHeight = clientHeight;
    f.element.scrollTop = scrollTop;
    f.props.active = false;
    await vue.nextTick();
    assert.equal(f.catalog.position.value, retryTop, clientHeight ? '停用前保存实际位置' : '隐藏时不覆盖上次位置');

    f.element.scrollTop = 0;
    f.app.onScroll();
    f.element.clientHeight = height;
    f.props.active = true;
    await vue.nextTick();
    await vue.nextTick();
    assert.equal(f.element.scrollTop, retryTop, '迟到的滚动通知不改变返回位置');
    assert.equal(f.loaded(), 1, '返回底部仍等待手动重试');
  }
});

test('应用更新回顶后立即核对浏览状态，不等待下一次滚动事件', async t => {
  const f = fixture(t);
  let browsing;
  f.catalog.setBrowsing = value => { browsing = value; };
  await vue.nextTick();
  f.element.scrollTop = 128;
  f.app.onScroll();
  assert.equal(browsing, true);
  f.catalog.position.value = 0;
  f.catalog.resetVersion.value++;
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 0);
  assert.equal(browsing, false);
  f.element.contains = target => target === document.activeElement;
  document.activeElement = {};
  f.catalog.resetVersion.value++;
  await vue.nextTick();
  assert.equal(browsing, true, '键盘仍在列表内时保留位置保护');
});

test('键盘应用更新后只接回随按钮卸载丢失的焦点', async t => {
  const f = fixture(t, { archived: true });
  const button = {};
  const label = vue.markRaw({ focus(options) {
    assert.equal(options.preventScroll, true);
    document.activeElement = this;
  } });
  f.app.catalogStatus.value = label;
  const filter = {};
  for (const target of [document.body, filter]) {
    document.activeElement = button;
    const applied = f.app.applyUpdate({ currentTarget: button, detail: 0 });
    document.activeElement = target;
    await applied;
    assert.equal(document.activeElement, target === document.body ? label : filter);
  }
});

test('置顶与普通列表只显示一次，折叠不删除真实聊天数据', async t => {
  const f = fixture(t); f.catalog.threads.value = [{ id: 'pin', title: '置顶', pinnedIndex: 1 }, ...entries(3)]; await vue.nextTick();
  assert.equal(f.app.rows.value.filter(row => row?.id === 'pin').length, 1);
  assert.equal(f.app.rows.value[0], null);
  f.props.pinnedOpen = false; await vue.nextTick();
  assert.equal(f.app.rows.value.some(row => row?.id === 'pin'), false);
  assert.equal(f.catalog.threads.value.length, 4);
  f.props.searchMode = true; await vue.nextTick();
  assert.equal(f.app.rows.value, f.catalog.threads.value);
});

test('首屏收起 47 条置顶后剩 3 条普通聊天，补一页并保留标题焦点', async t => {
  const f = fixture(t, { desktop: true });
  const threads = entries(100).map((thread, index) => index < 47 ? { ...thread, pinnedIndex: index } : thread);
  const heading = {};
  f.element.contains = target => target === heading;
  async function checkLoads(count) {
    await vue.nextTick();
    await vue.nextTick();
    assert.equal(f.loaded(), count);
  }

  f.catalog.threads.value = threads.slice(0, 50);
  await checkLoads(0);
  document.activeElement = heading;
  f.props.pinnedOpen = false;
  await checkLoads(1);
  assert.equal(f.element.scrollTop, 0);
  assert.equal(document.activeElement, heading);

  f.catalog.threads.value = threads;
  await checkLoads(1);
  assert.equal(f.app.rows.value.length, 54);
  assert.equal(document.activeElement, heading);
});

test('键盘定位跳过置顶标题，折叠后从第一条普通聊天开始，搜索向上可回到输入框', async t => {
  const f = fixture(t);
  const threads = [{ ...entries(1)[0], pinnedIndex: 0 }, ...entries(20).slice(1)];
  f.catalog.threads.value = threads;
  const input = vue.markRaw({ focus() { document.activeElement = this; } });
  f.app.searchInput.value = input;
  const button = index => ({ dataset: { rowIndex: String(index) }, focus() { document.activeElement = this; } });
  f.element.querySelector = selector => button(Number(selector.match(/\d+/)[0]));
  async function key(key, index) {
    const target = index === undefined ? input : button(index);
    f.app.resultKeys({ key, target, currentTarget: target, preventDefault() {} }, f.app.rows.value[index]);
    await vue.nextTick();
    return document.activeElement?.dataset?.rowIndex;
  }
  assert.equal(await key('Home', 12), '1');
  assert.equal(await key('ArrowUp', 1), '1');
  assert.equal(await key('End', 1), '20');
  f.props.pinnedOpen = false;
  assert.equal(await key('Home', 12), '1');
  assert.equal(f.app.rows.value[1], threads[1]);
  assert.equal(await key('End', 1), '19');
  f.catalog.threads.value = [threads[0]];
  assert.equal(f.app.rows.value.length, 1);
  f.props.searchMode = true;
  f.props.query = '聊天 0';
  assert.equal(await key('ArrowDown'), '0');
  await key('ArrowUp', 0);
  assert.equal(document.activeElement, input);
  await key('Enter');
  assert.deepEqual(f.emitted, [['select', threads[0]]]);
});

test('定位首个待处理项，滚动到屏外行或折叠组，不打开聊天或改变折叠偏好', async t => {
  const f = fixture(t, { desktop: true, pinnedOpen: false });
  f.element.querySelector = selector => rowButton(Number(selector.match(/\d+/)[0]));
  const threads = entries(100).map(row => ({ ...row, projectId: 'demo' }));
  threads[0].pinnedIndex = 0;
  f.catalog.threads.value = threads;
  f.catalog.attentionIds.value = new Set(['chat-91', 'chat-86']);
  await vue.nextTick();
  await f.app.locateAttention();
  assert.equal(document.activeElement.dataset.rowIndex, '86');
  assert.ok(f.element.scrollTop > 0);
  assert.equal(f.loaded(), 0);
  f.catalog.nextCursor.value = null;
  f.app.toggleGrouping();
  const group = f.app.rows.value[1];
  f.app.toggleGroup(group);
  await vue.nextTick();
  f.catalog.nextCursor.value = 'next';
  await f.app.locateAttention();
  assert.equal(document.activeElement.dataset.rowIndex, '1');
  f.catalog.attentionIds.value = new Set(['chat-0', 'chat-86']);
  await f.app.locateAttention();
  assert.equal(document.activeElement.dataset.rowIndex, '0');
  assert.equal(f.app.rows.value.length, 2);
  assert.deepEqual(f.emitted, []);
  assert.equal(f.loaded(), 0);
});

test('键盘越过视口只滚动缺失部分，极矮窗口对齐行首，切换焦点后不抢回', async t => {
  const f = fixture(t, { desktop: true });
  f.element.clientHeight = 106;
  f.element.querySelector = selector => rowButton(Number(selector.match(/\d+/)[0]));
  await vue.nextTick();
  await f.app.focusRow(3);
  assert.equal(f.element.scrollTop, 22, '前三行占 96px，第四行还需露出 22px');
  await f.app.focusRow(2);
  assert.equal(f.element.scrollTop, 22);
  await f.app.focusRow(0);
  assert.equal(f.element.scrollTop, 0);
  f.element.clientHeight = 24;
  await f.app.focusRow(90);
  assert.equal(f.element.scrollTop, 90 * 32);
  const opener = document.activeElement;
  f.app.resultKeys({ key: 'End', currentTarget: opener, preventDefault() {} }, f.catalog.threads.value[90]);
  const filter = {};
  document.activeElement = filter;
  await vue.nextTick();
  assert.equal(document.activeElement, filter, '等待虚拟窗口更新时用户已转到筛选按钮');
});

test('深处聊天跨单栏与侧栏保留原窗口，缩回时只滚动键盘焦点行缺失的部分', async t => {
  const f = fixture(t);
  f.element.clientHeight = 480;
  await vue.nextTick();
  f.element.scrollTop = 151 * 64 - 480;
  f.app.onScroll();
  const focused = rowButton(150);
  focused.matches = selector => selector === ':focus-visible';
  f.element.contains = target => target === focused;
  focused.focus();
  f.element.clientHeight = 704;
  f.props.desktop = true;
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 151 * 32 - 240);
  assert.ok(f.app.visibleRows.value.includes(f.catalog.threads.value[150]));
  assert.equal(f.loaded(), 0);

  // 在宽屏下移到原先单栏看不到的行，再缩回单栏。
  focused.dataset.rowIndex = '164';
  f.element.clientHeight = 480;
  f.props.desktop = false;
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 165 * 64 - 480);
  assert.ok(f.app.visibleRows.value.includes(f.catalog.threads.value[164]));
  assert.equal(f.loaded(), 0);
});

test('窗口缩短时保留原键盘焦点行，主动滚动或移焦不回跳', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  const focused = rowButton(15);
  const focusedRows = [focused];
  f.element.contains = target => focusedRows.includes(target);
  focused.matches = selector => selector === ':focus-visible';
  focused.focus();
  f.element.clientHeight = 96;
  f.resize();
  assert.equal(f.element.scrollTop, 416, '缩短窗口后把原视口末行滚到完整可见');
  assert.equal(f.app.visibleRows.value.some(row => row?.id === 'chat-15'), true, '原焦点行仍在虚拟窗口');

  const next = rowButton(16);
  focusedRows.push(next);
  next.matches = selector => selector === ':focus-visible';
  f.element.querySelector = selector => selector === '[data-row-index="16"]' ? next : null;
  f.app.resultKeys({ key: 'ArrowDown', currentTarget: focused, preventDefault() {} }, f.catalog.threads.value[15]);
  await vue.nextTick();
  assert.equal(document.activeElement, next, '缩短后方向键仍进入下一条聊天');
  assert.equal(f.element.scrollTop, 448, '下一条聊天只补齐缺失的滚动距离');

  f.element.clientHeight = 160;
  f.app.onScroll();
  f.element.scrollTop = 320;
  f.app.onScroll();
  f.element.clientHeight = 96;
  f.resize();
  assert.equal(f.element.scrollTop, 320, '用户主动滚走焦点行后缩窗不抢回位置');

  const other = {};
  document.activeElement = other;
  f.element.scrollTop = 0;
  f.app.onScroll();
  f.element.clientHeight = 160;
  f.app.onScroll();
  f.element.clientHeight = 96;
  f.resize();
  assert.equal(f.element.scrollTop, 0, '焦点移到其他控件后缩窗不回滚列表');

  const mouseFocused = rowButton(4);
  focusedRows.push(mouseFocused);
  mouseFocused.matches = () => false;
  mouseFocused.focus();
  f.element.scrollTop = 0;
  f.element.clientHeight = 160;
  f.app.onScroll();
  f.element.clientHeight = 96;
  f.resize();
  assert.equal(f.element.scrollTop, 0, '鼠标焦点不因缩窗抢回滚动位置');
});

test('缩窗回调前从原视口末行按 Home，首行保持可见并获得焦点', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  const threads = f.catalog.threads.value;
  const lastVisible = rowButton(15);
  const first = rowButton(0);
  for (const button of [lastVisible, first]) button.matches = selector => selector === ':focus-visible';
  f.element.contains = target => target === lastVisible || target === first;
  f.element.querySelector = selector => selector === '[data-row-index="0"]' && f.app.start.value === 0 ? first : null;
  lastVisible.focus();

  function assertFirstFocused() {
    assert.equal(f.element.scrollTop, 0);
    assert.equal(f.app.visibleRows.value[0], threads[0]);
    assert.equal(document.activeElement, first);
  }

  // Home 无需改变滚动位置，此时尺寸通知还没到，原末行仍持焦。
  f.element.clientHeight = 96;
  f.app.resultKeys({ key: 'Home', currentTarget: lastVisible, preventDefault() {} }, threads[15]);
  await vue.nextTick();
  assertFirstFocused();
  assert.equal(f.app.visibleRows.value.includes(threads[15]), false, '按键定位已按新高度更新虚拟窗口');
  f.resize();
  await vue.nextTick();
  assertFirstFocused();
});

test('深处持焦行分段缩到不足一行再恢复，手动滚走后仅在恢复至近底时补页', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  let heightReads = 0;
  let currentHeight = f.element.clientHeight;
  Object.defineProperty(f.element, 'clientHeight', {
    get() { heightReads++; return currentHeight; },
    set(value) { currentHeight = value; },
  });
  const index = 475;
  const focused = rowButton(index);
  focused.matches = selector => selector === ':focus-visible';
  f.element.contains = target => target === focused;
  f.element.querySelector = selector => selector === '[data-row-index="' + index + '"]' ? focused : null;
  assert.ok(await f.app.focusRow(index));
  assert.equal(heightReads, 1, '键盘定位和虚拟窗口共用一次高度测量');

  const rowTop = index * f.app.rowHeight.value;
  const rowBottom = rowTop + f.app.rowHeight.value;
  function resize(height, expectedTop) {
    heightReads = 0;
    f.element.clientHeight = height;
    f.resize();
    assert.equal(heightReads, 1, '缩窗校正焦点行不重复测量');
    assert.equal(f.element.scrollTop, expectedTop);
    assert.equal(f.catalog.position.value, expectedTop);
    assert.ok(f.app.visibleRows.value.includes(f.catalog.threads.value[index]));
    assert.equal(document.activeElement, focused);
  }

  resize(96, rowBottom - 96);
  resize(48, rowBottom - 48);
  resize(24, rowTop);
  resize(12, rowTop);
  resize(520, rowTop);
  assert.equal(f.loaded(), 0, '恢复后距底部仍有 280px');

  f.element.scrollTop = rowBottom - 520;
  f.app.onScroll();
  resize(256, rowBottom - 256);
  // 上一段定位的滚动事件先到，不能在缩窗回调前就把原行移出虚拟窗口。
  f.element.clientHeight = 24;
  f.app.onScroll();
  assert.ok(f.app.visibleRows.value.includes(f.catalog.threads.value[index]));
  assert.equal(f.element.scrollTop, rowTop);
  resize(24, rowTop);

  resize(96, rowTop);
  // 向下滚过四行，原按钮还在虚拟窗口的预留行内，但已离开视口。
  const manualTop = rowTop + 4 * f.app.rowHeight.value;
  f.element.scrollTop = manualTop;
  resize(48, manualTop);
  f.app.onScroll();
  resize(24, manualTop);
  resize(12, manualTop);
  f.props.active = false;
  await vue.nextTick();
  f.element.clientHeight = 520;
  f.resize();
  f.element.scrollTop = 0;
  f.app.onScroll();
  assert.equal(f.loaded(), 0, '列表隐藏时恢复高度不补页');
  assert.equal(f.catalog.position.value, manualTop);
  f.element.clientHeight = 432;
  f.props.active = true;
  await vue.nextTick();
  await vue.nextTick();
  assert.equal(f.element.scrollTop, manualTop, '重新激活时恢复手动位置');
  resize(432, manualTop);
  assert.equal(f.loaded(), 0, '距底部恰好 240px 时还不补页');
  resize(480, manualTop);
  assert.equal(f.loaded(), 1, '距底部只剩 192px 时补页');
  f.catalog.loading.value = true;
  resize(520, manualTop);
  f.app.onScroll();
  assert.equal(f.loaded(), 1, '补页在途时继续恢复高度和收到滚动事件都不重复加载');
});

test('补页插入首个置顶分组后，旧行号仍存在也不能聚焦另一条聊天', async t => {
  const f = fixture(t);
  await vue.nextTick();
  const threads = f.catalog.threads.value;
  const last = threads.length - 1;
  f.element.querySelector = () => rowButton(last);
  rowButton(0).focus();
  const focusing = f.app.focusRow(last);
  assert.equal(f.loaded(), 1);
  // 虚拟窗口移除原按钮，目录同时在前面插入置顶标题和聊天。
  document.activeElement = document.body;
  f.catalog.threads.value = [...threads, { id: 'pin', title: '置顶', pinnedIndex: 0 }];
  assert.equal(f.app.rows.value[last], threads[last - 2]);
  assert.equal(await focusing, false);
  assert.equal(document.activeElement, document.body);
});

test('候选操作及组合结束后的 229 不选行、不退出，下一次普通确认和取消仍生效', t => {
  const f = fixture(t, { searchMode: true, query: '旧词' });
  const input = vue.markRaw({});
  f.app.searchInput.value = input;
  for (const { composing = false, ...flags } of [{ composing: true }, { isComposing: true }, { keyCode: 229 }]) {
    f.app.composing.value = composing;
    const event = { ...flags, target: input, preventDefault() { assert.fail('候选按键不应触发选行'); } };
    for (const key of ['ArrowDown', 'Enter']) f.app.resultKeys({ ...event, key });
    f.app.closeSearch({ ...event, key: 'Escape' });
    assert.equal(f.emitted.length, 0);
  }
  f.app.resultKeys({ key: 'Enter', target: input, preventDefault() {} });
  f.app.closeSearch({ key: 'Escape' });
  assert.deepEqual(f.emitted, [['select', f.catalog.threads.value[0]], ['back']]);
});

test('改词期间旧结果不能点击打开，当前结果到达后恢复操作', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  f.catalog.stale.value = true; f.app.select(entries(1)[0]);
  assert.equal(f.emitted.length, 0);
  f.catalog.stale.value = false; f.app.select(entries(1)[0]);
  assert.equal(f.emitted[0][0], 'select');
});

test('返回手机搜索时等列表可见再恢复位置，键盘收起后仍可从原结果向下移动', async t => {
  const f = fixture(t, { searchMode: true, query: '聊天', autofocus: false });
  const index = 20;
  const top = index * f.app.rowHeight.value;
  f.catalog.position.value = top;
  f.element.clientHeight = 0;
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 0);
  assert.equal(f.catalog.position.value, top);

  f.element.clientHeight = 64;
  f.resize();
  assert.equal(f.element.scrollTop, top);
  const result = f.catalog.threads.value[index];
  assert.equal(f.app.visibleRows.value[index - f.app.start.value], result);

  // 从用户已经聚焦的结果继续，不预设浏览器打开弹层时的自动焦点。
  const current = rowButton(index);
  const next = rowButton(index + 1);
  current.focus();
  f.element.clientHeight = 256;
  f.resize();
  await vue.nextTick();
  assert.equal(document.activeElement, current);
  assert.equal(f.element.scrollTop, top);

  f.element.querySelector = selector => selector === '[data-row-index="21"]' ? next : null;
  f.app.resultKeys({ key: 'ArrowDown', currentTarget: current, preventDefault() {} }, result);
  await vue.nextTick();
  assert.equal(document.activeElement, next);
  assert.equal(f.element.scrollTop, top, '键盘收起后下一行已可见，无需再滚动');
});

test('连续换词时旧结果停在当前虚拟窗口，清空后回到顶部', async t => {
  const f = fixture(t, { searchMode: true, query: '原词' });
  await vue.nextTick();
  for (const top of [640, 1280]) {
    f.element.scrollTop = top;
    f.app.onScroll();
    const first = f.app.visibleRows.value[0];
    if (!f.catalog.stale.value) {
      f.catalog.statuses.value = new Map([[first.id, '待审批']]);
      assert.equal(f.app.displayRows.value[0].attention, '待审批');
    }
    f.props.query += '新';
    f.catalog.statuses.value = undefined;
    f.catalog.stale.value = true;
    f.catalog.position.value = 0;
    f.catalog.resetVersion.value++;
    await vue.nextTick();
    assert.equal(f.element.scrollTop, top);
    assert.equal(f.catalog.position.value, top);
    assert.equal(f.app.displayRows.value[0].thread, first);
    assert.equal(f.app.displayRows.value[0].attention, undefined, '换词保留旧行时撤回上次确认的待审批提示');
  }
  f.props.query = '';
  f.catalog.stale.value = false;
  f.catalog.threads.value = [];
  f.catalog.resetVersion.value++;
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 0);
  assert.equal(f.catalog.position.value, 0);
});

test('等长新结果和换词失败都回到首行，同词补页失败保留位置', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  await vue.nextTick();
  for (const failed of [false, true]) {
    f.catalog.stale.value = true;
    await vue.nextTick();
    f.element.scrollTop = 640; f.app.onScroll();
    if (failed) f.catalog.error.value = '搜索失败';
    else {
      f.catalog.threads.value = entries().map(row => ({ ...row, id: 'new-' + row.id }));
      f.catalog.stale.value = false;
    }
    await vue.nextTick();
    assert.equal(f.element.scrollTop, 0);
    assert.equal(f.catalog.position.value, 0);
    assert.equal(f.app.visibleRows.value[0].id, 'new-chat-0');
  }
  f.catalog.stale.value = false; f.catalog.error.value = '';
  await vue.nextTick();
  f.element.scrollTop = 640; f.app.onScroll();
  f.catalog.error.value = '补页失败';
  await vue.nextTick();
  assert.equal(f.element.scrollTop, 640);
});

test('只剩置顶标题时，键盘继续查看和重试补页都把焦点交还标题', async t => {
  const f = fixture(t, { pinnedOpen: false });
  const heading = { focus() { document.activeElement = this; } };
  const more = vue.markRaw({ matches: selector => selector === ':focus-visible' && document.activeElement === more });
  f.element.querySelector = selector => selector === '.pinned-heading' ? heading : null;
  f.catalog.threads.value = [{ id: 'pin', pinnedIndex: 0 }];
  f.catalog.retryFromStart = vue.ref(false);
  f.catalog.load = () => { f.catalog.loading.value = true; };
  await vue.nextTick();
  await vue.nextTick();

  f.catalog.loading.value = false;
  await vue.nextTick();
  f.app.loadMoreButton.value = more;
  document.activeElement = more;
  f.catalog.load();
  await vue.nextTick();
  assert.equal(document.activeElement, heading);

  f.app.loadMoreButton.value = undefined;
  f.catalog.loading.value = false;
  f.catalog.error.value = '补页失败';
  await vue.nextTick();
  const retry = {};
  document.activeElement = retry;
  f.app.retry({ detail: 0, currentTarget: retry });
  await vue.nextTick();
  assert.equal(document.activeElement, heading);
});

test('普通和归档目录键盘重试首页回到状态区、补页回到原末行，点击和已移焦时不抢焦点', async t => {
  const f = fixture(t);
  await vue.nextTick();
  const last = f.app.rows.value.length - 1;
  const retry = {};
  const filter = {};
  const label = vue.markRaw({ focus() { document.activeElement = this; } });
  f.app.catalogStatus.value = label;
  const requests = [];
  f.element.clientHeight = 80;
  f.element.querySelector = selector => rowButton(Number(selector.match(/\d+/)[0]));
  f.catalog.retryFromStart = vue.ref(false);
  f.catalog.load = reset => {
    requests.push(reset);
    f.catalog.loading.value = true;
    f.catalog.error.value = '';
  };
  for (const [detail, reset, target] of [[0, false, document.body], [1, false, document.body], [0, true, document.body],
    [1, true, document.body], [0, true, filter], [0, false, filter]]) {
    f.catalog.loading.value = false;
    f.catalog.error.value = '读取失败';
    f.catalog.retryFromStart.value = reset;
    f.element.scrollTop = f.element.scrollHeight;
    document.activeElement = retry;
    f.app.retry({ detail, currentTarget: retry });
    document.activeElement = target;
    await vue.nextTick();
    if (detail || target === filter) assert.equal(document.activeElement, target);
    else if (reset) assert.equal(document.activeElement, label);
    else {
      assert.equal(document.activeElement.dataset.rowIndex, String(last));
      assert.equal(f.element.scrollTop, last * 64, '只滚回被错误区挤出视口的原末行');
    }
  }
  f.props.archived = true;
  f.catalog.loading.value = false;
  f.catalog.error.value = '读取失败';
  f.catalog.retryFromStart.value = true;
  document.activeElement = retry;
  f.app.retry({ detail: 0, currentTarget: retry });
  document.activeElement = document.body;
  await vue.nextTick();
  assert.equal(document.activeElement, label, '归档首页重试也回到归档状态区');

  f.catalog.loading.value = false;
  f.catalog.error.value = '读取失败';
  document.activeElement = retry;
  f.props.active = true;
  f.app.retry({ detail: 0, currentTarget: retry });
  f.props.active = false;
  document.activeElement = document.body;
  await vue.nextTick();
  assert.equal(document.activeElement, document.body, '目录停用后不回焦');

  assert.deepEqual(requests, [false, false, true, true, true, false, true, true], '回焦不重复加载');
});

test('桌面补页重试收短错误区，浏览器调整滚动位置后仍显示末行键盘预览', async t => {
  const f = fixture(t, { desktop: true });
  f.catalog.threads.value = entries(100);
  f.catalog.retryFromStart = vue.ref(false);
  f.catalog.error.value = '补页失败';
  f.catalog.load = () => {
    f.catalog.loading.value = true;
    f.catalog.error.value = '';
  };
  await vue.nextTick();
  await vue.nextTick();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = vue.markRaw({});
  f.app.retryButton.value = retry;
  document.activeElement = retry;
  const last = rowButton(99);
  last.matches = selector => selector === ':focus-visible' && document.activeElement === last;
  last.getBoundingClientRect = () => ({ right: 240, top: 756 });
  last.addEventListener('focus', event => f.app.schedulePreview(event, 'chat-99'));
  f.element.querySelector = selector => selector === '[data-row-index="99"]' ? last : null;

  const bottom = f.element.scrollHeight - f.element.clientHeight;
  f.element.scrollTop = bottom + 110;
  f.app.retry({ detail: 0, currentTarget: retry });
  // 重试按钮卸载，剩下加载提示和底部留白。浏览器先修正位置，稍后才通知滚动。
  f.app.retryButton.value = undefined;
  document.activeElement = document.body;
  f.element.scrollTop = bottom + 56;
  await vue.nextTick();
  assert.equal(document.activeElement, last);
  assert.equal(f.catalog.position.value, bottom + 56);
  f.app.onScroll();
  t.mock.timers.runAll();
  assert.equal(f.app.previewThread.value?.id, 'chat-99');

  f.element.scrollTop -= 32;
  f.app.onScroll();
  assert.equal(f.app.preview.value, undefined, '主动滚动仍收起末行预览');
});

test('换词重试按钮禁用或随快照移除时，键盘焦点回到搜索框', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  const retry = vue.markRaw({});
  const input = vue.markRaw({ focus(options) {
    assert.equal(options.preventScroll, true);
    document.activeElement = this;
  } });
  f.app.retryButton.value = retry;
  f.app.searchInput.value = input;
  f.catalog.stale.value = true;
  f.catalog.error.value = '换词失败';
  await vue.nextTick();
  document.activeElement = retry;
  f.catalog.error.value = '连接已恢复，正在重试';
  await vue.nextTick();
  assert.equal(document.activeElement, retry, '只更新错误文字时原按钮仍可用');
  f.catalog.loading.value = true;
  await vue.nextTick();
  assert.equal(document.activeElement, input, '重试期间按钮禁用');
  f.catalog.loading.value = false;
  await vue.nextTick();
  document.activeElement = retry;
  f.catalog.error.value = '';
  f.catalog.stale.value = false;
  await vue.nextTick();
  assert.equal(document.activeElement, input, '新快照直接撤下重试按钮');
  assert.equal(f.loaded(), 0, '回焦不发起额外加载');
});

test('重试入口消失时保留用户新选的控件，清空搜索才主动回到输入框', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  const input = vue.markRaw({ focus() { document.activeElement = this; } });
  f.app.searchInput.value = input;
  f.app.retryButton.value = vue.markRaw({});
  f.catalog.error.value = '换词失败';
  f.catalog.stale.value = true;
  await vue.nextTick();
  document.activeElement = f.app.retryButton.value;
  f.catalog.error.value = '';
  const cancel = {};
  document.activeElement = cancel;
  await vue.nextTick();
  assert.equal(document.activeElement, cancel);
  f.app.clearSearch();
  assert.deepEqual(f.emitted, [['update:query', '']]);
  assert.equal(document.activeElement, input);
});

test('桌面管理快捷键只打开目标聊天的面板，旧结果和手机不响应', async t => {
  const f = fixture(t, { desktop: true });
  const thread = f.catalog.threads.value[1];
  const opener = rowButton(1);
  let intercepted = 0;
  const open = (key, shiftKey = false) => f.app.resultKeys({
    key, shiftKey, currentTarget: opener, preventDefault() { intercepted++; },
  }, thread);
  open('ContextMenu');
  open('F10', true);
  f.catalog.stale.value = true;
  open('ContextMenu');
  f.catalog.stale.value = false;
  f.props.desktop = false;
  f.app.coarse.value = true;
  open('F10', true);
  assert.equal(intercepted, 2);
  assert.deepEqual(f.emitted.map(([event, target]) => [event, target]), [['manage', thread], ['manage', thread]]);
});

test('鼠标移出目录后松开或取消只解除按压保护，行内焦点和滚动位置仍保护顺序', async t => {
  const f = fixture(t);
  let browsing;
  f.catalog.setBrowsing = value => { browsing = value; };
  const row = rowButton(0);
  f.element.contains = target => target === row;
  await vue.nextTick();
  row.focus();
  f.app.setPressed(true, 'mouse');
  document.activeElement = document.body;
  f.app.updateBrowsing();
  assert.equal(browsing, true, '鼠标按住时即使焦点已移出也保持原序');
  document.dispatchEvent(Object.assign(new Event('pointerup'), { pointerType: 'mouse' }));
  assert.equal(browsing, false, '在目录外松开后允许顶部列表采用下一份新顺序');

  row.focus();
  f.app.setPressed(true, 'mouse');
  document.dispatchEvent(Object.assign(new Event('pointercancel'), { pointerType: 'mouse' }));
  assert.equal(browsing, true, '取消按压不解除行内焦点保护');
  document.activeElement = document.body;
  f.element.scrollTop = 128;
  f.app.onScroll();
  assert.equal(browsing, true, '离开列表但仍有滚动距离时保留原序');
  f.element.scrollTop = 0;
  f.app.onScroll();
  assert.equal(browsing, false, '取消按压后回到顶部可恢复排序');
});

test('右键松开落在管理遮罩上，焦点离开顶部列表后允许目录更新', async t => {
  const f = fixture(t, { desktop: true });
  let browsing;
  f.catalog.setBrowsing = value => { browsing = value; };
  const opener = rowButton(2);
  f.element.contains = target => target === opener;
  await vue.nextTick();
  f.app.setPressed(true);
  assert.equal(browsing, true);
  f.app.manage(f.catalog.threads.value[2], { currentTarget: opener });
  assert.equal(browsing, true, '仍在原行时保留焦点保护');
  document.activeElement = {};
  f.app.updateBrowsing();
  assert.equal(browsing, false, '无需等列表收到 pointerup');
});

test('管理面板直接回焦时，置顶后仍在预渲染范围的原行要完整可见', async t => {
  const f = fixture(t, { desktop: true });
  await vue.nextTick();
  const thread = f.catalog.threads.value[7];
  const opener = rowButton(7);
  f.element.scrollTop = 128;
  f.app.onScroll();
  f.app.setPressed(true);
  f.app.manage(thread, { currentTarget: opener });
  assert.equal(f.element.scrollTop, 128);
  document.activeElement = {};
  f.catalog.threads.value = f.catalog.threads.value.map(row => row === thread ? { ...row, pinnedIndex: 1 } : row);
  await vue.nextTick();
  assert.equal(f.app.start.value, 0);
  assert.equal(f.app.rows.value[1].id, thread.id);
  opener.dataset.rowIndex = '1';
  opener.focus();
  assert.equal(document.activeElement, opener);
  assert.equal(f.element.scrollTop, f.app.rowHeight.value, '焦点回到置顶标题下的聊天');
  f.element.scrollTop += 12;
  document.activeElement = null;
  opener.focus();
  assert.equal(f.element.scrollTop, f.app.rowHeight.value + 12, '之后轻点半露行不重复定位');
});

test('管理对话结束后保留原行，行移除后焦点移到旁边，并跳过置顶标题', async t => {
  const f = fixture(t);
  const catalogRows = [{ ...entries(1)[0], pinnedIndex: 1 }, ...entries(4).slice(1)];
  f.catalog.threads.value = catalogRows;
  await vue.nextTick();
  const original = rowButton(2), next = rowButton(2), previous = rowButton(1);
  f.element.querySelector = selector => ({
    '[data-row-index="1"]': previous, '[data-row-index="2"]': next,
  })[selector];

  f.app.manage(catalogRows[1], { currentTarget: original });
  assert.equal(document.activeElement, original);
  const [, , restoreFirst] = f.emitted.at(-1);
  document.activeElement = null;
  assert.equal(await restoreFirst(), true);
  assert.equal(document.activeElement, original);

  original.isConnected = false;
  f.catalog.threads.value = [catalogRows[0], catalogRows[2]];
  assert.equal(await restoreFirst(), true);
  assert.equal(document.activeElement, next, '前一行是置顶项，优先移向后一条聊天');

  f.app.manage(catalogRows[2], { currentTarget: next });
  const [, , restoreLast] = f.emitted.at(-1);
  next.isConnected = false;
  f.catalog.threads.value = [catalogRows[0]];
  assert.equal(await restoreLast(), true);
  assert.equal(document.activeElement, previous, '最后一条消失后回到上一条，跳过置顶标题');

  const pinned = rowButton(1), firstRecent = rowButton(0);
  f.catalog.threads.value = catalogRows;
  f.app.manage(catalogRows[0], { currentTarget: pinned });
  const [, , restorePinned] = f.emitted.at(-1);
  pinned.isConnected = false;
  f.catalog.threads.value = catalogRows.slice(1);
  f.element.querySelector = selector => selector === '[data-row-index="0"]' ? firstRecent : null;
  assert.equal(await restorePinned(), true);
  assert.equal(document.activeElement, firstRecent, '唯一置顶归档后，标题与原行一同消失，仍回到原来的下一条');
});

test('搜索只剩的一条聊天被移除后回到取消，普通空目录交回上层入口', async t => {
  const f = fixture(t, { searchMode: true, query: '聊天' });
  const thread = entries(1)[0];
  f.catalog.threads.value = [thread];
  const opener = rowButton(0);
  const cancel = vue.markRaw({ focus() { document.activeElement = this; } });
  f.app.searchClose.value = cancel;
  f.app.manage(thread, { currentTarget: opener });
  const [, , restore] = f.emitted.at(-1);
  opener.isConnected = false;
  f.catalog.threads.value = [];
  assert.equal(await restore(), true);
  assert.equal(document.activeElement, cancel);
  f.app.searchClose.value = undefined;
  assert.equal(await restore(), false);
});

test('管理移除最后一条搜索结果，等候回焦时已聚焦的搜索框优先于取消按钮', async t => {
  const f = fixture(t, { searchMode: true, query: '聊天 0' });
  f.catalog.threads.value = entries(1);
  const opener = rowButton(0);
  const input = vue.markRaw({ closest: () => null, focus() { document.activeElement = this; } });
  f.app.searchInput.value = input;
  f.app.searchClose.value = vue.markRaw({ focus: () => assert.fail('不应抢回取消按钮') });
  f.app.manage(f.catalog.threads.value[0], { currentTarget: opener });
  const [, , restore] = f.emitted.at(-1);
  opener.isConnected = false;
  f.catalog.threads.value = [];
  await vue.nextTick();
  document.activeElement = document.body;
  const restoring = restore();
  input.focus();
  assert.equal(await restoring, false);
  assert.equal(document.activeElement, input);
});

for (const change of ['换词', '切换项目', '收起侧栏']) {
  test('管理回焦等待虚拟行期间' + change + '，不再聚焦原行', async t => {
    const searchMode = change === '换词';
    const f = fixture(t, { desktop: true, searchMode, query: searchMode ? '聊天' : undefined });
    const opener = rowButton(1);
    f.app.manage(f.catalog.threads.value[1], { currentTarget: opener });
    const [, , restore] = f.emitted.at(-1);
    opener.isConnected = false;
    f.catalog.threads.value = f.catalog.threads.value.filter((_, index) => index !== 1);
    f.element.querySelector = () => assert.fail('旧目录的行号已失效');
    await vue.nextTick();
    document.activeElement = document.body;
    const restoring = restore();
    if (searchMode) {
      f.props.query = '新词';
      f.catalog.stale.value = true;
      f.catalog.resetVersion.value++;
      f.app.searchClose.value = vue.markRaw({ focus() { document.activeElement = this; } });
    } else if (change === '切换项目') {
      f.props.project = { projectId: 'new' };
      f.catalog.threads.value = [];
      f.catalog.resetVersion.value++;
    } else f.props.active = false;
    assert.equal(await restoring, searchMode);
    assert.equal(document.activeElement, searchMode ? f.app.searchClose.value : document.body);
  });
}

test('下拉刷新要求顶部纵向意图，横滑和短拖不刷新', async t => {
  const f = fixture(t); await vue.nextTick();
  for (const [x,y] of [[100,100],[0,30]]) {
    f.app.pullBegin({ touches: [{ clientX: 10, clientY: 10 }] });
    f.app.pullEnd({ changedTouches: [{ clientX: 10+x, clientY: 10+y }] });
  }
  assert.equal(f.refreshed(), 0);
  f.app.pullBegin({ touches: [{ clientX: 10, clientY: 10 }] });
  f.app.pullEnd({ changedTouches: [{ clientX: 12, clientY: 110 }] });
  assert.equal(f.refreshed(), 1);
});
