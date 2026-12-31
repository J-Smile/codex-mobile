<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { ArrowDown } from '@element-plus/icons-vue';
import ActivityIcon from './ActivityIcon.vue';
import ItemView from './ItemView.vue';
import CollapseMotion from '../../components/CollapseMotion.vue';
import { activityIconKind, activitySummary, itemFailed, lastRunningItem, runningActivityLabel } from './itemPresentation';
import type { ThreadItem } from '../../types';
import { useConversationDisclosure } from './useConversationHistory';

const props = defineProps<{ items: ThreadItem[]; running: boolean; threadId: string; theme: 'dark' | 'light'; live: boolean; completed?: boolean; summaryHidden?: boolean; summary?: string; activeItemId?: string }>();
const emit = defineEmits<{ rendered: [itemId?: string] }>();
const contentId = useId();
const toggle = ref<HTMLButtonElement>();
const expandedByUser = useConversationDisclosure(() => JSON.stringify([props.threadId, 'activity', props.items[0]?.id]));
const failureCount = computed(() => props.items.reduce((count, item) => itemFailed(item) ? count + 1 : count, 0));
const failed = computed(() => failureCount.value > 0);
const latestRunning = computed(() => lastRunningItem(props.items));
const expanded = computed(() => props.summaryHidden || (expandedByUser.value ?? (props.running || (failed.value && !props.completed))));
const label = computed(() => {
  if (props.running) {
    if (!props.live) return '等待连接同步…';
    return runningActivityLabel(props.items);
  }
  return props.summary || activitySummary(props.items);
});
const activityState = computed(() => props.running ? (props.live ? 'running' : 'syncing') : failed.value ? 'failed' : 'completed');
const failureId = computed(() => contentId + '-failures');
const toggleLabel = computed(() => `${expanded.value ? '收起' : '展开'}执行记录：${label.value}`);
const rows = computed(() => props.items.flatMap((item) => item.type === 'fileChange' && item.changes?.length
  ? item.changes.map((change: { path: string }) => ({ item, changePath: change.path, key: item.id + ':' + change.path }))
  : [{ item, changePath: undefined, key: item.id }]));
// 多条记录折叠时不展开文件路径，也不为每条工具输出创建行对象。
const singleItem = computed(() => props.items.length === 1 && !(props.items[0]!.type === 'fileChange' && props.items[0]!.changes?.length > 1));
const icon = computed(() => {
  if (props.running && !props.live) return 'connection';
  const item = props.running ? latestRunning.value : props.items.find(item => item.type !== 'agentMessage');
  return item ? activityIconKind(item) : 'tool';
});

const records = ref<HTMLElement>();
const showCollapse = ref(false);
watch([expanded, toggle, records], ([open, title, list], _, cleanup) => {
  showCollapse.value = false;
  if (!open || !title || !list) return;
  const viewport = list.closest<HTMLElement>('.conversation-scroll');
  if (!viewport) return;
  // 末尾按钮不计入记录高度，收起内层输出后仍能准确判断是否超过一屏。
  const observer = new ResizeObserver(() => {
    const style = getComputedStyle(viewport);
    const available = viewport.clientHeight - parseFloat(style.scrollPaddingTop) - parseFloat(style.scrollPaddingBottom);
    showCollapse.value = available > 0 && title.offsetHeight + list.offsetHeight > available;
  });
  observer.observe(viewport);
  observer.observe(list);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

function collapseFromEnd() {
  expandedByUser.value = false;
  toggle.value?.focus({ preventScroll: true });
  toggle.value?.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
}

function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}
</script>

<template>
  <section :class="['activity-group', { 'activity-running': running, 'activity-failed': failed && !running, 'activity-inline': summaryHidden || singleItem }]" :data-activity-state="activityState">
    <ItemView v-if="singleItem" :data-history-row="'activity:' + items[0]!.id" :item="items[0]!" :change-path="rows[0]?.changePath" :active="running && live && items[0]!.id === (activeItemId || latestRunning?.id)" :thread-id="threadId" :theme="theme" :live="live" :streaming="running" @rendered="running && emit('rendered')" />
    <template v-else>
      <button v-if="!summaryHidden" ref="toggle" type="button" class="activity-toggle" :data-history-row="'activity:' + items.at(-1)!.id" :data-activity-state="activityState" :aria-expanded="expanded" :aria-controls="contentId" :aria-label="toggleLabel" :aria-describedby="failed && !running ? failureId : undefined"
        @keydown.enter="preventRepeatedEnter"
        @click="expandedByUser = !expanded">
        <ActivityIcon v-if="!summary" :kind="icon" />
        <span class="activity-label"><span :class="['activity-title', { 'execution-sheen': running && live && !expanded }]" :title="label">{{ label }}</span></span><span v-if="failed && !running" :id="failureId" class="activity-failure-count">{{ failureCount }} 项未成功</span><ArrowDown :class="['activity-chevron', { expanded }]" aria-hidden="true" />
      </button>
      <CollapseMotion :id="contentId" :open="expanded" :focus-target="toggle">
        <div ref="records" class="activity-items">
          <ItemView v-for="row in rows" :key="row.key" :data-history-row="row.key" :item="row.item" :panel-hidden="!expanded" :active="running && live && row.item.id === (activeItemId || latestRunning?.id)" :change-path="row.changePath" :thread-id="threadId" :theme="theme" :live="live" :streaming="running" @rendered="running && emit('rendered')" />
        </div>
        <button v-if="showCollapse" type="button" class="activity-collapse" :aria-controls="contentId" aria-expanded="true"
          @keydown.enter="preventRepeatedEnter" @click="collapseFromEnd">
          <ArrowDown aria-hidden="true" />收起执行记录
        </button>
      </CollapseMotion>
    </template>
  </section>
</template>

<style scoped>
.activity-toggle .activity-chevron { margin-inline-start: auto; transition: transform .24s var(--motion-ease); }
.activity-running { padding-block: 0; border-block: 0; }
.activity-items { margin-block-end: 6px; padding-inline-start: 10px; }
.activity-label { display: inline-flex; align-items: center; min-width: 0; }
.activity-failure-count { flex: none; font-size: 12px; }
.activity-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.activity-collapse { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 4px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--activity-text); font-size: 13px; cursor: pointer; }
.activity-collapse svg { width: 12px; height: 12px; transform: rotate(180deg); }
.activity-collapse:hover { color: var(--text); background: var(--hover); }
@media (pointer: coarse) { .activity-collapse { min-height: 44px; } }
.activity-toggle:focus-visible, .activity-collapse:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.activity-toggle[data-activity-state="syncing"] { color: var(--muted); }
.activity-items { scroll-margin-block: 8px; }
@media (prefers-reduced-motion: reduce) {
  .activity-toggle .activity-chevron { transition: none; }
  .activity-title.execution-sheen { animation: none; background: none; color: inherit; -webkit-text-fill-color: currentColor; }
}
</style>
