<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { diffRows } from './itemPresentation';
const props = defineProps<{
  text: string;
  sourceLine?: { number: number; text: string };
  addQuote?: (number: number, text: string, removed: boolean, comment: string) => boolean;
}>();
const rows = computed(() => diffRows(props.text));
const sourceIndex = computed(() => {
  const source = props.sourceLine;
  return source ? rows.value.findIndex(row => row.number === source.number && row.text === source.text) : -1;
});
const firstLine = computed(() => rows.value.findIndex(line => line.number != null));
const selected = ref<number>();
const field = ref<HTMLInputElement>();
const comment = ref('');
const code = ref<HTMLElement>();
const line = computed(() => selected.value == null ? undefined : rows.value[selected.value]);
watch([code, sourceIndex], ([element, index], _, cleanup) => {
  if (!element || index < 0) return;
  // NativeSheet 挂载内容后才打开 dialog，隐藏时滚动定位不会生效。
  const frame = requestAnimationFrame(() => element.children[index]?.scrollIntoView({ block: 'center' }));
  cleanup(() => cancelAnimationFrame(frame));
}, { flush: 'post' });
function move(event: KeyboardEvent) {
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
  selected.value = index;
  void nextTick(() => field.value?.focus());
}
function cancel() {
  if (selected.value != null) code.value?.children[selected.value]?.querySelector('button')?.focus();
  selected.value = undefined;
  comment.value = '';
}
function keys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !['Enter', 'Escape'].includes(event.key)) return;
  if (event.key === 'Enter' && event.target !== field.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') cancel();
  else add();
}
function add() {
  const entry = line.value;
  if (entry?.number == null) return;
  if (!props.addQuote?.(entry.number, entry.text, entry.kind === 'removed', comment.value.trim())) return;
  selected.value = undefined;
  comment.value = '';
}
</script>

<template>
  <p v-if="sourceLine && sourceIndex < 0" role="status">此记录中未找到原行，草稿保留了摘录。</p>
  <pre class="diff-output" tabindex="0" aria-label="文件改动详情"><code ref="code" @keydown="move"><span
    v-for="(entry, index) in rows" :key="index" v-memo="[entry, !!addQuote, index === sourceIndex, selected === index]"
    :class="['diff-line', 'diff-' + entry.kind, { 'quoted-line': index === sourceIndex }]" :data-line="entry.number"><button
      v-if="addQuote && entry.number != null" type="button" class="line-quote" :data-line="entry.number"
      :tabindex="index === firstLine ? 0 : -1" :aria-pressed="selected === index"
      :aria-label="'批注' + (entry.kind === 'removed' ? '原' : '') + '第 ' + entry.number + ' 行'"
      title="批注此行，上下键切换" @click="select(index)"></button>{{ entry.text }}{{ index < rows.length - 1 ? '\n' : '' }}</span></code></pre>
  <div v-if="line" class="line-note" @keydown="keys">
    <code>{{ line.kind === 'removed' ? '原第' : '第' }} {{ line.number }} 行　{{ line.text }}</code>
    <input ref="field" v-model="comment" maxlength="600" aria-label="行批注" placeholder="写下意见，也可只引用原文" />
    <button type="button" @click="cancel">取消</button>
    <button type="button" @click="add">加入草稿</button>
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
.line-note input { flex: 1 1 140px; min-width: 0; padding: 10px; border-radius: 12px; background: var(--panel); color: var(--text); border: 0; font-size: 14px; }
.line-note button { padding: 8px; color: var(--muted); background: none; border: none; font-size: 14px; border-radius: 12px; }
.line-note button:last-child { background: var(--signal); color: var(--signal-ink); padding-inline: 12px; }
@media (pointer: coarse) {
  .line-quote, .line-note button, .line-note input { min-height: 44px; }
  .line-note input { font-size: 16px; }
}
</style>
