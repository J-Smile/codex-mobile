<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, type ComputedRef, type VNode } from 'vue';
import { ArrowLeft, Search, X } from '@lucide/vue';
import type { Turn, ThreadItem } from '../../types';
import { navigationMessages } from './itemPresentation';
import { flushPendingMarkdown } from './preview/markdownRenderThrottle';

const props = defineProps<{ turns: Turn[]; resolve: (item: ThreadItem) => ThreadItem; desktop?: boolean; readingTurn?: string; more: boolean; loading: boolean; error: string; canReturn: boolean }>();
const emit = defineEmits<{ locate: [turnId: string, rowId: string]; back: [trigger?: HTMLElement]; older: [] }>();
const root = ref<HTMLElement>();
const rail = ref<HTMLElement>();
const field = ref<HTMLInputElement>();
const open = ref(false);
const all = ref(false);
const query = ref('');
const cursor = ref(0);
const selectedPrompt = ref('');
const preview = ref('');
type NavigationRows = ReturnType<typeof navigationMessages>;
type SearchResult = NavigationRows[number] & { before: string; match: string; after: string };
const includeReplies = computed(() => open.value && all.value);
watch(includeReplies, visible => { if (visible) flushPendingMarkdown(); });
// 流式合并保留未改轮次的引用。每轮只订阅自己的详情，查找和提问刻度共用同一次提取。
let rowsByTurn = new WeakMap<Turn, ComputedRef<NavigationRows>>();
// 追加回复会换轮次对象，未变的提问仍沿用原内容数组，迟到详情和更正则换用新数组。
let questionTextByContent = new WeakMap<unknown[], string>();
const rows = computed<NavigationRows>((previous = []) => {
  if (!props.desktop && !open.value) return [];
  let list: NavigationRows | undefined;
  let length = 0;
  for (const turn of props.turns) {
    let messages = rowsByTurn.get(turn);
    if (!messages) {
      messages = computed(() => navigationMessages([turn], includeReplies.value, props.resolve, questionTextByContent));
      rowsByTurn.set(turn, messages);
    }
    // 首处变化才复制前缀，之后同位置未变的行仍复用原来的匹配缓存。
    for (const row of messages.value) {
      const before = previous[length];
      if (row === before || (before && row.turnId === before.turnId && row.rowId === before.rowId
        && row.own === before.own && row.text === before.text)) {
        list?.push(before);
      } else {
        list ??= previous.slice(0, length);
        list.push(row);
      }
      length++;
    }
  }
  return list ?? (length === previous.length ? previous : previous.slice(0, length));
});
const prompts = computed<NavigationRows>(previous => {
  if (!props.desktop) return [];
  // 查找期间保留隐藏刻度和原入口，关闭时再按最新正文更新提问。
  return open.value ? previous ?? [] : rows.value;
});
const current = computed(() => {
  if (!props.desktop || open.value) return;
  const list = prompts.value;
  const turnId = props.readingTurn;
  if (!turnId) return list.at(-1);
  // 同一轮的提问连续排列。从最新轮往前找，未选中具体提问时沿用该轮第一条。
  let first: NavigationRows[number] | undefined;
  for (let index = list.length - 1; index >= 0; index--) {
    const row = list[index]!;
    if (row.turnId === turnId) {
      if (row.rowId === selectedPrompt.value) return row;
      first = row;
    } else if (first) break;
  }
  return first ?? list.at(-1);
});
const matchMessage = computed(() => {
  if (!open.value) return;
  // 换词时复用未变行的小写正文，每行只留当前词的结果。关闭查找后整张表随匹配函数释放。
  const matches = new WeakMap<NavigationRows[number], { keyword: string; lowercase: string | undefined; result: SearchResult | null }>();
  return (row: NavigationRows[number], keyword: string) => {
    const cached = matches.get(row);
    if (cached?.keyword === keyword) return cached.result;
    const lowercase = keyword ? cached?.lowercase ?? row.text.toLowerCase() : undefined;
    const hit = lowercase?.indexOf(keyword) ?? 0;
    const start = Math.max(0, hit - 18);
    const result = hit < 0 ? null : { ...row, before: (start ? '…' : '') + row.text.slice(start, hit),
      match: row.text.slice(hit, hit + keyword.length), after: row.text.slice(hit + keyword.length, hit + keyword.length + 120) };
    matches.set(row, { keyword, lowercase, result });
    return result;
  };
});
const results = computed<SearchResult[]>((previous = []) => {
  const messages = rows.value;
  const match = matchMessage.value;
  if (!match) return [];
  const keyword = query.value.trim().toLowerCase();
  let list: SearchResult[] | undefined;
  let length = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const result = match(messages[index]!, keyword);
    if (!result) continue;
    if (!list && result !== previous[length]) list = previous.slice(0, length);
    list?.push(result);
    length++;
  }
  return list ?? (length === previous.length ? previous : previous.slice(0, length));
});
let opener: HTMLElement | undefined;
function close(restore = false) {
  open.value = false;
  preview.value = '';
  const trigger = opener;
  opener = undefined;
  if (restore && trigger) void nextTick(() => {
    if (!open.value && root.value && trigger.isConnected && document.activeElement === document.body) {
      trigger.focus({ preventScroll: true });
    }
  });
}
async function find(onlyMine = false, trigger?: HTMLElement) {
  if (!open.value) opener = trigger || document.activeElement as HTMLElement;
  preview.value = '';
  all.value = !onlyMine;
  open.value = true;
  if (!query.value) cursor.value = 0;
  await nextTick();
  field.value?.focus({ preventScroll: true });
  field.value?.select();
}
function jump(row: NavigationRows[number]) {
  if (!row.own) flushPendingMarkdown();
  selectedPrompt.value = row.rowId;
  if (open.value) close(true);
  else preview.value = '';
  emit('locate', row.turnId, row.rowId);
}
function back(event: MouseEvent) {
  emit('back', (event.currentTarget as HTMLElement | null) ?? undefined);
}
function escape(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  event.stopPropagation();
  close(true);
}
function railKeys(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const target = event.target as HTMLElement;
    const next = event.key === 'ArrowDown' ? target.nextElementSibling : target.previousElementSibling;
    if (next instanceof HTMLButtonElement) {
      next.focus({ preventScroll: true });
      revealTick(next);
    }
  }
}
function revealTick(tick?: HTMLElement | null) {
  const list = rail.value;
  if (!list || !tick || !list.clientHeight) return;
  const head = list.firstElementChild?.clientHeight || 0;
  if (tick.offsetTop < list.scrollTop + head) list.scrollTop = tick.offsetTop - head;
  else if (tick.offsetTop + tick.offsetHeight > list.scrollTop + list.clientHeight) {
    list.scrollTop = tick.offsetTop + tick.offsetHeight - list.clientHeight;
  }
}
function keys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  const size = results.value.length;
  if (!size) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    if (event.repeat) return;
    if (event.shiftKey) cursor.value = (cursor.value + size - 1) % size;
    jump(results.value[cursor.value]!);
    if (!event.shiftKey) cursor.value = (cursor.value + 1) % size;
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    cursor.value = (cursor.value + (event.key === 'ArrowDown' ? 1 : size - 1)) % size;
  }
}
function outside(event: Event) {
  if (!root.value?.contains(event.target as Node) && !(event.target as Element)?.closest?.('[aria-controls="chat-find"]')) close();
}
async function focusAfterOlder({ el }: VNode) {
  if (!open.value || document.activeElement !== el) return;
  await nextTick();
  if (!open.value || document.activeElement !== document.body) return;
  // 末页没有命中时回到已选范围，避免聚焦输入框唤起软键盘。
  const target = results.value.length ? '.match-current' : '.find-meta button[aria-pressed="true"]';
  root.value?.querySelector<HTMLButtonElement>(target)?.focus();
}
watch(open, visible => {
  if (visible) document.addEventListener('pointerdown', outside);
  else {
    document.removeEventListener('pointerdown', outside);
    if (!props.desktop) {
      rowsByTurn = new WeakMap();
      questionTextByContent = new WeakMap();
    }
  }
});
// 手动滚动不会改变选中序号，换词或切换范围后仍要让首条命中可见。
watch([open, cursor, query, all], () => {
  if (open.value) root.value?.querySelector('.match-current')?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });
let resumeTarget: Pick<SearchResult, 'turnId' | 'rowId'> | undefined;
watch([query, all, results], ([term, scope, list], [oldTerm, oldScope, previous]) => {
  const selected = previous[cursor.value];
  if (!open.value) {
    // 关闭后释放结果，只记住下次键盘定位的消息，避免新命中插入后序号错位。
    if (term.trim() && selected) resumeTarget = { turnId: selected.turnId, rowId: selected.rowId };
    return;
  }
  const target = selected ?? resumeTarget;
  resumeTarget = undefined;
  if (term !== oldTerm || scope !== oldScope || !target) {
    cursor.value = 0;
    return;
  }
  cursor.value = Math.max(0, list.findIndex(row => row.turnId === target.turnId && row.rowId === target.rowId));
});
watch([rail, open, () => current.value?.turnId, () => current.value?.rowId, () => prompts.value.length], () => {
  if (!open.value) revealTick(rail.value?.querySelector('.current'));
}, { flush: 'post' });
onBeforeUnmount(() => document.removeEventListener('pointerdown', outside));
defineExpose({ find, close });
</script>

<template>
  <div ref="root" class="conversation-navigation" @keydown.enter="$event.repeat && $event.target !== field && $event.preventDefault()">
    <button v-if="canReturn" v-show="!open" class="read-return" type="button" @click="back"><ArrowLeft />回到刚才</button>
    <nav v-if="desktop && prompts.length > 1" v-show="!open" v-memo="[open, prompts, current]"
      ref="rail" @keydown="railKeys" aria-label="提问导航" class="prompt-rail" @keydown.esc.stop="preview = ''">
      <button type="button" class="rail-search" aria-label="筛选我的提问" @click="find(true, $event.currentTarget as HTMLElement)"><Search /></button>
      <button v-for="row in prompts" :key="row.turnId + ':' + row.rowId" type="button" class="rail-tick"
        :tabindex="current === row ? 0 : -1" :aria-current="current === row ? 'location' : undefined" :class="{ current: current === row }"
        :aria-label="'定位提问 ' + row.text.slice(0, 90)" @mouseenter="preview = row.text" @mouseleave="preview = ''"
        @focus="preview = row.text" @blur="preview = ''" @click="jump(row)" />
    </nav>
    <div v-if="preview" class="rail-preview">{{ preview.slice(0, 145) }}</div>
    <!-- 关闭时让空列表覆盖 v-for 的缓存，同时卸载输入框和按钮，释放焦点。 -->
    <section v-show="open" id="chat-find" aria-label="查找当前对话" class="find-panel" @keydown.esc="escape">
      <div v-if="open" class="find-bar">
        <div class="find-field"><Search /><input ref="field" v-model="query" type="search" autocomplete="off"
          aria-controls="chat-find-results" :aria-activedescendant="results[cursor] ? 'chat-find-result-' + cursor : undefined"
          :placeholder="all ? '查找当前对话' : '只查我的提问'" aria-label="搜索对话内容" @keydown="keys" /></div>
        <button type="button" aria-label="关闭对话查找" @click="close(true)"><X /></button>
      </div>
      <div v-if="open" class="find-meta">
        <button type="button" :aria-pressed="all" @click="all = true">全部正文</button>
        <button type="button" :aria-pressed="!all" @click="all = false">我的提问</button>
        <span role="status">已加载 · {{ results.length }} 条</span>
      </div>
      <div id="chat-find-results" class="find-results" :role="results.length ? 'listbox' : 'group'" aria-label="对话查找结果">
        <button v-for="(row, i) in results" :key="row.turnId + ':' + row.rowId" v-memo="[row, i, i === cursor]" :id="'chat-find-result-' + i"
          type="button" role="option" :aria-selected="i === cursor" :class="{ 'match-current': i === cursor }"
          :tabindex="i === cursor ? 0 : -1" @keydown.up.prevent="field?.focus(); keys($event)" @keydown.down.prevent="field?.focus(); keys($event)" @click="jump(row)" @focus="cursor = i">
          <small>{{ row.own ? '我' : '回复' }}</small><span>{{ row.before }}<mark v-if="row.match">{{ row.match }}</mark>{{ row.after }}</span>
        </button>
        <p v-if="open && !results.length && !loading && !error">{{ more ? '已加载的正文没有匹配项' : '没有匹配的正文' }}</p>
      </div>
      <p v-if="open && error" role="alert">{{ error }}</p>
      <button v-if="open && (more || loading || error)" class="text-button find-older" type="button" :aria-disabled="loading || undefined"
        @click="!loading && emit('older')" @vue:before-unmount="focusAfterOlder">{{ loading ? '加载中…' : error ? '重试加载历史' : '加载更早的消息' }}</button>
    </section>
  </div>
</template>

<style scoped>
.conversation-navigation { position: absolute; inset: var(--chat-top, 80px) 0 0; pointer-events: none; z-index: 4; color: var(--text); font-size: 13px; }
button { background: transparent; font: inherit; border: 0; border-radius: 8px; padding: 6px 9px; color: inherit; cursor: pointer; }
button:hover, button.match-current { background: var(--hover); }
svg { width: 16px; height: 16px; flex: none; }
.prompt-rail, .find-panel, .read-return { position: absolute; pointer-events: auto; }
.prompt-rail { right: 1px; top: 50%; transform: translateY(-50%); display: flex; flex-direction: column; overflow: auto; max-height: 70%; scrollbar-width: none; overscroll-behavior: contain; }
.prompt-rail button { display: grid; place-items: center; min-height: 22px; width: 24px; padding: 0; color: var(--muted); }
.prompt-rail button:focus-visible { outline-offset: -2px; }
.prompt-rail .rail-search { position: sticky; top: 0; z-index: 1; background: var(--page); }
.rail-search svg { width: 13px; }
.rail-tick::after { content: ''; width: 11px; height: 2px; border-radius: 2px; background: var(--muted); opacity: .48; }
.rail-tick:is(.current, :hover, :focus-visible)::after { width: 18px; background: var(--signal); opacity: 1; }
.rail-preview, .read-return, .find-panel { border: 1px solid var(--border); background: var(--page); box-shadow: 0 6px 22px rgb(0 0 0 / .1); }
.rail-preview { position: absolute; right: 42px; top: 50%; transform: translateY(-50%); border-radius: 10px; padding: 10px 14px; max-width: min(300px, 70%); max-height: 85%; overflow: hidden; overflow-wrap: anywhere; }
.read-return { top: 10px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 6px; border-radius: 20px; }
.find-panel { top: 8px; right: 12px; border-radius: 14px; width: min(400px, 100% - 24px); max-height: calc(100% - 16px); padding: 10px; display: flex; flex-direction: column; overflow: auto; }
.find-bar, .find-field, .find-meta { display: flex; align-items: center; gap: 6px; color: var(--muted); }
.find-bar, .find-meta { flex: none; }
.find-field { flex: 1; min-width: 0; padding: 0 10px; background: var(--panel); border-radius: 10px; }
.find-field:focus-within { box-shadow: inset 0 0 0 1px var(--border); }
.find-field input { flex: 1; min-width: 0; min-height: 34px; color: var(--text); font: inherit; border: 0; background: transparent; outline: none; }
.find-bar button { display: grid; place-items: center; min-height: 34px; }
.find-meta { margin-block: 7px; font-size: 12px; }
.find-meta span { margin-left: auto; }
.find-meta button[aria-pressed=true] { background: var(--signal-soft); color: var(--signal); }
.find-results { min-height: 48px; overflow: auto; overscroll-behavior: contain; }
.find-results button { width: 100%; text-align: start; display: grid; grid-template-columns: 32px minmax(0,1fr); gap: 6px; line-height: 20px; }
.find-results small, .find-panel p { color: var(--muted); }
.find-results mark { background: color-mix(in srgb, #ffbf30 34%, transparent); color: inherit; border-radius: 3px; }
.find-results span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.find-older { flex: none; color: var(--link, var(--signal)); }
.find-older[aria-disabled="true"] { cursor: default; opacity: .4; }
@media (pointer: coarse) {
  .find-panel { padding: 12px; border-radius: 20px; font-size: 15px; }
  .find-panel button, .read-return { min-height: 44px; min-width: 44px; }
  .find-bar { margin-right: -6px; }
  .find-field input { min-height: 44px; font-size: 16px; }
  .find-meta { margin: 2px 0; font-size: 13px; }
  .find-meta button[aria-pressed=true] { background: transparent; font-weight: 600; }
  .find-results button { line-height: 22px; padding-block: 10px; border-radius: 12px; }
  .find-results small { font-size: 13px; }
  .find-results button.match-current { background: var(--sidebar); }
  .prompt-rail { display: none; }
}
</style>
