<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowReactive, shallowRef, useId, watch, watchEffect } from 'vue';
import { ChatDotRound, Close, CopyDocument, Delete, FolderOpened, Loading, Top } from '@element-plus/icons-vue';
import { request, threadUrl } from '../../api';
import type { DesktopThread } from '../../types';
import { copyText } from '../conversation/clipboard';
import NativeSheet from '../../components/NativeSheet.vue';

const props = defineProps<{ open: boolean; pending?: string; thread: DesktopThread | null; capabilities: Record<string, boolean>; connected: boolean }>();
const emit = defineEmits<{ close: []; 'after-close': []; changed: [value: { threadId: string; title?: string; pinned?: boolean; read?: boolean; archived?: boolean; deleted?: boolean }] }>();
const capabilityByAction = { rename: 'threadRename', pin: 'threadPin', read: 'threadReadState', archive: 'threadArchive', delete: 'threadDelete' };
type Action = keyof typeof capabilityByAction;
const titleId = useId();
// 父级在关闭时停止传值，面板离场期间保留关闭前的目标和提醒。
const target = shallowRef<DesktopThread | null>(null);
const pendingText = ref<string>();
watchEffect(() => {
  if (!props.open) return;
  target.value = props.thread;
  pendingText.value = props.pending;
});
// 正文增量会替换整条聊天，面板只跟随可见字段的变化。
const targetId = computed(() => target.value?.id);
const archived = computed(() => !!target.value?.archived);
const currentTitle = computed(() => target.value?.title);
const displayTitle = computed(() => currentTitle.value || '未命名聊天');
const draft = ref<string>();
const title = computed({
  get: () => draft.value ?? currentTitle.value ?? '',
  set: (value: string) => { draft.value = value === currentTitle.value ? undefined : value; },
});
const trimmedTitle = computed(() => title.value.trim());
const composingTitle = ref(false);
const titleLimit = 200;
const titleTooLong = computed(() => {
  // 与桥接按码点计数，粘贴长文本时只读到第一个超限字符。
  let count = 0;
  for (const _ of trimmedTitle.value) {
    if (++count > titleLimit) return true;
  }
  return false;
});
const pinned = computed(() => typeof target.value?.pinnedIndex === 'number');
// 通知可能在回执到达前切换聊天，同一聊天仍只允许一个管理请求。
const pendingActions = shallowReactive(new Map<string, Action>());
const busy = computed(() => targetId.value === undefined ? null : pendingActions.get(targetId.value));
const error = ref('');
const copyStatus = ref('');
const feedback = ref<HTMLElement>();
const confirmingDelete = ref(false);
const deleteButton = ref<HTMLButtonElement>();
const cancelButton = ref<HTMLButtonElement>();
let generation = 0;
const canRename = computed(() => props.connected && props.capabilities.threadRename && !busy.value
  && !composingTitle.value && title.value !== currentTitle.value
  && !!trimmedTitle.value && trimmedTitle.value !== currentTitle.value && !titleTooLong.value);
watch(() => props.open ? props.thread?.id : undefined, () => {
  generation++;
  if (props.open) resetForm();
});
watch(() => props.capabilities.threadDelete, allowed => {
  if (!allowed) confirmingDelete.value = false;
});
watch(() => props.capabilities.threadRename, allowed => {
  if (!allowed) composingTitle.value = false;
});
watch(feedback, (element, previous) => {
  if (!props.open || !element) return;
  const { activeElement, body } = element.ownerDocument;
  if (!activeElement || activeElement === body || activeElement === previous || activeElement === element.closest('dialog[open]')) {
    element.focus();
  }
}, { flush: 'post' });
onBeforeUnmount(() => { generation++; });

async function copyThreadId() {
  const id = targetId.value;
  if (!id) return;
  const current = generation;
  copyStatus.value = '';
  try {
    await copyText(id);
    if (current === generation) copyStatus.value = '已复制对话 ID';
  } catch {
    if (current === generation) copyStatus.value = '复制失败，请手动复制：' + id;
  }
}

function resetForm() {
  copyStatus.value = '';
  draft.value = undefined;
  composingTitle.value = false;
  error.value = '';
  confirmingDelete.value = false;
}

function preventRepeatedHandleEnter(event: KeyboardEvent) {
  if (!event.repeat || event.isComposing || event.keyCode === 229) return;
  if (event.target instanceof HTMLButtonElement && event.target.classList.contains('native-sheet-handle')) {
    event.preventDefault();
  }
}

function afterClose() {
  target.value = null;
  pendingText.value = undefined;
  resetForm();
  emit('after-close');
}

async function setDeleteConfirmation(show: boolean) {
  const origin = cancelButton.value;
  const current = generation;
  confirmingDelete.value = show;
  await nextTick();
  if (current !== generation) return;
  if (show) {
    // 展开内容可能把取消按钮推到短屏视口外，让浏览器按焦点自动滚动到它。
    cancelButton.value?.focus();
    return;
  }
  const button = deleteButton.value;
  if (!button || button.disabled || !props.connected || !props.capabilities.threadDelete || busy.value) return;
  const ownerDocument = button.ownerDocument;
  const focused = ownerDocument?.activeElement;
  if (focused && focused !== origin && focused !== ownerDocument?.body) return;
  button.focus({ preventScroll: true });
}

async function apply(action: Action) {
  const thread = props.thread;
  if (!props.open || !thread || busy.value || !props.connected || !props.capabilities[capabilityByAction[action]]
    || (action === 'rename' && !canRename.value) || (action === 'delete' && !confirmingDelete.value)) return;
  const id = thread.id;
  const input = action === 'rename' ? { title: trimmedTitle.value } : action === 'pin' ? { pinned: !pinned.value }
    : action === 'read' ? { read: false } : action === 'archive' ? { archived: !thread.archived } : { confirm: 'delete-thread' };
  pendingActions.set(id, action);
  const current = generation;
  error.value = '';
  try {
    const result = await request<{ threadId: string; title?: string; pinned?: boolean; read?: boolean; archived?: boolean; deleted?: boolean }>(threadUrl(id, 'manage') + '?action=' + action, { method: 'POST', body: JSON.stringify(input), timeoutMs: 65_000 });
    if (current === generation) emit('close');
    emit('changed', result);
  } catch (failure) {
    if (current === generation) error.value = (failure as Error).message;
  } finally { pendingActions.delete(id); }
}
</script>

<template>
  <NativeSheet :open="open" :labelledby="titleId" :dismissible="!busy" :closedby="busy ? 'none' : undefined"
    panel-class="settings-modal thread-management" @keydown.enter="preventRepeatedHandleEnter" @close="emit('close')" @after-close="afterClose">
    <section>
      <p class="management-title">{{ displayTitle }}</p>
      <header class="modal-heading"><h2 :id="titleId">管理聊天</h2><button type="button" class="icon-button" aria-label="关闭聊天管理" :disabled="!!busy" @click="emit('close')"><Close /></button></header>
      <template v-if="targetId !== undefined">
        <form v-if="capabilities.threadRename" class="thread-rename" @submit.prevent="apply('rename')">
          <label :for="titleId + '-title'">聊天名称</label>
          <input :key="targetId" :id="titleId + '-title'" v-model="title" :disabled="!!busy" autocomplete="off"
            :aria-invalid="titleTooLong" :aria-describedby="titleTooLong ? titleId + '-limit' : undefined"
            @compositionstart="composingTitle = true" @compositionend="composingTitle = false" @change="composingTitle = false" />
          <button type="submit" class="text-button" :disabled="!canRename"><Loading v-if="busy === 'rename'" class="is-spin" />保存名称</button>
          <p v-if="titleTooLong" :id="titleId + '-limit'" class="error-text" role="status">聊天名称最多 {{ titleLimit }} 个字符，请缩短后保存。</p>
        </form>
        <p v-if="pendingText && !archived" class="muted small" role="status">归档或删除前请核对，{{ pendingText }}。</p>
        <div class="thread-actions">
          <button type="button" class="settings-row settings-action" :disabled="!!busy" @click="copyThreadId"><span><CopyDocument />复制对话 ID</span></button>
          <p v-if="copyStatus" class="muted small copy-status" role="status">{{ copyStatus }}</p>
          <button v-if="capabilities.threadReadState" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('read')"><span><ChatDotRound />标为未读并返回列表</span><Loading v-if="busy === 'read'" class="is-spin" /></button>
          <button v-if="capabilities.threadPin" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('pin')"><span><Top />{{ pinned ? '取消置顶' : '置顶聊天' }}</span><Loading v-if="busy === 'pin'" class="is-spin" /></button>
          <button v-if="capabilities.threadArchive" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('archive')"><span><FolderOpened />{{ archived ? '恢复聊天' : '归档聊天' }}</span><Loading v-if="busy === 'archive'" class="is-spin" /></button>
          <button v-if="capabilities.threadDelete && !confirmingDelete" ref="deleteButton" type="button" class="settings-row settings-action destructive" :disabled="!connected || !!busy" @keydown.enter="$event.repeat && $event.preventDefault()" @click="setDeleteConfirmation(true)"><span><Delete />删除聊天</span></button>
        </div>
        <p v-if="connected && capabilities.threadDelete === false" class="muted small" role="status">当前连接不支持删除聊天。请在电脑端启用共享连接后重试。</p>
        <div v-if="confirmingDelete" class="thread-delete-confirm" role="group" aria-label="确认删除聊天" :aria-describedby="titleId + '-warning'">
          <p :id="titleId + '-warning'">永久删除“{{ displayTitle }}”？其子对话和附属聊天也会删除，无法恢复。</p>
          <div>
            <button ref="cancelButton" type="button" class="text-button" :disabled="!!busy" @keydown.enter="$event.repeat && $event.preventDefault()" @click="setDeleteConfirmation(false)">取消</button>
            <button type="button" class="text-button destructive" :disabled="!connected || !!busy" @keydown.enter="$event.repeat && $event.preventDefault()" @click="apply('delete')"><Loading v-if="busy === 'delete'" class="is-spin" />确认删除</button>
          </div>
        </div>
        <p v-if="busy === 'delete'" ref="feedback" class="muted thread-delete-status" tabindex="-1" role="status">等待官方删除结果；如果官方要求确认，请完成确认后等待同步。</p>
        <p v-else-if="error" ref="feedback" class="error-text" tabindex="-1" role="alert">{{ error }}</p>
        <p v-if="!connected" class="muted small" role="status">连接恢复后可管理聊天，已填写的名称会保留。</p>
      </template>
    </section>
  </NativeSheet>
</template>

<style scoped>
.copy-status { overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; }
section :is(button, input, [tabindex]) { scroll-margin-block: 8px max(8px, var(--safe-bottom-visible)); }
@media (min-height: 451px) {
  section :is(button, input, [tabindex]) { scroll-margin-block-start: 60px; }
}
.management-title { margin: 0 0 12px; overflow-wrap: anywhere; color: var(--muted); font-size: 14px; }
.thread-rename { display: flex; flex-wrap: wrap; gap: 8px; padding-block: 12px; }
.thread-rename label, .thread-rename .error-text { width: 100%; margin: 0; }
.thread-rename label { font-size: 14px; }
.thread-rename input { flex: 1; min-width: 0; min-height: 44px; font-size: 16px; }
.thread-rename button { flex: none; min-height: 44px; }
.thread-actions { border-block: 1px solid var(--border); }
.thread-actions button { width: 100%; }
.thread-actions button > span { display: flex; align-items: center; gap: 12px; }
.thread-actions svg { width: 18px; height: 18px; }
.destructive { color: var(--error); }
.thread-delete-confirm p, .thread-delete-status { font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.thread-delete-confirm > div { display: flex; justify-content: flex-end; gap: 16px; }
.thread-delete-confirm button { min-width: 44px; min-height: 44px; }
</style>
