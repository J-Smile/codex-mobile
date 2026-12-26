import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { effectScope } from 'vue';
import { useVoiceInput } from '../../apps/mobile/src/features/composer/useVoiceInput.ts';

function fixture(t) {
  let context = 'chat-a';
  let draft = 'A 初始草稿';
  const instances = [];
  const writes = [];
  class Recognition {
    onstart = null;
    onresult = null;
    onerror = null;
    onend = null;
    aborts = 0;
    stopped = false;
    constructor() { instances.push(this); }
    start() {}
    stop() { this.stopped = true; }
    abort() { this.aborts++; }
    result(resultIndex, ...results) {
      this.onresult?.({
        resultIndex,
        results: results.map(({ transcript, isFinal }) => Object.assign([{ transcript }], { isFinal })),
      });
    }
  }
  const scope = effectScope();
  const voice = scope.run(() => useVoiceInput({
    browser: { SpeechRecognition: Recognition, isSecureContext: true },
    contextKey: () => context,
    readDraft: () => draft,
    writeDraft: value => { writes.push(value); draft = value; },
  }));
  t.after(() => scope.stop());
  return {
    voice,
    instances,
    writes,
    draft: () => draft,
    setDraft: value => { draft = value; },
    setContext: value => { context = value; },
  };
}

test('仅收到 input 时先更新草稿再取消语音，迟到回调不能覆盖手动输入', t => {
  const { voice, instances, writes, draft, setDraft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '语音片段', isFinal: false });
  const lateResult = recognition.onresult;
  const lateEnd = recognition.onend;
  const lateError = recognition.onerror;
  setDraft(draft() + '手动输入');
  voice.clear();
  lateResult({ results: [[{ transcript: '迟到语音' }]] });
  lateEnd();
  lateError({ error: 'network' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 初始草稿 语音片段手动输入');
  assert.deepEqual(writes, ['A 初始草稿 语音片段']);
  assert.equal(recognition.aborts, 1);
});

test('组合输入开始先取消语音，迟到回调不能改写组合中的草稿或打断下一次听写', t => {
  const { voice, instances, writes, draft, setDraft } = fixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: '语音片段', isFinal: false });
  const { onresult: lateResult, onerror: lateError, onend: lateEnd } = first;
  const spoken = 'A 初始草稿 语音片段';

  voice.clear(); // compositionstart 先取消，此时输入框尚未提交候选词。
  assert.equal(first.aborts, 1);
  assert.equal(voice.busy.value, false);
  lateResult({ results: [[{ transcript: '迟到补全' }]] });
  assert.equal(draft(), spoken);
  voice.clear(); // beforeinput
  lateError({ error: 'network' });
  lateEnd();
  assert.equal(voice.error.value, '');
  assert.deepEqual(writes, [spoken]);

  // compositionend 先更新 v-model，再由 input 通知主页面。
  const edited = spoken + '组合词';
  setDraft(edited);
  voice.clear();
  lateResult({ results: [[{ transcript: '确认后迟到' }]] });
  assert.equal(first.aborts, 1);
  assert.equal(draft(), edited);

  assert.equal(voice.start(), true);
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '旧听写重复' }]] });
  lateEnd();
  lateError({ error: 'not-allowed' });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(voice.error.value, '');
  second.result(0, { transcript: '继续听写', isFinal: true });
  assert.deepEqual(writes, [spoken, edited + ' 继续听写']);
  assert.equal(draft(), edited + ' 继续听写');
});

test('切换到另一草稿再回原聊天时，旧会话回调不能重复插入', t => {
  const { voice, instances, draft, setDraft, setContext } = fixture(t);
  voice.start();
  const first = instances[0];
  first.onstart();
  first.result(0, { transcript: 'A 语音', isFinal: true });
  const lateResult = first.onresult;
  const lateEnd = first.onend;
  const lateError = first.onerror;

  setContext('chat-b');
  voice.clear();
  setDraft('B 用户输入');
  setContext('chat-a');
  voice.clear();
  setDraft('A 返回后的新输入');
  lateResult({ results: [[{ transcript: 'A 迟到重复' }]] });
  lateEnd();
  lateError({ error: 'not-allowed' });
  assert.equal(voice.busy.value, false);
  assert.equal(voice.error.value, '');
  assert.equal(draft(), 'A 返回后的新输入');

  voice.start();
  const second = instances[1];
  second.onstart();
  lateResult({ results: [[{ transcript: '旧会话再次重复' }]] });
  assert.equal(voice.phase.value, 'listening');
  assert.equal(draft(), 'A 返回后的新输入');
});

test('主动结束等待中隐藏页面，回前台编辑不受迟到结果和超时影响', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 只复用主页面的可见性回调和事件注册，连接重试用模拟函数替代。
  const app = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8');
  const visibility = app.match(/^function onPageVisibility\(\) \{[\s\S]*?^\}/m)[0];
  const listeners = app.match(/^[ \t]*(?:document|window)\.addEventListener\('(?:visibilitychange|pagehide|pageshow)', .+\);/gm);

  for (const [hide, show] of [['visibilitychange', 'visibilitychange'], ['pagehide', 'pageshow']]) {
    const { voice, instances, writes, draft, setDraft } = fixture(t);
    const document = new EventTarget();
    const window = new EventTarget();
    const retryDesktopConnection = t.mock.fn();
    vm.runInNewContext([visibility, ...listeners].join('\n'), {
      document, window, voice, retryDesktopConnection, operationCheck: undefined, previewRefresh: { value: 0 },
    });
    const target = hide === 'pagehide' ? window : document;
    voice.start();
    const recognition = instances[0];
    recognition.onstart();
    recognition.result(0, { transcript: '已有片段', isFinal: false });
    voice.stop();
    assert.equal(recognition.stopped, true);
    assert.equal(voice.phase.value, 'stopping');
    const { onresult: lateResult, onerror: lateError, onend: lateEnd } = recognition;
    const spoken = 'A 初始草稿 已有片段';

    document.hidden = hide === 'visibilitychange';
    target.dispatchEvent(new Event(hide));
    assert.equal(voice.busy.value, false, hide);
    assert.equal(recognition.aborts, 1, hide);
    lateResult({ results: [[{ transcript: '后台补全' }]] });
    assert.equal(draft(), spoken);

    document.hidden = false;
    target.dispatchEvent(new Event(show));
    assert.equal(retryDesktopConnection.mock.callCount(), 1, show);
    assert.equal(instances.length, 1);
    setDraft(draft() + '，回来继续写');
    lateResult({ results: [[{ transcript: '前台补全' }]] });
    lateError({ error: 'network' });
    lateEnd();
    t.mock.timers.tick(5_001);
    assert.equal(voice.busy.value, false);
    assert.equal(voice.error.value, '');
    assert.equal(draft(), spoken + '，回来继续写');
    assert.deepEqual(writes, [spoken]);
  }
});

test('听写中撤销权限后保留已写草稿，迟到 end 和结果只清理旧状态', t => {
  const { voice, instances, draft } = fixture(t);
  voice.start();
  const recognition = instances[0];
  recognition.onstart();
  recognition.result(0, { transcript: '已录入内容', isFinal: true });
  const lateEnd = recognition.onend;
  const lateResult = recognition.onresult;
  voice.stop();
  assert.equal(voice.phase.value, 'stopping');
  recognition.onerror({ error: 'not-allowed' });
  assert.equal(voice.busy.value, false);
  assert.match(voice.error.value, /麦克风|语音识别/);
  assert.equal(draft(), 'A 初始草稿 已录入内容');
  assert.equal(recognition.onstart, null);
  assert.equal(recognition.onresult, null);
  assert.equal(recognition.onerror, null);
  assert.equal(recognition.onend, null);
  lateResult({ results: [[{ transcript: '迟到内容' }]] });
  lateEnd();
  assert.equal(voice.busy.value, false);
  assert.equal(draft(), 'A 初始草稿 已录入内容');
});
