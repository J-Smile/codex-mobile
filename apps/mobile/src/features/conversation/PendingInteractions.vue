<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId, watch } from 'vue';
import { ArrowDown, ArrowLeft, ArrowRight, ChatDotRound, Check, Close, EditPen, Loading } from '@element-plus/icons-vue';
import { request, threadUrl } from '../../api';
import CollapseMotion from '../../components/CollapseMotion.vue';
import type PlainTextInput from '../composer/PlainTextInput.vue';
import { InteractionReplyState, questionAnswer, questionAnswers, replyQuestions, type InteractionAuthority, type InteractionDraft, type InteractionField, type PendingInteraction } from './interactions';

const props = defineProps<{ threadId: string; interactions: PendingInteraction[]; state?: InteractionReplyState; ready?: InteractionAuthority; disabled?: boolean; unavailableReason?: string; checkingLabel?: string; desktopSupported?: boolean; openingDesktop?: boolean; compact?: boolean; keyboardOpen?: boolean; composer?: Pick<InstanceType<typeof PlainTextInput>, 'isEditing' | 'captureFocus'> }>();
const emit = defineEmits<{ desktop: [threadId: string]; state: [value: { expanded: boolean; pending: boolean }] }>();
const prefix = useId();
const replies = reactive(props.state || new InteractionReplyState());
const entry = ref<PendingInteraction>();
const draft = ref<InteractionDraft>();
const visibleRequests = computed(() => replies.visible);
const active = computed(() => replies.activeFrom(visibleRequests.value));
const checking = computed(() => !!active.value && !replies.confirmed(active.value));
const minimized = computed(() => checking.value || !!props.compact || !!draft.value?.minimized);
const panel = ref<HTMLElement>();
const reopen = ref<HTMLButtonElement>();
const closeButton = ref<HTMLButtonElement>();
const requestPicker = ref<HTMLSelectElement>();
const responseBody = ref<HTMLElement>();
const answerInput = ref<HTMLTextAreaElement | HTMLInputElement>();
const replying = ref(false);
let returnToEditor: (() => void) | undefined;
watch(() => visibleRequests.value.length, async (count, previous) => {
  if (count !== 1 || previous < 2) return;
  const section = panel.value;
  const picker = requestPicker.value;
  if (!section || !picker || section.ownerDocument.activeElement !== picker) return;
  // 桌面处理掉另一项时，只有原卡片的选择器失焦才交给相邻按钮。
  await nextTick();
  if (panel.value !== section || !active.value || requestPicker.value || section.closest('[inert]')) return;
  if (section.ownerDocument.activeElement !== section.ownerDocument.body) return;
  (closeButton.value || reopen.value || section).focus({ preventScroll: true });
});
watch([() => props.keyboardOpen, panel], ([open, section], _, onCleanup) => {
  if (!open) replying.value = false;
  if (!open || !section) return;
  // 软键盘分段升起时，已聚焦的字段可能再次被操作栏遮住。
  const observer = new ResizeObserver(() => {
    section.querySelector('textarea:focus, input:focus:not([type=radio])')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  observer.observe(section);
  onCleanup(() => observer.disconnect());
});
watch([() => props.threadId, () => props.interactions, () => props.ready, () => props.disabled], ([threadId, entries, ready, disabled], [previousThread, previousEntries, wasReady, wasDisabled]) => {
  if (threadId !== previousThread) returnToEditor = undefined;
  const editing = !!props.composer?.isEditing();
  // 检查点确认的是已有列表。重复应用旧投递字段会覆盖刚收到的回复回执。
  if (threadId === previousThread && entries === previousEntries) replies.ready = ready ?? true;
  else replies.sync(threadId, entries, ready ?? true, editing);
  if (editing && !disabled && (wasReady !== ready || wasDisabled)) {
    const current = active.value;
    if (current?.replySupported && replies.confirmed(current)) replies.drafts[current.id]!.minimized = true;
  }
}, { immediate: true });
watch([active, () => replies.threadId], ([value, threadId], [, previousThread]) => {
  if (!value && threadId === previousThread) return;
  entry.value = value;
  draft.value = value ? replies.drafts[value.id] : undefined;
}, { immediate: true });
const questions = computed(() => entry.value ? replyQuestions(entry.value) : []);
const questionIndex = computed(() => Math.min(draft.value?.step || 0, Math.max(0, questions.value.length - 1)));
const question = computed(() => questions.value[questionIndex.value]);
function questionSource(request: PendingInteraction) {
  return request.source === 'async-message' ? '异步问题' : 'Codex 问题';
}
const requestOptions = computed(() => {
  if (visibleRequests.value.length < 2) return [];
  return visibleRequests.value.map(request => {
    const source = request.server || (request.kind === 'questions' ? questionSource(request) : request.title);
    const pending = replyQuestions(request);
    const current = pending[replies.drafts[request.id]?.step || 0] || pending[0];
    const summary = current?.question || request.message;
    return { id: request.id, label: source + (summary ? ' · ' + summary : '') + (replies.confirmed(request) ? '' : '（待核对）') };
  });
});
watch([answerInput, () => draft.value?.text[question.value?.id || '']], async ([field]) => {
  await nextTick();
  if (!(field instanceof HTMLTextAreaElement)) return;
  field.style.height = 'auto';
  field.style.height = Math.min(field.scrollHeight, 96) + 'px';
}, { flush: 'post' });
const inactive = computed(() => checking.value || props.disabled || !active.value || !!draft.value?.busy || !!draft.value?.deliveryStatus);
const replyNotice = computed(() => props.disabled ? props.unavailableReason || '连接恢复后可回复，已填写的答案会保留。' : draft.value?.error);
watch([responseBody, replyNotice, minimized, () => draft.value?.busy], async ([body, notice, closed, busy]) => {
  if (!body || !notice || !active.value || closed || busy) return;
  // 提交时正文由 v-show 隐藏，等子组件重新显示后再定位错误。
  await nextTick();
  if (body !== responseBody.value || notice !== replyNotice.value || !active.value || minimized.value || draft.value?.busy) return;
  body.scrollTo({ top: 0, behavior: 'instant' });
  if (panel.value) panel.value.scrollTop = panel.value.scrollHeight;
  // 权限撤销后普通输入栏重新占位，短屏下还需滚动外层。离开聊天时不带动横向分页。
  if (props.disabled && !body.closest('[inert]')) body.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
}, { flush: 'post' });
const deliveryLabel = computed(() => draft.value?.deliveryStatus === 'dispatching' ? '回复正在提交' : '回复结果待确认');
const currentAnswered = computed(() => {
  const current = question.value;
  const currentDraft = draft.value;
  return !!(current && currentDraft && !currentDraft.skipped[current.id] && questionAnswer(current, currentDraft));
});
const answerStatus = computed(() => {
  const item = question.value;
  const current = draft.value;
  if (!item || !current || !entry.value?.replySupported || current.deliveryStatus) return '';
  if (current.skipped[item.id]) return '已跳过';
  if (!currentAnswered.value) return '待答';
  const choice = current.choices[item.id];
  return choice !== undefined && choice >= 0 ? '已选 ' + (choice + 1) : '已填';
});
const lastQuestion = computed(() => questionIndex.value >= questions.value.length - 1);
watch([active, minimized, () => props.disabled, () => draft.value?.deliveryStatus, () => draft.value?.busy], ([current, closed, disabled, delivery], [previous, wasClosed, wasDisabled, priorDelivery]) => {
  if (!current || closed) replying.value = false;
  const expanded = !!current?.replySupported && !inactive.value && !closed;
  emit('state', { pending: !!current, expanded });
  if (returnToEditor && !expanded && (!current || (closed && !wasClosed) || (disabled && !wasDisabled)
    || (delivery && delivery !== priorDelivery) || (previous?.replySupported && !current.replySupported))) returnFocus();
}, { immediate: true });

function fieldRule(field: InteractionField) {
  const rules: string[] = [];
  if (field.type === 'array') {
    if (field.minItems !== undefined && field.minItems === field.maxItems) rules.push(`请选择 ${field.minItems} 项`);
    else {
      if (field.minItems !== undefined) rules.push(`至少选择 ${field.minItems} 项`);
      if (field.maxItems !== undefined) rules.push(`最多选择 ${field.maxItems} 项`);
    }
  }
  if (field.type === 'string' && field.pattern) rules.push(`格式规则：${field.pattern}`);
  return rules.join('；');
}

function afterClose() {
  if (!active.value) { entry.value = undefined; draft.value = undefined; }
}

function rememberEditor() {
  const restore = props.composer?.captureFocus();
  if (restore) returnToEditor = restore;
}

function returnFocus(toOpener = false) {
  const restore = returnToEditor;
  returnToEditor = undefined;
  const thread = props.threadId;
  const section = panel.value;
  void nextTick(() => {
    if (thread !== props.threadId || (active.value?.replySupported && !inactive.value && !minimized.value)) return;
    const document = section?.ownerDocument;
    const focused = document?.activeElement;
    if (focused && focused !== document?.body) {
      if (!section?.contains(focused)) return;
      // 转只读时保留卡内焦点。进入待确认状态收起正文后，选择器仍可操作。
      if (active.value && (!minimized.value || focused === requestPicker.value)) return;
    }
    if (restore) restore();
    else if (toOpener) reopen.value?.focus({ preventScroll: true });
  });
}

function canRefocusRequest(key: string, previous: Element | null | undefined) {
  if (!active.value || draft.value?.requestKey !== key || draft.value.minimized) return false;
  const document = panel.value?.ownerDocument;
  const focused = document?.activeElement;
  return !focused || focused === document?.body || focused === previous;
}

function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}

async function clearBoolean(event: MouseEvent, name: string) {
  const current = draft.value;
  if (!current) return;
  const button = event.currentTarget as HTMLButtonElement;
  const selected = event.detail === 0 && button.ownerDocument.activeElement === button
    ? button.closest('fieldset')?.querySelector<HTMLInputElement>('input[type=radio]:checked')
    : null;
  delete current.fields[name];
  if (!selected) return;
  await nextTick();
  if (canRefocusRequest(current.requestKey, button)) selected.focus();
}

async function expand() {
  // 工作区刚选中另一项时，模板引用和 draft 仍属于上一张卡片。
  const current = active.value && replies.drafts[active.value.id];
  if (!current) return;
  returnToEditor ||= props.composer?.captureFocus();
  current.minimized = false;
  const previous = panel.value?.ownerDocument.activeElement;
  await nextTick();
  if (!minimized.value && canRefocusRequest(current.requestKey, previous)) {
    (responseBody.value || panel.value)?.focus({ preventScroll: true });
  }
}

async function showRequest(id: string) {
  replies.select(id);
  if (active.value?.id === id) await expand();
}

defineExpose({ showRequest });

function openDesktop() {
  if (props.desktopSupported && !props.openingDesktop) emit('desktop', props.threadId);
}

function minimize() {
  if (!draft.value || draft.value.busy) return;
  draft.value.minimized = true;
  returnFocus(true);
}

async function selectRequest(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  replies.select(id);
  const key = replies.drafts[id]?.requestKey;
  const previous = panel.value?.ownerDocument.activeElement;
  await nextTick();
  if (key && canRefocusRequest(key, previous)) requestPicker.value?.focus({ preventScroll: true });
}

function keepFocusedRequest() {
  const current = active.value;
  replying.value = !!current && !minimized.value;
  if (!current || !replying.value || draft.value?.busy) return;
  // 用户可能先聚焦卡头按钮，上一项迟到的失败不能切走当前请求。
  if (visibleRequests.value.some(request => replies.drafts[request.id]?.busy)) replies.select(current.id);
}

function selectOption(index: number) {
  if (!draft.value || !question.value) return;
  draft.value.choices[question.value.id] = index;
  delete draft.value.skipped[question.value.id];
  draft.value.error = '';
}

function customInput(event?: Event) {
  // 组合输入尚未落到 v-model 时，先保留原选择。
  if ((event as InputEvent | undefined)?.isComposing) return;
  selectOption(-1);
}

function restoreAnswer() {
  if (inactive.value || minimized.value) return;
  selectOption(-1);
  answerInput.value?.focus();
}

async function changeQuestion(step: number) {
  const current = draft.value;
  if (!current || inactive.value) return;
  const previous = panel.value?.ownerDocument.activeElement;
  current.step = step;
  current.error = '';
  const questionId = question.value?.id;
  await nextTick();
  const body = responseBody.value;
  if (!body || draft.value !== current || current.step !== step || question.value?.id !== questionId) return;
  if (inactive.value || minimized.value || body.closest('[inert]') || !canRefocusRequest(current.requestKey, previous)) return;
  // 短屏整卡可能仍停在上一题的操作栏，只滚动到能看见新题的位置。
  body.focus({ preventScroll: true });
  body.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  if (props.keyboardOpen && panel.value) panel.value.scrollTo({ top: panel.value.scrollHeight, behavior: 'instant' });
}

function skipQuestion() {
  if (!entry.value?.skipSupported || !draft.value || !question.value || inactive.value) return;
  if (entry.value.source !== 'async-message') { void submit('skip'); return; }
  draft.value.skipped[question.value.id] = true;
  delete draft.value.choices[question.value.id];
  delete draft.value.text[question.value.id];
  if (lastQuestion.value) void submit();
  else void changeQuestion(draft.value.step + 1);
}

async function submit(action = 'accept') {
  const current = entry.value;
  const currentDraft = draft.value;
  if (!current || !currentDraft || current !== active.value || currentDraft !== replies.drafts[current.id] || inactive.value || !current.replySupported) return;
  let payload: unknown;
  let localSkip = false;
  if (current.kind === 'questions') {
    if (action === 'skip' && current.skipSupported) payload = { skip: true };
    else {
      const answers = questionAnswers(current, currentDraft);
      const skipped = replyQuestions(current).filter(value => currentDraft.skipped[value.id]).map(value => value.id);
      const missing = replyQuestions(current).findIndex((value) => !currentDraft.skipped[value.id] && !answers[value.id]?.length);
      if (missing >= 0) {
        void changeQuestion(missing);
        currentDraft.error = '请选择一个选项，或填写回复。';
        return;
      }
      payload = { answers, ...(skipped.length ? { skipped } : {}) };
      localSkip = current.source === 'async-message' && !Object.keys(answers).length;
    }
  } else if (current.kind === 'form') {
    const content = Object.fromEntries((current.fields || []).flatMap((field) => {
      const value = currentDraft.fields[field.name];
      if (value === undefined || value === '') return [];
      return [[field.name, ['integer', 'number'].includes(field.type) ? Number(value) : value]];
    }));
    payload = { action, content };
  } else payload = { decision: action };
  const submission = replies.begin(current);
  if (!submission) return;
  if (localSkip) { replies.finish(submission); return; }
  try {
    const result = await request<{ resolved?: boolean; deliveryStatus?: PendingInteraction['deliveryStatus'] }>(threadUrl(submission.threadId, 'interactions/' + encodeURIComponent(current.id)), { method: 'POST', body: JSON.stringify(payload) });
    replies.receive(submission, result);
  } catch (failure) {
    const error = failure as Error & { outcome?: string };
    replies.fail(submission, error.message, error.outcome);
  } finally {
    submission.draft.busy = false;
  }
}

function decide(event: MouseEvent, decision: 'accept' | 'decline') {
  // 换卡后旧按钮失效，连点的第二次也不能替下一项做决定。
  if (minimized.value || event.detail > 1 || !panel.value?.contains(event.currentTarget as Node)) return;
  void submit(decision);
}

function advance() {
  // 审批仅由明确的操作按钮触发，表单的隐式提交不代表同意。
  if (!draft.value || inactive.value || entry.value?.kind === 'approval') return;
  if (entry.value?.kind === 'questions' && !lastQuestion.value) {
    if (!currentAnswered.value) return;
    void changeQuestion(draft.value.step + 1);
  } else void submit();
}
</script>

<template>
  <CollapseMotion class="pending-interactions" :class="{ 'has-pending': !!active || !!entry, 'is-minimized': minimized || draft?.busy, 'keyboard-open': keyboardOpen, 'is-replying': replying }" :open="!!active" @focusin="keepFocusedRequest" @after-close="afterClose">
    <section v-if="entry && draft" ref="panel" :key="draft.requestKey" class="pending-interaction" tabindex="-1" :aria-labelledby="prefix + '-title'" :aria-busy="draft.busy" @pointerdown.capture="rememberEditor">
      <div class="interaction-header">
        <label v-if="visibleRequests.length > 1" class="interaction-picker">
          <span>{{ visibleRequests.length }} 项请求</span>
          <select ref="requestPicker" :value="active?.id" aria-label="切换请求" @change="selectRequest">
            <option v-for="(request, index) in requestOptions" :key="request.id" :value="request.id">{{ index + 1 }}. {{ request.label }}</option>
          </select>
        </label>
        <div v-if="checking || draft.busy" class="interaction-reopen" role="status">
          <Loading v-if="draft.busy && !checking" class="is-spin" aria-hidden="true" /><ChatDotRound v-else aria-hidden="true" />
          <span :id="prefix + '-title'">{{ checking ? checkingLabel || '正在核对请求' : '正在发送…' }} · {{ entry.kind === 'questions' ? questionSource(entry) : entry.title }}</span>
        </div>
        <button v-else-if="minimized" ref="reopen" type="button" class="interaction-reopen" :aria-expanded="false"
          @keydown.enter="preventRepeatedEnter" @click="expand">
          <ChatDotRound aria-hidden="true" /><span :id="prefix + '-title'">{{ draft.deliveryStatus ? deliveryLabel : entry.kind === 'questions' ? '有问题待回复' : entry.title }}</span>
          <span v-if="answerStatus && questions.length > 1" class="question-progress" aria-hidden="true">{{ questionIndex + 1 }} / {{ questions.length }}</span>
          <ArrowDown aria-hidden="true" />
        </button>
        <div v-else class="interaction-heading">
          <ChatDotRound aria-hidden="true" />
          <h3 :id="prefix + '-title'">{{ entry.kind === 'questions' ? questionSource(entry) : entry.title }}<span v-if="answerStatus && question?.header && question.header !== question.question"> · {{ question.header }}</span></h3>
          <span v-if="answerStatus" class="answer-status" role="status">{{ answerStatus }}</span>
          <span v-if="answerStatus && questions.length > 1" class="question-progress" :aria-label="'第 ' + (questionIndex + 1) + ' 题，共 ' + questions.length + ' 题'">{{ questionIndex + 1 }} / {{ questions.length }}</span>
          <button ref="closeButton" type="button" class="interaction-close" :aria-label="entry.kind === 'questions' ? '收起待回复的问题' : '收起待处理请求'" @click="minimize"><Close /></button>
        </div>
      </div>
      <p v-if="entry.server && !minimized && !draft.busy" class="interaction-source" :title="entry.server">来源：{{ entry.server }}</p>
      <CollapseMotion v-show="!draft.busy && !!active" class="interaction-body" :open="!minimized" :focus-target="reopen">
        <div v-if="draft.deliveryStatus" class="interaction-scroll" role="status">
          <p class="interaction-message">{{ deliveryLabel }}</p>
          <p class="muted small">正在核对已提交的回复，不会重复发送。你可以继续发送消息。</p>
          <p v-if="draft.error" class="error-text" role="alert">{{ draft.error }}</p>
          <p v-for="item in questions" :key="item.id" class="question-prompt">{{ item.question }}</p>
        </div>
        <template v-else-if="!entry.replySupported">
          <div class="interaction-scroll" :tabindex="entry.detail ? 0 : undefined" role="group" :aria-labelledby="prefix + '-title'">
          <p v-if="entry.message" class="interaction-message">{{ entry.message }}</p>
          <pre v-if="entry.detail" class="interaction-detail">{{ entry.detail }}</pre>
          <div v-for="item in questions" :key="item.id">
            <p class="question-prompt">{{ item.question }}</p>
            <ul v-if="item.options.length"><li v-for="(option, index) in item.options" :key="index">{{ option.label }}<span v-if="option.description">：{{ option.description }}</span></li></ul>
          </div>
          <p class="muted small">{{ entry.desktopMessage || '请在电脑上的 Codex 继续。' }}</p>
          </div>
          <div v-if="desktopSupported" class="interaction-actions">
            <button type="button" class="interaction-desktop" :aria-disabled="openingDesktop || undefined"
              :aria-busy="openingDesktop || undefined" @click="openDesktop">在电脑上打开<ArrowRight /></button>
          </div>
        </template>
        <form v-else class="interaction-form" :class="{ 'question-form': entry.kind === 'questions', 'approval-form': entry.kind === 'approval' }" @submit.prevent="advance">
          <fieldset v-if="entry.kind === 'questions' && question" :key="question.id" :disabled="inactive" class="question-fieldset">
            <legend class="sr-only">{{ question.question }}</legend>
            <div ref="responseBody" class="question-scroll" tabindex="-1" role="group" :aria-label="question.question">
            <p v-if="replyNotice" :class="disabled ? 'interaction-status' : 'error-text'" :role="disabled ? 'status' : 'alert'">{{ replyNotice }}</p>
            <p v-if="entry.message" class="interaction-message">{{ entry.message }}</p>
            <pre v-if="entry.detail" class="interaction-detail">{{ entry.detail }}</pre>
            <p class="question-prompt" aria-hidden="true">{{ question.question }}</p>
            <p v-if="entry.source === 'async-message' && entry.skipSupported" class="interaction-skip-hint">全部跳过仅在本页隐藏，重新打开页面后仍可处理。</p>
            <div class="question-options">
              <label v-for="(option, optionIndex) in question.options" :key="optionIndex" class="interaction-choice question-choice">
                <input :checked="draft.choices[question.id] === optionIndex" type="radio" :name="prefix + entry.id + question.id" :value="optionIndex" @change="selectOption(optionIndex)" />
                <span class="choice-number" aria-hidden="true">{{ optionIndex + 1 }}</span>
                <span class="choice-copy"><strong>{{ option.label }}</strong><small v-if="option.description">{{ option.description }}</small></span>
                <Check v-if="draft.choices[question.id] === optionIndex" class="choice-check" aria-hidden="true" />
              </label>
              <button v-if="question.options.length && draft.choices[question.id] !== -1 && draft.text[question.id]?.trim()"
                type="button" class="restore-answer" @keydown.enter="preventRepeatedEnter" @click="restoreAnswer">
                <EditPen aria-hidden="true" />使用自填回复
              </button>
            </div>
            </div>
            <div class="question-footer" :class="{ 'multiple-questions': questions.length > 1 }">
            <label class="custom-answer" :class="{ chosen: draft.choices[question.id] === -1 && !!draft.text[question.id] }">
              <EditPen aria-hidden="true" />
              <input v-if="question.secret" ref="answerInput" v-model="draft.text[question.id]" type="password" autocomplete="off" :aria-label="question.options.length ? '自行撰写回复' : '你的回复'" :placeholder="question.options.length ? '或自行撰写回复' : '填写你的回复'" @input="customInput" />
              <textarea v-else ref="answerInput" v-model="draft.text[question.id]" rows="1" :aria-label="question.options.length ? '自行撰写回复' : '你的回复'" :placeholder="question.options.length ? '或自行撰写回复' : '填写你的回复'" @input="customInput" />
            </label>
            <div class="interaction-actions">
              <button v-if="draft.step > 0" type="button" class="interaction-previous" :disabled="inactive" aria-label="上一题" @click="changeQuestion(draft.step - 1)"><ArrowLeft /></button>
              <button v-if="entry.skipSupported" type="button" class="interaction-skip" :disabled="inactive" @click="skipQuestion">{{ entry.source !== 'async-message' && questions.length > 1 ? '跳过全部' : '跳过' }}</button>
              <button type="submit" class="interaction-submit" :disabled="inactive || !currentAnswered">{{ lastQuestion ? '发送' : '下一题' }}<ArrowRight v-if="!lastQuestion" /></button>
            </div>
            </div>
          </fieldset>
          <div v-if="entry.kind !== 'questions'" ref="responseBody" class="interaction-scroll" :tabindex="entry.kind === 'approval' ? 0 : -1"
            role="group" :aria-labelledby="prefix + '-title'">
          <p v-if="replyNotice" :class="disabled ? 'interaction-status' : 'error-text'" :role="disabled ? 'status' : 'alert'">{{ replyNotice }}</p>
          <p v-if="entry.message" class="interaction-message">{{ entry.message }}</p>
          <pre v-if="entry.detail" class="interaction-detail">{{ entry.detail }}</pre>
          <template v-if="entry.kind === 'form'">
            <fieldset v-for="(field, fieldIndex) in entry.fields" :key="field.name" :disabled="inactive"
              @keydown.enter="field.type === 'boolean' && !field.required && draft.fields[field.name] === undefined && preventRepeatedEnter($event)">
              <legend>{{ field.label }}<span v-if="!field.required" class="field-optional">（选填）</span></legend>
              <p v-if="field.description" class="field-description">{{ field.description }}</p>
              <p v-if="fieldRule(field)" :id="prefix + '-rule-' + fieldIndex" class="field-description field-rule">{{ fieldRule(field) }}</p>
              <template v-if="field.type === 'boolean'">
                <button v-if="!field.required && draft.fields[field.name] !== undefined" type="button" class="text-button" @click="clearBoolean($event, field.name)">清除选择</button>
                <label class="interaction-choice"><input v-model="draft.fields[field.name]" type="radio" :name="prefix + entry.id + field.name" :value="true" :required="field.required" /><span>是</span></label>
                <label class="interaction-choice"><input v-model="draft.fields[field.name]" type="radio" :name="prefix + entry.id + field.name" :value="false" :required="field.required" /><span>否</span></label>
              </template>
              <select v-else-if="field.options" v-model="draft.fields[field.name]" :multiple="field.type === 'array'" :required="field.required" :aria-label="field.label" :aria-describedby="fieldRule(field) ? prefix + '-rule-' + fieldIndex : undefined">
                <option v-if="field.type !== 'array'" :value="undefined" :disabled="field.required">请选择</option>
                <option v-for="(option, index) in field.options" :key="option" :value="option">{{ field.optionNames?.[index] || option }}</option>
              </select>
              <input v-else-if="field.type === 'number' || field.type === 'integer'" v-model="draft.fields[field.name]" type="number" :step="field.type === 'integer' ? 1 : 'any'" :min="field.minimum" :max="field.maximum" :required="field.required" :aria-label="field.label" />
              <input v-else v-model="draft.fields[field.name]" :type="field.format === 'email' ? 'email' : 'text'" :minlength="field.minLength" :maxlength="field.maxLength" :required="field.required" :aria-label="field.label" :aria-describedby="fieldRule(field) ? prefix + '-rule-' + fieldIndex : undefined" autocomplete="off" />
            </fieldset>
          </template>
          </div>
          <div v-if="entry.kind !== 'questions'" class="interaction-actions" @keydown.enter="preventRepeatedEnter">
            <button type="button" class="interaction-decline" :disabled="inactive" @click="decide($event, 'decline')">拒绝</button>
            <button :type="entry.kind === 'approval' ? 'button' : 'submit'" class="interaction-submit" :disabled="inactive"
              @click="entry.kind === 'approval' && decide($event, 'accept')">{{ entry.approveLabel || '确认' }}</button>
          </div>
        </form>
      </CollapseMotion>
    </section>
  </CollapseMotion>
</template>

<style scoped>
.question-fieldset { animation: question-arrival .2s var(--motion-ease); }
.question-choice { transition: background-color .15s ease, box-shadow .15s ease; }
.choice-check { animation: choice-confirm .18s var(--motion-ease); }
@keyframes question-arrival { from { opacity: .35; transform: translateX(5px); } }
@keyframes choice-confirm { from { opacity: 0; transform: scale(.75); } }
@media (prefers-reduced-motion: reduce) {
  .question-fieldset, .choice-check { animation: none; }
  .question-choice { transition: background-color .1s linear; }
}
.pending-interactions { width: 100%; max-width: 780px; max-height: clamp(220px, calc(var(--app-height, 100dvh) * .6), 440px); min-height: 0; }
.pending-interactions:not(.has-pending) { margin-bottom: 0; }
.pending-interactions.keyboard-open.is-replying { max-height: none; }
.pending-interactions.collapse-expanded:not(.is-minimized):has(.interaction-status, .interaction-desktop) { flex-shrink: 1; min-height: 100px; }
.pending-interactions :deep(.collapse-clip) { min-height: 0; }
.pending-interactions > :deep(.collapse-clip) { display: flex; flex-direction: column; overflow: hidden; }
.pending-interaction { display: flex; flex-direction: column; min-width: 0; min-height: 0; max-height: 100%; padding: 4px 14px 14px; border: 1px solid var(--border); border-radius: 16px; background: var(--page); overflow-y: auto; scroll-padding-bottom: 54px; }
.interaction-header { display: grid; flex: none; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); column-gap: 8px; }
@media (min-height: 501px) {
  .pending-interactions:not(.keyboard-open) .interaction-header { grid-auto-flow: row; }
}
.interaction-heading { display: flex; flex: none; align-items: center; gap: 8px; min-height: 44px; min-width: 0; color: var(--text); container: request-heading / inline-size; }
.interaction-picker { display: flex; flex: none; align-items: center; gap: 8px; min-width: 0; margin: 0; color: var(--muted); font-size: 12px; }
.interaction-picker > span { flex: none; }
.interaction-picker select { flex: 1; width: 0; min-width: 0; min-height: 44px; color: var(--text); background: var(--page); font-size: 16px; text-overflow: ellipsis; }
.interaction-source { flex: none; margin: 0 0 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 12px; }
.interaction-skip-hint { margin: 0 0 8px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.interaction-body { flex: 1; min-height: 0; }
/* 可视高度不足时允许整卡滚动，仍保留一行正文和底部操作。 */
.interaction-body.collapse-expanded:has(.interaction-form) { min-height: 80px; }
.interaction-body.collapse-expanded:has(.interaction-form:not(.question-form), .interaction-desktop) { min-height: 90px; }
.interaction-body > :deep(.collapse-clip) { display: flex; flex-direction: column; min-height: 0; }
.interaction-form { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
.interaction-scroll { flex: 1; min-width: 0; min-height: 0; overflow-y: auto; overflow-wrap: anywhere; }
.question-form { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
.interaction-heading > svg { width: 17px; height: 17px; flex: none; color: var(--muted); }
.interaction-heading h3 { flex: 1; min-width: 0; max-height: 3em; overflow-y: auto; font-size: 14px; line-height: 1.5; font-weight: 500; margin: 0; overflow-wrap: anywhere; }
.answer-status, .question-progress { flex: none; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
@container request-heading (max-width: 230px) {
  .interaction-heading > svg, .answer-status { display: none; }
}
.interaction-close, .interaction-previous { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--muted); flex: none; }
.interaction-close { margin-right: -10px; }
.interaction-close svg { width: 18px; height: 18px; }
.interaction-close:hover, .interaction-previous:hover { color: var(--text); }
.interaction-reopen { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 44px; margin-bottom: -8px; padding: 4px 0; border: 0; background: none; color: var(--text); font-size: 13px; text-align: left; }
.interaction-reopen > span:first-of-type { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.interaction-reopen > svg { width: 16px; height: 16px; color: var(--muted); }
.interaction-reopen > svg:first-child { color: var(--signal); }
.interaction-message { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.55; margin: 4px 0 10px; }
.interaction-detail { padding: 12px; margin: 8px 0; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; -webkit-user-select: text; user-select: text; background: var(--terminal); color: var(--terminal-text); border-radius: 10px; font-size: 12px; line-height: 1.6; }
fieldset { min-width: 0; padding: 0; margin: 12px 0 0; border: 0; }
.question-fieldset { display: flex; flex-direction: column; flex: 1; min-height: 0; margin-top: 2px; }
.question-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.question-scroll:focus-visible, .interaction-scroll:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
.question-prompt { margin: 0 0 12px; font-size: 16px; font-weight: 500; line-height: 1.55; overflow-wrap: anywhere; }
legend:not(.sr-only) { display: block; width: 100%; padding: 0; margin-bottom: 10px; font-size: 14px; font-weight: 500; line-height: 1.55; overflow-wrap: anywhere; }
.question-options { display: grid; gap: 2px; }
.interaction-choice { position: relative; display: flex; align-items: center; gap: 9px; min-height: 44px; padding: 7px 8px; border-radius: 12px; cursor: pointer; font-size: 14px; line-height: 1.45; transition: background-color .12s ease; }
@media (hover: hover) { .interaction-choice:hover { background: var(--hover); } }
.interaction-choice input { flex: none; width: 17px; height: 17px; margin: 0; accent-color: var(--text); }
/* 键盘移到选项时按整行滚入视野，勾号出现时不改变文字宽度。 */
.question-choice input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: inherit; }
.question-choice:not(:has(input:checked)) .choice-copy { margin-inline-end: 25px; }
.question-choice:has(input:focus-visible) { outline: 2px solid var(--focus); outline-offset: -2px; }
.choice-number { display: grid; place-items: center; width: 24px; height: 24px; flex: none; border-radius: 6px; background: var(--panel); color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.choice-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.interaction-choice strong { display: block; font-size: inherit; font-weight: 400; }
.interaction-choice small { display: block; margin-top: 4px; color: var(--muted); font-size: 12px; line-height: 1.5; }
.question-choice { gap: 10px; padding: 8px; min-height: 44px; border: 0; background: transparent; font-size: 16px; transition: background-color 160ms ease, transform 160ms var(--motion-ease); }
.question-choice:has(input:checked) { background: var(--control-wash); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--control) 34%, transparent); }
.question-choice:active:not(:has(input:disabled)) { transform: scale(.99); }
.question-choice:has(input:checked) .choice-number { background: var(--control); color: var(--page); }
.interaction-heading h3 { letter-spacing: -.012em; text-wrap: pretty; }
.choice-check { width: 15px; height: 15px; flex: none; color: var(--signal); }
textarea, select, input:not([type='radio']) { width: 100%; min-height: 44px; padding: 9px 11px; border: 1px solid var(--border); border-radius: 10px; background: var(--page); color: var(--text); font-family: inherit; font-size: 16px; line-height: 1.5; }
textarea { resize: none; max-height: 96px; }
textarea::placeholder, input::placeholder { color: var(--muted); }
.question-footer { display: flex; flex: none; flex-direction: column; align-items: stretch; gap: 8px; padding-top: 8px; background: var(--page); }
.custom-answer { display: flex; flex: 1; min-width: 0; container: reply / inline-size; align-items: flex-start; gap: 8px; min-height: 44px; padding-inline: 8px; color: var(--muted); border: 0; border-radius: 10px; background: transparent; }
.custom-answer > svg { width: 18px; height: 18px; margin-top: 13px; flex: none; }
.custom-answer :is(textarea, input) { flex: 1; width: 0; min-width: 0; min-height: 44px; max-height: clamp(44px, min(var(--app-height, 100dvh) * .18, var(--app-height, 100dvh) - 300px), 96px); padding: 10px 0; border: 0; outline: none; border-radius: 0; background: transparent; }
.custom-answer:focus-within { outline: 2px solid var(--focus); outline-offset: -2px; background: var(--panel); }
.custom-answer.chosen { color: var(--text); }
.question-fieldset:has(.restore-answer) .custom-answer :is(textarea, input) { color: var(--muted); }
.restore-answer { display: inline-flex; align-items: center; justify-self: start; gap: 8px; min-height: 44px; padding: 0 8px; color: var(--text); background: transparent; border: 0; border-radius: 10px; font-size: 14px; }
.restore-answer svg { width: 18px; height: 18px; }
.restore-answer:focus-visible { outline-offset: -2px; }
@media (hover: hover) { .restore-answer:hover { background: var(--hover); } }
.field-description, .field-optional { font-size: 12px; font-weight: 400; color: var(--muted); }
.field-description { line-height: 1.6; margin: 0 0 8px; }
.field-rule { overflow-wrap: anywhere; white-space: pre-wrap; }
.interaction-status { font-size: 12px; color: var(--muted); }
.interaction-status, .error-text { margin: 0 0 8px; }
.interaction-actions { display: flex; flex: none; justify-content: flex-end; align-items: center; gap: 8px; margin-top: 2px; }
.approval-form .interaction-actions { gap: 16px; justify-content: space-between; }
.approval-form .interaction-actions button { min-height: 44px; touch-action: manipulation; }
.question-footer .interaction-actions { margin: 0; }
.question-footer .interaction-skip { margin-right: auto; }
.interaction-previous { margin-right: auto; }
.interaction-submit, .interaction-decline, .interaction-skip, .interaction-desktop { min-height: 44px; padding: 9px 16px; border: 0; border-radius: 22px; font-size: 13px; font-weight: 500; }
.interaction-submit { display: inline-flex; align-items: center; justify-content: center; gap: 6px; background: var(--signal); color: var(--signal-ink); }
.interaction-submit svg { width: 15px; height: 15px; }
.interaction-decline, .interaction-desktop { background: var(--hover); color: var(--text); }
.interaction-skip { background: transparent; color: var(--muted); }
.interaction-skip:hover { background: var(--hover); }
.interaction-desktop { display: inline-flex; align-items: center; gap: 6px; }
.interaction-desktop svg { width: 13px; height: 13px; }
.interaction-scroll .text-button { min-height: 44px; }
fieldset:disabled .interaction-choice { cursor: default; }
button:disabled, .interaction-desktop[aria-disabled="true"] { opacity: .45; cursor: default; }
:is(button, input, textarea, select):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.custom-answer :is(textarea, input):focus-visible { outline: none; }
@media (max-width: 380px) {
  .interaction-picker + :is(.interaction-reopen, .interaction-heading) > svg:first-child { display: none; }
  .interaction-picker select { padding-inline: 4px; }
  .multiple-questions .interaction-submit svg { display: none; }
}
@media (max-width: 499px) {
  /* 单行题目连同下边距占满预留的 44px，避免空间充足时回复框也被挤到按钮旁。 */
  .question-scroll .question-prompt { min-height: 32px; }
  .question-footer { flex-wrap: wrap; max-height: max(52px, calc(100% - 44px)); }
  .question-footer .custom-answer { flex: none; min-width: 60px; }
  .multiple-questions .interaction-actions { gap: 4px; }
  .multiple-questions :is(.interaction-skip, .interaction-submit) { min-width: 44px; padding-inline: 6px; }
}
@container reply (max-width: 120px) {
  .custom-answer > svg { display: none; }
}
@media (max-height: 500px) {
  .pending-interaction { padding: 0 12px 8px; }
  .question-footer { gap: 4px; padding-top: 4px; }
  .question-choice { padding-block: 5px; }
  .question-choice small { margin-top: 2px; }
  .interaction-detail { padding: 8px; margin-block: 4px; }
}
@media (max-height: 300px) {
  .interaction-reopen[role="status"] { min-height: 32px; }
}
@media (min-width: 500px) {
  .keyboard-open .question-footer { flex-direction: row; align-items: flex-end; }
  .is-minimized .pending-interaction { container: minimized-request / inline-size; }
}
@container minimized-request (max-width: 220px) {
  .interaction-header:has(.interaction-picker) { grid-template-columns: minmax(110px, 1fr) minmax(0, 1fr); }
  .interaction-picker + .interaction-reopen > svg:first-child, .interaction-reopen .question-progress { display: none; }
}
@media (min-width: 500px) and (max-width: 900px) and (max-height: 300px) {
  /* 收键盘后安全区重新占位，避免卡片留白挤掉题干或操作栏。 */
  .composer-region.question-mode .pending-interactions:has(.multiple-questions) { margin-bottom: max(0px, calc(8px - var(--safe-bottom-visible))); }
  .composer-region.question-mode .pending-interaction:has(.multiple-questions) { padding-bottom: 4px; }
}
@media (min-width: 500px) and (max-height: 500px) {
  .question-footer { flex-direction: row; align-items: flex-end; }
  .interaction-body.collapse-expanded:has(.interaction-desktop, .interaction-form:not(.question-form) .interaction-status) { min-height: 46px; }
  .interaction-body:has(.interaction-desktop) > :deep(.collapse-clip), .interaction-form:not(.question-form):has(.interaction-status) { flex-direction: row; gap: 8px; }
}
@media (orientation: landscape) and (max-height: 500px) and (max-width: 900px) {
  .app-shell:not(.desktop-workspace) .composer-region.question-mode .composer-support > .pending-interactions { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) { .interaction-choice { transition: none; } .question-choice:active { transform: none; } }

.desktop-workspace .pending-interactions { max-height: min(380px, calc(var(--app-height, 100dvh) * .55)); }
.desktop-workspace .pending-interaction { padding: 4px 16px 10px; border-radius: 20px; }
.desktop-workspace .interaction-heading h3 { font-size: 13px; color: var(--muted); }
.desktop-workspace .question-prompt { margin-bottom: 10px; font-size: 14px; line-height: 1.6; }
.desktop-workspace .question-choice { min-height: 36px; padding: 6px 4px; font-size: 14px; }
.desktop-workspace .choice-number { width: 20px; height: 20px; border-radius: 5px; }
.desktop-workspace .question-footer { flex-direction: row; align-items: flex-end; gap: 12px; }
.desktop-workspace .question-footer .interaction-actions { width: auto; gap: 6px; }
.desktop-workspace .question-footer .interaction-skip { margin: 0; border: 1px solid var(--border); color: var(--text); }
.desktop-workspace .custom-answer { padding-inline: 4px; }
.desktop-workspace .custom-answer :is(textarea, input) { font-size: 14px; line-height: 24px; }
.desktop-workspace .interaction-submit, .desktop-workspace .interaction-skip { min-height: 36px; padding: 7px 12px; white-space: nowrap; }
@media (pointer: coarse) {
  .desktop-workspace .question-choice, .desktop-workspace .interaction-submit, .desktop-workspace .interaction-skip { min-height: 44px; }
}
</style>
