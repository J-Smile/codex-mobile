import { emulateDesktopHost } from './workspace-host.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import QRCode from 'qrcode';

const root=path.resolve('dist/mobile'), output=path.resolve(process.argv[2]);
let desktops, fail, removes;
let accountEvents = false, accountReads = 0;
let sourceDesktopId;
const accountStreams = new Set();
const accountDirectory = () => ({ id: 'synthetic-account', name: '验收账号', hasPasskey: false, accountEvents, sourceDesktopId, desktops });
const results=[], errors=[];
const server=http.createServer((request,response)=>{
  const url=new URL(request.url,'http://localhost');
  const json=(value,status=200)=>{response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(value));};
  if(url.pathname==='/relay/account'){ accountReads++; return json(accountDirectory()); }
  if(url.pathname==='/relay/account/events'){
    response.writeHead(200, {'content-type':'text/event-stream','cache-control':'no-store'});
    response.write('event: account\ndata: '+JSON.stringify(accountDirectory())+'\n\n');
    accountStreams.add(response);response.on('close',()=>accountStreams.delete(response));return;
  }
  if(url.pathname==='/relay/health')return json({ok:true});
  if(request.method==='DELETE'&&url.pathname.startsWith('/relay/account/desktops/')){
    removes++;const id=url.pathname.split('/').at(-1);
    return setTimeout(()=>{if(fail)return json({error:'temporary'},503);desktops=desktops.filter(row=>row.id!==id);response.writeHead(204);response.end();},150);
  }
  if (url.pathname.startsWith('/relay/mobile/') && url.pathname.endsWith('/session')) {
    const desktop = desktops.find(row => row.id === url.pathname.split('/')[3]);
    if (!desktop?.online) return json({}, 404);
    // 目录先于服务上线，保留握手等待以覆盖此时切换电脑的交互。
    return;
  }
  const file=path.join(root,url.pathname==='/'?'index.html':url.pathname);
  if(!fs.existsSync(file)){response.writeHead(404);return response.end();}
  response.setHeader('content-type',({'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png'})[path.extname(file)]||'application/octet-stream');
  let bytes=fs.readFileSync(file);if(file.endsWith('index.html'))bytes=Buffer.from(bytes.toString().replace('<head>','<head><meta name="codex-mobile-relay">'));
  response.end(bytes);
});
async function verifyOfflineDesktop(browser, viewport, desktopWorkspace = false) {
  const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
  sourceDesktopId = desktopWorkspace ? 'c'.repeat(64) : undefined;
  desktops = [{ id: a, name: '工作电脑 A', online: false, publicKey: desktopWorkspace ? a : undefined }, { id: b, name: '备用电脑 B', online: true, publicKey: b }];
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  const page = await context.newPage(); await emulateDesktopHost(page);
  page.on('pageerror', error => errors.push(String(error)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  if (desktopWorkspace) await page.addInitScript(() => { window.isTauri = true; });
  const entry = origin + '/';
  const selectionKey = 'codex-mobile-active-desktop:synthetic-account';
  try {
    await page.goto(desktopWorkspace ? entry + '?desktop=' + a : entry);
    if (!desktopWorkspace) await page.getByRole('button', { name: '工作电脑 A', exact: true }).waitFor();
    if (desktopWorkspace) {
      assert.equal(await page.locator('.relay-entry, .relay-return-local').count(), 0);
      assert.equal(await page.getByRole('button', { name: '添加电脑', exact: true }).count(), 0, '桌面沿用手机管理设备的入口约定');
      assert.equal(await page.getByLabel('电脑端复制的连接链接').count(), 0);
    }
    await page.evaluate(async ({ rows, selectionKey, desktopWorkspace }) => {
      if (!desktopWorkspace) await new Promise((resolve, reject) => {
        const open = indexedDB.open('codex-mobile-relay:synthetic-account');
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('desktops', 'readwrite');
          for (const { id, name } of rows) tx.objectStore('desktops').put({
            id, name, publicKey: id, phone: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
          });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onabort = () => reject(tx.error);
        };
        open.onerror = () => reject(open.error);
      });
      localStorage.setItem(selectionKey, rows[0].id);
    }, { rows: desktops, selectionKey, desktopWorkspace });
    const attempts = [];
    page.on('request', request => {
      if (request.url().endsWith('/session')) attempts.push(new URL(request.url()).pathname);
    });
    await page.reload();
    const switcher = page.getByRole('button', { name: '切换电脑', exact: true });
    const retry = page.getByRole('button', { name: '重试连接', exact: true });
    await page.getByText('电脑离线', { exact: true }).waitFor();
    await page.getByRole('heading', { name: '工作电脑 A' }).waitFor();
    assert.equal(await retry.isEnabled(), true);
    assert.equal(await switcher.isEnabled(), true);
    assert.deepEqual(attempts, []);
    await page.screenshot({ path: path.join(output, 'offline-desktop-' + viewport.width + '.png'), animations: 'disabled' });
    const endpoint = origin + '/relay/mobile/' + a + '/session';
    await Promise.all([page.waitForRequest(endpoint), retry.click()]);
    await retry.waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), selectionKey), a);
    const recovered = page.waitForRequest(endpoint, { timeout: 16000 });
    desktops = desktops.map(row => ({ ...row, online: true }));
    await recovered;
    await page.getByText('正在连接电脑…', { exact: true }).waitFor();
    if (desktopWorkspace) await page.evaluate(() => { window.preservedWorkspace = true; });
    await switcher.click();
    const sheet = page.getByRole('dialog');
    if (!desktopWorkspace) await sheet.getByText('正在同步互访', { exact: true }).waitFor();
    assert.equal(await sheet.getByRole('button', { name: '工作电脑 A', exact: true }).getAttribute('aria-current'), 'true');
    assert.equal(await sheet.getByRole('button', { name: '刷新电脑列表' }).count(), 0, '网页和远程工作区沿用云端目录，不显示本机刷新按钮');
    const removesBefore = removes;
    if (desktopWorkspace) {
      assert.equal(await sheet.getByRole('button', { name: /^移除 / }).count(), 0, '桌面切换面板不提供移除入口');
    } else {
      const removeButton = sheet.getByRole('button', { name: '移除 备用电脑 B', exact: true });
      await removeButton.focus();
      await page.keyboard.down('Enter');
      await sheet.getByRole('button', { name: '取消', exact: true }).click();
      assert.ok(await removeButton.evaluate(button => button === document.activeElement), '点按取消后回焦到原移除入口');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(await removeButton.getAttribute('aria-expanded'), 'false', '从展开到取消一直按住 Enter 不应重开确认');
    }
    await sheet.getByRole('button', { name: '备用电脑 B', exact: true }).click();
    await page.getByRole('heading', { name: '备用电脑 B' }).waitFor();
    assert.equal(removes, removesBefore, '切换面板中未确认移除，不应发送 DELETE');
    assert.equal(new URL(page.url()).searchParams.get('desktop'), b);
    if (desktopWorkspace) {
      assert.equal(await page.evaluate(() => window.preservedWorkspace), true);
      assert.equal(new URL(page.url()).searchParams.has('workspace'), false);
      assert.equal(new URL(page.url()).searchParams.has('client'), false);
    }
    assert.equal(await page.evaluate(key => localStorage.getItem(key), selectionKey), b);
    await page.goto(entry);
    await page.getByRole('heading', { name: '备用电脑 B' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('desktop'), b);
  } finally { await context.close(); sourceDesktopId = undefined; }
}

async function verifySameNameDesktop(browser, viewport) {
  const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
  sourceDesktopId = undefined;
  desktops = [{ id: a, name: '同名电脑', online: true }, { id: b, name: '同名电脑', online: true }];
  const labels = ['同名电脑 · aaaaaaaa', '同名电脑 · bbbbbbbb'];
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  const page = await context.newPage(); await emulateDesktopHost(page);
  page.on('pageerror', error => errors.push(String(error)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const selectionKey = 'codex-mobile-active-desktop:synthetic-account';
  try {
    await page.goto(origin);
    await page.getByRole('button', { name: `移除 ${labels[0]}`, exact: true }).waitFor();
    assert.deepEqual(await page.locator('.relay-device-choice strong').allTextContents(), labels);
    await page.getByRole('button', { name: `移除 ${labels[1]}`, exact: true }).click();
    await page.getByText(`从云账号移除「${labels[1]}」后，所有客户端都将断开这台电脑，它也不能再访问账号中的其他电脑。再次访问时需要在电脑端重新登录。电脑上的聊天和文件保留。`, { exact: true }).waitFor();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.evaluate(async ({ rows, selectionKey }) => {
      await new Promise((resolve, reject) => {
        const open = indexedDB.open('codex-mobile-relay:synthetic-account');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('desktops', 'readwrite');
          for (const { id, name } of rows) tx.objectStore('desktops').put({
            id, name, publicKey: id, phone: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
          });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onabort = () => reject(tx.error);
        };
      });
      localStorage.setItem(selectionKey, rows[0].id);
    }, { rows: desktops, selectionKey });
    await page.reload();
    await page.getByText(labels[0], { exact: true }).waitFor();
    await page.getByRole('button', { name: '切换电脑', exact: true }).click();
    const sheet = page.getByRole('dialog', { name: '切换电脑' });
    assert.deepEqual(await sheet.locator('.relay-device-choice strong').allTextContents(), labels);
    assert.equal(await sheet.getByRole('button', { name: labels[0], exact: true }).getAttribute('aria-current'), 'true');
    results.push({ id: 'UI172-1', viewport, sameNameDesktopLabels: labels, passed: true });
  } finally {
    await context.close();
    sourceDesktopId = undefined;
  }
}

await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
try {
  // 用隔离账号核对长名称与确认时过期，不向电脑提交配对。
  const accountName = 'W'.repeat(48);
  const invitation = { version: 3, name: 'M'.repeat(96), publicKey: 'ab'.repeat(32),
    ticket: 'a'.repeat(43), claim: null, expiresAt: Date.now() + 180_000 };
  const pairingPage = await browser.newPage();
  pairingPage.on('pageerror', error => errors.push(String(error)));
  try {
    await pairingPage.clock.install();
    await pairingPage.route('**/relay/account', route => route.fulfill({
      json: { ...accountDirectory(), name: accountName, desktops: [] },
    }));
    const payload = Buffer.from(JSON.stringify(invitation)).toString('base64url');
    await pairingPage.goto(`http://127.0.0.1:${server.address().port}/#pair=${payload}`);
    const sheet = pairingPage.locator('.native-sheet-content');
    await sheet.getByRole('heading', { name: `绑定「${invitation.name}」` }).waitFor();
    await sheet.getByText(accountName).waitFor();
    assert.equal(new URL(pairingPage.url()).hash, '');
    const confirm = sheet.getByRole('button', { name: '确认绑定并允许互访' });
    for (const viewport of [{ width: 320, height: 568 }, { width: 1280, height: 900 }, { width: 874, height: 402 }]) {
      await pairingPage.setViewportSize(viewport);
      await confirm.scrollIntoViewIfNeeded();
      assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `绑定说明横向溢出 ${viewport.width}`);
    }
    await pairingPage.clock.fastForward(181_000);
    await confirm.click();
    const feedback = sheet.locator('.relay-picker-feedback:focus');
    await feedback.waitFor();
    assert.match(await feedback.innerText(), /二维码已过期/);
    assert.equal(await confirm.count(), 0);
    await sheet.getByRole('button', { name: '关闭设备列表' }).click();
    await pairingPage.getByRole('dialog').waitFor({ state: 'hidden' });
    results.push({ pairingExpiry: true, passed: true });
  } finally { await pairingPage.close(); }

  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const current = { id: 'a'.repeat(64), name: '工作电脑 A', online: true, publicKey: 'a'.repeat(64) };
    const target = { id: 'b'.repeat(64), name: '备用电脑 B', online: true };
    desktops = [current, target];
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
    page.on('pageerror', error => errors.push(String(error)));
    const pairingRequests = [];
    page.on('request', request => {
      const { pathname } = new URL(request.url());
      if (request.method() !== 'POST' || !pathname.startsWith('/relay/')) return;
      if (pathname !== `/relay/mobile/${current.id}/session`) pairingRequests.push(pathname);
    });
    try {
      await page.goto(origin);
      await page.getByRole('button', { name: current.name, exact: true }).waitFor();
      await page.evaluate(({ id, name, publicKey }) => new Promise((resolve, reject) => {
        const open = indexedDB.open('codex-mobile-relay:synthetic-account');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('desktops', 'readwrite');
          tx.objectStore('desktops').put({ id, name, publicKey, phone: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) } });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onabort = () => reject(tx.error);
        };
      }), current);
      await Promise.all([
        page.waitForRequest(`${origin}/relay/mobile/${current.id}/session`),
        page.goto(`${origin}/?desktop=${current.id}`),
      ]);
      const heading = page.getByRole('heading', { name: current.name, exact: true });
      const switcher = page.getByRole('button', { name: '切换电脑', exact: true });
      const sheet = page.getByRole('dialog', { name: '切换电脑' });
      const choice = sheet.getByRole('button', { name: target.name, exact: true });
      await heading.waitFor();
      assert.equal(await page.evaluate(() => document.visibilityState), 'visible');
      await page.evaluate(() => {
        window.cameraStarts = 0;
        navigator.mediaDevices.getUserMedia = async () => {
          window.cameraStarts++;
          throw new DOMException('模拟拒绝取景', 'NotAllowedError');
        };
      });
      await switcher.focus();
      await page.keyboard.down('Enter');
      await sheet.locator('.native-sheet-handle:focus').waitFor();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await sheet.locator('.native-sheet-panel').evaluate(panel =>
        !panel.inert && !!panel.querySelector('.native-sheet-handle:focus')), '按住 Enter 打开远程设备列表后，抓手不会误关面板');
      await choice.getByText('未开启远程访问').waitFor();
      // 静态资源经 Service Worker 转发，在上下文拦住首次组件导入，保留真实扫码库。
      const pending = Promise.withResolvers();
      await page.context().route(/\/assets\/QrConnect-[^/]+\.js$/, route => pending.resolve(route), { times: 1 });
      await choice.click();
      const timeout = AbortSignal.timeout(10_000);
      timeout.addEventListener('abort', () => pending.reject(new Error('未拦到首次 QrConnect 脚本请求')));
      const script = await pending.promise;
      const scanTarget = sheet.getByRole('button', { name: `扫码配对「${target.name}」` });
      await scanTarget.waitFor();
      assert.equal(await page.locator('.scanner-backdrop').count(), 0);
      await sheet.getByRole('button', { name: viewport.width === 402 ? '关闭面板' : '关闭设备列表', exact: true }).focus();
      await page.keyboard.down('Enter');
      await sheet.waitFor({ state: 'hidden' });
      assert.ok(await switcher.evaluate(button => button === document.activeElement), '关闭设备列表后回到切换电脑');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(await sheet.count(), 0, '回焦时仍按住 Enter 不会重开设备列表');
      await script.continue();
      // 等同一模块完成求值和 Vue 更新，避免在下载刚放行时就断言没有弹窗。
      await page.evaluate(async url => {
        await import(url);
        await new Promise(requestAnimationFrame);
      }, script.request().url());
      assert.equal(await heading.isVisible(), true);
      assert.equal(await switcher.getAttribute('aria-expanded'), 'false');
      assert.equal(new URL(page.url()).searchParams.get('desktop'), current.id);
      assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-active-desktop:synthetic-account')), current.id);
      assert.equal(await page.locator('.scanner-backdrop, #binding-title').count(), 0);
      assert.equal(await page.evaluate(() => window.cameraStarts), 0);
      assert.deepEqual(pairingRequests, []);

      assert.ok(await switcher.evaluate(button => button === document.activeElement), '迟到的扫码组件不抢走入口焦点');
      await page.keyboard.press('Enter');
      await sheet.locator('.native-sheet-handle:focus').waitFor();
      await choice.click();
      await scanTarget.waitFor();
      const scanner = page.getByRole('dialog', { name: '扫码连接' });
      const scannerClose = scanner.getByRole('button', { name: '关闭扫码', exact: true });
      const retryCamera = scanner.getByRole('button', { name: '重试相机' });
      await scannerClose.waitFor();
      await retryCamera.waitFor();
      assert.ok(await scannerClose.evaluate(button => button === document.activeElement), '扫码打开后关闭按钮获焦');
      await page.keyboard.press('Escape');
      await scanner.waitFor({ state: 'detached' });
      await choice.focus();
      await page.keyboard.down('Enter');
      await scannerClose.waitFor();
      await retryCamera.waitFor();
      assert.ok(await scannerClose.evaluate(button => button === document.activeElement), '按 Enter 打开扫码后关闭按钮获焦');
      const cameraStartsAfterOpen = await page.evaluate(() => window.cameraStarts);
      await page.keyboard.down('Enter');
      await scanner.waitFor();
      assert.ok(await scanner.isVisible(), '按住 Enter 打开后扫码窗保持打开');
      assert.ok(await scannerClose.evaluate(button => button === document.activeElement), '重复 Enter 不移走关闭按钮焦点');
      assert.equal(await page.evaluate(() => window.cameraStarts), cameraStartsAfterOpen, '重复 Enter 不重启取景');
      await page.keyboard.up('Enter');
      await page.keyboard.down('Enter');
      await scanner.waitFor({ state: 'detached' });
      assert.ok(await choice.evaluate(button => button === document.activeElement), '关闭扫码后焦点回到待配对电脑');
      await page.keyboard.down('Enter');
      assert.equal(await scanner.count(), 0, '关闭扫码后的重复 Enter 不重新打开扫码窗');
      assert.equal(await page.evaluate(() => window.cameraStarts), cameraStartsAfterOpen, '关闭回焦后的重复 Enter 不增加取景次数');
      await page.keyboard.up('Enter');
      await scanTarget.click();
      await retryCamera.waitFor();
      assert.ok((await page.evaluate(() => window.cameraStarts)) > cameraStartsAfterOpen, '重新打开扫码后再次启动取景');
      const other = { ...invitation, name: '其他电脑 C', expiresAt: Date.now() + 180_000 };
      const payload = Buffer.from(JSON.stringify(other)).toString('base64url');
      await scanner.getByLabel('选择二维码图片').setInputFiles({
        name: 'other.png', mimeType: 'image/png', buffer: await QRCode.toBuffer(`${origin}/#pair=${payload}`),
      });
      await scanner.getByText(`请扫描「${target.name}」的云连接二维码。`).waitFor();
      assert.equal(await page.locator('#binding-title').count(), 0);
      assert.deepEqual(pairingRequests, []);
      results.push({ viewport, pairingImportCancelled: true, wrongDesktopRejected: true, passed: true });

      // 只替换取流入口，由实际扫码库负责播放、停轨和解绑视频。
      const tracks = await page.evaluateHandle(() => {
        const acquired = [];
        navigator.mediaDevices.getUserMedia = async () => {
          const canvas = document.createElement('canvas');
          const context = canvas.getContext('2d');
          const stream = canvas.captureStream(5);
          const [track] = stream.getVideoTracks();
          acquired.push(track);
          function draw() {
            if (track.readyState === 'ended') return;
            context.fillRect(0, 0, canvas.width, canvas.height);
            requestAnimationFrame(draw);
          }
          draw();
          return stream;
        };
        return acquired;
      });
      const trackStates = () => tracks.evaluate(items => items.map(track => track.readyState));
      const readyVideo = scanner.locator('.scanner-preview.is-ready video');
      await retryCamera.click();
      await readyVideo.waitFor();
      assert.deepEqual(await trackStates(), ['live']);
      const [picker] = await Promise.all([
        page.waitForEvent('filechooser'),
        scanner.getByRole('button', { name: '从相册选择' }).click(),
      ]);
      assert.deepEqual(await trackStates(), ['ended'], '打开相册时已经停轨');
      await picker.setFiles([]);
      await retryCamera.waitFor();
      assert.deepEqual(await trackStates(), ['ended'], '空选择返回后等待用户手动重试');

      for (const start of [retryCamera, scanTarget]) {
        await start.click();
        // 停止时库会从流中移除轨道，须在取景中保留原轨道才能核实它已结束。
        const preview = await readyVideo.evaluateHandle(video => ({
          video, track: video.srcObject.getVideoTracks()[0],
        }));
        assert.ok(await preview.evaluate(({ video }) => !video.paused && video.videoWidth > 0));
        assert.equal(await preview.evaluate(({ track }) => track.readyState), 'live');
        if (start === retryCamera) {
          const tracksAfterRetry = await trackStates();
          assert.deepEqual(tracksAfterRetry, ['ended', 'live'], '手动重试只取一次新流');
          results.push({ viewport, emptyAlbumRetry: true, tracksAfterRetry, passed: true });
        }
        await scanner.getByRole('button', { name: '关闭扫码' }).click();
        await scanner.waitFor({ state: 'detached' });
        assert.equal(await preview.evaluate(({ track }) => track.readyState), 'ended');
        assert.ok(await preview.evaluate(({ video }) => video.srcObject === null));
        await preview.dispose();
        await scanTarget.waitFor();
        assert.equal(await page.locator('#binding-title').count(), 0);
        assert.deepEqual(pairingRequests, []);
      }
      await tracks.dispose();
      results.push({ viewport, scannerTracksStopped: true, passed: true });
    } finally { await page.close(); }
  }

  for(const viewport of [{width:402,height:874},{width:874,height:402},{width:1280,height:900}]){
    desktops=[{id:'a'.repeat(64),name:'待配对电脑',online:false},{id:'b'.repeat(64),name:'另一台电脑',online:true}];fail=true;removes=0;
    const context=await browser.newContext({viewport}),page=await context.newPage();page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const otherContext=await browser.newContext({viewport}),otherPage=await otherContext.newPage();
    otherPage.on('pageerror',e=>errors.push(String(e)));
    await otherPage.goto(`http://127.0.0.1:${server.address().port}/`);
    await otherPage.getByRole('button',{name:'移除 待配对电脑',exact:true}).waitFor();
    const removeButton = page.getByRole('button',{name:'移除 待配对电脑',exact:true});
    await removeButton.focus();
    await page.keyboard.down('Enter');
    await page.getByRole('button',{name:'从云账号移除',exact:true}).waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.equal(await page.getByRole('button',{name:'从云账号移除',exact:true}).count(),1, '持续按 Enter 不应关闭移除确认');
    assert.equal(removes,0);
    await page.getByRole('button',{name:'取消',exact:true}).focus();
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '移除 待配对电脑');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.equal(await page.getByRole('button',{name:'从云账号移除',exact:true}).count(),0, '取消回焦时持续按 Enter 不应重新展开确认');
    assert.equal(removes,0);
    await page.keyboard.press('Enter');
    await page.getByRole('button',{name:'从云账号移除',exact:true}).waitFor();
    assert.equal(await page.getByText('仅移除此手机配对',{exact:true}).count(),0);
    await page.getByRole('button',{name:'从云账号移除',exact:true}).click();
    await page.getByText('无法从云账号移除这台电脑，请重试。',{exact:true}).waitFor();
    assert.equal(removes,1);assert.equal(await page.locator('.relay-device-entry').count(),2);
    fail=false;await page.getByRole('button',{name:'从云账号移除',exact:true}).click();
    await page.getByRole('button',{name:'移除 待配对电脑',exact:true}).waitFor({state:'detached'});
    assert.equal(removes,2);assert.equal(await page.locator('.relay-device-entry').count(),1);
    await otherPage.getByRole('button',{name:'移除 待配对电脑',exact:true}).waitFor({state:'detached',timeout:15000});
    assert.equal(await otherPage.locator('.relay-device-entry').count(),1);
    await otherContext.close();
    await page.reload();await page.getByRole('button',{name:'移除 另一台电脑',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'移除 待配对电脑',exact:true}).count(),0);
    await page.getByRole('button',{name:'移除 另一台电脑',exact:true}).click();
    assert.equal(await page.locator('.relay-brand img').evaluate(image=>image.complete&&image.naturalWidth>0),true);
    await page.screenshot({path:path.join(output,`relay-removal-${viewport.width}.png`)});
    await context.close();
    await verifyOfflineDesktop(browser, viewport);
    results.push({viewport,passed:true,removes,offlineSelection:true});
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }, { width: 874, height: 402 }]) await verifySameNameDesktop(browser, viewport);
  const desktopViewport = { width: 1440, height: 900 };
  await verifyOfflineDesktop(browser, desktopViewport, true);
  results.push({ id: 'RELAY-010', viewport: desktopViewport, passed: true, desktopWorkspace: true });
  accountEvents = true;
  sourceDesktopId = 'a'.repeat(64);
  const target = { id: 'b'.repeat(64), name: '已配对电脑', online: false };
  const original = { id: 'c'.repeat(64), name: '当前电脑', online: false, publicKey: 'c'.repeat(64) };
  desktops = [original, target];
  const desktopContext = await browser.newContext({ viewport: desktopViewport });
  try {
    const page = await desktopContext.newPage();
    await page.addInitScript(() => { window.isTauri = true; });
    page.on('pageerror', error => errors.push(String(error)));
    const entry = 'http://127.0.0.1:' + server.address().port + '/?desktop=' + original.id;
    const connected = page.waitForResponse(response => response.url().endsWith('/relay/account/events'));
    await page.goto(entry);
    await connected;
    await page.getByRole('button', { name: '切换电脑', exact: true }).click();
    await page.getByRole('dialog', { name: '切换电脑' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: '其他电脑' }).count(), 0);
    const choice = page.getByRole('button', { name: target.name, exact: true });
    await page.getByText('未开启远程访问', { exact: true }).waitFor();
    await choice.click();
    const hint = page.getByText(/客户端登录账号并开启远程访问/);
    await hint.waitFor();
    await page.screenshot({ path: path.join(output, 'relay-access-pending.png') });
    desktops = [original, { ...target, publicKey: target.id }];
    for (const stream of accountStreams) stream.write('event: account\ndata: ' + JSON.stringify(accountDirectory()) + '\n\n');
    await hint.waitFor({ state: 'detached' });
    assert.equal(await page.getByText('未开启远程访问', { exact: true }).count(), 0);
    await choice.click();
    await page.getByRole('heading', { name: target.name }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('desktop'), target.id);
    results.push({ id: 'RELAY-014', passed: true, desktopDirectoryUpdated: true });
  } finally {
    await desktopContext.close();
    sourceDesktopId = undefined;
  }
  for (const viewport of [{ width: 402, height: 874 }, { width: 1280, height: 900 }]) {
    accountEvents = true; accountReads = 0;
    desktops = [{ id: 'a'.repeat(64), name: '实时电脑', online: true }];
    const context = await browser.newContext({ viewport });
    const page = await context.newPage(); await emulateDesktopHost(page);
    page.on('pageerror', error => errors.push(String(error)));
    try {
      await page.clock.install();
      // 先等上一页的连接退出。初始目录也能显示在线，需单独等本页的订阅响应。
      await Promise.all(Array.from(accountStreams, stream => once(stream, 'close', { signal: AbortSignal.timeout(5_000) })));
      const connected = page.waitForResponse(response => response.url().endsWith('/relay/account/events') && response.status() === 200);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await connected;
      await page.getByText('在线', { exact: true }).waitFor();
      assert.equal(accountStreams.size, 1);
      const [stream] = accountStreams;
      desktops[0].online = false;
      stream.write('event: account\ndata: ' + JSON.stringify(accountDirectory()) + '\n\n');
      await page.getByText('离线', { exact: true }).waitFor();
      await page.clock.runFor(60_000);
      assert.equal(accountReads, 1, '健康设备订阅只在初始化读取一次账号，没有十秒轮询');
      desktops[0].online = true;
      stream.write('event: account\ndata: ' + JSON.stringify(accountDirectory()) + '\n\n');
      await page.getByText('在线', { exact: true }).waitFor();
      await page.screenshot({ path: path.join(output, 'realtime-devices-' + viewport.width + '.png') });
      results.push({ id: 'READ-046', viewport, passed: true, accountReads, activeSubscriptions: accountStreams.size });
    } finally { await context.close(); }
  }
} finally {
  fs.writeFileSync(path.join(output,'relay-removal-report.json'),JSON.stringify({results,errors},null,2));
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
assert.deepEqual(errors,[]);console.log(`Relay removal: ${results.length} passed`);
