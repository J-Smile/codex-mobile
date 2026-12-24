<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, useId, watch } from 'vue';
import { ChatLineRound, Close, Connection, Document, Monitor, Search } from '@element-plus/icons-vue';
import { request } from '../../api';
import { threadContext } from './composerContext';
import type { ContextCatalog, ContextEntry } from './composerContext';
import type { DesktopThread } from '../../types';
import NativeSheet from '../../components/NativeSheet.vue';

const DesktopComposerPopover = defineAsyncComponent(() => import('./DesktopComposerPopover.vue'));
const props = defineProps<{ anchor?: HTMLElement; inlineQuery?: string; commands?: { id: string; label: string }[];
  open: boolean; searchFirst: boolean; threadId?: string; projectId?: string; sourceThreadId?: string }>();
const emit = defineEmits<{ close: []; select: [mention: string]; command: [id: string]; 'after-close': [] }>();
const titleId = useId();
const searchText = ref('');
const inline = computed(() => props.inlineQuery !== undefined);
const query = computed({
  get: () => props.inlineQuery ?? searchText.value,
  set: value => { searchText.value = value; },
});
watch(() => props.open, open => { if (!open && props.anchor) searchText.value = ''; });
const results = ref<HTMLElement>();
const highlighted = ref(0);
const loading = ref(false);
const error = ref('');
const retry = ref(0);
const catalog = ref<ContextCatalog>({ plugins: [], browserTabs: [], files: [] });
const chatResults = ref<ContextEntry[]>([]);
const chatError = ref('');
const chatLoading = ref(false);
const sections = computed(() => [
  { id: 'plugins', title: '插件', items: catalog.value.plugins, empty: catalog.value.pluginMessage || '没有匹配的已启用插件' },
  { id: 'browser', title: '标签页', items: catalog.value.browserTabs, empty: catalog.value.browserMessage || '没有匹配的浏览器标签页' },
  { id: 'files', title: '文件和聊天', items: [...catalog.value.files, ...chatResults.value],
    empty: catalog.value.fileMessage || (query.value.trim() ? '没有匹配的文件或聊天' : '输入名称以查找文件或聊天') },
].filter((section) => section.id === 'files' || (!loading.value && !error.value && catalog.value.mode !== 'references'))
  .sort((a, b) => Number(b.items.length > 0) - Number(a.items.length > 0)));
const icons = { plugin: Connection, file: Document, browser: Monitor, thread: ChatLineRound };

watch([() => props.open, () => props.threadId, () => props.projectId, query, retry, () => props.commands !== undefined, () => props.sourceThreadId], ([open, threadId, projectId, search, , , sourceThreadId], _, cleanup) => {
  catalog.value = { mode: catalog.value.mode, plugins: [], browserTabs: [], files: [] };
  loading.value = false;
  error.value = '';
  if (!open || props.commands) return;
  loading.value = true;
  const controller = new AbortController();
  const timer = setTimeout(async () => {
    try {
      const params = new URLSearchParams({ query: search });
      if (threadId) params.set('threadId', threadId);
      else if (projectId) {
        params.set('projectId', projectId);
        if (sourceThreadId) params.set('sourceThreadId', sourceThreadId);
      }
      const result = await request<ContextCatalog>('/api/context?' + params.toString(), { signal: controller.signal });
      if (!controller.signal.aborted) catalog.value = result;
    } catch (failure) { if (!controller.signal.aborted) error.value = (failure as Error).message; }
    finally { if (!controller.signal.aborted) loading.value = false; }
  }, search.trim() ? 150 : 0);
  cleanup(() => { clearTimeout(timer); controller.abort(); });
}, { immediate: true });

watch([() => props.open, () => props.threadId, query, retry, () => props.commands !== undefined], ([open, threadId, search], _, cleanup) => {
  chatResults.value = [];
  chatError.value = '';
  chatLoading.value = false;
  if (!open || props.commands || !search.trim()) return;
  const controller = new AbortController();
  chatLoading.value = true;
  const timer = setTimeout(async () => {
    try {
      const result = await request<{ threads: DesktopThread[] }>('/api/thread-catalog?' + new URLSearchParams({ query: search.trim() }), { signal: controller.signal });
      if (!controller.signal.aborted) chatResults.value = result.threads.filter(thread => thread.id !== threadId).map(threadContext);
    } catch (failure) { if (!controller.signal.aborted) chatError.value = (failure as Error).message; }
    finally { if (!controller.signal.aborted) chatLoading.value = false; }
  }, 150);
  cleanup(() => { clearTimeout(timer); controller.abort(); });
}, { immediate: true });

const entries = computed(() => sections.value.flatMap(section => section.items));
const candidates = computed(() => props.commands ?? entries.value);
const activeOption = computed(() => candidates.value.length ? titleId + '-option-' + highlighted.value : undefined);
watch(candidates, () => {
  highlighted.value = 0;
  if (results.value) results.value.scrollTop = 0;
});
function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
  const count = candidates.value.length;
  if (event.key === 'Enter' || (inline.value && event.key === 'Tab' && count)) {
    event.preventDefault();
    if (event.repeat) return;
    const command = props.commands?.[highlighted.value];
    const entry = entries.value[highlighted.value];
    if (command) emit('command', command.id);
    else if (entry) select(entry);
  } else if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault();
    if (!count) return;
    highlighted.value = (highlighted.value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
    void nextTick(() => results.value?.querySelector('.highlighted')?.scrollIntoView({ block: 'nearest' }));
  }
}
defineExpose({ navigate, activeOption, titleId });
function select(entry: ContextEntry) { emit('select', entry.mention); }
</script>

<template>
  <component :is="inline ? 'div' : anchor ? DesktopComposerPopover : NativeSheet"
    v-bind="inline ? { class: 'inline-candidates' } : { anchor, open, labelledby: titleId, panelClass: 'settings-modal' }"
    @close="emit('close')" @after-close="query = ''; emit('after-close')">
      <section class="context-sheet" @mousedown="inline && $event.preventDefault()">
        <template v-if="!inline">
          <header class="modal-heading"><h2 :id="titleId">添加上下文</h2><button type="button" class="icon-button" aria-label="关闭上下文选择" :autofocus="!searchFirst" @click="emit('close')"><Close /></button></header>
          <label class="context-search"><Search /><input v-model="query" @keydown="anchor && navigate($event)" :aria-label="catalog.mode === 'references' ? '搜索文件或聊天' : '搜索插件、文件或聊天'" :placeholder="catalog.mode === 'references' ? '搜索文件或聊天' : '搜索插件、文件或聊天'" autocomplete="off" :autofocus="searchFirst" /><span v-if="loading || chatLoading" class="context-loading" role="status" aria-label="正在查找" /></label>
          <p v-if="catalog.mode === 'references'" class="context-empty">文件和聊天会作为文字引用加入消息，由当前聊天读取。</p>
        </template>
        <div :id="titleId + '-results'" ref="results" class="context-results" :aria-busy="loading || chatLoading" :role="inline ? 'listbox' : 'group'" :aria-label="commands ? '输入命令' : '上下文候选'">
          <template v-if="commands">
            <button v-for="(command, index) in commands" :id="titleId + '-option-' + index" :key="command.id"
              type="button" class="context-result command-result" role="option" :class="{ highlighted: index === highlighted }" :aria-selected="index === highlighted"
              @click="emit('command', command.id)"><strong>/{{ command.id }}</strong><span>{{ command.label }}</span></button>
          </template>
          <template v-else>
            <p v-if="inline && (loading || chatLoading)" class="context-empty" role="status">正在查找…</p>
            <div v-if="error" class="context-error" role="alert"><span>{{ error }}</span><button type="button" class="text-button" @click="retry++">重新读取上下文</button></div>
            <div v-if="chatError" class="context-error" role="alert"><span>聊天搜索：{{ chatError }}</span><button type="button" class="text-button" @click="retry++">重试聊天搜索</button></div>
            <section v-for="section in sections" :key="section.id" class="context-section" :aria-labelledby="titleId + '-' + section.id">
              <h3 :id="titleId + '-' + section.id">{{ section.title }}</h3>
              <button v-for="entry in section.items" :key="entry.id" type="button" class="context-result" :role="inline ? 'option' : undefined"
                :id="titleId + '-option-' + entries.indexOf(entry)" :class="{ highlighted: (inline || anchor) && entries[highlighted] === entry }" :aria-selected="inline ? entries[highlighted] === entry : undefined"
                :title="entry.description" @click="select(entry)">
                <component :is="icons[entry.kind]" class="context-entry-icon" />
                <span class="context-result-copy"><strong>{{ entry.label }}</strong><small>{{ entry.description }}</small></span>
              </button>
              <p v-if="!section.items.length && !loading && (section.id !== 'files' || !chatLoading)" class="context-empty">{{ section.empty }}</p>
            </section>
          </template>
        </div>
      </section>
  </component>
</template>

<style scoped>
.inline-candidates {
  position: absolute; bottom: calc(100% + 8px); inset-inline: 0; z-index: 36;
  max-height: max(88px, var(--app-height, 100dvh) - var(--chat-top, 80px) - 100% - 30px);
  display: flex; flex-direction: column;
  padding: 6px; background: var(--page); border-radius: 14px;
  box-shadow: inset 0 0 0 1px var(--border), 0 6px 22px rgb(0 0 0 / .1);
}
.inline-candidates .context-sheet { max-height: min(320px, 40dvh); }
.inline-candidates .context-result, .composer-popover .context-result { min-height: 38px; padding-block: 6px; }
.context-result.highlighted { background: var(--selected); }
@media (pointer: coarse) {
  .inline-candidates .context-result, .composer-popover .context-result { min-height: 44px; }
}
.command-result strong { min-width: 106px; font-size: 14px; font-weight: 550; }
.command-result span { color: var(--muted); font-size: 13px; }
.composer-popover .context-sheet { max-height: min(420px, var(--reka-popover-content-available-height) - 30px); }

.context-sheet { display: flex; flex-direction: column; max-height: min(560px, calc(var(--app-height, 100dvh) - var(--safe-top-visible) - 82px)); min-height: 0; }
.context-sheet .modal-heading { flex: none; }
.context-sheet .context-search { display: flex; flex: none; align-items: center; gap: 8px; min-height: 48px; margin: 4px 0 12px; padding: 0 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); }
.context-search > svg { width: 17px; height: 17px; color: var(--signal); flex: none; }
.context-search input { min-width: 0; min-height: 44px; width: 100%; padding: 10px 0; border: 0; outline: none; background: none; color: var(--text); font-size: 16px; }
.context-search input::placeholder { color: var(--muted); }
.context-search:focus-within { outline: 2px solid var(--signal); outline-offset: 1px; }
.context-search input:focus-visible { outline: none; }
.context-loading { width: 13px; height: 13px; flex: none; border: 1.5px solid var(--muted); border-right-color: transparent; border-radius: 50%; animation: context-spin .8s linear infinite; }
.context-results { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.context-section + .context-section { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 12px; }
.context-section h3 { margin: 6px 10px; font-size: 13px; font-weight: 600; color: var(--muted); }
.context-result { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 52px; padding: 8px 10px; border: 0; border-radius: 10px; background: none; color: var(--text); text-align: left; }
.context-result:hover, .context-result:focus-visible { background: var(--hover); }
.context-entry-icon { flex: none; width: 18px; height: 18px; color: var(--signal); }
.context-result-copy { display: block; min-width: 0; }
.context-result strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 500; line-height: 1.6; }
.context-result small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 12px; line-height: 1.6; }
.context-empty { margin: 10px 10px 6px; color: var(--muted); font-size: 13px; line-height: 1.6; }
.context-error { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding: 10px; color: var(--error); font-size: 13px; line-height: 1.6; }
.context-error > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.context-error button { min-height: 44px; flex: none; font-size: 13px; }
button:focus-visible { outline: 2px solid var(--text); outline-offset: -2px; }
@keyframes context-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .context-loading { animation: none; } }
</style>
