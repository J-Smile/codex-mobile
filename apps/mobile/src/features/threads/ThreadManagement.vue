<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { Archive, ArchiveRestore, Check, Copy, Eye, EyeOff, Pencil, Pin, PinOff, Trash2, X } from '@lucide/vue';
import { ContextMenuContent, ContextMenuItem, ContextMenuPortal, ContextMenuRoot, ContextMenuSeparator } from 'reka-ui';
import { ChatDotRound, Close, Delete, FolderOpened, Loading, Top } from '@element-plus/icons-vue';
import { request, threadUrl } from '../../api';
import type { DesktopThread } from '../../types';
import NativeSheet from '../../components/NativeSheet.vue';
import { copyText } from '../conversation/clipboard';
import type { ThreadMenuAnchor } from './ThreadBrowser.vue';

const props = defineProps<{ open: boolean; thread: DesktopThread | null; capabilities: Record<string, boolean>; connected: boolean; anchor?: ThreadMenuAnchor }>();
const emit = defineEmits<{ close: []; 'after-close': []; changed: [value: { threadId: string; title?: string; pinned?: boolean; read?: boolean; archived?: boolean; deleted?: boolean }] }>();
const titleId = useId();
const title = ref('');
const busy = ref('');
const error = ref('');
const confirmingDelete = ref(false);
const renaming = ref(false);
const renameInput = ref<HTMLInputElement>();
const cancelDelete = ref<HTMLButtonElement>();
const pinned = computed(() => typeof props.thread?.pinnedIndex === 'number');
const reference = computed(() => {
  const anchor = props.anchor;
  return anchor && { getBoundingClientRect: () => new DOMRect(anchor.x, anchor.y) };
});
let generation = 0;
const canRename = computed(() => props.connected && props.capabilities.threadRename && !busy.value
  && !!title.value.trim() && title.value.trim() !== props.thread?.title && [...title.value.trim()].length <= 200);
watch([() => props.open, () => props.thread?.id, () => props.anchor], () => {
  generation++;
  title.value = props.thread?.title || '';
  error.value = '';
  renaming.value = false;
  confirmingDelete.value = false;
});
watch(() => props.anchor, (anchor, _, cleanup) => {
  if (!anchor) return;
  const list = anchor.opener.closest('.browser-list');
  const dismiss = () => { if (!busy.value) emit('close'); };
  list?.addEventListener('scroll', dismiss);
  cleanup(() => list?.removeEventListener('scroll', dismiss));
});
onBeforeUnmount(() => { generation++; });

function editName() {
  renaming.value = true;
  void nextTick(() => renameInput.value?.select());
}
function confirmDelete() {
  confirmingDelete.value = true;
  void nextTick(() => cancelDelete.value?.focus());
}
async function copyTitle() {
  if (!props.thread) return;
  const current = generation;
  try {
    await copyText(props.thread.title || '未命名聊天');
    if (current === generation) emit('close');
  } catch (failure) {
    if (current === generation) error.value = (failure as Error).message;
  }
}
function menuShortcut(event: KeyboardEvent) {
  if (renaming.value || confirmingDelete.value || busy.value || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  const key = event.key.toUpperCase();
  if (!['R', 'P', 'U', 'A'].includes(key)) return;
  const item = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[aria-keyshortcuts="' + key + '"]:not([data-disabled])');
  if (!item) return;
  event.preventDefault();
  event.stopPropagation();
  item.click();
}

async function apply(action: 'rename' | 'pin' | 'read' | 'archive' | 'delete') {
  const thread = props.thread;
  const capability = { rename: 'threadRename', pin: 'threadPin', read: 'threadReadState', archive: 'threadArchive', delete: 'threadDelete' }[action];
  if (!props.open || !thread || busy.value || !props.connected || !props.capabilities[capability]
    || (action === 'rename' && !canRename.value) || (action === 'delete' && !confirmingDelete.value)) return;
  const input = action === 'rename' ? { title: title.value.trim() } : action === 'pin' ? { pinned: !pinned.value }
    : action === 'read' ? { read: !!props.anchor && !!thread.isUnread } : action === 'archive' ? { archived: !thread.archived } : { confirm: 'delete-thread' };
  busy.value = action;
  const current = generation;
  error.value = '';
  try {
    const result = await request<{ threadId: string; title?: string; pinned?: boolean; read?: boolean; archived?: boolean; deleted?: boolean }>(threadUrl(thread.id, 'manage') + '?action=' + action, { method: 'POST', body: JSON.stringify(input), timeoutMs: 65_000 });
    if (current === generation) emit('close');
    emit('changed', result);
  } catch (failure) {
    if (current === generation) error.value = (failure as Error).message;
  } finally { busy.value = ''; }
}
</script>

<template>
  <ContextMenuRoot v-if="anchor && thread" :open="open" :modal="false" @update:open="!$event && !busy && emit('close')">
    <ContextMenuPortal :to="anchor.opener.closest('dialog') || 'body'">
      <ContextMenuContent class="thread-context-menu" aria-label="管理聊天" :reference="reference" :collision-padding="8" :aria-busy="!!busy"
        @keydown.capture="menuShortcut" @escape-key-down.prevent="!busy && !$event.isComposing && emit('close')" @close-auto-focus.prevent @contextmenu.prevent>
        <form v-if="renaming" class="rename-inline" @submit.prevent="apply('rename')" @keydown.stop @keydown.esc.prevent="!busy && !$event.isComposing && emit('close')">
          <input ref="renameInput" v-model="title" aria-label="聊天名称" maxlength="200" :disabled="!!busy" autocomplete="off" />
          <button type="submit" :disabled="!canRename" title="保存名称" aria-label="保存名称"><Check /></button>
          <button type="button" :disabled="!!busy" title="取消" aria-label="取消" @click="emit('close')"><X /></button>
        </form>
        <div v-else-if="confirmingDelete" class="thread-delete-confirm" role="group" aria-label="确认删除聊天">
          <p>永久删除“{{ thread.title }}”？其子对话和附属聊天也会删除，无法恢复。</p>
          <div>
            <button ref="cancelDelete" type="button" class="text-button" :disabled="!!busy" @click="emit('close')">取消</button>
            <button type="button" class="text-button destructive" :disabled="!connected || !!busy" @click="apply('delete')">确认删除</button>
          </div>
        </div>
        <template v-else>
          <ContextMenuItem v-if="capabilities.threadRename" :disabled="!connected || !!busy" aria-keyshortcuts="R" @select.prevent="editName"><Pencil />重命名<kbd aria-hidden="true">R</kbd></ContextMenuItem>
          <ContextMenuItem v-if="capabilities.threadPin" :disabled="!connected || !!busy" aria-keyshortcuts="P" @select.prevent="apply('pin')"><component :is="pinned ? PinOff : Pin" />{{ pinned ? '取消置顶' : '置顶' }}<kbd aria-hidden="true">P</kbd></ContextMenuItem>
          <ContextMenuItem v-if="capabilities.threadReadState" :disabled="!connected || !!busy" aria-keyshortcuts="U" @select.prevent="apply('read')"><component :is="thread.isUnread ? EyeOff : Eye" />{{ thread.isUnread ? '标记为已读' : '标记为未读' }}<kbd aria-hidden="true">U</kbd></ContextMenuItem>
          <ContextMenuItem :disabled="!!busy" @select.prevent="copyTitle"><Copy />复制聊天名称</ContextMenuItem>
          <ContextMenuSeparator v-if="capabilities.threadArchive || capabilities.threadDelete" />
          <ContextMenuItem v-if="capabilities.threadArchive" :disabled="!connected || !!busy" aria-keyshortcuts="A" @select.prevent="apply('archive')"><component :is="thread.archived ? ArchiveRestore : Archive" />{{ thread.archived ? '恢复聊天' : '归档' }}<kbd aria-hidden="true">A</kbd></ContextMenuItem>
          <ContextMenuItem v-if="capabilities.threadDelete" class="destructive" :disabled="!connected || !!busy" @select.prevent="confirmDelete"><Trash2 />永久删除</ContextMenuItem>
        </template>
        <p v-if="busy" class="menu-status" role="status"><Loading class="is-spin" />正在处理</p>
        <p v-else-if="error" class="menu-status error-text" role="alert">{{ error }}</p>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
  <NativeSheet v-else :open="open" :labelledby="titleId" :dismissible="!busy" panel-class="settings-modal thread-management" @close="emit('close')" @after-close="emit('after-close')">
    <section>
      <p class="management-title">{{ thread?.title || '未命名聊天' }}</p>
      <header class="modal-heading"><h2 :id="titleId">管理聊天</h2><button type="button" class="icon-button" aria-label="关闭聊天管理" :disabled="!!busy" @click="emit('close')"><Close /></button></header>
      <template v-if="thread">
        <form v-if="capabilities.threadRename" class="thread-rename" @submit.prevent="apply('rename')">
          <label :for="titleId + '-title'">聊天名称</label>
          <input :id="titleId + '-title'" v-model="title" maxlength="200" :disabled="!!busy" autocomplete="off" />
          <button type="submit" class="text-button" :disabled="!canRename"><Loading v-if="busy === 'rename'" class="is-spin" />保存名称</button>
        </form>
        <div class="thread-actions">
          <button v-if="capabilities.threadReadState" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('read')"><span><ChatDotRound />标为未读并返回列表</span><Loading v-if="busy === 'read'" class="is-spin" /></button>
          <button v-if="capabilities.threadPin" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('pin')"><span><Top />{{ pinned ? '取消置顶' : '置顶聊天' }}</span><Loading v-if="busy === 'pin'" class="is-spin" /></button>
          <button v-if="capabilities.threadArchive" type="button" class="settings-row settings-action" :disabled="!connected || !!busy" @click="apply('archive')"><span><FolderOpened />{{ thread.archived ? '恢复聊天' : '归档聊天' }}</span><Loading v-if="busy === 'archive'" class="is-spin" /></button>
          <button v-if="capabilities.threadDelete && !confirmingDelete" type="button" class="settings-row settings-action destructive" :disabled="!connected || !!busy" @click="confirmingDelete = true"><span><Delete />删除聊天</span></button>
        </div>
        <div v-if="confirmingDelete" class="thread-delete-confirm" role="group" aria-label="确认删除聊天">
          <p>永久删除“{{ thread.title }}”？其子对话和附属聊天也会删除，无法恢复。</p>
          <div><button type="button" class="text-button" :disabled="!!busy" @click="confirmingDelete = false">取消</button><button type="button" class="text-button destructive" :disabled="!connected || !!busy" @click="apply('delete')"><Loading v-if="busy === 'delete'" class="is-spin" />确认删除</button></div>
          <p v-if="busy === 'delete'" class="muted small" role="status">等待官方删除结果；如果官方要求确认，请完成确认后等待同步。</p>
        </div>
        <p v-if="!connected" class="muted small" role="status">连接恢复后可管理聊天，已填写的名称会保留。</p>
        <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      </template>
    </section>
  </NativeSheet>
</template>

<style>
/* Reka 把菜单挂到 body 或搜索对话框，定位容器不继承组件的作用域属性。 */
.thread-context-menu {
  width: min(192px, calc(100vw - 16px));
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 5px;
  border-radius: 14px;
  background: var(--page);
  color: var(--text);
  box-shadow: 0 0 0 1px var(--workspace-edge, var(--border)), 0 5px 20px rgb(0 0 0 / .12);
  font-size: 13px;
  outline: none;
  z-index: 70;
}
.thread-context-menu [role="menuitem"] {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 32px;
  padding: 4px 9px;
  border-radius: 8px;
  outline: none;
  user-select: none;
  cursor: default;
}
.thread-context-menu [data-highlighted] { background: var(--hover); }
.thread-context-menu [data-disabled] { opacity: .48; }
.thread-context-menu [role="separator"] { height: 1px; margin: 4px 6px; background: var(--border); }
.thread-context-menu svg { width: 15px; height: 15px; flex: none; stroke-width: 1.7; }
.thread-context-menu kbd { margin-left: auto; font: inherit; font-size: 12px; color: var(--muted); }
.thread-context-menu:has(.rename-inline, .thread-delete-confirm) { width: min(300px, calc(100vw - 16px)); }
.thread-context-menu .rename-inline { display: flex; align-items: center; gap: 3px; padding: 3px; }
.thread-context-menu .rename-inline input { flex: 1; min-width: 0; padding: 6px; font: inherit; border: 1px solid var(--border); border-radius: 6px; background: var(--page); color: var(--text); }
.thread-context-menu .rename-inline button { display: grid; place-items: center; width: 30px; height: 30px; background: transparent; border: 0; border-radius: 6px; }
.thread-context-menu .rename-inline button:hover { background: var(--hover); }
.thread-context-menu .thread-delete-confirm { padding: 0 10px; }
.thread-context-menu .menu-status { display: flex; align-items: center; gap: 6px; margin: 6px 9px; line-height: 1.5; overflow-wrap: anywhere; }
@media (pointer: coarse) {
  .thread-context-menu [role="menuitem"], .thread-context-menu .rename-inline button { min-height: 44px; min-width: 44px; }
}
@media (forced-colors: active) {
  .thread-context-menu, .thread-context-menu [data-highlighted] { outline: 1px solid; }
}
</style>

<style scoped>
.management-title { margin: 0 0 12px; overflow-wrap: anywhere; color: var(--muted); font-size: 14px; }
.thread-rename { display: flex; flex-wrap: wrap; gap: 8px; padding-block: 12px; }
.thread-rename label { width: 100%; margin: 0; font-size: 14px; }
.thread-rename input { flex: 1; min-width: 0; min-height: 44px; font-size: 16px; }
.thread-rename button { flex: none; min-height: 44px; }
.thread-actions { border-block: 1px solid var(--border); }
.thread-actions button { width: 100%; }
.thread-actions button > span { display: flex; align-items: center; gap: 12px; }
.thread-actions svg { width: 18px; height: 18px; }
.destructive { color: var(--error); }
.thread-delete-confirm p { font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.thread-delete-confirm > div { display: flex; justify-content: flex-end; gap: 16px; }
.thread-delete-confirm button { min-height: 44px; }
</style>
