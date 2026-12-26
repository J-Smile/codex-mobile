import { onScopeDispose, reactive, ref } from 'vue';
import { ApiError, request, threadUrl } from '../api.ts';
import { desktopStorageKey } from '../transport.ts';
import type { MessageMode, MessageModel, QueueSnapshot } from '../types.ts';

type MessageInput = { prompt: string; images: string[] } & MessageModel;

export interface OperationReceipt {
  threadId?: string;
  firstTurnAccepted?: boolean;
  status?: string;
}
export interface PendingOperation {
  id: string;
  kind: string;
  target: string;
  phase: 'dispatching' | 'unknown' | 'accepted' | 'not-dispatched' | 'missing';
  localOnly?: boolean;
  closed?: boolean;
  receipt?: OperationReceipt;
}
type Identity = { requestId: string };
type OperationResponse = { operations: PendingOperation[]; results?: PendingOperation[] };
type TrackedOperation = PendingOperation & { actionError?: string };
interface SubmissionContext {
  resuming: boolean;
  capable?: boolean;
  connected: boolean;
  uploading: boolean;
  imageErrors: boolean;
  imageSupported: boolean;
  voiceBusy: boolean;
  firstTurnPending?: boolean;
}

export function useSubmission(readContext: (target: string) => SubmissionContext) {
  // 绑定本次页面的电脑；异步回执不能写进后来选择的电脑。
  const pendingKey = 'codex-mobile-pending-v2';
  const storageKey = desktopStorageKey(pendingKey);
  // 新建页没有聊天订阅。浏览器明确离线时暂停远端创建，本机回环仍可用。
  const networkOffline = ref(false);
  const browser = globalThis.window;
  if (browser?.location && !['localhost', '127.0.0.1', '[::1]'].includes(browser.location.hostname)) {
    const syncNetwork = () => { networkOffline.value = browser.navigator.onLine === false; };
    syncNetwork();
    browser.addEventListener('offline', syncNetwork);
    browser.addEventListener('online', syncNetwork);
    onScopeDispose(() => {
      browser.removeEventListener('offline', syncNetwork);
      browser.removeEventListener('online', syncNetwork);
    });
  }
  const identities = reactive(new Map<string, Identity>());
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (Array.isArray(saved)) for (const entry of saved) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(entry[1]?.requestId || '')) {
        identities.set(entry[0], { requestId: entry[1].requestId });
      }
    }
  } catch { /* 无法读取时仍从服务端核对未决操作。 */ }
  // 明确未投递后可立即重试，旧提交可能仍在核对。请求归属保留到核对结束。
  const activeSubmissions = new Map<string, string>();
  const pendingSends = reactive(new Set<string>());
  const notDispatched = reactive(new Set<string>());
  const messageReceipts = reactive(new Map<string, { requestId: string; queued: boolean; visible: boolean }>());
  const unresolvedOperations = ref<TrackedOperation[]>([]);
  const recoveredCreations = ref<TrackedOperation[]>([]);
  const operationsReady = ref(false);
  const operationsError = ref('');
  let lifetime = new AbortController();
  let revision = 0;
  let querySequence = 0;
  let disposed = false;

  function persist() { localStorage.setItem(storageKey, JSON.stringify([...identities])); }
  function forget(target: string, id: string) {
    if (identities.get(target)?.requestId !== id) return;
    identities.delete(target);
    try { persist(); }
    catch (failure) { identities.set(target, { requestId: id }); throw failure; }
  }

  function setActionError(rows: TrackedOperation[], operation: PendingOperation, message: string) {
    const current = rows.find(row => row.id === operation.id && row.target === operation.target && row.phase === operation.phase);
    if (current) current.actionError = message;
  }

  async function loadOperations(submission?: { target: string; requestId: string }): Promise<void> {
    const version = revision;
    const query = ++querySequence;
    const signal = lifetime.signal;
    const saved = [...identities];
    const stale = () => disposed || signal.aborted || query !== querySequence;
    const superseded = () => submission && !saved.length && !unresolvedOperations.value.length
      && activeSubmissions.get(submission.target) !== submission.requestId;
    operationsError.value = '';
    try {
      const responses: OperationResponse[] = [];
      if (!saved.length) responses.push(await request<OperationResponse>('/api/operations', { signal }));
      for (let offset = 0; offset < saved.length; offset += 100) {
        if (stale()) return;
        const ids = saved.slice(offset, offset + 100).map(([, identity]) => identity.requestId).join(',');
        responses.push(await request<OperationResponse>('/api/operations?ids=' + encodeURIComponent(ids), { signal }));
      }
      if (stale()) return;
      if (superseded()) {
        // 旧响应仍可能首次带回其他目标的未决操作，按当前编号重新核对。
        if (responses.some(response => response.operations.some(operation => operation.target !== submission?.target))) return loadOperations();
        return;
      }
      if (version !== revision) return loadOperations(submission);
      const pending = new Map(responses.flatMap(value => value.operations).map(value => [value.id, value]));
      const results = new Map(responses.flatMap(value => value.results || []).map(value => [value.id, value]));
      const recovered: PendingOperation[] = [];
      const oldServer = saved.length > 0 && responses.some(value => !Array.isArray(value.results));
      for (const [target, identity] of saved) {
        const id = identity.requestId;
        if (pendingSends.has(target)) { pending.delete(id); continue; }
        const result = results.get(id);
        if (result && result.phase !== 'missing' && result.target !== target) throw new Error('操作归属与本地记录不一致。');
        if (result?.closed || result?.phase === 'not-dispatched' || result?.phase === 'accepted') {
          pending.delete(id);
          if (result.phase === 'accepted' && result.kind === 'create' && result.receipt?.threadId) {
            // 保留 ID 直至用户查看原聊天；刷新仍能恢复，不清旧草稿。
            recovered.push(result);
          } else {
            forget(target, id);
            if (result.phase === 'not-dispatched') notDispatched.add(target);
            if (result.phase === 'accepted' && result.kind === 'message') {
              const queued = result.receipt?.status === 'queued';
              messageReceipts.set(target, { requestId: id, queued, visible: !queued });
            }
          }
        } else {
          pending.set(id, result && result.phase !== 'missing' ? result : pending.get(id)
            || { id, target, kind: target.startsWith('new:') ? 'create' : 'message', phase: 'unknown', localOnly: true });
        }
      }
      // 核对其他操作时保留原行的失败。终态或换号后不再沿用。
      const unresolved = [...pending.values()];
      for (const row of unresolvedOperations.value) {
        if (row.actionError) setActionError(unresolved, row, row.actionError);
      }
      for (const row of recoveredCreations.value) {
        if (row.actionError) setActionError(recovered, row, row.actionError);
      }
      unresolvedOperations.value = unresolved;
      recoveredCreations.value = recovered;
      operationsReady.value = !oldServer;
      operationsError.value = oldServer ? '电脑版本不支持查询已完成的操作，请更新电脑端后重新核对；草稿已保留。' : '';
    } catch (failure) {
      if (stale() || superseded()) return;
      if (version !== revision) return loadOperations(submission);
      operationsReady.value = false;
      operationsError.value = '操作状态暂时无法核对；阅读和草稿仍可使用。' + (failure instanceof Error && !(failure instanceof ApiError) ? failure.message : '');
    }
  }

  function blocked(target: string) {
    if (!operationsReady.value) return operationsError.value ? '操作状态尚未核对，请先重新核对。' : '正在核对发送状态，草稿已保留。';
    if (pendingSends.has(target)) return '正在发送';
    if (unresolvedOperations.value.some(operation => operation.target === target)) return '此前操作结果尚未确认，请先核对原聊天。';
    if (recoveredCreations.value.some(operation => operation.target === target)) return '聊天已创建，请先查看原聊天。';
    if (identities.has(target)) return '此前操作结果待确认，请先重新核对。';
    return '';
  }
  function readiness(target: string, hasContent: boolean, imageCount: number, missingSource = false) {
    const state = readContext(target);
    if (state.resuming) return '正在继续上一任务';
    if (!target) return '请先选择聊天。';
    if (state.firstTurnPending) return '正在核对新聊天首轮，请稍候。';
    if (state.capable === undefined) return '正在核对当前连接能力，请稍候，草稿会保留。';
    if (state.capable !== true) return '当前连接暂不支持此操作，草稿会保留。';
    if (!state.connected || desktopStorageKey(pendingKey) !== storageKey
      || (target.startsWith('new:') && networkOffline.value)) return '连接恢复后可发送，草稿已保留。';
    if (missingSource) return '请先选择来源聊天和官方项目。';
    const operation = blocked(target);
    if (operation) return operation;
    if (state.uploading) return '图片正在上传，完成后可发送。';
    if (state.imageErrors) return '请先重试或移除失败的图片。';
    if (imageCount && !state.imageSupported) return '当前连接暂不支持图片发送，图片草稿已保留。';
    if (state.voiceBusy) return '请先结束语音输入。';
    if (!hasContent) return '请输入消息或添加图片。';
    return '';
  }

  async function submit<T>({ target, kind, url, input, started }: {
    target: string; kind: 'message' | 'create'; url: string; input: MessageInput & { sourceThreadId?: string; projectId?: string }; started?: (id: string) => void;
  }) {
    const reason = readiness(target, !!input.prompt.trim() || !!input.images.length, input.images.length,
      kind === 'create' && (!input.sourceThreadId || !input.projectId));
    if (disposed || reason) throw new Error(reason || '页面已关闭。');
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(value => value.toString(16).padStart(2, '0')).join('');
    // JSON 在等待网络前固定文字、附件、模型；不持久化正文。
    const body = JSON.stringify({ ...input, requestId });
    identities.set(target, { requestId });
    try { persist(); }
    catch { identities.delete(target); throw new Error('浏览器无法保存操作编号，尚未发送；请检查存储空间。'); }
    ++revision;
    activeSubmissions.set(target, requestId);
    const ownsTarget = () => activeSubmissions.get(target) === requestId;
    notDispatched.delete(target);
    pendingSends.add(target);
    const signal = lifetime.signal;
    try {
      try { started?.(requestId); }
      catch (failure) {
        forget(target, requestId);
        throw failure;
      }
      const result = await request<T>(url, { method: 'POST', body, timeoutMs: 65_000, signal });
      if (signal.aborted) throw signal.reason;
      ++revision;
      const operation = { id: requestId, target, kind, phase: 'accepted' as const, receipt: result };
      if (kind === 'create') recoveredCreations.value.push({ ...operation, receipt: result as OperationReceipt });
      else forget(target, requestId);
      unresolvedOperations.value = unresolvedOperations.value.filter(operation => operation.id !== requestId);
      return { result, requestId, operation };
    } catch (failure) {
      if (!disposed && !signal.aborted) {
        ++revision;
        if (failure instanceof ApiError && failure.outcome === 'not-dispatched') {
          forget(target, requestId);
          notDispatched.add(target);
        }
        pendingSends.delete(target);
        await loadOperations({ target, requestId });
        if (!ownsTarget()) throw new DOMException('本次提交已失效。', 'AbortError');
      }
      throw failure;
    } finally {
      if (ownsTarget()) {
        activeSubmissions.delete(target);
        pendingSends.delete(target);
      }
    }
  }

  async function createChat(sourceThreadId: string, projectId: string, input: MessageInput, started?: (id: string) => void) {
    const { operation } = await submit<{ threadId: string; firstTurnAccepted: boolean }>({
      target: 'new:' + projectId, kind: 'create', url: '/api/threads', input: { sourceThreadId, projectId, ...input }, started,
    });
    return operation;
  }

  async function sendMessage(threadId: string, input: MessageInput & { mode: MessageMode; bridgeQueue?: boolean; steer?: boolean }, started?: (id: string) => void) {
    const { result } = await submit<{ queued?: boolean; queue?: QueueSnapshot }>({
      target: threadId, kind: 'message', url: threadUrl(threadId, 'messages'), input, started,
    });
    return result;
  }

  async function closeOperation(operation: PendingOperation) {
    if (operation.phase !== 'unknown') return;
    if (!window.confirm('请先在桌面核对操作结果。结束等待不会撤销此前操作；之后再次发送属于新的操作，可能重复。')) return;
    const signal = lifetime.signal;
    try {
      if (!operation.localOnly) await request('/api/operations/' + encodeURIComponent(operation.id), {
        method: 'POST', body: JSON.stringify({ confirm: 'close-unknown' }), signal,
      });
      if (disposed || signal.aborted) return;
      ++revision;
      forget(operation.target, operation.id);
      unresolvedOperations.value = unresolvedOperations.value.filter(value => value.id !== operation.id);
      await loadOperations();
    } catch (failure) {
      if (!disposed && !signal.aborted) setActionError(unresolvedOperations.value, operation, (failure as Error).message);
    }
  }

  function acknowledgeCreation(operation: PendingOperation) {
    try { forget(operation.target, operation.id); }
    catch {
      setActionError(recoveredCreations.value, operation, '聊天已创建，但浏览器无法保存查看状态。请检查存储空间后重试。');
      return;
    }
    recoveredCreations.value = recoveredCreations.value.filter(value => value.id !== operation.id);
    ++revision;
  }
  function invalidate() {
    ++revision;
    lifetime.abort();
    lifetime = new AbortController();
    activeSubmissions.clear();
    pendingSends.clear();
    messageReceipts.clear();
    notDispatched.clear();
    unresolvedOperations.value = [];
    recoveredCreations.value = [];
    operationsReady.value = false;
    operationsError.value = '';
  }
  onScopeDispose(() => { disposed = true; invalidate(); });
  return { pendingSends, notDispatched, messageReceipts, unresolvedOperations, recoveredCreations, operationsReady, operationsError, loadOperations, closeOperation, readiness, createChat, sendMessage, acknowledgeCreation, invalidate };
}
