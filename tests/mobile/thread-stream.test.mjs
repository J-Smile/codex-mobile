import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref } from 'vue';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';
import { findStreamEntry, mergeStreamUpdate, useThreadStream, StreamBaselineError } from '../../apps/mobile/src/core/useThreadStream.ts';

const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); await nextTick(); };

test('延迟全文期间的追加按原 UTF-16 坐标保留，重复偏移不能改写已读数据', () => {
  const item = { id: 'answer', type: 'agentMessage', text: '预览', deferredText: { version: 'body-v1', length: 1000000, tail: '' } };
  const turns = [{ id: 'turn', status: 'inProgress', items: [item] }];
  const update = { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 1000000, text: '🙂' }] };
  const next = mergeStreamUpdate(turns, update);
  assert.equal(next[0].items[0].deferredText.tail, '🙂');
  assert.equal(next[0].items[0].text, '预览');
  assert.equal(item.deferredText.tail, '');
  assert.throws(() => mergeStreamUpdate(next, update), StreamBaselineError);
  const second = mergeStreamUpdate(next, { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 1000002, text: '完成' }] });
  assert.equal(second[0].items[0].deferredText.tail, '🙂完成');
});

test('窗口状态更新保留用户加载的较早条目，当前范围的替换仍移除临时条目', () => {
  const earlier = { id: 'earlier', type: 'agentMessage', text: '历史' };
  const turns = [{ id: 'turn', status: 'inProgress', items: [earlier, { id: 'anchor', type: 'agentMessage', text: '窗口首条' }, { id: 'pending', type: 'userMessage' }] }];
  const update = { connection: 'live', thread: { id: 'chat' },
    turns: [{ id: 'turn', status: 'completed', itemsPartial: true, itemOrder: ['anchor', 'confirmed'] }],
    updates: [{ turnId: 'turn', item: { id: 'confirmed', type: 'userMessage', clientId: 'pending' } }],
  };
  const merged = mergeStreamUpdate(turns, update);
  assert.deepEqual(merged[0].items.map(item => item.id), ['earlier', 'anchor', 'confirmed']);
  assert.equal(merged[0].items[0], earlier);
  assert.equal(merged[0].status, 'completed');
  assert.throws(() => mergeStreamUpdate(turns, { ...update, turns: [{ ...update.turns[0], itemOrder: ['confirmed'] }] }), StreamBaselineError);
});

test('长轮次窗口完成只扫描一次顺序表，保留较早历史与官方新顺序', t => {
  const items = Array.from({ length: 2000 }, (_, index) => ({ id: 'item-' + index, type: 'agentMessage', text: '历史' }));
  let orderReads = 0;
  const itemOrder = Array.from({ length: 1000 }, (_, index) => 'item-' + (1999 - index));
  itemOrder.forEach((value, index) => Object.defineProperty(itemOrder, index, { get() { orderReads++; return value; } }));
  const original = { id: 'turn', status: 'inProgress', items };
  const corrected = { ...items[1500], text: '官方最终更正' };
  const merged = mergeStreamUpdate([original], { connection: 'live',
    turns: [{ id: 'turn', status: 'completed', itemsPartial: true, itemOrder }],
    updates: [{ turnId: 'turn', item: corrected }],
  });
  assert.ok(orderReads <= 3000, `窗口顺序表不能被每个历史条目重复扫描，实际读取 ${orderReads} 次`);
  t.diagnostic(`1000条较早历史与1000条完成窗口：顺序表读取 ${orderReads} 次`);
  assert.deepEqual(merged[0].items.map(item => item.id), [...items.slice(0, 1000).map(item => item.id), ...itemOrder]);
  assert.equal(merged[0].items[0], items[0]);
  assert.equal(merged[0].items.find(item => item.id === corrected.id), corrected);
  assert.equal(merged[0].status, 'completed');
  assert.equal(original.items[1500].text, '历史');
});

test('连续紧凑正文复用条目索引，保留历史引用并在坏基线时原子拒绝', () => {
  let idReads = 0;
  const history = Array.from({ length: 7000 }, (_, index) => ({ get id() { idReads++; return 'old-' + index; }, type: 'agentMessage', text: '历史' }));
  let turns = [{ id: 'turn', status: 'inProgress', items: [...history, { id: 'active', type: 'agentMessage', text: '' }] }];
  for (let index = 0; index < 100; index++) {
    turns = mergeStreamUpdate(turns, { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'active', offset: index * 2, text: '🙂' }] });
  }
  assert.equal(idReads, 7000);
  assert.equal(turns[0].items[0], history[0]);
  assert.equal(turns[0].items.at(-1).text, '🙂'.repeat(100));
  assert.throws(() => mergeStreamUpdate(turns, { connection: 'live', textAppends: [
    { turnId: 'turn', itemId: 'active', offset: 200, text: '继续' },
    { turnId: 'turn', itemId: 'missing', offset: 0, text: '缺口' },
  ] }), StreamBaselineError);
  assert.equal(turns[0].items.at(-1).text, '🙂'.repeat(100));
});

test('千轮历史中从正文追加切到状态变化和新轮，审阅与下一次追加沿用各自的轮次位置', () => {
  let reads = 0;
  const history = Array.from({ length: 1000 }, (_, i) => ({ get id() { reads++; return 'old-' + i; }, items: [] }));
  const current = { id: 'current', status: 'inProgress', items: [{ id: 'answer', type: 'agentMessage', text: '' }] };
  const append = { turnId: 'current', itemId: 'answer', offset: 0, text: '甲' };
  const active = mergeStreamUpdate([...history, current], { textAppends: [append] });
  reads = 0;
  const window = { id: 'current', status: 'completed', itemOrder: ['answer'] };
  const completed = mergeStreamUpdate(active, { turns: [window], updates: [],
    textAppends: [{ ...append, offset: 1, text: '乙' }] });
  assert.equal(completed.at(-1).items[0].text, '甲乙');
  assert.equal(active.at(-1).status, 'inProgress');
  const next = { id: 'next', status: 'inProgress', itemOrder: ['reply'] };
  const update = { turns: [next, window], updates: [{ turnId: 'next', item: { id: 'reply', type: 'agentMessage', text: '丙' } }] };
  const withNext = mergeStreamUpdate(completed, update);
  assert.equal(withNext.at(-2), completed.at(-1));
  assert.equal(findStreamEntry(completed, 'next'), undefined);
  assert.equal(findStreamEntry(withNext, 'next'), withNext.at(-1));
  const continued = mergeStreamUpdate(withNext, { textAppends: [{ turnId: 'next', itemId: 'reply', offset: 1, text: '丁' }] });
  assert.equal(continued.at(-1).items[0].text, '丙丁');
  assert.equal(findStreamEntry(continued, 'old-998'), history[998]);
  assert.equal(reads, 0, '轮次状态、追加新轮和原位置查找都不重读旧轮次编号');
});

test('状态更新合并重复轮次时按首次位置保留最后一份正文，新增轮次只占一个位置', () => {
  const first = { id: 'a', items: [] };
  const middle = { id: 'b', items: [] };
  const last = { id: 'a', items: [{ id: 'answer', type: 'agentMessage', text: '正文' }] };
  const next = { id: 'c', status: 'inProgress', itemOrder: [] };
  const merged = mergeStreamUpdate([first, middle, last], {
    turns: [next, { id: 'a', itemOrder: ['answer'] }, { ...next, status: 'completed' }], updates: [],
    textAppends: [{ turnId: 'a', itemId: 'answer', offset: 2, text: '已补齐' }],
  });
  assert.deepEqual(merged.map(turn => turn.id), ['a', 'b', 'c']);
  assert.equal(findStreamEntry(merged, 'a').items[0].text, '正文已补齐');
  assert.equal(findStreamEntry(merged, 'b'), middle);
  assert.equal(findStreamEntry(merged, 'c').status, 'completed');
  assert.equal(last.items[0].text, '正文');
});

test('首次和紧凑追加后的轮末更新复用已读前缀，窗口换序、截尾和更正仍按新内容合并', () => {
  let reads = 0;
  const history = Array.from({ length: 1000 }, (_, index) => ({ get id() { reads++; return 'old-' + index; }, type: 'agentMessage', text: '历史' }));
  const tool = { id: 'tool', type: 'commandExecution' };
  const answer = { id: 'answer', type: 'agentMessage', text: '甲' };
  const append = { turnId: 'turn', itemId: 'answer', offset: 1, text: '乙' };
  const window = { id: 'turn', status: 'completed', itemsPartial: true, itemOrder: ['tool', 'answer'] };
  const update = { connection: 'live', turns: [window], updates: [] };
  const draft = { ...answer, id: 'draft', text: '草稿' };
  const snapshot = [{ id: 'turn', status: 'inProgress', items: [...history, draft, answer] }];
  const first = { ...update, turns: [{ ...window, itemOrder: ['draft', 'answer'] }],
    textAppends: [{ ...append, itemId: 'draft', offset: 2, text: '完' }, append] };
  const merged = mergeStreamUpdate(snapshot, first);
  assert.equal(reads, history.length, '首次两条正文追加与窗口合并只读一遍历史编号');
  assert.equal(merged[0].status, 'completed');
  assert.equal(merged[0].items[0], history[0]);
  assert.deepEqual(merged[0].items.slice(-2).map(item => item.text), ['草稿完', '甲乙']);
  assert.throws(() => mergeStreamUpdate(snapshot, { ...first, textAppends: [
    first.textAppends[0], { ...append, offset: 2 },
  ] }), StreamBaselineError);
  assert.equal(snapshot[0].status, 'inProgress');
  assert.deepEqual(snapshot[0].items.slice(-2).map(item => item.text), ['草稿', '甲']);

  const active = mergeStreamUpdate([{ id: 'turn', status: 'inProgress', items: [...history, tool, answer] }],
    { connection: 'live', textAppends: [append] });
  reads = 0;
  const finished = mergeStreamUpdate(active, update);
  assert.notEqual(finished, active);
  assert.equal(finished[0].status, 'completed');
  assert.equal(active[0].status, 'inProgress');
  assert.equal(finished[0].items, active[0].items);
  assert.equal(mergeStreamUpdate(finished, update), finished);
  assert.equal(reads, 0, '状态变化和重复通知均无需重读窗口之前的条目');

  const completedTool = { ...tool, status: 'completed' };
  const last = { ...update, updates: [{ turnId: 'turn', item: completedTool }],
    textAppends: [{ ...append, offset: 2, text: '🙂' }, { ...append, offset: 4, text: '完' }] };
  const final = mergeStreamUpdate(active, last);
  assert.equal(final[0].status, 'completed');
  assert.equal(final[0].items[0], history[0]);
  assert.equal(final[0].items.at(-2), completedTool);
  assert.equal(final[0].items.at(-1).text, '甲乙🙂完');
  assert.equal(active[0].items.at(-2), tool);
  assert.equal(active[0].items.at(-1).text, '甲乙');
  assert.throws(() => mergeStreamUpdate(final, last), StreamBaselineError);
  const revision = mergeStreamUpdate(final, { ...update, updates: [
    { turnId: 'turn', item: { ...answer, text: '更正' } },
    { turnId: 'turn', item: { id: 'old-0', type: 'agentMessage', text: '窗口之外' } },
  ], textAppends: [{ ...append, offset: 2, text: '后' }] });
  assert.equal(revision[0].items[0], history[0]);
  assert.equal(revision[0].items.at(-1).text, '更正后');
  assert.equal(final[0].items.at(-1).text, '甲乙🙂完');
  assert.equal(reads, 0, '最后一段、无效重发和后续更正都不重读旧条目 ID');

  const reordered = mergeStreamUpdate(active, { ...update, turns: [{ ...window, itemOrder: ['answer', 'tool'] }] });
  assert.deepEqual(reordered[0].items.slice(-2), [{ ...answer, text: '甲乙' }, tool]);
  const trimmed = mergeStreamUpdate(active, { ...update, turns: [{ ...window, itemOrder: ['tool'] }] });
  assert.equal(trimmed[0].items.at(-1), tool);
  const complete = mergeStreamUpdate(active, { ...update, turns: [{ ...window, itemsPartial: false }] });
  assert.deepEqual(complete[0].items, [tool, { ...answer, text: '甲乙' }]);
  const nextTool = { id: 'next', type: 'commandExecution', status: 'inProgress' };
  const expanded = mergeStreamUpdate(active, { ...update,
    turns: [{ ...window, status: 'inProgress', itemOrder: ['next', 'answer', 'tool'] }],
    updates: [{ turnId: 'turn', item: nextTool }, { turnId: 'turn', item: completedTool }] });
  assert.equal(expanded[0].items.length, history.length + 3);
  assert.equal(expanded[0].items[history.length - 1], history.at(-1));
  assert.deepEqual(expanded[0].items.slice(-3), [nextTool, { ...answer, text: '甲乙' }, completedTool]);
  assert.throws(() => mergeStreamUpdate(active, { ...update, turns: [
    { id: 'new', status: 'inProgress', itemOrder: [] }, { ...window, itemOrder: ['next'] }],
    updates: [{ turnId: 'turn', item: nextTool }] }), StreamBaselineError);
  assert.equal(active.length, 1, '后续窗口无法对齐时不把本批新增轮次写回旧数组');
  assert.equal(reads, 0, '换序、截尾、新增工具和无重叠窗口都沿用已读条目的索引');
  const continued = mergeStreamUpdate(expanded, { textAppends: [{ ...append, offset: 2, text: '丙' }] });
  assert.equal(continued[0].items.at(-2).text, '甲乙丙');
  assert.equal(continued[0].items.at(-1), completedTool);
  assert.equal(findStreamEntry(active[0].items, 'tool'), tool);
});

test('部分窗口中旧条目编号重复时，首个重叠处之前的历史只保留一次，正文取最后一份', () => {
  const history = { id: 'earlier', type: 'agentMessage', text: '历史' };
  const original = { id: 'answer', type: 'agentMessage', text: '初稿' };
  const corrected = { ...original, text: '更正' };
  const current = { id: 'turn', items: [history, original, { id: 'pending', type: 'userMessage' }, corrected] };
  const update = {
    turns: [{ id: 'turn', status: 'completed', itemsPartial: true, itemOrder: ['answer'] }], updates: [],
  };
  const merged = mergeStreamUpdate([current], update);
  assert.deepEqual(merged[0].items, [history, corrected]);
  const appended = mergeStreamUpdate([current], { ...update,
    textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 2, text: '后续' }] });
  assert.deepEqual(appended[0].items, [history, { ...original, text: '初稿后续' }]);
  assert.equal(findStreamEntry(current.items, 'answer'), original);
});

test('连续工具输出和正文混合更新复用索引，完成与坏基线保留既有条目', () => {
  let idReads = 0;
  const history = Array.from({ length: 7000 }, (_, index) => ({ get id() { idReads++; return 'old-' + index; }, type: 'agentMessage', text: '历史' }));
  const earlier = { id: 'earlier', status: 'completed', items: [{ id: 'earlier-answer', type: 'agentMessage', text: '上一轮' }] };
  let turns = [earlier, { id: 'turn', status: 'inProgress', items: [...history,
    { id: 'tool', type: 'commandExecution', status: 'inProgress', detailVersion: 'live:connection:0' },
    { id: 'active', type: 'agentMessage', text: '' },
  ] }];
  for (let index = 0; index < 100; index++) {
    turns = mergeStreamUpdate(turns, { connection: 'live',
      updates: [{ turnId: 'turn', item: { id: 'tool', type: 'commandExecution', status: 'inProgress', detailVersion: `live:connection:${index + 1}` } }],
      textAppends: [{ turnId: 'turn', itemId: 'active', offset: index * 2, text: '🙂' }],
    });
  }
  assert.equal(idReads, 7000, '工具和正文混合增量不能每片重新遍历历史条目');
  assert.equal(turns[0], earlier);
  assert.equal(turns[1].items[0], history[0]);
  assert.equal(turns[1].items.at(-1).text, '🙂'.repeat(100));
  const previous = turns;
  const completed = { id: 'tool', type: 'commandExecution', status: 'failed', detailVersion: 'final-output' };
  turns = mergeStreamUpdate(turns, { connection: 'live', updates: [{ turnId: 'turn', item: completed }] });
  assert.equal(idReads, 7000, '独立工具更新继续复用相同索引');
  assert.equal(turns[1].items.at(-2), completed);
  assert.equal(previous[1].items.at(-2).status, 'inProgress');
  assert.throws(() => mergeStreamUpdate(turns, { connection: 'live', updates: [
    { turnId: 'turn', item: { ...completed, status: 'completed' } },
    { turnId: 'turn', item: { id: 'missing', type: 'commandExecution' } },
  ] }), StreamBaselineError);
  assert.equal(turns[1].items.at(-2), completed, '坏基线不修改已读工具状态');
  assert.throws(() => mergeStreamUpdate(turns, { connection: 'live', updates: [{ turnId: 'missing', item: completed }] }), StreamBaselineError);
  const corrected = mergeStreamUpdate(turns, { connection: 'live',
    updates: [{ turnId: 'turn', item: { id: 'active', type: 'agentMessage', text: '更正' } }],
    textAppends: [{ turnId: 'turn', itemId: 'active', offset: 2, text: '🙂' }, { turnId: 'turn', itemId: 'active', offset: 4, text: '继续' }],
  });
  assert.equal(corrected[1].items.at(-1).text, '更正🙂继续', '同批先应用更正，再按顺序追加同条消息');
  assert.equal(turns[1].items.at(-1).text, '🙂'.repeat(100));
});

test('支持版本核对的聊天短暂回前台立即验证，相同基线不重传正文也不重播动效', async t => {
  const f = fixture(t);
  let checks = 0;
  globalThis.fetch = async () => { checks++; return Response.json({ local: true }); };
  f.sources[0].emit('snapshot', { connection: 'live', checkpoint: 'epoch:1:metadata', turns: [{ id: 'turn', items: [] }] });
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  f.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(f.sources.length, 2);
  assert.ok(f.sources[1].url.includes('checkpoint=epoch%3A1%3Ametadata'));
  f.sources[1].emit('ready', { connection: 'live', checkpoint: 'epoch:1:metadata', syncError: null });
  assert.equal(f.snapshots.length, 1);
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(checks, 0, '版本核对无需先请求 session');
  f.threadId.value = 'second';
  await nextTick();
  assert.equal(f.sources[2].url.includes('checkpoint='), false);
});

test('云端重试等待首帧时，焦点和五秒检查不打断传输，真实桌面错误仍可补订阅', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000 });
  const requests = [], sources = [];
  const release = bindRelayDesktop('fixture', 'test', async (url, init) => {
    requests.push(url);
    assert.equal(init.method ?? 'GET', 'GET');
    if (url === '/api/session') return Response.json({ local: true });
    return new Response(new ReadableStream({ start(controller) {
      sources.push({ controller, signal: init.signal, headers: new Headers(init.headers) });
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  t.after(release);
  const f = fixture(t, undefined, true);
  const send = (type, value) => sources.at(-1).controller.enqueue(Buffer.from(
    (value.checkpoint ? 'id: ' + value.checkpoint + '\n' : '') + 'event: ' + type + '\ndata: ' + JSON.stringify(value) + '\n\n'));
  const version = { connection: 'live', checkpoint: 'test:1:meta' };
  send('snapshot', { ...version, thread: { id: 'first' }, turns: [], interactions: [] });
  await settle();
  sources[0].controller.close();
  await settle();
  assert.equal(f.stream.interactionAuthority.value, false);
  t.mock.timers.tick(800); await settle();
  assert.equal(sources[1].headers.get('last-event-id'), version.checkpoint);
  t.mock.timers.tick(5_000); await settle();
  assert.equal(sources.length, 2, '慢首帧不能触发另一条订阅');
  for (const event of ['focus', 'pageshow', 'online']) f.window.dispatchEvent(new Event(event));
  t.mock.timers.tick(1_500); await settle();
  assert.equal(sources.length, 2);
  assert.equal(sources[1].signal.aborted, false);
  assert.equal(requests.filter(url => url === '/api/session').length, 1);
  send('ready', version); await settle();
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.interactionAuthority.value, true);
  send('desktop-error', { message: '桌面同步失败' }); send('heartbeat', {}); await settle();
  t.mock.timers.tick(5_000); await settle();
  assert.equal(sources.length, 3);
  assert.match(requests.at(-1), /checkpoint=test%3A1%3Ameta/);
  t.mock.timers.tick(16_000);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  assert.equal(sources.length, 3, '慢首帧仍在传输时回前台应复用原订阅');
  assert.equal(sources.at(-1).signal.aborted, false);
  send('ready', version); await settle();
  assert.equal(f.stream.status.value, 'connected');
});

test('回前台立即核对且不闪断，重复切换只等同一次核对，慢核对和真断线及时提示', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000 });
  const f = fixture(t);
  const version = { connection: 'live', checkpoint: 'test:1:meta' };
  const toggle = () => {
    f.document.hidden = !f.document.hidden;
    f.document.dispatchEvent(new Event('visibilitychange'));
  };
  f.sources[0].emit('snapshot', { ...version, thread: { id: 'first' }, turns: [], interactions: [] });
  toggle(); t.mock.timers.tick(300); toggle();
  assert.equal(f.stream.status.value, 'checking');
  assert.equal(f.stream.interactionAuthority.value, false);
  toggle(); t.mock.timers.tick(300); toggle();
  assert.equal(f.sources.length, 2);
  f.sources[1].emit('ready', version);
  t.mock.timers.tick(2_000);
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.interactionAuthority.value, true);
  assert.equal(f.snapshots.length, 1);
  toggle(); toggle();
  t.mock.timers.tick(1_500);
  assert.equal(f.stream.status.value, 'connecting');
  assert.equal(f.stream.interactionAuthority.value, false);
  f.sources.at(-1).emit('ready', version);
  toggle(); f.sources.at(-1).fail(); toggle();
  assert.equal(f.stream.status.value, 'connecting');
  assert.equal(f.sources.length, 4);
});

test('短暂断线立即禁止回复，自动恢复不闪提示，持续断线显示一次提示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const snapshot = { thread: { id: 'first' }, turns: [], interactions: [], connection: 'live' };
  const source = f.sources[0];
  source.emit('snapshot', snapshot);
  source.fail();
  assert.equal(f.stream.status.value, 'disconnected');
  assert.equal(f.stream.interactionAuthority.value, false);
  t.mock.timers.tick(800);
  assert.equal(f.stream.showDisconnect.value, false);
  source.emit('snapshot', snapshot);
  t.mock.timers.tick(1500);
  assert.equal(f.stream.showDisconnect.value, false);
  source.emit('desktop-error', { message: '电脑连接中断' });
  t.mock.timers.tick(1500);
  assert.equal(f.stream.showDisconnect.value, true);
  assert.equal(f.stream.error.value, '电脑连接中断');
  source.emit('snapshot', snapshot);
  assert.equal(f.stream.showDisconnect.value, false);
});

test('断线后只有相同的请求检查点或当前实时请求列表恢复响应权', async t => {
  const f = fixture(t);
  const current = f.sources[0], verified = f.stream.interactionAuthority;
  const snapshot = { connection: 'live', thread: { id: 'first' }, turns: [], interactions: [{ id: 'approval' }], checkpoint: 'official:1:requests' };
  current.emit('snapshot', snapshot);
  assert.equal(verified.value, true);
  current.emit('desktop-error', { message: '暂时断线' });
  assert.equal(verified.value, false);
  current.emit('heartbeat', {});
  current.emit('update', { connection: 'live', textAppends: [] });
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(verified.value, false);
  current.emit('ready', { connection: 'live', checkpoint: snapshot.checkpoint });
  assert.equal(verified.value, true);
  current.emit('desktop-error', { message: '再次断线' });
  current.emit('update', { connection: 'live', textAppends: [], checkpoint: 'other:1:unknown' });
  current.emit('ready', { connection: 'live', checkpoint: 'other:1:unknown' });
  assert.equal(verified.value, false);
  assert.equal(f.sources.length, 2);
  assert.ok(!f.sources[1].url.includes('checkpoint='));
  current.emit('snapshot', snapshot);
  assert.equal(verified.value, false, '忽略已经关闭的订阅');
  f.sources[1].emit('snapshot', { ...snapshot, connection: 'history', interactions: [] });
  assert.equal(verified.value, false);
  f.sources[1].emit('snapshot', { ...snapshot, interactions: undefined });
  assert.equal(verified.value, false, '字段缺失也不能确认旧请求已解决');
  f.sources[1].emit('snapshot', { ...snapshot, syncError: '共享连接已经失效' });
  assert.equal(verified.value, false, '保留的旧 live 帧带有连接错误');
  f.sources[1].emit('snapshot', { ...snapshot, thread: { id: 'other' } });
  assert.equal(verified.value, false, '不能使用其他聊天的请求列表');
  f.sources[1].emit('snapshot', { ...snapshot, syncMode: 'desktop-poll' });
  assert.equal(verified.value, 'async');
  f.sources[1].emit('desktop-error', { message: '重新核对原生问题' });
  f.sources[1].emit('ready', { connection: 'live', checkpoint: snapshot.checkpoint });
  assert.equal(verified.value, 'async', '相同检查点只能恢复原有来源');
  f.sources[1].emit('snapshot', snapshot);
  f.sources[1].emit('update', { connection: 'live', thread: { id: 'first' }, turns: [], updates: [], interactions: [] });
  assert.equal(verified.value, true);
  f.authenticated.value = false; await settle();
  assert.equal(verified.value, false);
  f.authenticated.value = true; await settle();
  assert.ok(!f.sources.at(-1).url.includes('checkpoint='));
});

function fixture(t, onUpdate, relay = false) {
  const original = Object.fromEntries(['document', 'window', 'EventSource', 'fetch'].map((key) => [key, globalThis[key]]));
  const document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => relay ? {} : null });
  const window = new EventTarget();
  const sources = [];
  class EventSource extends EventTarget {
    constructor(url) { super(); this.url = url; sources.push(this); }
    close() { this.closed = true; }
    emit(name, value) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(value) })); }
    fail() { this.onerror?.(); }
  }
  Object.assign(globalThis, { document, window, EventSource, fetch: async () => Response.json({ local: true }) });
  const threadId = ref('first');
  const authenticated = ref(true);
  const active = ref(true);
  const snapshots = [];
  const updates = [];
  const queues = [];
  const queueErrors = [];
  let expired = 0;
  const scope = effectScope();
  const stream = scope.run(() => useThreadStream({
    threadId: () => threadId.value, active: () => active.value, authenticated: () => authenticated.value,
    snapshot: (value) => snapshots.push(value), update: (value) => { onUpdate?.(value); updates.push(value); },
    queue: (value, thread) => queues.push({ value, thread }),
    queueError: (message, thread) => queueErrors.push({ message, thread }),
    expired: () => { expired++; authenticated.value = false; },
  }));
  t.after(() => {
    scope.stop();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { scope, stream, document, window, sources, threadId, authenticated, active, snapshots, updates, queues, queueErrors, expired: () => expired };
}

test('增量只更新变化轮次，保留更早历史及正文引用，确认消息后清理临时条目', () => {
  const older = { id: 'older', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: '历史' }] };
  const completed = { id: 'completed', status: 'completed', items: [{ id: 'previous', type: 'agentMessage', text: '上一轮' }] };
  const current = { id: 'current', status: 'inProgress', items: [{ id: 'pending', type: 'userMessage' }] };
  const confirmed = { id: 'confirmed', type: 'userMessage', clientId: 'pending' };
  const update = {
    connection: 'live', thread: { id: 'chat', title: '聊天' },
    turns: [{ id: 'completed', status: 'completed', itemOrder: ['previous'] }, { id: 'current', status: 'inProgress', itemOrder: ['confirmed'] }],
    updates: [{ turnId: 'current', item: confirmed }],
  };
  const merged = mergeStreamUpdate([older, completed, current], update);
  assert.equal(merged[0], older);
  assert.equal(merged[1], completed);
  assert.deepEqual(merged[2].items, [confirmed]);
  const unchanged = mergeStreamUpdate(merged, { ...update, changedFileCount: 2, interactions: [], updates: [] });
  assert.equal(unchanged, merged, '仅文件计数和交互通知变化时保留整份轮次数组');
  assert.equal(unchanged[2], merged[2]);
  const finished = mergeStreamUpdate(unchanged, { ...update, turns: [{ ...update.turns[1], status: 'completed' }], updates: [] });
  assert.notEqual(finished, unchanged);
  assert.equal(unchanged[2].status, 'inProgress');
  assert.equal(finished[2].status, 'completed');
  assert.equal(finished[2].items[0], confirmed);
});

test('文字追加与完整消息混合更新，缺失基线拒绝拼接且不修改旧状态', () => {
  const original = { id: 'answer', type: 'agentMessage', text: '中文🙂' };
  const turns = [{ id: 'turn', status: 'inProgress', items: [original] }];
  const update = { connection: 'live', thread: { id: 'chat' }, turns: [{ id: 'turn', status: 'inProgress', itemOrder: ['answer', 'tool'] }],
    updates: [{ turnId: 'turn', item: { id: 'tool', type: 'commandExecution', status: 'inProgress' } }],
    textAppends: [{ turnId: 'turn', itemId: 'answer', offset: original.text.length, text: '\n新文字' }] };
  const result = mergeStreamUpdate(turns, update);
  assert.equal(result[0].items[0].text, '中文🙂\n新文字');
  assert.equal(result[0].items[1].id, 'tool');
  assert.equal(original.text, '中文🙂');
  assert.throws(() => mergeStreamUpdate(result, update), StreamBaselineError);
  assert.throws(() => mergeStreamUpdate([], update), StreamBaselineError);
  const corrected = mergeStreamUpdate(result, { ...update, textAppends: [], updates: [{ turnId: 'turn', item: { ...original, text: '最终更正' } }] });
  assert.equal(corrected[0].items[0].text, '最终更正');
});

test('追加基线不匹配时关闭旧连接并通过新快照恢复', async (t) => {
  const f = fixture(t, (value) => mergeStreamUpdate([], value));
  const first = f.sources[0];
  first.emit('update', { connection: 'live', textAppends: [{ turnId: 'turn', itemId: 'answer', offset: 512, text: '追加' }] });
  assert.ok(first.closed);
  assert.equal(f.stream.status.value, 'connecting');
  assert.equal(f.updates.length, 0);
  await settle();
  assert.equal(f.sources.length, 2);
  first.emit('snapshot', { connection: 'live', turns: [{ id: 'stale' }] });
  assert.equal(f.snapshots.length, 0);
  const snapshot = { connection: 'live', turns: [{ id: 'turn', items: [{ id: 'answer', type: 'agentMessage', text: '完整正文' }] }] };
  f.sources[1].emit('snapshot', snapshot);
  assert.deepEqual(f.snapshots, [snapshot]);
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.error.value, '');
});

test('首包直接初始化，切换聊天后忽略旧连接，销毁时释放连接和监听', async (t) => {
  const f = fixture(t);
  const first = f.sources[0];
  assert.equal(first.url, '/api/threads/first/events?textAppends=1&compactTextAppends=1&resume=1&items=1&parts=1');
  assert.equal(f.stream.loading.value, true);
  first.emit('snapshot', { connection: 'history', turns: [], nextCursor: 'older' });
  assert.equal(f.stream.loading.value, false);
  assert.equal(f.snapshots[0].nextCursor, 'older');
  f.threadId.value = 'second';
  await nextTick();
  assert.ok(first.closed);
  first.emit('snapshot', { connection: 'live', turns: [{ id: 'stale' }] });
  assert.equal(f.snapshots.length, 1);
  f.sources[1].emit('update', { connection: 'live', turns: [] });
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.updates.length, 1);
  f.scope.stop();
  assert.ok(f.sources[1].closed);
  f.window.dispatchEvent(new Event('pageshow'));
  await settle();
  assert.equal(f.sources.length, 2);
});

test('手机短暂切换保留连接，真实会话过期停止重连并返回登录', async (t) => {
  const f = fixture(t);
  f.sources[0].emit('snapshot', { connection: 'live', turns: [] });
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(f.sources.length, 1);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.equal(f.sources[0].closed, undefined);
  assert.equal(f.sources.length, 1);
  globalThis.fetch = async () => Response.json({ message: '连接过期' }, { status: 401 });
  f.sources[0].fail();
  await settle();
  assert.equal(f.expired(), 1);
  assert.ok(f.sources[0].closed);
  f.window.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(f.sources.length, 1);
});

test('失败历史最多自动补订阅三次，持续失败保留正文，手动恢复不受关闭提示影响', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const first = f.sources[0];
  const turns = [{ id: 'ongoing', items: [{ id: 'answer', type: 'agentMessage', text: '保留的正文' }] }];
  first.emit('snapshot', { connection: 'live', turns });
  first.emit('desktop-error', { message: '聊天同步暂时失败' });
  first.emit('snapshot', { connection: 'history', syncError: '聊天同步暂时失败', turns });
  assert.equal(f.stream.status.value, 'disconnected');
  assert.equal(f.stream.error.value, '聊天同步暂时失败');
  for (let index = 0; index < 12; index++) {
    const current = f.sources.at(-1);
    current.emit('desktop-error', { message: '聊天同步暂时失败' });
    current.emit('snapshot', { connection: 'history', syncError: '聊天同步暂时失败', turns });
    current.emit('heartbeat', {});
    t.mock.timers.tick(15_000);
    await settle();
  }
  assert.equal(f.sources.length, 4, '首次连接加三次补订阅，持续失败不能无限重试');
  assert.deepEqual(f.snapshots.at(-1).turns, turns);
  f.stream.error.value = '';
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(10_000);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  f.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(f.sources.length, 5);
  assert.ok(first.closed);
  first.emit('snapshot', { connection: 'history', syncError: '迟到旧错误', turns: [] });
  assert.equal(f.stream.error.value, '');
  f.sources.at(-1).emit('snapshot', { connection: 'live', syncError: null, turns });
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.error.value, '');
  assert.deepEqual(f.snapshots.at(-1).turns, turns);
});

test('旧端省略同步错误保留断线状态，显式null恢复普通历史且不反复重连', async t => {
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('desktop-error', { message: '旧桌面同步失败' });
  first.emit('snapshot', { connection: 'history', turns: [] });
  assert.equal(f.stream.status.value, 'disconnected');
  assert.equal(f.stream.error.value, '旧桌面同步失败');
  f.stream.error.value = '';
  first.emit('snapshot', { connection: 'history', turns: [] });
  assert.equal(f.stream.status.value, 'disconnected');
  first.emit('snapshot', { connection: 'history', syncError: null, turns: [] });
  assert.equal(f.stream.status.value, 'history');
  assert.equal(f.stream.error.value, '');
  for (const event of ['focus', 'pageshow', 'online']) f.window.dispatchEvent(new Event(event));
  f.stream.resume();
  await settle();
  assert.equal(f.sources.length, 1);
  first.emit('desktop-error', { message: '再次失败' });
  first.emit('update', { connection: 'live', turns: [] });
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.error.value, '');
});

test('失败历史手动重连与切聊天只读恢复，旧流和迟到会话错误不能串入', async t => {
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'history', syncError: '同步失败', turns: [] });
  f.stream.resume();
  f.stream.resume();
  assert.equal(f.sources.length, 2);
  assert.ok(first.closed);
  f.threadId.value = '';
  await nextTick();
  assert.ok(f.sources[1].closed);
  f.threadId.value = 'second';
  await nextTick();
  first.emit('desktop-error', { message: '旧聊天错误' });
  f.sources[1].emit('snapshot', { connection: 'history', syncError: '旧重试错误', turns: [] });
  assert.equal(f.stream.error.value, '');
  f.sources[2].emit('snapshot', { connection: 'live', turns: [] });
  assert.equal(f.stream.status.value, 'connected');
});

test('恢复前台会取消仍在等待的旧登录检查，旧请求不能关闭新连接', async (t) => {
  const f = fixture(t);
  let pendingSignal;
  globalThis.fetch = (_, options) => new Promise((resolve, reject) => {
    pendingSignal = options.signal;
    options.signal.addEventListener('abort', () => reject(new DOMException('取消', 'AbortError')));
  });
  f.sources[0].fail();
  globalThis.fetch = async () => Response.json({ local: true });
  f.window.dispatchEvent(new Event('pageshow'));
  await settle();
  assert.ok(pendingSignal.aborted);
  assert.equal(f.sources.length, 2);
  assert.ok(!f.sources[1].closed);
  assert.equal(f.stream.error.value, '');
});

test('实时快照恢复后取消旧会话检查，迟到的 401 不会退出当前连接', async (t) => {
  const f = fixture(t);
  let reply, signal;
  globalThis.fetch = (_, options) => new Promise(resolve => { reply = resolve; signal = options.signal; });
  const current = f.sources[0];
  current.fail();
  current.emit('snapshot', { connection: 'history', turns: [] });
  assert.equal(signal.aborted, false);
  assert.equal(f.stream.status.value, 'disconnected');
  current.emit('snapshot', { connection: 'live', turns: [{ id: 'latest' }] });
  assert.equal(signal.aborted, true);
  reply(Response.json({ message: '旧会话已过期' }, { status: 401 }));
  await settle();
  assert.equal(f.expired(), 0);
  assert.equal(current.closed, undefined);
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.error.value, '');
});

test('实时更新在超时检查期间恢复后，迟到的检查结果不会重连或覆盖输出状态', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const current = f.sources[0];
  current.emit('snapshot', { connection: 'live', turns: [] });
  for (const response of [Response.json({ local: true }), Response.json({ message: '旧连接失败' }, { status: 503 })]) {
    let reply, signal;
    globalThis.fetch = (_, options) => new Promise(resolve => { reply = resolve; signal = options.signal; });
    t.mock.timers.tick(45_000);
    assert.equal(f.stream.status.value, 'disconnected');
    current.emit('update', { connection: 'live', turns: [] });
    assert.equal(signal.aborted, true);
    reply(response);
    await settle();
    assert.equal(f.sources.length, 1);
    assert.equal(f.stream.status.value, 'connected');
    assert.equal(f.stream.error.value, '');
  }
});

test('收到心跳保持连接，静默断流超过三个周期后重新拉取快照', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'live', turns: [] });
  t.mock.timers.tick(40_000);
  await settle();
  assert.equal(f.sources.length, 1);
  first.emit('heartbeat', {});
  t.mock.timers.tick(40_000);
  await settle();
  assert.equal(f.sources.length, 1);
  t.mock.timers.tick(5_000);
  await settle();
  assert.ok(first.closed);
  assert.equal(f.sources.length, 2);
  f.sources[1].emit('snapshot', { connection: 'live', turns: [{ id: 'latest' }] });
  assert.equal(f.snapshots.at(-1).turns[0].id, 'latest');
});

test('实际断线时后台暂停重试，回前台恢复，旧心跳不覆盖新连接', async (t) => {
  const f = fixture(t);
  let checks = 0;
  globalThis.fetch = async () => { checks++; return Response.json({ local: true }); };
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.sources[0].closed, undefined);
  f.sources[0].fail();
  assert.ok(f.sources[0].closed);
  f.document.hidden = false;
  f.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(checks, 0);
  assert.equal(f.sources.length, 2);
  f.sources[0].emit('snapshot', { connection: 'live', turns: [{ id: 'old' }] });
  assert.equal(f.snapshots.length, 0);
});

test('选图返回和重复焦点事件保留正常连接，不重复请求登录或重建流', async (t) => {
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'live', turns: [] });
  let checks = 0;
  globalThis.fetch = async () => { checks++; return Response.json({ local: true }); };
  f.window.dispatchEvent(new Event('focus'));
  f.window.dispatchEvent(new Event('pageshow'));
  f.window.dispatchEvent(new Event('online'));
  await settle();
  assert.equal(checks, 0);
  assert.equal(f.sources.length, 1);
  assert.equal(first.closed, undefined);
  assert.equal(f.stream.status.value, 'connected');
});

test('后台静默超过三个心跳周期时直接恢复实时流，无需等待登录探测', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  f.sources[0].emit('snapshot', { connection: 'live', turns: [] });
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(45_000);
  assert.equal(f.sources[0].closed, undefined);
  let checks = 0;
  globalThis.fetch = (_, { signal }) => new Promise((_, reject) => {
    checks++;
    signal.addEventListener('abort', () => reject(new DOMException('取消', 'AbortError')));
  });
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('focus'));
  f.window.dispatchEvent(new Event('pageshow'));
  await settle();
  assert.equal(checks, 0);
  assert.equal(f.sources.length, 2);
  f.sources[1].emit('snapshot', { connection: 'live', turns: [] });
  assert.equal(f.stream.status.value, 'connected');
});

test('手机后台静默一个心跳周期后回前台立即补快照，不再等45秒', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'live', turns: [{ id: 'previous' }] });
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(20_000);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  f.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(f.sources.length, 2);
  assert.ok(first.closed);
  assert.deepEqual(f.snapshots.at(-1).turns, [{ id: 'previous' }], '补快照期间保留正文');
  f.sources[1].emit('snapshot', { connection: 'live', turns: [{ id: 'latest' }] });
  first.emit('snapshot', { connection: 'live', turns: [{ id: 'stale' }] });
  assert.deepEqual(f.snapshots.at(-1).turns, [{ id: 'latest' }]);
});

test('手机后台仍收到心跳时保留健康连接，短暂离开也不重复订阅', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'live', turns: [] });
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(20_000);
  first.emit('heartbeat', {});
  t.mock.timers.tick(5_000);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.window.dispatchEvent(new Event('pageshow'));
  await settle();
  assert.equal(f.sources.length, 1);
  assert.equal(first.closed, undefined);
});

test('队列错误与清空只更新队列，正文保持连接且旧聊天事件不能串入', async t => {
  const f = fixture(t);
  const first = f.sources[0];
  first.emit('snapshot', { connection: 'live', turns: [], queue: null, queueError: '初次队列读取失败' });
  first.emit('queue-error', { message: '当前 Codex 版本不支持读取待执行队列' });
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.stream.error.value, '');
  assert.deepEqual(f.queueErrors, [{ message: '当前 Codex 版本不支持读取待执行队列', thread: 'first' }]);
  first.emit('update', { connection: 'live', turns: [] });
  assert.equal(f.updates.length, 1);
  first.emit('queue', null);
  first.emit('queue-error', { message: null });
  assert.deepEqual(f.queues, [{ value: null, thread: 'first' }]);
  assert.equal(f.queueErrors.at(-1).message, null);
  f.threadId.value = 'second';
  await nextTick();
  first.emit('queue-error', { message: '旧聊天错误' });
  first.emit('queue', { revision: 'old', messages: [] });
  assert.equal(f.queueErrors.length, 2);
  assert.equal(f.queues.length, 1);
  const second = f.sources[1];
  f.authenticated.value = false;
  await nextTick();
  second.emit('queue-error', { message: '已注销错误' });
  assert.equal(f.queueErrors.length, 2);
});

test('core 订阅失败但心跳仍通时自动补订阅，恢复后不依赖切换页面', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
  const f = fixture(t);
  const first = f.sources[0];
  const turns = [{ id: 'ongoing', items: [{ id: 'answer', type: 'agentMessage', text: '已收到的正文' }] }];
  first.emit('snapshot', { connection: 'live', turns });
  first.emit('desktop-error', { message: '聊天订阅已结束' });
  first.emit('heartbeat', {});
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(f.sources.length, 2, '传输心跳不能掩盖 core 订阅失败');
  assert.ok(first.closed);
  assert.deepEqual(f.snapshots.at(-1).turns, turns);
  f.sources[1].emit('snapshot', { connection: 'live', turns: [{ id: 'latest', items: [] }] });
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(f.sources.length, 2);
  assert.equal(f.stream.status.value, 'connected');
  assert.equal(f.snapshots.at(-1).turns[0].id, 'latest');
});

test('紧凑工具更新按原 ID 替换并混合正文增量，保留历史顺序和轮次状态', () => {
  const command = { id: 'command', type: 'commandExecution', status: 'inProgress', output: '' };
  const answer = { id: 'answer', type: 'agentMessage', text: '正文' };
  const turns = [{ id: 'old', status: 'completed', items: [] }, { id: 'current', status: 'inProgress', items: [command, answer] }];
  const updated = { ...command, status: 'completed', output: '执行结束' };
  const result = mergeStreamUpdate(turns, { connection: 'live', updates: [{ turnId: 'current', item: updated }],
    textAppends: [{ turnId: 'current', itemId: 'answer', offset: 2, text: '继续' }] });
  assert.equal(result[0], turns[0]);
  assert.equal(result[1].status, 'inProgress');
  assert.deepEqual(result[1].items.map(item => item.id), ['command', 'answer']);
  assert.equal(result[1].items[0], updated);
  assert.equal(result[1].items[1].text, '正文继续');
  assert.equal(command.output, '');
});


test('返回列表关闭正文订阅，隐藏期间无排版更新，重新打开沿检查点恢复', async t => {
  const f = fixture(t); await settle();
  f.sources[0].emit('snapshot', { thread: { id: 'first' }, turns: [], connection: 'live', checkpoint: 'saved-checkpoint' });
  f.active.value = false; await settle();
  assert.equal(f.sources[0].closed, true);
  for (let i = 0; i < 20; i++) f.sources[0].emit('update', { connection: 'live', textAppends: [] });
  assert.equal(f.updates.length, 0);
  f.window.dispatchEvent(new Event('focus')); await settle();
  assert.equal(f.sources.length, 1);
  f.active.value = true; await settle();
  assert.equal(f.sources.length, 2);
  assert.match(f.sources[1].url, /checkpoint=saved-checkpoint/);
  f.sources[1].emit('ready', { connection: 'live', checkpoint: 'saved-checkpoint' });
  assert.equal(f.stream.status.value, 'connected');
});
