<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { RelayError } from '../../transport';
import { RelayConnection } from '../relay/connection';
import { formatDesktopName, type Desktop } from '../relay/devices';
import { dispatchFailed, dispatchLabels } from './workbench';

const states = {
  unassigned: '待关联', linked: '已关联', review: '待验收', accepted: '已接受', returned: '已退回',
};
type Task = { id: string; title: string; status: keyof typeof states; dispatchPhase?: keyof typeof dispatchLabels };
type Group = { threadId: string; title: string; cwd: string; revision: number; tasks: Task[] };
type Device = { id: string; name: string; paired?: Desktop; online: boolean; status: string };
const props = defineProps<{ current: string; rows: Device[] }>();
const emit = defineEmits<{ 'restore-focus': [] }>();
const choices = computed(() => props.rows
  .filter(row => row.id !== props.current && row.paired)
  .map(row => ({ ...row, label: formatDesktopName(row.name, row.id, props.rows) })));
const selected = ref('');
const panel = ref<HTMLDetailsElement>();
const target = computed(() => choices.value.find(row => row.id === selected.value));
const groups = shallowRef<Group[]>();
const statusLabels = { review: '待验收', check: '待核对', failed: '异常' };
const filterLabels = { all: '全部', ...statusLabels };
const taskFilter = ref<keyof typeof filterLabels>('all');
const groupSummaries = computed(() => (groups.value ?? []).map(group => ({
  group,
  all: group.tasks,
  review: group.tasks.filter(task => task.status === 'review'),
  check: group.tasks.filter(task => task.dispatchPhase === 'unknown' || task.dispatchPhase === 'completed'),
  failed: group.tasks.filter(task => dispatchFailed(task.dispatchPhase)),
})));
const counts = computed(() => groupSummaries.value.reduce((total, summary) => {
  total.all += summary.all.length;
  total.review += summary.review.length;
  total.check += summary.check.length;
  total.failed += summary.failed.length;
  return total;
}, { all: 0, review: 0, check: 0, failed: 0 }));
const visibleGroups = computed(() => taskFilter.value === 'all' ? groupSummaries.value
  : groupSummaries.value.filter(summary => summary[taskFilter.value].length));
const error = ref('');
const pending = shallowRef<AbortController>();

function clearSummary() {
  pending.value?.abort();
  pending.value = undefined;
  groups.value = undefined;
  taskFilter.value = 'all';
  error.value = '';
}

// 目录推送会重新创建行对象。只有归属、授权或在线状态变化才撤下原摘要。
watch([selected, () => target.value?.paired?.publicKey, () => target.value?.online], () => {
  clearSummary();
  if (!target.value) selected.value = '';
}, { flush: 'sync' });
onScopeDispose(clearSummary);

// 最后一台可选电脑移除时，选择框也会消失，在卸载前把焦点交回工作台。
watch(() => choices.value.length, count => {
  if (!count && panel.value?.contains(document.activeElement)) emit('restore-focus');
});

// 等待刷新时仍可浏览旧摘要，只在正在操作的控件被移除后回焦。
watch([groups, () => target.value?.online], async () => {
  const root = panel.value;
  if (!root?.open) return;
  const focused = root.querySelector('.remote-group :focus, .remote-filters :focus, .remote-controls button:focus');
  if (!focused) return;
  await nextTick();
  if (focused.isConnected || document.activeElement !== document.body) return;
  const filter = root.querySelector<HTMLButtonElement>('.remote-filters [aria-pressed="true"]');
  const control = root.querySelector<HTMLButtonElement>('.remote-controls button');
  (filter ?? control ?? root.querySelector('select'))?.focus();
});

function validSummary(value: { groups?: Group[] } | null): value is { groups: Group[] } {
  return Array.isArray(value?.groups) && value.groups.every(group =>
    typeof group?.threadId === 'string' && typeof group.title === 'string' && typeof group.cwd === 'string'
    && Number.isSafeInteger(group.revision) && Array.isArray(group.tasks) && group.tasks.every(task =>
      typeof task?.id === 'string' && typeof task.title === 'string' && typeof task.status === 'string'
      && Object.hasOwn(states, task.status)
      && (task.dispatchPhase === undefined || (task.status === 'linked' && typeof task.dispatchPhase === 'string'
        && Object.hasOwn(dispatchLabels, task.dispatchPhase)))));
}

async function readSummary() {
  const row = target.value;
  if (!row?.online || !row.paired || pending.value) return;
  const connection = new RelayConnection(row.paired);
  const controller = new AbortController();
  pending.value = controller;
  error.value = '';
  const timeout = setTimeout(() => controller.abort(), 35_000);
  try {
    const response = await connection.request('/api/workbench/summary', {
      method: 'GET', headers: { 'x-codex-mobile-contract': '2' }, signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (!response.ok) {
      if ([401, 403].includes(response.status)) error.value = '没有读取权限，请检查目标电脑的配对和授权。';
      else if ([404, 405].includes(response.status)) error.value = '目标电脑不支持工作台摘要，请更新后重试。';
      else error.value = '读取工作台摘要失败，请重试。';
      return;
    }
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (validSummary(result)) groups.value = result.groups;
    else error.value = '工作台摘要格式不兼容，请检查目标电脑的版本。';
  } catch (failure) {
    if (!controller.signal.aborted) {
      error.value = failure instanceof RelayError ? failure.message : '无法读取工作台摘要，请检查目标电脑的连接和版本。';
    }
  } finally {
    clearTimeout(timeout);
    connection.close();
    if (pending.value === controller) {
      pending.value = undefined;
      if (controller.signal.aborted) error.value = '读取工作台摘要超时，请重试。';
      if (error.value) groups.value = undefined;
    }
  }
}
</script>

<template>
  <details v-if="choices.length" ref="panel" class="remote-workbenches" @toggle="!($event.target as HTMLDetailsElement).open && (selected = '')">
    <summary>其他电脑的工作台</summary>
    <div class="remote-controls">
      <select v-model="selected" aria-label="选择已配对电脑">
        <option value="">选择已配对电脑</option>
        <option v-for="row in choices" :key="row.id" :value="row.id" :disabled="!row.online">
          {{ row.label }} · {{ row.status }}
        </option>
      </select>
      <button v-if="target?.online" class="text-button" type="button" :aria-disabled="!!pending" @click="readSummary">
        {{ error ? '重试' : groups ? '刷新' : '读取' }}
      </button>
    </div>
    <p v-if="target" class="remote-owner">{{ target.label }}</p>
    <p class="remote-note">只读已启用的工作台。执行进度以目标电脑上次核对的记录为准。</p>
    <p v-if="target && !target.online" role="status">{{ target.status }}，恢复在线后可重新读取。</p>
    <p v-else-if="pending" role="status">正在读取摘要…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="groups?.length === 0" role="status">没有可查看的已启用工作台。</p>
    <div v-if="groups?.length" class="remote-filters" role="group" aria-label="筛选所选电脑的任务">
      <button v-for="(label, key) in filterLabels" :key="key" type="button"
        :aria-pressed="taskFilter === key" @click="taskFilter = key">{{ label }} {{ counts[key] }}</button>
    </div>
    <p v-if="groups?.length && taskFilter !== 'all' && !counts[taskFilter] && !pending" role="status">
      这台电脑没有{{ filterLabels[taskFilter] }}的任务。
    </p>
    <details v-for="summary in visibleGroups" :key="taskFilter + ':' + summary.group.threadId"
      class="remote-group" :open="taskFilter !== 'all'">
      <summary>
        <template v-for="(label, key) in statusLabels" :key="key">
          <span v-if="(taskFilter === 'all' || taskFilter === key) && summary[key].length"
            class="review">{{ summary[key].length }} 项{{ label }}</span>
        </template>
        {{ summary.group.title || '未命名对话' }}
        <span class="remote-note">{{ summary.group.cwd }} · 版本 {{ summary.group.revision }} · {{ summary.all.length }} 项任务</span>
      </summary>
      <ul v-if="summary[taskFilter].length">
        <li v-for="task in summary[taskFilter]" :key="task.id">
          <span>{{ task.title }}</span>
          <span :class="{ review: task.status === 'review' }">{{ task.dispatchPhase ? dispatchLabels[task.dispatchPhase] : states[task.status] }}</span>
        </li>
      </ul>
    </details>
  </details>
</template>

<style scoped>
.remote-workbenches { overflow-wrap: anywhere; border-top: 1px solid var(--border); }
.remote-owner { font-weight: 600; }
.remote-workbenches :is(summary, select, button) { scroll-margin-block: 60px 16px; }
summary { min-height: 44px; padding: 10px 2px; cursor: pointer; font-weight: 500; }
.remote-controls, li { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
select { flex: 1; min-width: 0; min-height: 44px; padding: 0 8px; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: 10px; }
button { min-width: 44px; min-height: 44px; color: var(--signal); }
button[aria-disabled="true"] { cursor: default; color: var(--muted); }
p { margin: 6px 0; }
[role="alert"] { color: var(--error); }
.remote-note, li span + span { display: block; font-size: 13px; color: var(--muted); font-weight: 400; }
.remote-filters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; margin-block: 8px; }
.remote-filters button {
  padding: 4px; border: 0; border-radius: 10px; background: transparent;
  color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums;
}
.remote-filters button:hover { background: var(--hover); }
.remote-filters button[aria-pressed=true] { color: var(--signal); background: var(--signal-soft); font-weight: 600; }
.remote-group { padding-inline-start: 10px; border-inline-start: 2px solid var(--border); }
ul { margin: 0; padding: 0; }
li { padding-block: 5px; }
li span + span { flex: none; }
.remote-group .review { color: var(--signal); font-weight: 600; }
summary .review { margin-inline-end: 6px; white-space: nowrap; font-size: 13px; font-variant-numeric: tabular-nums; }
</style>
