<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowLeft, ArrowRight, ChatDotRound, Close, EditPen, Loading, Refresh, Search } from '@element-plus/icons-vue';
import { request } from '../../api';
import { desktopEvents } from '../../desktopEvents';
import type { DesktopThread, Project } from '../../types';
import { threadActive } from './useThreadCatalog';

const props = defineProps<{ project: Project | null; initialQuery?: string; archived?: boolean; realtime?: boolean; selectedId?: string; desktop?: boolean; searchMode?: boolean; canCreate?: boolean; projects?: Project[] }>();
const emit = defineEmits<{ back: []; select: [thread: DesktopThread]; manage: [thread: DesktopThread]; create: [] }>();
const query = ref(props.initialQuery || '');
const entries = ref<DesktopThread[]>([]);
const nextCursor = ref<string | null>(null);
const loading = ref(false);
const error = ref('');
const retryFromStart = ref(true);
const list = ref<HTMLElement>();
const searchInput = ref<HTMLInputElement>();
const createButton = ref<HTMLButtonElement>();
const title = computed(() => props.archived ? '已归档聊天' : props.project?.label || '全部聊天');
const rowHeight = computed(() => props.desktop ? 48 : 56);
const scrollTop = ref(0);
const viewportHeight = ref(0);
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - 5));
const end = computed(() => Math.min(entries.value.length, Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight.value) + 5));
const visibleEntries = computed(() => entries.value.slice(start.value, end.value));
let controller: AbortController | undefined;
let debounce: ReturnType<typeof setTimeout> | undefined;
let stream: ReturnType<typeof desktopEvents> | undefined;
let limit = 30;
let baseline: { epoch: string; revision: number } | undefined;

function subscribe() {
  stream?.close();
  stream = undefined;
  if (document.hidden) return;
  const params = new URLSearchParams({ scope: 'catalog', window: '1', parts: '1', limit: String(limit) });
  if (props.archived) params.set('archived', 'true');
  if (props.project) params.set('projectId', props.project.projectId);
  if (query.value.trim()) params.set('query', query.value.trim());
  const current = desktopEvents(() => '/api/events?' + params + (baseline ? '&epoch=' + encodeURIComponent(baseline.epoch) + '&revision=' + baseline.revision : ''));
  stream = current;
  current.addEventListener('scope', event => {
    if (stream !== current) return;
    const value = JSON.parse((event as MessageEvent).data);
    if (value.mode === 'snapshot') {
      const anchor = entries.value[Math.floor(scrollTop.value / rowHeight.value)]?.id;
      const inset = scrollTop.value % rowHeight.value;
      entries.value = value.data.threads;
      nextCursor.value = value.data.nextCursor;
      const position = anchor ? entries.value.findIndex(entry => entry.id === anchor) : -1;
      if (position >= 0 && scrollTop.value > 0) {
        scrollTop.value = position * rowHeight.value + inset;
        if (list.value) list.value.scrollTop = scrollTop.value;
      }
    } else if (!baseline || value.epoch !== baseline.epoch || value.revision !== baseline.revision) {
      baseline = undefined;
      subscribe();
      return;
    }
    baseline = { epoch: value.epoch, revision: value.revision };
    loading.value = false;
    error.value = '';
    void nextTick(onScroll);
  });
  current.addEventListener('scope-error', event => {
    if (stream !== current) return;
    error.value = JSON.parse((event as MessageEvent).data).message;
    loading.value = false;
    retryFromStart.value = !baseline;
  });
  current.onerror = () => { if (stream === current) { error.value = '聊天列表连接已中断，正在恢复…'; loading.value = false; } };
}

async function load(reset = false) {
  if (!reset && (loading.value || (!nextCursor.value && !error.value))) return;
  if (props.realtime) {
    if (reset) {
      limit = 30;
      scrollTop.value = 0;
      if (list.value) list.value.scrollTop = 0;
    } else if (!error.value) limit += 30;
    baseline = undefined;
    loading.value = true;
    error.value = '';
    subscribe();
    return;
  }
  controller?.abort();
  const pending = new AbortController();
  controller = pending;
  loading.value = true;
  error.value = '';
  const params = new URLSearchParams();
  if (props.archived) params.set('archived', 'true');
  if (props.project) params.set('projectId', props.project.projectId);
  if (query.value.trim()) params.set('query', query.value.trim());
  if (!reset && nextCursor.value) params.set('cursor', nextCursor.value);
  try {
    const result = await request<{ threads: DesktopThread[]; nextCursor: string | null }>('/api/thread-catalog?' + params, { signal: pending.signal });
    if (pending.signal.aborted) return;
    if (reset) {
      scrollTop.value = 0;
      if (list.value) list.value.scrollTop = 0;
    }
    const known = new Set(reset ? [] : entries.value.map(entry => entry.id));
    entries.value = [...(reset ? [] : entries.value), ...result.threads.filter(entry => !known.has(entry.id))];
    nextCursor.value = result.nextCursor;
    await nextTick();
    if (reset && list.value) list.value.scrollTop = 0;
  } catch (failure) {
    if (!pending.signal.aborted) {
      error.value = (failure as Error).message;
      retryFromStart.value = reset;
    }
  }
  finally {
    if (controller === pending) {
      loading.value = false;
      await nextTick();
      onScroll();
    }
  }
}
function onScroll() {
  const element = list.value;
  if (!element) return;
  scrollTop.value = element.scrollTop;
  viewportHeight.value = element.clientHeight;
  if (!error.value && element.scrollHeight - element.scrollTop - element.clientHeight < 300) void load();
}
function clearSearch() {
  query.value = '';
  searchInput.value?.focus({ preventScroll: true });
}
watch(query, () => {
  stream?.close();
  stream = undefined;
  baseline = undefined;
  controller?.abort();
  controller = undefined;
  clearTimeout(debounce);
  entries.value = [];
  nextCursor.value = null;
  error.value = '';
  scrollTop.value = 0;
  if (list.value) list.value.scrollTop = 0;
  loading.value = true;
  debounce = setTimeout(() => void load(true), 250);
});
watch(list, (element, _, cleanup) => {
  if (!element) return;
  const observer = new ResizeObserver(onScroll);
  observer.observe(element);
  onScroll();
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
function visibility() {
  if (!props.realtime) return;
  if (document.hidden) { stream?.close(); stream = undefined; }
  else if (!stream) subscribe();
}
if (props.realtime) document.addEventListener('visibilitychange', visibility);
onBeforeUnmount(() => { controller?.abort(); clearTimeout(debounce); stream?.close(); if (props.realtime) document.removeEventListener('visibilitychange', visibility); });
function resultKeys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && event.target === searchInput.value && props.searchMode) {
    event.preventDefault();
    if (createButton.value) emit('create');
    else if (!loading.value && entries.value[0]) emit('select', entries.value[0]);
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (event.key === 'ArrowDown' && event.target === searchInput.value && createButton.value) {
    event.preventDefault();
    createButton.value.focus();
    return;
  }
  if (event.key === 'ArrowUp' && event.target === createButton.value) {
    event.preventDefault();
    searchInput.value?.focus();
    return;
  }
  const current = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLButtonElement>('.browser-thread') : null;
  if (!current && event.key !== 'ArrowDown') return;
  event.preventDefault();
  const rendered = [...(list.value?.querySelectorAll<HTMLButtonElement>('.browser-thread') || [])];
  const currentId = current ? visibleEntries.value[rendered.indexOf(current)]?.id : undefined;
  const index = entries.value.findIndex(entry => entry.id === currentId);
  if (event.key === 'ArrowUp' && index === 0 && props.searchMode) {
    (createButton.value || searchInput.value)?.focus();
    return;
  }
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.value.length - 1 : Math.min(entries.value.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
  if (next < 0 || !list.value) return;
  if (next * rowHeight.value < list.value.scrollTop || (next + 1) * rowHeight.value > list.value.scrollTop + list.value.clientHeight) list.value.scrollTop = next * rowHeight.value;
  onScroll();
  void nextTick(() => list.value?.querySelectorAll<HTMLButtonElement>('.browser-thread')[next - start.value]?.focus({ preventScroll: true }));
}
onMounted(() => { if (props.searchMode) searchInput.value?.focus({ preventScroll: true }); });
void load(true);
</script>

<template>
  <section :class="['thread-browser', { 'desktop-catalog': desktop, 'search-catalog': searchMode }]" :style="{ '--catalog-row-height': rowHeight + 'px' }" aria-label="聊天历史" @keydown.esc.stop.prevent="emit('back')">
    <header v-if="!searchMode" class="browser-header">
      <button type="button" class="icon-button" aria-label="返回项目列表" @click="emit('back')"><ArrowLeft /></button>
      <h1>{{ title }}</h1>
      <button type="button" class="icon-button" aria-label="刷新聊天历史" :disabled="loading" @click="load(true)"><Refresh :class="{ 'is-spin': loading }" /></button>
    </header>
    <div class="browser-search">
      <Search v-if="!searchMode" aria-hidden="true" />
      <input ref="searchInput" v-model="query" type="search" :autofocus="searchMode" autocomplete="off" :aria-label="project ? '搜索项目聊天' : '搜索全部聊天'" placeholder="搜索聊天" maxlength="200" @keydown="resultKeys" />
      <button v-if="query" type="button" class="icon-button" aria-label="清空聊天搜索" @mousedown.prevent @click="clearSearch"><Close /></button>
      <button v-if="searchMode" type="button" class="icon-button search-close" aria-label="关闭搜索" @click="emit('back')"><Close /></button>
    </div>
    <section v-if="searchMode && canCreate && !query.trim()" class="search-actions" aria-label="快捷操作">
      <h2>快捷操作</h2>
      <button ref="createButton" type="button" class="search-create" @keydown="resultKeys" @click="emit('create')"><EditPen aria-hidden="true" /><span>新聊天</span></button>
    </section>
    <h2 v-if="searchMode" class="search-results-heading">聊天</h2>
    <div ref="list" class="browser-list" :aria-busy="loading" @scroll.passive="onScroll">
      <nav aria-label="历史聊天列表" :style="{ paddingTop: start * rowHeight + 'px', paddingBottom: (entries.length - end) * rowHeight + 'px' }">
        <button v-for="thread in visibleEntries" :key="thread.id" type="button" :class="['thread-button', 'browser-thread', { selected: selectedId === thread.id }]" :aria-current="selectedId === thread.id ? 'true' : undefined" :title="thread.title" @contextmenu.prevent="emit('manage', thread)" @keydown="resultKeys" @click="emit('select', thread)">
          <ChatDotRound class="browser-thread-icon" aria-hidden="true" />
          <span class="browser-thread-copy"><span class="thread-title">{{ thread.title || '未命名聊天' }}</span><small>{{ projects?.find(project => project.projectId === thread.projectId)?.label || thread.cwd || '未分配项目' }}</small></span>
          <span v-if="threadActive(thread)" class="thread-executing">执行中</span>
          <span v-else-if="thread.isUnread" class="thread-unread" title="有未读回复"><span class="sr-only">有未读回复</span></span>
          <ArrowRight class="browser-thread-arrow" aria-hidden="true" />
        </button>
      </nav>
      <div v-if="error" class="browser-state browser-error">
        <p role="alert">{{ error }}</p>
        <button type="button" class="secondary-button" :disabled="loading" @click="load(retryFromStart)">{{ retryFromStart ? '重新读取' : '继续加载' }}</button>
      </div>
      <p v-else-if="loading" class="browser-status" role="status"><Loading class="is-spin" />{{ entries.length ? '正在加载…' : '正在读取聊天…' }}</p>
      <div v-else-if="!entries.length" class="browser-state">
        <component :is="query ? Search : ChatDotRound" aria-hidden="true" />
        <p role="status">{{ query ? '没有找到匹配的聊天' : '暂无聊天' }}</p>
        <button v-if="query" class="secondary-button" type="button" @click="clearSearch">返回全部结果</button>
      </div>
      <p v-else-if="!nextCursor" class="browser-status">已显示全部聊天</p>
    </div>
    <footer v-if="searchMode" class="search-footer"><span>搜索全部聊天</span><span class="search-keyboard-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭</span></footer>
  </section>
</template>

<style scoped>
.browser-thread-copy { flex: 1; display: grid; min-width: 0; gap: 2px; text-align: start; }
.browser-thread-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; font-weight: 400; }
.desktop-catalog { --catalog-inset: 12px; }
.desktop-catalog h1 { font-size: 15px; }
.desktop-catalog .browser-list { margin-top: 8px; }
.thread-browser { --catalog-inset: clamp(16px, 5vw, 24px); display: flex; flex: 1; flex-direction: column; min-height: 0; height: 100%; background: var(--sidebar); }
.browser-header { display: flex; align-items: center; gap: 12px; padding: calc(var(--safe-top-visible) + var(--toolbar-padding)) var(--catalog-inset) var(--toolbar-padding); }
.browser-header .icon-button { background: var(--panel); color: var(--text); outline-offset: -3px; }
.browser-header .icon-button:hover:not(:disabled) { background: var(--hover); }
h1 { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 21px; font-weight: 650; }
.browser-search { display: flex; align-items: center; gap: 8px; min-height: 46px; margin: 6px var(--catalog-inset) 0; padding-left: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--muted); }
.browser-search > svg { width: 16px; height: 16px; }
.browser-search input { flex: 1; min-width: 0; width: 100%; min-height: 44px; padding: 8px 12px 8px 0; border: 0; outline: 0; background: transparent; color: var(--text); font-size: 16px; }
input::-webkit-search-cancel-button { display: none; }
.browser-search:focus-within { border-color: var(--signal); outline: 2px solid var(--signal); outline-offset: 1px; }
.browser-search input:focus-visible { outline: 0; }
.browser-list { flex: 1; min-height: 0; overflow-y: auto; margin-top: 14px; padding: 0 var(--catalog-inset) max(12px, var(--safe-bottom-visible)); overscroll-behavior-y: contain; overflow-anchor: none; }
.browser-list nav { display: flex; flex-direction: column; }
.browser-list .browser-thread { position: relative; flex: none; height: var(--catalog-row-height); min-height: var(--catalog-row-height); max-height: var(--catalog-row-height); padding-inline: 10px; }
.browser-thread + .browser-thread::before { content: ''; position: absolute; inset: 0 10px auto; border-top: 1px solid var(--border); }
.browser-thread:focus-visible { outline-offset: -3px; }
.browser-thread.selected { background: var(--signal-soft); color: var(--signal); }
.browser-thread :is(.browser-thread-icon, .browser-thread-arrow) { color: var(--muted); }
.browser-thread.selected :is(.browser-thread-icon, .browser-thread-arrow) { color: var(--signal); }
.browser-thread-arrow { width: 14px; height: 14px; }
.browser-state { display: grid; justify-items: start; gap: 12px; padding: clamp(12px, 5vw, 24px) 12px; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.browser-state p { margin: 0; }
.browser-state > svg { width: 38px; height: 38px; padding: 10px; border-radius: 12px; background: var(--signal-soft); color: var(--signal); }
.browser-error { color: var(--error); }
.browser-state .secondary-button { min-height: 44px; font-size: 14px; }
.browser-status { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; margin: 0; color: var(--muted); font-size: 12px; }
.browser-status svg { width: 14px; height: 14px; }
.search-catalog { background: var(--page); }
.search-catalog .browser-search { flex: none; min-height: 68px; margin: 0; padding: 8px 16px 8px 24px; border: 0; border-bottom: 1px solid var(--border); border-radius: 0; background: transparent; }
.search-catalog .browser-search:focus-within { outline: 0; }
.search-catalog .browser-search input { padding-block: 12px; font-size: 20px; }
.search-catalog .browser-search input:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; border-radius: 6px; }
.search-catalog .browser-search .icon-button { color: var(--muted); }
.search-actions { flex: none; padding: 12px 8px 0; }
.search-actions h2, .search-results-heading { margin: 0; padding: 8px 16px; color: var(--muted); font-size: 13px; font-weight: 500; }
.search-results-heading { flex: none; padding: 16px 24px 8px; }
.search-create { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 44px; padding: 10px 16px; border: 0; border-radius: 10px; background: transparent; color: var(--text); text-align: left; font-size: 16px; }
.search-create svg { width: 20px; height: 20px; flex: none; }
.search-create:hover, .search-create:focus-visible { background: var(--hover); }
.search-create:focus-visible { outline-offset: -2px; }
.search-catalog .browser-list { margin: 0; padding: 0 8px 8px; }
.search-catalog .browser-thread { gap: 12px; padding-inline: 16px; border-radius: 10px; }
.search-catalog .browser-thread + .browser-thread::before { content: none; }
.search-catalog .browser-thread-copy { display: flex; align-items: center; gap: 20px; }
.search-catalog .thread-title { flex: 1; min-width: 0; font-size: 15px; font-weight: 400; }
.search-catalog .browser-thread-copy small { max-width: 28%; font-size: 12px; }
.search-catalog .browser-thread-arrow { display: none; }
.search-catalog .browser-thread.selected { background: var(--signal-soft); color: var(--text); }
.search-catalog .browser-thread:hover, .search-catalog .browser-thread:focus-visible { background: var(--hover); }
.search-catalog .browser-thread-icon { width: 18px; height: 18px; flex: none; }
.search-footer { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 10px 24px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
.search-keyboard-hint { display: flex; align-items: center; gap: 6px; }
.search-keyboard-hint kbd { font: inherit; }
@media (max-width: 640px) {
  .search-catalog .browser-search { min-height: 60px; padding-inline: 16px 8px; }
  .search-catalog .browser-search input { font-size: 18px; }
  .search-catalog .browser-thread-copy { display: grid; gap: 2px; }
  .search-catalog .browser-thread-copy small { max-width: 100%; }
  .search-actions h2, .search-results-heading { padding-inline: 16px; }
  .search-catalog .browser-thread, .search-create { padding-inline: 8px; }
  .search-footer { padding-inline: 16px; }
  .search-keyboard-hint { display: none; }
}
</style>
