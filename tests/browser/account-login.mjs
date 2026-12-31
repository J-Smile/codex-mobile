import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const root = path.resolve('dist/mobile');
const output = path.resolve(process.argv[2]);
let signed = false, cancelled = false;
let clients = [];
let origin;
const errors = [], results = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const json = (body, status = 200) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
  if (url.pathname === '/relay/auth/config') return json({ webOrigin: origin, loginOrigin: origin, githubEnabled: true });
  if (url.pathname === '/relay/account') {
    if (request.method === 'DELETE') { signed = false; response.writeHead(204); return response.end(); }
    return signed ? json({ id: 'synthetic', name: '合成账号', desktops: [] }) : json({}, 401);
  }
  if (url.pathname === '/relay/account/login') return json({ github: 'synthetic', clients });
  if (url.pathname.startsWith('/relay/account/clients/')) { clients = clients.filter(client => client.id !== url.pathname.split('/').at(-1)); return json({}); }
  if (url.pathname === '/relay/auth/approve/synthetic-flow') {
    if (request.method === 'DELETE') { cancelled = true; return json({}); }
    if (cancelled) return json({}, 410);
    return json(request.method === 'POST' ? { redirect: null } : { kind: 'desktop', name: '等待登录的合成电脑' });
  }
  if (url.pathname === '/relay/auth/web') { response.writeHead(302, { location: '/account' }); return response.end(); }
  if (url.pathname.startsWith('/relay/')) return json({}, 404);
  const file = path.join(root, ['/', '/account', '/legacy-login'].includes(url.pathname) ? 'index.html' : url.pathname);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { response.writeHead(404); return response.end(); }
  response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
  const bytes = fs.readFileSync(file);
  response.end(file.endsWith('index.html') ? bytes.toString().replace('<head>', '<head><meta name="codex-mobile-relay">') : bytes);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }]) {
    signed = false; cancelled = false;
    clients = [{ id: 'current', name: '当前合成浏览器', current: true, expiresAt: Date.now() + 60000 }, { id: 'other', name: '另一合成浏览器', current: false, expiresAt: Date.now() + 60000 }];
    const mobile = viewport.width < 1000;
    const context = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    try {
      await page.goto(origin + '/account');
      await page.getByRole('link', { name: '使用 GitHub 登录' }).waitFor();
      assert.equal(await page.locator('input[type=password]').count(), 0);
      signed = true;
      // 保留已打开的账号页，模拟浏览器在同一标签接到扫码授权地址。
      await page.goto(origin + '/account#authorize=synthetic-flow');
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).waitFor();
      assert.equal(new URL(page.url()).hash, '');
      await page.reload();
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).click();
      await page.getByText('电脑已登录，请返回 Codex Mobile 客户端。').waitFor();
      await page.getByRole('button', { name: '退出此设备', exact: true }).click();
      await page.getByText('另一合成浏览器', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(clients.length, 1);
      await page.screenshot({ path: path.join(output, `account-login-${viewport.width}.png`) });
      await page.goto(origin + '/');
      await page.getByRole('heading', { name: '电脑', exact: true }).waitFor();
      assert.equal(await page.locator('html').evaluate(node => node.hasAttribute('data-desktop-workspace')), !mobile);
      assert.equal(new URL(page.url()).search, '');
      await page.goto(origin + '/account#authorize=synthetic-flow');
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).waitFor({ state: 'detached' });
      assert.equal(cancelled, true);
      const otherTab = await context.newPage();
      await otherTab.goto(origin + '/account');
      await otherTab.getByRole('button', { name: '退出账号', exact: true }).waitFor();
      await page.getByRole('button', { name: '退出当前设备', exact: true }).click();
      await page.getByRole('link', { name: '使用 GitHub 登录' }).waitFor();
      await otherTab.getByRole('link', { name: '使用 GitHub 登录' }).waitFor();
      assert.equal(signed, false);
      results.push({ viewport, passed: true });
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
} finally {
  fs.writeFileSync(path.join(output, 'account-login-report.json'), JSON.stringify({ results, errors }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
console.log(`Account login browser regression: ${results.length} passed`);
