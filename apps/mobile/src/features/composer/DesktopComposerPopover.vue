<script setup lang="ts">
import { nextTick } from 'vue';
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';

const props = withDefaults(defineProps<{ open: boolean; dismissible?: boolean; align?: 'start' | 'end'; anchor?: HTMLElement;
  label?: string; labelledby?: string; panelClass?: string }>(), { dismissible: true });
const emit = defineEmits<{ open: []; close: []; 'after-close': [] }>();
let dismissedOutside = false;

function focusField(event: Event) {
  const field = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[autofocus]:not(:disabled)');
  if (!field) return;
  event.preventDefault();
  field.focus({ preventScroll: true });
}
function interactOutside(event: Event) {
  if (!props.dismissible) event.preventDefault();
  else if (props.anchor) dismissedOutside = true;
}
async function afterClose() {
  if (dismissedOutside) {
    dismissedOutside = false;
    return;
  }
  // 有独立按钮的浮层由 Reka 恢复焦点。锚定输入区时，等旧字段卸载后再通知调用方。
  if (props.anchor) {
    await nextTick();
    if (props.open || document.activeElement !== document.body) return;
  }
  emit('after-close');
}
</script>

<template>
  <PopoverRoot :open="open" @update:open="value => value ? emit('open') : dismissible && emit('close')">
    <PopoverAnchor v-if="anchor" :reference="anchor" hidden />
    <PopoverTrigger v-else as-child><slot name="trigger" /></PopoverTrigger>
    <PopoverPortal>
      <PopoverContent side="top" :align="align || 'start'" :side-offset="8" :collision-padding="12"
        :aria-label="label" :aria-labelledby="labelledby" class="composer-popover" :class="[panelClass, { 'at-composer': anchor }]"
        @open-auto-focus="focusField" @close-auto-focus="afterClose"
        @interact-outside="interactOutside">
        <slot />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style>
/* Reka 将内容的层级复制到定位外层，组件的 scoped 标记只在外层。 */
.composer-popover { z-index: 40; }
.composer-popover.at-composer[data-side="top"]:has(.context-sheet) {
  /* 搜索行含间距 64px、结果区 90px、边框与内边距 30px。下移时连同锚点间距给工具行留 52px。 */
  --context-overlap: clamp(0px, 184px - var(--reka-popover-content-available-height), var(--reka-popover-trigger-height) - 44px);
  translate: 0 var(--context-overlap);
}
.composer-popover.at-composer:has(.context-sheet) {
  --context-height: calc(var(--reka-popover-content-available-height) + var(--context-overlap, 0px));
  width: min(var(--reka-popover-trigger-width), 100vw - 24px);
  max-height: var(--context-height);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px 20px 16px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--page);
  color: var(--text);
  box-shadow: var(--sheet-shadow);
}
.composer-popover.at-composer .context-sheet { --reka-popover-content-available-height: var(--context-height); }
.composer-popover .modal-heading h2 { font-size: 15px; }
.composer-popover .modal-heading .icon-button { width: 32px; height: 32px; }
@media (pointer: coarse) {
  .composer-popover .modal-heading .icon-button { width: 44px; height: 44px; }
  .composer-popover form .primary-button { min-height: 44px; }
}
</style>
