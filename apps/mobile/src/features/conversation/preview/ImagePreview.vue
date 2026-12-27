<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue';
import { Close, Loading, ZoomIn, ZoomOut } from '@element-plus/icons-vue';
import { constrainImage, MAX_IMAGE_SCALE, zoomImage, type ImagePoint, type ImageTransform } from './imageZoom';
import type { ImageNote, UploadedImage } from '../../composer/useImageAttachments';

const props = defineProps<{ images?: UploadedImage[] }>();
const selected = ref<{ src: string; alt: string; opener: HTMLImageElement; draft?: UploadedImage } | null>(null);
const activeNote = ref(0);
const gallery = ref<HTMLElement>();
const dialog = ref<HTMLDialogElement>();
const stage = ref<HTMLElement>();
const image = ref<HTMLImageElement>();
const status = ref<'loading' | 'ready' | 'error'>('loading');
const transform = ref<ImageTransform>({ scale: 1, x: 0, y: 0 });
const pointers = new Map<number, ImagePoint>();
let observer: ResizeObserver | undefined;
let resizeFrame = 0;

async function openImage(event: MouseEvent | KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof HTMLImageElement) || target.getAttribute('role') !== 'button' || selected.value) return;
  event.preventDefault();
  if ('key' in event && event.key === 'Enter' && event.repeat) return;
  target.focus({ preventScroll: true });
  status.value = 'loading';
  reset();
  activeNote.value = 0;
  const draft = props.images?.find(entry => entry.id === target.dataset.imageId);
  selected.value = { src: target.currentSrc || target.src, alt: target.alt || '图片', opener: target, draft };
  await nextTick();
  dialog.value?.showModal();
  if (stage.value) {
    observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(constrain);
    });
    observer.observe(stage.value);
  }
}

function updateImageStatus(event: Event) {
  if (!selected.value || event.currentTarget !== image.value) return;
  status.value = event.type === 'load' ? 'ready' : 'error';
}

function onImageKey(event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') void openImage(event);
}

function release() {
  if (!selected.value) return;
  selected.value = null;
  dialog.value?.close();
  cancelAnimationFrame(resizeFrame);
  observer?.disconnect();
  observer = undefined;
  pointers.clear();
  image.value?.removeAttribute('src');
}

function close() {
  const current = selected.value;
  release();
  if (!current) return;
  const focused = document.activeElement;
  const { opener, draft } = current;
  if (focused !== opener && focused !== document.body && !dialog.value?.contains(focused)) return;
  if (draft) {
    // 上传后按草稿的新 ID 定位，兼容缩略图在原位更新或重建。
    gallery.value?.querySelector<HTMLImageElement>(`img[data-image-id="${CSS.escape(draft.id)}"]`)?.focus({ preventScroll: true });
  } else if (focused !== opener && opener.isConnected && (opener.currentSrc || opener.src) === current.src) {
    // 正文图片按序号复用节点，回焦前确认仍是打开时的图片。
    opener.focus({ preventScroll: true });
  }
}

function reset() {
  transform.value = { scale: 1, x: 0, y: 0 };
}

function showNote(note: ImageNote, index: number) {
  if (!image.value || !stage.value) return;
  activeNote.value = index;
  const scale = transform.value.scale;
  const size = { width: image.value.offsetWidth, height: image.value.offsetHeight };
  const x = (.5 - note.x / 100) * size.width * scale;
  const y = (.5 - note.y / 100) * size.height * scale;
  transform.value = constrainImage({ scale, x, y }, size,
    { width: stage.value.clientWidth, height: stage.value.clientHeight });
}

function constrain() {
  if (!image.value || !stage.value) return;
  const current = transform.value;
  // 居中位置始终在允许范围内，画布尺寸改变后也一样。
  if (current.x === 0 && current.y === 0) return;
  transform.value = constrainImage(current,
    { width: image.value.offsetWidth, height: image.value.offsetHeight },
    { width: stage.value.clientWidth, height: stage.value.clientHeight });
}

function zoom(scale: number, from?: ImagePoint, to?: ImagePoint) {
  if (status.value !== 'ready') return;
  transform.value = zoomImage(transform.value, scale, from, to);
  constrain();
}

function relativePoint(point: ImagePoint, bounds = stage.value!.getBoundingClientRect()): ImagePoint {
  return { x: point.x - bounds.left - bounds.width / 2, y: point.y - bounds.top - bounds.height / 2 };
}

function pointerDown(event: PointerEvent) {
  if (status.value !== 'ready' || (event.pointerType === 'mouse' && event.button !== 0)) return;
  stage.value!.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
}

function pointerMove(event: PointerEvent) {
  const previous = pointers.get(event.pointerId);
  if (!previous) return;
  const point = { x: event.clientX, y: event.clientY };
  if (pointers.size === 1) {
    // 原始比例下只更新触点，第二指加入时仍从当前位置开始缩放。
    pointers.set(event.pointerId, point);
    if (transform.value.scale === 1) return;
    transform.value.x += point.x - previous.x;
    transform.value.y += point.y - previous.y;
    constrain();
    return;
  }
  const before = [...pointers.values()];
  pointers.set(event.pointerId, point);
  const after = [...pointers.values()];
  const bounds = stage.value!.getBoundingClientRect();
  const center = (points: ImagePoint[]) => relativePoint({ x: (points[0]!.x + points[1]!.x) / 2, y: (points[0]!.y + points[1]!.y) / 2 }, bounds);
  const distance = (points: ImagePoint[]) => Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y);
  zoom(transform.value.scale * distance(after) / Math.max(1, distance(before)), center(before), center(after));
}

function pointerEnd(event: PointerEvent) {
  pointers.delete(event.pointerId);
}

function wheel(event: WheelEvent) {
  const { deltaY } = event;
  if (status.value !== 'ready' || deltaY === 0) return;
  const scale = transform.value.scale;
  if ((deltaY > 0 && scale <= 1) || (deltaY < 0 && scale >= MAX_IMAGE_SCALE)) return;
  zoom(scale * Math.exp(-deltaY * 0.002), relativePoint({ x: event.clientX, y: event.clientY }));
}

function keepZoomFocus(event: FocusEvent) {
  if (!event.relatedTarget && event.target instanceof HTMLButtonElement && event.target.disabled) {
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
  }
}

function panWithKeyboard(event: KeyboardEvent) {
  if (status.value !== 'ready' || transform.value.scale <= 1 || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key) {
    case 'ArrowLeft': transform.value.x += 64; break;
    case 'ArrowRight': transform.value.x -= 64; break;
    case 'ArrowUp': transform.value.y += 64; break;
    case 'ArrowDown': transform.value.y -= 64; break;
    default: return;
  }
  event.preventDefault();
  constrain();
}

onBeforeUnmount(release);
</script>

<template>
  <div ref="gallery" @click="openImage" @keydown="onImageKey">
    <slot />
    <Teleport to="body">
      <dialog v-if="selected" ref="dialog" class="image-preview" role="dialog" aria-label="图片预览"
        @cancel.prevent="close" @close="dialog === $event.currentTarget && close()" @keydown="panWithKeyboard">
        <header class="image-preview-toolbar">
          <div class="image-preview-controls" role="group" aria-label="缩放图片" tabindex="-1" @focusout="keepZoomFocus">
            <button type="button" class="icon-button" aria-label="缩小图片" :disabled="status !== 'ready' || transform.scale <= 1" @click="zoom(transform.scale / 1.5)"><ZoomOut /></button>
            <output class="image-preview-scale" aria-label="缩放比例">{{ Math.round(transform.scale * 100) }}%</output>
            <button type="button" class="icon-button" aria-label="放大图片" :disabled="status !== 'ready' || transform.scale >= MAX_IMAGE_SCALE" @click="zoom(transform.scale * 1.5)"><ZoomIn /></button>
            <button type="button" class="text-button image-preview-reset" :disabled="status !== 'ready' || transform.scale === 1" @click="reset">还原</button>
          </div>
          <button type="button" class="icon-button image-preview-close" aria-label="关闭图片预览" autofocus
            @keydown.enter="$event.repeat && $event.preventDefault()" @click="close"><Close /></button>
        </header>
        <div ref="stage" class="image-preview-stage" :class="{ 'image-preview-zoomed': transform.scale > 1 }"
          @pointerdown.prevent="pointerDown" @pointermove="pointerMove" @pointerup="pointerEnd" @pointercancel="pointerEnd" @lostpointercapture="pointerEnd"
          @wheel.prevent="wheel" @dblclick.prevent="zoom(transform.scale > 1 ? 1 : 2)">
          <div class="image-preview-content" :style="{ visibility: status === 'ready' ? 'visible' : 'hidden', transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }">
            <img ref="image" :src="selected.src" :alt="selected.alt" draggable="false" @load="updateImageStatus" @error="updateImageStatus" />
            <span v-for="(note, i) in selected.draft?.notes" :key="i" class="image-marker" aria-hidden="true" :class="{ current: activeNote === i, reverse: note.x > 50 }"
              :data-number="i + 1" :style="{ left: note.x + '%', top: note.y + '%', transform: 'translate(-50%, -50%) scale(' + 1 / transform.scale + ')' }" />
          </div>
          <div v-if="status === 'loading'" class="image-preview-status" role="status"><Loading class="is-spin" />正在加载图片…</div>
          <p v-else-if="status === 'error'" class="image-preview-status error-text" role="alert">图片加载失败，请关闭后重试。</p>
        </div>
        <div v-if="status === 'ready' && selected.draft?.notes?.length" class="image-preview-notes" role="group" aria-label="图片标注">
          <button v-for="(note, i) in selected.draft?.notes" :key="i" type="button" :aria-pressed="activeNote === i" @click="showNote(note, i)">
            <span>{{ i + 1 }}</span>{{ note.text }}
          </button>
        </div>
        <p v-else class="image-preview-hint" :style="{ visibility: status === 'ready' ? 'visible' : 'hidden' }">双指缩放，拖动查看</p>
      </dialog>
    </Teleport>
  </div>
</template>

<style scoped>
.image-preview-toolbar {
  gap: 8px;
  padding: max(8px, var(--safe-top-visible)) max(clamp(12px, 4vw, 24px), var(--safe-right)) 8px max(clamp(12px, 4vw, 24px), var(--safe-left));
  background: var(--sidebar);
}
.image-preview-controls { display: flex; align-items: center; border-radius: 22px; background: var(--panel); }
.image-preview-controls:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.image-preview-controls button:hover:not(:disabled), .image-preview-close:hover { background: var(--hover); }
.image-preview-scale { min-width: 46px; font-weight: 600; color: var(--signal); }
.image-preview-reset { border-radius: 22px; }
.image-preview-reset:not(:disabled) { color: var(--signal); }
.image-preview-close { background: var(--panel); }
.image-preview { background: var(--sidebar); }
.image-preview-stage { margin-inline: var(--safe-left) var(--safe-right); container-type: size; }
.image-preview-content { position: relative; }
.image-preview-content img { display: block; max-width: calc(100cqw - 32px); max-height: calc(100cqh - 32px); -webkit-user-drag: none; }
.image-preview-notes {
  flex: none; max-height: 28dvh; overflow: auto; overscroll-behavior: contain; background: var(--page);
  padding: 10px max(16px, var(--safe-right)) max(14px, var(--safe-bottom-visible)) max(16px, var(--safe-left));
  border-top: 1px solid var(--border);
}
.image-preview-notes button {
  display: flex; align-items: baseline; gap: 12px; width: 100%; max-width: 720px; margin: auto;
  padding: 12px; min-height: 48px; border: 0; border-radius: 14px; background: transparent;
  color: var(--muted); text-align: start; font-size: 15px; line-height: 1.5; overflow-wrap: anywhere;
}
.image-preview-notes span { flex: none; min-width: 22px; line-height: 22px; background: var(--panel); color: var(--muted); border-radius: 50%; font-size: 12px; font-weight: 600; text-align: center; }
.image-preview-notes button[aria-pressed=true] { color: var(--text); background: var(--sidebar); }
.image-preview-notes button[aria-pressed=true] span { background: #175cd3; color: white; }
.image-preview-notes button:active { background: var(--hover); }
.image-preview-status { padding: 10px 14px; border-radius: 12px; background: var(--page); text-align: center; overflow-wrap: anywhere; }
.image-preview-status.error-text { color: var(--error); }
.image-preview-hint { padding: 10px max(16px, var(--safe-right)) max(12px, var(--safe-bottom-visible)) max(16px, var(--safe-left)); border-top: 1px solid var(--border); }
@media (max-height: 450px) { .image-preview-hint { padding-top: 6px; padding-bottom: max(6px, var(--safe-bottom-visible)); } }
@media (prefers-reduced-motion: no-preference) {
  .image-preview[open] .image-preview-toolbar { animation: image-preview-ready 200ms ease-out; }
  @keyframes image-preview-ready { from { opacity: .35; } }
}
</style>
