import { nextTick, onScopeDispose, ref, watch } from 'vue';

// 原文保持完整，只让新收到的正文分段呈现；历史、更正和减少动态效果直接显示。
export function useStreamText(source: () => string, streaming: () => boolean, rendered: () => void, arrive = false) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const text = ref(arrive && !reduced.matches && !document.hidden ? '' : source());
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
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
    const remainingSteps = Math.max(1, Math.ceil((deadline - Date.now()) / 32) + 1);
    if (remainingSteps === 1) { update(next); return; }
    const end = text.value.length + Math.max(1, Math.ceil((next.length - text.value.length) / remainingSteps));
    const part = segments.segment(next).containing(end - 1)!;
    const length = part.index + part.segment.length;
    update(next.slice(0, length));
    if (length < next.length) timer = setTimeout(reveal, 32);
  }
  watch([source, streaming], ([next, active], previous) => {
    if (reduced.matches || document.hidden || !next.startsWith(text.value)
      || (!active && !previous?.[1] && !timer && !arrive)) { finish(); return; }
    if (next === text.value) { finish(); return; }
    if (timer) return;
    // 新段落首片用六帧进入，持续增量仍在 128ms 内追上；忙过截止点直接补齐。
    deadline = Date.now() + (arrive && !text.value ? 192 : 128);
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
