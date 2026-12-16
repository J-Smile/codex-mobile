<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowDown, Close } from '@element-plus/icons-vue';
import { ChevronDown, X } from '@lucide/vue';
import type { DesktopThread, MessageModel } from '../../types';
import { request, threadUrl } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';

const SettingsSelect = defineAsyncComponent(() => import('../../../../../shared/SettingsSelect.vue'));
type Recipient = { id: string; name: string; keyId?: string };
const props = defineProps<{ thread: DesktopThread | null; connected: boolean; newThread?: boolean; selection: MessageModel; channelLocked?: boolean | string; desktop?: boolean;
  routingEnabled?: boolean; refresh?: number; hasDraft?: boolean; sending?: boolean; recipient?: Recipient }>();
const emit = defineEmits<{ 'update:selection': [value: MessageModel]; recipient: [value?: Recipient]; routing: [value: boolean] }>();
const open = ref(false);
const presented = ref(false);
const loading = ref(false);
const loaded = ref(false);
const error = ref('');
const model = ref('');
const effort = ref('');
const recentModels = ref<string[]>([]);
const efforts = ref<string[]>([]);
const customModel = ref(false);
type Routing = {
  channels: { id: string; name: string; keys?: { id: string; name: string }[]; defaultKeyId?: string; roundRobin?: boolean }[];
  defaultId: string;
  channelId: string | null;
  channelKeyId?: string | null;
  assignedKeyId?: string | null;
  canBindFirst: boolean;
  restart?: boolean;
  canBind?: boolean;
  received: boolean;
  conflict: boolean;
};
const routing = ref<Routing>();
const channel = ref('');
const keyId = ref('');
const saving = ref(false);
const checked = ref(false);
const checking = ref(false);
const uncertain = ref<Recipient>();
const fieldsDisabled = computed(() => !loaded.value || loading.value || !props.connected);
const canChoose = computed(() => !!routing.value && !routing.value.restart && (props.newThread ? routing.value.canBindFirst : routing.value.canBind !== false));
const channelDisabled = computed(() => fieldsDisabled.value || !!props.channelLocked || routing.value?.conflict || !canChoose.value);
const currentId = computed(() => props.newThread ? props.selection.channelId || routing.value?.defaultId || ''
  : routing.value?.channelId || routing.value?.defaultId || '');
const findChannel = (id: string) => routing.value?.channels.find(item => item.id === id);
const currentKey = computed(() => (props.newThread ? props.selection.channelKeyId : routing.value?.channelKeyId) || '');
function recipient(id: string, key: string): Recipient | undefined {
  const item = findChannel(id);
  const chosen = item?.keys?.find(row => row.id === key);
  if (!item || (key && !chosen)) return;
  return chosen ? { id, name: item.name + ' · ' + chosen.name, keyId: key } : { id, name: item.name };
}
const current = computed(() => canChoose.value && !routing.value?.conflict ? recipient(currentId.value, currentKey.value) : undefined);
const chosen = computed(() => recipient(channel.value, keyId.value));
const selectedChannel = computed(() => findChannel(channel.value));
const keyUnavailable = computed(() => !!keyId.value && !chosen.value);
const keyOptions = computed(() => {
  const item = selectedChannel.value;
  const keys = item?.keys ?? [];
  const assigned = !props.newThread && channel.value === currentId.value && !currentKey.value
    ? keys.find(key => key.id === routing.value?.assignedKeyId) : undefined;
  const defaultName = keys.find(key => key.id === item?.defaultKeyId)?.name;
  const automatic = assigned ? '自动 · 已分配 ' + assigned.name
    : item?.roundRobin ? '自动 · 按顺序轮换' : '自动 · 默认 ' + (defaultName || 'Key');
  return [{ id: '', name: automatic }, ...keys];
});
watch(channel, id => { keyId.value = id === currentId.value ? currentKey.value : ''; }, { flush: 'sync' });
const channelUnavailable = computed(() => !!channel.value && (!findChannel(channel.value) || (props.newThread && !canChoose.value)));
const channelChanged = computed(() => !!props.thread && !!channel.value && (channel.value !== currentId.value || keyId.value !== currentKey.value));
const previous = computed(() => checked.value && props.recipient && props.hasDraft &&
  (props.recipient.id !== current.value?.id || props.recipient.keyId !== current.value?.keyId) ? props.recipient : undefined);
const label = computed(() => uncertain.value ? '正在核对' : routing.value?.conflict ? '配置已变更' : routing.value?.restart ? '待重启' : previous.value ? '渠道已变更'
  : current.value?.name || (props.selection.channelId && checked.value ? '原渠道不可用' : ''));
const lockReason = computed(() => typeof props.channelLocked === 'string' ? props.channelLocked : '任务进行中');
const chosenName = computed(() => chosen.value?.name || '');
const channelOptions = computed(() => (routing.value?.channels ?? []).map(item => ({
  ...item, name: item.name + (item.id === routing.value?.defaultId ? '（默认）' : ''),
})));
const submitLabel = computed(() => loading.value ? '正在读取选项…' : channelChanged.value ? '切换到' + chosenName.value
  : previous.value && chosenName.value ? '使用' + chosenName.value : routing.value || props.selection.channelId ? '完成' : '用于下次发送');
watch([current, () => props.hasDraft], ([item, hasDraft]) => {
  if (!hasDraft && props.recipient) emit('recipient', undefined);
  if (hasDraft && item && !props.recipient) emit('recipient', item);
});

function destination() {
  if (saving.value || uncertain.value || checking.value || (!checked.value && (props.routingEnabled || props.recipient))) {
    if (!checking.value && !saving.value) open.value = true;
    throw new Error('正在核对当前渠道');
  }
  if (previous.value || routing.value?.conflict || routing.value?.restart || (props.selection.channelId && !current.value)) {
    open.value = true;
    throw new Error('请确认当前渠道');
  }
  if (!current.value) return {};
  if (!props.newThread) return { expectedChannelId: current.value.id, ...(currentKey.value ? { expectedChannelKeyId: currentKey.value } : {}) };
  if (props.selection.channelId) return { channelId: current.value.id, ...(currentKey.value ? { channelKeyId: currentKey.value } : {}) };
  return { channelId: current.value.id, expectedChannelId: current.value.id };
}
defineExpose({ destination, review: () => { open.value = true; } });
const inheritLabel = computed(() => props.newThread ? '桌面默认' : '沿用当前对话');
const modelName = (value: string) => value.replace(/^gpt-/, '').replace(/(^|[- ])([a-z])/g, (_, prefix, char) => (prefix ? ' ' : '') + char.toUpperCase());
const effortName = (value: string) => ({ none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高' }[value] || value);
const currentModel = computed(() => props.newThread ? '' : props.thread?.model || '');
const currentEffort = computed(() => props.newThread ? '' : props.thread?.reasoningEffort || '');
const modelLabel = computed(() => {
  const id = props.selection.model || currentModel.value;
  if (label.value && id.startsWith('gpt-')) return 'GPT-' + id.slice(4);
  return modelName(id || (props.newThread ? '桌面默认' : 'Codex'));
});
const effortLabel = computed(() => effortName(props.selection.thinking || currentEffort.value));
let optionsRequest: AbortController | undefined;
let disposed = false;
async function readOptions(background = false) {
  if ((!open.value && !background) || !props.connected) return;
  optionsRequest?.abort();
  const controller = new AbortController();
  optionsRequest = controller;
  checking.value = true;
  if (!background) {
    loading.value = true;
    loaded.value = false;
    error.value = '';
  }
  try {
    const query = new URLSearchParams();
    if (props.thread?.id) query.set('threadId', props.thread.id);
    if (background) query.set('routing', '1');
    const url = '/api/model-options' + (query.size ? '?' + query : '');
    const data = await request<{ recentModels: string[]; efforts: string[]; routing?: Routing }>(url, { signal: controller.signal });
    if (controller.signal.aborted) return;
    routing.value = data.routing;
    if (props.routingEnabled !== undefined && !!data.routing !== props.routingEnabled) emit('routing', !!data.routing);
    checked.value = true;
    if (uncertain.value && routing.value?.channelId === uncertain.value.id && currentKey.value === (uncertain.value.keyId || '') && props.hasDraft) emit('recipient', current.value);
    uncertain.value = undefined;
    channel.value = !props.newThread && !canChoose.value ? '' : currentId.value;
    keyId.value = channel.value ? currentKey.value : '';
    if (background) return;
    recentModels.value = [...new Set([currentModel.value, ...data.recentModels].filter((value): value is string => !!value))];
    efforts.value = data.efforts;
    customModel.value = !!model.value && !recentModels.value.includes(model.value);
    loaded.value = true;
  } catch (failure) {
    if (!controller.signal.aborted) {
      checked.value = false;
      error.value = (failure as Error).message;
    }
  } finally {
    if (!controller.signal.aborted) { loading.value = false; checking.value = false; }
  }
}
watch(open, value => {
  if (value) {
    presented.value = true;
    model.value = props.selection.model || '';
    effort.value = props.selection.thinking || '';
    void readOptions();
  } else {
    optionsRequest?.abort();
    loading.value = false;
    checking.value = false;
  }
});
watch([() => props.routingEnabled, () => props.refresh, () => props.connected], ([enabled, refresh, connected], old) => {
  if (!connected || saving.value || (old.length && enabled !== old[0] && checked.value)) return;
  if (enabled || uncertain.value || props.selection.channelId || props.recipient || (old.length && refresh !== old[1])) {
    void readOptions(!open.value);
  }
}, { immediate: true });
onBeforeUnmount(() => { disposed = true; optionsRequest?.abort(); });
const modelOptions = computed(() => [
  { id: '', name: currentModel.value ? modelName(currentModel.value) + '（当前）' : inheritLabel.value },
  ...recentModels.value.map(id => ({ id, name: modelName(id) })),
  { id: '__custom__', name: '输入模型 ID…' },
]);
const effortOptions = computed(() => [
  { id: '', name: currentEffort.value ? effortName(currentEffort.value) + '（当前）' : inheritLabel.value },
  ...efforts.value.map(id => ({ id, name: effortName(id) })),
]);
const modelChoice = computed({
  get: () => customModel.value ? '__custom__' : model.value,
  set(selected) {
    customModel.value = selected === '__custom__';
    model.value = customModel.value ? '' : selected;
  },
});
async function save() {
  if (fieldsDisabled.value || saving.value) return;
  const value = model.value.trim();
  if ((customModel.value || value) && !/^[a-zA-Z0-9_.:/-]{1,150}$/.test(value)) {
    error.value = '请输入有效的模型 ID。';
    return;
  }
  if (effort.value && !efforts.value.includes(effort.value)) {
    error.value = '请选择当前桌面支持的思考强度。';
    return;
  }
  if (keyUnavailable.value) {
    error.value = '原 Key 不可用，请重新选择';
    return;
  }
  if (channelUnavailable.value || routing.value?.conflict || (channelChanged.value && !canChoose.value)) {
    error.value = '渠道不可用，请重新选择';
    return;
  }
  if (props.thread && routing.value && channelChanged.value) {
    if (props.channelLocked) { error.value = lockReason.value; return; }
    saving.value = true;
    try {
      const result = await request<{ assignedKeyId?: string }>(threadUrl(props.thread.id, 'channel'), { method: 'POST',
        body: JSON.stringify({ channelId: channel.value, expectedChannelId: currentId.value,
          ...(keyId.value ? { channelKeyId: keyId.value } : {}), ...(currentKey.value ? { expectedChannelKeyId: currentKey.value } : {}) }) });
      if (disposed) return;
      routing.value.channelId = channel.value;
      routing.value.channelKeyId = keyId.value;
      routing.value.assignedKeyId = result.assignedKeyId;
    } catch (failure) {
      if (disposed) return;
      const { status, message } = failure as Error & { status?: number };
      if (status === 0 || status === 408 || (status && status >= 500)) {
        const requested = chosen.value;
        uncertain.value = requested;
        await readOptions();
        if (uncertain.value || disposed) return;
        if (!requested || routing.value?.channelId !== requested.id || currentKey.value !== (requested.keyId || '')) { error.value = message; return; }
      } else {
        if (status === 409) await readOptions();
        error.value = message;
        return;
      }
    } finally { saving.value = false; }
  }
  if (props.hasDraft) emit('recipient', chosen.value);
  const explicit = channel.value && (keyId.value || channel.value !== routing.value?.defaultId || channel.value === props.selection.channelId || previous.value);
  emit('update:selection', { ...(value ? { model: value } : {}), ...(effort.value ? { thinking: effort.value } : {}),
    ...(props.newThread && explicit && routing.value?.canBindFirst
      ? { channelId: channel.value, ...(keyId.value ? { channelKeyId: keyId.value } : {}) } : {}) });
  open.value = false;
}
</script>

<template>
  <button type="button" class="model-button" :disabled="!connected || sending" aria-label="模型与思考强度" aria-haspopup="dialog" :aria-expanded="presented" :title="[label, selection.model || currentModel || (newThread ? '桌面默认' : '模型与思考强度')].filter(Boolean).join(' · ')" @click="open = true">
    <span v-if="label" class="channel-name">{{ label }}</span><span v-if="label" aria-hidden="true">·</span>
    <span class="model-name">{{ modelLabel }}</span><span v-if="desktop || !label" class="model-effort">{{ effortLabel }}</span><ChevronDown v-if="desktop" aria-hidden="true" /><ArrowDown v-else />
  </button>
  <NativeSheet :open="open" :dismissible="!saving" labelledby="model-title" panel-class="settings-modal" @close="open = false" @after-close="presented = false">
    <div class="modal-heading"><h2 id="model-title">模型与思考强度</h2><button class="icon-button" :autofocus="desktop" :disabled="saving" aria-label="关闭模型设置" @click="open = false"><X v-if="desktop" aria-hidden="true" /><Close v-else /></button></div>
    <form class="model-settings-form" :class="{ 'desktop-model-form': desktop }" :aria-busy="loading || saving" :inert="saving" @submit.prevent="save">
      <div v-if="routing" class="model-settings-field channel-field">
        <label for="chat-channel">当前渠道</label>
        <p v-if="routing.conflict" class="error-text small">配置已变更</p>
        <p v-else-if="routing.restart" class="muted small">待重启 Codex</p>
        <p v-else-if="!canChoose" class="muted small">未接入</p>
        <template v-else>
          <p v-if="channelOptions.length === 1 && !channelUnavailable" id="chat-channel">{{ channelOptions[0].name }}</p>
          <SettingsSelect v-else-if="desktop" id="chat-channel" v-model="channel" :options="channelOptions" :disabled="channelDisabled" />
          <select v-else id="chat-channel" v-model="channel" :disabled="channelDisabled">
            <option v-for="item in channelOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
          <p v-if="!desktop && channelOptions.length > 1 && chosenName.length > 18" class="small">{{ chosenName }}</p>
          <p v-if="channelLocked" class="muted small">{{ lockReason }}</p>
          <p v-else-if="channelChanged" class="muted small">后续请求可能包含本对话的历史内容。</p>
          <p v-else-if="previous && current" class="small">渠道已变更 · {{ previous.name }} → {{ current.name }}
            <button v-if="recipient(previous.id, previous.keyId || '')" type="button" class="text-button" @click="channel = previous.id; keyId = previous.keyId || ''">{{ newThread ? '仍用' : '改回' }}{{ previous.name }}</button>
          </p>
        </template>
      </div>
      <div v-if="canChoose && !routing?.conflict && selectedChannel && (keyOptions.length > 2 || keyId || currentKey)" class="model-settings-field channel-field">
        <label for="chat-channel-key">API Key</label>
        <SettingsSelect v-if="desktop" id="chat-channel-key" v-model="keyId" :options="keyOptions" :disabled="channelDisabled" />
        <select v-else id="chat-channel-key" v-model="keyId" :disabled="channelDisabled">
          <option v-for="item in keyOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
        <p v-if="keyUnavailable" class="error-text small">原 Key 不可用，请重新选择</p>
      </div>
      <p v-if="loaded && !routing?.conflict && (channelUnavailable || (previous && !current && !currentKey))" class="error-text small">原渠道不可用
        <button v-if="newThread" type="button" class="text-button" @click="channel = canChoose ? routing?.defaultId || '' : ''; error = ''">取消指定渠道</button>
      </p>
      <div class="model-settings-field">
        <label for="chat-model">模型</label>
        <SettingsSelect v-if="desktop" id="chat-model" v-model="modelChoice" :options="modelOptions" :disabled="fieldsDisabled" />
        <select v-else id="chat-model" v-model="modelChoice" :disabled="fieldsDisabled">
          <option v-for="item in modelOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </div>
      <div v-if="customModel" class="model-settings-field">
        <label for="custom-chat-model">模型 ID</label><input id="custom-chat-model" v-model="model" :disabled="fieldsDisabled" required maxlength="150" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </div>
      <div class="model-settings-field">
        <label for="chat-effort">思考强度</label>
        <SettingsSelect v-if="desktop" id="chat-effort" v-model="effort" :options="effortOptions" :disabled="fieldsDisabled" />
        <select v-else id="chat-effort" v-model="effort" :disabled="fieldsDisabled">
          <option v-for="item in effortOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </div>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="!connected" class="muted small" role="status">连接恢复后可选择模型。</p>
      <button v-if="!loaded && error" type="button" class="primary-button" :disabled="!connected" @click="readOptions()">重新读取选项</button>
      <div v-else class="model-form-actions">
        <button v-if="desktop" class="secondary-button" type="button" @click="open = false">取消</button>
        <button class="primary-button" :disabled="fieldsDisabled || !!routing?.conflict || (channelChanged && channelDisabled)" aria-live="polite">{{ submitLabel }}</button>
      </div>
    </form>
  </NativeSheet>
</template>

<style scoped>
.channel-name { min-width: 0; max-width: 52%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.channel-field { min-width: 0; overflow-wrap: anywhere; }
.channel-field :deep(.settings-select > span), .channel-field :deep(.settings-options [role="option"] > span:first-child) { white-space: normal; overflow-wrap: anywhere; }
.channel-field select { min-width: 0; max-width: 100%; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.channel-field:has(select) { overflow-x: clip; }
.channel-field select:focus-visible { outline-offset: -2px; }
.model-settings-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.model-settings-field label { margin: 0 0 6px; font-weight: 600; }
.model-settings-field p { margin: 6px 0 0; }
.model-form-actions .primary-button { margin-top: 4px; overflow-wrap: anywhere; }
.desktop-model-form { gap: 0; }
.desktop-model-form .model-settings-field { display: grid; grid-template-columns: 88px minmax(0, 1fr); align-items: center; gap: 6px 16px; padding: 9px 0; }
.desktop-model-form .model-settings-field label { margin: 0; font-size: 14px; font-weight: 500; }
.desktop-model-form .model-settings-field p { grid-column: 2; margin: 0; line-height: 1.6; overflow-wrap: anywhere; }
.desktop-model-form .model-form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 15px; padding-top: 16px; border-top: 1px solid var(--border); }
.desktop-model-form .model-form-actions button { margin: 0; min-width: 76px; width: auto; min-height: 38px; padding: 7px 16px; border-radius: 8px; font-size: 14px; }
@media (max-width: 500px) {
  .desktop-model-form .model-settings-field { display: flex; align-items: stretch; flex-direction: column; }
}
</style>
