type DesktopHostDestination = 'local' | 'computers' | 'settings' | 'home' | 'usage' | `remote?desktop=${string}`;

// 原生宿主只截获这组导航动作，网页不获得 Tauri 命令或连接凭据。
export function navigateDesktopHost(destination: DesktopHostDestination) {
  const params = new URLSearchParams(location.search);
  if (params.get('workspace') !== 'desktop' || params.get('client') !== 'native') return false;
  location.href = 'codex-mobile://workspace/' + destination;
  return true;
}
