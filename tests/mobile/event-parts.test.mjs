import test from 'node:test';
import assert from 'node:assert/strict';
import { eventParts, desktopEvents } from '../../apps/mobile/src/desktopEvents.ts';

test('大事件只在完整后应用，中文、emoji、组合字素和 JSON 转义保持原样', () => {
  const source = { text: '中文👩🏽‍💻é\n\\"'.repeat(10000), checkpoint: 'epoch:2' };
  const json = JSON.stringify(source), decoder = eventParts();
  const slices = Array.from({ length: Math.ceil(json.length / 1024) }, (_, i) => json.slice(i * 1024, (i + 1) * 1024));
  for (const [index, data] of slices.entries()) {
    const last = index === slices.length - 1;
    const result = decoder.receive('event-part', JSON.stringify({ event: 'snapshot', index, last, data }));
    if (!last) assert.equal(result, undefined);
    else assert.deepEqual(JSON.parse(result.data), source);
  }
  assert.deepEqual(decoder.receive('heartbeat', '{}'), { type: 'heartbeat', data: '{}' });
});

test('缺片、重复和交错更新不应用，重连清理半份数据后可建立新基线', () => {
  const decoder = eventParts();
  const part = (index, last = false) => JSON.stringify({ event: 'snapshot', index, last, data: '{' });
  decoder.receive('event-part', part(0));
  assert.throws(() => decoder.receive('event-part', part(2)), /顺序/);
  assert.throws(() => decoder.receive('update', '{}'), /不完整/);
  decoder.reset();
  assert.deepEqual(decoder.receive('snapshot', '{}'), { type: 'snapshot', data: '{}' });
});

test('大基线中途断线只恢复最后完整版本，半份正文不触发业务更新', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = globalThis.document;
  globalThis.document = { querySelector: () => null };
  t.after(() => { globalThis.document = old; });
  const requests = [], sources = [], received = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(new Headers(options.headers));
    return new Response(new ReadableStream({ start(controller) { sources.push(controller); } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const stream = desktopEvents(() => '/api/events?scope=thread&parts=1');
  t.after(() => stream.close());
  stream.addEventListener('snapshot', event => received.push(JSON.parse(event.data)));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const send = text => sources.at(-1).enqueue(Buffer.from(text));
  await settle();
  send('id: first\nevent: snapshot\ndata: {"checkpoint":"first"}\n\n');
  send('event: event-part\ndata: ' + JSON.stringify({ event: 'snapshot', index: 0, last: false, data: '{"checkpoint":' }) + '\n\n');
  sources[0].close();
  await settle();
  assert.deepEqual(received, [{ checkpoint: 'first' }]);
  t.mock.timers.tick(800);
  await settle();
  assert.equal(requests[1].get('last-event-id'), 'first');
  send('event: event-part\ndata: ' + JSON.stringify({ event: 'snapshot', index: 0, last: false, data: '{"checkpoint":' }) + '\n\n');
  sources[1].close();
  await settle();
  t.mock.timers.tick(1_599);
  await settle();
  assert.equal(requests.length, 2, '只收到半份数据不能重置重试间隔');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(requests[2].get('last-event-id'), 'first');
  send('id: second\nevent: event-part\ndata: ' + JSON.stringify({ event: 'snapshot', index: 0, last: true, data: '{"checkpoint":"second","text":"完整"}' }) + '\n\n');
  await settle();
  assert.deepEqual(received.at(-1), { checkpoint: 'second', text: '完整' });
});
