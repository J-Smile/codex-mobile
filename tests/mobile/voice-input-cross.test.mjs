import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { compile, computed, effectScope, nextTick, proxyRefs, reactive, ref, shallowRef, watch } from 'vue';
import { findStreamEntry, mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useImageAttachments } from '../../apps/mobile/src/features/composer/useImageAttachments.ts';
import { useMessageQueue } from '../../apps/mobile/src/features/composer/useMessageQueue.ts';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';
import { InteractionReplyState } from '../../apps/mobile/src/features/conversation/interactions.ts';
import { emptyOperations, submissionFixture } from '../fixtures/submission.mjs';
import { trackTransitionTimers } from '../fixtures/voice-input.mjs';

const app = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');

function fixture(t, draft = ref('A 初始草稿'), context = ref('chat-a')) {
  const instances = [];
  const writes = [];
  class Recognition {
    onstart = null;
    onresult = null;
    onerror = null;
    onend = null;
    aborts = 0;
    stopped = false;
    constructor() { instances.push(this); }
    start() {}
    stop() { this.stopped = true; }
    abort() { this.aborts++; }
    result(resultIndex, ...results) {
      this.onresult?.({
        resultIndex,
        results: results.map(({ transcript, isFinal }) => Object.assign([{ transcript }], { isFinal })),
      });
    }
  }
  const scope = effectScope();
  const voice = scope.run(() => useVoiceInput({
    browser: { SpeechRecognition: Recognition, isSecureContext: true },
    contextKey: () => context.value,
    readDraft: () => draft.value,
    writeDraft: value => { writes.push(value); draft.value = value; },
  }));
  const dispose = () => scope.stop();
  t.after(dispose);
  return {
    voice,
    instances,
    writes,
    draft: () => draft.value,
    setDraft: value => { draft.value = value; },
    setContext: value => { context.value = value; },
    dispose,
  };
}

function setupScript(component) {
  const script = component.split('<script setup lang="ts">')[1].split('</script>')[0];
  return ts.createSourceFile('setup.ts', script, ts.ScriptTarget.Latest, true);
}

const appScript = setupScript(app);
const composerTag = app.match(/<PlainTextInput\b[^>]*ref="composer"[^>]*>/)[0];
const focusHandler = composerTag.match(/@focus="voice\.(\w+)"/)[1];
const beforeInputHandler = composerTag.match(/@beforeinput="voice\.(\w+)"/)[1];

function selectScript(ast, declarations, methods, watchers = []) {
  return stripTypeScriptTypes(ast.statements.filter(node => {
    if (ts.isFunctionDeclaration(node)) return methods.includes(node.name?.text);
    if (ts.isExpressionStatement(node)) return watchers.some(start => node.getText(ast).startsWith(start));
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => declarations.includes(entry.name.getText(ast)));
  }).map(node => node.getText(ast)).join('\n'));
}

// 只模拟旧发送的确认时机，草稿引用、编辑标记和清稿条件沿用页面实现。
const draftSource = selectScript(appScript, ['draft', 'draftParts', 'draftText', 'draftEdits'], ['markDraftEdited', 'captureDraft', 'clearSubmittedDraft']);
const contextMethods = selectScript(appScript, [], ['insertContext', 'removeContext', 'closeContext']);

function contextFixture(t, initialDraft) {
  const scope = effectScope();
  const shortcuts = { consume: t.mock.fn() };
  const page = scope.run(() => vm.runInNewContext(
    draftSource + '\n' + contextMethods + `
      ({ draft, draftKey, draftParts, draftText, markDraftEdited, captureDraft, clearSubmittedDraft,
        insertContext, removeContext, contextOpen })`, {
      computed, ref, reactive, composeDraftContext, splitDraftContext,
      draftKey: ref('chat-a'), drafts: reactive({ 'chat-a': initialDraft }),
      contextOpen: ref(true), shortcuts, attachments: { clear() {} }, modelDrafts: {}, modelSelection: ref({}),
    }));
  const speech = fixture(t, page.draftText, page.draftKey);
  t.after(() => scope.stop());
  return { ...page, ...speech, fullDraft: page.draft, shortcuts };
}

test('长稿听写按正文更新批次测高，重复片段不重测，失焦时保留滚动位置', async t => {
  const source = selectScript(appScript, ['voice'], ['resizeComposer'], ['watch([draftKey, draftText,']);
  const original = '长稿正文\n'.repeat(1024);
  const draftKey = ref('chat-a');
  const drafts = reactive({ 'chat-a': original });
  const measured = [];
  const field = {
    style: {}, scrollTop: 48, clientHeight: 160,
    get scrollHeight() {
      measured.push(drafts['chat-a']);
      // 模拟临时调整高度时浏览器改变滚动位置。
      this.scrollTop = 0;
      return 640;
    },
  };
  const scope = effectScope();
  t.after(() => scope.stop());
  const options = scope.run(() => vm.runInNewContext(draftSource + '\n' + source + '\nvoice', {
    computed, watch, nextTick, draftKey, drafts, composeDraftContext, splitDraftContext, useVoiceInput: options => options,
    view: ref('chat'), interactionState: ref({ expanded: false }), composer: shallowRef({ element: field }),
    document: { activeElement: null }, getComputedStyle: () => ({ maxHeight: '160px' }),
  }));
  const { voice, instances } = fixture(t, computed({ get: options.readDraft, set: options.writeDraft }), draftKey);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  for (const batch of [['初', '初稿'], ['修订'], ['修订']]) {
    for (const transcript of batch) recognition.result(0, { transcript, isFinal: false });
    // 先等正文监听，再等监听安排的测高。
    await nextTick();
    await nextTick();
  }
  recognition.onend();
  assert.deepEqual(measured, [original + '初稿', original + '修订']);
  assert.equal(field.style.height, '160px');
  assert.equal(field.scrollTop, 48);
});

test('空稿和以换行结尾的原稿在听写修订和停止补全时都不多加空格', t => {
  for (const original of ['', '原稿\n']) {
    const { voice, instances, writes, fullDraft } = contextFixture(t, original);
    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '初稿', isFinal: false });
    recognition.result(0, { transcript: '修订', isFinal: false });
    voice.stop();
    assert.equal(voice.phase.value, 'stopping');
    recognition.result(0, { transcript: '修订完成', isFinal: true });
    recognition.onend();
    assert.deepEqual(writes, [original + '初稿', original + '修订', original + '修订完成']);
    assert.equal(fullDraft.value, original + '修订完成');
  }
});

test('系统选图取消且页面仍可见时清理听写，迟到结果不改同键或新会话草稿', t => {
  const imageInput = app.match(/<input ref="imagePicker"[^>]+>/)[0];
  assert.match(imageInput, /@change="addImages"/);
  assert.match(imageInput, /@cancel\.stop="addImages"/);
  const addImagesSource = selectScript(appScript, [], ['addImages']);
  const initial = composeDraftContext([{ mention: '[引用](plugin://source)' }], '已有文字');
  const { voice, instances, fullDraft, draftKey, draftText } = contextFixture(t, initial);
  const add = t.mock.fn();
  const input = { files: [], value: 'stale-selection' };
  const page = vm.runInNewContext(addImagesSource + '\n({ addImages })', {
    voice,
    attachments: { add },
  });

  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '临时文字', isFinal: false });
  const lateResult = recognition.onresult;
  page.addImages({ type: 'cancel', target: input });
  assert.equal(input.value, '');
  assert.equal(voice.phase.value, 'idle');
  assert.equal(recognition.aborts, 1);
  assert.equal(draftKey.value, 'chat-a');
  assert.equal(fullDraft.value, composeDraftContext([{ mention: '[引用](plugin://source)' }], '已有文字 临时文字'));
  assert.equal(add.mock.callCount(), 0);

  draftKey.value = 'new:project';
  draftText.value = '新会话正文';
  lateResult({ results: [[{ transcript: '迟到改写' }]] });
  assert.equal(draftKey.value, 'new:project');
  assert.equal(fullDraft.value, '新会话正文');
});

test('听写中插入或移除上下文，重复结果不重写，修订终稿替换临时文字并保留最新引用', t => {
  const added = '[新引用](plugin://new-context)';
  const removed = '[旧引用](plugin://old-context)';
  for (const operation of ['insert', 'remove']) {
    const initial = operation === 'insert' ? '原稿' : composeDraftContext([{ mention: removed }], '原稿');
    const { voice, instances, writes, fullDraft, draftText, draftParts, insertContext, removeContext, contextOpen, shortcuts } = contextFixture(t, initial);
    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '补充', isFinal: false });
    const lateResult = recognition.onresult;

    if (operation === 'insert') insertContext(added);
    else removeContext(removed);
    lateResult({ results: [[{ transcript: '补充' }]] });

    const contexts = operation === 'insert' ? [{ mention: added }] : [];
    assert.deepEqual(draftParts.value.contexts.map(entry => entry.mention), contexts.map(entry => entry.mention));
    assert.equal(draftText.value, '原稿 补充');
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 补充'));
    assert.deepEqual(writes, ['原稿 补充']);
    assert.equal(contextOpen.value, operation === 'insert' ? false : true);
    assert.equal(shortcuts.consume.mock.callCount(), operation === 'insert' ? 1 : 0);

    recognition.result(0, { transcript: '补正说明', isFinal: true });
    recognition.onend();
    assert.equal(draftText.value, '原稿 补正说明');
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 补正说明'));
    assert.deepEqual(writes, ['原稿 补充', '原稿 补正说明']);
  }
});

test('委派面板编辑不受主稿听写修订影响，收起回焦后保留最新转写和引用并忽略迟到结果', async t => {
  const tag = app.match(/<AgentDelegation\b[^>]*>/)[0];
  const initialTask = tag.match(/:initial-task="([^"]+)"/)[1];
  const afterClose = tag.match(/@after-close="(\w+)"/)[1];
  const pageSource = selectScript(appScript, [
    'composerMenu', 'delegationOpen', 'delegationParts', 'delegationEditVersions', 'delegationRevision', 'delegationError',
  ], ['openDelegation', 'markDelegationEdited', 'closeDelegation', afterClose]);
  const panel = setupScript(readFileSync(new URL('../../apps/mobile/src/features/composer/AgentDelegation.vue', import.meta.url), 'utf8'));
  const panelSource = selectScript(panel, ['task', 'targetId', 'mode', 'openingEnterPending'], [], ['watch(() => props.open,']);
  const contexts = [{ mention: '[引用](plugin://example)' }];

  for (const ended of [true, false]) {
    const { voice, instances, fullDraft, draftKey, draftParts, writes } = contextFixture(t, composeDraftContext(contexts, '原稿'));
    const focus = t.mock.fn(() => voice[focusHandler]());
    const page = vm.runInNewContext(pageSource + `
      ({ delegationOpen, delegationParts, openDelegation, closeDelegation, afterClose: ${afterClose} })`, {
      ref, shallowRef, nextTick, voice, draftKey, draft: fullDraft, draftParts, capabilities: ref({ send: true, delegation: true }),
      view: ref('chat'), interactionState: ref({ expanded: false }), newChat: ref(false), composer: ref({ focus }), resizeComposer() {},
    });
    const props = {
      get open() { return page.delegationOpen.value; },
      get initialTask() { return vm.runInNewContext(initialTask, { delegationParts: page.delegationParts.value }); },
    };
    const scope = effectScope();
    t.after(() => scope.stop());
    const task = scope.run(() => vm.runInNewContext(panelSource + '\ntask', { ref, watch, props }));

    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '初版', isFinal: false });
    const lateResult = recognition.onresult;
    page.openDelegation();
    await nextTick();
    assert.equal(task.value, '原稿 初版');
    task.value = '面板手改任务';

    const revision = ended ? '终稿' : '修订片段';
    recognition.result(0, { transcript: revision, isFinal: ended });
    if (ended) recognition.onend();
    await nextTick();
    assert.equal(task.value, '面板手改任务');
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 ' + revision));

    page.closeDelegation();
    await nextTick();
    page.afterClose();
    assert.equal(focus.mock.callCount(), 1);
    assert.equal(voice.phase.value, 'idle');
    assert.equal(recognition.aborts, ended ? 0 : 1);
    lateResult({ results: [[{ transcript: '迟到改写' }]] });
    assert.deepEqual(writes, ['原稿 初版', '原稿 ' + revision]);
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 ' + revision));
  }
});

test('语音或队列编辑时拒绝引用，结束后复用首轮索引加入正文或审阅摘录并回焦', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = selectScript(appScript, ['notice', 'focusAfterReview'],
    ['focusQuote', 'reviewClosed', 'restoreComposerFocus'], ['provide(quoteKey,', 'watch(notice,']);
  const contexts = [{ mention: '[已有上下文](plugin://existing)' }];
  for (const review of [false, true]) {
    const { voice, instances, draftText, fullDraft } = contextFixture(t, composeDraftContext(contexts, '原稿'));
    const focus = t.mock.fn(() => voice[focusHandler]());
    const setCaret = t.mock.fn();
    const reviewTarget = ref(review ? { turnId: 'turn', path: 'a.ts' } : undefined);
    const editingQueue = ref(false);
    let prefixReads = 0;
    const prefix = Array.from({ length: 1000 }, (_, index) => ({
      get id() { prefixReads++; return 'before-' + index; },
    }));
    const turns = shallowRef([
      { id: 'turn', items: [...prefix, { id: 'row' }, { id: 'tail', type: 'agentMessage', text: '甲' }] },
      { id: 'later', items: [{ id: 'row' }] },
    ]);
    const scope = effectScope();
    t.after(() => scope.stop());
    let quote;
    const { notice, reviewClosed } = scope.run(() => vm.runInNewContext(
      source + '\n({ notice, reviewClosed })', {
        ref, watch, nextTick, setTimeout, clearTimeout, voice, draftText, quoteKey: Symbol(), provide(_, handler) { quote = handler; },
        selectedId: ref('chat-a'), view: ref('chat'), editingQueue, chatMenu: ref(false),
        turns, findStreamEntry, reviewTarget, reviewedFile: reviewTarget,
        composer: ref({ focus, setCaret }), newChat: ref(false), interactionState: ref({ expanded: false }),
        resizeComposer() {},
      }));
    const label = review ? 'a.ts · 第 2 行' : '回复';
    const comment = review ? '请说明' : '';
    const add = () => quote('chat-a', 'row', label, '摘录', comment);
    voice.start();
    const recognition = instances[0];
    for (const phase of ['starting', 'listening', 'stopping']) {
      if (phase === 'listening') recognition.result(0, { transcript: '补充', isFinal: false });
      if (phase === 'stopping') voice.stop();
      assert.equal(add(), false);
      await nextTick();
      assert.equal(voice.phase.value, phase);
      assert.equal(voice.error.value, '');
      assert.match(notice.value, /请先结束队列编辑或语音输入/);
      assert.equal(!!reviewTarget.value, review);
      assert.equal(focus.mock.callCount(), 0);
      assert.equal(setCaret.mock.callCount(), 0);
      assert.equal(fullDraft.value, composeDraftContext(contexts, phase === 'starting' ? '原稿' : '原稿 补充'));
    }

    recognition.onend();
    await nextTick();
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 补充'));
    editingQueue.value = true;
    assert.equal(add(), false);
    await nextTick();
    assert.equal(fullDraft.value, composeDraftContext(contexts, '原稿 补充'));
    assert.equal(!!reviewTarget.value, review);
    assert.equal(focus.mock.callCount(), 0);
    editingQueue.value = false;

    turns.value = mergeStreamUpdate(turns.value, {
      textAppends: [{ turnId: 'turn', itemId: 'tail', offset: 1, text: '乙' }],
    });
    prefixReads = 0;
    assert.equal(add(), true);
    assert.equal(prefixReads, 0, '紧凑追加已建立索引，加入引用不再读取前缀条目编号');
    await nextTick();
    if (review) {
      assert.equal(reviewTarget.value, undefined);
      assert.equal(focus.mock.callCount(), 0);
      reviewClosed();
    }
    const expected = '原稿 补充\n\n> ' + label + ' · 轮次 turn · 记录 row\n> 摘录\n\n' + comment;
    assert.equal(fullDraft.value, composeDraftContext(contexts, expected));
    assert.equal(focus.mock.callCount(), 1);
    assert.equal(setCaret.mock.callCount(), 1);
    assert.equal(setCaret.mock.calls[0].arguments[0], expected.length);
    t.mock.timers.tick(3_499);
    assert.match(notice.value, /请先结束队列编辑或语音输入/);
    t.mock.timers.tick(1);
    assert.equal(notice.value, '');
  }
});

const sendSource = selectScript(appScript, ['hasMessage', 'shouldQueue', 'sending', 'sendDisabledReason', 'composerAction', 'operationCheck'],
  ['submissionContext', 'submissionReason', 'send', 'sendMessage', 'toggleVoice', 'loadOperations']);

function sendFixture(t, mode, respond, createQueue) {
  const { voice, instances, draftKey, fullDraft, draftText, captureDraft, clearSubmittedDraft,
    insertContext, removeContext } = contextFixture(t, '已有文字');
  const submissions = submissionFixture(t, respond, [], target => page.submissionContext(target));
  submissions.operationsReady.value = true;
  const authenticated = ref(true);
  const messageQueue = createQueue && submissions.scope.run(() => createQueue({
    threadId: () => draftKey.value, authenticated: () => authenticated.value,
  }));
  const submit = t.mock.method(submissions, 'sendMessage');
  const error = ref('');
  const page = vm.runInNewContext(sendSource + '\n({ send, sending, composerAction, sendDisabledReason, submissionContext, toggleVoice, loadOperations })', {
    computed, nextTick, watch, voice, submissions, operationsReady: submissions.operationsReady,
    draftKey, draft: fullDraft, draftText, captureDraft, clearSubmittedDraft, selectedId: draftKey,
    newChat: ref(false), authenticated, streamStatus: ref('connected'), firstTurnPending: ref(false),
    active: ref(mode === 'queue'), selectedThread: ref(), messageQueue, queueState: messageQueue?.queue ?? ref(),
    pendingSends: submissions.pendingSends, composer: ref(), resuming: ref(false), resumableTurn: ref(),
    capabilities: ref({ send: true, queue: true, queueStart: true }), queueBusy: messageQueue?.busy ?? ref(false), stopping: ref(false),
    draftImages: ref([]), imagesUploading: ref(false), imageErrors: ref(false), attachments: { readyImages: () => [] },
    pendingMessages: ref([]), error, notice: ref(''), scrollBottom() {}, resizeComposer() {},
  });
  return { page, voice, instances, fullDraft, submissions, submit, error, messageQueue, insertContext, removeContext };
}

for (const [mode, label] of [['now', '发送消息'], ['queue', '加入队列']]) {
  test(`听写启动、识别和结束等待时均阻止${label}，结束后手动提交一次最新草稿`, async t => {
    const { page, voice, instances, fullDraft, submissions, submit, error } = sendFixture(t, mode, () => ({ queued: mode === 'queue' }));
    voice.start();
    const recognition = instances[0];
    for (const phase of ['starting', 'listening', 'stopping']) {
      if (phase === 'listening') {
        recognition.onstart();
        recognition.result(0, { transcript: '临时文字' });
      }
      if (phase === 'stopping') voice.stop();
      assert.equal(voice.phase.value, phase);
      assert.equal(page.composerAction.value.label, label);
      assert.equal(page.composerAction.value.disabled, true);
      assert.match(page.sendDisabledReason.value, /请先结束语音输入/);
      await page.send();
      if (mode === 'queue') await page.send(true);
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(submissions.calls.length, 0);
      assert.equal(fullDraft.value, phase === 'starting' ? '已有文字' : '已有文字 临时文字');
    }

    recognition.result(0, { transcript: '听写终稿', isFinal: true });
    assert.equal(page.composerAction.value.disabled, true);
    recognition.onend();
    await nextTick();
    assert.equal(page.composerAction.value.disabled, false);
    assert.equal(fullDraft.value, '已有文字 听写终稿');
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(submissions.calls.length, 0);
    const sending = page.send();
    assert.equal(fullDraft.value, '已有文字 听写终稿');
    await sending;
    assert.equal(error.value, '');
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(submissions.calls.length, 1);
    const [call] = submissions.calls;
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/api/threads/chat-a/messages');
    assert.equal(call.body.mode, mode);
    assert.equal(call.body.prompt, '已有文字 听写终稿');
    assert.equal(fullDraft.value, '');
  });
}

test('结束听写时权限失败，迟到的结束回调不发送，手动发送只提交一次保留的正文', async t => {
  const { page, voice, instances, fullDraft, submissions, submit } = sendFixture(t, 'now', () => ({ queued: false }));
  page.toggleVoice();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '已录入内容', isFinal: true });
  page.toggleVoice();
  assert.equal(voice.phase.value, 'stopping');
  const lateEnd = recognition.onend;
  recognition.onerror({ error: 'not-allowed' });
  assert.equal(page.composerAction.value.disabled, false);
  lateEnd();
  await nextTick();
  assert.equal(fullDraft.value, '已有文字 已录入内容');
  assert.equal(submit.mock.callCount(), 0);
  assert.equal(submissions.calls.length, 0);

  await page.send();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(submissions.calls.length, 1);
  const [call] = submissions.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.body.mode, 'now');
  assert.equal(call.body.prompt, '已有文字 已录入内容');
  assert.equal(fullDraft.value, '');
});

for (const cancel of [true, false]) {
  test(`运行中聊天从空稿听写，${cancel ? '取消等待' : '确认结束'}后保留正文并可手动排队一次`, async t => {
    const { page, voice, instances, fullDraft, submissions, submit } = sendFixture(t, 'queue', () => ({ queued: true }));
    fullDraft.value = '';
    page.toggleVoice();
    const recognition = instances[0];
    recognition.onstart();
    assert.equal(page.composerAction.value.kind, 'stop');

    recognition.result(0, { transcript: '首段', isFinal: false });
    assert.equal(fullDraft.value, '首段');
    assert.equal(page.composerAction.value.kind, 'send');
    assert.equal(page.composerAction.value.label, '加入队列');
    assert.equal(page.composerAction.value.disabled, true);
    page.toggleVoice();
    assert.equal(voice.phase.value, 'stopping');
    assert.equal(page.composerAction.value.disabled, true);
    if (cancel) page.toggleVoice();
    else {
      recognition.result(0, { transcript: '完整正文', isFinal: true });
      recognition.onend();
    }

    await nextTick();
    const expected = cancel ? '首段' : '完整正文';
    assert.equal(voice.busy.value, false);
    assert.equal(fullDraft.value, expected);
    assert.equal(page.composerAction.value.label, '加入队列');
    assert.equal(page.composerAction.value.disabled, false);
    assert.equal(submit.mock.callCount(), 0);
    assert.equal(submissions.calls.length, 0);
    await page.send();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(submissions.calls.length, 1);
    const [call] = submissions.calls;
    assert.equal(call.method, 'POST');
    assert.equal(call.body.mode, 'queue');
    assert.equal(call.body.prompt, expected);
    assert.equal(fullDraft.value, '');
    assert.equal(page.composerAction.value.kind, 'stop');
  });
}

test('运行中聊天停止听写后收到补全，手动立即发送只提交一次带引用的终稿', async t => {
  const { page, voice, instances, fullDraft, submissions, submit, error } = sendFixture(t, 'queue', () => ({ queued: false }));
  const original = '[原引用](codex://threads/source)\n\n已有文字';
  fullDraft.value = original;
  page.toggleVoice();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '临时文字', isFinal: false });
  page.toggleVoice();
  assert.equal(voice.phase.value, 'stopping');
  recognition.result(0, { transcript: '听写终稿', isFinal: true });
  recognition.onend();
  await nextTick();
  assert.equal(page.composerAction.value.label, '加入队列');
  assert.equal(page.composerAction.value.disabled, false);
  assert.equal(fullDraft.value, original + ' 听写终稿');
  assert.equal(submit.mock.callCount(), 0);

  await page.send(true);
  assert.equal(error.value, '');
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(submissions.calls.length, 1);
  const [call] = submissions.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/api/threads/chat-a/messages');
  assert.equal(call.body.prompt, original + ' 听写终稿');
  assert.equal(call.body.mode, 'now');
  assert.equal(call.body.steer, true);
  assert.equal(fullDraft.value, '');
});

test('队列行立即发送超时后同一次听写继续修订，主稿不清空也不提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const url = '/api/threads/chat-a/queue';
  let sendSignal;
  const { page, voice, instances, fullDraft, messageQueue, submissions, submit } = sendFixture(t, 'queue', (call, { signal }) => {
    if (call.url !== url) return {};
    if (call.method === 'GET') return { revision: 'r1', messages: [{ id: 'B', prompt: '排队内容', status: 'queued' }] };
    sendSignal = signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, useMessageQueue);
  await setImmediate();
  const pending = messageQueue.send('B', 'r1');
  assert.equal(messageQueue.busy.value, true);
  assert.equal(page.sending.value, false);

  // 语音启动和队列请求都限时 15 秒，先让识别进入听写再推进时钟。
  page.toggleVoice();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '临时文字' });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(sendSignal.aborted, false);
  t.mock.timers.tick(15_000);
  assert.equal(sendSignal.aborted, true);
  assert.equal(await pending, false);
  assert.equal(messageQueue.unconfirmedSends.has('B'), true);
  assert.equal(voice.phase.value, 'listening');
  assert.equal(fullDraft.value, '已有文字 临时文字');

  recognition.result(0, { transcript: '听写终稿', isFinal: true });
  recognition.onend();
  await nextTick();
  assert.equal(voice.phase.value, 'idle');
  assert.equal(fullDraft.value, '已有文字 听写终稿');
  assert.equal(submit.mock.callCount(), 0);
  assert.deepEqual(submissions.calls, [
    { url, method: 'GET' },
    { url, method: 'POST', body: { action: 'send', messageId: 'B', revision: 'r1' } },
  ]);
});

for (const accepted of [true, false]) {
  test(accepted ? '发送回执核对中开始听写，迟到确认保留新稿' : '确认未投递后开始听写，手动重试只追加一次新文字', async t => {
    const checking = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    t.after(() => lookup.resolve({ operations: [], results: [] }));
    const { page, instances, fullDraft, submissions, error } = sendFixture(t, 'now', call => {
      if (call.method === 'GET') { checking.resolve(); return lookup.promise; }
      if (call.body.prompt === '已有文字') return Response.json({ message: '回执丢失' }, { status: 503 });
      return { queued: false };
    });
    const original = page.send();
    assert.equal(page.sending.value, true);
    await Promise.race([checking.promise, original]);
    const { calls } = submissions;
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body.prompt, '已有文字');
    const id = calls[0].body.requestId;
    assert.equal(calls[1].url, '/api/operations?ids=' + id);
    assert.equal(page.sending.value, false);
    const operation = { id, target: 'chat-a', kind: 'message' };
    if (!accepted) {
      lookup.resolve({ operations: [], results: [{ ...operation, phase: 'not-dispatched' }] });
      await original;
      assert.equal(submissions.notDispatched.has('chat-a'), true);
    }

    page.toggleVoice();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '补充' });
    if (accepted) {
      lookup.resolve({ operations: [], results: [{ ...operation, phase: 'accepted' }] });
      await original;
      assert.equal(submissions.messageReceipts.get('chat-a').requestId, id);
      assert.equal(error.value, '');
    }
    assert.equal(fullDraft.value, '已有文字 补充');
    recognition.result(0, { transcript: '补充', isFinal: true });
    recognition.onend();
    assert.equal(fullDraft.value, '已有文字 补充');
    assert.equal(calls.length, 2);
    if (!accepted) {
      await page.send();
      assert.equal(calls.length, 3);
      assert.equal(calls[2].method, 'POST');
      assert.notEqual(calls[2].body.requestId, id);
      assert.equal(calls[2].body.prompt, '已有文字 补充');
      assert.equal(submissions.notDispatched.has('chat-a'), false);
      assert.equal(fullDraft.value, '');
    }
  });
}

for (const manual of [false, true]) {
  test(manual ? '听写首词到达前手动查回原回执，沿用原稿和引用' : '听写首词到达前首次核对即找回回执，从空稿开始', async t => {
    const post = Promise.withResolvers();
    const checking = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    const responses = [post.promise, lookup.promise];
    t.after(() => {
      post.resolve({ queued: false });
      lookup.resolve({ operations: [], results: [] });
    });
    const { page, voice, instances, fullDraft, submissions, error } = sendFixture(t, 'now', call => {
      if (call.method === 'GET') checking.resolve();
      return responses.shift();
    });
    const prompt = '[原引用](codex://threads/source)\n\n已有文字';
    fullDraft.value = prompt;
    const sending = page.send();
    await nextTick();
    const { calls } = submissions;
    assert.equal(page.sending.value, true);
    assert.equal(calls[0].url, '/api/threads/chat-a/messages');
    assert.equal(calls[0].body.prompt, prompt);
    const id = calls[0].body.requestId;
    const query = '/api/operations?ids=' + id;

    // 两个语音入口都受 sending 限制，只在 POST 结束、首次核对仍挂起时启动。
    post.reject(new Error('回执丢失'));
    await Promise.race([checking.promise, sending]);
    assert.equal(calls[1].url, query);
    assert.equal(page.sending.value, false);
    page.toggleVoice();
    const recognition = instances[0];
    recognition.onstart();
    const operation = { id, target: 'chat-a', kind: 'message', phase: manual ? 'unknown' : 'accepted' };
    lookup.resolve({ operations: manual ? [operation] : [], results: [operation] });
    await sending;
    if (manual) {
      assert.equal(error.value, '回执丢失');
      assert.equal(submissions.operationsReady.value, true);
      assert.match(page.sendDisabledReason.value, /此前操作结果尚未确认/);
      responses.push({ operations: [], results: [{ ...operation, phase: 'accepted' }] });
      await page.loadOperations();
    }

    assert.equal(submissions.messageReceipts.get('chat-a').requestId, id);
    assert.equal(error.value, '');
    assert.equal(voice.phase.value, 'listening');
    assert.equal(fullDraft.value, manual ? prompt : '');
    recognition.result(0, { transcript: '补充', isFinal: true });
    recognition.onend();
    await nextTick();
    assert.equal(fullDraft.value, manual ? prompt + ' 补充' : '补充');
    assert.equal(calls.length, manual ? 3 : 2);
    assert.equal(calls[0].method, 'POST');
    for (const call of calls.slice(1)) assert.deepEqual(call, { url: query, method: 'GET' });
  });
}

test('听写首词前只换同名聊天引用，首次核对找回旧回执后保留新地址和正文', async t => {
  const checking = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  t.after(() => lookup.resolve({ operations: [], results: [] }));
  const { page, instances, fullDraft, submissions, error, insertContext, removeContext } = sendFixture(t, 'now', call => {
    if (call.method === 'POST') throw new Error('回执丢失');
    checking.resolve();
    return lookup.promise;
  });
  const previous = '[检查](codex://threads/source-a)';
  const replacement = '[检查](codex://threads/source-b)';
  const body = '\n\n已有文字';
  fullDraft.value = previous + body;
  const sending = page.send();
  await Promise.race([checking.promise, sending]);
  const { calls } = submissions;
  assert.equal(calls[0].body.prompt, previous + body);
  const id = calls[0].body.requestId;
  assert.equal(page.sending.value, false);
  page.toggleVoice();
  const recognition = instances[0];
  recognition.onstart();

  // 触屏从加号浏览聊天，关闭后回到加号，未触发正文输入或回焦。
  insertContext(replacement);
  assert.equal(fullDraft.value, previous + '\n' + replacement + body);
  removeContext(previous);
  assert.equal(fullDraft.value, replacement + body);
  lookup.resolve({ operations: [], results: [{ id, target: 'chat-a', kind: 'message', phase: 'accepted' }] });
  await sending;
  assert.equal(error.value, '');
  assert.equal(submissions.messageReceipts.get('chat-a').requestId, id);
  assert.equal(fullDraft.value, replacement + body);
  recognition.result(0, { transcript: '补充', isFinal: true });
  recognition.onend();
  assert.equal(fullDraft.value, replacement + body + ' 补充');
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', '/api/threads/chat-a/messages'],
    ['GET', '/api/operations?ids=' + id],
  ]);
});

test('听写终稿明确未投递后再补一句，手动重发保留原引用和两轮终稿', async t => {
  const replies = [
    Response.json({ message: 'App Server 连接失败', outcome: 'not-dispatched' }, { status: 503 }),
    { queued: false },
  ];
  const { page, instances, fullDraft, submissions, submit, error } = sendFixture(t, 'now',
    call => call.method === 'GET' ? emptyOperations(call.url) : replies.shift());
  const { calls, notDispatched } = submissions;
  const original = '[原引用](codex://threads/source)\n\n已有文字';
  fullDraft.value = original;
  page.toggleVoice();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '第一句。', isFinal: true });
  first.onend();
  const sent = original + ' 第一句。';
  assert.equal(fullDraft.value, sent);
  assert.equal(calls.length, 0);
  await page.send();
  assert.equal(calls[0].body.prompt, sent);
  assert.equal(notDispatched.has('chat-a'), true);
  assert.equal(fullDraft.value, sent);

  page.toggleVoice();
  const second = instances[1];
  second.onstart();
  second.result(0, { transcript: '临时补充', isFinal: false });
  second.result(0, { transcript: '第二句。', isFinal: true });
  second.onend();
  await nextTick();
  const revised = sent + ' 第二句。';
  assert.equal(fullDraft.value, revised);
  assert.equal(page.composerAction.value.disabled, false);
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(calls.length, 2);

  await page.send();
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', '/api/threads/chat-a/messages'],
    ['GET', '/api/operations'],
    ['POST', '/api/threads/chat-a/messages'],
  ]);
  assert.notEqual(calls[2].body.requestId, calls[0].body.requestId);
  assert.equal(calls[2].body.prompt, revised);
  assert.equal(notDispatched.has('chat-a'), false);
  assert.equal(error.value, '');
  assert.equal(fullDraft.value, '');
});

test('听写中首次核对失败，结束听写后仍阻止重发，手动查回原回执保留转写和引用', async t => {
  const checking = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  t.after(() => lookup.resolve({ operations: [], results: [] }));
  let accepted;
  const { page, voice, instances, fullDraft, submissions, submit, error } = sendFixture(t, 'now', call => {
    if (call.method === 'POST') throw new Error('回执丢失');
    if (accepted) return { operations: [], results: [accepted] };
    checking.resolve();
    return lookup.promise;
  });
  const prompt = '[原引用](codex://threads/source)\n\n已有文字';
  fullDraft.value = prompt;
  const original = page.send();
  await Promise.race([checking.promise, original]);
  const { calls, operationsReady, operationsError, messageReceipts } = submissions;
  const id = calls[0].body.requestId;
  const query = '/api/operations?ids=' + id;
  assert.equal(calls[0].body.prompt, prompt);
  assert.equal(calls[1].url, query);
  assert.equal(page.sending.value, false);
  page.toggleVoice();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '补充', isFinal: false });
  lookup.reject(new Error('首次核对失败'));
  await original;
  assert.equal(operationsReady.value, false);
  assert.equal(messageReceipts.has('chat-a'), false);
  assert.match(operationsError.value, /无法核对/);
  assert.equal(error.value, '回执丢失');
  assert.equal(voice.phase.value, 'listening');
  assert.equal(fullDraft.value, prompt + ' 补充');

  recognition.result(0, { transcript: '补充完成', isFinal: true });
  recognition.onend();
  assert.equal(voice.busy.value, false);
  assert.equal(page.composerAction.value.disabled, true);
  assert.match(page.sendDisabledReason.value, /重新核对/);
  await page.send();
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(calls.length, 2);
  assert.equal(fullDraft.value, prompt + ' 补充完成');

  accepted = { id, target: 'chat-a', kind: 'message', phase: 'accepted' };
  await page.loadOperations();
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', '/api/threads/chat-a/messages'],
    ['GET', query],
    ['GET', query],
  ]);
  assert.equal(messageReceipts.get('chat-a').requestId, id);
  assert.equal(error.value, '');
  assert.equal(operationsError.value, '');
  assert.equal(page.composerAction.value.disabled, false);
  assert.equal(fullDraft.value, prompt + ' 补充完成');
});

function submittedDraft(t) {
  const { draft, draftText, captureDraft, clearSubmittedDraft } = vm.runInNewContext(
    draftSource + '\n({ draft, draftText, captureDraft, clearSubmittedDraft })', {
      computed, composeDraftContext, splitDraftContext, draftKey: ref('chat-a'), drafts: reactive({}),
      attachments: { clear() {} }, modelDrafts: {}, modelSelection: ref({}),
    });
  draft.value = '[原引用](codex://threads/source)\n\n原稿';
  const sent = captureDraft([]);
  return { ...fixture(t, draftText), fullDraft: draft, confirm: () => clearSubmittedDraft(sent) };
}

test('识别先写入时旧发送回执保留原引用和转写，手动改稿后迟到结果不再写入', t => {
  const { voice, instances, writes, fullDraft, confirm, setDraft } = submittedDraft(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '补充', isFinal: false });
  confirm();
  assert.equal(fullDraft.value, '[原引用](codex://threads/source)\n\n原稿 补充');
  recognition.result(0, { transcript: '补充内容', isFinal: true });
  assert.equal(fullDraft.value, '[原引用](codex://threads/source)\n\n原稿 补充内容');

  const lateResult = recognition.onresult;
  voice.clear();
  setDraft('手动改稿');
  lateResult({ results: [[{ transcript: '迟到转写' }]] });
  assert.equal(fullDraft.value, '[原引用](codex://threads/source)\n\n手动改稿');
  assert.deepEqual(writes, ['原稿 补充', '原稿 补充内容']);
});

test('旧发送回执先清稿时首个非空识别另起新稿，后续补全不带回原稿和引用', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['starting', 'listening', 'stopping']) {
    const { voice, instances, writes, fullDraft, confirm } = submittedDraft(t);
    voice.start();
    const recognition = instances[0];
    if (phase !== 'starting') recognition.onstart();
    if (phase === 'stopping') voice.stop();
    recognition.result(0, { transcript: '', isFinal: false });
    confirm();
    assert.equal(voice.phase.value, phase);
    assert.equal(fullDraft.value, '');
    assert.deepEqual(writes, []);

    t.mock.timers.tick(4_000);
    recognition.result(0, { transcript: '新稿', isFinal: false });
    assert.equal(fullDraft.value, '新稿', phase);
    // 若已停止，首个结果应延长等待，越过原来的 5 秒时仍能接收补全。
    t.mock.timers.tick(1_000);
    assert.equal(voice.phase.value, phase === 'stopping' ? 'stopping' : 'listening');
    recognition.result(0, { transcript: '新稿补全', isFinal: false });
    recognition.result(0, { transcript: '新稿补全', isFinal: true });
    recognition.onend();
    assert.equal(fullDraft.value, '新稿补全', phase);
    assert.deepEqual(writes, ['新稿', '新稿补全'], phase);
  }
});

const plainInput = readFileSync(new URL('../../apps/mobile/src/features/composer/PlainTextInput.vue', import.meta.url), 'utf8');
const editorScript = setupScript(plainInput);
const editorSource = selectScript(editorScript, ['composing'], ['text', 'onInput', 'onCompositionEnd']);
const inputHandler = composerTag.match(/@update:model-value="(\w+)"/)[1];
const pageInput = selectScript(appScript, [], [inputHandler]);
const editorStart = plainInput.match(/@compositionstart="([^"]+)"/)[1];
const composerStart = composerTag.match(/@compositionstart="([^"]+)"/)[1];

function editFixture(t) {
  const speech = contextFixture(t, 'A 初始草稿');
  const { voice, draftText, markDraftEdited } = speech;
  const field = { textContent: '' };
  const onComposerInput = vm.runInNewContext(pageInput + '\n' + inputHandler, {
    voice, draftText, composer: ref(), props: { desktopWorkspace: false }, capabilities: ref({ contextReferences: true }),
    nextTick, openContext: t.mock.fn(),
  });
  const editor = vm.runInNewContext(editorSource + `
    ({ onInput, onCompositionEnd, onCompositionStart() { ${editorStart}; ${composerStart} } })`, {
    element: shallowRef(field), empty: ref(false), props: { multiline: true }, voice, markDraftEdited,
    emit(event, value, input) {
      assert.equal(event, 'update:modelValue');
      onComposerInput(value, input);
    },
  });
  return { ...speech, editor, field };
}

test('消费 @ 只保存带引用的最终正文，正文未变时旧发送回执也不能清稿', t => {
  const contexts = [{ mention: '[引用](plugin://context)' }];
  const expected = composeDraftContext(contexts, '引用前 ');
  for (const original of [composeDraftContext(contexts, '旧稿'), expected]) {
    const { fullDraft, captureDraft, clearSubmittedDraft, editor, field } = editFixture(t);
    fullDraft.value = original;
    const sent = captureDraft([]);
    const saved = [];
    const stop = watch(fullDraft, value => saved.push(value), { flush: 'sync' });
    field.textContent = '引用前 @';
    editor.onInput({ data: '@', isComposing: false });
    stop();
    assert.deepEqual(saved, original === expected ? [] : [expected]);
    clearSubmittedDraft(sent);
    assert.equal(fullDraft.value, expected);
  }
});

test('仅收到 input 时先更新草稿再取消语音，迟到回调不能覆盖手动输入', t => {
  const { voice, instances, writes, draft, editor, field } = editFixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '语音片段', isFinal: false });
  const lateResult = recognition.onresult;
  const lateEnd = recognition.onend;
  const lateError = recognition.onerror;
  field.textContent = draft() + '手动输入';
  const stop = watch(voice.busy, busy => { if (!busy) assert.equal(draft(), field.textContent); }, { flush: 'sync' });
  editor.onInput({ data: '手动输入', isComposing: false });
  stop();
  lateResult({ results: [[{ transcript: '迟到语音' }]] });
  lateEnd();
  lateError({ error: 'network' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 初始草稿 语音片段手动输入');
  assert.deepEqual(writes, ['A 初始草稿 语音片段']);
  assert.equal(recognition.aborts, 1);
});

const pasteHandler = composerTag.match(/@paste="(\w+)"/)[1];
const pagePaste = selectScript(appScript, [], [pasteHandler]) + '\n' + pasteHandler;
const editorPaste = selectScript(editorScript, [], ['onPaste']) + '\nonPaste';

function pasteFixture(voice, add) {
  const paste = vm.runInNewContext(pagePaste, { voice, attachments: { add } });
  return vm.runInNewContext(editorPaste, {
    props: { multiline: true },
    emit(event, value) { if (event === 'paste') paste(value); },
  });
}

test('听写中粘贴图片保留最新文字，上传失败和重试期间旧识别不能改稿或打断新听写', async t => {
  const initial = '[原引用](codex://threads/source)\n\n原稿';
  const { voice, instances, writes, fullDraft, draftKey } = contextFixture(t, initial);
  const scope = effectScope();
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {} } });
  t.after(() => {
    scope.stop();
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  const attachments = scope.run(() => useImageAttachments({ draftKey: () => draftKey.value }));
  const file = new File(['png'], '粘贴.png', { type: 'image/png' });
  const id = 'a'.repeat(32) + '.png';
  const uploaded = { id, name: file.name, size: file.size, type: file.type, url: '/api/images/' + id };
  const responses = [Response.json({ message: '上传失败' }, { status: 503 }), Response.json(uploaded)];
  const upload = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const add = t.mock.fn(files => {
    assert.equal(voice.busy.value, false);
    return attachments.add(files);
  });
  const onPaste = pasteFixture(voice, add);

  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '临时' });
  first.result(0, { transcript: '最新文字' });
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  const event = {
    clipboardData: { files: [{ type: 'text/plain' }, file] },
    preventDefault() { this.defaultPrevented = true; },
  };
  onPaste(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(first.aborts, 1);
  assert.equal(attachments.uploading.value, true);
  lateResult({ results: [[{ transcript: '上传中迟到' }]] });
  assert.equal(add.mock.callCount(), 1);
  await add.mock.calls[0].result;
  lateError({ error: 'network' });
  assert.equal(voice.error.value, '');
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(attachments.hasErrors.value, true);
  const [failed] = attachments.images.value;
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, '上传失败');
  assert.equal(attachments.error.value, '');
  assert.equal(fullDraft.value, initial + ' 最新文字');

  voice.start();
  instances[1].onstart();
  instances[1].result(0, { transcript: '新听写' });
  const retry = attachments.retry(failed.id);
  assert.equal(attachments.uploading.value, true);
  lateEnd();
  await retry;
  lateResult({ results: [[{ transcript: '重试后迟到' }]] });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  assert.equal(fullDraft.value, initial + ' 最新文字 新听写');
  assert.deepEqual(writes, ['原稿 临时', '原稿 最新文字', '原稿 最新文字 新听写']);
  assert.equal(upload.mock.callCount(), 2);
  for (const call of upload.mock.calls) assert.equal(call.arguments[1].body, file);
  assert.equal(attachments.hasErrors.value, false);
  assert.deepEqual(attachments.readyImages(), [uploaded]);
});

test('粘贴非图片文件和纯文本都不拦截或上传，编辑文字时才中止听写', t => {
  const { voice, instances, draft, editor, field } = editFixture(t);
  const add = t.mock.fn();
  const preventDefault = t.mock.fn();
  const onPaste = pasteFixture(voice, add);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '已听写' });
  const lateResult = first.onresult;
  onPaste({ clipboardData: { files: [{ type: 'text/plain' }] }, preventDefault });
  onPaste({ clipboardData: { files: [], getData: () => '粘贴文字' }, preventDefault });
  assert.equal(preventDefault.mock.callCount(), 0);
  assert.equal(add.mock.callCount(), 0);
  assert.equal(voice.phase.value, 'listening');
  voice[beforeInputHandler]();
  assert.equal(first.aborts, 1);
  field.textContent = draft() + '粘贴文字';
  editor.onInput({ inputType: 'insertFromPaste', isComposing: false });
  lateResult({ results: [[{ transcript: '迟到转写' }]] });
  assert.equal(draft(), 'A 初始草稿 已听写粘贴文字');
});

test('组合输入开始先取消语音，迟到回调不能改写组合中的草稿或打断下一次听写', t => {
  const { voice, instances, writes, draft, editor, field } = editFixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '语音片段', isFinal: false });
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  const spoken = 'A 初始草稿 语音片段';

  editor.onCompositionStart();
  assert.equal(first.aborts, 1);
  assert.equal(voice.busy.value, false);
  lateResult({ results: [[{ transcript: '迟到补全' }]] });
  assert.equal(draft(), spoken);
  voice[beforeInputHandler]();
  field.textContent = spoken + '组合';
  editor.onInput({ data: '组合', isComposing: true });
  assert.equal(draft(), spoken);
  lateError({ error: 'network' });
  lateEnd();
  assert.equal(voice.error.value, '');
  assert.deepEqual(writes, [spoken]);

  const edited = spoken + '组合词';
  field.textContent = edited;
  editor.onCompositionEnd({ data: '组合词', isComposing: false });
  lateResult({ results: [[{ transcript: '确认后迟到' }]] });
  assert.equal(first.aborts, 1);
  assert.equal(draft(), edited);

  assert.equal(voice.start(), true);
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '旧听写重复' }]] });
  lateEnd();
  lateError({ error: 'not-allowed' });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  second.result(0, { transcript: '继续听写', isFinal: true });
  assert.deepEqual(writes, [spoken, edited + ' 继续听写']);
  assert.equal(draft(), edited + ' 继续听写');
});

const pickerScript = selectScript(appScript, [
  'draftKey', 'pickerSource', 'creationProjects', 'newChatProject', 'creationRequest', 'requestedCreationProject',
  'projectQuery', 'creationLoading', 'creationError', 'returnToSearch', 'usageOpen', 'selectedThread', 'turns',
  'historyCursor', 'changedFileCount', 'error', 'composerMenu', 'chatMenu', 'delegationOpen', 'contextOpen',
  'interactions', 'interactionState', 'notice',
], ['catalogMetadata', 'chooseCreationSource', 'startNewChat', 'clearConversation', 'restoreComposerFocus'], ['watch(projectPickerOpen,']);
const pickerAfterClose = app.match(/<NativeSheet :open="projectPickerOpen"[^>]*@after-close="newChat && (\w+)\(\)"/)[1];

function newChatFixture(t) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const page = {
    computed, ref, shallowRef, watch, nextTick, AbortController, splitDraftContext, composeDraftContext,
    view: ref('chat'), navigationOpen: ref(false), newChat: ref(true), selectedId: ref(''), selectedProjectId: ref('P'),
    creationSource: ref('A'), projectPickerOpen: ref(false), capabilities: ref({ create: true }),
    drafts: reactive({ 'new:P': '原稿' }), connectionError: ref(''), composer: ref(),
    request: async () => ({ projects: [{ projectId: 'P' }, { projectId: 'Q' }] }),
    conversationHistory: { reset() {} }, updateAddress() {}, resizeComposer() {},
  };
  const state = scope.run(() => vm.runInNewContext(
    pickerScript + '\n' + draftSource + '\n({ draftKey, draftText, pickerSource, notice })', page));
  const speech = fixture(t, state.draftText, state.draftKey);
  page.voice = speech.voice;
  const focus = t.mock.fn(() => speech.voice[focusHandler]());
  page.composer.value = { focus };
  return { page, focus, ...state, ...speech };
}

test('同项目预选来源取消或撤权时保留听写，确认切换在回焦前隔离同键新稿', async t => {
  for (const action of ['cancel', 'confirm', 'restore']) {
    const confirm = action !== 'cancel';
    const { page, focus, voice, instances, writes, draftKey, draftText, pickerSource, notice } = newChatFixture(t);
    voice.start();
    const first = instances[0];
    first.onstart();
    first.result(0, { transcript: '片段' });
    const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
    page.startNewChat();
    await nextTick();
    assert.equal(page.projectPickerOpen.value, true);
    assert.equal(pickerSource.value, 'A');
    await page.chooseCreationSource('B');
    assert.equal(pickerSource.value, 'B');
    assert.equal(page.creationSource.value, 'A');
    assert.equal(voice.phase.value, 'listening');
    assert.equal(draftKey.value, 'new:P');

    if (action === 'restore') {
      page.catalogMetadata(undefined, { create: false });
      page.startNewChat('P');
      assert.match(notice.value, /桌面新建聊天/);
      assert.equal(page.projectPickerOpen.value, true);
      assert.equal(page.creationSource.value, 'A');
      assert.equal(draftKey.value, 'new:P');
      assert.equal(draftText.value, '原稿 片段');
      assert.equal(voice.phase.value, 'listening');
      assert.equal(first.aborts, 0);
      page.catalogMetadata(undefined, { create: true });
    }
    if (confirm) page.startNewChat('P');
    else page.projectPickerOpen.value = false;
    assert.equal(page.projectPickerOpen.value, false);
    assert.equal(page.creationSource.value, confirm ? 'B' : 'A');
    assert.equal(draftKey.value, 'new:P');
    assert.equal(draftText.value, '原稿 片段');
    assert.equal(notice.value, '');
    assert.equal(focus.mock.callCount(), 0);
    assert.equal(first.aborts, confirm ? 1 : 0);
    if (confirm) {
      draftText.value = '同键新稿';
      lateResult({ results: [[{ transcript: '回焦前迟到' }]] });
      assert.equal(draftText.value, '同键新稿');
    } else {
      first.result(0, { transcript: '补全' });
      assert.equal(draftText.value, '原稿 补全');
    }

    page[pickerAfterClose]();
    assert.equal(focus.mock.callCount(), 1);
    assert.equal(first.aborts, 1);
    lateResult({ results: [[{ transcript: '回焦后迟到' }]] });
    lateError({ error: 'network' });
    lateEnd();
    assert.equal(voice.busy.value, false);
    assert.equal(voice.error.value, '');
    assert.equal(draftText.value, confirm ? '同键新稿' : '原稿 补全');
    assert.deepEqual(writes, confirm ? ['原稿 片段'] : ['原稿 片段', '原稿 补全']);
  }
});

test('新建聊天跨项目再返回原项目，旧听写不能借恢复的草稿键覆盖正文', async t => {
  const { page, voice, instances, writes, draftKey, draftText } = newChatFixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  page.startNewChat();
  await page.chooseCreationSource('B');
  page.startNewChat('Q');
  assert.equal(first.aborts, 1);
  assert.equal(draftKey.value, 'new:Q');
  page[pickerAfterClose]();
  draftText.value = 'Q 的正文';
  lateResult({ results: [[{ transcript: 'P 迟到' }]] });
  assert.equal(draftText.value, 'Q 的正文');

  page.startNewChat();
  await page.chooseCreationSource('A');
  page.startNewChat('P');
  assert.equal(draftKey.value, 'new:P');
  assert.equal(draftText.value, '原稿');
  page[pickerAfterClose]();
  assert.equal(voice.start(), true);
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '返回 P 后迟到' }]] });
  lateError({ error: 'network' });
  lateEnd();
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  second.result(0, { transcript: '新听写', isFinal: true });
  second.onend();
  assert.deepEqual(writes, ['原稿 新听写']);
  assert.equal(draftText.value, '原稿 新听写');
  assert.equal(page.drafts['new:Q'], 'Q 的正文');
});

const pendingScript = setupScript(readFileSync(new URL('../../apps/mobile/src/features/conversation/PendingInteractions.vue', import.meta.url), 'utf8'));

test('切换聊天后旧回焦不打断新听写，手动编辑和返回原聊天不受迟到结果影响', async t => {
  const { voice, instances, writes, draft, setDraft, setContext, draftKey } = contextFixture(t, 'A 初始草稿');
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: 'A 语音', isFinal: true });
  const lateResult = first.onresult;
  const lateEnd = first.onend;
  const lateError = first.onerror;

  // A 的问题已解决，排队的回焦执行前切换到 B。
  const restore = t.mock.fn(() => voice[focusHandler]());
  vm.runInNewContext(selectScript(pendingScript, [], ['returnFocus']) + '\nreturnFocus()', {
    nextTick, returnToEditor: restore, props: { get threadId() { return draftKey.value; } }, panel: ref(), active: ref(),
  });
  setContext('chat-b');
  voice.clear();
  setDraft('B 用户输入');
  assert.equal(voice.start(), true);
  const other = instances[1];
  other.onstart();
  await nextTick();
  assert.equal(restore.mock.callCount(), 0);
  assert.equal(voice.phase.value, 'listening');
  other.result(0, { transcript: '补充', isFinal: false });
  const lateOtherResult = other.onresult;
  voice[beforeInputHandler]();
  setDraft(draft() + '，手动编辑');
  lateOtherResult({ results: [[{ transcript: 'B 迟到终稿' }]] });
  assert.equal(other.aborts, 1);
  assert.equal(draft(), 'B 用户输入 补充，手动编辑');

  setContext('chat-a');
  voice.clear();
  assert.equal(draft(), 'A 初始草稿 A 语音');
  setDraft('A 返回后的新输入');
  lateResult({ results: [[{ transcript: 'A 迟到重复' }]] });
  lateEnd();
  lateError({ error: 'not-allowed' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 返回后的新输入');

  voice.start();
  instances[2].onstart();
  lateResult({ results: [[{ transcript: '旧会话再次重复' }]] });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(draft(), 'A 返回后的新输入');
  assert.deepEqual(writes, ['A 初始草稿 A 语音', 'B 用户输入 补充']);
});

const [, showImageError, imageMessage] = app.match(/<p v-if="([^"]+)" class="image-upload-error"[^>]*>\s*\{\{([^}]+)\}\}\s*<\/p>/);
const noticeSource = selectScript(appScript, ['voiceNotice'], []) + `
  ({ notice: voiceNotice, imageNotice: () => (${showImageError}) ? (${imageMessage}) : '' })`;

test('问题展开中止旧听写，收起回焦保留独立的语音和附件错误', async t => {
  const panelScript = selectScript(pendingScript,
    ['entry', 'draft', 'visibleRequests', 'active', 'checking', 'minimized', 'inactive', 'returnToEditor', 'panel', 'responseBody', 'replying', 'requestPicker'],
    ['expand', 'canRefocusRequest', 'minimize', 'returnFocus', 'selectRequest'],
    ['watch([active, () => replies.threadId]', 'watch([active, minimized,']);
  const expansionWatch = selectScript(appScript, [], [], ['watch(() => interactionState.value.expanded,', 'watch([draftKey, draftText,']);
  assert.match(app, /<PendingInteractions\b[^>]*@state="interactionState = \$event"/);

  const draftKey = ref('chat-a');
  const draftText = ref('A 初始草稿');
  const { voice, instances, writes, draft } = fixture(t, draftText, draftKey);
  const scope = effectScope();
  t.after(() => scope.stop());
  const interactionState = ref({ expanded: false, pending: false });
  const attachments = { error: ref('图片过大') };
  const resizeComposer = t.mock.fn();
  const bindings = { computed, watch, nextTick, voice, interactionState, composerMenu: ref(true), attachments, imageErrors: false,
    draftKey, draftText, view: ref('chat'), resizeComposer };
  const { notice, imageNotice } = scope.run(() => vm.runInNewContext(expansionWatch + '\n' + noticeSource, bindings));
  const replies = reactive(new InteractionReplyState());
  replies.sync('chat-a', ['first', 'second'].map(id => ({
    id, turnId: 'turn', kind: 'questions', title: '问题', message: '', replySupported: true,
    questions: [{ id, header: '', question: '补充要求？', secret: false, options: [] }],
  })), true, true);
  const restore = t.mock.fn(() => voice[focusHandler]());
  const reopen = t.mock.fn();
  let editing = false;
  const { expand, minimize, selectRequest, panel: panelRef } = scope.run(() => vm.runInNewContext(panelScript + '\n({ expand, minimize, selectRequest, panel })', {
    ref, computed, watch, nextTick, replies, reopen: ref({ focus: reopen }),
    props: { threadId: 'chat-a', composer: { captureFocus: () => editing ? restore : undefined } },
    emit(event, state) { if (event === 'state') interactionState.value = state; },
  }));

  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '已听写' });
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  await expand();
  assert.equal(interactionState.value.expanded, true);
  assert.equal(first.aborts, 1);
  assert.equal(notice.value, '');
  assert.equal(imageNotice(), '图片过大');
  await nextTick();
  resizeComposer.mock.resetCalls();
  minimize();
  lateResult({ results: [[{ transcript: '收起时迟到' }]] });
  lateError({ error: 'network' });
  await nextTick();
  await nextTick();
  assert.equal(interactionState.value.expanded, false);
  assert.equal(resizeComposer.mock.callCount(), 1, '收起问题恢复普通输入时只测高一次');
  assert.equal(reopen.mock.callCount(), 1);
  assert.equal(restore.mock.callCount(), 0);
  assert.equal(notice.value, '');

  // 桌面问题展开时主输入区仍可操作，收起时归还先前捕获的编辑焦点。
  editing = true;
  await expand();
  editing = false;
  assert.equal(voice.start(), true);
  instances[1].onstart();
  await selectRequest({ target: { value: 'second' } });
  assert.equal(replies.active.id, 'second');
  assert.equal(interactionState.value.expanded, true);
  assert.equal(voice.phase.value, 'listening');
  assert.equal(instances[1].aborts, 0);
  instances[1].onerror({ error: 'not-allowed' });
  const permission = notice.value;
  assert.match(permission, /未获允许/);
  minimize();
  lateEnd();
  await nextTick();
  assert.equal(restore.mock.callCount(), 1);
  lateResult({ results: [[{ transcript: '回焦后迟到' }]] });
  lateError({ error: 'network' });
  assert.equal(notice.value, permission);
  assert.equal(imageNotice(), '图片过大');
  attachments.error.value = '';
  assert.equal(notice.value, permission);
  attachments.error.value = '图片格式错误';
  editing = true;
  await expand();
  editing = false;
  assert.equal(notice.value, '');
  assert.equal(voice.start(), true);
  instances[2].onstart();
  const queueEditor = {};
  const panelDocument = { body: {}, activeElement: queueEditor };
  const section = {
    ownerDocument: panelDocument,
    contains: node => node === section,
    focus() { panelDocument.activeElement = section; },
  };
  panelRef.value = section;
  minimize();
  assert.equal(instances[2].aborts, 0);
  await nextTick();
  assert.equal(panelDocument.activeElement, queueEditor);
  assert.equal(restore.mock.callCount(), 1);
  assert.equal(instances[2].aborts, 0);
  assert.equal(voice.phase.value, 'listening');
  instances[2].result(0, { transcript: '队列中听写' });
  instances[2].result(0, { transcript: '队列中听写' });
  assert.deepEqual(writes, ['A 初始草稿 已听写', 'A 初始草稿 已听写 队列中听写']);
  assert.equal(imageNotice(), '图片格式错误');

  voice.stop();
  instances[2].onend();
  editing = true;
  await expand();
  editing = false;
  assert.equal(voice.start(), true);
  instances[3].onstart();
  const { onresult: lateReopenResult, onerror: lateReopenError, onend: lateReopenEnd } = instances[3];
  panelDocument.activeElement = panelDocument.body;
  minimize();
  await nextTick();
  assert.equal(restore.mock.callCount(), 2);
  assert.equal(instances[3].aborts, 1);
  editing = true;
  await expand();
  editing = false;
  assert.equal(voice.start(), true);
  const reopened = instances[4];
  reopened.onstart();
  lateReopenResult({ results: [[{ transcript: '问题重开后的旧结果' }]] });
  lateReopenError({ error: 'network' });
  lateReopenEnd();
  assert.equal(voice.phase.value, 'listening');
  assert.match(notice.value, /正在听/);
  reopened.result(0, { transcript: '问题重开后的新听写' });
  reopened.result(0, { transcript: '问题重开后的新听写' });

  // 听写时选图提示优先。结束后清除选图提示，回焦仍应保留上传失败的提示。
  bindings.imageErrors = true;
  assert.equal(imageNotice(), '图片格式错误');
  const { onresult: afterEndResult, onerror: afterEndError } = reopened;
  voice.stop();
  reopened.onend();
  assert.equal(notice.value, '');
  attachments.error.value = '';
  const uploadNotice = imageNotice();
  assert.match(uploadNotice, /重试或移除/);
  panelDocument.activeElement = panelDocument.body;
  minimize();
  await nextTick();
  assert.equal(restore.mock.callCount(), 3);
  assert.equal(reopened.aborts, 0);
  afterEndResult({ results: [[{ transcript: '回焦后迟到的补全' }]] });
  afterEndError({ error: 'network' });
  assert.equal(notice.value, '');
  assert.equal(imageNotice(), uploadNotice);
  bindings.imageErrors = false;
  assert.equal(imageNotice(), '');
  assert.deepEqual(writes, [
    'A 初始草稿 已听写',
    'A 初始草稿 已听写 队列中听写',
    'A 初始草稿 已听写 队列中听写 问题重开后的新听写',
  ]);
  assert.equal(draft(), 'A 初始草稿 已听写 队列中听写 问题重开后的新听写');
});

test('关闭语音提示后回焦的麦克风和加号忽略重复 Enter，松开再按仍可操作', t => {
  const { voice, instances } = fixture(t);
  const source = selectScript(appScript, ['composerMenu', 'chatMenu', 'voiceButtonLabel'], ['toggleVoice', 'toggleComposerMenu']);
  const page = proxyRefs(vm.runInNewContext(
    source + '\n({ composerMenu, toggleComposerMenu, voice, voiceButtonLabel, toggleVoice, voiceInMenu: false, sending: false })',
    { ref, computed, voice, composer: ref(), document: { body: {} } },
  ));
  function button(name) {
    const tag = app.match(new RegExp('<button\\b[^>]*ref="' + name + '"[^>]*>'))[0];
    return compile(tag + '</button>')(page, []).props;
  }
  function enter(control, repeat) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
    control.onKeydown(event);
    // 模拟原生按钮在 Enter 未被拦截时触发的点击。
    if (!event.defaultPrevented) control.onClick(Object.assign(new Event('click'), { detail: 0 }));
  }

  const plus = button('composerPlus');
  enter(plus, true);
  assert.equal(page.composerMenu, false);
  enter(plus, false);
  assert.equal(page.composerMenu, true);
  plus.onClick(Object.assign(new Event('click'), { detail: 1 }));
  assert.equal(page.composerMenu, false);

  const microphone = button('voiceButton');
  enter(microphone, true);
  assert.equal(instances.length, 0);
  enter(microphone, false);
  enter(microphone, true);
  assert.equal(voice.phase.value, 'starting');
  instances[0].onstart();
  enter(microphone, true);
  assert.equal(instances[0].stopped, false);
  enter(microphone, false);
  enter(microphone, true);
  assert.equal(voice.phase.value, 'stopping');
  instances[0].onend();
  assert.equal(voice.phase.value, 'idle');
  assert.equal(instances.length, 1);
});

test('桌面窄栏菜单启动听写，工具栏变宽再变窄时各阶段只保留一个语音入口', async t => {
  const { voice, instances } = fixture(t);
  const controls = app.match(/<button\b[^>]*@click="[^"]*toggleVoice[^"]*"[^>]*>/g);
  assert.equal(controls.length, 2);
  const button = controls.find(tag => tag.includes('class="voice-button '));
  const item = controls.find(tag => tag.includes('role="menuitem"'));
  assert.match(button, /v-if="!voiceInMenu"/);
  assert.match(item, /v-if="voiceInMenu"/);
  for (const control of controls) assert.match(control, /:disabled="sending"/);
  const menuClick = item.match(/@click="([^"]+)"/)[1];
  const buttonClick = button.match(/@click="(\w+)"/)[1];
  const label = button.match(/:aria-label="(\w+)"/)[1];

  const source = selectScript(appScript, [
    'toolbar', 'narrowTools', 'composerMenu', 'voiceInMenu', 'voiceButtonLabel',
  ], ['toggleVoice'], ['watch(toolbar,']);
  const scope = effectScope();
  t.after(() => scope.stop());
  let resize;
  class ResizeObserver {
    constructor(notify) { resize = width => notify([{ contentRect: { width } }]); }
    observe() {}
    disconnect() {}
  }
  const page = proxyRefs(scope.run(() => vm.runInNewContext(
    source + '\n({ toolbar, narrowTools, composerMenu, voiceInMenu, voiceButtonLabel, toggleVoice })',
    { ref, computed, watch, ResizeObserver, props: { desktopWorkspace: true }, voice, composer: ref() },
  )));
  page.toolbar = {};
  await nextTick();
  resize(360);
  assert.equal(page.voiceInMenu, true);
  page.composerMenu = true;
  resize(420);
  assert.equal(page.narrowTools, false);
  assert.equal(page.voiceInMenu, true);
  resize(360);
  // 菜单点击表达式按 Vue 模板的 ref 自动解包规则执行。
  vm.runInNewContext(menuClick, page);
  assert.equal(page.composerMenu, false);

  function checkButton(expected) {
    for (const [width, narrow] of [[360, true], [420, false], [360, true]]) {
      resize(width);
      assert.equal(page.narrowTools, narrow);
      assert.equal(page.voiceInMenu, false);
      assert.equal(page[label], expected);
    }
  }
  checkButton('取消语音启动');
  instances[0].onstart();
  checkButton('结束语音输入');
  page[buttonClick]();
  checkButton('取消语音等待');
  instances[0].onend();
  assert.equal(page.voiceInMenu, true);
  resize(420);
  assert.equal(page.voiceInMenu, false);
  assert.equal(instances.length, 1);
});

test('主动结束等待中隐藏页面，回前台编辑不受迟到结果和超时影响', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 只复用主页面的可见性回调和事件注册，连接重试用模拟函数替代。
  const visibility = app.match(/^function onPageVisibility\(\) \{[\s\S]*?^\}/m)[0];
  const listeners = app.match(/^[ \t]*(?:document|window)\.addEventListener\('(?:visibilitychange|pagehide|pageshow)', .+\);/gm);

  for (const [hide, show] of [['visibilitychange', 'visibilitychange'], ['pagehide', 'pageshow']]) {
    const { voice, instances, writes, draft, setDraft } = fixture(t);
    const document = new EventTarget();
    const window = new EventTarget();
    const retryDesktopConnection = t.mock.fn();
    vm.runInNewContext([visibility, ...listeners].join('\n'), {
      document, window, voice, retryDesktopConnection, operationCheck: undefined, previewRefresh: { value: 0 },
    });
    const target = hide === 'pagehide' ? window : document;
    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '已有片段', isFinal: false });
    voice.stop();
    assert.equal(recognition.stopped, true);
    assert.equal(voice.phase.value, 'stopping');
    const { onresult: lateResult, onerror: lateError, onend: lateEnd } = recognition;
    const spoken = 'A 初始草稿 已有片段';

    document.hidden = hide === 'visibilitychange';
    target.dispatchEvent(new Event(hide));
    assert.equal(voice.busy.value, false, hide);
    assert.equal(recognition.aborts, 1, hide);
    lateResult({ results: [[{ transcript: '后台补全' }]] });
    assert.equal(draft(), spoken);

    document.hidden = false;
    target.dispatchEvent(new Event(show));
    assert.equal(retryDesktopConnection.mock.callCount(), 1, show);
    assert.equal(instances.length, 1);
    setDraft(draft() + '，回来继续写');
    lateResult({ results: [[{ transcript: '前台补全' }]] });
    lateError({ error: 'network' });
    lateEnd();
    t.mock.timers.tick(5_001);
    assert.equal(voice.busy.value, false);
    assert.equal(voice.error.value, '');
    assert.equal(draft(), spoken + '，回来继续写');
    assert.deepEqual(writes, [spoken]);
  }
});

test('旧回调不干扰新听写的停止计时，结束超时后回焦和关闭语音提示保留附件错误', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances, writes, draft } = fixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '第一段', isFinal: true });
  const lateResult = first.onresult;
  const lateError = first.onerror;
  const lateEnd = first.onend;
  first.onend();
  assert.equal(voice.busy.value, false);

  assert.equal(voice.start(), true);
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '旧终态结果' }]] });
  lateError({ error: 'network' });
  lateEnd();
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 初始草稿 第一段');
  assert.deepEqual(writes, ['A 初始草稿 第一段']);

  second.result(0, { transcript: '第二段', isFinal: true });
  assert.equal(draft(), 'A 初始草稿 第一段 第二段');
  voice.stop();
  t.mock.timers.tick(4_999);
  lateEnd();
  lateError({ error: 'not-allowed' });
  lateResult({ results: [[{ transcript: '旧会话补全' }]] });
  assert.equal(voice.phase.value, 'stopping');
  t.mock.timers.tick(1);
  assert.equal(voice.busy.value, false);
  const timeoutNotice = voice.error.value;
  assert.match(timeoutNotice, /结束确认超时/);

  const [, canDismiss, dismiss] = app.match(/<button v-if="([^"]+)"[^>]*class="voice-dismiss"[^>]*@click="([^"]+)"/);
  const bindings = { computed, voice, attachments: { error: ref('图片格式错误') }, imageErrors: false };
  const { notice, imageNotice } = vm.runInNewContext(noticeSource, bindings);
  voice[focusHandler]();
  assert.equal(notice.value, timeoutNotice);
  assert.ok(vm.runInNewContext(canDismiss, bindings));
  assert.equal(imageNotice(), '图片格式错误');
  const close = new EventTarget();
  const document = { activeElement: close };
  const focused = [];
  const microphone = { focus: options => focused.push(['麦克风', options.preventScroll]) };
  const plus = { focus: options => focused.push(['加号', options.preventScroll]) };
  const voiceButton = { value: microphone };
  assert.match(app, /<button[^>]*ref="voiceButton"[^>]*class="voice-button /);
  const onDismiss = vm.runInNewContext(selectScript(appScript, [], [dismiss]) + '\n' + dismiss, {
    ...bindings, document, voiceButton, composerPlus: { value: plus },
  });
  close.addEventListener('click', onDismiss);

  function dismissNotice(detail) {
    voice.error.value = timeoutNotice;
    close.dispatchEvent(Object.assign(new Event('click'), { detail }));
    assert.equal(notice.value, '');
    assert.equal(imageNotice(), '图片格式错误');
  }
  dismissNotice(0);
  voiceButton.value = undefined;
  dismissNotice(0);
  voiceButton.value = { ...microphone, disabled: true };
  dismissNotice(0);
  assert.deepEqual(focused, [['麦克风', true], ['加号', true], ['加号', true]]);

  voiceButton.value = microphone;
  dismissNotice(1);
  document.activeElement = plus;
  dismissNotice(0);
  assert.equal(focused.length, 3, '触控或已主动移焦时不抢焦点');
  assert.equal(instances.length, 2);
  assert.equal(first.aborts, 0);
  assert.equal(second.aborts, 1);
  assert.equal(draft(), 'A 初始草稿 第一段 第二段');
  assert.deepEqual(writes, ['A 初始草稿 第一段', 'A 初始草稿 第一段 第二段']);
});

test('停止等待中切换聊天、卸载或收到结束确认，释放计时与监听并保留临时稿', t => {
  const timers = trackTransitionTimers(t);
  for (const action of ['切换聊天', '卸载', '结束确认']) {
    const { voice, instances, writes, draft, setContext, dispose } = contextFixture(t, 'A 初始草稿');
    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '临时文字', isFinal: false });
    voice.stop();
    const { onresult: lateResult, onerror: lateError, onend: lateEnd } = recognition;
    assert.deepEqual([...timers.values()], [5_000], action);

    if (action === '切换聊天') {
      setContext('chat-b');
      voice.clear();
    } else if (action === '卸载') dispose();
    else recognition.onend();

    assert.equal(timers.size, 0, action);
    assert.equal(recognition.onstart, null, action);
    assert.equal(recognition.onresult, null, action);
    assert.equal(recognition.onerror, null, action);
    assert.equal(recognition.onend, null, action);
    lateResult({ results: [[{ transcript: '迟到终稿' }]] });
    lateError({ error: 'network' });
    lateEnd();
    assert.equal(timers.size, 0, action);
    assert.equal(recognition.aborts, action === '结束确认' ? 0 : 1, action);
    assert.equal(voice.phase.value, 'idle', action);
    assert.equal(voice.error.value, '', action);
    if (action === '切换聊天') {
      assert.equal(draft(), '', action);
      setContext('chat-a');
    }
    assert.equal(draft(), 'A 初始草稿 临时文字', action);
    assert.deepEqual(writes, ['A 初始草稿 临时文字'], action);
  }
});

test('停止中权限失败清除计时，旧回调不重复写稿或取消重试的启动计时', t => {
  const timers = trackTransitionTimers(t);
  const { voice, instances, writes, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '已录入内容', isFinal: true });
  const { onend: lateEnd, onresult: lateResult, onerror: lateError } = recognition;
  voice.stop();
  assert.equal(voice.phase.value, 'stopping');
  assert.deepEqual([...timers.values()], [5_000]);
  recognition.onerror({ error: 'not-allowed' });
  assert.equal(timers.size, 0);
  assert.equal(recognition.aborts, 1);
  assert.equal(voice.busy.value, false);
  assert.match(voice.error.value, /麦克风|语音识别/);
  assert.equal(draft(), 'A 初始草稿 已录入内容');
  assert.equal(recognition.onstart, null);
  assert.equal(recognition.onresult, null);
  assert.equal(recognition.onerror, null);
  assert.equal(recognition.onend, null);
  lateResult({ results: [[{ transcript: '迟到内容' }]] });
  lateEnd();
  assert.equal(voice.busy.value, false);
  assert.match(voice.error.value, /未获允许/);
  assert.equal(draft(), 'A 初始草稿 已录入内容');
  assert.deepEqual(writes, ['A 初始草稿 已录入内容']);

  assert.equal(voice.start(), true);
  const second = instances[1];
  const [startTimer] = timers.keys();
  lateError({ error: 'network' });
  lateResult({ results: [[{ transcript: '重试后迟到' }]] });
  lateEnd();
  assert.equal(voice.phase.value, 'starting');
  assert.equal(voice.error.value, '');
  assert.deepEqual([...timers], [[startTimer, 15_000]]);
  assert.equal(recognition.aborts, 1);
  assert.deepEqual(writes, ['A 初始草稿 已录入内容']);

  second.result(0, { transcript: '继续', isFinal: false });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(timers.size, 0);
  second.result(0, { transcript: '继续', isFinal: true });
  second.onend();
  assert.equal(second.aborts, 0);
  assert.equal(voice.busy.value, false);
  assert.equal(draft(), 'A 初始草稿 已录入内容 继续');
  assert.deepEqual(writes, ['A 初始草稿 已录入内容', 'A 初始草稿 已录入内容 继续']);
});
