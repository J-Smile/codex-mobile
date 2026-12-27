import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick } from 'vue';
import { useDesktopUpgrade } from '../../apps/mobile/src/features/settings/useDesktopUpgrade.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };

function fixture(t, respond) {
  const original = new Map(['document', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const calls = [], finished = [];
  globalThis.document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => null });
  globalThis.fetch = async (url, options) => {
    const call = { url, method: options.method || 'GET', signal: options.signal };
    calls.push(call);
    return respond(call);
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const scope = effectScope();
  const upgrade = scope.run(() => useDesktopUpgrade(result => finished.push(result)));
  t.after(() => {
    scope.stop();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { scope, upgrade, calls, finished, poll: async () => { t.mock.timers.tick(2000); await settle(); } };
}

test('UPDATE-002 下载校验解压共用checking，ready不误报中断，版本回读才确认升级', async t => {
  let update = { phase: 'checking', stage: 'checking', message: '正在检查正式版本' };
  let version = '0.3.28';
  const f = fixture(t, call => Response.json(call.method === 'POST' ? { accepted: true } : { version, update }));
  const panel = [];
  await f.upgrade.start(version, (result, settings) => panel.push({ result, settings }));
  await settle();
  await f.upgrade.start(version);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  for (const stage of ['downloading', 'verifying', 'extracting']) {
    update = { phase: 'checking', stage, message: stage, downloadedBytes: 1048576, totalBytes: null, elapsedMs: 2000, stageTimingsMs: { checking: 100 } };
    await f.poll();
    assert.equal(f.upgrade.upgrading.value, true);
    assert.deepEqual(f.upgrade.progress.value, update);
    assert.deepEqual(f.finished, []);
  }
  update = { phase: 'ready', message: '更新已通过校验' };
  await f.poll();
  assert.equal(f.upgrade.upgrading.value, true);
  assert.deepEqual(f.finished, []);
  update = { phase: 'applying', message: '正在切换版本' };
  await f.poll();
  assert.equal(f.upgrade.reconnecting.value, true);
  assert.deepEqual(panel, []);
  version = '0.3.29';
  await f.poll();
  assert.deepEqual(panel, [{ result: f.finished[0], settings: { version, update } }]);
  assert.deepEqual(f.finished, [{ message: '已更新到 v0.3.29。', failed: false, updated: true }]);
  assert.equal(f.upgrade.upgrading.value, false);
  assert.equal(f.upgrade.progress.value, undefined);
});

test('UPDATE-003 旧桌面checking仍可等待，失败释放状态后允许用户重试', async t => {
  let update = { phase: 'checking', message: '旧桌面正在准备' };
  const f = fixture(t, call => Response.json(call.method === 'POST' ? { accepted: true } : { version: '0.3.28', update }));
  const panel = [];
  await f.upgrade.start('0.3.28', (result, settings) => panel.push({ result, settings }));
  await settle();
  assert.equal(f.upgrade.progress.value.stage, undefined);
  assert.equal(f.upgrade.upgrading.value, true);
  update = { phase: 'error', message: '安装包校验失败' };
  await f.poll();
  assert.deepEqual(f.finished, [{ message: '安装包校验失败', failed: true, updated: false }]);
  assert.deepEqual(panel, [{ result: f.finished[0], settings: { version: '0.3.28', update } }]);
  update = { phase: 'current', message: '当前已是最新正式版本。' };
  await f.upgrade.start('0.3.28');
  await settle();
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
  assert.equal(f.finished.at(-1).failed, false);
  assert.equal(panel.length, 1);
  assert.equal(f.upgrade.upgrading.value, false);
});

test('UPDATE-006 提交超时后首次同版空闲只报未确认，手动重试才再次提交', async t => {
  const version = '0.3.28';
  const f = fixture(t, call => {
    if (call.method === 'GET') return Response.json({ version, update: { phase: 'idle', message: '' } });
    if (f.calls.length > 1) return Response.json({ ok: true }, { status: 202 });
    return new Promise((_, reject) => {
      call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
    });
  });
  const requests = () => f.calls.map(call => [call.method, call.url]);
  const submission = ['POST', '/api/update'];
  const read = ['GET', '/api/update-settings'];
  const pending = f.upgrade.start(version);
  t.mock.timers.tick(9_999);
  await f.upgrade.start(version);
  assert.deepEqual(requests(), [submission]);
  assert.equal(f.calls[0].signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(f.calls[0].signal.aborted, true);
  await pending;
  await settle();
  assert.deepEqual(requests(), [submission, read]);
  assert.deepEqual(f.finished, [{ message: '未能确认电脑已收到升级请求，请重试。', failed: true, updated: false }]);
  assert.equal(f.upgrade.upgrading.value, false);
  assert.equal(f.upgrade.reconnecting.value, false);
  assert.equal(f.upgrade.progress.value, undefined);

  await f.poll();
  assert.deepEqual(requests(), [submission, read], '首次空闲结束本轮，不再轮询或自动重发');
  await f.upgrade.start(version);
  await settle();
  assert.deepEqual(requests(), [submission, read, submission, read]);
  assert.equal(f.finished.length, 2);
  assert.deepEqual(f.finished[1], { message: '升级已中断，请重试。', failed: true, updated: false });
});

test('UPDATE-006 丢失升级回执只查状态，换电脑后旧查询迟到不影响新升级或追加请求', async t => {
  let finish;
  const f = fixture(t, call => {
    if (call.method === 'POST') throw new TypeError('lost response');
    return new Promise(resolve => { finish = resolve; });
  });
  document.querySelector = selector => selector === 'meta[name="codex-mobile-relay"]' ? {} : null;
  const release = bindRelayDesktop('fixture', 'A', globalThis.fetch);
  t.after(release);
  await f.upgrade.start('0.3.28');
  await settle();
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  const read = f.calls.find(call => call.method === 'GET');
  f.scope.stop();
  assert.equal(read.signal.aborted, true);
  release();

  const currentCalls = [], currentResults = [];
  let update = { phase: 'checking', message: '新电脑正在检查版本' };
  t.after(bindRelayDesktop('fixture', 'B', async (url, options) => {
    currentCalls.push([options.method || 'GET', url]);
    return Response.json(options.method === 'POST' ? { ok: true } : { version: '0.3.28', update });
  }));
  const scope = effectScope();
  t.after(() => scope.stop());
  const current = scope.run(() => useDesktopUpgrade(result => currentResults.push(result)));
  await current.start('0.3.28');
  await settle();
  finish(Response.json({ version: '0.3.29', update: { phase: 'current' } }));
  await settle();
  assert.deepEqual(current.progress.value, update);
  assert.deepEqual(currentResults, []);
  update = { phase: 'current', message: '已是最新版本' };
  await f.poll();
  assert.deepEqual(currentCalls, [['POST', '/api/update'], ['GET', '/api/update-settings'], ['GET', '/api/update-settings']]);
  assert.deepEqual(currentResults, [{ message: '当前已是最新正式版本。', failed: false, updated: false }]);
  assert.deepEqual(f.finished, []);
  assert.equal(f.calls.length, 2);
  assert.equal(f.upgrade.progress.value, undefined);
});

test('UPDATE-006 重新配对要求结束升级等待，不把认证失败当作安装成功', async t => {
  const f = fixture(t, call => call.method === 'POST'
    ? Response.json({ accepted: true })
    : Response.json({ message: 'expired' }, { status: 401 }));
  await f.upgrade.start('0.3.28');
  await settle();
  assert.deepEqual(f.finished, [{ message: '连接已过期，请重新配对。', failed: true, updated: false }]);
  assert.equal(f.upgrade.upgrading.value, false);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('升级进度读取中断时提示重连，恢复后沿用本次升级并显示实际进度', async t => {
  let offline = false;
  let update = { phase: 'checking', stage: 'verifying', message: '校验中' };
  const f = fixture(t, call => {
    if (call.method === 'POST') return Response.json({ accepted: true });
    if (offline) return Response.json({ message: '服务暂不可用' }, { status: 503 });
    return Response.json({ version: '0.3.28', update });
  });
  await f.upgrade.start('0.3.28');
  await settle();
  offline = true;
  await f.poll();
  assert.equal(f.upgrade.reconnecting.value, true);
  assert.match(f.upgrade.progress.value.message, /重新连接/);
  assert.equal(f.upgrade.progress.value.stage, 'verifying');
  offline = false;
  update = { phase: 'ready', message: '校验完成' };
  await f.poll();
  assert.equal(f.upgrade.reconnecting.value, false);
  assert.deepEqual(f.upgrade.progress.value, update);
  assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET', 'GET', 'GET']);
  assert.deepEqual(f.finished, []);
});

test('UPDATE-006 超时后回读恢复会重置等待时长，只有连续读取失败满 75 秒才结束', async t => {
  let available = false;
  const f = fixture(t, call => {
    if (call.method === 'POST') return Response.json({ message: '回执超时' }, { status: 408 });
    if (!available) return Response.json({ message: '暂时不可用' }, { status: 503 });
    return Response.json({ version: '0.3.28', update: { phase: 'queued', message: '电脑正在准备升级。' } });
  });
  await f.upgrade.start('0.3.28');
  await settle();
  assert.equal(f.upgrade.reconnecting.value, true);
  available = true;
  await f.poll();
  assert.equal(f.upgrade.reconnecting.value, false);
  assert.equal(f.upgrade.progress.value.phase, 'queued');

  available = false;
  await f.poll();
  for (let elapsedSeconds = 2; elapsedSeconds < 75; elapsedSeconds += 2) await f.poll();
  assert.deepEqual(f.finished, [], '第二段连续失败 74 秒，不能沿用首次断开时间');
  assert.equal(f.upgrade.reconnecting.value, true);
  await f.poll();
  assert.deepEqual(f.finished, [{ message: '暂未重新连上电脑，请确认 Codex Mobile 服务已启动。', failed: true, updated: false }]);
  assert.equal(f.upgrade.reconnecting.value, false);
  assert.equal(f.upgrade.upgrading.value, false);
  assert.equal(f.upgrade.progress.value, undefined);
  const count = f.calls.length;
  await f.poll();
  assert.equal(f.calls.length, count);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('升级轮询在后台等待，回到前台只读一次，停止后不再唤醒', async t => {
  const f = fixture(t, call => Response.json(call.method === 'POST'
    ? { accepted: true } : { version: '0.3.28', update: { phase: 'checking', message: '校验中' } }));
  document.hidden = true;
  await f.upgrade.start('0.3.28');
  await f.poll();
  assert.deepEqual(f.calls.map(call => call.method), ['POST']);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.deepEqual(f.calls.map(call => call.method), ['POST', 'GET']);
  await f.poll();
  assert.equal(f.calls.length, 3);

  document.hidden = true;
  await f.poll();
  f.upgrade.stop();
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await f.poll();
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.finished, []);
});
