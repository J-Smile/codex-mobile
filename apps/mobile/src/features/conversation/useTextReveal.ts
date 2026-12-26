import { onScopeDispose, watch } from 'vue';

const duration = 720;
let segments: Intl.Segmenter | undefined;

// 只记录尚在淡入的新文字范围；完整正文始终由原 Markdown 渲染器一次排版。
export function useTextReveal(streaming: () => boolean, live: () => boolean, finish: () => void, arrive = false) {
  let previous: string | undefined;
  let wasStreaming = streaming();
  let ranges: { start: number; end: number; at: number }[] = [];
  let reduced: MediaQueryList | undefined;
  let release: (() => void) | undefined;
  function settle() {
    ranges = [];
    finish();
  }
  // 续写期间只保留一个清理任务，末段结束后释放监听。
  function listen(media: MediaQueryList) {
    const interrupted = () => { if (media.matches || document.hidden) settle(); };
    media.addEventListener('change', interrupted);
    document.addEventListener('visibilitychange', interrupted);
    const stop = watch(live, connected => { if (!connected) settle(); });
    function expire() {
      const remaining = (ranges.at(-1)?.at ?? 0) + duration - Date.now();
      if (remaining > 0) timer = setTimeout(expire, remaining);
      else {
        if (ranges.length) settle();
        release?.();
      }
    }
    let timer = setTimeout(expire, duration);
    return () => {
      clearTimeout(timer);
      stop();
      media.removeEventListener('change', interrupted);
      document.removeEventListener('visibilitychange', interrupted);
      reduced = undefined;
      release = undefined;
    };
  }
  onScopeDispose(() => release?.());
  return (received: string) => {
    // Markdown 段尾的换行不属于已读正文，否则同段续写会被误判为更正。
    const text = received.trimEnd();
    const active = streaming();
    const offset = previous?.length ?? 0;
    const append = previous === undefined || text.startsWith(previous);
    const animate = append && text.length > offset && (previous === undefined ? arrive : active || wasStreaming);
    previous = text;
    wasStreaming = active;
    if (!animate && !ranges.length) return [];
    reduced ??= matchMedia('(prefers-reduced-motion: reduce)');
    if (!append || !live() || document.hidden || reduced.matches) {
      ranges = [];
      return [];
    }
    release ??= listen(reduced);
    const now = Date.now();
    ranges = ranges.filter(range => now - range.at < duration);
    if (animate) {
      // 组合字符跨片段到达时淡入整个字素，不拆开 emoji 或重音符号。
      let start = 0;
      if (offset) {
        segments ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
        start = segments.segment(text).containing(offset)!.index;
      }
      while (ranges.length && ranges.at(-1)!.start >= start) ranges.pop();
      const last = ranges.at(-1);
      if (last) last.end = Math.min(last.end, start);
      ranges.push({ start, end: text.length, at: now });
    }
    return ranges.map(range => ({ start: range.start, end: range.end, elapsed: now - range.at }));
  };
}
