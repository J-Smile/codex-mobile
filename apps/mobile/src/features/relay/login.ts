export interface LoginConfig { webOrigin: string; loginOrigin: string; githubEnabled: boolean }
const returnKey = 'codex-mobile-login-return';

export async function readLoginConfig(): Promise<LoginConfig | undefined> {
  const response = await fetch('/relay/auth/config', { cache: 'no-store' });
  if (response.status === 404) return;
  if (!response.ok) throw new Error('暂时无法读取登录配置，请刷新重试。');
  return response.json();
}

export function startWebLogin() {
  sessionStorage.setItem(returnKey, location.pathname + location.search + location.hash);
  location.assign('/relay/auth/web');
}

export function restoreLoginDestination() {
  const saved = sessionStorage.getItem(returnKey);
  if (!saved) return;
  sessionStorage.removeItem(returnKey);
  const url = new URL(saved, location.origin);
  if (url.origin === location.origin && url.pathname === '/') history.replaceState(null, '', url.href);
}

export async function approveLogin(id: string) {
  const response = await fetch('/relay/auth/approve/' + encodeURIComponent(id), { method: 'POST', redirect: 'error' });
  if (response.status === 409) throw new Error('此电脑或 GitHub 身份已关联其他账号，请先在原账号中处理。');
  if (response.status === 410) throw new Error('登录请求已过期或取消，请回到发起设备重试。');
  if (!response.ok) throw new Error('无法完成登录，请重新登录后重试。');
  return response.json() as Promise<{ redirect: string | null }>;
}
