import { emulateDesktopHost } from './workspace-host.mjs';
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
let stream, turns, usageCheckpoint;
let nextCursor = null, historyPage;
let catalogEnabled = false, catalogStream, catalogRows = [], catalogRevision = 0;
let catalogReads = 0;
let itemResponder;
const pushCatalog = () => catalogStream.write('event: scope\ndata: ' + JSON.stringify({ scope: 'catalog', epoch: 'fixture', revision: ++catalogRevision, mode: 'snapshot',
  data: { threads: catalogRows, nextCursor: null, projects: [], capabilities: { ...capabilities, catalogEvents: true } } }) + '\n\n');
const publishSnapshot = (connection = 'live') => stream.write('event: snapshot\ndata: ' + JSON.stringify({ thread, turns, nextCursor, connection, capabilities, interactions: [], checkpoint: usageCheckpoint }) + '\n\n');
const publish = () => publishSnapshot();
const nextFrame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const errors = [], results = [];
const replyBeforeDetail = [];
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
    if (usageCheckpoint && url.searchParams.get('threadId') === thread.id && url.searchParams.get('checkpoint') === usageCheckpoint) {
      response.write('event: ready\ndata: ' + JSON.stringify({ connection: 'live', checkpoint: usageCheckpoint }) + '\n\n');
      return;
    }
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

async function checkLatestFocus(page) {
  const viewport = page.viewportSize();
  const latest = page.locator('button[aria-label="回到最新消息"]:not([inert])');
  const floating = page.locator('.composer-region').locator(latest);
  const input = page.getByRole('textbox', { name: '消息内容', exact: true });
  const scroller = page.locator('.conversation-scroll');
  await floating.waitFor();
  const before = await scroller.evaluate(el => el.scrollTop);
  for (const target of [input, latest]) {
    await target.focus();
    await page.setViewportSize({ width: viewport.width, height: 178 });
    await page.locator('.chat-topbar').locator(latest).waitFor();
    assert.equal(await latest.count(), 1, '输入区按钮退场时只保留顶栏入口可操作');
    assert.ok(await target.evaluate(el => el === document.activeElement), '移入顶栏时保留原操作的焦点');
    await page.setViewportSize(viewport);
    await floating.waitFor();
    assert.ok(await target.evaluate(el => el === document.activeElement), '移回输入区时保留原操作的焦点');
  }
  await nextFrame(page);
  assert.ok(Math.abs(await scroller.evaluate(el => el.scrollTop) - before) <= 2, '入口换位不改变阅读位置');
}

async function checkReplyBeforeDetail(viewport, desktop, failFirst) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage(); await emulateDesktopHost(page);
  page.on('pageerror', error => errors.push(error.message));
  const preview = '阶段正文'.repeat(512);
  const marker = '全文边界🙂';
  const full = preview + '后续正文'.repeat(1024) + '\n\n' + marker;
  const selected = '只引用这一段';
  const append = '追加开始 · ' + selected + ' · 追加结束';
  const version = 'text:early-completion';
  const item = { id: 'early-reply', type: 'agentMessage', text: preview, detailsAvailable: true, detailVersion: version,
    deferredText: { version, length: full.length, tail: '' } };
  const turn = { id: 'early-turn', status: 'inProgress', items: [item] };
  turns = [turn];
  const reads = [];
  const finished = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(/\/item\?/, async route => {
    const url = new URL(route.request().url());
    reads.push([url.pathname, url.searchParams.get('itemId'), url.searchParams.get('version')]);
    if (failFirst && reads.length === 1) {
      await finished.promise;
      return route.fulfill({ status: 404, json: { message: '详情读取失败' } });
    }
    await release.promise;
    await route.fulfill({ json: { item: { id: item.id, type: item.type, text: full } } });
  });
  await Promise.all([page.waitForRequest(/\/item\?/),
    page.goto(origin + '/?thread=' + thread.id)]);
  const row = page.locator('.chat-pane:not([inert]) [data-history-row="early-reply"]');
  await row.getByText(preview, { exact: true }).waitFor();
  const input = page.getByRole('textbox', { name: '消息内容', exact: true });
  const draft = '保留原草稿';
  await input.fill(draft);
  item.deferredText.tail = '\n\n' + append;
  turn.status = 'completed';
  turn.durationMs = 3000;
  publishSnapshot('history');
  await page.locator('[data-history-turn="early-turn"] .turn-duration').waitFor({ state: 'attached' });
  finished.resolve();
  const retry = row.getByRole('button', { name: '重新读取完整消息' });
  if (failFirst) await retry.waitFor();
  await nextFrame(page);

  // 重试、复制反馈和引用后的草稿都会改变布局。只滚动正文，避免定位器带动外层横向翻页。
  async function clickReplyAction(button) {
    await button.waitFor();
    await button.evaluate(element => {
      const list = element.closest('.conversation-scroll');
      list.scrollTop = list.scrollHeight;
    });
    await nextFrame(page);
    const point = await button.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return { x, y, hit: !element.disabled && element.contains(document.elementFromPoint(x, y)) };
    });
    assert.ok(point.hit, `长回复操作中心应可点击 ${button} (${point.x}, ${point.y})`);
    await page.mouse.click(point.x, point.y);
  }

  const copy = row.getByRole('button', { name: '复制回复', exact: true });
  const quote = row.getByRole('button', { name: '引用到草稿', exact: true });
  // Windows 剪贴板会把 LF 转成 CRLF。统一换行后仍逐字比较完整正文。
  const clipboard = () => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n'));
  const quoted = text => '\n\n> 回复 · 轮次 ' + turn.id + ' · 记录 ' + item.id + '\n> ' + text.replaceAll('\n', '\n> ') + '\n\n';
  const complete = full + item.deferredText.tail;
  const seed = '原剪贴板';
  await page.evaluate(value => navigator.clipboard.writeText(value), seed);
  await page.evaluate(() => getSelection().removeAllRanges());
  const copyEnabled = await copy.isVisible() && await copy.isEnabled();
  const quoteEnabled = await quote.isVisible() && await quote.isEnabled();
  if (copyEnabled) await clickReplyAction(copy);
  await nextFrame(page);
  const copied = await clipboard();
  await page.evaluate(() => getSelection().removeAllRanges());
  if (quoteEnabled) await clickReplyAction(quote);
  await nextFrame(page);
  const before = await input.textContent();
  // 全文未到时的行为交给版本验收单独判读，不计入通过数。
  const observation = {
    viewport, desktop, scenario: failFirst ? 'retry' : 'delayed', readsBefore: reads.length,
    copyEnabled, quoteEnabled, originalDraftKept: before.startsWith(draft),
    clipboardChanged: copied !== seed, clipboardPreviewOnly: copied === preview, clipboardComplete: copied === complete,
    draftChanged: before !== draft, draftPreviewOnly: before === draft + quoted(preview), draftComplete: before === draft + quoted(complete),
  };
  replyBeforeDetail.push(observation);
  const target = ['/api/threads/' + thread.id + '/item', item.id, version];
  assert.deepEqual(reads, [target]);
  assert.ok(observation.originalDraftKept);
  if (failFirst) await Promise.all([page.waitForRequest(/\/item\?/), clickReplyAction(retry)]);
  release.resolve();
  await row.getByText(marker, { exact: true }).waitFor();
  const tail = row.getByText(append, { exact: true });
  await tail.waitFor();
  await nextFrame(page);
  observation.draftUnchangedOnLoad = await input.textContent() === before;
  observation.clipboardUnchangedOnLoad = await clipboard() === copied;
  assert.ok(observation.draftUnchangedOnLoad, '详情到达不能自动回填或改写草稿');

  await page.evaluate(() => getSelection().removeAllRanges());
  await clickReplyAction(copy);
  await row.getByRole('button', { name: '已复制回复' }).waitFor();
  observation.fullCopied = await clipboard() === complete;
  assert.ok(observation.fullCopied, '重新复制应包含全文尾标和最后追加');
  await page.evaluate(() => getSelection().removeAllRanges());
  await clickReplyAction(quote);
  await nextFrame(page);
  const withFull = before + quoted(complete);
  observation.fullQuoted = await input.textContent() === withFull;
  assert.ok(observation.fullQuoted, '重新引用应保留原草稿并追加完整回复');
  const selection = await tail.evaluate((paragraph, text) => {
    const node = paragraph.firstChild;
    const offset = node.textContent.indexOf(text);
    getSelection().setBaseAndExtent(node, offset, node, offset + text.length);
    return getSelection().toString();
  }, selected);
  assert.equal(selection, selected);
  await clickReplyAction(quote);
  await nextFrame(page);
  observation.selectionOnly = await input.textContent() === withFull + quoted(selected);
  assert.ok(observation.selectionOnly, '有选区时只追加所选片段');
  observation.readsAfter = reads.length;
  assert.deepEqual(reads, failFirst ? [target, target] : [target]);
  await context.close();
}
try {
  if (!usageOnly) {
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }]) {
    for (const reducedMotion of ['no-preference', 'reduce']) {
      const context = await browser.newContext({ viewport, reducedMotion, colorScheme: viewport.width === 402 ? 'dark' : 'light', serviceWorkers: 'block', hasTouch: true });
      const page = await context.newPage(); await emulateDesktopHost(page);
      page.on('pageerror', error => errors.push(error.message));
      turns = [{ id: 'turn', status: 'inProgress', items: [{ id: 'history', type: 'agentMessage', text: historical }] }];
      await page.goto(origin + '/?thread=' + thread.id);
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
    const page = await context.newPage(); await emulateDesktopHost(page);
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
    turns[4].items[0].text += numberedText;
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
    const beforeFind = await scroller.evaluate(list => list.scrollHeight);
    const found = await page.evaluate(needle => {
      const selection = getSelection();
      selection.removeAllRanges();
      const match = window.find(needle, false, false, true);
      return { match, selected: selection.toString(), row: selection.anchorNode?.parentElement?.closest('[data-history-row]')?.dataset.historyRow };
    }, needle);
    assert.deepEqual(found, { match: true, selected: needle, row: 'layout-row-0' }, '浏览器页内查找可揭示并选取屏外原文');
    await nextFrame(page);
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
    const sentence = '这是第 45 句';
    const middle = page.locator('#md-layout-row-4 .md-editor-preview p ~ p').filter({ hasText: sentence });
    const readingOffset = move => middle.evaluate((paragraph, { move, sentence }) => {
      const list = paragraph.closest('.conversation-scroll');
      const offset = paragraph.textContent.indexOf(sentence);
      const range = document.createRange();
      range.setStart(paragraph.firstChild, offset); range.setEnd(paragraph.firstChild, offset + 1);
      const top = () => range.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (move) { list.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); list.scrollTop += top() - 50; }
      return top();
    }, { move, sentence });
    await readingOffset(true);
    await nextFrame(page);
    const beforeReturn = await readingOffset(false);
    await page.getByRole('button', { name: '返回项目与聊天' }).click();
    await page.setViewportSize({ width: 874, height: 402 });
    await page.locator('.navigation-pane .browser-thread').filter({ hasText: thread.title }).first().click();
    await nextFrame(page);
    const afterReturn = await readingOffset(false);
    assert.ok(beforeReturn > 0 && Math.abs(afterReturn - beforeReturn) <= 30, '返回旋转后的聊天，原句仍在同一行附近');
    assert.deepEqual(await page.locator('#md-layout-row-4 .md-editor-preview p').allTextContents(),
      ['第 4 轮阅读记录。', ...Array(8).fill('段落换行以检查远处正文。'), numberedText],
      '旋转后保留轮次说明和八段前文，90 句长回复独立成段且完整');
    const moved = await scroller.evaluate(list => list.scrollTop += 100);
    await nextFrame(page);
    assert.ok(Math.abs(await scroller.evaluate(list => list.scrollTop) - moved) <= 1, '恢复阅读后继续滚动不回跳');
    await checkLatestFocus(page);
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
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(error.message));
    if (viewport.width >= 1000) await page.addInitScript(() => { window.isTauri = true; });
    await page.goto(origin + '/');
    const row = page.locator('.thread-button').filter({ hasText: '未打开的实时聊天' }).first();
    await row.waitFor();
    if (viewport.width >= 1000) {
      const entry = page.url();
      const switcher = page.getByRole('button', { name: '切换电脑', exact: true });
      const sheet = page.getByRole('dialog', { name: '切换电脑' });
      await switcher.focus();
      await page.keyboard.down('Enter');
      await sheet.locator('.native-sheet-handle:focus').waitFor();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await sheet.locator('.native-sheet-panel').evaluate(panel =>
        !panel.inert && !!panel.querySelector('.native-sheet-handle:focus')), '按住 Enter 打开本机设备列表后，抓手不会误关面板');
      const directory = { desktops: [
        { id: 'b'.repeat(64), name: '工作电脑', online: true, paired: true },
        { id: 'c'.repeat(64), name: '家里电脑', online: false, paired: false },
      ] };
      const reply = detail => page.evaluate(data => window.dispatchEvent(new CustomEvent('codex-workspace-computers', { detail: data })), detail);
      const refresh = sheet.getByRole('button', { name: '刷新电脑列表' });
      const checkRefresh = async disabled => {
        assert.ok(await refresh.evaluate(button => button === document.activeElement && !button.disabled), '刷新电脑列表保留键盘焦点');
        assert.equal(await refresh.getAttribute('aria-disabled'), disabled);
      };
      await refresh.focus();
      await page.keyboard.down('Enter');
      await checkRefresh('true');
      await reply({ desktops: [] });
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await checkRefresh(null);
      await page.keyboard.down('Enter');
      await checkRefresh('true');
      await reply({ error: '读取电脑列表失败' });
      await sheet.getByRole('alert').waitFor();
      await checkRefresh(null);
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await sheet.getByRole('alert').isVisible(), '按住 Enter 跨过失败回包不会自动重试');
      await checkRefresh(null);
      await page.keyboard.press('Space');
      await checkRefresh('true');
      await reply(directory);
      await checkRefresh(null);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await checkRefresh('true');
      await page.keyboard.press('Tab');
      await reply(directory);
      assert.ok(await sheet.getByRole('button', { name: '关闭设备列表' }).evaluate(button => button === document.activeElement),
        '回到前台自动补读后不抢回已移走的焦点');
      await sheet.getByRole('button', { name: '家里电脑' }).click();
      await sheet.getByText('请在「家里电脑」的客户端登录账号并开启远程访问。旧账号也可用已配对的手机同步。', { exact: true }).waitFor();
      assert.equal(await sheet.getByRole('button', { name: '本机' }).getAttribute('aria-current'), 'true');
      await page.screenshot({ path: path.join(output, 'chat-switch-computers.png') });
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
      assert.ok(await switcher.evaluate(button => button === document.activeElement), 'Escape 关闭设备列表后回到切换电脑');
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
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }, { width: 1440, height: 900 }]) {
    const mobile = viewport.width < 1000, native = viewport.width === 1440;
    const context = await browser.newContext({ viewport, serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile,
      colorScheme: viewport.width === 402 ? 'dark' : 'light', reducedMotion: native ? 'reduce' : 'no-preference' });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(error.message));
    const items = Array.from({ length: 80 }, (_, index) => ({ id: 'window-' + index, type: 'agentMessage', text: `窗口消息 ${index}。` }));
    const fullHistoryText = items[39].text + '\n\n' + '较早消息的完整 Markdown 段落。\n\n'.repeat(16) + '历史正文到齐';
    Object.assign(items[39], { detailsAvailable: true, detailVersion: 'history-text-v1',
      deferredText: { version: 'history-text-v1', length: fullHistoryText.length, tail: '' } });
    turns = [{ id: 'window-turn', status: 'inProgress', itemsPartial: true, items: items.slice(41) }];
    nextCursor = 'before-41';
    historyPage = { thread, turns: [{ ...turns[0], items: items.slice(0, 40) }], nextCursor: null };
    const failedRoute = Promise.withResolvers(), historyRoute = Promise.withResolvers(), detailRoute = Promise.withResolvers();
    const historyCursors = [];
    await page.route(/\/history\?/, route => {
      historyCursors.push(new URL(route.request().url()).searchParams.get('cursor'));
      if (historyCursors.length === 1) return route.fulfill({ json: {
        thread, turns: [{ ...turns[0], items: [items[40]] }], nextCursor: 'before-40',
      } });
      if (historyCursors.length === 2) return failedRoute.resolve(route);
      if (historyCursors.length === 3) return route.fulfill({ status: 503, json: { message: '暂时无法重试' } });
      historyRoute.resolve(route);
    });
    await page.route(/\/item\?itemId=window-39&/, route => detailRoute.resolve(route), { times: 1 });
    await page.goto(origin + '/?thread=' + thread.id + (native ? '&client=native' : ''));
    await page.locator('#md-window-79').waitFor();
    assert.equal(await page.locator('html[data-desktop-client]').count(), Number(native));
    await page.waitForFunction(() => {
      const list = document.querySelector('.conversation-scroll');
      return list.scrollTop > list.clientHeight && list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
    });
    await nextFrame(page);
    const list = page.locator('.conversation-scroll');
    const status = list.locator('.history-status');
    assert.equal(await status.locator('button').count(), 0);
    assert.equal(await page.locator('#md-window-0').count(), 0);
    assert.equal(await page.locator('#md-window-40').count(), 0);
    await list.evaluate(el => { el.scrollTop = el.clientHeight + 24; });
    await nextFrame(page);
    assert.deepEqual(historyCursors, [], '打开聊天和一屏外的上翻不预读');
    await list.evaluate(el => { el.scrollTop = el.clientHeight - 24; });
    await page.locator('#md-window-40').waitFor();
    await nextFrame(page);
    assert.deepEqual(historyCursors, ['before-41'], '预读后等待下一次上翻');
    assert.equal(await status.locator('button, [role="status"]').count(), 0);
    await list.evaluate(el => { el.scrollTop = 0; });
    const firstRowTop = () => page.locator('#md-window-40').evaluate(row => row.getBoundingClientRect().top);
    const originalTop = await firstRowTop();
    await status.getByRole('status').waitFor();
    assert.equal(await status.locator('button').count(), 0, '自动请求期间只显示加载提示');
    assert.equal(await status.locator('.is-spin').evaluate(el => getComputedStyle(el).animationName), native ? 'none' : 'spin');
    await page.screenshot({ path: path.join(output, `history-loading-${viewport.width}.png`) });
    await (await failedRoute.promise).fulfill({ status: 503, json: { message: '历史暂不可用' } });
    const older = status.getByRole('button', { name: '重试加载', exact: true });
    await older.waitFor();
    assert.match(await status.getByRole('alert').innerText(), /历史暂不可用/);
    assert.equal(await firstRowTop(), originalTop, '加载失败时不挤动正文');
    await list.evaluate(el => { el.scrollTop = 36; });
    await nextFrame(page);
    await list.evaluate(el => { el.scrollTop = 0; });
    await nextFrame(page);
    assert.deepEqual(historyCursors, ['before-41', 'before-40'], '失败后继续上翻不自动重试');
    await page.screenshot({ path: path.join(output, `history-retry-${viewport.width}.png`) });
    await older.focus();
    await page.keyboard.down('Enter');
    await status.getByRole('alert').filter({ hasText: '暂时无法重试' }).waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.deepEqual(historyCursors, ['before-41', 'before-40', 'before-40'], '按住 Enter 不连续重试');
    assert.ok(await older.evaluate(button => button === document.activeElement && !button.hasAttribute('aria-disabled')), '失败后原位重试');
    if (mobile) await older.tap();
    else await page.keyboard.press('Space');
    await status.getByRole('status').waitFor();
    assert.equal(await firstRowTop(), originalTop, '重试中出现转圈不移动正文');
    assert.equal(await older.getAttribute('aria-disabled'), 'true');
    if (!mobile) assert.ok(await older.evaluate(button => button === document.activeElement), '键盘重试保留按钮焦点');
    await older.press('Enter');
    await older.evaluate(button => button.click());
    const suffix = '\n\n' + '请求历史期间仍在输出。\n\n'.repeat(16) + '尾部已增长';
    stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live',
      textAppends: [{ turnId: 'window-turn', itemId: items[79].id, offset: items[79].text.length, text: suffix }] }) + '\n\n');
    await page.locator('#md-window-79').getByText('尾部已增长', { exact: true }).waitFor();
    const input = page.getByRole('textbox', { name: '消息内容', exact: true });
    if (viewport.width === 402) await input.focus();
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
    assert.deepEqual(historyCursors, ['before-41', 'before-40', 'before-40', 'before-40'], '在途键盘和点击操作不能再次请求历史');
    assert.equal(await status.count(), 0, '读到最早一页时不保留提示或空行');
    if (viewport.width === 402) {
      assert.ok(await input.evaluate(el => el === document.activeElement), '等待期间移到输入框后不抢回焦点');
    } else {
      assert.ok(await list.evaluate(el => el === document.activeElement), '末页移除按钮后正文接住焦点');
      const top = await list.evaluate(el => el.scrollTop);
      await page.keyboard.press('PageUp');
      await page.waitForFunction(previous => document.querySelector('.conversation-scroll').scrollTop < previous, top);
    }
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
    results.push({ feature: 'item-window-history-and-live-completion', viewport, native, items: items.length, beforePage, afterPage, afterDetails, passed: true });
    await context.close();
    nextCursor = null; historyPage = undefined;
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 960, height: 900 }, { width: 1280, height: 900 }, { width: 1440, height: 900 }]) {
    const desktop = viewport.width >= 1000;
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(error.message));
    const full = '原行完整正文。\n\n'.repeat(24) + '重试正文到齐';
    const version = 'text:reading-v1';
    const items = Array.from({ length: 36 }, (_, index) => ({ id: 'reading-' + index, type: 'agentMessage', text: '阅读样例 ' + index }));
    items[0] = { id: 'first-question', type: 'userMessage', content: [{ type: 'text', text: '首条提问' }] };
    items[5] = { id: 'original', type: 'agentMessage', text: '原行预览', detailsAvailable: true, detailVersion: version,
      deferredText: { version, length: full.length, tail: '' } };
    items[23] = { id: 'destination', type: 'userMessage', content: [{ type: 'text', text: '跳转目标' }] };
    turns = [{ id: 'reading-turn', status: 'completed', items }];
    const reads = [];
    const release = Promise.withResolvers();
    await page.route(/\/item\?/, async route => {
      const url = new URL(route.request().url());
      reads.push([url.pathname, url.searchParams.get('itemId'), url.searchParams.get('version')]);
      if (reads.length === 1) return route.fulfill({ status: 404, json: { message: '详情读取失败' } });
      await release.promise;
      await route.fulfill({ json: { item: { id: 'original', type: 'agentMessage', text: full } } });
    });
    await page.goto(origin + '/?thread=' + thread.id);
    const original = page.locator('[data-history-row="original"]');
    const retry = original.getByRole('button', { name: '重新读取完整消息' });
    await retry.waitFor();
    await page.locator('#md-reading-35').getByText('阅读样例 35', { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const element = document.querySelector('.conversation-scroll');
      return element.scrollTop > 0 && element.scrollHeight - element.clientHeight - element.scrollTop <= 1;
    });
    // 首次到底后仍有正文排版和跟随帧，等它们落位再模拟上翻。
    await nextFrame(page);
    // 让原行跨过视口顶边，避免把相邻行或整轮误当作返回目标。
    const offset = () => original.evaluate(row => row.getBoundingClientRect().top - row.closest('.conversation-scroll').getBoundingClientRect().top);
    const withinTurn = () => original.evaluate(row => row.getBoundingClientRect().top - row.closest('[data-history-turn]').getBoundingClientRect().top);
    await original.evaluate(row => {
      const list = row.closest('.conversation-scroll');
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top + 12;
    });
    await page.getByRole('button', { name: '回到最新消息' }).waitFor();
    const before = await offset();
    const start = await withinTurn();
    assert.ok(Math.abs(before + 12) <= 1);
    if (desktop) {
      await page.getByRole('button', { name: '定位提问 跳转目标', exact: true }).click();
    } else {
      await page.getByRole('button', { name: '对话更多操作', exact: true }).click();
      await page.getByRole('menuitem', { name: '查找当前对话', exact: true }).click();
      const search = page.getByRole('searchbox', { name: '搜索对话内容' });
      await search.fill('跳转目标');
      await search.press('Enter');
    }
    const hit = page.locator('[data-history-row="destination"].reading-hit');
    const back = page.getByRole('button', { name: '回到刚才' });
    const pending = page.getByText('正文仍在加载，请稍后重试。', { exact: true });
    await hit.waitFor();
    await back.click();
    await pending.waitFor();
    assert.ok(await offset() < -100, '详情失败时保留当前命中位置');
    const target = ['/api/threads/' + thread.id + '/item', 'original', version];
    assert.deepEqual(reads, [target], '返回原行不能隐式重试');
    await retry.scrollIntoViewIfNeeded();
    await retry.focus();
    const retryOffset = await offset();
    await Promise.all([page.waitForRequest(/\/item\?/), page.keyboard.press('Enter')]);
    await retry.waitFor({ state: 'detached' });
    assert.ok(await original.evaluate(row => row === document.activeElement && row.matches(':focus-visible')
      && getComputedStyle(row).outlineStyle !== 'none'), '重试按钮撤下时本条回复保留可见的键盘焦点');
    assert.ok(Math.abs(await offset() - retryOffset) <= 2, '重试不移动正在阅读的回复');
    await back.click();
    assert.ok(await back.isVisible() && await pending.isVisible(), '同版重试在途不能消耗返回记录');
    // 同一轮上方的内容变高，回到旧 scrollTop 或只还原整轮都应被识别。
    stream.write('event: update\ndata: ' + JSON.stringify({ connection: 'live', updates: [
      { turnId: 'reading-turn', item: { ...items[2], text: '前文补齐。\n\n'.repeat(4) + '前文已更新' } },
    ] }) + '\n\n');
    await page.locator('#md-reading-2').getByText('前文已更新', { exact: true }).waitFor();
    assert.ok(await withinTurn() > start + 2);
    release.resolve();
    await original.getByText('重试正文到齐', { exact: true }).waitFor();
    await hit.scrollIntoViewIfNeeded();
    assert.ok(await offset() < -100, '再次返回前仍在原行下方');
    await back.click();
    await back.waitFor({ state: 'detached' });
    await pending.waitFor({ state: 'hidden' });
    await hit.waitFor({ state: 'detached' });
    const after = await offset();
    assert.ok(Math.abs(after - before) <= 2, '详情重试成功后按原行偏移返回');
    assert.deepEqual(reads, [target, target]);
    results.push({ feature: 'return-after-detail-retry', viewport, desktop, before, after, reads: reads.length, passed: true });
    await checkLatestFocus(page);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const list = document.querySelector('.conversation-scroll');
      return list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
    });
    assert.equal(await page.locator('button[aria-label="回到最新消息"]:not([inert])').count(), 0);
    results.push({ feature: 'latest-button-focus', viewport, desktop, passed: true });
    await context.close();
    await checkReplyBeforeDetail(viewport, desktop, false);
    await checkReplyBeforeDetail(viewport, desktop, true);
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(error.message));
    const full = '# 大正文\n\n' + '完整正文。'.repeat(70000) + '\n\n全文边界🙂';
    const version = 'text:fixture-v1';
    let detailReply, detailReads = 0;
    itemResponder = (url, _, json) => { detailReads++; assert.equal(url.searchParams.get('version'), version); detailReply = json; };
    const deferred = { id: 'large-reply', type: 'agentMessage', text: '# 大正文\n\n预览内容', detailsAvailable: true, detailVersion: version,
      deferredText: { version, length: full.length, tail: '' } };
    turns = [{ id: 'large-turn', status: 'inProgress', items: [deferred] }];
    await page.goto(origin + '/?thread=' + thread.id);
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
    { surface: 'desktop', width: 800, height: 600, dark: true, reduce: true, lateUsageFailure: true, directTab: true },
    { surface: 'desktop', width: 390, height: 640 },
    { surface: 'web', width: 960, height: 900 },
    { surface: 'web', width: 1280, height: 900 },
    { surface: 'workspace', width: 1280, height: 900 },
    { surface: 'mobile', width: 402, height: 874, checkReading: true },
    { surface: 'mobile', width: 402, height: 874, dark: true, directTab: true },
    { surface: 'mobile', width: 874, height: 402, reduce: true },
  ]) {
    const { surface, width, height, dark, reduce } = specimen;
    const desktop = surface === 'desktop';
    const mobile = surface === 'mobile';
    const workspace = surface === 'workspace' || (surface === 'web' && width >= 1000);
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: reduce ? 'reduce' : 'no-preference',
      colorScheme: dark ? 'dark' : 'light', serviceWorkers: 'block', isMobile: mobile, hasTouch: mobile });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.install();
    const fixture = { calls: [], readAt: 0, fail: false, revision: 0, status: 'ready', empty: false };
    const longTitle = '用量示例对话 /fixture/' + 'x'.repeat(240) + '/标题末尾';
    const metrics = { totalTokens: 1234567, inputTokens: 1000000, outputTokens: 234567, cachedInputTokens: 50000, cacheWriteInputTokens: null, reasoningOutputTokens: 12000 };
    function readUsage(args) {
      fixture.readAt = performance.now();
      fixture.calls.push(args);
      if (fixture.pendingRead) return fixture.pendingRead.promise.then(refreshing => ({ ...usageResult(args), refreshing }));
      return usageResult(args);
    }
    async function waitForUsageCall(count) {
      for (let attempt = 0; fixture.calls.length < count && attempt < 100; attempt++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.ok(fixture.calls.length >= count, '用量请求未在预期时间内发出：' + count);
    }
    function usageResult(args) {
      if (fixture.fail) { fixture.fail = false; throw Error('合成读取失败，请重试。'); }
      const zero = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
      const active = fixture.empty ? zero : metrics;
      const item = { threadId: args.cursor ? 'second' : 'sample', title: args.search || longTitle, metrics: active };
      const coverage = { discoveredSources: 2, processedSources: fixture.status === 'indexing' ? 1 : 2, missingSources: fixture.status === 'partial' ? 1 : 0, unreadableSources: 0, unassignedEvents: 0 };
      const base = { status: fixture.status, generatedAt: `2026-12-05T00:00:0${fixture.revision}Z`, refreshing: false,
        period: args.period, periodEnd: '2026-12-05', date: args.date || null, timeZone: args.timeZone, coverage };
      if (args.threads) {
        if (fixture.ranking) return fixture.ranking(base, args.cursor);
        if (fixture.status === 'indexing') return { ...base, refreshing: true, items: [], nextCursor: null };
        if (fixture.empty || args.cursor === 'page-3') return { ...base, items: [], nextCursor: null };
        return { ...base, items: [item], nextCursor: args.cursor ? 'page-3' : 'page-2' };
      }
      return { ...base, dataState: fixture.empty ? 'empty' : 'available',
        scope: args.threadId ? { kind: 'thread', threadId: args.threadId, title: args.threadId === thread.id ? thread.title : item.title } : { kind: 'local' },
        lifetime: active, today: active, selected: active,
        daily: fixture.empty ? [] : Array.from({ length: args.period === '30d' ? 30 : 7 }, (_, i) => {
          const date = new Date(Date.UTC(2026, 11, 5 - i)).toISOString().slice(0, 10);
          return { date, metrics: date === '2026-12-04' ? active : zero };
        }).filter(day => day.date !== fixture.missingDay),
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
          const result = await window.readFixtureUsage(args);
          if (window.holdUsage) {
            window.holdUsage = false;
            await new Promise((resolve, reject) => {
              window.finishUsage = failed => failed ? reject(Error('关闭前的用量请求失败')) : resolve();
            });
          }
          return result;
        } };
      });
    } else {
      await page.route(/\/api\/(?:usage(?:\/threads)?|threads\/[^/]+\/usage)(?:\?|$)/, async route => {
        const url = new URL(route.request().url());
        const args = Object.fromEntries(url.searchParams);
        args.threads = url.pathname === '/api/usage/threads';
        if (url.pathname.startsWith('/api/threads/')) args.threadId = url.pathname.split('/')[3];
        try { await route.fulfill({ json: await readUsage(args) }); }
        catch (error) { await route.fulfill({ status: 503, json: { message: error.message } }); }
      });
    }
    if (surface === 'workspace') await context.addInitScript(() => { window.isTauri = true; });
    const entry = workspace ? '/?thread=' + thread.id : '/';
    await page.goto(origin + (desktop ? '/desktop/' : entry));
    const pane = page.locator('.usage-pane');
    // 宽屏上的移动视图居中显示，横向翻页结束时用量页应贴齐应用容器。
    const waitForUsageAlignment = () => page.waitForFunction(() => {
      const usage = document.querySelector('.usage-pane');
      const shell = usage.closest('.app-shell');
      return !usage.inert && Math.abs(usage.getBoundingClientRect().left - shell.getBoundingClientRect().left) <= 2;
    });
    const usageButton = page.getByRole('button', { name: desktop ? '本机用量' : 'Codex Token 用量', exact: true });
    const chatRow = page.locator('.navigation-pane .browser-thread').filter({ hasText: thread.title });
    const threadUsage = page.getByRole('menuitem', { name: /Token 用量/ });
    const backToChat = pane.getByRole('button', { name: '返回原对话', exact: true });
    const backToList = pane.getByRole('button', { name: '返回用量对话列表', exact: true });
    const scope = pane.locator('.usage-scope');
    const sample = pane.locator('button[data-usage-thread="sample"]');
    const checkLongTitle = async () => {
      const layout = await sample.evaluate(button => {
        const title = button.querySelector('strong');
        const text = title.getBoundingClientRect();
        const amount = button.querySelector('.usage-thread-value').getBoundingClientRect();
        const arrow = button.querySelector('svg').getBoundingClientRect();
        return {
          narrow: button.closest('.usage-pane').clientWidth <= 620,
          lines: text.height / parseFloat(getComputedStyle(title).lineHeight),
          fits: text.width > 0 && text.right <= amount.left && amount.width > 0 && amount.right <= arrow.left
            && arrow.width > 0 && arrow.right <= button.getBoundingClientRect().right + 1,
        };
      });
      assert.ok(layout.fits, '长标题不能挤走用量或详情箭头');
      assert.equal(Math.round(layout.lines), layout.narrow ? 2 : 1, '标题行数取决于用量面板的实际宽度');
    };
    const refresh = pane.getByRole('button', { name: '刷新用量', exact: true });
    const refreshReadySelector = '.usage-pane button[aria-label="刷新用量"]:enabled:not([aria-disabled="true"])';
    const refreshReady = page.locator(refreshReadySelector);
    if (workspace) {
      await page.setViewportSize({ width: 1180, height });
      await page.locator('.desktop-workspace.show-chat').waitFor();
      await chatRow.waitFor();
      await page.getByRole('textbox', { name: '消息内容', exact: true }).fill('从用量返回时保留的草稿');
      await threadUsage.click();
      await pane.locator('.usage-total-focus').waitFor();
      assert.ok((await scope.innerText()).includes(thread.title));
      const directViewAll = pane.getByRole('button', { name: '查看全部对话用量', exact: true });
      const directThreadsTab = pane.getByRole('button', { name: '对话明细', exact: true });
      const beforeDirectList = fixture.calls.length;
      await directViewAll.focus();
      await page.keyboard.down('Enter');
      await directThreadsTab.waitFor();
      await waitForUsageCall(beforeDirectList + 1);
      assert.ok(await directThreadsTab.evaluate(button => button === document.activeElement
        && button.getAttribute('aria-current') === 'page'),
        '聊天直达用量后键盘查看全部将焦点移到当前的对话明细页签');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(fixture.calls.length, beforeDirectList + 1,
        '持续按 Enter 查看全部对话用量只读取一次明细首页');
      await pane.getByRole('button', { name: /用量示例对话/ }).click();
      await pane.locator('.usage-total-focus').waitFor();
      assert.ok((await scope.innerText()).includes('用量示例对话'));
      await backToList.waitFor();
      // 直接选择侧栏聊天，绕过用量详情的内部返回。
      await chatRow.click();
      await page.locator('.desktop-workspace.show-chat').waitFor();
      assert.ok(await chatRow.evaluate(el => el === document.activeElement), '直接选聊天时用量入口不抢焦点');
      assert.equal(await page.getByRole('textbox', { name: '消息内容', exact: true }).innerText(),
        '从用量返回时保留的草稿', '从用量列表经侧栏回到 T1 时保留原聊天草稿');
      await threadUsage.click();
      await refreshReady.waitFor();
      await pane.locator('.usage-total-focus').waitFor();
      assert.deepEqual(fixture.calls.map(call => call.threads ? 'list' : call.threadId),
        [thread.id, 'list', 'sample', thread.id], '从聊天重新直达只读当前对话，不重放其他详情');
      assert.ok((await scope.innerText()).includes(thread.title));
      await backToChat.click();
      await page.locator('.desktop-workspace.show-chat').waitFor();
      assert.ok(await page.getByRole('button', { name: '收起对话面板' }).evaluate(el => el === document.activeElement),
        '宽屏单聊用量返回后聚焦对话面板按钮');
      await page.setViewportSize({ width, height });

      async function checkLateSidebarUsage(failed) {
        const lateContext = await browser.newContext({ viewport: { width: 1180, height }, reducedMotion: 'reduce', serviceWorkers: 'block' });
        const latePage = await lateContext.newPage();
        latePage.on('pageerror', error => errors.push(error.message));
        const calls = [];
        const t1Metrics = { totalTokens: 1111111, inputTokens: 700000, outputTokens: 411111, cachedInputTokens: 10000, cacheWriteInputTokens: null, reasoningOutputTokens: 11000 };
        const t2Metrics = { totalTokens: 2222222, inputTokens: 1400000, outputTokens: 822222, cachedInputTokens: 20000, cacheWriteInputTokens: null, reasoningOutputTokens: 22000 };
        const t2Title = '迟到 T2 用量标题';
        let pending;
        let handled;
        const result = args => {
          const active = args.threadId === 'sample' ? t2Metrics : t1Metrics;
          const title = args.threadId === 'sample' ? t2Title : thread.title;
          const base = { status: 'ready', generatedAt: '2026-12-05T00:00:00Z', refreshing: false,
            period: args.period, periodEnd: '2026-12-05', date: args.date || null, timeZone: args.timeZone,
            coverage: { discoveredSources: 1, processedSources: 1, missingSources: 0, unreadableSources: 0, unassignedEvents: 0 } };
          if (args.threads) return { ...base, items: [{ threadId: 'sample', title: t2Title, metrics: t2Metrics }], nextCursor: null };
          return { ...base, dataState: 'available',
            scope: args.threadId ? { kind: 'thread', threadId: args.threadId, title } : { kind: 'local' },
            lifetime: active, today: active, selected: active,
            daily: [{ date: '2026-12-04', metrics: active }],
            models: [{ model: title, metrics: active }], topThreads: [{ threadId: args.threadId || 'sample', title, metrics: active }] };
        };
        const readLateUsage = async args => {
          calls.push(args);
          const gate = args.threadId === 'sample' ? pending : undefined;
          if (gate) {
            pending = undefined;
            await gate.promise;
            if (gate.failed) throw Error('迟到 T2 用量读取失败');
          }
          return result(args);
        };
        await latePage.route(/\/api\/(?:usage(?:\/threads)?|threads\/[^/]+\/usage)(?:\?|$)/, async route => {
          const url = new URL(route.request().url());
          const args = Object.fromEntries(url.searchParams);
          args.threads = url.pathname === '/api/usage/threads';
          if (url.pathname.startsWith('/api/threads/')) args.threadId = url.pathname.split('/')[3];
          try {
            await route.fulfill({ json: await readLateUsage(args) });
          } catch (error) {
            try { await route.fulfill({ status: 503, json: { message: error.message } }); } catch { /* 已由切聊中止时仍需让迟到分支收束。 */ }
          } finally {
            handled?.resolve();
          }
        });
        try {
          await latePage.goto(origin + entry);
          await latePage.locator('.desktop-workspace.show-chat').waitFor();
          const composer = latePage.getByRole('textbox', { name: '消息内容', exact: true });
          const lateChatRow = latePage.locator('.navigation-pane .browser-thread').filter({ hasText: thread.title });
          const lateThreadUsage = latePage.getByRole('menuitem', { name: /Token 用量/ });
          const latePane = latePage.locator('.usage-pane');
          const lateScope = latePane.locator('.usage-scope');
          await lateChatRow.waitFor();
          await composer.fill('侧栏切聊时保留的 T1 草稿');
          await lateThreadUsage.click();
          await latePane.locator('.usage-total-focus dd').getByText('1.11M', { exact: true }).waitFor();
          assert.ok((await lateScope.innerText()).includes(thread.title), '迟到分支先展示 T1 标题');
          const viewAll = latePane.getByRole('button', { name: '查看全部对话用量', exact: true });
          await viewAll.click();
          const t2Row = latePane.locator('button[data-usage-thread="sample"]');
          await t2Row.getByText(t2Title, { exact: true }).waitFor();
          const beforeT2 = calls.length;
          const gate = Promise.withResolvers();
          gate.failed = failed;
          pending = gate;
          handled = Promise.withResolvers();
          await t2Row.click();
          for (let attempt = 0; calls.length < beforeT2 + 1 && attempt < 100; attempt++) await new Promise(resolve => setImmediate(resolve));
          assert.equal(calls.length, beforeT2 + 1, 'T2 详情请求已发出并保持挂起');
          await latePane.getByText('正在读取用量…', { exact: true }).waitFor();
          await lateChatRow.click();
          await latePane.waitFor({ state: 'hidden' });
          await latePage.locator('.desktop-workspace.show-chat').waitFor();
          assert.ok(await lateChatRow.evaluate(el => el === document.activeElement), '侧栏切回 T1 后焦点仍在原聊天行');
          assert.equal(await composer.innerText(), '侧栏切聊时保留的 T1 草稿', '侧栏切回 T1 不改写原稿');
          await lateThreadUsage.click();
          await latePane.locator('.usage-total-focus dd').getByText('1.11M', { exact: true }).waitFor();
          const t1Period = latePane.getByLabel('用量时间范围');
          await t1Period.focus();
          assert.ok(await t1Period.evaluate(el => el === document.activeElement), '重开 T1 用量后焦点落在当前控件');
          assert.deepEqual(calls.map(call => call.threads ? 'list' : call.threadId),
            [thread.id, 'list', 'sample', thread.id], '迟到 T2 不重复读取或改写 T1 请求归属');
          gate.resolve();
          await handled.promise;
          await nextFrame(latePage);
          assert.deepEqual(calls.map(call => call.threads ? 'list' : call.threadId),
            [thread.id, 'list', 'sample', thread.id], '放行迟到回包后请求次数仍保持隔离');
          assert.ok(await t1Period.evaluate(el => el === document.activeElement), '迟到回包不抢走 T1 当前焦点');
          assert.ok((await lateScope.innerText()).includes(thread.title), '迟到回包后仍显示 T1 标题');
          assert.equal(await latePane.locator('.usage-total-focus dd').getByText('1.11M', { exact: true }).count(), 1,
            '迟到回包后仍显示 T1 用量内容');
          assert.doesNotMatch(await latePane.innerText(), /迟到 T2 用量标题|2\.22M|迟到 T2 用量读取失败/, '迟到 T2 成功或失败都不能污染 T1 内容或错误');
          assert.equal(await latePane.getByRole('alert').count(), 0, '迟到 T2 失败不能留下旧错误');
          await latePane.getByRole('button', { name: '返回原对话', exact: true }).click();
          await latePane.waitFor({ state: 'hidden' });
          assert.equal(await composer.innerText(), '侧栏切聊时保留的 T1 草稿', '迟到回包后返回聊天仍保留原稿');
          results.push({ feature: 'workspace-late-usage-isolation', failed, calls: calls.length, passed: true });
        } finally {
          await lateContext.close();
        }
      }
      await checkLateSidebarUsage(false);
      await checkLateSidebarUsage(true);
    }
    const openDesktopPanel = action => page.evaluate(action => window.dispatchEvent(
      new CustomEvent('codex-desktop-navigation', { detail: { source: 'workspace-local', action } })), action);
    if (desktop) {
      await page.waitForFunction(() => window.__TAURI_INTERNALS__ && document.querySelector('#management')?.hidden);
      await openDesktopPanel('settings');
    }
    await usageButton.click();
    await pane.locator('.usage-total-focus dd').getByText('1.23M', { exact: true }).waitFor();
    if (workspace) {
      const beforeRepeat = fixture.calls.length;
      await usageButton.click();
      await pane.getByRole('button', { name: '返回原对话', exact: true }).waitFor();
      assert.equal(fixture.calls.length, beforeRepeat, '重复点侧栏用量保留返回页，不重查');
    }
    await pane.getByLabel('模型用量').getByText('示例模型').waitFor();
    // 导航结束后再记录画面，避免把上一页的滑动过程当作用量截图。
    await page.waitForFunction(() => {
      const box = document.querySelector('.usage-pane')?.getBoundingClientRect();
      return box && box.left >= -1 && box.right <= innerWidth + 1;
    });
    await page.screenshot({ path: path.join(output, `${surface}-usage-${width}${mobile && dark ? '-dark' : ''}.png`) });
    assert.equal(await pane.evaluate(el => el.scrollWidth > el.clientWidth + 1), false, '用量不能撑出容器');
    assert.ok(await pane.locator('.usage-scroll').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1), '滚动容器不能超出窗口底部');
    if (dark) assert.equal(await pane.evaluate(el => getComputedStyle(el).getPropertyValue('--usage-input').trim()), '#b0d3c8');
    assert.equal(await pane.locator('.usage-scroll').evaluate(el => el.scrollWidth > el.clientWidth + 1), false, '只允许图表局部横向滚动');
    await checkLongTitle();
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
    const fullOverview = fixture.calls.at(-1);
    assert.ok(fullOverview.period === '30d' && !fullOverview.date && !fullOverview.threads);
    const chart = pane.locator('.usage-chart-scroll');
    const threadsTab = pane.getByRole('button', { name: '对话明细', exact: true });
    await threadsTab.focus();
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
    await page.keyboard.press('ArrowLeft');
    const removedDay = pane.getByRole('button', { name: /2026-12-03，/ });
    assert.ok(await removedDay.evaluate(el => el === document.activeElement));
    const beforeChartRefresh = fixture.calls.length;
    fixture.missingDay = '2026-12-03';
    await page.clock.fastForward(10_000);
    await removedDay.waitFor({ state: 'detached' });
    const selectedDay = pane.getByRole('button', { name: /2026-12-04，/ });
    assert.ok(await selectedDay.evaluate(el => el === document.activeElement && el.tabIndex === 0),
      '轮询移除焦点图柱后，键盘回到仍存在的已选日期');
    assert.equal(await bars.evaluateAll(items => items.filter(item => item.tabIndex === 0).length), 1);
    assert.equal(fixture.calls.length, beforeChartRefresh + 1, '图柱回焦不重复查询');
    fixture.missingDay = undefined;
    await page.keyboard.press('Tab');
    const clearDate = pane.getByRole('button', { name: '查看整段时间', exact: true });
    assert.ok(await clearDate.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Shift+Tab');
    assert.ok(await selectedDay.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await clearDate.evaluate(el => el === document.activeElement), '空格应激活清除按钮');
    const beforeSpaceClear = fixture.calls.length;
    await page.keyboard.press('Space');
    await pane.getByText('点选日期，查看当天的模型与对话', { exact: true }).waitFor();
    assert.deepEqual(fixture.calls.slice(beforeSpaceClear), [fullOverview], '空格清除日期只读取一次整段概览');
    assert.ok(await selectedDay.evaluate(el => el === document.activeElement && el.tabIndex === 0 && el.matches(':focus-visible')),
      '空格清除日期后焦点回到原图柱');
    const beforeHeldDay = fixture.calls.length;
    await page.keyboard.down('Enter');
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.equal(fixture.calls.length, beforeHeldDay + 1, '选中日期的长按只读取一次');
    assert.ok(await selectedDay.evaluate(el => el === document.activeElement && el.getAttribute('aria-pressed') === 'true'));
    await page.keyboard.press('Enter');
    await pane.getByText('点选日期，查看当天的模型与对话', { exact: true }).waitFor();
    await page.keyboard.press('Space');
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    await clearDate.focus();
    const beforeHeldOverviewClear = fixture.calls.length;
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await pane.getByText('点选日期，查看当天的模型与对话', { exact: true }).waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await refreshReady.waitFor();
    assert.deepEqual(fixture.calls.slice(beforeHeldOverviewClear), [fullOverview], '长按 Enter 跨过回包只读取一次整段概览');
    assert.ok(await selectedDay.evaluate(el => el === document.activeElement && el.tabIndex === 0
      && el.matches(':focus-visible') && el.getAttribute('aria-pressed') === 'false'),
      '按住 Enter 清除日期后焦点回到当前图柱');
    assert.equal(await bars.evaluateAll(items => items.filter(item => item.tabIndex === 0).length), 1);
    await page.keyboard.press('Enter');
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    await refreshReady.waitFor();
    const retryUsage = pane.getByRole('alert').getByRole('button', { name: '重试', exact: true });
    const loadMore = pane.getByRole('button', { name: '加载更多对话', exact: true });
    const retryMore = pane.getByRole('button', { name: '重试加载更多对话', exact: true });
    async function checkPollingFocus(button, interval, expected, refreshing = false, focusedAfter = button) {
      const holdEnter = button === loadMore || button === retryMore;
      const before = fixture.calls.length;
      fixture.pendingRead = Promise.withResolvers();
      await button.focus();
      await page.clock.fastForward(interval);
      await pane.locator('.usage-header button[aria-disabled="true"]').waitFor();
      assert.ok(await button.evaluate(el => el === document.activeElement && !el.disabled && el.getAttribute('aria-disabled') === 'true'),
        '自动核对时保留按钮名称和焦点，标记暂不可用');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      await button.evaluate(el => el.click());
      if (holdEnter) await page.keyboard.down('Enter');
      fixture.pendingRead.resolve(refreshing);
      await refreshReady.waitFor();
      delete fixture.pendingRead;
      assert.deepEqual(fixture.calls.slice(before), [expected], '核对期间点击和按键都不能抢占请求或续页');
      if (holdEnter) {
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.equal(fixture.calls.length, before + 1, '按住 Enter 跨过首页核对不能自动续页或重试');
      }
      assert.ok(await focusedAfter.isEnabled() && await focusedAfter.evaluate(el => el === document.activeElement), '核对后焦点停在可操作的入口');
    }
    // 停住页面时钟，逐次检查概览和首次整理的轮询。
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
    const overviewRequest = fixture.calls.at(-1);
    fixture.fail = true;
    await checkPollingFocus(refresh, 10_000, overviewRequest);
    fixture.fail = true;
    await checkPollingFocus(retryUsage, 10_000, overviewRequest);
    const beforeRetry = fixture.calls.length;
    fixture.fail = true;
    await page.keyboard.down('Enter');
    await refreshReady.waitFor();
    assert.ok(await retryUsage.evaluate(el => el === document.activeElement), '手动重试失败后焦点仍在重试按钮');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.deepEqual(fixture.calls.slice(beforeRetry), [overviewRequest], '按住 Enter 不会连续重试失败的概览读取');
    await checkPollingFocus(retryUsage, 10_000, overviewRequest, false, refresh);
    assert.equal(await retryUsage.count(), 0);
    const scroll = pane.locator('.usage-scroll');
    async function openUsageWithEnter(backButton, before) {
      fixture.pendingRead = Promise.withResolvers();
      await page.keyboard.down('Enter');
      await backButton.waitFor();
      await waitForUsageCall(before + 1);
      assert.ok(await refresh.isDisabled() && await backButton.evaluate(button => button === document.activeElement),
        '单聊首读期间焦点已在对应的顶栏返回键');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await backButton.isVisible() && await backButton.evaluate(button => button === document.activeElement),
        '按住 Enter 进入单聊不会立即返回');
      const period = pane.getByLabel('用量时间范围');
      await page.keyboard.press('Tab');
      assert.ok(await period.evaluate(el => el === document.activeElement), '从返回键按 Tab 到时间范围');
      fixture.pendingRead.resolve(false);
      await pane.locator('.usage-total-focus').waitFor();
      delete fixture.pendingRead;
      assert.ok(await period.evaluate(el => el === document.activeElement), '单聊回包不抢回主动移开的焦点');
      await page.keyboard.press('Shift+Tab');
      assert.ok(await backButton.evaluate(button => button === document.activeElement), '按 Shift+Tab 回到对应的返回键');
    }
    // 六组从排行进入，两组保留第二页再次打开。每组都从第二页按住 Enter 进入一次。
    if (!specimen.directTab) {
      const backToOverview = pane.getByRole('button', { name: '返回用量概览', exact: true });
      await sample.focus();
      const rankingPosition = await scroll.evaluate(el => el.scrollTop);
      const beforeRankingDetail = fixture.calls.length;
      await openUsageWithEnter(backToOverview, beforeRankingDetail);
      await page.keyboard.press('Enter');
      await sample.waitFor();
      assert.ok(await sample.evaluate(el => el === document.activeElement), '松开再按 Enter 返回排行原行');
      assert.ok(Math.abs(await scroll.evaluate(el => el.scrollTop) - rankingPosition) <= 1, '返回排行保持原滚动位置');
      assert.deepEqual(fixture.calls.slice(beforeRankingDetail).map(call => call.threadId), ['sample'], '排行进入只读一次单聊，返回不重读概览');
    }
    const viewAll = pane.getByRole('button', { name: '查看全部', exact: true });
    const beforeList = fixture.calls.length;
    fixture.status = 'indexing';
    if (specimen.directTab) await threadsTab.click();
    else {
      await viewAll.focus();
      await page.keyboard.down('Enter');
    }
    const progress = pane.getByRole('progressbar', { name: '用量记录整理进度' });
    await progress.waitFor();
    if (!specimen.directTab) {
      assert.ok(await threadsTab.evaluate(button => button === document.activeElement && button.getAttribute('aria-current') === 'page'),
        '键盘查看全部后焦点转到当前的对话明细页签');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(fixture.calls.length, beforeList + 1, '按住 Enter 查看全部只读取一次明细首页');
    }
    assert.equal(await progress.evaluate(bar => bar.position), 0.5);
    assert.equal(await pane.getByText('这段时间暂无对话用量。', { exact: true }).count(), 0);
    assert.equal(await loadMore.count(), 0);
    await refresh.focus();
    fixture.fail = true;
    await page.clock.fastForward(1_000);
    await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
    assert.ok(await refresh.isEnabled() && await refresh.evaluate(el => el === document.activeElement), '自动读取失败后仍可原位刷新');
    assert.ok(await progress.isVisible(), '整理期间自动重读失败仍显示已有进度');
    assert.equal(await loadMore.count(), 0);
    fixture.status = 'ready';
    fixture.pendingRead = Promise.withResolvers();
    await retryUsage.focus();
    await page.clock.fastForward(1_000);
    await pane.locator('.usage-header button[aria-disabled="true"]').waitFor();
    assert.ok(await retryUsage.evaluate(el => el === document.activeElement && el.getAttribute('aria-disabled') === 'true'));
    const search = pane.getByLabel('搜索用量对话');
    await search.focus();
    fixture.pendingRead.resolve(false);
    await sample.waitFor();
    delete fixture.pendingRead;
    assert.ok(await search.evaluate(el => el === document.activeElement), '核对成功后不抢回已移到搜索框的焦点');
    assert.equal(await progress.count(), 0);
    assert.equal(await pane.getByRole('alert').count(), 0);
    assert.ok(await loadMore.isEnabled(), '首个快照返回后可以续页');
    const firstList = fixture.calls[beforeList];
    assert.ok(firstList.threads && !firstList.cursor && firstList.period === '30d' && firstList.date === '2026-12-04');
    assert.deepEqual(fixture.calls.slice(beforeList), [firstList, firstList, firstList], '整理、自动读取失败和恢复只读取同一天的首页');
    results.push({ feature: 'usage-list-polling', specimen, passed: true,
      entry: specimen.directTab ? 'tab' : 'ranking-enter', reads: fixture.calls.length - beforeList });
    if (specimen.directTab) {
      const beforeReturn = fixture.calls.length;
      await pane.getByRole('button', { name: '概览', exact: true }).click();
      await refreshReady.waitFor();
      if (mobile) await viewAll.tap();
      else await viewAll.click();
      await refreshReady.waitFor();
      assert.ok(await threadsTab.evaluate(button => button !== document.activeElement && button.getAttribute('aria-current') === 'page'),
        '点按排行查看全部后选中对话明细页签，不主动移焦到页签');
      assert.deepEqual(fixture.calls.slice(beforeReturn), [overviewRequest, firstList], '返回概览再点按查看全部只各读一次，保留原选日');
      results.push({ feature: 'usage-ranking-pointer', specimen, passed: true, entry: mobile ? 'tap' : 'click' });
    }
    await clearDate.focus();
    const beforeHeldListClear = fixture.calls.length;
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await clearDate.waitFor({ state: 'detached' });
    await refreshReady.waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await refreshReady.waitFor();
    assert.equal(fixture.calls.length, beforeHeldListClear + 1, '按住 Enter 清除日期只读取一次明细');
    const clearedList = fixture.calls.at(-1);
    assert.ok(clearedList.threads && clearedList.period === firstList.period && !clearedList.date
      && !clearedList.cursor && !clearedList.search, '明细清除日期不重放旧选日或分页查询');
    assert.ok(await threadsTab.evaluate(button => button === document.activeElement && button.matches(':focus-visible')
      && button.getAttribute('aria-current') === 'page'),
      '明细清除日期后焦点回到对话明细页签');
    await pane.getByRole('button', { name: '概览', exact: true }).click();
    await pane.getByText('点选日期，查看当天的模型与对话', { exact: true }).waitFor();
    await selectedDay.click();
    await pane.getByText('12/4 已选中', { exact: true }).waitFor();
    await refreshReady.waitFor();
    await threadsTab.click();
    await refreshReady.waitFor();
    await sample.waitFor();
    assert.deepEqual(fixture.calls.slice(beforeHeldListClear), [clearedList, fullOverview, overviewRequest, firstList],
      '清除明细、回到整段概览、选回原日和恢复原日明细各读取一次');
    await page.clock.resume();
    await checkLongTitle();
    await sample.click();
    await pane.locator('.usage-total-focus').waitFor();
    assert.ok((await scope.innerText()).includes(longTitle), '单聊用量展示完整标题');
    assert.ok(await scope.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
      '详情标题换行后不截断末尾');
    await backToList.evaluate(button => {
      button.focus();
      button.click();
      button.closest('.usage-header').querySelector('select').focus();
    });
    await search.waitFor();
    assert.ok(await pane.getByLabel('用量时间范围').evaluate(el => el === document.activeElement), '返回时保留主动移开的焦点');
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
    await checkPollingFocus(loadMore, 10_000, firstList, true);
    const beforePaging = fixture.calls.length;
    fixture.fail = true;
    await page.keyboard.press('Enter');
    await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
    await search.fill(' 　');
    await page.clock.runFor(300);
    assert.equal(fixture.calls.length, beforePaging + 1, '只输入空白不能重查首页或自动重试');
    assert.equal(await pane.locator('.usage-thread-list li').count(), 1);
    await checkPollingFocus(retryMore, 1_000, firstList);
    fixture.pendingRead = Promise.withResolvers();
    await page.keyboard.press('Enter');
    await pane.locator('.usage-more:disabled').filter({ hasText: '正在读取…' }).waitFor();
    fixture.pendingRead.resolve(false);
    await page.clock.resume();
    await page.waitForFunction(() => document.querySelectorAll('.usage-thread-list li').length === 2);
    delete fixture.pendingRead;
    await search.fill('');
    await page.clock.runFor(300);
    const paging = fixture.calls.slice(beforePaging);
    const secondPage = { ...firstList, cursor: 'page-2' };
    assert.deepEqual(paging, [secondPage, firstList, secondPage], '翻页失败后仅自动核对首页，重试只读原游标，清空空白不重读首页');
    assert.ok(paging.every(call => call.threads && !call.search && call.period === '30d' && call.date === '2026-12-04'));
    assert.equal(await pane.locator('.usage-thread-list li').count(), 2);
    assert.ok(await loadMore.isEnabled(), '当前快照的第二页仍可续读');
    assert.equal(await pane.getByRole('alert').count(), 0);
    const second = pane.locator('button[data-usage-thread="second"]');
    await second.scrollIntoViewIfNeeded();
    await second.focus();
    const listPosition = await scroll.evaluate(el => el.scrollTop);
    const beforeDetail = fixture.calls.length;
    await openUsageWithEnter(backToList, beforeDetail);
    await page.keyboard.down('Enter');
    await second.waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.ok(await second.evaluate(el => el === document.activeElement), '同名对话返回后按 ID 聚焦第二页原行');
    assert.ok(Math.abs(await scroll.evaluate(el => el.scrollTop) - listPosition) <= 1, '返回原行保持列表位置');
    assert.deepEqual(fixture.calls.slice(beforeDetail).map(call => call.threadId), ['second'], '同一快照返回不重查列表');
    if (specimen.directTab) {
      await second.press('Enter');
      await pane.locator('.usage-total-focus').waitFor();
      await backToList.click();
      assert.ok(await second.evaluate(el => el === document.activeElement), '松开后再次按 Enter 仍可打开并返回原行');
      assert.deepEqual(fixture.calls.slice(beforeDetail).map(call => call.threadId), ['second', 'second'], '第二次进入只读同一行一次');
    }
    if (workspace) await search.fill('　 ');
    await checkPollingFocus(refresh, 10_000, firstList);
    const beforeFailure = fixture.calls.length;
    fixture.fail = true;
    await page.keyboard.press('Enter');
    const refreshFailure = pane.getByRole('alert').getByText(/合成读取失败.*已保留上次结果/);
    await refreshFailure.waitFor();
    assert.equal(fixture.calls.length - beforeFailure, 1, '首次手动刷新只读一次');
    assert.ok(await second.isVisible(), '手动刷新失败后保留第二页');
    const beforeReopen = fixture.calls.length;
    const shortReturn = (surface === 'web' && !workspace) || (mobile && width === 874);
    let safeArea;
    let catalogTop;
    if (shortReturn) {
      if (mobile) safeArea = await page.addStyleTag({ content: ':root { --safe-bottom: 21px; }' });
      await page.setViewportSize({ width: mobile ? width : 932, height: 240 });
      await page.waitForFunction(() => {
        const button = document.querySelector('.usage-navigation-button');
        return button.getBoundingClientRect().bottom > button.closest('.navigation-content').getBoundingClientRect().bottom;
      });
      catalogTop = await page.locator('.navigation-content .browser-list').evaluate(list => list.scrollTop);
    }
    async function returnWithEnter() {
      const backFromUsage = pane.getByRole('button', { name: workspace ? '返回原对话' : '返回项目与聊天', exact: true });
      await backFromUsage.focus();
      await page.keyboard.down('Enter');
      if (workspace) {
        await page.locator('.desktop-workspace.show-chat').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('thread'), thread.id);
        assert.equal(await page.getByRole('textbox', { name: '消息内容', exact: true }).innerText(), '从用量返回时保留的草稿');
      }
      assert.ok(await usageButton.evaluate(el => el === document.activeElement), '返回时聚焦用量入口');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await pane.evaluate(el => el.inert), '按住 Enter 返回不会再次打开用量');
    }
    if (desktop) await page.locator('[data-setting="home"]').click();
    else await returnWithEnter();
    await pane.waitFor({ state: 'hidden' });
    if (shortReturn) {
      const readFooter = () => usageButton.evaluate((button, inset) => {
        const box = button.getBoundingClientRect();
        const navigation = button.closest('.navigation-content');
        const area = navigation.getBoundingClientRect();
        const list = navigation.querySelector('.browser-list');
        return {
          navigationTop: navigation.scrollTop,
          catalogTop: list.scrollTop,
          scrollable: list.scrollHeight > list.clientHeight,
          bottomGap: area.bottom - inset - box.bottom,
          visible: box.top >= area.top && box.bottom <= area.bottom - inset,
          focused: document.activeElement === button,
          hit: button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
        };
      }, mobile ? 21 : 0);
      const restored = await readFooter();
      assert.ok(restored.navigationTop > 0 && restored.bottomGap < 1 && restored.visible && restored.focused && restored.hit,
        '缩窗后键盘返回，目录外层只补足缺口，用量入口仍持焦、位于安全区内且能点中');
      assert.ok(restored.scrollable && restored.catalogTop === catalogTop, '目录外层滚动时，可滚动的聊天列表保留原阅读位置');
      await page.clock.fastForward(10_000);
      assert.equal(fixture.calls.length, beforeReopen, '首次返回后按住 Enter 和离开期间均不重读用量');

      // 目录恢复后再滚动内层，让用量打开时保存真实的非零阅读位置。
      await chatRow.evaluate(row => { row.closest('.browser-list').scrollTop = 16; });
      const beforeOpen = await readFooter();
      assert.ok(beforeOpen.navigationTop > 0 && beforeOpen.catalogTop > 0 && beforeOpen.visible && beforeOpen.focused && beforeOpen.hit,
        '重开前目录两层均已滚离顶部，用量入口完整可见、持焦且能点中');
      await page.keyboard.press('Enter');
      await refreshReady.waitFor();
      await waitForUsageAlignment();
      assert.deepEqual(fixture.calls.slice(beforeReopen), [firstList], '松开后再按 Enter 重开用量，只核对一次原筛选首页');
      await returnWithEnter();
      await pane.waitFor({ state: 'hidden' });
      assert.deepEqual(await readFooter(), beforeOpen,
        '入口已完整可见时再次返回，保留外层和内层非零位置、入口焦点与中心命中');
      await safeArea?.evaluate(element => element.remove());
      await page.setViewportSize({ width, height });
    }
    await page.clock.fastForward(10_000);
    assert.equal(fixture.calls.length, shortReturn ? beforeReopen + 1 : beforeReopen, '重复按键和离开期间不读用量');
    let pendingThreadRefresh;
    if (workspace) {
      await threadUsage.click();
      await refreshReady.waitFor();
      assert.ok((await scope.innerText()).includes(thread.title));
      assert.equal(await pane.getByRole('alert').count(), 0, '全局刷新失败不带入单聊');
      assert.deepEqual(fixture.calls.slice(beforeReopen).map(call => call.threadId), [thread.id]);
      // 直达单聊与全局列表分别保存筛选。切回列表时还会中止这个日期的刷新。
      await pane.getByRole('button', { name: /2026-12-03，/ }).click();
      await pane.getByText('12/3 已选中', { exact: true }).waitFor();
      const held = Promise.withResolvers();
      const directUsage = url => url.pathname === '/api/threads/' + thread.id + '/usage';
      await page.route(directUsage, route => held.resolve(route), { times: 1 });
      await Promise.all([page.waitForRequest(request => directUsage(new URL(request.url()))), refresh.click()]);
      pendingThreadRefresh = await held.promise;
    }
    const beforeGlobal = fixture.calls.length;
    fixture.revision++;
    if (desktop) await usageButton.click();
    else await usageButton.press('Enter');
    await pane.getByText('用量有更新，当前列表已保留。', { exact: true }).waitFor();
    assert.ok(await loadMore.isDisabled(), '发现新快照后停用旧列表的第三页游标');
    assert.ok(await refreshFailure.isVisible(), '后台核对新快照不能清除手动刷新失败');
    assert.equal(await pane.locator('.usage-thread-list li').count(), 2);
    const reopened = fixture.calls.slice(beforeGlobal);
    assert.equal(reopened.length, 1, '重开多页列表只核对一次首页');
    assert.ok(reopened[0].threads && !reopened[0].cursor && !reopened[0].search);
    assert.equal(reopened[0].period, '30d');
    assert.equal(reopened[0].date, '2026-12-04');
    if (workspace) {
      await pendingThreadRefresh.fulfill({ status: 401, json: { message: '上次单聊请求已失效' } });
      assert.equal(await pendingThreadRefresh.request().response(), null, '切回全局列表中止单聊刷新，迟到的 401 不影响当前连接');
      assert.equal(await search.inputValue(), '　 ', '从单聊切回全局列表保留搜索框原文');
      await backToChat.waitFor();
    }
    const updateList = pane.getByRole('button', { name: '刷新列表', exact: true });
    await checkPollingFocus(retryUsage, 10_000, reopened[0]);
    fixture.fail = true;
    await checkPollingFocus(updateList, 10_000, reopened[0]);
    assert.ok(await loadMore.isDisabled() && await second.isVisible(), '自动核对失败时保留多页内容，旧游标继续停用');
    const beforeUpdate = fixture.calls.length;
    fixture.fail = true;
    await page.keyboard.press('Space');
    await refreshReady.waitFor();
    assert.equal(fixture.calls.length - beforeUpdate, 1, '刷新列表失败只核对一次首页');
    assert.deepEqual(fixture.calls.at(-1), reopened[0]);
    assert.ok(await second.isVisible() && await refreshFailure.isVisible(), '更新失败后仍能阅读已载页并重试');
    assert.ok(await loadMore.isDisabled(), '刷新失败后不能重新启用旧游标');
    await retryUsage.focus();
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.usage-thread-list li').length === 1);
    await refreshReady.waitFor();
    assert.equal(await pane.getByRole('alert').count(), 0);
    assert.equal(await updateList.count(), 0);
    assert.ok(await refresh.evaluate(el => el === document.activeElement), '手动重试成功后回到刷新用量');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.ok(await refresh.evaluate(el => el === document.activeElement && !el.disabled), '按住重试键不会误触刚回焦的刷新按钮');
    assert.ok(await pane.locator('button[data-usage-thread="sample"]').isVisible(), '新快照从首页开始');
    assert.equal(fixture.calls.length - beforeUpdate, 2, '刷新和重试各读一次');
    assert.deepEqual(fixture.calls[beforeFailure], reopened[0], '核对与手动刷新使用同一筛选');
    assert.deepEqual(fixture.calls.at(-1), reopened[0], '重试不重放续页或其他对话');
    await loadMore.click();
    await second.waitFor();
    assert.deepEqual(fixture.calls.slice(beforeUpdate + 2), [{ ...reopened[0], cursor: 'page-2' }],
      '重试成功后只用新首页给出的游标续读，保留日期和范围');
    const beforeLastPage = fixture.calls.length;
    fixture.fail = true;
    await loadMore.click();
    await retryMore.waitFor();
    await second.press('Enter');
    await pane.locator('.usage-total-focus').waitFor();
    await backToList.click();
    await retryMore.waitFor();
    assert.ok(await second.evaluate(el => el === document.activeElement), '末页失败后从详情返回仍聚焦原行');
    assert.ok(await pane.getByRole('alert').getByText(/合成读取失败/).isVisible(), '返回原列表仍可看到末页失败原因');
    await retryMore.press('Enter');
    await refreshReady.waitFor();
    const lastPage = { ...reopened[0], cursor: 'page-3' };
    assert.deepEqual(fixture.calls.slice(beforeLastPage), [lastPage, fixture.calls[beforeDetail], lastPage],
      '失败后只读第二行详情，返回不重查首页，手动重试只读原末页');
    assert.equal(await pane.locator('.usage-thread-list li').count(), 2, '空末页保留已读的两行');
    assert.equal(await pane.locator('.usage-more').count(), 0, '末页没有后续游标时移除分页入口');
    assert.equal(await pane.getByRole('alert').count(), 0);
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
    const beforeComposition = fixture.calls.length;
    await search.evaluate(input => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '匹配biaoti';
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, inputType: 'insertCompositionText' }));
    });
    await page.clock.fastForward(10_000);
    assert.equal(fixture.calls.length, beforeComposition, '组词跨过轮询周期不重试失败标题，也不查候选词');
    assert.ok(await second.isVisible() && await page.evaluate(searchVisible), '组词时保留已读页和搜索焦点');
    await search.evaluate(input => {
      input.value = '匹配标题';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: input.value }));
      // 部分输入法确认后还会补发一次 input。
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await scroll.evaluate(el => el.style.removeProperty('max-height'));
    await pane.getByRole('button', { name: /匹配标题/ }).waitFor();
    assert.deepEqual(fixture.calls.slice(beforeComposition), [{ ...reopened[0], search: '匹配标题' }],
      '确认后只读取一次原范围、原选日的新词首页');
    assert.equal(await second.count(), 0);
    assert.equal(await pane.getByRole('alert').count(), 0);
    assert.equal(await pane.getByLabel('用量时间范围').inputValue(), '30d');
    // 同一对话的缩写仍是 1.23M，精确值必须更新。
    metrics.inputTokens++;
    metrics.totalTokens++;
    await refresh.click();
    await pane.locator('.usage-thread-value[title="1,234,568"]').waitFor();
    // 用 Node 单调时钟计入 Playwright 操作和观察开销，避开页面的模拟时钟。
    const refreshSamples = [];
    for (const expected of ['2.23M', '3.23M', '4.23M']) {
      metrics.inputTokens += 1_000_000;
      metrics.totalTokens += 1_000_000;
      const before = fixture.calls.length;
      const started = performance.now();
      await refresh.click();
      await page.waitForFunction(({ value, selector }) => document.querySelector('.usage-thread-value')?.textContent === value
        && document.querySelector(selector), { value: expected, selector: refreshReadySelector });
      const observed = performance.now();
      assert.equal(fixture.calls.length, before + 1, '手动刷新只读取一次');
      refreshSamples.push({ toFixtureMs: fixture.readAt - started, toUpdatedListMs: observed - started });
    }
    fixture.fail = true;
    await refresh.click();
    await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
    await pane.getByRole('button', { name: /匹配标题/ }).waitFor();
    await pane.getByRole('button', { name: '重试', exact: true }).click();
    await pane.getByRole('alert').waitFor({ state: 'hidden' });
    if (desktop) {
      // 在清空搜索的防抖到期前关闭设置，重开时只读无搜索词的首页。
      await refreshReady.waitFor();
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
      const beforeEscape = fixture.calls.length;
      assert.equal(await search.inputValue(), '匹配标题');
      await search.press('Escape');
      assert.equal(await search.inputValue(), '');
      assert.ok(await search.evaluate(input => input === document.activeElement),
        '第一次 Escape 只清空标题，焦点仍在设置内的搜索框');
      await page.keyboard.press('Escape');
      await page.locator('#management').waitFor({ state: 'hidden' });
      await page.clock.fastForward(10_000);
      assert.equal(fixture.calls.length, beforeEscape, '关闭后取消清空标题的延迟查询和列表轮询');
      await openDesktopPanel('usage');
      await pane.getByRole('button', { name: /用量示例对话/ }).waitFor();
      await page.clock.runFor(300);
      assert.deepEqual(fixture.calls.slice(beforeEscape), [reopened[0]], '重开保留范围和日期，不重放旧标题或续页');
      await page.clock.resume();
    }
    // 仅有首页时从详情返回，先保留旧行供观察，再交付同日重排后的首页。
    await refreshReady.waitFor();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
    const rows = Array.from({ length: 30 }, (_, index) => ({
      threadId: 'T' + String(index + 1).padStart(2, '0'), title: longTitle, metrics,
    }));
    const promoted = {
      threadId: 'T31', title: longTitle,
      metrics: { ...metrics, inputTokens: metrics.inputTokens + 1, totalTokens: metrics.totalTokens + 1 },
    };
    fixture.revision++;
    const originalRevision = fixture.revision;
    const pendingHome = Promise.withResolvers();
    fixture.ranking = (base, cursor) => {
      if (fixture.revision === originalRevision) return { ...base, items: rows, nextCursor: 'after-T30' };
      if (cursor) return { ...base, items: cursor === 'after-T29' ? [rows.at(-1)] : [], nextCursor: null };
      return pendingHome.promise.then(() => ({ ...base, items: [promoted, ...rows.slice(0, 29)], nextCursor: 'after-T29' }));
    };
    const beforeRanking = fixture.calls.length;
    await search.fill('用量示例');
    await page.clock.runFor(300);
    const originalRow = pane.locator('button[data-usage-thread="T30"]');
    const rowIds = () => scroll.locator('[data-usage-thread]').evaluateAll(buttons => buttons.map(button => button.dataset.usageThread));
    await originalRow.scrollIntoViewIfNeeded();
    await originalRow.focus();
    assert.deepEqual(await rowIds(), rows.map(row => row.threadId));
    const observeList = async () => {
      await page.clock.runFor(32);
      return scroll.evaluate(list => {
        const bounds = list.getBoundingClientRect();
        const visible = button => {
          const rect = button.getBoundingClientRect();
          return rect.top < Math.min(bounds.bottom, innerHeight) && rect.bottom > Math.max(bounds.top, 0);
        };
        const active = document.activeElement;
        const more = list.querySelector('.usage-more');
        const target = list.querySelector('[data-usage-thread="T30"]');
        return {
          scrollTop: list.scrollTop,
          targetOffset: target ? target.getBoundingClientRect().top - bounds.top : null,
          focused: active.dataset.usageThread || active.getAttribute('aria-label') || active.tagName,
          visibleRows: [...list.querySelectorAll('[data-usage-thread]')].filter(visible).map(button => button.dataset.usageThread),
          moreVisible: !!more && visible(more),
        };
      });
    };
    const original = await observeList();
    fixture.revision++;
    await page.keyboard.press('Enter');
    await pane.locator('.usage-total-focus').waitFor();
    // 同名行可能短暂得到焦点。记录整个返回过程，不预设节点被移除后浏览器的焦点落点。
    const focusTrace = await scroll.evaluateHandle(list => {
      const ids = [];
      const record = event => { if (event.target.dataset.usageThread) ids.push(event.target.dataset.usageThread); };
      list.addEventListener('focusin', record);
      return () => { list.removeEventListener('focusin', record); return ids; };
    });
    await backToList.click();
    await originalRow.waitFor();
    await pane.locator('.usage-more:disabled').waitFor();
    const returning = await observeList();
    pendingHome.resolve();
    await pane.locator('button[data-usage-thread="T31"]').waitFor();
    await refreshReady.waitFor();
    const updated = await observeList();
    const reorderedIds = ['T31', ...rows.map(row => row.threadId)];
    assert.deepEqual(await rowIds(), reorderedIds.slice(0, 30), '重排后 T30 已离开首页');
    assert.ok(await loadMore.isEnabled(), '新首页可从 T29 之后继续读');
    await loadMore.click();
    await originalRow.waitFor();
    const continued = await observeList();
    const focusedRows = await focusTrace.evaluate(stop => stop());
    await focusTrace.dispose();
    assert.deepEqual(await rowIds(), reorderedIds, '第二页补回 T30，保留重排后的完整顺序');
    assert.equal(await pane.locator('.usage-more').count(), 0);
    const [first, detail, home, continuation] = fixture.calls.slice(beforeRanking);
    assert.equal(fixture.calls.length - beforeRanking, 4);
    assert.ok(first.threads && !first.cursor && first.search === '用量示例');
    assert.equal(detail.threadId, 'T30');
    assert.deepEqual(home, first);
    assert.deepEqual(continuation, { ...first, cursor: 'after-T29' });
    results.push({ feature: 'usage-detail-reorder', specimen, passed: true,
      observations: { original, returning, updated, continued, focusedRows } });
    delete fixture.ranking;
    await page.clock.resume();
    fixture.status = 'indexing';
    await pane.getByRole('button', { name: '概览', exact: true }).click();
    await pane.getByText('正在整理用量记录', { exact: true }).waitFor();
    fixture.status = 'ready';
    await pane.locator('.usage-total-focus').waitFor({ timeout: 3000 });
    fixture.status = 'partial';
    await refresh.click();
    await pane.getByText('部分历史记录不可用，以下显示已核验用量。详情见数据覆盖。', { exact: true }).waitFor();
    const exact = pane.locator('details.usage-exact');
    const coverage = pane.locator('details.usage-coverage');
    const totalRow = exact.locator('div').filter({ has: page.getByText('总用量', { exact: true }) });
    const missingRow = coverage.locator('div').filter({ has: page.getByText('缺失记录', { exact: true }) });
    for (const disclosure of [exact, coverage]) {
      const summary = disclosure.locator('summary');
      await summary.focus();
      await page.keyboard.down('Enter');
      assert.ok(await disclosure.evaluate(el => el.open), '首次按下 Enter 展开用量说明');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await summary.evaluate(el => el.parentElement.open && el === document.activeElement),
        '按住 Enter 不会反复开合，焦点保留在摘要上');
      await page.keyboard.press('Enter');
      assert.ok(await summary.evaluate(el => !el.parentElement.open && el === document.activeElement),
        '松开再按 Enter 可以原位收起');
      await page.keyboard.press('Space');
    }
    await totalRow.getByText('4,234,568', { exact: true }).waitFor();
    await missingRow.getByText('1', { exact: true }).waitFor();
    fixture.status = 'ready'; fixture.empty = true;
    await refresh.click();
    await pane.getByText('这段时间暂无用量记录。', { exact: true }).waitFor();
    assert.ok(await exact.evaluate(el => el.open), '刷新后精确数值仍展开');
    assert.ok(await coverage.evaluate(el => el.open), '刷新后统计范围仍展开');
    await totalRow.getByText('0', { exact: true }).waitFor();
    await missingRow.getByText('0', { exact: true }).waitFor();
    await coverage.locator('summary').click();
    await exact.locator('summary').click();
    assert.equal(await pane.locator('.usage-exact[open], .usage-coverage[open]').count(), 0, '点击两个摘要后均可收起');
    assert.ok(fixture.calls.some(args => args.threadId === 'sample' && args.date === '2026-12-04'));
    assert.ok(fixture.calls.some(args => args.cursor === 'page-2'));
    assert.ok(fixture.calls.some(args => args.period === '30d' && args.search === '匹配标题'));
    if (desktop) {
      // 宿主调用不能随面板关闭而取消。让旧的空结果或错误在新读数显示后才到达。
      const beforeClose = fixture.calls.length;
      await page.evaluate(() => { window.holdUsage = true; });
      await refresh.click();
      await page.waitForFunction(() => !!window.finishUsage);
      await page.keyboard.press('Escape');
      await page.locator('#management').waitFor({ state: 'hidden' });
      await page.clock.fastForward(10_000);
      assert.equal(fixture.calls.length, beforeClose + 1, '关闭设置后不再轮询用量');
      fixture.empty = false;
      await openDesktopPanel('usage');
      const restoredTotal = pane.locator('.usage-total-focus dd').getByText('4.23M', { exact: true });
      await restoredTotal.waitFor();
      await refreshReady.waitFor();
      assert.equal(fixture.calls.length, beforeClose + 2, '直达本机用量只重读一次');
      assert.deepEqual(fixture.calls.at(-1), fixture.calls[beforeClose], '重开沿用原概览范围和日期');
      await page.evaluate(failed => window.finishUsage(failed), specimen.lateUsageFailure);
      assert.ok(await restoredTotal.isVisible(), '旧空结果不能覆盖重开后的读数');
      assert.equal(await pane.getByRole('alert').count(), 0, '旧失败不能带入重开的设置');
      await page.clock.fastForward(10_000);
      await refreshReady.waitFor();
      assert.equal(fixture.calls.length, beforeClose + 3, '重开后一个周期只核对一次用量');
    } else {
      await pane.getByRole('button', { name: workspace ? '返回原对话' : '返回项目与聊天', exact: true }).click();
      await pane.waitFor({ state: 'hidden' });
      if (workspace) await page.setViewportSize({ width: 1179, height });
      else await chatRow.click();
      const menu = page.getByRole('button', { name: '对话更多操作', exact: true });
      await menu.click();
      const beforeDirect = fixture.calls.length;
      fixture.empty = false;
      fixture.fail = true;
      await threadUsage.click();
      await pane.getByRole('alert').getByText(/合成读取失败/).waitFor();
      assert.ok((await scope.innerText()).includes(thread.title), '读取失败时仍显示当前聊天范围');
      fixture.pendingRead = Promise.withResolvers();
      await retryUsage.focus();
      await page.keyboard.press('Enter');
      assert.ok(await retryUsage.evaluate(el => el === document.activeElement && el.getAttribute('aria-disabled') === 'true'));
      await page.keyboard.press('Space');
      fixture.pendingRead.resolve(false);
      await refreshReady.waitFor();
      delete fixture.pendingRead;
      await pane.locator('.usage-total-focus').waitFor();
      assert.equal(await pane.getByRole('alert').count(), 0);
      assert.ok(await refresh.evaluate(el => el === document.activeElement), '单聊重试成功后回到刷新用量');
      const directCalls = fixture.calls.slice(beforeDirect);
      assert.deepEqual(directCalls.map(call => call.threadId), [thread.id, thread.id],
        '从聊天直达失败后只重试当前聊天一次，不读取全局或其他聊天');
      const directDate = workspace ? '2026-12-03' : undefined;
      assert.ok(directCalls.every(call => call.period === '7d' && call.date === directDate
        && !call.threads && call.cursor === undefined && call.search === undefined),
      '聊天直达失败和重试沿用单聊自己的筛选，不继承全局列表的范围、日期、游标或搜索词');
      assert.equal(await pane.getByLabel('用量时间范围').inputValue(), '7d');
      assert.equal(await pane.locator('.usage-bar-button[aria-pressed="true"]').count(), workspace ? 1 : 0);
      if (workspace) await pane.getByText('12/3 已选中', { exact: true }).waitFor();
      assert.ok((await scope.innerText()).includes(thread.title));
      await backToChat.click();
      await pane.waitFor({ state: 'hidden' });
      assert.ok(await menu.evaluate(el => el === document.activeElement), '聊天用量返回后聚焦更多操作');
      if (workspace) assert.equal(await page.getByRole('textbox', { name: '消息内容', exact: true }).innerText(), '从用量返回时保留的草稿');
      if (specimen.checkReading) {
        usageCheckpoint = 'usage-reading';
        turns = Array.from({ length: 12 }, (_, index) => ({
          id: 'reading-turn-' + index, status: index === 11 ? 'inProgress' : 'completed',
          items: [{ id: 'reading-row-' + index, type: 'agentMessage', text: '第 ' + index + ' 轮。' + '改变聊天宽度后仍要读到这一行。'.repeat(10) }],
        }));
        const events = [];
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        cdp.on('Network.eventSourceMessageReceived', ({ eventName, data }) => events.push([eventName, JSON.parse(data).checkpoint]));
        await page.goto(origin + '/?thread=' + thread.id);
        const chat = page.locator('.conversation-scroll');
        await chat.locator('#md-reading-row-11').waitFor();
        await page.waitForFunction(() => {
          const list = document.querySelector('.conversation-scroll');
          return list.scrollHeight > 2 * list.clientHeight && list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
        });
        assert.deepEqual(events.splice(0), [['snapshot', usageCheckpoint]]);
        // 排除浏览器自身的滚动锚定，确保改宽后确实需要恢复原聊天行。
        await chat.evaluate(list => { list.style.overflowAnchor = 'none'; });
        const row = page.locator('.conversation-scroll [data-history-row="reading-row-5"]');
        const readingOffset = () => row.evaluate(el => el.getBoundingClientRect().top - el.closest('.conversation-scroll').getBoundingClientRect().top);
        const bottomGap = () => chat.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
        for (const following of [true, false]) {
          if (!following) {
            await row.evaluate(el => {
              const list = el.closest('.conversation-scroll');
              list.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
              list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top - 8;
            });
            await page.getByRole('button', { name: '回到最新消息' }).waitFor();
          }
          const before = following ? await bottomGap() : await readingOffset();
          assert.ok(Math.abs(before - (following ? 0 : 8)) <= 1);
          await menu.click();
          await threadUsage.click();
          await pane.locator('.usage-total-focus').waitFor();
          await waitForUsageAlignment();
          await page.setViewportSize({ width: following ? width : 340, height: 620 });
          await nextFrame(page);
          await waitForUsageAlignment();
          const displaced = following ? await bottomGap() : await readingOffset();
          assert.ok(Math.abs(displaced - before) > 10, '用量页仍打开时，聊天排版已变化');
          // 先确认退场，再核对浏览器收到的首个 SSE 事件。服务端仅在聊天和检查点都匹配时返回 ready。
          await backToChat.click();
          await pane.waitFor({ state: 'hidden' });
          await page.locator('.app-shell.show-chat:not(.usage-visible)').waitFor();
          const deadline = performance.now() + 30_000;
          while (!events.length && performance.now() < deadline) await nextFrame(page);
          await nextFrame(page);
          assert.equal(new URL(page.url()).searchParams.get('thread'), thread.id);
          assert.deepEqual(events.splice(0), [['ready', usageCheckpoint]], '同一检查点返回后仅收到 ready');
          if (following) assert.ok(Math.abs(await bottomGap()) <= 1, '仅收到 ready 时继续跟底');
          else assert.ok(Math.abs(await readingOffset() - before) <= 1, '仅收到 ready 时恢复原聊天行及其偏移');
        }
        results.push({ feature: 'usage-return-ready', passed: true });
        usageCheckpoint = undefined;
        turns = [];
      }
    }
    results.push({ feature: 'usage-a', specimen, passed: true,
      refresh: { rows: 1, samples: refreshSamples, medianMs: refreshSamples.map(sample => sample.toUpdatedListMs).sort((a, b) => a - b)[1],
        boundary: 'Playwright click to updated text and enabled refresh button, synthetic data without added delay' } });
    await context.close();
  }
} finally {
  fs.writeFileSync(path.join(output, 'usage-streaming-report.json'), JSON.stringify({ results, errors, replyBeforeDetail }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
assert.deepEqual(errors, []);
console.log(`Usage and streaming: ${results.length} passed`);
