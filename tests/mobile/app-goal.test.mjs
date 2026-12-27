import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { effectScope, ref, nextTick } from 'vue';
import { threadUrl } from '../../apps/mobile/src/api.ts';
import { composeDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { matchesGoal, useGoalDrafts } from '../../apps/mobile/src/features/goals/goals.ts';
import { submissionFixture } from '../fixtures/submission.mjs';

const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['createGoal', 'changeMode', 'stopTurn', 'delegate', 'openDelegation', 'openGoal', 'openContext', 'openDesktop', 'onComposerInput', 'submissionReason']);
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.has(node.name?.text))
  .map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, { desktopWorkspace = false, coarse = true } = {}) {
  const state = {
    capabilities: ref({}), operationsReady: ref(true), error: ref(''), notice: ref(''),
    draft: ref('保留目标和草稿'), selectedId: ref('chat'), streamStatus: ref('connected'),
    selectedThread: ref({ id: 'chat', goal: { objective: '进行中的目标', status: 'active' }, model: 'fixture-model', mode: 'plan' }),
    turns: ref([{ id: 'turn', status: 'inProgress' }]), stopping: ref(false),
    goalOpen: ref(false), contextOpen: ref(false), contextSearchFirst: ref(true), delegationOpen: ref(false),
    sending: ref(false), resuming: ref(false), imagesUploading: ref(false), imageErrors: ref(false), composerMenu: ref(false),
    draftText: ref('@'), composer: ref(null), composerPlus: ref(null), voice: { clear() {}, busy: ref(false) },
    shortcuts: { input: t.mock.fn() },
    newChat: ref(false), draftKey: ref('chat'), hasMessage: ref(true), resumableTurn: ref(),
    draftImages: ref([]), firstTurnPending: ref(false), delegationError: ref(''),
    request: t.mock.fn(() => assert.fail('关闭的控制入口不能发出请求')),
    sendMessage: t.mock.fn(() => assert.fail('关闭的委派入口不能发送消息')),
  };
  const submissions = submissionFixture(t, () => assert.fail('关闭的控制入口不能发出请求'));
  submissions.operationsReady.value = true;
  const bindings = { ...state, submissions, nextTick, props: { desktopWorkspace }, matchMedia: () => ({ matches: coarse }),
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
  mobile.onComposerInput({ data: '@', isComposing: false });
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

test('普通网页只在键入 @ 时定位上下文，桌面仍按当前光标更新行内候选', async t => {
  const web = fixture(t, { coarse: false });
  const prefix = '多行草稿\n'.repeat(500);
  web.capabilities.value = { contextReferences: true };
  const selectionStart = t.mock.fn(() => prefix.length + 1);
  web.composer.value = { selectionStart, sync() {} };
  for (const event of [{ data: '字' }, { data: null }, { data: '@', isComposing: true }]) {
    web.draftText.value = prefix + (event.data ?? '') + '后文';
    web.onComposerInput(event);
  }
  assert.equal(selectionStart.mock.callCount(), 0);
  assert.equal(web.contextOpen.value, false);
  web.onComposerInput({ data: '@' });
  await nextTick();
  assert.equal(selectionStart.mock.callCount(), 1);
  assert.equal(web.draftText.value, prefix + '后文');
  assert.equal(web.contextOpen.value, true);

  const desktop = fixture(t, { desktopWorkspace: true });
  desktop.draftText.value = '@文 后文';
  desktop.composer.value = { selectionStart: () => 2 };
  desktop.onComposerInput({ data: '文' });
  assert.deepEqual(desktop.shortcuts.input.mock.calls.map(call => call.arguments), [[2]]);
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
  f.onComposerInput({ data: '@', isComposing: false });
  assert.equal(f.request.mock.callCount(), 0);
  assert.equal(f.sendMessage.mock.callCount(), 0);
  assert.equal(f.goalOpen.value, false);
  assert.equal(f.contextOpen.value, false);
  assert.equal(f.delegationOpen.value, false);
  assert.equal(f.draft.value, '保留目标和草稿');
  assert.equal(f.draftText.value, '@');
  assert.equal(f.turns.value[0].status, 'inProgress');
});

test('新目标只创建一次并等首轮确认，目标成功才清理原草稿', async t => {
  const calls = [];
  const storage = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  } });
  t.after(() => previous ? Object.defineProperty(globalThis, 'sessionStorage', previous) : delete globalThis.sessionStorage);
  const goalDrafts = useGoalDrafts('test-desktop');
  const state = {capabilities:ref({goals:true}),newChat:ref(true),draftKey:ref('new:project'),draft:ref('原草稿'),drafts:{'new:project':'原草稿'},
    draftParts:ref({contexts:[],text:'原草稿'}),modelSelection:ref({}),modelPicker: ref(), modelDrafts:{},creationSource:ref('source'),selectedProjectId:ref('project'),
    selectedId:ref(''),goalOpen:ref(false),firstTurnPending:ref(true),authenticated:ref(true),recoveredCreations:ref([{id:'operation'}])};
  const scope = effectScope();
  t.after(() => scope.stop());
  const createdThread = scope.run(() => useCreatedThread({ recoveredCreations: state.recoveredCreations, acknowledgeCreation() {} },
    () => state.selectedId.value, () => state.authenticated.value, () => true));
  const bindings = {...state, draftEdits: new Map(), createdThread, matchesGoal, goalDrafts, composeDraftContext, submissionReason:()=>'',
    attachments:{readyImages:()=>[],clear:()=>calls.push('cleared')},
    submissions:{createChat:async (_source, _project, input, started)=>{
      started('operation'); calls.push({kind:'create', input});
      goalDrafts.bind('new:project', 'operation', 'created');
      return {id:'operation', receipt:{threadId:'created',firstTurnAccepted:false}};
    }},
    restoreCreation:()=>{state.selectedId.value='created';state.newChat.value=false;},
    threadUrl:(id,action)=>`/api/threads/${id}/${action}`,request:async(url,options)=>{const body=JSON.parse(options.body);calls.push({url,body});return {goal:{threadId:'created',...body}};},
    applyGoal:value=>{calls.push(value);goalDrafts.finish(value.threadId);}};
  const functions = ['createGoal','captureDraft','clearSubmittedDraft','submitNewChat'];
  const source = ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&functions.includes(node.name?.text)).map(node=>node.getText(ast)).join('\n');
  const code = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  const create = new Function(...Object.keys(bindings),code+';return createGoal;')(...Object.values(bindings));
  const saving = create({objective:'目标',tokenBudget:7000}, () => {}, new AbortController().signal);
  await nextTick(); await nextTick();
  assert.equal(calls.length,1);
  assert.equal(state.drafts['new:project'],'原草稿');
  assert.deepEqual(useGoalDrafts('test-desktop').entries.created.input, {objective:'目标',tokenBudget:7000});
  createdThread.observe({thread:{id:'created'},connection:'live',firstTurnPending:false,capabilities:{goals:true}});
  await saving;
  assert.equal(calls.filter(call=>call.kind==='create').length,1);
  assert.deepEqual(calls[1],{url:'/api/threads/created/goal',body:{objective:'目标',tokenBudget:7000,status:'active'}});
  assert.equal(state.drafts['new:project'],'');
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
