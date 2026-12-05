<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { ArrowDown, Tools, Warning } from '@element-plus/icons-vue';
import ActivityIcon from './ActivityIcon.vue';
import ItemView from './ItemView.vue';
import ImageGroup from './ImageGroup.vue';
import CollapseMotion from '../../components/CollapseMotion.vue';
import { activitySummary, conversationBlocks, itemFailed, itemRunning, runningActivityLabel, type ConversationBlock } from './itemPresentation';
import type { ThreadItem } from '../../types';
import { useConversationDisclosure } from './useConversationHistory';

const props = defineProps<{ items: ThreadItem[]; running: boolean; threadId: string; theme: 'dark' | 'light'; live: boolean; completed?: boolean; groupProgress?: boolean; summaryHidden?: boolean; summary?: string; activeItemId?: string; shownReplies?: ReadonlySet<string> }>();
const emit = defineEmits<{ rendered: [itemId?: string] }>();
const contentId = useId();
const toggle = ref<HTMLButtonElement>();
const expandedByUser = useConversationDisclosure(() => JSON.stringify([props.threadId, props.groupProgress ? 'process' : 'activity', props.items[0]?.id]));
const segments = computed<ConversationBlock[]>(previous => props.groupProgress ? conversationBlocks(props.items, previous, 'process') : []);
const failed = computed(() => props.items.some(itemFailed));
const latestRunning = computed(() => [...props.items].reverse().find(itemRunning));
const expanded = computed(() => props.summaryHidden || (expandedByUser.value ?? (props.running || (failed.value && !props.completed))));
const label = computed(() => {
  if (props.running) {
    if (!props.live) return '等待连接同步…';
    return runningActivityLabel(props.items);
  }
  if (props.summary) return props.summary + (failed.value ? ' · 含失败记录' : '');
  return failed.value ? props.completed ? '查看执行过程 · 含失败记录' : '执行遇到问题' : activitySummary(props.items);
});
const rows = computed(() => props.items.flatMap((item) => item.type === 'fileChange' && item.changes?.length
  ? item.changes.map((change: { path: string }) => ({ item, changePath: change.path, key: item.id + ':' + change.path }))
  : [{ item, changePath: undefined, key: item.id }]));
const icon = computed(() => props.running && !props.live ? 'connection' : props.items.some(item => item.type === 'fileChange') ? 'file'
  : props.items.some(item => item.type === 'commandExecution') ? 'command' : 'tool');
</script>

<template>
  <section :class="['activity-group', { 'activity-running': running, 'activity-failed': failed && !running, 'conversation-process': groupProgress, 'activity-inline': summaryHidden }]">
    <button v-if="!summaryHidden" ref="toggle" class="activity-toggle" :aria-expanded="expanded" :aria-controls="contentId" @click="expandedByUser = !expanded">
      <Warning v-if="failed && !running" /><ActivityIcon v-else-if="!summary" :kind="icon" />
      <span class="activity-label"><span class="activity-title">{{ label }}</span></span><ArrowDown :class="['activity-chevron', { expanded }]" />
    </button>
    <CollapseMotion :id="contentId" :open="expanded" :focus-target="toggle">
      <div class="activity-items">
        <template v-if="groupProgress">
          <template v-for="segment in segments" :key="segment.id">
            <ImageGroup v-if="segment.type === 'images'" :items="segment.items" :thread-id="threadId" :theme="theme" />
            <ActivityGroup v-else-if="segment.type === 'activity'" :items="segment.items" :running="running && segment.items.some(itemRunning)" :summary-hidden="running && segment.items.some(itemRunning)" :completed="!segment.items.some(itemRunning)" :active-item-id="latestRunning?.id" :thread-id="threadId" :theme="theme" :live="live" @rendered="running && emit('rendered')" />
            <ItemView v-else :item="segment.items[0]!" :thread-id="threadId" :theme="theme" :live="live" :streaming="running" :arrive="running && live && !!shownReplies && !shownReplies.has(segment.id)" @rendered="emit('rendered', segment.id)" />
          </template>
        </template>
        <template v-else>
          <ItemView v-for="row in rows" :key="row.key" :item="row.item" :active="running && live && row.item.id === (activeItemId || latestRunning?.id)" :change-path="row.changePath" :thread-id="threadId" :theme="theme" :live="live" :streaming="running" @rendered="running && emit('rendered')" />
        </template>
      </div>
    </CollapseMotion>
    <div v-if="groupProgress && running && !latestRunning" class="working-indicator" role="status"><Tools aria-hidden="true" /><span :class="{ 'execution-sheen': live }">{{ live ? '处理中' : '等待连接同步…' }}</span></div>
  </section>
</template>

<style scoped>
.activity-toggle .activity-chevron { margin-inline-start: auto; transition: transform .24s var(--motion-ease); }
.activity-running { padding-block: 0; border-block: 0; }
.activity-running > .activity-toggle { padding-inline: 10px; border-radius: 12px; background: var(--panel); color: var(--text); }
.activity-failed > .activity-toggle > svg:first-child { color: var(--muted); }
.activity-items { margin-block-end: 6px; padding-inline-start: 10px; }
.activity-label { display: inline-flex; align-items: center; min-width: 0; }
.activity-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
@media (prefers-reduced-motion: reduce) {
  .activity-toggle .activity-chevron { transition: none; }
}
</style>
