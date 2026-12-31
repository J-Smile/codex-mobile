type DesktopHostDestination = 'local' | 'computers' | 'settings' | 'home' | 'usage' | `remote?desktop=${string}`;

declare global { interface Window { __CODEX_DESKTOP_HOST__?: boolean } }
export const isNativeDesktop = () => window.__CODEX_DESKTOP_HOST__ === true;

// 原生宿主只截获这组导航动作，网页不获得 Tauri 命令或连接凭据。
export function navigateDesktopHost(destination: DesktopHostDestination) {
  if (!isNativeDesktop()) return false;
  location.href = 'codex-mobile://workspace/' + destination;
  return true;
}
