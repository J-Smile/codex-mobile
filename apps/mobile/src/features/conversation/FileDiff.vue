<script setup lang="ts">
import { computed } from 'vue';
import { diffRows } from './itemPresentation';
const props = defineProps<{ text: string }>();
const rows = computed(() => diffRows(props.text));
</script>

<template>
  <pre class="diff-output" tabindex="0" aria-label="文件改动详情"><code><span v-for="(line, index) in rows" :key="index" :class="['diff-line', 'diff-' + line.kind]" :data-line="line.number">{{ line.text }}{{ index < rows.length - 1 ? '\n' : '' }}</span></code></pre>
</template>

<style scoped>
.diff-output { padding: 8px 0; margin: 0; border: 1px solid var(--border); border-radius: 0 0 10px 10px; max-height: 320px; overflow: auto; background: var(--page); color: var(--text); font-size: 12px; line-height: 22px; white-space: pre; overflow-wrap: normal; }
.diff-output code { display: block; width: max-content; min-width: 100%; font: inherit; }
.diff-line { display: block; min-height: 22px; padding-right: 16px; border-left: 3px solid transparent; }
.diff-line::before { content: attr(data-line); display: inline-block; width: 44px; margin-right: 12px; padding-right: 8px; text-align: right; color: var(--muted); user-select: none; }
.diff-added { background: color-mix(in srgb, var(--addition) 12%, var(--page)); border-left-color: var(--addition); }
.diff-removed { background: color-mix(in srgb, var(--error) 10%, var(--page)); border-left-color: var(--error); }
.diff-hunk { color: var(--muted); background: var(--panel); }
.diff-output:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
</style>
