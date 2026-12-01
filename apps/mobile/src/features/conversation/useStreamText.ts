import { nextTick, onScopeDispose, ref, watch } from 'vue';

// 原文保持完整，只让新收到的正文分段呈现；历史、更正和减少动态效果直接显示。
export function useStreamText(source: () => string, streaming: () => boolean, rendered: () => void, arrive = false) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const text = ref(arrive && !reduced.matches && !document.hidden ? '' : source());
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let steps = 0;
  let disposed = false;

  function update(next: string) {
    if (text.value === next) return;
    text.value = next;
    void nextTick(() => { if (!disposed) rendered(); });
  }
  function finish() {
    clearTimeout(timer);
    timer = undefined;
    update(source());
  }
  function reveal() {
    timer = undefined;
    const next = source();
    const end = text.value.length + Math.max(1, Math.ceil((next.length - text.value.length) / steps--));
    let length = text.value.length;
    for (const part of segments.segment(next.slice(length))) {
      length += part.segment.length;
      if (length >= end) break;
    }
    update(next.slice(0, length));
    if (length < next.length) timer = setTimeout(reveal, 32);
  }
  watch([source, streaming], ([next, active], previous) => {
    if (reduced.matches || document.hidden || !next.startsWith(text.value)
      || (!active && !previous?.[1] && !timer && !arrive)) { finish(); return; }
    if (next === text.value || timer) return;
    // 每批最多约 384ms 追上实际输出，避免长回复留下漫长的打字等待。
    steps = 12;
    timer = setTimeout(reveal, 32);
  }, { immediate: true });
  function preferenceChanged() { if (reduced.matches || document.hidden) finish(); }
  reduced.addEventListener('change', preferenceChanged);
  document.addEventListener('visibilitychange', preferenceChanged);
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    reduced.removeEventListener('change', preferenceChanged);
    document.removeEventListener('visibilitychange', preferenceChanged);
  });
  return text;
}
