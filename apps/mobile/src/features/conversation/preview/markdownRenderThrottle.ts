export const markdownStreamRenderDelay = 100;

// 只登记尚未排版的长回复。查找定位和页面重新可见时，共用一次提前刷新。
const pending = new Set<() => void>();

export function flushPendingMarkdown() {
  if (globalThis.document?.hidden) return;
  for (const flush of pending) flush();
}

export function createMarkdownRenderScheduler(initial: string, render: (value: string) => void, delay = markdownStreamRenderDelay) {
  let rendered = initial;
  let latest = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function dispose() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.delete(flush) && !pending.size) {
      globalThis.document?.removeEventListener('visibilitychange', flushPendingMarkdown);
    }
  }

  function flush() {
    dispose();
    if (latest === rendered) return;
    rendered = latest;
    render(rendered);
  }

  function update(value: string, delayed: boolean) {
    latest = value;
    if (!delayed || latest === rendered) {
      flush();
      return;
    }
    if (pending.has(flush)) return;
    if (!pending.size) globalThis.document?.addEventListener('visibilitychange', flushPendingMarkdown);
    pending.add(flush);
    if (!globalThis.document?.hidden) {
      timer = setTimeout(() => {
        if (!globalThis.document?.hidden) flush();
      }, delay);
    }
  }

  return { update, flush, dispose };
}
