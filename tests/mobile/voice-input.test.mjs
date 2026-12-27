import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { computed, effectScope } from 'vue';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';
import { trackTransitionTimers } from '../fixtures/voice-input.mjs';

function fixture(t, options = {}) {
  let context = 'chat-a';
  let draft = '原有草稿';
  const instances = [];
  const writes = [];
  class Recognition {
    onstart = null;
    onresult = null;
    onerror = null;
    onend = null;
    aborted = false;
    stopped = false;
    constructor() { instances.push(this); }
    start() {
      if (options.startThrows) throw new Error('start failed');
      options.onStart?.(this);
    }
    stop() { this.stopped = true; options.onStop?.(this); }
    abort() { this.aborted = true; }
    result(...texts) { this.onresult?.({ results: texts.map((transcript) => [{ transcript }]) }); }
    resultAt(resultIndex, ...results) {
      this.onresult?.({
        resultIndex,
        results: results.map(result => typeof result === 'string'
          ? [{ transcript: result }]
          : Object.assign([{ transcript: result.transcript }], { isFinal: result.isFinal })),
      });
    }
  }
  const scope = effectScope();
  const voice = scope.run(() => useVoiceInput({
    browser: options.unsupported ? {} : { SpeechRecognition: Recognition, isSecureContext: options.secure !== false },
    contextKey: () => context,
    readDraft: () => draft,
    writeDraft: (value) => { writes.push(value); draft = value; },
  }));
  t.after(() => scope.stop());
  return { voice, instances, writes, draft: () => draft, setDraft: value => { draft = value; }, changeContext: () => { context = 'chat-b'; }, setContext: value => { context = value; }, dispose: () => scope.stop() };
}

function assertListenersReleased(recognition) {
  assert.equal(recognition.onstart, null);
  assert.equal(recognition.onresult, null);
  assert.equal(recognition.onerror, null);
  assert.equal(recognition.onend, null);
}

test('语音临时结果整体替换，保留原草稿并避免重复片段', (t) => {
  const { voice, instances, draft } = fixture(t);
  assert.equal(voice.start(), true);
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('打开');
  assert.equal(draft(), '原有草稿 打开');
  recognition.result('打开页面');
  assert.equal(draft(), '原有草稿 打开页面');
  recognition.result('打开页面', '查看结果');
  assert.equal(draft(), '原有草稿 打开页面查看结果');
  voice.stop();
  assert.equal(voice.phase.value, 'stopping');
  recognition.result('打开页面', '查看结果。');
  recognition.onend();
  assert.equal(voice.busy.value, false);
  assert.equal(draft(), '原有草稿 打开页面查看结果。');
});

test('重复识别结果只写回一次，停止后按实际草稿续期且不覆盖新稿', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances, writes, draft, setDraft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('重复片段');
  recognition.result('重复片段');
  assert.deepEqual(writes, ['原有草稿 重复片段']);

  voice.stop();
  recognition.result('重复片段');
  assert.equal(draft(), '原有草稿 重复片段');
  t.mock.timers.tick(4_000);
  setDraft('更新后的正文');
  recognition.result('重复片段');
  t.mock.timers.tick(1_000);
  assert.equal(voice.phase.value, 'stopping');
  recognition.onend();
  assert.equal(voice.busy.value, false);
  assert.deepEqual(writes, ['原有草稿 重复片段']);
  assert.equal(draft(), '更新后的正文');
});

test('连续识别按变化索引保留最终片段，避免重新读取未变化历史', (t) => {
  const { voice, instances, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.resultAt(0, { transcript: '打开', isFinal: false });
  assert.equal(draft(), '原有草稿 打开');
  recognition.resultAt(0, { transcript: '打开页面', isFinal: true });
  assert.equal(draft(), '原有草稿 打开页面');

  let unchangedReads = 0;
  const unchanged = new Proxy(Object.assign([{ transcript: '打开页面' }], { isFinal: true }), {
    get(target, property, receiver) {
      if (property === '0') unchangedReads++;
      return Reflect.get(target, property, receiver);
    },
  });
  recognition.onresult?.({
    resultIndex: 1,
    results: { length: 2, 0: unchanged, 1: Object.assign([{ transcript: '查看' }], { isFinal: false }) },
  });
  assert.equal(unchangedReads, 0);
  assert.equal(draft(), '原有草稿 打开页面查看');
  recognition.resultAt(1,
    { transcript: '打开页面', isFinal: true },
    { transcript: '查看结果', isFinal: true },
  );
  assert.equal(draft(), '原有草稿 打开页面查看结果');
});

test('稳定前缀后的临时片段缩短再整体修订，旧尾部不残留且重复快照不重写', t => {
  const { voice, instances, draft, writes } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  const retained = [
    { transcript: '打开', isFinal: true },
    { transcript: '项目', isFinal: false },
  ];
  recognition.resultAt(0, ...retained, { transcript: '设置', isFinal: false });
  recognition.resultAt(retained.length, ...retained);
  assert.equal(draft(), '原有草稿 打开项目');
  recognition.resultAt(retained.length, ...retained);

  recognition.result('查看', '日志');
  assert.equal(draft(), '原有草稿 查看日志');
  recognition.result('查看', '日志');
  assert.deepEqual(writes, [
    '原有草稿 打开项目设置',
    '原有草稿 打开项目',
    '原有草稿 查看日志',
  ]);
});

test('变化索引回退修订已缓存的临时片段，再次追加时只保留修订后的前缀', t => {
  const { voice, instances, writes } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  const prefix = { transcript: '查看', isFinal: true };
  recognition.resultAt(0, prefix, '今天');
  recognition.resultAt(2, prefix, '今天', '的日志');
  recognition.resultAt(1, prefix, '昨天', '的日志');
  recognition.resultAt(3, prefix, '昨天', '的日志', '详情');
  assert.deepEqual(writes, [
    '原有草稿 查看今天',
    '原有草稿 查看今天的日志',
    '原有草稿 查看昨天的日志',
    '原有草稿 查看昨天的日志详情',
  ]);
});

test('重复开始不会并发录音，取消后旧回调不能覆盖新对话', (t) => {
  const { voice, instances, draft, changeContext } = fixture(t);
  voice.start();
  assert.equal(voice.start(), false);
  assert.equal(instances.length, 1);
  const recognition = instances[0];
  const oldResult = recognition.onresult;
  recognition.result('第一段');
  changeContext();
  voice.clear();
  assert.equal(recognition.aborted, true);
  oldResult({ results: [[{ transcript: '迟到的结果' }]] });
  assert.equal(draft(), '原有草稿 第一段');
  voice.start();
  oldResult({ results: [[{ transcript: '再次迟到' }]] });
  assert.equal(draft(), '原有草稿 第一段');
});

test('切换会话后迟到的启动或结果回调会释放旧识别，不占用新草稿', (t) => {
  const { voice, instances, draft, changeContext } = fixture(t);
  voice.start();
  const recognition = instances[0];
  const oldStart = recognition.onstart;
  const oldResult = recognition.onresult;
  changeContext();
  oldStart();
  assert.equal(voice.busy.value, false);
  assert.equal(recognition.aborted, true);
  assert.equal(recognition.onstart, null);
  assert.equal(recognition.onresult, null);
  oldResult({ results: [[{ transcript: '旧会话的文字' }]] });
  assert.equal(draft(), '原有草稿');

  voice.start();
  const next = instances[1];
  next.onstart();
  next.result('新会话的文字');
  assert.equal(draft(), '原有草稿 新会话的文字');
});

test('听写中切换会话时，迟到结果会主动中止旧识别并保留草稿', (t) => {
  const { voice, instances, draft, setContext } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('当前会话');
  setContext('chat-b');
  const lateResult = recognition.onresult;
  lateResult({ results: [[{ transcript: '旧会话补全' }]] });
  assert.equal(voice.busy.value, false);
  assert.equal(recognition.aborted, true);
  assert.equal(recognition.onresult, null);
  assert.equal(draft(), '原有草稿 当前会话');
});

test('切换会话后主动结束也直接释放旧识别', (t) => {
  const { voice, instances, setContext } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  setContext('chat-b');
  voice.stop();
  assert.equal(voice.busy.value, false);
  assert.equal(recognition.aborted, true);
  assert.equal(recognition.onend, null);
});

test('手动输入会打断语音，保留新草稿并拒绝迟到结果', (t) => {
  const { voice, instances, draft, setDraft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('语音草稿');
  const lateResult = recognition.onresult;
  setDraft('用户手动输入');
  voice.clear();
  assert.equal(recognition.aborted, true);
  lateResult({ results: [[{ transcript: '迟到语音' }]] });
  assert.equal(draft(), '用户手动输入');
});

test('权限和网络失败释放识别状态，草稿保留且可重试', (t) => {
  const { voice, instances, draft } = fixture(t, { secure: false });
  voice.start();
  instances[0].onerror({ error: 'not-allowed' });
  assert.equal(voice.busy.value, false);
  assert.match(voice.error.value, /HTTPS/);
  assert.equal(draft(), '原有草稿');
  assert.equal(voice.start(), true);
  instances[1].onerror({ error: 'network' });
  assert.match(voice.error.value, /连接失败/);
  assert.equal(voice.busy.value, false);
});

test('不支持的浏览器和启动异常不影响文字输入', (t) => {
  const unsupported = fixture(t, { unsupported: true });
  assert.equal(unsupported.voice.start(), false);
  assert.match(unsupported.voice.error.value, /键盘/);
  assert.equal(unsupported.draft(), '原有草稿');

  const timers = trackTransitionTimers(t);
  const options = { startThrows: true };
  const { voice, instances, draft, writes, setDraft } = fixture(t, options);
  assert.equal(voice.start(), false);
  assert.equal(voice.busy.value, false);
  assert.match(voice.error.value, /未能启动/);
  assert.equal(timers.size, 0);
  const failed = instances[0];
  assert.equal(failed.aborted, true);
  assertListenersReleased(failed);
  assert.equal(draft(), '原有草稿');
  assert.deepEqual(writes, []);

  setDraft('手动补写');
  options.startThrows = false;
  assert.equal(voice.start(), true);
  assert.equal(voice.error.value, '');
  assert.deepEqual([...timers.values()], [15_000]);
  instances[1].result('重试成功');
  assert.equal(timers.size, 0);
  assert.equal(draft(), '手动补写 重试成功');
  assert.deepEqual(writes, ['手动补写 重试成功']);
});

const app = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
const toggle = app.match(/^function toggleVoice\(\) \{[\s\S]*?^\}/m)[0];
const voiceButton = app.match(/<button\b[^>]*v-if="!voiceInMenu"[^>]*>/)[0];
const voiceClickHandler = voiceButton.match(/@click="(\w+)"/)[1];

test('语音按钮和窄栏菜单同步启动失败后回焦保留提示，手动编辑只清语音错误', t => {
  const notice = app.match(/^const voiceNotice = [\s\S]*?;/m)[0];
  const menu = app.match(/<button\b[^>]*v-if="voiceInMenu"[^>]*@click="([^"]+)"/)[1];
  const editor = app.match(/<PlainTextInput\b[^>]*ref="composer"[^>]*>/)[0];
  const focusHandler = editor.match(/@focus="voice\.(\w+)"/)[1];
  const beforeInput = editor.match(/@beforeinput="voice\.(\w+)"/)[1];

  for (const [click, options, expected] of [
    [voiceClickHandler + '()', { unsupported: true }, /不支持/],
    [menu, { startThrows: true }, /未能启动/],
    [menu, { onStart: recognition => recognition.onerror({ error: 'network' }) }, /连接失败/],
  ]) {
    const { voice, draft, writes } = fixture(t, options);
    // 模拟输入框同步触发实际绑定的 focus，保留页面上的附件错误。
    const focus = t.mock.fn(() => voice[focusHandler]());
    const page = {
      voice, computed, composerMenu: click === menu, composer: { value: { blur() {}, focus } },
      attachments: { error: { value: '图片上传失败' } },
    };
    const voiceNotice = vm.runInNewContext([toggle, notice, click, 'voiceNotice'].join('\n'), page);
    assert.equal(page.composerMenu, false);
    assert.equal(focus.mock.callCount(), 1);
    assert.equal(voice.busy.value, false);
    assert.match(voiceNotice.value, expected);
    assert.equal(page.attachments.error.value, '图片上传失败');
    voice[beforeInput]();
    assert.equal(voiceNotice.value, '');
    assert.equal(page.attachments.error.value, '图片上传失败');
    assert.equal(draft(), '原有草稿');
    assert.deepEqual(writes, []);
  }

  // 同一焦点入口在听写中仍须立即中止识别，不能等到开始键入。
  const { voice, instances, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('已识别');
  const lateResult = recognition.onresult;
  voice[focusHandler]();
  assert.equal(recognition.aborted, true);
  assert.equal(voice.busy.value, false);
  lateResult({ results: [[{ transcript: '迟到补全' }]] });
  assert.equal(draft(), '原有草稿 已识别');
});

test('结束听写后再次点击语音按钮取消等待，保留最后补全且不重复停止', t => {
  const timers = trackTransitionTimers(t);
  const onStop = t.mock.fn();
  const { voice, instances, writes, draft } = fixture(t, { onStop });
  const labelSource = app.match(/^const voiceButtonLabel = [\s\S]*?;/m)[0];
  const labelBinding = voiceButton.match(/:aria-label="(\w+)"/)[1];
  const { click, label } = vm.runInNewContext(
    [toggle, labelSource, `({ click: ${voiceClickHandler}, label: ${labelBinding} })`].join('\n'),
    { voice, computed, composer: { value: { blur() {} } } },
  );

  click();
  const recognition = instances[0];
  recognition.result('临时文字');
  assert.equal(label.value, '结束语音输入');
  click();
  assert.equal(onStop.mock.callCount(), 1);
  assert.equal(label.value, '取消语音等待');
  recognition.result('最后补全');
  const lateResult = recognition.onresult;
  assert.deepEqual([...timers.values()], [5_000]);

  click();
  assert.equal(onStop.mock.callCount(), 1);
  assert.equal(recognition.aborted, true);
  assertListenersReleased(recognition);
  assert.equal(timers.size, 0);
  assert.equal(label.value, '语音输入');
  lateResult({ results: [[{ transcript: '取消后迟到' }]] });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), '原有草稿 最后补全');
  assert.deepEqual(writes, ['原有草稿 临时文字', '原有草稿 最后补全']);
});

test('启动没有任何回调时释放输入，保留草稿，迟到回调不能影响重试', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances, draft } = fixture(t);
  assert.equal(voice.start(), true);
  const pending = instances[0];
  const oldStart = pending.onstart;
  const oldResult = pending.onresult;
  const oldEnd = pending.onend;
  t.mock.timers.tick(14_999);
  assert.equal(voice.phase.value, 'starting');
  t.mock.timers.tick(1);
  assert.equal(voice.busy.value, false);
  assert.equal(pending.aborted, true);
  assert.equal(draft(), '原有草稿');
  assert.match(voice.error.value, /启动超时/);

  assert.equal(voice.start(), true);
  oldStart();
  oldResult({ results: [[{ transcript: '旧会话的文字' }]] });
  oldEnd();
  assert.equal(voice.phase.value, 'starting');
  assert.equal(draft(), '原有草稿');
  assert.equal(voice.error.value, '');
  instances[1].onstart();
  instances[1].result('重新识别');
  assert.equal(draft(), '原有草稿 重新识别');
});

test('开始事件或实际识别结果解除启动等待，不限制正常听写时长', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const startedBy of ['start', 'result']) {
    const { voice, instances } = fixture(t);
    voice.start();
    t.mock.timers.tick(14_000);
    const recognition = instances[0];
    if (startedBy === 'start') recognition.onstart();
    else recognition.result('已开始识别');
    assert.equal(voice.phase.value, 'listening');
    t.mock.timers.tick(60_000);
    assert.equal(voice.phase.value, 'listening');
    assert.equal(recognition.aborted, false);
    assert.equal(voice.error.value, '');
    voice.clear();
  }
});

test('结束缺少确认时保留最终文字；仍有识别结果会延长等待', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result('暂时结果');
  voice.stop();
  assert.equal(recognition.stopped, true);
  t.mock.timers.tick(4_000);
  recognition.result('最后补全的结果。');
  recognition.onstart();
  assert.equal(voice.phase.value, 'stopping');
  t.mock.timers.tick(4_000);
  recognition.result('最后补全的结果。');
  t.mock.timers.tick(999);
  assert.equal(voice.phase.value, 'stopping');
  t.mock.timers.tick(1);
  assert.equal(voice.busy.value, false);
  assert.equal(recognition.aborted, true);
  assert.equal(draft(), '原有草稿 最后补全的结果。');
  assert.match(voice.error.value, /结束确认超时.*已保留/);
});

test('同步开始、结束与错误回调不会遗留计时器或误报启动成功', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances } = fixture(t, {
    onStart: (recognition) => recognition.onstart(),
    onStop: (recognition) => recognition.onend(),
  });
  assert.equal(voice.start(), true);
  assert.equal(voice.phase.value, 'listening');
  t.mock.timers.tick(60_000);
  assert.equal(voice.busy.value, true);
  voice.stop();
  assert.equal(voice.busy.value, false);
  assert.equal(instances[0].aborted, false);
  assert.equal(voice.start(), true);
  t.mock.timers.tick(60_000);
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  voice.clear();

  const failed = fixture(t, { onStart: (recognition) => recognition.onerror({ error: 'network' }) });
  assert.equal(failed.voice.start(), false);
  t.mock.timers.tick(60_000);
  assert.equal(failed.voice.busy.value, false);
  assert.match(failed.voice.error.value, /连接失败/);
});

test('停止识别同步抛错时释放计时与监听，保留临时稿且旧回调不干扰立即重试', t => {
  const timers = trackTransitionTimers(t);
  let timersAtStop;
  const { voice, instances, writes, draft } = fixture(t, {
    onStop() {
      timersAtStop = [...timers.values()];
      throw new Error('stop failed');
    },
  });
  voice.start();
  const first = instances[0];
  first.onstart();
  first.resultAt(0, { transcript: '临时文字', isFinal: false });
  const { onstart: lateStart, onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  voice.stop();

  assert.deepEqual(timersAtStop, [5_000]);
  assert.equal(timers.size, 0);
  assert.equal(voice.phase.value, 'idle');
  assert.equal(first.aborted, true);
  assertListenersReleased(first);
  assert.equal(draft(), '原有草稿 临时文字');

  assert.equal(voice.start(), true);
  const [retryTimer] = timers.keys();
  lateStart();
  lateResult({ results: [[{ transcript: '迟到终稿' }]] });
  lateError({ error: 'network' });
  lateEnd();
  assert.deepEqual([...timers], [[retryTimer, 15_000]]);
  assert.equal(voice.phase.value, 'starting');
  assert.equal(voice.error.value, '');
  assert.deepEqual(writes, ['原有草稿 临时文字']);

  instances[1].result('接着说');
  assert.equal(voice.phase.value, 'listening');
  assert.equal(timers.size, 0);
  assert.equal(draft(), '原有草稿 临时文字 接着说');
  assert.deepEqual(writes, ['原有草稿 临时文字', '原有草稿 临时文字 接着说']);
});

test('自然结束后释放识别监听，迟到回调不会再次写入草稿', (t) => {
  const { voice, instances, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  const lateResult = recognition.onresult;
  recognition.onstart();
  recognition.result('已完成');
  recognition.onend();
  assert.equal(voice.busy.value, false);
  assertListenersReleased(recognition);
  lateResult({ results: [[{ transcript: '迟到文字' }]] });
  assert.equal(draft(), '原有草稿 已完成');
});

test('手动取消启动、清理上下文和卸载都清除等待并保留草稿', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { voice, instances, draft, changeContext, dispose } = fixture(t);
  voice.start();
  voice.stop();
  assert.equal(voice.busy.value, false);
  assert.equal(instances[0].aborted, true);
  t.mock.timers.tick(14_000);

  voice.start();
  t.mock.timers.tick(1_000);
  assert.equal(voice.phase.value, 'starting');
  changeContext();
  voice.clear();
  t.mock.timers.tick(60_000);
  assert.equal(voice.error.value, '');
  assert.equal(voice.busy.value, false);

  voice.start();
  dispose();
  t.mock.timers.tick(60_000);
  assert.equal(instances[2].aborted, true);
  assert.equal(voice.error.value, '');
  assert.equal(voice.busy.value, false);
  assert.equal(draft(), '原有草稿');
});
