<script lang="ts">
// 只在历史轮次首次排版或宽度变化时测量，用同一个观察器批量接收尺寸。
let historyMeasure: ResizeObserver | undefined;
</script>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import ActivityGroup from './ActivityGroup.vue';
import ItemView from './ItemView.vue';
import ImageGroup from './ImageGroup.vue';
import FileChangeSummary from './FileChangeSummary.vue';
import ActivityIcon from './ActivityIcon.vue';
import { ArrowDown, Check, Warning } from '@element-plus/icons-vue';
import CollapseMotion from '../../components/CollapseMotion.vue';
import { useConversationDisclosure } from './useConversationHistory';
import { conversationBlocks, itemRunning, turnDuration, type ConversationBlock } from './itemPresentation';
import type { Turn } from '../../types';

const props = defineProps<{ turn: Turn; threadId: string; theme: 'dark' | 'light'; live: boolean; cwd?: string; arrive?: boolean; deferLayout?: boolean; layoutWidth?: number }>();
const emit = defineEmits<{ rendered: [] }>();
const section = ref<HTMLElement>();
watch([section, () => props.deferLayout && props.turn.status === 'completed', () => props.layoutWidth], ([element, defer], _, cleanup) => {
  if (!element || !defer || !('contentVisibility' in element.style)) return;
  // 用相同的块格式化上下文测量占位，离屏时仍保留可查找和选择的正文。
  element.classList.add('deferred-turn');
  historyMeasure ??= new ResizeObserver((entries, observer) => {
    for (const { target, contentRect } of entries) {
      if (!contentRect.height) continue;
      const { style } = target as HTMLElement;
      style.containIntrinsicBlockSize = 'auto ' + contentRect.height + 'px';
      style.contentVisibility = 'auto';
      observer.unobserve(target);
    }
  });
  historyMeasure.observe(element);
  cleanup(() => {
    historyMeasure?.unobserve(element);
    element.classList.remove('deferred-turn');
    element.style.removeProperty('content-visibility');
    element.style.removeProperty('contain-intrinsic-block-size');
  });
}, { flush: 'post' });
const planId = useId();
const planToggle = ref<HTMLButtonElement>();
const planExpanded = useConversationDisclosure(() => JSON.stringify([props.threadId, 'plan', props.turn.id]));
const planSteps = computed(() => props.turn.plan?.steps || []);
const completedSteps = computed(() => planSteps.value.filter(step => step.status === 'completed').length);
const currentStep = computed(() => planSteps.value.find(step => step.status === 'inProgress'));
const stepStatus = computed(() => ({ pending: '待开始', completed: '已完成',
  inProgress: props.turn.status !== 'inProgress' ? '未完成' : props.live ? '进行中' : '等待同步' }));
const rerouteReason = computed(() => props.turn.modelReroute?.reason === 'highRiskCyberActivity'
  ? '服务端检测到高风险网络安全活动，因此为本轮切换了模型。' : props.turn.modelReroute?.reason);
watch([() => props.turn.plan, () => props.turn.modelReroute, () => props.turn.plan && planExpanded.value], () => emit('rendered'), { flush: 'post' });
const blocks = computed<ConversationBlock[]>(previous => conversationBlocks(props.turn.items, previous, 'thread'));
const runningBlock = computed(() => {
  const last = blocks.value.at(-1);
  return props.turn.status === 'inProgress' && last?.items.some(itemRunning) ? last : undefined;
});
const hasFileChanges = computed(() => props.turn.items.some(item => item.type === 'fileChange'));
const duration = computed(() => turnDuration(props.turn));
const summaryIndex = computed(() => {
  const list = blocks.value;
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index]!.type === 'activity') return index;
  }
  return list.findIndex(block => block.items[0]?.type === 'agentMessage');
});
const failed = computed(() => props.turn.status === 'failed' || (props.turn.status === 'interrupted' && !!props.turn.error));
const failureMessage = computed(() => {
  const error = props.turn.error;
  const message = typeof error === 'string' ? error
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : '';
  if (/\b429\s+Too Many Requests\b|\b(?:HTTP|status)[: ]+429\b/i.test(message)) {
    return '请求受限（429）';
  }
  return message || '任务因异常中断。';
});
// 已存在的回复属于历史，只给打开后新到的正文播放进入效果。
const shownReplies = new Set<string>();
if (!props.arrive) {
  for (const block of blocks.value) if (block.items[0]!.type === 'agentMessage') shownReplies.add(block.id);
}
function rendered(itemId?: string) {
  if (itemId) shownReplies.add(itemId);
  emit('rendered');
}
</script>

<template>
  <section v-if="blocks.length || planSteps.length || turn.modelReroute || turn.status === 'inProgress' || failed || turn.status === 'interrupted'" ref="section" class="turn" :data-history-turn="turn.id">
    <template v-for="(block, index) in blocks" :key="block.id">
      <div v-if="duration && index === summaryIndex" class="turn-duration">{{ duration }}</div>
      <ActivityGroup v-if="block.type === 'activity'" :items="block.items" :running="block === runningBlock" :completed="turn.status === 'completed'" :summary-hidden="block === runningBlock" :thread-id="threadId" :theme="theme" :live="live" @rendered="rendered" />
      <ImageGroup v-else-if="block.type === 'images'" :items="block.items" :thread-id="threadId" :theme="theme" />
      <ItemView v-else :data-history-row="block.id" :item="block.items[0]!" :thread-id="threadId" :theme="theme" :streaming="turn.status === 'inProgress'" :live="live" :arrive="live && !shownReplies.has(block.id)" @rendered="rendered(block.id)" />
    </template>
    <div v-if="turn.modelReroute" class="turn-model-notice" role="status">
      <p>本轮模型已切换：{{ turn.modelReroute.fromModel }} → {{ turn.modelReroute.toModel }}</p>
      <p v-if="rerouteReason">{{ rerouteReason }}</p>
    </div>
    <div v-if="planSteps.length" class="turn-plan">
      <button ref="planToggle" type="button" class="turn-plan-toggle" :aria-expanded="!!planExpanded" :aria-controls="planId"
        @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
        @click="planExpanded = !planExpanded">
        <span class="turn-plan-label"><span>执行计划 · 已完成 {{ completedSteps }}/{{ planSteps.length }}</span><span v-if="currentStep" class="turn-plan-current">{{ currentStep.step }}</span></span>
        <ArrowDown aria-hidden="true" :class="{ expanded: planExpanded }" />
      </button>
      <CollapseMotion :id="planId" :open="!!planExpanded" :focus-target="planToggle">
        <div class="turn-plan-details">
          <p v-if="turn.plan?.explanation" class="turn-plan-explanation">{{ turn.plan.explanation }}</p>
          <ol class="turn-plan-steps">
            <li v-for="(step, index) in planSteps" :key="index" :class="{ 'plan-step-current': step.status === 'inProgress' && turn.status === 'inProgress' && live }">
              <span class="plan-step-index"><Check v-if="step.status === 'completed'" aria-hidden="true" /><template v-else>{{ index + 1 }}</template></span>
              <span class="plan-step-text">{{ step.step }}</span><span class="plan-step-status">{{ stepStatus[step.status] }}</span>
            </li>
          </ol>
        </div>
      </CollapseMotion>
    </div>
    <Transition name="working-indicator">
      <div v-if="turn.status === 'inProgress' && !runningBlock" class="working-indicator" role="status"><ActivityIcon kind="tool" /><span :class="{ 'execution-sheen': live }">{{ live ? '处理中' : '等待连接同步…' }}</span></div>
    </Transition>
    <p v-if="turn.status === 'inProgress' && turn.retrying" class="turn-duration" role="status">正在重试…</p>
    <div v-if="failed" class="turn-failure" role="alert">
      <Warning aria-hidden="true" />
      <p>{{ failureMessage }}</p>
    </div>
    <p v-if="turn.status === 'interrupted' && !failed" class="turn-duration" role="status">已停止</p>
    <FileChangeSummary v-if="turn.status !== 'inProgress' && hasFileChanges" :items="turn.items" :turn-id="turn.id" :thread-id="threadId" :theme="theme" :cwd="cwd" />
  </section>
</template>

<style scoped>
.deferred-turn { display: flow-root; }
/* 相邻轮次已有间距，保持子项原先折叠在轮外的首尾外边距效果。 */
.turn + .deferred-turn > :first-child { margin-block-start: 0; }
.deferred-turn > :last-child { margin-block-end: 0; }
.turn-model-notice { margin-block: 12px; color: var(--muted); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.turn-model-notice p { margin: 4px 0; white-space: pre-wrap; }
.turn-plan { margin-block: 12px; min-width: 0; }
.turn-plan-toggle { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 44px; padding: 8px 0; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 13px; text-align: start; cursor: pointer; }
.turn-plan-toggle:hover { color: var(--text); }
.turn-plan-toggle:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: 6px; }
.turn-plan-label { display: grid; gap: 4px; min-width: 0; flex: 1; font-variant-numeric: tabular-nums; }
.turn-plan-current { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.turn-plan-toggle > svg { width: 16px; height: 16px; flex: none; transition: transform .24s var(--motion-ease); }
.turn-plan-toggle > svg.expanded { transform: rotate(180deg); }
.turn-plan-details { padding-block: 4px 8px; }
.turn-plan-explanation { margin: 0 0 12px; color: var(--muted); font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.turn-plan-steps { list-style: none; margin: 0; padding: 0; }
.turn-plan-steps li { display: flex; align-items: flex-start; gap: 8px; padding-block: 6px; font-size: 13px; line-height: 20px; color: var(--muted); }
.turn-plan-steps .plan-step-current { color: var(--text); }
.plan-step-index { width: 20px; flex: none; text-align: center; font-variant-numeric: tabular-nums; }
.plan-step-index svg { width: 16px; height: 16px; vertical-align: middle; }
.plan-step-text { min-width: 0; flex: 1; white-space: pre-wrap; overflow-wrap: anywhere; }
.plan-step-status { flex: none; font-size: 12px; }
@media (prefers-reduced-motion: reduce) {
  .turn-plan-toggle > svg { transition: none; }
}
</style>
