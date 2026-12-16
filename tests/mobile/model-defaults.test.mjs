import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';

// Exercise the actual component setup with controlled API responses. NativeSheet
// is not mounted here; its modal lifecycle has a separate focused test suite.
const source = readFileSync(new URL('../../apps/mobile/src/features/settings/ModelSettings.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'model-defaults-test' }).content;
const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, responder, overrides = {}) {
  const calls = [], cleanup = [], events = [];
  const props = vue.reactive({ thread: null, newThread: true, connected: true, selection: {}, ...overrides });
  const api = {
    threadUrl: (id, route) => '/api/threads/' + id + '/' + route,
    async request(url, options = {}) {
      calls.push({ url, ...options });
      return responder(url, options, calls.length - 1);
    },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => name === 'vue'
    ? { ...vue, onBeforeUnmount(callback) { cleanup.push(callback); } }
    : name === '../../api' ? api : {}, module, module.exports);
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  return { props, app, calls, events };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function settled() { await vue.nextTick(); await setImmediate(); await vue.nextTick(); }

const twoChannels = {
  channels: [{ id: 'work', name: '工作' }, { id: 'personal', name: '个人' }],
  defaultId: 'work', channelId: null, canBindFirst: true, canBind: true, conflict: false,
};
const options = routing => ({ recentModels: ['same-model'], efforts: ['high'], routing: structuredClone(routing) });

function multiKey() {
  const routing = structuredClone(twoChannels);
  Object.assign(routing.channels[0], { keys: [{ id: 'one', name: '主用' }, { id: 'two', name: '备用' }], defaultKeyId: 'one', roundRobin: true });
  return routing;
}

test('默认渠道可单独指定 Key，草稿仅带编号，切渠道清空选择，撤销后恢复', async t => {
  const routing = multiKey();
  const model = fixture(t, () => options(routing));
  model.app.open.value = true;
  await settled();
  assert.equal(model.app.keyOptions.value[0].name, '自动 · 按顺序轮换');
  assert.deepEqual(model.app.destination(), { channelId: 'work', expectedChannelId: 'work' });
  model.app.keyId.value = 'two';
  await model.app.save();
  model.props.selection = model.events.at(-1)[1];
  assert.deepEqual(model.props.selection, { channelId: 'work', channelKeyId: 'two' });
  assert.deepEqual(model.app.destination(), model.props.selection);
  await settled();
  model.app.open.value = true;
  await settled();
  model.app.channel.value = 'personal';
  assert.equal(model.app.keyId.value, '');
  model.app.open.value = false;
  assert.deepEqual(model.app.destination(), { channelId: 'work', channelKeyId: 'two' });
  await settled();
  routing.channels[0].keys.pop();
  model.app.open.value = true;
  await settled();
  assert.throws(() => model.app.destination(), /确认/);
  await model.app.save();
  assert.match(model.app.error.value, /Key 不可用/);
  model.app.keyId.value = '';
  await model.app.save();
  assert.deepEqual(model.events.at(-1), ['update:selection', { channelId: 'work' }]);
});

test('同渠道换 Key 受队列保护，超时只读回一次，另一端改选后须确认草稿', async t => {
  const routing = { ...multiKey(), channelId: 'work', assignedKeyId: 'one' };
  const model = fixture(t, (_, request) => {
    if (request.method === 'POST') {
      routing.channelKeyId = 'two';
      routing.assignedKeyId = 'two';
      throw Object.assign(new Error('超时'), { status: 408 });
    }
    return options(routing);
  }, { newThread: false, thread: { id: 'chat' }, channelLocked: '队列中', hasDraft: true });
  model.app.open.value = true;
  await settled();
  model.app.keyId.value = 'two';
  await model.app.save();
  assert.equal(model.calls.length, 1);
  assert.equal(model.app.error.value, '队列中');
  model.props.channelLocked = false;
  await model.app.save();
  assert.equal(model.calls.filter(c => c.method === 'POST').length, 1);
  assert.deepEqual(model.app.destination(), { expectedChannelId: 'work', expectedChannelKeyId: 'two' });
  model.props.recipient = model.events.findLast(([name]) => name === 'recipient')[1];
  routing.channelKeyId = 'one';
  model.props.refresh = 1;
  await settled();
  assert.throws(() => model.app.destination(), /请确认/);
});

test('启用后默认首轮显示具体渠道，输入期间默认改变必须保稿确认', async t => {
  const routing = structuredClone(twoChannels);
  const model = fixture(t, () => options(routing), { routingEnabled: true, hasDraft: true });
  await settled();
  assert.equal(model.app.label.value, '工作');
  assert.deepEqual(model.app.channelOptions.value.map(item => item.id), ['work', 'personal']);
  assert.deepEqual(model.app.destination(), {channelId:'work', expectedChannelId:'work'});
  model.props.recipient = model.events.find(e => e[0] === 'recipient')[1];
  routing.defaultId = 'personal';
  model.props.refresh = 1;
  await settled();
  assert.throws(() => model.app.destination(), /请确认/);
  await settled();
  assert.equal(model.app.submitLabel.value, '使用个人');
  model.app.channel.value = 'work';
  await model.app.save();
  assert.deepEqual(model.events.at(-1), ['update:selection', {channelId:'work'}]);
  assert.ok(model.calls.every(call => !call.method));
});

test('旧聊天不能假装接入，只有一家时也保留模型和强度', async t => {
  const routing = { ...twoChannels, channels: [twoChannels.channels[0]], canBind: false };
  const model = fixture(t, () => options(routing), { newThread: false, thread: { id: 'old' }, routingEnabled: true,
    selection: { model: 'same-model', thinking: 'high' } });
  await settled();
  assert.equal(model.app.label.value, '');
  assert.deepEqual(model.app.destination(), {});
  model.app.open.value = true;
  await settled();
  await model.app.save();
  assert.deepEqual(model.events.at(-1), ['update:selection', {model:'same-model', thinking:'high'}]);
});

test('切换超时仅重新读取，已确认后不重复修改，下一条只携带预期渠道', async t => {
  const routing = { ...twoChannels, channelId: 'work' };
  const model = fixture(t, (_, options_) => {
    if (options_.method === 'POST') {
      routing.channelId = 'personal';
      throw Object.assign(new Error('超时'), { status: 408 });
    }
    return options(routing);
  }, { newThread: false, thread: { id: 'a' }, selection: { model: 'same-model', thinking: 'high' } });
  model.app.open.value = true;
  await settled();
  model.app.channel.value = 'personal';
  assert.equal(model.app.submitLabel.value, '切换到个人');
  await model.app.save();
  assert.equal(model.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(model.app.label.value, '个人');
  assert.deepEqual(model.app.destination(), {expectedChannelId:'personal'});
  assert.deepEqual(model.events.at(-1), ['update:selection', {model:'same-model', thinking:'high'}]);
});

test('等待重启和配置冲突都不能绕过原渠道，取消切换不提交', async t => {
  const routing = { ...twoChannels, restart:true };
  const model = fixture(t, () => options(routing), {routingEnabled:true});
  await settled();
  assert.throws(() => model.app.destination(), /确认/);
  await settled();
  routing.restart = false;
  routing.conflict = true;
  await model.app.readOptions();
  assert.throws(() => model.app.destination(), /确认/);
  routing.conflict = false;
  await model.app.readOptions();
  model.app.channel.value = 'personal';
  model.app.open.value = false;
  await settled();
  assert.equal(model.app.destination().channelId, 'work');
  assert.deepEqual(model.events, []);
});

test('已有聊天切换渠道只提交本聊天编号，任务进行中或服务端拒绝时保留原选择', async t => {
  const routing = { channels: [{id: 'one', name: '一'}, {id: 'two', name: '二'}], defaultId: 'one', channelId: 'one' };
  const model = fixture(t, (_, options) => {
    if (options.method === 'POST') throw new Error('队列尚未清空');
    return { recentModels: [], efforts: [], routing };
  }, { newThread: false, thread: { id: 'thread-a' }, channelLocked: true });
  model.app.open.value = true;
  await settled();
  assert.equal(model.calls[0].url, '/api/model-options?threadId=thread-a');
  assert.equal(model.app.channel.value, 'one');
  model.app.channel.value = 'two';
  await model.app.save();
  assert.equal(model.calls.length, 1);
  model.props.channelLocked = false;
  await model.app.save();
  assert.equal(model.calls[1].url, '/api/threads/thread-a/channel');
  assert.deepEqual(JSON.parse(model.calls[1].body), {channelId:'two', expectedChannelId:'one'});
  assert.equal(model.app.open.value, true);
  assert.equal(model.app.error.value, '队列尚未清空');
  assert.deepEqual(model.events, []);
});

test('首轮只携带所选渠道编号，不改变模型名或发送其他渠道资料', async t => {
  const routing = { channels: [{id: 'target', name: '合成渠道'}], canBindFirst: true };
  const model = fixture(t, () => ({ recentModels: [], efforts: [], routing }));
  model.app.open.value = true;
  await settled();
  model.app.channel.value = 'target';
  model.app.model.value = 'same-model';
  await model.app.save();
  assert.deepEqual(model.events, [['update:selection', {model:'same-model', channelId:'target'}]]);
});

test('换电脑或转发关闭后，草稿中已指定的渠道不会静默变成默认渠道', async t => {
  const model = fixture(t, () => ({ recentModels: [], efforts: [], routing: null }), {
    newThread: true, selection: { channelId: 'old', model: 'original' },
  });
  model.app.open.value = true;
  await settled();
  await model.app.save();
  assert.equal(model.app.open.value, true);
  assert.match(model.app.error.value, /渠道不可用/);
  assert.deepEqual(model.events, []);
  model.app.channel.value = '';
  await model.app.save();
  assert.deepEqual(model.events, [['update:selection', { model: 'original' }]]);
});

test('新建默认不读取 CLI 设置，也不把最近模型当成默认值', async t => {
  const model = fixture(t, () => ({ recentModels: ['recent-model'], efforts: ['low', 'high'] }));
  assert.equal(model.calls.length, 0);
  assert.equal(model.app.modelLabel.value, '桌面默认');
  model.app.open.value = true;
  await settled();
  assert.equal(model.calls[0].url, '/api/model-options');
  assert.equal(model.app.model.value, '');
  assert.equal(model.app.effort.value, '');
  model.app.save();
  assert.deepEqual(model.events, [['update:selection', {}]]);
  assert.equal(model.calls.length, 1);
});

test('选择模型仅更新本次草稿，不改写真实聊天元数据', async t => {
  const model = fixture(t, () => ({ recentModels: ['model-b'], efforts: ['low', 'high'] }),
    { newThread: false, thread: { id: 'chat', model: 'model-a', reasoningEffort: 'medium' } });
  model.app.open.value = true;
  await settled();
  model.app.model.value = 'model-b';
  model.app.effort.value = 'high';
  model.app.save();
  assert.deepEqual(model.events, [['update:selection', { model: 'model-b', thinking: 'high' }]]);
  assert.equal(model.props.thread.model, 'model-a');
  assert.equal(model.props.thread.reasoningEffort, 'medium');
  assert.equal(model.calls.length, 1);
  assert.equal(model.app.open.value, false);
});

test('只选择强度时不携带模型覆盖', async t => {
  const model = fixture(t, () => ({ recentModels: [], efforts: ['high'] }));
  model.app.open.value = true;
  await settled();
  model.app.effort.value = 'high';
  model.app.save();
  assert.deepEqual(model.events, [['update:selection', { thinking: 'high' }]]);
});

test('选项读取失败可重试，已有草稿选择保留', async t => {
  const model = fixture(t, (_, __, index) => {
    if (!index) throw new Error('桌面连接暂时不可用');
    return { recentModels: [], efforts: ['high'] };
  }, { selection: { model: 'custom/model', thinking: 'high' } });
  model.app.open.value = true;
  await settled();
  model.app.save();
  assert.equal(model.app.error.value, '桌面连接暂时不可用');
  assert.deepEqual(model.events, []);
  await model.app.readOptions();
  assert.equal(model.app.customModel.value, true);
  model.app.save();
  assert.deepEqual(model.events, [['update:selection', { model: 'custom/model', thinking: 'high' }]]);
});

test('关闭面板取消请求，迟到的目录不修改组件状态', async t => {
  const response = deferred();
  const model = fixture(t, () => response.promise);
  model.app.open.value = true;
  await settled();
  model.app.open.value = false;
  await settled();
  assert.equal(model.calls[0].signal.aborted, true);
  response.resolve({ recentModels: ['stale-model'], efforts: ['high'] });
  await settled();
  assert.equal(model.app.loaded.value, false);
  assert.deepEqual(model.app.recentModels.value, []);
});

test('断连或无效的模型和强度不能提交草稿选择', async t => {
  const model = fixture(t, () => ({ recentModels: [], efforts: ['high'] }));
  model.app.open.value = true;
  await settled();
  model.props.connected = false;
  model.app.save();
  assert.deepEqual(model.events, []);
  model.props.connected = true;
  model.app.model.value = 'bad model';
  model.app.save();
  assert.equal(model.app.error.value, '请输入有效的模型 ID。');
  model.app.model.value = 'valid-model';
  model.app.effort.value = 'unsupported';
  model.app.save();
  assert.equal(model.app.error.value, '请选择当前桌面支持的思考强度。');
  assert.deepEqual(model.events, []);
});
