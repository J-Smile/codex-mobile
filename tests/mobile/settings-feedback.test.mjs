import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { submissionFixture } from '../fixtures/submission.mjs';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useImageAttachments } from '../../apps/mobile/src/features/composer/useImageAttachments.ts';
import { delegationPrompt } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';

function fixture(t, file, initialProps, request = async () => ({})) {
  const source = readFileSync(new URL('../../apps/mobile/src/features/' + file, import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: 'settings-feedback' }).content;
  const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} }, cleanup = [], events = [], calls = [];
  new Function('require', 'module', 'exports', compiled)(name => name === 'vue'
    ? { ...vue, onBeforeUnmount(callback) { cleanup.push(callback); } }
    : name === './subagentDelegation' ? { delegationPrompt }
    : name === '../../api' ? { request: (url, options) => { calls.push({ url, ...options }); return request(url, options); } }
    : {}, module, module.exports);
  // 直接调用 setup 时，Vue 不会自动填充组件声明的默认属性。
  const props = vue.reactive(file === 'composer/AgentDelegation.vue'
    ? { delegationEnabled: module.exports.default.props.delegationEnabled.default, ...initialProps }
    : initialProps);
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  return { props, app, events, calls, source };
}

test('unavailable delegation keeps the task and target editable, then submits after recovery', async t => {
  const target = { id: 'child', name: '检查', path: '/root/check', status: '已完成' };
  const f = fixture(t, 'composer/AgentDelegation.vue', { open: true, targets: [target], initialTask: '初始任务', busy: false, unavailable: '连接恢复后可委派任务' });
  f.app.task.value = '继续检查手机页面';
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  assert.deepEqual(f.events, []);
  assert.equal(f.app.canSubmit.value, false);

  f.props.unavailable = '图片上传完成后可委派任务';
  await vue.nextTick();
  f.app.submit();
  assert.deepEqual(f.events, []);
  f.props.unavailable = '';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.equal(f.events[0][0], 'submit');
  assert.deepEqual(f.events[0][1], { prompt: delegationPrompt('继续检查手机页面', target), mode: 'queue', target });
});

test('send or delegation capability withdrawal disables submission without resetting task, target, or mode', async t => {
  const target = { id: 'child', name: '检查', path: '/root/check', status: '已完成' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [target], initialTask: '保留的任务',
    busy: false, unavailable: '', delegationEnabled: false,
  });
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  assert.equal(f.app.task.value, '保留的任务');
  assert.equal(f.app.targetId.value, target.id);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.deepEqual(f.events, []);

  f.props.delegationEnabled = true;
  await vue.nextTick();
  assert.equal(f.app.task.value, '保留的任务');
  assert.equal(f.app.targetId.value, target.id);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.deepEqual(f.events, [['submit', { prompt: delegationPrompt('保留的任务', target), mode: 'queue', target }]]);
});

function delegationImage(id) {
  return Response.json({ id, name: '同名.png', url: '/api/images/' + id, size: 3, type: 'image/png' });
}

// 只取页面的委派链路，让面板和附件复用实际的提交判断与请求组装。
function delegationFixture(t, respond) {
  const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('App.ts', parse(source).descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
  const methods = new Set(['submissionContext', 'openDelegation', 'markDelegationEdited', 'closeDelegation', 'delegate',
    'captureDraft', 'clearSubmittedDraft', 'sendMessage', 'markDraftEdited', 'insertContext', 'removeContext', 'closeContext']);
  const fields = new Set(['pendingSends', 'sending', 'resuming', 'newChat', 'composerMenu', 'notice', 'pendingMessages',
    'draftKey', 'draft', 'draftEdits', 'draftParts', 'draftText', 'contextOpen', 'attachments', 'modelSelection',
    'error', 'directSubagentInputError', 'subagentInputRejected',
    'canReference', 'canDelegate', 'delegationOpen', 'delegationParts', 'delegationEditVersions', 'delegationError', 'delegationRevision', 'delegationUnavailable']);
  const script = stripTypeScriptTypes(ast.statements.filter(node => ts.isFunctionDeclaration(node)
    ? methods.has(node.name?.text)
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(entry =>
      fields.has(entry.name.getText(ast)) || entry.initializer?.text === 'attachments'))
    .map(node => node.getText(ast)).join('\n'));

  const submissions = submissionFixture(t, respond, [], key => page.submissionContext(key));
  submissions.operationsReady.value = true;
  const bindings = {
    ref: vue.ref, shallowRef: vue.shallowRef, computed: vue.computed, nextTick: vue.nextTick, watch: vue.watch,
    composeDraftContext, splitDraftContext, submissions,
    selectedId: vue.ref('parent'), drafts: vue.reactive({ parent: '原稿' }), modelDrafts: {}, streamStatus: vue.ref('connected'), authenticated: vue.ref(true),
    turns: vue.shallowRef([]),
    capabilities: vue.ref({ native: true, send: true, delegation: true, images: true, queue: true, contextReferences: true }), firstTurnPending: vue.ref(false),
    voice: { busy: vue.ref(false) }, useImageAttachments, shortcuts: { consume() {} }, scrollBottom() {}, resizeComposer() {},
  };
  const setup = new Function(...Object.keys(bindings), script + '\nreturn { attachments, capabilities, draft, insertContext, removeContext, markDelegationEdited, '
    + 'voice, draftText, canReference, canDelegate, openDelegation, closeDelegation, delegationOpen, '
    + 'delegationParts, delegationUnavailable, delegationError, sending, delegate, submissionContext };');
  const page = submissions.scope.run(() => setup(...Object.values(bindings)));

  const target = { id: 'child', name: '检查', path: '/root/check', status: '已完成' };
  const panel = fixture(t, 'composer/AgentDelegation.vue', {
    open: page.delegationOpen, targets: [target], queueSupported: true,
    initialTask: vue.computed(() => page.delegationParts.value.text),
    busy: page.sending, unavailable: page.delegationUnavailable, error: page.delegationError,
  });
  function submit(request) {
    assert.equal(panel.app.canSubmit.value, true);
    assert.deepEqual(panel.events, []);
    panel.app.submit();
    assert.deepEqual(panel.events, [['submit', request]]);
    return page.delegate(panel.events.shift()[1]);
  }
  async function close() {
    panel.app.close();
    assert.deepEqual(panel.events.shift(), ['close']);
    page.closeDelegation();
    await vue.nextTick();
    assert.equal(panel.props.open, false);
  }
  return { page, panel, target, submissions, submit, close };
}

async function delegationWithImages(t, ...moreUploads) {
  const { page, panel, target, submissions, submit, close } = delegationFixture(t, () => ({ queued: true }));
  const { attachments } = page;
  const file = new File(['png'], '同名.png', { type: 'image/png' });
  const uploads = [delegationImage('kept'), ...moreUploads];
  // submissionFixture 负责恢复 fetch，文件请求单独模拟，消息仍由它记录。
  const submitFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => url === '/api/images' ? Promise.resolve(uploads.shift()) : submitFetch(url, init);
  await attachments.add([file]);
  assert.equal(page.canDelegate.value, true);
  page.openDelegation();
  await vue.nextTick();
  const task = '检查图片并汇总差异';
  function fillTask() {
    panel.app.task.value = task;
    page.markDelegationEdited();
    panel.app.targetId.value = target.id;
    panel.app.mode.value = 'queue';
  }
  fillTask();
  assert.equal(panel.app.canSubmit.value, true);

  function assertDraft() {
    assert.equal(panel.props.open, true);
    assert.equal(panel.props.busy, false);
    assert.equal(panel.app.task.value, task);
    assert.equal(panel.app.targetId.value, target.id);
    assert.equal(panel.app.mode.value, 'queue');
  }
  function assertBlocked(reason) {
    assertDraft();
    assert.equal(panel.app.canSubmit.value, false);
    assert.match(panel.app.unavailableReason.value, reason);
    panel.app.submit();
    assert.deepEqual(panel.events, []);
  }
  async function submitOnce(expectedImages) {
    await vue.nextTick();
    assertDraft();
    assert.deepEqual(submissions.calls, []);
    const request = { prompt: delegationPrompt(task, target), mode: 'queue', target };
    const pending = submit(request);
    assert.equal(panel.props.busy, true);
    assert.equal(panel.app.canSubmit.value, false);
    panel.app.submit();
    assert.deepEqual(panel.events, []);
    await pending;
    assert.equal(submissions.calls.length, 1);
    const [message] = submissions.calls;
    assert.equal(message.method, 'POST');
    assert.equal(message.url, '/api/threads/parent/messages');
    assert.equal(message.body.prompt, request.prompt);
    assert.equal(message.body.mode, 'queue');
    assert.deepEqual(message.body.images, expectedImages);
    assert.equal(panel.props.busy, false);
    assert.equal(panel.props.error, '');
    assert.equal(panel.props.open, false);
    assert.deepEqual(attachments.images.value, []);
    assert.equal(page.draft.value, '原稿');
  }
  return { page, attachments, panel, file, fillTask, close, assertBlocked, submitOnce };
}

for (const action of ['重试', '移除']) {
  test('委派面板打开后图片上传失败，' + action + '后只在手动确认时向原聊天提交最新附件', async t => {
    const { attachments, file, assertBlocked, submitOnce } = await delegationWithImages(t,
      Response.json({ message: '上传失败' }, { status: 503 }), delegationImage('retried'));
    const uploading = attachments.add([file]);
    assertBlocked(/图片上传完成/);
    await uploading;
    assertBlocked(/重试或移除/);
    const failedId = attachments.images.value[1].id;
    if (action === '重试') {
      const retry = attachments.retry(failedId);
      assertBlocked(/图片上传完成/);
      await retry;
    } else {
      attachments.remove(failedId);
    }
    await submitOnce(action === '重试' ? ['kept', 'retried'] : ['kept']);
  });
}

for (const action of ['恢复图片能力', '关闭面板并移除原图']) {
  test('委派仅撤回图片能力时保留原图和任务，' + action + '后须手动提交', async t => {
    const { page, attachments, panel, fillTask, close, assertBlocked, submitOnce } = await delegationWithImages(t);
    page.capabilities.value = { ...page.capabilities.value, images: false };
    await vue.nextTick();
    assert.equal(page.canDelegate.value, true);
    assertBlocked(/不支持图片发送/);
    assert.deepEqual(attachments.readyImages().map(image => image.id), ['kept']);

    if (action === '恢复图片能力') {
      page.capabilities.value = { ...page.capabilities.value, images: true };
      await submitOnce(['kept']);
    } else {
      // 图片操作在主输入区。主动关闭后重开按主稿初始化，须重新指定任务和执行者。
      await close();
      assert.deepEqual(attachments.readyImages().map(image => image.id), ['kept']);
      attachments.remove('kept');
      assert.equal(page.canDelegate.value, true);
      page.openDelegation();
      await vue.nextTick();
      assert.equal(panel.app.task.value, '原稿');
      assert.equal(panel.app.targetId.value, '');
      assert.equal(panel.app.mode.value, 'now');
      fillTask();
      assert.equal(page.capabilities.value.images, false);
      await submitOnce([]);
    }
  });
}

for (const change of ['执行者', '处理时间']) {
  test('带引用的长任务多次改写后只改选' + change + '，手动提交一次并保留最新任务与选择', async t => {
    const mode = change === '执行者' ? 'queue' : 'now';
    const { page, panel, target: first, submissions, submit } = delegationFixture(t, () => ({ queued: mode === 'queue' }));
    const second = { ...first, id: 'other', path: '/root/other/check' };
    panel.props.targets = [first, second];
    const references = '[讨论](codex://threads/discussion)\n[index.ts](</fixture/src/index.ts>)';
    const details = '\n逐行核对输入和输出，保留原有顺序。'.repeat(100);
    page.draft.value = references + '\n\n原稿' + details;
    page.openDelegation();
    await vue.nextTick();
    assert.equal(panel.app.task.value, '原稿' + details);

    panel.app.targetId.value = first.id;
    panel.app.mode.value = 'queue';
    panel.app.task.value = '第一次改写' + details;
    await vue.nextTick();
    assert.equal(panel.app.canSubmit.value, true);
    assert.equal(panel.app.target.value.id, first.id);
    const task = '最终任务' + details + '\n仅汇总差异。';
    panel.app.task.value = task;
    await vue.nextTick();
    if (change === '执行者') panel.app.targetId.value = second.id;
    else panel.app.mode.value = 'now';
    await vue.nextTick();
    assert.deepEqual(submissions.calls, []);

    const target = change === '执行者' ? second : first;
    const prompt = delegationPrompt(task, target);
    await submit({ prompt, mode, target });
    assert.equal(submissions.calls.length, 1);
    const [{ method, url, body }] = submissions.calls;
    assert.equal(method, 'POST');
    assert.equal(url, '/api/threads/parent/messages');
    assert.equal(body.prompt, references + '\n\n' + prompt);
    assert.ok(body.prompt.includes('子对话 ID：' + target.id + '）'));
    assert.ok(body.prompt.endsWith('\n' + task));
    assert.equal(body.mode, mode);
    assert.equal(body.steer, mode === 'now' ? true : undefined);
    assert.equal(panel.props.open, false);
  });
}

test('听写中面板提交和直接委派均被阻止，结束后手动提交面板改稿并保留听写终稿', async t => {
  const { page, panel, target, submissions, submit } = delegationFixture(t, () => ({ queued: false }));
  const reference = '[讨论](codex://threads/discussion)';
  page.voice.busy.value = true;
  page.draft.value = reference + '\n\n原稿 听写初版';
  page.openDelegation();
  await vue.nextTick();
  assert.equal(panel.app.task.value, '原稿 听写初版');

  const task = '只核对第二节的修改。';
  const request = { prompt: delegationPrompt(task, target), mode: 'now', target };
  panel.app.task.value = task;
  panel.app.targetId.value = target.id;
  page.draftText.value = '原稿 听写终稿';
  await vue.nextTick();
  assert.match(panel.app.unavailableReason.value, /请先结束语音输入/);
  assert.equal(panel.app.canSubmit.value, false);
  panel.app.submit();
  assert.deepEqual(panel.events, []);
  await page.delegate(request);
  assert.match(panel.props.error, /请先结束语音输入/);
  assert.deepEqual(submissions.calls, []);

  page.voice.busy.value = false;
  await vue.nextTick();
  assert.equal(panel.props.open, true);
  assert.equal(panel.app.task.value, task);
  assert.deepEqual(submissions.calls, []);
  await submit(request);
  assert.equal(submissions.calls.length, 1);
  const [{ method, url, body }] = submissions.calls;
  assert.equal(method, 'POST');
  assert.equal(url, '/api/threads/parent/messages');
  assert.equal(body.prompt, reference + '\n\n' + request.prompt);
  assert.equal(panel.props.open, false);
  assert.equal(page.draft.value, reference + '\n\n原稿 听写终稿');
});

test('委派在途时不能重复提交或关闭，明确未投递后可在原面板改稿并手动重试一次', async t => {
  const firstReply = Promise.withResolvers();
  t.after(() => firstReply.resolve({ queued: false }));
  const replies = [firstReply.promise, { operations: [] }, { queued: false }];
  const { page, panel, target, submissions, submit } = delegationFixture(t, () => replies.shift());
  const messages = () => submissions.calls.filter(call => call.method === 'POST');
  page.openDelegation();
  await vue.nextTick();
  panel.app.targetId.value = target.id;
  panel.app.task.value = '检查第一节';
  const initial = { prompt: delegationPrompt('检查第一节', target), mode: 'now', target };
  const pending = submit(initial);
  await vue.nextTick();
  assert.equal(messages().length, 1);
  assert.equal(panel.props.busy, true);
  assert.equal(panel.app.canSubmit.value, false);
  panel.app.submit();
  panel.app.close();
  assert.deepEqual(panel.events, []);

  firstReply.resolve(Response.json({ message: '首次未送达', outcome: 'not-dispatched' }, { status: 409 }));
  await pending;
  assert.equal(panel.props.open, true);
  assert.equal(panel.props.busy, false);
  assert.equal(panel.props.error, '首次未送达');
  assert.equal(panel.app.task.value, '检查第一节');
  panel.app.task.value = '改为检查第二节';
  await vue.nextTick();
  assert.equal(messages().length, 1);

  const revised = { ...initial, prompt: delegationPrompt('改为检查第二节', target) };
  await submit(revised);
  const sent = messages();
  assert.deepEqual(sent.map(call => [call.url, call.body.prompt]), [
    ['/api/threads/parent/messages', initial.prompt],
    ['/api/threads/parent/messages', revised.prompt],
  ]);
  assert.ok(sent[0].body.requestId && sent[1].body.requestId);
  assert.notEqual(sent[0].body.requestId, sent[1].body.requestId);
  assert.equal(panel.props.open, false);
});

for (const late of [false, true]) {
  test('委派明确未投递后主动关闭并更换引用，重开只手动提交新引用，' + (late ? '旧核对不打断新提交' : '旧错误不再显示'), async t => {
    const lookup = Promise.withResolvers();
    const retry = Promise.withResolvers();
    t.after(() => {
      lookup.resolve({ operations: [] });
      retry.resolve({ queued: false });
    });
    const replies = [
      Response.json({ message: '首次未送达', outcome: 'not-dispatched' }, { status: 409 }),
      lookup.promise, retry.promise,
    ];
    const { page, panel, submissions, submit, close } = delegationFixture(t, () => replies.shift());
    const { calls } = submissions;
    const original = '[讨论](codex://threads/discussion)';
    const replacement = '[index.ts](</fixture/src/index.ts>)';
    const request = { prompt: delegationPrompt('原稿'), mode: 'now', target: undefined };
    page.insertContext(original);
    page.openDelegation();
    await vue.nextTick();
    const first = submit(request);
    if (late) {
      await new Promise(resolve => setImmediate(resolve));
    } else {
      lookup.resolve({ operations: [] });
      await first;
    }
    assert.equal(submissions.notDispatched.has('parent'), true);
    assert.equal(panel.props.open, true);
    assert.equal(panel.props.error, late ? '' : '首次未送达');
    assert.equal(calls[0].body.prompt, original + '\n\n' + request.prompt);
    assert.equal(page.draft.value, original + '\n\n原稿');

    const originalParts = page.delegationParts.value;
    await close();
    page.removeContext(original);
    assert.equal(page.canReference.value, true);
    page.insertContext(replacement);
    assert.equal(page.delegationParts.value, originalParts);
    assert.equal(page.canDelegate.value, true);
    page.openDelegation();
    await vue.nextTick();
    assert.equal(panel.props.open, true);
    assert.equal(panel.props.error, '');
    assert.equal(panel.app.task.value, '原稿');
    assert.equal(page.draft.value, replacement + '\n\n原稿');
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/parent/messages'], ['GET', '/api/operations'],
    ]);

    const second = submit(request);
    assert.equal(calls[2].method, 'POST');
    assert.equal(calls[2].url, calls[0].url);
    assert.equal(calls[2].body.prompt, replacement + '\n\n' + request.prompt);
    const id = calls[2].body.requestId;
    assert.ok(id && calls[0].body.requestId);
    assert.notEqual(id, calls[0].body.requestId);
    if (late) {
      lookup.resolve({ operations: [] });
      await first;
    }
    assert.equal(panel.props.busy, true);
    assert.equal(panel.props.open, true);
    assert.equal(panel.props.error, '');
    assert.equal(page.draft.value, replacement + '\n\n原稿');
    assert.equal(submissions.notDispatched.has('parent'), false);
    assert.equal(submissions.messageReceipts.has('parent'), false);

    retry.resolve({ queued: false });
    await second;
    assert.equal(submissions.messageReceipts.get('parent')?.requestId, id);
    assert.equal(panel.props.busy, false);
    assert.equal(panel.props.open, false);
    assert.equal(page.draft.value, '');
    assert.equal(calls.length, 3);
  });
}

for (const [mode, change] of [
  ['now', '原面板'], ['queue', '原面板'], ['queue', '关闭后重开'], ['now', '修改后还原'], ['queue', '后来的错误'],
]) {
  const queued = mode === 'queue';
  const reopen = change === '关闭后重开';
  test(`${queued ? '排队' : '即时'}委派首次核对失败退出，手动确认后只清原投递错误，保留面板和草稿：${change}`, async t => {
    const replies = [
      Response.json({ message: '委派回执丢失' }, { status: 503 }),
      Response.json({ message: '首次核对失败' }, { status: 503 }),
    ];
    const { page, panel, target, submissions, submit, close } = delegationFixture(t, () => replies.shift());
    const { calls, operationsReady, messageReceipts } = submissions;
    const reference = '[讨论](codex://threads/discussion)';
    page.insertContext(reference);
    page.openDelegation();
    await vue.nextTick();
    panel.app.task.value = '原面板任务';
    panel.app.targetId.value = target.id;
    panel.app.mode.value = mode;
    const prompt = delegationPrompt('原面板任务', target);
    await submit({ prompt, mode, target });

    const id = calls[0].body.requestId;
    assert.ok(id);
    assert.equal(calls[0].body.mode, mode);
    assert.equal(calls[0].body.prompt, reference + '\n\n' + prompt);
    assert.equal(calls.length, 2);
    assert.equal(operationsReady.value, false);
    assert.equal(panel.props.open, true);
    assert.equal(panel.props.error, '委派回执丢失');
    if (reopen) {
      await close();
      page.openDelegation();
      await vue.nextTick();
      assert.equal(panel.props.error, '');
      panel.app.task.value = '重开后的新任务';
      page.markDelegationEdited();
    } else if (change === '修改后还原') {
      panel.app.task.value = '改过的任务';
      page.markDelegationEdited();
      panel.app.task.value = '原面板任务';
      page.markDelegationEdited();
    } else if (change === '后来的错误') {
      page.delegationError.value = '新的操作失败';
    }

    assert.equal(panel.app.canSubmit.value, false);
    const executor = panel.app.targetId.value;
    const timing = panel.app.mode.value;
    replies.push({ operations: [], results: [
      { id, target: 'parent', kind: 'message', phase: 'accepted', receipt: queued ? { status: 'queued' } : undefined },
    ] });
    await submissions.loadOperations();
    await vue.nextTick();
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/parent/messages'],
      ['GET', '/api/operations?ids=' + id],
      ['GET', '/api/operations?ids=' + id],
    ]);
    assert.deepEqual(messageReceipts.get('parent'), { requestId: id, queued, visible: !queued });
    assert.equal(submissions.readiness('parent', true, 0), '');
    assert.equal(page.draft.value, reference + '\n\n原稿');
    assert.equal(panel.props.open, true);
    assert.equal(panel.app.task.value, reopen ? '重开后的新任务' : '原面板任务');
    assert.equal(panel.app.targetId.value, executor);
    assert.equal(panel.app.mode.value, timing);
    if (change === '修改后还原') assert.equal(panel.props.error, '委派回执丢失');
    else if (change === '后来的错误') assert.equal(panel.props.error, '新的操作失败');
    else assert.equal(panel.props.error, '');
  });
}

test('委派失败后离线或只剩同名子对话时不能重试，原目标重排恢复后仍按原任务排队', async t => {
  const target = { id: 'one', name: '检查', path: '/root/a/检查', status: '已完成' };
  const namesake = { ...target, id: 'two', path: '/root/b/检查' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [target, namesake], initialTask: '初始任务', busy: false, error: '', unavailable: '', queueSupported: true,
  });
  const task = '继续检查手机页面\n保留原始记录';
  const request = { prompt: delegationPrompt(task, target), mode: 'queue', target };
  f.app.task.value = task;
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request]]);

  f.props.busy = true;
  await vue.nextTick();
  f.props.busy = false;
  f.props.error = '提交失败，请重试';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);

  const restored = { ...target, path: '/root/restored/检查', status: '执行中' };
  for (const state of [
    { unavailable: '连接恢复后可委派任务', targets: [target, namesake] },
    { unavailable: '', targets: [] },
    { queueSupported: false, targets: [namesake] },
    { queueSupported: true, targets: [namesake] },
    { queueSupported: false, targets: [namesake, restored] },
  ]) {
    Object.assign(f.props, state);
    await vue.nextTick();
    assert.equal(f.app.targetId.value, target.id);
    assert.equal(f.app.task.value, task);
    assert.equal(f.app.mode.value, 'queue');
    assert.equal(f.app.canSubmit.value, false);
    f.app.submit();
    assert.equal(f.events.length, 1);
  }

  f.props.queueSupported = true;
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  assert.equal(f.events.length, 1);
  f.app.submit();
  assert.deepEqual(f.events, [
    ['submit', request],
    ['submit', { prompt: delegationPrompt(task, restored), mode: 'queue', target: restored }],
  ]);
  assert.equal(vue.toRaw(f.events[1][1].target), restored);
});

test('执行者快照移除当前选项后保留当前委派草稿，改选新执行者才使用新 ID', async t => {
  const first = { id: 'one', name: '检查', path: '/root/one/检查', status: '已完成' };
  const second = { id: 'two', name: '检查', path: '/root/two/检查', status: '执行中' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [first, second], initialTask: '原稿', busy: false, error: '原委派失败', unavailable: '', queueSupported: true,
  });
  const task = '继续检查当前页面\n保留原任务内容';
  f.app.task.value = task;
  f.app.targetId.value = first.id;
  f.app.mode.value = 'queue';

  f.props.targets = [second];
  await vue.nextTick();
  assert.equal(f.app.task.value, task);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.props.error, '原委派失败');
  assert.equal(f.app.targetId.value, first.id);
  assert.equal(f.app.target.value, undefined);
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.deepEqual(f.events, []);

  f.app.targetId.value = second.id;
  await vue.nextTick();
  assert.equal(vue.toRaw(f.app.target.value), second);
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0][1], { prompt: delegationPrompt(task, second), mode: 'queue', target: second });
  assert.match(f.events[0][1].prompt, /子对话 ID：two/);
  assert.doesNotMatch(f.events[0][1].prompt, /子对话 ID：one/);
});

test('重名执行者按路径或完整 ID 区分，选中项重排改名后按最新快照提交', t => {
  const first = { id: 'thread-01', name: '检查', path: '/root/red/team/检查', status: '已启动' };
  const second = { ...first, id: 'thread-02', path: '/root/blue/team/检查' };
  const f = fixture(t, 'composer/AgentDelegation.vue', { open: true, targets: [first, second], initialTask: '' });
  f.app.targetId.value = first.id;
  const options = () => f.props.targets.map(agent => f.app.targetLabel(agent, 'option'));
  const detail = () => f.app.targetLabel(f.app.target.value, 'detail');
  assert.deepEqual(options(), ['检查 · /root/red/team/检查', '检查 · /root/blue/team/检查']);
  assert.equal(detail(), first.path);

  f.props.targets = [first, { ...second, path: first.path }];
  assert.deepEqual(options(), ['检查 · thread-01', '检查 · thread-02']);
  assert.equal(detail(), '/root/red/team/检查 · thread-01');

  const moved = { ...first, path: '/root/green/team/检查', status: '执行中' };
  f.props.targets = [second, moved];
  assert.deepEqual(options(), ['检查 · /root/blue/team/检查', '检查 · /root/green/team/检查']);
  assert.equal(detail(), moved.path);
  assert.equal(f.app.target.value.status, '执行中');

  const renamed = { ...moved, name: '复核', status: '已完成' };
  f.props.targets = [second, renamed];
  assert.deepEqual(options(), ['检查', '复核']);
  assert.equal(detail(), renamed.path);
  assert.equal(f.app.targetId.value, first.id);
  assert.equal(vue.toRaw(f.app.target.value), renamed);
  const task = '复核最新结果';
  f.app.task.value = task;
  f.app.submit();
  assert.deepEqual(f.events, [['submit', { prompt: delegationPrompt(task, renamed), mode: 'now', target: renamed }]]);
  assert.equal(vue.toRaw(f.events[0][1].target), renamed);
  assert.ok(f.events[0][1].prompt.includes(renamed.path));
  assert.match(f.events[0][1].prompt, /子对话 ID：thread-01/);

  f.props.targets = [{ ...first, path: '' }, second];
  assert.deepEqual(options(), ['检查 · thread-01', '检查 · /root/blue/team/检查']);
  assert.equal(detail(), '检查 · thread-01');

  f.props.targets = [first];
  assert.deepEqual(options(), ['检查']);
  assert.equal(detail(), first.path);
});

test('排队委派在途时撤回排队权限，失败后保留原任务和处理时间，恢复后只允许手动重试', async t => {
  const target = { id: 'child', name: '检查', path: '/root/check', status: '执行中' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [target], initialTask: '原稿', busy: false, unavailable: '', queueSupported: true,
  });
  const task = '完成当前任务后检查页面';
  const request = { prompt: delegationPrompt(task, target), mode: 'queue', target };
  f.app.task.value = task;
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  f.props.busy = true;
  await vue.nextTick();
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request]]);

  f.props.queueSupported = false;
  await vue.nextTick();
  f.props.busy = false;
  f.props.unavailable = '此前操作结果尚未确认，请先核对原聊天。';
  await vue.nextTick();
  assert.equal(f.app.task.value, task);
  assert.equal(f.app.targetId.value, target.id);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.equal(f.events.length, 1);

  f.props.queueSupported = true;
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.equal(f.events.length, 1);

  f.props.unavailable = '';
  f.props.error = '未投递，请重试';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  assert.equal(f.events.length, 1);
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request], ['submit', request]]);
});

test('委派没有排队权限时默认可选现在，已选排队的任务须主动改选现在才可即时提交', async t => {
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [], initialTask: '检查页面', busy: false, unavailable: '', queueSupported: false,
  });
  assert.equal(f.app.mode.value, 'now');
  assert.equal(f.app.canSubmit.value, true);
  f.props.queueSupported = true;
  await vue.nextTick();
  f.app.mode.value = 'queue';
  f.props.queueSupported = false;
  assert.equal(f.app.canSubmit.value, false);
  await vue.nextTick();
  assert.equal(f.app.mode.value, 'queue');
  assert.match(f.app.unavailableReason.value, /排队.*现在/);
  f.app.submit();
  assert.deepEqual(f.events, []);

  f.app.mode.value = 'now';
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.deepEqual(f.events, [['submit', { prompt: delegationPrompt('检查页面'), mode: 'now', target: undefined }]]);
});

// UPDATE-001 原凭据保存/删除场景随入口移除迁移为只读失败恢复；不再保留写凭据能力。
test('公开更新状态读取失败可重试，保留暂停模式且不提交凭据', async t => {
  let resolveRequest, rejectRequest;
  const f = fixture(t, 'settings/UpdateSettings.vue', { open: false }, () => new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; }));
  const failed = f.app.load();
  assert.equal(f.app.loading.value, true);
  rejectRequest(new Error('无法连接电脑'));
  await failed;
  assert.equal(f.app.loading.value, false);
  assert.equal(f.app.status.value, undefined);
  assert.equal(f.app.error.value, '无法连接电脑');

  const focus = t.mock.fn();
  let retry;
  const context = vue.proxyRefs({ ...f.app, closeButton: { focus }, load() { retry = f.app.load(); } });
  const reload = f.source.match(/<button\b[^>]*>重新读取<\/button>/)[0];
  const close = f.source.match(/<button\b[^>]*ref="closeButton"[^>]*>/)[0];
  vue.compile(reload)(context, []).props.onClick();
  assert.equal(focus.mock.callCount(), 1);
  const button = vue.compile(close + '</button>')(context, []).props;
  function pressEnter(repeat) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
    button.onKeydown?.(event);
    if (!event.defaultPrevented) button.onClick();
  }
  pressEnter(true);
  assert.deepEqual(f.events, []);
  resolveRequest({ version: '0.3.29', mode: 'paused', update: { phase: 'idle' } });
  await retry;
  assert.equal(f.app.loading.value, false);
  assert.equal(f.app.error.value, '');
  assert.equal(f.app.status.value.mode, 'paused');
  assert.equal(f.app.canUpgrade.value, true);
  pressEnter(true);
  assert.deepEqual(f.events, []);
  pressEnter(false);
  assert.deepEqual(f.events, [['close']]);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.url === '/api/update-settings' && !call.method && !call.body));
});

test('关闭或重新打开升级面板不接收旧版本读取的迟到结果', async t => {
  const pending = [];
  const f = fixture(t, 'settings/UpdateSettings.vue', { open: false }, () => new Promise(resolve => pending.push(resolve)));
  const first = f.app.load();
  const second = f.app.load();
  assert.equal(f.calls[0].signal.aborted, true);
  pending[1]({ version: '0.3.29', mode: 'automatic' });
  await second;
  pending[0]({ version: '0.3.28', mode: 'source' });
  await first;
  assert.equal(f.app.status.value.version, '0.3.29');
  f.props.open = true;
  await vue.nextTick();
  f.props.open = false;
  await vue.nextTick();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  pending[2]({ version: '0.3.27', mode: 'automatic' });
  await vue.nextTick();
  assert.equal(f.app.status.value, undefined);
});

test('手机免 token 升级只提交一次，失败保留面板，接受请求后关闭面板', async t => {
  const versions = [];
  let resolveStart, rejectStart;
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: false,
    upgrading: false,
    startUpgrade: version => new Promise((resolve, reject) => {
      versions.push(version);
      resolveStart = resolve;
      rejectStart = reject;
    }),
  });
  f.app.status.value = { version: '0.3.8', mode: 'paused' };
  await f.app.upgrade();
  assert.deepEqual(versions, []);

  f.app.status.value.update = { phase: 'idle', message: '' };
  const failed = f.app.upgrade();
  await f.app.upgrade();
  assert.equal(f.app.busy.value, 'starting');
  assert.deepEqual(versions, ['0.3.8']);
  rejectStart(new Error('电脑暂时无法准备更新。'));
  await failed;
  assert.deepEqual(f.events, []);
  assert.equal(f.app.error.value, '电脑暂时无法准备更新。');

  const retry = f.app.upgrade();
  resolveStart();
  await retry;
  assert.deepEqual(f.events, [['close']]);
  assert.equal(f.app.error.value, '');
  f.app.status.value.mode = 'source';
  assert.equal(f.app.canUpgrade.value, false);
});

test('升级时反复重开复用同一轮进度，版本回读后再升级使用新版本', async t => {
  const versions = [];
  let finish;
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: true, upgrading: false,
    async startUpgrade(version, onFinished) { versions.push(version); finish = onFinished; },
  }, async () => ({ version: '0.3.28', mode: 'paused', update: { phase: 'idle' } }));
  await vue.nextTick();
  await f.app.upgrade();
  f.props.upgrading = true;
  for (let i = 0; i < 2; i++) {
    f.props.open = false;
    await vue.nextTick();
    f.props.open = true;
    await vue.nextTick();
    assert.equal(f.app.loading.value, false);
    await f.app.upgrade();
  }
  assert.equal(f.calls.length, 1);
  assert.deepEqual(versions, ['0.3.28']);
  f.props.upgrading = false;
  finish({ message: '已更新到 v0.3.29。', updated: true }, { version: '0.3.29', mode: 'paused', update: { phase: 'idle' } });
  assert.equal(f.app.notice.value, '已更新到 v0.3.29。');
  await f.app.upgrade();
  assert.deepEqual(versions, ['0.3.28', '0.3.29']);
  assert.equal(f.app.notice.value, '');
  finish({ message: '暂未重新连上电脑。', failed: true });
  assert.equal(f.app.error.value, '暂未重新连上电脑。');
  assert.equal(f.app.status.value.version, '0.3.29');
  assert.equal(f.calls.length, 1);
});

test('重新进入面板能读到上次升级错误，手动重试时清除', async t => {
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: false, upgrading: false, startUpgrade: async () => {},
  }, async () => ({ version: '0.3.29', mode: 'automatic', update: { phase: 'error', message: '校验失败' } }));
  f.props.open = true;
  await vue.nextTick();
  await vue.nextTick();
  assert.equal(f.app.error.value, '校验失败');
  await f.app.upgrade();
  assert.equal(f.app.error.value, '');
  assert.deepEqual(f.events, [['close']]);
});
