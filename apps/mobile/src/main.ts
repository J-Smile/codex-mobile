import './style.css';
import './desktopWorkspace.css';
import '../../../shared/dopamine.css';
import { request } from './api';
import { accountChangeKey, readAccount } from './features/relay/devices';
import { readLoginConfig, restoreLoginDestination } from './features/relay/login';
import { isNativeDesktop } from './desktopHost';
import { relayMode } from './transport';

const cloud = relayMode();
const native = isNativeDesktop();
const media = matchMedia('(min-width: 768px) and (hover: hover) and (pointer: fine)');
const clean = new URL(location.href);
// 旧直连链接继续识别布局，但所有新入口和地址栏都不再携带布局参数。
const legacyDesktop = !cloud && clean.searchParams.get('workspace') === 'desktop';
clean.searchParams.delete('workspace');
clean.searchParams.delete('client');
if (clean.href !== location.href) history.replaceState(history.state, '', clean.href);
if (native) document.documentElement.dataset.desktopClient = '';
let initialSession: Promise<unknown> | undefined;
if (cloud) {
  window.addEventListener('storage', event => { if (event.key === accountChangeKey) location.reload(); });
  if (window.isSecureContext) initialSession = readAccount();
} else if (!new URLSearchParams(location.hash.slice(1)).get('key')?.trim()) {
  initialSession = request('/api/session');
}
void initialSession?.catch(() => {});

async function start() {
  const [{ createApp, h, ref }, config] = await Promise.all([import('vue'), cloud ? readLoginConfig() : undefined]);
  const portal = config && !native && location.pathname !== '/legacy-login'
    && (location.pathname === '/account' || (location.origin === config.loginOrigin && config.loginOrigin !== config.webOrigin));
  if (!portal && cloud && await initialSession?.catch(() => undefined)) restoreLoginDestination();
  const { default: Page } = portal ? await import('./features/relay/AccountHome.vue')
    : cloud ? await import('./features/relay/RelayHome.vue') : await import('./App.vue');
  const desktop = ref(native || (cloud ? media.matches : legacyDesktop));
  function updateLayout() {
    desktop.value = native || (cloud ? media.matches : legacyDesktop);
    document.documentElement.toggleAttribute('data-desktop-workspace', desktop.value);
  }
  updateLayout();
  media.addEventListener('change', updateLayout);
  createApp({ render: () => h(Page as never, portal ? { config, initialAccount: initialSession }
    : cloud ? { initialAccount: initialSession, desktopWorkspace: desktop.value, loginConfig: config }
    : { initialSession, desktopWorkspace: desktop.value }) }).mount('#app');
}
void start().catch(() => window.dispatchEvent(new Event('codex-startup-failed')));
