<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { ArrowLeft, ArrowRight, Loading, Refresh, Search } from '@element-plus/icons-vue';
import { ApiError, request, threadUrl } from '../../api';
import type { UsageMetrics, UsageOverview, UsagePeriod, UsageThread, UsageThreads } from './usage';

const props = defineProps<{ visible: boolean; paused?: boolean; initialThreadId?: string; initialTitle?: string; returnToChat?: boolean; embedded?: boolean; request?: typeof request }>();
const emit = defineEmits<{ back: []; expired: [] }>();
const readUsage = props.request || request;
type Tab = 'overview' | 'threads';
type FilterFailure = { filter: string; message: string };
type RefreshFailure = { message: string; manual: boolean };
const tab = ref<Tab>('overview');
const period = ref<UsagePeriod>('7d');
const selectedDate = ref('');
const timestampFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const timeZone = timestampFormat.resolvedOptions().timeZone;
const threadId = ref('');
const threadTitle = ref('');
const data = shallowRef<UsageOverview | null>(null);
const entries = shallowRef<UsageThread[]>([]);
const listData = shallowRef<UsageThreads | null>(null);
const nextCursor = computed(() => listData.value?.nextCursor ?? null);
const listHasUpdates = ref(false);
const overviewLoading = ref<'reading' | 'checking'>();
const listRequest = shallowRef<{ controller: AbortController; filter: string; checking: boolean }>();
const listLoading = computed(() => !!listRequest.value);
const error = ref('');
const filterFailure = shallowRef<FilterFailure>();
const refreshFailure = shallowRef<RefreshFailure>();
const pageError = ref('');
const search = ref('');
const searchTerm = computed(() => search.value.trim());
const searchPending = ref(false);
const searchInput = ref<HTMLInputElement>();
const refreshButton = ref<HTMLButtonElement>();
const backButton = ref<HTMLButtonElement>();
const threadsTab = ref<HTMLButtonElement>();
const retryButton = ref<HTMLButtonElement>();
const scroller = ref<HTMLElement>();
const chartScroller = ref<HTMLElement>();
let controller: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
const hasMultiplePages = ref(false);
// 保存结果实际所属的筛选，失败或切换期间不会把旧数字标成新范围。
const listFilter = ref('');

type ViewState = {
  period: UsagePeriod; selectedDate: string; search: string; tab: Tab;
  scrollTop: number; chartLeft: number;
  data: UsageOverview | null; entries: UsageThread[]; listData: UsageThreads | null;
  hasMultiplePages: boolean; listFilter: string; listHasUpdates: boolean;
  filterFailure?: FilterFailure; refreshFailure?: RefreshFailure; pageError: string; error: string;
};
const savedGlobal = shallowRef<ViewState>();
const sessions = new Map<string, ViewState & { threadId: string; threadTitle: string; parent?: ViewState }>();
let entryScope: string | undefined;
const hasParent = computed(() => !!threadId.value && !!savedGlobal.value);
const backLabel = computed(() => hasParent.value ? savedGlobal.value?.tab === 'threads' ? '返回用量对话列表' : '返回用量概览' : props.returnToChat ? '返回原对话' : '返回项目与聊天');
defineExpose({ back, hasParent });

function captureView(): ViewState {
  return {
    period: period.value, selectedDate: selectedDate.value, search: search.value, tab: tab.value,
    scrollTop: scroller.value?.scrollTop || 0, chartLeft: chartScroller.value?.scrollLeft || 0,
    data: data.value, entries: entries.value, listData: listData.value,
    hasMultiplePages: hasMultiplePages.value, listFilter: listFilter.value, listHasUpdates: listHasUpdates.value,
    filterFailure: filterFailure.value, refreshFailure: refreshFailure.value, pageError: pageError.value, error: error.value,
  };
}
function restoreScroll(saved?: ViewState) {
  if (scroller.value) scroller.value.scrollTop = saved?.scrollTop || 0;
  if (chartScroller.value) chartScroller.value.scrollLeft = saved?.chartLeft || 0;
}
function restoreView(saved: ViewState) {
  period.value = saved.period;
  selectedDate.value = saved.selectedDate;
  search.value = saved.search;
  tab.value = saved.tab;
  data.value = saved.data;
  entries.value = saved.entries;
  listData.value = saved.listData;
  hasMultiplePages.value = saved.hasMultiplePages;
  listFilter.value = saved.listFilter;
  listHasUpdates.value = saved.listHasUpdates;
  pageError.value = saved.pageError;
  error.value = saved.error;
  filterFailure.value = saved.filterFailure;
  refreshFailure.value = saved.refreshFailure;
}
function rememberSession() {
  if (entryScope !== undefined) sessions.set(entryScope, { ...captureView(), threadId: threadId.value, threadTitle: threadTitle.value, parent: savedGlobal.value });
}
function back() {
  if (!hasParent.value) return false;
  showAll();
  return true;
}
let numberFormat: Intl.NumberFormat | undefined;
const shareFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
let compactFormat: Intl.NumberFormat | undefined;
function integer(value: number | null | undefined) {
  if (value == null) return '未记录';
  numberFormat ??= new Intl.NumberFormat('zh-CN');
  return numberFormat.format(value);
}
function compact(value: number | null | undefined) {
  if (value == null) return '未记录';
  compactFormat ??= new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3, useGrouping: false });
  return compactFormat.format(value);
}
const timestamp = (value: string) => timestampFormat.format(new Date(value));
const dayLabel = (value: string) => `${Number(value.slice(5, 7))}/${Number(value.slice(8))}`;
const periodName = (value: UsagePeriod) => ({ today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部时间' })[value];
const periodLabel = computed(() => data.value?.date ? dayLabel(data.value.date) : periodName(data.value?.period || period.value));
const scopeLabel = computed(() => threadId.value ? (data.value?.scope.kind === 'thread' ? data.value.scope.title : threadTitle.value) || '未命名聊天' : props.embedded ? '本机已记录用量' : '当前电脑已记录用量');
const isList = computed(() => tab.value === 'threads');
const currentData = computed(() => isList.value ? listData.value : data.value);
const pending = computed(() => !!overviewLoading.value || listLoading.value);
const checkingUsage = computed(() => overviewLoading.value === 'checking' || !!listRequest.value?.checking);
const filterKey = computed(() => JSON.stringify([period.value, selectedDate.value, searchTerm.value]));
const stale = computed(() => isList.value ? !!listData.value && listFilter.value !== filterKey.value
  : !!data.value && (data.value.period !== period.value || (data.value.date || '') !== selectedDate.value));
const listLoaded = computed(() => !!listData.value && !stale.value && listData.value.status !== 'indexing');
const validCursor = computed(() => !!nextCursor.value && !stale.value && !listHasUpdates.value);
const canLoadMore = computed(() => validCursor.value && !listLoading.value);
// 同筛选自动核对首页时保留按钮名称与焦点，续页仍由 canLoadMore 拦截。
const checkingFirstPage = computed(() => listRequest.value?.checking && listRequest.value.filter === listFilter.value);
const moreLoading = computed(() => listLoading.value && !checkingFirstPage.value);
const listError = computed(() => {
  if (listFilter.value === filterKey.value) return refreshFailure.value?.message || '';
  return filterFailure.value?.filter === filterKey.value ? filterFailure.value.message : '';
});
const appendError = computed(() => stale.value ? '' : pageError.value);
const failure = computed(() => isList.value ? listError.value : error.value);
const days = computed(() => (data.value?.daily || []).map(({ date, metrics }) => {
  const { totalTokens, inputTokens, outputTokens } = metrics;
  const split = inputTokens != null && outputTokens != null && inputTokens + outputTokens === totalTokens;
  const outputPercent = split ? (totalTokens ? outputTokens / totalTokens * 100 : 0) : null;
  return { date, totalTokens, outputPercent };
}).sort((a, b) => a.date.localeCompare(b.date)));
const focusedDay = ref('');
const chartTabDate = computed(() => {
  // 焦点来自已渲染的图柱，移动时无需从首日重新查找。
  if (focusedDay.value) return focusedDay.value;
  const date = data.value?.date;
  return date && days.value.some(day => day.date === date) ? date : days.value[0]?.date;
});
const peakDay = computed(() => Math.max(1, ...days.value.map(day => day.totalTokens)));
const hasUnknownDays = computed(() => days.value.some(day => day.outputPercent == null));
const selectedMetrics = computed(() => data.value?.selected);
const detailRows = (metrics: UsageMetrics) => [
  ['总用量', metrics.totalTokens], ['输入', metrics.inputTokens], ['输出', metrics.outputTokens],
  ['缓存命中（输入内）', metrics.cachedInputTokens], ['缓存写入（输入内）', metrics.cacheWriteInputTokens], ['推理（输出内）', metrics.reasoningOutputTokens],
] as const;
const modelShare = (metrics: UsageMetrics) => data.value?.selected?.totalTokens ? metrics.totalTokens / data.value.selected.totalTokens * 100 : 0;
const modelShareLabel = (metrics: UsageMetrics) => shareFormat.format(modelShare(metrics)) + '%';
const moneyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
function money(value: number | null | undefined) {
  if (value == null) return '未记录';
  return moneyFormat.format(value);
}
const figures = computed(() => data.value?.figures);
const pricing = computed(() => data.value?.pricing);
const hours = computed(() => data.value?.hours?.length === 24 ? data.value.hours : []);
const hourTotal = computed(() => hours.value.reduce((sum, item) => sum + Math.max(0, item.tokens), 0));
const peakHour = computed(() => hours.value.reduce((best, item) => item.tokens > best.tokens ? item : best, hours.value[0]));
function hourHeight(tokens: number) {
  if (!peakHour.value || peakHour.value.tokens <= 0 || tokens <= 0) return '0px';
  return Math.max(2, tokens / peakHour.value.tokens * 96) + 'px';
}

function stop() {
  clearTimeout(timer);
  timer = undefined;
  generation++;
  controller?.abort();
  listRequest.value?.controller.abort();
  controller = undefined;
  listRequest.value = undefined;
  overviewLoading.value = undefined;
  searchPending.value = false;
}
function canLoad() { return props.visible && !props.paused && document.visibilityState !== 'hidden'; }
function schedule() {
  clearTimeout(timer);
  if (canLoad() && !searchPending.value) timer = setTimeout(() => void load(), currentData.value?.status === 'indexing' || currentData.value?.refreshing ? 1_000 : 10_000);
}
function query() {
  const params = new URLSearchParams({ period: period.value, timeZone });
  if (selectedDate.value) params.set('date', selectedDate.value);
  return params;
}
function refreshUsage() {
  if (!pending.value) return load(true);
}
function focusAfterRetry() {
  if (!retryButton.value || document.activeElement !== retryButton.value) return;
  const version = generation;
  void nextTick(() => {
    if (version === generation && canLoad() && document.activeElement === document.body) {
      refreshButton.value?.focus({ preventScroll: true });
    }
  });
}
async function load(manual = false) {
  if (!canLoad()) return;
  if (isList.value) { await loadThreads(false, !manual); return; }
  clearTimeout(timer);
  controller?.abort();
  const pendingRequest = new AbortController();
  controller = pendingRequest;
  const version = generation;
  overviewLoading.value = !manual && (error.value || (data.value && !stale.value)) ? 'checking' : 'reading';
  try {
    const url = threadId.value ? threadUrl(threadId.value, 'usage') : '/api/usage';
    const result = await readUsage<UsageOverview>(url + '?' + query(), { signal: pendingRequest.signal });
    if (pendingRequest.signal.aborted || generation !== version) return;
    const focusRemoved = focusedDay.value && !result.daily.some(day => day.date === focusedDay.value);
    if (focusRemoved) focusedDay.value = '';
    data.value = result;
    error.value = '';
    focusAfterRetry();
    if (focusRemoved) void nextTick(() => {
      if (!canLoad() || document.activeElement !== document.body) return;
      chartScroller.value?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus({ preventScroll: true });
    });
  } catch (failure) {
    if (!pendingRequest.signal.aborted && generation === version) {
      error.value = (failure as Error).message;
      if (failure instanceof ApiError && failure.status === 401) emit('expired');
    }
  } finally {
    if (controller === pendingRequest) { controller = undefined; overviewLoading.value = undefined; schedule(); }
  }
}
async function loadThreads(append = false, background = false) {
  if (!canLoad() || threadId.value || (append && !canLoadMore.value)) return;
  clearTimeout(timer);
  listRequest.value?.controller.abort();
  const pendingRequest = new AbortController();
  const version = generation;
  const key = filterKey.value;
  const sameFilter = listFilter.value === key;
  // 首次读取失败后也会定时重试，此时还没有匹配筛选的列表。
  const checking = background && (sameFilter || filterFailure.value?.filter === key);
  listRequest.value = { controller: pendingRequest, filter: key, checking };
  searchPending.value = false;
  const checkingPages = checkingFirstPage.value && hasMultiplePages.value;
  // 后台仅核对多页快照时，不能代替用户重试失败的手动刷新。
  const keepManualFailure = checkingPages && refreshFailure.value?.manual;
  // 同条件重读保留原位重试，新筛选与已读列表的失败仍分开。
  if (filterFailure.value?.filter !== key) filterFailure.value = undefined;
  if (append && sameFilter && !refreshFailure.value?.manual) refreshFailure.value = undefined;
  try {
    const params = query();
    params.set('limit', '30');
    if (searchTerm.value) params.set('search', searchTerm.value);
    if (append && nextCursor.value) params.set('cursor', nextCursor.value);
    const result = await readUsage<UsageThreads>('/api/usage/threads?' + params, { signal: pendingRequest.signal });
    if (pendingRequest.signal.aborted || generation !== version) return;
    const changed = !!listData.value && (listData.value.generatedAt !== result.generatedAt || listData.value.periodEnd !== result.periodEnd);
    if (changed || !sameFilter || !background) pageError.value = '';
    if (!append && !keepManualFailure) {
      filterFailure.value = undefined;
      refreshFailure.value = undefined;
      focusAfterRetry();
    }
    // 多页阅读不自动重放所有页；发现新快照后由用户刷新，避免排行变化时漏项。
    if (checkingPages || (sameFilter && append && changed)) {
      if (changed) listHasUpdates.value = true;
      // 保留列表所属快照，只跟进后台整理状态，完成后恢复正常轮询频率。
      if (listData.value && listData.value.refreshing !== result.refreshing) {
        listData.value = { ...listData.value, refreshing: result.refreshing };
      }
      return;
    }
    if (!append) {
      entries.value = result.items;
    } else if (result.items.length) {
      // 只为本页建集合，避免每次续页都复制全部已读 ID。
      const newIds = new Set<string>();
      for (const item of result.items) newIds.add(item.threadId);
      for (const entry of entries.value) newIds.delete(entry.threadId);
      const added = newIds.size === result.items.length
        ? result.items
        : result.items.filter(item => newIds.has(item.threadId));
      if (added.length) entries.value = entries.value.concat(added);
    }
    listData.value = result;
    listFilter.value = key;
    hasMultiplePages.value = append;
    listHasUpdates.value = false;
  } catch (failure) {
    if (!pendingRequest.signal.aborted && generation === version) {
      const message = (failure as Error).message;
      if (append) pageError.value = message;
      else if (!sameFilter) filterFailure.value = { filter: key, message };
      else if (!keepManualFailure) refreshFailure.value = { message, manual: !background };
      if (failure instanceof ApiError && failure.status === 401) emit('expired');
    }
  } finally {
    if (listRequest.value?.controller === pendingRequest) {
      listRequest.value = undefined;
      schedule();
    }
  }
}
function resetData() {
  stop();
  data.value = null;
  focusedDay.value = '';
  entries.value = [];
  listData.value = null;
  hasMultiplePages.value = false;
  listHasUpdates.value = false;
  listFilter.value = '';
  error.value = '';
  filterFailure.value = undefined;
  refreshFailure.value = undefined;
  pageError.value = '';
}
function changePeriod() { stop(); error.value = ''; selectedDate.value = ''; void load(true); }
function selectDate(date: string) { stop(); error.value = ''; selectedDate.value = selectedDate.value === date ? '' : date; void load(true); }
function clearDateFilter(event: MouseEvent) {
  if (event.detail === 0 && event.currentTarget === document.activeElement) {
    const target = isList.value ? threadsTab.value : chartScroller.value?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
    target?.focus();
  }
  selectDate(selectedDate.value);
}
function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}
function revealDay(event: FocusEvent | KeyboardEvent) {
  const button = event.target as HTMLButtonElement;
  if (button.matches(':focus-visible')) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function moveDayFocus(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const button = event.target as HTMLButtonElement;
  const bars = event.currentTarget as HTMLElement;
  let next: Element | null;
  switch (event.key) {
    case 'ArrowLeft': next = button.previousElementSibling; break;
    case 'ArrowRight': next = button.nextElementSibling; break;
    case 'Home': next = bars.firstElementChild; break;
    case 'End': next = bars.lastElementChild; break;
    default: return;
  }
  event.preventDefault();
  if (!next || next === button) revealDay(event);
  else (next as HTMLButtonElement).focus({ preventScroll: true });
}
function changeSearch(event: Event) {
  const key = filterKey.value;
  const composing = (event as InputEvent).isComposing === true;
  // 组合输入时 v-model 仍是上次提交的词，保留同条件请求，等输入法确认后再轮询。
  if (listRequest.value?.filter === key) {
    searchPending.value = composing;
    return;
  }
  if (!composing && (listFilter.value === key || listError.value)) {
    if (listFilter.value === key) filterFailure.value = undefined;
    if (searchPending.value || listLoading.value) {
      stop();
      schedule();
    }
    return;
  }
  stop();
  searchPending.value = true;
  if (!composing) timer = setTimeout(() => void loadThreads(), 250);
}
function selectTab(value: Tab) {
  if (tab.value === value) return;
  stop();
  tab.value = value;
  if (scroller.value) scroller.value.scrollTop = 0;
  void load();
}
function viewAllThreads(event: MouseEvent) {
  selectTab('threads');
  if (event.detail === 0) threadsTab.value?.focus({ preventScroll: true });
}
function openThread(entry: UsageThread, event?: MouseEvent) {
  const focusBack = event?.detail === 0 && event.currentTarget === document.activeElement;
  const parent = captureView();
  savedGlobal.value = parent;
  resetData();
  threadId.value = entry.threadId;
  threadTitle.value = entry.title;
  tab.value = 'overview';
  if (scroller.value) scroller.value.scrollTop = 0;
  void load();
  if (!focusBack) return;
  void nextTick(() => {
    if (canLoad() && savedGlobal.value === parent && threadId.value === entry.threadId && document.activeElement === document.body) {
      backButton.value?.focus({ preventScroll: true });
    }
  });
}
function showAll(event?: MouseEvent) {
  const saved = savedGlobal.value;
  if (!saved) {
    // 直达详情只保存指定对话，随后浏览的列表和其他对话不覆盖任何入口。
    rememberSession();
    entryScope = undefined;
  }
  const originId = threadId.value;
  const expectedFocus = document.activeElement;
  const focusThreadsTab = !saved && event?.detail === 0 && event?.currentTarget === expectedFocus;
  const returned = data.value;
  const savedSnapshot = saved?.tab === 'threads' ? saved.listData : saved?.data;
  const snapshotChanged = !!savedSnapshot && !!returned
    && (savedSnapshot.generatedAt !== returned.generatedAt || savedSnapshot.periodEnd !== returned.periodEnd);
  resetData();
  threadId.value = '';
  threadTitle.value = '';
  savedGlobal.value = undefined;
  if (saved) {
    restoreView(saved);
    if (snapshotChanged && !isList.value) error.value = '';
    // 详情已确认快照变化，即使接下来的首页检查失败也不能再用旧游标。
    if (snapshotChanged && isList.value) {
      listHasUpdates.value = true;
      pageError.value = '';
    }
  } else { tab.value = 'threads'; selectedDate.value = ''; }
  void nextTick(() => {
    const container = scroller.value;
    if (!canLoad() || threadId.value || !container) return;
    if (saved?.tab === 'threads' && !isList.value) return;
    restoreScroll(saved);
    if (!saved) {
      if (focusThreadsTab && document.activeElement === document.body) {
        threadsTab.value?.focus({ preventScroll: true });
      }
      return;
    }
    const focused = document.activeElement;
    if (focused !== document.body && (focused !== expectedFocus || !container.parentElement?.contains(focused))) return;
    const row = container.querySelector<HTMLButtonElement>(`button[data-usage-thread="${CSS.escape(originId)}"]`);
    if (!row) return;
    row.focus({ preventScroll: true });
    if (saved.tab !== 'threads' || document.activeElement !== row || !row.matches(':focus-visible')) return;
    const bounds = container.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top) container.scrollTop -= Math.ceil(bounds.top - rect.top);
    else if (rect.bottom > bounds.bottom) container.scrollTop += Math.ceil(rect.bottom - bounds.bottom);
  });
  if (!saved || stale.value || snapshotChanged) void load();
  else schedule();
}
watch([searchInput, () => props.visible], ([input, visible], _, cleanup) => {
  if (!visible || !input || !scroller.value) return;
  const observer = new ResizeObserver(() => {
    if (input === document.activeElement) input.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  observer.observe(scroller.value);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
function visibilityChanged() { if (canLoad()) void load(); else stop(); }
// 暂停时保留当前视图，取消切聊不走关闭后重开入口的恢复逻辑。
watch(() => props.paused, () => { if (props.visible) visibilityChanged(); });
watch([() => props.visible, () => props.initialThreadId], ([visible], previous) => {
  const wasVisible = previous?.[0];
  if (!visible) {
    if (wasVisible) rememberSession();
    stop();
    return;
  }
  const scope = props.initialThreadId || '';
  const saved = sessions.get(scope);
  if (scope !== entryScope) {
    if (wasVisible) rememberSession();
    resetData();
    entryScope = scope;
    savedGlobal.value = saved?.parent;
    threadId.value = saved?.threadId ?? scope;
    threadTitle.value = saved?.threadTitle ?? props.initialTitle ?? '';
    if (saved) restoreView(saved);
    else { tab.value = 'overview'; period.value = '7d'; selectedDate.value = ''; search.value = ''; }
  }
  // 当前入口由视图持有，离开时再保存，避免刷新后仍引用上次的结果。
  if (saved) sessions.delete(scope);
  void nextTick(() => restoreScroll(saved));
  void load();
}, { immediate: true });
onMounted(() => document.addEventListener('visibilitychange', visibilityChanged));
onBeforeUnmount(() => { stop(); document.removeEventListener('visibilitychange', visibilityChanged); });
</script>

<template>
  <section class="usage-pane" aria-label="Codex 用量" :inert="!visible">
    <div class="usage-page">
      <header class="usage-header">
        <button v-if="!embedded || hasParent" ref="backButton" class="icon-button" :aria-label="backLabel"
          @keydown.enter="preventRepeatedEnter" @click="embedded ? back() : emit('back')"><ArrowLeft /></button>
        <h1>Token 用量</h1>
        <select v-model="period" aria-label="用量时间范围" @change="changePeriod"><option value="today">今天</option><option value="7d">近 7 天</option><option value="30d">近 30 天</option><option value="all">全部时间</option></select>
        <button ref="refreshButton" class="icon-button" aria-label="刷新用量" :disabled="pending && !checkingUsage"
          :aria-disabled="checkingUsage || undefined"
          @keydown.enter="$event.repeat && $event.preventDefault()" @click="refreshUsage"><Refresh :class="{ 'is-spin': pending }" /></button>
      </header>
      <div ref="scroller" class="usage-scroll">
        <div class="usage-context">
          <p class="usage-scope">{{ scopeLabel }}<span v-if="threadId"> · 仅此对话</span></p>
          <p class="usage-updated" role="status"><template v-if="currentData?.generatedAt">{{ pending || currentData.refreshing ? '正在更新，上次 ' : '更新于 ' }}{{ timestamp(currentData.generatedAt) }} · </template>{{ timeZone }}</p>
        </div>
        <nav v-if="!threadId" class="usage-tabs" aria-label="用量页面">
          <button :aria-current="tab === 'overview' ? 'page' : undefined" @click="selectTab('overview')">概览</button>
          <button ref="threadsTab" :aria-current="tab === 'threads' ? 'page' : undefined" @click="selectTab('threads')">对话明细</button>
        </nav>
        <button v-else class="text-button usage-parent" @click="showAll"><ArrowLeft />{{ hasParent ? '返回上次用量视图' : '查看全部对话用量' }}</button>
        <div v-if="isList" class="usage-list-tools">
          <label class="usage-search">
            <Search aria-hidden="true" />
            <input ref="searchInput" v-model="search" type="search" autocomplete="off" maxlength="200"
              placeholder="搜索对话标题" aria-label="搜索用量对话" @input="changeSearch" />
          </label>
          <span class="usage-caption">按用量排序</span>
        </div>
        <div v-if="failure" class="usage-message error-text" role="alert">
          <span>{{ failure }}<template v-if="currentData"> 已保留上次结果。</template></span>
          <button ref="retryButton" class="text-button" :aria-disabled="pending || undefined"
            @keydown.enter="$event.repeat && $event.preventDefault()" @click="refreshUsage">重试</button>
        </div>
        <p v-if="stale" class="usage-message" role="status">{{ pending || searchPending ? '正在读取新筛选，以下仍为上次结果。' : '新筛选未更新，以下仍为上次结果。' }}</p>
        <p v-if="(pending || searchPending) && !currentData && !failure" class="usage-empty usage-loading" role="status"><Loading class="is-spin" />正在读取用量…</p>
        <template v-if="currentData">
          <div v-if="currentData.status === 'indexing'" class="usage-empty" role="status"><h2>正在整理用量记录</h2><p>已处理 {{ integer(currentData.coverage.processedSources) }} / {{ integer(currentData.coverage.discoveredSources) }} 份记录，完成后自动显示。</p><progress v-if="currentData.coverage.discoveredSources" :value="currentData.coverage.processedSources" :max="currentData.coverage.discoveredSources" aria-label="用量记录整理进度"></progress></div>
          <template v-else>
            <p v-if="currentData.status === 'partial'" class="usage-message">部分历史记录不可用，以下显示已核验用量。详情见数据覆盖。</p>
            <section v-if="tab === 'overview' && data" aria-label="用量概览">
              <div v-if="data.dataState === 'unavailable'" class="usage-empty"><h2>用量明细不可用</h2><p>缺少可核验的用量明细，暂时无法统计。可查看数据覆盖说明，或稍后刷新。</p></div>
              <template v-else-if="selectedMetrics">
                <div class="usage-metrics">
                  <dl class="usage-total-focus"><div><dt>{{ periodLabel }}总用量</dt><dd :title="integer(selectedMetrics.totalTokens)"><span>{{ compact(selectedMetrics.totalTokens) }}</span><small>Tokens</small></dd></div></dl>
                  <dl class="usage-split"><div><dt><i class="usage-swatch"></i>输入</dt><dd :title="integer(selectedMetrics.inputTokens)">{{ compact(selectedMetrics.inputTokens) }}</dd><small>含缓存命中 {{ compact(selectedMetrics.cachedInputTokens) }}</small></div><div><dt><i class="usage-swatch output"></i>输出</dt><dd :title="integer(selectedMetrics.outputTokens)">{{ compact(selectedMetrics.outputTokens) }}</dd><small>含推理 {{ compact(selectedMetrics.reasoningOutputTokens) }}</small></div></dl>
                </div>
                <section v-if="figures" class="usage-figures" aria-label="费用与缓存估算">
                  <div class="usage-figure"><span class="usage-figure-label">估算参考费用</span><strong :title="figures.cost == null ? '未记录' : String(figures.cost)">{{ money(figures.cost) }}</strong><small>{{ pricing ? '参考价截至 ' + pricing.asOf + ' · 按 token 估算，非账单' : '按 token 估算，非账单' }}</small></div>
                  <div class="usage-figure"><span class="usage-figure-label">缓存节省</span><strong>{{ money(figures.cacheSaved) }}</strong><small>按输入价与缓存命中价差额估算，非账单</small></div>
                  <div class="usage-figure"><span class="usage-figure-label">未计价 Tokens</span><strong :title="integer(figures.unpricedTokens)">{{ compact(figures.unpricedTokens) }}</strong><small>未收录参考价的模型不估算费用，金额记为未记录</small></div>
                </section>
                <section class="usage-trend" aria-label="每日用量">
                  <div class="usage-section-heading"><h2>每日用量</h2><div class="usage-legend"><span><i class="usage-swatch"></i>输入</span><span><i class="usage-swatch output"></i>输出</span></div></div>
                  <p v-if="!days.length" class="usage-empty">这段时间暂无用量记录。</p>
                  <template v-else>
                    <div class="usage-chart" :aria-busy="pending">
                      <div class="usage-axis" aria-hidden="true"><span>{{ compact(peakDay) }}</span><span>{{ compact(peakDay / 2) }}</span><span>0</span></div>
                      <div ref="chartScroller" class="usage-chart-scroll">
                        <div class="usage-bars" role="toolbar" aria-label="按日期筛选用量" :aria-disabled="stale"
                          v-memo="[days, data.date, chartTabDate, stale]"
                          :style="{ '--day-count': days.length }" @keydown="moveDayFocus" @focusin="revealDay">
                          <button v-for="day in days" :key="day.date" class="usage-bar-button"
                            v-memo="[day.totalTokens, day.outputPercent, peakDay, data.date === day.date, day.date === chartTabDate]"
                            :tabindex="day.date === chartTabDate ? 0 : -1" @focus="focusedDay = day.date" @blur="focusedDay = ''"
                            :aria-label="`${day.date}，${integer(day.totalTokens)} Tokens，查看当天用量`"
                            :aria-pressed="data.date === day.date" @keydown.enter="preventRepeatedEnter" @click="!stale && selectDate(day.date)">
                            <span class="usage-bar-stack" :style="{ height: Math.max(1, day.totalTokens / peakDay * 140) + 'px' }">
                              <template v-if="day.outputPercent != null"><span class="usage-bar-output" :style="{ height: day.outputPercent + '%' }"></span><span class="usage-bar-input"></span></template>
                              <span v-else class="usage-bar-unknown"></span>
                            </span>
                            <span class="usage-bar-label">{{ dayLabel(day.date) }}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                    <div class="usage-chart-caption"><span>{{ data.date ? dayLabel(data.date) + ' 已选中' : '点选日期，查看当天的模型与对话' }}</span><button v-if="data.date" class="text-button" :disabled="stale" @keydown.enter="preventRepeatedEnter" @click="clearDateFilter">查看整段时间</button></div>
                    <p v-if="hasUnknownDays" class="usage-caption">灰柱为总量，输入与输出明细缺失或合计与总量不符。</p>
                  </template>
                </section>
                <section v-if="hours.length" class="usage-trend usage-hours" aria-label="按小时分布">
                  <div class="usage-section-heading"><h2>按小时分布</h2><span class="usage-caption">本地时间 0–23 时</span></div>
                  <p v-if="!hourTotal" class="usage-empty">这段时间暂无按小时记录。</p>
                  <template v-else>
                    <div class="usage-hours-bars" aria-hidden="true">
                      <span v-for="item in hours" :key="item.hour" class="usage-hour" :class="{ 'is-peak': item.hour === peakHour?.hour && item.tokens > 0 }" :style="{ height: hourHeight(item.tokens) }"></span>
                    </div>
                    <div class="usage-hours-axis" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
                    <p class="usage-caption">峰值 {{ peakHour?.hour }} 时 · 共 {{ compact(hourTotal) }} Tokens</p>
                  </template>
                </section>
                <div class="usage-lower-grid" :class="{ 'usage-thread-scope': threadId }" v-memo="[data, threadId]">
                  <section aria-label="模型用量">
                    <div class="usage-section-heading"><h2>模型分布</h2><span class="usage-caption">占当前用量</span></div>
                    <p v-if="!data.models.length" class="usage-caption">这段时间暂无模型用量。</p>
                    <details v-for="model in data.models" :key="model.model ?? ''" class="usage-model usage-disclosure">
                      <summary><span class="usage-model-name">{{ model.model || '未记录模型' }}</span><span class="usage-model-value" :title="integer(model.metrics.totalTokens)">{{ compact(model.metrics.totalTokens) }} <small>{{ modelShareLabel(model.metrics) }}</small></span><span class="usage-model-track" aria-hidden="true"><span :style="{ width: modelShare(model.metrics) + '%' }"></span></span></summary>
                      <dl class="usage-details"><div v-for="[label, value] in detailRows(model.metrics)" :key="label"><dt>{{ label }}</dt><dd>{{ integer(value) }}</dd></div><template v-if="model.figures"><div><dt>估算参考费用</dt><dd>{{ money(model.figures.cost) }}</dd></div><div><dt>缓存节省</dt><dd>{{ money(model.figures.cacheSaved) }}</dd></div><div v-if="model.figures.unpricedTokens"><dt>未计价 Tokens</dt><dd>{{ integer(model.figures.unpricedTokens) }}</dd></div></template></dl>
                    </details>
                  </section>
                  <section v-if="!threadId" aria-label="高用量对话">
                    <div class="usage-section-heading"><h2>用量最多的对话</h2><button class="text-button" @click="viewAllThreads">查看全部<ArrowRight /></button></div>
                    <ul class="usage-thread-list"><li v-for="entry in data.topThreads || []" :key="entry.threadId"><button :data-usage-thread="entry.threadId" @keydown.enter="preventRepeatedEnter" @click="openThread(entry, $event)"><span class="usage-thread-name"><strong>{{ entry.title }}</strong><small v-if="entry.lastRecordedAt">{{ timestamp(entry.lastRecordedAt) }}</small></span><span class="usage-thread-value" :title="integer(entry.metrics?.totalTokens)">{{ compact(entry.metrics?.totalTokens) }}</span><ArrowRight /></button></li></ul>
                    <p v-if="!data.topThreads?.length" class="usage-caption">暂无对话排行，可从对话明细查看已有记录。</p>
                  </section>
                </div>
                <details class="usage-disclosure usage-exact" v-memo="[data]"><summary @keydown.enter="preventRepeatedEnter"><span>查看精确数值</span><ArrowRight /></summary><dl class="usage-details"><div v-for="[label, value] in detailRows(selectedMetrics)" :key="label"><dt>{{ label }}</dt><dd>{{ integer(value) }}</dd></div><div><dt>已记录累计</dt><dd>{{ integer(data.lifetime?.totalTokens) }}</dd></div><div><dt>今天</dt><dd>{{ integer(data.today?.totalTokens) }}</dd></div></dl><p class="usage-caption">缓存和推理已包含在输入、输出内。未记录不等于零。K 为千，M 为百万，B 为十亿。</p></details>
              </template>
            </section>
          </template>
        </template>
        <section v-if="isList" aria-label="对话用量">
          <div v-if="selectedDate" class="usage-chart-caption"><span>{{ selectedDate }}</span><button class="text-button" @keydown.enter="preventRepeatedEnter" @click="clearDateFilter">查看整段时间</button></div>
          <div v-if="listHasUpdates && !stale && (hasMultiplePages || !listLoading)" class="usage-message" role="status">
            <span>用量有更新，当前列表已保留。</span>
            <button class="text-button" :disabled="pending && !checkingUsage" :aria-disabled="checkingUsage || undefined"
              @keydown.enter="$event.repeat && $event.preventDefault()" @click="refreshUsage">刷新列表</button>
          </div>
          <ul class="usage-thread-list" v-memo="[entries]">
            <li v-for="entry in entries" :key="entry.threadId" v-memo="[entry.title, entry.lastRecordedAt, entry.metrics?.totalTokens]">
              <button :data-usage-thread="entry.threadId" @keydown.enter="preventRepeatedEnter" @click="openThread(entry, $event)">
                <span class="usage-thread-name">
                  <strong>{{ entry.title }}</strong>
                  <small>{{ entry.metrics ? entry.lastRecordedAt ? timestamp(entry.lastRecordedAt) : '已记录用量' : '历史明细不可用' }}</small>
                </span>
                <span class="usage-thread-value" :title="integer(entry.metrics?.totalTokens)">{{ compact(entry.metrics?.totalTokens) }}</span>
                <ArrowRight />
              </button>
            </li>
          </ul>
          <p v-if="listLoaded && !entries.length && !listLoading" class="usage-empty">{{ searchTerm ? '没有匹配的对话。' : '这段时间暂无对话用量。' }}</p>
          <div v-if="appendError" class="usage-message error-text" role="alert"><span>{{ appendError }}</span></div>
          <button v-if="nextCursor" class="usage-more" :disabled="!validCursor || moreLoading"
            :aria-disabled="checkingFirstPage || undefined" @keydown.enter="preventRepeatedEnter" @click="loadThreads(true)">
            {{ moreLoading ? '正在读取…' : appendError ? '重试加载更多对话' : '加载更多对话' }}
          </button>
        </section>
        <details v-if="currentData" class="usage-disclosure usage-coverage" v-memo="[currentData.status, currentData.coverage]"><summary @keydown.enter="preventRepeatedEnter"><span>统计范围与数据覆盖</span><span class="usage-caption">{{ currentData.status === 'indexing' ? '正在整理' : currentData.status === 'partial' ? '部分历史不可用' : '已记录' }}</span><ArrowRight /></summary><p class="usage-caption">仅统计当前电脑可核验的 Codex 用量，不代表账号全部设备的账单。已保存的用量会在原记录缺失后保留。每个对话只统计自身新增用量，子对话单独统计。</p><p v-if="currentData.coverage.indexUnavailable" class="usage-caption">对话索引暂时无法读取，部分标题或历史可能缺失。</p><dl class="usage-details"><div><dt>已处理记录</dt><dd>{{ integer(currentData.coverage.processedSources) }} / {{ integer(currentData.coverage.discoveredSources) }}</dd></div><div><dt>缺失记录</dt><dd>{{ integer(currentData.coverage.missingSources) }}</dd></div><div><dt>无法读取</dt><dd>{{ integer(currentData.coverage.unreadableSources) }}</dd></div><div v-if="currentData.coverage.unsupportedSources"><dt>格式暂不支持</dt><dd>{{ integer(currentData.coverage.unsupportedSources) }}</dd></div><div v-if="currentData.coverage.gapEvents"><dt>未能还原的历史段</dt><dd>{{ integer(currentData.coverage.gapEvents) }}</dd></div><div><dt>待核对用量</dt><dd>{{ integer(currentData.coverage.unassignedEvents) }}</dd></div><div v-if="currentData.coverage.unavailableThreads"><dt>历史缺失的对话</dt><dd>{{ integer(currentData.coverage.unavailableThreads) }}</dd></div></dl><p v-if="currentData.coverage.firstRecordedAt" class="usage-caption">事件记录：{{ timestamp(currentData.coverage.firstRecordedAt) }} 至 {{ timestamp(currentData.coverage.lastRecordedAt!) }}</p></details>
      </div>
    </div>
  </section>
</template>

<style scoped>
.usage-pane {
  container-type: inline-size;
  --usage-side: max(16px, calc((100% - 1160px) / 2));
  --usage-input: #2b6359;
  --usage-output: #a6c8bf;
  --u-well: color-mix(in srgb, var(--panel) 55%, var(--page));
  --u-line: var(--hairline, color-mix(in srgb, var(--border) 64%, transparent));
  --u-radius: 12px;
  --u-radius-tile: 14px;
  --u-thumb: var(--page);
  --u-track: color-mix(in srgb, var(--text) 6%, var(--page));
  min-width: 0;
  min-height: 0;
  background: var(--page);
  color: var(--text);
}
:global(:root[data-theme='dark'] .usage-pane) {
  --usage-input: #b0d3c8;
  --usage-output: #52766b;
  --u-thumb: color-mix(in srgb, var(--text) 9%, var(--page));
}
.usage-pane :focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.usage-page { display: flex; flex-direction: column; width: 100%; height: 100%; margin: 0 auto; font-variant-numeric: tabular-nums; }

/* 页头：标题在左，时间范围与刷新收在右侧 */
.usage-header { display: flex; align-items: center; gap: 10px; padding: calc(20px + var(--safe-top-visible, 0px)) var(--usage-side) 10px; }
.usage-header h1 { flex: 1; min-width: 0; margin: 0; font-size: 24px; line-height: 1.3; font-weight: 600; letter-spacing: -.03em; }
.usage-header .icon-button { background: transparent; flex: none; }
.usage-header .icon-button:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--hover); }
.usage-header .icon-button[aria-disabled="true"] { transform: none; }
.usage-header select { max-width: 132px; min-height: 44px; padding: 8px 12px; border: 0; border-radius: 10px; background: var(--u-well); color: var(--text); font-size: 13px; box-shadow: inset 0 0 0 1px var(--u-line); }
.usage-header select:hover { box-shadow: inset 0 0 0 1px var(--border); }

.usage-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 0 var(--usage-side) max(28px, var(--safe-bottom-visible, 0px)); overscroll-behavior-y: contain; }
.usage-context { display: flex; justify-content: space-between; gap: 8px 20px; margin-bottom: 14px; color: var(--muted); font-size: 12px; }
.usage-scope, .usage-updated { margin: 0; line-height: 1.7; overflow-wrap: anywhere; }
.usage-scope { min-width: 0; }
.usage-updated { flex: none; color: color-mix(in srgb, var(--muted) 82%, transparent); font-variant-numeric: tabular-nums; }

/* 概览 / 对话明细：分段控件 */
.usage-tabs { display: inline-flex; align-self: flex-start; gap: 2px; margin-bottom: 12px; padding: 3px; border-radius: 11px; background: color-mix(in srgb, var(--panel) 82%, var(--page)); }
.usage-tabs button { min-width: 44px; min-height: 44px; padding: 0 16px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font-size: 13px; }
.usage-tabs button:hover:not([aria-current]) { color: var(--text); }
.usage-tabs button[aria-current] { background: var(--u-thumb); color: var(--text); font-weight: 600; box-shadow: 0 0 0 .5px var(--u-line), 0 1px 2px rgb(0 0 0 / 8%); }

.usage-pane .text-button { display: inline-flex; align-items: center; gap: 6px; min-width: 44px; min-height: 44px; border: 0; background: transparent; color: var(--muted); font-size: 13px; }
.usage-pane .text-button:hover { color: var(--text); }
.text-button svg { width: 14px; height: 14px; }
.usage-parent { margin-bottom: 8px; }
h2 { margin: 0; font-size: 13px; line-height: 1.5; font-weight: 600; }

/* 摘要：两枚描边瓷砖 + 输入 / 输出 */
.usage-metrics { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 10px; }
.usage-total-focus, .usage-split { margin: 0; }
.usage-total-focus > div, .usage-split > div { display: flex; flex-direction: column; min-width: 0; min-height: 120px; padding: 14px 18px 15px; border-radius: var(--u-radius-tile); box-shadow: inset 0 0 0 1px var(--u-line); }
.usage-total-focus dt, .usage-split dt { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: 13px; line-height: 18px; }
.usage-total-focus dd { display: flex; align-items: baseline; flex-wrap: wrap; margin: auto 0 0; font-size: 30px; line-height: 34px; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.usage-total-focus small { margin-left: 4px; color: var(--muted); font-size: 15px; line-height: 1; font-weight: 600; letter-spacing: 0; }
.usage-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.usage-split dd { margin: auto 0 0; font-size: 25px; line-height: 1.3; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.usage-split small { display: block; margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.usage-swatch { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 2.5px; background: var(--usage-input); }
.usage-swatch.output { background: var(--usage-output); }

/* 费用与缓存估算：与摘要同形的描边瓷砖，金额一律标注参考估算 */
.usage-figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 10px; margin-top: 10px; }
.usage-figure { display: flex; flex-direction: column; gap: 2px; min-width: 0; min-height: 112px; padding: 13px 16px 14px; border-radius: var(--u-radius-tile); box-shadow: inset 0 0 0 1px var(--u-line); }
.usage-figure-label { color: var(--muted); font-size: 13px; line-height: 18px; }
.usage-figure strong { margin-top: auto; font-size: 24px; line-height: 1.3; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.usage-figure small { display: block; margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }

/* 按小时分布：24 列等宽柱，随容器收缩，不产生横向滚动 */
.usage-hours-bars { display: grid; grid-template-columns: repeat(24, minmax(0, 1fr)); align-items: end; gap: 2px; height: 96px; margin: 4px 14px 0; border-bottom: 1px solid var(--u-line); }
.usage-hour { display: block; min-width: 0; border-radius: 2px 2px 0 0; background: var(--usage-input); }
.usage-hour.is-peak { background: var(--text); }
.usage-hours-axis { display: flex; justify-content: space-between; margin: 4px 14px 0; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.usage-hours .usage-caption { margin: 6px 0 0; padding: 0 14px; }

/* 卡片井：无边框、无阴影，用浅一档的表面承载内容 */
.usage-trend { margin-top: 10px; padding: 0 0 12px; border: 0; border-radius: var(--u-radius); background: var(--u-well); }
.usage-section-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 0 14px; margin-bottom: 2px; }
.usage-section-heading .usage-caption { margin: 0; }
.usage-legend { display: flex; gap: 12px; color: var(--muted); font-size: 12px; }
.usage-legend > span { display: inline-flex; align-items: center; gap: 6px; }

.usage-chart { display: grid; grid-template-columns: minmax(40px, max-content) minmax(0, 1fr); gap: 8px; padding: 0 14px; }
.usage-axis { display: flex; flex-direction: column; justify-content: space-between; height: 140px; color: color-mix(in srgb, var(--muted) 85%, transparent); font-size: 12px; text-align: right; font-variant-numeric: tabular-nums; }
.usage-chart-scroll { overflow-x: auto; min-width: 0; padding: 4px 0; margin-top: -4px; }
.usage-bars { position: relative; display: flex; justify-content: space-around; gap: 0; min-width: calc(var(--day-count) * 44px); height: 168px; background: linear-gradient(var(--u-line), var(--u-line)) 0 0 / 100% 1px no-repeat, linear-gradient(var(--u-line), var(--u-line)) 0 70px / 100% 1px no-repeat, linear-gradient(var(--u-line), var(--u-line)) 0 140px / 100% 1px no-repeat; }
.usage-bar-button { display: flex; flex: 1; align-items: center; justify-content: flex-end; flex-direction: column; gap: 8px; min-width: 44px; height: 168px; padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--muted); }
.usage-bar-button:focus-visible { outline-offset: -2px; }
.usage-bar-stack { display: flex; flex-direction: column; width: 38px; max-width: 72%; border-radius: 2px 2px 0 0; overflow: hidden; }
.usage-bar-input { flex: 1; background: var(--usage-input); }
.usage-bar-output { background: var(--usage-output); }
.usage-bar-unknown { flex: 1; background: var(--muted); }
.usage-bar-button[aria-pressed='true'] .usage-bar-stack { outline: 2px solid var(--text); outline-offset: 2px; }
.usage-bars[aria-disabled='true'] .usage-bar-button { cursor: default; opacity: .4; }
.usage-bars[aria-disabled='false'] .usage-bar-button:hover .usage-bar-stack { opacity: .75; }
.usage-bar-label { height: 20px; font-size: 12px; white-space: nowrap; }
.usage-chart-caption { display: flex; align-items: center; gap: 10px; min-height: 44px; margin-top: 4px; padding: 0 14px; font-size: 12px; color: var(--muted); }
.usage-trend > .usage-caption { padding: 0 14px; }
.usage-trend .usage-empty { padding: 8px 14px 12px; background: transparent; }

/* 模型分布与高用量对话：12 列 */
.usage-lower-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 10px; margin-top: 10px; padding-top: 0; border-top: 0; }
.usage-lower-grid > section { grid-column: span 7; min-width: 0; padding-bottom: 8px; border-radius: var(--u-radius); background: var(--u-well); }
.usage-lower-grid > section + section { grid-column: span 5; }
.usage-lower-grid.usage-thread-scope > section { grid-column: span 12; }
.usage-lower-grid .usage-empty { padding: 8px 14px 12px; background: transparent; }
.usage-lower-grid .usage-caption { padding: 0 14px; }
.usage-lower-grid .usage-section-heading .usage-caption { padding: 0; margin: 0; }
.usage-lower-grid .usage-section-heading .text-button { padding: 0; }
.usage-model > .usage-details { padding: 0 14px; }

.usage-disclosure { border-bottom: 0; }
.usage-disclosure summary { display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 12px 0; cursor: pointer; list-style: none; font-size: 13px; }
.usage-disclosure summary::-webkit-details-marker { display: none; }
.usage-disclosure summary > span:first-child { flex: 1; min-width: 0; }
.usage-disclosure summary > svg { width: 14px; height: 14px; flex: none; color: var(--muted); transition: transform 180ms var(--motion-ease); }
.usage-disclosure[open] > summary > svg { transform: rotate(90deg); }
.usage-details { margin: 4px 0 10px; font-size: 13px; }
.usage-details > div { display: flex; justify-content: space-between; gap: 16px; padding: 9px 0; }
.usage-details > div + div { border-top: 1px solid var(--u-line); }
.usage-details dt { color: var(--muted); min-width: 0; }
.usage-details dd { margin: 0; min-width: 0; max-width: 58%; text-align: right; color: var(--text); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

.usage-model { border: 0; }
.usage-model summary { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 9px 12px; min-height: 66px; padding: 12px 14px; }
.usage-model-name { overflow-wrap: anywhere; line-height: 1.5; }
.usage-model-value { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
.usage-model-value small { color: var(--muted); font-size: 12px; font-weight: 400; }
.usage-model-track { grid-column: 1 / -1; height: 4px; border-radius: 2px; overflow: hidden; background: color-mix(in srgb, var(--text) 8%, transparent); }
.usage-model-track > span { display: block; height: 100%; border-radius: inherit; background: var(--usage-input); }

.usage-caption { margin: 8px 0 12px; color: var(--muted); font-size: 12px; line-height: 1.75; overflow-wrap: anywhere; }

.usage-thread-list { list-style: none; margin: 0; padding: 0; }
.usage-thread-list li { border-bottom: 1px solid var(--u-line); }
.usage-thread-list li:last-child { border-bottom: 0; }
.usage-thread-list button { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 68px; padding: 13px 14px; border: 0; border-radius: 0; background: transparent; color: var(--text); text-align: left; }
.usage-thread-list button:focus-visible { outline-offset: -2px; }
.usage-thread-list button:hover { background: var(--hover); }
.usage-thread-name { flex: 1; min-width: 0; }
.usage-thread-list strong { display: block; font-size: 14px; font-weight: 500; line-height: 1.6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.usage-thread-list small { display: block; margin-top: 3px; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.usage-thread-value { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.usage-thread-list svg { width: 14px; height: 14px; flex: none; color: var(--muted); }

.usage-list-tools { display: flex; align-items: center; gap: 14px; margin: 12px 0; }
.usage-list-tools > .usage-caption { flex: none; margin: 0; }
.usage-search { display: flex; align-items: center; flex: 1; min-width: 0; gap: 9px; padding: 0 12px; border: 0; border-radius: 10px; background: var(--u-well); box-shadow: inset 0 0 0 1px var(--u-line); }
.usage-search:focus-within { box-shadow: inset 0 0 0 1px var(--border); }
.usage-search svg { width: 18px; height: 18px; flex: none; color: var(--muted); }
.usage-search input { width: 100%; min-width: 0; min-height: 44px; padding: 10px 0; scroll-margin-block: 6px; border: 0; background: transparent; color: var(--text); font-size: 16px; }
.usage-search input::placeholder { color: var(--muted); }
.usage-pane button[aria-disabled="true"] { cursor: default; }
.usage-more { display: block; min-height: 44px; padding: 10px 14px; margin: 16px auto; border: 0; border-radius: 10px; color: var(--text); background: transparent; box-shadow: inset 0 0 0 1px var(--u-line); font-size: 13px; }
.usage-more:hover:not(:disabled) { background: var(--hover); }
.usage-scroll > section[aria-label="对话用量"] { padding: 8px 0; border-radius: var(--u-radius); background: var(--u-well); }
.usage-scroll > section[aria-label="对话用量"] > .usage-chart-caption { margin-top: 0; }
.usage-scroll > section[aria-label="对话用量"] > .usage-message { padding: 0 14px; }

.usage-message { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; margin: 12px 0; font-size: 13px; line-height: 1.65; color: var(--muted); }
.usage-message.error-text { color: var(--error); }
.usage-message > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.usage-message button { flex: none; }
.usage-empty { margin: 0; padding: 20px 16px; border-radius: var(--u-radius); background: var(--u-well); color: var(--muted); font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
.usage-empty h2 { margin: 0 0 8px; color: var(--text); font-size: 15px; }
.usage-empty p { margin: 0; }
.usage-empty progress { display: block; width: min(100%, 260px); height: 8px; margin-top: 16px; accent-color: var(--usage-input); }
.usage-loading { display: flex; align-items: center; gap: 8px; }
.usage-loading > svg { width: 16px; height: 16px; }

.usage-exact, .usage-coverage { margin-top: 10px; padding: 0 14px; border-radius: var(--u-radius); background: var(--u-well); }
.usage-coverage summary .usage-caption { margin: 0; padding: 0; }
.usage-exact > .usage-caption { padding: 0; }

@container (max-width: 620px) {
  .usage-header { gap: 4px; padding-top: calc(16px + var(--safe-top-visible, 0px)); }
  .usage-header h1 { font-size: 21px; letter-spacing: -.02em; }
  .usage-header select { max-width: 113px; padding-inline: 8px; }
  .usage-header > .icon-button:first-child { margin-left: -10px; }
  .usage-header > .icon-button:last-child { margin-right: -8px; }
  .usage-context { flex-direction: column; gap: 6px; margin-bottom: 12px; }
  .usage-metrics { grid-template-columns: 1fr; gap: 10px; }
  .usage-total-focus > div, .usage-split > div { min-height: 104px; padding: 13px 16px 14px; }
  .usage-total-focus dd { font-size: 28px; line-height: 32px; }
  .usage-split dd { font-size: 23px; }
  .usage-chart { grid-template-columns: minmax(26px, max-content) minmax(0, 1fr); gap: 6px; }
  .usage-bar-stack { width: 26px; }
  .usage-lower-grid > section, .usage-lower-grid > section + section { grid-column: span 12; }
  .usage-thread-list strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; font-size: 16px; }
  .usage-thread-list button { min-height: 76px; }
  .usage-trend { padding-top: 0; }
  .usage-section-heading { margin-bottom: 0; }
  .usage-disclosure summary { font-size: 14px; }
  .usage-empty { font-size: 16px; }
  .usage-coverage summary { flex-wrap: wrap; gap: 0 8px; }
}
@container (max-width: 360px) { .usage-header h1 { font-size: 19px; } .usage-header select { max-width: 100px; padding-inline: 5px; } .usage-header { padding-inline: 12px; } .usage-scroll { padding-inline: 12px; } .usage-list-tools { gap: 8px; } }
@media (max-height: 450px) { .usage-header { padding-top: calc(8px + var(--safe-top-visible, 0px)); padding-bottom: 6px; } .usage-context { margin-bottom: 8px; } }
@media (prefers-reduced-motion: reduce) { .usage-disclosure summary > svg { transition: none; } }
</style>
