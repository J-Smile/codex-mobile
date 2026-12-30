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
  function unmount() { cleanup.splice(0).forEach(callback => callback()); scope.stop(); }
  t.after(unmount);
  return { props, app, calls, events, unmount };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function settled() { await vue.nextTick(); await setImmediate(); await vue.nextTick(); }

test('桌面滑杆按可用档位选值，默认首轮不传强度，已有对话定位当前档位', async t => {
  const data = { recentModels: [], efforts: ['low', 'high', 'max'] };
  const draft = fixture(t, () => data, { desktop: true });
  draft.app.open.value = true;
  await settled();
  assert.equal(draft.app.effortIndex.value, 0);
  draft.app.effortIndex.value = draft.app.lastStep.value;
  assert.equal(draft.app.effort.value, 'max');
  draft.app.effortIndex.value = 0;
  await draft.app.save();
  assert.deepEqual(draft.events, [['update:selection', {}]]);
  const chat = fixture(t, () => data, { desktop: true, newThread: false, thread: { id: 'chat', reasoningEffort: 'high' } });
  chat.app.open.value = true;
  await settled();
  assert.equal(chat.app.effortIndex.value, 1);
  assert.equal(chat.app.effort.value, '');
  chat.app.effortIndex.value = 0;
  await chat.app.save();
  assert.deepEqual(chat.events, [['update:selection', { thinking: 'low' }]]);
});

test('预览桌面最近选择，按实际档位定位，未操作时不覆盖模型和强度', async t => {
  const data = { composerModel: { model: 'gpt-6.3-astra', reasoningEffort: 'max' },
    recentModels: ['other'], efforts: ['low', 'high', 'max', 'ultra'] };
  const model = fixture(t, () => data, { desktop: true });
  await settled();
  assert.equal(model.calls[0].url, '/api/model-options?preview=1');
  assert.equal(model.app.open.value, false);
  assert.equal(model.app.modelLabel.value, '6.3 Astra');
  assert.equal(model.app.effortLabel.value, 'Max');
  model.app.open.value = true;
  await settled();
  assert.equal(model.calls[1].url, '/api/model-options');
  assert.equal(model.app.modelOptions.value[0].name, '6.3 Astra（最近使用）');
  assert.equal(model.app.effortIndex.value, 2);
  assert.equal(model.app.effortTitle.value, 'Max');
  assert.equal(model.app.model.value, '');
  assert.equal(model.app.effort.value, '');
  await model.app.save();
  assert.deepEqual(model.events, [['update:selection', {}]]);
  assert.equal(model.calls.length, 2);
});

test('预览失败、缺失或旧服务只返回模型列表时沿用桌面，不阻塞首轮', async t => {
  const preview = deferred();
  const model = fixture(t, (_, __, index) => index ? { recentModels: ['recent-model'], efforts: ['low', 'high'] } : preview.promise);
  assert.equal(model.app.modelLabel.value, '桌面默认');
  model.app.open.value = true;
  await settled();
  assert.ok(model.calls[0].signal.aborted);
  preview.resolve({ composerModel: { model: 'stale', reasoningEffort: 'high' } });
  await settled();
  assert.equal(model.app.modelLabel.value, '桌面默认');
  assert.equal(model.app.effortTitle.value, '默认强度');
  await model.app.save();
  assert.deepEqual(model.events, [['update:selection', {}]]);
  const failed = fixture(t, () => { throw new Error('读取失败'); });
  await settled();
  assert.equal(failed.app.open.value, false);
});

test('桌面最近强度已不可选时不把滑杆误标成最低档，手选只传强度', async t => {
  const data = { composerModel: { model: 'gpt-other', reasoningEffort: 'ultra' },
    recentModels: [], efforts: ['low', 'high'] };
  const model = fixture(t, () => data, { desktop: true });
  model.app.open.value = true;
  await settled();
  assert.equal(model.app.modelLabel.value, 'Other');
  assert.equal(model.app.effortTitle.value, '默认强度');
  assert.equal(model.app.sliderEfforts.value[model.app.effortIndex.value], '');
  model.app.effortIndex.value = model.app.lastStep.value;
  await model.app.save();
  assert.deepEqual(model.events.at(-1), ['update:selection', { thinking: 'high' }]);
});

test('显式草稿优先于最近选择，恢复默认不写入预览', async t => {
  const data = { recentModels: ['same-model'], efforts: ['high'], composerModel: { model: 'gpt-other', reasoningEffort: 'high' } };
  const model = fixture(t, () => data, { desktop: true, selection: { model: 'same-model' } });
  await settled();
  assert.equal(model.app.modelLabel.value, 'Same Model');
  model.props.selection = {};
  model.app.open.value = true;
  await settled();
  await model.app.save();
  assert.deepEqual(model.events.at(-1), ['update:selection', {}]);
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
    if (index === 1) throw new Error('桌面连接暂时不可用');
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
  assert.equal(model.calls.at(-1).signal.aborted, true);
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

test('桌面目录按模型限定强度，切型号和手填已知 ID 都清除不兼容的档位', async t => {
  const data = {
    composerPermission: 'workspace-write', composerModel: { model: 'gpt-first', reasoningEffort: 'high' },
    recentModels: ['obsolete'], efforts: ['low', 'high', 'max'],
    models: [{ model: 'gpt-first', efforts: ['high', 'max'] }, { model: 'gpt-second', efforts: ['low'] }, { model: 'fixed', efforts: [] }],
  };
  const f = fixture(t, () => data, { desktop: true });
  await settled();
  assert.equal(f.app.composerPermission.value, 'workspace-write');
  assert.deepEqual(f.events, []);
  f.app.open.value = true;
  await settled();
  assert.deepEqual(f.app.modelOptions.value.map(item => item.id), ['', 'gpt-first', 'gpt-second', 'fixed', '__custom__']);
  assert.deepEqual(f.app.sliderEfforts.value, ['high', 'max']);
  f.app.effortIndex.value = f.app.lastStep.value;
  f.app.modelChoice.value = 'gpt-second';
  assert.equal(f.app.effort.value, '');
  assert.deepEqual(f.app.sliderEfforts.value, ['', 'low']);
  f.app.modelChoice.value = '__custom__';
  f.app.model.value = 'custom';
  f.app.effort.value = 'high';
  f.app.model.value = 'fixed';
  assert.equal(f.app.lastStep.value, 0);
  await f.app.save();
  assert.deepEqual(f.events, [['update:selection', { model: 'fixed' }]]);
  f.props.connected = false;
  await settled();
  assert.equal(f.app.composerPermission.value, undefined);
});

test('长模型目录按名称或 ID 筛选，筛选不会改写已选型号或强度', async t => {
  const models = Array.from({length: 31}, (_, i) => ({ model: 'gpt-sample-' + i, efforts: ['high'] }));
  const f = fixture(t, () => ({ models, recentModels: [], efforts: ['high'] }));
  f.app.open.value = true;
  await settled();
  f.app.filter.value = 'gpt-sample-28';
  assert.deepEqual(f.app.filteredModels.value.map(item => item.id), ['gpt-sample-28']);
  f.app.filter.value = 'No match';
  assert.deepEqual(f.app.filteredModels.value, []);
  assert.deepEqual(f.events, []);
  f.app.filter.value = '';
  assert.equal(f.app.filteredModels.value.length, 33);
});

test('短目录里的长型号可按末尾区分，沿用和指定当前型号保持不同含义', async t => {
  const prefix = 'fixture-long-id/' + 'a'.repeat(120);
  const current = prefix + '-01', other = prefix + '-02';
  const models = [current, other].map(model => ({ model, efforts: ['high'] }));
  const f = fixture(t, () => ({ models, recentModels: [], efforts: ['high'] }),
    { newThread: false, thread: { id: 'chat', model: current, reasoningEffort: 'high' } });
  f.app.open.value = true;
  await settled();
  assert.equal(f.app.useModelList.value, true);
  assert.equal(f.app.focusSearch.value, false);
  const [inherit, explicit] = f.app.filteredModels.value;
  assert.equal(inherit.id, '');
  assert.equal(inherit.detail, explicit.label);
  assert.equal(explicit.id, current);
  assert.equal(explicit.detail, '本轮指定');
  f.app.filter.value = '-02';
  assert.deepEqual(f.app.filteredModels.value.map(item => item.id), [other]);
  assert.deepEqual(f.events, []);
  f.app.modelChoice.value = other;
  f.app.save();
  assert.deepEqual(f.events, [['update:selection', { model: other }]]);
});

test('渠道失效后清除旧目录和强度，保留当前型号与草稿，重试成功后才可选择', async t => {
  const recovery = deferred();
  const f = fixture(t, (_, __, index) => {
    if (index === 0) return {
      models: [{ model: 'old-only', efforts: ['low'] }], recentModels: ['old-recent'], efforts: ['low'],
    };
    if (index === 1) throw new Error('当前聊天的模型供应商未配置，请在电脑上恢复原渠道后重试。');
    return recovery.promise;
  }, { newThread: false, thread: { id: 'chat-a', model: 'gpt-current' }, selection: { model: 'old-only', thinking: 'low' } });
  f.app.open.value = true;
  await settled();
  assert.deepEqual(f.app.modelIds.value, ['old-only']);
  f.app.open.value = false;
  await settled();
  f.app.open.value = true;
  await settled();
  assert.match(f.app.error.value, /未配置/);
  assert.equal(f.app.fieldsDisabled.value, true);
  assert.deepEqual(f.app.modelIds.value, []);
  assert.deepEqual(f.app.recentModels.value, []);
  assert.deepEqual(f.app.efforts.value, []);
  assert.equal(f.app.modelOptions.value[0].name, 'Current（当前对话）');
  assert.equal(f.app.model.value, 'old-only');
  assert.equal(f.app.effort.value, 'low');
  assert.equal(f.app.modelOptions.value.some(row => row.id === f.app.modelChoice.value), true);
  assert.equal(f.app.effortOptions.value.some(row => row.id === 'low'), true);
  f.app.save();
  assert.deepEqual(f.events, []);
  const retry = f.app.readOptions();
  assert.equal(f.app.fieldsDisabled.value, true);
  assert.equal(f.app.error.value, '');
  recovery.resolve({ models: [{ model: 'restored', efforts: ['high'] }], recentModels: [], efforts: ['high'] });
  await retry;
  assert.deepEqual(f.calls.map(call => call.url), Array(3).fill('/api/model-options?threadId=chat-a'));
  assert.deepEqual(f.app.modelIds.value, ['restored']);
  assert.equal(f.app.fieldsDisabled.value, false);
  assert.equal(f.app.customModel.value, true);
  f.app.modelChoice.value = 'restored';
  f.app.effort.value = 'high';
  f.app.save();
  assert.deepEqual(f.events, [['update:selection', { model: 'restored', thinking: 'high' }]]);
});

test('切换聊天卸载旧面板，迟到的响应不能覆盖新聊天目录或草稿', async t => {
  const late = deferred();
  const first = fixture(t, () => late.promise, { newThread: false, thread: { id: 'first', model: 'a' } });
  first.app.open.value = true;
  await settled();
  first.unmount();
  assert.equal(first.calls[0].signal.aborted, true);
  const second = fixture(t, () => ({ models: [{ model: 'b', efforts: ['high'] }], recentModels: [], efforts: ['high'] }),
    { newThread: false, thread: { id: 'second', model: 'b' }, desktop: true });
  second.app.open.value = true;
  await settled();
  late.resolve({ models: [{ model: 'a', efforts: ['low'] }], recentModels: ['old'], efforts: ['low'] });
  await settled();
  assert.equal(first.app.loaded.value, false);
  assert.equal(second.calls[0].url, '/api/model-options?threadId=second');
  assert.deepEqual(second.app.modelIds.value, ['b']);
  assert.deepEqual(second.app.efforts.value, ['high']);
  assert.equal(second.app.model.value, '');
  assert.deepEqual(second.events, []);
  second.props.connected = false;
  await settled();
  assert.deepEqual(second.app.modelIds.value, []);
  assert.equal(second.app.modelLabel.value, 'B');
  assert.equal(second.app.fieldsDisabled.value, true);
  second.props.connected = true;
  await settled();
  assert.equal(second.calls.length, 2);
  assert.deepEqual(second.app.modelIds.value, ['b']);
});

test('已有聊天尚无编号时不请求默认目录，确认编号后再读取', async t => {
  const f = fixture(t, () => ({ recentModels: ['actual'], efforts: ['high'] }), { newThread: false });
  f.app.open.value = true;
  await settled();
  assert.equal(f.calls.length, 0);
  assert.equal(f.app.fieldsDisabled.value, true);
  f.props.thread = { id: 'actual', model: 'actual' };
  await settled();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/model-options?threadId=actual']);
  assert.equal(f.app.fieldsDisabled.value, false);
});
