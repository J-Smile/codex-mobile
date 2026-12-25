import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { ApiError, request, threadUrl } from '../../api.ts';
import { desktopEvents } from '../../desktopEvents.ts';
import type { DesktopThread, Project } from '../../types';

export function threadActive(thread: DesktopThread) {
  return typeof thread.status === 'object' ? thread.status?.type === 'active' : thread.status === 'active';
}
export function catalogStatus(thread: DesktopThread) {
  if (!threadActive(thread)) return;
  const flags = typeof thread.status === 'object' ? thread.status?.activeFlags : undefined;
  if (!Array.isArray(flags)) return '执行中';
  if (flags.includes('waitingOnApproval')) return '待审批';
  if (flags.includes('waitingOnUserInput')) return '待回答';
  return '执行中';
}
type CatalogStatuses = ReadonlyMap<string, NonNullable<ReturnType<typeof catalogStatus>>>;
export function timestampMs(value = 0) { return value > 1e12 ? value : value * 1000; }
export function relativeTime(value?: number) {
  if (!value) return '';
  const time = timestampMs(value), elapsed = Date.now() - time;
  if (elapsed < 60_000) return '刚刚';
  if (elapsed < 3_600_000) return Math.floor(elapsed / 60_000) + ' 分钟前';
  if (elapsed < 86_400_000) return Math.floor(elapsed / 3_600_000) + ' 小时前';
  return new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
export type CatalogScope = { projectId?: string; unassigned?: boolean; archived?: boolean; query?: string };
type ThreadPage = { threads: DesktopThread[]; nextCursor: string | null; projects?: Project[]; capabilities?: Record<string, boolean> };
export type CatalogBookmark = { threads: DesktopThread[]; nextCursor: string | null; position: number; limit: number };
export type ThreadCatalog = ReturnType<typeof useThreadCatalog>;

const offlineMessage = '网络已离线，重新连接后将更新聊天列表。';
const reconnectMessage = '聊天列表正在重新连接，状态可能不是最新。';

export function useThreadCatalog(options: {
  authenticated: () => boolean;
  active: () => boolean;
  scope: () => CatalogScope;
  events: () => boolean;
  search?: boolean;
  initial?: CatalogBookmark;
  expired: () => void;
  metadata: (projects?: Project[], capabilities?: Record<string, boolean>) => void;
}) {
  const threads = shallowRef<DesktopThread[]>(options.initial?.threads || []);
  const nextCursor = ref<string | null>(options.initial?.nextCursor || null);
  const loading = ref(false);
  const error = ref('');
  const stale = ref(false);
  const statuses = shallowRef<CatalogStatuses>();
  const attentionIds = computed(() => statuses.value && new Set([...statuses.value].filter(([, state]) => state !== '执行中').map(([id]) => id)));
  const pending = shallowRef<ThreadPage>();
  const resetVersion = ref(0);
  const position = ref(options.initial?.position || 0);
  const retryFromStart = ref(true);
  const scope = computed(() => options.scope());
  const scopeKey = computed(() => JSON.stringify(scope.value));
  const enabled = () => options.authenticated() && options.active() && !document.hidden
    && (!options.search || !!scope.value.query?.trim());
  let stream: ReturnType<typeof desktopEvents> | undefined;
  let controller: AbortController | undefined;
  let check: AbortController | undefined;
  let disconnectNotice: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let baseline: { epoch: string; revision: number; statuses?: CatalogStatuses } | undefined;
  let limit = options.initial?.limit || 50;
  let initialized = !!options.initial;
  let browsing = position.value > 4;
  let disposed = false;
  let offline = false;
  let forceOrder = false;
  let expanding = false;

  function clearDisconnect() {
    clearTimeout(disconnectNotice);
    disconnectNotice = undefined;
    check?.abort(); check = undefined;
  }
  function stop() {
    statuses.value = undefined;
    stream?.close(); stream = undefined;
    controller?.abort(); controller = undefined;
    clearDisconnect();
    clearTimeout(timer);
    loading.value = false;
  }
  function parameters() {
    const params = new URLSearchParams();
    if (scope.value.projectId) params.set('projectId', scope.value.projectId);
    if (scope.value.unassigned) params.set('unassigned', 'true');
    if (scope.value.archived) params.set('archived', 'true');
    if (scope.value.query?.trim()) params.set('query', scope.value.query.trim());
    return params;
  }
  function accept(page: ThreadPage, append = false, live?: boolean) {
    if (page.projects) options.metadata(page.projects, page.capabilities);
    const previous = threads.value;
    const values = new Map(page.threads.map(thread => [thread.id, thread]));
    const incoming = [...values.values()];
    // 只使用本次确认的目录行。为保持位置而保留的旧行、其他 GET 页和导航书签不能证明仍在等待。
    statuses.value = !scope.value.archived && page.capabilities?.readLive !== false && live !== false
      ? new Map(incoming.flatMap(thread => {
        const state = catalogStatus(thread);
        return state ? [[thread.id, state] as const] : [];
      })) : undefined;
    // 兼容 GET 目录只刷新首页；已翻过的历史继续保留，不在轮询时缩回第一页。
    if (!options.events() && !append && initialized && !stale.value && page.nextCursor) {
      incoming.push(...previous.filter(thread => !values.has(thread.id)));
      page = { ...page, threads: incoming, nextCursor: nextCursor.value };
    }
    const changedOrder = incoming.length !== previous.length || incoming.some((thread, index) => thread.id !== previous[index]?.id);
    if (append) {
      const known = new Set(previous.map(thread => thread.id));
      threads.value = [...previous.map(thread => values.get(thread.id) || thread), ...incoming.filter(thread => !known.has(thread.id))];
      if (pending.value) pending.value = options.events() ? page : {
        ...page,
        threads: [...new Map([...pending.value.threads, ...incoming].map(thread => [thread.id, thread])).values()],
      };
    } else if (!options.search && browsing && initialized && !stale.value && !forceOrder && changedOrder) {
      threads.value = previous.map(thread => values.get(thread.id) || thread);
      pending.value = page;
    } else {
      threads.value = incoming;
      pending.value = undefined;
    }
    if (!pending.value || append) nextCursor.value = page.nextCursor;
    initialized = true;
    retryFromStart.value = true;
    offline = false;
    stale.value = false;
    error.value = '';
    loading.value = false;
    forceOrder = false;
  }
  function applyPending() {
    if (pending.value) {
      threads.value = pending.value.threads;
      nextCursor.value = pending.value.nextCursor;
      pending.value = undefined;
    }
    position.value = 0; resetVersion.value++;
  }
  function fail(failure: unknown) {
    statuses.value = undefined;
    if (failure instanceof ApiError && failure.status === 401) options.expired();
    else error.value = (failure as Error).message;
    loading.value = false;
  }
  function subscribe(append = false) {
    if (!enabled() || disposed || stream) return;
    const params = parameters();
    params.set('scope', 'catalog'); params.set('parts', '1');
    params.set('window', !scope.value.projectId && !scope.value.unassigned && !scope.value.archived && !scope.value.query?.trim() ? 'recent' : '1');
    params.set('limit', String(limit));
    const current = desktopEvents(() => '/api/events?' + params + (baseline ? '&epoch=' + encodeURIComponent(baseline.epoch) + '&revision=' + baseline.revision : ''));
    stream = current;
    if (!initialized || stale.value || append) loading.value = true;
    current.addEventListener('scope', event => {
      if (stream !== current || !enabled()) return;
      const value = JSON.parse((event as MessageEvent).data);
      if (value.scope !== 'catalog') return;
      if (value.mode === 'snapshot') {
        accept(value.data, append); append = false; expanding = false;
        baseline = { epoch: value.epoch, revision: value.revision, statuses: statuses.value };
      } else if (value.mode === 'ready' && baseline && baseline.epoch === value.epoch && baseline.revision === value.revision) {
        statuses.value = baseline.statuses;
      } else {
        baseline = undefined; stop(); subscribe(); return;
      }
      clearDisconnect();
      error.value = ''; loading.value = false;
    });
    current.addEventListener('scope-error', event => {
      if (stream !== current) return;
      clearDisconnect();
      statuses.value = undefined;
      error.value = JSON.parse((event as MessageEvent).data).message;
      loading.value = false;
      retryFromStart.value = !expanding;
    });
    current.onerror = () => {
      if (stream !== current) return;
      statuses.value = undefined;
      loading.value = false;
      retryFromStart.value = !expanding;
      if (offline) {
        stop();
        if (!error.value) error.value = offlineMessage;
        return;
      }
      // 旧列表继续可读，给首次自动重试留出时间。没有已确认的列表时立即提示。
      if (!error.value && disconnectNotice === undefined) {
        if (!initialized || stale.value || expanding) error.value = reconnectMessage;
        else disconnectNotice = setTimeout(() => { error.value = reconnectMessage; }, 1_500);
      }
      if (check) return;
      const probe = new AbortController(); check = probe;
      void request<{ capabilities?: Record<string, boolean> }>('/api/session', { signal: probe.signal, timeoutMs: 10_000 })
        .then(session => {
          if (probe.signal.aborted || stream !== current || session.capabilities?.catalogEvents !== false) return;
          stop(); baseline = undefined;
          options.metadata(undefined, session.capabilities);
        }).catch(failure => { if (!probe.signal.aborted && stream === current && failure instanceof ApiError && failure.status === 401) options.expired(); })
        .finally(() => { if (check === probe) check = undefined; });
    };
  }
  async function load(reset = false) {
    if (!enabled() || disposed || loading.value) return;
    clearTimeout(timer);
    if (!reset && !nextCursor.value && !error.value) return;
    retryFromStart.value = reset;
    if (options.events()) {
      if (!reset && !expanding) { limit += 50; expanding = true; }
      stop(); baseline = undefined;
      loading.value = true; error.value = '';
      subscribe(!reset);
      return;
    }
    const current = new AbortController(); controller = current;
    loading.value = true; error.value = '';
    const params = parameters();
    const recent = params.size === 0;
    if (!reset && nextCursor.value) params.set('cursor', nextCursor.value);
    try {
      const [page, metadata] = await Promise.all([
        request<ThreadPage>((recent ? '/api/threads' : '/api/thread-catalog') + (params.size ? '?' + params : ''), { signal: current.signal, timeoutMs: 15_000 }),
        reset ? request<{ projects: Project[]; capabilities?: Record<string, boolean> }>('/api/projects', { signal: current.signal, timeoutMs: 15_000 }) : undefined,
      ]);
      if (current.signal.aborted || controller !== current) return;
      accept(page, !reset, metadata?.capabilities?.readLive);
      if (metadata) options.metadata(metadata.projects, metadata.capabilities);
    } catch (failure) { if (!current.signal.aborted && controller === current) fail(failure); }
    finally {
      if (controller === current) {
        controller = undefined; loading.value = false;
        if (enabled() && !options.events() && !disposed && !error.value) timer = setTimeout(() => void refresh(), 2_000);
      }
    }
  }
  async function refresh(reorder = false) {
    if (reorder) { forceOrder = true; baseline = undefined; pending.value = undefined; stop(); }
    if (!enabled() || disposed) return;
    if (offline && !reorder && !stream && !controller) {
      error.value = offlineMessage;
      return;
    }
    if (options.events()) {
      subscribe();
    } else if (!controller) await load(true);
  }
  function updateCatalogThread(thread: Pick<DesktopThread, 'id'> & Partial<DesktopThread>) {
    threads.value = threads.value.map(entry => entry.id === thread.id ? { ...entry, ...thread } : entry);
    if (pending.value) pending.value = { ...pending.value, threads: pending.value.threads.map(entry => entry.id === thread.id ? { ...entry, ...thread } : entry) };
  }
  function removeCatalogThread(id: string) {
    threads.value = threads.value.filter(thread => thread.id !== id);
    if (pending.value) pending.value = { ...pending.value, threads: pending.value.threads.filter(thread => thread.id !== id) };
  }
  async function markThreadRead(thread: DesktopThread) {
    const result = await request<{ threadId: string; read: boolean }>(threadUrl(thread.id, 'manage') + '?action=read', { method: 'POST', body: JSON.stringify({ read: true }) });
    if (!disposed && options.authenticated() && result.threadId === thread.id && result.read) updateCatalogThread({ id: thread.id, isUnread: false });
  }
  function reset() {
    stop(); clearTimeout(debounce); baseline = undefined; limit = 50; expanding = false; initialized = false;
    retryFromStart.value = true;
    pending.value = undefined; nextCursor.value = null; error.value = '';
    stale.value = !!options.search && !!scope.value.query?.trim();
    if (!stale.value) threads.value = [];
    position.value = 0; resetVersion.value++;
  }
  watch(scopeKey, () => {
    reset();
    if (options.search) debounce = setTimeout(() => void refresh(), 250);
    else void refresh();
  });
  watch([options.authenticated, options.active, options.events], ([authenticated, , events], [wasAuthenticated, , previousEvents]) => {
    if (wasAuthenticated && events !== previousEvents) { stop(); baseline = undefined; initialized = false; nextCursor.value = null; }
    if (!authenticated) { reset(); threads.value = []; return; }
    if (!enabled()) stop();
    else void refresh();
  });
  function visibility(event: Event) {
    if (event.type === 'online') {
      offline = false;
      if (error.value === offlineMessage) error.value = reconnectMessage;
    }
    if (!enabled()) stop();
    else void refresh();
  }
  function onOffline() {
    offline = true;
    clearTimeout(debounce);
    stop();
    if (enabled()) error.value = offlineMessage;
  }
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', visibility);
  window.addEventListener('pageshow', visibility);
  onScopeDispose(() => {
    disposed = true; stop(); clearTimeout(debounce);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', visibility);
    window.removeEventListener('pageshow', visibility);
  });
  return { threads, nextCursor, loading, error, stale, attentionIds, statuses, pending, position, resetVersion, retryFromStart,
    get retrying() { return stream && 'retrying' in stream && stream.retrying; },
    refresh, load, applyPending, updateCatalogThread, removeCatalogThread, markThreadRead,
    bookmark(): CatalogBookmark { return { threads: threads.value, nextCursor: nextCursor.value, position: position.value, limit }; },
    setBrowsing(value: boolean) { browsing = value; }, reset };
}
