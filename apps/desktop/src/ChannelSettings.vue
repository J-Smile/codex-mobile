<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { ArrowLeft, Download, Ellipsis, Monitor, Plus, RefreshCw } from '@lucide/vue';
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot, DropdownMenuTrigger, SwitchRoot, SwitchThumb } from 'reka-ui';
import { request } from './api';

type KeyInfo = { id: string; name: string; bound: number; pending?: boolean };
type KeyDraft = KeyInfo & { row: string; key: string; remove: boolean };
type Channel = KeyInfo & { base: string; needsKey: boolean; keys: KeyInfo[]; defaultKeyId: string; roundRobin: boolean };
type ImportEntry = { id: string; name: string; base: string };
type Candidate = ImportEntry & { reason: string | null };
type ImportGroup = { name: string; base: string; targetId: string | null; entries: ImportEntry[];
  merge: Pick<ImportEntry, 'id' | 'name'>[]; retain: Pick<ImportEntry, 'id' | 'name'>[] };
type Catalog = { enabled: boolean; channels: Channel[]; defaultId: string; received: boolean; conflict: boolean; restart: boolean; provider?: string };
type Linked = { id: string; title: string; project: string; archived: boolean; active: boolean | null };
const props = defineProps<{ computer?: string; returnTo?: string }>();
const emit = defineEmits<{ openThread: [thread: string, channel: string]; back: [] }>();
const catalog = ref<Catalog>();
const editing = ref<Omit<Channel, 'keys'> & { keys: KeyDraft[] }>();
const candidates = ref<Candidate[]>();
const checked = ref<Candidate[]>([]);
const importPlan = ref<ImportGroup[]>();
const available = computed(() => candidates.value?.filter(row => !row.reason) ?? []);
const importButton = ref<HTMLButtonElement>();
const selectAll = ref<HTMLInputElement>();
const typedName = ref(false);
const busy = ref(false);
const error = ref('');
const confirmAction = ref('');
const linked = ref<Channel>();
const listing = computed(() => !!catalog.value && !editing.value && !linked.value && !candidates.value);
const threads = ref<Linked[]>([]);
const switchLabel = ref<HTMLLabelElement>();
const nameField = ref<HTMLInputElement>();
const actionButton = ref<HTMLButtonElement>();
const selected = computed(() => catalog.value?.channels.find(item => item.id === catalog.value?.defaultId));
const count = computed(() => catalog.value?.channels.reduce((n, item) => n + item.bound, 0) ?? 0);
const stage = computed(() => catalog.value?.conflict ? '配置已变更' : catalog.value?.restart ? '待重启'
  : !catalog.value?.enabled ? '' : catalog.value.received ? '已接入' : '待接入');
const original = computed(() => catalog.value?.channels.find(item => item.id === editing.value?.id));
const addressChanged = computed(() => original.value && original.value.base !== editing.value?.base.replace(/\/+$/, ''));
const activeKeys = computed(() => editing.value?.keys.filter(key => !key.remove) ?? []);
const readyKeys = computed(() => activeKeys.value.filter(key => !!key.key.trim() || (!!key.id && !key.pending && !addressChanged.value)));
const defaultKey = computed(() => readyKeys.value.find(key => key.row === editing.value?.defaultKeyId) ?? readyKeys.value[0]);
const duplicateKeys = computed(() => {
  const names = activeKeys.value.map(key => key.name.trim());
  return new Set(names).size !== names.length;
});
const invalidKeys = computed(() => !defaultKey.value || duplicateKeys.value || activeKeys.value.some(item =>
  !item.name.trim() || (requiresKey(item) && !item.key.trim())));
const otherDefault = computed(() => catalog.value?.channels.some(item => !item.needsKey && item.id !== catalog.value?.defaultId));
const duplicate = computed(() => catalog.value?.channels.some(item => item.id !== editing.value?.id && item.name === editing.value?.name.trim()));
const baseError = computed(() => {
  const base = editing.value?.base;
  if (!base) return '';
  try {
    const url = new URL(base);
    if (/\/responses\/*$/i.test(url.pathname)) return '请填写基础地址';
    if (url.username || url.password || /[?#\s]/.test(base) || !base.includes('://')) return '地址不能包含凭据、参数或空格';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return '';
    return '仅本机地址可用 HTTP';
  } catch { return '请输入有效地址'; }
});

function suggestName() {
  const item = editing.value;
  if (!item || item.id || typedName.value) return;
  item.name = !item.base || baseError.value ? '' : new URL(item.base).hostname.slice(0, 64);
}
function closeImport() {
  candidates.value = undefined;
  checked.value = [];
  importPlan.value = undefined;
  void nextTick(() => importButton.value?.focus());
}
function editImportSelection() {
  importPlan.value = undefined;
  error.value = '';
  void nextTick(() => selectAll.value?.focus());
}
function requiresKey(item: KeyDraft) {
  return !item.pending && (!item.id || !!addressChanged.value);
}
function cancel() {
  if (busy.value) return;
  if (candidates.value) closeImport();
  editing.value = undefined;
  confirmAction.value = '';
  error.value = '';
  linked.value = undefined;
  threads.value = [];
  emit('back');
}
function edit(channel?: Channel) {
  cancel();
  typedName.value = false;
  editing.value = channel
    ? { ...channel, keys: channel.keys.map(key => ({ ...key, row: key.id, key: '', remove: false })) }
    : { id: '', name: '', base: '', bound: 0, needsKey: true, keys: [], defaultKeyId: '', roundRobin: false };
  if (!editing.value.keys.length) addKey();
  void nextTick(() => nameField.value?.focus());
}
function addKey() {
  const draft = editing.value;
  if (!draft) return;
  let number = draft.keys.length + 1;
  while (draft.keys.some(key => key.name.trim() === 'Key ' + number)) number++;
  const row = crypto.randomUUID();
  draft.keys.push({ id: '', row, name: 'Key ' + number, key: '', bound: 0, remove: false });
  if (!draft.defaultKeyId) draft.defaultKeyId = row;
}
function removeKey(item: KeyDraft) {
  const draft = editing.value;
  if (!draft || item.bound || activeKeys.value.length < 2) return;
  if (item.id) {
    item.remove = true;
    item.key = '';
  } else {
    draft.keys.splice(draft.keys.indexOf(item), 1);
  }
  if (draft.defaultKeyId === item.row) draft.defaultKeyId = readyKeys.value[0]?.row ?? '';
}
function confirm(action: string) {
  error.value = '';
  confirmAction.value = action;
  void nextTick(() => actionButton.value?.focus());
}
async function showThreads(item: Channel) {
  if (busy.value) return;
  cancel();
  busy.value = true;
  try {
    threads.value = await request<Linked[]>('channels', { change: { action: 'threads', id: item.id } });
    linked.value = item;
  } catch (failure) { error.value = (failure as Error).message; }
  finally { busy.value = false; }
}
async function change(action: string, id?: string) {
  if (busy.value || (action === 'import' && !importPlan.value) || (action === 'save' && (baseError.value || duplicate.value || invalidKeys.value))) return;
  busy.value = true;
  error.value = '';
  try {
    if (action === 'preview') {
      candidates.value = await request<Candidate[]>('channels', { change: { action: 'ccSwitch' } });
      checked.value = [];
      importPlan.value = undefined;
      void nextTick(() => (available.value.length ? selectAll : actionButton).value?.focus());
      return;
    }
    const selected = checked.value.map(({ id, name, base }) => ({ id, name, base }));
    if (action === 'plan') {
      importPlan.value = await request<ImportGroup[]>('channels', { change: { action: 'ccSwitch', selected } });
      void nextTick(() => actionButton.value?.focus());
      return;
    }
    const change = action === 'save' && editing.value
      ? { action, id: editing.value.id, name: editing.value.name, base: editing.value.base, roundRobin: editing.value.roundRobin,
        keys: editing.value.keys.map(({ id, row, name, key, remove }) => remove ? { id, remove } :
          { id, name, key, default: row === defaultKey.value?.row }) }
      : action === 'import' ? { action: 'ccSwitch', selected, confirmation: importPlan.value }
      : { action, id };
    catalog.value = await request<Catalog>('channels', { change });
    if (action === 'import') closeImport();
    editing.value = undefined;
  } catch (failure) {
    error.value = (failure as Error).message || '读取渠道失败';
    if (action === 'enable' || action === 'disable') {
      void nextTick(() => switchLabel.value?.control?.focus());
    }
  } finally {
    confirmAction.value = '';
    busy.value = false;
  }
}
function refresh() {
  if (!editing.value && !confirmAction.value && !linked.value && !candidates.value) void change('list');
}
function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (editing.value || confirmAction.value || linked.value || candidates.value) {
    event.preventDefault();
    cancel();
  }
}
onMounted(async () => {
  window.addEventListener('keydown', escape, true);
  window.addEventListener('focus', refresh);
  await change('list');
  const previous = catalog.value?.channels.find(item => item.id === props.returnTo);
  if (previous) await showThreads(previous);
});
onBeforeUnmount(() => {
  editing.value = undefined;
  window.removeEventListener('keydown', escape, true);
  window.removeEventListener('focus', refresh);
});
</script>

<template>
  <header class="settings-heading channel-heading">
    <div>
      <h2 id="channels-title">{{ candidates ? '从 CC Switch 导入' : editing ? editing.id ? '编辑渠道' : '添加渠道' : linked ? '关联对话' : '渠道' }}</h2>
      <p><Monitor aria-hidden="true" />本机<span v-if="computer"> · {{ computer }}</span></p>
    </div>
    <div v-if="listing" class="channel-actions">
      <button ref="importButton" class="secondary-button add-channel" :disabled="busy || !!confirmAction" @click="change('preview')"><Download />从 CC Switch 导入</button>
      <button class="primary-button add-channel" :disabled="busy || !!confirmAction" @click="edit()"><Plus />添加渠道</button>
    </div>
  </header>
  <p v-if="!catalog && busy" role="status">正在读取渠道…</p>
  <fieldset v-if="catalog" class="channel-list" :disabled="busy">
    <template v-if="importPlan">
      <p class="hint import-hint">确认后只在这台电脑读取并保存所选条目的可用 API Key。缺少 Key 的条目会保留名称，供稍后填写。已有密钥和聊天绑定会保留。</p>
      <ul class="channel-group import-list import-summary" aria-label="导入结果预览">
        <li v-for="group in importPlan" :key="group.base">
          <strong>{{ group.targetId ? '添加到「' + group.name + '」' : '新建「' + group.name + '」' }}</strong>
          <span class="hint">{{ group.base }}</span>
          <span class="hint">所选条目 · {{ group.entries.map(entry => entry.name).join('、') }}</span>
          <span v-if="group.merge.length" class="hint">合并后移除空渠道 · {{ group.merge.map(entry => entry.name).join('、') }}</span>
          <span v-if="group.retain.length" class="hint">保留独立渠道 · {{ group.retain.map(entry => entry.name).join('、') }}。已导入的 Key 留在原渠道，待填项也在原处补齐。</span>
        </li>
      </ul>
      <div class="form-actions">
        <button ref="actionButton" type="button" class="secondary-button" @click="editImportSelection">返回选择</button>
        <button type="button" class="primary-button" @click="change('import')">确认导入</button>
      </div>
    </template>
    <template v-else-if="candidates">
      <div class="import-toolbar">
        <label class="import-choice">
          <input ref="selectAll" type="checkbox" :disabled="!available.length"
            :checked="!!available.length && checked.length === available.length"
            :indeterminate="checked.length > 0 && checked.length < available.length"
            @change="checked = checked.length === available.length ? [] : [...available]" />
          全选可导入渠道
        </label>
        <button type="button" class="quiet-button" title="刷新渠道" aria-label="刷新渠道" @click="change('preview')"><RefreshCw /></button>
      </div>
      <p v-if="!candidates.length" class="hint" role="status">CC Switch 中没有 Codex 渠道</p>
      <div v-else class="channel-group import-list">
        <label v-for="row in candidates" :key="row.id" class="import-choice">
          <input v-model="checked" type="checkbox" :value="row" :disabled="!!row.reason" />
          <span class="channel-label">
            <strong>{{ row.name || '未命名渠道' }}</strong>
            <span v-if="row.base" class="hint" :title="row.base">{{ row.base }}</span>
            <span v-if="row.reason" class="hint">{{ row.reason }}</span>
          </span>
        </label>
      </div>
      <p v-if="available.length" class="hint import-hint">同一接口地址的所选条目归入一个渠道，条目名称用来区分 API Key。确认后，可用的 Key 会一并存入本机。</p>
      <div class="form-actions">
        <button ref="actionButton" type="button" class="secondary-button" @click="cancel">取消</button>
        <button type="button" class="primary-button" :disabled="!checked.length" @click="change('plan')">核对导入（{{ checked.length }}）</button>
      </div>
    </template>
    <template v-else-if="linked">
      <button type="button" class="quiet-button channel-back" @click="cancel"><ArrowLeft />{{ linked.name }} · {{ linked.bound }} 个对话</button>
      <button v-for="thread in threads" :key="thread.id" class="channel-row linked-thread" type="button"
        @click="emit('openThread', thread.id, linked.id)">
        <span class="channel-label"><strong>{{ thread.title || '未命名对话' }}</strong><span class="hint">{{ thread.project || '其他' }}</span></span>
        <span class="channel-status">{{ thread.archived ? '已归档' : thread.active === null ? '状态待核对' : thread.active ? '进行中' : '' }}</span>
      </button>
      <p v-if="threads.length < linked.bound" class="hint">另有 {{ linked.bound - threads.length }} 个对话暂时无法打开</p>
    </template>
    <form v-else-if="editing" @submit.prevent="change('save')">
      <div class="settings-field"><label for="channel-name">名称</label><div>
        <input id="channel-name" ref="nameField" v-model="editing.name" maxlength="64" required :aria-invalid="duplicate" @input="typedName = true" />
        <p v-if="duplicate" class="hint error-text" role="alert">名称已使用</p>
      </div></div>
      <div class="settings-field"><label for="channel-base">接口地址</label><div>
        <input id="channel-base" v-model.trim="editing.base" type="url" required placeholder="https://api.example.com/v1"
          :readonly="!!editing.bound" :aria-invalid="!!baseError" spellcheck="false" @input="suggestName" />
        <p v-if="baseError" class="hint error-text" role="alert">{{ baseError }}</p>
        <button v-if="editing.bound" type="button" class="inline-link" @click="edit()">添加新渠道</button>
      </div></div>
      <div v-if="activeKeys.length > 1" class="settings-field"><span>新聊天自动分配</span><div>
        <div class="key-modes">
          <label><input v-model="editing.roundRobin" type="radio" name="key-mode" :value="false" />使用默认 Key</label>
          <label><input v-model="editing.roundRobin" type="radio" name="key-mode" :value="true" />按顺序轮换</label>
        </div>
        <p class="hint">每条聊天固定使用分到的 Key，也可以在聊天里单独指定。</p>
      </div></div>
      <div class="settings-field key-field"><span>API Key</span><div>
        <div v-for="(item, index) in editing.keys" :key="item.row" class="key-row">
          <template v-if="item.remove">
            <span class="hint">保存后移除「{{ item.name }}」</span>
            <button type="button" class="inline-link" @click="item.remove = false">撤销移除</button>
          </template>
          <template v-else>
            <input v-model="item.name" class="key-name" :aria-label="'Key 名称 ' + (index + 1)" maxlength="40" required autocomplete="off" />
            <div class="key-actions">
              <span v-if="item.bound" class="hint">{{ item.bound }} 个对话</span>
              <template v-if="activeKeys.length > 1">
                <span v-if="item.row === defaultKey?.row" class="default-mark">默认</span>
                <button v-else-if="readyKeys.includes(item)" type="button" class="inline-link" :aria-label="'设为默认 ' + item.name" @click="editing.defaultKeyId = item.row">设为默认</button>
                <button v-if="!item.bound" type="button" class="inline-link" :aria-label="'移除 ' + item.name" @click="removeKey(item)">移除</button>
              </template>
            </div>
            <input :id="index === 0 ? 'channel-key' : 'channel-key-' + index" v-model="item.key" class="key-value" type="password"
              :aria-label="'API Key ' + (index + 1)" autocomplete="new-password" :required="requiresKey(item)"
              :placeholder="item.pending || requiresKey(item) ? '填写 API Key' : '留空保留原密钥'" />
            <p v-if="item.bound && item.key.trim()" class="hint">将更新 {{ item.bound }} 个对话使用的密钥</p>
          </template>
        </div>
        <p v-if="duplicateKeys" class="hint error-text" role="alert">请为每把 Key 使用不同名称</p>
        <p v-if="addressChanged" class="hint">更改地址后，请重新填写所有保留的 Key。</p>
        <button type="button" class="inline-link add-key" @click="addKey"><Plus />添加 Key</button>
      </div></div>
      <div class="form-actions">
        <button type="button" class="secondary-button" @click="cancel">取消</button>
        <button class="primary-button" type="submit" :disabled="!!duplicate || !!baseError || !editing.name.trim() || invalidKeys">保存</button>
      </div>
    </form>
    <template v-else>
      <div class="startup-row">
        <label ref="switchLabel" for="channel-switch">启用转发</label>
        <span v-if="stage" class="channel-status" role="status" :class="{ 'error-text': catalog.conflict }">{{ stage }}</span>
        <button v-if="catalog.conflict" class="inline-link" @click="refresh">重新检查</button>
        <button v-else-if="catalog.restart || (catalog.enabled && !catalog.received)" class="quiet-button" aria-label="刷新接入状态" @click="refresh"><RefreshCw /></button>
        <SwitchRoot id="channel-switch" class="channel-switch" :model-value="catalog.enabled" :disabled="busy || !catalog.defaultId || !!confirmAction || catalog.conflict"
          :aria-describedby="error ? 'channel-notice' : undefined"
          @update:model-value="confirm($event ? 'enable' : 'disable')"><SwitchThumb class="channel-thumb" /></SwitchRoot>
      </div>
      <p v-if="error" id="channel-notice" role="alert" class="error-text notice">{{ error }}</p>
      <div v-if="confirmAction === 'enable' || confirmAction === 'disable'" class="channel-confirm">
        <strong>{{ catalog.enabled ? '关闭转发？' : '在' + (computer || '本机') + '启用转发？' }}</strong>
        <p v-if="catalog.enabled">重启 Codex 后恢复原供应商设置。保留渠道和对话选择。</p>
        <template v-else>
          <p>当前接入 · {{ catalog.provider || 'Codex 默认' }}　默认渠道 · {{ selected?.name }}</p>
          <p v-if="count">保留 {{ count }} 个对话原有渠道</p>
          <p>将修改本机接入设置。重启 Codex 后生效，使用期间请保持 Mobile 服务运行。</p>
        </template>
        <button ref="actionButton" class="secondary-button" @click="cancel">取消</button>
        <button class="primary-button" @click="change(confirmAction)">{{ catalog.enabled ? '关闭转发' : '启用转发' }}</button>
      </div>
      <div v-if="catalog.channels.length" class="channel-group">
        <div v-for="(item, index) in catalog.channels" :key="item.id" class="channel-row">
          <span class="channel-icon" aria-hidden="true" :data-tint="index % 3">{{ Array.from(item.name)[0]?.toUpperCase() }}</span>
          <button type="button" class="channel-label" :aria-label="'编辑 ' + item.name" :disabled="!!confirmAction" @click="edit(item)">
            <strong>{{ item.name }}</strong><span v-if="item.id === catalog.defaultId" class="default-mark">默认</span>
            <span v-if="item.keys.some(key => key.pending) && !item.needsKey" class="key-count">部分 Key 待填写</span>
            <span v-else-if="item.keys.length > 1 && !item.needsKey" class="key-count">{{ item.keys.length }} 把 Key · {{ item.roundRobin ? '轮换' : '固定默认' }}</span>
            <span class="hint" :title="item.base">{{ item.base }}</span>
          </button>
          <button v-if="item.needsKey" class="channel-status inline-link" :disabled="!!confirmAction" @click="edit(item)">填写 API Key</button>
          <button v-else-if="item.bound" class="channel-status inline-link" :disabled="!!confirmAction" @click="showThreads(item)">{{ item.bound }} 个对话</button>
          <span v-else class="channel-status">0 个对话</span>
          <DropdownMenuRoot>
            <DropdownMenuTrigger class="quiet-button" :aria-label="item.name + '的更多操作'" :disabled="busy || !!confirmAction"><Ellipsis /></DropdownMenuTrigger>
            <DropdownMenuContent class="channel-menu" align="end" :side-offset="4" :collision-padding="10">
              <DropdownMenuItem v-if="!item.needsKey && item.id !== catalog.defaultId" @select="change('default', item.id)">设为默认</DropdownMenuItem>
              <DropdownMenuItem @select="edit(item)">编辑</DropdownMenuItem>
              <DropdownMenuItem class="error-text" @select="confirm(item.id)">删除</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenuRoot>
          <div v-if="confirmAction === item.id" class="channel-confirm">
            <p v-if="item.bound">{{ item.bound }} 个对话仍在使用「{{ item.name }}」</p>
            <p v-else-if="catalog.defaultId === item.id && otherDefault">请先设置其他默认渠道</p>
            <p v-else-if="catalog.defaultId === item.id && (catalog.enabled || catalog.restart)">请先关闭转发并重启 Codex</p>
            <p v-else>删除「{{ item.name }}」和已保存的密钥？</p>
            <button class="secondary-button" @click="cancel">取消</button>
            <button v-if="item.bound" class="primary-button" @click="showThreads(item)">查看关联对话</button>
            <button v-else-if="catalog.defaultId !== item.id || (!otherDefault && !catalog.enabled && !catalog.restart)" class="primary-button" @click="change('delete', item.id)">确认删除</button>
          </div>
        </div>
      </div>
    </template>
  </fieldset>
  <p v-if="error && !listing" role="alert" class="error-text notice">{{ error }} <button v-if="!catalog" type="button" class="secondary-button" @click="change('list')">重试</button></p>
</template>

<style scoped>
.channel-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
.channel-actions, .import-toolbar, .import-choice { display: flex; align-items: center; gap: 10px; }
.channel-actions { flex-wrap: wrap; }
.channel-actions .primary-button { margin-left: 0; }
.import-toolbar { justify-content: space-between; padding: 8px 0; }
.import-toolbar button { display: grid; place-items: center; width: 36px; height: 36px; }
.import-choice { min-height: 40px; font-size: 14px; cursor: pointer; }
.import-choice:has(:disabled) { color: var(--muted); cursor: default; }
.channel-list .import-choice input { flex: none; width: 16px; height: 16px; padding: 0; margin: 0; accent-color: var(--sd-link, var(--indigo-9)); }
.import-list { max-height: 44vh; overflow-y: auto; }
.import-list .import-choice { margin-inline: 16px; padding-block: 12px; }
.import-list .import-choice + .import-choice { border-top: 1px solid var(--border); }
.import-choice .channel-label { overflow-wrap: anywhere; }
.import-choice .hint { display: block; margin-top: 3px; }
.import-hint { margin: 12px 0 0; }
.import-summary { list-style: none; padding: 0 16px; }
.import-summary li { padding-block: 12px; overflow-wrap: anywhere; }
.import-summary li + li { border-top: 1px solid var(--border); }
.import-summary .hint { display: block; margin-top: 3px; }
.channel-heading div { min-width: 0; }
.channel-heading p { display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
.channel-heading svg { flex: none; width: 15px; height: 15px; }
.channel-heading .add-channel { display: inline-flex; flex: none; align-items: center; gap: 7px; min-height: 36px; padding: 7px 13px; font-size: 13px; border-radius: 8px; }
.channel-group { border: 1px solid var(--border); border-radius: 12px; background: var(--page); }
.channel-group .channel-row { margin-inline: 18px; padding-block: 17px; }
.channel-group .channel-row:first-child { border-top: 0; }
.channel-list .channel-icon { display: grid; place-items: center; margin-right: 8px; width: 36px; height: 36px; border-radius: 10px; font-size: 15px; font-weight: 600; background: var(--sd-navigation, var(--indigo-3)); color: var(--sd-link, var(--indigo-11)); }
.channel-list .channel-icon[data-tint="1"] { background: color-mix(in srgb, var(--online) 10%, var(--page)); color: var(--online); }
.channel-list .channel-icon[data-tint="2"] { background: var(--hover); color: var(--muted); }
.form-actions { display: flex; justify-content: end; padding-block: 12px; }
.channel-list .form-actions button, .channel-confirm button { min-height: 36px; padding: 7px 16px; }
.channel-list form { padding-top: 10px; }
.key-field { align-items: start; }
.key-field > span { padding-top: 9px; }
.key-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; overflow-wrap: anywhere; }
.key-row + .key-row { border-top: 1px solid var(--border); margin-top: 16px; padding-top: 16px; }
.key-row .key-value, .key-row p { grid-column: 1 / -1; }
.key-modes, .key-modes label, .key-actions, .add-key { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.key-modes { gap: 8px 22px; margin-bottom: 6px; }
.key-modes label { cursor: pointer; font-size: 14px; gap: 6px; }
.key-modes input { width: 16px; height: 16px; margin: 0; padding: 0; accent-color: var(--link); }
.key-actions .default-mark { margin: 0; }
.add-key { margin-top: 8px; gap: 5px; }
.key-count { display: inline-block; margin-left: 8px; font-size: 12px; color: var(--muted); }
.channel-list input[readonly] { color: var(--muted); background: var(--panel); }
.channel-list :is(input, button) { font-size: 14px; }
.channel-list .channel-label { font-size: 15px; }
.channel-list .startup-row .quiet-button { display: grid; place-items: center; min-width: 32px; min-height: 32px; padding: 0; }
.channel-list .channel-status.error-text { color: var(--error); }
.channel-list { padding: 0; margin: 0; border: 0; min-width: 0; }
.channel-list .startup-row { justify-content: flex-start; gap: 10px; padding: 18px 0 22px; border-top: 1px solid var(--border); }
.channel-list .startup-row:has(+ .notice) { padding-bottom: 8px; }
.channel-list .startup-row + .notice { margin: 0 0 18px; }
.channel-list .startup-row label { font-size: 14px; font-weight: 500; cursor: pointer; }
.channel-switch { display: flex; flex: none; align-items: center; width: 36px; height: 22px; padding: 3px; border: 0; margin-left: auto; border-radius: 12px; background: var(--slate-9); }
.channel-switch[data-state="checked"] { background: var(--sd-link, var(--indigo-9)); }
.channel-thumb { width: 16px; height: 16px; border-radius: 50%; background: white; transition: transform 150ms var(--ease); }
.channel-thumb[data-state="checked"] { transform: translateX(14px); }
.channel-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; gap: 6px; padding: 14px 0; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
.channel-label, .linked-thread, .inline-link { padding: 0; border: 0; text-align: left; background: transparent; color: inherit; }
.channel-label { display: block; min-width: 0; overflow-wrap: anywhere; }
.linked-thread { width: 100%; grid-template-columns: minmax(0, 1fr) auto; padding: 13px 4px; border-top: 1px solid var(--border); }
.channel-back { display: flex; align-items: center; gap: 10px; margin: 0 0 12px -10px; overflow-wrap: anywhere; }
.channel-menu { z-index: 50; padding: 4px; min-width: 138px; border-radius: 10px; background: var(--page); box-shadow: 0 5px 22px rgb(0 0 0 / .18), 0 0 0 1px var(--border); }
.channel-menu [role="menuitem"] { padding: 9px 12px; outline: none; border-radius: 6px; font-size: 14px; cursor: pointer; }
.channel-menu [data-highlighted], .linked-thread:hover { background: var(--hover); }
.default-mark { display: inline-block; margin-left: 8px; padding: 1px 6px; font-size: 12px; border-radius: 5px; color: var(--sd-link, var(--indigo-11)); background: var(--indigo-3); }
.channel-list .inline-link { color: var(--link); font-size: 13px; min-height: 34px; }
.inline-link:hover:not(:disabled), button.channel-label:hover:not(:disabled) strong { text-decoration: underline; }
.channel-row strong { font-weight: 550; }
.channel-row .hint { margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.channel-group .channel-status { color: var(--muted); font-size: 13px; }
.channel-list .inline-link:hover { color: var(--link); }
.channel-status { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--muted); margin-right: 8px; }
.channel-list svg { display: block; width: 16px; height: 16px; }
.channel-row .quiet-button { display: grid; place-items: center; padding: 0; min-width: 34px; min-height: 34px; }
@media (pointer: coarse) {
  .channel-row .quiet-button, .channel-heading .add-channel, .channel-list .form-actions button, .channel-confirm button { min-width: 44px; min-height: 44px; }
  .channel-switch { position: relative; }
  .channel-switch::after { content: ''; position: absolute; inset: -11px -4px; }
}
@media (prefers-reduced-motion: reduce) { .channel-thumb { transition: none; } }
@container (max-width: 640px) {
  .key-row { grid-template-columns: minmax(0, 1fr); }
  .key-field > span { padding-top: 0; }
  .key-actions:empty { display: none; }
  .channel-group .channel-row { margin-inline: 14px; }
  .channel-list .startup-row { flex-wrap: wrap; }
  .channel-heading .add-channel { min-height: 44px; }
  .channel-menu [role="menuitem"] { padding-block: 12px; }
  .channel-row { grid-template-columns: minmax(0, 1fr) auto; }
  .channel-row .channel-icon { display: none; }
  .channel-row .channel-status { grid-row: 2; grid-column: 1; justify-self: start; min-height: 28px; }
  .channel-row .quiet-button { grid-row: 1 / 3; grid-column: 2; }
}
.channel-confirm { grid-column: 1 / -1; padding-block: 12px; overflow-wrap: anywhere; }
.channel-confirm p { margin: 6px 0 14px; }
.primary-button { margin-left: 10px; }
</style>
