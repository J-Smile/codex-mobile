import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { compareVersions } from './ci.mjs';

const prefixes = { desktop: 'v', web: 'web-v', relay: 'relay-v' };
const components = Object.keys(prefixes);

function stable(version) {
  return typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    && version.split('.').every(part => Number.isSafeInteger(Number(part)));
}

function git(...args) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, stdio: 'pipe',
  });
}

function baseline(component, ref, head) {
  const prefix = prefixes[component];
  const isCommit = /^[0-9a-f]{7,40}$/.test(ref);
  const legacy = isCommit || (ref.startsWith('v') && stable(ref.slice(1)));
  const tagVersion = ref.slice(prefix.length);
  if (!legacy && !(ref.startsWith(prefix) && stable(tagVersion))) {
    throw new Error(`基线应为 ${prefix}X.Y.Z，首次迁移可指定旧版 vX.Y.Z 或其提交。`);
  }
  const revision = isCommit ? ref : `refs/tags/${ref}`;
  const sha = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).trim();
  if (git('merge-base', sha, head).trim() !== sha) throw new Error('基线不在当前提交的历史中。');

  // 只有统一发行期的产物才从旧提交读取版本，独立标签不追随根包版本。
  const version = legacy ? JSON.parse(git('show', `${sha}:package.json`)).version : tagVersion;
  if (!stable(version) || (legacy && !isCommit && ref !== `v${version}`)) {
    throw new Error('基线标签与旧版源码版本不一致。');
  }
  if (isCommit && git('tag', '--list', `v${version}`) && git('rev-parse', `refs/tags/v${version}^{commit}`).trim() !== sha) {
    throw new Error(`提交与已有标签 v${version} 不一致。`);
  }
  for (const tag of git('tag', '--list', `${prefix}*`).split('\n')) {
    const existing = tag.slice(prefix.length);
    if (!stable(existing)) continue;
    if (legacy && component !== 'desktop') throw new Error(`已有独立标签 ${tag}，请使用该端发行基线。`);
    if (compareVersions(existing, version) > 0) throw new Error(`基线早于已有标签 ${tag}。`);
  }
  return { ref, sha, version };
}

// 根包版本和发布命令不参与网页构建。依赖、构建脚本等其他变化仍交给人工复核。
function npmInputs(text) {
  const manifest = JSON.parse(text);
  delete manifest.version;
  if (manifest.packages?.['']) delete manifest.packages[''].version;
  if (manifest.scripts) {
    for (const name of Object.keys(manifest.scripts)) {
      if (name.startsWith('release:')) delete manifest.scripts[name];
    }
  }
  return manifest;
}

function impact(files, base) {
  const changed = new Set();
  const review = new Set();
  for (const file of files) {
    if (/^(tests\/|crates\/[^/]+\/tests\/|\.github\/|README\.md$)/.test(file)) continue;
    if (file === 'scripts/native.mjs') review.add('desktop');
    else if (file.startsWith('scripts/')) continue;
    else if (/^(apps\/desktop|crates\/bridge)\//.test(file)) changed.add('desktop');
    else if (file.startsWith('crates/relay/')) changed.add('relay');
    else if (/^(apps\/mobile|shared)\//.test(file)) {
      changed.add('desktop');
      changed.add('web');
    } else if (file === 'package.json' || file === 'package-lock.json') {
      if (fs.existsSync(file) && git('ls-tree', base, '--', file)) {
        const before = npmInputs(git('show', `${base}:${file}`));
        if (isDeepStrictEqual(before, npmInputs(fs.readFileSync(file, 'utf8')))) continue;
      }
      review.add('desktop');
      review.add('web');
    } else if (/^(Cargo\.(toml|lock)|rust-toolchain\.toml|\.cargo\/)/.test(file)) {
      review.add('desktop');
      review.add('relay');
    } else if (file.startsWith('deploy/relay/')) {
      review.add('web');
      review.add('relay');
    } else {
      // 未分类的构建输入需要复核，不据此推断应发布的产品。
      for (const component of components) review.add(component);
    }
  }
  return {
    changed: components.filter(name => changed.has(name)),
    review: components.filter(name => review.has(name)),
    verify: components.filter(name => changed.has(name) || review.has(name)),
  };
}

function plan([component, version, ref, ...extra]) {
  if (!Object.hasOwn(prefixes, component) || !stable(version) || !ref || extra.length) {
    throw new Error('用法：npm run release:plan -- <desktop|web|relay> <X.Y.Z> <上一版标签或旧版提交>');
  }
  const tag = prefixes[component] + version;
  if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) {
    throw new Error(`所选组件的标签必须为 ${tag}。`);
  }
  const head = git('rev-parse', 'HEAD').trim();
  const base = baseline(component, ref, head);
  if (compareVersions(version, base.version) <= 0) throw new Error(`候选版本必须高于 ${base.version}。`);

  // 迁移和重命名按删除及新增两侧计算。仅输出范围，不输出本机未跟踪文件名。
  const status = git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all').split('\0').filter(Boolean);
  const files = git('diff', '--name-only', '-z', '--no-renames', base.sha, '--').split('\0').filter(Boolean);
  for (const entry of status) if (entry.startsWith('?? ')) files.push(entry.slice(3));
  const scope = impact(files, base.sha);
  let result = 'unchanged';
  if (status.length) result = 'worktree';
  else if (scope.review.includes(component)) result = 'review';
  else if (scope.changed.includes(component)) result = 'candidate';
  return { component, version, tag, base, head, ...scope, result };
}

try {
  console.log(JSON.stringify(plan(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
