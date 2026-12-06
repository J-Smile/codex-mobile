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
  f.element.scrollTop = 31_450; f.app.onScroll();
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
