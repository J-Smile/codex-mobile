// 旧测试地址只用作夹具输入，模拟 Tauri 在文档启动前注入宿主标识。
export async function emulateDesktopHost(page) {
  await page.addInitScript(() => {
    if (new URLSearchParams(location.search).get('client') === 'native') sessionStorage.setItem('fixture-native-workspace', '1');
    if (sessionStorage.getItem('fixture-native-workspace')) Object.defineProperty(window, '__CODEX_DESKTOP_HOST__', { value: true });
  });
}
