<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowLeft, Bot, ChartNoAxesColumn, Monitor, Network, RefreshCw } from '@lucide/vue';
import { ToolbarButton, ToolbarRoot } from 'reka-ui';
import ChannelSettings from '../../../../desktop/src/ChannelSettings.vue';
import CodexDefaults from './CodexDefaults.vue';
import { ApiError, request } from '../../api';
import { relayDesktop } from '../../transport';

const props = defineProps<{ computer: string; online: boolean }>();
const emit = defineEmits<{ close: []; usage: []; update: []; thread: [id: string] }>();
interface Status { allowed: boolean; version: string; sync: { state: string; message: string } }
const target = relayDesktop();
const panel = ref<HTMLDialogElement>();
const section = ref<'status' | 'channels' | 'defaults'>('status');
const status = ref<Status>();
const error = ref('');
const loading = ref(false);
const tabs = [
  { key: 'status', name: '连接状态', icon: Monitor },
  { key: 'channels', name: '渠道', icon: Network },
  { key: 'defaults', name: 'Codex 配置', icon: Bot },
] as const;
async function manage<T>(section: string, change?: Record<string, unknown>): Promise<T> {
  if (!target || target !== relayDesktop() || !props.online) throw new Error('目标电脑未连接。');
  try {
    return await request<T>('/api/workspace-settings', {
      method: 'POST', body: JSON.stringify({ target, section, change }),
    });
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 403 && status.value) status.value.allowed = false;
    throw failure;
  }
}
async function refresh() {
  if (!props.online || loading.value) return;
  loading.value = true;
  error.value = '';
  try { status.value = await manage<Status>('status'); }
  catch (failure) {
    error.value = failure instanceof ApiError && failure.status === 404
      ? '请先更新目标电脑上的 Codex Mobile。' : (failure as Error).message;
  } finally { loading.value = false; }
}
watch(() => props.online, online => { if (online) void refresh(); });
onMounted(() => {
  panel.value?.showModal();
  window.addEventListener('focus', refresh);
  void refresh();
});
onBeforeUnmount(() => {
  window.removeEventListener('focus', refresh);
  panel.value?.close();
});
</script>

<template>
  <dialog ref="panel" class="computer-settings" :aria-label="computer + ' 的设置'" @cancel.prevent="emit('close')">
    <aside>
      <button class="back" @click="emit('close')"><ArrowLeft />返回聊天</button>
      <strong class="target" :title="computer">{{ computer }}</strong>
      <ToolbarRoot orientation="vertical" aria-label="电脑设置">
        <ToolbarButton v-for="item in tabs" :key="item.key" :aria-current="section === item.key ? 'page' : undefined" @click="section = item.key">
          <component :is="item.icon" />{{ item.name }}
        </ToolbarButton>
        <ToolbarButton @click="emit('usage')"><ChartNoAxesColumn />用量</ToolbarButton>
        <ToolbarButton @click="emit('update')"><RefreshCw />软件更新</ToolbarButton>
      </ToolbarRoot>
    </aside>
    <main>
      <div class="content">
        <p v-if="!online" class="error-text" role="alert">{{ computer }} 未连接</p>
        <p v-else-if="error" role="alert" class="error-text">{{ error }} <button class="secondary-button" @click="refresh">重新读取</button></p>
        <p v-else-if="!status && loading" role="status">正在读取设置…</p>
        <template v-if="section === 'status'">
          <header class="settings-heading"><h2>连接状态</h2><p>{{ computer }}</p></header>
          <dl v-if="status">
            <div><dt>Codex Mobile</dt><dd>v{{ status.version }}</dd></div>
            <div><dt>Codex 同步</dt><dd>{{ online ? status.sync.message : '离线' }}</dd></div>
            <div><dt>远程管理</dt><dd>{{ status.allowed ? '已允许' : '未授权' }}</dd></div>
          </dl>
          <button v-if="online && status" class="secondary-button" :disabled="loading" @click="refresh">刷新</button>
        </template>
        <template v-else-if="status?.allowed">
          <ChannelSettings v-if="section === 'channels'" remote :computer="computer" :offline="!online"
            :manage="change => manage('channels', change)" @open-thread="emit('thread', $event)" />
          <CodexDefaults v-else :computer="computer" :offline="!online" :manage="change => manage('defaults', change)" />
        </template>
        <template v-else-if="status">
          <header class="settings-heading"><h2>需要「{{ computer }}」授权</h2>
            <p>请在这台电脑的「设置 → 远程访问」开启「允许其他电脑管理设置」。</p></header>
          <button class="secondary-button" :disabled="!online || loading" @click="refresh">重新检查</button>
        </template>
      </div>
    </main>
  </dialog>
</template>

<style scoped>
.computer-settings[open] { position: fixed; inset: 0; display: grid; grid-template-columns: clamp(212px, 18vw, 256px) minmax(0, 1fr); width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: 0; border-radius: 0; background: var(--panel); color: var(--text); padding: 0; }
aside { padding: 16px 14px; min-width: 0; overflow: auto; }
aside button { display: flex; gap: 11px; align-items: center; width: 100%; color: var(--text); padding: 9px 12px; font-size: 14px; min-height: 38px; border: 0; border-radius: 8px; background: transparent; }
aside button:hover { background: var(--hover); }
aside button[aria-current] { background: var(--page); box-shadow: inset 0 0 0 1px var(--border); }
aside :deep(svg) { width: 16px; height: 16px; color: var(--muted); }
.target { display: block; margin: 21px 12px 8px; font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
main { background: var(--page); margin: 9px 9px 9px 0; padding: clamp(40px, 7vh, 78px) clamp(40px, 6vw, 84px); overflow: auto; border: 1px solid var(--border); border-radius: 14px; }
.content { max-width: 744px; margin-inline: auto; container-type: inline-size; }
.content :deep(:is(.primary-button, .secondary-button)) { display: inline-flex; width: auto; min-height: 36px; margin-top: 0; padding: 8px 16px; border-radius: 8px; font-size: 14px; white-space: nowrap; }
.content :deep(.hint) { display: block; }
.content :deep(.settings-heading) { margin-bottom: 28px; }
.content :deep(.settings-heading h2) { font-size: 25px; line-height: 1.35; font-weight: 600; margin: 0; }
.content :deep(.settings-heading p), .content :deep(.hint) { font-size: 13px; line-height: 1.6; margin: 6px 0; color: var(--muted); }
dl > div, .content :deep(.settings-field) { display: grid; grid-template-columns: minmax(112px, 1fr) minmax(0, 2fr); gap: 20px; align-items: center; padding: 18px 0; border-bottom: 1px solid var(--border); font-size: 14px; }
dd { text-align: right; margin: 0; overflow-wrap: anywhere; }
.content :deep(.startup-row) { display: flex; align-items: center; }
.content :deep(.settings-field input) { width: 100%; min-width: 0; font: inherit; background: var(--page); color: var(--text); padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; }
.content :deep(.quiet-button), .content :deep(.inline-link) { border: 0; color: inherit; background: transparent; }
.content :deep(.quiet-button:hover) { background: var(--hover); border-radius: 8px; }
.content :deep(.error-text) { color: var(--error); }
</style>
