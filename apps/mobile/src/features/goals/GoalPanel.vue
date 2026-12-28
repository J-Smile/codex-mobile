<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { Close, EditPen, Loading, Refresh, VideoPause, VideoPlay } from '@element-plus/icons-vue';
import { request, threadUrl } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';
import { goalStatusLabels, matchesGoal, MAX_TOKEN_BUDGET, type GoalInput, type GoalState, type ThreadGoal } from './goals';

const DesktopComposerPopover = defineAsyncComponent(() => import('../composer/DesktopComposerPopover.vue'));
const props = defineProps<{
  anchor?: HTMLElement; open: boolean;
  draftKey: string;
  threadId: string;
  goal?: ThreadGoal | null;
  completedGoal?: ThreadGoal | null;
  initialObjective?: string;
  pendingGoal?: GoalInput;
  waitingForTurn?: boolean;
  createGoal?: (input: GoalInput, onCreated: (threadId: string) => void, signal: AbortSignal) => Promise<void>;
}>();
const emit = defineEmits<{
  close: [];
  'after-close': [];
  changed: [value: GoalState & { threadId: string }];
  'status-changed': [value: GoalState & { threadId: string }];
}>();
type GoalAction = 'pausing' | 'resuming' | 'ending';
const titleId = useId();
const goal = ref<ThreadGoal | null>(null);
const completedGoal = ref<ThreadGoal | null>(null);
const loading = ref(false);
const ready = ref(false);
const busy = ref<'' | 'saving' | GoalAction>('');
const loadError = ref('');
const actionError = ref('');
const formOpen = ref(false);
const objective = ref('');
const tokenBudget = ref<string | number>('');
const objectiveInput = ref<HTMLTextAreaElement>();
const goalContent = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const editButton = ref<HTMLButtonElement>();
const feedback = ref<HTMLElement>();
const shownGoal = computed(() => goal.value || completedGoal.value);
// 进度推送会替换整个目标。先取出单项数值，让未变化的指标沿用原格式化文本。
function metricText(field: 'tokensUsed' | 'tokenBudget' | 'timeUsedSeconds') {
  const metric = computed(() => shownGoal.value?.[field]);
  return computed(() => metric.value?.toLocaleString('zh-CN'));
}
const tokensUsedText = metricText('tokensUsed');
const tokenBudgetText = metricText('tokenBudget');
const timeUsedText = metricText('timeUsedSeconds');
const editingExisting = computed(() => !!goal.value && goal.value.status !== 'complete');
const showStartGoal = computed(() => !formOpen.value && !editingExisting.value);
const canResume = computed(() => !!goal.value && (['paused', 'blocked', 'usageLimited'].includes(goal.value.status)
  || (goal.value.status === 'budgetLimited' && (goal.value.tokenBudget === null || goal.value.tokenBudget > goal.value.tokensUsed))));
const budgetNumber = computed(() => tokenBudget.value === '' ? null : Number(tokenBudget.value));
const budgetValid = computed(() => budgetNumber.value === null || (Number.isSafeInteger(budgetNumber.value)
  && budgetNumber.value > 0 && budgetNumber.value <= MAX_TOKEN_BUDGET));
const invalidBudgetHint = computed(() => `请输入 1 至 ${MAX_TOKEN_BUDGET.toLocaleString('zh-CN')} 的整数，或留空不设预算。`);
const canSave = computed(() => formOpen.value && ready.value && !props.waitingForTurn && !loading.value && !busy.value && !!objective.value.trim() && budgetValid.value
  && !!(props.threadId || props.createGoal));
let reader: AbortController | undefined;
let lastClosedThreadId: string | undefined;
let checkingAction: GoalAction | undefined;
let creatingThread = false;
let creatingThreadId: string | undefined;
let objectiveEnterHeld = false;

function sameGoal(left: ThreadGoal | null, right: ThreadGoal | null) {
  if (!left || !right) return left === right;
  return matchesGoal(left, right.threadId, right) && left.status === right.status
    && left.tokensUsed === right.tokensUsed && left.timeUsedSeconds === right.timeUsedSeconds
    && left.createdAt === right.createdAt && left.updatedAt === right.updatedAt;
}

// 聊天改名也会重新下发整个目标。同值推送复用上次快照，避免盖过面板刚读到的结果。
function goalSnapshot(field: 'goal' | 'completedGoal') {
  return computed<ThreadGoal | null | undefined>(previous => {
    const value = props.open ? props[field] : undefined;
    if (!value) return value;
    if (previous && sameGoal(value, previous)) return previous;
    return { ...value };
  });
}
const liveGoal = goalSnapshot('goal');
const liveCompleted = goalSnapshot('completedGoal');

function formInput(): GoalInput {
  const input: GoalInput = { objective: objective.value.trim() };
  if (budgetNumber.value !== null || editingExisting.value) input.tokenBudget = budgetNumber.value;
  return input;
}

function focusIfIdle(target: HTMLElement, temporaryFocus?: HTMLElement) {
  const doc = target.ownerDocument;
  const active = doc?.activeElement;
  // 只接管临时焦点和按钮禁用后退回的焦点，保留用户已选的其他控件。
  if (active && active !== doc.body && active !== doc.documentElement && active !== temporaryFocus
    && active !== target.closest('dialog') && !active.matches(':disabled')) return;
  target.focus({ preventScroll: true });
}

async function focusFeedback(lifetime?: AbortController, retryFocus?: HTMLButtonElement) {
  await nextTick();
  const message = feedback.value;
  if (!props.open || !message || reader !== lifetime || lifetime?.signal.aborted) return;
  focusIfIdle(message, retryFocus);
}

function focusedGoalElement() {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  return active && active !== document.body && active !== document.documentElement && goalContent.value?.contains(active)
    ? active as HTMLElement : undefined;
}

function revealFocus() {
  const active = focusedGoalElement();
  active?.scrollIntoView({ block: active === feedback.value ? 'start' : 'nearest', inline: 'nearest' });
}

function restoreEntryFocus(previous?: HTMLElement) {
  if (!previous) return;
  void nextTick(() => {
    if (previous.isConnected || !props.open || !editButton.value) return;
    focusIfIdle(editButton.value, previous);
  });
}

async function load(preserveDraft = false, submitted?: GoalInput) {
  if (!props.open) return;
  const retryFocus = preserveDraft && loadError.value ? closeButton.value : undefined;
  retryFocus?.focus();
  reader?.abort();
  const controller = new AbortController();
  reader = controller;
  const threadId = props.threadId;
  const parentGoal = liveGoal.value;
  const parentCompleted = liveCompleted.value;
  const action = checkingAction;
  // 手动重读时表单仍保留本次提交值，创建聊天时的草稿可能已经过时。
  if (preserveDraft && formOpen.value && !submitted) submitted = formInput();
  loading.value = true;
  ready.value = false;
  loadError.value = '';
  if (!preserveDraft) actionError.value = '';
  try {
    let state: GoalState = { goal: null, completedGoal: null };
    if (threadId) state = await request<GoalState>(threadUrl(threadId, 'goal'), { signal: controller.signal });
    else {
      const service = await request<{ ready: boolean }>('/api/goal-service', { signal: controller.signal });
      if (!service.ready) throw new Error('目标服务尚未就绪，请重试。');
    }
    if (controller.signal.aborted) return;
    const current = threadId && liveGoal.value !== parentGoal && liveGoal.value !== undefined ? liveGoal.value : state.goal;
    const completed = threadId && liveCompleted.value !== parentCompleted && liveCompleted.value !== undefined
      ? liveCompleted.value : state.completedGoal ?? null;
    if (action) {
      checkingAction = undefined;
      applyAction(threadId, action, { goal: current, completedGoal: completed });
      ready.value = true;
      return;
    }
    goal.value = current;
    completedGoal.value = completed;
    const intended = submitted ?? props.pendingGoal;
    if (intended && matchesGoal(shownGoal.value, threadId, intended)) {
      formOpen.value = false;
      actionError.value = '';
      emit('changed', { threadId, goal: goal.value, completedGoal: completedGoal.value });
    } else if (!submitted) {
      objective.value = goal.value?.objective || props.pendingGoal?.objective || props.initialObjective || '';
      const budget = goal.value?.tokenBudget ?? props.pendingGoal?.tokenBudget;
      tokenBudget.value = budget == null ? '' : String(budget);
      formOpen.value = !goal.value && !completedGoal.value;
      // 同聊重开可能只收到 ready。只纠正未被推送更新的摘要，不确认绑定草稿。
      if (threadId && threadId === lastClosedThreadId && parentGoal !== undefined
        && liveGoal.value === parentGoal && liveCompleted.value === parentCompleted
        && (!sameGoal(current, parentGoal) || (completed && !sameGoal(completed, parentCompleted ?? null)))) {
        emit('status-changed', { threadId, ...state });
      }
    }
    ready.value = true;
  } catch (failure) {
    if (!controller.signal.aborted) loadError.value = (failure as Error).message;
  } finally {
    if (!controller.signal.aborted) {
      loading.value = false;
      if (loadError.value || actionError.value) await focusFeedback(controller, retryFocus);
      else if ((submitted || action) && !formOpen.value) {
        await nextTick();
        if (!controller.signal.aborted && props.open && editButton.value) focusIfIdle(editButton.value);
      }
    }
  }
}

// 关闭时停止跟随聊天和草稿切换。新聊天在收到编号前仍以 draftKey 区分上下文。
watch([() => props.open ? props.threadId : null, () => props.open ? props.draftKey : null],
  ([threadId], previous) => {
    const previousThreadId = previous?.[0];
    if (creatingThread && threadId && threadId === creatingThreadId) return;
    reader?.abort();
    checkingAction = undefined;
    creatingThread = false;
    busy.value = '';
    if (previousThreadId) lastClosedThreadId = previousThreadId;
    if (threadId === null) return;
    goal.value = liveGoal.value ?? null;
    completedGoal.value = liveCompleted.value ?? null;
    formOpen.value = false;
    void load();
  }, { immediate: true });
watch(liveGoal, value => {
  if (value === undefined) return;
  const previous = shownGoal.value;
  const couldResume = canResume.value;
  goal.value = value;
  if (formOpen.value) {
    if (value?.status !== 'complete' || !ready.value || busy.value === 'saving') return;
    // 上个目标的用量补齐时，保留正在填写的新目标。
    if (previous?.status === 'complete' && value.createdAt === previous.createdAt
      && matchesGoal(value, previous.threadId, previous)) return;
    formOpen.value = false;
  } else if (previous?.status === value?.status && couldResume === canResume.value) return;
  restoreEntryFocus(focusedGoalElement());
});
watch(liveCompleted, value => {
  if (value !== undefined) completedGoal.value = value;
});
watch(objectiveInput, field => {
  if (props.open && props.anchor && field && !actionError.value) focusIfIdle(field, closeButton.value);
}, { flush: 'post' });
// 键盘分段升降或浮层缩小时，错误提示和后续操作也需要留在视野内。
watch([goalContent, () => props.open], ([content, open], _, cleanup) => {
  if (!open) return;
  const panel = content?.closest('.settings-modal');
  if (!panel) return;
  const observer = new ResizeObserver(revealFocus);
  observer.observe(panel);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
// 桌面浮层异步挂载时，错误可能先于提示节点到达。
watch(feedback, message => {
  if (message) void focusFeedback(reader);
}, { flush: 'post' });
onBeforeUnmount(() => reader?.abort());

function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}

function onObjectiveEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  // 菜单或重试按钮可能已卸载，只有在正文获焦后按下的 Enter 才能连续换行。
  if (!event.repeat) objectiveEnterHeld = true;
  else if (!objectiveEnterHeld) event.preventDefault();
}

function resetObjectiveEnter() {
  objectiveEnterHeld = false;
}

async function edit(newGoal = false) {
  objective.value = newGoal ? props.initialObjective || '' : goal.value?.objective || props.initialObjective || '';
  tokenBudget.value = newGoal || goal.value?.tokenBudget == null ? '' : String(goal.value.tokenBudget);
  actionError.value = '';
  formOpen.value = true;
  await nextTick();
  if (!props.anchor) objectiveInput.value?.focus({ preventScroll: true });
}

async function cancelEdit() {
  if (!shownGoal.value) return emit('close');
  actionError.value = '';
  formOpen.value = false;
  await nextTick();
  editButton.value?.focus({ preventScroll: true });
}

async function save() {
  if (!canSave.value) return;
  const threadId = props.threadId;
  const draftKey = props.draftKey;
  const lifetime = reader;
  const creating = !threadId;
  let needsReadback = !editingExisting.value;
  const input = formInput();
  busy.value = 'saving';
  creatingThread = creating;
  creatingThreadId = undefined;
  actionError.value = '';
  try {
    if (creating) await props.createGoal!(input, id => { creatingThreadId = id; }, lifetime!.signal);
    else {
      const state = await request<GoalState>(threadUrl(threadId, 'goal'), {
        method: 'PATCH', body: JSON.stringify({ ...input, ...(!editingExisting.value ? { status: 'active' } : {}) }),
      });
      if (lifetime?.signal.aborted) return;
      if (!matchesGoal(state.goal || state.completedGoal, threadId, input)) {
        // 写入期间收到的进度更新可能仍是旧内容，编辑已有目标时也要回读核对。
        needsReadback = true;
        throw new Error('目标尚未确认，请核对目标内容和预算。');
      }
      goal.value = state.goal;
      completedGoal.value = state.completedGoal ?? null;
      emit('changed', { threadId, ...state });
    }
    if (!lifetime?.signal.aborted) emit('close');
  } catch (failure) {
    // 新聊天创建后，草稿键由项目切换为本次拿到的聊天编号。
    if (lifetime?.signal.aborted || props.draftKey !== (creatingThreadId || draftKey)) return;
    actionError.value = (failure as Error).message;
    if (needsReadback && props.threadId) {
      creatingThread = false;
      busy.value = '';
      await load(true, input);
    } else await focusFeedback(lifetime);
  } finally {
    if (reader === lifetime) { creatingThread = false; busy.value = ''; }
  }
}

function setStatus(status: 'active' | 'paused') {
  if (status === 'active' ? !canResume.value : goal.value?.status !== 'active') return;
  return changeGoal(status === 'active' ? 'resuming' : 'pausing', { method: 'PATCH', body: JSON.stringify({ status }) });
}

function endGoal() {
  if (!editingExisting.value) return;
  return changeGoal('ending', { method: 'DELETE' });
}

function applyAction(threadId: string, action: GoalAction, state: GoalState) {
  goal.value = state.goal;
  completedGoal.value = state.completedGoal ?? liveCompleted.value ?? null;
  emit('status-changed', { threadId, ...state });
  if (action === 'ending' && !state.goal) emit('close');
}

async function changeGoal(action: GoalAction, options: RequestInit) {
  if (!ready.value || busy.value || !props.threadId) return;
  const threadId = props.threadId;
  const lifetime = reader;
  const previousFocus = focusedGoalElement();
  const before = liveGoal.value;
  const beforeCompleted = liveCompleted.value;
  busy.value = action;
  actionError.value = '';
  try {
    const state = await request<GoalState>(threadUrl(threadId, 'goal'), options);
    if (lifetime?.signal.aborted) return;
    // 进度可能先于有效回执，也可能是另一个操作的结果。只对相互矛盾的两路更新回读一次。
    if (liveGoal.value !== before && liveGoal.value !== undefined && !sameGoal(liveGoal.value, state.goal)) {
      checkingAction = action;
      busy.value = '';
      await load(true);
      return;
    }
    const result = liveCompleted.value !== beforeCompleted && liveCompleted.value !== undefined
      ? { ...state, completedGoal: liveCompleted.value } : state;
    applyAction(threadId, action, result);
    if (action !== 'ending' || result.goal) restoreEntryFocus(previousFocus);
  } catch (failure) {
    if (!lifetime?.signal.aborted) {
      actionError.value = (failure as Error).message;
      await focusFeedback(lifetime);
    }
  } finally { if (reader === lifetime) busy.value = ''; }
}
</script>

<template>
  <component :is="anchor ? DesktopComposerPopover : NativeSheet" :anchor="anchor" :open="open" :labelledby="titleId" :dismissible="!busy"
    :panel-class="anchor ? 'goal-panel' : 'settings-modal goal-panel'" :label="anchor ? '目标' : undefined"
    @close="emit('close')" @after-close="emit('after-close')">
    <section ref="goalContent" class="goal-content" :class="{ 'settings-modal': anchor }" @focusin="revealFocus">
    <header class="modal-heading"><h2 :id="titleId">目标</h2><button ref="closeButton" type="button" class="icon-button" aria-label="关闭目标" :disabled="!!busy" @keydown.enter="preventRepeatedEnter" @click="emit('close')"><Close /></button></header>
    <p v-if="loading" class="goal-description" role="status">{{ threadId ? '正在读取目标…' : '正在连接目标服务…' }}</p>
    <div v-else-if="!ready" class="goal-read-error">
      <p ref="feedback" class="error-text" role="alert" tabindex="-1">{{ loadError }}</p>
      <button type="button" class="secondary-button" @click="load(true)"><Refresh />{{ threadId ? '重新读取目标' : '重新连接目标服务' }}</button>
    </div>
    <template v-else>
      <template v-if="shownGoal && !formOpen">
        <div class="goal-overview">
          <p class="goal-status" :data-status="shownGoal.status" role="status">{{ goalStatusLabels[shownGoal.status] }}</p>
          <p class="goal-objective" tabindex="0">{{ shownGoal.objective }}</p>
          <meter v-if="shownGoal.tokenBudget !== null" class="goal-budget"
            :max="shownGoal.tokenBudget" :value="Math.min(shownGoal.tokensUsed, shownGoal.tokenBudget)"
            :aria-label="'已用 ' + tokensUsedText + ' / ' + tokenBudgetText + ' Token'" />
        </div>
        <dl class="goal-metrics">
          <div><dt>已用 Token</dt><dd>{{ tokensUsedText }}</dd></div>
          <div><dt>Token 预算</dt><dd>{{ tokenBudgetText ?? '未设置' }}</dd></div>
          <div><dt>已用时间</dt><dd>{{ timeUsedText }} 秒</dd></div>
        </dl>
        <p v-if="goal?.status === 'budgetLimited'" class="goal-description">{{ canResume ? '预算已调整，可以继续目标。' : '预算已用完，调整预算后再继续。' }}</p>
        <p v-else-if="goal?.status === 'usageLimited'" class="goal-description">用量恢复后可以继续目标。</p>
        <p v-else-if="goal?.status === 'blocked'" class="goal-description">处理阻碍后，可以继续这个目标。</p>
      </template>
      <p v-if="actionError" ref="feedback" class="error-text" role="alert" tabindex="-1">{{ actionError }}</p>
      <div v-if="!formOpen && editingExisting" class="goal-actions" :aria-busy="!!busy">
        <button v-if="goal?.status === 'active'" type="button" class="primary-button" :disabled="!!busy" @click="setStatus('paused')"><Loading v-if="busy === 'pausing'" class="is-spin" /><VideoPause v-else />{{ busy === 'pausing' ? '正在暂停…' : '暂停目标' }}</button>
        <button v-else-if="canResume" type="button" class="primary-button" :disabled="!!busy" @click="setStatus('active')"><Loading v-if="busy === 'resuming'" class="is-spin" /><VideoPlay v-else />{{ busy === 'resuming' ? '正在继续…' : '继续目标' }}</button>
        <button ref="editButton" type="button" class="secondary-button" :disabled="!!busy" @keydown.enter="preventRepeatedEnter" @click="edit()"><EditPen />编辑目标</button>
        <button type="button" class="text-button goal-end" :disabled="!!busy" @click="endGoal">{{ busy === 'ending' ? '正在结束…' : '结束目标' }}</button>
      </div>
      <button v-if="showStartGoal" ref="editButton" type="button" class="primary-button goal-new" :disabled="!!busy" @keydown.enter="preventRepeatedEnter" @click="edit(true)">开始新目标</button>
      <form v-if="formOpen" :aria-busy="busy === 'saving'" @submit.prevent="save">
        <p v-if="waitingForTurn" class="goal-description" role="status">聊天已创建，正在确认首条消息。</p>
        <label :for="titleId + '-objective'">{{ editingExisting ? '目标内容' : '希望完成什么' }}</label>
        <textarea :id="titleId + '-objective'" ref="objectiveInput" :autofocus="!!anchor" v-model="objective" rows="4" :disabled="!!busy" required placeholder="描述希望达成的结果"
          @focus="resetObjectiveEnter" @keydown.enter="onObjectiveEnter" @keyup.enter="resetObjectiveEnter" />
        <label :for="titleId + '-budget'">Token 预算<span class="goal-optional">选填</span></label>
        <input :id="titleId + '-budget'" v-model="tokenBudget" type="number" min="1" :max="MAX_TOKEN_BUDGET" step="1" inputmode="numeric" :disabled="!!busy" :aria-invalid="!budgetValid" :aria-describedby="titleId + '-budget-hint'" placeholder="不设预算" />
        <p :id="titleId + '-budget-hint'" class="goal-description">{{ budgetValid ? editingExisting ? '留空会取消当前预算。' : '留空不设置 Token 预算。' : invalidBudgetHint }}</p>
        <div class="goal-form-actions">
          <button type="submit" class="primary-button" :disabled="!canSave"><Loading v-if="busy === 'saving'" class="is-spin" />{{ busy === 'saving' ? '正在保存…' : editingExisting ? '保存目标' : '设置目标' }}</button>
          <button type="button" class="text-button" :disabled="!!busy" @click="cancelEdit">取消</button>
        </div>
      </form>
    </template>
    </section>
  </component>
</template>

<style scoped>
.goal-content { --goal-available-height: var(--reka-popover-content-available-height, var(--app-height, 100dvh)); }
.goal-description { margin: 8px 0 16px; color: var(--muted); font-size: 14px; line-height: 1.65; overflow-wrap: anywhere; }
.goal-overview { margin-bottom: 12px; padding: 14px; border-radius: 14px; background: var(--panel); }
.goal-status { display: flex; align-items: center; gap: 7px; margin: 0 0 6px; color: var(--muted); font-size: 13px; line-height: 1.5; }
.goal-status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.goal-status[data-status="active"] { color: var(--signal); }
.goal-status[data-status="complete"] { color: var(--online); }
.goal-objective { max-height: clamp(3lh, calc(var(--goal-available-height) * .24), 8lh); overflow-y: auto; margin: 0; font-size: 17px; font-weight: 600; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.goal-budget { display: block; width: 100%; height: 8px; margin-top: 12px; }
.goal-budget::-webkit-meter-bar { background: var(--page); border: 0; }
.goal-budget::-webkit-meter-optimum-value { background: var(--signal); }
.goal-budget::-moz-meter-bar { background: var(--signal); }
.goal-metrics { margin: 0 0 16px; padding: 0; }
.goal-metrics > div { display: flex; justify-content: space-between; align-items: baseline; gap: 20px; padding-block: 8px; }
.goal-metrics > div + div { border-top: 1px solid var(--border); }
.goal-metrics dt { color: var(--muted); font-size: 14px; flex: none; }
.goal-metrics dd { min-width: 0; margin: 0; font-size: 16px; text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.goal-actions, .goal-form-actions { display: flex; flex-direction: column; gap: 8px; }
.goal-actions :is(.primary-button, .secondary-button), .goal-read-error .secondary-button, .goal-form-actions .primary-button, .goal-new { width: 100%; min-height: 48px; margin-top: 0; }
.goal-actions .text-button, .goal-form-actions .text-button { min-height: 44px; font-size: 14px; }
.goal-end { color: var(--error); }
.goal-content textarea {
  display: block; width: 100%; max-height: var(--editor-height); padding: 12px; border: 1px solid var(--border); border-radius: 12px;
  background: var(--panel); color: var(--text); font: inherit; font-size: 16px; line-height: 1.5; resize: vertical;
}
/* 预留面板顶距、抓手和焦点描边，标题固定时另留出标题高度。 */
.native-sheet-content .goal-content textarea {
  --editor-height: max(50px, calc(var(--goal-available-height) - var(--safe-top-visible) - 64px - var(--goal-scroll-start, 6px)));
  min-height: min(112px, var(--editor-height));
}
.goal-content :is(textarea, input) { caret-color: var(--text); }
.goal-content :is(textarea, input, .goal-objective, .error-text):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.goal-optional { margin-left: 8px; color: var(--muted); font-size: 12px; font-weight: 400; }
.goal-content :is(.primary-button, .secondary-button) > svg { width: 16px; height: 16px; flex: none; }
.goal-form-actions { margin-top: 20px; }
.goal-content :is(button, textarea, input, .goal-objective, .error-text) { scroll-margin-block: var(--goal-scroll-start, 6px) 6px; }
.goal-content .error-text {
  max-height: clamp(2lh, calc(var(--goal-available-height) * .24), 6lh);
  overflow-y: auto;
}
@media (min-height: 451px) {
  .native-sheet-content .goal-content { --goal-scroll-start: 60px; }
}
/* Reka 的定位层接收浮层作用域标记，尺寸与滚动落在目标内容区。 */
.composer-popover .goal-content {
  width: min(480px, var(--reka-popover-trigger-width), 100vw - 24px);
  max-height: var(--goal-available-height);
  overflow: auto; overscroll-behavior: contain;
  padding: 12px 18px 16px; border: 1px solid var(--border); border-radius: 16px;
  background: var(--page); box-shadow: var(--sheet-shadow);
}
.composer-popover .goal-content form > label { margin: 10px 0 6px; }
.composer-popover .goal-content form :is(textarea, input) { padding: 8px 10px; font-size: 14px; }
.composer-popover .goal-content textarea {
  /* 扣除浮层上下边框和两侧各 6px 的焦点滚动留白。 */
  --editor-height: max(44px, calc(var(--goal-available-height) - 14px));
  min-height: min(84px, var(--editor-height));
}
.composer-popover .goal-content input { min-height: 40px; }
.composer-popover .goal-form-actions { margin-top: 12px; }
.composer-popover .goal-form-actions .primary-button { min-height: 40px; padding: 8px; font-size: 14px; }
@media (pointer: coarse) {
  .composer-popover .goal-content input, .composer-popover .goal-form-actions .primary-button { min-height: 44px; }
}
.goal-read-error { padding-top: 8px; }
</style>
