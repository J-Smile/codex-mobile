<script setup lang="ts">
import { computed, nextTick, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowDown, Close } from '@element-plus/icons-vue';
import { Check, Infinity as InfinityIcon, RotateCcw, Search, X } from '@lucide/vue';
import type { DesktopThread, MessageModel } from '../../types';
import { request } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';

const SettingsSelect = defineAsyncComponent(() => import('../../../../../shared/SettingsSelect.vue'));
const DesktopComposerPopover = defineAsyncComponent(() => import('../composer/DesktopComposerPopover.vue'));
const props = defineProps<{ thread: DesktopThread | null; connected: boolean; newThread?: boolean; selection: MessageModel;
  desktop?: boolean; sending?: boolean; refresh?: number }>();
const emit = defineEmits<{ 'update:selection': [value: MessageModel] }>();
const filter = ref('');
const closeButton = ref<HTMLButtonElement>();
const modelForm = ref<HTMLFormElement>();
const modelSearch = ref<HTMLInputElement>();
const modelList = ref<HTMLElement>();
const focusSearch = ref(false);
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
const fieldsDisabled = computed(() => !loaded.value || loading.value || !props.connected);
defineExpose({ composerPermission, review: () => { if (!props.newThread) open.value = true; } });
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
  return modelName(id || (props.newThread ? '桌面默认' : 'Codex'));
});
const effortLabel = computed(() => {
  if (props.selection.thinking) return effortName(props.selection.thinking);
  if (props.selection.model && props.selection.model !== currentModel.value) return '';
  const supported = catalog.value.find(item => item.model === currentModel.value)?.efforts ?? connectionEfforts.value;
  return !loaded.value || supported.includes(inheritedEffort.value) ? effortName(inheritedEffort.value) : '';
});
function openSheet(event: MouseEvent) {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
  open.value = true;
}
const threadId = computed(() => props.newThread ? undefined : props.thread?.id);
let optionsRequest: AbortController | undefined;
function clearCatalog() {
  loaded.value = false;
  catalog.value = [];
  recentModels.value = [];
  connectionEfforts.value = [];
}
async function readOptions(background = false, initialOpen = false) {
  if ((!open.value && !background) || !props.connected) return;
  optionsRequest?.abort();
  if (!background) {
    focusSearch.value = false;
    clearCatalog();
    error.value = '';
  }
  // 已有聊天等编号就绪后再查，不能借用新聊天的默认目录。
  if (!props.newThread && !threadId.value) {
    loading.value = false;
    return;
  }
  const controller = new AbortController();
  optionsRequest = controller;
  if (!background) loading.value = true;
  try {
    const query = new URLSearchParams();
    if (threadId.value) query.set('threadId', threadId.value);
    if (background) query.set('preview', '1');
    const url = '/api/model-options' + (query.size ? '?' + query : '');
    const data = await request<{ composerModel?: ComposerModel | null; composerPermission?: string; models?: ModelOption[]; recentModels: string[]; efforts: string[] }>(url, { signal: controller.signal });
    if (controller.signal.aborted) return;
    composerModel.value = data.composerModel;
    composerPermission.value = data.composerPermission;
    if (background) return;
    recentModels.value = [...new Set([currentModel.value, ...data.recentModels].filter((value): value is string => !!value))];
    catalog.value = data.models ?? [];
    connectionEfforts.value = data.efforts;
    customModel.value = !!model.value && !modelIds.value.includes(model.value);
    loaded.value = true;
    if (initialOpen && !props.desktop && modelIds.value.length >= 31) {
      focusSearch.value = true;
      loading.value = false;
      await nextTick();
      const active = modelSearch.value?.ownerDocument.activeElement;
      if (open.value && !controller.signal.aborted && !filter.value && (!active || active.matches('body, dialog, .native-sheet-handle'))) {
        modelSearch.value?.focus({ preventScroll: true });
      }
    }
  } catch (failure) {
    if (!controller.signal.aborted) {
      if (props.newThread) {
        composerModel.value = undefined;
        composerPermission.value = undefined;
      }
      error.value = (failure as Error).message;
    }
  } finally {
    if (!controller.signal.aborted) { loading.value = false; }
  }
}
watch(open, value => {
  if (value) {
    filter.value = '';
    customModel.value = false;
    if (!props.desktop) presented.value = true;
    model.value = props.selection.model || '';
    effort.value = props.selection.thinking || '';
    void readOptions(false, true);
  } else {
    optionsRequest?.abort();
    loading.value = false;
  }
});
watch([() => props.connected, () => props.refresh, threadId], ([connected, , id], old) => {
  if (!connected) {
    if (modelForm.value?.matches(':focus-within')) closeButton.value?.focus();
    optionsRequest?.abort();
    composerModel.value = undefined;
    composerPermission.value = undefined;
    clearCatalog();
    loading.value = false;
  } else if (open.value) {
    if (!old[0] || id !== old[2]) void readOptions();
  } else if (props.newThread) void readOptions(true);
}, { immediate: true });
onBeforeUnmount(() => { optionsRequest?.abort(); });
const modelIds = computed(() => catalog.value.length ? [...new Set(catalog.value.map(item => item.model))] : recentModels.value);
// 320px 窄屏下原生选择框的文字区约 228px，长 ID 复用可换行列表。
const useModelList = computed(() => loaded.value && (modelIds.value.length >= 11
  || currentModel.value.length > 28 || modelIds.value.some(id => id.length > 28)));
const modelOptions = computed<{ id: string; name: string; label?: string; detail?: string }[]>(() => {
  const current = modelName(currentModel.value);
  const suffix = props.newThread ? '（最近使用）' : '（当前对话）';
  // 读取期间和失败时只回显已有选择，保留草稿，避免空白下拉框。
  const visibleIds = !loaded.value && model.value ? [model.value] : modelIds.value;
  return [
    { id: '', name: current ? current + suffix : inheritLabel.value, label: inheritLabel.value,
      detail: current && (props.newThread ? '最近使用 ' + current : current) },
    ...visibleIds.map(id => {
      if (id === currentModel.value) return { id, name: current + '（本轮指定）', label: current, detail: '本轮指定' };
      return { id, name: modelName(id) };
    }),
    { id: '__custom__', name: '输入模型 ID…' },
  ];
});
const filteredModels = computed(() => {
  const query = filter.value.trim().toLowerCase();
  return query ? modelOptions.value.filter(item => item.id && item.id !== '__custom__'
    && (item.name.toLowerCase().includes(query) || item.id.toLowerCase().includes(query))) : modelOptions.value;
});
const effortOptions = computed(() => [
  { id: '', name: currentEffort.value ? effortName(currentEffort.value) + (props.newThread ? '（最近）' : '（当前）') : inheritLabel.value },
  ...(!loaded.value && effort.value ? [effort.value] : efforts.value).map(id => ({ id, name: effortName(id) })),
]);
// 只能定位到桌面实际支持的档位，无法定位时保留继承档。
const sliderEfforts = computed(() => efforts.value.includes(currentEffort.value) ? efforts.value : ['', ...efforts.value]);
const lastStep = computed(() => sliderEfforts.value.length - 1);
const effortIndex = computed({
  get: () => Math.max(0, sliderEfforts.value.indexOf(effort.value || currentEffort.value)),
  set: (index: number) => { effort.value = sliderEfforts.value[index]!; },
});
const effortTitle = computed(() => effortName(effort.value || currentEffort.value) || '默认强度');
const modelChanged = computed(() => model.value !== (props.selection.model || '') || effort.value !== (props.selection.thinking || '')
  || (customModel.value && !model.value));
const modelChoice = computed({
  get: () => customModel.value ? '__custom__' : model.value,
  set(selected) {
    customModel.value = selected === '__custom__';
    model.value = customModel.value ? '' : selected;
  },
});
watch([modelList, filter], ([list, keyword], _, cleanup) => {
  if (!list) return;
  // 选项可能先于底部面板返回，等 dialog 打开后再量列表。
  const frame = requestAnimationFrame(() => {
    const choice = !keyword && list.querySelector<HTMLElement>('[aria-pressed=true]');
    list.scrollTop = choice ? Math.max(0, choice.offsetTop - list.clientHeight / 2 + choice.offsetHeight / 2) : 0;
  });
  cleanup(() => cancelAnimationFrame(frame));
}, { flush: 'post' });
watch(model, () => {
  if (loaded.value && effort.value && !efforts.value.includes(effort.value)) effort.value = '';
}, { flush: 'sync' });
function save() {
  if (fieldsDisabled.value) return;
  const value = model.value.trim();
  if ((customModel.value || value) && !/^[a-zA-Z0-9_.:/-]{1,150}$/.test(value)) {
    error.value = '请输入有效的模型 ID。';
    return;
  }
  if (effort.value && !efforts.value.includes(effort.value)) {
    error.value = '请选择当前桌面支持的思考强度。';
    return;
  }
  emit('update:selection', { ...(value ? { model: value } : {}), ...(effort.value ? { thinking: effort.value } : {}) });
  open.value = false;
}
</script>

<template>
  <span v-if="newThread" class="model-button" role="status" :title="[modelLabel, effortLabel].filter(Boolean).join(' · ')">
    <span class="model-name">{{ modelLabel }}</span><span v-if="effortLabel" class="model-effort">{{ effortLabel }}</span>
  </span>
  <button v-else-if="!desktop" type="button" class="model-button" :disabled="!connected || sending" aria-label="模型与思考强度" aria-haspopup="dialog" :aria-expanded="presented" :title="selection.model || currentModel || (newThread ? '桌面默认' : '模型与思考强度')"
    @click="openSheet">
    <span class="model-name">{{ modelLabel }}</span><span v-if="effortLabel" class="model-effort">{{ effortLabel }}</span><ArrowDown />
  </button>
  <component v-if="!newThread" :is="desktop ? DesktopComposerPopover : NativeSheet" :open="open"
    v-bind="desktop ? { align: 'end' as const, label: '模型与思考强度' } : { labelledby: 'model-title', panelClass: 'settings-modal' }"
    @open="open = true" @close="open = false" @after-close="presented = false">
    <template #trigger>
      <button type="button" class="model-button" :disabled="!connected || sending" aria-label="模型与思考强度" :title="[modelLabel, effortLabel].filter(Boolean).join(' · ')">
        <span class="model-name">{{ modelLabel }}</span><span v-if="effortLabel" class="model-effort">{{ effortLabel }}</span><ArrowDown />
      </button>
    </template>
    <div v-if="!desktop" class="modal-heading"><h2 id="model-title">模型与思考强度</h2><button ref="closeButton" class="icon-button" aria-label="关闭模型设置" @click="open = false"><Close /></button></div>
    <form ref="modelForm" class="model-settings-form" :class="{ 'desktop-model-form': desktop }" :aria-busy="loading" @submit.prevent="save">
      <template v-if="desktop">
        <div class="model-heading">
          <button ref="closeButton" type="button" aria-label="关闭模型设置" @click="open = false"><X /></button>
          <strong>{{ loading ? '正在读取…' : effortTitle }}</strong>
          <button type="button" :title="newThread ? '恢复桌面默认模型和思考强度' : '沿用当前对话的模型和思考强度'"
            :disabled="fieldsDisabled || !(model || effort || customModel)" @click="closeButton?.focus(); modelChoice = ''; effort = ''"><RotateCcw /></button>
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
      <div v-if="!desktop" class="model-settings-field">
        <template v-if="useModelList">
          <label class="model-search">
            <span class="sr-only">模型</span>
            <Search aria-hidden="true" />
            <input id="chat-model" ref="modelSearch" :autofocus="focusSearch" v-model="filter" type="search" autocomplete="off" placeholder="搜索模型名称或 ID" :disabled="fieldsDisabled" @keydown.enter="!$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" />
          </label>
          <div ref="modelList" class="model-list" role="group" aria-label="可用模型">
            <button v-for="item in filteredModels" :key="item.id" type="button" :aria-pressed="modelChoice === item.id" :disabled="fieldsDisabled" @click="modelChoice = item.id; filter = ''">
              <span>{{ item.label || item.name }}<small v-if="item.detail">{{ item.detail }}</small></span>
              <Check v-if="modelChoice === item.id" aria-hidden="true" />
            </button>
            <p v-if="!filteredModels.length" class="muted small">没有匹配的模型，清空搜索后可手填 ID。</p>
          </div>
        </template>
        <template v-else>
          <label for="chat-model">模型</label>
          <div class="model-select">
            <select id="chat-model" v-model="modelChoice" :disabled="fieldsDisabled">
              <option v-for="item in modelOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
            </select>
            <ArrowDown aria-hidden="true" />
          </div>
        </template>
      </div>
      <div v-if="customModel" class="model-settings-field">
        <label for="custom-chat-model">模型 ID</label><input id="custom-chat-model" v-model="model" :disabled="fieldsDisabled" required maxlength="150" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </div>
      <div v-if="!desktop" class="model-settings-field">
        <label for="chat-effort">思考强度</label>
        <div class="model-select">
          <select id="chat-effort" v-model="effort" :disabled="fieldsDisabled">
            <option v-for="item in effortOptions" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
          <ArrowDown aria-hidden="true" />
        </div>
      </div>
      <p v-if="loaded" class="model-source">{{ model || effort ? '本轮指定' : newThread ? currentModel ? '最近使用 · 发送时沿用桌面默认' : '沿用桌面默认' : '沿用当前对话' }}<span v-if="efforts.length"> · 最高可用 {{ effortName(efforts.at(-1)!) }}</span></p>
      <p v-if="loaded && effort && !efforts.includes(effort)" class="error-text small">当前模型不支持所选强度，请重新选择或恢复默认。</p>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="!connected" class="muted small" role="status">连接恢复后可选择模型。</p>
      <button v-if="!loaded && error" type="button" class="primary-button" :disabled="!connected" @click="closeButton?.focus(); readOptions()">重新读取选项</button>
      <div v-else-if="!desktop || modelChanged" class="model-form-actions" :class="{ 'quick-apply': desktop }">
        <button class="primary-button" :disabled="fieldsDisabled" aria-live="polite">{{ desktop ? '完成' : loading ? '正在读取选项…' : '用于下次发送' }}</button>
      </div>
    </form>
  </component>
</template>

<style scoped>
.model-source { margin: 5px 0 0; color: var(--muted); font-size: 12px; text-align: center; }
.model-settings-field .model-search { display: flex; align-items: center; gap: 8px; margin: 0; padding-inline: 12px; font-weight: 400; color: var(--muted); background: var(--panel); border-radius: 13px; }
.model-search input[type=search] { border: 0; min-height: 44px; min-width: 0; padding: 0; background: transparent; outline-offset: 0; }
.model-list { position: relative; height: min(30dvh, 248px); overflow: auto; overscroll-behavior: contain; margin-top: 10px; background: var(--page); border-radius: 16px; padding: 4px 0; }
.model-list p { padding-inline: 14px; }
.model-list button { width: 100%; min-height: 48px; background: transparent; border: 0; padding: 8px 14px; outline-offset: -3px; display: flex; align-items: center; justify-content: space-between; gap: 12px; text-align: left; font-size: 16px; color: var(--text); overflow-wrap: anywhere; }
.model-list button + button { border-top: 1px solid var(--border); }
.model-list button[aria-pressed=true] { font-weight: 550; }
.model-list small { margin-left: 8px; color: var(--muted); font-size: 13px; font-weight: 400; }
.model-list svg { flex: none; width: 18px; height: 18px; color: var(--sd-link, #3478e5); stroke-width: 2.5; }
.model-select { position: relative; }
.model-select select { appearance: none; background: var(--page); border: 0; padding-inline: 14px 44px; border-radius: 14px; text-overflow: ellipsis; }
.model-select svg { position: absolute; top: 50%; right: 16px; transform: translateY(-50%); width: 15px; color: var(--muted); pointer-events: none; }
.model-settings-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.model-settings-field label { margin: 0 0 6px; font-weight: 600; }
.model-settings-field p { margin: 6px 0 0; }
.model-form-actions .primary-button { margin-top: 4px; overflow-wrap: anywhere; }
/* 浮层的作用域标记在 Reka 定位层，尺寸和底色限定在本表单。 */
.desktop-model-form {
  position: relative; gap: 0; --slider-fill: #0085fa; --slider-text: #075fbd;
  width: min(320px, 100vw - 24px); max-height: var(--reka-popover-content-available-height);
  overflow: auto; overscroll-behavior: contain; padding: 11px 14px; border: 1px solid var(--border); border-radius: 16px;
  background: var(--page); box-shadow: var(--sheet-shadow);
}
:root[data-theme="dark"] .desktop-model-form { --slider-text: #82bdff; }
.model-heading, .effort-control { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.model-heading strong { color: var(--slider-text); font-size: 18px; font-weight: 600; }
.model-heading button, .effort-control button { display: grid; place-items: center; flex: none; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--muted); }
.model-heading button:hover:enabled, .effort-control button:hover:enabled { background: var(--hover); color: var(--text); }
.model-choice { margin: 0 32px; }
.model-choice :deep(.settings-options) {
  width: min(290px, var(--reka-select-content-available-width)); max-height: min(320px, var(--reka-select-content-available-height));
  padding: 3px; border: 1px solid var(--border); border-radius: 10px; background: var(--page); box-shadow: var(--sheet-shadow);
}
.model-choice :deep(.settings-options [role="option"] > span:first-child) { white-space: normal; overflow-wrap: anywhere; }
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
.desktop-model-form .quick-apply { position: absolute; top: 11px; right: 50px; margin: 0; }
.desktop-model-form .quick-apply button { min-width: 0; min-height: 32px; padding: 4px 7px; color: var(--slider-text); background: transparent; }
.desktop-model-form .quick-apply button:hover:enabled { background: var(--hover); }
@media (pointer: coarse) {
  .model-heading button, .effort-control button, .desktop-model-form .quick-apply button { min-width: 44px; min-height: 44px; }
  .model-choice :deep(.settings-select), .desktop-model-form .model-settings-field input { min-height: 44px; }
  .desktop-model-form .quick-apply { right: 62px; }
  .effort-slider { height: 44px; }
  .effort-track { inset-block: 7px; }
}
@media (max-height: 500px) {
  .model-settings-form:not(.desktop-model-form) { gap: 8px; }
  .model-settings-form .model-source, .model-form-actions .primary-button { margin-top: 0; }
}
@media (max-width: 500px) {
  .desktop-model-form .model-settings-field { display: flex; align-items: stretch; flex-direction: column; }
}
</style>
