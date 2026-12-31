import './style.css';
import './desktopWorkspace.css';
import '../../../shared/dopamine.css';
import { request } from './api';
import { accountChangeKey, readAccount } from './features/relay/devices';
import { relayMode } from './transport';
import { desktopClient } from './desktopHost';

const cloud = relayMode();
if (desktopClient) document.documentElement.dataset.desktopClient = '';
// 页面加载时并行读取当前入口的身份信息，云端配对前不访问桌面 API。
let initialSession: Promise<unknown> | undefined;
if (cloud) {
  window.addEventListener('storage', event => { if (event.key === accountChangeKey) location.reload(); });
  if (window.isSecureContext && navigator.serviceWorker) initialSession = readAccount();
} else if (!new URLSearchParams(location.hash.slice(1)).get('key')?.trim()) {
  initialSession = request('/api/session');
}
void initialSession?.catch(() => {});

const loadCloud = () => import('./features/relay/RelayHome.vue');
const loadLocal = () => import('./App.vue');
const page = cloud ? loadCloud() : loadLocal();
const props = cloud ? { initialAccount: initialSession } : { initialSession };
void Promise.all([import('vue'), page])
  .then(([{ createApp, h, ref, onScopeDispose }, { default: Page }]) => createApp({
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
      return () => h(Page, { ...props, desktopWorkspace: desktopWorkspace.value });
    },
  }).mount('#app'))
  .catch(() => window.dispatchEvent(new Event('codex-startup-failed')));
