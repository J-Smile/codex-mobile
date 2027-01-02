<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { RelayError } from '../../transport';
import { RelayConnection } from '../relay/connection';
import { formatDesktopName, type Desktop } from '../relay/devices';
import { dispatchFailed, dispatchLabels } from './workbench';

const states = {
  unassigned: '待关联', linked: '已关联', review: '待验收', accepted: '已接受', returned: '已退回',
};
type Task = { id: string; title: string; status: keyof typeof states; dispatchPhase?: keyof typeof dispatchLabels; continued?: boolean; collected?: boolean };
type TaskDetail = {
  threadId: string; revision: number; taskId: string; title: string; scope: string; acceptance: string;
  attemptId: string; workerId: string; projectId: string; sourceCount: number;
  phase?: keyof typeof dispatchLabels; requestId?: string; result?: string; evidence?: string;
};
type Group = { threadId: string; title: string; cwd: string; revision: number; tasks: Task[] };
type Device = { id: string; name: string; paired?: Desktop; online: boolean; status: string };
const props = defineProps<{ current: string; rows: Device[] }>();
const emit = defineEmits<{ 'restore-focus': []; writing: [active: boolean] }>();
const choices = computed(() => props.rows
  .filter(row => row.id !== props.current && row.paired)
  .map(row => ({ ...row, label: formatDesktopName(row.name, row.id, props.rows) })));
const selected = ref('');
const panel = ref<HTMLDetailsElement>();
const target = computed(() => choices.value.find(row => row.id === selected.value));
const groups = shallowRef<Group[]>();
const supportsTasks = ref(false);
const detail = shallowRef<TaskDetail>();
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
  if (pending.value) emit('writing', false);
  pending.value?.abort();
  pending.value = undefined;
  groups.value = undefined;
  detail.value = undefined;
  taskFilter.value = 'all';
  error.value = '';
}

// 目录推送会重新创建行对象。只有归属、授权或在线状态变化才撤下原摘要。
watch([
  selected, () => target.value?.paired?.publicKey, () => target.value?.online,
  () => target.value?.paired?.authorization, () => target.value?.paired?.phone?.publicKey.toString(),
], () => {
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

function validSummary(value: { groups?: Group[] } | null): value is { groups: Group[]; supportsTaskActions?: boolean } {
  return Array.isArray(value?.groups) && value.groups.every(group =>
    typeof group?.threadId === 'string' && typeof group.title === 'string' && typeof group.cwd === 'string'
    && Number.isSafeInteger(group.revision) && Array.isArray(group.tasks) && group.tasks.every(task =>
      typeof task?.id === 'string' && typeof task.title === 'string' && typeof task.status === 'string'
      && Object.hasOwn(states, task.status)
      && (task.continued === undefined || task.continued === false
        || (task.continued === true && task.status === 'linked' && !task.dispatchPhase))
      && (task.collected === undefined || task.collected === false || (task.collected === true && task.status === 'review'))
      && (task.dispatchPhase === undefined || (task.status === 'linked' && typeof task.dispatchPhase === 'string'
        && Object.hasOwn(dispatchLabels, task.dispatchPhase)))));
}

function readSummary() {
  return remoteRequest<{ groups?: Group[] }>('summary', result => {
    if (!validSummary(result)) { error.value = '工作台摘要格式不兼容，请检查目标电脑的版本。'; return; }
    supportsTasks.value = result.supportsTaskActions === true;
    groups.value = result.groups;
  });
}

function matchesTask(value: TaskDetail, group: Group, task: Task, submitted?: TaskDetail) {
  if (value?.threadId !== group.threadId || value.taskId !== task.id || value.title !== task.title
    || !Number.isSafeInteger(value.revision) || !Number.isSafeInteger(value.sourceCount) || value.sourceCount < 1
    || ![value.projectId, value.workerId, value.attemptId, value.scope, value.acceptance].every(v => typeof v === 'string' && v)) return false;
  if (value.phase === undefined) {
    return !submitted && task.status === 'linked' && !task.dispatchPhase && !value.requestId && !value.result
      && value.revision === group.revision;
  }
  if (typeof value.phase !== 'string' || !Object.hasOwn(dispatchLabels, value.phase)
    || typeof value.requestId !== 'string' || !value.requestId
    || (value.result !== undefined && (value.phase !== 'completed' || typeof value.result !== 'string' || !value.result.trim()
      || typeof value.evidence !== 'string' || !value.evidence.trim()))) return false;
  if (!submitted) return value.revision === group.revision
    && (task.collected ? !!value.result : !value.result && value.phase === task.dispatchPhase);
  if (value.revision <= group.revision || value.workerId !== submitted.workerId || value.projectId !== submitted.projectId
    || value.attemptId !== submitted.attemptId || value.scope !== submitted.scope || value.acceptance !== submitted.acceptance
    || value.sourceCount !== submitted.sourceCount) return false;
  // 首次派发只返回送达状态，执行进度和交付必须按原编号核对。
  if (submitted.requestId) return value.requestId === submitted.requestId;
  return ['unknown', 'not-dispatched', 'accepted', 'queued'].includes(value.phase);
}

function inspectTask(group: Group, task: Task, confirmed?: TaskDetail) {
  if (!supportsTasks.value || !groups.value?.includes(group) || !group.tasks.includes(task)) return;
  const { threadId, revision } = group;
  const filter = taskFilter.value;
  const taskId = task.id;
  const query = new URLSearchParams({ threadId, taskId });
  let body;
  if (confirmed) {
    if (detail.value !== confirmed || confirmed.threadId !== threadId || confirmed.taskId !== taskId
      || confirmed.revision !== revision || confirmed.result || dispatchFailed(confirmed.phase)) return;
    body = { threadId, revision, taskId, attemptId: confirmed.attemptId, ...(confirmed.phase
      ? { action: 'collect' }
      : { action: 'dispatch', confirm: 'send-task', expectedProjectId: confirmed.projectId }) };
  }
  return remoteRequest(body ? 'task' : 'task?' + query, (value: TaskDetail) => {
    if (!matchesTask(value, group, task, confirmed)) {
      error.value = '任务或回执与当前记录不匹配，请刷新核对。';
      return;
    }
    if (confirmed) {
      group.revision = value.revision;
      task.dispatchPhase = value.result ? undefined : value.phase;
      task.status = value.result ? 'review' : 'linked';
      task.collected = !!value.result;
      groups.value = [...groups.value!];
    }
    // 等待期间切换了筛选，只更新任务记录，不再打开原操作的详情。
    if (filter !== taskFilter.value) return;
    detail.value = value;
    if (!confirmed) return;
    if (filter === 'check' && !groupSummaries.value.some(summary => summary.check.includes(task))) {
      taskFilter.value = value.result ? 'review' : 'all';
    }
    // 核对按钮已卸载，横屏下列表重排会把回执挤出视口。用户已移到别处时不抢焦点。
    void nextTick(() => {
      const receipt = panel.value?.querySelector<HTMLElement>('.remote-detail');
      if (!receipt) return;
      const section = receipt.closest('details');
      if (section && filter !== taskFilter.value) section.open = true;
      if (document.activeElement !== document.body) return;
      receipt.focus({ preventScroll: true });
      receipt.closest('li')?.scrollIntoView({ block: 'start' });
    });
  }, body);
}

async function remoteRequest<T>(path: string, apply: (value: T) => void, body?: object) {
  const row = target.value;
  if (!row?.online || !row.paired || pending.value) return;
  const connection = new RelayConnection(row.paired);
  const controller = new AbortController();
  pending.value = controller;
  if (body) emit('writing', true);
  detail.value = undefined;
  error.value = '';
  const timeout = setTimeout(() => controller.abort(), 35_000);
  try {
    const response = await connection.request('/api/workbench/' + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-codex-mobile-contract': '2', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (!response.ok) {
      if ([401, 403].includes(response.status)) error.value = path === 'summary'
        ? '没有读取权限，请检查目标电脑的配对和授权。'
        : '请检查目标电脑的配对、权限和项目归属。';
      else if ([404, 405].includes(response.status)) error.value = '目标电脑不支持此工作台操作，请更新后重试。';
      else if (response.status === 409) error.value = '记录或执行目标已变更，请刷新后核对。';
      else error.value = '请在目标电脑核对工作台、执行对话和队列。';
      return;
    }
    const result = await response.json();
    if (!controller.signal.aborted) apply(result);
  } catch (failure) {
    if (!controller.signal.aborted) {
      error.value = failure instanceof RelayError ? failure.message : '无法读取工作台，请检查目标电脑的连接和版本。';
    }
  } finally {
    clearTimeout(timeout);
    connection.close();
    if (pending.value === controller) {
      pending.value = undefined;
      if (body) emit('writing', false);
      if (controller.signal.aborted) error.value = '工作台请求超时，请刷新核对。';
      if (error.value) {
        groups.value = undefined;
        if (body) error.value += ' 请先刷新，按原派发编号核对，勿重复发送。';
      }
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
    <p class="remote-note">读取摘要不会派发任务。进度以目标电脑上次核对的记录为准。</p>
    <p v-if="target && !target.online" role="status">{{ target.status }}，恢复在线后请重新读取。若未收到回执，请按原派发编号核对，勿重复发送。</p>
    <p v-else-if="pending" role="status">正在等待目标电脑响应…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="groups?.length === 0" role="status">没有可查看的已启用工作台。</p>
    <div v-if="groups?.length" class="remote-filters" role="group" aria-label="筛选所选电脑的任务">
      <button v-for="(label, key) in filterLabels" :key="key" type="button"
        :aria-pressed="taskFilter === key" @click="detail = undefined; taskFilter = key">{{ label }} {{ counts[key] }}</button>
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
          <div class="remote-task">
            <span>{{ task.title }}</span>
            <span :class="{ review: task.status === 'review' }">{{ task.dispatchPhase ? dispatchLabels[task.dispatchPhase] : states[task.status] }}</span>
          </div>
          <button v-if="supportsTasks && ((task.status === 'linked' && !task.continued) || task.collected)"
            class="text-button" type="button" :aria-disabled="!!pending" @click="inspectTask(summary.group, task)">
            {{ task.collected ? '查看交付' : task.dispatchPhase ? '查看派发记录' : '核对派发目标' }}
          </button>
          <section v-if="detail && detail.threadId === summary.group.threadId && detail.taskId === task.id" class="remote-detail" tabindex="-1">
            <p>{{ target?.label }} · {{ summary.group.cwd }} · 项目 {{ detail.projectId }}</p>
            <p>执行对话　{{ detail.workerId }}</p>
            <p>范围　{{ detail.scope }}</p>
            <p>验收条件　{{ detail.acceptance }}</p>
            <template v-if="!detail.phase">
              <p>仅发送本版任务和目标电脑上已选的 {{ detail.sourceCount }} 条原文，发送后无法撤回。</p>
              <button type="button" class="primary-button" @click="inspectTask(summary.group, task, detail)">确认派发本次任务</button>
            </template>
            <template v-else>
              <p>派发编号　{{ detail.requestId }}</p>
              <template v-if="detail.result">
                <p>待人工验收　{{ detail.result }}</p>
                <p class="remote-note">{{ detail.evidence }}</p>
              </template>
              <button v-else-if="!dispatchFailed(detail.phase)" class="text-button" type="button"
                @click="inspectTask(summary.group, task, detail)">核对进度与结果</button>
            </template>
            <button type="button" class="text-button" @click="detail = undefined">{{ detail.phase ? '关闭记录' : '取消' }}</button>
          </section>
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
.remote-controls, .remote-task { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.remote-detail { padding: 8px 0; white-space: pre-wrap; }
.remote-detail button { margin-inline-end: 8px; max-width: 100%; }
select { flex: 1; min-width: 0; min-height: 44px; padding: 0 8px; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: 10px; }
button { min-width: 44px; min-height: 44px; }
button:not(.primary-button) { color: var(--signal); }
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
ul { margin: 0; padding: 0; list-style: none; }
li { padding-block: 5px; }
@media (min-height: 451px) {
  li { scroll-margin-block-start: 60px; }
}
li span + span { flex: none; }
.remote-group .review { color: var(--signal); font-weight: 600; }
summary .review { margin-inline-end: 6px; white-space: nowrap; font-size: 13px; font-variant-numeric: tabular-nums; }
</style>
