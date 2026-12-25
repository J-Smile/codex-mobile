import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import { submissionFixture, emptyOperations } from '../fixtures/submission.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { computed, effectScope, isReactive, nextTick, reactive, ref, shallowRef, watch } from 'vue';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';
import { threadActive } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';
import { chatCreationRequestText } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { captureReadingPlace, restoreReadingPlace } from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';

// 直接编译页面的相关脚本与切换监听，验证真实接线，不另写一份历史或发送实现。
const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['mergeTurns', 'cancelHistory', 'reconcilePending', 'applySnapshot', 'applyUpdate', 'loadOlder', 'activateConversation', 'openProjects', 'send', 'sendMessage', 'resumeTurn', 'scrollBottom', 'onScroll', 'canReloadApp', 'prepareDeviceSwitch', 'preserveBeforeReload', 'submissionContext', 'submissionReason']);
const declarations = new Set(['turns', 'view', 'afterSearchClosed', 'historyRequest', 'historyGap', 'restoringFrame', 'bottomScroll', 'bottomScrollKey', 'visibleConnectionError', 'visibleError', 'directSubagentInputError', 'subagentInputRejected', 'retryMessages', 'pendingSends', 'sending', 'draftKey', 'draft', 'hasMessage', 'active', 'resumableTurn', 'composerAction', 'conversationHistory', 'firstTurnPending', 'createdThread', 'createdDrafts', 'sendDisabledReason']);
methods.add('captureDraft');
declarations.add('shouldQueue');
declarations.add('currentOperation');
methods.add('deferUntilSearchCloses');
declarations.add('arrivingTurns');
for (const name of ['visiblePending', 'pendingBubbles', 'sendingNativeText', 'currentMessageReceipt']) declarations.add(name);
methods.add('clearSubmittedDraft');
methods.add('delegate');
methods.add('readVisibleThread');
declarations.add('markingRead');
methods.add('captureHistoryAnchor');
methods.add('currentReadingPlace');
methods.add('restoreHistoryAnchor');
methods.add('releaseHistoryAnchor');
methods.add('beginReadingScroll');
methods.add('userScrolledBack');
methods.add('scrollPosition');
methods.add('jumpToLatest');
methods.add('locateMessage');
methods.add('returnToReading');
methods.add('clearReadingHit');
declarations.add('currentHit');
declarations.add('readingTurn');
declarations.add('returnPlace');
declarations.add('reviewTarget');
declarations.add('focusAfterReview');
declarations.add('chatPanel');
methods.add('markDraftEdited');
declarations.add('draftEdits');
declarations.add('historyAnchor');
declarations.add('readingTimer');
declarations.add('readingScroll');
declarations.add('followedScroll');
const selected = ast.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return methods.has(node.name?.text);
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.some(entry => declarations.has(entry.name.getText(ast)));
  return ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'watch'
    && ['selectedId', '[view, authenticated]', 'currentMessageReceipt'].includes(node.expression.arguments[0]?.getText(ast));
}).map(node => node.getText(ast)).join('\n');
const compiled = ts.transpileModule(selected, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, request, voice = { clear() {}, busy: ref(false) }, operations = emptyOperations) {
  const queueSnapshots = [];
  const streamResumptions = [];
  const readMarks = [];
  const state = {
    creationSource: ref('source'),
    capabilities: ref({ send: true, create: true, resume: true, interrupt: true, images: true, queue: true }), operationsReady: ref(true), unresolvedOperations: ref([]),
    modelSelection: ref({}), modelPicker: ref(), modelDrafts: reactive({}),
    authenticated: ref(true), selectedId: ref('child'), selectedProjectId: ref('project'),
    selectedThread: ref({ id: 'child', title: '子对话' }), threads: ref([]),
    historyCursor: ref(null), changedFileCount: ref(undefined), loadingHistory: ref(false), historyError: ref(''),
    drafts: reactive({ child: '未发送的草稿' }), draftImages: ref([]), stopping: ref(false), resuming: ref(false), streamStatus: ref('connected'), imagesUploading: ref(false), imageErrors: ref(false), queueState: ref(null),
    voice, composer: ref(null), showDisconnect: ref(false),
    pendingMessages: ref([]), interactions: ref([]), error: ref(''), connectionError: ref(''), catalogError: ref(''),
    newChat: ref(false), navigationOpen: ref(false), usageOpen: ref(false), usagePresented: ref(false), searchOpen: ref(false), returnToSearch: ref(false), searchAutofocus: ref(false), stickToBottom: ref(false), newOutput: ref(false),
    delegationOpen: ref(false), delegationError: ref(''), delegationSource: ref('未发送的草稿'), contextOpen: ref(false), sendMenu: ref(false), chatMenu: ref(false),
    composerMenu: ref(false), notice: ref(''),
    booting: ref(false), managementOpen: ref(false), settingsOpen: ref(false), updateSettingsOpen: ref(false), goalOpen: ref(false), modeBusy: ref(false),
    scanOpen: ref(false), filterOpen: ref(false), projectPickerOpen: ref(false), queueBusy: ref(false),
    queueLoading: ref(false), queueError: ref(''),
  };
  if (!globalThis.CSS) {
    globalThis.CSS = { escape: String };
    t.after(() => delete globalThis.CSS);
  }
  state.scroller = ref({
    scrollTop: 0, clientHeight: 600, clientWidth: 390, get scrollHeight() { return state.turns.value.length * 240; },
    getBoundingClientRect() { return { top: 0, bottom: this.clientHeight }; },
    querySelector(selector) { return this.querySelectorAll().find(turn => selector === `[data-history-turn="${turn.dataset.historyTurn}"]`); },
    querySelectorAll() {
      return state.turns.value.map(turn => {
        const getBoundingClientRect = () => {
          const top = state.turns.value.findIndex(entry => entry.id === turn.id) * 240 - this.scrollTop;
          return { top, bottom: top + 240, height: 240 };
        };
        const row = { dataset: { historyRow: turn.id + '-row' }, getBoundingClientRect, ownerDocument: {}, classList: { add() {}, remove() {} } };
        return { dataset: { historyTurn: turn.id }, getBoundingClientRect, querySelectorAll: () => [row],
          querySelector: selector => selector === `[data-history-row="${row.dataset.historyRow}"]` ? row : null };
      });
    },
  });
  const bindings = {
    threadActive,
    readRetryMessages: () => [], persistRetryMessages() {}, loadOperations: async () => {}, ApiError: class ApiError extends Error {},
    ...state, useCreatedThread, captureReadingPlace, restoreReadingPlace, knownThreads: state.threads, request, computed, reactive, ref, shallowRef, nextTick, watch, threadUrl, mergeStreamUpdate, props: {},
    requestAnimationFrame: callback => { void nextTick(callback); return 1; },
    composeDraftContext, splitDraftContext, chatCreationRequestText, closeDelegation: () => { state.delegationOpen.value = false; },
    location: { origin: 'https://example.test' },
    messageQueue: { acceptSnapshot: (...args) => queueSnapshots.push(args) },
    notifications: { busy: ref(false) }, desktopUpgrade: { reconnecting: ref(false) }, attachments: {
      hasPendingUploads: ref(false), canReload: ref(true), saveDrafts: () => true, readyImages: () => state.draftImages.value,
      clear: (threadId, ids) => {
        if (threadId === state.selectedId.value) state.draftImages.value = state.draftImages.value.filter(image => !ids.includes(image.id));
      },
    }, document: { querySelector: () => null },
    createChat: () => assert.fail('空输入不应创建对话'),
    useConversationHistory: options => options, showConversationLinkError: assert.fail,
    updateThread: thread => { state.selectedThread.value = thread; },
    updateCatalogThread: thread => { const row = state.threads.value.find(row => row.id === thread.id); if (row) Object.assign(row, thread); },
    markThreadRead: async thread => { readMarks.push(thread.id); },
    saveDrafts: () => true, saveModelDrafts: () => true,
    updateAddress() {}, alignNavigation() {}, resizeComposer() {}, preloadMarkdownPreview: async () => {},
    resumeStream: () => streamResumptions.push(state.selectedId.value),
    clearConversation: () => { state.selectedId.value = ''; state.turns.value = []; },
  };
  let readContext;
  const submissions = submissionFixture(t, (call, init) => call.url.startsWith('/api/operations') ? operations(call.url) : request(call.url, init), [], target => readContext(target));
  submissions.operationsReady.value = true;
  Object.assign(bindings, { submissions, operationsReady: submissions.operationsReady, unresolvedOperations: submissions.unresolvedOperations });
  const scope = effectScope();
  const app = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { ' + [...methods].join(', ') + ', turns, readingTurn, returnPlace, sending, pendingSends, draft, hasMessage, composerAction, resumableTurn, visibleError, subagentInputRejected, pendingBubbles, sendingNativeText, currentMessageReceipt, capture: conversationHistory.capture };')(...Object.values(bindings)));
  state.turns = app.turns;
  readContext = app.submissionContext;
  t.after(() => { app.cancelHistory(); scope.stop(); });
  return { ...app, ...state, queueSnapshots, streamResumptions, readMarks, document: bindings.document, attachments: bindings.attachments };
}

function turns(from, through, prefix = 'turn-') {
  return Array.from({ length: through - from + 1 }, (_, index) => ({ id: prefix + (from + index), status: 'completed', items: [] }));
}
const ids = entries => entries.map(entry => entry.id);

test('轮次补页和重连保留已收到的计划及模型通知，更新和清空仍以新事件为准', t => {
  const app = fixture(t, () => assert.fail('合并不发送请求'));
  const plan = { explanation: '先检查再修复', steps: [{ step: '检查', status: 'inProgress' }] };
  const modelReroute = { fromModel: 'requested', toModel: 'actual', reason: 'service reason' };
  const current = { id: 'current', status: 'inProgress', items: [{ id: 'body', type: 'agentMessage', text: '正文' }], plan, modelReroute };
  const completed = { id: 'current', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: '完成' }] };
  const merged = app.mergeTurns([current], [completed]);
  assert.deepEqual(merged[0].plan, plan);
  assert.deepEqual(merged[0].modelReroute, modelReroute);
  assert.deepEqual(merged[0].items, completed.items, '只保留事件元数据，不保留已被最终正文替代的条目');
  const changed = mergeStreamUpdate(merged, { connection: 'live', thread: { id: 'child' },
    turns: [{ id: 'current', status: 'completed', itemOrder: ['answer'], plan: { steps: [] }, modelReroute }], updates: [] });
  assert.deepEqual(changed[0].plan.steps, []);
  const next = { id: 'next', status: 'inProgress', items: [] };
  const withNext = app.mergeTurns(changed, [next]);
  assert.equal(withNext[1], next, '没有补充元数据时保留原轮次引用');
  assert.equal(withNext[1].modelReroute, undefined);
  assert.equal(current.status, 'inProgress', '不修改之前的阅读快照');
});

const page = (from, through, nextCursor) => ({ thread: { id: 'parent', title: '父对话' }, turns: turns(from, through), nextCursor });

test('同轮大窗口重连缺口判断只扫描一次旧条目，保留历史并启动原补页', t => {
  let oldIdReads = 0;
  const cached = Array.from({ length: 1000 }, (_, index) => ({
    get id() { oldIdReads++; return 'old-' + index; }, type: 'agentMessage', text: '已读正文',
  }));
  const incoming = Array.from({ length: 1000 }, (_, index) => ({ id: 'new-' + index, type: 'agentMessage', text: '重连正文' }));
  const requests = [];
  const app = fixture(t, url => { requests.push(url); return new Promise(() => {}); });
  app.turns.value = [{ id: 'long', status: 'inProgress', items: cached }];
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', nextCursor: 'before-new',
    turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, items: incoming }],
  }, true);
  assert.ok(oldIdReads <= 4000, `缺口判断不能让每个新条目重扫全部已读内容，实际读取 ${oldIdReads} 次`);
  t.diagnostic(`1000条已读内容与1000条重连窗口：旧条目ID读取 ${oldIdReads} 次`);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /cursor=before-new$/);
  assert.equal(app.turns.value[0].items.length, 2000);
  assert.equal(app.turns.value[0].items[0], cached[0]);
  assert.equal(app.turns.value[0].items[1000], incoming[0]);
  assert.equal(app.capture().turns[0].items.length, 1000, '缺口补齐前缓存只保存连续的已读历史');
  assert.equal(app.draft.value, '未发送的草稿');
});

test('条目分页在同一轮补齐重连缺口，补页期间继续输出仍保留顺序和新文字', async t => {
  const turn = (from, through) => ({ id: 'long', status: 'inProgress', itemsPartial: true,
    items: Array.from({ length: through - from + 1 }, (_, index) => ({ id: 'item-' + (from + index), type: 'agentMessage', text: '正文' })) });
  const snapshot = (from, through, cursor) => ({ thread: { id: 'child' }, turns: [turn(from, through)], connection: 'live', nextCursor: cursor });
  let complete;
  const requests = [];
  const app = fixture(t, async url => {
    requests.push(url);
    if (url.endsWith('before-60')) return new Promise(resolve => { complete = resolve; });
    assert.ok(url.endsWith('before-20'));
    return snapshot(0, 19, null);
  });
  app.applySnapshot(snapshot(0, 9, null), true);
  app.applySnapshot(snapshot(60, 99, 'before-60'), true);
  assert.equal(requests.length, 1);
  const saved = app.capture();
  assert.deepEqual(saved.turns[0].items.map(item => item.id), Array.from({ length: 10 }, (_, index) => 'item-' + index));
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'long', itemId: 'item-99', offset: 2, text: '继续🙂' }] });
  complete(snapshot(20, 59, 'before-20'));
  for (let index = 0; index < 5; index++) { await setImmediate(); await nextTick(); }
  assert.equal(requests.length, 2);
  assert.equal(app.loadingHistory.value, false);
  assert.equal(app.historyError.value, '');
  assert.deepEqual(app.turns.value[0].items.map(item => item.id), Array.from({ length: 100 }, (_, index) => 'item-' + index));
  assert.equal(app.turns.value[0].items.at(-1).text, '正文继续🙂');
});

test('同轮向上翻页后，下一次窗口快照不抹掉已加载的历史', async t => {
  const entries = (from, to) => Array.from({ length: to - from }, (_, index) => ({ id: 'item-' + (from + index), type: 'agentMessage', text: '正文' }));
  const snapshot = (from, to, cursor) => ({ thread: { id: 'child' }, turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, items: entries(from, to) }], connection: 'live', nextCursor: cursor });
  const app = fixture(t, async () => snapshot(0, 40, null));
  app.applySnapshot(snapshot(40, 80, 'before-40'), true);
  await app.loadOlder();
  app.applySnapshot(snapshot(60, 81, 'before-60'), true);
  assert.deepEqual(app.turns.value[0].items.map(item => item.id), entries(0, 81).map(item => item.id));
  assert.equal(app.historyCursor.value, null);
});

test('跨轮重连补页到旧轮尾部时仍继续补到已读条目，不能只见到轮次ID就停止', async t => {
  const entries = (from, to) => Array.from({ length: to - from }, (_, index) => ({ id: 'item-' + (from + index), type: 'agentMessage', text: '正文' }));
  const old = (from, to) => ({ id: 'old', status: 'completed', itemsPartial: true, items: entries(from, to) });
  const recent = { id: 'recent', status: 'inProgress', items: [{ id: 'latest', type: 'agentMessage', text: '新轮' }] };
  const requests = [];
  const app = fixture(t, async url => {
    requests.push(url);
    if (url.endsWith('before-recent')) return { turns: [old(60, 100)], nextCursor: 'before-60' };
    if (url.endsWith('before-60')) return { turns: [old(20, 60)], nextCursor: 'before-20' };
    return { turns: [old(0, 20)], nextCursor: null };
  });
  app.turns.value = [old(0, 10)];
  app.applySnapshot({ thread: { id: 'child' }, turns: [recent], connection: 'live', nextCursor: 'before-recent' }, true);
  for (let index = 0; index < 5; index++) { await setImmediate(); await nextTick(); }
  assert.equal(requests.length, 3);
  assert.deepEqual(app.turns.value.map(turn => turn.id), ['old', 'recent']);
  assert.deepEqual(app.turns.value[0].items.map(item => item.id), entries(0, 100).map(item => item.id));
  assert.equal(app.turns.value[1].items[0].text, '新轮');
  assert.equal(app.historyError.value, '');
});

test('退出列表后重进同一聊天检查恢复，切其他聊天及已返回列表的迟到激活不重复连接', async t => {
  const app = fixture(t, async () => ({}));
  app.openProjects();
  await app.activateConversation('child', 'project');
  assert.deepEqual(app.streamResumptions, ['child']);
  await app.activateConversation('other', 'project');
  assert.deepEqual(app.streamResumptions, ['child'], '切聊天由现有线程watch建立连接');
  app.openProjects();
  const stale = app.activateConversation('other', 'project');
  app.openProjects();
  await stale;
  assert.deepEqual(app.streamResumptions, ['child'], '列表页面不接收迟到的激活');
});

test('委派按本次图片和模型投递，保留后来输入，入队不显示重复提示', async t => {
  const calls = [];
  let respond;
  const app = fixture(t, async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return new Promise(resolve => { respond = resolve; });
  });
  app.capabilities.value.delegation = true;
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  app.draftImages.value = [{ id: 'original', name: '原图', url: '/api/images/original' }];
  const sending = app.delegate({ prompt: '检查修改', mode: 'now' });
  assert.deepEqual(calls[0].images, ['original']);
  assert.equal(calls[0].model, 'selected-model');
  assert.equal(calls[0].thinking, 'high');
  app.draft.value = '下一条';
  app.modelDrafts.child = { model: 'next-model' };
  app.draftImages.value.push({ id: 'next', name: '新图' });
  respond({ queued: true });
  await sending;
  assert.equal(app.notice.value, '');
  assert.equal(app.draft.value, '下一条');
  assert.equal(app.modelDrafts.child.model, 'next-model');
  assert.deepEqual(app.draftImages.value.map(image => image.id), ['next']);
});

test('回前台核对期间按回车保留输入，不投递、不残留错误提示', async t => {
  const app = fixture(t, assert.fail);
  app.streamStatus.value = 'checking';
  assert.equal(app.composerAction.value.disabled, true);
  await app.send();
  app.streamStatus.value = 'connected';
  assert.equal(app.error.value, '');
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.composerAction.value.disabled, false);
});

test('旧连接忙时不能静默改成追加，文字与图片草稿保留', async t => {
  const calls=[];
  const app=fixture(t,async(url,options)=>{calls.push(JSON.parse(options.body));return {queued:false};});
  app.capabilities.value={send:true,native:true,interrupt:false};
  app.turns.value=[{id:'busy',status:'inProgress',items:[]}];
  assert.equal(app.composerAction.value.label,'加入队列');
  assert.equal(app.composerAction.value.disabled,true);
  const original = app.draft.value;
  await app.send();
  assert.equal(calls.length,0);
  assert.equal(app.draft.value, original);
  assert.match(app.error.value, /不支持排队/);
  app.draft.value='带图片';app.draftImages.value=[{id:'image',name:'test.png'}];
  await app.send();assert.equal(calls.length,0);assert.equal(app.draftImages.value.length,1);
  assert.equal(app.draft.value,'带图片');
});
test('聊天状态先于轮次到达时普通输入仍排队，空闲后直接发送', async t => {
  const calls = [];
  const app = fixture(t, async (url, options) => {
    const { mode } = JSON.parse(options.body);
    calls.push(mode);
    return { queued: mode === 'queue' };
  });
  for (const status of ['active', { type: 'active', activeFlags: [] }, 'idle']) {
    app.selectedThread.value.status = status;
    app.draft.value = '下一条消息';
    assert.equal(app.composerAction.value.label, status === 'idle' ? '发送消息' : '加入队列');
    await app.send();
  }
  assert.deepEqual(calls, ['queue', 'queue', 'now']);
});
test('仅文字连接由目标电脑托管，保留原聊天身份且不做即时追加', async t => {
  const calls = [];
  const app = fixture(t, async (url, options) => { calls.push({url, ...JSON.parse(options.body)}); return { queued: true }; });
  app.capabilities.value = { send: true, native: true, queue: true, bridgeQueue: true };
  app.turns.value = [{ id: 'busy', status: 'inProgress', items: [] }];
  assert.equal(app.composerAction.value.label, '加入队列');
  await app.send();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /threads\/child\/messages$/);
  assert.equal(calls[0].mode, 'queue');
  assert.equal(calls[0].bridgeQueue, true);
  assert.equal(app.pendingMessages.value.length, 0);
});
for (const bridgeQueue of [true, false]) {
  test((bridgeQueue ? '电脑代排' : '官方队列') + '仅在明确选择立即发送时追加，保留已有队列', async t => {
    const calls = [];
    const app = fixture(t, async (url, options) => {
      calls.push({ url, ...JSON.parse(options.body) });
      return { accepted: true, queued: false };
    });
    app.capabilities.value = { native: true, queue: true, bridgeQueue, send: true, queueStart: true };
    app.turns.value = [{ id: 'running', status: 'inProgress', items: [] }];
    app.queueState.value = { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }] };
    app.queueBusy.value = true;
    await app.send(true);
    assert.equal(calls.length, 0);
    app.queueBusy.value = false;
    await app.send(true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /threads\/child\/messages$/);
    assert.equal(calls[0].mode, 'now');
    assert.equal(calls[0].steer, true);
    assert.equal(calls[0].bridgeQueue, undefined);
    assert.equal(calls[0].prompt, '未发送的草稿');
    assert.equal(app.queueState.value.messages[0].id, 'original');
    assert.equal(app.draft.value, '');
  });
}
test('同实例原生消息通道接入控制后，忙时提交官方队列', async t => {
  const calls = [];
  const app = fixture(t, async (url, options) => { calls.push(JSON.parse(options.body)); return { queued: true }; });
  app.capabilities.value = { send: true, native: true, queue: true, interrupt: true };
  app.turns.value = [{ id: 'busy', status: 'inProgress', items: [] }];
  assert.equal(app.composerAction.value.label, '加入队列');
  await app.send();
  assert.equal(calls[0].mode, 'queue');
});
const snapshot = (from, through, nextCursor) => ({ capabilities: { send: true, resume: true, interrupt: true }, ...page(from, through, nextCursor), connection: 'live' });
const saved = () => ({ threadId: 'parent', projectId: 'project', thread: { id: 'parent', title: '父对话' },
  turns: turns(3, 5), historyCursor: 'before-3', scrollTop: 582, stickToBottom: false, newOutput: false });
async function settled() { await setImmediate(); await nextTick(); }
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('聊天正文按快照替换保持浅引用，追加和结束状态仍更新，旧阅读快照不被修改', async t => {
  const app = fixture(t, () => assert.fail('本地合并不发出请求'));
  const previous = { id: 'older', status: 'completed', items: [{ id: 'old-answer', type: 'agentMessage', text: '历史正文' }] };
  const current = { id: 'current', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: '开始' }] };
  const live = snapshot(1, 2, null);
  app.applySnapshot({ ...live, capabilities: { ...live.capabilities, queue: true }, turns: [previous, current] });
  const reading = app.capture();
  assert.equal(app.turns.value[0], previous);
  assert.equal(isReactive(app.turns.value[1].items[0]), false);
  assert.equal(app.composerAction.value.label, '加入队列');
  assert.equal(app.composerAction.value.disabled, false);
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'current', itemId: 'answer', offset: 2, text: '，继续' }] });
  await nextTick();
  assert.equal(app.turns.value[0], previous);
  assert.equal(app.turns.value[1].items[0].text, '开始，继续');
  assert.equal(reading.turns[1].items[0].text, '开始');
  app.draft.value = '';
  app.applyUpdate({ connection: 'live', thread: { id: 'child' }, turns: [{ id: 'current', status: 'completed', itemOrder: ['answer'] }], updates: [] });
  await nextTick();
  assert.equal(app.turns.value[1].status, 'completed');
  assert.equal(app.composerAction.value.disabled, true);
});

test('语音启动、听写或结束等待时离开聊天会释放识别，重进同一聊天可发送且保留草稿', async t => {
  for (const phase of ['starting', 'listening', 'stopping']) {
    for (const destination of ['projects', 'usage']) {
      const scope = effectScope();
      t.after(() => scope.stop());
      let recognition;
      class Recognition {
        aborted = false;
        constructor() { recognition = this; }
        start() {}
        stop() {}
        abort() { this.aborted = true; }
      }
      let app;
      const voice = scope.run(() => useVoiceInput({
        browser: { SpeechRecognition: Recognition },
        contextKey: () => app.selectedId.value,
        readDraft: () => app.draft.value,
        writeDraft: value => { app.draft.value = value; },
      }));
      app = fixture(t, () => assert.fail('恢复输入不应发出请求'), voice);
      voice.start();
      if (phase !== 'starting') recognition.onstart();
      if (phase === 'stopping') voice.stop();
      const lateResult = recognition.onresult;
      assert.equal(voice.phase.value, phase);
      assert.equal(app.composerAction.value.disabled, true);
      if (destination === 'projects') app.openProjects();
      else app.usageOpen.value = true;
      await nextTick();
      assert.equal(recognition.aborted, true);
      assert.equal(voice.phase.value, 'idle');
      await app.activateConversation('child', 'project');
      assert.equal(app.composerAction.value.disabled, false);
      assert.equal(app.canReloadApp(), true);
      assert.equal(app.draft.value, '未发送的草稿');
      app.draft.value += '，继续输入';
      lateResult({ results: [[{ transcript: '迟到的识别' }]] });
      assert.equal(app.draft.value, '未发送的草稿，继续输入');
    }
  }
});

test('目录同步失败只在项目页提示，实时聊天继续显示真实的操作错误', t => {
  const app = fixture(t, () => assert.fail('仅检查提示状态'));
  app.catalogError.value = '项目读取失败';
  app.connectionError.value = '已恢复的旧连接错误';
  assert.equal(app.catalogError.value, '项目读取失败');
  assert.equal(app.visibleError.value, '');
  app.error.value = 'direct app-server input is not allowed for multi-agent v2 sub-agents';
  assert.equal(app.subagentInputRejected.value, true);
  assert.equal(app.visibleError.value, '');
  app.streamStatus.value = 'disconnected';
  assert.equal(app.visibleError.value, '');
  app.showDisconnect.value = true;
  assert.equal(app.visibleError.value, '已恢复的旧连接错误');
});



test('已完成、主动停止、运行中、旧轮次和断线状态不发起恢复', async t => {
  const app = fixture(t, () => assert.fail('不应发送恢复请求'));
  app.draft.value = '';
  for (const status of ['completed', 'interrupted', 'inProgress']) {
    app.turns.value = [{ id: 'old', status: 'failed', items: [] }, { id: 'turn', status, items: [] }];
    assert.equal(app.resumableTurn.value, undefined);
    if (status !== 'inProgress') assert.equal(app.composerAction.value.disabled, true);
    await app.resumeTurn('turn');
    await app.send();
  }
  app.turns.value = [{ id: 'old', status: 'failed', items: [] }, { id: 'latest', status: 'failed', items: [] }];
  await app.resumeTurn('old');
  app.streamStatus.value = 'disconnected';
  assert.equal(app.composerAction.value.disabled, true);
  await app.resumeTurn('latest');
  await app.send();
});

test('已有待发消息时不显示继续任务，也不能手动重发上一轮', async t => {
  const app = fixture(t, () => assert.fail('应由目标电脑接续队列'));
  app.draft.value = '';
  app.queueState.value = { messages: [{ id: 'next' }] };
  for (const status of ['failed', 'interrupted']) {
    app.turns.value = [{ id: 'previous', status, error: 'HTTP 429', items: [] }];
    assert.equal(app.resumableTurn.value, undefined);
    assert.equal(app.composerAction.value.disabled, true);
    assert.notEqual(app.composerAction.value.label, '继续任务');
    await app.resumeTurn('previous');
    await app.send();
  }
  app.queueState.value = { messages: [] };
  assert.equal(app.composerAction.value.label, '继续任务');
});

test('未开放的异常继续入口保持禁用，输入新消息后仍能正常发送', async t => {
  const calls = [];
  const app = fixture(t, async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { accepted: true }; });
  app.capabilities.value = { send: true, native: true, resume: false, images: true };
  app.turns.value = [{ id: 'failed-turn', status: 'failed', items: [] }];
  app.draft.value = '';
  assert.equal(app.composerAction.value.disabled, true);
  await app.send();
  assert.equal(calls.length, 0);
  app.draft.value = '新的明确消息';
  assert.equal(app.composerAction.value.disabled, false);
  await app.send();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.prompt, '新的明确消息');
});

test('异常任务有文字或图片时按原规则发送或排队，不触发空输入恢复', async t => {
  const image = { id: 'c'.repeat(32) + '.png', url: '/api/images/photo.png', name: '截图.png', size: 12, type: 'image/png' };
  for (const queued of [false, true]) {
    for (const imagesOnly of [false, true]) {
      const calls = [];
      const app = fixture(t, async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return {}; });
      app.turns.value = [{ id: 'failed-turn', status: 'failed', items: [] }];
      app.draft.value = imagesOnly ? '' : '请先检查报错原因';
      app.draftImages.value = imagesOnly ? [image] : [];
      app.queueState.value = { messages: queued ? [{ id: 'waiting' }] : [] };
      assert.equal(app.composerAction.value.disabled, false);
      assert.equal(app.composerAction.value.label, queued ? '加入队列' : '发送消息');
      await app.send();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, '/api/threads/child/messages');
      assert.equal(calls[0].body.prompt, imagesOnly ? '' : '请先检查报错原因');
      assert.deepEqual(calls[0].body.images, imagesOnly ? [image.id] : []);
      assert.equal(calls[0].body.mode, queued ? 'queue' : 'now');
      assert.equal(app.draft.value, '');
      assert.deepEqual(app.draftImages.value, []);
    }
  }
});

test('新对话、语音识别和附件未就绪时，空输入发送不能恢复旧任务', async t => {
  const app = fixture(t, () => assert.fail('不应发送恢复请求'));
  app.draft.value = '';
  app.turns.value = [{ id: 'failed-turn', status: 'failed', items: [] }];
  for (const state of [app.newChat, app.voice.busy, app.imagesUploading, app.imageErrors]) {
    state.value = true;
    assert.equal(app.composerAction.value.disabled, true);
    await app.send();
    state.value = false;
  }
  app.selectedId.value = '';
  assert.equal(app.composerAction.value.disabled, true);
  await app.send();
});

test('返回父对话补齐多页间隔，保留阅读位置、原游标和补页期间的实时输出', async t => {
  const first = deferred();
  const requests = [];
  const app = fixture(t, async (url, options) => {
    requests.push({ url, signal: options.signal });
    if (requests.length === 1) return first.promise;
    if (requests.length === 2) return page(6, 10, 'before-6');
    return page(1, 5, null);
  });
  await app.activateConversation('parent', 'project', saved());
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  assert.equal(app.scroller.value.scrollTop, 582);
  assert.equal(app.historyCursor.value, 'before-3');
  assert.deepEqual(ids(app.capture().turns), ids(turns(3, 5)));
  app.applyUpdate({ connection: 'live', thread: { id: 'parent', title: '父对话' },
    turns: [{ id: 'turn-20', status: 'completed', itemOrder: ['answer'] }, { id: 'turn-21', status: 'inProgress', itemOrder: ['latest'] }],
    updates: [{ turnId: 'turn-20', item: { id: 'answer', type: 'agentMessage', text: '实时最终结果' } },
      { turnId: 'turn-21', item: { id: 'latest', type: 'agentMessage', text: '新的实时输出' } }] });
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'turn-21', itemId: 'latest', offset: '新的实时输出'.length, text: '🙂' }] });
  first.resolve(page(11, 15, 'before-11'));
  await settled();
  assert.deepEqual(requests.map(entry => new URL(entry.url, 'https://example.test').searchParams.get('cursor')), ['before-16', 'before-11', 'before-6']);
  assert.deepEqual(ids(app.turns.value), ids(turns(3, 21)));
  assert.equal(app.turns.value.find(turn => turn.id === 'turn-20').items[0].text, '实时最终结果');
  assert.equal(app.turns.value.at(-1).items[0].text, '新的实时输出🙂');
  assert.equal(app.selectedThread.value.id, 'parent');
  assert.equal(app.historyCursor.value, 'before-3');
  assert.equal(app.scroller.value.scrollTop, 582);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.loadingHistory.value, false);
  assert.deepEqual(ids(app.capture().turns), ids(turns(3, 21)));
});

test('重叠快照不额外补页，普通加载更早消息仍保持位置并使用原分页游标', async t => {
  const requests = [];
  const app = fixture(t, async url => { requests.push(url); return page(1, 2, null); });
  await app.activateConversation('parent', 'project', saved());
  app.applySnapshot(snapshot(5, 9, 'before-5'));
  await settled();
  assert.equal(requests.length, 0);
  assert.equal(app.historyCursor.value, 'before-3');
  const top = app.scroller.value.scrollTop;
  await app.loadOlder();
  assert.deepEqual(ids(app.turns.value), ids(turns(1, 9)));
  assert.match(requests[0], /cursor=before-3$/);
  assert.equal(app.historyCursor.value, null);
  assert.equal(app.scroller.value.scrollTop, top + 2 * 240);
});

test('历史回复到达时以当前阅读位置为准，等待期间回到最新则继续跟尾', async t => {
  for (const followLatest of [false, true]) {
    const result = deferred();
    const app = fixture(t, () => result.promise);
    app.turns.value = turns(5, 14);
    app.historyCursor.value = 'before-5';
    const loading = app.loadOlder();
    app.turns.value = [...app.turns.value, ...turns(15, 17)];
    const list = app.scroller.value;
    list.scrollTop = followLatest ? list.scrollHeight - list.clientHeight : 581;
    app.onScroll();
    result.resolve(page(1, 4, null));
    await loading;
    await settled();
    assert.equal(list.scrollTop, followLatest ? list.scrollHeight : 581 + 4 * 240);
    if (!followLatest) {
      app.releaseHistoryAnchor();
      list.scrollTop = 902;
      app.onScroll();
      app.turns.value = [...turns(0, 0), ...app.turns.value];
      app.restoreHistoryAnchor();
      assert.equal(list.scrollTop, 902, '继续主动阅读后，迟到排版不再拉回上次补页的位置');
    }
  }
});

test('切回聊天第一帧已有缓存正文，文件数只根据所属聊天的服务器摘要更新', async t => {
  const app = fixture(t, () => assert.fail('打开缓存不需要先请求历史'));
  const cached = { ...saved(), changedFileCount: 7 };
  const switching = app.activateConversation('parent', 'project', cached);
  assert.deepEqual(ids(app.turns.value), ids(cached.turns));
  assert.equal(app.changedFileCount.value, 7);
  await switching;
  app.applyUpdate({ connection: 'live', thread: { id: 'parent' }, turns: [], updates: [], changedFileCount: 8 });
  assert.equal(app.capture().changedFileCount, 8);
  await app.activateConversation('other', 'project');
  app.applySnapshot(snapshot(6, 10, 'before-6'));
  assert.equal(app.changedFileCount.value, undefined);
});

test('跨聊天优先恢复条目，失去条目回到同轮，失去轮次使用原滚动位置', async t => {
  const app = fixture(t, () => assert.fail('恢复现有阅读内容无需读取历史'));
  const initial = { ...saved(), turns: turns(1, 9), scrollTop: 562 };
  await app.activateConversation('parent', 'project', initial);
  const frame = app.capture();
  assert.equal(frame.readingPlace.turnId, 'turn-3');
  assert.equal(frame.readingPlace.rowId, 'turn-3-row');
  for (const [place, expected] of [
    [frame.readingPlace, 802],
    [{ ...frame.readingPlace, rowId: 'gone', rowOffset: -15 }, 802],
    [{ ...frame.readingPlace, turnId: 'gone' }, 562],
  ]) {
    await app.activateConversation('other', 'project');
    await app.activateConversation('parent', 'project', { ...frame, turns: turns(0, 9), readingPlace: place });
    assert.equal(app.scroller.value.scrollTop, expected);
  }
});

test('恢复旧位置后，迟到排版仍对齐原文，随后直接滚动不被拉回', async t => {
  const app = fixture(t, () => assert.fail('阅读不发请求'));
  const list = app.scroller.value;
  app.turns.value = turns(2, 20);
  list.scrollTop = 600;
  const frame = app.capture();
  await app.activateConversation('other', 'project');
  await app.activateConversation('child', 'project', frame);
  app.turns.value = [turns(1, 1)[0], ...app.turns.value];
  list.scrollTop += 80;
  app.onScroll();
  assert.equal(list.scrollTop, 840, '浏览器只补偿部分高度时对齐原文');
  list.scrollTop += 140;
  app.onScroll();
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, 980, '布局没变时接受浏览器的滚动');
  assert.equal(app.newOutput.value, true);
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true);
  assert.equal(app.newOutput.value, false);
});

test('返回聊天时可视区高度微调一像素，不能撤销同一帧的继续滚动', async t => {
  const app = fixture(t, () => assert.fail('阅读不发请求'));
  const list = app.scroller.value;
  app.turns.value = turns(1, 20);
  list.scrollTop = 600;
  const frame = app.capture();
  await app.activateConversation('other', 'project');
  await app.activateConversation('child', 'project', frame);
  list.clientHeight += 1;
  list.scrollTop += 100;
  app.onScroll();
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, 700);
  assert.equal(app.newOutput.value, true);
});

test('补页途中离开再回到同一父对话，旧响应与下一帧回调都不能写入新视图', async t => {
  const pending = deferred();
  let signal;
  const app = fixture(t, (_, options) => { signal = options.signal; return pending.promise; });
  await app.activateConversation('parent', 'project', saved());
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  app.scroller.value.scrollTop = 271;
  const frame = app.capture();
  await app.activateConversation('other', 'project');
  assert.equal(signal.aborted, true);
  await app.activateConversation('parent', 'project', frame);
  pending.resolve(page(11, 15, 'before-11'));
  await settled();
  assert.deepEqual(ids(app.turns.value), ids(turns(3, 5)));
  assert.equal(app.historyCursor.value, 'before-3');
  assert.equal(app.scroller.value.scrollTop, 271);
  assert.equal(app.loadingHistory.value, false);
  assert.equal(app.error.value, '');
});

test('补页失败保留已读缓存，重连快照沿未完成游标继续，重复轮次保持顺序', async t => {
  const requests = [];
  let failed = false;
  const app = fixture(t, async url => {
    const cursor = new URL(url, 'https://example.test').searchParams.get('cursor');
    requests.push(cursor);
    if (cursor === 'before-16') return page(11, 15, 'before-11');
    if (cursor === 'before-11' && !failed) { failed = true; throw new Error('补页暂时失败'); }
    if (cursor === 'before-11') return page(6, 10, 'before-6');
    return page(1, 5, null);
  });
  await app.activateConversation('parent', 'project', saved());
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  await settled();
  assert.match(app.historyError.value, /补页暂时失败/);
  assert.equal(app.error.value, '');
  assert.equal(app.loadingHistory.value, false);
  assert.deepEqual(ids(app.capture().turns), ids(turns(3, 5)));
  assert.equal(app.historyCursor.value, 'before-3');
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  await settled();
  assert.deepEqual(requests, ['before-16', 'before-11', 'before-11', 'before-6']);
  assert.deepEqual(ids(app.turns.value), ids(turns(3, 20)));
  assert.equal(app.scroller.value.scrollTop, 582);
  assert.equal(app.historyError.value, '');
});

test('手动重试更早消息清除历史提示，保留其他操作错误', async t => {
  const attempts = [];
  const app = fixture(t, async url => {
    attempts.push(url);
    if (attempts.length === 1) throw new Error('历史读取失败');
    return page(1, 2, null);
  });
  await app.activateConversation('parent', 'project', saved());
  app.error.value = '另一个操作未完成';
  await app.loadOlder();
  assert.equal(app.historyError.value, '历史读取失败');
  await app.loadOlder();
  assert.equal(app.historyError.value, '');
  assert.equal(app.error.value, '另一个操作未完成');
  assert.deepEqual(ids(app.turns.value), ids(turns(1, 5)));
  assert.deepEqual(attempts, ['/api/threads/parent/history?items=1&parts=1&cursor=before-3', '/api/threads/parent/history?items=1&parts=1&cursor=before-3']);
});

test('补页时又收到无重叠的最新快照，取消旧读取并一直补到原缓存边界', async t => {
  const first = deferred();
  const requests = [];
  const app = fixture(t, async (url, options) => {
    const cursor = new URL(url, 'https://example.test').searchParams.get('cursor');
    requests.push({ cursor, signal: options.signal });
    if (requests.length === 1) return first.promise;
    const upper = Number(cursor.slice('before-'.length)) - 1;
    return page(upper - 4, upper, upper > 5 ? 'before-' + (upper - 4) : null);
  });
  await app.activateConversation('parent', 'project', saved());
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  app.applySnapshot(snapshot(28, 32, 'before-28'));
  await settled();
  first.resolve(page(11, 15, 'before-11'));
  await settled();
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(ids(app.turns.value), ids(turns(3, 32)));
  assert.equal(app.historyCursor.value, 'before-3');
  assert.equal(app.scroller.value.scrollTop, 582);
  assert.equal(app.loadingHistory.value, false);
});

test('未知发送结果阻止同内容和改写内容再次投递，保留草稿', async t => {
  let calls = 0;
  const app = fixture(t, async () => { calls++; throw new Error('响应丢失'); });
  await assert.rejects(app.sendMessage('内容', 'now'), /响应丢失/);
  await assert.rejects(app.sendMessage('内容', 'now'), /尚未确认/);
  await assert.rejects(app.sendMessage('修改内容', 'queue'), /尚未确认/);
  assert.equal(calls, 1);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.composerAction.value.disabled, true);
});

test('发送回执只清理未再编辑的草稿，改回同文、切聊天或投递失败时保留新输入', async t => {
  for (const { edits, switchChat, rejected, expected } of [
    { edits: [], expected: '' },
    { edits: ['第二段'], expected: '第二段' },
    { edits: ['第二段', '第一段'], expected: '第一段' },
    { edits: ['第一段'], expected: '第一段' },
    { edits: ['第二段', '第一段'], switchChat: true, expected: '第一段' },
    { edits: [], rejected: true, expected: '第一段' },
  ]) {
    const receipt = deferred();
    const writes = [];
    const app = fixture(t, (url, options) => { writes.push([url, JSON.parse(options.body).prompt]); return receipt.promise; });
    app.draft.value = '第一段';
    const sending = app.send();
    for (const edit of edits) app.draft.value = edit;
    if (switchChat) {
      app.selectedId.value = 'other';
      app.draft.value = '另一个聊天';
    }
    if (rejected) receipt.reject(new Error('未取得回执'));
    else receipt.resolve({ accepted: true });
    await sending;
    assert.deepEqual(writes, [['/api/threads/child/messages', '第一段']]);
    assert.equal(app.drafts.child, expected);
    if (switchChat) assert.equal(app.draft.value, '另一个聊天');
  }
});

test('只读能力阻止发送与续接但保留阅读和草稿', async t => {
  let calls = 0;
  const app = fixture(t, async () => { calls++; });
  app.capabilities.value = {};
  await app.send();
  await assert.rejects(app.sendMessage('内容', 'now'), /草稿会保留/);
  await app.resumeTurn('failed');
  assert.equal(calls, 0);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.composerAction.value.disabled, true);
});

test('原生带图通过控制协议投递，气泡保留到正式 ID 出现，接受后可切机', async t => {
  let submitted;
  const app = fixture(t, async (_, options) => { submitted = JSON.parse(options.body); return { accepted: true }; });
  await app.activateConversation('parent', 'project', saved());
  app.capabilities.value.native = true;
  const image = { id: 'b'.repeat(32) + '.png', url: '/api/images/' + 'b'.repeat(32) + '.png', name: '照片.png', size: 12, type: 'image/png' };
  await app.sendMessage('', 'now', [image]);
  assert.equal(app.pendingMessages.value.length, 1);
  assert.equal(app.pendingMessages.value[0].accepted, true);
  assert.equal(app.pendingBubbles.value.length, 1);
  assert.equal(app.canReloadApp(true), true);
  app.applySnapshot({ thread: { id: 'parent', title: '父对话' }, connection: 'live',
    turns: [{ id: 'turn-5', status: 'completed', items: [{ type: 'userMessage', id: submitted.requestId }] }] });
  assert.equal(app.pendingMessages.value.length, 0);
});

test('切换聊天后，旧发送回执仍按原聊天的通道处理等待消息', async t => {
  for (const native of [true, false]) {
    const response = deferred();
    const app = fixture(t, () => response.promise);
    app.capabilities.value.native = native;
    const sending = app.sendMessage('原聊天的消息', 'now');
    app.selectedId.value = 'other';
    app.capabilities.value = { send: true, native: !native };
    response.resolve({ accepted: true });
    await sending;
    assert.deepEqual(app.pendingMessages.value.map(message => [message.threadId, message.accepted]),
      native ? [] : [['child', true]]);
    assert.equal(app.currentMessageReceipt.value, undefined);
    app.selectedId.value = 'child';
    assert.equal(!!app.currentMessageReceipt.value, native);
  }
});

test('原生纯文字的两次同文按各自的 ID 核对，其他用户和工具更新不会收起回执', async t => {
  const writes = [];
  const app = fixture(t, async (_, options) => { writes.push(JSON.parse(options.body)); return { accepted: true }; });
  app.capabilities.value.native = true;
  for (let i = 0; i < 2; i++) {
    const sending = app.sendMessage('相同正文', 'now');
    assert.equal(app.sendingNativeText.value, true);
    assert.equal(app.pendingBubbles.value.length, 0);
    await sending;
    assert.equal(app.sendingNativeText.value, false);
    assert.equal(app.currentMessageReceipt.value.requestId, writes[i].requestId);
    assert.equal(app.canReloadApp(true), true);
  }
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  const items = [
    { id: writes[0].requestId, type: 'userMessage', content: [{ type: 'text', text: '相同正文' }] },
    { id: 'another-desktop-row', type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
      output: '<codex_delegation><source_thread_id>child</source_thread_id><input>相同正文</input></codex_delegation>' },
    { id: writes[1].requestId, type: 'agentMessage', text: '工具执行进度' },
  ];
  app.applySnapshot({ thread: { id: 'child' }, turns: [{ id: 't', status: 'inProgress', items }], connection: 'live' });
  assert.equal(app.currentMessageReceipt.value.requestId, writes[1].requestId);
  app.applyUpdate({ connection: 'live', updates: [{ turnId: 't', item: {
    id: 'another-desktop-row', clientId: writes[1].requestId, type: 'userMessage', content: [{ type: 'text', text: '相同正文' }],
  } }], textAppends: [] });
  assert.equal(app.currentMessageReceipt.value, undefined);
  assert.equal(writes.length, 2);
});

test('正式消息先于原生接受回执到达时不重新显示待同步提示', async t => {
  const response = deferred();
  let requestId;
  const app = fixture(t, (_, options) => { requestId = JSON.parse(options.body).requestId; return response.promise; });
  app.capabilities.value.native = true;
  const sending = app.sendMessage('正式输入', 'now');
  app.applySnapshot({ thread: { id: 'child' }, turns: [{ id: 't', status: 'inProgress', items: [
    { id: 'official-item', clientId: requestId, type: 'userMessage', content: [{ type: 'text', text: '正式输入' }] },
  ] }], connection: 'live' });
  response.resolve({ accepted: true });
  await sending;
  assert.equal(app.turns.value[0].items.length, 1);
  assert.equal(app.currentMessageReceipt.value, undefined);
  assert.equal(app.pendingMessages.value.length, 0);
});

test('回执丢失只查原 ID，账本已接受可交接，缺记录时保留草稿和未决状态', async t => {
  for (const phase of ['accepted', 'missing']) {
    const writes = [], queries = [];
    const app = fixture(t, (_, options) => {
      writes.push(JSON.parse(options.body));
      throw new Error('回执丢失');
    }, undefined, url => {
      const id = new URL(url, 'http://fixture').searchParams.get('ids');
      queries.push(id);
      return { operations: [], results: [{ id, target: 'child', kind: 'message', phase }] };
    });
    app.capabilities.value.native = true;
    await app.send();
    assert.equal(writes.length, 1);
    assert.deepEqual(queries, [writes[0].requestId]);
    if (phase === 'accepted') {
      assert.equal(app.currentMessageReceipt.value.requestId, writes[0].requestId);
      assert.equal(app.error.value, '');
    } else {
      assert.equal(app.currentMessageReceipt.value, undefined);
      assert.equal(app.draft.value, '未发送的草稿');
      await app.send();
      assert.equal(writes.length, 1);
    }
  }
});
test('桌面入队回执无需等待队列快照即可移除本地发送气泡', async t => {
  const response = deferred();
  const app = fixture(t, () => response.promise);
  const send = app.sendMessage('稍后执行', 'now');
  assert.equal(app.pendingMessages.value.length, 1);
  response.resolve({ queued: true });
  await send;
  assert.equal(app.pendingMessages.value.length, 0);
  assert.deepEqual(app.queueSnapshots, []);
  assert.equal(app.notice.value, '');
  assert.equal(app.sending.value, false);
});

test('带图发送等待只影响本聊天，清空草稿仍可停止，切换发送不丢失原重试且更新等待所有请求', async t => {
  const first = deferred(), second = deferred(), posts = [];
  const queue = { revision: 'a'.repeat(64), messages: [] };
  const app = fixture(t, async (url, options) => {
    posts.push({ url, ...JSON.parse(options.body) });
    return posts.length === 1 ? first.promise : posts.length === 2 ? second.promise : { queued: true, queue };
  });
  const image = { id: 'c'.repeat(32) + '.png', url: '/api/images/photo.png', name: '截图.png', size: 12, type: 'image/png' };
  app.turns.value = [{ id: 'active-A', status: 'inProgress', items: [] }];
  const firstSend = app.sendMessage('A 的图片', 'queue', [image]);
  assert.equal(app.sending.value, true);
  app.draft.value = '';
  assert.equal(app.composerAction.value.kind, 'stop');
  assert.equal(app.composerAction.value.disabled, false);

  app.selectedId.value = 'second';
  await settled();
  app.draft.value = 'B 的文字';
  assert.equal(app.sending.value, false);
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(app.pendingMessages.value.length, 0);
  assert.equal(app.canReloadApp(), false);
  const secondSend = app.sendMessage('B 的文字', 'queue');
  assert.equal(app.sending.value, true);
  second.resolve({ queued: true, queue });
  await secondSend;
  assert.equal(app.sending.value, false);
  assert.equal(app.canReloadApp(), false);

  app.selectedId.value = 'child';
  await settled();
  app.turns.value = [{ id: 'active-A', status: 'inProgress', items: [] }];
  app.draft.value = '';
  assert.equal(app.sending.value, true);
  assert.equal(app.composerAction.value.kind, 'stop');
  assert.equal(app.composerAction.value.disabled, false);
  first.reject(new Error('A 的响应丢失'));
  await assert.rejects(firstSend, /响应丢失/);
  await assert.rejects(app.sendMessage('A 的图片', 'queue', [image]), /尚未确认/);
  assert.equal(posts.length, 2);
  assert.equal(app.sending.value, false);
  assert.equal(app.canReloadApp(), true);
});

test('只读问题可重载网页，可回复问题、打开面板和正在发送仍保留页面', t => {
  const app = fixture(t, () => assert.fail('刷新判断不应发送请求'));
  app.interactions.value = [{ id: 'read-only-question', replySupported: false }];
  assert.equal(app.canReloadApp(), true);
  app.interactions.value.push({ id: 'replyable-question', replySupported: true });
  assert.equal(app.canReloadApp(), false);
  app.capabilities.value.interactions = false;
  app.streamStatus.value = 'disconnected';
  assert.equal(app.canReloadApp(), false, '断线不丢弃可回复问题的答案草稿');
  app.interactions.value.pop();
  app.settingsOpen.value = true;
  assert.equal(app.canReloadApp(), false);
  app.settingsOpen.value = false;
  app.pendingSends.add('another-chat');
  assert.equal(app.canReloadApp(), false);
  app.pendingSends.clear();
  assert.equal(app.canReloadApp(), true);
});

test('网页重载使用全部图片草稿的可恢复性，已保存的失效引用不锁更新', t => {
  const app = fixture(t, () => assert.fail('刷新判断不应发送请求'));
  app.attachments.canReload.value = false;
  assert.equal(app.canReloadApp(), false, '另一聊天尚有只保存在内存中的图片');
  app.attachments.canReload.value = true;
  app.imageErrors.value = true;
  assert.equal(app.canReloadApp(), true, '已持久化失效引用可在刷新后恢复');
});

test('刷新前确认图片草稿保存成功，存储失败时保留文字与模型草稿', t => {
  const app = fixture(t, () => assert.fail('保存草稿不应投递消息'));
  app.modelDrafts.child = { model: 'fixture-model', thinking: 'high' };
  let attempts = 0;
  app.attachments.saveDrafts = () => ++attempts > 1;
  assert.equal(app.preserveBeforeReload(), false);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.deepEqual(app.modelDrafts.child, { model: 'fixture-model', thinking: 'high' });
  assert.equal(app.preserveBeforeReload(), true);
  assert.equal(attempts, 2);
});

test('离开底部即提供返回入口，阅读时保留位置，点击后立即恢复输出跟随', async t => {
  const app = fixture(t, async () => ({}));
  app.turns.value = turns(1, 20);
  app.scroller.value.scrollTop = 25;
  app.onScroll();
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.newOutput.value, true);
  app.applySnapshot({ thread: { id: 'child' }, turns: turns(20, 21), connection: 'live' });
  await settled();
  assert.equal(app.scroller.value.scrollTop, 25);
  const jump = app.scrollBottom(true);
  assert.equal(app.stickToBottom.value, true);
  await jump;
  assert.equal(app.scroller.value.scrollTop, app.scroller.value.scrollHeight);
  assert.equal(app.newOutput.value, false);
  app.applySnapshot({ thread: { id: 'child' }, turns: turns(21, 22), connection: 'live' });
  await settled();
  assert.equal(app.scroller.value.scrollTop, app.scroller.value.scrollHeight);
});

test('连续定位保留最初读处，提问刻度跟随命中行，回最新和切会话清除定位', async t => {
  const app = fixture(t, () => assert.fail('查找只读已加载内容'));
  app.turns.value = turns(1, 20);
  const list = app.scroller.value;
  list.scrollTop = 820;
  app.locateMessage('turn-7', 'turn-7-row');
  app.onScroll();
  assert.equal(app.readingTurn.value, 'turn-7');
  assert.equal(list.scrollTop, 6 * 240 - 58);
  assert.equal(app.newOutput.value, true);
  app.locateMessage('turn-2', 'turn-2-row');
  app.returnToReading();
  assert.equal(list.scrollTop, 820);
  assert.equal(app.returnPlace.value, undefined);
  app.locateMessage('turn-5', 'turn-5-row');
  app.jumpToLatest({ type: 'click' });
  await settled();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.newOutput.value, false);
  app.locateMessage('turn-3', 'turn-3-row');
  assert.equal(app.returnPlace.value, 'latest');
  app.returnToReading();
  await settled();
  assert.equal(list.scrollTop, list.scrollHeight);
  app.locateMessage('turn-3', 'turn-3-row');
  app.selectedId.value = 'other';
  await settled();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.readingTurn.value, '');
});

test('图片短评按附件和标注的顺序随原图发出，不覆盖正文', async t => {
  const sent = [];
  const app = fixture(t, async (_, options) => { sent.push(JSON.parse(options.body)); return { accepted: true }; });
  app.draft.value = '请核对';
  const images = ['b', 'c'].map(id => ({ id: id.repeat(32) + '.png', name: '图.png', size: 12, type: 'image/png' }));
  images[1].notes = [{ x: 12.5, y: 20, text: '左上' }, { x: 100, y: 99, text: '右下' }];
  app.draftImages.value = images;
  await app.send();
  assert.deepEqual(sent[0].images, images.map(image => image.id));
  assert.equal(sent[0].prompt, '请核对\n\n图片 2 标注 1（距左 12.5%，距顶 20%）左上\n图片 2 标注 2（距左 100%，距顶 99%）右下');
});

test('从上翻的长聊天进入空草稿不沿用旧的回最新按钮', async t => {
  const app = fixture(t, () => assert.fail('切换草稿不发送'));
  app.turns.value = turns(1, 20);
  app.scroller.value.scrollTop = 25;
  app.onScroll();
  assert.equal(app.newOutput.value, true);
  app.selectedId.value = '';
  app.turns.value = [];
  app.newChat.value = true;
  app.scrollBottom();
  await settled();
  assert.equal(app.newOutput.value, false);
  assert.equal(app.stickToBottom.value, true);
});

test('惯性滑动吞掉 click 时主触点松开可回最新，鼠标和键盘仍走 click', async t => {
  const app = fixture(t, () => assert.fail('滚动不会写入'));
  app.turns.value = turns(1, 20);
  const list = app.scroller.value;
  list.scrollTop = 800;
  app.onScroll();
  app.jumpToLatest({ type: 'pointerup', pointerType: 'mouse', isPrimary: true });
  app.jumpToLatest({ type: 'pointerup', pointerType: 'touch', isPrimary: false });
  await settled();
  assert.equal(list.scrollTop, 800);
  app.jumpToLatest({ type: 'pointerup', pointerType: 'touch', isPrimary: true });
  await settled();
  assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(app.newOutput.value, false);
  list.scrollTop = 500;
  app.onScroll();
  app.jumpToLatest({ type: 'click' });
  await settled();
  assert.equal(list.scrollTop, list.scrollHeight);
});

test('轻微上翻暂停流式跟随，视口变化保留跟随，手动回到底部可恢复', async t => {
  const app = fixture(t, () => assert.fail('滚动不会写入'));
  app.turns.value = turns(1, 20);
  const list = app.scroller.value;
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  list.clientHeight -= 70;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true, '键盘或布局改变可视高度时继续跟随');
  list.clientHeight -= 70;
  list.scrollTop -= 60;
  app.onScroll();
  assert.equal(app.stickToBottom.value, false, '视口缩短时同一帧发生的主动上翻也应保留');
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  app.beginReadingScroll({ deltaY: -60 });
  list.scrollTop -= 60;
  const readingTop = list.scrollTop;
  app.turns.value = [...app.turns.value, ...turns(21, 21)];
  app.scrollBottom();
  await settled();
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.newOutput.value, true);
  assert.equal(list.scrollTop, readingTop, '同一帧到达的流式内容不能覆盖上翻');
  app.beginReadingScroll({ deltaY: 240 });
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true);
  app.turns.value = [...app.turns.value, ...turns(22, 22)];
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, list.scrollHeight);
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  list.scrollTop -= 60;
  app.onScroll();
  assert.equal(app.stickToBottom.value, false, '拖动滚动条也停止跟随');
  await app.scrollBottom(true);
  assert.equal(list.scrollTop, list.scrollHeight, '已有的回到最新仍可强制跟随');
});

const navigationMethods = new Set([
  'onNavigationScroll', 'onNavigationScrollEnd', 'measureNavigation', 'alignNavigation',
  'onViewportResize', 'resizeComposer', 'finishUsageExit', 'onNavigationPointerDown',
]);
const navigationDeclarations = new Set([
  'view', 'navigationStart', 'chatStart', 'usageStart', 'navigationTarget', 'navigationTimer', 'navigationTouching', 'catalogScope',
]);
const navigationScript = ast.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return navigationMethods.has(node.name?.text);
  return ts.isVariableStatement(node)
    && node.declarationList.declarations.some(entry => navigationDeclarations.has(entry.name.getText(ast))
      || entry.initializer?.getText(ast).startsWith('useAppViewport('));
}).map(node => node.getText(ast)).join('\n');
const viewportScript = readFileSync(new URL('../../apps/mobile/src/useAppViewport.ts', import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/, '').replace('export function', 'function');
const compiledNavigation = ts.transpileModule(navigationScript + '\n' + viewportScript, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function navigationFixture({ nativeScrollEnd = true, initialView = 'chat', hasConversation = true,
  initialMeasure = true, scrollLeft = initialView === 'chat' ? 390 : 0, paddingLeft = 0 } = {}) {
  const calls = [], frames = new Map();
  let frameId = 0;
  const measurements = { styleReads: 0, offsetReads: 0, composerReads: 0, heights: [], scrolls: [] };
  const layout = { width: 390, paddingLeft, hasConversation };
  const navigationPane = { get offsetLeft() { measurements.offsetReads++; return layout.paddingLeft; } };
  const chatPane = { get offsetLeft() { measurements.offsetReads++; return layout.hasConversation ? layout.width + layout.paddingLeft : 0; } };
  const usageReturnToChat = ref(false), usagePresented = ref(initialView === 'usage');
  const usagePane = { get offsetLeft() { measurements.offsetReads++; return layout.width * (usageReturnToChat.value && layout.hasConversation ? 2 : 1) + layout.paddingLeft; } };
  const shell = ref({
    scrollLeft, ...(nativeScrollEnd ? { onscrollend: null } : {}),
    querySelector: selector => selector === '.navigation-pane' ? navigationPane : selector === '.usage-pane' ? usagePane : chatPane,
    scrollTo(options) { measurements.scrolls.push(options); this.scrollLeft = options.left; },
  });
  const navigationOpen = ref(initialView !== 'chat'), usageOpen = ref(initialView === 'usage');
  const selectedId = ref(hasConversation ? 'thread' : ''), newChat = ref(false);
  const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0 });
  const viewportStyles = new Map();
  const document = Object.assign(new EventTarget(), {
    activeElement: null, hidden: false,
    documentElement: {
      clientHeight: 844,
      style: {
        setProperty: (name, value) => viewportStyles.set(name, value),
        removeProperty: name => viewportStyles.delete(name),
      },
    },
  });
  const window = Object.assign(new EventTarget(), {
    visualViewport: viewport, innerWidth: 390, innerHeight: 844, scrollY: 0,
    scrollTo({ top }) { this.scrollY = top; },
    setTimeout, clearTimeout,
    requestAnimationFrame(callback) { const id = ++frameId; frames.set(id, callback); return id; },
    cancelAnimationFrame: id => frames.delete(id),
  });
  const composer = ref({ element: {
    isContentEditable: true,
    style: { set height(value) { measurements.heights.push(value); } },
    get scrollHeight() { measurements.composerReads++; return 80; },
  } });
  const bindings = {
    shell, navigationOpen, usageOpen, usagePresented, usageReturnToChat, nextTick, selectedId, newChat, composer, computed, ref,
    props: { desktopWorkspace: false }, archivedCatalog: ref(false), searchOpen: ref(false),
    window, document, conversationHistory: { reset() {} }, onMounted: callback => callback(), onScopeDispose() {},
    matchMedia: () => ({ matches: false }), updateAddress() {}, scrollBottom() {}, restoreHistoryAnchor() {},
    historyLayoutWidth: ref(0), scroller: ref(null),
    getComputedStyle(element) {
      if (element?.isContentEditable) return { maxHeight: '150px' };
      measurements.styleReads++;
      return { paddingLeft: String(layout.paddingLeft) };
    },
    closeUsage() { calls.push('close-usage'); usageOpen.value = false; navigationOpen.value = !usageReturnToChat.value; },
    openProjects() { calls.push('projects'); usageOpen.value = false; navigationOpen.value = true; },
    backToPrevious() { calls.push('back'); navigationOpen.value = true; },
  };
  const app = new Function(...Object.keys(bindings), compiledNavigation
    + '\nreturn { ' + [...navigationMethods].join(', ') + ', view, keyboardOpen };')(...Object.values(bindings));
  if (initialMeasure) app.measureNavigation();
  function clearMeasurements() {
    measurements.styleReads = 0;
    measurements.offsetReads = 0;
    measurements.composerReads = 0;
    measurements.heights.length = 0;
    measurements.scrolls.length = 0;
  }
  clearMeasurements();
  return { ...app, shell, navigationOpen, usageOpen, usagePresented, usageReturnToChat, selectedId, newChat, calls, layout,
    viewport, viewportStyles, document, window, composer, measurements, clearMeasurements,
    flushFrame() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); },
  };
}

test('原生 scrollend 等待手势结束，边界停顿和快速反向不会提前返回', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = navigationFixture();
  app.shell.value.scrollLeft = 0;
  app.onNavigationScroll();
  t.mock.timers.tick(500);
  assert.equal(app.view.value, 'chat');
  assert.deepEqual(app.calls, []);

  app.shell.value.scrollLeft = 390;
  app.onNavigationScroll();
  t.mock.timers.tick(500);
  app.onNavigationScrollEnd();
  assert.deepEqual(app.calls, []);

  app.shell.value.scrollLeft = 0;
  app.onNavigationScroll();
  app.onNavigationScrollEnd();
  app.onNavigationScrollEnd();
  assert.equal(app.view.value, 'projects');
  assert.deepEqual(app.calls, ['back']);
});

test('不支持 scrollend 时重置吸附计时，采用反向后的最终页面', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = navigationFixture({ nativeScrollEnd: false });
  app.shell.value.scrollLeft = 0;
  app.onNavigationScroll();
  t.mock.timers.tick(100);
  app.shell.value.scrollLeft = 390;
  app.onNavigationScroll();
  t.mock.timers.tick(179);
  assert.deepEqual(app.calls, []);
  t.mock.timers.tick(1);
  assert.equal(app.view.value, 'chat');

  app.shell.value.scrollLeft = 0;
  app.onNavigationScroll();
  t.mock.timers.tick(180);
  assert.equal(app.view.value, 'projects');
  assert.deepEqual(app.calls, ['back']);
});

test('原生滑动已经落位时，对齐不重新读布局或启动平滑滚动', () => {
  const app = navigationFixture();
  app.shell.value.scrollLeft = 391;
  app.alignNavigation(true);
  app.shell.value.scrollLeft = 0;
  app.onNavigationScrollEnd();
  assert.equal(app.view.value, 'projects');
  app.alignNavigation(true);
  assert.equal(app.measurements.styleReads, 0);
  assert.equal(app.measurements.offsetReads, 0);
  assert.deepEqual(app.measurements.scrolls, []);
});

test('根列表位于零点，首次显示聊天测量真实位置', () => {
  const app = navigationFixture({ initialView: 'projects', hasConversation: false,
    initialMeasure: false, scrollLeft: 0, paddingLeft: 12 });
  app.alignNavigation();
  assert.deepEqual(app.measurements.scrolls, []);

  app.clearMeasurements();
  app.layout.hasConversation = true;
  app.newChat.value = true;
  app.navigationOpen.value = false;
  app.alignNavigation(true);
  assert.ok(app.measurements.offsetReads > 0);
  assert.deepEqual(app.measurements.scrolls, [{ left: 390, behavior: 'smooth' }]);
});

test('选项目的平滑滚动中断时回到草稿，手势返回仍交给目录', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const hasEndEvent of [true, false]) {
    const app = navigationFixture({ initialView: 'projects' });
    app.selectedId.value = '';
    app.newChat.value = true;
    app.navigationOpen.value = false;
    app.alignNavigation(true);
    app.shell.value.scrollLeft = 180;
    app.onNavigationScroll();
    if (hasEndEvent) app.onNavigationScrollEnd();
    t.mock.timers.tick(500);
    assert.deepEqual(app.measurements.scrolls, [{ left: 390, behavior: 'smooth' }, { left: 390, behavior: 'instant' }]);
    assert.equal(app.view.value, 'chat');
    app.onNavigationPointerDown({ pointerType: 'touch' });
    app.shell.value.scrollLeft = 0;
    app.onNavigationScrollEnd();
    assert.deepEqual(app.calls, ['back']);
  }
});

test('键盘只改变高度时不打断横向拖动，宽度变化才重测并对齐页面', () => {
  const app = navigationFixture();
  app.flushFrame();
  app.clearMeasurements();

  app.document.activeElement = app.composer.value.element;
  app.shell.value.scrollLeft = 190;
  app.viewport.height = 540;
  app.viewport.offsetTop = 20;
  app.viewport.dispatchEvent(new Event('resize'));
  app.flushFrame();
  assert.equal(app.viewportStyles.get('--app-height'), '540px');
  assert.equal(app.viewportStyles.get('--viewport-top'), '20px');
  assert.equal(app.viewportStyles.get('--safe-bottom-visible'), '0px');
  assert.equal(app.shell.value.scrollLeft, 190);
  assert.equal(app.measurements.offsetReads, 0);
  assert.deepEqual(app.measurements.scrolls, []);

  app.clearMeasurements();
  app.viewport.width = 844;
  app.viewport.height = 390;
  app.window.innerHeight = app.document.documentElement.clientHeight = 390;
  app.layout.width = 640;
  app.window.dispatchEvent(new Event('resize'));
  app.flushFrame();
  assert.ok(app.measurements.offsetReads > 0);
  assert.deepEqual(app.measurements.scrolls, [{ left: 640, behavior: 'instant' }]);
});

test('键盘收起和切回前台后清除残留的视口偏移与高度', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = navigationFixture();
  app.flushFrame();
  const composer = app.composer.value.element;
  app.document.activeElement = composer;
  Object.assign(app.viewport, { height: 540, offsetTop: 62 });
  app.viewport.dispatchEvent(new Event('resize'));
  app.flushFrame();
  assert.equal(app.keyboardOpen.value, true);
  assert.equal(app.viewportStyles.get('--viewport-top'), '62px');

  app.document.activeElement = null;
  app.document.dispatchEvent(new Event('focusout'));
  app.flushFrame();
  assert.equal(app.keyboardOpen.value, true);
  app.viewport.height = 844;
  app.window.scrollY = 62;
  app.viewport.dispatchEvent(new Event('resize'));
  app.flushFrame();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.viewportStyles.size, 0);
  assert.equal(app.window.scrollY, 0);

  app.document.activeElement = composer;
  app.viewport.height = 540;
  app.viewport.dispatchEvent(new Event('resize'));
  app.flushFrame();
  app.document.hidden = true;
  app.document.dispatchEvent(new Event('visibilitychange'));
  app.viewport.height = 844;
  app.viewport.dispatchEvent(new Event('scroll'));
  app.flushFrame();
  assert.equal(app.viewportStyles.get('--viewport-top'), '62px');
  app.document.hidden = false;
  app.window.dispatchEvent(new Event('pageshow'));
  app.flushFrame();
  assert.equal(app.keyboardOpen.value, false);
  assert.equal(app.viewportStyles.size, 0);
});

test('列表与用量页不测量隐藏输入框，回到聊天后仍按内容调整高度', () => {
  const app = navigationFixture({ initialView: 'projects' });
  app.resizeComposer();
  app.usageOpen.value = true;
  app.resizeComposer();
  assert.equal(app.measurements.composerReads, 0);
  assert.deepEqual(app.measurements.heights, []);

  app.usageOpen.value = false;
  app.navigationOpen.value = false;
  app.resizeComposer();
  assert.equal(app.measurements.composerReads, 1);
  assert.deepEqual(app.measurements.heights, ['80px']);
});

test('根列表右滑不打开用量，用量右滑遵循原入口', () => {
  const root = navigationFixture({ initialView: 'projects' });
  root.onNavigationScrollEnd();
  assert.deepEqual(root.calls, []);
  for (const fromChat of [false, true]) {
    const app = navigationFixture({ initialView: 'usage' });
    app.usageReturnToChat.value = fromChat;
    app.shell.value.scrollLeft = fromChat ? 390 : 0;
    app.onNavigationScrollEnd();
    assert.deepEqual(app.calls, ['close-usage']);
    assert.equal(app.view.value, fromChat ? 'chat' : 'projects');
    app.onNavigationScrollEnd();
    assert.deepEqual(app.calls, ['close-usage']);
    assert.equal(app.usagePresented.value, false);
  }
});

test('用量尚未滑入就返回时取消旧滚动，移除页面后仍对齐来源', async () => {
  const app = navigationFixture({ initialView: 'projects' });
  app.usagePresented.value = true;
  app.alignNavigation(true);
  assert.equal(app.usagePresented.value, false);
  assert.deepEqual(app.measurements.scrolls, [{ left: 0, behavior: 'instant' }]);
  await nextTick();
  assert.equal(app.shell.value.scrollLeft, 0);
  assert.equal(app.view.value, 'projects');
});

test('打开用量时忽略前一段滚动的结束事件，手势仍可中断进入动画', () => {
  const app = navigationFixture({ initialView: 'usage' });
  app.alignNavigation(true);
  app.shell.value.scrollLeft = 0;
  app.onNavigationScrollEnd();
  assert.equal(app.view.value, 'usage');
  assert.deepEqual(app.calls, []);
  app.onNavigationPointerDown({ pointerType: 'touch' });
  app.onNavigationScrollEnd();
  assert.equal(app.view.value, 'projects');
  assert.deepEqual(app.calls, ['close-usage']);
});

test('正文加载到当前可见聊天后才标记已读，后台和切换后的旧快照不消费未读', async t => {
  const app = fixture(t, () => assert.fail('已读使用独立的管理边界'));
  const value = { thread: { id: 'child', title: '未读聊天', isUnread: true }, turns: [], connection: 'live', capabilities: { threadReadState: true } };
  app.applySnapshot(structuredClone(value));
  assert.equal(app.readMarks.length, 0, '等待正文提交到页面');
  await settled();
  assert.deepEqual(app.readMarks, ['child']);
  assert.equal(app.selectedThread.value.isUnread, false);
  app.document.hidden = true;
  app.applySnapshot(structuredClone(value));
  await settled();
  assert.equal(app.readMarks.length, 1);
  app.document.hidden = false;
  app.managementOpen.value = true;
  app.applySnapshot(structuredClone(value));
  await settled();
  assert.equal(app.readMarks.length, 1, '管理面板中标未读时不自动消费');
  app.managementOpen.value = false;
  app.applySnapshot(structuredClone(value));
  app.selectedId.value = 'other';
  await settled();
  assert.equal(app.readMarks.length, 1);
});

test('连接等待中可切换电脑并保存草稿，未完成写入、内存图片或存储失败时保留原工作区', t => {
  const app = fixture(t, () => assert.fail('切换检查不应发送请求'));
  app.booting.value = true;
  assert.equal(app.canReloadApp(), false, '连接初始化仍阻止自动刷新');
  app.pendingSends.add('child');
  assert.equal(app.prepareDeviceSwitch(), false);
  app.pendingSends.clear();
  app.attachments.canReload.value = false;
  assert.equal(app.prepareDeviceSwitch(), false);
  app.attachments.canReload.value = true;
  app.attachments.saveDrafts = () => false;
  assert.equal(app.prepareDeviceSwitch(), false);
  assert.equal(app.draft.value, '未发送的草稿');
  app.attachments.saveDrafts = () => true;
  assert.equal(app.prepareDeviceSwitch(), true);
});
