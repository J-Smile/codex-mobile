<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ArrowDown, ArrowRight, ChatDotRound, Close, Loading, Search } from '@element-plus/icons-vue';
import { ChevronRight, Folder, FolderOpen, ListTree, LoaderCircle, Pin } from '@lucide/vue';
import type { DesktopThread, Project } from '../../types';
import { relativeTime, type ThreadCatalog } from './useThreadCatalog';

const props = defineProps<{ catalog: ThreadCatalog; recentQuestion?: (id: string) => string | undefined; active: boolean; project?: Project | null; unassigned?: boolean; archived?: boolean; selectedId?: string; desktop?: boolean; searchMode?: boolean; query?: string; autofocus?: boolean; canCreate?: boolean; projects: Project[]; pinnedOpen?: boolean }>();
const emit = defineEmits<{ back: []; select: [thread: DesktopThread]; manage: [thread: DesktopThread, restoreRow: () => Promise<boolean>]; create: []; all: [event: MouseEvent]; 'update:query': [value: string]; 'update:pinnedOpen': [value: boolean] }>();
const { threads, nextCursor, loading, error, stale, statuses, attentionIds, pending, visiblePinIndex, position: recentPosition, resetVersion } = props.catalog;
const list = ref<HTMLElement>();
const searchInput = ref<HTMLInputElement>();
const searchClose = ref<HTMLButtonElement>();
const retryButton = ref<HTMLButtonElement>();
const loadMoreButton = ref<HTMLButtonElement>();
const catalogStatus = ref<HTMLElement>();
const showUpdate = computed(() => !!pending.value && !stale.value);
const viewportHeight = ref(0);
const compact = computed(() => props.desktop && !props.searchMode);
// 首次渲染就用实际行高，避免重开目录时再次换算已保存的触屏位置。
const touch = matchMedia('(pointer: coarse)');
const coarse = ref(touch.matches);
const canManageWithKeyboard = computed(() => props.desktop || !coarse.value);
function updatePointer() { coarse.value = touch.matches; }
onMounted(() => touch.addEventListener('change', updatePointer));
onBeforeUnmount(() => touch.removeEventListener('change', updatePointer));
const rowHeight = computed(() => {
  if (!props.desktop) return 64;
  if (props.searchMode) return 52;
  return coarse.value ? 46 : 32;
});
type ProjectGroup = { projectId: string; items: DesktopThread[] };
type CatalogRow = DesktopThread | ProjectGroup | null;
const canGroup = computed(() => !props.searchMode && !props.archived && !props.project && !props.unassigned);
const grouped = ref(false);
const collapsed = ref(new Set<string>());
// 按项目查看时保留最近活动的书签，不能把分组标题的偏移写回普通目录。
const groupPosition = ref(0);
const scrollTop = computed({
  get: () => grouped.value ? groupPosition.value : recentPosition.value,
  set(value) {
    if (grouped.value) groupPosition.value = value;
    else recentPosition.value = value;
  },
});
watch(canGroup, allowed => {
  if (!allowed) {
    grouped.value = false;
    collapsed.value.clear();
  }
});
const projectsById = computed(() => new Map(props.projects.map(project => [project.projectId, project])));
function projectName(id?: string | null) {
  return id ? projectsById.value.get(id)?.label || '未知项目' : '未分配项目';
}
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
  return { pinned: pinned.map(pin => pin.thread), recent };
});
const projectGroups = computed(() => {
  const groups = new Map<string, ProjectGroup>();
  for (const thread of pinGroups.value?.recent ?? threads.value) {
    const id = thread.projectId ?? '';
    let group = groups.get(id);
    if (!group) {
      group = { projectId: id, items: [] };
      groups.set(id, group);
    }
    group.items.push(thread);
  }
  return groups;
});
const rows = computed<CatalogRow[]>(() => {
  const groups = pinGroups.value;
  const result: CatalogRow[] = [];
  if (groups) {
    result.push(null);
    if (props.pinnedOpen !== false) result.push(...groups.pinned);
  }
  if (!grouped.value) return groups ? result.concat(groups.recent) : threads.value;
  for (const group of projectGroups.value.values()) {
    result.push(group);
    if (isExpanded(group)) result.push(...group.items);
  }
  return result;
});
function rowKey(row: CatalogRow) {
  if (!row) return 'pinned-heading';
  return 'items' in row ? 'project:' + row.projectId : 'thread:' + row.id;
}
function isExpanded(row: ProjectGroup | null) {
  return row ? !collapsed.value.has(row.projectId) : props.pinnedOpen !== false;
}
const firstThreadIndex = computed(() => pinGroups.value ? 1 : 0);
const lastPin = computed(() => props.pinnedOpen === false ? 0 : pinGroups.value?.pinned.length ?? 0);
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - 5));
const end = computed(() => Math.min(rows.value.length, Math.ceil((scrollTop.value + viewportHeight.value) / rowHeight.value) + 5));
const visibleRows = computed(() => rows.value.slice(start.value, end.value));
const displayRows = computed(() => {
  const states = statuses.value;
  return visibleRows.value.map(row => {
    if (row && !('items' in row)) {
      const status = states?.get(row.id);
      const executing = status === '执行中';
      return { thread: row, executing, attention: executing ? undefined : status };
    }
    const items = row ? row.items : pinGroups.value!.pinned;
    const expanded = isExpanded(row);
    let waiting = 0;
    let running = 0;
    if (!expanded && states?.size) {
      for (const item of items) {
        const status = states.get(item.id);
        if (status === '执行中') running++;
        else if (status) waiting++;
      }
    }
    const name = row ? projectName(row.projectId) : '置顶';
    const path = row ? projectsById.value.get(row.projectId)?.path : undefined;
    return { group: { row, name, path, expanded, count: items.length, waiting, running } };
  });
});
const waitingForQuery = computed(() => props.searchMode && !props.query?.trim());
const preview = ref<{ id: string; left: number; top: number }>();
const previewThread = computed(() => {
  const id = preview.value?.id;
  return visibleRows.value.find((row): row is DesktopThread => !!row && 'id' in row && row.id === id);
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
  // 分组补页可能只增加上方内容，定位后仍在底部时等用户继续滚动或手动补页。
  const unchanged = grouped.value && top > 0 && top === scrollTop.value && height === viewportHeight.value;
  if (top !== scrollTop.value) hidePreview();
  scrollTop.value = top;
  viewportHeight.value = height;
  updateBrowsing();
  if (!unchanged && !waitingForQuery.value && !stale.value && !error.value && !loading.value && !props.catalog.retrying && nextCursor.value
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
      const current = rows.value.findIndex(row => row && 'id' in row && row.id === thread.id);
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
function toggleGrouping() {
  hidePreview();
  groupPosition.value = 0;
  grouped.value = !grouped.value;
}
function toggleGroup(group: ProjectGroup | null) {
  hidePreview();
  if (!group) emit('update:pinnedOpen', props.pinnedOpen === false);
  else if (collapsed.value.has(group.projectId)) collapsed.value.delete(group.projectId);
  else collapsed.value.add(group.projectId);
}
function resultKeys(event: KeyboardEvent, row?: CatalogRow) {
  if (!props.active || stale.value || composing.value || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && event.repeat) {
    event.preventDefault();
    return;
  }
  const thread = row && 'id' in row ? row : undefined;
  if (thread && canManageWithKeyboard.value && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
    event.preventDefault();
    if (!event.repeat) manage(thread, event);
    return;
  }
  if (event.key === 'Enter' && event.target === searchInput.value) {
    const first = rows.value[firstThreadIndex.value];
    if (first && 'id' in first) { event.preventDefault(); select(first); }
    return;
  }
  const first = grouped.value ? 0 : firstThreadIndex.value;
  const last = rows.value.length - 1;
  const index = row === undefined ? first - 1 : Number((event.currentTarget as HTMLButtonElement).dataset.rowIndex);
  if (row !== undefined && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!row || 'items' in row) {
      event.preventDefault();
      if (event.repeat) return;
      const expanded = isExpanded(row);
      if (event.key === 'ArrowLeft') {
        if (expanded) toggleGroup(row);
      } else if (expanded) void focusRow(index + 1);
      else toggleGroup(row);
    } else if (event.key === 'ArrowLeft' && (grouped.value || lastPin.value > 0 && index <= lastPin.value)) {
      event.preventDefault();
      const parent = index <= lastPin.value ? null : projectGroups.value.get(row.projectId ?? '');
      if (parent !== undefined) void focusRow(rows.value.indexOf(parent));
    }
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (row === undefined && event.key !== 'ArrowDown') return;
  event.preventDefault();
  if (last < first || (row === null && event.key === 'ArrowUp')) return;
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
function locateAttention() {
  const ids = attentionIds.value;
  if (!ids?.size) return;
  const index = rows.value.findIndex(row => {
    if (row && 'id' in row) return ids.has(row.id);
    if (isExpanded(row)) return false;
    const items = row ? row.items : pinGroups.value!.pinned;
    return items.some(thread => ids.has(thread.id));
  });
  if (index >= 0) return focusRow(index);
}
async function focusRow(index: number) {
  const element = list.value;
  const row = rows.value[index];
  if (!element || row === undefined) return false;
  const expectedFocus = document.activeElement;
  const fromRetry = expectedFocus === retryButton.value;
  const height = element.clientHeight;
  const top = scrollRowIntoView(element, index, height);
  // 定位到已可见的行无需重新检查分页，尤其是所有聊天都折叠时。
  if (props.active && height && (top !== scrollTop.value || height !== viewportHeight.value)) {
    syncViewport(element, height, top);
  }
  await nextTick();
  if (document.activeElement !== expectedFocus && document.activeElement !== document.body) return true;
  if (!props.active || stale.value || index >= rows.value.length || rowKey(rows.value[index]) !== rowKey(row)) return false;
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
// 补页可能向前面的项目插入聊天。沿用可见焦点行或首行的屏内位置。
watch([rows, threads], ([current, items], [previous, before]) => {
  if (!grouped.value || items.length <= before.length) return;
  const height = rowHeight.value;
  // 聚焦带来的原生滚动可能先于 scroll 通知。
  const top = props.active && list.value?.clientHeight ? list.value.scrollTop : groupPosition.value;
  const focused = document.activeElement as HTMLElement | null;
  const index = Number(focused?.dataset?.rowIndex);
  const focusVisible = focused && list.value?.contains(focused) && index * height >= top
    && (index + 1) * height <= top + viewportHeight.value;
  if (!top && !focusVisible) return;
  const anchor = focusVisible ? index : Math.floor(top / height);
  const row = previous[anchor];
  if (!row) return;
  const key = rowKey(row);
  if (current[anchor] && rowKey(current[anchor]) === key) return;
  const next = current.findIndex(item => rowKey(item) === key);
  if (next < 0) return;
  hidePreview();
  groupPosition.value = Math.max(0, top + (next - anchor) * height);
});
// 等虚拟列表高度更新后再定位，避免旧滚动位置覆盖补页前的阅读锚点。
// 新页也全部折叠时，行数不变，不再连续补页。
watch([() => rows.value.length, rowHeight, grouped], ([, height, byProject], [, previousHeight, wasGrouped]) => {
  if (!props.active || !list.value) return;
  if (height !== previousHeight || byProject || wasGrouped) list.value.scrollTop = scrollTop.value;
  onScroll();
}, { flush: 'post' });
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
// 渲染前按新行高换算原窗口，避免焦点行先被卸载。渲染后再按实际可见高度补齐缺口。
watch(rowHeight, (height, previous) => {
  const scale = height / previous;
  recentPosition.value = Math.round(recentPosition.value * scale);
  if (grouped.value) groupPosition.value = Math.round(groupPosition.value * scale);
  viewportHeight.value = Math.round(viewportHeight.value * scale);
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
      <button v-if="canGroup && (grouped || threads.length)" type="button" class="catalog-group-toggle"
        aria-label="按项目分组" :aria-pressed="grouped" :title="grouped ? '返回最近活动' : '按项目分组'"
        @keydown.enter="$event.repeat && $event.preventDefault()" @click="toggleGrouping">
        <ListTree aria-hidden="true" />
      </button>
      <button v-if="showUpdate" ref="catalogStatus" class="catalog-update text-button" type="button" @click="applyUpdate">列表有更新<ArrowDown aria-hidden="true" /></button>
      <span v-else ref="catalogStatus" class="catalog-label" tabindex="-1">{{ archived ? '已归档' : grouped ? '按项目' : '最近活动' }}</span>
      <template v-if="!archived && threads.length && !stale && !pending">
        <span v-if="!statuses" class="catalog-count">待同步</span>
        <button v-else-if="attentionIds?.size" type="button" class="catalog-count"
          :aria-label="'已核对范围 · ' + attentionIds.size + ' 个待处理，定位首个待处理聊天或折叠组'"
          title="定位首个待处理聊天或折叠组" @keydown.enter="$event.repeat && $event.preventDefault()" @click="locateAttention">
          已核对范围 · {{ attentionIds.size }} 个待处理
        </button>
      </template>
    </div>
    <Teleport to="body">
      <aside v-if="preview && previewThread" class="thread-preview" aria-hidden="true" :style="{ left: preview.left + 'px', top: preview.top + 'px' }">
        <strong>{{ previewThread.title || '未命名聊天' }}</strong>
        <span>{{ projectName(previewThread.projectId) }}</span>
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
        <template v-for="({ thread, executing, attention, group }, index) in displayRows" :key="rowKey(visibleRows[index])">
          <button v-if="group" type="button" class="catalog-heading" :class="group.row ? 'project-group' : 'pinned-heading'"
            :data-row-index="start + index" :aria-expanded="group.expanded" :title="group.path"
            @keydown="resultKeys($event, group.row)" @click="toggleGroup(group.row)">
            <component v-if="group.row" :is="group.expanded ? FolderOpen : Folder" aria-hidden="true" />
            <Pin v-else aria-hidden="true" />
            <span class="group-name">{{ group.name }}</span>
            <span v-if="group.waiting" class="thread-attention">{{ group.waiting }} 待处理</span>
            <span v-if="group.running" class="group-running"><LoaderCircle class="is-spin" aria-hidden="true" /><span class="sr-only">执行中</span>{{ group.running }}</span>
            <span :class="group.waiting || group.running ? 'sr-only' : 'group-count'"><span class="sr-only">已加载</span>{{ group.count }}<span class="sr-only">条聊天</span></span>
            <component :is="desktop ? ChevronRight : ArrowRight" :class="{ expanded: group.expanded }" aria-hidden="true" />
          </button>
          <div v-else-if="thread" class="catalog-row" :class="{ 'last-pin': desktop && lastPin > 0 && start + index === lastPin, 'group-child': grouped }">
            <button type="button" :data-row-index="start + index" :data-current-thread="!desktop && selectedId === thread.id ? '' : undefined" :class="['thread-button', 'browser-thread', { selected: desktop && selectedId === thread.id }]" :aria-current="desktop && selectedId === thread.id ? 'true' : undefined" :aria-description="desktop && thread.isUnread ? '有未读回复' : undefined" :aria-keyshortcuts="canManageWithKeyboard ? 'Shift+F10 ContextMenu' : undefined" :title="!compact || coarse ? thread.title : undefined" @pointermove="schedulePreview($event, thread.id)" @focus="schedulePreview($event, thread.id)" @pointerleave="leavePreview" @blur="hidePreview" @pointerdown="hidePreview" @mousedown.right="desktop && manage(thread, $event)" @contextmenu.prevent="manage(thread, $event)" @keydown="resultKeys($event, thread)" @click="select(thread)">
              <ChatDotRound v-if="!desktop" class="browser-thread-icon" aria-hidden="true" />
              <span class="browser-thread-copy">
                <span class="thread-title">{{ thread.title || '未命名聊天' }}</span>
                <small v-if="showProject || attention">
                  <strong v-if="attention" class="thread-attention" :class="{ approval: attention === '待审批' }">{{ attention }}</strong>
                  <span v-if="showProject">{{ projectName(thread.projectId) }}</span>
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
.catalog-group-toggle, .catalog-heading {
  display: flex; align-items: center; flex: none; background: transparent; color: var(--muted);
  border: 0; border-radius: 8px; outline-offset: -2px;
}
.catalog-group-toggle { justify-content: center; width: 44px; height: 44px; margin-inline: -10px 2px; }
.catalog-group-toggle svg { width: 16px; height: 16px; }
.catalog-group-toggle[aria-pressed="true"] { background: var(--sd-navigation, var(--selected)); color: var(--text); }
.catalog-heading {
  width: 100%; height: var(--catalog-row-height); gap: 7px; padding-inline: 10px;
  text-align: start; font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums;
}
.catalog-heading svg { width: 14px; height: 14px; flex: none; }
.catalog-heading .expanded { transform: rotate(90deg); }
.group-name { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--text); }
.group-count, .group-running, .catalog-heading .thread-attention { flex: none; font-size: 12px; }
.group-running { display: inline-flex; align-items: center; gap: 3px; color: var(--running); }
@media (hover: hover) {
  .catalog-heading:hover, .catalog-group-toggle:hover { background: var(--hover); }
}
.catalog-heading:active, .catalog-group-toggle:active { background: var(--hover); }
.search-scope { display: flex; justify-content: space-between; gap: 8px; margin: 0; padding: 10px 24px; color: var(--muted); font-size: 12px; }
.browser-list:has(> .results-stale) { display: flex; flex-direction: column; }
.results-stale { flex: none; opacity: .55; }
.results-stale + .browser-error { order: -1; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; }
.browser-error .secondary-button { flex: none; }
.catalog-count { margin-inline-start: auto; font-variant-numeric: tabular-nums; min-width: 0; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
button.catalog-count {
  align-self: stretch; border: 0; padding: 0; background: transparent;
  color: var(--link, var(--signal)); font: inherit; cursor: pointer;
}
button.catalog-count:hover { text-decoration: underline; text-underline-offset: 3px; }
.browser-list :is(.browser-thread, .catalog-heading):focus:has(.thread-attention) {
  outline: 2px solid var(--focus); outline-offset: -3px;
}
.catalog-label { flex: none; font-weight: 550; }
.catalog-status-bar { display: flex; align-items: center; min-height: 44px; padding-inline: var(--catalog-inset); color: var(--muted); font-size: 12px; flex: none; }
.catalog-label:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.catalog-update { display: flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; flex: none; }
.catalog-update svg { width: 14px; height: 14px; }
.load-more { width: 100%; }

.browser-thread-copy { flex: 1; display: grid; min-width: 0; gap: 2px; text-align: start; }
.browser-thread-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; font-weight: 400; }
.thread-attention { display: inline-flex; align-items: center; gap: 5px; color: var(--control); font-weight: 600; vertical-align: middle; }
.thread-attention::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.thread-attention.approval::before { border-radius: 1px; transform: rotate(45deg); }
.thread-preview { position: fixed; z-index: 38; pointer-events: none; width: min(296px, 90vw); max-height: min(162px, 95vh); overflow: hidden; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--page); color: var(--text); box-shadow: 0 6px 22px rgb(0 0 0 / .12); font-size: 13px; }
.thread-preview strong { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; line-height: 20px; margin-bottom: 6px; }
.thread-preview span { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.thread-preview span, .thread-preview footer { color: var(--muted); font-size: 12px; line-height: 19px; }
.thread-preview footer { display: flex; justify-content: space-between; margin-top: 8px; }
.thread-preview b { color: var(--link, var(--signal)); font-weight: 500; }
.thread-browser .thread-attention.approval { color: color-mix(in srgb, var(--permission) 60%, var(--text)); }
.thread-attention + span { margin-inline-start: 6px; }
.thread-browser.desktop-catalog { --catalog-inset: 12px; }
.desktop-catalog .browser-list .browser-thread { min-height: calc(var(--catalog-row-height) - 2px); height: calc(var(--catalog-row-height) - 2px); gap: 6px; }
.desktop-catalog .last-pin:not(:last-child) { box-shadow: inset 0 -1px var(--border); }
.desktop-catalog .catalog-heading { font-size: 12px; gap: 6px; }
.desktop-catalog .catalog-group-toggle { width: var(--catalog-row-height); height: var(--catalog-row-height); }
.desktop-catalog .group-child .browser-thread { padding-inline-start: 30px; }
.thread-browser:not(.desktop-catalog) .group-child .browser-thread { padding-inline-start: 22px; }
.desktop-catalog:not(.search-catalog) .browser-thread-copy small { display: flex; }
.desktop-catalog .browser-thread-copy { display: flex; align-items: center; gap: 6px; }
.desktop-catalog .browser-thread-copy small { flex: none; font-size: 12px; }

.desktop-catalog .thread-executing { color: var(--running); }
.desktop-catalog .thread-executing svg { width: 14px; height: 14px; }
.desktop-catalog .thread-executing::before { content: none; }
@media (prefers-reduced-motion: reduce) { .desktop-catalog .thread-executing svg, .group-running svg { animation: none; } }
.desktop-catalog .catalog-status-bar { min-height: var(--catalog-row-height); padding-inline: 18px 10px; }
.desktop-catalog .catalog-count { font-size: 12px; }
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
.thread-browser:not(.desktop-catalog) .browser-thread-icon {
  width: 30px; height: 30px; padding: 7px; border-radius: 10px;
  background: var(--raised); box-shadow: inset 0 0 0 1px var(--hairline);
}
.browser-thread:has(.thread-executing) .browser-thread-icon {
  background: color-mix(in srgb, var(--running) 10%, var(--page)); color: var(--running);
}
.browser-thread:has(.thread-attention) .browser-thread-icon { background: var(--control-wash); color: var(--control); }
.browser-thread:has(.approval) .browser-thread-icon {
  background: color-mix(in srgb, var(--permission) 12%, var(--page)); color: var(--permission);
}
.thread-browser:not(.desktop-catalog, .search-catalog) .browser-list { padding-inline: calc(var(--catalog-inset) - 10px); }
.thread-browser:not(.desktop-catalog) .browser-thread { gap: 12px; }
.thread-browser:not(.desktop-catalog) .browser-thread-detail .thread-executing { font-size: 12px; font-weight: 500; }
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
.search-catalog .browser-search input { padding-block: 12px; font-size: 18px; font-weight: 500; }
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
.thread-browser:not(.desktop-catalog) .browser-thread-copy small { font-size: 12.5px; line-height: 17px; }
.thread-browser:not(.desktop-catalog) .browser-thread-detail { flex-direction: row; align-items: center; gap: 5px; }
.thread-browser:not(.desktop-catalog) .browser-thread-detail time { font-size: 12px; line-height: 16px; font-variant-numeric: tabular-nums; white-space: nowrap; }
@media (max-width: 480px) {
  .thread-browser:not(.desktop-catalog) .browser-thread {
    display: grid; grid-template-columns: 30px minmax(0, 1fr) auto; grid-template-rows: 22px 18px;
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
