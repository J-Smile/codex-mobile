<script setup lang="ts">
import { nextTick, onBeforeUnmount, reactive, ref, shallowRef, useId, watch } from 'vue';
import { ArrowRight, Close, Connection, Loading, Monitor } from '@element-plus/icons-vue';
import { request, threadUrl } from '../../api';
import NativeSheet from '../../components/NativeSheet.vue';

interface HookSource { label: string; path: string; config: Record<string, unknown> }
interface HookReviewData {
  mode: 'read-only';
  pendingReview: null;
  sources: HookSource[];
  issues: { path: string; message: string }[];
}
const props = defineProps<{ threadId: string | null; desktopSupported?: boolean }>();
const emit = defineEmits<{ open: []; 'after-close': [] }>();
const titleId = useId();
const open = ref(false);
const loading = ref(false);
const openingDesktop = ref(false);
const openedDesktop = ref(false);
const error = ref('');
const desktopError = ref('');
const data = shallowRef<ReturnType<typeof prepareReview> | null>(null);
const formatted = reactive(new Map<HookSource, string>());
const sourceList = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const desktopButton = ref<HTMLButtonElement>();
let opener: HTMLButtonElement | undefined;
let controller: AbortController | undefined;
let desktopController: AbortController | undefined;

// 摘要和原配置一起释放，退场后无需再次渲染才能清理。
function prepareReview(result: HookReviewData) {
  const labelCounts = new Map<string, number>();
  for (const { label } of result.sources) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  const sources = result.sources.map((source, index) => {
    const hooks = source.config.hooks;
    return {
      source,
      key: Symbol(),
      pathId: `${titleId}-path-${index}`,
      sameName: (labelCounts.get(source.label) ?? 0) > 1,
      eventNames: hooks && typeof hooks === 'object' ? Object.keys(hooks).join(' · ') : '',
    };
  });
  return { ...result, sources };
}

function revealDesktopButton() {
  // 键盘可在配置返回前移到审阅按钮。导航在途时由导航结束统一校正。
  if (open.value && !openingDesktop.value && desktopButton.value?.matches(':focus')) desktopButton.value.scrollIntoView({ block: 'nearest' });
}

async function load() {
  if (!props.threadId || !open.value || loading.value) return;
  controller?.abort();
  const pending = new AbortController();
  controller = pending;
  loading.value = true;
  if (error.value || data.value?.issues.length) closeButton.value?.focus();
  error.value = '';
  try {
    const result = await request<HookReviewData>(threadUrl(props.threadId, 'hooks'), { signal: pending.signal });
    if (pending.signal.aborted) return;
    const review = prepareReview(result);
    // 新一批来源可能换序，同名或同路径也不能沿用旧详情。
    if (sourceList.value?.matches(':focus-within')) closeButton.value?.focus();
    formatted.clear();
    data.value = review;
  } catch (failure) { if (!pending.signal.aborted) error.value = (failure as Error).message; }
  finally {
    if (controller !== pending || pending.signal.aborted) return;
    loading.value = false;
    await nextTick();
    if (controller === pending && !pending.signal.aborted) revealDesktopButton();
  }
}
watch(() => props.threadId, () => {
  open.value = false;
  clearReview();
});
function clearDesktopFeedback() {
  openingDesktop.value = false;
  openedDesktop.value = false;
  desktopError.value = '';
}
watch(() => props.desktopSupported, supported => {
  if (supported || !open.value) return;
  desktopController?.abort();
  clearDesktopFeedback();
  if (desktopButton.value?.matches(':focus')) closeButton.value?.focus();
});
watch(open, (visible, _, cleanup) => {
  if (!visible) return;
  cleanup(() => { controller?.abort(); desktopController?.abort(); });
  clearDesktopFeedback();
  void load();
});
onBeforeUnmount(() => { controller?.abort(); desktopController?.abort(); });

function show(event: MouseEvent) {
  if (!props.threadId) return;
  opener = event.currentTarget as HTMLButtonElement;
  open.value = true;
  emit('open');
}
function clearReview() {
  opener = undefined;
  loading.value = false;
  error.value = '';
  clearDesktopFeedback();
  data.value = null;
  formatted.clear();
}
function afterClose() {
  // 父组件会聚焦当前聊天输入框，换聊天或已有新焦点时保留用户的位置。
  const trigger = opener;
  if (!trigger) return;
  clearReview();
  const { activeElement, body } = trigger.ownerDocument;
  if (activeElement === body || activeElement === trigger) emit('after-close');
}
function showConfig(source: HookSource, event: Event) {
  if (!open.value || !(event.currentTarget as HTMLDetailsElement).open || formatted.has(source)) return;
  formatted.set(source, JSON.stringify(source.config, null, 2));
}
async function openDesktop() {
  if (!open.value || !props.threadId || !props.desktopSupported || openingDesktop.value) return;
  const threadId = props.threadId;
  const pending = new AbortController();
  desktopController = pending;
  openingDesktop.value = true;
  openedDesktop.value = false;
  desktopError.value = '';
  try {
    const result = await request<{ ok: boolean }>(threadUrl(threadId, 'open'), { method: 'POST', signal: pending.signal });
    if (!result.ok) throw new Error('官方桌面尚未确认打开此对话，请在电脑核对。');
    if (!pending.signal.aborted && props.threadId === threadId) openedDesktop.value = true;
  } catch (failure) { if (!pending.signal.aborted && props.threadId === threadId) desktopError.value = (failure as Error).message; }
  finally {
    if (!pending.signal.aborted) {
      openingDesktop.value = false;
      await nextTick();
      if (!pending.signal.aborted) revealDesktopButton();
    }
  }
}
</script>

<template>
  <button type="button" role="menuitem" :disabled="!threadId" @click="show"><Connection /><span>审核钩子</span></button>
  <NativeSheet :open="open" :labelledby="titleId" panel-class="settings-modal" style="--sheet-width: 560px" @close="open = false" @after-close="afterClose">
      <section class="hook-sheet">
        <header class="modal-heading"><h2 :id="titleId">审核钩子</h2><button ref="closeButton" type="button" class="icon-button" aria-label="关闭审核钩子"
          @keydown.enter="$event.repeat && $event.preventDefault()" @click="open = false"><Close /></button></header>
        <p class="hook-description">配置来自所选电脑。信任状态和审批请在电脑上确认。</p>
        <p v-if="loading" class="hook-description" role="status">正在读取 Hooks 配置…</p>
        <template v-if="data">
          <p v-if="!data.sources.length && !data.issues.length" class="hook-description hook-empty" role="status">本次读取未返回 Hooks 配置。</p>
          <div v-if="data.sources.length" ref="sourceList" class="hook-sources">
            <details v-for="{ source, key, pathId, sameName, eventNames } in data.sources" :key="key" class="hook-source" @toggle="showConfig(source, $event)">
              <summary :aria-describedby="sameName ? pathId : undefined"
                @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()">
                <span>
                  <strong>{{ source.label }}</strong>
                  <small v-if="eventNames">{{ eventNames }}</small>
                  <small v-if="sameName" :id="pathId">{{ source.path }}</small>
                </span>
                <ArrowRight aria-hidden="true" />
              </summary>
              <p v-if="!sameName" :id="pathId" class="hook-path">{{ source.path }}</p>
              <pre v-if="formatted.has(source)" tabindex="0" role="group" :aria-label="source.label + '的钩子配置'"
                :aria-describedby="pathId">{{ formatted.get(source) }}</pre>
            </details>
          </div>
          <div v-if="data.issues.length" :id="titleId + '-issues'">
            <p v-for="(issue, index) in data.issues" :key="index" class="hook-error"><span>{{ issue.message }}</span><small>{{ issue.path }}</small></p>
          </div>
        </template>
        <div v-if="!loading && (error || data?.issues.length)" class="hook-error">
          <p v-if="error" :id="titleId + '-read-error'" role="alert"><strong>读取钩子配置</strong> {{ error }}<span v-if="data"> 仍显示上次读取的结果。</span></p>
          <button type="button" class="hook-retry" :aria-describedby="titleId + (error ? '-read-error' : '-issues')" @click="load">重新读取配置</button>
        </div>
        <p v-if="desktopError" :id="titleId + '-desktop-error'" class="hook-error" role="alert"><strong>在电脑上打开对话</strong> {{ desktopError }}</p>
        <p v-if="openedDesktop" class="hook-description" role="status">电脑已接受打开对话的请求。请在电脑上核对对话，再从输入框选择 Review hooks。</p>
        <footer v-if="desktopSupported">
          <button ref="desktopButton" type="button" class="primary-button hook-desktop" :aria-disabled="openingDesktop"
            :aria-describedby="desktopError ? titleId + '-desktop-error' : undefined" @keydown.enter="$event.repeat && $event.preventDefault()" @click="openDesktop">
            <Loading v-if="openingDesktop" class="is-spin" /><Monitor v-else />
            {{ openingDesktop ? '正在打开…' : desktopError ? '重试打开电脑上的对话' : '在电脑审阅' }}
          </button>
        </footer>
      </section>
  </NativeSheet>
</template>

<style scoped>
.hook-sheet { min-width: 0; }
.hook-description { margin: 4px 0 16px; color: var(--muted); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.hook-empty { padding: 14px; border-radius: 12px; background: var(--panel); }
.hook-sources { border: 1px solid var(--border); border-radius: 12px; background: var(--page); }
.hook-source { min-width: 0; padding-inline: 12px; }
.hook-source + .hook-source { border-top: 1px solid var(--border); }
.hook-source summary { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 12px 0; list-style: none; cursor: pointer; }
.hook-source summary, .hook-source pre, .hook-retry { scroll-margin-block: 60px 8px; }
.hook-source summary::-webkit-details-marker { display: none; }
.hook-source summary > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.hook-source strong { display: block; font-size: 14px; line-height: 1.5; font-weight: 500; }
.hook-source small, .hook-path { display: block; margin: 3px 0 0; color: var(--muted); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.hook-source summary > svg { width: 14px; height: 14px; flex: none; color: var(--muted); }
.hook-source[open] summary > svg { transform: rotate(90deg); color: var(--signal); }
.hook-path { margin: 0 0 8px; }
.hook-source pre { max-height: 42dvh; margin: 0 0 12px; padding: 12px; border-radius: 10px; background: var(--terminal); color: var(--terminal-text); font-size: 12px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; overflow-y: auto; }
.hook-error { margin: 12px 0; color: var(--error); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.hook-error p { margin: 0; }
.hook-error strong { display: block; color: var(--text); font-weight: 500; }
.hook-error small { display: block; font-size: 12px; }
.hook-retry { min-height: 44px; padding: 8px 0; border: 0; background: transparent; color: var(--text); text-decoration: underline; text-underline-offset: 3px; }
footer { display: flex; justify-content: flex-end; padding-top: 16px; }
.hook-desktop { margin-top: 0; scroll-margin-block-end: max(24px, var(--safe-bottom-visible)); }
.hook-desktop svg { width: 16px; height: 16px; }
button:disabled, .hook-desktop[aria-disabled="true"] { opacity: .5; cursor: default; }
button:focus-visible, summary:focus-visible, .hook-source pre:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
@media (max-height: 450px) {
  .hook-source summary, .hook-source pre, .hook-retry { scroll-margin-block-start: 8px; }
}
</style>
