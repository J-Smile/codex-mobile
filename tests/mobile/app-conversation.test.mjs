import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import { submissionFixture, emptyOperations } from '../fixtures/submission.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { computed, effectScope, isReactive, nextTick, reactive, ref, shallowRef, watch } from 'vue';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { mergeStreamUpdate, useThreadStream } from '../../apps/mobile/src/core/useThreadStream.ts';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';
import { threadActive } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';
import { chatCreationRequestText } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { captureReadingPlace, restoreReadingPlace } from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { delegationPrompt, subagentTargets } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';

// 只擦除类型，使用页面的实际脚本与切换监听，不另写历史或发送实现。
const pageSource = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
const source = pageSource.split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['mergeTurns', 'cancelHistory', 'reconcilePending', 'applySnapshot', 'applyUpdate', 'loadOlder', 'activateConversation', 'openProjects', 'send', 'sendMessage', 'resumeTurn', 'scrollBottom', 'onScroll', 'canReloadApp', 'prepareDeviceSwitch', 'preserveBeforeReload', 'submissionContext', 'submissionReason']);
const declarations = new Set(['turns', 'view', 'afterSearchClosed', 'historyRequest', 'historyGap', 'restoringFrame', 'bottomScroll', 'bottomScrollKey', 'visibleConnectionError', 'visibleError', 'directSubagentInputError', 'subagentInputRejected', 'retryMessages', 'pendingSends', 'sending', 'draftKey', 'draft', 'hasMessage', 'active', 'resumableTurn', 'composerAction', 'conversationHistory', 'firstTurnPending', 'createdThread', 'createdDrafts', 'sendDisabledReason']);
methods.add('captureDraft');
declarations.add('shouldQueue');
declarations.add('currentOperation');
methods.add('deferUntilSearchCloses');
declarations.add('arrivingTurns');
declarations.add('runningTurn');
declarations.add('delegationTargets');
for (const name of ['threadCwd', 'livePresentation', 'turnPresentation', 'deferredTurnCount']) declarations.add(name);
methods.add('knownThread');
for (const name of ['onPageVisibility', 'retryDesktopConnection', 'loadOperations']) methods.add(name);
for (const name of ['previewRefresh', 'operationCheck', 'operationsReady', 'unresolvedOperations']) declarations.add(name);
for (const name of ['visiblePending', 'pendingBubbles', 'sendingNativeText', 'currentMessageReceipt']) declarations.add(name);
methods.add('clearSubmittedDraft');
methods.add('delegate');
methods.add('openDelegation');
methods.add('closeDelegation');
declarations.add('delegationUnavailable');
for (const name of ['retryImage', 'removeImage', 'manageFromList', 'canRestorePanelFocus', 'finishManagementClose', 'switchCatalog']) methods.add(name);
for (const name of ['openGoal', 'finishGoalClose', 'restoreComposerFocus']) methods.add(name);
declarations.add('goalOpener');
declarations.add('interactionState');
for (const name of ['openManagement', 'closeManagement', 'managedThread', 'openNotifiedThread', 'openThread', 'threadProjectId', 'updateThread', 'updateCatalogThread', 'removeCatalogThread']) methods.add(name);
for (const name of ['managementCatalog', 'managementThread', 'managementPending', 'managementTarget', 'restoreManagementFocus', 'currentCatalog']) declarations.add(name);
methods.add('readVisibleThread');
declarations.add('markingRead');
methods.add('captureHistoryAnchor');
for (const name of ['cancelHistoryLoad', 'historyBeforeGap', 'historyBoundary', 'syncHistoryGap']) methods.add(name);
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
    && ['selectedId', '[view, authenticated]', 'currentMessageReceipt', '() => managementCatalog.value?.threads.value'].includes(node.expression.arguments[0]?.getText(ast));
}).map(node => node.getText(ast)).join('\n');
const script = stripTypeScriptTypes(selected);

function fixture(t, request, voice = { clear() {}, busy: ref(false) }, operations = emptyOperations) {
  const queueSnapshots = [];
  const streamResumptions = [];
  const readMarks = [];
  function catalog(threads = shallowRef([])) {
    return {
      threads, statuses: ref(), refresh() {},
      updateCatalogThread(change) {
        threads.value = threads.value.map(row => row.id === change.id ? { ...row, ...change } : row);
      },
      removeCatalogThread(id) { threads.value = threads.value.filter(row => row.id !== id); },
    };
  }
  const state = {
    creationSource: ref('source'),
    capabilities: ref({ send: true, create: true, resume: true, interrupt: true, images: true, queue: true }),
    modelSelection: ref({}), modelPicker: ref(), modelDrafts: reactive({}),
    authenticated: ref(true), selectedId: ref('child'), selectedProjectId: ref('project'),
    selectedThread: ref({ id: 'child', title: '子对话' }), threads: shallowRef([]),
    archiveCatalog: catalog(), searchCatalog: catalog(), projects: ref([]), search: ref(''), chatMenuTrigger: shallowRef(),
    archivedCatalog: ref(false), normalProjectId: ref('project'), archivedProjectId: ref(''),
    archiveToggle: shallowRef(), searchToggle: shallowRef(), composerPlus: shallowRef(), interactionReplies: ref({ pending: [] }),
    props: reactive({ desktopWorkspace: false }), dockedChatPanel: ref(false),
    theme: ref('light'), historyLayoutWidth: ref(390), markdownPreview: shallowRef(), markdownPreviewFailed: ref(false),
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
    readRetryMessages: () => [], persistRetryMessages() {}, ApiError: class ApiError extends Error {},
    ...state, useCreatedThread, captureReadingPlace, restoreReadingPlace, request, computed, reactive, ref, shallowRef, nextTick, watch, threadUrl, mergeStreamUpdate,
    normalCatalog: catalog(state.threads), subagentTargets, emit() {},
    requestAnimationFrame: callback => { void nextTick(callback); return 1; },
    composeDraftContext, splitDraftContext, chatCreationRequestText,
    location: { origin: 'https://example.test' },
    messageQueue: { acceptSnapshot: (...args) => queueSnapshots.push(args) },
    notifications: { busy: ref(false) }, desktopUpgrade: { reconnecting: ref(false) }, attachments: {
      hasPendingUploads: ref(false), canReload: ref(true), saveDrafts: () => true, readyImages: () => state.draftImages.value,
      clear: (threadId, ids) => {
        if (threadId === state.selectedId.value) state.draftImages.value = state.draftImages.value.filter(image => !ids.includes(image.id));
      },
    }, document: Object.assign(new EventTarget(), { hidden: false, body: {}, querySelector: () => null }),
    createChat: () => assert.fail('空输入不应创建对话'),
    useConversationHistory: options => ({ ...options, reset() {} }), showConversationLinkError: assert.fail,
    markThreadRead: async thread => { readMarks.push(thread.id); },
    saveDrafts: () => true, saveModelDrafts: () => true,
    updateAddress() {}, alignNavigation() {}, resizeComposer() {}, preloadMarkdownPreview: async () => {},
    resumeStream: () => streamResumptions.push(state.selectedId.value),
    clearConversation: () => { state.selectedId.value = ''; state.turns.value = []; },
  };
  let readContext;
  const submissions = submissionFixture(t, (call, init) => call.url.startsWith('/api/operations') ? operations(call.url) : request(call.url, init), [], target => readContext(target));
  submissions.operationsReady.value = true;
  bindings.submissions = submissions;
  const scope = effectScope();
  const app = scope.run(() => new Function(...Object.keys(bindings), script
    + '\nreturn { ' + [...methods].join(', ') + ', managementThread, managementPending, normalCatalog, delegationUnavailable, turns, arrivingTurns, turnPresentation, deferredTurnCount, delegationTargets, readingTurn, returnPlace, sending, pendingSends, draft, hasMessage, composerAction, resumableTurn, visibleError, subagentInputRejected, pendingBubbles, sendingNativeText, currentMessageReceipt, capture: conversationHistory.capture };')(...Object.values(bindings)));
  state.turns = app.turns;
  readContext = app.submissionContext;
  t.after(() => { app.cancelHistory(); scope.stop(); });
  return { ...app, ...state, submissions, queueSnapshots, streamResumptions, readMarks, document: bindings.document, attachments: bindings.attachments };
}

function turns(from, through, prefix = 'turn-') {
  return Array.from({ length: through - from + 1 }, (_, index) => ({ id: prefix + (from + index), status: 'completed', items: [] }));
}
const ids = entries => entries.map(entry => entry.id);

test('聊天标题更新时复用轮次参数，主题、目录、可见性和宽度变化时同步更新', t => {
  const app = fixture(t, assert.fail);
  const initial = app.turnPresentation.value;
  assert.deepEqual(initial, { threadId: 'child', theme: 'light', cwd: undefined, live: true, layoutWidth: 390 });
  app.applyUpdate({ connection: 'live', thread: { id: 'child', title: '新标题' }, turns: [], updates: [] });
  assert.equal(app.turnPresentation.value, initial);
  app.theme.value = 'dark';
  assert.equal(app.turnPresentation.value.theme, 'dark');
  app.selectedThread.value.cwd = '/project';
  assert.equal(app.turnPresentation.value.cwd, '/project');
  app.historyLayoutWidth.value = 844;
  assert.equal(app.turnPresentation.value.layoutWidth, 844);
  app.streamStatus.value = 'disconnected';
  assert.equal(app.turnPresentation.value.live, false);
  app.streamStatus.value = 'checking';
  assert.equal(app.turnPresentation.value.live, true);
  app.usagePresented.value = true;
  assert.equal(app.turnPresentation.value.live, false);
  app.usagePresented.value = false;
  app.selectedId.value = 'other';
  assert.equal(app.turnPresentation.value.threadId, 'other');
  assert.equal(app.turnPresentation.value.cwd, undefined);
});

test('手机等正文排版确定后才延迟最近十二轮以外的布局，桌面始终即时排版', t => {
  const app = fixture(t, assert.fail);
  app.turns.value = turns(1, 13);
  assert.equal(app.deferredTurnCount.value, 0);
  app.markdownPreviewFailed.value = true;
  assert.equal(app.deferredTurnCount.value, 1);
  app.markdownPreviewFailed.value = false;
  app.markdownPreview.value = {};
  assert.equal(app.deferredTurnCount.value, 1);
  app.turns.value = turns(1, 12);
  assert.equal(app.deferredTurnCount.value, 0);
  app.turns.value = turns(1, 60);
  assert.equal(app.deferredTurnCount.value, 48);
  app.props.desktopWorkspace = true;
  assert.equal(app.deferredTurnCount.value, 0);
});

test('多处补页按后一轮定位，重叠和重复轮次不改变原有顺序', t => {
  const app = fixture(t, assert.fail);
  const [first, third, fifth, seventh] = [1, 3, 5, 7].map(i => turns(i, i)[0]);
  const updated = { ...third, status: 'interrupted' };
  const merged = app.mergeTurns([first, third, fifth, seventh],
    [turns(2, 2)[0], updated, ...turns(4, 4), fifth, ...turns(6, 8)]);
  assert.deepEqual(ids(merged), ids(turns(1, 8)));
  assert.equal(merged[0], first);
  assert.equal(merged[2], updated);
  assert.equal(third.status, 'completed');
  assert.deepEqual(ids(app.mergeTurns(merged, [...turns(3, 6), ...turns(4, 7)])), ids(merged));
});

test('重连窗口完全错开时不逐轮重扫历史，只补一次缺页且不重播旧回复', async t => {
  const requests = [];
  const app = fixture(t, async url => { requests.push(url); return page(1000, 1001, null); });
  app.selectedId.value = 'parent';
  let reads = 0;
  app.turns.value = turns(1, 1000).map(({ id, ...turn }) => ({ ...turn, get id() { reads++; return id; } }));
  app.applySnapshot(snapshot(1002, 1027, 'before-1002'), true);
  assert.ok(reads < 5000, `无重叠窗口读取了 ${reads} 次历史轮次 ID`);
  await settled();
  assert.deepEqual(requests, ['/api/threads/parent/history?items=1&parts=1&cursor=before-1002']);
  assert.deepEqual(ids(app.turns.value), ids(turns(1, 1027)));
  assert.equal(app.arrivingTurns.size, 0);
});

test('完整首帧只做合并，末尾窗口重连或追加一轮时不额外遍历更早的缓存', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  let reads = 0;
  const history = turns(1, 1000).map(({ id, ...turn }) => ({ ...turn, get id() { reads++; return id; } }));
  for (const frame of [snapshot(1, 1000, null), snapshot(981, 1000, 'before-981'), snapshot(981, 1001, 'before-981')]) {
    reads = 0;
    app.mergeTurns(history, frame.turns);
    const mergeReads = reads;
    reads = 0;
    app.turns.value = history;
    const appended = frame.turns.at(-1).id === 'turn-1001';
    app.applySnapshot(frame, !appended);
    assert.ok(reads - mergeReads <= (frame.nextCursor ? frame.turns.length : 0), `合并外又读取了 ${reads - mergeReads} 次缓存轮次 ID`);
    assert.equal(app.turns.value.length, appended ? 1001 : 1000);
    assert.deepEqual([...app.arrivingTurns], appended ? ['turn-1001'] : []);
  }
});

test('首屏和无效增量不标记新回复，实时快照与增量只标记追加轮次', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  app.applySnapshot(snapshot(1, 3, null), true);
  const update = { connection: 'live', thread: { id: 'parent' }, updates: [],
    turns: [{ id: 'next', status: 'inProgress', itemOrder: [] }] };
  assert.throws(() => app.applyUpdate({ ...update, textAppends: [{ turnId: 'next', itemId: 'missing', offset: 0, text: '缺少基线' }] }), /重新同步/);
  assert.equal(app.arrivingTurns.size, 0);
  app.applySnapshot(snapshot(2, 4, 'older'));
  app.applyUpdate(update);
  assert.deepEqual([...app.arrivingTurns], ['turn-4', 'next']);
});

test('手机收起委派面板后不扫描历史，重开和桌面面板显示最新子对话', t => {
  const app = fixture(t, assert.fail);
  let reads = 0;
  const turn = { id: 'turn', get items() {
    reads++;
    return [{ id: 'agent', type: 'subAgentActivity', agentThreadId: 'agent-chat', kind: 'started' }];
  } };
  app.turns.value = [turn];
  assert.deepEqual(app.delegationTargets.value, []);
  assert.equal(reads, 0);
  app.delegationOpen.value = true;
  const opened = app.delegationTargets.value;
  assert.deepEqual(ids(opened), ['agent-chat']);
  app.delegationOpen.value = false;
  app.chatMenu.value = true;
  app.turns.value = [turn, ...turns(1, 10)];
  assert.equal(app.delegationTargets.value, opened);
  assert.equal(reads, 1);
  app.chatMenu.value = false;
  app.turns.value = turns(1, 10);
  app.delegationOpen.value = true;
  assert.deepEqual(app.delegationTargets.value, []);
  app.delegationOpen.value = false;
  app.props.desktopWorkspace = true;
  app.dockedChatPanel.value = true;
  app.turns.value = [turn];
  assert.deepEqual(ids(app.delegationTargets.value), ['agent-chat']);
  app.turns.value = [];
  assert.deepEqual(app.delegationTargets.value, []);
  app.dockedChatPanel.value = false;
  app.turns.value = [turn];
  assert.deepEqual(app.delegationTargets.value, []);
  app.chatMenu.value = true;
  assert.deepEqual(ids(app.delegationTargets.value), ['agent-chat']);
});

test('切聊天沿用搜索、归档和普通目录的优先顺序', t => {
  const app = fixture(t, assert.fail);
  const thread = { id: 'target', title: '普通' };
  app.threads.value = [thread];
  app.archiveCatalog.threads.value = [{ ...thread, title: '归档' }];
  app.searchCatalog.threads.value = [{ ...thread, title: '搜索' }];
  app.selectedId.value = thread.id;
  assert.equal(app.selectedThread.value.title, '搜索');
  app.searchCatalog.threads.value = [];
  assert.equal(app.knownThread(thread.id).title, '归档');
  app.archiveCatalog.threads.value = [];
  assert.equal(app.knownThread(thread.id).title, '普通');
  assert.equal(app.knownThread('unknown'), undefined);
});

test('右键管理跟随来源目录的同一行，旧搜索命中和别的聊天不能覆盖新置顶或状态', t => {
  const app = fixture(t, assert.fail);
  const row = { id: 'target', title: '打开时' };
  app.searchCatalog.threads.value = [{ ...row, title: '旧搜索' }];
  app.searchCatalog.statuses.value = new Map([[row.id, '待审批']]);
  app.threads.value = [row];
  app.manageFromList(row, assert.fail);
  assert.equal(app.managementThread.value.title, '打开时');
  app.threads.value = [{ id: 'another' }, { ...row, title: '推送标题', pinnedIndex: 0 }];
  app.normalCatalog.statuses.value = new Map([[row.id, '执行中']]);
  assert.equal(app.managementThread.value.title, '推送标题');
  assert.equal(app.managementThread.value.pinnedIndex, 0);
  assert.equal(app.managementPending.value, '执行中');
  assert.equal(app.selectedThread.value.id, 'child');
  app.searchOpen.value = true;
  app.manageFromList(app.searchCatalog.threads.value[0], assert.fail);
  app.searchCatalog.threads.value = [{ ...row, title: '搜索新标题' }];
  assert.equal(app.managementThread.value.title, '搜索新标题');
  assert.equal(app.managementThread.value.pinnedIndex, undefined);
  assert.equal(app.managementPending.value, '待审批');
  app.searchOpen.value = false;
  app.archivedCatalog.value = true;
  app.archiveCatalog.threads.value = [{ ...row, archived: true }];
  app.manageFromList(app.archiveCatalog.threads.value[0], assert.fail);
  assert.equal(app.managementThread.value.archived, true);
  assert.equal(app.managementPending.value, '');
  app.archiveCatalog.threads.value = [{ id: 'another' }];
  assert.equal(app.managementThread.value.id, row.id);
});

test('搜索推送更新后移出管理目标，保留最后的名称和置顶，待处理提示只认当前结果', t => {
  const app = fixture(t, assert.fail);
  const row = { id: 'target', title: '搜索旧名' };
  app.threads.value = [{ ...row, title: '普通目录旧名' }];
  app.searchOpen.value = true;
  app.searchCatalog.threads.value = [row];
  app.manageFromList(row, assert.fail);
  const latest = { ...row, title: '搜索新名', pinnedIndex: 0 };
  app.searchCatalog.threads.value = [latest];
  app.searchCatalog.statuses.value = new Map([[row.id, '待审批']]);
  assert.deepEqual(app.managementThread.value, latest);
  assert.equal(app.managementPending.value, '待审批');

  app.searchCatalog.threads.value = [{ id: 'other', title: '其他聊天' }];
  app.searchCatalog.statuses.value = new Map();
  assert.deepEqual(app.managementThread.value, latest);
  assert.equal(app.managementPending.value, '');
  app.searchOpen.value = false;
  assert.deepEqual(app.managementThread.value, latest);
  app.searchOpen.value = true;
  app.searchCatalog.threads.value = [{ ...row, title: '再次命中' }];
  assert.equal(app.managementThread.value.title, '再次命中');
  assert.equal(app.managementThread.value.pinnedIndex, undefined);
});

for (const [action, result] of [['归档', { archived: true }], ['标为未读', { read: false }]]) {
  test(`通知打断后重开同一聊天的管理面板，迟到的${action}回执返回列表并保留有效目标`, async t => {
    const app = fixture(t, assert.fail);
    const row = { id: 'child', title: '原聊天' };
    app.threads.value = [row];
    app.openManagement();
    await nextTick();
    app.openNotifiedThread('other');
    await nextTick();
    assert.equal(app.managementOpen.value, false);
    assert.equal(app.selectedId.value, 'other');
    app.openThread(row);
    await nextTick();
    app.applyUpdate({ connection: 'live', thread: { ...row, title: '正文最新名称' }, turns: [], updates: [] });
    app.openManagement();
    await nextTick();
    assert.equal(app.managementThread.value.id, row.id);

    app.managedThread({ threadId: row.id, ...result });
    await nextTick();
    assert.equal(app.navigationOpen.value, true);
    assert.equal(app.selectedId.value, '');
    assert.equal(app.selectedThread.value, null);
    assert.equal(app.managementOpen.value, true);
    assert.equal(app.managementThread.value?.id, row.id);
    assert.equal(app.managementThread.value.title, '正文最新名称');
    if (result.archived) assert.equal(app.managementThread.value.archived, true);
    else assert.equal(app.managementThread.value.isUnread, true);
    assert.equal(app.drafts.child, '未发送的草稿');
    app.closeManagement();
    assert.equal(app.managementThread.value, null);
  });
}

test('迟到回执只影响对应的列表目标，确认删除该目标后才关闭面板', t => {
  const app = fixture(t, assert.fail);
  const row = { id: 'target', title: '列表目标' };
  app.threads.value = [row];
  app.manageFromList(row, assert.fail);
  app.managedThread({ threadId: 'child', deleted: true });
  assert.equal(app.managementOpen.value, true);
  assert.deepEqual(app.managementThread.value, row);
  app.managedThread({ threadId: row.id, archived: true });
  assert.deepEqual(app.threads.value, []);
  assert.deepEqual(app.managementThread.value, { ...row, archived: true });
  app.managedThread({ threadId: row.id, deleted: true });
  assert.equal(app.managementOpen.value, false);
  assert.equal(app.managementThread.value, null);
});

test('迟到的恢复回执保留正文管理来源，后续正文更新仍能显示', t => {
  const app = fixture(t, assert.fail);
  app.selectedThread.value.archived = true;
  app.openManagement();
  app.managedThread({ threadId: 'child', archived: false });
  assert.equal(app.managementThread.value.archived, false);
  app.applyUpdate({ connection: 'live', thread: { id: 'child', title: '恢复后新名称' }, turns: [], updates: [] });
  assert.equal(app.managementThread.value.title, '恢复后新名称');
  assert.equal(app.managementThread.value, app.selectedThread.value);
});

test('管理已返回列表的聊天以当前目录为准，仍在聊天内时保留任务和待回复提示', t => {
  const app = fixture(t, assert.fail);
  app.interactionReplies.value = { threadId: 'child', pending: [{}] };
  app.queueState.value = { messages: [{}] };
  app.normalCatalog.statuses.value = new Map([['child', '待审批']]);
  assert.equal(app.managementThread.value, app.selectedThread.value);
  assert.equal(app.managementPending.value, '有待处理请求、队列中还有消息');
  app.openProjects();
  app.manageFromList({ id: 'child', title: '列表行' }, assert.fail);
  assert.equal(app.managementPending.value, '待审批');
});

test('切换归档后键盘焦点随按钮往返，不覆盖切换中已转移的焦点或项目筛选', async t => {
  const app = fixture(t, assert.fail);
  const button = () => ({ focus() { app.document.activeElement = this; } });
  const open = button(), back = button(), other = button();
  app.archiveToggle.value = open;
  open.focus();
  const entering = app.switchCatalog(true);
  app.document.activeElement = app.document.body;
  app.archiveToggle.value = back;
  await entering;
  assert.equal(app.document.activeElement, back);
  assert.equal(app.archivedProjectId.value, 'project');
  app.archivedProjectId.value = 'other';
  const leaving = app.switchCatalog(false);
  app.document.activeElement = app.document.body;
  app.archiveToggle.value = open;
  await leaving;
  assert.equal(app.document.activeElement, open);
  assert.equal(app.normalProjectId.value, 'project');
  const reenter = app.switchCatalog(true);
  app.archiveToggle.value = back;
  other.focus();
  await reenter;
  assert.equal(app.document.activeElement, other);
  app.document.activeElement = app.document.body;
  await app.switchCatalog(false);
  assert.equal(app.document.activeElement, app.document.body, '无焦点入口的侧滑不主动聚焦');
});

test('归档移除原行后先恢复相邻行，恢复期间操作了其他控件不再跳到搜索', async t => {
  const app = fixture(t, assert.fail);
  const row = { id: 'target', title: '归档前' };
  const other = { closest: () => null };
  let searches = 0;
  app.searchToggle.value = { focus: () => searches++ };
  for (const result of [true, false, false]) {
    const restore = Promise.withResolvers();
    app.document.activeElement = app.document.body;
    app.manageFromList(row, () => restore.promise);
    app.closeManagement();
    app.finishManagementClose();
    if (searches) app.document.activeElement = other;
    restore.resolve(result);
    await nextTick();
    assert.equal(searches, result ? 0 : 1);
  }
  assert.equal(app.document.activeElement, other);
});

test('管理面板关闭时保留已转移的焦点，旧回调不提前恢复新面板的入口', async t => {
  const app = fixture(t, assert.fail);
  const restored = [];
  const row = { id: 'target', title: '来源行' };
  const field = { closest: () => null };
  app.searchToggle.value = { focus: () => restored.push('搜索') };
  app.manageFromList(row, assert.fail);
  app.closeManagement();
  app.document.activeElement = field;
  app.finishManagementClose();
  assert.equal(app.document.activeElement, field);

  const pending = Promise.withResolvers();
  app.document.activeElement = app.document.body;
  app.manageFromList(row, () => pending.promise);
  app.closeManagement();
  app.finishManagementClose();
  app.manageFromList({ id: 'other', title: '新入口' }, async () => { restored.push('新入口'); return true; });
  pending.resolve(false);
  await nextTick();
  app.finishManagementClose();
  assert.deepEqual(restored, []);
  app.closeManagement();
  app.finishManagementClose();
  assert.deepEqual(restored, ['新入口']);
});

test('目标面板关闭后仅在焦点空闲或回到原入口时聚焦输入框，重开时保留新焦点', t => {
  const app = fixture(t, assert.fail);
  const opener = { closest: () => null };
  const field = { closest: () => null };
  app.capabilities.value.goals = true;
  app.composer.value = { focus() { app.document.activeElement = this; } };
  for (const focused of [app.document.body, opener, field]) {
    app.document.activeElement = opener;
    app.openGoal();
    app.goalOpen.value = false;
    app.document.activeElement = focused;
    app.finishGoalClose();
    assert.equal(app.document.activeElement, focused === field ? field : app.composer.value);
  }
  app.document.activeElement = opener;
  app.openGoal();
  app.goalOpen.value = false;
  app.openGoal();
  app.document.activeElement = app.document.body;
  app.finishGoalClose();
  assert.equal(app.document.activeElement, app.document.body);
  app.goalOpen.value = false;
  app.finishGoalClose();
  assert.equal(app.document.activeElement, app.composer.value);
  assert.equal(app.drafts.child, '未发送的草稿');
  assert.match(pageSource, /<GoalPanel\b[^>]*@after-close="finishGoalClose"/);
});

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

for (const reopen of [false, true]) {
  test(`跨轮缺口未补完又收到同轮新窗口，${reopen ? '切走再返回' : '原地等待'}仍从已读边界补齐`, async t => {
    const item = id => ({ id, type: 'agentMessage', text: id });
    const old = { id: 'old', status: 'completed', items: reopen ? [item('a')] : [] };
    const middle = { id: 'middle', status: 'completed', items: [item('b')] };
    const recent = (...ids) => ({ id: 'recent', status: 'inProgress', itemsPartial: true, items: ids.map(item) });
    const live = (turns, nextCursor) => ({ thread: { id: 'child' }, connection: 'live', turns, nextCursor });
    const first = deferred(), second = deferred(), requests = [];
    const app = fixture(t, (url, { signal }) => {
      requests.push({ url, signal });
      if (requests.length === 1) return first.promise;
      if (reopen && requests.length === 2) return second.promise;
      if (url.endsWith('before-f')) return live([recent('c', 'd', 'e')], 'before-c');
      return live([old, middle], null);
    });
    app.applySnapshot(live([old], null), true);
    app.applySnapshot(live([recent('c')], 'before-c'), true);
    const latest = live([recent('f')], 'before-f');
    app.applySnapshot(latest, true);
    const frame = app.capture();
    assert.deepEqual(frame.turns, [old]);
    if (reopen) {
      await app.activateConversation('other', 'project');
      await app.activateConversation('child', 'project', frame);
      app.applySnapshot(latest, true);
      second.reject(new Error('已取消的旧补页'));
    }
    app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'recent', itemId: 'f', offset: 1, text: '继续' }] });
    first.resolve(live([old, middle], null));
    await settled();
    assert.deepEqual(requests.map(entry => entry.signal.aborted), reopen ? [true, true, false, false] : [true, false, false]);
    assert.deepEqual(ids(app.turns.value), ['old', 'middle', 'recent']);
    assert.deepEqual(app.turns.value.at(-1).items.map(item => item.text), ['c', 'd', 'e', 'f继续']);
    assert.equal(app.historyError.value, '');
    assert.equal(app.loadingHistory.value, false);
  });
}

test('补页等待期间首条临时消息被正式消息替换，保留实时顺序和全部正文', async t => {
  const pending = deferred();
  const app = fixture(t, () => pending.promise);
  const frame = saved();
  frame.turns.at(-1).items = [{ id: 'old', type: 'agentMessage', text: '已读' }];
  await app.activateConversation('parent', 'project', frame);
  const reply = { id: 'reply', type: 'agentMessage', text: '回复' };
  const confirmed = { id: 'official', type: 'userMessage', clientId: 'pending' };
  const live = snapshot(8, 8, 'before-8');
  live.turns[0].items = [{ id: 'pending', type: 'userMessage' }, reply];
  app.applySnapshot(live, true);
  app.applyUpdate({ connection: 'live', thread: live.thread,
    turns: [{ id: 'turn-8', status: 'completed', itemOrder: ['official', 'reply'] }],
    updates: [{ turnId: 'turn-8', item: confirmed }] });
  pending.resolve(page(6, 7, null));
  await settled();
  assert.deepEqual(ids(app.turns.value), ids(turns(3, 8)));
  assert.deepEqual(app.turns.value.at(-1).items, [confirmed, reply]);
});

test('同轮补页时实时窗口在首条之前插入消息，补页后仍按实时顺序显示', async t => {
  const pending = deferred();
  const app = fixture(t, () => pending.promise);
  const item = id => ({ id, type: 'agentMessage', text: id });
  const window = (ids, nextCursor) => ({ thread: { id: 'child' }, connection: 'live', nextCursor,
    turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, items: ids.map(item) }] });
  app.applySnapshot(window(['a'], null), true);
  app.applySnapshot(window(['d', 'e'], 'before-d'), true);
  app.applyUpdate({ connection: 'live', thread: { id: 'child' },
    turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, itemOrder: ['c', 'd', 'e'] }],
    updates: [{ turnId: 'long', item: item('c') }] });
  pending.resolve(window(['a', 'b'], null));
  await settled();
  assert.deepEqual(ids(app.turns.value[0].items), ['a', 'b', 'c', 'd', 'e']);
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

test('草稿图上传换 ID 时保留预览与移除入口，恢复的图片仍以已上传 ID 区分', () => {
  const card = pageSource.match(/<div v-for="image in draftImages"[\s\S]*?<\/div>/)[0];
  const key = new Function('image', 'return ' + card.match(/:key="([^"]+)"/)[1]);
  const image = { id: 'upload-a', name: '同名.png', previewUrl: 'blob:first' };
  const initial = key(image);
  assert.notEqual(key({ ...image, id: 'upload-b', previewUrl: 'blob:second' }), initial);
  image.id = 'ready-a';
  assert.equal(key(image), initial);
  assert.notEqual(key({ id: 'ready-a' }), key({ id: 'ready-b' }));
  assert.match(card, /<img :data-image-id="image.id"/);
  assert.match(card, /<button v-show="image.status === 'ready'"[^>]*class="note-image"/);
  assert.match(pageSource, /<TransitionGroup name="attachment"[^\n]+@before-leave="[^"]*\.inert = true/);
  assert.match(card, /@click="removeImage\(\$event, image.id\)"/);
});

test('重试回本图，移除回更多操作，用户已转移的焦点保持不变', t => {
  const app = fixture(t, assert.fail);
  const order = [];
  const action = { parentElement: { querySelector: selector => {
    assert.equal(selector, 'img');
    return { focus: () => order.push('预览') };
  } } };
  app.composerPlus.value = { focus: () => order.push('更多') };
  app.attachments.retry = id => order.push('重试 ' + id);
  app.attachments.remove = id => order.push('移除 ' + id);
  app.document.activeElement = action;
  app.retryImage({ currentTarget: action }, 'upload-a');
  app.removeImage({ currentTarget: action }, 'ready-a');
  app.document.activeElement = app.document.body;
  app.retryImage({ currentTarget: action }, 'upload-b');
  app.removeImage({ currentTarget: action }, 'ready-b');
  assert.deepEqual(order, ['预览', '重试 upload-a', '更多', '移除 ready-a', '重试 upload-b', '移除 ready-b']);
});

const directRejection = 'direct app-server input is not allowed for multi-agent v2 sub-agents';
test('子对话明确拒绝后留在委派面板，原草稿与本次任务分开，手动重试成功才关闭', async t => {
  const prompts = [];
  const app = fixture(t, (_url, init) => {
    prompts.push(JSON.parse(init.body).prompt);
    return prompts.length === 1 ? Response.json({ message: directRejection, outcome: 'not-dispatched' }, { status: 403 }) : { queued: false };
  });
  app.capabilities.value.delegation = true;
  app.draftImages.value = [{ id: 'first', name: '原图', url: '/api/images/first' }];
  app.openDelegation();
  const prompt = delegationPrompt('仅在面板修改的任务');
  await app.delegate({ prompt, mode: 'now' });
  assert.deepEqual(prompts, [prompt]);
  assert.equal(app.delegationOpen.value, true);
  assert.match(app.delegationError.value, /复制任务内容/);
  assert.equal(app.subagentInputRejected.value, true);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.draftImages.value[0].id, 'first');
  assert.equal(app.delegationUnavailable.value, '');
  const revised = delegationPrompt('人工调整后再提交');
  await app.delegate({ prompt: revised, mode: 'now' });
  assert.deepEqual(prompts, [prompt, revised]);
  assert.equal(app.subagentInputRejected.value, false);
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.draft.value, '');
});

test('仅凭拒绝文本不能重发结果未知的委派，其他聊天仍可操作', async t => {
  const app = fixture(t, () => Response.json({ message: directRejection }, { status: 503 }));
  app.capabilities.value.delegation = true;
  app.openDelegation();
  const task = { prompt: delegationPrompt('原任务'), mode: 'queue' };
  await app.delegate(task);
  assert.equal(app.submissions.unresolvedOperations.value[0].phase, 'unknown');
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.subagentInputRejected.value, false);
  assert.match(app.delegationUnavailable.value, /尚未确认/);
  await app.delegate(task);
  assert.equal(app.submissions.calls.filter(call => call.method === 'POST').length, 1);
  app.selectedId.value = 'other';
  await nextTick();
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.delegationUnavailable.value, '');
  assert.equal(app.drafts.child, '未发送的草稿');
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

test('A→B→A 后旧流晚到不改写正文，回前台只按当前检查点续接一次', async t => {
  const app = fixture(t, assert.fail);
  const sources = [];
  class EventSource extends EventTarget {
    constructor(url) { super(); this.url = url; sources.push(this); }
    close() { this.closed = true; }
    emit(type, value) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(value) })); }
  }
  const original = { document: globalThis.document, window: globalThis.window, EventSource: globalThis.EventSource };
  const scope = effectScope();
  Object.assign(globalThis, { document: app.document, window: new EventTarget(), EventSource });
  t.after(() => {
    scope.stop();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  scope.run(() => {
    const stream = useThreadStream({
      threadId: () => app.selectedId.value, authenticated: () => app.authenticated.value,
      snapshot: app.applySnapshot, update: app.applyUpdate, expired: assert.fail,
    });
    watch(stream.status, status => { app.streamStatus.value = status; }, { immediate: true, flush: 'sync' });
  });
  const live = (id, text) => ({
    thread: { id, title: text }, connection: 'live', checkpoint: text, capabilities: { send: true },
    turns: [{ id: 'turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text }] }],
  });
  sources[0].emit('snapshot', live('child', 'A1'));
  const frame = app.capture();
  await app.activateConversation('parent', 'project');
  sources[1].emit('snapshot', live('parent', 'B1'));
  sources[0].emit('snapshot', live('child', '迟到的 A'));
  assert.equal(app.selectedThread.value.title, 'B1');
  await app.activateConversation('child', 'project', frame);
  assert.equal(app.turns.value[0].items[0].text, 'A1');
  assert.ok(sources[0].closed && sources[1].closed);
  assert.ok(!sources[2].url.includes('checkpoint='));
  sources[2].emit('snapshot', live('child', 'A2'));
  sources[0].emit('snapshot', live('child', '旧的同名流'));
  sources[1].emit('snapshot', live('parent', '迟到的 B'));
  assert.equal(app.selectedThread.value.title, 'A2');
  const current = app.turns.value;
  for (const hidden of [true, false]) {
    app.document.hidden = hidden;
    app.document.dispatchEvent(new Event('visibilitychange'));
  }
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('focus'));
  assert.equal(sources.length, 4);
  assert.match(sources[3].url, /threadId=child&checkpoint=A2$/);
  assert.equal(app.streamStatus.value, 'checking');
  await app.send();
  assert.equal(app.draft.value, '未发送的草稿');
  sources[2].emit('snapshot', live('child', '前台核对前的流'));
  sources[3].emit('ready', { connection: 'live', checkpoint: 'A2' });
  assert.equal(app.streamStatus.value, 'connected');
  assert.equal(app.turns.value, current);
  sources[3].emit('update', { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 2, text: '继续' }] });
  assert.equal(app.turns.value[0].items[0].text, 'A2继续');
  assert.equal(app.arrivingTurns.size, 0);
  assert.deepEqual(app.submissions.calls, []);
});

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

test('首轮从 o12 开始时旧页等待不覆盖中间摘要和末轮更新', async t => {
  const item = (id, text = id) => ({ id, type: 'agentMessage', text });
  const older = Array.from({ length: 50 }, (_, index) => item('o' + index, '正文' + index));
  const pending = deferred();
  const requests = [];
  const app = fixture(t, async (url, options) => {
    requests.push({ url, signal: options.signal });
    return pending.promise;
  });
  app.selectedId.value = 'other';
  app.applySnapshot({
    thread: { id: 'other', title: '父对话' }, connection: 'live', nextCursor: 'before-o12',
    turns: [
      { id: 't1', status: 'completed', itemsPartial: true, items: older.slice(12) },
      { id: 't2', status: 'completed', items: [item('b', '回复')] },
      { id: 't3', status: 'inProgress', items: [item('c', '进行中')] },
    ],
  }, true);
  const loading = app.loadOlder();
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /cursor=before-o12$/);
  assert.equal(app.turns.value[0].items[0].id, 'o12');
  assert.equal(requests[0].signal.aborted, false);

  app.applyUpdate({
    connection: 'live', thread: { id: 'other', title: '父对话' },
    turns: [{ id: 't2', status: 'completed', itemsPartial: true, itemOrder: ['s', 'b'] }],
    updates: [{ turnId: 't2', item: { id: 's', type: 'reasoning', summary: ['已保存'] } }],
  });
  assert.deepEqual(app.turns.value.find(turn => turn.id === 't2').items.map(entry => entry.id), ['s', 'b']);
  assert.deepEqual(app.turns.value.find(turn => turn.id === 't2').items[0].summary, ['已保存']);

  app.applyUpdate({
    connection: 'live', thread: { id: 'other', title: '父对话' },
    turns: [{ id: 't3', status: 'completed', itemOrder: ['c'] }],
  });
  assert.deepEqual(app.turns.value.find(turn => turn.id === 't3').items.map(entry => entry.id), ['c']);

  pending.resolve({
    thread: { id: 'other', title: '父对话' }, nextCursor: null,
    turns: [{ id: 't1', status: 'completed', itemsPartial: true, items: older.slice(0, 12) }],
  });
  await loading;
  assert.equal(app.historyCursor.value, null);
  const first = app.turns.value.find(turn => turn.id === 't1');
  assert.deepEqual(first.items.map(entry => entry.id), older.map(entry => entry.id));
  assert.equal(new Set(first.items.map(entry => entry.id)).size, 50);
  const middle = app.turns.value.find(turn => turn.id === 't2');
  assert.deepEqual(middle.items.map(entry => entry.id), ['s', 'b']);
  assert.deepEqual(middle.items[0].summary, ['已保存']);
  const last = app.turns.value.find(turn => turn.id === 't3');
  assert.equal(last.status, 'completed');
  assert.deepEqual(last.items.map(entry => entry.id), ['c']);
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

test('补页只用合并后保留的消息核对回执，不扫描无关历史或采纳已被替换的旧条目', async t => {
  const confirmed = { id: 'official', type: 'userMessage', clientId: 'pending' };
  const overlap = page(4, 5, 'before-4');
  overlap.turns.at(-1).items = [confirmed];
  const previous = page(1, 3, null);
  previous.turns[0].items = [confirmed];
  const app = fixture(t, url => url.endsWith('before-5') ? overlap : previous);
  app.selectedId.value = 'parent';
  app.historyCursor.value = 'before-5';
  let reads = 0;
  app.turns.value = [turns(5, 5)[0], ...turns(6, 1005).map(turn => ({
    ...turn, get items() { reads++; return []; },
  }))];
  app.pendingMessages.value = [{ threadId: 'parent', requestId: 'pending', accepted: true }];
  await app.loadOlder();
  assert.equal(app.pendingBubbles.value.length, 1);
  assert.deepEqual(app.turns.value[1].items, []);
  await app.loadOlder();
  assert.equal(app.pendingBubbles.value.length, 0);
  assert.equal(app.turns.value[0].items[0], confirmed);
  assert.equal(reads, 0);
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

for (const complete of [true, false]) {
  test(`重连快照${complete ? '完全' : '部分'}补齐缺口，迟到的旧页不能覆盖新正文`, async t => {
    const stale = deferred(), requests = [];
    const app = fixture(t, (url, { signal }) => {
      requests.push({ url, signal });
      return requests.length === 1 ? stale.promise : page(5, 6, 'before-5');
    });
    await app.activateConversation('parent', 'project', saved());
    app.applySnapshot(snapshot(9, 10, 'before-9'), true);
    const fresh = complete ? snapshot(5, 10, 'before-5') : snapshot(7, 10, 'before-7');
    const answer = { id: 'reply', type: 'agentMessage', text: '已更新' };
    fresh.turns.find(turn => turn.id === 'turn-7').items = [answer];
    app.applySnapshot(fresh, true);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(app.loadingHistory.value, !complete);
    if (complete) assert.deepEqual(ids(app.capture().turns), ids(turns(3, 10)));
    stale.resolve(page(5, 8, 'before-5'));
    await settled();
    assert.deepEqual(requests.map(entry => entry.url.split('cursor=')[1]), complete ? ['before-9'] : ['before-9', 'before-7']);
    assert.deepEqual(ids(app.turns.value), ids(turns(3, 10)));
    assert.deepEqual(app.turns.value.find(turn => turn.id === 'turn-7').items, [answer]);
    assert.equal(app.historyCursor.value, 'before-3');
    assert.equal(app.loadingHistory.value, false);
    assert.equal(app.scroller.value.scrollTop, 582);
  });
}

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

test('发送结果未知时回前台和 pageshow 只核对一次原 ID，保留新草稿且不自动重发', async t => {
  const writes = [], queries = [], response = deferred();
  const app = fixture(t, (_, options) => {
    writes.push(JSON.parse(options.body));
    throw new Error('回执丢失');
  }, undefined, url => {
    queries.push(new URL(url, 'https://example.test').searchParams.get('ids'));
    if (queries.length === 1) return emptyOperations(url);
    if (queries.length === 2) return response.promise;
    throw new Error('重复核对失败');
  });
  await app.send();
  const id = writes[0].requestId;
  assert.equal(app.composerAction.value.disabled, true);
  assert.equal(app.visibleError.value, '回执丢失');
  app.draft.value = '另一条待发消息';
  app.document.hidden = true;
  app.onPageVisibility();
  app.retryDesktopConnection();
  assert.deepEqual(queries, [id]);
  app.document.hidden = false;
  app.onPageVisibility();
  app.retryDesktopConnection();
  response.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'accepted' }] });
  await settled();
  assert.deepEqual(queries, [id, id]);
  assert.equal(app.currentMessageReceipt.value.requestId, id);
  assert.equal(app.visibleError.value, '');
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(app.draft.value, '另一条待发消息');
  assert.equal(writes.length, 1);
});

for (const laterError of ['', '停止操作未完成']) {
  test(`首次核对断网，手动确认已入队后${laterError ? '保留后来操作的错误' : '清理原发送错误'}，不自动重发`, async t => {
    let requestId, reads = 0;
    const app = fixture(t, (_, options) => {
      requestId = JSON.parse(options.body).requestId;
      throw new Error('响应丢失');
    }, undefined, () => {
      if (++reads === 1) throw new Error('网络断开');
      return { operations: [], results: [{ id: requestId, kind: 'message', target: 'child', phase: 'accepted', receipt: { status: 'queued' } }] };
    });
    await app.send();
    assert.equal(app.visibleError.value, '响应丢失');
    if (laterError) app.error.value = laterError;
    await app.loadOperations();
    assert.equal(app.visibleError.value, laterError);
    assert.equal(app.currentMessageReceipt.value, undefined);
    assert.equal(app.submissions.calls.filter(call => call.method === 'POST').length, 1);
  });
}

test('自动核对不抢占启动和手动核对，隐藏恢复共用在途，旧结果不解开新等待且失败可重试', async t => {
  const queries = [];
  const app = fixture(t, assert.fail, undefined, () => {
    const query = deferred();
    queries.push(query);
    return query.promise;
  });
  app.submissions.operationsReady.value = false;
  const startup = app.loadOperations();
  app.retryDesktopConnection();
  assert.equal(queries.length, 1);

  app.document.hidden = true;
  app.onPageVisibility();
  app.retryDesktopConnection(); // pageshow
  app.retryDesktopConnection(); // online
  assert.equal(queries.length, 1);
  app.document.hidden = false;
  app.onPageVisibility(); // visibilitychange
  app.retryDesktopConnection(); // pageshow
  app.retryDesktopConnection(); // online
  assert.equal(queries.length, 1);

  const manual = app.loadOperations();
  assert.equal(queries.length, 2);
  queries[0].resolve({ operations: [] });
  await startup;
  app.retryDesktopConnection();
  assert.equal(queries.length, 2, '旧启动核对结束不能解开手动接管的在途请求');
  assert.equal(app.submissions.operationsReady.value, false);
  queries[1].reject(new Error('核对失败'));
  await manual;
  assert.equal(app.composerAction.value.disabled, true);
  app.retryDesktopConnection();
  assert.equal(queries.length, 3);
  queries[2].resolve({ operations: [] });
  await settled();
  assert.equal(app.composerAction.value.disabled, false);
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
  app.capabilities.value = { send: false };
  await app.send();
  await assert.rejects(app.sendMessage('内容', 'now'), /草稿会保留/);
  await app.resumeTurn('failed');
  assert.equal(calls, 0);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.composerAction.value.disabled, true);
});

test('提交能力只透传当前草稿目标的三态值，错目标仍阻断并保留对应提示', async t => {
  const app = fixture(t, assert.fail);
  assert.equal(app.submissionContext('child').capable, true);
  assert.equal(app.submissionContext('other').capable, false);

  app.capabilities.value.send = undefined;
  assert.equal(app.submissionContext('child').capable, undefined);
  assert.equal(app.submissionReason(), '正在核对当前连接能力，请稍候，草稿会保留。');
  app.error.value = '已有真实错误';
  await app.send();
  assert.equal(app.error.value, '已有真实错误', '未决能力不应把等待原因写入错误栏');

  app.capabilities.value.send = false;
  assert.equal(app.submissionContext('child').capable, false);
  assert.equal(app.submissionReason(), '当前连接暂不支持此操作，草稿会保留。');
  app.submissions.recoveredCreations.value = [{ receipt: { threadId: 'child', firstTurnAccepted: false } }];
  assert.equal(app.submissionReason(), '正在核对新聊天首轮，请稍候。');
  app.error.value = '已有首轮错误';
  await app.send();
  assert.equal(app.error.value, '已有首轮错误', '首轮暂置不可发送时不应写入只读错误');
  app.submissions.recoveredCreations.value = [];
  app.streamStatus.value = 'connecting';
  app.error.value = '已有连接错误';
  await app.send();
  assert.equal(app.error.value, '已有连接错误', '连接中沿用旧能力时不应写入只读错误');
  app.streamStatus.value = 'connected';

  app.newChat.value = true;
  app.selectedProjectId.value = 'project';
  app.capabilities.value.create = false;
  assert.equal(app.submissionContext('new:project').capable, false);
  app.capabilities.value.create = undefined;
  assert.equal(app.submissionContext('new:project').capable, undefined);
  app.capabilities.value.create = true;
  assert.equal(app.submissionContext('new:project').capable, true);
  assert.equal(app.submissionContext('child').capable, false);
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
const navigation = stripTypeScriptTypes(navigationScript + '\n' + viewportScript);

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
  const app = new Function(...Object.keys(bindings), navigation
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
