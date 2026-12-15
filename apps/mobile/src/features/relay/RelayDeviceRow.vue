<script setup lang="ts">
import { useId } from 'vue';
import { SquareArrowOutUpRight } from '@lucide/vue';
import { supportsComputerWindows } from '../../desktopHost';
import { ArrowRight, Check, Close, Monitor } from '@element-plus/icons-vue';
import { formatRelayLatency } from './useRelayLatency';

defineProps<{ name: string; status: string; online: boolean; paired: boolean; latency?: number | null; current?: boolean; disabled?: boolean; confirmRemoval?: boolean; removing?: boolean; desktopWorkspace?: boolean }>();
const emit = defineEmits<{ select: []; detach: []; toggleRemoval: [event: MouseEvent]; cancelRemoval: []; forget: []; removeAccount: [] }>();
const native = supportsComputerWindows();
let dragging = false;
function dragStart(event: PointerEvent) {
  if (!native || event.button !== 0 || event.pointerType !== 'mouse') return;
  const row = event.currentTarget as HTMLButtonElement;
  dragging = false;
  row.setPointerCapture(event.pointerId);
}
function dragEnd(event: PointerEvent) {
  const row = event.currentTarget as HTMLButtonElement;
  if (!row.hasPointerCapture(event.pointerId)) return;
  const bounds = (row.closest('.relay-device-list') || row).getBoundingClientRect();
  if (event.clientX < bounds.left - 16 || event.clientX > bounds.right + 16
    || event.clientY < bounds.top - 16 || event.clientY > bounds.bottom + 16) {
    dragging = true;
    emit('detach');
  }
}
const statusId = useId();
const removalId = useId();
</script>

<template>
  <div class="relay-device-entry">
    <div class="relay-device-row" :class="{ 'is-current': current }">
      <button class="relay-device-choice" type="button" :aria-label="name" :aria-describedby="statusId"
        :aria-current="current ? 'true' : undefined" :disabled="disabled"
        @pointerdown="paired && dragStart($event)" @pointerup="dragEnd"
        @click="if (!dragging || !$event.detail) emit('select'); dragging = false">
        <span class="relay-device-symbol" aria-hidden="true"><Monitor /></span>
        <span class="relay-device-copy">
          <strong>{{ name }}</strong>
          <span :id="statusId" class="relay-device-status">
            <span class="relay-device-presence"><span class="connection-dot" :class="{ online }" aria-hidden="true"></span>{{ status }}</span>
            <span v-if="!paired" class="relay-device-unpaired">{{ desktopWorkspace ? '需手机授权' : '待配对' }}</span>
            <span v-else-if="online" class="relay-device-latency">到电脑 {{ formatRelayLatency(latency) }}</span>
          </span>
        </span>
        <Check v-if="current" class="relay-device-current" aria-hidden="true" />
        <ArrowRight v-else class="relay-device-chevron" aria-hidden="true" />
      </button>
      <button v-if="native && desktopWorkspace && paired" type="button" class="icon-button relay-device-remove"
        :aria-label="'在新窗口打开 ' + name" title="在新窗口打开" :disabled="disabled" @click="emit('detach')"><SquareArrowOutUpRight /></button>
      <button v-if="!desktopWorkspace" class="icon-button relay-device-remove" type="button" :disabled="disabled"
        :aria-label="'移除 ' + name" :aria-expanded="!!confirmRemoval" :aria-controls="removalId"
        @click="$emit('toggleRemoval', $event)"><Close /></button>
    </div>
    <div v-if="confirmRemoval && !desktopWorkspace" :id="removalId" class="relay-remove">
      <p class="muted">从云账号移除「{{ name }}」后，所有客户端都将断开这台电脑，它也不能再访问账号中的其他电脑。再次访问时需要重新扫码绑定。电脑上的聊天和文件保留。</p>
      <button type="button" class="text-button relay-confirm-removal" :disabled="disabled" @click="$emit('removeAccount')">{{ removing ? '正在移除…' : '从云账号移除' }}</button>
      <button v-if="paired" type="button" class="text-button" :disabled="disabled" @click="$emit('forget')">{{ desktopWorkspace ? '仅移除此客户端配对' : '仅移除此手机配对' }}</button>
      <button type="button" class="text-button" :disabled="disabled" @click="$emit('cancelRemoval')">取消</button>
    </div>
  </div>
</template>

<style scoped>
.relay-device-row { display: flex; align-items: center; gap: 2px; min-width: 0; }
.relay-device-row.is-current { background: var(--signal-soft); }
.relay-device-choice {
  display: flex; flex: 1; align-items: center; gap: 11px; min-width: 0; min-height: 64px;
  padding: 9px 12px; border: 0; background: transparent; color: var(--text); text-align: left;
  transition: background-color 160ms ease;
}
.relay-device-choice:focus-visible { outline-offset: -3px; }
.relay-device-choice:active:not(:disabled) { background: var(--hover); }
.relay-device-symbol {
  display: grid; place-items: center; flex: 0 0 36px; width: 36px; height: 36px; border-radius: 11px;
  background: var(--panel); color: var(--muted);
}
.is-current .relay-device-symbol { color: var(--signal); background: var(--page); }
.relay-device-copy { flex: 1; display: grid; gap: 3px; min-width: 0; }
.relay-device-copy strong { font-size: 15px; line-height: 1.4; font-weight: 600; overflow-wrap: anywhere; }
.relay-device-status { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; color: var(--muted); font-size: 12px; line-height: 1.35; }
.relay-device-presence { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.relay-device-presence .connection-dot { flex: none; }
.relay-device-unpaired, .relay-device-latency { border-inline-start: 1px solid var(--border); padding-inline-start: 6px; }
.relay-device-latency { white-space: nowrap; font-variant-numeric: tabular-nums; }
.relay-device-chevron, .relay-device-current { width: 15px; height: 15px; color: var(--muted); }
.relay-device-current { color: var(--signal); }
.relay-device-remove { margin-inline-end: 4px; color: var(--muted); }
.relay-device-remove svg { width: 15px; height: 15px; }
.relay-device-remove[aria-expanded="true"] { color: var(--error); background: var(--panel); }
.relay-remove {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; padding: 2px 12px;
  border-top: 1px solid var(--border); background: var(--sidebar);
}
.relay-remove p { flex: 1 0 100%; min-width: 0; margin: 7px 0; font-size: 12px; }
.relay-remove .text-button { flex: none; min-height: 44px; font-size: 13px; }
.relay-confirm-removal, .relay-confirm-removal:hover { color: var(--error); }
@media (hover: hover) { .relay-device-choice:hover:not(:disabled) { background: var(--hover); } }
</style>
