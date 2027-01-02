<script lang="ts">
// 同一页面的面板共用触屏键盘收起时的视口高度，避免每个隐藏面板都测量布局。
let mountedSheets = 0;
let restingWidth = 0;
let restingHeight = 0;
let previousViewport: { width: number; height: number } | undefined;
let keyboardOrientation: OrientationType | undefined;
const keyboardThreshold = 100;

function rememberViewport() {
  const viewport = window.visualViewport!;
  const width = viewport.width || window.innerWidth;
  const orientation = window.screen.orientation?.type;
  if (width !== restingWidth) {
    // 带键盘旋转时优先沿用上次同宽的高度，避免将浏览器栏占用的空间算成键盘。
    const rotatedHeight = previousViewport?.width === width ? previousViewport.height : restingWidth;
    previousViewport = { width: restingWidth, height: restingHeight };
    restingHeight = keyboardOrientation && keyboardOrientation !== orientation ? rotatedHeight : 0;
    restingWidth = width;
  }
  // 仅 resizes-content 同时压缩布局和可视视口时，旋转后才需要估算高度。
  const height = Math.max(window.innerHeight, document.documentElement.clientHeight, viewport.height);
  restingHeight = Math.max(restingHeight, height);
  keyboardOrientation = restingHeight - height > keyboardThreshold ? orientation : undefined;
}

const panelOpeners = new WeakMap<HTMLElement, { trigger: HTMLElement; parent: HTMLElement | null }>();
</script>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { animateMini, spring, type AnimationPlaybackControls } from 'motion-v';

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{
  open: boolean;
  labelledby: string;
  panelClass?: string;
  dismissible?: boolean;
}>(), { panelClass: '', dismissible: true });
const emit = defineEmits<{ close: []; 'after-close': [] }>();
const dialog = ref<HTMLDialogElement>();
const panel = ref<HTMLElement>();
const shade = ref<HTMLElement>();
const present = ref(false);
const ready = ref(false);
const dragging = ref(false);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let animationTimer: ReturnType<typeof setTimeout> | undefined;
let animations: AnimationPlaybackControls[] = [];
let transition = 0;
let suppressHandleClick = false;
let pressedBackdrop = false;
let drag: {
  id: number; target: HTMLElement; startX: number; startY: number; offset: number; height: number; shadeOpacity: number;
  lastY: number; lastTime: number; velocity: number;
} | undefined;

function clearAnimations(action: 'stop' | 'cancel') {
  transition++;
  clearTimeout(animationTimer);
  for (const animation of animations) animation[action]();
  animations = [];
}

function focusPanel(surface: HTMLElement) {
  const focused = document.activeElement;
  // 控件可能仍在折叠或隐藏的内容中，以实际焦点变化为准。
  for (const selector of ['[autofocus]:not(:disabled)', '.native-sheet-handle:not(:disabled)']) {
    surface.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
    if (document.activeElement !== focused) return;
  }
  surface.closest<HTMLDialogElement>('dialog[open]')?.focus({ preventScroll: true });
}

function restoreFocus() {
  // WebKit 可能把焦点留在 body，原生关闭已恢复焦点或用户另选控件时不再干预。
  const focused = document.activeElement;
  if (focused?.isConnected && focused !== document.body && focused !== dialog.value) return;

  let origin = panel.value && panelOpeners.get(panel.value);
  // 上层也在退出时沿用它的入口，按钮单独失效时仍留在上层面板。
  while (origin?.parent && (origin.parent.inert || !origin.parent.isConnected)) {
    origin = panelOpeners.get(origin.parent);
  }
  if (!origin) return;
  const { trigger, parent } = origin;
  if (trigger.isConnected && !trigger.closest(':disabled, [inert]') && trigger.getClientRects().length) {
    trigger.focus({ preventScroll: true });
  }
  if (!parent || document.activeElement !== focused) return;
  return () => {
    if (props.open || parent.inert || !parent.isConnected || !parent.closest('dialog[open]')) return;
    const active = document.activeElement;
    if (active === focused || active === document.body) focusPanel(parent);
  };
}

function finishClose() {
  if (props.open || !present.value) return;
  clearAnimations('cancel');
  dialog.value?.close();
  present.value = false;
  ready.value = false;
  const fallback = restoreFocus();
  emit('after-close');
  // 嵌套入口失效时，先让调用方在本轮 DOM 更新后聚焦替代项。
  if (fallback) void nextTick(fallback);
}

async function animateSheet(open: boolean, openingShade?: AnimationPlaybackControls) {
  const surface = panel.value, scrim = shade.value;
  if (!surface || !scrim) return;
  if (!openingShade) clearAnimations('stop');
  const version = transition;
  const reduceMotion = reduced.matches;
  let movement: AnimationPlaybackControls;
  if (reduceMotion) {
    surface.style.transform = 'none';
    movement = animateMini(surface, { opacity: [openingShade ? 0 : Number(surface.style.opacity || 1), open ? 1 : 0] },
      { duration: .1, ease: 'easeOut' });
  } else {
    // 首次按自身高度移动，反向或回弹从 Motion 停下的位置接续。
    const away = 'translateY(calc(100% + 24px))';
    const start = openingShade ? away : surface.style.transform || 'none';
    surface.style.opacity = '1';
    movement = animateMini(surface, { transform: [start, open ? 'none' : away] },
      open ? { type: spring, duration: .3, bounce: 0 } : { duration: .2, ease: 'easeIn' });
  }
  const backdrop = openingShade ?? animateMini(scrim, { opacity: [Number(scrim.style.opacity || 1), open ? 1 : 0] },
    { duration: reduceMotion ? .1 : open ? .15 : .2, ease: 'easeOut' });
  animations = [movement, backdrop];
  const finish = () => {
    if (!open) return finishClose();
    clearAnimations('cancel');
    // 抓手接管入场后由最后一次回弹完成聚焦，保留用户已选的控件。
    if (!props.open || !dialog.value?.open) return;
    const focused = document.activeElement;
    if (focused && focused !== dialog.value && focused !== document.body) return;
    focusPanel(surface);
  };
  // 原生动画被取消后 Motion 可能不再通知完成，避免面板停在拖动位置或遮罩拦截操作。
  animationTimer = setTimeout(() => {
    if (open) {
      surface.style.transform = 'none';
      surface.style.opacity = '1';
      scrim.style.opacity = '1';
    }
    finish();
  }, open ? 420 : 320);
  await Promise.all(animations.map(animation => animation.finished));
  if (open) await nextTick();
  if (version !== transition) return;
  animations = [];
  finish();
}

function releasePointer() {
  const previous = drag;
  drag = undefined;
  dragging.value = false;
  if (previous?.target.hasPointerCapture(previous.id)) previous.target.releasePointerCapture(previous.id);
}

function prepareLayout() {
  const viewport = window.visualViewport;
  const keyboardVisible = () => {
    const width = viewport?.width || window.innerWidth;
    const height = Math.max(window.innerHeight, document.documentElement.clientHeight, width === restingWidth ? restingHeight : 0);
    return viewport && height - viewport.height > keyboardThreshold;
  };
  let frame = 0;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let resolve!: () => void;
  const finished = new Promise<void>(done => { resolve = done; });
  const clear = () => {
    clearTimeout(quiet);
    viewport?.removeEventListener('resize', changed);
    viewport?.removeEventListener('scroll', changed);
    window.removeEventListener('resize', changed);
  };
  const finish = () => {
    clear();
    frame = requestAnimationFrame(() => { frame = 0; resolve(); });
  };
  const changed = () => {
    clearTimeout(quiet);
    quiet = setTimeout(finish, keyboardVisible() ? 1000 : 120);
  };
  // showModal moves focus and dismisses the old keyboard. Its resize must finish
  // before the bottom edge becomes the origin of the entry animation.
  if (keyboardVisible()) {
    viewport?.addEventListener('resize', changed);
    viewport?.addEventListener('scroll', changed);
    window.addEventListener('resize', changed);
    changed();
  } else finish();
  return { finished, cancel() { clear(); cancelAnimationFrame(frame); resolve(); } };
}

watch(() => props.open, async (open, _, cleanup) => {
  let cancelled = false;
  let cancelPreparation: (() => void) | undefined;
  cleanup(() => { cancelled = true; cancelPreparation?.(); });
  releasePointer();
  if (open) {
    present.value = true;
    await nextTick();
    if (cancelled || !props.open || !dialog.value || !panel.value) return;
    let openingShade: AnimationPlaybackControls | undefined;
    if (!dialog.value.open) {
      ready.value = false;
      const layout = prepareLayout();
      cancelPreparation = layout.cancel;
      const focused = document.activeElement as HTMLElement | null;
      if (focused) {
        panelOpeners.set(panel.value, { trigger: focused, parent: focused.closest<HTMLElement>('.native-sheet-panel') });
      }
      dialog.value.showModal();
      openingShade = animateMini(shade.value!, { opacity: [0, 1] }, { duration: reduced.matches ? .1 : .15, ease: 'easeOut' });
      animations = [openingShade];
      await layout.finished;
      if (cancelled || !props.open || !dialog.value?.open) return;
    }
    void animateSheet(true, openingShade);
    ready.value = true;
  } else if (dialog.value?.open && ready.value) {
    void animateSheet(false);
  } else if (present.value) finishClose();
}, { immediate: true, flush: 'post' });

function requestClose() {
  if (props.open && props.dismissible) emit('close');
}

function nativeClosed() {
  // A queued close event must not close a sheet that has already reopened.
  if (dialog.value?.open) return;
  if (props.open) emit('close');
}

function beginDrag(event: PointerEvent) {
  if (!props.open || !props.dismissible || !event.isPrimary || event.button !== 0 || !panel.value || !shade.value) return;
  suppressHandleClick = false;
  const target = event.currentTarget as HTMLElement;
  drag = { id: event.pointerId, target, startX: event.clientX, startY: event.clientY, offset: 0, height: 0, shadeOpacity: 1,
    lastY: event.clientY, lastTime: event.timeStamp, velocity: 0 };
  target.setPointerCapture(event.pointerId);
}

function moveDrag(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId || !panel.value || !shade.value) return;
  if (!dragging.value) {
    // 轻点抓手交给 click，真正拖动时才接管动画并测量一次面板。
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) <= 5) return;
    suppressHandleClick = true;
    clearAnimations('stop');
    drag.offset = Math.max(0, new DOMMatrixReadOnly(getComputedStyle(panel.value).transform).m42);
    drag.height = Math.max(1, panel.value.offsetHeight);
    drag.shadeOpacity = Number(shade.value.style.opacity || 1);
    dragging.value = true;
  }
  const elapsed = event.timeStamp - drag.lastTime;
  if (elapsed > 0) drag.velocity = (event.clientY - drag.lastY) / elapsed;
  drag.lastY = event.clientY;
  drag.lastTime = event.timeStamp;
  const distance = Math.max(0, drag.offset + event.clientY - drag.startY);
  panel.value.style.transform = `translate3d(0, ${distance}px, 0)`;
  shade.value.style.opacity = String(Math.max(0, Math.min(1, drag.shadeOpacity - (distance - drag.offset) / drag.height)));
}

function endDrag(event: PointerEvent, cancelled = false) {
  if (!drag || drag.id !== event.pointerId) return;
  // 松手位置可能晚于最后一次移动。原地松手时保留末段速度和停顿时间。
  if (cancelled) suppressHandleClick = true;
  else if (!dragging.value || event.clientY !== drag.lastY) moveDrag(event);
  const { startX, startY, height, velocity, lastTime } = drag;
  const moved = dragging.value;
  releasePointer();
  if (!moved) return;
  const distance = event.clientY - startY;
  const horizontalDistance = Math.abs(event.clientX - startX);
  const threshold = Math.min(160, Math.max(64, height * .22));
  const flick = event.timeStamp - lastTime < 100 && distance > 28 && velocity > .65;
  const dismiss = !cancelled && props.dismissible && distance > horizontalDistance && (distance >= threshold || flick);
  if (dismiss) requestClose();
  else if (props.open) void animateSheet(true);
}

function handleClick(event: MouseEvent) {
  if (!suppressHandleClick || event.detail === 0) requestClose();
  suppressHandleClick = false;
}

function backdropClick() {
  if (pressedBackdrop) requestClose();
  pressedBackdrop = false;
}

onMounted(() => {
  mountedSheets++;
  if (mountedSheets !== 1 || !window.visualViewport || !matchMedia('(any-pointer: coarse)').matches) return;
  rememberViewport();
  window.addEventListener('resize', rememberViewport);
  window.visualViewport.addEventListener('resize', rememberViewport);
});

onBeforeUnmount(() => {
  mountedSheets--;
  if (!mountedSheets) {
    window.removeEventListener('resize', rememberViewport);
    window.visualViewport?.removeEventListener('resize', rememberViewport);
    restingWidth = 0;
    restingHeight = 0;
    previousViewport = undefined;
    keyboardOrientation = undefined;
  }
  releasePointer();
  clearAnimations('cancel');
  dialog.value?.close();
});
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" v-bind="$attrs" class="native-sheet-layer" :class="{ 'sheet-ready': ready }" :aria-labelledby="labelledby" @cancel.prevent="requestClose" @close="nativeClosed">
      <template v-if="present">
        <div ref="shade" class="native-sheet-shade" aria-hidden="true" @pointerdown.self="pressedBackdrop = true" @pointercancel="pressedBackdrop = false" @click.self="backdropClick"></div>
        <section ref="panel" :class="['native-sheet-panel', { dragging }]" :inert="!open">
          <button type="button" class="native-sheet-handle" aria-label="关闭面板" :disabled="!dismissible" @pointerdown="beginDrag" @pointermove="moveDrag" @pointerup="endDrag($event)" @pointercancel="endDrag($event, true)" @lostpointercapture="endDrag($event, true)" @click="handleClick"><span aria-hidden="true"></span></button>
          <div :class="['native-sheet-content', panelClass]"><slot /></div>
        </section>
      </template>
    </dialog>
  </Teleport>
</template>

<style scoped>
.native-sheet-layer { position: fixed; inset: var(--viewport-top, 0px) 0 auto; width: 100%; height: var(--app-height, 100dvh); max-width: none; max-height: none; margin: 0; padding: 0; border: 0; overflow: clip; color: var(--text); background: transparent; }
.native-sheet-layer[open] { display: block; }
.native-sheet-layer:not(.sheet-ready) > .native-sheet-panel { visibility: hidden; }
.native-sheet-layer::backdrop { background: transparent; }
.native-sheet-shade { position: absolute; inset: 0; background: var(--sd-scrim, rgb(12 16 23 / .36)); }
.native-sheet-panel {
  --sheet-inset: clamp(16px, 5vw, 24px);
  position: absolute; inset: auto var(--safe-right) 0 var(--safe-left);
  display: flex; flex-direction: column;
  width: min(var(--sheet-width, 520px), calc(100% - var(--safe-left) - var(--safe-right)));
  max-height: calc(100% - 12px - var(--safe-top-visible)); min-height: 0;
  margin-inline: auto; overflow: hidden;
  border: 1px solid var(--hairline); border-bottom: 0; border-radius: 24px 24px 0 0;
  background: var(--sidebar); box-shadow: var(--sheet-shadow);
}
.native-sheet-content { min-height: 0; width: 100%; max-width: none; max-height: none; overflow-y: auto; overscroll-behavior: contain; border: 0; border-radius: 0; background: transparent; box-shadow: none; -webkit-backdrop-filter: none; backdrop-filter: none; animation: none; }
.native-sheet-content.settings-modal { padding: 0 var(--sheet-inset) max(24px, var(--safe-bottom-visible)); }
.native-sheet-content :deep(.modal-heading) {
  position: sticky; inset-block-start: 0; z-index: 1;
  padding-block: 0 8px; margin-block-end: 8px; border-bottom: 1px solid var(--border);
  background: var(--sidebar);
}
.native-sheet-content :deep(.modal-heading h2) { min-width: 0; font-size: 21px; font-weight: 650; line-height: 1.35; overflow-wrap: anywhere; }
.native-sheet-content :deep(.modal-heading > .icon-button) { background: var(--hover); color: var(--text); outline-offset: -3px; }
.native-sheet-content :deep(.modal-heading > h2) { letter-spacing: -.015em; }
.native-sheet-content :deep(.modal-heading > .icon-button:hover:not(:disabled)) { background: var(--hover); color: var(--text); }
.native-sheet-handle { display: grid; place-items: center; align-self: center; flex: none; width: 88px; height: 44px; min-height: 44px; padding: 0; border: 0; border-radius: 18px; color: var(--muted); background: transparent; touch-action: none; cursor: grab; }
.native-sheet-handle > span { width: 34px; height: 4px; border-radius: 3px; background: currentColor; opacity: .45; }
.native-sheet-handle:focus-visible { outline: 2px solid var(--focus); outline-offset: -4px; }
.native-sheet-handle:disabled { opacity: .4; }
.dragging .native-sheet-handle { cursor: grabbing; }
@media (max-height: 450px) {
  .native-sheet-content :deep(.modal-heading) { position: static; }
  .native-sheet-content.settings-modal { padding-bottom: max(16px, var(--safe-bottom-visible)); }
}
</style>
