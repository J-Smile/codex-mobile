<script setup lang="ts">
import { Connection, EditPen, Operation, Picture, Reading, Search } from '@element-plus/icons-vue';

defineProps<{ kind: 'command' | 'file' | 'connection' | 'tool' | 'read' | 'search' | 'image' }>();
</script>

<template>
  <svg v-if="kind === 'command'" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="3" /><path d="m6 8 2 2-2 2m5 0h3" /></svg>
  <EditPen v-else-if="kind === 'file'" aria-hidden="true" />
  <Connection v-else-if="kind === 'connection'" aria-hidden="true" />
  <Reading v-else-if="kind === 'read'" aria-hidden="true" />
  <Search v-else-if="kind === 'search'" aria-hidden="true" />
  <Picture v-else-if="kind === 'image'" aria-hidden="true" />
  <Operation v-else aria-hidden="true" />
</template>
