import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { ApiError, request } from '../../api.ts';
import type { ThreadItem } from '../../types.ts';

export type Source = {
  id: string; threadId: string; turnId: string; itemId: string; text: string; supersedes?: string;
};
export const dispatchLabels = {
  unknown: '派发待核对', 'not-dispatched': '未派发', accepted: '已接收', queued: '已排队',
  running: '执行中', completed: '待回收回复', failed: '执行失败', interrupted: '已中断',
};
type Attempt = {
  id: string; threadId: string; sourceIds: string[];
  dispatch?: { requestId: string; leaderThreadId: string; projectId: string;
    phase: keyof typeof dispatchLabels; turnId?: string; itemId?: string };
  result?: string; evidence?: string; unverified?: string; decision?: 'accept' | 'return'; feedback?: string;
};
export type Task = { id: string; title: string; scope: string; acceptance: string; attempts: Attempt[] };
type Group = {
  id: string; threadId: string; enabled: boolean; revision: number;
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
  | { action: 'deliver'; taskId: string; attemptId: string; result: string; evidence: string; unverified: string }
  | { action: 'review'; taskId: string; attemptId: string; decision: 'accept' | 'return'; feedback: string }
  | { action: 'handoff'; targetThreadId: string; sourceIds: string[] };

export function attemptStatus(current?: Attempt) {
  if (!current) return '待关联';
  if (current.decision === 'accept') return '已接受';
  if (current.decision === 'return') return '已退回';
  if (current.result) return '待验收';
  return current.dispatch ? dispatchLabels[current.dispatch.phase] : '待登记交付';
}

export function dispatchFailed(current: Attempt) {
  return !!current.dispatch && ['not-dispatched', 'failed', 'interrupted'].includes(current.dispatch.phase);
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
    }
    if (conflict && await sync()) error.value = '记录已变更，已刷新。请核对后重新操作，本次未重试。';
    return false;
  }

  void sync();
  return { group, version, busy, error, stale, owner, writable, sync };
}
