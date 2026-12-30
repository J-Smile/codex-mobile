<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowDown, ArrowRight, ChatDotRound, Close, Loading, Search } from '@element-plus/icons-vue';
import { ChevronRight, LoaderCircle, Pin } from '@lucide/vue';
import type { DesktopThread, Project } from '../../types';
import { relativeTime, type ThreadCatalog } from './useThreadCatalog';

const props = defineProps<{ catalog: ThreadCatalog; recentQuestion?: (id: string) => string | undefined; active: boolean; project?: Project | null; unassigned?: boolean; archived?: boolean; selectedId?: string; desktop?: boolean; searchMode?: boolean; query?: string; autofocus?: boolean; canCreate?: boolean; projects: Project[]; pinnedOpen?: boolean }>();
const emit = defineEmits<{ back: []; select: [thread: DesktopThread]; manage: [thread: DesktopThread, restoreRow: () => Promise<boolean>]; create: []; all: [event: MouseEvent]; 'update:query': [value: string]; 'update:pinnedOpen': [value: boolean] }>();
const { threads, nextCursor, loading, error, stale, statuses, attentionIds, pending, visiblePinIndex, position: scrollTop, resetVersion } = props.catalog;
const list = ref<HTMLElement>();
const searchInput = ref<HTMLInputElement>();
const searchClose = ref<HTMLButtonElement>();
const retryButton = ref<HTMLButtonElement>();
const loadMoreButton = ref<HTMLButtonElement>();
const catalogStatus = ref<HTMLElement>();
const showUpdate = computed(() => !!pending.value && !stale.value);
const viewportHeight = ref(0);
const compact = computed(() => props.desktop && !props.searchMode);
const coarse = ref<boolean>();
const canManageWithKeyboard = computed(() => props.desktop || coarse.value === false);
onMounted(() => {
  const touch = matchMedia('(pointer: coarse)');
  function updatePointer() { coarse.value = touch.matches; }
  updatePointer();
  touch.addEventListener('change', updatePointer);
  onBeforeUnmount(() => touch.removeEventListener('change', updatePointer));
});
const rowHeight = computed(() => {
  if (!props.desktop) return 64;
  if (props.searchMode) return 52;
  return coarse.value ? 46 : 32;
});
const projectLabels = computed(() => {
  const labels = new Map<string, string>();
  for (const project of props.projects) labels.set(project.projectId, project.label);
  return labels;
});
const showProject = computed(() => props.searchMode || (!props.desktop && !props.project && !props.unassigned));
const pinGroups = computed(() => {
  if (props.searchMode || props.archived) return;
  const all = threads.value;
  const pinned: { thread: DesktopThread; order: number }[] = [];
  let recent: DesktopThread[] | undefined;
  for (let index = 0; index < all.length; index++) {
    const thread = all[index];
    const order = visiblePinIndex(thread);
    if (typeof order === 'number') {
      // 遇到首条置顶才分组，无置顶时直接复用目录。
      recent ??= all.slice(0, index);
      pinned.push({ thread, order });
    } else recent?.push(thread);
  }
  if (!recent) return;
  pinned.sort((a, b) => a.order - b.order);
  return { pinned, recent };
});
const rows = computed(() => {
  const groups = pinGroups.value;
  if (!groups) return threads.value;
  const leading: (DesktopThread | null)[] = [null];
  if (props.pinnedOpen !== false) {
    for (const pin of groups.pinned) leading.push(pin.thread);
  }
  return leading.concat(groups.recent);
});
const firstThreadIndex = computed(() => pinGroups.value ? 1 : 0);
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - 5));
const end = computed(() => Math.min(rows.value.length, Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight.value) + 5));
const visibleRows = computed(() => rows.value.slice(start.value, end.value));
const displayRows = computed(() => {
  const states = statuses.value;
  return visibleRows.value.map(thread => {
    const status = thread && states?.get(thread.id);
    const executing = status === '执行中';
    return { thread, executing, attention: executing ? undefined : status };
  });
});
const waitingForQuery = computed(() => props.searchMode && !props.query?.trim());
const preview = ref<{ id: string; left: number; top: number }>();
const previewThread = computed(() => {
  const id = preview.value?.id;
  return visibleRows.value.find(thread => thread?.id === id);
});
const latestQuestion = computed(() => preview.value && props.recentQuestion?.(preview.value.id));
let peekTimer: ReturnType<typeof setTimeout> | undefined;
let previewTarget: HTMLElement | undefined;
let warmUntil = 0;
function hidePreview() {
  clearTimeout(peekTimer);
  previewTarget = undefined;
  if (preview.value) warmUntil = performance.now() + 400;
  preview.value = undefined;
}
function leavePreview(event: PointerEvent) {
  // 鼠标仍停在旧行时，键盘可能已为另一行安排或显示预览。
  if (event.currentTarget === previewTarget) hidePreview();
}
function schedulePreview(event: PointerEvent | FocusEvent, id: string) {
  if (!compact.value || coarse.value || stale.value || !props.active) return;
  const target = event.currentTarget as HTMLElement;
  const keyboard = event instanceof FocusEvent;
  if (keyboard ? !target.matches(':focus-visible') : event.pointerType !== 'mouse' || event.buttons) return;
  if (preview.value?.id === id) return;
  hidePreview();
  previewTarget = target;
  peekTimer = setTimeout(() => {
    if (!target.isConnected || !props.active || !(keyboard ? target.matches(':focus-visible') : target.matches(':hover'))) return hidePreview();
    const rect = target.getBoundingClientRect();
    preview.value = { id, left: Math.max(8, Math.min(rect.right + 8, window.innerWidth - 308)), top: Math.min(rect.top, Math.max(8, window.innerHeight - 170)) };
  }, keyboard ? 200 : performance.now() < warmUntil ? 120 : 550);
}
watch([() => props.active, stale, resetVersion, () => props.selectedId, rowHeight], hidePreview);
onBeforeUnmount(hidePreview);
let pressed = false;
const composing = ref(false);
let pullStart: { x: number; y: number } | undefined;
function updateBrowsing() {
  props.catalog.setBrowsing(scrollTop.value > 4 || pressed || !!list.value?.contains(document.activeElement));
}
function releaseMouse(event: PointerEvent) {
  if (event.pointerType === 'mouse') setPressed(false);
}
function clearPress() {
  pressed = false;
  document.removeEventListener('pointerup', releaseMouse, { capture: true });
  document.removeEventListener('pointercancel', releaseMouse, { capture: true });
}
onBeforeUnmount(clearPress);
function setPressed(value: boolean, pointerType?: string) {
  if (pressed === value) return;
  if (value) {
    pressed = true;
    // 鼠标可能在列表外松开。只在按住期间监听，不捕获指针或改变行点击目标。
    if (pointerType === 'mouse' && !props.searchMode) {
      document.addEventListener('pointerup', releaseMouse, { capture: true });
      document.addEventListener('pointercancel', releaseMouse, { capture: true });
    }
  } else clearPress();
  updateBrowsing();
}
function scrollRowIntoView(element: HTMLElement, index: number, height = element.clientHeight, top = element.scrollTop) {
  const rowTop = index * rowHeight.value;
  const bottom = rowTop + Math.min(rowHeight.value, height);
  if (rowTop < top) element.scrollTop = rowTop;
  else if (bottom > top + height) element.scrollTop = bottom - height;
  else return top;
  // 浏览器可能修正滚动距离，只有移动后才回读实际位置。
  return element.scrollTop;
}
function onScroll(height?: number) {
  const element = list.value;
  if (!element || !props.active) return;
  height ??= element.clientHeight;
  if (!height) return;
  let top = element.scrollTop;
  // 上次定位的滚动通知可能先于缩窗回调读到新高度。位置已变时以用户滚动为准。
  if (height < viewportHeight.value && top === scrollTop.value) {
    const focused = document.activeElement as HTMLElement | null;
    const index = Number(focused?.dataset?.rowIndex);
    if (focused && element.contains(focused) && focused.matches(':focus-visible') && Number.isInteger(index)) {
      const rowTop = index * rowHeight.value;
      if (rowTop >= top && rowTop + rowHeight.value <= top + viewportHeight.value) {
        top = scrollRowIntoView(element, index, height, top);
      }
    }
  }
  syncViewport(element, height, top);
}
function syncViewport(element: HTMLElement, height: number, top = element.scrollTop) {
  // 按键定位和补页也会同步列表。位置未变时保留等待中或已显示的预览。
  if (top !== scrollTop.value) hidePreview();
  scrollTop.value = top;
  viewportHeight.value = height;
  updateBrowsing();
  if (!waitingForQuery.value && !stale.value && !error.value && !loading.value && !props.catalog.retrying && nextCursor.value
    && threads.value.length > 0 && element.scrollHeight - top - height < 240) void props.catalog.load();
}
function select(thread: DesktopThread) { if (!stale.value) emit('select', thread); }
let managementOpener: HTMLButtonElement | undefined;
function manage(thread: DesktopThread, event: MouseEvent | KeyboardEvent) {
  hidePreview();
  if (stale.value) return;
  const opener = event.currentTarget as HTMLButtonElement;
  // 部分桌面 WebView 不派发 contextmenu，按下右键时就打开。随后到达的菜单事件由同一面板接管。
  if (event.type === 'mousedown') event.preventDefault();
  if (event.type === 'contextmenu' && opener === managementOpener) return;
  managementOpener = opener;
  const position = Number(opener.dataset.rowIndex) - firstThreadIndex.value;
  opener.focus({ preventScroll: true });
  // 右键松开时遮罩可能已经接管了指针，列表收不到 pointerup。
  setPressed(false);
  // 原生面板可能先于 after-close 恢复焦点，置顶后原按钮仍在预渲染范围内。
  opener.addEventListener('focus', () => {
    if (props.active && list.value) scrollRowIntoView(list.value, Number(opener.dataset.rowIndex));
  }, { once: true });
  emit('manage', thread, async () => {
    if (managementOpener === opener) managementOpener = undefined;
    if (!props.active || !list.value?.clientHeight) return false;
    if (!stale.value) {
      if (opener.isConnected) {
        opener.focus({ preventScroll: true });
        if (document.activeElement === opener) return true;
      }
      const current = rows.value.findIndex(row => row?.id === thread.id);
      const adjacent = Math.min(position + firstThreadIndex.value, rows.value.length - 1);
      if (await focusRow(current >= 0 ? current : adjacent)) return true;
    }
    const close = searchClose.value;
    if (!close || !props.active) return false;
    // 即使没有相邻行，等待 focusRow 返回时搜索框也可能已获得焦点。
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== opener && !focused.closest?.('dialog:not([open])')) return false;
    close.focus({ preventScroll: true });
    return document.activeElement === close;
  });
}
async function restoreCatalogFocus() {
  await nextTick();
  if (props.active && document.activeElement === document.body) catalogStatus.value?.focus({ preventScroll: true });
}
async function applyUpdate(event: MouseEvent) {
  const restoreFocus = event.detail === 0 && document.activeElement === event.currentTarget;
  props.catalog.applyPending();
  if (restoreFocus) await restoreCatalogFocus();
}
// 推送可以撤回或重新带来更新。主动应用会重置位置，由点击事件区分键盘和指针。
watch([showUpdate, resetVersion], ([, version], [, previous]) => {
  if (version === previous && props.active && document.activeElement === catalogStatus.value) void restoreCatalogFocus();
});
function clearSearch() { emit('update:query', ''); searchInput.value?.focus({ preventScroll: true }); }
function pullBegin(event: TouchEvent) {
  setPressed(true);
  pullStart = !props.desktop && !props.searchMode && list.value?.scrollTop === 0 && event.touches.length === 1 ? { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY } : undefined;
}
function pullEnd(event: TouchEvent) {
  setPressed(false);
  const touch = event.changedTouches[0];
  if (pullStart && touch && touch.clientY - pullStart.y > 80 && Math.abs(touch.clientX - pullStart.x) < 30) void props.catalog.refresh(true);
  pullStart = undefined;
}
function closeSearch(event: KeyboardEvent) {
  hidePreview();
  if (props.searchMode && !composing.value && !event.isComposing && event.keyCode !== 229) emit('back');
}
function resultKeys(event: KeyboardEvent, thread?: DesktopThread) {
  if (!props.active || stale.value || composing.value || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && event.repeat) {
    event.preventDefault();
    return;
  }
  if (thread && canManageWithKeyboard.value && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    event.preventDefault();
    manage(thread, event);
    return;
  }
  if (event.key === 'Enter' && event.target === searchInput.value) {
    const first = rows.value[firstThreadIndex.value];
    if (first) { event.preventDefault(); select(first); }
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (!thread && event.key !== 'ArrowDown') return;
  event.preventDefault();
  const first = firstThreadIndex.value;
  const last = rows.value.length - 1;
  if (last < first) return;
  const index = thread ? Number((event.currentTarget as HTMLButtonElement).dataset.rowIndex) : first - 1;
  if (event.key === 'ArrowUp' && index === first && props.searchMode) { searchInput.value?.focus(); return; }
  if (event.key === 'Home') void focusRow(first);
  else if (event.key === 'End') void focusRow(last);
  else if (event.key === 'ArrowDown') void focusRow(Math.min(last, index + 1));
  else void focusRow(Math.max(first, index - 1));
}
function retry(event: MouseEvent) {
  const fromStart = props.catalog.retryFromStart.value;
  void props.catalog.load(fromStart);
  if (!props.active || props.searchMode || !loading.value || event.detail !== 0 || document.activeElement !== event.currentTarget) return;
  // 首页重试后从目录状态继续，补页仍回到原末行。
  if (fromStart) void restoreCatalogFocus();
  else focusPageEnd();
}
function focusPageEnd() {
  const last = rows.value.length - 1;
  // 所有聊天都折叠时，补页按钮卸载前把键盘焦点交给唯一的置顶标题。
  if (rows.value[last] === null) {
    list.value?.querySelector<HTMLButtonElement>('.pinned-heading')?.focus();
    return;
  }
  void focusRow(last);
}
async function focusRow(index: number) {
  const element = list.value;
  const row = rows.value[index];
  if (!element || !row) return false;
  const expectedFocus = document.activeElement;
  const fromRetry = expectedFocus === retryButton.value;
  const height = element.clientHeight;
  const top = scrollRowIntoView(element, index, height);
  if (props.active && height) syncViewport(element, height, top);
  await nextTick();
  if (document.activeElement !== expectedFocus && document.activeElement !== document.body) return true;
  if (!props.active || stale.value || rows.value[index]?.id !== row.id) return false;
  // 错误区换成较矮的加载提示后，浏览器可能已调低滚动位置。回焦前同步，避免迟到的滚动事件取消预览。
  if (fromRetry) scrollTop.value = element.scrollTop;
  const button = element.querySelector<HTMLButtonElement>('[data-row-index="' + index + '"]');
  button?.focus({ preventScroll: true });
  return !!button && document.activeElement === button;
}
watch(list, (element, _, cleanup) => {
  if (!element) return;
  let positioned = false;
  function measure() {
    if (!element || !props.active) return;
    const height = element.clientHeight;
    if (!height) return;
    if (preview.value) hidePreview();
    // 手机搜索弹层刚挂载时还不可见，等列表有真实高度再恢复原位置。
    if (!positioned) {
      element.scrollTop = scrollTop.value;
      positioned = true;
      syncViewport(element, height);
    } else onScroll(height);
  }
  const observer = new ResizeObserver(measure); observer.observe(element);
  measure(); cleanup(() => observer.disconnect());

  // 短窗下侧栏外层可以单独滚动，固定定位的预览不会随聊天行移动。
  if (!compact.value) return;
  const navigation = element.parentElement?.closest('.navigation-content');
  if (!navigation) return;
  let navigationTop = navigation.scrollTop;
  const onNavigationScroll = () => {
    const top = navigation.scrollTop;
    if (top !== navigationTop) hidePreview();
    navigationTop = top;
  };
  navigation.addEventListener('scroll', onNavigationScroll);
  cleanup(() => navigation.removeEventListener('scroll', onNavigationScroll));
}, { flush: 'post' });
// 从页脚反向 Tab 到“继续查看”时，浏览器滚到按钮就可能触发补页。
watch(loading, busy => {
  if (busy && props.active && loadMoreButton.value?.matches(':focus-visible') && !props.catalog.retryFromStart.value) {
    focusPageEnd();
  }
});
// 手动重试或目录自行恢复时，在按钮禁用或卸载前交还键盘焦点。
watch(() => props.searchMode && !!error.value && !loading.value, canRetry => {
  if (!canRetry && props.active && document.activeElement === retryButton.value) {
    searchInput.value?.focus({ preventScroll: true });
  }
});
// 等待时可以滚动旧结果。新结果或重试入口出现时回到顶部，同词补页保留位置。
watch([resetVersion, stale, () => stale.value && !!error.value], () => {
  if (stale.value && !error.value && list.value) {
    // 目录已为新词重置位置，旧结果仍按当前滚动窗口展示。
    scrollTop.value = list.value.scrollTop;
    return;
  }
  scrollTop.value = 0;
  if (list.value) list.value.scrollTop = 0;
  // 后续快照可能先于浏览器的 scroll 事件到达。
  updateBrowsing();
});
// 折叠置顶会缩短列表。新页也全部折叠时，行数不变，不再连续补页。
watch([() => rows.value.length, rowHeight], () => { if (props.active) void nextTick(onScroll); });
watch(() => props.active, active => {
  if (!active) {
    clearPress();
    // Tab 滚到重试按钮后可能立即打开搜索，停用前记下尚未收到滚动通知的位置。
    if (list.value?.clientHeight) scrollTop.value = list.value.scrollTop;
    return;
  }
  void nextTick(() => {
    const element = list.value;
    if (!element || !props.active) return;
    element.scrollTop = scrollTop.value;
    const height = element.clientHeight;
    if (height) syncViewport(element, height);
  });
});
onMounted(() => { if (props.searchMode && props.autofocus) searchInput.value?.focus({ preventScroll: true }); });
</script>

<template>
  <section :class="['thread-browser', { 'desktop-catalog': desktop, 'search-catalog': searchMode }]" :style="{ '--catalog-row-height': rowHeight + 'px' }" :aria-label="searchMode ? '搜索聊天' : archived ? '已归档聊天' : '聊天列表'" @keydown.esc.stop.prevent="closeSearch">
    <div v-if="searchMode" class="browser-search">
      <input ref="searchInput" :value="query" type="search" :autofocus="autofocus" autocomplete="off" :aria-label="archived ? '搜索归档聊天' : '搜索聊天'" :placeholder="archived ? '搜索归档聊天' : '搜索聊天'" maxlength="200" @compositionstart="composing = true" @compositionend="composing = false; emit('update:query', ($event.target as HTMLInputElement).value)" @input="!composing && emit('update:query', ($event.target as HTMLInputElement).value)" @keydown="resultKeys" />
      <button v-if="query" type="button" class="icon-button" aria-label="清空聊天搜索" @mousedown.prevent @click="clearSearch"><Close /></button>
      <button ref="searchClose" type="button" :autofocus="!autofocus" class="icon-button search-close" :aria-label="desktop ? '关闭搜索' : '取消搜索'"
        @keydown.enter="$event.repeat && !composing && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="emit('back')"><Close v-if="desktop" /><span v-else>取消</span></button>
    </div>
    <p v-if="searchMode" class="search-scope">
      <span>当前电脑 · 全部项目 · {{ archived ? '已归档' : '未归档' }}</span>
      <span role="status">{{ stale && !error ? '正在搜索…' : '' }}</span>
    </p>
    <div v-if="!searchMode" class="catalog-status-bar">
      <button v-if="showUpdate" ref="catalogStatus" class="catalog-update text-button" type="button" @click="applyUpdate">列表有更新<ArrowDown aria-hidden="true" /></button>
      <span v-else ref="catalogStatus" class="catalog-label" tabindex="-1">{{ archived ? '已归档' : '最近活动' }}</span>
      <span v-if="!archived && threads.length && !stale && !pending" class="catalog-count">{{ !statuses ? '待同步' : attentionIds?.size ? '已核对范围 · ' + attentionIds.size + ' 个待处理' : '' }}</span>
    </div>
    <Teleport to="body">
      <aside v-if="preview && previewThread" class="thread-preview" aria-hidden="true" :style="{ left: preview.left + 'px', top: preview.top + 'px' }">
        <strong>{{ previewThread.title || '未命名聊天' }}</strong>
        <span>{{ projectLabels.get(previewThread.projectId || '') || '未分配项目' }}</span>
        <span v-if="previewThread.cwd" dir="auto">{{ previewThread.cwd }}</span>
        <span v-if="latestQuestion">上次阅读 · {{ latestQuestion }}</span>
        <footer><b>{{ statuses?.get(preview.id) || (!statuses && !archived ? '状态待同步' : previewThread.isUnread ? '有未读回复' : '') }}</b>
          <time v-if="previewThread.updatedAt">{{ relativeTime(previewThread.updatedAt) }}</time></footer>
      </aside>
    </Teleport>
    <div ref="list" class="browser-list" :aria-busy="loading || (stale && !error)" @scroll.passive="onScroll()" @focusin="updateBrowsing" @focusout="nextTick(updateBrowsing)" @pointerdown="setPressed(true, $event.pointerType)" @pointerup="setPressed(false)" @pointercancel="setPressed(false)" @touchstart.passive="pullBegin" @touchend.passive="pullEnd" @touchcancel.passive="pullStart = undefined; setPressed(false)">
      <p v-if="waitingForQuery" class="browser-status">输入聊天名称</p>
      <!-- 保持虚拟列表总高度，避免替换可见行时浏览器把滚动位置截短。 -->
      <nav v-else aria-label="聊天列表" :class="{ 'results-stale': stale }" :inert="stale" :style="{ height: rows.length * rowHeight + 'px', paddingTop: start * rowHeight + 'px' }">
        <template v-for="({ thread, executing, attention }, index) in displayRows" :key="thread?.id ?? 'pinned-heading'">
          <button v-if="!thread" type="button" class="pinned-heading" :aria-expanded="pinnedOpen !== false" @keydown.enter="$event.repeat && $event.preventDefault()" @click="emit('update:pinnedOpen', pinnedOpen === false)"><span><Pin v-if="desktop" aria-hidden="true" />置顶</span><component :is="desktop ? ChevronRight : ArrowRight" :class="{ expanded: pinnedOpen !== false }" aria-hidden="true" /></button>
          <div v-else class="catalog-row" :class="{ 'last-pin': desktop && pinnedOpen !== false && start + index === pinGroups?.pinned.length }">
            <button type="button" :data-row-index="start + index" :data-current-thread="!desktop && selectedId === thread.id ? '' : undefined" :class="['thread-button', 'browser-thread', { selected: desktop && selectedId === thread.id }]" :aria-current="desktop && selectedId === thread.id ? 'true' : undefined" :aria-description="desktop && thread.isUnread ? '有未读回复' : undefined" :aria-keyshortcuts="canManageWithKeyboard ? 'Shift+F10 ContextMenu' : undefined" :title="!compact || coarse ? thread.title : undefined" @pointermove="schedulePreview($event, thread.id)" @focus="schedulePreview($event, thread.id)" @pointerleave="leavePreview" @blur="hidePreview" @pointerdown="hidePreview" @mousedown.right="desktop && manage(thread, $event)" @contextmenu.prevent="manage(thread, $event)" @keydown="resultKeys($event, thread)" @click="select(thread)">
              <ChatDotRound v-if="!desktop" class="browser-thread-icon" aria-hidden="true" />
              <span class="browser-thread-copy">
                <span class="thread-title">{{ thread.title || '未命名聊天' }}</span>
                <small v-if="showProject || attention">
                  <strong v-if="attention" class="thread-attention" :class="{ approval: attention === '待审批' }">{{ attention }}</strong>
                  <span v-if="showProject">{{ projectLabels.get(thread.projectId || '') || '未分配项目' }}</span>
                </small>
              </span>
              <span class="browser-thread-detail">
                <span v-if="executing" class="thread-executing" title="执行中"><LoaderCircle v-if="desktop" class="is-spin" :size="14" aria-hidden="true" /><span :class="{ 'sr-only': desktop }">执行中</span></span>
                <span v-if="!desktop && thread.isUnread" class="thread-unread" title="有未读回复"><span class="sr-only">有未读回复</span></span>
                <time v-if="!compact && thread.updatedAt">{{ relativeTime(thread.updatedAt) }}</time>
              </span>
            </button>
          </div>
        </template>
      </nav>
      <div v-if="error" class="browser-state browser-error">
        <p role="alert">{{ error }}{{ stale ? '，结果尚未更新' : '' }}</p>
        <button ref="retryButton" type="button" class="secondary-button" :disabled="loading" @mousedown="searchMode && $event.preventDefault()" @click="retry">重试</button>
      </div>
      <p v-else-if="loading && !stale" class="browser-status" role="status"><Loading class="is-spin" />{{ threads.length ? '正在加载…' : '正在读取聊天…' }}</p>
      <div v-else-if="!waitingForQuery && !stale && !threads.length && !nextCursor" class="browser-state">
        <component :is="searchMode ? Search : ChatDotRound" aria-hidden="true" />
        <p role="status">{{ searchMode ? '没有找到匹配的聊天' : archived ? '没有已归档聊天' : project || unassigned ? '这个项目还没有聊天' : '还没有聊天' }}</p>
        <button v-if="!searchMode && !archived && canCreate" type="button" class="secondary-button" @keydown.enter="resultKeys" @click="emit('create')">新聊天</button>
        <p v-else-if="!searchMode && !archived && !canCreate">请在桌面 Codex 中创建聊天。</p>
        <button v-if="project || unassigned" type="button" class="text-button" @click="emit('all', $event)">查看全部项目</button>
      </div>
      <button v-else-if="!waitingForQuery && !stale && nextCursor && !loading" ref="loadMoreButton" class="browser-status text-button load-more" type="button" @click="catalog.load()">继续查看更早聊天</button>
      <p v-else-if="!desktop && !waitingForQuery && !stale && threads.length && !nextCursor" class="browser-status">已显示全部聊天</p>
    </div>
    <footer v-if="searchMode" class="search-footer"><span>仅搜索聊天名称</span><span class="search-keyboard-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭</span></footer>
  </section>
</template>

<style scoped>
.catalog-row { display: flex; align-items: center; flex: none; height: var(--catalog-row-height); }
.catalog-row > .browser-thread { flex: 1; min-width: 0; }
.browser-list nav { display: flex; flex-direction: column; }
.browser-thread-detail { display: flex; flex: none; flex-direction: column; align-items: flex-end; gap: 3px; }
.browser-thread-icon { width: 18px; height: 18px; flex: none; }
.browser-thread-detail time { color: var(--muted); font-size: 10px; font-weight: 400; }
.browser-thread-detail .thread-executing { width: auto; font-size: 11px; }
.pinned-heading { display: flex; align-items: center; justify-content: space-between; height: var(--catalog-row-height); width: 100%; padding: 8px 10px; border: 0; background: transparent; color: var(--muted); text-align: left; font-size: 13px; flex: none; }
.pinned-heading svg { width: 14px; height: 14px; }
.pinned-heading .expanded { transform: rotate(90deg); }
.search-scope { display: flex; justify-content: space-between; gap: 8px; margin: 0; padding: 10px 24px; color: var(--muted); font-size: 12px; }
.browser-list:has(> .results-stale) { display: flex; flex-direction: column; }
.results-stale { flex: none; opacity: .55; }
.results-stale + .browser-error { order: -1; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; }
.browser-error .secondary-button { flex: none; }
.catalog-count { margin-left: auto; }
.catalog-status-bar { display: flex; align-items: center; min-height: 44px; padding-inline: var(--catalog-inset); color: var(--muted); font-size: 12px; flex: none; }
.catalog-label:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.catalog-update { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; flex: none; }
.catalog-update svg { width: 14px; height: 14px; }
.load-more { width: 100%; }

.browser-thread-copy { flex: 1; display: grid; min-width: 0; gap: 2px; text-align: start; }
.browser-thread-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; font-weight: 400; }
.thread-attention { color: var(--text); font-weight: 600; }
.thread-preview { position: fixed; z-index: 38; pointer-events: none; width: min(296px, 90vw); max-height: min(162px, 95vh); overflow: hidden; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--text); box-shadow: 0 6px 22px rgb(0 0 0 / .12); font-size: 13px; }
.thread-preview strong { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; line-height: 20px; margin-bottom: 6px; }
.thread-preview span { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.thread-preview span, .thread-preview footer { color: var(--muted); font-size: 12px; line-height: 19px; }
.thread-preview footer { display: flex; justify-content: space-between; margin-top: 8px; }
.thread-preview b { color: var(--link, var(--signal)); font-weight: 500; }
.thread-browser .thread-attention.approval { color: color-mix(in srgb, #cf8618 70%, var(--text)); }
.thread-attention + span { margin-inline-start: 6px; }
.thread-browser.desktop-catalog { --catalog-inset: 12px; }
.desktop-catalog .browser-list .browser-thread { min-height: calc(var(--catalog-row-height) - 2px); height: calc(var(--catalog-row-height) - 2px); gap: 6px; }
.desktop-catalog .last-pin:not(:last-child) { box-shadow: inset 0 -1px var(--border); }
.desktop-catalog .pinned-heading span { display: inline-flex; align-items: center; gap: 6px; }
.desktop-catalog .pinned-heading { font-size: 12px; font-weight: 500; }
.desktop-catalog .browser-thread-copy { display: flex; align-items: center; gap: 6px; }
.desktop-catalog .browser-thread-copy small { flex: none; font-size: 12px; }
.desktop-catalog .thread-attention { color: var(--link, var(--signal)); }
.desktop-catalog .thread-executing { padding: 0; color: var(--link, var(--signal)); background: transparent; }
.desktop-catalog .thread-executing svg { width: 14px; height: 14px; }
.desktop-catalog .thread-executing::before { content: none; }
@media (prefers-reduced-motion: reduce) { .desktop-catalog .thread-executing svg { animation: none; } }
.desktop-catalog .catalog-status-bar { min-height: var(--catalog-row-height); padding-inline: 18px; }
.desktop-catalog .catalog-update { min-height: var(--catalog-row-height); padding-block: 0; }
.desktop-catalog .browser-thread-detail time { font-size: 11px; font-variant-numeric: tabular-nums; }
.desktop-catalog .browser-thread-detail:empty { display: none; }
.thread-browser { --catalog-inset: clamp(16px, 5vw, 24px); display: flex; flex: 1; flex-direction: column; min-height: 0; height: 100%; background: var(--sidebar); }
.browser-search { display: flex; align-items: center; gap: 8px; min-height: 46px; margin: 6px var(--catalog-inset) 0; padding-left: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--muted); }
.browser-search > svg { width: 16px; height: 16px; }
.browser-search input { flex: 1; min-width: 0; width: 100%; min-height: 44px; padding: 8px 12px 8px 0; border: 0; outline: 0; background: transparent; color: var(--text); font-size: 16px; }
input::-webkit-search-cancel-button { display: none; }
.browser-search:focus-within { border-color: var(--signal); outline: 2px solid var(--signal); outline-offset: 1px; }
.browser-search input:focus-visible { outline: 0; }
.browser-list { flex: 1; min-height: 0; overflow-y: auto; margin-top: 0; padding: 0 var(--catalog-inset) max(12px, var(--safe-bottom-visible)); overscroll-behavior-y: contain; overflow-anchor: none; }
.browser-list .browser-thread { position: relative; flex: 1; height: var(--catalog-row-height); min-height: var(--catalog-row-height); max-height: var(--catalog-row-height); padding-inline: 10px; }
.browser-thread:focus-visible { outline-offset: -3px; }
.browser-thread.selected { background: var(--sd-navigation, var(--signal-soft)); color: var(--signal); }
.browser-thread .browser-thread-icon { color: var(--muted); }
.browser-thread.selected .browser-thread-icon { color: var(--signal); }
.browser-state { display: grid; justify-items: start; gap: 12px; padding: clamp(12px, 5vw, 24px) 12px; color: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.browser-state p { margin: 0; }
.browser-state > svg { width: 38px; height: 38px; padding: 10px; border-radius: 12px; background: var(--signal-soft); color: var(--signal); }
.browser-error { color: var(--error); }
.browser-state .secondary-button { min-height: 44px; font-size: 14px; }
.browser-status { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; margin: 0; color: var(--muted); font-size: 12px; }
.browser-status svg { width: 14px; height: 14px; }
.search-catalog { background: var(--page); }
.search-catalog .browser-search { flex: none; min-height: 68px; margin: 0; padding: 8px 16px 8px 24px; border: 0; border-bottom: 1px solid var(--border); border-radius: 0; background: var(--sd-navigation, transparent); }
.search-catalog .browser-search:focus-within { outline: 0; }
.search-catalog .browser-search input { padding-block: 12px; font-size: 20px; }
.search-catalog .browser-search input:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; border-radius: 6px; }
.search-catalog .browser-search .icon-button { color: var(--muted); }
.search-catalog .browser-list { margin: 0; padding: 0 8px 8px; }
.search-catalog .browser-thread { gap: 12px; padding-inline: 16px; border-radius: 10px; }
.search-catalog .browser-thread-copy { display: flex; align-items: center; gap: 20px; }
.search-catalog .thread-title { flex: 1; min-width: 0; font-size: 15px; font-weight: 400; }
.search-catalog .browser-thread-copy small { max-width: 28%; font-size: 12px; }
.search-catalog .browser-thread.selected { background: var(--sd-navigation, var(--signal-soft)); color: var(--text); }
.search-catalog .browser-thread:hover, .search-catalog .browser-thread:focus-visible { background: var(--hover); }
.search-catalog .browser-thread-icon { width: 18px; height: 18px; flex: none; }
.search-footer { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 10px 24px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
.search-keyboard-hint { display: flex; align-items: center; gap: 6px; }
.search-keyboard-hint kbd { font: inherit; }
.thread-browser:not(.desktop-catalog) .search-close { font-size: 15px; color: var(--text); }
.thread-browser:not(.desktop-catalog) .thread-title { font-size: 16px; line-height: 22px; font-weight: 500; }
.thread-browser:not(.desktop-catalog) .browser-thread:has(.thread-unread) .thread-title { font-weight: 650; }
.thread-browser:not(.desktop-catalog) .browser-thread-copy small { font-size: 12px; line-height: 16px; }
.thread-browser:not(.desktop-catalog) .browser-thread-detail { flex-direction: row; align-items: center; gap: 5px; }
.thread-browser:not(.desktop-catalog) .browser-thread-detail time { font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 480px) {
  .thread-browser:not(.desktop-catalog) .browser-thread {
    display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; grid-template-rows: 22px 18px;
    grid-template-areas: "icon title title" "icon context details"; align-content: center; gap: 3px 10px;
  }
  .thread-browser:not(.desktop-catalog) .browser-thread-icon { grid-area: icon; }
  .thread-browser:not(.desktop-catalog) .browser-thread-copy { display: contents; }
  .thread-browser:not(.desktop-catalog) .thread-title { grid-area: title; }
  .thread-browser:not(.desktop-catalog) .browser-thread-copy small { grid-area: context; }
  .thread-browser:not(.desktop-catalog) .browser-thread-detail { grid-area: details; }
}
@media (max-width: 640px) {
  .search-catalog .browser-search { min-height: 60px; padding-inline: 16px 8px; }
  .search-catalog .browser-search input { font-size: 18px; }
  .search-catalog .browser-thread-copy { display: grid; gap: 2px; }
  .search-catalog .browser-thread-copy small { max-width: 100%; }
  .search-scope, .search-footer { padding-inline: 16px; }
  .search-keyboard-hint { display: none; }
}
@container chat-search (max-height: 320px) {
  .search-catalog .browser-search { min-height: 48px; padding-block: 2px; }
  .search-catalog .browser-search input { padding-block: 6px; font-size: 16px; }
  .search-scope { padding-block: 4px; }
  .results-stale + .browser-error { padding-block: 0; }
  .search-footer { display: none; }
}
@container chat-search (max-height: 150px) and (min-width: 500px) {
  .search-catalog:not(.desktop-catalog) { display: grid; grid-template: auto minmax(0, 1fr) / auto minmax(0, 1fr); }
  .search-catalog:not(.desktop-catalog) .search-scope {
    grid-area: 1 / 1;
    flex-direction: column;
    justify-content: center;
    gap: 0;
    padding-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .search-catalog:not(.desktop-catalog) .browser-list { grid-column: 1 / -1; }
}
</style>
