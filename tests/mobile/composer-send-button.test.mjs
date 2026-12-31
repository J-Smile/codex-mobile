import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';

const source = readFileSync(new URL('../../apps/mobile/src/features/composer/ComposerSendButton.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'composer-send-button' }).content;
const compiled = ts.transpileModule(script, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function setupButton(t) {
  const events = [];
  const closeMenu = t.mock.fn();
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'window', compiled)(name => {
    if (name === 'vue') return { ...vue, useId: () => 'send-test', onBeforeUnmount: vue.onScopeDispose };
    if (name === './useComposerMenu') return { useComposerMenu: () => ({
      showMenu() { events.push(['open']); }, closeMenu,
    }) };
    return {};
  }, module, module.exports, { setTimeout, clearTimeout });
  const props = vue.reactive({ choice: true, action: { kind: 'send', label: '加入队列', busy: false, disabled: false } });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const button = scope.run(() => module.exports.default.setup(props, {
    expose() {}, emit: (...args) => events.push(args),
  }));
  button.trigger.value = {};
  return { button, props, events, closeMenu };
}

function renderControl(button, props) {
  const tag = source.match(/<button\b[^>]*ref="trigger"[^>]*>/)[0];
  return vue.compile(tag + '</button>')(vue.proxyRefs({ ...button, ...props }), []).props;
}

test('发送方式快捷键只在可选时提示，停止等待和失败恢复沿用原按钮且不触发投递', t => {
  const { button, props, events } = setupButton(t);
  let control = renderControl(button, props);
  assert.equal(control['aria-keyshortcuts'], 'ArrowDown');
  assert.match(control.title, /加入队列.*长按.*↓/);

  props.action = { kind: 'send', label: '发送中', disabled: true, busy: true };
  control = renderControl(button, props);
  assert.equal(control['aria-busy'], true);
  assert.equal(control['aria-keyshortcuts'], undefined);
  assert.equal(control.title, '发送中');

  props.choice = false;
  props.action = { kind: 'stop', label: '停止任务', disabled: true, busy: true };
  control = renderControl(button, props);
  assert.equal(control['aria-label'], '停止任务');
  assert.equal(control['aria-busy'], true);
  assert.equal(control.title, '正在停止任务…');
  props.action.busy = false;
  props.action.disabled = false;
  control = renderControl(button, props);
  assert.equal(control.title, '停止任务');
  assert.equal(control['aria-busy'], undefined);
  assert.equal(control['aria-keyshortcuts'], undefined);
  assert.deepEqual(events, []);
});

test('主按钮按住 Enter 不会重发或误停，松开再按执行当前操作，方向下键仍打开菜单', t => {
  const { button, props, events } = setupButton(t);
  const control = renderControl(button, props);
  function press(key, repeat = false) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, repeat });
    for (const handler of [control.onKeydown].flat()) handler(event);
    // 模拟原生按钮在 Enter 未被拦截时触发点击。
    if (key !== 'Enter' || event.defaultPrevented) return;
    const click = Object.assign(new Event('click'), { detail: 0 });
    control.onClick(click);
    return click;
  }

  press('Enter');
  press('Enter', true);
  assert.deepEqual(events, [['send', false]]);
  props.choice = false;
  props.action.kind = 'stop';
  press('Enter', true);
  assert.deepEqual(events, [['send', false]]);
  const stopClick = press('Enter');
  press('Enter', true);
  assert.deepEqual(events, [['send', false], ['stop', stopClick]]);
  assert.equal(events[1][1], stopClick);

  props.action.kind = 'send';
  props.choice = true;
  press('Enter', true);
  press('Enter');
  press('ArrowDown');
  control.onClick(Object.assign(new Event('click'), { detail: 0 }));
  assert.deepEqual(events, [['send', false], ['stop', stopClick], ['send', false], ['open'], ['send', false]]);
});

test('发送菜单打开后失去选择，旧的立即发送不改发普通消息，恢复后主动重选才发送', async t => {
  const { button, props, events, closeMenu } = setupButton(t);
  button.openChoices();
  assert.deepEqual(events, [['open']]);

  // 任务结束或开始停止时，仍有正文且普通发送可用，只有 choice 被撤回。
  props.choice = false;
  await vue.nextTick();
  assert.equal(closeMenu.mock.callCount(), 1);
  button.choose(true);
  button.openChoices();
  assert.deepEqual(events, [['open']]);

  props.choice = true;
  await vue.nextTick();
  assert.deepEqual(events, [['open']]);
  button.openChoices();
  button.choose(true);
  assert.deepEqual(events, [['open'], ['open'], ['send', true]]);
});

test('回前台核对时保留排队能力但禁用发送，旧菜单不投递，恢复后轻点才排队一次', async t => {
  const { button, props, events, closeMenu } = setupButton(t);
  button.openChoices();
  assert.deepEqual(events, [['open']]);

  // 同一聊天仍可选发送方式，核对期间只有 action.disabled 改变。
  props.action.disabled = true;
  await vue.nextTick();
  assert.equal(closeMenu.mock.callCount(), 1);
  button.choose(true);
  button.openChoices();
  assert.deepEqual(events, [['open']]);

  props.action.disabled = false;
  await vue.nextTick();
  assert.deepEqual(events, [['open']]);
  button.startPress({ button: 0, isPrimary: true, clientX: 20, clientY: 20 });
  button.cancelTimer();
  button.click({ detail: 1 });
  assert.deepEqual(events, [['open'], ['send', false]]);
});

for (const { change, choice, kind, disabled } of [
  { change: '失去发送选择', choice: false, kind: 'send', disabled: false },
  { change: '切换为停止任务', choice: false, kind: 'stop', disabled: false },
  { change: '短暂禁用后恢复', choice: true, kind: 'send', disabled: true },
]) {
  test(`按下 479ms 时${change}，松手无动作，再次轻点只执行一次当前操作`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { button, props, events } = setupButton(t);
    const pointer = { button: 0, isPrimary: true, clientX: 20, clientY: 20 };
    function release() {
      button.cancelTimer();
      const click = { detail: 1 };
      button.click(click);
      return click;
    }

    button.startPress(pointer);
    t.mock.timers.tick(479);
    props.choice = choice;
    props.action = { kind, disabled };
    await vue.nextTick();
    if (disabled) {
      // 在原定时器到期前重新可用，避免禁用判断掩盖未取消的长按。
      props.action = { kind, disabled: false };
      await vue.nextTick();
      t.mock.timers.tick(1);
    }
    release();
    assert.deepEqual(events, []);

    button.startPress(pointer);
    const click = release();
    assert.deepEqual(events, kind === 'stop' ? [['stop', click]] : [['send', false]]);
  });
}
