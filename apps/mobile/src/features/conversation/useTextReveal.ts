import { onScopeDispose, watch } from 'vue';

// 只记录尚在淡入的新文字范围；完整正文始终由原 Markdown 渲染器一次排版。
export function useTextReveal(streaming: () => boolean, live: () => boolean, finish: () => void, arrive = false) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let previous: string | undefined;
  let wasStreaming = streaming();
  let ranges: { start: number; end: number; at: number }[] = [];
  function settle() { ranges = []; finish(); }
  function preferenceChanged() { if (reduced.matches || document.hidden) settle(); }
  reduced.addEventListener('change', preferenceChanged);
  document.addEventListener('visibilitychange', preferenceChanged);
  watch(live, connected => { if (!connected) settle(); });
  onScopeDispose(() => {
    reduced.removeEventListener('change', preferenceChanged);
    document.removeEventListener('visibilitychange', preferenceChanged);
  });
  return (received: string) => {
    // Markdown 段尾的换行不属于已读正文，否则同段续写会被误判为更正。
    const text = received.trimEnd();
    const now = Date.now();
    const active = streaming();
    const append = previous === undefined || text.startsWith(previous);
    const animate = previous === undefined ? arrive : active || wasStreaming;
    ranges = ranges.filter(range => now - range.at < 720);
    if (!live() || reduced.matches || document.hidden || !append) ranges = [];
    else if (animate && text.length > (previous?.length ?? 0)) {
      // 组合字符跨片段到达时淡入整个字素，不拆开 emoji 或重音符号。
      const start = segments.segment(text).containing(previous?.length ?? 0)!.index;
      ranges = ranges.filter(range => range.start < start);
      for (const range of ranges) range.end = Math.min(range.end, start);
      ranges.push({ start, end: text.length, at: now });
    }
    previous = text;
    wasStreaming = active;
    return ranges.map(range => ({ start: range.start, end: range.end, elapsed: now - range.at }));
  };
}
