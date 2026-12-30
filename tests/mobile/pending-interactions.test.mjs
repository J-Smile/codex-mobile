import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as interactions from '../../apps/mobile/src/features/conversation/interactions.ts';
import { InteractionReplyState, questionAnswers } from '../../apps/mobile/src/features/conversation/interactions.ts';

const question = (overrides = {}) => ({
  id: 'request-1', turnId: 'turn-1', kind: 'questions', title: '问题', message: '', replySupported: true, skipSupported: true,
  questions: [
    { id: 'choice', header: '', question: '使用哪种方式？', secret: false, options: [{ label: '直接发送', description: '' }, { label: '排队', description: '' }] },
    { id: 'details', header: '', question: '补充要求？', secret: false, options: [] },
  ], ...overrides,
});

test('stream refresh preserves choices, free text, current question and minimized state', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  const draft = state.drafts[entry.id];
  draft.choices.choice = 1;
  draft.text.details = '保留长行';
  draft.step = 1;
  draft.minimized = true;
  state.sync('thread-a', [question()]);
  assert.equal(state.drafts[entry.id], draft);
  assert.deepEqual(questionAnswers(entry, draft), { choice: ['排队'], details: ['保留长行'] });
  assert.equal(draft.step, 1);
  assert.equal(draft.minimized, true);
});

test('编辑期间只收起新到的可答请求，同一请求的明确选择在刷新、切聊天后保留', () => {
  const state = new InteractionReplyState(), first = question(), second = question({ id: 'second' });
  state.sync('chat', [first], true, true);
  assert.equal(state.drafts[first.id].minimized, true);
  state.sync('chat', [first]);
  assert.equal(state.drafts[first.id].minimized, true, '离开编辑器也不擅自展开');
  state.select(first.id);
  state.sync('chat', [first, second], true, true);
  assert.equal(state.drafts[first.id].minimized, false, '后续快照不收起已打开的请求');
  assert.equal(state.drafts[second.id].minimized, true);
  state.sync('other', [second]);
  assert.equal(state.drafts[second.id].minimized, false, '空闲聊天仍自动展开');
  state.sync('chat', [first, second]);
  assert.equal(state.drafts[second.id].minimized, true);
  const readonly = question({ id: 'readonly', replySupported: false });
  state.sync('chat', [readonly], true, true);
  assert.equal(state.drafts[readonly.id].minimized, false);
  state.sync('chat', [{ ...readonly, replySupported: true }], true, true);
  assert.equal(state.drafts[readonly.id].minimized, true, '已展示的只读请求在编辑期间取得回复权');
});

test('successful replies disappear immediately and stale snapshots cannot resurrect them', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  state.finish(state.begin(entry));
  assert.deepEqual(state.pending, []);
  state.sync('thread-a', []);
  state.sync('thread-a', [question()]);
  assert.deepEqual(state.pending, []);
  state.sync('thread-b', [question()]);
  assert.equal(state.pending.length, 1);
  state.sync('thread-a', [question()]);
  assert.deepEqual(state.pending, []);
  state.sync('thread-a', [question({ turnId: 'turn-2' })]);
  assert.equal(state.pending.length, 1);
});

test('in-flight submission cannot be duplicated and a failure preserves the answer for retry', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  const draft = state.drafts[entry.id];
  draft.choices.choice = -1;
  draft.text.choice = '另一个方式';
  const first = state.begin(entry);
  assert.equal(state.begin(entry), undefined);
  state.fail(first, '暂时无法连接', 'not-dispatched');
  assert.equal(draft.error, '暂时无法连接');
  assert.deepEqual(questionAnswers(entry, draft).choice, ['另一个方式']);
  assert.equal(state.pending.length, 1);
  const retry = state.begin(entry);
  assert.ok(retry);
  assert.equal(draft.error, '');
  state.finish(retry);
  assert.deepEqual(state.pending, []);
});

test('切换聊天隔离同 ID 请求，返回保留未提交答案，旧回执不影响新聊天', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  state.drafts[entry.id].text.details = '旧聊天答案';
  const submission = state.begin(entry);
  state.sync('thread-b', [question()]);
  assert.deepEqual(state.drafts[entry.id].text, {});
  state.finish(submission);
  assert.equal(state.pending.length, 1);
  assert.equal(state.drafts[entry.id].busy, false);
  assert.equal(state.drafts[entry.id].error, '');
  state.drafts[entry.id].text.details = '另一聊天答案';
  state.sync('thread-a', [entry]);
  assert.deepEqual(state.pending, []);
  state.sync('thread-b', [], false);
  assert.equal(state.visible[0].id, entry.id);
  assert.deepEqual(state.pending, []);
  assert.equal(state.begin(entry), undefined);
  state.sync('thread-b', [question()]);
  assert.equal(state.drafts[entry.id].text.details, '另一聊天答案');
});

test('返回聊天等待快照时不清草稿，真实请求清理与新轮次不继承旧答案', () => {
  const state = new InteractionReplyState(), entry = question({ source: 'async-message' });
  state.sync('thread-a', [entry]);
  const draft = state.drafts[entry.id];
  draft.text.details = '返回后继续写';
  draft.step = 1;
  state.sync('thread-b', [question()]);
  state.sync('thread-a', [], false);
  state.sync('thread-a', [entry]);
  assert.equal(state.drafts[entry.id], draft);
  assert.equal(draft.step, 1);
  assert.equal(draft.text.details, '返回后继续写');
  state.sync('thread-a', []);
  state.sync('thread-a', [entry]);
  assert.deepEqual(state.drafts[entry.id].text, {});
  state.drafts[entry.id].text.details = '旧轮次';
  state.sync('thread-a', [question({ turnId: 'new-turn' })]);
  assert.deepEqual(state.drafts[entry.id].text, {});
});

test('可主动切换多个请求并保留各自答案，提交时仍让位且不能重复发送', () => {
  const state = new InteractionReplyState(), first = question(), second = question({ id: 'second' });
  state.sync('chat', [first, second]);
  state.drafts[first.id].text.details = '第一项';
  state.select(second.id);
  assert.equal(state.active.id, second.id);
  state.drafts[second.id].text.details = '第二项';
  state.select(first.id);
  assert.equal(state.drafts[first.id].text.details, '第一项');
  const submission = state.begin(first);
  assert.equal(state.active.id, second.id);
  state.select(first.id);
  assert.equal(state.begin(first), undefined);
  state.finish(submission);
  assert.equal(state.active.id, second.id);
  assert.equal(state.drafts[second.id].text.details, '第二项');
});

test('批量刷新重排只沿用原请求已接受的题，保留选择并清理消失的草稿', () => {
  const state = new InteractionReplyState();
  let reads = 0;
  const batch = () => Array.from({ length: 24 }, (_, index) => ({
    ...question({ source: 'async-message' }),
    get id() { reads++; return `request-${index}`; },
  }));
  const previous = batch();
  for (const entry of previous.slice(0, 3)) entry.questions[0].deliveryStatus = 'accepted';
  state.sync('chat', previous);
  state.select('request-0');
  const draft = state.drafts['request-0'];
  draft.text.details = '继续填写';
  state.drafts['request-1'].text.details = '旧轮次';
  state.drafts['request-2'].text.details = '旧来源';

  const incoming = batch();
  incoming[1].turnId = 'turn-2';
  delete incoming[2].source;
  incoming.pop();
  reads = 0;
  state.sync('chat', incoming.reverse());
  assert.ok(reads <= (previous.length + incoming.length) * 6, `批量刷新读取了 ${reads} 次请求 ID`);
  assert.equal(state.entries[0].id, 'request-22');
  assert.equal(state.active.id, 'request-0');
  assert.equal(state.drafts['request-0'], draft);
  assert.deepEqual(questionAnswers(state.active, draft), { details: ['继续填写'] });
  for (const id of ['request-1', 'request-2']) {
    const entry = state.entries.find(value => value.id === id);
    assert.deepEqual(questionAnswers(entry, state.drafts[id]), { choice: [], details: [] });
  }
  assert.equal(state.drafts['request-23'], undefined);
});

test('a removed request closes immediately and cannot be submitted from its departing panel', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  state.sync('thread-a', []);
  assert.deepEqual(state.pending, []);
  assert.equal(state.begin(entry), undefined);
  state.sync('thread-a', [{ ...entry, replySupported: false }]);
  assert.equal(state.begin(entry), undefined, '同一请求已撤销回复权时也拒绝旧控件');
});

test('原生快照只确认异步问题，保留同聊天审批等待共享控制核对；新 generation 重新填写', () => {
  const state = new InteractionReplyState();
  const shared = question({ id: 'generation-1' });
  const native = question({ id: 'async-id', source: 'async-message' });
  state.sync('chat', [shared]);
  state.drafts[shared.id].text.details = '保留原审批草稿';
  state.sync('chat', [native], 'async');
  assert.equal(state.active.id, native.id);
  assert.deepEqual(state.pending, [native]);
  assert.equal(state.begin(shared), undefined);
  state.sync('chat', [], 'async');
  assert.equal(state.active.id, shared.id);
  assert.deepEqual(state.pending, []);
  assert.equal(state.drafts[shared.id].text.details, '保留原审批草稿');
  state.sync('chat', [shared]);
  assert.equal(state.drafts[shared.id].text.details, '保留原审批草稿');
  state.sync('chat', [question({ id: 'generation-2' })]);
  assert.equal(state.drafts[shared.id], undefined);
  assert.deepEqual(state.drafts['generation-2'].text, {});
  assert.equal(state.begin(shared), undefined);
});

test('custom answer overrides a radio choice only when explicitly selected, and blanks stay incomplete', () => {
  const state = new InteractionReplyState(), entry = question();
  state.sync('thread-a', [entry]);
  const draft = state.drafts[entry.id];
  draft.choices.choice = 0;
  draft.text.choice = '保留的草稿';
  assert.deepEqual(questionAnswers(entry, draft).choice, ['直接发送']);
  draft.choices.choice = -1;
  assert.deepEqual(questionAnswers(entry, draft).choice, ['保留的草稿']);
  draft.text.choice = '   ';
  assert.deepEqual(questionAnswers(entry, draft), { choice: [], details: [] });
});

test('异步问题在桌面部分回复后保留当前未答题与草稿，题号随剩余问题调整', () => {
  const state = new InteractionReplyState();
  const entry = question({ source: 'async-message' });
  state.sync('thread-a', [entry]);
  const draft = state.drafts[entry.id];
  draft.step = 1;
  draft.text.details = '尚未提交的答案';
  state.sync('thread-a', [{ ...entry, questions: entry.questions.slice(1) }]);
  assert.equal(state.drafts[entry.id], draft);
  assert.equal(draft.step, 0);
  assert.deepEqual(questionAnswers(state.pending[0], draft), { details: ['尚未提交的答案'] });
});

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/PendingInteractions.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'pending-interactions-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const settled = async () => { await vue.nextTick(); await setImmediate(); await vue.nextTick(); };
class AnswerTextarea {
  style = {};
  get scrollHeight() {
    // 已设的高度也会撑开滚动区，删字后须先恢复自动高度才能量到较小值。
    return Math.max(this.contentHeight, Number.parseInt(this.style.height, 10) || 0);
  }
}

function fixture(t, entries, responder = async () => ({ resolved: true }), initialProps = {}) {
  const props = vue.reactive({ threadId: 'isolated-chat', interactions: entries, ...initialProps });
  const calls = [], events = [], module = { exports: {} };
  const observers = new Map();
  new Function('require', 'module', 'exports', 'HTMLTextAreaElement', 'ResizeObserver', compiled)(name => {
    if (name === 'vue') return { ...vue, useId: () => 'questions-test' };
    if (name === './interactions') return interactions;
    if (name === '../../api') return {
      threadUrl: (id, action) => '/api/threads/' + id + '/' + action,
      request: async (url, options) => { calls.push({ url, ...options }); return responder(calls.length); },
    };
    return {};
  }, module, module.exports, AnswerTextarea, class ResizeObserver {
    constructor(notify) { this.notify = notify; }
    observe(panel) { this.panel = panel; observers.set(panel, this.notify); }
    disconnect() { observers.delete(this.panel); }
  });
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...event) => events.push(event) }));
  t.after(() => scope.stop());
  return { props, app, calls, events, scope, observers };
}

test('切换请求显示异步未答题、普通问题及服务来源，已接受题不再计入进度', async t => {
  const entry = question({ source: 'async-message' });
  const other = question({ id: 'other' });
  const form = { id: 'form', kind: 'form', server: 'demo-server', title: '确认', message: '选择范围', replySupported: true };
  const { app, props, calls } = fixture(t, [entry, other, form]);
  assert.deepEqual(app.requestOptions.value.map(option => option.label), [
    '异步问题 · 使用哪种方式？', 'Codex 问题 · 使用哪种方式？', 'demo-server · 选择范围',
  ]);
  assert.equal(app.answerStatus.value, '待答');
  app.skipQuestion();
  await settled();
  assert.equal(app.questionIndex.value, 1);
  assert.equal(app.requestOptions.value[0].label, '异步问题 · 补充要求？');
  await app.changeQuestion(0);
  assert.equal(app.answerStatus.value, '已跳过');
  await app.changeQuestion(1);
  app.draft.value.text.details = '隔离草稿';
  app.customInput();
  const updated = question({ source: 'async-message' });
  updated.questions[0].deliveryStatus = 'accepted';
  props.interactions = [updated, other, form];
  await settled();
  assert.equal(app.questionIndex.value, 0);
  assert.equal(app.questions.value.length, 1);
  assert.equal(app.answerStatus.value, '已填');
  assert.equal(app.requestOptions.value[0].label, '异步问题 · 补充要求？');
  props.ready = 'async';
  await settled();
  assert.match(app.requestOptions.value[1].label, /待核对/);
  assert.equal(calls.length, 0);
});

test('选项与自填回复可切回，组合输入、失去权限和恢复焦点不误提交', async t => {
  const { app, props, calls } = fixture(t, [question()], undefined, { keyboardOpen: true });
  const input = new AnswerTextarea();
  let focused = 0;
  input.focus = () => focused++;
  input.contentHeight = 150;
  app.answerInput.value = vue.markRaw(input);
  app.draft.value.text.choice = '保留的自填回复';
  app.customInput();
  app.selectOption(1);
  app.customInput({ isComposing: true });
  assert.equal(app.answerStatus.value, '已选 2');
  assert.deepEqual(questionAnswers(app.active.value, app.draft.value).choice, ['排队']);
  props.disabled = true;
  await settled();
  app.restoreAnswer();
  assert.equal(focused, 0);
  assert.equal(app.answerStatus.value, '已选 2');
  props.disabled = false;
  await settled();
  app.restoreAnswer();
  assert.equal(focused, 1);
  assert.equal(app.answerStatus.value, '已填');
  assert.equal(input.style.height, '96px');
  assert.deepEqual(questionAnswers(app.active.value, app.draft.value).choice, ['保留的自填回复']);
  assert.equal(calls.length, 0);
  await app.changeQuestion(1);
  app.draft.value.text.details = '合成补充';
  app.customInput();
  await app.submit();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [{ answers: { choice: ['保留的自填回复'], details: ['合成补充'] } }]);
});

test('请求到达保留编辑，主动展开后收起或电脑解决会恢复来源；切聊天放弃旧焦点', async t => {
  const f = fixture(t, []);
  let editing = true, restored = 0, focused = 0;
  f.props.composer = { isEditing: () => editing, captureFocus: () => editing ? () => { editing = true; restored++; } : undefined };
  f.app.responseBody.value = { focus() { focused++; } };
  const entry = question();
  f.props.interactions = [entry]; await settled();
  assert.equal(f.app.minimized.value, true);
  assert.equal(f.events.at(-1)[1].expanded, false);
  async function openFromEditor() {
    f.app.rememberEditor();
    editing = false;
    await f.app.expand();
    assert.equal(f.events.at(-1)[1].expanded, true);
  }
  await openFromEditor();
  f.app.minimize(); await settled();
  assert.equal(restored, 1);
  await openFromEditor();
  f.props.interactions = []; await settled();
  assert.equal(restored, 2);
  await f.app.submit(); assert.equal(f.calls.length, 0);
  f.props.interactions = [entry]; await settled();
  await openFromEditor();
  f.props.threadId = 'other'; f.props.ready = false; f.props.interactions = []; await settled();
  assert.equal(restored, 2);
  assert.equal(focused, 3);
});

async function openQuestionFromEditor(t, entries) {
  const { app, props, calls, events } = fixture(t, []);
  const editor = {}, answer = {};
  const document = { body: {}, activeElement: editor };
  const restoreEditor = t.mock.fn(() => { document.activeElement = editor; });
  props.composer = {
    isEditing: () => document.activeElement === editor,
    captureFocus: () => document.activeElement === editor ? restoreEditor : undefined,
  };
  app.panel.value = vue.markRaw({
    ownerDocument: document,
    contains: node => node === answer || node === app.requestPicker.value,
    focus() { document.activeElement = answer; },
  });
  props.interactions = entries;
  await settled();
  await app.expand();
  assert.equal(document.activeElement, answer);
  return { app, props, calls, events, document, editor, restoreEditor };
}

test('收起或电脑解决后，已进入队列编辑的焦点不被旧回调抢走', async t => {
  const entry = question();
  const { app, props, document, editor } = await openQuestionFromEditor(t, [entry]);
  const queueEditor = {};
  app.draft.value.text.choice = '收起前的作答';
  app.minimize();
  document.activeElement = queueEditor;
  await settled();
  assert.equal(document.activeElement, queueEditor);
  assert.equal(app.draft.value.text.choice, '收起前的作答');

  document.activeElement = editor;
  await app.expand();
  props.interactions = [];
  // 清理请求的监听器已排入回焦，下一次微任务才执行。
  await vue.nextTick();
  document.activeElement = queueEditor;
  await settled();
  app.afterClose();
  assert.equal(document.activeElement, queueEditor);
  assert.equal(app.replies.drafts[entry.id], undefined);
  assert.equal(app.entry.value, undefined);
});

test('收起后在回焦前切换聊天，返回原聊天仍保留未提交答案', async t => {
  const entry = question();
  const { app, props, document } = await openQuestionFromEditor(t, [entry]);
  app.draft.value.text.choice = '原聊天的答案';
  app.minimize();
  document.activeElement = document.body;
  props.threadId = 'other';
  props.interactions = [];
  await settled();
  assert.equal(document.activeElement, document.body);
  props.threadId = 'isolated-chat';
  props.interactions = [entry];
  await settled();
  assert.equal(app.draft.value.text.choice, '原聊天的答案');
});

test('切换到可答或只读请求后，新卡片的选择器保留焦点，原问题保留答案', async t => {
  for (const replySupported of [true, false]) {
    const entry = question(), next = question({ id: 'next', replySupported });
    const { app, document, restoreEditor } = await openQuestionFromEditor(t, [entry, next]);
    app.draft.value.text.choice = '未提交的作答';
    const picker = { focus() { document.activeElement = picker; } };
    // 按 requestKey 换卡，渲染完成后两个模板引用都指向新卡片。
    vue.watch(app.active, () => {
      app.panel.value = vue.markRaw({ ownerDocument: document, contains: node => node === picker });
      app.requestPicker.value = picker;
    }, { flush: 'post', once: true });
    if (replySupported) app.minimize();
    await app.selectRequest({ target: { value: next.id } });
    await settled();
    assert.equal(app.active.value.id, next.id);
    assert.equal(restoreEditor.mock.callCount(), 0, '换卡期间也不能短暂抢回焦点');
    assert.equal(document.activeElement, picker);
    assert.equal(app.replies.drafts[entry.id].text.choice, '未提交的作答');
  }
});

test('同一请求转只读或待确认时不抢选择器焦点，恢复可答后保留题号和两题答案', async t => {
  for (const deliveryStatus of [null, 'unknown']) {
    const entry = question({ deliveryStatus: null });
    const other = question({ id: 'other', replySupported: false });
    const { app, props, calls, events, document, restoreEditor } = await openQuestionFromEditor(t, [entry, other]);
    const draft = app.draft.value;
    draft.choices.choice = 1;
    draft.step = 1;
    draft.text.details = '未提交的补充';
    app.requestPicker.value = {};
    document.activeElement = app.requestPicker.value;

    props.interactions = [{ ...entry, replySupported: false, deliveryStatus }, other];
    await settled();
    assert.equal(app.active.value.id, entry.id);
    assert.equal(events.at(-1)[1].expanded, false);
    assert.equal(restoreEditor.mock.callCount(), 0);
    assert.equal(document.activeElement, app.requestPicker.value);
    await app.submit();

    props.interactions = [entry, other];
    await settled();
    assert.equal(events.at(-1)[1].expanded, true);
    assert.equal(document.activeElement, app.requestPicker.value);
    assert.equal(app.draft.value, draft);
    assert.equal(app.question.value.id, 'details');
    assert.deepEqual(questionAnswers(entry, draft), { choice: ['排队'], details: ['未提交的补充'] });
    assert.equal(calls.length, 0);
  }
});

test('转只读移除作答框后恢复普通输入，恢复可答时等待主动展开', async t => {
  const entry = question();
  const { app, props, calls, document, editor, restoreEditor } = await openQuestionFromEditor(t, [entry]);
  app.draft.value.text.choice = '保留自由回复';
  vue.watch(app.active, () => { document.activeElement = document.body; }, { flush: 'post', once: true });
  props.interactions = [{ ...entry, replySupported: false }];
  await settled();
  assert.equal(restoreEditor.mock.callCount(), 1);
  assert.equal(document.activeElement, editor);

  props.interactions = [entry];
  await settled();
  assert.equal(app.minimized.value, true);
  assert.equal(document.activeElement, editor);
  await app.expand();
  assert.equal(app.minimized.value, false);
  assert.equal(app.draft.value.text.choice, '保留自由回复');
  assert.equal(calls.length, 0);
});

test('提交中快照归还普通输入焦点，结果未知禁止重发，明确未投递可恢复原答案', async t => {
  for (const deliveryStatus of ['unknown', null]) {
    const entry = question();
    const { app, props, calls, document, editor, restoreEditor } = await openQuestionFromEditor(t, [entry]);
    app.selectOption(1);
    await app.changeQuestion(1);
    app.draft.value.text.details = '原来的补充';
    props.interactions = [{ ...entry, replySupported: false, deliveryStatus: 'dispatching' }];
    await settled();
    assert.equal(app.deliveryLabel.value, '回复正在提交');
    assert.equal(document.activeElement, editor);
    await app.submit();
    assert.equal(calls.length, 0);

    props.interactions = [{ ...entry, replySupported: deliveryStatus === null, deliveryStatus }];
    await settled();
    assert.equal(restoreEditor.mock.callCount(), 1);
    assert.equal(document.activeElement, editor);
    assert.equal(app.minimized.value, true);
    assert.equal(calls.length, 0);
    await app.expand();
    assert.equal(app.minimized.value, false);
    if (deliveryStatus === 'unknown') {
      assert.equal(app.deliveryLabel.value, '回复结果待确认');
      await app.submit();
      assert.equal(calls.length, 0);
    } else {
      assert.equal(app.question.value.id, 'details');
      await app.submit();
      assert.deepEqual(calls.map(call => JSON.parse(call.body)), [
        { answers: { choice: ['排队'], details: ['原来的补充'] } },
      ]);
    }
  }
});

test('桌面处理另一项后，持焦选择器卸载只回到同一卡片，保持原题和草稿', async t => {
  for (const mode of ['展开', '收起', '发送中', '已移焦', '换卡', '不可交互']) {
    const entry = question();
    const { app, props, calls } = fixture(t, [entry, question({ id: 'other', replySupported: false })]);
    const draft = app.draft.value;
    draft.step = 1;
    draft.text.details = '保留当前作答';
    draft.minimized = mode === '收起';
    draft.busy = mode === '发送中';
    const picker = vue.markRaw({});
    const document = { body: {}, activeElement: picker };
    const focus = t.mock.fn(function () { document.activeElement = this; });
    const section = vue.markRaw({ ownerDocument: document, closest: () => mode === '不可交互' ? {} : null, focus });
    const button = vue.markRaw({ focus });
    app.panel.value = section;
    app.requestPicker.value = picker;
    if (draft.minimized) app.reopen.value = button;
    else if (!draft.busy) app.closeButton.value = button;
    await settled();

    // 模拟渲染移除选择器，回焦前用户可能已经移到其他控件。
    const editor = {};
    vue.watch(() => app.visibleRequests.value.length, () => {
      app.requestPicker.value = undefined;
      document.activeElement = mode === '已移焦' ? editor : document.body;
      if (mode === '换卡') app.panel.value = vue.markRaw({ ownerDocument: document, focus });
    }, { flush: 'post', once: true });
    if (mode === '换卡') props.threadId = 'other-chat';
    props.interactions = [entry];
    await settled();
    if (['已移焦', '换卡', '不可交互'].includes(mode)) {
      assert.equal(focus.mock.callCount(), 0, mode);
      assert.equal(document.activeElement, mode === '已移焦' ? editor : document.body);
    } else {
      assert.equal(focus.mock.callCount(), 1, mode);
      assert.deepEqual(focus.mock.calls[0].arguments, [{ preventScroll: true }]);
      assert.equal(document.activeElement, draft.busy ? section : button);
    }
    if (mode !== '换卡') {
      assert.equal(app.question.value.id, 'details');
      assert.equal(app.draft.value.text.details, '保留当前作答');
      assert.equal(app.minimized.value, mode === '收起');
    }
    assert.equal(calls.length, 0);
  }
});

test('同聊天电脑处理选中的审批后，旧选择器不抢焦或滚动，剩余问题保留原题和答案', async t => {
  for (const moved of [false, true]) {
    const entry = question();
    const approval = { id: 'command', kind: 'approval', title: '确认命令', replySupported: true };
    const { app, props, calls, observers } = fixture(t, [entry, approval]);
    app.selectOption(1);
    await app.changeQuestion(1);
    app.draft.value.text.details = '第二题草稿';
    await app.selectRequest({ target: { value: approval.id } });
    assert.equal(app.active.value.id, approval.id);

    const picker = vue.markRaw({});
    const document = { body: {}, activeElement: picker };
    const focus = t.mock.fn(function () { document.activeElement = this; });
    const scroll = t.mock.fn();
    const oldPanel = vue.markRaw({ ownerDocument: document, closest: () => null, focus });
    app.panel.value = oldPanel;
    app.requestPicker.value = picker;
    props.keyboardOpen = true;
    await settled();
    assert.equal(observers.has(oldPanel), true);

    const target = moved ? {} : document.body;
    const input = vue.markRaw({ focus, scrollIntoView: scroll });
    const panel = vue.markRaw({
      ownerDocument: document, focus, scrollTop: 24, scrollHeight: 320, scrollTo: scroll,
      querySelector: selector => selector.includes(':focus') && document.activeElement !== input ? null : input,
    });
    // 同一聊天换了请求，渲染时整张卡片和选择器一起卸载。
    vue.watch(() => app.visibleRequests.value.length, () => {
      app.requestPicker.value = undefined;
      app.panel.value = panel;
      app.closeButton.value = { focus };
      app.answerInput.value = input;
      app.responseBody.value = { focus, scrollTo: scroll, scrollIntoView: scroll };
      document.activeElement = target;
    }, { flush: 'post', once: true });
    props.interactions = [entry];
    await settled();
    assert.equal(observers.has(oldPanel), false);
    observers.get(panel)();
    assert.equal(focus.mock.callCount(), 0);
    assert.equal(document.activeElement, target);
    assert.equal(scroll.mock.callCount(), 0);
    assert.equal(panel.scrollTop, 24);
    assert.equal(app.replies.drafts[approval.id], undefined);
    assert.equal(app.active.value.id, entry.id);
    assert.equal(app.question.value.id, 'details');
    assert.deepEqual(questionAnswers(entry, app.draft.value), { choice: ['排队'], details: ['第二题草稿'] });
    assert.equal(calls.length, 0);
  }
});

test('切请求和展开等待渲染时，保留已转到队列编辑或选择器的焦点', async t => {
  const next = question({ id: 'next' });
  const { app, document } = await openQuestionFromEditor(t, [question(), next]);
  const queueEditor = {};
  const picker = { focus() { document.activeElement = picker; } };
  app.requestPicker.value = picker;
  const selecting = app.selectRequest({ target: { value: next.id } });
  document.activeElement = queueEditor;
  await selecting;
  assert.equal(app.active.value.id, next.id);
  assert.equal(document.activeElement, queueEditor);

  app.minimize();
  await settled();
  const expanding = app.expand();
  document.activeElement = picker;
  await expanding;
  assert.equal(app.minimized.value, false);
  assert.equal(document.activeElement, picker);
});

test('切请求后立即收起或进入有同编号请求的聊天，迟到的选择器回焦失效', async t => {
  const entry = question(), next = question({ id: 'next' });
  const { app, props } = fixture(t, [entry, next]);
  const focus = t.mock.fn();
  app.requestPicker.value = { focus };
  vue.watch(app.active, () => app.minimize(), { flush: 'post', once: true });
  await app.selectRequest({ target: { value: next.id } });
  assert.equal(app.minimized.value, true);
  assert.equal(focus.mock.callCount(), 0);

  const selecting = app.selectRequest({ target: { value: entry.id } });
  props.threadId = 'other';
  props.interactions = [entry, next];
  await selecting;
  assert.equal(app.active.value.id, entry.id);
  assert.equal(app.minimized.value, false);
  assert.equal(focus.mock.callCount(), 0);
});

test('工作区打开目标请求可从页面主体回焦，换聊天后不展开同编号请求', async t => {
  const entry = question(), next = question({ id: 'next' });
  const { app, props, document, editor } = await openQuestionFromEditor(t, [entry, next]);
  const answer = document.activeElement;
  app.minimize();
  await settled();
  const opening = app.showRequest(next.id);
  document.activeElement = document.body;
  await opening;
  assert.equal(app.active.value.id, next.id);
  assert.equal(app.replies.drafts[entry.id].minimized, true);
  assert.equal(document.activeElement, answer);

  app.minimize();
  await settled();
  assert.equal(document.activeElement, editor);
  const switching = app.showRequest(entry.id);
  props.threadId = 'other';
  props.interactions = [entry, next];
  await switching;
  assert.equal(app.active.value.id, entry.id);
  assert.equal(app.minimized.value, true);
  assert.equal(document.activeElement, editor);
});

test('工作区打开请求时同编号换轮，旧操作不聚焦新卡片，再次选择仍可回焦', async t => {
  const entry = question(), next = question({ id: 'next' });
  const { app, props, document } = await openQuestionFromEditor(t, [entry, next]);
  const newBody = { focus() { document.activeElement = newBody; } };
  const opening = app.showRequest(next.id);
  document.activeElement = document.body;
  props.interactions = [entry, { ...next, turnId: 'turn-2' }];
  app.responseBody.value = newBody;
  await opening;
  assert.equal(app.active.value.turnId, 'turn-2');
  assert.equal(app.minimized.value, false);
  assert.equal(document.activeElement, document.body);

  await app.showRequest(next.id);
  assert.equal(document.activeElement, newBody);
});

test('回复权限撤销时归还普通输入焦点，恢复后主动展开才继续原题', async t => {
  const entry = question();
  const { app, props, calls, events, document, editor, restoreEditor } = await openQuestionFromEditor(t, [entry]);
  app.selectOption(1);
  await app.changeQuestion(1);
  app.draft.value.text.details = '保留答案';
  app.customInput();
  // 模拟作答框被禁用后焦点退到页面主体的情况。
  vue.watch(() => props.disabled, () => { document.activeElement = document.body; }, { flush: 'post', once: true });
  props.disabled = true;
  await settled();
  assert.equal(document.activeElement, editor);
  assert.equal(events.at(-1)[1].expanded, false);
  app.advance();

  props.disabled = false;
  await settled();
  assert.equal(restoreEditor.mock.callCount(), 1);
  assert.equal(document.activeElement, editor);
  assert.equal(app.minimized.value, true);
  assert.equal(events.at(-1)[1].expanded, false);
  await app.expand();
  assert.equal(events.at(-1)[1].expanded, true);
  assert.equal(app.question.value.id, 'details');
  assert.deepEqual(questionAnswers(entry, app.draft.value), { choice: ['排队'], details: ['保留答案'] });
  assert.equal(calls.length, 0);
});

test('组件切换聊天等待真实快照时保留草稿，返回后恢复并清理已结束请求', async t => {
  const f = fixture(t, [question({ source: 'async-message' })]);
  f.app.draft.value.step = 1;
  f.app.draft.value.text.details = '切换前写了一半';
  f.props.threadId = 'other-chat'; f.props.ready = false; f.props.interactions = [];
  await settled();
  f.props.interactions = [question()]; f.props.ready = true;
  await settled();
  assert.deepEqual(f.app.draft.value.text, {});
  f.app.draft.value.text.details = '另一个聊天';
  f.props.threadId = 'isolated-chat'; f.props.ready = false; f.props.interactions = [];
  await settled();
  assert.equal(f.app.checking.value, true);
  assert.equal(f.app.active.value.id, 'request-1');
  assert.equal(f.events.at(-1)[1].expanded, false);
  f.props.interactions = [question({ source: 'async-message' })]; f.props.ready = true;
  await settled();
  assert.equal(f.app.draft.value.step, 1);
  assert.equal(f.app.draft.value.text.details, '切换前写了一半');
  f.props.interactions = [];
  await settled();
  assert.equal(f.app.active.value, undefined);
  assert.equal(f.app.replies.drafts['request-1'], undefined);
});

test('进入新聊天后重建原问题面板，旧提交明确未投递时等原请求核实后再重试', async t => {
  const pending = Promise.withResolvers();
  const original = fixture(t, [question()], () => pending.promise);
  original.app.selectOption(1);
  await original.app.changeQuestion(1);
  original.app.draft.value.text.details = '保留两题回答';
  const sending = original.app.submit();
  await settled();
  original.scope.stop();

  const { app, props, calls, events } = fixture(t, [], undefined, { state: original.app.replies, ready: false });
  assert.equal(app.draft.value.busy, true);
  pending.reject(Object.assign(new Error('未投递，请重试'), { outcome: 'not-dispatched' }));
  await sending;
  await settled();
  assert.equal(app.checking.value, true);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  await app.submit();
  assert.equal(calls.length, 0);

  props.interactions = [question()];
  props.ready = true;
  await settled();
  assert.equal(app.replyNotice.value, '未投递，请重试');
  assert.equal(app.draft.value.step, 1);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: true });
  assert.equal(calls.length, 0);
  await app.submit();
  assert.equal(original.calls.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body), { answers: { choice: ['排队'], details: ['保留两题回答'] } });
  assert.equal(app.active.value, undefined);
});

test('断线和历史空卡只进入核对，保留原草稿；重新连接时保留编辑，电脑已解决才移除', async t => {
  const entry = question();
  const f = fixture(t, [entry]);
  f.app.selectOption(0);
  f.app.draft.value.text.details = '手机已填写';
  f.props.ready = false; await settled();
  assert.equal(f.app.checking.value, true);
  assert.equal(f.events.at(-1)[1].expanded, false);
  await f.app.submit();
  f.props.interactions = []; await settled();
  assert.equal(f.app.active.value.id, entry.id);
  assert.equal(f.app.draft.value.text.details, '手机已填写');
  f.props.composer = { isEditing: () => true };
  f.props.interactions = [question()]; f.props.ready = true; await settled();
  assert.equal(f.app.checking.value, false);
  assert.equal(f.app.minimized.value, true);
  assert.equal(f.app.draft.value.choices.choice, 0);
  f.props.ready = false; await settled();
  f.props.ready = true; f.props.interactions = []; await settled();
  assert.equal(f.app.active.value, undefined);
  assert.equal(f.app.replies.drafts[entry.id], undefined);
  assert.equal(f.calls.length, 0);
});

test('同一检查点恢复时不重新应用提交前的未投递状态，已提交答案仍要等待核对', async t => {
  const entry = question({ deliveryStatus: null });
  const f = fixture(t, [entry], async () => ({ resolved: false }));
  f.app.selectOption(0); f.app.draft.value.text.details = '已答过';
  await f.app.submit(); await settled();
  for (const ready of [false, true]) {
    f.props.ready = ready; await settled();
    assert.equal(f.app.draft.value.deliveryStatus, 'confirming');
    await f.app.submit();
  }
  assert.equal(f.calls.length, 1);
  f.props.interactions = [question({ deliveryStatus: null })]; await settled();
  assert.equal(f.app.draft.value.deliveryStatus, undefined, '新快照明确未投递才可重新答复');
});

test('切题后聚焦并滚动新题，保留第一题选择', async t => {
  const f = fixture(t, [question()]);
  const focused = [], scrolled = [];
  f.app.responseBody.value = {
    focus: options => focused.push(options),
    closest: () => null,
    scrollIntoView: options => scrolled.push(options),
  };
  f.app.selectOption(0);
  await f.app.changeQuestion(1);
  assert.equal(f.app.question.value.id, 'details');
  assert.equal(f.app.draft.value.choices.choice, 0);
  assert.equal(f.app.draft.value.text.details, undefined);
  assert.deepEqual(focused, [{ preventScroll: true }]);
  assert.deepEqual(scrolled, [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }]);
});

test('inert 问题卡切题时不聚焦或滚动', async t => {
  const f = fixture(t, [question()]);
  const focused = [], scrolled = [];
  f.app.responseBody.value = {
    focus: options => focused.push(options),
    closest: () => ({}),
    scrollIntoView: options => scrolled.push(options),
  };
  f.app.selectOption(0);
  await f.app.changeQuestion(1);
  assert.equal(f.app.question.value.id, 'details');
  assert.equal(f.app.draft.value.choices.choice, 0);
  assert.deepEqual(focused, []);
  assert.deepEqual(scrolled, []);
});

test('长答案限制输入框高度，删短后重新测量并保留自填内容', async t => {
  const { app, calls } = fixture(t, [question()]);
  const field = vue.markRaw(new AnswerTextarea());
  field.contentHeight = 180;
  app.answerInput.value = field;
  app.draft.value.text.choice = '多行回答\n'.repeat(8);
  app.customInput();
  await settled();
  assert.equal(field.style.height, '96px');

  field.contentHeight = 44;
  app.draft.value.text.choice = '精简回答';
  await settled();
  assert.equal(field.style.height, '44px');
  assert.deepEqual(questionAnswers(app.active.value, app.draft.value).choice, ['精简回答']);
  assert.equal(calls.length, 0);
});

test('键盘未收起时移焦到列表再返回同卡，分段回调只滚动重新持焦的自填框', async t => {
  const { app, props, observers, calls, scope } = fixture(t, [question()]);
  const scrolls = [];
  const focus = t.mock.fn(function () { document.activeElement = this; });
  const fields = {
    choice: { focus, scrollIntoView: () => scrolls.push('choice') },
    details: { focus, scrollIntoView: () => scrolls.push('details') },
  };
  const document = { body: {}, activeElement: fields.choice };
  const chat = { inert: false };
  const panel = vue.markRaw({
    ownerDocument: document,
    closest: selector => selector === '[inert]' && chat.inert ? chat : null,
    querySelector(selector) {
      const field = fields[app.question.value.id];
      return selector.includes(':focus') && document.activeElement !== field ? null : field;
    },
  });
  app.panel.value = panel;
  props.keyboardOpen = true;
  app.draft.value.text.choice = '保留自填答案';
  app.customInput();
  app.keepFocusedRequest();
  await settled();
  observers.get(panel)();

  const search = {};
  chat.inert = true;
  document.activeElement = search;
  observers.get(panel)();
  assert.equal(document.activeElement, search);
  chat.inert = false;
  document.activeElement = document.body;
  observers.get(panel)();
  assert.deepEqual(scrolls, ['choice']);
  assert.equal(focus.mock.callCount(), 0);

  await app.changeQuestion(1);
  document.activeElement = fields.details;
  app.keepFocusedRequest();
  observers.get(panel)();
  assert.deepEqual(scrolls, ['choice', 'details']);
  assert.equal(document.activeElement, fields.details);
  assert.equal(app.draft.value.text.choice, '保留自填答案');
  // 新建聊天会直接卸载问题面板，不能依赖收键盘事件清理监听。
  scope.stop();
  assert.equal(observers.size, 0);
  assert.equal(calls.length, 0);
});

test('键盘分段升起只滚动当前卡片的持焦输入，换卡和收键盘后停止监听旧卡', async t => {
  const { app, props, observers, calls } = fixture(t, [question()]);
  const scrolls = [];
  let focused = { scrollIntoView: options => scrolls.push(['第一张', options]) };
  const first = vue.markRaw({ querySelector: () => focused });
  app.panel.value = first;
  props.keyboardOpen = true;
  app.keepFocusedRequest();
  await settled();
  observers.get(first)();
  focused = null;
  observers.get(first)();
  assert.equal(scrolls.length, 1);

  const field = { scrollIntoView: options => scrolls.push(['第二张', options]) };
  const second = vue.markRaw({ querySelector: () => field });
  props.interactions = [question({ id: 'next' })];
  app.panel.value = second;
  await settled();
  assert.equal(observers.has(first), false);
  app.keepFocusedRequest();
  assert.equal(app.replying.value, true);
  observers.get(second)();
  assert.deepEqual(scrolls, [
    ['第一张', { block: 'nearest', inline: 'nearest' }],
    ['第二张', { block: 'nearest', inline: 'nearest' }],
  ]);

  props.keyboardOpen = false;
  await settled();
  assert.equal(observers.size, 0);
  assert.equal(app.replying.value, false);
  assert.equal(calls.length, 0);
});

test('短屏切题时外层问题卡滚到卡底，保留第一题选择', async t => {
  const f = fixture(t, [question()]);
  f.props.keyboardOpen = true;
  const focused = [], scrolled = [], panelScrolls = [];
  f.app.panel.value = { ownerDocument: { activeElement: null }, scrollHeight: 320, scrollTo: options => panelScrolls.push(options) };
  f.app.responseBody.value = {
    focus: options => focused.push(options),
    closest: () => null,
    scrollIntoView: options => scrolled.push(options),
  };
  f.app.selectOption(0);
  await f.app.changeQuestion(1);
  assert.equal(f.app.draft.value.choices.choice, 0);
  assert.deepEqual(focused, [{ preventScroll: true }]);
  assert.deepEqual(scrolled, [{ block: 'nearest', inline: 'nearest', behavior: 'instant' }]);
  assert.deepEqual(panelScrolls, [{ top: 320, behavior: 'instant' }]);
});

test('切题等待更新时移焦、换请求或换题，旧回调不聚焦也不滚动', async t => {
  const entry = question(), next = question({ id: 'next' });
  const replacement = question({ questions: [entry.questions[0], { ...entry.questions[1], id: 'other' }] });
  for (const [change, update, expectedRequest, expectedQuestion] of [
    ['移焦', ({ document, editor }) => { document.activeElement = editor; }, entry.id, 'details'],
    ['换请求', ({ app }) => app.replies.select(next.id), next.id, 'choice'],
    ['换题号', ({ app }) => { app.draft.value.step = 0; }, entry.id, 'choice'],
    ['同位置换题', ({ props }) => { props.interactions = [replacement, next]; }, entry.id, 'other'],
  ]) {
    const { app, props, calls } = fixture(t, [entry, next]);
    const document = { activeElement: {}, body: {} }, editor = {};
    const focus = t.mock.fn(), scroll = t.mock.fn();
    props.keyboardOpen = true;
    app.panel.value = vue.markRaw({ ownerDocument: document, scrollHeight: 320, scrollTo: scroll });
    app.responseBody.value = { closest: () => null, focus, scrollIntoView: scroll };
    app.selectOption(0);
    const changing = app.changeQuestion(1);
    update({ app, props, document, editor });
    const focused = document.activeElement;
    await changing;
    assert.equal(document.activeElement, focused);
    assert.equal(app.active.value.id, expectedRequest, change);
    assert.equal(app.question.value.id, expectedQuestion, change);
    assert.equal(app.replies.drafts[entry.id].choices.choice, 0);
    assert.equal(focus.mock.callCount(), 0, change);
    assert.equal(scroll.mock.callCount(), 0, change);
    assert.equal(calls.length, 0);
  }
});

test('异步跳过只清当前题并进入下一题，最后提交实际答案和明确跳过的题目', async t => {
  // 沿用桥接 async_pending 的分组编号和题号，只有 URL 路径段需要编码。
  const entry = question({ source: 'async-message', id: '["request_user_input_async","async-item"]' });
  const [choice, details] = entry.questions;
  choice.id = '["request_user_input_async","async-item",0]';
  details.id = '["request_user_input_async","async-item",1]';
  const f = fixture(t, [entry]);
  f.app.selectOption(0);
  f.app.skipQuestion();
  await settled();
  assert.equal(f.app.draft.value.step, 1);
  assert.deepEqual(f.app.draft.value.skipped, { [choice.id]: true });
  assert.equal(f.app.draft.value.choices[choice.id], undefined);
  assert.equal(f.calls.length, 0);
  f.app.draft.value.text[details.id] = '保留发送与停止';
  f.app.customInput();
  await f.app.submit();
  await settled();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].url, '/api/threads/isolated-chat/interactions/%5B%22request_user_input_async%22%2C%22async-item%22%5D');
  assert.deepEqual(JSON.parse(f.calls[0].body), { answers: { [details.id]: ['保留发送与停止'] }, skipped: [choice.id] });
  assert.equal(f.app.active.value, undefined);
});

test('最后一题跳过时发送前面答案，失败保留选择和跳过状态供重试', async t => {
  const entries = [question({ source: 'async-message' }), question({ id: 'next-request' })];
  const f = fixture(t, entries, async count => { if (count === 1) throw Object.assign(new Error('连接暂时失败'), { outcome: 'not-dispatched' }); return { resolved: true }; });
  f.app.selectOption(1);
  await f.app.changeQuestion(1);
  f.app.draft.value.text.details = '跳过时应清除这题草稿';
  f.app.skipQuestion();
  await settled();
  assert.equal(f.app.draft.value.error, '连接暂时失败');
  assert.equal(f.app.draft.value.choices.choice, 1);
  assert.equal(f.app.draft.value.text.details, undefined);
  assert.deepEqual(f.app.draft.value.skipped, { details: true });
  f.app.skipQuestion();
  await settled();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(JSON.parse(f.calls[1].body), { answers: { choice: ['排队'] }, skipped: ['details'] });
  assert.equal(f.app.active.value.id, 'next-request');
  assert.equal(f.events.at(-1)[1].expanded, true);
});

test('异步全部跳过只在当前页隐藏，原生跳过全部仍提交，重开页面可答原异步问题', async t => {
  const native = question({ id: 'native-request' });
  native.questions[1].secret = true;
  const entries = [question({ source: 'async-message' }), native];
  const f = fixture(t, entries);
  f.app.skipQuestion();
  await settled();
  f.app.skipQuestion();
  await settled();
  assert.equal(f.calls.length, 0);
  assert.equal(f.app.active.value.id, 'native-request');
  f.props.interactions = structuredClone(entries);
  await settled();
  assert.equal(f.app.active.value.id, 'native-request');
  f.app.selectOption(0);
  f.app.advance();
  await settled();
  assert.equal(f.app.question.value.id, 'details');
  f.app.draft.value.text.details = '不随跳过发送的合成内容';
  f.app.customInput();
  assert.equal(f.app.currentAnswered.value, true);
  f.app.skipQuestion();
  await settled();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(JSON.parse(f.calls[0].body), { skip: true });
  assert.equal(f.app.active.value, undefined);
  f.scope.stop();

  // 同一页重建面板沿用 App 的状态，重新打开页面只收到电脑仍在等待的异步问题。
  const remaining = [entries[0]];
  const remounted = fixture(t, remaining, undefined, { state: f.app.replies });
  assert.equal(remounted.app.active.value, undefined);
  assert.equal(remounted.calls.length, 0);
  const reopened = fixture(t, remaining);
  assert.equal(reopened.app.active.value.id, entries[0].id);
  assert.equal(reopened.app.question.value.id, 'choice');
  assert.deepEqual(reopened.app.draft.value.skipped, {});
  assert.equal(reopened.app.inactive.value, false);
  assert.equal(reopened.calls.length, 0);
});

test('部分跳过明确未投递后，返回补选保留后题答案，主动重试只发送完整答案', async t => {
  const entry = question({ source: 'async-message', id: '["request_user_input_async","async-item"]' });
  const notice = '请完成每个问题后再发送回复。';
  const { app, calls } = fixture(t, [entry], count => {
    if (count === 1) throw Object.assign(new Error(notice), { outcome: 'not-dispatched' });
    return { resolved: false, deliveryStatus: 'accepted' };
  });
  app.skipQuestion();
  await settled();
  app.draft.value.text.details = '保留既有行为';
  app.customInput();
  app.advance();
  await settled();
  assert.deepEqual(JSON.parse(calls[0].body), { answers: { details: ['保留既有行为'] }, skipped: ['choice'] });
  assert.equal(app.replyNotice.value, notice);
  assert.equal(app.minimized.value, false);
  assert.equal(app.question.value.id, 'details');

  await app.changeQuestion(0);
  assert.equal(app.question.value.id, 'choice');
  assert.equal(app.currentAnswered.value, false);
  app.selectOption(0);
  app.advance();
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.text.details, '保留既有行为');
  assert.equal(app.replyNotice.value, '');
  assert.equal(calls.length, 1);
  app.advance();
  await settled();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, calls[0].url);
  assert.deepEqual(JSON.parse(calls[1].body), { answers: { choice: ['直接发送'], details: ['保留既有行为'] } });
  assert.equal(app.active.value, undefined);
});

test('共享快照切到 desktop-poll 时保留未发送草稿，主动补选后才发送完整答案', async t => {
  const entry = question({ source: 'async-message' });
  const { app, props, calls } = fixture(t, [entry]);
  app.skipQuestion();
  await settled();
  assert.equal(app.question.value.id, 'details');
  app.draft.value.text.details = '切换前尚未发送的补充';
  app.customInput();

  // 原生降级快照关闭逐题跳过入口，但不应替用户提交当前草稿。
  props.ready = 'async';
  props.interactions = [{ ...entry, skipSupported: false }];
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.text.details, '切换前尚未发送的补充');
  assert.equal(calls.length, 0);

  await app.changeQuestion(0);
  app.selectOption(1);
  assert.deepEqual(app.draft.value.skipped, {});
  app.advance();
  await settled();
  assert.equal(app.question.value.id, 'details');
  app.advance();
  await settled();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [
    { answers: { choice: ['排队'], details: ['切换前尚未发送的补充'] } },
  ]);
  assert.equal(app.active.value, undefined);
});
test('回到已跳过题改为自填，空白不能前进，填写后只发送两题答案', async t => {
  const { app, calls } = fixture(t, [question({ source: 'async-message' })]);
  app.skipQuestion();
  await settled();
  app.draft.value.text.details = '已写好的补充';
  app.customInput();
  await app.changeQuestion(0);
  const details = app.draft.value.text.details;
  const readDetails = t.mock.fn(() => details);
  Object.defineProperty(app.draft.value.text, 'details', { get: readDetails });
  app.draft.value.text.choice = '   ';
  app.customInput();
  app.advance();
  await settled();
  assert.equal(app.question.value.id, 'choice');
  assert.equal(app.currentAnswered.value, false);
  assert.equal(calls.length, 0);

  app.draft.value.text.choice = '  手动确认  ';
  app.customInput();
  assert.equal(app.currentAnswered.value, true);
  assert.equal(readDetails.mock.callCount(), 0, '当前题从空白改为有效回复时不读取下一题的答案');
  app.advance();
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.text.details, '已写好的补充');
  assert.equal(calls.length, 0);
  app.advance();
  await settled();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [
    { answers: { choice: ['手动确认'], details: ['已写好的补充'] } },
  ]);
});

test('短屏收起时切题的迟到回调不抢焦点，答案和题目状态保留', async t => {
  const f = fixture(t, [question()]);
  f.props.keyboardOpen = true;
  const focused = [], scrolled = [];
  f.app.responseBody.value = {
    focus: options => focused.push(options),
    closest: () => null,
    scrollIntoView: options => scrolled.push(options),
  };
  f.app.selectOption(0);
  f.app.draft.value.step = 1;
  const changing = f.app.changeQuestion(0);
  f.app.minimize();
  await changing;
  await settled();
  assert.equal(f.app.minimized.value, true);
  assert.equal(f.app.question.value.id, 'choice');
  assert.equal(f.app.draft.value.choices.choice, 0);
  assert.equal(f.app.draft.value.text.details, undefined);
  assert.deepEqual(focused, []);
  assert.deepEqual(scrolled, []);
  assert.deepEqual(f.events.at(-1)[1], { pending: true, expanded: false });
});

test('回复已投递但未确认时保留卡片答案，重复点击不再提交，权威快照才结束', async t => {
  const entry = question({ questions: [{ id: 'answer', question: '合成问题', header: '', options: [], secret: false }] });
  const f = fixture(t, [entry], async () => ({ resolved: false }));
  f.app.draft.value.text.answer = '尚待确认的合成答案';
  f.app.customInput();
  await f.app.submit(); await settled();
  assert.equal(f.app.active.value.id, entry.id);
  assert.equal(f.app.draft.value.busy, false);
  assert.equal(f.app.draft.value.deliveryStatus, 'confirming');
  assert.equal(f.events.at(-1)[1].expanded, false);
  f.app.draft.value.minimized = false; await settled();
  await f.app.minimize();
  assert.equal(f.app.draft.value.minimized, true);
  assert.equal(f.app.draft.value.text.answer, '尚待确认的合成答案');
  await f.app.submit(); assert.equal(f.calls.length, 1);
  f.props.interactions = []; await settled();
  assert.equal(f.app.active.value, undefined);
});

test('待处理卡片只为允许导航且未在等待的聊天发出打开事件，不提交回复', async t => {
  const { app, props, events, calls } = fixture(t, [question({ replySupported: false })]);
  app.openDesktop();
  props.desktopSupported = true;
  app.openDesktop();
  props.openingDesktop = true;
  app.openDesktop();
  props.openingDesktop = false;
  app.openDesktop();
  props.threadId = 'other-chat';
  await settled();
  app.openDesktop();
  assert.deepEqual(events.filter(([name]) => name === 'desktop'), [
    ['desktop', 'isolated-chat'], ['desktop', 'isolated-chat'], ['desktop', 'other-chat'],
  ]);
  assert.deepEqual(calls, []);
});

test('不可回复或断线卡片不占用普通输入，连接恢复仍保留答案', async t => {
  const f = fixture(t, [question()]);
  f.app.draft.value.text.details = '尚未提交';
  f.app.responseBody.value = {
    scrollTo() {},
    closest: selector => selector === '[inert]' ? {} : null,
    scrollIntoView() { assert.fail('离开聊天后不能将页面滚回问题卡片'); },
  };
  f.props.disabled = true;
  f.props.unavailableReason = '当前连接不支持在手机回复';
  await settled();
  assert.equal(f.events.at(-1)[1].expanded, false);
  await f.app.submit();
  assert.equal(f.calls.length, 0);
  assert.equal(f.app.draft.value.text.details, '尚未提交');
  f.props.disabled = false;
  await settled();
  assert.equal(f.events.at(-1)[1].expanded, true);
  f.props.interactions = [question({ replySupported: false })];
  await settled();
  assert.equal(f.events.at(-1)[1].expanded, false);
  assert.equal(f.app.draft.value.text.details, '尚未提交');
});

test('原生答案接受后退出输入区，原问题未结束，旧快照与重复点击不重发', async t => {
  const entry = question({ source: 'async-message', skipSupported: false });
  const f = fixture(t, [entry], async () => ({ resolved: false, deliveryStatus: 'accepted' }));
  f.app.selectOption(1);
  f.app.draft.value.text.details = '继续处理原任务';
  await f.app.submit(); await settled();
  assert.equal(f.app.active.value, undefined);
  assert.equal(f.app.replies.pending.length, 1);
  assert.equal(f.app.replies.settled.size, 0);
  assert.equal(f.app.draft.value.deliveryStatus, 'accepted');
  assert.equal(f.app.draft.value.busy, false);
  await f.app.showRequest(entry.id);
  assert.equal(f.app.draft.value.minimized, true);
  assert.equal(f.events.at(-1)[1].expanded, false);
  assert.deepEqual(questionAnswers(entry, f.app.draft.value), { choice: ['排队'], details: ['继续处理原任务'] });
  f.props.interactions = [question({ ...entry, deliveryStatus: null })]; await settled();
  assert.equal(f.app.draft.value.deliveryStatus, 'accepted');
  await f.app.submit(); assert.equal(f.calls.length, 1);
  f.props.interactions = []; await settled();
  assert.equal(f.app.active.value, undefined);
});

test('投递状态刷新恢复且不挡住下一请求，回到同聊天也不可重复发送', async t => {
  const sent = question({ deliveryStatus: 'accepted', replySupported: false });
  const f = fixture(t, [sent, question({ id: 'next-request' })]);
  assert.equal(f.app.active.value.id, 'next-request');
  f.props.interactions = [sent]; await settled();
  assert.equal(f.app.active.value, undefined);
  assert.equal(f.app.replies.drafts[sent.id].minimized, true);
  assert.equal(f.events.at(-1)[1].expanded, false);
  f.app.replies.drafts[sent.id].minimized = false;
  f.props.interactions = [structuredClone(sent)]; await settled();
  assert.equal(f.app.replies.drafts[sent.id].minimized, false);
  assert.equal(f.events.at(-1)[1].expanded, false);
  f.props.threadId = 'other-chat'; f.props.interactions = []; await settled();
  f.props.threadId = 'isolated-chat'; f.props.interactions = [sent]; await settled();
  await f.app.submit(); assert.equal(f.calls.length, 0);
  assert.equal(f.app.replies.drafts[sent.id].deliveryStatus, 'accepted');
  assert.equal(f.app.active.value, undefined);
});

test('明确未投递恢复原答案可重试，未知投递收起且不重发', async t => {
  const f = fixture(t, [question()], async count => { throw Object.assign(new Error('合成提交失败'), { outcome: count === 1 ? 'not-dispatched' : 'unknown' }); });
  f.app.selectOption(0); f.app.draft.value.text.details = '保留草稿';
  await f.app.submit(); await settled();
  assert.equal(f.app.inactive.value, false);
  assert.equal(f.app.draft.value.deliveryStatus, undefined);
  await f.app.submit(); await settled();
  assert.equal(f.app.draft.value.deliveryStatus, 'unknown');
  assert.equal(f.events.at(-1)[1].expanded, false);
  await f.app.submit(); assert.equal(f.calls.length, 2);
  f.props.interactions = [question({ deliveryStatus: null })]; await settled();
  assert.equal(f.app.inactive.value, false);
  assert.equal(f.app.draft.value.text.details, '保留草稿');
});

test('迟到的已发送回执不能改变新聊天同ID问题的状态', async t => {
  let complete;
  const f = fixture(t, [question()], () => new Promise(resolve => { complete = resolve; }));
  f.app.selectOption(0); f.app.draft.value.text.details = '旧答案';
  const request = f.app.submit();
  f.props.threadId = 'other-chat'; await settled();
  complete({ resolved: false, deliveryStatus: 'accepted' }); await request; await settled();
  assert.equal(f.app.draft.value.deliveryStatus, undefined);
  assert.equal(f.app.draft.value.minimized, false);
  assert.equal(f.events.at(-1)[1].expanded, true);
});

test('同聊天同编号只换轮次，旧回复结果未知不影响新轮次继续作答和提交', async t => {
  const pending = Promise.withResolvers();
  const { app, props, calls, events } = fixture(t, [question()], count => count === 1 ? pending.promise : { resolved: true });
  app.selectOption(0);
  app.draft.value.text.details = '上一轮答案';
  const sending = app.submit();
  await settled();
  assert.equal(app.draft.value.busy, true);

  props.interactions = [question({ turnId: 'turn-2' })];
  await settled();
  const draft = app.draft.value;
  assert.equal(app.currentAnswered.value, false);
  assert.equal(draft.text.details, undefined);
  app.selectOption(1);
  await app.changeQuestion(1);
  draft.text.details = '本轮答案';

  pending.resolve({ resolved: false, deliveryStatus: 'unknown' });
  await sending;
  await settled();
  assert.equal(app.active.value.turnId, 'turn-2');
  assert.equal(app.draft.value, draft);
  assert.equal(draft.step, 1);
  assert.equal(draft.deliveryStatus, undefined);
  assert.equal(app.currentAnswered.value, true);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: true });

  await app.submit();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body), { answers: { choice: ['排队'], details: ['本轮答案'] } });
  assert.equal(app.active.value, undefined);
});

test('HTTP 在途释放普通输入，下一问题优先，完成后待确认请求可收起', async t => {
  let complete;
  const entry = question();
  const f = fixture(t, [entry], () => new Promise(resolve => { complete = resolve; }));
  f.app.selectOption(0); f.app.draft.value.text.details = '保留回答';
  const submission = f.app.submit(); await settled();
  const draft = f.app.replies.drafts[entry.id];
  assert.equal(draft.busy, true);
  assert.equal(f.events.at(-1)[1].expanded, false);
  f.props.interactions = [entry, question({ id: 'next-request' })]; await settled();
  assert.equal(f.app.active.value.id, 'next-request');
  complete({ resolved: false, deliveryStatus: 'confirming' }); await submission; await settled();
  assert.equal(draft.busy, false);
  assert.equal(draft.deliveryStatus, 'confirming');
  f.props.interactions = [entry]; await settled();
  assert.equal(f.app.active.value.id, entry.id);
  f.app.draft.value.minimized = false; await f.app.minimize();
  assert.equal(f.app.draft.value.minimized, true);
  await f.app.submit(); assert.equal(f.calls.length, 1);
});

test('连续审批只接受当前卡片的明确操作，忽略表单提交、旧按钮和连点，未投递可改为拒绝', async t => {
  const first = { id: 'first', kind: 'approval', title: '确认操作', replySupported: true };
  const second = { ...first, id: 'second', detail: '示例命令 ' + '长参数'.repeat(200) + '\n目录：/demo' };
  const { app, calls } = fixture(t, [first, second], async count => {
    if (count === 2) throw Object.assign(new Error('未投递'), { outcome: 'not-dispatched' });
    return { resolved: true };
  });
  const original = {}, next = {};
  let button = original;
  app.panel.value = { ownerDocument: { activeElement: null }, contains: target => target === button };
  app.advance();
  let prevented = false;
  app.preventRepeatedEnter({ repeat: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(calls.length, 0);
  app.decide({ detail: 1, currentTarget: original }, 'accept');
  await settled();
  assert.equal(app.active.value.id, 'second');
  button = next;
  app.decide({ detail: 1, currentTarget: original }, 'decline');
  app.decide({ detail: 2, currentTarget: next }, 'accept');
  app.minimize();
  app.decide({ detail: 1, currentTarget: next }, 'accept');
  assert.equal(calls.length, 1);
  await app.selectRequest({ target: { value: second.id } });
  app.decide({ detail: 0, currentTarget: next }, 'accept');
  await settled();
  assert.equal(app.replyNotice.value, '未投递');
  assert.equal(app.entry.value.detail, second.detail);
  app.decide({ detail: 1, currentTarget: next }, 'decline');
  await settled();
  assert.deepEqual(calls.map(call => [call.url.split('/').at(-1), JSON.parse(call.body).decision]), [
    ['first', 'accept'], ['second', 'accept'], ['second', 'decline'],
  ]);
  assert.equal(app.active.value, undefined);
});

test('审批发送中禁止重复提交，允许操作明确未投递后可改为拒绝，成功后旧快照不复活', async t => {
  const approval = { id: 'command', turnId: 'turn', kind: 'approval', title: '允许执行此命令？', replySupported: true };
  let reject;
  const f = fixture(t, [approval], count => count === 1
    ? new Promise((_, fail) => { reject = fail; })
    : { resolved: true });
  const scrolls = [];
  f.app.panel.value = { scrollTop: 0, scrollHeight: 170 };
  f.app.responseBody.value = { scrollTo: options => scrolls.push(options.top) };
  const sending = f.app.submit();
  await settled();
  assert.deepEqual(f.events.at(-1)[1], { pending: true, expanded: false });
  assert.equal(f.app.draft.value.busy, true);
  await f.app.submit('decline');
  assert.equal(f.calls.length, 1);
  reject(Object.assign(new Error('未投递，请重试'), { outcome: 'not-dispatched' }));
  await sending; await settled();
  assert.deepEqual(scrolls, [0]);
  assert.equal(f.app.panel.value.scrollTop, 170);
  assert.equal(f.app.draft.value.error, '未投递，请重试');
  assert.equal(f.app.inactive.value, false);
  assert.deepEqual(f.events.at(-1)[1], { pending: true, expanded: true });
  assert.equal(f.calls.length, 1, '未投递后不自动执行在途时点击的拒绝');
  await f.app.submit('decline'); await settled();
  assert.deepEqual(f.calls.map(call => JSON.parse(call.body)), [{ decision: 'accept' }, { decision: 'decline' }]);
  assert.deepEqual(f.events.at(-1)[1], { pending: false, expanded: false });
  f.props.interactions = [{ ...approval }]; await settled();
  assert.equal(f.app.active.value, undefined);
});

test('两轮同编号审批都在途，旧轮成功不关闭新审批或允许重复提交', async t => {
  const approval = { id: 'command', turnId: 'turn-1', kind: 'approval', title: '确认命令', replySupported: true };
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { app, props, calls, events } = fixture(t, [approval], count => count === 1 ? first.promise : second.promise);
  const accepting = app.submit('accept');
  props.interactions = [{ ...approval, turnId: 'turn-2' }];
  await settled();
  const declining = app.submit('decline');
  assert.equal(calls.length, 2);

  first.resolve({ resolved: true });
  await accepting;
  await settled();
  assert.equal(app.active.value.turnId, 'turn-2');
  assert.equal(app.draft.value.busy, true);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  const repeated = app.submit('accept');
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [{ decision: 'accept' }, { decision: 'decline' }]);

  second.resolve({ resolved: true });
  await Promise.all([declining, repeated]);
  await settled();
  assert.equal(app.active.value, undefined);
  assert.deepEqual(events.at(-1)[1], { pending: false, expanded: false });
});

test('在线只核对异步问题时，旧审批明确未投递也要等共享控制核实才能重试', async t => {
  const approval = { id: 'command', turnId: 'turn', kind: 'approval', title: '确认命令', replySupported: true };
  const entry = question({ source: 'async-message', skipSupported: false });
  const pending = Promise.withResolvers();
  const { app, props, calls, events } = fixture(t, [approval], count => {
    if (count === 1) return pending.promise;
    if (count === 2) return { resolved: false, deliveryStatus: 'accepted' };
    return { resolved: true };
  });
  const sending = app.submit('decline');
  await settled();
  props.ready = 'async';
  props.interactions = [entry];
  await settled();
  assert.equal(app.active.value.id, entry.id);
  app.selectOption(1);
  await app.changeQuestion(1);
  app.draft.value.text.details = '继续处理';

  pending.reject(Object.assign(new Error('审批未投递'), { outcome: 'not-dispatched' }));
  await sending; await settled();
  assert.equal(app.active.value.id, entry.id);
  assert.equal(app.replyNotice.value, '');
  assert.equal(app.inactive.value, false);

  await app.selectRequest({ target: { value: approval.id } });
  assert.equal(app.active.value.id, approval.id);
  assert.equal(app.checking.value, true);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  await app.submit('accept');
  assert.equal(calls.length, 1, '主动选中待核对的审批也不能投递决定');

  await app.selectRequest({ target: { value: entry.id } });
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.text.details, '继续处理');
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: true });
  app.advance();
  await settled();
  assert.equal(app.active.value.id, approval.id);
  assert.equal(app.checking.value, true);
  assert.equal(app.inactive.value, true);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  await app.submit('decline');
  assert.equal(calls.length, 2);

  props.ready = true;
  props.interactions = [{ ...approval }];
  await settled();
  assert.equal(app.replyNotice.value, '审批未投递');
  assert.equal(app.inactive.value, false);
  assert.equal(calls.length, 2, '核实后不自动重发审批');
  await app.submit('decline'); await settled();
  assert.deepEqual(calls.map(call => [call.url, JSON.parse(call.body)]), [
    ['/api/threads/isolated-chat/interactions/command', { decision: 'decline' }],
    ['/api/threads/isolated-chat/interactions/request-1', { answers: { choice: ['排队'], details: ['继续处理'] } }],
    ['/api/threads/isolated-chat/interactions/command', { decision: 'decline' }],
  ]);
  assert.equal(app.active.value, undefined);
});

test('审批在途时失去回复权限，恢复权限不能把未知结果当成未投递', async t => {
  const approval = { id: 'command', turnId: 'turn', kind: 'approval', title: '确认命令', replySupported: true, deliveryStatus: null };
  const pending = Promise.withResolvers();
  const { app, props, calls, events } = fixture(t, [approval], () => pending.promise);
  const sending = app.submit('accept');
  await settled();
  props.disabled = true;
  await settled();
  assert.equal(app.draft.value.busy, true);
  pending.reject(Object.assign(new Error('审批结果待核对'), { outcome: 'unknown' }));
  await sending; await settled();
  assert.equal(app.draft.value.deliveryStatus, 'unknown');

  // 仅恢复权限，原快照的 null 早于这次审批。
  props.disabled = false;
  await settled();
  assert.equal(app.draft.value.busy, false);
  assert.equal(app.draft.value.deliveryStatus, 'unknown');
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  await app.submit('decline');
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [{ decision: 'accept' }]);
  props.interactions = [];
  await settled();
  assert.equal(app.active.value, undefined);
});

test('表单必填项留空时可拒绝，明确未投递后可改为填写并确认', async t => {
  const form = { id: 'form', turnId: 'turn', kind: 'form', title: '确认信息', replySupported: true,
    fields: [{ name: 'target', type: 'string', label: '目标', required: true, options: ['a', 'b'] }] };
  const pending = Promise.withResolvers();
  const { app, calls } = fixture(t, [form], count => count === 1 ? pending.promise : { resolved: true });
  const declining = app.submit('decline');
  await settled();
  app.advance();
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].body).action, 'decline');

  pending.reject(Object.assign(new Error('拒绝未投递'), { outcome: 'not-dispatched' }));
  await declining; await settled();
  assert.equal(app.replyNotice.value, '拒绝未投递');
  app.draft.value.fields.target = 'b';
  app.advance();
  await settled();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body), { action: 'accept', content: { target: 'b' } });
  assert.equal(app.active.value, undefined);
});

test('两份表单使用同名多选字段，迟到的校验错误只留在原表单，改选后各自提交', async t => {
  const first = { id: 'first', turnId: 'turn', kind: 'form', title: '第一组目标', replySupported: true,
    fields: [{ name: 'targets', type: 'array', label: '目标', required: true, options: ['a', 'b', 'c'], minItems: 2 }] };
  const second = { ...first, id: 'second', title: '第二组目标' };
  const pending = Promise.withResolvers();
  const { app, calls } = fixture(t, [first, second], count => count === 1 ? pending.promise : { resolved: true });
  app.draft.value.fields.targets = ['a'];
  const sending = app.submit();
  await settled();
  assert.equal(app.active.value.id, second.id);
  assert.equal(app.draft.value.fields.targets, undefined);
  app.keepFocusedRequest();
  app.draft.value.fields.targets = ['b', 'c'];

  pending.reject(Object.assign(new Error('“目标”至少选择 2 项。'), { outcome: 'not-dispatched' }));
  await sending; await settled();
  assert.equal(app.active.value.id, second.id);
  assert.equal(app.replyNotice.value, '');
  assert.equal(calls.length, 1);
  await app.submit(); await settled();
  assert.equal(app.active.value.id, first.id);
  assert.equal(app.replyNotice.value, '“目标”至少选择 2 项。');
  assert.deepEqual(app.draft.value.fields.targets, ['a']);

  app.draft.value.fields.targets = ['a', 'c'];
  await app.submit(); await settled();
  assert.deepEqual(calls.map(call => [call.url, JSON.parse(call.body)]), [
    ['/api/threads/isolated-chat/interactions/first', { action: 'accept', content: { targets: ['a'] } }],
    ['/api/threads/isolated-chat/interactions/second', { action: 'accept', content: { targets: ['b', 'c'] } }],
    ['/api/threads/isolated-chat/interactions/first', { action: 'accept', content: { targets: ['a', 'c'] } }],
  ]);
  assert.equal(app.active.value, undefined);
});

test('同聊天同编号表单换轮，迟到旧回执不覆盖新表单草稿', async t => {
  const first = { id: 'form', turnId: 'turn-1', kind: 'form', title: '第一轮确认', replySupported: true,
    fields: [{ name: 'target', type: 'string', label: '目标', required: true }] };
  const second = { ...first, turnId: 'turn-2', title: '第二轮确认' };
  const pending = Promise.withResolvers();
  const { app, props, calls } = fixture(t, [first], count => count === 1 ? pending.promise : { resolved: true });
  app.draft.value.fields.target = '旧值';
  const stale = app.submit();
  await settled();
  assert.equal(calls.length, 1);

  props.interactions = [second];
  await settled();
  assert.equal(app.active.value.id, 'form');
  assert.equal(app.draft.value.fields.target, undefined);
  app.draft.value.fields.target = '新值';
  await app.submit();
  await settled();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body), { action: 'accept', content: { target: '新值' } });
  assert.equal(app.active.value, undefined);

  pending.reject(Object.assign(new Error('旧表单未投递'), { outcome: 'not-dispatched' }));
  await stale;
  await settled();
  assert.equal(app.replies.drafts.form.fields.target, '新值');
  assert.equal(app.replies.drafts.form.error, '');
  assert.equal(app.active.value, undefined);
});

test('同聊天不同编号表单在途时切换并修改新草稿，旧失败不抢焦且不阻止提交', async t => {
  const first = { id: 'first', turnId: 'turn', kind: 'form', title: '第一项确认', replySupported: true,
    fields: [{ name: 'target', type: 'string', label: '目标', required: true }] };
  const second = { ...first, id: 'second', title: '第二项确认' };
  const pending = Promise.withResolvers();
  const { app, props, calls } = fixture(t, [first], count => count === 1 ? pending.promise : { resolved: true });
  app.draft.value.fields.target = '旧草稿';
  const stale = app.submit();
  await settled();
  props.interactions = [first, second];
  await settled();
  await app.selectRequest({ target: { value: second.id } });
  app.draft.value.fields.target = '新草稿';

  const focused = [], scrolls = [], input = {};
  app.panel.value = vue.markRaw({ ownerDocument: { activeElement: input }, scrollHeight: 320, scrollTo: options => scrolls.push(options) });
  app.responseBody.value = {
    focus: options => focused.push(options),
    scrollTo: options => scrolls.push(options),
    scrollIntoView: options => scrolls.push(options),
    closest: () => null,
  };
  pending.reject(Object.assign(new Error('旧请求未投递'), { outcome: 'not-dispatched' }));
  await stale;
  await settled();
  assert.equal(app.active.value.id, second.id);
  assert.equal(app.draft.value.fields.target, '新草稿');
  assert.equal(app.replyNotice.value, '');
  assert.deepEqual(focused, []);
  assert.deepEqual(scrolls, []);
  assert.equal(calls.length, 1);

  await app.submit();
  await settled();
  assert.deepEqual(JSON.parse(calls[1].body), { action: 'accept', content: { target: '新草稿' } });
  assert.equal(app.replies.drafts.first.error, '旧请求未投递');
  assert.equal(app.active.value.id, first.id);
});

test('表单失败后撤销回复权限，优先展示当前限制，恢复后保留错误和原值供重试', async t => {
  const form = { id: 'form', turnId: 'turn', kind: 'form', title: '确认信息', replySupported: true,
    fields: [
      { name: 'enabled', type: 'boolean', label: '启用', required: false },
      { name: 'retries', type: 'integer', label: '重试次数', required: true, minimum: 0 },
      { name: 'note', type: 'string', label: '备注', required: false },
    ] };
  const f = fixture(t, [form], count => {
    if (count === 1) throw Object.assign(new Error('明确未投递'), { outcome: 'not-dispatched' });
    return { resolved: true };
  });
  const scrolls = [];
  f.app.responseBody.value = {
    scrollTo: options => scrolls.push(options.top),
    closest: () => null,
    scrollIntoView: options => scrolls.push(options.block),
  };
  f.app.draft.value.fields.enabled = false;
  f.app.draft.value.fields.retries = 0;
  f.app.draft.value.fields.note = '首次备注';
  await f.app.submit(); await settled();
  assert.equal(f.app.replyNotice.value, '明确未投递');
  f.props.unavailableReason = '请在电脑上处理';
  f.props.disabled = true; await settled();
  assert.equal(f.app.replyNotice.value, '请在电脑上处理');
  assert.deepEqual(scrolls, [0, 0, 'nearest']);
  assert.equal(f.events.at(-1)[1].expanded, false);
  await f.app.submit('decline');
  assert.equal(f.calls.length, 1);
  f.props.disabled = false; await settled();
  assert.equal(f.app.replyNotice.value, '明确未投递');
  assert.equal(f.events.at(-1)[1].expanded, true);
  f.app.draft.value.fields.note = '';
  await f.app.submit(); await settled();
  assert.deepEqual(f.calls.map(call => JSON.parse(call.body)), [
    { action: 'accept', content: { enabled: false, retries: 0, note: '首次备注' } },
    { action: 'accept', content: { enabled: false, retries: 0 } },
  ]);
  assert.equal(f.app.active.value, undefined);
});

test('表单收起过程中撤销权限不滚动，重新展开才定位限制提示，恢复权限后保留草稿', async t => {
  const form = { id: 'form', kind: 'form', title: '确认信息', replySupported: true,
    fields: [{ name: 'target', type: 'string', label: '目标', required: true }] };
  const { app, props, calls, events } = fixture(t, [form]);
  const scrolls = [];
  app.panel.value = { ownerDocument: { activeElement: null }, scrollTop: 24, scrollHeight: 320 };
  app.responseBody.value = {
    focus: t.mock.fn(),
    closest: () => app.minimized.value ? app.panel.value : null,
    scrollTo: options => scrolls.push(options.top),
    scrollIntoView: options => scrolls.push(options.block),
  };
  app.draft.value.fields.target = '原目标';
  app.minimize();
  await settled();

  // 收起动画结束前正文仍挂载，权限变化不能带动短屏滚动。
  props.unavailableReason = '请在电脑上处理';
  props.disabled = true;
  await settled();
  assert.equal(app.panel.value.scrollTop, 24);
  assert.deepEqual(scrolls, []);

  await app.expand();
  assert.equal(app.replyNotice.value, props.unavailableReason);
  assert.deepEqual(scrolls, [0, 'nearest']);
  assert.equal(app.panel.value.scrollTop, 320);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: false });
  app.advance();
  props.disabled = false;
  await settled();
  assert.equal(calls.length, 0);
  assert.deepEqual(events.at(-1)[1], { pending: true, expanded: true });
  await app.submit();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [{ action: 'accept', content: { target: '原目标' } }]);
});

test('审批在途自动展示下一项，开始作答后旧审批失败不切回、聚焦或滚动当前问题', async t => {
  const approval = { id: 'command', turnId: 'turn', kind: 'approval', title: '确认命令', replySupported: true };
  let reject;
  const f = fixture(t, [approval, question()], () => new Promise((_, fail) => { reject = fail; }));
  const refreshed = question();
  const readTurn = t.mock.fn(() => 'turn-1');
  Object.defineProperty(refreshed, 'turnId', { get: readTurn });
  f.props.interactions = [approval, refreshed];
  await settled();
  assert.ok(readTurn.mock.callCount() <= 2, '刷新时同步和可见列表各算一次身份，当前卡片沿用列表');

  readTurn.mock.resetCalls();
  const sending = f.app.submit();
  assert.equal(f.calls.length, 1);
  assert.equal(readTurn.mock.callCount(), 0, '提交审批时不构造下一项问题的请求键');
  readTurn.mock.resetCalls();
  await settled();
  assert.equal(readTurn.mock.callCount(), 0, '审批在途让位时不再计算下一项的身份');
  const answer = f.app.draft.value;
  assert.equal(f.app.active.value.id, 'request-1');
  f.app.keepFocusedRequest();
  answer.text.choice = '第二项仍在填写';
  const focused = [], scrolls = [];
  f.app.responseBody.value = {
    focus: options => focused.push(options),
    scrollTo: options => scrolls.push(options.top),
    closest: () => null,
    scrollIntoView: options => scrolls.push(options),
  };
  reject(Object.assign(new Error('审批未投递'), { outcome: 'not-dispatched' }));
  await sending; await settled();
  assert.equal(f.app.active.value.id, 'request-1');
  assert.equal(f.app.draft.value, answer);
  assert.equal(f.app.replyNotice.value, '');
  assert.deepEqual(focused, []);
  assert.deepEqual(scrolls, []);
  await f.app.selectRequest({ target: { value: approval.id } });
  assert.equal(f.app.replyNotice.value, '审批未投递');
  assert.equal(f.app.inactive.value, false);
  await f.app.selectRequest({ target: { value: 'request-1' } });
  assert.equal(f.app.draft.value.text.choice, '第二项仍在填写');
  assert.equal(f.calls.length, 1);
});

test('拒绝审批的成功回执迟到时保留下一项的输入、焦点及滚动位置', async t => {
  const approval = { id: 'command', turnId: 'turn', kind: 'approval', title: '确认命令', replySupported: true };
  const readApprovalTurn = t.mock.fn(() => 'turn');
  Object.defineProperty(approval, 'turnId', { get: readApprovalTurn });
  let resolve;
  const { app, calls } = fixture(t, [approval, question()], () => new Promise(done => { resolve = done; }));
  const sending = app.submit('decline');
  await settled();
  assert.equal(app.active.value.id, 'request-1');
  readApprovalTurn.mock.resetCalls();
  app.keepFocusedRequest();
  assert.equal(readApprovalTurn.mock.callCount(), 0, '聚焦下一项时不重新核对在途审批的身份');
  app.draft.value.text.choice = '正在作答';
  const focus = t.mock.fn(), scroll = t.mock.fn();
  const input = {}, document = { body: {}, activeElement: input };
  app.panel.value = vue.markRaw({ ownerDocument: document, focus, scrollTop: 24, scrollHeight: 320, scrollTo: scroll });
  app.responseBody.value = { focus, scrollTo: scroll, scrollIntoView: scroll };
  app.requestPicker.value = { focus };
  resolve({ resolved: true });
  await sending; await settled();
  assert.deepEqual(app.replies.visible.map(item => item.id), ['request-1']);
  await app.showRequest(approval.id);
  assert.equal(app.replies.current.selectedId, 'request-1', '迟到的打开操作不能选中已处理审批');
  assert.equal(app.draft.value.text.choice, '正在作答');
  assert.equal(document.activeElement, input);
  assert.equal(focus.mock.callCount(), 0);
  assert.equal(scroll.mock.callCount(), 0);
  assert.equal(app.panel.value.scrollTop, 24);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body), { decision: 'decline' });
});

test('恢复可答后聚焦收起按钮，迟到的拒绝失败不换卡、不滚动键盘上方的问题', async t => {
  const approval = { id: 'command', kind: 'approval', title: '确认命令', replySupported: true };
  const entry = question();
  const pending = Promise.withResolvers();
  const { app, props, calls } = fixture(t, [entry, approval], () => pending.promise);
  app.selectOption(1);
  await app.changeQuestion(1);
  const draft = app.draft.value;
  draft.text.details = '第二题未提交';
  props.interactions = [approval, { ...entry, replySupported: false }];
  await settled();
  const sending = app.submit('decline');
  await settled();
  assert.equal(app.active.value.id, approval.id);
  assert.equal(app.draft.value.busy, true);
  app.keepFocusedRequest();

  props.interactions = [approval, entry];
  props.keyboardOpen = true;
  await settled();
  assert.equal(app.active.value.id, entry.id);
  const close = {}, document = { body: {}, activeElement: close };
  const focus = t.mock.fn(function () { document.activeElement = this; });
  const scroll = t.mock.fn();
  app.panel.value = vue.markRaw({ ownerDocument: document, focus, scrollTop: 24, scrollHeight: 320, scrollTo: scroll });
  app.responseBody.value = { focus, scrollTo: scroll, scrollIntoView: scroll };
  app.requestPicker.value = { focus };
  app.keepFocusedRequest();
  pending.reject(Object.assign(new Error('拒绝未投递'), { outcome: 'not-dispatched' }));
  await sending;
  await settled();
  assert.equal(app.replies.drafts[approval.id].error, '拒绝未投递');
  assert.equal(app.active.value.id, entry.id);
  assert.equal(app.draft.value, draft);
  assert.equal(app.question.value.id, 'details');
  assert.deepEqual(questionAnswers(entry, draft), { choice: ['排队'], details: ['第二题未提交'] });
  assert.equal(document.activeElement, close);
  assert.equal(focus.mock.callCount(), 0);
  assert.equal(scroll.mock.callCount(), 0);
  assert.equal(app.panel.value.scrollTop, 24);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].body), { decision: 'decline' });
});

test('审批明确未投递后临时禁用，恢复后手动重试同一决定，原问题的题号、选择和草稿不变', async t => {
  for (const decision of ['decline', 'accept']) {
    const entry = question();
    const approval = { id: 'approval', kind: 'approval', title: '确认操作', replySupported: true };
    const { app, calls, props } = fixture(t, [entry, approval], count => {
      if (count === 1) throw Object.assign(new Error('审批未投递'), { outcome: 'not-dispatched' });
      return { resolved: true };
    });
    app.selectOption(1);
    await app.changeQuestion(1);
    const draft = app.draft.value;
    draft.text.details = '保留第二题草稿';
    for (let attempt = 0; attempt < 2; attempt++) {
      await app.selectRequest({ target: { value: approval.id } });
      if (attempt) {
        assert.equal(app.replyNotice.value, '审批未投递');
        props.unavailableReason = '当前连接暂时无法审批';
        props.interactions = [{ ...entry }, { ...approval }];
        props.disabled = true;
        await settled();
        assert.equal(app.replyNotice.value, props.unavailableReason);
        await app.submit(decision);
        assert.equal(calls.length, 1, '禁用期间不投递决定');
        props.interactions = [{ ...entry }, { ...approval }];
        props.disabled = false;
        await settled();
        assert.equal(app.replyNotice.value, '审批未投递');
        assert.equal(calls.length, 1, '恢复权限不自动重试');
      }
      await app.submit(decision);
      await settled();
      assert.equal(app.active.value.id, entry.id);
      assert.equal(app.draft.value, draft);
      assert.equal(app.question.value.id, 'details');
      assert.deepEqual(questionAnswers(entry, draft), { choice: ['排队'], details: ['保留第二题草稿'] });
    }
    assert.deepEqual(calls.map(call => JSON.parse(call.body)), [{ decision }, { decision }]);
    assert.deepEqual(app.replies.visible.map(item => item.id), [entry.id]);
  }
});

test('同聊天切换问题与审批，拒绝回执只清理审批，返回原题保留输入和选择器焦点', async t => {
  const approval = { id: 'permission', turnId: 'turn', kind: 'approval', title: '允许本轮任务访问？', replySupported: true };
  const f = fixture(t, [question(), approval]);
  let focused = 0;
  f.app.requestPicker.value = { focus() { focused++; } };
  f.app.selectOption(1);
  await f.app.changeQuestion(1);
  f.app.draft.value.text.details = '问题草稿';
  await f.app.selectRequest({ target: { value: approval.id } });
  assert.equal(focused, 1);
  assert.equal(f.app.active.value.id, approval.id);
  assert.equal(f.calls.length, 0);
  await f.app.submit('decline'); await settled();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/threads/isolated-chat/interactions/permission');
  assert.deepEqual(JSON.parse(f.calls[0].body), { decision: 'decline' });
  assert.deepEqual(f.app.replies.visible.map(entry => entry.id), ['request-1']);
  assert.equal(f.app.question.value.id, 'details');
  assert.equal(f.app.draft.value.text.details, '问题草稿');
  assert.equal(f.app.draft.value.choices.choice, 1);
  assert.deepEqual(f.events.at(-1)[1], { pending: true, expanded: true });
});

test('桌面只读请求不挡可答问题，处理后仍可查看原只读请求', async t => {
  const readonly = question({ id: 'readonly', replySupported: false });
  const f = fixture(t, [readonly, question()]);
  assert.equal(f.app.active.value.id, 'request-1');
  f.app.selectOption(0); f.app.draft.value.text.details = '回答';
  await f.app.submit(); await settled();
  assert.equal(f.app.active.value.id, 'readonly');
  assert.equal(f.events.at(-1)[1].expanded, false);
  await f.app.submit(); assert.equal(f.calls.length, 1);
});

test('异步快照补回前一道未答题，短屏发送时先定位漏答题并保留末题草稿', async t => {
  const entry = question({ source: 'async-message' });
  const { app, props, calls } = fixture(t, [{ ...entry, questions: [entry.questions[1]] }]);
  app.draft.value.text.details = '保留这段补充';
  app.customInput();
  props.interactions = [entry];
  props.keyboardOpen = true;
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.currentAnswered.value, true);
  assert.equal(app.lastQuestion.value, true);

  const focus = t.mock.fn(), scrollIntoView = t.mock.fn(), panelScrolls = [];
  app.panel.value = { ownerDocument: { activeElement: null }, scrollHeight: 320, scrollTo: options => panelScrolls.push(options.top) };
  app.responseBody.value = { closest: () => null, focus, scrollIntoView, scrollTo: t.mock.fn() };
  app.advance();
  await settled();
  assert.equal(calls.length, 0);
  assert.equal(app.question.value.id, 'choice');
  assert.equal(app.replyNotice.value, '请选择一个选项，或填写回复。');
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.deepEqual(panelScrolls, [320]);

  app.selectOption(0);
  assert.equal(app.replyNotice.value, '');
  app.advance();
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.text.details, '保留这段补充');
  assert.equal(calls.length, 0);
  app.advance();
  await settled();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [
    { answers: { choice: ['直接发送'], details: ['保留这段补充'] } },
  ]);
});

test('历史部分投递只跳过已发送题，当前题与草稿保留且不提交旧答案', async t => {
  const entry = question({ source: 'async-message', skipSupported: false });
  const f = fixture(t, [entry]);
  f.app.selectOption(0); f.app.draft.value.text.details = '剩余题回答';
  await f.app.changeQuestion(1);
  f.props.interactions = [{ ...entry, questions: entry.questions.map((item, index) => index === 0 ? { ...item, deliveryStatus: 'accepted' } : item) }];
  await settled();
  assert.equal(f.app.question.value.id, 'details');
  assert.equal(f.app.draft.value.step, 0);
  f.props.interactions = [entry]; await settled();
  assert.equal(f.app.question.value.id, 'details');
  await f.app.submit();
  assert.deepEqual(JSON.parse(f.calls[0].body), { answers: { details: ['剩余题回答'] } });
});

test('电脑答完手机正在填写的题后，只剩原先跳过的题，补选再发不夹带旧草稿', async t => {
  const entry = question({ source: 'async-message' });
  const { app, props, calls } = fixture(t, [entry]);
  app.skipQuestion();
  await settled();
  assert.equal(app.question.value.id, 'details');
  app.draft.value.text.details = '手机未发出的补充';
  app.customInput();

  // 电脑的回复已写入聊天，新的异步请求列表中只保留未答题。
  props.interactions = [{ ...entry, questions: [entry.questions[0]] }];
  await settled();
  assert.equal(app.question.value.id, 'choice');
  assert.equal(app.currentAnswered.value, false);
  assert.equal(app.lastQuestion.value, true);
  assert.equal(calls.length, 0);
  app.selectOption(1);
  app.advance();
  await settled();
  assert.deepEqual(calls.map(call => JSON.parse(call.body)), [
    { answers: { choice: ['排队'] } },
  ]);
  assert.equal(app.active.value, undefined);
});

test('手机提交途中电脑已回答跳过的题，明确未投递后重试只发剩余答案', async t => {
  const entry = question({ source: 'async-message' });
  const pending = Promise.withResolvers();
  const { app, props, calls } = fixture(t, [entry], count => count === 1 ? pending.promise : { resolved: true });
  app.skipQuestion();
  await settled();
  app.draft.value.text.details = '补充要求';
  const sending = app.submit();
  const answers = { details: ['补充要求'] };
  assert.deepEqual(JSON.parse(calls[0].body), { answers, skipped: ['choice'] });

  const [choice, details] = entry.questions;
  props.interactions = [{ ...entry, questions: [{ ...choice, deliveryStatus: 'accepted' }, details] }];
  await settled();
  assert.equal(app.draft.value.busy, true);
  pending.reject(Object.assign(new Error('问题已变化，请刷新后重新填写。'), { outcome: 'not-dispatched' }));
  await sending;
  await settled();
  assert.equal(app.question.value.id, 'details');
  assert.equal(app.draft.value.step, 0);
  assert.equal(calls.length, 1);

  await app.submit();
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body), { answers });
  assert.equal(app.active.value, undefined);
});

test('电脑先从完整快照移除在途问题，迟到回执不能恢复卡片或锁住普通输入', async t => {
  for (const late of [{ resolved: true }, { resolved: false }, { outcome: 'not-dispatched' }]) {
    const entry = question();
    const pending = Promise.withResolvers();
    const { app, props, calls, events } = fixture(t, [entry], () => pending.promise);
    app.selectOption(0);
    app.draft.value.text.details = '手机已填写';
    const sending = app.submit();
    await settled();
    const draft = app.replies.drafts[entry.id];
    assert.equal(draft.busy, true);

    props.interactions = [];
    await settled();
    assert.equal(app.replies.drafts[entry.id], undefined);
    assert.deepEqual(events.at(-1)[1], { pending: false, expanded: false });
    app.afterClose();
    if (late.outcome) pending.reject(Object.assign(new Error('电脑已处理'), late));
    else pending.resolve(late);
    await sending; await settled();
    assert.equal(draft.busy, false);
    assert.equal(app.active.value, undefined);
    assert.equal(app.draft.value, undefined);
    assert.deepEqual(events.at(-1)[1], { pending: false, expanded: false });
    assert.equal(calls.length, 1);
  }
});

test('SSE accepted 先于迟到回执不降级，HTTP busy 只随请求结束', async t => {
  for (const late of [{ resolved: false }, null, { outcome: 'unknown' }, { outcome: 'not-dispatched' }]) {
    let complete, reject;
    const entry = question();
    const f = fixture(t, [entry], () => new Promise((resolve, fail) => { complete = resolve; reject = fail; }));
    f.app.selectOption(0); f.app.draft.value.text.details = '原答案';
    const submission = f.app.submit(); await settled();
    const draft = f.app.replies.drafts[entry.id];
    f.props.interactions = [{ ...entry, deliveryStatus: 'accepted', replySupported: false }]; await settled();
    assert.equal(f.app.active.value, undefined);
    assert.equal(draft.busy, true);
    if (late?.outcome) reject(Object.assign(new Error('迟到失败'), late)); else complete(late);
    await submission; await settled();
    assert.equal(draft.busy, false);
    assert.equal(draft.deliveryStatus, 'accepted');
    assert.equal(draft.error, '');
    assert.equal(f.app.replies.settled.size, 0);
    f.props.interactions = [{ ...entry, deliveryStatus: null }]; await settled();
    assert.equal(f.app.active.value, undefined);
    await f.app.submit(); assert.equal(f.calls.length, 1);
  }
});

test('缺失确认字段与无 outcome 的传输错误都保留未知状态，禁止重发', async t => {
  for (const result of [undefined, null, {}, new Error('网络中断')]) {
    const f = fixture(t, [question()], async () => { if (result instanceof Error) throw result; return result; });
    f.app.selectOption(0); f.app.draft.value.text.details = '保留草稿';
    await f.app.submit(); await settled();
    assert.equal(f.app.draft.value.busy, false);
    assert.equal(f.app.draft.value.deliveryStatus, 'unknown');
    assert.equal(f.events.at(-1)[1].expanded, false);
    await f.app.submit(); assert.equal(f.calls.length, 1);
  }
});
