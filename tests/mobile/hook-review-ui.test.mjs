import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { renderToString } from 'vue/server-renderer';
import { request as apiRequest } from '../../apps/mobile/src/api.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/settings/HookReview.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const script = compileScript(descriptor, { id: 'hook-review-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const desktopReceipt = /电脑已接受打开对话的请求/;
const configuration = { mode: 'read-only', pendingReview: null, sources: [], issues: [] };

function sourceDetails(html) {
  return html.match(/<details\b.*?<\/details>/gs) ?? [];
}

function fixture(t, request, initialProps = {}) {
  const cleanup = [], calls = [], emitted = [];
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    if (name === 'vue') return { ...vue, useId: () => 'hooks-test', onBeforeUnmount: callback => cleanup.push(callback) };
    if (name === '../../api') return { request: async (url, options) => { calls.push(url); return request(url, options); }, threadUrl: (id, action) => `/api/threads/${id}/${action}` };
    return {};
  }, module, module.exports);
  const props = vue.reactive({ threadId: 'isolated-chat', desktopSupported: true, ...initialProps });
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: event => emitted.push(event) }));
  const body = {};
  const opener = { ownerDocument: { body, activeElement: body } };
  const show = () => app.show({ currentTarget: opener });
  const dispose = () => { cleanup.forEach(callback => callback()); scope.stop(); };
  t.after(() => { if (scope.active) dispose(); });
  const icon = () => vue.h('svg');
  const view = { ...module.exports.default, template: descriptor.template.content,
    setup: () => ({ ...app }),
    components: { NativeSheet: (_, { slots }) => slots.default(), ArrowRight: icon, Close: icon, Connection: icon, Loading: icon, Monitor: icon } };
  return { app, show, opener, calls, props, dispose, emitted, render: () => renderToString(vue.createSSRApp(view, props)) };
}

test('审核尚未打开时切换聊天和更新导航能力不发请求，首次打开只读取当前聊天', async t => {
  const { show, props, calls, emitted } = fixture(t, () => configuration);
  await vue.nextTick();
  props.desktopSupported = false;
  await vue.nextTick();
  props.threadId = 'second';
  await vue.nextTick();
  props.desktopSupported = true;
  await vue.nextTick();
  assert.deepEqual(calls, []);
  assert.deepEqual(emitted, []);

  show();
  await setImmediate();
  assert.deepEqual(calls, ['/api/threads/second/hooks']);
  assert.deepEqual(emitted, ['open']);
});

test('长命令按来源首次展开才格式化，折叠和导航复用详情，退出后重新读取', async t => {
  const path = 'C:\\fixture\\审核 目录\\' + 'long-directory-'.repeat(20) + '\\hooks.json';
  const prefix = 'example ' + 'x'.repeat(4096);
  const command = prefix + ' && report < input.json > 结果.txt';
  const escapedCommand = prefix + ' &amp;&amp; report &lt; input.json &gt; 结果.txt';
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

  const summary = descriptor.template.content.match(/<summary\b[^>]*>/)[0];
  const { onKeydown } = vue.compile(summary + '</summary>')(vue.proxyRefs({ ...app, ...app.data.value.sources[0] }), []).props;
  function prevented(options) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat: true }, options);
    onKeydown(event);
    return event.defaultPrevented;
  }
  assert.equal(prevented({ key: ' ' }), false);
  assert.equal(prevented({ isComposing: true }), false);
  assert.equal(prevented({ keyCode: 229 }), false);

  const details = { open: false };
  function pressEnter(repeat) {
    if (prevented({ repeat })) return;
    details.open = !details.open;
    app.showConfig(project, { currentTarget: details });
  }
  pressEnter(false);
  pressEnter(true);
  assert.equal(details.open, true, '按住 Enter 不折回刚展开的长命令');
  const expanded = await render();
  assert.ok(expanded.includes(path) && expanded.includes(escapedCommand));
  assert.match(expanded, /<p [^>]*id="hooks-test-path-0"[^>]*>/);
  assert.match(expanded, /<pre [^>]*tabindex="0"[^>]*aria-label="项目的钩子配置"[^>]*aria-describedby="hooks-test-path-0"/);
  assert.doesNotMatch(expanded, /plugin-only/);
  pressEnter(false);
  pressEnter(true);
  assert.equal(details.open, false, '松开再按可收起，长按不重开');
  assert.ok((await render()).includes(escapedCommand));
  await app.openDesktop();
  pressEnter(false);
  assert.equal(details.open, true);
  const reopened = await render();
  assert.ok(reopened.includes(escapedCommand));
  assert.match(reopened, /<pre [^>]*tabindex="0"[^>]*aria-describedby="hooks-test-path-0"/);
  assert.equal(reads, 1);
  assert.equal(summaryReads, 1);

  app.open.value = false;
  await vue.nextTick();
  app.showConfig(plugin, { currentTarget: { open: true } });
  const leaving = await render();
  assert.ok(leaving.includes(escapedCommand));
  assert.doesNotMatch(leaving, /plugin-only/);
  app.afterClose();
  assert.deepEqual(emitted, ['open', 'after-close']);
  assert.equal(app.data.value, null);
  show();
  await setImmediate();
  assert.doesNotMatch(await render(), /<pre\b/);
  assert.equal(summaryReads, 2);
  assert.equal(reads, 1);
  app.showConfig(project, { currentTarget: { open: true } });
  assert.ok((await render()).includes(escapedCommand));
  assert.equal(reads, 2);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks']);
});

test('多份同名配置只格式化展开过的长命令，换序重开和导航变化不重读', async t => {
  const commands = Array.from({ length: 17 }, (_, index) => `fixture-${index} ${'x'.repeat(4096)}`);
  const hookReads = commands.map(() => 0);
  const commandReads = [];
  const sources = commands.map((command, index) => {
    const hooks = { SessionStart: [{ get command() { commandReads.push(index); return command; } }] };
    return {
      label: '合成插件', path: `/fixture/${index}/hooks.json`,
      config: { get hooks() { hookReads[index]++; return hooks; } },
    };
  });
  const { app, show, props, calls, render } = fixture(t, url => url.endsWith('/hooks')
    ? { ...configuration, sources } : { ok: true });
  show();
  await setImmediate();
  assert.deepEqual(hookReads, sources.map(() => 1));
  const collapsed = sourceDetails(await render());
  assert.equal(collapsed.length, sources.length);
  assert.deepEqual(commandReads, []);

  const toggle = (index, open) => app.showConfig(sources[index], { currentTarget: { open } });
  const expanded = [16, 1, 8];
  for (const [position, index] of expanded.entries()) {
    toggle(index, true);
    const rows = sourceDetails(await render());
    assert.ok(rows[index].includes(commands[index]));
    assert.deepEqual(commandReads, expanded.slice(0, position + 1));
  }
  for (const index of [1, 8, 16]) toggle(index, false);
  await app.openDesktop();
  const opened = await render();
  assert.match(opened, desktopReceipt);
  props.desktopSupported = false;
  await vue.nextTick();
  assert.doesNotMatch(await render(), /hook-desktop|电脑已接受打开对话的请求/);
  props.desktopSupported = true;
  await vue.nextTick();
  for (const index of [8, 16, 1]) toggle(index, true);
  const restored = await render();
  assert.match(restored, /在电脑审阅/);
  const rows = sourceDetails(restored);
  assert.equal(rows.length, sources.length);
  assert.deepEqual(rows, sourceDetails(opened));
  for (const [index, row] of rows.entries()) {
    if (expanded.includes(index)) assert.ok(row.includes(commands[index]));
    else assert.equal(row, collapsed[index]);
  }
  // 首次格式化完整配置也会读取一次 hooks，未展开的来源只读摘要。
  assert.deepEqual(hookReads, sources.map((_, index) => expanded.includes(index) ? 2 : 1));
  assert.deepEqual(commandReads, expanded);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open']);
});

test('在电脑审阅等待时阻止重复请求，失败后保留重试位置，已移走焦点时不滚动', async t => {
  let pending = Promise.withResolvers();
  const { app, show, calls, render } = fixture(t, async url => url.endsWith('/hooks') ? configuration : pending.promise);
  let focused = false;
  const scrolls = [];
  app.desktopButton.value = { matches: selector => focused && selector === ':focus', scrollIntoView: options => scrolls.push(options) };
  show();
  await setImmediate();
  focused = true;
  const opening = app.openDesktop();
  await app.openDesktop();
  assert.match(await render(), /aria-disabled="true"[^>]*>.*正在打开…/s);
  assert.equal(calls.filter(url => url.endsWith('/open')).length, 1);
  pending.resolve({ ok: false });
  await opening;
  assert.match(await render(), /官方桌面尚未确认打开此对话，请在电脑核对。.*重试打开/s);
  assert.deepEqual(scrolls, [{ block: 'nearest' }]);

  pending = Promise.withResolvers();
  const retry = app.openDesktop();
  const duplicate = app.openDesktop();
  const waiting = await render();
  assert.match(waiting, /aria-disabled="true"[^>]*>.*正在打开…/s);
  assert.doesNotMatch(waiting, /hooks-test-desktop-error|重试打开电脑上的对话/);
  focused = false;
  pending.resolve({ ok: true });
  await Promise.all([retry, duplicate]);
  assert.equal(scrolls.length, 1);
  assert.match(await render(), desktopReceipt);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open']);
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

test('部分配置解析失败时仍按路径区分同名来源，导航重试保留详情和解析问题', async t => {
  const sources = ['first', 'second'].map(name => ({
    label: '合成插件', path: `/fixture/${'long-directory/'.repeat(16)}${name}/hooks.json`,
    config: { hooks: { Start: [{ command: `example ${'x'.repeat(4096)} ${name}` }] } },
  }));
  const result = { ...configuration, sources, issues: [{ path: '/fixture/broken.json', message: '配置无法解析' }] };
  const retryResponse = Promise.withResolvers();
  let attempts = 0;
  const { app, show, render, calls } = fixture(t, async url => {
    if (url.endsWith('/hooks')) return result;
    attempts++;
    if (attempts === 1) return { ok: true };
    if (attempts === 2) throw new Error('电脑暂时无法打开对话');
    return retryResponse.promise;
  });
  show();
  await setImmediate();
  const initial = await render();
  const collapsed = sourceDetails(initial);
  assert.equal(collapsed.length, 2);
  for (const [index, source] of sources.entries()) {
    const summary = collapsed[index].match(/<summary\b.*?<\/summary>/s)[0];
    assert.ok(summary.includes(`id="hooks-test-path-${index}"`)
      && summary.includes(`aria-describedby="hooks-test-path-${index}"`)
      && summary.includes(source.path));
    assert.match(summary, /合成插件.*>Start<\/small>/s);
    assert.doesNotMatch(collapsed[index], /<pre\b|broken\.json/);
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

  const review = app.data.value;
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, true);
  await app.openDesktop();
  assert.equal(app.openedDesktop.value, false);
  assert.equal(app.desktopError.value, '电脑暂时无法打开对话');
  assert.equal(app.error.value, '');
  assert.equal(app.data.value, review);
  const failed = await render();
  assert.match(failed, /电脑暂时无法打开对话.*重试打开电脑上的对话/s);
  toggle(1, true);
  const retry = app.openDesktop();
  const waiting = await render();
  assert.match(waiting, /正在打开…/);
  assert.doesNotMatch(waiting, /电脑暂时无法打开对话|hooks-test-desktop-error/);
  retryResponse.resolve({ ok: true });
  await retry;
  assert.equal(app.openedDesktop.value, true);
  assert.equal(app.desktopError.value, '');
  const restored = await render();
  assert.match(restored, desktopReceipt);
  for (const html of [initial, failed, waiting, restored]) {
    assert.match(html, /<div id="hooks-test-issues">.*?配置无法解析.*?\/fixture\/broken\.json.*?<\/div>/s);
    assert.doesNotMatch(html, /hook-empty|hooks-test-read-error/);
    const reload = html.match(/<button\b[^>]*>重新读取配置<\/button>/g) || [];
    assert.equal(reload.length, 1);
    assert.match(reload[0], /aria-describedby="hooks-test-issues"/);
    assert.doesNotMatch(reload[0], /\sdisabled\b|aria-disabled="true"/);
  }
  for (const html of [failed, waiting, restored]) assert.deepEqual(sourceDetails(html), expanded);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open', 'open']);
});

for (const openedFirst of [true, false]) {
  test(`读取失败后重读多份配置，${openedFirst ? '已完成' : '仍在等待'}的导航保留反馈且不影响按需展开`, async t => {
    const navigation = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const commandReads = [];
    const sources = ['SessionStart', 'Stop'].map(name => ({
      label: '合成插件', path: `/fixture/${name}/hooks.json`,
      config: { hooks: { [name]: [{ get command() { commandReads.push(name); return `run-${name}`; } }] } },
    }));
    let reads = 0;
    const { app, show, render, calls } = fixture(t, url => {
      if (url.endsWith('/open')) return navigation.promise;
      reads++;
      if (reads === 1) throw new Error('首次读取失败');
      return reading.promise;
    });
    show();
    await setImmediate();
    assert.match(await render(), /首次读取失败.*重新读取配置/s);
    const opening = app.openDesktop();
    if (openedFirst) {
      navigation.resolve({ ok: true });
      await opening;
    }

    const feedback = openedFirst ? desktopReceipt : /aria-disabled="true"[^>]*>.*正在打开…/s;
    const retry = app.load();
    const pending = await render();
    assert.match(pending, /正在读取 Hooks 配置/);
    assert.match(pending, feedback);
    assert.doesNotMatch(pending, /首次读取失败|重新读取配置|hook-empty/);
    reading.resolve({ ...configuration, sources });
    await retry;
    const recovered = await render();
    assert.match(recovered, feedback);
    assert.doesNotMatch(recovered, /正在读取 Hooks 配置|hook-empty|role="alert"|<pre\b/);
    const rows = sourceDetails(recovered);
    assert.equal(rows.length, 2);
    assert.match(rows[0], />SessionStart<\/small>.*\/fixture\/SessionStart\/hooks\.json.*<\/summary>/s);
    assert.match(rows[1], />Stop<\/small>.*\/fixture\/Stop\/hooks\.json.*<\/summary>/s);
    assert.deepEqual(commandReads, []);

    app.showConfig(sources[1], { currentTarget: { open: true } });
    const expanded = await render();
    assert.match(expanded, feedback);
    if (!openedFirst) {
      navigation.resolve({ ok: true });
      await opening;
    }
    const finished = await render();
    assert.match(finished, desktopReceipt);
    assert.doesNotMatch(finished, /正在打开…|重新读取配置/);
    const details = sourceDetails(finished);
    assert.deepEqual(details, sourceDetails(expanded));
    assert.equal(details[0], rows[0]);
    assert.match(details[1], /aria-describedby="hooks-test-path-1"[^>]*>.*run-Stop/s);
    assert.deepEqual(commandReads, ['Stop']);
    assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks']);
  });
}

test('连续读取失败后再次重试，保留导航错误和移到导航按钮的焦点', async t => {
  const reading = Promise.withResolvers();
  let reads = 0;
  const { app, show, render, calls } = fixture(t, async url => {
    if (url.endsWith('/open')) throw new Error('无法打开电脑上的对话');
    reads++;
    if (reads === 1) throw new Error('配置暂时无法读取');
    if (reads === 2) throw new Error('第二次读取失败');
    return reading.promise;
  });
  show();
  await setImmediate();
  await app.openDesktop();
  assert.equal(app.error.value, '配置暂时无法读取');
  assert.equal(app.desktopError.value, '无法打开电脑上的对话');
  const focus = t.mock.fn();
  const scrollIntoView = t.mock.fn();
  let desktopFocused = false;
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: selector => desktopFocused && selector === ':focus', scrollIntoView };

  await app.load();
  const failed = await render();
  const desktopRetry = /aria-describedby="hooks-test-desktop-error"[^>]*>.*?重试打开电脑上的对话\s*<\/button>/s;
  assert.match(failed, /id="hooks-test-read-error"[^>]*role="alert"><strong>读取钩子配置<\/strong>\s*第二次读取失败/);
  assert.match(failed, /aria-describedby="hooks-test-read-error"[^>]*>重新读取配置<\/button>/);
  assert.match(failed, /id="hooks-test-desktop-error"[^>]*role="alert"><strong>在电脑上打开对话<\/strong>\s*无法打开电脑上的对话/);
  assert.match(failed, desktopRetry);
  assert.doesNotMatch(failed, /配置暂时无法读取|正在读取 Hooks 配置|hook-empty/);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(scrollIntoView.mock.callCount(), 0);

  const retry = app.load();
  assert.equal(focus.mock.callCount(), 2);
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.match(pending, desktopRetry);
  assert.doesNotMatch(pending, /hooks-test-read-error|第二次读取失败|重新读取配置/);
  desktopFocused = true;
  reading.resolve(configuration);
  await retry;
  assert.equal(focus.mock.callCount(), 2);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.equal(app.error.value, '');
  assert.equal(app.desktopError.value, '无法打开电脑上的对话');
  assert.deepEqual(app.data.value, configuration);
  const html = await render();
  assert.match(html, desktopRetry);
  assert.doesNotMatch(html, /hooks-test-read-error|重新读取配置/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'hooks']);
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
  assert.match(opened, desktopReceipt);
  assert.match(opened, /重新读取配置/);
  assert.doesNotMatch(opened, /hooks-test-desktop-error|重试打开电脑上的对话/);
  await app.load();
  const empty = await render();
  assert.match(empty, /本次读取未返回 Hooks 配置。/);
  assert.match(empty, desktopReceipt);
  assert.doesNotMatch(empty, /当前项目|请求失败|role="alert"|hooks-test-read-error/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open', 'hooks']);
});

for (const [first, later] of [['hooks', 'open'], ['open', 'hooks']]) {
  const retryRead = first === 'hooks';
  test(`${retryRead ? '重读配置时导航超时' : '重试导航时配置读取失败'}，保留迟到错误且不自动重发`, async t => {
    const requests = { hooks: Promise.withResolvers(), open: Promise.withResolvers() };
    const errors = { hooks: '读取配置失败', open: '等待操作结果超时，操作可能已提交，请刷新确认后再试。' };
    const { app, show, render, calls } = fixture(t, url => requests[url.split('/').pop()].promise);
    let desktopFocused = true;
    const movements = [];
    app.closeButton.value = { focus() { desktopFocused = false; movements.push('聚焦关闭按钮'); } };
    app.desktopButton.value = {
      matches: selector => desktopFocused && selector === ':focus',
      scrollIntoView: () => movements.push('滚动到导航按钮'),
    };
    show();
    await vue.nextTick();
    const opening = app.openDesktop();
    assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open']);
    requests[first].reject(new Error(errors[first]));
    await setImmediate();
    const failed = await render();
    assert.ok(failed.includes(errors[first]));
    assert.match(failed, retryRead ? /重新读取配置/ : /重试打开电脑上的对话/);
    assert.equal(calls.length, 2);

    requests[first] = Promise.withResolvers();
    const retry = retryRead ? app.load() : app.openDesktop();
    requests[later].reject(new Error(errors[later]));
    await opening;
    await setImmediate();
    const waiting = await render();
    assert.match(waiting, retryRead ? /正在读取 Hooks 配置/ : /正在打开…/);
    assert.ok(waiting.includes(errors[later]));
    assert.ok(!waiting.includes(errors[first]));
    assert.deepEqual(movements, [retryRead ? '聚焦关闭按钮' : '滚动到导航按钮']);

    desktopFocused = false;
    requests[first].resolve(retryRead ? configuration : { ok: true });
    await retry;
    const restored = await render();
    assert.match(restored, retryRead ? /本次读取未返回 Hooks 配置/ : desktopReceipt);
    assert.ok(restored.includes(errors[later]));
    assert.ok(!restored.includes(errors[first]));
    assert.equal(movements.length, 1);
    assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', first]);
  });
}

test('重读部分失败的配置时保留可用详情，失败再试只替换本批来源，不重放导航', async t => {
  const source = { label: '项目 Hooks', path: '/fixture/hooks.json', config: { command: 'old-command' } };
  const partial = { ...configuration, sources: [source], issues: [{ path: '/fixture/broken.json', message: '文件无法解析' }] };
  let result = partial;
  const { app, show, render, calls } = fixture(t, url => url.endsWith('/open') ? { ok: true } : result);
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  await app.openDesktop();
  const previous = app.data.value.sources[0];
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  const retry = Promise.withResolvers();
  result = retry.promise;
  const reading = app.load();
  await app.load();
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置.*old-command.*文件无法解析/s);
  assert.doesNotMatch(pending, /重新读取配置/);
  assert.equal(focus.mock.callCount(), 1);
  assert.equal(calls.length, 3);

  retry.reject(new Error('连接中断'));
  await reading;
  const failed = await render();
  assert.match(failed, /old-command.*连接中断.*仍显示上次读取的结果/s);
  assert.match(failed, /aria-describedby="hooks-test-read-error"[^>]*>重新读取配置<\/button>/);
  assert.equal(app.data.value.sources[0], previous);
  assert.match(failed, desktopReceipt);

  const refresh = Promise.withResolvers();
  result = refresh.promise;
  const readingAgain = app.load();
  assert.equal(focus.mock.callCount(), 2);
  app.sourceList.value = { matches: selector => selector === ':focus-within' };
  refresh.resolve({ ...configuration, sources: [{ ...source, config: { command: 'new-command' } }] });
  await readingAgain;
  assert.equal(focus.mock.callCount(), 3);
  assert.equal(app.formatted.size, 0);
  const next = app.data.value.sources[0];
  assert.notEqual(next.key, previous.key);
  const restored = await render();
  assert.doesNotMatch(restored, /old-command|new-command|<pre\b|文件无法解析|重新读取配置|连接中断/);
  assert.match(restored, desktopReceipt);
  app.showConfig(next.source, { currentTarget: { open: true } });
  assert.match(await render(), /new-command/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'hooks']);
});

test('未发起导航时，重读失败保留新展开的详情，只有聚焦审阅按钮才校正其位置', async t => {
  const source = { label: '项目 Hooks', path: '/fixture/hooks.json', config: { command: 'available' } };
  let result = { ...configuration, sources: [source], issues: [{ path: '/fixture/broken.json', message: '无法读取' }] };
  const { app, show, render, calls } = fixture(t, () => result);
  show();
  await setImmediate();
  let target;
  const scrolls = [];
  app.closeButton.value = { focus() { target = '关闭'; } };
  app.sourceList.value = { matches: selector => selector === ':focus-within' && target === '详情' };
  app.desktopButton.value = {
    matches: selector => selector === ':focus' && target === '审阅',
    scrollIntoView: options => scrolls.push(options),
  };

  const first = Promise.withResolvers();
  result = first.promise;
  const reading = app.load();
  assert.equal(target, '关闭');
  app.showConfig(source, { currentTarget: { open: true } });
  target = '详情';
  assert.match(await render(), /正在读取 Hooks 配置.*available/s);
  first.reject(new Error('配置读取超时'));
  await reading;
  assert.match(await render(), /available.*配置读取超时.*仍显示上次读取的结果/s);
  assert.equal(target, '详情');
  assert.deepEqual(scrolls, []);

  const second = Promise.withResolvers();
  result = second.promise;
  const retry = app.load();
  target = '审阅';
  second.reject(new Error('连接中断'));
  await retry;
  assert.match(await render(), /available.*连接中断.*重新读取配置/s);
  assert.equal(target, '审阅');
  assert.deepEqual(scrolls, [{ block: 'nearest' }]);

  result = { ...configuration, sources: [source, { ...source, path: '/fixture/other/hooks.json' }] };
  const recovery = app.load();
  target = '审阅';
  await recovery;
  assert.equal(target, '审阅');
  assert.deepEqual(scrolls, [{ block: 'nearest' }, { block: 'nearest' }]);
  assert.equal(sourceDetails(await render()).length, 2);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'hooks', 'hooks', 'hooks']);
});

test('仅有解析问题时保留路径，修复为空对象后原地重读能展开配置', async t => {
  const path = '/fixture/.codex/hooks.json';
  const source = { label: '项目 Hooks', path, config: {} };
  let result = { ...configuration, issues: [{ path, message: '配置无法解析' }] };
  const { app, show, render, calls } = fixture(t, () => result);
  show();
  await setImmediate();
  const failed = await render();
  assert.match(failed, /配置无法解析/);
  assert.ok(failed.includes(path));
  assert.doesNotMatch(failed, /hook-empty|<details\b/);
  assert.match(failed, /id="hooks-test-issues".*aria-describedby="hooks-test-issues"[^>]*>重新读取配置<\/button>/s);

  result = { ...configuration, sources: [source] };
  await app.load();
  const restored = await render();
  assert.doesNotMatch(restored, /配置无法解析|hook-empty|重新读取配置|<pre\b/);
  const [row] = sourceDetails(restored);
  assert.match(row, /<summary\b.*项目 Hooks.*<\/summary>/s);
  assert.doesNotMatch(row, /<small\b/);
  app.showConfig(source, { currentTarget: { open: true } });
  const expanded = await render();
  assert.ok(expanded.includes(path));
  assert.match(expanded, /<p [^>]*id="hooks-test-path-0"/);
  assert.match(expanded, /<pre [^>]*aria-describedby="hooks-test-path-0"[^>]*>\{\}<\/pre>/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'hooks']);
});

test('同聊天重开时同路径配置已更新，新增同名来源后按新顺序展示事件和命令', async t => {
  const path = '/fixture/original/hooks.json';
  const original = { label: '合成插件', path, config: { hooks: { Stop: [{ command: 'old-only' }] } } };
  const added = { label: '合成插件', path: '/fixture/added/hooks.json', config: { hooks: { Start: [{ command: 'added-only' }] } } };
  const updated = { label: '合成插件', path, config: { hooks: { SessionStart: [{ command: 'updated-only' }] } } };
  let sources = [original];
  const { app, show, render, calls } = fixture(t, () => ({ ...configuration, sources }));
  const expand = source => app.showConfig(source, { currentTarget: { open: true } });
  show();
  await setImmediate();
  expand(original);
  assert.equal(app.formatted.size, 1);
  const [previous] = sourceDetails(await render());
  assert.match(previous, /<summary\b.*Stop.*<\/summary>.*old-only/s);
  assert.ok(!previous.split('</summary>')[0].includes(path));

  app.open.value = false;
  await vue.nextTick();
  app.afterClose();
  assert.equal(app.formatted.size, 0);
  sources = [added, updated];
  show();
  await setImmediate();
  const reopened = await render();
  assert.doesNotMatch(reopened, /old-only|Stop|<pre\b/);
  const rows = sourceDetails(reopened);
  assert.equal(rows.length, 2);
  for (const [index, source] of sources.entries()) {
    const summary = rows[index].split('</summary>')[0];
    assert.ok(summary.includes(source.path) && summary.includes(`id="hooks-test-path-${index}"`));
  }
  assert.match(rows[0], /<summary\b.*>Start<\/small>.*<\/summary>/s);
  assert.match(rows[1], /<summary\b.*SessionStart.*<\/summary>/s);
  expand(updated);
  assert.equal(app.formatted.size, 1);
  const [first, second] = sourceDetails(await render());
  assert.doesNotMatch(first, /<pre\b/);
  assert.match(second, /aria-describedby="hooks-test-path-1"[^>]*>.*updated-only/s);
  assert.doesNotMatch(second, /old-only|added-only/);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'hooks']);
});

test('同一聊天首次审核返回 404，导航受理后重读仍失败，继续重读不重放导航', async t => {
  const hooksUrl = '/api/threads/isolated-chat/hooks';
  let available = false;
  let readRecovered = false;
  t.mock.method(globalThis, 'fetch', async url => {
    if (!available) return Response.json({ message: '找不到这条 Codex 聊天。' }, { status: 404 });
    if (url.endsWith('/open')) return Response.json({ ok: true });
    if (!readRecovered) return Response.json({ message: '配置暂时无法读取。' }, { status: 503 });
    const source = { label: '项目 Hooks', path: '/fixture/.codex/hooks.json', config: { hooks: { SessionStart: [] } } };
    return Response.json({ ...configuration, sources: [source] });
  });
  const { app, props, show, render, calls } = fixture(t, apiRequest, { desktopSupported: false });
  show();
  await setImmediate();
  const missing = await render();
  assert.match(missing, /找不到这条 Codex 聊天。.*重新读取配置/s);
  assert.doesNotMatch(missing, /hook-empty|在电脑审阅/);

  // 同聊快照补齐能力，桥接也已能找到聊天。组件只接收变化的导航能力。
  available = true;
  props.desktopSupported = true;
  await vue.nextTick();
  assert.match(await render(), /重新读取配置.*在电脑审阅/s);
  assert.deepEqual(calls, [hooksUrl]);

  await app.openDesktop();
  assert.match(await render(), /重新读取配置.*电脑已接受打开对话的请求/s);
  await app.load();
  const failed = await render();
  assert.match(failed, /id="hooks-test-read-error"[^>]*role="alert"><strong>读取钩子配置<\/strong>\s*配置暂时无法读取。/);
  assert.match(failed, /aria-describedby="hooks-test-read-error"[^>]*>重新读取配置<\/button>/);
  assert.match(failed, /role="status">电脑已接受打开对话的请求。.*Review hooks/);
  assert.doesNotMatch(failed, /已打开电脑上的对话|找不到这条 Codex 聊天|重试打开电脑上的对话/);

  readRecovered = true;
  await app.load();
  const recovered = await render();
  assert.match(recovered, /项目 Hooks.*SessionStart.*\/fixture\/\.codex\/hooks\.json/s);
  assert.match(recovered, desktopReceipt);
  assert.doesNotMatch(recovered, /role="alert"|重新读取配置|hook-empty/);
  assert.deepEqual(calls, [hooksUrl, '/api/threads/isolated-chat/open', hooksUrl, hooksUrl]);
});

test('同聊天完整退场后重开读取失败，手动重读同一路径只展示新配置', async t => {
  const path = '/fixture/project/hooks.json';
  let source = { label: '项目', path, config: { hooks: { Stop: [{ command: 'old-only ' + 'x'.repeat(4096) }] } } };
  const { app, show, render, calls } = fixture(t, () => {
    if (!source) throw new Error('重开读取失败');
    return { ...configuration, sources: [source] };
  });
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  assert.match(await render(), /old-only/);
  app.open.value = false;
  await vue.nextTick();
  app.afterClose();
  assert.equal(app.formatted.size, 0);

  source = null;
  show();
  await setImmediate();
  const failed = await render();
  assert.match(failed, /重开读取失败.*重新读取配置/s);
  assert.doesNotMatch(failed, /<details\b|hooks\.json|old-only|hook-empty/);
  assert.equal(app.formatted.size, 0);

  source = { label: '项目', path, config: { hooks: { SessionStart: [{ command: 'new-only' }] } } };
  await app.load();
  const recovered = await render();
  assert.match(recovered, /SessionStart.*\/fixture\/project\/hooks\.json/s);
  assert.doesNotMatch(recovered, /重开读取失败|重新读取配置|Stop|<pre\b/);
  assert.equal(app.formatted.size, 0);
  app.showConfig(source, { currentTarget: { open: true } });
  const expanded = await render();
  assert.match(expanded, /<pre [^>]*aria-describedby="hooks-test-path-0"[^>]*>.*new-only/s);
  assert.doesNotMatch(expanded, /old-only|Stop/);
  assert.equal(app.formatted.size, 1);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'hooks', 'hooks']);
});

test('缺少桌面导航时可独立查看内联插件和同路径的用户、项目配置，不发送打开请求', async t => {
  const plugin = {
    label: '合成插件', path: '/fixture/plugin/.codex-plugin/plugin.json',
    config: { Stop: [{ hooks: [{ type: 'command', command: 'inline-only' }] }] },
  };
  const files = ['用户 Hooks', '项目 Hooks'].map(label => ({
    label, path: '/fixture/.codex/hooks.json', config: { hooks: { Start: [{ command: 'shared-command' }] } },
  }));
  const result = { ...configuration, sources: [plugin, ...files],
    issues: [{ path: '/fixture/invalid.json', message: '配置无法解析' }] };
  const { app, show, calls, render } = fixture(t, async () => result, { desktopSupported: false });
  show();
  await setImmediate();
  assert.equal(app.data.value.mode, 'read-only');
  assert.equal(app.data.value.pendingReview, null);
  assert.deepEqual(app.data.value.sources.map(row => row.source), result.sources);
  app.showConfig(files[1], { currentTarget: { open: true } });
  const html = await render();
  const [collapsed, user, project] = sourceDetails(html);
  assert.doesNotMatch(collapsed, /<pre\b|inline-only/);
  assert.match(user, /用户 Hooks.*id="hooks-test-path-1"/s);
  assert.doesNotMatch(user, /<pre\b|shared-command/);
  assert.match(project, /项目 Hooks.*id="hooks-test-path-2".*aria-describedby="hooks-test-path-2".*shared-command/s);
  assert.match(html, /配置无法解析.*invalid\.json/s);
  assert.match(html, /配置来自所选电脑。信任状态和审批请在电脑上确认/);
  assert.doesNotMatch(html, /hook-desktop/);
  app.showConfig(plugin, { currentTarget: { open: true } });
  const [expanded, ...fileRows] = sourceDetails(await render());
  assert.ok(expanded.includes(plugin.path));
  assert.match(expanded, /id="hooks-test-path-0".*<pre [^>]*aria-describedby="hooks-test-path-0"[^>]*>.*Stop.*inline-only/s);
  assert.deepEqual(fileRows, [user, project]);
  await app.openDesktop();
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks']);
  assert.equal(app.openedDesktop.value, false);
});

for (const finish of ['close', 'switch']) {
  test(`钩子面板${finish}取消等待，迟到读取和导航不回写`, async t => {
    const pending = new Map();
    const { app, show, props, emitted } = fixture(t, (url, options) => new Promise(resolve => {
      pending.set(url.split('/').pop(), { resolve, signal: options.signal });
    }));
    show();
    await setImmediate();
    const opening = app.openDesktop();
    assert.equal(app.openingDesktop.value, true);
    if (finish === 'close') app.open.value = false;
    else props.threadId = 'another-chat';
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
    app.afterClose();
    assert.equal(app.loading.value, false);
    assert.equal(app.openingDesktop.value, false);
    assert.deepEqual(emitted, finish === 'switch' ? ['open'] : ['open', 'after-close']);
  });
}

for (const failed of [false, true]) {
  test(`清空聊天卸载审核面板后，旧读取和导航迟到${failed ? '失败' : '成功'}不干扰新聊天首次打开`, async t => {
    const reading = Promise.withResolvers();
    const navigation = Promise.withResolvers();
    const signals = [];
    const previous = fixture(t, (url, { signal }) => {
      signals.push(signal);
      return url.endsWith('/hooks') ? reading.promise : navigation.promise;
    });
    const focus = t.mock.fn();
    const scrollIntoView = t.mock.fn();
    previous.show();
    await vue.nextTick();
    previous.app.closeButton.value = { focus };
    previous.app.desktopButton.value = { matches: selector => selector === ':focus', scrollIntoView };
    const opening = previous.app.openDesktop();
    assert.equal(previous.app.loading.value, true);
    assert.equal(previous.app.openingDesktop.value, true);
    assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);

    // selectedId 清空时 v-if 直接卸载组件，不经过面板正常退场的 after-close。
    previous.dispose();
    assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
    const source = { label: '新聊天配置', path: '/fixture/new/hooks.json', config: { hooks: { SessionStart: [] } } };
    const current = fixture(t, () => ({ ...configuration, sources: [source] }), { threadId: 'second' });
    await vue.nextTick();
    assert.deepEqual(current.calls, []);
    assert.deepEqual(current.emitted, []);
    current.show();
    await setImmediate();
    assert.match(await current.render(), /新聊天配置.*SessionStart/s);

    if (failed) {
      reading.reject(new Error('旧配置读取失败'));
      navigation.reject(new Error('旧导航失败'));
    } else {
      reading.resolve(configuration);
      navigation.resolve({ ok: true });
    }
    await opening;
    await setImmediate();
    assert.equal(previous.app.data.value, null);
    assert.equal(previous.app.error.value, '');
    assert.equal(previous.app.openedDesktop.value, false);
    assert.equal(previous.app.desktopError.value, '');
    assert.equal(focus.mock.callCount(), 0);
    assert.equal(scrollIntoView.mock.callCount(), 0);
    assert.deepEqual(previous.emitted, ['open']);
    assert.deepEqual(previous.calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
    assert.deepEqual(current.emitted, ['open']);
    assert.deepEqual(current.calls, ['/api/threads/second/hooks']);
    const html = await current.render();
    assert.match(html, /新聊天配置.*SessionStart/s);
    assert.doesNotMatch(html, /role="alert"|电脑已接受打开对话的请求|正在打开…/);
  });
}

test('直连导航先收到 401，随后卸载审核时丢弃迟到的配置，不重发导航', async t => {
  const reading = Promise.withResolvers();
  const requests = [];
  let readSignal;
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET', signal }) => {
    requests.push([method, url]);
    if (url.endsWith('/hooks')) {
      readSignal = signal;
      return reading.promise;
    }
    return Response.json({ message: '请先连接你的电脑。', outcome: 'not-dispatched' }, { status: 401 });
  });
  const { app, show, render, dispose, emitted } = fixture(t, apiRequest);
  show();
  await vue.nextTick();
  await app.openDesktop();
  const denied = await render();

  // 模拟父级另行确认会话过期后卸载。配置读取在会话过期前已受理。
  dispose();
  reading.resolve(Response.json(configuration));
  await setImmediate();

  assert.match(denied, /role="alert"><strong>在电脑上打开对话<\/strong>\s*请先连接你的电脑。/);
  assert.doesNotMatch(denied, /电脑已接受打开对话的请求|hooks-test-read-error/);
  assert.equal(readSignal.aborted, true);
  assert.equal(app.data.value, null);
  assert.equal(app.error.value, '');
  assert.deepEqual(emitted, ['open']);
  assert.deepEqual(requests, [
    ['GET', '/api/threads/isolated-chat/hooks'],
    ['POST', '/api/threads/isolated-chat/open'],
  ]);
});

test('关闭并卸载来源 A 后，来源 B 使用相同聊天 ID 和配置路径，A 迟到的导航成功不覆盖 B 的失败', async t => {
  const config = command => ({
    ...configuration,
    sources: [{ label: '项目配置', path: '/fixture/.codex/hooks.json', config: { hooks: { Stop: [{ command }] } } }],
  });
  const navigation = Promise.withResolvers();
  let navigationSignal;
  const previous = fixture(t, (url, { signal }) => {
    if (url.endsWith('/hooks')) return config('command-from-A');
    navigationSignal = signal;
    return navigation.promise;
  });
  previous.show();
  await setImmediate();
  previous.app.showConfig(previous.app.data.value.sources[0].source, { currentTarget: { open: true } });
  assert.match(await previous.render(), /command-from-A/);
  const opening = previous.app.openDesktop();
  assert.equal(navigationSignal.aborted, false);
  previous.app.open.value = false;
  await vue.nextTick();
  assert.equal(navigationSignal.aborted, true);
  previous.app.afterClose();
  previous.dispose();

  // 独立请求回调模拟旧工作区卸载后换来源，保留相同的聊天 URL。
  const current = fixture(t, url => {
    if (url.endsWith('/hooks')) return config('command-from-B');
    throw new Error('来源 B 导航失败');
  }, { threadId: previous.props.threadId });
  current.show();
  await setImmediate();
  assert.deepEqual(current.calls, ['/api/threads/isolated-chat/hooks']);
  current.app.showConfig(current.app.data.value.sources[0].source, { currentTarget: { open: true } });
  await current.app.openDesktop();
  assert.match(await current.render(), /来源 B 导航失败/);

  navigation.resolve({ ok: true });
  await opening;
  assert.equal(previous.app.openedDesktop.value, false);
  const html = await current.render();
  assert.match(html, /command-from-B.*来源 B 导航失败.*重试打开电脑上的对话/s);
  assert.doesNotMatch(html, /command-from-A|电脑已接受打开对话的请求/);
  const expected = ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open'];
  assert.deepEqual(previous.calls, expected);
  assert.deepEqual(current.calls, expected);
});

test('读取与导航同时重试时关闭，两路取消不在退场时误报失败或重复回焦', async t => {
  const signals = [];
  let retrying = false;
  const { app, show, render, calls, emitted } = fixture(t, (_url, { signal }) => {
    if (!retrying) throw new Error('首次请求失败');
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  show();
  await setImmediate();
  await app.openDesktop();
  assert.match(await render(), /重新读取配置.*重试打开电脑上的对话/s);

  retrying = true;
  const focus = t.mock.fn();
  app.closeButton.value = { focus };
  const reading = app.load();
  assert.equal(focus.mock.callCount(), 1);
  const opening = app.openDesktop();
  assert.match(await render(), /正在读取 Hooks 配置.*正在打开…/s);
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false]);
  app.open.value = false;
  await vue.nextTick();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
  await Promise.all([reading, opening]);
  assert.doesNotMatch(await render(), /role="alert"|重新读取配置|重试打开电脑上的对话|电脑已接受打开对话的请求/);
  assert.equal(focus.mock.callCount(), 1);
  assert.deepEqual(emitted, ['open']);
  app.afterClose();
  assert.deepEqual(emitted, ['open', 'after-close']);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'open']);
});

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
  let desktopFocused = false;
  app.desktopButton.value = { matches: selector => desktopFocused && selector === ':focus', scrollIntoView };
  show();
  await setImmediate();
  desktopFocused = true;
  const previous = app.openDesktop();
  app.open.value = false;
  await vue.nextTick();
  assert.match(await render(), /上次读取失败/);
  app.afterClose();
  assert.equal(app.error.value, '');
  reopened = true;
  desktopFocused = false;
  show();
  await setImmediate();
  assert.equal(focus.mock.callCount(), 0);
  assert.equal(scrollIntoView.mock.callCount(), 0);
  desktopFocused = true;
  await app.openDesktop();
  navigation.resolve({ ok: true });
  await previous;
  const html = await render();
  assert.match(html, /本次导航失败/);
  assert.doesNotMatch(html, /上次读取失败|电脑已接受打开对话的请求/);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'hooks', 'open']);
});

test('切聊重开后旧失败不干扰当前审核，再次切聊立即清除已展开配置和导航成功提示', async t => {
  const previousRead = Promise.withResolvers();
  const previousNavigation = Promise.withResolvers();
  const source = { label: '项目', path: '/fixture/hooks.json', config: { command: 'second-only' } };
  const { app, show, props, calls, render, emitted } = fixture(t, url => {
    if (url.includes('/isolated-chat/')) return url.endsWith('/hooks') ? previousRead.promise : previousNavigation.promise;
    return url.endsWith('/hooks') ? { ...configuration, sources: [source] } : { ok: true };
  });
  show();
  await vue.nextTick();
  const previous = app.openDesktop();
  props.threadId = 'second';
  await vue.nextTick();
  assert.equal(app.open.value, false);
  app.afterClose();
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  const focus = t.mock.fn();
  const scrollIntoView = t.mock.fn();
  app.closeButton.value = { focus };
  app.desktopButton.value = { matches: selector => selector === ':focus', scrollIntoView };
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open', '/api/threads/second/hooks']);
  await app.openDesktop();
  assert.equal(scrollIntoView.mock.callCount(), 1);

  previousNavigation.reject(new Error('旧聊天导航失败'));
  await previous;
  previousRead.reject(new Error('旧聊天读取失败'));
  await setImmediate();
  const html = await render();
  assert.match(html, /second-only/);
  assert.match(html, desktopReceipt);
  assert.doesNotMatch(html, /旧聊天读取失败|旧聊天导航失败|重新读取配置|重试打开/);
  assert.equal(focus.mock.callCount(), 0);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.deepEqual(emitted, ['open', 'open']);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), '/api/threads/second/open');

  // 通知可在详情仍展开时切换聊天，退出动画完成前就要撤下原聊天的内容。
  props.threadId = 'third';
  await vue.nextTick();
  assert.equal(app.open.value, false);
  assert.equal(app.formatted.size, 0);
  assert.doesNotMatch(await render(), /<details\b|second-only|电脑已接受打开对话的请求/);
  app.afterClose();
  assert.deepEqual(emitted, ['open', 'open']);
  assert.equal(focus.mock.callCount(), 0);
  assert.equal(scrollIntoView.mock.callCount(), 1);
  assert.equal(calls.length, 4);
});

test('同一聊天关闭重开后，旧读取成功、旧导航失败均不结束新等待', async t => {
  const reads = [], navigations = [];
  const { app, show, calls, render, emitted } = fixture(t, url => {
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
  app.afterClose();
  show();
  await vue.nextTick();
  assert.deepEqual(emitted, ['open', 'after-close', 'open']);
  const current = app.openDesktop();
  let oldSummaryReads = 0;
  const oldSource = { label: '旧来源', path: '/fixture/hooks.json', config: {
    get hooks() { oldSummaryReads++; return { Stop: [] }; },
  } };
  reads[0].resolve({ ...configuration, sources: [oldSource], issues: [{ path: '/fixture/old.json', message: '旧配置问题' }] });
  navigations[0].reject(new Error('旧导航失败'));
  await previous;
  await setImmediate();
  const pending = await render();
  assert.match(pending, /正在读取 Hooks 配置/);
  assert.match(pending, /正在打开…/);
  assert.doesNotMatch(pending, /旧来源|旧配置问题|旧导航失败/);
  assert.equal(oldSummaryReads, 0);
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
  assert.doesNotMatch(html, /电脑已接受打开对话的请求|正在读取 Hooks 配置/);
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
});

for (const target of ['重新读取配置', '重试打开电脑上的对话']) {
  test(`两路失败且聚焦“${target}”时撤回导航，保留读取重试，恢复后仅主动导航`, async t => {
    let attempts = 0;
    const { app, show, props, render, calls } = fixture(t, url => {
      if (url.endsWith('/hooks')) throw new Error('配置读取失败');
      attempts++;
      if (attempts === 1) throw new Error('电脑导航失败');
      return { ok: true };
    });
    show();
    await setImmediate();
    await app.openDesktop();
    const failed = await render();
    assert.match(failed, /id="hooks-test-desktop-error"[^>]*role="alert">.*电脑导航失败/s);
    assert.match(failed, /aria-describedby="hooks-test-desktop-error"[^>]*>.*重试打开电脑上的对话/s);

    const expectedMoves = target === '重新读取配置' ? 0 : 1;
    let focused = target;
    const focus = t.mock.fn(() => { focused = '关闭审核钩子'; });
    app.closeButton.value = { focus };
    app.desktopButton.value = { matches: selector => selector === ':focus' && focused === '重试打开电脑上的对话' };
    props.desktopSupported = false;
    await vue.nextTick();
    const revoked = await render();
    assert.doesNotMatch(revoked, /hook-desktop|在电脑审阅/);
    assert.equal(focus.mock.callCount(), expectedMoves);

    props.desktopSupported = true;
    await vue.nextTick();
    const restored = await render();
    assert.match(restored, /aria-disabled="false"[^>]*>.*在电脑审阅/s);
    assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open']);
    await app.openDesktop();
    const opened = await render();
    assert.match(opened, desktopReceipt);
    assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open']);
    assert.equal(focus.mock.callCount(), expectedMoves);
    for (const html of [failed, revoked, restored, opened]) {
      assert.match(html, /id="hooks-test-read-error"[^>]*role="alert">.*配置读取失败/s);
      assert.match(html, /aria-describedby="hooks-test-read-error"[^>]*>重新读取配置<\/button>/s);
    }
    for (const html of [revoked, restored, opened]) {
      assert.doesNotMatch(html, /电脑导航失败|hooks-test-desktop-error|重试打开电脑上的对话/);
    }
  });
}

for (const lateSuccess of [false, true]) {
  const title = lateSuccess
    ? '导航恢复后旧成功不覆盖新失败，保留同名来源的详情和可用的重试入口'
    : '撤回导航保留同名来源的详情，恢复后旧失败不打断主动发起的新导航';
  test(title, async t => {
    const previousNavigation = Promise.withResolvers();
    let currentNavigation = Promise.withResolvers();
    const sources = ['first', 'second'].map(name => ({
      label: '合成插件', path: `/fixture/${name}/hooks.json`, config: { hooks: { Start: [{ command: `${name}-only` }] } },
    }));
    let navigation, reading;
    const { app, show, props, calls, render } = fixture(t, (url, { signal }) => {
      if (url.endsWith('/open')) {
        if (navigation) return currentNavigation.promise;
        navigation = signal;
        return previousNavigation.promise;
      }
      reading = signal;
      return { ...configuration, sources };
    });
    const focus = t.mock.fn();
    app.closeButton.value = { focus };
    show();
    await setImmediate();
    for (const source of sources) app.showConfig(source, { currentTarget: { open: true } });
    app.desktopButton.value = { matches: () => true };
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
    const blocked = app.openDesktop();
    assert.equal(calls.length, 2);
    await blocked;
    props.desktopSupported = true;
    await vue.nextTick();
    assert.match(await render(), /在电脑审阅/);
    assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open']);
    const scrollIntoView = t.mock.fn();
    app.desktopButton.value = { matches: selector => selector === ':focus', scrollIntoView };
    let current = app.openDesktop();
    if (lateSuccess) {
      currentNavigation.reject(new Error('恢复后的导航失败'));
      await current;
      const failed = await render();
      assert.equal(scrollIntoView.mock.callCount(), 1);
      previousNavigation.resolve({ ok: true });
      await opening;
      for (const result of [failed, await render()]) {
        assert.match(result, /id="hooks-test-desktop-error"[^>]*role="alert">.*恢复后的导航失败/s);
        assert.match(result, /aria-disabled="false"[^>]*aria-describedby="hooks-test-desktop-error"[^>]*>.*重试打开电脑上的对话/s);
        assert.doesNotMatch(result, /电脑已接受打开对话的请求|正在打开…/);
        assert.deepEqual(sourceDetails(result), details);
      }
      assert.equal(scrollIntoView.mock.callCount(), 1);
      assert.equal(focus.mock.callCount(), 1);
      assert.deepEqual(calls.map(url => url.split('/').pop()), ['hooks', 'open', 'open']);

      currentNavigation = Promise.withResolvers();
      current = app.openDesktop();
    } else {
      previousNavigation.reject(new Error('已撤回的旧导航'));
      await opening;
    }
    const waiting = await render();
    assert.match(waiting, /aria-disabled="true"[^>]*>.*正在打开…/s);
    assert.doesNotMatch(waiting, /已撤回的旧导航|恢复后的导航失败|hooks-test-desktop-error|重试打开电脑上的对话|电脑已接受打开对话的请求/);
    assert.equal(scrollIntoView.mock.callCount(), lateSuccess ? 1 : 0);
    assert.deepEqual(sourceDetails(waiting), details);
    const duplicate = app.openDesktop();
    currentNavigation.resolve({ ok: true });
    await Promise.all([current, duplicate]);
    const expected = lateSuccess ? ['hooks', 'open', 'open', 'open'] : ['hooks', 'open', 'open'];
    assert.deepEqual(calls.map(url => url.split('/').pop()), expected);
    const opened = await render();
    assert.match(opened, desktopReceipt);
    assert.doesNotMatch(opened, /hooks-test-desktop-error|重试打开电脑上的对话|正在打开…/);
    assert.deepEqual(sourceDetails(opened), details);
    assert.equal(app.openingDesktop.value, false);
    assert.equal(app.desktopError.value, '');
    assert.equal(app.openedDesktop.value, true);
    assert.equal(scrollIntoView.mock.callCount(), lateSuccess ? 2 : 1);
    app.desktopButton.value = { matches: () => false };
    props.desktopSupported = false;
    await vue.nextTick();
    assert.equal(app.openedDesktop.value, false);
    assert.equal(focus.mock.callCount(), 1);
  });
}

test('同聊天退场保留内容，动画期间切换聊天立即撤下旧命令、路径和导航错误', async t => {
  const source = { label: '项目', path: '/fixture/old/hooks.json', config: { command: 'old-command' } };
  const retry = Promise.withResolvers();
  let firstRead = true;
  const { app, show, props, render, emitted, calls } = fixture(t, url => {
    if (url.endsWith('/open')) throw new Error('旧导航失败');
    if (!firstRead) return retry.promise;
    firstRead = false;
    return { ...configuration, sources: [source], issues: [{ path: '/fixture/invalid.json', message: '旧配置问题' }] };
  });
  show();
  await setImmediate();
  app.showConfig(source, { currentTarget: { open: true } });
  await app.openDesktop();
  const reading = app.load();
  app.open.value = false;
  await vue.nextTick();
  assert.match(await render(), /old-command.*旧配置问题.*旧导航失败/s);

  props.threadId = 'second';
  await vue.nextTick();
  retry.resolve({ ...configuration, sources: [source] });
  await reading;
  assert.equal(app.data.value, null);
  assert.equal(app.formatted.size, 0);
  assert.doesNotMatch(await render(), /old-command|\/fixture\/|旧配置问题|旧导航失败|重试打开/);
  app.afterClose();
  assert.deepEqual(emitted, ['open']);
  assert.deepEqual(calls, ['/api/threads/isolated-chat/hooks', '/api/threads/isolated-chat/open', '/api/threads/isolated-chat/hooks']);
});

test('重读时立即关闭，焦点回到原入口时发出 after-close，切换聊天或另选控件时不发出', async t => {
  for (const scenario of ['原入口回焦', '切换聊天', '另选控件']) {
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
    if (scenario === '切换聊天') props.threadId = 'fixture-B';
    else opener.ownerDocument.activeElement = scenario === '原入口回焦' ? opener : {};
    await vue.nextTick();
    app.afterClose();
    const expected = scenario === '原入口回焦' ? ['open', 'after-close'] : ['open'];
    assert.deepEqual(emitted, expected, scenario);
    pending.resolve(configuration);
    await retry;
    assert.deepEqual(emitted, expected, scenario);
    assert.equal(app.data.value, null);
  }
});
