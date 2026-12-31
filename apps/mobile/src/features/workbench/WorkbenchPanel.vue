<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { ArrowLeft, Close, Refresh } from '@element-plus/icons-vue';
import { ApiError, requestItem } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';
import type { DesktopThread, Turn } from '../../types';
import { conversationLink } from '../conversation/links';
import { useConversationItemDetail } from '../conversation/useConversationHistory';
import { useThreadCatalog } from '../threads/useThreadCatalog';
import { attemptStatus, dispatchFailed, sourceText, useWorkbench, type Task } from './workbench';

const props = defineProps<{
  threadId: string; docked: boolean; desktopName?: string; canDispatch?: boolean;
  turns: Turn[]; more: boolean; loading: boolean; historyError: string;
  threads: DesktopThread[]; knownThread: (id: string) => DesktopThread | undefined; catalogEvents: boolean;
}>();
const emit = defineEmits<{ close: []; older: []; expired: []; 'open-link': [event: MouseEvent] }>();
const titleId = useId();
const panel = ref<HTMLElement>();
const heading = ref<HTMLElement>();
const alert = ref<HTMLElement>();
const open = ref(true);
const expired = () => emit('expired');
const { group, version, busy, stale, owner, writable, error, sync } = useWorkbench(props.threadId, expired);
const pages = { overview: '协作工作台', addSource: '登记原文', addTask: '登记任务', link: '关联执行对话',
  dispatch: '派发任务', deliver: '登记交付', review: '验收交付', handoff: '更换主对话' };
type Page = keyof typeof pages;
const page = ref<Page>('overview');
const taskId = ref('');
const task = computed(() => group.value?.tasks.find(entry => entry.id === taskId.value));
const current = computed(() => task.value?.attempts.at(-1));
const tasks = computed(() => group.value?.tasks.map(entry => {
  const last = entry.attempts.at(-1);
  return { entry, last, awaitingReview: !!last?.result && !last.decision };
}) ?? []);
const pending = computed(() => tasks.value.filter(({ last }) => last?.decision !== 'accept'));
const taskFilters = computed(() => ({
  all: { label: '全部', items: tasks.value },
  pending: { label: '未决', items: pending.value },
  review: { label: '待验收', items: tasks.value.filter(task => task.awaitingReview) },
  accepted: { label: '已接受', items: tasks.value.filter(({ last }) => last?.decision === 'accept') },
}));
const taskFilter = ref<keyof typeof taskFilters.value>('all');
const visibleTasks = computed(() => taskFilters.value[taskFilter.value].items);
const revisions = computed(() => group.value?.sources.filter(source =>
  source.supersedes && current.value?.sourceIds.includes(source.supersedes) && !current.value.sourceIds.includes(source.id)) ?? []);
const latestSources = computed(() => {
  const sources = group.value?.sources ?? [];
  const superseded = new Set(sources.map(source => source.supersedes));
  return sources.filter(source => !superseded.has(source.id));
});
function threadLabel(id: string) {
  const title = props.knownThread(id)?.title;
  return title ? title + ' · ' + id : id;
}
function sourceLabel(id: string) {
  const index = group.value?.sources.findIndex(source => source.id === id) ?? -1;
  return index < 0 ? '缺少依据 ' + id : '原文 ' + (index + 1);
}
function deliveryFields(attempt: Task['attempts'][number]) {
  const fields = attempt.result ? [
    ['交付结果', attempt.result],
    ['验证证据', attempt.evidence],
    ['未验证项', attempt.unverified || '未填写'],
  ] : [];
  if (attempt.feedback) fields.push(['验收意见', attempt.feedback]);
  return fields;
}

const messageKey = ref('');
const messages = computed(() => {
  if (page.value !== 'addSource') return [];
  const saved = new Set(group.value?.sources.filter(source => source.threadId === props.threadId)
    .map(source => JSON.stringify([source.turnId, source.itemId])));
  return props.turns.flatMap(turn => turn.items.flatMap(item => {
    if (item.type !== 'userMessage' || !item.id || !turn.id) return [];
    const key = JSON.stringify([turn.id, item.id]);
    if (saved.has(key)) return [];
    const text = sourceText(item);
    if (!item.deferredBody && !text.trim()) return [];
    return [{ key, turnId: turn.id, item, label: item.deferredBody ? '长消息 · ' + item.id : text.slice(0, 64) }];
  })).reverse();
});
const message = computed(() => messages.value.find(entry => entry.key === messageKey.value));
const detail = useConversationItemDetail(() => JSON.stringify([props.threadId, message.value?.item.id]));
const original = computed(() => {
  const item = message.value?.item;
  if (!item) return '';
  if (!item.deferredBody) return sourceText(item);
  return detail.detail.value && detail.version.value === item.detailVersion ? sourceText(detail.detail.value) : '';
});
const detailError = ref('');
const retry = ref(0);
watch([messageKey, () => message.value?.item.detailVersion, retry], async (_, __, cleanup) => {
  detailError.value = '';
  const item = message.value?.item;
  if (!item?.deferredBody || original.value) return;
  let active = true;
  cleanup(() => { active = false; });
  try {
    const full = await requestItem(props.threadId, item.id, item.detailVersion);
    if (!active) return;
    if (!sourceText(full).trim()) { detailError.value = '没有可登记的完整文字。'; return; }
    detail.save(full, item.detailVersion);
  } catch (failure) {
    if (!active) return;
    if (failure instanceof ApiError && failure.status === 401) expired();
    else detailError.value = (failure as Error).message;
  }
});

const targetQuery = ref('');
const targetId = ref('');
const picking = computed(() => !!group.value && (page.value === 'link' || page.value === 'handoff'));
const catalog = useThreadCatalog({
  authenticated: () => open.value, active: () => picking.value, search: true,
  events: () => props.catalogEvents, scope: () => ({ query: targetQuery.value.trim() }), expired, metadata: () => {},
});
const targets = computed(() => {
  const list = targetQuery.value.trim() ? catalog.threads.value : props.threads;
  return list.filter(thread => thread.id !== props.threadId && !thread.archived);
});
const target = computed(() => targets.value.find(thread => thread.id === targetId.value));
watch(targetQuery, () => { targetId.value = ''; });
const sourceIds = ref<string[]>([]);
const checkedTasks = ref<string[]>([]);
const supersedes = ref('');
const title = ref('');
const scope = ref('');
const acceptance = ref('');
const result = ref('');
const evidence = ref('');
const unverified = ref('');
const feedback = ref('');
const confirmed = ref(false);
watch(targetId, () => {
  if (page.value !== 'handoff') return;
  sourceIds.value = [];
  checkedTasks.value = [];
  confirmed.value = false;
});
const canSubmit = computed(() => {
  if (busy.value || !writable.value) return false;
  switch (page.value) {
    case 'addSource': return !!original.value.trim();
    case 'addTask': return !!(title.value && scope.value && acceptance.value);
    case 'dispatch': return !!props.canDispatch && !!current.value && !current.value.dispatch
      && !current.value.result && !revisions.value.length && confirmed.value;
    case 'deliver': return !!(result.value && evidence.value);
    case 'review': return true;
    case 'link': return !!target.value && !catalog.stale.value && sourceIds.value.length > 0;
    case 'handoff': {
      const sources = group.value?.sources ?? [];
      return !!target.value && !catalog.stale.value && confirmed.value && sources.length > 0
        && sources.every(source => source.text.trim() && sourceIds.value.includes(source.id))
        && pending.value.every(({ entry }) => checkedTasks.value.includes(entry.id));
    }
    default: return false;
  }
});

function focusPanel(element?: HTMLElement) {
  const root = panel.value;
  if (!open.value || !root || !element) return;
  const active = root.ownerDocument.activeElement;
  const surface = root.closest('dialog') ?? root;
  // WebKit 点击按钮后可能仍聚焦外层面板。用户已移到聊天等其他区域时才跳过回焦。
  if (active && !surface.contains(active) && !active.contains(root)) return;
  element.focus({ preventScroll: true });
  if (element === heading.value) root.scrollIntoView({ block: 'start' });
  else element.scrollIntoView({ block: element === alert.value ? 'start' : 'nearest' });
}
function show(next: Page, selected?: Task) {
  const previous = page.value;
  page.value = next;
  taskId.value = selected?.id ?? '';
  targetQuery.value = targetId.value = messageKey.value = supersedes.value = '';
  title.value = scope.value = acceptance.value = result.value = evidence.value = unverified.value = feedback.value = '';
  sourceIds.value = [];
  checkedTasks.value = [];
  confirmed.value = false;
  if (!stale.value) error.value = '';
  void nextTick(() => {
    if (alert.value) return focusPanel(alert.value);
    // 概览刷新后保留仍在面板内的焦点，控件消失时才回到标题。
    if (next === 'overview' && previous === 'overview' && panel.value?.contains(panel.value.ownerDocument.activeElement)) return;
    if (next === 'overview' && previous !== 'overview') {
      // 验收后任务可能移出当前筛选，留在筛选入口，不跳到另一项的操作按钮。
      const selector = selected ? '.current-task > summary' : `[data-entry="${previous}"]`;
      const target = panel.value?.querySelector<HTMLElement>(selector)
        ?? panel.value?.querySelector<HTMLElement>('.task-filters [aria-pressed="true"]');
      if (target) return focusPanel(target);
    }
    focusPanel(heading.value);
  });
}
watch(version, (_, previous) => {
  if (previous === undefined) return;
  if (page.value === 'addTask') taskFilter.value = 'all';
  show('overview', task.value);
});
watch(alert, focusPanel, { flush: 'post' });
watch(panel, (root, _, cleanup) => {
  const sheet = root?.closest('.native-sheet-content');
  if (!root || !sheet) return;
  // 触屏键盘分段升降时，只跟随抽屉中仍在编辑的字段。
  const observer = new ResizeObserver(() => {
    if (open.value) root.querySelector<HTMLElement>('input:focus, textarea:focus, select:focus')?.scrollIntoView({ block: 'nearest' });
  });
  observer.observe(sheet);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
watch(heading, element => {
  if (props.docked && element) {
    if (open.value) focusPanel(element);
    else emit('close');
  }
}, { flush: 'post' });
function close() {
  if (props.docked) emit('close');
  else open.value = false;
}
function onEscape(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (event.repeat) return;
  if (page.value === 'overview' || busy.value) close();
  else show('overview', task.value);
}
async function reread() {
  const previous = version.value;
  if (await sync() && (previous === undefined || version.value === previous)) focusPanel(heading.value);
}
function preventRepeat(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && !(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
}
function submit(decision?: 'accept' | 'return') {
  if (!canSubmit.value) return;
  const selected = task.value;
  const attempt = current.value;
  switch (page.value) {
    case 'addSource':
      if (message.value && original.value.trim()) void sync({ action: 'addSource', turnId: message.value.turnId,
        itemId: message.value.item.id, supersedes: supersedes.value || undefined });
      break;
    case 'addTask':
      void sync({ action: 'addTask', title: title.value, scope: scope.value, acceptance: acceptance.value });
      break;
    case 'link':
      if (selected && target.value) void sync({ action: 'link', taskId: selected.id, targetThreadId: target.value.id, sourceIds: sourceIds.value });
      break;
    case 'dispatch':
      if (selected && attempt) void sync({ action: 'dispatch', taskId: selected.id, attemptId: attempt.id, confirm: 'send-task' });
      break;
    case 'deliver':
      if (selected && attempt) void sync({ action: 'deliver', taskId: selected.id, attemptId: attempt.id,
        result: result.value, evidence: evidence.value, unverified: unverified.value });
      break;
    case 'review':
      if (selected && attempt && decision && (decision === 'accept' ? attempt.result && !revisions.value.length : feedback.value)) void sync({ action: 'review', taskId: selected.id,
        attemptId: attempt.id, decision, feedback: feedback.value });
      break;
    case 'handoff':
      if (target.value && group.value && confirmed.value) void sync({ action: 'handoff',
        targetThreadId: target.value.id, sourceIds: group.value.sources.map(source => source.id) });
  }
}
</script>

<template>
  <component :is="docked ? 'section' : NativeSheet"
    v-bind="docked ? { 'aria-labelledby': titleId } : { open, labelledby: titleId, panelClass: 'settings-modal' }"
    @close="close" @after-close="emit('close')">
    <div ref="panel" class="workbench" :class="{ docked }" :aria-busy="busy"
      @keydown.esc.stop="onEscape"
      @keydown.enter="preventRepeat">
      <header class="modal-heading">
        <button v-if="page !== 'overview'" type="button" class="icon-button" aria-label="返回工作台" :disabled="busy" @click="show('overview', task)"><ArrowLeft /></button>
        <h2 :id="titleId" ref="heading" tabindex="-1">{{ pages[page] }}</h2>
        <button v-if="page === 'overview' && group && !stale" type="button" class="icon-button" aria-label="刷新工作台" :aria-disabled="busy" @click="sync()"><Refresh /></button>
        <button type="button" class="icon-button" aria-label="关闭协作工作台" @click="close"><Close /></button>
      </header>
      <p class="note">{{ desktopName || '当前电脑' }} · {{ canDispatch ? '仅确认派发后发送消息。' : '手动登记，不会向对话发送消息。' }}</p>
      <p v-if="error" ref="alert" role="alert" tabindex="-1">{{ error }}</p>
      <button v-if="stale" type="button" class="secondary-button" :disabled="busy" @click="reread">重新读取记录</button>
      <p v-if="busy" role="status">正在同步记录…</p>
      <template v-if="group === null">
        <p>启用后，此对话将成为主对话。原文和协作记录保存在当前电脑，停用后仍可查看。</p>
        <button type="button" class="primary-button" :disabled="busy || stale" @click="sync({ action: 'create' })">启用协作</button>
      </template>
      <template v-else-if="group && page === 'overview'">
        <p v-if="!owner" role="status">已换主，请前往
          <a :href="conversationLink(group.threadId)" @click="emit('open-link', $event)">{{ threadLabel(group.threadId) }}</a>
          继续协作。此处仅可查看。
        </p>
        <template v-else-if="!group.enabled">
          <p>协作已停用，原文和任务记录已保留。</p>
          <button type="button" class="primary-button" :disabled="busy || stale" @click="sync({ action: 'setEnabled', enabled: true })">重新启用协作</button>
        </template>
        <slot v-if="writable" :focusHeading="() => focusPanel(heading)" />
        <div class="section-heading">
          <h3>任务</h3>
          <button v-if="writable" type="button" class="text-button" :disabled="busy" data-entry="addTask" @click="show('addTask')">登记任务</button>
        </div>
        <div v-if="tasks.length" class="task-filters" role="group" aria-label="筛选任务">
          <button v-for="(filter, key) in taskFilters" :key="key" type="button"
            :aria-pressed="taskFilter === key" @click="taskFilter = key">
            {{ filter.label }} <span>{{ filter.items.length }}</span>
          </button>
        </div>
        <p v-if="!tasks.length" class="note">还没有任务。</p>
        <p v-else-if="!visibleTasks.length" class="note" role="status">没有符合「{{ taskFilters[taskFilter].label }}」的任务。</p>
        <details v-for="{ entry, last, awaitingReview } in visibleTasks" :key="entry.id" class="task"
          :class="{ 'current-task': entry.id === taskId }" :open="entry.id === taskId">
          <summary>
            {{ entry.title }}
            <span class="task-status" :class="{ 'awaiting-review': awaitingReview }">
              <template v-if="last">第 {{ entry.attempts.length }} 版 · </template>{{ attemptStatus(last) }}
            </span>
          </summary>
          <p class="verbatim"><span class="note">范围</span>{{ entry.scope }}</p>
          <p class="verbatim"><span class="note">验收条件</span>{{ entry.acceptance }}</p>
          <details v-for="(attempt, index) in entry.attempts" :key="attempt.id" class="version" :open="attempt === last">
            <summary>第 {{ index + 1 }} 版 · {{ attemptStatus(attempt) }}</summary>
            <span class="note">执行对话　</span><a :href="conversationLink(attempt.threadId)" @click="emit('open-link', $event)">{{ threadLabel(attempt.threadId) }}</a>
            <p class="note">依据　{{ attempt.sourceIds.map(sourceLabel).join('、') }}</p>
            <p v-if="attempt.dispatch" class="note">派发编号　{{ attempt.dispatch.requestId }}<br>
              项目　{{ attempt.dispatch.projectId }}<template v-if="attempt.dispatch.turnId"><br>执行轮次　{{ attempt.dispatch.turnId }}</template>
            </p>
            <dl v-if="attempt.result || attempt.feedback" class="delivery">
              <template v-for="[label, value] in deliveryFields(attempt)" :key="label">
                <dt>{{ label }}</dt>
                <dd class="verbatim">{{ value }}</dd>
              </template>
            </dl>
          </details>
          <template v-if="writable && last?.decision !== 'accept'">
            <template v-if="!last || last.decision === 'return'">
              <p v-if="!latestSources.length" class="note">请先登记原文，再关联执行对话。</p>
              <button v-else type="button" class="secondary-button" :disabled="busy" @click="show('link', entry)">{{ entry.attempts.length ? '关联新版本' : '关联执行对话' }}</button>
            </template>
            <template v-else-if="!last.result && !last.dispatch">
              <button v-if="canDispatch" type="button" class="primary-button" :disabled="busy" @click="show('dispatch', entry)">派发任务</button>
              <button type="button" class="secondary-button" :disabled="busy" @click="show('deliver', entry)">登记交付</button>
            </template>
            <button v-else-if="dispatchFailed(last.dispatch?.phase)" type="button" class="secondary-button" :disabled="busy" @click="show('review', entry)">退回修改</button>
            <template v-else-if="!last.result">
              <p v-if="last.dispatch?.phase === 'unknown'" class="note">未确认是否送达。核对原派发不会再次发送。</p>
              <button type="button" class="secondary-button" :disabled="busy"
                @click="sync({ action: 'collect', taskId: entry.id, attemptId: last.id })">核对进度与结果</button>
            </template>
            <button v-else type="button" class="secondary-button" :disabled="busy" @click="show('review', entry)">验收交付</button>
          </template>
        </details>
        <div class="section-heading">
          <h3>原始依据 · {{ group.sources.length }}</h3>
          <button v-if="writable" type="button" class="text-button" :disabled="busy" data-entry="addSource" @click="show('addSource')">登记原文</button>
        </div>
        <p v-if="!group.sources.length" class="note">从本对话选择一条用户消息，后续可登记修订。</p>
        <details v-for="(source, index) in group.sources" :key="source.id">
          <summary>原文 {{ index + 1 }}{{ source.supersedes ? ' · 修订自' + sourceLabel(source.supersedes) : '' }}
            <span class="excerpt">{{ source.text }}</span>
          </summary>
          <p class="verbatim">{{ source.text }}</p>
          <p class="note">对话 <a :href="conversationLink(source.threadId)" @click="emit('open-link', $event)">{{ source.threadId }}</a><br>
            轮次 {{ source.turnId }} · 条目 {{ source.itemId }}</p>
        </details>
        <details v-if="group.handoffs.length">
          <summary>换主记录 · {{ group.handoffs.length }}</summary>
          <section v-for="handoff in group.handoffs" :key="handoff.from" class="version">
            <a :href="conversationLink(handoff.from)" @click="emit('open-link', $event)">{{ threadLabel(handoff.from) }}</a>
            → <a :href="conversationLink(handoff.to)" @click="emit('open-link', $event)">{{ threadLabel(handoff.to) }}</a>
            <p class="note">{{ handoff.sourceIds.map(sourceLabel).join('、') }}</p>
          </section>
        </details>
        <div v-if="writable" class="section-heading">
          <button type="button" class="secondary-button" :disabled="busy || !group.sources.length" data-entry="handoff" @click="show('handoff')">更换主对话</button>
          <button type="button" class="text-button" :disabled="busy" @click="sync({ action: 'setEnabled', enabled: false })">停用协作</button>
        </div>
      </template>
      <form v-else-if="group" @submit.prevent="submit()">
        <fieldset :disabled="busy || stale">
          <template v-if="task">
            <h3>{{ task.title }} · 第 {{ task.attempts.length + (page === 'link' ? 1 : 0) }} 版</h3>
            <p class="verbatim">范围　{{ task.scope }}</p>
            <p class="verbatim">验收条件　{{ task.acceptance }}</p>
            <p v-if="current?.feedback" class="verbatim">上版反馈　{{ current.feedback }}</p>
            <template v-if="current && page !== 'link'">
              <span class="note">执行对话　</span><a :href="conversationLink(current.threadId)" @click="emit('open-link', $event)">{{ threadLabel(current.threadId) }}</a>
              <details>
                <summary>依据　{{ current.sourceIds.map(sourceLabel).join('、') }}</summary>
                <p v-for="source in group.sources.filter(item => current?.sourceIds.includes(item.id))" :key="source.id" class="verbatim">{{ sourceLabel(source.id) }}　{{ source.text }}</p>
              </details>
              <p v-if="revisions.length" class="note">依据已有修订（{{ revisions.map(item => sourceLabel(item.id)).join('、') }}）。请退回本次交付，按新依据重新关联。</p>
            </template>
          </template>
          <template v-if="page === 'addSource'">
            <label>本对话的用户消息
              <select v-model="messageKey">
                <option disabled value="">选择尚未登记的消息</option>
                <option v-for="(entry, index) in messages" :key="entry.key" :value="entry.key">{{ messages.length - index }} · {{ entry.label }}</option>
              </select>
            </label>
            <p v-if="!messages.length" class="note">已加载的消息中没有新的用户文字。</p>
            <p v-if="historyError" role="alert">{{ historyError }}</p>
            <button v-if="more" type="button" class="text-button" :disabled="loading" @click="emit('older')">{{ loading ? '正在读取…' : '读取更早的消息' }}</button>
            <template v-if="message">
              <p class="note">轮次 {{ message.turnId }} · 条目 {{ message.item.id }}</p>
              <p v-if="original" class="verbatim">{{ original }}</p>
              <p v-else-if="detailError" role="alert">{{ detailError }} <button type="button" class="text-button" @click="retry++">重新读取</button></p>
              <p v-else role="status">正在读取完整文字…</p>
            </template>
            <label v-if="latestSources.length">修订哪条原文
              <select v-model="supersedes">
                <option value="">作为独立依据</option>
                <option v-for="source in latestSources" :key="source.id" :value="source.id">{{ sourceLabel(source.id) }} · {{ source.text.slice(0, 48) }}</option>
              </select>
            </label>
            <p v-if="supersedes" class="verbatim">修订前　{{ latestSources.find(source => source.id === supersedes)?.text }}</p>
            <p class="note">只登记允许保存在当前电脑的原文。修订会保留旧版。</p>
          </template>
          <template v-if="page === 'addTask'">
            <label>任务标题<input v-model.trim="title" required></label>
            <label>范围<textarea v-model.trim="scope" required rows="3"></textarea></label>
            <label>验收条件<textarea v-model.trim="acceptance" required rows="3"></textarea></label>
          </template>
          <template v-if="picking">
            <label>查找已有对话<input v-model="targetQuery" type="search" placeholder="搜索当前电脑的聊天" @keydown.enter.prevent></label>
            <label>{{ page === 'link' ? '执行对话' : '新主对话' }}
              <select v-model="targetId" :disabled="catalog.stale.value">
                <option disabled value="">选择独立对话</option>
                <option v-for="thread in targets" :key="thread.id" :value="thread.id">{{ thread.title }} · {{ thread.id.slice(-8) }}</option>
              </select>
            </label>
            <p v-if="target" class="note">{{ target.title }} · {{ target.id }}<br>{{ target.cwd }}</p>
            <p v-if="catalog.error.value" role="alert">{{ catalog.error.value }}
              <button type="button" class="text-button" @click="catalog.refresh(true)">重新搜索</button>
            </p>
            <p v-else-if="catalog.loading.value || catalog.stale.value" role="status">正在查找对话…</p>
            <p v-else-if="!targets.length" class="note">当前列表没有其他对话，可按标题搜索。</p>
            <button v-if="catalog.nextCursor.value" type="button" class="text-button" :disabled="catalog.loading.value" @click="catalog.load()">更多对话</button>
            <h3>{{ page === 'link' ? '选择执行依据' : '核对全部原文与修订' }}</h3>
            <label v-for="source in page === 'link' ? latestSources : group.sources" :key="source.id" class="choice">
              <input v-model="sourceIds" type="checkbox" :value="source.id">
              <span>{{ sourceLabel(source.id) }}{{ source.supersedes ? ' · 修订自' + sourceLabel(source.supersedes) : '' }}
                <span class="verbatim">{{ source.text || '缺少原文，无法核对' }}</span>
                <span v-if="page === 'handoff'" class="note">{{ source.threadId }} · {{ source.turnId }} · {{ source.itemId }}</span>
              </span>
            </label>
          </template>
          <template v-if="page === 'handoff'">
            <h3>核对未决任务 · {{ pending.length }}</h3>
            <label v-for="{ entry, last } in pending" :key="entry.id" class="choice">
              <input v-model="checkedTasks" type="checkbox" :value="entry.id">
              <span>{{ entry.title }} · {{ attemptStatus(last) }}
                <span class="verbatim">范围　{{ entry.scope }}</span>
                <span class="verbatim">验收条件　{{ entry.acceptance }}</span>
                <span v-if="last" class="note">第 {{ entry.attempts.length }} 版 · {{ last.threadId }} · {{ last.sourceIds.map(sourceLabel).join('、') }}</span>
                <template v-if="last">
                  <span v-for="[label, value] in deliveryFields(last)" :key="label" class="verbatim"><span class="note">{{ label }}</span>{{ value }}</span>
                </template>
              </span>
            </label>
            <p v-if="target" class="note">原主对话　{{ threadLabel(threadId) }}<br>新主对话　{{ target.title }} · {{ target.id }}</p>
            <label class="choice"><input v-model="confirmed" type="checkbox" :disabled="!target">
              <span>我已核对以上内容。换主后，原主对话不能再修改此工作台。此操作不会发送消息或迁移聊天。</span>
            </label>
          </template>
          <template v-if="page === 'dispatch'">
            <p>将向{{ desktopName || '本机' }}上同一项目的执行对话发送任务、范围、验收条件和所选原文。仅支持文字，发送后无法撤回。</p>
            <label class="choice"><input v-model="confirmed" type="checkbox">
              <span>已核对执行对话和原文，确认发送本版任务</span>
            </label>
          </template>
          <template v-if="page === 'deliver'">
            <label>交付结果<textarea v-model.trim="result" required rows="3"></textarea></label>
            <label>验证证据<textarea v-model.trim="evidence" required rows="3"></textarea></label>
            <label>未验证项（可选）<textarea v-model.trim="unverified" rows="2"></textarea></label>
          </template>
          <template v-if="page === 'review' && current">
            <dl class="delivery">
              <template v-for="[label, value] in deliveryFields(current)" :key="label">
                <dt>{{ label }}</dt>
                <dd class="verbatim">{{ value }}</dd>
              </template>
            </dl>
            <label>验收意见（退回时必填）<textarea v-model.trim="feedback" rows="3"></textarea></label>
            <div class="review-actions">
              <button type="button" class="secondary-button" :disabled="!canSubmit || !feedback" @click="submit('return')">退回修改</button>
              <button v-if="current.result" type="button" class="primary-button" :disabled="!canSubmit || !!revisions.length" @click="submit('accept')">接受此版</button>
            </div>
          </template>
          <button v-else type="submit" class="primary-button" :disabled="!canSubmit">{{ page === 'handoff' ? '确认换主' : pages[page] }}</button>
        </fieldset>
      </form>
    </div>
  </component>
</template>

<style scoped>
.workbench {
  min-width: 0; overflow-wrap: anywhere; color: var(--text); font-size: 15px; line-height: 1.5;
}
.workbench.docked { font-size: 14px; }
.workbench .modal-heading { gap: 4px; }
.docked .modal-heading { position: sticky; top: -12px; z-index: 1; background: var(--sidebar); }
.workbench h2 { flex: 1; outline: none; }
.workbench :is(p, h3) { margin: 0; }
.workbench :is(p, section, details, fieldset, .section-heading) { margin-block: 8px; }
.workbench h3 { font-size: 1.05em; font-weight: 600; }
.workbench .note, .delivery dt { color: var(--muted); font-size: 13px; }
.workbench [role="alert"] { color: var(--error); }
.workbench :is([role="alert"], summary, button, a, input, select, textarea) { scroll-margin-block: 60px 16px; }
.workbench a, .workbench .text-button { color: var(--signal); }
.workbench .icon-button[aria-disabled="true"] { cursor: default; opacity: .4; transform: none; }
.workbench .text-button { font-size: inherit; min-height: 44px; padding-inline: 4px; }
.section-heading, .review-actions { display: flex; align-items: center; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
.section-heading { border-top: 1px solid var(--border); padding-top: 8px; }
.review-actions > button { flex: 1 0 auto; width: auto; margin: 0; }
.task-filters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; }
.docked .task-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.task-filters button {
  min-height: 44px; padding: 4px; border: 0; border-radius: 10px;
  background: transparent; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums;
}
.task-filters button:hover { background: var(--hover); }
.task-filters button[aria-pressed=true] { color: var(--signal); background: var(--signal-soft); font-weight: 600; }
.task + .task { border-top: 1px solid var(--border); }
.task-status { display: block; margin: 2px 0 0 1rem; color: var(--muted); font-size: 13px; font-weight: 400; }
.task-status.awaiting-review { color: var(--signal); font-weight: 600; }
.workbench summary { cursor: pointer; min-height: 44px; padding: 10px 2px; font-weight: 500; }
.workbench .excerpt { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--muted); font-weight: 400; }
.workbench details[open] .excerpt { display: none; }
.version { border-left: 2px solid var(--border); padding-left: 10px; }
.version[open] { border-color: var(--muted); }
.delivery { margin: 12px 0; }
.delivery dd { margin: 2px 0 12px; }
.verbatim { display: block; white-space: pre-wrap; user-select: text; -webkit-user-select: text; }
.verbatim > .note { display: block; margin-bottom: 2px; }
.workbench fieldset { min-inline-size: 0; padding: 0; border: 0; }
.workbench label { display: block; margin-block: 12px; }
.workbench :is(select, input:not([type=checkbox]), textarea) {
  display: block; width: 100%; min-width: 0; min-height: 44px; margin-top: 6px; padding: 10px;
  border: 1px solid var(--border); border-radius: 12px; background: var(--panel); color: var(--text);
  font-size: 16px; line-height: 1.4;
}
.workbench textarea { resize: vertical; }
.workbench textarea:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.workbench label.choice { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; padding-block: 8px; cursor: pointer; }
.choice input { flex: none; width: 20px; height: 20px; min-height: 0; margin: 1px 0 0; padding: 0; accent-color: var(--signal); }
.choice > span { min-width: 0; }
@media (max-height: 450px) {
  .docked .modal-heading { position: static; }
  .workbench :is([role="alert"], summary, button, a, input, select, textarea) { scroll-margin-block-start: 8px; }
}
</style>
