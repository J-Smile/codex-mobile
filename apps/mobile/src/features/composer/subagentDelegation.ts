import type { ThreadItem, Turn } from '../../types';
import { isSubagentItem, subagents } from '../conversation/subagentPresentation.ts';

export interface SubagentTarget {
  id: string;
  name: string;
  path: string;
  status: string;
}

export interface DelegationRequest {
  prompt: string;
  mode: 'now' | 'queue';
  target?: SubagentTarget;
}

// 流更新会替换变化的条目。只复用原条目的解析结果，同 ID 的新快照仍需重新读取。
const agentsByItem = new WeakMap<ThreadItem, ReturnType<typeof subagents>>();

export function subagentTargets(turns: Turn[]): SubagentTarget[] {
  const targets = new Map<string, SubagentTarget>();
  for (const turn of turns) for (const item of turn.items) {
    if (!isSubagentItem(item)) continue;
    let agents = agentsByItem.get(item);
    if (!agents) {
      agents = subagents(item);
      agentsByItem.set(item, agents);
    }
    for (const { id, name, path, status } of agents) {
      const previous = targets.get(id);
      if (!previous) {
        targets.set(id, { id, name, path, status });
        continue;
      }
      if (path) {
        previous.name = name;
        previous.path = path;
      }
      if (status !== '查看子对话') previous.status = status;
    }
  }
  return [...targets.values()];
}

export function delegationPrompt(task: string, target?: SubagentTarget) {
  if (!task.trim()) throw new Error('请填写需要指派的任务。');
  const instruction = target
    ? '请将下面的任务指派给已有子智能体「' + (target.path || target.name) + '」（子对话 ID：' + target.id + '），由它执行，并在当前对话汇总结果。'
    : '请创建一个子智能体来执行下面的任务，并在当前对话协调、汇总它的结果。';
  return instruction + '\n\n任务内容：\n' + task;
}
