import test from 'node:test';
import assert from 'node:assert/strict';
import * as vue from 'vue';
import { goal, goalPanelFixture as fixture, settled } from '../fixtures/goal-panel.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function panelElements(node) {
  if (node.type === vue.Fragment) return node.children.flatMap(panelElements);
  return node.type === vue.Comment ? [] : [node];
}

function mockFocusDocument(t) {
  const previous = globalThis.document;
  globalThis.document = { activeElement: null, body: {}, documentElement: {} };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
}

function focusControl(doc, dialog = null) {
  const control = vue.markRaw({
    ownerDocument: doc, closest: selector => selector === 'dialog' ? dialog : null, matches: () => false,
    focus() { doc.activeElement = control; },
  });
  return control;
}

function retryWithHeldEnter(f, retry) {
  const doc = { activeElement: null };
  const close = focusControl(doc);
  f.app.closeButton.value = close;
  const reading = retry.props.onClick();
  const header = f.renderPanel().children.find(node => node.type === 'header');
  const button = header.children.at(-1).props;
  assert.equal(button['aria-label'], '关闭目标');
  assert.equal(button.disabled, false);
  assert.equal(doc.activeElement, close);
  for (const repeat of [true, false]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
    button.onKeydown(event);
    assert.equal(event.defaultPrevented, repeat, '仅阻止按住 Enter 产生的重复点击');
  }
  assert.equal(doc.activeElement, close);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.events, []);
  return reading;
}

function checkObjectiveEnter(f) {
  const form = f.renderPanel().children.flatMap(panelElements).at(-1);
  const textarea = form.children.find(node => node.type === 'textarea');
  function enter(repeat, extra = {}) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat, ...extra });
    textarea.props.onKeydown(event);
    return event.defaultPrevented;
  }
  textarea.props.onFocus();
  assert.equal(enter(true), true, '从入口带入的重复键不改预填正文');
  assert.equal(enter(true, { isComposing: true }), false);
  assert.equal(enter(true, { keyCode: 229 }), false);
  textarea.props.onKeyup(Object.assign(new Event('keyup'), { key: 'Enter' }));
  assert.equal(enter(false), false, '松开再按可换行');
  assert.equal(enter(true), false, '正文内按住 Enter 可连续换行');
  textarea.props.onFocus();
  assert.equal(enter(true), true, '焦点离开再回来，不沿用上次长按');
}

function mountObjective(f, doc) {
  const form = f.renderPanel().children.flatMap(panelElements).at(-1);
  assert.equal(form.type, 'form');
  const textarea = form.children.find(node => node.type === 'textarea');
  assert.equal(textarea.props.autofocus, !!f.props.anchor);
  assert.equal(textarea.props.disabled, false);
  const field = focusControl(doc);
  f.app.objectiveInput.value = field;
  return field;
}

test('切换聊天后旧目标暂停或结束的回执和失败不关闭面板、不解锁新操作', async t => {
  for (const ending of [false, true]) for (const failure of [false, true]) {
    const previous = deferred();
    const current = deferred();
    const f = fixture(t, (url, options) => {
      const other = url.includes('/other/');
      if (options.method) return other ? current.promise : previous.promise;
      return { goal: goal('active', { threadId: other ? 'other' : 'chat' }) };
    }, { anchor: {} });
    await settled();
    const saving = ending ? f.app.endGoal() : f.app.setStatus('paused');
    f.props.threadId = 'other';
    await settled();
    const pausing = f.app.setStatus('paused');
    if (failure) previous.reject(new Error('旧聊天失败'));
    else previous.resolve({ goal: ending ? null : goal('paused') });
    await saving;
    assert.equal(f.app.goal.value.threadId, 'other');
    assert.equal(f.app.goal.value.status, 'active');
    assert.equal(f.app.actionError.value, '');
    assert.equal(f.app.busy.value, 'pausing');
    assert.deepEqual(f.events, []);
    const paused = goal('paused', { threadId: 'other' });
    current.resolve({ goal: paused });
    await pausing;
    assert.equal(f.app.busy.value, '');
    assert.deepEqual(f.events, [['status-changed', { threadId: 'other', goal: paused }]]);
    assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.url]), [
      ['GET', '/api/threads/chat/goal'], [ending ? 'DELETE' : 'PATCH', '/api/threads/chat/goal'],
      ['GET', '/api/threads/other/goal'], ['PATCH', '/api/threads/other/goal'],
    ]);
  }
});

test('目标读取失败禁止写入，重试成功后才允许创建', async t => {
  const f = fixture(t, async (_url, options, count) => {
    if (count === 1) throw new Error('目标服务未连接');
    return { goal: options.method ? goal('active', {tokenBudget:null, ...JSON.parse(options.body)}) : null, completedGoal: null };
  });
  await settled();
  f.app.objective.value = '保留草稿';
  f.app.formOpen.value = true;
  assert.equal(f.app.ready.value, false);
  assert.match(f.app.loadError.value, /未连接/);
  await f.app.save();
  assert.equal(f.calls.length, 1);
  await f.app.load(true);
  assert.equal(f.app.objective.value, '保留草稿');
  await f.app.save();
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '保留草稿', status: 'active' });
  assert.equal(f.calls.at(-1).method, 'PATCH');
  assert.equal(f.events.at(-1)[0], 'close');
});

for (const anchor of [undefined, {}]) {
  const container = anchor ? '桌面浮层' : '手机和普通网页面板';
  test(container + '首次读取失败后重试，重开或换聊天时忽略原读取结果和错误', async t => {
    for (const reopen of [true, false]) for (const failed of [false, true]) {
      const retry = deferred();
      const threadId = reopen ? 'chat' : 'other';
      const current = goal('paused', { threadId, objective: '新面板目标' });
      const f = fixture(t, async (_url, _options, count) => {
        if (count === 1) throw new Error('首次读取失败');
        if (count === 2) return retry.promise;
        return { goal: current };
      }, { anchor });
      await settled();
      assert.equal(f.app.loadError.value, '首次读取失败');
      const focus = [];
      f.app.closeButton.value = { focus() { focus.push('关闭目标'); } };
      const reading = f.app.load(true);
      assert.deepEqual(focus, ['关闭目标']);
      assert.equal(f.app.loading.value, true);
      if (reopen) {
        f.props.open = false;
        await settled();
        f.props.open = true;
      } else f.props.threadId = threadId;
      await settled();
      assert.equal(f.calls[1].signal.aborted, true);
      if (failed) retry.reject(new Error('旧重试失败'));
      else retry.resolve({ goal: goal() });
      await reading;
      assert.deepEqual(f.app.shownGoal.value, current);
      assert.equal(f.app.loadError.value, '');
      assert.equal(f.app.loading.value, false);
      assert.equal(f.app.ready.value, true);
      assert.deepEqual(focus, ['关闭目标']);
      assert.deepEqual(f.calls.map(call => call.url), [
        '/api/threads/chat/goal', '/api/threads/chat/goal', '/api/threads/' + threadId + '/goal',
      ]);
      assert.deepEqual(f.events, []);
    }
  });
}

for (const anchor of [undefined, {}]) {
  const container = anchor ? '桌面浮层' : '手机和普通网页面板';
  test(container + '同聊天重开读取也失败，旧重试和进度推送保留新错误及焦点，手动重读才恢复', async t => {
    for (const failed of [false, true]) {
      const retry = deferred();
      const current = goal('paused', { tokensUsed: 1800, updatedAt: 300 });
      const f = fixture(t, async (_url, _options, count) => {
        if (count === 1) throw new Error('首次读取失败');
        if (count === 2) return retry.promise;
        if (count === 3) throw new Error('重开读取失败');
        return { goal: current };
      }, { anchor, goal: goal() });
      await settled();
      const reading = f.app.load(true);
      f.props.open = false;
      await settled();
      f.props.open = true;
      await settled();
      assert.equal(f.app.loadError.value, '重开读取失败');
      const focus = [];
      f.app.feedback.value = { focus() { focus.push('重开错误'); } };
      f.app.closeButton.value = { focus() { focus.push('关闭目标'); } };
      await settled();

      f.props.goal = current;
      await settled();
      if (failed) retry.reject(new Error('旧重试失败'));
      else retry.resolve({ goal: goal() });
      await reading;
      assert.equal(f.app.ready.value, false);
      const error = f.renderPanel().children.flatMap(panelElements).at(-1);
      assert.equal(error.props.class, 'goal-read-error');
      assert.equal(error.children[0].children, '重开读取失败');
      assert.deepEqual(focus, ['重开错误']);
      assert.equal(f.calls.length, 3);

      await error.children.at(-1).props.onClick();
      await settled();
      assert.equal(f.app.ready.value, true);
      assert.equal(f.app.loadError.value, '');
      assert.deepEqual(f.app.shownGoal.value, current);
      assert.deepEqual(focus, ['重开错误', '关闭目标']);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'GET', 'GET', 'GET']);
      assert.deepEqual(f.events, []);
    }
  });

  test(container + '重试再次失败时聚焦新的读取错误', async t => {
    const retry = deferred();
    const f = fixture(t, async (_url, _options, count) => {
      if (count === 1) throw new Error('首次读取失败');
      if (count === 2) return retry.promise;
      return { goal: goal() };
    }, { anchor });
    await settled();
    const focus = [];
    const reading = f.app.load(true);
    await settled();
    f.app.feedback.value = { focus() { focus.push('读取错误'); } };
    await settled();
    focus.length = 0;
    retry.reject(new Error('再次读取失败'));
    await reading;
    assert.equal(f.app.loadError.value, '再次读取失败');
    assert.equal(f.app.ready.value, false);
    assert.equal(f.app.loading.value, false);
    assert.deepEqual(focus, ['读取错误']);
    assert.equal(f.calls.length, 2);
  });
}

test('桌面空目标和新聊天首次聚焦正文时，按住菜单的 Enter 不改预填内容', async t => {
  for (const threadId of ['chat', '']) for (const loadingFirst of [false, true]) {
    const response = deferred();
    const f = fixture(t, () => response.promise, { anchor: {}, threadId, initialObjective: '普通草稿' });
    const trigger = { matches: () => false };
    const doc = { activeElement: trigger, body: {} };
    if (loadingFirst) {
      const close = vue.markRaw({ matches: () => false });
      f.app.closeButton.value = close;
      doc.activeElement = close;
    }
    response.resolve(threadId ? { goal: null } : { ready: true });
    await settled();
    const field = mountObjective(f, doc);
    await vue.nextTick();
    // 触发器仍持有焦点时，后续由浮层的 open-auto-focus 选择带 autofocus 的输入框。
    assert.equal(doc.activeElement, loadingFirst ? field : trigger);
    checkObjectiveEnter(f);
    assert.equal(f.app.objective.value, '普通草稿');
    assert.deepEqual(f.calls.map(call => call.url), [threadId ? '/api/threads/chat/goal' : '/api/goal-service']);
    assert.deepEqual(f.events, []);
  }
});

for (const anchor of [undefined, {}]) {
  const container = anchor ? '桌面浮层' : '手机和普通网页面板';
  test(container + '点击编辑后原按钮移除，焦点进入预填的目标输入框', async t => {
    const current = goal('paused');
    const f = fixture(t, async () => ({ goal: current }), { anchor });
    await settled();
    const actions = f.renderPanel().children.flatMap(panelElements).at(-1);
    const button = actions.children.find(node => node.props?.class === 'secondary-button');
    const editing = button.props.onClick();
    const doc = { body: {} };
    doc.activeElement = doc.body;
    const field = mountObjective(f, doc);
    await editing;
    await vue.nextTick();
    assert.equal(doc.activeElement, field);
    assert.equal(f.app.objective.value, current.objective);
    assert.equal(f.app.tokenBudget.value, String(current.tokenBudget));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.events, []);
  });

  for (const newGoal of [false, true]) {
    test(container + (newGoal ? '开始新目标' : '编辑目标') + '按住 Enter 后正文不插入重复换行，松开再按和输入法仍可用', async t => {
      const current = newGoal ? null : goal('paused');
      const completedGoal = newGoal ? goal('complete', { objective: '已完成目标' }) : null;
      const f = fixture(t, async () => ({ goal: current, completedGoal }), { anchor, goal: current, completedGoal });
      await settled();
      const elements = () => f.renderPanel().children.flatMap(panelElements);
      const visible = elements();
      const actions = visible.find(node => node.props?.class === 'goal-actions');
      const button = newGoal ? visible.at(-1) : actions.children.find(node => node.props?.class === 'secondary-button');
      const first = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat: false });
      button.props.onKeydown(first);
      assert.equal(first.defaultPrevented, false);
      const editing = button.props.onClick();
      await vue.nextTick();
      checkObjectiveEnter(f);
      await editing;
      assert.equal(f.app.formOpen.value, true);
    });
  }

  test(container + '编辑回执不符后换聊天或重开，旧核对结果和错误不打断新编辑', async t => {
    for (const reopen of [false, true]) for (const failed of [false, true]) {
      const read = deferred();
      const threadId = reopen ? 'chat' : 'other';
      const current = goal('paused', { threadId, objective: '新面板目标' });
      const f = fixture(t, (_url, _options, count) => {
        if (count <= 2) return { goal: goal() };
        if (count === 3) return read.promise;
        return { goal: current };
      }, { anchor });
      await settled();
      await f.app.edit();
      f.app.objective.value = '上次提交';
      const saving = f.app.save();
      await settled();
      assert.equal(f.app.loading.value, true);
      assert.equal(f.calls[2].signal.aborted, false);
      if (reopen) {
        f.props.open = false;
        await settled();
        f.props.open = true;
      } else f.props.threadId = threadId;
      await settled();
      assert.equal(f.calls[2].signal.aborted, true);
      const doc = { body: {}, activeElement: null };
      const editing = f.app.edit();
      const field = mountObjective(f, doc);
      await editing;
      await vue.nextTick();
      f.app.objective.value = '本次未提交';
      f.app.tokenBudget.value = '7200';
      assert.equal(doc.activeElement, field);

      if (failed) read.reject(new Error('旧核对失败'));
      else read.resolve({ goal: goal('active', { objective: '上次提交' }) });
      await saving;
      assert.deepEqual(f.app.shownGoal.value, current);
      assert.equal(f.app.objective.value, '本次未提交');
      assert.equal(f.app.tokenBudget.value, '7200');
      assert.equal(f.app.canSave.value, true);
      assert.equal(f.app.loadError.value, '');
      assert.equal(f.app.actionError.value, '');
      assert.equal(doc.activeElement, field);
      assert.deepEqual(f.events, []);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET']);
      assert.equal(f.calls[3].url, '/api/threads/' + threadId + '/goal');
    }
  });

  test(container + '自动核对失败后手动重读，同聊天重开后旧回执和进度推送不打断新编辑', async t => {
    for (const failed of [false, true]) {
      const retry = deferred();
      const original = goal();
      const submitted = goal('active', { objective: '上次提交', updatedAt: 300 });
      const f = fixture(t, async (_url, _options, count) => {
        if (count === 3) throw new Error('自动核对失败');
        if (count === 4) return retry.promise;
        if (count === 6) throw new Error('本次保存失败');
        return { goal: original };
      }, { anchor, goal: original });
      await settled();
      await f.app.edit();
      f.app.objective.value = submitted.objective;
      await f.app.save();
      assert.equal(f.app.loadError.value, '自动核对失败');
      const error = f.renderPanel().children.flatMap(panelElements).at(-1);
      assert.equal(error.props.class, 'goal-read-error');
      const reading = error.children.at(-1).props.onClick();
      assert.equal(f.calls[3].signal.aborted, false);
      f.props.open = false;
      await settled();
      assert.equal(f.calls[3].signal.aborted, true);
      f.props.open = true;
      await settled();

      await f.app.edit();
      f.app.objective.value = '本次修改';
      f.app.tokenBudget.value = '7200';
      await f.app.save();
      assert.equal(f.app.actionError.value, '本次保存失败');
      const doc = { body: {}, activeElement: null };
      const field = mountObjective(f, doc);
      f.app.feedback.value = focusControl(doc);
      await settled();
      assert.equal(doc.activeElement, f.app.feedback.value);
      field.focus();

      // 上一次提交的进度仍可更新详情，但不能确认重开后的编辑。
      const progress = { ...submitted, tokensUsed: 1800, updatedAt: 400 };
      f.props.goal = progress;
      await settled();
      if (failed) retry.reject(new Error('旧重读失败'));
      else retry.resolve({ goal: submitted });
      await reading;
      await settled();
      assert.deepEqual(f.app.shownGoal.value, progress);
      assert.equal(f.app.objective.value, '本次修改');
      assert.equal(f.app.tokenBudget.value, '7200');
      assert.equal(f.app.canSave.value, true);
      assert.equal(f.app.loadError.value, '');
      const elements = f.renderPanel().children.flatMap(panelElements);
      assert.equal(elements.at(-2).props.role, 'alert');
      assert.equal(elements.at(-2).children, '本次保存失败');
      assert.equal(elements.at(-1).type, 'form');
      assert.equal(doc.activeElement, field);
      assert.deepEqual(f.events, []);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET', 'GET', 'PATCH']);
    }
  });

  test(container + '保存、回读、暂停、结束或重试失败时只接管退回的焦点', async t => {
    for (const operation of ['save', 'readback', 'pause', 'end', 'retry']) for (const moved of [false, true]) {
      const response = deferred();
      const doc = { body: {}, activeElement: null };
      const close = focusControl(doc);
      const other = { matches: () => false };
      const feedback = vue.markRaw({
        ownerDocument: doc, closest: () => null, matches: () => false,
        focus: t.mock.fn(() => { doc.activeElement = feedback; }),
      });
      const f = fixture(t, async (_url, options, count) => {
        if (count === 1) {
          if (operation === 'retry') throw new Error('首次读取失败');
          return { goal: operation === 'readback' ? null : goal() };
        }
        if (operation === 'readback' && options.method) throw new Error('保存未确认');
        return response.promise;
      }, { anchor });
      await settled();
      f.app.closeButton.value = close;
      if (operation === 'save') await f.app.edit();
      if (operation === 'readback') f.app.objective.value = '保留新稿';
      let pending;
      if (operation === 'retry') pending = f.app.load(true);
      else if (operation === 'pause') pending = f.app.setStatus('paused');
      else if (operation === 'end') pending = f.app.endGoal();
      else pending = f.app.save();
      await settled();
      if (operation === 'retry') assert.equal(doc.activeElement, close);
      if (moved) doc.activeElement = operation === 'readback' ? close : other;
      else if (operation === 'save') doc.activeElement = { matches: selector => selector === ':disabled' };
      else if (operation !== 'retry') doc.activeElement = doc.body;
      const selected = doc.activeElement;
      if (operation === 'readback') response.resolve({ goal: null });
      else response.reject(new Error('请求失败'));
      f.app.feedback.value = feedback;
      await pending;
      await settled();
      assert.equal(doc.activeElement, moved ? selected : feedback, operation);
      assert.equal(feedback.focus.mock.callCount(), moved ? 0 : 1, operation);
      assert.equal(f.app.busy.value, '');
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), operation === 'readback'
        ? ['GET', 'PATCH', 'GET'] : ['GET', operation === 'end' ? 'DELETE' : operation === 'retry' ? 'GET' : 'PATCH']);
      assert.deepEqual(f.events, []);
    }
  });

  test(container + '重读或重连成功后只在桌面接管临时焦点，保留用户另选的控件和预填正文', async t => {
    for (const threadId of ['chat', '']) for (const position of ['close', 'body', 'other']) {
      const retry = deferred();
      const f = fixture(t, async (_url, _options, count) => {
        if (count === 1) throw new Error('读取失败');
        return retry.promise;
      }, { anchor, threadId, initialObjective: '待设置目标' });
      await settled();
      const doc = { body: {}, activeElement: null };
      const close = focusControl(doc);
      f.app.closeButton.value = close;
      const error = f.renderPanel().children.flatMap(panelElements).at(-1);
      const reading = error.children.at(-1).props.onClick();
      assert.equal(doc.activeElement, close);
      if (position === 'body') doc.activeElement = doc.body;
      if (position === 'other') doc.activeElement = { matches: () => false };
      const selected = doc.activeElement;
      retry.resolve(threadId ? { goal: null, completedGoal: null } : { ready: true });
      await reading;
      const field = mountObjective(f, doc);
      assert.equal(f.app.objective.value, '待设置目标');
      await vue.nextTick();
      assert.equal(doc.activeElement, anchor && position !== 'other' ? field : selected, position);
      if (doc.activeElement === field) checkObjectiveEnter(f);
      const url = threadId ? '/api/threads/chat/goal' : '/api/goal-service';
      assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.url]), [['GET', url], ['GET', url]]);
      assert.deepEqual(f.events, []);
    }
  });

  test(container + '重读或重连期间主动关闭会中止请求且只触发一次关闭', async t => {
    for (const threadId of ['chat', '']) {
      const retry = deferred();
      let f;
      f = fixture(t, async (_url, _options, count) => {
        if (count === 1) throw new Error('读取失败');
        return retry.promise;
      }, { anchor, threadId }, { close: () => { f.props.open = false; } });
      await settled();
      const error = f.renderPanel().children.flatMap(panelElements).at(-1);
      const reading = error.children.at(-1).props.onClick();
      const header = f.renderPanel().children.find(node => node.type === 'header');
      header.children.at(-1).props.onClick();
      await settled();
      assert.equal(f.calls[1].signal.aborted, true);
      assert.deepEqual(f.events, [['close']]);
      retry.resolve(threadId ? { goal: null, completedGoal: null } : { ready: true });
      await reading;
      assert.equal(f.calls.length, 2);
      assert.deepEqual(f.events, [['close']]);
    }
  });

  test(container + '读取失败只允许显式重读，成功后暂停和结束仍由用户触发', async t => {
    for (const operation of ['pause', 'end']) {
      const retry = deferred();
      const f = fixture(t, async (_url, options, count) => {
        if (count === 1) throw new Error('读取失败');
        if (count === 2) return retry.promise;
        return { goal: options.method === 'DELETE' ? null : goal('paused') };
      }, { anchor, goal: goal() });
      await settled();
      const act = () => operation === 'pause' ? f.app.setStatus('paused') : f.app.endGoal();
      await act();
      assert.equal(f.calls.length, 1);
      const error = f.renderPanel().children.flatMap(panelElements).at(-1);
      assert.equal(error.props.class, 'goal-read-error');
      const retryButton = error.children.at(-1);
      assert.equal(retryButton.children.at(-1).children, '重新读取目标');
      const reading = retryWithHeldEnter(f, retryButton);
      await act();
      retry.resolve({ goal: goal() });
      await reading;
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'GET']);
      assert.deepEqual(f.events, []);
      await act();
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'GET', operation === 'pause' ? 'PATCH' : 'DELETE']);
    }
  });

  test(container + '清空后暂停或结束失败，提示紧邻开始入口，历史详情不打断键盘顺序', async t => {
    const history = goal('complete', { objective: '历史目标'.repeat(80) });
    for (const operation of ['pause', 'end']) for (const completed of [null, history]) {
      const pending = deferred();
      const message = operation === 'pause' ? '暂停失败' : '结束失败';
      const f = fixture(t, async (_url, options) => options.method
        ? pending.promise
        : { goal: goal('active'), completedGoal: null }, { anchor, goal: goal('active') });
      await settled();
      const focus = [];
      const action = operation === 'pause' ? f.app.setStatus('paused') : f.app.endGoal();
      await settled();
      f.app.feedback.value = { focus() { focus.push('操作错误'); } };
      await settled();
      focus.length = 0;
      f.props.goal = null;
      f.props.completedGoal = completed;
      await settled();
      pending.reject(new Error(message));
      await action;
      assert.deepEqual(f.app.shownGoal.value, completed);
      assert.equal(f.app.actionError.value, message);
      assert.equal(f.app.ready.value, true);
      assert.equal(f.app.busy.value, '');
      assert.deepEqual(focus, ['操作错误']);
      const elements = f.renderPanel().children.flatMap(panelElements);
      assert.equal(elements.some(node => node.props?.class === 'goal-overview'), !!completed);
      const error = elements.at(-2);
      const start = elements.at(-1);
      assert.equal(error.props.role, 'alert');
      assert.equal(error.children, message);
      assert.equal(start.children, '开始新目标');
      assert.equal(start.props.disabled, false);
      await start.props.onClick();
      assert.equal(f.app.formOpen.value, true);
      assert.equal(f.app.actionError.value, '');
      assert.equal(f.app.objective.value, '');
      assert.equal(f.calls.length, 2);
      assert.deepEqual(f.events, []);
    }
  });

  test(container + '重开读到当前目标已清空或完成记录有进展时只同步摘要', async t => {
    const history = goal('complete', { objective: '上次完成的目标' });
    for (const current of [goal(), null]) {
      const before = { goal: current, completedGoal: history };
      const after = { goal: null, completedGoal: current ? history : { ...history, tokensUsed: 1800 } };
      const f = fixture(t, (_url, _options, count) => count === 1 ? before : after, { anchor, ...before });
      await settled();
      Object.assign(f.props, { open: false, goal: undefined, completedGoal: undefined });
      await settled();
      Object.assign(f.props, { open: true, ...before });
      await settled();
      assert.deepEqual(f.app.shownGoal.value, after.completedGoal);
      assert.deepEqual(f.events, [['status-changed', { threadId: 'chat', ...after }]]);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'GET']);
    }
  });

  test(container + '重开读取期间收到新进度时不把过时的目标和完成记录写回摘要', async t => {
    const read = deferred();
    const paused = goal('paused');
    const f = fixture(t, (_url, _options, count) => count === 1 ? { goal: paused } : read.promise,
      { anchor, goal: paused, completedGoal: null });
    await settled();
    f.props.open = false;
    await settled();
    f.props.open = true;
    await settled();
    const latest = goal('active', { tokensUsed: 2300, updatedAt: 400 });
    f.props.goal = latest;
    await settled();
    read.resolve({ goal: paused, completedGoal: goal('complete', { objective: '先前的目标' }) });
    await settled();
    assert.deepEqual(f.app.shownGoal.value, latest);
    assert.deepEqual(f.events, []);
    assert.equal(f.calls.length, 2);
  });

  test(container + '同值更新、仅完成记录变化和与回执相同的推送不增加读取', async t => {
    const current = goal();
    const history = goal('complete', { createdAt: 10, objective: '上次完成的目标' });
    const latest = { ...history, tokensUsed: 1800 };
    const paused = goal('paused');
    const pause = deferred();
    const resume = deferred();
    const f = fixture(t, (_url, options, count) => {
      if (!options.method) return { goal: current, completedGoal: history };
      if (count === 2) return pause.promise;
      return resume.promise;
    }, { anchor, goal: current, completedGoal: history });
    await settled();
    const pausing = f.app.setStatus('paused');
    f.props.goal = { ...current };
    f.props.completedGoal = latest;
    await settled();
    pause.resolve({ goal: paused, completedGoal: history });
    await pausing;
    assert.deepEqual(f.events, [['status-changed', { threadId: 'chat', goal: paused, completedGoal: latest }]]);
    f.props.goal = paused;
    await settled();
    const resuming = f.app.setStatus('active');
    f.props.goal = { ...current };
    await settled();
    resume.resolve({ goal: current, completedGoal: latest });
    await resuming;
    assert.deepEqual(f.app.goal.value, current);
    assert.deepEqual(f.app.completedGoal.value, latest);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'PATCH']);
  });

  test(container + '结束回执与进度冲突时只重读，确认已清空才关闭，核对期间的新目标优先', async t => {
    for (const replaced of [false, true]) {
      const write = deferred();
      const check = deferred();
      const latest = goal('active', { objective: '新目标', createdAt: 300 });
      const f = fixture(t, (_url, _options, count) => {
        if (count === 1) return { goal: goal() };
        return count === 2 ? write.promise : check.promise;
      }, { anchor, goal: goal() });
      await settled();
      const ending = f.app.endGoal();
      f.props.goal = goal('active', { tokensUsed: 1500 });
      await settled();
      write.resolve({ goal: null });
      await settled();
      assert.equal(f.app.loading.value, true);
      assert.deepEqual(f.events, []);
      await f.app.endGoal();
      if (replaced) f.props.goal = latest;
      await settled();
      check.resolve({ goal: null });
      await ending;
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'DELETE', 'GET']);
      const confirmed = replaced ? latest : null;
      assert.deepEqual(f.app.goal.value, confirmed);
      assert.deepEqual(f.events[0], ['status-changed', { threadId: 'chat', goal: confirmed, completedGoal: null }]);
      assert.deepEqual(f.events.slice(1), replaced ? [] : [['close']]);
    }
  });

  test(container + '继续后目标已清空，核对失败可手动重读，期间不能再写入', async t => {
    const write = deferred();
    const latest = goal('blocked');
    const f = fixture(t, (_url, _options, count) => {
      if (count === 1) return { goal: goal('paused') };
      if (count === 2) return write.promise;
      if (count === 3) throw new Error('核对读取失败');
      return { goal: latest };
    }, { anchor, goal: goal('paused') });
    await settled();
    const resuming = f.app.setStatus('active');
    f.props.goal = null;
    await settled();
    write.resolve({ goal: goal() });
    await resuming;
    const error = f.renderPanel().children.flatMap(panelElements).at(-1);
    assert.equal(error.props.class, 'goal-read-error');
    assert.equal(error.children[0].children, '核对读取失败');
    assert.equal(f.app.goal.value, null);
    assert.deepEqual(f.events, []);
    f.props.goal = goal();
    await settled();
    await f.app.endGoal();
    await error.children.at(-1).props.onClick();
    assert.equal(f.app.ready.value, true);
    assert.equal(f.app.loadError.value, '');
    assert.deepEqual(f.app.goal.value, latest);
    assert.deepEqual(f.events, [['status-changed', { threadId: 'chat', goal: latest, completedGoal: null }]]);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET']);
  });

  test(container + '关闭重开或切换聊天会中止结束核对，过时的结果和错误不影响新面板', async t => {
    for (const reopen of [false, true]) for (const failure of [false, true]) {
      const write = deferred();
      const check = deferred();
      const current = goal('paused', { threadId: reopen ? 'chat' : 'other', objective: '当前目标' });
      const f = fixture(t, (_url, _options, count) => {
        if (count === 1) return { goal: goal() };
        if (count === 2) return write.promise;
        if (count === 3) return check.promise;
        return { goal: current };
      }, { anchor, goal: goal() });
      await settled();
      const ending = f.app.endGoal();
      f.props.goal = goal('paused');
      await settled();
      write.resolve({ goal: null });
      await settled();
      const checkSignal = f.calls[2].signal;
      assert.equal(checkSignal.aborted, false);
      if (reopen) {
        f.props.open = false;
        await settled();
      }
      Object.assign(f.props, { open: true, threadId: current.threadId, goal: current });
      await settled();
      assert.equal(checkSignal.aborted, true);
      if (failure) check.reject(new Error('上次核对失败'));
      else check.resolve({ goal: null });
      await ending;
      assert.deepEqual(f.app.shownGoal.value, current);
      assert.equal(f.app.ready.value, true);
      assert.equal(f.app.loadError.value, '');
      assert.equal(f.app.actionError.value, '');
      assert.deepEqual(f.events, []);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'DELETE', 'GET', 'GET']);
    }
  });

  test(container + '暂停和继续成功替换按钮后回焦编辑入口，保留用户另选的正文', async t => {
    mockFocusDocument(t);
    const objective = focusControl(document);
    const dialog = anchor ? null : focusControl(document);
    const targets = [document.body, dialog ?? document.documentElement, objective];
    for (const status of ['active', 'paused']) for (const target of targets) {
      const response = deferred();
      const f = fixture(t, async (_url, options) => options.method ? response.promise : { goal: goal(status) }, { anchor });
      await settled();
      const original = { isConnected: true };
      const edit = focusControl(document, dialog);
      f.app.goalContent.value = { closest: () => null, contains: node => node === original || node === objective };
      f.app.editButton.value = edit;
      document.activeElement = original;
      const action = () => f.renderPanel().children.flatMap(panelElements).at(-1).children[0];
      const button = action();
      const pending = button.props.onClick();
      await vue.nextTick();
      assert.equal(action().props.disabled, true);
      document.activeElement = target;
      original.isConnected = false;
      const nextStatus = status === 'active' ? 'paused' : 'active';
      response.resolve({ goal: goal(nextStatus) });
      await pending;
      await vue.nextTick();
      assert.notEqual(action().key, button.key);
      assert.equal(action().props.disabled, false);
      assert.equal(document.activeElement, target === objective ? objective : edit);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH']);
      assert.deepEqual(JSON.parse(f.calls[1].body), { status: nextStatus });
    }
  });

  test(container + '继续失败后提示紧邻操作，手动重试期间按钮禁用且不重复提交', async t => {
    const retry = deferred();
    const f = fixture(t, async (_url, options, count) => {
      if (!options.method) return { goal: goal('paused') };
      if (count === 2) throw new Error('继续失败');
      return retry.promise;
    }, { anchor });
    await settled();
    const elements = () => f.renderPanel().children.flatMap(panelElements);
    await elements().at(-1).children[0].props.onClick();
    const failed = elements();
    assert.equal(failed.at(-2).props.role, 'alert');
    assert.equal(failed.at(-2).children, '继续失败');
    const actions = failed.at(-1);
    assert.equal(actions.props.class, 'goal-actions');
    const resume = actions.children[0];
    assert.equal(resume.props.disabled, false);
    assert.equal(f.app.goal.value.status, 'paused');
    assert.deepEqual(f.events, []);
    const recovering = resume.props.onClick();
    const duplicate = resume.props.onClick();
    const pending = elements();
    assert.ok(!pending.some(node => node.props?.role === 'alert'));
    assert.ok(pending.at(-1).children.every(button => button.props.disabled));
    assert.equal(f.calls.length, 3);
    retry.resolve({ goal: goal('active') });
    await Promise.all([recovering, duplicate]);
    assert.deepEqual(f.calls.slice(1).map(call => [call.method, JSON.parse(call.body)]), [
      ['PATCH', { status: 'active' }], ['PATCH', { status: 'active' }],
    ]);
    assert.equal(f.app.goal.value.status, 'active');
    assert.equal(f.app.busy.value, '');
    assert.equal(elements().at(-1).children[0].props.disabled, false);
    assert.deepEqual(f.events.map(event => event[0]), ['status-changed']);
  });

  test(container + '结束失败保留原目标，手动重试只发一次 DELETE，成功后保留完成记录并关闭', async t => {
    const current = goal('active');
    const completedGoal = goal('complete', { objective: '之前完成的目标', createdAt: 10, updatedAt: 50 });
    const retry = deferred();
    const f = fixture(t, (_url, options, count) => {
      if (!options.method) return { goal: current, completedGoal };
      if (count === 2) throw new Error('结束失败');
      return retry.promise;
    }, { anchor });
    await settled();
    const actions = () => f.renderPanel().children.flatMap(panelElements).at(-1).children;
    await actions().at(-1).props.onClick();
    assert.equal(f.app.actionError.value, '结束失败');
    assert.deepEqual(f.app.shownGoal.value, current);
    assert.deepEqual(f.events, []);
    const end = actions().at(-1);
    assert.equal(end.props.disabled, false);
    const retrying = end.props.onClick();
    const duplicate = end.props.onClick();
    assert.ok(actions().every(button => button.props.disabled));
    assert.equal(f.app.actionError.value, '');
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.events, []);
    retry.resolve({ goal: null, completedGoal });
    await Promise.all([retrying, duplicate]);
    assert.deepEqual(f.calls.slice(1).map(call => [call.method, call.body]), [['DELETE', undefined], ['DELETE', undefined]]);
    assert.deepEqual(f.app.shownGoal.value, completedGoal);
    assert.deepEqual(f.events, [['status-changed', { threadId: 'chat', goal: null, completedGoal }], ['close']]);
  });

  test(container + '编辑长目标时仅随焦点和尺寸变化滚动，切聊天复用观察器并跟随新输入框', async t => {
    mockFocusDocument(t);
    const f = fixture(t, url => ({ goal: goal('active', { threadId: url.includes('/other/') ? 'other' : 'chat' }) }), { anchor });
    const sheet = {};
    const content = vue.markRaw({
      closest() { return anchor ? this : sheet; },
      contains(element) { return element === f.app.objectiveInput.value; },
    });
    // 同一容器重复注册会覆盖映射，单看观察器数量无法发现。
    const observe = t.mock.method(f.observers, 'set');
    f.app.goalContent.value = content;
    await settled();
    const resize = () => f.observers.get(anchor ? content : sheet)();
    const edit = async () => {
      const editing = f.app.edit();
      const field = mountObjective(f, document);
      t.mock.method(field, 'focus');
      field.scrollIntoView = t.mock.fn(options => assert.equal(options.block, 'nearest'));
      await editing;
      await vue.nextTick();
      assert.equal(document.activeElement, field);
      f.renderPanel().props.onFocusin();
      assert.equal(field.scrollIntoView.mock.callCount(), 1);
      return field;
    };

    const field = await edit();
    const form = f.renderPanel().children.flatMap(panelElements).at(-1);
    const update = form.children.find(node => node.type === 'textarea').props['onUpdate:modelValue'];
    const draft = '目标长正文\n'.repeat(80);
    for (const value of [draft, draft + '末行']) {
      update(value);
      await vue.nextTick();
      assert.equal(f.app.objective.value, value);
      assert.equal(field.scrollIntoView.mock.callCount(), 1);
    }
    for (const count of [2, 3]) {
      resize();
      assert.equal(field.scrollIntoView.mock.callCount(), count);
    }
    assert.equal(f.app.objective.value, draft + '末行');
    assert.equal(document.activeElement, field);
    assert.equal(field.focus.mock.callCount(), 1);

    f.props.threadId = 'other';
    f.app.objectiveInput.value = undefined;
    document.activeElement = document.body;
    await settled();
    resize();
    assert.equal(field.scrollIntoView.mock.callCount(), 3);
    const nextField = await edit();
    resize();
    assert.equal(nextField.scrollIntoView.mock.callCount(), 2);
    assert.equal(field.scrollIntoView.mock.callCount(), 3);
    assert.equal(observe.mock.callCount(), 1);
    f.props.open = false;
    await settled();
    assert.equal(f.observers.size, 0);
  });

  test(container + '键盘或窗口缩放后滚动当前焦点，移出或关闭后不干预', async t => {
    const completedGoal = goal('complete', { objective: '已完成的长目标\n'.repeat(80) });
    const f = fixture(t, async () => ({ goal: null, completedGoal }), { anchor });
    await settled();
    mockFocusDocument(t);
    const scrolls = [];
    const error = vue.markRaw({ focus() {}, scrollIntoView(options) { scrolls.push(['错误', options.block]); } });
    const start = { scrollIntoView(options) { scrolls.push(['开始', options.block]); } };
    const input = { scrollIntoView(options) { scrolls.push(['输入', options.block]); } };
    const objective = { scrollIntoView(options) { scrolls.push(['正文', options.block]); } };
    const sheet = {};
    const content = vue.markRaw({
      closest(selector) {
        assert.equal(selector, '.settings-modal');
        return anchor ? this : sheet;
      },
      contains(element) { return [error, start, input, objective].includes(element); },
    });
    f.app.goalContent.value = content;
    f.app.feedback.value = error;
    f.app.actionError.value = '未能结束目标'.repeat(80);
    await settled();
    const resize = f.observers.get(anchor ? content : sheet);
    document.activeElement = error;
    f.renderPanel().props.onFocusin();
    resize();
    document.activeElement = start;
    resize();
    document.activeElement = input;
    resize();
    document.activeElement = { scrollIntoView() { assert.fail('不应滚动面板外的控件'); } };
    resize();
    assert.deepEqual(scrolls, [['错误', 'start'], ['错误', 'start'], ['开始', 'nearest'], ['输入', 'nearest']]);
    f.props.open = false;
    await settled();
    assert.equal(f.observers.size, 0);

    // 手机快速重开时面板可保留原节点，桌面浮层关闭后重新挂载。
    f.app.feedback.value = undefined;
    if (anchor) f.app.goalContent.value = undefined;
    f.props.open = true;
    await settled();
    if (anchor) {
      assert.equal(f.observers.size, 0);
      f.app.goalContent.value = vue.markRaw({ ...content });
      await settled();
    }
    assert.equal(f.observers.size, 1);
    assert.equal(f.app.actionError.value, '');
    const overview = f.renderPanel().children.flatMap(panelElements).find(node => node.props?.class === 'goal-overview');
    const body = overview.children.find(node => node.props?.class === 'goal-objective');
    assert.equal(body.children, completedGoal.objective);
    assert.equal(body.props.tabindex, '0');
    document.activeElement = objective;
    const resizeAfterOpen = f.observers.get(anchor ? f.app.goalContent.value : sheet);
    resizeAfterOpen();
    assert.deepEqual(scrolls.at(-1), ['正文', 'nearest']);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.events, []);
  });
}

test('新对话只检查目标服务并调用创建回调，线程编号变化不重置草稿或重复提交', async t => {
  const pending = deferred(), submitted = [];
  const f = fixture(t, async () => ({ ready: true }), { threadId: '', createGoal: async (input, onCreated) => { submitted.push(input); onCreated('created-chat'); await pending.promise; } });
  await settled();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/goal-service']);
  f.app.objective.value = '新目标\n保留项目默认模型';
  const saving = f.app.save();
  f.props.threadId = 'created-chat';
  f.props.goal = goal('active', { threadId: 'created-chat' });
  await settled();
  assert.equal(f.app.objective.value, '新目标\n保留项目默认模型');
  assert.equal(f.app.busy.value, 'saving');
  assert.equal(f.calls.length, 1);
  await f.app.save();
  assert.equal(submitted.length, 1);
  pending.resolve();
  await saving;
  assert.deepEqual(submitted, [{ objective: '新目标\n保留项目默认模型' }]);
  assert.deepEqual(f.events, [['close']]);
});

test('新建目标中已创建聊天但后续失败时保留表单，重新读取后在该聊天重试', async t => {
  const pending = deferred();
  let creates = 0;
  const f = fixture(t, async (url, options) => url === '/api/goal-service' ? { ready: true }
    : { goal: options.method ? goal('active', {threadId:'created-chat', ...JSON.parse(options.body)}) : null, completedGoal: null },
    { threadId: '', draftKey: 'new:project', createGoal: async (_input, onCreated) => { creates++; onCreated('created-chat'); await pending.promise; } });
  await settled();
  f.app.objective.value = '不应创建第二条聊天';
  f.app.tokenBudget.value = 123456789;
  const saving = f.app.save();
  f.props.threadId = 'created-chat';
  f.props.draftKey = 'created-chat';
  await settled();
  pending.reject(new Error('绑定目标失败'));
  await saving;
  assert.equal(f.app.objective.value, '不应创建第二条聊天');
  assert.equal(f.app.tokenBudget.value, 123456789);
  assert.equal(f.app.ready.value, true);
  assert.match(f.app.actionError.value, /绑定目标失败/);
  await f.app.save();
  assert.equal(creates, 1);
  assert.equal(f.calls.at(-1).url, '/api/threads/created-chat/goal');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '不应创建第二条聊天', tokenBudget: 123456789, status: 'active' });
});

test('设置失败且回读中断时禁止重发，重新读到空目标后可用原稿重试', async t => {
  const f = fixture(t, async (_url, options, count) => {
    if (count === 2) throw new Error('设置失败');
    if (count === 3) throw new Error('回读中断');
    return { goal: options.method ? goal('active', JSON.parse(options.body)) : null };
  });
  await settled();
  f.app.objective.value = '保留此次输入';
  f.app.tokenBudget.value = 7200;
  await f.app.save();
  assert.equal(f.app.loadError.value, '回读中断');
  await f.app.save();
  assert.equal(f.calls.length, 3);
  await f.app.load(true);
  assert.equal(f.app.actionError.value, '设置失败');
  assert.equal(f.app.canSave.value, true);
  await f.app.save();
  assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET', 'PATCH']);
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '保留此次输入', tokenBudget: 7200, status: 'active' });
  assert.deepEqual(f.events.map(([name]) => name), ['changed', 'close']);
});

test('修改创建草稿后写入和自动核对失败，手动读到旧目标时保留本次输入', async t => {
  const pendingGoal = { objective: '创建时的目标', tokenBudget: 5000 };
  const previous = goal('active', pendingGoal);
  for (const anchor of [undefined, {}]) {
    const read = deferred();
    const f = fixture(t, async (_url, options, count) => {
      if (count === 1) return { goal: null };
      if (count === 2) throw new Error('写入未确认');
      if (count === 3) throw new Error('自动核对失败');
      if (options.method) return { goal: goal('active', JSON.parse(options.body)) };
      return read.promise;
    }, { pendingGoal, anchor });
    await settled();
    f.app.objective.value = '  修改后的目标  ';
    f.app.tokenBudget.value = '7200';
    await f.app.save();
    assert.equal(f.app.loadError.value, '自动核对失败');
    const checking = f.app.load(true);
    if (anchor) f.props.goal = goal('complete', pendingGoal);
    await settled();
    read.resolve({ goal: previous });
    await checking;
    assert.equal(f.app.formOpen.value, true);
    assert.equal(f.app.objective.value, '  修改后的目标  ');
    assert.equal(f.app.tokenBudget.value, '7200');
    assert.equal(f.app.actionError.value, '写入未确认');
    assert.equal(f.app.canSave.value, true);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET']);

    await f.app.save();
    const saved = JSON.parse(f.calls.at(-1).body);
    assert.equal(saved.objective, '修改后的目标');
    assert.equal(saved.tokenBudget, 7200);
    assert.deepEqual(f.events.map(([name]) => name), ['changed', 'close']);
    assert.equal(f.events[0][1].goal.objective, '修改后的目标');
  }
});

test('只清空预算时，写入回执和自动核对均返回原预算不能确认保存', async t => {
  const pendingGoal = { objective: '相同正文', tokenBudget: 5000 };
  const f = fixture(t, async (_url, _options, count) => ({
    goal: count === 1 ? null : goal('active', pendingGoal),
  }), { pendingGoal });
  await settled();
  f.app.tokenBudget.value = '';
  await f.app.save();
  assert.equal(f.app.formOpen.value, true);
  assert.equal(f.app.tokenBudget.value, '');
  assert.match(f.app.actionError.value, /尚未确认/);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET']);
});

test('手动核对可由读取结果或读取期间的新推送确认修改后的目标，无需再次写入', async t => {
  const pendingGoal = { objective: '原目标', tokenBudget: 5000 };
  const confirmed = goal('active', { objective: '修改后的目标', tokenBudget: 5000 });
  const previous = goal('active', pendingGoal);
  for (const editing of [false, true]) for (const pushed of [false, true]) {
    const read = deferred();
    const f = fixture(t, async (_url, options, count) => {
      if (count === 1) return { goal: editing ? previous : null };
      if (options.method) {
        if (editing) return { goal: previous };
        throw new Error('写入未确认');
      }
      if (count === 3) throw new Error('自动核对失败');
      return read.promise;
    }, editing ? {} : { pendingGoal });
    await settled();
    if (editing) await f.app.edit();
    f.app.objective.value = '  修改后的目标  ';
    await f.app.save();
    assert.equal(f.app.loadError.value, '自动核对失败');
    assert.equal(f.app.objective.value, '  修改后的目标  ');
    const error = f.renderPanel().children.flatMap(panelElements).at(-1);
    assert.equal(error.props.class, 'goal-read-error');
    const doc = { activeElement: null, body: {} };
    const close = focusControl(doc);
    f.app.closeButton.value = close;
    const checking = error.children.at(-1).props.onClick();
    assert.equal(doc.activeElement, close);
    if (pushed) f.props.goal = confirmed;
    await settled();
    assert.equal(f.app.canSave.value, false);
    f.app.editButton.value = focusControl(doc);
    read.resolve({ goal: pushed ? previous : confirmed });
    await checking;
    assert.equal(doc.activeElement, close);
    assert.equal(f.app.formOpen.value, false);
    assert.equal(f.app.actionError.value, '');
    assert.deepEqual(f.events, [['changed', { threadId: 'chat', goal: confirmed, completedGoal: null }]]);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'GET']);
  }
});

test('新建目标时切换到其他聊天或关闭后，旧回执不能关闭新面板', async t => {
  for (const leave of ['switch', 'close']) {
    const pending = deferred();
    const f = fixture(t, async url => url === '/api/goal-service' ? { ready: true } : { goal: goal() },
      { threadId: '', createGoal: async (_input, onCreated) => { onCreated('created-chat'); await pending.promise; } });
    await settled();
    f.app.objective.value = '原目标';
    const saving = f.app.save();
    if (leave === 'switch') f.props.threadId = 'other-chat';
    else f.props.open = false;
    await settled();
    pending.resolve();
    await saving;
    assert.deepEqual(f.events, []);
    if (leave === 'switch') assert.equal(f.app.goal.value.objective, '完成手机目标');
  }
});

test('目标服务未就绪时新建目标不会调用创建回调', async t => {
  let creates = 0;
  const f = fixture(t, async () => ({ ready: false }), { threadId: '', createGoal: async () => { creates++; } });
  await settled();
  f.app.formOpen.value = true;
  f.app.objective.value = '目标';
  await f.app.save();
  assert.equal(f.app.ready.value, false);
  assert.equal(creates, 0);
  assert.match(f.app.loadError.value, /尚未就绪/);
});

test('新聊天重连目标服务只恢复项目目标草稿，手动提交才创建聊天', async t => {
  const pendingGoal = { objective: '项目目标草稿', tokenBudget: 7200 };
  const service = deferred();
  const submitted = [];
  const f = fixture(t, (_url, _options, count) => {
    if (count === 1) throw new Error('连接目标服务失败');
    return service.promise;
  }, { threadId: '', pendingGoal, initialObjective: '普通草稿', createGoal: async input => { submitted.push(input); } });
  await settled();
  const last = () => f.renderPanel().children.flatMap(panelElements).at(-1);
  const retry = last().children.at(-1);
  assert.equal(retry.children.at(-1).children, '重新连接目标服务');
  const reading = retryWithHeldEnter(f, retry);
  assert.equal(last().children, '正在连接目标服务…');
  await f.app.save();
  service.resolve({ ready: true });
  await reading;
  assert.deepEqual(submitted, []);
  assert.deepEqual(f.events, []);
  assert.equal(f.app.objective.value, pendingGoal.objective);
  assert.equal(f.app.tokenBudget.value, '7200');
  assert.equal(f.app.canSave.value, true);
  await last().props.onSubmit({ preventDefault() {} });
  assert.deepEqual(submitted, [pendingGoal]);
  assert.deepEqual(f.events, [['close']]);
  assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.url]), [
    ['GET', '/api/goal-service'], ['GET', '/api/goal-service'],
  ]);
});

test('新聊天重连目标服务时切到已有聊天，迟到的成功或失败不打断当前目标或触发创建', async t => {
  for (const anchor of [undefined, {}]) for (const failed of [false, true]) {
    const service = deferred();
    const createGoal = t.mock.fn();
    const current = goal('paused');
    const f = fixture(t, (_url, _options, count) => {
      if (count === 1) throw new Error('目标服务连接失败');
      if (count === 2) return service.promise;
      return { goal: current };
    }, { anchor, threadId: '', pendingGoal: { objective: '项目目标草稿' }, createGoal });
    await settled();
    const doc = { body: {}, activeElement: null };
    const close = focusControl(doc);
    f.app.closeButton.value = close;
    const retry = f.renderPanel().children.flatMap(panelElements).at(-1).children.at(-1);
    const reading = retry.props.onClick();
    assert.equal(doc.activeElement, close);
    f.props.threadId = 'chat';
    f.props.pendingGoal = undefined;
    await settled();
    assert.equal(f.calls[1].signal.aborted, true);
    const editing = f.app.edit();
    const field = mountObjective(f, doc);
    await editing;
    await vue.nextTick();
    assert.equal(doc.activeElement, field);

    if (failed) service.reject(new Error('原目标服务重连失败'));
    else service.resolve({ ready: true });
    await reading;
    assert.deepEqual(f.app.shownGoal.value, current);
    assert.equal(f.app.objective.value, current.objective);
    assert.equal(f.app.tokenBudget.value, String(current.tokenBudget));
    assert.equal(f.app.canSave.value, true);
    assert.equal(f.app.loadError.value, '');
    assert.equal(doc.activeElement, field);
    assert.equal(createGoal.mock.callCount(), 0);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.url]), [
      ['GET', '/api/goal-service'], ['GET', '/api/goal-service'], ['GET', '/api/threads/chat/goal'],
    ]);
  }
});

test('新聊天创建回执未返回时切到另一项目，目标服务和表单跟随新草稿且旧回执不关闭面板', async t => {
  const receipt = deferred();
  const createGoal = t.mock.fn(() => receipt.promise);
  const f = fixture(t, () => ({ ready: true }), {
    threadId: '', draftKey: 'new:project', initialObjective: '项目 A 草稿', createGoal,
  });
  await settled();
  f.app.objective.value = '项目 A 目标';
  f.app.tokenBudget.value = '7000';
  const saving = f.app.save();
  await settled();
  assert.equal(createGoal.mock.callCount(), 1);
  assert.equal(f.calls[0].signal.aborted, false);

  Object.assign(f.props, { draftKey: 'new:other', initialObjective: '项目 B 草稿', pendingGoal: undefined });
  await settled();
  assert.equal(f.calls[0].signal.aborted, true);
  assert.deepEqual(f.calls.map(call => [call.method || 'GET', call.url]), [
    ['GET', '/api/goal-service'], ['GET', '/api/goal-service'],
  ]);
  assert.equal(f.app.objective.value, '项目 B 草稿');
  assert.equal(f.app.tokenBudget.value, '');
  assert.equal(f.app.actionError.value, '');
  assert.equal(f.app.canSave.value, true);

  receipt.resolve({ threadId: 'created', firstTurnAccepted: false });
  await saving;
  assert.deepEqual(f.events, []);
  assert.equal(f.app.objective.value, '项目 B 草稿');
  assert.equal(f.app.tokenBudget.value, '');
});

test('回到已创建聊天先读目标，已生效的目标直接展示，首轮待确认时保留草稿', async t => {
  const input = { objective: '原项目目标', tokenBudget: 8000 };
  const createGoal = t.mock.fn();
  const f = fixture(t, (_url, options) => ({ goal: options.method ? goal('active', JSON.parse(options.body)) : null }),
    { pendingGoal: input, waitingForTurn: true, createGoal });
  await settled();
  assert.equal(f.app.objective.value, input.objective);
  assert.equal(f.app.tokenBudget.value, '8000');
  const form = () => f.renderPanel().children.flatMap(panelElements).at(-1);
  f.app.objective.value = '等待期间修改的目标';
  f.app.tokenBudget.value = '9200';
  assert.equal(form().children.at(-1).children[0].props.disabled, true);
  await form().props.onSubmit({ preventDefault() {} });
  assert.equal(f.calls.length, 1);
  f.props.waitingForTurn = false;
  await settled();
  assert.equal(form().children.at(-1).children[0].props.disabled, false);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.events, []);
  await form().props.onSubmit({ preventDefault() {} });
  assert.equal(createGoal.mock.callCount(), 0);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, '/api/threads/chat/goal');
  assert.equal(f.calls[1].method, 'PATCH');
  assert.deepEqual(JSON.parse(f.calls[1].body), { objective: '等待期间修改的目标', tokenBudget: 9200, status: 'active' });
  assert.deepEqual(f.events.map(([name]) => name), ['changed', 'close']);

  const confirmed = goal('paused', input);
  const recovered = fixture(t, async () => ({ goal: confirmed }), { pendingGoal: input });
  await settled();
  assert.equal(recovered.app.formOpen.value, false);
  assert.equal(recovered.app.shownGoal.value.status, 'paused');
  assert.equal(recovered.events[0][0], 'changed');
  assert.equal(recovered.calls.length, 1);
  assert.equal(recovered.calls[0].method, undefined);
});

test('首轮确认后设置失败，自动读回原目标时保留修改稿，再编辑只更新该聊天', async t => {
  const pendingGoal = { objective: '创建时的目标', tokenBudget: 8000 };
  const original = goal('paused', pendingGoal);
  for (const anchor of [undefined, {}]) {
    const createGoal = t.mock.fn();
    const readback = deferred();
    const f = fixture(t, (_url, options, count) => {
      if (count === 1) return { goal: null };
      if (count === 2) throw new Error('设置目标失败');
      if (count === 3) return readback.promise;
      return { goal: { ...original, ...JSON.parse(options.body) } };
    }, { anchor, pendingGoal, waitingForTurn: true, createGoal });
    await settled();
    f.app.objective.value = '  修改后的目标  ';
    f.app.tokenBudget.value = '9200';
    f.props.waitingForTurn = false;
    await settled();
    const saving = f.app.save();
    await settled();
    assert.equal(f.app.loading.value, true);
    assert.equal(f.app.canSave.value, false);
    await f.app.save();
    assert.deepEqual(JSON.parse(f.calls[1].body), { objective: '修改后的目标', tokenBudget: 9200, status: 'active' });
    readback.resolve({ goal: original });
    await saving;
    assert.equal(f.app.actionError.value, '设置目标失败');
    assert.equal(f.app.objective.value, '  修改后的目标  ');
    assert.equal(f.app.tokenBudget.value, '9200');
    assert.equal(f.app.canSave.value, true);
    assert.deepEqual(f.events, []);

    f.app.objective.value = '再次修改';
    f.app.tokenBudget.value = '';
    await f.app.save();
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET', 'PATCH']);
    assert.ok(f.calls.every(call => call.url === '/api/threads/chat/goal'));
    assert.deepEqual(JSON.parse(f.calls[3].body), { objective: '再次修改', tokenBudget: null });
    assert.equal(createGoal.mock.callCount(), 0);
    assert.deepEqual(f.events.map(([name]) => name), ['changed', 'close']);
    assert.equal(f.events[0][1].goal.status, 'paused');
  }
});

test('无当前目标时从普通草稿预填，输入后父级草稿变化不覆盖编辑', async t => {
  const f = fixture(t, async () => ({ goal: null, completedGoal: null }), { initialObjective: '普通消息中的任务' });
  await settled();
  assert.equal(f.app.objective.value, '普通消息中的任务');
  f.app.objective.value = '用户正在修改的目标';
  f.props.initialObjective = '父级草稿变化';
  await settled();
  assert.equal(f.app.objective.value, '用户正在修改的目标');
  f.props.open = false;
  f.props.initialObjective = undefined;
  await settled();
  f.props.open = true;
  f.props.initialObjective = '关闭后更新的普通消息\n保留第二行';
  await settled();
  assert.equal(f.app.formOpen.value, true);
  assert.equal(f.app.objective.value, '关闭后更新的普通消息\n保留第二行');
});

test('桌面状态实时更新操作能力，保持正在编辑的内容，完成记录不可暂停或继续', async t => {
  const f = fixture(t, async () => ({ goal: goal(), completedGoal: null }));
  await settled();
  await f.app.edit();
  f.app.objective.value = '正在编辑的新内容';
  for (const status of ['paused', 'blocked', 'usageLimited']) {
    f.props.goal = goal(status);
    await settled();
    assert.equal(f.app.goal.value.status, status);
    assert.equal(f.app.canResume.value, true);
    assert.equal(f.app.objective.value, '正在编辑的新内容');
  }
  f.props.goal = goal('budgetLimited', { tokensUsed: 5000 });
  await settled();
  assert.equal(f.app.canResume.value, false);
  await f.app.setStatus('active');
  f.props.goal = goal('complete');
  await settled();
  assert.equal(f.app.formOpen.value, false);
  await f.app.setStatus('paused');
  await f.app.setStatus('active');
  await f.app.endGoal();
  assert.equal(f.calls.length, 1);
});

test('预算耗尽时不可继续，提高或取消预算后仍由用户显式恢复', async t => {
  const f = fixture(t, async (_url, options) => ({ goal: goal(options.method ? 'active' : 'budgetLimited',
    { tokensUsed: 12, tokenBudget: 1 }), completedGoal: null }));
  await settled();
  const details = () => {
    const elements = f.renderPanel().children.flatMap(panelElements);
    const overview = elements.find(node => node.props?.class === 'goal-overview');
    const metrics = elements.find(node => node.props?.class === 'goal-metrics');
    assert.equal(overview.children[0].children, '因预算暂停');
    assert.equal(metrics.children[0].children[1].children, '12');
    return {
      meter: overview.children.find(node => node.type === 'meter')?.props,
      hint: elements.find(node => node.props?.class === 'goal-description').children,
    };
  };
  const exceeded = details();
  assert.equal(exceeded.meter.value, 1);
  assert.equal(exceeded.meter.max, 1);
  assert.equal(exceeded.meter['aria-label'], '已用 12 / 1 Token');
  assert.equal(exceeded.hint, '预算已用完，调整预算后再继续。');
  assert.equal(f.app.canResume.value, false);
  f.props.goal = goal('budgetLimited', { tokensUsed: 12, tokenBudget: 12 });
  await settled();
  assert.equal(details().meter['aria-label'], '已用 12 / 12 Token');
  await f.app.setStatus('active');
  assert.equal(f.calls.length, 1);
  f.props.goal = goal('budgetLimited', { tokensUsed: 12, tokenBudget: 1000 });
  await settled();
  const raised = details();
  assert.equal(raised.meter.value, 12);
  assert.equal(raised.meter.max, 1000);
  assert.equal(raised.hint, '预算已调整，可以继续目标。');
  assert.equal(f.app.canResume.value, true);
  assert.equal(f.calls.length, 1);
  await f.app.setStatus('active');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { status: 'active' });
  f.props.goal = goal('budgetLimited', { tokensUsed: 12, tokenBudget: null });
  await settled();
  assert.deepEqual(details(), { meter: undefined, hint: raised.hint });
  assert.equal(f.app.canResume.value, true);
  assert.equal(f.calls.length, 2);
  await f.app.setStatus('active');
  assert.equal(f.calls.length, 3);
});

test('关闭时不跟随聊天切换或遍历目标进度，重开后跟随当前聊天', async t => {
  let reads = 0;
  const selectedId = vue.ref('previous');
  const readThreadId = t.mock.fn(() => selectedId.value);
  const f = fixture(t, async () => ({ goal: goal('active', { threadId: selectedId.value }) }),
    { threadId: vue.computed(readThreadId) });
  await settled();
  f.props.open = false;
  await settled();
  readThreadId.mock.resetCalls();
  selectedId.value = 'chat';
  f.props.goal = { ...goal(), get tokensUsed() { reads++; return 3200; } };
  await settled();
  assert.equal(readThreadId.mock.callCount(), 0);
  assert.equal(reads, 0);
  assert.equal(f.calls.length, 1);
  f.props.open = true;
  await settled();
  assert.deepEqual(f.calls.map(call => call.url), ['/api/threads/previous/goal', '/api/threads/chat/goal']);
  assert.deepEqual(f.events, []);
  f.props.goal = goal('paused', { tokensUsed: 4200 });
  await settled();
  assert.equal(f.app.shownGoal.value.tokensUsed, 4200);
  assert.equal(f.app.canResume.value, true);
  await f.app.edit();
  f.props.goal.status = 'complete';
  await settled();
  assert.equal(f.app.formOpen.value, false);
});

test('改名时同值推送不覆盖完成记录，重开后详情采用读取期间推送的最新用量', async t => {
  for (const anchor of [undefined, {}]) {
    const read = deferred();
    const reopenRead = deferred();
    const previous = goal('complete', { objective: '上次完成的目标' });
    const completed = goal('complete', { updatedAt: 300 });
    const f = fixture(t, (_url, _options, count) => count === 1 ? read.promise : reopenRead.promise,
      { anchor, goal: goal(), completedGoal: previous });
    f.props.goal = goal();
    f.props.completedGoal = { ...previous };
    await settled();
    read.resolve({ goal: null, completedGoal: completed });
    await settled();
    assert.deepEqual(f.app.shownGoal.value, completed);
    f.props.goal = goal();
    f.props.completedGoal = { ...previous };
    await settled();
    assert.deepEqual(f.app.shownGoal.value, completed);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.events, []);

    Object.assign(f.props, { open: false, goal: undefined, completedGoal: undefined });
    await settled();
    const onReopen = goal('complete', { objective: '关闭期间完成的目标', createdAt: 400, updatedAt: 500 });
    Object.assign(f.props, { open: true, goal: null, completedGoal: onReopen });
    await settled();
    assert.equal(f.app.loading.value, true);
    assert.deepEqual(f.app.shownGoal.value, onReopen);

    const latest = { ...onReopen, tokensUsed: 1800, updatedAt: 600 };
    f.props.completedGoal = latest;
    await settled();
    reopenRead.resolve({ goal: null, completedGoal: onReopen });
    await settled();
    const overview = f.renderPanel().children.flatMap(panelElements).find(node => node.props?.class === 'goal-overview');
    assert.equal(overview.children.find(node => node.type === 'meter').props.value, latest.tokensUsed);

    f.props.completedGoal = undefined;
    await settled();
    assert.deepEqual(f.app.shownGoal.value, latest);
    f.props.completedGoal = null;
    await settled();
    assert.equal(f.app.shownGoal.value, null);
    assert.deepEqual(f.events, []);
  }
});

test('仅更新使用时间或 Token 也同步进度，更新完成记录不回退当前目标', async t => {
  const f = fixture(t, async () => ({ goal: goal('paused') }), { goal: goal() });
  await settled();
  const format = t.mock.method(Number.prototype, 'toLocaleString');
  const render = count => {
    format.mock.resetCalls();
    const elements = f.renderPanel().children.flatMap(panelElements);
    assert.equal(format.mock.callCount(), count);
    return elements;
  };
  const checkDetails = (count, used, budget, seconds) => {
    const elements = render(count);
    const overview = elements.find(node => node.props?.class === 'goal-overview');
    const meter = overview.children.find(node => node.type === 'meter');
    const metrics = elements.find(node => node.props?.class === 'goal-metrics');
    assert.deepEqual(metrics.children.map(row => row.children[1].children), [used, budget, seconds + ' 秒']);
    assert.equal(meter?.props['aria-label'], budget === '未设置' ? undefined : `已用 ${used} / ${budget} Token`);
  };
  f.props.completedGoal = goal('complete');
  await settled();
  assert.equal(f.app.shownGoal.value.status, 'paused');
  checkDetails(3, '1,234', '5,000', 65);
  f.props.goal = goal('active', { timeUsedSeconds: 90 });
  await settled();
  assert.equal(f.app.shownGoal.value.timeUsedSeconds, 90);
  checkDetails(1, '1,234', '5,000', 90);
  f.props.goal.tokensUsed = 1500;
  await settled();
  assert.equal(f.app.shownGoal.value.tokensUsed, 1500);
  checkDetails(1, '1,500', '5,000', 90);
  f.props.goal.updatedAt++;
  await settled();
  checkDetails(0, '1,500', '5,000', 90);

  await f.app.edit();
  f.app.tokenBudget.value = 0;
  render(1);
  f.app.objective.value = '目标长正文\n'.repeat(80);
  render(0);
  f.props.goal.tokenBudget = 0;
  await settled();
  render(0);
  await f.app.cancelEdit();
  checkDetails(1, '1,500', '0', 90);
  f.props.goal.tokenBudget = null;
  await settled();
  checkDetails(0, '1,500', '未设置', 90);
  f.props.goal = null;
  await settled();
  assert.equal(f.app.shownGoal.value.status, 'complete');
  checkDetails(3, '1,234', '5,000', 65);
  assert.equal(f.app.canResume.value, false);
  assert.equal(f.calls.length, 1);
});

test('旧完成记录补齐进度时保留新目标和失败提示，另一条目标完成仍回到详情', async t => {
  const previous = goal('complete');
  for (const anchor of [undefined, {}]) for (const current of [null, previous]) {
    const f = fixture(t, async (_url, options) => {
      if (options.method) throw new Error('设置失败');
      return { goal: current, completedGoal: previous };
    }, { anchor, goal: current, completedGoal: previous });
    await settled();
    await f.app.edit(true);
    f.app.objective.value = '  下一目标  ';
    f.app.tokenBudget.value = '7200';
    await f.app.save();
    const progress = { ...previous, tokensUsed: 4321, timeUsedSeconds: 90, updatedAt: 300 };
    f.props.goal = progress;
    f.props.completedGoal = progress;
    await settled();
    assert.equal(f.app.formOpen.value, true);
    assert.equal(f.app.objective.value, '  下一目标  ');
    assert.equal(f.app.tokenBudget.value, '7200');
    assert.equal(f.app.actionError.value, '设置失败');
    assert.equal(f.app.canSave.value, true);
    await f.app.cancelEdit();
    assert.deepEqual(f.app.shownGoal.value, progress);
    assert.equal(f.app.actionError.value, '');
    await f.app.edit(true);
    f.props.goal = { ...progress, createdAt: 400, updatedAt: 500 };
    await settled();
    assert.equal(f.app.formOpen.value, false);
    assert.equal(f.app.shownGoal.value.createdAt, 400);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET']);
    assert.deepEqual(f.events, []);
  }
});

test('目标在其他端被清空且没有完成记录时可手动开始新目标，正在编辑的表单不被重置', async t => {
  for (const anchor of [undefined, {}]) {
    const f = fixture(t, async () => ({ goal: goal() }), { anchor, goal: goal(), initialObjective: '当前草稿' });
    await settled();
    assert.equal(f.app.showStartGoal.value, false);
    f.props.goal = null;
    await settled();
    assert.equal(f.app.shownGoal.value, null);
    assert.equal(f.app.showStartGoal.value, true);
    await f.app.edit(true);
    assert.equal(f.app.objective.value, '当前草稿');
    assert.equal(f.app.tokenBudget.value, '');
    f.app.objective.value = '继续编辑';
    f.props.goal = goal('paused');
    await settled();
    f.props.goal = null;
    await settled();
    assert.equal(f.app.showStartGoal.value, false);
    assert.equal(f.app.objective.value, '继续编辑');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.events, []);
  }
});

for (const anchor of [undefined, {}]) {
  const container = anchor ? '桌面浮层' : '手机和普通网页面板';
  test(container + '目标清空、完成或耗尽预算时只恢复已被移除的面板内焦点', async t => {
    for (const transition of ['clear', 'complete', 'exhausted']) for (const focusTarget of ['removed', 'retained', 'outside']) {
      const exhausted = transition === 'exhausted';
      const initial = exhausted ? goal('budgetLimited') : goal();
      const f = fixture(t, (_url, options) => {
        if (options.method) throw new Error('保存修改失败');
        return { goal: initial, completedGoal: null };
      }, { anchor, goal: initial });
      await settled();
      if (transition === 'complete') {
        await f.app.edit();
        f.app.objective.value = '未保存编辑';
        await f.app.save();
        assert.equal(f.app.formOpen.value, true);
        assert.equal(f.app.actionError.value, '保存修改失败');
      }
      const previousDocument = globalThis.document;
      const inside = { isConnected: true };
      const outside = {};
      const focus = t.mock.fn();
      globalThis.document = { activeElement: focusTarget === 'outside' ? outside : inside, body: {} };
      try {
        f.app.goalContent.value = { closest() { return null; }, contains(value) { return value === inside; } };
        f.app.editButton.value = { focus };
        if (exhausted) {
          assert.equal(f.app.canResume.value, true);
          f.props.goal = goal('budgetLimited', { tokensUsed: 5000 });
        } else f.props.goal = transition === 'clear' ? null : goal('complete');
        await vue.nextTick();
        if (focusTarget === 'removed') {
          inside.isConnected = false;
          document.activeElement = document.body;
        }
        await settled();
        assert.equal(f.app.showStartGoal.value, !exhausted);
        assert.equal(f.app.canResume.value, false);
        assert.equal(focus.mock.callCount(), focusTarget === 'removed' ? 1 : 0);
        if (transition === 'complete') {
          assert.equal(f.app.objective.value, '未保存编辑');
          const elements = f.renderPanel().children.flatMap(panelElements);
          assert.equal(elements.at(-2).children, '保存修改失败');
          assert.equal(elements.at(-1).children, '开始新目标');
          await elements.at(-1).props.onClick();
          assert.equal(f.app.actionError.value, '');
          assert.equal(f.app.objective.value, '');
          assert.equal(f.app.tokenBudget.value, '');
        }
        assert.deepEqual(f.calls.map(call => call.method || 'GET'), transition === 'complete' ? ['GET', 'PATCH'] : ['GET']);
        assert.deepEqual(f.events, []);
      } finally {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
      }
    }
  });
}

for (const anchor of [undefined, {}]) {
  const container = anchor ? '桌面浮层' : '手机和普通网页面板';
  test(container + '编辑取消后快速重开恢复当前目标且不抢外部焦点', async t => {
    const f = fixture(t, async () => ({ goal: goal(), completedGoal: null }), { anchor, goal: goal() });
    await settled();
    await f.app.edit();
    f.app.objective.value = '未提交的编辑';
    f.app.actionError.value = '旧错误';
    const previousDocument = globalThis.document;
    const outside = {};
    const focus = [];
    globalThis.document = { activeElement: outside, body: {} };
    try {
      f.app.editButton.value = { focus() { focus.push('编辑入口'); } };
      f.props.open = false;
      await settled();
      f.props.open = true;
      await settled();
      assert.equal(f.app.formOpen.value, false);
      assert.equal(f.app.objective.value, '完成手机目标');
      assert.equal(f.app.actionError.value, '');
      assert.deepEqual(focus, []);
      assert.equal(f.calls.length, 2);
    } finally {
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
    }
  });
}

test('读取中的桌面新状态不会被较早的接口结果覆盖', async t => {
  const pending = deferred();
  const f = fixture(t, () => pending.promise, { goal: goal() });
  f.props.goal = goal('blocked');
  await settled();
  pending.resolve({ goal: goal(), completedGoal: null });
  await settled();
  assert.equal(f.app.goal.value.status, 'blocked');
  assert.equal(f.app.canResume.value, true);
});

test('编辑已有目标只清空预算，写入返回旧进度时只回读一次，按回读结果收起或保留原稿', async t => {
  for (const anchor of [undefined, {}]) for (const outcome of ['unconfirmed', 'confirmed', 'moved']) {
    const confirmed = outcome !== 'unconfirmed';
    const current = goal('paused');
    const progress = { ...current, timeUsedSeconds: current.timeUsedSeconds + 1 };
    const read = deferred();
    const f = fixture(t, async (_url, _options, count) => {
      if (count === 1) return { goal: current };
      if (count === 2) return { goal: progress };
      return read.promise;
    }, { anchor });
    await settled();
    await f.app.edit();
    f.app.tokenBudget.value = '';
    const form = () => f.renderPanel().children.flatMap(panelElements).at(-1);
    const submit = form().props.onSubmit;
    const saving = submit({ preventDefault() {} });
    assert.ok(form().children.at(-1).children.every(button => button.props.disabled));
    await submit({ preventDefault() {} });
    await settled();
    assert.equal(f.app.loading.value, true);
    assert.equal(f.app.canSave.value, false);
    assert.deepEqual(f.events, []);
    const doc = { body: {}, activeElement: null };
    const selected = outcome === 'moved' ? focusControl(doc) : doc.body;
    doc.activeElement = selected;
    const edit = focusControl(doc);
    if (confirmed) f.app.editButton.value = edit;
    read.resolve({ goal: confirmed ? { ...progress, tokenBudget: null } : progress });
    await saving;
    assert.equal(doc.activeElement, outcome === 'confirmed' ? edit : selected);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET']);
    assert.deepEqual(JSON.parse(f.calls[1].body), { objective: current.objective, tokenBudget: null });
    assert.equal(f.app.formOpen.value, !confirmed);
    assert.equal(f.app.shownGoal.value.status, 'paused');
    if (confirmed) {
      assert.equal(f.app.actionError.value, '');
      assert.deepEqual(f.events.map(([name]) => name), ['changed']);
      assert.equal(f.events[0][1].goal.tokenBudget, null);
    } else {
      assert.match(f.app.actionError.value, /尚未确认/);
      assert.equal(f.app.tokenBudget.value, '');
      assert.ok(form().children.at(-1).children.every(button => !button.props.disabled));
      assert.deepEqual(f.events, []);
    }
  }
});

test('编辑回读确认目标已完成，开始新目标后取消回到完成详情和原入口', async t => {
  const completedGoal = goal('complete', { objective: '修改后已完成', updatedAt: 300 });
  for (const anchor of [undefined, {}]) for (const current of [null, completedGoal]) {
    const read = deferred();
    const f = fixture(t, (_url, _options, count) => count < 3 ? { goal: goal() } : read.promise,
      { anchor, initialObjective: '聊天草稿' });
    await settled();
    await f.app.edit();
    f.app.objective.value = completedGoal.objective;
    const saving = f.app.save();
    await settled();
    assert.equal(f.app.loading.value, true);
    const doc = { body: {}, activeElement: null };
    const start = focusControl(doc);
    f.app.editButton.value = start;
    read.resolve({ goal: current, completedGoal });
    await saving;
    const last = () => f.renderPanel().children.flatMap(panelElements).at(-1);
    assert.equal(last().children, '开始新目标');
    assert.equal(last().props.disabled, false);
    assert.equal(doc.activeElement, start);
    assert.equal(f.app.actionError.value, '');
    assert.deepEqual(f.app.shownGoal.value, completedGoal);

    const editing = last().props.onClick();
    f.app.editButton.value = undefined;
    doc.activeElement = doc.body;
    const field = mountObjective(f, doc);
    await editing;
    await vue.nextTick();
    assert.equal(doc.activeElement, field);
    assert.equal(f.app.objective.value, '聊天草稿');
    assert.equal(f.app.tokenBudget.value, '');
    const cancel = last().children.at(-1).children.at(-1);
    assert.equal(cancel.children, '取消');
    const cancelling = cancel.props.onClick();
    const restored = focusControl(doc);
    f.app.editButton.value = restored;
    await cancelling;
    assert.equal(doc.activeElement, restored);
    assert.equal(last().children, '开始新目标');
    assert.deepEqual(f.app.shownGoal.value, completedGoal);
    assert.deepEqual(f.events, [['changed', { threadId: 'chat', goal: current, completedGoal }]]);
    assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'GET']);
  }
});

test('编辑预算空白明确清空，保存失败保留表单且成功后同步状态', async t => {
  let writes = 0;
  const f = fixture(t, async (_url, options) => {
    if (!options.method) return { goal: goal(), completedGoal: null };
    if (++writes === 1) throw new Error('保存失败');
    return { goal: goal('active', JSON.parse(options.body)), completedGoal: null };
  });
  await settled();
  await f.app.edit();
  f.app.objective.value = '更新后的目标';
  f.app.tokenBudget.value = '';
  await f.app.save();
  assert.equal(f.app.objective.value, '更新后的目标');
  assert.equal(f.app.tokenBudget.value, '');
  assert.equal(f.app.formOpen.value, true);
  assert.equal(f.events.length, 0);
  await f.app.save();
  assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH', 'PATCH']);
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '更新后的目标', tokenBudget: null });
  assert.equal(f.events[0][0], 'changed');
  assert.equal(f.events[0][1].goal.tokenBudget, null);
  assert.equal(f.events[1][0], 'close');
});

test('编辑失败后取消清除本次错误，返回原目标入口且不再次写入', async t => {
  for (const anchor of [undefined, {}]) {
    const current = goal('paused', { objective: '长目标'.repeat(300) });
    const f = fixture(t, async (_url, options) => {
      if (options.method) throw new Error('保存目标失败');
      return { goal: current };
    }, { anchor });
    await settled();
    await f.app.edit();
    f.app.objective.value = '未保存的修改';
    f.app.tokenBudget.value = 8000;
    await f.app.save();
    assert.equal(f.app.actionError.value, '保存目标失败');
    assert.equal(f.app.canSave.value, true);
    let focused = false;
    const cancelling = f.app.cancelEdit();
    f.app.editButton.value = { focus() { focused = true; } };
    await cancelling;
    assert.equal(focused, true);
    assert.equal(f.app.formOpen.value, false);
    assert.equal(f.app.actionError.value, '');
    assert.deepEqual(f.app.shownGoal.value, current);
    await f.app.edit();
    assert.equal(f.app.objective.value, current.objective);
    assert.equal(f.app.tokenBudget.value, '5000');
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.events, []);
  }
});

test('取消首次设置直接关闭，取消已完成目标上的新建只返回详情', async t => {
  for (const completedGoal of [null, goal('complete')]) {
    const f = fixture(t, async () => ({ goal: null, completedGoal }));
    await settled();
    if (completedGoal) await f.app.edit(true);
    f.app.objective.value = '不会发送的草稿';
    await f.app.cancelEdit();
    assert.deepEqual(f.events, completedGoal ? [] : [['close']]);
    assert.deepEqual(f.app.shownGoal.value, completedGoal);
    if (completedGoal) assert.equal(f.app.formOpen.value, false);
    assert.equal(f.calls.length, 1);
  }
});

test('暂停和继续发送真实状态更新，结束使用 DELETE 而非标记完成', async t => {
  const f = fixture(t, async (_url, options) => ({ goal: options.method === 'DELETE' ? null
    : goal(options.body ? JSON.parse(options.body).status : 'active'), completedGoal: null }));
  await settled();
  await f.app.setStatus('paused');
  await f.app.setStatus('active');
  await f.app.endGoal();
  assert.deepEqual(f.calls.slice(1).map(call => [call.method, call.body && JSON.parse(call.body)]), [
    ['PATCH', { status: 'paused' }], ['PATCH', { status: 'active' }], ['DELETE', undefined],
  ]);
  assert.equal(f.events.at(-2)[1].goal, null);
});

test('预算校验提示与提交保持一致，纠正为空时新聊天省略预算，编辑明确清空', async t => {
  for (const editing of [false, true]) {
    const createGoal = t.mock.fn();
    const f = fixture(t, (url, options) => {
      if (url === '/api/goal-service') return { ready: true };
      return { goal: options.method ? goal('active', JSON.parse(options.body)) : goal() };
    }, { threadId: editing ? 'chat' : '', initialObjective: '新聊天目标', createGoal });
    await settled();
    if (editing) await f.app.edit();
    const form = () => f.renderPanel().children.flatMap(panelElements).at(-1);
    const updateBudget = form().children.find(node => node.type === 'input').props['onUpdate:modelValue'];
    const checkBudget = (invalid, message) => {
      const current = form();
      const field = current.children.find(node => node.type === 'input');
      const hint = current.children.find(node => node.props?.id === field.props['aria-describedby']);
      assert.equal(field.props['aria-invalid'], invalid);
      assert.equal(current.children.at(-1).children[0].props.disabled, invalid);
      assert.equal(hint.children, message);
    };
    for (const value of [0, -1, 1.5]) {
      updateBudget(value);
      checkBudget(true, '请输入 1 至 9,007,199,254,740,991 的整数，或留空不设预算。');
      await form().props.onSubmit({ preventDefault() {} });
      assert.equal(f.calls.length, 1);
      assert.equal(createGoal.mock.callCount(), 0);
      assert.deepEqual(f.events, []);
    }
    updateBudget('');
    checkBudget(false, editing ? '留空会取消当前预算。' : '留空不设置 Token 预算。');
    await form().props.onSubmit({ preventDefault() {} });
    if (editing) {
      assert.equal(createGoal.mock.callCount(), 0);
      assert.deepEqual(f.calls.map(call => call.method || 'GET'), ['GET', 'PATCH']);
      assert.deepEqual(JSON.parse(f.calls[1].body), { objective: goal().objective, tokenBudget: null });
    } else {
      assert.equal(f.calls.length, 1);
      assert.equal(createGoal.mock.callCount(), 1);
      assert.deepEqual(createGoal.mock.calls[0].arguments[0], { objective: '新聊天目标' });
    }
  }
});

test('预算不能超过桥接安全整数上限，纠正后保留表单并允许提交', async t => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const editing of [false, true]) {
    const createGoal = t.mock.fn();
    const f = fixture(t, (url, options) => {
      if (url === '/api/goal-service') return { ready: true };
      return { goal: options.method ? goal('active', JSON.parse(options.body)) : goal() };
    }, { threadId: editing ? 'chat' : '', initialObjective: '预算目标', createGoal });
    await settled();
    if (editing) await f.app.edit();
    const form = () => f.renderPanel().children.flatMap(panelElements).at(-1);
    const updateBudget = form().children.find(node => node.type === 'input').props['onUpdate:modelValue'];
    updateBudget(String(max + 1));
    const invalid = form();
    const field = invalid.children.find(node => node.type === 'input');
    const hint = invalid.children.find(node => node.props?.id === field.props['aria-describedby']);
    assert.equal(f.app.budgetValid.value, false);
    assert.equal(field.props.max, max);
    assert.equal(field.props['aria-invalid'], true);
    assert.match(hint.children, /9,007,199,254,740,991/);
    assert.equal(invalid.children.at(-1).children[0].props.disabled, true);
    await invalid.props.onSubmit({ preventDefault() {} });
    assert.equal(f.calls.length, 1);
    assert.equal(createGoal.mock.callCount(), 0);

    updateBudget(String(max));
    assert.equal(f.app.budgetValid.value, true);
    await form().props.onSubmit({ preventDefault() {} });
    if (editing) {
      assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '完成手机目标', tokenBudget: max });
    } else {
      assert.deepEqual(createGoal.mock.calls[0].arguments[0], { objective: '预算目标', tokenBudget: max });
    }
  }
});

test('已完成目标只读，新目标清空表单且不沿用旧预算', async t => {
  const f = fixture(t, async (_url, options) => ({ goal: options.method ? goal('active', {tokenBudget:null, ...JSON.parse(options.body)}) : null, completedGoal: goal('complete') }));
  await settled();
  assert.equal(f.app.shownGoal.value.status, 'complete');
  assert.equal(f.app.formOpen.value, false);
  await f.app.edit(true);
  assert.equal(f.app.objective.value, '');
  assert.equal(f.app.tokenBudget.value, '');
  f.app.objective.value = '下一目标';
  f.app.tokenBudget.value = 0;
  assert.equal(f.app.canSave.value, false);
  f.app.tokenBudget.value = 1234567890123;
  assert.equal(f.app.canSave.value, true);
  f.app.tokenBudget.value = '';
  await f.app.save();
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { objective: '下一目标', status: 'active' });
});
