<script setup lang="ts">
import { computed, Teleport, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowDown as Expand, Close, CopyDocument, Loading } from '@element-plus/icons-vue';
import { ArrowDown, ArrowUp, Ellipsis, ListEnd, Pencil, Send, Trash2 } from '@lucide/vue';
import type { QueueSnapshot } from '../../types';
import type { QueueActions } from './useMessageQueue';
import { composeDraftContext, splitDraftContext, type DraftContext } from './composerContext';
import { questionReplyText, userMessageContent } from '../conversation/itemPresentation';
import { copyText } from '../conversation/clipboard';
import { threadUrl } from '../../api';
import { mediaUrl } from '../../relayMedia';
import NativeSheet from '../../components/NativeSheet.vue';
import { menuKeys } from '../../components/menuKeys';

const props = defineProps<{ editorHost?: HTMLElement; threadId: string; queue: QueueSnapshot | null; loading: boolean; busy: boolean; error: string; actions: QueueActions; disabled?: boolean; desktop?: boolean; capabilities?: Record<string, boolean>; active?: boolean }>();
const emit = defineEmits<{ reload: []; edited: [] }>();
const queueElement = ref<HTMLElement>();
const menu = ref<HTMLElement>();
const menuMessage = ref('');
const menuPosition = ref({ left: '0px', bottom: '0px' });
let menuAnchor: HTMLElement | undefined;
const menuRow = computed(() => rows.value.find(message => message.id === menuMessage.value));
const menuIndex = computed(() => rows.value.findIndex(message => message.id === menuMessage.value));
const locked = computed(() => !!(props.disabled || props.busy || props.loading));
const queueBlocked = computed(() => !!props.queue?.error || !!props.queue?.messages.some(message => message.sending));
const canEdit = computed(() => props.capabilities?.queueEdit && !locked.value && !queueBlocked.value);
const editing = ref<{ id: string; prompt: string; prefix: string; contexts: DraftContext[]; revision: string }>();
const editingOpen = ref(false);
const editor = ref<HTMLTextAreaElement>();
defineExpose({ editingOpen });
watch(editingOpen, open => {
  if (!props.desktop) return;
  if (open) void nextTick(() => editor.value?.focus({ preventScroll: true }));
  else {
    editing.value = undefined;
    void nextTick(() => emit('edited'));
  }
});
const editingMessage = computed(() => props.queue?.messages.find(message => message.id === editing.value?.id));
const editingChanged = computed(() => !!editing.value && props.queue?.revision !== editing.value.revision);
const latestContent = computed(() => {
  const message = editingMessage.value;
  return splitDraftContext(userMessageContent(message?.prompt || '', !!message?.attachmentCount).text);
});
function edit(message: { id: string; prompt: string; attachmentCount?: number }) {
  if (!canEdit.value || editingOpen.value) return;
  menu.value?.hidePopover();
  const content = userMessageContent(message.prompt, !!message.attachmentCount);
  if (props.queue) {
    const parts = splitDraftContext(content.text);
    editing.value = { id: message.id, prompt: parts.text, prefix: content.prefix, contexts: parts.contexts, revision: props.queue.revision };
    editingOpen.value = true;
  }
}
function closeEditor() { if (!props.busy) editingOpen.value = false; }
async function save() {
  const draft = editing.value;
  if (draft && canEdit.value && editingMessage.value && !editingChanged.value
    && await props.actions.edit?.(draft.id, draft.prefix + composeDraftContext(draft.contexts, draft.prompt), draft.revision)) editingOpen.value = false;
}
const copyStatus = ref('');
watch(() => editing.value?.prompt, () => { copyStatus.value = ''; });
async function copyEdits() {
  const current = editing.value;
  if (!current) return;
  const text = current.prompt;
  try {
    await copyText(composeDraftContext(current.contexts, text));
    if (editing.value === current && current.prompt === text) copyStatus.value = '已复制修改';
  } catch {
    if (editing.value === current) {
      editor.value?.select();
      copyStatus.value = '请手动复制选中的文字';
    }
  }
}
function keepEditing() {
  if (!editing.value || !editingMessage.value || !props.queue || props.busy || props.disabled) return;
  const content = userMessageContent(editingMessage.value.prompt, !!editingMessage.value.attachmentCount);
  editing.value.prefix = content.prefix;
  editing.value.contexts = splitDraftContext(content.text).contexts;
  editing.value.revision = props.queue.revision;
}
function move(offset: -1 | 1) {
  const index = menuIndex.value;
  const target = index + offset;
  menu.value?.hidePopover();
  if (!props.queue || index < 0 || !props.queue.messages[target]) return;
  const ids = props.queue.messages.map(message => message.id);
  [ids[target], ids[index]] = [ids[index]!, ids[target]!];
  void props.actions.reorder?.(ids, props.queue.revision);
}
const rows = computed(() => (props.queue?.messages || []).map(message => {
  const preview = splitDraftContext(questionReplyText(userMessageContent(message.prompt, !!message.attachmentCount).text));
  return {
    ...message, preview,
    summary: props.desktop ? preview.text : preview.text.trim().replace(/[\r\n][\s\S]*/, '…'),
    imageUrls: (message.images || []).map(path => mediaUrl(threadUrl(props.threadId, 'attachment') + '?' + new URLSearchParams({ queueMessageId: message.id, path }))),
  };
}));
watch(() => rows.value.map(message => message.id), (ids) => {
  if (menuMessage.value && !ids.includes(menuMessage.value)) menu.value?.hidePopover();
});
function closeMenu() { menu.value?.hidePopover(); }
function positionMenu() {
  if (!menuAnchor) return;
  const rect = menuAnchor.getBoundingClientRect();
  menuPosition.value = { left: Math.max(8, Math.min(innerWidth - 216, rect.right - 208)) + 'px', bottom: Math.min(innerHeight - 196, innerHeight - rect.top + 4) + 'px' };
}
function onScroll(event: Event) {
  if (menuMessage.value && event.target instanceof Element && queueElement.value && event.target.contains(queueElement.value)) positionMenu();
}
async function openMenu(messageId: string, event: MouseEvent) {
  menuAnchor = event.currentTarget as HTMLElement;
  menuMessage.value = messageId;
  positionMenu();
  await nextTick();
  menu.value?.showPopover();
  menu.value?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
}
watch(locked, disabled => { if (disabled) closeMenu(); });
window.addEventListener('resize', closeMenu);
window.addEventListener('scroll', onScroll, true);
onBeforeUnmount(() => { window.removeEventListener('resize', closeMenu); window.removeEventListener('scroll', onScroll, true); });
</script>

<template>
  <section v-if="rows.length || loading || error || queue?.error" ref="queueElement" class="message-queue" :class="{ 'desktop-queue': desktop }" aria-label="待执行消息">
    <p v-if="queue?.error" class="queue-error small" role="alert">{{ queue.error }}</p>
    <p v-if="loading" class="muted small" role="status"><Loading class="is-spin" />正在读取队列…</p>
    <p v-if="error" class="queue-error small" role="alert">{{ error }} <button type="button" class="text-button" :disabled="busy || loading" @click="emit('reload')">重新读取</button></p>
    <ol class="queue-list" :inert="desktop && editingOpen">
      <li v-for="(message, index) in rows" :key="message.id" class="queue-row">
        <ListEnd class="queue-row-icon" aria-hidden="true" />
        <div class="queued-content" :class="{ editable: canEdit }" :title="message.preview.text" @click="edit(message)">
          <Loading v-if="message.sending" class="is-spin" aria-label="正在发送" />
          <div v-if="message.preview.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in message.preview.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
          <p>{{ message.summary || (message.imageUrls.length ? message.imageUrls.length + ' 张图像' : '附件消息') }}</p>
          <div v-if="message.imageUrls.length" class="queued-images">
            <img v-for="(url, index) in message.imageUrls.slice(0, desktop ? 2 : 1)" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" loading="lazy" />
            <span v-if="!desktop && message.attachmentCount && message.attachmentCount > 1" class="queue-image-count" :aria-label="message.attachmentCount + ' 个附件'">{{ message.attachmentCount }}</span>
          </div>
          <span v-if="message.attachmentCount && (!message.imageUrls.length || desktop && message.attachmentCount > Math.min(message.imageUrls.length, 2))" class="queued-attachment-count muted small">{{ message.attachmentCount }} 个附件</span>
        </div>
        <div class="queue-actions">
          <button v-if="capabilities?.queueStart" type="button" class="icon-button queue-send" :disabled="locked || queueBlocked" :title="active ? '立即追加到当前任务' : '立即执行'" :aria-label="'立即发送第 ' + (index + 1) + ' 条消息'" @click="actions.send?.(message.id)"><Send aria-hidden="true" /><span>立即发送</span></button>
          <button v-if="capabilities?.queueEdit" type="button" class="icon-button" :disabled="!canEdit" title="编辑消息" :aria-label="'编辑第 ' + (index + 1) + ' 条消息'" @click="edit(message)"><Pencil /></button>
          <button v-if="desktop || !capabilities?.queueEdit" type="button" class="icon-button" :disabled="locked || message.sending" :aria-label="'删除第 ' + (index + 1) + ' 条消息'" @click="actions.remove(message.id)"><Trash2 /></button>
          <button v-if="capabilities?.queueEdit || capabilities?.queueReorder && rows.length > 1" type="button" class="icon-button" :disabled="locked || message.sending" :aria-label="'第 ' + (index + 1) + ' 条消息更多操作'" aria-haspopup="menu" :aria-expanded="menuMessage === message.id" @click="openMenu(message.id, $event)"><Ellipsis /></button>
        </div>
      </li>
    </ol>
  </section>
  <Teleport to="body">
    <div ref="menu" popover="auto" class="composer-menu queue-menu" :class="{ 'desktop-queue-menu': desktop }" role="menu" aria-label="待执行消息操作" :style="menuPosition" @toggle="($event as ToggleEvent).newState === 'closed' && (menuMessage = '')" @keydown="menuKeys">
      <template v-if="menuRow">
        <button v-if="capabilities?.queueEdit" type="button" role="menuitem" :disabled="!canEdit" @click="edit(menuRow)"><Pencil />编辑消息</button>
        <button v-if="capabilities?.queueReorder && menuIndex > 0" type="button" role="menuitem" :disabled="queueBlocked" @click="move(-1)"><ArrowUp />上移消息</button>
        <button v-if="capabilities?.queueReorder && menuIndex < rows.length - 1" type="button" role="menuitem" :disabled="queueBlocked" @click="move(1)"><ArrowDown />下移消息</button>
        <button v-if="capabilities?.queueEdit" type="button" role="menuitem" :disabled="menuRow.sending" @click="actions.remove(menuRow.id); closeMenu()"><Trash2 />删除消息</button>
      </template>
    </div>
  </Teleport>
  <component v-if="!desktop || editingOpen && editorHost" :is="desktop ? Teleport : NativeSheet"
    v-bind="desktop ? { to: editorHost } : { open: editingOpen, labelledby: 'queue-edit-title', panelClass: 'settings-modal', dismissible: !busy }"
    @close="closeEditor" @after-close="editing = undefined">
    <form v-if="editing" class="queue-edit-form" :class="{ 'desktop-editor': desktop }" aria-labelledby="queue-edit-title" :aria-busy="busy" @keydown.esc="desktop && !$event.isComposing && closeEditor()" @submit.prevent="save">
      <header class="modal-heading"><h2 id="queue-edit-title">编辑待执行消息</h2><button type="button" class="icon-button" aria-label="关闭队列编辑" :disabled="busy" @click="closeEditor"><Close /></button></header>
      <div v-if="editing.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in editing.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
      <textarea ref="editor" v-model="editing.prompt" aria-label="待执行内容" class="queue-editor" :disabled="disabled || busy" autofocus />
      <div v-if="rows.find(message => message.id === editing?.id)?.imageUrls.length" class="queued-images"><img v-for="(url, index) in rows.find(message => message.id === editing?.id)?.imageUrls" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" /></div>
      <div v-if="!editingMessage || editingChanged" class="queue-edit-recovery">
        <p v-if="!editingMessage" role="status">消息已执行或移除</p>
        <details v-else open><summary>队列中的最新内容<Expand aria-hidden="true" /></summary>
          <div v-if="latestContent.contexts.length" class="queued-contexts"><span v-for="context in latestContent.contexts" :key="context.mention">{{ context.label }}</span></div>
          <p class="queue-latest-text" role="status">{{ latestContent.text || '附件消息' }}</p>
        </details>
        <div class="row-recovery">
          <button type="button" class="text-button" @click="copyEdits"><CopyDocument aria-hidden="true" />复制修改</button>
          <button v-if="editingMessage" type="button" class="text-button" :disabled="disabled || busy" @click="keepEditing">保留输入，继续编辑</button>
        </div>
        <p v-if="copyStatus" role="status">{{ copyStatus }}</p>
      </div>
      <p v-if="error" role="alert" class="queue-error">{{ error }}</p>
      <div class="queue-edit-actions"><button type="button" class="secondary-button" :disabled="busy" @click="closeEditor">取消</button>
      <button type="submit" class="primary-button" :disabled="!canEdit || !editingMessage || editingChanged"><Loading v-if="busy" class="is-spin" />{{ busy ? '正在保存…' : '保存' }}</button></div>
    </form>
  </component>
</template>

<style scoped>
.row-recovery { display: flex; align-items: center; justify-content: space-between; gap: 4px; flex-wrap: wrap; }
.row-recovery button { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; color: var(--text); font-size: 14px; }
.row-recovery button + button { font-weight: 550; color: var(--sd-link, var(--signal)); }
.row-recovery svg, .queue-edit-recovery summary svg { width: 15px; height: 15px; }
.message-queue { flex-shrink: 1; width: calc(100% - 24px); max-width: 780px; min-width: 0; min-height: 44px; margin: 0 auto -1px; padding: 0 8px; border: 1px solid var(--border); border-bottom: 0; border-radius: 20px 20px 0 0; background: var(--page); color: var(--text); overflow: auto; max-height: 36dvh; }
.queue-list { list-style: none; margin: 0; padding: 0; }
.queue-row { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.queue-actions { display: flex; flex: none; flex-wrap: nowrap; justify-content: flex-end; gap: 0; }
.queue-actions .icon-button { width: 44px; min-width: 44px; height: 44px; border-radius: 8px; color: var(--muted); }
.queue-actions .icon-button > svg { width: 14px; height: 14px; }
.queue-actions .queue-send { display: inline-flex; width: auto; gap: 4px; padding-inline: 8px; background: transparent; font: inherit; font-size: 12px; }
.queue-actions .icon-button:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.queue-error { color: var(--muted); }
.queue-edit-form { display: flex; flex-direction: column; gap: 16px; }
.desktop-editor {
  min-height: 0; max-height: 45dvh; overflow: auto; overscroll-behavior: contain;
  width: 100%; max-width: 780px; margin: 0 auto; padding: 10px 14px; gap: 8px;
  border-radius: 16px; background: var(--page); box-shadow: inset 0 0 0 1px var(--border);
}
.desktop-editor .modal-heading { margin: 0; }
.desktop-editor .modal-heading h2 { font-size: 14px; }
.desktop-editor .modal-heading .icon-button { width: 32px; height: 32px; }
.desktop-editor .queue-editor { min-height: 68px; padding: 6px; border: 0; background: transparent; }
.desktop-editor .queue-edit-actions { display: flex; justify-content: flex-end; gap: 8px; }
.desktop-editor .queue-edit-actions button { width: auto; min-height: 34px; padding: 6px 16px; font-size: 14px; }
.queue-edit-form > p { margin: 0; }
.queue-edit-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.queue-edit-actions .primary-button { margin: 0; }
.queue-edit-actions button:disabled { opacity: .45; cursor: default; }
.queue-editor { width: 100%; min-height: 120px; padding: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--sidebar); color: var(--text); font: inherit; resize: vertical; }
.queue-edit-form:not(.desktop-editor) .queue-editor { border: 0; border-radius: 14px; padding: 14px; background: var(--page); line-height: 1.5; font-size: 16px; }
:root[data-pointer-focus] .queue-editor:focus-visible { outline: none; }
.queued-content { display: flex; align-items: center; flex: 1; flex-wrap: wrap; min-width: 0; gap: 4px 8px; padding-block: 4px; }
.queued-content.editable { cursor: pointer; align-self: stretch; align-content: center; }
.queued-content p { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 20px; }
.queued-contexts { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; color: var(--muted); font-size: 12px; }
.queued-content > .queued-contexts { order: -2; flex-basis: 100%; }
.queued-attachment-count { flex: none; white-space: nowrap; }
.queued-contexts > span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 6px; background: var(--panel); }
.queue-edit-recovery { display: grid; gap: 8px; min-width: 0; }
.queue-edit-recovery p { margin: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.queue-edit-recovery summary { display: flex; align-items: center; justify-content: space-between; min-height: 44px; cursor: pointer; font-size: 13px; font-weight: 550; }
.queue-edit-recovery summary::-webkit-details-marker { display: none; }
.queue-edit-recovery details:not([open]) svg { transform: rotate(-90deg); }
.queue-edit-recovery details { max-height: 24dvh; overflow: auto; background: var(--panel); border-radius: 14px; padding-inline: 14px; }
.queue-edit-recovery .queue-latest-text { white-space: pre-wrap; padding-bottom: 14px; color: var(--text); }
.queued-images { display: flex; flex-wrap: wrap; gap: 8px; margin-block: 8px; }
.queued-images img { width: 80px; height: 80px; object-fit: cover; border: 1px solid var(--border); border-radius: 8px; }
.message-queue > p, .message-queue .muted { overflow-wrap: anywhere; }
.desktop-queue, .desktop-queue .queue-row { min-height: 36px; }
.queue-row-icon { flex: none; width: 16px; height: 16px; color: var(--muted); }
.desktop-queue .queued-content p { font-size: 13px; }
.queued-content .queued-images { order: -1; flex: none; gap: 4px; margin: 0; }
.queued-content .queued-images img { width: 24px; height: 24px; border-radius: 4px; }
.desktop-queue .queue-actions .icon-button { width: 28px; min-width: 28px; height: 28px; border-radius: 6px; }
.desktop-queue .queue-actions .queue-send { width: auto; }
.queue-menu.composer-menu { position: fixed; inset: auto; width: 208px; min-width: 0; max-height: calc(100dvh - 80px); margin: 0; padding: 4px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--text); box-shadow: 0 4px 20px rgb(0 0 0 / .1); backdrop-filter: none; }
.queue-menu.composer-menu button { width: 100%; min-height: 44px; padding: 8px 12px; font-size: 13px; border-radius: 8px; }
.desktop-queue-menu.composer-menu button { min-height: 40px; }
.message-queue:not(.desktop-queue) .queue-actions .icon-button > svg { width: 18px; height: 18px; }
.message-queue:not(.desktop-queue) .queue-send { color: var(--signal); }
.message-queue:not(.desktop-queue) .queued-content { flex-wrap: nowrap; column-gap: 4px; }
.message-queue:not(.desktop-queue) .queued-content .queued-contexts { display: block; flex-basis: auto; max-width: 35%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.message-queue:not(.desktop-queue) .queued-content .queued-images { position: relative; }
.queue-image-count { position: absolute; inset: 0; display: grid; place-items: center; border-radius: 4px; color: white; background: rgb(0 0 0 / .58); font-size: 12px; }
@media (max-width: 480px) {
  .message-queue { width: calc(100% - 12px); padding-inline: 12px 2px; }
  .queue-row { gap: 0; }
  .queue-row-icon, .queue-send > span { display: none; }
  .queue-actions .queue-send { padding-inline: 16px 4px; }
  .queue-actions [aria-haspopup="menu"] { padding-inline: 4px 16px; }
}
@media (pointer: coarse) {
  .desktop-editor .queue-edit-actions button, .desktop-editor .modal-heading .icon-button { min-width: 44px; min-height: 44px; }
  .desktop-queue { min-height: 44px; }
  .desktop-queue .queue-actions .icon-button { min-width: 44px; min-height: 44px; }
  .desktop-queue-menu.composer-menu button { min-height: 44px; }
}
</style>
