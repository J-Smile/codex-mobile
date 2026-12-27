import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, shallowRef, vModelText, watch } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/usage/UsagePanel.vue', import.meta.url), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const ast = ts.createSourceFile('UsagePanel.ts', source, ts.ScriptTarget.Latest, true);
const script = ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n');
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)); await nextTick(); };

const metrics = { totalTokens: 1234567, inputTokens: 1000000, outputTokens: 234567, cachedInputTokens: 100000, cacheWriteInputTokens: null, reasoningOutputTokens: 12000 };
const zeroMetrics = Object.fromEntries(Object.keys(metrics).map(key => [key, 0]));
const coverage = { discoveredSources: 2, processedSources: 2, missingSources: 0, unreadableSources: 0, unassignedEvents: 0 };
function response(url, overrides = {}) {
  const parsed = new URL(url, 'http://fixture');
  const base = { status: 'ready', generatedAt: '2026-12-05T00:00:00Z', periodEnd: '2026-12-05', refreshing: false,
    period: parsed.searchParams.get('period'), date: parsed.searchParams.get('date'), coverage };
  const nextPage = parsed.searchParams.has('cursor');
  const item = { threadId: nextPage ? 'T2' : 'T1', title: '测试对话', metrics };
  if (parsed.pathname === '/api/usage/threads') return { ...base, items: [item], nextCursor: nextPage ? null : 'next', ...overrides };
  const scope = parsed.pathname.startsWith('/api/threads/')
    ? { kind: 'thread', threadId: parsed.pathname.split('/')[3], title: item.title } : { kind: 'local' };
  return { ...base, scope, dataState: 'available', lifetime: metrics, today: metrics, selected: metrics, daily: [], models: [], topThreads: [item], ...overrides };
}
function pagedResponse(url, failLast) {
  const item = threadId => ({ threadId, title: threadId, metrics });
  const cursor = new URL(url, 'http://fixture').searchParams.get('cursor');
  if (cursor === 'next') return response(url, { items: [item('T1'), item('T2')], nextCursor: 'last' });
  if (cursor !== 'last') return response(url);
  if (failLast) throw new Error('第三页读取失败');
  return response(url, { items: [item('T3')], nextCursor: null });
}
class ApiError extends Error {}
function fixture(t, respond, initialProps = {}) {
  const props = reactive({ visible: false, initialThreadId: '', initialTitle: '', returnToChat: false, ...initialProps });
  const cleanup = [], calls = [], emitted = [];
  const body = {};
  const observers = new Map();
  const bindings = {
    computed, nextTick, ref, shallowRef, watch,
    defineProps: () => props, defineEmits: () => name => emitted.push(name), defineExpose: () => {},
    onMounted: () => {}, onBeforeUnmount: fn => cleanup.push(fn),
    document: { body, activeElement: body, visibilityState: 'visible', removeEventListener() {} },
    ResizeObserver: class {
      constructor(resize) { this.resize = resize; }
      observe(target) { observers.set(this, target); }
      disconnect() { observers.delete(this); }
    },
    CSS: { escape: value => value },
    ApiError, threadUrl: (id, path) => '/api/threads/' + id + '/' + path,
    request: async (url, { signal }) => {
      calls.push({ url, signal });
      if (respond) return respond(url);
      return response(url);
    },
  };
  if (props.embedded) {
    props.request = bindings.request;
    bindings.request = t.mock.fn();
    t.after(() => assert.equal(bindings.request.mock.callCount(), 0, '原生设置应使用注入的本机查询'));
  }
  const scope = effectScope();
  const view = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { tab, period, selectedDate, search, searchInput, threadsTab, sessions, scroller, chartScroller, days, focusedDay, chartTabDate, moveDayFocus, hasUnknownDays, entries, nextCursor, canLoadMore, moreLoading, threadId, backButton, backLabel, scopeLabel, showAll, listError, appendError, failure, pending, checkingUsage, listLoading, listLoaded, data, listData, stale, error, listHasUpdates, compact, integer, selectDate, clearDateFilter, selectTab, openThread, back, changePeriod, changeSearch, loadThreads, load, refreshUsage, visibilityChanged };')(...Object.values(bindings)));
  view.scroller.value = { scrollTop: 0, querySelector: () => null };
  view.chartScroller.value = { scrollLeft: 0 };
  const unmount = () => { cleanup.splice(0).forEach(fn => fn()); scope.stop(); };
  t.after(unmount);
  function inputSearch(value) {
    view.search.value = value;
    view.changeSearch({ isComposing: false });
  }
  return { props, ...view, calls, emitted, observers, unmount, document: bindings.document, inputSearch };
}

test('重新进入用量保留栏目、范围、搜索、列表和位置，仍刷新当前数据', async t => {
  const f = fixture(t);
  f.props.visible = true;
  await settle();
  f.period.value = '30d';
  f.search.value = '测试';
  f.selectTab('threads');
  let reveals = 0;
  f.searchInput.value = { scrollIntoView() { reveals++; } };
  await settle();
  assert.deepEqual([...f.observers.values()], [f.scroller.value]);
  f.scroller.value.scrollTop = 180;
  f.props.visible = false;
  await settle();
  assert.equal(f.observers.size, 0);
  assert.equal(f.sessions.get('').entries, f.entries.value);
  const requests = f.calls.length;
  f.scroller.value.scrollTop = 0;
  f.props.visible = true;
  await settle();
  assert.equal(f.tab.value, 'threads');
  assert.equal(f.period.value, '30d');
  assert.equal(f.search.value, '测试');
  assert.equal(f.entries.value[0].threadId, 'T1');
  assert.equal(f.scroller.value.scrollTop, 180);
  assert.ok(f.calls.length > requests);
  assert.equal(f.sessions.size, 0);
  assert.deepEqual([...f.observers.values()], [f.scroller.value]);
  const [observer] = f.observers.keys();
  observer.resize();
  assert.equal(reveals, 0);
  f.document.activeElement = f.searchInput.value;
  observer.resize();
  assert.equal(reveals, 1);
  f.unmount();
  assert.equal(f.observers.size, 0);
});

test('全局用量与聊天入口分别保留状态，同一对话 ID 不混淆返回层级', async t => {
  const f = fixture(t);
  f.props.visible = true;
  await settle();
  f.selectTab('threads');
  await settle();
  f.scroller.value.scrollTop = 120;
  f.openThread({ threadId: 'T1', title: '测试对话' });
  await settle();
  assert.equal(f.backLabel.value, '返回用量对话列表');
  f.props.visible = false;
  await settle();
  f.props.initialThreadId = 'T1';
  f.props.returnToChat = true;
  f.props.visible = true;
  await settle();
  assert.equal(f.backLabel.value, '返回原对话');
  assert.equal(f.back(), false);
  f.selectDate('2026-12-04');
  await settle();
  f.props.visible = false;
  await settle();
  f.props.initialThreadId = '';
  f.props.returnToChat = false;
  f.props.visible = true;
  await settle();
  assert.equal(f.threadId.value, 'T1');
  assert.equal(f.back(), true);
  await settle();
  assert.equal(f.threadId.value, '');
  assert.equal(f.tab.value, 'threads');
  assert.equal(f.scroller.value.scrollTop, 120);
  assert.equal(f.back(), false);
  f.props.visible = false;
  await settle();
  f.props.initialThreadId = 'T1';
  f.props.visible = true;
  await settle();
  assert.equal(f.tab.value, 'overview');
  assert.equal(f.selectedDate.value, '2026-12-04');
});

test('从 T1 直达后查看全部再进 T2，直接切聊天不覆盖 T1 或全局列表的返回层级', async t => {
  const f = fixture(t, url => {
    const result = pagedResponse(url, false);
    if (result.scope?.kind === 'thread') result.scope.title = '对话 ' + result.scope.threadId;
    return result;
  });
  f.props.visible = true; await settle();
  f.search.value = '全局筛选';
  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  const rows = f.entries.value;
  f.scroller.value.scrollTop = 210;
  f.openThread(rows[1]); await settle();
  f.props.visible = false; await settle();

  f.props.initialThreadId = 'T1';
  f.props.initialTitle = '对话 T1';
  f.props.returnToChat = true;
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  const direct = f.calls.at(-1).url;
  assert.equal(new URL(direct, 'http://fixture').pathname, '/api/threads/T1/usage');
  f.showAll(); await settle();
  await f.loadThreads(true);
  f.openThread(f.entries.value[1]); await settle();
  assert.equal(f.scopeLabel.value, '对话 T2');
  assert.equal(f.backLabel.value, '返回用量对话列表');
  f.props.visible = false; await settle();

  const before = f.calls.length;
  f.props.visible = true;
  await nextTick();
  assert.equal(f.scopeLabel.value, '对话 T1');
  assert.equal(f.backLabel.value, '返回原对话');
  await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [direct]);
  assert.equal(f.data.value.scope.threadId, 'T1');
  assert.equal(f.scopeLabel.value, '对话 T1');
  assert.equal(f.back(), false);

  f.props.initialThreadId = '';
  f.props.returnToChat = false;
  await settle();
  assert.equal(f.scopeLabel.value, '对话 T2');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.search.value, '全局筛选');
  assert.equal(f.scroller.value.scrollTop, 210);
  assert.equal(f.backLabel.value, '返回项目与聊天');
});

test('聊天直达时快照尚无该对话，404 后沿原入口重读并使用新快照的标题', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const missing = '找不到这条对话的用量记录。';
  let found = false, refreshing = true;
  const f = fixture(t, url => {
    if (!found) throw Object.assign(new ApiError(missing), { status: 404 });
    return response(url, { refreshing });
  }, { initialThreadId: 'T1', initialTitle: '聊天入口标题', returnToChat: true });
  f.props.visible = true; await settle();
  const detail = f.calls[0].url;
  assert.equal(new URL(detail, 'http://fixture').pathname, '/api/threads/T1/usage');
  assert.equal(f.scopeLabel.value, '聊天入口标题');
  assert.equal(f.failure.value, missing);
  assert.equal(f.pending.value, false);
  assert.equal(f.data.value, null);
  assert.deepEqual(f.emitted, []);

  found = true;
  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.failure.value, '');
  assert.equal(f.scopeLabel.value, '测试对话');
  assert.equal(f.data.value.scope.threadId, 'T1');
  assert.equal(f.backLabel.value, '返回原对话');
  assert.equal(f.back(), false);

  refreshing = false;
  t.mock.timers.tick(1000); await settle();
  assert.equal(f.data.value.refreshing, false);
  t.mock.timers.tick(9999); await settle();
  assert.deepEqual(f.calls.map(call => call.url), [detail, detail, detail]);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.map(call => call.url), [detail, detail, detail, detail]);
});

function indexingThreadResponse(url) {
  const result = response(url, {
    status: 'indexing', dataState: 'indexing', refreshing: true,
    lifetime: null, today: null, selected: null, daily: [], models: [], topThreads: [],
  });
  result.scope.title = '对话用量';
  return result;
}

test('单聊先处于整理中，快照生成后暂缺聊天返回 404，下一次轮询恢复', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const missing = '找不到这条对话的用量记录。';
  let reads = 0;
  const f = fixture(t, url => {
    if (!url.startsWith('/api/threads/T1/usage?')) return response(url);
    const read = reads++;
    if (read === 0) return indexingThreadResponse(url);
    if (read === 1) throw Object.assign(new ApiError(missing), { status: 404 });
    return response(url, {
      status: 'ready',
      refreshing: false,
      scope: { kind: 'thread', threadId: 'T1', title: '恢复后的聊天' },
    });
  }, { initialThreadId: 'T1', initialTitle: '入口聊天标题', returnToChat: true });
  f.props.visible = true; await settle();
  const detail = f.calls[0].url;
  const indexing = f.data.value;
  assert.equal(f.calls.length, 1);
  assert.equal(indexing.status, 'indexing');
  assert.equal(indexing.refreshing, true);
  assert.equal(f.failure.value, '');
  assert.equal(f.pending.value, false);

  t.mock.timers.tick(999); await settle();
  assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.failure.value, missing);
  assert.equal(f.data.value, indexing);
  assert.equal(f.data.value.status, 'indexing');
  assert.equal(f.pending.value, false);
  assert.equal(f.backLabel.value, '返回原对话');
  assert.deepEqual(f.emitted, []);

  t.mock.timers.tick(999); await settle();
  assert.equal(f.calls.length, 2);
  t.mock.timers.tick(1);
  assert.equal(f.checkingUsage.value, true);
  assert.equal(f.failure.value, missing);
  await f.refreshUsage(); await settle();
  assert.equal(f.calls.length, 3);
  assert.equal(f.failure.value, '');
  assert.equal(f.data.value.status, 'ready');
  assert.equal(f.data.value.refreshing, false);
  assert.equal(f.scopeLabel.value, '恢复后的聊天');
  assert.equal(f.data.value.scope.threadId, 'T1');
  assert.deepEqual(f.calls.map(call => call.url), [detail, detail, detail]);

  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, 3);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.calls.length, 4);
});

test('单聊整理轮询中切后台，回到前台只重读一次，旧整理回执不重启秒级轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, finishPoll;
  const f = fixture(t, url => {
    reads++;
    if (reads === 1) return indexingThreadResponse(url);
    if (reads === 2) return new Promise(resolve => { finishPoll = () => resolve(indexingThreadResponse(url)); });
    return response(url);
  }, { initialThreadId: 'T1', returnToChat: true });
  f.props.visible = true; await settle();
  const detail = f.calls[0].url;
  assert.equal(new URL(detail, 'http://fixture').pathname, '/api/threads/T1/usage');
  assert.equal(f.data.value.status, 'indexing');
  t.mock.timers.tick(1000); await settle();
  const old = f.calls.at(-1);
  assert.equal(f.pending.value, true);

  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  assert.equal(old.signal.aborted, true);
  assert.equal(f.pending.value, false);
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, 2);

  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.equal(f.calls.length, 3);
  assert.equal(f.data.value.status, 'ready');
  t.mock.timers.tick(500);
  finishPoll(); await settle();
  assert.equal(f.data.value.status, 'ready');
  assert.equal(f.scopeLabel.value, '测试对话');
  assert.equal(f.backLabel.value, '返回原对话');
  t.mock.timers.tick(9499); await settle();
  assert.equal(f.calls.length, 3);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.map(call => call.url), [detail, detail, detail, detail]);
});

test('重开同一聊天的用量，仅当前详情的 401 触发一次过期', async t => {
  const failures = [];
  const f = fixture(t, () => new Promise((_, reject) => failures.push(reject)),
    { initialThreadId: 'T1', initialTitle: '聊天标题', returnToChat: true });
  f.props.visible = true; await settle();
  f.props.visible = false; await settle();
  f.props.visible = true; await settle();
  const [old, current] = f.calls;
  assert.equal(f.calls.length, 2);
  assert.equal(old.signal.aborted, true);
  assert.equal(current.url, old.url);
  assert.equal(new URL(current.url, 'http://fixture').pathname, '/api/threads/T1/usage');

  failures[0](Object.assign(new ApiError('旧请求过期'), { status: 401 }));
  await settle();
  assert.deepEqual(f.emitted, []);
  assert.equal(f.pending.value, true);
  assert.equal(f.failure.value, '');
  assert.equal(current.signal.aborted, false);

  failures[1](Object.assign(new ApiError('当前请求过期'), { status: 401 }));
  await settle();
  assert.deepEqual(f.emitted, ['expired']);
  assert.equal(f.failure.value, '当前请求过期');
  assert.equal(f.pending.value, false);
  assert.equal(f.calls.length, 2);
});

test('直达后进入另一详情时切走，迟到结果不能覆盖重开的原对话', async t => {
  let finish;
  const f = fixture(t, url => {
    if (url.startsWith('/api/threads/T2/usage?')) {
      return new Promise(resolve => { finish = () => resolve(response(url)); });
    }
    return response(url);
  }, { initialThreadId: 'T1', returnToChat: true });
  f.props.visible = true; await settle();
  f.showAll(); await settle();
  await f.loadThreads(true);
  f.openThread(f.entries.value[1]); await settle();
  const second = f.calls.at(-1);
  f.props.visible = false; await settle();
  assert.equal(second.signal.aborted, true);
  f.props.visible = true; await settle();
  finish(); await settle();
  assert.equal(f.calls.at(-1).url, f.calls[0].url);
  assert.equal(f.data.value.scope.threadId, 'T1');
  assert.equal(f.back(), false);
});

test('全局搜索切聊时暂停用量，回前台也不重读，撤销点选仍在临时浏览的多页明细', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish;
  const f = fixture(t, url => {
    if (f.calls.length === 5) return new Promise(resolve => { finish = () => resolve(response(url, { refreshing: true })); });
    return response(url);
  }, { initialThreadId: 'T1', returnToChat: true });
  f.props.visible = true; await settle();
  f.showAll(); await settle();
  f.inputSearch('测试');
  t.mock.timers.tick(250); await settle();
  await f.loadThreads(true);
  f.scroller.value.scrollTop = 270;
  t.mock.timers.tick(10_000); await settle();
  const check = f.calls.at(-1);
  assert.equal(f.calls.length, 5);

  f.props.paused = true; await settle();
  assert.equal(check.signal.aborted, true);
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  f.document.visibilityState = 'visible'; f.visibilityChanged();
  finish(); await settle();
  t.mock.timers.tick(10_000); await settle();
  assert.equal(f.calls.length, 5);

  f.props.paused = false; await settle();
  assert.equal(f.calls.length, 6);
  assert.equal(f.calls.at(-1).url, f.calls[2].url);
  assert.equal(f.search.value, '测试');
  assert.deepEqual(f.entries.value.map(entry => entry.threadId), ['T1', 'T2']);
  assert.equal(f.scroller.value.scrollTop, 270);

  f.props.paused = true; await settle();
  t.mock.timers.tick(10_000); await settle();
  f.props.visible = false;
  f.props.paused = false;
  await settle();
  assert.equal(f.calls.length, 6);
  f.props.visible = true; await settle();
  assert.equal(f.calls.length, 7);
  assert.equal(f.calls.at(-1).url, f.calls[0].url);
});

function recordRowFocus(f) {
  const focused = [];
  f.scroller.value.querySelector = selector => ({
    focus(options) { focused.push([selector, f.scroller.value.scrollTop, options.preventScroll]); },
  });
  return focused;
}

test('桌面侧栏切回全局同一聊天详情，直达入口的同地址迟到结果不撤销原列表的末页重试', async t => {
  let failLast = true, holdDirect = false, finishDirect;
  const f = fixture(t, url => {
    if (holdDirect) {
      return new Promise(resolve => {
        finishDirect = () => resolve(response(url, { generatedAt: '2026-12-05T00:00:01Z' }));
      });
    }
    return pagedResponse(url, failLast);
  }, { returnToChat: true });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  f.search.value = '原词';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第三页读取失败');
  failLast = false;
  f.scroller.value.scrollTop = 320;
  f.openThread(rows[1]); await settle();
  const detail = f.calls.at(-1).url;
  f.props.visible = false; await settle();

  const before = f.calls.length;
  holdDirect = true;
  f.props.initialThreadId = 'T2';
  f.props.visible = true; await settle();
  const direct = f.calls.at(-1);
  assert.equal(f.backLabel.value, '返回原对话');
  assert.equal(f.appendError.value, '');
  const sidebar = {};
  f.document.activeElement = sidebar;
  holdDirect = false;
  f.props.initialThreadId = ''; await settle();
  assert.equal(direct.signal.aborted, true);
  assert.equal(f.backLabel.value, '返回用量对话列表');
  const restored = f.data.value;
  assert.equal(restored.scope.threadId, 'T2');
  assert.equal(f.pending.value, false);
  finishDirect(); await settle();
  assert.equal(f.data.value, restored);
  assert.equal(f.appendError.value, '');
  assert.equal(f.document.activeElement, sidebar);
  assert.deepEqual(focused, []);

  const backButton = {};
  f.scroller.value.parentElement = { contains: element => element === backButton };
  f.document.activeElement = backButton;
  assert.equal(f.back(), true); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [detail, detail]);
  assert.equal(f.entries.value, rows);
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.appendError.value, '第三页读取失败');
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.backLabel.value, '返回原对话');
  assert.deepEqual(focused, [['button[data-usage-thread="T2"]', 320, true]]);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [detail, detail, home + '&cursor=last']);
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
});

test('第二页同名明细进入单聊首读时只聚焦一次返回键，移焦后失败不抢回，返回保留明细位置', async t => {
  const read = Promise.withResolvers();
  const f = fixture(t, url => url.startsWith('/api/threads/') ? read.promise : response(url), { embedded: true });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  assert.equal(f.entries.value[0].title, f.entries.value[1].title);
  f.scroller.value.scrollTop = 120;
  const before = f.calls.length;
  const focused = [];
  f.backButton.value = { focus(options) { focused.push(options); } };
  const row = {};
  f.document.activeElement = row;
  f.openThread(f.entries.value[1], { detail: 0, currentTarget: row });
  f.document.activeElement = f.document.body;
  await nextTick();
  assert.deepEqual(focused, [{ preventScroll: true }]);
  assert.equal(f.threadId.value, 'T2');
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').pathname, '/api/threads/T2/usage');
  assert.equal(f.backLabel.value, '返回用量对话列表');
  const period = {};
  f.document.activeElement = period;
  read.reject(new Error('单聊读取失败')); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.document.activeElement, period);
  assert.equal(focused.length, 1);
  assert.equal(f.back(), true); await settle();
  assert.equal(f.scroller.value.scrollTop, 120);
});

for (const scenario of [
  { label: '键盘激活且焦点丢失', detail: 0, expected: true },
  { label: '点按激活', detail: 1, expected: false },
  { label: '原按钮未持焦', detail: 0, held: false, expected: false },
  { label: '键盘激活后主动移焦', detail: 0, moved: true, expected: false },
  { label: '键盘激活后暂停面板', detail: 0, paused: true, expected: false },
  { label: '键盘激活后面板隐藏', detail: 0, hidden: true, expected: false },
]) {
  test(`从排行进入单聊后${scenario.label}时接续顶栏返回键`, async t => {
    const f = fixture(t);
    f.props.visible = true; await settle();
    const focused = [];
    f.backButton.value = { focus(options) { focused.push(options); } };
    const row = {};
    f.document.activeElement = scenario.held === false ? {} : row;
    f.openThread(f.data.value.topThreads[0], { detail: scenario.detail, currentTarget: row });
    f.document.activeElement = scenario.moved ? {} : f.document.body;
    if (scenario.paused) f.props.paused = true;
    if (scenario.hidden) f.props.visible = false;
    await settle();
    assert.deepEqual(focused, scenario.expected ? [{ preventScroll: true }] : []);
  });

  test(`聊天直达用量查看全部后${scenario.label}时接续对话明细页签`, async t => {
    const f = fixture(t, undefined, { initialThreadId: 'T1', returnToChat: true });
    f.props.visible = true; await settle();
    const focused = [];
    f.threadsTab.value = { focus(options) { focused.push(options); } };
    const button = { id: '查看全部对话用量' };
    f.document.activeElement = scenario.held === false ? { id: '其他控件' } : button;
    f.showAll({ detail: scenario.detail, currentTarget: button });
    f.document.activeElement = scenario.moved ? { id: '其他控件' } : f.document.body;
    if (scenario.paused) f.props.paused = true;
    if (scenario.hidden) f.props.visible = false;
    await settle();
    assert.deepEqual(focused, scenario.expected ? [{ preventScroll: true }] : []);
  });
}

test('从排行和续页详情返回时按原 ID 回焦并保留位置，焦点已移动时不干预', async t => {
  const f = fixture(t);
  const focused = recordRowFocus(f);
  const backButton = {};
  f.scroller.value.parentElement = { contains: element => element === backButton };
  f.props.visible = true; await settle();
  f.scroller.value.scrollTop = 160;
  f.openThread(f.data.value.topThreads[0]); await settle();
  f.document.activeElement = backButton;
  assert.equal(f.back(), true); await settle();
  assert.deepEqual(focused, [['button[data-usage-thread="T1"]', 160, true]]);

  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  f.scroller.value.scrollTop = 320;
  f.openThread(f.entries.value[1]); await settle();
  f.document.activeElement = backButton;
  assert.equal(f.back(), true);
  f.document.activeElement = f.document.body;
  await settle();
  assert.deepEqual(focused[1], ['button[data-usage-thread="T2"]', 320, true]);

  f.openThread(f.entries.value[1]); await settle();
  f.document.activeElement = backButton;
  assert.equal(f.back(), true);
  const other = {};
  f.document.activeElement = other;
  await settle();
  assert.equal(f.document.activeElement, other);
  assert.equal(focused.length, 2);
});

for (const scenario of [
  { name: '整行在下方', start: 20, positions: [20, 121] },
  { name: '下沿部分被裁切', start: 110, positions: [110, 121] },
  { name: '上沿部分被裁切', start: 280, positions: [280, 274] },
  { name: '整行可见', start: 150, positions: [150] },
  { name: '点按返回', start: 20, pointer: true, positions: [20] },
  { name: '原行消失', start: 20, missing: true, positions: [20] },
  { name: '主动移焦', start: 20, moved: true, positions: [20] },
]) {
  test(`用量从 1280×520 缩至 1280×280 返回同名第二行，${scenario.name}时只补键盘回焦缺口`, async t => {
    const f = fixture(t);
    f.props.visible = true; await settle();
    f.period.value = '30d';
    f.selectedDate.value = '2026-12-04';
    f.search.value = '测试';
    f.selectTab('threads'); await settle();
    await f.loadThreads(true);
    const entries = f.entries.value;
    assert.equal(entries[0].title, entries[1].title);
    const page = f.listData.value;
    const positions = [scenario.start];
    let bounds = { top: 76, bottom: 520 };
    const container = {
      get scrollTop() { return positions.at(-1); },
      set scrollTop(value) { positions.push(value); },
      getBoundingClientRect: () => bounds,
      querySelector(selector) {
        assert.equal(selector, 'button[data-usage-thread="T2"]');
        return scenario.missing ? null : row;
      },
    };
    const row = {
      focus(options) {
        assert.equal(container.scrollTop, scenario.start, '先恢复原位再回焦');
        assert.deepEqual(options, { preventScroll: true });
        f.document.activeElement = row;
      },
      matches: selector => selector === ':focus-visible' && !scenario.pointer,
      getBoundingClientRect() {
        const top = bounds.top + (bounds.bottom === 520 ? 286.5 : 274.5) - container.scrollTop;
        return { top, bottom: top + 68 };
      },
    };
    f.scroller.value = container;
    const original = row.getBoundingClientRect();
    assert.ok(original.top >= bounds.top && original.bottom <= bounds.bottom);
    f.document.activeElement = row;
    f.openThread(entries[1], { detail: 0, currentTarget: row });
    f.document.activeElement = f.document.body;
    await settle();
    bounds = { top: 58, bottom: 280 };
    const before = f.calls.length;
    const writes = positions.length;
    assert.equal(f.back(), true);
    if (scenario.moved) f.document.activeElement = {};
    const previousFocus = f.document.activeElement;
    await settle();
    const refocus = !scenario.moved && !scenario.missing;
    assert.equal(f.document.activeElement, refocus ? row : previousFocus);
    assert.deepEqual(positions.slice(writes), scenario.positions);
    if (refocus && !scenario.pointer) {
      const restored = row.getBoundingClientRect();
      assert.ok(restored.top >= bounds.top && restored.bottom <= bounds.bottom, '键盘回焦后整行可见');
    }
    assert.equal(f.calls.length, before);
    assert.equal(f.entries.value, entries);
    assert.equal(f.listData.value, page);
    assert.deepEqual([f.tab.value, f.period.value, f.selectedDate.value, f.search.value], ['threads', '30d', '2026-12-04', '测试']);
  });
}

test('明细回焦前已切换到概览时，保留概览位置且不聚焦排行中的同一对话', async t => {
  const f = fixture(t);
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  f.scroller.value.scrollTop = 20;
  f.openThread(f.entries.value[0]); await settle();
  assert.equal(f.back(), true);
  f.selectTab('overview'); await settle();
  assert.equal(f.scroller.value.scrollTop, 0);
  assert.deepEqual(focused, []);
});

test('对话用量读取失败后停止加载，新搜索清理旧错误并恢复结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const f = fixture(t, async url => {
    if (!url.startsWith('/api/usage/threads?')) return { status: 'ready', scope: { kind: 'local' } };
    if (++reads === 1) throw new Error('对话列表暂时不可用');
    return { status: 'ready', items: [{ threadId: 'found', title: '匹配标题' }], nextCursor: null };
  });
  f.props.visible = true;
  await settle();
  f.selectTab('threads');
  await settle();
  assert.equal(f.listError.value, '对话列表暂时不可用');
  assert.equal(f.listLoading.value, false);
  assert.equal(f.entries.value.length, 0);
  f.inputSearch('  ');
  t.mock.timers.tick(300); await settle();
  assert.equal(reads, 1);
  assert.equal(f.failure.value, '对话列表暂时不可用');
  f.inputSearch('匹配');
  assert.equal(f.listError.value, '');
  assert.equal(f.listLoaded.value, false);
  t.mock.timers.tick(250);
  await settle();
  assert.equal(f.listLoading.value, false);
  assert.equal(f.listLoaded.value, true);
  assert.equal(f.entries.value[0].threadId, 'found');
  assert.equal(new URL(f.calls.at(-1).url, 'http://local').searchParams.get('search'), '匹配');
});

test('组合输入不查询旧词，防抖期间手动刷新只读一次新词', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const before = f.calls.length;
  f.changeSearch({ isComposing: true });
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, before, '组合输入期间暂停原词轮询');
  f.inputSearch('');
  t.mock.timers.tick(10000);
  const poll = f.calls.at(-1);
  f.changeSearch({ isComposing: true });
  await settle();
  assert.equal(poll.signal.aborted, false);
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, before + 1, '组词时完成的轮询不再续排');
  f.inputSearch('abc');
  f.changeSearch({ isComposing: true });
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1);
  f.inputSearch(' 新词 ');
  await f.load(true);
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 2);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('search'), '新词');

  f.inputSearch('临时词');
  f.changeSearch({ isComposing: true });
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 2, '组词打断尚在防抖的临时词');
  f.inputSearch('新词　');
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 2, '确认后回到原筛选不重读首页');
  assert.equal(f.stale.value, false);
});

for (const [entry, props] of [
  ['手机聊天直达后查看全部', { initialThreadId: 'T1', returnToChat: true }],
  ['普通 PC 网页从列表进入', {}],
  ['桌面工作区从聊天侧栏进入', { returnToChat: true }],
  ['原生设置本机用量', { embedded: true }],
]) {
  test(entry + '，长标题等价筛选保留续页错误，原游标重试跨过轮询时间也只读取一次', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let fail = true, finishRetry;
    const f = fixture(t, async url => {
      if (!fail && new URL(url, 'http://fixture').searchParams.get('cursor') === 'last') {
        await new Promise(resolve => { finishRetry = resolve; });
      }
      return pagedResponse(url, fail);
    }, props);
    f.props.visible = true; await settle();
    if (props.initialThreadId) {
      assert.equal(f.data.value.scope.threadId, 'T1');
      f.showAll();
    } else f.selectTab('threads');
    await settle();
    assert.equal(f.scopeLabel.value, props.embedded ? '本机已记录用量' : '当前电脑已记录用量');
    assert.equal(f.backLabel.value, props.returnToChat ? '返回原对话' : '返回项目与聊天');
    const prefix = '用量📊'.repeat(49);
    const term = prefix + '原词';
    f.inputSearch(term);
    t.mock.timers.tick(250); await settle();
    const home = f.calls.at(-1).url;
    assert.equal(new URL(home, 'http://fixture').searchParams.get('search'), term);
    await f.loadThreads(true);
    await f.loadThreads(true);
    const rows = f.entries.value;
    assert.deepEqual(rows.map(row => row.threadId), ['T1', 'T2']);
    const failedUrl = f.calls.at(-1).url;
    assert.equal(failedUrl, home + '&cursor=last');
    const before = f.calls.length;
    f.inputSearch(term + ' ');
    t.mock.timers.tick(300); await settle();
    assert.equal(f.appendError.value, '第三页读取失败');
    f.inputSearch(prefix + '新词');
    assert.equal(f.stale.value, true);
    assert.equal(f.appendError.value, '');
    t.mock.timers.tick(100);
    f.inputSearch(' ' + term + '　');
    t.mock.timers.tick(300); await settle();
    assert.equal(f.calls.length, before);
    assert.equal(f.search.value, ' ' + term + '　');
    assert.equal(f.search.value.length, 200);
    assert.equal(f.stale.value, false);
    assert.equal(f.entries.value, rows);
    assert.equal(f.nextCursor.value, 'last');
    assert.equal(f.appendError.value, '第三页读取失败');
    fail = false;
    const retry = f.loadThreads(true);
    const request = f.calls.at(-1);
    f.inputSearch(term + ' ');
    t.mock.timers.tick(10000); await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [failedUrl]);
    assert.equal(request.signal.aborted, false);
    assert.equal(f.listLoading.value, true);
    assert.equal(f.moreLoading.value, true);
    finishRetry(); await retry;
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
    assert.equal(f.appendError.value, '');
    assert.equal(f.nextCursor.value, null);

    t.mock.timers.tick(9999); await settle();
    assert.equal(f.calls.length, before + 1);
    t.mock.timers.tick(1); await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [failedUrl, home]);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
    assert.equal(f.nextCursor.value, null);
  });
}

test('标题搜索只改大小写也重读首页，续页保留新词中的加号和 & 字符', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, url => pagedResponse(url, true));
  f.props.visible = true; await settle();
  f.search.value = ' C++ & API ';
  f.selectTab('threads'); await settle();
  const home = new URL(f.calls.at(-1).url, 'http://fixture');
  assert.equal(home.searchParams.get('search'), 'C++ & API');
  await f.loadThreads(true);
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第三页读取失败');
  const before = f.calls.length;

  f.inputSearch('c++ & api　');
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.appendError.value, '');
  t.mock.timers.tick(250); await settle();
  assert.equal(f.listLoaded.value, true);
  assert.equal(f.nextCursor.value, 'next');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
  await f.loadThreads(true);
  home.searchParams.set('search', 'c++ & api');
  const newHome = home.pathname + home.search;
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [newHome, newHome + '&cursor=next']);
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
});

test('首次列表尚未返回，真实换词中断后改回仍要读首页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const f = fixture(t, url => {
    if (url.startsWith('/api/usage/threads?')) {
      reads++;
      if (reads === 1) return new Promise(() => {});
    }
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const first = f.calls.at(-1);
  f.inputSearch(' ');
  assert.equal(first.signal.aborted, false);
  f.inputSearch('临时');
  assert.equal(first.signal.aborted, true);
  f.inputSearch('');
  t.mock.timers.tick(250); await settle();
  assert.deepEqual(f.calls.slice(1).map(call => call.url), [first.url, first.url]);
  assert.equal(f.listLoaded.value, true);
  assert.equal(f.entries.value[0].threadId, 'T1');
});

test('新词已发时等价输入不中断，改回原词隔离迟到成功并恢复首页重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = false, finish;
  const f = fixture(t, url => {
    if (new URL(url, 'http://fixture').searchParams.get('search') === '新词') {
      return new Promise(resolve => { finish = () => resolve(response(url, { items: [] })); });
    }
    if (fail) throw new Error('首页刷新失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.search.value = '原词';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  fail = true;
  await f.load(true);
  const before = f.calls.length;
  f.inputSearch(' 原词 ');
  assert.equal(f.failure.value, '首页刷新失败');
  f.inputSearch('新词');
  assert.equal(f.failure.value, '');
  t.mock.timers.tick(250); await settle();
  const request = f.calls.at(-1);
  f.inputSearch('新词 ');
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(request.signal.aborted, false);
  assert.equal(f.listLoading.value, true);
  f.inputSearch('原词');
  assert.equal(request.signal.aborted, true);
  finish(); await settle();
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.entries.value, rows);
  assert.equal(f.failure.value, '首页刷新失败');
  assert.equal(f.pending.value, false);
  fail = false;
  await f.load(true);
  assert.deepEqual(f.calls.slice(before + 1).map(call => call.url), [home]);
  assert.equal(f.failure.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
});

test('等价输入不推迟整理轮询，取消新词后按原节奏检查首页，迟到失败不覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refreshing = true, rejectSearch;
  const f = fixture(t, url => {
    if (new URL(url, 'http://fixture').searchParams.has('search')) {
      return new Promise((_, reject) => { rejectSearch = reject; });
    }
    return response(url, { refreshing });
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  const before = f.calls.length;
  t.mock.timers.tick(900);
  f.inputSearch('  ');
  refreshing = false;
  t.mock.timers.tick(100); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  f.inputSearch('新词');
  t.mock.timers.tick(250); await settle();
  f.inputSearch('');
  rejectSearch(Object.assign(new ApiError('过期'), { status: 401 })); await settle();
  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before + 2);
  assert.equal(f.failure.value, '');
  assert.deepEqual(f.emitted, []);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before + 2).map(call => call.url), [home]);
});

test('失败的搜索仅在原条件显示，真实换词成功后再改回仍读取首页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true;
  const f = fixture(t, url => {
    if (fail && new URL(url, 'http://fixture').searchParams.has('search')) throw new Error('搜索失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  const before = f.calls.length;
  f.inputSearch('新  词');
  t.mock.timers.tick(250); await settle();
  const searchUrl = f.calls.at(-1).url;
  assert.equal(new URL(searchUrl, 'http://fixture').searchParams.get('search'), '新  词');
  f.inputSearch(' 新  词 ');
  t.mock.timers.tick(300); await settle();
  assert.equal(f.failure.value, '搜索失败');
  t.mock.timers.tick(9700);
  const retry = f.calls.at(-1);
  assert.equal(f.checkingUsage.value, true);
  assert.equal(f.failure.value, '搜索失败');
  f.inputSearch('');
  assert.equal(retry.signal.aborted, true);
  assert.equal(f.failure.value, '');
  fail = false;
  f.inputSearch('新  词');
  t.mock.timers.tick(249); await settle();
  assert.equal(f.calls.length, before + 2);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.stale.value, false);
  f.inputSearch('  ');
  t.mock.timers.tick(250); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [searchUrl, searchUrl, searchUrl, home]);
  assert.equal(f.listData.value.date, '2026-12-04');
});

test('新筛选也读取失败时，改回原词仍能重试原列表的刷新', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = false;
  const f = fixture(t, url => {
    const search = new URL(url, 'http://fixture').searchParams.get('search');
    if (fail && search) throw new Error(search + '读取失败');
    return pagedResponse(url, false);
  }, { embedded: true });
  f.props.visible = true; await settle();
  f.search.value = '原列表';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  fail = true;
  await f.load(true);
  assert.equal(f.failure.value, '原列表读取失败');
  f.inputSearch('新筛选');
  assert.equal(f.failure.value, '');
  t.mock.timers.tick(250); await settle();
  assert.equal(f.failure.value, '新筛选读取失败');
  assert.equal(f.canLoadMore.value, false);
  f.openThread(rows[1]); await settle();
  assert.equal(f.failure.value, '');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.failure.value, '新筛选读取失败');
  const before = f.calls.length;
  f.inputSearch(' 原列表 ');
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before);
  assert.equal(f.failure.value, '原列表读取失败');
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  fail = false;
  await f.load(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.failure.value, '');
  assert.equal(f.nextCursor.value, 'next');
});

test('关闭用量取消待搜索，页面隐藏中止在途查询且迟到结果不恢复轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish;
  const f = fixture(t, url => {
    if (!finish && new URL(url, 'http://fixture').searchParams.has('search')) {
      return new Promise(resolve => { finish = () => resolve(response(url, { items: [] })); });
    }
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const before = f.calls.length;
  f.search.value = '新查询'; f.changeSearch({ isComposing: false });
  f.props.visible = false; await settle();
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before);
  f.props.visible = true; await settle();
  assert.equal(f.listLoading.value, true);
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  finish(); await settle();
  t.mock.timers.tick(30000); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(f.entries.value[0].threadId, 'T1');
  assert.equal(f.listLoading.value, false);
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.equal(f.calls.length, before + 2);
  assert.equal(f.stale.value, false);
});

test('后台关闭用量后恢复前台不重读旧搜索，直达新聊天只轮询该详情', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishPage;
  const f = fixture(t, url => {
    if (new URL(url, 'http://fixture').searchParams.has('cursor')) {
      return new Promise(resolve => { finishPage = () => resolve(response(url)); });
    }
    return response(url);
  }, { initialThreadId: 'T1', returnToChat: true });
  f.props.visible = true; await settle();
  f.showAll(); await settle();
  f.inputSearch('测试');
  t.mock.timers.tick(250); await settle();
  const page = f.loadThreads(true);
  const old = f.calls.at(-1);
  const query = new URL(old.url, 'http://fixture').searchParams;
  assert.equal(query.get('search'), '测试');
  assert.equal(query.get('cursor'), 'next');
  const before = f.calls.length;

  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  assert.equal(old.signal.aborted, true);
  f.props.visible = false; await settle();
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, before);

  f.props.initialThreadId = 'T2';
  f.props.visible = true; await settle();
  const detail = f.calls.at(-1).url;
  const { pathname, searchParams } = new URL(detail, 'http://fixture');
  assert.equal(pathname, '/api/threads/T2/usage');
  assert.equal(searchParams.has('search'), false);
  assert.equal(searchParams.has('cursor'), false);
  t.mock.timers.tick(500);
  finishPage(); await page;
  assert.equal(f.data.value.scope.threadId, 'T2');
  assert.equal(f.backLabel.value, '返回原对话');
  assert.equal(f.entries.value.length, 0);
  assert.equal(f.nextCursor.value, null);
  t.mock.timers.tick(9499); await settle();
  assert.equal(f.calls.length, before + 1);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [detail, detail]);
});

test('标题防抖期间切后台又快速恢复，失败和重试只查新词首页，续页不用原游标', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true;
  const f = fixture(t, url => {
    const { searchParams } = new URL(url, 'http://fixture');
    if (searchParams.get('search') !== '新词') return pagedResponse(url, true);
    if (fail) throw new Error('新词读取失败');
    const id = searchParams.has('cursor') ? 'N2' : 'N1';
    return response(url, { items: [{ threadId: id, title: '新词 ' + id, metrics }], nextCursor: id === 'N1' ? 'new-next' : null });
  });
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  f.search.value = '原词';
  f.selectTab('threads'); await settle();
  const query = new URL(f.calls.at(-1).url, 'http://fixture');
  query.searchParams.set('search', '新词');
  assert.equal(query.searchParams.get('date'), '2026-12-04');
  const home = query.pathname + query.search;
  await f.loadThreads(true);
  await f.loadThreads(true);
  const rows = f.entries.value;
  assert.equal(f.appendError.value, '第三页读取失败');
  const before = f.calls.length;

  f.inputSearch(' 新词　');
  t.mock.timers.tick(100);
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  t.mock.timers.tick(100); await settle();
  assert.equal(f.calls.length, before);
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.failure.value, '新词读取失败');
  assert.equal(f.appendError.value, '');
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.canLoadMore.value, false);
  await f.loadThreads(true);
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1, '不能续读旧页或补发恢复前的防抖查询');

  fail = false;
  await f.load(true);
  assert.equal(f.failure.value, '');
  assert.equal(f.stale.value, false);
  assert.equal(f.nextCursor.value, 'new-next');
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['N1']);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home, home + '&cursor=new-next']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['N1', 'N2']);
});

for (const confirmation of ['compositionend', 'change']) {
  test(`组词中切后台，恢复后用 ${confirmation} 确认中文，旧词迟到不影响新词重试和轮询`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let oldHome, rejectOld;
    let fail = true;
    const f = fixture(t, url => {
      if (url === oldHome) return new Promise((_, reject) => { rejectOld = reject; });
      if (fail && new URL(url, 'http://fixture').searchParams.get('search') === '测试') throw new Error('新词读取失败');
      return response(url);
    });
    f.props.visible = true; await settle();
    f.selectTab('threads'); await settle();

    // 按 Vue 挂载顺序先注册 v-model 再注册 @input，只模拟给定的输入事件顺序。
    const input = Object.assign(new EventTarget(), { type: 'search', value: f.search.value });
    vModelText.created(input, { modifiers: {} }, {
      props: { type: 'search', 'onUpdate:modelValue': value => { f.search.value = value; } },
    });
    input.addEventListener('input', f.changeSearch);
    input.value = '测';
    input.dispatchEvent(new Event('input'));
    t.mock.timers.tick(250); await settle();
    oldHome = f.calls.at(-1).url;
    const query = new URL(oldHome, 'http://fixture');
    assert.equal(query.searchParams.get('search'), '测');
    query.searchParams.set('search', '测试');
    const home = query.pathname + query.search;
    const before = f.calls.length;

    input.dispatchEvent(new Event('compositionstart'));
    input.value = '测shi';
    input.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
    assert.equal(f.search.value, '测');
    t.mock.timers.tick(10000); await settle();
    f.document.visibilityState = 'hidden'; f.visibilityChanged();
    t.mock.timers.tick(10000); await settle();
    assert.equal(f.calls.length, before);

    f.document.visibilityState = 'visible'; f.visibilityChanged();
    const resumed = f.calls.at(-1);
    assert.equal(f.calls.length, before + 1);
    assert.equal(resumed.url, oldHome);
    input.value = '测试';
    input.dispatchEvent(new Event(confirmation));
    assert.equal(f.search.value, '测试');
    assert.equal(resumed.signal.aborted, true);
    t.mock.timers.tick(249); await settle();
    assert.equal(f.calls.length, before + 1);
    t.mock.timers.tick(1); await settle();
    assert.equal(f.failure.value, '新词读取失败');
    assert.equal(f.canLoadMore.value, false);

    fail = false;
    await f.load(true);
    assert.equal(f.stale.value, false);
    t.mock.timers.tick(500);
    rejectOld(Object.assign(new ApiError('旧词请求过期'), { status: 401 }));
    await settle();
    assert.deepEqual(f.emitted, []);
    assert.equal(f.failure.value, '');
    assert.equal(f.listLoaded.value, true);
    t.mock.timers.tick(9499); await settle();
    assert.equal(f.calls.length, before + 3);
    t.mock.timers.tick(1); await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [oldHome, home, home, home]);
  });
}

for (const replyFirst of [true, false]) {
  test(`恢复多页时首页在组词确认${replyFirst ? '前' : '后'}返回，同词沿用请求并保留续页重试`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let failLast = true;
    const f = fixture(t, url => pagedResponse(url, failLast), { embedded: true });
    f.props.visible = true; await settle();
    f.search.value = '原词';
    f.selectTab('threads'); await settle();
    const home = f.calls.at(-1).url;
    await f.loadThreads(true);
    await f.loadThreads(true);
    const last = f.calls.at(-1).url;
    const rows = f.entries.value;
    const before = f.calls.length;
    f.document.visibilityState = 'hidden'; f.visibilityChanged();
    t.mock.timers.tick(30000); await settle();
    assert.equal(f.calls.length, before);

    f.document.visibilityState = 'visible'; f.visibilityChanged();
    const resumed = f.calls.at(-1);
    assert.equal(resumed.url, home);
    assert.equal(f.pending.value, true);
    f.changeSearch({ isComposing: true });
    if (replyFirst) {
      await settle();
      assert.equal(f.pending.value, false);
      t.mock.timers.tick(10000); await settle();
      assert.equal(f.calls.length, before + 1, '组词未结束不轮询旧词');
    }
    f.inputSearch(' 原词　'); await settle();
    assert.equal(resumed.signal.aborted, false);
    assert.equal(f.pending.value, false);
    assert.equal(f.entries.value, rows);
    assert.equal(f.appendError.value, '第三页读取失败');
    assert.equal(f.canLoadMore.value, true);
    t.mock.timers.tick(9999); await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
    t.mock.timers.tick(1); await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home]);
    assert.equal(f.entries.value, rows);
    assert.equal(f.appendError.value, '第三页读取失败');

    failLast = false;
    await f.loadThreads(true);
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home, last]);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
    assert.equal(f.appendError.value, '');
  });
}

test('切换账号卸载面板后，旧请求迟到的 401 不触发过期或重新轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail;
  const old = fixture(t, url => {
    if (!url.startsWith('/api/usage/threads?')) return response(url);
    return new Promise((_, reject) => { fail = () => reject(Object.assign(new ApiError('已过期'), { status: 401 })); });
  });
  old.props.visible = true; await settle();
  old.search.value = '旧筛选'; old.selectTab('threads'); await settle();
  old.unmount();
  assert.equal(old.calls.at(-1).signal.aborted, true);
  const current = fixture(t, url => {
    if (url.startsWith('/api/usage/threads?')) throw Object.assign(new ApiError('已过期'), { status: 401 });
    return response(url);
  });
  current.props.visible = true; await settle();
  fail(); await settle();
  t.mock.timers.tick(10000); await settle();
  assert.deepEqual(old.emitted, []);
  assert.equal(old.listError.value, '');
  assert.equal(old.calls.length, 2);
  assert.equal(current.search.value, '');
  assert.equal(current.tab.value, 'overview');
  assert.equal(current.calls.length, 2);
  current.selectTab('threads'); await settle();
  assert.deepEqual(current.emitted, ['expired']);
});

test('从单对话返回的同一轮卸载，滚动恢复不重新安排查询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.props.visible = true; await settle();
  f.openThread(f.data.value.topThreads[0]); await settle();
  const before = f.calls.length;
  assert.equal(f.back(), true);
  f.unmount(); await settle();
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, before);
});

test('搜索防抖时查看旧结果，返回立即读取未完成的筛选', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  f.search.value = '新查询'; f.changeSearch({ isComposing: false });
  f.openThread(f.entries.value[0]); await settle();
  const before = f.calls.length;
  assert.equal(f.back(), true); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('search'), '新查询');
  assert.equal(f.stale.value, false);
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1);
});

test('列表入口直接读取列表，不等待未完成的概览', async t => {
  const f = fixture(t, url => url.startsWith('/api/usage/threads?') ? response(url) : new Promise(() => {}));
  f.props.visible = true;
  await settle();
  f.selectTab('threads');
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.entries.value[0].threadId, 'T1');
  assert.equal(f.listLoading.value, false);
});

test('整理中每秒读状态，完成后恢复十秒轮询，隐藏时停止', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const f = fixture(t, url => response(url, { status: ++reads === 1 ? 'indexing' : 'ready' }));
  f.props.visible = true;
  await settle();
  t.mock.timers.tick(999); await settle();
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  const checking = f.calls.at(-1);
  await f.refreshUsage();
  await settle();
  assert.equal(checking.signal.aborted, false);
  assert.equal(reads, 2);
  t.mock.timers.tick(9999); await settle();
  assert.equal(reads, 2);
  t.mock.timers.tick(1); await settle();
  assert.equal(reads, 3);
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  t.mock.timers.tick(30000); await settle();
  assert.equal(reads, 3);
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.equal(reads, 4);
});

test('对话明细首次无快照时显示整理空态，完成后从首页建立分页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let listReads = 0;
  const f = fixture(t, url => {
    if (!url.startsWith('/api/usage/threads?')) return response(url);
    const indexing = listReads++ === 0;
    return response(url, {
      status: indexing ? 'indexing' : 'ready',
      refreshing: indexing,
      generatedAt: indexing ? '2026-12-05T00:00:00.000Z' : '2026-12-05T00:00:01.000Z',
      items: indexing ? [] : [{ threadId: 'T1', title: '测试对话', metrics }],
      nextCursor: indexing ? null : 'next',
    });
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  assert.equal(listReads, 1);
  assert.equal(f.listData.value.status, 'indexing');
  assert.deepEqual(f.entries.value, []);
  assert.equal(f.canLoadMore.value, false);

  t.mock.timers.tick(999); await settle();
  assert.equal(listReads, 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(listReads, 2);
  assert.equal(f.listData.value.status, 'ready');
  assert.deepEqual(f.entries.value.map(entry => entry.threadId), ['T1']);
  assert.equal(f.nextCursor.value, 'next');
  assert.deepEqual(f.calls
    .filter(call => call.url.startsWith('/api/usage/threads?'))
    .map(call => new URL(call.url, 'http://fixture').searchParams.has('cursor')), [false, false]);
});

test('概览与明细首次失败后，自动重试期间手动刷新不打断读取，失败后可再次操作', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, () => { throw new Error('暂时无法读取'); });
  f.props.visible = true;
  for (const tab of ['overview', 'threads']) {
    f.selectTab(tab); await settle();
    assert.equal(f.failure.value, '暂时无法读取');
    const before = f.calls.length;
    const url = f.calls.at(-1).url;
    t.mock.timers.tick(10_000);
    assert.equal(f.checkingUsage.value, true);
    assert.equal(f.failure.value, '暂时无法读取');
    await f.refreshUsage(); await settle();
    assert.equal(f.failure.value, '暂时无法读取');
    assert.equal(f.pending.value, false);
    const retry = f.refreshUsage();
    assert.equal(f.checkingUsage.value, false);
    assert.equal(f.failure.value, '暂时无法读取');
    await f.refreshUsage();
    await retry;
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [url, url]);
  }
});

test('首次无快照自动重读失败后继续每秒重试，成功清错并建立首页分页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let listReads = 0;
  let failAutomaticRead = true;
  const f = fixture(t, url => {
    if (!url.startsWith('/api/usage/threads?')) return response(url);
    const read = listReads++;
    if (read === 1 && failAutomaticRead) throw new Error('整理状态读取失败');
    const indexing = read === 0;
    return response(url, {
      status: indexing ? 'indexing' : 'ready',
      refreshing: indexing,
      generatedAt: indexing ? '2026-12-05T00:00:00.000Z' : '2026-12-05T00:00:01.000Z',
      items: indexing ? [] : [{ threadId: 'T1', title: '测试对话', metrics }],
      nextCursor: indexing ? null : 'next',
    });
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  assert.equal(listReads, 1);
  assert.equal(f.listData.value.status, 'indexing');
  assert.equal(f.listData.value.refreshing, true);
  assert.equal(f.failure.value, '');

  t.mock.timers.tick(999); await settle();
  assert.equal(listReads, 1);
  t.mock.timers.tick(1);
  await f.refreshUsage();
  await settle();
  assert.equal(listReads, 2);
  assert.equal(f.failure.value, '整理状态读取失败');
  assert.equal(f.listData.value.status, 'indexing');
  assert.equal(f.listData.value.refreshing, true);
  assert.deepEqual(f.entries.value, []);
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.pending.value, false);

  failAutomaticRead = false;
  t.mock.timers.tick(999); await settle();
  assert.equal(listReads, 2);
  t.mock.timers.tick(1);
  assert.equal(f.failure.value, '整理状态读取失败');
  await settle();
  assert.equal(listReads, 3);
  assert.equal(f.failure.value, '');
  assert.equal(f.listData.value.status, 'ready');
  assert.equal(f.listData.value.refreshing, false);
  assert.deepEqual(f.entries.value.map(entry => entry.threadId), ['T1']);
  assert.equal(f.nextCursor.value, 'next');
  assert.equal(f.canLoadMore.value, true);

  t.mock.timers.tick(9999); await settle();
  assert.equal(listReads, 3);
  t.mock.timers.tick(1); await settle();
  assert.equal(listReads, 4);
  assert.deepEqual(f.calls
    .filter(call => call.url.startsWith('/api/usage/threads?'))
    .map(call => new URL(call.url, 'http://fixture').searchParams.has('cursor')), [false, false, false, false]);
});

for (const oldFailure of [true, false]) {
  test(`首次无快照自动重读时换范围，${oldFailure ? '旧 401 不结束新请求或触发过期' : '迟到的整理状态不覆盖新首页或重排轮询'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const indexing = { status: 'indexing', refreshing: true, items: [], nextCursor: null };
    const pending = [];
    let hold = false;
    const f = fixture(t, url => {
      if (hold) return new Promise((resolve, reject) => pending.push({ resolve, reject }));
      return response(url, new URL(url, 'http://fixture').searchParams.get('period') === '7d' ? indexing : {});
    });
    f.props.visible = true; await settle();
    f.selectTab('threads'); await settle();
    const home = f.calls.at(-1).url;
    const nextHome = home.replace('period=7d', 'period=30d');
    const before = f.calls.length;

    hold = true;
    t.mock.timers.tick(1000); await settle();
    const old = f.calls.at(-1);
    assert.equal(f.listData.value.status, 'indexing');
    assert.equal(f.pending.value, true);
    f.period.value = '30d'; f.changePeriod(); await settle();
    hold = false;
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, nextHome]);
    assert.equal(old.signal.aborted, true);
    assert.equal(f.stale.value, true);
    assert.equal(f.pending.value, true);

    if (oldFailure) {
      pending[0].reject(Object.assign(new ApiError('旧范围过期'), { status: 401 }));
      await settle();
      t.mock.timers.tick(1000); await settle();
      assert.deepEqual(f.emitted, []);
      assert.equal(f.pending.value, true);
      assert.equal(f.calls.length, before + 2);
    }
    pending[1].resolve(response(nextHome));
    await settle();
    t.mock.timers.tick(500);
    if (!oldFailure) {
      pending[0].resolve(response(home, indexing));
      await settle();
    }
    assert.equal(f.pending.value, false);
    assert.equal(f.failure.value, '');
    assert.equal(f.listData.value.period, '30d');
    assert.equal(f.listLoaded.value, true);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
    assert.equal(f.nextCursor.value, 'next');
    assert.equal(f.canLoadMore.value, true);

    t.mock.timers.tick(9499); await settle();
    assert.equal(f.calls.length, before + 2);
    t.mock.timers.tick(1); await settle();
    assert.deepEqual(f.calls.slice(before + 2).map(call => call.url), [nextHome]);
  });
}

test('首次整理的旧首页在换词防抖期间返回，不显示旧行或打断新词查询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let listReads = 0, finishOld;
  const f = fixture(t, url => {
    if (!url.startsWith('/api/usage/threads?')) return response(url, { status: 'indexing', refreshing: true });
    listReads++;
    if (listReads === 1) return response(url, { status: 'indexing', refreshing: true, items: [], nextCursor: null });
    if (listReads === 2) return new Promise(resolve => {
      finishOld = () => resolve(response(url, { nextCursor: 'obsolete' }));
    });
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  t.mock.timers.tick(1000); await settle();
  const old = f.calls.at(-1);
  const before = f.calls.length;
  f.inputSearch(' 测试 ');
  assert.equal(old.signal.aborted, true);

  t.mock.timers.tick(100);
  finishOld(); await settle();
  assert.deepEqual(f.entries.value, []);
  assert.equal(f.nextCursor.value, null);
  t.mock.timers.tick(149); await settle();
  assert.equal(f.calls.length, before);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.listLoaded.value, true);
  assert.equal(f.nextCursor.value, 'next');
  t.mock.timers.tick(1000); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home + '&search=' + encodeURIComponent('测试')]);
});

test('切换范围保留已读结果，失败和迟到响应不会冒充新筛选', async t => {
  let late;
  const f = fixture(t, url => {
    const period = new URL(url, 'http://fixture').searchParams.get('period');
    if (period === '30d') return new Promise(resolve => { late = () => resolve(response(url)); });
    if (period === 'all') throw new Error('读取失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.period.value = '30d'; f.changePeriod(); await settle();
  assert.equal(f.data.value.period, '7d');
  assert.equal(f.stale.value, true);
  f.period.value = 'all'; f.changePeriod(); await settle();
  late(); await settle();
  assert.equal(f.data.value.period, '7d');
  assert.equal(f.error.value, '读取失败');
  assert.equal(f.stale.value, true);
  f.period.value = 'today'; f.changePeriod(); await settle();
  assert.equal(f.data.value.period, 'today');
  assert.equal(f.stale.value, false);
});

for (const [tab, label] of [['overview', '概览'], ['threads', '明细']]) {
  for (const scenario of [
    { name: '键盘清除选日成功', detail: 0, transfer: true },
    { name: '键盘清除选日失败', detail: 0, transfer: true, fail: true },
    { name: '点按清除选日', detail: 1 },
    { name: '原按钮已失焦时清除选日', detail: 0, moved: true },
  ]) {
    test(`${label}${scenario.name}只读一次整段，原日期迟到不覆盖结果或抢焦点`, async t => {
      const date = '2026-11-10';
      let pending;
      const f = fixture(t, url => pending?.promise ?? rankedResponse(url));
      f.props.visible = true; await settle();
      f.selectDate(date); await settle();
      if (tab === 'threads') {
        f.search.value = '对话';
        f.selectTab(tab); await settle();
      }
      const snapshot = tab === 'threads' ? f.listData : f.data;
      const original = snapshot.value;
      const selected = new URL(f.calls.at(-1).url, 'http://fixture');
      assert.equal(selected.searchParams.get('date'), date);
      selected.searchParams.delete('date');
      const wholePeriod = selected.pathname + selected.search;

      const focused = [];
      f.chartScroller.value.querySelector = () => ({ focus() { focused.push(['overview', f.selectedDate.value]); } });
      f.threadsTab.value = { focus() { focused.push(['threads', f.selectedDate.value]); } };
      const button = {}, other = {};
      f.document.activeElement = scenario.moved ? other : button;
      const oldRead = Promise.withResolvers();
      pending = oldRead;
      const refresh = f.load();
      const previous = f.calls.at(-1);
      const before = f.calls.length;
      const read = Promise.withResolvers();
      pending = read;
      f.clearDateFilter({ detail: scenario.detail, currentTarget: button });
      const expectedFocus = scenario.transfer ? [[tab, date]] : [];
      assert.deepEqual(focused, expectedFocus, '只在键盘持焦时、日期清除前交接焦点');
      assert.equal(f.selectedDate.value, '');
      assert.equal(previous.signal.aborted, true);
      assert.equal(f.stale.value, true);
      f.document.activeElement = other;

      if (scenario.fail) read.reject(new Error('整段读取失败'));
      else read.resolve(rankedResponse(wholePeriod));
      await settle();
      assert.equal(f.pending.value, false);
      assert.equal(f.document.activeElement, other);
      assert.deepEqual(focused, expectedFocus);
      oldRead.resolve(rankedResponse(previous.url));
      await refresh; await settle();
      assert.deepEqual(f.calls.slice(before).map(call => call.url), [wholePeriod]);
      assert.equal(f.failure.value, scenario.fail ? '整段读取失败' : '');
      assert.equal(f.stale.value, !!scenario.fail);
      if (scenario.fail) assert.equal(snapshot.value, original);
      else assert.equal(snapshot.value.date, null);
      assert.equal(f.selectedDate.value, '');
      assert.equal(f.document.activeElement, other);
      assert.deepEqual(focused, expectedFocus);
    });
  }
}

test('日期筛选贯通概览、列表和单对话，返回时恢复父视图', async t => {
  const f = fixture(t);
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  assert.equal(f.data.value.date, '2026-12-04');
  f.chartScroller.value.scrollLeft = 124;
  f.openThread({ threadId: 'T1', title: '测试对话' }); await settle();
  assert.equal(f.backLabel.value, '返回用量概览');
  f.chartScroller.value.scrollLeft = 0;
  assert.match(f.calls.at(-1).url, /threads\/T1\/usage/);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('date'), '2026-12-04');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.selectedDate.value, '2026-12-04');
  assert.equal(f.chartScroller.value.scrollLeft, 124);
  f.selectTab('threads'); await settle();
  assert.equal(f.listData.value.date, '2026-12-04');
  f.selectDate('2026-12-04'); await settle();
  assert.equal(f.listData.value.date, null);
});

function rankedResponse(url) {
  const { pathname, searchParams } = new URL(url, 'http://fixture');
  const date = searchParams.get('date');
  const periodEnd = '2026-11-11';
  const total = value => ({ ...metrics, totalTokens: value });
  const detail = pathname === '/api/threads/A/usage';
  const daily = [
    { date: '2026-11-10', metrics: total(detail ? 120 : 340) },
    { date: '2026-11-11', metrics: total(230) },
  ];
  const lifetime = total(detail ? 350 : 570);
  const selected = daily.find(day => day.date === date)?.metrics ?? lifetime;
  if (detail) {
    return response(url, { periodEnd, scope: { kind: 'thread', threadId: 'A', title: '对话 A' },
      selected, today: total(230), lifetime, daily });
  }
  const items = date === '2026-11-10'
    ? [{ threadId: 'B', title: '对话 B', metrics: total(220) }, { threadId: 'A', title: '对话 A', metrics: total(120) }]
    : [{ threadId: 'A', title: '对话 A', metrics: total(350) }, { threadId: 'B', title: '对话 B', metrics: total(220) }];
  if (pathname === '/api/usage/threads') return response(url, { periodEnd, items, nextCursor: null });
  return response(url, { periodEnd, selected, today: total(230), lifetime, daily, topThreads: items });
}

test('全局选日排行进单聊后详情切日，返回恢复原选日统计、请求和焦点', async t => {
  const f = fixture(t, rankedResponse);
  const focused = recordRowFocus(f);
  const backButton = {};
  f.scroller.value.parentElement = { contains: element => element === backButton };
  f.props.visible = true; await settle();
  f.selectDate('2026-11-10'); await settle();
  assert.equal(f.data.value.selected.totalTokens, 340);
  assert.equal(f.data.value.today.totalTokens, 230);
  assert.equal(f.data.value.lifetime.totalTokens, 570);

  f.selectTab('threads'); await settle();
  assert.equal(f.listData.value.date, '2026-11-10');
  assert.deepEqual(f.entries.value.map(entry => [entry.threadId, entry.metrics.totalTokens]), [['B', 220], ['A', 120]]);
  f.scroller.value.scrollTop = 280;
  f.openThread(f.entries.value[1]); await settle();
  assert.equal(f.data.value.scope.threadId, 'A');
  assert.equal(f.data.value.selected.totalTokens, 120);
  assert.equal(f.data.value.today.totalTokens, 230);
  assert.equal(f.data.value.lifetime.totalTokens, 350);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('date'), '2026-11-10');

  f.selectDate('2026-11-11'); await settle();
  assert.equal(f.data.value.date, '2026-11-11');
  assert.equal(f.data.value.selected.totalTokens, 230);
  assert.equal(f.data.value.today.totalTokens, 230);
  assert.equal(f.data.value.lifetime.totalTokens, 350);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('date'), '2026-11-11');

  const beforeBack = f.calls.length;
  f.document.activeElement = backButton;
  assert.equal(f.back(), true); await settle();
  assert.equal(f.calls.length, beforeBack);
  assert.equal(f.selectedDate.value, '2026-11-10');
  assert.equal(f.listData.value.date, '2026-11-10');
  assert.deepEqual(f.entries.value.map(entry => [entry.threadId, entry.metrics.totalTokens]), [['B', 220], ['A', 120]]);
  assert.equal(f.scroller.value.scrollTop, 280);
  assert.deepEqual(focused, [['button[data-usage-thread="A"]', 280, true]]);
  const detailDates = f.calls
    .filter(call => call.url.includes('/api/threads/A/usage'))
    .map(call => new URL(call.url, 'http://fixture').searchParams.get('date'));
  assert.deepEqual(detailDates, ['2026-11-10', '2026-11-11']);
});

test('选日概览刷新失败后单聊切日也失败，返回保留原排行并只重试选日概览', async t => {
  let failure = '';
  const f = fixture(t, url => {
    if (failure) throw new Error(failure);
    return rankedResponse(url);
  });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  f.selectDate('2026-11-10'); await settle();
  const overview = f.data.value;
  const overviewUrl = f.calls.at(-1).url;
  const dayQuery = new URL(overviewUrl, 'http://fixture').searchParams;
  const detailUrl = '/api/threads/A/usage?' + dayQuery;
  const beforeRefresh = f.calls.length;
  failure = '选日概览刷新失败';
  await f.load(true);
  assert.equal(f.failure.value, failure);
  assert.equal(f.data.value, overview);

  failure = '';
  f.scroller.value.scrollTop = 260;
  f.chartScroller.value.scrollLeft = 80;
  f.openThread(f.data.value.topThreads[1]); await settle();
  assert.equal(f.failure.value, '');
  assert.equal(f.data.value.selected.totalTokens, 120);
  f.chartScroller.value.scrollLeft = 0;
  failure = '单聊切日失败';
  f.selectDate('2026-11-11'); await settle();
  assert.equal(f.failure.value, failure);
  assert.equal(f.stale.value, true);
  assert.equal(f.selectedDate.value, '2026-11-11');
  assert.equal(f.data.value.date, '2026-11-10');
  dayQuery.set('date', '2026-11-11');
  const nextDayUrl = '/api/threads/A/usage?' + dayQuery;

  assert.equal(f.back(), true); await settle();
  assert.deepEqual(f.calls.slice(beforeRefresh).map(call => call.url), [overviewUrl, detailUrl, nextDayUrl]);
  assert.equal(f.tab.value, 'overview');
  assert.equal(f.selectedDate.value, '2026-11-10');
  assert.equal(f.stale.value, false);
  assert.equal(f.data.value, overview);
  assert.equal(f.data.value.selected.totalTokens, 340);
  assert.deepEqual(f.data.value.topThreads.map(row => [row.threadId, row.metrics.totalTokens]), [['B', 220], ['A', 120]]);
  assert.equal(f.chartScroller.value.scrollLeft, 80);
  assert.deepEqual(focused, [['button[data-usage-thread="A"]', 260, true]]);
  assert.equal(f.failure.value, '选日概览刷新失败');
  assert.equal(f.pending.value, false);
  failure = '';
  const beforeRetry = f.calls.length;
  await f.load(true);
  assert.deepEqual(f.calls.slice(beforeRetry).map(call => call.url), [overviewUrl]);
  assert.equal(f.failure.value, '');
  assert.equal(f.data.value.selected.totalTokens, 340);
});

test('选日明细进入单聊首次读取失败，重试只读原对话，返回不把错误带入排行', async t => {
  const f = fixture(t, url => {
    if (url.startsWith('/api/threads/')) throw new Error('单聊读取失败');
    return rankedResponse(url);
  });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  f.selectDate('2026-11-10'); await settle();
  const detailUrl = '/api/threads/A/usage' + new URL(f.calls.at(-1).url, 'http://fixture').search;
  f.search.value = '对话';
  f.selectTab('threads'); await settle();
  const rows = f.entries.value;
  const beforeOpen = f.calls.length;
  f.scroller.value.scrollTop = 280;
  f.openThread(rows[1]); await settle();
  assert.deepEqual(f.calls.slice(beforeOpen).map(call => call.url), [detailUrl]);
  assert.equal(f.data.value, null);
  assert.equal(f.scopeLabel.value, '对话 A');
  assert.equal(f.failure.value, '单聊读取失败');
  assert.equal(f.pending.value, false);
  await f.load(true);
  assert.equal(f.failure.value, '单聊读取失败');
  assert.equal(f.back(), true); await settle();
  assert.deepEqual(f.calls.slice(beforeOpen).map(call => call.url), [detailUrl, detailUrl]);
  assert.equal(f.tab.value, 'threads');
  assert.equal(f.selectedDate.value, '2026-11-10');
  assert.equal(f.listData.value.date, '2026-11-10');
  assert.equal(f.search.value, '对话');
  assert.equal(f.stale.value, false);
  assert.equal(f.entries.value, rows);
  assert.deepEqual(f.entries.value.map(row => [row.threadId, row.metrics.totalTokens]), [['B', 220], ['A', 120]]);
  assert.equal(f.failure.value, '');
  assert.equal(f.pending.value, false);
  assert.deepEqual(focused, [['button[data-usage-thread="A"]', 280, true]]);
});

test('同一续页的零用量与历史缺失分别进详情，返回保留原行、状态和位置', async t => {
  const partial = { status: 'partial', coverage: { ...coverage, missingSources: 1, unavailableThreads: 1 } };
  const items = [
    { threadId: 'empty', title: '暂无用量', status: 'empty', metrics: zeroMetrics },
    { threadId: 'missing', title: '历史缺失', status: 'unavailable', metrics: null },
  ];
  const f = fixture(t, url => {
    const { pathname, searchParams } = new URL(url, 'http://fixture');
    if (searchParams.has('cursor')) return response(url, { ...partial, items, nextCursor: null });
    const item = items.find(row => pathname === '/api/threads/' + row.threadId + '/usage');
    if (!item) return response(url, partial);
    const { threadId, title, status, metrics } = item;
    return response(url, {
      ...(metrics ? {} : partial), scope: { kind: 'thread', threadId, title }, dataState: status,
      lifetime: metrics, today: metrics, selected: metrics, topThreads: [],
    });
  });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  const query = new URL(f.calls.at(-1).url, 'http://fixture').search;
  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  const rows = f.entries.value;
  const before = f.calls.length;
  assert.deepEqual(rows.slice(1).map(row => f.compact(row.metrics?.totalTokens)), ['0', '未记录']);
  f.scroller.value.scrollTop = 320;

  for (const row of rows.slice(1)) {
    f.openThread(row); await settle();
    assert.equal(f.scopeLabel.value, row.title);
    assert.equal(f.data.value.dataState, row.status);
    assert.deepEqual(f.data.value.selected, row.metrics);
    assert.equal(f.failure.value, '');
    assert.equal(f.back(), true); await settle();
    assert.equal(f.entries.value, rows);
    assert.equal(f.listLoaded.value, true);
    assert.equal(f.listData.value.status, 'partial');
    assert.equal(f.listData.value.coverage.unavailableThreads, 1);
    assert.equal(f.nextCursor.value, null);
    assert.deepEqual(focused.at(-1), ['button[data-usage-thread="' + row.threadId + '"]', 320, true]);
  }
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [
    '/api/threads/empty/usage' + query, '/api/threads/missing/usage' + query,
  ]);
});

test('多页返回只读一次首页，新快照不混入旧页，手动刷新才替换', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let revision = 0, refreshing = true;
  const f = fixture(t, url => response(url, { generatedAt: `2026-12-05T00:00:0${revision}Z`, refreshing }));
  f.props.visible = true; await settle(); f.selectTab('threads'); await settle();
  await f.loadThreads(true); await settle();
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  f.props.visible = false; await settle();
  const before = f.calls.length;
  refreshing = false; revision = 1;
  f.props.visible = true; await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.has('cursor'), false);
  assert.equal(f.entries.value.length, 2);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.listData.value.refreshing, false);
  t.mock.timers.tick(1000); await settle();
  assert.equal(f.calls.length, before + 1, '后台整理完成后不能继续每秒轮询');
  await f.load(true); await settle();
  assert.equal(f.entries.value.length, 1);
  assert.equal(f.listHasUpdates.value, false);
  revision = 2;
  await f.loadThreads(true); await settle();
  assert.equal(f.entries.value.length, 1, '排序变化时不能拼接不同快照');
  assert.equal(f.listHasUpdates.value, true);
});

test('同日第 31 条升到榜首，旧游标返回空页后按新首页续读，不漏掉原第 30 条', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rows = Array.from({ length: 30 }, (_, index) => {
    const threadId = 'T' + String(index + 1).padStart(2, '0');
    return { threadId, title: threadId, metrics };
  });
  const promoted = {
    threadId: 'T31', title: 'T31',
    metrics: { ...metrics, inputTokens: metrics.inputTokens + 1, totalTokens: metrics.totalTokens + 1 },
  };
  const generatedAt = '2026-12-05T00:00:01Z';
  let reordered = false;
  const f = fixture(t, url => {
    const { pathname, searchParams } = new URL(url, 'http://fixture');
    if (pathname !== '/api/usage/threads') return response(url);
    if (!reordered) return response(url, { items: rows, nextCursor: 'after-T30' });
    // 同日游标仍有效，T31 已排到旧边界之前，T30 之后没有记录。
    const cursor = searchParams.get('cursor');
    if (cursor === 'after-T30') return response(url, { generatedAt, items: [] });
    if (cursor === 'after-T29') return response(url, { generatedAt, items: [rows.at(-1)] });
    return response(url, { generatedAt, items: [promoted, ...rows.slice(0, 29)], nextCursor: 'after-T29' });
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  assert.equal(new URL(home, 'http://fixture').searchParams.get('limit'), '30');
  const before = f.calls.length;

  reordered = true;
  await f.loadThreads(true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.nextCursor.value, 'after-T30');
  await f.loadThreads(true);
  t.mock.timers.tick(9_999); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home + '&cursor=after-T30']);

  t.mock.timers.tick(1); await settle();
  assert.equal(f.listData.value.generatedAt, generatedAt);
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.entries.value.at(-1).threadId, 'T29');
  assert.equal(f.nextCursor.value, 'after-T29');
  assert.equal(f.canLoadMore.value, true);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home + '&cursor=after-T30', home, home + '&cursor=after-T29']);
  assert.deepEqual(f.entries.value, [promoted, ...rows]);
  assert.equal(f.nextCursor.value, null);
});

test('单页详情返回重查时换词，旧首页迟到不覆盖新词结果或结束新词续页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const generatedAt = '2026-12-05T00:00:01Z';
  let updated = false, finishOld, finishPage;
  const f = fixture(t, url => {
    if (!updated) return response(url);
    const { pathname, searchParams } = new URL(url, 'http://fixture');
    if (pathname !== '/api/usage/threads') return response(url, { generatedAt });
    if (searchParams.get('search') === '测试') return new Promise(resolve => {
      finishOld = () => resolve(response(url, { generatedAt, nextCursor: 'obsolete' }));
    });
    if (searchParams.get('cursor') === 'new-next') return new Promise(resolve => {
      finishPage = () => resolve(response(url, { generatedAt, items: [{ threadId: 'N2', title: '周报二', metrics }] }));
    });
    return response(url, { generatedAt, items: [{ threadId: 'N1', title: '周报一', metrics }], nextCursor: 'new-next' });
  });
  f.props.visible = true; await settle();
  const query = new URL(f.calls.at(-1).url, 'http://fixture').search;
  const list = '/api/usage/threads' + query + '&limit=30&search=';
  const oldHome = list + encodeURIComponent('测试');
  const newHome = list + encodeURIComponent('周报');
  const before = f.calls.length;
  f.search.value = '测试';
  f.selectTab('threads'); await settle();
  const rows = f.entries.value;
  updated = true;
  f.openThread(rows[0]); await settle();
  assert.equal(f.back(), true); await settle();
  const check = f.calls.at(-1);
  assert.equal(check.signal.aborted, false);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.listLoading.value, true);

  f.inputSearch('周报');
  assert.equal(check.signal.aborted, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.canLoadMore.value, false);
  await f.loadThreads(true);
  t.mock.timers.tick(249); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [oldHome, '/api/threads/T1/usage' + query, oldHome]);
  const beforeSearch = f.calls.length;
  t.mock.timers.tick(1); await settle();
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.nextCursor.value, 'new-next');

  const page = f.loadThreads(true);
  const pageRequest = f.calls.at(-1);
  finishOld(); await settle();
  assert.equal(pageRequest.signal.aborted, false);
  assert.equal(f.listLoading.value, true);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['N1']);
  assert.equal(f.nextCursor.value, 'new-next');
  finishPage(); await page;
  assert.deepEqual(f.calls.slice(beforeSearch).map(call => call.url), [newHome, newHome + '&cursor=new-next']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['N1', 'N2']);
  assert.equal(f.nextCursor.value, null);
  assert.equal(f.pending.value, false);
});

test('多页定时检查遇到后台整理，同一快照完成后恢复十秒轮询并沿原游标续页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refreshing = false;
  const f = fixture(t, url => ({ ...pagedResponse(url, false), refreshing }), { embedded: true });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const before = f.calls.length;

  refreshing = true;
  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before);
  t.mock.timers.tick(1);
  assert.equal(f.listLoading.value, true);
  assert.equal(f.moreLoading.value, false);
  assert.equal(f.canLoadMore.value, false);
  await f.loadThreads(true);
  await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.listData.value.refreshing, true);
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');

  refreshing = false;
  t.mock.timers.tick(999); await settle();
  assert.equal(f.calls.length, before + 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.listData.value.refreshing, false);
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.entries.value, rows);
  assert.equal(f.canLoadMore.value, true);

  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before + 2);
  t.mock.timers.tick(1); await settle();
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home, home, home + '&cursor=last']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
  assert.equal(f.nextCursor.value, null);
});

test('多页整理中首页检查失败仍每秒重查，整理完成改为十秒，隐藏暂停并保留手动重试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refreshing = true, failure = '';
  const f = fixture(t, url => {
    if (failure) throw new Error(failure);
    const result = pagedResponse(url, false);
    result.refreshing = refreshing;
    if (!refreshing) result.generatedAt = '2026-12-05T00:00:01Z';
    return result;
  });
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  f.search.value = '原词';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const snapshot = f.listData.value;
  failure = '手动刷新失败';
  await f.load(true);
  assert.equal(f.failure.value, failure);
  const before = f.calls.length;

  failure = '后台检查失败';
  t.mock.timers.tick(999); await settle();
  assert.equal(f.calls.length, before);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.listData.value, snapshot);
  assert.equal(f.entries.value, rows);
  assert.equal(f.failure.value, '手动刷新失败');
  assert.equal(f.pending.value, false);

  failure = '';
  refreshing = false;
  t.mock.timers.tick(999); await settle();
  assert.equal(f.calls.length, before + 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.calls.length, before + 2);
  assert.deepEqual(f.listData.value, { ...snapshot, refreshing: false });
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.failure.value, '手动刷新失败');
  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before + 2);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home, home]);

  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  t.mock.timers.tick(30000); await settle();
  assert.equal(f.calls.length, before + 3);
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.equal(f.calls.length, before + 4);
  assert.equal(f.entries.value, rows);
  assert.equal(f.listData.value.generatedAt, snapshot.generatedAt);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.failure.value, '手动刷新失败');
  await f.load(true);
  assert.deepEqual(f.calls.slice(before + 3).map(call => call.url), [home, home]);
  assert.equal(f.failure.value, '');
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.listData.value.generatedAt, '2026-12-05T00:00:01Z');
  assert.equal(f.nextCursor.value, 'next');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
});

test('多页整理中自动检查切后台后，新完成回执胜过迟到的整理中旧回执并恢复十秒轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refreshing = true;
  let hold = false;
  const pending = [];
  const makeResponse = (url, overrides = {}) => ({
    ...pagedResponse(url, false),
    refreshing,
    ...overrides,
  });
  const f = fixture(t, url => {
    if (hold) return new Promise(resolve => pending.push({ url, resolve: overrides => resolve(makeResponse(url, overrides)) }));
    return makeResponse(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const snapshot = f.listData.value;
  const before = f.calls.length;

  hold = true;
  t.mock.timers.tick(1000); await settle();
  const old = f.calls.at(-1);
  assert.equal(old.url, home);
  assert.equal(f.pending.value, true);

  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  assert.equal(old.signal.aborted, true);
  assert.equal(f.pending.value, false);
  assert.equal(f.calls.length, before + 1);

  refreshing = false;
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  const current = f.calls.at(-1);
  assert.equal(current.url, home);
  assert.equal(current.signal.aborted, false);
  assert.equal(f.pending.value, true);
  assert.equal(pending.length, 2);

  pending[1].resolve({ generatedAt: '2026-12-05T00:00:01Z', refreshing: false });
  await settle();
  assert.equal(f.pending.value, false);
  assert.equal(f.listData.value.generatedAt, snapshot.generatedAt, '后台检查不替换已读快照');
  assert.equal(f.listData.value.refreshing, false);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');

  pending[0].resolve({ generatedAt: snapshot.generatedAt, refreshing: true });
  await settle();
  assert.equal(f.listData.value.refreshing, false, '迟到的整理中回执不能恢复每秒轮询');
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.pending.value, false);

  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before + 2, '新完成回执应安排十秒检查');
  hold = false;
  t.mock.timers.tick(1); await settle();
  assert.equal(f.calls.length, before + 3);
  assert.equal(f.calls.at(-1).url, home);
});

test('多页后台检查不清手动刷新失败，重试换新后单页后台成功能清错', async t => {
  let fail = false, changed = false, hold = false, finish;
  const f = fixture(t, url => {
    if (fail) throw new Error('刷新未完成');
    const result = pagedResponse(url, false);
    if (changed) result.generatedAt = '2026-12-05T00:00:01Z';
    if (hold) return new Promise(resolve => { finish = () => resolve(result); });
    return result;
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const snapshot = f.listData.value;
  changed = true;
  await f.load();
  assert.equal(f.listHasUpdates.value, true);
  fail = true;
  await f.load(true);
  assert.equal(f.failure.value, '刷新未完成');

  fail = false;
  hold = true;
  const before = f.calls.length;
  const checking = f.load();
  assert.equal(f.pending.value, true);
  assert.equal(f.failure.value, '刷新未完成');
  const request = f.calls.at(-1);
  f.refreshUsage();
  assert.equal(request.signal.aborted, false);
  assert.equal(f.calls.length, before + 1);
  finish(); await checking;
  assert.equal(f.failure.value, '刷新未完成');
  assert.equal(f.listData.value, snapshot, '整理状态未变时沿用已读快照');
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.listHasUpdates.value, true);
  hold = false;
  await f.refreshUsage();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home]);
  assert.equal(f.failure.value, '');
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.entries.value.length, 1);
  assert.equal(f.nextCursor.value, 'next');

  fail = true;
  await f.load(true);
  assert.equal(f.failure.value, '刷新未完成');
  fail = false;
  await f.load();
  assert.equal(f.failure.value, '');
});

for (const crossDay of [false, true]) {
  test(`多页刷新失败后从详情返回（${crossDay ? '跨日' : '同快照'}），保留原行和首页重试`, async t => {
    let failure = '', periodEnd = '2026-12-05';
    const f = fixture(t, url => {
      if (failure && url.startsWith('/api/usage/threads?')) throw new Error(failure);
      return { ...pagedResponse(url, false), periodEnd };
    });
    f.props.visible = true; await settle();
    f.selectDate('2026-12-04'); await settle();
    f.search.value = ' 测试 ';
    f.selectTab('threads'); await settle();
    const home = f.calls.at(-1).url;
    await f.loadThreads(true);
    const rows = f.entries.value;
    failure = '手动刷新失败';
    await f.load(true);
    assert.equal(f.failure.value, failure);

    const focused = recordRowFocus(f);
    f.scroller.value.scrollTop = 320;
    if (crossDay) periodEnd = '2026-12-06';
    f.openThread(rows[1]); await settle();
    assert.equal(f.data.value.scope.threadId, 'T2');
    assert.equal(f.failure.value, '');
    const before = f.calls.length;
    failure = '后台核对失败';
    assert.equal(f.back(), true);
    assert.equal(f.pending.value, crossDay);
    assert.equal(f.failure.value, '手动刷新失败');
    await settle();
    assert.deepEqual(f.calls.slice(before).map(call => call.url), crossDay ? [home] : []);
    assert.deepEqual(focused, [['button[data-usage-thread="T2"]', 320, true]]);
    assert.equal(f.pending.value, false);
    assert.equal(f.entries.value, rows);
    assert.equal(f.nextCursor.value, 'last');
    assert.equal(f.listData.value.periodEnd, '2026-12-05');
    assert.equal(f.listHasUpdates.value, crossDay);
    assert.equal(f.canLoadMore.value, !crossDay);
    assert.equal(f.failure.value, '手动刷新失败');

    failure = '';
    const beforePage = f.calls.length;
    await f.loadThreads(true);
    if (crossDay) {
      assert.equal(f.calls.length, beforePage, '已知跨日，即使后台核对失败也不重放旧游标');
      await f.load();
      assert.equal(f.entries.value, rows);
      assert.equal(f.listHasUpdates.value, true);
    } else {
      assert.equal(f.calls.length, beforePage + 1);
      assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('cursor'), 'last');
      assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
    }
    assert.equal(f.failure.value, '手动刷新失败');
    const beforeRetry = f.calls.length;
    await f.load(true);
    assert.deepEqual(f.calls.slice(beforeRetry).map(call => call.url), [home]);
    assert.equal(f.failure.value, '');
    assert.equal(f.listHasUpdates.value, false);
    assert.equal(f.listData.value.periodEnd, periodEnd);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
    assert.equal(f.nextCursor.value, 'next');
    assert.equal(focused.length, 1);
  });
}

test('首页和续页重试被详情打断，迟到成功不撤销原列表的两个重试入口', async t => {
  let fail = false, hold = false, finish;
  const f = fixture(t, url => {
    if (hold && url.startsWith('/api/usage/threads?')) {
      return new Promise(resolve => { finish = () => resolve(pagedResponse(url, false)); });
    }
    if (fail && url.startsWith('/api/usage/threads?') && !url.includes('cursor=')) throw new Error('刷新失败');
    return pagedResponse(url, fail);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  fail = true;
  await f.loadThreads(true);
  const last = f.calls.at(-1).url;
  await f.load(true);
  assert.equal(f.failure.value, '刷新失败');
  assert.equal(f.appendError.value, '第三页读取失败');

  fail = false;
  hold = true;
  for (const url of [home, last]) {
    const retry = url === home ? f.load(true) : f.loadThreads(true);
    const request = f.calls.at(-1);
    assert.equal(request.url, url);
    f.openThread(rows[1]); await settle();
    assert.equal(request.signal.aborted, true);
    assert.equal(f.failure.value, '');
    assert.equal(f.appendError.value, '');
    const before = f.calls.length;
    assert.equal(f.back(), true); await settle();
    finish(); await retry;
    assert.equal(f.calls.length, before);
    assert.equal(f.entries.value, rows);
    assert.equal(f.nextCursor.value, 'last');
    assert.equal(f.failure.value, '刷新失败');
    assert.equal(f.appendError.value, '第三页读取失败');
  }

  hold = false;
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '');
  assert.equal(f.failure.value, '刷新失败');
  await f.load(true);
  assert.equal(f.failure.value, '');
  assert.deepEqual(f.calls.slice(-2).map(call => call.url), [last, home]);
});

test('第二页首次失败后回前台只读首页，同快照保留原行和续页提示，手动重试再读第二页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failPage = true;
  const f = fixture(t, url => {
    if (failPage && new URL(url, 'http://fixture').searchParams.has('cursor')) throw new Error('第二页读取失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  const second = home + '&cursor=next';
  const before = f.calls.length;
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第二页读取失败');

  failPage = false;
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  t.mock.timers.tick(10000); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [second]);
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [second, home]);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
  assert.equal(f.failure.value, '');
  assert.equal(f.appendError.value, '第二页读取失败');
  assert.equal(f.canLoadMore.value, true);

  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [second, home, second]);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  assert.equal(f.appendError.value, '');
  assert.equal(f.nextCursor.value, null);
});

test('翻页失败后同一快照整理完成，保留原错误、已读页和游标，重复重试只续载一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true, refreshing = true;
  const f = fixture(t, url => ({ ...pagedResponse(url, fail), refreshing }));
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  await f.loadThreads(true);
  const failedPage = f.calls.at(-1).url;
  assert.equal(failedPage, home + '&cursor=last');
  assert.equal(f.listError.value, '');
  assert.equal(f.listLoading.value, false);
  assert.equal(f.appendError.value, '第三页读取失败');

  assert.equal(f.listData.value.refreshing, true);
  const afterFailure = f.calls.length;
  refreshing = false;
  t.mock.timers.tick(1000);
  assert.equal(f.listLoading.value, true);
  assert.equal(f.moreLoading.value, false);
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.appendError.value, '第三页读取失败');
  await f.loadThreads(true);
  await settle();
  assert.deepEqual(f.calls.slice(afterFailure).map(call => call.url), [home]);
  assert.equal(f.listData.value.refreshing, false);
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.appendError.value, '第三页读取失败');

  const focused = recordRowFocus(f);
  f.scroller.value.scrollTop = 240;
  f.openThread(rows[1]); await settle();
  const before = f.calls.length;
  assert.equal(f.back(), true); await settle();
  assert.deepEqual(focused, [['button[data-usage-thread="T2"]', 240, true]]);
  assert.equal(f.scroller.value.scrollTop, 240);
  assert.equal(f.appendError.value, '第三页读取失败');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.canLoadMore.value, true);
  fail = false;
  await Promise.all([f.loadThreads(true), f.loadThreads(true)]);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [failedPage]);
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
  assert.equal(f.nextCursor.value, null);
});

test('末页失败后详情读到当日新快照，返回立即撤销旧重试，手动刷新后才按新首页续页', async t => {
  let updated = false;
  const generatedAt = '2026-12-05T00:00:01Z';
  const f = fixture(t, url => {
    if (!updated) return pagedResponse(url, true);
    const result = response(url, { generatedAt });
    if (result.nextCursor) result.nextCursor = 'fresh';
    return result;
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const snapshot = f.listData.value;
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第三页读取失败');
  assert.equal(f.nextCursor.value, 'last');

  updated = true;
  f.openThread(rows[1]); await settle();
  assert.equal(f.data.value.periodEnd, snapshot.periodEnd);
  assert.notEqual(f.data.value.generatedAt, snapshot.generatedAt);
  const before = f.calls.length;
  assert.equal(f.back(), true);
  assert.equal(f.listLoading.value, true);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.appendError.value, '');
  await settle();
  assert.equal(f.entries.value, rows);
  assert.equal(f.listData.value, snapshot);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.canLoadMore.value, false);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);

  await f.load(true);
  assert.equal(f.listHasUpdates.value, false);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
  assert.equal(f.listData.value.generatedAt, generatedAt);
  assert.equal(f.nextCursor.value, 'fresh');
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home, home + '&cursor=fresh']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
});

test('第三页在途时切换时间范围再改回，同筛选的旧成功不追加行或替换新游标', async t => {
  let finishOldPage;
  const f = fixture(t, url => {
    const { searchParams } = new URL(url, 'http://fixture');
    const cursor = searchParams.get('cursor');
    if (cursor === 'last' && !finishOldPage) {
      return new Promise(resolve => {
        finishOldPage = () => resolve({ ...pagedResponse(url, false), nextCursor: 'obsolete' });
      });
    }
    if (finishOldPage && searchParams.get('period') === '7d' && !cursor) return response(url, { nextCursor: 'fresh' });
    return pagedResponse(url, false);
  }, { embedded: true });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  f.search.value = ' 测试 ';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const before = f.calls.length;
  const oldPage = f.loadThreads(true);
  const request = f.calls.at(-1);
  assert.equal(request.url, home + '&cursor=last');
  const rangeSelect = {};
  f.document.activeElement = rangeSelect;
  f.period.value = '30d'; f.changePeriod(); await settle();
  assert.equal(request.signal.aborted, true);
  assert.equal(f.listData.value.period, '30d');
  f.period.value = '7d'; f.changePeriod(); await settle();
  const rows = f.entries.value;
  assert.equal(f.listData.value.period, '7d');
  assert.deepEqual(rows.map(row => row.threadId), ['T1']);
  assert.equal(f.nextCursor.value, 'fresh');

  finishOldPage(); await oldPage; await settle();
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'fresh');
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.failure.value, '');
  assert.equal(f.appendError.value, '');
  assert.equal(f.document.activeElement, rangeSelect);
  assert.deepEqual(focused, []);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [
    home + '&cursor=last', home.replace('period=7d', 'period=30d'), home, home + '&cursor=fresh',
  ]);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
});

test('续页重试中取消选日再从概览选回，旧失败不结束当前首页读取或覆盖重试', async t => {
  const date = '2026-12-04';
  let retrying = false, rejectOldPage, rejectHome;
  const f = fixture(t, url => {
    const { pathname, searchParams } = new URL(url, 'http://fixture');
    if (pathname === '/api/usage') return response(url, { daily: [{ date, metrics }] });
    if (retrying && searchParams.get('cursor') === 'last') return new Promise((_, reject) => { rejectOldPage = reject; });
    if (retrying && !searchParams.has('cursor') && searchParams.get('date') === date) return new Promise((_, reject) => { rejectHome = reject; });
    return pagedResponse(url, true);
  });
  const focused = recordRowFocus(f);
  f.props.visible = true; await settle();
  const overview = f.calls.at(-1).url;
  f.selectDate(date); await settle();
  const dayOverview = f.calls.at(-1).url;
  f.search.value = '原词';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  const allDays = new URL(home, 'http://fixture');
  allDays.searchParams.delete('date');
  await f.loadThreads(true);
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第三页读取失败');
  const last = f.calls.at(-1).url;
  const before = f.calls.length;
  retrying = true;
  const oldRetry = f.loadThreads(true);
  const request = f.calls.at(-1);
  f.selectDate(date); await settle();
  assert.equal(request.signal.aborted, true);
  assert.equal(f.listData.value.date, null);
  const rows = f.entries.value;
  f.selectTab('overview'); await settle();
  f.selectDate(date); await settle();
  f.selectTab('threads'); await settle();
  retrying = false;
  const current = f.calls.at(-1);
  assert.equal(current.url, home);
  assert.equal(f.stale.value, true);
  const searchInput = {};
  f.document.activeElement = searchInput;
  rejectOldPage(Object.assign(new ApiError('旧续页已过期'), { status: 401 }));
  await oldRetry; await settle();
  assert.equal(current.signal.aborted, false);
  assert.equal(f.pending.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.appendError.value, '');
  assert.equal(f.failure.value, '');
  assert.deepEqual(f.emitted, []);

  rejectHome(new Error('选日首页失败')); await settle();
  assert.equal(f.pending.value, false);
  assert.equal(f.failure.value, '选日首页失败');
  assert.equal(f.entries.value, rows);
  assert.equal(f.canLoadMore.value, false);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [
    last, allDays.pathname + allDays.search, overview, dayOverview, home,
  ]);
  assert.equal(f.document.activeElement, searchInput);
  assert.deepEqual(focused, []);

  const beforeRetry = f.calls.length;
  await f.load(true);
  assert.equal(f.listData.value.date, date);
  assert.equal(f.stale.value, false);
  assert.equal(f.failure.value, '');
  assert.equal(f.appendError.value, '');
  assert.equal(f.nextCursor.value, 'next');
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(beforeRetry).map(call => call.url), [home, home + '&cursor=next']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
});

test('在概览切换范围后，返回同一快照的对话明细不沿用旧翻页错误', async t => {
  const f = fixture(t, url => {
    if (new URL(url, 'http://fixture').searchParams.has('cursor')) throw new Error('翻页失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '翻页失败');
  f.selectTab('overview'); await settle();
  f.period.value = '30d'; f.changePeriod(); await settle();
  f.selectTab('threads'); await settle();
  assert.equal(f.listData.value.period, '30d');
  assert.equal(f.appendError.value, '');
});

test('概览刷新失败后从排行进入单对话，返回只恢复并重试原概览', async t => {
  let failure = '';
  const f = fixture(t, url => {
    if (failure) throw new Error(failure);
    return response(url);
  });
  f.props.visible = true; await settle();
  f.period.value = '30d'; f.changePeriod(); await settle();
  const overview = f.data.value;
  const overviewUrl = f.calls.at(-1).url;
  failure = '概览刷新失败';
  await f.load(true);
  assert.equal(f.failure.value, '概览刷新失败');
  assert.equal(f.data.value, overview);

  failure = '';
  f.openThread(f.data.value.topThreads[0]); await settle();
  assert.equal(f.data.value.scope.threadId, 'T1');
  assert.equal(f.failure.value, '');
  failure = '单对话刷新失败';
  f.period.value = 'today'; f.changePeriod(); await settle();
  assert.equal(f.failure.value, '单对话刷新失败');

  const before = f.calls.length;
  assert.equal(f.back(), true); await settle();
  assert.equal(f.calls.length, before);
  assert.equal(f.data.value, overview);
  assert.equal(f.failure.value, '概览刷新失败');
  assert.equal(f.pending.value, false);
  failure = '';
  await f.load(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [overviewUrl]);
  assert.equal(f.failure.value, '');
});

test('单对话读到新快照，返回自动重查概览并用本次错误替换原提示', async t => {
  let failure = '';
  const f = fixture(t, url => {
    if (url.startsWith('/api/threads/')) return response(url, { generatedAt: '2026-12-05T00:00:01Z' });
    if (failure) throw new Error(failure);
    return response(url);
  });
  f.props.visible = true; await settle();
  const overview = f.data.value;
  failure = '上次刷新失败';
  await f.load(true);
  assert.equal(f.failure.value, '上次刷新失败');
  f.openThread(overview.topThreads[0]); await settle();
  const before = f.calls.length;
  failure = '重新读取失败';
  assert.equal(f.back(), true);
  assert.equal(f.pending.value, true);
  assert.equal(f.failure.value, '');
  await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [f.calls[0].url]);
  assert.equal(f.data.value, overview);
  assert.equal(f.failure.value, '重新读取失败');
  assert.equal(f.pending.value, false);
});

test('首屏刷新失败后切入单对话，返回恢复父列表错误和重试入口', async t => {
  let fail = false;
  const f = fixture(t, url => {
    const parsed = new URL(url, 'http://fixture');
    if (fail && parsed.pathname === '/api/usage/threads' && !parsed.searchParams.has('cursor')) throw new Error('首页刷新失败');
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const listUrl = f.calls.at(-1).url;
  fail = true;
  await f.load(true); await settle();
  assert.equal(f.listError.value, '首页刷新失败');
  assert.equal(f.failure.value, '首页刷新失败');
  f.openThread(f.entries.value[0]); await settle();
  assert.equal(f.failure.value, '');
  const before = f.calls.length;
  assert.equal(f.back(), true); await settle();
  assert.equal(f.listError.value, '首页刷新失败');
  assert.equal(f.failure.value, '首页刷新失败');
  assert.equal(f.pending.value, false);
  assert.equal(f.entries.value[0].threadId, 'T1');
  fail = false;
  await f.load(true); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [listUrl]);
  assert.equal(f.listError.value, '');
  assert.equal(f.failure.value, '');
  assert.equal(f.entries.value[0].threadId, 'T1');
});

test('更新请求被单对话打断，旧页失败晚到不污染明细或父列表', async t => {
  let rejectRefresh;
  let refreshPending = false;
  const f = fixture(t, url => {
    const parsed = new URL(url, 'http://fixture');
    if (refreshPending && parsed.pathname === '/api/usage/threads' && !parsed.searchParams.has('cursor')) {
      return new Promise((_, reject) => { rejectRefresh = () => reject(new Error('旧页刷新失败')); });
    }
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  refreshPending = true;
  const pending = f.load(true);
  await settle();
  assert.equal(f.listLoading.value, true);
  f.openThread(f.entries.value[0]); await settle();
  assert.equal(f.error.value, '');
  rejectRefresh();
  await pending; await settle();
  assert.equal(f.error.value, '');
  assert.equal(f.listError.value, '');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.listError.value, '');
  assert.equal(f.entries.value[0].threadId, 'T1');
  assert.equal(f.nextCursor.value, 'next');
});

test('关闭面板中止刷新，隐藏和迟到失败都不干预外部焦点', async t => {
  let rejectRefresh;
  let refreshing = false;
  const f = fixture(t, url => {
    if (refreshing && url.startsWith('/api/usage/threads?')) {
      return new Promise((_, reject) => { rejectRefresh = () => reject(new Error('关闭后旧页失败')); });
    }
    return response(url);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  refreshing = true;
  const pending = f.load(true); await settle();
  assert.equal(f.listLoading.value, true);
  const otherButton = {};
  f.document.activeElement = otherButton;
  f.props.visible = false; await settle();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  assert.equal(f.pending.value, false);
  assert.equal(f.document.activeElement, otherButton);
  rejectRefresh();
  await pending; await settle();
  assert.equal(f.document.activeElement, otherButton);
  assert.equal(f.listError.value, '');
  assert.equal(f.appendError.value, '');
});

async function reopenLastPageRetry(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retries = [];
  let failedPage;
  const f = fixture(t, url => {
    if (url === failedPage) return new Promise((resolve, reject) => retries.push({ resolve, reject }));
    return pagedResponse(url, true);
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  await f.loadThreads(true);
  failedPage = f.calls.at(-1).url;
  assert.equal(failedPage, home + '&cursor=last');
  assert.equal(f.appendError.value, '第三页读取失败');

  const before = f.calls.length;
  const oldRetry = f.loadThreads(true);
  const old = f.calls.at(-1);
  f.props.visible = false; await settle();
  assert.equal(old.signal.aborted, true);
  f.props.visible = true; await settle();
  assert.equal(f.appendError.value, '第三页读取失败');
  assert.equal(f.canLoadMore.value, true);
  const currentRetry = f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [failedPage, home, failedPage]);
  return { f, home, failedPage, rows, retries, oldRetry, currentRetry };
}

test('末页重试中关闭再重开，旧 401 不结束同一游标的新重试或触发过期', async t => {
  const { f, failedPage, rows, retries, oldRetry, currentRetry } = await reopenLastPageRetry(t);
  const current = f.calls.at(-1);
  retries[0].reject(Object.assign(new ApiError('旧重试过期'), { status: 401 }));
  await oldRetry;
  assert.deepEqual(f.emitted, []);
  assert.equal(current.signal.aborted, false);
  assert.equal(f.listLoading.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.appendError.value, '第三页读取失败');

  retries[1].resolve(pagedResponse(failedPage, false));
  await currentRetry;
  assert.equal(f.listLoading.value, false);
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
  assert.equal(f.nextCursor.value, null);
});

test('重开后同一末页重试先失败，旧成功不覆盖新错误、拼入末页或推迟首页轮询', async t => {
  const { f, home, failedPage, rows, retries, oldRetry, currentRetry } = await reopenLastPageRetry(t);
  retries[1].reject(new Error('新重试失败'));
  await currentRetry;
  assert.equal(f.appendError.value, '新重试失败');
  const before = f.calls.length;

  t.mock.timers.tick(500);
  retries[0].resolve(pagedResponse(failedPage, false));
  await oldRetry;
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.canLoadMore.value, true);
  assert.equal(f.appendError.value, '新重试失败');
  assert.equal(f.failure.value, '');

  t.mock.timers.tick(9499); await settle();
  assert.equal(f.calls.length, before);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.appendError.value, '新重试失败');
  assert.equal(f.entries.value, rows);

  const retry = f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, failedPage]);
  retries[2].resolve(pagedResponse(failedPage, false));
  await retry;
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
  assert.equal(f.nextCursor.value, null);
});

test('本机用量重开后旧刷新晚到，不结束新检查或提前恢复轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [];
  let hold = false;
  const f = fixture(t, url => {
    if (hold) return new Promise(resolve => { replies.push(overrides => resolve(response(url, overrides))); });
    return pagedResponse(url, false);
  }, { embedded: true });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const before = f.calls.length;
  hold = true;
  const old = f.load(true);
  f.props.visible = false; await settle();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, before + 1);
  f.props.visible = true; await settle();
  const current = f.calls.at(-1);
  replies[0]({ periodEnd: '2026-12-06' }); await old;
  t.mock.timers.tick(10000); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home]);
  assert.equal(current.signal.aborted, false);
  assert.equal(f.pending.value, true);
  assert.equal(f.entries.value, rows);
  assert.equal(f.listHasUpdates.value, false);

  hold = false;
  replies[1]({}); await settle();
  assert.equal(f.pending.value, false);
  assert.equal(f.nextCursor.value, 'last');
  t.mock.timers.tick(9999); await settle();
  assert.equal(f.calls.length, before + 2);
  t.mock.timers.tick(1); await settle();
  assert.deepEqual(f.calls.slice(before + 2).map(call => call.url), [home]);
});

test('跨日翻页不拼接旧时间范围，搜索失败保留原列表', async t => {
  let nextDay = false, failSearch = false;
  const f = fixture(t, url => {
    if (failSearch && new URL(url, 'http://fixture').searchParams.has('search')) throw new Error('搜索失败');
    return response(url, { periodEnd: nextDay ? '2026-12-06' : '2026-12-05' });
  });
  f.props.visible = true; await settle(); f.selectTab('threads'); await settle();
  nextDay = true; await f.loadThreads(true); await settle();
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.entries.value.length, 1);
  failSearch = true; f.search.value = '新标题'; await f.loadThreads(); await settle();
  assert.equal(f.stale.value, true);
  assert.equal(f.entries.value[0].title, '测试对话');
  assert.equal(f.listError.value, '搜索失败');
});

for (const refreshFirst of [false, true]) {
  test(`跨日后桥接拒绝旧末页游标，${refreshFirst ? '立即刷新失败后重试首页，再按新游标续页' : '首页检查保留已读行，手动刷新后才用新游标'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mismatch = '分页位置与筛选不一致，请重新加载。';
    let nextDay = false, failRefresh = false;
    const f = fixture(t, url => {
      if (!nextDay) return pagedResponse(url, false);
      const cursor = new URL(url, 'http://fixture').searchParams.get('cursor');
      if (cursor === 'last') throw Object.assign(new ApiError(mismatch), { status: 400 });
      if (!cursor && failRefresh) throw new Error('首页刷新失败');
      return response(url, { periodEnd: '2026-12-06', nextCursor: cursor ? null : 'today-next' });
    });
    f.props.visible = true; await settle();
    f.search.value = '测试';
    f.selectTab('threads'); await settle();
    const home = f.calls.at(-1).url;
    await f.loadThreads(true);
    const rows = f.entries.value;
    const before = f.calls.length;

    nextDay = true;
    await f.loadThreads(true);
    assert.equal(f.appendError.value, mismatch);
    assert.equal(f.failure.value, '');
    assert.deepEqual(f.emitted, []);
    assert.equal(f.entries.value, rows);
    if (refreshFirst) {
      failRefresh = true;
      await f.load(true);
      failRefresh = false;
      assert.equal(f.failure.value, '首页刷新失败');
      assert.equal(f.appendError.value, mismatch);
      assert.equal(f.pending.value, false);
    } else {
      t.mock.timers.tick(9999); await settle();
      assert.equal(f.calls.length, before + 1);
      t.mock.timers.tick(1); await settle();
      assert.equal(f.listHasUpdates.value, true);
      assert.equal(f.canLoadMore.value, false);
      assert.equal(f.appendError.value, '');
      await f.loadThreads(true);
    }
    assert.equal(f.entries.value, rows);
    assert.equal(f.listData.value.periodEnd, '2026-12-05');
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [home + '&cursor=last', home]);

    await f.load(true);
    assert.equal(f.failure.value, '');
    assert.equal(f.appendError.value, '');
    assert.equal(f.listData.value.periodEnd, '2026-12-06');
    assert.equal(f.nextCursor.value, 'today-next');
    assert.equal(f.canLoadMore.value, true);
    assert.equal(f.listHasUpdates.value, false);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
    await f.loadThreads(true);
    assert.deepEqual(f.calls.slice(before + 2).map(call => call.url), [home, home + '&cursor=today-next']);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
    assert.equal(f.nextCursor.value, null);
  });
}

test('后台跨日后选定日期超出近七天，保留旧页直到用户查看整段时间', async t => {
  let nextDay = false;
  const f = fixture(t, url => {
    const { searchParams } = new URL(url, 'http://fixture');
    if (nextDay && searchParams.has('date')) throw new Error('日期不在所选范围内。');
    return response(url, { periodEnd: nextDay ? '2026-12-06' : '2026-12-05' });
  });
  f.props.visible = true; await settle();
  f.selectDate('2026-11-29'); await settle();
  f.search.value = '测试';
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  const rows = f.entries.value;
  const before = f.calls.length;
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  nextDay = true;
  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);
  assert.equal(f.failure.value, '日期不在所选范围内。');
  assert.equal(f.selectedDate.value, '2026-11-29');
  assert.equal(f.entries.value, rows);

  f.selectDate(f.selectedDate.value); await settle();
  const { searchParams } = new URL(f.calls.at(-1).url, 'http://fixture');
  assert.equal(f.calls.length, before + 2);
  assert.equal(searchParams.get('period'), '7d');
  assert.equal(searchParams.get('search'), '测试');
  assert.equal(searchParams.has('date') || searchParams.has('cursor'), false);
  assert.equal(f.failure.value, '');
  assert.equal(f.listData.value.periodEnd, '2026-12-06');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1']);
});

test('只读到首页时详情跨日，返回重查失败也不能按昨天的游标重试第二页', async t => {
  let nextDay = false, fail = true;
  const f = fixture(t, url => {
    const { pathname, searchParams } = new URL(url, 'http://fixture');
    if (fail && pathname === '/api/usage/threads' && (nextDay || searchParams.has('cursor'))) {
      throw new Error(nextDay ? '今日首页失败' : '第二页失败');
    }
    const result = response(url);
    if (nextDay) {
      result.periodEnd = '2026-12-06';
      if (result.nextCursor) result.nextCursor = 'today-next';
    }
    return result;
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  const home = f.calls.at(-1).url;
  await f.loadThreads(true);
  assert.equal(f.appendError.value, '第二页失败');
  nextDay = true;
  f.openThread(f.entries.value[0]); await settle();
  const before = f.calls.length;
  assert.equal(f.back(), true); await settle();
  assert.equal(f.failure.value, '今日首页失败');
  assert.equal(f.canLoadMore.value, false);
  assert.equal(f.appendError.value, '');
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.listData.value.periodEnd, '2026-12-05');
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home]);

  fail = false;
  await f.load(true);
  assert.equal(f.failure.value, '');
  assert.equal(f.listHasUpdates.value, false);
  assert.equal(f.listData.value.periodEnd, '2026-12-06');
  assert.equal(f.canLoadMore.value, true);
  await f.loadThreads(true);
  assert.deepEqual(f.calls.slice(before).map(call => new URL(call.url, 'http://fixture').searchParams.get('cursor')), [null, null, 'today-next']);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
});

test('单对话期间快照跨日，返回先检查首页但保留已读旧页', async t => {
  let revision = 0;
  const f = fixture(t, url => response(url, { periodEnd: revision ? '2026-12-06' : '2026-12-05' }));
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  await f.loadThreads(true); await settle();
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  const before = f.calls.length;
  revision = 1;
  f.openThread(f.entries.value[0]); await settle();
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').pathname, '/api/threads/T1/usage');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.calls.length, before + 2);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.has('cursor'), false);
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  assert.equal(f.listHasUpdates.value, true);
  assert.equal(f.listData.value.periodEnd, '2026-12-05');
});

test('日趋势方向键跨过无记录日期，切后台中止刷新，恢复时移除焦点图柱才回到已选日', async t => {
  let dates = ['2026-12-01', '2026-12-02', '2026-12-04'];
  const f = fixture(t, url => response(url, { daily: dates.map(date => ({ date, metrics })) }));
  f.props.visible = true; await settle();
  f.selectDate('2026-12-04'); await settle();
  assert.deepEqual(f.days.value.map(day => day.date), dates);
  assert.equal(f.chartTabDate.value, '2026-12-04');
  const before = f.calls.length;
  const bars = f.days.value.map(day => ({
    focus(options) {
      assert.equal(options.preventScroll, true);
      f.focusedDay.value = day.date;
    },
  }));
  bars[2].previousElementSibling = bars[1];
  bars[1].nextElementSibling = bars[2];
  const toolbar = { firstElementChild: bars[0], lastElementChild: bars[2] };
  for (const [key, from, to] of [['ArrowLeft', 2, 1], ['ArrowRight', 1, 2], ['Home', 2, 0], ['End', 0, 2], ['ArrowLeft', 2, 1]]) {
    let prevented = false;
    f.moveDayFocus({ key, target: bars[from], currentTarget: toolbar, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(f.chartTabDate.value, dates[to]);
  }
  assert.equal(f.calls.length, before);
  assert.equal(f.selectedDate.value, '2026-12-04');
  const restored = [];
  f.chartScroller.value.querySelector = selector => {
    assert.equal(selector, 'button[tabindex="0"]');
    const date = f.chartTabDate.value;
    return { focus(options) {
      assert.equal(options.preventScroll, true);
      restored.push(date);
      f.focusedDay.value = date;
    } };
  };
  await f.load(); await settle();
  assert.equal(f.chartTabDate.value, '2026-12-02');
  assert.deepEqual(restored, []);

  const visibleChart = f.data.value;
  dates = ['2026-12-01', '2026-12-04'];
  const pending = f.load();
  const interrupted = f.calls.at(-1);
  f.document.visibilityState = 'hidden'; f.visibilityChanged();
  await pending; await settle();
  assert.equal(interrupted.signal.aborted, true);
  assert.equal(f.data.value, visibleChart);
  assert.equal(f.chartTabDate.value, '2026-12-02');
  assert.deepEqual(restored, []);

  f.document.visibilityState = 'visible'; f.visibilityChanged(); await settle();
  assert.equal(f.calls.at(-1).url, interrupted.url);
  assert.deepEqual(restored, ['2026-12-04']);
  dates = ['2026-12-01'];
  await f.load(); await settle();
  assert.deepEqual(restored, ['2026-12-04', '2026-12-01']);
  const otherControl = {};
  f.document.activeElement = otherControl;
  dates = ['2026-12-02'];
  await f.load(); await settle();
  assert.equal(f.document.activeElement, otherControl);
  assert.equal(f.chartTabDate.value, '2026-12-02');
  assert.equal(restored.length, 2, '焦点已移到其他控件时不抢回');
  assert.equal(f.calls.length, before + 5, '回焦不额外发起查询');
});

test('本机今天的图表跨日后暂无记录，恢复时只设置新停靠点，不自动抢回焦点', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let result = { daily: [{ date: '2026-12-05', metrics }] };
  const f = fixture(t, url => response(url, result), { embedded: true });
  f.props.visible = true; await settle();
  f.period.value = 'today'; f.changePeriod(); await settle();
  const home = f.calls.at(-1).url;
  assert.equal(new URL(home, 'http://fixture').searchParams.get('period'), 'today');
  const before = f.calls.length;
  f.focusedDay.value = '2026-12-05';

  const periodEnd = '2026-12-06';
  result = { periodEnd, daily: [], topThreads: [], today: zeroMetrics, selected: zeroMetrics };
  // 无日记录时模板卸载图表，焦点随原图柱移除而退回页面。
  f.chartScroller.value = null;
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.data.value.periodEnd, periodEnd);
  assert.equal(f.focusedDay.value, '');
  assert.equal(f.chartTabDate.value, undefined);
  assert.equal(f.days.value.length, 0);
  assert.equal(f.failure.value, '');
  assert.equal(f.calls.length, before + 1);

  result = { periodEnd, generatedAt: '2026-12-06T00:00:10Z', daily: [{ date: periodEnd, metrics }] };
  const focused = [];
  f.chartScroller.value = { querySelector: () => ({ focus: () => focused.push(f.chartTabDate.value) }) };
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.chartTabDate.value, periodEnd);
  assert.equal(f.focusedDay.value, '');
  assert.deepEqual(focused, []);
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [home, home]);
});

test('图柱仅拆分可核对的输入输出，合计不符和缺失明细都显示灰柱提示', async t => {
  const daily = [
    { date: '2026-12-05', metrics: { ...metrics, totalTokens: 0, inputTokens: 0, outputTokens: 0 } },
    { date: '2026-12-04', metrics: { ...metrics, totalTokens: 8, inputTokens: 6, outputTokens: 2 } },
  ];
  const f = fixture(t, url => response(url, { daily: daily.slice() }));
  f.props.visible = true; await settle();
  assert.deepEqual(f.days.value.map(day => day.outputPercent), [25, 0]);
  assert.equal(f.hasUnknownDays.value, false);
  for (const inputTokens of [42, null]) {
    daily[1] = { date: '2026-12-04', metrics: { ...metrics, inputTokens } };
    await f.load(true);
    assert.equal(f.days.value[0].outputPercent, null);
    assert.equal(f.days.value[0].totalTokens, metrics.totalTokens);
    assert.equal(f.hasUnknownDays.value, true);
  }
});

test('主数字用 K M B 且保持未记录语义，精确值可读取', t => {
  const f = fixture(t);
  for (const [value, expected] of [[0, '0'], [999, '999'], [1234, '1.23K'], [999999, '1M'], [1234567, '1.23M'], [100000000, '100M'], [1000000000, '1B'], [null, '未记录']]) {
    assert.equal(f.compact(value), expected);
  }
  assert.equal(f.integer(1234567), '1,234,567');
});
