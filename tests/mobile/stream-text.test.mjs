import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { useStreamText } from '../../apps/mobile/src/features/conversation/useStreamText.ts';

function fixture(t, initial = '', arrive = false, reduce = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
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

test('新片段在128毫秒内追上，持续输出和完成不积压动画', async t => {
  const f = fixture(t, '历史');
  for (let i = 0; i < 8; i++) {
    const received = f.source.value + '新的正文片段🙂'.repeat(8);
    f.source.value = received;
    await nextTick();
    await f.tick();
    assert.ok(f.display.value.length < received.length, '保留分段出现');
    await f.tick(3);
    assert.equal(f.display.value, received, '不能为动画滞留已经收到的正文');
  }
  f.source.value += '结束'; f.active.value = false; await nextTick();
  await f.tick(4);
  assert.equal(f.display.value, f.source.value);
});

test('主线程繁忙错过展示帧后直接追上，不继续等待剩余动画步数', async t => {
  const f = fixture(t, '起点');
  f.source.value += '长回复内容'.repeat(100);
  await nextTick();
  t.mock.timers.setTime(1_200);
  await f.tick();
  assert.equal(f.display.value, f.source.value);
});

test('更正为当前已显示前缀时取消尾部动画，后续输出仍能继续', async t => {
  const f = fixture(t, '历史');
  f.source.value += '新正文'.repeat(40); await nextTick(); await f.tick();
  f.source.value = f.display.value; await nextTick();
  const corrected = f.source.value;
  await f.tick(6);
  assert.equal(f.display.value, corrected);
  f.source.value += '继续'; await nextTick(); await f.tick(4);
  assert.equal(f.display.value, f.source.value);
});
