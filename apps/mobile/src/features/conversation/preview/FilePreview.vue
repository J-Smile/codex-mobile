<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, useId } from 'vue';
import { Close, Document, Loading } from '@element-plus/icons-vue';
import { request } from '../../../api';
import { mediaUrl } from '../../../relayMedia';
import type { PreviewKind } from './filePreview';

const props = defineProps<{ theme: 'light' | 'dark' }>();
const MarkdownPreview = defineAsyncComponent(() => import('./MarkdownPreview.vue'));
const headingId = useId();
const dialog = ref<HTMLDialogElement>();
const closeButton = ref<HTMLButtonElement>();
const htmlFrame = ref<HTMLIFrameElement>();
const media = ref<HTMLMediaElement | HTMLImageElement>();
type DisplayKind = Exclude<PreviewKind, 'disabled'>;
const selected = ref<{ url: string; title: string; name: string; kind: DisplayKind; line?: number; column?: number }>();
const fileName = computed(() => {
  const name = selected.value?.name || '';
  const dot = name.lastIndexOf('.');
  const split = dot > 0 ? dot : name.length;
  return { stem: name.slice(0, split), extension: name.slice(split), isTitle: name === selected.value?.title };
});
type Preview = { kind: 'html' | 'markdown' | 'text'; text: string } | { kind: 'audio' | 'video' | 'image'; url: string };
const content = shallowRef<Preview>();
const error = ref('');
let controller: AbortController | undefined;
let opener: HTMLButtonElement | undefined;
let focusFrame = 0;

function loadHtml(event: Event) {
  const frame = event.target as HTMLIFrameElement;
  if (frame !== htmlFrame.value || content.value?.kind !== 'html') return;
  if (!selected.value || !sourceAvailable(selected.value)) {
    close();
    return;
  }
  frame.contentWindow?.postMessage({ type: 'codex-html-preview', html: content.value.text }, '*');
}

function sourceAvailable(file: { url: string }) {
  return !!opener?.isConnected && opener.dataset.filePreview === file.url;
}

function mediaFailed(event: Event, message: string) {
  if (event.currentTarget !== media.value) return;
  if (!selected.value || !sourceAvailable(selected.value)) {
    close();
    return;
  }
  if (document.activeElement === media.value) closeButton.value?.focus({ preventScroll: true });
  releaseMedia();
  error.value = message;
}

async function load() {
  const file = selected.value;
  if (!file || controller) return;
  if (!sourceAvailable(file)) {
    close();
    return;
  }
  const pending = new AbortController();
  controller = pending;
  if (error.value) closeButton.value?.focus({ preventScroll: true });
  error.value = '';
  try {
    if (file.kind === 'audio' || file.kind === 'video' || file.kind === 'image') {
      if (!sourceAvailable(file)) {
        close();
        return;
      }
      content.value = { kind: file.kind, url: mediaUrl(file.url) };
      return;
    }
    const text = await request(file.url, { signal: pending.signal }, response => {
      if (controller === pending && !sourceAvailable(file)) close();
      pending.signal.throwIfAborted();
      return response.text();
    });
    if (!pending.signal.aborted && selected.value === file && controller === pending && sourceAvailable(file)) {
      content.value = { kind: file.line ? 'text' : file.kind, text };
      if (file.line) {
        await nextTick();
        if (pending.signal.aborted || selected.value !== file || controller !== pending || !sourceAvailable(file)) {
          if (!pending.signal.aborted && selected.value === file && !sourceAvailable(file)) close();
          return;
        }
        dialog.value?.querySelector('[data-target-line]')?.scrollIntoView({ block: 'center' });
      }
    } else if (!pending.signal.aborted && selected.value === file && !sourceAvailable(file)) {
      close();
    }
  } catch (failure) {
    if (pending.signal.aborted || selected.value !== file || controller !== pending) return;
    if (!sourceAvailable(file)) {
      close();
      return;
    }
    error.value = failure instanceof SyntaxError ? '无法读取预览，请稍后重试。' : (failure as Error).message;
  } finally {
    if (controller === pending) controller = undefined;
  }
}

async function open(url: string, file: { name: string; kind: DisplayKind; line?: number; column?: number }, target: HTMLButtonElement) {
  if (selected.value) return;
  cancelAnimationFrame(focusFrame);
  opener = target;
  target.focus({ preventScroll: true });
  selected.value = { ...file, url, title: target.textContent?.trim() || file.name };
  await nextTick();
  if (!dialog.value) return;
  dialog.value.showModal();
  void load();
}

// 错误提示也会替换媒体节点，须在模板清空引用前释放资源。
function releaseMedia() {
  const current = media.value;
  media.value = undefined;
  current?.removeAttribute('src');
  if (current instanceof HTMLMediaElement) current.load();
}

function close() {
  if (!selected.value) return;
  const target = opener;
  const url = selected.value?.url;
  const previewDialog = dialog.value;
  opener = undefined;
  previewDialog?.close();
  controller?.abort();
  controller = undefined;
  releaseMedia();
  selected.value = undefined;
  content.value = undefined;
  error.value = '';
  if (!target) return;
  focusFrame = requestAnimationFrame(() => {
    focusFrame = 0;
    if (!target.isConnected || target.dataset.filePreview !== url) return;
    // WebKit 有时要等到下一帧才从 iframe 释放焦点。
    if (document.activeElement === document.body || previewDialog?.contains(document.activeElement)) target.focus({ preventScroll: true });
    // 较早的差异可能在预览期间加载完成，把已回焦的文件行挤出审阅面板。
    if (document.activeElement === target) {
      target.closest('dialog[open] .file-diff-heading')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
}

onBeforeUnmount(() => {
  cancelAnimationFrame(focusFrame);
  opener = undefined;
  close();
});
defineExpose({ open });
</script>

<template>
  <Teleport to="body">
    <dialog v-if="selected" ref="dialog" class="file-preview" :aria-labelledby="headingId"
      @cancel.prevent="close" @close="dialog === $event.currentTarget && close()">
      <header class="image-preview-toolbar file-preview-toolbar">
        <span class="file-preview-icon"><Document aria-hidden="true" /></span>
        <div :id="headingId" class="file-preview-heading">
          <h2 v-if="!fileName.isTitle" :title="selected.title">{{ selected.title }}</h2>
          <component :is="fileName.isTitle ? 'h2' : 'p'" class="file-preview-name" :title="selected.name"
            :aria-label="fileName.isTitle ? selected.name : undefined">
            <span>{{ fileName.stem }}</span>{{ fileName.extension }}
          </component>
          <span v-if="selected.line" class="file-preview-location">第 {{ selected.line }} 行{{ selected.column ? '，第 ' + selected.column + ' 列' : '' }}</span>
        </div>
        <button ref="closeButton" type="button" class="icon-button image-preview-close" aria-label="关闭预览" title="关闭预览" autofocus
          @keydown.enter="$event.repeat && $event.preventDefault()" @click="close"><Close /></button>
      </header>
      <iframe v-if="!error && content?.kind === 'html'" ref="htmlFrame" class="file-preview-body" title="HTML 预览" sandbox="allow-scripts" referrerpolicy="no-referrer" src="/preview-sandbox.html" @load="loadHtml" />
      <div v-else-if="!error && content?.kind === 'markdown'" class="file-preview-body file-preview-text"><MarkdownPreview :model-value="content.text" :theme="theme" document-preview preview-theme="github" no-img-zoom-in /></div>
      <pre v-else-if="!error && content?.kind === 'text'" class="file-preview-body file-preview-text"><template v-if="selected.line"><span v-for="(line, index) in content.text.split('\n')" :key="index" class="source-line" :data-target-line="index + 1 === selected.line || undefined"><span class="source-number" aria-hidden="true"></span>{{ line || ' ' }}</span></template><template v-else>{{ content.text }}</template></pre>
      <div v-else-if="!error && content && 'url' in content" class="file-preview-body file-preview-media">
        <video v-if="content.kind === 'video'" ref="media" :src="content.url" controls playsinline preload="metadata" @error="mediaFailed($event, '无法播放此视频。')" />
        <audio v-else-if="content.kind === 'audio'" ref="media" :src="content.url" controls preload="metadata" @error="mediaFailed($event, '无法播放此音频。')" />
        <img v-else ref="media" :src="content.url" :alt="selected.name" @error="mediaFailed($event, '无法显示此图片。')" />
      </div>
      <div v-else class="file-preview-state">
        <p v-if="error" class="error-text" role="alert">{{ error }}</p>
        <button v-if="error" type="button" class="secondary-button" @keydown.enter="$event.repeat && $event.preventDefault()" @click="load">重试</button>
        <p v-else class="muted" role="status"><Loading class="is-spin" />正在加载预览…</p>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
pre.file-preview-text { counter-reset: source-line; }
.source-line { display: block; white-space: pre-wrap; overflow-wrap: anywhere; counter-increment: source-line; }
.source-line[data-target-line] { background: var(--signal-soft); outline: 1px solid var(--signal); }
.source-number::before { content: counter(source-line); }
.source-number { display: inline-block; min-width: 4ch; margin-inline-end: 2ch; text-align: end; color: var(--muted); user-select: none; }
.file-preview { padding: 0 var(--safe-right) var(--safe-bottom-visible) var(--safe-left); }
.file-preview-toolbar { gap: 10px; padding: max(8px, var(--safe-top-visible)) clamp(12px, 4vw, 24px) 8px; background: var(--sidebar); }
.file-preview-icon { display: grid; flex: none; place-items: center; width: 34px; height: 34px; border-radius: 10px; background: var(--signal-soft); color: var(--signal); }
.file-preview-heading {
  flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) fit-content(65%); gap: 3px 6px;
  font-size: 12px; line-height: 1.35; color: var(--muted);
}
.file-preview-heading h2 { grid-column: 1 / -1; margin: 0; font-size: 17px; font-weight: 650; color: var(--text); }
.file-preview-name { display: flex; min-width: 0; margin: 0; white-space: nowrap; }
.file-preview-name span { overflow: hidden; text-overflow: ellipsis; }
.file-preview-location { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.image-preview-close { background: var(--panel); }
.image-preview-close:hover { background: var(--hover); }
.file-preview-text { width: min(100%, 820px); margin-inline: auto; padding: clamp(14px, 5vw, 26px); }
.file-preview-media { background: var(--sidebar); }
.file-preview-state { gap: 14px; justify-content: safe center; }
.file-preview-state p { max-width: 32ch; overflow-wrap: anywhere; }
@media (prefers-reduced-motion: no-preference) {
  .file-preview[open] .file-preview-toolbar { animation: file-preview-ready 200ms ease-out; }
  @keyframes file-preview-ready { from { opacity: .35; } }
}
</style>
