import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { formatDesktopName } from '../../apps/mobile/src/features/relay/devices.ts';
import { formatRelayLatency } from '../../apps/mobile/src/features/relay/useRelayLatency.ts';

const require = createRequire(import.meta.url);
const imports = {
  './devices': { formatDesktopName },
  './useRelayLatency': { formatRelayLatency },
  '../../desktopHost': { navigateDesktopHost: () => assert.fail('不应向宿主发起读取') },
  '../../components/NativeSheet.vue': { __esModule: true, default: { render() { return h('section', this.$slots.default()); } } },
};
function load(name) {
  const source = readFileSync(new URL(`../../apps/mobile/src/features/relay/${name}.vue`, import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: name, inlineTemplate: true });
  const compiled = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(id => imports[id] ?? require(id), module, module.exports);
  return module.exports;
}
imports['./RelayDeviceRow.vue'] = load('RelayDeviceRow');
imports['./RelayServerLatency.vue'] = load('RelayServerLatency');
const picker = load('DesktopPicker').default;
const render = (component, props) => renderToString(createSSRApp(component, props));
const row = props => render(imports['./RelayDeviceRow.vue'].default, {
  name: '工作电脑', paired: true, online: true, status: '在线', ...props,
});

test('远程工作区无当前目标时不误标本机，选择同名电脑时保留唯一标记且分开显示中转与目标延迟', async () => {
  const computers = () => [
    { id: 'a'.repeat(64), name: '工作电脑', online: true, paired: true },
    { id: 'b'.repeat(64), name: '工作电脑', online: true, paired: true, latency: 17 },
  ];
  const empty = await render(picker, { open: true, computers: () => [], message: '连接失败' });
  assert.doesNotMatch(empty, /aria-current="true"/);
  const html = await render(picker, { open: true, current: 'b'.repeat(64), computers, serverLatency: null });
  assert.equal(html.match(/aria-current="true"/g)?.length, 1);
  assert.match(html, /aria-label="工作电脑 · bbbbbbbb"[^>]*aria-current="true"/);
  assert.match(html, /到中转服务器.*暂不可测/);
  assert.match(html, /到电脑 测量中…/);
  assert.match(html, /到电脑 17 ms/);
  assert.doesNotMatch(html, /aria-label="移除/);
});

test('本机无测速，离线和未知状态不沿用旧样本，互访同步及失败优先于延迟', async () => {
  assert.doesNotMatch(await row({ desktopWorkspace: 'host' }), /到电脑|测量中/);
  for (const status of ['离线', '状态未知']) {
    const html = await row({ online: false, status, latency: 1, accessState: 'failed' });
    assert.match(html, new RegExp(status));
    assert.doesNotMatch(html, /到电脑|互访待重试/);
  }
  assert.match(await row({ accessState: 'checking' }), /正在同步互访/);
  assert.match(await row({ accessState: 'failed' }), /互访待重试/);
  assert.match(await row({ latency: null }), /到电脑 暂不可测/);
  assert.match(await row({ latency: 0 }), /到电脑 &lt;1 ms/);
  const pending = await row({ desktopWorkspace: 'relay', paired: false, showSyncHint: true });
  assert.match(pending, /未开启远程访问.*请在「工作电脑」的客户端登录账号并开启远程访问/);
  assert.doesNotMatch(pending, /测量中/);
});
