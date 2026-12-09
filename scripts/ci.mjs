import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 仅服务于现有 Actions：发布前检查、同次运行的附件发布和结果摘要。
export async function github(endpoint, { method = 'GET', body, missing = false, text = false } = {}) {
  const url = endpoint.startsWith('https://') ? endpoint
    : `${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${process.env.GITHUB_REPOSITORY}/${endpoint}`;
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }),
    },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  if (missing && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub ${method} ${new URL(url).pathname}：HTTP ${response.status} ${await response.text()}`);
  if (response.status === 204) return null;
  return text ? response.text() : response.json();
}

function provenance(context) {
  return `源码：\`${context.sha}\`\n原始 CI：${context.runUrl}`;
}

function assertProvenance(release, context) {
  if (!release.body?.includes(provenance(context))) {
    throw new Error(`${context.tag} 已有 Release 不属于本次源码和运行。请先核对已有版本或草稿，不能接管其他运行的附件。`);
  }
}

async function checkTag(context) {
  const ref = await github(`git/ref/tags/${context.tag}`, { missing: true });
  if (!ref) return;
  let object = ref.object;
  while (object.type === 'tag') object = (await github(`git/tags/${object.sha}`)).object;
  if (object.type !== 'commit' || object.sha !== context.sha) {
    throw new Error(`标签 ${context.tag} 指向其他源码，不能用于本次 ${context.sha}。`);
  }
}

export function compareVersions(left, right) {
  const a = left.replace(/^v/, '').split('.').map(Number);
  const b = right.replace(/^v/, '').split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

async function checkNewVersion(context) {
  for (let page = 1; ; page++) {
    const releases = await github(`releases?per_page=100&page=${page}`);
    const conflict = releases.find(release => !release.draft && !release.prerelease
      && /^v\d+\.\d+\.\d+$/.test(release.tag_name)
      && compareVersions(release.tag_name, context.tag) >= 0);
    if (conflict) throw new Error(`正式版本 ${context.tag} 必须高于已发布的 ${conflict.tag_name}：${conflict.html_url}`);
    if (releases.length < 100) break;
  }
}

async function findRelease(context) {
  const published = await github(`releases/tags/${context.tag}`, { missing: true });
  if (published) return published;
  // 按标签查询仅返回已发布版本；草稿须从有权限访问的 Release 列表中查找。
  for (let page = 1; ; page++) {
    const releases = await github(`releases?per_page=100&page=${page}`);
    const draft = releases.find(release => release.draft && release.tag_name === context.tag);
    if (draft) return draft;
    if (releases.length < 100) return null;
  }
}

export async function checkRelease(context) {
  const release = await findRelease(context);
  if (release && !release.draft) throw new Error(`正式版本 ${context.tag} 已发布，请提高版本号：${release.html_url}`);
  if (release) assertProvenance(release, context);
  await checkTag(context);
  await checkNewVersion(context);
}

export function readPackages(directory, version) {
  const packages = ['windows-x64.zip', 'windows-x64-setup.exe', 'macos-arm64.zip', 'macos-arm64-setup.dmg']
    .map(suffix => `codex-mobile-${version}-${suffix}`);
  const expected = packages.flatMap(name => [name, `${name}.sha256`]);
  const actual = fs.readdirSync(directory).sort();
  if (actual.join('\n') !== [...expected].sort().join('\n')) {
    throw new Error(`发布附件必须完整且只包含本版本的四个安装产物及四个校验文件。实际附件：${actual.join(', ')}`);
  }
  const files = expected.map(name => {
    const data = fs.readFileSync(path.join(directory, name));
    return { name, size: data.length, digest: `sha256:${createHash('sha256').update(data).digest('hex')}` };
  });
  for (const name of packages) {
    const file = files.find(file => file.name === name);
    const checksum = fs.readFileSync(path.join(directory, `${name}.sha256`), 'utf8').trim();
    if (!file.size || checksum !== `${file.digest.slice(7)}  ${name}`) throw new Error(`安装产物为空或 SHA-256 校验失败：${name}`);
  }
  return files;
}

function checkAssets(assets, files) {
  if (assets.length !== files.length || files.some(file => !assets.some(asset =>
    asset.name === file.name && asset.state === 'uploaded' && asset.size === file.size && asset.digest === file.digest))) {
    throw new Error('GitHub Release 附件不完整或校验值不一致，停止本次发布；请核对原始 CI 和附件。');
  }
}

export async function publishRelease(context, directory, notes) {
  const files = readPackages(directory, context.version);
  // 静态清单随安装包一起核对和发布，客户端无需调用 GitHub API。
  const manifest = Buffer.from(JSON.stringify({
    version: context.version,
    notes: notes.trim(),
    assets: files.filter(file => file.name.endsWith('.zip')).map(file => ({
      name: file.name,
      url: `${context.serverUrl}/${context.repository}/releases/download/${context.tag}/${file.name}`,
      sha256: file.digest.slice(7),
    })),
  }, null, 2) + '\n');
  files.push({ name: 'update.json', size: manifest.length,
    digest: `sha256:${createHash('sha256').update(manifest).digest('hex')}`, data: manifest });
  let release = await findRelease(context);
  await checkTag(context);
  if (release) {
    assertProvenance(release, context);
    if (!release.draft) {
      checkAssets(release.assets, files);
      return release.html_url;
    }
  }
  await checkNewVersion(context);
  const body = `${notes.trim()}\n\n${provenance(context)}\n`;
  if (!release) {
    release = await github('releases', { method: 'POST', body: {
      tag_name: context.tag, target_commitish: context.sha, name: `Codex Mobile ${context.tag}`, body,
      draft: true, prerelease: false, generate_release_notes: true,
    } });
  }
  // 只补齐本次运行的草稿；已公开的附件在上面返回，不进入替换路径。
  for (const file of files) {
    const previous = release.assets.find(asset => asset.name === file.name);
    if (previous?.state === 'uploaded' && previous.size === file.size && previous.digest === file.digest) continue;
    if (previous) await github(`releases/assets/${previous.id}`, { method: 'DELETE' });
    const upload = new URL(release.upload_url.replace(/\{.*$/, ''));
    upload.searchParams.set('name', file.name);
    await github(upload.href, { method: 'POST', body: file.data ?? fs.readFileSync(path.join(directory, file.name)) });
  }
  release = await github(`releases/${release.id}`);
  assertProvenance(release, context);
  checkAssets(release.assets, files);
  if (release.draft) {
    release = await github(`releases/${release.id}`, { method: 'PATCH', body: { draft: false, make_latest: 'true' } });
  }
  return release.html_url;
}

export function latestJobs(jobs) {
  const latest = new Map();
  for (const job of jobs) {
    const previous = latest.get(job.name);
    if (!previous || job.run_attempt > previous.run_attempt || (job.run_attempt === previous.run_attempt && job.id > previous.id)) {
      latest.set(job.name, job);
    }
  }
  return latest;
}

export function failureExcerpt(log) {
  const failure = /^(?:not ok |✖ |[A-Za-z]*Error(?: \[[A-Z_\d]+\])?:|error(?:\[|:)|thread .*panicked|assertion |called .*Err|test .*FAILED)|##\[error\]/;
  return log.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/)
    .map(line => line.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+/, ''))
    .filter((line, index, lines) => failure.test(line.trimStart())
      || (/^\s*at /.test(line) && index > 0 && failure.test(lines[index - 1].trimStart())))
    .slice(-10).map(line => line.slice(0, 1200)).join('\n');
}

export function renderSummary(jobs, context) {
  const latest = latestJobs(jobs);
  const required = ['Preflight', 'Browser regression', 'Build windows-x64', 'Build macos-arm64'];
  const passed = required.every(name => latest.get(name)?.conclusion === 'success');
  const published = context.publish && passed && latest.get('Publish GitHub Release')?.conclusion === 'success';
  const failed = [...latest.values()].some(job => job.conclusion === 'failure');
  const cancelled = [...latest.values()].some(job => job.conclusion === 'cancelled');
  const outcome = published ? `正式版 ${context.tag} 已发布`
    : passed && !context.publish ? '验证通过，未发布' : !failed && cancelled ? '本次运行已取消，未发布' : '本次运行失败，未发布';
  const escape = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
  const states = { success: '通过', failure: '失败', cancelled: '已取消', skipped: '未执行', in_progress: '运行中', queued: '排队中' };
  const lines = [`## ${outcome}`, '', provenance(context), '', `用途：${context.publish ? '正式发布' : '验证并打包'}`, '',
    '| 阶段 | 结果 | 失败步骤 |', '| --- | --- | --- |'];
  for (const name of [...required, 'Publish GitHub Release']) {
    const job = latest.get(name);
    const failed = job?.steps.filter(step => step.conclusion === 'failure').map(step => step.name).join('；') || '—';
    lines.push(`| ${job ? `[${escape(name)}](${job.html_url})` : name} | ${states[job?.conclusion || job?.status] || '未执行'} | ${escape(failed)} |`);
  }
  lines.push('', `[查看 Artifacts、浏览器报告及全部尝试](${context.runUrl})（Artifacts 保留 7 天）`);
  if (published) lines.push('', `[查看正式 Release](${context.serverUrl}/${context.repository}/releases/tag/${context.tag})`);
  else if (!passed) lines.push('', '成功平台的附件仅供排查，本次整体验证未通过。未执行阶段请查看前序失败作业。');
  if (!published && context.publish && passed) lines.push('', '验证与打包已通过，可重跑失败的发布作业；附件已过期时重新完整运行。');
  lines.push('', '源码变化后重新完整验证；明确的外部故障可重跑失败作业。人工重跑通过仍保留之前失败的事实。', '',
    'CI 自动化、浏览器模拟和隔离运行包检查不代表实机验收；实机范围见该版本发行记录。', '');
  return lines.join('\n');
}

async function main() {
  const mode = process.argv[2];
  const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  const context = {
    version, tag: `v${version}`, sha: process.env.GITHUB_SHA, repository: process.env.GITHUB_REPOSITORY,
    serverUrl: process.env.GITHUB_SERVER_URL || 'https://github.com', publish: process.env.RELEASE_PUBLISH === 'true',
  };
  context.runUrl = `${context.serverUrl}/${context.repository}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  if (!context.sha || !context.repository || !process.env.GITHUB_RUN_ID || !process.env.GH_TOKEN) throw new Error('此命令需要 GitHub Actions 的源码、运行信息和 GITHUB_TOKEN。');
  if (mode === 'preflight') {
    if (context.publish) {
      const event = process.env.GITHUB_EVENT_NAME;
      const ref = process.env.GITHUB_REF;
      if (!((event === 'workflow_dispatch' && ref === 'refs/heads/main') || (event === 'push' && ref === `refs/tags/${context.tag}`))) {
        throw new Error('正式发布请在 main 手动勾选 publish，或推送与源码版本一致的标签。');
      }
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', context.sha, 'origin/main'], { stdio: 'pipe' });
      } catch (error) {
        if (error.status !== 1) throw error;
        throw new Error(`发布源码 ${context.sha} 尚未进入 main，请先合并并验证。`);
      }
      await checkRelease(context);
    }
    const toolchain = fs.readFileSync('rust-toolchain.toml', 'utf8').match(/^channel = "([^"]+)"/m)[1];
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `rust=${toolchain}\n`);
  } else if (mode === 'publish') {
    if (!context.publish) throw new Error('本次运行未选择正式发布。');
    const url = await publishRelease(context, 'dist/release', fs.readFileSync(process.argv[3], 'utf8'));
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `正式版已发布：[${context.tag}](${url})\n\n${provenance(context)}\n`);
  } else if (mode === 'summary') {
    const jobs = [];
    for (let page = 1; ; page++) {
      const result = await github(`actions/runs/${process.env.GITHUB_RUN_ID}/jobs?filter=all&per_page=100&page=${page}`);
      jobs.push(...result.jobs);
      if (result.jobs.length < 100) break;
    }
    let summary = renderSummary(jobs, context);
    for (const job of latestJobs(jobs).values()) {
      if (job.conclusion !== 'failure') continue;
      // 日志提取只补充原始错误，读取失败时仍保留阶段和日志入口。
      try {
        const excerpt = failureExcerpt(await github(`actions/jobs/${job.id}/logs`, { text: true }));
        if (excerpt) summary += `\n### ${job.name} 原始错误节选\n\n<pre>${excerpt.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</pre>\n`;
      } catch (error) {
        summary += `\n${job.name} 日志节选暂不可用，请打开上表中的原始作业日志。\n`;
        console.warn(error.message);
      }
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } else {
    throw new Error('用法：node scripts/ci.mjs preflight | publish <说明文件> | summary');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`::error::${error.message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
    process.exitCode = 1;
  });
}
