import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { isSubagentItem, subagentDetails, subagentErrorWithoutTarget, subagentLabel, subagents } from '../../apps/mobile/src/features/conversation/subagentPresentation.ts';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import { requestItem } from '../../apps/mobile/src/api.ts';
import { subagentTargets } from '../../apps/mobile/src/features/composer/subagentDelegation.ts';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { conversationLink, setConversationAddress } from '../../apps/mobile/src/features/conversation/links.ts';
import * as conversationHistory from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';

const { activitySummary, conversationBlocks, itemFailed, itemLabel, presentedItem } = presentation;
const collapseMotion = {};
const subagentSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/SubagentActivity.vue', import.meta.url), 'utf8');
const activityGroupSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/ActivityGroup.vue', import.meta.url), 'utf8');
const itemViewSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/ItemView.vue', import.meta.url), 'utf8');
const collapseSource = readFileSync(new URL('../../apps/mobile/src/components/CollapseMotion.vue', import.meta.url), 'utf8');
const collapseSetup = ts.transpileModule(compileScript(parse(collapseSource).descriptor, { id: 'subagent-collapse-test' }).content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
function compileActivity(name) {
  const filename = name + '.vue';
  const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/' + filename, import.meta.url), 'utf8');
  const { descriptor } = parse(source, { filename });
  const id = name + '-presentation-test';
  const script = compileScript(descriptor, { id });
  const template = compileTemplate({
    id, filename, source: descriptor.template.content,
    compilerOptions: { bindingMetadata: script.bindings },
  });
  const compiled = ts.transpileModule(script.content + '\n' + template.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(dependency => {
    if (dependency === 'vue') return { ...vue, onUnmounted: vue.onScopeDispose, useId: () => id };
    if (dependency === '@element-plus/icons-vue') return { ArrowRight: 'arrow-icon', ArrowDown: 'down-icon', Warning: 'warning-icon' };
    if (dependency === './subagentPresentation') return { isSubagentItem, subagentDetails, subagentErrorWithoutTarget };
    if (dependency === './links') return { conversationLink };
    if (dependency === './itemPresentation') return presentation;
    if (dependency === './useConversationHistory') return conversationHistory;
    if (dependency === '../../api') return { requestItem };
    if (dependency === './SubagentActivity.vue') return subagentComponent;
    if (dependency === '../../components/CollapseMotion.vue') return { __esModule: true, default: collapseMotion };
    if (dependency === './ActivityIcon.vue') return { __esModule: true, default: 'activity-icon' };
    return {};
  }, module, module.exports);
  return module.exports;
}

const subagentComponent = compileActivity('SubagentActivity');
const itemViewComponent = compileActivity('ItemView');

function subagentActivityView(item, component = subagentComponent, threadId = 'parent') {
  const scope = vue.effectScope();
  const props = vue.reactive({ item, threadId, live: true, theme: 'light' });
  const app = scope.run(() => component.default.setup(props, { expose() {}, emit() {} }));
  const render = () => component.render({}, [], props, vue.proxyRefs(app));
  return { app, props, scope, render };
}

function collapseMotionFixture(t) {
  const module = { exports: {} };
  const field = {};
  const document = { activeElement: field, body: {} };
  new Function('require', 'module', 'exports', 'document', 'matchMedia', collapseSetup)(
    () => ({ ...vue, onBeforeUnmount: vue.onScopeDispose }), module, module.exports, document, () => ({ matches: false }),
  );
  const events = [];
  const toggle = vue.markRaw({ focus() { document.activeElement = this; } });
  const props = vue.reactive({ open: true, focusTarget: toggle });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const app = scope.run(() => module.exports.default.setup(props, { expose() {}, emit(name) { events.push(name); } }));
  app.container.value = { contains: target => target === field, getBoundingClientRect() {} };
  const end = propertyName => app.onTransitionEnd({ target: app.container.value, propertyName });
  return { app, props, document, field, toggle, events, end };
}

function subagentNodes(node, matches) {
  if (matches(node)) return [node];
  return Array.isArray(node.children) ? node.children.flatMap(child => subagentNodes(child, matches)) : [];
}

function subagentEntries(view) {
  return subagentNodes(view.render(), node => node.type === 'li');
}

function subagentActivityRows(view) {
  return subagentEntries(view).map(entry => {
    const link = entry.children.find(node => node.type === 'a');
    const heading = entry.children.find(node => node.props?.class === 'subagent-heading');
    const status = heading.children.find(node => node.props?.class?.includes('subagent-status'));
    assert.equal(link.props.title, entry.key);
    return {
      id: entry.key,
      status: status.children,
      action: link.children[0].children.trim(),
      message: entry.children.find(node => node.props?.class === 'subagent-text')?.children || '',
      href: link.props.href,
      linkLabel: link.props['aria-label'],
    };
  });
}

function subagentActivityMeta(view) {
  return subagentEntries(view).map(entry => entry.children.find(node => node.props?.class === 'subagent-meta')?.children || '');
}

function subagentActivityPathTitles(view) {
  return subagentEntries(view).map(entry => {
    const heading = entry.children.find(node => node.props?.class === 'subagent-heading');
    const name = heading.children.find(node => node.props?.class === 'subagent-name');
    return name.props.title;
  });
}

function subagentFocusableNodes(view) {
  return subagentNodes(view.render(), node => node.type === 'a' || node.props?.tabindex === '0')
    .map(node => [node.type, node.props?.['aria-label'] || node.props?.href]);
}

test('子任务详情按任务、结果、错误和链接顺序进入 Tab，空态只保留状态提示', t => {
  const view = subagentActivityView({
    id: 'tab-order', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', prompt: '检查两个目标',
    receiverThreadIds: ['result', 'error'], agentsStates: {
      result: { name: '结果', status: 'completed', message: '结果正文' },
      error: { name: '错误', status: 'errored', message: '错误正文' },
    },
  });
  t.after(() => view.scope.stop());
  assert.deepEqual(subagentFocusableNodes(view), [
    ['div', '任务内容'],
    ['div', '已完成 · 结果 · result'], ['a', '查看结果 · 结果 · result'],
    ['div', '执行失败 · 错误 · error'], ['a', '打开子对话 · 错误 · error'],
  ]);

  const failed = subagentActivityView({ id: 'tab-error', type: 'subAgentActivity', kind: 'errored', message: '无目标错误' });
  t.after(() => failed.scope.stop());
  assert.deepEqual(subagentFocusableNodes(failed), [['div', '子智能体执行失败']]);
  const failedEmpty = failed.render().children.find(node => node.props?.class === 'subagent-empty');
  assert.equal(failedEmpty.props.role, 'status');
  assert.equal(failedEmpty.props.tabindex, undefined);

  const empty = subagentActivityView({ id: 'tab-empty', type: 'collabAgentToolCall', receiverThreadIds: [], agentsStates: {} });
  t.after(() => empty.scope.stop());
  assert.deepEqual(subagentFocusableNodes(empty), []);
  const emptyState = empty.render().children.find(node => node.props?.class === 'subagent-empty');
  assert.equal(emptyState.props.role, 'status');
  assert.equal(emptyState.props.tabindex, undefined);
});

test('短屏与短横屏保留长任务、结果滚动和链接入口，折叠使用对应回焦目标', t => {
  const prompt = '长任务内容/'.repeat(900);
  const result = '长结果内容/'.repeat(900);
  const item = {
    id: 'short-layout', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', prompt,
    receiverThreadIds: ['child'], agentsStates: {
      child: { name: '检查', status: 'completed', message: result },
    },
  };
  const view = subagentActivityView(item);
  t.after(() => view.scope.stop());
  const texts = subagentNodes(view.render(), node => node.props?.class === 'subagent-text');
  assert.deepEqual(texts.map(node => node.children), [prompt, result]);
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.href, row.linkLabel]), [
    ['child', '/?thread=child', '查看结果 · 检查 · child'],
  ]);

  assert.match(subagentSource, /\.subagent-list \{[^}]*max-height: min\(60vh, 640px\);[^}]*overflow: auto;/s);
  assert.match(subagentSource, /\.subagent-text \{[^}]*max-height: min\(40vh, 320px\);[^}]*overflow: auto;[^}]*scrollbar-gutter: stable;[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/s);
  assert.match(subagentSource, /\.subagent-link \{[^}]*min-height: 44px;/s);
  assert.match(subagentSource, /:data-agent-state="agentState\(agent\)"/);
  assert.match(subagentSource, /<div[^>]*class="tool-section-label subagent-result-label">返回<\/div>/);
  const list = subagentNodes(view.render(), node => node.props?.class === 'subagent-list')[0];
  assert.equal(list.props['aria-label'], '子任务，共 1 项');
  assert.match(activityGroupSource, /<CollapseMotion[^>]*:focus-target="toggle"/s);
  assert.match(itemViewSource, /<CollapseMotion[^>]*:focus-target="summary"/s);
  assert.match(collapseSource, /:inert="!open"/);
  assert.match(collapseSource, /if \(container\.value\?\.contains\(document\.activeElement\)\)/);
});

test('CollapseMotion 收起时回到活动入口，重开保留内容且不抢走外移焦点', async t => {
  const fixture = collapseMotionFixture(t);
  fixture.props.open = false;
  await vue.nextTick();
  assert.equal(fixture.document.activeElement, fixture.toggle);
  fixture.end('grid-template-rows');
  assert.equal(fixture.app.mounted.value, false);
  assert.deepEqual(fixture.events, ['after-close']);

  fixture.props.open = true;
  await vue.nextTick();
  await vue.nextTick();
  assert.equal(fixture.app.mounted.value, true);
  assert.equal(fixture.app.expanded.value, true);
  const external = {};
  fixture.document.activeElement = external;
  fixture.props.open = false;
  await vue.nextTick();
  assert.equal(fixture.document.activeElement, external);
});

test('子智能体生命周期保留名称、模型和子线程身份，不把启动当成完成', () => {
  const item = { id: 'started', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/research', model: 'model-a', reasoningEffort: 'high' };
  const agent = subagents(item)[0];
  assert.equal(agent.id, 'child');
  assert.equal(agent.name, 'research');
  assert.equal(agent.status, '已启动');
  assert.equal(agent.completed, false);
  assert.equal(agent.model, 'model-a');
  assert.equal(agent.effort, 'high');
  assert.equal(subagentLabel(item), '已启动子智能体 · research');
  assert.equal(subagents({ ...item, kind: 'completed' })[0].completed, true);
  assert.equal(subagents({ ...item, kind: 'interrupted' })[0].status, '已中断');
  assert.equal(subagents({ ...item, kind: 'interacted' })[0].status, '已联系');
});

test('启动记录补齐详情与终态换版时，链接始终指向子对话，缺少目标时移除旧入口', t => {
  const started = {
    id: 'attachment-link', type: 'subAgentActivity', kind: 'started',
    agentThreadId: 'attachment-child', agentPath: '/root/附件核对',
  };
  const view = subagentActivityView(started);
  t.after(() => view.scope.stop());
  const initial = [{
    id: 'attachment-child', status: '已启动', action: '打开子对话', message: '',
    href: '/?thread=attachment-child', linkLabel: '打开子对话 · 附件核对 · attachment-child',
  }];
  assert.deepEqual(subagentActivityRows(view), initial);

  // 浏览器样例直接给完整条目，桥接摘要按活动 ID 和版本补读，跳转仍用 agentThreadId。
  const summary = { ...started, detailsAvailable: true, detailVersion: 'history:21' };
  view.props.item = presentedItem(summary, started, 'history:21');
  assert.deepEqual(subagentActivityRows(view), initial);
  const completed = { ...summary, kind: 'completed', detailVersion: 'history:22' };
  assert.equal(presentedItem(completed, started, 'history:21'), completed);
  view.props.item = presentedItem(completed, { message: '附件核对完毕' }, 'history:22');
  assert.deepEqual(subagentActivityRows(view), [{
    id: 'attachment-child', status: '已完成', action: '查看结果', message: '附件核对完毕',
    href: '/?thread=attachment-child', linkLabel: '查看结果 · 附件核对 · attachment-child',
  }]);

  view.props.item = { ...started, agentThreadId: '' };
  assert.deepEqual(subagentActivityRows(view), []);
  assert.equal(view.render().children.find(node => node.props?.class === 'subagent-empty').children, '暂无可查看的子对话。');
});

test('协作调用的完成状态与子智能体本身的执行状态分别呈现，结果文本完整保留', () => {
  const item = { id: 'call', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child-a', 'child-a', 'child-b'], agentsStates: {
    'child-a': { status: 'running', message: null },
    'child-b': { status: 'completed', message: '完整结果\n' + '长行'.repeat(500) },
    'child-c': { status: 'errored', message: '执行失败详情' },
  } };
  const agents = subagents(item);
  assert.deepEqual(agents.map((agent) => agent.id), ['child-a', 'child-b', 'child-c']);
  assert.equal(agents[0].status, '执行中');
  assert.equal(agents[0].completed, false);
  assert.equal(agents[1].message, item.agentsStates['child-b'].message);
  assert.equal(agents[2].failed, true);
  assert.equal(subagentLabel(item), '已结束等待 · 1 项未成功');
});

test('无目标的等待不虚构子对话，其他工具仍沿用原渲染', () => {
  assert.deepEqual(subagents({ id: 'wait', type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: [], agentsStates: {} }), []);
  assert.deepEqual(subagents({ id: 'missing', type: 'subAgentActivity', kind: 'started' }), []);
  const activity = { id: 'blank', type: 'subAgentActivity', kind: 'started', agentThreadId: '  ', agentPath: '/root/check' };
  assert.equal(itemLabel(activity), '已启动子智能体');
  assert.equal(itemLabel({ ...activity, agentThreadId: 'child', agentPath: '' }), '已启动子智能体 · 子智能体');
  assert.equal(isSubagentItem({ id: 'command', type: 'commandExecution' }), false);
});

test('失败活动没有有效目标时仍可读到完整错误，目标补齐后只在对应行展示', t => {
  const message = '执行失败\n' + '长错误'.repeat(500);
  const failed = { id: 'failed', type: 'subAgentActivity', kind: 'errored', agentThreadId: '  ', message };
  const view = subagentActivityView(failed);
  t.after(() => view.scope.stop());
  const detail = name => view.render().children.find(node => node.props?.class === name);
  assert.equal(itemLabel(failed), '子智能体执行失败');
  assert.deepEqual(subagentActivityRows(view), []);
  const error = detail('subagent-text');
  assert.equal(error.children, message);
  assert.equal(error.props.tabindex, '0');
  assert.equal(error.props['aria-label'], '子智能体执行失败');
  assert.equal(detail('subagent-empty').children, '暂无可查看的子对话。');
  assert.equal(detail('subagent-empty').props.role, 'status');

  view.props.item = { ...failed, agentThreadId: 'child' };
  assert.equal(detail('subagent-text'), undefined);
  assert.equal(detail('subagent-empty'), undefined);
  assert.deepEqual(subagentActivityRows(view).map(row => [row.status, row.message, row.href]), [
    ['执行失败', message, '/?thread=child'],
  ]);

  view.props.item = { ...failed, message: '  ' };
  assert.equal(detail('subagent-text'), undefined);
  const prompt = '待检查的路径/'.repeat(500);
  view.props.item = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'failed', message, prompt };
  const texts = subagentNodes(view.render(), node => node.props?.class === 'subagent-text');
  assert.deepEqual(texts.map(node => node.children), [prompt]);
  assert.equal(detail('subagent-empty').props.role, 'status');
  assert.deepEqual(subagentActivityRows(view), []);
});

test('多目标记录按出现顺序去重，兼容缺失状态和单个目标值', () => {
  const agents = subagents({
    id: 'call', type: 'collabAgentToolCall', receiverThreadIds: [' child-a ', '', 'child-a', '  '],
    agentsStates: {
      'child-b': { status: 'running' },
      'child-a': { status: 'completed' },
      '': { status: 'errored' },
    },
  });
  assert.deepEqual(agents.map(agent => agent.id), ['child-a', 'child-b']);
  assert.equal(agents[0].completed, true);
  assert.equal(agents[1].status, '执行中');
  assert.deepEqual(subagents({ id: 'single', type: 'collabAgentToolCall', receiverThreadIds: 'child-c' }), [
    { id: 'child-c', name: '子智能体 child-c', path: '', status: '查看子对话', failed: false, completed: false, model: '', effort: '', message: '' },
  ]);
});

test('合成终态错误和 Windows 路径保留可跳转身份与长错误文本', () => {
  const activity = subagents({
    id: 'failed', type: 'subAgentActivity', kind: 'errored', agentThreadId: 'child-error',
    agentPath: 'C:\\workspace\\research', message: '错误详情\n' + '长文本'.repeat(300),
  })[0];
  assert.equal(activity.name, 'research');
  assert.equal(activity.status, '执行失败');
  assert.equal(activity.failed, true);
  assert.equal(activity.message.length, 905);
  assert.equal(subagentLabel({ id: 'failed', type: 'subAgentActivity', kind: 'errored', agentThreadId: 'child-error', agentPath: 'C:\\workspace\\research' }), '子智能体执行失败 · research');

  const states = subagents({
    id: 'states', type: 'collabAgentToolCall', receiverThreadIds: ['child-error', 'child-missing', 'child-stop'],
    agentsStates: {
      'child-error': { status: 'failed', message: '失败' },
      'child-missing': { status: 'notFound' },
      'child-stop': { status: 'shutdown' },
    },
  });
  assert.deepEqual(states.map(agent => [agent.status, agent.failed]), [
    ['执行失败', true], ['未找到', true], ['已关闭', false],
  ]);
  assert.equal(subagentLabel({
    id: 'states', type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child-error'],
    agentsStates: { 'child-error': { status: 'failed' } },
  }), '已结束等待 · 1 项未成功');
  assert.equal(conversationLink(states[0].id), '/?thread=child-error');
});

test('同轮补回同名旧活动后，增量保留两个目标，按版本展开详情再区分各自结果', () => {
  const a = '10000000-0000-7000-8000-00000000000a';
  const b = '10000000-0000-7000-8000-00000000000b';
  const first = { id: 'first', type: 'subAgentActivity', agentThreadId: a, agentPath: '/root/red/check', kind: 'started' };
  const second = { ...first, id: 'second', agentThreadId: b, agentPath: '/root/blue/check' };
  const wait = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress', receiverThreadIds: [b, a] };
  const history = [{ id: 'parent', status: 'inProgress', items: [first, second, wait] }];
  const summary = { ...wait, status: 'completed', detailsAvailable: true, detailVersion: 'v2' };
  const [merged] = mergeStreamUpdate(history, {
    turns: [{ id: 'parent', status: 'completed', itemsPartial: true, itemOrder: [wait.id] }],
    updates: [{ turnId: 'parent', item: summary }],
  });
  const [group] = conversationBlocks(merged.items, [], 'thread');
  assert.deepEqual(group.items, [first, second, summary]);
  assert.equal(activitySummary(group.items), '调用了 2 个子智能体');
  assert.equal(itemLabel(group.items.at(-1)), '已结束等待');
  assert.deepEqual(subagentTargets([{ items: group.items }]).map(agent => agent.status), ['已启动', '已启动']);

  const detail = presentedItem(group.items.at(-1), { ...wait, status: 'completed', agentsStates: {
    [a]: { status: 'errored', message: '检查失败' }, [b]: { status: 'completed', message: '已检查' },
  } }, 'v2');
  assert.equal(itemLabel(detail), '已结束等待 · 1 项未成功');
  assert.deepEqual(subagentTargets([{ items: [first, second, detail] }]).map(agent => [agent.id, agent.path, agent.status]), [
    [a, first.agentPath, '执行失败'], [b, second.agentPath, '已完成'],
  ]);
  const entries = subagentDetails(detail);
  assert.deepEqual(entries.map(agent => [agent.meta, agent.action, conversationLink(agent.id)]), [
    [b, '查看结果', '/?thread=' + b], [a, '打开子对话', '/?thread=' + a],
  ]);
  assert.notEqual(subagentDetails(first)[0].linkLabel, subagentDetails(second)[0].linkLabel);
});

test('接收者与状态表用相同的 ID 去重，重名目标保留各自的状态、链接和完整消息', () => {
  const item = { id: 'same', type: 'collabAgentToolCall', receiverThreadIds: [' b ', 'a', 'b'], agentsStates: {
    ' a ': { name: '检查', status: 'errored', message: 'A' },
    ' b ': { name: '检查', status: 'running', message: 'B' },
    ' c ': { name: '汇总', status: 'completed', model: 'model', reasoningEffort: 'high' },
    ' ': { status: 'errored' },
  } };
  const entries = subagentDetails(item);
  assert.deepEqual(entries.map(agent => [agent.id, agent.meta, agent.message]), [
    ['b', 'b', 'B'], ['a', 'a', 'A'], ['c', 'model · high', ''],
  ]);
  assert.deepEqual(entries.slice(0, 2).map(agent => agent.linkLabel), ['打开子对话 · 检查 · b', '打开子对话 · 检查 · a']);
  assert.equal(activitySummary([item]), '调用了 3 个子智能体');
  assert.equal(subagentLabel(item), '子智能体协作 · 1 项未成功');
});

test('详情模板把重名子任务的完整 ID 显示在可见辅助信息中', t => {
  const firstId = 'child-same-a';
  const secondId = 'child-same-b';
  const item = {
    id: 'same-visible', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [firstId, secondId], detailVersion: 'v1', detailsAvailable: true,
    agentsStates: {
      [firstId]: { name: '检查', status: 'completed', message: '甲结果' },
      [secondId]: { name: '检查', status: 'errored', message: '乙错误' },
    },
  };
  const view = subagentActivityView(item);
  t.after(() => view.scope.stop());

  assert.deepEqual(subagentActivityMeta(view), [firstId, secondId]);
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.status, row.href, row.linkLabel]), [
    [firstId, '已完成', '/?thread=' + firstId, '查看结果 · 检查 · ' + firstId],
    [secondId, '执行失败', '/?thread=' + secondId, '打开子对话 · 检查 · ' + secondId],
  ]);
});

test('发送失败或等待中断仅更新调用摘要，不推断子任务结果，也不覆盖旧活动的终态', () => {
  const finished = { id: 'old', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child', agentPath: '/root/check' };
  const send = { id: 'send', type: 'collabAgentToolCall', tool: 'sendInput', status: 'failed', receiverThreadIds: ['child'], detailsAvailable: true };
  assert.equal(itemLabel(send), '向子智能体发送消息失败');
  assert.equal(itemLabel({ ...send, tool: 'sendMessage' }), '向子智能体发送消息失败');
  assert.deepEqual(subagentTargets([{ items: [finished, send] }]), subagentTargets([{ items: [finished] }]));
  assert.equal(subagentDetails(send)[0].action, '打开子对话');
  assert.equal(itemLabel({ ...send, tool: 'wait' }), '等待子智能体失败');
  assert.equal(itemLabel({ ...send, tool: 'wait', status: 'interrupted' }), '等待子智能体已中断');
  assert.equal(itemLabel({ ...send, tool: 'wait', status: undefined }), '等待子智能体');
});

test('折叠摘要只读取已知状态，保留等待中和已结束的区别', () => {
  const item = { id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress',
    agentsStates: { child: { status: 'notFound', get message() { assert.fail('折叠摘要不应读取结果正文'); } } } };
  assert.equal(subagentLabel(item), '正在等待子智能体');
  assert.equal(subagentLabel({ ...item, status: 'completed' }), '已结束等待 · 1 项未成功');
});

test('折叠组跨活动去重且不读结果，展开按接收顺序保留子任务失败和链接', () => {
  let stateReads = 0;
  let messageReads = 0;
  const error = '检查失败\n' + '错误详情'.repeat(500);
  const activity = {
    id: 'activity', type: 'subAgentActivity', kind: 'completed', agentThreadId: ' child-a ', agentPath: '/root/check',
    get message() { messageReads++; return '检查结果'; },
  };
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [' child-b ', 'child-a', 'child-b', '  '],
    agentsStates: {
      'child-c': { status: 'completed', get message() { messageReads++; return '汇总结果'; } },
      'child-b': { status: 'completed', message: '旧结果' },
      get ' child-b '() {
        stateReads++;
        return { status: 'errored', get message() { messageReads++; return error; } };
      },
      ' ': { status: 'failed' },
    },
  };
  const command = { id: 'command', type: 'commandExecution', status: 'failed', exitCode: 2 };
  const [group] = conversationBlocks([activity, wait, command], [], 'thread');
  assert.equal(activitySummary(group.items), '运行了命令 · 调用了 3 个子智能体');
  const send = {
    id: 'send', type: 'collabAgentToolCall', tool: 'sendInput', receiverThreadIds: ' child-d ',
    agentsStates: { ' child-c ': { status: 'completed' }, 'child-e': { status: 'running' } },
  };
  assert.equal(activitySummary([wait, send]), '调用了 5 个子智能体');
  assert.equal(stateReads, 0);
  assert.deepEqual(group.items.filter(itemFailed), [command]);
  assert.equal(itemLabel(activity), '子智能体已完成 · check');
  assert.equal(itemLabel(wait), '已结束等待 · 1 项未成功');
  assert.equal(messageReads, 0);

  assert.equal(subagentDetails(activity)[0].message, '检查结果');
  assert.deepEqual(subagentDetails(wait).map(agent => [conversationLink(agent.id), agent.action, agent.failed, agent.message]), [
    ['/?thread=child-b', '打开子对话', true, error],
    ['/?thread=child-a', '打开子对话', false, ''],
    ['/?thread=child-c', '查看结果', false, '汇总结果'],
  ]);
  assert.equal(messageReads, 3);
});

test('同组活动反复更新时只读展开项的长任务和结果，同 ID 换版后读取新内容', t => {
  const reads = [];
  const prompt = '逐项检查\n' + '任务内容'.repeat(500);
  const result = '检查完成\n' + '结果内容'.repeat(500);
  const error = '执行失败\n' + '错误详情'.repeat(500);
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['a', 'b', 'a'],
    get prompt() { reads.push('prompt'); return prompt; },
    agentsStates: {
      a: { name: '检查', status: 'completed', get message() { reads.push('a'); return result; } },
      b: { name: '检查', status: 'errored', get message() { reads.push('b'); return error; } },
    },
  };
  const sibling = kind => ({
    id: 'other', type: 'subAgentActivity', agentThreadId: 'c', kind,
    get message() { assert.fail('未展开的同组活动不应读取结果'); },
  });
  let turns = [{ id: 'parent', status: 'completed', items: [sibling('started'), wait] }];
  let blocks = conversationBlocks(turns[0].items, [], 'thread');
  assert.equal(activitySummary(blocks[0].items), '调用了 3 个子智能体');
  assert.equal(itemLabel(wait), '已结束等待 · 1 项未成功');
  assert.deepEqual(reads, []);

  const view = subagentActivityView(wait);
  t.after(() => view.scope.stop());
  assert.deepEqual(subagentActivityRows(view).map(row => row.message), [result, error]);
  const texts = subagentNodes(view.render(), node => node.props?.class === 'subagent-text');
  assert.deepEqual(texts.map(node => [node.props.tabindex, node.props.role, node.props['aria-label'], node.children]), [
    ['0', 'group', '任务内容', prompt],
    ['0', 'group', '已完成 · 检查 · a', result],
    ['0', 'group', '执行失败 · 检查 · b', error],
  ]);
  assert.deepEqual(reads.sort(), ['a', 'b', 'prompt']);
  reads.length = 0;
  for (const kind of ['interacted', 'completed']) {
    turns = mergeStreamUpdate(turns, { updates: [{ turnId: 'parent', item: sibling(kind) }] });
    blocks = conversationBlocks(turns[0].items, blocks, 'thread');
    assert.equal(activitySummary(blocks[0].items), '调用了 3 个子智能体');
    view.props.item = blocks[0].items[1];
    assert.deepEqual(subagentActivityRows(view).map(row => row.message), [result, error]);
  }
  assert.deepEqual(reads, []);

  view.props.item = {
    id: wait.id, type: wait.type, prompt: '复核', receiverThreadIds: ['b'],
    agentsStates: { b: { status: 'completed', get message() { reads.push('new'); return '复核通过'; } } },
  };
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.message]), [['b', '复核通过']]);
  assert.equal(view.app.prompt.value, '复核');
  assert.deepEqual(reads, ['new']);
});

test('同一等待记录换版后按新接收者计数，旧详情的子任务错误不覆盖本次调用失败', () => {
  const start = { id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child-a' };
  const wait = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['child-a', 'child-b'], detailsAvailable: true, detailVersion: 'v1',
  };
  const turn = { id: 'parent', status: 'completed', items: [start, wait] };
  const before = conversationBlocks(turn.items, [], 'thread');
  assert.equal(activitySummary(before[0].items), '调用了 2 个子智能体');

  const failed = { ...wait, status: 'failed', receiverThreadIds: ' child-a ', detailVersion: 'v2' };
  const [updated] = mergeStreamUpdate([turn], { updates: [{ turnId: turn.id, item: failed }] });
  const [group] = conversationBlocks(updated.items, before, 'thread');
  assert.equal(activitySummary(group.items), '调用了 1 个子智能体');
  const current = group.items[1];
  const old = { ...wait, agentsStates: { 'child-a': { status: 'errored', message: '旧错误' } } };
  const pending = presentedItem(current, old, 'v1');
  assert.equal(itemLabel(pending), '等待子智能体失败');
  assert.deepEqual(subagentDetails(pending).map(agent => [agent.id, agent.message]), [['child-a', '']]);

  const detail = presentedItem(current, { agentsStates: { 'child-a': { status: 'completed', message: '已完成检查' } } }, 'v2');
  assert.equal(itemFailed(detail), true);
  assert.deepEqual(subagentDetails(detail).map(agent => [agent.id, agent.action, agent.message]), [
    ['child-a', '查看结果', '已完成检查'],
  ]);
});

test('同一父聊天的协作活动从多目标换版为零目标后，折叠与展开都移除旧目标', () => {
  const initial = {
    id: 'wait-zero', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['child-a', 'child-b'], detailVersion: 'v1', detailsAvailable: true,
    agentsStates: {
      'child-a': { name: '检查', status: 'completed', message: 'A' },
      'child-b': { name: '汇总', status: 'errored', message: '旧错误' },
    },
  };
  const parent = { id: 'parent-zero', status: 'completed', items: [initial] };
  const [updated] = mergeStreamUpdate([parent], {
    turns: [{ id: parent.id, status: 'completed', itemOrder: [initial.id] }],
    updates: [{ turnId: parent.id, item: {
      ...initial, receiverThreadIds: [], agentsStates: {}, detailVersion: 'v2',
    } }],
  });
  const [group] = conversationBlocks(updated.items, [], 'thread');
  const current = group.items[0];
  assert.equal(activitySummary(group.items), '已结束等待');
  assert.equal(itemLabel(current), '已结束等待');
  assert.deepEqual(subagentDetails(current), []);
  const detail = presentedItem(current, {
    ...current, agentsStates: {}, detailVersion: 'v2',
  }, 'v2');
  assert.deepEqual(subagentDetails(detail), []);
  assert.equal(JSON.stringify(detail).includes('child-a'), false);
  assert.equal(JSON.stringify(detail).includes('旧错误'), false);
});

test('移除失败目标后只保留同名不同 ID 的目标状态、计数和跳转', () => {
  const failedId = 'child-failed';
  const keptId = 'child-kept';
  const initial = {
    id: 'wait-remove', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [failedId, keptId], detailVersion: 'v1', detailsAvailable: true,
    agentsStates: {
      [failedId]: { name: '检查', status: 'errored', message: '旧错误详情' },
      [keptId]: { name: '检查', status: 'completed', message: '保留结果' },
    },
  };
  const parent = { id: 'parent-remove', status: 'completed', items: [initial] };
  const [before] = conversationBlocks(parent.items, [], 'thread');
  assert.equal(activitySummary(before.items), '调用了 2 个子智能体');
  assert.equal(itemLabel(before.items[0]), '已结束等待 · 1 项未成功');

  const [updated] = mergeStreamUpdate([parent], {
    turns: [{ id: parent.id, status: 'completed', itemOrder: [initial.id] }],
    updates: [{ turnId: parent.id, item: {
      ...initial,
      receiverThreadIds: [keptId],
      agentsStates: { [keptId]: { name: '检查', status: 'completed', message: '保留结果' } },
      detailVersion: 'v2',
    } }],
  });
  const [after] = conversationBlocks(updated.items, [], 'thread');
  const current = after.items[0];
  assert.equal(activitySummary(after.items), '调用了 1 个子智能体');
  assert.equal(itemLabel(current), '已结束等待');

  const stale = presentedItem(current, initial, 'v1');
  const entries = subagentDetails(stale);
  assert.deepEqual(entries.map(agent => [agent.id, agent.status, agent.message, conversationLink(agent.id)]), [
    [keptId, '已完成', '保留结果', '/?thread=' + keptId],
  ]);
  assert.equal(entries[0].linkLabel.includes(failedId), false);
  assert.equal(entries[0].message.includes('旧错误详情'), false);
  assert.equal(JSON.stringify(stale).includes(failedId), false);
});

test('详情目标从两个重名项收缩到单项再归零时，模板不残留旧行', t => {
  const failedId = 'child-stale';
  const keptId = 'child-kept';
  const initial = {
    id: 'wait-template-shrink', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [failedId, keptId], detailVersion: 'v1', detailsAvailable: true,
    agentsStates: {
      [failedId]: { name: '检查', agentPath: '/root/stale/check', status: 'errored', message: '旧错误详情' },
      [keptId]: { name: '检查', agentPath: '/root/kept/check', status: 'completed', message: '保留结果' },
    },
  };
  const view = subagentActivityView(initial);
  t.after(() => view.scope.stop());
  assert.deepEqual(subagentActivityPathTitles(view), ['/root/stale/check', '/root/kept/check']);

  const parent = { id: 'parent-template-shrink', status: 'completed', items: [initial] };
  const [updated] = mergeStreamUpdate([parent], {
    turns: [{ id: parent.id, status: 'completed', itemOrder: [initial.id] }],
    updates: [{ turnId: parent.id, item: {
      ...initial,
      receiverThreadIds: [keptId],
      agentsStates: { [keptId]: { name: '检查', agentPath: '/root/kept/check', status: 'completed', message: '保留结果' } },
      detailVersion: 'v2',
    } }],
  });
  const current = updated.items[0];
  view.props.item = presentedItem(current, current, 'v2');
  assert.deepEqual(subagentActivityPathTitles(view), ['/root/kept/check']);
  assert.deepEqual(subagentActivityMeta(view), ['']);
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.status, row.message, row.href, row.linkLabel]), [
    [keptId, '已完成', '保留结果', '/?thread=' + keptId, '查看结果 · 检查 · ' + keptId],
  ]);
  assert.equal(JSON.stringify(view.render()).includes(failedId), false);
  assert.equal(JSON.stringify(view.render()).includes('旧错误详情'), false);

  view.props.item = {
    ...current, receiverThreadIds: [], agentsStates: {}, detailVersion: 'v3',
  };
  assert.deepEqual(subagentActivityRows(view), []);
  assert.equal(view.render().children.find(node => node.props?.class === 'subagent-empty').children, '暂无可查看的子对话。');
  assert.equal(JSON.stringify(view.render()).includes(keptId), false);
  assert.equal(JSON.stringify(view.render()).includes('保留结果'), false);
});

test('详情未取到时保留接收者摘要，同版详情返回后为同名目标显示对应结果和链接', t => {
  const firstId = 'child-first';
  const secondId = 'child-second';
  const summary = {
    id: 'wait-detail', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: [firstId, secondId], detailsAvailable: true, detailVersion: 'v1',
  };
  // 详情读取失败时 ItemView 保留摘要，但只有详情就绪后才挂载子任务链接。
  const pending = presentedItem(summary, undefined, 'v1');
  assert.equal(pending, summary);
  assert.deepEqual(subagentDetails(pending).map(agent => [agent.id, agent.status, agent.action]), [
    [firstId, '查看子对话', '打开子对话'],
    [secondId, '查看子对话', '打开子对话'],
  ]);

  const detail = {
    ...summary,
    prompt: '检查两个子任务',
    agentsStates: {
      [firstId]: { name: '检查', status: 'completed', message: '已完成检查' },
      [secondId]: { name: '检查', status: 'errored', message: '检查失败' },
    },
  };
  const view = subagentActivityView(presentedItem(summary, detail, 'v1'));
  t.after(() => view.scope.stop());
  assert.equal(view.app.prompt.value, '检查两个子任务');
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.status, row.action, row.message, row.href, row.linkLabel]), [
    [firstId, '已完成', '查看结果', '已完成检查', '/?thread=' + firstId, '查看结果 · 检查 · ' + firstId],
    [secondId, '执行失败', '打开子对话', '检查失败', '/?thread=' + secondId, '打开子对话 · 检查 · ' + secondId],
  ]);
});

test('同 ID 活动换版后按新接收顺序展示同名目标，状态表顺序不改变结果和链接归属', t => {
  const summary = {
    id: 'wait-order', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['child-a', 'child-b'], detailsAvailable: true, detailVersion: 'v1',
  };
  const first = {
    ...summary, agentsStates: {
      'child-b': { name: '检查', status: 'errored', message: '乙旧错误' },
      'child-a': { name: '检查', status: 'completed', message: '甲旧结果' },
    },
  };
  const view = subagentActivityView(presentedItem(summary, first, 'v1'));
  t.after(() => view.scope.stop());
  const rows = () => subagentActivityRows(view).map(row => [row.id, row.status, row.message, row.linkLabel, row.href]);
  assert.deepEqual(rows(), [
    ['child-a', '已完成', '甲旧结果', '查看结果 · 检查 · child-a', '/?thread=child-a'],
    ['child-b', '执行失败', '乙旧错误', '打开子对话 · 检查 · child-b', '/?thread=child-b'],
  ]);

  const parent = { id: 'parent', status: 'completed', items: [summary] };
  const next = { ...summary, receiverThreadIds: ['child-b', 'child-a', 'child-b'], detailVersion: 'v2' };
  const [updated] = mergeStreamUpdate([parent], { updates: [{ turnId: parent.id, item: next }] });
  const current = updated.items[0];
  const pending = presentedItem(current, first, 'v1');
  assert.deepEqual(subagents(pending).map(agent => [agent.id, agent.message]), [['child-b', ''], ['child-a', '']]);

  const detail = {
    ...next, agentsStates: {
      'child-a': { name: '检查', status: 'notFound', message: '甲未找到' },
      'child-c': { name: '汇总', status: 'running', message: '汇总中' },
      'child-b': { name: '检查', status: 'completed', message: '乙新结果' },
    },
  };
  view.props.item = presentedItem(current, detail, 'v2');
  assert.deepEqual(rows(), [
    ['child-b', '已完成', '乙新结果', '查看结果 · 检查 · child-b', '/?thread=child-b'],
    ['child-a', '未找到', '甲未找到', '打开子对话 · 检查 · child-a', '/?thread=child-a'],
    ['child-c', '执行中', '汇总中', '打开子对话 · 汇总 · child-c', '/?thread=child-c'],
  ]);
});

function subagentDetailCard(t, summary, threadId) {
  const card = vue.createSSRApp({}).runWithContext(() => subagentActivityView(summary, itemViewComponent, threadId));
  t.after(() => card.scope.stop());
  return subagentCardControls(card);
}

function subagentCardControls(card) {
  // 直接检查展开插槽，只有当前版详情就绪时才应生成子任务节点。
  const panel = () => card.render().children.find(node => node.type === collapseMotion);
  const body = () => panel().children.default()[0];
  const activity = () => subagentNodes(body(), node => node.type === subagentComponent.default)[0];
  const feedback = role => subagentNodes(body(), node => node.props?.role === role);
  async function clickSummary(expectedOpen) {
    card.render().children.find(node => node.type === 'summary').props.onClick({ preventDefault() {} });
    await vue.nextTick();
    assert.equal(panel().props.open, expectedOpen);
  }
  return { card, panel, feedback, activity, clickSummary };
}

test('子任务发送失败后快速开合与连点重试只读父活动详情，收起时返回的结果重开可用', async t => {
  const requests = [];
  const retryResponse = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET' }) => {
    requests.push([method, url]);
    if (requests.length <= 2) return Response.json({ message: '读取失败 ' + requests.length }, { status: 503 });
    return retryResponse.promise;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, panel, feedback, activity, clickSummary } = subagentDetailCard(t, {
    id: 'send', type: 'collabAgentToolCall', tool: 'sendInput', status: 'failed',
    receiverThreadIds: ['child'], detailsAvailable: true, detailVersion: 'v1',
  });
  const read = ['GET', '/api/threads/parent/item?itemId=send&version=v1'];
  await clickSummary(true);
  await clickSummary(false);
  t.mock.timers.tick(250);
  assert.deepEqual(requests, [], '收起时取消尚未开始的读取');

  await clickSummary(true);
  t.mock.timers.tick(0);
  await setImmediate();
  t.mock.timers.tick(250);
  assert.deepEqual(requests, [read], '失败后等待用户操作');
  assert.match(feedback('alert')[0].children[0].children, /读取失败 1/);
  await clickSummary(false);
  t.mock.timers.tick(250);
  assert.deepEqual(requests, [read]);
  await clickSummary(true);
  t.mock.timers.tick(0);
  await setImmediate();
  assert.deepEqual(requests, [read, read], '失败后重开只补读一次');
  const [alert] = feedback('alert');
  assert.match(alert.children[0].children, /读取失败 2/);
  assert.equal(activity(), undefined);
  const retry = alert.children.find(node => node.type === 'button');
  assert.equal(retry.children, '重试');
  retry.props.onClick();
  await vue.nextTick();
  retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.deepEqual(feedback('alert'), []);
  assert.equal(feedback('status').length, 1);
  await clickSummary(false);
  await clickSummary(true);
  t.mock.timers.tick(250);
  assert.deepEqual(requests, [read, read, read], '重开复用在途重试，不重新投递消息');
  assert.equal(activity(), undefined);

  await clickSummary(false);
  panel().props.onAfterClose();
  retryResponse.resolve(Response.json({ item: {
    agentsStates: { child: { name: '检查', status: 'completed', message: '子任务结果' } },
  } }));
  await setImmediate();
  assert.equal(panel().props.open, false);
  await clickSummary(true);
  t.mock.timers.tick(250);
  assert.deepEqual(requests, [read, read, read], '同版结果已到达，重开不再读取');
  assert.deepEqual(feedback('alert'), []);
  assert.deepEqual(feedback('status'), []);
  const [title] = subagentNodes(card.render(), node => node.props?.class?.includes('tool-title'));
  assert.equal(title.props.title, '向子智能体发送消息失败');
  const view = subagentActivityView(activity().props.item);
  t.after(() => view.scope.stop());
  assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.status, row.message, row.href]), [
    ['child', '已完成', '子任务结果', '/?thread=child'],
  ]);
});

for (const outcome of ['成功', '失败']) {
  test('子任务展开中换版，旧版详情迟到' + outcome + '后只补读并展示新版结果和链接', async t => {
    const summary = {
      id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
      detailsAvailable: true, detailVersion: 'v1', receiverThreadIds: ['old-child'],
    };
    const previous = Promise.withResolvers();
    const requests = [];
    const address = '/api/threads/parent/item?itemId=wait&version=';
    t.mock.method(globalThis, 'fetch', async url => {
      requests.push(url);
      if (url === address + 'v1') return previous.promise;
      return Response.json({ item: {
        prompt: '新版检查', agentsStates: { 'new-child': { name: '检查', status: 'completed', message: '新版结果' } },
      } });
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { card, panel, feedback, activity, clickSummary } = subagentDetailCard(t, summary);
    await clickSummary(true);
    t.mock.timers.tick(0);
    card.props.item = { ...summary, detailVersion: 'v2', receiverThreadIds: ['new-child'] };
    await vue.nextTick();
    t.mock.timers.tick(250);
    assert.deepEqual(requests, [address + 'v1']);
    assert.equal(activity(), undefined);

    previous.resolve(outcome === '成功'
      ? Response.json({ item: { agentsStates: { 'old-child': { status: 'errored', message: '旧版错误' } } } })
      : Response.json({ message: '旧版读取失败' }, { status: 503 }));
    await setImmediate();
    assert.equal(card.app.detail.value, undefined);
    assert.deepEqual(feedback('alert'), []);
    assert.equal(activity(), undefined);
    t.mock.timers.tick(0);
    await setImmediate();
    t.mock.timers.tick(250);
    assert.deepEqual(requests, [address + 'v1', address + 'v2']);
    assert.equal(panel().props.open, true);
    assert.deepEqual(feedback('alert'), []);
    assert.deepEqual(feedback('status'), []);
    const view = subagentActivityView(activity().props.item);
    t.after(() => view.scope.stop());
    assert.equal(view.app.prompt.value, '新版检查');
    assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.status, row.message, row.linkLabel, row.href]), [
      ['new-child', '已完成', '新版结果', '查看结果 · 检查 · new-child', '/?thread=new-child'],
    ]);
  });

  test('父聊天 A 的同 ID 同版详情迟到' + outcome + '时，B 只重试并展示自己的子任务', async t => {
    const summary = {
      id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
      detailsAvailable: true, detailVersion: 'history:5',
    };
    const address = parent => '/api/threads/' + parent + '/item?itemId=wait&version=history%3A5';
    const result = child => Response.json({ item: {
      receiverThreadIds: [child], agentsStates: { [child]: { name: '检查', status: 'completed', message: child + ' 结果' } },
    } });
    const late = Promise.withResolvers();
    const requests = [];
    t.mock.method(globalThis, 'fetch', async url => {
      requests.push(url);
      if (url === address('A')) return late.promise;
      if (requests.length === 2) return Response.json({ message: 'B 详情不可读' }, { status: 503 });
      return result('child-B');
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = subagentDetailCard(t, { ...summary, receiverThreadIds: ['child-A'] }, 'A');
    await first.clickSummary(true);
    t.mock.timers.tick(0);
    // 会话容器按 selectedId 重挂，旧请求仍在途。
    first.card.scope.stop();
    const second = subagentDetailCard(t, { ...summary, receiverThreadIds: ['child-B'] }, 'B');
    await second.clickSummary(true);
    t.mock.timers.tick(0);
    await setImmediate();
    assert.deepEqual(requests, [address('A'), address('B')]);
    if (outcome === '失败') {
      late.resolve(Response.json({ message: 'A 迟到失败' }, { status: 503 }));
      await setImmediate();
    }
    const alerts = second.feedback('alert');
    assert.equal(alerts.length, 1);
    const [alert] = alerts;
    assert.match(alert.children[0].children, /B 详情不可读/);
    assert.equal(second.activity(), undefined);
    alert.children.find(node => node.type === 'button' && node.children === '重试').props.onClick();
    await vue.nextTick();
    t.mock.timers.tick(0);
    await setImmediate();
    if (outcome === '成功') {
      late.resolve(result('child-A'));
      await setImmediate();
    }
    t.mock.timers.tick(250);
    assert.equal(first.card.app.detail.value, undefined);
    assert.equal(first.card.app.detailError.value, '');
    assert.deepEqual(requests, [address('A'), address('B'), address('B')]);
    assert.deepEqual(second.feedback('alert'), []);
    const view = subagentActivityView(second.activity().props.item);
    t.after(() => view.scope.stop());
    assert.deepEqual(subagentActivityRows(view).map(row => [row.id, row.message, row.href, row.linkLabel]), [
      ['child-B', 'child-B 结果', '/?thread=child-B', '查看结果 · 检查 · child-B'],
    ]);
  });
}

// 沿用页面的草稿读写和链接错误处理，独立提供当前聊天和内存存储。
function subagentDraftPage(current, browser, emit) {
  const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('App.ts', parse(source).descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
  const declarations = new Set(['drafts', 'draftEdits', 'draftKey', 'draft', 'newChat']);
  const methods = new Set(['markDraftEdited', 'showConversationLinkError', 'updateAddress']);
  const selected = ast.statements.filter(node => {
    if (ts.isFunctionDeclaration(node)) return methods.has(node.name?.text);
    return ts.isVariableStatement(node) && node.declarationList.declarations.some(entry => declarations.has(entry.name.getText(ast)));
  }).map(node => node.getText(ast)).join('\n');
  const selectedId = vue.computed(() => current.value.threadId);
  const selectedProjectId = vue.computed(() => current.value.projectId);
  return new Function('selectedId', 'selectedProjectId', 'browser', 'emit', 'setConversationAddress', 'vue',
    'const { computed, reactive, ref } = vue, { location, history } = browser, navigationOpen = ref(false), readDrafts = () => ({});\n'
    + stripTypeScriptTypes(selected) + '\nreturn { draft, showConversationLinkError };'
  )(selectedId, selectedProjectId, browser, emit, setConversationAddress, vue);
}

function subagentNavigation(t, summary) {
  const browser = new EventTarget();
  browser.location = new URL(conversationLink('parent'), 'https://example.test/');
  setConversationAddress(browser.location, 'parent', 'work');
  const previous = [];
  const next = [];
  function move(from, to) {
    to.push({ state: browser.history.state, url: browser.location.href });
    const entry = from.pop();
    browser.history.replaceState(entry.state, '', entry.url);
    browser.dispatchEvent(new Event('popstate'));
  }
  browser.history = {
    replaceState(state, _, url) { this.state = state; browser.location.href = url; },
    pushState(state, _, url) {
      next.length = 0;
      previous.push({ state: this.state, url: browser.location.href });
      this.replaceState(state, '', url);
    },
    back() { move(previous, next); },
    forward() { move(next, previous); },
  };
  class Anchor {
    constructor(href) { this.href = href; }
    closest() { return this; }
    hasAttribute() { return false; }
  }
  const original = { window: globalThis.window, Element: globalThis.Element };
  const scope = vue.effectScope();
  Object.assign(globalThis, { window: browser, Element: Anchor });
  t.after(() => {
    scope.stop();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const events = [];
  const parent = { threadId: 'parent', projectId: 'work', thread: { title: '父聊天' }, turns: [{ items: [summary] }] };
  const current = vue.shallowRef(parent);
  const page = subagentDraftPage(current, browser, (...args) => events.push(args));
  const options = {
    capture: () => current.value,
    onLinkError: page.showConversationLinkError,
    activate(threadId, projectId, saved) {
      current.value = saved || { threadId, projectId, thread: null, turns: [] };
    },
  };
  function click(navigation, href) {
    const event = { target: new Anchor(href), button: 0, preventDefault() { this.defaultPrevented = true; } };
    navigation.openLink(event);
    assert.equal(event.defaultPrevented, true);
  }
  return { scope, browser, previous, current, parent, page, events, options, click };
}

function subagentHistoryCards(t, item) {
  const history = subagentNavigation(t, item);
  const { scope, current, options } = history;
  // 和页面一样按聊天重挂卡片，展开状态和详情由上层真实的会话历史提供。
  const Activity = {
    setup() {
      const { threadId, turns } = current.value;
      history.active = subagentCardControls(subagentActivityView(turns[0].items[0], itemViewComponent, threadId));
      return () => null;
    },
  };
  const host = {};
  const app = vue.createRenderer({
    createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null,
  }).createApp({
    setup() {
      history.navigation = conversationHistory.useConversationHistory(options);
      return () => vue.h(Activity, { key: current.value.threadId });
    },
  });
  scope.run(() => vue.onScopeDispose(() => app.unmount()));
  app.mount(host);
  return history;
}

test('父子聊天分别操作同编号活动，前进和后退独立恢复展开状态与草稿', async t => {
  const item = { id: 'attachment-link', type: 'subAgentActivity', kind: 'started', agentThreadId: 'attachment-child' };
  const history = subagentHistoryCards(t, item);
  const { browser, current, page, navigation, click } = history;

  page.draft.value = '保留父稿';
  await history.active.clickSummary(true);
  const view = subagentActivityView(history.active.activity().props.item);
  t.after(() => view.scope.stop());
  click(navigation, subagentActivityRows(view)[0].href);
  assert.equal(current.value.threadId, item.agentThreadId);
  // 子聊天的首个快照复用活动编号，但指向自己的下级任务。
  current.value = { ...current.value, turns: [{ items: [{ ...item, agentThreadId: 'grandchild' }] }] };
  await vue.nextTick();
  assert.equal(history.active.panel().props.open, false);
  assert.equal(page.draft.value, '');
  page.draft.value = '子页独立草稿';
  await history.active.clickSummary(true);

  assert.equal(navigation.back(), true);
  await vue.nextTick();
  assert.equal(page.draft.value, '保留父稿');
  assert.equal(history.active.panel().props.open, true);
  await history.active.clickSummary(false);
  browser.history.forward();
  await vue.nextTick();
  assert.equal(page.draft.value, '子页独立草稿');
  assert.equal(history.active.panel().props.open, true);
  assert.equal(history.active.activity().props.item.agentThreadId, 'grandchild');
  assert.equal(navigation.back(), true);
  await vue.nextTick();
  assert.equal(page.draft.value, '保留父稿');
  assert.equal(history.active.panel().props.open, false);
});

test('从子聊天返回后父活动已换版，迟到的旧详情不覆盖父子各自的终态和链接，也不重复读取', async t => {
  const summary = {
    id: 'wait', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    detailsAvailable: true, detailVersion: 'v1', receiverThreadIds: ['child'],
  };
  const previous = Promise.withResolvers();
  const requests = [];
  const parentRead = '/api/threads/parent/item?itemId=wait&version=';
  const childRead = '/api/threads/child/item?itemId=wait&version=v1';
  function result(id, status, message) {
    return Response.json({ item: { agentsStates: { [id]: { status, message } } } });
  }
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === parentRead + 'v1') return previous.promise;
    if (url === childRead) return result('grandchild', 'interrupted', '子页中断');
    return result('next-child', 'completed', '父页新结果');
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const history = subagentHistoryCards(t, summary);
  const { browser, current, navigation, click } = history;
  function rows() {
    assert.equal(history.active.panel().props.open, true);
    const view = subagentActivityView(history.active.activity().props.item);
    t.after(() => view.scope.stop());
    return subagentActivityRows(view).map(row => [row.status, row.message, row.href]);
  }

  await history.active.clickSummary(true);
  t.mock.timers.tick(0);
  assert.deepEqual(requests, [parentRead + 'v1']);
  assert.equal(history.active.activity(), undefined);
  // 等待详情尚未显示链接，从同页已有的启动活动进入子聊天。
  const started = subagentActivityView({ id: 'start', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' });
  t.after(() => started.scope.stop());
  click(navigation, subagentActivityRows(started)[0].href);
  current.value = { ...current.value, turns: [{ items: [{ ...summary, receiverThreadIds: ['grandchild'] }] }] };
  await vue.nextTick();
  await history.active.clickSummary(true);
  t.mock.timers.tick(0);
  await setImmediate();
  const childRows = [['已中断', '子页中断', '/?thread=grandchild']];
  assert.deepEqual(rows(), childRows);

  assert.equal(navigation.back(), true);
  await vue.nextTick();
  // 父卡片恢复展开，排队的读取发出前收到同一活动的新版摘要。
  assert.equal(history.active.panel().props.open, true);
  assert.equal(history.active.activity(), undefined, '父页恢复同号同版摘要时不显示子页详情');
  history.active.card.props.item = { ...summary, detailVersion: 'v2', receiverThreadIds: ['next-child'] };
  await vue.nextTick();
  t.mock.timers.tick(0);
  await setImmediate();
  const parentRows = [['已完成', '父页新结果', '/?thread=next-child']];
  assert.deepEqual(rows(), parentRows);
  previous.resolve(result('child', 'errored', '父页旧错误'));
  await setImmediate();
  t.mock.timers.tick(250);
  assert.deepEqual(rows(), parentRows);
  browser.history.forward();
  await vue.nextTick();
  t.mock.timers.tick(250);
  assert.deepEqual(rows(), childRows);
  assert.deepEqual(requests, [parentRead + 'v1', childRead, parentRead + 'v2']);
});

test('详情重试后异账号链接报错不切稿，未找到的子任务仍可打开并在无快照时返回父稿', async t => {
  const summary = {
    id: 'wait-missing', type: 'collabAgentToolCall', tool: 'wait', status: 'completed',
    receiverThreadIds: ['missing'], detailsAvailable: true, detailVersion: 'history:8',
  };
  const requests = [];
  const readDetail = async url => {
    requests.push(url);
    if (requests.length === 1) return Response.json({ message: '详情暂不可读' }, { status: 503 });
    if (url.endsWith('version=history%3A9')) return Response.json({ item: { agentsStates: {} } });
    return Response.json({ item: { agentsStates: { missing: { name: '核对', status: 'notFound' } } } });
  };
  t.mock.method(globalThis, 'fetch', readDetail);
  t.after(bindRelayDesktop('current', 'desk', readDetail));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { card, panel, feedback, activity, clickSummary } = subagentDetailCard(t, summary);
  assert.equal(panel().props.open, false);
  t.mock.timers.tick(0);
  assert.deepEqual(requests, []);
  await clickSummary(true);
  t.mock.timers.tick(0);
  assert.equal(activity(), undefined);
  await setImmediate();
  const [alert] = feedback('alert');
  assert.match(alert.children[0].children, /详情暂不可读/);
  assert.equal(activity(), undefined);
  const retry = alert.children.find(node => node.type === 'button');
  assert.equal(retry.children, '重试');
  retry.props.onClick();
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(activity(), undefined);
  await setImmediate();
  const address = '/api/threads/parent/item?itemId=wait-missing&version=history%3A8';
  assert.deepEqual(requests, [address, address]);
  assert.deepEqual(feedback('alert'), []);
  const view = subagentActivityView(activity().props.item);
  t.after(() => view.scope.stop());
  const [link] = subagentActivityRows(view);
  assert.equal(link.linkLabel, '打开子对话 · 核对 · missing');
  assert.equal(link.href, '/?desktop=desk#thread=missing');

  const { scope, browser, previous, current, parent, page, events, options, click } = subagentNavigation(t, summary);
  const navigation = scope.run(() => conversationHistory.useConversationHistory(options));

  page.draft.value = '原稿';
  const depth = previous.length;
  // 活动本身不附带账号，单独模拟同页收到带有其他账号的链接。
  click(navigation, link.href + '&account=former');
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'chooseDesktop');
  assert.match(events[0][1], /另一个账号/);
  assert.equal(previous.length, depth);
  assert.equal(current.value, parent);
  assert.equal(browser.location.hash, '#thread=parent&project=work');
  assert.equal(page.draft.value, '原稿');
  page.draft.value = '报错后继续编辑的父稿';

  click(navigation, link.href);
  assert.equal(current.value.threadId, 'missing');
  assert.equal(browser.location.hash, '#thread=missing&project=work');
  assert.equal(navigation.canGoBack.value, true);
  assert.equal(current.value.projectId, 'work');
  assert.equal(page.draft.value, '');
  assert.equal(navigation.parentTitle.value, '父聊天');
  page.draft.value = '子页独立草稿';
  assert.equal(navigation.back(), true);
  assert.equal(navigation.canGoBack.value, false);
  assert.equal(current.value, parent);
  assert.equal(browser.location.hash, '#thread=parent&project=work');
  assert.equal(page.draft.value, '报错后继续编辑的父稿');
  assert.equal(events.length, 1);
  assert.equal(previous.length, depth);
  assert.equal(requests.length, 2, '导航不额外重读详情');

  card.props.item = { ...summary, detailVersion: 'history:9', receiverThreadIds: [] };
  await vue.nextTick();
  t.mock.timers.tick(0);
  assert.equal(activity(), undefined, '新详情返回前撤下旧子对话和空态');
  await setImmediate();
  assert.deepEqual(requests, [address, address, '/api/threads/parent/item?itemId=wait-missing&version=history%3A9']);
  view.props.item = activity().props.item;
  assert.deepEqual(subagentActivityRows(view), []);
  assert.equal(view.render().children.find(node => node.props?.class === 'subagent-empty').props.role, 'status');
});
