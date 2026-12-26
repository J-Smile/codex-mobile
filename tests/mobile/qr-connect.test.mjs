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

// 挂载真实模板和生命周期，只替换相机、系统选图窗和异步邀请校验。
async function mount({ relay = true, target, hidden = false, startup, image, readPairingInvitation = () => ({ id: 'B' }) } = {}) {
  const events = [], scanners = [];
  const window = Object.assign(new EventTarget(), { isSecureContext: true });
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
      this.frame = () => decode({ data: key });
      scanners.push(this);
    }
    start() { return scanners.length === 1 ? startup : undefined; }
    pause(immediate) { this.pauses.push(immediate); }
    destroy() { this.destroys++; }
    static scanImage() { return image; }
  }
  const icon = () => null;
  const imports = {
    vue,
    'qr-scanner': { __esModule: true, default: Scanner },
    '@element-plus/icons-vue': { Camera: icon, Close: icon, Loading: icon, Picture: icon, Refresh: icon },
    './connectionLink': { parseConnectionKey },
    '../relay/devices': { accountChangeKey, readPairingInvitation },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', 'document', 'navigator', compiled)(
    name => imports[name], module, module.exports, window, document, { mediaDevices: { getUserMedia() {} } },
  );
  const buttons = new Set();
  let alert;
  const renderer = vue.createRenderer({
    createElement(tag) {
      if (tag === 'dialog') return dialog;
      if (tag === 'input') return input;
      const element = vue.markRaw({});
      if (tag === 'button') buttons.add(element);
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
  const props = vue.shallowReactive({ relay, target, login: false });
  const app = renderer.createApp(() => vue.h(module.exports.default, {
    ...props, onClose: () => events.push('close'), onPair: value => events.push(['pair', value]),
    onConnect: value => events.push(['connect', value]),
  }));
  app.mount({});
  await setImmediate();
  return {
    dialog, input, events, scanners, props,
    setHidden(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    storage(key) { window.dispatchEvent(Object.assign(new Event('storage'), { key })); },
    get issue() { return alert?.text; },
    get album() { return [...buttons].find(button => button.class.includes('scanner-album')); },
    get close() { return [...buttons].find(button => button['aria-label'] === '关闭扫码'); },
    get retry() { return [...buttons].find(button => button.class === 'secondary-button'); },
    unmount() {
      app.unmount();
      assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
      assert.equal(getEventListeners(window, 'storage').length, 0);
      assert.equal(dialog.closes, 1);
      for (const scanner of scanners) {
        assert.deepEqual(scanner.pauses, [true]);
        assert.equal(scanner.destroys, 1);
      }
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
    const event = { type, target: f.input, stopPropagation() {} };
    if (type === 'cancel') f.input.onCancel(event);
    else await f.input.onChange(event);
    await vue.nextTick();
    old.frame();
    assert.deepEqual(f.events, []);
    assert.equal(f.dialog.open, true);
    f.retry.onClick();
    await setImmediate();
    assert.notEqual(f.scanners[1].video, old.video);
    f.scanners[1].frame();
    assert.deepEqual(f.events, [['connect', key]]);
    f.unmount();
  }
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

test('启动失败后旧帧失效，重试使用新的取景流', async () => {
  const startup = Promise.withResolvers();
  const f = await mount({ startup: startup.promise, relay: false });
  startup.reject(new Error('相机未授权'));
  await setImmediate();
  f.scanners[0].frame();
  assert.deepEqual(f.events, []);
  assert.equal(f.scanners[0].destroys, 1);
  f.retry.onClick();
  await setImmediate();
  f.scanners[1].frame();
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
