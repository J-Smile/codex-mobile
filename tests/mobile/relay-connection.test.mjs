import assert from 'node:assert/strict';
import test from 'node:test';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { createPhoneIdentity, RelayConnection } from '../../apps/mobile/src/features/relay/connection.ts';
import { readSse, SseReadError } from '../../apps/mobile/src/sse.ts';
import { bindRelayDesktop, RelayError } from '../../apps/mobile/src/transport.ts';
import { request } from '../../apps/mobile/src/api.ts';
import { desktopEvents } from '../../apps/mobile/src/desktopEvents.ts';

const settle = () => new Promise(resolve => setImmediate(resolve));

test('SSE 自动重连传递最后事件版本，心跳不抹掉版本，重试沿原退避', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const originalDocument = globalThis.document;
  globalThis.document = { querySelector: () => null };
  t.after(() => { globalThis.document = originalDocument; });
  const calls = [], sources = [], received = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, headers: new Headers(options.headers) });
    let controller;
    const body = new ReadableStream({ start(value) { controller = value; } });
    sources.push(controller);
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  const stream = desktopEvents(() => '/api/events?scope=thread&threadId=fixture&checkpoint=old');
  t.after(() => stream.close());
  stream.addEventListener('update', event => received.push(JSON.parse(event.data)));
  await settle();
  sources[0].enqueue(Buffer.from('id: epoch:2\nevent: update\ndata: {"checkpoint":"epoch:2"}\n\nevent: heartbeat\ndata: {}\n\n'));
  sources[0].close();
  await settle();
  assert.deepEqual(received, [{ checkpoint: 'epoch:2' }]);
  t.mock.timers.tick(799);
  await settle();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(calls[1].headers.get('last-event-id'), 'epoch:2');
  sources[1].enqueue(Buffer.from('id:\nevent: ready\ndata: {}\n\n'));
  sources[1].close();
  await settle();
  t.mock.timers.tick(800);
  await settle();
  assert.equal(calls[2].headers.has('last-event-id'), false, '空 id 按 SSE 协议清除恢复位置');
});

const origin = 'http://localhost';
const transportError = { message: /无法通过云中转连接电脑/ };
const integrityError = { message: /加密连接校验失败/ };
const packetTypes = {
  auth: 1, authenticated: 2, request: 3, requestData: 4, cancel: 5, response: 6, responseData: 7, responseEnd: 8, responseNext: 10,
};
const networkReset = () => new TypeError('fixture network reset');

function relay(t, {
  startup, sessionStatus, accountExpired, disconnect, uploadGate, uploadStarted, cancelled,
  responseGate, responseCredit, eventHeaders, firstFrame, authorization, native,
  desktopId = 'a'.repeat(64), routes, onNavigation,
} = {}) {
  const desktop = new Noise('IK', false).s;
  const identity = createPhoneIdentity();
  const sessionHeaders = [];
  const connection = new RelayConnection({
    authorization,
    id: desktopId, publicKey: desktop.publicKey.toString('hex'), name: '隔离电脑', phone: identity,
  }, origin, accountExpired);
  const requests = [], requestHeads = [], packets = [], batches = [], batchPackets = [], uploads = new Map();
  let attempts = 0;
  let session;
  const sources = [];
  if (native) {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
    globalThis.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        this.url = url.href;
        sources.push(this);
        session.controller = {
          enqueue: bytes => this.dispatchEvent(new MessageEvent('frame', { data: bytes.toString('base64url') })),
          error: () => this.onerror(),
          close: () => this.onerror(),
        };
        if (startup !== 'waiting') queueMicrotask(() => this.ready());
      }
      ready() {
        this.dispatchEvent(new MessageEvent('ready', { data: 'c'.repeat(32) }));
        this.dispatchEvent(new MessageEvent('heartbeat', { data: '0' }));
      }
      close() { this.closed = true; }
    };
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'EventSource', original);
      else delete globalThis.EventSource;
    });
  }
  t.after(() => connection.close());

  async function handleFetch(url, options) {
    if (url.pathname.endsWith('/session')) {
      sessionHeaders.push(new Headers(options.headers));
      const attempt = ++attempts;
      if (attempt === 1 && sessionStatus) return new Response(null, { status: sessionStatus });
      if (attempt === 1 && startup === 'fetch-rejection') throw networkReset();
      if (attempt === 1 && startup === 'html-response') {
        return new Response('<p>Proxy response</p>', { headers: { 'content-type': 'text/html' } });
      }
      if (attempt === 1 && startup === 'ready-eof') {
        return new Response('', { headers: { 'content-type': 'text/event-stream' } });
      }
      const handshake = new Noise('IK', false, desktop);
      handshake.initialise(Buffer.from('codex-mobile-relay/v1'));
      if (native && startup !== 'legacy') {
        session = { attempt, handshake };
        return Response.json({ streamId: startup === 'bad-stream' ? '../invalid' : String(attempt).padStart(32, '0') });
      }
      const stream = new ReadableStream({
        start(controller) {
          session = {
            attempt, handshake,
            controller: {
              enqueue: batch => controller.enqueue(Buffer.from('event: frame\ndata: ' + batch.toString('base64url') + '\n\n')),
              error: error => controller.error(error),
              close: () => controller.close(),
            },
          };
          const id = 'c'.repeat(32);
          controller.enqueue(Buffer.from('event: ready\ndata: ' + id + '\n\n'));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }

    const current = session;
    const { attempt, handshake, controller } = current;
    function sendFrame(...frames) {
      controller.enqueue(Buffer.concat(frames.map(encrypted => {
        const frame = Buffer.alloc(2 + encrypted.length);
        frame.writeUInt16BE(encrypted.length);
        frame.set(encrypted, 2);
        return frame;
      })));
    }
    function send(kind, id, first = '', ...more) {
      sendFrame(...[first, ...more].map(value => {
        const message = Buffer.alloc(5 + Buffer.byteLength(value));
        message[0] = kind;
        message.writeUInt32BE(id, 1);
        message.write(value, 5);
        return current.outgoing.encrypt(message);
      }));
    }

    const batch = Buffer.from(options.body);
    batches.push(batch.length);
    let uploaded = false, credited = false;
    const kinds = [];
    batchPackets.push(kinds);
    for (let start = 0; start < batch.length;) {
      const end = start + 2 + batch.readUInt16BE(start);
      const encrypted = batch.subarray(start + 2, end);
      start = end;
      if (!current.incoming) {
        assert.equal(handshake.recv(encrypted).length, 0);
        if (attempt === 1 && startup === 'handshake-read-rejection') controller.error(networkReset());
        else if (attempt === 1 && startup === 'handshake-eof') controller.close();
        else {
          const response = Buffer.from(handshake.send());
          if (attempt === 1 && startup === 'handshake-tampering') response[response.length - 1] ^= 1;
          sendFrame(response);
          current.incoming = new Cipher(handshake.rx);
          current.outgoing = new Cipher(handshake.tx);
        }
        continue;
      }
      const plaintext = current.incoming.decrypt(encrypted);
      const kind = plaintext[0];
      kinds.push(kind);
      const id = plaintext.readUInt32BE(1);
      packets.push({ kind, id, bytes: plaintext.length - 5, payload: kind === packetTypes.requestData ? plaintext.subarray(5) : undefined });
      if (kind === packetTypes.auth) {
        if (attempt === 1 && startup === 'auth-eof') controller.close();
        else send(packetTypes.authenticated, 0, attempt === 1 && startup === 'revoked' ? 'revoked' : 'ok');
        continue;
      }
      if (kind === packetTypes.requestData) {
        const upload = uploads.get(id);
        if (!upload) continue;
        uploaded = true;
        upload.received += plaintext.length - 5;
        if (upload.received === upload.length) {
          send(packetTypes.response, id, JSON.stringify({ status: 201, headers: {} }));
          send(packetTypes.responseEnd, id);
        }
        continue;
      }
      if (kind === 5) { uploads.delete(id); cancelled?.(); continue; }
      if (kind === 10 && responseGate) {
        credited = true;
        const count = plaintext[5];
        for (let index = 0; index < count; index++) send(packetTypes.responseData, id, 'next');
        responseCredit?.(count);
        continue;
      }
      if (kind !== packetTypes.request) continue;
      const head = JSON.parse(plaintext.subarray(5));
      const { method, path } = head;
      requestHeads.push(head);
      requests.push({ attempt, method, path });
      if (path === '/api/images') {
        uploads.set(id, { length: head.length, received: 0 });
      } else if ((path === '/api/download' || path === '/api/images/fixture.png') && responseGate) {
        send(packetTypes.response, id, JSON.stringify({ status: 200, headers: {} }));
        for (let index = 0; index < 8; index++) send(packetTypes.responseData, id, 'initial');
      } else if (path.split('?')[0].endsWith('/events')) {
        if (eventHeaders) await eventHeaders;
        send(packetTypes.response, id, JSON.stringify({ status: 200, headers: { 'content-type': 'text/event-stream' } }));
        if (firstFrame) await firstFrame;
        if (native) {
          const snapshot = 'event: snapshot\ndata: ' + 'x'.repeat(12_427) + '\n\n';
          assert.equal(snapshot.length, 12_451);
          send(packetTypes.responseData, id, snapshot.slice(0, 7680), snapshot.slice(7680));
        } else {
          send(packetTypes.responseData, id, 'event: snapshot\ndata: {"ok":true}\n\n');
        }
      } else if (method === 'POST' && attempt === 1 && disconnect) {
        if (disconnect === 'eof') controller.close();
        else if (disconnect === 'network-reset') controller.error(networkReset());
        else if (disconnect === 'tampering') sendFrame(Buffer.alloc(21));
        else if (disconnect === 'invalid-response') send(255, id);
      } else {
        const reply = (status, body) => {
          send(packetTypes.response, id, JSON.stringify({ status, headers: { 'content-type': 'application/json' } }));
          send(packetTypes.responseData, id, JSON.stringify(body));
          send(packetTypes.responseEnd, id);
        };
        if (onNavigation && method === 'POST' && path.endsWith('/open')) onNavigation(reply);
        else reply(200, { connected: true });
      }
    }
    if (uploaded) { uploadStarted?.(); await uploadGate; }
    if (credited) await responseGate;
    return new Response(null, { status: 204 });
  }
  if (routes) {
    routes.set(`/relay/mobile/${desktopId}/session`, handleFetch);
    routes.set(`/relay/mobile/${desktopId}/send`, handleFetch);
  } else t.mock.method(globalThis, 'fetch', handleFetch);

  return { connection, identity, sessionHeaders, requests, requestHeads, packets, batches, batchPackets, sources, attempts: () => attempts };
}

test('原生下行共用握手，收齐两帧大回复，断流关闭旧流且不重发写入', async t => {
  const f = relay(t, { native: true, authorization: 'account', disconnect: 'network-reset' });
  const [status, events] = await Promise.all([
    f.connection.request('/api/session'),
    f.connection.request('/api/threads/fixture/events').then(readSse),
  ]);
  assert.deepEqual(await status.json(), { connected: true });
  assert.deepEqual((await events.next()).value, { type: 'snapshot', data: 'x'.repeat(12_427) });
  assert.equal(f.attempts(), 1);
  assert.match(f.sessionHeaders[0].get('accept'), /^application\/json/);
  assert.equal(f.sessionHeaders[0].get('x-codex-client-key'), Buffer.from(f.identity.publicKey).toString('hex'));
  assert.equal(f.sources[0].url, origin + '/relay/mobile/' + 'a'.repeat(64) + '/events/' + '1'.padStart(32, '0'));
  await Promise.all([
    assert.rejects(events.next(), SseReadError),
    assert.rejects(f.connection.request('/api/threads/fixture/turns', { method: 'POST' }), transportError),
  ]);
  assert.ok(f.sources[0].closed);
  assert.equal(f.sources.length, 1);
  assert.deepEqual(await (await f.connection.request('/api/session')).json(), { connected: true });
  assert.equal(f.sources.length, 2);
  assert.notEqual(f.sources[1].url, f.sources[0].url);
  assert.equal(f.requests.filter(item => item.method === 'POST').length, 1);
  f.connection.close();
  assert.ok(f.sources[1].closed);
});

test('通知唤醒时复用有心跳的连接，后台静默后目标聊天直接使用新连接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const f = relay(t, { native: true });
  const previous = readSse(await f.connection.request('/api/threads/old/events'));
  await previous.next();
  t.mock.timers.tick(14_000);
  f.sources[0].dispatchEvent(new MessageEvent('heartbeat', { data: '0' }));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2_000);
  f.connection.resume();
  assert.equal(f.connection.hasTunnel, true);
  t.mock.timers.tick(14_000);
  f.connection.resume();
  assert.equal(f.sources[0].closed, true);
  const target = readSse(await f.connection.request('/api/threads/target/events'));
  assert.equal((await target.next()).value.type, 'snapshot');
  assert.deepEqual(f.requests.map(({ attempt, path }) => [attempt, path]), [
    [1, '/api/threads/old/events'], [2, '/api/threads/target/events'],
  ]);
});

test('回前台保留已收到响应头但仍在等待第一帧的聊天订阅', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const frame = Promise.withResolvers();
  t.after(frame.resolve);
  const f = relay(t, { native: true, firstFrame: frame.promise });
  const events = readSse(await f.connection.request('/api/threads/target/events'));
  t.mock.timers.tick(16_000);
  f.connection.resume();
  assert.equal(f.connection.hasTunnel, true);
  frame.resolve();
  assert.equal((await events.next()).value.type, 'snapshot');
  assert.equal(f.attempts(), 1);
});

test('聊天已有快照但下载未读完时保留连接，取消下载后才重建静默隧道', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const { connection, requests } = relay(t, { responseGate: Promise.resolve() });
  const events = readSse(await connection.request('/api/threads/fixture/events'));
  assert.equal((await events.next()).value.type, 'snapshot');
  const reader = (await connection.request('/api/download')).body.getReader();
  assert.equal((await reader.read()).done, false);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(16_000);
  connection.resume();
  assert.equal(connection.hasTunnel, true);
  assert.equal((await reader.read()).done, false);

  await reader.cancel();
  connection.resume();
  assert.equal(connection.hasTunnel, false);
  await assert.rejects(events.next(), SseReadError);
  assert.equal((await connection.request('/api/session')).status, 200);
  assert.deepEqual(requests.map(({ attempt, path }) => [attempt, path]), [
    [1, '/api/threads/fixture/events'], [1, '/api/download'], [2, '/api/session'],
  ]);
});

test('新版网页直接消费旧中转返回的 SSE，不另开连接', async t => {
  const f = relay(t, { native: true, startup: 'legacy' });
  assert.deepEqual(await (await f.connection.request('/api/session')).json(), { connected: true });
  assert.equal(f.attempts(), 1);
  assert.equal(f.sources.length, 0);
});

test('原生下行在握手期间断开或配对被撤销时释放连接，保留各自的错误', async t => {
  for (const startup of ['handshake-eof', 'revoked']) {
    await t.test(startup, async t => {
      const f = relay(t, { native: true, startup });
      await assert.rejects(f.connection.request('/api/session'), startup === 'revoked' ? { status: 401 } : transportError);
      assert.ok(f.sources[0].closed);
      assert.equal(f.connection.hasTunnel, false);
      assert.equal(f.requests.length, 0);
    });
  }
});

test('无效流编号和等待 ready 时取消均不发握手或另开隧道', async t => {
  for (const startup of ['bad-stream', 'waiting']) {
    await t.test(startup, async t => {
      const f = relay(t, { native: true, startup });
      const rejected = assert.rejects(f.connection.request('/api/session'), transportError);
      if (startup === 'waiting') {
        await new Promise(resolve => setImmediate(resolve));
        f.connection.close();
        assert.ok(f.sources[0].closed);
      }
      await rejected;
      if (startup === 'bad-stream') assert.equal(f.sources.length, 0);
      assert.equal(f.attempts(), 1);
      assert.deepEqual(f.batches, []);
    });
  }
});

test('窗口确认已送达但HTTP回执未返回时，继续消费会立即补充下一份额度', async t => {
  const gate = Promise.withResolvers(), granted = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { connection, packets, batchPackets } = relay(t, { responseGate: gate.promise, responseCredit: granted.resolve });
  const response = await connection.request('/api/download');
  const reader = response.body.getReader();
  for (let index = 0; index < 4; index++) assert.equal((await reader.read()).done, false);
  const firstGrant = await granted.promise;
  assert.ok(firstGrant > 0 && firstGrant <= 8);
  // 排空初始窗口及服务器已按第一次确认发回的数据，POST仍被夹具扣住。
  for (let index = 4; index < 8 + firstGrant; index++) assert.equal((await reader.read()).done, false);
  const next = reader.read();
  assert.equal(packets.filter(packet => packet.kind === 10).length, 1, '单个在途POST保持');
  const control = connection.request('/api/session');
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.equal((await next).done, false);
  assert.deepEqual(await (await control).json(), { connected: true });
  await reader.cancel();
  assert.ok(packets.filter(packet => packet.kind === 10).length >= 2);
  assert.ok(batchPackets.some(kinds => kinds.includes(10) && kinds.includes(3)), '已消费窗口的确认应提前排队，与下一批控制请求一起发送');
});

test('上传等待回执时控制请求优先，取消只移除未加密片段且 nonce 连续', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const gate = Promise.withResolvers(), entered = Promise.withResolvers(), cancelled = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { connection, packets, attempts } = relay(t, {
    uploadGate: gate.promise, uploadStarted: entered.resolve, cancelled: cancelled.resolve,
  });
  await connection.request('/api/threads/fixture/events');
  const controller = new AbortController();
  const uploading = connection.request('/api/images', {
    method: 'POST', body: new Blob([new Uint8Array(256 * 1024)]), signal: controller.signal,
  });
  const stopped = assert.rejects(uploading, { name: 'AbortError' });
  await entered.promise;
  t.mock.timers.tick(16_000);
  connection.resume();
  assert.equal(connection.hasTunnel, true, '回前台不能中止在途上传');
  const before = packets.filter(packet => packet.kind === 4).length;
  assert.ok(before >= 1 && before <= 2, '单个上传批次不能占住全部窗口');
  const control = connection.request('/api/session');
  controller.abort();
  gate.resolve();
  assert.deepEqual(await (await control).json(), { connected: true });
  await Promise.all([stopped, cancelled.promise]);
  assert.equal(packets.filter(packet => packet.kind === 4).length, before);
  assert.equal(attempts(), 1, '控制调度不能通过重建加密连接绕过 nonce 顺序');
});

test('手机预取、测速和并发读取共用一次握手，取消测速后仍能正常发送', async t => {
  const { connection, attempts, requests, sessionHeaders } = relay(t);
  const session = connection.request('/api/session', { signal: new AbortController().signal });
  const probe = new AbortController();
  const cancelled = assert.rejects(connection.measureLatency(probe.signal), { name: 'AbortError' });
  const projects = connection.request('/api/projects');
  probe.abort();
  await cancelled;
  assert.deepEqual(await (await session).json(), { connected: true });
  assert.deepEqual(await (await projects).json(), { connected: true });
  assert.equal((await connection.request('/api/threads/fixture/messages', { method: 'POST', body: '{}' })).status, 200);
  assert.equal(attempts(), 1);
  assert.equal(sessionHeaders.length, 1);
  assert.deepEqual(requests.map(item => item.path).sort(), ['/api/projects', '/api/session', '/api/threads/fixture/messages']);
});

test('取消读取会撤回排队的窗口额度，已发请求只通知远端一次且不影响下一条消息', async t => {
  const gate = Promise.withResolvers(), granted = Promise.withResolvers();
  t.after(gate.resolve);
  const { connection, packets, attempts } = relay(t, { responseGate: gate.promise, responseCredit: granted.resolve });
  const reader = (await connection.request('/api/download')).body.getReader();
  for (let i = 0; i < 4; i++) await reader.read();
  const credits = await granted.promise;
  for (let i = 4; i < 8 + credits; i++) await reader.read();
  await new Promise(resolve => setImmediate(resolve));
  await reader.cancel();
  const next = connection.request('/api/threads/next/messages', { method: 'POST', body: '{}' });
  gate.resolve();
  assert.equal((await next).status, 200);
  assert.deepEqual(packets.filter(frame => frame.id === 1).map(frame => frame.kind), [packetTypes.request, packetTypes.responseNext, packetTypes.cancel]);
  assert.deepEqual(packets.filter(frame => frame.id === 2).map(frame => frame.kind), [packetTypes.request, packetTypes.requestData]);
  assert.equal(attempts(), 1);
});

test('实时订阅下跨批次的正文不串请求，边界字节和顺序完整', async t => {
  const { connection, batches, batchPackets, packets, requestHeads, attempts } = relay(t);
  const stream = await connection.request('/api/threads/fixture/events');
  const chunk = 8 * 1024 - 64;
  const bodies = ['a'.repeat(chunk - 1) + '字', 'b'.repeat(chunk * 8 + 1)];
  const responses = await Promise.all(bodies.map(body => connection.request('/api/images', { method: 'POST', body })));
  assert.deepEqual(responses.map(r => r.status), [201, 201]);
  for (const [index, body] of bodies.entries()) {
    const frames = packets.filter(item => item.id === index + 2);
    assert.equal(frames[0].kind, packetTypes.request);
    assert.equal(requestHeads[index + 1].length, Buffer.byteLength(body));
    assert.ok(frames.slice(1).every(item => item.kind === packetTypes.requestData && item.bytes <= chunk));
    assert.deepEqual(Buffer.concat(frames.slice(1).map(item => item.payload)), Buffer.from(body));
  }
  assert.ok(batches.every(size => size <= 16 * 1024));
  assert.ok(batchPackets.every(batch => batch.length <= 8));
  assert.equal(attempts(), 1);
  await stream.body.cancel();
});

test('排队时取消的短消息与空正文操作不会发出请求头、正文或取消帧', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  t.after(gate.resolve);
  const { connection, requests, batchPackets, attempts } = relay(t, {
    uploadGate: gate.promise, uploadStarted: entered.resolve,
  });
  const upload = connection.request('/api/images', { method: 'POST', body: new Blob(['fixture']) });
  await entered.promise;
  const controller = new AbortController();
  const stopped = [undefined, '{}'].map(body => assert.rejects(
    connection.request('/api/threads/fixture/messages', { method: 'POST', body, signal: controller.signal }),
    { name: 'AbortError' },
  ));
  const next = connection.request('/api/threads/next/messages', { method: 'POST', body: '{"prompt":"继续"}' });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await Promise.all(stopped);
  gate.resolve();
  assert.equal((await upload).status, 201);
  assert.equal((await next).status, 200);
  assert.deepEqual(requests.map(item => item.path), ['/api/images', '/api/threads/next/messages']);
  assert.deepEqual(batchPackets.at(-1), [packetTypes.request, packetTypes.requestData]);
  assert.equal(attempts(), 1);
});

test('上行回执失败只拒绝在途和排队请求，新隧道不重放旧消息', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  t.after(gate.resolve);
  const { connection, requests, attempts, packets } = relay(t, {
    uploadGate: gate.promise, uploadStarted: entered.resolve,
  });
  const uploading = assert.rejects(connection.request('/api/images', {
    method: 'POST', body: new Blob([new Uint8Array(100 * 1024)]),
  }), transportError);
  await entered.promise;
  const queued = assert.rejects(connection.request('/api/threads/fixture/messages', {
    method: 'POST', body: '{"prompt":"排队"}',
  }), transportError);
  await new Promise(resolve => setImmediate(resolve));
  const sent = packets.length;
  gate.reject(networkReset());
  await Promise.all([uploading, queued]);
  assert.equal(packets.length, sent);
  assert.equal(connection.hasTunnel, false);
  assert.equal((await connection.request('/api/session')).status, 200);
  assert.equal(attempts(), 2);
  assert.deepEqual(requests.map(item => [item.attempt, item.path]), [[1, '/api/images'], [2, '/api/session']]);
});

for (const [status, message] of [
  [401, /登录已过期/],
  [403, /同步电脑互访权限/],
  [404, /不在当前账号中，或暂时离线/],
  [409, /更新目标电脑/],
]) {
  test(`桌面互访并发读取共用一次建连拒绝（${status}），只有登录失效才通知账号过期`, async t => {
    useRelayPage(t);
    const accountExpired = t.mock.fn();
    const { connection, attempts, requests } = relay(t, { authorization: 'account', sessionStatus: status, accountExpired });
    t.after(bindRelayDesktop('account', 'fixture-desktop', connection.request.bind(connection)));
    await Promise.all([
      assert.rejects(request('/api/session'), { status, message }),
      assert.rejects(request('/api/projects'), { status, message }),
    ]);
    assert.equal(attempts(), 1);
    assert.equal(connection.hasTunnel, false);
    assert.equal(accountExpired.mock.callCount(), status === 401 ? 1 : 0);
    assert.deepEqual(requests, []);
    if (status === 401) return;

    assert.deepEqual(await request('/api/session'), { connected: true });
    assert.deepEqual(requests, [{ attempt: 2, method: 'GET', path: '/api/session' }]);
  });
}

test('切换电脑后旧会话迟到的 401 不触发新页面退出，当前会话仍报告过期', async t => {
  const sessions = [], expired = [];
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    const response = Promise.withResolvers();
    sessions.push({ ...response, signal });
    return response.promise;
  });
  const connect = id => new RelayConnection({ id }, origin, () => expired.push(id));
  const old = connect('old'), current = connect('current');
  const stopped = assert.rejects(old.request('/api/session'), transportError);
  sessions[0].resolve(new Response(null, { status: 401 }));
  old.close();
  const denied = assert.rejects(current.request('/api/session'), { status: 401 });
  sessions[1].resolve(new Response(null, { status: 401 }));
  await Promise.all([stopped, denied]);
  assert.equal(sessions[0].signal.aborted, true);
  assert.deepEqual(expired, ['current']);
});

test('实时订阅启停切换上传批次预算，取消订阅后恢复吞吐且 nonce 不重置', async t => {
  const { connection, batches, attempts } = relay(t, { responseGate: Promise.resolve() });
  async function upload() {
    const start = batches.length;
    const response = await connection.request('/api/images', { method: 'POST', body: new Blob([new Uint8Array(256 * 1024)]) });
    await response.arrayBuffer();
    return Math.max(...batches.slice(start));
  }
  assert.ok(await upload() > 16 * 1024, '没有实时订阅时恢复原较大批次');
  const stream = await connection.request('/api/threads/fixture/events');
  assert.ok(await upload() <= 16 * 1024, '实时订阅期间上传不能占住大批次');
  const download = await connection.request('/api/images/fixture.png');
  assert.ok(await upload() <= 8 * 1024, '实时正文与图片下载并发时，每批最多一片满额上传');
  await download.body.cancel();
  const resumed = await upload();
  assert.ok(resumed > 8 * 1024 && resumed <= 16 * 1024, '下载结束后恢复两片实时上传');
  await stream.body.cancel();
  assert.ok(await upload() > 16 * 1024, '最后订阅关闭后不残留低吞吐模式');
  assert.equal(attempts(), 1);
});

for (const path of ['/api/download', '/api/images/fixture.png']) {
  const image = path === '/api/images/fixture.png';
  const title = image ? '实时订阅和图片下载期间窗口确认先于后续上传单独发送'
    : '实时订阅期间两片上传与窗口确认共用16KiB批次，不增加密文队列或重置连接';
  test(title, async t => {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    t.after(() => gate.resolve());
    const { connection, batches, batchPackets, attempts } = relay(t, {
      uploadGate: gate.promise, uploadStarted: entered.resolve, responseGate: Promise.resolve(),
    });
    const events = await connection.request('/api/threads/fixture/events');
    const download = await connection.request(path);
    const reader = download.body.getReader();
    const upload = connection.request('/api/images', { method: 'POST', body: new Blob([new Uint8Array(256 * 1024)]) });
    await entered.promise;
    for (let index = 0; index < 4; index++) await reader.read();
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    assert.equal((await upload).status, 201);
    await reader.cancel();
    await events.body.cancel();
    const credit = batchPackets.findIndex(kinds => kinds.includes(packetTypes.responseNext));
    assert.ok(credit >= 0);
    if (image) {
      assert.ok(!batchPackets[credit].includes(packetTypes.requestData));
      assert.ok(batchPackets.slice(credit + 1).some(kinds => kinds.includes(packetTypes.requestData)));
    } else {
      assert.ok(batchPackets.some(kinds => kinds.includes(10) && kinds.filter(kind => kind === 4).length === 2));
    }
    assert.ok(batches.every(bytes => bytes <= 16 * 1024));
    assert.equal(attempts(), 1);
  });
}

function useRelayPage(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { querySelector: () => ({}) };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
}

function nativeSubscription(t, startup) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 清理按注册顺序执行，先取消订阅，避免关隧道时又触发会话检查。
  let stream;
  t.after(() => stream?.close());
  useRelayPage(t);
  const transport = relay(t, { native: true, startup });
  t.after(bindRelayDesktop('account', 'fixture-desktop', transport.connection.request.bind(transport.connection)));
  const path = '/api/threads/fixture/events?resume=1&parts=1';
  stream = desktopEvents(path);
  const snapshot = t.mock.fn();
  stream.addEventListener('snapshot', snapshot);
  stream.onerror = t.mock.fn(() => request('/api/session', { timeoutMs: 10_000 }));
  return { transport, path, stream, snapshot };
}

async function reconnectingSubscription(t) {
  const { transport, path, stream, snapshot } = nativeSubscription(t, 'waiting');
  await settle();
  transport.sources[0].ready();
  await settle();
  assert.equal(snapshot.mock.callCount(), 1);

  transport.sources[0].onerror();
  await settle();
  assert.equal(transport.sources[0].closed, true);
  assert.equal(transport.sources.length, 2);
  assert.equal(stream.onerror.mock.callCount(), 1);
  t.mock.timers.tick(800);
  await settle();
  assert.equal(stream.retrying, true);
  assert.equal(transport.attempts(), 2);
  assert.deepEqual(transport.requests.map(entry => entry.path), [path]);

  return { transport, path, stream, snapshot };
}

test('原生下行断开后会话检查仍在等待 ready，订阅到期重试共用这次重连', async t => {
  const { transport, path, stream, snapshot } = await reconnectingSubscription(t);
  transport.sources[1].ready();
  await settle();
  assert.deepEqual(await stream.onerror.mock.calls[0].result, { connected: true });
  assert.equal(stream.retrying, false);
  assert.equal(snapshot.mock.callCount(), 2);
  assert.equal(transport.attempts(), 2);
  assert.deepEqual(transport.requests.filter(entry => entry.attempt === 2).map(entry => entry.path).sort(), ['/api/session', path]);
});

test('共享重连中的会话检查超时只撤回自身，隧道就绪后仍恢复订阅', async t => {
  const { transport, path, stream, snapshot } = await reconnectingSubscription(t);
  const expired = assert.rejects(stream.onerror.mock.calls[0].result, { status: 408 });
  // 订阅已等过 800 毫秒退避，会话检查先到十秒时限，隧道仍在等 ready。
  t.mock.timers.tick(10_000 - 800);
  await expired;
  assert.equal(transport.connection.hasTunnel, true);
  assert.equal(stream.retrying, true);
  transport.sources[1].ready();
  await settle();
  assert.equal(transport.attempts(), 2);
  assert.deepEqual(transport.requests.map(entry => [entry.attempt, entry.path]), [[1, path], [2, path]]);
  assert.equal(snapshot.mock.callCount(), 2);
  assert.equal(stream.onerror.mock.callCount(), 1);
  assert.equal(stream.retrying, false);
});

test('共享隧道等到建连超时才释放，下一次订阅按加倍退避复用新会话连接', async t => {
  const { transport, path, stream, snapshot } = await reconnectingSubscription(t);
  const expired = assert.rejects(stream.onerror.mock.calls[0].result, { status: 408 });
  t.mock.timers.tick(10_000 - 800);
  await expired;
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(transport.attempts(), 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(transport.sources[1].closed, true);
  assert.equal(stream.onerror.mock.callCount(), 2);
  transport.sources[2].ready();
  await settle();
  assert.deepEqual(await stream.onerror.mock.calls[1].result, { connected: true });

  t.mock.timers.tick(1_599);
  await settle();
  assert.equal(stream.retrying, true);
  assert.equal(snapshot.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(snapshot.mock.callCount(), 2);
  assert.equal(stream.retrying, false);
  assert.equal(transport.attempts(), 3);
  assert.deepEqual(transport.requests.map(entry => [entry.attempt, entry.path]), [
    [1, path], [3, '/api/session'], [3, path],
  ]);
});

test('中转心跳不能替代订阅事件，聊天静默超时后只在原隧道重试一次', async t => {
  const { transport, path, stream, snapshot } = nativeSubscription(t);
  await settle();
  assert.equal(snapshot.mock.callCount(), 1);

  t.mock.timers.tick(30_000);
  transport.sources[0].dispatchEvent(new MessageEvent('heartbeat', { data: '0' }));
  await settle();
  t.mock.timers.tick(14_999);
  await settle();
  assert.equal(stream.onerror.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(stream.retrying, true);
  assert.deepEqual(transport.packets.filter(packet => packet.kind === packetTypes.cancel).map(packet => packet.id), [1]);
  assert.deepEqual(await stream.onerror.mock.calls[0].result, { connected: true });
  t.mock.timers.tick(799);
  await settle();
  assert.equal(transport.requests.length, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(stream.onerror.mock.callCount(), 1);
  assert.equal(stream.retrying, false);
  assert.equal(snapshot.mock.callCount(), 2);
  assert.equal(transport.attempts(), 1);
  assert.deepEqual(transport.requests.map(entry => entry.path), [path, '/api/session', path]);
});

async function formerSnapshot() {
  return new Response('id: former:2\nevent: snapshot\ndata: {"old":true}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('旧订阅退避中换号，同编号电脑只收到新订阅且不带旧事件位置', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  useRelayPage(t);
  const { connection, requestHeads } = relay(t);
  const path = '/api/threads/fixture/events';
  const received = [];
  const release = bindRelayDesktop('former', 'fixture-desktop', formerSnapshot);
  t.after(release);
  const old = desktopEvents(path);
  old.addEventListener('snapshot', event => received.push(JSON.parse(event.data)));
  await settle();
  assert.equal(old.retrying, true);
  old.close();
  release();

  t.after(bindRelayDesktop('current', 'fixture-desktop', connection.request.bind(connection)));
  const current = desktopEvents(path);
  t.after(() => current.close());
  current.addEventListener('snapshot', event => received.push(JSON.parse(event.data)));
  t.mock.timers.tick(800);
  await settle();
  assert.deepEqual(received, [{ old: true }, { ok: true }]);
  assert.deepEqual(requestHeads.map(head => [head.path, head.lastEventId]), [[path, null]]);
});

for (const [gate, stage] of [['eventHeaders', '响应头'], ['firstFrame', '首帧']]) {
  test(`旧订阅重连等待${stage}时换号，迟到的响应不触发旧回调或跨账号重试`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    useRelayPage(t);
    const delayed = Promise.withResolvers();
    t.after(delayed.resolve);
    const { connection, requestHeads, packets } = relay(t, { [gate]: delayed.promise });
    const path = '/api/threads/fixture/events?textAppends=1&compactTextAppends=1&resume=1&items=1&parts=1';
    const former = t.mock.fn(connection.request.bind(connection));
    former.mock.mockImplementationOnce(formerSnapshot);
    const release = bindRelayDesktop('former', 'fixture-desktop', former);
    t.after(release);
    const old = desktopEvents(path);
    t.after(() => old.close());
    const received = [];
    old.addEventListener('snapshot', event => received.push(JSON.parse(event.data)));
    old.onerror = t.mock.fn();
    await settle();
    t.mock.timers.tick(800);
    await settle();
    assert.deepEqual(requestHeads.map(head => [head.path, head.lastEventId]), [[path, 'former:2']]);
    assert.equal(old.onerror.mock.callCount(), 1);
    const retry = former.mock.calls[1];
    old.close();
    assert.equal(retry.arguments[1].signal.aborted, true);
    release();

    const requests = [];
    t.after(bindRelayDesktop('current', 'fixture-desktop', async (url, { headers, signal }) => {
      requests.push([url, new Headers(headers).get('last-event-id')]);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('event: snapshot\ndata: {"current":true}\n\n'));
          signal.addEventListener('abort', () => controller.close(), { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }));
    const current = desktopEvents(path);
    t.after(() => current.close());
    current.addEventListener('snapshot', event => received.push(JSON.parse(event.data)));
    await settle();
    assert.deepEqual(received, [{ old: true }, { current: true }]);
    // 保持旧隧道可用，单独验证订阅取消，避免整条隧道断开掩盖迟到帧。
    delayed.resolve();
    await settle();
    t.mock.timers.tick(1_600);
    await settle();
    if (gate === 'eventHeaders') await assert.rejects(retry.result, { name: 'AbortError' });
    else assert.equal((await retry.result).bodyUsed, true);
    assert.equal(connection.hasTunnel, true);
    assert.deepEqual(packets.filter(packet => packet.id === 1).map(packet => packet.kind), [
      packetTypes.request, packetTypes.cancel,
    ]);
    assert.deepEqual(received, [{ old: true }, { current: true }]);
    assert.equal(old.onerror.mock.callCount(), 1);
    assert.deepEqual(requests, [[path, null]]);
  });
}

test('换机后两条隧道复用请求编号，旧电脑的迟到导航成功不替代新电脑的失败', async t => {
  useRelayPage(t);
  const routes = new Map();
  t.mock.method(globalThis, 'fetch', (url, options) => routes.get(url.pathname)(url, options));
  const path = '/api/threads/isolated-chat/open';
  const desktopA = 'a'.repeat(64), desktopB = 'b'.repeat(64);
  const navigationA = Promise.withResolvers(), navigationB = Promise.withResolvers();
  const previous = relay(t, { desktopId: desktopA, routes, onNavigation: navigationA.resolve });
  const current = relay(t, { desktopId: desktopB, routes, onNavigation: navigationB.resolve });
  const release = bindRelayDesktop('account', desktopA, previous.connection.request.bind(previous.connection));
  t.after(release);
  const controller = new AbortController();
  const opening = assert.rejects(request(path, { method: 'POST', signal: controller.signal }), { name: 'AbortError' });
  const replyA = await Promise.race([navigationA.promise, opening]);
  controller.abort();
  await opening;
  release();

  // 保留旧通道投递迟到帧，避免断开整条连接掩盖跨通道串号。
  t.after(bindRelayDesktop('account', desktopB, current.connection.request.bind(current.connection)));
  assert.equal(current.attempts(), 0);
  const failed = assert.rejects(request(path, { method: 'POST' }), { status: 503, message: 'B 未确认导航' });
  const replyB = await Promise.race([navigationB.promise, failed]);
  replyA(200, { ok: true });
  await settle();
  replyB(503, { message: 'B 未确认导航' });
  await failed;

  for (const desktop of [previous, current]) {
    assert.equal(desktop.attempts(), 1);
    assert.equal(desktop.connection.hasTunnel, true);
    assert.deepEqual(desktop.requestHeads.map(head => [head.method, head.path, head.length, head.contract]), [['POST', path, 0, '2']]);
  }
  const frames = desktop => desktop.packets.filter(packet => packet.kind !== packetTypes.auth)
    .map(packet => [packet.id, packet.kind]);
  assert.deepEqual(frames(previous), [[1, packetTypes.request], [1, packetTypes.cancel]]);
  assert.deepEqual(frames(current), [[1, packetTypes.request]]);
});

test('新建和追加消息同批发送请求头与短正文，保留 API 协议版本', async t => {
  const { connection, requestHeads, batchPackets } = relay(t);
  useRelayPage(t);
  const unbind = bindRelayDesktop('fixture-account', 'fixture-desktop', connection.request.bind(connection));
  t.after(unbind);
  for (const path of ['/api/threads', '/api/threads/fixture/messages']) {
    assert.deepEqual(await request(path, { method: 'POST', body: '{}' }), { connected: true });
    assert.equal(requestHeads.at(-1).contract, '2');
    assert.equal(requestHeads.at(-1).contentType, 'application/json');
    assert.equal(requestHeads.at(-1).path, path);
    assert.deepEqual(batchPackets.at(-1), [packetTypes.request, packetTypes.requestData]);
  }
  await connection.request('/api/session');
  assert.equal(requestHeads.at(-1).contract, null);
  await connection.request('/api/session', { headers: { 'x-codex-mobile-contract': '1', 'last-event-id': 'fixture:42:metadata' } });
  assert.equal(requestHeads.at(-1).contract, '1');
  assert.equal(requestHeads.at(-1).lastEventId, 'fixture:42:metadata');
});

test('云端请求或握手读取中断后重新握手，不误报加密校验失败', async t => {
  for (const startup of ['fetch-rejection', 'html-response', 'ready-eof', 'handshake-read-rejection', 'handshake-eof', 'auth-eof']) {
    await t.test(startup, async t => {
      const { connection, requests, attempts } = relay(t, { startup });
      await assert.rejects(connection.request('/api/session'), transportError);
      assert.deepEqual(requests, []);
      assert.deepEqual(await (await connection.request('/api/session')).json(), { connected: true });
      assert.equal(attempts(), 2);
    });
  }
});

test('已收到聊天快照的连接遇到网络重置或正常 EOF，失败的写入仅提交一次', async t => {
  for (const disconnect of ['network-reset', 'eof']) {
    await t.test(disconnect, async t => {
      const { connection, requests, attempts } = relay(t, { disconnect });
      const events = readSse(await connection.request('/api/threads/fixture/events'));
      assert.deepEqual((await events.next()).value, { type: 'snapshot', data: '{"ok":true}' });
      await Promise.all([
        assert.rejects(events.next(), failure => {
          assert.ok(failure instanceof SseReadError);
          assert.ok(failure.cause instanceof RelayError);
          assert.match(failure.cause.message, transportError.message);
          return true;
        }),
        assert.rejects(connection.request('/api/threads/fixture/turns', { method: 'POST', body: '{}' }), transportError),
      ]);
      assert.deepEqual(await (await connection.request('/api/session')).json(), { connected: true });
      assert.equal(attempts(), 2);
      assert.deepEqual(requests.filter(request => request.method === 'POST'), [
        { attempt: 1, method: 'POST', path: '/api/threads/fixture/turns' },
      ]);
    });
  }
});

test('握手或下行密文和协议校验失败仍关闭旧会话', async t => {
  for (const mode of ['handshake-tampering', 'tampering', 'invalid-response']) {
    await t.test(mode, async t => {
      const { connection, attempts } = relay(t, { startup: mode, disconnect: mode });
      await assert.rejects(connection.request('/api/session', { method: 'POST' }), integrityError);
      assert.deepEqual(await (await connection.request('/api/session')).json(), { connected: true });
      assert.equal(attempts(), 2);
    });
  }
});

test('加密认证明确拒绝后仍报告撤销配对', async t => {
  const { connection, requests } = relay(t, { startup: 'revoked' });
  await assert.rejects(connection.request('/api/session'), failure =>
    failure instanceof RelayError && failure.status === 401 && /已撤销配对/.test(failure.message));
  assert.deepEqual(requests, []);
});

test('设备授权共用加密连接，重连提交自身公钥且不复制手机配对身份', async t => {
  const f = relay(t, { authorization: 'account' });
  assert.deepEqual(await (await f.connection.request('/api/session')).json(), { connected: true });
  const publicKey = Buffer.from(f.identity.publicKey).toString('hex');
  assert.equal(f.sessionHeaders[0].get('x-codex-client-key'), publicKey);
  f.connection.close();
  assert.deepEqual(await (await f.connection.request('/api/session')).json(), { connected: true });
  assert.equal(f.sessionHeaders.length, 2);
  assert.equal(f.sessionHeaders[1].get('x-codex-client-key'), publicKey);
});
