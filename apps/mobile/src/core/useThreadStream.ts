import { onScopeDispose, ref, toRaw, watch } from 'vue';
import { ApiError, request, threadUrl } from '../api.ts';
import type { QueueSnapshot, StreamSnapshot, StreamUpdate, ThreadItem, Turn } from '../types';
import type { InteractionAuthority } from '../features/conversation/interactions';
import { desktopEvents } from '../desktopEvents.ts';

export class StreamBaselineError extends Error {}

type StreamEntry = Turn | ThreadItem;
const positionsByList = new WeakMap<StreamEntry[], Map<string, number>>();

function buildPositions(entries: StreamEntry[]) {
  const positions = new Map<string, number>();
  entries.forEach((entry, index) => positions.set(entry.id, index));
  return positions;
}

function indexEntries(entries: StreamEntry[]) {
  let positions = positionsByList.get(entries);
  if (!positions) {
    positions = buildPositions(entries);
    positionsByList.set(entries, positions);
  }
  return positions;
}

export function findStreamEntry<T extends StreamEntry>(entries: T[], id: string) {
  // 恢复读处只借用紧凑增量已有的索引。未建表或同 ID 有多个条目时仍取首个匹配项。
  const positions = positionsByList.get(toRaw(entries));
  if (positions?.size !== entries.length) return entries.find(entry => entry.id === id);
  const index = positions.get(id);
  return index === undefined ? undefined : entries[index];
}

function appendText(item: ThreadItem | undefined, offset: number, text: string): ThreadItem {
  const deferred = item?.deferredText;
  const length = deferred ? deferred.length + deferred.tail.length : item?.text?.length;
  if (item?.type !== 'agentMessage' || length !== offset) throw new StreamBaselineError('消息已变化，正在重新同步…');
  return deferred ? { ...item, deferredText: { ...deferred, tail: deferred.tail + text } } : { ...item, text: item.text + text };
}

export function mergeStreamUpdate(turns: Turn[], update: StreamUpdate): Turn[] {
  if (!update.turns) {
    if (!update.updates?.length && !update.textAppends?.length) return turns;
    const source = toRaw(turns);
    const positions = indexEntries(source);
    const result = source.slice();
    const changed = new Set<number>();
    function updateItem(turnId: string, itemId: string, replace: (item: ThreadItem) => ThreadItem) {
      const position = positions.get(turnId);
      const turn = position === undefined ? undefined : result[position];
      if (!turn || position === undefined) throw new StreamBaselineError('消息已变化，正在重新同步…');
      const items = toRaw(turn.items);
      const indexes = indexEntries(items);
      const index = indexes.get(itemId);
      if (index === undefined) {
        throw new StreamBaselineError('消息已变化，正在重新同步…');
      }
      if (!changed.has(position)) {
        result[position] = { ...turn, items: items.slice() };
        positionsByList.set(result[position]!.items, indexes);
        changed.add(position);
      }
      result[position]!.items[index] = replace(items[index]!);
    }
    for (const { turnId, item } of update.updates || []) updateItem(turnId, item.id, () => item);
    for (const append of update.textAppends || []) updateItem(append.turnId, append.itemId, item => appendText(item, append.offset, append.text));
    positionsByList.set(result, positions);
    return result;
  }
  const source = toRaw(turns);
  const originalPositions = positionsByList.get(source);
  let turnPositions = originalPositions ?? buildPositions(source);
  let result = turns;
  if (turnPositions.size !== result.length) {
    // 重复编号仍保留第一次出现的位置和最后一份内容。
    result = Array.from(turnPositions.values(), index => turns[index]!);
    turnPositions = buildPositions(result);
  }
  // 只有交互或文件计数变化时，保留轮次数组，避免触发正文重算。
  function writeTurn(index: number, turn: Turn) {
    if (result === turns) result = turns.slice();
    result[index] = turn;
  }
  const changes = new Map<string, Map<string, ThreadItem>>();
  function changesFor(turnId: string) {
    let items = changes.get(turnId);
    if (!items) {
      items = new Map();
      changes.set(turnId, items);
    }
    return items;
  }
  for (const { turnId, item } of update.updates || []) changesFor(turnId).set(item.id, item);
  for (const append of update.textAppends || []) {
    const items = changesFor(append.turnId);
    const index = turnPositions.get(append.turnId);
    const turn = index === undefined ? undefined : result[index];
    let base = items.get(append.itemId);
    if (!base && turn) {
      // 只为需要读取旧正文的轮次建索引，后续合并窗口顺序时复用。
      indexEntries(toRaw(turn.items));
      base = findStreamEntry(turn.items, append.itemId);
    }
    items.set(append.itemId, appendText(base, append.offset, append.text));
  }
  for (const { itemOrder, ...meta } of update.turns) {
    const turnIndex = turnPositions.get(meta.id) ?? result.length;
    const current = result[turnIndex];
    const sameMeta = current && Object.entries(meta).every(([key, value]) => current[key as keyof Turn] === value);
    const replacements = changes.get(meta.id);
    const previous = current?.items ?? [];
    const positions = positionsByList.get(toRaw(previous));
    // 轮次结束可能同时带来最后一段正文。顺序对齐后只替换窗口内的条目，保留已读前缀。
    if (current && itemOrder.length) {
      const start = current.items.length - itemOrder.length;
      if (positions?.size === current.items.length && (start === 0 || (meta.itemsPartial && start > 0))
        && itemOrder.every((id, index) => positions.get(id) === start + index)) {
        let items = current.items;
        for (const item of replacements?.values() ?? []) {
          const index = positions.get(item.id);
          if (index === undefined || index < start || items[index] === item) continue;
          if (items === current.items) {
            items = items.slice();
            positionsByList.set(items, positions);
          }
          items[index] = item;
        }
        if (!sameMeta || items !== current.items) writeTurn(turnIndex, { ...current, ...meta, items });
        continue;
      }
    }
    // 窗口换序或增删时，按新顺序找旧条目，同时确定已读前缀的结束位置。
    const indexes = positions ?? buildPositions(previous);
    const ordered: ThreadItem[] = [];
    let first = previous.length;
    for (const id of itemOrder) {
      const index = indexes.get(id);
      if (index !== undefined) first = Math.min(first, index);
      const item = replacements?.get(id) ?? (index === undefined ? undefined : previous[index]);
      if (item) ordered.push(item);
    }
    if (meta.itemsPartial && previous.length) {
      if (first === previous.length) throw new StreamBaselineError('消息已变化，正在重新同步…');
      // 重复编号取最后一份内容，但前缀仍截止于首次出现的位置。
      if (indexes.size !== previous.length) {
        const incomingIds = new Set(itemOrder);
        first = previous.findIndex(item => incomingIds.has(item.id));
      }
      if (first > 0) ordered.unshift(...previous.slice(0, first));
    }
    // 未变化的轮次保留引用，避免流式输出使已完成的正文与执行分组重新计算。
    if (sameMeta && ordered.length === current.items.length && ordered.every((item, index) => item === current.items[index])) continue;
    if (!current) {
      // 新轮才复制位置表，不能把新增位置写回旧快照。
      if (turnPositions === originalPositions) turnPositions = new Map(originalPositions);
      turnPositions.set(meta.id, turnIndex);
    }
    writeTurn(turnIndex, { ...current, ...meta, items: ordered });
  }
  positionsByList.set(toRaw(result), turnPositions);
  return result;
}

export function useThreadStream(options: {
  threadId: () => string;
  authenticated: () => boolean;
  active?: () => boolean;
  snapshot: (snapshot: StreamSnapshot, initial: boolean) => void;
  update: (update: StreamUpdate) => void;
  queue?: (queue: QueueSnapshot | null, threadId: string) => void;
  queueError?: (message: string | null, threadId: string) => void;
  expired: () => void;
}) {
  const status = ref<'connecting' | 'checking' | 'connected' | 'disconnected' | 'history'>('connecting');
  const showDisconnect = ref(false);
  const interactionAuthority = ref<InteractionAuthority>(false);
  const loading = ref(false);
  const error = ref('');
  let stream: ReturnType<typeof desktopEvents> | undefined;
  let sessionCheck: AbortController | undefined;
  let lastActivity = Date.now();
  let recoveryAttempts = 0;
  let checkpoint: string | undefined;
  let requestScope: true | 'async' = true;
  let interactionCheckpoint: string | undefined;
  let returnedFromBackground = false;
  // 桌面每 15 秒发送心跳，留三个周期确认静默断流。
  const quietTimeout = 45_000;
  const retrying = () => stream && 'retrying' in stream && stream.retrying;

  function cancelSessionCheck() {
    const pending = sessionCheck;
    sessionCheck = undefined;
    pending?.abort();
  }

  function close() {
    stream?.close();
    stream = undefined;
    interactionAuthority.value = false;
    cancelSessionCheck();
  }

  async function checkSession(reconnect: boolean) {
    if (!options.authenticated()) return;
    if (sessionCheck) {
      if (!reconnect) return;
      cancelSessionCheck();
    }
    const controller = new AbortController();
    sessionCheck = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      await request('/api/session', { signal: controller.signal });
      if (sessionCheck === controller && !controller.signal.aborted && reconnect) connect();
    } catch (failure) {
      if (sessionCheck !== controller) return;
      if (controller.signal.aborted) {
        status.value = 'disconnected';
        error.value = '连接超时，正在重试…';
        return;
      }
      if (failure instanceof ApiError && failure.status === 401) {
        close();
        loading.value = false;
        options.expired();
      } else {
        status.value = 'disconnected';
        error.value = (failure as Error).message;
      }
    } finally {
      clearTimeout(timeout);
      if (sessionCheck === controller) sessionCheck = undefined;
    }
  }

  function connect(phase: 'connecting' | 'checking' = 'connecting') {
    close();
    if (document.hidden || options.active?.() === false || !options.authenticated() || !options.threadId()) return;
    const threadId = options.threadId();
    let initial = true;
    const url = checkpoint
      ? '/api/events?scope=thread&items=1&parts=1&threadId=' + encodeURIComponent(threadId) + '&checkpoint=' + encodeURIComponent(checkpoint)
      : threadUrl(threadId, 'events') + '?textAppends=1&compactTextAppends=1&resume=1&items=1&parts=1';
    const current = desktopEvents(url);
    stream = current;
    lastActivity = Date.now();
    status.value = phase;
    error.value = '';
    const relevant = () => stream === current && options.threadId() === threadId;
    const received = (connection: string, syncError?: string | null) => {
      if (connection === 'live') {
        cancelSessionCheck();
        recoveryAttempts = 0;
      }
      lastActivity = Date.now();
      loading.value = false;
      if (connection === 'live' || syncError === null) {
        status.value = connection === 'live' ? 'connected' : 'history';
        error.value = '';
      } else if (syncError !== undefined) {
        status.value = 'disconnected';
        error.value = syncError;
      } else if (status.value !== 'disconnected') {
        // 旧桌面不传 syncError，历史快照不能抹掉刚收到的断线事实。
        status.value = 'history';
      }
    };
    current.addEventListener('snapshot', (event) => {
      if (!relevant()) return;
      const snapshot = JSON.parse((event as MessageEvent).data) as StreamSnapshot;
      received(snapshot.connection, snapshot.syncError);
      options.snapshot(snapshot, initial);
      requestScope = snapshot.syncMode === 'desktop-poll' ? 'async' : true;
      const currentList = snapshot.connection === 'live' && !snapshot.syncError
        && snapshot.thread?.id === threadId && Array.isArray(snapshot.interactions);
      interactionAuthority.value = currentList ? requestScope : false;
      checkpoint = snapshot.checkpoint;
      interactionCheckpoint = interactionAuthority.value ? checkpoint : undefined;
      initial = false;
    });
    current.addEventListener('ready', event => {
      if (!relevant()) return;
      const value = JSON.parse((event as MessageEvent).data) as Pick<StreamSnapshot, 'connection' | 'checkpoint' | 'syncError'>;
      if (!checkpoint || (interactionCheckpoint && !interactionAuthority.value && value.connection === 'live' && value.checkpoint !== interactionCheckpoint)) {
        checkpoint = undefined;
        interactionCheckpoint = undefined;
        connect();
        return;
      }
      // 同一检查点包含当前请求列表；正文增量和会话连通本身不能确认旧卡。
      const sameList = !!interactionAuthority.value || (interactionCheckpoint !== undefined && value.checkpoint === interactionCheckpoint);
      interactionAuthority.value = value.connection === 'live' && !value.syncError && sameList ? requestScope : false;
      checkpoint = value.checkpoint;
      if (interactionAuthority.value) interactionCheckpoint = checkpoint;
      received(value.connection, value.syncError);
      initial = false;
    });
    current.addEventListener('update', (event) => {
      if (!relevant()) return;
      const update = JSON.parse((event as MessageEvent).data) as StreamUpdate;
      try {
        options.update(update);
        if (update.turns && update.interactions !== undefined) {
          const currentList = update.connection === 'live' && update.thread.id === threadId && Array.isArray(update.interactions);
          interactionAuthority.value = currentList ? requestScope : false;
          interactionCheckpoint = currentList ? update.checkpoint : undefined;
        } else if (update.checkpoint && interactionAuthority.value) {
          interactionCheckpoint = update.checkpoint;
        }
        if (update.checkpoint) checkpoint = update.checkpoint;
        received(update.connection);
      } catch (failure) {
        if (!(failure instanceof StreamBaselineError)) throw failure;
        // Stop accepting patches until a fresh snapshot establishes the baseline.
        close();
        status.value = 'connecting';
        error.value = failure.message;
        checkpoint = undefined;
        connect();
      }
    });
    current.addEventListener('desktop-error', (event) => {
      if (!relevant()) return;
      lastActivity = Date.now();
      loading.value = false;
      status.value = 'disconnected';
      error.value = JSON.parse((event as MessageEvent).data).message;
    });
    current.addEventListener('queue', (event) => {
      if (!relevant()) return;
      lastActivity = Date.now();
      options.queue?.(JSON.parse((event as MessageEvent).data) as QueueSnapshot | null, threadId);
    });
    current.addEventListener('queue-error', (event) => {
      if (!relevant()) return;
      lastActivity = Date.now();
      options.queueError?.(JSON.parse((event as MessageEvent).data).message, threadId);
    });
    current.addEventListener('heartbeat', () => { if (relevant()) lastActivity = Date.now(); });
    current.onerror = () => {
      if (!relevant()) return;
      loading.value = false;
      status.value = 'disconnected';
      if (document.hidden) close();
      else void checkSession(false);
    };
  }

  function resume(event?: Event) {
    if (options.active?.() === false) { close(); return; }
    if (document.hidden) {
      returnedFromBackground = true;
      if (retrying()) close();
      else cancelSessionCheck();
      return;
    }
    const returning = returnedFromBackground;
    returnedFromBackground = false;
    // 15 秒只判断已建立的流。回前台时不要打断仍在等待首帧的请求。
    const silence = Date.now() - lastActivity;
    if (stream && event && event.type !== 'click') {
      if (retrying()) return;
      if ((status.value === 'checking' || status.value === 'connecting') && silence < quietTimeout) return;
    }
    if (checkpoint && returning) {
      recoveryAttempts = 0;
      connect(stream && silence < 15_000 && status.value === 'connected' ? 'checking' : 'connecting');
      return;
    }
    // 回前台时已有一个心跳周期没收到数据就补快照，避免等满静默断流时限。
    const silenceLimit = event?.type === 'visibilitychange' || event?.type === 'pageshow' ? 15_000 : quietTimeout;
    if (!stream || status.value === 'disconnected' || silence >= silenceLimit) {
      recoveryAttempts = 0;
      connect();
    }
  }

  // 浏览器未报告断线时，连续三个心跳周期无响应也重新拉取快照。
  const watchdog = setInterval(() => {
    if (document.hidden || options.active?.() === false || !options.authenticated() || !options.threadId() || sessionCheck || retrying()) return;
    if (status.value === 'disconnected') {
      // 中转心跳不代表 core 订阅仍在工作；有限补订阅，持续失败保留错误供手动重试。
      if (recoveryAttempts >= 3) return;
      recoveryAttempts++;
    } else {
      if (Date.now() - lastActivity < quietTimeout) return;
      status.value = 'disconnected';
      error.value = '连接已中断，正在重新同步…';
    }
    if (checkpoint) connect();
    else void checkSession(true);
  }, 5_000);

  watch(status, (value, _, onCleanup) => {
    if (value !== 'connected') interactionAuthority.value = false;
    showDisconnect.value = false;
    if (value === 'disconnected') {
      // 写操作立即停用。给自动重连一次恢复机会，避免短暂切网时反复显示断线横幅。
      const timer = setTimeout(() => { showDisconnect.value = true; }, 1_500);
      onCleanup(() => clearTimeout(timer));
    }
    if (value === 'checking') {
      const timer = setTimeout(() => { status.value = 'connecting'; }, 1_500);
      onCleanup(() => clearTimeout(timer));
    }
  }, { flush: 'sync' });
  watch([options.threadId, options.authenticated], ([threadId, authenticated]) => {
    recoveryAttempts = 0;
    checkpoint = undefined;
    requestScope = true;
    interactionCheckpoint = undefined;
    returnedFromBackground = false;
    loading.value = !!threadId && authenticated;
    connect();
  }, { immediate: true });
  if (options.active) watch(options.active, active => {
    if (!active) { close(); loading.value = false; }
    else resume();
  });
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  onScopeDispose(() => {
    close();
    clearInterval(watchdog);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('pageshow', resume);
    window.removeEventListener('focus', resume);
  });
  return { status, showDisconnect, loading, error, resume, interactionAuthority };
}
