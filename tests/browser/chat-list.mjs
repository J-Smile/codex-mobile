import { emulateDesktopHost } from './workspace-host.mjs';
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

async function checkFocusedRow(list, expected) {
  const focused = list.locator('.browser-thread:focus');
  await focused.getByText(expected, { exact: true }).waitFor();
  const inView = await focused.evaluate(row => {
    const area = row.closest('.browser-list').getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return box.top >= Math.max(0, area.top) && box.bottom <= Math.min(innerHeight, area.bottom)
      && box.left >= Math.max(0, area.left) && box.right <= Math.min(innerWidth, area.right)
      && row.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  });
  assert.ok(inView, '焦点行应完整可见且中心能点中 ' + expected);
}

async function checkFocusedProjectFilter(page, message) {
  assert.ok(await page.locator('.project-filter').evaluate(button => {
    const rect = button.getBoundingClientRect();
    const pane = button.closest('.navigation-content')?.getBoundingClientRect();
    return !!pane && button === document.activeElement
      && rect.top >= Math.max(0, pane.top) && rect.bottom <= Math.min(innerHeight, pane.bottom)
      && rect.left >= Math.max(0, pane.left) && rect.right <= Math.min(innerWidth, pane.right)
      && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  }), message);
}

async function composeSearch(dialog, query) {
  const input = dialog.getByRole('searchbox');
  await input.focus();
  await input.dispatchEvent('compositionstart');
  await input.fill(query);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  assert.equal(await dialog.locator('.browser-list').getAttribute('aria-busy'), 'false', '候选未确认时不切换查询');
  await input.dispatchEvent('compositionend', { data: query });
  // 部分输入法在组合结束后还会补发 input，确认键也可能只保留 229。
  await input.dispatchEvent('input');
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  await input.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
  assert.ok(await input.evaluate(el => document.activeElement === el), '确认或取消候选不打开聊天、不退出搜索');
}

async function checkSearchReturn(page, original, close) {
  // 旧行可能仍在 DOM 中。等目录应答和面板退场，再核对实际恢复的订阅。
  const before = state.windows.length;
  await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/events' && url.searchParams.get('scope') === 'catalog';
    }),
    close(),
  ]);
  await page.locator('dialog[aria-labelledby="global-search-title"]').waitFor({ state: 'hidden' });
  await page.locator('.navigation-pane .catalog-status-bar').getByText('待同步', { exact: true }).waitFor({ state: 'detached' });
  assert.deepEqual(state.windows.slice(before), [original], '取消搜索仅恢复一次原范围和页数的目录订阅');
}

async function checkShortScreenSearch(page, viewport, list, openEmptySearch) {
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

  const projectWindow = state.windows.at(-1);
  await list.evaluate(el => { el.scrollTop = 640; });
  await page.locator('.navigation-search-launch').tap();
  const search = page.getByRole('searchbox', { name: '搜索聊天' });
  await search.fill('隔离聊天');
  await setVisibleHeight(112);
  const matches = page.locator('.search-catalog .browser-list');
  const firstMatch = matches.locator('.browser-thread').first();
  await firstMatch.getByText(rows[0].title, { exact: true }).waitFor();
  await checkHit(firstMatch);
  state.searchGate = Promise.withResolvers();
  await search.fill('隔离聊天 45');
  state.searchGate.resolve(false);
  const retry = matches.getByRole('button', { name: '重试', exact: true });
  await retry.waitFor();
  await checkHit(retry);
  const clear = page.getByRole('button', { name: '清空聊天搜索' });
  await checkHit(clear);
  await retry.focus();
  await clear.tap();
  await retry.waitFor({ state: 'detached' });
  assert.equal(await search.inputValue(), '');
  assert.ok(await search.evaluate(el => document.activeElement === el), '短横屏清空失败的搜索后回到输入框');
  assert.equal(await matches.locator('.browser-thread').count(), 0, '清空后移除旧结果');
  // 新查询也先失败，保留原订阅，模拟未点击重试时目录自行恢复。
  await search.fill('隔离聊天');
  await retry.waitFor();
  state.searchGate = undefined;
  await retry.focus();
  state.publishCatalog();
  await firstMatch.getByText(rows[0].title, { exact: true }).waitFor();
  assert.ok(await search.evaluate(el => document.activeElement === el), '目录恢复撤下焦点所在的重试按钮时回到搜索框');
  await matches.evaluate(el => { el.scrollTop = 512; });
  await setVisibleHeight(0);
  assert.equal(await matches.evaluate(el => el.scrollTop), 512);
  assert.ok(await search.evaluate(el => document.activeElement === el && el.value === '隔离聊天'));
  await checkSearchReturn(page, projectWindow, () => page.getByRole('button', { name: '取消搜索' }).tap());
  await page.locator('.navigation-search-launch:focus').waitFor();
  assert.equal(await filter.innerText(), '历史项目');
  assert.equal(await list.evaluate(el => el.scrollTop), 640);

  await filter.tap();
  await picker.getByRole('button', { name: '全部项目', exact: true }).tap();
  await page.locator('.project-filter:focus').waitFor();
  await firstRow.getByText(rows[0].title, { exact: true }).waitFor();

  // 快捷键从目录中段进入，取消时应回到原行，随后直接从这里继续补页。
  const original = state.windows.at(-1);
  const before = state.windows.length;
  await list.evaluate(el => { el.scrollTop = 640; });
  await list.locator('[data-row-index="10"]').focus();
  await checkFocusedRow(list, rows[10].title);
  const top = await list.evaluate(el => el.scrollTop);
  assert.ok(top > 0);
  await openEmptySearch();
  await search.fill('隔离聊天');
  await firstMatch.getByText(rows[0].title, { exact: true }).waitFor();
  await search.press('ArrowDown');
  await checkFocusedRow(matches, rows[0].title);

  // 换词会关闭旧连接。在页面内暂存已经解析的补页错误，确保它确实送到旧订阅。
  const lateError = await page.evaluateHandle(() => {
    const pending = {};
    const dispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (event) {
      if (event.type !== 'scope-error' || !event.data.includes('暂时无法搜索')) return dispatch.call(this, event);
      EventTarget.prototype.dispatchEvent = dispatch;
      pending.deliver = () => this.dispatchEvent(event);
      return true;
    };
    return pending;
  });
  state.searchGate = Promise.withResolvers();
  await page.keyboard.press('End');
  state.searchGate.resolve(false);
  await page.waitForFunction(pending => !!pending.deliver, lateError);
  state.searchGate = undefined;
  await checkFocusedRow(matches, rows[49].title);
  const nextQuery = '隔离聊天 45';
  const nextMatches = rows.filter(row => row.title.includes(nextQuery));
  await search.fill(nextQuery);
  await setVisibleHeight(112);
  await matches.getByText(nextMatches[1].title, { exact: true }).waitFor();
  await search.press('ArrowDown');
  await page.keyboard.press('End');
  await checkHit(matches.locator('.browser-thread:focus').filter({ hasText: nextMatches.at(-1).title }));
  await setVisibleHeight(0);
  await checkFocusedRow(matches, nextMatches.at(-1).title);
  const readingTop = await matches.evaluate(el => el.scrollTop);
  assert.ok(readingTop > 0);
  await lateError.evaluate(pending => pending.deliver());
  await lateError.dispose();
  await checkFocusedRow(matches, nextMatches.at(-1).title);
  assert.equal(await search.inputValue(), nextQuery);
  const visibleTitles = await matches.locator('.thread-title').allTextContents();
  assert.ok(visibleTitles.every(title => title.includes(nextQuery)), '旧词补页失败不混入旧结果');
  assert.equal(await matches.evaluate(el => el.scrollTop), readingTop);
  assert.equal(await retry.count(), 0, '旧词补页失败不在新结果中显示重试');
  assert.deepEqual(state.windows.slice(before).map(entry => [entry.query, entry.limit]),
    [['隔离聊天', 50], ['隔离聊天', 100], [nextQuery, 50]], '旧失败不重新订阅或扩大新词窗口');
  await checkSearchReturn(page, original, () => page.getByRole('button', { name: '取消搜索' }).tap());
  await checkFocusedRow(list, rows[10].title);
  assert.equal(await list.evaluate(el => el.scrollTop), top, '收键盘并取消搜索后保留原目录位置');
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://fixture');
  const json = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  if (url.pathname.startsWith('/api/')) {
    state.calls.push({ path: url.pathname, query: url.search, method: request.method });
    if (url.pathname === '/api/session') return json({ capabilities });
    if (url.pathname === '/api/projects') return json({ projects, capabilities });
    if (url.pathname === '/api/operations') return json({ operations: state.operations || [], results: [] });
    if (url.pathname === '/api/update-settings') return json({ version: '0.5.4', mode: 'manual', update: { phase: 'idle' } });
    if (url.pathname === '/api/events' && url.searchParams.get('scope') === 'catalog') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const projectId = url.searchParams.get('projectId');
      const query = url.searchParams.get('query') || '';
      const archived = url.searchParams.has('archived');
      const unassigned = url.searchParams.has('unassigned');
      const catalog = archived ? state.archivedRows : rows;
      const matches = catalog.filter(row => (!projectId || row.projectId === projectId) && row.title.includes(query));
      const entries = unassigned ? [] : matches.slice(0, limit);
      state.windows.push({ limit, projectId, unassigned, archived, query, rows: entries.length });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const current = state;
      const publishCatalog = (success = true, snapshot = entries, visibleProjects = projects) => {
        if (response.destroyed) return;
        if (!success) return response.write('event: scope-error\ndata: ' + JSON.stringify({ message: query ? '暂时无法搜索' : '暂时无法加载更早聊天' }) + '\n\n');
        // 仅用于跨组件回焦夹具，模拟管理操作后的搜索快照移除原行。
        const visibleEntries = query && current.removedSearchId
          ? snapshot.filter(row => row.id !== current.removedSearchId)
          : snapshot;
        const threads = visibleEntries.map((row, index) => ({
          ...row, pinnedIndex: current.pinAll ? index : row.id === current.pinnedId ? 1 : undefined,
          status: row.id === 'fixture-2' ? { type: 'active', activeFlags: current.waitingFlags } : row.status,
        }));
        const nextCursor = matches.length > limit && visibleEntries.length === limit ? 'next' : null;
        response.write('event: scope\ndata: ' + JSON.stringify({ scope: 'catalog', epoch: 'list-fixture', revision: ++current.revision, mode: 'snapshot', data: { threads, nextCursor, projects: visibleProjects, capabilities } }) + '\n\n');
      };
      current.publishCatalog = publishCatalog;
      const gate = query ? current.searchGate : current.pageGate;
      if (gate) gate.promise.then(publishCatalog);
      else publishCatalog();
      const timer = setInterval(() => response.write('event: heartbeat\ndata: {}\n\n'), 15_000);
      request.on('close', () => clearInterval(timer)); return;
    }
    if (/^\/api\/threads\/[^/]+\/events$/.test(url.pathname)) {
      const threadId = url.pathname.split('/')[3];
      const thread = { ...(rows.find(row => row.id === threadId) ?? state.archivedRows.find(row => row.id === threadId)), pinnedIndex: null };
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      state.threadStreams++;
      const current = state;
      let text = current.manualReply || current.longReply
        ? Array.from({ length: 45 }, (_, index) => '隔离正文第 ' + (index + 1) + ' 段。用于检查流式追加后的阅读位置。').join('\n\n')
        : '隔离流式正文。';
      let tick = 0;
      const turn = { id: 'turn', status: 'inProgress', items: [{ id: 'list-answer', type: 'agentMessage', text }] };
      const questionThread = thread.id === 'fixture-2' && current.waitingFlags.includes('waitingOnUserInput');
      const interactions = [];
      if (questionThread) {
        thread.status = { type: 'active', activeFlags: current.waitingFlags };
        interactions.push({ id: 'list-question', turnId: turn.id, kind: 'questions', title: '继续任务', replySupported: true,
          questions: [{ id: 'next', question: '下一步检查什么？', options: [] }] });
        current.resolveQuestion = () => {
          interactions.length = 0;
          thread.status = 'active';
          turn.items[0].text = text;
          snapshot();
        };
      }
      let sent = false;
      const snapshot = () => {
        if (response.destroyed) return;
        response.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns: [turn], nextCursor: null, interactions, connection: 'live',
          capabilities: questionThread ? { ...capabilities, interactions: true } : capabilities }) + '\n\n');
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
  for (const { entry = 'mobile', hasTouch = entry === 'mobile', shortCatalog = false, firstPageRetry = false, ...viewport } of [
    { width: 320, height: 360, shortCatalog: true }, { width: 932, height: 240, entry: 'pc', shortCatalog: true },
    { width: 880, height: 210, entry: 'desktop', shortCatalog: true },
    { width: 881, height: 210, entry: 'desktop', hasTouch: true, shortCatalog: true },
    { width: 402, height: 874 }, { width: 874, height: 402 }, { width: 568, height: 320 },
    { width: 960, height: 768, entry: 'pc' }, { width: 1366, height: 768, entry: 'web' }, { width: 1280, height: 900, entry: 'desktop' },
    { width: 390, height: 844, firstPageRetry: true }, { width: 1440, height: 900, entry: 'pc', firstPageRetry: true },
    { width: 1280, height: 800, entry: 'desktop', firstPageRetry: true },
  ]) {
    const native = entry === 'desktop';
    const desktop = native || viewport.width >= 1000;
    // 短横屏同时验证归档补页，其他尺寸保留原有的单页归档。
    const archivedRows = rows.slice(viewport.width === 568 ? -100 : -44).map(row => ({ ...row, id: 'archive-' + row.id, title: '归档' + row.title, archived: true }));
    state = { calls: [], windows: [], archivedRows, tick: 0, threadStreams: 0, closedThreadStreams: 0, revision: 0, waitingFlags: ['waitingOnApproval'] };
    if (entry === 'pc' && !shortCatalog && !desktop) state.pinnedId = rows[30].id;
    if (shortCatalog && entry === 'mobile') state.operations = [{ id: 'short-notice-0001', target: rows[0].id, kind: 'message', phase: 'unknown' }];
    const task = setInterval(() => state.tick++, 100);
    const context = await browser.newContext({ viewport, hasTouch, reducedMotion: 'reduce', serviceWorkers: 'block', colorScheme: viewport.width === 402 ? 'dark' : 'light' });
    const page = await context.newPage(); await emulateDesktopHost(page); page.setDefaultTimeout(12_000);
    page.on('pageerror', error => errors.push({ viewport, message: error.message }));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const result = { viewport, entry, desktop, status: 'passed', requests: state.windows };
    try {
      if (firstPageRetry) state.pageGate = Promise.withResolvers();
      if (native) await page.addInitScript(() => { window.isTauri = true; });
      await page.goto(origin + '/');
      const list = page.locator('.navigation-pane .browser-list');
      const firstRow = list.locator('.browser-thread').first();
      const footer = page.locator('.navigation-footer');
      if (firstPageRetry) {
        const retry = list.getByRole('button', { name: '重试', exact: true });
        const label = page.locator('.navigation-pane .catalog-label');
        for (const archived of [false, true]) {
          if (archived) {
            state.pageGate = Promise.withResolvers();
            await page.getByRole('button', { name: '已归档', exact: true }).press('Enter');
          }
          state.pageGate.resolve(false);
          await retry.waitFor();
          assert.equal(await label.innerText(), archived ? '已归档' : '最近活动');
          await retry.focus();
          for (const recover of [false, true]) {
            state.pageGate = Promise.withResolvers();
            await page.keyboard.down('Enter');
            await retry.waitFor({ state: 'detached' });
            await list.getByText('正在读取聊天…', { exact: true }).waitFor();
            await page.keyboard.down('Enter');
            assert.ok(await label.evaluate(el => el === document.activeElement), '首页重试等待时焦点在当前目录状态');
            state.pageGate.resolve(recover);
            if (recover) await firstRow.waitFor();
            else await retry.waitFor();
            await page.keyboard.down('Enter');
            await page.keyboard.up('Enter');
            assert.ok(await label.evaluate(el => el === document.activeElement), '首页再失败或恢复后，按住 Enter 仍停在目录状态');
            if (!recover) {
              await page.keyboard.press('Tab');
              assert.ok(await retry.evaluate(el => el === document.activeElement), '再失败后从目录状态按 Tab 继续重试');
            }
          }
        }
        const requests = state.calls.filter(call => call.path === '/api/events')
          .map(call => Object.fromEntries(new URLSearchParams(call.query))).filter(params => params.scope === 'catalog');
        const normal = { scope: 'catalog', parts: '1', window: 'recent', limit: '50' };
        const archive = { ...normal, archived: 'true', window: '1' };
        assert.deepEqual(requests, [normal, normal, normal, archive, archive, archive], '两个目录各首读一次、重试两次，持键不改范围或增加订阅');
        assert.equal(state.threadStreams, 0, '首页重试和恢复后按住 Enter 不打开聊天');
        continue;
      }
      await firstRow.waitFor();
      async function checkDirectoryTargets(safe) {
        const listBox = await list.boundingBox();
        const firstBox = await firstRow.boundingBox();
        const footerBox = await footer.boundingBox();
        assert.ok(listBox && firstBox && firstBox.y >= listBox.y && firstBox.y + firstBox.height <= listBox.y + listBox.height, '短屏首行应完整落在可滚动目录内');
        assert.ok(footerBox && listBox.y + listBox.height <= footerBox.y && footerBox.y + footerBox.height <= viewport.height, '短屏目录与页脚不能重叠');
        const targets = [['首行', desktop && !hasTouch ? 30 : 44], ['Codex Token 用量', 44], ['打开设置', 44]];
        if (desktop) targets.push(['切换电脑', 38]);
        for (const [name, minimum] of targets) {
          const button = name === '首行' ? firstRow : footer.getByRole('button', { name, exact: true });
          assert.ok(await button.evaluate((element, { inset, minimum }) => {
            const rect = element.getBoundingClientRect();
            return rect.width >= 44 && rect.height >= minimum
              && rect.left >= inset.left && rect.right <= innerWidth - inset.right
              && rect.top >= 0 && rect.bottom <= innerHeight - inset.bottom
              && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }, { inset: safe, minimum }), name + ' 应在安全区内且能点中');
        }
        return { listHeight: listBox.height, firstRowHeight: firstBox.height, footerTop: footerBox.y };
      }
      if (shortCatalog) {
        if (entry === 'mobile') {
          const notice = page.getByRole('region', { name: '待确认的操作' });
          await notice.waitFor();
          assert.ok((await notice.boundingBox()).height >= 44, '操作提示保留可滚动的阅读区域');
        }
        // 从目录头部滚到页脚，测量前不让定位器自动滚动到目标按钮。
        const header = page.locator('.navigation-header');
        if (hasTouch) {
          const touch = await context.newCDPSession(page);
          const { x, start, end, overflow, hit } = await header.evaluate(element => {
            const box = element.getBoundingClientRect();
            const pane = element.closest('.navigation-content');
            const x = box.left + box.width / 2;
            const start = box.bottom - 4;
            return { x, start, end: box.top + 4, overflow: pane.scrollHeight - pane.clientHeight,
              hit: element.contains(document.elementFromPoint(x, start)) };
          });
          assert.ok(hit && overflow > 0, '手势从可滚动目录的头部开始');
          // 固定匀速上滑、停稳抬手，避免相邻事件时间过近产生反向惯性。
          const time = Date.now() / 1000 - 0.5;
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: start }], timestamp: time });
          for (let step = 1; step <= 3; step++) {
            const y = start + (end - start) * step / 3;
            await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }], timestamp: time + step / 10 });
          }
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], timestamp: time + 0.5 });
          await touch.detach();
        } else {
          await header.hover();
          await page.mouse.wheel(0, viewport.height);
        }
        await page.waitForFunction(() => {
          const navigation = document.querySelector('.navigation-content');
          return navigation.scrollTop > 0 && navigation.scrollTop + navigation.clientHeight >= navigation.scrollHeight - 1;
        });
        assert.equal(await list.evaluate(element => element.scrollTop), 0, '外层滚动不带走首条聊天');
        result.shortCatalog = await checkDirectoryTargets({ left: 0, right: 0, bottom: 0 });
        await firstRow.hover();
        await page.mouse.wheel(0, 128);
        await page.waitForFunction(() => document.querySelector('.navigation-pane .browser-list').scrollTop >= 128);
        const top = await list.evaluate(element => element.scrollTop);
        const navigation = page.locator('.navigation-content');
        const outerTop = await navigation.evaluate(element => element.scrollTop);
        assert.ok(outerTop > 0, '切换前导航仍滚到了页脚');
        async function checkCatalogButton(name) {
          const button = page.getByRole('button', { name, exact: true });
          assert.ok(await button.evaluate(element => {
            const rect = element.getBoundingClientRect();
            const pane = element.closest('.navigation-content').getBoundingClientRect();
            return element === document.activeElement
              && rect.top >= Math.max(0, pane.top) && rect.bottom <= Math.min(innerHeight, pane.bottom)
              && rect.left >= Math.max(0, pane.left) && rect.right <= Math.min(innerWidth, pane.right)
              && element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }), name + ' 应持焦、完整可见且能点中');
        }
        // 不让定位器自动滚动到按钮，直接核对切换目录后的原生回焦。
        await page.getByRole('button', { name: '已归档', exact: true }).evaluate(button => button.focus({ preventScroll: true }));
        await checkCatalogButton('已归档');
        await page.keyboard.press('Enter');
        await checkCatalogButton('返回聊天');
        if (desktop && !hasTouch) {
          assert.equal(await navigation.evaluate(element => element.scrollTop), outerTop, '返回入口已完整可见时外层不滚动');
        }
        await firstRow.getByText(archivedRows[0].title, { exact: true }).waitFor();
        await page.keyboard.press('Enter');
        await checkCatalogButton('已归档');
        assert.equal(await list.evaluate(element => element.scrollTop), top, '往返归档后保留普通目录的阅读位置');
        await page.setViewportSize({ width: viewport.width, height: 720 });
        await page.waitForFunction(() => {
          const navigation = document.querySelector('.navigation-content');
          return navigation.clientHeight === 720 && navigation.scrollTop === 0;
        });
        assert.equal(await list.evaluate(element => element.scrollTop), top, '恢复高度后保留目录内的阅读位置');
        continue;
      }
      await page.waitForTimeout(1600);
      result.firstScreen = { subscriptions: state.windows.length, cumulativeRows: state.windows.reduce((sum, entry) => sum + entry.rows, 0), renderedRows: await page.locator('.navigation-pane .browser-thread').count() };
      assert.equal(result.firstScreen.subscriptions, 1, '空项目不引发额外订阅');
      assert.equal(result.firstScreen.cumulativeRows, 50);
      if (!desktop) assert.ok(await page.locator('.navigation-header').getByRole('heading', { name: '聊天', exact: true }).isVisible());
      const focusedRow = list.locator('.browser-thread:focus');
      const preview = page.locator('.thread-preview');
      const statusBar = page.locator('.navigation-pane .catalog-status-bar');
      const applyOrder = statusBar.locator('.catalog-update');
      const archiveLabel = statusBar.getByText('已归档', { exact: true });
      const management = page.getByRole('dialog', { name: '管理聊天' });
      // dialog 关闭后立即退出可访问树，内容卸载才能说明业务回焦已开始。
      const managementContent = page.locator('dialog .thread-management');
      const managementSurface = management.locator('.native-sheet-panel');
      const visibleCount = await list.evaluate(el => Math.ceil(el.clientHeight / el.querySelector('.catalog-row').getBoundingClientRect().height));
      assert.ok(result.firstScreen.renderedRows <= visibleCount + 5, '只渲染可见行和预留的五行');
      assert.equal(await firstRow.getAttribute('aria-keyshortcuts'), entry === 'mobile' ? null : 'Shift+F10 ContextMenu');
      async function openManagement(thread, key, source = list) {
        const target = source.locator('.browser-thread:focus');
        await target.getByText(thread.title, { exact: true }).waitFor();
        assert.equal(await target.getAttribute('aria-keyshortcuts'), 'Shift+F10 ContextMenu');
        await page.keyboard.press(key);
        await management.getByText(thread.title, { exact: true }).waitFor();
      }
      async function closeManagement(thread, source = list) {
        await page.keyboard.press('Escape');
        await managementContent.waitFor({ state: 'detached' });
        await checkFocusedRow(source, thread.title);
      }
      const shortcut = desktop ? 'Meta+k' : 'Control+k';
      async function openEmptySearch() {
        const before = state.windows.length;
        await page.keyboard.press(shortcut);
        const search = page.getByRole('dialog', { name: '搜索聊天', exact: true });
        await search.locator('input[type="search"]:focus').waitFor();
        await search.getByText('输入聊天名称', { exact: true }).waitFor();
        assert.equal(await preview.count(), 0, '搜索打开时收起侧栏预览');
        assert.equal(state.windows.length, before, '空词不订阅搜索目录');
      }
      async function checkPagingRetry(list, input) {
        const before = state.windows.length;
        const streamsBefore = state.threadStreams;
        const { rows: loaded, query, archived } = state.windows.at(-1);
        const matches = (archived ? archivedRows : rows).filter(row => row.title.includes(query));
        const last = matches[loaded - 1].title;
        const scrollTop = () => list.evaluate(el => el.scrollTop);
        const gate = query ? 'searchGate' : 'pageGate';
        async function checkRetryFocus() {
          if (input) assert.ok(await input.evaluate(el => document.activeElement === el), '同词补页重试回到搜索框');
          else await checkFocusedRow(list, last);
        }
        if (input) {
          await page.keyboard.press('ArrowDown');
          await checkFocusedRow(list, matches[0].title);
        }
        state[gate] = Promise.withResolvers();
        await page.keyboard.press('End');
        await checkFocusedRow(list, last);
        const top = await scrollTop();
        assert.ok(top > 0);
        state[gate].resolve(false);
        const retry = list.getByRole('button', { name: '重试', exact: true });
        await retry.waitFor();
        await checkFocusedRow(list, last);
        assert.equal(await scrollTop(), top, '补页失败不移动原末行');
        await page.keyboard.press('Tab');
        assert.ok(await retry.evaluate(button => {
          const box = button.getBoundingClientRect();
          const area = button.closest('.browser-list').getBoundingClientRect();
          return document.activeElement === button && box.width >= 44 && box.height >= 44
            && box.top >= Math.max(0, area.top) && box.bottom <= Math.min(innerHeight, area.bottom)
            && box.left >= Math.max(0, area.left) && box.right <= Math.min(innerWidth, area.right)
            && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }), '末行按 Tab 到达完整可见且能点中的重试按钮');
        if (entry === 'pc' && !desktop) {
          // 补页已明确失败，临时离开列表再回来仍应等待手动重试。
          const retryPosition = await scrollTop();
          await openEmptySearch();
          await page.keyboard.press('Escape');
          await list.locator('.browser-error button:focus').waitFor();
          assert.equal(await scrollTop(), retryPosition, '从搜索回到重试按钮时保留阅读位置');
          assert.equal(state.windows.length, before + 1, '关闭搜索不自动重试失败的补页');
        }

        state[gate] = Promise.withResolvers();
        if (desktop) await page.keyboard.press('Space');
        else await page.keyboard.down('Enter');
        await retry.waitFor({ state: 'detached' });
        await checkRetryFocus();
        const retryTop = await scrollTop();
        assert.ok(retryTop > 0, '重试等待期间不回顶');
        if (!desktop) await page.keyboard.down('Enter');
        if (desktop && !input) {
          await preview.getByText(last, { exact: true }).waitFor();
          await page.keyboard.press('ArrowDown');
          await checkFocusedRow(list, last);
          assert.deepEqual(await preview.locator('strong').allTextContents(), [last], '已在末行时继续向下不打断预览');
        }
        const nextRow = list.locator('[data-row-index="' + loaded + '"]');
        if (entry === 'pc' && !desktop) {
          // 普通网页上先往回读一行，重试快照同时把首条聊天置顶。
          await page.keyboard.press('ArrowUp');
          const previous = matches[loaded - 2].title;
          await checkFocusedRow(list, previous);
          const readingTop = await scrollTop();
          state.pinnedId = matches[0].id;
          state[gate].resolve(true);
          await applyOrder.waitFor();
          await checkFocusedRow(list, previous);
          assert.equal(await focusedRow.getAttribute('data-row-index'), String(loaded - 2), '延后插入置顶标题，不推移原行');
          assert.equal(await nextRow.locator('.thread-title').textContent(), matches[loaded].title, '暂缓重排期间已接上新页');
          assert.equal(await scrollTop(), readingTop, '扩窗时保留用户继续阅读的位置');
          state.pinnedId = undefined;
          state.publishCatalog();
          await applyOrder.waitFor({ state: 'detached' });
          await checkFocusedRow(list, previous);
          await page.keyboard.press('ArrowDown');
        } else state[gate].resolve(true);
        await nextRow.waitFor({ state: 'attached' });
        state[gate] = undefined;
        await checkRetryFocus();
        if (!desktop) {
          await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
          await checkRetryFocus();
        }
        assert.equal(await scrollTop(), retryTop, '补页成功后保留回焦时的阅读位置');
        if (desktop && !input) assert.deepEqual(await preview.locator('strong').allTextContents(), [last], '追加新页不打断原末行预览');
        await page.keyboard.press('ArrowDown');
        await checkFocusedRow(list, matches[input ? 0 : loaded].title);
        if (input) {
          await page.keyboard.press('ArrowUp');
          await checkRetryFocus();
          assert.equal(await input.inputValue(), query);
        }
        const attempts = state.windows.slice(before);
        assert.equal(state.threadStreams, streamsBefore, '重试回焦和补页完成时按住 Enter 不打开聊天');
        assert.deepEqual(attempts.map(entry => entry.limit), [loaded + 50, loaded + 50], '触底和手动重试各订阅一次同一窗口');
        assert.ok(attempts.every(entry => entry.query === query && !entry.projectId && !entry.unassigned && entry.archived === archived), '补页和重试保留查询、归档与全部项目范围');
      }
      async function checkPagingFromFooter() {
        const before = state.windows.length;
        const loaded = state.windows.at(-1).rows;
        await page.locator('.navigation-footer').getByRole('button').first().focus();
        await page.keyboard.press('Shift+Tab');
        // 让浏览器自己滚到“继续查看”，不点击按钮，也不主动滚动列表。
        await list.locator('[data-row-index="' + loaded + '"]').waitFor({ state: 'attached' });
        await checkFocusedRow(list, rows[loaded - 1].title);
        await page.keyboard.press('ArrowDown');
        await checkFocusedRow(list, rows[loaded].title);
        assert.deepEqual(state.windows.slice(before).map(entry => entry.limit), [loaded + 50], '从页脚反向进入列表只补一次');
      }
      async function checkSearchShortcut() {
        const original = state.windows.at(-1);
        const title = await focusedRow.locator('.thread-title').innerText();
        const top = await list.evaluate(el => el.scrollTop);
        assert.ok(top > 0, '从已翻页的虚拟窗口打开搜索');
        if (desktop) await preview.getByText(title, { exact: true }).waitFor();

        await openEmptySearch();
        await checkSearchReturn(page, original, () => page.keyboard.press(desktop ? shortcut : 'Escape'));
        await checkFocusedRow(list, title);
        assert.equal(await list.evaluate(el => el.scrollTop), top, '关闭搜索保留原行阅读位置');
      }
      async function checkArchiveFocus() {
        assert.equal(await applyOrder.count(), 0);
        assert.ok(await archiveLabel.evaluate(el => el === document.activeElement), '焦点留在已归档状态文字');
        assert.equal(await list.evaluate(el => el.scrollTop), 0);
      }
      async function checkEmptyArchive(nextButton) {
        state.publishCatalog(true, []);
        await list.getByText('没有已归档聊天', { exact: true }).waitFor();
        await checkArchiveFocus();
        await page.keyboard.press('Tab');
        // 短屏没有列表操作时，浏览器可能先聚焦可滚动区域。
        if (await list.evaluate(el => el === document.activeElement)) {
          assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight));
          await page.keyboard.press('Tab');
        }
        assert.ok(await nextButton.evaluate(el => el === document.activeElement), 'Tab 能到达空归档的下一个操作');
      }
      if (entry === 'pc' && !desktop) {
        assert.equal(await page.locator('.desktop-workspace').count(), 0, '窄窗网页使用单栏');
        // 在列表顶部跨到置顶项。面板接管焦点后，目录可以直接应用取消置顶的快照。
        await list.locator('[data-row-index="2"]').press('ArrowUp');
        await openManagement(rows[30], 'Shift+F10');
        state.pinnedId = undefined;
        state.publishCatalog();
        await list.getByText(rows[30].title, { exact: true }).waitFor({ state: 'detached' });
        await closeManagement(rows[30]);
        assert.equal(await focusedRow.getAttribute('data-row-index'), '30');
        assert.equal(state.windows.length, 1, '回到原聊天无需补页');

        await page.keyboard.press('End');
        await list.locator('[data-row-index="50"]').waitFor({ state: 'attached' });
        await page.keyboard.press('ArrowDown');
        await openManagement(rows[50], 'ContextMenu');
        await closeManagement(rows[50]);
        assert.deepEqual(state.windows.map(window => window.limit), [50, 100], '只有 End 触发一次补页');
        await checkPagingRetry(list);
        await checkPagingFromFooter();
        await checkSearchShortcut();

        // 同一普通网页调宽，滚轮只移动视口，管理仍跟随键盘选中的聊天。
        const beforeResize = state.windows.length;
        result.listResize = [];
        async function recordWindow() {
          const snapshot = await list.evaluate(element => {
            const buttons = element.querySelectorAll('.browser-thread');
            return {
              width: innerWidth, top: element.scrollTop, height: element.clientHeight,
              rowHeight: buttons[0].closest('.catalog-row').offsetHeight,
              first: Number(buttons[0].dataset.rowIndex), last: Number(buttons[buttons.length - 1].dataset.rowIndex),
              index: Number(document.activeElement.dataset.rowIndex),
            };
          });
          const thread = rows[snapshot.index];
          await checkFocusedRow(list, thread.title);
          assert.ok(snapshot.last - snapshot.first + 1 <= Math.ceil(snapshot.height / snapshot.rowHeight) + 11,
            '切换布局仍只渲染可见行、边缘残行和上下各五行');
          result.listResize.push({ ...snapshot, id: thread.id });
        }
        await recordWindow();
        for (const width of [1280, 1440]) {
          const index = Number(await focusedRow.getAttribute('data-row-index'));
          const original = await focusedRow.elementHandle();
          await page.setViewportSize({ width, height: 900 });
          await page.locator('.app-shell.desktop-workspace').waitFor();
          assert.ok(await page.evaluate(() => location.pathname === '/' && !location.search
            && document.documentElement.matches('[data-desktop-workspace]:not([data-desktop-client])')
            && !navigator.maxTouchPoints && matchMedia('(hover: hover) and (pointer: fine)').matches));
          assert.ok(await original.evaluate(row => row === document.activeElement), '调宽保留原聊天按钮和键盘焦点');
          await recordWindow();
          await focusedRow.hover();
          await list.locator('.browser-thread:hover').getByText(rows[index].title, { exact: true }).waitFor();
          const top = await list.evaluate(el => el.scrollTop);
          await page.mouse.wheel(0, await focusedRow.evaluate(row => row.offsetHeight * 2));
          await page.waitForFunction(previous => document.querySelector('.navigation-pane .browser-list').scrollTop > previous, top);
          await checkFocusedRow(list, rows[index].title);
          await page.keyboard.press('ArrowDown');
          const next = rows[index + 1];
          await checkFocusedRow(list, next.title);
          await openManagement(next, 'Shift+F10');
          await closeManagement(next);
          assert.ok(await list.evaluate(el => [document.documentElement, el.closest('.navigation-pane'), el]
            .every(area => area.scrollWidth <= area.clientWidth + 1)), width + 'px 的网页和聊天目录不横向溢出');
          assert.equal(state.windows.length, beforeResize, '调宽、滚轮和键盘管理不增加目录订阅');
          assert.equal(state.threadStreams, 0, '从悬停切回键盘管理不打开正文');
        }
        // 缩到单栏后，搜索返回应保持原有的键盘行为。
        const lastFocused = await focusedRow.locator('.thread-title').innerText();
        await page.setViewportSize(viewport);
        await page.locator('.app-shell:not(.desktop-workspace)').waitFor();
        await checkFocusedRow(list, lastFocused);
        await recordWindow();
        assert.equal(state.windows.length, beforeResize, '缩回单栏不额外补页');

        // 选择第二条，确保关闭嵌套管理后没有回到搜索框或第一条结果。
        const beforeSearch = state.windows.length;
        await page.getByRole('button', { name: '搜索聊天', exact: true }).press('Enter');
        const input = page.getByRole('searchbox', { name: '搜索聊天', exact: true });
        const resultsList = page.locator('.search-catalog .browser-list');
        const query = '隔离聊天 45';
        const second = rows[449];
        await input.fill(query);
        await resultsList.getByText(second.title, { exact: true }).waitFor();
        await input.press('ArrowDown');
        await page.keyboard.press('ArrowDown');
        await openManagement(second, 'Shift+F10', resultsList);
        await closeManagement(second, resultsList);
        assert.equal(await input.inputValue(), query);
        assert.deepEqual(state.windows.slice(beforeSearch).map(window => window.query), [query], '管理开合不重新订阅搜索');
        assert.equal(state.threadStreams, 0, '管理快捷键和回焦不打开聊天正文');

        // 普通网页从刚回焦的第二项进入聊天，按住 Enter 返回时不能顺带取消搜索。
        const focusedResult = resultsList.locator('.browser-thread:focus');
        await focusedResult.hover();
        const halfRow = await focusedResult.evaluate(row => row.offsetHeight / 2);
        await page.mouse.wheel(0, halfRow);
        await page.waitForFunction(top => document.querySelector('.search-catalog .browser-list')?.scrollTop >= top, halfRow);
        await checkFocusedRow(resultsList, second.title);
        const searchTop = await resultsList.evaluate(el => el.scrollTop);
        assert.ok(searchTop > 0, '选聊前搜索结果已滚离顶部');
        await Promise.all([
          page.waitForResponse(response => new URL(response.url()).pathname === '/api/threads/' + second.id + '/events'),
          page.keyboard.press('Enter'),
        ]);
        await page.locator('.chat-header').getByText(second.title, { exact: true }).waitFor();
        const beforeReturn = state.windows.length;
        const cancel = page.getByRole('dialog', { name: '搜索聊天', exact: true }).locator('.search-close:focus');
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).focus();
        try {
          await Promise.all([
            page.waitForResponse(response => {
              const url = new URL(response.url());
              return url.pathname === '/api/events' && url.searchParams.get('query') === query;
            }),
            page.keyboard.down('Enter'),
          ]);
          await cancel.waitFor();
          await resultsList.getByText(second.title, { exact: true }).waitFor();
          await page.waitForFunction(top => document.querySelector('.search-catalog .browser-list')?.scrollTop === top, searchTop);
          await page.keyboard.down('Enter');
        } finally { await page.keyboard.up('Enter'); }
        assert.ok(await cancel.isVisible(), '按住 Enter 返回后仍停在取消搜索按钮');
        assert.equal(await input.inputValue(), query);
        assert.deepEqual(state.windows.slice(beforeReturn), [state.windows[beforeSearch]], '返回只恢复一次同词搜索');
        result.searchReturn = { query, before: searchTop, after: await resultsList.evaluate(el => el.scrollTop) };
        assert.equal(result.searchReturn.after, searchTop);
        await checkSearchReturn(page, state.windows[beforeSearch - 1], () => page.keyboard.press('Enter'));
        await page.locator('#global-search-title').waitFor({ state: 'detached' });
        result.searchReturn.focusAfterCancel = await page.evaluate(() => document.activeElement.matches('.navigation-search-launch') ? '搜索入口' : document.activeElement.tagName);
        assert.equal(result.searchReturn.focusAfterCancel, '搜索入口', '松开再按 Enter 取消后回到搜索入口');
        assert.equal(state.threadStreams, 1, '选聊往返只打开一次正文');
        // 全置顶从首屏开始。标题持焦时新页保留普通行，应用更新后才按新分组收起。
        const beforePins = state.windows.length;
        state.pinAll = true;
        await page.goto(origin + '/');
        const heading = list.locator('.pinned-heading');
        await heading.focus();
        await page.keyboard.down('Enter');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.equal(await heading.getAttribute('aria-expanded'), 'false', '按住 Enter 只折叠一次');
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('codex-mobile-sidebar')).pinned), false);
        await applyOrder.waitFor();
        await firstRow.getByText(rows[50].title, { exact: true }).waitFor();
        assert.equal(await heading.getAttribute('aria-expanded'), 'false');
        assert.ok(await heading.evaluate(el => document.activeElement === el));
        await page.keyboard.press('Enter');
        assert.equal(await heading.getAttribute('aria-expanded'), 'true', '松开再按可以展开');
        await page.keyboard.press('Space');
        assert.equal(await heading.getAttribute('aria-expanded'), 'false', '空格仍能折叠');
        assert.ok(await heading.evaluate(el => document.activeElement === el));
        assert.deepEqual(state.windows.slice(beforePins).map(entry => entry.limit), [50, 100]);

        state.pageGate = Promise.withResolvers();
        await applyOrder.press('Enter');
        await list.locator('.browser-status[role="status"]').waitFor();
        const label = statusBar.getByText('最近活动', { exact: true });
        assert.ok(await label.evaluate(el => document.activeElement === el), '应用更新后回到状态文字');
        state.pageGate.resolve(true);
        await list.locator('.load-more').waitFor();
        assert.equal(await list.locator('.browser-thread').count(), 0);
        assert.equal(await heading.getAttribute('aria-expanded'), 'false');
        assert.ok(await label.evaluate(el => document.activeElement === el));
        await page.keyboard.press('Tab');
        await statusBar.locator('button.catalog-count:focus').waitFor();
        await page.keyboard.press('Tab');
        await list.locator('.pinned-heading:focus').waitFor();
        await page.keyboard.press('Shift+Tab');
        await statusBar.locator('button.catalog-count:focus').waitFor();
        await page.keyboard.press('Enter');
        await list.locator('.pinned-heading:focus').waitFor();
        assert.equal(await heading.getAttribute('aria-expanded'), 'false', '定位到折叠置顶组不更改折叠偏好');
        assert.deepEqual(state.windows.slice(beforePins).map(entry => entry.limit), [50, 100, 150],
          '应用更新使列表再次变短，状态区持焦时新页直接折叠，不再连续扩窗');
        assert.ok(state.calls.every(call => call.method === 'GET'), '关闭管理不提交变更');
        continue;
      }
      if (viewport.width === 568) {
        // 直连入口没有切换电脑，单独模拟横屏安全区。
        const safe = { left: 44, right: 44, bottom: 24 };
        await page.addStyleTag({ content: `:root { --safe-left: ${safe.left}px; --safe-right: ${safe.right}px; --safe-bottom: ${safe.bottom}px; }` });
        for (const archived of [false, true]) {
          if (archived) await page.getByRole('button', { name: '已归档', exact: true }).tap();
          await firstRow.getByText((archived ? archivedRows : rows)[0].title, { exact: true }).waitFor();
          if (archived) {
            const archiveProjectFilter = page.locator('.project-filter');
            await archiveProjectFilter.press('Enter');
            await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ has: page.getByText('空项目', { exact: true }) }).click();
            await page.locator('.project-filter:focus').waitFor();
            await list.getByText('没有已归档聊天', { exact: true }).waitFor();
            const emptyArchiveStart = state.windows.length;
            await page.getByRole('button', { name: '查看全部项目', exact: true }).press('Enter');
            await firstRow.getByText(archivedRows[0].title, { exact: true }).waitFor();
            await checkFocusedProjectFilter(page, '横屏归档空项目键盘返回后项目筛选持焦且完整可见');
            assert.deepEqual(state.windows.slice(emptyArchiveStart).map(entry => [entry.projectId, entry.archived, entry.query, entry.unassigned]), [
              [null, true, '', false],
            ], '横屏归档空项目返回全部项目只订阅一次归档范围');
          }
          const bounds = await checkDirectoryTargets(safe);
          if (!archived) {
            result.shortLandscape = bounds;
            await checkShortScreenSearch(page, viewport, list, openEmptySearch);
            await checkPagingRetry(list);
            await checkPagingFromFooter();
          }
        }
        await page.screenshot({ path: path.join(output, 'chat-list-short-landscape.png') });
        await firstRow.focus();
        const lastBeforeRetry = archivedRows[state.windows.at(-1).rows - 1];
        await checkPagingRetry(list);
        assert.equal(state.windows.at(-1).rows, archivedRows.length, '切换为单行和空归档前已补齐全部归档');
        await page.keyboard.press('Home');
        await checkFocusedRow(list, archivedRows[0].title);
        const beforeEmpty = state.windows.length;
        state.publishCatalog(true, [archivedRows.at(-1)]);
        await applyOrder.press('Enter');
        await firstRow.getByText(archivedRows.at(-1).title, { exact: true }).waitFor();
        await checkArchiveFocus();
        await checkEmptyArchive(footer.getByRole('button', { name: 'Codex Token 用量', exact: true }));
        assert.equal(await list.getByRole('button').count(), 0, '全部项目归档为空时无需切换范围');
        assert.equal(state.windows.length, beforeEmpty, '短横屏归档清空和 Tab 导航不重新订阅');
        state.publishCatalog(true, [lastBeforeRetry]);
        await firstRow.getByText(lastBeforeRetry.title, { exact: true }).waitFor();
        await firstRow.press('Enter');
        await page.locator('.chat-header').getByText(lastBeforeRetry.title, { exact: true }).waitFor();
        continue;
      }
      const waitingRow = page.locator('.navigation-pane .browser-thread').filter({has: page.getByText('隔离聊天 3', {exact:true})});
      const attention = waitingRow.getByText('待审批', { exact: true });
      await attention.waitFor();
      assert.equal(await waitingRow.locator('.thread-executing').count(), 0, '待审批优先于执行图标');
      assert.equal(await waitingRow.locator('.thread-unread').isVisible(), !desktop);
      assert.equal(await page.locator('.navigation-pane .thread-attention').count(), 1);
      const locate = statusBar.getByRole('button', { name: /定位首个待处理/ });
      const beforeLocate = state.windows.length;
      assert.ok(await locate.evaluate(el => el.scrollWidth <= el.clientWidth), '待处理入口文字完整');
      if (hasTouch) await locate.tap();
      else await locate.press('Enter');
      await focusedRow.getByText('隔离聊天 3', { exact: true }).waitFor();
      assert.equal(state.windows.length, beforeLocate, '定位已加载的待处理聊天不重新订阅');
      assert.ok(await attention.isVisible());
      if (desktop) {
        await waitingRow.hover();
        await preview.getByText('待审批', { exact: true }).waitFor();
        await statusBar.hover();
        await preview.waitFor({ state: 'detached' });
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
      if (viewport.width === 874) await list.evaluate(el => { el.scrollTop = 128; });
      const rowTop = (await waitingRow.boundingBox()).y;
      const activityLabel = statusBar.getByText('最近活动', { exact: true });
      const barHeight = (await statusBar.boundingBox()).height;
      state.pinnedId = rows[2].id;
      state.publishCatalog();
      await applyOrder.waitFor();
      assert.equal((await applyOrder.boundingBox()).height, barHeight, '更新按钮占用原有状态栏');
      assert.equal(await waitingRow.evaluate(row => row === document.activeElement), true);
      assert.equal(await page.locator('.navigation-pane .pinned-heading').count(), 0);
      assert.ok(Math.abs((await waitingRow.boundingBox()).y - rowTop) <= 1, '置顶推送不挤动浏览中的行');
      if (viewport.width === 874) {
        await applyOrder.focus();
        state.pinnedId = undefined;
        state.publishCatalog();
        await activityLabel.waitFor();
        assert.ok(await activityLabel.evaluate(el => el === document.activeElement), '置顶撤回后焦点留在原状态区');
        assert.equal(await list.evaluate(el => el.scrollTop), 128, '撤回更新不主动回顶');
        state.pinnedId = rows[2].id;
        state.publishCatalog();
        await applyOrder.waitFor();
        assert.ok(await applyOrder.evaluate(el => el === document.activeElement), '更新再次出现时接回状态文字上的焦点');
        assert.equal(await list.evaluate(el => el.scrollTop), 128, '应用前保留原阅读位置');
        await page.keyboard.press('Enter');
      } else await applyOrder.click();
      const heading = page.locator('.navigation-pane .pinned-heading');
      await heading.waitFor();
      assert.equal(await applyOrder.count(), 0);
      assert.equal(await list.evaluate(el => el.scrollTop), 0, '应用后回到置顶分组开头');
      assert.equal(await activityLabel.evaluate(el => el === document.activeElement), viewport.width === 874,
        'Enter 应用后焦点留在状态文字，点击不主动回焦');
      assert.equal(await waitingRow.getAttribute('data-row-index'), '1');
      if (desktop) {
        await heading.click();
        await waitingRow.waitFor({ state: 'detached' });
        assert.equal(await heading.getAttribute('aria-expanded'), 'false');
        await heading.click();
        await waitingRow.waitFor();
        assert.equal(await heading.getAttribute('aria-expanded'), 'true');
        await waitingRow.press('ArrowDown');
        await focusedRow.getByText('隔离聊天 1', { exact: true }).waitFor();
        await page.keyboard.press('ArrowUp');
        await focusedRow.getByText('隔离聊天 3', { exact: true }).waitFor();
      }
      state.pinnedId = undefined;
      state.publishCatalog();
      if (desktop) await applyOrder.press('Space');
      await heading.waitFor({ state: 'detached' });
      assert.equal(await waitingRow.getAttribute('data-row-index'), '2');
      if (desktop || viewport.width === 874) {
        assert.ok(await activityLabel.evaluate(el => el === document.activeElement), '取消置顶后仍能从状态区继续键盘操作');
        await page.keyboard.press('Tab');
        await checkFocusedRow(list, rows[0].title);
      }
      assert.equal(state.windows.length, 1, '置顶、取消置顶和键盘回焦共用首屏目录订阅');
      state.longReply = entry === 'web';
      state.snapshotGate = Promise.withResolvers();
      await page.locator('.navigation-pane .browser-thread').first().click();
      await page.locator('.header-status').getByText('正在读取对话', { exact: true }).waitFor();
      state.snapshotGate.resolve();
      state.snapshotGate = undefined;
      await page.locator('#md-list-answer').waitFor();
      state.longReply = false;
      if (desktop) {
        await waitingRow.focus();
        state.waitingFlags = ['waitingOnUserInput'];
        state.publishCatalog();
        await waitingRow.getByText('待回答', { exact: true }).waitFor();
        assert.equal(await applyOrder.count(), 0, '详情未置顶的空值不触发重排');
      }
      await page.waitForTimeout(300);
      const collapseSidebar = page.getByRole('button', { name: '收起对话列表', exact: true });
      if (entry === 'web') {
        const input = page.getByRole('textbox', { name: '消息内容' });
        await input.fill('缩窗前的草稿');
        const scroller = page.locator('.conversation-scroll');
        await scroller.hover();
        await page.mouse.wheel(0, -600);
        await page.getByRole('button', { name: '回到最新消息', exact: true }).waitFor();
        const reading = await scroller.evaluate(element => {
          const top = element.getBoundingClientRect().top;
          return [...element.querySelectorAll('#md-list-answer p')].find(p => p.getBoundingClientRect().top >= top)?.textContent;
        });
        assert.ok(reading?.startsWith('隔离正文第 '), '从长正文中间缩窗');
        const streams = state.threadStreams;
        await page.setViewportSize({ width: 520, height: 420 });
        await page.locator('.app-shell.show-chat:not(.desktop-workspace) .navigation-pane[inert]').waitFor({ state: 'attached' });
        await page.locator('.chat-header').getByText(rows[0].title, { exact: true }).waitFor();
        assert.equal(await collapseSidebar.count(), 0);
        assert.equal(await input.innerText(), '缩窗前的草稿');
        assert.ok(await input.evaluate(element => element === document.activeElement), '缩窗保留正在输入的焦点');
        const previous = await page.locator('#md-list-answer').textContent();
        await page.waitForFunction(text => document.querySelector('#md-list-answer')?.textContent !== text, previous);
        assert.ok(await scroller.getByText(reading, { exact: true }).evaluate(paragraph => {
          const box = paragraph.getBoundingClientRect();
          const area = paragraph.closest('.conversation-scroll').getBoundingClientRect();
          return box.bottom > area.top && box.top < area.bottom;
        }), '单栏继续更新正文时原阅读段落仍可见');
        assert.equal(state.threadStreams, streams, '缩窗不重新打开正文');
        result.webResize = { width: 520, reading, streams };
      }
      if (native) {
        await page.setViewportSize({ width: 520, height: 420 });
        await page.waitForFunction(() => {
          const pane = document.querySelector('.navigation-content');
          return pane.scrollHeight - pane.clientHeight >= 32;
        });
        await list.evaluate(element => { element.scrollTop = 32; });
        // 点仍露在目录内的按钮中心，避免定位器先把整个按钮滚回可见区。
        const point = await collapseSidebar.evaluate(button => {
          const pane = button.closest('.navigation-content');
          const top = pane.getBoundingClientRect().top;
          pane.scrollTop += button.getBoundingClientRect().top - top + 8;
          const rect = button.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          return { x, y, clipped: rect.top < top && button.contains(document.elementFromPoint(x, y)) };
        });
        assert.ok(point.clipped, '收起按钮上沿被裁切，中心仍可点中');
        await page.mouse.click(point.x, point.y);
      } else await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
      await page.waitForTimeout(150);
      const taskTickBefore = state.tick;
      const before = await page.locator('#md-list-answer').textContent();
      const scrollerBefore = await page.locator('.conversation-scroll').evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight }));
      await page.waitForTimeout(900);
      const after = await page.locator('#md-list-answer').textContent();
      if (native) {
        assert.notEqual(after, before, '侧栏收起不停止可见正文');
        const assertVisibleCollapseSidebar = async message => {
          assert.ok(await collapseSidebar.evaluate(button => {
            const rect = button.getBoundingClientRect();
            const pane = button.closest('.navigation-content').getBoundingClientRect();
            return button === document.activeElement && rect.top >= Math.max(0, pane.top) && rect.bottom <= Math.min(innerHeight, pane.bottom)
              && rect.left >= Math.max(0, pane.left) && rect.right <= Math.min(innerWidth, pane.right)
              && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }), message);
        };
        await page.getByRole('button', { name: '展开对话列表', exact: true }).click();
        await assertVisibleCollapseSidebar('重新展开后收起按钮持焦、完整可见且能点中');
        assert.equal(await list.evaluate(element => element.scrollTop), 32, '回焦不移动目录内的聊天行');
        const expandSidebar = page.getByRole('button', { name: '展开对话列表', exact: true });
        await collapseSidebar.click();
        await expandSidebar.waitFor();
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '展开对话列表');
        const beforeHeldExpand = await page.locator('#md-list-answer').textContent();
        await page.keyboard.down('Enter');
        await collapseSidebar.waitFor();
        await assertVisibleCollapseSidebar('按住 Enter 展开后收起按钮持焦、完整可见且能点中');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.equal(await page.locator('.navigation-pane').isVisible(), true, '按住 Enter 的重复键不会反向收起对话列表');
        assert.ok(await collapseSidebar.evaluate(button => button === document.activeElement), '重复键后焦点仍在收起对话列表');
        assert.equal(await list.evaluate(element => element.scrollTop), 32, '重复键后保留目录内的聊天位置');
        await page.waitForFunction(previous => document.querySelector('#md-list-answer')?.textContent !== previous, beforeHeldExpand);
        await page.setViewportSize(viewport);
      } else {
        assert.equal(after, before, '返回列表后隐藏正文不继续更新');
        assert.ok(state.closedThreadStreams > 0, '正文订阅已暂停');
        assert.ok(state.tick > taskTickBefore, '暂停正文展示不停止电脑任务');
        const scrollerAfter = await page.locator('.conversation-scroll').evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight }));
        assert.deepEqual(scrollerAfter, scrollerBefore, '隐藏正文不重新测量滚动');
        result.hiddenChat = { changed: after !== before, scrollerBefore, scrollerAfter, taskTickBefore, taskTickAfter: state.tick, observedMs: 900 };
        state.snapshotGate = Promise.withResolvers();
        const listTop = await list.evaluate(element => element.scrollTop);
        await firstRow.press('Enter');
        await page.locator('.header-status').getByText('正在同步对话', { exact: true }).waitFor();
        assert.equal(await page.locator('#md-list-answer').textContent(), before);
        state.snapshotGate.resolve();
        state.snapshotGate = undefined;
        await page.locator('.header-status .connection-dot.online').waitFor();
        if (entry === 'web') {
          assert.equal(await page.getByRole('textbox', { name: '消息内容' }).innerText(), '缩窗前的草稿', '从单栏目录重新进入时草稿归属不变');
        }
        state.waitingFlags = ['waitingOnUserInput'];
        // 正文订阅可在横向翻页落位前恢复。等顶栏按钮持焦且能点中，再从键盘返回。
        const headerBack = page.getByRole('button', { name: '返回项目与聊天', exact: true });
        const returns = viewport.width === 402 ? ['normal', 'scroll', 'history', 'both']
          : viewport.width === 874 ? ['normal', 'history'] : ['normal'];
        for (const deferred of returns) {
          if (deferred !== 'normal') {
            await firstRow.press('Enter');
            await page.locator('.header-status .connection-dot.online').waitFor();
          }
          await headerBack.focus();
          await page.waitForFunction(() => {
            const button = document.querySelector('.chat-header .back-project:focus');
            if (!button) return false;
            const rect = button.getBoundingClientRect();
            const pane = button.closest('.chat-pane');
            return Math.abs(pane.getBoundingClientRect().left - pane.closest('.app-shell').getBoundingClientRect().left) <= 2
              && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
          });
          if (deferred === 'history' || deferred === 'both') {
            // 让真实 popstate 晚于返回按钮的首帧，目录仍需原位回焦。
            await page.evaluate(() => {
              const back = history.back.bind(history);
              history.back = () => {
                delete history.back;
                requestAnimationFrame(() => back());
              };
            });
          }
          if (deferred === 'scroll' || deferred === 'both') {
            // 让真实横向滚动在首帧检查后才落位，仍按原时限核对行、位置和命中范围。
            await page.locator('.app-shell').evaluate(shell => {
              const scroll = shell.scrollTo.bind(shell);
              shell.scrollTo = options => {
                delete shell.scrollTo;
                requestAnimationFrame(() => scroll(options));
              };
            });
          }
          await page.keyboard.press('Enter');
          await checkFocusedRow(list, rows[0].title);
          assert.equal(await list.evaluate(element => element.scrollTop), listTop, '键盘从顶栏直接返回时保留目录位置');
        }
        if (entry === 'web') {
          await page.setViewportSize(viewport);
          await page.locator('.app-shell.desktop-workspace').waitFor();
          await checkFocusedRow(list, rows[0].title);
        }
      }
      // 从目录进入待回答的任务，写到一半切走，再回到原任务继续作答。
      const backToList = page.getByRole('button', { name: '返回项目与聊天', exact: true });
      const questionFlag = waitingRow.getByText('待回答', { exact: true });
      const reply = page.getByRole('textbox', { name: '你的回复', exact: true });
      await questionFlag.waitFor();
      await waitingRow.click();
      await reply.fill('先核对原任务');
      if (!desktop) await backToList.click();
      await firstRow.click();
      await page.locator('.chat-header').getByText(rows[0].title, { exact: true }).waitFor();
      await page.locator('.header-status .connection-dot.online').waitFor();
      await page.locator('.pending-interaction').waitFor({ state: 'detached' });
      if (!desktop) await backToList.click();
      await questionFlag.waitFor();
      await waitingRow.click();
      assert.equal(await reply.inputValue(), '先核对原任务', '返回后保留原问题未提交的答案');
      await reply.fill('先核对原任务，再继续处理');
      await reply.press('Tab');
      await page.waitForFunction(() => {
        const button = document.querySelector('.interaction-submit:enabled:focus');
        if (!button) return false;
        const box = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
      // 由电脑处理，当前入口不应重复提交。
      state.waitingFlags = [];
      state.resolveQuestion();
      if (desktop) state.publishCatalog();
      await page.locator('.pending-interaction').waitFor({ state: 'detached' });
      if (!desktop) await backToList.click();
      await waitingRow.getByText('执行中', { exact: true }).waitFor();
      assert.equal(await questionFlag.count(), 0);
      await page.locator('.project-filter').click();
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '空项目' }).click();
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      const emptyWindows = state.windows.length; await page.waitForTimeout(500);
      assert.equal(state.windows.length, emptyWindows);
      await page.getByRole('button', { name: '搜索聊天', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '搜索聊天', exact: true });
      const input = dialog.getByRole('searchbox', { name: '搜索聊天', exact: true });
      const resultsList = dialog.locator('.browser-list');
      const narrow = viewport.width === 402;
      if (narrow) {
        const noMatch = dialog.getByText('没有找到匹配的聊天', { exact: true });
        await input.fill('   ');
        await dialog.getByText('输入聊天名称', { exact: true }).waitFor();
        await input.fill('隔离聊天 3');
        await dialog.getByText('隔离聊天 3', { exact: true }).waitFor();
        await composeSearch(dialog, '  隔离聊天 999  ');
        await noMatch.waitFor();
        assert.equal(await resultsList.locator('.browser-thread').count(), 0, '无匹配时撤下上一词的结果');
        assert.equal(await input.inputValue(), '  隔离聊天 999  ');
        await input.fill('隔离聊天 999');
        assert.equal(await resultsList.getAttribute('aria-busy'), 'false', '只改首尾空白不重新搜索');
        await page.keyboard.press('Enter');
        assert.ok(await input.evaluate(el => el === document.activeElement), '无匹配时回车保留输入焦点');
        await dialog.getByRole('button', { name: '清空聊天搜索' }).tap();
        await dialog.getByText('输入聊天名称', { exact: true }).waitFor();
        assert.equal(await input.inputValue(), '');
        assert.ok(await input.evaluate(el => el === document.activeElement));
        await input.fill('隔离聊天 999');
        await noMatch.waitFor();
      }
      await input.fill('隔离聊天');
      await dialog.getByText('隔离聊天 3', { exact: true }).waitFor();
      if (narrow) {
        const searches = state.windows.slice(emptyWindows);
        assert.deepEqual(searches.map(entry => entry.query), ['隔离聊天 3', '隔离聊天 999', '隔离聊天 999', '隔离聊天'],
          '仅改变首尾空白不订阅，清空后重新输入同词才重新订阅');
        assert.ok(searches.every(entry => !entry.archived && !entry.projectId && !entry.unassigned), '普通搜索不带底层空项目的限制');
      }
      const listTop = (await resultsList.boundingBox()).y;
      await resultsList.evaluate(element => { element.scrollTop = 640; });
      await resultsList.locator('[data-row-index="0"]').waitFor({ state: 'detached' });
      const firstRendered = resultsList.locator('.thread-title').first();
      const previousTitle = await firstRendered.textContent();
      state.searchGate = Promise.withResolvers();
      await input.fill('隔离聊天 2');
      await dialog.getByText('正在搜索…', { exact: true }).waitFor();
      assert.equal(await resultsList.evaluate(element => element.scrollTop), 640, '新词等待期间保留旧结果的阅读位置');
      assert.equal(await firstRendered.textContent(), previousTitle, '等待期间虚拟窗口与实际滚动位置保持一致');
      await resultsList.evaluate(element => { element.scrollTop = 960; });
      await page.waitForFunction(() => document.querySelector('.search-catalog .browser-list').scrollTop === 960);
      state.searchGate.resolve(true);
      await dialog.getByText('正在搜索…', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await resultsList.evaluate(element => element.scrollTop), 0, '等长新结果回到首行');
      assert.equal(await resultsList.locator('.thread-title').first().textContent(), '隔离聊天 2');
      await checkPagingRetry(resultsList, input);
      state.searchGate = Promise.withResolvers();
      await input.fill('隔离聊天 451');
      await dialog.getByText('正在搜索…', { exact: true }).waitFor();
      assert.ok(Math.abs((await resultsList.boundingBox()).y - listTop) <= 1, '改词不挤动原有列表');
      assert.equal(await resultsList.locator('nav').evaluate(el => el.inert), true);
      await input.press('ArrowDown');
      await input.press('Enter');
      assert.ok(await input.evaluate(element => element === document.activeElement), '换词时键盘不会选中旧结果');
      await resultsList.evaluate(element => { element.scrollTop = 640; });
      await resultsList.locator('[data-row-index="0"]').waitFor({ state: 'detached' });
      state.searchGate.resolve(false);
      const retry = dialog.getByRole('button', { name: '重试', exact: true });
      await retry.waitFor();
      state.searchGate = undefined;
      assert.equal(await resultsList.evaluate(element => element.scrollTop), 0, '滚动旧结果后，失败提示仍在视口内');
      assert.equal(await resultsList.getAttribute('aria-busy'), 'false');
      if (narrow || viewport.width === 874) {
        await page.setViewportSize(narrow ? { width: 320, height: 280 } : { width: 874, height: 210 });
        await page.waitForFunction(() => document.querySelector('.search-catalog').getBoundingClientRect().bottom <= innerHeight + 1);
      }
      assert.ok(await retry.evaluate(button => {
        const rect = button.getBoundingClientRect();
        const list = button.closest('.browser-list').getBoundingClientRect();
        return rect.top >= list.top && rect.bottom <= list.bottom && rect.height >= 44
          && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), '换词失败无需滚过旧结果即可重试');
      if (narrow) {
        await input.fill(' 隔离聊天 451 ');
        assert.ok(await retry.isVisible(), '只改首尾空白保留失败提示，等待用户手动重试');
        await input.fill('隔离聊天 451');
        state.searchGate = Promise.withResolvers();
        await retry.tap();
        await retry.waitFor({ state: 'detached' });
        assert.ok(await input.evaluate(el => el === document.activeElement), '触控重试不中断搜索输入');
        state.searchGate.resolve(false);
        await retry.waitFor();
        state.searchGate = Promise.withResolvers();
        await retry.focus();
        await page.keyboard.press('Enter');
        await retry.waitFor({ state: 'detached' });
        assert.ok(await input.evaluate(el => el === document.activeElement), '键盘重试在新结果到达前回到搜索框');
        state.searchGate.resolve(true);
      } else if (viewport.width === 874) {
        await dialog.locator('.search-close').focus();
        await retry.tap();
      } else await retry.click();
      const searchRows = resultsList.locator('nav:not([inert]) .browser-thread');
      const match = searchRows.filter({ hasText: '隔离聊天 451' });
      await match.waitFor();
      assert.equal(await resultsList.locator('nav').evaluate(el => el.inert), false);
      if (narrow) {
        state.searchGate = undefined;
        await page.keyboard.press('ArrowDown');
        assert.ok(await match.evaluate(el => el === document.activeElement), '重试成功后向下选择当前结果');
        assert.ok(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), '使用触控手机的主指针');
        assert.equal(await match.getAttribute('aria-keyshortcuts'), null);
        // 只检查应用有没有取消按键，避免浏览器把快捷键转换成原生 contextmenu。
        assert.ok(await match.evaluate(row => [{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }].every(key =>
          row.dispatchEvent(new KeyboardEvent('keydown', { ...key, bubbles: true, cancelable: true })),
        )), '触控手机保留菜单键和 Shift+F10 的默认行为');
        assert.equal(await management.count(), 0);
        await page.keyboard.press('ArrowUp');
        assert.ok(await input.evaluate(el => el === document.activeElement), '从首行向上回到搜索框');
      } else if (viewport.width === 874) {
        assert.ok(await dialog.locator('.search-close').evaluate(el => el === document.activeElement), '已选取消搜索时，触控重试不唤回输入焦点');
        await input.focus();
      }
      if (narrow || viewport.width === 874) await page.setViewportSize(viewport);
      if (!narrow) await composeSearch(dialog, '隔离聊天 451');
      assert.equal(await input.inputValue(), '隔离聊天 451');
      await match.click({ button: 'right' });
      await management.waitFor();
      await page.keyboard.press('Control+k');
      await page.keyboard.press('Escape');
      await managementContent.waitFor({ state: 'detached' });
      assert.equal(await input.inputValue(), '隔离聊天 451');
      if (desktop) {
        const removeManagedSearchRow = async (query, thread) => {
          state.removedSearchId = undefined;
          await input.fill(query);
          await searchRows.filter({ hasText: thread.title }).click({ button: 'right' });
          await management.waitFor();
          // 管理弹层打开后直接检查背景 DOM，避免把不可交互当成原行已卸载。
          const original = page.locator('.search-catalog .browser-thread').getByText(thread.title, { exact: true });
          await original.waitFor({ state: 'attached' });
          const previousRevision = state.revision;
          state.removedSearchId = thread.id;
          state.publishCatalog();
          assert.equal(state.revision, previousRevision + 1, '搜索管理夹具推送了新目录快照');
          await original.waitFor({ state: 'detached' });
        };

        await removeManagedSearchRow('隔离聊天 45', rows[454]);
        await page.keyboard.press('Escape');
        await managementContent.waitFor({ state: 'detached' });
        const adjacent = searchRows.filter({ hasText: '隔离聊天 456' });
        await adjacent.waitFor();
        assert.equal(await adjacent.evaluate(row => row === document.activeElement), true, '搜索目录移除原行后回焦相邻聊天');

        await removeManagedSearchRow('隔离聊天 451', rows[450]);
        await page.keyboard.press('Escape');
        await managementContent.waitFor({ state: 'detached' });
        const searchClose = dialog.locator('.search-close');
        await searchClose.waitFor();
        assert.equal(await searchClose.evaluate(button => button === document.activeElement), true, '搜索结果为空时回焦关闭搜索入口');

        await removeManagedSearchRow('隔离聊天 45', rows[454]);
        await management.evaluate(dialogElement => {
          dialogElement.close();
          document.querySelector('.search-catalog input[type="search"]').focus();
        });
        await managementContent.waitFor({ state: 'detached' });
        assert.equal(await input.evaluate(element => element === document.activeElement), true, '用户主动移焦后不回抢搜索框焦点');
        state.removedSearchId = undefined;
        await input.fill('隔离聊天 451');
      }
      if (viewport.width === 874) {
        await input.focus();
        await page.setViewportSize({ width: 874, height: 210 });
        await page.waitForFunction(() => {
          const row = document.querySelector('.search-catalog .browser-thread');
          const rect = row.getBoundingClientRect();
          return rect.bottom <= innerHeight && row.contains(document.elementFromPoint(rect.x + 24, rect.bottom - 4));
        });
      }
      if (narrow) {
        await composeSearch(dialog, '隔离聊天 451');
        await page.keyboard.press('Enter');
      } else await match.click();
      if (viewport.width === 874) await page.setViewportSize(viewport);
      await page.locator('.chat-header').getByText('隔离聊天 451', { exact: true }).waitFor();
      if (narrow) assert.equal(state.windows.filter(entry => entry.query === '隔离聊天 451').length, 3,
        '换词和两次重试各订阅一次，重复确认同词不重订阅');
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
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).focus();
        try {
          await page.keyboard.down('Enter');
          await dialog.waitFor();
          await dialog.locator('.search-close:focus').waitFor();
          await page.keyboard.down('Enter');
        } finally { await page.keyboard.up('Enter'); }
        assert.ok(await dialog.locator('.search-close:focus').isVisible(), '按住 Enter 返回搜索时不继续取消搜索');
        assert.equal(await input.inputValue(), '隔离聊天');
        await page.waitForFunction(top => Math.abs(document.querySelector('.search-catalog .browser-list')?.scrollTop - top) <= 1, searchTop);
        result.searchReturn = { query: await input.inputValue(), before: searchTop, after: await searchList.evaluate(element => element.scrollTop) };
        if (narrow) await dialog.getByRole('button', { name: '取消搜索', exact: true }).click();
        else await page.keyboard.press('Enter');
        // 退场时面板先变为 inert，等 after-close 后标题卸载再取焦点。
        await page.locator('#global-search-title').waitFor({ state: 'detached' });
        result.searchReturn.focusAfterCancel = await page.evaluate(() => document.activeElement.matches('.navigation-search-launch') ? '搜索入口' : document.activeElement.tagName);
        assert.equal(result.searchReturn.focusAfterCancel, '搜索入口', '从聊天返回搜索再取消，焦点回到搜索入口');
      }
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      const allProjects = page.getByRole('button', { name: '查看全部项目', exact: true });
      if (narrow) await allProjects.click();
      else await allProjects.press('Enter');
      await firstRow.waitFor();
      const projectFilter = page.locator('.project-filter');
      assert.equal(await projectFilter.evaluate(button => button === document.activeElement), !narrow,
        '键盘查看全部项目后回到项目筛选，点按不主动移焦');
      if (!narrow) {
        await checkFocusedProjectFilter(page, '回焦后的项目筛选能在原位点点中且完整可见');
      }
      // 主动移焦后再次从空列表恢复，不能抢回用户已经选择的搜索入口。
      await projectFilter.press('Enter');
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ has: page.getByText('空项目', { exact: true }) }).click();
      await page.getByText('这个项目还没有聊天', { exact: true }).waitFor();
      const defocusStart = state.windows.length;
      const defocusAll = page.getByRole('button', { name: '查看全部项目', exact: true });
      await page.locator('#filter-project-title').waitFor({ state: 'detached' });
      await defocusAll.evaluate(button => {
        button.focus();
        button.click();
        document.querySelector('.navigation-search-launch').focus();
      });
      await firstRow.getByText(rows[0].title, { exact: true }).waitFor();
      assert.ok(await page.locator('.navigation-search-launch').evaluate(button => button === document.activeElement), '主动移焦后不抢回项目筛选');
      assert.equal(state.windows.length, defocusStart + 1, '主动移焦后查看全部项目只新增一次目录订阅');

      // 项目元数据移除后显示失效提示，键盘返回全部项目仍回焦筛选并保留范围。
      await projectFilter.press('Enter');
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ has: page.getByText('历史项目', { exact: true }) }).click();
      await firstRow.getByText(rows[450].title, { exact: true }).waitFor();
      await page.locator('#filter-project-title').waitFor({ state: 'detached' });
      state.publishCatalog(true, undefined, projects.filter(project => project.projectId !== 'old'));
      const invalidProject = page.getByRole('button', { name: '返回全部项目', exact: true });
      await invalidProject.waitFor();
      const invalidStart = state.windows.length;
      await invalidProject.press('Enter');
      await firstRow.getByText(rows[0].title, { exact: true }).waitFor();
      await checkFocusedProjectFilter(page, '失效项目键盘返回后项目筛选持焦且完整可见');
      assert.equal(await projectFilter.innerText(), '全部项目');
      assert.deepEqual(state.windows.slice(invalidStart).map(entry => [entry.projectId, entry.archived, entry.query, entry.unassigned]), [
        [null, false, '', false],
      ], '失效项目返回全部项目只订阅一次普通范围');
      const beforePaging = state.windows.length;
      if (desktop) await firstRow.press('End');
      else await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await page.waitForFunction(() => {
        const nav = document.querySelector('.navigation-pane .browser-list nav');
        const row = nav?.querySelector('.catalog-row');
        return row && parseFloat(nav.style.paddingTop) > 0 && nav.clientHeight === 100 * row.clientHeight;
      });
      if (desktop) {
        // 扩页完成后仍停在按 End 时的末行，再向下才进入新页。
        await focusedRow.getByText('隔离聊天 50', { exact: true }).waitFor();
        await page.keyboard.press('ArrowDown');
        await focusedRow.getByText('隔离聊天 51', { exact: true }).waitFor();
      }
      assert.deepEqual(state.windows.slice(beforePaging).map(entry => entry.limit), [100], '到达末行只扩页一次');
      assert.ok(state.windows.filter(window => !window.query && !window.projectId).every(window => window.limit <= 100), '滚动未要求的历史不继续预取');
      if (desktop) {
        await checkPagingRetry(list);
        await checkPagingFromFooter();
        await checkSearchShortcut();
        // UI-043 直接检查焦点和边界，避免点击目标行时浏览器自动滚动掩盖定位偏差。
        async function checkListEnds(list, first, last) {
          await list.getByText(first, { exact: true }).waitFor();
          const { top, height, rowHeight } = await list.evaluate(element => ({
            top: element.scrollTop, height: element.clientHeight, rowHeight: element.querySelector('.catalog-row').offsetHeight,
          }));
          assert.equal(top, 0, '切换项目、归档或新开搜索时从首行开始');
          const next = Math.floor(height / rowHeight);
          await list.locator('[data-row-index="' + (next - 1) + '"]').focus();
          await page.keyboard.press('ArrowDown');
          await list.locator('[data-row-index="' + next + '"]:focus').waitFor();
          assert.equal(await list.evaluate(element => element.scrollTop), (next + 1) * rowHeight - height,
            '向下跨过可见区只补齐下一行，保留相邻聊天');
          // 从第五行跳转，第一行触发 End 无法复现原来的四行偏差。
          await list.locator('.browser-thread').nth(4).focus();
          for (const [key, expected] of [['End', last], ['Home', first]]) {
            await page.keyboard.press(key);
            await checkFocusedRow(list, expected);
          }
        }
        await page.locator('.project-filter').click();
        await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '历史项目' }).click();
        await page.locator('.project-filter:focus').waitFor();
        await checkListEnds(list, '隔离聊天 451', '隔离聊天 500');
        await preview.getByText('隔离聊天 451', { exact: true }).waitFor();
        await page.keyboard.press('Home');
        await checkFocusedRow(list, '隔离聊天 451');
        assert.deepEqual(await preview.locator('strong').allTextContents(), ['隔离聊天 451'], '首行重复 Home 不打断预览');
        await page.keyboard.press('Shift+Tab');
        await preview.waitFor({ state: 'detached' });
        assert.equal(await list.evaluate(el => el.scrollTop), 0, '首行离焦收起预览无需滚动');
        await page.keyboard.press('Tab');
        await checkFocusedRow(list, '隔离聊天 451');
        await preview.getByText('隔离聊天 451', { exact: true }).waitFor();
        // 指针停在原行，键盘先换行。分别在新预览等待中和显示后移出原行。
        await firstRow.hover();
        await page.keyboard.press('ArrowDown');
        await statusBar.hover();
        await checkFocusedRow(list, '隔离聊天 452');
        await preview.getByText('隔离聊天 452', { exact: true }).waitFor();
        await focusedRow.hover();
        await page.keyboard.press('ArrowUp');
        await preview.getByText('隔离聊天 451', { exact: true }).waitFor();
        await statusBar.hover();
        await checkFocusedRow(list, '隔离聊天 451');
        assert.deepEqual(await preview.locator('strong').allTextContents(), ['隔离聊天 451'], '移出旧行不收起新焦点的预览');
        await focusedRow.press('Shift+F10');
        await management.waitFor();
        assert.equal(await preview.count(), 0, '管理面板打开时收起键盘预览');
        await page.keyboard.press('Escape');
        await management.waitFor({ state: 'hidden' });
        await focusedRow.waitFor();
        const archiveStart = state.windows.length;
        const normalArchiveToggle = page.getByRole('button', { name: '已归档', exact: true });
        const returnArchive = page.getByRole('button', { name: '返回聊天', exact: true });
        await normalArchiveToggle.focus();
        await page.keyboard.down('Enter');
        await returnArchive.waitFor();
        assert.ok(await returnArchive.evaluate(button => button === document.activeElement), '进入归档后焦点移到返回聊天');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.ok(await returnArchive.isVisible(), '按住 Enter 不会从归档切回普通目录');
        await checkListEnds(list, '归档隔离聊天 457', '归档隔离聊天 500');
        assert.equal(await list.locator('time, .catalog-manage, small > span').count(), 0);
        await preview.getByText('归档隔离聊天 457', { exact: true }).waitFor();
        await list.evaluate(el => { el.scrollTop = 16; });
        await preview.waitFor({ state: 'detached' });

        // 移除首尾两条，剩余内容仍超出一屏，避免把内容收短误判为主动回顶。
        await page.keyboard.press('End');
        await checkFocusedRow(list, archivedRows.at(-1).title);
        const archiveEnd = await list.evaluate(el => el.scrollTop);
        assert.ok(archiveEnd > 0);
        state.publishCatalog(true, archivedRows.slice(1, -1));
        await applyOrder.waitFor();
        await checkFocusedRow(list, archivedRows.at(-1).title);
        assert.equal(await list.evaluate(el => el.scrollTop), archiveEnd);
        await applyOrder.press('Enter');
        await firstRow.getByText(archivedRows[1].title, { exact: true }).waitFor();
        assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight));
        await checkArchiveFocus();

        // 焦点在状态区时被动清空，按 Tab 进入空项目的范围切换按钮。
        await checkEmptyArchive(list.getByRole('button', { name: '查看全部项目', exact: true }));

        // 焦点重回列表后再次暂缓。应用后被动补回首行，Tab 应进入新首行。
        state.publishCatalog(true, [archivedRows[1]]);
        await applyOrder.press('Space');
        await firstRow.getByText(archivedRows[1].title, { exact: true }).waitFor();
        await checkArchiveFocus();
        state.publishCatalog();
        await firstRow.getByText(archivedRows[0].title, { exact: true }).waitFor();
        await checkArchiveFocus();
        await page.keyboard.press('Tab');
        await checkFocusedRow(list, archivedRows[0].title);
        assert.equal(state.windows.length, archiveStart + 1, '归档连续变更和键盘应用沿用同一项目目录订阅');

        await page.getByRole('button', { name: '搜索归档聊天', exact: true }).click();
        const archiveSearch = page.getByRole('dialog', { name: '搜索归档聊天', exact: true });
        await composeSearch(archiveSearch, '归档隔离聊天');
        const archivedResults = archiveSearch.locator('.browser-list');
        await checkListEnds(archivedResults, '归档隔离聊天 457', '归档隔离聊天 500');
        await page.keyboard.press('End');
        await page.keyboard.press('ArrowUp');
        const archivedTarget = archivedRows.at(-2);
        const archiveTop = await archivedResults.evaluate(element => element.scrollTop);
        assert.ok(archiveTop > 0, '管理前已离开归档搜索首屏');
        await openManagement(archivedTarget, 'Shift+F10', archivedResults);
        await closeManagement(archivedTarget, archivedResults);
        assert.equal(await archiveSearch.getByRole('searchbox').inputValue(), '归档隔离聊天');
        assert.equal(await archivedResults.evaluate(element => element.scrollTop), archiveTop, '关闭管理不移动归档搜索的阅读位置');
        const archiveWindows = state.windows.slice(archiveStart);
        assert.ok(archiveWindows.every(entry => entry.archived && !entry.unassigned));
        assert.deepEqual(archiveWindows.map(entry => [entry.projectId, entry.query]), [
          ['old', ''], [null, '归档隔离聊天'],
        ], '归档目录继承历史项目，归档搜索只按名称订阅一次');
        await checkSearchReturn(page, archiveWindows[0], () => page.keyboard.press('Escape'));
        await page.locator('.navigation-search-launch:focus').waitFor();
        const searchLaunch = page.locator('.navigation-search-launch');
        await page.keyboard.press('Enter');
        await archiveSearch.locator('input[type="search"]:focus').waitFor();
        await archiveSearch.locator('.search-close').focus();
        await checkSearchReturn(page, archiveWindows[0], () => page.keyboard.down('Enter'));
        await page.locator('.navigation-search-launch:focus').waitFor();
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.equal(await searchLaunch.getAttribute('aria-expanded'), 'false', '按住 Enter 关闭搜索后不会立即重开');
        await page.keyboard.press('Enter');
        await archiveSearch.locator('input[type="search"]:focus').waitFor();
        await checkSearchReturn(page, archiveWindows[0], () => page.keyboard.press('Escape'));
        assert.equal(await page.locator('.project-filter').innerText(), '历史项目');
        await list.getByText('归档隔离聊天 457', { exact: true }).waitFor();
        const normalReturnStart = state.windows.length;
        await returnArchive.focus();
        await page.keyboard.down('Enter');
        await normalArchiveToggle.waitFor();
        assert.equal(await normalArchiveToggle.evaluate(button => button === document.activeElement), true,
          '键盘返回普通列表后焦点回到已归档入口');
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.ok(await normalArchiveToggle.isVisible(), '按住 Enter 不会再次进入归档');
        assert.equal(await page.locator('.project-filter').innerText(), '历史项目');
        await list.getByText('隔离聊天 451', { exact: true }).waitFor();
        assert.deepEqual(state.windows.slice(normalReturnStart).map(entry => [entry.projectId, entry.archived, entry.query, entry.unassigned]), [
          ['old', false, '', false],
        ], '返回普通列表只重开原项目目录订阅');

        // 原项目往返验完后，单独从空归档切到全部项目。
        await page.keyboard.press('Enter');
        await returnArchive.waitFor();
        await projectFilter.press('Enter');
        await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '空项目' }).click();
        await page.locator('.project-filter:focus').waitFor();
        await list.getByText('没有已归档聊天', { exact: true }).waitFor();
        const emptyArchiveStart = state.windows.length;
        await page.keyboard.press('Tab');
        assert.ok(await allProjects.evaluate(button => button === document.activeElement), '从归档空项目筛选进入查看全部项目');
        try {
          await page.keyboard.down('Enter');
          await firstRow.getByText(archivedRows[0].title, { exact: true }).waitFor();
          await checkFocusedProjectFilter(page, '键盘查看全部归档后回焦项目筛选且原位能点中');
          await page.keyboard.down('Enter');
        } finally { await page.keyboard.up('Enter'); }
        assert.equal(await projectFilter.getAttribute('aria-expanded'), 'false', '按住 Enter 不重开归档项目筛选');
        assert.equal(await projectFilter.innerText(), '全部项目');
        await returnArchive.press('Enter');
        await list.getByText('隔离聊天 451', { exact: true }).waitFor();
        await statusBar.getByText('待同步', { exact: true }).waitFor({ state: 'detached' });
        assert.equal(await projectFilter.innerText(), '历史项目');
        assert.deepEqual(state.windows.slice(emptyArchiveStart).map(entry => [entry.projectId, entry.archived, entry.query, entry.unassigned]), [
          [null, true, '', false], ['old', false, '', false],
        ], '仅归档切到全部项目，返回普通列表仍只订阅一次历史项目');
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
        const moreTrigger = page.getByRole('button', { name: '对话更多操作' });
        const manageItem = page.getByRole('menuitem', { name: '管理聊天' });
        await moreTrigger.click();
        await manageItem.focus();
        await page.keyboard.down('Enter');
        await management.locator('.native-sheet-handle:focus').waitFor();
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.ok(await managementSurface.evaluate(panel => !panel.inert && !!panel.querySelector('.native-sheet-handle:focus')),
          '按住 Enter 打开聊天管理时，关闭抓手保留焦点且面板仍可操作');
        await page.keyboard.press('Enter');
        await managementContent.waitFor({ state: 'detached' });
        assert.ok(await moreTrigger.evaluate(button => button === document.activeElement), '松开再按 Enter 关闭后回到对话更多操作');
        await moreTrigger.click();
        await manageItem.click();
        await management.waitFor();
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
