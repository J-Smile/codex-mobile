<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { RelayError } from '../../transport';
import { RelayConnection } from '../relay/connection';
import { formatDesktopName, type Desktop } from '../relay/devices';
import { dispatchLabels } from './workbench';

const states = {
  unassigned: '待关联', linked: '已关联', review: '待验收', accepted: '已接受', returned: '已退回',
};
type Task = { id: string; title: string; status: keyof typeof states; dispatchPhase?: keyof typeof dispatchLabels };
type Group = { threadId: string; title: string; cwd: string; revision: number; tasks: Task[] };
type Device = { id: string; name: string; paired?: Desktop; online: boolean; status: string };
const props = defineProps<{ current: string; rows: Device[] }>();
const choices = computed(() => props.rows
  .filter(row => row.id !== props.current && row.paired)
  .map(row => ({ ...row, label: formatDesktopName(row.name, row.id, props.rows) })));
const selected = ref('');
const target = computed(() => choices.value.find(row => row.id === selected.value));
const groups = shallowRef<Group[]>();
const reviewOnly = ref(false);
const groupSummaries = computed(() => (groups.value ?? []).map(group => ({
  group, reviews: group.tasks.filter(task => task.status === 'review'),
})));
const taskCount = computed(() => groupSummaries.value.reduce((total, { group }) => total + group.tasks.length, 0));
const reviewCount = computed(() => groupSummaries.value.reduce((total, { reviews }) => total + reviews.length, 0));
const visibleGroups = computed(() => reviewOnly.value
  ? groupSummaries.value.filter(({ reviews }) => reviews.length)
  : groupSummaries.value);
const error = ref('');
const pending = shallowRef<AbortController>();

function clearSummary() {
  pending.value?.abort();
  pending.value = undefined;
  groups.value = undefined;
  reviewOnly.value = false;
  error.value = '';
}

// 目录推送会重新创建行对象。只有归属、授权或在线状态变化才撤下原摘要。
watch([selected, () => target.value?.paired?.publicKey, () => target.value?.online], () => {
  clearSummary();
  if (!target.value) selected.value = '';
}, { flush: 'sync' });
onScopeDispose(clearSummary);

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
  <details v-if="choices.length" class="remote-workbenches" @toggle="!($event.target as HTMLDetailsElement).open && (selected = '')">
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
      <button type="button" :aria-pressed="!reviewOnly" @click="reviewOnly = false">全部 {{ taskCount }}</button>
      <button type="button" :aria-pressed="reviewOnly" @click="reviewOnly = true">待验收 {{ reviewCount }}</button>
    </div>
    <p v-if="groups?.length && reviewOnly && !reviewCount && !pending" role="status">这台电脑没有待验收的任务。</p>
    <details v-for="{ group, reviews } in visibleGroups" :key="group.threadId" class="remote-group" :open="reviewOnly">
      <summary>
        <span v-if="reviews.length" class="review">{{ reviews.length }} 项待验收</span>
        {{ group.title || '未命名对话' }}
        <span class="remote-note">{{ group.cwd }} · 版本 {{ group.revision }} · {{ group.tasks.length }} 项任务</span>
      </summary>
      <ul v-if="group.tasks.length">
        <li v-for="task in reviewOnly ? reviews : group.tasks" :key="task.id">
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
.remote-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; margin-block: 8px; }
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
