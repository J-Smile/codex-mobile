import { computed, getCurrentInstance, inject, onScopeDispose, provide, ref, shallowReactive, type InjectionKey } from 'vue';
import type { DesktopThread, ThreadItem, Turn } from '../../types';
import { presentedItem } from './itemPresentation.ts';
import { relayDesktop } from '../../transport.ts';
import { conversationParams, readConversationLink, relayLinkAccountError, setConversationAddress } from './links.ts';

export interface ConversationReadingPlace {
  turnId: string;
  turnOffset: number;
  rowId?: string;
  rowOffset: number;
  width: number;
  text?: { block: number; character: number; offset: number };
}

export interface ConversationFrame {
  threadId: string;
  projectId: string;
  thread: DesktopThread | null;
  turns: Turn[];
  historyCursor: string | null;
  changedFileCount?: number;
  scrollTop: number;
  readingPlace?: ConversationReadingPlace;
  stickToBottom: boolean;
  newOutput: boolean;
}

const readingBlocks = '.md-editor-preview p, .md-editor-preview li, .md-editor-preview pre code, .tool-body pre, .markdown-fallback';

function characterBounds(node: Text, index: number) {
  const range = node.ownerDocument.createRange();
  range.setStart(node, index);
  range.setEnd(node, index + 1);
  return range.getBoundingClientRect();
}

function visibleCharacter(row: HTMLElement, bounds: DOMRect, viewport: DOMRect): ConversationReadingPlace['text'] {
  const doc = row.ownerDocument;
  // 在已读行的可见正文里取一个字，避开代码块粘在顶部的工具栏。
  const x = bounds.left + bounds.width * .35;
  const y = Math.min(bounds.bottom - 2, viewport.bottom - 2, Math.max(bounds.top, viewport.top) + 52);
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? undefined : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  if (!node || !(node instanceof Text) || !node.length) return;
  const block = node.parentElement?.closest(readingBlocks);
  if (!block || !row.contains(block)) return;
  // 内层工具输出有自己的滚动条时保留工具行，外层时间线不接管内部滚动。
  if (block instanceof HTMLElement && block.scrollHeight > block.clientHeight + 1) return;
  const index = Math.min(caret?.offset ?? range!.startOffset, node.length - 1);
  const glyph = characterBounds(node, index);
  if (!glyph.height || glyph.bottom <= viewport.top || glyph.top >= viewport.bottom) return;
  let character = index;
  const walker = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text && text !== node; text = walker.nextNode()) character += (text as Text).length;
  const blockIndex = Array.prototype.indexOf.call(row.querySelectorAll(readingBlocks), block);
  return { block: blockIndex, character, offset: glyph.top - viewport.top };
}

export function captureReadingPlace(element: HTMLElement): ConversationReadingPlace | undefined {
  const viewport = element.getBoundingClientRect();
  let visibleTurn: ConversationReadingPlace | undefined;
  const turns = element.querySelectorAll<HTMLElement>('[data-history-turn]');
  // 轮次按文档流纵向排列，跳过视口上方的整段历史，再按原顺序找可读行。
  let first = 0, end = turns.length;
  let firstBounds: DOMRect | undefined;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    const bounds = turns[middle]!.getBoundingClientRect();
    if (bounds.bottom <= viewport.top) first = middle + 1;
    else {
      end = middle;
      firstBounds = bounds;
    }
  }
  for (let index = first; index < turns.length; index++) {
    const turn = turns[index]!;
    const bounds = index === first && firstBounds ? firstBounds : turn.getBoundingClientRect();
    if (bounds.top >= viewport.bottom) break;
    if (bounds.bottom <= viewport.top || !bounds.height) continue;
    const turnOffset = bounds.top - viewport.top;
    // 一轮可能只有计划、模型通知或错误提示。
    visibleTurn ??= { turnId: turn.dataset.historyTurn!, turnOffset, rowOffset: turnOffset, width: element.clientWidth };
    for (const row of turn.querySelectorAll<HTMLElement>('[data-history-row]')) {
      const rowBounds = row.getBoundingClientRect();
      if (rowBounds.top >= viewport.bottom) break;
      if (!rowBounds.height || rowBounds.bottom <= viewport.top) continue;
      return { turnId: turn.dataset.historyTurn!, turnOffset, rowId: row.dataset.historyRow, rowOffset: rowBounds.top - viewport.top,
        width: visibleTurn.width, text: rowBounds.top < viewport.top ? visibleCharacter(row, rowBounds, viewport) : undefined };
    }
  }
  return visibleTurn;
}

export interface ConversationReadingTarget {
  turn: HTMLElement;
  row: HTMLElement | null;
}

export function restoreReadingPlace(element: HTMLElement, place: ConversationReadingPlace, { turn, row }: ConversationReadingTarget) {
  const bounds = row && row.getBoundingClientRect();
  const top = element.getBoundingClientRect().top;
  const target = bounds && bounds.height ? bounds : turn.getBoundingClientRect();
  const offset = bounds && bounds.height ? place.rowOffset : place.turnOffset;
  // 条目消失或变短时仍停在幸存的轮次或条目内。
  let shift = target.top - top - (offset <= -target.height ? 0 : offset);
  if (row && place.text) {
    const block = row.querySelectorAll(readingBlocks)[place.text.block];
    // Markdown 的原生代码折叠在重新挂载后会关闭，恢复实际读过的那个代码块。
    const code = block?.closest<HTMLDetailsElement>('details.md-editor-code');
    if (code && !code.open) code.open = true;
    if (block && (code || element.clientWidth !== place.width)) {
      const walker = row.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      let index = place.text.character;
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        if (index < node.length) {
          const glyph = characterBounds(node, index);
          if (glyph.height) shift = glyph.top - top - place.text.offset;
          break;
        }
        index -= node.length;
      }
    }
  }
  if (Math.abs(shift) > .5) element.scrollTop += shift;
}

interface NavigationEntry {
  key: string;
  parents: string[];
  fromList: boolean;
}

const stateKey = 'codexMobileConversation';
export const quoteKey: InjectionKey<(threadId: string, itemId: string, label: string, text: string, comment?: string) => boolean> = Symbol('conversation-quote');
const disclosureKey: InjectionKey<Map<string, boolean>> = Symbol('conversation-disclosures');
type ItemDetail = { item: ThreadItem; version: string | undefined };
const itemDetailKey: InjectionKey<Map<string, ItemDetail>> = Symbol('conversation-item-details');

export function useConversationDisclosure(key: () => string) {
  const disclosures = inject(disclosureKey, undefined);
  if (!disclosures) return ref<boolean>();
  return computed({
    get: () => disclosures.get(key()),
    set: (value: boolean | undefined) => {
      if (value === undefined) disclosures.delete(key());
      else disclosures.set(key(), value);
    },
  });
}

export function useConversationItemDetail(key: () => string) {
  const details = inject(itemDetailKey, undefined) || shallowReactive(new Map<string, ItemDetail>());
  return {
    detail: computed(() => details.get(key())?.item),
    version: computed(() => details.get(key())?.version),
    save: (item: ThreadItem, version: string | undefined) => details.set(key(), { item, version }),
  };
}

export function useConversationHistory(options: {
  capture: () => ConversationFrame | undefined;
  restoreDraft: (projectId: string) => void;
  onLinkError: (message: string) => void;
  activate: (threadId: string, projectId: string, saved?: ConversationFrame) => void | Promise<void>;
}) {
  // 只保留本页已经打开过的视图引用；实时数据仍由当前聊天的服务快照更新。
  const frames = new Map<string, ConversationFrame>();
  const recentFrames = new Map<string, ConversationFrame>();
  const disclosures = shallowReactive(new Map<string, boolean>());
  const details = shallowReactive(new Map<string, ItemDetail>());
  if (getCurrentInstance()) {
    provide(disclosureKey, disclosures);
    provide(itemDetailKey, details);
  }
  const parents = ref<string[]>([]);
  let nextKey = 0;
  let currentKey = newKey();
  let backing = false;
  let disposed = false;

  function newKey() { return 'conversation-' + Date.now() + '-' + ++nextKey; }

  function entry(value: unknown): NavigationEntry | undefined {
    if (!value || typeof value !== 'object') return;
    const state = (value as Record<string, unknown>)[stateKey] as Partial<NavigationEntry> | undefined;
    if (!state || typeof state.key !== 'string' || !Array.isArray(state.parents) || !state.parents.every((key) => typeof key === 'string')) return;
    return { key: state.key, parents: state.parents, fromList: state.fromList === true };
  }

  function state(fromList = entry(window.history.state)?.fromList || false) {
    return { ...window.history.state, [stateKey]: { key: currentKey, parents: [...parents.value], fromList } };
  }

  function remember(current = options.capture()) {
    if (!current?.threadId) return;
    frames.set(currentKey, current);
    recentFrames.delete(current.threadId);
    recentFrames.set(current.threadId, current);
    if (recentFrames.size > 5) {
      const oldest = recentFrames.keys().next().value!;
      recentFrames.delete(oldest);
      for (const [key, frame] of frames) if (frame.threadId === oldest) frames.delete(key);
    }
  }

  function reset(threadId?: string, fromList = false) {
    remember();
    const keepList = !parents.value.length && entry(window.history.state)?.fromList;
    frames.delete(currentKey);
    currentKey = newKey();
    parents.value = [];
    backing = false;
    if (fromList) window.history.pushState(state(true), '', window.location.href);
    else window.history.replaceState(state(!!keepList), '', window.location.href);
    return threadId ? recentFrames.get(threadId) : undefined;
  }

  function clear() {
    frames.clear();
    recentFrames.clear();
    disclosures.clear();
    details.clear();
    currentKey = newKey();
    parents.value = [];
    backing = false;
    window.history.replaceState(state(false), '', window.location.href);
  }

  function openChild(threadId: string, projectId?: string) {
    const current = options.capture();
    if (!threadId || current?.threadId === threadId) return;
    remember(current);
    window.history.replaceState(state(), '', window.location.href);
    if (current?.threadId) parents.value = [...parents.value, currentKey];
    currentKey = newKey();
    const url = new URL(window.location.href);
    const project = projectId ?? current?.projectId ?? '';
    setConversationAddress(url, threadId, project);
    window.history.pushState(state(false), '', url.href);
    void options.activate(threadId, project, recentFrames.get(threadId));
  }

  function back() {
    if (!parents.value.length && !entry(window.history.state)?.fromList) return false;
    if (backing) return true;
    backing = true;
    window.history.back();
    return true;
  }

  function onPopState() {
    if (disposed) return;
    backing = false;
    const address = new URL(window.location.href);
    const desktop = relayDesktop();
    if (desktop && address.searchParams.get('desktop') !== desktop) {
      // 原地切换电脑后，旧历史项仍属于之前的工作区。
      const current = options.capture();
      address.searchParams.set('desktop', desktop);
      address.hash = '';
      setConversationAddress(address, current?.threadId || '', current?.projectId || '');
      window.history.replaceState(state(false), '', address.href);
      return;
    }
    const params = readConversationLink(address, options.onLinkError);
    if (!params) return;
    remember();
    const target = entry(window.history.state);
    currentKey = target?.key || newKey();
    parents.value = target?.parents || [];
    const threadId = params.get('thread') || '';
    const saved = threadId ? frames.get(currentKey) : undefined;
    const projectId = params.get('project') || saved?.projectId || '';
    if (!threadId && params.get('new') === '1') { options.restoreDraft(projectId); return; }
    void options.activate(threadId, projectId, saved?.threadId === threadId ? saved : undefined);
  }

  function openLink(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin || url.pathname !== window.location.pathname) return;
    const desktop = relayDesktop();
    if (desktop && url.searchParams.get('desktop') !== desktop) return;
    const params = readConversationLink(url, options.onLinkError);
    if (!params) { event.preventDefault(); return; }
    const threadId = params.get('thread');
    if (!threadId) return;
    event.preventDefault();
    openChild(threadId, params.get('project') ?? undefined);
  }

  const initial = entry(window.history.state);
  if (initial) { currentKey = initial.key; parents.value = initial.parents; }
  if (relayDesktop() && !initial?.parents.length && !initial?.fromList) {
    const address = new URL(window.location.href);
    const params = conversationParams(address);
    if (!relayLinkAccountError(address) && (params.get('thread') || params.get('new') === '1')) {
      // 云端通知可以直接打开聊天，返回时仍有这台电脑自己的列表。
      const list = new URL(address);
      setConversationAddress(list, '', params.get('project') || '');
      window.history.replaceState(state(false), '', list.href);
      currentKey = newKey();
      window.history.pushState(state(true), '', address.href);
    }
  }
  window.addEventListener('popstate', onPopState);
  onScopeDispose(() => {
    disposed = true;
    frames.clear();
    recentFrames.clear();
    disclosures.clear();
    details.clear();
    window.removeEventListener('popstate', onPopState);
  });

  return {
    canGoBack: computed(() => parents.value.length > 0),
    parentTitle: computed(() => frames.get(parents.value.at(-1) || '')?.thread?.title || '上级对话'),
    recentTurns: (threadId: string) => recentFrames.get(threadId)?.turns,
    loadedItem(threadId: string, item: ThreadItem) {
      const detail = details.get(JSON.stringify([threadId, item.id]));
      return presentedItem(item, detail?.item, detail?.version);
    },
    openChild, openLink, back, reset, clear,
  };
}
