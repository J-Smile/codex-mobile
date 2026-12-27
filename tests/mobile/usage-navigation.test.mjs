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
  const bindings = {
    computed, nextTick, ref, shallowRef, watch,
    defineProps: () => props, defineEmits: () => name => emitted.push(name), defineExpose: () => {},
    onMounted: () => {}, onBeforeUnmount: fn => cleanup.push(fn),
    document: { body, activeElement: body, visibilityState: 'visible', removeEventListener() {} },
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
    bindings.request = () => assert.fail('原生设置应使用注入的本机查询');
  }
  const scope = effectScope();
  const view = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { tab, period, selectedDate, search, scroller, chartScroller, days, focusedDay, chartTabDate, moveDayFocus, hasUnknownDays, entries, nextCursor, canLoadMore, threadId, backLabel, scopeLabel, showAll, listError, appendError, failure, pending, listLoading, listLoaded, data, listData, stale, error, listHasUpdates, compact, integer, selectDate, selectTab, openThread, back, changePeriod, changeSearch, loadThreads, load, visibilityChanged };')(...Object.values(bindings)));
  view.scroller.value = { scrollTop: 0, querySelector: () => null };
  view.chartScroller.value = { scrollLeft: 0 };
  const unmount = () => { cleanup.splice(0).forEach(fn => fn()); scope.stop(); };
  t.after(unmount);
  function inputSearch(value) {
    view.search.value = value;
    view.changeSearch({ isComposing: false });
  }
  return { props, ...view, calls, emitted, unmount, document: bindings.document, inputSearch };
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

function recordRowFocus(f) {
  const focused = [];
  f.scroller.value.querySelector = selector => ({
    focus(options) { focused.push([selector, f.scroller.value.scrollTop, options.preventScroll]); },
  });
  return focused;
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
});

for (const [entry, props] of [
  ['手机聊天直达后查看全部', { initialThreadId: 'T1', returnToChat: true }],
  ['普通 PC 网页从列表进入', {}],
  ['桌面工作区从聊天侧栏进入', { returnToChat: true }],
  ['原生设置本机用量', { embedded: true }],
]) {
  test(entry + '，等价筛选保留续页、游标和错误，重试仍按原游标读取', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let fail = true;
    const f = fixture(t, url => pagedResponse(url, fail), props);
    f.props.visible = true; await settle();
    if (props.initialThreadId) {
      assert.equal(f.data.value.scope.threadId, 'T1');
      f.showAll();
    } else f.selectTab('threads');
    await settle();
    assert.equal(f.scopeLabel.value, props.embedded ? '本机已记录用量' : '当前电脑已记录用量');
    assert.equal(f.backLabel.value, props.returnToChat ? '返回原对话' : '返回项目与聊天');
    f.inputSearch('原词');
    t.mock.timers.tick(250); await settle();
    await f.loadThreads(true);
    await f.loadThreads(true);
    const rows = f.entries.value;
    assert.deepEqual(rows.map(row => row.threadId), ['T1', 'T2']);
    const failedUrl = f.calls.at(-1).url;
    assert.equal(new URL(failedUrl, 'http://fixture').searchParams.get('cursor'), 'last');
    const before = f.calls.length;
    f.inputSearch('原词 ');
    t.mock.timers.tick(300); await settle();
    assert.equal(f.appendError.value, '第三页读取失败');
    f.inputSearch('另一个词');
    assert.equal(f.stale.value, true);
    assert.equal(f.appendError.value, '');
    t.mock.timers.tick(100);
    f.inputSearch(' 原词　');
    t.mock.timers.tick(300); await settle();
    assert.equal(f.calls.length, before);
    assert.equal(f.search.value, ' 原词　');
    assert.equal(f.stale.value, false);
    assert.equal(f.entries.value, rows);
    assert.equal(f.nextCursor.value, 'last');
    assert.equal(f.appendError.value, '第三页读取失败');
    fail = false;
    const retry = f.loadThreads(true);
    f.inputSearch('原词 ');
    assert.equal(f.calls.at(-1).signal.aborted, false);
    await retry;
    assert.deepEqual(f.calls.slice(before).map(call => call.url), [failedUrl]);
    assert.deepEqual(f.entries.value.map(row => row.threadId), ['T1', 'T2', 'T3']);
    assert.equal(f.appendError.value, '');
    assert.equal(f.nextCursor.value, null);
  });
}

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
  f.inputSearch('');
  assert.equal(f.failure.value, '');
  fail = false;
  f.inputSearch('新  词');
  t.mock.timers.tick(249); await settle();
  assert.equal(f.calls.length, before + 1);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.stale.value, false);
  f.inputSearch('  ');
  t.mock.timers.tick(250); await settle();
  assert.deepEqual(f.calls.slice(before).map(call => call.url), [searchUrl, searchUrl, home]);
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
  finish(); await checking;
  assert.equal(f.failure.value, '刷新未完成');
  assert.equal(f.listData.value, snapshot, '整理状态未变时沿用已读快照');
  assert.equal(f.entries.value, rows);
  assert.equal(f.nextCursor.value, 'last');
  assert.equal(f.listHasUpdates.value, true);
  hold = false;
  await f.load(true);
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

test('翻页失败保留已读页与游标，后台检查不清错误，重复重试只续载一次', async t => {
  let fail = true;
  const f = fixture(t, url => pagedResponse(url, fail));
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

test('日趋势方向键跨过无记录日期，刷新移除焦点图柱后优先回到已选日', async t => {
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
  dates = ['2026-12-01', '2026-12-04'];
  await f.load(); await settle();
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
  assert.equal(f.calls.length, before + 4, '回焦不额外发起查询');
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
