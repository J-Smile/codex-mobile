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

function setupQueue(t, props, emit, copyText) {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return vue;
    if (name === '../../api') return { threadUrl };
    if (name === '../../relayMedia') return { mediaUrl };
    if (name === './useComposerMenu') return { useComposerMenu: () => ({ showMenu() {}, closeMenu() {} }) };
    if (name === './composerContext') return composerContext;
    if (name === '../conversation/itemPresentation') return itemPresentation;
    if (name === '../conversation/clipboard') return { copyText };
    return {};
  }, module, module.exports);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  return scope.run(() => module.exports.default.setup(props, { expose() {}, emit }));
}

function openEditor(t, props, emit, copyText) {
  const app = setupQueue(t, props, emit, copyText);
  app.edit(app.rows.value[0]);
  return app;
}

async function openEditorWithQueue(t, fetch, { desktop = false } = {}) {
  t.mock.method(globalThis, 'fetch', fetch);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const queue = scope.run(() => useMessageQueue({ threadId: () => 'first', authenticated: () => true }));
  await setImmediate();
  const props = vue.reactive({
    desktop, capabilities: { queue: true, queueEdit: true }, actions: queue,
    queue: queue.queue, loading: queue.loading, busy: queue.busy, error: queue.error,
  });
  const events = [];
  const copyText = t.mock.fn();
  let reading;
  const app = openEditor(t, props, event => {
    events.push(event);
    if (event === 'reload') reading = queue.reload();
  }, copyText);
  function reloadQueue() {
    const before = events.length;
    app.reload();
    assert.equal(events[before], 'reload');
    return reading;
  }
  return { app, props, copyText, events, reloadQueue };
}

test('菜单打开后队列换序，移动和编辑按原消息与当前版本执行，目标移除后不移动替补行', async t => {
  const snapshot = (revision, ids) => ({ revision, messages: ids.map(id => ({ id, prompt: id + '-' + revision })) });
  const reorder = t.mock.fn();
  const edit = t.mock.fn(async () => true);
  const props = vue.reactive({
    capabilities: { queueEdit: true, queueReorder: true },
    queue: snapshot('r1', ['a', 'b', 'c']),
    actions: { edit, reorder },
  });
  const app = setupQueue(t, props, () => {});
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
  assert.deepEqual(edit.mock.calls[0].arguments, ['b', '本地修改', 'r5']);
});

test('打开队列编辑后，移动端状态留在面板且桌面沿列表入口', () => {
  assert.match(source, /<p v-if="loading && \(desktop \|\| !editingOpen\)" class="muted small" role="status">/);
  assert.match(source, /<p v-if="error && \(desktop \|\| !editingOpen\)" class="queue-error small" role="alert">/);
  assert.match(source, /<p v-if="error && !desktop" role="alert" class="queue-error">[\s\S]*<button v-if="!desktop" type="button" class="text-button"[^>]*@click="reload">重新读取<\/button>/);
  assert.match(source, /<p v-else-if="!desktop && loading" class="muted small" role="status">/);
});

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

test('编辑冲突后重读失败保稿，再次读取新版须确认后才能保存', async t => {
  const initial = { revision: 'r1', messages: [{ id: 'a', prompt: '原稿' }] };
  const latest = { revision: 'r2', messages: [{ id: 'a', prompt: '[新引用](codex://threads/other)\n\n电脑改稿' }] };
  const recovery = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const { app, props, reloadQueue } = await openEditorWithQueue(t, async (_, options) => {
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
  assert.match(source, /v-if="showRecovery" class="queue-edit-recovery">[\s\S]*?@click="copyEdits"/);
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
  assert.deepEqual(edit.mock.calls.map(call => call.arguments), [['a', reference + '本地改稿', 'r1']]);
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
  assert.deepEqual(edit.mock.calls.map(call => call.arguments), [['a', '本地修改', 'r1']]);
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
    if (status === 403) {
      assert.equal(props.error, '编辑权限已撤销');
      assert.deepEqual(props.queue, initial);
      assert.equal(app.editing.value.prompt, '本地改稿');
      assert.equal(app.editing.value.revision, 'r1');
      await app.save();
    }
    props.capabilities.queueEdit = true;
    await vue.nextTick();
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

test('撤销编辑权限期间换版不能采用新引用，恢复后须先核对再保存', async t => {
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
  props.capabilities.queueEdit = false;
  props.queue = { revision: 'r2', messages: [{ id: 'a', prompt: '[新引用](codex://threads/new)\n\n电脑改稿' }] };
  app.keepEditing();
  assert.equal(app.editing.value.revision, 'r1');
  const copying = app.copyEdits();
  assert.deepEqual(copyText.mock.calls[0].arguments, ['[原引用](codex://threads/old)\n\n本地正文']);
  props.capabilities.queueEdit = true;
  await vue.nextTick();
  assert.equal(app.editingChanged.value, true);
  await app.save();
  assert.equal(edit.mock.callCount(), 0);
  assert.equal(app.editingOpen.value, true);
  app.keepEditing();
  await vue.nextTick();
  clipboard.resolve();
  await copying;
  assert.equal(app.copyStatus.value, '', '采用新版引用后不能把原引用的复制结果显示给新稿');
  assert.equal(edit.mock.callCount(), 0);
  await app.save();
  assert.deepEqual(edit.mock.calls.map(call => call.arguments), [['a', '[新引用](codex://threads/new)\n\n本地正文', 'r2']]);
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
  assert.deepEqual(edit.mock.calls[0].arguments, ['a', '[引用](codex://threads/next)\n\n' + prompt + '结尾', 'r2']);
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
  assert.deepEqual(app.editingMessage.value.imageUrls, [], '重排后不应展示首行的同名图片');
  app.keepEditing();
  assert.equal(app.editing.value.prefix, '', '采用无附件版本后移除旧包装');
  assert.equal(app.editing.value.revision, 'r2');

  props.queue = { revision: 'r3', messages: [other, { id: 'a', attachmentCount: 1, images: ['C:/new/image.png'], prompt: latest + third + '第三版' }] };
  assert.equal(app.latestContent.value.text, '第三版');
  const image = new URL(app.editingMessage.value.imageUrls[0], 'https://example.invalid');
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
  assert.deepEqual(edit.mock.calls.map(call => call.arguments), [['a', latest + third + body, 'r3']]);
  assert.equal(app.editingOpen.value, false);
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

test('同一稿连续复制，只采用最后一次的结果', async t => {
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
