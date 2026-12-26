import test from 'node:test';
import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { useTextReveal } from '../../apps/mobile/src/features/conversation/useTextReveal.ts';

function fixture(t, arrive = false, reduce = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const reduced = Object.assign(new EventTarget(), { matches: reduce });
  const document = Object.assign(new EventTarget(), { hidden: false });
  const before = { matchMedia: globalThis.matchMedia, document: globalThis.document };
  globalThis.matchMedia = () => reduced; globalThis.document = document;
  const active = ref(true), live = ref(true);
  let settled = 0;
  const scope = effectScope();
  const reveal = scope.run(() => useTextReveal(() => active.value, () => live.value, () => settled++, arrive));
  t.after(() => { scope.stop(); Object.assign(globalThis, before); });
  return { reveal, active, live, scope, reduced, document, settled: () => settled };
}

test('历史直接完整显示，追加只淡入新范围，不改写已收到的正文', t => {
  const f = fixture(t);
  assert.deepEqual(f.reveal('已读历史'), []);
  assert.deepEqual(f.reveal('已读历史新回复'), [{ start: 4, end: 7, elapsed: 0 }]);
  t.mock.timers.setTime(1_360);
  assert.deepEqual(f.reveal('已读历史新回复后续'), [{ start: 4, end: 7, elapsed: 360 }, { start: 7, end: 9, elapsed: 0 }]);
  t.mock.timers.setTime(1_720);
  assert.deepEqual(f.reveal('已读历史新回复后续'), [{ start: 7, end: 9, elapsed: 360 }]);
  t.mock.timers.setTime(2_080);
  assert.deepEqual(f.reveal('已读历史新回复后续'), []);
});

test('历史回复按需接入全局监听，连续追加只绑定一次，卸载移除', t => {
  const f = fixture(t);
  const counts = () => [getEventListeners(f.document, 'visibilitychange').length, getEventListeners(f.reduced, 'change').length];
  f.reveal('已读正文');
  assert.deepEqual(counts(), [0, 0]);
  f.reveal('已读正文追加');
  f.reveal('已读正文追加片段');
  assert.deepEqual(counts(), [1, 1]);
  f.scope.stop();
  assert.deepEqual(counts(), [0, 0]);
});

test('60 轮静态历史不创建分词器、媒体查询或全局监听，多个续写共用分词器', async t => {
  const f = fixture(t);
  const media = t.mock.method(globalThis, 'matchMedia');
  const segmenter = t.mock.method(Intl, 'Segmenter');
  const { useTextReveal } = await import('../../apps/mobile/src/features/conversation/useTextReveal.ts?history');
  f.active.value = false;
  const replies = f.scope.run(() => Array.from({ length: 60 }, () => useTextReveal(() => f.active.value, () => f.live.value, () => {})));
  for (const reveal of replies) assert.deepEqual(reveal('历史正文'), []);
  assert.equal(media.mock.callCount(), 0);
  assert.equal(segmenter.mock.callCount(), 0);
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0);
  f.active.value = true;
  for (const reveal of replies.slice(-2)) assert.deepEqual(reveal('历史正文续写'), [{ start: 4, end: 6, elapsed: 0 }]);
  assert.equal(segmenter.mock.callCount(), 1);
});

test('后续片段在自己的淡入窗口结束后释放监听，原地继续时不重播旧片段', t => {
  const f = fixture(t, true);
  const listeners = () => getEventListeners(f.document, 'visibilitychange').length;
  f.reveal('甲');
  t.mock.timers.tick(500);
  f.reveal('甲乙');
  t.mock.timers.tick(220);
  assert.equal(listeners(), 1);
  assert.deepEqual(f.reveal('甲乙'), [{ start: 1, end: 2, elapsed: 220 }]);
  t.mock.timers.tick(500);
  assert.equal(listeners(), 0);
  assert.equal(getEventListeners(f.reduced, 'change').length, 0);
  assert.deepEqual(f.reveal('甲乙丙'), [{ start: 2, end: 3, elapsed: 0 }]);
  assert.equal(listeners(), 1);
});

test('新回复首片完整进入排版，重渲染接续原来的淡入时刻', t => {
  const f = fixture(t, true);
  const text = '中文👨‍👩‍👧‍👦e\u0301🙂'.repeat(12);
  assert.deepEqual(f.reveal(text), [{ start: 0, end: text.length, elapsed: 0 }]);
  t.mock.timers.setTime(1_160);
  assert.deepEqual(f.reveal(text), [{ start: 0, end: text.length, elapsed: 160 }]);
});

test('跨片段组合字符淡入完整字素，已有范围不重叠', t => {
  const f = fixture(t, true);
  f.reveal('中文e');
  t.mock.timers.setTime(1_100);
  assert.deepEqual(f.reveal('中文e\u0301🙂'), [{ start: 0, end: 2, elapsed: 100 }, { start: 2, end: 6, elapsed: 0 }]);
});

test('更正和删回前缀立即显示，后续正文仍能淡入', t => {
  const f = fixture(t, true);
  f.reveal('新正文');
  assert.deepEqual(f.reveal('新'), []);
  assert.deepEqual(f.reveal('更正'), []);
  assert.deepEqual(f.reveal('更正后续'), [{ start: 2, end: 4, elapsed: 0 }]);
});

test('Markdown 段尾换行不阻止同段续写或新增段落的淡入', t => {
  const f = fixture(t);
  assert.deepEqual(f.reveal('历史\n'), []);
  assert.deepEqual(f.reveal('历史追加\n'), [{ start: 2, end: 4, elapsed: 0 }]);
  t.mock.timers.setTime(1_800);
  assert.deepEqual(f.reveal('历史追加\n新段\n'), [{ start: 4, end: 7, elapsed: 0 }]);
});

test('完成时尾部继续淡入，已完成历史后续刷新不重播', t => {
  const f = fixture(t);
  f.reveal('正文'); f.active.value = false;
  assert.deepEqual(f.reveal('正文结束'), [{ start: 2, end: 4, elapsed: 0 }]);
  t.mock.timers.setTime(1_800);
  assert.deepEqual(f.reveal('正文结束'), []);
  assert.deepEqual(f.reveal('正文结束历史补齐'), []);
});

test('减少动态效果、隐藏和断线立即结束，恢复后不重播，卸载清理监听', async t => {
  const f = fixture(t, true, true);
  assert.deepEqual(f.reveal('完整结果'), []);
  f.reduced.matches = false;
  assert.equal(f.reveal('完整结果追加').length, 1);
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.settled(), 1);
  assert.deepEqual(f.reveal('完整结果追加'), []);
  f.document.hidden = false; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(f.reveal('完整结果追加'), []);
  f.reveal('完整结果追加下一段');
  f.live.value = false; await nextTick();
  assert.equal(f.settled(), 2);
  assert.deepEqual(f.reveal('完整结果追加下一段'), []);
  f.live.value = true; await nextTick();
  assert.deepEqual(f.reveal('完整结果追加下一段'), []);
  f.reduced.matches = true; f.reduced.dispatchEvent(new Event('change'));
  assert.equal(f.settled(), 3);
  f.scope.stop();
  f.reduced.dispatchEvent(new Event('change'));
  f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.settled(), 3);
});

test('主线程繁忙不会积压动画，不为每个字符建立动画或计时器', t => {
  const f = fixture(t, true);
  const text = '长回复内容🙂'.repeat(1000);
  assert.equal(f.reveal(text).length, 1);
  t.mock.timers.setTime(2_000);
  assert.deepEqual(f.reveal(text), []);
});
