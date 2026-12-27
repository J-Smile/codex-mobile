import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { parseConnectionKey } from '../../apps/mobile/src/features/pairing/connectionLink.ts';
import { accountChangeKey } from '../../apps/mobile/src/features/relay/devices.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/pairing/QrConnect.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'qr-connect', inlineTemplate: true });
const compiled = ts.transpileModule(script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const key = 'a'.repeat(32);

// 挂载真实模板和生命周期，只替换扫码库及其加载、系统选图窗和异步邀请校验。
async function mount({
  relay = true, target, hidden = false, startup, image,
  loadScanner = scannerModule => scannerModule,
  isSecureContext = true, mediaDevices = { getUserMedia() {} },
  readPairingInvitation = () => ({ id: 'B' }),
} = {}) {
  const events = [], scanners = [];
  const window = Object.assign(new EventTarget(), { isSecureContext });
  const document = Object.assign(new EventTarget(), { hidden });
  const dialog = vue.markRaw({
    open: false, closes: 0,
    showModal() { this.open = true; },
    close() { this.open = false; this.closes++; },
  });
  const input = vue.markRaw({ click() {}, files: [] });
  class Scanner {
    pauses = [];
    destroys = 0;
    constructor(video, decode) {
      this.video = video;
      this.frame = (data = key) => decode({ data });
      scanners.push(this);
    }
    start() { return scanners.length === 1 ? startup : undefined; }
    pause(immediate) { this.pauses.push(immediate); }
    destroy() { this.destroys++; }
    static scanImage(file) { return file.result ?? image; }
  }
  const icon = () => null;
  const imports = {
    vue,
    get 'qr-scanner'() { return loadScanner({ __esModule: true, default: Scanner }); },
    '@element-plus/icons-vue': { Camera: icon, Close: icon, Loading: icon, Picture: icon, Refresh: icon },
    './connectionLink': { parseConnectionKey },
    '../relay/devices': { accountChangeKey, readPairingInvitation },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', 'document', 'navigator', compiled)(
    name => imports[name], module, module.exports, window, document, { mediaDevices },
  );
  const buttons = new Set();
  let videoCount = 0;
  let alert;
  const renderer = vue.createRenderer({
    createElement(tag) {
      if (tag === 'dialog') return dialog;
      if (tag === 'input') return input;
      const element = vue.markRaw({});
      if (tag === 'button') buttons.add(element);
      if (tag === 'video') videoCount++;
      return element;
    },
    patchProp(element, name, _, value) {
      element[name] = value;
      if (name === 'role' && value === 'alert') alert = element;
    },
    createText: () => ({}), createComment: () => ({}), setText() {},
    setElementText(element, text) { element.text = text; },
    insert(node, parent) { node.parent = parent; },
    remove(node) {
      buttons.delete(node);
      if (node === alert) alert = undefined;
    },
    parentNode: node => node.parent, nextSibling: () => null,
  });
  function resourceState() {
    return {
      visibilityListeners: getEventListeners(document, 'visibilitychange').length,
      storageListeners: getEventListeners(window, 'storage').length,
      closes: dialog.closes,
      scanners: scanners.map(({ pauses, destroys }) => ({ pauses: [...pauses], destroys })),
    };
  }
  let resourcesAtPair;
  const props = vue.shallowReactive({ relay, target, login: false });
  const app = renderer.createApp(() => vue.h(module.exports.default, {
    ...props, onClose: () => events.push('close'),
    onPair(value) {
      resourcesAtPair = resourceState();
      events.push(['pair', value]);
    },
    onConnect: value => events.push(['connect', value]),
  }));
  app.mount({});
  await setImmediate();
  return {
    dialog, input, events, scanners, Scanner, props,
    setHidden(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    storage(key) { window.dispatchEvent(Object.assign(new Event('storage'), { key })); },
    get videoCount() { return videoCount; },
    get issue() { return alert?.text; },
    get album() { return [...buttons].find(button => button.class.includes('scanner-album')); },
    get close() { return [...buttons].find(button => button['aria-label'] === '关闭扫码'); },
    get retry() { return [...buttons].find(button => button.class === 'secondary-button'); },
    unmount() {
      app.unmount();
      const released = {
        visibilityListeners: 0, storageListeners: 0, closes: 1,
        scanners: scanners.map(() => ({ pauses: [true], destroys: 1 })),
      };
      if (resourcesAtPair) assert.deepEqual(resourcesAtPair, released, '父层收到邀请时扫码资源应已释放');
      assert.deepEqual(resourceState(), released);
    },
  };
}

test('打开相册即隔离旧帧，取消和空选择保留扫码窗，重试可连接', async () => {
  for (const type of ['cancel', 'change']) {
    const f = await mount({ relay: false });
    const [old] = f.scanners;
    f.album.onClick();
    old.frame();
    assert.equal(old.destroys, 1);
    await vue.nextTick();
    const event = { type, target: f.input, stopPropagation() {} };
    if (type === 'cancel') f.input.onCancel(event);
    else await f.input.onChange(event);
    await vue.nextTick();
    old.frame();
    assert.deepEqual(f.events, []);
    assert.equal(f.dialog.open, true);
    assert.equal(f.videoCount, 1, '选图和取消期间不创建空视频');
    f.retry.onClick();
    await setImmediate();
    assert.equal(f.videoCount, 2);
    assert.notEqual(f.scanners[1].video, old.video);
    f.scanners[1].frame();
    assert.deepEqual(f.events, [['connect', key]]);
    f.unmount();
  }
});

test('同一相机扫错电脑后可继续扫码，校验中的重复帧和成功关闭后的旧帧不重复配对', async () => {
  const wrong = Promise.withResolvers();
  const valid = Promise.withResolvers();
  const checked = [];
  const f = await mount({
    target: { id: 'B', name: '电脑 B' },
    readPairingInvitation(value) {
      checked.push(value);
      return value === 'A' ? wrong.promise : valid.promise;
    },
  });
  const [camera] = f.scanners;
  camera.frame('A');
  camera.frame('A');
  assert.deepEqual(checked, ['A']);
  wrong.reject(Error('请扫描「电脑 B」的云连接二维码。'));
  await setImmediate();
  assert.equal(f.issue, '请扫描「电脑 B」的云连接二维码。');
  assert.equal(f.dialog.open, true);
  assert.equal(camera.destroys, 0);
  assert.deepEqual(f.events, []);

  camera.frame('B');
  await setImmediate();
  camera.frame('B');
  assert.deepEqual(checked, ['A', 'B']);
  assert.deepEqual(f.events, []);
  valid.resolve({ id: 'B' });
  await setImmediate();
  assert.equal(f.issue, undefined);
  assert.equal(f.dialog.open, false);
  assert.equal(camera.destroys, 1);
  assert.deepEqual(f.events, [['pair', { id: 'B' }]]);
  camera.frame('A');
  camera.frame('B');
  await setImmediate();
  assert.deepEqual(checked, ['A', 'B']);
  assert.deepEqual(f.events, [['pair', { id: 'B' }]]);
  assert.equal(f.scanners.length, 1);
  f.unmount();
});

test('关闭、Esc、遮罩、原生关闭和卸载均丢弃迟到的邀请校验，重开只配对一次', async () => {
  for (const exit of ['button', 'escape', 'backdrop', 'native', 'unmount']) {
    const pending = Promise.withResolvers();
    const f = await mount({ readPairingInvitation: () => pending.promise });
    const [old] = f.scanners;
    old.frame();
    const event = { target: f.dialog, currentTarget: f.dialog, preventDefault() {} };
    if (exit === 'button') f.close.onClick();
    if (exit === 'escape') f.dialog.onCancel(event);
    if (exit === 'backdrop') f.dialog.onClick(event);
    if (exit === 'native') { f.dialog.close(); f.dialog.onClose(); }
    if (exit !== 'unmount') {
      assert.equal(f.dialog.open, false);
      assert.equal(old.destroys, 1);
    }
    f.unmount();
    const next = await mount();
    old.frame();
    pending.resolve({ id: 'old' });
    await setImmediate();
    assert.deepEqual(f.events, exit === 'unmount' ? [] : ['close']);
    next.scanners[0].frame();
    await setImmediate();
    assert.deepEqual(next.events, [['pair', { id: 'B' }]]);
    next.unmount();
  }
});

test('父层卸载扫码窗后，旧相册识别不再校验，已开始的校验也不再提交邀请', async t => {
  for (const checking of [false, true]) {
    const pending = Promise.withResolvers();
    const readPairingInvitation = t.mock.fn(() => pending.promise);
    const f = await mount({ image: checking ? { data: key } : pending.promise, readPairingInvitation });
    f.album.onClick();
    f.input.files = [{}];
    const reading = f.input.onChange({ type: 'change', target: f.input });
    await setImmediate();
    assert.equal(readPairingInvitation.mock.callCount(), checking ? 1 : 0);
    f.unmount();
    pending.resolve(checking ? { id: 'old' } : { data: key });
    await reading;
    assert.equal(readPairingInvitation.mock.callCount(), checking ? 1 : 0);
    assert.deepEqual(f.events, []);
  }
});

test('相册识别完成前取消或关闭，不接受迟到的局域网连接', async () => {
  for (const cancel of [true, false]) {
    const pending = Promise.withResolvers();
    const f = await mount({ relay: false, image: pending.promise });
    f.album.onClick();
    f.input.files = [{}];
    const reading = f.input.onChange({ type: 'change', target: f.input });
    await setImmediate();
    if (cancel) f.input.onCancel({ type: 'cancel', target: f.input, stopPropagation() {} });
    else f.close.onClick();
    pending.resolve({ data: key });
    await reading;
    assert.deepEqual(f.events, cancel ? [] : ['close']);
    if (cancel) assert.equal(f.album.disabled, false);
    f.unmount();
  }
});

test('相机和相册加载扫码库均失败后保留操作，库恢复时原窗可重试相机', async t => {
  let available = false;
  const loadScanner = t.mock.fn(scannerModule => {
    if (!available) throw Error('扫码库加载失败');
    return scannerModule;
  });
  const f = await mount({ loadScanner });
  assert.equal(loadScanner.mock.callCount(), 1);
  assert.equal(f.issue, '扫码功能加载失败，请稍后再试。');
  assert.equal(f.retry.disabled, false);
  assert.equal(f.album.disabled, false);
  f.album.onClick();
  f.input.files = [{}];
  await f.input.onChange({ type: 'change', target: f.input });
  await vue.nextTick();
  assert.equal(loadScanner.mock.callCount(), 2);
  assert.equal(f.scanners.length, 0);
  assert.equal(f.dialog.open, true);
  assert.equal(f.issue, '扫码功能加载失败，请稍后再试。');
  assert.equal(f.album.disabled, false);
  assert.equal(f.retry.disabled, false);
  assert.deepEqual(f.events, []);

  available = true;
  f.retry.onClick();
  await setImmediate();
  assert.equal(loadScanner.mock.callCount(), 3);
  assert.equal(f.scanners.length, 1);
  assert.equal(f.issue, undefined);
  f.unmount();
});

function deferFirstScannerLoad(t) {
  const loading = Promise.withResolvers();
  const loadScanner = t.mock.fn(scannerModule => scannerModule);
  // 让 TypeScript 的 __importStar 原样返回首次加载的 Promise，避免把它包装成默认导出。
  loadScanner.mock.mockImplementationOnce(scannerModule =>
    Object.assign(loading.promise.then(() => scannerModule), { __esModule: true }));
  return { loadScanner, finishLoading: loading.resolve, failLoading: loading.reject };
}

test('相册加载扫码库的失败迟到，不打断回前台后手动恢复的取景', async t => {
  const { loadScanner, failLoading } = deferFirstScannerLoad(t);
  const f = await mount({ loadScanner, hidden: true, relay: false });
  f.setHidden(false);
  f.album.onClick();
  f.input.files = [{}];
  const reading = f.input.onChange({ type: 'change', target: f.input });
  await setImmediate();
  assert.equal(loadScanner.mock.callCount(), 1);
  assert.equal(f.album.disabled, true);
  f.setHidden(true);
  f.setHidden(false);
  await vue.nextTick();
  f.retry.onClick();
  await setImmediate();
  assert.equal(f.scanners.length, 1);
  failLoading(Error('旧扫码库加载失败'));
  await reading;
  await vue.nextTick();
  assert.equal(f.issue, undefined);
  assert.equal(f.retry, undefined);
  f.scanners[0].frame();
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
});

test('扫码库加载中切到后台，迟到的模块不自动取景，回前台可手动启动', async t => {
  const { loadScanner, finishLoading } = deferFirstScannerLoad(t);
  const f = await mount({ loadScanner });
  assert.equal(loadScanner.mock.callCount(), 1);
  assert.equal(f.scanners.length, 0);
  assert.equal(f.issue, undefined);
  assert.equal(f.retry, undefined);
  f.setHidden(true);
  f.setHidden(false);
  finishLoading();
  await setImmediate();
  assert.equal(f.scanners.length, 0);
  assert.equal(f.retry.disabled, false);
  f.retry.onClick();
  await setImmediate();
  assert.equal(loadScanner.mock.callCount(), 2);
  assert.equal(f.scanners.length, 1);
  f.unmount();
});

test('扫码窗已挂载但扫码库尚未返回，父层卸载后不再创建扫码器', async t => {
  const { loadScanner, finishLoading } = deferFirstScannerLoad(t);
  const f = await mount({ loadScanner });
  assert.equal(f.dialog.open, true);
  assert.equal(loadScanner.mock.callCount(), 1);
  assert.equal(f.scanners.length, 0);
  assert.equal(f.retry, undefined);
  f.unmount();
  finishLoading();
  await setImmediate();
  assert.equal(f.scanners.length, 0);
  assert.deepEqual(f.events, []);
});

test('启动失败后旧帧失效，重试使用新的取景流', async () => {
  const startup = Promise.withResolvers();
  const f = await mount({ startup: startup.promise, relay: false });
  startup.reject(new Error('相机未授权'));
  await setImmediate();
  assert.equal(f.issue, '相机暂时不可用，请检查网页的相机权限。');
  f.scanners[0].frame();
  assert.deepEqual(f.events, []);
  assert.equal(f.scanners[0].destroys, 1);
  f.retry.onClick();
  await setImmediate();
  f.scanners[1].frame();
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
});

test('已取流但视频播放失败时停止残留轨道并解绑，重试使用新视频', async t => {
  const startup = Promise.withResolvers();
  const f = await mount({ startup: startup.promise, relay: false });
  const [old] = f.scanners;
  const stop = t.mock.fn();
  old.video.srcObject = { getTracks: () => [{ stop }] };
  startup.reject(new Error('取景视频播放失败'));
  await setImmediate();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(old.video.srcObject, null);
  assert.equal(old.destroys, 1);
  assert.equal(f.scanners.length, 1);
  assert.equal(f.album.disabled, false);
  f.retry.onClick();
  await setImmediate();
  assert.notEqual(f.scanners[1].video, old.video);
  f.scanners[1].frame();
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
  assert.equal(stop.mock.callCount(), 1);
});

test('前台取景结束后暂停并保留相册，手动重试后旧视频结束不打断新取景', async () => {
  const f = await mount({ relay: false });
  const [old] = f.scanners;
  old.frame('无效二维码');
  await vue.nextTick();
  assert.match(f.issue, /这不是 Codex 连接二维码/);
  old.video.onEnded({ currentTarget: old.video });
  await setImmediate();
  assert.deepEqual(old.pauses, [true]);
  assert.equal(old.destroys, 1);
  assert.equal(f.dialog.open, true);
  assert.match(f.issue, /扫描已暂停/);
  assert.equal(f.album.disabled, false);
  assert.equal(f.retry.disabled, false);
  assert.equal(f.scanners.length, 1);

  f.retry.onClick();
  await setImmediate();
  const next = f.scanners[1];
  assert.notEqual(next.video, old.video);
  old.video.onEnded({ currentTarget: old.video });
  old.frame();
  await vue.nextTick();
  assert.deepEqual(f.events, []);
  assert.equal(f.issue, undefined);
  assert.equal(f.retry, undefined);
  assert.equal(next.destroys, 0);
  next.frame();
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
});

test('等待相机权限时取消选图并重试，旧启动失败不关闭新相机', async () => {
  const startup = Promise.withResolvers();
  const f = await mount({ startup: startup.promise });
  const [old] = f.scanners;
  f.album.onClick();
  f.input.onCancel({ type: 'cancel', target: f.input, stopPropagation() {} });
  await vue.nextTick();
  assert.equal(old.destroys, 1);
  f.retry.onClick();
  await setImmediate();
  startup.reject(new Error('旧相机启动失败'));
  old.frame();
  await setImmediate();
  assert.deepEqual(f.events, []);
  assert.equal(f.scanners[1].destroys, 0);
  f.scanners[1].frame();
  await setImmediate();
  assert.deepEqual(f.events, [['pair', { id: 'B' }]]);
  f.unmount();
});

test('等待相机权限时父层卸载 A，重开 B 后即使 A 的相机启动成功也只配对 B', async t => {
  const startup = Promise.withResolvers();
  const readPairingInvitation = t.mock.fn(value => ({ id: value }));
  const previous = await mount({
    target: { id: 'A', name: '电脑 A' }, startup: startup.promise, readPairingInvitation,
  });
  const [old] = previous.scanners;
  previous.unmount();

  const target = { id: 'B', name: '电脑 B' };
  const next = await mount({ target, readPairingInvitation });
  startup.resolve();
  await setImmediate();
  old.frame('A');
  await setImmediate();
  assert.equal(readPairingInvitation.mock.callCount(), 0);
  assert.deepEqual(old.pauses, [true]);
  assert.equal(old.destroys, 1);
  assert.deepEqual(previous.events, []);
  assert.equal(next.dialog.open, true);
  assert.equal(next.scanners[0].destroys, 0);
  assert.deepEqual(next.events, []);

  next.scanners[0].frame('B');
  await setImmediate();
  assert.deepEqual(readPairingInvitation.mock.calls.map(call => call.arguments), [['B', target]]);
  assert.deepEqual(next.events, [['pair', { id: 'B' }]]);
  next.unmount();
});

test('校验中切换或清空电脑、登录状态变化或跨页换号会关闭扫码，同一电脑改名仍可配对', async () => {
  for (const change of ['switch', 'clear', 'login', 'account', 'rename']) {
    const pending = Promise.withResolvers();
    const target = { id: 'A', name: '原电脑' };
    const checked = [];
    const f = await mount({
      target,
      readPairingInvitation(_, device) { checked.push(device); return pending.promise; },
    });
    const [camera] = f.scanners;
    camera.frame();
    assert.deepEqual(checked, [target]);
    if (change === 'switch') f.props.target = { id: 'B', name: target.name };
    if (change === 'clear') f.props.target = undefined;
    if (change === 'login') f.props.login = true;
    if (change === 'account') f.storage(accountChangeKey);
    if (change === 'rename') {
      f.storage('unrelated');
      f.props.target = { id: 'A', name: '新名称' };
    }
    await vue.nextTick();
    assert.equal(f.dialog.open, change === 'rename');
    pending.resolve({ id: 'A' });
    await setImmediate();
    assert.deepEqual(f.events, change === 'rename' ? [['pair', { id: 'A' }]] : ['close']);
    f.unmount();
  }
});

test('系统选图期间旧相机邀请校验成功不触发配对，只提交相册选中的邀请', async () => {
  const old = Promise.withResolvers();
  const checked = [];
  const f = await mount({
    image: { data: 'B' },
    readPairingInvitation(value) {
      checked.push(value);
      return value === 'A' ? old.promise : { id: value };
    },
  });
  f.scanners[0].frame('A');
  assert.deepEqual(checked, ['A']);
  f.album.onClick();
  old.resolve({ id: 'A' });
  await setImmediate();
  assert.equal(f.dialog.open, true);
  assert.deepEqual(f.events, []);

  f.input.files = [{}];
  await f.input.onChange({ type: 'change', target: f.input });
  assert.deepEqual(checked, ['A', 'B']);
  assert.deepEqual(f.events, [['pair', { id: 'B' }]]);
  f.unmount();
});

test('系统选图期间切换或清空目标电脑、跨页换号后，迟到的图片不解码也不校验邀请', async t => {
  const target = { id: 'A', name: '原电脑' };
  for (const change of ['switch', 'clear', 'unmount', 'account']) {
    const readPairingInvitation = t.mock.fn(() => ({ id: target.id }));
    const f = await mount({ target, readPairingInvitation });
    const openPicker = t.mock.method(f.input, 'click');
    const scanImage = t.mock.method(f.Scanner, 'scanImage');
    f.album.onClick();
    assert.equal(openPicker.mock.callCount(), 1);
    const onChange = f.input.onChange;
    if (change === 'unmount') {
      // 目录移除目标时，父层同时收起扫码窗，组件直接卸载。
      f.unmount();
    } else if (change === 'account') {
      f.storage('unrelated');
      assert.equal(f.dialog.open, true);
      assert.deepEqual(f.events, []);
      f.storage(accountChangeKey);
      assert.deepEqual(f.events, ['close']);
    } else {
      f.props.target = change === 'switch' ? { id: 'B', name: target.name } : undefined;
      await vue.nextTick();
    }
    assert.equal(f.dialog.open, false);

    f.input.files = [{ result: { data: key } }];
    await onChange({ type: 'change', target: f.input });
    assert.equal(scanImage.mock.callCount(), 0);
    assert.equal(readPairingInvitation.mock.callCount(), 0);
    if (change !== 'unmount') {
      f.dialog.onClose();
      f.unmount();
    }
    assert.deepEqual(f.events, change === 'unmount' ? [] : ['close']);
  }
});

test('选图时页面隐藏，恢复前或恢复后交回文件，扫码库返回前换电脑都不解码旧图', async t => {
  for (const fileWhileHidden of [true, false]) {
    const { loadScanner, finishLoading } = deferFirstScannerLoad(t);
    const readPairingInvitation = t.mock.fn(() => ({ id: 'A' }));
    const f = await mount({
      target: { id: 'A', name: '电脑 A' }, mediaDevices: {}, loadScanner, readPairingInvitation,
    });
    assert.equal(loadScanner.mock.callCount(), 0);
    const scanImage = t.mock.method(f.Scanner, 'scanImage');
    f.album.onClick();
    f.setHidden(true);
    if (!fileWhileHidden) f.setHidden(false);
    f.input.files = [{ result: { data: key } }];
    const reading = f.input.onChange({ type: 'change', target: f.input });
    await setImmediate();
    // 只在前台要求开始加载，不限定后台收到文件时是否立即处理。
    if (!fileWhileHidden) {
      assert.equal(loadScanner.mock.callCount(), 1);
      assert.equal(f.album.disabled, true);
    }
    f.props.target = { id: 'B', name: '电脑 B' };
    await vue.nextTick();
    assert.equal(f.dialog.open, false);
    if (fileWhileHidden) f.setHidden(false);
    finishLoading();
    await reading;
    assert.equal(scanImage.mock.callCount(), 0);
    assert.equal(readPairingInvitation.mock.callCount(), 0);
    assert.deepEqual(f.events, ['close']);
    f.unmount();
  }
});

test('取景或相册校验中切到后台，回前台手动重试，旧结果不配对也不打断新校验', async () => {
  for (const source of ['camera', 'album']) {
    const checks = [];
    const f = await mount({
      image: { data: key },
      readPairingInvitation() {
        const check = Promise.withResolvers();
        checks.push(check);
        return check.promise;
      },
    });
    const [old] = f.scanners;
    if (source === 'camera') old.frame();
    else {
      f.album.onClick();
      f.input.files = [{}];
      void f.input.onChange({ type: 'change', target: f.input });
      await setImmediate();
    }
    assert.equal(checks.length, 1);
    f.setHidden(true);
    assert.equal(old.destroys, 1);
    f.setHidden(false);
    await vue.nextTick();
    assert.equal(f.dialog.open, true);
    assert.equal(f.scanners.length, 1);
    assert.equal(f.issue, '扫描已暂停，点击重试继续。');
    assert.equal(f.retry.disabled, false);
    f.retry.onClick();
    await setImmediate();
    const next = f.scanners[1];
    assert.notEqual(next.video, old.video);
    old.frame();
    assert.equal(checks.length, 1);
    next.frame();
    checks[0].resolve({ id: 'old' });
    await setImmediate();
    assert.deepEqual(f.events, []);
    assert.equal(next.destroys, 0);
    next.frame();
    assert.equal(checks.length, 2);
    checks[1].resolve({ id: 'new' });
    await setImmediate();
    assert.deepEqual(f.events, [['pair', { id: 'new' }]]);
    f.unmount();
  }
});

test('非安全上下文中局域网直连首次选图即可从链接提取密钥，不启动相机', async () => {
  const f = await mount({
    relay: false, isSecureContext: false,
    image: { data: 'http://mobile.example/#key=' + key },
  });
  f.album.onClick();
  f.input.files = [{}];
  await f.input.onChange({ type: 'change', target: f.input });
  assert.deepEqual(f.events, [['connect', key]]);
  assert.equal(f.scanners.length, 0);
  assert.equal(f.dialog.open, false);
  f.unmount();
});

test('非安全上下文或缺少 getUserMedia 时仅用相册配对，切后台后重选只校验并提交新图', async t => {
  for (const environment of [{ isSecureContext: false }, { mediaDevices: {} }]) {
    const old = Promise.withResolvers();
    const current = Promise.withResolvers();
    const checked = [];
    const f = await mount({
      ...environment,
      readPairingInvitation(value) {
        checked.push(value);
        return { id: value };
      },
    });
    assert.equal(f.scanners.length, 0);
    assert.equal(f.retry, undefined);
    assert.equal(f.album.disabled, false);
    assert.equal(f.issue, environment.isSecureContext === false
      ? '网页需要 HTTPS 地址才能打开相机。' : '当前浏览器无法使用相机。');
    f.input.click = t.mock.fn();
    f.album.onClick();
    assert.equal(f.input.click.mock.callCount(), 1);
    f.input.files = [{ result: old.promise }];
    const first = f.input.onChange({ type: 'change', target: f.input });
    await setImmediate();
    assert.equal(f.album.disabled, true);
    f.setHidden(true);
    f.setHidden(false);
    await vue.nextTick();
    assert.equal(f.dialog.open, true);
    assert.equal(f.album.disabled, false);
    assert.equal(f.retry, undefined);
    assert.equal(f.issue, '扫描已暂停，请重新从相册选择二维码图片。');

    f.album.onClick();
    assert.equal(f.input.click.mock.callCount(), 2);
    f.input.files = [{ result: current.promise }];
    const second = f.input.onChange({ type: 'change', target: f.input });
    await setImmediate();
    old.resolve({ data: 'old' });
    await first;
    assert.equal(f.album.disabled, true);
    assert.equal(f.issue, undefined);
    assert.deepEqual(checked, []);
    assert.deepEqual(f.events, []);
    current.resolve({ data: 'current' });
    await second;
    assert.deepEqual(checked, ['current']);
    assert.deepEqual(f.events, [['pair', { id: 'current' }]]);
    assert.equal(f.dialog.open, false);
    assert.equal(f.scanners.length, 0);
    assert.equal(f.videoCount, 0, '仅使用相册时无需视频节点');
    f.unmount();
  }
});

test('局域网后台挂载不启动相机，切后台丢弃识别中的图片，重新选图可正常连接', async () => {
  const image = Promise.withResolvers();
  const f = await mount({ relay: false, hidden: true, image: image.promise });
  assert.equal(f.scanners.length, 0);
  f.setHidden(false);
  f.storage(accountChangeKey);
  f.album.onClick();
  f.input.files = [{}];
  const reading = f.input.onChange({ type: 'change', target: f.input });
  await setImmediate();
  assert.equal(f.album.disabled, true);
  f.setHidden(true);
  f.setHidden(false);
  image.resolve({ data: key });
  await reading;
  assert.deepEqual(f.events, []);
  assert.equal(f.album.disabled, false);
  // 系统选图窗本身也可能触发前后台切换，返回后新选择的图片应有效。
  f.album.onClick();
  f.setHidden(true);
  f.setHidden(false);
  f.input.files = [{}];
  await f.input.onChange({ type: 'change', target: f.input });
  assert.equal(f.scanners.length, 0);
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
});

test('打开系统选图窗前释放相机，前台恢复和迟到的相机启动都不抢占选图', async () => {
  for (const waitingForPermission of [false, true]) {
    const startup = waitingForPermission ? Promise.withResolvers() : undefined;
    const image = Promise.withResolvers();
    const f = await mount({ relay: false, startup: startup?.promise, image: image.promise });
    const [old] = f.scanners;
    let destroyedAtOpen;
    f.input.click = () => {
      destroyedAtOpen = old.destroys;
      f.setHidden(true);
    };
    f.album.onClick();
    assert.equal(destroyedAtOpen, 1);
    assert.deepEqual(old.pauses, [true]);
    f.setHidden(false);
    await setImmediate();
    old.frame();
    assert.deepEqual(f.events, []);
    assert.equal(f.scanners.length, 1);
    f.input.files = [{}];
    const reading = f.input.onChange({ type: 'change', target: f.input });
    startup?.resolve();
    await setImmediate();
    old.frame();
    assert.equal(f.retry.disabled, true);
    assert.equal(f.scanners.length, 1);
    assert.deepEqual(f.events, []);
    const imageKey = 'b'.repeat(32);
    image.resolve({ data: imageKey });
    await reading;
    assert.deepEqual(f.events, [['connect', imageKey]]);
    f.unmount();
  }
});

test('相册无法识别时保留扫码窗和两个操作，手动重试相机后清除错误', async () => {
  const image = Promise.withResolvers();
  const f = await mount({ relay: false, image: image.promise });
  f.album.onClick();
  f.input.files = [{}];
  const reading = f.input.onChange({ type: 'change', target: f.input });
  await setImmediate();
  image.reject(Error('识别失败'));
  await reading;
  await vue.nextTick();
  assert.match(f.issue, /未识别到连接二维码/);
  assert.equal(f.dialog.open, true);
  assert.equal(f.album.disabled, false);
  assert.equal(f.retry.disabled, false);
  assert.deepEqual(f.events, []);
  f.retry.onClick();
  await setImmediate();
  assert.equal(f.issue, undefined);
  f.scanners[1].frame();
  assert.deepEqual(f.events, [['connect', key]]);
  f.unmount();
});

test('旧相机校验失败不覆盖新图片的目标提示，重选图片只提交当前邀请', async t => {
  const old = Promise.withResolvers();
  const readPairingInvitation = t.mock.fn(async () => ({ id: 'B' }));
  readPairingInvitation.mock.mockImplementationOnce(() => old.promise);
  readPairingInvitation.mock.mockImplementationOnce(async () => { throw Error('请扫描「电脑 B」的云连接二维码。'); }, 1);
  const f = await mount({ target: { id: 'B', name: '电脑 B' }, image: { data: key }, readPairingInvitation });
  f.scanners[0].frame();
  f.album.onClick();
  f.input.files = [{}];
  f.input.value = '二维码.png';
  await f.input.onChange({ type: 'change', target: f.input });
  assert.equal(f.input.value, '');
  old.reject(Error('旧相机的二维码已过期'));
  await setImmediate();
  assert.equal(f.issue, '请扫描「电脑 B」的云连接二维码。');
  assert.deepEqual(f.events, []);
  assert.equal(f.album.disabled, false);
  f.album.onClick();
  await f.input.onChange({ type: 'change', target: f.input });
  assert.deepEqual(f.events, [['pair', { id: 'B' }]]);
  assert.equal(f.scanners.length, 1);
  f.unmount();
});
