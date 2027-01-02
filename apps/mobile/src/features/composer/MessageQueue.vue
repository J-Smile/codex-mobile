<script setup lang="ts">
import { computed, h, Teleport, nextTick, ref, shallowRef, watch, type FunctionalComponent } from 'vue';
import { ArrowDown as Expand, Close, CopyDocument, Loading } from '@element-plus/icons-vue';
import { ArrowDown, ArrowUp, Ellipsis, ListEnd, Pencil, Send, Trash2 } from '@lucide/vue';
import type { QueuedMessage, QueueSnapshot } from '../../types';
import type { QueueActions } from './useMessageQueue';
import { useComposerMenu } from './useComposerMenu';
import { composeDraftContext, splitDraftContext, type DraftContext } from './composerContext';
import { questionReplyText, userMessageContent } from '../conversation/itemPresentation';
import { copyText } from '../conversation/clipboard';
import { threadUrl } from '../../api';
import { mediaUrl } from '../../relayMedia';
import NativeSheet from '../../components/NativeSheet.vue';
import { menuKeys } from '../../components/menuKeys';

const props = defineProps<{ editorHost?: HTMLElement; threadId: string; queue: QueueSnapshot | null; loading: boolean; busy: boolean; error: string; actions: QueueActions; disabled?: boolean; desktop?: boolean; capabilities?: Record<string, boolean>; active?: boolean }>();
const emit = defineEmits<{ reload: []; edited: [] }>();
// 让桌面编辑插槽在自己的渲染作用域读取正文，逐字输入时不重绘整份队列。
const DesktopQueueEditor: FunctionalComponent = (_, { slots }) => h(Teleport, { to: props.editorHost }, slots);
DesktopQueueEditor.inheritAttrs = false;
const queueViewport = ref<HTMLElement>();
const keyboardQueueAction = ref(false);
const retrying = shallowRef<{ trigger?: HTMLButtonElement }>();
const showQueue = computed(() => !!(props.queue?.messages.length || retrying.value || props.error || props.queue?.error || keyboardQueueAction.value));
const { menu, anchor, showMenu, closeMenu, closeMenuOnEscape } = useComposerMenu(queueViewport);
const menuMessage = ref('');
const menuIndex = computed(() => menuMessage.value ? rows.value.findIndex(message => message.id === menuMessage.value) : -1);
const menuRow = computed(() => rows.value[menuIndex.value]);
const locked = computed(() => !!(props.disabled || props.busy || props.loading));
const queueBlocked = computed(() => !!props.queue?.error || !!props.queue?.messages.some(message => message.sending));
const canEdit = computed(() => props.capabilities?.queueEdit && !locked.value && !queueBlocked.value);
const canReorder = computed(() => props.capabilities?.queueReorder && !locked.value && !queueBlocked.value);
const editing = ref<{ id: string; prompt: string; prefix: string; contexts: DraftContext[]; revision: string; saveConflict?: boolean }>();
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
const editingMessage = computed(() => {
  const id = editing.value?.id;
  return rows.value.find(message => message.id === id);
});
function queueImageUrl(queueMessageId: string, path: string) {
  const query = new URLSearchParams({ queueMessageId, path });
  return mediaUrl(threadUrl(props.threadId, 'attachment') + '?' + query);
}
const editingImageUrls = computed(() => {
  const message = editingMessage.value;
  if (!message?.images) return [];
  return message.images.map((path, index) => message.thumbnailUrls[index] ?? queueImageUrl(message.id, path));
});
const editingChanged = computed(() => !!editing.value && props.queue?.revision !== editing.value.revision);
const editRevoked = computed(() => props.capabilities?.queueEdit === false);
const showRecovery = computed(() => !!editing.value && (editing.value.saveConflict || !editingMessage.value || editingChanged.value || editRevoked.value));
const recoveryNotice = computed(() => {
  if (props.queue && !editingMessage.value) return '消息已执行或移除';
  return editRevoked.value ? '当前无法编辑队列，你可以复制修改。' : '';
});
function editableContent(message: QueuedMessage) {
  const { prefix, text } = userMessageContent(message.prompt, !!message.attachmentCount);
  return { prefix, ...splitDraftContext(text) };
}
const latestContent = computed(() => editingMessage.value && editableContent(editingMessage.value));
function edit(message: QueuedMessage) {
  if (!canEdit.value || editingOpen.value || !props.queue) return;
  closeMenu();
  const { text, prefix, contexts } = editableContent(message);
  editing.value = { id: message.id, prompt: text, prefix, contexts, revision: props.queue.revision };
  editingOpen.value = true;
}
function closeEditor() { if (!props.busy) editingOpen.value = false; }
const showEditorStatus = computed(() => !props.desktop && editingOpen.value);
function keyboardTrigger(event?: MouseEvent) {
  const button = event?.currentTarget as HTMLButtonElement | null;
  return event?.detail === 0 && button && button.ownerDocument.activeElement === button ? button : undefined;
}
function focusQueueForKeyboard(event?: MouseEvent) {
  const viewport = keyboardTrigger(event) ? queueViewport.value : undefined;
  if (!viewport) return;
  keyboardQueueAction.value = true;
  viewport.focus({ preventScroll: true });
  return viewport;
}
function finishKeyboardQueueAction(viewport: HTMLElement | undefined, threadId: string, succeeded: boolean) {
  if (!viewport) return;
  keyboardQueueAction.value = false;
  if (!succeeded || props.threadId !== threadId || !props.queue || showQueue.value || queueViewport.value !== viewport
    || viewport.ownerDocument.activeElement !== viewport) return;
  emit('edited');
}
function reload(event?: MouseEvent) {
  if (!props.error || props.busy || props.loading || retrying.value) return;
  retrying.value = { trigger: keyboardTrigger(event) };
  emit('reload');
}
watch([retrying, () => props.loading], ([retry, loading]) => {
  if (!retry || loading) return;
  retrying.value = undefined;
  // 失败沿用原按钮。成功时在按钮卸载前交接焦点，保留用户已移到别处的焦点。
  const { trigger } = retry;
  if (!trigger || props.error || !props.queue || trigger.ownerDocument.activeElement !== trigger) return;
  if (editingOpen.value) {
    const field = editor.value;
    if (!field) return;
    if (field.disabled) return field.form?.focus();
    const { selectionStart, selectionEnd, selectionDirection } = field;
    field.focus();
    field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  } else if (props.queue.messages.length || props.queue.error) queueViewport.value?.focus({ preventScroll: true });
  else emit('edited');
});
const draftText = computed(() => {
  const draft = editing.value;
  return draft ? composeDraftContext(draft.contexts, draft.prompt) : '';
});
const editorEnterHeld = ref(false);
function trackEditorEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.repeat) event.preventDefault();
  else editorEnterHeld.value = true;
}
function releaseEditorEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  editorEnterHeld.value = false;
}
async function save() {
  const draft = editing.value;
  if (!draft || !canEdit.value || !editingMessage.value || editingChanged.value || !props.actions.edit) return;
  draft.saveConflict = false;
  const saved = await props.actions.edit(draft.id, draft.prefix + draftText.value, draft.revision, () => {
    draft.saveConflict = true;
  });
  if (saved) editingOpen.value = false;
}
const manualCopy = ref<HTMLTextAreaElement>();
const copyResult = ref<'copied' | 'selectEditor' | 'selectDraft'>();
const copyStatus = computed(() => {
  if (!copyResult.value) return '';
  return copyResult.value === 'copied' ? '已复制修改' : '请手动复制选中的文字';
});
let copyAttempt = 0;
function resetCopyStatus() {
  copyAttempt++;
  copyResult.value = undefined;
}
// 改回相同正文也不能接收上一次复制的回执。
watch([editing, () => editing.value?.prompt, showRecovery], resetCopyStatus, { flush: 'sync' });
async function copyEdits() {
  const current = editing.value;
  if (!current || !editingOpen.value || !showRecovery.value || !draftText.value) return;
  resetCopyStatus();
  const attempt = copyAttempt;
  const isCurrent = () => editingOpen.value && attempt === copyAttempt;
  try {
    await copyText(draftText.value);
    if (isCurrent()) copyResult.value = 'copied';
  } catch {
    if (!isCurrent()) return;
    if (!current.contexts.length && !props.disabled && !props.busy) {
      copyResult.value = 'selectEditor';
      editor.value?.select();
      return;
    }
    // 正文框不含引用，禁用时也无法选中，改用完整的只读稿。
    copyResult.value = 'selectDraft';
    await nextTick();
    if (!isCurrent()) return;
    manualCopy.value?.focus();
    manualCopy.value?.select();
  }
}
function preserveCopySelection(event: KeyboardEvent) {
  // 用户可能在编辑器外松键，正文里新按下的 Enter 已是另一次输入。
  if (!event.repeat) return releaseEditorEnter(event);
  if (event.isComposing || event.keyCode === 229) return;
  if (editorEnterHeld.value && copyResult.value !== 'selectEditor') {
    event.preventDefault();
    return;
  }
  if (copyResult.value !== 'selectEditor') return;
  const field = event.currentTarget as HTMLTextAreaElement;
  if (field.selectionStart === 0 && field.selectionEnd === field.value.length) event.preventDefault();
}
async function keepEditing(event?: MouseEvent) {
  if (!editing.value || !editingChanged.value || !props.queue || !props.capabilities?.queueEdit || locked.value || !latestContent.value) return;
  const { id, prompt } = editing.value;
  const { prefix, contexts } = latestContent.value;
  // 确认新版会替换引用，即使正文相同，旧稿的复制结果也不再适用。
  editing.value = { id, prompt, prefix, contexts, revision: props.queue.revision };

  const field = editor.value;
  if (event?.detail !== 0 || !field || event.currentTarget !== field.ownerDocument.activeElement) return;
  const { ownerDocument, selectionStart, selectionEnd, selectionDirection } = field;
  await nextTick();
  // 仅接回随确认按钮移除而丢失的焦点，保留用户主动选中的其他控件。
  if (!editingOpen.value || editor.value !== field || !canEdit.value || showRecovery.value) return;
  if (field.disabled || field.readOnly || ownerDocument.activeElement !== ownerDocument.body) return;
  field.focus({ preventScroll: true });
  field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
}
async function remove(messageId: string, event?: MouseEvent) {
  if (locked.value) return;
  const message = props.queue?.messages.find(row => row.id === messageId);
  if (!message || message.sending) return;
  const threadId = props.threadId;
  // 在按钮禁用、菜单关闭前移焦。实时快照可能先清空列表，保留区域直到结果返回。
  const viewport = focusQueueForKeyboard(event);
  const removed = await props.actions.remove(messageId);
  if (!viewport) return removed;
  finishKeyboardQueueAction(viewport, threadId, removed);
  return removed;
}
function move(offset: -1 | 1) {
  const index = menuIndex.value;
  const target = index + offset;
  if (!canReorder.value || !props.queue || index < 0 || !props.queue.messages[target]) return;
  closeMenu();
  const ids = props.queue.messages.map(message => message.id);
  [ids[target], ids[index]] = [ids[index]!, ids[target]!];
  void props.actions.reorder?.(ids, props.queue.revision);
}
const rows = computed(() => (props.queue?.messages || []).map(message => {
  const preview = splitDraftContext(questionReplyText(userMessageContent(message.prompt, !!message.attachmentCount).text));
  let summary = preview.text;
  if (!props.desktop) {
    summary = summary.trim();
    const lineBreak = summary.search(/[\r\n]/);
    if (lineBreak >= 0) summary = summary.slice(0, lineBreak) + '…';
  }
  return {
    ...message, revision: props.queue!.revision, preview,
    summary: summary || (message.images?.length ? message.images.length + ' 张图像' : '附件消息'),
    thumbnailUrls: message.images?.slice(0, props.desktop ? 2 : 1).map(path => queueImageUrl(message.id, path)) ?? [],
  };
}));
function canSend(messageId: string) {
  return !!props.capabilities?.queueStart && !locked.value && !queueBlocked.value && !props.actions.unconfirmedSends.has(messageId);
}
async function send(message: (typeof rows.value)[number], event?: MouseEvent) {
  if (!canSend(message.id) || !props.actions.send) return;
  const threadId = props.threadId;
  const viewport = focusQueueForKeyboard(event);
  const sent = await props.actions.send(message.id, message.revision);
  finishKeyboardQueueAction(viewport, threadId, sent);
  return sent;
}
function openMenu(messageId: string, event: MouseEvent) {
  const button = event.currentTarget as HTMLButtonElement;
  menuMessage.value = messageId;
  void nextTick(() => showMenu(button));
}
async function preserveMenuFocus() {
  const panel = menu.value;
  if (!anchor.value || !panel?.matches(':focus-within')) return;
  await nextTick();
  // 换位或撤权会移除聚焦项，留在菜单继续导航，避免直接聚焦删除。
  const { activeElement, body } = panel.ownerDocument;
  if (activeElement === body && panel.matches(':popover-open')) panel.focus({ preventScroll: true });
}
function onMenuToggle() {
  if (!menu.value?.matches(':popover-open')) {
    anchor.value = undefined;
    menuMessage.value = '';
  }
}
</script>

<template>
  <section v-if="showQueue" ref="queueViewport" class="message-queue" :class="{ 'desktop-queue': desktop }" tabindex="-1" aria-label="待执行消息" @keyup.enter="releaseEditorEnter">
    <p v-if="queue?.error" class="queue-error small" role="alert">{{ queue.error }}</p>
    <p v-if="(error || retrying) && !showEditorStatus" class="queue-error small" :role="error ? 'alert' : undefined">
      <span v-if="!error" class="muted small" role="status"><Loading class="is-spin" aria-hidden="true" />正在读取队列…</span>
      <span v-else>{{ error }}</span>
      <button type="button" class="text-button" :disabled="busy" :aria-disabled="loading || undefined"
        :aria-busy="loading || undefined" @keydown.enter="trackEditorEnter" @click="reload">重新读取</button>
    </p>
    <ol class="queue-list" role="list" :inert="desktop && editingOpen">
      <li v-for="(message, index) in rows" :key="message.id" class="queue-row">
        <span class="queue-marker">
          <span v-if="rows.length > 1" aria-hidden="true">{{ index + 1 }}</span>
          <span v-if="actions.unconfirmedSends.has(message.id)" role="status">待核对</span>
          <span v-else-if="message.sending" role="status">发送中</span>
          <ListEnd v-else-if="rows.length === 1" class="queue-row-icon" aria-hidden="true" />
        </span>
        <div class="queued-content" :class="{ editable: canEdit }" :title="message.preview.text" @click="edit(message)">
          <div v-if="message.preview.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in message.preview.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
          <p>{{ message.summary }}</p>
          <div v-if="message.thumbnailUrls.length" class="queued-images">
            <img v-for="(url, index) in message.thumbnailUrls" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" loading="lazy" />
            <span v-if="!desktop && message.attachmentCount && message.attachmentCount > 1" class="queue-image-count" :aria-label="message.attachmentCount + ' 个附件'">{{ message.attachmentCount }}</span>
          </div>
          <span v-if="message.attachmentCount && (!message.thumbnailUrls.length || desktop && message.attachmentCount > message.thumbnailUrls.length)" class="queued-attachment-count muted small">{{ message.attachmentCount }} 个附件</span>
        </div>
        <div class="queue-actions">
          <button v-if="capabilities?.queueStart" type="button" class="icon-button queue-send" :disabled="!canSend(message.id)" :title="active ? '立即追加到当前任务' : '立即执行'" :aria-label="'立即发送第 ' + (index + 1) + ' 条消息'" @keydown.enter="trackEditorEnter" @click="send(message, $event)"><Send aria-hidden="true" /><span>立即发送</span></button>
          <button v-if="capabilities?.queueEdit" type="button" class="icon-button" :disabled="!canEdit" title="编辑消息" :aria-label="'编辑第 ' + (index + 1) + ' 条消息'" @keydown.enter="trackEditorEnter" @click="edit(message)"><Pencil /></button>
          <button v-if="desktop || !capabilities?.queueEdit" type="button" class="icon-button" :disabled="locked || message.sending" :aria-label="'删除第 ' + (index + 1) + ' 条消息'" @click="remove(message.id, $event)"><Trash2 /></button>
          <button v-if="capabilities?.queueEdit || capabilities?.queueReorder && rows.length > 1" type="button" class="icon-button" :disabled="capabilities.queueEdit ? locked || message.sending : !canReorder" :aria-label="'第 ' + (index + 1) + ' 条消息更多操作'" aria-haspopup="menu" :aria-expanded="menuMessage === message.id" @click="openMenu(message.id, $event)"><Ellipsis /></button>
        </div>
      </li>
    </ol>
  </section>
  <Teleport to="body">
    <div ref="menu" popover="auto" class="composer-menu queue-menu" :class="{ 'desktop-queue-menu': desktop }" role="menu" tabindex="-1" aria-label="待执行消息操作"
      @vue:before-update="preserveMenuFocus" @toggle="onMenuToggle" @keydown="menuKeys" @keydown.esc.prevent="closeMenuOnEscape" @keyup.enter="releaseEditorEnter">
      <template v-if="menuRow">
        <button v-if="capabilities?.queueEdit" type="button" role="menuitem" :disabled="!canEdit" @keydown.enter="trackEditorEnter" @click="edit(menuRow)"><Pencil />编辑消息</button>
        <button v-if="capabilities?.queueReorder && menuIndex > 0" type="button" role="menuitem" :disabled="!canReorder" @click="move(-1)"><ArrowUp />上移消息</button>
        <button v-if="capabilities?.queueReorder && menuIndex < rows.length - 1" type="button" role="menuitem" :disabled="!canReorder" @click="move(1)"><ArrowDown />下移消息</button>
        <button v-if="capabilities?.queueEdit" type="button" role="menuitem" :disabled="locked || menuRow.sending" @click="remove(menuMessage, $event); closeMenu()"><Trash2 />删除消息</button>
      </template>
    </div>
  </Teleport>
  <component v-if="!desktop || editingOpen && editorHost" :is="desktop ? DesktopQueueEditor : NativeSheet"
    v-bind="desktop ? {} : { open: editingOpen, labelledby: 'queue-edit-title', panelClass: 'settings-modal', dismissible: !busy }"
    @close="closeEditor" @after-close="editing = undefined">
    <form v-if="editing" class="queue-edit-form" :class="{ 'desktop-editor': desktop }" tabindex="-1" aria-labelledby="queue-edit-title" :aria-busy="busy" @keydown.esc="desktop && !$event.isComposing && closeEditor()" @keyup.enter="releaseEditorEnter" @submit.prevent="save">
      <header class="modal-heading"><h2 id="queue-edit-title">编辑待执行消息</h2><button type="button" class="icon-button" aria-label="关闭队列编辑" :disabled="busy" @click="closeEditor"><Close /></button></header>
      <div v-if="editing.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in editing.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
      <textarea ref="editor" v-model="editing.prompt" aria-label="待执行内容" class="queue-editor" :disabled="disabled || busy" autofocus
        @keydown.enter="preserveCopySelection" />
      <div v-if="editingImageUrls.length" class="queued-images"><img v-for="(url, index) in editingImageUrls" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" /></div>
      <div v-if="showRecovery" class="queue-edit-recovery">
        <p v-if="recoveryNotice" role="status">{{ recoveryNotice }}</p>
        <details v-if="editingChanged && latestContent" open><summary>队列中的最新内容<Expand aria-hidden="true" /></summary>
          <div v-if="latestContent.contexts.length" class="queued-contexts"><span v-for="context in latestContent.contexts" :key="context.mention">{{ context.label }}</span></div>
          <p class="queue-latest-text" role="status">{{ latestContent.text || '附件消息' }}</p>
        </details>
        <div class="row-recovery">
          <button type="button" class="text-button" :disabled="!editing.contexts.length && !editing.prompt"
            @keydown.enter="trackEditorEnter" @click="copyEdits"><CopyDocument aria-hidden="true" />复制修改</button>
          <button v-if="editingChanged && editingMessage && capabilities?.queueEdit" type="button" class="text-button" :disabled="locked" @keydown.enter="trackEditorEnter" @click="keepEditing">保留输入，继续编辑</button>
        </div>
        <p v-if="copyStatus" role="status">{{ copyStatus }}</p>
        <textarea v-if="copyResult === 'selectDraft'" ref="manualCopy" class="queue-editor" aria-label="手动复制的完整修改" readonly rows="2" :value="draftText" />
      </div>
      <p v-if="(error || retrying) && showEditorStatus" class="queue-error" :role="error ? 'alert' : undefined">
        <span v-if="!error" class="muted small" role="status"><Loading class="is-spin" aria-hidden="true" />正在读取队列…</span>
        <span v-else>{{ error }}</span>
        <button type="button" class="text-button" :disabled="busy" :aria-disabled="loading || undefined"
          :aria-busy="loading || undefined" @keydown.enter="trackEditorEnter" @click="reload">重新读取</button>
      </p>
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
.message-queue { flex-shrink: 1; width: calc(100% - 24px); max-width: 780px; min-width: 0; min-height: 44px; margin: 0 auto -1px; padding: 0 8px; border: 1px solid var(--border); border-bottom: 0; border-radius: 15px 15px 0 0; background: var(--panel); color: var(--text); overflow: auto; max-height: 36dvh; }
.queue-list { list-style: none; margin: 0; padding: 0; }
.queue-row { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.queue-actions button:enabled:hover { color: var(--control); }
.queue-row:focus-within .queue-row-icon { color: var(--control); }
.queue-actions { display: flex; flex: none; flex-wrap: nowrap; justify-content: flex-end; gap: 0; }
.queue-actions .icon-button { width: 44px; min-width: 44px; height: 44px; border-radius: 8px; color: var(--muted); }
.queue-actions .icon-button > svg { width: 14px; height: 14px; }
.queue-actions .queue-send { display: inline-flex; width: auto; gap: 4px; padding-inline: 8px; background: transparent; font: inherit; font-size: 12px; }
.queue-actions .icon-button:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.queue-error { display: flex; align-items: center; gap: 8px; margin: 0; min-height: 44px; color: var(--muted); overflow-wrap: anywhere; }
.queue-error [role="status"] { display: inline-flex; align-items: center; gap: 6px; }
.queue-error .is-spin { flex: none; width: 14px; height: 14px; }
.queue-error .text-button { flex: none; margin-inline-start: auto; min-height: 44px; }
.queue-error .text-button[aria-disabled="true"] { cursor: default; opacity: .4; }
.message-queue:focus-visible, .queue-edit-form:focus-visible, .queue-editor:focus-visible,
.queue-error .text-button:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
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
.queue-edit-recovery .queue-editor { min-width: 0; min-height: 0; resize: none; }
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
.queue-marker { display: grid; flex: none; min-width: 16px; justify-items: center; color: var(--muted); font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; }
.queue-marker [role="status"] { color: var(--text); font-weight: 550; }
.queue-row-icon { width: 16px; height: 16px; }
.desktop-queue .queued-content p { font-size: 13px; }
.queued-content .queued-images { order: -1; flex: none; gap: 4px; margin: 0; }
.queued-content .queued-images img { width: 24px; height: 24px; border-radius: 4px; }
.desktop-queue .queue-actions .icon-button { width: 28px; min-width: 28px; height: 28px; border-radius: 6px; }
.desktop-queue .queue-actions .queue-send { width: auto; }
.queue-menu.composer-menu { position: fixed; inset: auto; width: 208px; min-width: 0; max-height: calc(var(--app-height, 100dvh) - var(--safe-top-visible) - var(--safe-bottom-visible) - 16px); margin: 0; padding: 4px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--text); box-shadow: 0 4px 20px rgb(0 0 0 / .1); backdrop-filter: none; }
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
  .queue-marker:has(.queue-row-icon), .queue-send > span { display: none; }
  .queue-marker { margin-inline-end: 4px; }
  .queue-actions .queue-send { padding-inline: 16px 4px; }
  .queue-actions [aria-haspopup="menu"] { padding-inline: 4px 16px; }
}
@media (max-width: 360px) {
  .message-queue:not(.desktop-queue) .queued-content:has(.queued-contexts) {
    display: grid; grid-template-columns: auto minmax(0, 1fr) auto; grid-template-rows: 18px 20px;
    row-gap: 0; padding-block: 3px;
  }
  .message-queue:not(.desktop-queue) .queued-content .queued-contexts { grid-area: 1 / 2; max-width: 100%; }
  .queued-content:has(.queued-contexts) p { grid-area: 2 / 2; }
  .queued-content :is(.queued-images, .queued-attachment-count) { grid-row: 1 / -1; }
}
@media (pointer: coarse) {
  .desktop-editor .queue-edit-actions button, .desktop-editor .modal-heading .icon-button { min-width: 44px; min-height: 44px; }
  .desktop-queue { min-height: 44px; }
  .desktop-queue .queue-actions .icon-button { min-width: 44px; min-height: 44px; }
  .desktop-queue-menu.composer-menu button { min-height: 44px; }
}
</style>
