<script setup lang="ts">
import { Connection, EditPen, Operation, Picture, Reading, Search } from '@element-plus/icons-vue';

const props = defineProps<{ kind: 'command' | 'file' | 'connection' | 'tool' | 'read' | 'search' | 'image' }>();
</script>

<template>
  <svg v-if="props.kind === 'command'" class="activity-icon activity-icon-command" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3" y="4" width="14" height="12" rx="3" /><path d="m6 8 2 2-2 2m5 0h3" /></svg>
  <EditPen v-else-if="props.kind === 'file'" class="activity-icon activity-icon-file" aria-hidden="true" />
  <Connection v-else-if="props.kind === 'connection'" class="activity-icon activity-icon-connection" aria-hidden="true" />
  <Reading v-else-if="props.kind === 'read'" class="activity-icon activity-icon-read" aria-hidden="true" />
  <Search v-else-if="props.kind === 'search'" class="activity-icon activity-icon-search" aria-hidden="true" />
  <Picture v-else-if="props.kind === 'image'" class="activity-icon activity-icon-image" aria-hidden="true" />
  <Operation v-else class="activity-icon activity-icon-tool" aria-hidden="true" />
</template>

<style scoped>
.activity-icon { flex: none; width: 15px; height: 15px; color: currentColor; }
</style>
