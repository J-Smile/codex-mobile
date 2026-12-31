import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { mediaUrl } from '../../apps/mobile/src/relayMedia.ts';
import * as composerContext from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useMessageQueue } from '../../apps/mobile/src/features/composer/useMessageQueue.ts';
import * as itemPresentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/composer/MessageQueue.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'message-queue-editor' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function setupQueue(t, props, { emit = () => {}, copyText, resolveMedia = mediaUrl } = {}) {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return vue;
    if (name === '../../api') return { threadUrl };
    if (name === '../../relayMedia') return { mediaUrl: resolveMedia };
    if (name === './useComposerMenu') return { useComposerMenu() {
      const anchor = vue.shallowRef();
      return { menu: vue.shallowRef(), anchor, showMenu(button) { anchor.value = button; }, closeMenu() {} };
    } };
    if (name === './composerContext') return composerContext;
    if (name === '../conversation/itemPresentation') return itemPresentation;
    if (name === '../conversation/clipboard') return { copyText };
    return {};
  }, module, module.exports);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  return scope.run(() => module.exports.default.setup(props, { expose() {}, emit }));
}

function editRequests(edit) {
  return edit.mock.calls.map(({ arguments: [id, prompt, revision, onConflict] }) => {
    assert.equal(typeof onConflict, 'function');
    return [id, prompt, revision];
  });
}

function openEditor(t, props, emit, copyText) {
  const app = setupQueue(t, props, { emit, copyText });
  app.edit(app.rows.value[0]);
  return app;
}

async function setupQueueWithRequests(t, fetch, { desktop = false } = {}) {
  t.mock.method(globalThis, 'fetch', fetch);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const threadId = 'first';
  const queue = scope.run(() => useMessageQueue({ threadId: () => threadId, authenticated: () => true }));
  await setImmediate();
  const props = vue.reactive({
    threadId, desktop, capabilities: { queue: true, queueEdit: true }, actions: queue,
    queue: queue.queue, loading: queue.loading, busy: queue.busy, error: queue.error,
  });
  const events = [];
  const copyText = t.mock.fn();
  let reading;
  const app = setupQueue(t, props, {
    copyText,
    emit(event) {
      events.push(event);
      if (event === 'reload') reading = queue.reload();
    },
  });
  function reloadQueue(event) {
    const before = events.length;
    app.reload(event);
    assert.equal(events[before], 'reload');
    return reading;
  }
  return { app, props, copyText, events, reloadQueue };
}

async function openEditorWithQueue(t, fetch, options) {
  const fixture = await setupQueueWithRequests(t, fetch, options);
  fixture.app.edit(fixture.app.rows.value[0]);
  return fixture;
}

test('行号跟随当前队列顺序，发送和待核对只标在对应消息，重读后撤下旧状态', async t => {
  const a = { id: 'a', prompt: '同文' };
  const b = { id: 'b', prompt: '同文' };
  const { app, props } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') return Response.json({ message: '超时' }, { status: 408 });
    return Response.json({ revision: 'r1', messages: [a, b] });
  });
  const marker = source.slice(source.indexOf('<span class="queue-marker">'), source.indexOf('<div class="queued-content"'));
  const render = vue.compile(marker, { isCustomElement: tag => tag === 'ListEnd' });
  function markers() {
    const rows = app.rows.value;
    return rows.map((message, index) => {
      const slot = render({ rows, message, index, actions: props.actions }, []);
      return [message.id, ...slot.children.filter(node => node.type === 'span').map(node => node.children)];
    });
  }
  props.capabilities.queueStart = true;
  assert.deepEqual(markers(), [['a', '1'], ['b', '2']]);
  assert.equal(await app.send(app.rows.value[1]), false);
  assert.deepEqual(markers(), [['a', '1'], ['b', '2', '待核对']]);
  props.actions.acceptSnapshot({ revision: 'r2', messages: [b, { ...a, sending: true }] });
  assert.deepEqual(markers(), [['b', '1'], ['a', '2', '发送中']]);
  props.actions.acceptSnapshot({ revision: 'r3', messages: [b] });
  assert.deepEqual(markers(), [['b']]);
});

test('菜单打开后队列换序，移动和编辑按原消息与当前版本执行，目标移除后不移动替补行', async t => {
  const snapshot = (revision, ids) => ({ revision, messages: ids.map(id => ({ id, prompt: id + '-' + revision })) });
  const reorder = t.mock.fn();
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queueEdit: true, queueReorder: true },
    queue: snapshot('r1', ['a', 'b', 'c']),
    actions: { edit, reorder },
  });
  const app = setupQueue(t, props);
  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  props.queue = snapshot('r2', ['c', 'x', 'b', 'a']);
  app.move(-1);
  assert.deepEqual(reorder.mock.calls[0].arguments, [['c', 'b', 'x', 'a'], 'r2']);
  assert.deepEqual(props.queue.messages.map(message => message.id), ['c', 'x', 'b', 'a']);

  props.queue = snapshot('r3', ['c', 'b', 'x', 'a']);
  app.openMenu('x', { currentTarget: {} });
  await vue.nextTick();
  props.queue = snapshot('r4', ['c', 'b', 'y', 'a']);
  assert.equal(app.menuRow.value, undefined);
  app.move(1);
  assert.equal(reorder.mock.callCount(), 1);

  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  props.queue = snapshot('r5', ['b', 'c', 'a']);
  app.edit(app.menuRow.value);
  assert.equal(app.editing.value.prompt, 'b-r5');
  app.editing.value.prompt = '本地修改';
  await app.save();
  assert.deepEqual(editRequests(edit)[0], ['b', '本地修改', 'r5']);
});

test('更多菜单按当前首尾限制方向，撤回排序不影响编辑，恢复后仅按最新顺序移动一次', async t => {
  const reorder = t.mock.fn();
  const a = { id: 'a', prompt: '第一条' };
  const b = { id: 'b', prompt: '目标消息' };
  const c = { id: 'c', prompt: '第三条' };
  const props = vue.reactive({
    capabilities: { queueEdit: true, queueReorder: true }, actions: { reorder },
    queue: { revision: 'r1', messages: [a, b, c] },
  });
  const app = setupQueue(t, props);
  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  props.queue = { revision: 'r2', messages: [b, c, a] };
  app.move(-1);
  props.queue = { revision: 'r3', messages: [a, c, b] };
  app.move(1);
  props.capabilities.queueReorder = false;
  app.move(-1);
  assert.equal(app.canEdit.value, true);
  assert.equal(app.menuRow.value.id, 'b');
  assert.equal(reorder.mock.callCount(), 0);

  props.capabilities.queueReorder = true;
  props.capabilities.queueEdit = false;
  props.queue = { revision: 'r4', messages: [b, a, c] };
  await vue.nextTick();
  assert.equal(reorder.mock.callCount(), 0);
  app.move(1);
  assert.deepEqual(reorder.mock.calls.map(call => call.arguments), [[['a', 'b', 'c'], 'r4']]);
  assert.deepEqual(props.queue.messages.map(row => row.id), ['b', 'a', 'c']);
});

for (const { name, removed, earlyTimeout } of [
  { name: '重读已移除的消息不误发替补行', removed: true },
  { name: '重读同版只允许手动重试' },
  { name: '提前重读也超时，第二次重读同版才允许手动重试', earlyTimeout: true },
]) {
  test(`立即发送等待移除回执时页面中止传输，${name}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const initial = { revision: 'r1', messages: ['a', 'b', 'c'].map(id => ({ id, prompt: id })) };
    const remaining = { revision: 'r2', messages: [initial.messages[0], initial.messages[2]] };
    const snapshot = Promise.withResolvers();
    const read = { url: '/api/threads/first/queue', method: 'GET', body: null };
    const send = { url: read.url, method: 'POST', body: { action: 'send', messageId: 'b', revision: 'r1' } };
    const calls = [];
    let pendingSignal;
    const { app, props, reloadQueue } = await setupQueueWithRequests(t, (url, { method = 'GET', body, signal }) => {
      calls.push({ url, method, body: body == null ? null : JSON.parse(body) });
      if (calls.length === 1) return Response.json(initial);
      if (calls.length === 2 || (earlyTimeout && calls.length === 3)) {
        pendingSignal = signal;
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return method === 'GET' ? snapshot.promise : Response.json(remaining);
    });
    props.capabilities.queueStart = true;
    const selected = app.rows.value[1];
    const expected = [read, send];

    function reachTimeout(state) {
      assert.deepEqual(calls, expected);
      t.mock.timers.tick(14_999);
      assert.equal(pendingSignal.aborted, false);
      assert.equal(props[state], true);
      t.mock.timers.tick(1);
      assert.equal(pendingSignal.aborted, true);
    }

    async function checkPendingSend() {
      props.actions.acceptError(null, 'first');
      assert.match(props.error, /等待操作结果超时/);
      assert.deepEqual(props.queue, initial);
      assert.equal(app.canSend('b'), false);
      assert.equal(app.canSend('c'), true);
      await app.send(selected);
      assert.equal(await props.actions.send('b', 'r1'), false);
      assert.deepEqual(calls, expected);
    }

    async function checkReloadLocked() {
      assert.equal(props.loading, true);
      for (const row of app.rows.value) {
        assert.equal(app.canSend(row.id), false);
        await app.send(row);
      }
      assert.equal(await props.actions.send('c', 'r1'), false);
      assert.deepEqual(calls, expected);
    }

    assert.deepEqual(calls, [read]);
    const writing = app.send(selected);
    reachTimeout('busy');
    assert.equal(await writing, false);
    assert.equal(props.busy, false);
    assert.match(props.error, /等待操作结果超时/);
    await checkPendingSend();

    if (earlyTimeout) {
      expected.push(read);
      const early = reloadQueue();
      await checkReloadLocked();
      reachTimeout('loading');
      await early;
      assert.equal(props.loading, false);
      assert.match(props.error, /读取队列超时/);
      await checkPendingSend();
    }

    expected.push(read);
    const reading = reloadQueue();
    await checkReloadLocked();
    snapshot.resolve(Response.json(removed ? remaining : initial));
    await reading;
    await setImmediate();
    assert.equal(props.loading, false);
    assert.equal(props.error, '');
    assert.deepEqual(calls, expected);
    if (removed) {
      await app.send(selected);
      assert.equal(await props.actions.send('b', 'r2'), false);
    } else {
      assert.deepEqual(props.queue, initial);
      assert.equal(app.canSend('b'), true);
      assert.equal(await app.send(app.rows.value[1]), true);
      expected.push(send);
    }
    await setImmediate();
    assert.deepEqual(props.queue, remaining);
    assert.deepEqual(calls, expected);
  });
}

test('立即发送的移除事件先于超时到达，旧行不误发替补消息，主动发送才用最新版本', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const initial = { revision: 'r1', messages: ['a', 'b', 'c'].map(id => ({ id, prompt: id })) };
  const remaining = { revision: 'r2', messages: [initial.messages[0], initial.messages[2]] };
  const writes = [];
  let reads = 0;
  const { app, props } = await setupQueueWithRequests(t, (_, { method, body, signal }) => {
    if (method !== 'POST') {
      reads++;
      return Response.json(initial);
    }
    writes.push(JSON.parse(body));
    if (writes.length === 1) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return Response.json({ revision: 'r3', messages: [initial.messages[0]] });
  });
  props.capabilities.queueStart = true;
  const [, selected, previousThird] = app.rows.value;
  const sending = app.send(selected);
  t.mock.timers.tick(14_999);
  props.actions.acceptSnapshot(remaining, 'first');
  assert.equal(app.rows.value[1].id, 'c');
  assert.equal(app.canSend('c'), false);
  t.mock.timers.tick(1);
  assert.equal(await sending, false);
  assert.equal(props.busy, false);
  assert.deepEqual(props.queue, remaining);
  await app.send(selected);

  // 再次确认列表后，防重锁已解除，旧行仍不能借用新版本提交。
  props.actions.acceptSnapshot(remaining, 'first');
  assert.equal(props.error, '');
  await app.send(selected);
  await app.send(previousThird);
  assert.deepEqual(writes, [{ action: 'send', messageId: 'b', revision: 'r1' }]);
  assert.equal(await app.send(app.rows.value[1]), true);
  assert.deepEqual(writes[1], { action: 'send', messageId: 'c', revision: 'r2' });
  assert.equal(writes.length, 2);
  assert.equal(reads, 1);
});

for (const removed of [true, false]) {
  test(`立即发送超时后实时快照接替重读，原消息${removed ? '已被取走时不发送替补行' : '换版后只按新行手动发送'}`, async t => {
    const original = { id: 'a', prompt: '原稿' };
    const other = { id: 'b', prompt: '另一条' };
    const initial = { revision: 'r1', messages: [original, other] };
    const live = { revision: 'r3', messages: removed ? [other] : [other, { id: 'a', prompt: '新版' }] };
    const pending = Promise.withResolvers();
    const reads = [], writes = [];
    const { app, props, reloadQueue } = await setupQueueWithRequests(t, async (_, options) => {
      if (options.method === 'POST') {
        writes.push(JSON.parse(options.body));
        if (writes.length === 1) return Response.json({ message: '超时' }, { status: 408 });
        return Response.json({ revision: 'r4', messages: [other] });
      }
      reads.push(options.signal);
      return reads.length === 1 ? Response.json(initial) : pending.promise;
    }, { desktop: removed });
    props.capabilities.queueStart = true;
    const selected = app.rows.value[0];
    assert.equal(await app.send(selected), false);
    assert.match(props.error, /等待操作结果超时.*确认是否已生效/);
    assert.equal(props.busy, false);
    assert.equal(app.canSend('a'), false);
    assert.equal(app.canSend('b'), true);
    await app.send(selected);
    assert.equal(reads.length, 1);
    assert.deepEqual(writes, [{ action: 'send', messageId: 'a', revision: 'r1' }]);

    const reading = reloadQueue();
    assert.equal(props.loading, true);
    assert.equal(app.canSend('b'), false);
    await app.send(selected);
    props.actions.acceptSnapshot(live, 'first');
    assert.equal(reads[1].aborted, true);
    pending.resolve(Response.json({ revision: 'r2', messages: [original] }));
    await reading;
    assert.equal(props.loading, false);
    assert.equal(props.error, '');
    assert.deepEqual(props.queue, live);
    await app.send(selected);
    assert.equal(writes.length, 1, '迟到读取和旧行点击都不能重发');
    if (removed) {
      assert.equal(await props.actions.send('a', 'r3'), false);
      assert.equal(writes.length, 1);
    } else {
      assert.equal(app.canSend('a'), true);
      assert.equal(await app.send(app.rows.value[1]), true);
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[1], { action: 'send', messageId: 'a', revision: 'r3' });
      assert.deepEqual(props.queue.messages, [other]);
    }
    assert.equal(reads.length, 2);
  });
}

test('立即发送超时后连接清空列表，另一条发送成功但补读失败，清错后仍能手动重读', async t => {
  const original = { id: 'a', prompt: '待确认' };
  const other = { id: 'b', prompt: '另一条' };
  const writes = [];
  let reads = 0;
  const { app, props, reloadQueue } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push(body);
      if (body.messageId === 'a') return Response.json({ message: '超时' }, { status: 408 });
      return Response.json({ revision: 'r2', messages: [original] });
    }
    reads++;
    if (reads === 1) return Response.json({ revision: 'r1', messages: [original, other] });
    if (reads === 2) return Response.json({ message: '补读失败' }, { status: 503 });
    return Response.json({ revision: 'r3', messages: [original] });
  });
  props.capabilities.queueStart = true;
  const [first, second] = app.rows.value;
  assert.equal(await app.send(first), false);
  const sending = app.send(second);
  props.actions.acceptSnapshot(null, 'first');
  assert.equal(props.queue, null);
  assert.match(props.error, /等待操作结果超时/);
  assert.equal(await sending, true);
  assert.equal(reads, 2);
  assert.equal(props.queue, null, '旧连接的成功回执不能补回已清空的列表');
  assert.equal(props.error, '补读失败');
  props.actions.acceptError(null, 'first');
  assert.match(props.error, /等待操作结果超时/);
  assert.equal(app.canSend('a'), false);

  await reloadQueue();
  assert.equal(reads, 3);
  assert.equal(props.error, '');
  assert.equal(props.queue.revision, 'r3');
  assert.equal(app.canSend('a'), true);
  assert.deepEqual(writes, [
    { action: 'send', messageId: 'a', revision: 'r1' },
    { action: 'send', messageId: 'b', revision: 'r1' },
  ]);
});

test('排序超时不自动重排，手动重读被实时快照取代后按原消息的新位置继续操作', async t => {
  const snapshot = (revision, ids) => ({ revision, messages: ids.map(id => ({ id, prompt: id })) });
  const initial = snapshot('r1', ['a', 'b', 'c']);
  const live = snapshot('r3', ['c', 'a', 'b']);
  const sorted = snapshot('r4', ['c', 'b', 'a']);
  const pending = Promise.withResolvers();
  const reads = [], writes = [];
  const { app, props, reloadQueue } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return writes.length === 1 ? Response.json({ message: '超时' }, { status: 408 }) : Response.json(sorted);
    }
    reads.push(options.signal);
    return reads.length === 1 ? Response.json(initial) : pending.promise;
  });
  props.capabilities.queueReorder = true;
  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  app.move(-1);
  assert.equal(props.busy, true);
  app.move(-1);
  await setImmediate();
  assert.equal(props.busy, false);
  assert.match(props.error, /等待操作结果超时.*确认是否已生效/);
  assert.deepEqual(props.queue, initial);
  assert.equal(reads.length, 1);
  assert.deepEqual(writes, [{ action: 'reorder', messageIds: ['b', 'a', 'c'], revision: 'r1' }]);

  const reading = reloadQueue();
  app.reload();
  app.move(1);
  assert.equal(props.loading, true);
  props.actions.acceptSnapshot(live, 'first');
  assert.equal(reads[1].aborted, true);
  pending.resolve(Response.json(snapshot('r2', ['b', 'a', 'c'])));
  await reading;
  assert.equal(props.loading, false);
  assert.equal(props.error, '');
  assert.deepEqual(props.queue, live);
  assert.equal(writes.length, 1);

  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  app.move(1);
  assert.equal(writes.length, 1, '目标已在末尾，不移动原位置的另一条消息');
  app.move(-1);
  await setImmediate();
  assert.equal(reads.length, 2);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { action: 'reorder', messageIds: ['c', 'b', 'a'], revision: 'r3' });
  assert.deepEqual(props.queue, sorted);
  assert.equal(props.busy, false);
});

test('只有排序能力时，读取、写入、连接禁用、其他消息发送和队列错误均阻止旧菜单提交', async t => {
  const reorder = t.mock.fn();
  const props = vue.reactive({
    capabilities: { queueReorder: true }, actions: { reorder },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '第一条' }, { id: 'b', prompt: '第二条' }] },
  });
  const app = setupQueue(t, props);
  for (const [target, key, value] of [
    [props, 'loading', true], [props, 'busy', true], [props, 'disabled', true],
    [props.queue.messages[1], 'sending', true], [props.queue, 'error', '暂不可发送'],
  ]) {
    app.openMenu('a', { currentTarget: {} });
    await vue.nextTick();
    target[key] = value;
    assert.equal(app.canReorder.value, false, key);
    app.move(1);
    assert.equal(reorder.mock.callCount(), 0, key);
    delete target[key];
  }
  app.openMenu('a', { currentTarget: {} });
  await vue.nextTick();
  app.move(1);
  assert.deepEqual(reorder.mock.calls.map(call => call.arguments), [[['b', 'a'], 'r1']]);
});

test('更多菜单已打开时删除仍受读取、写入、外部禁用和原行发送状态约束', async t => {
  const remove = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queueEdit: true }, actions: { remove },
    queue: { revision: 'r1', messages: [{ id: 'target', prompt: '相同正文' }, { id: 'other', prompt: '相同正文' }] },
  });
  const app = setupQueue(t, props);
  app.openMenu('target', { currentTarget: {} });
  await vue.nextTick();
  for (const lock of ['loading', 'busy', 'disabled']) {
    props[lock] = true;
    assert.equal(app.locked.value, true);
    await app.remove(app.menuMessage.value);
    props[lock] = false;
  }
  props.queue.messages[0].sending = true;
  await app.remove(app.menuMessage.value);
  props.queue = { revision: 'r2', messages: [{ id: 'other', prompt: '相同正文' }] };
  await app.remove(app.menuMessage.value);
  assert.equal(remove.mock.callCount(), 0);
  app.openMenu('other', { currentTarget: {} });
  await vue.nextTick();
  assert.equal(remove.mock.callCount(), 0, '恢复后不自动删除');
  await app.remove(app.menuMessage.value);
  assert.deepEqual(remove.mock.calls.map(call => call.arguments), [['other']]);
});

for (const status of [503, 409]) {
  test(`发送中的消息不锁住另一条删除，目标消失后 ${status} 失败不误删替补行`, async t => {
    const initial = {
      revision: 'r1',
      messages: [
        { id: 'sending', prompt: '发送中', sending: true },
        { id: 'target', prompt: '待删除' },
        { id: 'replacement', prompt: '替补行' },
      ],
    };
    const live = { revision: 'r2', messages: [initial.messages[0], initial.messages[2]] };
    const pending = Promise.withResolvers();
    const writes = [];
    let reads = 0;
    const { app, props } = await setupQueueWithRequests(t, async (_, options) => {
      if (options.method === 'POST') {
        writes.push(JSON.parse(options.body));
        return pending.promise;
      }
      reads++;
      return Response.json(reads === 1 ? initial : live);
    });
    props.capabilities.queueReorder = true;

    assert.equal(app.queueBlocked.value, true);
    assert.equal(app.canEdit.value, false);
    assert.equal(app.canReorder.value, false);
    assert.equal(app.locked.value, false);
    assert.match(source, /:disabled="locked \|\| message\.sending"[^>]*@click="remove\(message\.id, \$event\)"/);
    assert.match(source, /:disabled="locked \|\| menuRow\.sending"[^>]*@click="remove\(menuMessage, \$event\); closeMenu\(\)"/);

    const deleting = app.remove('target');
    assert.equal(props.busy, true);
    props.actions.acceptSnapshot(live, 'first');
    assert.deepEqual(props.queue.messages.map(message => message.id), ['sending', 'replacement']);
    pending.resolve(Response.json({ message: '删除结果待核实' }, { status }));

    assert.equal(await deleting, false);
    assert.deepEqual(writes, [{ action: 'delete', messageId: 'target', revision: 'r1' }]);
    assert.equal(reads, status === 409 ? 2 : 1);
    assert.deepEqual(props.queue.messages.map(message => message.id), ['sending', 'replacement']);
    assert.equal(props.queue.messages[1].prompt, '替补行');
    assert.equal(props.busy, false);
    assert.equal(props.error, '删除结果待核实');
  });
}

function queueDeleteControls(app) {
  const ownerDocument = {};
  const button = { ownerDocument };
  ownerDocument.activeElement = button;
  const viewport = vue.markRaw({ ownerDocument, focus() { ownerDocument.activeElement = this; } });
  app.queueViewport.value = viewport;
  return { ownerDocument, button, viewport };
}

test('键盘立即发送先聚焦队列，实时清空后末条成功回到普通输入区', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '待发送' }] };
  const pending = Promise.withResolvers();
  const { app, props, events } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') return pending.promise;
    return Response.json(initial);
  });
  props.capabilities.queueStart = true;
  const { ownerDocument, button, viewport } = queueDeleteControls(app);
  assert.match(source, /class="icon-button queue-send"[^>]*@keydown\.enter="trackEditorEnter"[^>]*@click="send\(message, \$event\)"/);

  const sending = app.send(app.rows.value[0], { currentTarget: button, detail: 0 });
  assert.equal(ownerDocument.activeElement, viewport);
  assert.equal(app.showQueue.value, true);
  props.actions.acceptSnapshot({ revision: 'r2', messages: [] }, 'first');
  assert.equal(app.showQueue.value, true, '实时快照先清空时仍保留焦点所在区域');
  pending.resolve(Response.json({ revision: 'r2', messages: [] }));

  assert.equal(await sending, true);
  assert.equal(app.showQueue.value, false);
  assert.deepEqual(events, ['edited']);
});

test('立即发送失败或仍有队列时保留区域，不回到发送按钮', async t => {
  for (const { name, response, updated, error } of [
    { name: '失败', response: Response.json({ message: '发送失败' }, { status: 503 }), updated: undefined, error: '发送失败' },
    { name: '成功但仍有消息', response: Response.json({ revision: 'r2', messages: [{ id: 'b', prompt: '下一条' }] }), updated: { revision: 'r2', messages: [{ id: 'b', prompt: '下一条' }] } },
  ]) {
    await t.test(name, async t => {
      const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '待发送' }] };
      const { app, props, events } = await setupQueueWithRequests(t, async (_, options) => {
        if (options.method === 'POST') return response;
        return Response.json(initial);
      });
      props.capabilities.queueStart = true;
      const { ownerDocument, button, viewport } = queueDeleteControls(app);
      const sending = app.send(app.rows.value[0], { currentTarget: button, detail: 0 });
      assert.equal(ownerDocument.activeElement, viewport);
      if (updated) props.actions.acceptSnapshot(updated, 'first');
      assert.equal(await sending, error ? false : true);
      assert.equal(ownerDocument.activeElement, viewport);
      assert.equal(app.showQueue.value, true);
      assert.deepEqual(events, []);
      if (error) assert.equal(props.error, error);
    });
  }
});

test('立即发送期间用户主动移焦后不抢回焦点', async t => {
  const pending = Promise.withResolvers();
  const { app, props, events } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') return pending.promise;
    return Response.json({ revision: 'r1', messages: [{ id: 'a', prompt: '待发送' }] });
  });
  props.capabilities.queueStart = true;
  const { ownerDocument, button } = queueDeleteControls(app);
  const other = {};
  const sending = app.send(app.rows.value[0], { currentTarget: button, detail: 0 });
  ownerDocument.activeElement = other;
  props.actions.acceptSnapshot({ revision: 'r2', messages: [] }, 'first');
  pending.resolve(Response.json({ revision: 'r2', messages: [] }));

  assert.equal(await sending, true);
  assert.equal(ownerDocument.activeElement, other);
  assert.deepEqual(events, []);
});

test('鼠标立即发送不主动移焦', async t => {
  const { app, props, events } = await setupQueueWithRequests(t, async (_, options) => {
    if (options.method === 'POST') return Response.json({ revision: 'r2', messages: [] });
    return Response.json({ revision: 'r1', messages: [{ id: 'a', prompt: '待发送' }] });
  });
  props.capabilities.queueStart = true;
  const { ownerDocument, button } = queueDeleteControls(app);

  assert.equal(await app.send(app.rows.value[0], { currentTarget: button, detail: 1 }), true);
  assert.equal(ownerDocument.activeElement, button);
  assert.deepEqual(events, []);
});

for (const { name, desktop = false, remaining = false, error = '', conflict = false, failure, composer = false } of [
  { name: '行内删除后还有消息', desktop: true, remaining: true },
  { name: '菜单删除末条后队列仍有提示', error: '请核对队列' },
  { name: '菜单删除冲突，补读后保留替补行', conflict: true, remaining: true },
  { name: '菜单删除服务失败，实时清空后保留替补行', failure: 503, remaining: true },
  { name: '行内删除末条后回到普通输入区', desktop: true, composer: true },
  { name: '菜单删除末条后回到普通输入区', composer: true },
]) {
  test(`键盘删除先聚焦队列，${name}`, async t => {
    const other = { id: 'b', prompt: '另一条' };
    const updated = { revision: 'r2', messages: remaining ? [other] : [], error };
    const pending = Promise.withResolvers();
    const writes = [];
    const { app, props, events } = await setupQueueWithRequests(t, async (_, options) => {
      if (options.method === 'POST') {
        writes.push(JSON.parse(options.body));
        return pending.promise;
      }
      if (writes.length) return Response.json(updated);
      return Response.json({ revision: 'r1', messages: [{ id: 'a', prompt: '待删除' }, ...updated.messages] });
    }, { desktop });
    if (!desktop) {
      app.openMenu('a', { currentTarget: {} });
      await vue.nextTick();
    }
    const { ownerDocument, button, viewport } = queueDeleteControls(app);
    const deleting = app.remove(desktop ? 'a' : app.menuMessage.value, { currentTarget: button, detail: 0 });
    assert.equal(ownerDocument.activeElement, viewport);
    assert.equal(props.busy, true);
    if (!desktop && !conflict) props.actions.acceptSnapshot(updated, 'first');
    await vue.nextTick();
    assert.equal(app.showQueue.value, true, '实时快照先清空列表时仍保留焦点所在区域');
    assert.deepEqual(events, []);
    const failed = conflict || failure !== undefined;
    pending.resolve(failed ? Response.json({ message: '删除失败' }, { status: conflict ? 409 : failure }) : Response.json(updated));
    assert.equal(await deleting, !failed);
    assert.equal(app.showQueue.value, !composer);
    assert.deepEqual(writes, [{ action: 'delete', messageId: 'a', revision: 'r1' }]);
    assert.equal(props.error, failed ? '删除失败' : '');
    if (remaining) assert.deepEqual(props.queue.messages.map(message => message.id), ['b']);
    assert.deepEqual(events, composer ? ['edited'] : []);
    if (!composer) assert.equal(ownerDocument.activeElement, viewport);
  });
}

for (const { name, detail = 0, focused = true, move = false, switchThread = false } of [
  { name: '触摸删除', detail: 1 },
  { name: '删除入口未持焦', focused: false },
  { name: '删除期间主动移焦', move: true },
  { name: '删除期间切聊', switchThread: true },
]) {
  test(`${name}时末条回执不抢焦点`, async t => {
    const pending = Promise.withResolvers();
    const props = vue.reactive({
      threadId: 'first', queue: { messages: [{ id: 'a', prompt: '待删除' }] },
      actions: { remove: () => pending.promise },
    });
    const emit = t.mock.fn();
    const app = setupQueue(t, props, { emit });
    const { ownerDocument, button, viewport } = queueDeleteControls(app);
    const other = {};
    if (!focused) ownerDocument.activeElement = other;
    const deleting = app.remove('a', { currentTarget: button, detail });
    if (detail || !focused) assert.equal(ownerDocument.activeElement, focused ? button : other);
    else assert.equal(ownerDocument.activeElement, viewport);
    if (move) ownerDocument.activeElement = other;
    if (switchThread) props.threadId = 'second';
    const beforeResult = ownerDocument.activeElement;
    props.queue = { messages: [] };
    pending.resolve(true);
    await deleting;
    assert.equal(emit.mock.callCount(), 0);
    assert.equal(ownerDocument.activeElement, beforeResult);
  });
}

test('在另一条消息重开后旧关闭通知不清除新入口，真正关闭后旧操作不移动消息', async t => {
  const reorder = t.mock.fn();
  const props = vue.reactive({
    capabilities: { queueReorder: true }, actions: { reorder },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '相同正文' }, { id: 'b', prompt: '相同正文' }] },
  });
  const app = setupQueue(t, props);
  let open = true;
  app.menu.value = { matches: selector => selector === ':popover-open' && open };
  const first = {}, second = {};
  app.openMenu('a', { currentTarget: first });
  await vue.nextTick();
  assert.equal(app.anchor.value, first);
  open = false;
  app.openMenu('b', { currentTarget: second });
  await vue.nextTick();
  open = true;
  app.onMenuToggle();
  assert.equal(app.anchor.value, second);
  assert.equal(app.menuRow.value.id, 'b');
  props.queue.messages.reverse();
  assert.equal(app.menuIndex.value, 0);
  open = false;
  app.onMenuToggle();
  assert.equal(app.anchor.value, undefined);
  assert.equal(app.menuRow.value, undefined);
  app.move(1);
  assert.equal(reorder.mock.callCount(), 0);
});

test('换位丢失焦点后回到菜单继续导航，原焦点仍在、已移出或菜单已关时不抢焦点', async t => {
  const props = vue.reactive({
    capabilities: { queueEdit: true, queueReorder: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '第一条' }, { id: 'b', prompt: '目标' }] },
  });
  const app = setupQueue(t, props);
  const up = {}, outside = {};
  const ownerDocument = { activeElement: up, body: {} };
  let open = true;
  const focus = t.mock.fn(() => { ownerDocument.activeElement = app.menu.value; });
  app.menu.value = {
    ownerDocument, focus,
    matches: selector => selector === ':popover-open' ? open : ownerDocument.activeElement === up,
  };
  app.openMenu('b', { currentTarget: {} });
  await vue.nextTick();
  await app.preserveMenuFocus();
  assert.equal(focus.mock.callCount(), 0);
  props.queue.messages.reverse();
  assert.equal(app.menuIndex.value, 0);
  const moved = app.preserveMenuFocus();
  ownerDocument.activeElement = ownerDocument.body;
  await moved;
  assert.equal(ownerDocument.activeElement, app.menu.value);
  assert.deepEqual(focus.mock.calls[0].arguments, [{ preventScroll: true }]);
  assert.match(source, /role="menu" tabindex="-1"[^>]*@vue:before-update="preserveMenuFocus"[^>]*@keydown="menuKeys"/);

  ownerDocument.activeElement = up;
  const leaving = app.preserveMenuFocus();
  ownerDocument.activeElement = outside;
  await leaving;
  assert.equal(ownerDocument.activeElement, outside);
  const elsewhere = app.preserveMenuFocus();
  ownerDocument.activeElement = ownerDocument.body;
  await elsewhere;
  ownerDocument.activeElement = up;
  const closing = app.preserveMenuFocus();
  open = false;
  ownerDocument.activeElement = ownerDocument.body;
  await closing;
  assert.equal(focus.mock.callCount(), 1);
});

test('后台读取空队列不占位，有消息或需要恢复时保留队列区域', t => {
  const props = vue.reactive({ threadId: 'quiet', loading: true, queue: null, error: '' });
  const app = setupQueue(t, props);
  assert.equal(app.showQueue.value, false);
  props.queue = { messages: [] };
  assert.equal(app.showQueue.value, false);
  props.queue.messages.push({ id: 'existing' });
  assert.equal(app.showQueue.value, true);
  assert.equal(app.locked.value, true);
  props.queue.messages = [];
  props.loading = false;
  props.error = '读取失败';
  assert.equal(app.showQueue.value, true);
});

test('列表和编辑面板互斥展示读取状态，手动重读期间保留同一按钮且不响应长按', () => {
  const notices = source.match(/<p v-if="\(error \|\| retrying\) && !?showEditorStatus"[\s\S]*?<\/p>/g);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /&& !showEditorStatus"/);
  assert.match(notices[1], /&& showEditorStatus"/);
  for (const notice of notices) {
    assert.match(notice, /:role="error \? 'alert' : undefined"/);
    assert.match(notice, /role="status".*正在读取队列…/);
    assert.match(notice, /<button[^>]*:disabled="busy" :aria-disabled="loading \|\| undefined"/);
    assert.match(notice, /@keydown.enter="trackEditorEnter" @click="reload">重新读取/);
    const render = vue.compile(notice, { isCustomElement: tag => tag === 'Loading' });
    const state = { error: '重读期间收到错误', loading: true, retrying: true, busy: false,
      showEditorStatus: notice === notices[1], trackEditorEnter() {}, reload() {} };
    const [message, retry] = render(state, []).children;
    assert.equal(message.children, state.error);
    assert.equal(retry.props['aria-busy'], true);
    assert.equal(retry.props['aria-disabled'], true);
    assert.equal(retry.props.disabled, false, '保留原按钮的键盘焦点');
  }
});

for (const { name, desktop = false, editing = false, empty = false, disabled = false, move = false, detail = 0, target } of [
  { name: '有消息时回到队列', target: 'queue' },
  { name: '空队列回到普通输入区', empty: true, target: 'composer' },
  { name: '手机编辑时目标被取走仍回到本地稿', editing: true, empty: true, target: 'editor' },
  { name: '桌面编辑时从列表回到本地稿', desktop: true, editing: true, target: 'editor' },
  { name: '正文禁用时留在编辑表单', editing: true, disabled: true, target: 'form' },
  { name: '已移焦时不返回普通输入区', empty: true, move: true },
  { name: '触屏重读不唤起正文键盘', editing: true, detail: 1 },
]) {
  test(`队列重读失败可原位再试，成功后${name}`, async t => {
    const original = { id: 'a', prompt: '[引用](codex://threads/source)\n\n原稿' };
    const retry = Promise.withResolvers();
    const requests = [];
    const { app, props, events, reloadQueue } = await setupQueueWithRequests(t, async (_, options) => {
      requests.push(options.method ?? 'GET');
      if (requests.length === 1) return Response.json({ revision: 'r1', messages: [original] });
      if (requests.length === 2) return Response.json({ message: '重读失败' }, { status: 503 });
      return retry.promise;
    }, { desktop });
    assert.equal(app.showEditorStatus.value, false);
    if (editing) {
      app.edit(app.rows.value[0]);
      app.editing.value.prompt = '本地改稿';
      await setImmediate();
    }
    props.disabled = disabled;
    props.actions.acceptError('读取失败');
    const ownerDocument = {};
    const button = { ownerDocument };
    ownerDocument.activeElement = button;
    const event = { currentTarget: button, detail };
    const focused = [];
    app.queueViewport.value = { focus() { focused.push('queue'); } };
    const restoreRange = t.mock.fn();
    app.editor.value = {
      disabled, selectionStart: 1, selectionEnd: 3, selectionDirection: 'backward',
      focus() {
        focused.push('editor');
        this.selectionStart = this.selectionEnd = 0;
        this.selectionDirection = 'none';
      },
      setSelectionRange: restoreRange,
      form: { focus() { focused.push('form'); } },
    };
    await reloadQueue(event);
    assert.equal(props.error, '重读失败');
    assert.deepEqual(focused, []);
    assert.equal(restoreRange.mock.callCount(), 0);
    assert.deepEqual(events, ['reload']);
    assert.equal(app.retrying.value, undefined);
    const pending = reloadQueue(event);
    await vue.nextTick();
    assert.equal(props.error, '');
    assert.equal(props.loading, true);
    assert.ok(app.retrying.value);
    assert.equal(app.showEditorStatus.value, editing && !desktop);
    props.actions.acceptError('期间到达的错误');
    app.reload(event);
    if (move) ownerDocument.activeElement = 'other';
    retry.resolve(Response.json({ revision: 'r2', messages: empty ? [] : [original] }));
    await pending;
    assert.equal(props.error, '');
    assert.equal(props.loading, false);
    assert.deepEqual(requests, ['GET', 'GET', 'GET']);
    assert.deepEqual(events, target === 'composer' ? ['reload', 'reload', 'edited'] : ['reload', 'reload']);
    assert.deepEqual(focused, target && target !== 'composer' ? [target] : []);
    assert.deepEqual(restoreRange.mock.calls.map(call => call.arguments), target === 'editor' ? [[1, 3, 'backward']] : []);
    assert.equal(app.retrying.value, undefined);
    if (editing) {
      assert.equal(app.editingOpen.value, true);
      assert.equal(app.editing.value.revision, 'r1');
      assert.equal(app.draftText.value, '[引用](codex://threads/source)\n\n本地改稿');
      assert.equal(app.showRecovery.value, true);
    }
  });
}

async function startCopy(t) {
  const clipboard = Promise.withResolvers();
  const copyText = t.mock.fn(() => clipboard.promise);
  const select = t.mock.fn();
  const props = vue.reactive({
    capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿', status: 'queued' }] },
  });
  const app = openEditor(t, props, () => {}, copyText);
  props.queue = { revision: 'r2', messages: [] };
  app.editor.value = { select };
  await vue.nextTick();
  const copying = app.copyEdits();
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments), [['原稿']]);
  assert.equal(app.copyStatus.value, '', '等待复制结果时不提前提示');
  assert.equal(select.mock.callCount(), 0);
  return { app, clipboard, copying, copyText, select };
}

test('立即发送超时后编辑已追加的消息，409 重读同版可复制引用和改稿，无需确认新版也不自动重发', async t => {
  const reference = '[引用](codex://threads/source)\n\n';
  const initial = { revision: 'r1', messages: [{ id: 'b', prompt: reference + '原稿' }] };
  const conflict = '这条消息已经提交，请先刷新并移除队列项。';
  const calls = [];
  const { app, props, copyText } = await setupQueueWithRequests(t, (url, { method = 'GET', body }) => {
    const input = body ? JSON.parse(body) : null;
    calls.push([url, method, input]);
    if (method === 'GET') return Response.json(initial);
    if (input.action === 'send') return Response.json({ message: '超时' }, { status: 408 });
    if (calls.length > 4) return Response.json({ message: conflict }, { status: 408 });
    return Response.json({ message: conflict }, { status: 409 });
  });
  props.capabilities.queueStart = true;
  const selected = app.rows.value[0];
  assert.equal(await app.send(selected), false);
  assert.equal(app.canSend('b'), false);
  app.edit(selected);
  app.editing.value.prompt = '本地改稿';
  assert.equal(app.showRecovery.value, false, '前一次发送超时不代表编辑被拒');
  await app.save();
  await setImmediate();

  assert.equal(props.error, conflict);
  assert.deepEqual(props.queue, initial);
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editing.value.prompt, '本地改稿');
  assert.equal(app.draftText.value, reference + '本地改稿');
  assert.equal(app.editingChanged.value, false);
  assert.equal(app.recoveryNotice.value, '');
  assert.equal(app.canEdit.value, true);
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, [reference + '本地改稿']);
  app.keepEditing();
  assert.equal(app.copyStatus.value, '已复制修改', '同版不需要重新确认');
  const url = '/api/threads/first/queue';
  assert.deepEqual(calls, [
    [url, 'GET', null],
    [url, 'POST', { action: 'send', messageId: 'b', revision: 'r1' }],
    [url, 'POST', { action: 'edit', messageId: 'b', revision: 'r1', prompt: reference + '本地改稿' }],
    [url, 'GET', null],
  ]);
  await app.save();
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[4], calls[2], '手动重试仍只编辑原行');
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.showRecovery.value, false, '重试超时不沿用上次拒绝');
  assert.equal(app.copyStatus.value, '');
  assert.equal(app.draftText.value, reference + '本地改稿');
});

test('编辑冲突后重读失败保稿，再次读取新版须确认后才能保存', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] };
  const latest = { revision: 'r2', messages: [{ id: 'a', prompt: '[新引用](codex://threads/other)\n\n电脑改稿' }] };
  const recovery = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const { app, props, copyText, reloadQueue } = await openEditorWithQueue(t, async (_, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return writes.length === 1
        ? Response.json({ message: '队列已变化' }, { status: 409 })
        : Response.json({ ...latest, revision: 'r3' });
    }
    reads++;
    if (reads === 1) return Response.json(initial);
    if (reads === 2 || reads === 3) return Response.json({ message: '重读失败' }, { status: 503 });
    return recovery.promise;
  });
  app.editing.value.prompt = '本地改稿';
  await app.save();
  assert.equal(props.error, '队列已变化');
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editingChanged.value, false);
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['本地改稿']);
  await reloadQueue();
  assert.equal(props.error, '重读失败');
  assert.equal(app.editing.value.prompt, '本地改稿');
  assert.equal(app.editing.value.revision, 'r1');
  const reading = reloadQueue();
  app.reload();
  assert.equal(props.loading, true);
  app.editing.value.prompt = '重读中继续写';
  await app.save();
  assert.equal(writes.length, 1);
  props.actions.acceptError('队列读取中收到错误', 'first');
  app.reload();
  assert.equal(reads, 4);
  recovery.resolve(Response.json(latest));
  await reading;
  assert.equal(props.error, '');
  assert.equal(props.loading, false);
  assert.equal(app.editingChanged.value, true);
  assert.equal(app.editing.value.revision, 'r1');
  assert.equal(app.editing.value.prompt, '重读中继续写');
  await app.save();
  assert.equal(writes.length, 1);
  app.keepEditing();
  assert.equal(app.showRecovery.value, false, '采用新版后不再保留旧版的拒绝状态');
  await app.save();
  assert.deepEqual(writes, [
    { action: 'edit', messageId: 'a', prompt: '本地改稿', revision: 'r1' },
    { action: 'edit', messageId: 'a', prompt: '[新引用](codex://threads/other)\n\n重读中继续写', revision: 'r2' },
  ]);
  assert.equal(app.editingOpen.value, false);
});

test('实时快照中止 409 自动重读时仍保持写入锁，旧读取迟到后只能采用实时版本', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] };
  const live = { revision: 'live', messages: [{ id: 'a', prompt: '[新引用](codex://threads/live)\n\n实时修改' }] };
  const pending = Promise.withResolvers();
  let readSignal;
  const requests = [];
  const { app, props } = await openEditorWithQueue(t, async (_, options) => {
    requests.push(options.method || 'GET');
    if (requests.length === 1) return Response.json(initial);
    if (options.method === 'POST') return Response.json({ message: '队列已变化' }, { status: 409 });
    readSignal = options.signal;
    return pending.promise;
  });
  app.editing.value.prompt = '本地修改';
  const saving = app.save();
  await setImmediate();
  assert.equal(props.loading, true);
  props.actions.acceptSnapshot(live, 'first');
  assert.equal(readSignal.aborted, true);
  assert.equal(props.loading, false);
  assert.equal(props.busy, true);
  app.closeEditor();
  app.keepEditing();
  await app.save();
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editing.value.revision, 'r1');

  pending.resolve(Response.json({ revision: 'stale', messages: [] }));
  await saving;
  assert.equal(props.busy, false);
  assert.equal(props.error, '队列已变化');
  assert.deepEqual(props.queue, live);
  assert.equal(app.editingOpen.value, true);
  app.keepEditing();
  assert.equal(app.editing.value.revision, 'live');
  assert.equal(app.editing.value.contexts[0].mention, '[新引用](codex://threads/live)');
  assert.equal(app.editing.value.prompt, '本地修改');
  assert.deepEqual(requests, ['GET', 'POST', 'GET']);
});

test('编辑结果超时后手动重读，原消息已被取走时保留带引用的本地稿，不改写同位置的新消息', async t => {
  const reference = '[引用](codex://threads/source)\n\n';
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: reference + '原稿' }] };
  const next = { revision: 'r2', messages: [{ id: 'b', prompt: reference + '原稿' }] };
  const requests = [];
  const { app, props, copyText, reloadQueue } = await openEditorWithQueue(t, async (_, options) => {
    requests.push(options.method || 'GET');
    if (options.method === 'POST') return Response.json({ message: '超时' }, { status: 408 });
    return Response.json(requests.length === 1 ? initial : next);
  });
  app.editing.value.prompt = '待核实的修改';
  await app.save();
  assert.match(props.error, /等待操作结果超时.*确认是否已生效/);
  assert.equal(props.busy, false);
  assert.equal(app.editingOpen.value, true);
  assert.deepEqual(requests, ['GET', 'POST']);
  await reloadQueue();
  assert.equal(props.error, '');
  assert.deepEqual(props.queue, next);
  assert.equal(app.editingMessage.value, undefined);
  app.keepEditing();
  await app.save();
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, [reference + '待核实的修改']);
  app.editing.value.prompt = '';
  await vue.nextTick();
  assert.equal(app.copyStatus.value, '');
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[1].arguments, [reference], '删空正文后仍能复制原消息的引用');
  assert.equal(app.editingOpen.value, true);
  assert.deepEqual(requests, ['GET', 'POST', 'GET']);
});

test('队列快照缺失时可复制且不误报移除，同版恢复不重写，明确空列表才提示移除', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] };
  const requests = [];
  const { app, props, copyText } = await openEditorWithQueue(t, async (_, options) => {
    requests.push(options.method || 'GET');
    return Response.json(initial);
  });
  app.editing.value.prompt = '本地修改';
  props.actions.acceptSnapshot(null, 'first');
  assert.equal(app.showRecovery.value, true);
  assert.equal(app.recoveryNotice.value, '');
  props.actions.acceptError('队列读取失败', 'first');
  assert.equal(props.error, '队列读取失败');
  assert.equal(app.recoveryNotice.value, '');
  app.keepEditing();
  await app.save();
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['本地修改']);
  assert.equal(app.editing.value.revision, 'r1');

  props.actions.acceptSnapshot(initial, 'first');
  assert.equal(props.error, '');
  assert.equal(app.showRecovery.value, false);
  assert.equal(app.copyStatus.value, '');
  assert.equal(app.editing.value.prompt, '本地修改');
  props.capabilities.queueEdit = false;
  assert.equal(app.recoveryNotice.value, '当前无法编辑队列，你可以复制修改。');
  props.actions.acceptSnapshot({ revision: 'r2', messages: [] }, 'first');
  assert.equal(app.recoveryNotice.value, '消息已执行或移除');
  assert.equal(app.editingOpen.value, true);
  assert.deepEqual(requests, ['GET']);
});

test('迟到的首读不能撤销换版提示，确认后队列回到原版也不回退编辑稿', async t => {
  const initial = { revision: 'initial', messages: [{ id: 'target', prompt: '原稿' }] };
  const prefix = '# Files mentioned by the user:\n## new.txt: /new/file.txt\n\n## My request:\n';
  const live = { revision: 'live', messages: [{ id: 'target', prompt: prefix + '电脑改稿', attachmentCount: 1 }] };
  const firstRead = Promise.withResolvers();
  const requests = [];
  const { app, props } = await setupQueueWithRequests(t, (_, options) => {
    requests.push(options);
    return firstRead.promise;
  }, { desktop: true });

  props.actions.acceptSnapshot(initial, 'first');
  assert.equal(requests[0].signal.aborted, true);
  app.edit(app.rows.value[0]);
  const focus = t.mock.fn();
  app.editor.value = { focus };
  app.editing.value.prompt = '本地正文';
  await setImmediate();

  props.actions.acceptSnapshot(live, 'first');
  assert.equal(app.showRecovery.value, true);
  firstRead.resolve(Response.json(initial));
  await setImmediate();
  assert.equal(app.showRecovery.value, true);
  assert.equal(app.latestContent.value.text, '电脑改稿');
  assert.equal(app.editing.value.prefix, '');
  assert.equal(app.editing.value.revision, 'initial');
  app.keepEditing();
  assert.equal(app.showRecovery.value, false);

  // 同一份内容从当前订阅重新发布时，仍要按已确认的编辑版本核对。
  props.actions.acceptSnapshot(initial, 'first');
  await setImmediate();
  assert.equal(app.canEdit.value, true);
  await app.save();
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.showRecovery.value, true);
  assert.equal(app.recoveryNotice.value, '');
  assert.equal(app.latestContent.value.text, '原稿');
  assert.deepEqual(app.editing.value, { id: 'target', prompt: '本地正文', prefix, contexts: [], revision: 'live' });
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(requests.length, 1);
});

test('目标移除后替补行不借用编辑状态，同 ID 新版本恢复后按新附件保存', async t => {
  const oldPrefix = '# Files mentioned by the user:\n## old.txt: /old/file.txt\n\n## My request:\n';
  const newPrefix = '# Files mentioned by the user:\r\n## new.txt: C:/new/file.txt\r\n\r\n## My request:\r\n';
  const edit = t.mock.fn(async () => true);
  const replacement = { id: 'replacement', prompt: '替补行' };
  const props = vue.reactive({
    desktop: true, threadId: 'first', capabilities: { queueEdit: true }, actions: { edit },
    queue: { revision: 'r1', messages: [{ id: 'target', prompt: oldPrefix + '原稿', attachmentCount: 1 }] },
  });
  const app = setupQueue(t, props);
  app.edit(app.rows.value[0]);
  app.editing.value.prompt = '本地正文';
  const focus = t.mock.fn();
  app.editor.value = { focus };
  await setImmediate();
  assert.deepEqual(focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);

  props.queue = { revision: 'r2', messages: [replacement] };
  await vue.nextTick();
  assert.deepEqual(app.rows.value.map(message => message.id), ['replacement']);
  assert.equal(app.editing.value.id, 'target');
  assert.equal(app.editing.value.prompt, '本地正文');
  assert.equal(app.editing.value.prefix, oldPrefix);
  assert.equal(app.editingMessage.value, undefined);
  assert.equal(app.recoveryNotice.value, '消息已执行或移除');
  assert.equal(focus.mock.callCount(), 1);

  props.queue = {
    revision: 'r3',
    messages: [replacement, { id: 'target', prompt: newPrefix + '电脑新版', attachmentCount: 1 }],
  };
  await vue.nextTick();
  assert.deepEqual(app.rows.value.map(message => message.id), ['replacement', 'target']);
  assert.equal(app.editing.value.id, 'target');
  assert.equal(app.editing.value.prompt, '本地正文');
  assert.equal(app.editing.value.prefix, oldPrefix);
  assert.equal(app.editingMessage.value.id, 'target');
  assert.equal(app.editingChanged.value, true);
  assert.equal(focus.mock.callCount(), 1);

  app.keepEditing();
  assert.equal(app.editing.value.id, 'target');
  assert.equal(app.editing.value.prompt, '本地正文');
  assert.equal(app.editing.value.prefix, newPrefix);
  assert.equal(app.editing.value.revision, 'r3');
  await app.save();
  assert.deepEqual(editRequests(edit), [['target', newPrefix + '本地正文', 'r3']]);
  assert.equal(app.editingOpen.value, false);
  assert.equal(focus.mock.callCount(), 1);
});

test('保存期间原消息先换版再被取走，迟到的失败保留可复制的本地稿且不改写替补行', async t => {
  const reference = '[原引用](codex://threads/source)\n\n';
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: reference + '原稿' }] };
  const updated = { revision: 'r2', messages: [{ id: 'a', prompt: '[新引用](codex://threads/other)\n\n电脑新版' }] };
  const replacement = { revision: 'r3', messages: [{ id: 'b', prompt: '替补行' }] };
  const pending = Promise.withResolvers();
  const requests = [];
  const { app, props, copyText } = await openEditorWithQueue(t, async (_, options) => {
    if (options.method === 'POST') {
      requests.push(JSON.parse(options.body));
      return pending.promise;
    }
    requests.push('GET');
    return Response.json(initial);
  });
  app.editing.value.prompt = '本地修改';
  const saving = app.save();
  props.actions.acceptSnapshot(updated, 'first');
  assert.equal(props.busy, true);
  assert.equal(app.editingChanged.value, true);
  assert.equal(app.latestContent.value.text, '电脑新版');
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, [reference + '本地修改']);

  props.actions.acceptSnapshot(replacement, 'first');
  pending.resolve(Response.json({ message: '保存失败' }, { status: 503 }));
  await saving;
  assert.equal(props.busy, false);
  assert.equal(props.error, '保存失败');
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editing.value.id, 'a');
  assert.equal(app.editing.value.revision, 'r1');
  assert.equal(app.editingMessage.value, undefined);
  assert.equal(app.recoveryNotice.value, '消息已执行或移除');
  app.editing.value.prompt += '\n继续补充';
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[1].arguments, [reference + '本地修改\n继续补充']);
  app.keepEditing();
  await app.save();
  assert.deepEqual(props.queue, replacement);
  assert.deepEqual(requests, ['GET', { action: 'edit', messageId: 'a', prompt: reference + '本地修改', revision: 'r1' }]);
});

test('写入成功但流快照与回执版本不同，补读失败后关闭桌面编辑器，列表重试只读不重写', async t => {
  const initial = { revision: 'initial', messages: [{ id: 'a', prompt: '原稿' }] };
  const saved = { revision: 'saved', messages: [{ id: 'a', prompt: '本地修改' }] };
  const live = { revision: 'live', messages: [{ id: 'b', prompt: '另一条' }] };
  const recheck = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const { app, props, events, reloadQueue } = await openEditorWithQueue(t, async (_, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return Response.json(saved);
    }
    reads++;
    if (reads === 1) return Response.json(initial);
    if (reads === 2) return recheck.promise;
    return Response.json({ revision: 'latest', messages: [] });
  }, { desktop: true });
  app.editing.value.prompt = '本地修改';
  const saving = app.save();
  props.actions.acceptSnapshot(live, 'first');
  await setImmediate();
  assert.equal(reads, 2);
  assert.equal(props.busy, true);
  assert.equal(props.loading, true);
  app.closeEditor();
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editing.value.prompt, '本地修改');
  assert.deepEqual(events, []);

  recheck.resolve(Response.json({ message: '补读失败' }, { status: 503 }));
  await saving;
  await vue.nextTick();
  assert.equal(props.busy, false);
  assert.equal(props.loading, false);
  assert.equal(props.error, '补读失败');
  assert.deepEqual(props.queue, live, '不能用迟到的成功回执恢复已消失的消息');
  assert.equal(app.editingOpen.value, false);
  assert.equal(app.editing.value, undefined);
  assert.deepEqual(events, ['edited']);
  await reloadQueue();
  assert.deepEqual(events, ['edited', 'reload']);
  assert.equal(props.queue.revision, 'latest');
  assert.equal(props.error, '');
  assert.equal(reads, 3);
  assert.deepEqual(writes, [{ action: 'edit', messageId: 'a', prompt: '本地修改', revision: 'initial' }]);
});

test('已有换版冲突时，重读或写入期间不能采用版本、重复读取或提交', async t => {
  const props = vue.reactive({
    capabilities: { queue: true, queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] },
    actions: { edit: t.mock.fn() },
    error: '等待确认',
  });
  const emit = t.mock.fn();
  const copyText = t.mock.fn();
  const app = openEditor(t, props, emit, copyText);
  app.editing.value.prompt = '本地正文';
  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '不同的正文' }] };
  for (const lock of ['loading', 'busy']) {
    props[lock] = true;
    app.reload();
    app.keepEditing();
    await app.save();
    assert.equal(app.editing.value.revision, 'r1');
    props[lock] = false;
  }
  props.capabilities.queueEdit = false;
  props.queue = { revision: 'r3', messages: [] };
  assert.equal(app.editingMessage.value, undefined);
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['本地正文']);
  props.capabilities.queueEdit = true;
  await vue.nextTick();
  app.keepEditing();
  await app.save();
  assert.equal(app.editing.value.revision, 'r1', '编辑权限恢复不能采用已移除的目标');
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[1].arguments, ['本地正文']);
  assert.equal(app.editing.value.prompt, '本地正文');
  assert.equal(app.editingOpen.value, true);
  assert.equal(emit.mock.callCount(), 0);
  assert.equal(props.actions.edit.mock.callCount(), 0);
});

test('仅撤销队列编辑权限时可复制带引用的本地稿，同版恢复后仍需手动保存', async t => {
  const reference = '[原引用](codex://threads/original)\n\n';
  const edit = t.mock.fn(async () => true);
  const copyText = t.mock.fn();
  const props = vue.reactive({
    capabilities: { queue: true, queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: reference + '原稿' }] },
    actions: { edit },
  });
  const app = openEditor(t, props, () => {}, copyText);
  app.editing.value.prompt = '本地改稿';
  props.capabilities = { queue: true };
  assert.equal(app.editRevoked.value, false, '未返回编辑能力时不提示撤销');
  assert.equal(app.showRecovery.value, false);
  props.capabilities.queueEdit = false;
  await vue.nextTick();
  assert.equal(app.editRevoked.value, true);
  assert.equal(app.editingChanged.value, false);
  assert.equal(app.showRecovery.value, true);
  assert.match(source, /v-if="showRecovery" class="queue-edit-recovery">[\s\S]*?<button type="button"[^>]*@keydown.enter="trackEditorEnter" @click="copyEdits">/);
  await app.save();
  assert.equal(app.editingOpen.value, true);
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments), [[reference + '本地改稿']]);
  assert.equal(app.copyStatus.value, '已复制修改');
  const clipboard = Promise.withResolvers();
  copyText.mock.mockImplementationOnce(() => clipboard.promise);
  const select = t.mock.fn();
  app.editor.value = { select };
  const copying = app.copyEdits();
  assert.equal(app.copyStatus.value, '', '再次复制时不沿用上次结果');
  props.capabilities.queueEdit = true;
  await vue.nextTick();
  assert.equal(app.editRevoked.value, false);
  assert.equal(app.showRecovery.value, false);
  clipboard.reject(new Error('权限恢复前的复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '');
  assert.equal(select.mock.callCount(), 0);
  assert.equal(edit.mock.callCount(), 0);
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', reference + '本地改稿', 'r1']]);
  assert.equal(app.editingOpen.value, false);
});

test('同版恢复编辑权限后仍受外层禁用、其他消息发送和队列错误限制，解除后只手动保存一次', async t => {
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queue: true, queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }, { id: 'b', prompt: '另一条' }] },
    actions: { edit },
  });
  const app = openEditor(t, props, () => {});
  app.editing.value.prompt = '本地修改';
  props.capabilities.queueEdit = false;
  await vue.nextTick();
  props.disabled = true;
  props.capabilities.queueEdit = true;
  await app.save();
  props.queue.messages[1].sending = true;
  props.disabled = false;
  await app.save();
  props.queue.error = '队列状态异常';
  props.queue.messages[1].sending = false;
  await app.save();
  props.queue.error = null;
  await vue.nextTick();
  assert.equal(app.editingOpen.value, true);
  assert.equal(edit.mock.callCount(), 0);
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', '本地修改', 'r1']]);
  assert.equal(app.editingOpen.value, false);
});

for (const status of [200, 403]) {
  test(`保存发出后撤销编辑权限，迟到的 ${status} 回执仅在成功时关闭，失败须恢复权限再手动保存`, async t => {
    const reference = '[引用](codex://threads/first)\n\n';
    const initial = { revision: 'r1', messages: [{ id: 'a', prompt: reference + '原稿' }] };
    const saved = { revision: 'r2', messages: [{ id: 'a', prompt: reference + '本地改稿' }] };
    const edit = { action: 'edit', messageId: 'a', prompt: reference + '本地改稿', revision: 'r1' };
    const pending = Promise.withResolvers();
    const writes = [];
    let reads = 0;
    const { app, props, copyText } = await openEditorWithQueue(t, async (_, options) => {
      if (options.method !== 'POST') {
        reads++;
        return Response.json(initial);
      }
      writes.push(JSON.parse(options.body));
      return writes.length === 1 ? pending.promise : Response.json(saved);
    });
    app.editing.value.prompt = '本地改稿';
    const saving = app.save();
    await app.save();
    props.capabilities.queueEdit = false;
    await vue.nextTick();
    app.closeEditor();
    await app.save();
    assert.equal(props.busy, true);
    assert.equal(app.editingOpen.value, true);
    assert.equal(app.editRevoked.value, true);
    assert.deepEqual(props.queue, initial);
    await app.copyEdits();
    assert.deepEqual(copyText.mock.calls[0].arguments, [edit.prompt]);
    assert.deepEqual(writes, [edit]);

    const clipboard = Promise.withResolvers();
    copyText.mock.mockImplementationOnce(() => clipboard.promise);
    const selected = [];
    const focus = t.mock.fn();
    app.manualCopy.value = { focus, select: () => selected.push(app.draftText.value) };
    const copying = app.copyEdits();
    assert.deepEqual(copyText.mock.calls[1].arguments, [edit.prompt]);
    assert.equal(app.copyStatus.value, '');
    if (status === 200) {
      props.actions.acceptSnapshot(saved, 'first');
      await vue.nextTick();
      assert.equal(props.busy, true);
      assert.equal(app.editingOpen.value, true, '实时版本先到时仍需等待写入回执');
      assert.equal(app.editing.value.revision, 'r1');
    }
    pending.resolve(status === 200 ? Response.json(saved) : Response.json({ message: '编辑权限已撤销' }, { status }));
    await saving;
    assert.equal(props.busy, false);
    assert.equal(app.editingOpen.value, status !== 200);
    clipboard.reject(new Error('写入回执后复制失败'));
    await copying;
    assert.equal(focus.mock.callCount(), status === 403 ? 1 : 0, '保存成功关闭后不能抢回焦点');
    assert.deepEqual(selected, status === 403 ? [edit.prompt] : []);
    assert.equal(app.copyStatus.value, status === 403 ? '请手动复制选中的文字' : '');
    if (status === 403) {
      assert.equal(props.error, '编辑权限已撤销');
      assert.deepEqual(props.queue, initial);
      assert.equal(app.editing.value.prompt, '本地改稿');
      assert.equal(app.editing.value.revision, 'r1');
      await app.save();
    }
    props.capabilities.queueEdit = true;
    await vue.nextTick();
    assert.equal(app.copyStatus.value, '', '同版恢复后移除手动复制框');
    assert.deepEqual(writes, [edit], '撤权期间与恢复时均不能重发');
    assert.equal(app.editingOpen.value, status === 403);
    if (status === 403) await app.save();
    assert.deepEqual(writes, status === 200 ? [edit] : [edit, edit]);
    assert.equal(reads, 1, '同版回执或明确拒绝均不触发补读');
    assert.equal(props.error, '');
    assert.equal(props.busy, false);
    assert.deepEqual(props.queue, saved);
    assert.equal(app.editingOpen.value, false);
  });
}

test('撤权换版不能采用新引用，权限恢复后键盘确认保留正文选区，手动保存才提交', async t => {
  const edit = t.mock.fn(async () => true);
  const clipboard = Promise.withResolvers();
  const copyText = t.mock.fn(() => clipboard.promise);
  const props = vue.reactive({
    desktop: true, capabilities: { queue: true, queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '[原引用](codex://threads/old)\n\n原稿' }] },
    actions: { edit },
  });
  const app = openEditor(t, props, () => {}, copyText);
  app.editing.value.prompt = '本地正文';
  await setImmediate();
  const button = {};
  const ownerDocument = { activeElement: button, body: {} };
  const focus = t.mock.fn(() => { ownerDocument.activeElement = app.editor.value; });
  const setSelectionRange = t.mock.fn();
  app.editor.value = vue.markRaw({
    ownerDocument, focus, setSelectionRange, selectionStart: 1, selectionEnd: 3, selectionDirection: 'backward',
  });
  const keyboard = { currentTarget: button, detail: 0 };
  props.capabilities.queueEdit = false;
  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '[新引用](codex://threads/new)\n\n电脑改稿' }] };
  await app.keepEditing(keyboard);
  assert.equal(app.editing.value.revision, 'r1');
  assert.equal(focus.mock.callCount(), 0);
  const copying = app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['[原引用](codex://threads/old)\n\n本地正文']);
  props.capabilities.queueEdit = true;
  await vue.nextTick();
  assert.equal(app.editingChanged.value, true);
  await app.save();
  assert.equal(edit.mock.callCount(), 0);
  assert.equal(app.editingOpen.value, true);
  const confirmed = app.keepEditing(keyboard);
  ownerDocument.activeElement = ownerDocument.body;
  await confirmed;
  assert.equal(ownerDocument.activeElement, app.editor.value);
  assert.deepEqual(focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
  assert.deepEqual(setSelectionRange.mock.calls.map(call => call.arguments), [[1, 3, 'backward']]);
  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '', '采用新版引用后不能把原引用的复制结果显示给新稿');
  assert.equal(edit.mock.callCount(), 0);
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', '[新引用](codex://threads/new)\n\n本地正文', 'r2']]);
});

function keyboardEvent(repeat = false) {
  return {
    key: 'Enter', repeat, isComposing: false, keyCode: 13, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

test('行内和更多菜单按 Enter 打开队列编辑时不误换行，松键落在外部也不锁住下次连续换行', async t => {
  assert.match(source, /<button[^>]*title="编辑消息"[^>]*@keydown\.enter="trackEditorEnter" @click="edit\(message\)"/);
  assert.match(source, /<button[^>]*role="menuitem"[^>]*@keydown\.enter="trackEditorEnter" @click="edit\(menuRow\)"/);
  assert.match(source, /<Teleport to="body">\s*<div ref="menu"[^>]*@keydown="menuKeys"[^>]*@keyup\.enter="releaseEditorEnter"/);
  assert.match(source, /<form[^>]*@keyup\.enter="releaseEditorEnter"/);
  assert.match(source, /<textarea ref="editor"[^>]*autofocus\s+@keydown\.enter="preserveCopySelection"/);

  for (const { desktop, fromMenu } of [{ desktop: true, fromMenu: false }, { desktop: false, fromMenu: true }]) {
    const app = setupQueue(t, vue.reactive({
      desktop, capabilities: { queueEdit: true },
      queue: { revision: 'r1', messages: [{ id: 'a', prompt: '行内稿' }, { id: 'b', prompt: '菜单稿' }] },
    }));
    if (fromMenu) {
      app.openMenu('b', { currentTarget: {} });
      await vue.nextTick();
    }
    const first = keyboardEvent();
    app.trackEditorEnter(first);
    assert.equal(first.defaultPrevented, false);
    app.edit(fromMenu ? app.menuRow.value : app.rows.value[0]);
    const focus = t.mock.fn();
    app.editor.value = { focus };
    await setImmediate();
    assert.equal(app.editing.value.prompt, fromMenu ? '菜单稿' : '行内稿');
    assert.equal(focus.mock.callCount(), desktop ? 1 : 0, '桌面主动聚焦，手机由面板处理 autofocus');

    function prevented(event) {
      app.preserveCopySelection(event);
      return event.defaultPrevented;
    }
    assert.equal(prevented({ ...keyboardEvent(true), isComposing: true }), false);
    assert.equal(prevented({ ...keyboardEvent(true), keyCode: 229 }), false);
    assert.equal(prevented(keyboardEvent(true)), true, '打开编辑框的同一次 Enter 不写入正文');
    if (!fromMenu) app.releaseEditorEnter(keyboardEvent());
    assert.equal(prevented(keyboardEvent()), false, '正文主动按下 Enter 可以换行');
    assert.equal(prevented(keyboardEvent(true)), false, '未收到旧按键的 keyup 也能连续换行');
  }
});

test('键盘确认保留输入时只拦截原 Enter 的正文重复键，松开后允许主动换行', async t => {
  assert.match(source, /@keydown.enter="trackEditorEnter" @click="keepEditing"/);
  assert.match(source, /@keyup.enter="releaseEditorEnter"/);
  const props = vue.reactive({
    desktop: true, capabilities: { queue: true, queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] },
  });
  const app = openEditor(t, props);
  app.editing.value.prompt = '本地改稿';
  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '电脑改稿' }] };

  const button = {};
  const ownerDocument = { activeElement: button, body: {} };
  const field = vue.markRaw({
    ownerDocument, selectionStart: 1, selectionEnd: 3, selectionDirection: 'backward',
    focus() { ownerDocument.activeElement = field; },
    setSelectionRange() {},
  });
  app.editor.value = field;
  const first = keyboardEvent();
  app.trackEditorEnter(first);
  assert.equal(first.defaultPrevented, false);
  const repeatedButton = keyboardEvent(true);
  app.trackEditorEnter(repeatedButton);
  assert.equal(repeatedButton.defaultPrevented, true);

  const confirmed = app.keepEditing({ currentTarget: button, detail: 0 });
  ownerDocument.activeElement = ownerDocument.body;
  await confirmed;
  assert.equal(ownerDocument.activeElement, field);
  const repeatedEditor = keyboardEvent(true);
  app.preserveCopySelection(repeatedEditor);
  assert.equal(repeatedEditor.defaultPrevented, true);

  app.releaseEditorEnter(keyboardEvent());
  const releasedEditor = keyboardEvent(true);
  app.preserveCopySelection(releasedEditor);
  assert.equal(releasedEditor.defaultPrevented, false, '松开原 Enter 后正文仍允许主动换行');
});

test('键盘重读成功移焦到正文时只拦截原 Enter 的重复键', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] };
  const retry = Promise.withResolvers();
  const calls = [];
  const { app, props, reloadQueue } = await setupQueueWithRequests(t, async (_, options) => {
    calls.push(options.method ?? 'GET');
    return calls.length === 1 ? Response.json(initial) : retry.promise;
  }, { desktop: true });
  app.edit(app.rows.value[0]);
  app.editing.value.prompt = '本地改稿';
  await setImmediate();
  props.actions.acceptError('读取失败');

  const ownerDocument = { activeElement: undefined, body: {} };
  const button = { ownerDocument };
  ownerDocument.activeElement = button;
  const field = vue.markRaw({
    ownerDocument, disabled: false,
    focus() { ownerDocument.activeElement = field; },
    selectionStart: 2, selectionEnd: 2, selectionDirection: 'none',
    setSelectionRange(start, end) { assert.deepEqual([start, end], [2, 2]); },
    form: { focus() {} },
  });
  app.editor.value = field;
  app.trackEditorEnter(keyboardEvent());
  const reading = reloadQueue({ currentTarget: button, detail: 0 });
  retry.resolve(Response.json(initial));
  await reading;
  assert.equal(calls.length, 2);
  const repeatedEditor = keyboardEvent(true);
  app.preserveCopySelection(repeatedEditor);
  assert.equal(repeatedEditor.defaultPrevented, true);

  app.releaseEditorEnter(keyboardEvent());
  const releasedEditor = keyboardEvent(true);
  app.preserveCopySelection(releasedEditor);
  assert.equal(releasedEditor.defaultPrevented, false, '重读后的正文仍允许松开再按');
});

for (const { reason, detail = 0, focused = true, update } of [
  { reason: '触屏点击', detail: 1 },
  { reason: '原按钮未持焦', focused: false },
  { reason: '主动移焦', update: ({ ownerDocument }) => { ownerDocument.activeElement = {}; } },
  { reason: '再次换版', update: ({ props }) => { props.queue.revision = 'r3'; } },
  { reason: '撤销编辑权限', update: ({ props }) => { props.capabilities.queueEdit = false; } },
  { reason: '正文只读', update: ({ field }) => { field.readOnly = true; } },
  { reason: '正文禁用', update: ({ field }) => { field.disabled = true; } },
  { reason: '正文框被替换', update: ({ app, field }) => { app.editor.value = { ...field }; } },
  { reason: '关闭编辑器', update: ({ app }) => app.closeEditor() },
]) {
  test(`确认新版时${reason}不抢焦点或改动选区`, async t => {
    const props = vue.reactive({
      capabilities: { queueEdit: true },
      queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] },
    });
    const app = openEditor(t, props);
    const button = {};
    const ownerDocument = { activeElement: focused ? button : {}, body: {} };
    const field = vue.markRaw({ ownerDocument, focus: t.mock.fn(), setSelectionRange: t.mock.fn() });
    app.editor.value = field;
    props.queue.revision = 'r2';
    const pending = app.keepEditing({ currentTarget: button, detail });
    assert.equal(app.editing.value.revision, 'r2');
    ownerDocument.activeElement = ownerDocument.body;
    update?.({ app, props, field, ownerDocument });
    await pending;
    assert.equal(field.focus.mock.callCount(), 0);
    assert.equal(field.setSelectionRange.mock.callCount(), 0);
  });
}

test('非桌面摘要去除首尾空白后只截首行，桌面、预览和编辑保留原文', t => {
  const prompts = [' \r\n 首行 \r\n' + '长后文'.repeat(2048), '甲\r乙\n丙', ' 单行 \r\n', ' \r\n\t'];
  const props = vue.reactive({
    desktop: false, capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: prompts.map((prompt, index) => ({ id: String(index), prompt })) },
  });
  const app = openEditor(t, props);
  assert.deepEqual(app.rows.value.map(row => row.summary), ['首行 …', '甲…', '单行', '附件消息']);
  assert.equal(app.rows.value[0].preview.text, prompts[0]);
  assert.equal(app.editing.value.prompt, prompts[0]);
  props.desktop = true;
  assert.deepEqual(app.rows.value.map(row => row.summary), prompts);
});

test('列表摘要只显示问题和答案，换版保稿时仍按完整回复和多行补充正文保存', async t => {
  const reply = '<send_user_message_question_reply>[{"question":"选择入口","answer":"手机"}]</send_user_message_question_reply>';
  const prompt = reply + '\n  保留缩进\n' + '多行补充内容\n'.repeat(512);
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt }] },
    actions: { edit },
  });
  const app = openEditor(t, props, () => {});
  assert.equal(app.editingMessage.value.summary, '选择入口…');
  assert.equal(app.editing.value.prompt, prompt);
  app.editing.value.prompt += '结尾';
  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '[引用](codex://threads/next)\n\n新版' }] };
  assert.equal(app.latestContent.value.text, '新版');
  app.keepEditing();
  await app.save();
  assert.deepEqual(editRequests(edit)[0], ['a', '[引用](codex://threads/next)\n\n' + prompt + '结尾', 'r2']);
});

test('连续换版并重排行时复制沿用已确认引用，保存只给原消息带上最新附件前缀', async t => {
  const original = '# Files mentioned by the user:\n## image.png: /old/image.png\n\n## My request:\n';
  const latest = '# Files mentioned by the user:\r\n## image.png: C:/new/image.png\r\n\r\n## My request:\r\n';
  const first = '[说明](</old/notes.md>)\n\n';
  const second = '[说明](</other/notes.md>)\n\n';
  const third = '[说明](<C:/new/notes.md>)\n\n';
  const body = '第一行\n第二行';
  const other = { id: 'b', prompt: '另一条消息', attachmentCount: 1, images: ['/other/image.png'] };
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    threadId: 'first', capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', attachmentCount: 1, images: ['/old/image.png'], prompt: original + first + '原稿' }, other] },
    actions: { edit },
  });
  const clipboard = Promise.withResolvers();
  const copyText = t.mock.fn();
  copyText.mock.mockImplementationOnce(() => clipboard.promise);
  const select = t.mock.fn();
  const app = openEditor(t, props, () => {}, copyText);
  app.editor.value = { select };
  assert.equal(app.editing.value.prompt, '原稿');
  app.editing.value.prompt = body;
  props.queue = { revision: 'r2', messages: [other, { id: 'a', prompt: second + '第二版' }] };
  const copying = app.copyEdits();
  assert.equal(app.latestContent.value.text, '第二版');
  assert.deepEqual(app.editingImageUrls.value, [], '重排后不应展示首行的同名图片');
  app.keepEditing();
  assert.equal(app.editing.value.prefix, '', '采用无附件版本后移除旧包装');
  assert.equal(app.editing.value.revision, 'r2');

  props.queue = { revision: 'r3', messages: [other, { id: 'a', attachmentCount: 1, images: ['C:/new/image.png'], prompt: latest + third + '第三版' }] };
  assert.equal(app.latestContent.value.text, '第三版');
  const image = new URL(app.editingImageUrls.value[0], 'https://example.invalid');
  assert.equal(image.pathname, '/api/threads/first/attachment');
  assert.deepEqual(Object.fromEntries(image.searchParams), { queueMessageId: 'a', path: 'C:/new/image.png' });
  assert.equal(app.editing.value.prefix, '', '新图可预览，附件包装仍需确认后才采用');
  await app.save();
  assert.equal(edit.mock.callCount(), 0, '第二次换版需要重新确认');
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments), [[first + body], [second + body]]);
  assert.equal(app.copyStatus.value, '已复制修改');
  clipboard.reject(new Error('第一版复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '已复制修改', '旧版失败不能覆盖当前复制结果');
  assert.equal(select.mock.callCount(), 0);
  app.keepEditing();
  await vue.nextTick();
  assert.equal(app.copyStatus.value, '');
  assert.equal(edit.mock.callCount(), 0);
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', latest + third + body, 'r3']]);
  assert.equal(app.editingOpen.value, false);
});

function previewPaths(app, messageId) {
  return app.editingImageUrls.value.map(url => {
    const image = new URL(url, 'https://example.invalid');
    assert.equal(image.pathname, '/api/threads/first/attachment');
    assert.equal(image.hash, '');
    assert.equal(image.searchParams.get('queueMessageId'), messageId);
    return image.searchParams.get('path');
  });
}

for (const prefix of ['', '# Files mentioned by the user:\n## 图.png: /甲/图.png\n\n## My request:\n']) {
  test('图文删空正文后重开仍有原图，补写正文' + (prefix ? '只带一份原附件包装' : '不添加包装'), async t => {
    const images = ['/甲/图.png', '/乙/图.png'];
    const message = { id: 'photos', prompt: prefix + '原说明', images, attachmentCount: 2 };
    const writes = [];
    const { app, props, events } = await openEditorWithQueue(t, async (_, options) => {
      if (options.method !== 'POST') return Response.json({ revision: 'r1', messages: [message] });
      const edit = JSON.parse(options.body);
      writes.push(edit);
      return Response.json({ revision: 'r' + (writes.length + 1), messages: [{ ...message, prompt: edit.prompt }] });
    }, { desktop: true });
    assert.equal(app.editing.value.prompt, '原说明');
    app.editing.value.prompt = '';
    await app.save();
    await vue.nextTick();
    assert.equal(app.editing.value, undefined);
    assert.equal(app.rows.value[0].summary, '2 张图像');
    assert.equal(app.rows.value[0].attachmentCount, 2);
    app.edit(app.rows.value[0]);
    assert.equal(app.draftText.value, '');
    assert.equal(app.editing.value.prefix, prefix);
    assert.deepEqual(previewPaths(app, 'photos'), images);
    app.editing.value.prompt = '补写说明';
    await app.save();
    await vue.nextTick();
    assert.deepEqual(writes, [
      { action: 'edit', messageId: 'photos', prompt: prefix, revision: 'r1' },
      { action: 'edit', messageId: 'photos', prompt: prefix + '补写说明', revision: 'r2' },
    ]);
    assert.deepEqual(events, ['edited', 'edited']);
    assert.equal(props.queue.revision, 'r3');
    assert.equal(app.rows.value[0].summary, '补写说明');
  });
}

test('纯文字删空被拒绝后保留编辑器与原队列，补写后手动保存仍用原修订号', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'text', prompt: '原说明' }] };
  const writes = [];
  const { app, props } = await openEditorWithQueue(t, async (_, options) => {
    if (options.method !== 'POST') return Response.json(initial);
    writes.push(JSON.parse(options.body));
    if (writes.length === 1) return Response.json({ message: '请输入待执行内容。' }, { status: 400 });
    return Response.json({ revision: 'r2', messages: [{ id: 'text', prompt: '补写说明' }] });
  });
  app.editing.value.prompt = '';
  await app.save();
  assert.equal(props.error, '请输入待执行内容。');
  assert.equal(props.busy, false);
  assert.equal(app.editingOpen.value, true);
  assert.equal(app.editing.value.prompt, '');
  assert.deepEqual(props.queue, initial);
  app.editing.value.prompt = '补写说明';
  await app.save();
  assert.deepEqual(writes, [
    { action: 'edit', messageId: 'text', prompt: '', revision: 'r1' },
    { action: 'edit', messageId: 'text', prompt: '补写说明', revision: 'r1' },
  ]);
  assert.equal(props.error, '');
  assert.equal(app.editingOpen.value, false);
  assert.equal(app.rows.value[0].summary, '补写说明');
});

test('队列只生成可见缩略图地址，打开编辑时仅补齐当前消息且保留图片总数', t => {
  for (const desktop of [false, true]) {
    const messages = ['a', 'b'].map(id => ({
      id, prompt: '', attachmentCount: 4, images: [1, 2, 3].map(index => '/' + id + '/' + index + '.png'),
    }));
    const props = vue.reactive({
      desktop, threadId: 'first', capabilities: { queueEdit: true }, queue: { revision: 'r1', messages },
    });
    const resolveMedia = t.mock.fn(mediaUrl);
    const app = setupQueue(t, props, { resolveMedia });
    const limit = desktop ? 2 : 1;
    const [first, second] = app.rows.value;
    assert.equal(first.summary, '3 张图像');
    assert.equal(first.attachmentCount, 4);
    assert.equal(first.thumbnailUrls.length, limit);
    assert.equal(resolveMedia.mock.callCount(), 2 * limit);

    app.edit(second);
    assert.equal(app.editingImageUrls.value.length, 3);
    assert.deepEqual(app.editingImageUrls.value.slice(0, limit), second.thumbnailUrls);
    assert.equal(resolveMedia.mock.callCount(), limit + 3);
    app.editing.value.prompt = '补充说明';
    assert.equal(app.editingImageUrls.value.length, 3);
    assert.equal(resolveMedia.mock.callCount(), limit + 3, '输入正文时不重复生成图片地址');
  }
});

test('消息和同名图片同时换序，编辑预览保留全部路径和顺序，原消息移除后不借用其他行', async t => {
  const paths = ['C:\\一 组\\图.png', 'C:\\二+组#2\\图.png', 'C:\\三&组%20=3\\图.png'];
  const target = { id: 'target', prompt: '图片说明', attachmentCount: 3, images: paths };
  const other = { ...target, id: 'other', images: [paths[0], paths[1], 'C:\\四组\\图.png'] };
  const edit = t.mock.fn();
  const props = vue.reactive({
    threadId: 'first', capabilities: { queueEdit: true }, actions: { edit },
    queue: { revision: 'r1', messages: [other, target] },
  });
  const app = setupQueue(t, props);
  app.edit(app.rows.value[1]);
  app.editing.value.prompt = '本地图片说明';
  assert.deepEqual(previewPaths(app, 'target'), paths);
  const reordered = [paths[2], paths[0], paths[1]];
  props.queue = { revision: 'r2', messages: [{ ...target, images: reordered }, other] };
  assert.deepEqual(previewPaths(app, 'target'), reordered);
  app.keepEditing();
  assert.deepEqual(previewPaths(app, 'target'), reordered);
  assert.equal(app.editing.value.revision, 'r2');

  props.queue = { revision: 'r3', messages: [other] };
  assert.equal(app.editingMessage.value, undefined);
  assert.deepEqual(app.editingImageUrls.value, []);
  assert.equal(app.editing.value.prompt, '本地图片说明');
  await app.save();
  assert.equal(edit.mock.callCount(), 0);
});

test('队列原稿复制成功时提示已复制，不选中正文', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '已复制修改');
  assert.equal(select.mock.callCount(), 0);
});

test('队列原稿复制失败时选中正文，提示手动复制', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  clipboard.reject(new Error('复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  assert.equal(select.mock.callCount(), 1);
});

test('纯正文复制失败后按住 Enter 不覆盖全选稿，松开再按或调整选区后可换行', async t => {
  const props = vue.reactive({
    capabilities: { queueEdit: true }, queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] },
  });
  const app = openEditor(t, props, () => {}, async () => { throw new Error('复制被拒'); });
  app.editing.value.prompt = '本地修改\n第二行';
  props.queue.revision = 'r2';
  const field = {
    get value() { return app.editing.value.prompt; },
    select() { this.selectionStart = 0; this.selectionEnd = this.value.length; },
  };
  app.editor.value = field;
  assert.match(source, /<textarea ref="editor"[^>]*@keydown\.enter="preserveCopySelection"/);
  function enter(options = {}) {
    const event = { key: 'Enter', currentTarget: field, repeat: true, ...options, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; } };
    app.preserveCopySelection(event);
    return event.defaultPrevented;
  }

  field.select();
  assert.equal(enter(), false, '普通编辑时允许连续换行');
  field.selectionEnd = 0;
  await app.copyEdits();
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  assert.equal(enter(), true);
  assert.equal(enter({ shiftKey: true }), true);
  assert.equal(field.value, '本地修改\n第二行');
  assert.deepEqual([field.selectionStart, field.selectionEnd], [0, field.value.length]);
  assert.equal(enter({ isComposing: true }), false);
  assert.equal(enter({ keyCode: 229 }), false);
  assert.equal(enter({ repeat: false }), false);
  field.selectionEnd = 1;
  assert.equal(enter(), false);
  field.selectionStart = field.selectionEnd;
  assert.equal(enter(), false);
  app.editing.value.prompt += '继续输入';
  field.select();
  assert.equal(enter(), false, '修改后重新全选不沿用手动复制保护');
});

test('带引用的修改复制失败时选中完整文字，删空正文仍能手动复制引用，保存才带附件包装', async t => {
  const prefix = '# Files mentioned by the user:\n## 图.png: /图.png\n\n## My request:\n';
  const references = '[原对话](codex://threads/source)\n[文件](</目录/带 空格.md>)\n\n';
  const message = { id: 'a', prompt: prefix + references + '原文', attachmentCount: 1, images: ['/图.png'] };
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    threadId: 'first', capabilities: { queueEdit: true }, actions: { edit },
    queue: { revision: 'r1', messages: [message] },
  });
  const copyText = t.mock.fn(async () => { throw new Error('剪贴板不可用'); });
  const app = openEditor(t, props, () => {}, copyText);
  const select = t.mock.fn();
  const selected = [];
  const focus = t.mock.fn();
  app.editor.value = { select };
  app.manualCopy.value = { focus, select: () => selected.push(app.draftText.value) };
  props.capabilities.queueEdit = false;
  for (const body of ['第一行\n第二行', '']) {
    app.editing.value.prompt = body;
    assert.equal(app.copyStatus.value, '');
    await app.copyEdits();
    assert.equal(app.copyStatus.value, '请手动复制选中的文字');
    assert.equal(app.editing.value.prompt, body);
  }
  assert.deepEqual(selected, [references + '第一行\n第二行', references]);
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments[0]), selected);
  assert.equal(select.mock.callCount(), 0);
  assert.equal(focus.mock.callCount(), 2);
  assert.equal(edit.mock.callCount(), 0);
  props.capabilities.queueEdit = true;
  assert.equal(app.copyStatus.value, '');
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', prefix + references, 'r1']]);
});

test('完整稿已选中后连续换版，确认才替换引用，重试复制成功后保存只带最新附件包装', async t => {
  const original = '# Files mentioned by the user:\n## a.png: /old/a.png\n\n## My request:\n';
  const latest = '# Files mentioned by the user:\r\n## a.png: C:/new/a.png\r\n\r\n## My request:\r\n';
  const first = '[原引用](codex://threads/first)\n\n';
  const third = '[新引用](<C:/new/a.md>)\n\n';
  const body = '本地修改\n  保留缩进';
  const message = { id: 'a', prompt: original + first + '原稿', attachmentCount: 1 };
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queueEdit: true }, actions: { edit },
    queue: { revision: 'r1', messages: [message] },
  });
  const copyText = t.mock.fn(async () => { throw new Error('复制失败'); });
  const app = setupQueue(t, props, { copyText });
  app.edit(app.rows.value[0]);
  app.editing.value.prompt = body;
  const focus = t.mock.fn();
  const selected = [];
  app.manualCopy.value = { focus, select: () => selected.push(app.draftText.value) };
  props.capabilities.queueEdit = false;
  await app.copyEdits();
  assert.equal(app.copyResult.value, 'selectDraft');
  assert.deepEqual(selected, [first + body]);

  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '[中间稿](codex://threads/second)\n\n第二版' }] };
  await vue.nextTick();
  props.queue = { revision: 'r3', messages: [{ id: 'b', prompt: '另一条' }, { id: 'a', prompt: latest + third + '第三版', attachmentCount: 1 }] };
  props.capabilities.queueEdit = true;
  await vue.nextTick();
  assert.equal(app.latestContent.value.text, '第三版');
  assert.equal(app.copyResult.value, 'selectDraft');
  assert.equal(app.draftText.value, first + body);
  assert.equal(app.editing.value.prefix, original);
  assert.equal(focus.mock.callCount(), 1);
  await app.save();
  assert.equal(edit.mock.callCount(), 0);
  app.keepEditing();
  assert.equal(app.copyResult.value, undefined);
  assert.equal(app.draftText.value, third + body);
  assert.equal(app.editing.value.prompt, body);

  props.capabilities.queueEdit = false;
  await app.copyEdits();
  assert.deepEqual(selected, [first + body, third + body]);
  copyText.mock.mockImplementationOnce(async () => {});
  const retry = app.copyEdits();
  assert.equal(app.copyResult.value, undefined);
  await retry;
  assert.equal(app.copyStatus.value, '已复制修改');
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments[0]), [first + body, third + body, third + body]);
  assert.equal(focus.mock.callCount(), 2);
  assert.equal(selected.length, 2);
  assert.equal(message.prompt, original + first + '原稿');
  props.capabilities.queueEdit = true;
  assert.equal(app.copyStatus.value, '');
  await app.save();
  assert.deepEqual(editRequests(edit), [['a', latest + third + body, 'r3']]);
});

test('空正文没有引用时不写剪贴板，禁用正文框时允许手动复制，改稿后取消迟到的选区', async t => {
  const props = vue.reactive({
    capabilities: { queueEdit: true }, queue: { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] },
  });
  const copyText = t.mock.fn(async () => { throw new Error('复制失败'); });
  const app = openEditor(t, props, () => {}, copyText);
  props.queue = { revision: 'r2', messages: [] };
  app.editing.value.prompt = '';
  await app.copyEdits();
  assert.equal(copyText.mock.callCount(), 0);
  assert.equal(app.copyStatus.value, '');

  const select = t.mock.fn();
  const focus = t.mock.fn();
  app.manualCopy.value = { focus, select };
  app.editing.value.prompt = '需要保留的修改';
  props.disabled = true;
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['需要保留的修改']);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(select.mock.callCount(), 1);

  const retry = app.copyEdits();
  await Promise.resolve();
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  props.disabled = false;
  app.editing.value.prompt = '更新的稿件';
  await retry;
  assert.equal(app.copyStatus.value, '');
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(select.mock.callCount(), 1);
});

test('同一稿连续复制，第二次成功后忽略迟到的首次失败', async t => {
  const { app, clipboard, copying, copyText, select } = await startCopy(t);
  copyText.mock.mockImplementationOnce(async () => {});
  await app.copyEdits();
  assert.equal(copyText.mock.callCount(), 2);
  assert.equal(app.copyStatus.value, '已复制修改');
  clipboard.reject(new Error('首次复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '已复制修改');
  assert.equal(select.mock.callCount(), 0);
});

test('同一稿连续复制，第二次失败后首次成功不清除手动复制提示或重新选择正文', async t => {
  const { app, clipboard, copying, copyText, select } = await startCopy(t);
  copyText.mock.mockImplementationOnce(async () => { throw new Error('第二次复制失败'); });
  await app.copyEdits();
  assert.deepEqual(copyText.mock.calls.map(call => call.arguments), [['原稿'], ['原稿']]);
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  assert.equal(select.mock.callCount(), 1);

  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '请手动复制选中的文字');
  assert.equal(select.mock.callCount(), 1);
  assert.equal(app.editing.value.prompt, '原稿');
});

test('手机编辑器关闭至离场结束前仍保留原稿，迟到的复制失败不能选中正文', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  app.closeEditor();
  assert.equal(app.editingOpen.value, false);
  assert.equal(app.editing.value.prompt, '原稿');
  clipboard.reject(new Error('关闭后复制失败'));
  await copying;
  assert.equal(app.copyStatus.value, '');
  assert.equal(select.mock.callCount(), 0);
});

test('桌面取消后编辑另一条同文消息，旧复制失败不选中新稿或触发额外回焦', async t => {
  const props = vue.reactive({
    desktop: true, capabilities: { queueEdit: true },
    queue: { revision: 'r1', messages: [{ id: 'a', prompt: '相同正文' }, { id: 'b', prompt: '相同正文' }] },
  });
  const clipboard = Promise.withResolvers();
  const emit = t.mock.fn();
  const copyText = t.mock.fn(() => clipboard.promise);
  const app = openEditor(t, props, emit, copyText);
  const firstFocus = t.mock.fn();
  app.editor.value = { focus: firstFocus };
  await setImmediate();
  assert.deepEqual(firstFocus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
  props.queue = { revision: 'r2', messages: [props.queue.messages[1]] };
  const copying = app.copyEdits();
  assert.equal(copyText.mock.callCount(), 1);
  app.closeEditor();
  await setImmediate();
  assert.equal(app.editing.value, undefined);
  assert.deepEqual(emit.mock.calls.map(call => call.arguments), [['edited']]);

  app.edit(app.rows.value[0]);
  const focus = t.mock.fn();
  const select = t.mock.fn();
  app.editor.value = { focus, select };
  await setImmediate();
  clipboard.reject(new Error('前一条消息复制失败'));
  await copying;
  assert.equal(app.editing.value.id, 'b');
  assert.equal(app.copyStatus.value, '');
  assert.equal(select.mock.callCount(), 0);
  assert.equal(emit.mock.callCount(), 1);
  assert.deepEqual(focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
});

test('复制期间改稿，旧稿复制成功或失败都不提示、不选中新稿', async t => {
  for (const failed of [false, true]) {
    const { app, clipboard, copying, select } = await startCopy(t);
    app.editing.value.prompt = '新稿';
    await vue.nextTick();
    if (failed) clipboard.reject(new Error('旧稿复制失败'));
    else clipboard.resolve();
    await copying;
    assert.equal(app.editing.value.prompt, '新稿');
    assert.equal(app.copyStatus.value, '');
    assert.equal(select.mock.callCount(), 0);
  }
});

test('复制期间改稿后撤回到原文，旧回执仍失效', async t => {
  const { app, clipboard, copying, select } = await startCopy(t);
  app.editing.value.prompt = '新稿';
  app.editing.value.prompt = '原稿';
  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '');
  assert.equal(select.mock.callCount(), 0);
});
