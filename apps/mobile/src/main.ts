import './style.css';
import './desktopWorkspace.css';
import '../../../shared/dopamine.css';
import { request } from './api';
import { accountChangeKey, readAccount } from './features/relay/devices';
import { readLoginConfig, restoreLoginDestination } from './features/relay/login';
import { desktopClient } from './desktopHost';
import { relayMode } from './transport';

const cloud = relayMode();
const clean = new URL(location.href);
clean.searchParams.delete('workspace');
clean.searchParams.delete('client');
if (clean.href !== location.href) history.replaceState(history.state, '', clean.href);
if (desktopClient) document.documentElement.dataset.desktopClient = '';
// 页面加载时并行读取当前入口的身份信息，云端配对前不访问桌面 API。
let initialSession: Promise<unknown> | undefined;
if (cloud) {
  window.addEventListener('storage', event => { if (event.key === accountChangeKey) location.reload(); });
  if (window.isSecureContext) initialSession = readAccount();
} else if (!new URLSearchParams(location.hash.slice(1)).get('key')?.trim()) {
  initialSession = request('/api/session');
}
void initialSession?.catch(() => {});

async function start() {
  const [{ createApp, h, ref, onScopeDispose }, config] = await Promise.all([import('vue'), cloud ? readLoginConfig() : undefined]);
  const portal = config && !desktopClient && location.pathname !== '/legacy-login'
    && (location.pathname === '/account' || (location.origin === config.loginOrigin && config.loginOrigin !== config.webOrigin));
  if (portal) {
    // 浏览器复用当前账号页打开授权链接时，只有片段变化。沿用首次进入的账号核对和授权预览。
    window.addEventListener('hashchange', () => {
      const fragment = new URLSearchParams(location.hash.slice(1));
      if (fragment.has('authorize') || fragment.has('error')) location.reload();
    });
  }
  if (!portal && cloud && await initialSession?.catch(() => undefined)) restoreLoginDestination();
  const { default: Page } = portal ? await import('./features/relay/AccountHome.vue')
    : cloud ? await import('./features/relay/RelayHome.vue') : await import('./App.vue');
  createApp({
    setup() {
      // 布局随窗口更新，保留同一份会话、草稿和云端连接。
      const media = matchMedia('(min-width: 1000px)');
      const desktopWorkspace = ref(false);
      function updateLayout() {
        const wide = desktopClient || media.matches;
        desktopWorkspace.value = wide;
        const root = document.documentElement;
        root.toggleAttribute('data-desktop-workspace', wide);
        root.classList.toggle('dark-theme', wide && root.dataset.theme === 'dark');
      }
      updateLayout();
      media.addEventListener('change', updateLayout);
      onScopeDispose(() => media.removeEventListener('change', updateLayout));
      return () => h(Page as never, portal ? { config, initialAccount: initialSession }
        : cloud ? { initialAccount: initialSession, desktopWorkspace: desktopWorkspace.value, loginConfig: config }
        : { initialSession, desktopWorkspace: desktopWorkspace.value });
    },
  }).mount('#app');
}
void start().catch(() => window.dispatchEvent(new Event('codex-startup-failed')));
