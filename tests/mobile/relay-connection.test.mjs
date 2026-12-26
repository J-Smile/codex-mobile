import assert from 'node:assert/strict';
import test from 'node:test';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { createPhoneIdentity, RelayConnection } from '../../apps/mobile/src/features/relay/connection.ts';
import { readSse, SseReadError } from '../../apps/mobile/src/sse.ts';
import { bindRelayDesktop, RelayError } from '../../apps/mobile/src/transport.ts';
import { request } from '../../apps/mobile/src/api.ts';
import { desktopEvents } from '../../apps/mobile/src/desktopEvents.ts';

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
  const settle = () => new Promise(resolve => setImmediate(resolve));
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

function relay(t, { startup, disconnect, uploadGate, uploadStarted, cancelled, responseGate, responseCredit, firstFrame, authorization, native } = {}) {
  const desktop = new Noise('IK', false).s;
  const identity = createPhoneIdentity();
  const sessionHeaders = [];
  const connection = new RelayConnection({
    authorization,
    id: 'a'.repeat(64), publicKey: desktop.publicKey.toString('hex'), name: '隔离电脑', phone: identity,
  }, origin);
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
        queueMicrotask(() => {
          if (startup === 'waiting') return;
          this.dispatchEvent(new MessageEvent('ready', { data: 'c'.repeat(32) }));
          this.dispatchEvent(new MessageEvent('heartbeat', { data: '0' }));
        });
      }
      close() { this.closed = true; }
    };
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'EventSource', original);
      else delete globalThis.EventSource;
    });
  }
  t.after(() => connection.close());

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/session')) {
      sessionHeaders.push(new Headers(options.headers));
      const attempt = ++attempts;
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
      } else if (path === '/api/download' && responseGate) {
        send(packetTypes.response, id, JSON.stringify({ status: 200, headers: {} }));
        for (let index = 0; index < 8; index++) send(packetTypes.responseData, id, 'initial');
      } else if (path.endsWith('/events')) {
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
        send(packetTypes.response, id, JSON.stringify({ status: 200, headers: { 'content-type': 'application/json' } }));
        send(packetTypes.responseData, id, '{"connected":true}');
        send(packetTypes.responseEnd, id);
      }
    }
    if (uploaded) { uploadStarted?.(); await uploadGate; }
    if (credited) await responseGate;
    return new Response(null, { status: 204 });
  });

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
  const { connection, batches, attempts } = relay(t);
  async function upload() {
    const start = batches.length;
    const response = await connection.request('/api/images', { method: 'POST', body: new Blob([new Uint8Array(256 * 1024)]) });
    await response.arrayBuffer();
    return Math.max(...batches.slice(start));
  }
  assert.ok(await upload() > 16 * 1024, '没有实时订阅时恢复原较大批次');
  const stream = await connection.request('/api/threads/fixture/events');
  assert.ok(await upload() <= 16 * 1024, '实时订阅期间上传不能占住大批次');
  await stream.body.cancel();
  assert.ok(await upload() > 16 * 1024, '最后订阅关闭后不残留低吞吐模式');
  assert.equal(attempts(), 1);
});

test('实时订阅期间两片上传与窗口确认共用16KiB批次，不增加密文队列或重置连接', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { connection, batches, batchPackets, attempts } = relay(t, {
    uploadGate: gate.promise, uploadStarted: entered.resolve, responseGate: Promise.resolve(),
  });
  const events = await connection.request('/api/threads/fixture/events');
  const download = await connection.request('/api/download');
  const reader = download.body.getReader();
  const upload = connection.request('/api/images', { method: 'POST', body: new Blob([new Uint8Array(256 * 1024)]) });
  await entered.promise;
  for (let index = 0; index < 4; index++) await reader.read();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.equal((await upload).status, 201);
  await reader.cancel();
  await events.body.cancel();
  assert.ok(batchPackets.some(kinds => kinds.includes(10) && kinds.filter(kind => kind === 4).length === 2));
  assert.ok(batches.every(bytes => bytes <= 16 * 1024));
  assert.equal(attempts(), 1);
});

test('新建和追加消息同批发送请求头与短正文，保留 API 协议版本', async t => {
  const { connection, requestHeads, batchPackets } = relay(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = { querySelector: () => ({}) };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'document', previous); else delete globalThis.document; });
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
