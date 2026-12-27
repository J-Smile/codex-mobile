<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { ArrowDown, Close, Loading } from '@element-plus/icons-vue';
import { delegationPrompt, type DelegationRequest, type SubagentTarget } from './subagentDelegation';
import NativeSheet from '../../components/NativeSheet.vue';

const DesktopComposerPopover = defineAsyncComponent(() => import('./DesktopComposerPopover.vue'));
const props = withDefaults(defineProps<{
  anchor?: HTMLElement; open: boolean;
  targets: SubagentTarget[];
  initialTask?: string;
  busy?: boolean;
  error?: string;
  unavailable?: string;
  queueSupported?: boolean;
  delegationEnabled?: boolean;
}>(), { initialTask: '', busy: false, error: '', unavailable: '', queueSupported: true, delegationEnabled: true });
const emit = defineEmits<{ edit: [taskEdited?: boolean]; submit: [request: DelegationRequest]; close: []; 'after-close': [] }>();
const title = '交给子智能体';
const task = ref(props.initialTask);
const taskField = ref<HTMLTextAreaElement>();
const sheet = ref<HTMLElement>();
const submitButton = ref<HTMLButtonElement>();
const targetId = ref('');
const mode = ref<'now' | 'queue'>('now');
const target = computed(() => targetId.value ? props.targets.find(agent => agent.id === targetId.value) : undefined);
const unavailableReason = computed(() => {
  if (props.unavailable) return props.unavailable;
  if (!props.delegationEnabled) return '当前连接暂不支持委派，草稿已保留。';
  if (mode.value === 'queue' && props.queueSupported === false) return '暂时无法排队。请等待恢复或选择“现在”。';
  return '';
});
const canSubmit = computed(() => props.delegationEnabled && !props.busy && !unavailableReason.value && !!task.value.trim() && (!targetId.value || !!target.value));

const targetPathsByName = computed(() => {
  const groups = new Map<string, Map<string, number>>();
  for (const { name, path } of props.targets) {
    const paths = groups.get(name) ?? new Map<string, number>();
    paths.set(path, (paths.get(path) ?? 0) + 1);
    groups.set(name, paths);
  }
  return groups;
});

function targetLabel({ name, path, id }: SubagentTarget, view: 'option' | 'detail') {
  const paths = targetPathsByName.value.get(name)!;
  const sharedPath = paths.get(path)! > 1;
  const label = view === 'option' ? name : path || name;
  if (paths.size === 1 && !sharedPath) return label;
  if (!path || sharedPath) return label + ' · ' + id;
  return view === 'option' ? name + ' · ' + path : path;
}

let openingEnterPending = false;
function releaseOpeningEnter() {
  openingEnterPending = false;
}

function onTaskEnter(event: KeyboardEvent) {
  // 面板异步挂载时可能收不到入口的松键，任务框内重新按下就恢复连续换行。
  if (!event.repeat) releaseOpeningEnter();
  else if (openingEnterPending && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}

function revealTask() {
  if (taskField.value?.matches(':focus')) taskField.value.scrollIntoView({ block: 'nearest' });
}

// 键盘升起会在聚焦后继续压缩面板。
watch(taskField, (field, _, cleanup) => {
  const panel = field?.closest('.settings-modal');
  if (!panel) return;
  const observer = new ResizeObserver(revealTask);
  observer.observe(panel);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

function close() {
  if (!props.busy) emit('close');
}

function submit() {
  if (!canSubmit.value) return;
  if (sheet.value?.matches(':focus-within')) sheet.value.focus({ preventScroll: true });
  emit('submit', { prompt: delegationPrompt(task.value, target.value), mode: mode.value, target: target.value });
}

// 发送结束后可能仍在核对回执，只有明确失败才恢复重试入口。
watch(() => props.error, error => {
  if (error && props.open && canSubmit.value && sheet.value?.matches(':focus')) submitButton.value?.focus();
}, { flush: 'post' });

watch(() => props.open, (open) => {
  openingEnterPending = open;
  if (!open) return;
  task.value = props.initialTask;
  targetId.value = '';
  mode.value = 'now';
}, { immediate: true });
</script>

<template>
  <component :is="anchor ? DesktopComposerPopover : NativeSheet" :anchor="anchor" :open="open" labelledby="delegation-title"
    :label="anchor ? title : undefined" :dismissible="!busy" :panel-class="anchor ? undefined : 'settings-modal'"
    @close="close" @after-close="emit('after-close')">
      <section ref="sheet" :tabindex="busy ? 0 : -1" class="delegation-sheet" :class="{ 'settings-modal': anchor }">
        <div class="modal-heading">
          <h2 id="delegation-title">{{ title }}</h2>
          <button type="button" class="icon-button" aria-label="关闭子智能体指派" :disabled="busy" @click="close"><Close /></button>
        </div>
        <form :aria-busy="busy" @input="emit('edit', false)" @submit.prevent="submit">
          <label for="delegation-task">任务内容</label>
          <textarea id="delegation-task" ref="taskField" v-model="task" class="delegation-task" :disabled="busy" rows="4" required autofocus
            aria-describedby="delegation-hint" placeholder="交给它什么任务？" @focus="revealTask"
            @input.stop="emit('edit', true)" @keydown.enter="onTaskEnter" @keyup.enter="releaseOpeningEnter" @blur="releaseOpeningEnter"></textarea>
          <div class="delegation-options">
            <div v-memo="[targets, targetId, busy]" class="delegation-field-row">
              <label for="delegation-target">执行者</label>
              <select id="delegation-target" v-model="targetId" :disabled="busy" :aria-describedby="target ? 'delegation-detail' : undefined">
                <option value="">新建子智能体</option>
                <option v-if="targetId && !target" :value="targetId" disabled>请重新选择执行者</option>
                <optgroup v-if="targets.length" v-memo="[targets]" label="已有子智能体">
                  <option v-for="agent in targets" :key="agent.id" :value="agent.id">{{ targetLabel(agent, 'option') }} · {{ agent.status }}</option>
                </optgroup>
              </select><ArrowDown aria-hidden="true" />
            </div>
            <div class="delegation-field-row">
              <label for="delegation-mode">处理时间</label>
              <select id="delegation-mode" v-model="mode" :disabled="busy" aria-describedby="delegation-hint">
                <option value="now">现在</option>
                <option v-if="queueSupported || mode === 'queue'" value="queue" :disabled="!queueSupported">当前任务之后</option>
              </select><ArrowDown aria-hidden="true" />
            </div>
          </div>
          <p v-if="target" id="delegation-detail" class="muted small delegation-detail">{{ targetLabel(target, 'detail') }} · {{ target.status }}</p>
          <p id="delegation-hint" class="muted small delegation-hint" role="status">{{ unavailableReason || '结果会汇总到当前对话。' }}</p>
          <p v-if="error" class="error-text" role="alert">{{ error }}</p>
          <button ref="submitButton" type="submit" class="primary-button" :disabled="!canSubmit"
            @keydown.enter="$event.repeat && $event.preventDefault()">
            <Loading v-if="busy" class="is-spin" />{{ busy ? '正在提交…' : '委派任务' }}
          </button>
        </form>
      </section>
  </component>
</template>

<style scoped>
.delegation-options { margin: 16px 0; padding-inline: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); }
.delegation-field-row { position: relative; display: flex; align-items: center; gap: 12px; min-height: 52px; }
.delegation-field-row + .delegation-field-row { border-top: 1px solid var(--border); }
.delegation-field-row label { flex: none; margin: 0; font-size: 14px; color: var(--muted); }
.delegation-field-row select { flex: 1; min-width: 0; min-height: 44px; width: auto; padding: 8px 24px 8px 0; border: 0; border-radius: 0; background: transparent; text-align: right; text-align-last: right; text-overflow: ellipsis; font-size: 16px; appearance: none; }
.delegation-field-row > svg { position: absolute; right: 0; width: 12px; height: 12px; color: var(--muted); pointer-events: none; }
.delegation-sheet form :is(textarea, select, button) { scroll-margin-block: var(--delegation-scroll-start, 6px) 6px; }
@media (min-height: 451px) {
  .native-sheet-content .delegation-sheet { --delegation-scroll-start: 60px; }
}
.delegation-task {
  --task-room: max(52px, calc(var(--app-height, 100dvh) - var(--safe-top-visible) - 64px - var(--delegation-scroll-start, 6px)));
  display: block; width: 100%; min-height: min(112px, var(--task-room)); max-height: min(32dvh, var(--task-room));
  padding: 12px; border: 1px solid var(--border); border-radius: 12px; color: var(--text); background: var(--panel);
  font: inherit; font-size: 16px; line-height: 1.6; resize: none; overflow-wrap: anywhere;
}
.delegation-task::placeholder { color: var(--muted); }
.delegation-task:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.delegation-detail { overflow-wrap: anywhere; }
.delegation-hint { margin: 12px 0 20px; }
.delegation-sheet form > label { margin-block: 12px 8px; font-weight: 600; }
/* Reka 的定位层不承载表单样式，滚动和尺寸限定在委派面板内。 */
.composer-popover > .delegation-sheet {
  width: min(480px, var(--reka-popover-trigger-width), 100vw - 24px);
  max-height: var(--reka-popover-content-available-height);
  overflow: auto; overscroll-behavior: contain;
  padding: 12px 18px 16px; border: 1px solid var(--border); border-radius: 16px;
  background: var(--page); box-shadow: var(--sheet-shadow);
}
.composer-popover .delegation-options { margin: 10px 0; }
.composer-popover .delegation-field-row { min-height: 44px; }
.composer-popover .delegation-field-row select { font-size: 14px; }
.composer-popover .delegation-task { min-height: 84px; padding: 8px 10px; font-size: 14px; }
.composer-popover .delegation-sheet .primary-button { min-height: 40px; margin-top: 10px; padding: 8px; font-size: 14px; }
@media (pointer: coarse) { .composer-popover .delegation-sheet .primary-button { min-height: 44px; } }
@media (max-height: 450px) { .delegation-task { min-height: min(84px, var(--task-room)); } }
</style>
