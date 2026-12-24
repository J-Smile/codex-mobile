<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowDown, Close } from '@element-plus/icons-vue';
import { Infinity as InfinityIcon, RotateCcw, X } from '@lucide/vue';
import type { DesktopThread, MessageModel } from '../../types';
import { request, threadUrl } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';

const SettingsSelect = defineAsyncComponent(() => import('../../../../../shared/SettingsSelect.vue'));
const DesktopComposerPopover = defineAsyncComponent(() => import('../composer/DesktopComposerPopover.vue'));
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
type ComposerModel = { model: string; reasoningEffort?: string | null };
const composerModel = ref<ComposerModel | null>();
const recentModels = ref<string[]>([]);
type ModelOption = { model: string; efforts: string[] };
const catalog = ref<ModelOption[]>([]);
const connectionEfforts = ref<string[]>([]);
const composerPermission = ref<string>();
const customModel = ref(false);
type Routing = {
  channels: { id: string; name: string }[];
  defaultId: string;
  channelId: string | null;
  channelKeyId?: string | null;
  canBindFirst: boolean;
  restart?: boolean;
  canBind?: boolean;
  received: boolean;
  conflict: boolean;
};
const routing = ref<Routing>();
const channel = ref('');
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
// 旧对话指定过的 Key 只参与收件方核对。未发送的旧草稿须先确认改用渠道分配。
const currentKey = computed(() => props.newThread ? '' : routing.value?.channelKeyId || '');
const legacyDraft = computed(() => props.newThread && !!props.selection.channelKeyId);
const current = computed<Recipient | undefined>(() => {
  if (!canChoose.value || routing.value?.conflict) return;
  const channel = findChannel(currentId.value);
  if (channel) return { id: channel.id, name: channel.name, ...(currentKey.value ? { keyId: currentKey.value } : {}) };
});
const chosen = computed<Recipient | undefined>(() => {
  if (channel.value === currentId.value) return current.value;
  const item = findChannel(channel.value);
  if (item) return { id: item.id, name: item.name };
});
const channelUnavailable = computed(() => !!channel.value && (!findChannel(channel.value) || (props.newThread && !canChoose.value)));
const channelChanged = computed(() => !!props.thread && !!channel.value && channel.value !== currentId.value);
const previous = computed(() => checked.value && props.recipient && props.hasDraft &&
  (props.recipient.id !== current.value?.id || props.recipient.keyId !== current.value?.keyId) ? props.recipient : undefined);
const label = computed(() => uncertain.value ? '正在核对' : routing.value?.conflict ? '配置已变更' : routing.value?.restart ? '待重启' : previous.value || legacyDraft.value ? '请确认渠道'
  : current.value?.name || (props.selection.channelId && checked.value ? '原渠道不可用' : ''));
const lockReason = computed(() => typeof props.channelLocked === 'string' ? props.channelLocked : '任务进行中');
const chosenName = computed(() => chosen.value?.name || '');
const channelOptions = computed(() => (routing.value?.channels ?? []).map(item => ({
  id: item.id, name: item.name + (item.id === routing.value?.defaultId ? '（默认）' : ''),
})));
const submitLabel = computed(() => loading.value ? '正在读取选项…' : channelChanged.value ? '切换到' + chosenName.value
  : previous.value && chosenName.value ? '使用' + chosenName.value : routing.value || props.selection.channelId ? '完成' : '用于下次发送');
watch([current, () => props.hasDraft], ([item, hasDraft]) => {
  if (!hasDraft && props.recipient) emit('recipient', undefined);
  if (hasDraft && item && !props.recipient) emit('recipient', item);
});

function destination() {
  if (saving.value || checking.value) throw new Error('正在核对当前渠道，请稍后再试。');
  if (legacyDraft.value || uncertain.value || (!checked.value && (props.routingEnabled || props.recipient)) || previous.value
    || routing.value?.conflict || routing.value?.restart || (props.selection.channelId && !current.value)) {
    throw new Error('请确认当前渠道，可在「对话设置」中核对。');
  }
  if (!current.value) return {};
  if (!props.newThread) return { expectedChannelId: current.value.id, ...(currentKey.value ? { expectedChannelKeyId: currentKey.value } : {}) };
  if (props.selection.channelId) return { channelId: current.value.id };
  return { channelId: current.value.id, expectedChannelId: current.value.id };
}
defineExpose({ destination, composerPermission, review: () => { open.value = true; } });
const inheritLabel = computed(() => props.newThread ? '桌面默认' : '沿用当前对话');
const modelName = (value: string) => value.replace(/^gpt-/, '').replace(/(^|[- ])([a-z])/g, (_, prefix, char) => (prefix ? ' ' : '') + char.toUpperCase());
const effortName = (value: string) => ({ none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: props.desktop ? 'Max' : '最高', ultra: props.desktop ? 'Ultra' : '超高' }[value] || value);
// 桌面最近一次选择仅供预览，不能写入首轮的显式覆盖。
const currentModel = computed(() => (props.newThread ? composerModel.value : props.thread)?.model || '');
const efforts = computed(() => catalog.value.find(item => item.model === (model.value.trim() || currentModel.value))?.efforts ?? connectionEfforts.value);
const inheritedEffort = computed(() => (props.newThread ? composerModel.value : props.thread)?.reasoningEffort || '');
const currentEffort = computed(() => {
  if (model.value && model.value !== currentModel.value) return '';
  return !loaded.value || efforts.value.includes(inheritedEffort.value) ? inheritedEffort.value : '';
});
const modelLabel = computed(() => {
  const id = props.selection.model || currentModel.value;
  if (label.value && !props.desktop && id.startsWith('gpt-')) return 'GPT-' + id.slice(4);
  return modelName(id || (props.newThread ? '桌面默认' : 'Codex'));
});
const effortLabel = computed(() => {
  if (props.selection.thinking) return effortName(props.selection.thinking);
  if (props.selection.model && props.selection.model !== currentModel.value) return '';
  const supported = catalog.value.find(item => item.model === currentModel.value)?.efforts ?? connectionEfforts.value;
  return !loaded.value || supported.includes(inheritedEffort.value) ? effortName(inheritedEffort.value) : '';
});
let optionsRequest: AbortController | undefined;
let disposed = false;
async function readOptions(background = false) {
  if ((!open.value && !background) || !props.connected) return;
  optionsRequest?.abort();
  const controller = new AbortController();
  optionsRequest = controller;
  checking.value = !background || !!(props.routingEnabled || props.selection.channelId || props.recipient);
  if (!background) {
    loading.value = true;
    loaded.value = false;
    error.value = '';
  }
  try {
    const query = new URLSearchParams();
    if (!props.newThread && props.thread?.id) query.set('threadId', props.thread.id);
    if (background) query.set('routing', '1');
    const url = '/api/model-options' + (query.size ? '?' + query : '');
    const data = await request<{ composerModel?: ComposerModel | null; composerPermission?: string; models?: ModelOption[]; recentModels: string[]; efforts: string[]; routing?: Routing }>(url, { signal: controller.signal });
    if (controller.signal.aborted) return;
    composerModel.value = data.composerModel;
    composerPermission.value = data.composerPermission;
    routing.value = data.routing;
    if (props.routingEnabled !== undefined && !!data.routing !== props.routingEnabled) emit('routing', !!data.routing);
    checked.value = true;
    if (uncertain.value && routing.value?.channelId === uncertain.value.id && !currentKey.value && props.hasDraft) emit('recipient', current.value);
    uncertain.value = undefined;
    channel.value = !props.newThread && !canChoose.value ? '' : currentId.value;
    if (background) return;
    recentModels.value = [...new Set([currentModel.value, ...data.recentModels].filter((value): value is string => !!value))];
    catalog.value = data.models ?? [];
    connectionEfforts.value = data.efforts;
    customModel.value = !!model.value && !modelIds.value.includes(model.value);
    loaded.value = true;
  } catch (failure) {
    if (!controller.signal.aborted) {
      if (props.newThread) {
        composerModel.value = undefined;
        composerPermission.value = undefined;
      }
      checked.value = false;
      error.value = (failure as Error).message;
    }
  } finally {
    if (!controller.signal.aborted) { loading.value = false; checking.value = false; }
  }
}
watch(open, value => {
  if (value) {
    if (!props.desktop) presented.value = true;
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
  if (!connected) {
    optionsRequest?.abort();
    composerModel.value = undefined;
    composerPermission.value = undefined;
    checked.value = loading.value = checking.value = false;
    return;
  }
  if (saving.value || (old.length && enabled !== old[0] && checked.value)) return;
  if (props.newThread || enabled || uncertain.value || props.selection.channelId || props.recipient || (old.length && refresh !== old[1])) {
    void readOptions(!open.value);
  }
}, { immediate: true });
onBeforeUnmount(() => { disposed = true; optionsRequest?.abort(); });
const modelIds = computed(() => catalog.value.length ? catalog.value.map(item => item.model) : recentModels.value);
const modelOptions = computed(() => {
  const suffix = props.newThread ? (props.desktop ? '' : '（最近）') : '（当前）';
  return [
    { id: '', name: currentModel.value ? modelName(currentModel.value) + suffix : inheritLabel.value },
    ...modelIds.value.map(id => ({ id, name: modelName(id) + (!suffix && id === currentModel.value ? '（指定）' : '') })),
    { id: '__custom__', name: '输入模型 ID…' },
  ];
});
const effortOptions = computed(() => [
  { id: '', name: currentEffort.value ? effortName(currentEffort.value) + (props.newThread ? '（最近）' : '（当前）') : inheritLabel.value },
  ...efforts.value.map(id => ({ id, name: effortName(id) })),
]);
// 只能定位到桌面实际支持的档位，无法定位时保留继承档。
const sliderEfforts = computed(() => efforts.value.includes(currentEffort.value) ? efforts.value : ['', ...efforts.value]);
const lastStep = computed(() => sliderEfforts.value.length - 1);
const effortIndex = computed({
  get: () => Math.max(0, sliderEfforts.value.indexOf(effort.value || currentEffort.value)),
  set: (index: number) => { effort.value = sliderEfforts.value[index]!; },
});
const effortTitle = computed(() => effortName(effort.value || currentEffort.value) || '默认强度');
const confirmChannel = computed(() => previous.value || channelChanged.value || channelUnavailable.value || legacyDraft.value
  || (props.newThread && channel.value !== currentId.value));
const modelChanged = computed(() => model.value !== (props.selection.model || '') || effort.value !== (props.selection.thinking || '')
  || (customModel.value && !model.value));
const modelChoice = computed({
  get: () => customModel.value ? '__custom__' : model.value,
  set(selected) {
    customModel.value = selected === '__custom__';
    model.value = customModel.value ? '' : selected;
  },
});
watch(model, () => {
  if (loaded.value && effort.value && !efforts.value.includes(effort.value)) effort.value = '';
}, { flush: 'sync' });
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
  if (channelUnavailable.value || routing.value?.conflict || (channelChanged.value && !canChoose.value)) {
    error.value = '渠道不可用，请重新选择';
    return;
  }
  if (props.thread && routing.value && channelChanged.value) {
    if (props.channelLocked) { error.value = lockReason.value; return; }
    saving.value = true;
    try {
      await request(threadUrl(props.thread.id, 'channel'), { method: 'POST',
        body: JSON.stringify({ channelId: channel.value, expectedChannelId: currentId.value,
          ...(currentKey.value ? { expectedChannelKeyId: currentKey.value } : {}) }) });
      if (disposed) return;
      routing.value.channelId = channel.value;
      routing.value.channelKeyId = null;
    } catch (failure) {
      if (disposed) return;
      const { status, message } = failure as Error & { status?: number };
      if (status === 0 || status === 408 || (status && status >= 500)) {
        const requested = chosen.value;
        uncertain.value = requested;
        await readOptions();
        if (uncertain.value || disposed) return;
        if (!requested || routing.value?.channelId !== requested.id || currentKey.value) { error.value = message; return; }
      } else {
        if (status === 409) await readOptions();
        error.value = message;
        return;
      }
    } finally { saving.value = false; }
  }
  if (props.hasDraft) emit('recipient', chosen.value);
  const explicit = channel.value && (channel.value !== routing.value?.defaultId || channel.value === props.selection.channelId || previous.value);
  emit('update:selection', { ...(value ? { model: value } : {}), ...(effort.value ? { thinking: effort.value } : {}),
    ...(props.newThread && explicit && routing.value?.canBindFirst
      ? { channelId: channel.value } : {}) });
  open.value = false;
}
</script>

<template>
  <button v-if="!desktop" type="button" class="model-button" :disabled="!connected || sending" aria-label="模型与思考强度" aria-haspopup="dialog" :aria-expanded="presented" :title="[label, selection.model || currentModel || (newThread ? '桌面默认' : '模型与思考强度')].filter(Boolean).join(' · ')" @click="open = true">
    <span v-if="label" class="channel-name">{{ label }}</span><span v-if="label" aria-hidden="true">·</span>
    <span class="model-name">{{ modelLabel }}</span><span v-if="!label" class="model-effort">{{ effortLabel }}</span><ArrowDown />
  </button>
  <component :is="desktop ? DesktopComposerPopover : NativeSheet" :open="open" :dismissible="!saving"
    v-bind="desktop ? { align: 'end' as const, label: '模型与思考强度' } : { labelledby: 'model-title', panelClass: 'settings-modal' }"
    @open="open = true" @close="open = false" @after-close="presented = false">
    <template #trigger>
      <button type="button" class="model-button" :disabled="!connected || sending" aria-label="模型与思考强度" :title="[label, modelLabel, effortLabel].filter(Boolean).join(' · ')">
        <span v-if="label" class="channel-name">{{ label }}</span><span v-if="label" aria-hidden="true">·</span>
        <span class="model-name">{{ modelLabel }}</span><span v-if="effortLabel" class="model-effort">{{ effortLabel }}</span><ArrowDown />
      </button>
    </template>
    <div v-if="!desktop" class="modal-heading"><h2 id="model-title">模型与思考强度</h2><button class="icon-button" :disabled="saving" aria-label="关闭模型设置" @click="open = false"><Close /></button></div>
    <form class="model-settings-form" :class="{ 'desktop-model-form': desktop }" :aria-busy="loading || saving" :inert="saving" @submit.prevent="save">
      <template v-if="desktop">
        <div class="model-heading">
          <button type="button" aria-label="关闭模型设置" @click="open = false"><X /></button>
          <strong>{{ loading ? '正在读取…' : effortTitle }}</strong>
          <button type="button" :title="newThread ? '恢复桌面默认模型和思考强度' : '沿用当前对话的模型和思考强度'"
            :disabled="fieldsDisabled || !(model || effort || customModel)" @click="modelChoice = ''; effort = ''"><RotateCcw /></button>
        </div>
        <div class="model-choice">
          <label for="chat-model" class="sr-only">模型</label>
          <SettingsSelect id="chat-model" v-model="modelChoice" :options="modelOptions" :disabled="fieldsDisabled" />
        </div>
        <div class="effort-control">
          <div class="effort-slider">
            <div class="effort-track" aria-hidden="true" :style="{ '--progress': lastStep ? effortIndex / lastStep : 0 }">
              <i v-for="(item, index) in sliderEfforts" :key="item" :class="{ filled: index < effortIndex }" />
            </div>
            <input id="chat-effort" v-model.number="effortIndex" type="range" min="0" :max="lastStep" aria-label="思考强度"
              :aria-valuetext="effort || currentEffort ? effortTitle : inheritLabel" :disabled="fieldsDisabled || !lastStep" />
          </div>
          <button type="button" :disabled="fieldsDisabled || !efforts.length" :title="'最高可用强度 · ' + effortName(efforts.at(-1) || '')"
            @click="effortIndex = lastStep"><InfinityIcon /></button>
        </div>
      </template>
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
          <p v-else-if="legacyDraft" class="small">此草稿将按渠道设置自动分配密钥，请确认渠道。</p>
          <p v-else-if="previous && current && previous.id === current.id" class="small">渠道绑定已更新，请确认后继续。</p>
          <p v-else-if="previous && current" class="small">渠道已变更 · {{ previous.name }} → {{ current.name }}
            <button v-if="findChannel(previous.id)" type="button" class="text-button" @click="channel = previous.id">{{ newThread ? '仍用' : '改回' }}{{ previous.name }}</button>
          </p>
        </template>
      </div>
      <p v-if="loaded && !routing?.conflict && (channelUnavailable || (previous && !current))" class="error-text small">原渠道不可用
        <button v-if="newThread" type="button" class="text-button" @click="channel = canChoose ? routing?.defaultId || '' : ''; error = ''">取消指定渠道</button>
      </p>
      <div v-if="!desktop" class="model-settings-field">
        <label for="chat-model">模型</label>
        <select id="chat-model" v-model="modelChoice" :disabled="fieldsDisabled">
          <option v-for="item in modelOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </div>
      <div v-if="customModel" class="model-settings-field">
        <label for="custom-chat-model">模型 ID</label><input id="custom-chat-model" v-model="model" :disabled="fieldsDisabled" required maxlength="150" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </div>
      <div v-if="!desktop" class="model-settings-field">
        <label for="chat-effort">思考强度</label>
        <select id="chat-effort" v-model="effort" :disabled="fieldsDisabled">
          <option v-for="item in effortOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </div>
      <p v-if="loaded && effort && !efforts.includes(effort)" class="error-text small">当前模型不支持所选强度，请重新选择或恢复默认。</p>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="!connected" class="muted small" role="status">连接恢复后可选择模型。</p>
      <button v-if="!loaded && error" type="button" class="primary-button" :disabled="!connected" @click="readOptions()">重新读取选项</button>
      <div v-else-if="!desktop || confirmChannel || modelChanged" class="model-form-actions" :class="{ 'quick-apply': desktop && !confirmChannel }">
        <button v-if="desktop && confirmChannel" class="secondary-button" type="button" @click="open = false">取消</button>
        <button class="primary-button" :disabled="fieldsDisabled || !!routing?.conflict || (channelChanged && channelDisabled)" aria-live="polite">{{ desktop && !confirmChannel ? '完成' : submitLabel }}</button>
      </div>
    </form>
  </component>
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
.desktop-model-form { position: relative; gap: 0; --slider-fill: #0085fa; --slider-text: #075fbd; }
:root[data-theme="dark"] .desktop-model-form { --slider-text: #82bdff; }
.model-heading, .effort-control { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.model-heading strong { color: var(--slider-text); font-size: 18px; font-weight: 600; }
.model-heading button, .effort-control button { display: grid; place-items: center; flex: none; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--muted); }
.model-heading button:hover:enabled, .effort-control button:hover:enabled { background: var(--hover); color: var(--text); }
.model-choice { margin: -4px 32px 0; }
.model-choice :deep(.settings-select) { justify-content: center; gap: 3px; min-height: 26px; padding: 2px 6px; border: 0; background: transparent; color: var(--muted); }
.model-choice :deep(.settings-select:hover) { color: var(--text); background: var(--hover); }
.model-choice :deep(.settings-select svg) { width: 13px; height: 13px; }
.effort-control { margin-top: 10px; }
.effort-control button { width: 36px; height: 36px; border: 1px solid var(--border); }
.effort-control svg { width: 20px; height: 20px; }
.effort-slider { position: relative; flex: 1; min-width: 0; height: 34px; }
.effort-track { position: absolute; inset: 2px 0; display: flex; align-items: center; justify-content: space-between; padding: 0 15px; border-radius: 16px; background: var(--selected); }
.effort-track::before { content: ''; position: absolute; inset: 0 auto 0 0; width: calc(17px + (100% - 34px) * var(--progress)); background: var(--slider-fill); border-radius: 16px 0 0 16px; }
.effort-track i { position: relative; width: 5px; height: 5px; border-radius: 50%; background: var(--muted); opacity: .45; }
.effort-track i.filled { background: white; }
.effort-slider input { appearance: none; position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; background: transparent; cursor: pointer; border-radius: 20px; }
.effort-slider input::-webkit-slider-thumb { appearance: none; width: 34px; height: 34px; border-radius: 50%; border: 1px solid rgb(0 0 0 / .1); background: white; box-shadow: 0 1px 3px rgb(0 0 0 / .1); }
.effort-slider:has(input:disabled) { opacity: .5; }
.desktop-model-form .model-settings-field { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 6px 10px; padding: 10px 0 0; }
.desktop-model-form .model-settings-field input { min-width: 0; min-height: 38px; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border); font-size: 14px; color: var(--text); background: var(--page); }
.desktop-model-form .model-settings-field label { margin: 0; font-size: 14px; font-weight: 500; }
.desktop-model-form .model-settings-field p { grid-column: 2; margin: 0; line-height: 1.6; overflow-wrap: anywhere; }
.desktop-model-form .model-form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.desktop-model-form .model-form-actions button { margin: 0; min-width: 64px; width: auto; min-height: 34px; padding: 6px 12px; border-radius: 9px; font-size: 14px; }
.desktop-model-form .quick-apply { position: absolute; top: 0; right: 36px; margin: 0; }
.desktop-model-form .quick-apply button { min-width: 0; min-height: 32px; padding: 4px 7px; color: var(--slider-text); background: transparent; }
.desktop-model-form .quick-apply button:hover:enabled { background: var(--hover); }
@media (max-width: 500px) {
  .desktop-model-form .model-settings-field { display: flex; align-items: stretch; flex-direction: column; }
}
</style>
