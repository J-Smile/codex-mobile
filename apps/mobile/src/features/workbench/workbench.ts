import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { ApiError, request } from '../../api.ts';
import type { ThreadItem } from '../../types.ts';
import { timestampMs } from '../threads/useThreadCatalog.ts';

export type Source = {
  id: string; threadId: string; turnId: string; itemId: string; text: string; supersedes?: string;
};
export const dispatchLabels = {
  unknown: '派发待核对', 'not-dispatched': '未派发', accepted: '已接收', queued: '已排队',
  running: '执行中', completed: '待回收回复', failed: '执行失败', interrupted: '已中断',
};
type Step = { kind: string; id: string };
type StopEvidence = {
  turnLimit: boolean; latest: boolean; completedAt: number | null;
  lastCompleted: Step | null; pending: Step | null;
};
type Attempt = {
  id: string; threadId: string; sourceIds: string[]; continuedFrom?: string;
  dispatch?: { requestId: string; leaderThreadId: string; projectId: string;
    phase: keyof typeof dispatchLabels; turnId?: string; itemId?: string;
    stop?: StopEvidence; candidates?: string[] };
  result?: string; evidence?: string; unverified?: string; decision?: 'accept' | 'return'; feedback?: string;
};
export type Task = { id: string; title: string; scope: string; acceptance: string; attempts: Attempt[] };
type Group = {
  id: string; threadId: string; enabled: boolean; revision: number; supportsTakeover?: boolean;
  sources: Source[]; tasks: Task[]; handoffs: { from: string; to: string; sourceIds: string[] }[];
};
type Change =
  | { action: 'create' }
  | { action: 'setEnabled'; enabled: boolean }
  | { action: 'addSource'; turnId: string; itemId: string; supersedes?: string }
  | { action: 'addTask'; title: string; scope: string; acceptance: string }
  | { action: 'link'; taskId: string; targetThreadId: string; sourceIds: string[] }
  | { action: 'dispatch'; taskId: string; attemptId: string; confirm: 'send-task' }
  | { action: 'collect'; taskId: string; attemptId: string }
  | { action: 'takeover'; taskId: string; attemptId: string; targetThreadId: string; confirm: 'existing-worker' }
  | { action: 'deliver'; taskId: string; attemptId: string; result: string; evidence: string; unverified: string }
  | { action: 'review'; taskId: string; attemptId: string; decision: 'accept' | 'return'; feedback: string }
  | { action: 'handoff'; targetThreadId: string; sourceIds: string[] };

export function attemptStatus(current?: Attempt) {
  if (!current) return '待关联';
  if (current.decision === 'accept') return '已接受';
  if (current.decision === 'return') return '已退回';
  if (current.result) return '待验收';
  if (current.continuedFrom) return '已接手 · 待登记交付';
  if (current.dispatch?.phase === 'failed' && current.dispatch.stop?.turnLimit) return '对话已达轮次上限';
  return current.dispatch ? dispatchLabels[current.dispatch.phase] : '待登记交付';
}

export function takeoverBlock(attempt?: Attempt) {
  const dispatch = attempt?.dispatch;
  if (!dispatch || attempt?.decision || attempt?.result) return '请核对当前执行版本。';
  if (dispatch.phase === 'interrupted') return '原轮次已中断，请先核对是否由用户主动停止。';
  const stop = dispatch.stop;
  if (dispatch.phase !== 'failed' || !stop?.turnLimit) return '未确认因会话上限终止，请核对原对话。';
  if (!stop.latest) return '未确认原轮次是末轮，请核对是否还有其他轮次。';
  if (!dispatch.turnId || !stop.completedAt) return '原轮次或结束时间待核对。';
  if (stop.pending) return '原轮次有未决操作，请先核对回执。';
  return '';
}

export function stepLabel(step: Step) {
  const labels: Record<string, string> = {
    commandExecution: '命令', fileChange: '文件改动', mcpToolCall: '工具调用', dynamicToolCall: '工具调用',
    collabAgentToolCall: '协作操作',
  };
  return (labels[step.kind] ?? '操作') + ' · ' + step.id;
}

export function stopTime(time?: number | null) {
  return time ? new Date(timestampMs(time)).toLocaleString('zh-CN') : '时间待核对';
}

// 只带任务字段和可回查的标识，不把原文、命令、历史回复或原始错误写进草稿。
export function takeoverDraft(task: Task, sources: Source[]) {
  const current = task.attempts.at(-1);
  const dispatch = current?.dispatch;
  if (!current || !dispatch) return '';
  const stop = dispatch.stop;
  const evidence = current.sourceIds.map(id => {
    const source = sources.find(item => item.id === id);
    if (!source) return '缺少依据，待核对';
    const revision = sources.find(item => item.supersedes === id);
    return `${source.threadId} / ${source.turnId} / ${source.itemId}`
      + (source.supersedes ? '（修订版）' : '')
      + (revision ? `，已有修订 ${revision.threadId} / ${revision.turnId} / ${revision.itemId}` : '');
  });
  return [
    `## ${task.title}`,
    '### 1. 当前总目标与验收标准',
    `${task.scope}\n验收条件　${task.acceptance}`,
    '### 2. 已完成改动清单',
    `最近完成的操作　${stop?.lastCompleted ? stepLabel(stop.lastCompleted) : '待核对'}\n实际改动与工作区状态待核对。`,
    '### 3. 已运行验证与真实结果',
    `第 ${task.attempts.length} 版 · ${attemptStatus(current)} · ${stopTime(stop?.completedAt)}\n原对话 codex://threads/${current.threadId}\n轮次 ${dispatch.turnId || '待核对'} · 派发编号 ${dispatch.requestId}\n${takeoverBlock(current)}验证命令和实际结果待核对。`,
    '### 4. 未完成事项与下一步第一条指令',
    `1. 在项目 ${dispatch.projectId} 只读核对原轮次、工作区、已有接手人和操作回执。\n2. ${stop?.pending ? '先核对未决操作 ' + stepLabel(stop.pending) + '。' : '外部操作和剩余范围待核对。'}`,
    '### 5. 关键约束与已排雷结论',
    `依据（对话 / 轮次 / 条目）\n${evidence.join('\n') || '待核对'}\n请核对最新修订。回执不明时禁止重发，不代答、审批、发布或部署。其余结论待核对。`,
  ].join('\n\n');
}

export function dispatchFailed(phase?: keyof typeof dispatchLabels) {
  return phase === 'not-dispatched' || phase === 'failed' || phase === 'interrupted';
}

// 保留空白、附件说明和问题回复原文。聊天展示用的文字会去除包装，不能当作依据。
export function sourceText(item: ThreadItem) {
  if (item.type !== 'userMessage' || item.deferredBody) return '';
  const content: { type: string; text?: string }[] = item.content ?? [];
  return content.filter(part => part.type === 'text' || part.type === 'inputText').map(part => part.text).join('\n');
}

// 工作台随所属对话挂载和销毁。离开时只撤销本地等待，不推断写入已取消。
export function useWorkbench(threadId: string, expired: () => void) {
  const group = shallowRef<Group | null>();
  // 写入也可能只因新目标不可见而被拒。只保留版本标识，重读同一版才能继续原表单。
  const deniedVersion = ref<string>();
  const version = computed(() => group.value ? `${group.value.id}:${group.value.revision}` : deniedVersion.value);
  const busy = ref(false);
  // 读取记录可以在切换电脑时取消，写入中的操作需要先等回执。
  const writing = ref(false);
  const error = ref('');
  const stale = ref(false);
  const owner = computed(() => group.value?.threadId === threadId);
  const writable = computed(() => owner.value && !!group.value?.enabled && !stale.value);
  const controller = new AbortController();
  const { signal } = controller;
  onScopeDispose(() => controller.abort());

  async function sync(change?: Change): Promise<boolean> {
    if (busy.value || signal.aborted) return false;
    if (change) {
      if (stale.value) return false;
      if (change.action === 'create' && group.value !== null) return false;
      if (change.action === 'setEnabled' && !owner.value) return false;
      if (change.action !== 'create' && change.action !== 'setEnabled' && !writable.value) return false;
    }
    busy.value = true;
    writing.value = !!change;
    error.value = '';
    const url = '/api/workbench';
    let conflict = false;
    try {
      const response = change
        ? await request<{ group: Group }>(url, { method: 'POST', signal,
          body: JSON.stringify({ threadId, revision: group.value?.revision ?? 0, ...change }) })
        : await request<{ group: Group | null }>(url + '?threadId=' + encodeURIComponent(threadId), { signal });
      if (signal.aborted) return false;
      deniedVersion.value = undefined;
      group.value = response.group;
      stale.value = false;
      return true;
    } catch (failure) {
      if (signal.aborted) return false;
      const status = failure instanceof ApiError ? failure.status : 0;
      if (status === 401) { expired(); return false; }
      error.value = (failure as Error).message;
      if (status === 403) {
        deniedVersion.value = change ? version.value : undefined;
        group.value = undefined;
        stale.value = true;
        return false;
      }
      conflict = !!change && status === 409;
      // 断线、超时或成功响应损坏时，原操作可能已经入库。
      stale.value = !change || status < 400 || status >= 500 || status === 408 || conflict;
      if (change && stale.value && !conflict) error.value += ' 写入结果未确认，请刷新核对后再操作。';
    } finally {
      busy.value = false;
      writing.value = false;
    }
    if (conflict && await sync()) error.value = '记录已变更，已刷新。请核对后重新操作，本次未重试。';
    return false;
  }

  void sync();
  return { group, version, busy, writing, error, stale, owner, writable, sync };
}
