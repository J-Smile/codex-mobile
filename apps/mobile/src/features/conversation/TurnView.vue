<script setup lang="ts">
import { computed } from 'vue';
import ActivityGroup from './ActivityGroup.vue';
import ItemView from './ItemView.vue';
import ImageGroup from './ImageGroup.vue';
import FileChangeSummary from './FileChangeSummary.vue';
import ActivityIcon from './ActivityIcon.vue';
import { Warning } from '@element-plus/icons-vue';
import { assistantMessageText, conversationBlocks, itemRunning, turnDuration, type ConversationBlock } from './itemPresentation';
import type { Turn } from '../../types';

const props = defineProps<{ turn: Turn; threadId: string; theme: 'dark' | 'light'; live: boolean; cwd?: string; arrive?: boolean }>();
const emit = defineEmits<{ rendered: [] }>();
const blocks = computed<ConversationBlock[]>(previous => conversationBlocks(props.turn.items, previous, 'thread'));
const duration = computed(() => turnDuration(props.turn));
const summaryIndex = computed(() => {
  const activity = blocks.value.map(block => block.type).lastIndexOf('activity');
  return activity >= 0 ? activity : blocks.value.findIndex(block => block.items[0]?.type === 'agentMessage');
});
const failed = computed(() => props.turn.status === 'failed' || (props.turn.status === 'interrupted' && !!props.turn.error));
const failureMessage = computed(() => {
  const error = props.turn.error;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return '任务因异常中断。';
});
// 已存在的回复属于历史，只给打开后新到的正文播放进入效果。
const shownReplies = new Set(props.arrive ? [] : props.turn.items.filter(item => item.type === 'agentMessage' && assistantMessageText(item.text || '').trim()).map(item => item.id));
function rendered(itemId?: string) {
  if (itemId) shownReplies.add(itemId);
  emit('rendered');
}
</script>

<template>
  <section v-if="blocks.length || turn.status === 'inProgress' || failed || turn.status === 'interrupted'" class="turn">
    <template v-for="(block, index) in blocks" :key="block.id">
      <div v-if="duration && index === summaryIndex" class="turn-duration">{{ duration }}</div>
      <ActivityGroup v-if="block.type === 'activity'" :items="block.items" :shown-replies="shownReplies" :running="turn.status === 'inProgress' && index === blocks.length - 1 && block.items.some(itemRunning)" :completed="turn.status === 'completed'" :summary-hidden="turn.status === 'inProgress' && index === blocks.length - 1 && block.items.some(itemRunning)" :thread-id="threadId" :theme="theme" :live="live" @rendered="rendered" />
      <ImageGroup v-else-if="block.type === 'images'" :items="block.items" :thread-id="threadId" :theme="theme" />
      <ItemView v-else :item="block.items[0]!" :thread-id="threadId" :theme="theme" :streaming="turn.status === 'inProgress'" :live="live" :arrive="live && !shownReplies.has(block.id)" @rendered="rendered(block.id)" />
    </template>
    <Transition name="working-indicator">
      <div v-if="turn.status === 'inProgress' && !blocks.at(-1)?.items.some(itemRunning)" class="working-indicator" role="status"><ActivityIcon kind="tool" /><span :class="{ 'execution-sheen': live }">{{ live ? '处理中' : '等待连接同步…' }}</span></div>
    </Transition>
    <div v-if="failed" class="turn-failure" role="alert">
      <Warning aria-hidden="true" />
      <p>{{ failureMessage }}</p>
    </div>
    <p v-if="turn.status === 'interrupted' && !failed" class="turn-duration" role="status">已停止</p>
    <FileChangeSummary v-if="turn.status !== 'inProgress'" :items="turn.items" :turn-id="turn.id" :thread-id="threadId" :theme="theme" :cwd="cwd" />
  </section>
</template>
