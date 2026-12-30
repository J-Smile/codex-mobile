import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { compile, createRenderer, createSSRApp, nextTick, shallowReactive } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { mergeStreamUpdate } from '../../apps/mobile/src/core/useThreadStream.ts';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const pageSource = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/WorkspaceReview.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'workspace-review', inlineTemplate: true });
const compiled = ts.transpileModule(script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const require = createRequire(import.meta.url);
const component = { exports: {} };
new Function('require', 'module', 'exports', compiled)(
  name => name === './itemPresentation' ? presentation : require(name), component, component.exports,
);

function review(items, status = 'completed', live = true) {
  return renderToString(createSSRApp(component.exports.default, {
    turns: [{ id: 'turn', status, items }], pending: [], live,
  }));
}

function reviewPanel(turns) {
  const props = shallowReactive({ turns, pending: [], live: true });
  const events = [];
  const render = component.exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) });
  const cache = [];
  return { props, events, renderNodes: () => reviewNodes(render(props, cache)) };
}

function reviewNodes(root) {
  const nodes = [root];
  for (const node of nodes) if (Array.isArray(node.children)) nodes.push(...node.children);
  return nodes;
}

function fileButtons(nodes) {
  return nodes.filter(node => node.type === 'button' && node.props?.['aria-haspopup'] === 'dialog');
}

function fileLabels(nodes) {
  return nodes.filter(node => node.type === 'bdi').map(node => node.children.map(part => part.children).join(''));
}

function checkTurnButton(button, disabled) {
  assert.equal(button.disabled, undefined);
  assert.equal(button['aria-disabled'], disabled);
  assert.equal(button.tabindex, disabled ? -1 : 0);
}

const command = { id: 'cmd', type: 'commandExecution', command: 'check' };

test('拒绝、失败和完成保留各自的状态，缺少退出码时不推断结果', async () => {
  const declined = await review([{ ...command, status: 'declined' }]);
  assert.match(declined, /已拒绝/);
  assert.doesNotMatch(declined, /未记录退出码|class="failed"/);
  const failed = await review([{ ...command, status: 'failed' }]);
  assert.match(failed, /class="failed">失败/);
  assert.doesNotMatch(failed, /未记录退出码/);
  assert.match(await review([{ ...command, status: 'completed', exitCode: 0 }]), /已完成 · 退出码 0/);
  assert.match(await review([{ ...command, status: 'completed' }]), /已完成 · 未记录退出码/);
  assert.doesNotMatch(await review([command]), /已完成 ·|失败|已拒绝/);
});

test('明确失败优先于搜索无匹配推断，保留真实退出码', async () => {
  const search = { ...command, command: 'rg example', commandActions: [{ type: 'search' }], exitCode: 1 };
  const noMatch = await review([{ ...search, status: 'completed' }]);
  assert.match(noMatch, /退出码 1/);
  assert.doesNotMatch(noMatch, /class="failed"/);
  assert.match(await review([{ ...search, status: 'failed' }]), /class="failed">失败 · 退出码 1/);
  assert.match(await review([{ ...command, status: 'completed', exitCode: 2 }]), /class="failed">失败 · 退出码 2/);
});

test('命令仍在运行时结合连接和轮次状态显示待同步', async () => {
  const items = [{ ...command, status: 'inProgress' }];
  assert.match(await review(items, 'inProgress'), /运行中/);
  assert.match(await review(items, 'inProgress', false), /待同步/);
  assert.match(await review(items, 'completed'), /待同步/);
});

test('空审阅收到首轮后可定位，补页后能固定历史轮并恢复跟随同路径文件', () => {
  const path = '/fixture/src/shared.ts';
  const turn = (id, additions) => ({
    id, status: 'completed', items: [{
      id: 'edit-' + id, type: 'fileChange', status: 'completed',
      changes: [{ path, kind: 'update', additions, deletions: 0 }],
    }],
  });
  const first = turn('a', 11);
  first.items.push({ ...command, status: 'completed' });
  const partial = { ...first, itemsPartial: true, items: first.items.slice(1) };
  const { props, events, renderNodes } = reviewPanel([]);
  function check(id, label, added) {
    const nodes = renderNodes();
    const locate = nodes.find(node => node.props?.class === 'locate');
    assert.ok(!nodes.some(node => node.children === '本轮记录尚未载全'));
    const files = fileButtons(nodes);
    assert.equal(locate.children, label);
    assert.equal(files.length, 1);
    assert.equal(files[0].props.title, path);
    assert.equal(nodes.find(node => node.props?.class === 'lines-added').children, added);
    locate.props.onClick();
    files[0].props.onClick();
    assert.deepEqual(events.splice(0), [['locate', id], ['file', id, path]]);
    return {
      previous: nodes.find(node => node.props?.['aria-label'] === '审阅上一轮').props,
      next: nodes.find(node => node.props?.['aria-label'] === '审阅下一轮').props,
    };
  }

  assert.ok(!renderNodes().some(node => node.type === 'button'));
  props.turns = [turn('b', 22)];
  const only = check('b', '最近一轮', '+22');
  checkTurnButton(only.previous, true);
  checkTurnButton(only.next, true);
  only.previous.onClick();
  only.next.onClick();
  props.turns = [partial, ...props.turns];
  const latest = check('b', '最近一轮', '+22');
  checkTurnButton(latest.previous, false);
  checkTurnButton(latest.next, true);
  latest.previous.onClick();
  const pending = renderNodes();
  assert.ok(pending.some(node => node.children === '本轮记录尚未载全'));
  assert.ok(pending.some(node => node.children === '暂无已完成的文件改动'));
  assert.equal(fileButtons(pending).length, 0);
  pending.find(node => node.props?.class === 'locate').props.onClick();
  assert.deepEqual(events.splice(0), [['locate', 'a']]);
  props.turns = [first, props.turns[1]];
  const earliest = check('a', '前 1 轮', '+11');
  checkTurnButton(earliest.previous, true);
  checkTurnButton(earliest.next, false);
  earliest.previous.onClick();
  props.turns = [turn('older', 5), ...props.turns];
  const middle = check('a', '前 1 轮', '+11');
  checkTurnButton(middle.previous, false);
  checkTurnButton(middle.next, false);
  props.turns = props.turns.map(entry => entry.id === 'a' ? turn('a', 17) : entry);
  check('a', '前 1 轮', '+17');
  props.turns = [...props.turns, turn('c', 33)];
  check('a', '前 2 轮', '+17').next.onClick();
  check('b', '前 1 轮', '+22').next.onClick();
  const last = check('c', '最近一轮', '+33');
  checkTurnButton(last.next, true);
  last.next.onClick();
  props.turns = [...props.turns, turn('d', 44)];
  check('d', '最近一轮', '+44');
});

test('审阅文件和查看来源按住 Enter 不误关或重开，面板内选行和批注仍可用', () => {
  const path = 'src/shared.ts';
  const { renderNodes, events } = reviewPanel([{ id: 'turn', status: 'completed', items: [
    { id: 'edit', type: 'fileChange', status: 'completed', changes: [{ path }] },
  ] }]);
  const [file] = fileButtons(renderNodes());
  const quote = { label: path, turnId: 'turn', rowId: 'edit' };
  const guard = pageSource.match(/function preventRepeatedReviewEnter\([\s\S]*?\n}/)[0];
  const page = {
    quoteSources: [quote], showSource: source => events.push(['source', source]),
    reviewTarget: { path }, reviewedFile: { path, items: [] }, reviewClosed() {}, openConversationLink() {},
    preventRepeatedReviewEnter: new Function('return ' + stripTypeScriptTypes(guard))(),
  };
  const sources = pageSource.match(/<div\b[^>]*aria-label="引用来源"[\s\S]*?<\/div>/)[0];
  const panel = pageSource.match(/<NativeSheet\b[^>]*labelledby="review-file-heading"[\s\S]*?<\/NativeSheet>/)[0];
  // 保留实际按钮和面板的事件绑定，以抓手或内容控件作为冒泡事件的来源。
  const render = compile(sources + panel, { isCustomElement: () => true });
  const nodes = reviewNodes(render(page, []));
  const sourceButton = nodes.find(node => node.props?.class === 'quote-source');
  const sheet = nodes.find(node => node.props?.labelledby === 'review-file-heading');
  const back = nodes.find(node => node.props?.['aria-label'] === '返回审阅摘要');
  const button = { tagName: 'BUTTON', classList: { contains: () => false } };
  const handle = { tagName: 'BUTTON', classList: { contains: name => name === 'native-sheet-handle' } };
  function prevented(node, target, options = {}) {
    let blocked = false;
    node.props.onKeydown({
      key: 'Enter', repeat: true, target, currentTarget: node === sheet ? sheet : target,
      ...options, preventDefault() { blocked = true; },
    });
    return blocked;
  }
  for (const [node, target] of [[file, button], [sourceButton, button], [sheet, handle], [back, button]]) {
    assert.equal(prevented(node, target), true);
    assert.equal(prevented(node, target, { repeat: false }), false);
    assert.equal(prevented(node, target, { key: ' ' }), false);
    assert.equal(prevented(node, target, { isComposing: true }), false);
    assert.equal(prevented(node, target, { keyCode: 229 }), false);
  }
  assert.equal(prevented(sheet, button), false);
  assert.equal(prevented(sheet, { tagName: 'TEXTAREA' }), false);
  assert.deepEqual(page.reviewTarget, { path });
  assert.deepEqual(events, []);
  back.props.onClick();
  assert.equal(page.reviewTarget, undefined);
  file.props.onClick();
  sourceButton.props.onClick();
  assert.deepEqual(events, [['file', 'turn', path], ['source', quote]]);
});

function mountReview(t, { turns, path, live }) {
  const locations = [];
  const page = shallowReactive({
    desktopWorkspace: true, selectedId: 'a', dockedChatPanel: true, chatMenu: false, workbenchOpen: false,
    turns, threadCwd: '/fixture', livePresentation: live, reviewRequests: [],
    locateMessage: id => locations.push(id), reviewTarget: undefined,
    openReview: (turnId, reviewPath) => { page.reviewTarget = { turnId, path: reviewPath }; },
  });
  // 使用页面实际的开合条件、聊天键和事件绑定，让 KeepAlive 移动已挂载的审阅节点。
  const host = { children: [] };
  function remove(node) {
    const siblings = node.parent.children;
    siblings.splice(siblings.indexOf(node), 1);
    node.parent = null;
  }
  const renderer = createRenderer({
    createElement: type => ({ type, props: {}, children: [] }),
    createText: children => ({ children }), createComment: () => ({}),
    setText(node, text) { node.children = text; },
    setElementText(node, text) { node.children = text; },
    patchProp(node, name, _, value) { node.props[name] = value; },
    insert(node, parent, anchor) {
      if (node.parent) remove(node);
      node.parent = parent;
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node);
    },
    remove, parentNode: node => node.parent,
    nextSibling(node) {
      const siblings = node.parent.children;
      return siblings[siblings.indexOf(node) + 1] ?? null;
    },
  });
  const app = renderer.createApp({
    template: pageSource.match(/<KeepAlive\b[^>]*>\s*<WorkspaceReview\b[\s\S]*?<\/KeepAlive>/)[0],
    components: { WorkspaceReview: component.exports.default }, setup: () => page,
  });
  app.mount(host);
  t.after(() => app.unmount());
  function check(turnId, label, counts, expectedPath = path) {
    const nodes = reviewNodes(host);
    const locate = nodes.find(node => node.props?.class === 'locate');
    assert.equal(locate.children, label);
    const files = fileButtons(nodes);
    assert.equal(files.length, 1);
    assert.equal(files[0].props.title, expectedPath);
    const lines = files[0].children.find(node => node.props?.class === 'file-counts');
    assert.deepEqual(lines.children.map(node => node.children), counts);
    locate.props.onClick();
    assert.deepEqual(locations.splice(0), [turnId]);
    files[0].props.onClick();
    assert.deepEqual(page.reviewTarget, { turnId, path: expectedPath });
    page.reviewTarget = undefined;
    return nodes.find(node => node.props?.['aria-label'] === '审阅上一轮').props;
  }
  return { host, page, check };
}

test('桌面审阅收起期间补页，重开保留固定轮并刷新行数，切换聊天后从最近一轮开始', async t => {
  const path = '/fixture/src/shared.ts';
  const edit = (id, additions, deletions) => ({
    id, type: 'fileChange', status: 'completed', changes: [{ path, additions, deletions }],
  });
  const partialTurn = () => ({ id: 'shared', status: 'completed', itemsPartial: true, items: [edit('last', 2, 1)] });
  const latest = { id: 'latest-a', status: 'completed', items: [edit('a', 11, 0)] };
  const { host, page, check } = mountReview(t, { turns: [partialTurn(), latest], path, live: true });

  const section = host.children[0];
  assert.equal(section.type, 'section');
  check('latest-a', '最近一轮', ['+11', '−0']).onClick();
  await nextTick();
  checkTurnButton(check('shared', '前 1 轮', ['+2', '−1']), true);
  page.dockedChatPanel = false;
  await nextTick();
  assert.equal(fileButtons(reviewNodes(host)).length, 0);
  const partial = page.turns[0];
  page.turns = [
    { id: 'older', status: 'completed', items: [] },
    { ...partial, items: [edit('first', 5, 3), ...partial.items] },
    latest,
  ];
  await nextTick();
  page.dockedChatPanel = true;
  await nextTick();
  assert.equal(host.children[0], section);
  checkTurnButton(check('shared', '前 1 轮', ['+7', '−4']), false);

  page.workbenchOpen = true;
  await nextTick();
  assert.equal(fileButtons(reviewNodes(host)).length, 0);
  page.workbenchOpen = false;
  await nextTick();
  assert.equal(host.children[0], section);
  checkTurnButton(check('shared', '前 1 轮', ['+7', '−4']), false);

  page.selectedId = 'b';
  page.turns = [];
  await nextTick();
  assert.notEqual(host.children[0], section);
  assert.equal(fileButtons(reviewNodes(host)).length, 0);
  page.turns = [partialTurn(), { id: 'latest-b', status: 'completed', items: [edit('b', 13, 6)] }];
  await nextTick();
  check('latest-b', '最近一轮', ['+13', '−6']).onClick();
  await nextTick();
  check('shared', '前 1 轮', ['+2', '−1']);
});

test('纯历史快照补发相同内容时，审阅保留固定轮、文件汇总和展开的命令', async t => {
  const path = '/fixture/src/shared.ts';
  const fileReads = [];
  function edit(id, additions, deletions) {
    const changes = [{ path, additions, deletions }];
    return { id, type: 'fileChange', status: 'completed', get changes() { fileReads.push(id); return changes; } };
  }
  // 文件总数只由页面保存，审阅收到的是重新解析后的轮次和条目。
  const turns = additions => [
    { id: 'history', status: 'completed', items: [
      edit('first', 5, 3), edit('last', additions, 1), { ...command, status: 'completed', exitCode: 0 },
    ] },
    { id: 'latest', status: 'completed', items: [edit('other', 11, 0)] },
  ];
  const { host, page, check } = mountReview(t, { turns: turns(2), path, live: false });
  check('latest', '最近一轮', ['+11', '−0']).onClick();
  await nextTick();
  check('history', '前 1 轮', ['+7', '−4']);
  const before = reviewNodes(host);
  const commands = before.find(node => node.type === 'details');
  assert.ok(commands);
  // 模拟用户展开命令，检查渲染器是否替换节点或重写展开状态。
  commands.props.open = true;

  fileReads.length = 0;
  page.turns = turns(2);
  await nextTick();
  check('history', '前 1 轮', ['+7', '−4']);
  assert.ok(!fileReads.includes('other'), '不读取未选中轮的文件改动');
  assert.equal(fileReads.length, new Set(fileReads).size, '每笔编辑最多读取一次');
  const after = reviewNodes(host);
  assert.equal(fileButtons(after)[0], fileButtons(before)[0]);
  assert.equal(after.find(node => node.type === 'details'), commands);
  assert.equal(commands.props.open, true);
  assert.equal(after.find(node => node.type === 'code').children, command.command);

  page.turns = turns(4);
  await nextTick();
  check('history', '前 1 轮', ['+9', '−4']);
});

test('固定的部分轮从同一条目开始时，撤回末笔合计并跟随同 ID 编辑的新路径', async t => {
  const path = '/fixture/a/shared.ts';
  const moved = '/fixture/b/shared.ts';
  // 同首条的部分轮合并后，后续条目完全取自新窗口。
  const turns = (...paths) => [
    { id: 'partial', status: 'completed', itemsPartial: true, items: [
      { id: 'start', type: 'agentMessage', text: '修改文件' },
      ...paths.map((path, index) => ({ id: 'edit-' + index, type: 'fileChange', status: 'completed',
        changes: [{ path, additions: 2, deletions: 1 }] })),
    ] },
    { id: 'latest', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: '已完成' }] },
  ];
  const { host, page, check } = mountReview(t, { turns: turns(path, path), path, live: false });
  reviewNodes(host).find(node => node.props?.['aria-label'] === '审阅上一轮').props.onClick();
  async function partialNodes() {
    await nextTick();
    const nodes = reviewNodes(host);
    assert.ok(nodes.some(node => node.children === '本轮记录尚未载全'));
    return nodes;
  }

  await partialNodes();
  check('partial', '前 1 轮', ['+4', '−2']);
  page.turns = turns(path);
  await partialNodes();
  check('partial', '前 1 轮', ['+2', '−1']);
  page.turns = turns(moved);
  await partialNodes();
  check('partial', '前 1 轮', ['+2', '−1'], moved);
  page.turns = turns();
  const empty = await partialNodes();
  assert.equal(fileButtons(empty).length, 0);
  assert.ok(empty.some(node => node.children === '暂无已完成的文件改动'));
});

test('固定轮的 itemOrder 截短后，审阅只保留剩余编辑的文件和行数', async t => {
  const path = '/fixture/src/shared.ts';
  const removed = '/fixture/src/removed.ts';
  const turns = [
    { id: 'partial', status: 'completed', itemsPartial: true, items: [
      { id: 'keep', type: 'fileChange', status: 'completed', changes: [{ path, additions: 5, deletions: 1 }] },
      { id: 'tail', type: 'fileChange', status: 'completed', changes: [
        { path, additions: 2, deletions: 3 }, { path: removed, additions: 1, deletions: 0 },
      ] },
    ] },
    { id: 'latest', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: '已完成' }] },
  ];
  const { host, page, check } = mountReview(t, { turns, path, live: true });
  reviewNodes(host).find(node => node.props?.['aria-label'] === '审阅上一轮').props.onClick();
  await nextTick();
  const files = fileButtons(reviewNodes(host));
  assert.ok(files.some(button => button.props.title === removed));
  const shared = files.find(button => button.props.title === path);
  const counts = shared.children.find(node => node.props?.class === 'file-counts');
  assert.deepEqual(counts.children.map(node => node.children), ['+7', '−4']);

  page.turns = mergeStreamUpdate(page.turns, {
    turns: [{ id: 'partial', status: 'completed', itemsPartial: true, itemOrder: ['keep'] }],
  });
  await nextTick();
  check('partial', '前 1 轮', ['+5', '−1']);
});

test('审阅最新轮或固定位置未变时，末轮更新不扫描更早的历史', () => {
  let reads = 0;
  const history = Array.from({ length: 1000 }, (_, i) => ({
    get id() { reads++; return 'history-' + i; }, status: 'completed', items: [],
  }));
  const previous = { id: 'previous', status: 'completed', items: [] };
  const current = { id: 'current', status: 'inProgress', items: [] };
  const { props, events, renderNodes } = reviewPanel([...history, previous, current]);
  function locate(id) {
    const nodes = renderNodes();
    nodes.find(node => node.props?.class === 'locate').props.onClick();
    assert.deepEqual(events.splice(0), [['locate', id]]);
    return nodes;
  }

  assert.ok(locate('current').some(node => node.children === '执行中'));
  props.turns = [...history, previous, { ...current, status: 'completed' }];
  const latest = locate('current');
  assert.ok(latest.some(node => node.children === '已结束'));
  assert.equal(reads, 0);
  latest.find(node => node.props?.['aria-label'] === '审阅上一轮').props.onClick();
  locate('previous');
  reads = 0;
  props.turns = [...props.turns, { ...current, id: 'new' }];
  locate('previous');
  assert.equal(reads, 0);

  props.turns = [current];
  assert.ok(locate('current').some(node => node.children === '最近一轮'));
  props.turns = [previous, current];
  assert.ok(locate('previous').some(node => node.children === '前 1 轮'));
});

test('追加回复不重算审阅中的文件和命令，同 ID 更新只刷新对应记录组', () => {
  let fileReads = 0;
  let commandReads = 0;
  const path = '/fixture/client/src/live.ts';
  const edit = { id: 'edit', type: 'fileChange', status: 'completed',
    get changes() { fileReads++; return [{ path, additions: 1, deletions: 0 }]; } };
  const finished = { ...command, status: 'completed', get exitCode() { commandReads++; return 0; } };
  const running = { ...command, id: 'running', status: 'inProgress' };
  const reply = { id: 'reply', type: 'agentMessage', text: '检查' };
  const plan = { steps: [{ step: '检查当前改动', status: 'inProgress' }] };
  const { props, events, renderNodes } = reviewPanel([{ id: 'turn', status: 'inProgress', plan, items: [edit, finished, running, reply] }]);
  function check(added, status, working) {
    const nodes = renderNodes();
    assert.equal(nodes.find(node => node.props?.class === 'lines-added').children, added);
    const commands = nodes.filter(node => node.props?.class === 'command');
    assert.deepEqual(commands.map(row => row.children.find(child => child.type === 'span').children),
      ['已完成 · 退出码 0', status]);
    const steps = nodes.filter(node => node.type === 'li');
    assert.equal(steps[0].props.class === 'working', working);
    const [file] = fileButtons(nodes);
    // 夹具只渲染模板，补上已挂载标记，让 Vue 能复用列表节点。
    file.el ??= {};
    const commandDetails = nodes.find(node => node.type === 'details' && node.key === 'turn:commands');
    assert.ok(commandDetails);
    commandDetails.el ??= {};
    return { file, commands: commandDetails };
  }

  const initial = check('+1', '运行中', true);
  assert.ok(fileReads > 0 && commandReads > 0);
  fileReads = 0;
  commandReads = 0;
  props.turns = mergeStreamUpdate(props.turns, {
    textAppends: [{ turnId: 'turn', itemId: reply.id, offset: reply.text.length, text: '完毕' }],
  });
  const appended = check('+1', '运行中', true);
  assert.equal(appended.file, initial.file);
  assert.equal(appended.commands, initial.commands);
  assert.equal(fileReads, 0);
  assert.equal(commandReads, 0);

  props.live = false;
  const offline = check('+1', '待同步', false);
  assert.equal(offline.file, initial.file);
  assert.notEqual(offline.commands, initial.commands);
  props.live = true;
  const resumed = check('+1', '运行中', true);
  assert.equal(resumed.file, initial.file);
  props.turns = [{ ...props.turns[0], status: 'completed' }];
  const stopped = check('+1', '待同步', false);
  assert.equal(stopped.file, resumed.file);
  assert.notEqual(stopped.commands, resumed.commands);
  props.turns = [{ ...props.turns[0], status: 'inProgress' }];
  const recovered = check('+1', '运行中', true);
  assert.equal(recovered.file, stopped.file);
  assert.notEqual(recovered.commands, stopped.commands);
  const failed = { ...running, status: 'failed', exitCode: 2 };
  props.turns = mergeStreamUpdate(props.turns, { updates: [{ turnId: 'turn', item: failed }] });
  const failure = check('+1', '失败 · 退出码 2', true);
  assert.equal(failure.file, initial.file);
  assert.equal(fileReads, 0);
  commandReads = 0;
  const revised = { id: edit.id, type: edit.type, status: edit.status, changes: [{ path, additions: 8, deletions: 0 }] };
  props.turns = mergeStreamUpdate(props.turns, { updates: [{ turnId: 'turn', item: revised }] });
  const changed = check('+8', '失败 · 退出码 2', true);
  assert.equal(changed.commands, failure.commands);
  assert.equal(commandReads, 0);
  props.cwd = '/fixture';
  const updated = check('+8', '失败 · 退出码 2', true);
  assert.equal(updated.commands, changed.commands);
  assert.deepEqual(fileLabels(renderNodes()), ['client/src/live.ts']);
  updated.file.props.onClick();
  assert.deepEqual(events, [['file', 'turn', path]]);
});

test('固定已停止轮次时计划和命令不跟随最新轮更新，切回后才显示运行标记', () => {
  const turn = (id, status, step, task) => ({
    id, status, plan: { steps: [{ step, status: 'inProgress' }] },
    items: [{ ...command, id: 'cmd-' + id, command: task, status: 'inProgress' }],
  });
  const history = turn('history', 'interrupted', '检查旧文件', 'check old');
  const { props, renderNodes } = reviewPanel([history, turn('current', 'inProgress', '检查新文件', 'check new')]);
  function check(step, task, running) {
    const nodes = renderNodes();
    const steps = nodes.filter(node => node.type === 'li');
    assert.deepEqual(steps.map(row => row.children.find(child => child.type === 'span').children), [step]);
    assert.equal(steps[0].props.class === 'working', running);
    const commands = nodes.filter(node => node.props?.class === 'command');
    assert.deepEqual(commands.map(row => row.children.find(child => child.type === 'code').children), [task]);
    assert.equal(commands[0].children.find(child => child.type === 'span').children, running ? '运行中' : '待同步');
  }

  check('检查新文件', 'check new', true);
  renderNodes().find(node => node.props?.['aria-label'] === '审阅上一轮').props.onClick();
  check('检查旧文件', 'check old', false);
  props.turns = [history, turn('current', 'inProgress', '复核结果', 'verify')];
  check('检查旧文件', 'check old', false);
  renderNodes().find(node => node.props?.['aria-label'] === '审阅下一轮').props.onClick();
  check('复核结果', 'verify', true);
});

test('审阅历史轮次和补页不改变当前请求入口，同名请求替换后只投递新 ID', () => {
  const history = { id: 'history', status: 'completed', items: [] };
  const current = { id: 'current', status: 'inProgress', items: [] };
  const { props, events, renderNodes } = reviewPanel([history, current]);
  const question = { id: 'question', turnId: current.id, kind: 'questions', title: '选择文件', message: '', replySupported: true };
  const approval = { ...question, id: 'approval', kind: 'approval', title: '允许编辑' };
  props.pending = [question, approval];
  renderNodes().find(node => node.props?.['aria-label'] === '审阅上一轮').props.onClick();

  function check(turnId, ...requests) {
    const nodes = renderNodes();
    const buttons = nodes.filter(node => node.props?.class === 'review-row pending');
    assert.deepEqual(buttons.map(button => button.children[0].children), requests.map(entry => entry.title));
    for (const button of buttons) button.props.onClick();
    nodes.find(node => node.props?.class === 'locate').props.onClick();
    assert.deepEqual(events.splice(0), [...requests.map(entry => ['request', entry.id]), ['locate', turnId]]);
  }

  check('history', question, approval);
  props.turns = [{ ...history, id: 'older' }, history, current];
  check('history', question, approval);
  const replacement = { ...question, id: 'replacement' };
  props.pending = [approval, replacement];
  check('history', approval, replacement);
  renderNodes().find(node => node.props?.['aria-label'] === '审阅下一轮').props.onClick();
  props.pending = [replacement];
  check('current', replacement);
  props.pending = [];
  check('current');
});

test('同轮两个路径缩写相同，未知行数只影响所属文件，点击传递完整路径', () => {
  const left = '/left/src/shared.ts';
  const right = '/right/src/shared.ts';
  const { events, renderNodes } = reviewPanel([{
    id: 'both', status: 'completed', items: [{
      id: 'edits', type: 'fileChange', status: 'completed',
      changes: [{ path: left, additions: 4, deletions: 1 }, { path: right }],
    }],
  }]);
  const nodes = renderNodes();
  assert.deepEqual(fileLabels(nodes), ['src/shared.ts', 'src/shared.ts']);
  const files = fileButtons(nodes);
  const known = files.find(node => node.props.title === left);
  const unknown = files.find(node => node.props.title === right);
  assert.ok(known.children.some(child => child.props?.class === 'file-counts'));
  assert.ok(unknown.children.some(child => child.children === '行数未知'));
  unknown.props.onClick();
  known.props.onClick();
  assert.deepEqual(events, [['file', 'both', right], ['file', 'both', left]]);
});

test('工作目录补齐后仅目录内文件显示相对路径，Windows 与 macOS 的文件事件保留原分隔符', () => {
  for (const [cwd, inside, outside] of [
    ['C:\\work\\app\\', 'C:\\work\\app\\client\\src\\shared.ts', 'C:\\work\\app-tools\\src\\shared.ts'],
    ['/work/app/', '/work/app/client/src/shared.ts', '/work/app-tools/src/shared.ts'],
  ]) {
    const { props, events, renderNodes } = reviewPanel([{
      id: 'edit', status: 'completed', items: [{
        id: 'files', type: 'fileChange', status: 'completed', changes: [{ path: inside }, { path: outside }],
      }],
    }]);
    assert.deepEqual(fileLabels(renderNodes()), ['src/shared.ts', 'src/shared.ts']);
    props.cwd = cwd;
    const nodes = renderNodes();
    assert.deepEqual(fileLabels(nodes), ['client/src/shared.ts', 'src/shared.ts']);
    const files = fileButtons(nodes);
    assert.deepEqual(files.map(file => file.props.title), [inside, outside]);
    for (const file of files) file.props.onClick();
    assert.deepEqual(events, [['file', 'edit', inside], ['file', 'edit', outside]]);
  }
});

test('超长文件名只在末尾不同，审阅入口保留各自的完整路径和可辨别的文件名', async () => {
  const prefix = 'generated-'.repeat(20);
  const names = [prefix + 'client.ts', prefix + 'server.ts'];
  const changes = names.map(name => ({ path: '/fixture/src/' + name, kind: 'update', additions: 1, deletions: 0 }));
  const html = await review([{ id: 'long-files', type: 'fileChange', status: 'completed', changes }]);
  assert.match(html, /本轮编辑记录 · 2/);
  const buttons = html.match(/<button\b[^>]*aria-haspopup="dialog"[^>]*>.*?<\/button>/gs) || [];
  assert.equal(buttons.length, 2);
  for (const name of names) {
    const button = buttons.find(entry => entry.includes(`title="/fixture/src/${name}"`));
    assert.match(button, /<span[^>]*dir="rtl"/);
    assert.ok(button.includes(`<bdi dir="ltr"><span>src/</span><strong>${name}</strong></bdi>`));
  }
});

test('同轮补页合并同一路径的多次编辑，遇到未知行数撤下部分合计并保留入口', () => {
  const path = '/fixture/src/shared.ts';
  const latest = { id: 'latest', type: 'fileChange', status: 'completed',
    changes: [{ path, kind: 'update', additions: 2, deletions: 1 }] };
  const earlier = { ...latest, id: 'earlier', changes: [{ path, kind: 'update', additions: 5, deletions: 3 }] };
  const unknown = { ...latest, id: 'unknown', changes: [{ path, kind: 'update' }] };
  const turn = { id: 'partial', status: 'completed', itemsPartial: true, items: [latest] };
  const { props, events, renderNodes } = reviewPanel([turn]);
  function check(partial, counts) {
    const nodes = renderNodes();
    assert.equal(nodes.some(node => node.children === '本轮记录尚未载全'), partial);
    const files = fileButtons(nodes);
    assert.equal(files.length, 1);
    const lines = nodes.filter(node => node.props?.class === 'lines-added' || node.props?.class === 'lines-removed');
    assert.deepEqual(lines.map(node => node.children), counts);
    assert.equal(files[0].children.some(child => child.children === '行数未知'), counts.length === 0);
    files[0].props.onClick();
    assert.deepEqual(events.splice(0), [['file', 'partial', path]]);
  }

  check(true, ['+2', '−1']);
  props.turns = [{ ...turn, items: [earlier, latest] }];
  check(true, ['+7', '−4']);
  props.turns = [{ ...turn, itemsPartial: false, items: [unknown, earlier, latest] }];
  check(false, []);
});

test('执行中的轮次只在编辑完成后增加审阅入口，同路径在途编辑不冲掉已知行数', () => {
  const path = '/fixture/src/existing.ts';
  const added = '/fixture/src/added.ts';
  const edit = { id: 'edit', type: 'fileChange', status: 'inProgress', changes: [{ path }] };
  const turn = { id: 'live', status: 'inProgress', items: [edit] };
  const { props, events, renderNodes } = reviewPanel([turn]);
  function check(expected) {
    const nodes = renderNodes();
    assert.ok(nodes.some(node => node.children === '执行中'));
    const buttons = fileButtons(nodes);
    assert.deepEqual(buttons.map(button => {
      const counts = button.children.find(child => child.props?.class === 'file-counts');
      return [button.props.title, ...counts.children.map(span => span.children)];
    }), expected);
    for (const button of buttons) button.props.onClick();
    assert.deepEqual(events.splice(0), expected.map(([file]) => ['file', 'live', file]));
  }

  check([]);
  let fileReads = 0;
  const completed = { ...edit, status: 'completed',
    get changes() { fileReads++; return [{ path, additions: 4, deletions: 1 }]; } };
  props.turns = mergeStreamUpdate(props.turns, { updates: [{ turnId: turn.id, item: completed }] });
  check([[path, '+4', '−1']]);
  assert.ok(fileReads > 0);
  fileReads = 0;
  const pending = { ...edit, id: 'next', changes: [{ path }, { path: added }] };
  props.turns = mergeStreamUpdate(props.turns, {
    turns: [{ id: turn.id, status: turn.status, itemOrder: [completed.id, pending.id] }],
    updates: [{ turnId: turn.id, item: pending }],
  });
  check([[path, '+4', '−1']]);
  assert.equal(fileReads, 0);
  const finished = { ...pending, status: 'completed', changes: [
    { path, additions: 1, deletions: 2 }, { path: added, additions: 3, deletions: 0 },
  ] };
  props.turns = mergeStreamUpdate(props.turns, { updates: [{ turnId: turn.id, item: finished }] });
  check([[path, '+5', '−3'], [added, '+3', '−0']]);
});

test('成功编辑后同路径的拒绝删除不覆盖原记录，也不增加删除行数', async () => {
  const path = '/fixture/src/example.ts';
  const edit = { id: 'edit', type: 'fileChange', status: 'completed',
    changes: [{ path, kind: 'update', additions: 4, deletions: 1 }] };
  const remove = { id: 'remove', type: 'fileChange', status: 'declined',
    changes: [{ path, kind: 'delete', additions: 0, deletions: 90 }] };
  const html = await review([edit, remove, { ...command, status: 'declined' },
    { ...command, id: 'verify', status: 'completed', exitCode: 0 }]);
  assert.match(html, /命令与验证 · 2/);
  assert.match(html, /本轮编辑记录 · 1/);
  assert.match(html, /src\/example\.ts/);
  assert.match(html, /lines-added">\+4<\/span>.*lines-removed">−1<\/span>/s);
  assert.doesNotMatch(html, /已删除/);
  assert.deepEqual(presentation.turnFileChanges([edit, remove])[0].items, [edit]);
  assert.match(await review([remove]), /暂无已完成的文件改动/);
});
