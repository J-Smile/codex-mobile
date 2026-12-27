import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';

const source = readFileSync(new URL('../../apps/mobile/src/features/composer/DesktopComposerPopover.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'desktop-composer-popover' }).content;
const compiled = ts.transpileModule(script, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture() {
  const document = { body: {}, activeElement: null };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'document', compiled)(
    name => name === 'vue' ? vue : {}, module, module.exports, document);
  const props = { open: true, anchor: {}, dismissible: true };
  const events = [];
  const panel = module.exports.default.setup(props, { expose() {}, emit: event => events.push(event) });
  const field = { focus: () => { document.activeElement = field; } };
  const open = () => {
    props.open = true;
    panel.focusField({ currentTarget: { querySelector: () => field }, preventDefault() {} });
  };
  // Reka 发出关闭事件时，旧字段仍在文档内，本次更新结束后才释放焦点。
  const close = (next = document.body) => {
    props.open = false;
    const pending = panel.afterClose();
    document.activeElement = next;
    return pending;
  };
  return { document, events, field, props, panel, open, close };
}

test('目标和委派关闭后等待旧字段释放焦点，再通知编辑器', async () => {
  const { open, close, document, field, events } = fixture();
  open();
  assert.equal(document.activeElement, field);
  const pending = close();
  assert.deepEqual(events, []);
  await pending;
  assert.deepEqual(events, ['after-close']);
});

test('切到其他控件、外点关闭或立即重开时不请求编辑器聚焦', async () => {
  const { open, close, panel, props, events } = fixture();
  open();
  await close({ id: 'next-control' });
  open();
  panel.interactOutside(new Event('interactOutside'));
  await close();
  // 目标字段已自行聚焦时，Reka 不再触发打开时的自动聚焦事件。
  props.open = true;
  const pending = close();
  props.open = true;
  await pending;
  assert.deepEqual(events, []);
  await close();
  assert.deepEqual(events, ['after-close']);
});

test('保存期间阻止外点，保存完成主动关闭仍可恢复焦点', async () => {
  const { open, close, props, panel, events } = fixture();
  open();
  props.dismissible = false;
  const outside = new Event('interactOutside', { cancelable: true });
  panel.interactOutside(outside);
  assert.equal(outside.defaultPrevented, true);
  props.dismissible = true;
  await close();
  assert.deepEqual(events, ['after-close']);
});

test('权限和模型有独立入口，关闭清理保留 Reka 已恢复的按钮焦点', async () => {
  const { props, panel, document, events } = fixture();
  props.anchor = undefined;
  props.open = false;
  const trigger = { id: 'trigger' };
  document.activeElement = trigger;
  await panel.afterClose();
  assert.equal(document.activeElement, trigger);
  assert.deepEqual(events, ['after-close']);
});
