import { desktopFetch, relayMode } from './transport.ts';
import { readSse } from './sse.ts';

// 同一订阅只暂存一份更新，完整组装后才交给业务层；重连丢弃半份基线。
export function eventParts() {
  let parts: string[] = [];
  let name = '';
  return {
    reset() { parts = []; name = ''; },
    receive(type: string, data: string): { type: string; data: string } | undefined {
      if (type !== 'event-part') {
        if (parts.length) throw new Error('消息分块不完整。');
        return { type, data };
      }
      const part = JSON.parse(data) as { event: string; index: number; last: boolean; data: string };
      if (part.index !== parts.length || typeof part.data !== 'string' || typeof part.last !== 'boolean'
        || typeof part.event !== 'string' || part.event === 'event-part' || (parts.length && name !== part.event)) {
        throw new Error('消息分块顺序无效。');
      }
      name = part.event;
      parts.push(part.data);
      if (!part.last) return;
      const result = { type: name, data: parts.join('') };
      JSON.parse(result.data);
      this.reset();
      return result;
    },
  };
}

export function desktopEvents(url: string | (() => string)) {
  if (!relayMode() && typeof url === 'string') {
    const source = new EventSource(url);
    const parts = eventParts();
    source.addEventListener('error', () => parts.reset());
    source.addEventListener('event-part', event => {
      try {
        const value = parts.receive('event-part', (event as MessageEvent).data);
        if (value) source.dispatchEvent(new MessageEvent(value.type, { data: value.data }));
      } catch {
        source.close();
        source.dispatchEvent(new Event('error'));
      }
    });
    return source;
  }
  const target = new EventTarget();
  const controller = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 800;
  let lastEventId = '';
  const current = {
    addEventListener: target.addEventListener.bind(target),
    onerror: null as (() => void) | null,
    // 自动恢复包括退避和等待首个完整事件，不能在收到 HTTP 响应头时就结束。
    get retrying() { return retry !== undefined; },
    close() { clearTimeout(retry); controller.abort(); },
  };
  async function consume() {
    const parts = eventParts();
    const request = new AbortController();
    const abort = () => request.abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    let timeout = setTimeout(abort, 35_000);
    try {
      const response = await desktopFetch(typeof url === 'function' ? url() : url, {
        signal: request.signal,
        ...(lastEventId ? { headers: { 'last-event-id': lastEventId } } : {}),
      });
      clearTimeout(timeout);
      timeout = setTimeout(abort, 45_000);
      for await (const { type, data, id } of readSse(response)) {
        if (controller.signal.aborted) return;
        clearTimeout(timeout);
        timeout = setTimeout(abort, 45_000);
        const complete = parts.receive(type, data);
        if (!complete) continue;
        if (complete.type !== 'heartbeat') {
          retry = undefined;
          if (complete.type !== 'scope-error' && complete.type !== 'desktop-error') delay = 800;
        }
        target.dispatchEvent(new MessageEvent(complete.type, { data: complete.data }));
        if (id !== undefined) lastEventId = id;
        if (controller.signal.aborted) return;
      }
    } catch {
      // 保持 EventSource 的断线语义，由现有聊天逻辑确认配对是否仍有效。
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', abort);
      request.abort();
    }
    if (controller.signal.aborted) return;
    current.onerror?.();
    if (controller.signal.aborted) return;
    retry = setTimeout(consume, delay);
    delay = Math.min(delay * 2, 5_000);
  }
  void consume();
  return current;
}
