<script setup lang="ts">
import { computed, ref } from 'vue';
import { Check, ChevronDown, ChevronLeft, ChevronRight, FileCode } from '@lucide/vue';
import type { ThreadItem, Turn } from '../../types';
import type { PendingInteraction } from './interactions';
import { changePathLabel, itemFailed, itemLabel, itemRunning, turnFileChanges } from './itemPresentation';

const props = defineProps<{ turns: Turn[]; cwd?: string; live: boolean; pending: PendingInteraction[] }>();
const emit = defineEmits<{ locate: [turnId: string]; request: [id: string]; file: [turnId: string, path: string] }>();
const pinned = ref('');
const index = computed<number>(previous => {
  const id = pinned.value;
  const latest = props.turns.length - 1;
  if (!id) return latest;
  // 流式更新通常不改变固定轮次的位置，补页后再按 ID 查找。
  if (previous !== undefined && props.turns[previous]?.id === id) return previous;
  const found = props.turns.findIndex(turn => turn.id === id);
  return found < 0 ? latest : found;
});
const turn = computed(() => props.turns[index.value]);
const atFirst = computed(() => index.value < 1);
const atLatest = computed(() => index.value === props.turns.length - 1);
// 只比较参与审阅的记录，新编辑尚未完成时沿用已有文件汇总。
function reviewItems(matches: (item: ThreadItem) => boolean) {
  return computed<ThreadItem[]>(previous => {
    const items = turn.value?.items.filter(matches) || [];
    return previous?.length === items.length && items.every((item, index) => item === previous[index]) ? previous : items;
  });
}
const edits = reviewItems(item => item.type === 'fileChange' && item.status === 'completed');
const executions = reviewItems(item => item.type === 'commandExecution');
const liveTurn = computed(() => props.live && turn.value?.status === 'inProgress');
const files = computed(() => turnFileChanges(edits.value));
const steps = computed(() => turn.value?.plan?.steps || []);
const commands = computed(() => executions.value.map(commandStatus));
const status = computed(() => {
  if (!turn.value) return '';
  switch (turn.value.status) {
    case 'completed': return '已结束';
    case 'inProgress': return props.live ? '执行中' : '待同步';
    case 'failed': return '执行失败';
    case 'interrupted': return '已停止';
    default: return '状态待确认';
  }
});
function commandStatus(command: ThreadItem) {
  if (command.status === 'declined') return { command, label: '已拒绝' };
  if (itemRunning(command)) {
    return { command, label: liveTurn.value ? '运行中' : '待同步' };
  }
  const code = typeof command.exitCode === 'number' ? '退出码 ' + command.exitCode : '';
  if (command.status === 'failed' || itemFailed(command)) {
    return { command, label: code ? '失败 · ' + code : '失败', failed: true };
  }
  const result = code || '未记录退出码';
  return { command, label: command.status === 'completed' ? '已完成 · ' + result : result };
}
function move(offset: number) {
  const target = props.turns[index.value + offset];
  if (target) pinned.value = target === props.turns.at(-1) ? '' : target.id;
}
</script>

<template>
  <section class="review" aria-label="任务审阅">
    <template v-if="pending.length">
      <h2>待处理 · {{ pending.length }}</h2>
      <button v-for="entry in pending" :key="entry.id" type="button" class="review-row pending" @click="emit('request', entry.id)">
        <span>{{ entry.title || (entry.kind === 'approval' ? '待审批' : '待回答') }}</span><ChevronRight />
      </button>
    </template>
    <template v-if="turn">
      <header>
        <button type="button" class="locate" title="在正文中定位" @click="emit('locate', turn.id)">{{ atLatest ? '最近一轮' : '前 ' + (turns.length - 1 - index) + ' 轮' }}</button>
        <span>{{ status }}</span>
        <button type="button" aria-label="审阅上一轮" :aria-disabled="atFirst" :tabindex="atFirst ? -1 : 0" @click="move(-1)"><ChevronLeft /></button>
        <button type="button" aria-label="审阅下一轮" :aria-disabled="atLatest" :tabindex="atLatest ? -1 : 0" @click="move(1)"><ChevronRight /></button>
      </header>
      <p v-if="turn.itemsPartial">本轮记录尚未载全</p>
      <h2>本轮编辑记录 · {{ files.length }}</h2>
      <button v-for="entry in files" :key="entry.path" v-memo="[entry, cwd, turn.id]"
        type="button" class="review-row" :title="entry.path" aria-haspopup="dialog"
        @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
        @click="emit('file', turn.id, entry.path)">
        <FileCode aria-hidden="true" />
        <span class="review-path" dir="rtl"><bdi dir="ltr"><span>{{ changePathLabel(entry.path, cwd).replace(/[^/]+$/, '') }}</span><strong>{{ entry.path.split(/[\\/]/).at(-1) }}</strong></bdi></span>
        <small v-if="entry.additions != null && entry.deletions != null" class="file-counts" title="已完成编辑的累计行数"><span class="lines-added">+{{ entry.additions }}</span><span class="lines-removed">−{{ entry.deletions }}</span></small>
        <small v-else>行数未知</small>
      </button>
      <p v-if="!files.length">暂无已完成的文件改动</p>
      <details v-if="steps.length" :key="turn.id + ':steps'" open>
        <summary>执行计划 · {{ steps.filter(step => step.status === 'completed').length }}/{{ steps.length }} <ChevronDown /></summary>
        <p v-if="turn.plan?.explanation">{{ turn.plan.explanation }}</p>
        <ol>
          <li v-for="(step, i) in steps" :key="i" :class="{ working: step.status === 'inProgress' && liveTurn }">
            <Check v-if="step.status === 'completed'" aria-label="已完成" /><small v-else>{{ i + 1 }}</small><span>{{ step.step }}</span>
          </li>
        </ol>
      </details>
      <details v-if="commands.length" :key="turn.id + ':commands'" v-memo="[commands, turn.id]">
        <summary>命令与验证 · {{ commands.length }} <ChevronDown /></summary>
        <p v-for="{ command, label, failed } in commands" :key="command.id" class="command">
          <span :class="{ failed }">{{ label }}</span>
          <code :title="command.command">{{ command.command || itemLabel(command) }}</code>
        </p>
      </details>
      <p v-else>未记录验证命令</p>
    </template>
  </section>
</template>

<style scoped>
.review { display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; padding-bottom: 10px; margin-bottom: 6px; border-bottom: 1px solid var(--border); font-size: 13px; }
.review button { font: inherit; border: 0; background: transparent; border-radius: 6px; color: var(--text); display: flex; align-items: center; min-height: 32px; padding: 5px 8px; }
.review button[aria-disabled="true"] { cursor: default; }
.review button[aria-disabled="true"] svg { opacity: .4; }
.review button:not([aria-disabled="true"]):hover, summary:hover { background: var(--hover); cursor: pointer; }
.review header, summary, li { display: flex; gap: 6px; align-items: center; }
.review header { gap: 0; }
.review header span { color: var(--muted); margin-right: auto; font-size: 12px; }
.review header button { padding: 5px; }
.review header .locate { font-weight: 600; }
.review h2, summary, .review p { margin: 0; padding: 5px 8px; color: var(--muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.review h2, summary { font-weight: 550; margin-top: 5px; }
.review-row { gap: 6px; text-align: left; }
.review-row > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.review-row[aria-haspopup="dialog"]:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.review-row > svg:first-child, .review-row > small:not(.file-counts), .review-path bdi > span { color: var(--muted); }
.review-row > small, .review-path bdi > span { font-size: 12px; white-space: nowrap; }
.review-path strong { font-weight: 600; }
.review .pending, .working { color: var(--link, var(--signal)); }
summary { justify-content: space-between; min-height: 32px; border-radius: 6px; }
summary::-webkit-details-marker { display: none; }
details:not([open]) summary svg { transform: rotate(-90deg); }
ol { list-style: none; padding: 0 8px; margin: 0; }
li { align-items: flex-start; padding: 4px 0; line-height: 1.5; overflow-wrap: anywhere; }
li small { flex: none; min-width: 16px; color: var(--muted); text-align: center; }
li svg { margin-top: 2px; }
.command code { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; color: var(--text); font-size: 12px; }
.failed { color: var(--error); }
@media (pointer: coarse) {
  .review button, summary { min-height: 44px; min-width: 44px; }
}
</style>
