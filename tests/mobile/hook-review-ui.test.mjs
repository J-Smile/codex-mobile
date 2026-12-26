import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';

const source = readFileSync(new URL('../../apps/mobile/src/features/settings/HookReview.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: 'hook-review-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const configuration = { mode: 'read-only', pendingReview: null, sources: [], issues: [] };

function fixture(t, request, desktopSupported = true) {
  const cleanup = [], calls = [], emitted = [];
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return { ...vue, useId: () => 'hooks-test', onBeforeUnmount: callback => cleanup.push(callback) };
    if (name === '../../api') return { request: async (url, options) => { calls.push(url); return request(url, options); }, threadUrl: (id, action) => `/api/threads/${id}/${action}` };
    return {};
  }, module, module.exports);
  const props = vue.reactive({ threadId: 'isolated-chat', desktopSupported });
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: event => emitted.push(event) }));
  const body = {};
  const opener = { ownerDocument: { body, activeElement: body } };
  const show = () => app.show({ currentTarget: opener });
  const dispose = () => { cleanup.forEach(callback => callback()); scope.stop(); };
  t.after(dispose);
  const icon = () => vue.h('svg');
  const view = { ...module.exports.default, template: descriptor.template.content,
    setup: () => ({ ...app }),
    components: { NativeSheet: (_, { slots }) => slots.default(), ArrowRight: icon, Close: icon, Connection: icon, Loading: icon, Monitor: icon } };
  return { app, show, opener, calls, props, dispose, emitted, render: () => renderToString(vue.createSSRApp(view, props)) };
}

test('长命令按来源首次展开才格式化，折叠和导航复用详情，退出后重新读取', async t => {
  const path = 'C:\\fixture\\' + 'long-directory-'.repeat(20) + '\\hooks.json';
  const command = 'example ' + 'x'.repeat(4096);
  let reads = 0;
  const project = { label: '项目', path, config: { hooks: { SessionStart: [{ get command() { reads++; return command; } }] } } };
  let summaryReads = 0;
  const plugin = { label: '插件', path: '/fixture/plugin.json', config: {
    get hooks() { summaryReads++; return { Stop: [{ command: 'plugin-only' }] }; },
  } };
  const { app, show, render, calls, emitted } = fixture(t, async url => url.endsWith('/hooks')
    ? { ...configuration, sources: [project, plugin] } : { ok: true });
  show();
  await setImmediate();
  const collapsed = await render();
  assert.match(collapsed, /SessionStart/);
  assert.match(collapsed, /Stop/);
  assert.doesNotMatch(collapsed, /<pre\b|hook-empty/);
  assert.equal(reads, 0);

  const toggle = open => app.showConfig(project, { currentTarget: { open } });
  toggle(true);
  const expanded = await render();
  assert.ok(expanded.includes(path) && expanded.includes(command));
  assert.doesNotMatch(expanded, /plugin-only/);
  toggle(false);
  await app.openDesktop();
  toggle(true);
  assert.ok((await render()).includes(command));
  assert.equal(reads, 1);
  assert.equal(summaryReads, 1);

  app.open.value = false;
  await vue.nextTick();
  app.showConfig(plugin, { currentTarget: { open: true } });
  const leaving = await render();
  assert.ok(leaving.includes(command));
  assert.doesNotMatch(leaving, /plugin-only/);
  app.afterClose();
  assert.deepEqual(emitted, ['open', 'after-close']);
  assert.equal(app.data.value, null);
  show();
  await setImmediate();
  assert.doesNotMatch(await render(), /<pre\b/);
  assert.equal(summaryReads, 2);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks']);
});

test('在电脑审阅等待时阻止重复请求，失败后保留重试位置，已移走焦点时不滚动', async t => {
  const pending = Promise.withResolvers();
  const { app, show, calls, render } = fixture(t, async url => url.endsWith('/hooks') ? configuration : pending.promise);
  let focused = true;
  const scrolls = [];
  app.desktopButton.value = { matches: selector => focused && selector === ':focus', scrollIntoView: options => scrolls.push(options) };
  show();
  await setImmediate();
  const opening = app.openDesktop();
  await app.openDesktop();
  assert.match(await render(), /aria-disabled="true"[^>]*>.*正在打开…/s);
  assert.equal(calls.filter(url => url.endsWith('/open')).length, 1);
  pending.resolve({ ok: false });
  await opening;
  assert.match(await render(), /重试打开/);
  assert.deepEqual(scrolls, [{ block: 'nearest' }]);
  focused = false;
  await app.openDesktop();
  assert.equal(scrolls.length, 1);
  assert.equal(calls.filter(url => url.endsWith('/open')).length, 2);
});

test('打开电脑失败清除旧成功提示，重试打开不会重新读取钩子', async t => {
  let attempts = 0;
  const { app, show, calls } = fixture(t, async url => {
    if (url.endsWith('/hooks')) return configuration;
    if (++attempts === 2) throw new Error('电脑暂时无法打开对话');
    return { ok: true };
  });
  show();
  await setImmediate();
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, false);
  assert.equal(app.desktopError.value, '电脑暂时无法打开对话');
  assert.equal(app.error.value, '');
  assert.deepEqual(app.data.value, configuration);
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  assert.equal(app.desktopError.value, '');
  assert.equal(calls.filter(url => url.endsWith('/hooks')).length, 1);
  assert.equal(calls.filter(url => url.endsWith('/open')).length, 3);
});

test('读取钩子和打开电脑各自保留错误，重新读取只恢复配置', async t => {
  let reads = 0;
  const { app, show, render, calls } = fixture(t, async url => {
    if (url.endsWith('/open')) throw new Error('无法打开电脑上的对话');
    if (++reads === 1) throw new Error('配置暂时无法读取');
    return configuration;
  });
  show();
  await setImmediate();
  await app.openDesktop();
  assert.equal(app.error.value, '配置暂时无法读取');
  assert.equal(app.desktopError.value, '无法打开电脑上的对话');
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  await app.load();
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(app.error.value, '');
  assert.equal(app.desktopError.value, '无法打开电脑上的对话');
  assert.deepEqual(app.data.value, configuration);
  const html = await render();
  assert.match(html, /aria-describedby="hooks-test-desktop-error"/);
  assert.match(html, /重试打开电脑上的对话/);
  assert.doesNotMatch(html, /hooks-test-read-error|重新读取配置/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks']);
});

test('读取和导航同时报错时标明各自操作，重试只清除对应错误', async t => {
  const reading = Promise.withResolvers();
  let connected = false;
  const { app, show, calls, render } = fixture(t, async url => {
    if (url.endsWith('/hooks')) return connected ? configuration : reading.promise;
    if (!connected) throw new Error('请求失败。');
    return { ok: true };
  });
  show();
  await vue.nextTick();
  await app.openDesktop();
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.match(pending, /重试打开电脑上的对话/);
  assert.doesNotMatch(pending, /hook-empty|重新读取配置/);
  reading.reject(new Error('请求失败。'));
  await setImmediate();

  const failed = await render();
  assert.match(failed, /id="hooks-test-read-error"[^>]*role="alert"><strong>读取钩子配置<\/strong>\s*请求失败。/);
  assert.match(failed, /aria-describedby="hooks-test-read-error"[^>]*>重新读取配置<\/button>/);
  assert.match(failed, /id="hooks-test-desktop-error"[^>]*role="alert"><strong>在电脑上打开对话<\/strong>\s*请求失败。/);
  assert.match(failed, /aria-describedby="hooks-test-desktop-error"[^>]*>.*?重试打开电脑上的对话\s*<\/button>/s);
  assert.doesNotMatch(failed, /hook-empty/);

  connected = true;
  await app.openDesktop();
  const opened = await render();
  assert.match(opened, /已打开电脑上的对话/);
  assert.match(opened, /重新读取配置/);
  assert.doesNotMatch(opened, /hooks-test-desktop-error|重试打开电脑上的对话/);
  await app.load();
  const empty = await render();
  assert.match(empty, /本次读取未返回 Hooks 配置。/);
  assert.match(empty, /已打开电脑上的对话/);
  assert.doesNotMatch(empty, /当前项目|请求失败|role="alert"|hooks-test-read-error/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open', 'hooks']);
});

test('没有来源但有解析问题时保留问题和路径，不显示空态', async t => {
  const { show, render } = fixture(t, async () => ({
    ...configuration, issues: [{ path: '/fixture/invalid.json', message: '配置无法解析' }],
  }));
  show();
  await setImmediate();
  const html = await render();
  assert.match(html, /配置无法解析.*invalid\.json/s);
  assert.doesNotMatch(html, /hook-empty|重新读取配置/);
});

test('缺少桌面导航能力仍可读取钩子，不发送打开请求', async t => {
  const result = { ...configuration,
    sources: [{ label: '用户 Hooks', path: '/fixture/hooks.json', config: { hooks: {} } }],
    issues: [{ path: '/fixture/invalid.json', message: '配置无法解析' }] };
  const { app, show, calls, render } = fixture(t, async () => result, false);
  show();
  await setImmediate();
  assert.deepEqual(app.data.value, result);
  const html = await render();
  assert.match(html, /用户 Hooks/);
  assert.match(html, /配置无法解析.*invalid\.json/s);
  assert.match(html, /信任状态和审批请在电脑上确认/);
  assert.doesNotMatch(html, /hook-desktop/);
  await app.openDesktop();
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks']);
  assert.equal(app.openedDesktop.value, false);
});

for (const finish of ['close', 'switch', 'dispose']) {
  test(`钩子面板${finish}取消等待，迟到读取和导航不回写`, async t => {
    const pending = new Map();
    const { app, show, props, dispose, emitted } = fixture(t, (url, options) => new Promise(resolve => {
      pending.set(url.split('/').pop(), { resolve, signal: options.signal });
    }));
    show();
    await setImmediate();
    const opening = app.openDesktop();
    assert.equal(app.openingDesktop.value, true);
    if (finish === 'close') app.open.value = false;
    else if (finish === 'switch') props.threadId = 'another-chat';
    else dispose();
    await setImmediate();
    assert.equal(pending.get('hooks').signal.aborted, true);
    assert.equal(pending.get('open').signal.aborted, true);
    pending.get('hooks').resolve(configuration);
    pending.get('open').resolve({ ok: true });
    await opening;
    await setImmediate();
    assert.equal(app.data.value, null);
    assert.equal(app.openedDesktop.value, false);
    assert.equal(app.desktopError.value, '');
    if (finish !== 'dispose') {
      app.afterClose();
      assert.deepEqual(emitted, finish === 'switch' ? ['open'] : ['open', 'after-close']);
    }
  });
}

test('关闭重开后旧导航失败不能覆盖新导航状态', async t => {
  const pending = [];
  const { app, show } = fixture(t, async url => url.endsWith('/hooks') ? configuration : new Promise((resolve, reject) => pending.push({ resolve, reject })));
  show();
  await setImmediate();
  const previous = app.openDesktop();
  app.open.value = false;
  await setImmediate();
  show();
  await setImmediate();
  const current = app.openDesktop();
  pending[0].reject(new Error('旧导航失败'));
  await previous;
  assert.equal(app.openingDesktop.value, true);
  assert.equal(app.desktopError.value, '');
  pending[1].resolve({ ok: true });
  await current;
  assert.equal(app.openedDesktop.value, true);
  assert.equal(app.openingDesktop.value, false);
});

test('撤回电脑导航时仅中止导航，保留已展开的配置，恢复能力后不重放旧结果', async t => {
  const pending = Promise.withResolvers();
  const source = { label: '项目', path: '/fixture/hooks.json', config: { hooks: { Start: [{ command: 'synthetic-only' }] } } };
  let navigation, reading;
  const { app, show, props, calls, render } = fixture(t, (url, { signal }) => {
    if (url.endsWith('/open')) {
      if (navigation) return { ok: true };
      navigation = signal;
      return pending.promise;
    }
    reading = signal;
    return { ...configuration, sources: [source] };
  });
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: () => true };
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  const opening = app.openDesktop();
  props.desktopSupported = false;
  await vue.nextTick();
  assert.equal(navigation.aborted, true);
  assert.equal(reading.aborted, false);
  assert.equal(focus.mock.callCount(), 1);
  const html = await render();
  assert.match(html, /synthetic-only/);
  assert.doesNotMatch(html, /hook-desktop/);
  await app.openDesktop();
  props.desktopSupported = true;
  await vue.nextTick();
  pending.reject(new Error('已撤回的旧导航'));
  await opening;
  assert.equal(app.openingDesktop.value, false);
  assert.equal(app.desktopError.value, '');
  assert.match(await render(), /在电脑审阅/);
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
  app.desktopButton.value = { matches: () => false };
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  props.desktopSupported = false;
  await vue.nextTick();
  assert.equal(app.openedDesktop.value, false);
  assert.equal(focus.mock.callCount(), 1);
});

test('重试后立即关闭，离场期间切换聊天或另选控件不再聚焦输入框', async t => {
  for (const changed of ['thread', 'focus']) {
    const pending = Promise.withResolvers();
    let reads = 0;
    const { app, show, opener, props, emitted } = fixture(t, async () => {
      if (++reads === 1) throw new Error('首次读取失败');
      return pending.promise;
    });
    show();
    await setImmediate();
    const retry = app.load();
    app.open.value = false;
    await vue.nextTick();
    if (changed === 'thread') props.threadId = 'fixture-B';
    else opener.ownerDocument.activeElement = {};
    await vue.nextTick();
    app.afterClose();
    pending.resolve(configuration);
    await retry;
    assert.deepEqual(emitted, ['open']);
    assert.equal(app.data.value, null);
  }
});
