import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import { submissionFixture, emptyOperations } from '../fixtures/submission.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import { computed, createRenderer, effectScope, h, isReactive, nextTick, onScopeDispose, reactive, ref, shallowRef, toRaw, watch } from 'vue';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { findStreamEntry, mergeStreamUpdate, useThreadStream } from '../../apps/mobile/src/core/useThreadStream.ts';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';
import { threadActive } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';
import { InteractionReplyState } from '../../apps/mobile/src/features/conversation/interactions.ts';
import { chatCreationRequestText, isVisibleConversationItem, navigationMessages, turnFileChanges, userMessageText } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { captureReadingPlace, restoreReadingPlace, useConversationHistory, useConversationItemDetail } from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { delegationPrompt, subagentTargets } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';
import { conversationLink } from '../../apps/mobile/src/features/conversation/links.ts';

// 只擦除类型，使用页面的实际脚本与切换监听，不另写历史或发送实现。
const pageSource = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
const source = pageSource.split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['mergeTurns', 'cancelHistory', 'reconcilePending', 'applySnapshot', 'applyUpdate', 'loadOlder', 'activateConversation', 'openProjects', 'send', 'sendMessage', 'resumeTurn', 'scrollBottom', 'onScroll', 'canReloadApp', 'prepareDeviceSwitch', 'preserveBeforeReload', 'submissionContext', 'submissionReason']);
const declarations = new Set(['turns', 'view', 'afterSearchClosed', 'historyRequest', 'historyGap', 'restoringFrame', 'bottomScroll', 'bottomScrollKey', 'visibleConnectionError', 'visibleError', 'directSubagentInputError', 'subagentInputRejected', 'retryMessages', 'pendingSends', 'sending', 'draftKey', 'draft', 'hasMessage', 'active', 'resumableTurn', 'composerAction', 'conversationHistory', 'firstTurnPending', 'createdThread', 'createdDrafts', 'sendDisabledReason']);
methods.add('needsItemOverlapSearch');
methods.add('mergeTurn');
methods.add('captureDraft');
methods.add('saveDrafts');
methods.add('insertContext');
methods.add('removeContext');
methods.add('closeContext');
declarations.add('draftParts');
declarations.add('workbenchPanel');
declarations.add('draftText');
declarations.add('shouldQueue');
declarations.add('modelSelection');
declarations.add('currentOperation');
methods.add('deferUntilSearchCloses');
methods.add('searchShortcut');
methods.add('findConversation');
for (const name of ['toggleSearch', 'closeSearch', 'selectSearchThread', 'finishSearchClose']) methods.add(name);
declarations.add('searchArchived');
declarations.add('creationSources');
declarations.add('arrivingTurns');
declarations.add('runningTurn');
declarations.add('delegationTargets');
declarations.add('desktopDelegationTargets');
declarations.add('canReplyToInteraction');
declarations.add('reviewRequests');
for (const name of ['threadCwd', 'livePresentation', 'turnPresentation', 'deferredTurnCount']) declarations.add(name);
methods.add('knownThread');
methods.add('recentQuestion');
methods.add('operationLabel');
for (const name of ['onPageVisibility', 'retryDesktopConnection', 'loadOperations', 'retryOperations']) methods.add(name);
for (const name of ['previewRefresh', 'operationCheck', 'operationsReady', 'unresolvedOperations', 'operationsError', 'operationRetryFocus']) declarations.add(name);
for (const name of ['pendingBubbles', 'currentMessageReceipt']) declarations.add(name);
methods.add('clearSubmittedDraft');
methods.add('delegate');
methods.add('markDelegationEdited');
methods.add('syncDelegationCapability');
declarations.add('delegationRevision');
declarations.add('delegationCapabilityState');
declarations.add('delegationSuspendedKey');
declarations.add('delegationParts');
declarations.add('delegationEditVersions');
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
methods.add('onViewportResize');
for (const name of ['openUsage', 'closeUsage', 'finishUsageExit', 'measureNavigation', 'shouldRestoreChatScroll', 'onNavigationScrollEnd']) methods.add(name);
for (const name of ['usagePaused', 'usageThreadId', 'usageThreadTitle', 'usageReturnToChat', 'usagePanel', 'usageNavigationButton',
  'navigationStart', 'chatStart', 'usageStart', 'navigationTarget', 'pendingListFocus', 'navigationTimer', 'navigationTouching']) declarations.add(name);
for (const name of ['cancelHistoryLoad', 'historyBeforeGap', 'historyBoundary', 'syncHistoryGap']) methods.add(name);
methods.add('currentReadingPlace');
methods.add('restoreHistoryAnchor');
methods.add('releaseHistoryAnchor');
methods.add('beginReadingScroll');
methods.add('userScrolledBack');
methods.add('scrollPosition');
methods.add('canScrollDown');
methods.add('jumpToLatest');
methods.add('resumeBottomScroll');
methods.add('pauseFollowing');
methods.add('findHistoryTurn');
methods.add('locateMessage');
methods.add('resolveReadingPlace');
methods.add('returnToReading');
methods.add('readingFocusTarget');
methods.add('restoreReadingFocus');
methods.add('clearReadingHit');
declarations.add('currentHit');
declarations.add('readingTurn');
declarations.add('readingPendingNotice');
declarations.add('returnPlace');
declarations.add('reviewTarget');
declarations.add('reviewDrafts');
declarations.add('reviewTurnItems');
declarations.add('reviewEdits');
declarations.add('reviewFiles');
declarations.add('reviewedFile');
declarations.add('quoteSources');
methods.add('showSource');
for (const name of ['reviewDraftKey', 'reviewDraftFor', 'reviewSourceFor', 'openReview', 'updateReviewDraft']) methods.add(name);
declarations.add('focusAfterReview');
declarations.add('chatPanel');
methods.add('markDraftEdited');
methods.add('onKeydown');
methods.add('stopTurn');
declarations.add('draftEdits');
declarations.add('draftWatcher');
declarations.add('historyAnchor');
declarations.add('readingTimer');
declarations.add('readingScroll');
declarations.add('followedScroll');
for (const name of ['lastScrollTop', 'historyMode', 'historyButton', 'showHistorySpinner']) declarations.add(name);
const selected = ast.statements.filter(node => {
  if (ts.isFunctionDeclaration(node)) return methods.has(node.name?.text);
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.some(entry => declarations.has(entry.name.getText(ast)));
  return ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'watch'
    && ['selectedId', 'authenticated', 'loadingHistory', '[view, authenticated]', '[chatPane, chatTopbar, composerRegion]',
      '[draftKey, draftText, view, () => interactionState.value.expanded]',
      'currentMessageReceipt', '() => managementCatalog.value?.threads.value'].includes(node.expression.arguments[0]?.getText(ast));
}).map(node => node.getText(ast)).join('\n');
const script = stripTypeScriptTypes(selected);

function fixture(t, request, voice = { clear() {}, busy: ref(false) }, operations = emptyOperations) {
  const queueSnapshots = [];
  const stream = { resumptions: [] };
  const markThreadRead = t.mock.fn(async () => {});
  const restoreCalls = [];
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
    HTMLButtonElement: class { isConnected = true; disabled = false; focus = t.mock.fn(); },
    shell: ref(),
    chatPane: shallowRef(), chatTopbar: shallowRef(), composerRegion: shallowRef(), latestInHeader: ref(false),
    creationSource: ref('source'),
    capabilities: ref({ send: true, create: true, resume: true, interrupt: true, images: true, queue: true }),
    modelPicker: ref(), modelDrafts: reactive({}),
    authenticated: ref(true), selectedId: ref('child'), selectedProjectId: ref('project'),
    selectedThread: ref({ id: 'child', title: '子对话' }), threads: shallowRef([]),
    archiveCatalog: catalog(), searchCatalog: catalog(), projects: ref([]), search: ref(''), chatMenuTrigger: shallowRef(),
    archivedCatalog: ref(false), normalProjectId: ref('project'), archivedProjectId: ref(''),
    archiveToggle: shallowRef(), searchToggle: shallowRef(), navigatorPanel: shallowRef(), composerPlus: shallowRef(), interactionReplies: ref({ pending: [] }),
    props: reactive({ desktopWorkspace: false }), dockedChatPanel: ref(false),
    theme: ref('light'), historyLayoutWidth: ref(390), markdownPreview: shallowRef(), markdownPreviewFailed: ref(false),
    historyCursor: ref(null), changedFileCount: ref(undefined), loadingHistory: ref(false), historyError: ref(''),
    drafts: reactive({ child: '未发送的草稿' }), draftImages: ref([]), stopping: ref(false), resuming: ref(false), streamStatus: ref('connected'), imagesUploading: ref(false), imageErrors: ref(false), queueState: ref(null),
    voice, composer: ref(null), resizeComposer: t.mock.fn(), showDisconnect: ref(false),
    sessionStorage: { setItem() {} },
    pendingMessages: ref([]), interactions: ref([]), error: ref(''), connectionError: ref(''), catalogError: ref(''),
    newChat: ref(false), navigationOpen: ref(false), usageOpen: ref(false), usagePresented: ref(false), searchOpen: ref(false), returnToSearch: ref(false), searchAutofocus: ref(false), stickToBottom: ref(false), newOutput: ref(false),
    delegationOpen: ref(false), delegationError: ref(''), contextOpen: ref(false), sendMenu: ref(false), chatMenu: ref(false),
    composerMenu: ref(false), notice: ref(''),
    booting: ref(false), managementOpen: ref(false), settingsOpen: ref(false), updateSettingsOpen: ref(false), goalOpen: ref(false), modeBusy: ref(false),
    scanOpen: ref(false), filterOpen: ref(false), projectPickerOpen: ref(false), queueBusy: ref(false),
    queueLoading: ref(false), queueError: ref(''),
    missingRows: new Set(),
    detailReady: new Set(),
  };
  if (!globalThis.CSS) {
    globalThis.CSS = { escape: String };
    t.after(() => delete globalThis.CSS);
  }
  state.scroller = ref({
    scrollTop: 0, clientHeight: 600, clientWidth: 390, get scrollHeight() { return state.turns.value.length * 240; },
    getBoundingClientRect() { return { top: 0, bottom: this.clientHeight }; },
    querySelector(selector) { return this.querySelectorAll().find(turn => selector === '[data-history-turn]' || selector === `[data-history-turn="${turn.dataset.historyTurn}"]`); },
    querySelectorAll() {
      return state.turns.value.map(turn => {
        const getBoundingClientRect = () => {
          const top = state.turns.value.findIndex(entry => entry.id === turn.id) * 240 - this.scrollTop;
          return { top, bottom: top + 240, height: 240 };
        };
        const rowId = turn.items?.[0]?.id || turn.id + '-row';
        const row = { dataset: { historyRow: rowId }, getBoundingClientRect, ownerDocument: {}, classList: { add() {}, remove() {} } };
        const groupedRows = (turn.items || []).flatMap(item => ['activity:' + item.id, 'images:' + item.id]);
        const rows = new Set([rowId, ...groupedRows]);
        return { dataset: { historyTurn: turn.id }, getBoundingClientRect, querySelectorAll: () => [row],
          querySelector: selector => {
            const match = /^\[data-history-row="(.*)"\]$/.exec(selector);
            if (!match || !rows.has(match[1]) || state.missingRows.has(match[1])) return null;
            return match[1] === rowId ? row : { ...row, dataset: { historyRow: match[1] } };
          } };
      });
    },
  });
  const bindings = {
    threadActive,
    shortcuts: { consume() {} },
    matchMedia: () => ({ matches: false }),
    readRetryMessages: () => [], persistRetryMessages() {}, ApiError: class ApiError extends Error {},
    ...state, useCreatedThread, captureReadingPlace,
    restoreReadingPlace: (...args) => { restoreCalls.push(args); return restoreReadingPlace(...args); },
    request, computed, reactive, ref, shallowRef, nextTick, watch, threadUrl, findStreamEntry, mergeStreamUpdate,
    normalCatalog: catalog(state.threads), subagentTargets, emit() {},
    requestAnimationFrame: callback => { void nextTick(callback); return 1; },
    cancelAnimationFrame() {},
    ResizeObserver: class {
      constructor(notify) { this.notify = notify; }
      observe(element) { element.resize = this.notify; }
      disconnect() {}
    },
    composeDraftContext, splitDraftContext, chatCreationRequestText, isVisibleConversationItem, navigationMessages, turnFileChanges, userMessageText,
    location: { origin: 'https://example.test' },
    getComputedStyle: () => ({ paddingLeft: '0px' }),
    messageQueue: { acceptSnapshot: (...args) => queueSnapshots.push(args) },
    notifications: { busy: ref(false) }, desktopUpgrade: { reconnecting: ref(false), stop() {} }, attachments: {
      hasPendingUploads: ref(false), canReload: ref(true), saveDrafts: () => true, readyImages: () => state.draftImages.value,
      clear: (threadId, ids) => {
        if (threadId === state.selectedId.value) state.draftImages.value = state.draftImages.value.filter(image => !ids.includes(image.id));
      },
    }, document: Object.assign(new EventTarget(), { hidden: false, body: {}, querySelector: () => null, querySelectorAll: () => [] }),
    createChat: () => assert.fail('空输入不应创建对话'),
    useConversationHistory: options => ({ ...options, reset() {}, loadedItem: (threadId, item) => state.detailReady.has(JSON.stringify([threadId, item.id])) ? { ...item, text: '完整正文' } : item }), showConversationLinkError: assert.fail,
    markThreadRead,
    toRaw, draftsStorageKey: 'fixture-drafts', saveModelDrafts: () => true,
    updateAddress() {}, alignNavigation() {}, preloadMarkdownPreview: async () => {},
    resumeStream() {
      stream.resumptions.push(state.selectedId.value);
      stream.resume?.();
    },
    clearConversation: () => { state.selectedId.value = ''; state.turns.value = []; },
  };
  let readContext;
  const submissions = submissionFixture(t, (call, init) => call.url.startsWith('/api/operations') ? operations(call.url) : request(call.url, init), [], target => readContext(target));
  submissions.operationsReady.value = true;
  bindings.submissions = submissions;
  const scope = effectScope();
  const app = scope.run(() => new Function(...Object.keys(bindings), script
    + '\nreturn { ' + [...methods].join(', ') + ', view, usagePaused, managementThread, managementPending, canReplyToInteraction, reviewRequests, reviewTarget, reviewedFile, quoteSources, normalCatalog, delegationParts, delegationUnavailable, turns, arrivingTurns, turnPresentation, deferredTurnCount, delegationTargets, desktopDelegationTargets, readingTurn, returnPlace, historyButton, showHistorySpinner, sending, pendingSends, draft, draftParts, draftText, modelSelection, hasMessage, composerAction, resumableTurn, visibleError, subagentInputRejected, pendingBubbles, currentMessageReceipt, currentOperation, conversationHistory, capture: conversationHistory.capture };')(...Object.values(bindings)));
  state.turns = app.turns;
  readContext = app.submissionContext;
  t.after(() => { app.cancelHistory(); scope.stop(); });
  return { ...app, ...state, submissions, queueSnapshots, stream, markThreadRead, restoreCalls, document: bindings.document, attachments: bindings.attachments };
}

function turns(from, through, prefix = 'turn-') {
  return Array.from({ length: through - from + 1 }, (_, index) => ({ id: prefix + (from + index), status: 'completed', items: [] }));
}
const ids = entries => entries.map(entry => entry.id);

// MockTracker.method 不接收数组。只在本用例的数组实例上记录调用，仍执行原方法。
function trackArrayMethod(t, entries, method) {
  const tracked = t.mock.fn(entries[method]);
  Object.defineProperty(entries, method, { value: tracked, configurable: true, writable: true });
  return tracked;
}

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

test('历史窗口补文件数时不读取更早的轮次 ID，部分轮按条目拼接，整轮仍接收更正', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  let prefixReads = 0;
  const prefix = turns(1, 980).map(({ id, ...turn }) => ({ ...turn, get id() { prefixReads++; return id; } }));
  const tail = turns(981, 1000);
  const first = { id: 'first', type: 'agentMessage', text: '已读' };
  const original = { id: 'reply', type: 'agentMessage', text: '原文' };
  tail[0].items = [first, original];
  tail[1].items = [{ ...original, id: 'answer' }];
  tail[1].plan = { steps: [{ step: '核对', status: 'completed' }] };
  tail[1].modelReroute = { fromModel: 'requested', toModel: 'actual', reason: 'service reason' };
  const history = { thread: { id: 'parent' }, connection: 'history' };
  app.applySnapshot({ ...history, turns: [...prefix, ...tail], nextCursor: null }, true);
  const cached = app.turns.value;
  const next = turns(981, 1000);
  next[0].itemsPartial = true;
  next[0].items = [{ ...original, text: '更正' }];
  next[1].items = [{ ...tail[1].items[0], text: '修订' }];
  prefixReads = 0;
  app.applySnapshot({ ...history, turns: next, nextCursor: 'before-981', changedFileCount: 0 });
  assert.equal(prefixReads, 0);
  assert.equal(app.changedFileCount.value, 0);
  assert.equal(app.turns.value[979], prefix.at(-1));
  assert.deepEqual(app.turns.value[980].items, [first, ...next[0].items]);
  assert.equal(app.turns.value[980].itemsPartial, false);
  assert.equal(app.turns.value[981].items, next[1].items);
  assert.equal(app.turns.value[981].plan, tail[1].plan);
  assert.equal(app.turns.value[981].modelReroute, tail[1].modelReroute);
  assert.equal(app.turns.value.at(-1), next.at(-1));
  assert.equal(cached[980].items[1].text, '原文');
  assert.equal(cached[981].items[0].text, '原文');
});

test('无缓存首屏复用唯一轮次数组，追加正文不回写原快照', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  const frame = snapshot(4, 6, 'before-4');
  frame.turns[2].items = [{ id: 'answer', type: 'agentMessage', text: '开' }];
  app.applySnapshot(frame, true);
  assert.equal(app.turns.value, frame.turns);
  assert.equal(app.historyCursor.value, 'before-4');
  assert.equal(app.arrivingTurns.size, 0);
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'turn-6', itemId: 'answer', offset: 1, text: '始' }] });
  assert.equal(app.turns.value[2].items[0].text, '开始');
  assert.equal(frame.turns[2].items[0].text, '开');
});

test('无缓存首屏的重复轮次保留顺序并合并局部正文', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  const frame = snapshot(4, 6, 'before-4');
  const [first, middle, last] = frame.turns;
  const prompt = { id: 'prompt', type: 'userMessage', text: '问题' };
  const answer = { id: 'answer', type: 'agentMessage', text: '修订' };
  middle.items = [prompt, { ...answer, text: '原文' }];
  const partial = { ...middle, itemsPartial: true, items: [answer] };
  app.applySnapshot({ ...frame, turns: [first, partial, middle, last] }, true);
  assert.deepEqual(ids(app.turns.value), ids(frame.turns));
  assert.deepEqual(app.turns.value[1].items, [prompt, answer]);
  assert.equal(app.turns.value[1].itemsPartial, false);
});

test('快照长度和首尾轮次一样，中间重复或换序仍按已有顺序去重', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  app.applySnapshot(snapshot(1, 4, null), true);
  const [first, second, third, fourth] = turns(1, 4);
  const updated = { ...second, status: 'interrupted' };
  const frame = snapshot(1, 4, null);
  app.applySnapshot({ ...frame, turns: [first, updated, second, fourth] });
  assert.deepEqual(ids(app.turns.value), ids(frame.turns));
  assert.equal(app.turns.value[1], updated);
  app.applySnapshot({ ...frame, turns: [first, third, second, fourth] });
  assert.deepEqual(ids(app.turns.value), ids(frame.turns));
  assert.equal(app.turns.value[1], second);
  assert.equal(app.arrivingTurns.size, 0);
});

test('重连窗口完全错开时每页一次定位两端并只建一次历史索引，重叠页保留新回复且不重播', async t => {
  const requests = [];
  const app = fixture(t, async url => {
    requests.push(url);
    return requests.length === 1 ? page(1002, 1004, 'before-1002') : page(1000, 1001, null);
  });
  app.selectedId.value = 'parent';
  let reads = 0;
  const history = turns(1, 1000).map(({ id, ...turn }) => ({ ...turn, get id() { reads++; return id; } }));
  app.turns.value = history;
  const frame = snapshot(1004, 1027, 'before-1004');
  let windowReads = 0;
  const first = frame.turns[0];
  frame.turns[0] = { ...first, get id() { windowReads++; return first.id; },
    items: [{ id: 'answer', type: 'agentMessage', text: '实时回复' }] };
  app.applySnapshot(frame, true);
  assert.ok(reads < 5000, `无重叠窗口读取了 ${reads} 次历史轮次 ID`);
  windowReads = 0;
  assert.equal(app.capture().turns.length, history.length);
  assert.equal(windowReads, 0, '单独保存已读前缀时不查新窗口');
  reads = 0;
  await settled();
  assert.deepEqual(requests, [
    '/api/threads/parent/history?items=1&parts=1&cursor=before-1004',
    '/api/threads/parent/history?items=1&parts=1&cursor=before-1002',
  ]);
  // 每页定位两端只读一次旧 ID，建立索引时查找和插入各读一次。
  assert.ok(reads <= requests.length * history.length * 3, `连续补页读取了 ${reads} 次历史轮次 ID`);
  assert.deepEqual(ids(app.turns.value), ids(turns(1, 1027)));
  assert.equal(app.turns.value[1003].items[0].text, '实时回复');
  assert.equal(app.arrivingTurns.size, 0);
});

for (const reversed of [false, true]) {
  test(`补页等待期间${reversed ? '新窗口排到旧端之前' : '旧端在前'}，重复边界仍以首次出现为准`, async t => {
    const pending = deferred();
    const app = fixture(t, () => pending.promise);
    app.selectedId.value = 'parent';
    app.turns.value = turns(1, 2);
    app.applySnapshot(snapshot(4, 5, 'before-4'), true);
    const [first, older, newer, last] = app.turns.value;
    const duplicate = { ...(reversed ? newer : older), status: 'interrupted' };
    app.turns.value = reversed ? [first, newer, duplicate, older, last] : [first, older, duplicate, newer, last];
    pending.resolve(page(3, 3, null));
    await settled();
    assert.equal(app.historyError.value, '');
    assert.deepEqual(app.turns.value, reversed
      ? [first, newer, older, ...turns(3, 3), last]
      : [first, older, ...turns(3, 3), newer, last]);
  });
}

test('完整首帧只做合并，末尾窗口重连或追加一轮时不额外遍历更早的缓存', t => {
  const app = fixture(t, assert.fail);
  app.selectedId.value = 'parent';
  let reads = 0;
  const history = turns(1, 1000).map(({ id, ...turn }) => ({ ...turn, get id() { reads++; return id; } }));
  for (const frame of [snapshot(1, 1000, null), snapshot(981, 1000, 'before-981'), snapshot(981, 1001, 'before-981')]) {
    const appended = frame.turns.at(-1).id === 'turn-1001';
    reads = 0;
    if (appended) app.mergeTurns(history, frame.turns);
    const mergeReads = reads;
    reads = 0;
    app.turns.value = history;
    app.applySnapshot(frame, !appended);
    assert.ok(reads <= mergeReads + frame.turns.length, `窗口有 ${frame.turns.length} 轮，通用合并外读取了 ${reads - mergeReads} 次缓存轮次 ID`);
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

test('连续文字追加共用跟随帧，只改状态不主动滚动，新轮到达保留阅读行', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  const answer = { id: 'answer', type: 'agentMessage', text: '开' };
  app.turns.value = [...turns(1, 4), { id: 'current', status: 'inProgress', items: [answer] }];
  app.stickToBottom.value = true;
  const contentHeight = () => app.turns.value.length * 240;
  const readHeight = t.mock.fn(contentHeight);
  Object.defineProperty(list, 'scrollHeight', { get: readHeight });
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'current', itemId: 'answer', offset: 1, text: '始' }] });
  app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'current', itemId: 'answer', offset: 2, text: '了' }] });
  await nextTick();
  assert.equal(app.turns.value.at(-1).items[0].text, '开始了');
  assert.equal(readHeight.mock.callCount(), 1);
  assert.equal(list.scrollTop, contentHeight());

  const update = { connection: 'live', thread: { id: 'child' } };
  app.applyUpdate({ ...update, turns: [{ id: 'current', status: 'completed', itemOrder: ['answer'] }], updates: [] });
  await nextTick();
  assert.equal(app.turns.value.at(-1).status, 'completed');
  assert.equal(readHeight.mock.callCount(), 1);
  assert.equal(app.arrivingTurns.size, 0);

  app.locateMessage('turn-3', 'turn-3-row');
  const top = list.scrollTop;
  app.applyUpdate({ ...update, turns: [{ id: 'next', status: 'inProgress', itemOrder: ['reply'] }],
    updates: [{ turnId: 'next', item: { id: 'reply', type: 'agentMessage', text: '新回复' } }] });
  await nextTick();
  assert.equal(app.restoreCalls.length, 1);
  assert.equal(list.scrollTop, top);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.readingTurn.value, 'turn-3');
  assert.deepEqual([...app.arrivingTurns], ['next']);
});

for (const desktop of [false, true]) {
  test(`${desktop ? '桌面常驻子对话' : '手机委派'}列表在正文增量期间复用，执行者信息或顺序变化时更新`, t => {
    const app = fixture(t, assert.fail);
    app.props.desktopWorkspace = desktop;
    app.dockedChatPanel.value = desktop;
    app.delegationOpen.value = !desktop;
    const first = { id: 'a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'one', agentPath: '/a/检查' };
    const second = { ...first, id: 'b', agentThreadId: 'two', agentPath: '/b/检查' };
    const update = (items, text = '') => {
      app.turns.value = [{ id: 'parent', status: 'inProgress', items: [...items, { id: 'reply', type: 'agentMessage', text }] }];
      return app.delegationTargets.value;
    };
    const initial = update([first, second]);
    assert.deepEqual(ids(initial), ['one', 'two']);
    for (let i = 1; i <= 10; i++) assert.equal(update([first, second], '正文增量 ' + i), initial);
    assert.equal(update([{ ...first }, { ...second }]), initial);
    const moved = { ...first, agentPath: '/new/检查' };
    assert.equal(update([moved, second])[0].path, moved.agentPath);
    const finished = { ...moved, kind: 'completed' };
    assert.equal(update([finished, second])[0].status, '已完成');
    assert.deepEqual(ids(update([second, finished])), ['two', 'one']);
    assert.deepEqual(ids(update([second, { ...finished, agentThreadId: 'three' }])), ['two', 'three']);
    const renamed = { id: 'wait', type: 'collabAgentToolCall', agentsStates: {
      three: { name: '复核', agentPath: finished.agentPath, status: 'completed' },
    } };
    assert.equal(update([second, renamed])[1].name, '复核');
    assert.equal(initial[0].status, '已启动');
  });
}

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

test('桌面同名子对话按唯一完整路径或完整 ID 区分，唯一名称保持不变', t => {
  const app = fixture(t, assert.fail);
  app.props.desktopWorkspace = true;
  app.dockedChatPanel.value = true;
  const activity = (id, agentPath, kind = 'started') => ({ id: 'activity-' + id, type: 'subAgentActivity', agentThreadId: id, agentPath, kind });
  app.turns.value = [{ id: 'parent', status: 'completed', items: [
    activity('12345678-path-a', '/root/a/检查'),
    activity('12345678-path-b', '/root/b/检查'),
    activity('12345678-shared-a', '/root/shared/检查'),
    activity('12345678-shared-b', '/root/shared/检查'),
    activity('87654321-no-path-a', ''),
    activity('87654321-no-path-b', ''),
    activity('solo-id', '/root/solo/独立'),
  ] }];

  assert.deepEqual(app.desktopDelegationTargets.value.map(({ id, label, title, accessibleLabel }) => [id, label, title, accessibleLabel]), [
    ['12345678-path-a', '检查 · /root/a/检查', '检查 · /root/a/检查', '检查 · /root/a/检查 · 已启动'],
    ['12345678-path-b', '检查 · /root/b/检查', '检查 · /root/b/检查', '检查 · /root/b/检查 · 已启动'],
    ['12345678-shared-a', '检查 · 12345678-shared-a', '检查 · 12345678-shared-a', '检查 · 12345678-shared-a · 已启动'],
    ['12345678-shared-b', '检查 · 12345678-shared-b', '检查 · 12345678-shared-b', '检查 · 12345678-shared-b · 已启动'],
    ['87654321-no-path-a', '子智能体 · 87654321-no-path-a', '子智能体 · 87654321-no-path-a', '子智能体 · 87654321-no-path-a · 已启动'],
    ['87654321-no-path-b', '子智能体 · 87654321-no-path-b', '子智能体 · 87654321-no-path-b', '子智能体 · 87654321-no-path-b · 已启动'],
    ['solo-id', '独立', '/root/solo/独立', '独立 · 已启动'],
  ]);

  app.turns.value = [{ id: 'parent', status: 'completed', items: [
    activity('12345678-shared-a', '/root/shared/检查', 'completed'),
    activity('12345678-path-b', '/root/b/检查'),
    activity('solo-id', '/root/solo/独立'),
  ] }];
  assert.deepEqual(app.desktopDelegationTargets.value.map(({ id, status }) => [id, status, conversationLink(id)]), [
    ['12345678-shared-a', '已完成', '/?thread=12345678-shared-a'],
    ['12345678-path-b', '已启动', '/?thread=12345678-path-b'],
    ['solo-id', '已启动', '/?thread=solo-id'],
  ]);
});

test('桌面普通目录倒查最后一个可显示的提问，切聊天后同编号详情按聊天和版本取用', async t => {
  const { app, scope } = conversationStreamFixture(t);
  app.props.desktopWorkspace = true;
  window.location = new URL('https://example.test/');
  window.history = { replaceState(state) { this.state = state; } };

  // 让 openThread 保存实际阅读帧，详情从子组件按 ItemView 的键写入同一份缓存。
  let detail;
  const Question = {
    setup() {
      detail = useConversationItemDetail(() => JSON.stringify([app.selectedId.value, 'last']));
      return () => null;
    },
  };
  const page = createRenderer({ createComment: () => ({}), insert() {}, remove() {} }).createApp({
    setup() {
      Object.assign(app.conversationHistory, useConversationHistory(app.conversationHistory));
      return () => h(Question);
    },
  });
  scope.run(() => onScopeDispose(() => page.unmount()));
  page.mount({});

  const recent = t.mock.method(app.conversationHistory, 'recentTurns');
  const loaded = t.mock.method(app.conversationHistory, 'loadedItem');
  const question = (id, text) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] });
  const earlier = [question('old', '更早的长提问'.repeat(2000))];
  let earlierReads = 0;
  function questionHistory(preview, detailVersion = 'v1') {
    const deferred = { detailsAvailable: true, detailVersion, deferredBody: true };
    return [
      { id: 'older', status: 'completed', get items() { earlierReads++; return earlier; } },
      { id: 'questions', status: 'completed', items: [
        { ...question('first', '同轮第一问'), ...deferred },
        { ...question('last', preview), ...deferred },
        question('blank', '   '),
      ] },
      { id: 'latest', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: '末轮仅有回复',
        detailsAvailable: true, detailVersion, deferredText: { version: detailVersion, tail: '' } }] },
    ];
  }
  function check(threadId, expected) {
    earlierReads = 0;
    recent.mock.resetCalls();
    loaded.mock.resetCalls();
    assert.equal(app.recentQuestion(threadId), expected);
    assert.equal(earlierReads, 0, '命中后不再访问更早的长提问');
    assert.ok(recent.mock.callCount() <= (threadId === app.selectedId.value ? 0 : 1), '仅离开的聊天需要查询阅读帧');
    assert.ok(loaded.mock.callCount() <= (expected === undefined ? 0 : 2), '最多读取命中轮的两个延迟提问');
    for (const { arguments: [owner, item] } of loaded.mock.calls) {
      assert.equal(owner, threadId);
      assert.equal(item.type, 'userMessage');
    }
  }

  app.turns.value = questionHistory('甲预览');
  check('unopened', undefined);
  check('child', '甲预览');
  const firstLine = '长提问'.repeat(39);
  detail.save({ id: 'last', type: 'userMessage', content: [
    { type: 'text', text: firstLine }, { type: 'inputText', text: '📌后面的正文'.repeat(500) },
  ] }, 'v1');
  const excerpt = firstLine + '\n📌';
  check('child', excerpt);

  app.openThread({ id: 'parent', title: '乙' });
  await nextTick();
  assert.equal(app.selectedId.value, 'parent');
  app.turns.value = questionHistory('乙预览');
  check('parent', '乙预览');
  detail.save(question('last', '乙全文'), 'v1');
  check('parent', '乙全文');
  check('child', excerpt);

  app.turns.value = questionHistory('乙新版预览', 'v2');
  check('parent', '乙新版预览');
  app.openThread({ id: 'child', title: '甲' });
  await settled();
  assert.equal(app.selectedId.value, 'child');
  check('parent', '乙新版预览');
  check('child', excerpt);
  assert.deepEqual(app.submissions.calls, [], '预览最近提问不请求详情');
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

test('当前聊天改名每个目录只写一次，移出搜索前同步新名，重开的面板保留搜索行字段', t => {
  const app = fixture(t, assert.fail);
  const current = { id: 'child', title: '旧词 正文', updatedAt: 10, pinnedIndex: 3 };
  const row = { id: current.id, title: '旧词 目录', isUnread: true, pinnedIndex: 0 };
  app.selectedThread.value = current;
  app.threads.value = [row];
  app.archiveCatalog.threads.value = [{ ...row, archived: true }];
  app.searchOpen.value = true;
  app.search.value = '旧词';
  app.searchCatalog.threads.value = [row];
  app.manageFromList(row, assert.fail);
  app.closeManagement();
  app.manageFromList(row, assert.fail);
  const latest = { ...row, updatedAt: 20 };
  app.searchCatalog.threads.value = [latest];
  const titles = [];
  t.after(watch(app.searchCatalog.threads, rows => titles.push(rows[0]?.title), { flush: 'sync' }));
  const writes = [app.normalCatalog, app.archiveCatalog, app.searchCatalog].map(catalog => t.mock.method(catalog, 'updateCatalogThread'));

  const title = '新名称';
  app.managedThread({ threadId: current.id, title });
  assert.deepEqual(writes.map(write => write.mock.callCount()), [1, 1, 1]);
  assert.deepEqual(app.selectedThread.value, { ...current, title });
  assert.deepEqual(app.threads.value, [{ ...row, ...current, title }]);
  assert.deepEqual(app.archiveCatalog.threads.value, [{ ...row, ...current, archived: true, title }]);
  assert.deepEqual(titles, [title, undefined]);
  assert.deepEqual(app.managementThread.value, { ...latest, title });
});

test('当前聊天置顶和取消置顶各写一次并各自刷新，保留目录行序和独有字段', t => {
  const app = fixture(t, assert.fail);
  const other = { id: 'other', title: '另一聊天' };
  const current = app.selectedThread.value;
  const catalogs = [app.normalCatalog, app.archiveCatalog, app.searchCatalog];
  for (const catalog of catalogs) catalog.threads.value = [other, { id: current.id, title: '目录旧名', updatedAt: 5 }];
  const writes = catalogs.map(catalog => t.mock.method(catalog, 'updateCatalogThread'));
  const refreshes = catalogs.map(catalog => t.mock.method(catalog, 'refresh'));
  for (const pinned of [true, false]) {
    app.managedThread({ threadId: current.id, pinned });
    const updated = { ...current, pinnedIndex: pinned ? 1 : undefined };
    assert.deepEqual(app.selectedThread.value, updated);
    for (const catalog of catalogs) assert.deepEqual(catalog.threads.value, [other, { ...updated, updatedAt: 5 }]);
  }
  assert.deepEqual(writes.map(write => write.mock.callCount()), [2, 2, 2]);
  for (const refresh of refreshes) assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[true], [true]]);
});

for (const [label, title, shouldRemain] of [
  ['不匹配时移除 A', '新词 A', false],
  ['匹配时保留 A', '旧词 新词 A', true],
]) {
  test(`搜索中改名成功后${label}，关闭回焦只读取当前结果`, async t => {
    const app = fixture(t, assert.fail);
    const a = { id: 'A', title: '旧词 A' };
    const b = { id: 'B', title: '旧词 B' };
    app.searchOpen.value = true;
    app.search.value = '旧词';
    app.threads.value = [a, b];
    app.searchCatalog.threads.value = [a, b];
    const rows = [];
    let fallbackFocus = 0;
    app.searchToggle.value = { focus: () => fallbackFocus++ };
    app.manageFromList(a, async () => {
      rows.push(app.searchCatalog.threads.value.map(thread => thread.id));
      return app.searchCatalog.threads.value.some(thread => thread.id === a.id);
    });
    app.document.activeElement = app.document.body;
    app.closeManagement();
    app.managedThread({ threadId: a.id, title });
    app.finishManagementClose();
    await nextTick();

    assert.equal(app.threads.value.find(thread => thread.id === a.id)?.title, title);
    assert.deepEqual(app.searchCatalog.threads.value.map(thread => thread.id), shouldRemain ? ['A', 'B'] : ['B']);
    assert.deepEqual(rows, [shouldRemain ? ['A', 'B'] : ['B']]);
    assert.equal(fallbackFocus, shouldRemain ? 0 : 1);
  });
}

for (const [label, title, expectedIds] of [
  ['匹配新词', '新词 A', ['A', 'B']],
  ['不匹配新词', '旧词 A', ['B']],
]) {
  test(`通知打断后换词搜索并管理 B，A 迟到的改名结果${label}时只保留 B 的面板和回焦`, async t => {
    const app = fixture(t, assert.fail);
    const a = { id: 'A', title: '旧词 新词 A' };
    const b = { id: 'B', title: '新词 B' };
    app.threads.value = [a, b];
    app.toggleSearch();
    app.search.value = '旧词';
    app.searchCatalog.threads.value = [a];
    const oldRestores = [];
    app.manageFromList(a, async () => { oldRestores.push('A'); return true; });
    app.openNotifiedThread(b.id);
    await nextTick();
    assert.equal(app.managementOpen.value, false);
    app.document.activeElement = app.document.body;
    app.finishManagementClose();
    assert.deepEqual(oldRestores, []);
    assert.equal(app.selectedId.value, 'child');
    app.finishSearchClose();
    await nextTick();
    assert.equal(app.selectedId.value, b.id);
    assert.equal(app.selectedThread.value.title, b.title);

    app.toggleSearch();
    assert.equal(app.searchOpen.value, true);
    app.search.value = '新词';
    app.searchCatalog.threads.value = [a, b];
    const newRestores = [];
    app.manageFromList(b, async () => {
      newRestores.push(ids(app.searchCatalog.threads.value));
      return true;
    });
    app.managedThread({ threadId: a.id, title });
    assert.equal(app.managementOpen.value, true);
    assert.deepEqual(app.threads.value, [{ ...a, title }, b]);
    assert.equal(app.selectedThread.value.title, b.title);
    assert.equal(app.managementThread.value.id, b.id);
    assert.equal(app.managementThread.value.title, b.title);
    assert.deepEqual(ids(app.searchCatalog.threads.value), expectedIds);
    assert.deepEqual(newRestores, []);

    app.closeManagement();
    app.finishManagementClose();
    await nextTick();
    assert.deepEqual(newRestores, [expectedIds]);
    assert.equal(app.managementThread.value, null);
  });
}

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
    else {
      assert.equal(app.managementThread.value.isUnread, true);
      const statuses = app.normalCatalog.statuses;
      assert.equal(app.managementPending.value, '', '刷新中不从未读标记推断提醒');
      statuses.value = new Map([['other', '待回答']]);
      assert.equal(app.managementPending.value, '');
      app.threads.value = [{ ...row, isUnread: true }];
      statuses.value = new Map([[row.id, '待审批']]);
      assert.equal(app.managementThread.value.title, '正文最新名称');
      assert.equal(app.managementPending.value, '待审批');
      app.pendingSends.add(row.id);
      assert.equal(app.managementPending.value, '待审批、投递待确认');
      statuses.value = undefined;
      assert.equal(app.managementPending.value, '投递待确认');
    }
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

test('切换菜单复用审阅请求，换卡、撤权与聊天切换按当前状态更新', t => {
  const app = fixture(t, assert.fail);
  app.capabilities.value = { native: true, asyncReplies: true, interactions: false };
  app.interactionReplies.value = new InteractionReplyState();
  const replies = app.interactionReplies.value;
  const question = { id: 'q', source: 'async-message', kind: 'questions', replySupported: true };
  const approval = { id: 'a', kind: 'approval', replySupported: true };
  replies.sync('child', [question, approval]);
  const requests = app.reviewRequests.value;
  assert.deepEqual(ids(requests), ['q', 'a']);
  assert.equal(app.canReplyToInteraction.value, true);
  app.chatMenu.value = true;
  replies.select('a');
  assert.equal(app.reviewRequests.value, requests);
  assert.equal(app.canReplyToInteraction.value, false);
  replies.ready = 'async';
  assert.deepEqual(ids(app.reviewRequests.value), ['q']);
  replies.drafts.q.deliveryStatus = 'accepted';
  assert.deepEqual(app.reviewRequests.value, []);
  replies.sync('other', [approval]);
  assert.deepEqual(app.reviewRequests.value, []);
});

test('管理关闭时跳过待回复检查，重开读取最新聊天和提醒，返回列表后以当前目录为准', t => {
  const app = fixture(t, assert.fail);
  let pendingReads = 0;
  app.interactionReplies.value = {
    threadId: 'child',
    get pending() {
      pendingReads++;
      return [{}];
    },
  };
  app.queueState.value = { messages: [{}] };
  app.normalCatalog.statuses.value = new Map([['child', '待审批']]);
  assert.equal(app.managementThread.value, null);
  assert.equal(app.managementPending.value, '');
  assert.equal(pendingReads, 0);
  app.openManagement();
  assert.equal(app.managementThread.value, app.selectedThread.value);
  assert.equal(app.managementPending.value, '有待处理请求、队列中还有消息');
  assert.equal(pendingReads, 1);
  app.closeManagement();
  app.queueState.value = { messages: [] };
  app.selectedThread.value = { id: 'child', title: '更新后的标题' };
  assert.equal(app.managementThread.value, null);
  assert.equal(app.managementPending.value, '');
  assert.equal(pendingReads, 1);
  app.openManagement();
  assert.equal(app.managementThread.value.title, '更新后的标题');
  assert.equal(app.managementPending.value, '有待处理请求');
  assert.equal(pendingReads, 2);
  app.closeManagement();
  app.openProjects();
  app.manageFromList({ id: 'child', title: '列表行' }, assert.fail);
  assert.equal(app.managementPending.value, '待审批');
});

for (const queueFirst of [true, false]) {
  test(`A→B→A 后从正文重开管理，目录先更新时只显示 A 分批到达的提醒（${queueFirst ? '队列先到' : '待处理先到'}）`, async t => {
    const app = fixture(t, assert.fail);
    const a = { id: 'child', title: '聊天 A' };
    const b = { id: 'other', title: '聊天 B' };
    app.threads.value = [a, b];
    app.interactionReplies.value = { threadId: a.id, pending: [{ id: 'previous' }] };
    app.openManagement();
    assert.equal(app.managementPending.value, '有待处理请求');
    app.closeManagement();
    app.openProjects();
    await nextTick();
    app.openThread(b);
    await nextTick();
    assert.equal(app.selectedId.value, b.id);
    app.interactionReplies.value = { threadId: b.id, pending: [{ id: 'b-request' }] };

    app.openProjects();
    await nextTick();
    app.normalCatalog.statuses.value = new Map([[a.id, '待回答']]);
    app.openThread(a);
    await nextTick();
    app.openManagement();
    assert.equal(app.managementThread.value.id, a.id);
    assert.equal(app.managementPending.value, '', '目录提醒和 B 的待处理请求都不能填入 A 的正文');

    // 只模拟当前正文的两个输入，夹具不运行队列读取和待处理面板的同步。
    const setQueue = present => { app.queueState.value = { messages: present ? [{ id: 'a-message' }] : [] }; };
    const setRequests = present => { app.interactionReplies.value = { threadId: a.id, pending: present ? [{ id: 'a-request' }] : [] }; };
    const [first, second] = queueFirst ? [setQueue, setRequests] : [setRequests, setQueue];
    first(true);
    assert.equal(app.managementPending.value, queueFirst ? '队列中还有消息' : '有待处理请求');
    second(true);
    assert.equal(app.managementPending.value, '有待处理请求、队列中还有消息');
    app.normalCatalog.statuses.value = new Map([[a.id, '待审批']]);
    assert.equal(app.managementPending.value, '有待处理请求、队列中还有消息');
    first(false);
    assert.equal(app.managementPending.value, queueFirst ? '有待处理请求' : '队列中还有消息');
    second(false);
    assert.equal(app.managementPending.value, '', '正文提醒清空后不回退到目录状态');
  });
}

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

test('审阅批注草稿按聊天、轮次、记录和路径隔离，关闭重开可恢复且取消后清理', async t => {
  const app = fixture(t, assert.fail);
  const draft = { number: 7, text: '-old', removed: true, comment: '保留意见' };
  app.selectedId.value = 'chat-a';
  app.openReview('turn-a', 'src/a.ts');
  app.updateReviewDraft('item-a', draft);
  assert.deepEqual(app.reviewDraftFor('item-a'), {
    threadId: 'chat-a', turnId: 'turn-a', path: 'src/a.ts', itemId: 'item-a', ...draft,
  });
  app.reviewTarget.value = undefined;
  app.openReview('turn-a', 'src/a.ts');
  assert.deepEqual(app.reviewTarget.value, {
    turnId: 'turn-a', path: 'src/a.ts', source: { itemId: 'item-a', number: 7, text: '-old', pending: true },
  });
  assert.deepEqual(app.reviewSourceFor('item-a'), { itemId: 'item-a', number: 7, text: '-old', pending: true });

  app.updateReviewDraft('item-a');
  assert.equal(app.reviewDraftFor('item-a'), undefined);
  assert.equal(app.reviewSourceFor('item-a'), undefined);
  app.reviewTarget.value = undefined;
  app.selectedId.value = 'chat-b';
  await nextTick();
  app.openReview('turn-a', 'src/a.ts');
  assert.equal(app.reviewTarget.value?.source, undefined, '其他聊天不能看到原聊天批注');
  app.selectedId.value = 'chat-a';
  await nextTick();
  app.openReview('turn-a', 'src/a.ts');
  assert.equal(app.reviewTarget.value?.source, undefined, '取消后同一聊天也不恢复旧批注');
});

test('文件行引用在同轮和新轮输出时复用审阅，跟随已完成编辑的更正、排序和撤下并保留原摘录', async t => {
  const app = fixture(t, assert.fail);
  app.props.desktopWorkspace = true;
  const path = 'src/shared.ts';
  const edit = (id, file = path) => ({
    id, type: 'fileChange', status: 'completed', changes: [{ path: file, diff: '@@ -7 +7 @@\n-' + id + '\n+新' + id }],
  });
  let earlierReads = 0;
  let changeReads = 0;
  let earlierItemReads = 0;
  let editTypeReads = 0;
  let lineCountReads = 0;
  const first = edit('B');
  first.changes[0].additions = 2;
  app.turns.value = [
    { get id() { earlierReads++; return 'earlier'; }, status: 'completed', items: [edit('other')] },
    { id: 'current', status: 'inProgress', items: [
      {
        ...first,
        get id() { earlierItemReads++; return 'B'; },
        get type() { editTypeReads++; return first.type; },
        get changes() { changeReads++; return first.changes; },
      },
      { ...edit('A'), status: 'inProgress' },
      { id: 'answer', type: 'agentMessage', text: '' },
    ] },
  ];
  const quote = '> src/shared.ts · 原第 7 行 · 轮次 current · 记录 A\n> -A\n\n请保留原始值';
  app.draft.value = quote;
  app.showSource(app.quoteSources.value[0]);
  assert.equal(app.reviewTarget.value, undefined, '原记录尚未完成，不能借同路径的 B 打开');
  assert.equal(app.notice.value, '未找到原文件记录，草稿保留了原摘录。');
  assert.equal(app.draft.value, quote);
  app.notice.value = '';

  const completed = edit('A');
  completed.changes[0] = { ...completed.changes[0], get additions() { lineCountReads++; return 1; } };
  app.applyUpdate({ connection: 'live', updates: [{ turnId: 'current', item: completed }] });
  earlierReads = earlierItemReads = changeReads = lineCountReads = 0;
  app.showSource(app.quoteSources.value[0]);
  assert.equal(earlierReads, 0, '核对来源时复用轮次索引');
  assert.equal(earlierItemReads, 0, '核对来源时复用原轮记录索引');
  assert.equal(changeReads, 0, '核对来源只检查 A 的文件路径');
  assert.equal(lineCountReads, 0, '核对路径不读取增删行数');
  assert.deepEqual(app.reviewTarget.value, {
    turnId: 'current', path, source: { itemId: 'A', number: 7, text: '-A' },
  });
  const reviewed = app.reviewedFile.value;
  assert.equal(reviewed.path, path);
  assert.equal(reviewed.additions, 3, '实际打开后仍汇总同路径全部已完成记录');
  assert.deepEqual(ids(reviewed.items), ['B', 'A']);
  assert.ok(changeReads > 0 && lineCountReads > 0);
  changeReads = lineCountReads = 0;
  for (let offset = 0; offset < 3; offset++) {
    app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'current', itemId: 'answer', offset, text: '字' }] });
    assert.equal(app.reviewedFile.value, reviewed);
  }
  assert.equal(app.turns.value[1].items[2].text, '字字字');
  const update = { connection: 'live', thread: { id: 'child' } };
  const current = { id: 'current', status: 'inProgress', itemOrder: ['B', 'A', 'answer', 'C'] };
  app.applyUpdate({ ...update, turns: [current], updates: [{ turnId: 'current', item: { ...edit('C'), status: 'inProgress' } }] });
  assert.equal(app.turns.value[1].items.at(-1).status, 'inProgress');
  assert.equal(app.reviewedFile.value, reviewed);
  assert.equal(changeReads, 0, '同轮正文和未完成的编辑不重新读取文件差异');
  assert.equal(lineCountReads, 0, '已汇总的增删行数不重复读取');

  const finished = { ...current, status: 'completed' };
  app.applyUpdate({ ...update, turns: [finished, { id: 'next', status: 'inProgress', itemOrder: ['reply'] }], updates: [
    { turnId: 'current', item: edit('C') },
    { turnId: 'next', item: { id: 'reply', type: 'agentMessage', text: '' } },
  ] });
  const allEdits = app.reviewedFile.value;
  assert.deepEqual(ids(allEdits.items), ['B', 'A', 'C']);
  changeReads = 0;
  for (let offset = 0; offset < 3; offset++) {
    app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'next', itemId: 'reply', offset, text: '字' }] });
    earlierReads = editTypeReads = 0;
    assert.equal(app.reviewedFile.value, allEdits);
    assert.equal(earlierReads, 0, '紧凑增量已建索引，读取审阅时不再从头查轮次');
    assert.equal(editTypeReads, 0, '新轮输出不重新筛选旧轮的编辑');
  }
  assert.equal(changeReads, 0, '新轮连续追加不重新汇总旧轮文件');

  app.applyUpdate({ ...update, turns: [{ ...finished, itemOrder: ['C', 'A', 'B', 'answer'] }], updates: [] });
  assert.deepEqual(ids(app.reviewedFile.value.items), ['C', 'A', 'B']);
  app.applyUpdate({ ...update, turns: [{ ...finished, itemOrder: ['B', 'A', 'answer'] }], updates: [] });
  assert.deepEqual(ids(app.reviewedFile.value.items), ['B', 'A']);
  const corrected = edit('A');
  corrected.changes[0].diff = '@@ -7 +7 @@\n-A\n+更正';
  app.applyUpdate({ connection: 'live', updates: [{ turnId: 'current', item: corrected }] });
  assert.equal(app.reviewedFile.value.items[1], corrected);
  assert.deepEqual(app.reviewTarget.value.source, { itemId: 'A', number: 7, text: '-A' });
  app.applyUpdate({ connection: 'live', updates: [{ turnId: 'current', item: edit('A', 'src/moved.ts') }] });
  assert.deepEqual(ids(app.reviewedFile.value.items), ['B']);
  changeReads = 0;
  app.reviewTarget.value = { turnId: 'current', path: 'src/moved.ts' };
  assert.deepEqual(ids(app.reviewedFile.value.items), ['A']);
  assert.equal(changeReads, 0, '同轮切换路径复用文件汇总');
  app.reviewTarget.value = { turnId: 'earlier', path };
  assert.deepEqual(ids(app.reviewedFile.value.items), ['other']);

  app.reviewTarget.value = undefined;
  const continuation = '\n再检查调用方';
  app.draftText.value += continuation;
  function checkUnavailable(message) {
    app.showSource(app.quoteSources.value[0]);
    assert.equal(app.notice.value, message);
    assert.equal(app.reviewTarget.value, undefined);
    assert.equal(app.reviewedFile.value, undefined);
    assert.equal(app.draft.value, quote + continuation);
  }

  await nextTick();
  checkUnavailable('未找到原文件记录，草稿保留了原摘录。');
  app.reviewTarget.value = { turnId: 'current', path: 'src/moved.ts' };
  assert.deepEqual(ids(app.reviewedFile.value.items), ['A']);
  app.applyUpdate({ connection: 'live', thread: { id: 'child' },
    turns: [{ id: 'current', status: 'completed', itemOrder: ['B'] }], updates: [] });
  await nextTick();
  assert.equal(app.reviewedFile.value, undefined);
  app.reviewTarget.value = undefined;
  checkUnavailable('原记录已变化或尚未加载，草稿保留了原摘录。');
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

test('部分历史轮从缓存首条开始时不扫描后续条目 ID，仍接收等长更正和截短', t => {
  const app = fixture(t, assert.fail);
  let reads = 0;
  const entries = text => Array.from({ length: 40 }, (_, index) => ({
    get id() {
      if (index > 0) reads++;
      return 'item-' + index;
    },
    type: 'agentMessage', text: index === 20 ? text : '正文',
  }));
  const history = items => ({ thread: { id: 'child' }, connection: 'history', nextCursor: 'before',
    turns: [{ id: 'long', status: 'completed', itemsPartial: true, items }] });
  app.applySnapshot(history(entries('原文')), true);
  const cached = app.turns.value[0];
  reads = 0;
  app.applySnapshot({ ...history(entries('更正')), changedFileCount: 2 });
  assert.equal(reads, 0);
  assert.equal(app.turns.value[0].items[20].text, '更正');
  assert.equal(cached.items[20].text, '原文');
  app.applySnapshot(history(entries('更正').slice(0, 21)));
  assert.equal(app.turns.value[0].items.length, 21);
  assert.equal(app.turns.value[0].itemsPartial, true);
  assert.equal(app.loadingHistory.value, false);
  assert.equal(app.changedFileCount.value, 2);
});

test('同轮大窗口重连只扫描一次新旧条目，保留历史并启动原补页', t => {
  let oldIdReads = 0;
  let newIdReads = 0;
  const cached = Array.from({ length: 1000 }, (_, index) => ({
    get id() { oldIdReads++; return 'old-' + index; }, type: 'agentMessage', text: '已读正文',
  }));
  const incoming = Array.from({ length: 1000 }, (_, index) => ({
    get id() { newIdReads++; return 'new-' + index; }, type: 'agentMessage', text: '重连正文',
  }));
  for (const tail of [[], [{ id: 'next', status: 'inProgress', items: [] }]]) {
    oldIdReads = 0;
    newIdReads = 0;
    const requests = [];
    const app = fixture(t, url => { requests.push(url); return new Promise(() => {}); });
    app.turns.value = [{ id: 'long', status: 'inProgress', items: cached }];
    app.applySnapshot({ thread: { id: 'child' }, connection: 'live', nextCursor: 'before-new',
      turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, items: incoming }, ...tail],
    }, true);
    // 除首尾边界外，两段条目只在合并时读取 ID。
    assert.ok(oldIdReads <= cached.length + 8, `旧窗口重复扫描，读取 ${oldIdReads} 次`);
    assert.ok(newIdReads <= incoming.length + 8, `新窗口重复扫描，读取 ${newIdReads} 次`);
    t.diagnostic(`追加 ${tail.length} 轮，1000 条已读与 1000 条重连正文，旧 ID 读取 ${oldIdReads} 次，新 ID 读取 ${newIdReads} 次`);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /cursor=before-new$/);
    assert.deepEqual(ids(app.turns.value), ['long', ...ids(tail)]);
    assert.equal(app.turns.value[0].items.length, 2000);
    assert.equal(app.turns.value[0].items[0], cached[0]);
    assert.equal(app.turns.value[0].items[1000], incoming[0]);
    const saved = app.capture();
    assert.deepEqual(ids(saved.turns), ['long']);
    assert.equal(saved.turns[0].items.length, 1000, '缺口补齐前缓存只保存连续的已读历史');
    assert.equal(app.draft.value, '未发送的草稿');
  }
});

test('重连首轮与缓存末条相交并追加新轮时不复查旧条目，重复轮仍按原窗口判断', t => {
  const requests = [];
  const app = fixture(t, url => { requests.push(url); return new Promise(() => {}); });
  let reads = 0;
  const cached = Array.from({ length: 1000 }, (_, index) => ({
    get id() { reads++; return 'old-' + index; }, type: 'agentMessage', text: '已读正文',
  }));
  app.turns.value = [{ id: 'long', status: 'inProgress', items: cached }];
  app.historyCursor.value = 'before-old';
  const frame = partialTurnSnapshot(['old-999', 'reply'], 'before-reply');
  frame.turns.push({ id: 'next', status: 'inProgress', items: [] });
  app.applySnapshot(frame);
  assert.ok(reads <= cached.length + 8, `命中后重复扫描旧窗口，读取 ${reads} 次`);
  assert.deepEqual([...app.arrivingTurns], ['next']);
  assert.equal(app.turns.value[0].items[999], frame.turns[0].items[0]);
  assert.equal(app.turns.value[0].items.length, 1001);
  assert.deepEqual(requests, []);
  assert.equal(app.historyCursor.value, 'before-old');

  // 后出现的同轮先插入一条，合并长度恰好等于旧段与首段之和，但首段仍命中了已读条目。
  app.turns.value = partialTurnSnapshot(['a', 'read'], null).turns;
  const repeated = partialTurnSnapshot(['read', 'new'], 'before-new');
  repeated.turns.push(...partialTurnSnapshot(['a', 'insert', 'read'], null).turns, frame.turns[1]);
  app.applySnapshot(repeated, true);
  assert.deepEqual(ids(app.turns.value[0].items), ['a', 'insert', 'read', 'new']);
  assert.deepEqual(requests, []);
  assert.equal(app.historyCursor.value, 'before-old');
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

function partialTurnSnapshot(ids, nextCursor) {
  return { thread: { id: 'child' }, connection: 'live', nextCursor, turns: [{
    id: 'long', status: 'inProgress', itemsPartial: true,
    items: ids.map(id => ({ id, type: 'agentMessage', text: id })),
  }] };
}

test('首条不变的部分轮快照替换条目后，紧凑增量按新位置续写并拒绝已移除的旧 ID', t => {
  const { app, sources } = conversationStreamFixture(t);
  const source = sources[0];
  source.emit('snapshot', partialTurnSnapshot(['a', 'b', 'c', 'd'], 'before-a'));
  source.emit('update', { connection: 'live', textAppends: [{ turnId: 'long', itemId: 'b', offset: 1, text: '旧' }] });
  const previous = app.turns.value[0].items;
  assert.equal(previous[1].text, 'b旧');

  // 能力变化触发完整快照。新顺序稳定后，紧凑追加的旧位置和新位置恰好等长。
  const snapshot = partialTurnSnapshot(['a', 'c', 'd', 'e'], 'before-a');
  snapshot.capabilities = { threadReadState: true };
  source.emit('snapshot', snapshot);
  source.emit('update', { connection: 'live', textAppends: [{ turnId: 'long', itemId: 'c', offset: 1, text: '新' }] });
  const current = app.turns.value;
  assert.deepEqual(current[0].items.map(item => item.text), ['a', 'c新', 'd', 'e']);
  assert.deepEqual(previous.map(item => item.text), ['a', 'b旧', 'c', 'd']);

  // 反例：已移除的 b 与现在占据同一位置的 c 都长两字，不能只凭偏移接受旧增量。
  source.emit('update', { connection: 'live', textAppends: [{ turnId: 'long', itemId: 'b', offset: 2, text: '错' }] });
  assert.equal(app.turns.value, current);
  assert.equal(current[0].items[1].text, 'c新');
  assert.ok(source.closed);
  assert.equal(sources.length, 2);
  assert.equal(app.streamStatus.value, 'connecting');
});

test('部分轮仅更新条目顺序时能返回保留行，原行被截去则等它恢复后再返回', async t => {
  const { app, sources } = conversationStreamFixture(t);
  const source = sources[0];
  const snapshot = partialTurnSnapshot(['a', 'hit', 'read', 'tail'], 'before-a');
  source.emit('snapshot', snapshot);
  await nextTick();

  // 默认夹具每轮只挂首行。这里按实时条目模拟同轮正文行，截去的行也随之卸载。
  const list = app.scroller.value;
  list.clientHeight = 100;
  const [turn] = list.querySelectorAll();
  const [row] = turn.querySelectorAll();
  list.querySelectorAll = () => {
    const rows = app.turns.value[0].items.map(({ id }, index) => ({
      ...row, dataset: { historyRow: id },
      getBoundingClientRect() {
        const top = index * 60 - list.scrollTop;
        return { top, bottom: top + 60, height: 60 };
      },
    }));
    return [{
      ...turn, querySelectorAll: () => rows,
      querySelector: selector => rows.find(entry => selector === `[data-history-row="${entry.dataset.historyRow}"]`),
    }];
  };
  async function update(itemOrder, updates = []) {
    source.emit('update', { connection: 'live', thread: snapshot.thread, interactions: [], updates, textAppends: [],
      turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, itemOrder }] });
    await nextTick();
    assert.deepEqual(ids(app.turns.value[0].items), itemOrder);
  }

  function checkReturn(place) {
    app.returnToReading();
    assert.equal(app.restoreCalls.at(-1)[2].row?.dataset.historyRow, place.rowId);
    assert.deepEqual(captureReadingPlace(list), place);
    assert.equal(app.stickToBottom.value, false);
    assert.equal(app.returnPlace.value, undefined);
    assert.equal(app.notice.value, '');
  }

  list.scrollTop = 128;
  app.locateMessage('long', 'hit');
  const place = app.returnPlace.value;
  assert.equal(place.rowId, 'read');
  await update(['a', 'hit', 'read']);
  assert.equal(app.currentReadingPlace().rowId, 'hit');
  checkReturn(place);

  app.locateMessage('long', 'hit');
  const hitTop = list.scrollTop;
  await update(['a', 'hit']);
  app.returnToReading();
  assert.equal(list.scrollTop, hitTop);
  assert.equal(app.currentReadingPlace().rowId, 'hit');
  assert.deepEqual(app.returnPlace.value, place);
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
  assert.equal(app.historyCursor.value, 'before-a');

  await update(['a', 'hit', 'read'], [{ turnId: 'long', item: snapshot.turns[0].items[2] }]);
  checkReturn(place);
  assert.equal(sources.length, 1);
  assert.ok(!source.closed);
});

test('同轮重连缺口要等新快照包含已读条目才取消补页', async t => {
  const pending = deferred();
  const signals = [];
  const app = fixture(t, (_, { signal }) => {
    signals.push(signal);
    return pending.promise;
  });
  app.applySnapshot(partialTurnSnapshot(['a'], null), true);
  app.applySnapshot(partialTurnSnapshot(['d', 'e'], 'before-d'), true);
  app.applySnapshot(partialTurnSnapshot(['c', 'd', 'e'], 'before-c'), true);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  assert.deepEqual(ids(app.capture().turns[0].items), ['a']);

  app.applySnapshot(partialTurnSnapshot(['a', 'b', 'c', 'd', 'e'], null), true);
  assert.equal(signals[0].aborted, true);
  pending.reject(new Error('旧补页已取消'));
  await settled();
  assert.equal(app.historyError.value, '');
  assert.equal(app.loadingHistory.value, false);
  assert.deepEqual(ids(app.capture().turns[0].items), ['a', 'b', 'c', 'd', 'e']);
});

for (const crossTurn of [false, true]) {
  test(`连续重连后首张补页未覆盖上一窗，失败保留原文，重试补齐到${crossTurn ? '上一轮' : '同轮'}已读条目`, async t => {
    const initial = partialTurnSnapshot(['a'], null);
    const earlier = partialTurnSnapshot(crossTurn ? ['b', 'c'] : ['a', 'b', 'c'], null);
    if (crossTurn) {
      initial.turns[0] = { ...initial.turns[0], id: 'old', status: 'completed', itemsPartial: false };
      earlier.turns.unshift(initial.turns[0]);
    }
    const stale = deferred(), pending = deferred(), last = deferred(), requests = [];
    const refreshed = partialTurnSnapshot(['e'], 'before-e');
    refreshed.turns[0].items[0].text = '更新的 e';
    const pages = [stale.promise, partialTurnSnapshot(['f'], 'before-f'), pending.promise, refreshed, last.promise];
    const app = fixture(t, (url, { signal }) => {
      requests.push({ cursor: url.split('cursor=')[1], signal });
      return pages.shift();
    });
    app.applySnapshot(initial, true);
    app.applySnapshot(partialTurnSnapshot(['d', 'e'], 'before-d'), true);
    app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'long', itemId: 'e', offset: 1, text: '续写' }] });
    app.applySnapshot(partialTurnSnapshot(['g', 'h'], 'before-g'), true);
    assert.equal(requests[0].signal.aborted, true);
    stale.resolve(structuredClone(earlier));
    await settled();
    assert.equal(app.loadingHistory.value, true);
    assert.deepEqual(ids(app.turns.value.flatMap(turn => turn.items)), ['a', 'd', 'e', 'f', 'g', 'h']);
    assert.deepEqual(app.capture().turns, initial.turns);

    app.applyUpdate({ connection: 'live', textAppends: [{ turnId: 'long', itemId: 'h', offset: 1, text: '继续' }] });
    pending.reject(new Error('补页失败'));
    await settled();
    assert.equal(app.historyError.value, '补页失败');
    assert.deepEqual(ids(app.turns.value.flatMap(turn => turn.items)), ['a', 'd', 'e', 'f', 'g', 'h']);
    assert.deepEqual(app.turns.value.flatMap(turn => turn.items.map(item => item.text)),
      ['a', 'd', 'e续写', 'f', 'g', 'h继续'], '旧页迟到、补页失败后，重试前仍保留两窗的实时正文');
    assert.deepEqual(app.capture().turns, initial.turns);
    const retry = app.loadOlder();
    await settled();
    assert.deepEqual(requests.map(request => request.cursor), ['before-d', 'before-g', 'before-f', 'before-f', 'before-e']);
    assert.deepEqual(app.turns.value.flatMap(turn => turn.items.map(item => item.text)), ['a', 'd', '更新的 e', 'f', 'g', 'h继续']);
    assert.deepEqual(app.capture().turns, initial.turns);
    earlier.turns.at(-1).items.push({ id: 'd', type: 'agentMessage', text: '更新的 d' });
    last.resolve(earlier);
    await retry;
    const restored = app.capture().turns;
    assert.deepEqual(ids(restored), crossTurn ? ['old', 'long'] : ['long']);
    assert.deepEqual(restored.flatMap(turn => turn.items.map(item => item.text)), ['a', 'b', 'c', '更新的 d', '更新的 e', 'f', 'g', 'h继续']);
    assert.equal(requests.length, 5);
    assert.equal(app.historyError.value, '');
    assert.equal(app.loadingHistory.value, false);
  });
}

test('同轮缺口补回一页后失败，末尾历史快照只补文件数时从失败游标重试到已读条目', async t => {
  const cursors = [];
  const retry = deferred();
  const app = fixture(t, async url => {
    cursors.push(new URL(url, 'https://example.test').searchParams.get('cursor'));
    if (cursors.length === 1) return partialTurnSnapshot(['e', 'f'], 'before-e');
    if (cursors.length === 2) throw new Error('同轮补页失败');
    if (cursors.length === 3) return retry.promise;
    assert.fail('已补到原条目，不应继续读取更早页');
  });
  app.applySnapshot(partialTurnSnapshot(['a', 'b'], 'before-a'), true);
  const history = { ...partialTurnSnapshot(['g', 'h'], 'before-g'), connection: 'history' };
  app.applySnapshot(history, true);
  await settled();
  assert.equal(app.historyError.value, '同轮补页失败');
  assert.equal(app.loadingHistory.value, false);
  assert.deepEqual(ids(app.capture().turns[0].items), ['a', 'b']);

  app.applySnapshot({ ...structuredClone(history), changedFileCount: 0 });
  assert.deepEqual(cursors, ['before-g', 'before-e', 'before-e']);
  assert.equal(app.changedFileCount.value, 0);
  assert.equal(app.loadingHistory.value, true);
  assert.equal(app.historyError.value, '');
  assert.deepEqual(ids(app.capture().turns[0].items), ['a', 'b']);
  retry.resolve(partialTurnSnapshot(['b', 'c', 'd'], 'before-b'));
  await settled();
  assert.equal(cursors.length, 3);
  assert.equal(app.historyCursor.value, 'before-a');
  assert.equal(app.loadingHistory.value, false);
  assert.equal(app.historyError.value, '');
  assert.deepEqual(ids(app.capture().turns[0].items), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
});

test('同轮补页时实时窗口在首条之前插入消息，补页后仍按实时顺序显示', async t => {
  const pending = deferred();
  const app = fixture(t, () => pending.promise);
  app.applySnapshot(partialTurnSnapshot(['a'], null), true);
  app.applySnapshot(partialTurnSnapshot(['d', 'e'], 'before-d'), true);
  app.applyUpdate({ connection: 'live', thread: { id: 'child' },
    turns: [{ id: 'long', status: 'inProgress', itemsPartial: true, itemOrder: ['c', 'd', 'e'] }],
    updates: [{ turnId: 'long', item: { id: 'c', type: 'agentMessage', text: 'c' } }] });
  pending.resolve(partialTurnSnapshot(['a', 'b'], null));
  await settled();
  assert.deepEqual(ids(app.turns.value[0].items), ['a', 'b', 'c', 'd', 'e']);
});

test('退出列表后重进同一聊天检查恢复，切其他聊天及已返回列表的迟到激活不重复连接', async t => {
  const app = fixture(t, async () => ({}));
  app.openProjects();
  await app.activateConversation('child', 'project');
  assert.deepEqual(app.stream.resumptions, ['child']);
  await app.activateConversation('other', 'project');
  assert.deepEqual(app.stream.resumptions, ['child'], '切聊天由现有线程watch建立连接');
  app.openProjects();
  const stale = app.activateConversation('other', 'project');
  app.openProjects();
  await stale;
  assert.deepEqual(app.stream.resumptions, ['child'], '列表页面不接收迟到的激活');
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
  assert.equal(app.resizeComposer.mock.callCount(), 0, '委派被拒未清稿，不重复测高');
  const revised = delegationPrompt('人工调整后再提交');
  await app.delegate({ prompt: revised, mode: 'now' });
  assert.deepEqual(prompts, [prompt, revised]);
  assert.equal(app.resizeComposer.mock.callCount(), 1, '委派成功清稿后只测高一次');
  assert.equal(app.subagentInputRejected.value, false);
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.draft.value, '');
});

for (const [mode, change] of [
  ['now', '保持原面板'], ['now', '修改后还原'], ['now', '关闭后重开'],
  ['queue', '保持原面板'], ['queue', '关闭后重开'],
]) {
  const queued = mode === 'queue';
  test(`${queued ? '排队' : '即时'}委派首次核对找回回执时只关闭未改动的原面板：${change}`, async t => {
    const lookup = deferred();
    t.after(() => lookup.resolve({ operations: [], results: [] }));
    const app = fixture(t, () => { throw new Error('委派回执丢失'); }, undefined, () => lookup.promise);
    app.capabilities.value.delegation = true;
    app.openDelegation();
    const pending = app.delegate({ prompt: delegationPrompt('检查页面'), mode });
    await settled();
    const { calls } = app.submissions;
    const id = calls[0].body.requestId;
    assert.ok(id);
    assert.equal(calls[0].body.mode, mode);
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/child/messages'], ['GET', '/api/operations?ids=' + id],
    ]);
    assert.equal(app.sending.value, false);
    assert.match(app.delegationUnavailable.value, /待确认/);
    if (change === '修改后还原') {
      app.markDelegationEdited();
      app.markDelegationEdited();
    } else if (change === '关闭后重开') {
      app.closeDelegation();
      app.draft.value = '新草稿';
      app.openDelegation();
    }
    const receipt = queued ? { status: 'queued' } : undefined;
    lookup.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'accepted', receipt }] });
    await pending;
    assert.deepEqual(app.submissions.messageReceipts.get('child'), { requestId: id, queued, visible: !queued });
    assert.equal(app.currentMessageReceipt.value?.requestId, queued ? undefined : id);
    assert.equal(app.delegationUnavailable.value, '');
    assert.equal(app.delegationOpen.value, change !== '保持原面板');
    assert.equal(app.notice.value, '', '委派成功不额外插入状态行');
    assert.equal(app.draft.value, change === '关闭后重开' ? '新草稿' : change === '修改后还原' ? '未发送的草稿' : '');
    assert.equal(calls.length, 2);
  });
}

for (const [change, mode, message] of [
  ['保持原面板', 'now', directRejection],
  ['编辑原面板', 'now', directRejection],
  ['关闭后重开', 'queue', '旧请求失败'],
]) {
  test(`委派首次核对期间${change}，迟到的未投递提示只属于未改动的原面板`, async t => {
    const lookup = deferred();
    t.after(() => lookup.resolve({ operations: [], results: [] }));
    const app = fixture(t, () => Response.json({ message }, { status: 503 }), undefined, () => lookup.promise);
    app.capabilities.value.delegation = true;
    app.openDelegation();
    const pending = app.delegate({ prompt: delegationPrompt('旧任务'), mode });
    await settled();
    const { calls } = app.submissions;
    const id = calls[0].body.requestId;
    assert.ok(id);
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/child/messages'], ['GET', '/api/operations?ids=' + id],
    ]);
    assert.equal(app.sending.value, false);
    assert.match(app.delegationUnavailable.value, /待确认/);
    assert.equal(app.subagentInputRejected.value, false);
    assert.equal(app.delegationError.value, '');
    if (change === '关闭后重开') {
      app.closeDelegation();
      app.openDelegation();
    } else if (change === '编辑原面板') {
      app.markDelegationEdited();
    }
    if (change !== '保持原面板') {
      app.delegationError.value = '当前面板错误';
      app.error.value = '主输入区新错误';
    }
    lookup.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'not-dispatched' }] });
    await pending;
    assert.equal(app.submissions.notDispatched.has('child'), true);
    assert.equal(app.delegationUnavailable.value, '');
    if (change === '保持原面板') {
      assert.match(app.delegationError.value, /复制任务内容/);
      assert.equal(app.subagentInputRejected.value, true);
    } else {
      assert.equal(app.delegationError.value, '当前面板错误');
      assert.equal(app.error.value, '主输入区新错误');
      assert.equal(app.subagentInputRejected.value, false);
    }
    assert.equal(app.delegationOpen.value, true);
    assert.equal(app.draft.value, '未发送的草稿');
    assert.equal(app.notice.value, '');
    assert.equal(calls.length, 2);
  });
}

for (const phase of ['accepted', 'not-dispatched']) {
  test(`切换聊天后旧委派核对为 ${phase}，不影响新聊天正在提交的同文委派`, async t => {
    const lookup = deferred();
    const currentPost = deferred();
    t.after(() => {
      lookup.resolve({ operations: [], results: [] });
      currentPost.resolve({ queued: false });
    });
    const app = fixture(t, url => {
      if (url === '/api/threads/child/messages') return Response.json({ message: directRejection }, { status: 503 });
      return currentPost.promise;
    }, undefined, () => lookup.promise);
    app.capabilities.value.delegation = true;
    const task = { prompt: delegationPrompt('核对当前页面'), mode: 'now' };
    app.openDelegation();
    const previous = app.delegate(task);
    await settled();
    const { calls } = app.submissions;
    const id = calls[0].body.requestId;
    assert.equal(calls[1].url, '/api/operations?ids=' + id);
    assert.equal(app.sending.value, false);
    assert.match(app.delegationUnavailable.value, /待确认/);
    app.closeDelegation();
    await app.activateConversation('other', 'project');
    app.draft.value = '新聊天草稿';
    app.openDelegation();
    assert.equal(app.delegationUnavailable.value, '');
    const current = app.delegate(task);
    await settled();
    const currentId = calls[2].body.requestId;
    assert.ok(id && currentId && id !== currentId);

    lookup.resolve({ operations: [], results: [{ id, kind: 'message', target: 'child', phase }] });
    await previous;
    assert.equal(app.drafts.child, phase === 'accepted' ? '' : '未发送的草稿');
    assert.equal(app.submissions.notDispatched.has('child'), phase === 'not-dispatched');
    assert.equal(app.currentMessageReceipt.value, undefined);
    assert.deepEqual(app.pendingMessages.value.map(row => [row.threadId, row.requestId]), [['other', currentId]]);
    assert.equal(app.sending.value, true);
    assert.equal(app.delegationOpen.value, true);
    assert.equal(app.delegationError.value, '');
    assert.equal(app.error.value, '');
    assert.equal(app.notice.value, '');
    assert.equal(app.draft.value, '新聊天草稿');

    currentPost.resolve({ queued: false });
    await current;
    assert.equal(app.sending.value, false);
    assert.equal(app.delegationOpen.value, false);
    assert.equal(app.draft.value, '');
    assert.equal(app.notice.value, '');
    assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.url), [
      '/api/threads/child/messages', '/api/threads/other/messages',
    ]);
  });
}

test('A 委派待核对期间只编辑 B 的任务，A 的成功回执仍只清理 A 主稿', async t => {
  const lookup = deferred();
  t.after(() => lookup.resolve({ operations: [], results: [] }));
  const app = fixture(t, () => Response.json({ message: '回执待确认' }, { status: 503 }), undefined, () => lookup.promise);
  app.capabilities.value.delegation = true;
  app.openDelegation();
  const previous = app.delegate({ prompt: delegationPrompt('A 任务'), mode: 'now' });
  await settled();
  const id = app.submissions.calls[0].body.requestId;
  app.closeDelegation();
  await app.activateConversation('other', 'project');
  app.draft.value = 'B 主稿';
  app.openDelegation();
  app.markDelegationEdited();

  lookup.resolve({ operations: [], results: [{ id, kind: 'message', target: 'child', phase: 'accepted' }] });
  await previous;
  assert.equal(app.drafts.child, '');
  assert.equal(app.drafts.other, 'B 主稿');
  assert.equal(app.delegationOpen.value, true);
});

test('委派明确未投递后原样手动重试，旧核对返回不关闭面板或解除新请求的忙碌状态', async t => {
  const oldLookup = deferred();
  const retryPost = deferred();
  t.after(() => {
    oldLookup.resolve({ operations: [], results: [] });
    retryPost.resolve({ queued: false });
  });
  const replies = [
    Response.json({ message: '首次未送达', outcome: 'not-dispatched' }, { status: 409 }),
    retryPost.promise,
  ];
  const app = fixture(t, () => replies.shift(), undefined, () => oldLookup.promise);
  app.capabilities.value.delegation = true;
  app.openDelegation();
  const task = { prompt: delegationPrompt('重试同一项任务'), mode: 'now' };
  const first = app.delegate(task);
  await settled();
  const { calls } = app.submissions;
  assert.deepEqual(calls.map(call => call.method), ['POST', 'GET']);
  assert.equal(calls[1].url, '/api/operations');
  assert.equal(app.submissions.notDispatched.has('child'), true);
  assert.equal(app.sending.value, false);
  assert.equal(app.delegationUnavailable.value, '');

  // 两次提交使用同一面板和相同文字，只有请求编号能区分归属。
  const retry = app.delegate(task);
  await settled();
  const retryId = calls[2].body.requestId;
  assert.ok(retryId && calls[0].body.requestId);
  assert.notEqual(retryId, calls[0].body.requestId);
  assert.equal(calls[2].url, calls[0].url);
  assert.deepEqual(calls[2].body, { ...calls[0].body, requestId: retryId });
  oldLookup.resolve({ operations: [], results: [] });
  await first;
  assert.equal(app.sending.value, true);
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.delegationError.value, '');
  assert.equal(app.draft.value, '未发送的草稿');
  assert.deepEqual(app.pendingBubbles.value.map(item => item.requestId), [retryId]);

  retryPost.resolve({ queued: false });
  await retry;
  assert.equal(app.sending.value, false);
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.notice.value, '');
  assert.equal(app.draft.value, '');
  assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'POST']);
});

test('即时委派改排队后再次未送达，只显示本次错误，重开面板保留聊天的未送达状态', async t => {
  const app = fixture(t, (_url, init) => {
    const message = JSON.parse(init.body).mode === 'queue' ? '排队未投递' : '即时未投递';
    return Response.json({ message, outcome: 'not-dispatched' }, { status: 409 });
  });
  app.capabilities.value.delegation = true;
  app.openDelegation();
  const prompt = delegationPrompt('检查页面');
  await app.delegate({ prompt, mode: 'now' });
  assert.equal(app.delegationError.value, '即时未投递');

  app.markDelegationEdited();
  await app.delegate({ prompt, mode: 'queue' });
  assert.equal(app.delegationError.value, '排队未投递');
  assert.equal(app.error.value, '');
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.submissions.notDispatched.has('child'), true);

  app.closeDelegation();
  assert.equal(app.delegationOpen.value, false);
  app.draft.value = '新主草稿';
  app.openDelegation();
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.delegationParts.value.prompt, '新主草稿');
  assert.equal(app.delegationError.value, '');
  assert.equal(app.submissions.notDispatched.has('child'), true);
  const posts = app.submissions.calls.filter(call => call.method === 'POST');
  assert.deepEqual(posts.map(call => call.body.mode), ['now', 'queue']);
});

test('仅凭拒绝文本不能重发结果未知的委派，其他聊天仍可操作', async t => {
  const app = fixture(t, () => Response.json({ message: directRejection }, { status: 503 }));
  const { calls, unresolvedOperations } = app.submissions;
  const draft = app.draft.value;
  app.capabilities.value.delegation = true;
  app.openDelegation();
  const task = { prompt: delegationPrompt('原任务'), mode: 'queue' };
  await app.delegate(task);
  const requestId = calls[0].body.requestId;
  assert.equal(unresolvedOperations.value[0].phase, 'unknown');
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.subagentInputRejected.value, false);
  const reason = app.delegationUnavailable.value;
  assert.match(reason, /尚未确认/);
  await app.delegate(task);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.deepEqual(unresolvedOperations.value.map(item => [item.id, item.phase]), [[requestId, 'unknown']]);
  assert.equal(app.delegationUnavailable.value, reason);
  assert.equal(app.delegationError.value, reason);
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.delegationParts.value.prompt, draft);
  assert.equal(app.draft.value, draft);
  app.selectedId.value = 'other';
  await nextTick();
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.delegationUnavailable.value, '');
  assert.equal(app.drafts.child, draft);
});

test('连接核对时直接提交委派仍被拦截，恢复后只在手动重试时投递一次原稿和引用', async t => {
  const app = fixture(t, () => ({ queued: false }));
  const { calls } = app.submissions;
  app.capabilities.value.delegation = true;
  const text = app.draft.value;
  app.insertContext(fileMention);
  const original = fileMention + '\n\n' + text;
  app.openDelegation();
  const task = { prompt: delegationPrompt(text), mode: 'now' };

  app.streamStatus.value = 'checking';
  assert.match(app.delegationUnavailable.value, /连接恢复后可委派/);
  await app.delegate(task);
  assert.match(app.delegationError.value, /连接恢复后可发送/);
  assert.deepEqual(calls, []);
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.draft.value, original);

  app.streamStatus.value = 'connected';
  await settled();
  assert.equal(app.delegationUnavailable.value, '');
  assert.deepEqual(calls, []);
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.delegationParts.value.prompt, original);
  assert.equal(app.draft.value, original);

  await app.delegate(task);
  assert.equal(calls.length, 1);
  const [{ method, url, body }] = calls;
  assert.equal(method, 'POST');
  assert.equal(url, '/api/threads/child/messages');
  assert.equal(body.mode, task.mode);
  assert.equal(body.prompt, fileMention + '\n\n' + task.prompt);
  assert.equal(app.delegationError.value, '');
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.draft.value, '');
});

test('委派能力撤回时保留同聊面板状态，恢复后只采用当前引用且仍需手动提交', async t => {
  const app = fixture(t, () => ({ queued: false }));
  const reference = '[已移除引用](codex://threads/removed)';
  const original = reference + '\n\n原稿';
  app.capabilities.value.delegation = true;
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: true, delegation: true, queue: true }, turns: [] });
  app.draft.value = original;
  app.openDelegation();
  const task = delegationPrompt('面板保留任务');
  app.markDelegationEdited();

  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: false, delegation: true, queue: true }, turns: [] });
  assert.equal(app.delegationOpen.value, true);
  assert.match(app.delegationUnavailable.value, /不支持委派/);
  await app.delegate({ prompt: task, mode: 'queue' });
  assert.equal(app.submissions.calls.length, 0, '撤权期间不能发送');

  app.removeContext(reference);
  app.draftText.value = '撤权期间改过的主稿';
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: true, delegation: true, queue: true }, turns: [] });
  assert.equal(app.delegationOpen.value, true);
  assert.deepEqual(app.delegationParts.value.contexts, []);
  assert.equal(app.delegationParts.value.prompt, original, '清稿基线仍是打开面板时的原稿');
  assert.equal(app.submissions.calls.length, 0, '恢复能力不自动投递');

  await app.delegate({ prompt: task, mode: 'queue' });
  assert.equal(app.submissions.calls[0].body.prompt, task);
  assert.equal(app.submissions.calls[0].body.mode, 'queue');
  assert.equal(app.draft.value, '撤权期间改过的主稿');
});

test('委派能力撤回并恢复后，迟到旧回执不关闭新面板或覆盖新错误', async t => {
  const lookup = deferred();
  t.after(() => lookup.resolve({ operations: [], results: [] }));
  const app = fixture(t, () => Response.json({ message: '旧请求待确认' }, { status: 503 }), undefined, () => lookup.promise);
  app.capabilities.value.delegation = true;
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: true, delegation: true }, turns: [] });
  app.openDelegation();
  const pending = app.delegate({ prompt: delegationPrompt('旧任务'), mode: 'now' });
  await settled();
  const id = app.submissions.calls[0].body.requestId;
  assert.ok(id);

  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: false, delegation: true }, turns: [] });
  app.draft.value = '恢复后的新主稿';
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: { send: true, delegation: true }, turns: [] });
  app.delegationError.value = '恢复后的面板错误';
  lookup.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'accepted' }] });
  await pending;
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.delegationError.value, '恢复后的面板错误');
  assert.equal(app.draft.value, '恢复后的新主稿');
});

for (const timing of ['提交前', '提交后']) {
  test(`委派复用直接粘贴的 CRLF 长引用，主稿${timing}改后还原时${timing === '提交前' ? '清稿' : '保稿'}`, async t => {
    const app = fixture(t, () => ({ queued: false }));
    app.capabilities.value.delegation = true;
    const references = Array.from({ length: 64 }, (_, i) => '[讨论 ' + i + '](codex://threads/topic-' + i + ')');
    const original = [...references, '第一行', '第二行'].join('\r\n');
    app.draft.value = original;
    const { contexts } = app.draftParts.value;
    app.openDelegation();
    assert.equal(app.delegationParts.value.contexts, contexts);
    assert.equal(app.delegationParts.value.text, '第一行\r\n第二行');

    function editAndRestore() {
      app.draft.value = '临时改稿';
      app.draft.value = original;
    }
    const prompt = delegationPrompt('面板改写的任务');
    if (timing === '提交前') editAndRestore();
    const pending = app.delegate({ prompt, mode: 'now' });
    if (timing === '提交后') editAndRestore();
    await pending;

    assert.equal(app.submissions.calls[0].body.prompt, references.join('\n') + '\n\n' + prompt);
    assert.equal(app.delegationOpen.value, false);
    assert.equal(app.draft.value, timing === '提交前' ? '' : original);
  });
}

for (const change of ['改写任务', '改写后还原']) {
  test(`委派${change}后成功提交仍保留主稿正文和引用`, async t => {
    const app = fixture(t, () => ({ queued: false }));
    app.capabilities.value.delegation = true;
    const reference = '[原引用](codex://threads/discussion)';
    const original = reference + '\n\n原稿';
    app.draft.value = original;
    app.openDelegation();
    app.markDelegationEdited();
    if (change === '改写后还原') app.markDelegationEdited();
    const task = change === '改写任务' ? '只检查不修改' : '原稿';
    const request = { prompt: delegationPrompt(task), mode: 'now' };
    await app.delegate(request);
    assert.equal(app.submissions.calls[0].body.prompt, reference + '\n\n' + request.prompt);
    assert.equal(app.draft.value, original);
    assert.equal(app.delegationOpen.value, false);
  });
}

test('委派只切换执行者或处理时间时不算任务编辑，成功后沿原条件清稿', async t => {
  const app = fixture(t, () => ({ queued: false }));
  app.capabilities.value.delegation = true;
  const reference = '[原引用](codex://threads/discussion)';
  app.draft.value = reference + '\n\n原稿';
  app.openDelegation();
  app.markDelegationEdited(false);
  const request = { prompt: delegationPrompt('原稿'), mode: 'queue' };
  await app.delegate(request);
  assert.equal(app.submissions.calls[0].body.mode, 'queue');
  assert.equal(app.draft.value, '');
});

test('委派提交后任务再次编辑，迟到成功不清理主稿', async t => {
  let resolve;
  const app = fixture(t, () => new Promise(done => { resolve = done; }));
  app.capabilities.value.delegation = true;
  const original = app.draft.value;
  app.openDelegation();
  const pending = app.delegate({ prompt: delegationPrompt('原任务'), mode: 'now' });
  await settled();
  app.markDelegationEdited();
  resolve({ queued: false });
  await pending;
  assert.equal(app.draft.value, original);
  assert.equal(app.delegationOpen.value, true);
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
  const reference = '[原引用](codex://threads/discussion)';
  app.draft.value = reference + '\n\n原稿';
  app.openDelegation();
  app.draft.value = '已更新的主稿';
  const sending = app.delegate({ prompt: '检查修改', mode: 'now' });
  assert.equal(calls[0].prompt, reference + '\n\n检查修改');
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

test('回前台核对时回车和表单提交都保留草稿，恢复连接后再按回车才发送一次', async t => {
  const app = fixture(t, () => ({ queued: false }));
  const preventDefault = t.mock.fn();
  app.streamStatus.value = 'checking';
  assert.equal(app.composerAction.value.disabled, true);
  app.onKeydown({ key: 'Enter', preventDefault });
  assert.equal(preventDefault.mock.callCount(), 1);
  await app.send();
  app.streamStatus.value = 'connected';
  await settled();
  assert.deepEqual(app.submissions.calls, []);
  assert.equal(app.error.value, '');
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.composerAction.value.disabled, false);

  app.onKeydown({ key: 'Enter', preventDefault });
  await settled();
  assert.equal(preventDefault.mock.callCount(), 2);
  assert.equal(app.submissions.calls.length, 1);
  const [call] = app.submissions.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/api/threads/child/messages');
  assert.equal(call.body.prompt, '未发送的草稿');
  assert.equal(app.draft.value, '');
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
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  app.turns.value = [{ id: 'busy', status: 'inProgress', items: [] }];
  assert.equal(app.composerAction.value.label, '加入队列');
  await app.send();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /threads\/child\/messages$/);
  assert.equal(calls[0].mode, 'queue');
  assert.equal(calls[0].bridgeQueue, true);
  assert.equal(calls[0].model, 'selected-model');
  assert.equal(calls[0].thinking, 'high');
  assert.equal(app.modelDrafts.child, undefined);
  assert.equal(app.pendingMessages.value.length, 0);
});
test('电脑代排报错时主稿和委派都保留，队列恢复后仍需手动提交', async t => {
  const app = fixture(t, async () => ({ queued: true }));
  Object.assign(app.capabilities.value, { native: true, bridgeQueue: true, delegation: true });
  const messages = [{ id: 'original', prompt: '已排队' }];
  app.queueState.value = { revision: 'failed', bridgeQueue: true, messages, error: '投递失败' };
  const { calls } = app.submissions;
  await app.send();
  assert.equal(app.error.value, '请先核对原电脑队列中的消息。');
  app.openDelegation();
  const task = { mode: 'queue', prompt: delegationPrompt('检查修改') };
  await app.delegate(task);
  assert.equal(app.delegationError.value, '请先核对原电脑队列中的消息。');
  assert.equal(app.delegationOpen.value, true);
  assert.equal(app.draft.value, '未发送的草稿');
  assert.equal(app.sending.value, false);
  assert.deepEqual(calls, []);

  app.queueState.value = { revision: 'cleared', bridgeQueue: true, messages: [], error: null };
  app.queueError.value = '读取队列超时，请刷新重试。';
  await nextTick();
  assert.deepEqual(calls, []);
  await app.delegate(task);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.mode, 'queue');
  assert.equal(calls[0].body.bridgeQueue, true);
  assert.equal(calls[0].body.prompt, task.prompt);
  assert.equal(app.delegationOpen.value, false);
  assert.equal(app.delegationError.value, '');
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
    app.queueState.value = { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }],
      bridgeQueue, error: bridgeQueue ? '投递失败' : null };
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
    assert.equal(app.resizeComposer.mock.callCount(), 1, '立即发送清稿后只测高一次');
  });
}
test('只发图片或投递途中另起新稿，回执后仍测量当前输入框一次', async t => {
  for (const nextDraft of ['', '新的长稿\n'.repeat(200)]) {
    const reply = deferred();
    const app = fixture(t, () => reply.promise);
    app.draft.value = nextDraft ? '原消息' : '';
    app.draftImages.value = [{ id: 'photo', name: '图片', url: '/api/images/photo' }];
    const pending = app.send();
    if (nextDraft) app.draft.value = nextDraft;
    await settled();
    app.resizeComposer.mock.resetCalls();
    reply.resolve({ accepted: true });
    await pending;
    assert.equal(app.draft.value, nextDraft);
    assert.equal(app.draftImages.value.length, 0);
    assert.equal(app.resizeComposer.mock.callCount(), 1);
  }
});
test('同实例原生消息通道接入控制后，忙时提交官方队列', async t => {
  const calls = [];
  const app = fixture(t, async (url, options) => { calls.push(JSON.parse(options.body)); return { queued: true }; });
  app.capabilities.value = { send: true, native: true, queue: true, interrupt: true };
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  app.turns.value = [{ id: 'busy', status: 'inProgress', items: [] }];
  assert.equal(app.composerAction.value.label, '加入队列');
  await app.send();
  assert.equal(calls[0].mode, 'queue');
  assert.equal(calls[0].model, undefined);
  assert.equal(calls[0].thinking, undefined);
  assert.deepEqual(app.modelDrafts.child, { model: 'selected-model', thinking: 'high' });
  assert.equal(app.notice.value, '');
});
test('普通发送转入官方队列时说明模型沿用规则，下次直接发送使用原选择', async t => {
  const app = fixture(t, () => ({ queued: app.submissions.calls.length === 1 }));
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  await app.send();
  assert.equal(app.submissions.calls[0].body.mode, 'now');
  assert.match(app.notice.value, /已按对话模型排队/);
  assert.deepEqual(app.modelDrafts.child, { model: 'selected-model', thinking: 'high' });
  assert.equal(app.draft.value, '');

  app.draft.value = '下次直接发送';
  await app.send();
  const sent = app.submissions.calls[1].body;
  assert.equal(sent.mode, 'now');
  assert.equal(sent.model, 'selected-model');
  assert.equal(sent.thinking, 'high');
  assert.equal(app.modelDrafts.child, undefined);
  assert.equal(app.notice.value, '');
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

function conversationStreamFixture(t, historyPage) {
  const request = t.mock.fn(() => historyPage?.response);
  const app = fixture(t, request);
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
    assert.deepEqual(request.mock.calls.map(call => call.arguments[0]), historyPage ? [historyPage.url] : [],
      '事件流用例不应额外请求历史或提交消息');
  });
  scope.run(() => {
    const stream = useThreadStream({
      threadId: () => app.selectedId.value, authenticated: () => app.authenticated.value,
      active: () => app.view.value === 'chat' && !app.usagePresented.value,
      snapshot: app.applySnapshot, update: app.applyUpdate, expired: assert.fail,
    });
    app.stream.resume = stream.resume;
    watch(stream.status, status => { app.streamStatus.value = status; }, { immediate: true, flush: 'sync' });
  });
  const live = (id, text) => ({
    thread: { id, title: text }, connection: 'live', checkpoint: text, capabilities: { send: true },
    turns: [{ id: 'turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text }] }],
  });
  return { app, sources, live, scope };
}

test('首份快照前从列表项和通知重复打开同一聊天，恢复检查复用在途订阅', async t => {
  const { app, sources, live } = conversationStreamFixture(t);
  app.openThread({ id: 'parent', title: '父对话' });
  app.openNotifiedThread('parent');
  await nextTick();
  app.openNotifiedThread('parent');
  await nextTick();
  assert.deepEqual(app.stream.resumptions, ['parent', 'parent']);
  assert.deepEqual(sources.map(source => source.url.split('?')[0]), ['/api/threads/child/events', '/api/threads/parent/events']);
  assert.ok(sources[0].closed && !sources[1].closed);
  sources[0].emit('snapshot', live('child', '迟到的旧正文'));
  assert.equal(app.turns.value.length, 0);
  sources[1].emit('snapshot', live('parent', '第一段'));
  assert.equal(app.turns.value[0].items[0].text, '第一段');
  assert.equal(app.arrivingTurns.size, 0);
});

for (const followLatest of [true, false]) {
  test(`首份快照只有隐藏项和空白回复，同轮增量显示首段时${followLatest ? '跟到正文底部' : '保留恢复的原行'}且不重订阅或补页`, async t => {
    const { app, sources } = conversationStreamFixture(t);
    const list = app.scroller.value;
    const history = turns(3, 19).map(turn => ({
      ...turn, items: [{ id: turn.id + '-row', type: 'agentMessage', text: turn.id }],
    }));
    const current = { id: 'turn-20', status: 'inProgress', items: [] };
    const frame = { ...saved(), turns: [...history, current],
      readingPlace: { turnId: 'turn-5', rowId: 'turn-5-row', turnOffset: -20, rowOffset: -20, width: 390 } };
    await app.activateConversation('parent', 'project', followLatest ? undefined : frame);
    const source = sources[1];
    source.emit('snapshot', {
      thread: frame.thread, connection: 'live', checkpoint: 'waiting', nextCursor: 'before-20',
      turns: [{ ...current, items: [{ id: 'internal', type: 'reasoning' }, { id: 'answer', type: 'agentMessage', text: ' ' }] }],
    });
    await nextTick();
    const tail = app.turns.value.at(-1);
    assert.equal(tail.items.some(isVisibleConversationItem), false);
    assert.equal(app.historyCursor.value, followLatest ? 'before-20' : 'before-3');
    const height = list.scrollHeight;
    // 默认夹具按轮数计算高度，同轮从工作提示变为长正文时只增加内容高度。
    Object.defineProperty(list, 'scrollHeight', { get: () => height + 900 });
    source.emit('update', { connection: 'live', textAppends: [{ turnId: tail.id, itemId: 'answer', offset: 1, text: '首段正文' }] });
    await settled();
    assert.deepEqual(app.turns.value.at(-1).items.filter(isVisibleConversationItem).map(item => item.text), [' 首段正文']);
    assert.equal(app.arrivingTurns.size, 0);
    assert.equal(app.stickToBottom.value, followLatest);
    assert.equal(app.newOutput.value, !followLatest);
    assert.equal(list.scrollTop, followLatest ? list.scrollHeight : 500);
    if (!followLatest) {
      assert.equal(app.readingTurn.value, 'turn-5');
      assert.equal(captureReadingPlace(list).rowId, 'turn-5-row');
    }
    assert.equal(sources.length, 2);
    assert.ok(sources[0].closed && !source.closed);
  });
}

for (const activelyReading of [false, true]) {
  test(`首份隐藏快照与首段增量同帧到达时${activelyReading ? '主动上翻优先于跟随帧' : '仍跟随到正文底部'}`, async t => {
    const { app, sources } = conversationStreamFixture(t);
    const list = app.scroller.value;
    const history = turns(3, 19).map(turn => ({
      ...turn, items: [{ id: turn.id + '-row', type: 'agentMessage', text: turn.id }],
    }));
    const current = { id: 'turn-20', status: 'inProgress', items: [] };
    await app.activateConversation('parent', 'project');
    const source = sources[1];
    source.emit('snapshot', {
      thread: { id: 'parent', title: '父对话' }, connection: 'live', checkpoint: 'same-frame', nextCursor: 'before-20',
      turns: [...history, { ...current, items: [{ id: 'internal', type: 'reasoning' }, { id: 'answer', type: 'agentMessage', text: ' ' }] }],
    });
    const initialHeight = list.scrollHeight;
    let readingTop = 0;
    if (activelyReading) {
      list.scrollTop = initialHeight - list.clientHeight;
      app.onScroll();
      app.beginReadingScroll({ deltaY: -120 });
      list.scrollTop -= 120;
      app.onScroll();
      readingTop = list.scrollTop;
    }
    Object.defineProperty(list, 'scrollHeight', { get: () => initialHeight + 900 });
    const tail = app.turns.value.at(-1);
    source.emit('update', { connection: 'live', textAppends: [{ turnId: tail.id, itemId: 'answer', offset: 1, text: '首段正文' }] });
    await settled();
    assert.equal(app.turns.value.at(-1).items.filter(isVisibleConversationItem)[0]?.text, ' 首段正文');
    assert.equal(app.stickToBottom.value, !activelyReading);
    assert.equal(app.newOutput.value, activelyReading);
    assert.equal(list.scrollTop, activelyReading ? readingTop : list.scrollHeight);
    assert.equal(sources.length, 2);
    assert.ok(sources[0].closed && !source.closed);
  });
}

test('首份快照前同一轮更新内从 A 切到 B 又返回，沿用仍在等待的 A 订阅', async t => {
  const { app, sources, live } = conversationStreamFixture(t);
  app.openThread({ id: 'parent', title: '父对话' });
  app.openNotifiedThread('child');
  await nextTick();
  assert.equal(sources.length, 1);
  assert.ok(!sources[0].closed);
  sources[0].emit('snapshot', live('child', '原订阅首段'));
  assert.equal(app.selectedThread.value.id, 'child');
  assert.equal(app.turns.value[0].items[0].text, '原订阅首段');
});

test('首份快照前 A→B→A 已分别订阅，迟到的旧流不能抢占首段或恢复旧阅读行', async t => {
  const { app, sources, live } = conversationStreamFixture(t);
  app.turns.value = turns(1, 8);
  app.locateMessage('turn-3', 'turn-3-row');
  const frame = app.capture();
  app.openNotifiedThread('parent');
  sources[0].emit('snapshot', live('child', '切换中到达'));
  assert.equal(app.turns.value.length, 0);
  await nextTick();
  await app.activateConversation('child', 'project', frame);
  assert.deepEqual(sources.map(source => source.url.split('?')[0]),
    ['/api/threads/child/events', '/api/threads/parent/events', '/api/threads/child/events']);
  assert.ok(sources[0].closed && sources[1].closed && !sources[2].closed);
  assert.equal(app.readingTurn.value, 'turn-3');
  app.locateMessage('turn-5', 'turn-5-row');
  const top = app.scroller.value.scrollTop;
  sources[0].emit('snapshot', live('child', '先前的 A'));
  sources[1].emit('snapshot', live('parent', '先前的 B'));
  assert.equal(app.streamStatus.value, 'connecting');
  assert.equal(app.turns.value, frame.turns);
  sources[2].emit('snapshot', live('child', '返回后的首段'));
  await nextTick();
  assert.equal(app.turns.value.at(-1).items[0].text, '返回后的首段');
  assert.equal(app.scroller.value.scrollTop, top);
  assert.equal(app.readingTurn.value, 'turn-5');
  assert.equal(app.stickToBottom.value, false);
});

test('长任务上翻后从列表重进 A 续写，切到 B 再回 A 的新快照和增量保留最后读到的行', async t => {
  const { app, sources, live, scope } = conversationStreamFixture(t);
  // 让 openThread 通过真实的 reset 保存和取回阅读帧，仅隔离地址写入。
  window.location = new URL('https://example.test/');
  window.history = { pushState(state) { this.state = state; } };
  app.conversationHistory.reset = scope.run(() => useConversationHistory(app.conversationHistory)).reset;

  const initial = live('child', '开始');
  initial.turns[0].status = 'inProgress';
  initial.turns.unshift(...turns(1, 19).map(turn => ({
    ...turn, items: [{ id: 'row-' + turn.id, type: 'agentMessage', text: turn.id }],
  })));
  sources[0].emit('snapshot', initial);
  await nextTick();
  const list = app.scroller.value;
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  function scrollUp(top) {
    app.beginReadingScroll({ deltaY: top - list.scrollTop });
    list.scrollTop = top;
    app.onScroll();
    return captureReadingPlace(list);
  }
  function checkReading(place, text) {
    assert.equal(app.turns.value.at(-1).items[0].text, text);
    assert.deepEqual(captureReadingPlace(list), place);
    assert.equal(app.readingTurn.value, place.turnId);
    assert.equal(app.stickToBottom.value, false);
    assert.equal(app.newOutput.value, true);
  }

  const first = scrollUp(10 * 240 + 50);
  app.openProjects();
  await nextTick();
  app.openThread(initial.thread);
  await settled();
  sources[1].emit('ready', { connection: 'live', checkpoint: initial.checkpoint });
  sources[1].emit('update', { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 2, text: '续写' }] });
  await nextTick();
  checkReading(first, '开始续写');

  const last = scrollUp(4 * 240 + 25);
  app.openProjects();
  await nextTick();
  app.openThread({ id: 'parent', title: '另一聊天' });
  await nextTick();
  sources[2].emit('snapshot', live('parent', '另一份正文'));
  await nextTick();
  assert.equal(app.stickToBottom.value, true);
  assert.equal(app.newOutput.value, false);
  app.openProjects();
  await nextTick();
  app.openThread(initial.thread);
  await settled();
  checkReading(last, '开始续写');

  const fresh = live('child', '开始续写完毕');
  fresh.nextCursor = 'before-turn';
  fresh.thread.isUnread = true;
  fresh.capabilities.threadReadState = true;
  fresh.turns.push({ id: 'next', status: 'inProgress', items: [{ id: 'reply', type: 'agentMessage', text: '新' }] });
  sources[3].emit('snapshot', fresh);
  await settled();
  assert.equal(app.turns.value.at(-2).items[0].text, '开始续写完毕');
  checkReading(last, '新');
  sources[3].emit('update', { connection: 'live', textAppends: [{ turnId: 'next', itemId: 'reply', offset: 1, text: '输出' }] });
  await nextTick();
  checkReading(last, '新输出');
  assert.deepEqual(app.markThreadRead.mock.calls.map(call => call.arguments[0].id), ['child']);
  app.jumpToLatest({ type: 'click' });
  await nextTick();
  assert.equal(app.stickToBottom.value, true);
  assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(app.newOutput.value, false);
});

test('A→B→A 后旧流晚到不改写正文，回前台只按当前检查点续接一次', async t => {
  const { app, sources, live } = conversationStreamFixture(t);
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
      const request = t.mock.fn();
      app = fixture(t, request, voice);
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
      assert.equal(request.mock.callCount(), 0, '恢复输入不应发出请求');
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
  const request = t.mock.fn();
  const app = fixture(t, request);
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
  assert.equal(request.mock.callCount(), 0);
});

test('已有待发消息时不显示继续任务，也不能手动重发上一轮', async t => {
  const request = t.mock.fn();
  const app = fixture(t, request);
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
  assert.equal(request.mock.callCount(), 0);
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
  const request = t.mock.fn();
  const app = fixture(t, request);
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
  assert.equal(request.mock.callCount(), 0);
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
    updates: [],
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

test('仅上翻进入顶端一屏时预读，流式更新和重复滚动共用一页并保留最后读处', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred();
  const request = t.mock.fn(() => first.promise);
  const app = fixture(t, request);
  const list = app.scroller.value;
  const scroll = top => { list.scrollTop = top; app.onScroll(); };
  app.turns.value = turns(8, 19);
  app.historyCursor.value = 'before-8';
  scroll(list.scrollHeight - list.clientHeight);
  scroll(list.clientHeight + 1);
  assert.equal(request.mock.callCount(), 0);
  scroll(list.clientHeight);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.historyButton.value, '');
  assert.match(request.mock.calls[0].arguments[0], /cursor=before-8$/);
  app.applyUpdate({ connection: 'live', thread: { id: 'child' }, turns: [{ id: 'turn-20', status: 'inProgress', itemOrder: [] }], updates: [] });
  scroll(480);
  scroll(371);
  t.mock.timers.tick(199);
  assert.equal(app.showHistorySpinner.value, false);
  t.mock.timers.tick(1);
  assert.equal(app.showHistorySpinner.value, true);
  first.resolve(page(5, 7, 'before-5'));
  await settled();
  assert.equal(app.showHistorySpinner.value, false);
  assert.equal(list.scrollTop, 371 + 3 * 240);
  assert.deepEqual(ids(app.turns.value), ids(turns(5, 20)));
  app.onScroll();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(app.historyButton.value, '');
});

test('定位、隐藏时上翻和向下滚动不请求历史，失败停止自动读取，手动重试沿用原游标', async t => {
  const retry = deferred();
  const requests = [];
  const app = fixture(t, async url => {
    requests.push(url);
    if (requests.length === 1) throw new Error('历史暂不可用');
    return retry.promise;
  });
  app.turns.value = turns(5, 14);
  app.historyCursor.value = 'before-5';
  const list = app.scroller.value;
  const scroll = top => { list.scrollTop = top; app.onScroll(); };
  scroll(list.scrollHeight - list.clientHeight);
  app.locateMessage('turn-7', 'turn-7-row');
  app.onScroll();
  app.beginReadingScroll({ key: 'PageUp' });
  app.document.hidden = true;
  scroll(220);
  app.document.hidden = false;
  scroll(300);
  assert.equal(requests.length, 0);
  scroll(200);
  await settled();
  assert.equal(app.historyError.value, '历史暂不可用');
  assert.equal(app.historyButton.value, '重试加载');
  scroll(80);
  scroll(0);
  app.scrollBottom();
  await settled();
  assert.equal(requests.length, 1);
  const loading = app.loadOlder();
  assert.equal(app.historyError.value, '');
  assert.equal(app.historyButton.value, '重试加载');
  assert.deepEqual(requests, [requests[0], requests[0]]);
  retry.resolve(page(1, 4, null));
  await loading;
  assert.equal(app.historyButton.value, '');
  assert.equal(app.historyCursor.value, null);
});

test('等待正文挂载后首屏不能上翻时仅补一页，仍未撑满才手动加载，恢复滚动后收起入口', async t => {
  const requests = [];
  const app = fixture(t, async url => {
    requests.push(url);
    return requests.length === 1 ? page(5, 5, 'before-5') : page(3, 4, 'before-3');
  });
  const list = app.scroller.value;
  let top = 0;
  Object.defineProperty(list, 'scrollTop', {
    get: () => top, set: value => { top = Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight)); },
  });
  app.stickToBottom.value = true;
  const initial = snapshot(6, 6, 'before-6');
  initial.turns[0].items = [{ id: 'first', type: 'agentMessage', text: '首屏正文' }];
  const pendingLayout = t.mock.method(list, 'querySelector', () => null);
  app.applySnapshot(initial, true);
  await settled();
  assert.equal(requests.length, 0, '首帧还没挂载正文时不误读历史');
  pendingLayout.mock.restore();
  app.scrollBottom();
  await settled();
  app.scrollBottom();
  await settled();
  assert.equal(requests.length, 1);
  assert.equal(app.historyButton.value, '加载更早的消息');
  await app.loadOlder();
  await settled();
  assert.equal(app.historyButton.value, '');
  assert.equal(list.scrollTop, list.scrollHeight - list.clientHeight);
  assert.deepEqual(requests.map(url => url.split('cursor=')[1]), ['before-6', 'before-5']);
});

test('自动补页时切换聊天，取消请求和延迟提示，旧回复不写入下一聊天', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred();
  const request = t.mock.fn(() => pending.promise);
  const app = fixture(t, request);
  const list = app.scroller.value;
  app.turns.value = turns(5, 15);
  app.historyCursor.value = 'before-5';
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  list.scrollTop = 10;
  app.onScroll();
  app.selectedId.value = 'other';
  assert.equal(request.mock.calls[0].arguments[1].signal.aborted, true);
  t.mock.timers.tick(300);
  assert.equal(app.showHistorySpinner.value, false);
  pending.resolve(page(1, 4, null));
  await settled();
  assert.deepEqual(app.turns.value, []);
  assert.equal(app.historyButton.value, '');
});

test('补页只用合并后保留的消息核对回执，不扫描无关历史或采纳已被替换的旧条目', async t => {
  const confirmed = { id: 'official', type: 'userMessage', clientId: 'pending' };
  const overlap = page(4, 5, 'before-4');
  overlap.turns[0].items = [{ ...confirmed, contentSource: 'desktop-summary' }];
  overlap.turns.at(-1).items = [confirmed];
  const previous = page(1, 3, null);
  previous.turns[0].items = [confirmed, {
    id: 'forwarded', type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
    output: '<codex_delegation><source_thread_id>child</source_thread_id><input>继续</input></codex_delegation>',
  }];
  const app = fixture(t, url => url.endsWith('before-5') ? overlap : previous);
  app.selectedId.value = 'parent';
  app.historyCursor.value = 'before-5';
  let reads = 0;
  app.turns.value = [turns(5, 5)[0], ...turns(6, 1005).map(turn => ({
    ...turn, get items() { reads++; return []; },
  }))];
  app.pendingMessages.value = [
    { threadId: 'parent', requestId: 'pending', accepted: true },
    { threadId: 'parent', requestId: 'forwarded', accepted: true },
    { threadId: 'parent', requestId: 'still-waiting', accepted: true },
    { threadId: 'other', requestId: 'pending', accepted: true },
  ];
  await app.loadOlder();
  assert.equal(app.pendingBubbles.value.length, 3, '桌面摘要和被替换的旧条目都不能确认投递');
  assert.deepEqual(app.turns.value[1].items, []);
  await app.loadOlder();
  assert.deepEqual(app.pendingBubbles.value.map(message => message.requestId), ['still-waiting']);
  assert.deepEqual(app.pendingMessages.value.map(message => message.threadId), ['parent', 'other']);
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

for (const [fileCount, resize] of [[0, false], [3, true]]) {
  test(`历史快照首次补入文件数 ${fileCount}${resize ? ' 并同帧排版' : ''}，保留上翻原行，正文更正及新增轮次仍生效`, async t => {
    const { app, sources: [source] } = conversationStreamFixture(t);
    const rows = turns(1, 10).map(turn => ({
      ...turn, items: [{ id: 'row-' + turn.id, type: 'agentMessage', text: '原文' }],
    }));
    // 保持未读和标记能力，区分历史与实时快照。每次 emit 都经过 JSON 往返。
    const history = { connection: 'history', thread: { id: 'child', isUnread: true },
      capabilities: { threadReadState: true }, turns: rows.slice(0, 8) };
    source.emit('snapshot', history);
    await nextTick();
    assert.equal(app.changedFileCount.value, undefined);
    const list = app.scroller.value;
    list.scrollTop = list.scrollHeight - list.clientHeight;
    app.onScroll();
    app.beginReadingScroll({ deltaY: -800 });
    list.scrollTop -= 800;
    app.onScroll();
    app.captureHistoryAnchor();
    app.restoreHistoryAnchor();
    const place = captureReadingPlace(list);
    assert.equal(place.turnId, 'turn-3');
    assert.equal(app.restoreCalls.length, 1);

    const queryTurn = t.mock.method(list, 'querySelector');
    history.changedFileCount = fileCount;
    source.emit('snapshot', history);
    if (resize) app.onViewportResize(false);
    await settled();
    assert.equal(app.changedFileCount.value, fileCount);
    assert.equal(queryTurn.mock.callCount(), 1, '快照单独到达或与同帧排版合并都只核对一次轮次节点');
    assert.equal(app.restoreCalls.length, 1);
    assert.deepEqual(captureReadingPlace(list), place);
    assert.equal(app.stickToBottom.value, false);
    assert.equal(app.newOutput.value, true);
    assert.equal(app.markThreadRead.mock.callCount(), 0);
    assert.equal(app.arrivingTurns.size, 0);

    history.turns[2].items[0].text = '更正';
    source.emit('snapshot', history);
    await nextTick();
    assert.equal(app.turns.value[2].items[0].text, '更正', 'ID、字数和文件数不变也要更新正文');
    assert.equal(app.restoreCalls.length, 1, '同尺寸更正保留已恢复的原行');
    history.turns.push(rows[8]);
    source.emit('snapshot', history);
    await settled();
    assert.equal(app.restoreCalls.length, 2, '正文高度改变后重新定位');
    assert.deepEqual(captureReadingPlace(list), place);
    assert.equal(app.markThreadRead.mock.callCount(), 0);
    assert.equal(app.arrivingTurns.size, 0);

    source.emit('snapshot', { ...history, connection: 'live', turns: rows });
    await settled();
    assert.equal(app.markThreadRead.mock.callCount(), 1);
    assert.deepEqual([...app.arrivingTurns], ['turn-10']);
    assert.deepEqual(captureReadingPlace(list), place);
  });
}

test('跨聊天优先恢复条目，失去条目回到同轮，失去轮次使用原滚动位置', async t => {
  const app = fixture(t, () => assert.fail('恢复现有阅读内容无需读取历史'));
  const initial = { ...saved(), turns: turns(1, 9), scrollTop: 562 };
  await app.activateConversation('parent', 'project', initial);
  const frame = app.capture();
  assert.equal(frame.readingPlace.turnId, 'turn-3');
  assert.equal(frame.readingPlace.rowId, 'turn-3-row');
  for (const [place, expected, readingTurn] of [
    [frame.readingPlace, 802, 'turn-3'],
    [{ ...frame.readingPlace, rowId: 'gone', rowOffset: -15 }, 802, 'turn-3'],
    [{ ...frame.readingPlace, turnId: 'gone' }, 562, ''],
  ]) {
    await app.activateConversation('other', 'project');
    await app.activateConversation('parent', 'project', { ...frame, turns: turns(0, 9), readingPlace: place });
    assert.equal(app.scroller.value.scrollTop, expected);
    assert.equal(app.readingTurn.value, readingTurn);
  }
});

for (const scroll of [false, true]) {
  test(`切回聊天等待正文时，${scroll ? '主动上翻后不恢复旧位置和刻度' : '详情就绪才恢复正文和刻度一次'}`, async t => {
    const app = fixture(t, assert.fail);
    app.props.desktopWorkspace = true;
    const list = app.scroller.value;
    const history = turns(1, 10);
    const item = { id: 'body', type: 'userMessage', detailsAvailable: true, detailVersion: 'v1',
      deferredBody: true, content: [{ type: 'text', text: '提问预览' }] };
    history[3].items = [item];
    const readingPlace = { turnId: 'turn-4', rowId: item.id, turnOffset: -20, rowOffset: -20, width: 390 };
    app.detailReady.add(JSON.stringify(['child', item.id]));
    await app.activateConversation('parent', 'project', { ...saved(), turns: history, readingPlace });
    assert.equal(app.restoreCalls.length, 0);
    assert.equal(app.readingTurn.value, '');
    assert.equal(list.scrollTop, 582);
    if (scroll) {
      app.beginReadingScroll({ deltaY: -90 });
      list.scrollTop -= 90;
      app.onScroll();
    }
    app.detailReady.add(JSON.stringify(['parent', item.id]));
    app.scrollBottom();
    await nextTick();
    app.scrollBottom();
    await nextTick();
    assert.equal(list.scrollTop, scroll ? 492 : 740);
    assert.equal(app.readingTurn.value, scroll ? '' : 'turn-4');
    assert.equal(app.restoreCalls.length, scroll ? 0 : 1);
  });
}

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

for (const checkpoint of ['reading', undefined]) {
  test(`上翻后普通补页在后台完成，回前台${checkpoint ? '只收到 ready' : '沿用原流'}时保留最后读到的行`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const older = deferred();
    const { app, sources } = conversationStreamFixture(t, {
      url: '/api/threads/child/history?items=1&parts=1&cursor=before-5', response: older.promise,
    });
    app.document.addEventListener('visibilitychange', app.onPageVisibility);
    const thread = { id: 'child' };
    const history = turns(1, 104).map(turn => ({
      ...turn, items: [{ id: 'row-' + turn.id, type: 'agentMessage', text: turn.id }],
    }));
    sources[0].emit('snapshot', { connection: 'live', thread, checkpoint, turns: history.slice(4), nextCursor: 'before-5' });
    await nextTick();
    const list = app.scroller.value;
    list.scrollTop = 821;
    app.onScroll();
    t.mock.timers.tick(80);
    assert.equal(app.readingTurn.value, 'turn-8');

    // 等待期间又上翻一轮，在新的停滚采集之前切后台。
    const loading = app.loadOlder();
    list.scrollTop = 581;
    app.onScroll();
    const place = captureReadingPlace(list);
    const queries = t.mock.method(list, 'querySelectorAll');
    const measuredTurns = [];
    Object.defineProperty(list, 'scrollHeight', { get() {
      const count = app.turns.value.length;
      measuredTurns.push(count);
      return count * 240;
    } });
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
    older.resolve({ thread, turns: history.slice(0, 4), nextCursor: null });
    await loading;
    t.mock.timers.tick(80);
    assert.equal(app.historyCursor.value, null);
    assert.equal(app.loadingHistory.value, false);
    assert.equal(app.readingTurn.value, 'turn-7');
    assert.deepEqual(app.restoreCalls[0][1], place);
    assert.equal(list.scrollTop, 581 + 4 * 240);

    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(sources.length, checkpoint ? 2 : 1);
    if (checkpoint) {
      assert.match(sources[1].url, /threadId=child&checkpoint=reading$/);
      sources[1].emit('ready', { connection: 'live', checkpoint });
    } else assert.ok(!sources[0].closed);
    await nextTick();
    app.onScroll();
    assert.equal(app.streamStatus.value, 'connected');
    assert.equal(app.stickToBottom.value, false);
    assert.equal(app.restoreCalls.length, 1);
    assert.equal(queries.mock.calls.filter(call => call.arguments[0] === '[data-history-turn]').length, 1);
    assert.deepEqual(measuredTurns, [100, 104], '合并前后各测一次，回前台和滚动通知不重测');
    assert.deepEqual(captureReadingPlace(list), place);
  });
}

for (const destination of ['列表', '用量退场期间']) {
  test(`补页在${destination}完成，只合并历史，回到聊天再按原行恢复一次`, async t => {
    const result = deferred();
    const app = fixture(t, () => result.promise);
    await app.activateConversation('parent', 'project', {
      ...saved(), turns: turns(5, 14), historyCursor: 'before-5', scrollTop: 581,
    });
    const list = app.scroller.value;
    const loading = app.loadOlder();
    if (destination === '列表') app.openProjects();
    else {
      app.openUsage(true);
      await app.closeUsage();
      assert.equal(app.usagePresented.value, true);
    }
    list.clientWidth = 320;
    list.scrollTop = 480;
    const readHeight = t.mock.fn(() => app.turns.value.length * 240);
    Object.defineProperty(list, 'scrollHeight', { get: readHeight });
    result.resolve(page(1, 4, null));
    await loading;
    assert.equal(app.turns.value[0].id, 'turn-1');
    assert.equal(app.historyCursor.value, null);
    assert.equal(app.loadingHistory.value, false);
    assert.equal(readHeight.mock.callCount(), 0);
    assert.equal(app.restoreCalls.length, 0);
    assert.equal(list.scrollTop, 480);

    if (destination === '列表') await app.activateConversation('parent', 'project', app.capture());
    else app.finishUsageExit();
    await nextTick();
    assert.equal(list.scrollTop, 581 + 4 * 240);
    assert.equal(app.readingTurn.value, 'turn-7');
    assert.equal(app.restoreCalls.length, 1);
  });
}

test('从列表侧滑回原聊天只在吸附完成后按新宽度恢复一次正文', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(1, 20);
  list.scrollTop = 600;
  app.openProjects();
  list.clientWidth = 320;
  list.scrollTop = 480;
  app.shell.value = {
    scrollLeft: 160,
    querySelector: selector => selector === '.chat-pane' ? { offsetLeft: 320 } : null,
  };
  app.measureNavigation();
  app.onNavigationScrollEnd();
  await settled();
  assert.equal(app.navigationOpen.value, true);
  assert.equal(list.scrollTop, 480);
  assert.equal(app.restoreCalls.length, 0);

  app.shell.value.scrollLeft = 320;
  app.onNavigationScrollEnd();
  await settled();
  assert.equal(app.navigationOpen.value, false);
  assert.equal(list.scrollTop, 600);
  assert.equal(app.stickToBottom.value, false);
  app.onNavigationScrollEnd();
  await settled();
  assert.equal(app.restoreCalls.length, 1);
});

test('从用量页返回时无需等待正文快照，退场结束后再恢复阅读或跟底', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(1, 20);
  list.scrollTop = 600;
  app.openUsage(true);
  list.clientWidth = 320;
  list.scrollTop = 480;
  app.scrollBottom();
  await app.closeUsage();
  app.restoreHistoryAnchor();
  app.scrollBottom();
  await settled();
  assert.equal(app.usagePresented.value, true);
  assert.equal(list.scrollTop, 480, '用量页尚未退场时不移动正文');
  assert.equal(app.restoreCalls.length, 0);

  app.finishUsageExit();
  app.finishUsageExit();
  await settled();
  assert.equal(list.scrollTop, 600);
  assert.equal(app.readingTurn.value, 'turn-3');
  assert.equal(app.restoreCalls.length, 1);
  assert.equal(app.stickToBottom.value, false);

  app.props.desktopWorkspace = true;
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true);
  app.openUsage();
  list.clientHeight -= 100;
  await app.closeUsage();
  app.finishUsageExit();
  await settled();
  assert.equal(list.scrollTop, list.scrollHeight, '从桌面侧栏打开用量再返回时继续跟底');
  assert.equal(app.newOutput.value, false);
  assert.equal(app.restoreCalls.length, 1);

  app.openProjects();
  app.openUsage();
  list.scrollTop = 480;
  await app.closeUsage();
  app.finishUsageExit();
  await settled();
  assert.equal(list.scrollTop, 480, '返回列表不滚动隐藏的聊天正文');
});

test('用量退场后立即重开或主动上翻，已排队的恢复不能移动正文', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(1, 20);
  list.scrollTop = 720;
  app.openUsage(true);
  await app.closeUsage();
  app.finishUsageExit();
  app.openUsage(true);
  list.clientWidth = 320;
  list.scrollTop = 540;
  await settled();
  assert.equal(app.usagePresented.value, true);
  assert.equal(list.scrollTop, 540);
  assert.equal(app.restoreCalls.length, 0);

  await app.closeUsage();
  app.finishUsageExit();
  app.beginReadingScroll({ deltaY: -120 });
  list.scrollTop -= 120;
  app.onScroll();
  await settled();
  assert.equal(list.scrollTop, 420);
  assert.equal(app.currentReadingPlace().turnId, 'turn-2');
  assert.equal(app.restoreCalls.length, 0);
});

test('正文复制、横向滚动和缩放保留重排锚点，键盘翻页后按新位置阅读', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(2, 20);
  list.scrollTop = 600;
  app.captureHistoryAnchor();
  app.beginReadingScroll({ key: 'c', metaKey: true });
  app.beginReadingScroll({ key: 'ArrowUp', isComposing: true });
  app.beginReadingScroll({ key: ' ', defaultPrevented: true });
  app.beginReadingScroll({ deltaX: 80, deltaY: 0 });
  app.beginReadingScroll({ deltaY: -60, ctrlKey: true });
  list.clientWidth = 320;
  app.turns.value = turns(1, 20);
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, 840, '重排后仍读到原轮次内的同一位置');
  assert.equal(app.restoreCalls.length, 1);

  app.beginReadingScroll({ key: 'PageDown' });
  list.scrollTop += list.clientHeight;
  app.turns.value = turns(0, 20);
  app.onScroll();
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, 1440, '翻页和排版在同一帧发生时保留翻页结果');
  assert.equal(app.restoreCalls.length, 1);

  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true);
  app.beginReadingScroll({ key: ' ', shiftKey: true });
  list.scrollTop -= list.clientHeight;
  const readingTop = list.scrollTop;
  app.turns.value = turns(0, 21);
  app.scrollBottom();
  await settled();
  assert.equal(app.stickToBottom.value, false, 'Shift 加空格上翻时暂停跟随新输出');
  assert.equal(list.scrollTop, readingTop);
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

for (const failed of [false, true]) {
  test(`定位后切换聊天，旧补页迟到${failed ? '失败' : '成功'}不干扰新聊天的补页、提示和返回位置`, async t => {
    const previous = deferred();
    const current = deferred();
    const requests = [];
    const app = fixture(t, (url, { signal }) => {
      requests.push({ url, signal });
      return requests.length === 1 ? previous.promise : current.promise;
    });
    const list = app.scroller.value;
    app.turns.value = turns(11, 20);
    app.historyCursor.value = 'before-11';
    app.locateMessage('turn-16', 'turn-16-row');
    assert.equal(app.returnPlace.value.turnId, 'turn-11');
    const oldLoad = app.loadOlder();

    const frame = { ...saved(), turns: turns(3, 12), scrollTop: 480 };
    frame.turns[2].items = [{ id: 'body', type: 'agentMessage', text: '新聊天的原文' }];
    await app.activateConversation('parent', 'project', frame);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(app.returnPlace.value, undefined);
    app.locateMessage('turn-9', 'turn-9-row');
    const origin = app.returnPlace.value;
    assert.equal(origin.turnId, 'turn-5');
    const hitTop = list.scrollTop;
    const loading = app.loadOlder();
    app.locateMessage('missing');
    if (failed) previous.reject(new Error('旧聊天补页失败'));
    else previous.resolve({ thread: { id: 'child' }, turns: turns(6, 10, 'child-'), nextCursor: 'before-6' });
    await oldLoad;

    assert.equal(app.turns.value, frame.turns);
    assert.equal(app.turns.value[2].items[0].text, '新聊天的原文');
    assert.equal(app.historyCursor.value, 'before-3');
    assert.equal(app.loadingHistory.value, true);
    assert.equal(app.historyError.value, '');
    assert.equal(app.notice.value, '该位置尚未加载，请先加载更早的消息。');
    assert.equal(app.readingTurn.value, 'turn-9');
    assert.equal(app.returnPlace.value, origin);
    assert.equal(list.scrollTop, hitTop);
    assert.equal(app.restoreCalls.length, 0);
    const duplicate = app.loadOlder();
    assert.deepEqual(requests.map(entry => entry.url), [
      '/api/threads/child/history?items=1&parts=1&cursor=before-11',
      '/api/threads/parent/history?items=1&parts=1&cursor=before-3',
    ]);
    current.resolve(page(1, 2, null));
    await Promise.all([loading, duplicate]);
    assert.equal(list.scrollTop, hitTop + 2 * 240);
    app.returnToReading();
    assert.equal(list.scrollTop, frame.scrollTop + 2 * 240);
    assert.equal(app.returnPlace.value, undefined);
  });
}

for (const stage of ['补页合并后', '尺寸变化后']) {
  test(`${stage}切换聊天，旧排版回调不移动新聊天，新聊天仍可对齐命中行并返回最新`, async t => {
    const app = fixture(t, async () => ({ thread: { id: 'child' }, turns: turns(1, 2), nextCursor: null }));
    const list = app.scroller.value;
    app.turns.value = turns(3, 12);
    app.locateMessage('turn-8', 'turn-8-row');
    assert.equal(app.returnPlace.value.turnId, 'turn-3');
    let loading;
    if (stage === '补页合并后') {
      app.historyCursor.value = 'before-3';
      loading = app.loadOlder();
      // 只让请求返回，切换发生在合并之后、等待排版的 nextTick 之前。
      await Promise.resolve();
      assert.equal(app.turns.value[0].id, 'turn-1');
    } else {
      list.clientWidth = 640;
      app.scrollBottom();
    }

    const switching = app.activateConversation('other', 'project');
    app.turns.value = turns(1, 10, 'other-');
    app.locateMessage('other-5', 'other-5-row');
    const hitTop = list.scrollTop;
    list.clientWidth = 720;
    list.scrollTop += 20;
    await switching;
    if (loading) await loading;
    assert.equal(app.restoreCalls.length, 0);
    assert.equal(list.scrollTop, hitTop + 20);
    assert.equal(app.readingTurn.value, 'other-5');
    assert.equal(app.returnPlace.value, 'latest');

    app.scrollBottom();
    await nextTick();
    assert.equal(app.restoreCalls.length, 1);
    assert.equal(list.scrollTop, hitTop);
    app.returnToReading();
    await nextTick();
    assert.equal(list.scrollTop, list.scrollHeight);
    assert.equal(app.returnPlace.value, undefined);
  });
}

test('旧聊天尺寸变化与新聊天首份快照共用一帧时，仍按新聊天跟尾', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(1, 10);
  app.locateMessage('turn-6', 'turn-6-row');
  list.clientWidth = 640;
  app.scrollBottom();

  app.openThread({ id: 'parent', title: '父对话' });
  app.applySnapshot(snapshot(1, 12, null));
  await nextTick();
  assert.equal(app.selectedId.value, 'parent');
  assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(app.restoreCalls.length, 0);
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.newOutput.value, false);
});

test('连续补页中切换聊天，即使游标相同，旧页失败也不能替换新聊天的错误或重试目标', async t => {
  const previous = deferred();
  const attempts = [];
  const app = fixture(t, async url => {
    attempts.push(url);
    if (attempts.length === 1) return page(11, 15, 'before-11');
    if (attempts.length === 2) return previous.promise;
    if (attempts.length === 3) throw new Error('当前聊天读取失败');
    return { thread: { id: 'child' }, turns: turns(6, 10), nextCursor: 'before-6' };
  });
  await app.activateConversation('parent', 'project', { ...saved(), turns: turns(3, 8), scrollTop: 0 });
  app.locateMessage('turn-5', 'turn-5-row');
  app.applySnapshot(snapshot(16, 20, 'before-16'));
  await settled();
  assert.equal(attempts.length, 2);
  assert.equal(app.returnPlace.value.turnId, 'turn-3');

  await app.activateConversation('child', 'project', {
    ...saved(), threadId: 'child', thread: { id: 'child' }, turns: turns(11, 20), historyCursor: 'before-11', scrollTop: 240,
  });
  app.locateMessage('turn-15', 'turn-15-row');
  await app.loadOlder();
  assert.equal(app.historyError.value, '当前聊天读取失败');
  previous.reject(new Error('旧聊天读取失败'));
  await settled();
  assert.equal(app.historyError.value, '当前聊天读取失败');
  assert.equal(app.returnPlace.value.turnId, 'turn-12');
  assert.equal(app.historyCursor.value, 'before-11');
  await Promise.all([app.loadOlder(), app.loadOlder()]);
  assert.deepEqual(attempts, [
    '/api/threads/parent/history?items=1&parts=1&cursor=before-16',
    '/api/threads/parent/history?items=1&parts=1&cursor=before-11',
    '/api/threads/child/history?items=1&parts=1&cursor=before-11',
    '/api/threads/child/history?items=1&parts=1&cursor=before-11',
  ]);
  assert.equal(app.historyError.value, '');
  assert.equal(app.historyCursor.value, 'before-6');
  app.returnToReading();
  assert.equal(app.scroller.value.scrollTop, 240 + 5 * 240);
});

for (const first of [11, 10]) {
  test(`第二页补齐前重连，${first === 11 ? '已缓存首轮保留请求和失败重试' : '向前覆盖一轮后忽略旧失败'}`, async t => {
    const previous = deferred(), current = deferred();
    const requests = [];
    const app = fixture(t, (url, { signal }) => {
      requests.push({ cursor: url.split('cursor=')[1], signal });
      if (requests.length === 1) return page(11, 15, 'before-11');
      return requests.length === 2 ? previous.promise : current.promise;
    });
    await app.activateConversation('parent', 'project', { ...saved(), turns: turns(3, 8) });
    app.applySnapshot(snapshot(16, 20, 'before-16'));
    await settled();
    assert.equal(requests.length, 2);
    app.applySnapshot(snapshot(first, 21, 'before-' + first));
    assert.equal(requests[1].signal.aborted, first === 10);
    previous.reject(new Error('第二页读取失败'));
    await settled();
    assert.equal(app.historyError.value, first === 11 ? '第二页读取失败' : '');
    assert.equal(app.loadingHistory.value, first === 10);
    assert.deepEqual(ids(app.capture().turns), ids(turns(3, 8)));

    const retry = app.loadOlder();
    assert.deepEqual(requests.map(entry => entry.cursor), ['before-16', 'before-11', 'before-' + first]);
    assert.equal(app.historyError.value, '');
    current.resolve(page(8, first - 1, 'before-8'));
    await retry;
    await settled();
    assert.deepEqual(ids(app.turns.value), ids(turns(3, 21)));
    assert.equal(app.loadingHistory.value, false);
    assert.equal(app.historyCursor.value, 'before-3');
    assert.equal(app.scroller.value.scrollTop, 582);
  });
}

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

for (const fromList of [false, true]) {
  test(`${fromList ? '从列表重进后' : '原地'}手动重试更早消息清除历史提示，保留其他操作错误和阅读行`, async t => {
    const attempts = [];
    const app = fixture(t, async url => {
      attempts.push(url);
      if (attempts.length === 1) throw new Error('历史读取失败');
      return page(1, 2, null);
    });
    const frame = { ...saved(), turns: turns(3, 10) };
    await app.activateConversation('parent', 'project', frame);
    app.error.value = '另一个操作未完成';
    const loading = app.loadOlder();
    if (fromList) app.openProjects();
    await loading;
    if (fromList) await app.activateConversation('parent', 'project', app.capture());
    assert.equal(app.historyError.value, '历史读取失败');
    assert.equal(app.historyCursor.value, 'before-3');
    assert.equal(app.scroller.value.scrollTop, frame.scrollTop);
    await Promise.all([app.loadOlder(), app.loadOlder()]);
    assert.equal(app.historyError.value, '');
    assert.equal(app.error.value, '另一个操作未完成');
    assert.deepEqual(ids(app.turns.value), ids(turns(1, 10)));
    assert.equal(app.scroller.value.scrollTop, frame.scrollTop + 2 * 240);
    assert.equal(app.readingTurn.value, 'turn-5');
    assert.equal(app.historyCursor.value, null);
    assert.deepEqual(attempts, ['/api/threads/parent/history?items=1&parts=1&cursor=before-3', '/api/threads/parent/history?items=1&parts=1&cursor=before-3']);
  });
}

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
    const scanNewer = trackArrayMethod(t, fresh.turns, 'some');
    const scanOlder = trackArrayMethod(t, fresh.turns, 'findIndex');
    app.applySnapshot(fresh, true);
    assert.equal(scanNewer.mock.callCount(), 0, '复用合并时找出的重叠轮次');
    assert.equal(scanOlder.mock.callCount(), 0, '缺少旧轮或没有已读条目时不重扫窗口');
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

test('仅有核对错误时键盘重试，切聊后再次失败不抢焦点或改写两份草稿', async t => {
  const retry = deferred();
  const app = fixture(t, assert.fail, undefined, () => {
    if (app.submissions.calls.length === 1) throw new Error('首次核对失败');
    return retry.promise;
  });
  await app.loadOperations();
  assert.match(app.submissions.operationsError.value, /无法核对/);
  app.draft.value = 'A 的草稿';
  const button = new app.HTMLButtonElement();
  app.document.activeElement = button;
  const checking = app.retryOperations({ detail: 0, currentTarget: button }, 'chat');
  assert.equal(app.submissions.operationsError.value, '');
  app.selectedId.value = 'other';
  app.draft.value = 'B 的草稿';
  app.document.activeElement = new app.HTMLButtonElement();
  retry.reject(new Error('再次核对失败'));
  await checking;
  assert.match(app.submissions.operationsError.value, /无法核对/);
  assert.equal(button.focus.mock.callCount(), 0);
  assert.equal(app.drafts.child, 'A 的草稿');
  assert.equal(app.draft.value, 'B 的草稿');
  assert.equal(app.composerAction.value.disabled, true);
  assert.deepEqual(app.submissions.calls.map(call => [call.method, call.url]), Array(2).fill(['GET', '/api/operations']));
});

test('A 丢回执后切到 B，核对失败和重试期间不覆盖 B 错误，确认后不重发', async t => {
  const writes = [], ids = [], first = deferred(), retry = deferred();
  const app = fixture(t, (url, options) => {
    writes.push([url, JSON.parse(options.body).requestId]);
    throw new Error('A 丢失回执');
  }, undefined, url => {
    ids.push(new URL(url, 'https://example.test').searchParams.get('ids'));
    return ids.length === 1 ? first.promise : retry.promise;
  });
  app.draft.value = 'A 的原稿';
  const sending = app.send();
  await settled();
  const id = writes[0][1];
  assert.deepEqual(ids, [id]);
  app.selectedId.value = 'other';
  app.draft.value = 'B 的草稿';
  app.error.value = 'B 的已有错误';
  assert.equal(app.composerAction.value.disabled, false, '首次后台核对不额外锁定 B');
  first.reject(new Error('全局核对失败'));
  await sending;
  assert.match(app.submissions.operationsError.value, /无法核对/);
  assert.equal(app.composerAction.value.disabled, true);
  await app.send();
  assert.equal(app.error.value, 'B 的已有错误');
  const checking = app.loadOperations();
  await app.send();
  assert.equal(app.composerAction.value.disabled, true);
  assert.equal(app.error.value, 'B 的已有错误');
  retry.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'accepted' }] });
  await checking;
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(app.submissions.operationsError.value, '');
  assert.equal(app.error.value, 'B 的已有错误');
  assert.equal(app.currentMessageReceipt.value, undefined);
  assert.equal(app.submissions.messageReceipts.get('child').requestId, id);
  assert.equal(app.draft.value, 'B 的草稿');
  assert.equal(app.drafts.child, 'A 的原稿');
  assert.deepEqual(ids, [id, id]);
  assert.deepEqual(writes, [['/api/threads/child/messages', id]]);
});

test('切回聊天时从最新正文找齐迟到回执与较早的待确认消息，不再读取旧轮次和同轮前缀', async t => {
  const app = fixture(t, assert.fail);
  app.submissions.messageReceipts.set('parent', { requestId: 'late', queued: false, visible: true });
  app.pendingMessages.value = [
    { threadId: 'parent', requestId: 'earlier', accepted: true },
    { threadId: 'child', requestId: 'earlier', accepted: true },
  ];
  let reads = 0;
  const frame = saved();
  frame.turns = [
    { id: 'old', status: 'completed', get items() { reads++; return []; } },
    { id: 'long', status: 'completed', items: [
      ...Array.from({ length: 1000 }, (_, i) => ({ id: 'old-' + i, get type() { reads++; return 'userMessage'; } })),
      { id: 'earlier', type: 'userMessage' },
    ] },
    { id: 'latest', status: 'completed', items: [{ id: 'official', clientId: 'late', type: 'userMessage' }] },
  ];
  await app.activateConversation('parent', 'project', frame);
  assert.equal(app.currentMessageReceipt.value, undefined);
  assert.deepEqual(app.pendingMessages.value.map(message => message.threadId), ['child']);
  assert.equal(reads, 0);
});

test('A 的迟到成功回执不清同文新编辑，也不改写 B 的正文阅读位置', async t => {
  const checking = deferred();
  const app = fixture(t, () => { throw new Error('A 回执延迟'); }, undefined, () => checking.promise);
  const { calls } = app.submissions;
  app.draft.value = 'A 的原稿';
  const sending = app.send();
  await settled();
  const id = calls[0].body.requestId;
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['POST', '/api/threads/child/messages'], ['GET', '/api/operations?ids=' + id],
  ]);
  assert.equal(app.composerAction.value.disabled, true, '原编号核对中，A 不可重复投递');
  app.draft.value = 'A 的临时改写';
  app.draft.value = 'A 的原稿';
  await app.activateConversation('other', 'project');
  app.draft.value = 'B 的草稿';
  app.error.value = 'B 的正文错误';
  const bTurns = turns(20, 25).map(turn => ({
    ...turn, items: [{ id: turn.id + '-body', type: 'agentMessage', text: 'B 的正文 ' + turn.id }],
  }));
  app.applySnapshot({ thread: { id: 'other' }, connection: 'live', capabilities: { send: true }, turns: structuredClone(bTurns) }, true);
  await nextTick();
  const list = app.scroller.value;
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  list.scrollTop = 417;
  app.onScroll();
  assert.equal(app.composerAction.value.disabled, false, 'B 可以独立发送');
  assert.equal(app.pendingBubbles.value.length, 0);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.newOutput.value, true);

  checking.resolve({ operations: [], results: [{ id, target: 'child', kind: 'message', phase: 'accepted' }] });
  await sending;
  await settled();

  assert.equal(app.selectedId.value, 'other');
  assert.equal(app.draft.value, 'B 的草稿');
  assert.equal(app.visibleError.value, 'B 的正文错误');
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(app.drafts.child, 'A 的原稿');
  assert.deepEqual(app.turns.value, bTurns);
  assert.equal(list.scrollTop, 417);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.newOutput.value, true);
  assert.equal(app.currentMessageReceipt.value, undefined);

  await app.activateConversation('child', 'project');
  assert.equal(app.pendingBubbles.value.length, 0, '已确认的 A 只保留回执');
  const item = { id: 'official', type: 'userMessage', content: [{ type: 'text', text: 'A 的原稿' }] };
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', turns: [{ id: 'a', status: 'inProgress', items: [item] }] });
  assert.equal(app.currentMessageReceipt.value.requestId, id, '同文正文还没有对应的请求编号');
  app.applyUpdate({ connection: 'live', updates: [{ turnId: 'a', item: { ...item, clientId: id } }], textAppends: [] });
  assert.equal(app.currentMessageReceipt.value, undefined);
  assert.equal(app.draft.value, 'A 的原稿');
  assert.equal(calls.length, 2, '切换聊天与接收正文都不重发或重新核对');
});

test('同名聊天分别结束等待，A 的迟到失败不覆盖 B 的错误或全局核对失败', async t => {
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { globalThis.window = previous; });
  const a = { id: 'saved-operation-0001', target: 'child', kind: 'message', phase: 'unknown' };
  const b = { ...a, id: 'saved-operation-0002', target: 'other' };
  const closing = deferred();
  let rows = [a, b], offline = false;
  const app = fixture(t, assert.fail, undefined, url => {
    if (url === '/api/operations/' + a.id) return closing.promise;
    if (url === '/api/operations/' + b.id) {
      rows = [a];
      return { closed: true };
    }
    if (offline) throw new Error('全局核对失败');
    return { operations: rows };
  });
  await app.loadOperations();
  assert.notEqual(app.operationLabel(a), app.operationLabel(b), '列表外的操作可区分');
  app.threads.value = rows.map(row => ({ id: row.target, title: '同名聊天' }));
  assert.notEqual(app.operationLabel(a), app.operationLabel(b));
  assert.match(app.operationLabel(a), /同名聊天/);
  app.draft.value = 'A 原稿';
  const pending = app.submissions.closeOperation(app.currentOperation.value);
  app.selectedId.value = b.target;
  app.draft.value = 'B 原稿';
  app.error.value = 'B 的已有错误';
  offline = true;
  await app.loadOperations();
  const globalError = app.submissions.operationsError.value;
  assert.match(globalError, /无法核对/);
  closing.reject(new Error('A 结束等待失败'));
  await pending;
  assert.equal(app.submissions.operationsError.value, globalError);
  assert.equal(app.currentOperation.value.id, b.id);
  assert.equal(app.currentOperation.value.actionError, undefined);
  await app.send();
  assert.equal(app.error.value, 'B 的已有错误');
  offline = false;
  await app.loadOperations();
  assert.equal(app.submissions.operationsError.value, '');
  assert.equal(app.composerAction.value.disabled, true);
  await app.submissions.closeOperation(app.currentOperation.value);
  assert.equal(app.currentOperation.value, undefined);
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(app.draft.value, 'B 原稿');
  app.selectedId.value = a.target;
  assert.equal(app.currentOperation.value.actionError, 'A 结束等待失败');
  assert.equal(app.composerAction.value.disabled, true);
  assert.equal(app.draft.value, 'A 原稿');
  assert.deepEqual(app.submissions.calls.filter(call => call.method === 'POST'), [a, b].map(row => ({
    url: '/api/operations/' + row.id, method: 'POST', body: { confirm: 'close-unknown' },
  })));
  assert.deepEqual(app.submissions.calls.filter(call => call.method === 'GET').map(call => call.url), Array(4).fill('/api/operations'));
});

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
    assert.equal(app.drafts.child, '第一段', '回执前仍保留可恢复的原稿');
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
      [['child', true]]);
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
    assert.equal(app.pendingBubbles.value.length, i + 1);
    assert.equal(app.pendingBubbles.value[i].accepted, false);
    await sending;
    assert.equal(app.pendingBubbles.value[i].accepted, true);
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

test('原生回显只合并新增的那一条同文气泡，不据此销掉回执或合并另一条', async t => {
  const app = fixture(t, async () => ({ accepted: true }));
  const item = id => ({ id, type: 'userMessage', content: [{ type: 'text', text: '同文' }] });
  const snapshot = items => app.applySnapshot({ thread: { id: 'child' }, connection: 'live',
    capabilities: { native: true, send: true }, turns: [{ id: 't', status: 'inProgress', items }] });
  snapshot([item('old')]);
  await app.sendMessage('同文', 'now');
  await app.sendMessage('同文', 'now');
  const id = app.currentMessageReceipt.value.requestId;
  const other = { ...item('other'), clientId: 'another-device' };
  snapshot([item('old'), other]);
  assert.equal(app.pendingBubbles.value.length, 2);
  snapshot([item('old'), other, item('echo')]);
  snapshot([item('old'), other, item('echo')]);
  assert.deepEqual(app.pendingBubbles.value.map(row => row.requestId), [id]);
  snapshot([item('old'), other, item('echo'), item('second')]);
  assert.equal(app.pendingBubbles.value.length, 0);
  assert.equal(app.currentMessageReceipt.value.requestId, id);
  snapshot([item('old'), other, item('echo'), { ...item('second'), clientId: id }]);
  assert.equal(app.currentMessageReceipt.value, undefined);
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

const fileMention = '[index.ts](</fixture/src/index.ts>)';
const chatMention = '[讨论](codex://threads/discussion)';

test('空稿键盘停止被拒可原位重试，指针停止或原按钮变为排队时不回焦', async t => {
  let interrupt;
  const app = fixture(t, () => interrupt.promise);
  app.turns.value = [{ id: 'running', status: 'inProgress', items: [] }];
  app.draft.value = '';
  const button = new app.HTMLButtonElement();
  async function rejectStop(detail, draft) {
    interrupt = deferred();
    assert.equal(app.composerAction.value.kind, 'stop');
    app.document.activeElement = button;
    const pending = app.stopTurn({ currentTarget: button, detail }, 'composer');
    assert.equal(app.composerAction.value.disabled, true);
    app.document.activeElement = app.document.body;
    app.draft.value = draft;
    interrupt.reject(new Error('停止被拒'));
    await pending;
    assert.equal(app.error.value, '停止被拒');
    assert.equal(app.composerAction.value.disabled, false);
  }

  await rejectStop(1, '');
  assert.equal(button.focus.mock.callCount(), 0);
  await rejectStop(0, '');
  assert.deepEqual(button.focus.mock.calls.map(call => call.arguments), [[{ preventScroll: true }]]);
  await rejectStop(0, '保留新草稿');
  assert.equal(app.composerAction.value.label, '加入队列');
  assert.equal(button.focus.mock.callCount(), 1);
});

test('停止任务时拦住立即发送，停止失败后只手动追加最新稿且保留原队列', async t => {
  const interrupt = deferred();
  const calls = [];
  const app = fixture(t, (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return calls.length === 1 ? interrupt.promise : { accepted: true };
  });
  app.capabilities.value.queueStart = true;
  app.turns.value = [{ id: 'running', status: 'inProgress', items: [] }];
  app.queueState.value = { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }] };
  app.draft.value = '';
  assert.equal(app.composerAction.value.kind, 'stop');
  const pending = app.stopTurn();
  assert.equal(app.composerAction.value.disabled, true);

  app.insertContext(fileMention);
  app.draftText.value = '核对改动';
  await app.send(true);
  assert.deepEqual(calls, [{ url: '/api/threads/child/interrupt', method: 'POST', body: { turnId: 'running' } }]);
  app.draftText.value = '只核对新增的改动';
  const draft = fileMention + '\n\n只核对新增的改动';
  interrupt.reject(new Error('停止失败'));
  await pending;
  assert.equal(app.error.value, '停止失败');
  assert.equal(app.draft.value, draft);
  assert.equal(calls.length, 1);

  await app.send(true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/threads/child/messages');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body.mode, 'now');
  assert.equal(calls[1].body.steer, true);
  assert.equal(calls[1].body.prompt, draft);
  assert.deepEqual(app.queueState.value, { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }] });
  assert.equal(app.draft.value, '');
});

test('继续任务时同轮正文更正不覆盖正在编辑的引用，继续失败后只手动发送新稿', async t => {
  const resume = deferred();
  const calls = [];
  const app = fixture(t, (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return calls.length === 1 ? resume.promise : { accepted: true };
  });
  const item = { id: 'reply', type: 'agentMessage', text: '原文' };
  const turn = { id: 'failed', status: 'failed', items: [item] };
  app.turns.value = [turn];
  app.draft.value = '';
  assert.equal(app.composerAction.value.label, '继续任务');
  const pending = app.send();

  app.insertContext(fileMention);
  app.draftText.value = '只核对这份文件';
  const draft = fileMention + '\n\n只核对这份文件';
  app.applySnapshot({ thread: { id: 'child' }, connection: 'live', capabilities: app.capabilities.value,
    turns: [{ ...turn, items: [{ ...item, text: '更正' }] }] });
  assert.equal(app.turns.value[0].items[0].text, '更正');
  assert.equal(app.draft.value, draft);
  assert.equal(app.composerAction.value.disabled, true);
  await app.send();
  assert.deepEqual(calls, [{ url: '/api/threads/child/resume', method: 'POST', body: { turnId: 'failed' } }]);

  resume.reject(new Error('无法继续'));
  await pending;
  assert.equal(app.error.value, '无法继续');
  assert.equal(app.draft.value, draft);
  assert.equal(app.composerAction.value.label, '发送消息');
  assert.equal(app.composerAction.value.disabled, false);
  assert.equal(calls.length, 1);
  await app.send();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/threads/child/messages');
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body.prompt, draft);
  assert.equal(calls[1].body.mode, 'now');
  assert.equal(app.draft.value, '');
});

test('移除同名文件后排队，提交保留其余引用和最后一次编辑，回执不清后续正文', async t => {
  const response = deferred();
  const app = fixture(t, () => response.promise);
  app.turns.value = [{ id: 'running', status: 'inProgress', items: [] }];
  const sibling = '[index.ts](<C:/项目 (UI)/index.ts>)';
  app.insertContext(fileMention);
  app.insertContext(chatMention);
  app.insertContext(sibling);
  app.draftText.value = '先核对两个文件';
  app.removeContext(fileMention);
  const text = '只看剩下的文件\n\n保留 [说明](https://example.com) 和缩进\n  第二步';
  app.draftText.value = text;

  const sending = app.send();
  await settled();
  const { calls } = app.submissions;
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/api/threads/child/messages');
  assert.equal(call.body.mode, 'queue');
  const prefix = chatMention + '\n' + sibling + '\n\n';
  assert.equal(call.body.prompt, prefix + text);

  app.draftText.value = '下一条指令';
  response.resolve({ accepted: true, queued: true });
  await sending;
  assert.equal(app.error.value, '');
  assert.equal(app.draft.value, prefix + '下一条指令');
  assert.equal(calls.length, 1);
});

for (const [original, replacement] of [[fileMention, ''], [chatMention, fileMention]]) {
  test(`普通发送明确未投递后${replacement ? '把聊天换成文件' : '移除文件'}，旧核对不清除手动重试的草稿和气泡`, async t => {
    const oldLookup = deferred();
    const retryPost = deferred();
    const replies = [
      Response.json({ message: '未送达', outcome: 'not-dispatched' }, { status: 409 }),
      retryPost.promise,
    ];
    const app = fixture(t, () => replies.shift(), undefined, () => oldLookup.promise);
    const { calls } = app.submissions;
    const text = app.draft.value;
    app.insertContext(original);
    const first = app.send();
    await settled();
    assert.equal(app.submissions.notDispatched.has('child'), true);
    assert.equal(calls[0].body.prompt, original + '\n\n' + text);
    assert.equal(app.draft.value, calls[0].body.prompt);

    app.removeContext(original);
    if (replacement) app.insertContext(replacement);
    const prompt = replacement ? replacement + '\n\n' + text : text;
    assert.equal(app.draft.value, prompt);
    const retry = app.send();
    await settled();
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/child/messages'], ['GET', '/api/operations'], ['POST', '/api/threads/child/messages'],
    ]);
    const requestId = calls[2].body.requestId;
    assert.ok(requestId && calls[0].body.requestId);
    assert.notEqual(requestId, calls[0].body.requestId);
    assert.equal(calls[2].body.prompt, prompt);

    oldLookup.resolve({ operations: [], results: [] });
    await first;
    assert.equal(app.sending.value, true);
    assert.equal(app.error.value, '');
    assert.equal(app.draft.value, prompt);
    assert.deepEqual(app.pendingBubbles.value.map(item => [item.requestId, item.prompt]), [[requestId, prompt]]);
    retryPost.resolve({ queued: false });
    await retry;
    assert.equal(app.draft.value, '');
    assert.equal(app.sending.value, false);
    assert.equal(calls.length, 3);
  });
}

for (const phase of ['unknown', 'accepted']) {
  test(`普通发送丢回执后更换引用，首次核对${phase === 'unknown' ? '仍未知时阻止重发' : '找回原回执时保留新稿'}`, async t => {
    const lookup = deferred();
    const app = fixture(t, () => { throw new Error('回执丢失'); }, undefined, () => lookup.promise);
    const { calls, unresolvedOperations, messageReceipts } = app.submissions;
    const text = app.draft.value;
    app.insertContext(fileMention);
    const sending = app.send();
    await settled();
    const id = calls[0].body.requestId;
    assert.equal(calls[0].body.prompt, fileMention + '\n\n' + text);
    app.removeContext(fileMention);
    app.insertContext(chatMention);
    const operation = { id, target: 'child', kind: 'message', phase };
    lookup.resolve({ operations: phase === 'unknown' ? [operation] : [], results: [operation] });
    await sending;
    if (phase === 'unknown') {
      assert.deepEqual(unresolvedOperations.value.map(item => item.id), [id]);
      await app.send();
    } else {
      assert.equal(messageReceipts.get('child').requestId, id);
    }
    assert.deepEqual(calls.map(call => [call.method, call.url]), [
      ['POST', '/api/threads/child/messages'], ['GET', '/api/operations?ids=' + id],
    ]);
    assert.equal(app.draft.value, chatMention + '\n\n' + text);
  });
}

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
      assert.equal(app.draft.value, '', '首次核对确认已接受，清理未再编辑的原稿');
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

for (const recover of [false, true]) {
  test(`切到 B 再回 A 后，${recover ? '账本找回的代排回执' : '迟到的官方入队回执'}不再写入队列或清空新稿`, async t => {
    const response = deferred();
    const app = fixture(t, () => {
      if (recover) throw new Error('代排响应丢失');
      return response.promise;
    }, undefined, () => response.promise);
    const capabilities = { send: true, native: true, queue: true, bridgeQueue: recover };
    app.capabilities.value = capabilities;
    app.turns.value = [{ id: 'busy', status: 'inProgress', items: [] }];
    const sending = app.send();
    await settled();
    const { calls } = app.submissions;
    const { requestId, mode, bridgeQueue } = calls[0].body;
    assert.equal(mode, 'queue');
    assert.equal(bridgeQueue, recover ? true : undefined);

    app.selectedId.value = 'second';
    await settled();
    app.selectedId.value = 'child';
    await settled();
    const queue = { revision: 'b'.repeat(64), messages: [{ id: 'new-row', prompt: '当前排队消息' }] };
    app.applySnapshot({ thread: { id: 'child' }, connection: 'live', turns: [], capabilities, queue }, true);
    app.draft.value = '切回 A 后的新稿';
    assert.deepEqual(app.queueSnapshots, [[queue, 'child']]);

    const receipt = { status: 'queued', messageId: requestId };
    if (recover) {
      response.resolve({ operations: [], results: [{
        id: requestId, target: 'child', kind: 'message', phase: 'accepted',
        receipt: { ...receipt, threadId: 'child', accepted: true, bridgeQueue: true, turnId: null },
      }] });
    } else {
      response.resolve({ accepted: true, queued: true, result: receipt });
    }
    await sending;
    const expected = [['POST', '/api/threads/child/messages']];
    if (recover) {
      expected.push(['GET', '/api/operations?ids=' + requestId]);
      assert.deepEqual(app.submissions.messageReceipts.get('child'), { requestId, queued: true, visible: false });
    }
    assert.deepEqual(calls.map(call => [call.method, call.url]), expected);
    assert.deepEqual(app.queueSnapshots, [[queue, 'child']]);
    assert.equal(app.draft.value, '切回 A 后的新稿');
    assert.equal(app.currentMessageReceipt.value, undefined);
    assert.equal(app.sending.value, false);
    assert.equal(app.error.value, '');
  });
}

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

test('正文和引用同步保存到各自草稿，写入失败后刷新前重试取最新内容', t => {
  const app = fixture(t, () => assert.fail('保存草稿不应投递消息'));
  const saved = new Map();
  app.sessionStorage.setItem = (key, value) => saved.set(key, value);
  const prompt = '[文件](</work/a.txt>)\n\n' + '草稿正文\n'.repeat(500);
  app.drafts['new:project'] = prompt;
  assert.deepEqual(JSON.parse(saved.get('fixture-drafts')), { child: '未发送的草稿', 'new:project': prompt });

  const write = app.sessionStorage.setItem;
  app.sessionStorage.setItem = () => { throw new Error('存储空间不足'); };
  app.drafts.child = '更新后的正文';
  assert.equal(app.preserveBeforeReload(), false);
  app.sessionStorage.setItem = write;
  assert.equal(app.preserveBeforeReload(), true);
  assert.deepEqual(JSON.parse(saved.get('fixture-drafts')), { child: '更新后的正文', 'new:project': prompt });
  assert.deepEqual(app.submissions.calls, []);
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
  assert.deepEqual(app.submissions.calls, []);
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

test('停止失败保留定位和上翻读处，回到原行后手动追加才跟随最新消息', async t => {
  const interrupt = deferred();
  const calls = [];
  const app = fixture(t, (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return calls.length === 1 ? interrupt.promise : { accepted: true };
  });
  app.capabilities.value.queueStart = true;
  app.turns.value = [...turns(1, 8), { id: 'running', status: 'inProgress', items: [] }];
  app.queueState.value = { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }] };
  app.draft.value = '';
  const list = app.scroller.value;
  list.scrollTop = 500;
  app.captureHistoryAnchor();
  const place = app.currentReadingPlace();
  app.locateMessage('turn-6', 'turn-6-row');
  const hitTop = list.scrollTop;

  const pending = app.stopTurn();
  app.draft.value = '继续核对这一行';
  interrupt.reject(new Error('停止失败'));
  await pending;
  assert.deepEqual(calls, [{ url: '/api/threads/child/interrupt', body: { turnId: 'running' } }]);
  assert.equal(app.error.value, '停止失败');
  assert.equal(app.draft.value, '继续核对这一行');
  assert.equal(list.scrollTop, hitTop);
  assert.equal(app.currentReadingPlace().rowId, 'turn-6-row');
  assert.equal(app.readingTurn.value, 'turn-6');
  app.returnToReading();
  assert.equal(app.readingTurn.value, 'turn-3');
  assert.deepEqual(captureReadingPlace(list), place);
  assert.equal(app.stickToBottom.value, false);

  await app.send(true);
  await nextTick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, '/api/threads/child/messages');
  const { mode, steer, prompt } = calls[1].body;
  assert.deepEqual({ mode, steer, prompt }, { mode: 'now', steer: true, prompt: '继续核对这一行' });
  assert.deepEqual(app.queueState.value, { revision: 'before', messages: [{ id: 'original', prompt: '已排队' }] });
  assert.equal(app.draft.value, '');
  assert.equal(app.readingTurn.value, '');
  assert.equal(app.stickToBottom.value, true);
  assert.equal(list.scrollTop, list.scrollHeight);
});

test('连续定位保留最初读处，提问刻度跟随命中行，回最新和切会话清除定位', async t => {
  const app = fixture(t, () => assert.fail('查找只读已加载内容'));
  app.props.desktopWorkspace = true;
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
  assert.equal(app.readingTurn.value, 'turn-4', '回到刚才立即恢复原提问刻度');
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

test('回到刚才按钮卸载后仅在原按钮持焦时把焦点交给正文', async t => {
  const app = fixture(t, () => assert.fail('焦点恢复不应发请求'));
  const list = app.scroller.value;
  const focusCalls = [];
  list.focus = options => {
    focusCalls.push(options);
    app.document.activeElement = list;
  };
  const place = { turnId: 'turn-1', rowId: 'turn-1-row', turnOffset: 0, rowOffset: 0, width: 390 };
  app.turns.value = turns(1, 10);

  async function finish(trigger, moveFocus = false) {
    app.document.activeElement = trigger;
    app.returnToReading(trigger);
    trigger.isConnected = false;
    app.document.activeElement = moveFocus ? { id: 'other-focus' } : app.document.body;
    await nextTick();
  }

  app.returnPlace.value = place;
  await finish({ isConnected: true });
  assert.equal(focusCalls.length, 1, '成功恢复后按钮卸载才回焦正文');
  assert.deepEqual(focusCalls[0], { preventScroll: true });

  app.returnPlace.value = 'latest';
  await finish({ isConnected: true });
  assert.equal(focusCalls.length, 2, '回到最新消息同样回焦正文入口');

  app.turns.value = turns(2, 10);
  app.returnPlace.value = place;
  await finish({ isConnected: true });
  assert.equal(focusCalls.length, 3, '原位置消失并卸载按钮后回焦正文');
  assert.equal(app.notice.value, '原位置已变化，请重新定位。');

  app.turns.value = turns(2, 10);
  app.loadingHistory.value = true;
  app.returnPlace.value = place;
  const pendingTrigger = { isConnected: true };
  app.document.activeElement = pendingTrigger;
  app.returnToReading(pendingTrigger);
  await nextTick();
  assert.equal(focusCalls.length, 3, '仍在加载时按钮保留，不抢正文焦点');
  assert.equal(app.document.activeElement, pendingTrigger);
  app.loadingHistory.value = false;

  app.turns.value = turns(1, 10);
  app.returnPlace.value = place;
  await finish({ isConnected: true }, true);
  assert.equal(focusCalls.length, 3, '用户主动移焦后不抢回正文');

  app.returnPlace.value = place;
  const switchedTrigger = { isConnected: true };
  app.document.activeElement = switchedTrigger;
  app.selectedId.value = 'other';
  switchedTrigger.isConnected = false;
  app.document.activeElement = app.document.body;
  await nextTick();
  assert.equal(focusCalls.length, 3, '切换聊天清理返回记录时不回焦旧正文');
});

test('详情换版尚未挂载时保留回到刚才记录，重试后才恢复并清理记录', t => {
  const app = fixture(t, () => assert.fail('详情定位不应发请求'));
  const item = {
    id: 'item:with:colon', type: 'agentMessage', text: '当前预览', detailsAvailable: true,
    deferredText: { version: 'body-v2', length: 1000000, tail: '流式尾段' }, detailVersion: 'body-v2',
  };
  app.turns.value = [{ id: 'turn-1', status: 'completed', items: [item] }, ...turns(2, 3)];
  const list = app.scroller.value;
  app.onScroll();
  app.locateMessage('turn-1', item.id);
  const saved = app.returnPlace.value;
  app.missingRows.add(item.id);
  app.returnToReading();
  assert.equal(app.returnPlace.value, saved, '详情行未挂载时不应消耗返回记录');
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');

  app.missingRows.delete(item.id);
  app.returnToReading();
  assert.equal(app.returnPlace.value, saved, '详情行恢复但版本未就绪时仍应保留返回记录');
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');

  app.detailReady.add(JSON.stringify(['child', item.id]));
  app.returnToReading();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '');
  assert.ok(app.restoreCalls.length > 0);
  assert.equal(list.scrollTop, 0);

  app.returnPlace.value = saved;
  app.notice.value = '委派请求仍在处理中';
  app.returnToReading();
  assert.equal(app.notice.value, '委派请求仍在处理中', '成功恢复不能清掉其他来源的提示');
});

test('列表重进后同轮换查另一条，补页失败重试不覆盖最新命中或手动上翻', async t => {
  let attempts = 0;
  const app = fixture(t, async () => {
    attempts++;
    if (attempts === 1) throw new Error('历史读取失败');
    return { thread: { id: 'child' }, turns: [{ id: 'turn-0', status: 'completed', items: [] }], nextCursor: null };
  });
  const first = { id: 'item-a', type: 'agentMessage', text: '旧详情', detailsAvailable: true,
    deferredText: { version: 'a-v2', length: 10000, tail: '旧尾段' }, detailVersion: 'a-v2' };
  const second = { id: 'item-b', type: 'agentMessage', text: '新详情', detailsAvailable: true,
    deferredText: { version: 'b-v2', length: 10000, tail: '新尾段' }, detailVersion: 'b-v2' };
  const history = [{ id: 'turn-1', status: 'completed', items: [first, second] }, ...turns(2, 8)];
  await app.activateConversation('other', 'project');
  app.turns.value = history;
  const list = app.scroller.value;
  const originalQuerySelector = list.querySelector.bind(list);
  const turn = originalQuerySelector('[data-history-turn="turn-1"]');
  const originalTurnQuerySelector = turn.querySelector.bind(turn);
  const rows = new Map([first, second].map((item, index) => [item.id, {
    dataset: { historyRow: item.id },
    getBoundingClientRect: () => {
      const top = turn.getBoundingClientRect().top + index * 96;
      return { top, bottom: top + 80, height: 80 };
    },
    classList: { add() {}, remove() {} },
  }]));
  turn.querySelector = selector => {
    const match = /^\[data-history-row="(.*)"\]$/.exec(selector);
    return match ? rows.get(match[1]) || originalTurnQuerySelector(selector) : originalTurnQuerySelector(selector);
  };
  list.querySelector = selector => selector === '[data-history-turn="turn-1"]' ? turn : originalQuerySelector(selector);

  app.openProjects();
  await app.activateConversation('child', 'project', {
    ...saved(), turns: history, readingPlace: { turnId: 'turn-1', rowId: first.id, turnOffset: 0, rowOffset: 0, width: 390 },
  });
  assert.equal(app.restoreCalls.length, 0, '列表重进时旧详情未挂载不应恢复');

  app.locateMessage('turn-1', second.id);
  assert.equal(app.currentReadingPlace().rowId, second.id, '同一轮改查后当前锚点应指向最新条目');
  assert.equal(app.returnPlace.value.rowId, first.id, '回到刚才仍保留列表重进前的位置');
  app.returnToReading();
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
  assert.equal(app.restoreCalls.length, 0);

  app.detailReady.add(JSON.stringify(['child', first.id]));
  app.scrollBottom();
  await settled();
  assert.equal(app.currentReadingPlace().rowId, second.id, '旧详情到达不能替换最新命中');
  assert.equal(app.restoreCalls.length, 0, '最新条目未就绪时旧回调不应恢复');
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');

  await app.loadOlder();
  assert.equal(app.historyError.value, '历史读取失败');
  await app.loadOlder();
  assert.equal(app.historyError.value, '');
  assert.equal(app.currentReadingPlace().rowId, second.id, '补页重试仍保留最新命中');
  assert.equal(app.restoreCalls.length, 0, '补页成功但详情未就绪时不应重复恢复');

  app.beginReadingScroll({ deltaY: -90 });
  list.scrollTop -= 90;
  app.onScroll();
  app.releaseHistoryAnchor();
  const readingTop = list.scrollTop;
  app.detailReady.add(JSON.stringify(['child', second.id]));
  app.scrollBottom();
  await settled();
  assert.equal(list.scrollTop, readingTop, '手动上翻后详情到达不能拉回旧位置');
  assert.equal(app.restoreCalls.length, 0);
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');

  app.returnToReading();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '');
  assert.equal(app.restoreCalls.length, 1, '用户主动回到刚才只恢复一次');
  assert.equal(app.restoreCalls[0][1].rowId, first.id);
});

function pressSearchShortcut(app, key, options) {
  let prevented = false;
  app.searchShortcut({ key, altKey: false, ...options, preventDefault() { prevented = true; } });
  return prevented;
}

test('桌面正文查找区分全部正文与我的提问，按住快捷键不重复打开', t => {
  const app = fixture(t, assert.fail);
  app.props.desktopWorkspace = true;
  const calls = [];
  app.navigatorPanel.value = { find: (...args) => calls.push(args) };
  const field = { closest: selector => selector.includes('[contenteditable]') ? field : null };
  app.chatMenu.value = true;
  assert.equal(pressSearchShortcut(app, 'f', { ctrlKey: true, target: field }), true);
  assert.equal(app.chatMenu.value, false);
  app.composerMenu.value = true;
  assert.equal(pressSearchShortcut(app, 'F', { metaKey: true }), true);
  assert.equal(app.composerMenu.value, false);
  assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true }), true);
  assert.equal(pressSearchShortcut(app, 'f', { ctrlKey: true, repeat: true }), true);
  assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true, repeat: true }), true);
  assert.deepEqual(calls, [[false, undefined], [false, undefined], [true, undefined]]);
  assert.equal(app.searchOpen.value, false);
});

test('正文查找让出输入法、控件、弹层和用量退场，普通按键不查弹层', t => {
  const app = fixture(t, assert.fail);
  app.props.desktopWorkspace = true;
  app.navigatorPanel.value = { find: assert.fail };
  app.document.querySelector = () => assert.fail('非查找按键及控件已接管的输入无需查询弹层');
  assert.equal(pressSearchShortcut(app, 'a'), false);
  assert.equal(pressSearchShortcut(app, 'c', { metaKey: true }), false);
  for (const guard of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }]) {
    assert.equal(pressSearchShortcut(app, 'f', { ctrlKey: true, ...guard }), false);
    assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true, ...guard }), false);
    assert.equal(pressSearchShortcut(app, 'k', { metaKey: true, ...guard }), false);
  }
  for (const control of ['input', 'select', 'textarea', '[contenteditable]', '[aria-haspopup]']) {
    const target = { closest: selector => selector.split(', ').includes(control) ? target : null };
    assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true, target }), false, control);
  }
  app.usagePresented.value = true;
  assert.equal(pressSearchShortcut(app, 'f', { metaKey: true }), false);
  assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true }), false);
  app.usagePresented.value = false;
  for (const overlay of ['dialog[open]', '.composer-popover', '.inline-candidates']) {
    app.document.querySelector = selector => selector.split(', ').includes(overlay) ? {} : null;
    assert.equal(pressSearchShortcut(app, 'f', { ctrlKey: true }), false, overlay);
    assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true }), false, overlay);
  }
});

test('普通网页保留原生查找，网页和桌面的 Ctrl 或 ⌘ K 仍切换全局搜索', t => {
  const app = fixture(t, assert.fail);
  app.navigatorPanel.value = { find: assert.fail };
  assert.equal(pressSearchShortcut(app, 'f', { ctrlKey: true }), false);
  assert.equal(pressSearchShortcut(app, 'F', { metaKey: true }), false);
  assert.equal(pressSearchShortcut(app, 'ArrowDown', { altKey: true }), false);
  for (const desktop of [false, true]) {
    app.props.desktopWorkspace = desktop;
    app.document.querySelector = () => null;
    assert.equal(pressSearchShortcut(app, 'k', { ctrlKey: true }), true);
    assert.equal(app.searchOpen.value, true);
    assert.equal(pressSearchShortcut(app, 'k', { ctrlKey: true, repeat: true }), true);
    assert.equal(app.searchOpen.value, true);
    app.document.querySelector = selector => selector.includes('global-search-title') ? null : {};
    assert.equal(pressSearchShortcut(app, 'K', { metaKey: true }), true);
    assert.equal(app.searchOpen.value, false);
    app.document.querySelector = () => ({});
    assert.equal(pressSearchShortcut(app, 'k', { ctrlKey: true }), true);
    assert.equal(app.searchOpen.value, false);
  }
});

function searchDuringReadingRetry(t) {
  const app = fixture(t, assert.fail);
  const item = { id: 'body', type: 'agentMessage', text: '原聊天预览', detailsAvailable: true,
    deferredText: { version: 'v1', length: 10000, tail: '尾段' }, detailVersion: 'v1' };
  app.turns.value = [{ id: 'turn-1', status: 'completed', items: [item] }, ...turns(2, 10)];
  app.locateMessage('turn-5', 'turn-5-row');
  app.returnToReading();
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
  app.toggleSearch();
  app.search.value = '聊天';
  return { app, item };
}

test('正文等待期间重开正在退出的搜索，取消后仍能在原聊天重试', async t => {
  const { app, item } = searchDuringReadingRetry(t);
  const origin = app.returnPlace.value;
  app.selectSearchThread({ id: 'discarded', title: '原选择' });
  app.toggleSearch();
  app.closeSearch();
  app.scrollBottom();
  app.finishSearchClose();
  app.detailReady.add(JSON.stringify(['child', item.id]));
  assert.equal(app.selectedId.value, 'child');
  assert.equal(app.returnPlace.value, origin);
  app.returnToReading();
  await nextTick();
  assert.equal(app.scroller.value.scrollTop, 0);
  assert.equal(app.restoreCalls.length, 1);
  assert.equal(app.notice.value, '');
});

for (const [action, navigate] of [
  ['直接选择', app => app.selectSearchThread({ id: 'other', title: '新聊天' })],
  ['重开后换选', app => {
    app.selectSearchThread({ id: 'discarded', title: '原选择' });
    app.toggleSearch();
    app.selectSearchThread({ id: 'other', title: '新聊天' });
  }],
  ['取消后再次进入搜索', app => {
    app.closeSearch();
    app.finishSearchClose();
    app.toggleSearch();
    assert.equal(app.search.value, '');
    app.search.value = '新聊天';
    app.selectSearchThread({ id: 'other', title: '新聊天' });
  }],
  ['通知替换搜索结果', app => {
    app.selectSearchThread({ id: 'discarded', title: '原选择' });
    app.openNotifiedThread('other');
    assert.equal(app.returnToSearch.value, false);
  }],
  ['直接取消后通知替换待执行的历史导航', app => {
    app.closeSearch();
    void app.activateConversation('parent', 'project', saved());
    app.openNotifiedThread('other');
  }],
]) {
  test(`正文等待期间${action}，只进入新聊天一次并保留独立定位和短屏上翻`, async t => {
    const { app, item } = searchDuringReadingRetry(t);
    const list = app.scroller.value;
    const origin = app.returnPlace.value;
    const selected = [];
    t.after(watch(app.selectedId, id => selected.push(id), { flush: 'sync' }));
    navigate(app);
    assert.deepEqual(selected, [], '面板释放焦点前不切换聊天');
    assert.equal(app.returnPlace.value, origin);
    assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
    app.scrollBottom();
    app.finishSearchClose();
    app.detailReady.add(JSON.stringify(['child', item.id]));
    assert.deepEqual(selected, ['other']);
    assert.equal(app.returnPlace.value, undefined);
    assert.equal(app.notice.value, '');
    app.turns.value = [{ id: 'turn-1', status: 'completed', items: [{ ...item, text: '新聊天预览' }] }, ...turns(2, 10)];
    list.scrollTop = list.scrollHeight - list.clientHeight;
    app.onScroll();
    app.beginReadingScroll({ deltaY: -200 });
    list.scrollTop = 0;
    app.onScroll();
    app.locateMessage('turn-6', 'turn-6-row');
    app.returnToReading();
    await nextTick();
    assert.equal(app.restoreCalls.length, 0);
    assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
    assert.equal(app.returnPlace.value.rowId, 'body');
    app.scrollBottom();
    app.beginReadingScroll({ deltaY: -80 });
    list.clientHeight = 260;
    list.clientWidth = 720;
    list.scrollTop -= 80;
    const readingTop = list.scrollTop;
    app.onScroll();
    await nextTick();
    assert.equal(list.scrollTop, readingTop);
    assert.equal(app.restoreCalls.length, 0);
    assert.equal(app.turns.value[0].items[0].text, '新聊天预览');
    app.detailReady.add(JSON.stringify(['other', item.id]));
    app.returnToReading();
    app.returnToReading();
    await nextTick();
    assert.equal(list.scrollTop, 0);
    assert.equal(app.restoreCalls.length, 1);
    assert.deepEqual(selected, ['other']);
    assert.equal(app.notice.value, '');
    assert.equal(app.returnPlace.value, undefined);
  });
}

test('浏览器历史替换未打开的搜索结果，只恢复目标正文，回列表不重开旧搜索', async t => {
  const { app } = searchDuringReadingRetry(t);
  app.selectSearchThread({ id: 'discarded', title: '原选择' });
  const readingPlace = { turnId: 'turn-4', rowId: 'turn-4-row', turnOffset: -20, rowOffset: -20, width: 390 };
  await app.activateConversation('parent', 'project', { ...saved(), turns: turns(1, 10), readingPlace });
  assert.equal(app.selectedId.value, 'child');
  app.scrollBottom();
  app.finishSearchClose();
  await nextTick();
  assert.equal(app.selectedId.value, 'parent');
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '');
  assert.equal(app.scroller.value.scrollTop, 740);
  assert.equal(app.readingTurn.value, 'turn-4');
  assert.equal(app.restoreCalls.length, 1);
  await app.activateConversation('', 'project');
  assert.equal(app.searchOpen.value, false);
});

for (const { label, desktop = false, moveFocus = false } of [
  { label: '手机保留关键词且不主动弹键盘，取消后回焦搜索入口' },
  { label: '手机取消搜索退场时主动移焦，关闭后不回抢焦点', moveFocus: true },
  { label: '桌面关闭搜索并清空查询', desktop: true },
]) {
  test(`搜索结果实际打开后返回列表，${label}`, async t => {
    const app = fixture(t, assert.fail);
    app.props.desktopWorkspace = desktop;
    app.openProjects();
    app.toggleSearch();
    app.search.value = '目标';
    app.selectSearchThread({ id: 'other', title: '目标聊天' });
    app.finishSearchClose();
    await nextTick();
    assert.equal(app.selectedId.value, 'other');
    await app.activateConversation('', 'project');
    assert.equal(app.searchOpen.value, !desktop);
    assert.equal(app.search.value, desktop ? '' : '目标');
    if (desktop) return;
    assert.equal(app.searchAutofocus.value, false);

    const toggle = new app.HTMLButtonElement();
    app.searchToggle.value = toggle;
    app.document.activeElement = app.document.body;
    app.closeSearch();
    await nextTick();
    assert.equal(toggle.focus.mock.callCount(), 0, '退场结束前不提前回焦');
    const other = { closest: () => null };
    if (moveFocus) app.document.activeElement = other;
    app.finishSearchClose();
    await nextTick();
    assert.deepEqual(toggle.focus.mock.calls.map(call => call.arguments), moveFocus ? [] : [[{ preventScroll: true }]]);
    if (moveFocus) assert.equal(app.document.activeElement, other);
  });
}

test('取消搜索保留用量，退场中收到原聊天通知先暂停，重开搜索不撤销通知', async t => {
  const app = fixture(t, assert.fail);
  app.openUsage(true);
  const states = [];
  t.after(watch([app.view, app.usagePaused], state => states.push(state), { immediate: true }));
  app.toggleSearch();
  app.closeSearch();
  await nextTick();
  assert.deepEqual(states, [['usage', false]]);

  app.openNotifiedThread('child');
  await nextTick();
  assert.deepEqual(states.at(-1), ['usage', true]);
  app.toggleSearch();
  await nextTick();
  app.closeSearch();
  app.finishSearchClose();
  await nextTick();
  assert.equal(app.selectedId.value, 'child');
  assert.deepEqual(states, [['usage', false], ['usage', true], ['chat', false]]);
  app.openUsage(true);
  await nextTick();
  assert.deepEqual(states.at(-1), ['usage', false]);
});

test('桌面用量点选后重开搜索恢复查询，历史跳转接管后等退场再切聊', async t => {
  const app = fixture(t, assert.fail);
  app.props.desktopWorkspace = true;
  app.openUsage();
  app.toggleSearch();
  app.selectSearchThread({ id: 'discarded', title: '原选择' });
  assert.equal(app.usagePaused.value, true);
  app.toggleSearch();
  assert.equal(app.usagePaused.value, false);
  await app.activateConversation('parent', 'project');
  assert.equal(app.usagePaused.value, true);
  assert.equal(app.selectedId.value, 'child');
  app.finishSearchClose();
  await nextTick();
  assert.equal(app.selectedId.value, 'parent');
  assert.equal(app.view.value, 'chat');
});

test('搜索退场期间退出登录，面板卸载后新会话的通知无需等待旧关闭回调', async t => {
  const app = fixture(t, assert.fail);
  app.toggleSearch();
  app.closeSearch();
  app.openNotifiedThread('discarded');
  assert.equal(app.selectedId.value, 'child');
  app.authenticated.value = false;
  await nextTick();
  app.toggleSearch();
  assert.equal(app.searchOpen.value, false, '登录页面没有可接收关闭回调的搜索面板');
  app.authenticated.value = true;
  await nextTick();
  app.openNotifiedThread('other');
  assert.equal(app.selectedId.value, 'other');
});

test('重开搜索再关闭时保留搜索结果以外的聊天导航', async t => {
  const app = fixture(t, assert.fail);
  app.toggleSearch();
  await app.activateConversation('parent', 'project', saved());
  app.toggleSearch();
  app.closeSearch();
  app.finishSearchClose();
  await nextTick();
  assert.equal(app.selectedId.value, 'parent');
  assert.equal(app.scroller.value.scrollTop, saved().scrollTop);
});

for (const [action, newerNotice] of [['回到最新消息', ''], ['回到最新消息', '已发送委派请求'], ['切换聊天', '']]) {
  test(`正文等待期间${action}，${newerNotice ? '保留新的委派通知' : '清除过期提示'}`, async t => {
    const app = fixture(t, () => assert.fail('放弃阅读定位不应发请求'));
    const origin = { id: 'turn-1', status: 'completed', items: [{ id: 'body', type: 'agentMessage', text: '原正文' }] };
    app.turns.value = [origin, ...turns(2, 8)];
    app.locateMessage('turn-4', 'turn-4-row');
    app.turns.value = [{ ...origin, itemsPartial: true, items: [] }, ...turns(2, 8)];
    app.returnToReading();
    app.scrollBottom();
    await nextTick();
    assert.equal(app.returnPlace.value.rowId, 'body', '自动排版不能取消回到刚才');
    assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');

    if (newerNotice) app.notice.value = newerNotice;
    if (action === '切换聊天') {
      await app.activateConversation('other', 'project');
      assert.equal(app.selectedId.value, 'other');
    } else {
      app.jumpToLatest({ type: 'click' });
      assert.equal(app.stickToBottom.value, true);
    }
    assert.equal(app.returnPlace.value, undefined);
    assert.equal(app.readingTurn.value, '');
    assert.equal(app.notice.value, newerNotice);
  });
}

for (const followLatest of [false, true]) {
  test(`列表按历史记录重进同一聊天，${followLatest ? '恢复跟随' : '恢复原行'}且保留当前补页`, async t => {
    const result = deferred();
    const app = fixture(t, () => result.promise);
    await app.activateConversation('parent', 'project', {
      ...saved(), turns: turns(5, 14), historyCursor: 'before-5', scrollTop: 581,
    });
    const list = app.scroller.value;
    if (followLatest) list.scrollTop = list.scrollHeight - list.clientHeight;
    app.onScroll();
    const frame = app.capture();

    // 先停在自动预读范围外，下面再用更新后的游标发起在途补页。
    list.scrollTop = followLatest ? list.clientHeight + 1 : list.scrollHeight - list.clientHeight;
    app.onScroll();
    const current = turns(3, 16);
    app.turns.value = current;
    app.historyCursor.value = 'before-3';
    await app.activateConversation('parent', 'project', frame);
    assert.equal(app.stickToBottom.value, !followLatest, '聊天内重选不套用历史位置');

    const loading = app.loadOlder();
    app.openProjects();
    await app.activateConversation('parent', 'project', frame);
    assert.equal(app.turns.value, current);
    assert.equal(app.historyCursor.value, 'before-3');
    assert.equal(app.loadingHistory.value, true);
    assert.equal(app.stickToBottom.value, followLatest);
    assert.equal(app.newOutput.value, !followLatest);
    app.scrollBottom();
    await nextTick();
    assert.equal(list.scrollTop, followLatest ? list.scrollHeight : 581 + 2 * 240);
    assert.equal(app.readingTurn.value, followLatest ? '' : 'turn-7');

    result.resolve(page(1, 2, null));
    await loading;
    await nextTick();
    assert.equal(app.historyCursor.value, null);
    assert.equal(list.scrollTop, followLatest ? list.scrollHeight : 581 + 4 * 240);
  });
}

test('列表重进同一聊天时首次恢复不因同尺寸已恢复锚点跳过', async t => {
  const app = fixture(t, () => assert.fail('恢复阅读位置不应发请求'));
  app.turns.value = turns(1, 8);
  app.scroller.value.scrollTop = 480;
  app.onScroll();
  app.openProjects();
  const frame = app.capture();
  app.restoreHistoryAnchor();
  const before = app.restoreCalls.length;
  await app.activateConversation('child', 'project', frame);
  assert.equal(app.restoreCalls.length, before + 1);
});

test('旧 activity/images 分组行优先回退，冒号 ID 与普通缺行仍保留未就绪状态', t => {
  const app = fixture(t, () => assert.fail('分组回退不应发请求'));
  const item = { id: 'item:with:colon', type: 'commandExecution', text: '已渲染命令' };
  app.turns.value = [{ id: 'turn-1', status: 'completed', itemsPartial: true, items: [item] }, ...turns(2, 3)];
  const place = { turnId: 'turn-1', turnOffset: 0, rowOffset: 0, width: 390 };
  const turn = app.findHistoryTurn(app.scroller.value, place.turnId);
  const findTurn = trackArrayMethod(t, app.turns.value, 'find');
  const findItem = trackArrayMethod(t, app.turns.value[0].items, 'find');
  assert.deepEqual(app.resolveReadingPlace(turn, place), { turn, row: null });
  assert.equal(findTurn.mock.callCount(), 0, '只定位已挂载的轮次时不扫描历史');
  for (const prefix of ['activity:', 'images:']) {
    const groupedPlace = { ...place, rowId: prefix + item.id };
    assert.equal(app.resolveReadingPlace(turn, groupedPlace).row.dataset.historyRow, groupedPlace.rowId, '当前分组行已有已渲染正文');
    findItem.mock.resetCalls();
    app.missingRows.add(groupedPlace.rowId);
    assert.deepEqual(app.resolveReadingPlace(turn, groupedPlace), { turn, row: null }, '旧分组行不受 itemsPartial 阻塞');
    app.returnPlace.value = groupedPlace;
    app.returnToReading();
    assert.equal(findItem.mock.callCount(), 0, '旧分组行已消失时无需扫描条目');
    assert.equal(app.returnPlace.value, undefined);
    assert.equal(app.notice.value, '');
    app.missingRows.delete(groupedPlace.rowId);
  }

  const ordinaryPlace = { ...place, rowId: item.id };
  app.missingRows.add(item.id);
  app.returnPlace.value = ordinaryPlace;
  assert.equal(app.resolveReadingPlace(turn, ordinaryPlace), 'pending', '普通行缺失且条目仍可能在部分快照中');
  app.returnToReading();
  assert.equal(app.returnPlace.value, ordinaryPlace);
  assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
  app.turns.value[0].itemsPartial = false;
  app.returnPlace.value = ordinaryPlace;
  assert.deepEqual(app.resolveReadingPlace(turn, ordinaryPlace), { turn, row: null }, '完整快照中的卸载普通行应回退到幸存轮次');
  app.returnToReading();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '');
});

test('补页失败仍保留部分轮次的返回记录，完整轮次只剩隐藏内容时才放弃定位', async t => {
  const older = deferred();
  const app = fixture(t, () => older.promise);
  const original = { id: 'turn-1', status: 'completed', items: [{ id: 'body', type: 'agentMessage', text: '原正文' }] };
  app.turns.value = [original, ...turns(2, 8)];
  app.historyCursor.value = 'before-1';
  app.locateMessage('turn-5', 'turn-5-row');
  const place = app.returnPlace.value;
  const list = app.scroller.value;
  const findTurn = list.querySelector.bind(list);
  list.querySelector = selector => selector === '[data-history-turn="turn-1"]' ? null : findTurn(selector);
  const hidden = { ...original, items: [
    { id: 'internal', type: 'reasoning' }, { id: 'steered', type: 'steered' },
    { id: 'blank', type: 'agentMessage', text: '  ' },
    { id: 'partial', type: 'agentMessage', text: '::browser-complete{title="' },
  ] };
  const loading = app.loadOlder();
  app.turns.value = [hidden, ...turns(2, 8)];
  app.returnToReading();
  assert.equal(app.returnPlace.value, place);
  older.reject(new Error('历史读取失败'));
  await loading;
  const visible = { ...original, items: [...hidden.items, ...original.items, {
    id: 'tail', type: 'agentMessage',
    get text() { assert.fail('确认有可见正文后无需再读后续回复'); },
  }] };
  for (const turn of [visible, { ...hidden, itemsPartial: true }, { ...hidden, status: 'inProgress' },
    { ...hidden, plan: { steps: [{ step: '整理', status: 'completed' }] } }]) {
    app.turns.value = [turn, ...turns(2, 8)];
    app.returnToReading();
    assert.equal(app.returnPlace.value, place);
    assert.equal(app.notice.value, '正文仍在加载，请稍后重试。');
  }
  app.turns.value = [hidden, ...turns(2, 8)];
  app.returnToReading();
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '原位置已变化，请重新定位。');
  assert.equal(app.restoreCalls.length, 0);
  assert.equal(app.historyError.value, '历史读取失败');
  assert.equal(app.historyCursor.value, 'before-1');
});

test('目标条目稳定移除后回到幸存轮次，重复恢复不再次定位同一尺寸内容', async t => {
  const app = fixture(t, () => assert.fail('稳定移除只使用当前正文'));
  app.turns.value = [{ id: 'turn-1', status: 'completed', items: [{ id: 'item-1', type: 'commandExecution' }] }, ...turns(2, 3)];
  const list = app.scroller.value;
  app.onScroll();
  app.locateMessage('turn-1', 'item-1');
  app.missingRows.add('item-1');
  app.turns.value[0].items = [];
  const queryTurn = t.mock.method(list, 'querySelector');
  app.returnToReading();
  assert.equal(queryTurn.mock.callCount(), 1, '回到刚才时直接沿用仍在的轮次');
  assert.equal(app.returnPlace.value, undefined);
  assert.equal(app.notice.value, '');

  app.openProjects();
  const frame = {
    threadId: 'child', projectId: 'project', thread: null, turns: turns(1, 2), historyCursor: null,
    scrollTop: 20, readingPlace: { turnId: 'turn-1', turnOffset: 0, rowOffset: 0, width: 390 }, stickToBottom: false, newOutput: true,
  };
  const before = app.restoreCalls.length;
  await app.activateConversation('child', 'project', frame);
  list.scrollTop = 0;
  const after = app.restoreCalls.length;
  assert.equal(after, before + 1, '稳定移除后的首次恢复应只调用一次定位');
  app.restoreHistoryAnchor();
  app.restoreHistoryAnchor();
  assert.equal(app.restoreCalls.length, after, '同一尺寸和内容不重复执行阅读定位');
});

test('流式重排定位复用已有索引，仍等待当前详情，重复条目按首个匹配定位', t => {
  const app = fixture(t, assert.fail);
  let reads = 0;
  const history = Array.from({ length: 1000 }, (_, i) => ({ get id() { reads++; return 'old-' + i; }, items: [] }));
  const items = Array.from({ length: 1000 }, (_, i) => ({ get id() { reads++; return 'item-' + i; }, type: 'commandExecution' }));
  const body = { id: 'body', type: 'agentMessage', text: '预览', detailsAvailable: true, deferredBody: true };
  const tail = { id: 'tail', type: 'agentMessage', text: '' };
  const append = { connection: 'live', textAppends: [{ turnId: 'active', itemId: tail.id, offset: 0, text: '新回复' }] };
  const active = { id: 'active', status: 'inProgress', items: [...items, body, tail] };
  app.turns.value = mergeStreamUpdate([...history, active], append);
  const row = {};
  const turn = { querySelector: () => row };
  const place = { turnId: 'active', rowId: 'body' };
  reads = 0;
  assert.equal(app.resolveReadingPlace(turn, place), 'pending');
  app.detailReady.add(JSON.stringify([app.selectedId.value, body.id]));
  assert.deepEqual(app.resolveReadingPlace(turn, place), { turn, row });
  assert.equal(reads, 0, '排版前后都不应再扫描旧轮次和旧条目');

  app.detailReady.clear();
  app.turns.value = mergeStreamUpdate([{ ...active, items: [body, { ...body, deferredBody: false }, tail] }], append);
  assert.equal(app.resolveReadingPlace(turn, place), 'pending', '同 ID 后一项不能掩盖首项仍在等详情');
});

test('已恢复的正文在同尺寸排版帧只核对轮次节点，重排时仍重新定位', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  const history = turns(1, 8);
  const items = history[2].items;
  items.push({ id: 'body', type: 'agentMessage', text: '正文' });
  app.turns.value = history;
  list.scrollTop = 480;
  app.captureHistoryAnchor();
  const turn = app.findHistoryTurn(list, 'turn-3');
  const findTurn = trackArrayMethod(t, history, 'find');
  const findItem = trackArrayMethod(t, items, 'find');
  const findRow = t.mock.method(turn, 'querySelector');
  const queryTurn = t.mock.fn(selector => selector === '[data-history-turn="turn-3"]' ? turn : null);
  list.querySelector = queryTurn;
  app.restoreHistoryAnchor();
  assert.equal(app.restoreCalls.length, 1, '首次定位不能跳过');
  const lookups = () => [findTurn, findItem, findRow].map(fn => fn.mock.callCount());
  const initial = lookups();
  assert.deepEqual(initial, [1, 1, 1], '首次恢复只查一次轮次数据、条目和行节点');
  assert.equal(queryTurn.mock.callCount(), 1, '滚动复用判定时找到的轮次节点');

  queryTurn.mock.resetCalls();
  app.onViewportResize(true);
  app.scrollBottom();
  await nextTick();
  assert.equal(queryTurn.mock.callCount(), 2, '正文宽度未变，视口回调和合并后的排版帧各核对一次轮次节点');
  assert.deepEqual(lookups(), initial, '直接恢复及后续帧都不重复查轮次数据、条目和行节点');
  assert.equal(app.restoreCalls.length, 1);

  queryTurn.mock.resetCalls();
  list.clientWidth = 320;
  app.onViewportResize(true);
  assert.equal(app.historyLayoutWidth.value, 320);
  assert.equal(app.restoreCalls.length, 2, '正文变宽或变窄时在视口回调内立即恢复');
  assert.equal(app.restoreCalls[1][1].rowId, 'body');
  const resized = lookups();
  assert.deepEqual(resized, [2, 2, 2], '重排重新查找一次当前节点');
  assert.equal(queryTurn.mock.callCount(), 1, '重排时只查一次轮次节点');
  await nextTick();
  assert.deepEqual(lookups(), resized, '重排后的下一帧沿用刚恢复的位置');
  assert.equal(app.restoreCalls.length, 2);
});

function replaceReadingTurnWhileLoading(app) {
  app.turns.value = turns(1, 8);
  app.scroller.value.scrollTop = 480;
  app.captureHistoryAnchor();
  app.restoreHistoryAnchor();
  app.historyCursor.value = 'before';
  const loading = app.loadOlder();
  app.turns.value = turns(4, 11);
  return loading;
}

for (const found of [false, true]) {
  test(`同高度替换整轮后保留补页中的锚点，末页${found ? '补回目标时立即定位' : '确认缺失时按当前可见位置阅读'}`, async t => {
    const older = deferred();
    const app = fixture(t, () => older.promise);
    const list = app.scroller.value;
    const loading = replaceReadingTurnWhileLoading(app);
    const findTurn = trackArrayMethod(t, app.turns.value, 'find');
    app.restoreHistoryAnchor();
    assert.equal(app.currentReadingPlace().turnId, 'turn-3');
    assert.equal(findTurn.mock.callCount(), 0, '补页时缺少节点不扫描整段未齐的历史');

    older.resolve({ thread: app.selectedThread.value, turns: found ? turns(3, 3) : [], nextCursor: null });
    await loading;
    assert.equal(app.historyError.value, '');
    assert.equal(app.historyCursor.value, null);
    assert.equal(app.loadingHistory.value, false);
    assert.equal(app.currentReadingPlace().turnId, found ? 'turn-3' : 'turn-6', '末页排版后不依赖下一次滚动或新输出');
    assert.equal(list.scrollTop, found ? 0 : 480);
    assert.equal(app.restoreCalls.length, found ? 2 : 1);
  });
}

test('原轮次缺失时主动上翻，失败后重试补回原轮次也只对齐新位置', async t => {
  const older = deferred();
  const requests = [];
  const app = fixture(t, url => {
    requests.push(url);
    return requests.length === 1 ? older.promise : { thread: app.selectedThread.value, turns: turns(3, 3), nextCursor: null };
  });
  const list = app.scroller.value;
  const loading = replaceReadingTurnWhileLoading(app);
  app.scrollBottom();
  await nextTick();
  assert.equal(app.currentReadingPlace().turnId, 'turn-3');
  app.beginReadingScroll({ deltaY: -240 });
  list.scrollTop = 240;
  app.onScroll();
  older.reject(new Error('历史读取失败'));
  await loading;
  assert.equal(app.historyError.value, '历史读取失败');
  assert.equal(app.historyCursor.value, 'before');
  assert.equal(app.currentReadingPlace().turnId, 'turn-5');
  assert.equal(app.restoreCalls.length, 1);

  await app.loadOlder();
  assert.equal(requests.length, 2);
  assert.equal(requests[1], requests[0]);
  assert.equal(app.historyError.value, '');
  assert.equal(app.historyCursor.value, null);
  assert.equal(app.currentReadingPlace().turnId, 'turn-5');
  assert.equal(list.scrollTop, 480, '前面补入一轮后第五轮仍在视口顶部');
  assert.deepEqual(app.restoreCalls.map(([, place]) => place.turnId), ['turn-3', 'turn-5']);
});

for (const delegate of [false, true]) for (const outcome of ['已接受', '缺少记录', '读取失败']) {
  const expected = outcome === '已接受' ? '只清理未改图片' : '保留全部图片并阻止重发';
  test(`${delegate ? '排队委派' : '普通发送'}核对期间重标原图并新增图片，${outcome}时${expected}`, async t => {
    const lookup = deferred();
    t.after(() => lookup.resolve({ operations: [], results: [] }));
    const app = fixture(t, () => { throw new Error('回执丢失'); }, undefined, () => lookup.promise);
    app.draftImages.value = [
      { id: 'first', url: '/api/images/first', notes: [{ x: 10, y: 20, text: '原标注' }] },
      { id: 'second', url: '/api/images/second' },
    ];
    if (delegate) {
      app.capabilities.value.delegation = true;
      app.openDelegation();
    }
    const pending = delegate ? app.delegate({ prompt: delegationPrompt('核对图片'), mode: 'queue' }) : app.send();
    await settled();
    const { calls } = app.submissions;
    const submitted = calls[0].body;
    assert.deepEqual(submitted.images, ['first', 'second']);
    assert.match(submitted.prompt, /原标注$/);
    assert.equal(app.sending.value, false);
    if (delegate) app.closeDelegation();
    app.draftImages.value[0].notes = [{ x: 30, y: 40, text: '新标注' }];
    app.markDraftEdited();
    app.draftImages.value.push({ id: 'third', url: '/api/images/third' });
    app.error.value = '保留聊天中已有的错误';
    let prevented = false;
    app.onKeydown({ key: 'Enter', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.error.value, '保留聊天中已有的错误');
    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET']);
    assert.equal(calls[1].url, '/api/operations?ids=' + submitted.requestId);
    if (outcome === '读取失败') lookup.reject(new Error('核对失败'));
    else if (outcome === '缺少记录') lookup.resolve(emptyOperations(calls[1].url));
    else lookup.resolve({ operations: [], results: [{
      id: submitted.requestId, target: 'child', kind: 'message', phase: 'accepted',
      receipt: delegate ? { status: 'queued' } : undefined,
    }] });
    await pending;
    if (outcome === '已接受') {
      assert.deepEqual(app.draftImages.value.map(image => image.id), ['first', 'third']);
    } else {
      if (outcome === '读取失败') assert.equal(app.submissions.operationsReady.value, false);
      else assert.equal(app.currentOperation.value.id, submitted.requestId);
      assert.equal(app.composerAction.value.disabled, true);
      await app.send();
      assert.deepEqual(app.draftImages.value.map(image => image.id), ['first', 'second', 'third']);
    }
    assert.equal(app.draftImages.value[0].notes[0].text, '新标注');
    assert.equal(app.draft.value, '未发送的草稿');
    assert.equal(calls.length, 2);
  });
}

test('明确未投递后移除首图并重标第二张，手动重试按剩余图片重新编号', async t => {
  const replies = [
    Response.json({ message: '未送达', outcome: 'not-dispatched' }, { status: 409 }),
    { queued: false },
  ];
  const app = fixture(t, () => replies.shift());
  app.draft.value = '请核对';
  app.draftImages.value = [
    { id: 'first', url: '/api/images/first', notes: [{ x: 1, y: 2, text: '移除这张' }] },
    { id: 'second', url: '/api/images/second', notes: [{ x: 3, y: 4, text: '旧短评' }] },
  ];
  await app.send();
  const { calls, notDispatched } = app.submissions;
  assert.equal(notDispatched.has('child'), true);
  assert.deepEqual(app.draftImages.value.map(image => image.id), ['first', 'second']);
  assert.deepEqual(calls[0].body.images, ['first', 'second']);
  assert.match(calls[0].body.prompt, /图片 2 标注 1（距左 3%，距顶 4%）旧短评$/);

  app.attachments.clear('child', ['first']);
  app.draftImages.value[0].notes = [{ x: 20, y: 30, text: '新短评' }];
  app.markDraftEdited();
  assert.deepEqual(calls.map(call => call.method), ['POST', 'GET']);
  await app.send();
  assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'POST']);
  assert.notEqual(calls[2].body.requestId, calls[0].body.requestId);
  assert.deepEqual(calls[2].body.images, ['second']);
  assert.equal(calls[2].body.prompt, '请核对\n\n图片 1 标注 1（距左 20%，距顶 30%）新短评');
  assert.deepEqual(app.draftImages.value, []);
  assert.equal(app.draft.value, '');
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

test('查找到正文底部时排版不重复显示回最新，后续内容超出视口才显示', async t => {
  const app = fixture(t, assert.fail);
  const list = app.scroller.value;
  app.turns.value = turns(1, 20);
  list.scrollTop = 820;
  app.onScroll();
  // 最后一轮和命中行上方的留白刚好占满视口。
  list.clientHeight = 240 + 58;
  app.locateMessage('turn-20', 'turn-20-row');
  const place = app.returnPlace.value;
  assert.equal(list.scrollTop, list.scrollHeight - list.clientHeight);
  assert.equal(app.newOutput.value, false);
  app.scrollBottom();
  await nextTick();
  assert.equal(app.newOutput.value, false);
  assert.equal(app.stickToBottom.value, false);

  list.clientHeight -= 80;
  app.onViewportResize(false);
  await nextTick();
  assert.equal(app.newOutput.value, true);
  list.clientHeight += 80;
  app.onViewportResize(false);
  await nextTick();
  assert.equal(app.newOutput.value, false);
  assert.equal(app.returnPlace.value, place);

  const top = list.scrollTop;
  app.chatPane.value = { clientHeight: 480, style: { setProperty() {} } };
  app.chatTopbar.value = { getBoundingClientRect: () => ({ height: 62 }) };
  const region = { getBoundingClientRect: () => ({ height: 480 - 62 - list.clientHeight }) };
  app.composerRegion.value = region;
  await settled();
  list.clientHeight -= 240;
  region.resize();
  await settled();
  assert.equal(app.latestInHeader.value, true);
  assert.equal(app.newOutput.value, true, '只有输入区增高时也要提供回最新入口');
  list.clientHeight += 240;
  region.resize();
  await settled();
  assert.equal(app.latestInHeader.value, false);
  assert.equal(app.newOutput.value, false);
  assert.equal(list.scrollTop, top);
  assert.equal(app.returnPlace.value, place);

  app.turns.value = [...app.turns.value, ...turns(21, 21)];
  app.scrollBottom();
  await nextTick();
  assert.equal(app.newOutput.value, true);
  assert.equal(app.readingTurn.value, 'turn-20');
  app.returnToReading();
  assert.equal(list.scrollTop, 820);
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

function jumpDuringLayout(t, event) {
  const app = fixture(t, assert.fail);
  app.turns.value = turns(1, 20);
  app.scroller.value.scrollTop = 800;
  app.onScroll();
  app.onViewportResize(false);
  app.jumpToLatest(event);
  assert.equal(app.stickToBottom.value, true);
  return app;
}

test('排版与回最新共用一帧，帧前再次上翻保留新的阅读位置', async t => {
  const app = jumpDuringLayout(t, { type: 'click' });
  const list = app.scroller.value;
  const height = list.clientHeight;
  const readHeight = t.mock.fn(() => height);
  Object.defineProperty(list, 'clientHeight', { get: readHeight });
  app.beginReadingScroll({ deltaY: -80 });
  list.scrollTop -= 80;
  await nextTick();
  assert.equal(list.scrollTop, 720);
  assert.equal(app.stickToBottom.value, false);
  assert.equal(app.newOutput.value, true);
  assert.equal(readHeight.mock.callCount(), 1, '同一帧上翻只测量一次可见高度');
  app.jumpToLatest({ type: 'click' });
  await nextTick();
  assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(app.newOutput.value, false);
  assert.equal(readHeight.mock.callCount(), 1, '主动回最新后没有新的上翻，不检测旧位置');
});

test('回最新后连续上翻，停下才记录最后读到的轮次，旋转后对齐该行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = jumpDuringLayout(t, { type: 'pointerup', pointerType: 'touch', isPrimary: true });
  const list = app.scroller.value;
  app.beginReadingScroll({ type: 'touchmove' });
  list.scrollTop -= 60;
  await nextTick();
  assert.equal(list.scrollTop, 740);
  t.mock.timers.tick(40);
  list.scrollTop -= 240;
  app.onScroll();
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, '', '第一次上翻的计时已取消');
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, 'turn-3');

  list.clientWidth = 720;
  list.scrollTop = 450;
  app.onViewportResize(true);
  await nextTick();
  assert.equal(list.scrollTop, 500);
  assert.equal(app.restoreCalls.length, 1);
  assert.equal(app.restoreCalls[0][1].rowId, 'turn-3-row');
  assert.equal(app.stickToBottom.value, false);
});

function pendingReadingCapture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = fixture(t, assert.fail);
  app.turns.value = turns(1, 12);
  app.scroller.value.scrollTop = 740;
  app.onScroll();
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, '');
  return app;
}

for (const found of [true, false]) {
  test(`停滚采集前重新定位，${found ? '保留命中行和先前读处' : '未命中仍记录当前读处'}`, t => {
    const app = pendingReadingCapture(t);
    const list = app.scroller.value;
    app.locateMessage('turn-8', found ? 'turn-8-row' : 'missing');
    t.mock.timers.tick(40);
    assert.equal(app.readingTurn.value, found ? 'turn-8' : 'turn-4');
    assert.equal(list.scrollTop, found ? 7 * 240 - 58 : 740);
    assert.equal(app.returnPlace.value?.rowId, found ? 'turn-4-row' : undefined);
    if (found) {
      app.returnToReading();
      assert.equal(list.scrollTop, 740);
      assert.equal(app.readingTurn.value, 'turn-4');
    }
  });
}

test('停滚采集前回最新，旧读处不再出现，后续输出继续跟随', async t => {
  const app = pendingReadingCapture(t);
  const list = app.scroller.value;
  app.jumpToLatest({ type: 'click' });
  await nextTick();
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, '');
  assert.equal(list.scrollTop, list.scrollHeight);
  app.turns.value = turns(1, 13);
  app.scrollBottom();
  await nextTick();
  assert.equal(list.scrollTop, list.scrollHeight);
  assert.equal(app.newOutput.value, false);
});

test('已有停滚记录时再次上翻并立即离开，重进恢复离开前的行，回最新后不再带回旧行', async t => {
  const app = pendingReadingCapture(t);
  const list = app.scroller.value;
  for (const turn of app.turns.value) turn.items.push({ id: turn.id + '-row', type: 'agentMessage', text: turn.id });
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, 'turn-4');

  // 只收到新的 scroll，还没等到第二次停滚采集就回到列表。
  list.scrollTop = 500;
  app.onScroll();
  app.openProjects();
  list.scrollTop = 0;
  list.clientWidth = 320;
  t.mock.timers.tick(80);
  const frame = app.capture();
  assert.equal(frame.readingPlace.rowId, 'turn-3-row');
  assert.equal(frame.readingPlace.rowOffset, -20);
  assert.equal(frame.readingPlace.width, 390, '隐藏后不按新宽度重新采集');
  await app.activateConversation(frame.threadId, frame.projectId, frame);
  assert.equal(app.readingTurn.value, 'turn-3');
  assert.equal(list.scrollTop, 500);
  assert.equal(app.newOutput.value, true);

  app.jumpToLatest({ type: 'click' });
  await nextTick();
  app.openProjects();
  const latest = app.capture();
  assert.equal(latest.readingPlace, undefined);
  assert.equal(latest.stickToBottom, true);
  assert.equal(latest.newOutput, false);
});

test('停滚采集前切换聊天，旧计时不能提前记录新聊天的正文', async t => {
  const app = pendingReadingCapture(t);
  const list = app.scroller.value;
  const frame = { ...saved(), turns: turns(1, 12, 'parent-') };
  await app.activateConversation('parent', 'project', frame);
  t.mock.timers.tick(40);
  assert.equal(app.readingTurn.value, '');
  assert.equal(list.scrollTop, frame.scrollTop);

  list.scrollTop = 300;
  app.onScroll();
  t.mock.timers.tick(80);
  assert.equal(app.readingTurn.value, 'parent-2');
});

for (const moved of [true, false]) {
  test(`回最新的首帧在后台挂起，恢复时${moved ? '保留切后台前的上翻' : '触摸未移动正文仍跟随'}`, async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const app = jumpDuringLayout(t, { type: 'click' });
    app.document.addEventListener('visibilitychange', app.onPageVisibility);
    const list = app.scroller.value;
    app.beginReadingScroll({ type: 'touchmove' });
    if (moved) list.scrollTop -= 80;
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
    // 后台没有执行排版帧，回前台后才收到首次滚动回调。
    now = 1000;
    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    await nextTick();
    assert.equal(list.scrollTop, moved ? 720 : list.scrollHeight);
    assert.equal(app.stickToBottom.value, !moved);
    assert.equal(app.newOutput.value, moved);
  });
}

test('回最新落位后，旧触摸不把正文收短再追加误认为主动上翻', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const app = jumpDuringLayout(t, { type: 'click' });
  const list = app.scroller.value;
  await nextTick();
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.onScroll();
  app.beginReadingScroll({ type: 'touchmove' });
  now = 1000;
  // 浏览器先将位置限制到收短后的底部，同一帧又有正文追加，手指没有上翻。
  app.turns.value = turns(1, 18);
  list.scrollTop = list.scrollHeight - list.clientHeight;
  app.scrollBottom();
  app.turns.value = [...app.turns.value, ...turns(19, 19)];
  app.scrollBottom();
  await nextTick();
  assert.equal(app.stickToBottom.value, true);
  assert.equal(app.newOutput.value, false);
  assert.equal(list.scrollTop, list.scrollHeight);
});

for (const action of ['继续跟随', '再次上翻', '切换聊天']) {
  test(`回最新与排版共用的滚动帧在后台执行，回前台时${action}`, async t => {
    const app = jumpDuringLayout(t, { type: 'pointerup', pointerType: 'touch', isPrimary: true });
    app.document.addEventListener('visibilitychange', app.onPageVisibility);
    const list = app.scroller.value;
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
    await nextTick();
    assert.equal(list.scrollTop, 800);
    assert.equal(app.newOutput.value, true);

    let expectedTop = list.scrollHeight;
    if (action === '切换聊天') {
      app.selectedId.value = 'other';
      app.turns.value = turns(1, 10, 'other-');
      list.scrollTop = 0;
      expectedTop = 0;
    }
    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    if (action === '再次上翻') {
      app.beginReadingScroll({ key: 'PageUp' });
      list.scrollTop -= list.clientHeight;
      expectedTop = 200;
    }
    await nextTick();
    assert.equal(list.scrollTop, expectedTop);
    assert.equal(app.stickToBottom.value, action !== '再次上翻');
    assert.equal(app.newOutput.value, action === '再次上翻');
  });
}

test('跟随帧和滚动事件各读取一次正文高度，视口缩短时沿用浏览器实际落点', async t => {
  const app = fixture(t, assert.fail);
  app.turns.value = turns(1, 12);
  const list = app.scroller.value;
  const contentHeight = () => app.turns.value.length * 240;
  const readHeight = t.mock.fn(contentHeight);
  let top = 0;
  Object.defineProperties(list, {
    scrollHeight: { get: readHeight },
    scrollTop: {
      get: () => top,
      set: value => { top = Math.min(value, contentHeight() - list.clientHeight); },
    },
  });
  app.jumpToLatest({ type: 'click' });
  await nextTick();
  assert.equal(top, 2280);
  assert.equal(readHeight.mock.callCount(), 1);

  list.clientHeight -= 100;
  app.onScroll();
  assert.equal(app.stickToBottom.value, true);
  assert.equal(readHeight.mock.callCount(), 2);
  app.turns.value = turns(1, 13);
  app.scrollBottom();
  app.scrollBottom();
  await nextTick();
  assert.equal(top, 2620);
  assert.equal(readHeight.mock.callCount(), 3);
  app.onScroll();
  assert.equal(readHeight.mock.callCount(), 4);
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
  'onNavigationScroll', 'onNavigationScrollEnd', 'shouldRestoreChatScroll', 'measureNavigation', 'alignNavigation',
  'onViewportResize', 'resizeComposer', 'finishUsageExit', 'onNavigationPointerDown',
]);
const navigationDeclarations = new Set([
  'view', 'navigationStart', 'chatStart', 'usageStart', 'navigationTarget', 'pendingListFocus', 'navigationTimer', 'navigationTouching', 'catalogScope',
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

test('用量返回聊天时横向滚动被打断，恢复到聊天并结束退场', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const hasEndEvent of [true, false]) {
    const app = navigationFixture({ initialView: 'chat', scrollLeft: 780 });
    app.usagePresented.value = true;
    app.usageReturnToChat.value = true;
    app.alignNavigation(true);
    app.shell.value.scrollLeft = 540;
    app.onNavigationScroll();
    if (hasEndEvent) app.onNavigationScrollEnd();
    t.mock.timers.tick(500);
    assert.equal(app.shell.value.scrollLeft, 390);
    app.onNavigationScrollEnd();
    assert.equal(app.usagePresented.value, false);
    assert.equal(app.view.value, 'chat');
  }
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

test('打开用量时忽略前一段滚动的结束事件，手势仍可中断进入动画', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = navigationFixture({ initialView: 'usage' });
  app.alignNavigation(true);
  app.shell.value.scrollLeft = 0;
  app.onNavigationScroll();
  t.mock.timers.tick(500);
  assert.equal(app.shell.value.scrollLeft, 0, '从列表进入用量时不触发聊天页的滚动补偿');
  app.onNavigationScrollEnd();
  assert.equal(app.shell.value.scrollLeft, 0, '迟到的结束事件不抢回滚动位置');
  assert.equal(app.view.value, 'usage');
  assert.deepEqual(app.calls, []);
  app.onNavigationPointerDown({ pointerType: 'touch' });
  app.onNavigationScrollEnd();
  assert.equal(app.view.value, 'projects');
  assert.deepEqual(app.calls, ['close-usage']);
});

test('正文加载到当前可见聊天后才标记已读，后台和切换后的旧快照不消费未读', async t => {
  const app = fixture(t, () => assert.fail('已读使用独立的管理边界'));
  const marks = app.markThreadRead.mock;
  const value = { thread: { id: 'child', title: '未读聊天', isUnread: true }, turns: [], connection: 'live', capabilities: { threadReadState: true } };
  app.applySnapshot(structuredClone(value));
  assert.equal(marks.callCount(), 0, '等待正文提交到页面');
  await settled();
  assert.deepEqual(marks.calls.map(call => call.arguments[0].id), ['child']);
  assert.equal(app.selectedThread.value.isUnread, false);
  app.document.hidden = true;
  app.applySnapshot(structuredClone(value));
  await settled();
  assert.equal(marks.callCount(), 1);
  app.document.hidden = false;
  app.managementOpen.value = true;
  app.applySnapshot(structuredClone(value));
  await settled();
  assert.equal(marks.callCount(), 1, '管理面板中标未读时不自动消费');
  app.managementOpen.value = false;
  app.applySnapshot(structuredClone(value));
  app.selectedId.value = 'other';
  await settled();
  assert.equal(marks.callCount(), 1);
});

for (const failed of [false, true]) {
  test(`A 自动已读发出后切到 B，A 迟到${failed ? '失败' : '成功'}不干扰 B 的提示和在途标记`, async t => {
    const app = fixture(t, assert.fail);
    const previous = deferred();
    const current = deferred();
    const marks = app.markThreadRead.mock;
    const child = { id: 'child', title: '聊天 A', isUnread: true };
    const parent = { id: 'parent', title: '聊天 B', isUnread: true };
    app.threads.value = [child, parent];
    const live = { connection: 'live', turns: [], capabilities: { threadReadState: true } };
    marks.mockImplementationOnce(() => previous.promise);
    app.applySnapshot({ ...live, thread: child });
    await nextTick();
    assert.equal(marks.callCount(), 1, '切换前 A 已发出自动已读');

    await app.activateConversation('parent', 'project');
    marks.mockImplementationOnce(() => current.promise);
    app.applySnapshot({ ...live, thread: parent });
    await nextTick();
    assert.deepEqual(marks.calls.map(call => call.arguments[0].id), ['child', 'parent']);
    app.notice.value = 'B 的提示';
    if (failed) previous.reject(new Error('A 同步失败'));
    else previous.resolve();
    await settled();
    assert.equal(app.notice.value, 'B 的提示');
    assert.equal(app.selectedThread.value.id, 'parent');
    assert.equal(app.selectedThread.value.isUnread, true);
    assert.deepEqual(app.threads.value.map(thread => thread.isUnread), [failed, true]);

    app.applySnapshot({ ...live, thread: parent });
    await settled();
    assert.equal(marks.callCount(), 2, 'A 返回后 B 的在途标记仍应阻止重复调用');
    current.resolve();
    await settled();
    assert.equal(app.selectedThread.value.isUnread, false);
    assert.deepEqual(app.threads.value.map(thread => thread.isUnread), [failed, false]);
  });
}

for (const automaticLast of [false, true]) {
  test(`同一聊天先自动已读再主动标未读，${automaticLast ? '旧自动回执最后到达时目录又变为已读' : '主动标未读回执最后到达时目录保留未读'}`, async t => {
    const app = fixture(t, assert.fail);
    const automatic = deferred();
    const marks = app.markThreadRead.mock;
    marks.mockImplementationOnce(() => automatic.promise);
    const refresh = t.mock.method(app.normalCatalog, 'refresh');
    const thread = { id: 'child', title: '原聊天', isUnread: true };
    app.threads.value = [thread];
    app.searchCatalog.threads.value = [{ ...thread }];
    app.applySnapshot({ thread, connection: 'live', turns: [], capabilities: { native: true, threadReadState: true } });
    await nextTick();
    assert.deepEqual(marks.calls.map(call => call.arguments[0].id), ['child']);

    app.openManagement();
    await nextTick();
    const threadId = app.managementThread.value.id;
    assert.equal(threadId, 'child');
    if (!automaticLast) {
      automatic.resolve();
      await settled();
      assert.equal(app.threads.value[0].isUnread, false);
    }

    // 面板成功后先关闭再通知主页面，隔离两笔回执，不注入后续目录快照。
    app.closeManagement();
    app.managedThread({ threadId, read: false });
    await nextTick();
    assert.equal(app.view.value, 'projects');
    assert.equal(app.threads.value[0].isUnread, true);
    if (automaticLast) {
      automatic.resolve();
      await settled();
    }
    assert.equal(app.selectedId.value, '');
    assert.equal(app.selectedThread.value, null);
    assert.equal(app.threads.value[0].isUnread, !automaticLast);
    assert.equal(app.searchCatalog.threads.value[0].isUnread, !automaticLast);
    assert.deepEqual(refresh.mock.calls.map(call => call.arguments), [[true]]);
    assert.equal(marks.callCount(), 1);
  });
}

test('同一未读聊天的快照与增量共用在途标记，失败后重开可重新标记', async t => {
  const app = fixture(t, assert.fail);
  const pending = deferred();
  const marks = app.markThreadRead.mock;
  marks.mockImplementationOnce(() => pending.promise);
  const thread = { id: 'child', title: '未读聊天', isUnread: true };
  const live = { thread, connection: 'live', turns: [], capabilities: { threadReadState: true } };
  const update = { thread, connection: 'live', turns: [{ id: 'turn-1', status: 'inProgress', itemOrder: [] }], updates: [] };
  app.threads.value = [thread];
  app.applySnapshot(live);
  app.applyUpdate(update);
  assert.equal(marks.callCount(), 0);
  await nextTick();
  assert.equal(marks.callCount(), 1);
  app.applyUpdate({ ...update, turns: [{ id: 'turn-1', status: 'completed', itemOrder: [] }] });
  await settled();
  assert.equal(app.turns.value[0].status, 'completed');
  assert.equal(marks.callCount(), 1);
  pending.reject(new Error('同步失败'));
  await settled();
  assert.match(app.notice.value, /未读标记暂未同步/);
  assert.equal(app.selectedThread.value.isUnread, true);
  assert.equal(app.threads.value[0].isUnread, true);
  assert.equal(marks.callCount(), 1);

  app.openProjects();
  await nextTick();
  app.openThread(thread);
  await nextTick();
  assert.equal(marks.callCount(), 1);
  app.applyUpdate({ ...update, turns: [{ id: 'turn-2', status: 'inProgress', itemOrder: [] }] });
  await settled();
  assert.deepEqual(marks.calls.map(call => call.arguments[0].id), ['child', 'child']);
  assert.equal(app.selectedThread.value.isUnread, false);
  assert.equal(app.threads.value[0].isUnread, false);
});

test('自动已读失败后从列表重开只收到 ready 时仍未读，切换聊天再返回的首份实时快照触发重试', async t => {
  const { app, sources, live } = conversationStreamFixture(t);
  const snapshot = live('child', '未读正文');
  snapshot.checkpoint = 'epoch:1:unread';
  snapshot.thread.isUnread = true;
  snapshot.capabilities.threadReadState = true;
  snapshot.interactions = [];
  app.threads.value = [snapshot.thread];
  const marks = app.markThreadRead.mock;
  marks.mockImplementationOnce(async () => { throw new Error('同步失败'); });
  sources[0].emit('snapshot', snapshot);
  await settled();
  assert.equal(marks.callCount(), 1);
  assert.match(app.notice.value, /重新打开聊天后重试/);

  app.openProjects();
  await nextTick();
  assert.ok(sources[0].closed);
  app.openThread(app.threads.value[0]);
  await settled();
  assert.deepEqual(app.stream.resumptions, ['child']);
  assert.equal(sources.length, 2);
  const query = new URLSearchParams(sources[1].url.split('?')[1]);
  assert.equal(query.get('scope'), 'thread');
  assert.equal(query.get('threadId'), 'child');
  assert.equal(query.get('checkpoint'), snapshot.checkpoint);
  assert.equal(app.streamStatus.value, 'connecting');
  sources[1].emit('ready', { connection: 'live', checkpoint: snapshot.checkpoint, syncError: null });
  await settled();
  assert.equal(app.streamStatus.value, 'connected');
  assert.equal(marks.callCount(), 1, '当前仅收到 ready 时，提示中的重试没有发生');
  assert.equal(app.selectedThread.value.isUnread, true);
  assert.equal(app.threads.value[0].isUnread, true);

  app.openProjects();
  await nextTick();
  app.openThread({ id: 'parent', title: '父对话' });
  await nextTick();
  assert.match(sources[2].url, /^\/api\/threads\/parent\/events\?/);
  sources[2].emit('snapshot', live('parent', '另一份正文'));
  app.openProjects();
  await nextTick();
  app.openThread(app.threads.value[0]);
  await settled();
  assert.equal(sources.length, 4);
  assert.match(sources[3].url, /^\/api\/threads\/child\/events\?/);
  assert.ok(!sources[3].url.includes('checkpoint='));
  assert.equal(marks.callCount(), 1);
  sources[3].emit('snapshot', snapshot);
  await settled();
  assert.deepEqual(marks.calls.map(call => call.arguments[0].id), ['child', 'child']);
  assert.equal(app.selectedThread.value.isUnread, false);
  assert.equal(app.threads.value[0].isUnread, false);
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
