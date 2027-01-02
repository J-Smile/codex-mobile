import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const root = path.resolve('dist/mobile');
const output = path.resolve(process.argv[2]);
const signed = new Set();
const approvals = [];
let cancelled, loginAttempts;
let clients = [];
const errors = [], results = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://' + request.headers.host);
  const json = (body, status = 200) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
  const redirect = location => { response.writeHead(303, { location }); response.end(); };
  const done = () => { response.writeHead(204); response.end(); };
  if (url.pathname === '/relay/auth/config') return json({ webOrigin, loginOrigin, githubEnabled: true });
  if (url.origin === webOrigin && url.pathname === '/relay/auth/web') return redirect(accountUrl + '#authorize=web-flow');
  // 只模拟回调结果。首次取消，重试成功后仍需用户确认才能进入工作区。
  if (url.origin === loginOrigin && url.pathname === '/relay/auth/github/start' && url.searchParams.get('flow') === 'web-flow') {
    if (++loginAttempts === 1) return redirect(accountUrl + '#authorize=web-flow&error=cancelled');
    signed.add(loginOrigin);
    return redirect(accountUrl + '#authorize=web-flow');
  }
  if (url.origin === webOrigin && url.pathname === '/relay/auth/complete/web-flow' && approvals.includes('web-flow')) {
    signed.add(webOrigin);
    return redirect(webOrigin + '/');
  }
  if (url.pathname === '/relay/account') {
    if (request.method === 'DELETE') { signed.clear(); return done(); }
    return signed.has(url.origin) ? json({ id: 'synthetic', name: '合成账号', desktops: [] }) : json({}, 401);
  }
  if (url.pathname === '/relay/account/login') return json({ github: 'synthetic', clients });
  if (request.method === 'DELETE' && url.pathname.startsWith('/relay/account/clients/')) {
    clients = clients.filter(client => client.id !== url.pathname.split('/').at(-1));
    return done();
  }
  if (url.origin === loginOrigin && signed.has(loginOrigin) && url.pathname.startsWith('/relay/auth/approve/')) {
    const id = url.pathname.split('/').at(-1);
    if (cancelled === id || approvals.includes(id)) return json({}, 410);
    if (request.method === 'DELETE') { cancelled = id; return done(); }
    if (request.method === 'POST') {
      approvals.push(id);
      return json({ redirect: id === 'web-flow' ? webOrigin + '/relay/auth/complete/web-flow' : null });
    }
    return json(id === 'web-flow' ? { kind: 'web', name: webOrigin } : { kind: 'desktop', name: '等待登录的合成电脑' });
  }
  if (url.pathname.startsWith('/relay/')) return json({}, 404);
  const file = path.join(root, ['/', '/account', '/legacy-login'].includes(url.pathname) ? 'index.html' : url.pathname);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { response.writeHead(404); return response.end(); }
  response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
  const bytes = fs.readFileSync(file);
  response.end(file.endsWith('index.html') ? bytes.toString().replace('<head>', '<head><meta name="codex-mobile-relay">') : bytes);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const webOrigin = 'http://codex.localhost:' + server.address().port;
const loginOrigin = 'http://login.localhost:' + server.address().port;
const accountUrl = loginOrigin + '/account';
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  for (const viewport of [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }]) {
    signed.clear();
    approvals.length = 0;
    cancelled = '';
    loginAttempts = 0;
    clients = [{ id: 'current', name: '当前合成浏览器', current: true, expiresAt: Date.now() + 60000 }, { id: 'other', name: '另一合成浏览器', current: false, expiresAt: Date.now() + 60000 }];
    const mobile = viewport.width < 1000;
    const context = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, reducedMotion: 'reduce' });
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route('**/*', route => [webOrigin, loginOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const page = await context.newPage();
    try {
      await page.goto(webOrigin + '/?thread=synthetic-chat&workspace=desktop&client=native');
      const login = page.getByRole('link', { name: '使用 GitHub 登录' });
      await login.waitFor();
      assert.equal(page.url(), accountUrl);
      assert.equal(await login.getAttribute('href'), loginOrigin + '/relay/auth/github/start?flow=web-flow');
      assert.equal(await page.locator('input[type=password]').count(), 0);
      await login.click();
      await page.getByRole('alert').filter({ hasText: '已取消 GitHub 登录' }).waitFor();
      await login.click();
      await page.getByText(webOrigin, { exact: true }).waitFor();
      assert.equal(signed.has(webOrigin), false);
      await page.getByRole('button', { name: '继续', exact: true }).click();
      await page.waitForURL(webOrigin + '/?thread=synthetic-chat');
      await page.getByRole('heading', { name: '电脑', exact: true }).waitFor();
      assert.equal(await page.locator('html[data-desktop-client]').count(), 0);
      await page.getByRole('link', { name: '账号管理' }).click();
      await page.getByText('GitHub · synthetic', { exact: true }).waitFor();
      assert.equal(page.url(), accountUrl);
      // 保留已打开的账号页，模拟浏览器在同一标签接到扫码授权地址。
      await page.goto(accountUrl + '#authorize=synthetic-flow');
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).waitFor();
      await page.getByText('等待登录的合成电脑', { exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, '');
      await page.reload();
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).click();
      await page.getByText('电脑已登录，请返回 Codex Mobile 客户端。').waitFor();
      assert.equal(page.url(), accountUrl);
      assert.deepEqual(approvals, ['web-flow', 'synthetic-flow']);
      await page.getByRole('button', { name: '退出此设备', exact: true }).click();
      await page.getByText('另一合成浏览器', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(clients.length, 1);
      await page.screenshot({ path: path.join(output, `account-login-${viewport.width}.png`) });
      await page.goto(webOrigin + '/');
      await page.getByRole('heading', { name: '电脑', exact: true }).waitFor();
      assert.equal(await page.locator('html').evaluate(node => node.hasAttribute('data-desktop-workspace')), !mobile);
      assert.equal(new URL(page.url()).search, '');
      await page.goto(accountUrl + '#authorize=cancel-flow');
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('button', { name: '确认登录并开启远程访问' }).waitFor({ state: 'detached' });
      assert.equal(cancelled, 'cancel-flow');
      const otherTab = await context.newPage();
      await otherTab.goto(accountUrl);
      await otherTab.getByRole('button', { name: '退出账号', exact: true }).waitFor();
      await page.getByRole('button', { name: '退出当前设备', exact: true }).click();
      await login.waitFor();
      await otherTab.getByRole('link', { name: '使用 GitHub 登录' }).waitFor();
      assert.equal(signed.size, 0);
      await page.goto(webOrigin + '/');
      await login.waitFor();
      assert.equal(page.url(), accountUrl);
      assert.equal(loginAttempts, 2);
      assert.deepEqual(approvals, ['web-flow', 'synthetic-flow']);
      results.push({ viewport, passed: true });
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
} finally {
  fs.writeFileSync(path.join(output, 'account-login-report.json'), JSON.stringify({ results, errors }, null, 2));
  await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
console.log(`Account login browser regression: ${results.length} passed`);
