import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, effectScope, h, isReactive, nextTick, ref } from 'vue';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';
import { captureReadingPlace, restoreReadingPlace, useConversationDisclosure, useConversationHistory, useConversationItemDetail } from '../../apps/mobile/src/features/conversation/useConversationHistory.ts';

test('长历史靠近底部按轮次边界定位，保留消息和仅有计划的轮次锚点', () => {
  let widthReads = 0;
  const turns = Array.from({ length: 60 }, (_, index) => {
    const top = 80 + (index - 58) * 150;
    return {
      dataset: { historyTurn: 'turn-' + index },
      reads: 0,
      bounds: { top, bottom: top + 150, height: 150 },
      getBoundingClientRect() { this.reads++; return this.bounds; },
      querySelectorAll: () => [{ dataset: { historyRow: 'row-' + index }, getBoundingClientRect: () => ({ top: top + 4, bottom: top + 60, height: 56 }) }],
    };
  });
  const viewport = { top: 80, bottom: 680 };
  const element = {
    get clientWidth() { widthReads++; return 402; },
    getBoundingClientRect: () => viewport,
    querySelectorAll: () => turns,
  };
  function capture() {
    widthReads = 0;
    const place = captureReadingPlace(element);
    assert.equal(widthReads, place ? 1 : 0, '仅在命中可见轮次时读取一次容器宽度');
    return place;
  }

  assert.deepEqual(capture(), { turnId: 'turn-58', turnOffset: 0, rowId: 'row-58', rowOffset: 4, width: 402, text: undefined });
  assert.ok(turns.reduce((sum, turn) => sum + turn.reads, 0) <= 7, '60 轮靠近末尾不应从头测量');
  assert.equal(turns[58].reads, 1, '复用二分已测量的首个候选轮次');
  turns[58].querySelectorAll = () => [];
  viewport.bottom = 210;
  assert.deepEqual(capture(), { turnId: 'turn-58', turnOffset: 0, rowOffset: 0, width: 402 });
  viewport.bottom = 680;
  const nextRow = { turnId: 'turn-59', turnOffset: 150, rowId: 'row-59', rowOffset: 154, width: 402, text: undefined };
  assert.deepEqual(capture(), nextRow);
  turns[58].bounds = { top: 90, bottom: 90, height: 0 };
  turns[58].querySelectorAll = () => assert.fail('零高度轮次不应查找消息行');
  assert.deepEqual(capture(), nextRow);
  // 最后探到的第 58 号轮次已在视口上方，候选仍是第 59 号。
  viewport.top = 230;
  assert.deepEqual(capture(), { ...nextRow, turnOffset: 0, rowOffset: 4 });
  viewport.top = 380;
  assert.equal(capture(), undefined);
});

test('长回复按原节点定位非首段，重开折叠代码后还原读到的字，未命中保留行位置', t => {
  const globals = { Text: globalThis.Text, HTMLElement: globalThis.HTMLElement, NodeFilter: globalThis.NodeFilter };
  Object.assign(globalThis, { Text: class {}, HTMLElement: class {}, NodeFilter: { SHOW_TEXT: 4 } });
  t.after(() => {
    for (const [key, value] of Object.entries(globals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });

  const code = { open: true };
  const block = Object.assign(new HTMLElement(), { textContent: '重复正文', clientHeight: 80, scrollHeight: 82,
    closest: selector => selector === 'details.md-editor-code' ? code : null });
  const hidden = { hidden: true, textContent: block.textContent };
  const glyph = { top: 122, height: 18, get bottom() { return this.top + this.height; } };
  const node = Object.assign(new Text(), { parentElement: { closest: () => block }, length: 2 });
  const doc = {
    caretPositionFromPoint: () => ({ offsetNode: node, offset: 1 }),
    createRange: () => ({ setStart() {}, setEnd() {}, getBoundingClientRect: () => glyph }),
    createTreeWalker: () => {
      const texts = [{ length: 2 }, node];
      return { nextNode: () => texts.shift() };
    },
  };
  node.ownerDocument = doc;
  let queries = 0;
  const blocks = Object.freeze({ 0: hidden, 1: block, length: 3, [Symbol.iterator]: Array.prototype.values,
    get 2() { assert.fail('命中后不应继续读取后面的正文块'); } });
  const bounds = { top: 30, height: 400, get bottom() { return this.top + this.height; }, left: 0, width: 320 };
  const row = { dataset: { historyRow: 'reply' }, ownerDocument: doc, contains: el => el === block,
    getBoundingClientRect: () => bounds, querySelectorAll: () => { queries++; return blocks; } };
  const turn = { dataset: { historyTurn: 'turn' }, getBoundingClientRect: () => bounds, querySelectorAll: () => [row] };
  const element = { clientWidth: 402, scrollTop: 200, getBoundingClientRect: () => ({ top: 80, bottom: 680 }), querySelectorAll: () => [turn] };

  assert.equal(captureReadingPlace(element).text, undefined, '内层可独立纵滚时不接管字位置');
  block.scrollHeight = 81;
  glyph.height = 0;
  assert.equal(captureReadingPlace(element).text, undefined, '隐藏字形不作阅读锚点');
  assert.equal(queries, 0);
  glyph.height = 18;
  const place = captureReadingPlace(element);
  assert.deepEqual(place.text, { block: 1, character: 3, offset: 42 }, '同文隐藏段仍占序号，按节点身份定位第二段');
  assert.equal(queries, 1);
  code.open = false;
  glyph.top += 35;
  restoreReadingPlace(element, place, { turn, row });
  assert.equal(code.open, true);
  assert.equal(element.scrollTop, 235, '同宽重开代码后按字形偏移还原');

  // 当前行仍在，块列表中已没有原节点，同文的隐藏段不能替代它。
  row.querySelectorAll = () => [hidden];
  const missing = captureReadingPlace(element);
  assert.equal(missing.text.block, -1);
  bounds.top += 20;
  restoreReadingPlace(element, missing, { turn, row });
  assert.equal(element.scrollTop, 255, '正文块未命中时按原行偏移恢复');
});

function fixture(t, url = 'https://example.test/?thread=parent&project=work') {
  const originalWindow = globalThis.window;
  const window = new EventTarget();
  let index = 0;
  const entries = [{ url, state: { retained: true } }];
  const move = (position) => {
    if (position < 0 || position >= entries.length) return;
    index = position;
    window.location = new URL(entries[index].url);
    window.dispatchEvent(new Event('popstate'));
  };
  window.location = new URL(entries[0].url);
  window.history = {
    get state() { return entries[index].state; },
    replaceState(state, _, url) { entries[index] = { state, url }; window.location = new URL(url); },
    pushState(state, _, url) { entries.splice(index + 1); entries.push({ state, url }); index++; window.location = new URL(url); },
    back() { move(index - 1); },
    forward() { move(index + 1); },
  };
  globalThis.window = window;
  const parentTurns = [{ id: 'older-page', items: [] }, { id: 'current', items: [] }];
  let current = { threadId: 'parent', projectId: 'work', thread: { id: 'parent', title: '父对话' }, turns: parentTurns,
    historyCursor: 'older-cursor', scrollTop: 582, stickToBottom: false, newOutput: true };
  const activations = [], linkErrors = [];
  const scope = effectScope();
  const navigation = scope.run(() => useConversationHistory({
    capture: () => current,
    restoreDraft: projectId => activations.push({ draft: projectId }),
    onLinkError: message => linkErrors.push(message),
    activate: (threadId, projectId, saved) => {
      activations.push({ threadId, projectId, saved });
      current = saved || { threadId, projectId, thread: { id: threadId, title: threadId }, turns: [], historyCursor: null,
        scrollTop: 0, stickToBottom: true, newOutput: false };
    },
  }));
  t.after(() => { scope.stop(); if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow; });
  return { navigation, window, entries, activations, linkErrors, parentTurns, scope, current: () => current, setCurrent: (value) => { current = value; } };
}

test('子对话页内打开并返回父级，保留已读历史页、游标和滚动位置', (t) => {
  const f = fixture(t);
  f.navigation.openChild('child');
  assert.equal(f.current().threadId, 'child');
  assert.equal(f.window.location.searchParams.get('thread'), 'child');
  assert.equal(f.window.history.state.retained, true);
  assert.equal(f.navigation.parentTitle.value, '父对话');
  assert.equal(f.navigation.canGoBack.value, true);
  assert.equal(f.navigation.back(), true);
  assert.equal(f.current().threadId, 'parent');
  assert.equal(f.current().turns, f.parentTurns);
  assert.equal(f.current().historyCursor, 'older-cursor');
  assert.equal(f.current().scrollTop, 582);
  assert.equal(f.current().stickToBottom, false);
  assert.equal(f.current().newOutput, true);
  assert.equal(f.navigation.canGoBack.value, false);
  assert.equal(f.navigation.back(), false);
});

test('多层子对话与浏览器前进后退恢复各自阅读状态', (t) => {
  const f = fixture(t);
  f.navigation.openChild('child');
  f.setCurrent({ ...f.current(), scrollTop: 231, stickToBottom: false });
  f.navigation.openChild('grandchild');
  f.window.history.back();
  assert.equal(f.current().threadId, 'child');
  assert.equal(f.current().scrollTop, 231);
  assert.equal(f.navigation.canGoBack.value, true);
  f.window.history.back();
  assert.equal(f.current().threadId, 'parent');
  f.window.history.forward();
  assert.equal(f.current().threadId, 'child');
  assert.equal(f.current().scrollTop, 231);
  f.window.history.forward();
  assert.equal(f.current().threadId, 'grandchild');
  assert.equal(f.navigation.canGoBack.value, true);
});

test('阅读帧只在内存保存，打开第七个聊天后返回已逐出的父级按 URL 重新进入', t => {
  const f = fixture(t);
  const place = { turnId: 'cache-only-turn', rowId: 'cache-only-row', rowOffset: -48, turnOffset: -78, width: 390,
    text: { block: 0, character: 212, offset: 37 } };
  f.setCurrent({ ...f.current(), readingPlace: place });
  for (let number = 1; number < 7; number++) f.navigation.openChild('child-' + number);
  const savedState = JSON.stringify(f.entries);
  assert.equal(savedState.includes('cache-only'), false);
  assert.equal(savedState.includes('older-page'), false);
  f.window.history.back();
  assert.equal(f.activations.at(-1).saved.threadId, 'child-5');
  for (let number = 0; number < 5; number++) f.window.history.back();
  assert.equal(f.current().threadId, 'parent');
  assert.equal(f.activations.at(-1).saved, undefined);
});

test('云端列表、聊天、子聊天的前进后退保留当前电脑和原项目', t => {
  t.after(bindRelayDesktop('account', 'B', async () => {}));
  const listUrl = 'https://example.test/?desktop=B#project=list-project';
  const f = fixture(t, listUrl);
  f.navigation.reset('parent', true);
  f.window.history.replaceState(f.window.history.state, '', 'https://example.test/?desktop=B#thread=parent&project=work');
  f.navigation.openChild('child');
  assert.equal(f.entries.length, 3);
  assert.equal(f.navigation.back(), true);
  assert.equal(f.current().threadId, 'parent');
  assert.equal(f.navigation.canGoBack.value, false);
  f.window.history.back();
  assert.equal(f.window.location.href, listUrl);
  assert.equal(f.current().projectId, 'list-project');
  assert.equal(f.navigation.back(), false);
  f.window.history.forward();
  assert.equal(f.current().threadId, 'parent');
  assert.equal(f.navigation.back(), true);
  assert.equal(f.window.location.href, listUrl);
  f.navigation.reset(undefined, true);
  f.window.history.replaceState(f.window.history.state, '', 'https://example.test/?desktop=B#project=work&new=1');
  f.window.history.back();
  f.window.history.forward();
  assert.deepEqual(f.activations.at(-1), { draft: 'work' });
});

test('桌面切换后后退到旧电脑的地址，保留当前电脑和当前聊天', t => {
  t.after(bindRelayDesktop('current', 'B', async () => {}));
  const f = fixture(t, 'https://example.test/?workspace=desktop&client=native&desktop=B#thread=parent&project=work');
  f.window.location = new URL('https://example.test/?workspace=desktop&client=native&desktop=A#thread=old-chat&project=old');
  f.window.dispatchEvent(new Event('popstate'));
  assert.equal(f.activations.length, 0);
  assert.equal(f.window.location.searchParams.get('desktop'), 'B');
  assert.equal(f.window.location.hash, '#thread=parent&project=work');
});

test('已打开的设备页面收到另一账号的通知地址时不激活同编号聊天', t => {
  t.after(bindRelayDesktop('current', 'B', async () => {}));
  const f = fixture(t, 'https://example.test/?desktop=B');
  f.window.location = new URL('https://example.test/?desktop=B#thread=same-id&account=former');
  f.window.dispatchEvent(new Event('popstate'));
  assert.equal(f.activations.length, 0);
  assert.match(f.linkErrors[0], /另一个账号/);
  assert.equal(f.current().threadId, 'parent');
  f.window.location = new URL('https://example.test/?desktop=B#thread=allowed&account=current');
  f.window.dispatchEvent(new Event('popstate'));
  assert.equal(f.current().threadId, 'allowed');
  assert.equal(f.linkErrors.length, 1);
});

test('正文中的异账号通知链接保留当前阅读，当前账号的链接可打开子聊天', t => {
  t.after(bindRelayDesktop('current', 'B', async () => {}));
  const f = fixture(t, 'https://example.test/?desktop=B#thread=parent');
  const originalElement = globalThis.Element;
  class Link {
    constructor(href) { this.href = href; }
    closest() { return this; }
    hasAttribute() { return false; }
  }
  globalThis.Element = Link;
  t.after(() => { if (originalElement === undefined) delete globalThis.Element; else globalThis.Element = originalElement; });
  for (const [account, expected] of [['former', 'parent'], ['current', 'same-id']]) {
    const href = 'https://example.test/?desktop=B#thread=same-id&account=' + account;
    const click = { button: 0, target: new Link(href), preventDefault() { this.defaultPrevented = true; } };
    f.navigation.openLink(click);
    assert.equal(click.defaultPrevented, true);
    assert.equal(f.current().threadId, expected);
  }
  assert.equal(f.activations.length, 1);
  assert.equal(f.linkErrors.length, 1);
});

test('云端通知直达聊天也能回本机列表，刷新不会重复添加历史', t => {
  t.after(bindRelayDesktop('account', 'B', async () => {}));
  const link = 'https://example.test/?desktop=B#thread=notice&project=work';
  const f = fixture(t, link);
  assert.equal(f.entries.length, 2);
  f.scope.stop();
  const refreshed = effectScope();

  const navigation = refreshed.run(() => useConversationHistory({ capture: () => undefined, activate() {}, restoreDraft() {} }));
  assert.equal(f.entries.length, 2);
  assert.equal(navigation.back(), true);
  assert.equal(f.window.location.href, 'https://example.test/?desktop=B#project=work');
  f.window.history.forward();
  assert.equal(f.window.location.href, link);
  refreshed.stop();
});

test('列表重新选择根聊天会结束父级栈，同一聊天不重复压栈', (t) => {
  const f = fixture(t);
  f.navigation.openChild('parent');
  assert.equal(f.entries.length, 1);
  f.navigation.openChild('child');
  f.navigation.reset();
  assert.equal(f.navigation.canGoBack.value, false);
  assert.equal(f.navigation.back(), false);
  assert.equal(f.entries.length, 2);
});

test('未缓存的浏览器历史按 URL 恢复，已销毁页面不再处理返回', (t) => {
  const f = fixture(t);
  f.navigation.openChild('child');
  f.window.history.pushState(null, '', 'https://example.test/?thread=external&project=elsewhere');
  f.window.dispatchEvent(new Event('popstate'));
  assert.equal(f.current().threadId, 'external');
  assert.equal(f.current().projectId, 'elsewhere');
  assert.equal(f.activations.at(-1).saved, undefined);
  f.scope.stop();
  const count = f.activations.length;
  f.window.history.back();
  assert.equal(f.activations.length, count);
});

test('退出连接清理临时阅读状态，浏览器返回不会取回旧会话缓存', (t) => {
  const f = fixture(t);
  f.navigation.openChild('child');
  f.navigation.clear();
  assert.equal(f.navigation.canGoBack.value, false);
  f.window.history.back();
  assert.equal(f.activations.at(-1).saved, undefined);
});

test('子对话返回保留执行分组展开与已读详情，清理后同编号聊天不复用旧提问、展开和全文', async (t) => {
  let app;
  t.after(() => app?.unmount());
  const f = fixture(t);
  f.scope.stop();
  const createNode = (type) => ({ type, children: [], parent: null });
  const renderer = createRenderer({
    createElement: createNode, createText: createNode, createComment: createNode,
    insert: (node, parent) => { node.parent = parent; parent.children.push(node); },
    remove: (node) => { node.parent.children = node.parent.children.filter((entry) => entry !== node); },
    parentNode: (node) => node.parent, nextSibling: () => null,
    setElementText() {}, setText() {}, patchProp() {},
  });
  const question = { id: 'question', type: 'userMessage', detailsAvailable: true, detailVersion: 'v1',
    deferredBody: true, content: [{ type: 'text', text: '提问预览' }] };
  const tool = { id: 'tool', type: 'commandExecution', detailsAvailable: true, detailVersion: 'v1' };
  f.parentTurns.at(-1).items.push(question, tool);
  const active = ref('parent');
  const views = new Map();
  let navigation;
  const View = {
    props: ['threadId'],
    setup(props) {
      const expanded = useConversationDisclosure(() => JSON.stringify([props.threadId, 'activity', tool.id]));
      const detail = useConversationItemDetail(() => JSON.stringify([props.threadId, tool.id]));
      const questionDetail = useConversationItemDetail(() => JSON.stringify([props.threadId, question.id]));
      views.set(props.threadId, { expanded, detail, questionDetail });
      return () => h('div');
    },
  };
  app = renderer.createApp({
    setup() {
      navigation = useConversationHistory({
        capture: f.current,
        activate: (threadId, projectId, saved) => {
          f.setCurrent(saved || { ...f.current(), threadId, projectId, turns: [] });
          active.value = threadId;
        },
      });
      return () => h(View, { key: active.value, threadId: active.value });
    },
  });
  app.mount(createNode('root'));
  const output = { ...tool, aggregatedOutput: '完整输出'.repeat(100) };
  views.get('parent').expanded.value = true;
  views.get('parent').detail.save(output, tool.detailVersion);
  views.get('parent').questionDetail.save({ ...question, content: [{ type: 'text', text: '提问预览之后的全文' }] }, question.detailVersion);
  navigation.openChild('child');
  await nextTick();
  assert.equal(views.get('child').expanded.value, undefined);
  assert.equal(views.get('child').detail.detail.value, undefined);
  const recentQuestion = navigation.recentTurns('parent').at(-1).items[0];
  assert.equal(recentQuestion, question);
  assert.equal(navigation.loadedItem('parent', recentQuestion).content[0].text, '提问预览之后的全文');
  assert.equal(navigation.loadedItem('child', question), question);
  assert.equal(navigation.back(), true);
  await nextTick();
  assert.equal(f.current().turns, f.parentTurns);
  assert.equal(views.get('parent').expanded.value, true);
  assert.equal(views.get('parent').detail.detail.value, output);
  assert.equal(views.get('parent').detail.version.value, 'v1');
  assert.equal(isReactive(views.get('parent').detail.detail.value), false);

  navigation.openChild('child');
  await nextTick();
  navigation.clear();
  // 断开成功和连接过期都会接着清空当前聊天，重进时不再捕获旧页面。
  f.setCurrent(undefined);
  assert.equal(navigation.recentTurns('parent'), undefined);
  assert.equal(navigation.recentTurns('child'), undefined);
  navigation.openChild('parent', 'work');
  await nextTick();
  assert.equal(f.current().threadId, 'parent');
  assert.deepEqual(f.current().turns, []);
  assert.equal(views.get('parent').expanded.value, undefined);
  assert.equal(views.get('parent').detail.detail.value, undefined);
  assert.equal(views.get('parent').detail.version.value, undefined);
  const reopened = { ...question, content: [{ type: 'text', text: '新提问预览' }] };
  assert.equal(navigation.loadedItem('parent', reopened), reopened);
});
