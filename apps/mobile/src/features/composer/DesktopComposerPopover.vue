<script setup lang="ts">
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';

withDefaults(defineProps<{ open: boolean; dismissible?: boolean; align?: 'start' | 'end'; anchor?: HTMLElement;
  label?: string; labelledby?: string; panelClass?: string }>(), { dismissible: true });
const emit = defineEmits<{ open: []; close: []; 'after-close': [] }>();

function focusField(event: Event) {
  const field = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[autofocus]:not(:disabled)');
  if (!field) return;
  event.preventDefault();
  field.focus({ preventScroll: true });
}
function afterClose() {
  // 用户点到了其他输入控件时保留新的焦点。
  if (document.activeElement === document.body) emit('after-close');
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
        @interact-outside="!dismissible && $event.preventDefault()">
        <slot />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style scoped>
.composer-popover {
  z-index: 40;
  width: min(320px, 100vw - 24px);
  max-height: var(--reka-popover-content-available-height);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px 15px;
  border-radius: 16px;
  background: var(--page);
  color: var(--text);
  box-shadow: inset 0 0 0 1px var(--border), 0 6px 22px rgb(0 0 0 / .1);
}
.composer-popover.at-composer {
  width: min(480px, var(--reka-popover-trigger-width), 100vw - 24px);
  padding: 12px 18px 16px;
}
.composer-popover.at-composer:has(.context-sheet) {
  width: min(var(--reka-popover-trigger-width), 100vw - 24px);
}
.composer-popover :deep(.modal-heading h2) { font-size: 15px; }
.composer-popover :deep(.modal-heading .icon-button) { width: 32px; height: 32px; }
@media (pointer: coarse) {
  .composer-popover :deep(.modal-heading .icon-button) { width: 44px; height: 44px; }
  .composer-popover :deep(form .primary-button) { min-height: 44px; }
}
</style>
