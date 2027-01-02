<script lang="ts">
import type { CatalogBookmark } from './features/threads/useThreadCatalog';
// 仅在本次页面会话中保留各电脑的最后列表；刷新网页后自然释放。
const navigationVisits = new Map<string, { normalProjectId: string; archivedProjectId: string; archived: boolean; normal: CatalogBookmark; archive: CatalogBookmark }>();
</script>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, provide, reactive, ref, shallowRef, toRaw, watch, type VNode } from 'vue';
import { AnimatePresence, motion, useReducedMotion } from 'motion-v';
import ImagePreview from './features/conversation/preview/ImagePreview.vue';
import FilePreview from './features/conversation/preview/FilePreview.vue';
import { previewFile } from './features/conversation/preview/filePreview';
import MessageQueue from './features/composer/MessageQueue.vue';
import ComposerSendButton from './features/composer/ComposerSendButton.vue';
import ConversationNavigator from './features/conversation/ConversationNavigator.vue';
import WorkspaceReview from './features/conversation/WorkspaceReview.vue';
import PendingInteractions from './features/conversation/PendingInteractions.vue';
import ComposerContext from './features/composer/ComposerContext.vue';
import NativeSheet from './components/NativeSheet.vue';
import { menuKeys } from './components/menuKeys';
import UpdateSettings from './features/settings/UpdateSettings.vue';
import PlainTextInput from './features/composer/PlainTextInput.vue';
import UsagePanel from './features/usage/UsagePanel.vue';
import ThreadBrowser from './features/threads/ThreadBrowser.vue';
import ThreadManagement from './features/threads/ThreadManagement.vue';
import GoalPanel from './features/goals/GoalPanel.vue';
import { goalStatusLabels, matchesGoal, useGoalDrafts, type GoalInput, type GoalState } from './features/goals/goals';
import { markdownPreview, markdownPreviewFailed, preloadMarkdownPreview } from './features/conversation/preview/markdownPreview';
import { composeDraftContext, splitDraftContext } from './features/composer/composerContext';
import { ApiError, request, threadUrl } from './api';
import { desktopStorageKey } from './transport';
import { mediaUrl } from './relayMedia';
import { conversationLink, readConversationLink, setConversationAddress } from './features/conversation/links';
import { chatCreationRequestText, isVisibleConversationItem, navigationMessages, turnFileChanges, userMessageText } from './features/conversation/itemPresentation';
import { useBrowserTheme } from './browserChrome';
import { useAppViewport } from './useAppViewport';
import type { DesktopThread, HistoryPage, MessageMode, MessageModel, Project, StreamSnapshot, StreamUpdate, ThreadItem, Turn } from './types';
import { InteractionReplyState, type PendingInteraction } from './features/conversation/interactions';
import { subagentTargets, type DelegationRequest, type SubagentTarget } from './features/composer/subagentDelegation';
import { useComposerShortcuts } from './features/composer/useComposerShortcuts';
import { useMessageQueue } from './features/composer/useMessageQueue';
import { useVoiceInput } from './features/composer/useVoiceInput';
import { useCreatedThread } from './core/useCreatedThread';
import { useSubmission, type PendingOperation } from './core/useSubmission';
import { useImageAttachments, type UploadedImage } from './features/composer/useImageAttachments';
import {
  captureReadingPlace, quoteKey, restoreReadingPlace, useConversationHistory,
  type ConversationFrame, type ConversationReadingPlace, type ConversationReadingTarget,
} from './features/conversation/useConversationHistory';
import { useNotifications } from './features/settings/useNotifications';
import { findStreamEntry, mergeStreamUpdate, useThreadStream } from './core/useThreadStream';
import { threadActive, useThreadCatalog, type ThreadCatalog } from './features/threads/useThreadCatalog';
import { useAppUpdate } from './useAppUpdate';
import { desktopClient, navigateDesktopHost } from './desktopHost';
import DesktopPicker, { preventRepeatedPickerEnter } from './features/relay/DesktopPicker.vue';
import { useDesktopUpgrade } from './features/settings/useDesktopUpgrade';
import { Aim, ArrowDown, ArrowLeft, ArrowRight, Bell, ChatLineRound, Check, Close, Connection, DocumentAdd, EditPen, FolderOpened, FullScreen, Histogram, Loading, Microphone, Monitor, Moon, MoreFilled, Picture, Plus, Refresh, Search, Setting, Sunny, SwitchButton, VideoPause } from '@element-plus/icons-vue';
import { ArrowLeft as DesktopArrowLeft, ArrowUpRight, ChartNoAxesColumn, ChevronDown, FolderOpen, MessageSquare, Mic, Monitor as DesktopMonitor, PanelLeft, PanelRight, Plus as DesktopPlus, Search as DesktopSearch, Settings, SlidersHorizontal, SquarePen } from '@lucide/vue';

const QrConnect = defineAsyncComponent(() => import('./features/pairing/QrConnect.vue'));
const TurnView = defineAsyncComponent(() => import('./features/conversation/TurnView.vue'));
const FileChangeSummary = defineAsyncComponent(() => import('./features/conversation/FileChangeSummary.vue'));
const ItemView = defineAsyncComponent(() => import('./features/conversation/ItemView.vue'));
const ModelSettings = defineAsyncComponent(() => import('./features/settings/ModelSettings.vue'));
const PermissionSettings = defineAsyncComponent(() => import('./features/settings/PermissionSettings.vue'));
const HookReview = defineAsyncComponent(() => import('./features/settings/HookReview.vue'));
const WorkbenchPanel = defineAsyncComponent(() => import('./features/workbench/WorkbenchPanel.vue'));
const AgentDelegation = defineAsyncComponent(() => import('./features/composer/AgentDelegation.vue'));
const props = defineProps<{ initialSession?: Promise<unknown>; desktopName?: string; desktopStatus?: 'online' | 'offline'; devicePickerOpen?: boolean; desktopWorkspace?: boolean }>();
const emit = defineEmits<{ chooseDesktop: [message?: string]; notifiedThreadOpened: [] }>();
const workbenchPanel = ref<{ prepareDeviceSwitch: () => boolean; getDeviceSwitchError?: () => string }>();
const computerLabel = computed(() => props.desktopName || (desktopClient ? '本机' : '当前电脑'));
const localPickerOpen = ref(false);
const localPickerMessage = ref('');
function openDesktopPicker() {
  if (props.desktopName) emit('chooseDesktop');
  else {
    localPickerMessage.value = '';
    localPickerOpen.value = true;
  }
}
function selectRemoteDesktop(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  localPickerOpen.value = false;
  if (prepareDeviceSwitch()) navigateDesktopHost(`remote?desktop=${id}`);
}
function onComputerError(event: Event) {
  if (!desktopClient || props.desktopName || localPickerOpen.value) return;
  const { switchFailed, error: message } = (event as CustomEvent).detail;
  if (switchFailed && message) {
    localPickerMessage.value = message;
    localPickerOpen.value = true;
  }
}
const searchShortcutLabel = /Mac/.test(window.navigator?.platform || '') ? '⌘ K' : 'Ctrl K';

const authenticated = ref(false);
const previewRefresh = ref(0);
const modelPicker = ref<InstanceType<typeof ModelSettings>>();
const capabilities = ref<Record<string, boolean>>({});
const submissions = useSubmission(submissionContext);
const unresolvedOperations = submissions.unresolvedOperations;
const recoveredCreations = submissions.recoveredCreations;
const operationsReady = submissions.operationsReady;
const operationsError = submissions.operationsError;
let operationCheck: Promise<void> | undefined;
const closeOperation = submissions.closeOperation;
const booting = ref(true);
const loginKey = ref('');
const loggingIn = ref(false);
const loginError = ref('');
const loginFailureStatus = ref<number | null>(null);
const serviceUnavailable = computed(() => loginFailureStatus.value === 0);
const projects = ref<Project[]>([]);
const selectedProjectId = ref('');
type StartupProjectLink = { projectId: string; startupAddress: string; catalogReady: boolean; operationsReady: boolean };
const startupProjectLink = ref<StartupProjectLink>();
const newChat = ref(false);
const creationSource = ref('');
const pickerSource = ref('');
const creationProjects = ref<Project[]>([]);
const newChatProject = ref<Project>();
const creationSources = ref<DesktopThread[]>([]);
const creationLoading = ref(false);
const creationError = ref('');
const createdDrafts = new Map<string, ReturnType<typeof captureDraft>>();
const navigationOpen = ref(true);
const desktopSidebarCollapsed = ref(false);
const desktopSidebarCollapse = ref<HTMLButtonElement>();
const desktopSidebarExpand = ref<HTMLButtonElement>();
const usageOpen = ref(false);
const usageNavigationButton = ref<HTMLButtonElement>();
const usagePresented = ref(false);
const usagePanel = ref<{ back: () => boolean; hasParent: boolean }>();
const usageThreadId = ref('');
const usageThreadTitle = ref('');
const usageReturnToChat = ref(false);
const view = computed(() => usageOpen.value ? 'usage' : !navigationOpen.value && (selectedId.value || newChat.value) ? 'chat' : 'projects');
watch(view, value => { if (value !== 'chat') desktopSidebarCollapsed.value = false; });
async function toggleDesktopSidebar() {
  desktopSidebarCollapsed.value = !desktopSidebarCollapsed.value;
  await nextTick();
  if (desktopSidebarCollapsed.value) desktopSidebarExpand.value?.focus({ preventScroll: true });
  else desktopSidebarCollapse.value?.focus();
}
const projectPickerOpen = ref(false);
const projectPickerTitle = ref<HTMLElement>();
const navigationKey = desktopStorageKey('codex-mobile-navigation');
const previousNavigation = navigationVisits.get(navigationKey);
navigationVisits.delete(navigationKey);
const archivedCatalog = ref(previousNavigation?.archived || false);
const normalProjectId = ref(previousNavigation?.normalProjectId || '');
const archivedProjectId = ref(previousNavigation?.archivedProjectId || '');
const filterProjectId = computed({ get: () => archivedCatalog.value ? archivedProjectId.value : normalProjectId.value,
  set: (id: string) => { if (archivedCatalog.value) archivedProjectId.value = id; else normalProjectId.value = id; } });
const filterProject = computed(() => {
  const id = filterProjectId.value;
  if (!id || id === '__unassigned__') return;
  return projects.value.find(project => project.projectId === id);
});
const filterOpen = ref(false);
const projectQuery = ref('');
const filterProjects = computed(() => {
  const query = projectQuery.value.trim().toLowerCase();
  const list = projectPickerOpen.value ? creationProjects.value : projects.value;
  if (!query) return list;
  return list.filter(project => project.label.toLowerCase().includes(query) || project.path.toLowerCase().includes(query));
});
const managementOpen = ref(false);
const searchToggle = ref<HTMLButtonElement>();
const searchOpen = ref(false);
const search = ref('');
const searchArchived = ref(false);
const returnToSearch = ref(false);
const searchAutofocus = ref(true);
type SearchNavigation = DesktopThread | (() => void);
const afterSearchClosed = shallowRef<SearchNavigation | 'cancel'>();
// 切聊仍等搜索面板释放焦点，已确定离开用量时先停查询。
const usagePaused = computed(() => usageOpen.value && !!afterSearchClosed.value && afterSearchClosed.value !== 'cancel');
const sidebarStateKey = desktopStorageKey('codex-mobile-sidebar');
let savedSidebar: { pinned?: boolean } = {};
try { savedSidebar = JSON.parse(localStorage.getItem(sidebarStateKey) || '{}'); } catch { /* 无可用偏好时使用默认展开。 */ }
const pinnedOpen = ref(savedSidebar.pinned ?? true);
watch(pinnedOpen, value => {
  try { localStorage.setItem(sidebarStateKey, JSON.stringify({ pinned: value })); } catch { /* 存储不可用不阻止列表操作。 */ }
});
const listVisible = computed(() => !usagePresented.value && !searchOpen.value && (view.value === 'projects' || !!props.desktopWorkspace && !desktopSidebarCollapsed.value));
function tryApplyStartupProjectLink() {
  const startup = startupProjectLink.value;
  if (!startup || !startup.operationsReady || !authenticated.value || location.href !== startup.startupAddress) return;
  if (startup.projectId !== 'other') {
    if (!startup.catalogReady) return;
    if (!projects.value.some(project => project.projectId === startup.projectId)) {
      startupProjectLink.value = undefined;
      return;
    }
  }
  startupProjectLink.value = undefined;
  openProject(startup.projectId);
}
function catalogMetadata(value?: Project[], features?: Record<string, boolean>) {
  if (value) {
    projects.value = value;
    if (startupProjectLink.value) {
      startupProjectLink.value.catalogReady = true;
      tryApplyStartupProjectLink();
    }
  }
  if (features) capabilities.value = selectedId.value ? { ...capabilities.value, create: features.create, native: features.native, modelSelection: features.modelSelection, catalogEvents: features.catalogEvents } : features;
}
const catalogOptions = { authenticated: () => authenticated.value, expired: expireConnection,
  events: () => capabilities.value.catalogEvents === true, metadata: catalogMetadata };
function projectScope(id: string) { return id === '__unassigned__' ? { unassigned: true } : id ? { projectId: id } : {}; }
const normalCatalog = useThreadCatalog({ ...catalogOptions, initial: previousNavigation?.normal, active: () => listVisible.value && !archivedCatalog.value,
  scope: () => projectScope(normalProjectId.value) });
const archiveCatalog = useThreadCatalog({ ...catalogOptions, initial: previousNavigation?.archive, active: () => listVisible.value && archivedCatalog.value,
  scope: () => ({ ...projectScope(archivedProjectId.value), archived: true }) });
const searchCatalog = useThreadCatalog({ ...catalogOptions, active: () => searchOpen.value, search: true,
  scope: () => ({ query: search.value.trim(), archived: searchArchived.value }) });
const currentCatalog = computed(() => archivedCatalog.value ? archiveCatalog : normalCatalog);
const threads = normalCatalog.threads;
function knownThread(id: string) {
  for (const catalog of [searchCatalog, archiveCatalog, normalCatalog]) {
    const thread = catalog.threads.value.find(entry => entry.id === id);
    if (thread) return thread;
  }
}
function operationLabel({ target, id }: PendingOperation) {
  const number = id.slice(-8);
  if (target.startsWith('new:')) {
    const project = projects.value.find(entry => entry.projectId === target.slice(4));
    return (project ? project.label + ' · 新建聊天' : '新建聊天') + ' · ' + number;
  }
  const title = knownThread(target)?.title || '聊天';
  return title + ' · ' + number;
}
const catalogError = computed(() => currentCatalog.value.error.value);
function updateCatalogThread(thread: Pick<DesktopThread, 'id'> & Partial<DesktopThread>) {
  for (const catalog of [normalCatalog, archiveCatalog, searchCatalog]) catalog.updateCatalogThread(thread);
}
function removeCatalogThread(id: string) {
  for (const catalog of [normalCatalog, archiveCatalog, searchCatalog]) catalog.removeCatalogThread(id);
}
watch(authenticated, value => {
  if (!value) {
    projects.value = []; creationSources.value = []; filterOpen.value = false;
    searchOpen.value = false; returnToSearch.value = false; afterSearchClosed.value = undefined;
  }
});
const markThreadRead = normalCatalog.markThreadRead;
function refreshCatalog(reorder = false) { return currentCatalog.value.refresh(reorder); }
function chooseFilter(id: string) {
  startupProjectLink.value = undefined;
  filterProjectId.value = id;
  filterOpen.value = false;
}
const projectFilterButton = ref<HTMLButtonElement>();
async function showAllProjects(event: MouseEvent) {
  const button = event.currentTarget;
  const focused = event.detail === 0 && button instanceof HTMLButtonElement && document.activeElement === button;
  chooseFilter('');
  if (!focused) return;
  await nextTick();
  if (!button.isConnected && listVisible.value && document.activeElement === document.body) {
    projectFilterButton.value?.focus();
  }
}
function preventRepeatedFilterEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229 && event.target instanceof HTMLButtonElement) {
    event.preventDefault();
  }
}
const archiveToggle = ref<HTMLButtonElement>();
async function switchCatalog(archived: boolean) {
  const focused = document.activeElement === archiveToggle.value;
  if (archived) archivedProjectId.value = normalProjectId.value;
  archivedCatalog.value = archived;
  if (!focused) return;
  await nextTick();
  if (document.activeElement === document.body) archiveToggle.value?.focus();
}
function toggleSearch(event?: MouseEvent) {
  if (!authenticated.value) return;
  if (searchOpen.value) { closeSearch(); return; }
  // 重开搜索取消上次点选的结果，保留浏览器历史和通知发起的导航。
  if (typeof afterSearchClosed.value !== 'function') afterSearchClosed.value = undefined;
  if (event) searchToggle.value?.focus({ preventScroll: true });
  search.value = ''; searchArchived.value = archivedCatalog.value; returnToSearch.value = false; searchAutofocus.value = true; searchOpen.value = true;
}
function closeSearch() {
  // 直接取消时面板还在退场，后到的通知或历史导航也要等它释放焦点。
  if (searchOpen.value) afterSearchClosed.value ??= 'cancel';
  searchOpen.value = false;
  returnToSearch.value = false;
  search.value = '';
}
function deferUntilSearchCloses(navigate: SearchNavigation) {
  if (!searchOpen.value && !afterSearchClosed.value) return false;
  // 关闭动画只消费最后一次导航，选中的目标确定后再记入浏览历史。
  afterSearchClosed.value = navigate;
  searchOpen.value = false;
  return true;
}
function selectSearchThread(thread: DesktopThread) {
  if (!deferUntilSearchCloses(thread)) return;
  if (props.desktopWorkspace) search.value = '';
}
function finishSearchClose() {
  const navigate = afterSearchClosed.value;
  afterSearchClosed.value = undefined;
  if (typeof navigate === 'function') navigate();
  else if (typeof navigate === 'object') {
    returnToSearch.value = !props.desktopWorkspace;
    openThread(navigate);
  } else if (navigate === 'cancel' && !searchAutofocus.value && !searchOpen.value
    && view.value === 'projects' && canRestorePanelFocus()) {
    // 从聊天返回搜索时，原返回按钮已随聊天页停用。
    searchToggle.value?.focus({ preventScroll: true });
  }
}
const managementTarget = shallowRef<DesktopThread | null>(null);
const managementCatalog = shallowRef<ThreadCatalog>();
const managementThread = computed(() => managementOpen.value ? managementTarget.value ?? selectedThread.value : null);
watch(() => managementCatalog.value?.threads.value, threads => {
  const id = managementTarget.value?.id;
  if (!id || !threads) return;
  // 同一次更新可能先改名再移出搜索结果，保留来源目录最后一次给出的整行。
  const latest = threads.find(thread => thread.id === id);
  if (latest) managementTarget.value = latest;
}, { flush: 'sync' });
let restoreManagementFocus: (() => void | Promise<void>) | undefined;
function manageFromList(thread: DesktopThread, restoreRow: () => Promise<boolean>) {
  managementTarget.value = thread;
  managementCatalog.value = searchOpen.value ? searchCatalog : currentCatalog.value;
  restoreManagementFocus = async () => {
    const restored = await restoreRow();
    if (!restored && canRestorePanelFocus()) searchToggle.value?.focus({ preventScroll: true });
  };
  managementOpen.value = true;
}
function canRestorePanelFocus(opener?: Element) {
  const focused = document.activeElement;
  return !managementOpen.value && !goalOpen.value
    && (focused === document.body || focused === opener || !!focused?.closest('dialog:not([open])'));
}
function closeManagement() {
  managementOpen.value = false;
  managementTarget.value = null;
  managementCatalog.value = undefined;
}
function finishManagementClose() {
  if (managementOpen.value) return;
  const restore = restoreManagementFocus;
  restoreManagementFocus = undefined;
  if (canRestorePanelFocus()) void restore?.();
}
function searchShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  const commandKey = event.metaKey || event.ctrlKey ? event.key.toLowerCase() : '';
  if (commandKey === 'k') {
    event.preventDefault();
    if (event.repeat || document.querySelector('dialog[open]:not([aria-labelledby="global-search-title"])')) return;
    toggleSearch();
    return;
  }
  const onlyMine = event.altKey && event.key === 'ArrowDown';
  if (commandKey !== 'f' && !onlyMine) return;
  if (!props.desktopWorkspace || !selectedId.value || view.value !== 'chat' || usagePresented.value) return;
  if (onlyMine && (event.target as HTMLElement)?.closest?.('input, select, textarea, [contenteditable], [aria-haspopup]')) return;
  if (document.querySelector('dialog[open], .composer-popover, .inline-candidates')) return;
  event.preventDefault();
  if (!event.repeat) void findConversation(onlyMine);
}
const settingsOpen = ref(false);
const chatMenuTrigger = ref<HTMLButtonElement>();
const disconnecting = ref(false);
const disconnectError = ref('');
const disconnectFailure = ref<HTMLElement>();
const updateSettingsOpen = ref(false);
const goalOpen = ref(false);
const goalDrafts = useGoalDrafts(desktopStorageKey('codex-mobile-goal-drafts'));
watch(recoveredCreations, operations => {
  for (const operation of operations) {
    if (operation.receipt?.threadId) goalDrafts.bind(operation.target, operation.id, operation.receipt.threadId);
  }
}, { deep: true, flush: 'sync' });
const modeBusy = ref(false);
const scanOpen = ref(false);
const selectedId = ref('');
const filePreview = ref<InstanceType<typeof FilePreview>>();
const selectedThread = ref<DesktopThread | null>(null);
// 快照、分页与流式合并都替换轮次数组，正文不需要深层响应式代理。
const turns = shallowRef<Turn[]>([]);
// 仅记录本次打开后新到的轮次，首次快照与历史翻页不重播正文。
const arrivingTurns = new Set<string>();
const runningTurn = computed(() => {
  const history = turns.value;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.status === 'inProgress') return history[i];
  }
});
const historyCursor = ref<string | null>(null);
const changedFileCount = ref<number>();
const loadingHistory = ref(false);
const historyError = ref('');
const historyMode = ref<'initial' | 'scroll' | 'manual'>('initial');
const historyButton = computed<string>(previous => {
  // 重试期间保留原按钮，避免键盘焦点落到页面外。
  if (loadingHistory.value) return previous ?? '';
  if (historyError.value) return '重试加载';
  return historyCursor.value && historyMode.value === 'manual' ? '加载更早的消息' : '';
});
const showHistorySpinner = ref(false);
watch(loadingHistory, (loading, _, cleanup) => {
  if (!loading) return;
  const timer = setTimeout(() => { showHistorySpinner.value = true; }, 200);
  cleanup(() => { clearTimeout(timer); showHistorySpinner.value = false; });
}, { flush: 'sync' });
let historyRequest: AbortController | undefined;
type HistoryGap = { olderId: string; olderItemId?: string; newerId: string; prefixEndId?: string; cursor: string };
let historyGap: HistoryGap | undefined;
let restoringFrame: ConversationFrame | undefined;
const pendingSends = submissions.pendingSends;
const stopping = ref(false);
const resuming = ref(false);
const composerMenu = ref(false);
const reduceMotion = useReducedMotion();
const controlSpring = computed(() => reduceMotion.value
  ? { duration: 0 } : { type: 'spring' as const, visualDuration: .22, bounce: .12 });
const closedComposerMenu = computed(() => ({ opacity: 0, y: reduceMotion.value ? 0 : 8, scale: reduceMotion.value ? 1 : .97 }));
const composerPlus = ref<HTMLButtonElement>();
const voiceButton = ref<HTMLButtonElement>();
const chatMenu = ref(false);
const desktopPanelMedia = matchMedia('(min-width: 1180px)');
const wideDesktop = ref(desktopPanelMedia.matches);
const panelExpanded = ref(true);
const dockedChatPanel = computed(() => wideDesktop.value && panelExpanded.value);
const panelLabel = computed(() => wideDesktop.value ? (panelExpanded.value ? '收起对话面板' : '展开对话面板') : '对话更多操作');
const chatPanel = ref<HTMLElement>();
const chatActions = ref<HTMLElement>();
const workbenchOpen = ref(false);
const workbenchTrigger = ref<HTMLButtonElement>();
watch([selectedId, authenticated, view, () => capabilities.value.workbench], () => { workbenchOpen.value = false; });
function openWorkbench() {
  if (!wideDesktop.value) chatMenuTrigger.value?.focus({ preventScroll: true });
  chatMenu.value = false;
  panelExpanded.value = true;
  workbenchOpen.value = true;
}
async function closeWorkbench() {
  workbenchOpen.value = false;
  await nextTick();
  if (view.value === 'chat' && !workbenchOpen.value) {
    (dockedChatPanel.value ? workbenchTrigger : chatMenuTrigger).value?.focus();
  }
}

function updatePanelLayout(event: MediaQueryListEvent) {
  if (!panelExpanded.value) workbenchOpen.value = false;
  wideDesktop.value = event.matches;
  chatMenu.value = false;
  if (!dockedChatPanel.value && chatPanel.value?.contains(document.activeElement)) {
    chatMenuTrigger.value?.focus({ preventScroll: true });
  }
}

async function toggleChatPanel(event: MouseEvent) {
  composerMenu.value = false;
  if (wideDesktop.value) panelExpanded.value = !panelExpanded.value;
  else chatMenu.value = !chatMenu.value;
  if (!chatMenu.value) return;
  await nextTick();
  if (!chatPanel.value) return;
  if (props.desktopWorkspace && event.detail) {
    chatPanel.value.scrollTop = 0;
    chatPanel.value.focus({ preventScroll: true });
  } else chatActions.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
}

function preserveChatActionFocus({ el, props }: VNode) {
  // 聚焦项即将因断线或撤权禁用，先把键盘焦点交给菜单，保留方向键和 Escape。
  if (props?.disabled && el === document.activeElement && (chatMenu.value || dockedChatPanel.value)) {
    chatActions.value?.focus({ preventScroll: true });
  }
}

async function preserveComposerMenuFocus({ el }: VNode) {
  const button = document.activeElement;
  if (!(el instanceof HTMLElement) || !(button instanceof HTMLButtonElement) || !el.contains(button)) return;
  await nextTick();
  // 切换模式会暂时禁用按钮，撤回委派权限还会直接移除按钮。
  if (!composerMenu.value || (!button.disabled && el.contains(button))) return;
  if (document.activeElement === document.body || document.activeElement === button) el.focus({ preventScroll: true });
}

function closeChatPanel() {
  if (wideDesktop.value) panelExpanded.value = false;
  chatMenu.value = false;
  chatMenuTrigger.value?.focus({ preventScroll: true });
}

const contextOpen = ref(false);
const contextSearchFirst = ref(true);
const delegationOpen = ref(false);
const delegationError = ref('');
const delegationParts = shallowRef<ReturnType<typeof splitDraftContext> & { prompt: string; editVersion: number }>({
  prompt: '', text: '', contexts: [], editVersion: 0,
});
let delegationRevision = 0;
let delegationCapabilityState = capabilities.value.send === true && capabilities.value.delegation === true;
let delegationSuspendedKey = '';
const delegationEditVersions = new Map<string, number>();
const interactions = ref<PendingInteraction[]>([]);
const interactionReplies = ref(new InteractionReplyState());
const interactionState = ref({ expanded: false, pending: false });
const canReplyToInteraction = computed(() => {
  const support = capabilities.value;
  return support.native && interactionReplies.value.active?.source === 'async-message'
    ? support.asyncReplies : support.interactions;
});
const reviewRequests = computed(() => {
  const replies = interactionReplies.value;
  return replies.threadId === selectedId.value ? replies.visible.filter(entry => replies.confirmed(entry)) : [];
});
const notice = ref('');
watch(notice, (value, _, cleanup) => {
  if (!value) return;
  const timer = setTimeout(() => { notice.value = ''; }, 3500);
  cleanup(() => clearTimeout(timer));
});
const pendingMessages = ref<{ threadId: string; requestId: string; prompt: string; images: UploadedImage[]; accepted: boolean; draftEdit?: symbol; after?: { turnId?: string; itemCount: number } }[]>([]);
const draftsStorageKey = desktopStorageKey('codex-mobile-drafts');
const modelDraftsStorageKey = desktopStorageKey('codex-mobile-model-drafts');
const drafts = reactive<Record<string, string>>(readDrafts());
const draftEdits = new Map<string, symbol>();
const modelDrafts = reactive<Record<string, MessageModel>>(readModelDrafts());
const error = ref('');
const messageQueue = useMessageQueue({ threadId: () => capabilities.value.queue ? selectedId.value : '', authenticated: () => authenticated.value });
const { queue: queueState, loading: queueLoading, busy: queueBusy, error: queueError } = messageQueue;
const { status: streamStatus, showDisconnect, loading: loadingInitial, error: connectionError, resume: resumeStream, interactionAuthority } = useThreadStream({
  threadId: () => selectedId.value,
  active: () => view.value === 'chat' && !usagePresented.value,
  authenticated: () => authenticated.value,
  snapshot: applySnapshot,
  update: applyUpdate,
  queue: messageQueue.acceptSnapshot,
  queueError: messageQueue.acceptError,
  expired: expireConnection,
});
const createdThread = useCreatedThread(submissions, () => selectedId.value, () => authenticated.value, () => streamStatus.value === 'connected');
const firstTurnPending = createdThread.firstTurnPending;
const shell = ref<HTMLElement>();
const scroller = ref<HTMLElement>();
function focusAfterHistoryButton({ el, key }: VNode) {
  if (!historyRequest || key !== selectedId.value || view.value !== 'chat' || usagePresented.value || document.activeElement !== el) return;
  // 移除重试或手动加载按钮前回焦正文，补页后的阅读位置仍由原锚点恢复。
  scroller.value?.focus({ preventScroll: true });
}
const navigatorPanel = ref<InstanceType<typeof ConversationNavigator>>();
const pendingPanel = ref<InstanceType<typeof PendingInteractions>>();
const returnPlace = shallowRef<ConversationReadingPlace | 'latest'>();
const currentHit = ref<HTMLElement>();
const readingTurn = ref('');
const readingPendingNotice = '正文仍在加载，请稍后重试。';
function clearReadingHit(restoredTurn = '') {
  currentHit.value?.classList.remove('reading-hit');
  currentHit.value = undefined;
  returnPlace.value = undefined;
  readingTurn.value = restoredTurn;
  if (notice.value === readingPendingNotice) notice.value = '';
}
type ReadingFocusTarget = { trigger: HTMLElement; threadId: string };
function readingFocusTarget(trigger?: HTMLElement): ReadingFocusTarget | undefined {
  if (!trigger || document.activeElement !== trigger || !selectedId.value) return;
  return { trigger, threadId: selectedId.value };
}
function restoreReadingFocus(target?: ReadingFocusTarget) {
  if (!target) return;
  void nextTick(() => {
    if (target.threadId !== selectedId.value || view.value !== 'chat' || usagePresented.value
      || target.trigger.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    scroller.value?.focus({ preventScroll: true });
  });
}
const historyLayoutWidth = ref(0);
const chatPane = ref<HTMLElement>();
const chatTopbar = ref<HTMLElement>();
const composerRegion = ref<HTMLElement>();
const composer = ref<InstanceType<typeof PlainTextInput>>();
const queuePanel = ref<InstanceType<typeof MessageQueue>>();
const editingQueue = computed(() => props.desktopWorkspace && queuePanel.value?.editingOpen);
const composerDock = ref<HTMLElement>();
const composerForm = ref<HTMLFormElement>();
const toolbar = ref<HTMLElement>();
const narrowTools = ref(false);
watch(toolbar, (element, _, cleanup) => {
  if (!props.desktopWorkspace || !element) return;
  const observer = new ResizeObserver(([entry]) => {
    if (entry && entry.contentRect.width > 0) narrowTools.value = entry.contentRect.width <= 360;
  });
  observer.observe(element);
  cleanup(() => observer.disconnect());
});
const voiceInMenu = computed<boolean>(previous => composerMenu.value && previous !== undefined
  ? previous : narrowTools.value && !voice.busy.value);
const desktopAnchor = computed(() => props.desktopWorkspace ? composerForm.value : undefined);
const permissionPicker = ref<InstanceType<typeof PermissionSettings>>();
const contextPicker = ref<InstanceType<typeof ComposerContext>>();
const imagePicker = ref<HTMLInputElement>();
const stickToBottom = ref(true);
const newOutput = ref(false);
const latestInHeader = ref(false);
const latestButton = ref<HTMLButtonElement>();
watch(latestInHeader, async () => {
  const previous = latestButton.value;
  if (!previous || document.activeElement !== previous) return;
  await nextTick();
  if (document.activeElement === previous || document.activeElement === document.body) {
    latestButton.value?.focus({ preventScroll: true });
  }
});
const { preference: themePreference, colorScheme: theme } = useBrowserTheme(() => authenticated.value && view.value === 'projects' ? 'navigation' : 'chat');
const notifications = useNotifications(() => authenticated.value, openNotifiedThread);
const activeProject = computed(() => newChat.value && newChatProject.value?.projectId === selectedProjectId.value
  ? newChatProject.value : projects.value.find(project => project.projectId === selectedProjectId.value));
const threadCwd = computed(() => selectedThread.value?.cwd);
const workspaceDirectory = computed(() => threadCwd.value || activeProject.value?.path);
const projectTitle = computed(() => activeProject.value?.label || (selectedProjectId.value === 'other' ? '其他对话' : '项目'));
const draftKey = computed(() => newChat.value ? 'new:' + selectedProjectId.value : selectedId.value);
const sending = computed(() => pendingSends.has(draftKey.value) || resuming.value);
const currentOperation = computed(() => unresolvedOperations.value.find(operation => operation.target === draftKey.value));
const operationRetryFocus = ref<'chat' | 'catalog'>();
const showChatOperationRetry = computed(() => !!currentOperation.value || !!operationsError.value || operationRetryFocus.value === 'chat');
const currentCreation = computed(() => recoveredCreations.value.find(operation => operation.target === draftKey.value));
const ImageNotes = defineAsyncComponent(() => import('./features/composer/ImageNotes.vue'));
const annotatedId = ref('');
const annotatedImage = computed(() => draftImages.value.find(image => image.id === annotatedId.value));
watch(draftKey, () => { annotatedId.value = ''; });
const attachments = useImageAttachments({ draftKey: () => draftKey.value });
const { images: draftImages, uploading: imagesUploading, hasErrors: imageErrors } = attachments;
const conversationHistory = useConversationHistory({
  capture: () => selectedId.value ? {
    threadId: selectedId.value, projectId: selectedProjectId.value, thread: selectedThread.value,
    turns: historyGap ? historyBeforeGap(historyGap) : turns.value,
    historyCursor: historyCursor.value, changedFileCount: changedFileCount.value, scrollTop: scroller.value?.scrollTop || 0, readingPlace: currentReadingPlace(),
    stickToBottom: stickToBottom.value, newOutput: newOutput.value,
  } : undefined,
  activate: activateConversation,
  restoreDraft: projectId => { if (authenticated.value) startNewChat(projectId, true); },
  onLinkError: showConversationLinkError,
});

const draft = computed({
  get: () => drafts[draftKey.value] || '',
  set: (value: string) => {
    const key = draftKey.value;
    markDraftEdited(key);
    drafts[key] = value;
  },
});
const modelSelection = computed({
  get: () => newChat.value ? {} : modelDrafts[draftKey.value] || {},
  set: (value: MessageModel) => {
    if (value.model || value.thinking) modelDrafts[draftKey.value] = value;
    else delete modelDrafts[draftKey.value];
  },
});
const draftParts = computed<ReturnType<typeof splitDraftContext> & { prefix?: string }>(previous => {
  const value = draft.value;
  // 前缀包含分隔空行。无引用时仍要识别直接粘贴到正文开头的引用。
  if (previous?.prefix && value.startsWith(previous.prefix)) {
    return { ...previous, text: value.slice(previous.prefix.length) };
  }
  const parts = splitDraftContext(value);
  return parts.contexts.length ? { ...parts, prefix: composeDraftContext(parts.contexts, '') } : parts;
});
const draftText = computed({
  get: () => draftParts.value.text,
  set: (value: string) => { draft.value = (draftParts.value.prefix || '') + value; },
});
const voice = useVoiceInput({
  contextKey: () => draftKey.value,
  readDraft: () => draftText.value,
  writeDraft: (text) => { draftText.value = text; },
});
function resolveLoadedItem(item: ThreadItem) {
  return conversationHistory.loadedItem(selectedId.value, item);
}
function recentQuestion(threadId: string) {
  const history = threadId === selectedId.value ? turns.value : conversationHistory.recentTurns(threadId);
  if (!history) return;
  for (let i = history.length - 1; i >= 0; i--) {
    const question = navigationMessages([history[i]!], false, item => conversationHistory.loadedItem(threadId, item)).at(-1);
    if (question) return question.text.slice(0, 120);
  }
}
const managementPending = computed(() => {
  if (!managementOpen.value) return '';
  const target = managementTarget.value;
  const id = target?.id || selectedId.value;
  const items: string[] = [];
  if (id === selectedId.value && view.value === 'chat') {
    if (active.value) items.push('任务执行中');
    if (interactionReplies.value.threadId === id && interactionReplies.value.pending.length) items.push('有待处理请求');
    if (queueState.value?.messages.length) items.push('队列中还有消息');
  } else {
    // 标未读回执让正文重开的面板退回列表时，只取普通目录的提醒，保留正文的聊天信息。
    let catalog = managementCatalog.value;
    if (!catalog && target?.isUnread && !target.archived) catalog = normalCatalog;
    const status = catalog?.statuses.value?.get(id);
    if (status) items.push(status);
  }
  if (pendingSends.has(id) || unresolvedOperations.value.some(operation => operation.target === id)) items.push('投递待确认');
  return items.join('、');
});
type ReviewLineDraft = { threadId: string; turnId: string; path: string; itemId: string; number: number; text: string; removed: boolean; comment: string };
const reviewTarget = ref<{ turnId: string; path: string; source?: { itemId: string; number: number; text: string; pending?: boolean } }>();
const reviewDrafts = reactive(new Map<string, ReviewLineDraft>());
function reviewDraftKey(threadId: string, turnId: string, path: string, itemId: string) {
  return [threadId, turnId, path, itemId].join('\u0000');
}
function reviewDraftFor(itemId: string) {
  const target = reviewTarget.value;
  return target && reviewDrafts.get(reviewDraftKey(selectedId.value, target.turnId, target.path, itemId));
}
function reviewSourceFor(itemId: string) {
  const draft = reviewDraftFor(itemId);
  if (draft) return { itemId, number: draft.number, text: draft.text, pending: true };
  const source = reviewTarget.value?.source;
  return source?.itemId === itemId && !source.pending ? source : undefined;
}
function openReview(turnId: string, path: string) {
  const pending = [...reviewDrafts.values()].reverse().find(draft => draft.threadId === selectedId.value
    && draft.turnId === turnId && draft.path === path);
  reviewTarget.value = { turnId, path, source: pending ? { itemId: pending.itemId, number: pending.number, text: pending.text, pending: true } : undefined };
}
function updateReviewDraft(itemId: string, draft?: { number: number; text: string; removed: boolean; comment: string }) {
  const target = reviewTarget.value;
  if (!target || !selectedId.value) return;
  const key = reviewDraftKey(selectedId.value, target.turnId, target.path, itemId);
  if (!draft) {
    reviewDrafts.delete(key);
    if (target.source?.itemId === itemId && target.source.pending) target.source = undefined;
    return;
  }
  reviewDrafts.set(key, { threadId: selectedId.value, turnId: target.turnId, path: target.path, itemId, ...draft });
}
// 其他轮次追加正文时，目标轮的条目引用不变，无需重新筛选编辑。
const reviewTurnItems = computed(() => {
  const target = reviewTarget.value;
  return target && findStreamEntry(turns.value, target.turnId)?.items;
});
// 同轮正文追加也会替换条目数组，只有已完成编辑的引用或顺序变化才重新汇总。
const reviewEdits = computed<ThreadItem[] | undefined>(previous => {
  const items = reviewTurnItems.value;
  if (!items) return;
  const edits = items.filter(item => item.type === 'fileChange' && item.status === 'completed');
  return previous?.length === edits.length && edits.every((edit, index) => edit === previous[index]) ? previous : edits;
});
const reviewFiles = computed(() => {
  const edits = reviewEdits.value;
  return edits && turnFileChanges(edits);
});
const reviewedFile = computed(() => {
  const path = reviewTarget.value?.path;
  return reviewFiles.value?.find(file => file.path === path);
});
const quoteSources = computed(() => [...draftText.value.matchAll(/^> (.+?) · 轮次 (\S+) · 记录 (\S+)\r?\n> ([^\r\n]*)/gm)]
  .map(([, label, turnId, rowId, excerpt]) => ({ label: label!, turnId: turnId!, rowId: rowId!, excerpt: excerpt! })));
function showSource({ label, turnId, rowId, excerpt }: typeof quoteSources.value[number]) {
  const turn = findStreamEntry(turns.value, turnId);
  const item = turn && findStreamEntry(turn.items, rowId);
  if (!item) { notice.value = '原记录已变化或尚未加载，草稿保留了原摘录。'; return; }
  if (item.type !== 'fileChange') { locateMessage(turnId, rowId); return; }
  const line = / · 原?第 (\d+) 行$/.exec(label);
  const path = line ? label.slice(0, line.index) : label;
  if (item.status !== 'completed' || !item.changes?.some((change: { path: string }) => change.path === path)) {
    notice.value = '未找到原文件记录，草稿保留了原摘录。';
    return;
  }
  reviewTarget.value = { turnId, path, source: line ? { itemId: rowId, number: Number(line[1]), text: excerpt } : undefined };
}
let focusAfterReview = false;
function focusQuote() {
  if (view.value !== 'chat' || interactionState.value.expanded) return;
  restoreComposerFocus();
  composer.value?.setCaret(draftText.value.length);
}
function reviewClosed() {
  if (focusAfterReview) focusQuote();
  focusAfterReview = false;
}
function preventRepeatedReviewEnter(event: KeyboardEvent) {
  if (!event.repeat || event.isComposing || event.keyCode === 229) return;
  const target = event.target as HTMLElement;
  // 面板上只接管关闭抓手，差异行和批注由各自的控件处理。
  if (target.tagName === 'BUTTON' && (target === event.currentTarget || target.classList.contains('native-sheet-handle'))) {
    event.preventDefault();
  }
}
provide(quoteKey, (threadId, itemId, label, text, comment) => {
  if (threadId !== selectedId.value || view.value !== 'chat') return false;
  const source = turns.value.find(turn => findStreamEntry(turn.items, itemId));
  if (!source || !text.trim()) return false;
  if (editingQueue.value || voice.busy.value) {
    notice.value = '请先结束队列编辑或语音输入，再添加引用。';
    return false;
  }
  const excerpt = '> ' + label.replace(/[\r\n]/g, ' ') + ' · 轮次 ' + source.id + ' · 记录 ' + itemId + '\n> ' + text.replace(/\n/g, '\n> ') + '\n\n';
  draftText.value = (draftText.value ? draftText.value + '\n\n' : '') + excerpt + (comment || '');
  if (reviewedFile.value) {
    focusAfterReview = true;
    reviewTarget.value = undefined;
    chatMenu.value = false;
  } else void nextTick(() => { if (threadId === selectedId.value) focusQuote(); });
  return true;
});
function canReloadApp(switchingDevice = false) {
  return (switchingDevice || !props.devicePickerOpen) && (switchingDevice || !booting.value) && !pendingSends.size && !stopping.value && !voice.busy.value && !settingsOpen.value && !updateSettingsOpen.value && !goalOpen.value && !modeBusy.value
    && !pendingMessages.value.some(message => !message.accepted) && !scanOpen.value && !projectPickerOpen.value && !filterOpen.value
    && !notifications.busy.value && !delegationOpen.value && !contextOpen.value && !queueBusy.value && !interactions.value.some(entry => entry.replySupported)
    && attachments.canReload.value
    && !document.querySelector(switchingDevice ? '.composer-popover, .queue-edit-form' : '.composer-popover, .queue-edit-form, .workbench')
    && ![...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].some(dialog =>
      dialog.getAttribute('aria-labelledby') !== 'desktop-picker-title'
      && !(switchingDevice && dialog.querySelector('.workbench')));
}
function openConversationLink(event: MouseEvent) {
  const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button.file-preview-link') : null;
  const url = target?.dataset.filePreview;
  if (!target || !url) return conversationHistory.openLink(event);
  if (!url.startsWith(threadUrl(selectedId.value, 'attachment') + '?') || !url.endsWith('&preview=file')) return;
  const file = previewFile(new URL(url, location.origin).searchParams.get('path') || '');
  if (file && file.kind !== 'disabled') void filePreview.value?.open(url, { name: file.name, kind: file.kind, line: file.line, column: file.column }, target);
}
function preserveBeforeReload() {
  if (!saveDrafts() && Object.values(drafts).some(Boolean)) return false;
  if (!saveModelDrafts() && Object.keys(modelDrafts).length) return false;
  if (!attachments.saveDrafts()) return false;
  updateAddress(navigationOpen.value ? '' : selectedId.value);
  return true;
}
function prepareDeviceSwitch() {
  if (workbenchPanel.value && !workbenchPanel.value.prepareDeviceSwitch()) {
    error.value = workbenchPanel.value.getDeviceSwitchError?.() || '请先完成当前操作，再切换电脑。';
    return false;
  }
  if (!canReloadApp(true)) { error.value = '请先完成当前操作，再切换电脑。'; return false; }
  if (!preserveBeforeReload()) { error.value = '草稿暂时无法保存，请先复制草稿。'; return false; }
  return true;
}
defineExpose({ prepareDeviceSwitch });

const appUpdate = useAppUpdate({ enabled: import.meta.env.PROD, canReload: canReloadApp, beforeReload: preserveBeforeReload });
const desktopUpgrade = useDesktopUpgrade(result => {
  if (result.failed) error.value = result.message;
  else notice.value = result.message;
  resumeStream();
  if (result.updated) void appUpdate.check();
});
const visibleNotice = computed(() => notice.value || (desktopUpgrade.reconnecting.value
  ? '正在等待升级后的连接…' : desktopUpgrade.upgrading.value ? desktopUpgrade.progress.value?.message || '电脑正在后台升级…' : ''));
const navigationNotice = computed(() => visibleNotice.value
  || (error.value === desktopUpgrade.unconfirmed.value?.message ? error.value : ''));
watch(desktopUpgrade.unconfirmed, (_, previous) => {
  if (previous && error.value === previous.message) error.value = '';
});
const visibleConnectionError = computed(() => selectedId.value && showDisconnect.value && !desktopUpgrade.reconnecting.value ? connectionError.value : '');
const connectingLabel = computed(() => streamStatus.value === 'checking' ? '正在核对对话' : turns.value.length ? '正在同步对话' : '正在读取对话');
const livePresentation = computed(() => streamStatus.value === 'connected' || streamStatus.value === 'checking');
const turnPresentation = computed(() => ({
  threadId: selectedId.value, theme: theme.value, cwd: threadCwd.value,
  live: view.value === 'chat' && !usagePresented.value && livePresentation.value,
  layoutWidth: historyLayoutWidth.value,
} as const));
// 等正文排版方式确定后再测离屏高度，避免上翻时逐轮修正纯文字占位。
const deferredTurnCount = computed(() => !props.desktopWorkspace && (markdownPreview.value || markdownPreviewFailed.value)
  ? Math.max(0, turns.value.length - 12) : 0);
const navigationConnectionLabel = computed(() => {
  if (catalogError.value) return '连接待恢复';
  if (view.value !== 'chat' || !selectedId.value) return '当前电脑';
  if (streamStatus.value === 'connected') return '已连接电脑';
  if (streamStatus.value === 'history') return '本机历史';
  return streamStatus.value === 'disconnected' ? '连接待恢复' : connectingLabel.value;
});
const directSubagentInputError = 'direct app-server input is not allowed for multi-agent v2 sub-agents';
const subagentInputRejected = computed(() => error.value.includes(directSubagentInputError));
const visibleError = computed(() => visibleConnectionError.value || (subagentInputRejected.value ? '' : error.value));
watch(authenticated, active => {
  if (!active) {
    desktopUpgrade.stop();
    pendingMessages.value = [];
  }
});
async function reloadPage() {
  if (!canReloadApp()) { error.value = '请先完成当前操作，再重新打开页面。'; return; }
  if (!preserveBeforeReload()) { error.value = '草稿暂时无法保存，请先复制草稿。'; return; }
  try {
    const reload = (window as Window & { reloadCodexPage?: () => Promise<void> }).reloadCodexPage;
    if (reload) await reload();
    else location.reload();
  } catch { error.value = '暂时无法重新打开页面，请检查连接后重试。'; }
}
const voiceNotice = computed(() => voice.error.value || ({
  idle: '', starting: '正在启动麦克风…',
  listening: '正在听，点击麦克风结束识别', stopping: '正在完成识别…',
}[voice.phase.value]));
const voiceButtonLabel = computed(() => ({
  idle: '语音输入', starting: '取消语音启动', listening: '结束语音输入', stopping: '取消语音等待',
}[voice.phase.value]));
const hasMessage = computed(() => !!draft.value.trim() || !!draftImages.value.length);
const composerExpanded = computed(() => hasMessage.value || !!voiceNotice.value || composerMenu.value);
const currentMode = computed(() => selectedThread.value?.goal && selectedThread.value.goal.status !== 'complete'
  ? 'goal' : selectedThread.value?.mode === 'plan' ? 'plan' : 'default');
const goalSummary = computed(() => {
  const goal = selectedThread.value?.goal || selectedThread.value?.completedGoal;
  if (!goal) return;
  const budget = goal.tokenBudget === null ? '' : ` / ${goal.tokenBudget.toLocaleString('zh-CN')}`;
  return {
    objective: goal.objective,
    detail: `${goalStatusLabels[goal.status]} · ${goal.tokensUsed.toLocaleString('zh-CN')} Token${budget}`,
  };
});

watch(selectedId, (id) => {
  if (id) void Promise.all([import('./features/conversation/TurnView.vue'), import('./features/conversation/ItemView.vue'), preloadMarkdownPreview()]).catch(() => {});
});
watch(() => interactionState.value.expanded, (expanded) => {
  if (expanded) { composerMenu.value = false; voice.clear(); }
});

let goalOpener: Element | null = null;
function openGoal() {
  if (!capabilities.value.goals) return;
  goalOpener = document.activeElement;
  composerMenu.value = false;
  goalOpen.value = true;
}
function finishGoalClose() {
  if (goalOpen.value) return;
  const opener = goalOpener;
  goalOpener = null;
  // 原生面板可能先恢复入口。用户已改到别处时，保留新的焦点。
  if (opener && canRestorePanelFocus(opener)) restoreComposerFocus();
}
function applyGoal(value: GoalState & { threadId: string }) {
  if (value.goal || value.completedGoal) goalDrafts.finish(value.threadId);
  syncGoalSummary(value);
}
function syncGoalSummary(value: GoalState & { threadId: string }) {
  if (selectedThread.value?.id === value.threadId) updateThread({ ...selectedThread.value,
    goal: value.goal, completedGoal: value.completedGoal ?? selectedThread.value.completedGoal });
}
async function changeMode(mode: 'default' | 'plan') {
  if (!capabilities.value.settings) { error.value = '手机模式修改尚未开放，请在官方 Codex 修改。'; return; }
  if (modeBusy.value || !selectedId.value || streamStatus.value !== 'connected') return;
  const thread = selectedId.value;
  modeBusy.value = true;
  try {
    const result = await request<{ applied: boolean; mode: string }>(threadUrl(thread, 'settings'), { method: 'POST', body: JSON.stringify({ mode }) });
    if (!result.applied || result.mode !== mode) throw new Error('模式尚未确认，请重新读取聊天。');
    if (selectedThread.value?.id === thread) updateThread({ ...selectedThread.value, mode });
  }
  catch (failure) { if (selectedId.value === thread) error.value = (failure as Error).message; }
  finally { modeBusy.value = false; }
}

async function createGoal(input: GoalInput, onCreated: (threadId: string) => void, signal: AbortSignal): Promise<void> {
  if (!capabilities.value.goals) throw new Error('请在官方 Codex 创建和设置目标；当前草稿保留。');
  if (!newChat.value) throw new Error('请先打开需要设置目标的聊天。');
  const prompt = composeDraftContext(draftParts.value.contexts, `请准备完成以下目标，等我设置目标与预算后再开始：\n${input.objective}`);
  const sent = captureDraft();
  const operation = await submitNewChat(sent, prompt, id => goalDrafts.save(sent.key, id, input, () => clearSubmittedDraft(sent)));
  const threadId = operation.receipt.threadId;
  signal.throwIfAborted();
  if (draftKey.value !== sent.key || !newChat.value) throw new Error('聊天已创建，请在原聊天中设置目标。');
  onCreated(threadId);
  restoreCreation(operation);
  await createdThread.waitUntilReady(threadId, 'goals', signal);
  signal.throwIfAborted();
  const state = await request<GoalState>(threadUrl(threadId, 'goal'), { method: 'PATCH', body: JSON.stringify({ ...input, status: 'active' }), signal });
  if (!matchesGoal(state.goal || state.completedGoal, threadId, input)) throw new Error('聊天已创建，目标尚未确认。请重新读取目标。');
  applyGoal({ threadId, ...state });
}

function managedThread(result: { threadId: string; title?: string; pinned?: boolean; read?: boolean; archived?: boolean; deleted?: boolean }) {
  const target = managementThread.value;
  const current = selectedThread.value;
  const isCurrent = current?.id === result.threadId;
  const leaveCurrent = isCurrent && (result.deleted || result.archived || result.read === false);
  const changes: Partial<DesktopThread> = {};
  if (result.archived !== undefined) changes.archived = result.archived;
  if (result.deleted || result.archived !== undefined) removeCatalogThread(result.threadId);
  if (result.title !== undefined) changes.title = result.title;
  if (result.pinned !== undefined) changes.pinnedIndex = result.pinned ? 1 : undefined;
  if (result.read !== undefined) updateCatalogThread({ id: result.threadId, isUnread: !result.read });
  // 正文保留时由 updateThread 一并写入目录，其他聊天只合并回执字段。
  if (isCurrent && !leaveCurrent) updateThread({ ...current, ...changes });
  else if (result.title !== undefined || result.pinned !== undefined) updateCatalogThread({ id: result.threadId, ...changes });
  if (result.title !== undefined && search.value.trim() && !result.title.toLowerCase().includes(search.value.trim().toLowerCase())) {
    searchCatalog.removeCatalogThread(result.threadId);
  }
  if (leaveCurrent) {
    openProjects();
    selectedId.value = '';
    selectedThread.value = null;
    updateAddress('');
  }
  // 通知打断后可能已重开同一聊天。返回列表时为新面板保留目标，已确认删除的聊天除外。
  if (target?.id === result.threadId) {
    if (result.deleted) closeManagement();
    else if (managementTarget.value || !selectedThread.value) {
      if (result.read !== undefined) changes.isUnread = !result.read;
      managementTarget.value = { ...target, ...changes };
    }
  }
  for (const catalog of [normalCatalog, archiveCatalog, searchCatalog]) void catalog.refresh(true);
  if (result.archived === false) notice.value = '已恢复';
}

function restoreComposerFocus() {
  if (view.value === 'chat' && !interactionState.value.expanded) {
    composer.value?.focus({ preventScroll: newChat.value });
    void nextTick(resizeComposer);
  }
}

function openSettings(event: MouseEvent, trigger = event.currentTarget as HTMLButtonElement) {
  // 菜单项打开设置后会隐藏，让面板在退出时回到仍然可见的入口。
  trigger.focus({ preventScroll: true });
  chatMenu.value = false;
  settingsOpen.value = true;
}

function openConversationSettings() {
  chatMenuTrigger.value?.focus({ preventScroll: true });
  chatMenu.value = false;
  modelPicker.value?.review();
}

function toggleComposerMenu() {
  composerMenu.value = !composerMenu.value;
  chatMenu.value = false;
  if (composerMenu.value && document.activeElement === document.body) composerPlus.value?.focus({ preventScroll: true });
}

function closeComposerMenu() {
  const restoreFocus = document.activeElement?.classList.contains('composer-menu-backdrop');
  composerMenu.value = false;
  if (restoreFocus) void nextTick(() => composerPlus.value?.focus({ preventScroll: true }));
}

function closeMenusFromBackdrop() {
  const trigger = composerMenu.value ? composerPlus : chatMenuTrigger;
  composerMenu.value = false;
  chatMenu.value = false;
  void nextTick(() => trigger.value?.focus({ preventScroll: true }));
}

function openManagement() {
  chatMenuTrigger.value?.focus({ preventScroll: true });
  restoreManagementFocus = () => {
    (view.value === 'chat' ? chatMenuTrigger : searchToggle).value?.focus({ preventScroll: true });
  };
  chatMenu.value = false;
  managementOpen.value = true;
}

watch(() => {
  if (composerMenu.value) return chatPane.value?.querySelector<HTMLElement>('#composer-menu');
  return chatMenu.value || dockedChatPanel.value ? chatPanel.value : undefined;
}, (menu, _, cleanup) => {
  if (!menu) return;
  if (composerMenu.value) menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });

  // 临时菜单和常驻面板共用滚动容器，尺寸变化时只跟随仍持焦且被裁切的操作。
  const observer = new ResizeObserver(() => {
    const item = menu.querySelector<HTMLButtonElement>('button[role^="menuitem"]:focus');
    if (!item) return;
    const top = item.offsetTop;
    const height = item.offsetHeight;
    const { scrollTop, clientHeight } = menu;
    if (top < scrollTop || top + height > scrollTop + clientHeight) {
      menu.scrollTop = top - (clientHeight - height) / 2;
    }
  });
  observer.observe(menu);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

function dismissVoiceError(event: MouseEvent) {
  if (event.detail === 0 && event.currentTarget === document.activeElement) {
    const microphone = voiceButton.value;
    const target = microphone && !microphone.disabled ? microphone : composerPlus.value;
    target?.focus({ preventScroll: true });
  }
  voice.error.value = '';
}

function toggleVoice() {
  if (voice.busy.value) voice.stop();
  else {
    composer.value?.blur();
    if (!voice.start()) composer.value?.focus();
  }
}

// 启动和手动核对可以接管旧请求，同一次回前台的自动事件共用在途核对。
function loadOperations() {
  const check = submissions.loadOperations();
  operationCheck = check;
  return check.finally(() => {
    if (operationCheck === check) operationCheck = undefined;
  });
}

function retryOperations(event: MouseEvent, source: 'chat' | 'catalog') {
  const takeover = source === 'chat' && currentOperation.value;
  if (!takeover && !operationsError.value) return;
  // 核对开始会清空错误。只保留键盘触发的原按钮，移焦后不再主动回焦。
  operationRetryFocus.value = !takeover && event.detail === 0 && event.currentTarget === document.activeElement ? source : undefined;
  return loadOperations().finally(() => {
    if (!operationCheck) operationRetryFocus.value = undefined;
  });
}

function onPageVisibility() {
  if (document.hidden) {
    voice.clear();
  } else {
    retryDesktopConnection();
    previewRefresh.value++;
  }
}

function onLocalWorkspace(event: Event) {
  if (!desktopClient || props.desktopName || !authenticated.value) return;
  const threadId = (event as CustomEvent).detail;
  if (typeof threadId === 'string' && threadId && (view.value !== 'chat' || threadId !== selectedId.value)) openNotifiedThread(threadId);
  previewRefresh.value++;
}

watch(() => props.desktopStatus, status => {
  if (status === 'online') retryDesktopConnection();
});

function retryDesktopConnection() {
  if (!document.hidden && authenticated.value && !operationCheck && (!operationsReady.value || unresolvedOperations.value.length)) void loadOperations();
  if (!document.hidden && props.desktopName && props.desktopStatus !== 'offline' && !authenticated.value && !booting.value
    && loginFailureStatus.value !== 401) void initializeConnection();
}

function expireConnection() {
  submissions.invalidate();
  interactionReplies.value = new InteractionReplyState();
  reviewDrafts.clear();
  authenticated.value = false;
  conversationHistory.clear();
  clearConversation();
  loginFailureStatus.value = 401;
  loginError.value = props.desktopName
    ? desktopClient ? '配对已失效，请使用这台电脑的新连接链接。' : '配对已失效，请重新扫描这台电脑的云连接二维码。'
    : desktopClient ? '本机会话已过期，请从 Codex Mobile 重新打开本机聊天。' : '连接已过期，请重新扫码或输入连接密钥。';
}

function preventPageZoom(event: Event) { event.preventDefault(); }

function dismissChatError() {
  if (visibleConnectionError.value) connectionError.value = '';
  else error.value = '';
}

function readDrafts(): Record<string, string> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftsStorageKey) || '{}');
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}
function saveDrafts() {
  // 同步监听已逐项跟踪草稿，序列化时直接读取原始字符串表。
  try { sessionStorage.setItem(draftsStorageKey, JSON.stringify(toRaw(drafts))); return true; }
  catch { return false; }
}
const draftWatcher = watch(drafts, saveDrafts, { deep: true, flush: 'sync' });
function readModelDrafts(): Record<string, MessageModel> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(modelDraftsStorageKey) || '{}');
    return Object.fromEntries(Object.entries(saved).flatMap(([key, value]) => {
      if (!value || typeof value !== 'object') return [];
      const { model, thinking } = value as MessageModel;
      const selection = { ...(typeof model === 'string' && model ? { model } : {}), ...(typeof thinking === 'string' && thinking ? { thinking } : {}) };
      return Object.keys(selection).length ? [[key, selection]] : [];
    }));
  } catch { return {}; }
}
function saveModelDrafts() {
  try { sessionStorage.setItem(modelDraftsStorageKey, JSON.stringify(modelDrafts)); return true; }
  catch { return false; }
}
watch(modelDrafts, saveModelDrafts, { deep: true, flush: 'sync' });
function threadProjectId(thread: DesktopThread) {
  return projects.value.find((project) => project.projectId === thread.projectId)?.projectId || 'other';
}
const active = computed(() => !!runningTurn.value);
const shouldQueue = computed(() => !newChat.value && (active.value
  || !!selectedThread.value && threadActive(selectedThread.value) || !!queueState.value?.messages.length));
const queueModelHint = computed(() => shouldQueue.value && hasMessage.value && capabilities.value.queue
  && !capabilities.value.bridgeQueue && (modelSelection.value.model || modelSelection.value.thinking)
  ? '排队沿用对话模型，所选模型和思考强度保留到下次直接发送。' : '');
const resumableTurn = computed(() => {
  if (!capabilities.value.resume || newChat.value || !selectedId.value || shouldQueue.value) return;
  const turn = turns.value.at(-1);
  return turn && (turn.status === 'failed' || (turn.status === 'interrupted' && (turn.error || capabilities.value.resumeInterrupted))) ? turn : undefined;
});
function submissionContext(target: string) {
  return {
    resuming: resuming.value,
    capable: target === draftKey.value ? (newChat.value ? capabilities.value.create : capabilities.value.send) : false,
    connected: authenticated.value && (newChat.value || streamStatus.value === 'connected'),
    uploading: imagesUploading.value, imageErrors: imageErrors.value,
    imageSupported: !!capabilities.value.images, voiceBusy: voice.busy.value,
    firstTurnPending: !newChat.value && firstTurnPending.value,
  };
}
function submissionReason() {
  return submissions.readiness(draftKey.value, hasMessage.value || !!resumableTurn.value, draftImages.value.length,
    newChat.value && (!creationSource.value || !selectedProjectId.value));
}
const sendDisabledReason = computed(() => {
  const reason = submissionReason();
  if (reason) return reason;
  if (hasMessage.value && shouldQueue.value && !capabilities.value.queue) return '当前连接不支持排队';
  return '';
});
// 仅供输入区模板使用。能力未决或聊天切换中沿用中性占位，明确拒绝后才显示只读提示。
const composerCapability = computed(() => newChat.value ? capabilities.value.create : capabilities.value.send);
const composerReadOnly = computed(() => composerCapability.value === false
  && (newChat.value || !firstTurnPending.value && (streamStatus.value === 'connected' || streamStatus.value === 'history')));
const composerPlaceholder = computed(() => composerReadOnly.value ? '记录草稿（当前仅供阅读）'
  : props.desktopWorkspace ? '和 Codex 一起工作，@ 引用上下文，/ 使用命令' : newChat.value ? '描述任务…' : '发送消息');
const composerAction = computed(() => active.value && !hasMessage.value
  ? { kind: 'stop', busy: stopping.value, disabled: !capabilities.value.interrupt || stopping.value || streamStatus.value !== 'connected', label: capabilities.value.interrupt ? '停止任务' : '请在桌面停止' }
  : { kind: 'send', busy: sending.value, disabled: !!sendDisabledReason.value,
    label: sending.value ? '发送中' : !hasMessage.value && resumableTurn.value ? '继续任务' : newChat.value ? '创建对话并发送' : shouldQueue.value ? '加入队列' : '发送消息' });
const delegationTargets = computed<SubagentTarget[]>(previous => {
  // 收起动画沿用最后一帧，关闭期间不订阅正文变化。桌面常驻面板仍需实时更新。
  if (!delegationOpen.value && !(props.desktopWorkspace && (dockedChatPanel.value || chatMenu.value))) return previous ?? [];
  const targets = subagentTargets(turns.value);
  // 正文增量不应让委派选项和桌面子对话列表反复更新。
  return previous?.length === targets.length && targets.every((target, index) => {
    const before = previous[index];
    return target.id === before.id && target.name === before.name && target.path === before.path && target.status === before.status;
  }) ? previous : targets;
});
const desktopDelegationTargets = computed(() => {
  const pathsByName = new Map<string, Map<string, number>>();
  for (const { name, path } of delegationTargets.value) {
    const paths = pathsByName.get(name) ?? new Map<string, number>();
    paths.set(path, (paths.get(path) ?? 0) + 1);
    pathsByName.set(name, paths);
  }
  return delegationTargets.value.map(target => {
    const paths = pathsByName.get(target.name)!;
    const sharedPath = (paths.get(target.path) ?? 0) > 1;
    let label = target.name;
    if (paths.size === 1 && !sharedPath) return {
      ...target, label, title: target.path || label, accessibleLabel: label + ' · ' + target.status,
    };
    if (!target.path || sharedPath) label += ' · ' + target.id;
    else label += ' · ' + target.path;
    return { ...target, label, title: label, accessibleLabel: label + ' · ' + target.status };
  });
});
const pendingBubbles = computed(() => pendingMessages.value.filter(message => message.threadId === selectedId.value));
// 编辑器先腾空，原稿仍可在失败时恢复。编辑后即使内容相同也沿用新输入。
const editorText = computed(() => {
  const text = draftText.value;
  if (!sending.value || !text || draftImages.value.length || draftParts.value.contexts.length) return text;
  const pending = pendingBubbles.value.find(message => !message.accepted && message.prompt === text);
  return pending && pending.draftEdit === draftEdits.get(draftKey.value) ? '' : text;
});
const currentMessageReceipt = computed(() => {
  const receipt = submissions.messageReceipts.get(selectedId.value);
  return receipt?.visible ? receipt : undefined;
});
watch(currentMessageReceipt, receipt => { if (receipt) reconcilePending(); });


async function disconnectBrowser() {
  if (disconnecting.value) return;
  disconnecting.value = true;
  disconnectError.value = '';
  voice.clear();
  try {
    await request('/api/logout', { method: 'POST', body: '{}' });
    submissions.invalidate();
    conversationHistory.clear();
    interactionReplies.value = new InteractionReplyState();
    goalDrafts.clear();
    createdDrafts.clear();
    reviewDrafts.clear();
    loginError.value = attachments.clearAll() ? '' : '已断开连接，但本机图片草稿未清除。重新登录后可能再次出现。';
    projectPickerOpen.value = false;
    clearConversation();
    threads.value = [];
    settingsOpen.value = false;
    pendingMessages.value = [];
    loginKey.value = '';
    draftEdits.clear();
    draftWatcher.pause();
    for (const id of Object.keys(drafts)) delete drafts[id];
    draftWatcher.resume();
    for (const id of Object.keys(modelDrafts)) delete modelDrafts[id];
    authenticated.value = false;
  } catch (failure) {
    disconnectError.value = (failure as Error).message;
    await nextTick();
    disconnectFailure.value?.scrollIntoView({ block: 'nearest' });
  }
  finally { disconnecting.value = false; }
}

function updateAddress(threadId = '', projectId = selectedProjectId.value) {
  const url = new URL(location.href);
  setConversationAddress(url, threadId, projectId, newChat.value && !navigationOpen.value);
  history.replaceState(history.state, '', url.href);
}

function showConversationLinkError(message: string) {
  updateAddress(navigationOpen.value ? '' : selectedId.value);
  emit('chooseDesktop', message);
}

function clearConversation() {
  usageOpen.value = false;
  if (!selectedId.value) voice.clear();
  selectedId.value = '';
  selectedThread.value = null;
  turns.value = [];
  historyCursor.value = null;
  changedFileCount.value = undefined;
  newChat.value = false;
  error.value = '';
  connectionError.value = '';
  composerMenu.value = false;
  chatMenu.value = false;
  delegationOpen.value = false;
  contextOpen.value = false;
  interactions.value = [];
  interactionState.value = { expanded: false, pending: false };
  notice.value = '';
}

function openProjects(projectId = selectedProjectId.value) {
  if (view.value === 'chat') captureHistoryAnchor();
  usageOpen.value = false;
  composer.value?.blur();
  composerMenu.value = false;
  chatMenu.value = false;
  navigationOpen.value = true;
  if (returnToSearch.value) { searchAutofocus.value = false; searchOpen.value = true; }
  updateAddress('', projectId);
}

function openUsage(forThread = false) {
  const threadId = forThread ? selectedId.value : '';
  if (usageOpen.value && usageThreadId.value === threadId) return;
  if (view.value === 'chat') captureHistoryAnchor();
  usageThreadId.value = threadId;
  usageThreadTitle.value = forThread ? selectedThread.value?.title || '' : '';
  if (!usageOpen.value) usageReturnToChat.value = forThread || !!props.desktopWorkspace && view.value === 'chat';
  usagePresented.value = true;
  usageStart = 0;
  navigationTarget = -1;
  composer.value?.blur();
  composerMenu.value = false;
  chatMenu.value = false;
  navigationOpen.value = true;
  usageOpen.value = true;
  updateAddress();
}

async function closeUsage() {
  if (usagePanel.value?.back()) { void nextTick(() => alignNavigation()); return; }
  const focused = document.activeElement ?? undefined;
  if (usageReturnToChat.value) {
    usageOpen.value = false;
    navigationOpen.value = !selectedId.value && !newChat.value;
    updateAddress(selectedId.value);
  } else openProjects();

  await nextTick();
  if (usageOpen.value || !canRestorePanelFocus(focused)) return;
  const trigger = usageThreadId.value && view.value === 'chat' ? chatMenuTrigger.value : usageNavigationButton.value;
  if (!trigger) return;
  trigger.focus({ preventScroll: true });
  // 用量页打开期间可能缩窗。只滚动目录外层，避免打断横向返回。
  if (trigger !== usageNavigationButton.value || document.activeElement !== trigger) return;
  const navigation = trigger.closest('.navigation-content');
  if (!navigation) return;
  const safeBottom = Number.parseFloat(getComputedStyle(trigger).getPropertyValue('--safe-bottom-visible')) || 0;
  const overflow = trigger.getBoundingClientRect().bottom + safeBottom - navigation.getBoundingClientRect().bottom;
  if (overflow > 0) navigation.scrollTop += Math.ceil(overflow);
}

function backToPrevious() {
  if (!conversationHistory.back()) openProjects();
}

let pendingListFocus: (() => void) | undefined;

function backFromHeader(event: MouseEvent) {
  const opener = event.currentTarget as HTMLButtonElement;
  const row = !props.desktopWorkspace && !conversationHistory.canGoBack.value && !returnToSearch.value
    && event.detail === 0 && document.activeElement === opener
    ? shell.value?.querySelector<HTMLButtonElement>('.navigation-pane [data-current-thread]') : undefined;
  backToPrevious();
  if (!row) return;
  // history.back 可能晚于下一帧才切回目录，等目录实际显示并落位后再回焦。
  pendingListFocus = () => {
    if (!listVisible.value || !row.isConnected || !canRestorePanelFocus(opener)) return;
    const area = row.closest('.browser-list')?.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    if (!area || !box.height || box.top < Math.max(0, area.top) || box.bottom > Math.min(innerHeight, area.bottom)
      || box.left < Math.max(0, area.left) || box.right > Math.min(innerWidth, area.right)) return;
    row.focus({ preventScroll: true });
  };
}

async function activateConversation(threadId: string, projectId: string, saved?: ConversationFrame, thread?: DesktopThread) {
  if (!authenticated.value) return;
  if (!threadId) {
    afterSearchClosed.value = undefined;
    openProjects(projectId);
    return;
  }
  if (deferUntilSearchCloses(() => { void activateConversation(threadId, projectId, saved, thread); })) return;
  const enteredFromList = view.value !== 'chat';
  const switching = selectedId.value !== threadId;
  usageOpen.value = false;
  newChat.value = false;
  selectedProjectId.value = projectId;
  restoringFrame = saved;
  selectedId.value = threadId;
  restoringFrame = undefined;
  selectedThread.value ||= thread || null;
  navigationOpen.value = false;
  updateAddress(threadId);
  await nextTick();
  if (selectedId.value !== threadId || view.value !== 'chat') return;
  if (!switching) resumeStream();
  if (saved && (switching || enteredFromList) && scroller.value) {
    const element = scroller.value;
    if (!switching) {
      // 同一聊天的不同历史记录可以停在不同位置。保留当前正文和在途补页。
      followedScroll = readingScroll = undefined;
      readingTurn.value = '';
      stickToBottom.value = saved.stickToBottom;
      newOutput.value = saved.newOutput;
    }
    element.scrollTop = saved.stickToBottom ? element.scrollHeight : saved.scrollTop;
    if (!saved.stickToBottom && saved.readingPlace) {
      // 从列表重新进入时即使仍是同一对象，也必须重新执行首次定位。
      historyAnchor = { place: saved.readingPlace, position: scrollPosition(element), pinned: true, restored: false };
      restoreHistoryAnchor();
    } else releaseHistoryAnchor();
  }
  // 父子对话都属于聊天视图，返回后仍需把横向页面对齐，避免可见区域继续 inert。
  if (!enteredFromList) alignNavigation();
}

let navigationStart = 0;
let chatStart = 0;
let usageStart = 0;
let navigationTarget: number | undefined;
function measureNavigation() {
  const element = shell.value;
  if (!element) return;
  const leftInset = Number.parseFloat(getComputedStyle(element).paddingLeft) || 0;
  const navigation = element.querySelector<HTMLElement>('.navigation-pane');
  const chat = element.querySelector<HTMLElement>('.chat-pane');
  const usage = element.querySelector<HTMLElement>('.usage-pane');
  if (navigation) navigationStart = navigation.offsetLeft - leftInset;
  if (chat) chatStart = chat.offsetLeft - leftInset;
  if (usage) usageStart = usage.offsetLeft - leftInset;
}

function alignNavigation(animate = false, layoutChanged = false) {
  if (props.desktopWorkspace) { finishUsageExit(); return; }
  const element = shell.value;
  if (!element) return;
  const target = () => view.value === 'usage' ? usageStart : view.value === 'chat' ? chatStart : navigationStart;
  const measured = view.value === 'usage' ? usageStart > 0 : view.value === 'chat' ? chatStart > navigationStart : !!element;
  // 原生侧滑已落位时沿用旧坐标。改宽或移除用量页后，仍需按新布局测量一次。
  if (!layoutChanged && measured && Math.abs(element.scrollLeft - target()) <= 2) { navigationTarget = undefined; finishUsageExit(); return; }
  measureNavigation();
  if (Math.abs(element.scrollLeft - target()) <= 2) { navigationTarget = undefined; finishUsageExit(); return; }
  navigationTarget = target();
  element.scrollTo({
    left: target(),
    behavior: animate && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
  });
}

let navigationTimer: ReturnType<typeof setTimeout> | undefined;
let navigationTouching = false;
let backSwipe: { shell: HTMLElement; view: typeof view.value; x: number; y: number; horizontal: boolean } | undefined;

function cancelBackSwipe() {
  backSwipe?.shell.removeEventListener('touchmove', onBackSwipeMove);
  backSwipe = undefined;
}

function onBackSwipeStart(event: TouchEvent) {
  if (props.desktopWorkspace) return;
  navigationTouching = true;
  clearTimeout(navigationTimer);
  cancelBackSwipe();
  const element = shell.value;
  if (!element || event.touches.length !== 1 || !(event.target instanceof Element)) return;
  if (event.target.closest('dialog, .composer-region, input, textarea, [contenteditable]')) return;
  // 同页的子层没有独立吸附位置，只在左缘接管返回手势。
  if (!(view.value === 'projects' && archivedCatalog.value
    || view.value === 'chat' && conversationHistory.canGoBack.value
    || view.value === 'usage' && usagePanel.value?.hasParent)) return;
  const { clientX: x, clientY: y } = event.touches[0]!;
  if (x - element.getBoundingClientRect().left > 32) return;
  backSwipe = { shell: element, view: view.value, x, y, horizontal: false };
  element.addEventListener('touchmove', onBackSwipeMove, { passive: false });
}

function onBackSwipeMove(event: TouchEvent) {
  const swipe = backSwipe;
  if (!swipe) return;
  if (event.touches.length !== 1 || swipe.view !== view.value) { cancelBackSwipe(); return; }
  const { clientX, clientY } = event.touches[0]!;
  const x = clientX - swipe.x;
  const y = Math.abs(clientY - swipe.y);
  if (!swipe.horizontal) {
    if (x > 16 && x > y * 2) swipe.horizontal = true;
    else if (x < -8 || y > 10) cancelBackSwipe();
  }
  if (swipe.horizontal && event.cancelable) event.preventDefault();
}

function onBackSwipeEnd(event: TouchEvent) {
  const swipe = backSwipe;
  onNavigationTouchEnd(event);
  if (!swipe?.horizontal || swipe.view !== view.value) return;
  if (event.cancelable) event.preventDefault();
  const touch = event.changedTouches[0];
  if (!touch || touch.clientX - swipe.x < Math.min(84, swipe.shell.clientWidth * .22)) return;
  if (swipe.view === 'chat') backToPrevious();
  else if (swipe.view === 'usage') closeUsage();
  else void switchCatalog(false);
}

function onNavigationTouchEnd(event: TouchEvent) {
  navigationTouching = event.touches.length > 0;
  cancelBackSwipe();
  onNavigationScroll();
}

function finishUsageExit() {
  if (!usageOpen.value && usagePresented.value) {
    // Cancel an interrupted opening scroll before its destination is removed.
    shell.value?.scrollTo({ left: view.value === 'chat' ? chatStart : navigationStart, behavior: 'instant' });
    usagePresented.value = false;
    // 同一检查点可能只收到 ready，不能依赖下一份快照恢复正文。
    scrollBottom();
    void nextTick(() => alignNavigation(false, true));
  }
}

function onNavigationPointerDown(event: PointerEvent) {
  // A deliberate swipe can interrupt a programmatic transition.
  pendingListFocus = undefined;
  if (event.pointerType === 'touch') navigationTarget = undefined;
}

function shouldRestoreChatScroll() {
  // 从列表打开用量时，目标位置可能与聊天页重合。
  return view.value === 'chat' && navigationTarget === chatStart && (newChat.value || usagePresented.value);
}

function onNavigationScrollEnd() {
  if (props.desktopWorkspace) return;
  clearTimeout(navigationTimer);
  if (!shell.value) return;
  const position = shell.value.scrollLeft;
  if (navigationTarget !== undefined) {
    if (Math.abs(position - navigationTarget) > 2) {
      // 新建聊天或用量退场时，改宽可能中断横向滚动。触摸接管时已清掉目标。
      if (!navigationTouching && shouldRestoreChatScroll()) alignNavigation();
      return;
    }
    navigationTarget = undefined;
  }
  if (usageOpen.value) {
    const origin = usageReturnToChat.value ? chatStart : navigationStart;
    if (Math.abs(position - origin) <= 2) closeUsage();
    return;
  }
  if (Math.abs(position - navigationStart) <= 2) {
    if (!navigationOpen.value) backToPrevious();
    else {
      finishUsageExit();
      pendingListFocus?.();
      pendingListFocus = undefined;
    }
  } else if ((selectedId.value || newChat.value) && Math.abs(position - chatStart) <= 2 && view.value !== 'chat') {
    if (archivedCatalog.value || searchOpen.value) { alignNavigation(); return; }
    conversationHistory.reset(selectedId.value, true);
    usageOpen.value = false;
    navigationOpen.value = false;
    updateAddress(selectedId.value);
    if (selectedId.value) scrollBottom();
  } else if (view.value === 'chat' && Math.abs(position - chatStart) <= 2) finishUsageExit();
}

function onNavigationScroll() {
  clearTimeout(navigationTimer);
  // 程序滚动被中断时可能没有 scrollend。手势仍等原生吸附结束，不能在手指停顿时翻页。
  if (shell.value && !navigationTouching && (!('onscrollend' in shell.value) || shouldRestoreChatScroll())) {
    navigationTimer = setTimeout(onNavigationScrollEnd, 180);
  }
}

watch(() => props.desktopWorkspace, desktop => {
  clearTimeout(navigationTimer);
  navigationTarget = undefined;
  navigationTouching = false;
  cancelBackSwipe();
  if (desktop && shell.value) shell.value.scrollLeft = 0;
  alignNavigation(false, true);
}, { flush: 'post' });

watch([view, authenticated], ([current, connected], [previous, wasConnected]) => {
  if (current !== 'projects' || !connected) pendingListFocus = undefined;
  if (current !== 'chat' || !connected) voice.clear();
  const betweenChatAndList = !!selectedId.value && (previous === 'projects' && current === 'chat'
    || previous === 'chat' && current === 'projects');
  void nextTick(() => {
    alignNavigation(connected && wasConnected && !betweenChatAndList);
    // 已在目录位置时不会再有 scrollend。
    if (navigationTarget === undefined && pendingListFocus) {
      pendingListFocus();
      pendingListFocus = undefined;
    }
  });
});

function openProject(projectId: string) {
  usageOpen.value = false;
  selectedProjectId.value = projectId;
  normalProjectId.value = projectId === 'other' ? '__unassigned__' : projectId;
  navigationOpen.value = true;
  updateAddress();
}

function openThread(thread: DesktopThread) {
  if (!authenticated.value || deferUntilSearchCloses(() => openThread(thread))) return;
  const saved = conversationHistory.reset(thread.id, view.value === 'projects');
  void activateConversation(thread.id, threadProjectId(thread), saved, thread);
}

function openNotifiedThread(threadId: string) {
  emit('notifiedThreadOpened');
  returnToSearch.value = false;
  filterOpen.value = false;
  restoreManagementFocus = undefined;
  closeManagement();
  settingsOpen.value = false;
  updateSettingsOpen.value = false;
  goalOpener = null;
  goalOpen.value = false;
  projectPickerOpen.value = false;
  scanOpen.value = false;
  openThread(knownThread(threadId) || { id: threadId, title: '' });
}

let requestedCreationProject = '';
let creationRequest: AbortController | undefined;
watch(projectPickerOpen, open => {
  if (open) return;
  creationRequest?.abort();
  creationLoading.value = false;
  requestedCreationProject = '';
}, { flush: 'sync' });
function startNewChat(projectId = '', restoring = false) {
  if (!capabilities.value.create) { notice.value = '请先在桌面新建聊天。'; return; }
  const project = creationProjects.value.find((entry) => entry.projectId === projectId);
  if (!projectPickerOpen.value || !project || !pickerSource.value) {
    requestedCreationProject = projectId;
    projectQuery.value = '';
    pickerSource.value = newChat.value ? creationSource.value : selectedId.value;
    creationError.value = '';
    projectPickerOpen.value = true;
    if (pickerSource.value) void chooseCreationSource(pickerSource.value);
    else void loadCreationSources(true);
    return;
  }
  requestedCreationProject = '';
  creationSource.value = pickerSource.value;
  newChatProject.value = project;
  returnToSearch.value = false;
  if (!restoring) conversationHistory.reset(undefined, view.value === 'projects');
  clearConversation();
  selectedProjectId.value = project.projectId;
  projectPickerOpen.value = false;
  newChat.value = true;
  navigationOpen.value = false;
  updateAddress();
  void nextTick(resizeComposer);
}

function readPickerOptions(event: MouseEvent, source?: string) {
  // 当前按钮即将移除。标题不会响应连续的 Enter，也不会唤起软键盘。
  if (event.currentTarget === document.activeElement) projectPickerTitle.value?.focus();
  if (source !== undefined) return chooseCreationSource(source);
  const automatic = !pickerSource.value;
  pickerSource.value = '';
  return loadCreationSources(automatic);
}

async function loadCreationSources(automatic: boolean) {
  creationSources.value = [];
  creationRequest?.abort();
  const controller = creationRequest = new AbortController();
  creationLoading.value = true; creationError.value = '';
  try {
    const result = await request<{ threads: DesktopThread[] }>('/api/threads', { signal: controller.signal });
    if (controller.signal.aborted) return;
    creationSources.value = result.threads.filter(thread => !thread.archived && thread.id);
    if (automatic) {
      const projectId = requestedCreationProject || filterProjectId.value;
      const source = creationSources.value.find(thread => projectId && thread.projectId === projectId) ?? creationSources.value[0];
      if (source) await chooseCreationSource(source.id);
    }
  } catch (failure) { if (!controller.signal.aborted) creationError.value = (failure as Error).message; }
  finally { if (!controller.signal.aborted) creationLoading.value = false; }
}

async function chooseCreationSource(source: string) {
  creationRequest?.abort();
  const controller = creationRequest = new AbortController();
  projectQuery.value = '';
  pickerSource.value = source;
  creationLoading.value = true;
  creationError.value = '';
  try {
    const result = await request<{ projects: Project[] }>('/api/projects?threadId=' + encodeURIComponent(source), { signal: controller.signal });
    if (!controller.signal.aborted && pickerSource.value === source) {
      creationProjects.value = result.projects;
      if (projectPickerOpen.value && requestedCreationProject && result.projects.some(project => project.projectId === requestedCreationProject)) startNewChat(requestedCreationProject);
    }
  } catch (failure) { if (!controller.signal.aborted) creationError.value = (failure as Error).message; }
  finally { if (!controller.signal.aborted) creationLoading.value = false; }
}

let bottomScroll = 0;
let bottomScrollKey = '';
let historyAnchor: { place: ConversationReadingPlace; position: ReturnType<typeof scrollPosition>; pinned: boolean; restored: boolean } | undefined;
let readingTimer: ReturnType<typeof setTimeout> | undefined;
let followedScroll: ReturnType<typeof scrollPosition> | undefined;
let readingScroll: { top: number; time: number } | undefined;
let lastScrollTop = 0;

function findConversation(onlyMine = false, trigger?: HTMLElement) {
  chatMenu.value = composerMenu.value = false;
  return navigatorPanel.value?.find(onlyMine, trigger);
}

function findHistoryTurn(element: HTMLElement, turnId: string) {
  return element.querySelector<HTMLElement>('[data-history-turn="' + CSS.escape(turnId) + '"]');
}

function locateMessage(turnId: string, rowId?: string) {
  const element = scroller.value;
  if (!element) return;
  const turn = findHistoryTurn(element, turnId);
  const row = rowId ? turn?.querySelector<HTMLElement>('[data-history-row="' + CSS.escape(rowId) + '"]') : turn;
  if (!turn || !row) { notice.value = '该位置尚未加载，请先加载更早的消息。'; return; }
  chatMenu.value = false;
  returnPlace.value ??= stickToBottom.value ? 'latest' : currentReadingPlace();
  releaseHistoryAnchor();
  stickToBottom.value = false;
  followedScroll = readingScroll = undefined;
  currentHit.value?.classList.remove('reading-hit');
  currentHit.value = row;
  row.classList.add('reading-hit');
  const top = element.getBoundingClientRect().top;
  element.scrollTop += row.getBoundingClientRect().top - top - 58;
  // 上方为返回按钮预留的空间可能露出上一轮，定位时以命中条目为锚点。
  const place = { turnId, rowId, turnOffset: turn.getBoundingClientRect().top - top,
    rowOffset: row.getBoundingClientRect().top - top, width: element.clientWidth };
  const position = scrollPosition(element);
  historyAnchor = { place, position, pinned: true, restored: false };
  readingTurn.value = turnId;
  newOutput.value = canScrollDown(element, position.contentHeight);
}

function resolveReadingPlace(
  turn: HTMLElement | null, { turnId, rowId = '' }: ConversationReadingPlace,
): ConversationReadingTarget | 'pending' | 'missing' {
  if (turn && !rowId) return { turn, row: null };
  // 末页合并后仍持有请求锁，此时已能按更新后的正文判断轮次是否缺失。
  if (!turn && loadingHistory.value) return 'pending';
  const dataTurn = findStreamEntry(turns.value, turnId);
  if (!turn) {
    if (!dataTurn) return 'missing';
    if (dataTurn.itemsPartial || dataTurn.status !== 'completed' || dataTurn.plan?.steps.length || dataTurn.modelReroute) return 'pending';
    // TurnView 不挂载没有可见内容的已完成轮次，继续等排版也不会出现。
    return dataTurn.items.some(isVisibleConversationItem) ? 'pending' : 'missing';
  }
  if (!dataTurn) return 'pending';
  const row = turn.querySelector<HTMLElement>('[data-history-row="' + CSS.escape(rowId) + '"]');
  const groupedPrefix = /^(?:activity|images):/.exec(rowId)?.[0];
  // 合组后的旧摘要键不再代表稳定的正文行，优先回到仍存在的轮次。
  if (!row && groupedPrefix) return { turn, row };
  const itemId = groupedPrefix ? rowId.slice(groupedPrefix.length) : rowId;
  const item = findStreamEntry(dataTurn.items, itemId);
  if (item?.detailsAvailable && (item.deferredText || item.deferredBody)
    && conversationHistory.loadedItem(selectedId.value, item) === item) return 'pending';
  if (!row && dataTurn.itemsPartial) return 'pending';
  return { turn, row };
}

function returnToReading(trigger?: HTMLElement) {
  const place = returnPlace.value;
  if (!place || !scroller.value) return;
  const focusTarget = readingFocusTarget(trigger);
  if (place === 'latest') {
    scrollBottom(true);
    restoreReadingFocus(focusTarget);
    return;
  }
  const target = resolveReadingPlace(findHistoryTurn(scroller.value, place.turnId), place);
  if (target === 'pending') {
    notice.value = readingPendingNotice;
    return;
  }
  if (target === 'missing') {
    clearReadingHit();
    notice.value = '原位置已变化，请重新定位。';
    restoreReadingFocus(focusTarget);
    return;
  }
  releaseHistoryAnchor();
  stickToBottom.value = false;
  restoreReadingPlace(scroller.value, place, target);
  clearReadingHit(place.turnId);
  lastScrollTop = scroller.value.scrollTop;
  onScroll();
  restoreReadingFocus(focusTarget);
}

function currentReadingPlace() {
  const element = scroller.value;
  if (!element || stickToBottom.value) return;
  if (historyAnchor && (historyAnchor.pinned || view.value !== 'chat' || element.clientWidth !== historyAnchor.place.width
    || Math.abs(element.scrollTop - historyAnchor.position.top) < 1)) return historyAnchor.place;
  return captureReadingPlace(element);
}

function captureHistoryAnchor(pinned = true) {
  const place = currentReadingPlace();
  if (place) readingTurn.value = place.turnId;
  if (place && scroller.value) historyAnchor = { place, position: scrollPosition(scroller.value), pinned, restored: false };
}

function restoreHistoryAnchor() {
  const element = scroller.value;
  const anchor = historyAnchor;
  if (!element || !anchor || usagePresented.value) return;
  if (!anchor.pinned && anchor.place.width === element.clientWidth) return;
  const turn = findHistoryTurn(element, anchor.place.turnId);
  const { top, width, contentHeight } = anchor.position;
  // 同尺寸也可能换掉整轮。目标轮次仍在且位置已恢复时，无需再查条目和正文行。
  if (turn && anchor.restored && Math.abs(element.scrollTop - top) <= 1
    && element.clientWidth === width && element.scrollHeight === contentHeight) return;
  const target = resolveReadingPlace(turn, anchor.place);
  if (target === 'pending') return;
  if (target === 'missing') { releaseHistoryAnchor(); return; }
  // 返回时输入栏会微调可视高度。正文宽高未变时，保留读者继续滚动的位置。
  if (Math.abs(element.scrollTop - top) > 1 && element.clientWidth === width && element.scrollHeight === contentHeight) {
    releaseHistoryAnchor();
    return;
  }
  anchor.pinned = true;
  restoreReadingPlace(element, anchor.place, target);
  readingTurn.value = anchor.place.turnId;
  anchor.restored = true;
  anchor.position = scrollPosition(element);
}

function releaseHistoryAnchor() {
  clearTimeout(readingTimer);
  historyAnchor = undefined;
}

function beginReadingScroll(event: WheelEvent | TouchEvent | KeyboardEvent) {
  // 复制、横向滚动和缩放都可能发生在正文内，保留随后重排需要的阅读位置。
  if (event.defaultPrevented) return;
  let mayScrollUp = true;
  if ('deltaY' in event) {
    if (event.deltaY === 0 || event.ctrlKey) return;
    mayScrollUp = event.deltaY < 0;
  } else if ('key' in event) {
    if (event.isComposing) return;
    if (event.key === ' ') mayScrollUp = event.shiftKey;
    else if (['ArrowDown', 'PageDown', 'End'].includes(event.key)) mayScrollUp = false;
    else if (!['ArrowUp', 'PageUp', 'Home'].includes(event.key)) return;
  }
  releaseHistoryAnchor();
  const element = scroller.value;
  if (!element || !stickToBottom.value || !mayScrollUp) return;
  const time = performance.now();
  // 被动输入事件可能在浏览器已经移动正文后才到达。
  const top = Math.max(followedScroll?.top ?? 0, element.scrollTop);
  readingScroll = { top, time };
}

function userScrolledBack(element: HTMLElement, scrollHeight: number) {
  if (!followedScroll && !readingScroll) return false;
  const { scrollTop, clientHeight } = element;
  // 键盘只改变视口高度时，浏览器最多把原位置限制到新底部。继续向上移动才是主动阅读。
  if (followedScroll?.contentHeight === scrollHeight && followedScroll.width === element.clientWidth
    && scrollTop < Math.min(followedScroll.top, scrollHeight - clientHeight) - 1) return true;
  // 回到最新会清空旧输入。首次跟随帧可能被后台挂起，不能把这期间的新上翻当成旧输入。
  return readingScroll && (!followedScroll || performance.now() - readingScroll.time < 300)
    && scrollTop < Math.min(readingScroll.top, scrollHeight - clientHeight) - 1;
}

function scrollPosition(element: HTMLElement, contentHeight = element.scrollHeight) {
  return { top: element.scrollTop, width: element.clientWidth, contentHeight };
}

function canScrollDown(element: HTMLElement, scrollHeight = element.scrollHeight) {
  return scrollHeight - element.scrollTop - element.clientHeight > 1;
}

function jumpToLatest(event: PointerEvent | MouseEvent) {
  // 惯性滚动期间轻点可能只有 pointerup，没有 click。滑动会触发 pointercancel。
  if (stickToBottom.value) return;
  if (event.type === 'click' || ('pointerType' in event && event.pointerType === 'touch' && event.isPrimary)) scrollBottom(true);
}

function resumeBottomScroll() {
  if (stickToBottom.value) scrollBottom();
}

function pauseFollowing() {
  if (stickToBottom.value) {
    stickToBottom.value = false;
    followedScroll = undefined;
    readingScroll = undefined;
  }
  newOutput.value = true;
  // 滑动停下后才取可见正文，旋转时浏览器已按新宽度换行。
  clearTimeout(readingTimer);
  readingTimer = setTimeout(() => { if (view.value === 'chat' && !historyAnchor?.pinned) captureHistoryAnchor(false); }, 80);
}

function scrollBottom(force = false) {
  if (view.value !== 'chat' || usagePresented.value || document.hidden) return;
  if (force) {
    clearReadingHit();
    releaseHistoryAnchor();
    followedScroll = undefined;
    readingScroll = undefined;
    stickToBottom.value = true;
  }
  bottomScrollKey = draftKey.value;
  if (bottomScroll) return;
  // 同一帧的流式内容、正文排版和尺寸变化只测量一次滚动位置。
  bottomScroll = requestAnimationFrame(() => {
    bottomScroll = 0;
    const element = scroller.value;
    if (view.value !== 'chat' || usagePresented.value || draftKey.value !== bottomScrollKey || !element) return;
    if (document.hidden) {
      // 回前台可能只收到同一检查点的 ready，补上被打断的跟随帧。
      if (stickToBottom.value) document.addEventListener('visibilitychange', resumeBottomScroll, { once: true });
      return;
    }
    if (stickToBottom.value) {
      const { scrollHeight } = element;
      if (userScrolledBack(element, scrollHeight)) { pauseFollowing(); return; }
      element.scrollTop = scrollHeight;
      // 浏览器会限制滚动落点，只需重读位置，正文高度沿用本帧测量。
      followedScroll = scrollPosition(element, scrollHeight);
      newOutput.value = false;
      // 正文组件按需加载，首批可见消息挂载前不能把空容器当成短聊天。
      // 首屏无法上翻时只自动补一页，避免折叠的工具记录接连拉取历史。
      if (historyCursor.value && !historyGap && !historyRequest && !historyError.value && scrollHeight > 0) {
        if (followedScroll.top > 1) historyMode.value = 'scroll';
        else if (historyMode.value !== 'initial') historyMode.value = 'manual';
        else if (element.querySelector('[data-history-turn]') || !turns.value.some(turn => turn.items.some(isVisibleConversationItem))) void loadOlder();
      }
    } else {
      restoreHistoryAnchor();
      newOutput.value = canScrollDown(element);
    }
  });
}

function onScroll() {
  const element = scroller.value;
  if (!element || view.value !== 'chat' || usagePresented.value) return;
  const movingUp = element.scrollTop < lastScrollTop;
  lastScrollTop = element.scrollTop;
  if (historyAnchor && (historyAnchor.pinned || element.clientWidth !== historyAnchor.place.width)) {
    if (!historyAnchor.pinned || Math.abs(element.scrollTop - historyAnchor.position.top) > 1) restoreHistoryAnchor();
    if (historyAnchor) return;
  }
  const { scrollHeight } = element;
  if (!canScrollDown(element, scrollHeight)) {
    if (!stickToBottom.value) readingScroll = undefined;
    stickToBottom.value = true;
    followedScroll = scrollPosition(element, scrollHeight);
  } else if (!stickToBottom.value || userScrolledBack(element, scrollHeight)) {
    pauseFollowing();
    if (movingUp && historyCursor.value && !historyGap && !historyError.value && !document.hidden
      && element.scrollTop <= element.clientHeight) void loadOlder();
    return;
  }
  releaseHistoryAnchor();
  newOutput.value = false;
}

function updateThread(thread: DesktopThread) {
  selectedThread.value = { ...selectedThread.value, ...thread };
  if (thread.projectId !== undefined) selectedProjectId.value = threadProjectId(selectedThread.value);
  updateCatalogThread(thread);
}

const markingRead = new Set<string>();
async function readVisibleThread(thread: DesktopThread) {
  if (!thread.isUnread || !capabilities.value.threadReadState || managementOpen.value || markingRead.has(thread.id)) return;
  await nextTick();
  if (selectedId.value !== thread.id || view.value !== 'chat' || managementOpen.value || document.hidden || markingRead.has(thread.id)) return;
  markingRead.add(thread.id);
  try {
    await markThreadRead(thread);
    updateCatalogThread({ id: thread.id, isUnread: false });
    if (selectedThread.value?.id === thread.id) selectedThread.value.isUnread = false;
  } catch {
    if (selectedId.value === thread.id) notice.value = '未读标记暂未同步，重新打开聊天后重试。';
  } finally { markingRead.delete(thread.id); }
}

// 部分轮从缓存首条开始时，没有要保留的前缀，也不会在这两段之间产生缺口。
function needsItemOverlapSearch(current: Turn, turn: Turn) {
  return current.items.length > 0 && current.items[0]!.id !== turn.items[0]?.id;
}

function mergeTurn(current: Turn, turn: Turn): Turn {
  if (turn.itemsPartial) {
    const merged = { ...current, ...turn, itemsPartial: !!current.itemsPartial };
    if (!needsItemOverlapSearch(current, turn)) return merged;
    const incoming = new Set(turn.items.map(item => item.id));
    const overlap = current.items.findIndex(item => incoming.has(item.id));
    merged.items = [...(overlap < 0 ? current.items : current.items.slice(0, overlap)), ...turn.items];
    return merged;
  }
  if ((current.plan && turn.plan === undefined) || (current.modelReroute && turn.modelReroute === undefined)) {
    return { ...turn, plan: turn.plan ?? current.plan, modelReroute: turn.modelReroute ?? current.modelReroute };
  }
  return turn;
}

function mergeTurns(earlier: Turn[], later: Turn[], afterGap?: Turn[]) {
  // 补页可能跨过多个已知轮次。按后邻插入，避免每插一轮都查找并搬移整段历史。
  type Entry = { turn: Turn; previous?: Entry };
  const entries = new Map<string, Entry>();
  const end: { previous?: Entry } = {};
  function insert(turn: Turn, next = end) {
    const entry = { turn, previous: next.previous };
    entries.set(turn.id, entry);
    next.previous = entry;
    return entry;
  }
  for (const turn of earlier) {
    const entry = entries.get(turn.id);
    if (entry) entry.turn = turn;
    else insert(turn);
  }
  // 补页和缺口后的实时内容共用索引，每段重新从尾部定位，同轮仍按先后顺序合并。
  function mergeSegment(segment: Turn[]) {
    let next = end;
    for (let i = segment.length - 1; i >= 0; i--) {
      const turn = segment[i]!;
      const entry = entries.get(turn.id);
      if (!entry) {
        next = insert(turn, next);
        continue;
      }
      next = entry;
      entry.turn = mergeTurn(entry.turn, turn);
    }
  }
  mergeSegment(later);
  if (afterGap) mergeSegment(afterGap);
  const result: Turn[] = [];
  for (let entry = end.previous; entry; entry = entry.previous) result.push(entry.turn);
  return result.reverse();
}

function cancelHistoryLoad() {
  historyRequest?.abort();
  historyRequest = undefined;
  historyGap = undefined;
  loadingHistory.value = false;
  historyError.value = '';
}

function cancelHistory() {
  cancelHistoryLoad();
  historyMode.value = 'initial';
  lastScrollTop = 0;
  document.removeEventListener('visibilitychange', resumeBottomScroll);
  followedScroll = undefined;
  readingScroll = undefined;
  releaseHistoryAnchor();
}

// 阅读缓存和补页从同一段连续历史出发，缺口两端可能在同一轮。
function historyBeforeGap(gap: HistoryGap, end = turns.value.findIndex(turn => turn.id === gap.olderId)) {
  const history = turns.value.slice(0, end + 1);
  const last = history[end];
  if (last && gap.olderItemId) {
    const count = last.items.findIndex(item => item.id === gap.olderItemId) + 1;
    if (count < last.items.length) history[end] = { ...last, items: last.items.slice(0, count) };
  }
  return history;
}

function historyBoundary(page: Turn[], gap: HistoryGap) {
  return page.findIndex(turn => turn.id === gap.olderId && (!gap.olderItemId || turn.items.some(item => item.id === gap.olderItemId)));
}

function syncHistoryGap(snapshot: StreamSnapshot, overlap: Map<string, Turn>, firstCandidate?: Turn) {
  const gap = historyGap;
  const coversNewer = gap && overlap.has(gap.newerId);
  // 缺口两端的轮次都已缓存。新窗口同时包含两端时，仍要核对旧轮的已读条目。
  if (coversNewer && overlap.has(gap.olderId) && (!gap.olderItemId || historyBoundary(snapshot.turns, gap) >= 0)) {
    cancelHistoryLoad();
    return;
  }
  if (!snapshot.nextCursor) return;
  const first = snapshot.turns[0]!;
  const cached = overlap.get(first.id);
  if (cached) {
    if (!first.itemsPartial || !needsItemOverlapSearch(cached, first)) return;
    if (firstCandidate?.id === first.id) {
      // 同一轮只合并了一次，保留的旧前缀比原轮短就说明找到了条目交点。
      if (firstCandidate.items.length < cached.items.length + first.items.length) return;
    } else {
      const cachedIds = new Set(cached.items.map(item => item.id));
      if (first.items.some(item => cachedIds.has(item.id))) return;
    }
  } else if (!coversNewer && overlap.size) return;

  // 连续重连只移动新窗口，已读轮次和条目必须来自同一边界，空轮也保留。
  const older = cached ?? turns.value.at(-1)!;
  cancelHistoryLoad();
  historyGap = { olderId: gap?.olderId ?? older.id, olderItemId: gap ? gap.olderItemId : older.items.at(-1)?.id,
    newerId: first.id, prefixEndId: cached?.items.at(-1)?.id, cursor: snapshot.nextCursor };
}

function reconcilePending(source: Turn[] | StreamUpdate | HistoryPage = turns.value) {
  const pending = pendingBubbles.value;
  const receipt = currentMessageReceipt.value;
  if (!receipt && !pending.length) return;
  const remaining = new Set<string>();
  for (const message of pending) remaining.add(message.requestId);
  if (receipt) remaining.add(receipt.requestId);
  const total = remaining.size;

  function matchItem(item: ThreadItem) {
    if (item.contentSource === 'desktop-summary') return;
    if (item.type === 'userMessage') {
      remaining.delete(item.id);
      if (item.clientId) remaining.delete(item.clientId);
    } else if (item.name === 'send_message_to_thread' && remaining.has(item.id) && chatCreationRequestText(item) !== undefined) {
      remaining.delete(item.id);
    }
  }
  function matchTurn(turn: Turn) {
    const items = turn.items;
    for (let i = items.length - 1; i >= 0 && remaining.size; i--) matchItem(items[i]!);
  }
  if (Array.isArray(source)) {
    // 回执可能迟于正文，先从最新消息核对，找齐本聊天的编号就不再读旧历史。
    for (let i = source.length - 1; i >= 0 && remaining.size; i--) matchTurn(source[i]!);
  } else if ('nextCursor' in source) {
    // 重叠页中的旧条目可能已被实时正文替换，只检查这页涉及且合并后仍可见的轮次。
    const pageIds = new Set<string>();
    for (const turn of source.turns) pageIds.add(turn.id);
    for (const turn of turns.value) {
      if (!remaining.size || !pageIds.size) break;
      if (pageIds.delete(turn.id)) matchTurn(turn);
    }
  } else if (source.updates) {
    for (let i = source.updates.length - 1; i >= 0 && remaining.size; i--) matchItem(source.updates[i]!.item);
  }
  if (receipt && !remaining.has(receipt.requestId)) receipt.visible = false;

  // 原生文字有时没有客户端编号。只合并本次发送后新增的同文气泡，不用正文判定投递成功。
  const used = new Set<ThreadItem>();
  for (const message of pending) {
    const after = message.after;
    if (!after || !remaining.has(message.requestId) || !turns.value.length) continue;
    let start = 0;
    if (after.turnId) {
      start = turns.value.length - 1;
      while (start >= 0 && turns.value[start]!.id !== after.turnId) start--;
      if (start < 0) continue;
    }
    for (let i = start; i < turns.value.length; i++) {
      const turn = turns.value[i]!;
      for (let j = i === start ? after.itemCount : 0; j < turn.items.length; j++) {
        const item = turn.items[j]!;
        if (used.has(item) || item.contentSource === 'desktop-summary' || item.clientId || pending.some(row => row.requestId === item.id)) continue;
        const text = item.type === 'userMessage' ? userMessageText(item).join('\n')
          : item.name === 'send_message_to_thread' ? chatCreationRequestText(item) : undefined;
        if (text !== message.prompt) continue;
        used.add(item);
        remaining.delete(message.requestId);
        break;
      }
      if (!remaining.has(message.requestId)) break;
    }
    const last = turns.value.at(-1)!;
    after.turnId = last.id;
    after.itemCount = last.items.length;
  }
  if (pending.length && remaining.size !== total) {
    const threadId = selectedId.value;
    pendingMessages.value = pendingMessages.value.filter(message => message.threadId !== threadId || remaining.has(message.requestId));
  }
}

function applySnapshot(snapshot: StreamSnapshot, initial = false) {
  const cached = turns.value;
  if (!cached.length && snapshot.nextCursor !== undefined) historyCursor.value = snapshot.nextCursor;
  // 缓存已按轮次去重。末尾逐一对齐时只省去整段历史的索引，正文仍逐轮合并。
  const start = cached.length - snapshot.turns.length;
  const aligned = start >= 0 && snapshot.turns.every((turn, index) => turn.id === cached[start + index]!.id);
  let merged: Turn[];
  if (aligned) {
    merged = cached.slice();
    for (let i = 0; i < snapshot.turns.length; i++) {
      merged[start + i] = mergeTurn(cached[start + i]!, snapshot.turns[i]!);
    }
  } else if (initial && !cached.length) {
    // 首窗没有旧正文要合并，只有重复轮次需要按原顺序合并条目。
    const ids = new Set<string>();
    for (const turn of snapshot.turns) ids.add(turn.id);
    merged = ids.size === snapshot.turns.length ? snapshot.turns : mergeTurns(cached, snapshot.turns);
  } else merged = mergeTurns(cached, snapshot.turns);
  const added = merged.length - cached.length;
  const markArrivals = !initial && snapshot.connection === 'live' && added > 0;
  // 已对齐的首轮只有条目不全时才可能出现新缺口，已有缺口仍按原边界核对。
  const canOpenGap = snapshot.nextCursor && (!aligned || snapshot.turns[0]?.itemsPartial);
  const checkGap = cached.length > 0 && !!(canOpenGap || historyGap);
  if (snapshot.turns.length && (checkGap || markArrivals)) {
    // 合并按 ID 去重，剩余数量等于新增轮数时，已经找齐新窗口与缓存的交集。
    const missing = new Set(snapshot.turns.map(turn => turn.id));
    const uniqueTurns = missing.size === snapshot.turns.length;
    const overlap = new Map<string, Turn>();
    for (let i = cached.length - 1; i >= 0 && missing.size > added; i--) {
      const turn = cached[i]!;
      const id = turn.id;
      if (missing.delete(id)) overlap.set(id, turn);
    }
    if (checkGap) {
      // 窗口接在缓存末尾时，交集起点就是合并后的首轮。重复轮可能多次覆盖正文，不能复用长度。
      const candidate = uniqueTurns ? merged[cached.length - overlap.size] : undefined;
      syncHistoryGap(snapshot, overlap, candidate);
    }
    if (markArrivals) {
      for (const id of missing) arrivingTurns.add(id);
    }
  }
  turns.value = merged;
  updateThread(snapshot.thread);
  if (snapshot.changedFileCount !== undefined) changedFileCount.value = snapshot.changedFileCount;
  interactions.value = snapshot.interactions || [];
  capabilities.value = snapshot.capabilities || {};
  syncDelegationCapability();
  if (snapshot.connection === 'live') void readVisibleThread(snapshot.thread);
  createdThread.observe(snapshot);
  if (snapshot.firstTurnPending === false) {
    const sent = createdDrafts.get(snapshot.thread.id);
    if (sent) {
      clearSubmittedDraft(sent);
      createdDrafts.delete(snapshot.thread.id);
    }
  }
  if (snapshot.queue !== undefined) messageQueue.acceptSnapshot(snapshot.queue, snapshot.thread.id);
  if (snapshot.queueError !== undefined) messageQueue.acceptError(snapshot.queueError, snapshot.thread.id);
  reconcilePending(snapshot.turns);
  void scrollBottom();
  if (view.value === 'chat' && historyGap && !historyRequest) void loadOlder();
}

function applyUpdate(update: StreamUpdate) {
  // 增量合并保留原有轮次位置，只在末尾追加新轮次。校验失败时不留下入场标记。
  const merged = mergeStreamUpdate(turns.value, update);
  for (let i = turns.value.length; i < merged.length; i++) arrivingTurns.add(merged[i]!.id);
  turns.value = merged;
  if (update.updates?.length) reconcilePending(update);
  if (!update.turns) {
    void scrollBottom();
    return;
  }
  updateThread(update.thread);
  if (update.connection === 'live') void readVisibleThread(update.thread);
  if (update.changedFileCount !== undefined) changedFileCount.value = update.changedFileCount;
  if (update.interactions !== undefined) interactions.value = update.interactions;
  if (update.updates.length || update.textAppends?.length) void scrollBottom();
}

watch(selectedId, (threadId) => {
  clearReadingHit();
  reviewTarget.value = undefined;
  focusAfterReview = false;
  if (chatPanel.value) chatPanel.value.scrollTop = 0;
  arrivingTurns.clear();
  cancelHistory();
  voice.clear();
  interactions.value = [];
  delegationOpen.value = false;
  delegationSuspendedKey = '';
  contextOpen.value = false;
  chatMenu.value = false;
  notice.value = '';
  stickToBottom.value = restoringFrame?.stickToBottom ?? true;
  newOutput.value = restoringFrame?.newOutput ?? false;
  if (!threadId) return;
  composerMenu.value = false;
  selectedThread.value = restoringFrame?.thread || knownThread(threadId) || null;
  turns.value = restoringFrame?.turns || [];
  error.value = '';
  connectionError.value = '';
  historyCursor.value = restoringFrame?.historyCursor ?? null;
  changedFileCount.value = restoringFrame?.changedFileCount;
}, { flush: 'sync' });

async function loadOlder() {
  if ((!historyGap && !historyCursor.value) || historyRequest) return;
  const threadId = selectedId.value;
  const gap = historyGap;
  const controller = new AbortController();
  historyRequest = controller;
  const relevant = () => !controller.signal.aborted && historyRequest === controller && selectedId.value === threadId;
  loadingHistory.value = true;
  historyError.value = '';
  try {
    do {
      const cursor = gap?.cursor || historyCursor.value!;
      const page = await request<HistoryPage>(threadUrl(threadId, 'history') + '?items=1&parts=1&cursor=' + encodeURIComponent(cursor), { signal: controller.signal });
      if (!relevant()) return;
      // 等待期间可能继续上翻。已离开聊天时沿用离开前的读处，不再测量隐藏正文。
      if (view.value === 'chat' && !usagePresented.value) captureHistoryAnchor();
      if (gap) {
        const boundary = historyBoundary(page.turns, gap);
        let additions = boundary >= 0 ? page.turns.slice(boundary) : page.turns;
        // 等待补页时正文可能重排，两端各取首个匹配，同一轮也能同时命中。
        const current = turns.value;
        let olderEnd = -1, newerStart = -1;
        for (let i = 0; i < current.length; i++) {
          const id = current[i]!.id;
          if (olderEnd < 0 && id === gap.olderId) olderEnd = i;
          if (newerStart < 0 && id === gap.newerId) newerStart = i;
          if (olderEnd >= 0 && newerStart >= 0) break;
        }
        const beforeGap = historyBeforeGap(gap, olderEnd);
        const afterGap = current.slice(newerStart);
        let prefixEndId = page.turns[0]?.id === gap.olderId ? gap.olderItemId : undefined;
        if (gap.prefixEndId) {
          const first = afterGap[0]!;
          // 只截去合并时保留的旧前缀。实时窗口的首条消息可能被替换，前面也可能新增消息。
          const start = first.items.findIndex(item => item.id === gap.prefixEndId) + 1;
          if (start > 0) afterGap[0] = { ...first, itemsPartial: true, items: first.items.slice(start) };
          // 连续重连后，上一窗可能仍在已读历史和实时窗口之间。只合并补页触及的部分。
          const incoming = additions[0];
          const readCount = olderEnd === newerStart ? beforeGap[olderEnd]!.items.length : 0;
          if (boundary < 0 && page.nextCursor && start > readCount && incoming?.id === first.id) {
            const merged = mergeTurn({ ...first, itemsPartial: true, items: first.items.slice(readCount, start) }, incoming);
            additions = [merged, ...additions.slice(1)];
            const prefixLength = merged.items.length - incoming.items.length;
            if (prefixLength > 0) prefixEndId = merged.items[prefixLength - 1]!.id;
          }
        }
        turns.value = mergeTurns(beforeGap, additions, afterGap);
        if (boundary >= 0 || !page.nextCursor) historyGap = undefined;
        else {
          gap.cursor = page.nextCursor;
          gap.newerId = page.turns[0]!.id;
          gap.prefixEndId = prefixEndId;
        }
      } else {
        turns.value = mergeTurns(page.turns, turns.value);
        historyCursor.value = page.nextCursor;
        historyMode.value = 'scroll';
      }
      reconcilePending(page);
      // 历史提示与新增正文一起排版，再恢复等待期间最后读到的位置。
      if (!gap || historyGap !== gap) loadingHistory.value = false;
      await nextTick();
      if (!relevant()) return;
      if (stickToBottom.value) scrollBottom();
      else if (view.value === 'chat' && !usagePresented.value) {
        restoreHistoryAnchor();
        // 补入的条目可能全部折叠，停在顶端时保留继续向前读取的入口。
        if (!gap && historyCursor.value && scroller.value && scroller.value.scrollTop <= 1) historyMode.value = 'manual';
      }
    } while (gap && historyGap === gap);
  } catch (failure) { if (relevant()) historyError.value = (failure as Error).message; }
  finally { if (historyRequest === controller) { historyRequest = undefined; loadingHistory.value = false; } }
}

function resizeComposer() {
  const field = composer.value?.element;
  if (!field || view.value !== 'chat') return;
  const limit = Number.parseFloat(getComputedStyle(field).maxHeight) || Infinity;
  const scrollTop = field.scrollTop;
  // 临时限制可视高度，读出内容实际需要的高度，保留正在过渡的 height。
  field.style.maxHeight = '0px';
  const contentHeight = field.scrollHeight;
  field.style.maxHeight = '';
  const height = Math.min(contentHeight, limit) + 'px';
  if (field.style.height !== height) field.style.height = height;
  if (document.activeElement === field && contentHeight > field.clientHeight
    && composer.value?.selectionStart() === draftText.value.length) field.scrollTop = contentHeight;
  else if (field.scrollTop !== scrollTop) field.scrollTop = scrollTop;
}

watch([draftKey, draftText, view, () => interactionState.value.expanded], () => { void nextTick(resizeComposer); });

// 新缩略图排在正文上方，短屏上只跟随仍在编辑的输入框。
watch(() => draftImages.value.length, (count, previous) => {
  const field = composer.value?.element;
  if (count > previous && field?.matches(':focus')) field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}, { flush: 'post' });

watch([scroller, selectedId], ([element], _, cleanup) => {
  const content = element?.firstElementChild;
  if (!content) return;
  // 正文与图片稍后完成排版时，分别保留跟尾或补页时的阅读位置。
  const observer = new ResizeObserver(() => scrollBottom());
  observer.observe(content);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });

watch([chatPane, chatTopbar, composerRegion], ([pane, topbar, region], _, cleanup) => {
  if (!pane) return;
  let frame = 0;
  let previousTop: number | undefined;
  let previousBottom: number | undefined;
  let previousHeight: number | undefined;
  let composerWidth = region?.clientWidth;
  const measure = () => {
    frame = 0;
    if (props.desktopWorkspace && region && region.clientWidth !== composerWidth) {
      composerWidth = region.clientWidth;
      resizeComposer();
    }
    const top = Math.ceil(topbar?.getBoundingClientRect().height || 0);
    const bottom = Math.ceil(region?.getBoundingClientRect().height || 0);
    const height = pane.clientHeight;
    latestInHeader.value = height - top - bottom < 60;
    if (previousTop === top && previousBottom === bottom && previousHeight === height) return;
    const topChanged = previousTop !== top;
    previousTop = top;
    previousBottom = bottom;
    previousHeight = height;
    if (topChanged) pane.style.setProperty('--chat-top', top + 'px');
    // 输入区单独增高也会遮住后文，定位阅读时同步核对回最新按钮。
    scrollBottom();
  };
  const observer = new ResizeObserver(() => {
    if (!frame) frame = requestAnimationFrame(measure);
  });
  if (topbar) observer.observe(topbar);
  if (region) observer.observe(region);
  observer.observe(pane);
  measure();
  cleanup(() => { cancelAnimationFrame(frame); observer.disconnect(); });
}, { flush: 'post' });

function pickImages() {
  composerMenu.value = false;
  imagePicker.value?.click();
}

function addImages(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = event.type === 'cancel' ? [] : Array.from(input.files || []);
  input.value = '';
  voice.clear();
  if (!files.length) return;
  void attachments.add(files);
}

function retryImage(event: MouseEvent, id: string) {
  const button = event.currentTarget as HTMLButtonElement;
  if (button === document.activeElement) button.parentElement?.querySelector('img')?.focus({ preventScroll: true });
  void attachments.retry(id);
}

function removeImage(event: MouseEvent, id: string) {
  if (event.currentTarget === document.activeElement) composerPlus.value?.focus({ preventScroll: true });
  attachments.remove(id);
}

function pasteImages(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  voice.clear();
  void attachments.add(files);
}

async function send(immediate = false) {
  if (immediate && (!shouldQueue.value || !hasMessage.value || !capabilities.value.queueStart || queueBusy.value || stopping.value)) return;
  if (!newChat.value && streamStatus.value === 'checking') return;
  if (sendDisabledReason.value) {
    // 核对进度和重试入口由输入区展示，回车不把临时限制写成聊天错误。
    if (!operationsReady.value || sending.value || imagesUploading.value || voice.busy.value) return;
    const stableConnection = newChat.value || (streamStatus.value === 'connected' || streamStatus.value === 'history') && !firstTurnPending.value;
    if (hasMessage.value && stableConnection && (newChat.value ? capabilities.value.create : capabilities.value.send) !== undefined) error.value = sendDisabledReason.value;
    return;
  }
  if (!hasMessage.value) {
    if (resumableTurn.value) await resumeTurn(resumableTurn.value.id);
    return;
  }
  if (newChat.value) { await createChat(); return; }
  const mode: MessageMode = shouldQueue.value && !immediate ? 'queue' : 'now';
  const threadId = selectedId.value;
  const images = attachments.readyImages();
  const sent = captureDraft(images);
  error.value = '';
  notice.value = '';
  try {
    const { keepSelection } = await sendMessage(sent.prompt + sent.annotations, mode, images, sent.selection, immediate, undefined, sent.edit);
    const textBeforeClear = selectedId.value === threadId ? draftText.value : '';
    clearSubmittedDraft(sent, keepSelection);
    if (selectedId.value === threadId) {
      await nextTick();
      // 清空正文由监听统一测高，纯图片、只有引用或已改稿时仍需在回执后测量。
      if (draftText.value === textBeforeClear) resizeComposer();
    }
  } catch (failure) {
    if ((failure as Error).name !== 'AbortError' && selectedId.value === threadId) error.value = (failure as Error).message;
  }
}

async function sendMessage(prompt: string, mode: MessageMode, images: UploadedImage[] = [], selection: MessageModel = {},
  steer = false, isCurrentDelegation?: () => boolean, draftEdit?: symbol) {
  const threadId = selectedId.value;
  const bridgeQueue = mode === 'queue' && capabilities.value.bridgeQueue;
  // 代排队列自身报错时，电脑会拒绝新入队。单次读取或行操作失败不影响新消息。
  if (bridgeQueue && queueState.value?.bridgeQueue && queueState.value.error) {
    throw new Error('请先核对原电脑队列中的消息。');
  }
  // 原生纯文字回执仅含目标聊天。带图与直连输入携带可与正式消息对应的客户端 ID。
  const nativeText = !!capabilities.value.native && !images.length;
  function receipt(queued: boolean) {
    const keepSelection = queued && !bridgeQueue && !!(selection.model || selection.thinking);
    if (keepSelection && mode === 'now' && !steer && selectedId.value === threadId) {
      notice.value = '任务已开始，已按对话模型排队。所选设置保留到下次直接发送。';
    }
    return { queued, keepSelection };
  }
  let requestId = '';
  try {
    const result = await submissions.sendMessage(threadId, { prompt, images: images.map(image => image.id), mode,
      ...(bridgeQueue ? { bridgeQueue: true } : {}),
      ...(steer ? { steer: true } : {}), ...(mode === 'now' || bridgeQueue ? selection : {}) },
      id => {
        requestId = id;
        submissions.messageReceipts.delete(threadId);
        if (mode === 'now') {
          const last = nativeText ? turns.value.at(-1) : undefined;
          pendingMessages.value.push({ threadId, requestId, prompt, draftEdit,
            after: nativeText ? { turnId: last?.id, itemCount: last?.items.length ?? 0 } : undefined,
            images: images.map(image => ({ ...image, url: new URL(image.url, location.origin).href })), accepted: false });
          void scrollBottom(true);
        }
      });
    if (result.queue) messageQueue.acceptSnapshot(result.queue, threadId);
    const pending = pendingMessages.value.find(message => message.requestId === requestId);
    if (pending && result.queued) {
      pendingMessages.value = pendingMessages.value.filter(message => message.requestId !== requestId);
    } else if (pending) {
      pending.accepted = true;
      if (nativeText) submissions.messageReceipts.set(threadId, { requestId, queued: false, visible: true });
    }
    if (selectedId.value === threadId && mode === 'now') {
      void scrollBottom();
    }
    return receipt(result.queued === true || mode === 'queue');
  } catch (failure) {
    pendingMessages.value = pendingMessages.value.filter(message => message.requestId !== requestId);
    const recovered = submissions.messageReceipts.get(threadId);
    if (recovered?.requestId === requestId) return receipt(recovered.queued || mode === 'queue');
    if (requestId && selectedId.value === threadId && (failure as Error).name !== 'AbortError' && !submissions.notDispatched.has(threadId)) {
      // 首次核对也可能断网。只接受本次发送的迟到回执，切聊天或再次发送就停止等待。
      const message = (failure as Error).message;
      watch([selectedId, () => pendingSends.has(threadId), () => submissions.messageReceipts.get(threadId)], ([current, busy, receipt]) => {
        if (current !== threadId || busy || receipt?.requestId !== requestId) return;
        if (isCurrentDelegation && !isCurrentDelegation()) return;
        const originalError = isCurrentDelegation ? delegationError : error;
        if (originalError.value === message) originalError.value = '';
      }, { once: true });
    }
    throw failure;
  }
}

function markDelegationEdited(taskEdited = true) {
  delegationRevision++;
  if (taskEdited) {
    const key = draftKey.value;
    delegationEditVersions.set(key, (delegationEditVersions.get(key) || 0) + 1);
  }
}

function syncDelegationCapability() {
  const available = capabilities.value.send === true && capabilities.value.delegation === true;
  if (available === delegationCapabilityState) return;
  delegationCapabilityState = available;
  if (!available) {
    if (delegationOpen.value && selectedId.value) {
      delegationRevision++;
      delegationSuspendedKey = draftKey.value;
    }
    return;
  }
  if (delegationSuspendedKey !== draftKey.value || !delegationOpen.value) {
    delegationSuspendedKey = '';
    return;
  }
  // 面板仍保留用户编辑的任务、执行者和处理时间，只刷新主稿引用。
  // 主稿基线 prompt 不变，用于判断成功回执是否可以清理原稿。
  delegationParts.value = { ...delegationParts.value, contexts: draftParts.value.contexts };
  delegationSuspendedKey = '';
}

watch(() => capabilities.value.send === true && capabilities.value.delegation === true, syncDelegationCapability, { flush: 'sync' });

function openDelegation() {
  if (!capabilities.value.send || !capabilities.value.delegation) return;
  delegationRevision++;
  composerMenu.value = false;
  // 清稿按原文比对，直接粘贴的引用可能使用 CRLF 或没有分隔空行。
  const { text, contexts } = draftParts.value;
  delegationParts.value = { prompt: draft.value, text, contexts, editVersion: delegationEditVersions.get(draftKey.value) || 0 };
  delegationError.value = '';
  delegationOpen.value = true;
}

const canSwitchMode = computed(() => !!capabilities.value.settings && !!selectedId.value && !sending.value && !modeBusy.value && streamStatus.value === 'connected');
const canDelegate = computed(() => !!selectedId.value && !!capabilities.value.delegation && !!capabilities.value.send && !sending.value && !imagesUploading.value && !imageErrors.value && streamStatus.value === 'connected');
const delegationUnavailable = computed(() => {
  if (!capabilities.value.send || !capabilities.value.delegation) return '当前连接暂不支持委派，草稿已保留。';
  if (streamStatus.value !== 'connected') return '连接恢复后可委派任务';
  if (imagesUploading.value) return '图片上传完成后可委派任务';
  if (imageErrors.value) return '请先重试或移除上传失败的图片';
  // 任务正文由委派面板校验，待确认的投递仍沿用普通发送的限制。
  return sending.value ? '' : submissions.readiness(draftKey.value, true, draftImages.value.length);
});
const canOpenGoal = computed(() => !!capabilities.value.goals && !sending.value && !modeBusy.value);
const canReference = computed(() => !!(capabilities.value.contextReferences || capabilities.value.catalog));
const composerConnected = computed(() => newChat.value ? authenticated.value : streamStatus.value === 'connected');
const shortcuts = useComposerShortcuts({
  draftKey, text: draftText, editor: composer, picker: contextPicker,
  canReference: () => canReference.value,
  canRecall: () => !!selectedId.value && !draftImages.value.length && !draftParts.value.contexts.length && !voice.busy.value,
  turns: () => turns.value,
  commands: () => [
    { id: 'model', label: '模型与思考强度', enabled: !newChat.value && !!capabilities.value.modelSelection && composerConnected.value && !sending.value, run: () => modelPicker.value?.review() },
    { id: 'permissions', label: '访问权限', enabled: composerConnected.value && !sending.value, run: () => permissionPicker.value?.review() },
    { id: 'context', label: '添加上下文', enabled: canReference.value, run: () => openContext(true) },
    { id: 'plan', label: '切换到规划模式', enabled: canSwitchMode.value, run: () => changeMode('plan') },
    { id: 'default', label: '切换到执行模式', enabled: canSwitchMode.value, run: () => changeMode('default') },
    { id: 'goal', label: '目标', enabled: canOpenGoal.value, run: openGoal },
    { id: 'delegate', label: '交给子智能体', enabled: canDelegate.value, run: openDelegation },
  ],
});
const { inline, commands } = shortcuts;

let contextCaret: { key: string; text: string; offset?: number; restore?: () => void; opener?: Element } | undefined;
function captureContextSelection() {
  const field = composer.value?.element;
  const restore = composer.value?.captureFocus?.();
  if (restore) return { key: draftKey.value, text: draftText.value, restore };
  const selection = field?.ownerDocument.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
  if (!field || !selection || !range || !field.contains(range.commonAncestorContainer)) {
    return { key: draftKey.value, text: draftText.value, offset: composer.value?.selectionStart?.(draftText.value.length) };
  }
  const snapshot = range.cloneRange();
  const backward = selection.anchorNode !== snapshot.startContainer || selection.anchorOffset !== snapshot.startOffset;
  return {
    key: draftKey.value,
    text: draftText.value,
    restore: () => {
      if (!field.isConnected || !field.contains(snapshot.commonAncestorContainer)) return;
      field.focus({ preventScroll: true });
      if (backward) selection.setBaseAndExtent(snapshot.endContainer, snapshot.endOffset, snapshot.startContainer, snapshot.startOffset);
      else { selection.removeAllRanges(); selection.addRange(snapshot); }
    },
  };
}
function openContext(fromEditor = false, offset?: number) {
  if (!capabilities.value.contextReferences && !capabilities.value.catalog) return;
  const key = draftKey.value;
  const text = draftText.value;
  let commandOffset: number | undefined;
  if (fromEditor && offset === undefined) {
    const fieldText = composer.value?.element?.textContent?.replace(/\r\n?/g, '\n');
    if (fieldText && fieldText !== text) {
      let start = 0;
      while (start < fieldText.length && start < text.length && fieldText[start] === text[start]) start++;
      let oldEnd = fieldText.length;
      let newEnd = text.length;
      while (oldEnd > start && newEnd > start && fieldText[oldEnd - 1] === text[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
      if (newEnd === start && oldEnd > start) commandOffset = start;
    }
  }
  contextCaret = offset === undefined
    ? fromEditor ? { key, text, offset: commandOffset } : captureContextSelection()
    : { key, text, offset };
  const canBrowse = capabilities.value.contextPlugins || capabilities.value.catalog;
  contextSearchFirst.value = fromEditor || !canBrowse || !!props.desktopWorkspace || !matchMedia('(pointer: coarse)').matches;
  if (!contextSearchFirst.value) composerPlus.value?.focus({ preventScroll: true });
  if (offset === undefined && !fromEditor && contextCaret) {
    contextCaret.opener = contextSearchFirst.value
      ? (typeof document === 'undefined' ? undefined : document.activeElement || undefined)
      : composerPlus.value;
  }
  composerMenu.value = false;
  contextOpen.value = true;
  if (fromEditor && offset === undefined) {
    void nextTick(() => {
      if (!contextOpen.value || key !== draftKey.value || text !== draftText.value || !contextCaret) return;
      if (contextCaret.offset === undefined) contextCaret.offset = composer.value?.selectionStart?.(text.length);
    });
  }
}

function closeContext() {
  contextOpen.value = false;
}

function finishContextClose() {
  if (contextOpen.value) return;
  const caret = contextCaret;
  contextCaret = undefined;
  if (!caret) {
    if (contextSearchFirst.value) restoreComposerFocus();
    return;
  }
  // 消费 @ 会重写正文节点。等面板归还焦点后再恢复原稿的插入点。
  if (caret && (caret.key !== draftKey.value || caret.text !== draftText.value
    || !canRestorePanelFocus(caret.opener || (contextSearchFirst.value ? composer.value?.element : composerPlus.value)))) return;
  if (caret.restore) {
    caret.restore();
    return;
  }
  if (caret.offset === undefined) {
    if (contextSearchFirst.value) restoreComposerFocus();
    return;
  }
  restoreComposerFocus();
  composer.value?.setCaret(caret.offset);
  // 选引用时转到横屏，原来的滚动位置可能看不到插入行。末尾由 resizeComposer 跟随。
  const field = composer.value?.element;
  if (caret.offset === caret.text.length || !field || field !== field.ownerDocument.activeElement
    || field.scrollHeight <= field.clientHeight) return;
  const selection = field.ownerDocument.getSelection();
  if (!selection?.rangeCount || !field.contains(selection.focusNode)) return;
  const line = selection.getRangeAt(0).getBoundingClientRect();
  if (!line.height) return;
  const box = field.getBoundingClientRect();
  if (line.top < box.top) field.scrollTop -= Math.ceil(box.top - line.top);
  else if (line.bottom > box.bottom) field.scrollTop += Math.ceil(line.bottom - box.bottom);
}

function insertContext(mention: string) {
  const current = draftParts.value;
  function add(text?: string) {
    let parts = current;
    if (text !== undefined) {
      // 没有引用前缀时，去掉触发词可能让正文开头的链接成为引用。
      parts = current.contexts.length ? { ...current, text } : splitDraftContext(text);
    }
    if (!parts.contexts.some(entry => entry.mention === mention)) {
      draft.value = composeDraftContext([...parts.contexts, { mention }], parts.text);
    } else if (text !== undefined) {
      draftText.value = text;
    }
  }
  if (!shortcuts.consume(add)) add();
  closeContext();
}

function removeContext(mention: string, event?: MouseEvent) {
  const key = draftKey.value;
  const button = event?.currentTarget as HTMLButtonElement | undefined;
  const tag = event?.detail === 0 && button === document.activeElement ? button.parentElement : null;
  draft.value = composeDraftContext(draftParts.value.contexts.filter((entry) => entry.mention !== mention), draftText.value);
  if (!tag) return;
  const adjacent = (tag.nextElementSibling ?? tag.previousElementSibling)?.querySelector('button');
  void nextTick(() => {
    if (key !== draftKey.value || document.activeElement !== document.body) return;
    if (adjacent?.isConnected) adjacent.focus();
    else restoreComposerFocus();
  });
}

function markDraftEdited(key = draftKey.value) {
  draftEdits.set(key, Symbol());
}

function onComposerInput(text: string, input: InputEvent) {
  const editor = composer.value;
  let trigger: number | undefined;
  if (!props.desktopWorkspace && input.data === '@' && !input.isComposing
    && (capabilities.value.contextReferences || capabilities.value.catalog)) {
    const offset = (editor?.selectionStart(text.length) ?? text.length) - 1;
    if (text[offset] === '@' && (offset === 0 || /\s/.test(text.charAt(offset - 1)))) trigger = offset;
  }
  // 只写最终正文。即使消费 @ 后内容没变，也要通过草稿赋值更新编辑标记。
  draftText.value = trigger === undefined ? text : text.slice(0, trigger) + text.slice(trigger + 1);
  voice.clear();
  if (props.desktopWorkspace) {
    composerMenu.value = false;
    // 多行选区可能需要复制光标前的节点，正文没有触发符时只需退出候选和历史翻阅。
    const body = draftText.value;
    if (body.includes('@') || body.includes('/')) shortcuts.input(editor?.selectionStart(text.length) ?? text.length);
    else shortcuts.dismiss();
  } else if (trigger !== undefined) {
    // 同一帧消费触发符时，Vue 可能看到的是和上次相同的输入属性。
    void nextTick(() => editor?.sync());
    openContext(true, trigger);
  }
}

function closeDelegation() {
  delegationOpen.value = false;
}

async function delegate(request: DelegationRequest) {
  if (!capabilities.value.send || !capabilities.value.delegation) {
    delegationError.value = delegationUnavailable.value || '当前连接暂不支持委派，草稿已保留。';
    return;
  }
  const threadId = selectedId.value;
  // 丢失回执后核对仍可能在途，此时用户已经能重开面板或继续编辑。
  const revision = delegationRevision;
  const isCurrent = () => selectedId.value === threadId && delegationOpen.value && revision === delegationRevision;
  const images = attachments.readyImages(threadId);
  const original = delegationParts.value;
  const editVersion = delegationEditVersions.get(draftKey.value) || 0;
  const sent = {
    ...captureDraft(images, original.prompt),
    delegationEditVersion: editVersion,
    delegationEdited: editVersion !== original.editVersion,
  };
  delegationError.value = '';
  notice.value = '';
  try {
    const { keepSelection } = await sendMessage(composeDraftContext(original.contexts, request.prompt) + sent.annotations,
      request.mode, images, sent.selection, request.mode === 'now', isCurrent);
    const textBeforeClear = isCurrent() ? draftText.value : '';
    clearSubmittedDraft(sent, keepSelection);
    if (isCurrent()) {
      if (subagentInputRejected.value) error.value = '';
      closeDelegation();
      await nextTick();
      if (draftText.value === textBeforeClear) resizeComposer();
    }
  } catch (failure) {
    if ((failure as Error).name === 'AbortError' || !isCurrent()) return;
    const message = (failure as Error).message;
    if (message.includes(directSubagentInputError) && submissions.notDispatched.has(threadId)) {
      error.value = message;
      delegationError.value = '子对话不接受直接输入。请复制任务内容，关闭面板后在发起任务的对话继续。';
    } else delegationError.value = message;
  }
}

const desktopOpenRequests = reactive(new Map<string, Promise<void>>());
const openingDesktop = computed(() => desktopOpenRequests.has(selectedId.value));

function openDesktop(threadId = selectedId.value) {
  if (!threadId || threadId !== selectedId.value) return;
  if (!capabilities.value.desktopNavigation) { notice.value = '请直接在官方 Codex 打开此对话。'; return; }
  const pending = desktopOpenRequests.get(threadId);
  if (pending) return pending;

  notice.value = '';
  error.value = '';
  const opening = request<{ ok: boolean }>(threadUrl(threadId, 'open'), { method: 'POST', body: '{}' })
    .then(result => {
      if (selectedId.value !== threadId) return;
      if (result.ok) notice.value = '电脑已接受打开对话的请求。';
      else error.value = '官方桌面尚未确认打开此对话，请在电脑核对。';
    })
    .catch((failure: Error) => {
      if (selectedId.value === threadId) error.value = failure.message;
    })
    .finally(() => { desktopOpenRequests.delete(threadId); });
  desktopOpenRequests.set(threadId, opening);
  return opening;
}

function captureDraft(images = attachments.readyImages(), prompt = draft.value) {
  const key = draftKey.value;
  const notes = images.flatMap((image, index) => (image.notes || []).map((note, i) =>
    '图片 ' + (index + 1) + ' 标注 ' + (i + 1) + '（距左 ' + note.x + '%，距顶 ' + note.y + '%）' + note.text));
  const annotations = notes.length ? '\n\n' + notes.join('\n') : '';
  const submittedImages = images.map(({ id, notes }) => ({ id, notes }));
  return { key, prompt, annotations, edit: draftEdits.get(key), images: submittedImages, selection: modelSelection.value };
}
function clearSubmittedDraft(sent: ReturnType<typeof captureDraft> & { delegationEditVersion?: number; delegationEdited?: boolean }, keepSelection = false) {
  const delegationEdited = sent.delegationEdited === true
    || (sent.delegationEditVersion !== undefined && sent.delegationEditVersion !== (delegationEditVersions.get(sent.key) || 0));
  const draftEdited = draftEdits.get(sent.key) !== sent.edit;
  if (!draftEdited && !delegationEdited && drafts[sent.key] === sent.prompt) {
    drafts[sent.key] = '';
    draftEdits.delete(sent.key);
  }
  let images = sent.images;
  if (draftEdited && images.length) {
    // ImageNotes 保存时替换整组标注，旧回执只能清掉仍是提交时版本的图片。
    const current = new Map(attachments.readyImages(sent.key).map(image => [image.id, image.notes]));
    images = images.filter(image => current.has(image.id) && current.get(image.id) === image.notes);
  }
  attachments.clear(sent.key, images.map(image => image.id));
  if (!keepSelection && modelDrafts[sent.key] === sent.selection) delete modelDrafts[sent.key];
}
function submitNewChat(sent: ReturnType<typeof captureDraft>, prompt: string, started?: (id: string) => void) {
  return submissions.createChat(creationSource.value, selectedProjectId.value, {
    prompt: prompt + sent.annotations, images: sent.images.map(image => image.id),
  }, started);
}
async function createChat() {
  const reason = submissionReason();
  if (reason) { if (capabilities.value.create) error.value = reason; return; }
  const sent = captureDraft();
  error.value = '';
  try {
    const operation = await submitNewChat(sent, sent.prompt);
    if (operation.receipt.firstTurnAccepted) clearSubmittedDraft(sent);
    else createdDrafts.set(operation.receipt.threadId, sent);
    // 用户离开后由已有的创建回执提供恢复入口。
    if (draftKey.value === sent.key && newChat.value) restoreCreation(operation);
  } catch (failure) {
    if ((failure as Error).name !== 'AbortError' && draftKey.value === sent.key) {
      error.value = (failure as Error).message;
    }
  }
}

function restoreCreation(operation: PendingOperation) {
  const result = operation.receipt;
  if (!result?.threadId) return;
  if (result.firstTurnAccepted) submissions.acknowledgeCreation(operation);
  const projectId = operation.target.startsWith('new:') ? operation.target.slice(4) : selectedProjectId.value;
  if (normalProjectId.value && normalProjectId.value !== projectId) normalProjectId.value = projectId;
  archivedCatalog.value = false; returnToSearch.value = false; search.value = '';
  openThread({ id: result.threadId, title: '新对话', projectId });
  void refreshCatalog(true);
  if (firstTurnPending.value) capabilities.value = { ...capabilities.value, send: false };
}

async function resumeTurn(turnId: string) {
  if (!capabilities.value.resume || resuming.value || streamStatus.value !== 'connected' || resumableTurn.value?.id !== turnId) return;
  const thread = selectedId.value;
  resuming.value = true;
  error.value = '';
  try {
    await request(threadUrl(thread, 'resume'), { method: 'POST', body: JSON.stringify({ turnId }) });
  } catch (failure) { if (selectedId.value === thread) error.value = (failure as Error).message; }
  finally { resuming.value = false; }
}

async function stopTurn(event?: MouseEvent, source: 'header' | 'composer' = 'header') {
  if (!capabilities.value.interrupt) { error.value = '手机停止操作尚未开放，请在官方 Codex 停止任务。'; return; }
  const turn = runningTurn.value;
  if (!turn || stopping.value || streamStatus.value !== 'connected') return;
  const thread = selectedId.value;
  const button = event?.currentTarget;
  const focused = event?.detail === 0 && button instanceof HTMLButtonElement && document.activeElement === button;
  stopping.value = true;
  error.value = '';
  try {
    await request(threadUrl(thread, 'interrupt'), { method: 'POST', body: JSON.stringify({ turnId: turn.id }) });
    return;
  } catch (failure) {
    if (selectedId.value !== thread) return;
    error.value = (failure as Error).message;
  } finally { stopping.value = false; }
  if (!focused) return;
  await nextTick();
  // 输入区复用同一个按钮，等待期间可能已切换为排队或发送。
  if (source === 'composer' && composerAction.value.kind !== 'stop') return;
  if (view.value === 'chat' && selectedId.value === thread && runningTurn.value?.id === turn.id
    && button.isConnected && !button.disabled && document.activeElement === document.body) {
    button.focus({ preventScroll: true });
  }
}

function onKeydown(event: KeyboardEvent) {
  if (props.desktopWorkspace) shortcuts.keydown(event);
  if (event.defaultPrevented) return;
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !matchMedia('(pointer: coarse)').matches) {
    event.preventDefault();
    if (!event.repeat && !sendDisabledReason.value) void send();
  }
}

async function login(key = loginKey.value.trim()) {
  if (loggingIn.value) return;
  loggingIn.value = true;
  loginError.value = '';
  loginFailureStatus.value = null;
  try {
    await request('/api/login', { method: 'POST', body: JSON.stringify({ accessKey: key }) });
    if (authenticated.value) {
      // 已打开页面也可收到新的配对链接；用新会话重新订阅，清除上次身份的请求和草稿。
      authenticated.value = false;
      interactionReplies.value = new InteractionReplyState();
      interactions.value = [];
    }
    await enterApp();
  } catch (failure) {
    loginError.value = (failure as Error).message;
    loginFailureStatus.value = failure instanceof ApiError ? failure.status : null;
  } finally { loggingIn.value = false; }
}

async function enterApp(session = request('/api/session')) {
  startupProjectLink.value = undefined;
  const state = await session as { capabilities?: Record<string, boolean> };
  capabilities.value = state?.capabilities || {};
  operationsReady.value = false;
  authenticated.value = true;
  loginKey.value = '';
  loginFailureStatus.value = null;
  const startupAddress = location.href;
  const params = readConversationLink(new URL(startupAddress), showConversationLinkError);
  const requested = params?.get('thread');
  const project = params?.get('project');
  if (!requested && project && params?.get('new') !== '1') {
    startupProjectLink.value = { projectId: project, startupAddress, catalogReady: false, operationsReady: false };
  }
  if (requested) {
    selectedProjectId.value = project || '';
    selectedId.value = requested;
    navigationOpen.value = false;
  }
  // 目录接收新项目（含空列表）或清理身份时都会替换数组，单纯打开目录仍可沿用预取。
  const initialProjects = projects.value;
  const initialCatalogEvents = capabilities.value.catalogEvents;
  const canApplyStartupProjects = () => authenticated.value && projects.value === initialProjects;
  await Promise.all([
    loadOperations(),
    listVisible.value ? refreshCatalog() : request<{ projects: Project[]; capabilities?: Record<string, boolean> }>('/api/projects')
      .then(result => {
        if (canApplyStartupProjects()) {
          const startupFeatures = capabilities.value.catalogEvents === initialCatalogEvents ? result.capabilities : undefined;
          catalogMetadata(result.projects, startupFeatures);
        }
      })
      .catch(failure => {
        if (canApplyStartupProjects()) error.value = (failure as Error).message;
      }),
  ]);
  if (startupProjectLink.value) startupProjectLink.value.operationsReady = true;
  if (!authenticated.value) { startupProjectLink.value = undefined; return; }
  if (location.href !== startupAddress) { startupProjectLink.value = undefined; return; }
  if (selectedThread.value && !navigationOpen.value) {
    startupProjectLink.value = undefined;
    selectedProjectId.value = threadProjectId(selectedThread.value);
    updateAddress(selectedId.value);
  } else if (!requested && project && params?.get('new') === '1') {
    startupProjectLink.value = undefined;
    startNewChat(project, true);
  } else if (!requested && project) tryApplyStartupProjectLink();
}

async function connectScanned(key: string) {
  scanOpen.value = false;
  loginKey.value = key;
  await initializeConnection();
}

function takeConnectionKey() {
  if (props.desktopName) return false;
  const key = new URLSearchParams(location.hash.slice(1)).get('key');
  if (!key) return false;
  loginKey.value = key;
  history.replaceState(history.state, '', location.pathname + location.search);
  return true;
}

function onConnectionLink() {
  if (takeConnectionKey()) void initializeConnection();
  if (props.desktopName && authenticated.value) {
    const threadId = readConversationLink(new URL(location.href), showConversationLinkError)?.get('thread');
    if (threadId && threadId !== selectedId.value) openNotifiedThread(threadId);
  }
}



async function initializeConnection(session?: Promise<unknown>) {
  booting.value = true;
  loginError.value = '';
  loginFailureStatus.value = null;
  try {
    if (loginKey.value.trim()) {
      await login();
      return;
    }
    try { await enterApp(session); }
    catch (failure) {
      if (props.desktopName || !(failure instanceof ApiError && failure.status === 401)) {
        loginError.value = (failure as Error).message;
        loginFailureStatus.value = failure instanceof ApiError ? failure.status : null;
      }
    }
  } finally { booting.value = false; }
}

function onViewportResize(widthChanged: boolean) {
  resizeComposer();
  if (widthChanged) {
    historyLayoutWidth.value = scroller.value?.clientWidth || window.innerWidth;
    clearTimeout(navigationTimer);
    alignNavigation(false, widthChanged);
    if (view.value === 'chat') restoreHistoryAnchor();
  }
  if (view.value === 'chat') void scrollBottom();
}

const { keyboardOpen, shortKeyboardViewport } = useAppViewport({
  composerFocused: () => document.activeElement === composer.value?.element,
  hasFixedShell: () => !!shell.value,
  onResize: onViewportResize,
});

function updateFocusOrigin(event: PointerEvent | KeyboardEvent) {
  // 触摸同样能触发 :focus-visible，在编辑过程中沿用进入控件的方式。
  if ('key' in event && event.key !== 'Tab' && event.key !== 'Escape') return;
  document.documentElement.toggleAttribute('data-pointer-focus', event.type === 'pointerdown');
}

onMounted(() => {
  desktopPanelMedia.addEventListener('change', updatePanelLayout);
  document.addEventListener('pointerdown', updateFocusOrigin, { capture: true, passive: true });
  document.addEventListener('keydown', updateFocusOrigin, true);
  document.addEventListener('keydown', searchShortcut);
  window.addEventListener('hashchange', onConnectionLink);
  window.addEventListener('codex-local-workspace', onLocalWorkspace);
  window.addEventListener('codex-workspace-computers', onComputerError);
  window.addEventListener('codex-reload-requested', reloadPage);
  window.addEventListener('online', retryDesktopConnection);
  window.addEventListener('pageshow', retryDesktopConnection);
  window.addEventListener('pagehide', voice.clear);
  document.addEventListener('visibilitychange', onPageVisibility);
  document.addEventListener('gesturestart', preventPageZoom, { passive: false });
  document.addEventListener('gesturechange', preventPageZoom, { passive: false });
  takeConnectionKey();
  if (props.desktopStatus === 'offline') booting.value = false;
  else void initializeConnection(props.initialSession);
});
onUnmounted(() => {
  creationRequest?.abort();
  desktopPanelMedia.removeEventListener('change', updatePanelLayout);
  if (authenticated.value) navigationVisits.set(navigationKey, { normalProjectId: normalProjectId.value, archivedProjectId: archivedProjectId.value,
    archived: archivedCatalog.value, normal: normalCatalog.bookmark(), archive: archiveCatalog.bookmark() });
  else navigationVisits.delete(navigationKey);
  cancelAnimationFrame(bottomScroll);
  document.removeEventListener('pointerdown', updateFocusOrigin, true);
  document.removeEventListener('keydown', updateFocusOrigin, true);
  document.removeEventListener('keydown', searchShortcut);
  document.documentElement.removeAttribute('data-pointer-focus');
  cancelHistory();
  cancelBackSwipe();
  clearTimeout(navigationTimer);
  window.removeEventListener('hashchange', onConnectionLink);
  window.removeEventListener('codex-local-workspace', onLocalWorkspace);
  window.removeEventListener('codex-workspace-computers', onComputerError);
  window.removeEventListener('codex-reload-requested', reloadPage);
  window.removeEventListener('online', retryDesktopConnection);
  window.removeEventListener('pageshow', retryDesktopConnection);
  window.removeEventListener('pagehide', voice.clear);
  document.removeEventListener('visibilitychange', onPageVisibility);
  document.removeEventListener('gesturestart', preventPageZoom);
  document.removeEventListener('gesturechange', preventPageZoom);
});
</script>

<template>
  <main v-if="!authenticated" class="login-screen desktop-login">
    <section class="login-card">
      <div class="login-intro">
        <div class="login-symbol" aria-hidden="true"><Monitor /></div>
        <h1>{{ desktopName || (serviceUnavailable ? '无法连接电脑' : '连接电脑') }}</h1>
        <p v-if="desktopName" class="desktop-presence" role="status"><span class="connection-dot" aria-hidden="true"></span>{{ desktopStatus === 'offline' && loginFailureStatus !== 401 ? '电脑离线' : booting ? '正在连接电脑…' : '连接未完成' }}</p>
        <p v-else>{{ serviceUnavailable ? '在电脑上打开 Codex Mobile 并启动连接服务。' : '用手机扫描桌面端的局域网二维码。' }}</p>
      </div>
      <div class="login-connect">
        <div v-if="desktopName" class="service-offline">
          <p v-if="loginFailureStatus === 401 || (loginError && desktopStatus !== 'offline')" class="login-failure" role="alert">{{ loginError }}</p>
          <p v-else-if="desktopStatus === 'offline'" class="offline-help">打开这台电脑上的 Codex Mobile，即可恢复连接。</p>
          <button type="button" class="primary-button" aria-haspopup="dialog" :aria-expanded="!!devicePickerOpen" @keydown.enter="preventRepeatedPickerEnter" @click="emit('chooseDesktop')">切换电脑</button>
          <button v-if="loginFailureStatus !== 401 && (!booting || desktopStatus === 'offline')" type="button" class="secondary-button" :disabled="booting" @click="initializeConnection()">{{ booting ? '正在重试…' : '重试连接' }}</button>
        </div>
        <p v-else-if="booting" class="desktop-login-status" role="status"><Loading class="is-spin" aria-hidden="true" />正在连接…</p>
        <div v-else-if="serviceUnavailable" class="service-offline">
          <p v-if="loginError" class="login-failure" role="alert">{{ loginError }}</p>
          <button v-if="loginFailureStatus !== 401" type="button" class="primary-button" @click="initializeConnection()">重试连接</button>
        </div>
        <template v-else>
          <button type="button" class="primary-button scan-entry" :disabled="loggingIn"
            @keydown.enter="preventRepeatedPickerEnter" @click="scanOpen = true"><FullScreen aria-hidden="true" />扫码连接</button>
          <form class="desktop-key-form" :aria-busy="loggingIn" @submit.prevent="login()">
            <label for="pair-key">连接密钥</label>
            <input id="pair-key" v-model="loginKey" type="password" autocomplete="off" placeholder="粘贴桌面密钥" :readonly="loggingIn" :aria-invalid="loginFailureStatus === 401" :aria-describedby="loginError ? 'login-error' : undefined" />
            <p v-if="loginError" id="login-error" class="error-text" role="alert">{{ loginError }}</p>
            <button class="secondary-button login-submit" type="submit" :disabled="!loginKey.trim() || loggingIn"><Loading v-if="loggingIn" class="is-spin" aria-hidden="true" />{{ loggingIn ? '正在连接…' : '连接电脑' }}</button>
          </form>
        </template>
      </div>
    </section>
  </main>
  <div v-else ref="shell" :class="['app-shell', { 'desktop-workspace': desktopWorkspace, 'desktop-sidebar-collapsed': desktopWorkspace && desktopSidebarCollapsed, 'show-chat': view === 'chat', 'usage-visible': usagePresented, 'usage-from-projects': usagePresented && !usageReturnToChat, 'has-conversation': selectedId || newChat }]" @scroll.passive="onNavigationScroll" @scrollend.passive="onNavigationScrollEnd" @pointerdown.passive="onNavigationPointerDown" @touchstart.passive="onBackSwipeStart" @touchend="onBackSwipeEnd" @touchcancel.passive="onNavigationTouchEnd" @keydown.esc="composerMenu = false; chatMenu = false">
    <UsagePanel ref="usagePanel" :visible="usageOpen" :paused="usagePaused" :initial-thread-id="usageThreadId" :initial-title="usageThreadTitle" :return-to-chat="usageReturnToChat" @back="closeUsage" @expired="expireConnection" />
    <aside id="conversation-navigation" class="navigation-pane" :aria-label="desktopWorkspace ? '聊天列表' : undefined" :inert="desktopWorkspace ? desktopSidebarCollapsed : view !== 'projects'">
      <div class="navigation-content">
      <header class="navigation-header">
        <div class="navigation-toolbar">
          <h1 v-if="!desktopWorkspace || archivedCatalog">{{ archivedCatalog ? '已归档聊天' : '聊天' }}</h1>
          <button v-if="archivedCatalog" ref="archiveToggle" type="button" class="icon-button" aria-label="返回聊天" :title="desktopWorkspace ? '返回聊天' : undefined" @keydown.enter="$event.repeat && $event.preventDefault()" @click="switchCatalog(false)"><component :is="desktopWorkspace ? DesktopArrowLeft : ArrowLeft" aria-hidden="true" /></button>
          <button v-else :disabled="!capabilities.create" title="新建聊天" type="button" class="navigation-create" @keydown.enter="preventRepeatedFilterEnter" @click="startNewChat()"><SquarePen v-if="desktopWorkspace" aria-hidden="true" /><Plus v-else aria-hidden="true" /><span>新聊天</span></button>
        </div>
        <button v-if="desktopName && !desktopWorkspace" type="button" class="desktop-switch" :title="desktopName" :aria-expanded="!!devicePickerOpen" @keydown.enter="preventRepeatedPickerEnter" @click="emit('chooseDesktop')" aria-haspopup="dialog" aria-label="切换电脑">
          <Monitor aria-hidden="true" />
          <span>{{ desktopName }}</span>
          <ArrowDown class="desktop-switch-chevron" aria-hidden="true" />
        </button>
        <button ref="searchToggle" type="button" class="navigation-search-launch" :aria-label="archivedCatalog ? '搜索归档聊天' : '搜索聊天'" :title="(archivedCatalog ? '搜索归档聊天' : '搜索聊天') + (desktopWorkspace ? ' (' + searchShortcutLabel + ')' : '')" :aria-expanded="searchOpen" aria-keyshortcuts="Control+k Meta+k" aria-haspopup="dialog" @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="toggleSearch"><component :is="desktopWorkspace ? DesktopSearch : Search" aria-hidden="true" /><span v-if="!desktopWorkspace">{{ archivedCatalog ? '搜索归档聊天' : '搜索聊天' }}</span></button>
        <button v-if="desktopWorkspace && view === 'chat'" ref="desktopSidebarCollapse" type="button" class="icon-button desktop-sidebar-toggle" aria-label="收起对话列表" title="收起对话列表" aria-controls="conversation-navigation" :aria-expanded="!desktopSidebarCollapsed" @keydown.enter="$event.repeat && $event.preventDefault()" @click="toggleDesktopSidebar"><PanelLeft aria-hidden="true" /></button>
        <div class="navigation-range"><button ref="projectFilterButton" type="button" class="project-filter" aria-haspopup="dialog" :aria-expanded="filterOpen" @keydown.enter="preventRepeatedFilterEnter" @click="projectQuery = ''; filterOpen = true"><span>{{ filterProject?.label || (filterProjectId === '__unassigned__' ? '未分配项目' : filterProjectId ? '项目已不可用' : '全部项目') }}</span><component :is="desktopWorkspace ? ChevronDown : ArrowDown" aria-hidden="true" /></button><button v-if="!archivedCatalog" ref="archiveToggle" type="button" class="text-button" @keydown.enter="$event.repeat && $event.preventDefault()" @click="switchCatalog(true)">已归档</button></div>
      </header>
      <section v-if="recoveredCreations.length" class="navigation-notice operation-list" aria-label="已创建的聊天">
        <div v-for="operation in recoveredCreations" :key="operation.id">
          <span :id="'creation-' + operation.id" role="status">{{ operationLabel(operation) }}：{{ operation.actionError || '聊天已创建，草稿已保留。' }}</span>
          <button type="button" class="text-button" :aria-describedby="'creation-' + operation.id" @click="restoreCreation(operation)">查看原聊天</button>
        </div>
      </section>
      <section v-if="unresolvedOperations.length" class="error-banner operation-list" aria-label="待确认的操作">
        <div v-for="operation in unresolvedOperations" :key="operation.id">
          <p :id="'pending-' + operation.id" role="status">{{ operationLabel(operation) }}：{{ operation.actionError || '此前操作的结果待确认，请先核对。' }}</p>
          <button type="button" class="text-button" :aria-describedby="'pending-' + operation.id" :disabled="operation.phase !== 'unknown'" @click="closeOperation(operation)">{{ operation.phase === 'unknown' ? '已核对，结束等待' : '正在确认结果…' }}</button>
        </div>
      </section>
      <p v-if="operationsError || operationRetryFocus === 'catalog'" class="navigation-notice muted" role="status">
        {{ operationsError || '正在核对发送状态。' }}
        <button type="button" class="text-button" :aria-disabled="!operationsError" @blur="operationRetryFocus = undefined"
          @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="retryOperations($event, 'catalog')">重新核对</button>
      </p>
      <p v-if="navigationNotice && view === 'projects'" class="navigation-notice muted" role="status">{{ navigationNotice }}</p>
      <div v-if="filterProjectId && filterProjectId !== '__unassigned__' && projects.length && !filterProject" class="navigation-notice">该项目已不可用。<button type="button" class="text-button" @click="showAllProjects">返回全部项目</button></div>
      <ThreadBrowser v-if="!archivedCatalog" key="normal" :catalog="normalCatalog" :recent-question="recentQuestion" :active="listVisible" :project="filterProject" :unassigned="filterProjectId === '__unassigned__'" :selected-id="view === 'chat' ? selectedId : ''" :desktop="desktopWorkspace" :projects="projects" :can-create="!!capabilities.create" v-model:pinned-open="pinnedOpen" @select="returnToSearch = false; openThread($event)" @manage="manageFromList" @create="startNewChat()" @all="showAllProjects" />
      <ThreadBrowser v-else key="archived" :catalog="archiveCatalog" :active="listVisible" archived :project="filterProject" :unassigned="filterProjectId === '__unassigned__'" :selected-id="view === 'chat' ? selectedId : ''" :desktop="desktopWorkspace" :projects="projects" @select="returnToSearch = false; openThread($event)" @manage="manageFromList" @all="showAllProjects" />
      <footer class="navigation-footer">
        <button v-if="desktopWorkspace && (desktopClient || desktopName) && view !== 'chat'" class="navigation-connection desktop-switch" type="button" aria-haspopup="dialog" :aria-expanded="localPickerOpen || !!devicePickerOpen" aria-label="切换电脑" @keydown.enter="preventRepeatedPickerEnter" @click="openDesktopPicker">
          <span class="connection-dot" :class="{ online: !catalogError }" aria-hidden="true"></span><span class="navigation-device" :title="navigationConnectionLabel">{{ computerLabel }}</span><ChevronDown class="desktop-switch-chevron" aria-hidden="true" />
        </button>
        <span v-else class="navigation-connection" role="status"><span :class="['connection-dot', { online: !catalogError && (view !== 'chat' || !selectedId || streamStatus === 'connected') }]" aria-hidden="true"></span><span v-if="desktopWorkspace" class="navigation-device" :title="navigationConnectionLabel">{{ computerLabel }}</span><span :class="{ 'sr-only': desktopWorkspace }">{{ navigationConnectionLabel }}</span></span>
        <button ref="usageNavigationButton" type="button" class="workspace-utility usage-navigation-button" aria-label="Codex Token 用量" title="Codex Token 用量"
          @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="openUsage()"><component :is="desktopWorkspace ? ChartNoAxesColumn : Histogram" aria-hidden="true" /><span>Token 用量</span></button>
        <button type="button" class="workspace-utility settings-trigger" aria-label="打开设置" :aria-haspopup="desktopClient ? undefined : 'dialog'"
          @keydown.enter="!desktopClient && $event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
          @click="desktopClient ? navigateDesktopHost('settings') : openSettings($event)"><component :is="desktopWorkspace ? Settings : Setting" aria-hidden="true" /><span>设置</span></button>
      </footer>
      </div>
      <div class="navigation-shade" aria-hidden="true"></div>
    </aside>
    <section v-if="desktopWorkspace && view === 'projects'" class="desktop-empty">
      <div>
        <img class="empty-brand" src="/icon.svg" alt="" />
        <h2>{{ desktopName || 'Codex Mobile' }}</h2>
        <button type="button" class="desktop-start-chat" :disabled="!capabilities.create" @keydown.enter="preventRepeatedFilterEnter" @click="startNewChat()"><SquarePen aria-hidden="true" />新聊天</button>
      </div>
    </section>
    <section ref="chatPane" class="chat-pane" :class="{ 'composer-menu-open': composerMenu, 'has-docked-panel': dockedChatPanel }" :inert="view !== 'chat'" @click="closeComposerMenu">
      <Transition name="menu-shade"><button v-if="composerMenu || chatMenu" type="button" class="composer-menu-backdrop" aria-label="关闭菜单" @click.stop="closeMenusFromBackdrop"></button></Transition>
      <div ref="chatTopbar" class="chat-topbar">
        <header class="chat-header">
          <button v-if="desktopWorkspace && desktopSidebarCollapsed" ref="desktopSidebarExpand" type="button" class="icon-button desktop-sidebar-toggle" aria-label="展开对话列表" aria-controls="conversation-navigation" :aria-expanded="!desktopSidebarCollapsed" @keydown.enter="$event.repeat && $event.preventDefault()" @click="toggleDesktopSidebar"><PanelLeft aria-hidden="true" /></button>
          <button v-if="!desktopWorkspace || conversationHistory.canGoBack.value" type="button" class="icon-button back-project" :aria-label="conversationHistory.canGoBack.value ? '返回上级对话：' + conversationHistory.parentTitle.value : '返回项目与聊天'"
            @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="backFromHeader"><ArrowLeft aria-hidden="true" /></button>
          <div class="header-title">
            <div class="header-name">
              <h1 :title="selectedThread?.title">{{ newChat ? '新对话' : selectedThread?.title || 'Codex' }}</h1>
              <span v-if="selectedId" :class="['header-status', { disconnected: streamStatus === 'disconnected' }]" role="status">
                <span :class="['connection-dot', { online: streamStatus === 'connected' }]" aria-hidden="true"></span>
                <span :class="{ 'sr-only': livePresentation || streamStatus === 'connecting' || (streamStatus === 'disconnected' && (!showDisconnect || visibleConnectionError)) }">{{ streamStatus === 'connected' ? capabilities.native ? '桌面同步' : '实时连接' : streamStatus === 'history' ? '历史阅读' : streamStatus === 'disconnected' ? '连接已断开' : connectingLabel }}</span>
              </span>
            </div>
            <div v-if="selectedProjectId" class="header-detail">
              <FolderOpen v-if="desktopWorkspace" class="desktop-project-icon" aria-hidden="true" />
              <span class="cwd-label" :title="desktopWorkspace ? projectTitle : undefined">{{ projectTitle }}</span>
              <span v-if="desktopWorkspace" aria-hidden="true">/</span>
            </div>
          </div>
          <button v-if="desktopWorkspace" type="button" class="desktop-switch chat-host" :title="computerLabel" :aria-label="desktopClient || desktopName ? '切换电脑' : '当前电脑连接设置'" aria-haspopup="dialog" :aria-expanded="desktopClient || desktopName ? localPickerOpen || !!devicePickerOpen : settingsOpen"
            @keydown.enter="preventRepeatedPickerEnter"
            @click="desktopClient || desktopName ? openDesktopPicker() : openSettings($event)"><DesktopMonitor aria-hidden="true" /><span>{{ computerLabel }}</span><ChevronDown class="desktop-switch-chevron" aria-hidden="true" /></button>
          <div class="header-actions glass-control">
            <button v-if="newOutput && latestInHeader" ref="latestButton" type="button" class="icon-button" aria-label="回到最新消息" @mousedown.prevent @pointerup="jumpToLatest" @click="jumpToLatest"><ArrowDown /></button>
            <button v-if="active && hasMessage && capabilities.interrupt" type="button" class="icon-button" aria-label="停止任务"
              :disabled="!capabilities.interrupt || stopping || streamStatus !== 'connected'"
              @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
              @click="stopTurn"><Loading v-if="stopping" class="is-spin" /><span v-else class="task-stop-mark" aria-hidden="true"></span></button>
            <button v-else type="button" class="icon-button" aria-label="新建聊天" :disabled="!capabilities.create" @keydown.enter="preventRepeatedFilterEnter" @click="startNewChat()"><component :is="desktopWorkspace ? SquarePen : EditPen" /></button>
            <button v-if="desktopWorkspace && selectedId" type="button" class="icon-button" aria-label="查找当前对话" aria-controls="chat-find" title="查找当前对话 (Ctrl / ⌘ F)" @keydown.enter="$event.repeat && $event.preventDefault()" @click="findConversation(false, $event.currentTarget as HTMLElement)"><DesktopSearch /></button>
            <button ref="chatMenuTrigger" type="button" class="icon-button settings-trigger" :aria-label="panelLabel" :title="panelLabel" :aria-haspopup="wideDesktop ? undefined : 'menu'" aria-controls="chat-options" :aria-expanded="dockedChatPanel || chatMenu" @keydown.enter="$event.repeat && $event.preventDefault()" @click="toggleChatPanel">
              <PanelRight v-if="desktopWorkspace" aria-hidden="true" />
              <MoreFilled v-else />
            </button>
          </div>
        </header>
        <div v-if="visibleError && view === 'chat'" class="error-banner" role="alert">
          <span>{{ visibleError }}</span>
          <button v-if="visibleConnectionError" type="button" class="text-button" :disabled="streamStatus === 'connecting'" @click="resumeStream">重新连接</button>
          <button class="icon-button" aria-label="关闭提示" @click="dismissChatError"><Close /></button>
        </div>
        <Transition name="menu">
          <div v-show="chatMenu || dockedChatPanel" id="chat-options" ref="chatPanel" class="composer-menu chat-menu" tabindex="-1" @keydown.esc.stop.prevent="closeChatPanel">
            <WorkbenchPanel v-if="workbenchOpen && selectedId" ref="workbenchPanel" v-slot="workbench" :key="selectedId" :thread-id="selectedId"
              :can-dispatch="!!capabilities.workbenchDispatch"
              :docked="wideDesktop" :turns="turns" :threads="threads" :more="!!historyCursor"
              :loading="loadingHistory" :history-error="historyError" :catalog-events="!!capabilities.catalogEvents"
              :known-thread="knownThread" :desktop-name="desktopName" @older="loadOlder()" @expired="expireConnection"
              @open-link="openConversationLink" @close="closeWorkbench">
              <slot name="remote-workbenches" v-bind="workbench" />
            </WorkbenchPanel>
            <div v-if="desktopWorkspace" v-show="!workbenchOpen" class="chat-panel-context">
              <div><DesktopMonitor aria-hidden="true" /><strong :title="desktopName">{{ computerLabel }}</strong></div>
              <div v-if="workspaceDirectory"><FolderOpen aria-hidden="true" /><span :title="workspaceDirectory">{{ workspaceDirectory }}</span></div>
            </div>
            <KeepAlive v-if="desktopWorkspace && selectedId" :key="selectedId">
              <WorkspaceReview v-if="!workbenchOpen && (dockedChatPanel || chatMenu)" :turns="turns" :cwd="threadCwd"
                :live="livePresentation" :pending="reviewRequests"
                @request="chatMenu = false; pendingPanel?.showRequest($event)" @locate="locateMessage" @file="openReview" />
            </KeepAlive>
            <nav v-if="desktopWorkspace && selectedId && !workbenchOpen && (dockedChatPanel || chatMenu) && desktopDelegationTargets.length"
              v-memo="[desktopDelegationTargets]" class="chat-panel-threads" aria-label="子对话" @click="openConversationLink">
              <h2>子对话</h2>
              <a v-for="agent in desktopDelegationTargets" :key="agent.id" :href="conversationLink(agent.id)" :title="agent.title" :aria-label="agent.accessibleLabel">
                <MessageSquare aria-hidden="true" /><span>{{ agent.label }}</span><small>{{ agent.status }}</small>
              </a>
            </nav>
            <h2 v-if="desktopWorkspace && selectedId && !workbenchOpen" class="chat-panel-more">更多操作</h2>
            <div v-show="!workbenchOpen" ref="chatActions" class="chat-panel-actions" role="menu" aria-label="对话操作" tabindex="-1" @keydown="!$event.defaultPrevented && menuKeys($event)">
              <button v-if="!desktopWorkspace && selectedId" type="button" role="menuitem" aria-controls="chat-find" @click="findConversation(false, chatMenuTrigger)"><Search />查找当前对话</button>
              <button v-if="selectedId" type="button" role="menuitem" :disabled="!capabilities.modelSelection || streamStatus !== 'connected' || sending" @vue:before-update="preserveChatActionFocus" @click="openConversationSettings"><component :is="desktopWorkspace ? SlidersHorizontal : Setting" />对话设置</button>
              <button v-if="selectedId" type="button" role="menuitem" @click="openManagement"><component :is="desktopWorkspace ? SquarePen : EditPen" />管理聊天</button>
              <button v-if="selectedId" type="button" role="menuitem" @click="openUsage(true)"><component :is="desktopWorkspace ? ChartNoAxesColumn : Histogram" />Token 用量<span class="menu-item-detail">此对话</span></button>
              <button v-if="selectedId && capabilities.workbench" ref="workbenchTrigger" type="button" role="menuitem" @click="openWorkbench"><component :is="desktopWorkspace ? PanelRight : Connection" aria-hidden="true" />协作工作台</button>
              <div v-if="desktopWorkspace && selectedId" class="chat-panel-divider" role="separator"></div>
              <HookReview v-if="selectedId" :thread-id="selectedId" :desktop-supported="!!capabilities.desktopNavigation" @open="chatMenu = false" @after-close="restoreComposerFocus" />
              <button v-if="selectedId" type="button" role="menuitem" :disabled="!capabilities.desktopNavigation || openingDesktop" :aria-busy="openingDesktop || undefined" @vue:before-update="preserveChatActionFocus" @click="openDesktop(); chatMenu = false"><component :is="desktopWorkspace ? ArrowUpRight : Connection" aria-hidden="true" />在电脑上打开</button>
            </div>
          </div>
        </Transition>
      </div>
      <div class="reading-area">
      <ConversationNavigator v-if="selectedId && view === 'chat' && !usagePresented" :key="selectedId" ref="navigatorPanel"
        :desktop="desktopWorkspace" :turns="turns" :resolve="resolveLoadedItem" :more="!!historyCursor" :loading="loadingHistory" :error="historyError"
        :reading-turn="stickToBottom ? turns.at(-1)?.id : readingTurn" :can-return="!!returnPlace" @locate="locateMessage" @back="returnToReading" @older="loadOlder()" />
      <div ref="scroller" class="conversation-scroll" tabindex="-1" role="region" aria-label="对话正文" @scroll.passive="onScroll" @wheel.passive="beginReadingScroll" @pointerdown.passive="releaseHistoryAnchor" @touchmove.passive="beginReadingScroll" @keydown="beginReadingScroll" @click="openConversationLink">
        <ImagePreview :key="selectedId" class="conversation" :class="{ 'conversation-empty-layout': newChat || (!turns.length && !pendingBubbles.length && !loadingInitial) }">
          <Transition name="welcome" appear>
            <section v-if="newChat" :key="selectedProjectId" class="new-chat-intro">
              <span class="workspace-symbol" aria-hidden="true"><FolderOpened /></span>
              <h2>{{ projectTitle }}</h2>
              <p v-if="activeProject?.path">{{ activeProject.path }}</p>
            </section>
          </Transition>
          <template v-if="!newChat">
            <div v-if="historyCursor || historyError || loadingHistory" class="history-status">
              <span v-if="historyError" class="error-text" role="alert" :title="historyError">历史消息加载失败。{{ historyError }}</span>
              <span v-if="showHistorySpinner" class="muted" role="status"><Loading class="is-spin" aria-hidden="true" /><span class="sr-only">正在加载更早的消息</span></span>
              <button v-if="historyButton" :key="selectedId" type="button" class="older-button"
                :aria-disabled="loadingHistory || undefined" @keydown.enter="$event.repeat && !$event.isComposing && $event.preventDefault()"
                @keydown.space.stop @click="!loadingHistory && loadOlder()" @vue:before-unmount="focusAfterHistoryButton">{{ historyButton }}</button>
            </div>
            <div v-if="(loadingInitial || streamStatus === 'connecting' || (streamStatus === 'disconnected' && !showDisconnect)) && !turns.length && !pendingBubbles.length" class="conversation-loading" role="status">
              <span class="sr-only">正在读取对话…</span>
              <div class="conversation-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
            </div>
            <section v-else-if="(streamStatus === 'connected' || streamStatus === 'history') && !turns.length && !pendingBubbles.length && !visibleError" class="conversation-empty">
              <span class="workspace-symbol" aria-hidden="true"><ChatLineRound /></span>
              <h2>还没有消息</h2>
              <p>{{ composerReadOnly ? '尚无已保存的消息，请在官方 Codex 查看。' : '在下方输入第一条消息。' }}</p>
            </section>
            <TurnView v-for="(turn, index) in turns" :key="turn.id"
              v-memo="[turn, turnPresentation, index < deferredTurnCount, arrivingTurns.has(turn.id)]"
              v-bind="turnPresentation" :turn="turn" :defer-layout="index < deferredTurnCount"
              :arrive="arrivingTurns.has(turn.id)" @rendered="scrollBottom()" />
            <ItemView v-for="message in pendingBubbles" :key="message.requestId" class="message-arrival" :thread-id="selectedId" :theme="theme" :item="{ id: message.requestId, type: 'userMessage', content: [...(message.prompt ? [{ type: 'text', text: message.prompt }] : []), ...message.images.map(image => ({ type: 'image', url: image.url }))], pending: true }" />
          </template>
        </ImagePreview>
        <FilePreview :key="selectedId" ref="filePreview" :theme="theme" />
      </div>
      </div>
      <div v-if="selectedId || newChat" ref="composerRegion" class="composer-region" :class="{ 'short-keyboard': shortKeyboardViewport, 'keyboard-open': keyboardOpen, 'question-mode': interactionState.expanded && !desktopWorkspace }">
        <Transition v-if="selectedId" name="latest-output" @before-leave="(el: Element) => { (el as HTMLElement).inert = true }">
          <button v-if="newOutput && !latestInHeader" ref="latestButton" type="button" class="new-output-button" aria-label="回到最新消息" @mousedown.prevent @pointerup="jumpToLatest" @click="jumpToLatest"><ArrowDown /></button>
        </Transition>
        <div class="composer-support">
        <FileChangeSummary v-if="desktopWorkspace && runningTurn && selectedId" :items="runningTurn.items" :turn-id="runningTurn.id" :thread-id="selectedId" :theme="theme" :cwd="threadCwd" compact @open-link="openConversationLink" />
        <button v-if="goalSummary" v-show="!interactionState.expanded && !editingQueue" type="button" class="goal-summary" :disabled="!capabilities.goals" :aria-label="'查看目标：' + goalSummary.objective" @click="openGoal"><Aim /><span><strong>{{ goalSummary.objective }}</strong><small>{{ goalSummary.detail }}</small></span><ArrowRight /></button>
        <span v-if="firstTurnPending" class="sr-only" role="status">正在等待首轮确认</span>
        <span v-else-if="sending" class="sr-only" role="status">{{ resuming ? '正在继续任务' : '正在发送' }}</span>
        <span v-else-if="currentMessageReceipt" class="sr-only" role="status">电脑已接收消息</span>
        <p v-if="composerReadOnly" class="muted small" role="status">当前仅供阅读，草稿会保留。</p>
        <div v-if="showChatOperationRetry || (operationsReady && !sending && !firstTurnPending && !imagesUploading && !voice.busy.value
          && (newChat || streamStatus === 'connected') && (hasMessage || resumableTurn) && sendDisabledReason && composerCapability === true)" class="composer-status muted small" role="status">
          <span>{{ operationsError || currentOperation?.actionError || (currentOperation ? '本聊天有一笔操作等待确认，草稿已保留。' : sendDisabledReason) }}</span>
          <div v-if="showChatOperationRetry" class="composer-status-actions">
            <button type="button" class="text-button" :aria-disabled="!currentOperation && !operationsError" @blur="operationRetryFocus = undefined"
              @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="retryOperations($event, 'chat')">重新核对</button>
            <button v-if="currentOperation?.phase === 'unknown'" type="button" class="text-button" @click="closeOperation(currentOperation)">已核对，结束等待</button>
          </div>
        </div>
        <div v-if="submissions.notDispatched.has(draftKey) && !currentOperation" class="composer-status muted small" role="status">
          <span>已确认未送达，请核对草稿后重新发送。</span>
          <button class="text-button" type="button" @click="submissions.notDispatched.delete(draftKey)">知道了</button>
        </div>
        <p v-if="currentCreation" class="muted small" role="status">{{ currentCreation.actionError || '聊天已创建，草稿已保留。' }} <button type="button" class="text-button" @click="restoreCreation(currentCreation)">查看原聊天</button></p>
        <MessageQueue ref="queuePanel" :editor-host="desktopWorkspace ? composerDock : undefined" @edited="restoreComposerFocus" v-if="selectedId && capabilities.queue" :key="selectedId" :thread-id="selectedId" :desktop="desktopWorkspace" :queue="queueState" :loading="queueLoading" :busy="queueBusy" :error="queueError" :actions="messageQueue" :capabilities="capabilities" :active="active" :disabled="!capabilities.queue || sending || streamStatus !== 'connected'" @reload="messageQueue.reload" />
        <PendingInteractions ref="pendingPanel" v-if="selectedId" :state="interactionReplies" :ready="interactionAuthority" :composer="composer" :keyboard-open="keyboardOpen" :thread-id="selectedId" :interactions="interactions" :desktop-supported="!!capabilities.desktopNavigation" :opening-desktop="openingDesktop" :disabled="!canReplyToInteraction" :checking-label="streamStatus === 'disconnected' || streamStatus === 'history' ? '等待连接后核对' : undefined" unavailable-reason="当前连接不支持回复此请求，请在电脑上的 Codex 处理。" @state="interactionState = $event" @desktop="openDesktop" />
        <Transition name="composer-notice">
          <div v-if="(visibleNotice || queueModelHint || subagentInputRejected) && !interactionState.expanded" class="composer-notice" role="status">
            <template v-if="subagentInputRejected">
              <button v-if="conversationHistory.canGoBack.value" type="button" class="text-button composer-parent-link"
                @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" @click="backToPrevious">在上级对话继续<ArrowRight aria-hidden="true" /></button>
              <span v-else>请在发起任务的对话继续。</span>
            </template>
            <span v-else>{{ visibleNotice || queueModelHint }}</span>
          </div>
        </Transition>
        </div>
        <div class="composer-dock" :inert="!desktopWorkspace && interactionState.expanded && !!(capabilities.interactions || capabilities.asyncReplies)" :aria-hidden="!desktopWorkspace && interactionState.expanded && !!(capabilities.interactions || capabilities.asyncReplies) || undefined"><div ref="composerDock" class="composer-dock-content">
        <form v-show="!editingQueue" ref="composerForm" class="composer" :class="{ expanded: composerExpanded, 'has-message': hasMessage, 'task-active': active }" @submit.prevent="send()" @click.self="voice.clear(); composer?.focus()">
          <ComposerContext ref="contextPicker" :anchor="desktopAnchor" :open="!!inline || contextOpen && canReference"
            :inline-query="inline?.query" :commands="inline ? commands : undefined" :search-first="contextSearchFirst"
            :thread-id="selectedId" :project-id="selectedProjectId" :source-thread-id="creationSource"
            @close="closeContext" @select="insertContext" @command="shortcuts.command" @after-close="finishContextClose" />
          <input ref="imagePicker" class="hidden-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple aria-label="选择发送的图片" @change="addImages" @cancel.stop="addImages" />
          <ImageNotes v-if="annotatedImage" :key="annotatedImage.id" :src="annotatedImage.previewUrl || mediaUrl(annotatedImage.url)" :image="annotatedImage"
            @save="annotatedImage.notes = $event; markDraftEdited()" @closed="annotatedId = ''" />
          <div class="composer-content" @input="($event as InputEvent).isComposing && resizeComposer()">
            <ImagePreview v-if="draftImages.length" :key="draftKey" :images="draftImages" class="composer-attachments" aria-label="待发送的图片">
              <TransitionGroup name="attachment" appear @before-leave="(el: Element) => { (el as HTMLElement).inert = true }">
              <!-- 上传完成会换 ID，保留缩略图和标注按钮的位置，避免移除按钮随之失焦。 -->
              <div v-for="image in draftImages" :key="image.previewUrl || image.id" class="draft-image" :class="{ 'image-failed': image.status === 'error' }">
                <img :data-image-id="image.id" :src="image.previewUrl || mediaUrl(image.url)" :alt="image.name" role="button" tabindex="0" :aria-label="'查看待发送图片：' + image.name" aria-haspopup="dialog" @error="attachments.checkPreview(image.id, draftKey)" />
                <button v-show="image.status === 'ready'" type="button" class="note-image" :disabled="sending || image.status !== 'ready'" :aria-label="'标注图片：' + image.name" aria-haspopup="dialog"
                  @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
                  @click="annotatedId = image.id"><SquarePen />{{ image.notes?.length || '' }}</button>
                <button type="button" class="remove-image" :aria-label="'移除图片：' + image.name" @click="removeImage($event, image.id)"><Close /></button>
                <span v-if="image.status === 'uploading'" class="image-state" role="status"><Loading class="is-spin" />上传中</span>
                <span v-else-if="image.unavailable" class="image-state" role="status" :title="image.error || '请移除后重新选择图片'">已失效</span>
                <button v-else-if="image.status === 'error'" type="button" class="image-retry" :aria-label="'重试上传：' + image.name" :title="image.error" @click="retryImage($event, image.id)"><Refresh />重试</button>
              </div>
              </TransitionGroup>
            </ImagePreview>
            <div v-if="draftParts.contexts.length" v-memo="[draftParts.contexts]" class="composer-contexts" aria-label="已添加的上下文">
              <span v-for="entry in draftParts.contexts" :key="entry.mention" class="composer-context">
                <span>{{ entry.label }}</span>
                <button type="button" :aria-label="'移除 ' + entry.label" @keydown.enter="$event.repeat && $event.preventDefault()" @click="removeContext(entry.mention, $event)"><Close /></button>
              </span>
            </div>
            <div v-if="quoteSources.length" class="composer-contexts" aria-label="引用来源">
              <button v-for="(source, i) in quoteSources" :key="i" class="quote-source" type="button" :title="source.label"
                @keydown.enter="preventRepeatedReviewEnter" @click="showSource(source)">查看来源 · {{ source.label }}</button>
            </div>
            <PlainTextInput :key="draftKey" ref="composer" :model-value="editorText" class="composer-input" multiline :placeholder="composerPlaceholder" aria-label="消息内容"
              :aria-controls="inline && contextPicker ? contextPicker.titleId + '-results' : undefined"
              :aria-activedescendant="inline ? contextPicker?.activeOption : undefined" :aria-autocomplete="desktopWorkspace ? 'list' : undefined"
              @blur="shortcuts.dismiss" @click="shortcuts.dismiss(); voice.clear(); composer?.focus()" @focus="voice.cancel" @beforeinput="voice.clear" @compositionstart="voice.clear(); markDraftEdited()" @paste="pasteImages" @update:model-value="onComposerInput" @keydown="onKeydown" />
            <p v-if="attachments.error.value || imageErrors" class="image-upload-error" role="alert">{{ attachments.error.value || '有图片尚未上传，请重试或移除后发送。' }}</p>
            <div v-if="voiceNotice" :class="['voice-notice', { 'voice-error': !!voice.error.value }]" role="status"><span v-if="voice.busy.value" class="voice-dot"></span><span>{{ voiceNotice }}</span><button v-if="voice.error.value" type="button" class="voice-dismiss" aria-label="关闭语音提示" @click="dismissVoiceError"><Close /></button></div>
          </div>
          <div ref="toolbar" class="composer-toolbar" @mousedown.prevent="shortcuts.dismiss">
            <div class="composer-left">
              <button ref="composerPlus" type="button" class="composer-plus icon-button" :aria-label="composerMenu ? '收起更多操作' : '更多操作'" aria-haspopup="menu" aria-controls="composer-menu" :aria-expanded="composerMenu" @keydown.enter="$event.repeat && $event.preventDefault()" @click.stop="toggleComposerMenu"><motion.span class="composer-plus-icon" :initial="false" :animate="{ rotate: composerMenu ? 45 : 0 }" :transition="controlSpring" aria-hidden="true"><component :is="desktopWorkspace ? DesktopPlus : Plus" /></motion.span></button>
              <PermissionSettings ref="permissionPicker" :desktop="desktopWorkspace" :preview="modelPicker?.composerPermission" :thread="selectedThread" :new-thread="newChat" :editable="!!capabilities.settings" :connected="newChat ? authenticated && !sending : streamStatus === 'connected'" :active="active" />
              <button v-if="desktopWorkspace && currentMode === 'plan'" type="button" class="mode-chip" :disabled="!canSwitchMode" aria-label="退出规划模式" @click="changeMode('default')"><DocumentAdd /><span>规划</span><Close /></button>
              <button v-else-if="desktopWorkspace && currentMode === 'goal'" type="button" class="mode-chip" :disabled="!canOpenGoal" aria-label="管理目标" @click="openGoal"><Aim /><span>目标</span></button>
            </div>
            <div class="composer-actions">
              <ModelSettings ref="modelPicker" :desktop="desktopWorkspace" :key="draftKey" v-model:selection="modelSelection"
                :thread="selectedThread" :new-thread="newChat" :refresh="previewRefresh" :sending="sending"
                :connected="!!capabilities.modelSelection && composerConnected" />
              <button v-if="!voiceInMenu" ref="voiceButton" type="button" class="voice-button icon-button" :class="{ recording: voice.busy.value }" :aria-label="voiceButtonLabel" :aria-pressed="voice.busy.value" :disabled="sending" @keydown.enter="$event.repeat && $event.preventDefault()" @click="toggleVoice"><Close v-if="voice.phase.value === 'starting' || voice.phase.value === 'stopping'" /><VideoPause v-else-if="voice.phase.value === 'listening'" /><component v-else :is="desktopWorkspace ? Mic : Microphone" /></button>
              <ComposerSendButton :key="draftKey" :action="composerAction" :desktop="desktopWorkspace"
                :choice="view === 'chat' && shouldQueue && hasMessage && !!capabilities.queueStart && !queueBusy && !stopping"
                @stop="stopTurn($event, 'composer')" @send="send" />
            </div>
          </div>
          <AnimatePresence :initial="false" @before-leave="(el: Element) => { (el as HTMLElement).inert = true }">
            <motion.div v-if="composerMenu" key="composer-menu" id="composer-menu" class="composer-menu" role="menu" aria-label="添加内容和工作模式" tabindex="-1" @vue:before-update="preserveComposerMenuFocus"
              :initial="closedComposerMenu" :animate="{ opacity: 1, y: 0, scale: 1 }" :exit="closedComposerMenu" :transition="controlSpring" @click.stop @keydown="menuKeys" @keydown.esc.stop.prevent="composerMenu = false; composerPlus?.focus({ preventScroll: true })">
              <p class="composer-menu-heading">添加内容</p>
              <button type="button" role="menuitem" @click="pickImages"><Picture />添加照片</button>
              <button v-if="voiceInMenu" type="button" role="menuitem" :disabled="sending" @click="composerMenu = false; toggleVoice()"><Mic />{{ voiceButtonLabel }}</button>
              <button type="button" role="menuitem" :disabled="!canReference" @click="openContext()"><DocumentAdd />添加上下文</button>
              <button v-if="selectedId && capabilities.delegation" type="button" role="menuitem" :disabled="!canDelegate" @click="openDelegation"><Connection />交给子智能体</button>
              <div class="composer-menu-divider"></div>
              <p class="composer-menu-heading">工作模式</p>
              <button type="button" role="menuitemradio" :aria-checked="currentMode === 'default'" :disabled="!canSwitchMode" @click="changeMode('default')"><EditPen /><span>执行</span><Check v-if="currentMode === 'default'" class="mode-check" /></button>
              <button type="button" role="menuitemradio" :aria-checked="currentMode === 'plan'" :disabled="!canSwitchMode" @click="changeMode('plan')"><DocumentAdd /><span>规划</span><Check v-if="currentMode === 'plan'" class="mode-check" /></button>
              <button type="button" role="menuitemradio" :aria-checked="currentMode === 'goal'" :disabled="!canOpenGoal" @click="openGoal"><Aim /><span>目标</span><Check v-if="currentMode === 'goal'" class="mode-check" /></button>
              <p v-if="!selectedId" class="composer-menu-hint">新对话沿用桌面默认模式</p>
              <p v-else-if="!capabilities.settings && streamStatus === 'connected'" class="composer-menu-hint">可在电脑上的 Codex 切换模式</p>
              <p v-if="modeBusy" class="composer-menu-hint" role="status">正在应用模式…</p>
            </motion.div>
          </AnimatePresence>
        </form>
        </div></div>
      </div>
    </section>
    <AgentDelegation :anchor="desktopAnchor" v-if="selectedId && (delegationOpen || (capabilities.send && capabilities.delegation))" :open="delegationOpen" :targets="delegationTargets" :queue-supported="!!capabilities.queue" :delegation-enabled="!!capabilities.send && !!capabilities.delegation" :initial-task="delegationParts.text" :busy="sending" :error="delegationError" :unavailable="delegationUnavailable" @edit="markDelegationEdited" @submit="delegate" @close="closeDelegation" @after-close="restoreComposerFocus" />
    <NativeSheet :open="!!reviewedFile" labelledby="review-file-heading" style="--sheet-width: 860px"
      @keydown.enter="preventRepeatedReviewEnter" @close="reviewTarget = undefined" @after-close="reviewClosed">
      <section v-if="reviewedFile" class="review-file" @click="openConversationLink">
        <header class="modal-heading"><h2 id="review-file-heading">本轮编辑记录</h2><button class="icon-button" aria-label="返回审阅摘要" type="button" @keydown.enter="preventRepeatedReviewEnter" @click="reviewTarget = undefined"><Close /></button></header>
        <p>{{ reviewedFile.path }}</p>
        <ItemView v-for="item in reviewedFile.items" :key="item.id" :item="item" :thread-id="selectedId" :theme="theme" :change-path="reviewedFile.path"
          :source-line="reviewSourceFor(item.id)" :quote-draft="reviewDraftFor(item.id)" :on-quote-draft="draft => updateReviewDraft(item.id, draft)" initially-expanded />
      </section>
    </NativeSheet>
    <NativeSheet :open="searchOpen" labelledby="global-search-title" panel-class="search-modal" style="--sheet-width: 760px" @close="closeSearch" @after-close="finishSearchClose">
      <h2 id="global-search-title" class="sr-only">{{ searchArchived ? '搜索归档聊天' : '搜索聊天' }}</h2>
      <ThreadBrowser v-if="searchOpen" :catalog="searchCatalog" :active="searchOpen" :archived="searchArchived" v-model:query="search" :autofocus="searchAutofocus" :projects="projects" :selected-id="selectedId" :desktop="desktopWorkspace" search-mode @back="closeSearch" @select="selectSearchThread" @manage="manageFromList" />
    </NativeSheet>
    <NativeSheet :open="filterOpen" labelledby="filter-project-title" panel-class="settings-modal workspace-sheet"
      @keydown.enter="preventRepeatedFilterEnter" @close="filterOpen = false">
      <div class="modal-heading"><h2 id="filter-project-title">选择项目</h2><button type="button" class="icon-button" aria-label="关闭项目筛选" @click="filterOpen = false"><Close /></button></div>
      <input v-model="projectQuery" class="project-filter-search" type="search" placeholder="查找项目" aria-label="查找项目" />
      <div class="settings-cluster">
        <button type="button" class="settings-row settings-action" @click="chooseFilter('')"><span>全部项目</span><Check v-if="!filterProjectId" /></button>
        <button type="button" class="settings-row settings-action" @click="chooseFilter('__unassigned__')"><span>未分配项目</span><Check v-if="filterProjectId === '__unassigned__'" /></button>
        <button v-for="project in filterProjects" :key="project.projectId" type="button" class="settings-row settings-action" @click="chooseFilter(project.projectId)"><span class="project-filter-label"><strong>{{ project.label }}</strong><small>{{ project.path }}</small></span><Check v-if="filterProjectId === project.projectId" /></button>
        <p v-if="projectQuery && !filterProjects.length" class="muted small">没有匹配的项目</p>
      </div>
    </NativeSheet>
    <ThreadManagement :open="managementOpen" :pending="managementPending" :thread="managementThread" :capabilities="capabilities" :connected="authenticated && !!capabilities.native" @close="closeManagement" @changed="managedThread" @after-close="finishManagementClose" />
    <GoalPanel :anchor="desktopAnchor" :open="goalOpen" :draft-key="draftKey" :thread-id="selectedId"
      :goal="goalOpen ? selectedThread?.goal : undefined"
      :completed-goal="goalOpen ? selectedThread?.completedGoal : undefined"
      :initial-objective="goalOpen ? draftParts.text : undefined"
      :pending-goal="goalDrafts.entries[draftKey]?.input" :waiting-for-turn="!!selectedId && firstTurnPending"
      :create-goal="createGoal" @close="goalOpen = false" @changed="applyGoal"
      @status-changed="syncGoalSummary" @after-close="finishGoalClose" />
    <NativeSheet :open="projectPickerOpen" labelledby="project-picker-title" panel-class="settings-modal workspace-sheet"
      @keydown.enter="preventRepeatedFilterEnter" @close="projectPickerOpen = false" @after-close="newChat && restoreComposerFocus()">
      <div class="modal-heading"><h2 id="project-picker-title" ref="projectPickerTitle" tabindex="-1">{{ !pickerSource && !creationLoading && creationSources.length ? '选择来源聊天' : '选择项目' }}</h2><button type="button" class="icon-button" aria-label="关闭新建选择" @click="projectPickerOpen = false"><Close aria-hidden="true" /></button></div>
      <div v-if="!pickerSource" class="settings-cluster">
        <p v-if="creationLoading" class="settings-empty muted" role="status">正在读取官方项目…</p>
        <p v-if="creationError" role="alert">{{ creationError }} <button type="button" class="text-button" @click="readPickerOptions">重试</button></p>
        <button v-for="thread in creationSources" :key="thread.id" type="button" class="settings-row settings-action" :disabled="creationLoading" @click="readPickerOptions($event, thread.id)"><span><strong>{{ thread.title || '未命名聊天' }}</strong></span><ArrowRight aria-hidden="true" /></button>
        <p v-if="!creationSources.length && !creationLoading && !creationError" class="settings-empty muted">当前电脑暂无可用聊天，请先在官方 Codex 新建一条聊天。<button type="button" class="text-button" @click="readPickerOptions">重新读取</button></p>
      </div>
      <p v-else-if="creationLoading" class="settings-empty navigation-list-state muted" role="status"><Loading class="is-spin" aria-hidden="true" />正在读取官方项目…</p>
      <div v-else-if="creationError" class="settings-empty"><p class="error-text" role="alert">{{ creationError }}</p><button type="button" class="secondary-button" @click="readPickerOptions($event, pickerSource)">重新读取</button><button type="button" class="text-button" @click="readPickerOptions">改选来源聊天</button></div>
      <template v-else>
        <p v-if="!creationProjects.length" class="settings-empty muted">暂无官方本机项目，请先在桌面添加项目。</p>
        <template v-else>
          <input v-model="projectQuery" class="project-filter-search" type="search" placeholder="搜索项目名称或路径" aria-label="查找项目" />
          <div class="settings-cluster">
            <button v-for="project in filterProjects" :key="project.projectId" type="button" class="settings-row settings-action" :aria-label="project.label" :aria-description="project.path" @click="startNewChat(project.projectId)">
              <span class="project-filter-label"><strong>{{ project.label }}</strong><small>{{ project.path }}</small></span>
              <ArrowRight aria-hidden="true" />
            </button>
            <p v-if="!filterProjects.length" class="settings-empty muted">没有匹配的项目</p>
          </div>
        </template>
      </template>
    </NativeSheet>
    <NativeSheet :open="settingsOpen" labelledby="settings-title" panel-class="settings-modal workspace-sheet app-settings" @close="settingsOpen = false">
      <div class="modal-heading"><h2 id="settings-title">设置</h2><button type="button" class="icon-button" aria-label="关闭设置" @click="settingsOpen = false"><Close aria-hidden="true" /></button></div>
      <section class="settings-group" aria-labelledby="preferences-heading">
        <h3 id="preferences-heading">偏好</h3>
        <div class="settings-cluster">
          <label v-if="!desktopClient" class="settings-row theme-setting">
            <span><span class="settings-item-icon" aria-hidden="true"><Moon v-if="theme === 'dark'" /><Sunny v-else /></span><strong>外观</strong></span>
            <select v-model="themePreference" aria-label="外观">
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
              <option value="dopamine">多巴胺</option>
            </select>
          </label>
          <div class="settings-section">
            <div class="settings-row"><span><span class="settings-item-icon" aria-hidden="true"><Bell /></span><strong>所有对话通知</strong></span><button type="button" role="switch" :aria-checked="notifications.enabled.value" aria-label="所有对话通知" class="switch-button" :disabled="!notifications.supported || notifications.busy.value" @click="notifications.toggle()"><span aria-hidden="true"></span></button></div>
            <p class="muted small">{{ notifications.hint }}</p>
            <button v-if="notifications.enabled.value" type="button" class="text-button notification-test" :disabled="notifications.busy.value" @click="notifications.sendTest()">发送测试通知</button>
            <p v-if="notifications.error.value" class="error-text" role="alert">{{ notifications.error.value }}</p>
            <p v-if="notifications.notice.value" class="muted small" role="status">{{ notifications.notice.value }}</p>
          </div>
        </div>
      </section>
      <section class="settings-group" aria-labelledby="connection-settings-heading">
        <h3 id="connection-settings-heading">连接与维护</h3>
        <div class="settings-cluster">
          <button v-if="desktopName" type="button" class="settings-row settings-action" aria-label="管理电脑" @click="settingsOpen = false; emit('chooseDesktop')"><span><span class="settings-item-icon" aria-hidden="true"><Monitor /></span><strong>管理电脑</strong></span><span class="settings-meta"><span :title="desktopName">{{ desktopName }}</span><ArrowRight aria-hidden="true" /></span></button>
          <button type="button" class="settings-row settings-action" @click="settingsOpen = false; updateSettingsOpen = true"><span><span class="settings-item-icon" aria-hidden="true"><Refresh /></span><strong>在线升级</strong></span><span class="settings-meta"><span v-if="desktopUpgrade.upgrading.value" class="muted small">升级中…</span><ArrowRight aria-hidden="true" /></span></button>
          <button v-if="!desktopName" type="button" class="settings-row settings-action settings-disconnect" :disabled="disconnecting" :aria-busy="disconnecting" :aria-describedby="disconnectError ? 'disconnect-error' : undefined" @click="disconnectBrowser"><span><span class="settings-item-icon" aria-hidden="true"><Loading v-if="disconnecting" class="is-spin" /><SwitchButton v-else /></span><strong>{{ disconnecting ? '正在断开…' : disconnectError ? '重试断开此设备' : '断开此设备' }}</strong></span></button>
        </div>
        <p v-if="appUpdate.error.value" class="error-text" role="alert">{{ appUpdate.error.value }}</p>
        <p v-if="disconnectError" id="disconnect-error" ref="disconnectFailure" class="error-text" role="alert">{{ disconnectError }}</p>
      </section>
    </NativeSheet>
    <UpdateSettings :open="updateSettingsOpen" :upgrading="desktopUpgrade.upgrading.value" :progress="desktopUpgrade.progress.value"
      :unconfirmed="desktopUpgrade.unconfirmed.value" :start-upgrade="desktopUpgrade.start" @clear-unconfirmed="desktopUpgrade.unconfirmed.value = undefined"
      @close="updateSettingsOpen = false" @closed="appUpdate.reload" />
  </div>
  <DesktopPicker v-if="desktopClient && !desktopName" :open="localPickerOpen" :message="localPickerMessage" @close="localPickerOpen = false" @select="selectRemoteDesktop" />
  <QrConnect v-if="scanOpen && !authenticated" @close="scanOpen = false" @connect="connectScanned" />
</template>
