<script setup lang="ts">
import { desktopClient, navigateDesktopHost } from '../../desktopHost';
import { computed, defineAsyncComponent, effectScope, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { ArrowDown, Close, FullScreen, Key, Loading, Monitor, Iphone } from '@element-plus/icons-vue';
import NativeSheet from '../../components/NativeSheet.vue';
import { bindRelayDesktop, RelayError } from '../../transport';
import { request } from '../../api';
import { listenForRelayMedia } from '../../relayMedia';
import { relayLinkAccountError } from '../conversation/links';
import { useBrowserTheme } from '../../browserChrome';
import { createPhoneIdentity, RelayConnection } from './connection';
import DesktopApprovalStatus from './DesktopApprovalStatus.vue';
import RelayDeviceRow from './RelayDeviceRow.vue';
import DesktopPicker, { preventRepeatedPickerEnter } from './DesktopPicker.vue';
import RelayServerLatency from './RelayServerLatency.vue';
import RelayWelcomePreview from './RelayWelcomePreview.vue';
import { requestDesktopApproval } from './desktopApproval';
import { accountChangeKey, accountPath, formatDesktopName, readAccount, type AccountDirectory, forgetDesktop, grantDesktopAccess, linkDesktop, loadClientIdentity, loadDesktops, readPairingInvitation, removeAccountDesktop, saveDesktop, type Desktop, type PairingInvitation, type PairingTarget } from './devices';
import { createPasskey, signInWithPasskey, signUpWithPasskey, supportsPasskeys } from './passkeys';
import { useRelayLatency } from './useRelayLatency';
import { useDesktopAccess } from './useDesktopAccess';

import { approveLogin, startWebLogin, type LoginConfig } from './login';

const legacyLogin = location.pathname === '/legacy-login';
const App = defineAsyncComponent(() => import('../../App.vue'));
const QrConnect = defineAsyncComponent(() => import('../pairing/QrConnect.vue'));
const RemoteWorkbenches = defineAsyncComponent(() => import('../workbench/RemoteWorkbenches.vue'));
const props = defineProps<{ desktopWorkspace?: boolean; initialAccount?: Promise<AccountDirectory | undefined>; loginConfig?: LoginConfig }>();
const selectionKey = (accountId: string) => 'codex-mobile-active-desktop:' + accountId;
const account = shallowRef<AccountDirectory>();
const directoryHeading = ref<HTMLElement>();
const desktops = shallowRef<Desktop[]>([]);
const active = shallowRef<Desktop>();
// 设备目录与聊天分别接管浏览器栏，只让当前页面订阅外观变化。
watch(active, (desktop, _, onCleanup) => {
  if (desktop) return;
  const scope = effectScope();
  scope.run(() => useBrowserTheme(() => 'pairing'));
  onCleanup(() => scope.stop());
}, { immediate: true, flush: 'sync' });
const workspaceApp = ref<{ prepareDeviceSwitch: () => boolean }>();
const pickerOpen = ref(false);
const scanOpen = ref(false);
const pairingTarget = shallowRef<PairingTarget>();
const binding = shallowRef<PairingInvitation>();
const loading = ref(true);
const pairing = ref(false);
const approval = shallowRef<{ name: string; code: string }>();
const error = ref('');
const accountError = ref('');
const loginKey = ref('');
const loginField = ref<HTMLInputElement>();
const passkeysSupported = supportsPasskeys();
const showLoginKey = ref(!passkeysSupported);
const showOtherLogin = ref(false);
const accountAction = ref<'' | 'key' | 'passkey' | 'sign-up' | 'create' | 'sign-out'>('');
const changingAccount = computed(() => !!accountAction.value);
const showingWelcome = computed(() => !account.value && !approval.value && !pendingPairingLink.value);
const passkeyCreated = ref(false);
const hasPasskey = computed(() => passkeyCreated.value || account.value?.hasPasskey);
const accountLabel = computed(() => {
  const current = account.value;
  if (!current) return '';
  return current.name === 'Codex Mobile ' + current.id.slice(0, 12) ? '我的账号' : current.name;
});
const passkeyError = ref('');
const link = ref('');
const remove = ref('');
const removing = ref<'' | 'phone' | 'account'>('');
const pageVisible = ref(!document.hidden);
const statusKnown = ref(false);
const workspaceIdentity = shallowRef(createPhoneIdentity());
const connectionDesktops = computed<Desktop[]>(() => {
  if (!account.value) return desktops.value;
  return account.value.desktops.flatMap(device => {
    if (device.id === account.value?.sourceDesktopId) return [];
    const saved = desktops.value.find(saved => saved.id === device.id && (!device.publicKey || saved.publicKey === device.publicKey));
    // 已有配对继续使用原身份，保留通知订阅和操作归属；新客户端使用账号授权。
    if (saved) return [saved];
    return device.publicKey
      ? [{ id: device.id, name: device.name, publicKey: device.publicKey, phone: workspaceIdentity.value, authorization: 'account' as const }]
      : [];
  });
});
const deviceRows = computed(() => {
  const paired = new Map(connectionDesktops.value.map(desktop => [desktop.id, desktop]));
  return (account.value?.desktops || []).filter(device => device.id !== account.value?.sourceDesktopId).map(({ id, name, online }) => ({
    id, name, paired: paired.get(id),
    online: statusKnown.value && online,
    status: statusKnown.value ? (online ? '在线' : '离线') : '状态未知',
  }));
});
function desktopLabel(id: string, name: string) {
  const desktops = account.value?.desktops.filter(device => device.id !== account.value?.sourceDesktopId) || [];
  return formatDesktopName(name, id, desktops);
}
const desktopPickerMessage = computed(() => {
  const message = error.value || accountError.value;
  if (message || active.value) return message;
  const id = new URL(location.href).searchParams.get('desktop');
  const target = account.value?.desktops.find(item => item.id === id);
  if (!target || connectionDesktops.value.some(item => item.id === id)) return '';
  return `请在「${desktopLabel(target.id, target.name)}」的客户端登录账号并开启远程访问。`;
});
const desktopStatus = computed(() => {
  const row = account.value?.desktops.find(item => item.id === active.value?.id);
  return row && statusKnown.value ? (row.online ? 'online' : 'offline') : undefined;
});
function returnToLocal() {
  if (workspaceApp.value && !workspaceApp.value.prepareDeviceSwitch()) { closePicker(); return; }
  pickerOpen.value = false;
  navigateDesktopHost('local');
}
let releaseConnection: (() => void) | undefined;
let activeConnection: RelayConnection | undefined;
let initialSession: Promise<unknown> | undefined;
let initializationFailed = false;
let approvalRequest: AbortController | undefined;
const pendingPairingLink = shallowRef<PairingInvitation>();
const directoryFeedback = ref<HTMLElement>();
const pickerFeedback = ref<HTMLElement>();
let removalTrigger: HTMLButtonElement | undefined;

const currentConnection = (id: string) => id === active.value?.id ? activeConnection : undefined;
const { accessState, accessSample } = useDesktopAccess(() => {
  const current = account.value;
  if (!current || current.sourceDesktopId || desktopClient || loading.value || !pageVisible.value
    || !statusKnown.value || pairing.value || changingAccount.value || removing.value) return [];
  const missing = new Set(current.desktops.filter(row => row.online && !row.publicKey).map(row => row.id));
  return desktops.value.filter(desktop => missing.has(desktop.id));
}, currentConnection);

const { serverLatency, desktopLatency } = useRelayLatency({
  visibleAccount: () => pageVisible.value && !loading.value && !scanOpen.value && !pairing.value && !changingAccount.value
    && !binding.value && (pickerOpen.value || !active.value) ? account.value?.id : undefined,
  desktops: () => deviceRows.value.flatMap(({ online, paired }) => {
    if (!online || !paired) return [];
    const state = accessState(paired);
    return state === 'checking' || state === 'failed' ? [] : [paired];
  }),
  activeConnection: currentConnection,
  accessSample,
});

// 由面板内容按需读取，关闭后目录推送无需重建桌面列表。
const pickerComputers = () => deviceRows.value.map(({ id, name, online, paired, status }) => ({
  id, name, online, paired: !!paired, status, latency: desktopLatency.get(id),
}));

function canReadDirectory() {
  return pageVisible.value && !loading.value && removing.value !== 'account' && accountAction.value !== 'sign-out';
}

watch(
  [() => account.value?.id, canReadDirectory],
  ([accountId, visible], [previousId], onCleanup) => {
    if (!accountId || !visible) return;
    let stopped = false;
    // 已排队的回包可能先于 Vue 清理旧订阅执行。
    const isCurrent = () => !stopped && account.value?.id === accountId && canReadDirectory();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let events: EventSource | undefined;
    // CLOSED 后先核对账号快照，建流交给定时重试，CONNECTING 仍由原生重连。
    let retryEventsLater = false;
    function scheduleRefresh() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        retryEventsLater = false;
        void refresh();
      }, 10_000);
    }
    function apply(current: AccountDirectory | undefined) {
      if (!current || current.id !== accountId) { releaseConnection?.(); active.value = undefined; account.value = undefined; location.reload(); return; }
      account.value = current;
      statusKnown.value = true;
      if (active.value && !current.desktops.some(item => item.id === active.value?.id)) {
        releaseConnection?.();
        choose();
      }
    }
    async function refresh() {
      if (!isCurrent() || request) return;
      const controller = new AbortController();
      request = controller;
      const deadline = setTimeout(() => controller.abort(), 8_000);
      try {
        const current = await readAccount(controller.signal);
        if (controller.signal.aborted || !isCurrent()) return;
        if (events && !current?.accountEvents) { events.close(); events = undefined; }
        apply(current);
        if (current?.accountEvents && !retryEventsLater) subscribe();
      } catch {
        if (request === controller && isCurrent()) statusKnown.value = false;
      } finally {
        clearTimeout(deadline);
        if (request === controller) {
          request = undefined;
          if (isCurrent() && !events) scheduleRefresh();
        }
      }
    }

    function subscribe() {
      if (!isCurrent() || events) return;
      clearTimeout(timer);
      const current = new EventSource(accountPath + '/events');
      events = current;
      current.addEventListener('account', event => {
        if (!isCurrent() || events !== current) return;
        request?.abort();
        request = undefined;
        apply(JSON.parse((event as MessageEvent).data));
      });
      current.onerror = () => {
        if (!isCurrent() || events !== current) return;
        if (current.readyState === EventSource.CLOSED) {
          events = undefined;
          current.close();
          retryEventsLater = true;
        }
        statusKnown.value = false;
        void refresh();
      };
    }

    onCleanup(() => {
      stopped = true;
      request?.abort();
      clearTimeout(timer);
      events?.close();
    });
    if (account.value?.accountEvents) subscribe();
    // 首次读取的目录可直接使用，回到前台或移除结束后立即核对。
    else if (accountId !== previousId) timer = setTimeout(refresh, 10_000);
    else void refresh();
  },
);

async function revealLoginKey() {
  showLoginKey.value = !showLoginKey.value;
  if (showLoginKey.value) {
    await nextTick();
    loginField.value?.focus();
  }
}

async function signIn(method: 'passkey' | 'key' | 'sign-up') {
  if (changingAccount.value || (method === 'key' && !loginKey.value.trim())) return;
  accountError.value = '';
  accountAction.value = method;
  try {
    if (method === 'passkey') {
      await signInWithPasskey();
    } else if (method === 'sign-up') {
      await signUpWithPasskey();
    } else {
      const response = await fetch(accountPath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginKey: loginKey.value.trim() }),
      });
      if (response.status === 401) throw new Error('网页登录密钥无效。');
      if (!response.ok) throw new Error('登录失败，请稍后再试。');
    }
    loginKey.value = '';
    localStorage.setItem(accountChangeKey, crypto.randomUUID());
    await initialize();
    if (account.value && !active.value && !pickerOpen.value) {
      await nextTick();
      directoryHeading.value?.focus({ preventScroll: true });
    }
  } catch (failure) {
    accountError.value = (failure as Error).message;
  } finally { accountAction.value = ''; }
}

async function enrollPasskey() {
  if (changingAccount.value) return;
  accountAction.value = 'create';
  passkeyError.value = '';
  try {
    await createPasskey();
    passkeyCreated.value = true;
  } catch (failure) {
    passkeyError.value = (failure as Error).message;
  } finally { accountAction.value = ''; }
}

async function continueMigration() {
  const flow = new URLSearchParams(location.hash.slice(1)).get('authorize');
  if (!flow) { location.assign((props.loginConfig?.loginOrigin || location.origin) + '/relay/auth/migration'); return; }
  try { const result = await approveLogin(flow); if (result.redirect) location.replace(result.redirect); }
  catch (failure) { error.value = (failure as Error).message; }
}

async function signOut() {
  if (!account.value || changingAccount.value || removing.value) return;
  if (workspaceApp.value && !workspaceApp.value.prepareDeviceSwitch()) return;
  accountAction.value = 'sign-out';
  error.value = '';
  try {
    const response = await fetch(accountPath, { method: 'DELETE' });
    if (!response.ok) throw new Error('退出失败，请重试。');
    releaseConnection?.();
    localStorage.setItem(accountChangeKey, crypto.randomUUID());
    location.replace(props.loginConfig ? props.loginConfig.loginOrigin + '/account' : directoryUrl().href);
  } catch (failure) {
    error.value = (failure as Error).message;
    accountAction.value = '';
  }
}

function attachDesktop(accountId: string, desktop: Desktop) {
  const connection = new RelayConnection(desktop, location.origin, () => location.reload());
  const releaseTransport = bindRelayDesktop(accountId, desktop.id, connection.request.bind(connection));
  const releaseMedia = listenForRelayMedia(navigator.serviceWorker);
  activeConnection = connection;
  releaseConnection = () => {
    releaseMedia();
    releaseTransport();
    connection.close();
    activeConnection = undefined;
  };
  active.value = desktop;
  // 目标和配对已核对，加载聊天组件期间即可建立同一条连接。错误交给 App 显示。
  initialSession = desktopStatus.value === 'online' ? request('/api/session') : undefined;
  void initialSession?.catch(() => {});
  localStorage.setItem(selectionKey(accountId), desktop.id);
}

async function switchRemote(id: string) {
  const accountId = account.value?.id;
  const desktop = connectionDesktops.value.find(item => item.id === id);
  if (!accountId || !desktop) return;
  if (workspaceApp.value && !workspaceApp.value.prepareDeviceSwitch()) { closePicker(); return; }
  closePicker();
  // 旧工作区卸载完再切换传输与存储归属，避免旧草稿写入新电脑。
  active.value = undefined;
  await nextTick();
  releaseConnection?.();
  const url = new URL(location.href);
  url.searchParams.set('desktop', id);
  url.hash = '';
  history.replaceState(null, '', url.href);
  attachDesktop(accountId, desktop);
}

function choose(desktop?: Desktop, accountId = account.value?.id) {
  if (!accountId) return;
  if (desktopClient) { returnToLocal(); return; }
  if (desktop && active.value && !workspaceApp.value?.prepareDeviceSwitch()) { closePicker(); return; }
  const key = selectionKey(accountId);
  if (desktop) localStorage.setItem(key, desktop.id);
  else localStorage.removeItem(key);
  const url = directoryUrl();
  if (desktop) url.searchParams.set('desktop', desktop.id);
  location.replace(url.href);
}

function directoryUrl() {
  return new URL('/', location.origin);
}

// 直接粘贴时没有指定电脑，重开列表也要使上次校验失效。
let pairingSession = 0;

function resetPairingTarget() {
  pairingSession++;
  scanOpen.value = false;
  pairingTarget.value = undefined;
}

// 本机移除和其他设备推送的目录变更都以账号中的电脑为准。
watch(account, (current, previous) => {
  // 已登录账号失效时，未指定电脑的扫码和链接也要一起作废。
  if (previous && previous.id !== current?.id) {
    resetPairingTarget();
    pickerOpen.value = false;
    binding.value = undefined;
    pendingPairingLink.value = undefined;
    return;
  }
  const target = pairingTarget.value;
  if (!target || current?.desktops.some(device => device.id === target.id)) return;
  resetPairingTarget();
  if (binding.value?.id === target.id) binding.value = undefined;
}, { flush: 'sync' });

function selectDesktop(target: PairingTarget, desktop?: Desktop) {
  if (removing.value) return;
  if (!desktop) {
    error.value = '';
    pairingTarget.value = target;
    scanOpen.value = true;
  } else if (desktop.id === active.value?.id) {
    if (account.value) localStorage.setItem(selectionKey(account.value.id), desktop.id);
    closePicker();
  } else {
    choose(desktop);
  }
}

async function add(value: string | PairingInvitation = link.value, confirmed = false) {
  if (desktopClient || pairing.value || removing.value) return;
  // 校验期间撤下旧确认，避免到期或新链接的错误被挡住。
  scanOpen.value = false;
  binding.value = undefined;
  error.value = '';
  accountError.value = '';
  pairing.value = true;
  const session = pairingSession;
  let pending: RelayConnection | undefined;
  try {
    const invitation = typeof value === 'string' ? await readPairingInvitation(value, pairingTarget.value) : value;
    if (session !== pairingSession) return;
    if (invitation.expiresAt <= Date.now()) throw new Error('二维码已过期，请在电脑上重新生成。');
    const { id } = invitation;
    const currentAccount = account.value?.id;
    const accountId = invitation.version === 2 ? invitation.accountId : currentAccount;
    if (!accountId) {
      pendingPairingLink.value = invitation;
      return;
    }
    if (currentAccount && currentAccount !== accountId) {
      throw new Error('这台电脑属于其他账号，请退出当前账号后重试。');
    }
    if (!confirmed) {
      binding.value = invitation;
      pickerOpen.value = false;
      return;
    }
    const saved = (currentAccount ? desktops.value : await loadDesktops(accountId)).find(desktop => desktop.id === id);
    const desktop: Desktop = { id, publicKey: invitation.publicKey, name: invitation.name, phone: saved?.phone || createPhoneIdentity() };
    const name = /iPhone/i.test(navigator.userAgent) ? 'iPhone' : /iPad/i.test(navigator.userAgent) ? 'iPad'
      : /Android/i.test(navigator.userAgent) ? 'Android 手机' : '网页设备';
    if (invitation.version === 2) {
      approvalRequest = new AbortController();
      await requestDesktopApproval(invitation, desktop.phone, name, approvalRequest.signal, code => {
        approval.value = { name: desktopLabel(desktop.id, desktop.name), code };
      });
    } else {
      if (invitation.version === 3) {
        if (!account.value?.desktops.some(device => device.id === id)) {
          const updated = await readAccount();
          if (updated?.id !== accountId) throw new Error('账号已变化，请重新登录后再扫码。');
          account.value = updated;
          if (!updated.desktops.some(device => device.id === id)) {
            if (!invitation.claim) throw new Error('这台电脑属于其他账号，请切换到它的账号后再扫码。');
            await linkDesktop(id, invitation.claim);
            const linked = await readAccount();
            if (linked?.id !== accountId) throw new Error('账号已变化，请重新登录后再扫码。');
            account.value = linked;
          }
        }
      }
      pending = new RelayConnection(desktop);
      const deadline = Date.now() + 8_000;
      for (;;) {
        try {
          await pending.pair(invitation.ticket, name);
          break;
        } catch (failure) {
          if (invitation.version !== 3 || !invitation.claim
            || !(failure instanceof RelayError && failure.status === 404)
            || Date.now() >= deadline) throw failure;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
    }
    await saveDesktop(accountId, desktop);
    desktops.value = [...desktops.value.filter(item => item.id !== id), desktop];
    try {
      await grantDesktopAccess(id, invitation.publicKey, AbortSignal.timeout(10_000));
    } catch {
      // 手机已完成绑定，进入工作区后由原配对自动重试互访同步。
    }
    if (invitation.version === 2) localStorage.setItem(accountChangeKey, crypto.randomUUID());
    link.value = '';
    choose(desktop, accountId);
  } catch (failure) {
    if (session !== pairingSession || approvalRequest?.signal.aborted) return;
    if (account.value) {
      error.value = (failure as Error).message;
      if (confirmed) pickerOpen.value = true;
    } else accountError.value = (failure as Error).message;
  } finally {
    pending?.close();
    approvalRequest = undefined;
    approval.value = undefined;
    pairing.value = false;
    if (error.value || accountError.value) {
      await nextTick();
      if (session === pairingSession) (pickerOpen.value ? pickerFeedback.value : directoryFeedback.value)?.focus();
    }
  }
}

function incomingLink() {
  if (desktopClient) return false;
  const url = new URL(location.href);
  if (pairing.value || !new URLSearchParams(url.hash.slice(1)).has('pair')) return false;
  const invitation = url.href;
  url.hash = '';
  history.replaceState(history.state, '', url.href);
  if (account.value) pickerOpen.value = true;
  void add(invitation);
  return true;
}

function cancelApproval() {
  approvalRequest?.abort();
}

function cancelWithFeedback() {
  cancelApproval();
  const message = '已取消授权。重试时，请在电脑上点击「重新生成二维码」。';
  if (account.value) error.value = message;
  else accountError.value = message;
}

function toggleRemoval(id: string, event: MouseEvent) {
  remove.value = remove.value === id ? '' : id;
  removalTrigger = remove.value ? event.currentTarget as HTMLButtonElement : undefined;
}

async function cancelRemoval() {
  remove.value = '';
  await nextTick();
  removalTrigger?.focus({ preventScroll: true });
  removalTrigger = undefined;
}

async function forget(desktop: Desktop) {
  if (!account.value || removing.value || pairing.value || changingAccount.value) return;
  removing.value = 'phone';
  error.value = '';
  try {
    await forgetDesktop(account.value.id, desktop.id);
    desktops.value = desktops.value.filter(item => item.id !== desktop.id);
    remove.value = '';
    removalTrigger = undefined;
    if (desktop.id === active.value?.id) choose();
  } catch {
    error.value = '无法移除本机保存的配对，请重试。';
  } finally { removing.value = ''; }
}

async function removeFromAccount(id: string) {
  const current = account.value;
  if (!current || removing.value || pairing.value || changingAccount.value) return;
  scanOpen.value = false;
  removing.value = 'account';
  error.value = '';
  try {
    await removeAccountDesktop(id);
    account.value = { ...current, desktops: current.desktops.filter(item => item.id !== id) };
    desktops.value = desktops.value.filter(item => item.id !== id);
    remove.value = '';
    removalTrigger = undefined;
    try { await forgetDesktop(current.id, id); }
    catch { error.value = '电脑已从云账号移除，但本机配对缓存未清理；请刷新页面。'; }
    if (id === active.value?.id) {
      releaseConnection?.();
      choose();
    }
  } catch (failure) {
    error.value = (failure as Error).message;
  } finally { removing.value = ''; }
}

async function initialize(initialAccount?: Promise<AccountDirectory | undefined>) {
  initializationFailed = false;
  loading.value = true;
  accountError.value = '';
  try {
    if (!window.isSecureContext) throw new Error('请通过 HTTPS 打开云端网页。');
    if (!navigator.serviceWorker) {
      throw new Error(desktopClient
        ? '当前工作区无法使用 Service Worker。请返回本机，或用支持此功能的浏览器打开云端首页。'
        : '当前浏览器无法使用 Service Worker。请用新版 Safari、Chrome 或 Edge 打开此页。');
    }
    const current = await (initialAccount ?? readAccount());
    if (!current) {
      if (!desktopClient && !legacyLogin && props.loginConfig?.githubEnabled) { startWebLogin(); return; }
      if (desktopClient) throw new Error('电脑连接已过期，请返回本机重新选择。');
      incomingLink();
      return;
    }
    // 已受控的页面由 useAppUpdate 在后台检查更新，进入通知对话无需再等一次注册。
    if (!navigator.serviceWorker.controller) await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve, reject) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => {
          controller.abort();
          reject(new Error('网页组件加载失败，请刷新后重试。'));
        }, 15_000);
        const ready = () => {
          clearTimeout(timeout);
          controller.abort();
          resolve();
        };
        navigator.serviceWorker.addEventListener('controllerchange', ready, { once: true, signal: controller.signal });
        if (navigator.serviceWorker.controller) ready();
      });
    }
    if (desktopClient && !current.sourceDesktopId) throw new Error('请返回客户端，在设置中登录账号后再打开电脑列表。');
    if (!desktopClient) workspaceIdentity.value = await loadClientIdentity(current.id, createPhoneIdentity());
    desktops.value = current.sourceDesktopId ? [] : await loadDesktops(current.id);
    account.value = current;
    statusKnown.value = true;
    if (legacyLogin) return;
    if (incomingLink()) return;
    if (pendingPairingLink.value) {
      const invitation = pendingPairingLink.value;
      pendingPairingLink.value = undefined;
      pickerOpen.value = true;
      void add(invitation);
      return;
    }
    const url = new URL(location.href);
    const linkedDesktop = url.searchParams.get('desktop');
    const linkError = relayLinkAccountError(url, current.id);
    if (linkError) { error.value = linkError; return; }
    const requested = linkedDesktop || localStorage.getItem(selectionKey(current.id));
    const desktop = connectionDesktops.value.find(item => item.id === requested);
    const listed = current.desktops.find(item => item.id === requested);
    if (desktop && listed) {
      url.searchParams.set('desktop', desktop.id);
      history.replaceState(history.state, '', url.href);
      attachDesktop(current.id, { ...desktop, name: listed.name });
    } else if (linkedDesktop) {
      if (!listed) error.value = '当前账号中找不到链接指定的电脑。';
      else if (!desktopClient) error.value = `请在「${listed.name}」的客户端登录账号并开启远程访问，或使用已有配对。`;
    }
  } catch (failure) {
    initializationFailed = true;
    accountError.value = (failure as Error).message || '无法读取手机保存的设备，请刷新后重试。';
  } finally { loading.value = false; }
}

function notifiedThreadOpened() {
  closePicker();
  if (account.value && active.value) localStorage.setItem(selectionKey(account.value.id), active.value.id);
}

function openPicker(message = '') {
  error.value = message;
  binding.value = undefined;
  resetPairingTarget();
  pickerOpen.value = true;
}

function scanForDesktop() {
  if (removing.value) return;
  error.value = '';
  pairingTarget.value = undefined;
  scanOpen.value = true;
}

function closeScan() {
  if (pickerOpen.value) scanOpen.value = false;
  else resetPairingTarget();
}

function closePicker() {
  cancelApproval();
  binding.value = undefined;
  pickerOpen.value = false;
  resetPairingTarget();
  remove.value = '';
  removalTrigger = undefined;
}

function updateVisibility() {
  pageVisible.value = !document.hidden;
  if (pageVisible.value) activeConnection?.resume();
  retryInitialization();
}

function retryInitialization() {
  if (pageVisible.value && initializationFailed && !loading.value && !changingAccount.value) void initialize();
}

onMounted(() => {
  window.addEventListener('hashchange', incomingLink);
  window.addEventListener('online', retryInitialization);
  window.addEventListener('pageshow', retryInitialization);
  document.addEventListener('visibilitychange', updateVisibility);
  void initialize(props.initialAccount);
});
onUnmounted(() => {
  cancelApproval();
  releaseConnection?.();
  window.removeEventListener('hashchange', incomingLink);
  window.removeEventListener('online', retryInitialization);
  window.removeEventListener('pageshow', retryInitialization);
  document.removeEventListener('visibilitychange', updateVisibility);
});
</script>

<template>
  <App v-if="active" ref="workspaceApp" :initial-session="initialSession" :desktop-workspace="desktopWorkspace" :desktop-name="desktopLabel(active.id, active.name)" :desktop-status="desktopStatus" :device-picker-open="pickerOpen || scanOpen || !!binding || pairing" @choose-desktop="openPicker" @notified-thread-opened="notifiedThreadOpened">
    <template #remote-workbenches="{ focusHeading, setRemoteWriting }">
      <RemoteWorkbenches v-if="account" :key="account.id + ':' + active.id" :current="active.id" :rows="deviceRows"
        @restore-focus="focusHeading" @writing="setRemoteWriting" />
    </template>
  </App>
  <main v-else-if="!desktopClient" class="login-screen relay-entry" :class="{ 'relay-welcome': showingWelcome, 'relay-directory': account }">
    <section class="login-card relay-card">
      <header class="relay-intro">
        <div class="relay-brand"><img src="/icon.svg" alt="" width="28" height="28" /><span v-if="account">Codex Mobile</span></div>
        <h1 ref="directoryHeading" tabindex="-1">{{ account ? '电脑' : 'Codex Mobile' }}</h1>
        <p v-if="!account && !approval && pendingPairingLink">登录后会继续连接「{{ pendingPairingLink.name }}」。</p>
        <p v-else-if="showingWelcome">在电脑和手机上继续你的 Codex 对话。</p>
      </header>
      <RelayWelcomePreview v-if="showingWelcome" />
      <div class="relay-body">
        <p v-if="loading" class="relay-loading" role="status"><Loading class="is-spin" aria-hidden="true" />正在读取账号…</p>
        <DesktopApprovalStatus v-else-if="approval" v-bind="approval" @cancel="cancelWithFeedback" />
        <template v-else-if="account">
          <p v-if="error && !pickerOpen" ref="directoryFeedback" class="relay-feedback error-text" tabindex="-1" role="alert">{{ error }}</p>
          <RelayServerLatency :sample="serverLatency" />
          <div v-if="!deviceRows.length" class="relay-directory-empty">
            <div class="relay-guide-icons" aria-hidden="true"><span><Monitor /></span><i></i><span><Iphone /></span></div>
            <h2>连接第一台电脑</h2>
            <p>在电脑客户端设置中登录账号并开启远程访问，即可在这里选择。</p>
          </div>
          <section v-else class="relay-directory-list" aria-labelledby="relay-directory-title">
            <div class="relay-directory-heading"><h2 id="relay-directory-title">已添加</h2><span>{{ deviceRows.length }} 台</span></div>
            <div class="relay-device-list">
              <RelayDeviceRow v-for="{ id, name, paired, online, status } in deviceRows" :key="id"
                :legacy-pairing="paired?.authorization !== 'account'" :access-state="paired && accessState(paired)"
                :name="desktopLabel(id, name)" :paired="!!paired" :online="online" :status="status" :latency="desktopLatency.get(id)" :disabled="changingAccount || pairing || !!removing"
                :confirm-removal="remove === id" :removing="removing" @select="selectDesktop({ id, name }, paired)"
                @toggle-removal="toggleRemoval(id, $event)" @cancel-removal="cancelRemoval" @forget="paired && forget(paired)" @remove-account="removeFromAccount(id)" />
            </div>
          </section>
          <button class="primary-button relay-primary" type="button" :disabled="pairing || changingAccount || !!removing" :aria-busy="pairing"
            @keydown.enter="preventRepeatedPickerEnter" @click="scanForDesktop">
            <Loading v-if="pairing" class="is-spin" aria-hidden="true" /><FullScreen v-else aria-hidden="true" />{{ pairing ? '正在连接电脑…' : '添加电脑' }}
          </button>
          <button class="text-button" type="button" @click="openPicker()">使用连接链接</button>
          <div class="relay-account-row">
            <span class="relay-account-name">{{ accountLabel }}</span>
            <button v-if="legacyLogin" class="text-button" @click="continueMigration">继续迁移此账号</button>
            <a v-else-if="loginConfig" class="text-button" :href="loginConfig.loginOrigin + '/account'">账号管理</a>
            <div class="relay-account-actions">
              <button v-if="passkeysSupported && !hasPasskey" class="text-button" type="button" :disabled="changingAccount || pairing" @click="enrollPasskey">{{ accountAction === 'create' ? '正在创建…' : '创建通行密钥' }}</button>
              <button class="text-button" type="button" :disabled="changingAccount || pairing" @click="signOut">{{ accountAction === 'sign-out' ? '正在退出…' : '退出账号' }}</button>
            </div>
          </div>
          <p v-if="passkeyCreated" class="relay-feedback muted" role="status">通行密钥已创建，下次可用设备解锁登录。</p>
          <p v-if="passkeyError" class="relay-feedback error-text" role="alert">{{ passkeyError }}</p>
        </template>
        <div v-else class="relay-login" :aria-busy="changingAccount || pairing">
          <a v-if="loginConfig && !legacyLogin" class="primary-button relay-primary" href="/relay/auth/web">前往登录</a>
          <template v-if="legacyLogin || !loginConfig"><template v-if="passkeysSupported">
            <button class="primary-button relay-primary" type="button" :disabled="changingAccount || pairing" @click="signIn('sign-up')">
              <Loading v-if="accountAction === 'sign-up'" class="is-spin" aria-hidden="true" /><Key v-else aria-hidden="true" />
              {{ accountAction === 'sign-up' ? '正在创建…' : '用通行密钥创建账号' }}
            </button>
            <button class="secondary-button" type="button" :disabled="changingAccount || pairing" @click="signIn('passkey')">
              {{ accountAction === 'passkey' ? '正在验证…' : '用通行密钥登录' }}
            </button>
          </template>
          <p v-else class="muted relay-feedback">请用支持通行密钥的系统浏览器打开，创建账号。</p>
          <button class="text-button relay-login-toggle" type="button" :disabled="changingAccount || pairing"
            :aria-expanded="showOtherLogin" aria-controls="cloud-other-login" @click="showOtherLogin = !showOtherLogin"><span>其他登录方式</span><ArrowDown aria-hidden="true" /></button>
          <Transition name="relay-options">
            <div v-show="showOtherLogin" id="cloud-other-login" class="relay-login relay-login-alternatives" :inert="!showOtherLogin">
              <button class="secondary-button" type="button" :disabled="changingAccount || pairing"
                @keydown.enter="preventRepeatedPickerEnter" @click="scanOpen = true"><FullScreen aria-hidden="true" />扫码登录旧账号</button>
              <button v-if="passkeysSupported" class="text-button relay-login-toggle" type="button" :disabled="changingAccount || pairing"
                :aria-expanded="showLoginKey" aria-controls="cloud-key-form" @click="revealLoginKey"><span>使用网页登录密钥</span><ArrowDown aria-hidden="true" /></button>
              <form v-show="showLoginKey" id="cloud-key-form" class="relay-login" @submit.prevent="signIn('key')">
                <label for="cloud-login-key">网页登录密钥</label>
                <input id="cloud-login-key" ref="loginField" v-model="loginKey" type="password" autocomplete="current-password"
                  autocapitalize="none" spellcheck="false" :readonly="changingAccount" maxlength="80" />
                <button class="secondary-button" type="submit" :disabled="changingAccount || pairing || !loginKey.trim()">
                  {{ accountAction === 'key' ? '正在登录…' : '登录' }}
                </button>
              </form>
            </div>
          </Transition>
          <p v-if="accountError" ref="directoryFeedback" class="relay-feedback error-text" tabindex="-1" role="alert">{{ accountError }}</p>
          </template>
        </div>
      </div>
    </section>
  </main>
  <DesktopPicker v-if="desktopClient" :open="pickerOpen || (!active && !loading)"
    :computers="pickerComputers"
    :server-latency="serverLatency" :current="active?.id" :message="desktopPickerMessage"
    @select="switchRemote" @local="returnToLocal" @close="active ? closePicker() : returnToLocal()" />
  <NativeSheet v-else-if="account || binding" :open="pickerOpen || !!binding" :labelledby="binding ? 'binding-title' : 'desktop-picker-title'" panel-class="settings-modal app-settings"
    @keydown.enter="active && !binding && preventRepeatedPickerEnter($event)" @close="closePicker">
    <template v-if="binding">
      <div class="modal-heading"><h2 id="binding-title">绑定「{{ binding && desktopLabel(binding.id, binding.name) }}」</h2><button class="icon-button" type="button" aria-label="取消绑定" @click="closePicker"><Close /></button></div>
      <p class="relay-binding-description">绑定到{{ accountLabel || '你的账号' }}后，手机可以访问这台电脑，账号中的电脑也可以互相访问对话和文件。</p>
      <p class="muted">仅绑定你信任的电脑。之后可在手机的电脑列表中移除，立即撤销双向访问。</p>
      <button class="primary-button relay-primary" type="button" @click="binding && add(binding, true)">确认绑定并允许互访</button>
    </template>
    <template v-else>
      <div class="modal-heading relay-sheet-heading">
        <h2 id="desktop-picker-title">{{ active ? '切换电脑' : '电脑' }}</h2>
        <button class="icon-button" type="button" aria-label="关闭设备列表" @keydown.enter="active && preventRepeatedPickerEnter($event)" @click="closePicker"><Close /></button>
      </div>
      <p v-if="error" ref="pickerFeedback" class="relay-feedback relay-picker-feedback error-text" tabindex="-1" autofocus role="alert">{{ error }}</p>
      <RelayServerLatency class="relay-picker-latency" :sample="serverLatency" />
      <div v-if="deviceRows.length" class="relay-device-list">
        <RelayDeviceRow v-for="{ id, name, paired, online, status } in deviceRows" :key="id"
          :legacy-pairing="paired?.authorization !== 'account'" :access-state="paired && accessState(paired)"
          :name="desktopLabel(id, name)" :paired="!!paired" :online="online" :status="status" :latency="desktopLatency.get(id)" :current="id === active?.id"
          :disabled="pairing || changingAccount || !!removing" :confirm-removal="remove === id" :removing="removing"
          @select="selectDesktop({ id, name }, paired)" @toggle-removal="toggleRemoval(id, $event)" @cancel-removal="cancelRemoval"
          @forget="paired && forget(paired)" @remove-account="removeFromAccount(id)" />
      </div>
      <div class="relay-picker-actions">
        <DesktopApprovalStatus v-if="approval" v-bind="approval" @cancel="cancelWithFeedback" />
        <template v-else>
          <button class="primary-button relay-primary" type="button" :disabled="pairing || changingAccount || !!removing" :aria-busy="pairing"
            @keydown.enter="preventRepeatedPickerEnter" @click="scanOpen = true">
            <Loading v-if="pairing" class="is-spin" aria-hidden="true" /><FullScreen v-else aria-hidden="true" />
            {{ pairing ? '正在连接电脑…' : pairingTarget ? '扫码配对「' + desktopLabel(pairingTarget.id, pairingTarget.name) + '」' : '扫码添加电脑' }}
          </button>
          <details class="relay-link-disclosure">
            <summary>使用连接链接<ArrowDown aria-hidden="true" /></summary>
            <form class="relay-pair-form" @submit.prevent="add()">
              <label for="cloud-pair-link">电脑端复制的连接链接</label>
              <input id="cloud-pair-link" v-model="link" type="password" autocomplete="off" inputmode="url" :readonly="pairing" maxlength="1500" />
              <button class="secondary-button" type="submit" :disabled="pairing || changingAccount || !link.trim()">通过链接连接</button>
            </form>
          </details>
        </template>
      </div>
      <div v-if="active" class="relay-account-row">
        <span class="relay-account-name">{{ accountLabel }}</span>
            <button v-if="legacyLogin" class="text-button" @click="continueMigration">继续迁移此账号</button>
            <a v-else-if="loginConfig" class="text-button" :href="loginConfig.loginOrigin + '/account'">账号管理</a>
        <div class="relay-account-actions">
          <button v-if="passkeysSupported && !hasPasskey" class="text-button" type="button" :disabled="changingAccount || pairing" @click="enrollPasskey">{{ accountAction === 'create' ? '正在创建…' : '创建通行密钥' }}</button>
          <button class="text-button" type="button" :disabled="changingAccount || pairing" @click="signOut">{{ accountAction === 'sign-out' ? '正在退出…' : '退出账号' }}</button>
        </div>
      </div>
      <p v-if="active && passkeyCreated" class="relay-feedback muted" role="status">通行密钥已创建，下次可用设备解锁登录。</p>
      <p v-if="active && passkeyError" class="relay-feedback error-text" role="alert">{{ passkeyError }}</p>
    </template>
  </NativeSheet>
  <QrConnect v-if="scanOpen" relay :login="!account" :target="pairingTarget" @close="closeScan" @pair="add" />
</template>

<style scoped>
.relay-entry {
  padding: max(24px, var(--safe-top)) max(20px, var(--safe-right)) max(24px, var(--safe-bottom)) max(20px, var(--safe-left));
}
.relay-card {
  display: grid; grid-template: 'intro' auto 'actions' auto / minmax(0, 1fr); align-items: start;
  gap: 20px; width: min(100%, 420px);
}
.relay-intro { grid-area: intro; }
.relay-body { grid-area: actions; display: grid; gap: 16px; min-width: 0; }
.relay-brand { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; color: var(--muted); font-size: 13px; font-weight: 600; }
.relay-brand img { flex: none; border-radius: 8px; box-shadow: var(--workspace-shadow); }
.relay-card h1 { margin: 0; font-size: clamp(28px, 7vw, 36px); font-weight: 650; line-height: 1.22; letter-spacing: -.025em; text-wrap: balance; }
.relay-intro > p { margin: 12px 0 0; color: var(--muted); font-size: 15px; line-height: 1.65; overflow-wrap: anywhere; }
.relay-welcome .relay-card { grid-template-areas: 'intro' 'preview' 'actions'; }
.relay-welcome .relay-preview { grid-area: preview; }
.relay-login { display: grid; align-content: start; gap: 8px; }
.relay-login label { margin: 0; }
.relay-primary {
  --signal: var(--action); --signal-ink: var(--action-ink);
  width: 100%; margin-top: 0; min-height: 50px; background: var(--signal); color: var(--signal-ink);
  font-size: 15px; font-weight: 600; overflow-wrap: anywhere;
}
.relay-primary svg, .relay-login button svg { flex: none; }
.relay-login-toggle, .relay-link-disclosure summary {
  display: inline-flex; align-items: center; gap: 7px; justify-self: start; min-height: 44px; padding-block: 0; font-size: 13px;
}
.relay-login-toggle svg, .relay-link-disclosure summary svg { width: 13px; height: 13px; transition: transform 180ms var(--motion-ease); }
.relay-login-toggle[aria-expanded="true"] svg, .relay-link-disclosure[open] summary svg { transform: rotate(180deg); }
.relay-login-alternatives { padding-top: 12px; border-top: 1px solid var(--border); }
.relay-options-enter-active { transition: opacity 170ms ease, transform 220ms var(--motion-ease); }
.relay-options-leave-active { transition: opacity 100ms ease; }
.relay-options-enter-from { opacity: 0; transform: translateY(-4px); }
.relay-options-leave-to { opacity: 0; }
.relay-loading { display: flex; align-items: center; gap: 8px; min-height: 50px; margin: 0; color: var(--muted); font-size: 14px; }

.relay-directory {
  align-items: start;
  padding-block: calc(24px + var(--safe-top)) max(24px, var(--safe-bottom));
}
.relay-directory .relay-card { width: min(100%, 520px); }
.relay-directory .relay-brand { margin-bottom: 22px; }
.relay-body > .text-button { min-height: 44px; }
.relay-directory-heading { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin: 0 0 9px; color: var(--muted); font-size: 12px; }
.relay-directory-heading h2 { margin: 0; color: var(--text); font-size: 14px; font-weight: 600; }
.relay-directory-heading span { flex: none; font-variant-numeric: tabular-nums; }
.relay-directory-empty {
  display: grid; justify-items: start; gap: 8px; padding: 20px; border: 1px solid var(--border);
  border-radius: 17px; background: var(--sidebar);
}
.relay-guide-icons { display: flex; align-items: center; margin: 0 0 6px; color: var(--signal); }
.relay-guide-icons span { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 12px; background: var(--signal-soft); }
.relay-guide-icons svg { width: 22px; height: 22px; }
.relay-guide-icons i { width: 24px; border-top: 1px dashed var(--signal); opacity: .6; }
.relay-directory-empty h2 { margin: 0; color: var(--text); font-size: 18px; font-weight: 600; }
.relay-directory-empty p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.55; }

.relay-binding-description { overflow-wrap: anywhere; }
.relay-sheet-heading { margin-bottom: 10px; }
.relay-picker-latency { margin-bottom: 10px; }
.relay-device-list { overflow: hidden; border: 1px solid var(--border); border-radius: 14px; background: var(--page); }
.relay-device-entry + .relay-device-entry { border-top: 1px solid var(--border); }
.relay-picker-actions { display: grid; gap: 7px; margin-top: 14px; }
.relay-picker-feedback { margin-bottom: 10px; }
.relay-link-disclosure summary { cursor: pointer; list-style: none; color: var(--muted); }
.relay-link-disclosure summary::-webkit-details-marker { display: none; }
.relay-pair-form { display: grid; gap: 8px; padding: 2px 0 8px; }
.relay-pair-form label { margin: 0; color: var(--muted); font-size: 13px; }
.relay-account-row {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0 16px;
  min-height: 48px; padding-top: 5px; border-top: 1px solid var(--border); color: var(--muted); font-size: 13px;
}
.relay-account-row > span { min-width: 0; overflow-wrap: anywhere; }
.relay-account-actions { display: flex; flex-wrap: wrap; gap: 0 14px; }
.relay-account-actions .text-button { flex: none; min-height: 44px; font-size: 13px; }
.relay-feedback { margin: 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
@media (min-width: 760px), (min-width: 620px) and (max-height: 500px) {
  .relay-welcome .relay-card {
    grid-template: 'intro preview' auto 'actions preview' 1fr / minmax(0, .88fr) minmax(0, 1.12fr);
    column-gap: clamp(24px, 5vw, 54px); width: min(100%, 820px);
  }
  .relay-welcome .relay-preview { align-self: center; }
}
@media (max-height: 500px) {
  .relay-directory { padding-block-start: max(14px, var(--safe-top)); }
  .relay-directory .relay-brand { margin-bottom: 12px; }
  .relay-directory .relay-card { gap: 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .relay-login-toggle svg, .relay-link-disclosure summary svg { transition: none; }
  .relay-options-enter-active { transition: opacity 100ms ease; }
  .relay-options-enter-from { transform: none; }
}
</style>
