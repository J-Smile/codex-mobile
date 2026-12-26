import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { effectScope, ref, shallowRef } from 'vue';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { createPhoneIdentity, RelayConnection } from '../../apps/mobile/src/features/relay/connection.ts';
import { useRelayLatency } from '../../apps/mobile/src/features/relay/useRelayLatency.ts';
import { useDesktopAccess } from '../../apps/mobile/src/features/relay/useDesktopAccess.ts';

const origin = 'http://localhost';

test('电脑延迟排除握手，兼容新版 204 和旧版完整 JSON 响应', async t => {
  for (const status of [204, 200]) {
    await t.test(String(status), async t => {
      const identity = new Noise('IK', false).s;
      const handshake = new Noise('IK', false, identity);
      handshake.initialise(Buffer.from('codex-mobile-relay/v1'));
      const connection = new RelayConnection({
        id: 'a'.repeat(64), name: '隔离电脑', publicKey: identity.publicKey.toString('hex'), phone: createPhoneIdentity(),
      }, origin);
      const { promise: pingReceived, resolve: received } = Promise.withResolvers();
      let now = 0;
      let downstream;
      let incoming;
      let outgoing;
      let complete;
      t.mock.method(performance, 'now', () => now);
      t.after(() => connection.close());

      const send = (frame) => {
        const batch = Buffer.alloc(2 + frame.length);
        batch.writeUInt16BE(frame.length);
        Buffer.from(frame).copy(batch, 2);
        downstream.enqueue(Buffer.from('event: frame\ndata: ' + batch.toString('base64url') + '\n\n'));
      };
      function record(kind, request, data = '') {
        const bytes = Buffer.alloc(5 + Buffer.byteLength(data));
        bytes[0] = kind;
        bytes.writeUInt32BE(request, 1);
        bytes.write(data, 5);
        send(outgoing.encrypt(bytes));
      }
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.pathname.endsWith('/session')) {
          const stream = new ReadableStream({
            start(controller) {
              downstream = controller;
              downstream.enqueue(Buffer.from('event: ready\ndata: ' + 'f'.repeat(32) + '\n\n'));
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }
        const payload = Buffer.from(options.body).subarray(2);
        if (!incoming) {
          now += 500;
          handshake.recv(payload);
          send(handshake.send());
          incoming = new Cipher(handshake.rx);
          outgoing = new Cipher(handshake.tx);
        } else {
          const message = incoming.decrypt(payload);
          const id = message.readUInt32BE(1);
          if (message[0] === 1) {
            now += 200;
            record(2, 0, 'ok');
          } else {
            assert.equal(message[0], 3);
            const { path, method, length } = JSON.parse(message.subarray(5));
            assert.deepEqual({ path, method, length }, { path: '/api/session?ping=1', method: 'GET', length: 0 });
            now += 47;
            record(6, id, JSON.stringify({ status, headers: {} }));
            if (status === 200) {
              complete = () => {
                now += 19;
                record(7, id, '{"authenticated":true}');
                record(8, id);
              };
            } else record(8, id);
            received();
          }
        }
        return new Response(null, { status: 204 });
      });

      let finished = false;
      const sample = connection.measureLatency(new AbortController().signal).then(value => { finished = true; return value; });
      await pingReceived;
      await settle();
      if (status === 200) {
        assert.equal(finished, false);
        complete();
      }
      assert.equal(await sample, status === 200 ? 66 : 47);
    });
  }
});

test('旧配对通过手机连接验证后只同步一次，撤销与迟到的结果不能授权', async t => {
  const scope = effectScope();
  const work = { id: 'work', publicKey: 'work-public' };
  const revoked = { id: 'revoked', publicKey: 'revoked-public' };
  const removed = { id: 'removed', publicKey: 'removed-public' };
  const pending = shallowRef([work, revoked, removed]);
  const probes = new Map();
  const grants = [];
  const previous = globalThis.location;
  globalThis.location = new URL(origin);
  t.after(() => {
    scope.stop();
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  });
  const active = new RelayConnection(work, origin);
  const closed = [];
  t.mock.method(RelayConnection.prototype, 'close', function () { closed.push(this); });
  t.mock.method(RelayConnection.prototype, 'measureLatency', function (signal) {
    const item = Promise.withResolvers();
    probes.set(this.desktop.id, { ...item, signal });
    return item.promise;
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    grants.push([url, options.method, JSON.parse(options.body)]);
    return new Response(null, { status: 204 });
  });
  const { accessState: state } = scope.run(() => useDesktopAccess(() => pending.value, id => id === work.id ? active : undefined));
  assert.equal(state(work), 'checking');
  assert.deepEqual(grants, []);
  probes.get('revoked').reject(new Error('配对已撤销'));
  probes.get('work').resolve(0);
  pending.value = [work, revoked];
  await settle();
  assert.equal(probes.get('removed').signal.aborted, true);
  probes.get('removed').resolve(7);
  pending.value = [work, revoked];
  await settle();
  assert.deepEqual(grants, [['/relay/account/desktops/work/access', 'POST', { publicKey: work.publicKey }]]);
  assert.equal(state(work), 'done');
  assert.equal(state(revoked), 'failed');
  assert.equal(state(removed), undefined);
  assert.equal(closed.length, 2);
  assert.equal(closed.includes(active), false);
});

test('互访同步失败时保留手机配对，离线再上线会重试，普通目录推送不重发', async t => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const desktop = { id: 'old', publicKey: 'old-public' };
  const pending = shallowRef([desktop]);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: ++count === 1 ? 503 : 204 }));
  const active = { measureLatency: async () => 20 };
  const { accessState: state } = scope.run(() => useDesktopAccess(() => pending.value, () => active));
  await settle();
  assert.equal(state(desktop), 'failed');
  pending.value = [desktop];
  await settle();
  assert.equal(count, 1);
  pending.value = [];
  await settle();
  pending.value = [desktop];
  await settle();
  assert.equal(state(desktop), 'done');
  assert.equal(count, 2);
});

test('列表复用本轮互访检查的成功和失败结果，收到已同步目录后仍按原周期刷新', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const scope = effectScope();
  const previous = globalThis.location;
  globalThis.location = new URL(origin);
  t.after(() => {
    scope.stop();
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  });
  const work = { id: 'work', publicKey: 'work-public' };
  const revoked = { id: 'revoked', publicKey: 'revoked-public' };
  const pending = shallowRef([work, revoked]);
  const attempts = [];
  const grants = [];
  t.mock.method(RelayConnection.prototype, 'measureLatency', async function () {
    attempts.push(this.desktop.id);
    if (this.desktop === revoked) throw new Error('配对已撤销');
    return attempts.length <= 2 ? 0 : 25;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url !== '/relay/health') {
      grants.push(url);
      pending.value = [revoked];
    }
    return new Response(null, { status: 204 });
  });
  const { accessState, accessSample } = scope.run(() => useDesktopAccess(() => pending.value, () => undefined));
  const { desktopLatency } = scope.run(() => useRelayLatency({
    visibleAccount: () => 'account',
    desktops: () => [work, revoked].filter(desktop => accessState(desktop) !== 'checking'),
    activeConnection: () => undefined,
    accessSample,
  }));
  await settle();
  assert.deepEqual(attempts, ['work', 'revoked']);
  assert.deepEqual(grants, ['/relay/account/desktops/work/access']);
  assert.equal(accessState(work), undefined);
  assert.equal(accessState(revoked), 'failed');
  assert.equal(desktopLatency.get('work'), 0);
  assert.equal(desktopLatency.get('revoked'), null);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(attempts, ['work', 'revoked', 'work', 'revoked']);
  assert.equal(desktopLatency.get('work'), 25);
  assert.equal(grants.length, 1);
});

test('电脑列表按需测量，限制两台并发，关闭或切后台时保留聊天隧道', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousLocation = globalThis.location;
  globalThis.location = new URL(origin);
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  });
  const account = ref();
  const desktops = ['work', 'home', 'studio'].map(id => ({ id, name: id }));
  const active = new RelayConnection(desktops[0], origin);
  const probes = [];
  const closed = new Set();
  let healthRequests = 0;
  let maxRunning = 0;
  let running = 0;

  t.mock.getter(RelayConnection.prototype, 'hasTunnel', () => true);
  t.mock.method(RelayConnection.prototype, 'close', function () { closed.add(this); });
  t.mock.method(RelayConnection.prototype, 'measureLatency', function (signal) {
    maxRunning = Math.max(maxRunning, ++running);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      probes.push({ connection: this, signal, resolve });
    }).finally(() => { running--; });
  });
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/relay/health');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    return Promise.resolve(new Response(null, { status: ++healthRequests === 1 ? 204 : 503 }));
  });

  const { serverLatency, desktopLatency } = scope.run(() => useRelayLatency({
    visibleAccount: () => account.value,
    desktops: () => desktops,
    activeConnection: id => id === 'work' ? active : undefined,
  }));
  assert.equal(healthRequests, 0);
  assert.equal(probes.length, 0);

  account.value = 'fixture-account';
  await settle();
  assert.equal(healthRequests, 1);
  assert.ok(serverLatency.value >= 0);
  assert.equal(probes.length, 2);
  assert.equal(probes[0].connection, active);
  probes[0].resolve(47);
  probes[1].resolve(82);
  await settle();
  assert.equal(probes.length, 3);
  assert.equal(desktopLatency.get('work'), 47);
  assert.equal(desktopLatency.get('home'), 82);
  probes[2].resolve(61);
  await settle();
  assert.equal(desktopLatency.get('studio'), 61);

  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(healthRequests, 2);
  assert.equal(serverLatency.value, null);
  assert.equal(probes.length, 5);
  account.value = undefined;
  await settle();
  assert.ok(probes[3].signal.aborted && probes[4].signal.aborted);
  assert.equal(maxRunning, 2);
  assert.ok(closed.has(probes[4].connection));
  assert.ok(!closed.has(active));
  assert.equal(desktopLatency.get('home'), 82);

  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(healthRequests, 2);
  assert.equal(probes.length, 5);
});

function pendingLatency(t, account, desktops) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const probes = [], health = [];
  t.mock.method(globalThis, 'fetch', (_, { signal }) => {
    const request = Promise.withResolvers();
    health.push({ ...request, signal });
    return request.promise;
  });
  const latency = scope.run(() => useRelayLatency({
    visibleAccount: () => account.value,
    desktops,
    activeConnection: id => ({
      hasTunnel: true,
      measureLatency(signal) {
        const request = Promise.withResolvers();
        probes.push({ ...request, id, signal, owner: account.value });
        return request.promise;
      },
    }),
  }));
  return { ...latency, probes, health, scope };
}

test('同编号电脑跨账号切换和回前台时分别清理旧测速，迟到的失败不覆盖新结果', async t => {
  const account = ref('A');
  const { desktopLatency, serverLatency, probes, health } = pendingLatency(t, account, () => [{ id: 'pc' }]);
  account.value = 'B';
  await settle();
  account.value = undefined;
  await settle();
  account.value = 'B';
  await settle();
  assert.deepEqual(probes.map(item => item.owner), ['A', 'B', 'B']);
  for (const calls of [health, probes]) assert.deepEqual(calls.map(item => item.signal.aborted), [true, true, false]);
  probes[2].resolve(15);
  health[2].resolve(new Response(null, { status: 204 }));
  await settle();
  const fresh = serverLatency.value;
  assert.equal(typeof fresh, 'number');
  for (const index of [1, 0]) {
    probes[index].reject(new Error('旧隧道已关闭'));
    health[index].resolve(new Response(null, { status: 503 }));
  }
  await settle();
  assert.equal(serverLatency.value, fresh);
  assert.equal(desktopLatency.get('pc'), 15);
});

test('同一账号电脑移除后立即上线，旧结果不占并发位也不覆盖新值', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = ref();
  const rows = shallowRef([]);
  const { desktopLatency, probes, health } = pendingLatency(t, account, () => rows.value);
  const [first, second, third] = ['first', 'second', 'third'].map(id => ({ id }));

  account.value = 'fixture-account';
  rows.value = [first, second, third];
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second']);

  rows.value = [second, third];
  await settle();
  assert.ok(probes[0].signal.aborted);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third']);

  rows.value = [first, second, third];
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third']);
  probes[0].resolve(901);
  await settle();
  assert.equal(desktopLatency.has('first'), false);

  probes[1].resolve(20);
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third', 'first']);
  probes[2].resolve(30);
  probes[3].resolve(40);
  await settle();
  assert.equal(desktopLatency.get('first'), 40);
  assert.equal(desktopLatency.get('second'), 20);
  assert.equal(desktopLatency.get('third'), 30);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
});

test('电脑探测超时释放临时隧道并显示不可测', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousLocation = globalThis.location;
  globalThis.location = new URL(origin);
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  });
  let closeCalls = 0;
  t.mock.method(RelayConnection.prototype, 'close', () => { closeCalls++; });
  t.mock.method(RelayConnection.prototype, 'measureLatency', signal =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(null, { status: 204 })));
  const { desktopLatency } = scope.run(() => useRelayLatency({
    visibleAccount: () => 'fixture-account',
    desktops: () => [{ id: 'slow', name: '慢速电脑' }],
    activeConnection: () => undefined,
  }));
  assert.equal(desktopLatency.get('slow'), undefined);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(desktopLatency.get('slow'), null);
  assert.equal(closeCalls, 1);
});

test('列表不可见时不读取设备，上下线只增减对应探测，关停后迟到结果不能串到新账号', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const account = ref(), rows = shallowRef([]);
  let reads = 0;
  const { desktopLatency, serverLatency, probes, health, scope } = pendingLatency(t, account, () => {
    reads++;
    return rows.value;
  });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => ({ id }));
  rows.value = [a, b];
  await settle();
  assert.equal(reads, 0);
  account.value = 'first';
  await settle();
  assert.deepEqual(probes.map(p => p.id), ['a', 'b']);
  probes[0].resolve(0);
  await settle();
  rows.value = [b, a, c, d];
  await settle();
  assert.deepEqual(probes.map(p => p.id), ['a', 'b', 'c']);
  assert.equal(probes[1].signal.aborted, false);
  assert.equal(desktopLatency.get('a'), 0);
  rows.value = [c, d];
  await settle();
  assert.ok(probes[1].signal.aborted);
  assert.equal(probes[2].signal.aborted, false);
  assert.equal(desktopLatency.has('a'), false);
  assert.deepEqual(probes.map(p => p.id), ['a', 'b', 'c', 'd']);
  assert.equal(health.length, 1);
  rows.value = [a, d];
  account.value = undefined;
  await settle();
  assert.equal(probes.length, 4, '同一轮目录更新和关闭不能先给新电脑发请求');
  assert.ok(health[0].signal.aborted);
  assert.ok(probes[2].signal.aborted && probes[3].signal.aborted);
  const before = reads;
  rows.value = [c];
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(reads, before);
  assert.equal(health.length, 1);
  account.value = 'second';
  await settle();
  assert.equal(health.length, 2);
  assert.equal(probes.length, 5);
  probes[4].resolve(42);
  health[1].resolve(new Response(null, { status: 503 }));
  await settle();
  for (const old of probes.slice(1, 4)) old.resolve(999);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(serverLatency.value, null);
  assert.deepEqual([...desktopLatency], [['c', 42]]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(health.length, 3);
  assert.equal(probes.length, 6);
  scope.stop();
  assert.ok(health[2].signal.aborted && probes[5].signal.aborted);
});
