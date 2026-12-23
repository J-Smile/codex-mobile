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
const context = await browser.newContext({ viewport: { width: 1120, height: 820 }, reducedMotion: 'reduce', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36' });
await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
await context.addInitScript(() => {
  const status = {
    version: '0.3.28', service: { running: true, error: null },
    sync: { state: 'connected', message: '模拟已连接' }, runtime: { ready: true, message: '隔离测试' },
    relay: { state: 'disabled', url: '', name: '', hasToken: false, linkExpiresAt: null, phones: [] },
    desktopLaunch: { supported: true, enabled: false, message: '首次启用后重开一次 Codex，以后可按任意顺序打开。关闭仅撤销后续启动配置。' },
    config: { port: 9989, bind: '127.0.0.1', publicUrl: '', autoStart: false },
    update: { phase: 'idle', message: '准备检查' },
    updateSettings: { version: '0.3.28', mode: 'automatic' }, release: null,
  };
  const fixture = window.updateFixture = { status, calls: [], requests: [], resolve: null, reject: null, failure: new URL(location.href).searchParams.has('status-failure') ? 'status' : '', startup: false, clipboard: '' };
  const catalog = {
    enabled: false, defaultId: 'first', received: false, conflict: false,
    channels: [
      { id: 'first', name: '开发', base: 'https://one.example.com/v1', bound: 2, keys: [{ id: 'k1', name: 'Key 1', bound: 2 }], defaultKeyId: 'k1', roundRobin: false },
      { id: 'second', name: '评审', base: 'https://two.example.com/v1', bound: 0, keys: [{ id: 'k2', name: 'Key 1', bound: 0 }], defaultKeyId: 'k2', roundRobin: false },
      { id: 'legacy-first', name: '合成备用', base: 'https://backup.example/v1', needsKey: true, bound: 0, keys: [], defaultKeyId: '', roundRobin: false },
      { id: 'legacy-second', name: '工作台', base: 'https://backup.example/v1', needsKey: true, bound: 0, keys: [], defaultKeyId: '', roundRobin: false },
    ],
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { fixture.clipboard = text; } } });
  window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
    fixture.calls.push(command);
    fixture.requests.push({ command, args });
    if (command === 'plugin:window|is_maximized') return !!fixture.maximized;
    if (command === 'plugin:window|toggle_maximize') { fixture.maximized = !fixture.maximized; window.dispatchEvent(new Event('resize')); return; }
    if (command === 'plugin:window|minimize' || command === 'plugin:window|close') return;
    if (fixture.failure === command) { fixture.failure = ''; throw new Error('合成保存失败，请重试。'); }
    if (command === 'status') return structuredClone(status);
    if (command === 'channels') {
      if (args.change.action === 'ccSwitch') {
        if (!args.change.selected) return [
          { id: 'backup', name: '合成备用', base: 'https://backup.example/v1', reason: null },
          { id: 'work', name: '工作台', base: 'https://backup.example/v1', reason: null },
          { id: 'unsupported', name: '开发', base: '', reason: '协议或认证方式不兼容' },
        ];
        const plan = [{ targetId: 'legacy-first', name: '合成备用', base: 'https://backup.example/v1', entries: args.change.selected,
          merge: [{ id: 'legacy-second', name: '工作台' }], retain: [] }];
        if (!args.change.confirmation) return plan;
        if (JSON.stringify(args.change.confirmation) !== JSON.stringify(plan)) throw new Error('确认内容不符');
        const destination = catalog.channels.find(row => row.id === 'legacy-first');
        destination.needsKey = false;
        destination.defaultKeyId = 'backup-key';
        destination.keys = [{ id: 'backup-key', name: '合成备用', bound: 0 }, { id: 'work-key', name: '工作台', bound: 0, pending: true }];
        catalog.channels = catalog.channels.filter(row => row.id !== 'legacy-second');
      }
      if (args.change.action === 'threads') return [
        { id: 'sample-thread', title: '更新界面', project: '工作台', active: fixture.activityUnavailable ? null : true },
        { id: 'archived-thread', title: '旧聊天', project: '工作台', archived: true },
      ];
      if (args.change.action === 'default') catalog.defaultId = args.change.id;
      if (args.change.action === 'save' && args.change.id) {
        const channel = catalog.channels.find(item => item.id === args.change.id);
        channel.keys = args.change.keys.filter(item => !item.remove).map((item, index) => {
          const id = item.id || 'added-' + index;
          if (item.default) channel.defaultKeyId = id;
          return { id, name: item.name, bound: channel.keys.find(key => key.id === id)?.bound || 0 };
        });
        channel.roundRobin = args.change.roundRobin;
      }
      if (args.change.action === 'enable' || args.change.action === 'disable') {
        if (fixture.channelBlock) throw new Error(fixture.channelBlock);
        catalog.enabled = args.change.action === 'enable';
      }
      return structuredClone(catalog);
    }
    if (command === 'open_workspace' && fixture.holdWorkspace) return new Promise(resolve => { fixture.finishWorkspace = resolve; });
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
    if (command === 'start_service') {
      status.service.running = command === 'start_service';
      return structuredClone(status);
    }
    if (command === 'retry_sync') { status.sync = { state: 'connecting', message: '正在连接…' }; return structuredClone(status); }
    if (command === 'link_relay_desktop') {
      status.service.running = true;
      status.relay.linkExpiresAt = Date.now() + 60_000;
      return { link: status.relay.url + '/?invite=synthetic-cloud-pairing', expiresAt: status.relay.linkExpiresAt };
    }
    if (command === 'check_update') {
      status.update = { phase: 'checking', stage: 'checking', message: '正在检查正式版本' };
      return new Promise((resolve, reject) => { fixture.resolve = resolve; fixture.reject = reject; });
    }
    throw new Error('未预期的桌面命令：' + command);
  } };
});
const page = await context.newPage();
page.setDefaultTimeout(10_000);
page.on('pageerror', error => errors.push(error.message));
const lastTheme = client => client.evaluate(() => window.updateFixture.requests.findLast(item => item.command === 'set_workspace_theme')?.args);
const lightCaption = [[249, 249, 251], [28, 32, 36]];
const darkCaption = [[17, 17, 19], [237, 238, 240]];
const dopamineCaption = [[255, 254, 245], [32, 33, 31]];
try {
  await page.clock.install();
  await page.goto(origin);
  await page.waitForFunction(() => window.updateFixture.requests.some(item => item.command === 'open_workspace'));
  assert.equal(await page.locator('.desktop-toolbar').count(), 0);
  assert.equal(await page.locator('#management').isVisible(), false);
  assert.deepEqual(await lastTheme(page), { theme: 'system', caption: lightCaption }, '首次进入聊天就同步标题栏颜色');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
  await page.locator('#connection-page').waitFor();
  assert.deepEqual(await page.locator('[data-setting]').allTextContents(), ['手机连接', '本机用量', '远程访问', '渠道', '通用', '外观', '软件更新']);
  assert.equal(await page.locator('#open-home').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('#settings-computers, #workspace-local, #workspace-remote').count(), 0);
  results.push({ id: 'HOST-019', scenario: 'gear-opens-settings-with-all-client-destinations', status: 'passed' });
  assert.deepEqual(await page.evaluate(() => window.updateFixture.requests.find(item => item.command === 'open_workspace')?.args), { target: 'local', theme: 'system' });
  assert.equal(await page.locator('.sidebar').count(), 0);
  const categories = page.getByRole('toolbar', { name: '设置分类' });
  await categories.locator('[data-setting="remote"]').focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.dataset.setting === 'channels');
  await page.keyboard.press('Enter');
  const forwarding = page.getByRole('switch', { name: '启用转发' });
  await forwarding.click();
  await page.locator('.channel-confirm').getByText('取消').click();
  assert.equal(await forwarding.isChecked(), false);
  assert.deepEqual(await page.evaluate(() => window.updateFixture.requests.filter(x => x.command === 'channels').map(x => x.args.change.action)), ['list']);
  assert.equal(await page.locator('#default-channel').count(), 0);
  const openImport = page.getByRole('button', { name: '从 CC Switch 导入' });
  await openImport.click();
  await page.getByText('协议或认证方式不兼容').waitFor();
  assert.equal(await page.getByRole('checkbox', { name: /开发/ }).isDisabled(), true);
  const selectAll = page.getByRole('checkbox', { name: '全选可导入渠道' });
  await selectAll.check();
  const reviewImport = page.getByRole('button', { name: '核对导入（2）' });
  await reviewImport.waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent.includes('从 CC Switch 导入'));
  await openImport.click();
  await page.getByRole('checkbox', { name: /合成备用/ }).check();
  await page.getByRole('checkbox', { name: /工作台/ }).check();
  await reviewImport.click();
  await page.getByText('合并后移除空渠道 · 工作台').waitFor();
  assert.equal(await page.evaluate(() => window.updateFixture.requests.some(row => row.args?.change?.confirmation)), false);
  await page.getByRole('button', { name: '返回选择' }).click();
  assert.equal(await page.getByRole('checkbox', { name: /工作台/ }).isChecked(), true);
  await reviewImport.click();
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')); window.updateFixture.failure = 'channels'; });
  const commit = page.getByRole('button', { name: '确认导入' });
  await commit.waitFor();
  await commit.click();
  await page.locator('#settings-channels [role=alert]').filter({ hasText: '合成保存失败' }).waitFor();
  await commit.click();
  await page.getByText('部分 Key 待填写').waitFor();
  const imported = await page.evaluate(() => window.updateFixture.requests.at(-1).args.change);
  assert.deepEqual(imported.selected, [
    { id: 'backup', name: '合成备用', base: 'https://backup.example/v1' },
    { id: 'work', name: '工作台', base: 'https://backup.example/v1' },
  ]);
  assert.deepEqual(imported.confirmation[0].merge, [{ id: 'legacy-second', name: '工作台' }]);
  assert.equal(await forwarding.isChecked(), false);
  assert.equal(await page.getByRole('button', { name: '编辑 工作台' }).count(), 0);
  await page.getByRole('button', { name: '编辑 合成备用' }).click();
  assert.equal(await page.locator('#channel-base').inputValue(), 'https://backup.example/v1');
  assert.deepEqual(await page.locator('.key-name').evaluateAll(rows => rows.map(row => row.value)), ['合成备用', '工作台']);
  assert.deepEqual(await page.locator('.key-value').evaluateAll(rows => rows.map(row => row.value)), ['', '']);
  assert.equal(await page.getByRole('button', { name: '设为默认 工作台' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isDisabled(), false);
  await page.keyboard.press('Escape');
  results.push({ id: 'CONTROL-032', scenario: 'local-channel-import-confirms-legacy-merge-and-keeps-pending-key', status: 'passed' });
  await page.getByRole('button', { name: '2 个对话', exact: true }).click();
  await page.getByText('已归档', { exact: true }).waitFor();
  await page.getByText('更新界面', { exact: true }).waitFor();
  await page.getByRole('button', { name: /更新界面.*进行中/ }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '添加渠道', exact: true }).click();
  await page.locator('#channel-base').fill('https://test.example.com/v1');
  assert.equal(await page.locator('#channel-name').inputValue(), 'test.example.com');
  await page.locator('#channel-name').fill('开发');
  await page.getByText('名称已使用').waitFor();
  await page.locator('#channel-base').fill('https://test.example.com/v1/responses');
  await page.getByText('请填写基础地址').waitFor();
  assert.equal(await page.locator('#channel-name').inputValue(), '开发');
  await page.locator('#channel-name').fill('合成渠道');
  await page.locator('#channel-base').fill('https://mock.example.com/v1');
  await page.locator('#channel-key').fill('synthetic-only');
  await page.evaluate(() => { window.updateFixture.failure = 'channels'; });
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('#settings-channels [role=alert]').filter({ hasText: '合成保存失败' }).waitFor();
  assert.equal(await page.locator('#channel-key').inputValue(), 'synthetic-only');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '编辑 开发' }).click();
  assert.equal(await page.locator('#channel-key').inputValue(), '');
  assert.equal(await page.locator('#channel-base').isEditable(), false);
  const addKey = page.getByRole('button', { name: '添加 Key', exact: true });
  const saveKeys = page.getByRole('button', { name: '保存', exact: true });
  await addKey.click();
  assert.equal(await saveKeys.isDisabled(), true);
  await page.locator('#channel-key-1').fill('duplicate-fixture');
  await addKey.click();
  await page.locator('#channel-key-2').fill('duplicate-fixture');
  await page.getByRole('radio', { name: '按顺序轮换' }).check();
  await page.getByRole('button', { name: '设为默认 Key 2', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: '移除 Key 1' }).count(), 0);
  await page.locator('#settings-channels').screenshot({ path: path.join(output, 'channel-keys-desktop.png') });
  await saveKeys.click();
  await page.getByText('3 把 Key · 轮换').waitFor();
  const changed = await page.evaluate(() => window.updateFixture.requests.findLast(row => row.args?.change?.action === 'save').args.change);
  assert.equal(changed.base, 'https://one.example.com/v1');
  assert.deepEqual(changed.keys.map(item => [item.key, item.default]), [['', false], ['duplicate-fixture', true], ['duplicate-fixture', false]]);
  await page.getByRole('button', { name: '编辑 开发' }).click();
  assert.deepEqual(await page.locator('.key-value').evaluateAll(rows => rows.map(row => row.value)), ['', '', '']);
  await page.getByRole('button', { name: '移除 Key 2' }).click();
  await page.getByRole('button', { name: '撤销移除' }).click();
  assert.equal(await page.locator('.key-value').count(), 3);
  await page.getByRole('radio', { name: '使用默认 Key' }).check();
  await page.getByRole('button', { name: '移除 Key 3' }).click();
  await saveKeys.click();
  await page.getByText('2 把 Key · 固定默认').waitFor();
  results.push({ id: 'CONTROL-033', scenario: 'channel-keys-edit-duplicates-undo-and-routing-mode', status: 'passed' });
  await page.getByRole('button', { name: '编辑 开发' }).click();
  await page.keyboard.press('Escape');
  const defaults = page.getByRole('button', { name: '评审的更多操作' });
  await defaults.click();
  await page.getByRole('menuitem', { name: '设为默认' }).waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '评审的更多操作');
  assert.equal(await page.locator('#settings-channels').isVisible(), true);
  await defaults.click();
  await page.getByRole('menuitem', { name: '设为默认' }).click();
  await page.getByRole('button', { name: '编辑 评审' }).getByText('默认', { exact: true }).waitFor();
  for (const [action, message] of [['启用转发', '有任务正在运行'], ['关闭转发', 'Codex 还有排队消息']]) {
    const enabled = action === '关闭转发';
    await page.evaluate(reason => { window.updateFixture.channelBlock = reason; }, message);
    await forwarding.click();
    await page.getByRole('button', { name: action, exact: true }).click();
    await page.locator('.startup-row + [role=alert]').filter({ hasText: message }).waitFor();
    assert.equal(await forwarding.isChecked(), enabled);
    assert.equal(await page.locator('.channel-confirm').count(), 0);
    assert.equal(await forwarding.isEnabled(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'channel-switch');
    assert.equal(await defaults.isEnabled(), true);
    if (enabled) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.locator('#channel-notice').waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => window.updateFixture.requests.filter(r => r.command === 'channels')
        .slice(-2).map(r => r.args.change.action)), ['disable', 'list']);
    }
    await page.getByRole('button', { name: '编辑 评审' }).click();
    await page.locator('#channel-name').waitFor();
    await page.keyboard.press('Escape');
    await page.evaluate(() => { window.updateFixture.channelBlock = ''; });
    await forwarding.click();
    await page.getByRole('button', { name: action, exact: true }).click();
    await page.locator(`#channel-switch[aria-checked="${!enabled}"]`).waitFor();
    assert.equal(await page.locator('#settings-channels [role=alert]').count(), 0);
  }
  results.push({ id: 'CONTROL-031', scenario: 'channel-switch-failure-unlocks-list-and-allows-explicit-retry', status: 'passed' });
  await page.evaluate(() => { window.updateFixture.activityUnavailable = true; });
  await page.getByRole('button', { name: '2 个对话', exact: true }).click();
  await page.getByRole('button', { name: /更新界面.*状态待核对/ }).click();
  await page.locator('#management').waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.updateFixture.requests.filter(r => r.command === 'open_workspace').at(-1).args),
    {target: 'local', theme: 'system', threadId: 'sample-thread'});
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
  await page.getByRole('button', { name: /更新界面/ }).waitFor();
  await page.keyboard.press('Escape');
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
  assert.equal(await page.locator('#sync-state').innerText(), '文字已连接，图片待接入');
  assert.equal(await page.locator('#connection-summary').innerText(), '文字已连接');
  assert.equal(await page.locator('#restart-reminder').isVisible(), false);
  await page.screenshot({ path: path.join(output, 'desktop-partial-connection.png') });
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
  await page.evaluate(() => { window.updateFixture.failure = 'configure_relay'; });
  await page.locator('#save-relay').click();
  assert.match(await page.locator('#notice').innerText(), /合成保存失败/);
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://mobile.example.com/');
  assert.equal(await page.locator('#save-relay').isEnabled(), true);
  await page.locator('#save-relay').click();
  assert.equal(await page.locator('#relay-url').inputValue(), 'https://mobile.example.com');
  await page.locator('#open-chat').click();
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
  assert.deepEqual(await workspaces(), [
    { target: 'local', theme: 'system' }, { target: 'local', theme: 'system', threadId: 'sample-thread' },
  ]);
  const beforeFailure = await panels();
  await page.evaluate(() => { window.updateFixture.failure = 'open_workspace'; });
  await navigate('workspace-local', 'remote', desktopId);
  assert.deepEqual((await workspaces()).at(-1), { target: 'remote', theme: 'system', desktopId });
  assert.deepEqual(await panels(), beforeFailure, '远程切换失败不能跳到设置');
  assert.equal(await page.locator('#management').isVisible(), false);
  await navigate('workspace-local', 'remote', desktopId);
  await navigate('workspace-remote', 'remote', desktopId);
  assert.equal((await workspaces()).length, 4, '远程目标仅由本机选择器启动');
  await navigate('workspace-remote', 'settings');
  await page.locator('#connection-page').waitFor();
  await page.locator('#open-chat').click();
  assert.deepEqual((await panels()).slice(-2), [true, false]);
  assert.equal((await workspaces()).length, 4, '从设置返回应恢复当前远程工作区');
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
  await page.evaluate(() => { window.updateFixture.holdWorkspace = true; });
  await page.locator('#open-chat').click();
  assert.equal(await page.locator('#open-settings').isDisabled(), true);
  assert.equal(await page.locator('#open-chat').isDisabled(), true);
  assert.deepEqual((await workspaces()).at(-1), { target: 'local', theme: 'system' }, '变更云地址后关闭的远程工作区不能再恢复');
  await page.evaluate(() => { window.updateFixture.holdWorkspace = false; window.updateFixture.finishWorkspace(null); });
  await page.locator('#management').waitFor({ state: 'hidden' });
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
  await page.evaluate(() => { window.updateFixture.status.sync = { state: 'error', message: '合成需要重开状态', restartRequired: true }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#restart-reminder').isVisible(), true);
  assert.match(await page.locator('#reminder-copy').innerText(), /任务结束后/);
  await page.screenshot({ path: path.join(output, 'desktop-first-reminder.png') });
  await page.getByRole('button', { name: '知道了', exact: true }).click();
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
  await page.emulateMedia({ colorScheme: 'dark' });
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
  await page.getByRole('radio', { name: '跟随系统', exact: true }).check();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-desktop-theme')), null);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.deepEqual(await lastTheme(page), { theme: 'system', caption: darkCaption });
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

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1000, height: 840 }, { width: 720, height: 580 }, { width: 390, height: 844 }, { width: 402, height: 874 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    assert.deepEqual(await page.locator('#management').boundingBox(), { x: 0, y: 0, ...viewport }, '设置应占满当前窗口，不能作为右侧分栏显示');
    for (const section of ['home', 'remote', 'channels', 'general', 'appearance', 'updates']) {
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
  await page.setViewportSize({ width: 390, height: 700 });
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
  results.push({ id: 'UI-037', scenario: 'settings-keyboard-direction-channel-select-and-cancel', status: 'passed' });
  await page.locator('#open-home').evaluate(button => button.click());
  await currentVisible();
  await page.setViewportSize({ width: 1000, height: 840 });
  await page.locator('#open-home').click();
  assert.equal(await page.locator('#open-home').getAttribute('aria-current'), 'page');
  await page.evaluate(() => { window.updateFixture.status.service = { running: false, error: '合成服务启动失败' }; });
  await page.clock.runFor(2500);
  assert.equal(await page.locator('#service-issue').isVisible(), true);
  await page.locator('#toggle-service').click();
  assert.equal(await page.locator('#service-issue').isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.updateFixture.calls.filter(command => ['pairing', 'rotate_key', 'diagnostics', 'save_config', 'set_desktop_launch', 'stop_service'].includes(command))), []);
  results.push({ id: 'HOST-010', scenario: 'service-recovery-without-removed-configuration-commands', status: 'passed' });
  await page.locator('#open-settings').click();
  await page.locator('#relay-url').fill('https://mobile.example.com');
  await page.locator('#save-relay').click();
  assert.equal(await page.evaluate(() => Object.hasOwn(window.updateFixture.requests.filter(r => r.command === 'configure_relay').at(-1).args, 'token')), false);
  await page.locator('#open-home').click();
  await page.locator('#link-phone').click();
  assert.equal(await page.locator('#relay-invite').isVisible(), true);
  assert.equal(await page.locator('#relay-qr').evaluate(el => el.width), 240);
  await page.locator('#copy-relay').click();
  assert.equal(await page.evaluate(() => window.updateFixture.clipboard), 'https://mobile.example.com/?invite=synthetic-cloud-pairing');
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(command => command === 'link_relay_desktop').length), 1);
  await page.clock.runFor(65_000);
  await page.locator('#relay-invite').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#relay-invite').isVisible(), false);
  assert.equal(await page.locator('#copy-relay').isVisible(), false);
  assert.match(await page.locator('#notice').innerText(), /二维码已过期/);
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
  assert.match(await page.locator('#notice').innerText(), /配对成功/);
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
  for (const viewport of [{ width: 1000, height: 840 }, { width: 720, height: 580 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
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
    assert.equal(await page.locator('#notice').innerText(), message);
    assert.equal(await check.isDisabled(), true);
    assert.equal(await page.locator('#apply-update').isVisible(), false);
  }
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'check_update').length), 1);
  await page.clock.runFor(300);
  await page.screenshot({ path: path.join(output, 'desktop-update-extracting.png') });
  results.push({ id: 'UPDATE-002', scenario: 'manual-check-polls-while-busy', status: 'passed' });

  await page.evaluate(() => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'ready', version: '0.3.29', message: '更新已下载并通过校验。' };
    fixture.resolve(structuredClone(fixture.status));
  });
  await page.locator('#apply-update').waitFor({ state: 'visible' });
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#apply-update').innerText(), '安装 v0.3.29 并重启');
  results.push({ id: 'UPDATE-004', scenario: 'only-ready-exposes-install', status: 'passed' });

  await check.click();
  await page.evaluate(() => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'error', message: '合成安装包校验失败' };
    fixture.reject({ message: '合成安装包校验失败' });
  });
  await page.clock.runFor(2500);
  await page.waitForFunction(() => document.querySelector('#update-status').textContent === '合成安装包校验失败');
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#apply-update').isVisible(), false);
  await check.click();
  await page.evaluate(() => {
    const fixture = window.updateFixture;
    fixture.status.update = { phase: 'current', message: '当前已是最新正式版本。' };
    fixture.resolve(structuredClone(fixture.status));
  });
  await page.waitForFunction(() => document.querySelector('#check-update').disabled === false);
  assert.equal(await page.evaluate(() => window.updateFixture.calls.filter(value => value === 'check_update').length), 3);
  assert.equal(await page.locator('#update-status').innerText(), '当前已是最新正式版本。');
  results.push({ id: 'UPDATE-003', scenario: 'failure-releases-check-and-can-retry', status: 'passed' });
  await page.evaluate(() => { window.updateFixture.status.updateSettings.mode = 'paused'; window.updateFixture.status.update.message = ''; });
  await page.clock.runFor(2500);
  await page.waitForFunction(() => document.querySelector('#update-status').textContent === '自动升级已暂停，可手动检查更新。');
  assert.equal(await check.isEnabled(), true);
  assert.equal(await page.locator('#update-status').innerText(), '自动升级已暂停，可手动检查更新。');
  await page.evaluate(() => { window.updateFixture.status.updateSettings.mode = 'source'; });
  await page.clock.runFor(2500);
  await page.waitForFunction(() => document.querySelector('#check-update').disabled === true);
  assert.equal(await check.isDisabled(), true);
  results.push({ id: 'UPDATE-003', scenario: 'paused-check-remains-available-source-check-disabled', status: 'passed' });

  const failedStartup = await context.newPage();
  failedStartup.on('pageerror', error => errors.push(error.message));
  await failedStartup.clock.install();
  await failedStartup.goto(origin + '/?status-failure');
  await failedStartup.locator('#connection-page').waitFor();
  assert.match(await failedStartup.locator('#notice').innerText(), /合成保存失败/);
  assert.equal(await failedStartup.locator('#open-chat').isEnabled(), true);
  await failedStartup.clock.runFor(2500);
  await failedStartup.locator('#open-chat').click();
  await failedStartup.locator('#management').waitFor({ state: 'hidden' });
  assert.equal(await failedStartup.evaluate(() => window.updateFixture.requests.filter(item => item.command === 'open_workspace').at(-1).args.target), 'local');
  await failedStartup.close();
  results.push({ id: 'HOST-020', scenario: 'initial-status-failure-shows-settings-and-allows-recovery', status: 'passed' });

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
