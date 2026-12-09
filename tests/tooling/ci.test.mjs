import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkRelease, compareVersions, publishRelease, readPackages, renderSummary, failureExcerpt } from '../../scripts/ci.mjs';

const context = {
  version: '0.5.1', tag: 'v0.5.1', sha: 'a'.repeat(40), repository: 'example/mobile',
  serverUrl: 'https://github.com', runUrl: 'https://github.com/example/mobile/actions/runs/12', publish: true,
};
const provenance = `源码：\`${context.sha}\`\n原始 CI：${context.runUrl}`;
const digest = data => `sha256:${createHash('sha256').update(data).digest('hex')}`;

function packages(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ci-packages-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const suffix of ['windows-x64.zip', 'windows-x64-setup.exe', 'macos-arm64.zip', 'macos-arm64-setup.dmg']) {
    const name = `codex-mobile-${context.version}-${suffix}`;
    const data = Buffer.from(`isolated package: ${name}`);
    fs.writeFileSync(path.join(directory, name), data);
    fs.writeFileSync(path.join(directory, `${name}.sha256`), `${digest(data).slice(7)}  ${name}\n`);
  }
  return directory;
}

function githubFixture(t) {
  for (const [key, value] of Object.entries({ GITHUB_REPOSITORY: context.repository, GITHUB_API_URL: 'https://api.github.com', GH_TOKEN: 'isolated-test-token' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const state = { release: null, published: [], tag: null, calls: [], failUpload: null, uploads: new Map() };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    const route = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, '');
    const method = options.method;
    state.calls.push({ method, route });
    if (url.hostname === 'uploads.github.com' && method === 'POST') {
      const name = url.searchParams.get('name');
      if (state.failUpload === name) {
        state.failUpload = null;
        return new Response('upload interrupted', { status: 503 });
      }
      const asset = { id: state.calls.length, name, state: 'uploaded', size: options.body.length, digest: digest(options.body) };
      state.uploads.set(name, options.body);
      state.release.assets.push(asset);
      return Response.json(asset, { status: 201 });
    }
    if (route === `releases/tags/${context.tag}` && method === 'GET') {
      return state.release && !state.release.draft ? Response.json(state.release) : new Response('Not Found', { status: 404 });
    }
    if (route === `git/ref/tags/${context.tag}`) {
      return state.tag ? Response.json(state.tag) : new Response('Not Found', { status: 404 });
    }
    if (route === 'releases' && method === 'GET') {
      const releases = [...state.published, ...(state.release?.draft ? [state.release] : [])];
      const start = (Number(url.searchParams.get('page')) - 1) * 100;
      return Response.json(releases.slice(start, start + 100));
    }
    if (route === 'releases' && method === 'POST') {
      state.release = { ...JSON.parse(options.body), id: 7, assets: [], html_url: 'https://github.com/example/mobile/releases/tag/v0.5.1',
        upload_url: 'https://uploads.github.com/repos/example/mobile/releases/7/assets{?name,label}' };
      return Response.json(state.release, { status: 201 });
    }
    if (route === 'releases/7' && method === 'GET') return Response.json(state.release);
    if (route === 'releases/7' && method === 'PATCH') {
      Object.assign(state.release, JSON.parse(options.body));
      return Response.json(state.release);
    }
    if (route.startsWith('releases/assets/') && method === 'DELETE') {
      const id = Number(route.split('/').at(-1));
      state.release.assets = state.release.assets.filter(asset => asset.id !== id);
      return new Response(null, { status: 204 });
    }
    throw new Error(`未预期的 GitHub 请求：${method} ${url}`);
  });
  return state;
}

test('发布前检查严格区分 GitHub 查询失败和版本不存在', async t => {
  const state = githubFixture(t);
  await checkRelease(context);
  assert.ok(state.calls.every(call => call.method === 'GET'));
  t.mock.method(globalThis, 'fetch', async () => new Response('rate limit exceeded', { status: 403 }));
  await assert.rejects(checkRelease(context), /HTTP 403.*rate limit/);
});

test('正式版本按数值比较，拒绝重复、较旧版本和标签源码冲突', async t => {
  assert.equal(compareVersions('v0.5.10', 'v0.5.9'), 1);
  assert.equal(compareVersions('v1.0.0', 'v0.99.99'), 1);
  const state = githubFixture(t);
  state.published = [{ tag_name: 'v0.6.0', draft: false, prerelease: false, html_url: 'https://github.com/example/mobile/releases/tag/v0.6.0' }];
  await assert.rejects(checkRelease(context), /必须高于已发布的 v0.6.0/);
  state.published = [];
  state.tag = { object: { type: 'commit', sha: 'b'.repeat(40) } };
  await assert.rejects(checkRelease(context), /标签.*指向其他源码/);
  state.tag = null;
  state.release = { draft: false, html_url: 'https://github.com/example/mobile/releases/tag/v0.5.1' };
  await assert.rejects(checkRelease(context), /已发布/);
  assert.ok(state.calls.every(call => call.method === 'GET'));
});

test('不同运行的草稿不能接管，即使版本和源码相同', async t => {
  const state = githubFixture(t);
  state.release = { tag_name: context.tag, draft: true, body: provenance.replace('/12', '/11') };
  await assert.rejects(checkRelease(context), /不属于本次源码和运行/);
  await assert.rejects(publishRelease(context, packages(t), '说明'), /不属于本次源码和运行/);
  assert.ok(state.calls.every(call => call.method === 'GET'));
});

test('残缺、混入旧版本或被改写的安装包在上传前被拒绝', async t => {
  const directory = packages(t);
  const state = githubFixture(t);
  assert.equal(readPackages(directory, context.version).length, 8);
  const name = `codex-mobile-${context.version}-macos-arm64.zip`;
  const original = fs.readFileSync(path.join(directory, name));
  fs.writeFileSync(path.join(directory, name), 'changed');
  await assert.rejects(publishRelease(context, directory, '说明'), /SHA-256 校验失败/);
  fs.writeFileSync(path.join(directory, name), original);
  fs.writeFileSync(path.join(directory, 'old-version.zip'), 'old');
  assert.throws(() => readPackages(directory, context.version), /四个安装产物/);
  fs.unlinkSync(path.join(directory, 'old-version.zip'));
  fs.unlinkSync(path.join(directory, name));
  assert.throws(() => readPackages(directory, context.version), /四个安装产物/);
  assert.equal(state.calls.length, 0);
});

test('上传中断保留草稿；重试只补齐附件，全部核对后才公开', async t => {
  const state = githubFixture(t);
  const directory = packages(t);
  state.failUpload = `codex-mobile-${context.version}-windows-x64.zip.sha256`;
  await assert.rejects(publishRelease(context, directory, '用户可见的更新说明'), /HTTP 503/);
  assert.equal(state.release.draft, true);
  assert.equal(state.release.assets.length, 1);
  assert.equal(state.calls.filter(call => call.method === 'PATCH').length, 0);
  state.release.body += '\nGitHub 自动生成的提交记录';
  const url = await publishRelease(context, directory, '用户可见的更新说明');
  assert.equal(url, state.release.html_url);
  assert.equal(state.release.draft, false);
  assert.equal(state.release.assets.length, 9);
  assert.equal(state.release.target_commitish, context.sha);
  assert.ok(state.release.body.includes(provenance));
  assert.ok(state.release.body.endsWith('GitHub 自动生成的提交记录'));
  assert.equal(state.release.generate_release_notes, true);
  assert.equal(state.calls.filter(call => call.method === 'POST' && call.route === 'releases').length, 1);
  assert.equal(state.calls.filter(call => call.method === 'PATCH').length, 1);
  assert.equal(state.calls.filter(call => call.method === 'DELETE').length, 0);
});

test('静态更新清单绑定已核验的双平台 ZIP、直链、摘要和发布说明', async t => {
  const state = githubFixture(t);
  const directory = packages(t);
  await publishRelease(context, directory, '更新说明\n\n- 修复匿名 API 限流');
  const manifest = JSON.parse(state.uploads.get('update.json').toString());
  assert.equal(manifest.version, context.version);
  assert.equal(manifest.notes, '更新说明\n\n- 修复匿名 API 限流');
  assert.deepEqual(manifest.assets.map(asset => asset.name), [
    `codex-mobile-${context.version}-windows-x64.zip`,
    `codex-mobile-${context.version}-macos-arm64.zip`,
  ]);
  for (const asset of manifest.assets) {
    assert.equal(asset.url, `https://github.com/example/mobile/releases/download/v${context.version}/${asset.name}`);
    assert.equal(asset.sha256, digest(fs.readFileSync(path.join(directory, asset.name))).slice(7));
  }
  assert.equal(state.release.assets.find(asset => asset.name === 'update.json').digest,
    digest(state.uploads.get('update.json')));
  assert.equal(fs.existsSync(path.join(directory, 'update.json')), false);
});

test('清单上传失败不公开，重试只补清单且保持已核验安装包', async t => {
  const state = githubFixture(t);
  const directory = packages(t);
  state.failUpload = 'update.json';
  await assert.rejects(publishRelease(context, directory, '更新说明'), /HTTP 503/);
  assert.equal(state.release.draft, true);
  assert.equal(state.release.assets.length, 8);
  const packageIds = state.release.assets.map(asset => asset.id);
  state.calls.length = 0;
  await publishRelease(context, directory, '更新说明');
  assert.equal(state.release.draft, false);
  assert.equal(state.release.assets.length, 9);
  assert.deepEqual(state.release.assets.slice(0, 8).map(asset => asset.id), packageIds);
  assert.equal(state.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(state.calls.filter(call => call.method === 'DELETE').length, 0);
});

test('未公开标签查不到时，翻页找到原草稿并验证来源', async t => {
  const state = githubFixture(t);
  state.published = Array.from({ length: 100 }, (_, index) => ({ tag_name: `v0.4.${index}`, draft: false, prerelease: false }));
  state.release = { tag_name: context.tag, draft: true, body: provenance };
  await checkRelease(context);
  assert.ok(state.calls.every(call => call.method === 'GET'));
  state.release.body = provenance.replace('/12', '/11');
  await assert.rejects(checkRelease(context), /不属于本次源码和运行/);
});

test('发布重试确认已公开的本次产物，但不写入或覆盖正式附件', async t => {
  const state = githubFixture(t);
  const directory = packages(t);
  await publishRelease(context, directory, '说明');
  state.calls.length = 0;
  assert.equal(await publishRelease(context, directory, '说明'), state.release.html_url);
  assert.ok(state.calls.every(call => call.method === 'GET'));
  state.release.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(publishRelease(context, directory, '说明'), /附件不完整或校验值不一致/);
  assert.ok(state.calls.every(call => call.method === 'GET'));
});

test('摘要保留成功平台，重跑采用同次运行最新结果，不把跳过算通过', () => {
  const names = ['Preflight', 'Browser regression', 'Build windows-x64', 'Build macos-arm64'];
  const jobs = names.map((name, index) => ({ name, id: index + 1, run_attempt: 1, conclusion: 'success', html_url: `https://github.com/job/${index}`, steps: [] }));
  jobs[3].conclusion = 'failure';
  jobs[3].steps = [{ name: 'Native tests', conclusion: 'failure' }];
  const failed = renderSummary(jobs, context);
  assert.match(failed, /本次运行失败，未发布/);
  assert.match(failed, /Native tests/);
  assert.match(failed, /成功平台的附件仅供排查/);
  jobs[1].conclusion = 'cancelled';
  assert.match(renderSummary(jobs, context), /本次运行失败，未发布/);
  jobs[3].conclusion = 'cancelled';
  assert.match(renderSummary(jobs, context), /本次运行已取消，未发布/);
  jobs[1].conclusion = 'success';
  jobs.push({ ...jobs[3], id: 8, run_attempt: 2, conclusion: 'success', steps: [] });
  assert.match(renderSummary(jobs, { ...context, publish: false }), /验证通过，未发布/);
  assert.doesNotMatch(renderSummary(jobs, context), /正式版 v0.5.1 已发布/);
  jobs.push({ name: 'Publish GitHub Release', id: 9, run_attempt: 2, conclusion: 'success', html_url: 'https://github.com/job/9', steps: [] });
  assert.match(renderSummary(jobs, context), /正式版 v0.5.1 已发布/);
  jobs[0].conclusion = 'skipped';
  assert.doesNotMatch(renderSummary(jobs, context), /正式版 v0.5.1 已发布/);
});

test('原始错误节选保留失败断言和测试名，不把成功记录当作根因', () => {
  const excerpt = failureExcerpt('2026-12-05T09:00:00.000Z test happy_path ... ok\n2026-12-05T09:00:01.000Z test events ... FAILED\n2026-12-05T09:00:01.100Z called `Result::unwrap()` on an `Err` value: Elapsed(())');
  assert.match(excerpt, /test events.*FAILED/);
  assert.match(excerpt, /Elapsed/);
  assert.doesNotMatch(excerpt, /happy_path/);
});

test('浏览器断言和 Node 测试异常保留原因与首个位置，不只显示退出码', () => {
  const excerpt = failureExcerpt([
    '2026-12-05T10:10:39.282Z passed: happy_path',
    '2026-12-05T10:10:39.283Z AssertionError [ERR_ASSERTION]: [{"text":"概览","width":30,"height":44}]',
    '2026-12-05T10:10:39.284Z     at file:///source/tests/browser/usage-streaming.mjs:396:12',
    '2026-12-05T10:10:39.285Z     at process.processImmediate (node:internal/timers:541:9)',
    '2026-12-05T10:10:39.286Z \u001b[31m✖ releases recover after an interrupted upload (10ms)\u001b[0m',
    '2026-12-05T10:10:39.287Z   TypeError: fetch failed',
    '2026-12-05T10:10:39.288Z     at publishRelease (file:///source/scripts/ci.mjs:120:5)',
    '2026-12-05T10:10:39.289Z ##[error]Process completed with exit code 1.',
  ].join('\n'));
  assert.match(excerpt, /AssertionError \[ERR_ASSERTION\].*"width":30/);
  assert.match(excerpt, /usage-streaming\.mjs:396:12/);
  assert.match(excerpt, /✖ releases recover after an interrupted upload/);
  assert.match(excerpt, /TypeError: fetch failed/);
  assert.match(excerpt, /ci\.mjs:120:5/);
  assert.doesNotMatch(excerpt, /happy_path|node:internal|\u001b/);
});
