import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConnectionKey } from '../../apps/mobile/src/features/pairing/connectionLink.ts';
import { readConversationLink, setConversationAddress } from '../../apps/mobile/src/features/conversation/links.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';
import { desktopId, readPairingInvitation } from '../../apps/mobile/src/features/relay/devices.ts';
import fs from 'node:fs';
import ts from 'typescript';
import { ref } from 'vue';

const script = fs.readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const ast = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const methods = new Set(['connectScanned', 'takeConnectionKey', 'onConnectionLink', 'showConversationLinkError', 'updateAddress']);
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.has(node.name?.text)).map(node => node.getText(ast)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture() {
  const loginKey = ref(''), scanOpen = ref(true), assignments = [], logins = [];
  const location = Object.assign(new URL('https://mobile.example/'), { assign: url => assignments.push(url) });
  const history = { state: {}, replaceState(_, __, address) { location.href = new URL(address, location).href; } };
  const events = [], opened = [];
  const bindings = { loginKey, scanOpen, location, history, props: {}, initializeConnection: async () => { logins.push(loginKey.value); },
    authenticated: ref(true), selectedId: ref('current-chat'), selectedProjectId: ref('work'), navigationOpen: ref(false), newChat: ref(false),
    readConversationLink, setConversationAddress, emit: (...args) => events.push(args), openNotifiedThread: id => opened.push(id) };
  return { ...bindings, assignments, logins, events, opened, ...new Function(...Object.keys(bindings), compiled + '\nreturn { connectScanned, takeConnectionKey, onConnectionLink };')(...Object.values(bindings)) };
}

test('扫码只将密钥填入当前网页并登录，不跳转或覆盖当前对话地址', async () => {
  const f = fixture(), key = 'k'.repeat(43);
  f.location.search = '?thread=current-chat';
  await f.connectScanned(key);
  assert.deepEqual(f.logins, [key]);
  assert.deepEqual(f.assignments, []);
  assert.equal(f.location.search, '?thread=current-chat');
  assert.equal(f.location.hash, '');
  assert.equal(f.scanOpen.value, false);
});

test('旧的跨地址二维码只读取密钥，主动打开的带密钥链接仍能登录', async () => {
  const f = fixture(), key = 'k'.repeat(43);
  await f.connectScanned(parseConnectionKey('https://retired.example/?thread=old-chat#key=' + key));
  assert.deepEqual(f.assignments, []);
  assert.deepEqual(f.logins, [key]);
  assert.equal(f.location.origin, 'https://mobile.example');
  assert.equal(f.location.search, '');
  f.location.hash = '#key=' + key;
  f.onConnectionLink();
  assert.deepEqual(f.logins, [key, key]);
  assert.equal(f.location.hash, '');
  f.onConnectionLink();
  assert.equal(f.logins.length, 2);
});

test('云端 hash 通知按账号核对，旧账号不切聊天，原地址与当前账号链接继续可用', t => {
  t.after(bindRelayDesktop('current', 'B', async () => {}));
  const f = fixture();
  f.props.desktopName = '电脑 B';
  f.location.href = 'https://mobile.example/?desktop=B#thread=same-id&account=former';
  f.onConnectionLink();
  assert.deepEqual(f.opened, []);
  assert.equal(f.events[0][0], 'chooseDesktop');
  assert.match(f.events[0][1], /另一个账号/);
  const restored = new URLSearchParams(f.location.hash.slice(1));
  assert.equal(restored.get('thread'), 'current-chat');
  assert.equal(restored.get('account'), 'current');
  assert.equal(restored.get('project'), 'work');
  f.onConnectionLink();
  assert.equal(f.events.length, 1);
  for (const hash of ['#thread=allowed&account=current', '#thread=ordinary']) {
    f.location.hash = hash;
    f.onConnectionLink();
  }
  assert.deepEqual(f.opened, ['allowed', 'ordinary']);
});

test('连接二维码支持纯密钥和旧链接，拒绝缺失或无效的密钥', () => {
  const key = 'a'.repeat(43);
  assert.equal(parseConnectionKey(key), key);
  assert.equal(parseConnectionKey('  ' + key + '\n'), key);
  assert.equal(parseConnectionKey('https://mobile.example/?thread=chat-1#key=' + key), key);
  for (const value of ['hello', 'javascript:alert(1)', 'https://mobile.example/', 'https://user:pass@mobile.example/#key=' + key]) {
    assert.throws(() => parseConnectionKey(value), /连接二维码/);
  }
});

test('云配对码匹配所选电脑公钥，拒绝别的电脑、域名和已过期的配对码', async () => {
  const origin = 'https://mobile.example';
  const publicKey = 'ab'.repeat(32);
  const id = await desktopId(publicKey);
  const target = { id, name: '工作电脑' };
  const payload = { version: 1, publicKey, ticket: 'a'.repeat(43), name: '云配对名称', expiresAt: Date.now() + 300_000 };
  const url = (options = {}, base = origin) => base + '/#pair=' + Buffer.from(JSON.stringify({ ...payload, ...options })).toString('base64url');
  assert.equal((await readPairingInvitation(url(), target, origin)).id, id);
  await assert.rejects(readPairingInvitation(url({ publicKey: 'cd'.repeat(32), name: target.name }), target, origin), /请扫描「工作电脑」/);
  await assert.rejects(readPairingInvitation(url({}, 'https://retired.example'), target, origin), /当前|此云端地址/);
  await assert.rejects(readPairingInvitation(url({ expiresAt: 0 }), target, origin), /二维码已过期/);
});
