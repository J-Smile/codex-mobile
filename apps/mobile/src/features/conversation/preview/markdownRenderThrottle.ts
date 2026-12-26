export const markdownStreamRenderDelay = 100;

export function createMarkdownRenderScheduler(initial: string, render: (value: string) => void, delay = markdownStreamRenderDelay) {
  let rendered = initial;
  let latest = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (latest === rendered) return;
    rendered = latest;
    render(rendered);
  }

  function update(value: string, delayed: boolean) {
    latest = value;
    if (!delayed) {
      flush();
      return;
    }
    if (timer === undefined) timer = setTimeout(flush, delay);
  }

  function dispose() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  return { update, flush, dispose };
}
