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

function agentId(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function collabTargets(states: unknown, receivers?: unknown) {
  // 按接收顺序保留原始状态键，组摘要只取去重后的 ID，单项和详情再读状态。
  const targets = new Map<string, string | undefined>();
  for (const value of Array.isArray(receivers) ? receivers : [receivers]) {
    const id = agentId(value);
    if (id) targets.set(id, undefined);
  }
  if (!states) return targets;
  for (const key of Object.keys(recordValue(states))) {
    const id = key.trim();
    if (id) targets.set(id, key);
  }
  return targets;
}

function activityFailed(kind: unknown) {
  return kind === 'errored' || kind === 'failed' || kind === 'error';
}

function agentFailed(status: string) {
  return activityFailed(status) || status === 'notFound';
}

export function subagentErrorWithoutTarget(item: ThreadItem) {
  if (item.type !== 'subAgentActivity' || !activityFailed(item.kind) || agentId(item.agentThreadId)) return '';
  return textValue(item.message);
}

function pathName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || '';
}

function activityName(path: string) {
  return pathName(path) || '子智能体';
}

function singleAgentIds(value: unknown) {
  const id = agentId(value);
  return id ? [id] : [];
}

export function subagentIds(item: ThreadItem) {
  if (item.type === 'subAgentActivity') return singleAgentIds(item.agentThreadId);
  const { agentsStates, receiverThreadIds } = item;
  if (!agentsStates) {
    if (!Array.isArray(receiverThreadIds)) return singleAgentIds(receiverThreadIds);
    if (receiverThreadIds.length <= 1) return singleAgentIds(receiverThreadIds[0]);
  }
  return collabTargets(agentsStates, receiverThreadIds).keys();
}

export function subagents(item: ThreadItem) {
  if (!isSubagentItem(item)) return [];
  if (item.type === 'subAgentActivity') {
    const id = agentId(item.agentThreadId);
    if (!id) return [];
    const path = textValue(item.agentPath);
    const kind = textValue(item.kind);
    return [{
      id,
      name: activityName(path),
      path,
      status: activityStates[kind] || '状态已更新',
      failed: activityFailed(kind),
      completed: kind === 'completed',
      model: textValue(item.model),
      effort: textValue(item.reasoningEffort),
      message: textValue(item.message),
    }];
  }
  const states = item.agentsStates;
  return Array.from(collabTargets(states, item.receiverThreadIds), ([id, key]) => {
    const state = key ? recordValue(states[key]) : {};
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
  const counts = agents.length > 1 ? new Map<string, number>() : undefined;
  if (counts) {
    for (const { name } of agents) counts.set(name, (counts.get(name) || 0) + 1);
  }
  return agents.map(agent => {
    const action = agent.completed ? '查看结果' : '打开子对话';
    const meta = [agent.model, agent.effort];
    if ((counts?.get(agent.name) ?? 0) > 1) meta.push(agent.id);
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
    return agentId(item.agentThreadId) ? label + ' · ' + activityName(textValue(item.agentPath)) : label;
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
  const states = item.agentsStates;
  if (!states) return label;
  let failures = 0;
  for (const key of collabTargets(states).values()) {
    if (!key) continue;
    const state = recordValue(states[key]);
    if (agentFailed(textValue(state.status))) failures++;
  }
  return failures ? label + ' · ' + failures + ' 项未成功' : label;
}
