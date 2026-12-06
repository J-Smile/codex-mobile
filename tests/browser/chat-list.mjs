import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 复用本轮 CI 构建，固定500条合成聊天和空项目；与旧版隔离审查口径相同。
const output = path.resolve(process.argv[2] || '.local/ui-check/results');
fs.mkdirSync(output, { recursive: true });
const projects = [
  { projectId: 'empty', label: '空项目', path: '/fixture/empty' },
  { projectId: 'active', label: '应用开发', path: '/fixture/app' },
  { projectId: 'old', label: '历史项目', path: '/fixture/old' },
];
const rows = Array.from({ length: 500 }, (_, index) => ({ id: 'fixture-' + index, title: '隔离聊天 ' + (index + 1), projectId: index < 450 ? 'active' : 'old', updatedAt: 1800000000 - index * 300, status: index === 0 ? 'active' : 'idle', isUnread: index === 2 }));
const capabilities = { readLive: true, catalog: true, catalogEvents: true, create: false };
let state;
const errors = [], results = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://fixture');
  const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  if (url.pathname.startsWith('/api/')) {
    state.calls.push({ path: url.pathname, query: url.search, method: request.method });
    if (url.pathname === '/api/session') return json({ capabilities });
    if (url.pathname === '/api/projects') return json({ projects, capabilities });
    if (url.pathname === '/api/operations') return json({ operations: [], results: [] });
    if (url.pathname === '/api/update-settings') return json({ version: '0.5.4', mode: 'manual', update: { phase: 'idle' } });
    if (url.pathname === '/api/events' && url.searchParams.get('scope') === 'catalog') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const projectId = url.searchParams.get('projectId');
      const query = url.searchParams.get('query') || '';
      const matches = rows.filter(row => (!projectId || row.projectId === projectId) && row.title.includes(query));
      const entries = url.searchParams.has('archived') || url.searchParams.has('unassigned') ? [] : matches.slice(0, limit);
      state.windows.push({ limit, projectId, query, rows: entries.length });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.write('event: scope\ndata: ' + JSON.stringify({ scope: 'catalog', epoch: 'list-fixture', revision: state.windows.length, mode: 'snapshot', data: { threads: entries, nextCursor: matches.length > limit && entries.length ? 'next' : null, projects, capabilities } }) + '\n\n');
      const timer = setInterval(() => response.write('event: heartbeat\ndata: {}\n\n'), 15_000);
      request.on('close', () => clearInterval(timer)); return;
    }
    if (/^\/api\/threads\/[^/]+\/events$/.test(url.pathname)) {
      const thread = rows.find(row => row.id === url.pathname.split('/')[3]);
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      state.threadStreams++;
      let text = '隔离流式正文。';
      let tick = 0;
      const turn = { id: 'turn', status: 'inProgress', items: [{ id: 'list-answer', type: 'agentMessage', text }] };
      response.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns: [turn], nextCursor: null, interactions: [], connection: 'live', capabilities }) + '\n\n');
      const current = state;
      const timer = setInterval(() => {
        if (current !== state) return;
        const appended = '\n\n后台正文更新 ' + ++tick + '。';
        response.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'list-answer', offset: text.length, text: appended }] }) + '\n\n');
        text += appended;
      }, 500);
      request.on('close', () => { clearInterval(timer); current.closedThreadStreams++; }); return;
    }
    return json({});
  }
  const root = path.resolve('dist/mobile');
  const filename = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!filename.startsWith(root + path.sep) || !fs.existsSync(filename)) { response.writeHead(404); response.end(); return; }
  response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' })[path.extname(filename)] || 'application/octet-stream');
  response.end(fs.readFileSync(filename));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true });
try {
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 900 }]) {
    const desktop = viewport.width >= 1000;
    state = { calls: [], windows: [], tick: 0, threadStreams: 0, closedThreadStreams: 0 };
    const task = setInterval(() => state.tick++, 100);
    const context = await browser.newContext({ viewport, hasTouch: !desktop, reducedMotion: 'reduce', serviceWorkers: 'block', colorScheme: viewport.width === 390 ? 'dark' : 'light' });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    page.on('pageerror', error => errors.push({ viewport, message: error.message }));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const result = { viewport, desktop, status: 'passed' };
    try {
      await page.goto(origin + (desktop ? '/?workspace=desktop&client=native' : '/'));
      await page.locator('.navigation-pane .browser-thread').first().waitFor();
      await page.waitForTimeout(1600);
      result.firstScreen = { subscriptions: state.windows.length, cumulativeRows: state.windows.reduce((sum, entry) => sum + entry.rows, 0), renderedRows: await page.locator('.navigation-pane .browser-thread').count() };
      assert.equal(result.firstScreen.subscriptions, 1, '空项目不引发额外订阅');
      assert.equal(result.firstScreen.cumulativeRows, 50);
      assert.ok(result.firstScreen.renderedRows <= 24, '只渲染可见行');
      await page.screenshot({ path: path.join(output, `chat-list-${viewport.width}.png`) });
      await page.locator('.navigation-pane .browser-thread').first().click();
      await page.locator('#md-list-answer').waitFor();
      await page.waitForTimeout(300);
      if (desktop) await page.getByRole('button', { name: '收起对话列表', exact: true }).click();
      else await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
      await page.waitForTimeout(150);
      const taskTickBefore = state.tick;
      const before = await page.locator('#md-list-answer').textContent();
      const scrollerBefore = await page.locator('.conversation-scroll').evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight }));
      await page.waitForTimeout(900);
      const after = await page.locator('#md-list-answer').textContent();
      if (desktop) {
        assert.notEqual(after, before, '侧栏收起不停止可见正文');
        await page.getByRole('button', { name: '展开对话列表', exact: true }).click();
      } else {
        assert.equal(after, before, '返回列表后隐藏正文不继续更新');
        assert.ok(state.closedThreadStreams > 0, '正文订阅已暂停');
        assert.ok(state.tick > taskTickBefore, '暂停正文展示不停止电脑任务');
        const scrollerAfter = await page.locator('.conversation-scroll').evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight }));
        assert.deepEqual(scrollerAfter, scrollerBefore, '隐藏正文不重新测量滚动');
        result.hiddenChat = { changed: after !== before, scrollerBefore, scrollerAfter, taskTickBefore, taskTickAfter: state.tick, observedMs: 900 };
      }
      await page.locator('.project-filter').click();
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '空项目' }).click();
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      const emptyWindows = state.windows.length; await page.waitForTimeout(500);
      assert.equal(state.windows.length, emptyWindows);
      await page.getByRole('button', { name: '搜索聊天', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '搜索聊天', exact: true });
      const input = dialog.getByRole('searchbox', { name: '搜索聊天', exact: true });
      await input.fill('隔离聊天 451');
      const match = dialog.locator('.browser-thread').first(); await match.waitFor(); await match.click();
      await page.locator('.chat-header').getByText('隔离聊天 451', { exact: true }).waitFor();
      if (!desktop) {
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await dialog.waitFor();
        assert.equal(await input.inputValue(), '隔离聊天 451');
        assert.equal(await input.evaluate(element => element === document.activeElement), false, '返回搜索不自动弹键盘');
        await dialog.getByRole('button', { name: '关闭搜索', exact: true }).click();
      }
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      await page.getByRole('button', { name: '查看全部项目', exact: true }).click();
      await page.locator('.navigation-pane .browser-thread').first().waitFor();
      await page.locator('.navigation-pane .browser-list').evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction(() => document.querySelector('.navigation-pane .browser-list nav')?.style.paddingTop !== '0px');
      await page.waitForTimeout(350);
      assert.ok(state.windows.some(window => window.limit === 100), '滚动后按需扩页');
      assert.ok(state.windows.filter(window => !window.query && !window.projectId).every(window => window.limit <= 100), '滚动未要求的历史不继续预取');
      result.requests = state.windows;
      result.writes = state.calls.filter(call => call.method !== 'GET');
      assert.deepEqual(result.writes, []);
    } catch (error) {
      result.status = 'failed'; result.error = error.stack;
      await page.screenshot({ path: path.join(output, `chat-list-failed-${viewport.width}.png`) });
    } finally { clearInterval(task); results.push(result); await context.close(); }
  }
} finally {
  fs.writeFileSync(path.join(output, 'chat-list-report.json'), JSON.stringify({ baseline: { source: '3bb9232', datasetRows: 500, subscriptions: 10, cumulativeRows: 2750, note: '2026-12-06旧版CI产物的隔离实测；非帧率基线' }, results, errors }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
assert.deepEqual(errors, []);
assert.equal(results.filter(result => result.status !== 'passed').length, 0, '聊天列表验收失败，详见 chat-list-report.json');
console.log(`Chat list: ${results.length} viewports passed`);
