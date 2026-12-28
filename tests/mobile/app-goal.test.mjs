import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { computed, effectScope, reactive, ref, nextTick, watch } from 'vue';
import { ApiError, request, threadUrl } from '../../apps/mobile/src/api.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useImageAttachments } from '../../apps/mobile/src/features/composer/useImageAttachments.ts';
import { goalStatusLabels, matchesGoal, useGoalDrafts } from '../../apps/mobile/src/features/goals/goals.ts';
import { goal, goalPanelFixture, settled } from '../fixtures/goal-panel.mjs';
import { emptyOperations, submissionFixture } from '../fixtures/submission.mjs';

const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['createGoal', 'changeMode', 'stopTurn', 'delegate', 'openDelegation', 'openGoal', 'openContext', 'captureContextSelection', 'finishContextClose', 'openDesktop', 'onComposerInput', 'submissionReason']);
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.has(node.name?.text))
  .map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, { desktopWorkspace = false, coarse = true } = {}) {
  const state = {
    capabilities: ref({}), operationsReady: ref(true), error: ref(''), notice: ref(''),
    draft: ref('保留目标和草稿'), selectedId: ref('chat'), streamStatus: ref('connected'),
    selectedThread: ref({ id: 'chat', goal: { objective: '进行中的目标', status: 'active' }, model: 'fixture-model', mode: 'plan' }),
    turns: ref([{ id: 'turn', status: 'inProgress' }]), stopping: ref(false),
    goalOpen: ref(false), contextOpen: ref(false), contextSearchFirst: ref(true), delegationOpen: ref(false),
    canRestorePanelFocus: t.mock.fn(() => true), restoreComposerFocus: t.mock.fn(),
    sending: ref(false), resuming: ref(false), imagesUploading: ref(false), imageErrors: ref(false), composerMenu: ref(false),
    draftText: ref(''), composer: ref(null), composerPlus: ref(null), voice: { clear() {}, busy: ref(false) },
    shortcuts: { input: t.mock.fn(), dismiss: t.mock.fn() },
    newChat: ref(false), draftKey: ref('chat'), hasMessage: ref(true), resumableTurn: ref(),
    draftImages: ref([]), firstTurnPending: ref(false), delegationError: ref(''), delegationUnavailable: ref('当前连接暂不支持委派，草稿已保留。'),
    request: t.mock.fn(() => assert.fail('关闭的控制入口不能发出请求')),
    sendMessage: t.mock.fn(() => assert.fail('关闭的委派入口不能发送消息')),
  };
  const submissions = submissionFixture(t, () => assert.fail('关闭的控制入口不能发出请求'));
  submissions.operationsReady.value = true;
  const bindings = { ...state, contextCaret: undefined, submissions, nextTick, props: { desktopWorkspace }, matchMedia: () => ({ matches: coarse }),
    threadUrl, runningTurn: ref(state.turns.value[0]),
    attachments: { clear: () => assert.fail('不能清空附件') } };
  return { ...state, ...new Function(...Object.keys(bindings), compiled + '\nreturn { ' + [...methods].join(', ') + ' };')(...Object.values(bindings)) };
}

test('新目标直接拒绝，既不创建聊天也不绑定目标，保留原草稿', async t => {
  const f = fixture(t);
  await assert.rejects(f.createGoal({ objective: '新的目标', tokenBudget: 6400 }), /请在官方 Codex/);
  assert.equal(f.draft.value, '保留目标和草稿');
  assert.equal(f.selectedId.value, 'chat');
});

test('触屏上下文菜单先点选已有候选，键入 @、仅支持查询或桌面入口先搜索', async t => {
  const mobile = fixture(t);
  let plusFocused = 0;
  mobile.composerPlus.value = { focus() { plusFocused++; } };
  mobile.capabilities.value = { contextReferences: true, contextPlugins: true };
  mobile.openContext();
  assert.equal(mobile.contextOpen.value, true);
  assert.equal(mobile.contextSearchFirst.value, false);
  assert.equal(plusFocused, 1);
  let editorSynced = 0;
  mobile.composer.value = { selectionStart: () => 1, sync: () => { editorSynced++; } };
  mobile.onComposerInput('@', { data: '@', isComposing: false });
  assert.equal(mobile.contextSearchFirst.value, true);
  assert.equal(mobile.draftText.value, '');
  await nextTick();
  assert.equal(editorSynced, 1);

  mobile.capabilities.value = { contextReferences: true };
  mobile.openContext();
  assert.equal(mobile.contextSearchFirst.value, true);
  for (const input of [{ desktopWorkspace: true }, { coarse: false }]) {
    const desktop = fixture(t, input);
    desktop.capabilities.value = { contextReferences: true, contextPlugins: true };
    desktop.openContext();
    assert.equal(desktop.contextSearchFirst.value, true);
  }
});

test('普通网页只在键入 @ 时定位上下文，桌面仅在正文含触发符时按当前光标更新候选', async t => {
  const web = fixture(t, { coarse: false });
  const prefix = '多行草稿\n'.repeat(500);
  web.capabilities.value = { contextReferences: true };
  const selectionStart = t.mock.fn(() => prefix.length + 1);
  const setCaret = t.mock.fn();
  web.composer.value = { selectionStart, setCaret, sync() {} };
  for (const event of [{ data: '@', isComposing: true }, { data: null }, { data: '字' }]) {
    web.onComposerInput(prefix + (event.data ?? '') + '后文', event);
  }
  assert.equal(selectionStart.mock.callCount(), 0);
  assert.equal(web.contextOpen.value, false);
  const saved = [];
  const stop = watch(web.draftText, value => saved.push(value), { flush: 'sync' });
  web.onComposerInput(prefix + '@后文', { data: '@' });
  stop();
  assert.deepEqual(saved, [prefix + '后文']);
  await nextTick();
  assert.equal(selectionStart.mock.callCount(), 1);
  assert.equal(web.draftText.value, prefix + '后文');
  assert.equal(web.contextOpen.value, true);
  assert.equal(setCaret.mock.callCount(), 0);
  web.contextOpen.value = false;
  web.finishContextClose();
  assert.equal(web.restoreComposerFocus.mock.callCount(), 1);
  assert.deepEqual(setCaret.mock.calls.map(call => call.arguments), [[prefix.length]]);
  selectionStart.mock.mockImplementation(() => prefix.length + 2);
  web.onComposerInput(prefix + 'a@example.test', { data: '@' });
  assert.equal(web.contextOpen.value, false);
  assert.equal(web.draftText.value, prefix + 'a@example.test');

  const desktop = fixture(t, { desktopWorkspace: true });
  desktop.capabilities.value = { contextReferences: true };
  desktop.composer.value = { selectionStart: () => 1 };
  desktop.onComposerInput('@ 后文', { data: '@' });
  assert.equal(desktop.draftText.value, '@ 后文');
  desktop.composer.value = { selectionStart: () => 2 };
  desktop.onComposerInput('@文 后文', { data: '文' });
  assert.equal(desktop.draftText.value, '@文 后文');
  assert.equal(desktop.contextOpen.value, false);
  const caret = t.mock.fn(() => prefix.length + 3);
  desktop.composer.value = { selectionStart: caret };
  desktop.composerMenu.value = true;
  for (const [body, data] of [[prefix + '文 后文', null], [prefix + '文字 后文', '字'], ['', null]]) {
    desktop.onComposerInput(body, { data });
    assert.equal(desktop.draftText.value, body);
  }
  assert.equal(desktop.composerMenu.value, false);
  assert.equal(caret.mock.callCount(), 0);
  assert.equal(desktop.shortcuts.dismiss.mock.callCount(), 3);
  desktop.onComposerInput(prefix + '/pl 后文', { data: 'l' });
  assert.equal(caret.mock.callCount(), 1);
  assert.deepEqual(desktop.shortcuts.input.mock.calls.map(call => call.arguments), [[1], [2], [prefix.length + 3]]);
});

test('句中 @ 选择期间切换草稿、改写正文或移焦后不恢复旧插入点', async t => {
  for (const change of ['切换草稿', '改写正文', '移焦']) {
    const mobile = fixture(t);
    mobile.capabilities.value = { contextReferences: true };
    const setCaret = t.mock.fn();
    mobile.composer.value = { selectionStart: () => 4, setCaret, sync() {} };
    mobile.onComposerInput('对比 @后文', { data: '@' });
    await nextTick();
    assert.equal(mobile.contextOpen.value, true);
    if (change === '切换草稿') mobile.draftKey.value = 'other';
    if (change === '改写正文') mobile.draftText.value = '新的正文';
    if (change === '移焦') mobile.canRestorePanelFocus.mock.mockImplementation(() => false);
    mobile.contextOpen.value = false;
    mobile.finishContextClose();
    assert.equal(mobile.restoreComposerFocus.mock.callCount(), 0, change);
    assert.equal(setCaret.mock.callCount(), 0, change);
  }
});

test('加号上下文关闭后恢复原选区，主动移焦时保留新焦点', async t => {
  const restored = t.mock.fn();
  const setCaret = t.mock.fn();
  const f = fixture(t);
  f.capabilities.value = { contextReferences: true, contextPlugins: true };
  f.composer.value = { captureFocus: () => restored, selectionStart: () => 3, setCaret };
  f.openContext();
  assert.equal(f.contextSearchFirst.value, false);
  f.contextOpen.value = false;
  f.finishContextClose();
  assert.equal(restored.mock.callCount(), 1, '折叠光标或正反选区沿用编辑器快照恢复');
  assert.equal(setCaret.mock.callCount(), 0, '已有选区不改成新的折叠光标');

  const moved = fixture(t);
  const movedRestore = t.mock.fn();
  moved.capabilities.value = { contextReferences: true, contextPlugins: true };
  moved.composer.value = { captureFocus: () => movedRestore, selectionStart: () => 3, setCaret: t.mock.fn() };
  moved.openContext();
  moved.canRestorePanelFocus.mock.mockImplementation(() => false);
  moved.contextOpen.value = false;
  moved.finishContextClose();
  assert.equal(movedRestore.mock.callCount(), 0, '主动移焦后不抢回正文选区');
});

test('/context 关闭后使用消费命令后的正文偏移，引用前缀不计入落点', async t => {
  const f = fixture(t);
  const setCaret = t.mock.fn();
  f.capabilities.value = { contextReferences: true };
  f.composer.value = { selectionStart: () => 5, setCaret };
  f.openContext(true);
  await nextTick();
  f.contextOpen.value = false;
  f.finishContextClose();
  assert.equal(f.restoreComposerFocus.mock.callCount(), 1);
  assert.deepEqual(setCaret.mock.calls.map(call => call.arguments), [[5]]);
});

test('执行和规划切换不再清除已有目标或修改设置', async t => {
  for (const mode of ['default', 'plan']) {
    const f = fixture(t);
    const before = JSON.parse(JSON.stringify(f.selectedThread.value));
    await f.changeMode(mode);
    assert.deepEqual(f.selectedThread.value, before);
    assert.match(f.error.value, /官方 Codex/);
  }
});

test('即使残留实时连接状态，停止、委派、目标和工具入口也无副作用', async t => {
  const f = fixture(t);
  await f.stopTurn();
  await f.delegate({ prompt: '不要发送', mode: 'now' });
  f.openDelegation(); f.openGoal(); f.openContext();
  await f.openDesktop();
  f.onComposerInput('@', { data: '@', isComposing: false });
  assert.equal(f.request.mock.callCount(), 0);
  assert.equal(f.sendMessage.mock.callCount(), 0);
  assert.equal(f.goalOpen.value, false);
  assert.equal(f.contextOpen.value, false);
  assert.equal(f.delegationOpen.value, false);
  assert.equal(f.draft.value, '保留目标和草稿');
  assert.equal(f.draftText.value, '@');
  assert.equal(f.turns.value[0].status, 'inProgress');
});

function goalCreationFixture(t, respond, { storage = new Map(), pending = [], operations = emptyOperations } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'sessionStorage', previous) : delete globalThis.sessionStorage);
  const goalDrafts = useGoalDrafts('test-desktop');
  const submissions = submissionFixture(t, call => {
    if (call.url.startsWith('/api/operations')) return operations(call.url);
    if (call.url === '/api/goal-service') return { ready: true };
    return respond(call);
  }, pending);
  submissions.operationsReady.value = true;
  const { scope, recoveredCreations, calls } = submissions;
  const selectedId = ref('');
  const selectedThread = ref(null);
  const newChat = ref(true);
  const drafts = reactive({ 'new:project': '原草稿' });
  const clear = t.mock.fn();
  const createdThread = scope.run(() => useCreatedThread(submissions, () => selectedId.value, () => true, () => true));
  const bindings = {
    watch, recoveredCreations, submissions, request, threadUrl, createdThread, matchesGoal, goalDrafts, goalStatusLabels,
    capabilities: ref({ goals: true }), selectedThread, newChat, selectedId, computed,
    drafts, draftEdits: new Map(), composeDraftContext, splitDraftContext,
    shortcuts: { consume: () => false }, closeContext() {},
    modelSelection: ref({}), modelDrafts: {}, creationSource: ref('source'), selectedProjectId: ref('project'),
    attachments: { readyImages: () => [], clear },
    normalProjectId: ref('project'), archivedCatalog: ref(false), returnToSearch: ref(false), search: ref(''),
    firstTurnPending: createdThread.firstTurnPending, refreshCatalog() {},
    projects: ref([{ projectId: 'project' }]), updateCatalogThread: t.mock.fn(),
    openThread(thread) { newChat.value = false; selectedId.value = thread.id; selectedThread.value = thread; },
  };
  const functions = ['createGoal', 'captureDraft', 'clearSubmittedDraft', 'submitNewChat', 'applyGoal', 'syncGoalSummary', 'markDraftEdited',
    'restoreCreation', 'insertContext', 'updateThread', 'threadProjectId'];
  const fields = ['draftKey', 'draft', 'draftParts', 'draftText', 'goalSummary'];
  const source = ast.statements.filter(node => ts.isFunctionDeclaration(node) && functions.includes(node.name?.text)
    || ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => fields.includes(entry.name.getText(ast)))
    || ts.isExpressionStatement(node) && node.getText(ast).startsWith('watch(recoveredCreations,'))
    .map(node => node.getText(ast)).join('\n');
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const app = scope.run(() => new Function(...Object.keys(bindings),
    code + ';return { createGoal, applyGoal, syncGoalSummary, draft, draftKey, draftText, insertContext, goalSummary, restoreCreation, markDraftEdited };')(...Object.values(bindings)));
  return { ...app, scope, attachments: bindings.attachments, loadOperations: submissions.loadOperations,
    newChat, selectedId, selectedThread, selectedProjectId: bindings.selectedProjectId, updateCatalogThread: bindings.updateCatalogThread,
    drafts, clear, calls, goalDrafts, createdThread, recoveredCreations, storage };
}

test('创建目标聊天的回执晚于离开面板，仍按请求绑定草稿，不跳转或写入目标', async t => {
  const sent = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const f = goalCreationFixture(t, call => {
    sent.resolve(call);
    return receipt.promise;
  });
  const input = { objective: '保留在原聊天', tokenBudget: 9000 };
  const controller = new AbortController();
  const onCreated = t.mock.fn();
  const saving = f.createGoal(input, onCreated, controller.signal);
  const post = await Promise.race([sent.promise, saving]);
  assert.equal(post.method, 'POST');
  assert.equal(post.url, '/api/threads');
  const saved = { requestId: post.body.requestId, input };
  assert.deepEqual(useGoalDrafts('test-desktop').entries, { 'new:project': saved });

  f.newChat.value = false;
  f.selectedId.value = 'other';
  controller.abort();
  receipt.resolve({ threadId: 'created', firstTurnAccepted: false });
  await assert.rejects(saving, { name: 'AbortError' });
  assert.equal(f.selectedId.value, 'other');
  assert.equal(onCreated.mock.callCount(), 0);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, { created: saved });
  assert.equal(f.recoveredCreations.value[0].receipt.threadId, 'created');

  f.selectedId.value = '';
  f.newChat.value = true;
  await assert.rejects(f.createGoal(input, onCreated, new AbortController().signal), /聊天已创建，请先查看原聊天/);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, { created: saved });
  assert.equal(f.drafts['new:project'], '原草稿');
  assert.equal(f.clear.mock.callCount(), 0);
  assert.equal(f.calls.length, 1);
});

for (const readback of [false, true]) test(readback
  ? '目标写入失败后同文重编项目草稿，重新确认目标时保留新稿'
  : '目标草稿保存失败不创建，重试只创建一次，首轮确认且目标成功才清稿', async t => {
  const patchStarted = Promise.withResolvers();
  const patchResult = Promise.withResolvers();
  const { createGoal, applyGoal, draft, newChat, drafts, clear, calls, goalDrafts, createdThread, storage } = goalCreationFixture(t, call => {
    if (call.method === 'POST') return { threadId: 'created', firstTurnAccepted: false };
    patchStarted.resolve(call);
    return patchResult.promise;
  });
  const signal = new AbortController().signal;
  const created = Promise.withResolvers();
  if (!readback) {
    const blocked = t.mock.method(sessionStorage, 'setItem', () => { throw new Error('存储空间不足'); });
    await assert.rejects(createGoal({ objective: '初稿' }, created.resolve, signal), /无法保存目标草稿，聊天尚未创建/);
    assert.ok(calls.every(call => call.method === 'GET'));
    assert.equal(storage.size, 0);
    assert.equal(drafts['new:project'], '原草稿');
    assert.equal(clear.mock.callCount(), 0);
    assert.deepEqual(goalDrafts.entries, {});
    blocked.mock.restore();
  }

  const input = { objective: '修订后的目标', tokenBudget: 7000 };
  const saving = createGoal(input, created.resolve, signal);
  assert.equal(await Promise.race([created.promise, saving]), 'created');
  const writes = () => calls.filter(call => call.method !== 'GET');
  assert.deepEqual(writes().map(call => [call.method, call.url]), [['POST', '/api/threads']]);
  assert.equal(createdThread.firstTurnPending.value, true);
  assert.equal(drafts['new:project'], '原草稿');
  assert.equal(goalDrafts.entries['new:project'], undefined);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, { created: { requestId: writes()[0].body.requestId, input } });

  createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  const patch = await Promise.race([patchStarted.promise, saving]);
  assert.deepEqual(patch, { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } });
  assert.equal(drafts['new:project'], '原草稿');
  assert.equal(clear.mock.callCount(), 0);
  const goal = { threadId: 'created', ...patch.body };
  if (readback) {
    patchResult.reject(new Error('目标写入未确认'));
    await assert.rejects(saving, /目标写入未确认/);
    assert.equal(clear.mock.callCount(), 0);
    assert.deepEqual(useGoalDrafts('test-desktop').entries.created.input, input);
    newChat.value = true;
    draft.value = '';
    assert.equal(drafts['new:project'], '');
    draft.value = '原草稿';
    newChat.value = false;
    // 模拟重开目标面板读到匹配目标后发出的 changed。
    applyGoal({ threadId: 'created', goal });
    assert.equal(drafts['new:project'], '原草稿');
  } else {
    patchResult.resolve({ goal });
    await saving;
    assert.equal(drafts['new:project'], '');
  }
  assert.equal(writes().length, 2);
  assert.equal(writes().filter(call => call.method === 'POST').length, 1);
  assert.equal(clear.mock.callCount(), 1);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
});

test('目标草稿绑定和完成的持久化失败保持键与存储一致，不提前清稿', t => {
  const f = goalCreationFixture(t, () => ({ threadId: 'unused', firstTurnAccepted: false }));
  const input = { objective: '待绑定目标' };
  const clear = t.mock.fn();
  f.goalDrafts.save('new:project', 'request-id', input, clear);
  const saved = f.storage.get('test-desktop');
  let blocked = true;
  const setItem = sessionStorage.setItem;
  t.mock.method(sessionStorage, 'setItem', (key, value) => {
    if (blocked) throw new Error('存储空间不足');
    return setItem(key, value);
  });

  assert.equal(f.goalDrafts.bind('new:project', 'request-id', 'created'), false);
  assert.equal(f.goalDrafts.entries['new:project']?.requestId, 'request-id');
  assert.equal(f.goalDrafts.entries.created, undefined);
  assert.equal(f.storage.get('test-desktop'), saved);
  assert.equal(f.goalDrafts.finish('new:project'), false);
  assert.equal(f.goalDrafts.entries['new:project']?.requestId, 'request-id');
  assert.equal(clear.mock.callCount(), 0);

  blocked = false;
  assert.equal(f.goalDrafts.bind('new:project', 'request-id', 'created'), true);
  assert.equal(f.goalDrafts.entries['new:project'], undefined);
  assert.equal(f.goalDrafts.entries.created?.requestId, 'request-id');
  const bound = f.storage.get('test-desktop');
  assert.deepEqual(JSON.parse(bound), { created: { requestId: 'request-id', input } });

  blocked = true;
  assert.equal(f.goalDrafts.finish('created'), false);
  assert.equal(f.goalDrafts.entries.created?.requestId, 'request-id');
  assert.equal(f.storage.get('test-desktop'), bound);
  assert.equal(clear.mock.callCount(), 0);

  blocked = false;
  assert.equal(f.goalDrafts.finish('created'), true);
  assert.deepEqual(f.goalDrafts.entries, {});
  assert.deepEqual(JSON.parse(f.storage.get('test-desktop')), {});
  assert.equal(clear.mock.callCount(), 1);
});

function openGoalPanel(t, f, respond = (url, options) => request(url, options)) {
  return goalPanelFixture(t, respond, {
    draftKey: f.draftKey, threadId: f.selectedId, createGoal: f.createGoal, waitingForTurn: f.createdThread.firstTurnPending,
    goal: computed(() => f.selectedThread.value?.goal), completedGoal: computed(() => f.selectedThread.value?.completedGoal),
    // 面板打开时，initial-objective 和输入框都读取页面的 draftParts.text。
    initialObjective: f.draftText, pendingGoal: computed(() => f.goalDrafts.entries[f.draftKey.value]?.input),
  }, { changed: f.applyGoal, 'status-changed': f.syncGoalSummary });
}

for (const { scenario, ending, pending, pauseConfirmed } of [
  { scenario: '暂停后已继续' },
  { scenario: '进度先到后暂停', pauseConfirmed: true },
  { scenario: '结束后已开始新目标', ending: true },
  { scenario: '新目标与待确认草稿同文', ending: true, pending: true },
]) {
  test(scenario + '，迟到回执不覆盖摘要或提前消费清稿回调', async t => {
    const f = goalCreationFixture(t, () => assert.fail('不应创建聊天'));
    f.restoreCreation({ target: 'new:project', receipt: { threadId: 'chat' } });
    const current = goal();
    const nextGoal = goal('active', { objective: '另一个目标', createdAt: 300, updatedAt: 301 });
    const pushed = ending && !pending ? nextGoal : goal('active', { tokensUsed: 1500 });
    const paused = goal('paused', { tokensUsed: 1500 });
    const confirmed = ending ? nextGoal : pauseConfirmed ? paused : pushed;
    f.selectedThread.value.goal = current;
    if (pending) {
      f.goalDrafts.save('new:project', 'pending', { objective: nextGoal.objective, tokenBudget: nextGoal.tokenBudget }, f.clear);
      f.goalDrafts.bind('new:project', 'pending', 'chat');
    }
    const receipt = Promise.withResolvers();
    const check = Promise.withResolvers();
    const panel = openGoalPanel(t, f, (_url, options, count) => {
      if (count === 1) return { goal: current };
      return options.method ? receipt.promise : check.promise;
    });
    await settled();
    const action = ending ? panel.app.endGoal() : panel.app.setStatus('paused');
    f.selectedThread.value.goal = pushed;
    await settled();
    receipt.resolve({ goal: ending ? null : paused });
    await settled();
    assert.deepEqual(panel.events, []);
    assert.deepEqual(panel.app.shownGoal.value, pushed);
    assert.equal(f.goalSummary.value.objective, pushed.objective);
    assert.match(f.goalSummary.value.detail, /^进行中/);
    check.resolve({ goal: confirmed });
    await action;
    assert.deepEqual(panel.calls.map(call => call.method || 'GET'), ['GET', ending ? 'DELETE' : 'PATCH', 'GET']);
    assert.deepEqual(panel.app.shownGoal.value, confirmed);
    assert.equal(f.goalSummary.value.objective, confirmed.objective);
    assert.ok(f.goalSummary.value.detail.startsWith(goalStatusLabels[confirmed.status]));
    assert.deepEqual(panel.events.map(([name]) => name), ['status-changed']);
    assert.deepEqual(f.updateCatalogThread.mock.calls.map(call => call.arguments[0].goal), [confirmed]);
    assert.equal(f.clear.mock.callCount(), 0);
    if (pending) assert.equal(useGoalDrafts('test-desktop').entries.chat.requestId, 'pending');
  });
}

test('继续回执在关闭后到达，同聊重开只用已有读取修正一次摘要和目录，保留绑定草稿', async t => {
  const f = goalCreationFixture(t, () => assert.fail('不应创建聊天'));
  f.restoreCreation({ target: 'new:project', receipt: { threadId: 'chat' } });
  const paused = goal('paused');
  const resumed = goal('active', { tokensUsed: 1600, updatedAt: 300 });
  f.selectedThread.value.goal = paused;
  f.goalDrafts.save('new:project', 'pending', { objective: '待确认的目标' }, f.clear);
  f.goalDrafts.bind('new:project', 'pending', 'chat');
  const receipt = Promise.withResolvers();
  const panel = openGoalPanel(t, f, (_url, options, count) => {
    if (options.method) return receipt.promise;
    return { goal: count === 1 ? paused : { ...resumed }, completedGoal: null };
  });
  await settled();
  const resuming = panel.app.setStatus('active');
  panel.props.open = false;
  await settled();
  receipt.resolve({ goal: resumed });
  await resuming;
  assert.match(f.goalSummary.value.detail, /^已暂停/);
  assert.deepEqual(panel.events, []);

  for (let i = 0; i < 2; i++) {
    panel.props.open = true;
    await settled();
    assert.deepEqual(panel.app.shownGoal.value, resumed);
    assert.match(f.goalSummary.value.detail, /^进行中 · 1,600 Token/);
    assert.deepEqual(panel.events.map(([name]) => name), ['status-changed']);
    assert.deepEqual(f.updateCatalogThread.mock.calls.map(call => call.arguments[0].goal), [resumed]);
    panel.props.open = false;
    await settled();
  }
  assert.deepEqual(panel.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET']);
  assert.equal(f.clear.mock.callCount(), 0);
  assert.equal(f.goalDrafts.entries.chat.requestId, 'pending');
  assert.equal(useGoalDrafts('test-desktop').entries.chat.requestId, 'pending');
});

test('绑定草稿后暂停和继续没有后续推送，摘要跟随回执，草稿仍待确认', async t => {
  const f = goalCreationFixture(t, () => assert.fail('不应创建聊天'));
  f.restoreCreation({ target: 'new:project', receipt: { threadId: 'chat' } });
  f.selectedThread.value.goal = goal();
  f.goalDrafts.save('new:project', 'pending', { objective: '待确认的目标' }, f.clear);
  f.goalDrafts.bind('new:project', 'pending', 'chat');
  const panel = openGoalPanel(t, f, (_url, options) => ({
    goal: options.method ? goal(JSON.parse(options.body).status) : goal(),
  }));
  await settled();
  for (const status of ['paused', 'active']) {
    await panel.app.setStatus(status);
    await settled();
    assert.equal(panel.app.shownGoal.value.status, status);
    assert.ok(f.goalSummary.value.detail.startsWith(goalStatusLabels[status]));
    assert.equal(f.clear.mock.callCount(), 0);
    assert.equal(useGoalDrafts('test-desktop').entries.chat.requestId, 'pending');
  }
  assert.deepEqual(panel.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'PATCH']);
  assert.deepEqual(f.updateCatalogThread.mock.calls.map(call => call.arguments[0].goal.status), ['paused', 'active']);
  f.syncGoalSummary({ threadId: 'other', goal: null });
  assert.equal(f.updateCatalogThread.mock.callCount(), 2);
  assert.equal(f.goalSummary.value.objective, goal().objective);
});

test('结束当前目标时保留摘要里的完成记录，不用历史记录确认待创建草稿', async t => {
  const f = goalCreationFixture(t, () => assert.fail('不应创建聊天'));
  f.restoreCreation({ target: 'new:project', receipt: { threadId: 'chat' } });
  const history = goal('complete', { objective: '上次完成的目标', createdAt: 10 });
  const current = goal();
  Object.assign(f.selectedThread.value, { goal: current, completedGoal: history });
  f.goalDrafts.save('new:project', 'pending', { objective: '待确认的目标' }, f.clear);
  f.goalDrafts.bind('new:project', 'pending', 'chat');
  const panel = openGoalPanel(t, f, (_url, options) => ({
    goal: options.method === 'DELETE' ? null : current, completedGoal: history,
  }));
  await settled();
  await panel.app.endGoal();
  assert.deepEqual(panel.calls.map(call => call.method || 'GET'), ['GET', 'DELETE']);
  assert.deepEqual(panel.events, [['status-changed', { threadId: 'chat', goal: null, completedGoal: history }], ['close']]);
  assert.deepEqual(panel.app.shownGoal.value, history);
  assert.equal(f.goalSummary.value.objective, history.objective);
  assert.equal(f.clear.mock.callCount(), 0);
  assert.equal(useGoalDrafts('test-desktop').entries.chat.requestId, 'pending');
});

async function submitGoalFromPanel(t, f, input) {
  const panel = openGoalPanel(t, f);
  await settled();
  const initialObjective = panel.app.objective.value;
  panel.app.objective.value = input.objective;
  panel.app.tokenBudget.value = String(input.tokenBudget);
  const saving = panel.app.save();
  await settled();
  assert.equal(panel.props.waitingForTurn, true);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['GET', '/api/goal-service'], ['POST', '/api/threads']]);
  const saved = { created: { requestId: f.calls[1].body.requestId, input } };
  return { panel, saving, saved, initialObjective };
}

test('带引用建聊只预填正文，首轮提示保留引用，目标确认后更新当前聊天摘要和目录', async t => {
  const input = { objective: '对照讨论检查改动', tokenBudget: 7000 };
  const current = goal('active', { threadId: 'created', ...input });
  const f = goalCreationFixture(t, call => call.method === 'POST'
    ? { threadId: 'created', firstTurnAccepted: false } : { goal: current });
  const file = '[入口](</src/index.ts>)';
  const chat = '[讨论](codex://threads/review)';
  f.insertContext(file);
  f.insertContext(chat);
  f.draftText.value = '检查这两处引用';
  const { panel, saving, saved, initialObjective } = await submitGoalFromPanel(t, f, input);
  assert.equal(initialObjective, '检查这两处引用');
  assert.equal(f.calls[1].body.prompt, `${file}\n${chat}\n\n请准备完成以下目标，等我设置目标与预算后再开始：\n${input.objective}`);
  assert.equal(f.drafts['new:project'], `${file}\n${chat}\n\n检查这两处引用`);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
  assert.equal(f.goalSummary.value, undefined);
  assert.equal(f.updateCatalogThread.mock.callCount(), 0);

  f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  await saving;
  assert.deepEqual(f.calls.slice(2), [
    { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } },
  ]);
  assert.deepEqual(panel.events, [['close']]);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
  assert.equal(f.drafts['new:project'], '');
  assert.equal(f.clear.mock.callCount(), 1);
  assert.deepEqual(f.goalSummary.value, { objective: input.objective, detail: '进行中 · 1,234 Token / 7,000' });
  assert.deepEqual(f.updateCatalogThread.mock.calls.map(call => call.arguments[0]), [
    { id: 'created', title: '新对话', projectId: 'project', goal: current, completedGoal: undefined },
  ]);

  f.applyGoal({ threadId: 'other', goal: goal('paused', { threadId: 'other' }) });
  assert.equal(f.goalSummary.value.objective, input.objective);
  assert.equal(f.updateCatalogThread.mock.callCount(), 1);
});

for (const { phase, expected, blocked } of [
  { phase: 'not-dispatched', expected: '明确未投递时只按新稿创建并设置一次' },
  { phase: 'unknown', expected: '结果未知时提示核对，不重复创建', blocked: /此前操作结果尚未确认/ },
  { phase: 'accepted', expected: '查到已创建时提示查看原聊天，不重复创建', blocked: /聊天已创建，请先查看原聊天/ },
]) test('目标建聊请求失败后改稿并手动重试，' + expected, async t => {
  let firstId;
  const f = goalCreationFixture(t, call => {
    if (call.method === 'PATCH') return { goal: goal('active', { threadId: 'created', ...call.body }) };
    if (!firstId) {
      firstId = call.body.requestId;
      throw new ApiError('未收到建聊回执', 503, phase === 'not-dispatched' ? phase : undefined);
    }
    return { threadId: 'created', firstTurnAccepted: false };
  }, {
    operations: url => {
      if (phase === 'not-dispatched') return emptyOperations(url);
      const operation = { id: firstId, kind: 'create', target: 'new:project', phase };
      if (phase === 'accepted') return { operations: [], results: [
        { ...operation, receipt: { threadId: 'created', firstTurnAccepted: false } },
      ] };
      return { operations: [operation], results: [operation] };
    },
  });
  const panel = openGoalPanel(t, f);
  await settled();
  panel.app.objective.value = '核对目录';
  panel.app.tokenBudget.value = '5000';
  await panel.app.save();
  assert.ok(firstId);
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [
    ['GET', '/api/goal-service'], ['POST', '/api/threads'],
    ['GET', phase === 'not-dispatched' ? '/api/operations' : '/api/operations?ids=' + firstId],
  ]);
  assert.equal(panel.app.actionError.value, '未收到建聊回执');
  assert.equal(panel.app.objective.value, '核对目录');
  assert.equal(panel.app.tokenBudget.value, '5000');
  assert.equal(panel.app.canSave.value, true);
  assert.deepEqual(panel.events, []);
  assert.equal(f.selectedId.value, '');
  assert.equal(f.draft.value, '原草稿');
  assert.equal(f.clear.mock.callCount(), 0);

  panel.app.objective.value = '只检查当前项目';
  panel.app.tokenBudget.value = '6000';
  const saving = panel.app.save();
  await settled();
  if (blocked) {
    assert.equal(f.calls.length, 3);
    await saving;
    assert.match(panel.app.actionError.value, blocked);
    assert.equal(panel.app.objective.value, '只检查当前项目');
    assert.equal(panel.app.tokenBudget.value, '6000');
    assert.deepEqual(panel.events, []);
    assert.equal(f.selectedId.value, '');
    assert.equal(f.draft.value, '原草稿');
    assert.equal(f.clear.mock.callCount(), 0);
    return;
  }

  assert.deepEqual(f.calls.slice(3).map(call => [call.method, call.url]), [['POST', '/api/threads']]);
  assert.ok(f.calls[3].body.requestId);
  assert.notEqual(f.calls[3].body.requestId, firstId);
  assert.match(f.calls[3].body.prompt, /\n只检查当前项目$/);
  assert.equal(panel.props.waitingForTurn, true);
  assert.equal(f.drafts['new:project'], '原草稿');
  f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  await saving;
  assert.deepEqual(f.calls.slice(4), [
    { method: 'PATCH', url: '/api/threads/created/goal', body: { objective: '只检查当前项目', tokenBudget: 6000, status: 'active' } },
  ]);
  assert.deepEqual(panel.events, [['close']]);
  assert.equal(f.drafts['new:project'], '');
  assert.equal(f.clear.mock.callCount(), 1);
});

test('建聊回执绑定失败，首轮确认前刷新后按原编号恢复草稿，查看原聊天只补写目标', async t => {
  const input = { objective: '刷新后继续设置', tokenBudget: 7000 };
  const f = goalCreationFixture(t, () => ({ threadId: 'created', firstTurnAccepted: false }));
  const setItem = sessionStorage.setItem;
  const binding = t.mock.method(sessionStorage, 'setItem', (key, value) => {
    if (JSON.parse(value).created) throw new Error('无法持久化绑定');
    setItem(key, value);
  });
  const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
  const { requestId } = saved.created;
  assert.equal(f.selectedId.value, 'created');
  assert.ok(binding.mock.calls.some(call => call.error?.message === '无法持久化绑定'));
  assert.equal(f.recoveredCreations.value[0].id, requestId);
  assert.equal(f.goalDrafts.entries['new:project'].requestId, requestId);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, { 'new:project': saved.created });
  assert.equal(f.clear.mock.callCount(), 0);
  const pending = JSON.parse(localStorage.getItem('codex-mobile-pending-v2'));
  assert.deepEqual(pending, [['new:project', { requestId }]]);
  // 模拟刷新终止旧面板的等待，新页面仅沿用两份浏览器存储。
  panel.props.open = false;
  await saving;
  assert.equal(f.calls.length, 2);

  for (const firstTurnAccepted of [true, false]) await t.test(firstTurnAccepted
    ? '重查回执时首轮已确认，查看原聊天后移除编号'
    : '重查回执时首轮仍在等待，保留编号直到原聊天快照确认', async t => {
    const restored = goalCreationFixture(t, call => call.method === 'GET' ? { goal: null }
      : { goal: goal('active', { threadId: 'created', ...call.body }) }, {
      storage: new Map(f.storage), pending,
      operations: () => ({ operations: [], results: [{
        id: requestId, kind: 'create', target: 'new:project', phase: 'accepted',
        receipt: { threadId: 'created', firstTurnAccepted },
      }] }),
    });
    await restored.loadOperations();
    assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
    assert.equal(restored.goalDrafts.entries['new:project'], undefined);
    await assert.rejects(restored.createGoal(input, t.mock.fn(), new AbortController().signal), /请先查看原聊天/);
    restored.restoreCreation(restored.recoveredCreations.value[0]);
    assert.equal(restored.selectedId.value, 'created');
    if (!firstTurnAccepted) {
      const thread = { id: 'created' };
      restored.createdThread.observe({ thread, connection: 'live', firstTurnPending: true, capabilities: { goals: false } });
      assert.equal(restored.createdThread.firstTurnPending.value, true);
      assert.equal(restored.recoveredCreations.value[0].id, requestId);
      assert.deepEqual(JSON.parse(localStorage.getItem('codex-mobile-pending-v2')), pending);
      restored.createdThread.observe({ thread, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
    }
    assert.equal(restored.createdThread.firstTurnPending.value, false);
    assert.deepEqual(restored.recoveredCreations.value, []);
    assert.deepEqual(JSON.parse(localStorage.getItem('codex-mobile-pending-v2')), []);
    assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
    assert.equal(restored.calls.length, 1);
    const reopened = openGoalPanel(t, restored);
    await settled();
    assert.equal(reopened.app.objective.value, input.objective);
    assert.equal(reopened.app.tokenBudget.value, String(input.tokenBudget));
    assert.equal(restored.calls.length, 2);
    await reopened.app.save();
    assert.deepEqual(restored.calls, [
      { method: 'GET', url: '/api/operations?ids=' + requestId },
      { method: 'GET', url: '/api/threads/created/goal' },
      { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } },
    ]);
    assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
    assert.equal(restored.drafts['new:project'], '原草稿');
    assert.equal(restored.clear.mock.callCount(), 0);
  });
});

test('目标已写入但本地清稿失败，恢复存储后重开原聊天只读确认并清稿一次', async t => {
  const input = { objective: '核对已写入目标', tokenBudget: 7000 };
  const current = goal('active', { threadId: 'created', ...input });
  const f = goalCreationFixture(t, call => call.method === 'POST'
    ? { threadId: 'created', firstTurnAccepted: false } : { goal: current });
  const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
  const blocked = t.mock.method(sessionStorage, 'setItem', () => { throw new Error('无法持久化清稿'); });
  f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  await saving;
  assert.deepEqual(panel.events, [['close']]);
  assert.equal(blocked.mock.callCount(), 1);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
  assert.deepEqual(f.goalDrafts.entries.created.input, input);
  assert.equal(f.drafts['new:project'], '原草稿');
  assert.equal(f.clear.mock.callCount(), 0);

  panel.props.open = false;
  await settled();
  blocked.mock.restore();
  panel.props.open = true;
  await settled();
  assert.deepEqual(f.calls.slice(2), [
    { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } },
    { method: 'GET', url: '/api/threads/created/goal' },
  ]);
  assert.deepEqual(panel.events.map(([name]) => name), ['close', 'changed']);
  assert.deepEqual(f.goalDrafts.entries, {});
  assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
  assert.equal(f.drafts['new:project'], '');
  assert.equal(f.clear.mock.callCount(), 1);
});

function unconfirmedGoalFixture(t) {
  let confirmed = null;
  const f = goalCreationFixture(t, call => {
    if (call.method === 'POST') return { threadId: 'created', firstTurnAccepted: false };
    if (call.method === 'PATCH') throw new Error('目标写入未确认');
    return { goal: confirmed };
  });
  async function confirmAfterEdit(input, edit) {
    const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
    f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
    await saving;
    assert.deepEqual(f.calls.slice(2), [
      { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } },
      { method: 'GET', url: '/api/threads/created/goal' },
    ]);
    assert.equal(panel.app.canSave.value, true);
    assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
    assert.equal(f.goalSummary.value, undefined);

    panel.props.open = false;
    f.selectedId.value = '';
    f.newChat.value = true;
    await settled();
    assert.equal(f.draftKey.value, 'new:project');
    edit();

    confirmed = goal('active', { threadId: 'created', ...input });
    f.newChat.value = false;
    f.selectedId.value = 'created';
    panel.props.open = true;
    await settled();
    assert.deepEqual(f.calls.slice(4), [{ method: 'GET', url: '/api/threads/created/goal' }]);
    assert.deepEqual(panel.events, [['changed', { threadId: 'created', goal: confirmed, completedGoal: null }]]);
    assert.deepEqual(f.goalDrafts.entries, {});
    assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
    assert.equal(f.goalSummary.value.objective, input.objective);
    assert.deepEqual(f.updateCatalogThread.mock.calls.map(call => call.arguments[0].goal), [confirmed]);
  }
  return { ...f, confirmAfterEdit };
}

for (const revert of [false, true]) test(revert
  ? '目标写入未确认后更换同名引用再换回，回读匹配仍保留整份重编稿'
  : '目标写入未确认后仅更换同名引用地址，回读匹配保留新地址和原正文', async t => {
  const f = unconfirmedGoalFixture(t);
  const rest = '\n[讨论](codex://threads/review)\n\n检查这两处引用';
  const original = '[入口](</src/index.ts>)' + rest;
  const changed = '[入口](</other/index.ts>)' + rest;
  f.draft.value = original;
  await f.confirmAfterEdit({ objective: '对照讨论检查改动', tokenBudget: 7000 }, () => {
    assert.equal(f.clear.mock.callCount(), 0);
    assert.equal(f.drafts['new:project'], original);
    f.draft.value = changed;
    assert.equal(f.drafts['new:project'], changed);
    if (revert) f.draft.value = original;
  });
  assert.deepEqual(f.clear.mock.calls.map(call => call.arguments), [['new:project', []]]);
  assert.equal(f.drafts['new:project'], revert ? original : changed);
});

test('目标写入未确认后重标项目原图，重开原聊天读到目标时只清未改的图片', async t => {
  const f = unconfirmedGoalFixture(t);
  const images = ['a', 'b'].map(letter => {
    const id = letter.repeat(32) + '.png';
    return { id, name: '截图.png', url: '/api/images/' + id, size: 12, type: 'image/png' };
  });
  images[0].notes = [{ x: 15, y: 30, text: '原标注' }];
  localStorage.setItem('codex-mobile-image-drafts', JSON.stringify({ 'new:project': images }));
  const openImages = () => f.scope.run(() => useImageAttachments({ draftKey: () => f.draftKey.value }));
  Object.assign(f.attachments, openImages());
  const notes = [{ x: 30, y: 45, text: '后来补充的标注' }];
  await f.confirmAfterEdit({ objective: '核对两张截图', tokenBudget: 7000 }, () => {
    assert.deepEqual(f.attachments.readyImages(), images);
    f.attachments.images.value[0].notes = notes;
    f.markDraftEdited();
  });
  assert.deepEqual(f.calls[1].body.images, images.map(image => image.id));
  assert.match(f.calls[1].body.prompt, /原标注/);
  assert.equal(f.drafts['new:project'], '原草稿');
  assert.deepEqual(f.attachments.readyImages(), []);
  assert.deepEqual(openImages().readyImages('new:project'), [{ ...images[0], notes }]);
});

test('收到聊天编号后等待首轮时切到另一项目新聊天，旧目标不跟随，返回后确认首轮不补写', async t => {
  const input = { objective: '留在原聊天', tokenBudget: 9000 };
  const f = goalCreationFixture(t, call => call.method === 'POST'
    ? { threadId: 'created', firstTurnAccepted: false } : { goal: null });
  const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
  f.drafts['new:other'] = '另一项目草稿';
  f.selectedId.value = '';
  f.selectedProjectId.value = 'other';
  f.newChat.value = true;
  await saving;
  await settled();
  const confirmed = { thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } };
  f.createdThread.observe(confirmed);
  await settled();
  assert.equal(f.recoveredCreations.value.length, 1);
  assert.equal(panel.app.actionError.value, '');
  assert.equal(panel.app.objective.value, '另一项目草稿');
  assert.equal(panel.app.tokenBudget.value, '');
  assert.equal(panel.app.canSave.value, true);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);

  f.newChat.value = false;
  f.selectedProjectId.value = 'project';
  f.selectedId.value = 'created';
  await settled();
  assert.equal(panel.app.canSave.value, false);
  assert.equal(panel.app.objective.value, input.objective);
  assert.equal(panel.app.tokenBudget.value, String(input.tokenBudget));
  f.createdThread.observe(confirmed);
  await settled();
  assert.equal(f.recoveredCreations.value.length, 0);
  assert.equal(panel.app.canSave.value, true);
  assert.deepEqual(f.calls.slice(2).map(call => [call.method, call.url]), [
    ['GET', '/api/goal-service'], ['GET', '/api/threads/created/goal'],
  ]);
  assert.deepEqual(panel.events, []);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
  assert.deepEqual(f.drafts, { 'new:project': '原草稿', 'new:other': '另一项目草稿' });
  assert.equal(f.clear.mock.callCount(), 0);
});

test('新聊天首轮等待超时后仅读取目标，迟到确认后按修改稿手动提交一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { objective: '不应创建第二条聊天', tokenBudget: 7000 };
  const f = goalCreationFixture(t, call => {
    if (call.method === 'POST') return { threadId: 'created', firstTurnAccepted: false };
    if (call.method === 'GET') return { goal: null };
    return { goal: goal('active', { threadId: 'created', tokenBudget: null, ...call.body }) };
  });
  const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
  assert.equal(f.calls[1].body.prompt, `请准备完成以下目标，等我设置目标与预算后再开始：\n${input.objective}`);
  t.mock.timers.tick(60_000);
  await saving;
  assert.match(panel.app.actionError.value, /首轮或连接仍在确认/);
  assert.equal(panel.app.canSave.value, false);
  assert.deepEqual(f.calls.slice(2), [{ method: 'GET', url: '/api/threads/created/goal' }]);
  panel.app.objective.value = '确认期间修订的目标';
  panel.app.tokenBudget.value = '';
  await panel.app.save();
  f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  await settled();
  assert.equal(panel.app.canSave.value, true);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
  assert.equal(f.drafts['new:project'], '原草稿');
  assert.equal(f.clear.mock.callCount(), 0);

  await panel.app.save();
  assert.deepEqual(f.calls.slice(3), [{ method: 'PATCH', url: '/api/threads/created/goal',
    body: { objective: '确认期间修订的目标', status: 'active' } }]);
  assert.equal(f.selectedThread.value.goal.tokenBudget, null);
  assert.deepEqual(panel.events.map(([name]) => name), ['changed', 'close']);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
  assert.equal(f.drafts['new:project'], '');
  assert.equal(f.clear.mock.callCount(), 1);
});

for (const leave of ['switch', 'reopen']) test('首轮超时后的目标回读在途时' + (leave === 'switch' ? '切到已有聊天' : '重开原聊天') + '，迟到结果不覆盖新表单或清稿', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = { objective: '原聊天目标', tokenBudget: 7000 };
  const oldRead = Promise.withResolvers();
  const original = goal('paused', { threadId: 'created', ...input });
  let goalReads = 0;
  const f = goalCreationFixture(t, call => {
    if (call.method === 'POST') return { threadId: 'created', firstTurnAccepted: false };
    assert.equal(call.method, 'GET');
    goalReads++;
    return goalReads === 1 ? oldRead.promise : { goal: null, completedGoal: null };
  });
  const panel = openGoalPanel(t, f);
  await settled();
  panel.app.objective.value = input.objective;
  panel.app.tokenBudget.value = String(input.tokenBudget);
  const saving = panel.app.save();
  await settled();
  assert.deepEqual(f.calls.map(call => [call.method, call.url]), [['GET', '/api/goal-service'], ['POST', '/api/threads']]);
  assert.equal(f.calls[1].body.prompt, `请准备完成以下目标，等我设置目标与预算后再开始：\n${input.objective}`);
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(goalReads, 1);
  assert.equal(panel.app.loading.value, true);
  const saved = { created: { requestId: f.calls[1].body.requestId, input } };
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);

  if (leave === 'switch') {
    f.drafts.other = '其他聊天原稿';
    f.newChat.value = false;
    f.selectedId.value = 'other';
    await settled();
    assert.equal(goalReads, 2);
    assert.equal(panel.app.objective.value, '其他聊天原稿');
    assert.equal(panel.app.tokenBudget.value, '');
  } else {
    f.newChat.value = false;
    f.selectedId.value = 'created';
    panel.props.open = false;
    await settled();
    panel.props.open = true;
    await settled();
    assert.equal(goalReads, 2);
    assert.equal(panel.app.objective.value, input.objective);
    assert.equal(panel.app.tokenBudget.value, String(input.tokenBudget));
  }

  oldRead.resolve({ goal: original, completedGoal: null });
  await settled();
  assert.equal(panel.app.objective.value, leave === 'switch' ? '其他聊天原稿' : input.objective);
  assert.equal(panel.app.tokenBudget.value, leave === 'switch' ? '' : String(input.tokenBudget));
  assert.deepEqual(panel.events, []);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
  assert.deepEqual(f.drafts, leave === 'switch'
    ? { 'new:project': '原草稿', other: '其他聊天原稿' }
    : { 'new:project': '原草稿' });
  assert.equal(f.clear.mock.callCount(), 0);
  await saving;
  assert.deepEqual(f.calls.slice(2), [
    { method: 'GET', url: '/api/threads/created/goal' },
    { method: 'GET', url: leave === 'switch' ? '/api/threads/other/goal' : '/api/threads/created/goal' },
  ]);
  assert.equal(f.calls.filter(call => call.method === 'PATCH').length, 0);
});

for (const { mismatch, confirmed } of [
  { mismatch: { objective: '旧目标' }, confirmed: true },
  { mismatch: { tokenBudget: 4000 }, confirmed: false },
]) test(confirmed
  ? '新聊天目标回执正文不符，自动读回本次目标后才清稿'
  : '新聊天目标回执预算不符，自动读回仍不符时保留表单和草稿', async t => {
  const input = { objective: '核对首轮目标', tokenBudget: 7000 };
  const current = goal('active', { threadId: 'created', ...input });
  const stale = { ...current, ...mismatch };
  const readback = Promise.withResolvers();
  const f = goalCreationFixture(t, call => {
    if (call.method === 'POST') return { threadId: 'created', firstTurnAccepted: false };
    if (call.method === 'GET') return readback.promise;
    return { goal: stale };
  });
  const { panel, saving, saved } = await submitGoalFromPanel(t, f, input);
  f.createdThread.observe({ thread: { id: 'created' }, connection: 'live', firstTurnPending: false, capabilities: { goals: true } });
  await settled();
  assert.equal(panel.app.loading.value, true);
  assert.equal(panel.app.canSave.value, false);
  assert.equal(f.drafts['new:project'], '原草稿');
  assert.equal(f.clear.mock.callCount(), 0);
  assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);

  readback.resolve({ goal: confirmed ? current : stale });
  await saving;
  assert.deepEqual(f.calls.slice(2), [
    { method: 'PATCH', url: '/api/threads/created/goal', body: { ...input, status: 'active' } },
    { method: 'GET', url: '/api/threads/created/goal' },
  ]);
  if (confirmed) {
    assert.deepEqual(panel.events, [['changed', { threadId: 'created', goal: current, completedGoal: null }]]);
    assert.equal(panel.app.formOpen.value, false);
    assert.equal(panel.app.actionError.value, '');
    assert.equal(f.drafts['new:project'], '');
    assert.equal(f.clear.mock.callCount(), 1);
    assert.deepEqual(useGoalDrafts('test-desktop').entries, {});
  } else {
    assert.deepEqual(panel.events, []);
    assert.match(panel.app.actionError.value, /目标尚未确认/);
    assert.equal(panel.app.canSave.value, true);
    assert.equal(panel.app.objective.value, input.objective);
    assert.equal(panel.app.tokenBudget.value, String(input.tokenBudget));
    assert.deepEqual(useGoalDrafts('test-desktop').entries, saved);
    assert.equal(f.drafts['new:project'], '原草稿');
    assert.equal(f.clear.mock.callCount(), 0);
  }
});

test('首轮等待绑定原聊天，重连取新能力，离开和超时释放等待', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = effectScope();
  t.after(() => scope.stop());
  const id = ref('chat'), live = ref(true), controller = new AbortController();
  const core = scope.run(() => useCreatedThread({ recoveredCreations: ref([]), acknowledgeCreation() {} },
    () => id.value, () => true, () => live.value));
  const snapshot = (thread, pending, available) => core.observe({
    thread: { id: thread }, connection: 'live', firstTurnPending: pending, capabilities: { goals: available },
  });
  snapshot('chat', true, true);
  const ready = core.waitUntilReady('chat', 'goals', controller.signal);
  let finished = false;
  ready.then(() => { finished = true; });
  snapshot('other', false, true);
  live.value = false;
  core.observe({ thread: { id: 'chat' }, connection: 'history', firstTurnPending: false, capabilities: { goals: true } });
  live.value = true;
  await Promise.resolve();
  assert.equal(finished, false);
  snapshot('chat', false, false);
  await Promise.resolve();
  assert.equal(finished, false);
  snapshot('chat', false, true);
  await ready;
  snapshot('chat', true, false);
  const timedOut = assert.rejects(core.waitUntilReady('chat', 'goals', controller.signal), /重试/);
  t.mock.timers.tick(60_000);
  await timedOut;
  const left = assert.rejects(core.waitUntilReady('chat', 'goals', controller.signal), { name: 'AbortError' });
  id.value = 'other';
  await left;
  const closed = assert.rejects(core.waitUntilReady('other', 'goals', controller.signal), { name: 'AbortError' });
  controller.abort();
  await closed;
});
