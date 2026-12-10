import './style.css';
import './desktopWorkspace.css';
import '../../../shared/dopamine.css';
import { request } from './api';
import { relayMode } from './transport';

const cloud = relayMode();
const desktopWorkspace = new URLSearchParams(location.search).get('workspace') === 'desktop';
if (desktopWorkspace) document.documentElement.dataset.desktopWorkspace = '';
if (desktopWorkspace && new URLSearchParams(location.search).get('client') === 'native') document.documentElement.dataset.desktopClient = '';
const initialSession = cloud || new URLSearchParams(location.hash.slice(1)).get('key')?.trim()
  ? undefined : request('/api/session');
// 页面下载期间的 401 也交给 App 处理，避免在接管前产生未处理的拒绝。
void initialSession?.catch(() => {});

const loadCloud = () => import('./features/relay/RelayHome.vue');
const loadLocal = () => import('./App.vue');
const page = cloud ? loadCloud() : loadLocal();
const runtime = import('vue').then(({ createApp }) => createApp);
void Promise.all([runtime, page])
  .then(([createApp, { default: Page }]) => createApp(Page, { initialSession, desktopWorkspace }).mount('#app'))
  .catch(() => window.dispatchEvent(new Event('codex-startup-failed')));
