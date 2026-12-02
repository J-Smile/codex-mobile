import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import type { StreamSnapshot } from '../types';
import type { useSubmission } from './useSubmission';

export function useCreatedThread(
  submissions: Pick<ReturnType<typeof useSubmission>, 'recoveredCreations' | 'acknowledgeCreation'>,
  selectedId: () => string, authenticated: () => boolean, connected: () => boolean,
) {
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());
  const snapshotState = shallowRef<Pick<StreamSnapshot, 'firstTurnPending' | 'capabilities'>>({});
  const firstTurnPending = computed(() => snapshotState.value.firstTurnPending ?? submissions.recoveredCreations.value.some(
    ({ receipt }) => receipt?.threadId === selectedId() && !receipt.firstTurnAccepted && receipt.firstTurnPending !== false,
  ));
  watch(selectedId, () => { snapshotState.value = {}; }, { flush: 'sync' });
  watch(connected, live => { if (!live) snapshotState.value = { firstTurnPending: snapshotState.value.firstTurnPending }; }, { flush: 'sync' });

  function observe(snapshot: StreamSnapshot) {
    if (snapshot.thread.id !== selectedId()) return;
    snapshotState.value = {
      firstTurnPending: snapshot.firstTurnPending ?? snapshotState.value.firstTurnPending,
      capabilities: snapshot.connection === 'live' ? snapshot.capabilities : undefined,
    };
    if (snapshot.firstTurnPending === false) {
      for (const operation of submissions.recoveredCreations.value.filter(entry => entry.receipt?.threadId === snapshot.thread.id)) {
        submissions.acknowledgeCreation(operation);
      }
    }
  }

  function waitUntilReady(threadId: string, capability: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (failure?: Error) => {
        stop();
        clearTimeout(timeout);
        signal.removeEventListener('abort', leave);
        lifetime.signal.removeEventListener('abort', leave);
        if (failure) reject(failure); else resolve();
      };
      const leave = () => finish(new DOMException('已离开原聊天。', 'AbortError'));
      const check = () => {
        if (signal.aborted || lifetime.signal.aborted || !authenticated() || selectedId() !== threadId) leave();
        else if (connected() && !firstTurnPending.value && snapshotState.value.capabilities?.[capability]) finish();
      };
      const timeout = setTimeout(() => finish(new Error('聊天已创建，首轮或连接仍在确认。请在原聊天重试。')), 60_000);
      const stop = watch([selectedId, authenticated, connected, firstTurnPending, snapshotState], check, { flush: 'sync' });
      signal.addEventListener('abort', leave, { once: true });
      lifetime.signal.addEventListener('abort', leave, { once: true });
      check();
    });
  }

  return { firstTurnPending, observe, waitUntilReady };
}
