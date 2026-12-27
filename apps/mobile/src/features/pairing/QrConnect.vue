<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type QrScanner from 'qr-scanner';
import { Camera, Close, Loading, Picture, Refresh } from '@element-plus/icons-vue';
import { parseConnectionKey } from './connectionLink';
import { accountChangeKey, readPairingInvitation, type PairingInvitation, type PairingTarget } from '../relay/devices';

const props = defineProps<{ relay?: boolean; login?: boolean; target?: PairingTarget }>();
const emit = defineEmits<{ close: []; connect: [key: string]; pair: [invitation: PairingInvitation] }>();
const dialog = ref<HTMLDialogElement>();
const video = ref<HTMLVideoElement>();
const imageInput = ref<HTMLInputElement>();
const cameraIssue = ref('');
const scanIssue = ref('');
const starting = ref(false);
const cameraReady = ref(false);
const readingImage = ref(false);
const canUseCamera = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
const pauseHint = canUseCamera ? '扫描已暂停，点击重试继续。' : '扫描已暂停，请重新从相册选择二维码图片。';
const scannerLoadIssue = '扫码功能加载失败，请稍后再试。';
const scanSession = ref(0);
let decoding = false;
let scanner: QrScanner | undefined;
let disposed = false;

function isCurrent(session: number) {
  return !disposed && session === scanSession.value;
}

async function decoded(value: string, session: number) {
  if (!isCurrent(session) || decoding) return;
  decoding = true;
  try {
    const credential = props.relay ? await readPairingInvitation(value, props.target) : parseConnectionKey(value);
    if (!isCurrent(session)) return;
    scanIssue.value = '';
    releaseResources();
    if (typeof credential === 'string') emit('connect', credential);
    else emit('pair', credential);
  } catch (failure) {
    if (isCurrent(session)) scanIssue.value = (failure as Error).message;
  } finally {
    if (isCurrent(session)) decoding = false;
  }
}

async function loadScanner() {
  const module = await import('qr-scanner').catch(() => undefined);
  return module?.default;
}

async function startCamera() {
  if (starting.value || readingImage.value || disposed) return;
  if (!canUseCamera) {
    pauseCamera(window.isSecureContext ? '当前浏览器无法使用相机。' : '网页需要 HTTPS 地址才能打开相机。');
    return;
  }
  if (document.hidden) return pauseCamera();
  const session = scanSession.value;
  starting.value = true;
  cameraIssue.value = '';
  scanIssue.value = '';
  try {
    const Scanner = await loadScanner();
    if (!isCurrent(session) || !video.value) return;
    if (!Scanner) return pauseCamera(scannerLoadIssue);
    scanner = new Scanner(video.value, (result) => {
      void decoded(result.data, session);
    }, {
      preferredCamera: 'environment', maxScansPerSecond: 5, returnDetailedScanResult: true,
    });
    await scanner.start();
    if (!isCurrent(session)) return;
    if (document.hidden) pauseCamera();
    else cameraReady.value = true;
  } catch {
    if (isCurrent(session)) pauseCamera('相机暂时不可用，请检查网页的相机权限。');
  } finally {
    if (isCurrent(session)) starting.value = false;
  }
}

function onCameraEnded(event: Event) {
  if (!scanner || event.currentTarget !== video.value) return;
  scanIssue.value = '';
  pauseCamera();
}

function chooseImage() {
  // 系统选图窗打开期间，先前的扫码结果也不能触发连接。
  if (starting.value || cameraReady.value) pauseCamera();
  imageInput.value?.click();
}

async function onImageSelection(event: Event) {
  if (disposed) return;
  const input = event.target as HTMLInputElement;
  const file = event.type === 'cancel' ? undefined : input.files?.[0];
  input.value = '';
  if (!file) {
    pauseCamera();
    return;
  }
  if (readingImage.value) return;
  scanIssue.value = '';
  pauseCamera('');
  readingImage.value = true;
  const session = scanSession.value;
  try {
    const Scanner = await loadScanner();
    if (!isCurrent(session)) return;
    if (!Scanner) {
      scanIssue.value = scannerLoadIssue;
      return;
    }
    const result = await Scanner.scanImage(file, { returnDetailedScanResult: true });
    await decoded(result.data, session);
  } catch { if (isCurrent(session)) scanIssue.value = '未识别到连接二维码，请选择完整、清晰的二维码图片。'; }
  finally { if (isCurrent(session)) readingImage.value = false; }
}

function pauseCamera(message = cameraIssue.value || pauseHint) {
  // 旧帧和邀请校验可能晚到，扫码库也会延后清理旧 video 上的流。
  scanSession.value++;
  decoding = false;
  readingImage.value = false;
  starting.value = false;
  cameraReady.value = false;
  cameraIssue.value = message;
  if (scanner) {
    void scanner.pause(true);
    scanner.destroy();
    scanner = undefined;
    // qr-scanner 在 play() 失败后标记为未启动，暂停和销毁都会跳过已经绑定的流。
    const preview = video.value;
    if (preview?.srcObject && 'getTracks' in preview.srcObject) {
      for (const track of preview.srcObject.getTracks()) track.stop();
      preview.srcObject = null;
    }
  }
}

function releaseResources() {
  if (disposed) return;
  disposed = true;
  pauseCamera('');
  if (dialog.value?.open) dialog.value.close();
  document.removeEventListener('visibilitychange', onVisibility);
  if (props.relay) window.removeEventListener('storage', onAccountChange);
}

function close() {
  if (disposed) return;
  releaseResources();
  emit('close');
}

function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}

function onVisibility() {
  if (document.hidden && (cameraReady.value || starting.value || readingImage.value)) pauseCamera();
}

function onAccountChange(event: StorageEvent) {
  // 其他标签页更换账号后，页面重载前也不能提交旧邀请。
  if (event.key === accountChangeKey) close();
}

watch([() => props.login, () => props.target?.id], close);

onMounted(() => {
  dialog.value?.showModal();
  void startCamera();
  document.addEventListener('visibilitychange', onVisibility);
  if (props.relay) window.addEventListener('storage', onAccountChange);
});
onBeforeUnmount(releaseResources);
</script>

<template>
  <dialog ref="dialog" class="scanner-backdrop" aria-labelledby="scan-title" aria-describedby="scan-description"
    @click.self="close" @cancel.self.prevent="close" @close="close">
    <section class="scanner-sheet">
      <div class="modal-heading scanner-heading">
        <h2 id="scan-title">{{ login ? '扫码登录' : '扫码连接' }}</h2>
        <button class="icon-button scanner-close" type="button" aria-label="关闭扫码" autofocus
          @keydown.enter="preventRepeatedEnter" @click="close"><Close /></button>
      </div>
      <p v-if="target" id="scan-description" class="scanner-intro">扫描「{{ target.name }}」上通过「手机扫码连接」显示的二维码。</p>
      <p v-else id="scan-description" class="scanner-intro">{{ relay ? '在电脑端点「手机扫码连接」，扫描显示的二维码。' : '扫描桌面程序中显示的局域网二维码。' }}</p>
      <div class="scanner-preview" :class="{ 'is-ready': cameraReady }" aria-hidden="true">
        <video v-if="starting || cameraReady" :key="scanSession" ref="video" playsinline muted @ended="onCameraEnded"></video>
        <Camera v-if="!cameraReady" class="scanner-camera-symbol" />
        <div class="scanner-reticle"><span></span><span></span><span></span><span></span></div>
      </div>
      <div class="scanner-controls">
        <p v-if="readingImage || starting" class="scanner-status" role="status">
          <Loading class="is-spin" aria-hidden="true" />{{ readingImage ? '正在识别二维码…' : '正在打开相机…' }}
        </p>
        <p v-else-if="scanIssue || cameraIssue" class="scanner-status error-text" role="alert">{{ scanIssue || cameraIssue }}</p>
        <p v-else class="scanner-status" role="status">将二维码放入取景框</p>
        <div class="scanner-actions">
          <button class="secondary-button scanner-album" :class="{ 'is-fallback': !cameraReady }" type="button"
            :disabled="readingImage" @click="chooseImage"><Picture aria-hidden="true" />{{ readingImage ? '识别中…' : '从相册选择' }}</button>
          <button v-if="canUseCamera && !cameraReady && !starting" class="secondary-button" type="button"
            :disabled="readingImage" @click="startCamera"><Refresh aria-hidden="true" />重试相机</button>
        </div>
      </div>
      <input ref="imageInput" type="file" accept="image/*" class="hidden-input" aria-label="选择二维码图片"
        @change="onImageSelection" @cancel.stop="onImageSelection" />
    </section>
  </dialog>
</template>

<style scoped>
.scanner-backdrop {
  position: fixed; inset: var(--viewport-top, 0px) 0 auto; width: 100%; height: var(--app-height, 100dvh); max-width: none; max-height: none;
  margin: 0; padding: max(12px, var(--safe-top-visible)) max(12px, var(--safe-right)) max(12px, var(--safe-bottom-visible)) max(12px, var(--safe-left));
  border: 0; overflow: hidden; color: var(--text); background: rgb(0 0 0 / .55);
}
.scanner-backdrop[open] { display: grid; place-items: center; }
.scanner-backdrop::backdrop { background: transparent; }
.scanner-sheet {
  display: grid; align-content: start; grid-template: 'heading' 'intro' 'camera' 'controls' / minmax(0, 1fr);
  gap: 12px; width: min(100%, 420px); max-height: 100%; padding: 16px;
  overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--border); border-radius: 23px;
  background: var(--page); box-shadow: var(--sheet-shadow);
}
.scanner-heading { grid-area: heading; }
.scanner-heading h2 { font-size: 20px; }
.scanner-close { background: var(--panel); }
.scanner-close svg { width: 16px; height: 16px; }
.scanner-intro { grid-area: intro; margin: 0; color: var(--muted); font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
.scanner-preview {
  grid-area: camera; justify-self: center; align-self: start; position: relative; isolation: isolate;
  display: grid; place-items: center; width: min(100%, 280px, max(148px, calc(var(--app-height, 100dvh) - 262px))); aspect-ratio: 1;
  overflow: hidden; border: 1px solid #404040; border-radius: 16px; background: #191919; color: #e5e5e5;
}
.scanner-preview video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: 0; }
.scanner-preview.is-ready video { opacity: 1; }
.scanner-reticle {
  grid-area: 1 / 1; z-index: 1; display: grid; grid-template: repeat(2, 1fr) / repeat(2, 1fr);
  width: 66%; height: 66%; pointer-events: none;
}
.scanner-reticle span { width: 22px; height: 22px; border: solid currentColor; border-width: 2px 0 0 2px; border-start-start-radius: 9px; }
.scanner-reticle span:nth-child(2) { justify-self: end; transform: rotate(90deg); }
.scanner-reticle span:nth-child(3) { align-self: end; transform: rotate(-90deg); }
.scanner-reticle span:nth-child(4) { align-self: end; justify-self: end; transform: rotate(180deg); }
.scanner-camera-symbol { grid-area: 1 / 1; width: 28px; height: 28px; }
.scanner-controls { grid-area: controls; display: grid; align-content: start; gap: 9px; min-width: 0; }
.scanner-status { display: flex; align-items: center; gap: 7px; min-width: 0; min-height: 21px; margin: 0; color: var(--muted); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; white-space: normal; }
.scanner-status.error-text { align-items: flex-start; color: var(--error); }
.scanner-status svg { width: 14px; height: 14px; }
.scanner-actions { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 8px; background: var(--page); }
.scanner-actions button { flex: 1; min-height: 44px; padding: 8px 10px; font-size: 14px; white-space: nowrap; }
.scanner-actions button svg { width: 16px; height: 16px; }
.scanner-album.is-fallback { border-color: transparent; background: var(--signal); color: var(--signal-ink); }
@media (min-width: 560px) and (max-height: 500px) {
  .scanner-sheet {
    width: min(100%, 620px); gap: 10px 16px;
    grid-template: 'heading heading' auto 'camera intro' auto 'camera controls' 1fr / minmax(0, 1fr) minmax(0, 1.25fr);
  }
  .scanner-preview { width: min(100%, 230px, max(132px, calc(var(--app-height, 100dvh) - 116px))); }
}
@media (prefers-reduced-motion: no-preference) {
  .scanner-sheet { animation: scanner-arrive 250ms var(--motion-ease) both; }
  @keyframes scanner-arrive { from { opacity: .45; transform: translateY(8px); } }
}
</style>
