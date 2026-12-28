import { onScopeDispose, ref, watch } from 'vue';
import { request, type ApiError } from '../../api';
import { relayAccount, relayDesktop } from '../../transport';

function applicationKey(value: string) {
  const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}

// 与桥接核对的订阅字段一致，忽略过期时间和键的排列顺序。
function sameSubscription(left?: PushSubscriptionJSON, right?: PushSubscriptionJSON) {
  return left?.endpoint === right?.endpoint
    && left?.keys?.p256dh === right?.keys?.p256dh
    && left?.keys?.auth === right?.keys?.auth;
}

export function useNotifications(authenticated: () => boolean, openThread: (threadId: string) => void) {
  const desktop = relayDesktop();
  const account = relayAccount();
  const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const enabled = ref<boolean | undefined>(false);
  const busy = ref(false);
  const error = ref('');
  const notice = ref('');
  const requestedThread = ref('');
  let disposed = false;
  let loginEpoch = 0;
  let cancelActivation: (() => void) | undefined;
  let statusEpoch = 0;
  let knownSubscription: PushSubscriptionJSON | undefined;
  // 开启登记回执丢失后跨隐藏恢复保留待确认订阅，避免复查期间再次登记。
  let pendingOpenSubscription: PushSubscriptionJSON | undefined;
  let statusRequest: { controller: AbortController; pending: Promise<void>; confirmingOpen?: boolean } | undefined;
  function onNotification(event: MessageEvent) {
    if (disposed) return;
    if (event.data?.type !== 'codex-open-thread' || typeof event.data.threadId !== 'string' || !event.data.threadId) return;
    if ((event.data.desktop ?? '') !== desktop || (event.data.account ?? '') !== account) return;
    requestedThread.value = event.data.threadId;
    event.ports?.[0]?.postMessage(true);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', onNotification);
    onScopeDispose(() => navigator.serviceWorker.removeEventListener('message', onNotification));
  }
  // 登录初始化先恢复 URL，再消费通知，避免旧地址覆盖刚收到的目标对话。
  watch([authenticated, requestedThread], ([connected, threadId]) => {
    if (!connected || !threadId) return;
    openThread(threadId);
    requestedThread.value = '';
  }, { flush: 'post' });
  const hint = !window.isSecureContext
    ? '开启通知需要安全连接，请通过 HTTPS 打开此页。'
    : supported
      ? '本机主对话的任务完成或失败时发送系统通知，自动包含新对话；子智能体任务不单独通知。'
      : '当前环境不支持网页推送。若使用 iOS 16.4 或更新版本，请在 Safari 中将此页添加到主屏幕，再从网页 App 开启通知。';

  function isCurrentLogin(epoch: number) {
    return !disposed && epoch === loginEpoch;
  }

  async function registration(create = false) {
    const login = loginEpoch;
    const scope = desktop ? '/relay-push/' + account + '/' + desktop + '/' : undefined;
    let value = await navigator.serviceWorker.getRegistration(scope);
    if (!isCurrentLogin(login)) return;
    if (scope && value?.scope !== new URL(scope, location.origin).href) {
      if (!create) return;
      value = await navigator.serviceWorker.register('/sw.js', { scope });
      if (!isCurrentLogin(login)) return;
    }
    const worker = value?.installing || value?.waiting;
    if (create && !value?.active && worker) {
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          worker.removeEventListener('statechange', check);
          cancelActivation = undefined;
          resolve();
        };
        const check = () => {
          if (worker.state === 'activated' || worker.state === 'redundant') finish();
        };
        const timeout = setTimeout(finish, 5_000);
        cancelActivation = finish;
        worker.addEventListener('statechange', check);
        check();
      });
      if (!isCurrentLogin(login)) return;
    }
    if (!value?.active) throw new Error('网页 App 正在准备通知，请稍后重试。');
    return value;
  }

  // 前后台切换只保留一轮状态核对，切换电脑卸载时取消在途请求。
  function cancelStatus() {
    statusEpoch++;
    if (enabled.value === undefined) busy.value = false;
    statusRequest?.controller.abort();
    statusRequest = undefined;
  }

  function refreshStatus(reset = false, observed?: { manager: PushManager; subscription: PushSubscriptionJSON | undefined }) {
    if (reset) {
      knownSubscription = undefined;
      pendingOpenSubscription = undefined;
      busy.value = false;
      enabled.value = supported && authenticated() ? undefined : false;
      error.value = '';
      notice.value = '';
    }
    if (disposed || !supported || !authenticated() || (typeof document !== 'undefined' && document.hidden)) return;
    if (statusRequest) return statusRequest.pending;
    // 操作回执后已确认订阅消失，前台直接关闭，不再查一次注册和订阅。
    if (observed && !observed.subscription) {
      enabled.value = false;
      return;
    }
    if (enabled.value === undefined) busy.value = true;
    const controller = new AbortController();
    const epoch = statusEpoch;
    const isCurrent = () => !controller.signal.aborted && !disposed && epoch === statusEpoch;
    const requestState = {
      controller,
      pending: Promise.resolve(),
      confirmingOpen: Boolean(pendingOpenSubscription && sameSubscription(pendingOpenSubscription, knownSubscription)),
    };
    const pending = requestState.pending = (async () => {
      try {
        // 手动操作刚发现订阅变化时复用本次读数，电脑回执后仍要复查。
        const manager = observed?.manager ?? (await registration())?.pushManager;
        if (!isCurrent()) return;
        let subscription = observed?.subscription ?? (await manager?.getSubscription())?.toJSON();
        for (let attempt = 0; isCurrent(); attempt++) {
          if (!subscription) {
            pendingOpenSubscription = undefined;
            if (enabled.value === undefined || knownSubscription) error.value = '';
            knownSubscription = undefined;
            enabled.value = false;
            notice.value = '';
            return;
          }
          if (!sameSubscription(knownSubscription, subscription)) {
            if (pendingOpenSubscription && !sameSubscription(pendingOpenSubscription, subscription)) pendingOpenSubscription = undefined;
            knownSubscription = subscription;
            enabled.value = undefined;
            busy.value = true;
            error.value = '';
            notice.value = '';
          }
          if (attempt === 2) {
            error.value = '通知订阅已变化，请重试。';
            return;
          }
          const result = await request<{ enabled: boolean; error: string }>('/api/notifications/status', {
            method: 'POST', body: JSON.stringify({ subscription }), signal: controller.signal,
          }).catch((failure: ApiError) => {
            // 桥接仅对同一地址的密钥不匹配返回此错误，允许用户重新开启。
            const mismatch = failure.status === 400 && failure.message === '通知订阅不匹配，请重新开启。';
            return { enabled: mismatch ? false : enabled.value, error: failure.message };
          });
          if (!isCurrent()) return;
          // 请求期间浏览器可能更新订阅，只给替换后的订阅补查一次。
          const latest = (await manager?.getSubscription())?.toJSON();
          if (!isCurrent()) return;
          if (!sameSubscription(subscription, latest)) {
            subscription = latest;
            continue;
          }
          enabled.value = result.enabled;
          // 回前台补查仍未开启时保留本次登记错误，订阅变化时已清除旧提示。
          error.value = result.error || (pendingOpenSubscription && !result.enabled ? error.value : '');
          if (!result.enabled || result.error) notice.value = '';
          return;
        }
      } catch (failure) {
        if (isCurrent()) {
          error.value = (failure as Error).message;
          notice.value = '';
        }
      } finally {
        if (isCurrent()) {
          busy.value = false;
          if (requestState.confirmingOpen) pendingOpenSubscription = undefined;
          statusRequest = undefined;
        }
      }
    })();
    statusRequest = requestState;
    return pending;
  }

  function reconcileFailure(message: string, expectedEnabled?: boolean) {
    const epoch = statusEpoch;
    const subscription = knownSubscription;
    if (expectedEnabled && subscription) pendingOpenSubscription = subscription;
    const status = refreshStatus();
    if (expectedEnabled && statusRequest) statusRequest.confirmingOpen = true;
    if (status) void status.then(() => {
      if (disposed || !authenticated() || epoch !== statusEpoch || error.value) return;
      if (!sameSubscription(subscription, knownSubscription)) return;
      // 开关回执丢失时以电脑确认的状态为准，测试失败仍保留提示。
      if (enabled.value !== expectedEnabled) error.value = message;
    });
  }

  // 同一页面重新登录时立即作废旧操作，切后台只取消状态查询。
  watch(authenticated, (connected, _previous, onCleanup) => {
    onCleanup(() => cancelActivation?.());
    loginEpoch++;
    // 退出时丢弃尚未消费的旧目标，登录过程中收到的新通知仍在地址恢复后打开。
    if (!connected) requestedThread.value = '';
    cancelStatus();
    refreshStatus(true);
  }, { immediate: true, flush: 'sync' });

  if (typeof document !== 'undefined') {
    const onVisibility = () => {
      // 手动操作会自行处理结果及失败核对，回到前台时避免读到操作前的状态。
      if (document.hidden) cancelStatus();
      else if (!busy.value) refreshStatus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    onScopeDispose(() => document.removeEventListener('visibilitychange', onVisibility));
  }

  onScopeDispose(() => {
    disposed = true;
    busy.value = false;
    cancelStatus();
  });

  function beginAction() {
    if (disposed || !supported || busy.value || !authenticated()) return;
    cancelStatus();
    busy.value = true;
    error.value = '';
    notice.value = '';
    return loginEpoch;
  }

  // 操作期间切回前台不会另查状态，回执只能用于发起操作的那份订阅。
  async function confirmActionSubscription(login: number, manager: PushManager) {
    if (!isCurrentLogin(login)) return false;
    let latest: PushSubscription | null;
    try {
      latest = await manager.getSubscription();
    } catch (failure) {
      // 电脑已确认操作，复查失败时只核对当前订阅，不按操作前的开关重复提交。
      if (isCurrentLogin(login)) {
        refreshStatus(true);
        error.value = (failure as Error).message;
      }
      return false;
    }
    if (!isCurrentLogin(login)) return false;
    const current = latest?.toJSON();
    if (sameSubscription(knownSubscription, current)) return true;
    refreshStatus(true, { manager, subscription: current });
    return false;
  }

  async function toggle() {
    const closing = enabled.value;
    // 开启回执未确认时，连续点击沿用本轮补查，避免重复登记。
    if (statusRequest?.confirmingOpen || pendingOpenSubscription) return;
    if (closing === undefined) {
      if (!busy.value) await refreshStatus();
      return;
    }
    const login = beginAction();
    if (login === undefined) return;
    let subscription: PushSubscription | null = null;
    try {
      // iOS 要求通知授权直接由用户点击触发，不能放到网络请求之后。
      if (!closing) {
        if (await Notification.requestPermission() !== 'granted') {
          throw new Error('通知未获允许。可点击开关重试，也可在浏览器或系统设置中允许通知。若使用 iPhone，请在“设置”中为此网页 App 开启通知。');
        }
        if (!isCurrentLogin(login)) return;
      }
      // 云端专属注册已消失时，关闭操作不重建注册，也不借用根作用域的订阅。
      const worker = await registration(!closing);
      if (!isCurrentLogin(login)) return;
      if (!worker) {
        knownSubscription = undefined;
        enabled.value = false;
        return;
      }
      subscription = await worker.pushManager.getSubscription();
      if (!isCurrentLogin(login)) return;
      const current = subscription?.toJSON();
      if (current && !sameSubscription(knownSubscription, current)) {
        return refreshStatus(true, { manager: worker.pushManager, subscription: current });
      }
      if (closing) {
        if (subscription) {
          await request('/api/notifications/unsubscribe', {
            method: 'POST', body: JSON.stringify({ endpoint: subscription.endpoint }),
          });
          if (!await confirmActionSubscription(login, worker.pushManager)) return;
          // 电脑已停止推送。浏览器未确认移除时，保留原订阅供下次手动开启时比对。
          enabled.value = false;
          const removed = await subscription.unsubscribe();
          if (!isCurrentLogin(login) || !removed) return;
        }
        knownSubscription = undefined;
      } else {
        if (!subscription) {
          knownSubscription = undefined;
          const { publicKey } = await request<{ publicKey: string }>('/api/notifications/key');
          if (!isCurrentLogin(login)) return;
          subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationKey(publicKey) });
          if (!isCurrentLogin(login)) return;
        }
        knownSubscription = current ?? subscription.toJSON();
        await request('/api/notifications/subscribe', { method: 'POST', body: JSON.stringify({ subscription: knownSubscription }) });
        if (!await confirmActionSubscription(login, worker.pushManager)) return;
      }
      if (isCurrentLogin(login)) enabled.value = !closing;
    } catch (failure) {
      if (isCurrentLogin(login)) {
        const message = (failure as Error).message;
        error.value = message;
        if (closing || subscription) reconcileFailure(message, !closing);
      }
    } finally {
      if (isCurrentLogin(login) && enabled.value !== undefined) busy.value = false;
    }
  }

  async function sendTest() {
    if (!enabled.value) return;
    const login = beginAction();
    if (login === undefined) return;
    try {
      const worker = await registration();
      if (!isCurrentLogin(login)) return;
      const subscription = await worker?.pushManager.getSubscription();
      if (!isCurrentLogin(login)) return;
      if (!worker || !subscription) {
        knownSubscription = undefined;
        enabled.value = false;
        error.value = '订阅已失效，请重新开启通知。';
        return;
      }
      const current = subscription.toJSON();
      if (!sameSubscription(knownSubscription, current)) {
        return refreshStatus(true, { manager: worker.pushManager, subscription: current });
      }
      await request('/api/notifications/test', { method: 'POST', body: JSON.stringify({ endpoint: subscription.endpoint }) });
      if (await confirmActionSubscription(login, worker.pushManager)) notice.value = '测试通知已发送。';
    } catch (failure) {
      if (isCurrentLogin(login)) {
        const message = (failure as Error).message;
        error.value = message;
        reconcileFailure(message);
      }
    } finally {
      if (isCurrentLogin(login) && enabled.value !== undefined) busy.value = false;
    }
  }

  return { supported, enabled, busy, error, notice, hint, toggle, sendTest };
}
