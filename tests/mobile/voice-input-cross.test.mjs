import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import { computed, effectScope, nextTick, reactive, ref, shallowRef, watch } from 'vue';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';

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
  t.after(() => scope.stop());
  return {
    voice,
    instances,
    writes,
    draft: () => draft.value,
    setDraft: value => { draft.value = value; },
    setContext: value => { context.value = value; },
  };
}

function setupScript(component) {
  const script = component.split('<script setup lang="ts">')[1].split('</script>')[0];
  return ts.createSourceFile('setup.ts', script, ts.ScriptTarget.Latest, true);
}

const appScript = setupScript(app);
const focusHandler = app.match(/<PlainTextInput\b[^>]*ref="composer"[^>]*@focus="voice\.(\w+)"/)[1];

function selectScript(ast, declarations, methods, watchers = []) {
  return stripTypeScriptTypes(ast.statements.filter(node => {
    if (ts.isFunctionDeclaration(node)) return methods.includes(node.name?.text);
    if (ts.isExpressionStatement(node)) return watchers.some(start => node.getText(ast).startsWith(start));
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => declarations.includes(entry.name.getText(ast)));
  }).map(node => node.getText(ast)).join('\n'));
}

// 只模拟旧发送的确认时机，草稿引用、编辑标记和清稿条件沿用页面实现。
const draftSource = selectScript(appScript, ['draft', 'draftParts', 'draftText', 'draftEdits'], ['markDraftEdited', 'captureDraft', 'clearSubmittedDraft']);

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

test('仅收到 input 时先更新草稿再取消语音，迟到回调不能覆盖手动输入', t => {
  const { voice, instances, writes, draft, setDraft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '语音片段', isFinal: false });
  const lateResult = recognition.onresult;
  const lateEnd = recognition.onend;
  const lateError = recognition.onerror;
  setDraft(draft() + '手动输入');
  voice.clear();
  lateResult({ results: [[{ transcript: '迟到语音' }]] });
  lateEnd();
  lateError({ error: 'network' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 初始草稿 语音片段手动输入');
  assert.deepEqual(writes, ['A 初始草稿 语音片段']);
  assert.equal(recognition.aborts, 1);
});

test('组合输入开始先取消语音，迟到回调不能改写组合中的草稿或打断下一次听写', t => {
  const { voice, instances, writes, draft, setDraft } = fixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '语音片段', isFinal: false });
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  const spoken = 'A 初始草稿 语音片段';

  voice.clear(); // compositionstart 先取消，此时输入框尚未提交候选词。
  assert.equal(first.aborts, 1);
  assert.equal(voice.busy.value, false);
  lateResult({ results: [[{ transcript: '迟到补全' }]] });
  assert.equal(draft(), spoken);
  voice.clear(); // beforeinput
  lateError({ error: 'network' });
  lateEnd();
  assert.equal(voice.error.value, '');
  assert.deepEqual(writes, [spoken]);

  // compositionend 先更新 v-model，再由 input 通知主页面。
  const edited = spoken + '组合词';
  setDraft(edited);
  voice.clear();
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

test('同项目预选来源后取消仅在回焦时中止听写，确认换来源则在回焦前隔离同键新稿', async t => {
  const picker = selectScript(appScript, [
    'draftKey', 'pickerSource', 'creationProjects', 'newChatProject', 'creationRequest', 'requestedCreationProject',
    'projectQuery', 'creationLoading', 'creationError', 'returnToSearch', 'usageOpen', 'selectedThread', 'turns',
    'historyCursor', 'changedFileCount', 'error', 'composerMenu', 'chatMenu', 'delegationOpen', 'contextOpen',
    'interactions', 'interactionState', 'notice',
  ], ['chooseCreationSource', 'startNewChat', 'clearConversation', 'restoreComposerFocus'], ['watch(projectPickerOpen,']);
  const afterClose = app.match(/<NativeSheet :open="projectPickerOpen"[^>]*@after-close="newChat && (\w+)\(\)"/)[1];

  for (const confirm of [false, true]) {
    const scope = effectScope();
    t.after(() => scope.stop());
    const page = {
      computed, ref, shallowRef, watch, nextTick, AbortController, splitDraftContext, composeDraftContext,
      view: ref('chat'), navigationOpen: ref(false), newChat: ref(true), selectedId: ref(''), selectedProjectId: ref('P'),
      creationSource: ref('A'), projectPickerOpen: ref(true), capabilities: ref({ create: true }),
      drafts: reactive({ 'new:P': '原稿' }), connectionError: ref(''), composer: ref(),
      request: async () => ({ projects: [{ projectId: 'P' }] }),
      conversationHistory: { reset() {} }, updateAddress() {}, resizeComposer() {},
    };
    const { draftKey, draftText, pickerSource } = scope.run(() => vm.runInNewContext(
      picker + '\n' + draftSource + '\n({ draftKey, draftText, pickerSource })', page));
    const { voice, instances, writes } = fixture(t, draftText, draftKey);
    page.voice = voice;
    const focus = t.mock.fn(() => voice[focusHandler]());
    page.composer.value = { focus };
    voice.start();
    const first = instances[0];
    first.onstart();
    first.result(0, { transcript: '片段' });
    const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
    await page.chooseCreationSource('B');
    assert.equal(pickerSource.value, 'B');
    assert.equal(page.creationSource.value, 'A');
    assert.equal(voice.phase.value, 'listening');
    assert.equal(draftKey.value, 'new:P');

    if (confirm) page.startNewChat('P');
    else page.projectPickerOpen.value = false;
    assert.equal(page.projectPickerOpen.value, false);
    assert.equal(page.creationSource.value, confirm ? 'B' : 'A');
    assert.equal(draftKey.value, 'new:P');
    assert.equal(draftText.value, '原稿 片段');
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

    page[afterClose]();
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

test('切换到另一草稿再回原聊天时，旧会话回调不能重复插入', t => {
  const { voice, instances, draft, setDraft, setContext } = fixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: 'A 语音', isFinal: true });
  const lateResult = first.onresult;
  const lateEnd = first.onend;
  const lateError = first.onerror;

  setContext('chat-b');
  voice.clear();
  setDraft('B 用户输入');
  setContext('chat-a');
  voice.clear();
  setDraft('A 返回后的新输入');
  lateResult({ results: [[{ transcript: 'A 迟到重复' }]] });
  lateEnd();
  lateError({ error: 'not-allowed' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 返回后的新输入');

  voice.start();
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '旧会话再次重复' }]] });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(draft(), 'A 返回后的新输入');
});

test('问题展开中止旧听写，收起回焦保留独立的语音和附件错误', async t => {
  const panel = readFileSync(new URL('../../apps/mobile/src/features/conversation/PendingInteractions.vue', import.meta.url), 'utf8');
  const panelScript = selectScript(setupScript(panel),
    ['minimized', 'inactive', 'returnToEditor', 'panel', 'responseBody', 'replying'],
    ['expand', 'canRefocusRequest', 'minimize', 'returnFocus'], ['watch([active, minimized,']);
  const page = selectScript(appScript, ['voiceNotice'], [], ['watch(() => interactionState.value.expanded,']);
  const imageAlert = app.match(/<p v-if="([^"]+)" class="image-upload-error"/)[1];
  assert.match(app, /<PendingInteractions\b[^>]*@state="interactionState = \$event"/);

  const { voice, instances, writes, draft } = fixture(t);
  const scope = effectScope();
  t.after(() => scope.stop());
  const interactionState = ref({ expanded: false, pending: false });
  const attachments = { error: ref('图片上传失败') };
  const bindings = { computed, watch, nextTick, voice, interactionState, composerMenu: ref(true), attachments, imageErrors: false, resizeComposer() {} };
  const notice = scope.run(() => vm.runInNewContext(page + '\nvoiceNotice', bindings));
  const answer = ref({ requestKey: 'q', minimized: true });
  const restore = t.mock.fn(() => voice[focusHandler]());
  const reopen = t.mock.fn();
  let editing = false;
  const { expand, minimize } = scope.run(() => vm.runInNewContext(panelScript + '\n({ expand, minimize })', {
    ref, computed, watch, nextTick, checking: ref(false), active: ref({ id: 'q', replySupported: true }),
    draft: answer, replies: { drafts: { q: answer.value } }, reopen: ref({ focus: reopen }),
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
  assert.equal(vm.runInNewContext(imageAlert, bindings), '图片上传失败');
  minimize();
  lateResult({ results: [[{ transcript: '收起时迟到' }]] });
  lateError({ error: 'network' });
  await nextTick();
  assert.equal(interactionState.value.expanded, false);
  assert.equal(reopen.mock.callCount(), 1);
  assert.equal(restore.mock.callCount(), 0);
  assert.equal(notice.value, '');

  // 桌面问题展开时主输入区仍可操作，收起时归还先前捕获的编辑焦点。
  editing = true;
  await expand();
  editing = false;
  assert.equal(voice.start(), true);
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
  assert.equal(vm.runInNewContext(imageAlert, bindings), '图片上传失败');
  attachments.error.value = '';
  assert.equal(notice.value, permission);
  assert.equal(draft(), 'A 初始草稿 已听写');
  assert.deepEqual(writes, ['A 初始草稿 已听写']);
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

test('自然结束后的旧回调不能改写新听写或取消、延长新一轮停止计时', t => {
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
  assert.match(voice.error.value, /结束确认超时/);
  assert.equal(first.aborts, 0);
  assert.equal(second.aborts, 1);
  assert.equal(draft(), 'A 初始草稿 第一段 第二段');
  assert.deepEqual(writes, ['A 初始草稿 第一段', 'A 初始草稿 第一段 第二段']);
});

test('停止中权限失败清除计时，旧回调不重复写稿或取消重试的启动计时', t => {
  // 超时回调本身会忽略旧会话，直接检查计时器是否已被清除。
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    timers.set(callback, delay);
    return callback;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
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
