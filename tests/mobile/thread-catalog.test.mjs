import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { threadActive, useThreadCatalog } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };
const rows = (start = 0, length = 50) => Array.from({ length }, (_, index) => ({ id: 'chat-' + (start + index), title: '聊天 ' + (start + index), projectId: 'active' }));
function fixture(t, { realtime = true, search = false, initialScope = {} } = {}) {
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
        options.signal.addEventListener('abort', () => { stream.closed = true; controller.close(); });
      } });
      streams.push(stream);
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url === '/api/projects') return Response.json({ projects: [{ projectId: 'empty', label: '空项目' }, { projectId: 'active', label: '项目' }], capabilities: { catalogEvents: events.value } });
    const value = await reply(url, options);
    return value instanceof Response ? value : Response.json(value);
  } });
  const effect = effectScope();
  const catalog = effect.run(() => useThreadCatalog({ authenticated: () => authenticated.value, active: () => active.value,
    events: () => events.value, scope: () => range.value, search,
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
  await f.catalog.load(f.catalog.retryFromStart.value); await settle();
  assert.equal(new URL(f.streams.at(-1).url, 'http://fixture').searchParams.get('limit'), '100');
  f.send(rows(0, 100), 2); await settle();
  assert.equal(f.catalog.threads.value.length, 100);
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
