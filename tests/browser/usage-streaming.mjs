import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 合成 HTTP/SSE 与 Tauri 边界，复用两端真实构建；不访问个人对话或用量。
const output = path.resolve(process.argv[2] || '.local/ui-check/results');
fs.mkdirSync(output, { recursive: true });
const thread = { id: 'stream-chat', title: '渐进正文验收', status: 'inProgress' };
const historical = '这是已读历史，重新打开时应完整显示。';
const capabilities = { readLive: true, send: true, create: false, queue: false };
let stream, turns;
const publish = () => stream.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns, nextCursor: null, connection: 'live', capabilities, interactions: [] }) + '\n\n');
const errors = [], results = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = value => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
  if (url.pathname === '/api/session') return json({ capabilities });
  if (url.pathname === '/api/projects') return json({ projects: [], capabilities });
  if (url.pathname === '/api/threads') return json({ threads: [thread], nextCursor: null });
  if (url.pathname === '/api/operations') return json({ operations: [], results: [] });
  if (url.pathname === '/api/update-settings') return json({ version: '0.3.38', mode: 'source' });
  if (url.pathname.endsWith('/events')) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    stream = response; publish(); return;
  }
  if (url.pathname.endsWith('/history')) return json({ thread, turns, nextCursor: null });
  if (url.pathname.startsWith('/api/')) return json({});
  const desktop = url.pathname.startsWith('/desktop/');
  const root = path.resolve('dist', desktop ? 'desktop' : 'mobile');
  const name = desktop ? url.pathname.slice('/desktop'.length) : url.pathname;
  const file = path.resolve(root, '.' + (name === '/' ? '/index.html' : name));
  if (!file.startsWith(root + path.sep)) { response.writeHead(403); response.end(); return; }
  try {
    let content = fs.readFileSync(file);
    if (desktop && file.endsWith('.html')) content = Buffer.from(content.toString().replaceAll('"/assets/', '"/desktop/assets/'));
    response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' })[path.extname(file)] || 'application/octet-stream');
    response.end(content);
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
try {
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 900 }]) {
    for (const reducedMotion of ['no-preference', 'reduce']) {
      const context = await browser.newContext({ viewport, reducedMotion, colorScheme: viewport.width === 390 ? 'dark' : 'light', serviceWorkers: 'block', hasTouch: true });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'history', type: 'agentMessage', text: historical }] }];
      await page.goto(origin + '/?thread=' + thread.id);
      await page.locator('#md-history').getByText(historical).waitFor();
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      const body = '逐步显示新的助手回复，保留中文、emoji 🙂 和 **Markdown 排版**。\n\n第二段继续说明，页面保持原来的阅读位置。';
      turns[0].items.push({ id: 'new-reply', type: 'agentMessage', text: body }); publish();
      await page.locator('#md-new-reply').waitFor({ state: 'attached' });
      const lengths = [];
      for (let i = 0; i < 12; i++) {
        await page.clock.runFor(32);
        lengths.push((await page.locator('#md-new-reply').innerText()).length);
        if ([0, 4, 11].includes(i)) await page.screenshot({ path: path.join(output, `stream-${viewport.width}-${reducedMotion}-${i}.png`) });
      }
      if (reducedMotion === 'no-preference') {
        assert.ok(new Set(lengths).size > 2, '正文应经过多个中间状态');
        assert.equal(lengths[5], lengths.at(-1), '收到的正文应在短暂渐显后追上，不继续积压动画');
      }
      else assert.equal(new Set(lengths).size, 1, '减少动态效果立即完整显示');
      await page.locator('#md-new-reply strong').getByText('Markdown 排版').waitFor();
      await page.clock.runFor(100);
      await page.waitForFunction(() => document.querySelector('#md-new-reply')?.textContent?.includes('页面保持原来的阅读位置。'));
      await page.screenshot({ path: path.join(output, `stream-${viewport.width}-${reducedMotion}-settled.png`) });
      turns[0].status = 'completed';
      turns[0].items.push({ id: 'completion', type: 'agentMessage', text: '::browser-complete{title="Checked reference page availability"}' }); publish();
      await page.locator('#md-completion').waitFor({ state: 'attached' });
      await page.clock.runFor(450);
      assert.equal((await page.locator('#md-completion').innerText()).trim(), '浏览器操作已结束。');
      await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
      await page.clock.runFor(350);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal(new URL(page.url()).searchParams.has('thread'), false);
      results.push({ feature: 'streaming', viewport, reducedMotion, lengths });
      await context.close();
    }
  }
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const body = '长回复 **已确认内容** 与 `代码标记`。\n\n'.repeat(150);
    turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'long-reply', type: 'agentMessage', text: body }] }];
    await page.goto(origin + '/?thread=' + thread.id);
    await page.locator('#md-long-reply strong').first().waitFor();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    const scroller = page.locator('.conversation-scroll');
    await scroller.evaluate(element => { element.scrollTop = 120; });
    await page.getByRole('button', { name: '回到最新消息', exact: true }).waitFor();
    const before = await scroller.evaluate(element => element.scrollTop);
    const input = page.getByRole('textbox', { name: '消息内容', exact: true });
    await input.fill('输出过程中保留的草稿');
    for (let i = 0; i < 30; i++) {
      const item = turns[0].items[0], text = `持续输出第${i}段🙂\n\n`, offset = item.text.length;
      item.text += text;
      stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', updates: [], textAppends: [{ turnId: 'turn', itemId: item.id, offset, text }] }) + '\n\n');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    await page.locator('#md-long-reply').getByText('持续输出第29段🙂', { exact: true }).waitFor();
    assert.ok(Math.abs(await scroller.evaluate(element => element.scrollTop) - before) <= 2, '持续输出不能拉走上翻的阅读位置');
    assert.equal(await input.innerText(), '输出过程中保留的草稿');
    for (let i = 0; i < 30; i++) assert.equal(await page.locator('#md-long-reply').getByText(`持续输出第${i}段🙂`, { exact: true }).count(), 1, '追加片段不丢失、不重复');
    await page.getByRole('button', { name: '回到最新消息', exact: true }).click();
    await page.waitForFunction(() => { const el = document.querySelector('.conversation-scroll'); return el.scrollHeight - el.scrollTop - el.clientHeight < 3; });
    turns[0].status = 'completed'; publish();
    await page.waitForFunction(() => !document.querySelector('.working-indicator'));
    await page.screenshot({ path: path.join(output, 'mobile-long-stream.png') });
    results.push({ feature: 'long-stream-reading-position', updates: 30, cpuThrottling: 6, passed: true });
    await context.close();
  }
  for (const viewport of [{ width: 1120, height: 820 }, { width: 800, height: 600 }, { width: 390, height: 640 }]) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', colorScheme: viewport.width === 800 ? 'dark' : 'light', serviceWorkers: 'block' });
    await context.addInitScript(() => {
      const metrics = { totalTokens: 123456, inputTokens: 100000, outputTokens: 23456, cachedInputTokens: 50000, cacheWriteInputTokens: null, reasoningOutputTokens: 12000 };
      const fixture = window.usageFixture = { calls: [], fail: false };
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === 'get_autostart') return false;
        if (command === 'open_workspace' || command === 'hide_workspace' || command === 'set_workspace_theme') return null;
        if (command === 'status') return { version: '0.3.38', service: { running: true }, sync: { state: 'connected' }, relay: { state: 'online', name: '验收电脑', url: 'https://mobile.example', phones: [] }, update: { phase: 'idle' }, updateSettings: { mode: 'source' } };
        if (command !== 'read_usage') throw Error('未知命令 ' + command);
        fixture.calls.push(args);
        if (fixture.fail) { fixture.fail = false; throw '合成读取失败，请重试。'; }
        const coverage = { discoveredSources: 2, processedSources: 2, missingSources: 0, unreadableSources: 0, unassignedEvents: 0 };
        if (args.threads) return { status: 'ready', coverage, items: [{ threadId: args.cursor ? 'second' : 'sample', title: args.search || '用量示例对话', metrics }], nextCursor: args.cursor ? null : 'page-2' };
        return { status: 'ready', dataState: 'available', generatedAt: '2026-12-01T12:00:00Z', period: args.period, timeZone: args.timeZone,
          scope: args.threadId ? { kind: 'thread', threadId: args.threadId, title: '用量示例对话' } : { kind: 'local' },
          lifetime: metrics, today: metrics, selected: metrics, daily: [{ date: '2026-12-01', metrics }], models: [{ model: '示例模型', metrics }], coverage };
      } };
    });
    const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/desktop/');
    await page.getByRole('button', { name: 'Token 用量', exact: true }).click();
    await page.getByLabel('用量概览').waitFor();
    await page.screenshot({ path: path.join(output, `desktop-usage-${viewport.width}.png`) });
    assert.equal(await page.locator('#usage-page').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    await page.getByLabel('用量时间范围').selectOption('30d');
    await page.getByRole('button', { name: '每日', exact: true }).click();
    await page.getByLabel('每日用量').waitFor();
    await page.getByRole('button', { name: '模型', exact: true }).click();
    await page.getByLabel('模型用量').getByText('示例模型').waitFor();
    await page.getByRole('button', { name: '对话', exact: true }).click();
    await page.getByRole('button', { name: /用量示例对话/ }).click();
    await page.getByLabel('用量概览').waitFor();
    await page.getByRole('button', { name: '返回用量对话列表' }).click();
    await page.getByRole('button', { name: '加载更多对话' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.usage-thread-list li').length === 2);
    await page.getByLabel('搜索用量对话').fill('匹配标题');
    await page.getByRole('button', { name: /匹配标题/ }).waitFor();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: 'Token 用量', exact: true }).click();
    assert.equal(await page.getByLabel('搜索用量对话').inputValue(), '匹配标题');
    assert.equal(await page.getByLabel('用量时间范围').inputValue(), '30d');
    await page.evaluate(() => { window.usageFixture.fail = true; });
    await page.getByRole('button', { name: '刷新用量' }).click();
    await page.getByRole('alert').getByText('合成读取失败，请重试。').waitFor();
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByRole('alert').waitFor({ state: 'hidden' });
    const calls = await page.evaluate(() => window.usageFixture.calls);
    assert.ok(calls.some(call => call.threadId === 'sample'));
    assert.ok(calls.some(call => call.cursor === 'page-2'));
    assert.ok(calls.some(call => call.period === '30d' && call.search === '匹配标题'));
    results.push({ feature: 'desktop-usage', viewport, passed: true });
    await context.close();
  }
} finally {
  fs.writeFileSync(path.join(output, 'usage-streaming-report.json'), JSON.stringify({ results, errors }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
assert.deepEqual(errors, []);
console.log(`Usage and streaming: ${results.length} passed`);
