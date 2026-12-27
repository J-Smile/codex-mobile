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
  let healthRequests = 0;
  t.mock.method(RelayConnection.prototype, 'measureLatency', async function () {
    attempts.push(this.desktop.id);
    if (this.desktop === revoked) throw new Error('配对已撤销');
    return attempts.length <= 2 ? 0 : 25;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/relay/health') healthRequests++;
    else {
      grants.push(url);
      pending.value = [revoked];
    }
    return new Response(null, { status: 204 });
  });
  const { accessState, accessSample } = scope.run(() => useDesktopAccess(() => pending.value, () => undefined));
  const { desktopLatency } = scope.run(() => useRelayLatency({
    visibleAccount: () => 'account',
    desktops: () => [work, revoked].filter(desktop => {
      const state = accessState(desktop);
      return state !== 'checking' && state !== 'failed';
    }),
    activeConnection: () => undefined,
    accessSample,
  }));
  await settle();
  assert.deepEqual(attempts, ['work', 'revoked']);
  assert.deepEqual(grants, ['/relay/account/desktops/work/access']);
  assert.equal(accessState(work), undefined);
  assert.equal(accessState(revoked), 'failed');
  assert.equal(desktopLatency.get('work'), 0);
  assert.equal(desktopLatency.has('revoked'), false);

  // 刷新前一毫秒，目录确认互访权限。这台电脑只复用失败样本，不应重置整轮计时。
  t.mock.timers.tick(9_999);
  pending.value = [];
  await settle();
  assert.equal(accessState(revoked), undefined);
  assert.equal(desktopLatency.get('revoked'), null);
  assert.deepEqual(attempts, ['work', 'revoked']);
  assert.equal(healthRequests, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(healthRequests, 2);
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
  const firstTwo = desktops.slice(0, 2);
  const rows = shallowRef([...firstTwo, { ...desktops[2], name: '旧条目' }]);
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
    desktops: () => rows.value,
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

  rows.value = firstTwo;
  await settle();
  probes[0].resolve(47);
  await settle();
  assert.equal(probes.length, 2, '名额释放后不能再连接排队期间下线的电脑');
  rows.value = desktops;
  await settle();
  assert.equal(probes.length, 3);
  assert.equal(probes[2].connection.desktop, desktops[2], '同编号电脑重新上线时使用当前配对条目');
  probes[1].resolve(82);
  await settle();
  assert.equal(desktopLatency.get('work'), 47);
  assert.equal(desktopLatency.get('home'), 82);
  probes[2].resolve(61);
  await settle();
  assert.equal(desktopLatency.get('studio'), 61);
  assert.ok(closed.has(probes[1].connection) && closed.has(probes[2].connection));
  assert.equal(closed.has(active), false);

  t.mock.timers.tick(9_999);
  rows.value = desktops.map(desktop => ({ ...desktop }));
  await settle();
  assert.equal(healthRequests, 1);
  assert.equal(probes.length, 3);
  assert.equal(desktopLatency.get('work'), 47);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(healthRequests, 2, '同编号目录推送不能推迟原定刷新');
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

function pendingLatency(t, account, desktops, accessSample) {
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
    accessSample,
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

test('两台电脑正在测速时立即复用 9999 毫秒的互访样本，释放名额后不重复测速', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const ready = { id: 'ready' };
  const synced = { id: 'synced' };
  const running = [{ id: 'first' }, { id: 'second' }];
  const rows = shallowRef([...running, { id: 'queued' }, ready]);
  const samples = new Map([
    [ready, { value: 0, measuredAt: Date.now() }],
    [synced, { value: 17, measuredAt: Date.now() }],
  ]);
  t.mock.timers.tick(9_999);
  const { desktopLatency, probes, health } = pendingLatency(t, ref('account'), () => rows.value, desktop => samples.get(desktop));
  assert.equal(desktopLatency.get('ready'), 0);

  rows.value = [...running, ready, synced];
  await settle();
  assert.equal(desktopLatency.get('synced'), 17);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second']);

  t.mock.timers.tick(1);
  probes[0].resolve(24);
  probes[1].resolve(30);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second'], '排队时下线的电脑和已复用样本的电脑都无需测速');
  assert.equal(health.length, 1);
  assert.equal(desktopLatency.get('synced'), 17);
});

test('新增电脑同时有实测和复用时，实测结束十秒后再刷新', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const rows = shallowRef([]);
  const synced = { id: 'synced' };
  const sample = { value: 17, measuredAt: Date.now() };
  const accessSample = desktop => desktop === synced ? sample : undefined;
  const { desktopLatency, probes, health } = pendingLatency(t, ref('account'), () => rows.value, accessSample);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();

  t.mock.timers.tick(9_999);
  rows.value = [{ id: 'new' }, synced];
  await settle();
  assert.equal(desktopLatency.get('synced'), 17);
  t.mock.timers.tick(1);
  assert.equal(health.length, 1);
  assert.deepEqual(probes.map(probe => probe.id), ['new']);
  probes[0].resolve(24);
  await settle();

  t.mock.timers.tick(9_999);
  assert.equal(health.length, 1);
  assert.equal(probes.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(health.length, 2);
  assert.deepEqual(probes.map(probe => probe.id), ['new', 'new', 'synced']);
  health[1].resolve(new Response(null, { status: 204 }));
  probes[1].resolve(28);
  probes[2].resolve(20);
  await settle();
});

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

test('名额释放前重加排队电脑，重加项与一直等待的电脑各测一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = [{ id: 'first' }, { id: 'second' }];
  const retained = { id: 'retained' };
  const rows = shallowRef([...running, { id: 'back' }, retained]);
  const { probes, health } = pendingLatency(t, ref('account'), () => rows.value);
  rows.value = [...running, retained];
  await settle();
  rows.value = [...running, { id: 'back' }, retained];
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second']);

  probes[0].resolve(10);
  probes[1].resolve(20);
  await settle();
  assert.deepEqual(probes.slice(2).map(probe => probe.id).sort(), ['back', 'retained']);
  probes[2].resolve(30);
  probes[3].resolve(40);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(probes.length, 4);
});

test('同批移除两台测速电脑和队首时只给在线等待项补位，清空列表后不再补位', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retained = [{ id: 'left' }, { id: 'right' }];
  const rows = shallowRef([{ id: 'first' }, { id: 'second' }, { id: 'removed' }, ...retained]);
  const { desktopLatency, probes, health } = pendingLatency(t, ref('account'), () => rows.value);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second']);

  rows.value = retained;
  await settle();
  assert.ok(probes[0].signal.aborted && probes[1].signal.aborted);
  assert.deepEqual(probes.slice(2).map(probe => probe.id).sort(), ['left', 'right']);

  rows.value = [...retained, { id: 'last' }];
  await settle();
  assert.equal(probes.length, 4);
  rows.value = [];
  await settle();
  assert.ok(probes[2].signal.aborted && probes[3].signal.aborted);
  for (const probe of probes) probe.resolve(90);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(desktopLatency.size, 0);
  assert.equal(probes.length, 4, '清空目录和旧测速返回都不能触发最后一台的连接');
});

test('同一账号电脑移除后立即上线，旧结果不占并发位也不覆盖新值', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const [first, second, third] = ['first', 'second', 'third'].map(id => ({ id }));
  const rows = shallowRef([first, second, third]);
  const { desktopLatency, probes, health } = pendingLatency(t, ref('account'), () => rows.value);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second']);
  const [oldFirst, oldSecond] = probes;

  rows.value = [second, third];
  await settle();
  assert.ok(oldFirst.signal.aborted);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third']);

  rows.value = [first, second, third];
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third']);

  rows.value = [first, third];
  await settle();
  assert.ok(oldSecond.signal.aborted);
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third', 'first']);
  rows.value = [first, second, third];
  await settle();
  assert.equal(probes.length, 4);
  probes[2].resolve(30);
  await settle();
  assert.deepEqual(probes.map(probe => probe.id), ['first', 'second', 'third', 'first', 'second']);
  const [newFirst, newSecond] = probes.slice(3);

  // 旧结果一起返回时，第一台已有新值，第二台的新探测仍在进行。
  newFirst.resolve(40);
  await settle();
  assert.equal(desktopLatency.get('first'), 40);
  oldFirst.resolve(901);
  oldSecond.resolve(902);
  await settle();
  assert.equal(desktopLatency.get('first'), 40);
  assert.equal(desktopLatency.has('second'), false);

  newSecond.resolve(20);
  health[0].resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(desktopLatency.get('second'), 20);
  assert.equal(desktopLatency.get('third'), 30);
  assert.equal(probes.length, 5);
  assert.equal(health.length, 1);
});

test('中转返回带正文的 200 时取消读取，聊天尚无隧道时等临时连接超时释放后再刷新', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previousLocation = globalThis.location;
  globalThis.location = new URL(origin);
  const scope = effectScope();
  t.after(() => {
    scope.stop();
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  });
  const desktop = { id: 'slow', name: '慢速电脑' };
  const active = new RelayConnection(desktop, origin);
  const closed = [];
  const measured = [];
  t.mock.method(RelayConnection.prototype, 'close', function () { closed.push(this); });
  t.mock.method(RelayConnection.prototype, 'measureLatency', function (signal) {
    measured.push(this);
    if (measured.length > 1) return Promise.resolve(18);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const unexpected = new Response('{"ok":true}', { status: 200 });
  const cancel = t.mock.method(unexpected.body, 'cancel');
  let healthRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    healthRequests++;
    return healthRequests === 1 ? unexpected : new Response(null, { status: 204 });
  });
  const { desktopLatency, serverLatency } = scope.run(() => useRelayLatency({
    visibleAccount: () => 'fixture-account',
    desktops: () => [desktop],
    activeConnection: () => active,
  }));
  await settle();
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(unexpected.bodyUsed, true);
  assert.equal(serverLatency.value, null);
  assert.notEqual(measured[0], active);
  assert.equal(closed.length, 0);
  assert.equal(desktopLatency.get('slow'), undefined);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(desktopLatency.get('slow'), null);
  assert.equal(closed.length, 1);
  assert.equal(closed[0], measured[0]);

  t.mock.timers.tick(9_999);
  assert.equal(healthRequests, 1);
  assert.equal(measured.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(healthRequests, 2);
  assert.ok(Number.isFinite(serverLatency.value));
  assert.equal(desktopLatency.get('slow'), 18);
  assert.equal(measured.length, 2);
  assert.equal(closed.length, 2);
  assert.equal(closed[1], measured[1]);
  assert.equal(closed.includes(active), false);
});

test('电脑先完成时中转五秒超时，保留电脑结果并在十秒后只刷新一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { serverLatency, desktopLatency, probes, health } = pendingLatency(t, ref('account'), () => [{ id: 'pc' }]);
  const slow = health[0];
  slow.signal.addEventListener('abort', () => slow.reject(slow.signal.reason), { once: true });
  probes[0].resolve(12);
  await settle();
  t.mock.timers.tick(4_999);
  assert.equal(slow.signal.aborted, false);
  assert.equal(serverLatency.value, undefined);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(slow.signal.aborted, true);
  assert.equal(serverLatency.value, null);
  assert.equal(desktopLatency.get('pc'), 12);

  // 恢复轮两端同时完成，再看下一轮是否多出一次刷新。
  for (const [round, latency] of [[2, 19], [3, 23]]) {
    t.mock.timers.tick(9_999);
    assert.equal(health.length, round - 1);
    assert.equal(probes.length, round - 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(health.length, round);
    assert.equal(probes.length, round);
    health.at(-1).resolve(new Response(null, { status: 204 }));
    probes.at(-1).resolve(latency);
    await settle();
    assert.ok(Number.isFinite(serverLatency.value));
    assert.equal(desktopLatency.get('pc'), latency);
  }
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
