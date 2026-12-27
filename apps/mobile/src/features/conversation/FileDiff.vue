<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { diffRows } from './itemPresentation';
type QuoteDraft = { number: number; text: string; removed: boolean; comment: string };
const props = defineProps<{
  text: string;
  sourceLine?: { number: number; text: string };
  addQuote?: (number: number, text: string, removed: boolean, comment: string) => boolean;
  draft?: QuoteDraft;
  onDraftChange?: (draft: QuoteDraft | undefined) => void;
}>();
const code = ref<HTMLElement>();
const visible = ref(false);
// 外层文件摘要或浮层收起后，已展开的明细仍可能挂载。只在重新显示时读取最新文本。
watch(code, (element, _, cleanup) => {
  if (!element) return;
  const panels: HTMLElement[] = [];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS' || parent.hasAttribute('popover')) panels.push(parent);
  }
  const sync = () => {
    visible.value = panels.every(panel => panel.tagName === 'DETAILS'
      ? panel.hasAttribute('open') : panel.matches(':popover-open'));
  };
  sync();
  for (const panel of panels) panel.addEventListener('toggle', sync);
  cleanup(() => {
    for (const panel of panels) panel.removeEventListener('toggle', sync);
  });
}, { flush: 'sync' });
const visibleText = computed<string | undefined>(previous => visible.value ? props.text : previous);
const rows = computed(() => visibleText.value === undefined ? [] : diffRows(visibleText.value));
const sourceIndex = computed(() => {
  if (!visible.value) return -1;
  const source = props.sourceLine;
  return source ? rows.value.findIndex(row => row.number === source.number && row.text === source.text) : -1;
});
const firstLine = computed(() => rows.value.findIndex(line => line.number != null));
// 换版时保留点选的摘录，只有唯一匹配的行才能接收批注。
const line = shallowRef<ReturnType<typeof diffRows>[number]>();
const selectedIndex = computed(() => {
  if (!visible.value) return -1;
  const original = line.value;
  if (!original) return -1;
  const currentRows = rows.value;
  let match = -1;
  for (let index = 0; index < currentRows.length; index += 1) {
    const row = currentRows[index];
    if (row.number !== original.number || row.text !== original.text) continue;
    if (match >= 0) return -1;
    match = index;
  }
  return match;
});
const field = ref<HTMLInputElement>();
const note = ref<HTMLElement>();
const comment = ref('');
let restoringDraft = false;
function notifyDraft() {
  if (restoringDraft || !props.onDraftChange) return;
  const entry = line.value;
  props.onDraftChange(entry?.number == null ? undefined : {
    number: entry.number,
    text: entry.text,
    removed: entry.kind === 'removed',
    comment: comment.value,
  });
}
watch(comment, notifyDraft);
watch([visible, rows, () => props.draft], ([shown]) => {
  if (!shown || !props.onDraftChange) return;
  const draft = props.draft;
  restoringDraft = true;
  if (!draft) {
    line.value = undefined;
    comment.value = '';
    restoringDraft = false;
    return;
  }
  const matches = rows.value.filter(row => row.number === draft.number && row.text === draft.text);
  line.value = matches.length === 1 ? matches[0] : {
    number: draft.number,
    text: draft.text,
    kind: draft.removed ? 'removed' : 'added',
  } as ReturnType<typeof diffRows>[number];
  comment.value = draft.comment;
  restoringDraft = false;
}, { flush: 'post' });
watch([code, sourceIndex, visible], ([element, index, shown], _, cleanup) => {
  if (!element || !shown || index < 0) return;
  // NativeSheet 挂载内容后才打开 dialog，隐藏时滚动定位不会生效。
  const frame = requestAnimationFrame(() => {
    // CollapseMotion 收起时先禁用内容，动画结束后才关闭 details。
    if (!element.closest('[inert]')) element.children[index]?.scrollIntoView({ block: 'center' });
  });
  cleanup(() => cancelAnimationFrame(frame));
}, { flush: 'post' });
function move(event: KeyboardEvent) {
  // 取消后焦点回到行号，仍按住的 Enter 不能重新打开批注。
  if (event.key === 'Enter') return keys(event);
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  if (!(event.target instanceof HTMLButtonElement)) return;
  event.preventDefault();
  const direction = event.key === 'ArrowDown' ? 'nextElementSibling' : 'previousElementSibling';
  let row = event.target.parentElement?.[direction];
  while (row) {
    const button = row.querySelector('button');
    if (button) return button.focus();
    row = row[direction];
  }
}
function select(index: number) {
  const selected = rows.value[index];
  line.value = selected;
  notifyDraft();
  const origin = code.value?.children[index]?.querySelector('button');
  void nextTick(() => {
    if (line.value !== selected || !visible.value || code.value?.closest('[inert]')) return;
    if (origin && typeof document !== 'undefined' && document.activeElement !== origin) return;
    field.value?.focus();
  });
}
function cancel() {
  const index = selectedIndex.value;
  const button = index < 0 ? undefined : code.value?.children[index]?.querySelector('button');
  const active = typeof document !== 'undefined' ? document.activeElement : undefined;
  if (!code.value?.closest('[inert]') && (!active || !note.value || note.value.contains(active))) {
    (button ?? code.value?.parentElement)?.focus();
  }
  line.value = undefined;
  comment.value = '';
  notifyDraft();
}
function keys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !['Enter', 'Escape'].includes(event.key)) return;
  if (event.key === 'Enter' && !event.repeat && event.target !== field.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') cancel();
  else if (!event.repeat) add();
}
function add() {
  const entry = line.value;
  const element = code.value;
  if (!element || !visible.value || element.closest('[inert]') || entry?.number == null || selectedIndex.value < 0) return;
  if (!props.addQuote?.(entry.number, entry.text, entry.kind === 'removed', comment.value.trim())) return;
  line.value = undefined;
  comment.value = '';
  notifyDraft();
}
</script>

<template>
  <p v-if="visible && sourceLine && sourceIndex < 0" role="status">此记录中未找到原行，草稿保留了摘录。</p>
  <pre class="diff-output" :tabindex="visible && (!addQuote || firstLine < 0) ? 0 : -1" aria-label="文件改动详情"><code
    ref="code" v-memo="[rows, visible && !!addQuote, sourceIndex, selectedIndex]" @keydown="move"><span
    v-for="(entry, index) in rows" :key="index" v-memo="[entry, visible && !!addQuote, index === sourceIndex, selectedIndex === index]"
    :class="['diff-line', 'diff-' + entry.kind, { 'quoted-line': index === sourceIndex }]" :data-line="entry.number"><button
      v-if="visible && addQuote && entry.number != null" type="button" class="line-quote" :data-line="entry.number"
      :tabindex="index === firstLine ? 0 : -1" :aria-pressed="selectedIndex === index"
      :aria-label="'批注' + (entry.kind === 'removed' ? '原' : '') + '第 ' + entry.number + ' 行'"
      title="批注此行，上下键切换" @click="select(index)"></button>{{ entry.text }}{{ index < rows.length - 1 ? '\n' : '' }}</span></code></pre>
  <div v-if="line" ref="note" class="line-note" @keydown="keys">
    <code>{{ line.kind === 'removed' ? '原第' : '第' }} {{ line.number }} 行　{{ line.text }}</code>
    <span v-if="selectedIndex < 0" class="muted small" role="status">原行缺失或重复，批注已保留。可重新选择行号。</span>
    <input ref="field" v-model="comment" maxlength="600" aria-label="行批注" placeholder="写下意见，也可只引用原文" />
    <button type="button" @click="cancel">取消</button>
    <button type="button" :disabled="selectedIndex < 0 || !addQuote" @click="add">加入草稿</button>
  </div>
</template>

<style scoped>
.diff-output { padding: 8px 0; margin: 0; border: 1px solid var(--border); border-radius: 0 0 10px 10px; max-height: 320px; overflow: auto; overscroll-behavior-x: contain; background: var(--page); color: var(--text); font-size: 12px; line-height: 22px; white-space: pre; overflow-wrap: normal; }
.diff-output code { display: block; width: max-content; min-width: 100%; font: inherit; }
.diff-line { display: block; min-height: 22px; padding-right: 16px; border-left: 3px solid transparent; background: var(--page); }
.diff-line.quoted-line { outline: 2px solid var(--focus); outline-offset: -2px; }
.diff-line:has(.line-quote)::before { display: none; }
.line-quote { border: 0; font: inherit; padding: 0; cursor: pointer; }
.diff-line[data-line]::before, .line-quote { position: sticky; left: 0; background: inherit; }
.line-quote:focus-visible { outline-offset: -2px; }
.line-quote:is(:hover, :focus-visible, [aria-pressed=true]) { color: var(--signal); background: var(--signal-soft); }
.line-quote::before, .diff-line::before { content: attr(data-line); }
.diff-line::before, .line-quote { display: inline-block; box-sizing: border-box; width: 44px; margin-right: 12px; padding-right: 8px; text-align: right; color: var(--muted); user-select: none; }
.diff-added { background: color-mix(in srgb, var(--addition) 12%, var(--page)); border-left-color: var(--addition); }
.diff-removed { background: color-mix(in srgb, var(--error) 10%, var(--page)); border-left-color: var(--error); }
.diff-hunk { color: var(--muted); background: var(--panel); }
.diff-output:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.line-note { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding-block: 12px; }
.line-note code { width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; color: var(--muted); }
.line-note [role="status"] { width: 100%; }
.line-note input { flex: 1 1 140px; min-width: 0; padding: 10px; border-radius: 12px; background: var(--panel); color: var(--text); border: 0; font-size: 14px; }
.line-note button { padding: 8px; color: var(--muted); background: none; border: none; font-size: 14px; border-radius: 12px; }
.line-note button:last-child { background: var(--signal); color: var(--signal-ink); padding-inline: 12px; }
@media (pointer: coarse) {
  .line-quote, .line-note button, .line-note input { min-height: 44px; }
  .line-note input { font-size: 16px; }
}
</style>
