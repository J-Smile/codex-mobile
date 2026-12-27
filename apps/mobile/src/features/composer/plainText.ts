function isBlock(node: Node) {
  return node.nodeName === 'DIV' || node.nodeName === 'P';
}

// 原生编辑器混用文本换行和块元素，末尾 BR 只为光标占位。
export function editorText(node: Node): string {
  if (node.nodeType === 3) return node.textContent || '';
  const children = node.childNodes;
  const length = children.length;
  let text = '';
  for (let index = 0; index < length; index++) {
    const child = children[index];
    if (index > 0) {
      const previous = children[index - 1];
      if (previous.nodeName !== 'BR' && (isBlock(previous) || isBlock(child))) text += '\n';
    }
    if (child.nodeName === 'BR') {
      if (index + 1 < length) text += '\n';
    } else {
      text += editorText(child);
    }
  }
  return text;
}
