import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../../apps/mobile/src/features/conversation/clipboard.ts';

function installPage(t, page) {
  for (const [key, value] of Object.entries(page)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
}

test('普通页面与队列弹窗在当前可操作区域复制，拒绝或抛错均移除临时框并恢复焦点', async t => {
  const body = { append: t.mock.fn() };
  const dialog = { append: t.mock.fn() };
  const source = '[文件](</目录/图.png>)\n\n第一行\n第二行';
  let modal = false;
  const previous = {
    closest: selector => modal && selector === 'dialog[open]' ? dialog : null,
    focus: t.mock.fn(),
  };
  const input = { style: {}, setAttribute() {}, focus: t.mock.fn(), select: t.mock.fn(), remove: t.mock.fn() };
  const execCommand = t.mock.fn(() => true);
  installPage(t, {
    navigator: {}, window: { isSecureContext: false },
    document: { body, activeElement: previous, createElement: () => input, execCommand },
  });
  await copyText(source);
  assert.equal(body.append.mock.calls[0].arguments[0], input);
  assert.equal(dialog.append.mock.callCount(), 0);
  modal = true;
  await copyText(source);
  assert.equal(dialog.append.mock.calls[0].arguments[0], input);
  assert.equal(input.value, source);

  execCommand.mock.mockImplementationOnce(() => false);
  await assert.rejects(copyText(source), /复制失败/);
  execCommand.mock.mockImplementationOnce(() => { throw new Error('不允许复制'); });
  await assert.rejects(copyText(source), /不允许复制/);
  assert.equal(body.append.mock.callCount(), 1);
  assert.equal(dialog.append.mock.callCount(), 3);
  assert.deepEqual(execCommand.mock.calls.map(call => call.arguments[0]), Array(4).fill('copy'));
  assert.deepEqual(input.focus.mock.calls.map(call => call.arguments), Array(4).fill([{ preventScroll: true }]));
  assert.equal(input.select.mock.callCount(), 4);
  assert.equal(input.remove.mock.callCount(), 4);
  assert.deepEqual(previous.focus.mock.calls.map(call => call.arguments), Array(4).fill([{ preventScroll: true }]));
});

test('安全页面调用系统剪贴板，拒绝时交给原调用方处理', async t => {
  const writeText = t.mock.fn(async () => {});
  installPage(t, { navigator: { clipboard: { writeText } }, window: { isSecureContext: true } });
  await copyText('完整正文');
  writeText.mock.mockImplementationOnce(async () => { throw new Error('剪贴板被拒绝'); });
  await assert.rejects(copyText('下一条'), /剪贴板被拒绝/);
  assert.deepEqual(writeText.mock.calls.map(call => call.arguments), [['完整正文'], ['下一条']]);
});
