export async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // 局域网 HTTP 页面不能使用 Clipboard API，保留手机上的复制操作。
  const previous = document.activeElement as HTMLElement | null;
  const input = document.createElement('textarea');
  input.value = text;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  // 原生弹窗外的元素无法聚焦，临时选区要留在当前弹窗内。
  const host = previous?.closest('dialog[open]') ?? document.body;
  host.append(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    if (!document.execCommand('copy')) throw new Error('复制失败，请长按链接文本复制。');
  } finally {
    input.remove();
    previous?.focus({ preventScroll: true });
  }
}
