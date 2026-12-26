// 对话操作的 role="menu" 在内容区，实际滚动边界与另外三个菜单一样由 .composer-menu 提供。
export function focusedMenuItemVisible(button) {
  const rect = button.getBoundingClientRect();
  const bounds = button.closest('.composer-menu').getBoundingClientRect();
  return button === document.activeElement
    && rect.top >= Math.max(0, bounds.top) - 1 && rect.bottom <= Math.min(innerHeight, bounds.bottom) + 1
    && rect.left >= Math.max(0, bounds.left) - 1 && rect.right <= Math.min(innerWidth, bounds.right) + 1
    && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
}
