import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import * as subagentPresentation from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';

const compiled = Object.fromEntries(['ActivityGroup', 'ItemView', 'TurnView'].map(name => {
  const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/' + name + '.vue', import.meta.url), 'utf8');
  const script = compileScript(parse(source).descriptor, { id: name + '-connection-test' }).content;
  return [name, ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText];
}));

function fixture(t, component, input, requestItem) {
  const previous = { matchMedia: globalThis.matchMedia, document: globalThis.document };
  globalThis.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  const props = (component === 'TurnView' ? vue.shallowReactive : vue.reactive)({ threadId: 'isolated-chat', theme: 'light', live: true, ...input });
  const module = { exports: {} }, cleanup = [];
  new Function('require', 'module', 'exports', compiled[component])(name => {
    if (name === 'vue') return { ...vue, useId: () => 'activity-test', onUnmounted: callback => cleanup.push(callback) };
    if (name === './itemPresentation') return presentation;
    if (name === './subagentPresentation') return subagentPresentation;
    if (name === './useConversationHistory') return {
      useConversationDisclosure: () => vue.ref(),
      useConversationItemDetail: () => {
        const detail = vue.ref(), version = vue.ref();
        return { detail, version, save(item, nextVersion) { detail.value = item; version.value = nextVersion; } };
      },
    };
    if (name === '../../api') return { requestItem };
    return {};
  }, module, module.exports);
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit() {} }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); Object.assign(globalThis, previous); });
  return { app, props };
}

test('断线的执行摘要等待同步，保持缓存状态和展开选择，恢复后重新显示执行状态', t => {
  const item = { id: 'cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress' };
  const { app, props } = fixture(t, 'ActivityGroup', { items: [item], running: true });
  assert.equal(app.label.value, '正在运行 npm test');
  assert.equal(app.expanded.value, true);
  props.live = false;
  assert.equal(app.label.value, '等待连接同步…');
  assert.equal(app.expanded.value, true);
  assert.equal(props.items[0].status, 'inProgress');
  app.expandedByUser.value = false;
  props.live = true;
  assert.equal(app.label.value, '正在运行 npm test');
  assert.equal(app.expanded.value, false);
  props.items[0].status = 'completed';
  props.running = false;
  props.live = false;
  assert.equal(app.label.value, '已运行 npm test');
  props.items[0].status = 'failed';
  assert.equal(app.label.value, '未成功 npm test');
});

test('长正文自动读取全文，追加不重取，迟到更正版本和切聊天回执被丢弃', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const make = version => ({ id: 'answer', type: 'agentMessage', text: '预览', detailsAvailable: true, detailVersion: version,
    deferredText: { version, length: 10, tail: '' } });
  const { app, props } = fixture(t, 'ItemView', { item: make('v1') }, (...args) => new Promise(resolve => pending.push({ args, resolve })));
  const settle = async () => { await Promise.resolve(); await vue.nextTick(); };
  t.mock.timers.tick(0);
  assert.equal(pending.length, 1);
  props.item.deferredText.tail = '🙂';
  pending[0].resolve({ id: 'answer', type: 'agentMessage', text: '完整正文' });
  await settle();
  assert.equal(app.displayText.value, '完整正文🙂');
  t.mock.timers.tick(1000);
  assert.equal(pending.length, 1);
  props.item = make('v2');
  await settle();
  t.mock.timers.tick(0);
  props.item = make('v3');
  await settle();
  pending[1].resolve({ id: 'answer', type: 'agentMessage', text: '旧更正' });
  await settle();
  assert.equal(app.displayText.value, '预览');
  t.mock.timers.tick(0);
  assert.equal(pending[2].args[2], 'v3');
  props.threadId = 'another';
  props.item = { id: 'answer', type: 'agentMessage', text: '新聊天' };
  pending[2].resolve({ id: 'answer', type: 'agentMessage', text: '上个聊天' });
  await settle();
  assert.equal(app.displayText.value, '新聊天');
});

test('工具等待同步不清空输出或详情展开，恢复连接后使用实际完成状态', async t => {
  const { app, props } = fixture(t, 'ItemView', { item: {
    id: 'cmd', type: 'commandExecution', command: 'npm test', status: 'inProgress', aggregatedOutput: '第一行\n仍保留的输出',
  } });
  app.open.value = true;
  await vue.nextTick();
  props.live = false;
  assert.equal(app.awaitingSync.value, true);
  assert.equal(app.activityPrefix.value, '等待同步');
  assert.equal(app.toolStatus.value, '等待同步');
  assert.equal(app.commandOutput.value, '第一行\n仍保留的输出');
  assert.equal(app.detailsOpen.value, true);
  assert.equal(props.item.status, 'inProgress');
  props.live = true;
  assert.equal(app.activityPrefix.value, '正在运行');
  props.item.status = 'completed';
  assert.equal(app.activityPrefix.value, '已运行');
  assert.equal(app.toolStatus.value, '完成');
  assert.equal(app.detailsOpen.value, true);
});

test('运行过程保留最新运行项，隐藏重复摘要并保留断线和完成状态', t => {
  const { app, props } = fixture(t, 'ActivityGroup', { groupProgress: true, summaryHidden: true, running: true, items: [
    { id: 'old', type: 'commandExecution', command: 'npm run build', status: 'inProgress' },
    { id: 'current', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
  ] });
  assert.equal(app.latestRunning.value.id, 'current');
  assert.equal(app.expanded.value, true);
  props.items[1].status = 'completed';
  assert.equal(app.latestRunning.value.id, 'old');
  props.live = false;
  assert.equal(app.label.value, '等待连接同步…');
  props.items[0].status = 'completed';
  props.running = false;
  assert.equal(app.label.value, '运行了 2 个命令');
});

test('桌面过程完成后默认收起，失败自动展开，用户选择在状态变化后保留', t => {
  const { app, props } = fixture(t, 'ActivityGroup', { running: true, items: [
    { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '检查中' },
    { id: 'cmd', type: 'commandExecution', status: 'inProgress' },
    { id: 'image', type: 'imageView', path: '/fixture/check.png' },
  ] });
  assert.equal(app.expanded.value, true);
  props.items[1].status = 'completed';
  props.running = false;
  assert.equal(app.expanded.value, false);
  assert.equal(app.rows.value.length, 3);
  props.items[1].status = 'failed';
  assert.equal(app.expanded.value, true);
  assert.equal(app.label.value, '运行了命令 · 已查看 1 张图像');
  assert.equal(app.failureCount.value, 1);
  props.completed = true;
  assert.equal(app.expanded.value, false, '整轮完成后，过程中的失败记录仍可从摘要展开');
  assert.equal(app.label.value, '运行了命令 · 已查看 1 张图像');
  assert.equal(app.failureCount.value, 1);
  app.expandedByUser.value = true;
  assert.equal(app.expanded.value, true);
  app.expandedByUser.value = false;
  assert.equal(app.expanded.value, false);
  props.running = true;
  assert.equal(app.expanded.value, false);
});

test('连接展示变化不清空已渲染正文，恢复后的文本继续更新', async t => {
  const { app, props } = fixture(t, 'ItemView', { item: { id: 'reply', type: 'agentMessage', text: '已有正文' }, streaming: true });
  props.live = false;
  await vue.nextTick();
  assert.equal(app.displayText.value, '已有正文');
  props.live = true;
  props.item.text += '，连接恢复后继续。';
  await vue.nextTick();
  assert.equal(app.displayText.value, '已有正文，连接恢复后继续。');
});

test('桌面完成耗时放在回复前，过程摘要保留失败记录而不冒充成功', t => {
  const { app } = fixture(t, 'TurnView', { desktopWorkspace: true, turn: { id: 'done', status: 'completed', durationMs: 82000, items: [
    { id: 'user', type: 'userMessage', content: [] }, { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: '完成' },
  ] } });
  assert.equal(app.summaryIndex.value, 1);
  assert.equal(app.duration.value, '用时 1 分钟 22 秒');
  const { app: group } = fixture(t, 'ActivityGroup', { running: false, completed: true, summary: app.duration.value,
    items: [{ id: 'cmd', type: 'commandExecution', status: 'failed' }] });
  assert.equal(group.label.value, '用时 1 分钟 22 秒');
  assert.equal(group.failureCount.value, 1);
  assert.equal(group.expanded.value, false);
});

test('当前轮次追加文字不刷新已有工具分组，工具结果、顺序及失败状态仍及时更新', async t => {
  const command = { id: 'cmd', type: 'commandExecution', status: 'completed' };
  const answer = { id: 'reply', type: 'agentMessage', text: '已有正文' };
  const { app, props } = fixture(t, 'TurnView', { turn: { id: 'turn', status: 'inProgress', items: [command, answer] } });
  const original = app.blocks.value;
  let changes = 0;
  const stop = vue.watch(() => app.blocks.value[0].items, () => changes++);
  t.after(stop);
  for (let index = 0; index < 20; index++) {
    props.turn = { ...props.turn, items: [command, { ...answer, text: '已有正文' + index }] };
    await vue.nextTick();
  }
  assert.equal(changes, 0);
  assert.equal(app.blocks.value[0], original[0]);
  assert.equal(app.blocks.value[1].items[0].text, '已有正文19');
  const latest = app.blocks.value;
  props.turn = { ...props.turn, items: [...props.turn.items, { id: 'hidden', type: 'reasoning', summary: ['思考更新'] }] };
  await vue.nextTick();
  assert.equal(app.blocks.value, latest);
  const failed = { ...command, status: 'failed', exitCode: 1 };
  props.turn = { ...props.turn, status: 'failed', error: { message: '命令失败' }, items: [failed, answer] };
  await vue.nextTick();
  assert.equal(changes, 1);
  assert.equal(app.blocks.value[0].items[0], failed);
  assert.equal(app.failed.value, true);
  assert.equal(app.failureMessage.value, '命令失败');
  props.turn = { ...props.turn, error: { message: 'exceeded retry limit, last status: 429 Too Many Requests' } };
  assert.match(app.failureMessage.value, /请求受限（429）/);
  props.turn = { ...props.turn, error: '第 429 行命令失败' };
  assert.equal(app.failureMessage.value, '第 429 行命令失败');
  const changed = app.blocks.value[0];
  const user = { id: 'user', type: 'userMessage', content: [] };
  props.turn = { ...props.turn, items: [user, failed, answer] };
  assert.deepEqual(app.blocks.value.map(block => block.id), ['user', 'cmd', 'reply']);
  assert.equal(app.blocks.value[1], changed);
  props.turn = { ...props.turn, items: [user, answer] };
  assert.deepEqual(app.blocks.value.map(block => block.id), ['user', 'reply']);
  assert.deepEqual(original[0].items, [command]);
});
