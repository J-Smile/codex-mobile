import { useCreatedThread } from '../../apps/mobile/src/core/useCreatedThread.ts';
import { composeDraftContext, splitDraftContext } from '../../apps/mobile/src/features/composer/composerContext.ts';
import { useImageAttachments } from '../../apps/mobile/src/features/composer/useImageAttachments.ts';
import { submissionFixture, emptyOperations } from '../fixtures/submission.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
import { computed, effectScope, reactive, ref, watch } from 'vue';
import { ApiError } from '../../apps/mobile/src/api.ts';
import { threadActive } from '../../apps/mobile/src/features/threads/useThreadCatalog.ts';

// Execute the page's actual draft bindings and creation handler with HTTP/navigation doubles.
const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const declarations = new Set(['retryMessages', 'pendingSends', 'sending', 'activeProject', 'draftKey', 'draft', 'draftEdits', 'modelSelection', 'creationSource', 'createdThread', 'createdDrafts', 'firstTurnPending', 'sendDisabledReason']);
declarations.add('draftParts');
declarations.add('draftText');
declarations.add('shouldQueue');
declarations.add('arrivingTurns');
declarations.add('newChatProject');
for (const name of ['pickerSource', 'creationProjects', 'creationLoading', 'creationError', 'projectPickerOpen', 'projectQuery', 'filterProjects', 'requestedCreationProject', 'creationRequest']) declarations.add(name);
const selected = ast.statements.filter((node) => {
  if (ts.isExpressionStatement(node)) return node.getText(ast).startsWith('watch(projectPickerOpen,');
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'chooseCreationSource') return true;
  if (ts.isFunctionDeclaration(node)) return ['markDraftEdited', 'captureDraft', 'clearSubmittedDraft', 'submitNewChat', 'createChat', 'restoreCreation', 'submissionContext', 'submissionReason', 'send', 'sendMessage', 'needsItemOverlapSearch', 'mergeTurn', 'applySnapshot'].includes(node.name?.text);
  return ts.isVariableStatement(node) && node.declarationList.declarations.some((entry) => declarations.has(entry.name.getText(ast)));
}).map((node) => node.getText(ast)).join('\n');
const compiled = ts.transpileModule(selected, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, respond = async () => ({ threadId: 'created-chat' })) {
  const requests = [], cleared = [], opened = [], readChecks = [];
  const state = {
    authenticated: ref(true), view: ref('chat'), normalProjectId: ref(''), archivedCatalog: ref(false), returnToSearch: ref(false), search: ref(''), resumableTurn: ref(), resuming: ref(false),
    projects: ref([{ projectId: 'project-a', label: '项目 A', path: '/project-a' }]),
    selectedProjectId: ref('project-a'), selectedId: ref(''), newChat: ref(true),
    drafts: reactive({ 'new:project-a': '检查手机布局' }),
    modelPicker: ref(), modelDrafts: reactive({}), operationsReady: ref(true), unresolvedOperations: ref([]),
    imagesUploading: ref(false), imageErrors: ref(false), streamStatus: ref('connected'),
    active: ref(false), queueState: ref(null), pendingMessages: ref([]),
    turns: ref([]), historyCursor: ref(null), changedFileCount: ref(0), interactions: ref([]), interactionsReady: ref(false),
    error: ref(''), threads: ref([]), capabilities: ref({create:false, images:true}), notice:ref(''),
  };
  const images = ref([{ id: 'a'.repeat(32) + '.png', name: '手机截图.png', url: '/api/images/test' }]);
  const bindings = {
    selectedThread: ref(null), threadActive, watch,
    readRetryMessages: () => [], syncDelegationCapability() {},
    ...state, useCreatedThread, composeDraftContext, splitDraftContext, computed, reactive, ref, crypto: webcrypto, ApiError, persistRetryMessages() {}, loadOperations:async()=>{},
    draftImages: images, hasMessage: computed(() => !!images.value.length || !!state.drafts[state.newChat.value ? 'new:project-a' : state.selectedId.value]),
    voice: { busy: ref(false) }, nextTick: async()=>{}, resizeComposer() {}, scrollBottom() {}, reconcilePending() {},
    location: { origin: 'http://localhost' }, threadUrl: (id, route) => '/api/threads/' + id + '/' + route,
    messageQueue: { acceptSnapshot() {} }, mergeTurns: (previous, next) => next, updateThread() {}, historyGap: null, historyRequest: null,
    readVisibleThread: async thread => { readChecks.push(thread.id); },
    attachments: { readyImages: () => [...images.value], clear: (key, ids) => { cleared.push({ key, ids }); } },
    request: async (url, options) => {
      const call = { url, options, body: options.body && JSON.parse(options.body) };
      requests.push(call);
      return respond(call, requests.length);
    },
    openThread: (thread) => { opened.push(thread); state.newChat.value = false; state.selectedId.value = thread.id; },
    refreshCatalog: async () => {},
  };
  let readContext;
  const submissions = submissionFixture(t, (call, init) => call.url.startsWith('/api/operations') ? emptyOperations(call.url) : bindings.request(call.url, init), [], target => readContext(target));
  submissions.operationsReady.value = true;
  Object.assign(bindings, { submissions, recoveredCreations: submissions.recoveredCreations, operationsReady: submissions.operationsReady, unresolvedOperations: submissions.unresolvedOperations });
  const scope = effectScope();
  const app = scope.run(() => new Function(...Object.keys(bindings), compiled
    + '\nreturn { submissionContext, createChat, restoreCreation, recoveredCreations, send, applySnapshot, arrivingTurns, draft, draftKey, draftEdits, attachments, markDraftEdited, modelSelection, sending, creationSource, createdDrafts, firstTurnPending, chooseCreationSource, projectPickerOpen, filterProjects, projectQuery };')(...Object.values(bindings)));
  readContext = app.submissionContext;
  t.after(() => scope.stop());
  return { ...state, ...app, requests, cleared, opened, images, readChecks, unresolvedOperations: submissions.unresolvedOperations };
}

test('恢复创建只按首轮确认处理，不再依据旧执行标记迁移草稿或结束创建身份', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', execution: 'mobile', firstTurnAccepted: false, firstTurnPending: false }));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  await app.createChat();
  assert.equal(app.drafts['created-chat'], undefined);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
  assert.deepEqual(app.modelDrafts['new:project-a'], { model: 'selected-model', thinking: 'high' });
  assert.deepEqual(app.cleared, []);
  assert.equal(app.firstTurnPending.value, true);
  assert.equal(app.createdDrafts.size, 1);
  assert.equal(app.recoveredCreations.value.length, 1);
  app.capabilities.value.send = true;
  app.unresolvedOperations.value = [{ id: 'first-identity', target: 'created-chat', phase: 'unknown', kind: 'message' }];
  await app.send();
  assert.equal(app.requests.length, 1);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
});

test('创建结果恢复不覆盖原聊天后续编辑的草稿', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', execution: 'mobile', firstTurnAccepted: false, firstTurnPending: false }));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  app.drafts['created-chat'] = '已编辑的后续消息';
  await app.createChat();
  assert.equal(app.drafts['created-chat'], '已编辑的后续消息');
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
  assert.deepEqual(app.cleared, []);
});

test('新建未验收时不请求、不清空草稿与图片、不产生临时对话', async t => {
  const app = fixture(t);
  await app.createChat();
  app.draft.value = '修改后的草稿';
  await app.createChat();
  assert.equal(app.requests.length, 0);
  assert.equal(app.draft.value, '修改后的草稿');
  assert.equal(app.images.value.length, 1);
  assert.deepEqual(app.cleared, []);
  assert.deepEqual(app.opened, []);
  assert.equal(app.error.value, '');
});

test('改选来源后按路径区分同名项目，关闭或迟到的查询不能改动当前草稿', async t => {
  const reads = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const app = fixture(t, (_, count) => reads[count - 1].promise);
  app.creationSource.value = 'original';
  app.projectPickerOpen.value = true;
  const first = app.chooseCreationSource('old');
  const second = app.chooseCreationSource('new');
  assert.equal(app.requests[0].options.signal.aborted, true);
  reads[1].resolve({ projects: [
    { projectId: 'one', label: '同名', path: 'D:/work/foo' },
    { projectId: 'two', label: '同名', path: 'D:/local/foo' },
  ] });
  await second;
  reads[0].resolve({ projects: [] });
  await first;
  app.projectQuery.value = 'LOCAL';
  assert.deepEqual(app.filterProjects.value.map(item => item.projectId), ['two']);
  const last = app.chooseCreationSource('cancelled');
  app.projectPickerOpen.value = false;
  assert.equal(app.requests[2].options.signal.aborted, true);
  reads[2].resolve({ projects: [] });
  await last;
  assert.equal(app.creationSource.value, 'original');
  assert.equal(app.draft.value, '检查手机布局');
  assert.deepEqual(app.filterProjects.value.map(item => item.projectId), ['project-a']);
  app.projectPickerOpen.value = true;
  assert.deepEqual(app.filterProjects.value.map(item => item.projectId), ['one', 'two']);
});

test('新建只绑定明确来源和官方项目，正式 ID 与首轮确认分开且保留草稿', async t => {
  const app = fixture(t, async()=>({threadId:'created-chat',firstTurnAccepted:false}));
  app.capabilities.value.create=true; app.creationSource.value='chosen-source';
  await app.createChat();
  assert.equal(app.requests.length,1);
  assert.equal(app.requests[0].body.sourceThreadId,'chosen-source');
  assert.equal(app.requests[0].body.projectId,'project-a');
  assert.equal(app.requests[0].body.channelId,undefined);
  assert.equal(app.requests[0].body.model,undefined);
  assert.equal(app.selectedId.value,'created-chat');
  assert.equal(app.firstTurnPending.value,true);
  assert.equal(app.drafts['new:project-a'],'检查手机布局');
  assert.equal(app.capabilities.value.send,false);
});

test('创建结果未知时改写文本也不重复创建，投递前失败才允许新意图重试', async t => {
  const error = new ApiError('回执丢失',503); error.outcome='unknown';
  const app = fixture(t, async()=>{throw error;});
  app.capabilities.value.create=true; app.creationSource.value='chosen-source';
  await app.createChat(); app.draft.value='新的文字'; await app.createChat();
  assert.equal(app.requests.length,1); assert.equal(app.opened.length,0);
  assert.equal(app.draft.value,'新的文字');
});

function liveCreationSnapshot() {
  return { thread: { id: 'created-chat', title: '新聊天' }, connection: 'live', turns: [], nextCursor: null, interactions: [] };
}

test('纯图新建忽略旧草稿中的模型与强度，首轮确认只清理本次提交内容', async t => {
  const app = fixture(t, async()=>({threadId:'created-chat',firstTurnAccepted:false}));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  app.draft.value = '';
  app.modelSelection.value = { model: 'selected-model', thinking: 'high' };
  await app.createChat();
  assert.equal(app.requests[0].body.prompt, '');
  assert.deepEqual(app.requests[0].body.images, ['a'.repeat(32) + '.png']);
  assert.equal('model' in app.requests[0].body, false);
  assert.equal('thinking' in app.requests[0].body, false);
  assert.deepEqual(app.cleared, []);
  app.drafts['new:project-a'] = '之后补充的内容';
  app.modelDrafts['new:project-a'] = { model: 'next-model' };
  const snapshot = { ...liveCreationSnapshot(), syncMode: 'desktop-poll', firstTurnPending: true };
  app.applySnapshot(snapshot, true);
  assert.deepEqual(app.cleared, []);
  assert.equal(app.firstTurnPending.value, true);
  const first = { id: 'first', status: 'inProgress', items: [] };
  app.applySnapshot({ ...snapshot, turns: [first], firstTurnPending: false });
  assert.deepEqual([...app.arrivingTurns], ['first']);
  assert.deepEqual(app.readChecks, ['created-chat', 'created-chat']);
  assert.deepEqual(app.cleared, [{key:'new:project-a',ids:['a'.repeat(32) + '.png']}]);
  assert.equal(app.drafts['new:project-a'], '之后补充的内容');
  assert.deepEqual(app.modelDrafts['new:project-a'], {model:'next-model'});
  assert.equal(app.createdDrafts.size, 0);
});

test('首轮迟到确认只清理原项目未改的图片，重标原图仍能从存储恢复', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', firstTurnAccepted: false }));
  app.capabilities.value.create = true;
  app.creationSource.value = 'chosen-source';
  const images = ['a', 'b'].map(letter => {
    const id = letter.repeat(32) + '.png';
    return { id, name: '截图.png', url: '/api/images/' + id, size: 12, type: 'image/png' };
  });
  localStorage.setItem('codex-mobile-image-drafts', JSON.stringify({ 'new:project-a': images }));
  const scope = effectScope();
  t.after(() => scope.stop());
  const open = () => scope.run(() => useImageAttachments({ draftKey: () => app.draftKey.value }));
  Object.assign(app.attachments, open());
  await app.createChat();
  assert.deepEqual(app.requests[0].body.images, images.map(image => image.id));
  assert.equal(app.requests[0].body.prompt, '检查手机布局');
  assert.equal(app.firstTurnPending.value, true);
  app.newChat.value = true;
  const notes = [{ x: 10, y: 20, text: '首轮之后的补充' }];
  app.attachments.images.value[0].notes = notes;
  app.markDraftEdited();
  app.newChat.value = false;
  app.applySnapshot({ ...liveCreationSnapshot(), firstTurnPending: false }, true);
  assert.equal(app.createdDrafts.size, 0);
  assert.equal(app.requests.length, 1);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
  assert.deepEqual(app.attachments.readyImages(), []);
  assert.deepEqual(open().readyImages('new:project-a'), [{ ...images[0], notes }]);
});

test('共享控制首轮确认同样结束创建恢复并清理原草稿', async t => {
  const app = fixture(t, async()=>({threadId:'created-chat',firstTurnAccepted:false}));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  await app.createChat();
  assert.equal(app.firstTurnPending.value, true);
  app.applySnapshot({ ...liveCreationSnapshot(), turns: [{ id: 'existing', status: 'completed', items: [] }], firstTurnPending: false }, true);
  assert.deepEqual(app.readChecks, ['created-chat']);
  assert.equal(app.arrivingTurns.size, 0);
  assert.equal(app.firstTurnPending.value, false);
  assert.equal(app.recoveredCreations.value.length, 0);
  assert.equal(app.createdDrafts.size, 0);
  assert.equal(app.drafts['new:project-a'], '');
  assert.equal(app.cleared.length, 1);
  assert.equal(app.requests.length, 1);
});

test('已有聊天文图发送透传模型，接受后清空本次草稿', async t => {
  const app = fixture(t, async()=>({accepted:true}));
  app.newChat.value = false; app.selectedId.value = 'chat';
  app.capabilities.value = {send:true, images:true, modelSelection:true, native:true};
  app.draft.value = '检查图片';
  app.modelSelection.value = {thinking:'high'};
  await app.send();
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].body.model, undefined);
  assert.equal(app.requests[0].body.thinking, 'high');
  assert.equal(app.requests[0].body.mode, 'now');
  assert.equal(app.requests[0].body.images.length, 1);
  assert.equal(app.draft.value, '');
  assert.deepEqual(app.modelSelection.value, {});
  assert.deepEqual(app.cleared, [{key:'chat',ids:['a'.repeat(32) + '.png']}]);
});

test('图片发送未知时保留草稿与模型并阻止重复请求', async t => {
  const failure = new ApiError('回执丢失',503); failure.outcome = 'unknown';
  const app = fixture(t, async()=>{throw failure;});
  app.newChat.value = false; app.selectedId.value = 'chat';
  app.capabilities.value = {send:true, images:true, native:true};
  app.draft.value = '检查图片'; app.modelSelection.value = {model:'selected-model'};
  await app.send(); await app.send();
  assert.equal(app.requests.length, 1);
  assert.equal(app.draft.value, '检查图片');
  assert.deepEqual(app.modelSelection.value, {model:'selected-model'});
  assert.deepEqual(app.cleared, []);
});

test('投递前失败允许重试，当前连接没有图片能力则保留图片', async t => {
  const failure = new ApiError('连接已断开',503); failure.outcome = 'not-dispatched';
  const app = fixture(t, async(_, count)=>{if(count === 1) throw failure; return {accepted:true};});
  app.newChat.value = false; app.selectedId.value = 'chat';
  app.capabilities.value = {send:true, native:true};
  await app.send(); assert.equal(app.requests.length, 0);
  app.capabilities.value.images = true;
  await app.send(); assert.deepEqual(app.cleared, []);
  await app.send(); assert.equal(app.requests.length, 2);
  assert.equal(app.cleared.length, 1);
});

test('新建回执迟到时不抢走后续导航，并留下查看原聊天的恢复入口', async t => {
  let complete;
  const app = fixture(t, () => new Promise(resolve => { complete = resolve; }));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  const pending = app.createChat();
  app.newChat.value = false; app.selectedId.value = 'another-chat';
  complete({ threadId: 'created-chat', firstTurnAccepted: false });
  await pending;
  assert.deepEqual(app.opened, []);
  assert.equal(app.selectedId.value, 'another-chat');
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
  assert.equal(app.recoveredCreations.value[0].receipt.threadId, 'created-chat');
  app.restoreCreation(app.recoveredCreations.value[0]);
  assert.equal(app.selectedId.value, 'created-chat');
  assert.equal(app.firstTurnPending.value, true);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
});

test('查看已创建聊天后首轮未确认，返回同项目也不能再次创建', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', firstTurnAccepted: false }));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  await app.createChat();
  assert.equal(app.recoveredCreations.value.length, 1);
  app.newChat.value = true;
  app.draft.value = '后来编辑的草稿';
  await app.createChat();
  assert.equal(app.requests.length, 1);
  assert.equal(app.draft.value, '后来编辑的草稿');
  app.restoreCreation(app.recoveredCreations.value[0]);
  app.applySnapshot({ ...liveCreationSnapshot(), syncMode: 'desktop-poll', firstTurnPending: false }, true);
  assert.equal(app.recoveredCreations.value.length, 0);
  assert.equal(app.drafts['new:project-a'], '后来编辑的草稿');
});

const referenceBody = '\n[讨论](codex://threads/review)\n\n检查这两处引用';
const originalDraft = '[入口](</src/index.ts>)' + referenceBody;
const changedDraft = '[入口](</other/index.ts>)' + referenceBody;
for (const { name, edits, expected } of [
  { name: '未改稿时清空原项目草稿', edits: [], expected: '' },
  { name: '只换同名引用地址时保留新路径', edits: [changedDraft], expected: changedDraft },
  { name: '换址再换回时保留整份重编稿', edits: [changedDraft, originalDraft], expected: originalDraft },
]) {
  test(`普通建聊首轮确认，${name}`, async t => {
    const app = fixture(t, async () => ({ threadId: 'created-chat', firstTurnAccepted: false }));
    app.capabilities.value.create = true;
    app.creationSource.value = 'chosen-source';
    app.images.value = [];
    const key = 'new:project-a';
    app.draft.value = originalDraft;
    const submittedEdit = app.draftEdits.get(key);
    assert.ok(submittedEdit);
    await app.createChat();
    assert.equal(app.firstTurnPending.value, true);
    assert.equal(app.drafts[key], originalDraft);

    app.newChat.value = true;
    for (const value of edits) {
      app.draft.value = value;
      assert.equal(app.drafts[key], value);
    }
    const currentEdit = app.draftEdits.get(key);
    assert.ok(currentEdit);
    if (edits.length) assert.notEqual(currentEdit, submittedEdit);
    const sent = app.createdDrafts.get('created-chat');
    assert.equal(sent.key, key);
    assert.equal(sent.prompt, originalDraft);
    assert.equal(sent.edit, submittedEdit);

    app.restoreCreation(app.recoveredCreations.value[0]);
    app.applySnapshot({ ...liveCreationSnapshot(), firstTurnPending: false }, true);
    assert.equal(app.drafts[key], expected);
    assert.equal(app.draftEdits.get(key), edits.length ? currentEdit : undefined);
    assert.equal(app.createdDrafts.size, 0);
    assert.equal(app.recoveredCreations.value.length, 0);
    assert.deepEqual(app.requests.map(({ url, options, body }) => [options.method, url, body.prompt]), [
      ['POST', '/api/threads', originalDraft],
    ]);
  });
}

test('首轮字段缺失或无法核对时不清草稿图片和创建身份', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', firstTurnAccepted: false }));
  app.capabilities.value.create = true; app.creationSource.value = 'chosen-source';
  await app.createChat();
  app.applySnapshot({ ...liveCreationSnapshot(), syncMode: 'desktop-poll', capabilities: { send: false }, syncError: '账本暂时不可读' }, true);
  assert.equal(app.firstTurnPending.value, true);
  assert.equal(app.recoveredCreations.value.length, 1);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
  assert.deepEqual(app.cleared, []);
  assert.ok(app.createdDrafts.has('created-chat'));
});

test('首轮附上图片序号和原图百分比，未确认时不改草稿正文、不产生第二次投递', async t => {
  const app = fixture(t, async () => ({ threadId: 'created-chat', firstTurnAccepted: false }));
  app.capabilities.value.create = true;
  app.creationSource.value = 'chosen-source';
  app.images.value[0].notes = [{ x: 20, y: 72.3, text: '这里对齐' }];
  await app.createChat();
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].body.prompt, '检查手机布局\n\n图片 1 标注 1（距左 20%，距顶 72.3%）这里对齐');
  assert.deepEqual(app.requests[0].body.images, [app.images.value[0].id]);
  assert.equal(app.drafts['new:project-a'], '检查手机布局');
});
