import test from 'node:test';
import assert from 'node:assert/strict';
import { activityIconKind, activityPrefix, runningActivityLabel, activitySummary, conversationBlocks, fileChangeLabel, itemDeclined, itemFailed, itemLabel, webCitationText, assistantMessageText, turnDuration, turnFileChanges, diffRows, navigationMessages, presentedItem } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { subagentDetails } from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';

test('文件差异按段头恢复行号，不把文件头当增删行，原文可完整复制', () => {
  const text = '--- a/test.ts\n+++ b/test.ts\n@@ -12,2 +14,2 @@\n context\n-old\n+new\n@@ -30 +32 @@\n-last\n+next';
  const rows = diffRows(text);
  assert.deepEqual(rows.map(row => row.number), [undefined, undefined, undefined, 14, 13, 15, undefined, 30, 32]);
  assert.deepEqual(rows.slice(3, 6).map(row => row.kind), ['context', 'removed', 'added']);
  assert.equal(rows.map(row => row.text).join('\n'), text);
  assert.deepEqual(diffRows('+first\n+second').map(row => row.number), [1, 2]);
  assert.equal(diffRows('没有可用的差异正文')[0].number, undefined);
});

test('耗时只用已完成轮次的官方耗时或起止时间，不将失败和缺失数据当完成', () => {
  const turn = { id: 'turn', status: 'completed', items: [], startedAt: 1000, completedAt: 83000 };
  assert.equal(turnDuration(turn), '用时 1 分钟 22 秒');
  assert.equal(turnDuration({ ...turn, durationMs: 3661000 }), '用时 1 小时 1 分钟 1 秒');
  assert.equal(turnDuration({ ...turn, durationMs: 0 }), '用时不到 1 秒');
  for (const status of ['failed', 'interrupted', 'inProgress']) assert.equal(turnDuration({ ...turn, status }), '');
  assert.equal(turnDuration({ id: 'old', status: 'completed', items: [] }), '');
  assert.equal(turnDuration({ ...turn, completedAt: 1 }), '');
});

test('本轮文件卡片归并重复路径并保留原条目，不计入失败编辑，未知行数不冒充零', () => {
  const first = { id: 'one', type: 'fileChange', status: 'completed', changes: [{ path: '/a', additions: 4, deletions: 1 }] };
  const second = { id: 'two', type: 'fileChange', status: 'completed', changes: [{ path: '/a', additions: 2, deletions: 3 }, { path: '/b' }] };
  const rows = turnFileChanges([first, second, { id: 'bad', type: 'fileChange', status: 'failed', changes: [{ path: '/bad', additions: 100 }] }]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { path: '/a', additions: 6, deletions: 4, items: [first, second] });
  assert.equal(rows[1].additions, undefined);
  assert.equal(rows[1].deletions, undefined);
  assert.deepEqual(turnFileChanges([]), []);
});

test('网页引用在流式分片收齐后显示数量，普通文字与链接保持原样', () => {
  const refs = '\uE200cite\uE202turn11view2\uE202turn3search4\uE202turn8view3\uE201';
  const text = '官网 [示例](https://example.com)，编号 turn11view2。';
  for (let end = 0; end < refs.length; end++) assert.equal(webCitationText(text + refs.slice(0, end)), text);
  assert.equal(webCitationText(text + refs + ' 继续。'), text + '〔3 处网页引用〕 继续。');
  assert.equal(assistantMessageText('  ' + text + refs + '\n'), '  ' + text + '〔3 处网页引用〕\n');
  assert.equal(webCitationText(refs + '\uE200cite\uE202turn4view1\uE202turn4view1\uE201'), '〔3 处网页引用〕〔1 处网页引用〕');
});

test('执行分组保留消息顺序，新的正文分隔操作，实时追加不改变组标识', () => {
  const items = [
    { id: 'user', type: 'userMessage' },
    { id: 'reason', type: 'reasoning' },
    { id: 'command', type: 'commandExecution' },
    { id: 'browser', type: 'mcpToolCall', server: 'cua_repl' },
    { id: 'progress', type: 'agentMessage', text: '正在检查' },
    { id: 'file', type: 'fileChange', changes: [{ path: 'a.vue', kind: { type: 'add' } }] },
    { id: 'steer', type: 'steered' },
  ];
  const blocks = conversationBlocks(items);
  assert.deepEqual(blocks.map((block) => [block.id, block.type, block.items.map((item) => item.id)]), [
    ['user', 'message', ['user']], ['command', 'activity', ['command', 'browser']],
    ['progress', 'message', ['progress']], ['file', 'activity', ['file']],
  ]);
  const next = conversationBlocks([...items, { id: 'command2', type: 'commandExecution' }]);
  assert.equal(next.at(-1).id, 'file');
  assert.equal(next.at(-1).items.length, 2);
  assert.equal(blocks.at(-1).items.length, 1);
  assert.equal(activitySummary(blocks[1].items), '使用了电脑操作 · 运行了命令');
  assert.equal(fileChangeLabel(items[5].changes[0]), '已创建');
});

test('混合活动保留摘要顺序、去重路径和集成，每条命令只判断一次动作', () => {
  let reads = 0;
  const command = type => ({ type: 'commandExecution', commandActions: [{ type }], command: 'fixture' });
  const reading = command('read');
  const every = reading.commandActions.every.bind(reading.commandActions);
  reading.commandActions.every = predicate => { reads++; return every(predicate); };
  const items = [
    reading, command('search'), command('listFiles'), command('unknown'), command('unknown'),
    { type: 'fileChange', changes: [{ path: '/a' }, { path: '/b' }, { path: '/a' }] },
    { type: 'mcpToolCall', server: 'browser' }, { type: 'webSearch' }, { type: 'mcpToolCall', server: 'browser' },
    { type: 'imageView' }, { type: 'collabAgentToolCall', receiverThreadIds: ['a'] },
  ];
  assert.equal(activitySummary(items), '使用了浏览器 · 已搜索网页 · 编辑了 2 个文件 · 已读取文件 · 已搜索文件 · 已查看文件列表 · 运行了 2 个命令 · 已查看 1 张图像 · 调用了 1 个子智能体');
  assert.equal(reads, 1);
});

test('分组仅替换变化的尾部，前插或重排仍按标识复用原分组', () => {
  const user = { id: 'u', type: 'userMessage' };
  const tool = { id: 't', type: 'commandExecution' };
  const reply = { id: 'a', type: 'agentMessage', text: '正文' };
  const original = conversationBlocks([tool, reply], [], 'thread');
  const appended = conversationBlocks([tool, { ...reply, text: '正文续写' }], original, 'thread');
  assert.equal(appended[0], original[0]);
  assert.notEqual(appended[1], original[1]);
  const inserted = conversationBlocks([user, tool, reply], original, 'thread');
  assert.equal(inserted[1], original[0]);
  assert.equal(inserted[2], original[1]);
  const reordered = conversationBlocks([reply, tool, user], inserted, 'thread');
  assert.equal(reordered[0], original[1]);
  assert.equal(reordered[2], inserted[0]);
  assert.equal(conversationBlocks([reply, tool, user, { id: 'r', type: 'reasoning' }], reordered, 'thread'), reordered);
});

test('末条续写跳过同位置的旧回复，同 ID 换成未收齐的标记时重新判断可见性', () => {
  let reads = 0;
  const earlier = {
    id: 'earlier', type: 'agentMessage',
    get text() {
      reads++;
      return '已完成的回复';
    },
  };
  const reply = { id: 'reply', type: 'agentMessage', text: '正文' };
  const original = conversationBlocks([earlier, reply], [], 'thread');
  assert.equal(reads, 1);
  const continued = { ...reply, text: '正文续写' };
  const appended = conversationBlocks([earlier, continued], original, 'thread');
  assert.equal(reads, 1);
  assert.equal(appended[0], original[0]);
  assert.equal(appended[1].items[0], continued);

  const partial = { id: 'earlier', type: 'agentMessage', text: '::browser-complete{title="' };
  const changed = conversationBlocks([partial, continued], appended, 'thread');
  assert.deepEqual(changed, [appended[1]]);
});

test('末条续写复用连续工具组，组内变化和尾部追加不改写原组', () => {
  let reads = 0;
  const tools = Array.from({ length: 15 }, (_, index) => ({
    id: 'tool-' + index, type: 'commandExecution',
    get status() { reads++; return 'completed'; },
  }));
  const reply = { id: 'reply', type: 'agentMessage', text: '正文' };
  const original = conversationBlocks([...tools, reply], [], 'thread');
  Object.freeze(original[0].items);
  reads = 0;
  const continued = { ...reply, text: '正文续写' };
  const appended = conversationBlocks([...tools, continued], original, 'thread');
  assert.equal(appended[0], original[0]);
  assert.equal(appended[1].items[0], continued);
  assert.ok(reads <= tools.length * 2, '每条至多判断一次是否运行中');

  const extra = { id: 'extra', type: 'commandExecution', status: 'completed' };
  const extended = conversationBlocks([...tools, { id: 'hidden', type: 'reasoning' }, extra, reply], original, 'thread');
  assert.deepEqual(extended[0].items, [...tools, extra]);
  assert.equal(extended[1], original[1]);
  const changed = [tools[0], { ...tools[1], status: 'running' }, ...tools.slice(2)];
  const mixed = conversationBlocks(changed, original);
  assert.equal(mixed.length, 1);
  for (const previous of [original, mixed]) {
    const split = conversationBlocks(changed, previous, 'thread');
    assert.deepEqual(split.map(block => block.items.length), [1, 1, 13]);
    assert.deepEqual(split.flatMap(block => block.items), changed);
  }
  const shorter = [tools[0], tools[2], tools[1]];
  assert.deepEqual(conversationBlocks(shorter, original, 'process')[0].items, shorter);
});

test('执行组按子线程计数，启动和完成事件不重复计算', () => {
  const started = { id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-a', agentPath: '/root/research' };
  const completed = { ...started, id: 'end', kind: 'completed' };
  const other = { ...started, id: 'other', agentThreadId: 'child-b', agentPath: '/root/implementation' };
  assert.equal(activitySummary([started, completed, other]), '调用了 2 个子智能体');
  assert.equal(itemLabel(started), '已启动子智能体 · research');
  assert.equal(itemLabel(completed), '子智能体已完成 · research');
  assert.equal(itemLabel({ id: 'read', type: 'commandExecution', commandActions: [{ type: 'read', name: 'README.md' }] }), 'README.md');
});

test('桌面按原顺序独立展示进度、工具和图片，保留追加消息、最终回复和旧版未知阶段正文', () => {
  const items = [
    { id: 'user', type: 'userMessage' },
    { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '正在检查' },
    { id: 'command', type: 'commandExecution', status: 'completed', command: 'npm test' },
    { id: 'image', type: 'imageView', path: '/fixture/check.png' },
    { id: 'followup', type: 'userMessage' },
    { id: 'next-progress', type: 'agentMessage', phase: 'commentary', text: '继续检查' },
    { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '已经完成' },
    { id: 'legacy', type: 'agentMessage', text: '没有阶段的旧回复' },
  ];
  const desktop = conversationBlocks(items, [], 'thread');
  assert.deepEqual(desktop.map(block => [block.type, block.items.map(item => item.id)]), [
    ['message', ['user']], ['message', ['progress']], ['activity', ['command']], ['images', ['image']], ['message', ['followup']],
    ['message', ['next-progress']], ['message', ['final']], ['message', ['legacy']],
  ]);
  assert.equal(activitySummary(desktop[2].items), '已运行 npm test');
  assert.equal(desktop[5].items[0].text, '继续检查');
  assert.deepEqual(desktop.flatMap(block => block.items), items);
  const mobile = conversationBlocks(items);
  assert.equal(mobile.find(block => block.id === 'progress').type, 'message');
  assert.equal(mobile.find(block => block.id === 'image').type, 'message');
});

test('展开的桌面过程按进度、命令和图片分段，已完成批次不混入当前运行项', () => {
  const items = [
    { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '读取项目' },
    ...Array.from({ length: 15 }, (_, index) => ({ id: 'tool-' + index, type: 'mcpToolCall', tool: 'sodeck_exec_start', status: 'completed' })),
    { id: 'img-a', type: 'imageView' }, { id: 'img-b', type: 'imageView' },
    { id: 'command', type: 'commandExecution', status: 'completed' },
    { id: 'current', type: 'commandExecution', status: 'inProgress' },
  ];
  const blocks = conversationBlocks(items, [], 'process');
  assert.deepEqual(blocks.map(block => [block.type, block.items.length]), [
    ['message', 1], ['activity', 15], ['images', 2], ['activity', 1], ['activity', 1],
  ]);
  assert.deepEqual(blocks.flatMap(block => block.items), items);
  const next = conversationBlocks([...items.slice(0, -1), { ...items.at(-1), status: 'completed' }], blocks, 'process');
  assert.equal(next[1], blocks[1]);
  assert.equal(next[2], blocks[2]);
  assert.equal(next.at(-1).items.length, 2);
});

test('空进度不拆散连续执行，后续收到正文时按原顺序显示', () => {
  const command = { id: 'command', type: 'commandExecution', status: 'completed' };
  const blank = { id: 'blank', type: 'agentMessage', phase: 'commentary', text: ' \n ' };
  const next = { ...command, id: 'next' };
  for (const presentation of [undefined, 'thread', 'process']) {
    const blocks = conversationBlocks([command, blank, next], [], presentation);
    assert.deepEqual(blocks.map(block => block.items.map(item => item.id)), [['command', 'next']]);
    assert.equal(activitySummary(blocks[0].items), '运行了 2 个命令');
    const changed = conversationBlocks([command, { ...blank, text: '检查完成' }, next], blocks, presentation);
    assert.deepEqual(changed.flatMap(block => block.items.map(item => item.id)), ['command', 'blank', 'next']);
  }
  assert.deepEqual(conversationBlocks([{ ...blank, text: '::browser-complete{title="' }]), []);
});

test('浏览器完成事件显示可读状态，流式标记不泄露且代码示例保留', () => {
  const event = '::browser-complete{title="Checked reference page availability"}';
  for (let i = 1; i < event.length; i++) assert.equal(assistantMessageText(event.slice(0, i)), '');
  assert.equal(assistantMessageText(event), 'Checked reference page availability');
  assert.equal(assistantMessageText(' \n' + event + '\t'), 'Checked reference page availability');
  assert.equal(assistantMessageText('::browser-complete{title=""}'), '');
  const malformed = '  ::browser-complete{title=无引号}  ';
  assert.equal(assistantMessageText(malformed), malformed);
  assert.equal(assistantMessageText('```text\n' + event + '\n```'), '```text\n' + event + '\n```');
  assert.equal(assistantMessageText('普通回复'), '普通回复');
});


test('单个命令摘要保留命令，同类文件动作才用读取摘要，混合脚本不误报成读取', () => {
  const command = { id: 'cmd', type: 'commandExecution', status: 'completed', command: "python3 - <<'PY'\nprint(\"fixture\")\nPY" };
  assert.equal(activitySummary([command]), "已运行 python3 - <<'PY' print(\"fixture\") PY");
  const reading = { ...command, commandActions: [{ type: 'read', name: 'README.md' }, { type: 'read', name: 'package.json' }] };
  assert.equal(activitySummary([reading]), '已读取 README.md、package.json');
  assert.equal(activityIconKind(reading), 'read');
  assert.equal(activityPrefix({ ...reading, status: 'running' }), '正在读取');
  const mixed = { ...command, commandActions: [{ type: 'read', name: 'README.md' }, { type: 'unknown', command: 'npm test' }] };
  assert.equal(activitySummary([mixed]), activitySummary([command]));
  assert.equal(activityIconKind(mixed), 'command');
  assert.equal(activitySummary([reading, command]), '已读取文件 · 运行了命令');
  assert.equal(activitySummary([{ ...command, status: 'failed', exitCode: 1 }]), "未成功 python3 - <<'PY' print(\"fixture\") PY");
});

test('拒绝状态不冒充失败或成功，文件拒绝和不支持预览仍保持可区分', () => {
  const declined = { id: 'declined', type: 'commandExecution', status: 'declined', exitCode: 1, command: 'npm test' };
  assert.equal(itemDeclined(declined), true);
  assert.equal(itemFailed(declined), false);
  assert.equal(activityPrefix(declined), '已拒绝');
  const rejectedFile = { id: 'file', type: 'fileChange', status: 'declined', changes: [{ path: '/fixture/report.pdf', kind: 'delete' }] };
  assert.equal(activityPrefix(rejectedFile), '已拒绝');
  assert.deepEqual(turnFileChanges([rejectedFile]), []);
  const unsupported = { id: 'unsupported', type: 'fileChange', status: 'completed', changes: [{ path: '/fixture/report.pdf', kind: 'update' }] };
  assert.equal(itemFailed(unsupported), false);
  assert.equal(activityPrefix(unsupported), '已编辑');
});

test('运行摘要与图标跟随最新实际操作，旧命令不遮盖后续读取或协作', () => {
  const first = { id: 'old', type: 'commandExecution', status: 'inProgress', command: 'npm test' };
  const current = { id: 'current', type: 'commandExecution', status: 'inProgress', commandActions: [{ type: 'read', name: 'README.md' }] };
  assert.equal(runningActivityLabel([first, current]), '正在读取 README.md');
  assert.equal(activityIconKind(current), 'read');
  assert.equal(runningActivityLabel([first, { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress' }]), '正在等待子智能体');
  assert.equal(activityIconKind({ type: 'collabAgentToolCall' }), 'connection');
});

test('提问刻度和正文查找保留轮次、消息来源且不搜索未展开的命令输出', () => {
  const turns = [{ id: 'turn-one', items: [
    { type: 'userMessage', id: 'question', content: [{ type: 'text', text: '怎么处理？' }] },
    { type: 'commandExecution', id: 'tool', aggregatedOutput: '内部输出' },
    { type: 'agentMessage', id: 'answer', text: '处理完毕' },
  ] }, { id: 'turn-two', items: [
    { type: 'userMessage', id: 'image', content: [{type: 'image'}] },
    { type: 'plan', id: 'plan', text: '下一步' },
  ] }];
  assert.deepEqual(navigationMessages(turns,false),[
    {turnId:'turn-one',rowId:'question',own:true,text:'怎么处理？'},
    {turnId:'turn-two',rowId:'image',own:true,text:'附件消息'},
  ]);
  assert.deepEqual(navigationMessages(turns,true).map(row=>row.rowId), ['question','answer','image','plan']);
});

test('已加载的长正文按详情版本搜索，流式尾部只拼一次，过期内容不命中', () => {
  const item = { id: 'reply', type: 'agentMessage', detailsAvailable: true, detailVersion: 'new', deferredText: {tail:'补充'} };
  const turns = [{id:'turn',items:[item]}];
  const rows = version => navigationMessages(turns, true, row => presentedItem(row, {text:'之前的答复'}, version));
  assert.equal(rows('new')[0].text, '之前的答复补充');
  assert.deepEqual(rows('old'), []);
});

test('普通子任务详情换版时保留当前等待、失败和目标，同版响应才恢复详情', () => {
  const current = {
    id: 'delegate', type: 'collabAgentToolCall', detailsAvailable: true, detailVersion: 'v2',
    status: 'inProgress', receiverThreadIds: ['child-new'],
  };
  const stale = {
    ...current, status: 'completed', receiverThreadIds: ['child-old'],
    agentsStates: { 'child-old': { status: 'completed', agentPath: '/root/old' } },
  };
  const waiting = presentedItem(current, stale, 'v1');
  assert.equal(waiting.status, 'inProgress');
  assert.deepEqual(waiting.receiverThreadIds, ['child-new']);
  assert.equal(waiting.agentsStates, undefined);
  assert.equal(subagentDetails(waiting)[0].id, 'child-new');

  const failedCurrent = { ...current, status: 'failed', receiverThreadIds: ['child-failed'] };
  const failed = presentedItem(failedCurrent, stale, 'v1');
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.receiverThreadIds, ['child-failed']);

  const detail = {
    ...current, status: 'completed',
    agentsStates: { 'child-new': { status: 'completed', agentPath: '/root/new' } },
  };
  const recovered = presentedItem(current, detail, 'v2');
  assert.equal(recovered.status, 'completed');
  assert.deepEqual(recovered.agentsStates, detail.agentsStates);
  assert.equal(subagentDetails(recovered)[0].id, 'child-new');
});
