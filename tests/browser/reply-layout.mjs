import { emulateDesktopHost } from './workspace-host.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 只验收已有问题表单的布局和草稿；合成回复成功不代表官方控制入口已开放。
const root = path.resolve('dist/mobile');
const output = path.resolve(process.argv[2] || 'test-results/browser');
fs.mkdirSync(output, { recursive: true });
const thread = { id: 'reply-layout-chat', title: '隔离问题布局聊天', status: 'idle' };
const project = { projectId: 'reply-layout-project', label: '隔离问题布局项目' };
const capabilities = { readLive: true, send: true, interactions: true, native: false, create: false,
  images: false, queue: false, catalog: false, settings: false, goals: false, interrupt: false };
const queue = { revision: 'short-queue', messages: [1, 2, 3].map(index => ({
  id: String(index), prompt: `合成队列消息 ${index}`, status: 'queued',
})) };
const interaction = { id: 'reply-layout-request', turnId: 'reply-layout-turn', kind: 'questions',
  title: '隔离问题', message: '', replySupported: true, skipSupported: false, questions: [{
    id: 'choice', header: '回归问题', question: '请选择一个合成选项，或填写自己的答案以验证长内容下的布局。', secret: false,
    options: Array.from({ length: 10 }, (_, index) => ({ label: `合成选项 ${index + 1}`,
      description: '用于验证问题正文可滚动，同时保持回复输入和操作按钮可达。' })),
  }] };
const secondQuestion = { id: 'details', header: '补充说明', question: '还有哪些细节需要补充？', secret: false, options: [] };
const results = [], errors = [], calls = [];
let current;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const json = (value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(value));
  };
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const input = bytes.length ? JSON.parse(bytes) : null;
    calls.push({ scenario: current.scenario, viewport: current.viewport, method: request.method, path: url.pathname, search: url.search, input,
      contract: request.headers['x-codex-mobile-contract'] });
    if (url.pathname === '/api/session') return json({ capabilities: current.capabilities });
    if (url.pathname === '/api/operations') return json({ operations: [], results: [] });
    if (url.pathname === '/api/projects') return json({ projects: current.capabilities.create ? [project] : [], capabilities: current.capabilities });
    if (url.pathname === '/api/threads') return json({ threads: [thread], nextCursor: null });
    if (current.queue && request.method === 'GET' && url.pathname === `/api/threads/${thread.id}/queue`) return json(current.queue);
    if (url.pathname === '/api/update-settings') return json({ configured: false, source: null, version: '0.3.28', mode: 'automatic' });
    if (url.pathname.endsWith('/events')) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      current.stream = response;
      current.snapshot = { thread, turns: [], nextCursor: null, connection: 'live', capabilities: current.capabilities,
        firstTurnPending: false, interactions: current.interaction ? [current.interaction] : [], queue: current.queue };
      response.write('event: snapshot\ndata: ' + JSON.stringify(current.snapshot) + '\n\n');
      return;
    }
    if (url.pathname.endsWith('/history')) return json({ thread, turns: [], nextCursor: null });
    if (url.pathname === `/api/threads/${thread.id}/interactions/${interaction.id}` && request.method === 'POST') {
      current.submissions++;
      if (current.submissions === 1) return json({ message: '合成回复失败，请保留答案后重试。', outcome: 'not-dispatched' }, 503);
      json({ ok: true, resolved: true });
      current.stream.write('event: snapshot\ndata: ' + JSON.stringify({ ...current.snapshot, interactions: [] }) + '\n\n');
      return;
    }
    return json({});
  }
  const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(root + path.sep)) { response.writeHead(403); return response.end(); }
  try {
    response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
    response.end(fs.readFileSync(file));
  } catch { response.writeHead(404); response.end(); }
});

async function visibleBounds(locator, viewport, label, touch = false) {
  if (touch) await locator.click({ trial: true });
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `${label}必须可见`);
  assert.ok(box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1
    && box.y + box.height <= viewport.height + 1, `${label}必须完整位于视口：${JSON.stringify(box)}`);
  const clipped = await locator.evaluate(element => {
    const rect = element.getBoundingClientRect();
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY) && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1)) return parent.className;
    }
    return '';
  });
  assert.equal(clipped, '', `${label}不能被祖先容器裁剪`);
  if (touch) {
    assert.ok(box.width >= 44 && box.height >= 44, `${label}触控范围至少44px`);
  }
}

async function waitDock(page, inert) {
  await page.waitForFunction(expected => {
    const dock = document.querySelector('.composer-dock');
    return dock?.inert === expected && Number(getComputedStyle(dock).opacity) === (expected ? 0 : 1);
  }, inert);
}

// 直接检查屏幕坐标，防止自动滚动把被遮住的控件移到可点位置。
async function checkTouchTarget(locator, viewport, label) {
  await visibleBounds(locator, viewport, label);
  assert.ok(await locator.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return width >= 44 && height >= 44 && [1, height / 2, height - 1].every(offset =>
      element.contains(document.elementFromPoint(x + width / 2, y + offset)));
  }), `${label}的触摸区不能被相邻控件覆盖`);
}

async function checkShortQuestion(page, viewport, question) {
  const body = page.locator('.question-scroll:focus');
  const prompt = body.getByText(question.question, { exact: true });
  await prompt.waitFor();
  await visibleBounds(body, viewport, '题干滚动区');
  // 长题可以换行，切题后至少要完整显示首行。
  assert.ok(await prompt.evaluate(element => {
    const bounds = element.parentElement.getBoundingClientRect();
    const { x, top, width } = element.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
    return top >= bounds.top - 1 && top + lineHeight <= bounds.bottom + 1
      && element.contains(document.elementFromPoint(x + width / 2, top + lineHeight / 2));
  }), '题干首行不能被裁剪或遮挡');
  await checkTouchTarget(page.locator('.custom-answer textarea'), viewport, '回复输入框');
  await checkTouchTarget(page.locator('.interaction-submit'), viewport, '答题按钮');
}

async function restoreFullHeight(page, viewport) {
  await page.setViewportSize(viewport);
  await page.locator('.composer-region:not(.keyboard-open)').waitFor();
}

async function checkShortQueue(page, viewport, reopen, restoredViewport) {
  await page.setViewportSize(viewport);
  await page.locator('.composer-region.short-keyboard').waitFor();
  const edit = page.getByRole('button', { name: '编辑第 1 条消息', exact: true });
  const send = page.getByRole('button', { name: '加入队列', exact: true });
  for (const [button, label] of [[send, '加入队列'], [reopen, '重新展开问题'], [edit, '队列编辑']]) {
    await checkTouchTarget(button, viewport, label);
  }
  const box = await edit.boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const editor = page.getByRole('textbox', { name: '待执行内容', exact: true });
  if (restoredViewport) {
    // 手机弹层先等原键盘收起，入场后才聚焦队列输入框。
    await page.locator('dialog[open] .queue-editor').waitFor({ state: 'attached' });
    await restoreFullHeight(page, restoredViewport);
    await page.locator('.queue-editor:focus').waitFor();
    await page.setViewportSize(viewport);
    await page.locator('.composer-region.keyboard-open:not(.short-keyboard)').waitFor();
  }
  await editor.waitFor();
  assert.equal(await editor.inputValue(), queue.messages[0].prompt);
  assert.equal(await page.locator('.composer-region.question-mode').count(), 0, '编辑队列不能展开待回复问题');
}

async function checkToolbarBoundary(page, viewport, { keyboardExpected = true, compactExpected = keyboardExpected } = {}) {
  const region = page.locator('.composer-region');
  const width = viewport.width === 844 ? 800 : Math.max(640, viewport.width - 256);
  const sizes = [
    viewport,
    { width: viewport.width, height: 319 },
    { width, height: 319 },
    { width: viewport.width, height: 319 },
    { width: viewport.width, height: 320 },
    { width: viewport.width, height: 321 },
    { width: viewport.width, height: 319 },
    viewport,
  ];
  const send = page.locator('.composer-toolbar .send-button');
  const plus = page.locator('.composer-toolbar .composer-plus');
  for (const size of sizes) {
    const height = size.height;
    await page.setViewportSize(size);
    const expectedKeyboard = keyboardExpected && height < viewport.height;
    const expectedCompact = compactExpected && height === 319;
    await page.waitForFunction(({ keyboard, compact }) => {
      const region = document.querySelector('.composer-region');
      return !!region && region.classList.contains('keyboard-open') === keyboard
        && region.classList.contains('short-keyboard') === compact;
    }, { keyboard: expectedKeyboard, compact: expectedCompact });
    assert.equal(await page.locator('.composer-input:focus').count(), 1,
      `${size.width}x${height}px 时主输入应保留焦点`);
    assert.equal(await page.locator('.composer-region.keyboard-open').count(), expectedKeyboard ? 1 : 0,
      `${size.width}x${height}px 的键盘状态应与视口类型一致`);
    // 改宽时桌面分栏会重新排版，三个边界必须取自同一帧。
    const [input, tools, composer] = await region.evaluate(element =>
      ['.composer-content', '.composer-toolbar', '.composer'].map(selector =>
        element.querySelector(selector)?.getBoundingClientRect().toJSON()));
    assert.ok([input, tools, composer].every(rect => rect?.width > 0 && rect.height > 0),
      `${height}px 时输入容器、输入区和工具行均可见`);
    assert.ok(tools.x >= composer.x - 1 && tools.y >= composer.y - 1
      && tools.x + tools.width <= composer.x + composer.width + 1
      && tools.y + tools.height <= composer.y + composer.height + 1,
    `${size.width}x${height}px 时工具行不能越出输入容器 ${JSON.stringify({ composer, tools })}`);
    if (expectedCompact) {
      const center = input.y + input.height / 2;
      assert.ok(input.x + input.width <= tools.x + 1 && tools.y <= center && center <= tools.y + tools.height,
        '319px 时工具行与输入区并排且不重叠');
    } else {
      assert.ok(tools.y >= input.y + input.height - 1, `${height}px 时工具行回到输入区下方`);
    }
    await checkTouchTarget(plus, size, '更多操作按钮');
    await checkTouchTarget(send, size, '加入队列');
  }
}

const browser = await chromium.launch({ headless: true });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  const regular = ['reply-layout-draft-and-short-viewport', 'reply-layout-new-chat-clears-view'];
  const short = ['reply-layout-short-queue', 'reply-layout-short-questions'];
  for (const { viewport, scenarios, shortHeight, native = false, hasTouch = true, isMobile = viewport.width < 900,
    toolbarOnly = false, toolbarOptions } of [
    { viewport: { width: 402, height: 874 }, scenarios: regular },
    { viewport: { width: 874, height: 402 }, scenarios: regular },
    { viewport: { width: 960, height: 900 }, scenarios: regular },
    { viewport: { width: 960, height: 900 }, scenarios: ['reply-layout-pc-keyboard'], hasTouch: false, isMobile: false },
    { viewport: { width: 568, height: 320 }, scenarios: short, shortHeight: 168 },
    { viewport: { width: 667, height: 375 }, scenarios: short, shortHeight: 198 },
    { viewport: { width: 844, height: 430 }, scenarios: ['reply-layout-keyboard-boundary'], shortHeight: 319 },
    { viewport: { width: 960, height: 900 }, scenarios: ['reply-layout-toolbar-pc-touch'], shortHeight: 319,
      hasTouch: true, isMobile: false, toolbarOnly: true, toolbarOptions: { keyboardExpected: true, compactExpected: true } },
    { viewport: { width: 1280, height: 900 }, scenarios: ['reply-layout-toolbar-wide-web'], shortHeight: 319,
      hasTouch: false, isMobile: false, toolbarOnly: true,
      toolbarOptions: { keyboardExpected: false, compactExpected: false } },
    { viewport: { width: 1280, height: 900 }, scenarios: ['reply-layout-toolbar-desktop'], shortHeight: 319,
      native: true, hasTouch: false, isMobile: false, toolbarOnly: true,
      toolbarOptions: { keyboardExpected: false, compactExpected: false } },
  ]) {
   for (const scenario of scenarios) {
    const shortened = { width: viewport.width, height: shortHeight ?? Math.min(420, viewport.height - 140) };
    const newChat = scenario === 'reply-layout-new-chat-clears-view';
    const plainPc = scenario === 'reply-layout-pc-keyboard';
    const shortQuestions = scenario === 'reply-layout-short-questions';
    const keyboardBoundary = scenario === 'reply-layout-keyboard-boundary';
    const scenarioPosts = () => calls.filter(call => call.scenario === scenario && call.viewport === viewport && call.method === 'POST');
    current = { scenario, viewport, submissions: 0, capabilities: { ...capabilities, create: newChat },
      interaction: toolbarOnly ? undefined
        : shortQuestions ? { ...interaction, questions: [...interaction.questions, secondQuestion] } : interaction };
    if (scenario === 'reply-layout-short-queue' || keyboardBoundary || toolbarOnly && toolbarOptions?.compactExpected) {
      current.queue = queue;
      Object.assign(current.capabilities, { queue: true, queueEdit: true, queueStart: true });
    }
    const context = await browser.newContext({ viewport, hasTouch, isMobile,
      serviceWorkers: 'block', reducedMotion: 'reduce' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(({ id, projectId }) => sessionStorage.setItem('codex-mobile-drafts', JSON.stringify({
      [id]: '问题出现前的普通消息草稿', ['new:' + projectId]: '原先保留的新建草稿',
    })), { id: thread.id, projectId: project.projectId });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push({ scenario, viewport, message: error.message }));
    const result = { scenario, ids: ['UI-001', 'INTERACT-001', 'INTERACT-004', 'INTERACT-005', ...(newChat ? ['SEND-001'] : [])],
      viewport, shortened, status: 'passed' };
    try {
      if (plainPc) {
        await page.goto(origin + '/');
        const row = page.locator('.navigation-pane .browser-thread').filter({ hasText: thread.title });
        await row.waitFor();
        assert.equal(page.url(), origin + '/');
        assert.ok(await page.evaluate(() => navigator.maxTouchPoints === 0 && matchMedia('(pointer: fine)').matches
          && !document.documentElement.matches('[data-desktop-client], [data-desktop-workspace]')), '普通 PC 网页使用键鼠，从列表进入聊天');
        await row.click();
        await page.waitForURL(url => url.searchParams.get('thread') === thread.id);
      } else {
        if (native) await page.addInitScript(() => { window.isTauri = true; });
        await page.goto(origin + '/?thread=' + thread.id);
      }
      if (shortHeight) await page.addStyleTag({ content: ':root { --safe-left: 44px; --safe-right: 44px; --safe-bottom: 21px; }' });
      const dock = page.locator('.composer-dock');
      const close = page.getByRole('button', { name: '收起待回复的问题', exact: true });
      const reopen = page.getByRole('button', { name: '有问题待回复', exact: true });
      const answer = page.getByRole('textbox', { name: '自行撰写回复', exact: true });
      const submit = page.locator('.interaction-submit');
      const footer = page.locator('.question-footer');
      if (toolbarOnly) {
        await waitDock(page, false);
        const composer = page.getByRole('textbox', { name: '消息内容', exact: true });
        await composer.waitFor();
        await composer.fill('持焦缩高后改宽仍保留工具行可达性');
        await composer.focus();
        await checkToolbarBoundary(page, viewport, toolbarOptions);
        assert.equal(scenarioPosts().length, 0, '视口调整不能提交消息');
        continue;
      }
      await waitDock(page, true);
      await answer.fill('收起和键盘变化后仍保留这份合成答案');
      if (shortQuestions) {
        await page.setViewportSize(shortened);
        const keyboardPanel = page.locator('.pending-interactions.keyboard-open');
        await keyboardPanel.waitFor();
        // 从卡顶切题，避免 Playwright 自动滚动按钮掩盖外层卡片未滚动的问题。
        const { top, max } = await page.getByRole('button', { name: '下一题', exact: true }).evaluate(async button => {
          const panel = button.closest('.pending-interaction');
          panel.scrollTop = 0;
          button.click();
          await new Promise(resolve => requestAnimationFrame(resolve));
          return { top: panel.scrollTop, max: panel.scrollHeight - panel.clientHeight };
        });
        assert.ok(max > 1, '短屏下外层问题卡必须存在可滚动距离');
        assert.ok(Math.abs(max - top) <= 1, `切题后外层问题卡应滚到卡底，实际为 ${top}/${max}`);
        // 失焦恢复安全区后再检查实际可见范围，不依赖计时器的具体时长。
        await keyboardPanel.waitFor({ state: 'hidden' });
        await checkShortQuestion(page, shortened, secondQuestion);
        const previous = page.getByRole('button', { name: '上一题', exact: true });
        await checkTouchTarget(previous, shortened, '上一题按钮');
        const box = await previous.boundingBox();
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await checkShortQuestion(page, shortened, interaction.questions[0]);
        assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
        assert.ok(await submit.isEnabled(), '切回上一题后可以继续作答');
        assert.equal(scenarioPosts().length, 0, '切题不能提交回复或消息');
        continue;
      }
      if (newChat) {
        await page.getByRole('button', { name: '新建聊天', exact: true }).click();
        await page.locator('dialog[open]').getByRole('button', { name: project.label, exact: true }).click();
        await page.locator('dialog[open]').waitFor({ state: 'hidden' });
        const create = page.getByRole('button', { name: '创建对话并发送', exact: true });
        await create.waitFor();
        await waitDock(page, false);
        assert.equal(await page.locator('.composer-region.question-mode').count(), 0, '旧问题卸载后不能把新建页留在回复模式');
        assert.equal(await page.locator('.pending-interactions').count(), 0, '新建页不复制旧问题面板');
        const composer = page.getByRole('textbox', { name: '消息内容', exact: true });
        assert.equal(await composer.innerText(), '原先保留的新建草稿');
        await composer.fill('问题之后继续编辑的新建草稿');
        await visibleBounds(create, viewport, '问题页切到新建的发送按钮', true);
        const drafts = await page.evaluate(() => JSON.parse(sessionStorage.getItem('codex-mobile-drafts')));
        assert.equal(drafts[thread.id], '问题出现前的普通消息草稿', '结束聊天视图不清原普通草稿');
        assert.equal(drafts['new:' + project.projectId], '问题之后继续编辑的新建草稿');
        const activity = calls.filter(call => call.scenario === scenario && call.viewport === viewport);
        assert.ok(activity.some(call => call.path === '/api/projects' && call.search === '?threadId=' + thread.id), '来源使用原正式聊天');
        assert.equal(scenarioPosts().length, 0, '新建草稿与视图切换不自动创建或回复');
        continue;
      }
      if (!current.queue) {
        await visibleBounds(footer, viewport, '问题回复栏');
        await visibleBounds(close, viewport, '收起问题按钮', true);
        await visibleBounds(submit, viewport, '回复发送按钮', true);
        assert.ok(await page.locator('.question-scroll').evaluate(element => element.scrollHeight > element.clientHeight), '长问题内容使用原滚动区');
        await page.screenshot({ path: path.join(output, `reply-layout-expanded-${viewport.width}.png`) });
      }

      if (plainPc) {
        await close.focus();
        try {
          await page.keyboard.down('Enter');
          await waitDock(page, false);
          assert.ok(await reopen.evaluate(button => button === document.activeElement), '没有正在编辑的消息时，收起后回焦展开按钮');
          await page.keyboard.down('Enter');
        } finally { await page.keyboard.up('Enter'); }
        assert.ok(await reopen.isVisible(), '按住 Enter 收起后不会立即重新展开问题');
        await page.keyboard.press('Enter');
        await waitDock(page, true);
        assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
        assert.equal(scenarioPosts().length, 0, '键盘收起和重新展开不提交答案或消息');
      }
      await close.click();
      await waitDock(page, false);
      const composer = page.getByRole('textbox', { name: '消息内容', exact: true });
      assert.equal(await composer.innerText(), '问题出现前的普通消息草稿');
      await composer.fill('收起问题时编辑的普通消息草稿');
      if (current.queue) {
        await checkShortQueue(page, shortened, reopen, keyboardBoundary ? viewport : undefined);
        if (keyboardBoundary) {
          await restoreFullHeight(page, viewport);
          await page.getByRole('button', { name: '关闭队列编辑' }).click();
          await page.locator('dialog[open] .queue-editor').waitFor({ state: 'hidden' });
          await reopen.click();
          await waitDock(page, true);
          await answer.focus();
          await page.setViewportSize(shortened);
          await page.locator('.composer-region.question-mode.keyboard-open:not(.short-keyboard) textarea:focus').waitFor();
          assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
          await restoreFullHeight(page, viewport);
          await close.click();
          await waitDock(page, false);
          await composer.focus();
          await checkToolbarBoundary(page, viewport, { keyboardExpected: true, compactExpected: true });
        }
        assert.equal(await page.locator('.composer-input').innerText(), '收起问题时编辑的普通消息草稿');
        assert.equal(scenarioPosts().length, 0, '切换输入框和键盘高度不能提交消息或问题回复');
        continue;
      }
      await visibleBounds(reopen, viewport, '重新展开问题按钮', true);
      await reopen.click();
      await waitDock(page, true);
      assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');

      await answer.focus();
      await page.setViewportSize(shortened);
      await page.locator(plainPc ? '.composer-region.question-mode:not(.keyboard-open) textarea:focus' : '.composer-region.keyboard-open').waitFor();
      await visibleBounds(footer, shortened, '缩短视口的问题回复栏');
      if (plainPc) await checkTouchTarget(close, shortened, '短窗收起问题按钮');
      else await visibleBounds(close, shortened, '缩短视口的收起按钮', true);
      await visibleBounds(submit, shortened, '缩短视口的发送按钮', true);
      await page.screenshot({ path: path.join(output, `reply-layout-short-${viewport.width}.png`) });
      await close.click();
      await waitDock(page, false);
      await page.waitForFunction(() => document.activeElement?.matches('.composer-input'));
      assert.equal(await composer.innerText(), '收起问题时编辑的普通消息草稿');
      if (plainPc) {
        await checkTouchTarget(reopen, shortened, '短窗展开问题按钮');
        // 将光标留在行首，区分还原选区和只把焦点移回末尾。
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home');
        assert.equal(await composer.evaluate(() => getSelection().focusOffset), 0, '展开问题前核对草稿光标位置');
        assert.equal(scenarioPosts().length, 0, '键鼠收起问题和缩窗不提交草稿或答案');
      } else {
        await visibleBounds(reopen, shortened, '缩短视口的展开按钮', true);
        await visibleBounds(page.getByRole('button', { name: '发送消息', exact: true }), shortened, '缩短视口的普通发送按钮', true);
        await page.screenshot({ path: path.join(output, `reply-layout-minimized-short-${viewport.width}.png`) });
        await composer.blur();
        await page.waitForFunction(() => !document.querySelector('.composer-region.keyboard-open'));
      }
      await reopen.click();
      await waitDock(page, true);
      assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
      await page.setViewportSize(viewport);
      await visibleBounds(footer, viewport, '恢复视口的问题回复栏');

      await submit.click();
      const failure = page.getByText('合成回复失败，请保留答案后重试。', { exact: true });
      await failure.waitFor();
      assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
      assert.equal(await dock.evaluate(element => element.inert), true, '失败后继续保留回复模式');
      await visibleBounds(submit, viewport, '失败后的重试发送按钮', true);
      if (isMobile) {
        await close.tap();
        await waitDock(page, false);
        await composer.tap();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
        assert.equal(await composer.evaluate(() => getSelection().focusOffset), '收起问题时编辑的普通消息草稿'.length, '展开问题前核对草稿光标位置');
        await reopen.tap();
        await waitDock(page, true);
        await failure.waitFor();
        assert.equal(await answer.inputValue(), '收起和键盘变化后仍保留这份合成答案');
        await answer.tap();
        await page.setViewportSize(shortened);
        await page.locator('.composer-region.question-mode.keyboard-open textarea:focus').waitFor();
        await checkTouchTarget(submit, shortened, '短屏重试发送按钮');
        assert.equal(scenarioPosts().length, 1, '收起、重新展开和键盘变化不重发回复');
        await submit.tap();
      } else if (plainPc) {
        await answer.click();
        await page.setViewportSize(shortened);
        await page.keyboard.press('Tab');
        await checkTouchTarget(page.locator('.composer-region:not(.keyboard-open) .interaction-submit:focus'), shortened, '短窗 Tab 聚焦的重试按钮');
        assert.equal(scenarioPosts().length, 1, '移动焦点不重发回复');
        await page.keyboard.press('Enter');
      } else {
        await submit.click();
      }
      await waitDock(page, false);
      await page.locator('.pending-interactions.has-pending').waitFor({ state: 'hidden' });
      assert.equal(await composer.innerText(), '收起问题时编辑的普通消息草稿');
      if (isMobile || plainPc) {
        await page.locator('.pending-interaction').waitFor({ state: 'detached' });
        await page.locator('.composer-input:focus').waitFor();
        // 直接向当前焦点输入，避免重新聚焦掩盖问题面板退场时丢失的焦点。
        await page.keyboard.insertText(plainPc ? '这是' : '，继续写');
        assert.equal(await composer.innerText(), plainPc ? '这是收起问题时编辑的普通消息草稿' : '收起问题时编辑的普通消息草稿，继续写');
        await visibleBounds(composer, shortened, '回复成功后的普通输入框');
        await checkTouchTarget(page.getByRole('button', { name: '发送消息', exact: true }), shortened, '回复成功后的普通发送按钮');
      }
      const writes = scenarioPosts();
      assert.equal(writes.length, 2, '仅主动提交和重试各一次，收起、展开、缩短视口不提交消息');
      for (const call of writes) {
        assert.equal(call.path, `/api/threads/${thread.id}/interactions/${interaction.id}`);
        assert.equal(call.contract, '2');
        assert.deepEqual(call.input, { answers: { choice: ['收起和键盘变化后仍保留这份合成答案'] } });
      }
    } catch (error) {
      result.status = 'failed'; result.error = error.stack || String(error);
      result.layout = await page.locator('.interaction-reopen, .pending-interaction, .pending-interactions, .composer-support, .composer-region, .composer-dock').evaluateAll(elements => elements.map(element => ({
        className: element.className, rect: element.getBoundingClientRect().toJSON(),
        height: getComputedStyle(element).height, maxHeight: getComputedStyle(element).maxHeight,
        flex: getComputedStyle(element).flex, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
      })));
      console.error(`${scenario} ${viewport.width}: ${result.error}`);
    } finally {
      await page.screenshot({ path: path.join(output, `${newChat || shortQuestions ? scenario : 'reply-layout-result'}-${viewport.width}.png`) });
      results.push(result);
      await context.close();
      console.log(`${result.status}: ${scenario} ${viewport.width}x${viewport.height}`);
    }
   }
  }
} finally {
  fs.writeFileSync(path.join(output, 'reply-layout-report.json'), JSON.stringify({
    environment: 'Docker Chromium; synthetic HTTP/SSE and reply capability only; no official control verification', results, errors, calls,
  }, null, 2));
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
assert.deepEqual(errors, [], '问题布局回归不能产生未处理异常');
assert.equal(results.filter(result => result.status === 'failed').length, 0, '问题布局回归失败，查看reply-layout-report.json');
console.log(`Docker reply layout regression: ${results.length} passed; artifacts: ${output}`);
