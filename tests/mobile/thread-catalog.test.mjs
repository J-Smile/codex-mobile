import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { threadActive, useThreadCatalog } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };
const rows = (start = 0, length = 50) => Array.from({ length }, (_, index) => ({ id: 'chat-' + (start + index), title: '聊天 ' + (start + index), projectId: 'active' }));
function fixture(t, { realtime = true, search = false, initialScope = {}, initial, readLive } = {}) {
  const original = Object.fromEntries(['document', 'window', 'fetch'].map(key => [key, globalThis[key]]));
  const document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => null });
  const window = new EventTarget();
  const authenticated = ref(true), active = ref(true), events = ref(realtime), range = ref(initialScope);
  const calls = [], streams = [], metadata = [];
  let expired = 0;
  let reply = () => ({ threads: rows(), nextCursor: 'next' });
  Object.assign(globalThis, { document, window, fetch: async (url, options) => {
    calls.push({ url, signal: options.signal });
    if (url.startsWith('/api/events?')) {
      const stream = { url };
      const body = new ReadableStream({ start(controller) {
        stream.send = (name, data) => controller.enqueue(new TextEncoder().encode('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'));
        stream.drop = () => controller.error(new Error('网络中断'));
        options.signal.addEventListener('abort', () => { stream.closed = true; if (controller.desiredSize !== null) controller.close(); });
      } });
      streams.push(stream);
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url === '/api/projects') return Response.json({ projects: [{ projectId: 'empty', label: '空项目' }, { projectId: 'active', label: '项目' }], capabilities: { catalogEvents: events.value, readLive } });
    const value = await reply(url, options);
    return value instanceof Response ? value : Response.json(value);
  } });
  const effect = effectScope();
  const catalog = effect.run(() => useThreadCatalog({ authenticated: () => authenticated.value, active: () => active.value,
    events: () => events.value, scope: () => range.value, search, initial,
    metadata: (projects, capabilities) => { metadata.push({ projects, capabilities }); if (capabilities?.catalogEvents !== undefined) events.value = capabilities.catalogEvents; },
    expired: () => { expired++; authenticated.value = false; },
  }));
  t.after(() => { effect.stop(); Object.assign(globalThis, original); });
  const send = (threads = rows(), revision = 1, nextCursor = 'next') => streams.at(-1).send('scope', {
    scope: 'catalog', mode: 'snapshot', epoch: 'fixture', revision,
    data: { threads, nextCursor, projects: [{ projectId: 'empty', label: '空项目' }], capabilities: { catalogEvents: true } },
  });
  return { catalog, document, window, active, authenticated, events, range, calls, streams, send, metadata,
    respond(fn) { reply = fn; }, expired: () => expired };
}

test('500条目录含空项目，首屏只有一个50条窗口，健康同步不自动扩页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t); await f.catalog.refresh(); await settle();
  assert.equal(f.catalog.loading.value, true);
  f.send(); await settle();
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(15_000); f.streams[0].send('heartbeat', {}); await settle(); }
  assert.equal(f.streams.length, 1);
  assert.equal(new URL(f.streams[0].url, 'http://fixture').searchParams.get('limit'), '50');
  assert.equal(f.catalog.threads.value.length, 50);
  assert.equal(f.catalog.nextCursor.value, 'next');
  assert.equal(f.calls.length, 1);
});

test('浏览中状态原位更新，排序延迟到用户主动应用，不写阅读位置', async t => {
  const f = fixture(t); await f.catalog.refresh(); await settle(); f.send(rows(0, 3)); await settle();
  f.catalog.position.value = 150; f.catalog.setBrowsing(true);
  f.send([{ ...rows(2, 1)[0], status: 'active' }, ...rows(0, 2)], 2); await settle();
  assert.deepEqual(f.catalog.threads.value.map(row => row.id), ['chat-0','chat-1','chat-2']);
  assert.equal(threadActive(f.catalog.threads.value[2]), true);
  assert.equal(f.catalog.position.value, 150);
  assert.ok(f.catalog.pending.value);
  f.catalog.applyPending();
  assert.equal(f.catalog.threads.value[0].id, 'chat-2');
  assert.equal(f.catalog.position.value, 0);
  assert.equal(f.catalog.pending.value, undefined);
});

test('补页失败停止扩窗，手动重试仍是同一页并保留已读内容', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t); await f.catalog.refresh(); await settle(); f.send(); await settle();
  await f.catalog.load(); await settle();
  f.streams.at(-1).send('scope-error', { message: '暂时失败' }); await settle();
  t.mock.timers.tick(3_000); await settle();
  assert.equal(f.streams.length, 2);
  assert.equal(f.catalog.threads.value.length, 50);
  f.streams.at(-1).drop(); await settle();
  assert.equal(f.catalog.error.value, '暂时失败');
  assert.equal(f.catalog.retryFromStart.value, false);
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.equal(new URL(f.streams.at(-1).url, 'http://fixture').searchParams.get('limit'), '100');
  f.send(rows(0, 100), 2); await settle();
  assert.equal(f.catalog.threads.value.length, 100);
  f.window.dispatchEvent(new Event('offline'));
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.ok(f.catalog.loading.value, '手动核对期间再次触底不能打断当前请求');
  await f.catalog.load(); await settle();
  assert.equal(new URL(f.streams.at(-1).url, 'http://fixture').searchParams.get('limit'), '100', '补页成功后重试只核对当前窗口');
});

test('隐藏列表停止订阅，恢复带基线核对，权限变更切换同步通道', async t => {
  const f = fixture(t); await f.catalog.refresh(); await settle(); f.send(); await settle();
  f.active.value = false; await settle();
  assert.equal(f.streams[0].closed, true);
  f.active.value = true; await settle();
  assert.equal(new URL(f.streams[1].url, 'http://fixture').searchParams.get('revision'), '1');
  f.events.value = false; await settle();
  assert.equal(f.streams[1].closed, true);
  assert.ok(f.calls.some(call => call.url === '/api/threads'));
  f.events.value = true; await settle();
  assert.equal(f.streams.length, 3);
});

test('空搜索不读取目录，改词保留但禁用旧结果，迟到响应不能覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { search: true }); await f.catalog.refresh(); await settle();
  assert.equal(f.calls.length, 0);
  f.range.value = { query: '最初' }; await settle(); t.mock.timers.tick(250); await settle(); f.send(rows(0, 2)); await settle();
  f.range.value = { query: '中文' }; await settle();
  assert.equal(f.catalog.threads.value.length, 2);
  assert.equal(f.catalog.stale.value, true);
  assert.equal(f.streams[0].closed, true);
  t.mock.timers.tick(250); await settle(); f.send(rows(90, 1), 2, null); await settle();
  assert.equal(f.catalog.threads.value[0].id, 'chat-90');
  assert.equal(f.catalog.stale.value, false);
  f.range.value = { query: '' }; await settle(); t.mock.timers.tick(250); await settle();
  assert.equal(f.streams.length, 2); assert.equal(f.catalog.threads.value.length, 0);
});

test('归档项目和未分配范围各自查询，切换后不能接受旧目录', async t => {
  const f = fixture(t, { initialScope: { archived: true, projectId: 'A' } }); await f.catalog.refresh(); await settle();
  let params = new URL(f.streams[0].url, 'http://fixture').searchParams;
  assert.equal(params.get('projectId'), 'A'); assert.equal(params.get('archived'), 'true');
  f.range.value = { unassigned: true }; await settle();
  assert.equal(f.streams[0].closed, true);
  params = new URL(f.streams[1].url, 'http://fixture').searchParams;
  assert.equal(params.get('unassigned'), 'true'); assert.equal(params.has('projectId'), false);
  assert.equal(f.catalog.threads.value.length, 0);
});

test('GET补页失败保留游标，重试不跳顶部，后台及失败时不继续轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { realtime: false }); await f.catalog.refresh();
  let attempts = 0;
  f.respond(() => ++attempts === 1 ? Response.json({ message: '断开' }, { status: 503 }) : { threads: rows(50), nextCursor: null });
  f.catalog.position.value = 1200;
  await f.catalog.load();
  assert.equal(f.catalog.threads.value.length, 50); assert.equal(f.catalog.nextCursor.value, 'next');
  t.mock.timers.tick(6_000); await settle(); assert.equal(attempts, 1);
  await f.catalog.load(f.catalog.retryFromStart.value);
  assert.equal(f.catalog.threads.value.length, 100); assert.equal(f.catalog.position.value, 1200);
  assert.equal(f.catalog.nextCursor.value, null);
  f.active.value = false; await settle(); const count = f.calls.length;
  t.mock.timers.tick(6_000); await settle(); assert.equal(f.calls.length, count);
});

test('GET首页刷新保留已翻历史，管理后立即重新核对，不等待轮询', async t => {
  const f = fixture(t, { realtime: false }); await f.catalog.refresh();
  f.respond(url => url.includes('cursor=') ? { threads: rows(50), nextCursor: null } : { threads: [{ ...rows()[0], title: '已改名' }, ...rows(1,49)], nextCursor: 'next' });
  await f.catalog.load(); await f.catalog.refresh(true);
  assert.equal(f.catalog.threads.value.length, 100);
  assert.equal(f.catalog.threads.value[0].title, '已改名');
  assert.equal(f.catalog.nextCursor.value, null);
});

test('已读回执不覆盖等待期间的标题与运行状态，401清理目录', async t => {
  const f = fixture(t, { realtime: false }); await f.catalog.refresh();
  let finish;
  f.respond(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.catalog.markThreadRead({ id: 'chat-0', isUnread: true });
  f.catalog.updateCatalogThread({ id: 'chat-0', title: '新标题', status: 'active' });
  finish({ threadId: 'chat-0', read: true }); await pending;
  assert.equal(f.catalog.threads.value[0].title, '新标题'); assert.equal(threadActive(f.catalog.threads.value[0]), true);
  assert.equal(f.catalog.threads.value[0].isUnread, false);
  f.respond(() => Response.json({ message: '过期' }, { status: 401 }));
  await f.catalog.refresh(); await settle(); assert.equal(f.expired(), 1); assert.equal(f.catalog.threads.value.length, 0);
});


test('管理后的重新核对取消旧GET，迟到旧结果不覆盖新名称', async t => {
  const f = fixture(t, { realtime: false }); await f.catalog.refresh();
  let finish;
  f.respond(() => new Promise(resolve => { finish = resolve; }));
  const old = f.catalog.refresh();
  const oldRequest = f.calls.findLast(call => call.url === '/api/threads');
  f.catalog.updateCatalogThread({ id: 'chat-0', title: '修改后的名称' });
  f.respond(() => ({ threads: [{ ...rows(0,1)[0], title: '修改后的名称' }], nextCursor: null }));
  await f.catalog.refresh(true);
  assert.equal(oldRequest.signal.aborted, true);
  finish({ threads: rows(0,1), nextCursor: null }); await old;
  assert.equal(f.catalog.threads.value[0].title, '修改后的名称');
});


test('登录完成与首页挂载同时恢复目录，只建立一次首屏订阅', async t => {
  const f = fixture(t, { realtime: false }); f.authenticated.value = false; await settle();
  f.events.value = true; f.authenticated.value = true;
  await f.catalog.refresh(); await settle();
  assert.equal(f.streams.length, 1);
});


test('目录源更新失败后重试当前窗口，不额外读取更早聊天', async t => {
  const f = fixture(t); await f.catalog.refresh(); await settle(); f.send(); await settle();
  f.streams[0].send('scope-error', { message: '暂时失败' }); await settle();
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.equal(new URL(f.streams.at(-1).url, 'http://fixture').searchParams.get('limit'), '50');
  assert.equal(f.catalog.threads.value.length, 50);
});

test('GET浏览中收到排序更新后继续翻页，应用更新保留全部已加载聊天', async t => {
  const f = fixture(t, { realtime: false }); await f.catalog.refresh();
  f.catalog.position.value = 150; f.catalog.setBrowsing(true);
  f.respond(url => url.includes('cursor=')
    ? { threads: rows(50), nextCursor: null }
    : { threads: [rows(49, 1)[0], ...rows(0, 49)], nextCursor: 'next' });
  await f.catalog.refresh();
  assert.equal(f.catalog.pending.value.threads[0].id, 'chat-49');
  await f.catalog.load();
  assert.equal(f.catalog.threads.value.length, 100);
  assert.equal(f.catalog.threads.value[0].id, 'chat-0');
  f.catalog.applyPending();
  assert.equal(f.catalog.threads.value.length, 100);
  assert.equal(f.catalog.threads.value[0].id, 'chat-49');
  assert.equal(f.catalog.nextCursor.value, null);
});

test('目录只标记官方活动状态中的审批或等待输入，浏览中原位撤回，保留未读和执行状态', async t => {
  const f = fixture(t); await f.catalog.refresh(); await settle();
  const statuses = [
    { type: 'active', activeFlags: ['waitingOnUserInput', 'waitingOnApproval'] }, { type: 'active', activeFlags: ['waitingOnUserInput'] },
    'active', { type: 'active', activeFlags: [] }, { type: 'active', activeFlags: ['futureFlag'] },
    { type: 'idle', activeFlags: ['waitingOnApproval'] }, { type: 'active', activeFlags: 'waitingOnApproval' }, null,
  ];
  const page = rows(0, statuses.length).map((row, index) => ({ ...row, status: statuses[index], isUnread: true }));
  f.send(page); await settle();
  assert.deepEqual([...f.catalog.attentionIds.value], ['chat-0', 'chat-1']);
  assert.equal(f.catalog.statuses.value.get('chat-0'), '待审批');
  assert.equal(f.catalog.statuses.value.get('chat-1'), '待回答');
  assert.equal(f.catalog.statuses.value.get('chat-2'), '执行中');
  f.catalog.setBrowsing(true);
  f.send([{ ...page[0], status: { type: 'active', activeFlags: [] } }, ...page.slice(2)], 2); await settle();
  assert.equal(f.catalog.attentionIds.value.size, 0);
  assert.deepEqual(f.catalog.threads.value.map(row => row.id), page.map(row => row.id));
  assert.equal(threadActive(f.catalog.threads.value[0]), true);
  assert.equal(f.catalog.threads.value[0].isUnread, true);
  f.catalog.updateCatalogThread(page[0]);
  assert.equal(f.catalog.attentionIds.value.size, 0, '双栏聊天的较旧快照不能复活目录已撤回的提示');
  assert.equal(f.calls.length, 1, '整个过程仅订阅目录');
});

test('目录短断立即撤下等待标记，快速恢复不闪提示，持续断线和离线仍可见', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  await f.catalog.refresh(); await settle();
  f.send([{ ...rows(0, 1)[0], status: { type: 'active', activeFlags: ['waitingOnApproval'] } }]);
  await settle();
  f.catalog.position.value = 120;
  const ready = () => f.streams.at(-1).send('scope', { scope: 'catalog', mode: 'ready', epoch: 'fixture', revision: 1 });
  f.streams[0].drop(); await settle();
  assert.equal(f.catalog.attentionIds.value, undefined);
  assert.equal(f.catalog.retrying, true);
  assert.equal(f.catalog.error.value, '');
  t.mock.timers.tick(900); await settle(); ready(); await settle();
  assert.equal(f.catalog.retrying, false);
  t.mock.timers.tick(1_500);
  assert.equal(f.catalog.error.value, '');
  assert.ok(f.catalog.attentionIds.value.has('chat-0'));
  assert.equal(f.catalog.position.value, 120);
  f.streams.at(-1).drop(); await settle();
  t.mock.timers.tick(800); await settle();
  f.streams.at(-1).drop(); await settle();
  t.mock.timers.tick(700);
  assert.match(f.catalog.error.value, /重新连接/);
  t.mock.timers.tick(900); await settle(); ready(); await settle();
  assert.equal(f.catalog.error.value, '');
  f.streams.at(-1).drop(); await settle();
  f.window.dispatchEvent(new Event('offline'));
  assert.match(f.catalog.error.value, /网络已离线/);
  t.mock.timers.tick(2_000);
  assert.match(f.catalog.error.value, /网络已离线/);
  f.window.dispatchEvent(new Event('online')); await settle();
  f.streams.at(-1).drop(); await settle();
  t.mock.timers.tick(1_500);
  assert.match(f.catalog.error.value, /重新连接/);
});

test('离线时待执行搜索和页面恢复不重开订阅，手动重试可用，联网只查最新词一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { search: true, initialScope: { query: '已读' } });
  await f.catalog.refresh(); await settle(); f.send(); await settle();
  f.range.value = { query: '更新' }; await settle();
  f.window.dispatchEvent(new Event('offline'));
  t.mock.timers.tick(300); await settle();
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow')); await settle();
  assert.equal(f.streams.length, 1);
  assert.match(f.catalog.error.value, /离线/);
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.equal(f.streams.length, 2);
  f.streams.at(-1).drop(); await settle();
  t.mock.timers.tick(2_000); await settle();
  assert.equal(f.streams.length, 2);
  f.range.value = { query: '最后' }; await settle();
  f.window.dispatchEvent(new Event('online')); await settle();
  t.mock.timers.tick(300); await settle();
  assert.equal(f.streams.length, 3);
  assert.equal(new URL(f.streams.at(-1).url, 'http://fixture').searchParams.get('query'), '最后');
  f.send(rows(20, 1)); await settle();
  assert.equal(f.catalog.error.value, '');
  assert.equal(f.catalog.stale.value, false);
});

test('首屏离线恢复后再次断开，可以立即点重试，真实 401 仍清理目录', async t => {
  const f = fixture(t);
  await f.catalog.refresh(); await settle();
  f.window.dispatchEvent(new Event('offline'));
  f.window.dispatchEvent(new Event('online')); await settle();
  f.streams.at(-1).drop(); await settle();
  assert.match(f.catalog.error.value, /重新连接/);
  assert.equal(f.catalog.loading.value, false);
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.equal(f.streams.length, 3);
  f.respond(() => Response.json({ message: '授权已过期' }, { status: 401 }));
  f.streams.at(-1).drop(); await settle();
  assert.equal(f.expired(), 1);
  assert.equal(f.catalog.error.value, '');
});

test('目录自动重连后忽略旧会话探测返回的过期结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  await f.catalog.refresh(); await settle(); f.send(); await settle();
  const probe = Promise.withResolvers();
  f.respond(() => probe.promise);
  f.streams[0].drop(); await settle();
  t.mock.timers.tick(800); await settle(); f.send(rows(0, 3), 2); await settle();
  probe.resolve(Response.json({ message: '旧会话过期' }, { status: 401 })); await settle();
  assert.equal(f.expired(), 0);
  assert.equal(f.catalog.threads.value.length, 3);
  assert.equal(f.catalog.error.value, '');
});

test('目录书签、离线、源错误及前后台切换撤下提示，同版本还需服务器确认后才恢复', async t => {
  const waiting = [{ ...rows(0, 1)[0], status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }];
  const f = fixture(t, { initial: { threads: waiting, nextCursor: null, limit: 50, position: 20 } });
  const shown = () => f.catalog.attentionIds.value?.has('chat-0') === true;
  const ready = revision => f.streams.at(-1).send('scope', { scope: 'catalog', mode: 'ready', epoch: 'fixture', revision });
  assert.equal(shown(), false);
  await f.catalog.refresh(); await settle(); f.send(waiting); await settle(); assert.equal(shown(), true);
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange')); assert.equal(shown(), false);
  f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange')); await settle(); assert.equal(shown(), false);
  ready(1); await settle(); assert.equal(shown(), true);
  f.window.dispatchEvent(new Event('offline')); assert.equal(shown(), false);
  f.window.dispatchEvent(new Event('online')); await settle(); assert.equal(shown(), false);
  ready(8); await settle(); assert.equal(shown(), false);
  f.send(waiting, 9); await settle(); assert.equal(shown(), true);
  f.streams.at(-1).send('scope-error', { message: '官方连接已断开' }); await settle(); assert.equal(shown(), false);
  f.send([{ ...waiting[0], status: 'idle' }], 10); await settle(); assert.equal(shown(), false);
});

test('GET目录只标记刚核对的一页，不能把已翻过的行、只读数据或查询失败当作当前等待', async t => {
  const f = fixture(t, { realtime: false, readLive: true });
  const status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  const page = start => ({ threads: [{ ...rows(start, 1)[0], status }], nextCursor: start ? null : 'next', historyOnly: true });
  f.respond(url => page(url.includes('cursor=') ? 1 : 0));
  await f.catalog.refresh(); assert.deepEqual([...f.catalog.attentionIds.value], ['chat-0']);
  await f.catalog.load(); assert.deepEqual([...f.catalog.attentionIds.value], ['chat-1']);
  await f.catalog.refresh(); assert.deepEqual([...f.catalog.attentionIds.value], ['chat-0']);
  assert.equal(f.catalog.threads.value.length, 2, '旧页可继续阅读');
  f.respond(() => ({ ...page(0), capabilities: { readLive: false } }));
  await f.catalog.refresh(); assert.equal(f.catalog.attentionIds.value, undefined);
  f.respond(() => page(0)); await f.catalog.refresh();
  f.respond(() => Response.json({ message: '目录暂不可用' }, { status: 503 }));
  await f.catalog.refresh(); assert.equal(f.catalog.attentionIds.value, undefined);
  f.respond(() => page(0)); f.range.value = { archived: true }; await settle();
  assert.equal(f.catalog.attentionIds.value, undefined);
  assert.ok(f.calls.every(call => ['/api/threads', '/api/thread-catalog', '/api/projects'].includes(call.url.split('?')[0])));
});
