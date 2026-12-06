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
  const item = { threadId: 'T1', title: '测试对话', metrics };
  return { ...base, ...(parsed.pathname === '/api/usage/threads'
    ? { items: [item], nextCursor: 'next' }
    : { scope: { kind: 'local' }, dataState: 'available', lifetime: metrics, today: metrics, selected: metrics, daily: [], models: [], topThreads: [item] }), ...overrides };
}
function fixture(t, respond) {
  const props = reactive({ visible: false, initialThreadId: '', initialTitle: '', returnToChat: false });
  const cleanup = [], calls = [];
  const bindings = {
    computed, nextTick, ref, shallowRef, watch,
    defineProps: () => props, defineEmits: () => () => {}, defineExpose: () => {},
    onMounted: () => {}, onBeforeUnmount: fn => cleanup.push(fn),
    document: { visibilityState: 'visible', querySelector: () => null, removeEventListener() {} },
    ApiError: class extends Error {}, threadUrl: (id, path) => '/api/threads/' + id + '/' + path,
    request: async (url, { signal }) => {
      calls.push({ url, signal });
      if (respond) return respond(url);
      return response(url);
    },
  };
  const scope = effectScope();
  const view = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { tab, period, selectedDate, search, scroller, entries, threadId, backLabel, listError, listLoading, listLoaded, data, listData, stale, error, listHasUpdates, compact, integer, selectDate, selectTab, openThread, back, changePeriod, changeSearch, loadThreads, load, visibilityChanged };')(...Object.values(bindings)));
  view.scroller.value = { scrollTop: 0 };
  t.after(() => { cleanup.forEach(fn => fn()); scope.stop(); });
  return { props, ...view, calls, document: bindings.document };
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
  f.changeSearch();
  assert.equal(f.listError.value, '');
  assert.equal(f.listLoaded.value, false);
  t.mock.timers.tick(250);
  await settle();
  assert.equal(f.listLoading.value, false);
  assert.equal(f.listLoaded.value, true);
  assert.equal(f.entries.value[0].threadId, 'found');
  assert.equal(new URL(f.calls.at(-1).url, 'http://local').searchParams.get('search'), '匹配');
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
  f.openThread({ threadId: 'T1', title: '测试对话' }); await settle();
  assert.equal(f.backLabel.value, '返回用量概览');
  assert.match(f.calls.at(-1).url, /threads\/T1\/usage/);
  assert.equal(new URL(f.calls.at(-1).url, 'http://fixture').searchParams.get('date'), '2026-12-04');
  assert.equal(f.back(), true); await settle();
  assert.equal(f.selectedDate.value, '2026-12-04');
  f.selectTab('threads'); await settle();
  assert.equal(f.listData.value.date, '2026-12-04');
  f.selectDate('2026-12-04'); await settle();
  assert.equal(f.listData.value.date, null);
});

test('多页返回只读一次首页，新快照不混入旧页，手动刷新才替换', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let revision = 0, refreshing = true;
  const f = fixture(t, url => {
    const cursor = new URL(url, 'http://fixture').searchParams.get('cursor');
    return response(url, { generatedAt: `2026-12-05T00:00:0${revision}Z`, refreshing,
      ...(url.startsWith('/api/usage/threads?') ? { items: [{ threadId: cursor ? 'T2' : 'T1', title: '测试对话', metrics }], nextCursor: cursor ? null : 'next' } : {}) });
  });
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

test('主数字用 K M B 且保持未记录语义，精确值可读取', t => {
  const f = fixture(t);
  for (const [value, expected] of [[0, '0'], [999, '999'], [1234, '1.23K'], [999999, '1M'], [1234567, '1.23M'], [100000000, '100M'], [1000000000, '1B'], [null, '未记录']]) {
    assert.equal(f.compact(value), expected);
  }
  assert.equal(f.integer(1234567), '1,234,567');
});
