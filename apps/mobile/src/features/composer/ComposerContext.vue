<script setup lang="ts">
import { computed, defineAsyncComponent, ref, shallowReactive, shallowRef, useId, watch } from 'vue';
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
const searchQuery = computed(() => query.value.trim());
// 只有聊天目录按 UTF-16 长度限制查询，文件路径仍按原词搜索。
const chatQueryTooLong = computed(() => searchQuery.value.length > 200);
const searchInput = ref<HTMLInputElement>();
const results = ref<HTMLElement>();
const browsingResults = ref(false);
const selectedKey = ref('');
const loading = ref(false);
const error = ref('');
const contextRetry = ref(0);
const catalog = shallowRef<ContextCatalog>({ plugins: [], browserTabs: [], files: [] });
const chatsByKey = shallowReactive(new Map<string, { entry: ContextEntry; offset: number }>());
// 补页只追加新聊天，按偏移反查行键时复用已载页的顺序。
const chatKeys: string[] = [];
// 文件未命中时保持同一个空值，加载和重试无需重建聊天列表与键盘索引。
const matchingFiles = computed(() => catalog.value.files.length ? catalog.value.files : undefined);
const filesAndChats = computed(() => {
  const files = matchingFiles.value;
  if (!chatsByKey.size) return files ?? [];
  const items = files ? [...files] : [];
  for (const chat of chatsByKey.values()) items.push(chat.entry);
  return items;
});
const chatError = ref('');
const chatLoading = ref(false);
const inlineLoading = computed(() => inline.value && (loading.value || chatLoading.value));
const chatCursor = ref<string | null>(null);
const chatAction = computed(() => {
  if (chatLoading.value && (chatCursor.value || selectedKey.value === 'more')) return '正在查找…';
  if (chatError.value) return '重试聊天搜索';
  return chatCursor.value ? '继续搜索聊天' : '';
});
const contextError = computed(() => error.value || catalog.value.fileMessage);
const catalogSections = computed(() => {
  const groups = [
    { id: 'plugins', title: '插件', items: catalog.value.plugins, empty: catalog.value.pluginMessage || '没有匹配的已启用插件' },
    { id: 'browser', title: '标签页', items: catalog.value.browserTabs, empty: catalog.value.browserMessage || '没有匹配的浏览器标签页' },
    { id: 'files', title: '文件和聊天', items: catalog.value.files,
      empty: searchQuery.value ? '没有匹配的文件或聊天' : '输入名称以查找文件或聊天' },
  ];
  return groups.filter(section => section.id === 'files' || (!loading.value && !error.value && catalog.value.mode !== 'references'));
});
const sections = computed(() => {
  const groups = catalogSections.value
    .map(group => group.id === 'files' ? { ...group, items: filesAndChats.value } : group)
    .sort((a, b) => Number(b.items.length > 0) - Number(a.items.length > 0));
  let offset = 0;
  return groups.map(group => {
    const start = offset;
    offset += group.items.length;
    return { ...group, start };
  });
});
const icons = { plugin: Connection, file: Document, browser: Monitor, thread: ChatLineRound };

// 桌面浮层发出关闭通知时搜索框可能还在，等本次点击完成再判断焦点去向。
watch(() => props.open, (open, _, cleanup) => {
  if (open || !props.anchor) return;
  searchText.value = '';
  if (!searchInput.value) return;
  const frame = requestAnimationFrame(() => {
    if (document.activeElement === document.body) emit('after-close');
  });
  cleanup(() => cancelAnimationFrame(frame));
});
function afterSheetClose() {
  if (props.anchor) return;
  searchText.value = '';
  emit('after-close');
}

// 已有聊天按自身目录查询，项目资料补齐不改变文件来源。
const contextTarget = computed(() => {
  const target: Record<string, string> = {};
  if (props.threadId) target.threadId = props.threadId;
  else if (props.projectId) {
    target.projectId = props.projectId;
    if (props.sourceThreadId) target.sourceThreadId = props.sourceThreadId;
  }
  return target;
});
watch([
  searchQuery, contextRetry, () => props.open, contextTarget, () => props.commands !== undefined,
], ([search, retry, open, target], [previousSearch, previousRetry], cleanup) => {
  catalog.value = { mode: catalog.value.mode, plugins: [], browserTabs: [], files: [] };
  loading.value = false;
  error.value = '';
  if (!open || props.commands) return;
  loading.value = true;
  const controller = new AbortController();
  const retrying = search === previousSearch && retry !== previousRetry;
  const timer = setTimeout(async () => {
    try {
      const params = new URLSearchParams({ query: search, ...target });
      const result = await request<ContextCatalog>('/api/context?' + params.toString(), { signal: controller.signal });
      if (!controller.signal.aborted) catalog.value = result;
    } catch (failure) { if (!controller.signal.aborted) error.value = (failure as Error).message; }
    finally { if (!controller.signal.aborted) loading.value = false; }
  }, search && !retrying ? 150 : 0);
  cleanup(() => { clearTimeout(timer); controller.abort(); });
}, { immediate: true });

let chatController: AbortController | undefined;
watch([() => props.open, () => props.threadId, searchQuery, () => props.commands !== undefined], ([open, , search], _, cleanup) => {
  if (selectedKey.value === 'more' || selectedKey.value === 'retry') selectedKey.value = '';
  browsingResults.value = false;
  chatKeys.length = 0;
  chatsByKey.clear();
  chatCursor.value = null;
  chatError.value = '';
  chatLoading.value = open && !props.commands && !!search && !chatQueryTooLong.value;
  if (!chatLoading.value) return;
  const timer = setTimeout(loadChats, 150);
  cleanup(() => {
    clearTimeout(timer);
    chatController?.abort();
    chatController = undefined;
  });
}, { immediate: true });

function continueChats(event?: MouseEvent) {
  if (event) focusSearch(event);
  if (!event?.detail) selectedKey.value = 'more';
  void loadChats();
}

async function loadChats() {
  if (chatController) return;
  const controller = new AbortController();
  chatController = controller;
  chatLoading.value = true;
  chatError.value = '';
  const params = new URLSearchParams({ query: searchQuery.value });
  if (chatCursor.value) params.set('cursor', chatCursor.value);
  try {
    const page = await request<{ threads: DesktopThread[]; nextCursor: string | null }>('/api/thread-catalog?' + params, { signal: controller.signal });
    if (controller.signal.aborted) return;
    let firstNewKey: string | undefined;
    for (const thread of page.threads) {
      const key = 'thread:' + thread.id;
      if (thread.id === props.threadId || chatsByKey.has(key)) continue;
      chatsByKey.set(key, { entry: threadContext(thread), offset: chatKeys.length });
      chatKeys.push(key);
      firstNewKey ??= key;
    }
    chatCursor.value = page.nextCursor;
    if (selectedKey.value === 'more' && firstNewKey) selectedKey.value = firstNewKey;
  } catch (failure) { if (!controller.signal.aborted) chatError.value = (failure as Error).message; }
  finally {
    if (!controller.signal.aborted) {
      chatLoading.value = false;
      chatController = undefined;
    }
  }
}

const entries = computed(() => {
  const populated = sections.value.filter(section => section.items.length);
  return populated.length === 1 ? populated[0].items : populated.flatMap(section => section.items);
});
const candidates = computed(() => props.commands ?? entries.value);
// 展示时仅把空组移到末尾。按原分组顺序索引目录，聊天补页沿用目录行键和位置。
const candidateIndex = computed(() => {
  const groups = props.commands ? [props.commands] : catalogSections.value.map(section => section.items);
  const keys: string[] = [];
  const positions = new Map<string, number>();
  for (const items of groups) {
    for (const entry of items) {
      const key = ('kind' in entry ? entry.kind : 'command') + ':' + entry.id;
      positions.set(key, keys.length);
      keys.push(key);
    }
  }
  const chatStart = keys.length;
  function keyAt(index: number) {
    return index < chatStart ? keys[index] : chatKeys[index - chatStart];
  }
  return { keyAt, positions, chatStart };
});
// 操作项单独计数，加载和重试不重建候选索引。内联从首项向上可到顶部的文件重试。
const inlineRetry = computed(() => inline.value && (!!contextError.value || (loading.value && selectedKey.value === 'retry')));
const optionCount = computed(() => candidates.value.length + (chatAction.value ? 1 : 0) + (inlineRetry.value ? 1 : 0));
const retryIndex = computed(() => inlineRetry.value ? optionCount.value - 1 : undefined);
const selectedIndex = computed(() => {
  if (selectedKey.value === 'more' && chatAction.value) return candidates.value.length;
  if (selectedKey.value === 'retry') return retryIndex.value;
  const chat = chatsByKey.get(selectedKey.value);
  if (chat) return candidateIndex.value.chatStart + chat.offset;
  return candidateIndex.value.positions.get(selectedKey.value);
});
const highlighted = computed(() => selectedIndex.value ?? 0);
const retryHighlighted = computed(() => highlighted.value === retryIndex.value);
const activeOption = computed(() => {
  if (retryHighlighted.value) return titleId + '-retry';
  return optionCount.value ? titleId + '-option-' + highlighted.value : undefined;
});

// 新聊天切换项目或来源时聊天列表可能不变，直接选中保留下来的首项。
function selectFirstCandidate() {
  selectedKey.value = candidateIndex.value.keyAt(0) ?? '';
}
watch([() => props.open, contextTarget, () => props.commands !== undefined], selectFirstCandidate);
// 换词后只保留标识，等两路结果返回。选择和确认始终从当前列表读取。
watch([candidates, loading, chatLoading], () => {
  if (!optionCount.value && results.value) results.value.scrollTop = 0;
  if (selectedKey.value && (selectedIndex.value !== undefined || loading.value || chatLoading.value)) return;
  selectFirstCandidate();
});
function revealActiveOption() {
  const option = activeOption.value;
  const list = results.value;
  if (!option || browsingResults.value || !list) return;
  const active = list.ownerDocument.getElementById(option);
  if (active && list.contains(active)) active.scrollIntoView({ block: 'nearest' });
}
// 同一活动项也可能被上方的提示推移。补页错误只影响它下方的操作按钮。
watch([
  activeOption, browsingResults, inlineLoading, () => !!contextError.value,
  () => selectedKey.value === 'more' && !!chatError.value,
], revealActiveOption, { flush: 'post' });

// 结果区到达最小高度后，桌面浮层内的内容区仍可能继续缩短。
watch(() => props.open && props.anchor && !inline.value ? results.value?.parentElement : null, (sheet, _, cleanup) => {
  if (!sheet) return;
  let height = 0;
  const observer = new ResizeObserver(([entry]) => {
    const nextHeight = entry.contentRect.height;
    if (nextHeight < height && searchInput.value?.matches(':focus')) revealActiveOption();
    height = nextHeight;
  });
  observer.observe(sheet);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

function focusSearch(event: MouseEvent) {
  browsingResults.value = event.detail !== 0;
  if (event.detail === 0) searchInput.value?.focus({ preventScroll: true });
}
function retryContext(event?: MouseEvent) {
  if (loading.value) return;
  if (event) focusSearch(event);
  if (inline.value && !event?.detail) selectedKey.value = 'retry';
  contextRetry.value++;
}
function navigate(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
  const count = optionCount.value;
  if (event.key === 'Enter' || (inline.value && event.key === 'Tab' && count)) {
    event.preventDefault();
    if (event.repeat) return;
    browsingResults.value = false;
    const command = props.commands?.[highlighted.value];
    const entry = entries.value[highlighted.value];
    if (command) emit('command', command.id);
    else if (entry) select(entry);
    else if (retryHighlighted.value) retryContext();
    else if (chatAction.value) continueChats();
  } else if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault();
    if (!count) return;
    browsingResults.value = false;
    const index = (highlighted.value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
    selectedKey.value = candidateIndex.value.keyAt(index) ?? (index === retryIndex.value ? 'retry' : 'more');
  }
}
defineExpose({ navigate, activeOption, titleId });
function select(entry: ContextEntry) { emit('select', entry.mention); }
</script>

<template>
  <component :is="inline ? 'div' : anchor ? DesktopComposerPopover : NativeSheet"
    v-bind="inline ? { class: 'inline-candidates' } : { anchor, open, labelledby: titleId, panelClass: 'settings-modal' }"
    @close="emit('close')" @after-close="afterSheetClose">
      <section class="context-sheet" @mousedown="inline && $event.preventDefault()">
        <template v-if="!inline">
          <header class="modal-heading">
            <h2 :id="titleId">添加上下文</h2>
            <button type="button" class="icon-button" aria-label="关闭上下文选择" :autofocus="!searchFirst"
              @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="emit('close')"><Close /></button>
          </header>
          <label class="context-search">
            <Search />
            <input ref="searchInput" v-model="query" @keydown="navigate($event)" :aria-controls="titleId + '-results'" :aria-activedescendant="activeOption"
              :aria-label="catalog.mode === 'references' ? '搜索文件或聊天' : '搜索插件、文件或聊天'"
              :placeholder="catalog.mode === 'references' ? '搜索文件或聊天' : '搜索插件、文件或聊天'" autocomplete="off" :autofocus="searchFirst" />
            <span v-if="loading || chatLoading" class="context-loading" role="status" aria-label="正在查找" />
          </label>
          <p v-if="catalog.mode === 'references'" class="context-empty">文件和聊天会作为文字引用加入消息，由当前聊天读取。</p>
        </template>
        <div :id="titleId + '-results'" ref="results" class="context-results" :aria-busy="loading || chatLoading"
          :role="inline ? 'listbox' : 'group'" :aria-label="commands ? '输入命令' : '上下文候选'"
          @pointerdown="browsingResults = true" @wheel.passive="browsingResults = true">
          <template v-if="commands">
            <button v-for="(command, index) in commands" :id="titleId + '-option-' + index" :key="command.id"
              type="button" class="context-result command-result" role="option" :class="{ highlighted: index === highlighted }" :aria-selected="index === highlighted"
              @click="emit('command', command.id)"><strong>/{{ command.id }}</strong><span>{{ command.label }}</span></button>
          </template>
          <template v-else>
            <p v-if="inlineLoading" class="context-empty" role="status">正在查找…</p>
            <div v-if="contextError || inlineRetry" class="context-error">
              <span v-if="contextError" role="alert">{{ contextError }}</span>
              <button type="button" class="text-button" :role="inline ? 'option' : undefined"
                :id="inline ? titleId + '-retry' : undefined" :class="{ highlighted: retryHighlighted }"
                :aria-selected="inline ? retryHighlighted : undefined" :disabled="loading"
                @mousedown.prevent @click="retryContext">重新读取上下文</button>
            </div>
            <section v-for="section in sections" :key="section.id" class="context-section" :aria-labelledby="titleId + '-' + section.id">
              <h3 :id="titleId + '-' + section.id">{{ section.title }}</h3>
              <!-- 空插件和标签页分组不覆盖行缓存，文件和聊天清空时仍更新缓存。 -->
              <template v-if="section.id === 'files' || section.items.length">
                <button v-for="(entry, index) in section.items" :key="candidateIndex.keyAt(section.start + index)"
                  v-memo="[entry, section.start + index, inline, highlighted === section.start + index]"
                  type="button" class="context-result" :role="inline ? 'option' : undefined" :id="titleId + '-option-' + (section.start + index)"
                  :class="{ highlighted: highlighted === section.start + index }" :aria-selected="inline ? highlighted === section.start + index : undefined"
                  :title="entry.description" @click="select(entry)">
                  <component :is="icons[entry.kind]" class="context-entry-icon" />
                  <span class="context-result-copy"><strong>{{ entry.label }}</strong><small>{{ entry.description }}</small></span>
                </button>
              </template>
              <p v-if="section.id === 'files' && chatQueryTooLong" class="context-empty" role="status">
                <template v-if="!loading && !contextError && !section.items.length">没有匹配的文件。</template>请将搜索词缩短到 200 字以内以搜索聊天。
              </p>
              <template v-else-if="section.id === 'files' && chatAction">
                <p v-if="chatError" class="context-error" role="alert">聊天搜索：{{ chatError }}</p>
                <button :id="titleId + '-option-' + entries.length" type="button" class="context-result chat-action"
                  :class="{ highlighted: highlighted === entries.length }" :role="inline ? 'option' : undefined"
                  :aria-selected="inline ? highlighted === entries.length : undefined" :disabled="chatLoading" @mousedown.prevent @click="continueChats">
                  {{ chatAction }}
                </button>
              </template>
              <p v-else-if="!section.items.length && !loading && (section.id !== 'files' || (!chatLoading && !contextError))" class="context-empty">{{ section.empty }}</p>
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
.context-result.highlighted, .context-error button.highlighted { background: var(--selected); }
.inline-candidates .context-error button { padding-inline: 8px; border-radius: 10px; }
@media (pointer: coarse) {
  .inline-candidates .context-result, .composer-popover .context-result { min-height: 44px; }
}
.command-result strong { min-width: 106px; font-size: 14px; font-weight: 550; }
.command-result span { color: var(--muted); font-size: 13px; }
.composer-popover .context-sheet {
  max-width: calc(min(var(--reka-popover-trigger-width), 100vw - 24px) - 40px);
  max-height: min(420px, var(--reka-popover-content-available-height) - 30px);
}

.context-sheet { display: flex; flex-direction: column; max-height: min(560px, calc(var(--app-height, 100dvh) - var(--safe-top-visible) - 82px)); min-height: 0; }
.context-sheet:has(.context-search) { overflow-y: auto; overscroll-behavior: contain; }
.context-sheet .modal-heading { position: static; flex: none; }
.context-sheet .context-search { position: sticky; top: 3px; z-index: 1; display: flex; flex: none; align-items: center; gap: 8px; min-height: 48px; margin: 4px 0 12px; padding: 0 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); }
.context-search > svg { width: 17px; height: 17px; color: var(--signal); flex: none; }
.context-search input { min-width: 0; min-height: 44px; width: 100%; padding: 10px 0; border: 0; outline: none; background: none; color: var(--text); font-size: 16px; }
.context-search input::placeholder { color: var(--muted); }
.context-search:focus-within { outline: 2px solid var(--signal); outline-offset: -2px; }
.context-search input:focus-visible { outline: none; }
.context-loading { width: 13px; height: 13px; flex: none; border: 1.5px solid var(--muted); border-right-color: transparent; border-radius: 50%; animation: context-spin .8s linear infinite; }
.context-results { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.context-search ~ .context-results { min-height: 90px; overscroll-behavior: auto; }
.chat-action { justify-content: center; font-size: 14px; }
.context-section + .context-section { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 12px; }
.context-section h3 { margin: 6px 10px; font-size: 13px; font-weight: 600; color: var(--muted); }
.context-result { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 52px; padding: 8px 10px; border: 0; border-radius: 10px; background: none; color: var(--text); text-align: left; }
.context-result:hover, .context-result:focus-visible { background: var(--hover); }
.context-entry-icon { flex: none; width: 18px; height: 18px; color: var(--signal); }
.context-result-copy { display: block; flex: 1 1 auto; min-width: 0; }
.context-result strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 500; line-height: 1.6; }
.context-result small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 12px; line-height: 1.6; }
.context-empty { margin: 10px 10px 6px; color: var(--muted); font-size: 13px; line-height: 1.6; }
.context-error { overflow-wrap: anywhere; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding: 10px; color: var(--error); font-size: 13px; line-height: 1.6; }
.context-error > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.context-error button { min-height: 44px; flex: none; font-size: 13px; }
button:focus-visible { outline: 2px solid var(--text); outline-offset: -2px; }
@keyframes context-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .context-loading { animation: none; } }
</style>
