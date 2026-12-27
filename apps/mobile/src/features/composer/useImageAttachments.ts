import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import { ApiError, request } from '../../api.ts';
import { desktopStorageKey } from '../../transport.ts';

export interface ImageNote { x: number; y: number; text: string }

export interface UploadedImage {
  id: string;
  name: string;
  url: string;
  notes?: ImageNote[];
  size: number;
  type: string;
}

export interface DraftImage extends UploadedImage {
  status: 'uploading' | 'ready' | 'error';
  error?: string;
  previewUrl?: string;
  unavailable?: boolean;
}

const storageKey = 'codex-mobile-image-drafts';
const maxImageBytes = 20 * 1024 * 1024;
const supportedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function readDrafts(): Record<string, DraftImage[]> {
  try {
    const saved = JSON.parse(localStorage.getItem(desktopStorageKey(storageKey)) || '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).flatMap(([key, value]) => {
      if (!Array.isArray(value)) return [];
      const images = value.filter((image): image is UploadedImage => image && typeof image.id === 'string'
        && /^[a-f0-9]{32}\.(png|jpg|webp|gif)$/.test(image.id) && image.url === '/api/images/' + image.id
        && typeof image.name === 'string' && typeof image.size === 'number' && supportedTypes.has(image.type));
      return images.length ? [[key, images.map(image => {
        const { id, name, url, size, type } = image;
        const unavailable = (image as DraftImage).unavailable === true;
        const notes = Array.isArray(image.notes) ? image.notes.filter(note => note && typeof note.text === 'string'
          && Number.isFinite(note.x) && note.x >= 0 && note.x <= 100 && Number.isFinite(note.y) && note.y >= 0 && note.y <= 100) : [];
        return { id, name, url, size, type, ...(notes.length ? { notes } : {}), unavailable, status: unavailable ? 'error' as const : 'ready' as const };
      })]] : [];
    }));
  } catch { return {}; }
}

export function useImageAttachments(options: { draftKey: () => string }) {
  const scopedStorageKey = desktopStorageKey(storageKey);
  const drafts = reactive(readDrafts());
  const selectionErrors = reactive(new Map<string, string>());
  const storageFailure = ref<'save' | 'clear'>();
  const error = computed(() => storageFailure.value === 'save'
    ? '图片已上传，但浏览器未能保存图片草稿。'
    : selectionErrors.get(options.draftKey()) || '');
  const controllers = new Map<string, AbortController>();
  const files = new Map<string, File>();
  let disposed = false;
  const images = computed(() => drafts[options.draftKey()] || []);
  const uploading = computed(() => images.value.some(image => image.status === 'uploading'));
  const hasPendingUploads = computed(() => Object.values(drafts).some(values => values.some(image => image.status === 'uploading')));
  const hasErrors = computed(() => images.value.some(image => image.status === 'error'));
  const canReload = computed(() => !hasPendingUploads.value
    && !Object.values(drafts).some(values => values.some(image => image.status === 'error' && !image.unavailable)));

  // 只跟踪可恢复的图片与标注，临时预览和上传进度不重复写入所有会话的草稿。
  const serializedDrafts = computed(() => {
    const saved = Object.fromEntries(Object.entries(drafts).flatMap(([key, values]) => {
      const ready = values.filter(image => image.status === 'ready' || image.unavailable)
        .map(({ id, name, url, size, type, notes, unavailable }) => ({ id, name, url, size, type, ...(notes?.length ? { notes } : {}), ...(unavailable ? { unavailable } : {}) }));
      return ready.length ? [[key, ready]] : [];
    }));
    return JSON.stringify(saved);
  });
  function saveDrafts() {
    try {
      localStorage.setItem(scopedStorageKey, serializedDrafts.value);
      storageFailure.value = undefined;
      return true;
    } catch {
      storageFailure.value = 'save';
      return false;
    }
  }
  const draftWatcher = watch(serializedDrafts, saveDrafts, { flush: 'sync' });

  async function upload(key: string, entry: DraftImage, file: File) {
    if (disposed) return;
    const id = entry.id;
    const controller = new AbortController();
    controllers.set(id, controller);
    files.set(id, file);
    entry.status = 'uploading';
    entry.error = '';
    try {
      const uploaded = await request<UploadedImage>('/api/images', {
        method: 'POST', body: file, signal: controller.signal, timeoutMs: 60_000,
        headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
      });
      if (controller.signal.aborted || !drafts[key]?.includes(entry)) return;
      // 弹层可能已打开本地预览，上传成功后保留该地址，直到移除草稿或卸载。
      Object.assign(entry, uploaded, { status: 'ready' });
      files.delete(id);
    } catch (failure) {
      if (controller.signal.aborted || !drafts[key]?.includes(entry)) return;
      entry.status = 'error';
      entry.error = (failure as Error).message;
    } finally { if (controllers.get(id) === controller) controllers.delete(id); }
  }

  async function add(selected: Iterable<File>) {
    const key = options.draftKey();
    if (disposed || !key) return;
    selectionErrors.delete(key);
    const current = drafts[key];
    const additions: { entry: DraftImage; file: File }[] = [];
    for (const file of selected) {
      if ((current?.length ?? 0) + additions.length >= 20) { selectionErrors.set(key, '每条消息最多添加 20 张图片。'); break; }
      if (file.size > maxImageBytes) { selectionErrors.set(key, '每张图片不能超过 20 MB。'); continue; }
      if (file.type && !supportedTypes.has(file.type)) { selectionErrors.set(key, '请选择 PNG、JPEG、WebP 或 GIF 图片。'); continue; }
      const entry = reactive<DraftImage>({ id: 'upload-' + crypto.randomUUID(), name: file.name, size: file.size, type: file.type,
        url: '', previewUrl: URL.createObjectURL(file), status: 'uploading' });
      additions.push({ entry, file });
    }
    if (!additions.length) return;
    // 一次加入整批预览，避免同步持久化监听逐张扫描所有草稿。
    const entries = additions.map(({ entry }) => entry);
    if (current) current.push(...entries);
    else drafts[key] = entries;
    // 手机相册常含大图，逐张上传避免同时占满连接和服务端缓冲。
    for (const { entry, file } of additions) if (drafts[key]?.includes(entry)) await upload(key, entry, file);
  }

  function clear(key = options.draftKey(), ids?: string[]) {
    if (!ids) selectionErrors.delete(key);
    const current = drafts[key];
    if (!current) return;
    const remaining: DraftImage[] = [];
    for (const entry of current) {
      if (ids && !ids.includes(entry.id)) {
        remaining.push(entry);
        continue;
      }
      controllers.get(entry.id)?.abort();
      controllers.delete(entry.id);
      files.delete(entry.id);
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    }
    if (!remaining.length) delete drafts[key];
    else if (remaining.length !== current.length) drafts[key] = remaining;
  }

  function remove(id: string, key = options.draftKey()) {
    clear(key, [id]);
  }

  function clearAll() {
    // 逐稿取消上传、回收预览，只在全部清空后同步保存一次。
    draftWatcher.pause();
    for (const key of Object.keys(drafts)) clear(key);
    draftWatcher.resume();
    selectionErrors.clear();
    // 最后一张移除时若已写空失败，退出时空表没有变化，监听不会再触发。
    if (!storageFailure.value) return true;
    storageFailure.value = 'clear';
    if (scopedStorageKey !== storageKey || desktopStorageKey(storageKey) !== scopedStorageKey) return false;
    try {
      localStorage.removeItem(scopedStorageKey);
      storageFailure.value = undefined;
      return true;
    } catch { return false; }
  }

  async function retry(id: string) {
    const key = options.draftKey();
    const entry = drafts[key]?.find(image => image.id === id);
    const file = files.get(id);
    if (entry?.status === 'error' && file) await upload(key, entry, file);
  }

  async function checkPreview(id: string, key = options.draftKey()) {
    const entry = drafts[key]?.find(image => image.id === id);
    if (disposed || !entry || entry.status !== 'ready' || controllers.has(id)) return;
    const controller = new AbortController();
    controllers.set(id, controller);
    try {
      await request(entry.url, { method: 'HEAD', signal: controller.signal }, async () => undefined);
    } catch (failure) {
      if (controller.signal.aborted || !drafts[key]?.includes(entry)) return;
      if (failure instanceof ApiError && failure.status === 404) {
        draftWatcher.pause();
        entry.unavailable = true;
        entry.status = 'error';
        entry.error = '电脑上的图片已失效，请移除后重新选择。';
        draftWatcher.resume();
      }
    } finally { if (controllers.get(id) === controller) controllers.delete(id); }
  }

  function readyImages(key = options.draftKey()): UploadedImage[] {
    return (drafts[key] || []).filter(image => image.status === 'ready')
      .map(({ id, name, url, size, type, notes }) => ({ id, name, url, size, type, ...(notes?.length ? { notes } : {}) }));
  }

  onScopeDispose(() => {
    disposed = true;
    for (const controller of controllers.values()) controller.abort();
    for (const values of Object.values(drafts)) for (const entry of values) if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    controllers.clear();
    files.clear();
  });

  return { images, uploading, hasPendingUploads, hasErrors, canReload, saveDrafts, error, add, remove, clear, clearAll, retry, readyImages, checkPreview };
}
