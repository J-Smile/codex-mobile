import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';

const source = readFileSync(new URL('../../apps/mobile/src/features/threads/ThreadBrowser.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'thread-browser-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const entries = (count = 500) => Array.from({ length: count }, (_, index) => ({ id: 'chat-' + index, title: '聊天 ' + index }));

function rowButton(index) {
  return Object.assign(new EventTarget(), {
    isConnected: true,
    dataset: { rowIndex: String(index) },
    focus() {
      document.activeElement = this;
      this.dispatchEvent(new Event('focus'));
    },
  });
}

function fixture(t, overrides = {}) {
  const previous = globalThis.document;
  globalThis.document = { activeElement: null };
  const catalog = { visiblePinIndex: thread => thread.pinnedIndex, threads: vue.shallowRef(entries()), nextCursor: vue.ref('next'), loading: vue.ref(false), error: vue.ref(''), stale: vue.ref(false), pending: vue.ref(), position: vue.ref(0), resetVersion: vue.ref(0),
    load() { loaded++; }, refresh() { refreshed++; }, setBrowsing() {}, applyPending() {} };
  let loaded = 0, refreshed = 0;
  const emitted = [];
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'ResizeObserver', compiled)(name => name === 'vue'
    ? { ...vue, onMounted() {} } : name === './useThreadCatalog' ? { threadActive: () => false, relativeTime: () => '' } : {},
  module, module.exports, class { observe() {} disconnect() {} });
  const scope = vue.effectScope();
  const componentProps = vue.shallowReactive({ catalog, active: true, projects: [], ...overrides });
  const app = scope.run(() => module.exports.default.setup(componentProps, { expose() {}, emit: (...args) => emitted.push(args) }));
  const element = { scrollTop: 0, clientHeight: 520, get scrollHeight() { return app.rows.value.length * app.rowHeight.value; }, contains() { return false; } };
  app.list.value = element;
  t.after(() => { scope.stop(); globalThis.document = previous; });
  return { app, props: componentProps, catalog, element, emitted, loaded: () => loaded, refreshed: () => refreshed };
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

test('改词期间旧结果不能点击打开，当前结果到达后恢复操作', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  f.catalog.stale.value = true; f.app.select(entries(1)[0]);
  assert.equal(f.emitted.length, 0);
  f.catalog.stale.value = false; f.app.select(entries(1)[0]);
  assert.equal(f.emitted[0][0], 'select');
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
  open('F10', true);
  assert.equal(intercepted, 2);
  assert.deepEqual(f.emitted.map(([event, target]) => [event, target]), [['manage', thread], ['manage', thread]]);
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
