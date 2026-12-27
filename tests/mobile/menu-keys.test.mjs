import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer, withKeys, withModifiers } from 'vue';
import { menuKeys } from '../../apps/mobile/src/components/menuKeys.ts';
import { useComposerMenu } from '../../apps/mobile/src/features/composer/useComposerMenu.ts';

test.beforeEach(t => {
  const previous = globalThis.document;
  globalThis.document = { activeElement: null };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
});

function menuFixture(t, disabled, onKeydown = menuKeys) {
  const menu = {
    querySelectorAll(selector) {
      assert.equal(selector, 'button:not(:disabled)');
      return buttons.filter(button => !button.disabled);
    },
  };
  const buttons = disabled.map(value => ({
    tagName: 'BUTTON',
    parentElement: menu,
    disabled: value,
    focus() { document.activeElement = this; },
    click() { assert.fail('键盘导航不应触发菜单操作'); },
  }));
  document.activeElement = menu;
  function press(key, expected, handled = true) {
    const preventDefault = t.mock.fn();
    onKeydown({ key, currentTarget: menu, target: document.activeElement, preventDefault });
    assert.equal(document.activeElement, expected, key);
    assert.equal(preventDefault.mock.callCount(), handled ? 1 : 0, key);
  }
  return { menu, buttons, press };
}

test('焦点在菜单根时从首尾进入，方向键循环并跳过禁用项', t => {
  const { menu, buttons, press } = menuFixture(t, [true, false, true, false, false, true]);
  const [, first, , middle, last] = buttons;
  for (const [key, expected] of [['ArrowUp', last], ['End', last], ['Home', first], ['ArrowDown', first]]) {
    document.activeElement = menu;
    press(key, expected);
  }
  press('ArrowDown', middle);
  press('ArrowUp', first);
  press('ArrowUp', last);
  press('ArrowDown', first);
  press('End', last);
  press('Home', first);
});

test('从中间项按 Home 和 End 跨过相邻项，直达首末可用项', t => {
  const { buttons, press } = menuFixture(t, [true, false, false, false, false, false, true]);
  const [, first, , middle, , last] = buttons;
  middle.focus();
  press('Home', first);
  middle.focus();
  press('End', last);
});

test('焦点项撤权后从菜单根进入唯一可用项，恢复权限后可再次往返', t => {
  const { menu, buttons, press } = menuFixture(t, [false, false]);
  const [first, openDesktop] = buttons;
  press('End', openDesktop);
  openDesktop.disabled = true;
  document.activeElement = menu;
  press('ArrowUp', first);
  press('ArrowDown', first);
  openDesktop.disabled = false;
  press('ArrowDown', openDesktop);
  press('ArrowUp', first);
});

test('菜单项全部禁用时放行导航键，恢复一个可用项后立即可达', t => {
  const { menu, buttons, press } = menuFixture(t, [true, true]);
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) press(key, menu, false);
  buttons[1].disabled = false;
  press('ArrowDown', buttons[1]);
  press('ArrowUp', buttons[1]);
});

test('打开中途插入或撤下操作时，下一次导航使用当前菜单顺序', t => {
  const { menu, buttons, press } = menuFixture(t, [false, false, false]);
  const [first, inserted, last] = buttons;
  buttons.splice(1, 1);
  press('Home', first);
  buttons.splice(1, 0, inserted);
  press('ArrowDown', inserted);
  buttons.splice(1, 1);
  document.activeElement = menu;
  press('ArrowUp', last);
  press('ArrowUp', first);
  buttons.length = 0;
  document.activeElement = menu;
  press('ArrowDown', menu, false);
});

test('焦点停在下移时，上移项撤下或恢复后按当前相邻项导航', t => {
  const { buttons, press } = menuFixture(t, [false, false, false, false]);
  const [edit, moveUp, moveDown, remove] = buttons;
  press('End', remove);
  press('ArrowUp', moveDown);
  buttons.splice(1, 1);
  press('ArrowUp', edit);
  press('ArrowDown', moveDown);
  buttons.splice(1, 0, moveUp);
  press('ArrowUp', moveUp);
});

test('前一条消息发送时只能聚焦删除，发送完成移除后按队首操作顺序循环', t => {
  const { menu, buttons, press } = menuFixture(t, [false, false, false, false]);
  const [edit, moveUp, moveDown, remove] = buttons;
  press('Home', edit);
  press('ArrowDown', moveUp);
  for (const button of [edit, moveUp, moveDown]) button.disabled = true;
  document.activeElement = menu;
  press('ArrowDown', remove);
  press('ArrowUp', remove);

  buttons.splice(1, 1);
  edit.disabled = false;
  moveDown.disabled = false;
  press('ArrowUp', moveDown);
  press('ArrowUp', edit);
  press('ArrowUp', remove);
  press('ArrowDown', edit);
});

test('对话操作与队列菜单切换时只导航当前菜单，队列全禁用时放行按键', t => {
  const chat = menuFixture(t, [false, false, false, false, false]);
  const queue = menuFixture(t, [false, false, false]);
  const [first, previous, current, next, last] = chat.buttons;
  const [edit, move, remove] = queue.buttons;
  for (const [key, chatTarget, queueTarget] of [
    ['Home', first, edit],
    ['End', last, remove],
    ['ArrowUp', previous, edit],
    ['ArrowDown', next, remove],
  ]) {
    current.focus();
    chat.press(key, chatTarget);
    move.focus();
    queue.press(key, queueTarget);
  }

  for (const button of queue.buttons) button.disabled = true;
  current.focus();
  chat.press('End', last);
  document.activeElement = queue.menu;
  for (const key of ['Home', 'End', 'ArrowUp', 'ArrowDown']) queue.press(key, queue.menu, false);
});

test('关闭、激活、切换焦点和普通输入按键留给菜单调用方或浏览器', t => {
  const { buttons, press } = menuFixture(t, [false, false]);
  buttons[1].focus();
  for (const key of ['Escape', 'Enter', ' ', 'Tab', 'ArrowLeft', 'ArrowRight', 'a']) {
    press(key, buttons[1], false);
  }
});

test('按住 Enter 打开菜单后只阻止菜单按钮重复激活，方向键仍可连按', t => {
  const { menu, buttons, press } = menuFixture(t, [false, true, false], event => menuKeys({ ...event, repeat: true }));
  const [edit, , move] = buttons;
  edit.focus();
  press('Enter', edit);
  press('ArrowDown', move);
  press('Enter', move);
  press(' ', move, false);
  press('Escape', move, false);
  const input = { tagName: 'INPUT', parentElement: menu };
  const nestedButton = { tagName: 'BUTTON', parentElement: { parentElement: menu } };
  for (const target of [menu, input, nestedButton]) {
    document.activeElement = target;
    press('Enter', target, false);
  }
});

test('队列菜单临时禁用操作后从根继续循环，按 Escape 关闭并回到原消息入口', t => {
  const host = {};
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode: () => host, nextSibling: () => null });
  let controls;
  const app = renderer.createApp({ setup() {
    controls = useComposerMenu();
    return () => null;
  } });
  app.mount(host);
  try {
    const onEscape = withKeys(withModifiers(controls.closeMenuOnEscape, ['prevent']), ['esc']);
    const { menu, buttons, press } = menuFixture(t, [false, false, false], event => {
      menuKeys(event);
      onEscape(event);
    });
    const [edit, moveUp, remove] = buttons.splice(0);
    press('Home', menu, false);
    press('ArrowDown', menu, false);

    const trigger = { focus() { document.activeElement = this; } };
    menu.hidePopover = t.mock.fn(() => assert.equal(document.activeElement, trigger));
    controls.menu.value = menu;
    controls.anchor.value = trigger;
    buttons.push(edit, moveUp, remove);
    press('Home', edit);

    // 模拟前一条发送时，队列组件将焦点从禁用的编辑项交回菜单根。
    edit.disabled = moveUp.disabled = true;
    document.activeElement = menu;
    press('ArrowUp', remove);
    edit.disabled = moveUp.disabled = false;
    press('ArrowDown', edit);
    press('ArrowUp', remove);
    press('ArrowUp', moveUp);
    press('a', moveUp, false);
    assert.equal(menu.hidePopover.mock.callCount(), 0);
    press('Escape', trigger);
    assert.equal(menu.hidePopover.mock.callCount(), 1);
  } finally {
    app.unmount();
  }
});
