import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 真实桌面构建页面只连接合成 Tauri 边界，不启动安装器或读取用户配置。
const root = path.resolve('dist/desktop');
const output = path.resolve(process.argv[2] || 'test-results/browser');
fs.mkdirSync(output, { recursive: true });
const errors = [], results = [];
const server = http.createServer((request, response) => {
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return; }
  try {
    response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
    response.end(fs.readFileSync(file));
  } catch { response.writeHead(404); response.end(); }
});
const browser = await chromium.launch({ headless: true });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
async function desktopContext() {
  const context = await browser.newContext({ viewport: { width: 1120, height: 820 }, reducedMotion: 'reduce', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(installDesktopFixture);
  return context;
}
async function checkHeldRelayEnter(target) {
  const page = target.page();
  const focused = target.and(page.locator(':focus'));
  try {
    await page.keyboard.down('Enter');
    await focused.waitFor();
    await page.keyboard.down('Enter');
    assert.ok(await focused.isVisible(), '按住 Enter 不重复触发回焦后的连接操作');
  } finally { await page.keyboard.up('Enter'); }
}

function installDesktopFixture() {
  const status = {
    version: '0.3.28', service: { running: true, error: null },
    sync: { state: 'connected', message: '模拟已连接' }, runtime: { ready: true, message: '隔离测试' },
    relay: { state: 'disabled', url: '', name: '', hasToken: false, linkExpiresAt: null, phones: [] },
    desktopLaunch: { supported: true, enabled: false, message: '首次启用后重开一次 Codex，以后可按任意顺序打开。关闭仅撤销后续启动配置。' },
    config: { port: 9989, bind: '127.0.0.1', publicUrl: '', autoStart: false },
    update: { phase: 'idle', message: '准备检查' },
    updateSettings: { version: '0.3.28', mode: 'automatic' }, release: null,
  };
  const params = new URLSearchParams(location.search);
  if (params.has('restart-required')) status.sync = { state: 'error', message: '合成重开提示', restartRequired: true };
  const initialFailures = new Set();
  if (params.has('panel-failure')) initialFailures.add('set_workspace_panel');
  if (params.has('workspace-failure')) initialFailures.add('open_workspace');
  const workspacePanelFailure = params.has('workspace-failure') && params.has('panel-failure');
  if (params.has('autostart-failure')) initialFailures.add('get_autostart');
  if (params.has('status-failure')) initialFailures.add('status');
  const fixture = window.updateFixture = {
    status, calls: [], requests: [], resolve: null, reject: null, startup: false, clipboard: '', copyAttempts: 0,
    hold: params.has('hold-autostart') ? 'get_autostart' : '',
    failure: '',
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => {
    fixture.copyAttempts++;
    if (fixture.hold === 'clipboard') {
      fixture.hold = '';
      await new Promise(resolve => { fixture.finish = resolve; });
    }
    if (fixture.failure === 'clipboard') {
      fixture.failure = '';
      throw new Error('合成剪贴板写入失败');
    }
    fixture.clipboard = text;
  } } });
  window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
    fixture.calls.push(command);
    fixture.requests.push({ command, args });
    if (command === 'plugin:window|is_maximized') return !!fixture.maximized;
    if (command === 'plugin:window|toggle_maximize') { fixture.maximized = !fixture.maximized; window.dispatchEvent(new Event('resize')); return; }
    if (command === 'plugin:window|minimize' || command === 'plugin:window|close') return;
    // 在发起时固定返回值和失败归属，让重开后的新请求可以先完成。
    const statusSnapshot = command === 'status' ? structuredClone(status) : undefined;
    let failure;
    if (initialFailures.delete(command) || fixture.failure === command) {
      fixture.failure = '';
      if (fixture.failureMessage) {
        failure = fixture.failureMessage;
        fixture.failureMessage = '';
      } else if (command === 'status') failure = fixture.statusError ?? '合成状态读取失败';
      else if (command === 'get_autostart') failure = '合成自启状态读取失败';
      else if (command === 'set_workspace_theme') failure = '合成外观同步失败';
      else if (workspacePanelFailure && command === 'open_workspace') failure = '合成本机工作区打开失败，请重试。';
      else if (workspacePanelFailure && command === 'set_workspace_panel') failure = '合成设置面板打开失败，请重试。';
      else if (command === 'start_service') failure = '合成服务启动失败';
      else if (command === 'link_relay_desktop') failure = '合成二维码生成失败';
      else failure = '合成保存失败，请重试。';
    }
    if (fixture.hold === command) {
      fixture.hold = '';
      await new Promise(resolve => { fixture.finish = resolve; });
    }
    if (failure) {
      if (command === 'start_service') status.service.error = failure;
      throw new Error(failure);
    }
    if (command === 'status') return statusSnapshot;
    if (command === 'read_usage') {
      const zero = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
      return {
        status: 'ready', dataState: 'empty', generatedAt: new Date().toISOString(), timeZone: args.timeZone,
        period: args.period, scope: { kind: 'local' }, lifetime: zero, today: zero, selected: zero, daily: [], models: [], topThreads: [],
        coverage: { discoveredSources: 0, processedSources: 0, missingSources: 0, unreadableSources: 0, unassignedEvents: 0, firstRecordedAt: null, lastRecordedAt: null },
      };
    }
    if (command === 'open_workspace' || command === 'set_workspace_panel' || command === 'set_workspace_theme') return null;
    if (command === 'get_autostart') return fixture.startup;
    if (command === 'set_autostart') return fixture.startup = args.enabled;
    if (command === 'configure_relay') {
      status.relay.url = args.url.trim().replace(/\/$/, '');
      status.relay.name = args.name.trim() || 'Codex 电脑';
      status.relay.state = status.relay.url ? 'unlinked' : 'disabled';
      return structuredClone(status);
    }
    if (command === 'revoke_relay_phone') { status.relay.phones = status.relay.phones.filter(phone => phone.id !== args.phone); return structuredClone(status); }
    if (command === 'begin_relay_login') return { url: 'https://login.example/account#authorize=synthetic-login' };
    if (command === 'poll_relay_login') {
      if (fixture.loginApproved) status.relay.state = 'online';
      return !!fixture.loginApproved;
    }
    if (command === 'cancel_relay_login') return null;
    if (command === 'logout_relay_account') { status.relay.state = 'unlinked'; return null; }
    if (command === 'start_service') {
      status.service = { running: true, error: null };
      status.sync = { state: 'connecting', message: '正在连接 Codex…' };
      return structuredClone(status);
    }
    if (command === 'retry_sync') { status.sync = { state: 'connecting', message: '正在连接…' }; return structuredClone(status); }
    if (command === 'link_relay_desktop') {
      status.service.running = true;
      status.relay.linkExpiresAt = Date.now() + 60_000;
      const sequence = fixture.calls.filter(call => call === command).length;
      return { link: status.relay.url + '/?invite=synthetic-' + sequence, expiresAt: status.relay.linkExpiresAt };
    }
    if (command === 'check_update') {
      status.update = { phase: 'checking', stage: 'checking', message: '正在检查正式版本' };
      return new Promise((resolve, reject) => { fixture.resolve = resolve; fixture.reject = reject; });
    }
    throw new Error('未预期的桌面命令：' + command);
  } };
}
const context = await desktopContext();
const page = await context.newPage();
page.setDefaultTimeout(10_000);
page.on('pageerror', error => errors.push(error.message));
const lastTheme = client => client.evaluate(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme')?.args);
const lightCaption = [[249, 249, 251], [28, 32, 36]];
const darkCaption = [[17, 17, 19], [237, 238, 240]];
const dopamineCaption = [[255, 254, 245], [32, 33, 31]];
try {
  await page.clock.install();
  await page.goto(origin + '/?hold-autostart');
  await page.waitForFunction(() => window.updateFixture.requests.some(item => item.command === 'open_workspace'));
  assert.deepEqual(await page.evaluate(() => window.updateFixture.calls.filter(command => ['get_autostart', 'open_workspace'].includes(command))),
    ['get_autostart', 'open_workspace'], '自启读取尚未返回时应已请求打开本机工作区');
  assert.equal(await page.locator('.desktop-toolbar').count(), 0);
  assert.equal(await page.locator('#management').isVisible(), false);
  assert.equal(await page.locator('#settings-tools').evaluate(tools => tools.childElementCount), 0, '首次进入聊天时尚未挂载设置分类');
  assert.deepEqual(await lastTheme(page), { theme: 'system', caption: lightCaption }, '首次进入聊天就同步标题栏颜色');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
  await page.locator('#connection-page').waitFor();
  assert.deepEqual(await page.locator('[data-setting]').allTextContents(), ['手机连接', '本机用量', '远程访问', '通用', '外观', '软件更新']);
  assert.equal(await page.locator('#open-home').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('#settings-computers, #workspace-local, #workspace-remote').count(), 0);
  results.push({ id: 'HOST-019', scenario: 'gear-opens-settings-with-all-client-destinations', status: 'passed' });
  assert.deepEqual(await page.evaluate(() => window.updateFixture.requests.find(item => item.command === 'open_workspace')?.args), { target: 'local', theme: 'system' });
  assert.equal(await page.locator('.sidebar').count(), 0);
  const categories = page.getByRole('toolbar', { name: '设置分类' });
  await categories.locator('[data-setting="remote"]').focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.dataset.setting === 'general');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#launch-on-login').isDisabled(), true, '尚未读取自启状态时禁止修改');
  await page.evaluate(() => window.updateFixture.finish());
  await page.locator('#launch-on-login:enabled').waitFor();
  assert.equal(await page.locator('#launch-on-login').isChecked(), false);
  results.push({ id: 'HOST-020', scenario: 'pending-autostart-does-not-block-local-workspace', status: 'passed' });
  assert.equal(await page.locator('#settings-channels, [data-setting="channels"]').count(), 0);
  results.push({ id: 'CONTROL-031', scenario: 'no-forwarding-controls', status: 'passed' });
  assert.equal(await page.getByRole('button', {name:'从 CC Switch 导入'}).count(), 0);
  results.push({ id: 'CONTROL-032', scenario: 'no-provider-import', status: 'passed' });
  await page.locator('#open-home').click();
  await page.locator('#link-phone').click();
  assert.equal(await page.locator('#relay-url').evaluate(input => input === document.activeElement), true);
  await page.locator('#relay-url').dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  assert.equal(await page.locator('#settings-remote').isVisible(), true);
  await page.locator('#open-home').click();
  assert.equal(await page.locator('#open-codex, #open-codex-action, footer').count(), 0);
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-simplified-home.png') });
  for (const syncState of ['waiting', 'history-only', 'error']) {
    await page.evaluate(syncState => { window.updateFixture.status.sync = { state: syncState, message: '合成连接状态' }; }, syncState);
    await page.clock.runFor(2500);
    assert.equal(await page.locator('#retry-sync').isVisible(), true);
  }
  await page.locator('#retry-sync').click();
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#sync-state').innerText(), '已连接');
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'retry_sync').length), 1);
  results.push({ id: 'HOST-009', scenario: 'one-recovery-action-only-when-disconnected', status: 'passed' });

  const retriesBeforePartial = await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'retry_sync').length);
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'partial', message: '文字已连接，图片待接入' }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#retry-sync').isVisible(), true);
  assert.equal(await page.locator('#retry-sync').innerText(), '重新连接');
  assert.equal(await page.locator('#connection-summary').innerText(), '文字已连接');
  assert.equal(await page.locator('#restart-reminder').isVisible(), false);
  const syncHelp = page.locator('#sync-help summary');
  assert.equal(await syncHelp.isVisible(), true);
  assert.doesNotMatch(await page.locator('#sync-issue').innerText(), /图片待接入/);
  await page.screenshot({ path: path.join(output, 'desktop-partial-connection.png') });
  await syncHelp.focus();
  await page.keyboard.press('Enter');
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#sync-guide').isVisible(), true);
  assert.equal(await page.locator('#sync-guide').innerText(), '文字已连接，图片待接入');
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'retry_sync').length), retriesBeforePartial);
  await page.evaluate(() => { window.updateFixture.failure = 'retry_sync'; });
  await page.locator('#retry-sync').click();
  assert.match(await page.locator('#notice').innerText(), /合成保存失败/);
  assert.equal(await page.locator('#retry-sync').isEnabled(), true);
  await page.locator('#retry-sync').click();
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'retry_sync').length), retriesBeforePartial + 2);
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'error', message: '共享控制启动失败，请重试', restartRequired: false }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#retry-sync').isVisible(), true);
  assert.match(await page.locator('#sync-error').innerText(), /共享控制启动失败/);
  assert.equal(await syncHelp.isVisible(), false);
  assert.equal(await page.locator('#sync-help').evaluate(help => help.open), false);
  await page.locator('#retry-sync').click();
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'retry_sync').length), retriesBeforePartial + 3);
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '图片和队列已连接' }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#sync-issue').isVisible(), false);
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  results.push({ id: 'HOST-009', scenario: 'partial-connection-retry-failure-and-control-recovery', status: 'passed' });

  await page.locator('#open-settings').click();
  assert.equal(await page.locator('#relay-url').isVisible(), true);
  assert.equal(await page.locator('#service-settings, #desktop-launch-settings, #relay-token, #legacy-relay-token').count(), 0);
  assert.equal(await page.locator('#advanced-settings, #lan-settings, #copy-diagnostics, #key, #rotate-key').count(), 0);
  assert.doesNotMatch(await page.locator('#settings-page').innerText(), /故障排查|局域网连接|高级设置/);
  await page.locator('#relay-url').fill('https://mobile.example.com/');
  await page.locator('#relay-name').fill('  测试电脑  ');
  await page.clock.runFor(2500);
  await page.locator('[data-setting="appearance"]').click();
  assert.equal(await page.locator('.settings-panel:visible').count(), 1);
  assert.equal(await page.locator('#relay-url').isVisible(), false);
  await page.locator('[data-setting="remote"]').click();
  assert.equal(await page.locator('#relay-name').inputValue(), '  测试电脑  ', '轮询和分类切换不覆盖配置草稿');
  const holdFailure = command => page.evaluate(command => {
    window.updateFixture.hold = command;
    window.updateFixture.failure = command;
  }, command);
  await holdFailure('configure_relay');
  await page.locator('#save-relay').click();
  assert.equal(await page.locator('#relay-url').isDisabled(), true);
  assert.equal(await page.locator('#relay-name').isDisabled(), true);
  assert.equal(await page.locator('#open-chat').isDisabled(), true);
  await page.locator('[data-setting="appearance"]').click();
  await page.keyboard.press('Escape');
  await page.clock.runFor(5000);
  assert.equal(await page.locator('#settings-appearance').isVisible(), true);
  await page.evaluate(() => window.updateFixture.finish());
  assert.equal(await page.locator('#open-chat').isEnabled(), true);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), 'appearance');
  await page.locator('#open-settings').click();
  await page.evaluate(() => { window.updateFixture.failure = 'status'; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#connect-description').textContent(), '合成状态读取失败');
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#connection-summary').textContent(), '本机已连接');
  assert.match(await page.locator('#relay-form #relay-notice').innerText(), /合成保存失败/);
  assert.equal(await page.locator('#relay-name').inputValue(), '  测试电脑  ');
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://mobile.example.com/');
  assert.equal(await page.locator('#save-relay').isEnabled(), true);
  await page.locator('#save-relay').click();
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://mobile.example.com');
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'configure_relay').length), 2);
  results.push({ id: 'HOST-010', scenario: 'pending-save-category-switch-and-poll-recovery-keep-draft-and-failure', status: 'passed' });
  await holdFailure('set_workspace_panel');
  await page.locator('#open-chat').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.updateFixture.finish());
  await page.locator('#workspace-feedback').waitFor();
  assert.equal(await page.evaluate(() => ['open-chat', 'workspace-feedback'].includes(document.activeElement.id)), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#management').isVisible(), false);
  const navigate = (source, action, desktopId) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail }));
  }, { source, action, desktopId });
  const workspaces = () => page.evaluate(() => window.updateFixture.requests.filter(item => item.command === 'open_workspace').map(item => item.args));
  const panels = () => page.evaluate(() => window.updateFixture.requests.filter(item => item.command === 'set_workspace_panel').map(item => item.args.open));
  assert.equal((await panels()).at(-1), false);
  const desktopId = 'ab'.repeat(32);
  for (const value of [undefined, desktopId.slice(1), desktopId.toUpperCase(), [desktopId]]) {
    await navigate('workspace-local', 'remote', value);
  }
  await navigate('workspace-remote', 'remote', desktopId);
  assert.deepEqual(await workspaces(), [{ target: 'local', theme: 'system' }], '移除渠道后，不再从渠道设置恢复旧工作区');
  const beforeFailure = await panels();
  await page.evaluate(() => { window.updateFixture.failure = 'open_workspace'; });
  await navigate('workspace-local', 'remote', desktopId);
  assert.deepEqual((await workspaces()).at(-1), { target: 'remote', theme: 'system', desktopId });
  assert.deepEqual(await panels(), beforeFailure, '远程切换失败不能跳到设置');
  assert.equal(await page.locator('#management').isVisible(), false);
  await navigate('workspace-local', 'remote', desktopId);
  await navigate('workspace-remote', 'remote', desktopId);
  assert.equal((await workspaces()).length, 3, '远程目标仅由本机选择器启动');
  await navigate('workspace-remote', 'settings');
  await page.locator('#connection-page').waitFor();
  await page.locator('#open-chat').click();
  assert.deepEqual((await panels()).slice(-2), [true, false]);
  assert.equal((await workspaces()).length, 3, '从设置返回应恢复当前远程工作区');
  results.push({ id: 'HOST-015', scenario: 'single-window-local-first-and-remote-switch', status: 'passed' });
  await page.evaluate(() => { window.updateFixture.failure = 'open_workspace'; });
  await navigate('workspace-remote', 'local');
  await page.locator('#management #workspace-feedback').waitFor();
  assert.match(await page.locator('#workspace-feedback').innerText(), /合成保存失败/);
  await page.locator('#open-chat').click();
  await navigate('workspace-remote', 'settings');
  await page.locator('#connection-page').waitFor();
  await page.locator('#open-settings').click();
  await page.locator('#relay-url').fill('https://changed.example.com');
  await page.locator('#save-relay').click();
  await holdFailure('open_workspace');
  await page.locator('#open-chat').click();
  assert.equal(await page.locator('#open-settings').isDisabled(), true);
  assert.equal(await page.locator('#open-chat').isDisabled(), true);
  assert.deepEqual((await workspaces()).at(-1), { target: 'local', theme: 'system' }, '变更云地址后关闭的远程工作区不能再恢复');
  await page.evaluate(() => window.updateFixture.finish());
  await page.locator('#workspace-feedback.error-text').waitFor();
  assert.equal(await page.locator('#settings-remote').isVisible(), true);
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://changed.example.com');
  await page.keyboard.press('Escape');
  await page.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual((await workspaces()).at(-1), { target: 'local', theme: 'system' });
  assert.equal(await page.locator('#workspace-feedback').textContent(), '');
  await navigate('workspace-local', 'settings');
  await page.locator('#connection-page').waitFor();
  results.push({ id: 'HOST-018', scenario: 'switch-failure-visible-and-retry-preserves-target', status: 'passed' });
  await page.locator('#open-settings').click();
  assert.equal(await page.locator('#relay-name').inputValue(), '测试电脑');
  await page.locator('#open-home').click();
  await page.clock.runFor(100);
  await page.locator('#open-settings').click();
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://changed.example.com');
  await page.locator('#relay-url').fill('');
  await page.locator('#save-relay').click();
  assert.equal(await page.evaluate(() => window.updateFixture.status.relay.state), 'disabled');
  await page.locator('[data-setting="appearance"]').click();
  await page.locator('#open-home').click();
  await page.clock.runFor(100);
  await page.locator('#link-phone').click();
  assert.equal(await page.locator('#settings-page').isVisible(), true);
  assert.equal(await page.locator('#relay-url').evaluate(el => document.activeElement === el), true);
  assert.equal(await page.evaluate(() => window.updateFixture.calls.includes('link_relay_desktop')), false);
  results.push({ id: 'HOST-010', scenario: 'connection-config-draft-failure-retry-normalization-disable', status: 'passed' });

  await page.locator('[data-setting="general"]').click();
  await page.evaluate(() => { window.updateFixture.failure = 'set_autostart'; });
  await page.locator('#launch-on-login').click();
  assert.equal(await page.locator('#launch-on-login').isChecked(), false);
  await page.locator('#launch-on-login').check();
  assert.equal(await page.locator('#launch-on-login').isChecked(), true);
  assert.equal(await page.evaluate(() => window.updateFixture.status.config.autoStart), false, '系统自启不修改服务自启');
  await page.evaluate(() => { window.updateFixture.hold = 'set_workspace_panel'; });
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'error', message: '合成需要重开状态', restartRequired: true }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#restart-reminder').isVisible(), false, '切回工作区时不在即将隐藏的页面上打开提醒');
  await page.evaluate(() => window.updateFixture.finish());
  await page.locator('#management').waitFor({ state: 'hidden' });
  await page.clock.runFor(2500);
  await page.locator('#restart-reminder').waitFor();
  assert.match(await page.locator('#reminder-copy').innerText(), /任务结束后/);
  await page.screenshot({ path: path.join(output, 'desktop-first-reminder.png') });
  await page.getByRole('button', { name: '知道了', exact: true }).click();
  assert.equal(await page.evaluate(() => ['settings-title', 'open-chat'].includes(document.activeElement.id)), true);
  await page.clock.runFor(5000);
  assert.equal(await page.locator('#restart-reminder').isVisible(), false);
  const reopened = await context.newPage();
  await reopened.clock.install();
  await reopened.goto(origin);
  await reopened.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'home' } })));
  await reopened.locator('#connection-page').waitFor();
  await reopened.evaluate(() => { window.updateFixture.status.sync = { state: 'error', message: '再次读取相同状态', restartRequired: true }; });
  await reopened.clock.runFor(2500);
  assert.equal(await reopened.locator('#restart-reminder').isVisible(), false, '重新打开也不重复自动提醒');
  await reopened.locator('#retry-sync').click();
  assert.equal(await reopened.locator('#restart-reminder').isVisible(), true, '仍可主动查看提醒');
  await reopened.keyboard.press('Escape');
  assert.equal(await reopened.evaluate(() => window.updateFixture.calls.includes('retry_sync')), false);
  await reopened.close();
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' }; });
  await page.clock.runFor(2500);
  results.push({ id: 'HOST-011', scenario: 'restart-reminder-once-after-confirmation-and-manual-reopen', status: 'passed' });
  await page.locator('#open-settings').click();
  await page.locator('[data-setting="appearance"]').click();
  await page.getByRole('radio', { name: '深色', exact: true }).check();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-desktop-theme')), 'dark');
  assert.deepEqual(await lastTheme(page), { theme: 'dark', caption: darkCaption });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-settings-dark.png') });
  const choiceBounds = await page.locator('.theme-choices').boundingBox();
  await page.getByRole('radio', { name: '多巴胺', exact: true }).check();
  assert.deepEqual(await page.locator('.theme-choices').boundingBox(), choiceBounds, '加深描边时保持设置控件尺寸和位置');
  assert.equal(await page.locator('#theme-current').innerText(), '当前：多巴胺');
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-desktop-theme')), 'dopamine');
  assert.deepEqual(await lastTheme(page), { theme: 'dopamine', caption: dopamineCaption });
  const themeCallCount = () => page.evaluate(() => window.updateFixture.calls.filter(command => command === 'set_workspace_theme').length);
  const beforeMediaChanges = await themeCallCount();
  await page.evaluate(() => {
    window.updateFixture.schemeChanges = 0;
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { window.updateFixture.schemeChanges++; });
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => window.updateFixture.schemeChanges === 1);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dopamine');
  assert.equal(await page.locator('#theme-preferences').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 251, 230)');
  assert.equal(await page.locator('[data-setting="appearance"]').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 183, 207)');
  await page.screenshot({ path: path.join(output, 'desktop-settings-dopamine.png') });
  const themedClient = await context.newPage();
  await themedClient.goto(origin);
  await themedClient.waitForFunction(() => window.updateFixture.requests.some(item => item.command === 'open_workspace'));
  assert.deepEqual(await themedClient.evaluate(() => window.updateFixture.requests.find(item => item.command === 'open_workspace').args), { target: 'local', theme: 'dopamine' });
  assert.equal(await themedClient.locator('html').getAttribute('data-theme'), 'dopamine');
  assert.deepEqual(await lastTheme(themedClient), { theme: 'dopamine', caption: dopamineCaption });
  await themedClient.close();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => window.updateFixture.schemeChanges === 2);
  assert.equal(await themeCallCount(), beforeMediaChanges, '固定主题不因系统深浅往返而重复同步工作区');
  await page.getByRole('radio', { name: '跟随系统', exact: true }).check();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-desktop-theme')), null);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.deepEqual(await lastTheme(page), { theme: 'system', caption: darkCaption });
  assert.equal(await themeCallCount(), beforeMediaChanges + 2, '切回跟随系统和系统变暗各同步一次');
  results.push({ id: 'HOST-035', scenario: 'fixed-theme-ignores-system-changes-until-following-system', status: 'passed' });
  await page.getByRole('radio', { name: '浅色', exact: true }).check();
  assert.equal(await page.locator('#theme-current').innerText(), '当前：浅色');
  assert.deepEqual(await lastTheme(page), { theme: 'light', caption: lightCaption });
  await page.emulateMedia({ forcedColors: 'active' });
  await page.waitForFunction(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme').args.caption === null);
  await page.emulateMedia({ forcedColors: 'none' });
  await page.waitForFunction(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme').args.caption !== null);
  assert.deepEqual(await lastTheme(page), { theme: 'light', caption: lightCaption });
  results.push({ id: 'UI-041', scenario: 'window-caption-follows-sidebar-and-respects-forced-colors', status: 'passed' });
  await page.getByRole('radio', { name: '浅色', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('radio', { name: '深色', exact: true }).isChecked(), true);
  await page.getByRole('radio', { name: '浅色', exact: true }).check();
  results.push({ id: 'HOST-010', scenario: 'startup-failure-reverts-theme-follows-user-choice', status: 'passed' });

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1000, height: 840 }, { width: 720, height: 580 }, { width: 402, height: 874 }, { width: 874, height: 402 }]) {
    await page.setViewportSize(viewport);
    assert.deepEqual(await page.locator('#management').boundingBox(), { x: 0, y: 0, ...viewport }, '设置应占满当前窗口，不能作为右侧分栏显示');
    for (const section of ['home', 'remote', 'general', 'appearance', 'updates']) {
      await page.locator('[data-setting="' + section + '"]').click();
      assert.equal(await page.locator('.settings-panel:visible').count(), 1);
      assert.equal(await page.locator(section === 'home' ? '#connection-page' : '#settings-' + section).isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    await page.locator('[data-setting="appearance"]').click();
    await page.screenshot({ path: path.join(output, `desktop-appearance-${viewport.width}x${viewport.height}.png`) });
    await page.locator('[data-setting="remote"]').click();
    await page.locator('#relay-url').scrollIntoViewIfNeeded();
    assert.equal(await page.locator('#settings-page').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator('#save-relay').scrollIntoViewIfNeeded();
    assert.equal(await page.locator('#save-relay').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 44 && rect.height >= 44 && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
    }), true);
    await page.clock.runFor(300);
    await page.screenshot({ path: path.join(output, `desktop-settings-${viewport.width}x${viewport.height}.png`) });
  }
  results.push({ id: 'UI-007', scenario: 'desktop-settings-six-viewports-categories-and-no-clipped-actions', status: 'passed' });
  await page.locator('[data-setting="updates"]').click();
  await page.setViewportSize({ width: 402, height: 700 });
  const currentVisible = () => page.waitForFunction(() => {
    const nav = document.querySelector('.settings-navigation');
    const current = nav.querySelector('[aria-current]').getBoundingClientRect();
    const bounds = nav.getBoundingClientRect();
    return current.left >= bounds.left && current.right <= bounds.right;
  }, null, { polling: 50 });
  await currentVisible();
  await page.locator('.settings-navigation[data-orientation="horizontal"]').waitFor();
  await categories.locator('[data-setting="updates"]').focus();
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => document.activeElement?.dataset.setting === 'appearance');
  await page.keyboard.press('Enter');
  await page.locator('#settings-appearance').waitFor();
  await currentVisible();
  results.push({ id: 'UI-037', scenario: 'settings-keyboard-direction-and-cancel', status: 'passed' });
  await page.locator('#open-home').evaluate(button => button.click());
  await currentVisible();
  await page.setViewportSize({ width: 1000, height: 840 });
  await page.locator('#open-home').click();
  assert.equal(await page.locator('#open-home').getAttribute('aria-current'), 'page');
  await page.evaluate(() => {
    window.updateFixture.status.service = { running: false, error: null };
    window.updateFixture.status.sync = { state: 'stopped', message: '启动连接服务后，将连接官方 Codex。' };
    window.updateFixture.failure = 'start_service';
  });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#service-issue').isVisible(), true);
  assert.equal(await page.locator('#service-state').innerText(), '已停止');
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  const startService = page.locator('#toggle-service');
  const startServiceCount = () => page.evaluate(() => window.updateFixture.calls.filter(command => command === 'start_service').length);
  await startService.focus();
  await checkHeldRelayEnter(startService);
  assert.equal(await startServiceCount(), 1, '启动失败回焦后按住 Enter 不重复启动服务');
  assert.equal(await page.locator('#service-issue #notice').innerText(), '合成服务启动失败');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'toggle-service');
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#service-state').innerText(), '启动失败');
  assert.equal(await page.locator('#service-error').innerText(), '合成服务启动失败');
  assert.equal(await page.locator('#service-issue .error-text:visible').count(), 1, '轮询返回同一错误时只展示一次');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'toggle-service');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#service-issue').isVisible(), false);
  assert.equal(await page.locator('#connection-summary').innerText(), '正在连接…');
  assert.equal(await page.locator('#connection-dot.connected').count(), 0);
  assert.equal(await page.locator('#retry-sync').isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'connection-summary');
  assert.equal(await startServiceCount(), 2, '松开 Enter 后再按可重新启动服务');
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#connection-dot.connected').count(), 1);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'connection-summary');
  results.push({ id: 'HOST-037', scenario: 'service-retry-keeps-focus-until-connecting-and-connected', status: 'passed' });
  assert.deepEqual(await page.evaluate(() => window.updateFixture.calls.filter(command => ['pairing', 'rotate_key', 'diagnostics', 'save_config', 'set_desktop_launch', 'stop_service'].includes(command))), []);
  results.push({ id: 'HOST-010', scenario: 'service-recovery-without-removed-configuration-commands', status: 'passed' });
  await page.locator('#open-settings').click();
  await page.locator('#relay-url').fill('https://mobile.example.com');
  await page.locator('#save-relay').click();
  assert.equal(await page.evaluate(() => Object.hasOwn(window.updateFixture.requests.filter(r => r.command === 'configure_relay').at(-1).args, 'token')), false);
  await page.locator('#relay-url').fill('https://draft.example.com/');
  await page.locator('#relay-name').fill('  未保存名称  ');
  await page.locator('#open-home').click();
  await page.locator('#link-phone').click();
  assert.equal(await page.locator('#relay-invite').isVisible(), true);
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://draft.example.com/');
  assert.equal(await page.locator('#relay-name').inputValue(), '  未保存名称  ');
  assert.equal(await page.locator('#relay-qr').evaluate(el => el.width), 240);
  await page.locator('#copy-relay').click();
  assert.equal(await page.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-1');
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(command => command === 'link_relay_desktop').length), 1);
  await page.clock.runFor(65_000);
  await page.locator('#relay-invite').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#relay-invite').isVisible(), false);
  assert.equal(await page.locator('#copy-relay').isVisible(), false);
  assert.match(await page.locator('#invite-result').innerText(), /二维码已过期/);
  assert.deepEqual(await page.evaluate(() => window.updateFixture.calls.filter(command => ['pairing', 'rotate_key', 'diagnostics'].includes(command))), []);
  results.push({ id: 'HOST-011', scenario: 'cloud-qr-copy-and-expiry-survive-removing-lan-tools', status: 'passed' });
  await page.locator('#link-phone').click();
  await page.evaluate(() => {
    const relay = window.updateFixture.status.relay;
    relay.phones = [{ id: 'synthetic-phone', name: '测试手机', pairedAt: Date.now() }];
    relay.linkExpiresAt = null;
    relay.state = 'online';
  });
  await page.clock.runFor(2500);
  assert.match(await page.locator('#invite-result').innerText(), /配对成功/);
  assert.equal(await page.locator('#connection-issues').isVisible(), false);
  assert.equal(await page.locator('#connection-summary').innerText(), '本机已连接');
  await page.screenshot({ path: path.join(output, 'desktop-connected-home.png') });
  await page.getByRole('button', { name: '撤销 测试手机', exact: true }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.locator('#relay-phones .phone-row').count(), 1);
  await page.getByRole('button', { name: '撤销 测试手机', exact: true }).click();
  await page.evaluate(() => { window.updateFixture.failure = 'revoke_relay_phone'; });
  await page.getByRole('button', { name: '确认撤销 测试手机', exact: true }).click();
  assert.equal(await page.locator('#relay-phones .phone-row').count(), 1);
  await page.getByRole('button', { name: '确认撤销 测试手机', exact: true }).click();
  assert.equal(await page.locator('#relay-no-phones').isVisible(), true);
  for (const viewport of [{ width: 1000, height: 840 }, { width: 720, height: 580 }, { width: 402, height: 874 }, { width: 874, height: 402 }]) {
    await page.setViewportSize(viewport);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(output, `desktop-home-${viewport.width}x${viewport.height}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1000, height: 840 });
  results.push({ id: 'HOST-012', scenario: 'pairing-completion-revoke-cancel-failure-retry-and-home-viewports', status: 'passed' });
  await page.locator('#open-settings').click();
  await page.locator('[data-setting="updates"]').click();
  const check = page.locator('#check-update');
  assert.equal(await page.locator('#update-settings, #token-form, #token-help').count(), 0);
  assert.doesNotMatch(await page.locator('#settings-page').innerText(), /GitHub token|更新来源/);
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-public-update.png') });
  results.push({ id: 'UPDATE-011', scenario: 'public-update-without-source-or-token-settings', status: 'passed' });
  await check.click();
  await page.locator('[data-setting="remote"]').click();
  await page.locator('[data-setting="updates"]').click();
  assert.equal(await check.isDisabled(), true);
  await check.evaluate(element => element.click());
  for (const [stage, message] of [
    ['downloading', '正在下载安装包 · 1.0 / 2.0 MB'],
    ['verifying', '正在校验安装包'],
    ['extracting', '正在解压并检查运行文件'],
  ]) {
    await page.evaluate(({ stage, message }) => {
      window.updateFixture.status.update = { phase: 'checking', stage, message, downloadedBytes: 1048576, totalBytes: 2097152 };
    }, { stage, message });
    await page.clock.runFor(2500);
    await page.waitForFunction(message => document.querySelector('#update-status').textContent === message, message);
    assert.equal(await page.getByText(message, { exact: true }).count(), 1);
    assert.equal(await check.isDisabled(), true);
    assert.equal(await page.locator('#apply-update').isVisible(), false);
  }
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'check_update').length), 1);
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-update-extracting.png') });
  results.push({ id: 'UPDATE-002', scenario: 'manual-check-polls-while-busy', status: 'passed' });

  const panelsBeforeReminder = await panels();
  await page.locator('[data-setting="updates"]').focus();
  await page.evaluate(() => {
    localStorage.removeItem('codex-mobile-desktop-restart-notice');
    window.updateFixture.status.sync = { state: 'error', message: '合成重开提示', restartRequired: true };
  });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#restart-reminder').isVisible(), false, '检查期间等待操作完成');
  await page.evaluate(() => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'ready', version: '0.3.29', message: '更新已下载并通过校验。' };
    fixture.resolve(structuredClone(fixture.status));
  });
  await page.locator('#restart-reminder').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#restart-reminder').waitFor({ state: 'hidden' });
  assert.deepEqual(await panels(), panelsBeforeReminder, '首次提醒不能重开设置或退出工作区');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), 'updates');
  assert.equal(await page.locator('#update-status').innerText(), '更新已下载并通过校验。');
  await page.locator('#apply-update').waitFor({ state: 'visible' });
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#apply-update').innerText(), '安装 v0.3.29 并重启');
  assert.equal(await page.getByText('更新已下载并通过校验。', { exact: true }).count(), 1);
  results.push({ id: 'UPDATE-004', scenario: 'only-ready-exposes-install', status: 'passed' });

  await check.focus();
  try {
    await page.keyboard.down('Enter');
    await page.evaluate(() => {
      const fixture = window.updateFixture;
      fixture.status.update = { phase: 'error', message: '合成安装包校验失败' };
      fixture.reject({ message: '合成安装包校验失败' });
    });
    assert.equal(await page.locator('#update-status').innerText(), '合成安装包校验失败', '检查失败立即撤下旧安装入口，无需等下一轮刷新');
    assert.equal(await page.locator('#apply-update').isVisible(), false);
    await check.and(page.locator(':enabled:focus')).waitFor();
    await page.keyboard.down('Enter');
    assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'check_update').length), 2,
      '检查失败后按住 Enter 不会在按钮回焦时再发起检查');
  } finally { await page.keyboard.up('Enter'); }
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#restart-reminder').isVisible(), false);
  await page.waitForFunction(() => document.querySelector('#update-status').textContent === '合成安装包校验失败');
  assert.equal(await page.getByText('合成安装包校验失败', { exact: true }).count(), 1);
  assert.equal(await check.innerText(), '重试更新');
  await page.screenshot({ path: path.join(output, 'desktop-update-retry.png') });
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#apply-update').isVisible(), false);
  await check.press('Enter');
  await page.evaluate(() => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'current', message: '当前已是最新正式版本。' };
    fixture.resolve(structuredClone(fixture.status));
  });
  await page.waitForFunction(() => document.querySelector('#check-update').disabled === false);
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'check_update').length), 3);
  assert.equal(await page.locator('#update-status').innerText(), '当前已是最新正式版本。');
  assert.equal(await check.innerText(), '检查更新');
  results.push({ id: 'UPDATE-003', scenario: 'failure-releases-check-and-can-retry', status: 'passed' });
  await page.evaluate(() => { window.updateFixture.status.updateSettings.mode = 'paused'; window.updateFixture.status.update.message = ''; });
  await page.clock.runFor(2500);
  await page.waitForFunction(() => document.querySelector('#update-status').textContent === '自动升级已暂停，可手动检查更新。');
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#update-status').innerText(), '自动升级已暂停，可手动检查更新。');
  assert.equal(await page.locator('#settings-updates #notice').isVisible(), false, '状态已变化时不保留旧检查结果');
  await page.evaluate(() => { window.updateFixture.status.updateSettings.mode = 'source'; });
  await page.clock.runFor(2500);
  await page.waitForFunction(() => document.querySelector('#check-update').disabled === true);
  assert.equal(await check.isDisabled(), true);
  results.push({ id: 'UPDATE-003', scenario: 'paused-check-remains-available-source-check-disabled', status: 'passed' });

  const failedAutostart = await context.newPage();
  failedAutostart.on('pageerror', error => errors.push(error.message));
  await failedAutostart.clock.install();
  await failedAutostart.goto(origin + '/?autostart-failure');
  await failedAutostart.waitForFunction(() => window.updateFixture.requests.some(item => item.command === 'open_workspace') && window.updateFixture.calls.filter(value => value === 'get_autostart').length === 1);
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'get_autostart').length), 1);
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'open_workspace').length), 1, '首次自启读取失败不能阻塞本机工作区');
  await failedAutostart.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
  await failedAutostart.locator('#connection-page').waitFor();
  await failedAutostart.locator('[data-setting="general"]').click();
  await failedAutostart.locator('#retry-autostart').waitFor();
  assert.match(await failedAutostart.locator('#startup-hint').innerText(), /合成自启状态读取失败/);
  assert.equal(await failedAutostart.locator('#launch-on-login').isDisabled(), true, '未确认自启状态前开关保持禁用');
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'set_autostart').length), 0, '首次读取失败前不能写入自启配置');
  await failedAutostart.evaluate(() => { window.updateFixture.hold = 'get_autostart'; });
  await failedAutostart.locator('#retry-autostart').click();
  await failedAutostart.waitForFunction(() => document.querySelector('#retry-autostart').disabled && window.updateFixture.calls.filter(value => value === 'get_autostart').length === 2);
  assert.equal(await failedAutostart.locator('#retry-autostart').isVisible(), true, '读取期间保留重试入口并仅禁用当前请求');
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'get_autostart').length), 2, '重试期间不重复发起自启读取');
  await failedAutostart.evaluate(() => window.updateFixture.finish());
  await failedAutostart.locator('#launch-on-login:enabled').waitFor();
  assert.equal(await failedAutostart.evaluate(() => document.activeElement?.id), 'launch-on-login', '读取成功后焦点回到自启开关');
  assert.equal(await failedAutostart.locator('#startup-hint').isVisible(), false);
  assert.equal(await failedAutostart.locator('#retry-autostart').isVisible(), false);
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'open_workspace').length), 1);
  await failedAutostart.locator('#launch-on-login').check();
  assert.equal(await failedAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'set_autostart').length), 1);
  await failedAutostart.close();
  results.push({ id: 'HOST-021', scenario: 'autostart-read-failure-explicit-retry-keeps-workspace-unblocked', status: 'passed' });

  const retryAutostart = await context.newPage();
  retryAutostart.on('pageerror', error => errors.push(error.message));
  await retryAutostart.clock.install();
  await retryAutostart.goto(origin + '/?autostart-failure');
  await retryAutostart.waitForFunction(() => window.updateFixture.requests.some(item => item.command === 'open_workspace') && window.updateFixture.calls.filter(value => value === 'get_autostart').length === 1);
  await retryAutostart.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
  await retryAutostart.locator('#connection-page').waitFor();
  await retryAutostart.locator('[data-setting="general"]').click();
  await retryAutostart.locator('#retry-autostart').waitFor();
  await retryAutostart.evaluate(() => { window.updateFixture.failure = 'get_autostart'; });
  await retryAutostart.locator('#retry-autostart').focus();
  await retryAutostart.keyboard.press('Enter');
  await retryAutostart.waitForFunction(() => window.updateFixture.calls.filter(value => value === 'get_autostart').length === 2 && !document.querySelector('#retry-autostart').disabled);
  assert.match(await retryAutostart.locator('#startup-hint').innerText(), /合成自启状态读取失败/);
  assert.equal(await retryAutostart.locator('#retry-autostart').isVisible(), true, '再次读取失败后原重试入口仍可操作');
  assert.equal(await retryAutostart.evaluate(() => document.activeElement?.id), 'retry-autostart', '再次失败且用户未移焦时回到重试入口');
  await retryAutostart.evaluate(() => { window.updateFixture.failure = 'get_autostart'; });
  try {
    await retryAutostart.keyboard.down('Enter');
    await retryAutostart.waitForFunction(() => window.updateFixture.calls.filter(value => value === 'get_autostart').length === 3 && !document.querySelector('#retry-autostart').disabled);
    assert.equal(await retryAutostart.evaluate(() => document.activeElement?.id), 'retry-autostart', '重试读取失败后焦点仍回到重试入口');
    await retryAutostart.keyboard.down('Enter');
    assert.equal(await retryAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'get_autostart').length), 3, '按住 Enter 不重复读取自启状态');
    assert.equal(await retryAutostart.evaluate(() => window.updateFixture.calls.filter(value => value === 'set_autostart').length), 0, '读取失败期间不触发自启写入');
  } finally { await retryAutostart.keyboard.up('Enter'); }
  await retryAutostart.evaluate(() => { window.updateFixture.hold = 'get_autostart'; });
  await retryAutostart.keyboard.press('Enter');
  await retryAutostart.waitForFunction(() => document.querySelector('#retry-autostart').disabled && window.updateFixture.calls.filter(value => value === 'get_autostart').length === 4);
  await retryAutostart.locator('[data-setting="appearance"]').click();
  assert.equal(await retryAutostart.evaluate(() => document.activeElement?.dataset.setting), 'appearance', '切换分类后焦点归属新分类');
  await retryAutostart.evaluate(() => window.updateFixture.finish());
  await retryAutostart.waitForFunction(() => document.querySelector('#startup-hint').hidden && !document.querySelector('#launch-on-login').disabled);
  assert.equal(await retryAutostart.evaluate(() => document.activeElement?.dataset.setting), 'appearance', '迟到的自启结果不能抢走新分类焦点');
  await retryAutostart.close();
  results.push({ id: 'HOST-022', scenario: 'autostart-keyboard-retry-failure-and-category-focus-isolated', status: 'passed' });

  const failedStartup = await context.newPage();
  failedStartup.on('pageerror', error => errors.push(error.message));
  await failedStartup.clock.install();
  await failedStartup.goto(origin + '/?status-failure');
  await failedStartup.locator('#connection-page').waitFor();
  assert.match(await failedStartup.locator('#connect-description').innerText(), /合成状态读取失败/);
  assert.equal(await failedStartup.evaluate(() => window.updateFixture.calls.includes('open_workspace')), false);
  assert.equal(await failedStartup.locator('#open-chat').isEnabled(), true);
  assert.equal(await failedStartup.evaluate(() => document.activeElement.id), 'settings-title');
  await failedStartup.locator('#open-settings').click();
  await failedStartup.locator('#relay-name').fill('先填的草稿');
  assert.equal(await failedStartup.locator('#save-relay').isDisabled(), true);
  await failedStartup.evaluate(() => {
    Object.assign(window.updateFixture.status.relay, { url: 'https://stored.example.com', name: '已存名称', state: 'unlinked' });
  });
  await failedStartup.clock.runFor(2500);
  assert.equal(await failedStartup.locator('#relay-name').inputValue(), '先填的草稿');
  assert.equal(await failedStartup.locator('#relay-url').inputValue(), 'https://stored.example.com');
  assert.equal(await failedStartup.locator('#save-relay').isEnabled(), true);
  await failedStartup.locator('#open-chat').click();
  await failedStartup.locator('#management').waitFor({ state: 'hidden' });
  assert.equal(await failedStartup.evaluate(() => window.updateFixture.requests.filter(item => item.command === 'open_workspace').at(-1).args.target), 'local');
  await failedStartup.close();
  results.push({ id: 'HOST-020', scenario: 'initial-status-failure-shows-settings-and-allows-recovery', status: 'passed' });

  // 冻结时钟会影响同一上下文内的全部页面，单独隔离设置的计时断言。
  const settingsContext = await desktopContext();
  const settings = await settingsContext.newPage();
  settings.on('pageerror', error => errors.push(error.message));
  await settings.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await settings.goto(origin);
  await settings.waitForFunction(() => window.updateFixture.calls.includes('open_workspace'));
  await settings.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
  const statusCount = () => settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'status').length);
  const openSettings = async () => {
    await settings.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
    await settings.locator('#connection-page').waitFor();
  };
  const setSettingsHidden = hidden => settings.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await openSettings();
  assert.equal(await statusCount(), 2, '启动和首次打开设置各读取一次');
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-url').fill('https://mobile.example.com');
  await settings.locator('#save-relay').click();
  await settings.locator('#relay-name').fill('尚未保存的名称');
  for (const { closeInBackground, lateFailure } of [
    { closeInBackground: false, lateFailure: false },
    { closeInBackground: false, lateFailure: true },
    { closeInBackground: true, lateFailure: false },
    { closeInBackground: true, lateFailure: true },
  ]) {
    const before = await statusCount();
    await settings.evaluate(lateFailure => {
      const fixture = window.updateFixture;
      fixture.hold = 'status';
      fixture.status.sync = { state: 'error', message: '旧的重开提醒', restartRequired: true };
      if (lateFailure) fixture.failure = 'status';
    }, lateFailure);
    await settings.clock.runFor(5000);
    assert.equal(await statusCount(), before + 1, '状态读取在途时不再轮询');
    if (closeInBackground) await setSettingsHidden(true);
    await settings.keyboard.press('Escape');
    await settings.locator('#management').waitFor({ state: 'hidden' });
    if (closeInBackground) {
      await settings.clock.runFor(5000);
      assert.equal(await statusCount(), before + 1, '后台关闭设置不再发起轮询');
      await setSettingsHidden(false);
      assert.equal(await statusCount(), before + 1, '后台关闭设置后恢复已连接的工作区，不立即读取设置状态');
    }
    await settings.clock.runFor(5000);
    assert.equal(await statusCount(), before + 1, '已连接时返回聊天停止设置轮询');
    await settings.evaluate(lateFailure => {
      window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' };
      if (!lateFailure) window.updateFixture.failure = 'status';
    }, lateFailure);
    await openSettings();
    assert.equal(await statusCount(), before + 2, '重开立即核对一次，不等旧请求');
    const summary = settings.locator('#connection-summary');
    const expected = lateFailure ? '本机已连接' : '无法读取桌面状态';
    assert.equal(await summary.innerText(), expected);
    assert.equal(await settings.locator('#connection-dot.connected').count(), lateFailure ? 1 : 0);
    if (!lateFailure) assert.match(await settings.locator('#connect-description').innerText(), /合成状态读取失败/);
    await settings.locator('[data-setting="appearance"]').click();
    await settings.clock.runFor(1000);
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await summary.textContent(), expected, '旧状态和旧错误都不能覆盖重开结果');
    assert.equal(await settings.locator('#restart-reminder').isVisible(), false, '旧状态不能在重开后弹出提醒');
    assert.equal(await settings.locator('[data-setting="appearance"]:focus[aria-current="page"]').count(), 1);
    await settings.clock.runFor(1499);
    assert.equal(await statusCount(), before + 2);
    await settings.clock.runFor(1);
    assert.equal(await statusCount(), before + 3, '从新请求结束计时，旧响应不得重排下一轮');
    assert.equal(await summary.textContent(), '本机已连接');
    assert.equal(await settings.locator('#connection-dot.connected').count(), 1);
    assert.equal(await settings.locator('[data-setting="appearance"]:focus[aria-current="page"]').count(), 1, '轮询恢复不抢分类焦点');
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), before + 4, '重开后只有一条轮询链');
    await settings.locator('#open-settings').click();
    assert.equal(await settings.locator('#relay-name').inputValue(), '尚未保存的名称');
    assert.equal(await settings.locator('#relay-form #relay-notice').innerText(), '云连接已保存。');
  }
  results.push({ id: 'HOST-023', scenario: 'settings-reopen-ignores-late-status-and-keeps-one-poll', status: 'passed' });

  const usageCount = () => settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'read_usage').length);
  await settings.setViewportSize({ width: 320, height: 640 });
  await settings.locator('.settings-navigation[data-orientation="horizontal"]').waitFor();
  await settings.locator('#open-usage').click();
  await settings.locator('#usage-page [aria-label="用量概览"]').waitFor();
  await settings.locator('#usage-page .usage-total-focus dd').getByText('0', { exact: true }).waitFor();
  assert.equal(await usageCount(), 1);
  const beforeResize = await statusCount();
  const checkUsageFocus = async key => {
    const focused = settings.locator(`.settings-navigation [data-setting="${key}"]:focus`);
    await focused.waitFor();
    assert.equal(await focused.evaluate(button => {
      const bounds = button.closest('.settings-navigation').getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    }), true, '缩放后键盘焦点所在分类必须完整可见');
    assert.equal(await settings.locator('#open-usage').getAttribute('aria-current'), 'page');
    assert.equal(await settings.locator('#usage-page').isVisible(), true);
    assert.equal(await usageCount(), 1, '移动焦点或缩放不重新加载本机用量');
    assert.equal(await statusCount(), beforeResize, '缩放不触发额外的宿主状态读取');
  };
  for (const key of ['remote', 'general', 'appearance']) {
    await settings.keyboard.press('ArrowRight');
    await checkUsageFocus(key);
  }
  await settings.setViewportSize({ width: 874, height: 288 });
  await settings.locator('.settings-navigation[data-orientation="vertical"]').waitFor();
  await checkUsageFocus('appearance');
  await settings.keyboard.press('ArrowUp');
  await checkUsageFocus('general');
  await settings.setViewportSize({ width: 320, height: 640 });
  await settings.locator('.settings-navigation[data-orientation="horizontal"]').waitFor();
  await checkUsageFocus('general');
  await settings.keyboard.press('ArrowRight');
  await checkUsageFocus('appearance');
  await settings.keyboard.press('Enter');
  await settings.locator('#settings-appearance').waitFor();
  assert.equal(await settings.locator('#usage-page').isVisible(), false);
  await settings.clock.runFor(10_000);
  assert.equal(await usageCount(), 1, '离开本机用量后停止该分类的轮询');
  results.push({ id: 'HOST-024', scenario: 'settings-resize-keeps-usage-active-and-keyboard-position', status: 'passed' });

  await settings.locator('#open-chat').click();
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await settings.setViewportSize({ width: 874, height: 700 });
  const beforeTitleOpen = await statusCount();
  await openSettings();
  // 上次关闭时仍是横排。等 ResizeObserver 确认宽窗布局，再缩回同一窄窗尺寸。
  await settings.locator('.settings-navigation[data-orientation="vertical"]').waitFor();
  await settings.waitForFunction(() => document.activeElement?.id === 'settings-title');
  assert.equal(await statusCount(), beforeTitleOpen + 1, '宽窗首次打开设置只读取一次宿主状态');
  const settingsContent = settings.locator('.settings-content');
  const titleResizeScroll = await settingsContent.evaluate(panel => {
    panel.scrollTop = Math.max(0, Math.min(24, panel.scrollHeight - panel.clientHeight));
    return panel.scrollTop;
  });
  const beforeTitleResize = await statusCount();
  await settings.setViewportSize({ width: 320, height: 640 });
  await settings.locator('.settings-navigation[data-orientation="horizontal"]').waitFor();
  await settings.waitForFunction(() => document.activeElement?.id === 'open-chat');
  assert.equal(await settingsContent.evaluate(panel => panel.scrollTop), titleResizeScroll, '标题隐藏时正文阅读位置保持不变');
  assert.equal(await statusCount(), beforeTitleResize, '宽窄切换不重复读取宿主状态');
  await settings.setViewportSize({ width: 874, height: 700 });
  await settings.locator('.settings-navigation[data-orientation="vertical"]').waitFor();
  assert.equal(await settings.evaluate(() => document.activeElement?.id), 'open-chat', '恢复宽窗保留窄窗的键盘位置');
  assert.equal(await settingsContent.evaluate(panel => panel.scrollTop), titleResizeScroll, '恢复宽窗不重置正文阅读位置');
  assert.equal(await statusCount(), beforeTitleResize, '恢复宽窗不增加宿主状态读取');
  results.push({ id: 'HOST-066', scenario: 'settings-title-focus-resize-preserves-visible-focus-scroll-and-status-reads', status: 'passed' });

  await settings.setViewportSize({ width: 320, height: 640 });
  await settings.locator('#open-home').click();
  await settings.locator('#link-phone').click();
  await settings.locator('#copy-relay:enabled').waitFor();
  await settings.locator('#copy-relay').focus();
  const beforeBackground = await statusCount();
  await setSettingsHidden(true);
  await settings.clock.runFor(65_000);
  assert.equal(await statusCount(), beforeBackground, '设置退到后台时停止轮询');
  await settings.evaluate(() => {
    window.updateFixture.hold = 'status';
    window.updateFixture.failure = 'status';
  });
  await setSettingsHidden(false);
  assert.equal(await statusCount(), beforeBackground + 1);
  assert.equal(await settings.locator('#relay-invite').isVisible(), false, '恢复读取尚未结束也应撤下过期二维码');
  assert.equal(await settings.locator('#copy-relay').isVisible(), false);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
  assert.match(await settings.locator('#invite-result').innerText(), /二维码已过期/);
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), beforeBackground + 1, '恢复读取在途时不重入');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.locator('#connection-summary').innerText(), '无法读取桌面状态');
  assert.equal(await settings.locator('#relay-invite').isVisible(), false);
  assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), '');
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), beforeBackground + 2);
  assert.equal(await settings.locator('#connection-summary').innerText(), '本机已连接');
  assert.equal(await settings.locator('#copy-relay').isVisible(), false);
  assert.equal(await settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'link_relay_desktop').length), 1);
  results.push({ id: 'HOST-025', scenario: 'settings-resume-expired-invite-before-failed-status', status: 'passed' });

  const beforeErrors = await statusCount();
  const longStatusError = '合成状态读取失败：' + 'x'.repeat(1024);
  await settings.locator('#open-home').focus();
  await settings.evaluate(message => {
    window.updateFixture.statusError = message;
    window.updateFixture.failure = 'status';
  }, longStatusError);
  await settings.clock.runFor(2500);
  assert.equal(await settings.locator('#connect-description').textContent(), longStatusError);
  const content = settings.locator('.settings-content');
  assert.equal(await content.evaluate(panel => panel.scrollWidth <= panel.clientWidth), true, '连续错误文本在窄屏换行');
  await content.evaluate(panel => { panel.scrollTop = 80; });
  await settings.evaluate(() => { window.updateFixture.failure = 'status'; });
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), beforeErrors + 2);
  assert.equal(await content.evaluate(panel => panel.scrollTop), 80, '相同错误不重置阅读位置');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-home');
  await settings.keyboard.press('Escape');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), beforeErrors + 2, '读取失败后也能返回聊天并停表');
  await openSettings();
  assert.equal(await statusCount(), beforeErrors + 3);
  assert.equal(await settings.locator('#connection-summary').innerText(), '本机已连接');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-chat', '窄屏重开聚焦返回聊天');
  results.push({ id: 'HOST-026', scenario: 'settings-narrow-repeated-status-errors-preserve-scroll-and-return', status: 'passed' });

  const startupSwitch = settings.locator('#launch-on-login');
  const startupHint = settings.locator('#startup-hint');
  const general = settings.locator('[data-setting="general"]');
  const startupCalls = () => settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'get_autostart' || item.command === 'set_autostart')
    .map(item => item.command === 'get_autostart' ? 'read' : item.args.enabled));
  const startFailedWrite = async () => {
    await settings.evaluate(() => {
      window.updateFixture.hold = 'set_autostart';
      window.updateFixture.failure = 'set_autostart';
    });
    await startupSwitch.focus();
    await settings.keyboard.press('Space');
    assert.equal(await startupSwitch.isDisabled(), true);
    assert.equal(await startupSwitch.getAttribute('aria-busy'), 'true');
    assert.equal(await startupHint.getAttribute('role'), null);
  };
  await general.click();
  const beforeWrite = await statusCount();
  await startFailedWrite();
  await settings.keyboard.press('Space');
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), beforeWrite + 1, '自启写入不暂停宿主状态轮询');
  assert.equal(await startupSwitch.isChecked(), true, '轮询不能回滚正在写入的开关');
  assert.deepEqual(await startupCalls(), ['read', true]);
  await settings.locator('[data-setting="appearance"]').click();
  await settings.evaluate(() => { window.updateFixture.failure = 'set_workspace_theme'; });
  const darkTheme = settings.locator('input[name="theme"][value="dark"]');
  await darkTheme.focus();
  await settings.keyboard.press('Space');
  const themeError = settings.locator('#theme-error');
  await themeError.waitFor();
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await darkTheme.evaluate(input => input === document.activeElement), true);
  assert.equal(await themeError.innerText(), '合成外观同步失败');
  await general.click();
  assert.equal(await startupSwitch.isChecked(), false);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.equal(await startupSwitch.getAttribute('aria-busy'), null);
  assert.equal(await startupHint.getAttribute('role'), 'alert');
  assert.match(await startupHint.innerText(), /合成保存失败.*当前已关闭/);
  assert.deepEqual(await startupCalls(), ['read', true, 'read']);
  results.push({ id: 'HOST-027', scenario: 'autostart-pending-write-keeps-poll-and-theme-error-separate', status: 'passed' });

  await startFailedWrite();
  await settings.keyboard.press('Escape');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await openSettings();
  // 模拟系统写入已成功，宿主命令最后一次查询却失败。
  await settings.evaluate(() => {
    window.updateFixture.startup = true;
    window.updateFixture.finish();
  });
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-chat');
  assert.equal(await settings.locator('#open-home').getAttribute('aria-current'), 'page');
  await general.click();
  assert.equal(await startupSwitch.isChecked(), true, '写入报错后以单独读回的系统值为准');
  assert.match(await startupHint.innerText(), /合成保存失败.*当前已开启/);
  assert.deepEqual(await startupCalls(), ['read', true, 'read', true, 'read']);
  results.push({ id: 'HOST-028', scenario: 'autostart-reopen-reconciles-write-without-moving-focus', status: 'passed' });

  await startFailedWrite();
  await settings.evaluate(() => {
    window.updateFixture.failure = 'get_autostart';
    window.updateFixture.finish();
  });
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupSwitch.isDisabled(), true);
  assert.match(await startupHint.innerText(), /合成保存失败.*合成自启状态读取失败/);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'retry-autostart');
  await settings.keyboard.press('Enter');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'launch-on-login');
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupHint.isVisible(), false);
  const afterReadRetry = await startupCalls();
  assert.deepEqual(afterReadRetry, ['read', true, 'read', true, 'read', false, 'read', 'read'], '重试只读，不补发写入');
  await settings.evaluate(() => {
    window.updateFixture.failure = 'set_autostart';
    window.updateFixture.hold = 'get_autostart';
  });
  await settings.keyboard.press('Space');
  assert.match(await startupHint.innerText(), /正在核对/);
  assert.equal(await startupSwitch.isDisabled(), true);
  assert.equal(await startupSwitch.isChecked(), true, '核对期间保留上一次确认值');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'launch-on-login');
  assert.match(await startupHint.innerText(), /合成保存失败.*当前已开启/);
  await settings.keyboard.press('Space');
  assert.equal(await startupSwitch.isChecked(), false);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'launch-on-login');
  assert.equal(await startupHint.isVisible(), false);
  assert.deepEqual(await startupCalls(), [...afterReadRetry, false, 'read', false], '核对完成后按空格才再次写入');
  await settings.locator('[data-setting="appearance"]').click();
  assert.equal(await themeError.innerText(), '合成外观同步失败');
  results.push({ id: 'HOST-029', scenario: 'autostart-failed-confirmation-keyboard-read-then-write', status: 'passed' });

  const beforeSuccess = await startupCalls();
  const beforePollFailure = await statusCount();
  await general.click();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'set_autostart';
    window.updateFixture.statusError = '合成轮询失败';
    window.updateFixture.failure = 'status';
  });
  await startupSwitch.focus();
  await settings.keyboard.press('Space');
  await settings.locator('#open-home').click();
  await settings.clock.runFor(2500);
  assert.equal(await settings.locator('#connect-description').innerText(), '合成轮询失败');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.locator('#connect-description').innerText(), '合成轮询失败', '自启写入成功不能清除宿主轮询错误');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-home');
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), beforePollFailure + 2);
  assert.equal(await settings.locator('#connection-summary').innerText(), '本机已连接');
  await general.click();
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.equal(await startupHint.isVisible(), false);
  assert.deepEqual(await startupCalls(), [...beforeSuccess, true], '成功写入不额外读取或重写');
  results.push({ id: 'HOST-030', scenario: 'autostart-success-preserves-host-error-until-recovery', status: 'passed' });

  const retryStartup = settings.locator('#retry-autostart');
  const connectionError = settings.locator('#connect-description.error-text');
  const startWithReadFailures = async () => {
    await settings.goto(origin + '/?status-failure&autostart-failure');
    await connectionError.waitFor();
    assert.equal(await connectionError.innerText(), '合成状态读取失败');
    assert.match(await settings.locator('#connection-summary').innerText(), /自动重试/);
    assert.equal(await statusCount(), 1);
    assert.deepEqual(await startupCalls(), ['read']);
    assert.equal(await settings.locator('#save-relay').isDisabled(), true);
    assert.equal(await settings.locator('#open-chat').isEnabled(), true);
    await general.click();
    assert.match(await startupHint.innerText(), /合成自启状态读取失败/);
    assert.equal(await startupSwitch.isDisabled(), true);
    await settings.evaluate(() => { window.updateFixture.startup = true; });
    await retryStartup.focus();
  };
  await settings.setViewportSize({ width: 1120, height: 820 });
  await startWithReadFailures();
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), 2);
  assert.equal(await connectionError.count(), 0);
  assert.equal(await settings.locator('#save-relay').isEnabled(), true);
  assert.equal(await startupSwitch.isDisabled(), true, '宿主恢复不能代替自启读取');
  assert.match(await startupHint.innerText(), /合成自启状态读取失败/);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'retry-autostart');
  await settings.evaluate(() => { window.updateFixture.hold = 'get_autostart'; });
  await settings.keyboard.press('Enter');
  assert.equal(await retryStartup.isDisabled(), true);
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-name').fill('保留草稿');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
  assert.equal(await settings.locator('#relay-name').inputValue(), '保留草稿');
  await general.click();
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.equal(await startupHint.isVisible(), false);
  assert.deepEqual(await startupCalls(), ['read', 'read']);
  results.push({ id: 'HOST-031', scenario: 'initial-read-failures-status-recovers-before-autostart', status: 'passed' });

  await settings.setViewportSize({ width: 320, height: 640 });
  await startWithReadFailures();
  await settings.keyboard.press('Enter');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'launch-on-login');
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.equal(await settings.locator('#save-relay').isDisabled(), true);
  assert.equal(await connectionError.textContent(), '合成状态读取失败');
  await settings.locator('[data-setting="appearance"]').click();
  await settings.evaluate(() => { window.updateFixture.failure = 'set_workspace_theme'; });
  const lightTheme = settings.locator('input[name="theme"][value="light"]');
  await lightTheme.focus();
  await settings.keyboard.press('Space');
  await themeError.waitFor();
  await settings.evaluate(() => {
    window.updateFixture.statusError = '再次读取桌面状态失败';
    window.updateFixture.failure = 'status';
  });
  await settings.clock.runFor(2500);
  assert.equal(await connectionError.textContent(), '再次读取桌面状态失败');
  assert.equal(await themeError.innerText(), '合成外观同步失败', '首次读取仍未恢复时不得挪用外观提示');
  assert.equal(await lightTheme.evaluate(input => document.activeElement === input), true);
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), 3);
  assert.equal(await settings.locator('#connection-summary').textContent(), '本机已连接');
  assert.equal(await themeError.innerText(), '合成外观同步失败', '宿主恢复只清除连接错误');
  assert.equal(await lightTheme.evaluate(input => document.activeElement === input), true);
  await general.click();
  assert.equal(await startupSwitch.isChecked(), true);
  assert.equal(await startupSwitch.isEnabled(), true);
  assert.deepEqual(await startupCalls(), ['read', 'read'], '两项分别恢复不重复读取或写入自启');
  results.push({ id: 'HOST-032', scenario: 'initial-read-failures-autostart-recovers-before-status-with-theme-error', status: 'passed' });

  await settings.locator('#open-home').click();
  const phoneIds = ['a'.repeat(64), 'b'.repeat(64)];
  const revokeCalls = () => settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'revoke_relay_phone').map(item => item.args.phone));
  await settings.evaluate(ids => {
    Object.assign(window.updateFixture.status.relay, {
      url: 'https://mobile.example.com', state: 'online',
      phones: ids.map(id => ({ id, name: '同名手机', pairedAt: Date.now() })),
    });
  }, phoneIds);
  await settings.clock.runFor(2500);
  const pairedPhones = settings.locator('#relay-phones');
  const secondPhone = pairedPhones.getByRole('button', { name: '撤销 同名手机 · bbbbbbbb', exact: true });
  const confirmSecond = pairedPhones.getByRole('button', { name: '确认撤销 同名手机 · bbbbbbbb', exact: true });
  const cancelRevoke = pairedPhones.getByRole('button', { name: '取消', exact: true });
  assert.deepEqual(await pairedPhones.locator('strong').allTextContents(), ['同名手机 · aaaaaaaa', '同名手机 · bbbbbbbb']);
  await secondPhone.focus();
  await settings.evaluate(() => {
    window.updateFixture.statusError = '配对列表状态读取失败';
    window.updateFixture.failure = 'status';
  });
  await settings.clock.runFor(2500);
  const beforeRevoke = await statusCount();
  await checkHeldRelayEnter(confirmSecond);
  assert.deepEqual(await revokeCalls(), [], '长按撤销不能越过二次确认');
  assert.equal(await settings.locator('#connection-dot.connected').count(), 0, '本地确认不能恢复过期的连接标识');
  await settings.keyboard.press('Tab');
  assert.equal(await cancelRevoke.evaluate(button => button === document.activeElement), true);
  await checkHeldRelayEnter(secondPhone);
  assert.equal(await connectionError.innerText(), '配对列表状态读取失败');
  assert.deepEqual(await revokeCalls(), [], '进入确认并取消不发出撤销命令');
  results.push({ id: 'HOST-033', scenario: 'same-name-phone-confirm-cancel-preserves-status-error-and-focus', status: 'passed' });

  await checkHeldRelayEnter(confirmSecond);
  assert.deepEqual(await revokeCalls(), [], '松开再按仍然只进入确认');
  await settings.evaluate(() => {
    window.updateFixture.hold = 'revoke_relay_phone';
    window.updateFixture.failure = 'revoke_relay_phone';
  });
  await settings.keyboard.press('Enter');
  assert.equal(await confirmSecond.isDisabled(), true);
  assert.equal(await cancelRevoke.isDisabled(), true, '提交后不能误以为还可取消已发出的撤销');
  await settings.keyboard.press('Enter');
  assert.deepEqual(await revokeCalls(), [phoneIds[1]]);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await confirmSecond.evaluate(button => button === document.activeElement), true);
  assert.equal(await cancelRevoke.isEnabled(), true);
  assert.match(await settings.locator('.phones-section #notice').innerText(), /合成保存失败/);
  assert.equal(await connectionError.innerText(), '配对列表状态读取失败', '撤销失败没有返回新的桌面状态');
  const remainingPhone = pairedPhones.getByRole('button', { name: '撤销 同名手机', exact: true });
  await checkHeldRelayEnter(remainingPhone);
  assert.deepEqual(await revokeCalls(), [phoneIds[1], phoneIds[1]], '独立重试仅再提交原手机的完整 ID 一次');
  assert.deepEqual(await settings.evaluate(() => window.updateFixture.status.relay.phones.map(phone => phone.id)), [phoneIds[0]]);
  assert.deepEqual(await pairedPhones.locator('strong').allTextContents(), ['同名手机']);
  assert.equal(await cancelRevoke.count(), 0, '重试成功后不进入相邻手机的撤销确认');
  assert.equal(await statusCount(), beforeRevoke);
  assert.equal(await settings.locator('#connection-summary').innerText(), '本机已连接', '成功撤销返回的新宿主状态可恢复连接摘要');
  assert.equal(await connectionError.count(), 0);
  results.push({ id: 'HOST-034', scenario: 'same-name-phone-revoke-retry-uses-full-id-and-fresh-host-state', status: 'passed' });

  await settings.evaluate(id => {
    window.updateFixture.status.relay.phones.push({ id, name: '同名手机', pairedAt: Date.now() });
    window.updateFixture.failure = 'revoke_relay_phone';
    window.updateFixture.failureMessage = '合成撤销被拒';
  }, phoneIds[1]);
  await settings.clock.runFor(2500);
  const beforeFailedRevoke = await revokeCalls();
  const revokeNotice = settings.locator('.phones-section #notice');
  assert.deepEqual(await pairedPhones.locator('strong').allTextContents(), ['同名手机 · aaaaaaaa', '同名手机 · bbbbbbbb']);
  await secondPhone.click();
  await checkHeldRelayEnter(confirmSecond);
  assert.deepEqual(await revokeCalls(), [...beforeFailedRevoke, phoneIds[1]], '撤销被拒后按住 Enter 不自动重试');
  assert.equal(await revokeNotice.innerText(), '合成撤销被拒');
  assert.equal(await confirmSecond.evaluate(button => button === document.activeElement), true);
  const readsBeforeInsertion = await statusCount();
  // 宿主按完整 ID 升序返回，新配对的同名手机排在原有两台之前。
  const insertedPhoneId = '1'.repeat(64);
  await settings.evaluate(id => {
    window.updateFixture.status.relay.phones.unshift({ id, name: '同名手机', pairedAt: Date.now() });
  }, insertedPhoneId);
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), readsBeforeInsertion + 1);
  assert.deepEqual(await pairedPhones.locator('strong').allTextContents(), ['同名手机 · 11111111', '同名手机 · aaaaaaaa', '同名手机 · bbbbbbbb']);
  assert.equal(await confirmSecond.evaluate(button => button === document.activeElement), true);
  assert.equal(await revokeNotice.isVisible(), true);
  assert.equal(await revokeNotice.innerText(), '合成撤销被拒');
  assert.deepEqual(await revokeCalls(), [...beforeFailedRevoke, phoneIds[1]], '轮询新增手机不能代替用户重试撤销');
  await settings.keyboard.press('Enter');
  assert.deepEqual(await revokeCalls(), [...beforeFailedRevoke, phoneIds[1], phoneIds[1]]);
  assert.deepEqual(await settings.evaluate(() => window.updateFixture.status.relay.phones.map(phone => phone.id)), [insertedPhoneId, phoneIds[0]]);
  assert.deepEqual(await pairedPhones.locator('strong').allTextContents(), ['同名手机 · 11111111', '同名手机 · aaaaaaaa']);
  assert.equal(await revokeNotice.innerText(), '配对已撤销。');
  results.push({ id: 'HOST-072', scenario: 'failed-revoke-keeps-confirmation-and-focus-after-same-name-phone-insertion', status: 'passed' });

  await settings.locator('#open-settings').click();
  await settings.locator('#relay-name').fill('待保存名称');
  await settings.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await settings.locator('#save-relay').click();
  const saveError = settings.locator('#relay-form #relay-notice');
  await saveError.waitFor();
  await settings.locator('[data-setting="appearance"]').click();
  await darkTheme.check();
  assert.equal(await themeError.isVisible(), false, '当前主题同步成功后撤下先前的外观错误');
  await settings.evaluate(() => { window.updateFixture.failure = 'set_workspace_theme'; });
  await lightTheme.check();
  assert.equal(await themeError.innerText(), '合成外观同步失败');
  assert.match(await saveError.textContent(), /合成保存失败/);
  await settings.evaluate(() => {
    window.updateFixture.hold = 'set_workspace_theme';
    window.updateFixture.failure = 'set_workspace_theme';
  });
  await lightTheme.focus();
  await settings.keyboard.press('ArrowRight');
  assert.equal(await darkTheme.isChecked(), true);
  await settings.keyboard.press('ArrowRight');
  assert.deepEqual(await lastTheme(settings), { theme: 'dopamine', caption: dopamineCaption });
  assert.equal(await themeError.isVisible(), false);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await themeError.isVisible(), false, '迟到的深色同步失败不能覆盖当前主题');
  assert.equal(await settings.evaluate(() => document.activeElement.value), 'dopamine');
  await settings.locator('#open-settings').click();
  assert.equal(await settings.locator('#relay-name').inputValue(), '待保存名称');
  assert.match(await saveError.innerText(), /合成保存失败/);
  results.push({ id: 'HOST-036', scenario: 'theme-sync-keeps-latest-choice-and-separate-save-error', status: 'passed' });

  const settingsThemeCallCount = () => settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'set_workspace_theme').length);
  const themeCallsBeforeReopen = await settingsThemeCallCount();
  await settings.locator('[data-setting="appearance"]').click();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'set_workspace_theme';
    window.updateFixture.failure = 'set_workspace_theme';
  });
  await darkTheme.check();
  await settings.locator('#open-chat').click();
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await openSettings();
  await settings.locator('[data-setting="appearance"]').click();
  const systemTheme = settings.locator('input[name="theme"][value="system"]');
  await systemTheme.check();
  assert.equal(await settingsThemeCallCount(), themeCallsBeforeReopen + 2, '重开后切换跟随系统只补发一次同步请求');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await systemTheme.isChecked(), true);
  assert.equal(await themeError.isVisible(), false, '关闭期间旧主题失败不能覆盖重开后的跟随系统选择');
  assert.equal(await settings.evaluate(() => document.activeElement.value), 'system', '旧主题回执不能抢走重开后的主题焦点');

  await lightTheme.check();
  const themeCallsBeforeForcedColors = await settingsThemeCallCount();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'set_workspace_theme';
    window.updateFixture.failure = 'set_workspace_theme';
  });
  await darkTheme.check();
  await settings.locator('#open-chat').click();
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await openSettings();
  await settings.locator('[data-setting="appearance"]').click();
  await settings.emulateMedia({ forcedColors: 'active' });
  await settings.waitForFunction(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme').args.caption === null);
  assert.equal(await settingsThemeCallCount(), themeCallsBeforeForcedColors + 2, '重开后切换强制色只补发一次同步请求');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await darkTheme.isChecked(), true);
  assert.equal(await themeError.isVisible(), false, '关闭期间旧主题失败不能覆盖强制色后的选择');
  assert.equal(await settings.locator('[data-setting="appearance"]').evaluate(button => button === document.activeElement), true, '旧主题回执不能抢走重开后的分类焦点');
  assert.deepEqual(await lastTheme(settings), { theme: 'dark', caption: null });
  await settings.emulateMedia({ forcedColors: 'none' });
  await settings.waitForFunction(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme').args.caption !== null);
  assert.equal(await settingsThemeCallCount(), themeCallsBeforeForcedColors + 3, '退出强制色只补发一次深色标题栏同步请求');
  assert.deepEqual(await lastTheme(settings), { theme: 'dark', caption: darkCaption });
  results.push({ id: 'HOST-067', scenario: 'theme-late-result-after-settings-reopen-and-media-change', status: 'passed' });

  const longThemeError = '合成外观同步失败：' + 'x'.repeat(2048) + '错误末尾';
  await settings.evaluate(() => { window.updateFixture.hold = 'set_workspace_theme'; });
  await lightTheme.check();
  assert.deepEqual(await lastTheme(settings), { theme: 'light', caption: lightCaption });
  await settings.evaluate(message => {
    window.updateFixture.failureMessage = message;
    window.updateFixture.failure = 'set_workspace_theme';
  }, longThemeError);
  await systemTheme.check();
  await themeError.waitFor();
  assert.equal(await content.evaluate(panel => panel.scrollWidth <= panel.clientWidth), true, '窄窗外观错误应在正文内换行');
  await themeError.evaluate(notice => notice.scrollIntoView({ block: 'end' }));
  const themeErrorPosition = await content.evaluate(panel => panel.scrollTop);
  assert.ok(themeErrorPosition > 0);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await themeError.isVisible(), true, '迟到的浅色同步成功不能清除当前外观错误');
  assert.equal(await themeError.textContent(), longThemeError);
  assert.equal(await content.evaluate(panel => panel.scrollTop), themeErrorPosition, '保留长错误的阅读位置');
  assert.equal(await systemTheme.evaluate(input => input.checked && input === document.activeElement), true);
  await darkTheme.check();
  assert.equal(await themeError.isVisible(), false, '新的主题同步成功后清除当前错误');
  assert.deepEqual(await lastTheme(settings), { theme: 'dark', caption: darkCaption });
  results.push({ id: 'HOST-068', scenario: 'late-theme-success-preserves-latest-long-error-and-reading-position', status: 'passed' });

  await settings.locator('#open-home').click();
  await settings.evaluate(() => {
    const { status } = window.updateFixture;
    status.sync = { state: 'partial', message: '文字已连接，图片待接入' };
    status.relay.state = 'offline';
  });
  await settings.clock.runFor(2500);
  const reconnect = settings.locator('#retry-sync');
  await reconnect.focus();
  assert.equal(await settings.locator('#connection-dot.connected').count(), 0);
  await settings.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' }; });
  await settings.clock.runFor(2500);
  assert.equal(await reconnect.isVisible(), false);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'connection-summary', '轮询收起正在持焦的重连按钮后保留键盘位置');
  assert.equal(await settings.locator('#connection-dot.connected').count(), 1);
  assert.equal(await settings.locator('#relay-state').innerText(), '暂未连接，正在重连');
  await settings.evaluate(() => { window.updateFixture.status.sync = { state: 'partial', message: '文字和官方队列已连接，图片待接入' }; });
  await settings.clock.runFor(2500);
  assert.equal(await settings.locator('#sync-guide').isVisible(), false);
  await settings.locator('#sync-help summary').click();
  assert.match(await settings.locator('#sync-guide').innerText(), /文字和官方队列已连接/);
  await settings.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '模拟已连接' }; });
  await settings.clock.runFor(2500);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'connection-summary');
  await settings.evaluate(() => {
    const { status } = window.updateFixture;
    status.relay.state = 'online';
    status.sync = { state: 'waiting', message: '等待 Codex 连接' };
    window.updateFixture.hold = 'retry_sync';
    window.updateFixture.failure = 'retry_sync';
    window.updateFixture.failureMessage = '合成重连失败';
  });
  await settings.clock.runFor(2500);
  assert.equal(await settings.locator('#relay-issue').isVisible(), false);
  const beforeReconnect = await statusCount();
  const retryCount = () => settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'retry_sync').length);
  await reconnect.focus();
  try {
    await settings.keyboard.down('Enter');
    await setSettingsHidden(true);
    await settings.evaluate(() => window.updateFixture.finish());
    await settings.clock.runFor(5000);
    assert.equal(await statusCount(), beforeReconnect, '后台收到重连失败时不恢复设置轮询');
    await setSettingsHidden(false);
    assert.equal(await statusCount(), beforeReconnect + 1, '重连已结束，恢复可见只读取一次状态');
    assert.equal(await retryCount(), 1, '恢复可见不自动重试连接');
    assert.equal(await settings.locator('#sync-issue #notice').innerText(), '合成重连失败');
    assert.equal(await reconnect.evaluate(button => button === document.activeElement && !button.disabled), true);
    await settings.keyboard.down('Enter');
    assert.equal(await retryCount(), 1, '重连失败回焦后按住 Enter 不再次发起重连');
  } finally { await settings.keyboard.up('Enter'); }

  await settings.evaluate(() => { window.updateFixture.hold = 'retry_sync'; });
  await settings.keyboard.press('Enter');
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-name').focus();
  await setSettingsHidden(true);
  await setSettingsHidden(false);
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), beforeReconnect + 1, '手动重连仍在途，恢复可见不抢先轮询');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
  assert.equal(await settings.locator('#relay-name').inputValue(), '待保存名称');
  assert.equal(await settings.locator('#connection-summary').textContent(), '正在连接…');
  await settings.clock.runFor(2499);
  assert.equal(await statusCount(), beforeReconnect + 1);
  await settings.clock.runFor(1);
  assert.equal(await statusCount(), beforeReconnect + 2, '从重连结束起满一轮只读取一次');
  assert.equal(await retryCount(), 2, '两次手动操作各请求一次重连');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
  results.push({ id: 'HOST-038', scenario: 'sync-recovery-keeps-relay-state-and-new-section-focus-independent', status: 'passed' });

  await settings.goto(origin);
  await settings.locator('.boot').waitFor({ state: 'detached' });
  await openSettings();
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-url').fill('https://draft.example.com');
  await settings.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await settings.locator('#save-relay').click();
  await saveError.waitFor();
  await settings.locator('#open-home').click();
  await settings.evaluate(() => {
    window.updateFixture.status.sync = { state: 'partial', message: '文字已连接，图片待接入' };
    window.updateFixture.hold = 'status';
  });
  await settings.clock.runFor(2500);
  const callsBeforeShortcut = await settings.evaluate(() => window.updateFixture.calls.length);
  await settings.getByRole('button', { name: '设置网页地址' }).focus();
  await settings.keyboard.press('Enter');
  assert.equal(await settings.evaluate(() => window.updateFixture.calls.length), callsBeforeShortcut, '面板内切换不重开宿主面板或请求二维码');
  assert.equal(await settings.locator('#open-settings').getAttribute('aria-current'), 'page');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  assert.equal(await settings.locator('#relay-url').inputValue(), 'https://draft.example.com');
  assert.match(await saveError.innerText(), /合成保存失败/);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.locator('#connection-summary').textContent(), '文字已连接', '切换分类不作废在途的宿主状态');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  assert.equal(await statusCount(), 3, '启动、打开设置和一次轮询');
  results.push({ id: 'HOST-039', scenario: 'address-shortcut-keeps-draft-error-and-inflight-status-without-native-call', status: 'passed' });

  await settings.locator('#save-relay').click();
  await settings.locator('#open-home').click();
  await settings.locator('#link-phone').click();
  await settings.locator('#relay-invite').waitFor();
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-url').fill('https://unsaved.example.com');
  await settings.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await settings.locator('#save-relay').click();
  await settings.locator('#relay-url').focus();
  assert.match(await saveError.innerText(), /合成保存失败/);
  await settings.clock.runFor(60_000);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  assert.equal(await settings.locator('#relay-url').inputValue(), 'https://unsaved.example.com');
  assert.match(await saveError.innerText(), /合成保存失败/, '旧二维码过期不能移走远程访问的错误');
  await settings.locator('#open-home').click();
  assert.equal(await settings.locator('#copy-relay').isVisible(), false);
  assert.match(await settings.locator('#invite-result').innerText(), /二维码已过期/);
  await settings.locator('#link-phone').click();
  await settings.locator('#relay-invite').waitFor();
  assert.equal(await settings.locator('#invite-result').isVisible(), false);
  assert.equal(await settings.locator('#mobile-address').innerText(), 'draft.example.com', '使用上次保存成功的地址');
  results.push({ id: 'HOST-040', scenario: 'invite-expiry-keeps-remote-error-and-renewal-uses-saved-address', status: 'passed' });

  await settings.goto(origin);
  await settings.locator('.boot').waitFor({ state: 'detached' });
  await openSettings();
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-url').fill('https://mobile.example.com');
  await settings.locator('#save-relay').click();
  await settings.locator('#open-home').click();
  const linkPhone = settings.locator('#link-phone');
  const copyRelay = settings.locator('#copy-relay');
  const inviteCount = () => settings.evaluate(() => window.updateFixture.calls.filter(command => command === 'link_relay_desktop').length);
  for (const attempt of [1, 2]) {
    const beforeConfirmation = await statusCount();
    await settings.evaluate(() => {
      window.updateFixture.hold = 'status';
      window.updateFixture.failure = 'status';
    });
    assert.equal(await linkPhone.innerText(), attempt === 1 ? '生成二维码' : '刷新二维码');
    await linkPhone.focus();
    await settings.keyboard.press('Enter');
    assert.equal(await statusCount(), beforeConfirmation + 1);
    assert.equal(await linkPhone.isDisabled(), true);
    assert.equal(await linkPhone.innerText(), '正在确认…');
    assert.equal(await settings.locator('#relay-invite').isVisible(), false, '未确认的新码不能沿用旧画布展示');
    assert.equal(await copyRelay.isVisible(), false);
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await connectionError.innerText(), '合成状态读取失败');
    assert.equal(await settings.locator('#connection-dot.connected').count(), 0);
    assert.equal(await settings.locator('#notice').isVisible(), false);
    assert.equal(await settings.locator('#invite-result').isVisible(), false, '状态未确认时不报二维码失效');
    assert.equal(await copyRelay.isVisible(), false);
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
    assert.equal(await linkPhone.isEnabled(), true);
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforeConfirmation + 2);
    assert.equal(await inviteCount(), attempt, '恢复轮询不能重新生成邀请');
    assert.equal(await connectionError.count(), 0);
    assert.equal(await settings.locator('#connection-dot.connected').count(), 1);
    assert.equal(await settings.locator('#notice').isVisible(), false);
    assert.equal(await settings.locator('#relay-invite').isVisible(), true);
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
    await copyRelay.focus();
    await settings.keyboard.press('Enter');
    assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-' + attempt);
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'copy-relay');
  }
  results.push({ id: 'HOST-041', scenario: 'invite-and-renewal-recover-on-status-only-and-copy-latest-link', status: 'passed' });

  const beforeLinkFailure = await statusCount();
  await settings.evaluate(() => { window.updateFixture.failure = 'link_relay_desktop'; });
  await linkPhone.focus();
  await settings.keyboard.press('Enter');
  assert.equal(await statusCount(), beforeLinkFailure, '生成命令失败不触发额外的确认读取');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
  assert.equal(await settings.locator('#relay-access #notice').innerText(), '合成二维码生成失败');
  await settings.clock.runFor(2500);
  assert.equal(await statusCount(), beforeLinkFailure + 1);
  assert.equal(await inviteCount(), 3);
  assert.equal(await settings.locator('#relay-access #notice').innerText(), '合成二维码生成失败', '正常轮询不能抹掉生成错误');
  assert.equal(await settings.locator('#connection-dot.connected').count(), 1);
  assert.equal(await settings.locator('#relay-invite').isVisible(), true);
  await settings.evaluate(() => { window.updateFixture.clipboard = ''; });
  await copyRelay.click();
  assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-2');
  results.push({ id: 'HOST-042', scenario: 'failed-renewal-keeps-confirmed-invite-without-reissuing', status: 'passed' });

  const inviteResult = settings.locator('#invite-result');
  const copyAttempts = () => settings.evaluate(() => window.updateFixture.copyAttempts);
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-name').fill('未保存的电脑名');
  await settings.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await settings.locator('#save-relay').click();
  await saveError.waitFor();
  await settings.locator('#open-home').click();
  const beforeCopy = await statusCount();
  const beforeWrites = await copyAttempts();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'clipboard';
    window.updateFixture.failure = 'clipboard';
  });
  await copyRelay.focus();
  try {
    await settings.keyboard.down('Enter');
    assert.equal(await copyRelay.isDisabled(), true);
    assert.equal(await linkPhone.isEnabled(), true);
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforeCopy + 1, '等待剪贴板不暂停宿主轮询');
    assert.equal(await copyRelay.isDisabled(), true, '轮询返回不能提前解锁复制');
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await inviteResult.isVisible(), true);
    assert.equal(await inviteResult.innerText(), '合成剪贴板写入失败');
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'copy-relay');
    await settings.keyboard.down('Enter');
    assert.equal(await copyAttempts(), beforeWrites + 1, '复制失败回焦后按住 Enter 不会自动重试');
  } finally { await settings.keyboard.up('Enter'); }
  await checkHeldRelayEnter(copyRelay);
  assert.equal(await inviteResult.innerText(), '连接链接已复制。');
  assert.equal(await settings.locator('#invite-result.error-text').count(), 0);
  assert.equal(await copyAttempts(), beforeWrites + 2, '复制失败及重试各一次');
  assert.match(await saveError.textContent(), /合成保存失败/);
  assert.equal(await settings.locator('#relay-name').inputValue(), '未保存的电脑名');
  results.push({ id: 'HOST-043', scenario: 'clipboard-retry-preserves-polling-and-save-error', status: 'passed' });

  await settings.evaluate(() => {
    window.updateFixture.status.sync = { state: 'partial', message: '文字已连接，图片待接入' };
    window.updateFixture.hold = 'status';
  });
  await settings.clock.runFor(60_000);
  assert.equal(await statusCount(), beforeCopy + 2);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'copy-relay');
  await settings.keyboard.press('Enter');
  assert.equal(await copyAttempts(), beforeWrites + 2, '轮询在途时已过期的邀请不能写剪贴板');
  assert.equal(await copyRelay.isVisible(), false);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
  assert.match(await inviteResult.innerText(), /二维码已过期/);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.locator('#connection-summary').innerText(), '文字已连接', '拦截过期复制不能作废在途读取');
  assert.equal(await settings.locator('#relay-invite').isVisible(), false);
  assert.equal(await inviteCount(), 3);
  assert.match(await saveError.textContent(), /合成保存失败/);
  results.push({ id: 'HOST-044', scenario: 'expired-copy-keeps-pending-status-and-focus-without-writing', status: 'passed' });

  await settings.keyboard.press('Enter');
  await copyRelay.waitFor();
  const previousInvite = await inviteCount();
  const writesBeforeRefresh = await copyAttempts();
  const readsBeforeRefresh = await statusCount();
  await settings.evaluate(() => { window.updateFixture.hold = 'clipboard'; });
  await copyRelay.click();
  assert.equal(await copyRelay.isDisabled(), true);
  assert.equal(await linkPhone.innerText(), '刷新二维码');
  await linkPhone.focus();
  await settings.keyboard.press('Enter');
  await settings.waitForFunction(before => window.updateFixture.calls.filter(command => command === 'status').length > before, readsBeforeRefresh);
  await copyRelay.waitFor();
  assert.equal(await inviteCount(), previousInvite + 1);
  assert.equal(await statusCount(), readsBeforeRefresh + 1);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-' + previousInvite);
  assert.equal(await inviteResult.isVisible(), false, '旧链接写入完成不能提示新二维码已复制');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone', '旧复制不能抢走刷新焦点');
  assert.equal(await copyRelay.isEnabled(), true);
  await copyRelay.click();
  assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-' + (previousInvite + 1));
  assert.equal(await inviteResult.innerText(), '连接链接已复制。');
  assert.equal(await copyAttempts(), writesBeforeRefresh + 2, '新旧链接各手动复制一次');
  results.push({ id: 'HOST-069', scenario: 'late-copy-after-refresh-does-not-claim-new-invite-or-steal-focus', status: 'passed' });

  await settings.evaluate(() => { window.updateFixture.hold = 'clipboard'; });
  await copyRelay.focus();
  await settings.keyboard.press('Enter');
  await settings.evaluate(() => {
    const relay = window.updateFixture.status.relay;
    relay.phones = [{ id: 'synthetic-phone', name: '测试手机', pairedAt: Date.now() }];
    relay.linkExpiresAt = null;
  });
  await settings.clock.runFor(2500);
  assert.equal(await copyRelay.isVisible(), false);
  assert.match(await inviteResult.innerText(), /配对成功/);
  await settings.locator('#open-settings').click();
  await settings.locator('#relay-name').focus();
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
  assert.match(await inviteResult.textContent(), /配对成功/, '旧复制回执不能覆盖配对结果');
  assert.equal(await settings.locator('#relay-name').inputValue(), '未保存的电脑名');
  results.push({ id: 'HOST-045', scenario: 'pairing-result-survives-late-clipboard-and-section-switch', status: 'passed' });

  await settings.setViewportSize({ width: 320, height: 640 });
  const relayName = settings.locator('#relay-name');
  const relayUrl = settings.locator('#relay-url');
  const saveRequests = () => settings.evaluate(() => window.updateFixture.requests.filter(item => item.command === 'configure_relay').map(item => item.args));
  const beforeSave = (await saveRequests()).length;
  await relayUrl.fill('地址缺少协议');
  await settings.keyboard.press('Enter');
  assert.equal((await saveRequests()).length, beforeSave, '原生 URL 校验失败不请求保存');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  await relayUrl.fill('https://keyboard.example.com/');
  await relayName.fill('  键盘输入  ');
  await settings.evaluate(() => {
    window.updateFixture.hold = 'configure_relay';
    window.updateFixture.failure = 'configure_relay';
  });
  try {
    await settings.keyboard.down('Enter');
    assert.equal(await relayName.isDisabled(), true);
    assert.equal(await relayUrl.isDisabled(), true);
    await settings.keyboard.down('Enter');
    assert.deepEqual((await saveRequests()).slice(beforeSave), [{ name: '  键盘输入  ', url: 'https://keyboard.example.com/' }]);
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
    await settings.keyboard.down('Enter');
    assert.equal((await saveRequests()).length, beforeSave + 1, '保存失败回焦后长按不重试');
  } finally { await settings.keyboard.up('Enter'); }
  assert.match(await saveError.innerText(), /合成保存失败/);
  assert.equal(await relayName.inputValue(), '  键盘输入  ');
  await checkHeldRelayEnter(relayName);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-name');
  assert.equal(await relayName.inputValue(), '键盘输入');
  assert.equal(await relayUrl.inputValue(), 'https://keyboard.example.com');
  assert.equal((await saveRequests()).length, beforeSave + 2);
  results.push({ id: 'HOST-046', scenario: 'keyboard-save-keeps-name-focus-through-failure-and-retry', status: 'passed' });

  await settings.setViewportSize({ width: 1120, height: 820 });
  await relayUrl.fill('https://another.example.com/');
  await checkHeldRelayEnter(relayUrl);
  assert.equal((await saveRequests()).length, beforeSave + 3, '地址回焦后长按不重复保存');
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  assert.equal(await relayUrl.inputValue(), 'https://another.example.com');
  await settings.evaluate(() => { window.updateFixture.hold = 'configure_relay'; });
  await settings.keyboard.press('Enter');
  await settings.locator('#open-home').click();
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-home', '保存完成不抢回已切走的焦点');
  await settings.locator('#open-settings').click();
  await settings.locator('#save-relay').focus();
  await checkHeldRelayEnter(settings.locator('#save-relay'));
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'save-relay');
  assert.equal((await saveRequests()).length, beforeSave + 5);
  results.push({ id: 'HOST-047', scenario: 'address-submit-keeps-field-button-or-new-category-focus', status: 'passed' });

  await relayUrl.fill('https://unsaved.example.com');
  await settings.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await settings.keyboard.press('Enter');
  assert.match(await saveError.innerText(), /合成保存失败/);
  const afterFailedSave = (await saveRequests()).length;
  await settings.locator('#open-home').click();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'link_relay_desktop';
    window.updateFixture.failure = 'link_relay_desktop';
  });
  await linkPhone.click();
  await settings.locator('#open-settings').click();
  await relayUrl.focus();
  assert.match(await saveError.innerText(), /合成保存失败/, '正在生成二维码也保留远程访问的保存错误');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
  assert.match(await saveError.innerText(), /合成保存失败/);
  await settings.locator('#open-home').click();
  assert.equal(await settings.locator('#relay-access #notice').innerText(), '合成二维码生成失败');
  await linkPhone.click();
  await copyRelay.waitFor();
  assert.equal(await settings.locator('#mobile-address').innerText(), 'another.example.com');
  assert.equal(await settings.locator('#relay-access #notice').isVisible(), false);
  assert.match(await saveError.textContent(), /合成保存失败/);
  results.push({ id: 'HOST-048', scenario: 'pending-failed-and-retried-invite-keeps-remote-save-error', status: 'passed' });

  await settings.evaluate(() => {
    window.updateFixture.status.relay.phones = [{ id: 'fixture-phone', name: '隔离手机', pairedAt: Date.now() }];
  });
  await settings.clock.runFor(2500);
  await settings.getByRole('button', { name: '撤销 隔离手机', exact: true }).click();
  const invitesBeforeRevoke = await inviteCount();
  await checkHeldRelayEnter(linkPhone);
  assert.equal(await inviteCount(), invitesBeforeRevoke, '撤销最后一台手机后按住 Enter 不触发二维码操作');
  assert.equal(await settings.locator('.phones-section #notice').innerText(), '配对已撤销。');
  await settings.evaluate(() => { window.updateFixture.failure = 'link_relay_desktop'; });
  await linkPhone.click();
  await settings.locator('#open-settings').click();
  assert.equal(await relayUrl.inputValue(), 'https://unsaved.example.com');
  assert.match(await saveError.innerText(), /合成保存失败/);
  assert.equal((await saveRequests()).length, afterFailedSave, '手机操作不重试保存');
  await settings.locator('#save-relay').click();
  assert.equal(await saveError.innerText(), '云连接已保存。');
  await settings.locator('#open-home').click();
  assert.equal(await settings.locator('#relay-access #notice').isVisible(), false);
  assert.equal(await copyRelay.isVisible(), false);
  results.push({ id: 'HOST-049', scenario: 'phone-revoke-preserves-draft-and-save-retry-clears-old-invite-error', status: 'passed' });

  await settings.evaluate(id => {
    window.updateFixture.status.relay.phones = [{ id, name: '同名手机', pairedAt: Date.now() }];
  }, phoneIds[1]);
  await settings.clock.runFor(2500);
  const onlyPhone = pairedPhones.getByRole('button', { name: '撤销 同名手机', exact: true });
  const beforeListChange = await revokeCalls();
  await onlyPhone.focus();
  await settings.evaluate(id => {
    window.updateFixture.status.relay.phones.unshift({ id, name: '同名手机', pairedAt: Date.now() });
  }, phoneIds[0]);
  await settings.clock.runFor(2500);
  assert.equal(await secondPhone.evaluate(button => button === document.activeElement), true, '同名设备插到前面后按标识保留焦点');
  await settings.keyboard.press('Enter');
  await settings.keyboard.press('Tab');
  await settings.evaluate(() => { window.updateFixture.status.relay.phones.shift(); });
  await settings.clock.runFor(2500);
  assert.equal(await cancelRevoke.evaluate(button => button === document.activeElement), true);
  await settings.keyboard.press('Enter');
  assert.equal(await onlyPhone.evaluate(button => button === document.activeElement), true);
  assert.deepEqual(await revokeCalls(), beforeListChange);
  results.push({ id: 'HOST-050', scenario: 'phone-insertion-and-removal-keep-same-device-and-cancel-focus', status: 'passed' });

  await settings.keyboard.press('Enter');
  await settings.evaluate(ids => {
    window.updateFixture.status.relay.phones = ids.map(id => ({ id, name: '同名手机', pairedAt: Date.now() }));
  }, phoneIds);
  await settings.clock.runFor(2500);
  assert.equal(await confirmSecond.evaluate(button => button === document.activeElement), true);
  await settings.evaluate(() => { window.updateFixture.status.relay.phones.pop(); });
  await settings.clock.runFor(2500);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'phones-title');
  await settings.keyboard.press('Enter');
  await settings.evaluate(id => {
    window.updateFixture.status.relay.phones.push({ id, name: '同名手机', pairedAt: Date.now() });
  }, phoneIds[1]);
  await settings.clock.runFor(2500);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'phones-title');
  assert.equal(await confirmSecond.count(), 0, '重新出现的手机不能继承先前的确认状态');
  await secondPhone.focus();
  await settings.keyboard.press('Enter');
  assert.equal(await confirmSecond.evaluate(button => button === document.activeElement), true);
  assert.deepEqual(await revokeCalls(), beforeListChange);
  await cancelRevoke.click();
  results.push({ id: 'HOST-051', scenario: 'removed-phone-clears-revoke-confirmation-and-focuses-list-heading', status: 'passed' });

  await secondPhone.click();
  const pendingConfirmation = await confirmSecond.elementHandle();
  const pendingCancel = await cancelRevoke.elementHandle();
  await settings.evaluate(() => { window.updateFixture.hold = 'link_relay_desktop'; });
  await linkPhone.click();
  assert.equal(await pendingConfirmation.evaluate(button => button.isConnected && button.disabled), true);
  assert.equal(await pendingCancel.evaluate(button => button.isConnected && !button.disabled), true, '生成二维码不影响取消尚未提交的撤销');
  await cancelRevoke.focus();
  await settings.evaluate(() => window.updateFixture.finish());
  await copyRelay.waitFor();
  assert.equal(await pendingConfirmation.evaluate(button => button.isConnected && !button.disabled), true);
  assert.equal(await pendingCancel.evaluate(button => button === document.activeElement), true, '生成完成保留持焦的取消按钮');
  assert.deepEqual(await revokeCalls(), beforeListChange);
  results.push({ id: 'HOST-052', scenario: 'invite-generation-reuses-phone-controls-and-keeps-cancel-focus', status: 'passed' });

  await settings.evaluate(() => {
    window.updateFixture.hold = 'revoke_relay_phone';
    window.updateFixture.failure = 'revoke_relay_phone';
  });
  await confirmSecond.click();
  assert.equal(await pendingConfirmation.evaluate(button => button.isConnected && button.disabled), true);
  assert.equal(await pendingCancel.evaluate(button => button.isConnected && button.disabled), true);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await pendingConfirmation.evaluate(button => button === document.activeElement && !button.disabled), true);
  assert.equal(await pendingCancel.evaluate(button => button.isConnected && !button.disabled), true);
  await cancelRevoke.click();
  assert.deepEqual(await revokeCalls(), [...beforeListChange, phoneIds[1]]);
  await pendingConfirmation.dispose();
  await pendingCancel.dispose();
  results.push({ id: 'HOST-053', scenario: 'failed-revoke-unlocks-existing-device-controls', status: 'passed' });

  const readsBeforeSwitch = await statusCount();
  await secondPhone.click();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'revoke_relay_phone';
    window.updateFixture.failure = 'revoke_relay_phone';
  });
  await confirmSecond.click();
  const hiddenCancel = await cancelRevoke.elementHandle();
  await settings.locator('#open-settings').click();
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await pairedPhones.getAttribute('aria-busy'), null, '宿主已拒绝撤销');
  assert.equal(await hiddenCancel.evaluate(button => button.isConnected && button.disabled), true, '撤销失败后不遍历隐藏列表解锁按钮');
  await settings.evaluate(() => { window.updateFixture.hold = 'configure_relay'; });
  await settings.locator('#save-relay').click();
  await settings.locator('#open-home').click();
  assert.equal(await confirmSecond.isDisabled(), true, '保存进行中不能重试撤销');
  assert.equal(await hiddenCancel.evaluate(button => button.isConnected && !button.disabled), true, '切回时可以取消已失败的撤销确认');
  await hiddenCancel.dispose();
  await cancelRevoke.click();
  assert.equal(await secondPhone.isDisabled(), true);
  await settings.evaluate(() => window.updateFixture.finish());
  assert.equal(await secondPhone.isEnabled(), true);
  assert.equal(await statusCount(), readsBeforeSwitch);
  assert.deepEqual(await revokeCalls(), [...beforeListChange, phoneIds[1], phoneIds[1]]);
  results.push({ id: 'HOST-075', scenario: 'hidden-revoke-failure-restores-cancel-during-connection-save', status: 'passed' });

  const beforeHiddenPhones = await statusCount();
  const beforeHiddenRevoke = await revokeCalls();
  await secondPhone.click();
  const hiddenConfirmation = await confirmSecond.elementHandle();
  const phoneCount = settings.locator('#phone-count');
  await general.click();
  assert.equal(await settings.locator('#connection-page').isVisible(), false);
  assert.equal(await statusCount(), beforeHiddenPhones);
  for (const id of [null, phoneIds[1]]) {
    await settings.evaluate(id => {
      window.updateFixture.status.relay.phones = id ? [{ id, name: '同名手机', pairedAt: Date.now() }] : [];
    }, id);
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforeHiddenPhones + (id ? 2 : 1));
    assert.equal(await hiddenConfirmation.evaluate(button => button.isConnected), true, '隐藏期间保留原确认按钮节点');
    assert.equal(await phoneCount.textContent(), '2 台');
    assert.equal(await general.evaluate(button => button === document.activeElement), true);
  }
  await hiddenConfirmation.dispose();
  await settings.locator('#open-home').click();
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-home');
  assert.equal(await statusCount(), beforeHiddenPhones + 2, '切回直接显示最后一次轮询的结果');
  assert.equal(await phoneCount.innerText(), '1 台');
  assert.equal(await cancelRevoke.count(), 0, '隐藏期间消失再重现的手机不能继承撤销确认');
  await onlyPhone.click();
  assert.equal(await cancelRevoke.isVisible(), true);
  assert.deepEqual(await revokeCalls(), beforeHiddenRevoke, '重新点击撤销只进入确认');
  results.push({ id: 'HOST-070', scenario: 'hidden-phone-list-defers-render-and-clears-confirmation-on-reappearance', status: 'passed' });

  const confirmOnlyPhone = pairedPhones.getByRole('button', { name: '确认撤销 同名手机', exact: true });
  const readsBeforeHiddenRevoke = await statusCount();
  await settings.evaluate(() => {
    window.updateFixture.hold = 'revoke_relay_phone';
    window.updateFixture.failure = 'revoke_relay_phone';
  });
  await confirmOnlyPhone.click();
  await setSettingsHidden(true);
  await settings.evaluate(() => window.updateFixture.finish());
  await settings.waitForFunction(() => !document.querySelector('#relay-phones').hasAttribute('aria-busy'));
  assert.equal(await statusCount(), readsBeforeHiddenRevoke);
  assert.equal(await confirmOnlyPhone.isDisabled(), true, '窗口隐藏期间暂缓同步列表按钮');
  await setSettingsHidden(false);
  assert.equal(await statusCount(), readsBeforeHiddenRevoke + 1);
  assert.equal(await confirmOnlyPhone.isEnabled(), true, '恢复窗口后保留确认并允许手动重试');
  assert.equal(await cancelRevoke.isEnabled(), true);

  await settings.evaluate(() => { window.updateFixture.hold = 'revoke_relay_phone'; });
  await confirmOnlyPhone.click();
  await settings.locator('#open-chat').click();
  await settings.locator('#management').waitFor({ state: 'hidden' });
  await settings.evaluate(() => window.updateFixture.finish());
  await settings.waitForFunction(() => !document.querySelector('#relay-phones').hasAttribute('aria-busy'));
  assert.equal(await statusCount(), readsBeforeHiddenRevoke + 1);
  assert.equal(await phoneCount.textContent(), '1 台', '已返回聊天时不重建隐藏的手机列表');
  assert.equal(await pairedPhones.locator('.phone-row').count(), 1);
  await settings.evaluate(() => { window.updateFixture.failure = 'status'; });
  await openSettings();
  await settings.waitForFunction(() => document.querySelector('#connection-summary').textContent === '无法读取桌面状态');
  assert.equal(await statusCount(), readsBeforeHiddenRevoke + 2);
  assert.equal(await phoneCount.innerText(), '0 台', '重开首读失败也应显示刚刚确认的撤销结果');
  assert.equal(await pairedPhones.locator('.phone-row').count(), 0);
  assert.equal(await settings.locator('#relay-no-phones').isVisible(), true);
  assert.deepEqual(await revokeCalls(), [...beforeHiddenRevoke, phoneIds[1], phoneIds[1]]);
  results.push({ id: 'HOST-073', scenario: 'revoke-after-return-restores-latest-phones-before-reopen-retry', status: 'passed' });

  await settings.locator('[data-setting="updates"]').click();
  const releasePreview = settings.locator('#release-preview');
  const releaseSummary = releasePreview.locator('summary');
  const releaseDate = settings.locator('#release-date');
  const releaseNotes = settings.locator('#release-notes');
  assert.equal(await releasePreview.isVisible(), false);
  const beforeRelease = await statusCount();
  const publishedDate = await settings.evaluate(() => {
    const publishedAt = '2026-01-02T12:00:00Z';
    window.updateFixture.status.release = { version: '0.3.29', notes: '首次更新说明', publishedAt };
    return new Date(publishedAt).toLocaleDateString();
  });
  await settings.clock.runFor(2500);
  assert.equal(await releaseSummary.innerText(), 'v0.3.29 更新内容');
  await releaseSummary.click();
  assert.equal(await releaseDate.isVisible(), true);
  assert.equal(await releaseDate.innerText(), '发布于 ' + publishedDate);
  assert.equal(await releaseNotes.innerText(), '首次更新说明');
  await releaseSummary.click();
  const longReleaseNotes = '修订后的更新说明\n'.repeat(128) + '说明末行';
  await settings.evaluate(notes => {
    Object.assign(window.updateFixture.status.release, { notes, publishedAt: null });
  }, longReleaseNotes);
  await settings.clock.runFor(2500);
  assert.equal(await releasePreview.evaluate(details => details.open), false, '同版本说明变化时保持折叠');
  await releaseSummary.click();
  assert.equal(await releasePreview.evaluate(details => details.open), true);
  assert.equal(await releaseDate.evaluate(date => date.hidden), true);
  assert.equal(await releaseDate.textContent(), '');
  assert.equal(await releaseNotes.isVisible(), true);
  assert.equal(await releaseNotes.innerText(), longReleaseNotes);
  assert.equal(await statusCount(), beforeRelease + 2, '两轮状态读取已带回说明，展开和折叠不额外查询');
  results.push({ id: 'UPDATE-012', scenario: 'collapsed-release-refreshes-same-version-notes-and-clears-date', status: 'passed' });

  await releaseSummary.click();
  const checkUpdate = settings.locator('#check-update');
  const install = settings.locator('#apply-update');
  const installError = '合成切换版本失败';
  const beforeInstall = await settings.evaluate(() => window.updateFixture.calls.length);
  const prepareUpdate = async () => {
    await checkUpdate.click();
    await settings.evaluate(() => {
      const fixture = window.updateFixture;
      fixture.status.update = { phase: 'ready', version: '0.3.29', message: '更新已下载并通过校验。' };
      fixture.resolve(structuredClone(fixture.status));
    });
    await install.waitFor();
    assert.equal(await install.isEnabled(), true);
  };
  await prepareUpdate();
  const beforeApply = await statusCount();
  await settings.evaluate(message => {
    const fixture = window.updateFixture;
    fixture.hold = 'apply_update';
    fixture.failure = 'apply_update';
    fixture.failureMessage = message;
  }, installError);
  await install.click();
  assert.equal(await install.getAttribute('aria-busy'), 'true');
  assert.equal(await install.isDisabled(), true);
  assert.equal(await checkUpdate.isDisabled(), true);
  await install.evaluate(button => button.click());
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), beforeApply, '安装命令在途时暂停状态轮询');
  await settings.evaluate(message => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'error', message };
    fixture.finish();
  }, installError);
  const installNotice = settings.locator('#update-status.error-text');
  await installNotice.waitFor();
  assert.equal(await installNotice.innerText(), installError);
  assert.equal(await install.getAttribute('aria-busy'), null);
  assert.equal(await settings.getByText(installError, { exact: true }).count(), 1);
  const retryEnabledBeforeRead = await install.isVisible() && await install.isEnabled();
  assert.equal(await install.isVisible(), false, '切换失败立即撤下旧安装入口');
  assert.equal(await checkUpdate.innerText(), '重试更新');
  await settings.clock.runFor(2500);
  assert.equal(await settings.locator('#update-status.error-text').innerText(), installError);
  assert.equal(await install.isVisible(), false);
  assert.equal(await checkUpdate.isEnabled(), true);
  await prepareUpdate();
  assert.equal(await installNotice.isVisible(), false);
  assert.equal(await checkUpdate.innerText(), '检查更新');
  assert.deepEqual(await settings.evaluate(start => window.updateFixture.calls.slice(start), beforeInstall),
    ['check_update', 'apply_update', 'status', 'check_update'], '一次安装失败后手动检查只恢复安装入口，不自动安装');
  results.push({ id: 'UPDATE-004', scenario: 'install-failure-refresh-and-manual-recheck', retryEnabledBeforeRead, status: 'passed' });

  await settings.goto(origin);
  await settings.locator('.boot').waitFor({ state: 'detached' });
  await openSettings();
  await settings.locator('#open-settings').click();
  await relayUrl.fill('https://mobile.example.com');
  await settings.locator('#save-relay').click();
  await settings.locator('#open-home').click();
  for (const background of [false, true]) {
    const beforeHidden = await statusCount();
    const beforeInvite = await inviteCount();
    await settings.evaluate(() => { window.updateFixture.hold = 'link_relay_desktop'; });
    await linkPhone.click();
    if (background) await setSettingsHidden(true);
    else {
      await settings.keyboard.press('Escape');
      await settings.locator('#management').waitFor({ state: 'hidden' });
    }
    await settings.evaluate(() => window.updateFixture.finish());
    await settings.clock.runFor(5000);
    assert.equal(await statusCount(), beforeHidden, '邀请返回时设置已不可见，无需额外读取');
    if (background) await setSettingsHidden(false);
    else await openSettings();
    await copyRelay.waitFor();
    assert.equal(await statusCount(), beforeHidden + 1);
    assert.equal(await inviteCount(), beforeInvite + 1);
  }
  results.push({ id: 'HOST-054', scenario: 'invite-ready-while-hidden-confirms-once-on-return', status: 'passed' });

  for (const lateFailure of [false, true]) {
    const beforeRenew = await statusCount();
    const beforeInvite = await inviteCount();
    await settings.evaluate(fail => {
      window.updateFixture.hold = 'status';
      if (fail) window.updateFixture.failure = 'status';
    }, lateFailure);
    await linkPhone.focus();
    await settings.keyboard.press('Enter');
    await settings.keyboard.press('Enter');
    assert.equal(await inviteCount(), beforeInvite + 1, '确认未返回时连续按键不重复生成');
    assert.equal(await statusCount(), beforeRenew + 1);
    assert.equal(await copyRelay.isVisible(), false);
    await settings.keyboard.press('Escape');
    await settings.locator('#management').waitFor({ state: 'hidden' });
    if (!lateFailure) await settings.evaluate(() => { window.updateFixture.failure = 'status'; });
    await openSettings();
    assert.equal(await statusCount(), beforeRenew + 2, '重开立即确认，不等旧读取');
    await settings.locator('#open-home').focus();
    await settings.clock.runFor(1000);
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-home');
    assert.equal(await copyRelay.isVisible(), lateFailure, '只能使用本次重开的确认结果');
    assert.equal(await connectionError.count(), lateFailure ? 0 : 1);
    await settings.clock.runFor(1500);
    assert.equal(await statusCount(), beforeRenew + 3, '旧确认不重置新轮询计时');
    assert.equal(await connectionError.count(), 0);
    assert.equal(await copyRelay.isVisible(), true);
    assert.equal(await inviteCount(), beforeInvite + 1);
  }
  results.push({ id: 'HOST-055', scenario: 'reopen-discards-late-invite-confirmation-without-resetting-poll', status: 'passed' });

  for (const updateFirst of [false, true]) {
    const beforeStatus = await statusCount();
    const beforeReopen = await settings.evaluate(() => window.updateFixture.calls.length);
    await settings.evaluate(() => { window.updateFixture.hold = 'link_relay_desktop'; });
    await linkPhone.click();
    await settings.keyboard.press('Escape');
    await settings.locator('#management').waitFor({ state: 'hidden' });
    await settings.evaluate(fail => {
      const fixture = window.updateFixture;
      fixture.hold = 'status';
      if (fail) fixture.failure = 'status';
      fixture.finish();
    }, updateFirst);
    await settings.locator('#link-phone[aria-disabled="true"]').waitFor({ state: 'attached' });
    await openSettings();
    await settings.locator('[data-setting="updates"]').click();
    await checkUpdate.click();
    assert.deepEqual(await settings.evaluate(start => window.updateFixture.calls.slice(start), beforeReopen),
      ['link_relay_desktop', 'set_workspace_panel', 'set_workspace_panel', 'status', 'check_update'],
      '重开已在确认二维码，检查更新立即开始且不重复读取');
    if (!updateFirst) {
      await settings.evaluate(() => window.updateFixture.finish());
      assert.equal(await copyRelay.evaluate(control => control.hidden), false, '确认先到时无需等待更新结束');
      await settings.clock.runFor(2500);
      assert.equal(await settings.locator('#update-status').innerText(), '正在检查正式版本');
    }
    await settings.evaluate(() => {
      const fixture = window.updateFixture;
      fixture.status.update = { phase: 'current', message: '当前已是最新正式版本。' };
      fixture.resolve(structuredClone(fixture.status));
    });
    if (updateFirst) await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await checkUpdate.isEnabled(), true);
    await settings.locator('#open-home').click();
    assert.equal(await connectionError.count(), 0, '更新结果已确认邀请时忽略之前读取的迟到错误');
    assert.equal(await copyRelay.isVisible(), true);
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforeStatus + (updateFirst ? 2 : 3), '更新完成后保留一条轮询链');
  }
  results.push({ id: 'HOST-074', scenario: 'manual-update-reuses-reopened-invite-confirmation', status: 'passed' });

  for (const saveFails of [true, false]) {
    const beforeChange = await statusCount();
    const beforeInvite = await inviteCount();
    const beforeConfigure = (await saveRequests()).length;
    await settings.evaluate(() => {
      window.updateFixture.hold = 'status';
      window.updateFixture.status.sync = { state: 'partial', message: '旧的连接状态' };
    });
    await linkPhone.click();
    assert.equal(await statusCount(), beforeChange + 1);
    await settings.locator('#open-settings').click();
    await relayUrl.fill('https://new-host.example.com/');
    await settings.evaluate(fail => {
      window.updateFixture.status.sync = { state: 'connected', message: '当前连接状态' };
      if (fail) window.updateFixture.failure = 'configure_relay';
    }, saveFails);
    await settings.keyboard.press('Enter');
    assert.equal((await saveRequests()).length, beforeConfigure + 1);
    const afterSave = beforeChange + (saveFails ? 2 : 1);
    assert.equal(await statusCount(), afterSave, '仅保存失败时需要重新确认原地址的邀请');
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'relay-url');
    assert.equal(await relayUrl.inputValue(), saveFails ? 'https://new-host.example.com/' : 'https://new-host.example.com');
    assert.equal(await saveError.innerText(), saveFails ? '合成保存失败，请重试。' : '云连接已保存。');
    await settings.locator('#open-home').click();
    assert.equal(await settings.locator('#connection-summary').innerText(), '本机已连接', '旧确认不得覆盖保存后的状态');
    assert.equal(await copyRelay.isVisible(), saveFails);
    assert.equal(await linkPhone.isEnabled(), true);
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), afterSave + 1);
    assert.equal(await inviteCount(), beforeInvite + 1);
    if (saveFails) {
      await copyRelay.click();
      assert.equal(await settings.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-' + (beforeInvite + 1));
    } else {
      assert.equal(await settings.locator('#relay-invite').isVisible(), false);
      await linkPhone.click();
      await copyRelay.waitFor();
      assert.equal(await settings.locator('#mobile-address').innerText(), 'new-host.example.com');
    }
  }
  results.push({ id: 'HOST-056', scenario: 'address-save-supersedes-pending-qr-confirmation-and-keeps-only-valid-link', status: 'passed' });

  const focusAndErrorVisible = async (locator, message) => {
    const { visible, ...geometry } = await locator.evaluate(notice => {
      const panel = notice.closest('.settings-content');
      const bounds = panel.getBoundingClientRect();
      const focused = document.activeElement;
      const control = focused.getBoundingClientRect();
      const error = notice.getBoundingClientRect();
      const firstLineBottom = error.top + parseFloat(getComputedStyle(notice).lineHeight);
      const { scrollTop, scrollWidth, clientWidth } = panel;
      return {
        visible: scrollWidth <= clientWidth && control.top >= bounds.top && control.bottom <= error.top
          && firstLineBottom <= bounds.bottom,
        viewport: { width: innerWidth, height: innerHeight },
        focusId: focused.id,
        panel: { top: bounds.top, bottom: bounds.bottom, scrollTop, scrollWidth, clientWidth },
        field: { top: control.top, bottom: control.bottom },
        firstLine: { top: error.top, bottom: firstLineBottom },
      };
    });
    assert.equal(visible, true, `${message} ${JSON.stringify(geometry)}`);
  };
  const longSaveError = '合成云连接保存失败：' + 'x'.repeat(2048) + '错误末尾';
  const draft = { name: '  尚未保存  ', url: 'https://draft.example.com/' };
  for (const viewport of [{ width: 320, height: 640 }, { width: 874, height: 288 }]) {
    await settings.setViewportSize(viewport);
    await settings.locator('#open-settings').click();
    await relayName.fill(draft.name);
    await relayUrl.fill(draft.url);
    for (const input of [relayName, relayUrl]) {
      const before = (await saveRequests()).length;
      await input.focus();
      await settings.evaluate(message => {
        window.updateFixture.failureMessage = message;
        window.updateFixture.failure = 'configure_relay';
      }, longSaveError);
      await settings.keyboard.press('Enter');
      assert.equal(await input.evaluate(field => field === document.activeElement), true);
      assert.equal(await saveError.textContent(), longSaveError);
      await focusAndErrorVisible(saveError, '不主动滚动时，回焦字段和完整首行错误同时可见');
      await saveError.evaluate(notice => notice.scrollIntoView({ block: 'end' }));
      const position = await content.evaluate(panel => panel.scrollTop);
      const beforePoll = await statusCount();
      await settings.clock.runFor(2500);
      assert.equal(await statusCount(), beforePoll + 1);
      assert.equal(await content.evaluate(panel => panel.scrollTop), position, '轮询保留错误阅读位置');
      assert.equal(await saveError.evaluate(notice => {
        const bounds = notice.closest('.settings-content').getBoundingClientRect();
        const bottom = notice.getBoundingClientRect().bottom;
        return bottom > bounds.top && bottom <= bounds.bottom + 1;
      }), true, '错误末尾可随正文滚动到达');
      await general.click();
      await settings.locator('#open-settings').click();
      assert.equal(await saveError.textContent(), longSaveError);
      await settings.keyboard.press('Escape');
      await settings.locator('#management').waitFor({ state: 'hidden' });
      await openSettings();
      await settings.locator('#open-settings').click();
      assert.equal(await relayName.inputValue(), draft.name);
      assert.equal(await relayUrl.inputValue(), draft.url);
      assert.equal(await saveError.textContent(), longSaveError);
      assert.deepEqual((await saveRequests()).slice(before), [draft], '切换和重开不得重复保存');
    }
    await settings.locator('#save-relay').click();
    assert.equal(await settings.locator('#save-relay + #relay-notice').innerText(), '云连接已保存。');
  }
  results.push({ id: 'HOST-057', scenario: 'remote-enter-long-error-keeps-focus-reading-and-draft-through-reopen', status: 'passed' });

  await settings.setViewportSize({ width: 874, height: 288 });
  await settings.locator('#open-settings').click();
  const workspaceError = settings.locator('#workspace-feedback');
  const panelRequests = () => settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'set_workspace_panel').map(item => item.args.open));
  const failReturn = message => settings.evaluate(message => {
    window.updateFixture.failure = 'set_workspace_panel';
    window.updateFixture.failureMessage = message;
  }, message);
  const longReturnError = '合成返回聊天失败：' + 'x'.repeat(2048);
  const beforeReturn = (await panelRequests()).length;
  const beforeDraft = (await saveRequests()).length;
  await relayUrl.fill('https://unsaved-host.example.com/');
  await relayUrl.evaluate(input => input.scrollIntoView({ block: 'end' }));
  await failReturn(longReturnError);
  await settings.evaluate(() => { window.updateFixture.hold = 'set_workspace_panel'; });
  await settings.keyboard.press('Escape');
  await settings.keyboard.press('Escape');
  await settings.evaluate(() => window.updateFixture.finish());
  assert.deepEqual((await panelRequests()).slice(beforeReturn), [false]);
  assert.equal(await workspaceError.textContent(), longReturnError);
  assert.equal(await relayUrl.evaluate(input => {
    const bounds = input.closest('.settings-content').getBoundingClientRect();
    const rect = input.getBoundingClientRect();
    return document.activeElement === input && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  }), true, '顶部错误出现后，原本可见的输入焦点不能被挤出短窗');
  await content.evaluate(panel => { panel.scrollTop = 0; });
  await workspaceError.evaluate(notice => { notice.scrollTop = 80; });
  await failReturn(longReturnError);
  await settings.keyboard.press('Escape');
  await settings.clock.runFor(2500);
  assert.equal(await workspaceError.evaluate(notice => notice.scrollTop), 80);
  assert.equal(await content.evaluate(panel => panel.scrollTop), 0, '主动滚离焦点后不跳回输入框');
  await failReturn('新的失败原因：' + longReturnError);
  await settings.keyboard.press('Escape');
  assert.equal(await workspaceError.evaluate(notice => notice.scrollTop), 0);
  assert.equal(await relayUrl.inputValue(), 'https://unsaved-host.example.com/');
  assert.equal((await saveRequests()).length, beforeDraft, '返回失败和重试均不提交草稿');
  await settings.keyboard.press('Escape');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual((await panelRequests()).slice(beforeReturn), [false, false, false, false]);
  assert.equal(await workspaceError.textContent(), '');
  const afterReturn = await statusCount();
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), afterReturn);
  results.push({ id: 'HOST-058', scenario: 'failed-return-keeps-visible-field-draft-and-separate-reading-positions', status: 'passed' });

  const restartDialog = settings.locator('#restart-reminder');
  const acknowledged = () => settings.evaluate(() => localStorage.getItem('codex-mobile-desktop-restart-notice'));
  await openSettings();
  await settings.evaluate(() => { window.updateFixture.status.sync = { state: 'connecting', message: '正在连接' }; });
  await settings.clock.runFor(2500);
  await settings.keyboard.press('Escape');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  const beforeReminder = (await panelRequests()).length;
  await settings.evaluate(() => {
    window.updateFixture.status.sync = { state: 'error', message: '合成重开提示', restartRequired: true };
    window.updateFixture.failure = 'set_workspace_panel';
  });
  await settings.clock.runFor(2500);
  assert.deepEqual((await panelRequests()).slice(beforeReminder), [true]);
  assert.equal(await settings.locator('#management').isVisible(), false);
  assert.equal(await restartDialog.evaluate(dialog => dialog.open), false, '已有聊天时不在隐藏的宿主页弹出提醒');
  assert.equal(await acknowledged(), null);
  await openSettings();
  await restartDialog.waitFor();
  await settings.keyboard.press('Escape');
  await restartDialog.waitFor({ state: 'hidden' });
  assert.equal(await acknowledged(), 'acknowledged');
  assert.equal(await settings.locator('#connection-page').isVisible(), true);
  assert.deepEqual((await panelRequests()).slice(beforeReminder), [true, true], '关闭提醒不退出设置');
  results.push({ id: 'HOST-059', scenario: 'failed-panel-open-defers-first-reminder-until-settings-reopen', status: 'passed' });

  await settings.evaluate(() => localStorage.removeItem('codex-mobile-desktop-restart-notice'));
  await settings.setViewportSize({ width: 320, height: 640 });
  await settings.goto(origin + '/?restart-required&panel-failure');
  await restartDialog.waitFor();
  assert.equal(await settings.locator('.boot').count(), 0);
  assert.equal(await settings.locator('#connection-page').isVisible(), true);
  assert.equal(await workspaceError.isVisible(), true);
  assert.deepEqual(await panelRequests(), [true]);
  assert.equal(await settings.evaluate(() => window.updateFixture.calls.includes('open_workspace')), false);
  await settings.keyboard.press('Escape');
  await restartDialog.waitFor({ state: 'hidden' });
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-chat');
  await settings.keyboard.press('Enter');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual(await settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'open_workspace').map(item => item.args.target)), ['local']);
  const afterStartup = await statusCount();
  await settings.clock.runFor(5000);
  assert.equal(await statusCount(), afterStartup);
  results.push({ id: 'HOST-060', scenario: 'initial-panel-failure-leaves-first-reminder-and-local-chat-reachable', status: 'passed' });

  await settings.goto(origin + '/?workspace-failure');
  await settings.locator('#connection-page').waitFor();
  assert.equal(await statusCount(), 1);
  assert.equal(await workspaceError.isVisible(), true);
  assert.equal(await settings.locator('#open-home[aria-current="page"]').isEnabled(), true);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-chat');
  await settings.keyboard.press('Enter');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual(await settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'open_workspace').map(item => item.args.target)), ['local', 'local']);
  assert.deepEqual(await panelRequests(), [true], '首次打开本机失败后，返回聊天应重试打开本机');
  assert.equal(await workspaceError.textContent(), '');
  results.push({ id: 'HOST-071', scenario: 'initial-local-workspace-failure-mounts-settings-and-allows-keyboard-retry', status: 'passed' });

  await settings.goto(origin + '/?workspace-failure&panel-failure');
  await settings.locator('#connection-page').waitFor();
  assert.equal(await workspaceError.isVisible(), true);
  assert.match(await workspaceError.textContent(), /合成本机工作区打开失败/);
  assert.match(await workspaceError.textContent(), /设置面板打开失败/);
  assert.equal(await settings.locator('#open-home[aria-current="page"]').isEnabled(), true);
  assert.equal(await settings.evaluate(() => document.activeElement.id), 'open-chat');
  assert.equal(errors.length, 0, '设置面板失败不能产生未处理拒绝');
  await settings.keyboard.press('Enter');
  await settings.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual(await settings.evaluate(() => window.updateFixture.requests
    .filter(item => item.command === 'open_workspace').map(item => item.args.target)), ['local', 'local']);
  assert.deepEqual(await panelRequests(), [true], '双失败只尝试一次面板切换');
  assert.equal(await workspaceError.textContent(), '');
  results.push({ id: 'HOST-071-panel', scenario: 'initial-local-and-panel-failure-mounts-settings-and-allows-keyboard-retry', status: 'passed' });

  await settings.goto(origin);
  await settings.locator('.boot').waitFor({ state: 'detached' });
  await openSettings();
  const checkStableConnection = async control => {
    await control.focus();
    const beforeStable = await statusCount();
    const observation = await settings.locator('#connection-page').evaluateHandle(panel => {
      const changes = [];
      const observer = new MutationObserver(records => {
        for (const record of records) changes.push([record.target.id, record.attributeName ?? record.type]);
      });
      observer.observe(panel, { subtree: true, childList: true, characterData: true, attributeFilter: ['hidden', 'disabled'] });
      return () => {
        observer.disconnect();
        return changes;
      };
    });
    await settings.clock.runFor(5000);
    assert.equal(await statusCount(), beforeStable + 2);
    assert.deepEqual(await observation.evaluate(stop => stop()), [], '相同结果不重写连接正文、显示或禁用属性');
    await observation.dispose();
    assert.equal(await control.evaluate(button => button === document.activeElement), true);
  };
  await checkStableConnection(linkPhone);
  await settings.evaluate(() => {
    const { status } = window.updateFixture;
    status.sync = { state: 'connecting', message: '正在连接' };
    status.relay.url = 'https://mobile.example.com';
    status.relay.state = 'online';
    status.relay.phones = [{ id: 'synthetic-phone', name: '隔离手机', pairedAt: Date.now() }];
  });
  await settings.clock.runFor(2500);
  await linkPhone.click();
  await copyRelay.waitFor();
  await checkStableConnection(copyRelay);
  results.push({ id: 'HOST-061', scenario: 'stable-connection-polls-keep-text-visibility-and-controls-unchanged', status: 'passed' });

  const inviteNotice = settings.locator('#relay-access #notice');
  for (const resume of [true, false]) {
    const beforeRenewal = await inviteCount();
    const beforePoll = await statusCount();
    await settings.evaluate(() => {
      window.updateFixture.hold = 'link_relay_desktop';
      window.updateFixture.failure = 'link_relay_desktop';
    });
    await linkPhone.focus();
    await settings.keyboard.press('Enter');
    if (resume) await setSettingsHidden(true);
    await settings.clock.runFor(65_000);
    if (resume) {
      await setSettingsHidden(false);
      assert.equal(await settings.locator('#relay-invite').isVisible(), false, '刷新尚未结束，恢复前台也要撤下旧码');
      assert.equal(await copyRelay.isVisible(), false);
      assert.equal(await linkPhone.isDisabled(), true);
      assert.match(await inviteNotice.innerText(), /正在打开二维码/);
    }
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await statusCount(), beforePoll, '过期处理不在生成期间或失败后另发确认');
    assert.equal(await inviteCount(), beforeRenewal + 1);
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
    assert.equal(await copyRelay.isVisible(), false);
    assert.match(await inviteResult.innerText(), /二维码已过期/);
    assert.equal(await inviteNotice.innerText(), '合成二维码生成失败', '旧码过期不能覆盖刷新失败');
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforePoll + 1);
    assert.equal(await inviteNotice.isVisible(), true);
    await settings.keyboard.press('Enter');
    await copyRelay.waitFor();
    assert.equal(await inviteCount(), beforeRenewal + 2);
    assert.equal(await statusCount(), beforePoll + 2);
    assert.equal(await inviteNotice.isVisible(), false);
    assert.equal(await inviteResult.isVisible(), false);
  }
  results.push({ id: 'HOST-062', scenario: 'expired-qr-during-renewal-keeps-progress-error-and-explicit-retry', status: 'passed' });

  for (const expired of [true, false]) {
    const beforeConfirm = await statusCount();
    const beforeGenerate = await inviteCount();
    await settings.evaluate(() => { window.updateFixture.hold = 'status'; });
    await linkPhone.focus();
    await settings.keyboard.press('Enter');
    assert.equal(await statusCount(), beforeConfirm + 1);
    assert.equal(await inviteResult.isVisible(), false);
    if (expired) {
      await settings.clock.runFor(65_000);
    } else {
      await setSettingsHidden(true);
      await settings.evaluate(() => { window.updateFixture.status.relay.linkExpiresAt = null; });
      await setSettingsHidden(false);
      assert.equal(await statusCount(), beforeConfirm + 2);
    }
    await settings.evaluate(() => window.updateFixture.finish());
    assert.equal(await inviteResult.isVisible(), true);
    assert.match(await inviteResult.innerText(), expired ? /二维码已过期/ : /二维码已失效/);
    assert.equal(await settings.locator('#relay-invite').isVisible(), false);
    assert.equal(await copyRelay.isVisible(), false);
    assert.equal(await linkPhone.isEnabled(), true);
    assert.equal(await settings.evaluate(() => document.activeElement.id), 'link-phone');
    await settings.clock.runFor(2500);
    assert.equal(await statusCount(), beforeConfirm + (expired ? 2 : 3));
    assert.equal(await inviteCount(), beforeGenerate + 1, '确认已失效时不自动重新生成');
    await settings.keyboard.press('Enter');
    await copyRelay.waitFor();
    assert.equal(await inviteCount(), beforeGenerate + 2);
    assert.equal(await inviteResult.isVisible(), false);
  }
  results.push({ id: 'HOST-063', scenario: 'first-qr-confirmation-after-expiry-or-invalidation-explains-explicit-retry', status: 'passed' });

  await settings.setViewportSize({ width: 874, height: 288 });
  await general.click();
  const longStartupError = '合成登录启动写入失败：' + 'x'.repeat(2048);
  for (const readFails of [false, true]) {
    const before = (await startupCalls()).length;
    await settings.evaluate(message => { window.updateFixture.failureMessage = message; }, longStartupError);
    await startFailedWrite();
    await settings.evaluate(fail => {
      if (fail) window.updateFixture.failure = 'get_autostart';
      window.updateFixture.finish();
    }, readFails);
    assert.equal(await settings.evaluate(() => document.activeElement.id), readFails ? 'retry-autostart' : 'launch-on-login');
    assert.ok((await startupHint.textContent()).includes(longStartupError));
    await focusAndErrorVisible(startupHint, '短窗中开关或重试入口与错误首行同时可见');
    await startupHint.click({ position: { x: 8, y: 8 } });
    assert.equal(await startupSwitch.isChecked(), false);
    assert.deepEqual((await startupCalls()).slice(before), [true, 'read'], '点击错误文字不切换系统自启');
    if (readFails) {
      await retryStartup.click();
      assert.equal(await startupHint.isVisible(), false);
      assert.deepEqual((await startupCalls()).slice(before), [true, 'read', 'read']);
    }
  }
  await settings.locator('#startup-title').click();
  assert.equal(await startupSwitch.isChecked(), true, '标题仍属于开关的点击范围');
  results.push({ id: 'HOST-064', scenario: 'autostart-long-errors-keep-controls-visible-and-do-not-toggle-login', status: 'passed' });

  await settings.locator('#open-home').click();
  await settings.evaluate(() => {
    window.updateFixture.status.sync = { state: 'error', message: '合成重开提示', restartRequired: true };
  });
  await settings.clock.runFor(2500);
  assert.equal(await restartDialog.isVisible(), false, '已确认的提醒只手动打开');
  const beforeManual = (await panelRequests()).length;
  for (const connected of [false, true]) {
    await reconnect.focus();
    await settings.keyboard.press('Enter');
    await restartDialog.waitFor();
    if (connected) {
      await settings.evaluate(() => { window.updateFixture.status.sync = { state: 'connected', message: '已连接' }; });
      await settings.clock.runFor(2500);
      assert.equal(await reconnect.isVisible(), false);
    }
    await settings.keyboard.press(connected ? 'Escape' : 'Enter');
    await restartDialog.waitFor({ state: 'hidden' });
    await settings.locator(connected ? '#connection-summary:focus' : '#retry-sync:focus').waitFor();
    assert.equal((await panelRequests()).length, beforeManual);
  }
  assert.equal(await settings.evaluate(() => window.updateFixture.calls.includes('retry_sync')), false);
  results.push({ id: 'HOST-065', scenario: 'manual-reminder-restores-button-or-summary-after-connection-recovery', status: 'passed' });
  await settingsContext.close();

  const loginContext = await desktopContext();
  const login = await loginContext.newPage();
  login.setDefaultTimeout(10_000);
  login.on('pageerror', error => errors.push(error.message));
  await login.clock.install();
  await login.goto(origin);
  await login.waitForFunction(() => window.updateFixture.calls.includes('open_workspace'));
  await login.evaluate(() => {
    window.updateFixture.status.relay = { state: 'unlinked', url: 'https://codex.example', name: '合成电脑', linkExpiresAt: null, phones: [] };
    window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } }));
  });
  await login.locator('#connection-page').waitFor();
  await login.clock.runFor(2500);
  await login.locator('#login-account').click();
  await login.locator('#account-login-qr').waitFor();
  assert.equal(await login.locator('#login-account').isDisabled(), true);
  await login.locator('#cancel-account-login').click();
  await login.locator('#account-login-qr').waitFor({ state: 'hidden' });
  await login.locator('#login-account').click();
  await login.evaluate(() => { window.updateFixture.failure = 'poll_relay_login'; });
  await login.clock.runFor(2100);
  assert.match(await login.locator('#account-login-state').innerText(), /可取消后重新登录/);
  await login.evaluate(() => { window.updateFixture.loginApproved = true; });
  await login.clock.runFor(2100);
  await login.getByText('已登录，可从聊天中的电脑名称切换电脑。', { exact: true }).waitFor();
  await login.locator('#logout-account').click();
  await login.getByText('已退出账号。本机聊天和文件保留。', { exact: true }).waitFor();
  assert.equal(await login.locator('#logout-account').isVisible(), false);
  assert.equal(await login.evaluate(() => window.updateFixture.calls.filter(call => call === 'cancel_relay_login').length), 1);
  results.push({ id: 'AUTH-GH-003', scenario: 'desktop-login-cancel-retry-return-logout', status: 'passed' });
  await loginContext.close();

  assert.deepEqual(errors, [], '桌面更新页面不能产生未处理异常');
} catch (error) {
  results.push({ status: 'failed', error: error.stack || String(error) });
  throw error;
} finally {
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-update-result.png') });
  const calls = await page.evaluate(() => window.updateFixture?.calls || []);
  fs.writeFileSync(path.join(output, 'desktop-update-report.json'), JSON.stringify({ environment: 'Docker Chromium; synthetic Tauri invoke only', results, errors, calls }, null, 2));
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
console.log(`Docker desktop update regression: ${results.length} passed; artifacts: ${output}`);
