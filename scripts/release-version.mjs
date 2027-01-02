import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

// 这里只同步版本元数据；改号后须验证最终源码，原生安装包仍由 CI 构建。
const root = process.cwd();
const requested = process.argv[2];
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (process.argv.length > 3 || (requested !== undefined && !stableVersion.test(requested))) {
  throw new Error('用法：npm run release:version -- 0.3.1；仅接受正式版本号，不带 v。');
}
const sources = Object.fromEntries([
  'package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'apps/desktop/src-tauri/tauri.conf.json',
].map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]));
const manifest = JSON.parse(sources['package.json']);
const lock = JSON.parse(sources['package-lock.json']);
const tauri = JSON.parse(sources['apps/desktop/src-tauri/tauri.conf.json']);
const workspace = parse(sources['Cargo.toml']);
const cargoLock = parse(sources['Cargo.lock']);
const version = requested ?? manifest.version;
if (!stableVersion.test(version)) throw new Error('package.json 必须使用正式版本号。');
const versions = {
  'package-lock.json': lock.version,
  'package-lock.json packages[""]': lock.packages[''].version,
  'Cargo.toml': workspace.workspace.package.version,
  'apps/desktop/src-tauri/tauri.conf.json': tauri.version,
};
const workspacePackages = ['codex-mobile-agent-host', 'codex-mobile-bridge', 'codex-mobile-desktop', 'codex-mobile-relay'];
for (const name of workspacePackages) {
  const entry = cargoLock.package.find(item => item.name === name);
  if (!entry) throw new Error(`Cargo.lock 缺少 ${name}。`);
  versions[`Cargo.lock ${name}`] = entry.version;
}
if (requested !== undefined) {
  manifest.version = lock.version = lock.packages[''].version = tauri.version = version;
  sources['package.json'] = JSON.stringify(manifest, null, 2) + '\n';
  sources['package-lock.json'] = JSON.stringify(lock, null, 2) + '\n';
  sources['apps/desktop/src-tauri/tauri.conf.json'] = JSON.stringify(tauri, null, 2) + '\n';
  sources['Cargo.toml'] = sources['Cargo.toml'].replace(
    /(\[workspace\.package\][\s\S]*?\nversion\s*=\s*)"[^"]+"/,
    `$1"${version}"`,
  );
  sources['Cargo.lock'] = sources['Cargo.lock'].replace(
    /(\[\[package\]\]\s*\nname = "(codex-mobile-[^"]+)"\s*\nversion = )"[^"]+"/g,
    (entry, prefix, name) => workspacePackages.includes(name) ? `${prefix}"${version}"` : entry,
  );
  for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), source);
  console.log(`发布版本已同步为 ${version}。请先运行 npm run typecheck 与 npm run release:check，再提交、推送并由 GitHub Actions 完成回归和发布；本机不编译或构建，此命令只同步版本。`);
} else {
  for (const [file, actual] of Object.entries(versions)) {
    if (actual !== version) throw new Error(`${file} 的版本 ${actual} 与 package.json 的 ${version} 不一致。运行 npm run release:version -- ${version} 同步。`);
  }
  // 配套版本在编译前检查；使用锁定后的实际版本，不比较声明中的范围字符串。
  const tauriApi = lock.packages['node_modules/@tauri-apps/api']?.version;
  const tauriCrate = cargoLock.package.find(item => item.name === 'tauri')?.version;
  if (!tauriApi || !tauriCrate || tauriApi.split('.').slice(0, 2).join('.') !== tauriCrate.split('.').slice(0, 2).join('.')) {
    throw new Error(`Tauri 配套版本不一致：@tauri-apps/api ${tauriApi}，Rust tauri ${tauriCrate}；两者须使用相同主、次版本。`);
  }
  const playwright = lock.packages['node_modules/playwright-core']?.version;
  const dockerfile = fs.readFileSync(path.join(root, 'deploy/relay/Dockerfile'), 'utf8');
  const browserImage = dockerfile.match(/^FROM mcr\.microsoft\.com\/playwright:v([^\s-]+)-[^\s]+ AS browser-check\s*$/m)?.[1];
  if (!playwright || playwright !== browserImage) {
    throw new Error(`浏览器回归版本不一致：playwright-core ${playwright}，测试镜像 ${browserImage}；请配套更新。`);
  }
  const tag = `v${version}`;
  if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) {
    throw new Error(`发布标签必须为 ${tag}，当前为 ${process.env.GITHUB_REF_NAME}。`);
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ntag=${tag}\n`);
  console.log(`发布版本检查通过：${tag}`);
}
