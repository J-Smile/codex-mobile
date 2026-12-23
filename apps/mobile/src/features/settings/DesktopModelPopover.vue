<script setup lang="ts">
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';

defineProps<{ open: boolean; dismissible: boolean }>();
const emit = defineEmits<{ open: []; close: [] }>();
</script>

<template>
  <PopoverRoot :open="open" @update:open="value => value ? emit('open') : dismissible && emit('close')">
    <PopoverTrigger as-child><slot name="trigger" /></PopoverTrigger>
    <PopoverPortal>
      <PopoverContent side="top" align="end" :side-offset="8" :collision-padding="12" class="model-popover"
        @interact-outside="!dismissible && $event.preventDefault()">
        <slot />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style scoped>
.model-popover {
  z-index: 40;
  width: min(320px, 100vw - 24px);
  max-height: var(--reka-popover-content-available-height);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px 15px;
  border-radius: 20px;
  background: var(--page);
  color: var(--text);
  box-shadow: inset 0 0 0 1px var(--border), 0 6px 22px rgb(0 0 0 / .1);
}
</style>
