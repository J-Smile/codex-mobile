<script setup lang="ts">
import { nextTick, onScopeDispose, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue';
import DOMPurify from 'dompurify';
import { webCitationText } from '../itemPresentation';
import { previewFile } from './filePreview';
import { desktopApiPath, relayDesktop } from '../../../transport';
import { mediaUrl } from '../../../relayMedia';
import { conversationLink } from '../links';
import { markdownPreview, markdownPreviewFailed, preloadMarkdownPreview } from './markdownPreview';
import { createMarkdownRenderScheduler } from './markdownRenderThrottle';
import { useTextReveal } from '../useTextReveal';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ modelValue: string; formatLinks?: (text: string) => string; assistant?: boolean; documentPreview?: boolean; streaming?: boolean; live?: boolean; arrive?: boolean; deferred?: boolean }>();
const emit = defineEmits<{ rendered: [] }>();
const preview = shallowRef<ComponentPublicInstance>();
// 只为实际交付的正文转换链接，避免每个流式片段都扫描全文和登记媒体地址。
function format(value: string) {
  return props.formatLinks?.(value) ?? value;
}
const renderedValue = ref(format(props.modelValue));
const renderScheduler = createMarkdownRenderScheduler(props.modelValue, value => { renderedValue.value = format(value); });
watch([() => props.modelValue, () => props.streaming, () => props.live, () => props.deferred], ([value, streaming]) => {
  renderScheduler.update(value, !!props.assistant && !!props.deferred && !!streaming && props.live !== false);
}, { flush: 'sync' });
onScopeDispose(renderScheduler.dispose);
const reveal = props.assistant ? useTextReveal(() => !!props.streaming, () => props.live !== false, () => {
  preview.value?.$el?.querySelectorAll('.stream-text-reveal').forEach((element: HTMLElement) => {
    element.classList.remove('stream-text-reveal');
    element.style.removeProperty('animation-delay');
  });
}, !!props.arrive) : undefined;
if (!markdownPreview.value && !markdownPreviewFailed.value) void preloadMarkdownPreview().catch(() => {});
watch(markdownPreviewFailed, failed => { if (failed) rendered(); });
function reopen() { window.dispatchEvent(new Event('codex-reload-requested')); }
function rendered() { void nextTick(() => emit('rendered')); }

function sanitize(html: string) {
  const content = DOMPurify.sanitize(html, { RETURN_DOM: true, ...(props.documentPreview && {
    FORBID_TAGS: ['style', 'svg', 'math', 'video', 'audio', 'source', 'img'], FORBID_ATTR: ['style', 'href', 'src', 'srcset'],
  }) }) as HTMLElement;
  if (props.assistant && html.includes('\uE200')) {
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest('code, pre')) node.textContent = webCitationText(node.textContent || '');
    }
  }
  if (html.includes('<a ')) {
    for (const link of content.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const href = link.getAttribute('href')!;
      if (previewFile(href)?.kind === 'disabled') {
        link.replaceWith(...link.childNodes);
        continue;
      }
      const desktop = relayDesktop();
      if (desktop && href.startsWith('/?thread=')) {
        link.setAttribute('href', conversationLink(new URL(href, location.href).searchParams.get('thread') || ''));
        continue;
      }
      if (!props.assistant || !href.startsWith('/api/threads/') || !href.endsWith('&preview=file')) {
        if (desktop && desktopApiPath(href)) link.replaceWith(...link.childNodes);
        continue;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'file-preview-link';
      button.dataset.filePreview = href;
      button.setAttribute('aria-haspopup', 'dialog');
      button.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.repeat) event.preventDefault();
      });
      button.append(...link.childNodes);
      link.replaceWith(button);
    }
  }
  for (const image of content.getElementsByTagName('img')) {
    if (relayDesktop()) {
      image.removeAttribute('srcset');
      const src = image.getAttribute('src');
      if (src) image.setAttribute('src', mediaUrl(src));
    }
    image.tabIndex = 0;
    image.setAttribute('role', 'button');
    image.setAttribute('aria-haspopup', 'dialog');
    image.setAttribute('aria-label', image.alt ? '查看大图：' + image.alt : '查看大图');
  }
  if (reveal) {
    const text = content.textContent || '';
    const ranges = reveal(text);
    if (ranges.length) {
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      // 新片段按时间和位置递增，从尾部同步回退范围与文本节点。
      let offset = text.length;
      let index = ranges.length - 1;
      let node = walker.lastChild() as Text | null;
      while (node) {
        offset -= node.length;
        while (index >= 0) {
          const range = ranges[index]!;
          const start = Math.max(0, range.start - offset);
          const end = Math.min(node.length, range.end - offset);
          if (start < end) {
            if (end < node.length) node.splitText(end);
            const part = start ? node.splitText(start) : node;
            const span = document.createElement('span');
            span.className = 'stream-text-reveal';
            span.style.animationDelay = '-' + range.elapsed + 'ms';
            part.replaceWith(span);
            span.append(part);
          }
          if (range.start < offset) break;
          index--;
        }
        if (index < 0) break;
        node = walker.previousNode() as Text | null;
      }
    }
  }
  return content.innerHTML;
}
</script>

<template>
  <component :is="markdownPreview" v-if="markdownPreview" ref="preview" v-bind="$attrs" :model-value="renderedValue" :sanitize="sanitize" @on-html-changed="rendered" />
  <template v-else>
    <div class="markdown-fallback" @vue:updated="rendered">{{ assistant ? webCitationText(renderedValue) : renderedValue }}</div>
    <p v-if="markdownPreviewFailed" class="markdown-retry" role="alert"><span>消息排版未能加载</span><button type="button" @click="reopen">重新打开页面</button></p>
  </template>
</template>

<style scoped>
.markdown-fallback { white-space: pre-wrap; overflow-wrap: anywhere; }
.markdown-retry { display: flex; align-items: center; gap: 12px; margin: 4px 0 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
.markdown-retry button { flex: none; min-height: 44px; padding: 8px 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline; text-underline-offset: 3px; }
</style>
