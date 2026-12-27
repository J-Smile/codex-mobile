<script lang="ts">
export function preventRepeatedPickerEnter(event: KeyboardEvent) {
  if (!event.repeat || event.isComposing || event.keyCode === 229) return;
  const button = event.target;
  if (button instanceof HTMLButtonElement && (button === event.currentTarget || button.classList.contains('native-sheet-handle'))) {
    event.preventDefault();
  }
}
</script>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { Close, Refresh } from '@element-plus/icons-vue';
import NativeSheet from '../../components/NativeSheet.vue';
import { navigateDesktopHost } from '../../desktopHost';
import RelayDeviceRow from './RelayDeviceRow.vue';
import { formatDesktopName } from './devices';
import RelayServerLatency from './RelayServerLatency.vue';

interface Computer {
  id: string;
  name: string;
  online: boolean;
  paired: boolean;
  status?: string;
  latency?: number | null;
}
const props = defineProps<{
  open: boolean;
  current?: string;
  computers?: () => Computer[];
  serverLatency?: number | null;
  message?: string;
}>();
const emit = defineEmits<{ close: []; select: [id: string]; local: [] }>();
const rows = shallowRef<Computer[]>();
const error = ref('');
const waiting = ref('');
const loading = ref(false);
const choices = computed(() => props.computers?.() ?? rows.value ?? []);
const labeledChoices = computed(() => choices.value.map(row => ({ ...row, displayName: formatDesktopName(row.name, row.id, choices.value) })));
const pending = computed(() => choices.value.find(item => item.id === waiting.value && !item.paired));
const pendingName = computed(() => pending.value ? formatDesktopName(pending.value.name, pending.value.id, choices.value) : '');
// 区分尚未读取和已返回空列表，后者与读取失败都保留手动刷新。
const needsRefresh = computed(() => !rows.value || rows.value.some(row => !row.paired));
let retry: ReturnType<typeof setTimeout> | undefined;

function cancelRetry() {
  clearTimeout(retry);
  retry = undefined;
}

function refresh() {
  if (loading.value || !props.open || props.computers || document.hidden) return;
  cancelRetry();
  loading.value = true;
  error.value = '';
  navigateDesktopHost('computers');
}

function receive(event: Event) {
  if (!props.open || props.computers) return;
  const result = (event as CustomEvent<{ desktops?: Computer[]; error?: string }>).detail;
  loading.value = false;
  error.value = result.error || '';
  rows.value = result.desktops ?? [];
  cancelRetry();
  if (!document.hidden && needsRefresh.value) retry = setTimeout(refresh, 5_000);
}

watch(() => props.open, (open, _, onCleanup) => {
  waiting.value = '';
  rows.value = undefined;
  error.value = '';
  loading.value = false;
  if (!open || props.computers) return;
  function onVisibility() {
    if (document.hidden) cancelRetry();
    else if (needsRefresh.value) refresh();
  }
  window.addEventListener('codex-workspace-computers', receive);
  document.addEventListener('visibilitychange', onVisibility);
  onCleanup(() => {
    cancelRetry();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('codex-workspace-computers', receive);
  });
  refresh();
}, { immediate: true });

function choose(computer: Computer) {
  if (!computer.paired) waiting.value = computer.id;
  else if (computer.id === props.current) emit('close');
  else emit('select', computer.id);
}
</script>

<template>
  <NativeSheet :open="open" labelledby="desktop-picker-title" panel-class="settings-modal app-settings"
    @keydown.enter="preventRepeatedPickerEnter" @close="emit('close')">
    <div class="modal-heading">
      <h2 id="desktop-picker-title">切换电脑</h2>
      <button v-if="!computers" type="button" class="icon-button refresh" :aria-disabled="loading || undefined"
        aria-label="刷新电脑列表" @keydown.enter="preventRepeatedPickerEnter" @click="refresh"><Refresh :class="{ 'is-spin': loading }" /></button>
      <button class="icon-button" type="button" aria-label="关闭设备列表" @keydown.enter="preventRepeatedPickerEnter" @click="emit('close')"><Close /></button>
    </div>
    <p v-if="error || message" class="note error-text" role="alert">{{ error || message }}</p>
    <p v-else-if="pending" class="note muted" role="status">在已配对的手机上打开 Codex Mobile，保持「{{ pendingName }}」在线即可同步。</p>
    <RelayServerLatency v-if="computers" :sample="serverLatency" />
    <div class="computer-list">
      <RelayDeviceRow desktop-workspace name="本机" status="直接连接" online paired :current="!current" @select="current ? emit('local') : emit('close')" />
      <RelayDeviceRow v-for="row in labeledChoices" :key="row.id" desktop-workspace
        :name="row.displayName" :online="row.online" :status="row.status ?? (row.online ? '在线' : '离线')"
        :paired="row.paired" :current="row.id === current" :latency="row.latency" @select="choose(row)" />
    </div>
    <p v-if="!choices.length && !error && !message" class="note muted" role="status">{{ loading ? '正在读取电脑列表…' : '暂无其他电脑。用手机绑定后会显示在这里。' }}</p>
  </NativeSheet>
</template>

<style scoped>
.refresh { margin-inline-start: auto; }
.refresh[aria-disabled="true"] { cursor: default; transform: none; }
.refresh .is-spin { opacity: .4; }
.computer-list { margin-block: 12px; overflow: hidden; border: 1px solid var(--border); border-radius: 12px; }
.computer-list > * + * { border-top: 1px solid var(--border); }
.note { margin: 8px 0; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
</style>
