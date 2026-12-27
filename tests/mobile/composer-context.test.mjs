import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import { Comment, compile, computed, nextTick, reactive, ref, shallowRef, toRaw, watch } from 'vue';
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

test('文件路径含换行时只提取前面的有效引用，后续引用和正文原样保留', () => {
  const file = { label: 'ok.ts', mention: '[ok.ts](</project/src files/ok.ts>)' };
  for (const newline of ['\r', '\n', '\r\n']) {
    const text = `[index.ts](</project/dir${newline}name/index.ts>)\n[讨论](codex://threads/next)\n\n保留正文。`;
    const parts = splitDraftContext(file.mention + '\n' + text);
    assert.deepEqual(parts, { contexts: [file], text });
    assert.deepEqual(splitDraftContext(composeDraftContext(parts.contexts, parts.text)), parts);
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

function contextEditor(draftKey, drafts) {
  // 沿用页面的读写和去重逻辑，避免在用例中另写一份移除规则。
  const page = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
  const source = page.split('<script setup lang="ts">')[1].split('</script>')[0];
  const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
  const script = ast.statements.filter(node => {
    if (ts.isFunctionDeclaration(node)) return ['insertContext', 'removeContext', 'restoreComposerFocus', 'closeContext', 'markDraftEdited', 'saveDrafts', 'onKeydown'].includes(node.name?.text);
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => ['turns', 'draft', 'draftEdits', 'draftParts', 'draftText', 'shortcuts', 'draftWatcher'].includes(entry.name.getText(ast)));
  });
  const writes = [];
  const carets = [];
  const document = { body: {} };
  const composer = ref({ setCaret: offset => carets.push(offset), focus() { document.activeElement = this; } });
  const bindings = {
    computed, draftKey, drafts, composeDraftContext, splitDraftContext, contextOpen: ref(true),
    useComposerShortcuts, composer, contextPicker: ref(), canReference: ref(true),
    nextTick, document, view: ref('chat'), newChat: ref(false), interactionState: ref({ expanded: false }), resizeComposer() {},
    props: { desktopWorkspace: true }, selectedId: draftKey, draftImages: ref([]), voice: { busy: ref(false) }, shallowRef,
    watch, toRaw, draftsStorageKey: 'drafts', sessionStorage: { setItem: (_, value) => writes.push(JSON.parse(value)[draftKey.value]) },
  };
  const editor = vm.runInNewContext(stripTypeScriptTypes(script.map(node => node.getText(ast)).join('\n')) +
    '\n({ draft, draftParts, draftText, insertContext, removeContext, onKeydown, state: { shortcuts, turns, contextOpen, sessionStorage } })', bindings);
  return { page, ...editor, carets, writes, document, composer };
}

test('行内新增只保存最终草稿，开头露出的引用按原顺序去重，存储失败保留内存稿', async () => {
  const file = '[路径](</src/index.ts>)';
  const chat = '[讨论](codex://threads/review)';
  const { draft, draftText, insertContext, carets, state, writes } = contextEditor(ref('chat'), reactive({}));
  const body = file + '\r\n\r\n正文';
  draft.value = '@chat' + body;
  state.shortcuts.input(5);
  writes.length = 0;
  insertContext(chat);
  assert.deepEqual(writes, [[file, chat, '', '正文'].join('\n')]);
  await nextTick();
  assert.deepEqual(carets, [0]);

  draft.value = '@file' + body;
  state.shortcuts.input(5);
  writes.length = 0;
  insertContext(file);
  assert.deepEqual(writes, [body]);
  insertContext(file);
  assert.equal(writes.length, 1, '面板重复选择不写入');

  draftText.value = '前 @chat后';
  state.shortcuts.input(7);
  const saved = draft.value;
  const setItem = state.sessionStorage.setItem;
  state.sessionStorage.setItem = () => { throw new Error('存储空间不足'); };
  insertContext(chat);
  assert.equal(draft.value, [file, chat, '', '前 后'].join('\n'));
  await nextTick();
  assert.equal(carets.at(-1), 2);
  assert.equal(writes.at(-1), saved);
  state.sessionStorage.setItem = setItem;
  draftText.value += '！';
  assert.equal(writes.at(-1), [file, chat, '', '前 后！'].join('\n'));
});

function contextTags({ page, draftParts, removeContext }) {
  // 只渲染已添加的上下文，共用页面的标签模板和移除事件。
  const template = page.match(/<div\b[^>]*aria-label="已添加的上下文"[\s\S]*?<\/div>/)[0];
  const render = compile(template, { isCustomElement: tag => tag === 'Close' });
  const cache = [];
  const tags = () => render({ draftParts: draftParts.value, removeContext }, cache);
  const rows = () => tags().children[0].children;
  const removeButton = row => row.children.find(child => child.type === 'button').props;
  return { tags, rows, removeButton };
}

test('正文编辑复用引用，行内去重、移除同名文件与切聊粘贴保留各自路径和正文', async () => {
  const tab = '[预览 \\[UI\\]](plugin://browser@openai-bundled?mention=tab-v1&browserId=work&tabId=tab&title=%E9%A2%84%E8%A7%88&url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2)';
  const file = '[index.ts](</project/src/index.ts>)';
  const sibling = '[index.ts](</project/' + '测试 (UI)/'.repeat(32) + 'index.ts>)';
  const chat = threadContext({ id: 'review', title: '检查 C:\\work\\[UI]\r\n目录' });
  const body = '[说明](</project/README.md>)\r\n\r\n请保留这个正文链接。' + '\n后续正文。'.repeat(1024);
  const draftKey = ref('chat');
  const drafts = reactive({ chat: [tab, file, chat.mention, sibling, '', body].join('\r\n') });
  const parts = splitDraftContext(drafts.chat);
  assert.deepEqual(parts.contexts.map(entry => entry.label), ['预览 [UI]', 'index.ts', '检查 C:\\work\\[UI] 目录', 'index.ts']);
  assert.equal(parts.text, body);

  const editor = contextEditor(draftKey, drafts);
  const { draft, draftParts, draftText, insertContext, carets, state } = editor;
  const { tags, rows, removeButton } = contextTags(editor);
  const initialTags = tags();
  const originalContexts = draftParts.value.contexts;
  const start = body.indexOf('请');
  draftText.value = body.slice(0, start) + '@index' + body.slice(start);
  assert.equal(tags(), initialTags);
  state.shortcuts.input(start + '@index'.length);
  assert.equal(state.shortcuts.inline.value.query, 'index');
  insertContext(sibling);
  await nextTick();
  assert.equal(state.shortcuts.inline.value, undefined);
  assert.equal(state.contextOpen.value, false);
  assert.deepEqual(carets, [start]);
  assert.equal(draftParts.value.contexts, originalContexts);
  assert.equal(draft.value, [tab, file, chat.mention, sibling, '', body].join('\n'));

  removeButton(rows()[1]).onClick();
  assert.equal(draft.value, [tab, chat.mention, sibling, '', body].join('\n'));
  assert.deepEqual(splitDraftContext(draft.value), {
    contexts: [parts.contexts[0], parts.contexts[2], parts.contexts[3]], text: body,
  });
  insertContext(file);
  assert.equal(draft.value, [tab, chat.mention, sibling, file, '', body].join('\n'));

  draftKey.value = 'other';
  draftText.value = tab + '\n\n另一份正文';
  assert.equal(draftText.value, '另一份正文');
  assert.deepEqual(draftParts.value.contexts, [parts.contexts[0]]);
  assert.deepEqual(rows().map(row => row.children[0].children), ['预览 [UI]']);
  draftKey.value = 'chat';
  assert.equal(draftText.value, body);
  assert.deepEqual(rows().map(row => row.key), [tab, chat.mention, sibling, file]);

  draft.value = '';
  assert.equal(tags().type, Comment);
  draftText.value = file + '\n\n新稿';
  assert.equal(rows()[0].key, file);
  draft.value = sibling + '\n\n新稿';
  const button = removeButton(rows()[0]);
  assert.equal(button['aria-label'], '移除 index.ts');
  button.onClick();
  assert.equal(draft.value, '新稿');
});

test('键盘移除引用后优先聚焦下一项，再取上一项，移除最后一项回到正文，按住回车不连删', async () => {
  const first = '[index.ts](</a/index.ts>)';
  const middle = '[讨论](codex://threads/review)';
  const last = '[index.ts](</b/index.ts>)';
  const body = '保留正文\n继续写';
  const editor = contextEditor(ref('chat'), reactive({ chat: [first, middle, last, '', body].join('\n') }));
  const { document, composer, draft, writes } = editor;
  const { rows, removeButton } = contextTags(editor);
  const buttons = rows().map(() => ({ isConnected: true, focus() { document.activeElement = this; } }));
  const tag = target => target && { querySelector: () => target };
  buttons[1].focus();
  for (const [index, expected, saved] of [
    [1, buttons[2], [first, last, '', body].join('\n')],
    [1, buttons[0], first + '\n\n' + body],
    [0, composer.value, body],
  ]) {
    const action = removeButton(rows()[index]);
    const button = buttons[index];
    assert.equal(document.activeElement, button);
    button.parentElement = { nextElementSibling: tag(buttons[index + 1]), previousElementSibling: tag(buttons[index - 1]) };
    for (const repeat of [false, true]) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
      action.onKeydown(event);
      assert.equal(event.defaultPrevented, repeat);
    }
    action.onClick({ currentTarget: button, detail: 0 });
    buttons.splice(index, 1);
    document.activeElement = document.body;
    await nextTick();
    assert.equal(document.activeElement, expected);
    assert.equal(draft.value, saved);
  }
  assert.equal(writes.length, 3);
});

test('移除引用时指针点击、按钮未聚焦、主动移焦或切稿都不抢焦点', async () => {
  const file = '[文件](</src/index.ts>)';
  const draftKey = ref('chat');
  const { draft, document, removeContext } = contextEditor(draftKey, reactive({ other: '另一份草稿' }));
  const button = { parentElement: {} };
  const other = {};
  for (const [before, after, key, detail = 0] of [
    [button, document.body, 'chat', 1],
    [document.body, document.body, 'chat'],
    [button, button, 'chat'],
    [button, other, 'chat'],
    [button, document.body, 'other'],
  ]) {
    draft.value = file + '\n\n原稿';
    document.activeElement = before;
    removeContext(file, { currentTarget: button, detail });
    assert.equal(document.activeElement, before);
    assert.equal(draft.value, '原稿');
    document.activeElement = after;
    draftKey.value = key;
    await nextTick();
    assert.equal(document.activeElement, after);
  }
  assert.equal(draft.value, '另一份草稿');
});

test('正文首行是引用或普通链接时，连续编辑、移除最后一个标签和切稿后的显示与保存值重读一致', () => {
  const file = '[文件](</src/index.ts>)';
  const draftKey = ref('empty');
  const { draft, draftParts, draftText, insertContext, removeContext, writes } = contextEditor(draftKey, reactive({}));

  function checkSavedDraft(expected) {
    const saved = writes.at(-1);
    assert.equal(saved, expected);
    assert.equal(draft.value, saved);
    const restored = splitDraftContext(saved);
    assert.deepEqual(draftParts.value.contexts, restored.contexts);
    assert.equal(draftText.value, restored.text);
  }

  for (const [key, firstLine] of [
    ['same', file],
    ['different', '[讨论](codex://threads/review)'],
    ['markdown', '[文档](https://example.com)'],
  ]) {
    draftKey.value = key;
    insertContext(file);
    const contexts = draftParts.value.contexts;
    const body = firstLine + '\n\n正文';
    const edited = body + '续写';
    draftText.value = body;
    assert.equal(draftText.value, body);
    checkSavedDraft(file + '\n\n' + body);
    draftText.value += '续写';
    checkSavedDraft(file + '\n\n' + edited);
    assert.equal(draftParts.value.contexts, contexts);

    removeContext(file);
    checkSavedDraft(edited);
    if (key === 'markdown') assert.equal(draftText.value, edited);
    draftKey.value = 'empty';
    assert.equal(draftText.value, '');
    draftKey.value = key;
    checkSavedDraft(edited);
  }
});

test('桌面文件引用阻止历史回填，移除后只取正文，退出后重读同 ID 的等长更正', t => {
  globalThis.window = { getSelection: () => ({ isCollapsed: true }) };
  t.after(() => { delete globalThis.window; });
  const { draft, draftText, draftParts, insertContext, removeContext, onKeydown, state, writes } = contextEditor(ref('chat'), reactive({}));
  const file = '[当前文件](</src/current.ts>)';
  const body = '历史正文\n保留换行';
  const prefix = '[旧文件](</src/old.ts>)\n[旧聊天](codex://threads/previous)\n\n';
  const loadedTurns = text => [{ id: 'turn', status: 'completed', items: [
    { id: 'user', type: 'userMessage', content: [{ type: 'text', text: prefix + text }] },
  ] }];
  state.turns.value = loadedTurns(body);
  function press(key) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
    onKeydown(event);
    return event.defaultPrevented;
  }

  insertContext(file);
  assert.equal(draftText.value, '');
  assert.equal(press('ArrowUp'), false);
  assert.equal(draft.value, file + '\n\n');
  assert.deepEqual(writes, [file + '\n\n']);

  removeContext(file);
  assert.equal(press('ArrowUp'), true);
  assert.equal(draftText.value, body);
  assert.equal(draft.value, body);
  assert.deepEqual(draftParts.value.contexts, []);
  assert.deepEqual(writes, [file + '\n\n', '', body]);

  assert.equal(press('ArrowDown'), true);
  assert.equal(draft.value, '');
  const corrected = '更正正文\n保留换行';
  assert.equal(corrected.length, body.length);
  state.turns.value = loadedTurns(corrected);
  assert.equal(press('ArrowUp'), true);
  assert.equal(draftText.value, corrected);
  assert.equal(draft.value, corrected);
  assert.deepEqual(draftParts.value.contexts, []);
  assert.deepEqual(writes, [file + '\n\n', '', body, '', corrected]);
});

test('桌面快捷操作保留正文、引用与光标，历史只取当前聊天已加载的用户正文', async t => {
  globalThis.window = { getSelection: () => ({ isCollapsed: true }) };
  t.after(() => { delete globalThis.window; });
  const text = ref(''), draftKey = ref('first'), carets = [], actions = [];
  const user = text => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  const answers = JSON.stringify([{ answer: '较早消息' }]);
  const earlier = user('<send_user_message_question_reply>' + answers + '</send_user_message_question_reply>');
  const request = {
    type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
    output: '<codex_delegation><source_thread_id>parent</source_thread_id><input>[文件](</tmp/b>)\n\n追加 &amp; 说明</input></codex_delegation>',
  };
  const keys = useComposerShortcuts({
    editor: ref({ setCaret: i => carets.push(i) }), picker: ref(), text, draftKey,
    canReference: () => true, canRecall: () => draftKey.value === 'first',
    commands: () => [{ id: 'plan', label: '规划', enabled: true, run: () => actions.push(text.value) },
      { id: 'goal', label: '目标', enabled: false, run: () => assert.fail('未开放的目标不能调用') }],
    turns: () => [{ items: [earlier, { type: 'agentMessage', text: '回复' }, request,
      { ...request, name: 'other_tool' }, { ...request, output: '普通工具输出' },
      user('[文件](</tmp/a>)\n\n已发送\n多行'), user('[文件](</tmp/a>)\n\n '),
      { type: 'userMessage', content: [{ type: 'image' }] }, { ...user('摘要'), contentSource: 'desktop-summary' }] }],
  });
  const type = (value, offset = value.length) => { text.value = value; keys.input(offset); };
  const press = (key, opts) => keys.keydown({ key, preventDefault() {}, ...opts });
  for (const raw of ['mail@example.test', 'https://a/b', '/goal', '/usr/bin']) {
    type(raw); assert.equal(keys.inline.value, undefined);
  }
  const paragraph = '长段正文'.repeat(2048);
  const prefix = paragraph + '\n@中文📂';
  const draft = prefix + '后文 /pl';
  type(draft, prefix.length);
  assert.equal(keys.inline.value.query, '中文📂');
  keys.input(paragraph.length);
  assert.equal(keys.inline.value, undefined);
  assert.equal(keys.consume(), false);
  type(paragraph + '\u3000/规划');
  assert.equal(keys.commands.value[0].id, 'plan');
  for (const raw of [paragraph, '前文 @中文\t后文', '@目录/pl', '@中文\n后文']) {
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
  const parse = t.mock.method(JSON, 'parse');
  const answerReads = () => parse.mock.calls.filter(call => call.arguments[0] === answers).length;
  press('ArrowUp'); assert.equal(text.value, '已发送\n多行');
  assert.equal(answerReads(), 0);
  earlier.content[0].text = '更正消息';
  request.output = '历史回包已变化';
  press('ArrowUp'); assert.equal(text.value, '追加 & 说明');
  assert.equal(answerReads(), 0);
  press('ArrowUp'); assert.equal(text.value, '较早消息');
  assert.equal(answerReads(), 1);
  press('ArrowUp'); assert.equal(text.value, '较早消息');
  press('ArrowDown'); assert.equal(text.value, '追加 & 说明');
  press('ArrowUp'); assert.equal(text.value, '较早消息');
  assert.equal(answerReads(), 1, '翻回已读正文不重复解析问答');
  parse.mock.restore();
  press('ArrowDown'); assert.equal(text.value, '追加 & 说明');
  press('ArrowDown'); assert.equal(text.value, '已发送\n多行');
  press('ArrowDown'); assert.equal(text.value, '');
  press('ArrowUp'); press('ArrowUp'); assert.equal(text.value, '更正消息');
  type('已经编辑'); press('ArrowUp'); assert.equal(text.value, '已经编辑');
  type('/pl'); draftKey.value = 'other';
  await nextTick();
  assert.equal(keys.inline.value, undefined);
  type(''); press('ArrowUp'); assert.equal(text.value, '');
});
