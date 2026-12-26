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

function sourceDetails(html) {
  return html.match(/<details\b.*?<\/details>/gs) ?? [];
}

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
  assert.ok(!collapsed.match(/<summary\b.*?<\/summary>/s)[0].includes(path));
  assert.doesNotMatch(collapsed, /<pre\b|hook-empty/);
  assert.equal(reads, 0);

  const toggle = open => app.showConfig(project, { currentTarget: { open } });
  toggle(true);
  const expanded = await render();
  assert.ok(expanded.includes(path) && expanded.includes(command));
  assert.match(expanded, /<p [^>]*id="hooks-test-path-0"[^>]*>/);
  assert.match(expanded, /<pre [^>]*tabindex="0"[^>]*aria-label="项目的钩子配置"[^>]*aria-describedby="hooks-test-path-0"/);
  assert.doesNotMatch(expanded, /plugin-only/);
  toggle(false);
  assert.ok((await render()).includes(command));
  await app.openDesktop();
  toggle(true);
  const reopened = await render();
  assert.ok(reopened.includes(command));
  assert.match(reopened, /<pre [^>]*tabindex="0"[^>]*aria-describedby="hooks-test-path-0"/);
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

test('导航先返回时，迟到配置只滚动仍聚焦的审阅按钮', async t => {
  for (const moved of [false, true]) {
    const reading = Promise.withResolvers();
    const sources = Array.from({ length: 3 }, (_, index) => ({
      label: `来源 ${index + 1}`, path: `/fixture/${'long-directory-'.repeat(18)}${index}/hooks.json`,
      config: { hooks: { Start: [{ command: `command-${index}` }] } },
    }));
    const { app, show, render, calls } = fixture(t, url => url.endsWith('/hooks') ? reading.promise : { ok: true });
    let focused = true;
    const scrollIntoView = t.mock.fn();
    app.desktopButton.value = { matches: selector => focused && selector === ':focus', scrollIntoView };
    show();
    await vue.nextTick();
    await app.openDesktop();
    assert.equal(scrollIntoView.mock.callCount(), 1);
    if (moved) focused = false;

    reading.resolve({ ...configuration, sources });
    await setImmediate();
    const html = await render();
    assert.match(html, /long-directory-/);
    assert.equal(app.loading.value, false);
    assert.equal(scrollIntoView.mock.callCount(), moved ? 1 : 2);
    assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
  }
});

test('同名来源按路径区分，切换详情和导航失败重试都保留各自命令', async t => {
  const sources = ['first', 'second'].map(name => ({
    label: '合成插件', path: `/fixture/${'long-directory/'.repeat(16)}${name}/hooks.json`,
    config: { hooks: { Start: [{ command: `example ${'x'.repeat(4096)} ${name}` }] } },
  }));
  const result = { ...configuration, sources };
  let attempts = 0;
  const { app, show, render, calls } = fixture(t, async url => {
    if (url.endsWith('/hooks')) return result;
    if (++attempts === 2) throw new Error('电脑暂时无法打开对话');
    return { ok: true };
  });
  show();
  await setImmediate();
  const collapsed = sourceDetails(await render());
  assert.equal(collapsed.length, 2);
  for (const [index, source] of sources.entries()) {
    const summary = collapsed[index].match(/<summary\b.*?<\/summary>/s)[0];
    assert.ok(summary.includes(`id="hooks-test-path-${index}"`) && summary.includes(source.path));
    assert.doesNotMatch(collapsed[index], /<pre\b/);
  }
  const toggle = (index, open) => app.showConfig(sources[index], { currentTarget: { open } });
  toggle(1, true);
  const secondOnly = sourceDetails(await render());
  assert.equal(secondOnly[0], collapsed[0]);
  assert.ok(secondOnly[1].includes(sources[1].config.hooks.Start[0].command));
  toggle(1, false);
  toggle(0, true);
  const expanded = sourceDetails(await render());
  for (const [index, source] of sources.entries()) {
    const row = expanded[index];
    assert.equal(row.split(source.path).length, 2);
    assert.match(row, /<\/summary>.*<pre [^>]*tabindex="0"/s);
    assert.ok(row.includes(`aria-describedby="hooks-test-path-${index}"`));
    assert.ok(row.includes(source.config.hooks.Start[0].command));
  }

  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, false);
  assert.equal(app.desktopError.value, '电脑暂时无法打开对话');
  assert.equal(app.error.value, '');
  assert.deepEqual(app.data.value, result);
  assert.deepEqual(sourceDetails(await render()), expanded);
  toggle(1, true);
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  assert.equal(app.desktopError.value, '');
  assert.deepEqual(sourceDetails(await render()), expanded);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open', 'open']);
});

test('读取钩子和打开电脑各自保留错误，重新读取只恢复配置', async t => {
  const reading = Promise.withResolvers();
  let reads = 0;
  const { app, show, render, calls } = fixture(t, async url => {
    if (url.endsWith('/open')) throw new Error('无法打开电脑上的对话');
    if (++reads === 1) throw new Error('配置暂时无法读取');
    return reading.promise;
  });
  show();
  await setImmediate();
  await app.openDesktop();
  assert.equal(app.error.value, '配置暂时无法读取');
  assert.equal(app.desktopError.value, '无法打开电脑上的对话');
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  const retry = app.load();
  assert.equal(focus.mock.callCount(), 1);
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.match(pending, /重试打开电脑上的对话/);
  assert.doesNotMatch(pending, /重新读取配置/);
  reading.resolve(configuration);
  await retry;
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

test('缺少桌面导航时仍能分别查看指向同一文件的用户和项目配置，不发送打开请求', async t => {
  const result = { ...configuration,
    sources: ['用户 Hooks', '项目 Hooks'].map(label => ({
      label, path: '/fixture/.codex/hooks.json', config: { hooks: { Start: [{ command: 'shared-command' }] } },
    })),
    issues: [{ path: '/fixture/invalid.json', message: '配置无法解析' }] };
  const { app, show, calls, render } = fixture(t, async () => result, false);
  show();
  await setImmediate();
  assert.deepEqual(app.data.value, result);
  app.showConfig(result.sources[1], { currentTarget: { open: true } });
  const html = await render();
  const [user, project] = sourceDetails(html);
  assert.match(user, /用户 Hooks.*id="hooks-test-path-0"/s);
  assert.doesNotMatch(user, /<pre\b|shared-command/);
  assert.match(project, /项目 Hooks.*id="hooks-test-path-1".*aria-describedby="hooks-test-path-1".*shared-command/s);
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
      assert.equal(app.loading.value, false);
      assert.equal(app.openingDesktop.value, false);
      assert.deepEqual(emitted, finish === 'switch' ? ['open'] : ['open', 'after-close']);
    }
  });
}

test('读取失败后关闭重开不沿用重试焦点，旧导航成功不覆盖新错误', async t => {
  const navigation = Promise.withResolvers();
  let reopened = false;
  const { app, show, calls, render } = fixture(t, url => {
    if (url.endsWith('/hooks')) {
      if (!reopened) throw new Error('上次读取失败');
      return configuration;
    }
    if (!reopened) return navigation.promise;
    throw new Error('本次导航失败');
  });
  const focus = t.mock.fn();
  const scrollIntoView = t.mock.fn();
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: () => true, scrollIntoView };
  show();
  await setImmediate();
  const previous = app.openDesktop();
  app.open.value = false;
  await vue.nextTick();
  assert.match(await render(), /上次读取失败/);
  app.afterClose();
  assert.equal(app.error.value, '');
  reopened = true;
  show();
  await setImmediate();
  assert.equal(focus.mock.callCount(), 0);
  await app.openDesktop();
  navigation.resolve({ ok: true });
  await previous;
  const html = await render();
  assert.match(html, /本次导航失败/);
  assert.doesNotMatch(html, /上次读取失败|已打开电脑上的对话/);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'open']);
});

test('切换聊天后旧读取失败不干扰新聊天已展开的配置', async t => {
  const previous = Promise.withResolvers();
  const source = { label: '项目', path: '/fixture/hooks.json', config: { command: 'second-only' } };
  const { app, show, props, calls, render, emitted } = fixture(t, url => url.includes('/isolated-chat/')
    ? previous.promise : { ...configuration, sources: [source] });
  show();
  await vue.nextTick();
  props.threadId = 'second';
  await vue.nextTick();
  app.afterClose();
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  previous.reject(new Error('旧聊天读取失败'));
  await setImmediate();
  const html = await render();
  assert.match(html, /second-only/);
  assert.doesNotMatch(html, /旧聊天读取失败|重新读取配置/);
  assert.deepEqual(emitted, ['open', 'open']);
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/second/hooks']);
});

test('同一聊天关闭重开后，旧读取成功、旧导航失败均不结束新等待', async t => {
  const reads = [], navigations = [];
  const { app, show, calls, render } = fixture(t, url => {
    const pending = Promise.withResolvers();
    if (url.endsWith('/hooks')) reads.push(pending);
    else navigations.push(pending);
    return pending.promise;
  });
  show();
  await vue.nextTick();
  const previous = app.openDesktop();
  app.open.value = false;
  await vue.nextTick();
  show();
  await vue.nextTick();
  const current = app.openDesktop();
  reads[0].resolve({ ...configuration, issues: [{ path: '/fixture/old.json', message: '旧配置问题' }] });
  navigations[0].reject(new Error('旧导航失败'));
  await previous;
  await setImmediate();
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.match(pending, /正在打开…/);
  assert.doesNotMatch(pending, /旧配置问题|旧导航失败/);
  reads[1].resolve(configuration);
  navigations[1].resolve({ ok: true });
  await current;
  await setImmediate();
  assert.deepEqual(app.data.value, configuration);
  assert.equal(app.loading.value, false);
  assert.equal(app.openedDesktop.value, true);
  assert.equal(app.openingDesktop.value, false);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'open']);
});

test('读取在途时撤回导航不抢焦点，恢复后只接收原读取结果', async t => {
  const reading = Promise.withResolvers();
  const navigation = Promise.withResolvers();
  const { app, show, props, calls, render } = fixture(t, url => url.endsWith('/hooks') ? reading.promise : navigation.promise);
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: () => false };
  show();
  await vue.nextTick();
  const opening = app.openDesktop();
  props.desktopSupported = false;
  await vue.nextTick();
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.doesNotMatch(pending, /hook-desktop/);
  assert.equal(focus.mock.callCount(), 0);
  props.desktopSupported = true;
  await vue.nextTick();
  navigation.resolve({ ok: true });
  await opening;
  reading.resolve({ ...configuration, issues: [{ path: '/fixture/hooks.json', message: '文件无法解析' }] });
  await setImmediate();
  const html = await render();
  assert.match(html, /文件无法解析/);
  assert.match(html, /在电脑审阅/);
  assert.doesNotMatch(html, /已打开电脑上的对话|正在读取 Hooks 配置/);
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
});

test('撤回电脑导航时仅中止导航，保留同名来源各自展开的配置，恢复能力后不重放旧结果', async t => {
  const pending = Promise.withResolvers();
  const sources = ['first', 'second'].map(name => ({
    label: '合成插件', path: `/fixture/${name}/hooks.json`, config: { hooks: { Start: [{ command: `${name}-only` }] } },
  }));
  let navigation, reading;
  const { app, show, props, calls, render } = fixture(t, (url, { signal }) => {
    if (url.endsWith('/open')) {
      if (navigation) return { ok: true };
      navigation = signal;
      return pending.promise;
    }
    reading = signal;
    return { ...configuration, sources };
  });
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: () => true };
  show();
  await setImmediate();
  for (const source of sources) app.showConfig(source, { currentTarget: { open: true } });
  const opening = app.openDesktop();
  props.desktopSupported = false;
  await vue.nextTick();
  assert.equal(navigation.aborted, true);
  assert.equal(reading.aborted, false);
  assert.equal(focus.mock.callCount(), 1);
  const html = await render();
  const details = sourceDetails(html);
  assert.equal(details.length, 2);
  for (const [index, source] of sources.entries()) {
    const row = details[index];
    assert.ok(row.includes(`id="hooks-test-path-${index}"`) && row.includes(source.path));
    assert.ok(row.includes(`aria-describedby="hooks-test-path-${index}"`) && row.includes(source.config.hooks.Start[0].command));
  }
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
