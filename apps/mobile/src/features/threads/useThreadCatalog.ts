import { computed, onScopeDispose, ref, watch } from 'vue';
import { ApiError, request, threadUrl } from '../../api.ts';
import { desktopEvents } from '../../desktopEvents.ts';
import type { DesktopThread, Project } from '../../types';

export function threadActive(thread: DesktopThread) {
  return typeof thread.status === 'object' ? thread.status?.type === 'active' : thread.status === 'active';
}

export function timestampMs(value = 0) {
  return value > 1e12 ? value : value * 1000;
}

export function recentThreads(threads: DesktopThread[], limit: number) {
  return [...threads].sort((a, b) => timestampMs(b.updatedAt) - timestampMs(a.updatedAt)).slice(0, limit);
}

export const projectPreviewCount = 3;
type ThreadPage = { threads: DesktopThread[]; nextCursor: string | null };

function projectPreviews(threads: DesktopThread[], limit: number) {
  const groups = new Map<string, DesktopThread[]>();
  for (const thread of threads) {
    if (!thread.projectId) continue;
    const rows = groups.get(thread.projectId);
    if (rows) rows.push(thread);
    else groups.set(thread.projectId, [thread]);
  }
  for (const [id, rows] of groups) groups.set(id, recentThreads(rows, limit));
  return groups;
}

export function useThreadCatalog(options: { authenticated: () => boolean; expired: () => void; capabilities?: (value: Record<string, boolean>) => void; events?: () => boolean; previewCount?: number }) {
  const previewCount = options.previewCount ?? projectPreviewCount;
  const threads = ref<DesktopThread[]>([]);
  const projects = ref<Project[]>([]);
  const projectHistory = ref<DesktopThread[]>([]);
  const previewCursor = ref<string | null>();
  const hasMoreProjectHistory = computed(() => !!previewCursor.value);
  const knownThreads = computed(() => {
    const recent = new Set(threads.value.map(thread => thread.id));
    return [...threads.value, ...projectHistory.value.filter(thread => !recent.has(thread.id))];
  });
  const latestByProject = computed(() => projectPreviews(knownThreads.value, previewCount));
  const loadingThreads = ref(false);
  const loadingProjects = ref(false);
  const loadingProjectHistory = ref(false);
  const projectHistoryError = ref(false);
  const error = ref('');
  let threadRequest: Promise<void> | undefined;
  let projectRequest: Promise<void> | undefined;
  let threadController: AbortController | undefined;
  let projectController: AbortController | undefined;
  let historyController: AbortController | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let supportsEvents = false;
  let catalogStream: ReturnType<typeof desktopEvents> | undefined;
  let catalogCheck: AbortController | undefined;
  let baseline: { epoch: string; revision: number } | undefined;
  let windowLimit = 50;

  function closeCatalog() {
    catalogCheck?.abort();
    catalogCheck = undefined;
    catalogStream?.close();
    catalogStream = undefined;
  }

  function receiveThreads(result: ThreadPage) {
    const previous = threads.value;
    threads.value = result.threads;
    if (!result.nextCursor) {
      historyController?.abort();
      projectHistory.value = [];
      previewCursor.value = null;
    } else if (previewCursor.value === undefined) {
      previewCursor.value = result.nextCursor;
    } else {
      rememberProjectHistory(previous.filter(thread => thread.projectId));
    }
  }

  function subscribeCatalog() {
    if (catalogStream || !supportsEvents || disposed || document.hidden || !options.authenticated()) return;
    clearTimeout(refreshTimer);
    const current = desktopEvents(() => '/api/events?scope=catalog&parts=1' + (windowLimit > 50 ? '&window=recent&limit=' + windowLimit : '') + (baseline ? '&epoch=' + encodeURIComponent(baseline.epoch) + '&revision=' + baseline.revision : ''));
    catalogStream = current;
    current.addEventListener('scope', event => {
      if (catalogStream !== current || disposed || !options.authenticated()) return;
      const value = JSON.parse((event as MessageEvent).data) as {
        scope: string; epoch: string; revision: number; mode: string;
        data?: ThreadPage & { projects: Project[]; capabilities: Record<string, boolean> };
      };
      if (value.scope !== 'catalog') return;
      catalogCheck?.abort();
      catalogCheck = undefined;
      if (value.mode === 'snapshot' && value.data) {
        // 推送建立基线后，取消更早的 GET，防止迟到旧结果覆盖实时状态。
        cancelRequests();
        threads.value = value.data.threads;
        projectHistory.value = [];
        previewCursor.value = value.data.nextCursor;
        projects.value = value.data.projects;
        options.capabilities?.(value.data.capabilities);
      } else if (!baseline || baseline.epoch !== value.epoch || baseline.revision !== value.revision) {
        baseline = undefined;
        closeCatalog();
        subscribeCatalog();
        return;
      }
      baseline = { epoch: value.epoch, revision: value.revision };
      error.value = '';
    });
    current.addEventListener('scope-error', event => {
      if (catalogStream !== current) return;
      error.value = JSON.parse((event as MessageEvent).data).message;
      loadingProjectHistory.value = false;
      loadingThreads.value = false;
      loadingProjects.value = false;
    });
    current.onerror = () => {
      if (catalogStream !== current) return;
      error.value = '目录连接已中断，正在恢复…';
      if (catalogCheck) return;
      const controller = new AbortController();
      catalogCheck = controller;
      // 鉴权仍沿既有请求入口；数据恢复交给当前订阅，不能并行启动第二条流。
      void request<{ capabilities?: Record<string, boolean> }>('/api/session', { signal: controller.signal, timeoutMs: 10_000 }).then(session => {
        if (controller.signal.aborted || catalogStream !== current || session.capabilities?.catalogEvents !== false) return;
        closeCatalog();
        supportsEvents = false;
        baseline = undefined;
        options.capabilities?.(session.capabilities);
        void refresh();
      }).catch(failure => {
        if (!controller.signal.aborted && catalogStream === current && failure instanceof ApiError && failure.status === 401) options.expired();
      }).finally(() => { if (catalogCheck === controller) catalogCheck = undefined; });
    };
  }

  function cancelRequests() {
    threadController?.abort();
    projectController?.abort();
    historyController?.abort();
    threadController = undefined;
    projectController = undefined;
    historyController = undefined;
    threadRequest = undefined;
    projectRequest = undefined;
    loadingThreads.value = false;
    loadingProjects.value = false;
    loadingProjectHistory.value = false;
  }

  function fail(failure: unknown, controller: AbortController) {
    if (disposed || !options.authenticated() || (controller !== threadController && controller !== projectController)) return;
    if (failure instanceof ApiError && failure.status === 401) options.expired();
    else error.value = controller.signal.aborted ? '刷新超时，请检查网络后重试。' : (failure as Error).message;
  }

  function loadProjects() {
    if (projectRequest) return projectRequest;
    if (!options.authenticated() || disposed) return Promise.resolve();
    loadingProjects.value = true;
    const controller = new AbortController();
    projectController = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    projectRequest = request<{ projects: Project[]; capabilities?: Record<string, boolean> }>('/api/projects', { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted && !disposed && options.authenticated()) {
        projects.value = result.projects;
        if (result.capabilities) options.capabilities?.(result.capabilities);
        supportsEvents = result.capabilities?.catalogEvents === true;
      } })
      .catch((failure) => fail(failure, controller))
      .finally(() => {
        clearTimeout(timeout);
        if (projectController === controller) { projectRequest = undefined; projectController = undefined; loadingProjects.value = false; }
      });
    return projectRequest;
  }

  function rememberProjectHistory(entries: DesktopThread[]) {
    const known = new Map(projectHistory.value.map(thread => [thread.id, thread]));
    for (const thread of entries) known.set(thread.id, thread);
    for (const thread of threads.value) known.delete(thread.id);
    projectHistory.value = Array.from(projectPreviews([...known.values()], previewCount).values()).flat();
  }

  function updateCatalogThread(thread: Pick<DesktopThread, 'id'> & Partial<DesktopThread>) {
    const current = threads.value.find(entry => entry.id === thread.id);
    if (current) Object.assign(current, thread);
    const historical = projectHistory.value.find(entry => entry.id === thread.id);
    if (historical) Object.assign(historical, thread);
  }

  async function markThreadRead(thread: DesktopThread) {
    const result = await request<{ threadId: string; read: boolean }>(threadUrl(thread.id, 'manage') + '?action=read', {
      method: 'POST', body: JSON.stringify({ read: true }),
    });
    if (!disposed && options.authenticated() && result.threadId === thread.id && result.read) updateCatalogThread({ id: thread.id, isUnread: false });
  }

  function removeCatalogThread(id: string) {
    cancelRequests();
    threads.value = threads.value.filter(thread => thread.id !== id);
    projectHistory.value = projectHistory.value.filter(thread => thread.id !== id);
  }

  function loadThreads(): Promise<void> {
    if (threadRequest) return threadRequest;
    if (!options.authenticated() || disposed) return Promise.resolve();
    loadingThreads.value = true;
    const controller = new AbortController();
    threadController = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    threadRequest = request<ThreadPage>('/api/threads', { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted || disposed || !options.authenticated()) return;
        receiveThreads(result);
      }).catch((failure) => fail(failure, controller))
      .finally(() => {
        clearTimeout(timeout);
        if (threadController === controller) { threadRequest = undefined; threadController = undefined; loadingThreads.value = false; }
      });
    return threadRequest;
  }

  async function loadProjectHistory() {
    const cursor = previewCursor.value;
    if (!cursor || historyController || projectHistoryError.value || document.hidden || !options.authenticated() || disposed) return;
    if (supportsEvents) {
      if (loadingProjectHistory.value) return;
      windowLimit += 50;
      baseline = undefined;
      loadingProjectHistory.value = true;
      closeCatalog();
      subscribeCatalog();
      return;
    }
    const controller = new AbortController();
    historyController = controller;
    loadingProjectHistory.value = true;
    try {
      const page = await request<ThreadPage>('/api/threads?cursor=' + encodeURIComponent(cursor), { signal: controller.signal, timeoutMs: 15_000 });
      if (controller.signal.aborted) return;
      rememberProjectHistory(page.threads);
      previewCursor.value = page.nextCursor;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) options.expired();
      else projectHistoryError.value = true;
    } finally {
      if (historyController === controller) {
        historyController = undefined;
        loadingProjectHistory.value = false;
      }
    }
  }

  async function refresh(reconnect = false) {
    if (document.hidden || !options.authenticated() || disposed) return;
    error.value = '';
    if (options.events?.()) supportsEvents = true;
    if (supportsEvents) {
      if (reconnect) { baseline = undefined; closeCatalog(); }
      subscribeCatalog();
      return;
    }
    await Promise.all([loadProjects(), loadThreads()]);
    clearTimeout(refreshTimer);
    if (!disposed && options.authenticated() && !document.hidden) {
      if (supportsEvents) subscribeCatalog();
      else refreshTimer = setTimeout(resume, 2_000);
    }
  }
  function resume(event?: Event) {
    if (document.hidden) { clearTimeout(refreshTimer); cancelRequests(); closeCatalog(); }
    else {
      if (event?.type === 'online') projectHistoryError.value = false;
      void refresh();
    }
  }
  watch(options.authenticated, (authenticated) => {
    if (authenticated) return;
    clearTimeout(refreshTimer);
    closeCatalog();
    supportsEvents = false;
    baseline = undefined;
    windowLimit = 50;
    cancelRequests();
    threads.value = [];
    projects.value = [];
    projectHistory.value = [];
    previewCursor.value = undefined;
    projectHistoryError.value = false;
    error.value = '';
  }, { flush: 'sync' });
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  onScopeDispose(() => {
    disposed = true;
    closeCatalog();
    cancelRequests();
    clearTimeout(refreshTimer);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('focus', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('pageshow', resume);
  });
  return {
    threads, projects, knownThreads, latestByProject, loadingThreads, loadingProjects, error, loadThreads, refresh,
    hasMoreProjectHistory, loadingProjectHistory, projectHistoryError, loadProjectHistory, updateCatalogThread, removeCatalogThread, markThreadRead,
  };
}
