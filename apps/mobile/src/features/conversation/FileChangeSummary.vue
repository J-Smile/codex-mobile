<script setup lang="ts">
import { computed, reactive } from 'vue';
import { ArrowDown, DocumentAdd } from '@element-plus/icons-vue';
import ItemView from './ItemView.vue';
import { turnFileChanges } from './itemPresentation';
import { useConversationDisclosure } from './useConversationHistory';
import type { ThreadItem } from '../../types';

const props = defineProps<{ items: ThreadItem[]; turnId: string; threadId: string; theme: 'dark' | 'light'; cwd?: string; compact?: boolean }>();
const files = computed(() => turnFileChanges(props.items));
const showAll = useConversationDisclosure(() => JSON.stringify([props.threadId, props.turnId, 'changed-files']));
const summaryOpen = useConversationDisclosure(() => JSON.stringify([props.threadId, props.turnId, 'file-summary-open']));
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
</script>

<template>
  <section v-if="files.length" :class="['file-change-summary', { 'file-summary-live': compact }]" aria-label="本轮文件改动">
    <button v-if="compact" type="button" class="file-summary-compact" :aria-expanded="!!summaryOpen" @click="summaryOpen = !summaryOpen">
      <span>{{ files.length }} 个文件已更改</span><span v-if="counts" class="file-counts" title="本轮文件编辑记录的累计行数"><span class="lines-added">+{{ counts.additions }}</span><span class="lines-removed">−{{ counts.deletions }}</span></span>
    </button>
    <div v-if="!compact || summaryOpen" class="file-summary-content">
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
    </div>
  </section>
</template>

<style scoped>
.file-summary-live { border: 0; margin: 8px 0; overflow: visible; flex-shrink: 0; }
.file-summary-compact { display: flex; align-items: center; justify-content: center; gap: 8px; max-width: 100%; min-height: 36px; padding: 6px 12px; margin-inline: auto; border: 1px solid var(--border); border-radius: 20px; background: var(--page); color: var(--muted); font: inherit; cursor: pointer; }
.file-summary-compact:hover { background: var(--hover); }
.file-summary-compact:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.file-summary-live .file-summary-content { margin-top: 8px; border: 1px solid var(--border); border-radius: 12px; max-height: 240px; overflow: auto; }
@media (pointer: coarse) { .file-summary-compact { min-height: 44px; } }
</style>
