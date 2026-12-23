<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { Loading, Top } from '@element-plus/icons-vue';
import { ArrowUp, ListEnd, Send } from '@lucide/vue';
import { menuKeys } from '../../components/menuKeys';

const props = defineProps<{
  action: { kind: string; label: string; busy: boolean; disabled: boolean };
  choice: boolean;
  desktop?: boolean;
}>();
const emit = defineEmits<{ stop: []; send: [immediate: boolean] }>();
const trigger = ref<HTMLButtonElement>();
const menu = ref<HTMLElement>();
const expanded = ref(false);
let press: { x: number; y: number; timer: number } | undefined;
let suppressClick = false;

function cancelTimer() {
  if (press) window.clearTimeout(press.timer);
  press = undefined;
}
function openChoices() {
  cancelTimer();
  if (!props.choice || props.action.disabled || !trigger.value || !menu.value) return;
  suppressClick = true;
  const rect = trigger.value.getBoundingClientRect();
  menu.value.style.right = Math.max(8, innerWidth - rect.right) + 'px';
  menu.value.style.bottom = innerHeight - rect.top + 4 + 'px';
  menu.value.showPopover();
  menu.value.querySelector('button')?.focus({ preventScroll: true });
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
  // 长按松手还会产生一次 click，不能再提交默认排队动作。
  if (suppressClick && event.detail !== 0) return;
  if (props.action.kind === 'stop') emit('stop');
  else emit('send', false);
}
function choose(immediate: boolean) {
  menu.value?.hidePopover();
  if (props.choice && !props.action.disabled) emit('send', immediate);
}
watch(() => props.choice && !props.action.disabled, available => {
  if (!available) {
    if (press) suppressClick = true;
    cancelTimer();
    menu.value?.hidePopover();
  }
});
onBeforeUnmount(cancelTimer);
</script>

<template>
  <button ref="trigger" type="button" class="send-button" :class="{ 'stop-button': action.kind === 'stop', 'is-busy': action.busy }"
    :disabled="action.disabled" :aria-label="action.label" :aria-haspopup="choice ? 'menu' : undefined"
    :aria-expanded="choice ? expanded : undefined" :title="choice ? '长按选择发送方式' : undefined"
    @pointerdown="startPress" @pointermove="movePress" @pointerup="cancelTimer" @pointercancel="cancelTimer"
    @contextmenu.prevent="openChoices" @keydown.down.prevent="openChoices" @click="click">
    <Transition name="action-symbol" mode="out-in">
      <span :key="action.busy ? 'busy' : action.kind" class="action-symbol">
        <Loading v-if="action.busy" class="is-spin" />
        <span v-else-if="action.kind === 'stop'" class="stop-square"></span>
        <component v-else :is="desktop ? ArrowUp : Top" />
      </span>
    </Transition>
  </button>
  <Teleport to="body">
    <div ref="menu" popover="auto" class="composer-menu send-choices" role="menu" aria-label="发送方式"
      @toggle="expanded = ($event as ToggleEvent).newState === 'open'" @keydown="menuKeys"
      @keydown.esc.prevent="menu?.hidePopover(); trigger?.focus({ preventScroll: true })">
      <button type="button" role="menuitem" @click="choose(false)"><ListEnd />加入队列</button>
      <button type="button" role="menuitem" @click="choose(true)"><Send />立即发送</button>
    </div>
  </Teleport>
</template>

<style scoped>
.send-button[aria-haspopup] { -webkit-touch-callout: none; user-select: none; touch-action: manipulation; }
.composer-menu.send-choices { position: fixed; inset: auto; margin: 0; min-width: 168px; max-height: none; }
.send-choices svg { width: 18px; height: 18px; }
</style>
