export function menuKeys(event: KeyboardEvent) {
  const menu = event.currentTarget as HTMLElement;
  if (event.key === 'Enter' && event.repeat) {
    // 打开菜单的回车还没松开时，焦点已移到首个可用操作。
    const item = event.target as HTMLElement;
    if (item.parentElement === menu && item.tagName === 'BUTTON') event.preventDefault();
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  if (!buttons.length) return;
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const target = event.key === 'Home' || index < 0 && event.key === 'ArrowDown' ? 0
    : event.key === 'End' || index < 0 && event.key === 'ArrowUp' ? buttons.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[target]?.focus();
  event.preventDefault();
}
