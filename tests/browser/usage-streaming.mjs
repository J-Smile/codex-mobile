import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 合成 HTTP/SSE 与 Tauri 边界，复用两端真实构建；不访问个人对话或用量。
const output = path.resolve(process.argv[2] || '.local/ui-check/results');
const usageOnly = process.argv.includes('--usage-only');
fs.mkdirSync(output, { recursive: true });
const thread = { id: 'stream-chat', title: '渐进正文验收', status: 'inProgress' };
const historical = '这是已读历史，重新打开时应完整显示。';
const capabilities = { readLive: true, send: true, create: false, queue: false };
let stream, turns;
let nextCursor = null, historyPage;
let catalogEnabled = false, catalogStream, catalogRows = [], catalogRevision = 0;
let catalogReads = 0;
let itemResponder;
const pushCatalog = () => catalogStream.write('event: scope\ndata: ' + JSON.stringify({ scope: 'catalog', epoch: 'fixture', revision: ++catalogRevision, mode: 'snapshot',
  data: { threads: catalogRows, nextCursor: null, projects: [], capabilities: { ...capabilities, catalogEvents: true } } }) + '\n\n');
const publishSnapshot = (connection = 'live') => stream.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns, nextCursor, connection, capabilities, interactions: [] }) + '\n\n');
const publish = () => publishSnapshot();
const errors = [], results = [];
async function sampleReveal(page, message, reducedMotion) {
  await message.locator('p').first().waitFor();
  const initial = await message.innerText();
  const frames = [];
  for (const time of [0, 240, 480, 720]) {
    frames.push(await message.evaluate((element, time) => {
      for (const animation of element.getAnimations({ subtree: true })) {
        if (animation.animationName === 'stream-text-reveal') { animation.pause(); animation.currentTime = time; }
      }
      const span = element.querySelector('.stream-text-reveal');
      return { text: element.innerText, opacity: span ? Number(getComputedStyle(span).opacity) : 1,
        height: element.getBoundingClientRect().height, spans: element.querySelectorAll('.stream-text-reveal').length };
    }, time));
    if (page.viewportSize().width === 402 && reducedMotion === 'no-preference' && await message.getAttribute('id') === 'md-new-reply' && time !== 480) {
      await message.screenshot({ path: path.join(output, `text-reveal-${time}.png`) });
    }
  }
  assert.ok(initial.length > 0);
  assert.ok(frames.every(frame => frame.text === initial), '完整文字从第一帧就应存在，不能截断字符串模拟打字');
  assert.equal(new Set(frames.map(frame => frame.height)).size, 1, '淡入不改变排版高度');
  if (reducedMotion === 'no-preference') {
    assert.ok(frames[0].opacity < frames[1].opacity && frames[1].opacity < frames[2].opacity && frames[2].opacity < frames[3].opacity, '新文字应柔和淡入');
    assert.ok(frames[0].spans < 20, '按收到片段展示，不为每字符创建元素');
  } else assert.ok(frames.every(frame => frame.opacity === 1), '减少动态效果立即显示');
  return frames;
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = value => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
  if (url.pathname === '/api/session') return json({ capabilities: { ...capabilities, catalogEvents: catalogEnabled } });
  if (url.pathname === '/api/projects') { if (catalogEnabled) catalogReads++; return json({ projects: [], capabilities }); }
  if (url.pathname === '/api/threads') { if (catalogEnabled) catalogReads++; return json({ threads: [thread], nextCursor: null }); }
  if (url.pathname === '/api/operations') return json({ operations: [], results: [] });
  if (url.pathname === '/api/update-settings') return json({ version: '0.3.38', mode: 'source' });
  if (url.pathname === '/api/events' && url.searchParams.get('scope') === 'catalog') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    catalogStream = response; pushCatalog(); return;
  }
  if (url.pathname.endsWith('/events')) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    stream = response; publish(); return;
  }
  if (url.pathname.endsWith('/history')) return json(historyPage || { thread, turns, nextCursor: null });
  if (url.pathname.endsWith('/item') && itemResponder) return itemResponder(url, response, json);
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
  if (!usageOnly) {
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }]) {
    for (const reducedMotion of ['no-preference', 'reduce']) {
      const context = await browser.newContext({ viewport, reducedMotion, colorScheme: viewport.width === 402 ? 'dark' : 'light', serviceWorkers: 'block', hasTouch: true });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'history', type: 'agentMessage', text: historical }] }];
      await page.goto(origin + '/?' + (viewport.width >= 1000 ? 'workspace=desktop&client=native&' : '') + 'thread=' + thread.id);
      await page.locator('#md-history').getByText(historical).waitFor();
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      const body = '逐步显示新的助手回复，保留中文、emoji 🙂 和 **Markdown 排版**。\n\n第二段继续说明，页面保持原来的阅读位置。';
      turns[0].items.push({ id: 'new-reply', type: 'agentMessage', text: body }); publish();
      await page.locator('#md-new-reply').waitFor({ state: 'attached' });
      const lengths = await sampleReveal(page, page.locator('#md-new-reply'), reducedMotion);
      assert.ok(lengths[0].text.includes('页面保持原来的阅读位置。'), '首帧已收到的全文必须完整');
      if (viewport.width === 402) await page.screenshot({ path: path.join(output, 'text-reveal-mobile.png') });
      await page.locator('#md-new-reply strong').getByText('Markdown 排版').waitFor();
      await page.clock.runFor(100);
      await page.waitForFunction(() => document.querySelector('#md-new-reply')?.textContent?.includes('页面保持原来的阅读位置。'));
      await page.screenshot({ path: path.join(output, `stream-${viewport.width}-${reducedMotion}-settled.png`) });
      for (const kind of ['progress', 'new-turn', 'blank-progress']) {
        const item = { id: kind, type: 'agentMessage', phase: 'commentary', text: '检查消息到达后的逐步显示，执行过程和最终正文应保持相同的体验。🙂'.repeat(3) };
        const target = kind === 'new-turn' ? { id: 'next-turn', status: 'inProgress', items: [item] } : turns.at(-1);
        if (kind === 'new-turn') turns.push(target);
        else target.items.push(kind === 'blank-progress' ? { ...item, text: ' ' } : item);
        publish();
        if (kind === 'blank-progress') {
          await page.clock.runFor(64);
          target.items[target.items.length - 1] = item;
          publish();
        }
        const message = page.locator('#md-' + kind);
        await message.waitFor({ state: 'attached' });
        const frames = await sampleReveal(page, message, reducedMotion);
        assert.equal(frames[0].text.trim(), item.text, '进度首帧完整排版');
        results.push({ feature: kind, viewport, reducedMotion, lengths: frames });
      }
      await page.clock.runFor(800);
      const reply = turns[0].items.find(item => item.id === 'new-reply');
      reply.text += '\n\n后续片段完整淡入，旧文字保持稳定。'; publish();
      await page.clock.runFor(64);
      await page.locator('#md-new-reply').getByText('后续片段完整淡入，旧文字保持稳定。', { exact: true }).waitFor();
      const append = await page.locator('#md-new-reply').evaluate(element => {
        const spans = [...element.querySelectorAll('.stream-text-reveal')];
        return { animated: spans.map(span => span.textContent).join(''), text: element.innerText };
      });
      assert.ok(append.text.includes('页面保持原来的阅读位置。'));
      if (reducedMotion === 'no-preference') assert.equal(append.animated.trim(), '后续片段完整淡入，旧文字保持稳定。');
      else assert.equal(append.animated, '');
      results.push({ feature: 'append-without-replaying-history', viewport, reducedMotion, passed: true });
      const command = { id: 'live-command', type: 'commandExecution', command: 'npm test', status: 'inProgress' };
      turns.at(-1).items.push(command); publish();
      const sheen = page.locator('.tool-title.execution-sheen');
      await sheen.waitFor();
      const motion = await sheen.evaluate(element => {
        const animation = element.getAnimations()[0];
        if (animation) { animation.pause(); animation.currentTime = 0; }
        const range = document.createRange(); range.selectNodeContents(element);
        return { width: element.getBoundingClientRect().width, textWidth: range.getBoundingClientRect().width,
          animation: getComputedStyle(element).animationName, position: getComputedStyle(element).backgroundPosition };
      });
      await page.clock.runFor(400);
      if (reducedMotion === 'no-preference') {
        assert.ok(motion.width <= motion.textWidth + 2, '扫光应贴合文字，不占满空白行');
        assert.equal(motion.animation, 'execution-sheen');
        assert.notEqual(await sheen.evaluate(element => {
          element.getAnimations()[0].currentTime = 400;
          return getComputedStyle(element).backgroundPosition;
        }), motion.position, '扫光进入后即开始移动');
        if (viewport.width === 402) {
          await sheen.evaluate(element => { element.getAnimations()[0].currentTime = 800; });
          await sheen.screenshot({ path: path.join(output, 'execution-sheen-detail.png') });
          await page.screenshot({ path: path.join(output, 'execution-sheen-mobile.png') });
        }
      } else assert.equal(motion.animation, 'none');
      results.push({ feature: 'execution-sheen', viewport, reducedMotion, ...motion });
      command.status = 'completed';
      stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', textAppends: [],
        updates: [{ turnId: turns.at(-1).id, item: command }] }) + '\n\n');
      await sheen.waitFor({ state: 'detached' });
      turns.at(-1).status = 'completed'; publish();
      await page.clock.runFor(350);
      await page.locator('.turn').last().locator('.working-indicator').waitFor({ state: 'detached' });
      await page.clock.runFor(64);
      const readProgress = await page.locator('#md-new-turn').innerText();
      await page.clock.runFor(256);
      assert.equal(await page.locator('#md-new-turn').innerText(), readProgress, '完成后的已读进度保留正文且不重播渐显');
      await page.screenshot({ path: path.join(output, `progress-${viewport.width}-${reducedMotion}.png`) });
      turns[0].status = 'completed';
      turns[0].items.push({ id: 'completion', type: 'agentMessage', text: '::browser-complete{title="Checked reference page availability"}' }); publish();
      await page.locator('.completion-status').waitFor({ state: 'attached' });
      await page.clock.runFor(450);
      assert.equal((await page.locator('.completion-status').innerText()).trim(), 'Checked reference page availability');
      if (viewport.width < 1000) {
        await page.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
        await page.clock.runFor(350);
        assert.equal(await page.locator('dialog[open]').count(), 0);
        assert.equal(new URL(page.url()).searchParams.has('thread'), false);
      }
      results.push({ feature: 'streaming', viewport, reducedMotion, lengths });
      await context.close();
    }
  }
  {
    const context = await browser.newContext({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const body = '长回复 **已确认内容** 与 `代码标记`。\n\n'.repeat(150);
    turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'long-reply', type: 'agentMessage', text: body }] }];
    await page.goto(origin + '/?thread=' + thread.id);
    await page.locator('#md-long-reply strong').first().waitFor();
    const cdp = await context.newCDPSession(page);
    const trace = [];
    cdp.on('Tracing.dataCollected', event => trace.push(...event.value));
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing', transferMode: 'ReportEvents' });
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
    const traceFinished = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    await traceFinished;
    fs.writeFileSync(path.join(output, 'mobile-long-stream-trace.json'), JSON.stringify({ traceEvents: trace }));
    const paints = trace.filter(event => event.name === 'Paint');
    const tasks = trace.filter(event => event.name === 'RunTask' && event.dur >= 50_000);
    results.push({ feature: 'long-stream-reading-position', updates: 30, cpuThrottling: 6, passed: true,
      paintEvents: paints.length, longTasks: tasks.length, longestTaskMs: Math.max(0, ...tasks.map(event => event.dur / 1000)),
      boundary: 'Chromium trace during synthetic streaming; not physical phone or per-message visible latency' });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    turns = Array.from({ length: 24 }, (_, index) => ({
      id: 'layout-turn-' + index, status: index === 23 ? 'inProgress' : 'completed',
      items: [{ id: 'layout-row-' + index, type: 'agentMessage', text: '第 ' + index + ' 轮阅读记录。\n\n' + '段落换行以检查远处正文。\n\n'.repeat(8) }],
    }));
    const needle = '远处仍可查找的历史原句';
    turns[0].items[0].text += needle;
    turns[0].items.push({ id: 'layout-tool', type: 'commandExecution', command: 'echo example', status: 'completed', exitCode: 0, aggregatedOutput: '历史工具输出仍可回看' },
      { id: 'layout-tool-next', type: 'commandExecution', command: 'echo another', status: 'completed', exitCode: 0 });
    const numberedText = Array.from({ length: 90 }, (_, index) => '这是第 ' + index + ' 句，横竖屏切换后应当能继续读到这里。').join('');
    turns[4].items[0].text = numberedText;
    await page.reload();
    await page.locator('#md-layout-row-23').waitFor();
    await page.waitForFunction(() => {
      const rows = Array.from(document.querySelectorAll('.turn'));
      return rows.length === 24 && rows.slice(0, 12).every(row => row.style.contentVisibility === 'auto'
        && parseFloat(row.style.containIntrinsicBlockSize.split(' ').at(-1)) > 0);
    });
    assert.deepEqual(await page.locator('.turn').evaluateAll(rows => rows.slice(12).map(row => getComputedStyle(row).contentVisibility)),
      Array(12).fill('visible'), '最近轮次以及当前活动轮保持正常排版');
    await page.waitForFunction(() => { const list = document.querySelector('.conversation-scroll'); return list.scrollHeight - list.scrollTop - list.clientHeight <= 2; });
    const nextFrame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const beforeFind = await scroller.evaluate(list => list.scrollHeight);
    const found = await page.evaluate(needle => {
      const selection = getSelection();
      selection.removeAllRanges();
      const match = window.find(needle, false, false, true);
      return { match, selected: selection.toString(), row: selection.anchorNode?.parentElement?.closest('[data-history-row]')?.dataset.historyRow };
    }, needle);
    assert.deepEqual(found, { match: true, selected: needle, row: 'layout-row-0' }, '浏览器页内查找可揭示并选取屏外原文');
    await nextFrame();
    assert.ok(Math.abs(await scroller.evaluate(list => list.scrollHeight) - beforeFind) <= 2, '首批历史消息进入视口时不再修正纯文字占位高度');
    await page.locator('.turn').first().locator('.activity-toggle').click();
    const tool = page.locator('[data-history-row="layout-tool"]');
    await tool.locator('summary').click();
    await tool.locator('.command-output').getByText('历史工具输出仍可回看', { exact: true }).waitFor();
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await page.waitForFunction(() => document.querySelector('.turn').getBoundingClientRect().bottom < document.querySelector('.conversation-scroll').getBoundingClientRect().top);
    await tool.locator('summary').scrollIntoViewIfNeeded();
    assert.equal(await tool.evaluate(element => element.open), true, '历史工具离屏后回看仍展开');
    assert.equal(await tool.locator('.command-output').innerText(), '历史工具输出仍可回看');
    results.push({ feature: 'mobile-completed-turn-layout-and-find', measured: 12, fullLayout: 12, found, toolExpanded: true });
    const middle = page.locator('#md-layout-row-4 .md-editor-preview p');
    const readingOffset = move => middle.evaluate((paragraph, move) => {
      const list = paragraph.closest('.conversation-scroll');
      const offset = paragraph.textContent.indexOf('这是第 45 句');
      const range = document.createRange();
      range.setStart(paragraph.firstChild, offset); range.setEnd(paragraph.firstChild, offset + 1);
      const top = () => range.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (move) { list.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); list.scrollTop += top() - 50; }
      return top();
    }, move);
    await readingOffset(true);
    await nextFrame();
    const beforeReturn = await readingOffset(false);
    await page.getByRole('button', { name: '返回项目与聊天' }).click();
    await page.setViewportSize({ width: 874, height: 402 });
    await page.locator('.navigation-pane .browser-thread').filter({ hasText: thread.title }).first().click();
    await nextFrame();
    const afterReturn = await readingOffset(false);
    assert.ok(beforeReturn > 0 && Math.abs(afterReturn - beforeReturn) <= 30, '返回旋转后的聊天，原句仍在同一行附近');
    const moved = await scroller.evaluate(list => list.scrollTop += 100);
    await nextFrame();
    assert.ok(Math.abs(await scroller.evaluate(list => list.scrollTop) - moved) <= 1, '恢复阅读后继续滚动不回跳');
    // 触屏在惯性滚动中点按时，浏览器可能只发指针事件。
    const latest = page.getByRole('button', { name: '回到最新消息', exact: true });
    await latest.dispatchEvent('pointerup', { pointerType: 'touch', isPrimary: true });
    await latest.waitFor({ state: 'hidden' });
    assert.ok(await scroller.evaluate(list => list.scrollHeight - list.clientHeight - list.scrollTop <= 2));
    results.push({ feature: 'return-to-reading-after-rotation', beforeReturn, afterReturn });
    await context.close();
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    catalogEnabled = true; catalogReads = 0; catalogRevision = 0;
    catalogRows = [{ id: 'unopened', title: '未打开的实时聊天', status: 'idle', updatedAt: 100 }];
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/?' + (viewport.width >= 1000 ? 'workspace=desktop&client=native' : ''));
    const row = page.locator('.thread-button').filter({ hasText: '未打开的实时聊天' }).first();
    await row.waitFor();
    if (viewport.width >= 1000) {
      const entry = page.url();
      const switcher = page.getByRole('button', { name: '切换电脑', exact: true });
      await switcher.click();
      const sheet = page.getByRole('dialog', { name: '切换电脑' });
      await sheet.waitFor();
      const directory = { desktops: [
        { id: 'b'.repeat(64), name: '工作电脑', online: true, paired: true },
        { id: 'c'.repeat(64), name: '家里电脑', online: false, paired: false },
      ] };
      const reply = detail => page.evaluate(data => window.dispatchEvent(new CustomEvent('codex-workspace-computers', { detail: data })), detail);
      await reply(directory);
      await sheet.getByRole('button', { name: '家里电脑' }).click();
      await sheet.getByText(/在已配对的手机上打开/).waitFor();
      assert.equal(await sheet.getByRole('button', { name: '本机' }).getAttribute('aria-current'), 'true');
      await page.screenshot({ path: path.join(output, 'chat-switch-computers.png') });
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      await reply({ error: '迟到的目录响应' });
      assert.equal(await sheet.isVisible(), false);
      assert.equal(page.url(), entry);
      assert.equal(await row.isVisible(), true);
      results.push({ feature: 'local-chat-computer-picker' });
    }
    assert.equal(await row.locator('.thread-executing').count(), 0);
    catalogRows[0].status = 'active'; pushCatalog();
    await row.locator('.thread-executing').waitFor();
    catalogRows[0].status = 'idle'; pushCatalog();
    await row.locator('.thread-executing').waitFor({ state: 'hidden' });
    await page.clock.install();
    await page.clock.pauseAt(new Date());
    const before = catalogReads;
    for (let tick = 0; tick < 4; tick++) {
      catalogStream.write('event: heartbeat\ndata: {}\n\n');
      await page.clock.runFor(15_000);
    }
    assert.equal(catalogReads, before, '推送健康时不能重复查询项目与聊天');
    await page.screenshot({ path: path.join(output, `realtime-catalog-${viewport.width}.png`) });
    results.push({ feature: 'realtime-catalog', viewport, passed: true, periodicReads: catalogReads - before });
    await context.close();
    catalogEnabled = false;
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const items = Array.from({ length: 80 }, (_, index) => ({ id: 'window-' + index, type: 'agentMessage', text: `窗口消息 ${index}。` }));
    const fullHistoryText = items[39].text + '\n\n' + '较早消息的完整 Markdown 段落。\n\n'.repeat(16) + '历史正文到齐';
    Object.assign(items[39], { detailsAvailable: true, detailVersion: 'history-text-v1',
      deferredText: { version: 'history-text-v1', length: fullHistoryText.length, tail: '' } });
    turns = [{ id: 'window-turn', status: 'inProgress', itemsPartial: true, items: items.slice(40) }];
    nextCursor = 'before-40';
    historyPage = { thread, turns: [{ ...turns[0], items: items.slice(0, 40) }], nextCursor: null };
    await page.goto(origin + '/?' + (viewport.width >= 1000 ? 'workspace=desktop&client=native&' : '') + 'thread=' + thread.id);
    await page.locator('#md-window-79').waitFor();
    assert.equal(await page.locator('#md-window-0').count(), 0);
    const historyRoute = Promise.withResolvers(), detailRoute = Promise.withResolvers();
    await page.route(/\/history\?/, route => historyRoute.resolve(route), { times: 1 });
    await page.route(/\/item\?itemId=window-39&/, route => detailRoute.resolve(route), { times: 1 });
    await page.getByRole('button', { name: '加载更早的消息', exact: true }).click();
    await page.getByRole('button', { name: '加载中…', exact: true }).waitFor();
    const suffix = '\n\n' + '请求历史期间仍在输出。\n\n'.repeat(16) + '尾部已增长';
    stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live',
      textAppends: [{ turnId: 'window-turn', itemId: items[79].id, offset: items[79].text.length, text: suffix }] }) + '\n\n');
    await page.locator('#md-window-79').getByText('尾部已增长', { exact: true }).waitFor();
    const reading = page.locator('#md-window-46');
    await reading.evaluate(row => {
      const list = row.closest('.conversation-scroll');
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 5;
    });
    const readingOffset = () => reading.evaluate(row => row.getBoundingClientRect().top - row.closest('.conversation-scroll').getBoundingClientRect().top);
    const beforePage = await readingOffset();
    const detailsRequested = page.waitForRequest(/\/item\?itemId=window-39&/);
    await (await historyRoute.promise).fulfill({ json: historyPage });
    await page.locator('#md-window-0').waitFor();
    await detailsRequested;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterPage = await readingOffset();
    assert.ok(Math.abs(afterPage - beforePage) <= 2, '补页后保持请求等待期间用户最后读到的位置');
    await (await detailRoute.promise).fulfill({ json: { item: { id: items[39].id, type: 'agentMessage', text: fullHistoryText } } });
    await page.locator('#md-window-39').getByText('历史正文到齐', { exact: true }).waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterDetails = await readingOffset();
    assert.ok(Math.abs(afterDetails - beforePage) <= 2, '较早消息异步完成排版后仍保持同一行的偏移');
    const input = page.getByRole('textbox', { name: '消息内容', exact: true });
    await input.fill('翻页后保留的草稿');
    stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', thread,
      turns: [{ id: 'window-turn', status: 'completed', itemsPartial: true, itemOrder: items.slice(40).map(item => item.id) }],
      updates: [{ turnId: 'window-turn', item: { ...items[79], text: items[79].text + '完成🙂' } }],
    }) + '\n\n');
    await page.locator('#md-window-79').getByText('窗口消息 79。完成🙂', { exact: true }).waitFor();
    for (const item of items) assert.equal(await page.locator('#md-' + item.id).count(), 1);
    assert.equal(await input.innerText(), '翻页后保留的草稿');
    assert.equal(await page.getByRole('button', { name: '加载更早的消息', exact: true }).count(), 0);
    await page.screenshot({ path: path.join(output, `item-window-${viewport.width}.png`) });
    results.push({ feature: 'item-window-history-and-live-completion', viewport, items: items.length, beforePage, afterPage, afterDetails, passed: true });
    await context.close();
    nextCursor = null; historyPage = undefined;
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const full = '# 大正文\n\n' + '完整正文。'.repeat(70000) + '\n\n全文边界🙂';
    const version = 'text:fixture-v1';
    let detailReply, detailReads = 0;
    itemResponder = (url, _, json) => { detailReads++; assert.equal(url.searchParams.get('version'), version); detailReply = json; };
    const deferred = { id: 'large-reply', type: 'agentMessage', text: '# 大正文\n\n预览内容', detailsAvailable: true, detailVersion: version,
      deferredText: { version, length: full.length, tail: '' } };
    turns = [{ id: 'large-turn', status: 'inProgress', items: [deferred] }];
    await page.goto(origin + '/?' + (viewport.width >= 1000 ? 'workspace=desktop&client=native&' : '') + 'thread=' + thread.id);
    await page.locator('#md-large-reply').getByText('预览内容').waitFor();
    for (let attempt = 0; !detailReply && attempt < 50; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(detailReply, '轻量正文应自动读取原详情接口');
    const suffix = '\n\n追加仍在🙂';
    stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', textAppends: [{ turnId: 'large-turn', itemId: 'large-reply', offset: full.length, text: suffix }] }) + '\n\n');
    detailReply({ item: { id: 'large-reply', type: 'agentMessage', text: full } });
    await page.locator('#md-large-reply').getByText('追加仍在🙂', { exact: true }).waitFor();
    await page.locator('#md-large-reply').getByText('全文边界🙂', { exact: true }).waitFor();
    assert.equal(detailReads, 1);
    assert.equal(await page.locator('#md-large-reply').evaluate(element => element.querySelectorAll('p')[0].textContent.length), '完整正文。'.length * 70000);
    const input = page.getByRole('textbox', { name: '消息内容', exact: true });
    await input.fill('长正文期间保留草稿');
    const finalTail = '\n\n详情返回后很快完成的最终正文🙂';
    deferred.deferredText.tail += finalTail;
    deferred.status = 'completed';
    turns[0].status = 'completed';
    publishSnapshot('history');
    await page.locator('#md-large-reply').getByText('详情返回后很快完成的最终正文🙂', { exact: true }).waitFor();
    const copyReply = page.getByRole('button', { name: '复制回复', exact: true });
    await copyReply.click();
    await page.getByRole('button', { name: '已复制回复', exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.includes('全文边界🙂') && copied.includes('详情返回后很快完成的最终正文🙂'), '完成或断线收尾后复制必须包含已展示详情和追加尾部');
    const corrected = { connection: 'live', thread, turns: [{ id: 'large-turn', status: 'completed', itemOrder: ['large-reply'] }],
      updates: [{ turnId: 'large-turn', item: { id: 'large-reply', type: 'agentMessage', text: '更正后的短正文🙂' } }] };
    const data = JSON.stringify(corrected), split = Math.floor(data.length / 2);
    stream.write('event: event-part\ndata: ' + JSON.stringify({ event: 'update', index: 0, last: false, data: data.slice(0, split) }) + '\n\n');
    await page.waitForTimeout(100);
    assert.equal(await page.getByText('更正后的短正文🙂', { exact: true }).count(), 0);
    stream.write('event: event-part\ndata: ' + JSON.stringify({ event: 'update', index: 1, last: true, data: data.slice(split) }) + '\n\n');
    await page.locator('#md-large-reply').getByText('更正后的短正文🙂', { exact: true }).waitFor();
    assert.equal(await input.innerText(), '长正文期间保留草稿');
    assert.equal(detailReads, 1);
    await page.screenshot({ path: path.join(output, `deferred-text-${viewport.width}.png`) });
    results.push({ feature: 'megabyte-deferred-detail-and-atomic-parts', viewport, bytes: Buffer.byteLength(full), detailReads, passed: true });
    itemResponder = undefined;
    await context.close();
  }
  }
  catalogEnabled = false;
  turns = [];
  for (const specimen of [
    { surface: 'desktop', width: 1440, height: 900 },
    { surface: 'desktop', width: 800, height: 600, dark: true, reduce: true },
    { surface: 'desktop', width: 390, height: 640 },
    { surface: 'mobile', width: 402, height: 874 },
    { surface: 'mobile', width: 402, height: 874, dark: true },
    { surface: 'mobile', width: 874, height: 402, reduce: true },
  ]) {
    const { surface, width, height, dark, reduce } = specimen;
    const desktop = surface === 'desktop';
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: reduce ? 'reduce' : 'no-preference',
      colorScheme: dark ? 'dark' : 'light', serviceWorkers: 'block', isMobile: !desktop, hasTouch: !desktop });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const fixture = { calls: [], fail: false, revision: 0, status: 'ready', empty: false };
    const metrics = { totalTokens: 1234567, inputTokens: 1000000, outputTokens: 234567, cachedInputTokens: 50000, cacheWriteInputTokens: null, reasoningOutputTokens: 12000 };
    function readUsage(args) {
      fixture.calls.push(args);
      if (fixture.fail) { fixture.fail = false; throw Error('合成读取失败，请重试。'); }
      const zero = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
      const active = fixture.empty ? zero : metrics;
      const item = { threadId: args.cursor ? 'second' : 'sample', title: args.search || '用量示例对话', metrics: active };
      const coverage = { discoveredSources: 2, processedSources: fixture.status === 'indexing' ? 1 : 2, missingSources: fixture.status === 'partial' ? 1 : 0, unreadableSources: 0, unassignedEvents: 0 };
      const base = { status: fixture.status, generatedAt: `2026-12-05T00:00:0${fixture.revision}Z`, refreshing: false,
        period: args.period, periodEnd: '2026-12-05', date: args.date || null, timeZone: args.timeZone, coverage };
      if (args.threads) return { ...base, items: fixture.empty ? [] : [item], nextCursor: args.cursor || fixture.empty ? null : 'page-2' };
      return { ...base, dataState: fixture.empty ? 'empty' : 'available',
        scope: args.threadId ? { kind: 'thread', threadId: args.threadId, title: '用量示例对话' } : { kind: 'local' },
        lifetime: active, today: active, selected: active,
        daily: fixture.empty ? [] : Array.from({ length: args.period === '30d' ? 30 : 7 }, (_, i) => {
          const date = new Date(Date.UTC(2026, 11, 5 - i)).toISOString().slice(0, 10);
          return { date, metrics: date === '2026-12-04' ? active : zero };
        }),
        models: fixture.empty ? [] : [{ model: '示例模型', metrics: active }], topThreads: fixture.empty ? [] : [item] };
    }
    if (desktop) {
      await page.exposeFunction('readFixtureUsage', readUsage);
      await context.addInitScript(() => {
        window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
          if (command === 'get_autostart' || command === 'plugin:window|is_maximized') return false;
          if (command === 'open_workspace' || command === 'set_workspace_panel' || command === 'set_workspace_theme') return null;
          if (command === 'status') return { version: '0.4.4', service: { running: true }, sync: { state: 'connected' }, relay: { state: 'online', name: '验收电脑', url: 'https://mobile.example', phones: [] }, update: { phase: 'idle' }, updateSettings: { mode: 'source' } };
          if (command !== 'read_usage') throw Error('未知命令 ' + command);
          return window.readFixtureUsage(args);
        } };
      });
    } else {
      await page.route(/\/api\/(?:usage(?:\/threads)?|threads\/[^/]+\/usage)(?:\?|$)/, async route => {
        const url = new URL(route.request().url());
        const args = Object.fromEntries(url.searchParams);
        args.threads = url.pathname === '/api/usage/threads';
        if (url.pathname.startsWith('/api/threads/')) args.threadId = url.pathname.split('/')[3];
        try { await route.fulfill({ json: readUsage(args) }); }
        catch (error) { await route.fulfill({ status: 503, json: { message: error.message } }); }
      });
    }
    await page.goto(origin + (desktop ? '/desktop/' : '/'));
    if (desktop) {
      await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.querySelector('#management')?.hidden);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action: 'settings' } })));
    }
    await page.getByRole('button', { name: desktop ? '本机用量' : 'Codex Token 用量', exact: true }).click();
    const pane = page.locator('.usage-pane');
    await pane.locator('.usage-total-focus dd').getByText('1.23M', { exact: true }).waitFor();
    await pane.getByLabel('模型用量').getByText('示例模型').waitFor();
    // 导航结束后再记录画面，避免把上一页的滑动过程当作用量截图。
    await page.waitForFunction(() => {
      const box = document.querySelector('.usage-pane')?.getBoundingClientRect();
      return box && box.left >= -1 && box.right <= innerWidth + 1;
    });
    await page.screenshot({ path: path.join(output, `${surface}-usage-${width}.png`) });
    assert.equal(await pane.evaluate(el => el.scrollWidth > el.clientWidth + 1), false, '用量不能撑出容器');
    assert.ok(await pane.locator('.usage-scroll').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1), '滚动容器不能超出窗口底部');
    if (dark) assert.equal(await pane.evaluate(el => getComputedStyle(el).getPropertyValue('--usage-input').trim()), '#b0d3c8');
    assert.equal(await pane.locator('.usage-scroll').evaluate(el => el.scrollWidth > el.clientWidth + 1), false, '只允许图表局部横向滚动');
    const touch = await pane.locator('button, select, summary').evaluateAll(elements => elements
      .filter(el => el.getClientRects().length)
      .map(el => ({ text: el.textContent, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height })));
    assert.ok(touch.every(box => box.width >= 43.5 && box.height >= 43.5), JSON.stringify(touch));
    await pane.getByText('查看精确数值', { exact: true }).click();
    await pane.locator('.usage-exact dd').getByText('1,234,567', { exact: true }).first().waitFor();
    await pane.locator('.usage-exact').getByText('未记录', { exact: true }).waitFor();
    await pane.getByText('查看精确数值', { exact: true }).click();
    await pane.getByLabel('用量时间范围').selectOption('30d');
    const bars = pane.getByRole('toolbar', { name: '按日期筛选用量' }).getByRole('button');
    await bars.nth(29).waitFor();
    assert.equal(await bars.evaluateAll(items => items.filter(item => item.tabIndex === 0).length), 1);
    const beforeKeys = fixture.calls.length;
    const chart = pane.locator('.usage-chart-scroll');
    await pane.getByRole('button', { name: '对话明细', exact: true }).focus();
    await chart.evaluate(el => { el.scrollLeft = 20; });
    await page.keyboard.press('Tab');
    assert.ok(await bars.first().evaluate(el => el === document.activeElement));
    assert.ok(await chart.evaluate(el => el.scrollLeft <= 1));
    await page.keyboard.press('ArrowRight');
    assert.ok(await bars.nth(1).evaluate(el => el === document.activeElement));
    await page.keyboard.press('Home');
    assert.ok(await bars.first().evaluate(el => el === document.activeElement));
    await page.keyboard.press('End');
    assert.ok(await bars.last().evaluate(el => {
      const chart = el.closest('.usage-chart-scroll').getBoundingClientRect();
      const bar = el.getBoundingClientRect();
      return el === document.activeElement && bar.left >= chart.left - 1 && bar.right <= chart.right + 1;
    }));
    await page.keyboard.press('ArrowLeft');
    assert.equal(fixture.calls.length, beforeKeys, '方向键只移动焦点');
    await page.keyboard.press('Enter');
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    assert.ok(await bars.nth(28).evaluate(el => el === document.activeElement && el.getAttribute('aria-pressed') === 'true'));
    await page.keyboard.press('Tab');
    assert.ok(await pane.getByRole('button', { name: '查看整段时间' }).evaluate(el => el === document.activeElement));
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    await pane.getByText('点选日期，查看当天的模型与对话', { exact: true }).waitFor();
    await pane.getByRole('button', { name: /2026-12-04，/ }).click();
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    await pane.getByRole('button', { name: '对话明细', exact: true }).click();
    await pane.getByRole('button', { name: /用量示例对话/ }).click();
    await pane.locator('.usage-total-focus').waitFor();
    await pane.getByRole('button', { name: '返回用量对话列表', exact: true }).click();
    await pane.getByRole('button', { name: '加载更多对话', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.usage-thread-list li').length === 2);
    const beforeReopen = fixture.calls.length;
    if (desktop) {
      await page.locator('[data-setting="home"]').click();
      fixture.revision++;
      await page.getByRole('button', { name: '本机用量', exact: true }).click();
    } else {
      await pane.getByRole('button', { name: '返回项目与聊天', exact: true }).click();
      fixture.revision++;
      await page.getByRole('button', { name: 'Codex Token 用量', exact: true }).click();
    }
    await pane.getByText('用量有更新，当前列表已保留。', { exact: true }).waitFor();
    assert.equal(await pane.locator('.usage-thread-list li').count(), 2);
    assert.ok(fixture.calls.slice(beforeReopen).every(args => args.threads && !args.cursor), '重开不串行重放已看页');
    await pane.getByRole('button', { name: '刷新列表', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.usage-thread-list li').length === 1);
    const search = pane.getByLabel('搜索用量对话');
    const scroll = pane.locator('.usage-scroll');
    await search.focus();
    await scroll.evaluate(el => { el.scrollTop = 0; el.style.maxHeight = '120px'; });
    const searchVisible = () => {
      const field = document.querySelector('.usage-search input');
      const rect = field.getBoundingClientRect();
      const viewport = field.closest('.usage-scroll').getBoundingClientRect();
      const style = getComputedStyle(field);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return document.activeElement === field && rect.top - ring >= viewport.top - 1 && rect.bottom + ring <= viewport.bottom + 1;
    };
    await page.waitForFunction(searchVisible);
    fixture.fail = true;
    await search.fill('失败标题');
    await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
    assert.ok(await page.evaluate(searchVisible), '短容器内的搜索错误不能挤走正在输入的标题');
    await scroll.evaluate(el => el.style.removeProperty('max-height'));
    await search.fill('匹配标题');
    await pane.getByRole('button', { name: /匹配标题/ }).waitFor();
    assert.equal(await pane.getByLabel('用量时间范围').inputValue(), '30d');
    // 同一对话的缩写仍是 1.23M，精确值必须更新。
    metrics.inputTokens++;
    metrics.totalTokens++;
    await pane.getByRole('button', { name: '刷新用量', exact: true }).click();
    await pane.locator('.usage-thread-value[title="1,234,568"]').waitFor();
    fixture.fail = true;
    await pane.getByRole('button', { name: '刷新用量', exact: true }).click();
    await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
    await pane.getByRole('button', { name: /匹配标题/ }).waitFor();
    await pane.getByRole('button', { name: '重试', exact: true }).click();
    await pane.getByRole('alert').waitFor({ state: 'hidden' });
    fixture.status = 'indexing';
    await pane.getByRole('button', { name: '概览', exact: true }).click();
    await pane.getByText('正在整理用量记录', { exact: true }).waitFor();
    fixture.status = 'ready';
    await pane.locator('.usage-total-focus').waitFor({ timeout: 3000 });
    fixture.status = 'partial';
    await pane.getByRole('button', { name: '刷新用量', exact: true }).click();
    await pane.getByText('部分历史记录不可用，以下显示已核验用量。详情见数据覆盖。', { exact: true }).waitFor();
    fixture.status = 'ready'; fixture.empty = true;
    await pane.getByRole('button', { name: '刷新用量', exact: true }).click();
    await pane.getByText('这段时间暂无用量记录。', { exact: true }).waitFor();
    assert.ok(fixture.calls.some(args => args.threadId === 'sample' && args.date === '2026-12-04'));
    assert.ok(fixture.calls.some(args => args.cursor === 'page-2'));
    assert.ok(fixture.calls.some(args => args.period === '30d' && args.search === '匹配标题'));
    results.push({ feature: 'usage-a', specimen, passed: true });
    await context.close();
  }
} finally {
  fs.writeFileSync(path.join(output, 'usage-streaming-report.json'), JSON.stringify({ results, errors }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
assert.deepEqual(errors, []);
console.log(`Usage and streaming: ${results.length} passed`);
