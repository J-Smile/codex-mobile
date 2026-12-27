<script setup lang="ts">
import { computed, inject, onUnmounted, ref, useId, watch } from 'vue';
import MdPreview from './preview/MarkdownPreview.vue';
import type { ThreadItem } from '../../types';
import { copyText } from './clipboard';
import { requestItem, threadUrl } from '../../api';
import { mediaUrl } from '../../relayMedia';
import { previewFile } from './preview/filePreview';
import { activityIconKind, activityPrefix as itemActivityPrefix, assistantMessageText, browserCompletionTitle, chatCreationRequestText, fileChangeLabel, fileChangesForPath, type FileChange, itemDeclined, itemFailed, itemLabel, itemRunning, presentedItem, questionReplyParts, questionReplyText, userMessageText } from './itemPresentation';
import { isSubagentItem } from './subagentPresentation';
import SubagentActivity from './SubagentActivity.vue';
import FileDiff from './FileDiff.vue';
import ActivityIcon from './ActivityIcon.vue';
import CollapseMotion from '../../components/CollapseMotion.vue';
import { quoteKey, useConversationDisclosure, useConversationItemDetail } from './useConversationHistory';
import { TextQuote } from '@lucide/vue';
import { ArrowDown, CopyDocument, Warning } from '@element-plus/icons-vue';

type QuoteDraft = { number: number; text: string; removed: boolean; comment: string };
const props = withDefaults(defineProps<{ item: ThreadItem; changePath?: string; sourceLine?: { number: number; text: string }; quoteDraft?: QuoteDraft; onQuoteDraft?: (draft: QuoteDraft | undefined) => void; threadId: string; theme: 'dark' | 'light'; streaming?: boolean; live?: boolean; arrive?: boolean; initiallyExpanded?: boolean; panelHidden?: boolean; active?: boolean }>(), { live: true });
const emit = defineEmits<{ rendered: [] }>();
const quote = inject(quoteKey, undefined);
function quoteMessage(event: MouseEvent, fallback: string) {
  const selection = window.getSelection();
  const article = (event.currentTarget as HTMLElement).closest('article');
  const selected = selection && !selection.isCollapsed && article?.contains(selection.anchorNode)
    && article.contains(selection.focusNode) ? selection.toString().trim() : '';
  quote?.(props.threadId, props.item.id, props.item.type === 'agentMessage' ? '回复' : '消息', selected || fallback);
}
function quoteLine(path: string, number: number, line: string, removed: boolean, comment: string) {
  return !!quote?.(props.threadId, props.item.id, path + (removed ? ' · 原第 ' : ' · 第 ') + number + ' 行', line, comment);
}
const displayText = computed(() => assistantMessageText(item.value.text || ''));
const copied = ref(false);
const copyError = ref('');
const expandedByUser = props.sourceLine ? ref(true) : useConversationDisclosure(() => JSON.stringify([props.threadId, props.initiallyExpanded ? 'file-summary' : 'item', props.item.id, props.changePath]));
const open = computed({ get: () => expandedByUser.value ?? props.initiallyExpanded, set: (value: boolean | undefined) => { expandedByUser.value = value; } });
const contentId = useId();
const summary = ref<HTMLElement>();
const detailsOpen = ref(false);
function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}
function syncDetails(event: Event) {
  const visible = (event.target as HTMLDetailsElement).open;
  if (visible === detailsOpen.value) return;
  detailsOpen.value = visible;
  open.value = visible;
}
const savedDetail = useConversationItemDetail(() => JSON.stringify([props.threadId, props.item.id]));
const detail = savedDetail.detail;
const detailError = ref('');
const loading = ref(false);
const retry = ref(0);
const retryButton = ref<HTMLButtonElement>();
const deferred = computed(() => !!props.item.deferredText || !!props.item.deferredBody);
const item = computed(() => props.item.detailsAvailable
  ? presentedItem(props.item, detail.value, savedDetail.version.value) : props.item);
const previewReady = ref(false);
watch(displayText, () => { previewReady.value = false; }, { flush: 'sync' });
function onPreviewRendered() {
  previewReady.value = true;
  emit('rendered');
}
// 详情换版时旧版本只能保留在缓存中，不能让读取中的当前项显示旧输出或无输出占位。
const detailReady = computed(() => !props.item.detailsAvailable
  || (!!detail.value && savedDetail.version.value === props.item.detailVersion));
const creationRequest = computed(() => chatCreationRequestText(item.value));
const change = computed(() => fileChangesForPath(props.item.changes, props.changePath)[0]);
const inactiveFile = computed(() => change.value && previewFile(change.value.path)?.kind === 'disabled' ? change.value : undefined);
const canReadDetails = () => props.item.detailsAvailable && !inactiveFile.value;
const changes = computed(() => {
  const entries: FileChange[] = item.value.changes || [];
  const selected = props.changePath ? fileChangesForPath(entries, props.changePath) : entries;
  return selected.map(entry => ({
    ...entry,
    file: (typeof entry.kind === 'string' ? entry.kind : entry.kind?.type) === 'delete' ? undefined : previewFile(entry.path),
  }));
});
const label = computed(() => props.changePath ? props.changePath.split(/[\\/]/).at(-1) || props.changePath : itemLabel(props.item));
let detailTimer: ReturnType<typeof setTimeout> | undefined;
let lastRequestAt = 0;
let disposed = false;

// 流式更新合并到同一个读取流程，执行结束时立即补取最终输出。
function scheduleDetails() {
  clearTimeout(detailTimer);
  if (disposed || props.panelHidden || !props.threadId || !canReadDetails() || (!deferred.value && !open.value)
    || loading.value || savedDetail.version.value === props.item.detailVersion) return;
  const delay = itemRunning(props.item) ? Math.max(0, 250 - (Date.now() - lastRequestAt)) : 0;
  detailTimer = setTimeout(loadDetails, delay);
}

async function loadDetails() {
  const threadId = props.threadId;
  const itemId = props.item.id;
  const version = props.item.detailVersion;
  const current = () => !disposed && threadId === props.threadId && itemId === props.item.id && version === props.item.detailVersion;
  lastRequestAt = Date.now();
  loading.value = true;
  // 运行中的重试可能延后发出，只在撤下按钮前接住仍留在这里的焦点。
  if (retryButton.value && document.activeElement === retryButton.value) {
    const target = summary.value ?? retryButton.value.closest('article');
    target?.focus({ preventScroll: true });
  }
  detailError.value = '';
  try {
    const result = await requestItem(threadId, itemId, version);
    if (current()) savedDetail.save(result, version);
  } catch (failure) {
    if (current()) detailError.value = (failure as Error).message;
  } finally {
    loading.value = false;
    if (!detailError.value) scheduleDetails();
  }
}

// 失败只属于当前记录的当前版本。其他入口已读到同版详情时，一并撤销本处排队的读取。
const detailIdentity = [() => props.threadId, () => props.item.id, () => props.item.detailVersion];
watch([...detailIdentity, detailReady], () => {
  detailError.value = '';
  if (detailReady.value) clearTimeout(detailTimer);
});
// 同版尾段追加会替换消息对象，不应触发失败详情的隐式重试。
watch([() => props.panelHidden, ...detailIdentity, open, deferred, canReadDetails, () => props.item.status, retry], (_, [wasHidden]) => {
  if (open.value) detailsOpen.value = true;
  // 重开浮层保留同版失败，仍由用户手动重试。
  if (wasHidden && detailError.value) return;
  scheduleDetails();
}, { immediate: true });
onUnmounted(() => {
  disposed = true;
  clearTimeout(detailTimer);
});

function assetUrl(file: string) {
  return threadUrl(props.threadId, 'attachment') + '?itemId=' + encodeURIComponent(props.item.id) + '&path=' + encodeURIComponent(file).replaceAll('(', '%28').replaceAll(')', '%29');
}

function markdown(text: string) {
  const assistant = props.item.type === 'agentMessage';
  const links = !text.includes('](') ? text : text.replace(/(!?\[[^\]]*\])\((?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g, (full, label, angle, plain) => {
    const file = angle || plain;
    if (file.startsWith('plugin://')) return label.slice(1, -1).replace(/^@/, '') + '（集成）';
    const thread = /^codex:\/\/threads\/([a-zA-Z0-9-]+)(?:[?#].*)?$/.exec(file);
    if (thread) return label + '(/?thread=' + thread[1] + ')';
    const preview = previewFile(file);
    if (preview?.kind === 'disabled') return label.replace(/^!?\[|\]$/g, '') || preview.name;
    if (assistant && preview) {
      if (label.startsWith('!') && preview.kind === 'image' && /^(?:[A-Za-z]:[\\/]|\/(?![A-Za-z]:\/))/.test(file)) return label + '(' + mediaUrl(assetUrl(file)) + ')';
      const prefix = label.startsWith('!') && preview.kind !== 'image' ? label.slice(1) : label;
      return prefix + '(' + (prefix.startsWith('!') ? mediaUrl(assetUrl(file) + '&preview=file') : assetUrl(file) + '&preview=file') + ')';
    }
    return /^([A-Za-z]:[\\/]|\/)/.test(file) ? label + '(' + (label.startsWith('!') ? mediaUrl(assetUrl(file)) : assetUrl(file)) + ')' : full;
  });
  if (!assistant || !links.includes('\uE200visualize\uE202')) return links;
  return links.replace(/\uE200visualize\uE202([^\uE201]+)\uE201/g, (marker, json) => {
    try {
      const file = JSON.parse(json)?.path;
      if (typeof file === 'string' && previewFile(file)?.kind === 'html') return '[预览可视化](' + assetUrl(file) + '&preview=file)';
    } catch { /* 保留尚不能识别的原始标记。 */ }
    return marker;
  });
}

const userText = computed(() => userMessageText(item.value));
const userReply = computed(() => {
  const parts = (creationRequest.value === undefined ? userText.value : [creationRequest.value]).map(questionReplyParts);
  return { answers: parts.flatMap(part => part.answers), text: parts.map(part => part.text).filter(Boolean).join('\n') };
});
const userCopy = computed(() => (creationRequest.value === undefined ? userText.value : [creationRequest.value]).map(questionReplyText).join('\n'));
const completionTitle = computed(() => browserCompletionTitle(item.value.text || ''));
const userImages = computed(() => (item.value.content || []).flatMap((part: any) => {
  if (part.type === 'localImage' && part.path) return [assetUrl(part.path)];
  if (part.type === 'image' && /^(data:image\/|https?:\/\/)/.test(part.url || part.imageUrl || '')) return [part.url || part.imageUrl];
  return [];
}));
const resultImages = computed(() => {
  const content = item.value.result?.content || item.value.contentItems || [];
  const images = content.flatMap((part: any) => {
    if (part.type === 'image' && /^image\/(png|jpeg|webp|gif|avif)$/.test(part.mimeType || '')) return ['data:' + part.mimeType + ';base64,' + part.data];
    if (part.type === 'inputImage' && /^data:image\//.test(part.imageUrl || '')) return [part.imageUrl];
    return [];
  });
  const screenshot = item.value.result?._meta?.['codex/toolSurface']?.screenshot?.url;
  if (typeof screenshot === 'string' && /^data:image\//.test(screenshot)) images.push(screenshot);
  return [...new Set<string>(images)];
});
const awaitingSync = computed(() => !props.live && itemRunning(props.item));
const toolStatus = computed(() => itemDeclined(props.item) ? '已拒绝' : itemFailed(props.item) ? '失败' : awaitingSync.value ? '等待同步' : itemRunning(props.item) ? '进行中' : props.item.status === 'completed' ? '完成' : '');
const activityPrefix = computed(() => {
  if (awaitingSync.value) return '等待同步';
  if (change.value && !itemRunning(props.item) && !itemFailed(props.item)) return fileChangeLabel(change.value);
  return itemActivityPrefix(props.item);
});
const duration = computed(() => typeof props.item.durationMs === 'number' ? (props.item.durationMs < 1000 ? '<1s' : Math.round(props.item.durationMs / 1000) + 's') : '');
const commandOutput = computed(() => item.value.aggregatedOutput || item.value.output?.text || (typeof item.value.output === 'string' ? item.value.output : ''));

function pretty(value: unknown) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, function (key, entry) {
    if ((key === 'data' && this.type === 'image') || (typeof entry === 'string' && entry.startsWith('data:image/'))) return '图片见下方';
    return entry;
  }, 2);
}

function toolOutput() {
  const result = item.value.result;
  if (result && typeof result === 'object') {
    const { _meta, ...visible } = result;
    return pretty(visible);
  }
  return pretty(result ?? item.value.output ?? item.value.contentItems ?? item.value.error ?? item.value);
}

async function copy(value: string) {
  copied.value = false;
  copyError.value = '';
  try {
    await copyText(value);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1500);
  } catch { copyError.value = '复制失败，请长按输出文字复制。'; }
}
</script>

<template>
  <article v-if="item.type === 'userMessage' || creationRequest !== undefined" class="user-row" :tabindex="deferred ? -1 : undefined">
    <div :class="['user-bubble', 'user-message', { 'chat-creation-request': creationRequest !== undefined }]">
      <div v-if="creationRequest !== undefined" class="creation-request-label">{{ item.name === 'create_thread' ? '创建聊天请求' : '用户追加消息' }}</div>
      <div v-for="(answer, index) in userReply.answers" :key="index" class="question-reply">
        <blockquote v-if="answer.question">{{ answer.question }}</blockquote>
        <MdPreview :id="'answer-' + item.id + '-' + index" :model-value="markdown(answer.answer)" :theme="theme" preview-theme="github" no-img-zoom-in @rendered="emit('rendered')" />
      </div>
      <div v-if="userReply.text" class="user-message-text">
        <MdPreview :id="'user-' + item.id" :model-value="markdown(userReply.text)" :theme="theme" preview-theme="github" no-img-zoom-in @rendered="emit('rendered')" />
      </div>
      <div v-if="userImages.length" class="user-attachments">
        <img v-for="(image, index) in userImages" :key="index" :src="mediaUrl(image)" class="result-image" alt="消息图片" loading="lazy" role="button" tabindex="0" aria-label="查看消息图片" aria-haspopup="dialog" />
      </div>
      <button v-if="detailError && deferred" ref="retryButton" class="text-button" type="button" @click="retry++">重新读取完整消息</button>
      <Transition name="pending-label" mode="out-in"><span v-if="item.pending" :key="item.pendingLabel || '正在发送…'" class="message-pending">{{ item.pendingLabel || '正在发送…' }}</span></Transition>
      <div v-if="userCopy && !item.pending" class="message-actions"><button type="button" :aria-label="copied ? '已复制消息' : '复制消息'" @keydown.enter="preventRepeatedEnter" @click="copy(userCopy)"><CopyDocument />{{ copied ? '已复制' : '' }}</button><button v-if="quote" type="button" aria-label="引用到草稿" title="引用选中文字或整条消息" @mousedown.prevent @keydown.enter="preventRepeatedEnter" @click="quoteMessage($event, userCopy)"><TextQuote /></button><span v-if="copyError" role="alert">{{ copyError }}</span></div>
    </div>
  </article>
  <article v-else-if="item.type === 'agentMessage' || item.type === 'plan'" :tabindex="deferred ? -1 : undefined" :class="['agent-row', { 'agent-progress': item.phase === 'commentary', 'agent-plan': item.type === 'plan' }]">
    <p v-if="completionTitle !== undefined" class="completion-status" role="status">{{ completionTitle }}</p>
    <MdPreview v-else :id="'md-' + item.id" :deferred="deferred && detailReady" :model-value="displayText" :format-links="markdown" :theme="theme" assistant :streaming="streaming" :live="live" :arrive="arrive" preview-theme="github" no-img-zoom-in @rendered="onPreviewRendered" />
    <button v-if="detailError && deferred" ref="retryButton" class="text-button" type="button" @click="retry++">重新读取完整消息</button>
    <div v-if="displayText && !streaming && previewReady" class="message-actions"><button type="button" :aria-label="copied ? '已复制回复' : '复制回复'" @keydown.enter="preventRepeatedEnter" @click="copy(displayText)"><CopyDocument />{{ copied ? '已复制' : '' }}</button><button v-if="quote" type="button" aria-label="引用到草稿" title="引用选中文字或整条消息" @mousedown.prevent @keydown.enter="preventRepeatedEnter" @click="quoteMessage($event, displayText)"><TextQuote /></button><span v-if="copyError" role="alert">{{ copyError }}</span></div>
  </article>
  <article v-else-if="item.type === 'imageView'" class="agent-row">
    <img :src="mediaUrl(assetUrl(item.path))" class="result-image" alt="Codex 输出图片" loading="lazy" role="button" tabindex="0" aria-label="查看 Codex 输出图片" aria-haspopup="dialog" />
  </article>
  <div v-else-if="inactiveFile" class="file-path inactive-file" :title="inactiveFile.path">{{ fileChangeLabel(inactiveFile) }} {{ label }}</div>
  <details v-else-if="item.type !== 'reasoning' && item.type !== 'steered'" class="tool-card" :open="detailsOpen" :data-expanded="!!open" @toggle="syncDetails">
    <summary ref="summary" :aria-expanded="!!open" :aria-controls="contentId" @keydown.enter="preventRepeatedEnter" @click.prevent="open = !open">
      <span class="tool-icon"><Warning v-if="!awaitingSync && itemFailed(props.item)" /><ActivityIcon v-else :kind="awaitingSync ? 'connection' : activityIconKind(item)" /></span>
      <span :class="['tool-title', { failed: toolStatus === '失败', 'execution-sheen': active && live && itemRunning(props.item) }]" :title="props.changePath || label"><span v-if="activityPrefix" class="activity-prefix">{{ activityPrefix }}</span><span :class="{ 'changed-file-name': change }">{{ label }}</span></span>
      <span v-if="change?.additions != null" class="file-counts"><span class="lines-added">+{{ change.additions }}</span><span class="lines-removed">−{{ change.deletions }}</span></span>
      <span v-if="duration" class="tool-duration">{{ duration }}</span><ArrowDown class="disclosure-icon" />
    </summary>
    <CollapseMotion :id="contentId" :open="!!open" :focus-target="summary" @after-close="detailsOpen = false">
    <div class="tool-body">
      <p v-if="duration" class="muted small">耗时 {{ duration }}</p>
      <p v-if="loading" class="muted small" role="status">正在读取输出…</p>
      <p v-if="detailError" class="error-text" role="alert">{{ detailError }} <button ref="retryButton" class="text-button" @keydown.enter="preventRepeatedEnter" @click="retry++">重试</button></p>
      <template v-if="detailReady">
        <template v-if="item.type === 'commandExecution'">
          <div class="tool-section-label">执行命令</div><pre>{{ item.command }}</pre>
          <div class="output-heading"><span class="tool-section-label">终端输出</span><button class="text-button copy-button" @keydown.enter="preventRepeatedEnter" @click="copy(commandOutput)"><CopyDocument />{{ copied ? '已复制' : '复制输出' }}</button></div>
          <p v-if="copyError" class="error-text" role="alert">{{ copyError }}</p>
          <pre class="command-output">{{ commandOutput || (awaitingSync ? '等待连接同步…' : itemRunning(item) ? '等待输出…' : '无输出') }}</pre>
          <div class="tool-meta"><span v-if="item.cwd">{{ item.cwd }}</span><span v-if="item.exitCode != null">退出码 {{ item.exitCode }}</span></div>
        </template>
        <template v-else-if="item.type === 'fileChange'">
          <section v-for="(entry, index) in changes" :key="index" class="file-change">
            <div class="file-diff-heading">
              <button v-if="entry.file && entry.file.kind !== 'disabled'" type="button" class="file-path file-preview-link" :data-file-preview="assetUrl(entry.path) + '&preview=file'" aria-haspopup="dialog" :title="entry.path"
                @keydown.enter="$event.repeat && $event.preventDefault()">{{ entry.path.split(/[\\/]/).at(-1) }}</button>
              <span v-else class="file-path" :title="entry.path">{{ entry.path.split(/[\\/]/).at(-1) }}</span>
              <span v-if="entry.additions != null && entry.deletions != null" class="file-counts"><span class="lines-added">+{{ entry.additions }}</span><span class="lines-removed">−{{ entry.deletions }}</span></span>
              <button type="button" class="text-button copy-button" aria-label="复制文件改动" @keydown.enter="preventRepeatedEnter" @click="copy((typeof entry.diff === 'string' ? entry.diff : entry.diff?.text) || pretty(entry.kind))"><CopyDocument /><span v-if="copied">已复制</span></button>
            </div>
            <p v-if="copyError" class="error-text" role="alert">{{ copyError }}</p>
            <FileDiff :source-line="sourceLine" :draft="quoteDraft" :on-draft-change="onQuoteDraft" :add-quote="quote && item.status === 'completed' ? (number, line, removed, comment) => quoteLine(entry.path, number, line, removed, comment) : undefined" :text="(typeof entry.diff === 'string' ? entry.diff : entry.diff?.text) || pretty(entry.kind)" />
          </section>
        </template>
        <SubagentActivity v-else-if="isSubagentItem(item)" :item="item" />
        <template v-else-if="item.type === 'mcpToolCall' || item.type === 'dynamicToolCall'">
          <div class="tool-section-label">输入</div><pre>{{ pretty(item.arguments || item.input || {}) }}</pre>
          <div class="tool-section-label">输出</div><pre>{{ toolOutput() }}</pre>
        </template>
        <pre v-else>{{ pretty(item) }}</pre>
        <img v-for="(image, index) in resultImages" :key="index" :src="image" class="result-image" alt="工具输出图片" loading="lazy" role="button" tabindex="0" aria-label="查看工具输出图片" aria-haspopup="dialog" />
      </template>
    </div>
    </CollapseMotion>
  </details>
</template>

<style scoped>
.creation-request-label { font-size: 11px; color: var(--muted); margin-bottom: 6px; }
.file-diff-heading { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 0 12px; background: var(--panel); border: 1px solid var(--border); border-bottom: 0; border-radius: 10px 10px 0 0; }
.file-diff-heading .file-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-diff-heading .copy-button { margin-left: auto; min-width: 32px; flex: none; }
.tool-card .disclosure-icon { transform: rotate(0); transition: transform .24s var(--motion-ease); }
.tool-card[data-expanded="true"] .disclosure-icon { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) {
  .tool-card .disclosure-icon { transition: none; }
}
</style>

<style scoped>
article:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.question-reply + .question-reply { margin-top: 14px; }
.question-reply blockquote { margin: 0 0 8px; padding-inline-start: 10px; border-inline-start: 2px solid var(--border); color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.message-actions { display: flex; align-items: center; gap: 6px; margin-top: 6px; color: var(--muted); font-size: 12px; }
.message-actions button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: 32px; min-height: 32px; padding: 4px; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
.message-actions button:hover { background: var(--hover); }
.message-actions button:focus-visible { outline: 2px solid var(--focus); }
.message-actions svg { width: 16px; height: 16px; }
.user-bubble .message-actions { justify-content: end; }
.completion-status { color: var(--muted); font-size: 13px; }
@media (pointer: coarse) {
  .message-actions { gap: 0; margin: 0 -12px -10px; }
  .message-actions button { min-width: 44px; min-height: 44px; }
  .user-bubble .message-actions { margin-bottom: -12px; }
}
</style>
