import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { delegationPrompt } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';

function fixture(t, file, initialProps, request = async () => ({})) {
  const source = readFileSync(new URL('../../apps/mobile/src/features/' + file, import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: 'settings-feedback' }).content;
  const compiled = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} }, cleanup = [], events = [], calls = [];
  new Function('require', 'module', 'exports', compiled)(name => name === 'vue'
    ? { ...vue, onBeforeUnmount(callback) { cleanup.push(callback); } }
    : name === './subagentDelegation' ? { delegationPrompt }
    : name === '../../api' ? { request: (url, options) => { calls.push({ url, ...options }); return request(url, options); } }
    : {}, module, module.exports);
  const props = vue.reactive(initialProps);
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  return { props, app, events, calls };
}

test('unavailable delegation keeps the task and target editable, then submits after recovery', async t => {
  const target = { id: 'child', name: '检查', path: '/root/check', status: '已完成' };
  const f = fixture(t, 'composer/AgentDelegation.vue', { open: true, targets: [target], initialTask: '初始任务', busy: false, unavailable: '连接恢复后可委派任务' });
  f.app.task.value = '继续检查手机页面';
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  assert.deepEqual(f.events, []);
  assert.equal(f.app.canSubmit.value, false);

  f.props.unavailable = '图片上传完成后可委派任务';
  await vue.nextTick();
  f.app.submit();
  assert.deepEqual(f.events, []);
  f.props.unavailable = '';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.equal(f.events[0][0], 'submit');
  assert.deepEqual(f.events[0][1], { prompt: delegationPrompt('继续检查手机页面', target), mode: 'queue', target });
});

test('委派失败后离线或只剩同名子对话时不能重试，原目标重排恢复后仍按原任务排队', async t => {
  const target = { id: 'one', name: '检查', path: '/root/a/检查', status: '已完成' };
  const namesake = { ...target, id: 'two', path: '/root/b/检查' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [target, namesake], initialTask: '初始任务', busy: false, error: '', unavailable: '', queueSupported: true,
  });
  const task = '继续检查手机页面\n保留原始记录';
  const request = { prompt: delegationPrompt(task, target), mode: 'queue', target };
  f.app.task.value = task;
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request]]);

  f.props.busy = true;
  await vue.nextTick();
  f.props.busy = false;
  f.props.error = '提交失败，请重试';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);

  const restored = { ...target, path: '/root/restored/检查', status: '执行中' };
  for (const state of [
    { unavailable: '连接恢复后可委派任务', targets: [target, namesake] },
    { unavailable: '', targets: [] },
    { queueSupported: false, targets: [namesake] },
    { queueSupported: true, targets: [namesake] },
    { queueSupported: false, targets: [namesake, restored] },
  ]) {
    Object.assign(f.props, state);
    await vue.nextTick();
    assert.equal(f.app.targetId.value, target.id);
    assert.equal(f.app.task.value, task);
    assert.equal(f.app.mode.value, 'queue');
    assert.equal(f.app.canSubmit.value, false);
    f.app.submit();
    assert.equal(f.events.length, 1);
  }

  f.props.queueSupported = true;
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  assert.equal(f.events.length, 1);
  f.app.submit();
  assert.deepEqual(f.events, [
    ['submit', request],
    ['submit', { prompt: delegationPrompt(task, restored), mode: 'queue', target: restored }],
  ]);
  assert.equal(vue.toRaw(f.events[1][1].target), restored);
});

test('执行者快照移除当前选项后保留当前委派草稿，改选新执行者才使用新 ID', async t => {
  const first = { id: 'one', name: '检查', path: '/root/one/检查', status: '已完成' };
  const second = { id: 'two', name: '检查', path: '/root/two/检查', status: '执行中' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [first, second], initialTask: '原稿', busy: false, error: '原委派失败', unavailable: '', queueSupported: true,
  });
  const task = '继续检查当前页面\n保留原任务内容';
  f.app.task.value = task;
  f.app.targetId.value = first.id;
  f.app.mode.value = 'queue';

  f.props.targets = [second];
  await vue.nextTick();
  assert.equal(f.app.task.value, task);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.props.error, '原委派失败');
  assert.equal(f.app.targetId.value, first.id);
  assert.equal(f.app.target.value, undefined);
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.deepEqual(f.events, []);

  f.app.targetId.value = second.id;
  await vue.nextTick();
  assert.equal(vue.toRaw(f.app.target.value), second);
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.equal(f.events.length, 1);
  assert.deepEqual(f.events[0][1], { prompt: delegationPrompt(task, second), mode: 'queue', target: second });
  assert.match(f.events[0][1].prompt, /子对话 ID：two/);
  assert.doesNotMatch(f.events[0][1].prompt, /子对话 ID：one/);
});

test('重名执行者按路径或完整 ID 区分，选中项重排改名后按最新快照提交', t => {
  const first = { id: 'thread-01', name: '检查', path: '/root/red/team/检查', status: '已启动' };
  const second = { ...first, id: 'thread-02', path: '/root/blue/team/检查' };
  const f = fixture(t, 'composer/AgentDelegation.vue', { open: true, targets: [first, second], initialTask: '' });
  f.app.targetId.value = first.id;
  const options = () => f.props.targets.map(agent => f.app.targetLabel(agent, 'option'));
  const detail = () => f.app.targetLabel(f.app.target.value, 'detail');
  assert.deepEqual(options(), ['检查 · /root/red/team/检查', '检查 · /root/blue/team/检查']);
  assert.equal(detail(), first.path);

  f.props.targets = [first, { ...second, path: first.path }];
  assert.deepEqual(options(), ['检查 · thread-01', '检查 · thread-02']);
  assert.equal(detail(), '/root/red/team/检查 · thread-01');

  const moved = { ...first, path: '/root/green/team/检查', status: '执行中' };
  f.props.targets = [second, moved];
  assert.deepEqual(options(), ['检查 · /root/blue/team/检查', '检查 · /root/green/team/检查']);
  assert.equal(detail(), moved.path);
  assert.equal(f.app.target.value.status, '执行中');

  const renamed = { ...moved, name: '复核', status: '已完成' };
  f.props.targets = [second, renamed];
  assert.deepEqual(options(), ['检查', '复核']);
  assert.equal(detail(), renamed.path);
  assert.equal(f.app.targetId.value, first.id);
  assert.equal(vue.toRaw(f.app.target.value), renamed);
  const task = '复核最新结果';
  f.app.task.value = task;
  f.app.submit();
  assert.deepEqual(f.events, [['submit', { prompt: delegationPrompt(task, renamed), mode: 'now', target: renamed }]]);
  assert.equal(vue.toRaw(f.events[0][1].target), renamed);
  assert.ok(f.events[0][1].prompt.includes(renamed.path));
  assert.match(f.events[0][1].prompt, /子对话 ID：thread-01/);

  f.props.targets = [{ ...first, path: '' }, second];
  assert.deepEqual(options(), ['检查 · thread-01', '检查 · /root/blue/team/检查']);
  assert.equal(detail(), '检查 · thread-01');

  f.props.targets = [first];
  assert.deepEqual(options(), ['检查']);
  assert.equal(detail(), first.path);
});

test('排队委派在途时撤回排队权限，失败后保留原任务和处理时间，恢复后只允许手动重试', async t => {
  const target = { id: 'child', name: '检查', path: '/root/check', status: '执行中' };
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [target], initialTask: '原稿', busy: false, unavailable: '', queueSupported: true,
  });
  const task = '完成当前任务后检查页面';
  const request = { prompt: delegationPrompt(task, target), mode: 'queue', target };
  f.app.task.value = task;
  f.app.targetId.value = target.id;
  f.app.mode.value = 'queue';
  f.app.submit();
  f.props.busy = true;
  await vue.nextTick();
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request]]);

  f.props.queueSupported = false;
  await vue.nextTick();
  f.props.busy = false;
  f.props.unavailable = '此前操作结果尚未确认，请先核对原聊天。';
  await vue.nextTick();
  assert.equal(f.app.task.value, task);
  assert.equal(f.app.targetId.value, target.id);
  assert.equal(f.app.mode.value, 'queue');
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.equal(f.events.length, 1);

  f.props.queueSupported = true;
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, false);
  f.app.submit();
  assert.equal(f.events.length, 1);

  f.props.unavailable = '';
  f.props.error = '未投递，请重试';
  await vue.nextTick();
  assert.equal(f.app.canSubmit.value, true);
  assert.equal(f.events.length, 1);
  f.app.submit();
  assert.deepEqual(f.events, [['submit', request], ['submit', request]]);
});

test('委派没有排队权限时默认可选现在，已选排队的任务须主动改选现在才可即时提交', async t => {
  const f = fixture(t, 'composer/AgentDelegation.vue', {
    open: true, targets: [], initialTask: '检查页面', busy: false, unavailable: '', queueSupported: false,
  });
  assert.equal(f.app.mode.value, 'now');
  assert.equal(f.app.canSubmit.value, true);
  f.props.queueSupported = true;
  await vue.nextTick();
  f.app.mode.value = 'queue';
  f.props.queueSupported = false;
  assert.equal(f.app.canSubmit.value, false);
  await vue.nextTick();
  assert.equal(f.app.mode.value, 'queue');
  assert.match(f.app.unavailableReason.value, /排队.*现在/);
  f.app.submit();
  assert.deepEqual(f.events, []);

  f.app.mode.value = 'now';
  assert.equal(f.app.canSubmit.value, true);
  f.app.submit();
  assert.deepEqual(f.events, [['submit', { prompt: delegationPrompt('检查页面'), mode: 'now', target: undefined }]]);
});

// UPDATE-001 原凭据保存/删除场景随入口移除迁移为只读失败恢复；不再保留写凭据能力。
test('公开更新状态读取失败可重试，保留暂停模式且不提交凭据', async t => {
  let resolveRequest, rejectRequest;
  const f = fixture(t, 'settings/UpdateSettings.vue', { open: false }, () => new Promise((resolve, reject) => { resolveRequest = resolve; rejectRequest = reject; }));
  const failed = f.app.load();
  assert.equal(f.app.loading.value, true);
  rejectRequest(new Error('无法连接电脑'));
  await failed;
  assert.equal(f.app.loading.value, false);
  assert.equal(f.app.status.value, undefined);
  assert.equal(f.app.error.value, '无法连接电脑');

  const retry = f.app.load();
  resolveRequest({ version: '0.3.29', mode: 'paused', update: { phase: 'idle' } });
  await retry;
  assert.equal(f.app.loading.value, false);
  assert.equal(f.app.error.value, '');
  assert.equal(f.app.status.value.mode, 'paused');
  assert.equal(f.app.canUpgrade.value, true);
  assert.ok(f.calls.every(call => call.url === '/api/update-settings' && !call.method && !call.body));
});

test('关闭或重新打开升级面板不接收旧版本读取的迟到结果', async t => {
  const pending = [];
  const f = fixture(t, 'settings/UpdateSettings.vue', { open: false }, () => new Promise(resolve => pending.push(resolve)));
  const first = f.app.load();
  const second = f.app.load();
  assert.equal(f.calls[0].signal.aborted, true);
  pending[1]({ version: '0.3.29', mode: 'automatic' });
  await second;
  pending[0]({ version: '0.3.28', mode: 'source' });
  await first;
  assert.equal(f.app.status.value.version, '0.3.29');
  f.props.open = true;
  await vue.nextTick();
  f.props.open = false;
  await vue.nextTick();
  assert.equal(f.calls.at(-1).signal.aborted, true);
  pending[2]({ version: '0.3.27', mode: 'automatic' });
  await vue.nextTick();
  assert.equal(f.app.status.value, undefined);
});

test('手机免 token 升级只提交一次，失败保留面板，接受请求后关闭面板', async t => {
  const versions = [];
  let resolveStart, rejectStart;
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: false,
    upgrading: false,
    startUpgrade: version => new Promise((resolve, reject) => {
      versions.push(version);
      resolveStart = resolve;
      rejectStart = reject;
    }),
  });
  f.app.status.value = { version: '0.3.8', mode: 'paused' };
  await f.app.upgrade();
  assert.deepEqual(versions, []);

  f.app.status.value.update = { phase: 'idle', message: '' };
  const failed = f.app.upgrade();
  await f.app.upgrade();
  assert.equal(f.app.busy.value, 'starting');
  assert.deepEqual(versions, ['0.3.8']);
  rejectStart(new Error('电脑暂时无法准备更新。'));
  await failed;
  assert.deepEqual(f.events, []);
  assert.equal(f.app.error.value, '电脑暂时无法准备更新。');

  const retry = f.app.upgrade();
  resolveStart();
  await retry;
  assert.deepEqual(f.events, [['close']]);
  assert.equal(f.app.error.value, '');
  f.app.status.value.mode = 'source';
  assert.equal(f.app.canUpgrade.value, false);
});

test('升级时反复重开复用同一轮进度，版本回读后再升级使用新版本', async t => {
  const versions = [];
  let finish;
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: true, upgrading: false,
    async startUpgrade(version, onFinished) { versions.push(version); finish = onFinished; },
  }, async () => ({ version: '0.3.28', mode: 'paused', update: { phase: 'idle' } }));
  await vue.nextTick();
  await f.app.upgrade();
  f.props.upgrading = true;
  for (let i = 0; i < 2; i++) {
    f.props.open = false;
    await vue.nextTick();
    f.props.open = true;
    await vue.nextTick();
    assert.equal(f.app.loading.value, false);
    await f.app.upgrade();
  }
  assert.equal(f.calls.length, 1);
  assert.deepEqual(versions, ['0.3.28']);
  f.props.upgrading = false;
  finish({ message: '已更新到 v0.3.29。', updated: true }, { version: '0.3.29', mode: 'paused', update: { phase: 'idle' } });
  assert.equal(f.app.notice.value, '已更新到 v0.3.29。');
  await f.app.upgrade();
  assert.deepEqual(versions, ['0.3.28', '0.3.29']);
  assert.equal(f.app.notice.value, '');
  finish({ message: '暂未重新连上电脑。', failed: true });
  assert.equal(f.app.error.value, '暂未重新连上电脑。');
  assert.equal(f.app.status.value.version, '0.3.29');
  assert.equal(f.calls.length, 1);
});

test('重新进入面板能读到上次升级错误，手动重试时清除', async t => {
  const f = fixture(t, 'settings/UpdateSettings.vue', {
    open: false, upgrading: false, startUpgrade: async () => {},
  }, async () => ({ version: '0.3.29', mode: 'automatic', update: { phase: 'error', message: '校验失败' } }));
  f.props.open = true;
  await vue.nextTick();
  await vue.nextTick();
  assert.equal(f.app.error.value, '校验失败');
  await f.app.upgrade();
  assert.equal(f.app.error.value, '');
  assert.deepEqual(f.events, [['close']]);
});
