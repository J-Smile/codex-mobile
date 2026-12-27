import { onScopeDispose, reactive, ref, shallowRef, watch } from 'vue';
import { ApiError, request, threadUrl } from '../../api.ts';

import type { QueueSnapshot } from '../../types';

export type QueueActions = {
  remove: (messageId: string) => Promise<boolean>;
  unconfirmedSends: ReadonlySet<string>;
  send?: (messageId: string, revision: string) => Promise<boolean>;
  edit?: (messageId: string, prompt: string, revision: string, onConflict?: () => void) => Promise<boolean>;
  reorder?: (messageIds: string[], revision: string) => Promise<boolean>;
};
type QueueChange = { action: 'delete' | 'send'; messageId: string }
  | { action: 'edit'; messageId: string; prompt: string }
  | { action: 'reorder'; messageIds: string[] };

const operationTimeout = '等待操作结果超时，请刷新队列确认是否已生效。';

export function useMessageQueue(options: { threadId: () => string; authenticated: () => boolean }) {
  const queue = shallowRef<QueueSnapshot | null>(null);
  const loading = ref(false);
  const busy = ref(false);
  const error = ref('');
  const unconfirmedSends = reactive(new Set<string>());
  let queueThreadId = '';
  let generation = 0;
  let reader: AbortController | undefined;
  let writer: AbortController | undefined;

  function pendingSendError() {
    return unconfirmedSends.size ? operationTimeout : '';
  }

  function acceptSnapshot(snapshot: QueueSnapshot | null, threadId = options.threadId()) {
    if (threadId !== options.threadId() || !options.authenticated()) return;
    reader?.abort();
    reader = undefined;
    // 连接换代的 null 只撤下旧列表，不能确认上次发送结果。
    if (snapshot) unconfirmedSends.clear();
    queueThreadId = snapshot ? threadId : '';
    queue.value = snapshot;
    loading.value = false;
    error.value = pendingSendError();
  }

  function acceptError(message: string | null, threadId = options.threadId()) {
    if (threadId !== options.threadId() || !options.authenticated()) return;
    error.value = message || pendingSendError();
  }

  async function reload() {
    reader?.abort();
    const threadId = options.threadId();
    if (!threadId || !options.authenticated()) return;
    const controller = new AbortController();
    const current = generation;
    reader = controller;
    loading.value = true;
    error.value = '';
    try {
      const snapshot = await request<QueueSnapshot>(threadUrl(threadId, 'queue'), { signal: controller.signal, timeoutMs: 15_000 });
      if (!controller.signal.aborted && current === generation) acceptSnapshot(snapshot, threadId);
    } catch (failure) {
      if (current === generation && reader === controller) {
        if (failure instanceof ApiError && failure.status === 408) error.value = '读取队列超时，请刷新重试。';
        else if (!controller.signal.aborted) error.value = (failure as Error).message;
      }
    } finally {
      if (reader === controller) { reader = undefined; loading.value = false; }
    }
  }

  async function change(action: QueueChange, revision?: string, onEditConflict?: () => void): Promise<boolean> {
    const snapshot = queue.value;
    const threadId = options.threadId();
    if (!snapshot || !threadId || !options.authenticated() || busy.value) return false;
    if (revision && revision !== snapshot.revision) {
      error.value = action.action === 'edit' ? '队列已变化，请核对最新内容后保留输入继续编辑。' : '队列已变化，请按最新顺序重新调整。';
      return false;
    }
    const current = generation;
    const controller = new AbortController();
    writer = controller;
    busy.value = true;
    error.value = '';
    try {
      const updated = await request<QueueSnapshot>(threadUrl(threadId, 'queue'), {
        method: 'POST', body: JSON.stringify({ ...action, revision: snapshot.revision }), signal: controller.signal, timeoutMs: 15_000,
      });
      if (current !== generation || controller.signal.aborted) return false;
      // 桌面可能同时消费队列，较迟响应不能覆盖已收到的新状态。
      if (queue.value?.revision !== snapshot.revision && queue.value?.revision !== updated.revision) await reload();
      else acceptSnapshot(updated, threadId);
      return current === generation;
    } catch (failure) {
      if (current !== generation) return false;
      if (failure instanceof ApiError && failure.status === 408) {
        if (action.action === 'send') unconfirmedSends.add(action.messageId);
        error.value = operationTimeout;
        return false;
      }
      if (failure instanceof ApiError && failure.status === 409) {
        await reload();
        if (current === generation && queue.value?.revision === revision) onEditConflict?.();
      }
      if (current === generation) error.value = (failure as Error).message;
      return false;
    } finally {
      if (writer === controller) writer = undefined;
      if (current === generation) busy.value = false;
    }
  }

  function remove(messageId: string) {
    return change({ action: 'delete', messageId });
  }
  async function send(messageId: string, revision = queue.value?.revision) {
    const snapshot = queue.value;
    if (!snapshot || loading.value || unconfirmedSends.has(messageId)) return false;
    // 旧按钮不能借用刷新后同一 ID 的新版内容。
    if (revision !== snapshot.revision || !snapshot.messages.some(message => message.id === messageId)) return false;
    return change({ action: 'send', messageId });
  }
  function edit(messageId: string, prompt: string, revision: string, onConflict?: () => void) {
    return change({ action: 'edit', messageId, prompt }, revision, onConflict);
  }
  function reorder(messageIds: string[], revision: string) { return change({ action: 'reorder', messageIds }, revision); }

  watch([options.threadId, options.authenticated], ([threadId, authenticated]) => {
    generation++;
    reader?.abort();
    writer?.abort();
    reader = undefined;
    writer = undefined;
    unconfirmedSends.clear();
    loading.value = false;
    busy.value = false;
    // 启用队列的同一份正文快照可能已带回新队列和提示，换代后无需再读。
    if (authenticated && threadId && queueThreadId === threadId) return;
    queueThreadId = '';
    queue.value = null;
    error.value = '';
    void reload();
  }, { immediate: true });
  onScopeDispose(() => { generation++; reader?.abort(); writer?.abort(); });
  return { queue, loading, busy, error, unconfirmedSends, acceptSnapshot, acceptError, reload, remove, send, edit, reorder };
}
