<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { diffRows } from './itemPresentation';
type SourceLine = { number: number; text: string };
type QuoteLine = SourceLine & { removed: boolean };
type QuoteDraft = QuoteLine & { comment: string };
const props = defineProps<{
  text: string;
  sourceLine?: SourceLine;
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
const firstLine = computed(() => rows.value.findIndex(line => line.number != null));
const lineDigits = computed(() => {
  let largest = 0;
  for (const row of rows.value) if (row.number != null && row.number > largest) largest = row.number;
  return String(largest).length + 'ch';
});
// 回看和批注都要求行号与带前缀的原文唯一匹配，不能在重复段落中猜测。
function uniqueLineIndex(original?: SourceLine) {
  if (!visible.value || !original) return -1;
  const currentRows = rows.value;
  let match = -1;
  for (let index = 0; index < currentRows.length; index += 1) {
    const row = currentRows[index];
    if (row.number !== original.number || row.text !== original.text) continue;
    if (match >= 0) return -1;
    match = index;
  }
  return match;
}
function sameLine(left?: SourceLine, right?: SourceLine) {
  return left?.number === right?.number && left?.text === right?.text;
}
// 审阅面板同步批注时会重新传入来源对象。只改意见不重新查找差异行。
const source = computed<SourceLine | undefined>(previous => sameLine(previous, props.sourceLine) ? previous : props.sourceLine);
const sourceIndex = computed(() => uniqueLineIndex(source.value));
const line = shallowRef<QuoteLine>();
const selectedIndex = computed(() => sameLine(line.value, source.value) ? sourceIndex.value : uniqueLineIndex(line.value));
const field = ref<HTMLInputElement>();
const note = ref<HTMLElement>();
const comment = ref('');
const addFailed = ref(false);
function notifyDraft() {
  const entry = line.value;
  props.onDraftChange?.(entry && { ...entry, comment: comment.value });
}
watch(comment, value => {
  if (line.value && value !== props.draft?.comment) notifyDraft();
});
watch([visible, () => props.draft], ([shown, draft]) => {
  if (!shown || !props.onDraftChange) return;
  if (!sameLine(line.value, draft) || line.value?.removed !== draft?.removed) {
    line.value = draft && { number: draft.number, text: draft.text, removed: draft.removed };
    addFailed.value = false;
  }
  comment.value = draft?.comment ?? '';
}, { flush: 'post' });
watch([code, sourceIndex, visible], ([element, index, shown], _, cleanup) => {
  if (!element || !shown || index < 0) return;
  // NativeSheet 挂载内容后才打开 dialog，隐藏时滚动定位不会生效。
  const frame = requestAnimationFrame(() => {
    // CollapseMotion 收起时先禁用内容，动画结束后才关闭 details。
    if (element.closest('[inert]') || note.value?.contains(document.activeElement)) return;
    element.children[index]?.scrollIntoView({ block: 'center', inline: 'nearest' });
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
  const row = rows.value[index];
  if (row?.number == null || !visible.value || code.value?.closest('[inert]')) return;
  const selected = { number: row.number, text: row.text, removed: row.kind === 'removed' };
  line.value = selected;
  addFailed.value = false;
  notifyDraft();
  const origin = code.value?.children[index]?.querySelector('button');
  void nextTick(() => {
    if (line.value !== selected || !visible.value || code.value?.closest('[inert]')) return;
    if (origin && typeof document !== 'undefined' && document.activeElement !== origin) return;
    field.value?.focus();
  });
}
function focusLine() {
  if (!visible.value || code.value?.closest('[inert]')) return;
  const index = selectedIndex.value;
  const button = index < 0 ? undefined : code.value?.children[index]?.querySelector('button');
  (button ?? code.value?.parentElement)?.focus();
}
function clearNote() {
  line.value = undefined;
  comment.value = '';
  addFailed.value = false;
  notifyDraft();
}
function cancel() {
  const active = typeof document !== 'undefined' ? document.activeElement : undefined;
  if (!active || !note.value || note.value.contains(active)) focusLine();
  clearNote();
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
  if (!props.addQuote) return;
  if (!props.addQuote(entry.number, entry.text, entry.removed, comment.value.trim())) {
    addFailed.value = true;
    return;
  }
  clearNote();
}
</script>

<template>
  <p v-if="visible && sourceLine && sourceIndex < 0 && !sameLine(sourceLine, line)" role="status">原行缺失或重复，草稿保留了摘录。</p>
  <pre class="diff-output" :style="{ '--line-digits': lineDigits }" :tabindex="visible && (!addQuote || firstLine < 0) ? 0 : -1" aria-label="文件改动详情"><code
    ref="code" v-memo="[rows, visible && !!addQuote, sourceIndex, selectedIndex]" @keydown="move"><span
    v-for="(entry, index) in rows" :key="index" v-memo="[entry, visible && !!addQuote, index === sourceIndex, selectedIndex === index]"
    :class="['diff-line', 'diff-' + entry.kind, { 'quoted-line': index === sourceIndex, 'selected-line': index === selectedIndex }]" :data-line="entry.number"><button
      v-if="visible && addQuote && entry.number != null" type="button" class="line-quote" :data-line="entry.number"
      :tabindex="index === firstLine ? 0 : -1" :aria-pressed="selectedIndex === index"
      :aria-label="'批注' + (entry.kind === 'removed' ? '原' : '') + '第 ' + entry.number + ' 行'"
      title="批注此行，上下键切换" @click="select(index)"></button>{{ entry.text }}{{ index < rows.length - 1 ? '\n' : '' }}</span></code></pre>
  <div v-if="line" ref="note" class="line-note" @keydown="keys">
    <div class="note-source">
      <button type="button" :disabled="selectedIndex < 0 || !addQuote" @click="focusLine">回到{{ line.removed ? '原第' : '第' }} {{ line.number }} 行</button>
      <code>{{ line.text }}</code>
    </div>
    <span v-if="selectedIndex < 0" class="muted small" role="status">原行缺失或重复，批注已保留。可重新选择行号。</span>
    <span v-else-if="!addQuote" class="muted small" role="status">暂时无法加入草稿，批注已保留。</span>
    <span v-else-if="addFailed" class="small" role="alert">未能加入草稿，批注已保留。请重试。</span>
    <input ref="field" v-model="comment" maxlength="600" aria-label="行批注" placeholder="写下意见，也可只引用原文" />
    <button type="button" @click="cancel">取消</button>
    <button type="button" :disabled="selectedIndex < 0 || !addQuote" @click="add">加入草稿</button>
  </div>
</template>

<style scoped>
.diff-output { padding: 8px 0; margin: 0; border: 1px solid var(--border); border-radius: 0 0 10px 10px; max-height: 320px; overflow: auto; overscroll-behavior-x: contain; background: var(--page); color: var(--text); font-size: 12px; line-height: 22px; white-space: pre; overflow-wrap: normal; }
.diff-output code { display: block; width: max-content; min-width: 100%; font: inherit; tab-size: 4; }
.diff-line { display: block; min-height: 22px; padding-right: 16px; border-left: 3px solid transparent; background: var(--page); }
.diff-line.quoted-line { outline: 2px solid var(--focus); outline-offset: -2px; }
.diff-line.selected-line, .diff-line:has(.line-quote:focus-visible) { box-shadow: inset 0 0 0 1px var(--focus); }
.diff-line:has(.line-quote)::before { display: none; }
.line-quote { border: 0; font: inherit; padding: 0; cursor: pointer; }
.diff-line[data-line]::before, .line-quote { position: sticky; left: 0; background: inherit; border-right: 1px solid var(--border); }
.line-quote:focus-visible { outline-offset: -2px; }
.line-quote:is(:hover, :focus-visible, [aria-pressed=true]) { color: var(--signal); background: var(--signal-soft); }
.line-quote::before, .diff-line::before { content: attr(data-line); }
.diff-line::before, .line-quote { display: inline-block; box-sizing: border-box; width: max(44px, calc(var(--line-digits) + 15px)); margin-right: 10px; padding-right: 8px; text-align: right; font-variant-numeric: tabular-nums; color: var(--muted); user-select: none; }
.diff-added { background: color-mix(in srgb, var(--addition) 12%, var(--page)); border-left-color: var(--addition); }
.diff-removed { background: color-mix(in srgb, var(--error) 10%, var(--page)); border-left-color: var(--error); }
.diff-hunk { color: var(--muted); background: var(--panel); }
.diff-output:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.line-note { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding-block: 12px; }
.note-source { display: flex; align-items: baseline; gap: 8px; width: 100%; min-width: 0; }
.line-note .note-source button { flex: none; padding: 4px; font-size: 12px; font-weight: 600; color: var(--text); }
.note-source code { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; font-size: 12px; line-height: 18px; max-height: 54px; color: var(--muted); }
.line-note [role="status"], .line-note [role="alert"] { width: 100%; }
.line-note [role="alert"] { color: var(--error); }
.line-note input { flex: 1 1 140px; min-width: 0; padding: 10px; border-radius: 12px; background: var(--panel); color: var(--text); border: 0; font-size: 14px; }
.line-note button { padding: 8px; color: var(--muted); background: none; border: none; font-size: 14px; border-radius: 12px; }
.line-note button:enabled { cursor: pointer; }
.line-note button:where(:enabled):hover { background: var(--hover); }
.line-note button:disabled { opacity: .55; }
.line-note > button:last-child { background: var(--signal); color: var(--signal-ink); padding-inline: 12px; }
@media (pointer: coarse) {
  .line-quote, .line-note button, .line-note input { min-height: 44px; }
  .line-note input { font-size: 16px; }
}
</style>
