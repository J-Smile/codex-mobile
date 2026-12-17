import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/release-plan.mjs', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-release-plan-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const options = {
    cwd: root, encoding: 'utf8', windowsHide: true,
    env: {
      ...env, GIT_CONFIG_GLOBAL: path.join(root, '.git', 'fixture-global'), GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_REF_TYPE: '', GITHUB_REF_NAME: '', GITHUB_OUTPUT: path.join(root, 'github-output'),
    },
  };
  const git = (...args) => execFileSync('git', args, options).trim();
  function write(file, text = 'changed') {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  function snapshot() {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  function run(args, env) {
    return spawnSync(process.execPath, [script, ...args], { ...options, env: { ...options.env, ...env } });
  }
  function plan(...args) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function reject(args, message, env) {
    const result = run(args, env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
  git('init', '-q', '-b', 'main');
  write('package.json', '{"version":"0.9.2","scripts":{"build:mobile":"vite build"}}');
  write('package-lock.json', '{"version":"0.9.2","packages":{"":{"version":"0.9.2"}}}');
  write('apps/desktop/src/old.ts', 'old');
  const start = snapshot();
  git('tag', 'v0.9.2');
  return { root, git, write, snapshot, plan, reject, start };
}

test('三端从各自标签取基线，其他端更高版本不阻塞，预演不写回源码、标签或 Actions 输出', t => {
  const f = fixture(t);
  f.git('tag', 'relay-v3.0.0');
  f.write('crates/relay/src/main.rs');
  const web = f.snapshot();
  f.git('tag', 'web-v0.9.9');
  f.write('apps/mobile/src/main.ts');
  const head = f.snapshot();
  const refs = f.git('show-ref');
  const plan = f.plan('web', '0.9.10', 'web-v0.9.9');
  assert.deepEqual(plan, {
    component: 'web', version: '0.9.10', tag: 'web-v0.9.10',
    base: { ref: 'web-v0.9.9', version: '0.9.9', sha: web }, head,
    changed: ['desktop', 'web'], review: [], verify: ['desktop', 'web'], result: 'candidate',
  });
  const relay = f.plan('relay', '3.0.1', 'relay-v3.0.0');
  assert.equal(relay.tag, 'relay-v3.0.1');
  assert.equal(relay.base.sha, f.start);
  assert.equal(relay.result, 'candidate');
  assert.deepEqual(relay.verify, ['desktop', 'web', 'relay']);
  assert.equal(f.plan('desktop', '0.9.3', 'v0.9.2').tag, 'v0.9.3');
  assert.equal(f.git('show-ref'), refs);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('旧版提交和标签可作为迁移起点，纯 Relay 与桌面改动不生成 Web 候选', t => {
  const f = fixture(t);
  f.write('crates/relay/src/lib.rs');
  f.snapshot();
  const relay = f.plan('relay', '0.9.3', f.start.slice(0, 8));
  assert.deepEqual(relay.verify, ['relay']);
  assert.equal(relay.result, 'candidate');
  assert.equal(f.plan('web', '0.9.3', 'v0.9.2').result, 'unchanged');
  f.write('crates/bridge/src/lib.rs');
  f.snapshot();
  const web = f.plan('web', '0.9.3', 'v0.9.2');
  assert.deepEqual(web.verify, ['desktop', 'relay']);
  assert.equal(web.result, 'unchanged');
});

test('测试和发版工具不触发产品发布，依赖、部署与未知路径要求人工复核', t => {
  const f = fixture(t);
  for (const file of ['tests/mobile/example.mjs', 'scripts/release-plan.mjs', 'crates/bridge/tests/relay.rs']) f.write(file);
  f.write('package.json', '{"version":"0.9.3","scripts":{"build:mobile":"vite build","release:plan":"node scripts/release-plan.mjs"}}');
  f.write('package-lock.json', '{"version":"0.9.3","packages":{"":{"version":"0.9.3"}}}');
  f.snapshot();
  const args = ['web', '0.9.3', 'v0.9.2'];
  const tools = f.plan(...args);
  assert.deepEqual(tools.verify, []);
  assert.equal(tools.result, 'unchanged');
  f.write('package-lock.json', '{"version":"0.9.3","packages":{"":{"version":"0.9.3"},"node_modules/example":{"version":"1.0.0"}}}');
  f.snapshot();
  const plan = f.plan(...args);
  assert.deepEqual(plan.review, ['desktop', 'web']);
  assert.equal(plan.result, 'review');
  f.write('deploy/relay/Caddyfile');
  f.write('Cargo.lock');
  f.snapshot();
  assert.deepEqual(f.plan(...args).review, ['desktop', 'web', 'relay']);
});

test('共享网页和跨端重命名验证全部消费者，未提交和未跟踪文件不能当作发布证据', t => {
  const f = fixture(t);
  const args = ['relay', '0.9.3', 'v0.9.2'];
  f.write('shared/public/sw.js');
  f.git('add', 'shared');
  f.write('crates/relay/src/未提交.ts');
  const dirty = f.plan(...args);
  assert.equal(dirty.result, 'worktree');
  assert.deepEqual(dirty.changed, ['desktop', 'web', 'relay']);
  assert.ok(!JSON.stringify(dirty).includes('未提交'));
  f.snapshot();
  f.git('tag', 'relay-v0.9.3');
  f.git('mv', 'apps/desktop/src/old.ts', 'crates/relay/src/moved.ts');
  f.snapshot();
  const moved = f.plan('relay', '0.9.4', 'relay-v0.9.3');
  assert.deepEqual(moved.changed, ['desktop', 'relay']);
  assert.equal(moved.result, 'candidate');
  f.write('unknown.input');
  f.snapshot();
  assert.deepEqual(f.plan('relay', '0.9.4', 'relay-v0.9.3').review, ['desktop', 'web', 'relay']);
});

test('拒绝错端、无效版本、降级、错标签和旧基线，修正后可重复预演', t => {
  const f = fixture(t);
  f.git('tag', 'web-v0.9.3');
  f.git('tag', 'web-v0.9.10');
  const args = ['web', '0.9.11', 'web-v0.9.10'];
  for (const bad of ['0.09.3', 'v0.9.3', '1.0.0-rc', '1.0.9007199254740992']) {
    f.reject(['web', bad, 'web-v0.9.10'], /用法/);
  }
  f.reject(['mobile', '1.0.0', 'v0.9.2'], /用法/);
  f.reject(['web', '1.0.0', 'relay-v1.0.0'], /基线/);
  f.reject(['web', '1.0.0', 'v0.9.2'], /已有独立标签/);
  f.reject(['web', '1.0.0', 'web-v0.9.3'], /早于已有标签/);
  for (const version of ['0.9.9', '0.9.10']) f.reject(['web', version, args[2]], /必须高于/);
  f.reject(args, /标签必须为 web-v0.9.11/, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.9.11' });
  assert.deepEqual(f.plan(...args), f.plan(...args));
  assert.equal(f.git('status', '--porcelain'), '');
});

test('拒绝与旧标签不符的源码，以及不属于当前历史的发布基线', t => {
  const f = fixture(t);
  f.write('apps/mobile/src/main.ts');
  const next = f.snapshot();
  f.reject(['web', '0.9.3', next], /提交与已有标签/);
  f.git('tag', 'v0.9.1');
  f.reject(['desktop', '0.9.3', 'v0.9.1'], /旧版源码版本不一致/);
  f.git('tag', 'web-v0.9.3');
  f.git('checkout', '-q', '--detach', f.start);
  f.reject(['web', '0.9.4', 'web-v0.9.3'], /历史/);
});
