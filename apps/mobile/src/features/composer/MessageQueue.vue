<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { ArrowDown, ArrowUp, Close, Delete, EditPen, List, Loading, MoreFilled } from '@element-plus/icons-vue';
import type { QueueSnapshot } from '../../types';
import type { QueueActions } from './useMessageQueue';
import { composeDraftContext, splitDraftContext, type DraftContext } from './composerContext';
import { questionReplyText, userMessageContent } from '../conversation/itemPresentation';
import { threadUrl } from '../../api';
import { mediaUrl } from '../../relayMedia';
import CollapseMotion from '../../components/CollapseMotion.vue';
import NativeSheet from '../../components/NativeSheet.vue';
import { menuKeys } from '../../components/menuKeys';

const props = defineProps<{ threadId: string; queue: QueueSnapshot | null; loading: boolean; busy: boolean; error: string; actions: QueueActions; disabled?: boolean; compact?: boolean; desktop?: boolean; capabilities?: Record<string, boolean>; active?: boolean }>();
const emit = defineEmits<{ reload: []; expand: [] }>();
const id = useId();
const expanded = ref(true);
const queueElement = ref<HTMLElement>();
const menu = ref<HTMLElement>();
const menuMessage = ref('');
const menuPosition = ref({ left: '0px', bottom: '0px' });
let menuAnchor: HTMLElement | undefined;
const menuRow = computed(() => rows.value.find(message => message.id === menuMessage.value));
const menuIndex = computed(() => rows.value.findIndex(message => message.id === menuMessage.value));
const editing = ref<{ id: string; prompt: string; prefix: string; contexts: DraftContext[]; revision: string }>();
const editingOpen = ref(false);
const editingMessage = computed(() => props.queue?.messages.find(message => message.id === editing.value?.id));
const editingChanged = computed(() => !!editing.value && props.queue?.revision !== editing.value.revision);
const latestContent = computed(() => {
  const message = editingMessage.value;
  return splitDraftContext(userMessageContent(message?.prompt || '', !!message?.attachmentCount).text);
});
function edit(message: { id: string; prompt: string; attachmentCount?: number }) {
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
  if (draft && editingMessage.value && !editingChanged.value
    && await props.actions.edit?.(draft.id, draft.prefix + composeDraftContext(draft.contexts, draft.prompt), draft.revision)) editingOpen.value = false;
}
function keepEditing() {
  if (!editing.value || !editingMessage.value || !props.queue || props.busy || props.disabled) return;
  const content = userMessageContent(editingMessage.value.prompt, !!editingMessage.value.attachmentCount);
  editing.value.prefix = content.prefix;
  editing.value.contexts = splitDraftContext(content.text).contexts;
  editing.value.revision = props.queue.revision;
}
function move(index: number) {
  menu.value?.hidePopover();
  if (!props.queue || index <= 0) return;
  const ids = props.queue.messages.map(message => message.id);
  [ids[index - 1], ids[index]] = [ids[index]!, ids[index - 1]!];
  void props.actions.reorder?.(ids, props.queue.revision);
}
const rows = computed(() => (props.queue?.messages || []).map(message => ({ ...message,
  preview: splitDraftContext(questionReplyText(userMessageContent(message.prompt, !!message.attachmentCount).text)),
  imageUrls: (message.images || []).map(path => mediaUrl(threadUrl(props.threadId, 'attachment') + '?' + new URLSearchParams({ queueMessageId: message.id, path }))),
})));
const revealed = computed(() => (props.desktop || expanded.value) && !props.compact);
watch(() => rows.value.map(message => message.id), (ids, previous) => {
  if (!ids.length) expanded.value = false;
  else if (!previous.length) expanded.value = true;
  if (menuMessage.value && !ids.includes(menuMessage.value)) menu.value?.hidePopover();
});
function closeMenu() { menu.value?.hidePopover(); }
function positionMenu() {
  if (!menuAnchor) return;
  const rect = menuAnchor.getBoundingClientRect();
  menuPosition.value = { left: Math.max(8, Math.min(innerWidth - 216, rect.right - 208)) + 'px', bottom: innerHeight - rect.top + 4 + 'px' };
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
watch(() => props.disabled || props.busy || props.loading || props.compact, disabled => { if (disabled) closeMenu(); });
window.addEventListener('resize', closeMenu);
window.addEventListener('scroll', onScroll, true);
onBeforeUnmount(() => { window.removeEventListener('resize', closeMenu); window.removeEventListener('scroll', onScroll, true); });
async function toggle() {
  if (props.compact) {
    emit('expand'); expanded.value = true;
    if (props.desktop) {
      await nextTick();
      queueElement.value?.querySelector<HTMLButtonElement>('.queue-row button:not(:disabled)')?.focus({ preventScroll: true });
    }
  }
  else expanded.value = !expanded.value;
}
</script>

<template>
  <section v-if="rows.length || loading || error" ref="queueElement" class="message-queue" :class="{ 'desktop-queue': desktop }" aria-label="待执行消息">
    <button v-if="!desktop || compact" type="button" class="queue-toggle" :aria-expanded="revealed" :aria-controls="id" @click="toggle">
      <span><List aria-hidden="true" />待执行 <span class="queue-count">{{ rows.length }}</span></span>
      <ArrowDown :class="{ expanded: revealed }" aria-hidden="true" />
    </button>
    <p v-if="loading" class="muted small" role="status"><Loading class="is-spin" />正在读取队列…</p>
    <p v-if="error" class="queue-error small" role="alert">{{ error }} <button type="button" class="text-button" :disabled="busy || loading" @click="emit('reload')">重新读取</button></p>
    <CollapseMotion :open="revealed">
      <ol :id="id" class="queue-list">
        <li v-for="(message, index) in rows" :key="message.id" class="queue-row">
          <svg class="queue-row-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M4 3v8a2 2 0 0 0 2 2h9m-3-3 3 3-3 3M7 4h5M7 7h5" /></svg>
          <div class="queued-content" :title="message.preview.text">
            <div v-if="message.preview.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in message.preview.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
            <p>{{ message.preview.text || (message.imageUrls.length ? message.imageUrls.length + ' 张图像' : '附件消息') }}</p>
            <div v-if="message.imageUrls.length" class="queued-images"><img v-for="(url, index) in message.imageUrls" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" loading="lazy" /></div>
            <span v-if="message.attachmentCount && message.attachmentCount > Math.min(message.imageUrls.length, 2)" class="queued-attachment-count muted small">{{ message.attachmentCount }} 个附件</span>
          </div>
          <div class="queue-actions">
            <button v-if="capabilities?.queueStart" type="button" class="icon-button queue-send" :disabled="disabled || busy || loading" :title="active ? '立即追加到当前任务' : '立即执行'" :aria-label="'立即发送第 ' + (index + 1) + ' 条消息'" @click="actions.send?.(message.id)"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 4v6h11m-4-4 4 4-4 4" /></svg><span>{{ active ? '引导' : '执行' }}</span></button>
            <button type="button" class="icon-button" :disabled="disabled || busy || loading" :aria-label="'删除第 ' + (index + 1) + ' 条消息'" @click="actions.remove(message.id)"><Delete /></button>
            <button v-if="capabilities?.queueEdit || capabilities?.queueReorder && index > 0" type="button" class="icon-button" :disabled="disabled || busy || loading" :aria-label="'第 ' + (index + 1) + ' 条消息更多操作'" aria-haspopup="menu" :aria-expanded="menuMessage === message.id" @click="openMenu(message.id, $event)"><MoreFilled /></button>
          </div>
        </li>
      </ol>
    </CollapseMotion>
  </section>
  <Teleport to="body">
    <div ref="menu" popover="auto" class="composer-menu queue-menu" :class="{ 'desktop-queue-menu': desktop }" role="menu" aria-label="待执行消息操作" :style="menuPosition" @toggle="($event as ToggleEvent).newState === 'closed' && (menuMessage = '')" @keydown="menuKeys">
      <template v-if="menuRow">
        <button v-if="capabilities?.queueEdit" type="button" role="menuitem" @click="edit(menuRow)"><EditPen />编辑消息</button>
        <button v-if="capabilities?.queueReorder && menuIndex > 0" type="button" role="menuitem" @click="move(menuIndex)"><ArrowUp />上移消息</button>
      </template>
    </div>
  </Teleport>
  <NativeSheet :open="editingOpen" labelledby="queue-edit-title" panel-class="settings-modal" :dismissible="!busy" @close="closeEditor" @after-close="editing = undefined">
    <form v-if="editing" class="queue-edit-form" :aria-busy="busy" @submit.prevent="save">
      <header class="modal-heading"><h2 id="queue-edit-title">编辑待执行消息</h2><button type="button" class="icon-button" aria-label="关闭队列编辑" :disabled="busy" @click="closeEditor"><Close /></button></header>
      <div v-if="editing.contexts.length" class="queued-contexts" aria-label="消息引用"><span v-for="context in editing.contexts" :key="context.mention" :title="context.label">{{ context.label }}</span></div>
      <textarea v-model="editing.prompt" aria-label="待执行内容" aria-describedby="queue-edit-hint" class="queue-editor" :disabled="disabled || busy" autofocus />
      <div v-if="rows.find(message => message.id === editing?.id)?.imageUrls.length" class="queued-images"><img v-for="(url, index) in rows.find(message => message.id === editing?.id)?.imageUrls" :key="url" :src="url" :alt="'待执行图片 ' + (index + 1)" /></div>
      <p id="queue-edit-hint" class="muted small">保存时保留消息引用与已附图片。</p>
      <div v-if="!editingMessage" class="queue-edit-recovery" role="status"><p>此消息已执行或移除。当前输入仍保留，可复制后关闭。</p></div>
      <div v-else-if="editingChanged" class="queue-edit-recovery" role="status">
        <p>队列已更新，请核对最新内容。你的输入仍保留在上方。</p>
        <details open><summary>队列中的最新内容</summary>
          <div v-if="latestContent.contexts.length" class="queued-contexts"><span v-for="context in latestContent.contexts" :key="context.mention">{{ context.label }}</span></div>
          <p class="queue-latest-text">{{ latestContent.text || '附件消息' }}</p>
        </details>
        <p class="muted small">继续编辑会采用最新引用与附件，正文保留你的输入。</p>
        <button type="button" class="secondary-button" :disabled="disabled || busy" @click="keepEditing">保留输入，继续编辑</button>
      </div>
      <p v-if="error" role="alert" class="queue-error">{{ error }}</p>
      <div class="queue-edit-actions"><button type="button" class="secondary-button" :disabled="busy" @click="closeEditor">取消</button>
      <button type="submit" class="primary-button" :disabled="disabled || busy || !editingMessage || editingChanged"><Loading v-if="busy" class="is-spin" />{{ busy ? '正在保存…' : '保存' }}</button></div>
    </form>
  </NativeSheet>
</template>

<style scoped>
.message-queue { flex-shrink: 1; width: calc(100% - 24px); max-width: 780px; min-width: 0; margin: 0 auto -1px; padding: 0 8px; border: 1px solid var(--border); border-bottom: 0; border-radius: 20px 20px 0 0; background: var(--page); color: var(--text); overflow: auto; max-height: 36dvh; }
.queue-toggle { display: flex; align-items: center; justify-content: space-between; width: 100%; min-height: 44px; padding: 8px 4px; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 400; text-align: left; }
.queue-toggle span { display: inline-flex; align-items: center; gap: 7px; }
.queue-toggle svg { width: 16px; height: 16px; }
.queue-toggle > svg { transition: transform .2s; }
.queue-toggle > svg.expanded { transform: rotate(180deg); }
.queue-count { color: var(--signal); font-variant-numeric: tabular-nums; }
.queue-list { list-style: none; margin: 0; padding: 0; }
.queue-row { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.queue-actions { display: flex; flex: none; flex-wrap: nowrap; justify-content: flex-end; gap: 0; }
.queue-actions .icon-button { width: 44px; min-width: 44px; height: 44px; border-radius: 8px; color: var(--muted); }
.queue-actions .icon-button > svg { width: 14px; height: 14px; }
.queue-actions .queue-send { display: inline-flex; width: auto; gap: 4px; padding-inline: 8px; background: transparent; font: inherit; font-size: 12px; }
.queue-actions .icon-button:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.queue-error { color: var(--muted); }
.queue-edit-form { display: flex; flex-direction: column; gap: 16px; }
.queue-edit-form > p { margin: 0; }
.queue-edit-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.queue-edit-actions .primary-button { margin: 0; }
.queue-edit-actions button:disabled { opacity: .45; cursor: default; }
.queue-editor { width: 100%; min-height: 120px; padding: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--sidebar); color: var(--text); font: inherit; resize: vertical; }
.queued-content { display: flex; align-items: center; flex: 1; flex-wrap: wrap; min-width: 0; gap: 4px 8px; padding-block: 4px; }
.queued-content p { flex: 1; min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; line-height: 20px; }
.queued-contexts { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; color: var(--muted); font-size: 12px; }
.queued-content > .queued-contexts { order: -2; flex-basis: 100%; }
.queued-attachment-count { flex: none; white-space: nowrap; }
.queued-contexts > span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 6px; background: var(--panel); }
.queue-edit-recovery { display: grid; gap: 8px; min-width: 0; }
.queue-edit-recovery p { margin: 0; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.queue-edit-recovery summary { min-height: 44px; padding-block: 12px; cursor: pointer; }
.queue-edit-recovery details { max-height: 24dvh; overflow: auto; }
.queue-edit-recovery .queue-latest-text { white-space: pre-wrap; }
.queue-edit-recovery > button { min-height: 44px; }
.queued-images { display: flex; flex-wrap: wrap; gap: 8px; margin-block: 8px; }
.queued-images img { width: 80px; height: 80px; object-fit: cover; border: 1px solid var(--border); border-radius: 8px; }
.message-queue > p, .message-queue .muted { overflow-wrap: anywhere; }
.desktop-queue .queue-row { min-height: 36px; }
.queue-row-icon { flex: none; width: 16px; height: 16px; color: var(--muted); }
.desktop-queue .queued-content p { font-size: 13px; }
.queued-content .queued-images { order: -1; flex: none; gap: 4px; margin: 0; }
.queued-content .queued-images img { width: 24px; height: 24px; border-radius: 4px; }
.queued-content .queued-images img:nth-child(n + 3) { display: none; }
.desktop-queue .queue-actions .icon-button { width: 28px; min-width: 28px; height: 28px; border-radius: 6px; }
.desktop-queue .queue-actions .queue-send { width: auto; }
.queue-menu.composer-menu { position: fixed; inset: auto; width: 208px; min-width: 0; max-height: calc(100dvh - 80px); margin: 0; padding: 4px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--text); box-shadow: 0 4px 20px rgb(0 0 0 / .1); backdrop-filter: none; }
.queue-menu.composer-menu button { width: 100%; min-height: 44px; padding: 8px 12px; font-size: 13px; border-radius: 8px; }
.desktop-queue-menu.composer-menu button { min-height: 40px; }
@media (max-width: 360px) { .queue-send > span { display: none; } }
@media (prefers-reduced-motion: reduce) { .queue-toggle > svg { transition: none; } }
@media (pointer: coarse) {
  .desktop-queue .queue-actions .icon-button { min-width: 44px; min-height: 44px; }
  .desktop-queue-menu.composer-menu button { min-height: 44px; }
}
</style>
