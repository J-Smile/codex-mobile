import { onScopeDispose, shallowReactive, watch } from 'vue';
import { RelayConnection } from './connection.ts';
import { grantDesktopAccess, type Desktop } from './devices.ts';

type SyncState = 'checking' | 'failed' | 'done';

export function useDesktopAccess(
  pending: () => Desktop[],
  activeConnection: (id: string) => RelayConnection | undefined,
) {
  // 按当前手机加载的配对对象去重。离线、切换账号或移除配对时取消对应检查。
  const attempts = shallowReactive(new Map<Desktop, { controller: AbortController; state: SyncState }>());

  async function sync(desktop: Desktop, controller: AbortController) {
    const { signal } = controller;
    const active = activeConnection(desktop.id);
    const connection = active ?? new RelayConnection(desktop);
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      // 电脑可能已撤销手机配对，必须先通过已有加密连接验证，不能只凭本地缓存授权。
      const latency = await connection.measureLatency(signal);
      signal.throwIfAborted();
      if (latency === null) throw new Error('电脑暂不可用。');
      await grantDesktopAccess(desktop.id, desktop.publicKey, signal);
      if (attempts.get(desktop)?.controller === controller) attempts.set(desktop, { controller, state: 'done' });
    } catch {
      if (attempts.get(desktop)?.controller === controller) attempts.set(desktop, { controller, state: 'failed' });
    } finally {
      clearTimeout(timeout);
      if (!active) connection.close();
    }
  }

  watch(pending, desktops => {
    const eligible = new Set(desktops);
    for (const [desktop, attempt] of attempts) {
      if (eligible.has(desktop)) continue;
      attempts.delete(desktop);
      attempt.controller.abort();
    }
    for (const desktop of eligible) {
      if (attempts.has(desktop)) continue;
      const controller = new AbortController();
      attempts.set(desktop, { controller, state: 'checking' });
      void sync(desktop, controller);
    }
  }, { immediate: true });

  onScopeDispose(() => {
    for (const attempt of attempts.values()) attempt.controller.abort();
    attempts.clear();
  });
  return (desktop: Desktop) => attempts.get(desktop)?.state;
}
