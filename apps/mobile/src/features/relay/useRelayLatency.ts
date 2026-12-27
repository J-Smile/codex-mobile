import { computed, reactive, shallowRef, watch } from 'vue';
import { RelayConnection } from './connection.ts';
import type { Desktop } from './devices.ts';

const refreshInterval = 10_000;
const probeTimeout = 5_000;
const maxDesktopProbes = 2;

export interface LatencySample {
  value: number | null;
  measuredAt: number;
}

export function formatRelayLatency(sample?: number | null) {
  if (sample === undefined) return '测量中…';
  if (sample === null) return '暂不可测';
  return sample < 1 ? '<1 ms' : sample + ' ms';
}

async function probe(request: AbortController, measure: (signal: AbortSignal) => Promise<number | null>) {
  const timeout = setTimeout(() => request.abort(), probeTimeout);
  try {
    const sample = await measure(request.signal);
    return request.signal.aborted ? null : sample;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function measureServer(signal: AbortSignal) {
  const start = performance.now();
  const response = await fetch('/relay/health', { cache: 'no-store', credentials: 'omit', redirect: 'error', signal });
  if (response.status === 204) return Math.round(performance.now() - start);
  await response.body?.cancel();
  return null;
}

export function useRelayLatency(options: {
  visibleAccount: () => string | undefined;
  desktops: () => Desktop[];
  activeConnection: (id: string) => RelayConnection | undefined;
  accessSample?: (desktop: Desktop) => LatencySample | undefined;
}) {
  const serverLatency = shallowRef<number | null>();
  const desktopLatency = reactive(new Map<string, number | null>());
  const online = computed(() => new Map(options.desktops().map(desktop => [desktop.id, desktop])));

  watch(options.visibleAccount, (account, _, onCleanup) => {
    if (!account) return;
    serverLatency.value = undefined;
    desktopLatency.clear();
    const running = new Map<string, AbortController>();
    const waiting = new Map<string, Desktop>();
    let health: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function addDesktop(desktop: Desktop) {
      // 互访样本无需占用测速名额，等到出队再读取可能已经过期。
      const sample = options.accessSample?.(desktop);
      if (sample && Date.now() - sample.measuredAt < refreshInterval) {
        desktopLatency.set(desktop.id, sample.value);
      } else {
        waiting.set(desktop.id, desktop);
      }
    }

    function drain() {
      for (const [id, desktop] of waiting) {
        if (running.size >= maxDesktopProbes) break;
        waiting.delete(id);
        const controller = new AbortController();
        running.set(id, controller);
        void probe(controller, async signal => {
          const active = options.activeConnection(id);
          const connection = active?.hasTunnel ? active : new RelayConnection(desktop);
          try {
            return await connection.measureLatency(signal);
          } finally {
            if (connection !== active) connection.close();
          }
        }).then(value => {
          if (running.get(id) !== controller) return;
          running.delete(id);
          desktopLatency.set(id, value);
          drain();
        });
      }
      if (!health && !running.size && !timer) timer = setTimeout(refresh, refreshInterval);
    }

    function refresh() {
      timer = undefined;
      health = new AbortController();
      void probe(health, measureServer).then(value => {
        if (!health) return;
        health = undefined;
        serverLatency.value = value;
        drain();
      });
      for (const desktop of online.value.values()) addDesktop(desktop);
      drain();
    }

    // 先处理同一轮的关闭或账号切换，再按上下线变化增减探测。
    const stop = watch(online, (current, previous) => {
      for (const id of previous.keys()) {
        if (current.has(id)) continue;
        waiting.delete(id);
        running.get(id)?.abort();
        running.delete(id);
        desktopLatency.delete(id);
      }
      for (const [id, desktop] of current) {
        if (!previous.has(id)) addDesktop(desktop);
      }
      if (waiting.size && timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      drain();
    }, { flush: 'post' });
    onCleanup(() => {
      stop();
      clearTimeout(timer);
      health?.abort();
      health = undefined;
      for (const controller of running.values()) controller.abort();
      running.clear();
    });
    refresh();
  }, { immediate: true });

  return { serverLatency, desktopLatency };
}
