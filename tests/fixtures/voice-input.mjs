export function trackTransitionTimers(t) {
  // 超时回调本身会忽略旧会话，直接检查计时器是否已被清除。
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    timers.set(callback, delay);
    return callback;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  return timers;
}
