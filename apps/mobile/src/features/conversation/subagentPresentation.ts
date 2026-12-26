import type { ThreadItem } from '../../types';

export function isSubagentItem(item: ThreadItem) {
  return item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall';
}

const activityStates: Record<string, string> = {
  started: '已启动', completed: '已完成', interrupted: '已中断', interacted: '已联系',
  errored: '执行失败', failed: '执行失败', error: '执行失败',
};
const agentStates: Record<string, string> = {
  pendingInit: '准备中', running: '执行中', completed: '已完成',
  errored: '执行失败', failed: '执行失败', error: '执行失败', shutdown: '已关闭', notFound: '未找到',
  interrupted: '已中断',
};

type RecordValue = Record<string, unknown>;

function recordValue(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}

function textValue(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : '';
}

function collabTargets(states: unknown, receivers?: unknown) {
  const targets = new Map<string, RecordValue>();
  // 先按接收顺序占位，详情补全同一目标，状态表独有的目标排在后面。
  for (const value of Array.isArray(receivers) ? receivers : [receivers]) {
    const id = textValue(value).trim();
    if (id) targets.set(id, {});
  }
  for (const [key, state] of Object.entries(recordValue(states))) {
    const id = key.trim();
    if (id) targets.set(id, recordValue(state));
  }
  return targets;
}

function agentFailed(status: string) {
  return status === 'errored' || status === 'failed' || status === 'error' || status === 'notFound';
}

function pathName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || '';
}

export function subagents(item: ThreadItem) {
  if (!isSubagentItem(item)) return [];
  if (item.type === 'subAgentActivity') {
    const id = textValue(item.agentThreadId).trim();
    if (!id) return [];
    const path = textValue(item.agentPath);
    const kind = textValue(item.kind);
    const failed = kind === 'errored' || kind === 'failed' || kind === 'error';
    return [{
      id,
      name: pathName(path) || '子智能体',
      path,
      status: activityStates[kind] || '状态已更新',
      failed,
      completed: kind === 'completed',
      model: textValue(item.model),
      effort: textValue(item.reasoningEffort),
      message: textValue(item.message),
    }];
  }
  return Array.from(collabTargets(item.agentsStates, item.receiverThreadIds), ([id, state]) => {
    const stateCode = textValue(state.status);
    const path = textValue(state.agentPath) || textValue(state.path);
    const name = textValue(state.name) || pathName(path) || '子智能体 ' + id.slice(0, 8);
    return {
      id, name, path,
      status: agentStates[stateCode] || '查看子对话',
      failed: agentFailed(stateCode),
      completed: stateCode === 'completed',
      model: textValue(state.model) || textValue(item.model),
      effort: textValue(state.reasoningEffort) || textValue(item.reasoningEffort),
      message: textValue(state.message),
    };
  });
}

export function subagentDetails(item: ThreadItem) {
  const agents = subagents(item);
  const counts = new Map<string, number>();
  for (const { name } of agents) counts.set(name, (counts.get(name) || 0) + 1);
  return agents.map(agent => {
    const action = agent.completed ? '查看结果' : '打开子对话';
    const meta = [agent.model, agent.effort];
    if (counts.get(agent.name)! > 1) meta.push(agent.id);
    return {
      ...agent, action,
      meta: meta.filter(Boolean).join(' · '),
      linkLabel: [action, agent.name, agent.id].join(' · '),
    };
  });
}

export function subagentLabel(item: ThreadItem) {
  if (item.type === 'subAgentActivity') {
    const labels: Record<string, string> = {
      started: '已启动子智能体', completed: '子智能体已完成',
      interrupted: '子智能体已中断', interacted: '已联系子智能体',
      errored: '子智能体执行失败', failed: '子智能体执行失败', error: '子智能体执行失败',
    };
    const label = labels[item.kind] || '子智能体状态更新';
    const agent = subagents(item)[0];
    return agent ? label + ' · ' + agent.name : label;
  }
  const waiting = item.tool === 'wait';
  if (waiting && (item.status === 'inProgress' || item.status === 'running')) return '正在等待子智能体';

  let label = '子智能体协作';
  if (item.status === 'failed' || item.status === 'interrupted') {
    const sending = item.tool === 'sendInput' || item.tool === 'sendMessage';
    const action = waiting ? '等待子智能体' : sending ? '向子智能体发送消息' : label;
    label = action + (item.status === 'failed' ? '失败' : '已中断');
  } else if (waiting) {
    label = item.status === 'completed' ? '已结束等待' : '等待子智能体';
  }

  // 调用结果与目标状态独立，折叠时只统计已知的子任务错误。
  if (!item.agentsStates) return label;
  let failures = 0;
  for (const state of collabTargets(item.agentsStates).values()) {
    if (agentFailed(textValue(state.status))) failures++;
  }
  return failures ? label + ' · ' + failures + ' 项未成功' : label;
}
