import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayConnection, createPhoneIdentity } from '../../apps/mobile/src/features/relay/connection.ts';
import { readSse } from '../../apps/mobile/src/sse.ts';
import { desktopId, parseInvitation } from '../../apps/mobile/src/features/relay/devices.ts';

const { origin, cookie, invitation, probeUrl, threadId } = JSON.parse(readFileSync(0, 'utf8'));
const invite = parseInvitation(invitation, origin);
const originalFetch = globalThis.fetch;
let transferTraffic;
globalThis.fetch = (url, options = {}) => {
  const headers = new Headers(options.headers);
  headers.set('origin', origin);
  headers.set('cookie', cookie);
  if (transferTraffic && new URL(url).pathname.endsWith('/send')) {
    transferTraffic.posts++;
    transferTraffic.bytes += options.body.byteLength;
    transferTraffic.maxBatch = Math.max(transferTraffic.maxBatch, options.body.byteLength);
  }
  return originalFetch(url, { ...options, headers });
};
const connection = new RelayConnection({ id: await desktopId(invite.publicKey), publicKey: invite.publicKey, name: invite.name, phone: createPhoneIdentity() }, origin);
const fixture = readFileSync(new URL('../../shared/public/icon-192.png', import.meta.url));
const fileName = '实时压力夹具.png';
function p95(values) { return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(0); }
try {
  console.log('实时并发夹具：开始建立加密连接。');
  await connection.pair(invite.ticket, '隔离压力测试');
  console.log('实时并发夹具：配对成功，正在订阅正文。');
  const probeLifetime = new AbortController();
  const probePending = new Map();
  const observed = [];
  let nextProbe = 0, ready, baselineTimer;
  const baseline = new Promise((resolve, reject) => { ready = () => { clearTimeout(baselineTimer); resolve(); }; baselineTimer = setTimeout(() => reject(new Error('实时夹具未建立正文基线')), 3000); });
  const probeStream = (async () => {
    const response = await connection.request('/api/threads/' + threadId + '/events?textAppends=1&compactTextAppends=1', { signal: probeLifetime.signal });
    for await (const { type, data } of readSse(response)) {
      const value = JSON.parse(data);
      observed.push({ type, data: data.slice(0, 1200) });
      if (observed.length > 4) observed.shift();
      if (type === 'snapshot' && value.connection === 'live') ready();
      if (type !== 'update') continue;
      for (const [, id] of data.matchAll(/probe:(\d+) /g)) probePending.get(Number(id))?.();
    }
  })().catch(error => { if (!probeLifetime.signal.aborted) throw error; });
  await baseline;
  console.log('实时并发夹具：正文基线已就绪。');
  async function probe() {
    const id = ++nextProbe;
    const started = performance.now();
    let timer;
    const received = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('大文件期间实时正文未到达：' + JSON.stringify(observed))), 3000);
      probePending.set(id, resolve);
    });
    try {
      const response = await originalFetch(probeUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
      assert.equal(response.status, 204);
      await received;
      return performance.now() - started;
    } finally { clearTimeout(timer); probePending.delete(id); }
  }
  const large = Buffer.concat([fixture, Buffer.alloc(5 * 1024 * 1024 - fixture.length, 42)]);
  let largeUrl;
  async function uploadLarge() {
    const response = await connection.request('/api/images', {
      method: 'POST', headers: { 'content-type': 'image/png', 'x-file-name': encodeURIComponent(fileName) }, body: new Blob([large]),
    });
    assert.equal(response.status, 201);
    const value = await response.json();
    assert.equal(value.size, large.length);
    largeUrl = value.url;
  }
  async function downloadLarge() {
    const response = await connection.request(largeUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), large);
  }
  async function measureTransfer(label, transfer, size) {
    console.log(`实时并发夹具：开始5MiB ${label}。`);
    transferTraffic = { posts: 0, bytes: 0, maxBatch: 0 };
    const started = performance.now();
    let duration, complete = false;
    const running = transfer().then(() => { complete = true; duration = performance.now() - started; });
    const timings = [], probes = [];
    let concurrent = 0;
    do {
      if (!complete) concurrent++;
      probes.push(probe().then(duration => timings.push(duration)));
      await delay(100);
    } while (!complete || probes.length < 20);
    await running;
    await Promise.all(probes);
    assert.ok(concurrent > 1, '必须在文件仍传输时读取多个真实增量');
    console.log(`5MiB ${label}：${duration.toFixed(0)} ms，${(size / 1024 / 1024 / (duration / 1000)).toFixed(2)} MiB/s；同隧道 ${timings.length} 个正文事件，P95 ${p95(timings)} ms，max ${Math.max(...timings).toFixed(0)} ms；其中 ${concurrent} 个与文件传输重叠。仅隔离本机注入到客户端读取，不包含 paint 或公网。`);
    console.log(`手机上行调度：${transferTraffic.posts}次POST、${transferTraffic.bytes}字节、最大批次${transferTraffic.maxBatch}字节。`);
    assert.ok(transferTraffic.maxBatch <= 16 * 1024, '实时流期间不扩大上行批次预算');
    assert.ok(Number(p95(timings)) <= 300, `固定约10Hz正文与${label}并发时，客户端读取P95必须不超过300ms，实际${p95(timings)}ms`);
    transferTraffic = undefined;
  }
  try {
    await measureTransfer('上传', uploadLarge, large.length);
    await measureTransfer('下载', downloadLarge, large.length);
    await measureTransfer('同时上传和下载', () => Promise.all([uploadLarge(), downloadLarge()]), large.length * 2);
  } finally {
    probeLifetime.abort();
    await probeStream;
  }

  const started = performance.now();
  await downloadLarge();
  const duration = performance.now() - started;
  console.log(`5MiB 无实时订阅下载：${duration.toFixed(0)} ms，${(large.length / 1024 / 1024 / (duration / 1000)).toFixed(2)} MiB/s；同隧道全文校验通过。`);

} finally { connection.close(); }
