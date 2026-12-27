import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { effectScope, nextTick, ref } from 'vue';
import { useMessageQueue } from '../../apps/mobile/src/features/composer/useMessageQueue.ts';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const response = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const snapshot = (revision, ids) => ({ revision, messages: ids.map((id) => ({ id, prompt: id, status: 'queued' })) });
function fixture(t, fetch, initialThreadId = 'first') {
  t.mock.method(globalThis, 'fetch', fetch);
  const threadId = ref(initialThreadId);
  const authenticated = ref(true);
  const scope = effectScope();
  const queue = scope.run(() => useMessageQueue({ threadId: () => threadId.value, authenticated: () => authenticated.value }));
  t.after(() => scope.stop());
  return { queue, threadId, authenticated };
}

test('启用队列时同一份快照已带回消息和提示，不再首读，手动刷新仍可更新', async t => {
  const reads = [];
  const { queue, threadId } = fixture(t, url => {
    reads.push(url);
    return response(snapshot('manual', ['b']));
  }, '');
  const live = snapshot('live', ['a']);
  threadId.value = 'first';
  queue.acceptSnapshot(live, 'first');
  queue.acceptError('队列暂时不可编辑', 'first');
  await nextTick();
  assert.deepEqual(reads, []);
  assert.equal(queue.loading.value, false);
  assert.deepEqual(queue.queue.value, live);
  assert.equal(queue.error.value, '队列暂时不可编辑');

  await queue.reload();
  assert.deepEqual(reads, ['/api/threads/first/queue']);
  assert.deepEqual(queue.queue.value, snapshot('manual', ['b']));
  assert.equal(queue.error.value, '');
});

test('换聊同帧收到空队列仍中止旧写入，换回时只有 null 仍需首读', async t => {
  const pending = deferred();
  const reads = [];
  let signal;
  const { queue, threadId } = fixture(t, (url, options) => {
    if (options.method === 'POST') {
      signal = options.signal;
      return pending.promise;
    }
    reads.push(url);
    return response(snapshot('first', ['a']));
  });
  await setImmediate();
  const deleting = queue.remove('a');
  threadId.value = 'second';
  queue.acceptSnapshot(snapshot('second', []), 'second');
  await nextTick();
  assert.equal(signal.aborted, true);
  assert.equal(queue.busy.value, false);
  pending.resolve(response({ message: '旧聊天冲突' }, 409));
  assert.equal(await deleting, false);
  assert.deepEqual(reads, ['/api/threads/first/queue']);
  assert.deepEqual(queue.queue.value, snapshot('second', []));
  assert.equal(queue.error.value, '');

  threadId.value = 'first';
  queue.acceptSnapshot(null, 'first');
  await setImmediate();
  assert.deepEqual(reads, ['/api/threads/first/queue', '/api/threads/first/queue']);
  assert.deepEqual(queue.queue.value, snapshot('first', ['a']));
});

test('Mobile 队列编辑保留修订号，排序和执行复用同一提交生命周期', async t => {
  const calls = [];
  const { queue } = fixture(t, async (url, options) => {
    if (options.method !== 'POST') return response(snapshot('version-1', ['a', 'b']));
    const input = JSON.parse(options.body); calls.push(input);
    return response(snapshot('version-' + (calls.length + 1), input.action === 'send' ? ['b'] : ['a', 'b']));
  });
  await setImmediate();
  assert.equal(await queue.edit('a', '修改后的文字', 'version-1'), true);
  assert.equal(await queue.edit('a', '旧编辑草稿', 'version-1'), false);
  assert.equal(calls.length, 1);
  assert.equal(await queue.reorder(['b', 'a'], 'version-2'), true);
  assert.equal(await queue.send('a'), true);
  assert.deepEqual(calls, [
    { action: 'edit', messageId: 'a', prompt: '修改后的文字', revision: 'version-1' },
    { action: 'reorder', messageIds: ['b', 'a'], revision: 'version-2' },
    { action: 'send', messageId: 'a', revision: 'version-3' },
  ]);
  assert.equal(queue.busy.value, false);
});

test('实时队列更新到达后，旧读取结果不会覆盖最新顺序', async (t) => {
  const pending = deferred();
  const { queue } = fixture(t, () => pending.promise);
  const latest = snapshot('latest', ['second', 'first']);
  queue.acceptSnapshot(latest);
  pending.resolve(response(snapshot('old', ['first', 'second'])));
  await setImmediate();
  assert.deepEqual(queue.queue.value, latest);
  assert.equal(queue.loading.value, false);
});

test('编辑成功遇到第三版后补读，更新快照接管时保留最新行且不重复写入', async t => {
  const saved = deferred();
  const recheck = deferred();
  const reads = [], writes = [];
  const { queue } = fixture(t, (_, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return saved.promise;
    }
    reads.push(options.signal);
    return reads.length === 1 ? Promise.resolve(response(snapshot('initial', ['a']))) : recheck.promise;
  });
  await setImmediate();
  const editing = queue.edit('a', '本地修改', 'initial');
  queue.acceptSnapshot(snapshot('live', ['b', 'a']));
  saved.resolve(response(snapshot('saved', ['a'])));
  await setImmediate();
  assert.equal(queue.loading.value, true);
  assert.equal(queue.busy.value, true);
  const latest = snapshot('latest', ['b']);
  queue.acceptSnapshot(latest);
  assert.equal(reads[1].aborted, true);
  assert.equal(queue.loading.value, false);
  assert.equal(await queue.edit('b', '重复提交', 'latest'), false);
  recheck.resolve(response(snapshot('stale', ['a'])));
  assert.equal(await editing, true);
  assert.deepEqual(queue.queue.value, latest);
  assert.equal(queue.busy.value, false);
  assert.equal(queue.error.value, '');
  assert.equal(reads.length, 2);
  assert.deepEqual(writes, [{ action: 'edit', messageId: 'a', prompt: '本地修改', revision: 'initial' }]);
});

test('立即发送等待回执期间重复点击只提交一次，失败后保留队列', async t => {
  const pending = deferred();
  const calls = [];
  const original = snapshot('current', ['selected', 'next']);
  const { queue } = fixture(t, (_, options) => {
    if (options.method !== 'POST') return Promise.resolve(response(original));
    calls.push(JSON.parse(options.body));
    return pending.promise;
  });
  await setImmediate();
  const sending = queue.send('selected');
  assert.equal(queue.busy.value, true);
  assert.equal(await queue.send('selected'), false);
  assert.equal(calls.length, 1);
  pending.resolve(response({ message: '消息已发送，移除队列失败；再次操作只会重试移除。' }, 503));
  assert.equal(await sending, false);
  assert.equal(calls.length, 1, '收到 503 回执后不自动重复提交');
  assert.deepEqual(queue.queue.value, original);
  assert.equal(queue.busy.value, false);
  assert.match(queue.error.value, /消息已发送/);
});

test('立即发送超时后清错或重读失败都不能重发，同版读取成功才允许手动重试', async t => {
  const original = snapshot('r1', ['a', 'b']);
  const writes = [];
  let reads = 0;
  const { queue } = fixture(t, async (_, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return writes.length === 1 ? response({ message: '超时' }, 408) : response(snapshot('r2', ['b']));
    }
    reads++;
    return reads === 2 ? response({ message: '读取失败' }, 503) : response(original);
  });
  await setImmediate();
  assert.equal(await queue.send('a'), false);
  queue.acceptError(null, 'first');
  assert.match(queue.error.value, /等待操作结果超时/);
  assert.equal(await queue.send('a'), false);
  const reading = queue.reload();
  assert.equal(await queue.send('b'), false);
  await reading;
  assert.equal(queue.error.value, '读取失败');
  assert.equal(await queue.send('a'), false);
  assert.deepEqual(queue.queue.value, original);
  await queue.reload();
  assert.equal(queue.error.value, '');
  assert.equal(writes.length, 1);
  assert.equal(await queue.send('a'), true);
  assert.deepEqual(writes, [
    { action: 'send', messageId: 'a', revision: 'r1' },
    { action: 'send', messageId: 'a', revision: 'r1' },
  ]);
  assert.equal(reads, 3);
  assert.deepEqual(queue.queue.value, snapshot('r2', ['b']));
});

test('重连收到原生持久化队列后清除旧接口错误，不留下错误提示', async (t) => {
  const { queue } = fixture(t, () => Promise.resolve(response({ message: '找不到这个接口' }, 404)));
  await setImmediate();
  assert.match(queue.error.value, /找不到/);
  const restored = snapshot('restored', ['saved-message']);
  queue.acceptSnapshot(restored);
  assert.equal(queue.error.value, '');
  assert.deepEqual(queue.queue.value, restored);
});

test('删除过程中切换聊天，旧聊天返回结果不会改写新聊天队列', async (t) => {
  const pending = deferred();
  const { queue, threadId } = fixture(t, (url, options) => {
    if (options.method === 'POST') return pending.promise;
    return Promise.resolve(response(url.includes('/first/') ? snapshot('first', ['a']) : snapshot('second', ['b'])));
  });
  await setImmediate();
  const deleting = queue.remove('a');
  assert.equal(queue.busy.value, true);
  threadId.value = 'second';
  await nextTick();
  await setImmediate();
  pending.resolve(response(snapshot('first-empty', [])));
  await deleting;
  assert.deepEqual(queue.queue.value, snapshot('second', ['b']));
  assert.equal(queue.busy.value, false);
});

for (const status of [200, 503]) {
  test(`编辑冲突自动重读时切换聊天，旧读取迟到返回 ${status} 不影响新聊天同号行的编辑`, async t => {
    const first = '/api/threads/first/queue';
    const second = '/api/threads/second/queue';
    const recheck = deferred();
    const saving = deferred();
    const calls = [];
    let recheckSignal;
    const { queue, threadId } = fixture(t, (url, { method = 'GET', body, signal }) => {
      calls.push([url, method, body ? JSON.parse(body) : null]);
      if (url === second) return method === 'POST' ? saving.promise : response(snapshot('b1', ['same']));
      if (method === 'POST') return response({ message: 'A 编辑冲突' }, 409);
      if (calls.length === 1) return response(snapshot('a1', ['same']));
      recheckSignal = signal;
      return recheck.promise;
    });
    await setImmediate();
    const firstEdit = queue.edit('same', 'A 修改', 'a1');
    await setImmediate();
    assert.equal(queue.busy.value, true);
    assert.equal(queue.loading.value, true);
    assert.equal(recheckSignal.aborted, false);

    threadId.value = 'second';
    await setImmediate();
    assert.equal(recheckSignal.aborted, true);
    assert.deepEqual(queue.queue.value, snapshot('b1', ['same']));
    assert.equal(queue.busy.value, false);
    assert.equal(queue.error.value, '');
    const live = snapshot('b2', ['same', 'other']);
    queue.acceptSnapshot(live, 'second');
    const secondEdit = queue.edit('same', 'B 修改', 'b2');
    assert.equal(queue.busy.value, true);
    queue.acceptError('B 队列提示', 'second');

    // 即使传输层在取消后仍交付旧响应，也不能清掉 B 的提示或释放 B 的写入锁。
    recheck.resolve(status === 200 ? response(snapshot('a2', ['same'])) : response({ message: 'A 重读失败' }, status));
    assert.equal(await firstEdit, false);
    assert.deepEqual(queue.queue.value, live);
    assert.equal(queue.error.value, 'B 队列提示');
    assert.equal(queue.loading.value, false);
    assert.equal(queue.busy.value, true);
    const saved = snapshot('b3', ['same', 'other']);
    saved.messages[0].prompt = 'B 修改';
    saving.resolve(response(saved));
    assert.equal(await secondEdit, true);
    assert.deepEqual(queue.queue.value, saved);
    assert.equal(queue.busy.value, false);
    assert.equal(queue.error.value, '');
    assert.deepEqual(calls, [
      [first, 'GET', null],
      [first, 'POST', { action: 'edit', messageId: 'same', prompt: 'A 修改', revision: 'a1' }],
      [first, 'GET', null],
      [second, 'GET', null],
      [second, 'POST', { action: 'edit', messageId: 'same', prompt: 'B 修改', revision: 'b2' }],
    ]);
  });
}

for (const status of [200, 409]) {
  test(`同一聊天撤销再恢复队列能力，迟到的排序回执 ${status} 不覆盖新快照或解除新写入锁`, async t => {
    const oldWrite = deferred();
    const restoredRead = deferred();
    const newWrite = deferred();
    const reads = [];
    const writes = [];
    const { queue, threadId } = fixture(t, (_, options) => {
      if (options.method === 'POST') {
        writes.push(options);
        return writes.length === 1 ? oldWrite.promise : newWrite.promise;
      }
      reads.push(options.signal);
      return reads.length === 2 ? restoredRead.promise : Promise.resolve(response(snapshot('initial', ['a', 'b'])));
    });
    await setImmediate();
    const sorting = queue.reorder(['b', 'a'], 'initial');
    assert.equal(queue.busy.value, true);

    // App 在队列能力撤销时传空 ID，选中的聊天没有变化。
    threadId.value = '';
    await nextTick();
    assert.equal(writes[0].signal.aborted, true);
    assert.equal(queue.busy.value, false);
    queue.acceptSnapshot(snapshot('disabled', ['a']), 'first');
    queue.acceptError('旧队列异常', 'first');
    assert.equal(queue.queue.value, null);
    assert.equal(queue.error.value, '');
    assert.equal(await queue.remove('a'), false);
    assert.equal(reads.length, 1);
    assert.equal(writes.length, 1);

    threadId.value = 'first';
    await nextTick();
    assert.equal(reads.length, 2);
    assert.equal(queue.loading.value, true);
    const live = snapshot('live', ['a', 'b', 'c']);
    queue.acceptSnapshot(live, 'first');
    assert.equal(reads[1].aborted, true);
    assert.equal(queue.loading.value, false);
    const removing = queue.remove('a');
    restoredRead.resolve(response(snapshot('stale', ['a', 'b'])));
    oldWrite.resolve(status === 200 ? response(snapshot('sorted', ['b', 'a'])) : response({ message: '旧排序冲突' }, status));
    assert.equal(await sorting, false);
    await setImmediate();
    assert.deepEqual(queue.queue.value, live);
    assert.equal(queue.error.value, '');
    assert.equal(queue.busy.value, true);
    assert.equal(reads.length, 2);

    const duplicate = queue.remove('a');
    assert.equal(writes.length, 2);
    assert.deepEqual(JSON.parse(writes[1].body), { action: 'delete', messageId: 'a', revision: 'live' });
    const updated = snapshot('removed', ['b', 'c']);
    newWrite.resolve(response(updated));
    assert.equal(await duplicate, false);
    assert.equal(await removing, true);
    assert.equal(queue.busy.value, false);
    assert.deepEqual(queue.queue.value, updated);
  });
}

test('队列读取挂起会释放加载状态，保留已有消息并允许手动刷新', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = snapshot('initial', ['a', 'b']);
  let reads = 0;
  const { queue } = fixture(t, (_, options) => {
    if (++reads !== 2) return Promise.resolve(response(original));
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  await setImmediate();
  const reading = queue.reload();
  t.mock.timers.tick(14_999);
  assert.equal(queue.loading.value, true);
  t.mock.timers.tick(1);
  await reading;
  assert.equal(queue.loading.value, false);
  assert.deepEqual(queue.queue.value, original);
  assert.match(queue.error.value, /读取队列超时.*刷新/);
  assert.equal(reads, 2);
  await queue.reload();
  assert.equal(queue.error.value, '');
  assert.deepEqual(queue.queue.value, original);
});

test('队列局部错误保留同连接消息，成功读取清错，连接换代显式清空旧队列', async t => {
  const original = snapshot('original', ['a']);
  let pending;
  const { queue, threadId, authenticated } = fixture(t, () => pending?.promise || Promise.resolve(response(original)));
  await setImmediate();
  queue.acceptError('当前 Codex 版本不支持读取待执行队列', 'first');
  assert.deepEqual(queue.queue.value, original);
  assert.match(queue.error.value, /不支持读取/);
  await queue.reload();
  assert.equal(queue.error.value, '');
  pending = deferred();
  const reading = queue.reload();
  queue.acceptSnapshot(null, 'first');
  assert.equal(queue.queue.value, null);
  pending.resolve(response(original));
  await reading;
  assert.equal(queue.queue.value, null);
  queue.acceptError('新连接队列读取失败', 'first');
  assert.equal(queue.error.value, '新连接队列读取失败');
  queue.acceptError(null, 'first');
  assert.equal(queue.error.value, '');
  threadId.value = 'second';
  await nextTick();
  queue.acceptError('旧聊天错误', 'first');
  assert.equal(queue.error.value, '');
  authenticated.value = false;
  await nextTick();
  queue.acceptError('已注销错误', 'second');
  assert.equal(queue.error.value, '');
});
