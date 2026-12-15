<script setup lang="ts">
import { computed, ref } from 'vue';
import { Check, ChevronsUpDown } from '@lucide/vue';
import { SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectRoot, SelectTrigger, SelectValue, SelectViewport } from 'reka-ui';

const props = defineProps<{
  id: string;
  modelValue: string;
  options: { id: string; name: string; disabled?: boolean }[];
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const open = ref(false);
// Reka 保留空串用于清空选择。用数字代表继承，避免与任意字符串 ID 冲突。
const selected = computed({
  get: () => props.modelValue || -1,
  set: value => emit('update:modelValue', typeof value === 'string' ? value : ''),
});
</script>

<template>
  <SelectRoot v-model="selected" v-model:open="open" :disabled="disabled">
    <SelectTrigger :id="id" class="settings-select">
      <SelectValue /><ChevronsUpDown :size="15" aria-hidden="true" />
    </SelectTrigger>
    <SelectContent position="popper" align="start" :side-offset="5" :collision-padding="12" class="settings-options" @keydown.esc.stop.prevent="open = false">
      <SelectViewport>
        <SelectItem v-for="item in options" :key="item.id" :value="item.id || -1" :disabled="item.disabled">
          <SelectItemText>{{ item.name }}</SelectItemText>
          <SelectItemIndicator><Check :size="15" /></SelectItemIndicator>
        </SelectItem>
      </SelectViewport>
    </SelectContent>
  </SelectRoot>
</template>

<style scoped>
.settings-select, .settings-options [role="option"] { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 12px; min-width: 0; min-height: 38px; font: inherit; font-size: 14px; text-align: left; color: var(--text); cursor: pointer; }
.settings-select { width: 100%; border-radius: 8px; border: 1px solid var(--border); background: var(--page); }
.settings-select > svg { flex: none; color: var(--muted); }
.settings-select:hover:not(:disabled) { border-color: var(--muted); }
.settings-select:disabled { opacity: .55; cursor: default; }
.settings-select > span, .settings-options [role="option"] > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.settings-options { z-index: 50; padding: 4px; width: var(--reka-select-trigger-width); max-height: min(320px, var(--reka-select-content-available-height)); border-radius: 10px; background: var(--page); box-shadow: 0 5px 22px rgb(0 0 0 / .18), 0 0 0 1px var(--border); }
.settings-options [role="option"] { border-radius: 6px; outline: none; }
.settings-options [data-highlighted] { background: var(--hover); }
.settings-options [data-state="checked"] { color: var(--link); }
.settings-options [data-disabled] { opacity: .55; }
@media (pointer: coarse) { .settings-select, .settings-options [role="option"] { min-height: 44px; } }
</style>
