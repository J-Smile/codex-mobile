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
const archivedRows = rows.slice(-44).map(row => ({ ...row, id: 'archive-' + row.id, title: '归档' + row.title, archived: true }));
let state;
const errors = [], results = [];

async function checkShortScreenSearch(page, viewport, list) {
  // 只压缩可视视口，保留布局高度，模拟软键盘升降。先测命中，避免定位器自动滚动掩盖遮挡。
  async function setVisibleHeight(height) {
    await page.evaluate(value => {
      if (value) Object.defineProperty(visualViewport, 'height', { configurable: true, value });
      else delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    }, height);
    await page.waitForFunction(expected => document.querySelector('.app-shell').clientHeight === expected, height || viewport.height);
  }
  async function checkHit(control) {
    assert.ok(await control.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      return rect.width >= 44 && rect.height >= 44 && rect.top >= visualViewport.offsetTop
        && rect.top + 44 <= visualViewport.offsetTop + visualViewport.height
        && el.contains(document.elementFromPoint(x, rect.top + 43))
        && el.contains(document.elementFromPoint(x, rect.top + rect.height / 2));
    }), '键盘上方应至少露出 44px，且中心能点中目标');
  }

  const filter = page.locator('.project-filter');
  await filter.tap();
  const picker = page.getByRole('dialog', { name: '选择项目', exact: true });
  const findProject = picker.getByRole('searchbox', { name: '查找项目' });
  await findProject.tap();
  await setVisibleHeight(210);
  await findProject.fill('项目');
  const options = picker.locator('.settings-cluster');
  await options.evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.ok(await options.evaluate(el => el.scrollTop > 0));
  await checkHit(findProject);
  // Chromium 的原生清除图标位于搜索框右侧，不能用聊天搜索的自定义按钮代替。
  const field = await findProject.boundingBox();
  await page.touchscreen.tap(field.x + field.width - 20, field.y + field.height / 2);
  assert.equal(await findProject.inputValue(), '', '滚动后仍能轻点原生清除入口');
  await findProject.fill('历史');
  await setVisibleHeight(160);
  const project = picker.getByRole('button').filter({ hasText: '历史项目' });
  await checkHit(project);
  await setVisibleHeight(112);
  await checkHit(findProject);
  await checkHit(project);
  await project.tap();
  await setVisibleHeight(0);
  await page.locator('.project-filter:focus').waitFor();
  const firstRow = list.locator('.browser-thread').first();
  await firstRow.getByText(rows[450].title, { exact: true }).waitFor();
  await checkHit(firstRow);

  await list.evaluate(el => { el.scrollTop = 640; });
  await page.locator('.navigation-search-launch').tap();
  const search = page.getByRole('searchbox', { name: '搜索聊天' });
  await search.fill('隔离聊天');
  await setVisibleHeight(112);
  const matches = page.locator('.search-catalog .browser-list');
  const firstMatch = matches.locator('.browser-thread').first();
  await firstMatch.getByText(rows[0].title, { exact: true }).waitFor();
  await checkHit(firstMatch);
  const clear = page.getByRole('button', { name: '清空聊天搜索' });
  await checkHit(clear);
  await clear.tap();
  assert.equal(await search.inputValue(), '');
  assert.ok(await search.evaluate(el => document.activeElement === el));
  await search.fill('隔离聊天');
  await firstMatch.getByText(rows[0].title, { exact: true }).waitFor();
  await matches.evaluate(el => { el.scrollTop = 512; });
  await setVisibleHeight(0);
  assert.equal(await matches.evaluate(el => el.scrollTop), 512);
  assert.ok(await search.evaluate(el => document.activeElement === el && el.value === '隔离聊天'));
  await page.getByRole('button', { name: '取消搜索' }).tap();
  await page.locator('.navigation-search-launch:focus').waitFor();
  assert.equal(await filter.innerText(), '历史项目');
  assert.equal(await list.evaluate(el => el.scrollTop), 640);

  await filter.tap();
  await picker.getByRole('button', { name: '全部项目', exact: true }).tap();
  await page.locator('.project-filter:focus').waitFor();
}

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
      const catalog = url.searchParams.has('archived') ? archivedRows : rows;
      const matches = catalog.filter(row => (!projectId || row.projectId === projectId) && row.title.includes(query));
      const entries = url.searchParams.has('unassigned') ? [] : matches.slice(0, limit);
      state.windows.push({ limit, projectId, query, rows: entries.length });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const current = state;
      const publishCatalog = (success = true) => {
        if (response.destroyed) return;
        if (!success) return response.write('event: scope-error\ndata: {"message":"暂时无法搜索"}\n\n');
        const threads = entries.map(row => row.id === 'fixture-2' ? { ...row, pinnedIndex: current.pinnedIndex, status: { type: 'active', activeFlags: current.waitingFlags } } : row);
        response.write('event: scope\ndata: ' + JSON.stringify({ scope: 'catalog', epoch: 'list-fixture', revision: ++current.revision, mode: 'snapshot', data: { threads, nextCursor: matches.length > limit && entries.length ? 'next' : null, projects, capabilities } }) + '\n\n');
      };
      current.publishCatalog = publishCatalog;
      if (query && current.searchGate) current.searchGate.promise.then(publishCatalog);
      else publishCatalog();
      const timer = setInterval(() => response.write('event: heartbeat\ndata: {}\n\n'), 15_000);
      request.on('close', () => clearInterval(timer)); return;
    }
    if (/^\/api\/threads\/[^/]+\/events$/.test(url.pathname)) {
      const thread = { ...rows.find(row => row.id === url.pathname.split('/')[3]), pinnedIndex: null };
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      state.threadStreams++;
      const current = state;
      let text = current.manualReply
        ? Array.from({ length: 45 }, (_, index) => '隔离正文第 ' + (index + 1) + ' 段。用于检查流式追加后的阅读位置。').join('\n\n')
        : '隔离流式正文。';
      let tick = 0;
      const turn = { id: 'turn', status: 'inProgress', items: [{ id: 'list-answer', type: 'agentMessage', text }] };
      let sent = false;
      const snapshot = () => {
        if (response.destroyed) return;
        response.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns: [turn], nextCursor: null, interactions: [], connection: 'live', capabilities }) + '\n\n');
        sent = true;
      };
      if (current.snapshotGate) current.snapshotGate.promise.then(snapshot);
      else snapshot();
      function appendReply() {
        if (!sent || current !== state) return;
        const appended = '\n\n后台正文更新 ' + ++tick + '。';
        response.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'list-answer', offset: text.length, text: appended }] }) + '\n\n');
        text += appended;
      }
      const timer = current.manualReply ? undefined : setInterval(appendReply, 500);
      if (current.manualReply) current.appendReply = appendReply;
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
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 568, height: 320 }, { width: 1280, height: 900 }]) {
    const desktop = viewport.width >= 1000;
    state = { calls: [], windows: [], tick: 0, threadStreams: 0, closedThreadStreams: 0, revision: 0, waitingFlags: ['waitingOnApproval'] };
    const task = setInterval(() => state.tick++, 100);
    const context = await browser.newContext({ viewport, hasTouch: !desktop, reducedMotion: 'reduce', serviceWorkers: 'block', colorScheme: viewport.width === 402 ? 'dark' : 'light' });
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
      if (!desktop) assert.ok(await page.locator('.navigation-header').getByRole('heading', { name: '聊天', exact: true }).isVisible());
      const visibleCount = await page.locator('.navigation-pane .browser-list').evaluate(el => Math.ceil(el.clientHeight / el.querySelector('.catalog-row').getBoundingClientRect().height));
      assert.ok(result.firstScreen.renderedRows <= visibleCount + 5, '只渲染可见行和预留的五行');
      if (viewport.width === 568) {
        // 直连入口没有切换电脑，单独模拟横屏安全区。
        const safe = { left: 44, right: 44, bottom: 24 };
        await page.addStyleTag({ content: `:root { --safe-left: ${safe.left}px; --safe-right: ${safe.right}px; --safe-bottom: ${safe.bottom}px; }` });
        const list = page.locator('.navigation-pane .browser-list');
        const firstRow = list.locator('.browser-thread').first();
        const footer = page.locator('.navigation-footer');
        await checkShortScreenSearch(page, viewport, list);
        for (const archived of [false, true]) {
          if (archived) await page.getByRole('button', { name: '已归档', exact: true }).tap();
          await firstRow.getByText((archived ? archivedRows : rows)[0].title, { exact: true }).waitFor();
          const listBox = await list.boundingBox();
          const firstBox = await firstRow.boundingBox();
          const footerBox = await footer.boundingBox();
          assert.ok(listBox && firstBox && firstBox.y >= listBox.y && firstBox.y + firstBox.height <= listBox.y + listBox.height, '短横屏首行应完整落在可滚动目录内');
          assert.ok(footerBox && listBox.y + listBox.height <= footerBox.y && footerBox.y + footerBox.height <= viewport.height, '短横屏目录与页脚不能重叠');
          for (const name of ['首行', 'Codex Token 用量', '打开设置']) {
            const button = name === '首行' ? firstRow : footer.getByRole('button', { name, exact: true });
            assert.ok(await button.evaluate((element, inset) => {
              const rect = element.getBoundingClientRect();
              return rect.width >= 44 && rect.height >= 44
                && rect.left >= inset.left && rect.right <= innerWidth - inset.right
                && rect.top >= 0 && rect.bottom <= innerHeight - inset.bottom
                && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            }, safe), name + ' 应在安全区内且能点中');
          }
          if (!archived) result.shortLandscape = { listHeight: listBox.height, firstRowHeight: firstBox.height, footerTop: footerBox.y };
        }
        await page.screenshot({ path: path.join(output, 'chat-list-short-landscape.png') });
        continue;
      }
      const waitingRow = page.locator('.navigation-pane .browser-thread').filter({has: page.getByText('隔离聊天 3', {exact:true})});
      const attention = waitingRow.getByText('待审批', { exact: true });
      await attention.waitFor();
      assert.equal(await waitingRow.locator('.thread-executing').count(), 0, '待审批优先于执行图标');
      assert.equal(await waitingRow.locator('.thread-unread').isVisible(), !desktop);
      assert.equal(await page.locator('.navigation-pane .thread-attention').count(), 1);
      if (desktop) {
        await waitingRow.hover();
        await page.locator('.thread-preview').getByText('待审批', {exact:true}).waitFor();
        assert.equal(state.windows.length, result.firstScreen.subscriptions, '只读预览不重新加载目录');
        assert.equal(await waitingRow.getAttribute('aria-current'), null);
        assert.equal(await page.locator('.navigation-pane .catalog-row :is(time, .catalog-manage, small > span)').count(), 0);
        const title = await waitingRow.locator('.thread-title').boundingBox();
        const flag = await attention.boundingBox();
        assert.ok(title.x + title.width <= flag.x && Math.abs(title.y + title.height / 2 - flag.y - flag.height / 2) < 2);
      } else {
        await waitingRow.locator('time').waitFor();
        await waitingRow.getByText('应用开发', { exact: true }).waitFor();
      }
      if (viewport.width <= 480) {
        const title = await waitingRow.locator('.thread-title').boundingBox();
        const detail = await waitingRow.locator('.browser-thread-detail').boundingBox();
        const label = await attention.boundingBox();
        assert.ok(title.y + title.height <= detail.y + 1 && title.x + title.width >= detail.x + detail.width - 1, '窄屏把首行宽度留给聊天标题');
        assert.ok(label.x + label.width <= detail.x, '待处理文字和时间各自完整可见');
      }
      await page.screenshot({ path: path.join(output, `chat-list-${viewport.width}.png`) });
      state.waitingFlags = []; state.publishCatalog();
      await attention.waitFor({ state: 'detached' });
      assert.equal(await waitingRow.getByText('执行中', { exact: true }).isVisible(), true);
      assert.equal(await waitingRow.locator('.thread-unread').isVisible(), !desktop);
      assert.equal(state.threadStreams, 0, '目录可以撤回等待状态，无需打开任何聊天');
      await waitingRow.focus();
      const rowTop = (await waitingRow.boundingBox()).y;
      const statusBar = page.locator('.navigation-pane .catalog-status-bar');
      const barHeight = (await statusBar.boundingBox()).height;
      state.pinnedIndex = 1;
      state.publishCatalog();
      const applyOrder = page.locator('.navigation-pane .catalog-update');
      await applyOrder.waitFor();
      assert.equal((await applyOrder.boundingBox()).height, barHeight, '更新按钮占用原有状态栏');
      assert.equal(await waitingRow.evaluate(row => row === document.activeElement), true);
      assert.equal(await page.locator('.navigation-pane .pinned-heading').count(), 0);
      assert.ok(Math.abs((await waitingRow.boundingBox()).y - rowTop) <= 1, '置顶推送不挤动浏览中的行');
      if (viewport.width === 874) await applyOrder.press('Enter');
      else await applyOrder.click();
      const heading = page.locator('.navigation-pane .pinned-heading');
      await heading.waitFor();
      assert.equal(await waitingRow.getAttribute('data-row-index'), '1');
      if (desktop) {
        await heading.click();
        await waitingRow.waitFor({ state: 'detached' });
        assert.equal(await heading.getAttribute('aria-expanded'), 'false');
        await heading.click();
        await waitingRow.waitFor();
        assert.equal(await heading.getAttribute('aria-expanded'), 'true');
      }
      state.pinnedIndex = undefined;
      state.publishCatalog();
      if (desktop) await applyOrder.click();
      await heading.waitFor({ state: 'detached' });
      state.snapshotGate = Promise.withResolvers();
      await page.locator('.navigation-pane .browser-thread').first().click();
      await page.locator('.header-status').getByText('正在读取对话', { exact: true }).waitFor();
      state.snapshotGate.resolve();
      state.snapshotGate = undefined;
      await page.locator('#md-list-answer').waitFor();
      if (desktop) {
        await waitingRow.focus();
        state.waitingFlags = ['waitingOnUserInput'];
        state.publishCatalog();
        await waitingRow.getByText('待回答', { exact: true }).waitFor();
        assert.equal(await applyOrder.count(), 0, '详情未置顶的空值不触发重排');
      }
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
        state.snapshotGate = Promise.withResolvers();
        await page.locator('.navigation-pane .browser-thread').first().click();
        await page.locator('.header-status').getByText('正在同步对话', { exact: true }).waitFor();
        assert.equal(await page.locator('#md-list-answer').textContent(), before);
        state.snapshotGate.resolve();
        state.snapshotGate = undefined;
        await page.locator('.header-status .connection-dot.online').waitFor();
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
      }
      await page.locator('.project-filter').click();
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '空项目' }).click();
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      const emptyWindows = state.windows.length; await page.waitForTimeout(500);
      assert.equal(state.windows.length, emptyWindows);
      await page.getByRole('button', { name: '搜索聊天', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '搜索聊天', exact: true });
      const input = dialog.getByRole('searchbox', { name: '搜索聊天', exact: true });
      const resultsList = dialog.locator('.browser-list');
      await input.fill('隔离聊天');
      await dialog.getByText('隔离聊天 3', { exact: true }).waitFor();
      const listTop = (await resultsList.boundingBox()).y;
      state.searchGate = Promise.withResolvers();
      await input.fill('隔离聊天 2');
      await dialog.getByText('正在搜索…', { exact: true }).waitFor();
      await resultsList.evaluate(element => { element.scrollTop = 640; });
      await page.waitForFunction(() => document.querySelector('.search-catalog .browser-list').scrollTop > 0);
      state.searchGate.resolve(true);
      await dialog.getByText('正在搜索…', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await resultsList.evaluate(element => element.scrollTop), 0, '等长新结果回到首行');
      assert.equal(await resultsList.locator('.thread-title').first().textContent(), '隔离聊天 2');
      state.searchGate = Promise.withResolvers();
      await input.fill('隔离聊天 451');
      await dialog.getByText('正在搜索…', { exact: true }).waitFor();
      assert.ok(Math.abs((await resultsList.boundingBox()).y - listTop) <= 1, '改词不挤动原有列表');
      assert.equal(await resultsList.locator('nav').evaluate(el => el.inert), true);
      await input.press('ArrowDown');
      await input.press('Enter');
      assert.ok(await input.evaluate(element => element === document.activeElement), '换词时键盘不会选中旧结果');
      await resultsList.evaluate(element => { element.scrollTop = 640; });
      state.searchGate.resolve(false);
      const retry = dialog.getByRole('button', { name: '重试', exact: true });
      await retry.waitFor();
      state.searchGate = undefined;
      assert.equal(await resultsList.evaluate(element => element.scrollTop), 0, '滚动旧结果后，失败提示仍在视口内');
      assert.equal(await resultsList.getAttribute('aria-busy'), 'false');
      if (viewport.width === 874) {
        await page.setViewportSize({ width: 874, height: 210 });
        await page.waitForFunction(() => document.querySelector('.search-catalog').getBoundingClientRect().bottom <= innerHeight + 1);
      }
      assert.ok(await retry.evaluate(button => {
        const rect = button.getBoundingClientRect();
        const list = button.closest('.browser-list').getBoundingClientRect();
        return rect.top >= list.top && rect.bottom <= list.bottom && rect.height >= 44
          && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), '换词失败无需滚过旧结果即可重试');
      await retry.click();
      const match = dialog.locator('.browser-thread').first();
      await match.getByText('隔离聊天 451', { exact: true }).waitFor();
      assert.equal(await resultsList.locator('nav').evaluate(el => el.inert), false);
      if (viewport.width === 874) await page.setViewportSize(viewport);
      await input.dispatchEvent('compositionstart');
      await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
      await input.dispatchEvent('compositionend');
      assert.equal(await input.inputValue(), '隔离聊天 451');
      await match.click({ button: 'right' });
      const management = page.getByRole('dialog', { name: '管理聊天' });
      await management.waitFor();
      await page.keyboard.press('Control+k');
      await page.keyboard.press('Escape');
      await management.waitFor({ state: 'hidden' });
      assert.equal(await input.inputValue(), '隔离聊天 451');
      if (viewport.width === 874) {
        await input.focus();
        await page.setViewportSize({ width: 874, height: 210 });
        await page.waitForFunction(() => {
          const row = document.querySelector('.search-catalog .browser-thread');
          const rect = row.getBoundingClientRect();
          return rect.bottom <= innerHeight && row.contains(document.elementFromPoint(rect.x + 24, rect.bottom - 4));
        });
      }
      await match.click();
      if (viewport.width === 874) await page.setViewportSize(viewport);
      await page.locator('.chat-header').getByText('隔离聊天 451', { exact: true }).waitFor();
      if (!desktop) {
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await dialog.waitFor();
        assert.equal(await input.inputValue(), '隔离聊天 451');
        assert.equal(await input.evaluate(element => element === document.activeElement), false, '返回搜索不自动弹键盘');
        await input.fill('隔离聊天');
        await dialog.locator('.browser-thread[title="隔离聊天 3"]').waitFor();
        const searchList = dialog.locator('.browser-list');
        const selectedRow = dialog.locator('.browser-thread[data-row-index="16"]');
        await searchList.evaluate(element => { element.scrollTop = 960; });
        await selectedRow.waitFor();
        const title = await selectedRow.getAttribute('title');
        const searchTop = await searchList.evaluate(element => element.scrollTop);
        assert.ok(searchTop > 0);
        await selectedRow.click();
        await page.locator('.chat-header').getByText(title, { exact: true }).waitFor();
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await dialog.waitFor();
        assert.equal(await input.inputValue(), '隔离聊天');
        await page.waitForFunction(top => Math.abs(document.querySelector('.search-catalog .browser-list')?.scrollTop - top) <= 1, searchTop);
        result.searchReturn = { query: await input.inputValue(), before: searchTop, after: await searchList.evaluate(element => element.scrollTop) };
        await dialog.locator('.search-close:focus').waitFor();
        await dialog.getByRole('button', { name: '取消搜索', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        result.searchReturn.focusAfterCancel = await page.evaluate(() => document.activeElement.matches('.navigation-search-launch') ? '搜索入口' : document.activeElement.tagName);
      }
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      await page.getByRole('button', { name: '查看全部项目', exact: true }).click();
      await page.locator('.navigation-pane .browser-thread').first().waitFor();
      await page.locator('.navigation-pane .browser-list').evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction(() => {
        const nav = document.querySelector('.navigation-pane .browser-list nav');
        const row = nav?.querySelector('.catalog-row');
        return row && parseFloat(nav.style.paddingTop) > 0 && nav.clientHeight === 100 * row.clientHeight;
      });
      assert.ok(state.windows.some(window => window.limit === 100), '滚动后按需扩页');
      assert.ok(state.windows.filter(window => !window.query && !window.projectId).every(window => window.limit <= 100), '滚动未要求的历史不继续预取');
      if (desktop) {
        // UI-043 直接检查焦点和边界，避免点击目标行时浏览器自动滚动掩盖定位偏差。
        async function checkListEnds(list, first, last) {
          await list.getByText(first, { exact: true }).waitFor();
          // 从第五行跳转，第一行触发 End 无法复现原来的四行偏差。
          await list.locator('.browser-thread').nth(4).focus();
          for (const [key, expected] of [['End', last], ['Home', first]]) {
            await page.keyboard.press(key);
            const focused = list.locator('.browser-thread:focus');
            await focused.getByText(expected, { exact: true }).waitFor();
            const inView = await focused.evaluate(row => {
              const area = row.closest('.browser-list').getBoundingClientRect();
              const box = row.getBoundingClientRect();
              return box.top >= area.top && box.bottom <= area.bottom;
            });
            assert.ok(inView, key + ' 后焦点行应完整可见：' + expected);
          }
        }
        const list = page.locator('.navigation-pane .browser-list');
        await page.locator('.project-filter').click();
        await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '历史项目' }).click();
        await page.locator('.project-filter:focus').waitFor();
        await checkListEnds(list, '隔离聊天 451', '隔离聊天 500');
        const row = list.locator('.browser-thread:focus');
        await row.press('Shift+F10');
        await management.waitFor();
        await page.keyboard.press('Escape');
        await management.waitFor({ state: 'hidden' });
        await row.waitFor();
        await page.getByRole('button', { name: '已归档', exact: true }).click();
        await checkListEnds(list, '归档隔离聊天 457', '归档隔离聊天 500');
        assert.equal(await list.locator('time, .catalog-manage, small > span').count(), 0);
        await page.getByRole('button', { name: '搜索归档聊天', exact: true }).click();
        await page.getByRole('searchbox').fill('归档隔离聊天');
        await checkListEnds(page.locator('.search-catalog .browser-list'), '归档隔离聊天 457', '归档隔离聊天 500');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '返回聊天', exact: true }).click();
        await list.getByText('隔离聊天 451', { exact: true }).waitFor();
      } else {
        const sendNotification = threadId => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'codex-open-thread', threadId } }));
        const waitForNotifiedChat = title => page.waitForFunction(expected => {
          const hit = document.elementFromPoint(innerWidth / 2, innerHeight * .45);
          return !document.querySelector('dialog[open]') && !!hit?.closest('.chat-pane')
            && document.querySelector('.chat-header h1')?.textContent === expected;
        }, title);
        await page.locator('.project-filter').click();
        await page.getByRole('dialog', { name: '选择项目', exact: true }).waitFor();
        await page.evaluate(sendNotification, 'fixture-1');
        await waitForNotifiedChat('隔离聊天 2');
        await page.getByRole('button', { name: '对话更多操作' }).click();
        await page.getByRole('menuitem', { name: '管理聊天' }).click();
        await page.getByRole('dialog', { name: '管理聊天' }).waitFor();
        await page.evaluate(sendNotification, 'fixture-2');
        await waitForNotifiedChat('隔离聊天 3');
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await page.getByRole('button', { name: '搜索聊天', exact: true }).click();
        await input.fill('隔离聊天 1');
        const streamsBefore = state.threadStreams;
        await dialog.locator('.browser-thread').first().evaluate(row => {
          row.click();
          navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'codex-open-thread', threadId: 'fixture-3' } }));
        });
        await waitForNotifiedChat('隔离聊天 4');
        await page.locator('.header-status .connection-dot.online').waitFor();
        assert.equal(state.threadStreams - streamsBefore, 1, '搜索退出期间只为最终目标打开正文流');
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.app-shell.show-chat') && !document.querySelector('dialog[open]'));
        result.notificationNavigation = ['项目筛选', '聊天管理', '搜索退出后返回列表'];
        if (viewport.width === 402) {
          state.manualReply = true;
          await page.evaluate(sendNotification, 'fixture-4');
          await waitForNotifiedChat('隔离聊天 5');
          const scroller = page.locator('.conversation-scroll');
          const scrollTop = () => scroller.evaluate(element => element.scrollTop);
          const answer = page.locator('#md-list-answer');
          await answer.getByText(/隔离正文第 45 段/).waitFor();
          const atBottom = element => element.scrollHeight - element.clientHeight - element.scrollTop <= 1;
          await page.waitForFunction(atBottom, await scroller.elementHandle());
          const box = await scroller.boundingBox();
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.wheel(0, -60);
          const latest = page.getByRole('button', { name: '回到最新消息', exact: true });
          await latest.waitFor();
          const before = await scrollTop();
          for (let i = 1; i <= 3; i++) {
            state.appendReply();
            await answer.getByText('后台正文更新 ' + i + '。', { exact: true }).waitFor();
          }
          assert.equal(await scrollTop(), before, '轻微上翻后，新正文不抢回滚动位置');
          await latest.click();
          state.appendReply();
          await answer.getByText('后台正文更新 4。', { exact: true }).waitFor();
          await page.waitForFunction(atBottom, await scroller.elementHandle());
          result.shallowReading = { aboveBottom: 60, appended: 3 };
        }
      }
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
