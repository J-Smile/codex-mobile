<script setup lang="ts">
import { Connection } from '@element-plus/icons-vue';
import { formatRelayLatency } from './useRelayLatency';

defineProps<{ sample?: number | null }>();
</script>

<template>
  <p class="relay-server-latency">
    <Connection aria-hidden="true" />
    <span>到中转服务器</span>
    <strong :aria-busy="sample === undefined">{{ formatRelayLatency(sample) }}</strong>
  </p>
</template>

<style scoped>
.relay-server-latency {
  display: flex; align-items: center; flex-wrap: wrap; gap: 2px 6px; min-height: 36px; margin: 0; padding: 6px 2px;
  color: var(--muted); font-size: 13px;
}
.relay-server-latency svg { width: 15px; height: 15px; flex: none; }
.relay-server-latency strong { margin-inline-start: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
.relay-server-latency strong[aria-busy="false"] { color: var(--text); font-weight: 600; }
</style>
