import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTick, ref } from 'vue';
import { useComposerShortcuts } from '../../apps/mobile/src/features/composer/useComposerShortcuts.ts';
import { composeDraftContext, splitDraftContext, threadContext } from '../../apps/mobile/src/features/composer/composerContext.ts';

test('chat references preserve the chat ID and escape titles instead of creating additional markdown', () => {
  assert.equal(threadContext({ id: 'chat-id', title: 'UI [review]' }).mention, '[UI \\[review\\]](codex://threads/chat-id)');
});

test('草稿显示与编辑正文时保留上下文，移除引用不修改正文或普通 Markdown 链接', () => {
  const contexts = [{ mention: '[Browser](plugin://browser@openai-bundled?tabId=page)' }, { mention: '[UI \\[review\\].vue](<D:/work/UI [review].vue>)' }];
  const text = '检查这个页面。\n\n[文档](https://example.com)\n保留换行。';
  const draft = composeDraftContext(contexts, text);
  const parts = splitDraftContext(draft);
  assert.deepEqual(parts.contexts.map((entry) => entry.label), ['Browser', 'UI [review].vue']);
  assert.equal(parts.text, text);
  assert.equal(composeDraftContext(parts.contexts, parts.text), draft);
  assert.equal(splitDraftContext(composeDraftContext(parts.contexts.slice(1), '修改后的正文')).text, '修改后的正文');
  assert.equal(composeDraftContext([], text), text);
  for (const ordinary of ['[文档](<https://example.com>)', '[Browser](plugin://browser@test) 后面的正文', '正文 [Browser](plugin://browser@test)']) {
    assert.deepEqual(splitDraftContext(ordinary), { contexts: [], text: ordinary });
  }
});

test('同名文件和聊天在草稿往返时保留超长 Windows 路径、聊天 ID、引用顺序和正文', () => {
  const label = 'long [review].ts';
  const path = 'C:/' + 'nested directory/'.repeat(32) + label;
  const mention = '[long \\[review\\].ts](<' + path + '>)';
  const sibling = '[long \\[review\\].ts](<C:/其他目录/long [review].ts>)';
  const chat = threadContext({ id: 'chat/1', title: label });
  const text = '继续处理这个文件\n\n保留正文和换行。';
  const draft = composeDraftContext([{ mention }, chat, { mention: sibling }], text);
  const parts = splitDraftContext(draft);
  assert.deepEqual(parts.contexts, [
    { mention, label },
    { mention: '[long \\[review\\].ts](codex://threads/chat%2F1)', label },
    { mention: sibling, label },
  ]);
  assert.equal(parts.text, text);
  assert.equal(composeDraftContext(parts.contexts, parts.text), draft);
});

test('桌面快捷操作保留正文、引用与光标，历史只取当前聊天已加载的用户正文', async t => {
  globalThis.window = { getSelection: () => ({ isCollapsed: true }) };
  t.after(() => { delete globalThis.window; });
  const text = ref(''), draftKey = ref('first'), carets = [], actions = [];
  const user = text => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  const keys = useComposerShortcuts({
    editor: ref({ setCaret: i => carets.push(i) }), picker: ref(), text, draftKey,
    canReference: () => true, canRecall: () => draftKey.value === 'first',
    commands: () => [{ id: 'plan', label: '规划', enabled: true, run: () => actions.push(text.value) },
      { id: 'goal', label: '目标', enabled: false, run: () => assert.fail('未开放的目标不能调用') }],
    turns: () => [{ items: [user('较早消息'), { type: 'agentMessage', text: '回复' },
      user('[文件](</tmp/a>)\n\n已发送\n多行'), { ...user('摘要'), contentSource: 'desktop-summary' }] }],
  });
  const type = (value, offset = value.length) => { text.value = value; keys.input(offset); };
  const press = (key, opts) => keys.keydown({ key, preventDefault() {}, ...opts });
  for (const raw of ['mail@example.test', 'https://a/b', '/goal', '/usr/bin']) {
    type(raw); assert.equal(keys.inline.value, undefined);
  }
  type('之前 @abc 后面', 7);
  keys.consume();
  await nextTick();
  assert.equal(text.value, '之前  后面');
  assert.equal(carets.at(-1), 3);
  type('说明 /pl');
  press('Escape');
  keys.command('plan');
  assert.equal(text.value, '说明 /pl');
  type('说明 /规划');
  keys.command('plan');
  assert.deepEqual(actions, ['说明 ']);
  type('');
  press('ArrowUp', { isComposing: true });
  press('ArrowUp', { shiftKey: true });
  assert.equal(text.value, '');
  press('ArrowUp'); assert.equal(text.value, '已发送\n多行');
  press('ArrowUp'); assert.equal(text.value, '较早消息');
  press('ArrowDown'); press('ArrowDown'); assert.equal(text.value, '');
  press('ArrowUp');
  type('已经编辑'); press('ArrowUp'); assert.equal(text.value, '已经编辑');
  type('/pl'); draftKey.value = 'other';
  await nextTick();
  assert.equal(keys.inline.value, undefined);
  type(''); press('ArrowUp'); assert.equal(text.value, '');
});
