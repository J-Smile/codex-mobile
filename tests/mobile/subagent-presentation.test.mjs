import test from 'node:test';
import assert from 'node:assert/strict';
import { isSubagentItem, subagentDetails, subagentLabel, subagents } from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { subagentTargets } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';
import { activitySummary, conversationBlocks, itemFailed, itemLabel, presentedItem } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { conversationLink } from '../../apps/mobile/src/features/conversation/links.ts';

test('子智能体生命周期保留名称、模型和子线程身份，不把启动当成完成', () => {
  const item = { id: 'started', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/research', model: 'model-a', reasoningEffort: 'high' };
  const agent = subagents(item)[0];
  assert.equal(agent.id, 'child');
  assert.equal(agent.name, 'research');
  assert.equal(agent.status, '已启动');
  assert.equal(agent.completed, false);
  assert.equal(agent.model, 'model-a');
  assert.equal(agent.effort, 'high');
  assert.equal(subagentLabel(item), '已启动子智能体 · research');
  assert.equal(subagents({ ...item, kind: 'completed' })[0].completed, true);
  assert.equal(subagents({ ...item, kind: 'interrupted' })[0].status, '已中断');
  assert.equal(subagents({ ...item, kind: 'interacted' })[0].status, '已联系');
});

test('协作调用的完成状态与子智能体本身的执行状态分别呈现，结果文本完整保留', () => {
  const item = { id: 'call', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child-a', 'child-a', 'child-b'], agentsStates: {
    'child-a': { status: 'running', message: null },
    'child-b': { status: 'completed', message: '完整结果\n' + '长行'.repeat(500) },
    'child-c': { status: 'errored', message: '执行失败详情' },
  } };
  const agents = subagents(item);
  assert.deepEqual(agents.map((agent) => agent.id), ['child-a', 'child-b', 'child-c']);
  assert.equal(agents[0].status, '执行中');
  assert.equal(agents[0].completed, false);
  assert.equal(agents[1].message, item.agentsStates['child-b'].message);
  assert.equal(agents[2].failed, true);
  assert.equal(subagentLabel(item), '已结束等待 · 1 项未成功');
});

test('无目标的等待不虚构子对话，其他工具仍沿用原渲染', () => {
  assert.deepEqual(subagents({ id: 'wait', type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: [], agentsStates: {} }), []);
  assert.deepEqual(subagents({ id: 'missing', type: 'subAgentActivity', kind: 'started' }), []);
  const activity = { id: 'blank', type: 'subAgentActivity', kind: 'started', agentThreadId: '  ', agentPath: '/root/check' };
  assert.equal(itemLabel(activity), '已启动子智能体');
  assert.equal(itemLabel({ ...activity, agentThreadId: 'child', agentPath: '' }), '已启动子智能体 · 子智能体');
  assert.equal(isSubagentItem({ id: 'command', type: 'commandExecution' }), false);
});

test('多目标记录按出现顺序去重，兼容缺失状态和单个目标值', () => {
  const agents = subagents({
    id: 'call', type: 'collabAgentToolCall', receiverThreadIds: [' child-a ', '', 'child-a', '  '],
    agentsStates: {
      'child-b': { status: 'running' },
      'child-a': { status: 'completed' },
      '': { status: 'errored' },
    },
  });
  assert.deepEqual(agents.map(agent => agent.id), ['child-a', 'child-b']);
  assert.equal(agents[0].completed, true);
  assert.equal(agents[1].status, '执行中');
  assert.deepEqual(subagents({ id: 'single', type: 'collabAgentToolCall', receiverThreadIds: 'child-c' }), [
    { id: 'child-c', name: '子智能体 child-c', path: '', status: '查看子对话', failed: false, completed: false, model: '', effort: '', message: '' },
  ]);
});

test('合成终态错误和 Windows 路径保留可跳转身份与长错误文本', () => {
  const activity = subagents({
    id: 'failed', type: 'subAgentActivity', kind: 'errored', agentThreadId: 'child-error',
    agentPath: 'C:\\workspace\\research', message: '错误详情\n' + '长文本'.repeat(300),
  })[0];
  assert.equal(activity.name, 'research');
  assert.equal(activity.status, '执行失败');
  assert.equal(activity.failed, true);
  assert.equal(activity.message.length, 905);
  assert.equal(subagentLabel({ id: 'failed', type: 'subAgentActivity', kind: 'errored', agentThreadId: 'child-error', agentPath: 'C:\\workspace\\research' }), '子智能体执行失败 · research');

  const states = subagents({
    id: 'states', type: 'collabAgentToolCall', receiverThreadIds: ['child-error', 'child-missing', 'child-stop'],
    agentsStates: {
      'child-error': { status: 'failed', message: '失败' },
      'child-missing': { status: 'notFound' },
      'child-stop': { status: 'shutdown' },
    },
  });
  assert.deepEqual(states.map(agent => [agent.status, agent.failed]), [
    ['执行失败', true], ['未找到', true], ['已关闭', false],
  ]);
  assert.equal(subagentLabel({
    id: 'states', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child-error'],
    agentsStates: { 'child-error': { status: 'failed' } },
  }), '已结束等待 · 1 项未成功');
  assert.equal(conversationLink(states[0].id), '/?thread=child-error');
});

test('同轮补回同名旧活动后，增量保留两个目标，按版本展开详情再区分各自结果', () => {
  const a = '10000000-0000-7000-8000-00000000000a';
  const b = '10000000-0000-7000-8000-00000000000b';
  const first = { id: 'first', type: 'subAgentActivity', agentThreadId: a, agentPath: '/root/red/check', kind: 'started' };
  const second = { ...first, id: 'second', agentThreadId: b, agentPath: '/root/blue/check' };
  const wait = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress', receiverThreadIds: [b, a] };
  const history = [{ id: 'parent', status: 'inProgress', items: [first, second, wait] }];
  const summary = { ...wait, status: 'completed', detailsAvailable: true, detailVersion: 'v2' };
  const [merged] = mergeStreamUpdate(history, {
    turns: [{ id: 'parent', status: 'completed', itemsPartial: true, itemOrder: [wait.id] }],
    updates: [{ turnId: 'parent', item: summary }],
  });
  const [group] = conversationBlocks(merged.items, [], 'thread');
  assert.deepEqual(group.items, [first, second, summary]);
  assert.equal(activitySummary(group.items), '调用了 2 个子智能体');
  assert.equal(itemLabel(group.items.at(-1)), '已结束等待');
  assert.deepEqual(subagentTargets(group.items).map(agent => agent.status), ['已启动', '已启动']);

  const detail = presentedItem(group.items.at(-1), { ...wait, status: 'completed', agentsStates: {
    [a]: { status: 'errored', message: '检查失败' }, [b]: { status: 'completed', message: '已检查' },
  } }, 'v2');
  assert.equal(itemLabel(detail), '已结束等待 · 1 项未成功');
  assert.deepEqual(subagentTargets([first, second, detail]).map(agent => [agent.id, agent.path, agent.status]), [
    [a, first.agentPath, '执行失败'], [b, second.agentPath, '已完成'],
  ]);
  const entries = subagentDetails(detail);
  assert.deepEqual(entries.map(agent => [agent.meta, agent.action, conversationLink(agent.id)]), [
    [b, '查看结果', '/?thread=' + b], [a, '打开子对话', '/?thread=' + a],
  ]);
  assert.notEqual(subagentDetails(first)[0].linkLabel, subagentDetails(second)[0].linkLabel);
});

test('接收者与状态表用相同的 ID 去重，重名目标保留各自的状态、链接和完整消息', () => {
  const item = { id: 'same', type: 'collabAgentToolCall', receiverThreadIds: [' b ', 'a', 'b'], agentsStates: {
    ' a ': { name: '检查', status: 'errored', message: 'A' },
    ' b ': { name: '检查', status: 'running', message: 'B' },
    ' c ': { name: '汇总', status: 'completed', model: 'model', reasoningEffort: 'high' },
    ' ': { status: 'errored' },
  } };
  const entries = subagentDetails(item);
  assert.deepEqual(entries.map(agent => [agent.id, agent.meta, agent.message]), [
    ['b', 'b', 'B'], ['a', 'a', 'A'], ['c', 'model · high', ''],
  ]);
  assert.deepEqual(entries.slice(0, 2).map(agent => agent.linkLabel), ['打开子对话 · 检查 · b', '打开子对话 · 检查 · a']);
  assert.equal(activitySummary([item]), '调用了 3 个子智能体');
  assert.equal(subagentLabel(item), '子智能体协作 · 1 项未成功');
});

test('发送失败或等待中断仅更新调用摘要，不推断子任务结果，也不覆盖旧活动的终态', () => {
  const finished = { id: 'old', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child', agentPath: '/root/check' };
  const send = { id: 'send', type: 'collabAgentToolCall', tool: 'sendInput', status: 'failed', receiverThreadIds: ['child'], detailsAvailable: true };
  assert.equal(itemLabel(send), '向子智能体发送消息失败');
  assert.equal(itemLabel({ ...send, tool: 'sendMessage' }), '向子智能体发送消息失败');
  assert.deepEqual(subagentTargets([finished, send]), subagentTargets([finished]));
  assert.equal(subagentDetails(send)[0].action, '打开子对话');
  assert.equal(itemLabel({ ...send, tool: 'wait' }), '等待子智能体失败');
  assert.equal(itemLabel({ ...send, tool: 'wait', status: 'interrupted' }), '等待子智能体已中断');
  assert.equal(itemLabel({ ...send, tool: 'wait', status: undefined }), '等待子智能体');
});

test('折叠摘要只读取已知状态，保留等待中和已结束的区别', () => {
  const item = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress',
    agentsStates: { child: { status: 'notFound', get message() { assert.fail('折叠摘要不应读取结果正文'); } } } };
  assert.equal(subagentLabel(item), '正在等待子智能体');
  assert.equal(subagentLabel({ ...item, status: 'completed' }), '已结束等待 · 1 项未成功');
});

test('折叠组跨活动去重且不读结果，展开按接收顺序保留子任务失败和链接', () => {
  let stateReads = 0;
  let messageReads = 0;
  const error = '检查失败\n' + '错误详情'.repeat(500);
  const activity = {
    id: 'activity', type: 'subAgentActivity', kind: 'completed', agentThreadId: ' child-a ', agentPath: '/root/check',
    get message() { messageReads++; return '检查结果'; },
  };
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [' child-b ', 'child-a', 'child-b', '  '],
    agentsStates: {
      'child-c': { status: 'completed', get message() { messageReads++; return '汇总结果'; } },
      'child-b': { status: 'completed', message: '旧结果' },
      get ' child-b '() {
        stateReads++;
        return { status: 'errored', get message() { messageReads++; return error; } };
      },
      ' ': { status: 'failed' },
    },
  };
  const command = { id: 'command', type: 'commandExecution', status: 'failed', exitCode: 2 };
  const [group] = conversationBlocks([activity, wait, command], [], 'thread');
  assert.equal(activitySummary(group.items), '运行了命令 · 调用了 3 个子智能体');
  assert.equal(stateReads, 0);
  assert.deepEqual(group.items.filter(itemFailed), [command]);
  assert.equal(itemLabel(activity), '子智能体已完成 · check');
  assert.equal(itemLabel(wait), '已结束等待 · 1 项未成功');
  assert.equal(messageReads, 0);

  assert.equal(subagentDetails(activity)[0].message, '检查结果');
  assert.deepEqual(subagentDetails(wait).map(agent => [conversationLink(agent.id), agent.action, agent.failed, agent.message]), [
    ['/?thread=child-b', '打开子对话', true, error],
    ['/?thread=child-a', '打开子对话', false, ''],
    ['/?thread=child-c', '查看结果', false, '汇总结果'],
  ]);
  assert.equal(messageReads, 3);
});

test('同一等待记录换版后按新接收者计数，旧详情的子任务错误不覆盖本次调用失败', () => {
  const start = { id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-a' };
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['child-a', 'child-b'], detailsAvailable: true, detailVersion: 'v1',
  };
  const turn = { id: 'parent', status: 'completed', items: [start, wait] };
  const before = conversationBlocks(turn.items, [], 'thread');
  assert.equal(activitySummary(before[0].items), '调用了 2 个子智能体');

  const failed = { ...wait, status: 'failed', receiverThreadIds: ' child-a ', detailVersion: 'v2' };
  const [updated] = mergeStreamUpdate([turn], { updates: [{ turnId: turn.id, item: failed }] });
  const [group] = conversationBlocks(updated.items, before, 'thread');
  assert.equal(activitySummary(group.items), '调用了 1 个子智能体');
  const current = group.items[1];
  const old = { ...wait, agentsStates: { 'child-a': { status: 'errored', message: '旧错误' } } };
  const pending = presentedItem(current, old, 'v1');
  assert.equal(itemLabel(pending), '等待子智能体失败');
  assert.deepEqual(subagentDetails(pending).map(agent => [agent.id, agent.message]), [['child-a', '']]);

  const detail = presentedItem(current, { agentsStates: { 'child-a': { status: 'completed', message: '已完成检查' } } }, 'v2');
  assert.equal(itemFailed(detail), true);
  assert.deepEqual(subagentDetails(detail).map(agent => [agent.id, agent.action, agent.message]), [
    ['child-a', '查看结果', '已完成检查'],
  ]);
});
