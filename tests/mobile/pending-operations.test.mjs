import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';
import { computed, reactive, ref } from 'vue';
import { ApiError } from '../../apps/mobile/src/api.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';
import { submissionFixture, emptyOperations } from '../fixtures/submission.mjs';

const id = n => 'operation-' + String(n).padStart(16, '0');
const saved = (target = 'chat', number = 1) => [target, { requestId: id(number) }];
const stored = f => JSON.parse(f.data.get('codex-mobile-pending-v2'));
const send = (core, target = 'chat', input = { prompt: '原消息', images: [], model: 'chosen' }) =>
  core.sendMessage(target, { ...input, mode: 'now' });

const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);

test('初次核对及重试在途显示等待，只有核对失败才提示手动重试', async t => {
  let reply = Promise.withResolvers();
  const f = submissionFixture(t, () => reply.promise);
  const first = f.loadOperations();
  assert.match(f.readiness('chat', true, 0), /正在核对发送状态/);
  reply.reject(new Error('测试离线'));
  await first;
  assert.match(f.readiness('chat', true, 0), /重新核对/);
  reply = Promise.withResolvers();
  const retry = f.loadOperations();
  assert.equal(f.operationsError.value, '');
  assert.match(f.readiness('chat', true, 0), /正在核对发送状态/);
  reply.resolve({ operations: [], results: [] });
  await retry;
  assert.equal(f.readiness('chat', true, 0), '');
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET']);
});

test('刷新保存的操作身份只含目标和 ID，恢复后仍等待核对', async t => {
  const f = submissionFixture(t, () => ({ operations: [] }), [saved()]);
  await f.loadOperations();
  assert.deepEqual(stored(f), [saved()]);
  assert.deepEqual(f.unresolvedOperations.value, [{ id: id(1), target: 'chat', kind: 'message', phase: 'unknown', localOnly: true }]);
  assert.equal(f.operationsReady.value, false);
  assert.match(f.operationsError.value, /版本不支持/);
});

test('同一页面升级后端后用原ID恢复accepted未投递及已结案终态且不自动发送', async t => {
  const entries = ['accepted', 'not-dispatched', 'unknown'].map((phase, index) => ({
    id: id(index + 1), target: 'chat-' + index, kind: 'message', phase, closed: index === 2,
  }));
  const initial = entries.map(entry => [entry.target, { requestId: entry.id }]);
  let upgraded = false;
  const f = submissionFixture(t, call => {
    assert.equal(call.method, 'GET');
    const ids = new URL(call.url, 'http://localhost').searchParams.get('ids').split(',');
    assert.deepEqual(ids, entries.map(entry => entry.id));
    return upgraded ? { operations: [], results: entries } : { operations: [] };
  }, initial);
  await f.loadOperations();
  assert.equal(f.operationsReady.value, false);
  assert.match(f.operationsError.value, /版本不支持/);
  assert.deepEqual(stored(f), initial);
  assert.equal(f.unresolvedOperations.value.length, 3);
  assert.ok(f.unresolvedOperations.value.every(operation => operation.localOnly));

  upgraded = true;
  await f.loadOperations();
  assert.deepEqual([...f.notDispatched], ['chat-1']);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.deepEqual(stored(f), []);
  assert.deepEqual(f.unresolvedOperations.value, []);
  assert.equal(f.operationsReady.value, true);
  assert.equal(f.operationsError.value, '');
  for (const entry of entries) assert.equal(f.readiness(entry.target, true, 0), '');
});

test('服务端未决与本地身份合并，查询失败禁止投递并保留未决项', async t => {
  let fail = false;
  const operation = { id: id(1), target: 'chat', kind: 'message', phase: 'dispatching' };
  const f = submissionFixture(t, () => {
    if (fail) throw new Error('offline');
    return { operations: [operation], results: [operation] };
  }, [saved()]);
  await f.loadOperations();
  assert.equal(f.unresolvedOperations.value.length, 1);
  assert.equal(f.unresolvedOperations.value[0].localOnly, undefined);
  fail = true;
  await f.loadOperations();
  assert.equal(f.operationsReady.value, false);
  assert.deepEqual(f.unresolvedOperations.value, [operation]);
  assert.match(f.operationsError.value, /阅读和草稿/);
});

test('人工结案只标记 unknown，不重发；进行中或失败结案保留身份', async t => {
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { globalThis.window = previous; });
  const unknown = { id: id(1), target: 'chat', kind: 'message', phase: 'unknown' };
  let fail = true;
  const f = submissionFixture(t, call => {
    if (fail && call.method === 'GET') return { operations: [unknown], results: [unknown] };
    if (fail) throw new ApiError('结案失败', 503);
    return emptyOperations(call.url);
  }, [saved()]);
  await f.closeOperation({ ...unknown, phase: 'dispatching' });
  assert.deepEqual(f.calls, []);
  await f.loadOperations();
  await f.closeOperation(unknown);
  assert.deepEqual(stored(f), [saved()]);
  assert.equal(f.unresolvedOperations.value[0].actionError, '结案失败');
  assert.equal(f.operationsError.value, '');
  assert.equal(f.readiness('other', true, 0), '');
  assert.match(f.readiness('chat', true, 0), /尚未确认/);
  fail = false;
  await f.closeOperation(unknown);
  assert.deepEqual(stored(f), []);
  assert.deepEqual(f.calls.filter(call => call.method === 'POST'), Array(2).fill({ url: '/api/operations/' + id(1), method: 'POST', body: { confirm: 'close-unknown' } }));
  assert.deepEqual(f.unresolvedOperations.value, []);
});

test('原编号已核对结束，迟到的结案失败不污染同聊天的新编号', async t => {
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { globalThis.window = previous; });
  const first = { id: id(1), target: 'chat', kind: 'message', phase: 'unknown' };
  const next = { ...first, id: id(2) };
  const closing = Promise.withResolvers();
  let snapshot = { operations: [first], results: [first] };
  const f = submissionFixture(t, call => call.method === 'POST' ? closing.promise : snapshot, [saved()]);
  await f.loadOperations();
  const pending = f.closeOperation(f.unresolvedOperations.value[0]);
  snapshot = { operations: [next], results: [{ ...first, closed: true }] };
  await f.loadOperations();
  closing.reject(new ApiError('旧操作已结束', 409));
  await pending;
  assert.deepEqual(f.unresolvedOperations.value, [next]);
  assert.equal(f.operationsError.value, '');
  assert.deepEqual(stored(f), []);
  assert.match(f.readiness('chat', true, 0), /尚未确认/);
  assert.deepEqual(f.calls.map(call => call.url), [
    '/api/operations?ids=' + first.id, '/api/operations/' + first.id, '/api/operations?ids=' + first.id,
  ]);
});

test('查看已创建聊天时保存失败只提示原项目，保留原编号直至重试成功', async t => {
  const result = { id: id(1), target: 'new:project', kind: 'create', phase: 'accepted', receipt: { threadId: 'created', firstTurnAccepted: true } };
  const f = submissionFixture(t, () => ({ operations: [], results: [result] }), [saved(result.target)]);
  await f.loadOperations();
  const persist = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('QuotaExceeded'); };
  f.acknowledgeCreation(result);
  await f.loadOperations();
  assert.match(f.recoveredCreations.value[0].actionError, /无法保存查看状态/);
  assert.deepEqual(stored(f), [saved(result.target)]);
  assert.equal(f.operationsError.value, '');
  assert.equal(f.readiness('other', true, 0), '');
  assert.match(f.readiness(result.target, true, 0), /查看原聊天/);
  localStorage.setItem = persist;
  f.acknowledgeCreation(f.recoveredCreations.value[0]);
  assert.deepEqual(stored(f), []);
  assert.deepEqual(f.recoveredCreations.value, []);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), Array(2).fill(['GET', '/api/operations?ids=' + result.id]));
});

test('终态解除旧等待；创建回执保留到查看原聊天，不额外保存正文', async t => {
  const entries = ['accepted', 'not-dispatched', 'unknown', 'accepted'].map((phase, n) => ({
    id: id(n + 1), target: n === 3 ? 'new:project' : 'chat-' + n, kind: n === 3 ? 'create' : 'message',
    phase, closed: n === 2, receipt: n === 3 ? { threadId: 'created', firstTurnAccepted: false } : {},
  }));
  const f = submissionFixture(t, () => ({ operations: [entries[0]], results: entries }), entries.map(entry => [entry.target, { requestId: entry.id }]));
  await f.loadOperations();
  assert.equal(f.operationsReady.value, true);
  assert.deepEqual(f.unresolvedOperations.value, []);
  assert.deepEqual(f.recoveredCreations.value, [entries[3]]);
  assert.deepEqual(stored(f), [['new:project', { requestId: id(4) }]]);
  f.acknowledgeCreation(f.recoveredCreations.value[0]);
  assert.deepEqual(stored(f), []);
  assert.deepEqual(f.recoveredCreations.value, []);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('missing 不能当作未发送；其他聊天仍可提交，原目标不能重复', async t => {
  const f = submissionFixture(t, call => call.method === 'GET' ? emptyOperations(call.url) : { accepted: true }, [saved()]);
  await f.loadOperations();
  assert.equal(f.operationsReady.value, true);
  assert.equal(f.unresolvedOperations.value[0].localOnly, true);
  await assert.rejects(send(f), /尚未确认/);
  await send(f, 'other');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.deepEqual(stored(f), [saved()]);
});

test('missing人工结案只移除本地身份且保留其他unknown，不发送结案或消息POST', async t => {
  const previous = globalThis.window;
  let confirmed = false;
  globalThis.window = { confirm: () => confirmed };
  t.after(() => { globalThis.window = previous; });
  const other = { id: id(2), target: 'other', kind: 'message', phase: 'unknown' };
  const initial = [saved('missing'), saved('other', 2)];
  const f = submissionFixture(t, call => {
    assert.equal(call.method, 'GET');
    const ids = new URL(call.url, 'http://localhost').searchParams.get('ids').split(',');
    return { operations: [other], results: ids.map(value => value === other.id ? other : { id: value, phase: 'missing' }) };
  }, initial);
  await f.loadOperations();
  const missing = f.unresolvedOperations.value.find(operation => operation.target === 'missing');
  assert.equal(missing.phase, 'unknown');
  assert.equal(missing.localOnly, true);
  await f.closeOperation(missing);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(stored(f), initial);

  confirmed = true;
  await f.closeOperation(missing);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.equal(new URL(f.calls[1].url, 'http://localhost').searchParams.get('ids'), other.id);
  assert.deepEqual(stored(f), [saved('other', 2)]);
  assert.deepEqual(f.unresolvedOperations.value, [other]);
  assert.equal(f.operationsReady.value, true);
  assert.equal(f.operationsError.value, '');
  assert.equal(f.readiness('missing', true, 0), '');
  assert.match(f.readiness('other', true, 0), /尚未确认/);
});

test('保存超过100个ID时分批查询且不重复提示', async t => {
  const initial = Array.from({ length: 205 }, (_, n) => saved('chat-' + n, n));
  const f = submissionFixture(t, call => emptyOperations(call.url), initial);
  await f.loadOperations();
  assert.deepEqual(f.calls.map(call => new URL(call.url, 'http://local').searchParams.get('ids').split(',').length), [100, 100, 5]);
  assert.equal(f.unresolvedOperations.value.length, 205);
  assert.equal(new Set(f.unresolvedOperations.value.map(entry => entry.id)).size, 205);
});

for (const secondBatchFails of [false, true]) {
  test(`205 个编号的核对被前台接管并${secondBatchFails ? '在第二批失败' : '全部成功'}，旧首批晚到不续查，提交保留原错误`, async t => {
    const initial = Array.from({ length: 204 }, (_, n) => saved('chat-' + n, n));
    const first = Promise.withResolvers();
    const started = Promise.withResolvers();
    const batches = [];
    const f = submissionFixture(t, call => {
      if (call.method === 'POST') throw new ApiError('发送回执丢失', 503);
      batches.push(new URL(call.url, 'http://local').searchParams.get('ids')?.split(','));
      if (batches.length === 1) {
        started.resolve();
        return first.promise;
      }
      if (secondBatchFails) {
        if (batches.length === 2) return { operations: [], results: [{ id: id(1), target: 'chat-1', kind: 'message', phase: 'accepted' }] };
        if (batches.length === 3) throw new ApiError('前台第二批核对失败', 502);
      }
      return emptyOperations(call.url);
    }, initial);
    f.operationsReady.value = true;
    f.unresolvedOperations.value = initial.map(([target, entry]) => ({ id: entry.requestId, target, kind: 'message', phase: 'unknown' }));
    const sending = send(f, 'A');
    await started.promise;
    const initialIds = initial.map(([, entry]) => entry.requestId);
    const ids = [...initialIds, f.calls[0].body.requestId];
    await f.loadOperations();
    const foregroundError = f.operationsError.value;
    first.resolve({ operations: [], results: [{ id: ids[0], target: 'chat-0', kind: 'message', phase: 'accepted' }] });
    await assert.rejects(sending, error => error instanceof ApiError && error.status === 503 && error.message === '发送回执丢失');

    const expectedBatches = [ids.slice(0, 100), ids.slice(0, 100), ids.slice(100, 200)];
    if (!secondBatchFails) expectedBatches.push(ids.slice(200));
    assert.deepEqual(batches, expectedBatches);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    assert.deepEqual(f.unresolvedOperations.value.map(entry => entry.id), secondBatchFails ? initialIds : ids);
    assert.deepEqual(stored(f).map(([, entry]) => entry.requestId), ids);
    assert.equal(f.messageReceipts.size, 0);
    assert.equal(f.operationsReady.value, !secondBatchFails);
    if (secondBatchFails) assert.match(foregroundError, /操作状态暂时无法核对/);
    assert.equal(f.operationsError.value, foregroundError);
  });
}

test('前台核对确认同一编号后，旧核对晚到不清 A 改回同文的新编辑或 B 的草稿', async t => {
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = submissionFixture(t, call => {
    if (call.method === 'POST') throw new ApiError('回执丢失', 503);
    if (f.calls.length === 2) {
      started.resolve();
      return first.promise;
    }
    return { operations: [], results: [{ id: f.calls[0].body.requestId, target: 'A', kind: 'message', phase: 'accepted' }] };
  });
  f.operationsReady.value = true;
  f.unresolvedOperations.value = [{ id: id(1), target: 'other', kind: 'message', phase: 'unknown' }];
  // 用页面实际的发送和草稿清理逻辑，核对回执匹配后确实走到了清理入口。
  const methods = ['send', 'sendMessage', 'captureDraft', 'clearSubmittedDraft', 'markDraftEdited', 'retryDesktopConnection', 'loadOperations'];
  const script = ast.statements.filter(node => ts.isFunctionDeclaration(node) ? methods.includes(node.name?.text)
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => entry.name.getText(ast) === 'draft'))
    .map(node => node.getText(ast)).join('\n');
  const selectedId = ref('A');
  const drafts = reactive({});
  const cleared = [];
  const bindings = {
    computed, selectedId, drafts, draftKey: selectedId, draftEdits: new Map(), submissions: f,
    authenticated: ref(true), document: { hidden: false }, props: {}, operationsReady: f.operationsReady, unresolvedOperations: f.unresolvedOperations,
    newChat: ref(false), shouldQueue: ref(false), hasMessage: ref(true), sendDisabledReason: ref(''),
    streamStatus: ref('connected'), capabilities: ref({ send: true }), pendingMessages: ref([]),
    error: ref(''), notice: ref(''), modelSelection: ref({}), modelDrafts: {}, scrollBottom() {},
    attachments: { readyImages: () => [], clear: key => cleared.push(key) },
  };
  const app = new Function(...Object.keys(bindings), stripTypeScriptTypes(script)
    + '\nlet operationCheck; return { send, draft, retryDesktopConnection, get operationCheck() { return operationCheck; } };')(...Object.values(bindings));
  app.draft.value = '第一段';
  const sending = app.send();
  await started.promise;
  app.draft.value = '第二段';
  app.draft.value = '第一段';
  selectedId.value = 'B';
  app.draft.value = '另一条消息';
  app.retryDesktopConnection();
  await app.operationCheck;
  first.resolve(emptyOperations(f.calls[1].url));
  await sending;
  const requestId = f.calls[0].body.requestId;
  assert.deepEqual(f.calls.map(call => call.url), ['/api/threads/A/messages', '/api/operations?ids=' + requestId, '/api/operations?ids=' + requestId]);
  assert.equal(f.messageReceipts.get('A').requestId, requestId);
  assert.deepEqual(cleared, ['A']);
  assert.equal(drafts.A, '第一段');
  assert.equal(app.draft.value, '另一条消息');
  assert.deepEqual(stored(f), []);
});

test('同目标并发禁止重复，跨目标独立且冻结本次文字图片模型', async t => {
  const finish = [];
  const f = submissionFixture(t, call => call.method === 'GET' ? emptyOperations(call.url) : new Promise(resolve => finish.push(resolve)));
  f.operationsReady.value = true;
  const input = { prompt: '原文', images: ['image-a'], model: 'original' };
  const one = send(f, 'one', input);
  input.prompt = '之后编辑'; input.images.push('image-b'); input.model = 'later';
  await assert.rejects(send(f, 'one'), /发送/);
  const two = send(f, 'two');
  assert.deepEqual(f.calls[0].body.images, ['image-a']);
  assert.equal(f.calls[0].body.prompt, '原文');
  assert.equal(f.calls[0].body.model, 'original');
  assert.deepEqual(stored(f).map(entry => Object.keys(entry[1])), [['requestId'], ['requestId']]);
  finish[1]({ accepted: true }); await two;
  assert.equal(f.pendingSends.has('one'), true);
  finish[0]({ accepted: true }); await one;
  assert.equal(f.pendingSends.size, 0);
  assert.deepEqual(stored(f), []);
});

test('只接受明确未投递的失败恢复重试；HTTP错误码不推断结果', async t => {
  let outcome = 'unknown';
  const f = submissionFixture(t, call => {
    if (call.method === 'GET') return emptyOperations(call.url);
    throw new ApiError('请求被拒绝', 400, outcome);
  });
  f.operationsReady.value = true;
  await assert.rejects(send(f), /请求被拒绝/);
  assert.equal(stored(f).length, 1);
  await assert.rejects(send(f), /尚未确认/);
  outcome = 'not-dispatched';
  await assert.rejects(send(f, 'other'), /请求被拒绝/);
  assert.equal(stored(f).length, 1);
  assert.equal(f.unresolvedOperations.value.some(value => value.target === 'other'), false);
});

for (const [mode, label] of [['now', '普通发送'], ['queue', '加入队列'], ['create', '创建聊天']]) {
  const creating = mode === 'create';
  const target = creating ? 'new:project' : 'chat';
  const receipt = creating ? { threadId: 'created', firstTurnAccepted: false }
    : { status: mode === 'queue' ? 'queued' : 'accepted' };
  const submit = (f, prompt) => creating ? f.createChat('source', 'project', { prompt, images: [] })
    : f.sendMessage(target, { prompt, images: [], mode });

  test(`${label}手动重试仍在发送时，旧核对不能解锁目标或提前采纳新回执`, async t => {
    const checking = Promise.withResolvers();
    const oldQuery = Promise.withResolvers();
    const retryPost = Promise.withResolvers();
    t.after(() => retryPost.resolve({}));
    let accepted;
    const f = submissionFixture(t, call => {
      if (call.method === 'GET') {
        if (accepted) return { operations: [], results: [accepted] };
        checking.resolve();
        return oldQuery.promise;
      }
      if (call.body.prompt === '首次') throw new ApiError('明确未送达', 400, 'not-dispatched');
      accepted = { id: call.body.requestId, target, kind: creating ? 'create' : 'message', phase: 'accepted', receipt };
      return retryPost.promise;
    });
    f.operationsReady.value = true;
    const first = assert.rejects(submit(f, '首次'), { name: 'AbortError' });
    await checking.promise;
    assert.ok(f.notDispatched.has(target));
    assert.equal(f.readiness(target, true, 0), '');
    const retry = submit(f, '手动重试');
    assert.notEqual(accepted.id, f.calls[0].body.requestId);
    oldQuery.resolve({ operations: [{ id: accepted.id, target, kind: accepted.kind, phase: 'dispatching' }] });
    await first;
    assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET', 'POST']);
    assert.ok(f.pendingSends.has(target));
    assert.equal(f.notDispatched.has(target), false);

    await f.loadOperations();
    assert.deepEqual(stored(f), [[target, { requestId: accepted.id }]]);
    assert.equal(f.messageReceipts.has(target), false);
    assert.deepEqual(f.recoveredCreations.value, []);
    assert.equal(f.readiness(target, true, 0), '正在发送');
    await assert.rejects(submit(f, '重复点击'), /正在发送/);
    retryPost.resolve(creating ? receipt : { queued: mode === 'queue' });
    const result = await retry;
    assert.equal(f.pendingSends.size, 0);
    if (creating) {
      assert.deepEqual(f.recoveredCreations.value, [accepted]);
      f.acknowledgeCreation(result);
    } else assert.equal(result.queued, mode === 'queue');
    assert.deepEqual(stored(f), []);
    assert.equal(f.readiness(target, true, 0), '');
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
  });

  test(`${label}重试先成功，旧核对失败不覆盖回执或再次发起核对`, async t => {
    const checking = Promise.withResolvers();
    const oldQuery = Promise.withResolvers();
    const f = submissionFixture(t, call => {
      if (call.method === 'POST') {
        if (call.body.prompt === '首次') throw new ApiError('首次未送达', 400, 'not-dispatched');
        return creating ? receipt : { queued: mode === 'queue' };
      }
      checking.resolve();
      return oldQuery.promise;
    });
    f.operationsReady.value = true;
    const first = assert.rejects(submit(f, '首次'), { name: 'AbortError' });
    await checking.promise;
    const result = await submit(f, '手动重试');
    oldQuery.reject(new Error('旧核对失败'));
    await first;
    assert.equal(f.operationsError.value, '');
    assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET', 'POST']);
    if (creating) {
      assert.deepEqual(result.receipt, receipt);
      assert.deepEqual(f.recoveredCreations.value, [result]);
      assert.deepEqual(stored(f), [[target, { requestId: result.id }]]);
      f.acknowledgeCreation(result);
    } else {
      assert.equal(result.queued, mode === 'queue');
    }
    assert.equal(f.readiness(target, true, 0), '');
    assert.deepEqual(stored(f), []);
  });
}

test('普通发送改为排队重试成功，旧核对仍须恢复另一聊天的操作', async t => {
  const other = { id: id(1), target: 'other', kind: 'message', phase: 'unknown' };
  const checking = Promise.withResolvers();
  const oldQuery = Promise.withResolvers();
  let reads = 0;
  const f = submissionFixture(t, call => {
    if (call.method === 'POST') {
      if (call.body.mode === 'now') throw new ApiError('首次未送达', 400, 'not-dispatched');
      return { queued: true };
    }
    if (++reads === 1) return { operations: [other], results: [other] };
    if (reads === 2) {
      checking.resolve();
      return oldQuery.promise;
    }
    return { operations: [], results: [{ ...other, phase: 'accepted' }] };
  }, [saved('other')]);
  await f.loadOperations();
  const first = assert.rejects(send(f), { name: 'AbortError' });
  await checking.promise;
  const retry = await f.sendMessage('chat', { prompt: '手动重试', images: [], mode: 'queue' });
  oldQuery.resolve({ operations: [other], results: [other] });
  await first;
  assert.equal(retry.queued, true);
  assert.equal(f.messageReceipts.get('other').requestId, other.id);
  assert.deepEqual(f.unresolvedOperations.value, []);
  assert.deepEqual(stored(f), []);
  assert.equal(f.readiness('chat', true, 0), '');
  assert.equal(f.readiness('other', true, 0), '');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
});

for (const retryFirst of [false, true]) {
  test(`本地无记录，重试${retryFirst ? '已成功' : '仍在途'}时旧核对首次发现另一聊天未决，按当前状态重新核对`, async t => {
    const other = { id: id(2), target: 'other', kind: 'message', phase: 'unknown' };
    const checking = Promise.withResolvers();
    const oldQuery = Promise.withResolvers();
    const retryPost = Promise.withResolvers();
    let reads = 0;
    const f = submissionFixture(t, call => {
      if (call.method === 'POST') {
        if (call.body.prompt === '首次') throw new ApiError('首次未送达', 400, 'not-dispatched');
        return retryPost.promise;
      }
      if (++reads === 1) {
        checking.resolve();
        return oldQuery.promise;
      }
      return { ...emptyOperations(call.url), operations: [other] };
    });
    f.operationsReady.value = true;
    const first = assert.rejects(send(f, 'chat', { prompt: '首次', images: [] }), { name: 'AbortError' });
    await checking.promise;
    assert.deepEqual(stored(f), []);
    assert.deepEqual(f.unresolvedOperations.value, []);
    const retry = send(f);
    async function finishRetry() {
      retryPost.resolve({ accepted: true });
      await retry;
    }
    if (retryFirst) await finishRetry();
    oldQuery.resolve({ operations: [other] });
    await first;
    assert.equal(f.pendingSends.has('chat'), !retryFirst);
    if (!retryFirst) await finishRetry();
    assert.equal(reads, 2);
    assert.deepEqual(f.unresolvedOperations.value, [other]);
    await assert.rejects(send(f, 'other'), /尚未确认/);
    assert.equal(f.readiness('chat', true, 0), '');
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
  });
}

test('旧核对首次发现其他聊天，补查失败保留新回执并等待手动核对', async t => {
  const other = { id: id(2), target: 'other', kind: 'message', phase: 'unknown' };
  const checking = Promise.withResolvers();
  const oldQuery = Promise.withResolvers();
  let reads = 0;
  const f = submissionFixture(t, call => {
    if (call.method === 'POST') {
      if (call.body.prompt === '首次') throw new ApiError('首次未送达', 400, 'not-dispatched');
      return { accepted: true };
    }
    if (++reads === 1) {
      checking.resolve();
      return oldQuery.promise;
    }
    if (reads === 2) throw new ApiError('补查断网', 503);
    return { operations: [other] };
  });
  f.operationsReady.value = true;
  const first = assert.rejects(send(f, 'chat', { prompt: '首次', images: [] }), { name: 'AbortError' });
  await checking.promise;
  let requestId;
  await f.sendMessage('chat', { prompt: '手动重试', images: [], mode: 'now' }, id => { requestId = id; });
  // 原生纯文字发送成功时，App 按本次请求编号登记回执。
  const receipt = { requestId, queued: false, visible: true };
  f.messageReceipts.set('chat', { ...receipt });
  oldQuery.resolve({ operations: [other] });
  await first;
  assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET', 'POST', 'GET']);
  assert.equal(requestId, f.calls[2].body.requestId);
  assert.deepEqual(f.messageReceipts.get('chat'), receipt);
  assert.deepEqual(f.unresolvedOperations.value, []);
  assert.deepEqual(stored(f), []);
  assert.match(f.readiness('chat', true, 0), /重新核对/);

  await f.loadOperations();
  assert.equal(reads, 3);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.unresolvedOperations.value, [other]);
  assert.deepEqual(f.messageReceipts.get('chat'), receipt);
  assert.equal(f.readiness('chat', true, 0), '');
});

for (const lateFailure of [false, true]) {
  test(`补查中结案后刷新失败，迟到的补查${lateFailure ? '失败' : '成功'}不重开旧项或追加查询`, async t => {
    const previous = globalThis.window;
    globalThis.window = { confirm: () => true };
    t.after(() => { globalThis.window = previous; });
    const closing = { id: id(1), target: 'other', kind: 'message', phase: 'unknown' };
    const keep = { id: id(2), target: 'keep', kind: 'message', phase: 'unknown' };
    const snapshot = { operations: [closing, keep], results: [closing, keep] };
    const oldQuery = Promise.withResolvers();
    const checking = Promise.withResolvers();
    const followUp = Promise.withResolvers();
    let reads = 0;
    const f = submissionFixture(t, call => {
      if (call.method === 'POST') return call.body.confirm ? { closed: true } : { accepted: true };
      if (++reads === 1) return snapshot;
      if (reads === 2) return oldQuery.promise;
      if (reads === 3) {
        checking.resolve();
        return followUp.promise;
      }
      if (reads === 4) throw new ApiError('结案后刷新失败', 503);
      return { operations: [keep], results: [keep] };
    }, [saved('other'), saved('keep', 2)]);
    await f.loadOperations();
    const old = f.loadOperations();
    await send(f, 'chat', { prompt: '新消息', images: [] });
    oldQuery.resolve(snapshot);
    await checking.promise;
    await f.closeOperation(f.unresolvedOperations.value.find(operation => operation.id === closing.id));
    assert.deepEqual(f.unresolvedOperations.value, [keep]);
    assert.deepEqual(stored(f), [saved('keep', 2)]);
    assert.equal(f.calls.at(-1).url, '/api/operations?ids=' + keep.id);
    assert.match(f.readiness('other', true, 0), /重新核对/);

    if (lateFailure) followUp.reject(new ApiError('迟到失败', 503));
    else followUp.resolve(snapshot);
    await old;
    assert.equal(reads, 4);
    assert.deepEqual(f.unresolvedOperations.value, [keep]);
    assert.equal(f.operationsReady.value, false);
    await f.loadOperations();
    assert.equal(f.readiness('other', true, 0), '');
    assert.match(f.readiness('keep', true, 0), /尚未确认/);
    assert.equal(reads, 5);
    assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.url),
      ['/api/threads/chat/messages', '/api/operations/' + closing.id]);
  });
}

test('旧查询迟到不能恢复已接受消息的等待', async t => {
  let resolveQuery;
  const f = submissionFixture(t, call => {
    if (call.method !== 'GET') return { accepted: true };
    if (!resolveQuery) return new Promise(resolve => { resolveQuery = resolve; });
    return { operations: [] };
  });
  f.operationsReady.value = true;
  const query = f.loadOperations();
  await send(f);
  resolveQuery({ operations: [{ id: id(9), target: 'chat', kind: 'message', phase: 'dispatching' }] });
  await query;
  assert.deepEqual(f.unresolvedOperations.value, []);
  assert.deepEqual(stored(f), []);
});

for (const queryFails of [false, true]) {
  test(`跨聊天成功回执打断${queryFails ? '失败' : '成功'}核对后仍恢复原操作终态且不重发`, async t => {
    let rejectFirst, finishSecond, finishQuery, announceQuery;
    let reads = 0;
    const queryStarted = new Promise(resolve => { announceQuery = resolve; });
    const f = submissionFixture(t, call => {
      if (call.method === 'GET') {
        reads++;
        if (reads === 1) {
          announceQuery();
          return new Promise((resolve, reject) => { finishQuery = queryFails ? reject : resolve; });
        }
        const requestId = f.calls.find(value => value.url.includes('/first/')).body.requestId;
        return { operations: [], results: [{ id: requestId, target: 'first', kind: 'message', phase: 'accepted' }] };
      }
      if (call.url.includes('/first/')) return new Promise((_, reject) => { rejectFirst = reject; });
      return new Promise(resolve => { finishSecond = resolve; });
    });
    f.operationsReady.value = true;
    const first = assert.rejects(send(f, 'first'), /回执丢失/);
    const second = send(f, 'second');
    rejectFirst(new ApiError('回执丢失', 503, 'unknown'));
    await queryStarted;
    finishSecond({ accepted: true });
    await second;
    const requestId = f.calls.find(call => call.url.includes('/first/')).body.requestId;
    finishQuery(queryFails ? new ApiError('旧核对失败', 503)
      : { operations: [], results: [{ id: requestId, target: 'first', kind: 'message', phase: 'accepted' }] });
    await first;
    assert.equal(reads, 2);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
    assert.deepEqual(stored(f), []);
    assert.deepEqual(f.unresolvedOperations.value, []);
    assert.equal(f.operationsError.value, '');
    assert.equal(f.operationsReady.value, true);
    assert.equal(f.readiness('first', true, 0), '');
  });
}

test('新核对接管后旧查询不能续接或覆盖当前未决结果', async t => {
  let finishOld;
  let reads = 0;
  const f = submissionFixture(t, call => {
    if (call.method !== 'GET') return { accepted: true };
    reads++;
    if (reads === 1) return new Promise(resolve => { finishOld = resolve; });
    return emptyOperations(call.url);
  }, [saved()]);
  f.operationsReady.value = true;
  const old = f.loadOperations();
  await send(f, 'other');
  await f.loadOperations();
  const current = structuredClone(f.unresolvedOperations.value.map(value => ({ ...value })));
  finishOld({ operations: [], results: [{ id: id(1), target: 'chat', kind: 'message', phase: 'accepted' }] });
  await old;
  assert.equal(reads, 2);
  assert.deepEqual(f.unresolvedOperations.value, current);
  assert.equal(current[0].localOnly, true);
  assert.deepEqual(stored(f), [saved()]);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

for (const queryFails of [false, true]) {
  test(`注销后旧核对${queryFails ? '失败' : '成功'}不能续接或重新置就绪`, async t => {
    let finishQuery;
    const f = submissionFixture(t, () => new Promise((resolve, reject) => {
      finishQuery = queryFails ? reject : resolve;
    }), [saved()]);
    f.operationsReady.value = true;
    const query = f.loadOperations();
    f.invalidate();
    finishQuery(queryFails ? new ApiError('迟到的失败', 503)
      : { operations: [], results: [{ id: id(1), target: 'chat', kind: 'message', phase: 'accepted' }] });
    await query;
    assert.equal(f.calls.length, 1);
    assert.equal(f.operationsReady.value, false);
    assert.equal(f.operationsError.value, '');
    assert.deepEqual(f.unresolvedOperations.value, []);
    assert.deepEqual(stored(f), [saved()]);
  });
}

for (const dispose of [false, true]) {
  for (const lateFailure of [false, true]) {
    test(`结案在途时${dispose ? '卸载' : '注销'}，迟到${lateFailure ? '失败' : '成功'}不追加核对或恢复旧错误`, async t => {
      const previous = globalThis.window;
      const confirm = t.mock.fn(() => true);
      globalThis.window = { confirm };
      t.after(() => { globalThis.window = previous; });
      const unknown = { id: id(1), target: 'chat', kind: 'message', phase: 'unknown' };
      const closePost = Promise.withResolvers();
      const messagePost = Promise.withResolvers();
      const reads = [];
      const respond = call => {
        if (call.method === 'POST') return call.body.confirm ? closePost.promise : messagePost.promise;
        reads.push(call.url);
        return reads.length === 1
          ? { operations: [unknown], results: [unknown] }
          : { operations: [], results: [{ ...unknown, closed: true }] };
      };
      const old = submissionFixture(t, respond, [saved()]);
      await old.loadOperations();
      const closing = old.closeOperation(old.unresolvedOperations.value[0]);
      t.after(() => closePost.resolve({ closed: true }));
      assert.equal(confirm.mock.callCount(), 1);
      assert.deepEqual(old.calls[1], { method: 'POST', url: '/api/operations/' + unknown.id, body: { confirm: 'close-unknown' } });
      if (dispose) old.scope.stop();
      else old.invalidate();
      assert.deepEqual(stored(old), [saved()]);

      await t.test('同编号聊天的新请求仍在发送', async currentTest => {
        const current = dispose ? submissionFixture(currentTest, respond, stored(old)) : old;
        await current.loadOperations();
        const sending = send(current, 'chat', { prompt: '新消息', images: [] });
        try {
          const requestId = current.calls.at(-1).body.requestId;
          assert.notEqual(requestId, unknown.id);
          if (lateFailure) closePost.reject(new ApiError('旧结案失败', 503));
          else closePost.resolve({ closed: true });
          await closing;
          assert.deepEqual(reads, Array(2).fill('/api/operations?ids=' + unknown.id));
          assert.equal(old.operationsError.value, '');
          assert.equal(current.operationsError.value, '');
          assert.deepEqual(stored(current), [['chat', { requestId }]]);
          assert.ok(current.pendingSends.has('chat'));
        } finally {
          messagePost.resolve({ accepted: true });
          await sending;
        }
        assert.deepEqual(stored(current), []);
      });
    });
  }
}

test('卸载撤销等待，迟到回执不清持久身份或写入其他电脑', async t => {
  let finish;
  const f = submissionFixture(t, () => new Promise(resolve => { finish = resolve; }));
  f.operationsReady.value = true;
  const pending = send(f);
  f.scope.stop();
  finish({ accepted: true });
  await assert.rejects(pending);
  assert.equal(stored(f).length, 1);
  assert.deepEqual([...f.data.keys()], ['codex-mobile-pending-v2']);
});

test('保存身份失败时不发网络请求且不遗留发送中状态', async t => {
  const f = submissionFixture(t, () => assert.fail('不能投递'));
  f.operationsReady.value = true;
  globalThis.localStorage.setItem = () => { throw new Error('QuotaExceeded'); };
  await assert.rejects(send(f), /尚未发送/);
  assert.equal(f.pendingSends.size, 0);
  assert.deepEqual(f.calls, []);
});

test('按钮与业务直调共用就绪规则，只有准备好的输入可以投递', async t => {
  const state = { capable: true, connected: true, imageSupported: true };
  const core = submissionFixture(t, () => ({ accepted: true }), [], () => state);
  core.operationsReady.value = true;
  const input = { prompt: '', images: ['image'], mode: 'now' };
  for (const [key, value, reason] of [
    ['uploading', true, /正在上传/], ['imageErrors', true, /重试或移除/],
    ['imageSupported', false, /不支持图片/], ['connected', false, /连接恢复/],
    ['firstTurnPending', true, /首轮/], ['voiceBusy', true, /语音/],
    ['resuming', true, /正在继续/], ['capable', false, /不支持/],
  ]) {
    const before = state[key];
    state[key] = value;
    const disabled = core.readiness('chat', true, 1);
    assert.match(disabled, reason);
    await assert.rejects(core.sendMessage('chat', input), { message: disabled });
    state[key] = before;
  }
  await assert.rejects(core.createChat('', 'project', input), /来源聊天/);
  await assert.rejects(core.createChat('source', '', input), /官方项目/);
  await assert.rejects(core.createChat('source', 'project', { prompt: ' ', images: [] }), /请输入/);
  assert.deepEqual(core.calls, []);
  assert.deepEqual(stored(core), []);
  assert.equal(core.readiness('chat', true, 1), '');
  await core.sendMessage('chat', input);
  assert.equal(core.calls.length, 1);
});

test('能力未决、明确拒绝、断线与首轮均阻止发送和新建，严格 true 后恢复', async t => {
  const state = {
    capable: undefined, connected: true, imageSupported: true, uploading: false,
    imageErrors: false, voiceBusy: false, resuming: false, firstTurnPending: false,
  };
  const f = submissionFixture(t, call => {
    return call.method === 'POST' && call.url.endsWith('/messages')
      ? { accepted: true }
      : { threadId: 'created', firstTurnAccepted: true };
  }, [], () => state);
  f.operationsReady.value = true;
  let started = 0;
  async function assertBlocked(reason) {
    assert.match(f.readiness('chat', true, 0), reason);
    await assert.rejects(f.sendMessage('chat', { prompt: '消息', images: [], mode: 'now' }, () => { started++; }), reason);
    await assert.rejects(f.createChat('source', 'project', { prompt: '创建', images: [] }, () => { started++; }), reason);
    assert.equal(started, 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(stored(f), []);
  }

  await assertBlocked(/正在核对当前连接能力/);
  state.capable = false;
  await assertBlocked(/当前连接暂不支持/);
  state.capable = true;
  state.connected = false;
  await assertBlocked(/连接恢复/);
  state.connected = true;
  state.firstTurnPending = true;
  await assertBlocked(/首轮/);

  state.firstTurnPending = false;
  assert.equal(f.readiness('chat', true, 0), '');
  assert.equal(f.readiness('new:project', true, 0), '');
  await f.sendMessage('chat', { prompt: '恢复后的消息', images: [], mode: 'now' }, () => { started++; });
  await f.createChat('source', 'project', { prompt: '恢复后的创建', images: [] }, () => { started++; });
  assert.equal(started, 2);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [
    ['POST', '/api/threads/chat/messages'], ['POST', '/api/threads'],
  ]);
});

function networkWindow(t, hostname, onLine) {
  const previous = globalThis.window;
  const browser = Object.assign(new EventTarget(), { location: { hostname }, navigator: { onLine } });
  globalThis.window = browser;
  t.after(() => { globalThis.window = previous; });
  return browser;
}

test('认证仍有效时远端断网阻止新建，恢复网络不替已有聊天确认流连接', async t => {
  const browser = networkWindow(t, 'remote.invalid', true);
  const newChat = ref(true);
  const draftKey = computed(() => newChat.value ? 'new:project' : 'chat');
  const streamStatus = ref('disconnected');
  const bindings = {
    newChat, draftKey, streamStatus, authenticated: ref(true), capabilities: ref({ create: true, send: true }),
    resuming: ref(false), imagesUploading: ref(false), imageErrors: ref(false), voice: { busy: ref(false) }, firstTurnPending: ref(false),
  };
  const context = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'submissionContext');
  const readContext = new Function(...Object.keys(bindings), stripTypeScriptTypes(context.getText(ast))
    + '\nreturn submissionContext;')(...Object.values(bindings));
  const f = submissionFixture(t, () => ({ threadId: 'created', firstTurnAccepted: true }), [], readContext);
  f.operationsReady.value = true;
  const reason = computed(() => f.readiness(draftKey.value, true, 0));
  const random = t.mock.method(crypto, 'getRandomValues');
  const started = t.mock.fn();
  const create = () => f.createChat('source', 'project', { prompt: '创建', images: [] }, started);
  assert.equal(reason.value, '');
  browser.navigator.onLine = false;
  browser.dispatchEvent(new Event('offline'));
  assert.match(reason.value, /连接恢复/);
  await assert.rejects(create(), { message: reason.value });

  browser.navigator.onLine = true;
  browser.dispatchEvent(new Event('online'));
  assert.equal(reason.value, '');
  newChat.value = false;
  assert.match(reason.value, /连接恢复/);
  await assert.rejects(send(f), { message: reason.value });
  assert.equal(random.mock.callCount(), 0);
  assert.equal(started.mock.callCount(), 0);
  assert.deepEqual(stored(f), []);
  assert.deepEqual(f.calls, []);

  streamStatus.value = 'connected';
  assert.equal(reason.value, '');
  newChat.value = true;
  await create();
  assert.equal(started.mock.callCount(), 1);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['POST', '/api/threads']]);
});

test('本机回环在浏览器离线时仍可新建聊天', async t => {
  networkWindow(t, '127.0.0.1', false);
  const f = submissionFixture(t, () => ({ threadId: 'created', firstTurnAccepted: true }));
  f.operationsReady.value = true;
  await f.createChat('source', 'project', { prompt: '创建', images: [] });
  assert.deepEqual(f.calls.map(call => call.url), ['/api/threads']);
});

test('原电脑的云传输解绑或换账号后，即使上下文仍已连接也不生成提交编号', async t => {
  const release = bindRelayDesktop('account', 'A', assert.fail);
  t.after(release);
  const f = submissionFixture(t, assert.fail);
  f.operationsReady.value = true;
  const random = t.mock.method(crypto, 'getRandomValues');
  assert.equal(f.readiness('new:project', true, 0), '');
  release();
  await assert.rejects(f.createChat('source', 'project', { prompt: '创建', images: [] }), /连接恢复/);
  t.after(bindRelayDesktop('other', 'A', assert.fail));
  await assert.rejects(send(f), /连接恢复/);
  assert.equal(random.mock.callCount(), 0);
  assert.deepEqual([...f.data.keys()], ['codex-mobile-pending-v2']);
  assert.deepEqual(f.calls, []);
});

test('认证失效后旧发送回执不覆盖重登后的核对和新请求', async t => {
  const finish = [];
  const f = submissionFixture(t, call => {
    if (call.method === 'GET') return { operations: [], results: new URL(call.url, 'http://localhost').searchParams.get('ids').split(',').map(id => ({ id, target: 'chat', kind: 'message', phase: 'accepted' })) };
    return new Promise(resolve => finish.push(resolve));
  });
  f.operationsReady.value = true;
  const old = send(f);
  const oldRejected = assert.rejects(old, { name: 'AbortError' });
  f.invalidate();
  assert.equal(f.operationsReady.value, false);
  assert.equal(stored(f).length, 1);
  await f.loadOperations();
  const current = send(f);
  const currentIdentity = stored(f);
  finish[0]({ accepted: true });
  await oldRejected;
  assert.deepEqual(stored(f), currentIdentity);
  assert.equal(f.pendingSends.has('chat'), true);
  finish[1]({ accepted: true });
  await current;
  assert.deepEqual(stored(f), []);
});

test('认证失效后的旧核对结果不能置就绪或覆盖新会话', async t => {
  const finish = [];
  const f = submissionFixture(t, () => new Promise(resolve => finish.push(resolve)), [['chat', { requestId: id(1) }]]);
  const old = f.loadOperations();
  f.invalidate();
  const current = f.loadOperations();
  finish[0]({ operations: [], results: [{ id: id(1), target: 'chat', kind: 'message', phase: 'accepted' }] });
  await old;
  assert.equal(f.operationsReady.value, false);
  assert.equal(stored(f).length, 1);
  finish[1]({ operations: [], results: [{ id: id(1), phase: 'missing' }] });
  await current;
  assert.equal(f.unresolvedOperations.value[0].localOnly, true);
  assert.equal(stored(f).length, 1);
});

test('审阅业务直接复用发送，连点只投递一次，回执丢失后按原 ID 恢复', async t => {
  let loseReceipt;
  let accepted;
  let recovered = false;
  const f = submissionFixture(t, call => {
    if (call.method === 'POST') {
      accepted = { id: call.body.requestId, kind: 'message', target: 'chat', phase: 'accepted' };
      return new Promise((_, reject) => { loseReceipt = () => reject(new Error('回执丢失')); });
    }
    return recovered ? { operations: [], results: [accepted] } : emptyOperations(call.url);
  });
  await f.loadOperations();
  const submitReview = comment => f.sendMessage('chat', { prompt: '审阅意见：' + comment, images: [], mode: 'now' });
  const sending = submitReview('请补充边界条件');
  await assert.rejects(submitReview('请补充边界条件'), /正在发送/);
  loseReceipt();
  await assert.rejects(sending, /回执丢失/);
  assert.equal(f.unresolvedOperations.value[0].id, accepted.id);
  recovered = true;
  await f.loadOperations();
  assert.deepEqual(stored(f), []);
  const posts = f.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/threads/chat/messages');
  assert.equal(posts[0].body.prompt, '审阅意见：请补充边界条件');
});
