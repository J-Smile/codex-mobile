<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { editorText } from './plainText';

const props = defineProps<{ modelValue: string; placeholder?: string; multiline?: boolean }>();
const emit = defineEmits<{
  'update:modelValue': [value: string, event: InputEvent];
  paste: [event: ClipboardEvent];
}>();
const element = ref<HTMLDivElement>();
const empty = ref(!props.modelValue);
let composing = false;

function text() {
  const field = element.value;
  if (!field) return '';
  const value = (field.firstElementChild ? editorText(field) : field.textContent || '').replace(/\r\n?/g, '\n');
  return props.multiline ? value : value.replace(/\n/g, ' ');
}

function sync() {
  empty.value = !props.modelValue;
  const field = element.value;
  if (!field || composing || text() === props.modelValue) return;
  field.textContent = props.modelValue;
  // 末尾空行另放光标占位，让全选覆盖最后一个真实换行。editorText 会忽略末尾的 BR。
  if (props.multiline && props.modelValue.endsWith('\n')) field.append(field.ownerDocument.createElement('br'));
}

function onInput(event: Event) {
  const value = text();
  empty.value = !value;
  if (composing || (event as InputEvent).isComposing) return;
  emit('update:modelValue', value, event as InputEvent);
}

function onCompositionEnd(event: CompositionEvent) {
  composing = false;
  onInput(event);
}

function onPaste(event: ClipboardEvent) {
  emit('paste', event);
  if (event.defaultPrevented || props.multiline) return;
  const value = event.clipboardData?.getData('text/plain');
  if (value?.includes('\n') || value?.includes('\r')) {
    event.preventDefault();
    // Preserve the browser's selection and undo stack when flattening a search paste.
    document.execCommand('insertText', false, value.replace(/\r\n?|\n/g, ' '));
  }
}

function onKeydown(event: KeyboardEvent) {
  if (!props.multiline && event.key === 'Enter' && !event.isComposing && !composing) {
    event.preventDefault();
    element.value?.blur();
  }
}

function onBeforeInput(event: InputEvent) {
  if (!props.multiline && !event.isComposing && (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak')) {
    event.preventDefault();
    element.value?.blur();
  }
}

function selectionStart(textLength?: number) {
  const field = element.value;
  const selection = window.getSelection();
  const node = selection?.focusNode;
  if (!field || !selection?.rangeCount || !node || !field.contains(node)) return textLength ?? text().length;
  const offset = selection.focusOffset;
  if (node instanceof Text && node === field.firstChild && !node.nextSibling) {
    // Text 偏移和字符串长度都按 UTF-16 计，只有完整落在光标前的 CRLF 会缩短前缀。
    if (offset < 2 || node.data.lastIndexOf('\r\n', offset - 2) < 0) return offset;
  }
  const range = document.createRange();
  range.selectNodeContents(field);
  range.setEnd(node, offset);
  // 只有包含原生块或换行占位时，才需要复制节点并还原光标前的换行。
  const prefix = field.firstElementChild ? editorText(range.cloneContents()) : range.toString();
  return prefix.replace(/\r\n?/g, '\n').length;
}

function setCaret(offset: number) {
  const field = element.value;
  if (!field || field.ownerDocument.activeElement !== field) return;
  sync();
  const node = field.firstChild;
  if (node instanceof Text) field.ownerDocument.getSelection()?.collapse(node, Math.min(offset, node.length));
}

function isEditing() {
  const field = element.value;
  return !!field && (composing || field.ownerDocument.activeElement === field);
}

function captureFocus() {
  const field = element.value;
  if (!field || !isEditing()) return;
  const selection = field.ownerDocument.getSelection();
  const range = selection?.rangeCount && field.contains(selection.getRangeAt(0).commonAncestorContainer)
    ? selection.getRangeAt(0).cloneRange() : undefined;
  const backward = range && selection && (selection.anchorNode !== range.startContainer || selection.anchorOffset !== range.startOffset);
  return () => {
    if (!field.isConnected || element.value !== field || field.ownerDocument.activeElement === field) return;
    field.focus({ preventScroll: true });
    if (!range || !selection || !field.contains(range.commonAncestorContainer)) return;
    if (backward) selection.setBaseAndExtent(range.endContainer, range.endOffset, range.startContainer, range.startOffset);
    else { selection.removeAllRanges(); selection.addRange(range); }
  };
}

watch(() => props.modelValue, sync, { flush: 'post' });
onMounted(sync);
defineExpose({ element, selectionStart, setCaret, isEditing, captureFocus, sync, focus: (options?: FocusOptions) => element.value?.focus(options), blur: () => element.value?.blur() });
</script>

<template>
  <div ref="element" class="plain-text-input" contenteditable="plaintext-only" role="textbox" :aria-multiline="!!multiline" :aria-placeholder="placeholder" :data-placeholder="placeholder" :data-empty="empty" :enterkeyhint="multiline ? 'enter' : 'search'" spellcheck="true" @beforeinput="onBeforeInput" @input="onInput" @compositionstart="composing = true" @compositionend="onCompositionEnd" @paste="onPaste" @keydown="onKeydown"></div>
</template>

<style scoped>
.plain-text-input { position: relative; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; -webkit-user-select: text; user-select: text; caret-color: var(--text); }
.plain-text-input[data-empty="true"]::before { content: attr(data-placeholder); position: absolute; color: var(--muted); pointer-events: none; }
</style>
