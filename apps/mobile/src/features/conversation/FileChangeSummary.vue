<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, useId, watch } from 'vue';
import { ArrowDown, DocumentAdd } from '@element-plus/icons-vue';
import ItemView from './ItemView.vue';
import { turnFileChanges } from './itemPresentation';
import { useConversationDisclosure } from './useConversationHistory';
import type { ThreadItem } from '../../types';

const props = defineProps<{ items: ThreadItem[]; turnId: string; threadId: string; theme: 'dark' | 'light'; cwd?: string; compact?: boolean }>();
const files = computed(() => turnFileChanges(props.items));
const showAll = useConversationDisclosure(() => JSON.stringify([props.threadId, props.turnId, 'changed-files']));
const summaryOpen = ref(false);
const contentId = useId();
const content = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const position = ref({ left: '0px', bottom: '0px', width: '0px', maxHeight: '0px' });
const expandedFiles = reactive(new Set<string>());
const visibleFiles = computed(() => showAll.value ? files.value : files.value.slice(0, 3));
const counts = computed(() => {
  if (files.value.some(file => file.additions == null || file.deletions == null)) return;
  return files.value.reduce((total, file) => ({ additions: total.additions + file.additions!, deletions: total.deletions + file.deletions! }), { additions: 0, deletions: 0 });
});
function label(path: string) {
  const normalized = path.replaceAll('\\', '/');
  const directory = props.cwd?.replaceAll('\\', '/').replace(/\/$/, '');
  return directory && normalized.startsWith(directory + '/') ? normalized.slice(directory.length + 1) : normalized.split('/').slice(-2).join('/');
}
function positionSummary() {
  if (!trigger.value) return;
  const rect = trigger.value.getBoundingClientRect();
  const width = Math.min(320, innerWidth - 24);
  position.value = {
    left: Math.max(12, Math.min(innerWidth - width - 12, rect.left + rect.width / 2 - width / 2)) + 'px',
    bottom: innerHeight - rect.top + 8 + 'px', width: width + 'px', maxHeight: Math.max(44, Math.min(360, rect.top - 12)) + 'px',
  };
}
function prepareSummary(event: Event) {
  if (!props.compact || event.target !== content.value || (event as ToggleEvent).newState !== 'open') return;
  positionSummary();
  summaryOpen.value = true;
}
function closeSummary() { if (props.compact) content.value?.hidePopover(); }
function syncSummary(event: Event) {
  if (!props.compact || event.target !== content.value) return;
  summaryOpen.value = (event as ToggleEvent).newState === 'open';
  if (summaryOpen.value) content.value?.focus({ preventScroll: true });
}
function onScroll(event: Event) {
  if (summaryOpen.value && event.target instanceof Element && trigger.value && event.target.contains(trigger.value)) positionSummary();
}
watch(() => [props.threadId, props.turnId], closeSummary);
window.addEventListener('resize', closeSummary);
window.addEventListener('scroll', onScroll, true);
onBeforeUnmount(() => { window.removeEventListener('resize', closeSummary); window.removeEventListener('scroll', onScroll, true); });
</script>

<template>
  <section v-if="files.length" :class="['file-change-summary', { 'file-summary-live': compact }]" aria-label="本轮文件改动">
    <button v-if="compact" ref="trigger" type="button" class="file-summary-compact" aria-haspopup="dialog" :aria-controls="contentId" :aria-expanded="summaryOpen" :popovertarget="contentId">
      <span>{{ files.length }} 个文件已更改</span><span v-if="counts" class="file-counts" title="本轮文件编辑记录的累计行数"><span class="lines-added">+{{ counts.additions }}</span><span class="lines-removed">−{{ counts.deletions }}</span></span>
    </button>
    <Teleport to="body" :disabled="!compact">
    <div :id="contentId" ref="content" :popover="compact ? 'auto' : undefined" :role="compact && summaryOpen ? 'dialog' : undefined" :aria-label="compact ? '本轮文件改动列表' : undefined" :tabindex="compact ? -1 : undefined" :class="['file-summary-content', { 'file-summary-popover': compact }]" :style="compact ? position : undefined" @beforetoggle="prepareSummary" @toggle="syncSummary">
    <ul v-if="compact" class="file-summary-list">
      <li v-for="file in files" :key="file.path" :title="file.path">
        <span class="file-summary-path">{{ file.path.split(/[\\/]/).at(-1) }}</span>
        <span v-if="file.additions != null && file.deletions != null" class="file-counts"><span class="lines-added">+{{ file.additions }}</span><span class="lines-removed">−{{ file.deletions }}</span></span>
      </li>
    </ul>
    <template v-else>
    <header class="file-summary-heading">
      <span class="file-summary-icon"><DocumentAdd aria-hidden="true" /></span>
      <div><strong>已编辑 {{ files.length }} 个文件</strong>
        <span v-if="counts" class="file-counts" title="本轮文件编辑记录的累计行数"><span class="lines-added">+{{ counts.additions }}</span><span class="lines-removed">−{{ counts.deletions }}</span></span>
      </div>
    </header>
    <details v-for="file in visibleFiles" :key="file.path" class="file-summary-entry" @toggle="($event.target as HTMLDetailsElement).open ? expandedFiles.add(file.path) : expandedFiles.delete(file.path)">
      <summary :title="file.path">
        <span class="file-summary-path">{{ label(file.path) }}</span>
        <span v-if="file.additions != null && file.deletions != null" class="file-counts"><span class="lines-added">+{{ file.additions }}</span><span class="lines-removed">−{{ file.deletions }}</span></span>
        <ArrowDown class="file-summary-chevron" aria-hidden="true" />
      </summary>
      <div v-if="expandedFiles.has(file.path)" class="file-summary-details">
        <ItemView v-for="item in file.items" :key="item.id" :item="item" :change-path="file.path" :thread-id="threadId" :theme="theme" :initially-expanded="true" />
      </div>
    </details>
    <button v-if="files.length > 3" type="button" class="file-summary-more" :aria-expanded="!!showAll" @click="showAll = !showAll">{{ showAll ? '收起文件' : '再显示 ' + (files.length - 3) + ' 个文件' }}<ArrowDown :class="{ expanded: showAll }" aria-hidden="true" /></button>
    </template>
    </div>
    </Teleport>
  </section>
</template>

<style scoped>
.file-summary-live { border: 0; margin: 8px 0; overflow: visible; flex-shrink: 0; }
.file-summary-compact { display: flex; align-items: center; justify-content: center; gap: 8px; max-width: 100%; min-height: 36px; padding: 6px 12px; margin-inline: auto; border: 1px solid var(--border); border-radius: 20px; background: var(--page); color: var(--muted); font: inherit; cursor: pointer; }
.file-summary-compact:hover { background: var(--hover); }
.file-summary-compact:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.file-summary-popover { position: fixed; inset: auto; margin: 0; padding: 8px; border: 1px solid rgb(255 255 255 / .08); border-radius: 16px; background: #1b1d1e; color: #f1f1f2; color-scheme: dark; box-shadow: 0 8px 28px rgb(0 0 0 / .18); font-size: 13px; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #686a6c transparent; }
.file-summary-popover:focus-visible { outline: 1px solid #b2b4ba; outline-offset: 2px; }
.file-summary-list { list-style: none; margin: 0; padding: 0; }
.file-summary-list > li { display: flex; align-items: center; gap: 12px; min-height: 36px; padding: 8px 12px; }
.file-summary-popover .file-counts { font-variant-numeric: tabular-nums; }
.file-summary-popover .lines-added { color: #60ba8b; }
.file-summary-popover .lines-removed { color: #ed8b8b; }
@media (pointer: coarse) { .file-summary-compact { min-height: 44px; } }
@media (pointer: coarse) { .file-summary-list > li { min-height: 44px; } }
</style>
