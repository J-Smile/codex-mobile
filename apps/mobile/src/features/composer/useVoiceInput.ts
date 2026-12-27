import { computed, onScopeDispose, ref } from 'vue';

interface RecognitionResult {
  readonly [index: number]: { transcript: string };
  readonly isFinal?: boolean;
}
interface RecognitionEvent {
  readonly results: ArrayLike<RecognitionResult>;
  readonly resultIndex?: number;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
interface VoiceBrowser {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
  isSecureContext?: boolean;
}

const START_WAIT_MS = 15_000;
const STOP_WAIT_MS = 5_000;

export function useVoiceInput(options: {
  contextKey: () => string;
  readDraft: () => string;
  writeDraft: (text: string) => void;
  browser?: VoiceBrowser;
}) {
  const browser = options.browser || window as unknown as VoiceBrowser;
  const Constructor = browser.SpeechRecognition || browser.webkitSpeechRecognition;
  const supported = Boolean(Constructor);
  const phase = ref<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const error = ref('');
  const busy = computed(() => phase.value !== 'idle');
  let session: {
    recognition: Recognition;
    context: string;
    draftPrefix?: string;
    resultParts: string[];
    resultFinal: boolean[];
    stableText: string;
    stableCount: number;
    lastWrittenTranscript?: string;
  } | null = null;
  let transitionTimer: ReturnType<typeof setTimeout> | undefined;

  function releaseRecognition(recognition: Recognition) {
    recognition.onstart = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
  }

  function cancel() {
    const current = session;
    if (!current) return;
    clearTimeout(transitionTimer);
    transitionTimer = undefined;
    session = null;
    phase.value = 'idle';
    releaseRecognition(current.recognition);
    try { current.recognition.abort(); }
    catch { /* 已结束的识别不需要再次中止。 */ }
  }

  function clear() {
    cancel();
    if (error.value) error.value = '';
  }

  function waitForTransition() {
    clearTimeout(transitionTimer);
    const current = session;
    const waitingPhase = phase.value;
    transitionTimer = setTimeout(() => {
      if (session !== current || phase.value !== waitingPhase) return;
      cancel();
      error.value = waitingPhase === 'starting'
        ? '语音启动超时。请检查麦克风权限后重试，也可以使用手机键盘的麦克风。'
        : '语音结束确认超时，已保留当前草稿，可以继续输入或重试语音。';
    }, waitingPhase === 'starting' ? START_WAIT_MS : STOP_WAIT_MS);
  }

  function readTranscript(current: NonNullable<typeof session>, event: RecognitionEvent) {
    const length = event.results.length;
    const hasResultIndex = Number.isInteger(event.resultIndex);
    const start = hasResultIndex
      ? Math.max(0, Math.min(event.resultIndex!, length))
      : 0;
    if (!hasResultIndex) {
      current.stableText = '';
      current.stableCount = 0;
    }
    for (let index = start; index < length; index++) {
      const result = event.results[index];
      current.resultParts[index] = result?.[0]?.transcript || '';
      current.resultFinal[index] = result?.isFinal === true;
    }
    current.resultParts.length = length;
    current.resultFinal.length = length;
    if (start < current.stableCount) {
      current.stableText = '';
      current.stableCount = 0;
    }
    // resultIndex 之前的结果没有变化，可以直接提交到稳定前缀，避免重复读取整段历史。
    while (current.stableCount < start) {
      current.stableText += current.resultParts[current.stableCount] || '';
      current.stableCount++;
    }
    while (current.stableCount < length && current.resultFinal[current.stableCount]) {
      current.stableText += current.resultParts[current.stableCount] || '';
      current.stableCount++;
    }
    let interimText = '';
    for (let index = current.stableCount; index < length; index++) {
      interimText += current.resultParts[index] || '';
    }
    return current.stableText + interimText;
  }

  function errorMessage(code: string) {
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      return browser.isSecureContext === false
        ? '浏览器未允许语音识别。请在 HTTPS 页面允许麦克风，或使用手机键盘的麦克风。'
        : '麦克风或语音识别服务未获允许。请检查浏览器权限，也可以使用键盘的麦克风。';
    }
    if (code === 'audio-capture') return '没有可用的麦克风，请检查设备连接。';
    if (code === 'no-speech') return '没有识别到语音，请点击麦克风重试。';
    if (code === 'network') return '语音识别服务连接失败。请检查网络，或使用手机键盘的麦克风。';
    if (code === 'language-not-supported') return '当前浏览器不支持中文识别，请使用手机键盘的麦克风。';
    return '语音识别未能完成，请重试或使用键盘的麦克风。';
  }

  function start() {
    const context = options.contextKey();
    if (busy.value || !context) return false;
    error.value = '';
    if (!Constructor) {
      error.value = '此浏览器不支持页面语音识别。请使用手机键盘的麦克风，或通过 HTTPS 在 Chrome / Safari 打开。';
      return false;
    }
    try {
      const recognition = new Constructor();
      const current: NonNullable<typeof session> = {
        recognition,
        context,
        resultParts: [],
        resultFinal: [],
        stableText: '',
        stableCount: 0,
      };
      session = current;
      phase.value = 'starting';
      recognition.lang = 'zh-CN';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.onstart = () => {
        if (session !== current || phase.value !== 'starting') return;
        if (options.contextKey() !== current.context) { cancel(); return; }
        clearTimeout(transitionTimer);
        transitionTimer = undefined;
        phase.value = 'listening';
      };
      recognition.onresult = (event) => {
        if (session !== current) return;
        if (options.contextKey() !== current.context) { cancel(); return; }
        // 结果列表包含全部片段，按 resultIndex 只读取变化部分并替换临时转写。
        const text = readTranscript(current, event);
        if (!text) return;
        // 本轮原稿固定，听写中重复片段无需拼回全文。停止时仍要对照实际草稿判断是否续期。
        const repeated = text === current.lastWrittenTranscript;
        if (repeated && phase.value === 'listening') return;
        // 旧发送回执可能在听写启动后清稿，首个非空结果才固定正文和分隔符。
        if (current.draftPrefix === undefined) {
          const draft = options.readDraft();
          current.draftPrefix = draft && !/\s$/.test(draft) ? draft + ' ' : draft;
        }
        const nextDraft = current.draftPrefix + text;
        if (phase.value === 'starting') {
          clearTimeout(transitionTimer);
          transitionTimer = undefined;
          phase.value = 'listening';
        } else if (phase.value === 'stopping' && nextDraft !== options.readDraft()) {
          // 停止后的结果仍可能分批送达，有进展时继续等待最终确认。
          waitForTransition();
        }
        if (repeated) return;
        current.lastWrittenTranscript = text;
        options.writeDraft(nextDraft);
      };
      recognition.onerror = (event) => {
        if (session !== current) return;
        if (options.contextKey() !== current.context) { cancel(); return; }
        cancel();
        if (event.error !== 'aborted') error.value = errorMessage(event.error);
      };
      recognition.onend = () => {
        if (session !== current) return;
        clearTimeout(transitionTimer);
        transitionTimer = undefined;
        session = null;
        phase.value = 'idle';
        releaseRecognition(current.recognition);
      };
      // 在调用浏览器前计时，同步回调也能正确清理；正常听写没有时长限制。
      waitForTransition();
      recognition.start();
      return session === current;
    } catch {
      cancel();
      error.value = '浏览器未能启动语音识别，请重试或使用键盘的麦克风。';
      return false;
    }
  }

  function stop() {
    const current = session;
    if (!current) return;
    if (options.contextKey() !== current.context) { cancel(); return; }
    if (phase.value !== 'listening') { cancel(); return; }
    phase.value = 'stopping';
    waitForTransition();
    try { current.recognition.stop(); }
    catch { cancel(); }
  }

  onScopeDispose(clear);
  return { supported, phase, busy, error, start, stop, cancel, clear };
}
