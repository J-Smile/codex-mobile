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

function fixture(t, overrides = {}) {
  const previous = globalThis.document;
  globalThis.document = { activeElement: null };
  const catalog = { threads: vue.shallowRef(entries()), nextCursor: vue.ref('next'), loading: vue.ref(false), error: vue.ref(''), stale: vue.ref(false), pending: vue.ref(), position: vue.ref(0), resetVersion: vue.ref(0),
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

test('置顶与普通列表只显示一次，折叠不删除真实聊天数据', async t => {
  const f = fixture(t); f.catalog.threads.value = [{ id: 'pin', title: '置顶', pinnedIndex: 1 }, ...entries(3)]; await vue.nextTick();
  assert.equal(f.app.rows.value.filter(row => row.id === 'pin').length, 1);
  assert.equal(f.app.rows.value[0].kind, 'heading');
  f.props.pinnedOpen = false; await vue.nextTick();
  assert.equal(f.app.rows.value.some(row => row.id === 'pin'), false);
  assert.equal(f.catalog.threads.value.length, 4);
  f.props.searchMode = true; await vue.nextTick();
  assert.equal(f.app.rows.value.length, 4); assert.equal(f.app.rows.value.some(row => row.kind === 'heading'), false);
});

test('改词期间旧结果不能点击打开，当前结果到达后恢复操作', async t => {
  const f = fixture(t, { searchMode: true, query: '新词' });
  f.catalog.stale.value = true; f.app.select(entries(1)[0]);
  assert.equal(f.emitted.length, 0);
  f.catalog.stale.value = false; f.app.select(entries(1)[0]);
  assert.equal(f.emitted[0][0], 'select');
});

test('桌面管理快捷键只打开目标聊天的面板，旧结果和手机不响应', async t => {
  const f = fixture(t, { desktop: true });
  const thread = f.catalog.threads.value[1];
  const opener = { isConnected: true, focus() { document.activeElement = this; } };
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

test('管理对话结束后保留原行，行移除后焦点移到旁边，并跳过置顶标题', async t => {
  const f = fixture(t);
  const catalogRows = [{ ...entries(1)[0], pinnedIndex: 1 }, ...entries(4).slice(1)];
  f.catalog.threads.value = catalogRows;
  await vue.nextTick();
  const button = () => ({ isConnected: true, focus() { document.activeElement = this; } });
  const original = button(), next = button(), previous = button();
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

  const pinned = button(), firstRecent = button();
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
  const opener = { isConnected: true, focus() {} };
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
