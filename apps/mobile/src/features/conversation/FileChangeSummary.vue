<script setup lang="ts">
import { computed, reactive, ref, useId, watch } from 'vue';
import { ArrowDown, DocumentAdd } from '@element-plus/icons-vue';
import ItemView from './ItemView.vue';
import { changePathLabel, turnFileChanges } from './itemPresentation';
import { useConversationDisclosure } from './useConversationHistory';
import type { ThreadItem } from '../../types';

const props = defineProps<{ items: ThreadItem[]; turnId: string; threadId: string; theme: 'dark' | 'light'; cwd?: string; compact?: boolean }>();
const emit = defineEmits<{ 'open-link': [event: MouseEvent] }>();
// 正文追加会替换整轮数组，桌面运行中摘要只随编辑条目的引用或顺序变化。
const fileItems = computed<ThreadItem[]>(previous => {
  if (!props.compact) return props.items;
  const edits = props.items.filter(item => item.type === 'fileChange');
  return previous && edits.length === previous.length && edits.every((edit, index) => edit === previous[index])
    ? previous : edits;
});
const files = computed(() => turnFileChanges(fileItems.value));
const showAll = useConversationDisclosure(() => JSON.stringify([props.threadId, props.turnId, 'changed-files']));
const summaryOpen = ref(false);
const contentId = useId();
const content = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const position = ref({ left: '0px', top: 'auto', bottom: '0px', width: '0px', maxHeight: '0px' });
const expandedFiles = reactive(new Set<string>());
let lastPositionKey = '';
const visibleFiles = computed(() => showAll.value ? files.value : files.value.slice(0, 3));
const counts = computed(() => {
  if (files.value.some(file => file.additions == null || file.deletions == null)) return;
  return files.value.reduce((total, file) => ({ additions: total.additions + file.additions!, deletions: total.deletions + file.deletions! }), { additions: 0, deletions: 0 });
});
function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}
function positionSummary() {
  if (!trigger.value) return;
  const rect = trigger.value.getBoundingClientRect();
  const width = Math.max(0, Math.min(320, innerWidth - 24));
  const padding = 12;
  const viewportHeight = window.visualViewport?.height || innerHeight;
  const positionKey = [rect.left, rect.top, rect.width, rect.height, innerWidth, viewportHeight].join(':');
  if (positionKey === lastPositionKey) return;
  lastPositionKey = positionKey;
  const spaceAbove = Math.max(0, rect.top - padding);
  const spaceBelow = Math.max(0, viewportHeight - rect.bottom - padding);
  const above = spaceAbove >= 120 || spaceAbove >= spaceBelow;
  position.value = {
    left: Math.max(padding, Math.min(innerWidth - width - padding, rect.left + rect.width / 2 - width / 2)) + 'px',
    top: above ? 'auto' : Math.max(padding, rect.bottom + 8) + 'px',
    bottom: above ? Math.max(padding, viewportHeight - rect.top + 8) + 'px' : 'auto',
    width: width + 'px', maxHeight: Math.max(44, Math.min(360, above ? spaceAbove : spaceBelow)) + 'px',
  };
}
function prepareSummary(event: Event) {
  if (!props.compact || event.target !== content.value) return;
  summaryOpen.value = (event as ToggleEvent).newState === 'open';
  if (!summaryOpen.value) return;
  lastPositionKey = '';
  positionSummary();
}
function restoreTriggerFocus(panel: HTMLElement | undefined) {
  if (!panel || typeof document === 'undefined') return;
  const active = document.activeElement;
  const nodeType = active && 'nodeType' in active ? active.nodeType : 0;
  if (nodeType && panel.contains(active)) trigger.value?.focus({ preventScroll: true });
}
function closeSummary() {
  if (!props.compact) return;
  const panel = content.value;
  summaryOpen.value = false;
  lastPositionKey = '';
  panel?.hidePopover();
  restoreTriggerFocus(panel);
}
function syncSummary(event: Event) {
  if (!props.compact || event.target !== content.value) return;
  summaryOpen.value = (event as ToggleEvent).newState === 'open';
  if (summaryOpen.value) content.value?.focus({ preventScroll: true });
  else restoreTriggerFocus(content.value);
}
function onScroll(event: Event) {
  if (!summaryOpen.value) return;
  const target = event.target as { nodeType?: number; contains?: (node: Node) => boolean } | null;
  if (target?.nodeType && content.value?.contains(target as Node)) return;
  if (target?.nodeType && trigger.value && typeof target.contains === 'function' && !target.contains(trigger.value)) return;
  positionSummary();
}
watch(() => files.value.map(file => file.path), paths => {
  const current = new Set(paths);
  for (const path of expandedFiles) if (!current.has(path)) expandedFiles.delete(path);
  if (!paths.length) closeSummary();
});
if (props.compact) {
  watch([() => props.threadId, () => props.turnId], () => {
    expandedFiles.clear();
    closeSummary();
  });
  watch([summaryOpen, content], ([open, panel], _, cleanup) => {
    if (!open || !panel) return;
    const controller = new AbortController();
    window.addEventListener('resize', closeSummary, { signal: controller.signal });
    window.addEventListener('scroll', onScroll, { capture: true, signal: controller.signal });
    const composer = trigger.value?.closest<HTMLElement>('.composer-region');
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (summaryOpen.value) positionSummary(); }) : undefined;
    if (trigger.value) resizeObserver?.observe(trigger.value);
    if (composer) resizeObserver?.observe(composer);
    cleanup(() => {
      controller.abort();
      resizeObserver?.disconnect();
    });
  });
}
</script>

<template>
  <section v-if="files.length" :class="['file-change-summary', { 'file-summary-live': compact }]" aria-label="本轮文件改动">
    <button v-if="compact" ref="trigger" type="button" class="file-summary-compact" aria-haspopup="dialog" :aria-controls="contentId" :aria-expanded="summaryOpen" :popovertarget="contentId" @keydown.enter="preventRepeatedEnter">
      <span>{{ files.length }} 个文件已更改</span><span v-if="counts" class="file-counts" title="本轮文件编辑记录的累计行数"><span class="lines-added">+{{ counts.additions }}</span><span class="lines-removed">−{{ counts.deletions }}</span></span>
    </button>
    <Teleport to="body" :disabled="!compact">
    <div :id="contentId" ref="content" :popover="compact ? 'auto' : undefined" :role="compact && summaryOpen ? 'dialog' : undefined" :aria-label="compact ? '本轮文件改动列表' : undefined" :tabindex="compact ? -1 : undefined" :class="['file-summary-content', { 'file-summary-popover': compact }]" :style="compact ? position : undefined" @beforetoggle="prepareSummary" @toggle="syncSummary" @click="compact && emit('open-link', $event)">
    <header v-if="!compact" class="file-summary-heading">
      <span class="file-summary-icon"><DocumentAdd aria-hidden="true" /></span>
      <div><strong>已编辑 {{ files.length }} 个文件</strong>
        <span v-if="counts" class="file-counts" title="本轮文件编辑记录的累计行数"><span class="lines-added">+{{ counts.additions }}</span><span class="lines-removed">−{{ counts.deletions }}</span></span>
      </div>
    </header>
    <details v-for="file in (compact ? files : visibleFiles)" :key="JSON.stringify([threadId, turnId, file.path])" class="file-summary-entry" @toggle="($event.target as HTMLDetailsElement).open ? expandedFiles.add(file.path) : expandedFiles.delete(file.path)">
      <summary :title="file.path" @keydown.enter="preventRepeatedEnter">
        <span class="file-summary-path" dir="rtl"><bdi dir="ltr"><span>{{ changePathLabel(file.path, cwd).replace(/[^/]+$/, '') }}</span><strong>{{ file.path.split(/[\\/]/).at(-1) }}</strong></bdi></span>
        <span v-if="file.additions != null && file.deletions != null" class="file-counts"><span class="lines-added">+{{ file.additions }}</span><span class="lines-removed">−{{ file.deletions }}</span></span>
        <small v-else>行数未知</small>
        <ArrowDown class="file-summary-chevron" aria-hidden="true" />
      </summary>
      <div v-if="expandedFiles.has(file.path)" class="file-summary-details">
        <ItemView v-for="item in file.items" :key="item.id" :item="item" :change-path="file.path" :thread-id="threadId" :theme="theme"
          :initially-expanded="true" :panel-hidden="compact && !summaryOpen" />
      </div>
    </details>
    <button v-if="!compact && files.length > 3" type="button" class="file-summary-more" :aria-expanded="!!showAll" @keydown.enter="preventRepeatedEnter" @click="showAll = !showAll">{{ showAll ? '收起文件' : '再显示 ' + (files.length - 3) + ' 个文件' }}<ArrowDown :class="{ expanded: showAll }" aria-hidden="true" /></button>
    </div>
    </Teleport>
  </section>
</template>

<style scoped>
.file-summary-entry > summary { gap: 8px; }
.file-summary-entry > summary:focus-visible, .file-summary-more:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.file-summary-path { text-align: left; line-height: 20px; }
.file-summary-path strong { font-weight: 600; color: var(--text); }
.file-summary-path bdi > span, summary > small { color: var(--muted); font-size: 12px; }
summary > small { white-space: nowrap; }
.file-summary-entry[open] > summary { background: var(--panel); }
.file-summary-live { border: 0; margin: 8px 0; overflow: visible; flex-shrink: 0; }
.file-summary-compact { display: flex; align-items: center; justify-content: center; gap: 8px; max-width: 100%; min-height: 36px; padding: 6px 12px; margin-inline: auto; border: 1px solid var(--border); border-radius: 20px; background: var(--page); color: var(--muted); font: inherit; cursor: pointer; }
.file-summary-compact:hover { background: var(--hover); }
.file-summary-compact:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.file-summary-popover { position: fixed; inset: auto; margin: 0; padding: 8px; border: 1px solid var(--border); border-radius: 16px; background: var(--panel); color: var(--text); box-shadow: 0 8px 28px rgb(0 0 0 / .18); font-size: 13px; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--muted) transparent; }
.file-summary-popover:focus-visible { outline: 1px solid var(--focus); outline-offset: 2px; }
.file-summary-popover .file-counts { font-variant-numeric: tabular-nums; }
@media (pointer: coarse) {
  .file-summary-compact, .file-summary-entry > summary { min-height: 44px; }
}
</style>
