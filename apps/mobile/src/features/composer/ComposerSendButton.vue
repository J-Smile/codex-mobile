<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { Loading, Top } from '@element-plus/icons-vue';
import { ArrowUp, ListEnd, Send } from '@lucide/vue';
import { menuKeys } from '../../components/menuKeys';
import { useComposerMenu } from './useComposerMenu';

const props = defineProps<{
  action: { kind: string; label: string; busy: boolean; disabled: boolean };
  choice: boolean;
  desktop?: boolean;
}>();
const emit = defineEmits<{ stop: [event: MouseEvent]; send: [immediate: boolean] }>();
const trigger = ref<HTMLButtonElement>();
const menuId = useId();
const actionTitle = computed(() => {
  if (props.action.busy && props.action.kind === 'stop') return '正在停止任务…';
  if (props.choice && !props.action.disabled) return props.action.label + '，长按或按 ↓ 选择发送方式';
  return props.action.label;
});
const { menu, anchor, showMenu, closeMenu, closeMenuOnEscape } = useComposerMenu();
let press: { x: number; y: number; timer: number } | undefined;
let suppressClick = false;

function cancelTimer() {
  if (press) window.clearTimeout(press.timer);
  press = undefined;
}
function openChoices() {
  cancelTimer();
  if (!props.choice || props.action.disabled || !trigger.value) return;
  suppressClick = true;
  showMenu(trigger.value);
}
function startPress(event: PointerEvent) {
  cancelTimer();
  suppressClick = false;
  if (!props.choice || event.button !== 0 || !event.isPrimary) return;
  press = { x: event.clientX, y: event.clientY, timer: window.setTimeout(openChoices, 480) };
}
function movePress(event: PointerEvent) {
  if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
    suppressClick = true;
    cancelTimer();
  }
}
function click(event: MouseEvent) {
  // popovertarget 避免长按松手被视为菜单外点击，轻点仍由这里决定发送方式。
  if (suppressClick && event.detail !== 0) return;
  if (props.action.kind === 'stop') emit('stop', event);
  else emit('send', false);
}
function choose(immediate: boolean) {
  closeMenu();
  if (props.choice && !props.action.disabled) emit('send', immediate);
}
watch(() => props.choice && !props.action.disabled, available => {
  if (!available) {
    if (press) suppressClick = true;
    cancelTimer();
    closeMenu();
  }
});
onBeforeUnmount(cancelTimer);
</script>

<template>
  <button ref="trigger" type="button" class="send-button" :class="{ 'stop-button': action.kind === 'stop', 'is-busy': action.busy }"
    :disabled="action.disabled" :aria-label="action.label" :aria-busy="action.busy || undefined" :title="actionTitle"
    :aria-haspopup="choice ? 'menu' : undefined" :aria-keyshortcuts="choice && !action.disabled ? 'ArrowDown' : undefined"
    :popovertarget="choice ? menuId : undefined" :aria-expanded="choice ? !!anchor : undefined"
    @pointerdown="startPress" @pointermove="movePress" @pointerup="cancelTimer" @pointercancel="cancelTimer"
    @contextmenu.prevent="openChoices" @keydown.down.prevent="openChoices"
    @keydown.enter="$event.repeat && $event.preventDefault()" @click.prevent="click">
    <Transition name="action-symbol" mode="out-in">
      <span :key="action.busy ? 'busy' : action.kind" class="action-symbol" aria-hidden="true">
        <Loading v-if="action.busy" class="is-spin" />
        <span v-if="action.kind === 'stop'" class="stop-square"></span>
        <ListEnd v-else-if="!action.busy && choice" />
        <component v-else-if="!action.busy" :is="desktop ? ArrowUp : Top" />
      </span>
    </Transition>
  </button>
  <Teleport to="body">
    <div :id="menuId" ref="menu" popover="auto" class="composer-menu send-choices" role="menu" aria-label="发送方式"
      @toggle="!menu?.matches(':popover-open') && (anchor = undefined)" @keydown="menuKeys"
      @keydown.esc.prevent="closeMenuOnEscape">
      <button type="button" role="menuitem" @click="choose(false)"><ListEnd />加入队列</button>
      <button type="button" role="menuitem" @click="choose(true)"><Send />立即发送</button>
    </div>
  </Teleport>
</template>

<style scoped>
.send-button[aria-haspopup] { -webkit-touch-callout: none; user-select: none; touch-action: manipulation; }
.send-button[aria-expanded="true"]::before { outline: 2px solid var(--focus); outline-offset: 2px; }
.stop-button.is-busy .action-symbol > * { grid-area: 1 / 1; }
.stop-button.is-busy .is-spin { width: 20px; height: 20px; }
.composer-menu.send-choices { position: fixed; inset: auto; margin: 0; min-width: 168px; max-height: calc(var(--app-height, 100dvh) - var(--safe-top-visible) - var(--safe-bottom-visible) - 16px); }
.send-choices svg { width: 18px; height: 18px; }
</style>
