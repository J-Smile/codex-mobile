import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, shallowRef, watch } from 'vue';

const source = fs.readFileSync(new URL('../../apps/mobile/src/features/usage/UsagePanel.vue', import.meta.url), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const ast = ts.createSourceFile('UsagePanel.ts', source, ts.ScriptTarget.Latest, true);
const script = ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n');
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const settle = async () => { await nextTick(); await new Promise(resolve => setImmediate(resolve)); await nextTick(); };

const metrics = { totalTokens: 1234567, inputTokens: 1000000, outputTokens: 234567, cachedInputTokens: 100000, cacheWriteInputTokens: null, reasoningOutputTokens: 12000 };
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
class ApiError extends Error {}
function fixture(t, respond) {
  const props = reactive({ visible: false, initialThreadId: '', initialTitle: '', returnToChat: false });
  const cleanup = [], calls = [], emitted = [];
  const bindings = {
    computed, nextTick, ref, shallowRef, watch,
    defineProps: () => props, defineEmits: () => name => emitted.push(name), defineExpose: () => {},
    onMounted: () => {}, onBeforeUnmount: fn => cleanup.push(fn),
    document: { visibilityState: 'visible', querySelector: () => null, removeEventListener() {} },
    ApiError, threadUrl: (id, path) => '/api/threads/' + id + '/' + path,
    request: async (url, { signal }) => {
      calls.push({ url, signal });
      if (respond) return respond(url);
      return response(url);
    },
  };
  const scope = effectScope();
  const view = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { tab, period, selectedDate, search, scroller, chartScroller, days, hasUnknownDays, entries, nextCursor, threadId, backLabel, listError, appendError, failure, pending, listLoading, listLoaded, data, listData, stale, error, listHasUpdates, compact, integer, selectDate, selectTab, openThread, back, changePeriod, changeSearch, loadThreads, load, visibilityChanged };')(...Object.values(bindings)));
  view.scroller.value = { scrollTop: 0 };
  view.chartScroller.value = { scrollLeft: 0 };
  const unmount = () => { cleanup.splice(0).forEach(fn => fn()); scope.stop(); };
  t.after(unmount);
  return { props, ...view, calls, emitted, unmount, document: bindings.document };
}

test('重新进入用量保留栏目、范围、搜索、列表和位置，仍刷新当前数据', async t => {
  const f = fixture(t);
  f.props.visible = true;
  await settle();
  f.period.value = '30d';
  f.search.value = '测试';
  f.selectTab('threads');
  await settle();
  f.scroller.value.scrollTop = 180;
  f.props.visible = false;
  await settle();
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
  f.search.value = '匹配';
  f.changeSearch({ isComposing: false });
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
  f.search.value = 'abc'; f.changeSearch({ isComposing: false });
  f.changeSearch({ isComposing: true });
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before);
  f.search.value = ' 新词 ';
  f.changeSearch({ isComposing: false });
  await f.load(true);
  t.mock.timers.tick(300); await settle();
  assert.equal(f.calls.length, before + 1);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('search'), '新词');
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
  t.mock.timers.tick(1); await settle();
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

test('翻页失败保留已读页与游标，后台检查不清错误，重复重试只续载一次', async t => {
  let fail = true;
  const item = threadId => ({ threadId, title: threadId, metrics });
  const f = fixture(t, url => {
    const cursor = new URL(url, 'http://fixture').searchParams.get('cursor');
    if (cursor === 'next') return response(url, { items: [item('T1'), item('T2')], nextCursor: 'last' });
    if (cursor !== 'last') return response(url);
    if (fail) throw new Error('第三页读取失败');
    return response(url, { items: [item('T3')], nextCursor: null });
  });
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  await f.loadThreads(true);
  await f.loadThreads(true);
  assert.equal(f.listError.value, '');
  assert.equal(f.listLoading.value, false);
  await f.load();
  assert.equal(f.appendError.value, '第三页读取失败');
  f.scroller.value.scrollTop = 240;
  f.openThread(f.entries.value[1]); await settle();
  assert.equal(f.back(), true); await settle();
  assert.equal(f.scroller.value.scrollTop, 240);
  assert.equal(f.appendError.value, '第三页读取失败');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2']);
  assert.equal(f.nextCursor.value, 'last');
  const before = f.calls.length;
  fail = false;
  await Promise.all([f.loadThreads(true), f.loadThreads(true)]);
  assert.equal(f.calls.length, before + 1);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('cursor'), 'last');
  assert.equal(f.appendError.value, '');
  assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
  assert.equal(f.nextCursor.value, null);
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

test('关闭面板中止刷新并回到用量入口，迟到失败不抢走随后移开的焦点', async t => {
  let rejectRefresh;
  let refreshing = false;
  const f = fixture(t, url => {
    if (refreshing && url.startsWith('/api/usage/threads?')) {
      return new Promise((_, reject) => { rejectRefresh = () => reject(new Error('关闭后旧页失败')); });
    }
    return response(url);
  });
  const opener = { closest: () => null, focus() { f.document.activeElement = this; } };
  f.document.querySelector = selector => selector === '.usage-navigation-button' ? opener : null;
  f.props.visible = true; await settle();
  f.selectTab('threads'); await settle();
  refreshing = true;
  const pending = f.load(true); await settle();
  assert.equal(f.listLoading.value, true);
  f.props.visible = false; await settle();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  assert.equal(f.pending.value, false);
  assert.equal(f.document.activeElement, opener);

  const otherButton = {};
  f.document.activeElement = otherButton;
  rejectRefresh();
  await pending; await settle();
  assert.equal(f.document.activeElement, otherButton);
  assert.equal(f.listError.value, '');
  assert.equal(f.appendError.value, '');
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
