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
type CatalogStatus = NonNullable<ReturnType<typeof catalogStatus>>;
type CatalogStatuses = ReadonlyMap<string, CatalogStatus>;
export function timestampMs(value = 0) { return value > 1e12 ? value : value * 1000; }
let catalogDate: Intl.DateTimeFormat | undefined;
export function relativeTime(value?: number) {
  if (!value) return '';
  const time = timestampMs(value), elapsed = Date.now() - time;
  if (elapsed < 60_000) return '刚刚';
  if (elapsed < 3_600_000) return Math.floor(elapsed / 60_000) + ' 分钟前';
  if (elapsed < 86_400_000) return Math.floor(elapsed / 3_600_000) + ' 小时前';
  catalogDate ??= new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
  return catalogDate.format(time);
}
export type CatalogScope = { projectId?: string; unassigned?: boolean; archived?: boolean; query?: string };
type ThreadPage = { threads: DesktopThread[]; nextCursor: string | null; projects?: Project[]; capabilities?: Record<string, boolean> };
type PendingOrder = { threads: DesktopThread[]; visiblePins: ReadonlyMap<string, number> };
export type CatalogBookmark = {
  threads: DesktopThread[]; nextCursor: string | null; position: number; limit: number; paged?: boolean; pending?: PendingOrder;
};
export type ThreadCatalog = ReturnType<typeof useThreadCatalog>;

const offlineMessage = '网络已离线，聊天列表暂停更新。';
const reconnectMessage = '聊天列表正在重新连接，状态可能不是最新。';
const invalidCatalogCursorMessage = '聊天分页位置无效，请返回第一页。';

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
  const attentionIds = computed(() => {
    const current = statuses.value;
    if (!current) return;
    const ids = new Set<string>();
    current.forEach((state, id) => {
      if (state !== '执行中') ids.add(id);
    });
    return ids;
  });
  const pending = shallowRef<PendingOrder | undefined>(options.initial?.pending);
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
  let paged = options.initial?.paged ?? false;
  let getReadLive: boolean | undefined;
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
  function visiblePinIndex(thread: DesktopThread) {
    return pending.value ? pending.value.visiblePins.get(thread.id) : thread.pinnedIndex;
  }
  function deferredOrder(ordered: DesktopThread[], append = false) {
    if (options.search || !initialized || forceOrder || (!browsing && !pending.value)) return;
    const previous = threads.value;
    const groupPins = !scope.value.archived;
    // 详情会明确返回 null，目录可省略未置顶字段。
    const changed = (!append && ordered.length !== previous.length)
      || previous.some((thread, index) => thread.id !== ordered[index]?.id
        || (groupPins && (visiblePinIndex(thread) ?? null) !== (ordered[index]?.pinnedIndex ?? null)))
      || (append && groupPins && ordered.slice(previous.length).some(thread => typeof thread.pinnedIndex === 'number'));
    if (!changed) return;
    // 只冻结分组的位置。管理菜单和状态提示始终使用新数据。
    const visiblePins = pending.value?.visiblePins ?? new Map(previous.flatMap(thread =>
      typeof thread.pinnedIndex === 'number' ? [[thread.id, thread.pinnedIndex] as const] : []));
    return { threads: ordered, visiblePins };
  }
  function accept(page: ThreadPage, append = false, live?: boolean) {
    if (page.projects) options.metadata(page.projects, page.capabilities);
    const previous = threads.value;
    const previousOrder = pending.value?.threads ?? previous;
    const values = new Map<string, DesktopThread>();
    for (const thread of page.threads) values.set(thread.id, thread);
    const incoming = [...values.values()];
    // 只使用本次确认的目录行。为保持位置而保留的旧行、其他 GET 页和导航书签不能证明仍在等待。
    const confirmed = !scope.value.archived && page.capabilities?.readLive !== false && live !== false
      ? new Map<string, CatalogStatus>() : undefined;
    if (confirmed) {
      for (const thread of incoming) {
        const state = catalogStatus(thread);
        if (state) confirmed.set(thread.id, state);
      }
    }
    statuses.value = confirmed;
    // GET 只刷新首页。真正翻过页后才保留后续内容和游标，未翻页时完全替换旧首页。
    if (!options.events() && !append && paged && page.nextCursor) {
      incoming.push(...previousOrder.filter(thread => !values.has(thread.id)));
    } else {
      // 只延迟可见顺序，补页和重试必须接在最新结果之后。
      nextCursor.value = page.nextCursor;
      paged = append && !options.events();
    }
    // GET 只返回追加页，事件流返回扩大的完整窗口。先得到真正应用更新时的顺序。
    const ordered = append && !options.events()
      ? [...new Map([...previousOrder, ...incoming].map(thread => [thread.id, thread])).values()]
      : incoming;
    pending.value = deferredOrder(ordered, append);
    if (pending.value) {
      const visible = previous.map(thread => values.get(thread.id) ?? thread);
      if (append) {
        const known = new Set(previous.map(thread => thread.id));
        visible.push(...incoming.filter(thread => !known.has(thread.id)));
      }
      threads.value = visible;
    } else {
      threads.value = ordered;
    }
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
        if (baseline && value.epoch === baseline.epoch && value.revision < baseline.revision) return;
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
      // 补页明确失败后服务端会结束流，取消该窗口的自动重连，等待用户重试。
      if (expanding) stop();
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
      // 补页不再请求项目元数据，沿用本轮首页确认的读取能力。
      if (reset) getReadLive = metadata?.capabilities?.readLive !== false && page.capabilities?.readLive !== false;
      accept(page, !reset, getReadLive);
      if (metadata) options.metadata(metadata.projects, metadata.capabilities);
    } catch (failure) {
      if (!current.signal.aborted && controller === current) {
        if (!reset && nextCursor.value && failure instanceof ApiError
          && failure.status === 400 && failure.message === invalidCatalogCursorMessage) {
          nextCursor.value = null;
          paged = false;
          retryFromStart.value = true;
        }
        fail(failure);
      }
    }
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
    if (!reorder && error.value && !retryFromStart.value) return;
    clearTimeout(debounce);
    if (offline && !reorder && !stream && !controller) {
      error.value = offlineMessage;
      return;
    }
    if (options.events()) {
      subscribe(expanding);
    } else if (!controller) await load(true);
  }
  function updateCatalogThread(thread: Pick<DesktopThread, 'id'> & Partial<DesktopThread>) {
    function merge(entries: DesktopThread[]) {
      const index = entries.findIndex(entry => entry.id === thread.id);
      if (index < 0) return;
      const current = entries[index]!;
      const updated = { ...current, ...thread };
      const rows = entries.slice();
      rows[index] = updated;
      return { rows, pinChanged: (current.pinnedIndex ?? null) !== (updated.pinnedIndex ?? null) };
    }
    const visible = merge(threads.value);
    const ordered = pending.value ? merge(pending.value.threads) : visible;
    if (ordered?.pinChanged) pending.value = deferredOrder(ordered.rows);
    else if (ordered && pending.value) pending.value = { ...pending.value, threads: ordered.rows };
    if (visible) threads.value = visible.rows;
  }
  function removeCatalogThread(id: string) {
    // 断线后的同版本续订沿用快照，不能恢复已移除聊天的待处理标记。
    const confirmed = statuses.value ?? baseline?.statuses;
    if (confirmed?.has(id)) {
      const remaining = new Map(confirmed);
      remaining.delete(id);
      if (baseline) baseline.statuses = remaining;
      if (statuses.value) statuses.value = remaining;
    }
    threads.value = threads.value.filter(thread => thread.id !== id);
    if (pending.value) pending.value = { ...pending.value, threads: pending.value.threads.filter(thread => thread.id !== id) };
  }
  async function markThreadRead(thread: DesktopThread) {
    const result = await request<{ threadId: string; read: boolean }>(threadUrl(thread.id, 'manage') + '?action=read', { method: 'POST', body: JSON.stringify({ read: true }) });
    if (!disposed && options.authenticated() && result.threadId === thread.id && result.read) updateCatalogThread({ id: thread.id, isUnread: false });
  }
  function reset() {
    stop(); clearTimeout(debounce); baseline = undefined; limit = 50; expanding = false; initialized = false;
    paged = false;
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
    if (wasAuthenticated && events !== previousEvents) {
      stop(); baseline = undefined; initialized = false; nextCursor.value = null;
      expanding = false; paged = false; retryFromStart.value = true;
    }
    if (!authenticated) { reset(); threads.value = []; return; }
    if (!enabled()) stop();
    else void refresh();
  });
  function visibility(event: Event) {
    if (event.type === 'online') {
      offline = false;
      if (error.value === offlineMessage) error.value = retryFromStart.value ? reconnectMessage : '加载更早聊天已中断，请重试。';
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
    refresh, load, applyPending, visiblePinIndex, updateCatalogThread, removeCatalogThread, markThreadRead,
    bookmark(): CatalogBookmark {
      return { threads: threads.value, nextCursor: nextCursor.value, position: position.value, limit, paged, pending: pending.value };
    },
    setBrowsing(value: boolean) { browsing = value; }, reset };
}
