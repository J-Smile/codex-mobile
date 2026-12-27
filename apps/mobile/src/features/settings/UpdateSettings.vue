<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { Close } from '@element-plus/icons-vue';
import NativeSheet from '../../components/NativeSheet.vue';
import { request } from '../../api';
import type { DesktopUpdateSettings, DesktopUpgradeFinished } from './useDesktopUpgrade';

const props = defineProps<{
  open: boolean;
  upgrading: boolean;
  progress?: DesktopUpdateSettings['update'];
  unconfirmed?: { version: string; message: string };
  startUpgrade: (version: string, onFinished: DesktopUpgradeFinished) => Promise<void>;
}>();
const emit = defineEmits<{ close: []; closed: []; clearUnconfirmed: [] }>();
const status = ref<DesktopUpdateSettings>();
const loading = ref(false);
const busy = ref<'starting' | ''>('');
const error = ref('');
const notice = ref('');
const closeButton = ref<HTMLButtonElement>();
const upgradeButton = ref<HTMLButtonElement>();
const failureText = ref<HTMLElement>();
const canUpgrade = computed(() => !!status.value?.update && status.value.mode !== 'source');
const processing = computed(() => props.upgrading || status.value?.update?.phase === 'queued' || status.value?.update?.phase === 'checking');
const progressMessage = computed(() => props.upgrading ? props.progress?.message : status.value?.update?.message);
let controller: AbortController | undefined;

async function load() {
  controller?.abort();
  const pending = new AbortController();
  controller = pending;
  loading.value = true;
  error.value = '';
  notice.value = '';
  status.value = undefined;
  try {
    const loaded = await request<DesktopUpdateSettings>('/api/update-settings', { signal: pending.signal });
    if (pending.signal.aborted) return;
    status.value = loaded;
    if (loaded.update?.phase === 'error') error.value = loaded.update.message;
    if (props.unconfirmed) {
      if (loaded.version === props.unconfirmed.version && loaded.mode !== 'source' && loaded.update?.phase === 'idle') {
        showUpgradeError(props.unconfirmed.message);
      } else emit('clearUnconfirmed');
    }
  } catch (failure) {
    if (!pending.signal.aborted) error.value = (failure as Error).message;
  } finally {
    if (!pending.signal.aborted) loading.value = false;
  }
}

function showUpgradeError(message: string) {
  error.value = message;
  void nextTick(() => {
    if (!props.open) return;
    if (upgradeButton.value && document.activeElement === document.body) upgradeButton.value.focus({ preventScroll: true });
    failureText.value?.scrollIntoView({ block: 'nearest' });
  });
}

async function upgrade() {
  if (!status.value || !canUpgrade.value || busy.value || processing.value) return;
  busy.value = 'starting';
  error.value = '';
  notice.value = '';
  try {
    await props.startUpgrade(status.value.version, (result, settings) => {
      if (!props.open) return;
      if (settings) status.value = settings;
      if (result.failed) showUpgradeError(result.message);
      else notice.value = result.message;
    });
    emit('close');
  } catch (failure) { showUpgradeError((failure as Error).message); }
  finally { busy.value = ''; }
}
watch(() => props.open, open => {
  if (!open) controller?.abort();
  else if (!props.upgrading || !status.value) void load();
}, { immediate: true });
onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <NativeSheet :open="open" labelledby="update-settings-title" panel-class="settings-modal update-settings" :dismissible="!busy" @close="emit('close')" @after-close="error = ''; emit('closed')">
    <div class="modal-heading"><h2 id="update-settings-title">在线升级</h2><button ref="closeButton" type="button" class="icon-button" aria-label="关闭在线升级" :disabled="!!busy" @keydown.enter="$event.repeat && $event.preventDefault()" @click="emit('close')"><Close /></button></div>
    <p v-if="loading" class="muted" role="status">正在读取版本…</p>
    <template v-else-if="status">
      <dl class="update-versions">
        <div class="update-status"><dt>Codex Mobile</dt><dd>v{{ status.version }}</dd></div>
        <div class="update-status">
          <dt>App Server</dt>
          <dd v-if="status.appServer?.version">v{{ status.appServer.version }}</dd>
          <dd v-else>{{ status.appServer?.connected === false ? '未连接' : '版本未知' }}</dd>
        </div>
      </dl>
      <p v-if="status.mode === 'source'" class="update-mode muted">电脑正在从源码运行。安装版支持在线升级。</p>
      <p v-else-if="!status.update" class="update-mode muted">请先在电脑上更新 Codex Mobile，即可从手机发起升级。</p>
      <p v-else-if="status.mode === 'paused'" class="update-mode muted">自动升级已暂停，仍可手动升级。</p>
      <p v-else class="update-mode muted">自动获取正式版本。</p>
      <button v-if="canUpgrade" ref="upgradeButton" type="button" class="primary-button" :disabled="!!busy || processing" :aria-busy="processing" @click="upgrade">{{ processing ? '正在后台升级…' : '立即升级' }}</button>
      <p v-if="processing && progressMessage" class="update-mode muted" role="status">{{ progressMessage }}</p>
      <p v-else-if="notice" class="update-mode muted" role="status">{{ notice }}</p>
    </template>
    <p v-if="error" ref="failureText" class="error-text" role="alert">{{ error }}</p>
    <button v-if="!loading && !status" type="button" class="secondary-button" @click="closeButton?.focus(); load()">重新读取</button>
  </NativeSheet>
</template>

<style scoped>
.update-versions { margin: 0; padding-inline: 12px; border-radius: 12px; border: 1px solid var(--border); background: var(--page); }
.update-status { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding-block: 12px; font-size: 14px; }
.update-status + .update-status { border-top: 1px solid var(--border); }
.update-status dt { flex-shrink: 0; font-weight: 600; }
.update-status dd { min-width: 0; margin: 0; color: var(--muted); text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.update-mode { margin: 8px 0 16px; font-size: 13px; line-height: 1.65; overflow-wrap: anywhere; }
/* 定位长错误时留出升级按钮，常规高度下还要避开固定标题。 */
.error-text { scroll-margin-block: 120px calc(12px + var(--safe-bottom-visible)); }
@media (max-height: 450px) {
  .error-text { scroll-margin-block-start: 60px; }
}
</style>
