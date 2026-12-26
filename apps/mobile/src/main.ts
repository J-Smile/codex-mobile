import './style.css';
import './desktopWorkspace.css';
import '../../../shared/dopamine.css';
import { request } from './api';
import { accountChangeKey, readAccount } from './features/relay/devices';
import { relayMode } from './transport';

const cloud = relayMode();
const desktopWorkspace = new URLSearchParams(location.search).get('workspace') === 'desktop';
if (desktopWorkspace) document.documentElement.dataset.desktopWorkspace = '';
if (desktopWorkspace && new URLSearchParams(location.search).get('client') === 'native') document.documentElement.dataset.desktopClient = '';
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
const props = cloud ? { initialAccount: initialSession, desktopWorkspace } : { initialSession, desktopWorkspace };
void Promise.all([import('vue'), page])
  .then(([{ createApp }, { default: Page }]) => createApp(Page, props).mount('#app'))
  .catch(() => window.dispatchEvent(new Event('codex-startup-failed')));
