import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { delegationPrompt, subagentTargets } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';

test('委派目标从原生事件去重，保留名称并采用最新生命周期', () => {
  const started = { id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/research' };
  const waiting = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child'] };
  const finished = { id: 'finish', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' };
  assert.deepEqual(subagentTargets([{ items: [started, waiting] }]), [
    { id: 'child', name: 'research', path: '/root/research', status: '已启动' },
  ]);
  assert.deepEqual(subagentTargets([{ items: [started, waiting] }, { items: [finished] }]), [
    { id: 'child', name: 'research', path: '/root/research', status: '已完成' },
  ]);
  assert.deepEqual(subagentTargets([{ items: [{ id: 'other', type: 'agentMessage', text: '回复' }] }]), []);
});

test('正文增量不重扫历史条目，当前轮仍更新同 ID 执行者的状态', () => {
  let historyReads = 0, pathReads = 0, stateReads = 0;
  const history = Array.from({ length: 128 }, (_, index) => ({
    id: 'activity-' + index, kind: 'started', agentThreadId: 'child',
    get type() { historyReads++; return 'subAgentActivity'; },
    get agentPath() { pathReads++; return '/root/check'; },
  }));
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', receiverThreadIds: ['child'],
    get agentsStates() { stateReads++; return { child: { status: 'running' } }; },
  };
  let turns = [
    { id: 'history', items: history },
    { id: 'current', items: [wait, { id: 'reply', type: 'agentMessage', text: '' }] },
  ];
  const expected = [{ id: 'child', name: 'check', path: '/root/check', status: '执行中' }];
  assert.deepEqual(subagentTargets(turns), expected);
  const firstReads = historyReads;
  assert.ok(firstReads > 0);
  for (let offset = 0; offset < 9; offset++) {
    turns = mergeStreamUpdate(turns, {
      connection: 'live', textAppends: [{ turnId: 'current', itemId: 'reply', offset, text: '字' }],
    });
    assert.deepEqual(subagentTargets(turns), expected);
  }
  assert.equal(historyReads, firstReads);
  assert.equal(pathReads, history.length);
  assert.equal(stateReads, 1);

  const finished = { id: wait.id, type: wait.type, agentsStates: { child: { status: 'completed' } } };
  assert.equal(subagentTargets([{ items: history }, { items: [finished] }])[0].status, '已完成');
  assert.equal(subagentTargets([{ items: history }, { items: [] }])[0].status, '已启动');
  assert.equal(historyReads, firstReads);
  assert.equal(subagentTargets([{ items: history }])[0].status, '已启动');
  assert.equal(pathReads, history.length);
});

test('流快照替换同 ID 条目时重新解析新对象，未变化对象继续命中缓存', () => {
  let stateReads = 0;
  const waiting = {
    id: 'wait', type: 'collabAgentToolCall', receiverThreadIds: ['child'],
    get agentsStates() {
      stateReads++;
      return { child: { status: 'running' } };
    },
  };
  const initial = [{ id: 'parent', status: 'inProgress', items: [waiting] }, { id: 'next', items: [] }];
  assert.equal(subagentTargets(initial)[0].status, '执行中');
  assert.equal(stateReads, 1);

  const completed = {
    id: waiting.id, type: waiting.type, receiverThreadIds: waiting.receiverThreadIds,
    get agentsStates() {
      stateReads++;
      return { child: { status: 'completed' } };
    },
  };
  const updated = mergeStreamUpdate(initial, {
    turns: [{ id: 'parent', status: 'completed', itemOrder: [waiting.id] }],
    updates: [{ turnId: 'parent', item: completed }],
  });
  assert.notEqual(updated[0].items[0], waiting);
  assert.equal(subagentTargets(updated)[0].status, '已完成');
  assert.equal(stateReads, 2);

  assert.equal(subagentTargets(initial)[0].status, '执行中');
  assert.equal(stateReads, 2);
});

test('执行者失败与恢复采用新状态，无状态的后续快照不覆盖已知结果', () => {
  const running = {
    id: 'wait-1', type: 'collabAgentToolCall', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running', agentPath: '/root/check' } },
  };
  const failed = {
    id: 'wait-2', type: 'collabAgentToolCall', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'errored' } },
  };
  const recovered = {
    id: 'wait-3', type: 'collabAgentToolCall', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running' } },
  };
  const placeholder = { id: 'wait-4', type: 'collabAgentToolCall', receiverThreadIds: ['child'] };

  assert.deepEqual(subagentTargets([{ items: [running, failed] }]), [
    { id: 'child', name: 'check', path: '/root/check', status: '执行失败' },
  ]);
  assert.equal(subagentTargets([{ items: [running, failed] }, { items: [placeholder] }])[0].status, '执行失败');
  assert.equal(subagentTargets([{ items: [running, failed] }, { items: [recovered, placeholder] }])[0].status, '执行中');
});

test('同名执行者更新路径时保留首次出现顺序和完整 ID，旧结果与原条目不被改写', () => {
  const first = { id: 'a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'thread-0001', agentPath: '/root/a/检查' };
  const second = { ...first, id: 'b', agentThreadId: 'thread-0002', agentPath: '/root/b/检查' };
  const before = subagentTargets([{ items: [first, second] }]);
  const moved = { ...first, id: 'move', kind: 'completed', agentPath: '/root/new/复核' };
  const wait = { id: 'wait', type: 'collabAgentToolCall', receiverThreadIds: [second.agentThreadId, first.agentThreadId] };
  const after = subagentTargets([{ items: [first, second] }, { items: [moved, wait] }]);
  assert.deepEqual(after, [
    { id: 'thread-0001', name: '复核', path: moved.agentPath, status: '已完成' },
    { id: 'thread-0002', name: '检查', path: second.agentPath, status: '已启动' },
  ]);
  assert.deepEqual(before[0], { id: 'thread-0001', name: '检查', path: '/root/a/检查', status: '已启动' });
  assert.deepEqual(subagentTargets([{ items: [first, second] }]), before);
});

test('同名子对话按 ID 区分，重复和空接收者不增加选项，状态更新保留各自完整路径', () => {
  const name = 'very-long-name-'.repeat(10);
  const first = { id: 'a', type: 'subAgentActivity', kind: 'started', agentThreadId: 'one', agentPath: '/root/a/' + name };
  const second = { ...first, id: 'b', agentThreadId: 'two', agentPath: '/root/b/' + name };
  const update = { id: 'wait', type: 'collabAgentToolCall', receiverThreadIds: ['two', '', 'two'],
    agentsStates: { one: { status: 'completed' }, two: { status: 'running' } } };
  const targets = subagentTargets([{ items: [first, second] }, { items: [{ id: 'missing', type: 'subAgentActivity' }, update] }]);
  assert.deepEqual(targets, [
    { id: 'one', name, path: first.agentPath, status: '已完成' },
    { id: 'two', name, path: second.agentPath, status: '执行中' },
  ]);
  const prompt = delegationPrompt('继续检查', targets[1]);
  assert.ok(prompt.includes(second.agentPath));
  assert.match(prompt, /子对话 ID：two/);
  assert.ok(!prompt.includes(first.agentPath));
});

test('新建与指派使用明确的原生委派请求，完整保留用户任务', () => {
  const task = '检查移动端问题。\n只读取现有实现，不改数据库。\n' + '长内容'.repeat(2000);
  const create = delegationPrompt(task);
  assert.match(create, /请创建一个子智能体/);
  assert.ok(create.endsWith(task));
  const target = { id: 'child-id', name: 'research', path: '/root/research', status: '已完成' };
  const assign = delegationPrompt(task, target);
  assert.match(assign, /已有子智能体「\/root\/research」/);
  assert.match(assign, /子对话 ID：child-id/);
  assert.doesNotMatch(assign, /请创建一个子智能体/);
  assert.ok(assign.endsWith(task));
  assert.throws(() => delegationPrompt(' \n\t'), /请填写/);
});
