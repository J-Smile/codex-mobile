import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { useStreamText } from '../../apps/mobile/src/features/conversation/useStreamText.ts';

function fixture(t, initial = '', arrive = false, reduce = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reduced = new EventTarget(); reduced.matches = reduce;
  const document = new EventTarget(); document.hidden = false;
  const before = { matchMedia: globalThis.matchMedia, document: globalThis.document };
  globalThis.matchMedia = () => reduced; globalThis.document = document;
  const source = ref(initial), active = ref(true);
  let renders = 0;
  const scope = effectScope();
  const display = scope.run(() => useStreamText(() => source.value, () => active.value, () => renders++, arrive));
  t.after(() => { scope.stop(); Object.assign(globalThis, before); });
  return { source, active, display, scope, reduced, document, renders: () => renders,
    async tick(count = 1) { for (let i = 0; i < count; i++) { t.mock.timers.tick(32); await nextTick(); } } };
}

test('已读正文直接展示，新追加分段追上，完成时仍连续显示尾部', async t => {
  const f = fixture(t, '已读历史');
  assert.equal(f.display.value, '已读历史');
  f.source.value += '这是新收到的一段较长正文，应该连续逐步显示而不是一次出现。'; await nextTick();
  assert.equal(f.display.value, '已读历史');
  await f.tick();
  assert.ok(f.display.value.length > 4 && f.display.value.length < f.source.value.length);
  const midway = f.display.value;
  f.source.value += '最终完成内容'; f.active.value = false; await nextTick();
  assert.equal(f.display.value, midway);
  await f.tick(12);
  assert.equal(f.display.value, f.source.value);
  assert.ok(f.renders() > 1);
});

test('新回复首片渐进显示，中文、组合字符和 emoji 保持完整', async t => {
  const initial = '中文👨‍👩‍👧‍👦e\u0301🙂'.repeat(12);
  const f = fixture(t, initial, true);
  assert.equal(f.display.value, '');
  const boundaries = new Set([0]);
  let length = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(initial)) boundaries.add(length += segment.length);
  for (let i = 0; i < 12; i++) { await f.tick(); assert.ok(boundaries.has(f.display.value.length)); }
  assert.equal(f.display.value, initial);
});

test('更正直接替换，卸载取消未呈现内容', async t => {
  const f = fixture(t, '历史');
  f.source.value += '新增内容'.repeat(100); await nextTick(); await f.tick();
  f.source.value = '更正'; await nextTick();
  assert.equal(f.display.value, '更正');
  f.source.value += '后续'; await nextTick(); f.scope.stop(); await f.tick(20);
  assert.equal(f.display.value, '更正');
});

test('减少动态效果和页面隐藏时立即追上，恢复后不重播', async t => {
  const f = fixture(t, '完整结果', true, true);
  assert.equal(f.display.value, '完整结果');
  f.reduced.matches = false;
  f.source.value += '追加'.repeat(30); await nextTick(); await f.tick();
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.display.value, f.source.value);
  f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange')); await f.tick(15);
  assert.equal(f.display.value, f.source.value);
  f.source.value += '下一段'; await nextTick();
  f.reduced.matches = true; f.reduced.dispatchEvent(new Event('change'));
  assert.equal(f.display.value, f.source.value);
});
