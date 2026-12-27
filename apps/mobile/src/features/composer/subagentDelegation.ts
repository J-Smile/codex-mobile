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

// 流更新只替换变化轮次的条目数组。历史轮按数组复用汇总，频繁更新的末轮直接并入最终列表。
const historyTargets = new WeakMap<ThreadItem[], SubagentTarget[]>();

function mergeTarget(targets: Map<string, SubagentTarget>, { id, name, path, status }: SubagentTarget) {
  const previous = targets.get(id);
  if (!previous) {
    targets.set(id, { id, name, path, status });
    return;
  }
  if (path) {
    previous.name = name;
    previous.path = path;
  }
  if (status !== '查看子对话') previous.status = status;
}

function collectTargets(items: ThreadItem[], targets: Map<string, SubagentTarget>) {
  for (const item of items) {
    if (!isSubagentItem(item)) continue;
    let agents = agentsByItem.get(item);
    if (!agents) {
      agents = subagents(item);
      agentsByItem.set(item, agents);
    }
    for (const agent of agents) mergeTarget(targets, agent);
  }
}

export function subagentTargets(turns: Turn[]): SubagentTarget[] {
  const targets = new Map<string, SubagentTarget>();
  for (let i = 0; i < turns.length - 1; i++) {
    const items = turns[i]!.items;
    let summary = historyTargets.get(items);
    if (!summary) {
      const byId = new Map<string, SubagentTarget>();
      collectTargets(items, byId);
      summary = [...byId.values()];
      historyTargets.set(items, summary);
    }
    for (const target of summary) mergeTarget(targets, target);
  }
  const latest = turns.at(-1);
  if (latest) collectTargets(latest.items, targets);
  return [...targets.values()];
}

export function delegationPrompt(task: string, target?: SubagentTarget) {
  if (!task.trim()) throw new Error('请填写需要指派的任务。');
  const instruction = target
    ? '请将下面的任务指派给已有子智能体「' + (target.path || target.name) + '」（子对话 ID：' + target.id + '），由它执行，并在当前对话汇总结果。'
    : '请创建一个子智能体来执行下面的任务，并在当前对话协调、汇总它的结果。';
  return instruction + '\n\n任务内容：\n' + task;
}
