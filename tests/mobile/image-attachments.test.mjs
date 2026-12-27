import test from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, nextTick, ref, watchEffect } from 'vue';
import { useImageAttachments } from '../../apps/mobile/src/features/composer/useImageAttachments.ts';

const image = (letter = 'a') => ({ id: letter.repeat(32) + '.png', name: '图片.png', url: '/api/images/' + letter.repeat(32) + '.png', size: 12, type: 'image/png' });
const photo = () => new File([new Uint8Array([1, 2, 3])], '图片.png', { type: 'image/png' });
const unsupported = () => new File(['<svg/>'], 'image.svg', { type: 'image/svg+xml' });

test('切换创建结果后原图片留在原草稿，不自动迁移或覆盖目标图片', async t => {
  let calls = 0;
  const { attachments, key, scope, open } = fixture(t, async () => Response.json(image(++calls === 1 ? 'a' : 'b')));
  await attachments.add([photo()]);
  const preview = attachments.images.value[0].previewUrl;
  key.value = 'created-chat';
  assert.deepEqual(attachments.readyImages(), []);
  await attachments.add([photo()]);
  assert.deepEqual(attachments.readyImages(), [image('b')]);
  key.value = 'chat-a';
  assert.equal(attachments.images.value[0].previewUrl, preview);
  assert.deepEqual(attachments.readyImages(), [image('a')]);
  assert.equal(calls, 2);
  scope.stop();
  const restored = open().attachments;
  assert.deepEqual(restored.readyImages('created-chat'), [image('b')]);
  assert.deepEqual(restored.readyImages('chat-a'), [image('a')]);
});

function fixture(t, respond) {
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved.get(key) || null, setItem: (key, value) => saved.set(key, value),
  } });
  globalThis.fetch = respond;
  const key = ref('chat-a');
  const scopes = [];
  const open = () => { const scope = effectScope(); scopes.push(scope); return { scope, attachments: scope.run(() => useImageAttachments({ draftKey: () => key.value })) }; };
  t.after(() => {
    for (const scope of scopes) scope.stop();
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  });
  return { ...open(), key, saved, open };
}

test('多图上传使用现有认证请求，重开保留已上传图片草稿且按对话分开', async (t) => {
  const requests = [];
  const { attachments, key, scope, open } = fixture(t, async (url, options) => {
    requests.push({ url, options });
    return Response.json(image(requests.length === 1 ? 'a' : 'b'));
  });
  await attachments.add([photo(), photo()]);
  assert.equal(attachments.uploading.value, false);
  assert.equal(attachments.images.value.length, 2);
  assert.ok(attachments.images.value.every(entry => entry.status === 'ready'));
  assert.equal(requests[0].url, '/api/images');
  assert.equal(new Headers(requests[0].options.headers).get('Content-Type'), 'image/png');
  assert.equal(requests[0].options.credentials, 'same-origin');
  assert.ok(requests[0].options.body instanceof File);
  key.value = 'chat-b';
  assert.equal(attachments.images.value.length, 0);
  key.value = 'chat-a';
  const before = attachments.readyImages();
  scope.stop();
  const reopened = open().attachments;
  assert.deepEqual(reopened.readyImages(), before);
  assert.ok(reopened.images.value.every(entry => entry.previewUrl === undefined));
  reopened.clear('chat-a', [before[0].id]);
  assert.deepEqual(reopened.readyImages().map(entry => entry.id), [before[1].id]);
});

test('多图草稿只在可恢复内容改变时同步写入，批量清稿保留未发送图片', async t => {
  let count = 0;
  const { attachments, key, open } = fixture(t, async () => Response.json(image(['a', 'b', 'c'][count++])));
  const writes = [];
  const persist = localStorage.setItem;
  localStorage.setItem = (key, value) => {
    writes.push(JSON.parse(value)['chat-a'] || []);
    persist(key, value);
  };
  await attachments.add([photo()]);
  const first = attachments.images.value[0];
  const name = first.name;
  let reads = 0;
  Object.defineProperty(first, 'name', { get() { reads++; return name; } });
  const adding = attachments.add([photo(), photo()]);
  assert.equal(reads, 1, '同一批预览加入时只扫描一次已有图片');
  await adding;
  assert.deepEqual(writes, [[image('a')], [image('a'), image('b')], [image('a'), image('b'), image('c')]]);
  reads = 0;
  key.value = 'new:empty';
  await attachments.add([unsupported()]);
  assert.match(attachments.error.value, /PNG/);
  attachments.clear();
  assert.equal(attachments.error.value, '');
  assert.equal(reads, 0, '仅改变选图提示不重新序列化其他草稿');
  assert.equal(writes.length, 3);
  key.value = 'chat-a';
  attachments.clear('chat-a', [image('a').id, image('b').id]);
  assert.equal(writes.length, 4);
  assert.deepEqual(open().attachments.readyImages(), [image('c')]);
});

test('首次只上传一张图片也会更新已订阅的界面状态并持久化草稿', async (t) => {
  let complete;
  let visible;
  const { attachments, saved, scope, open } = fixture(t, () => new Promise(resolve => { complete = () => resolve(Response.json(image())); }));
  scope.run(() => watchEffect(() => {
    visible = { uploading: attachments.uploading.value, states: attachments.images.value.map(entry => entry.status) };
  }));
  assert.deepEqual(visible, { uploading: false, states: [] });
  const pending = attachments.add([photo()]);
  await nextTick();
  assert.deepEqual(visible, { uploading: true, states: ['uploading'] });
  complete();
  await pending;
  await nextTick();
  assert.deepEqual(visible, { uploading: false, states: ['ready'] });
  assert.deepEqual(JSON.parse(saved.get('codex-mobile-image-drafts')), { 'chat-a': [image()] });
  scope.stop();
  assert.deepEqual(open().attachments.readyImages(), [image()]);
});

test('上传期间打开的本地图片预览在上传成功后仍有效，移除草稿才回收', async (t) => {
  const readBlob = globalThis.fetch;
  let complete;
  const { attachments, saved } = fixture(t, () => new Promise(resolve => { complete = () => resolve(Response.json(image())); }));
  const pending = attachments.add([photo()]);
  const selectedPreviewUrl = attachments.images.value[0].previewUrl;
  assert.match(selectedPreviewUrl, /^blob:/);
  assert.deepEqual(new Uint8Array(await (await readBlob(selectedPreviewUrl)).arrayBuffer()), new Uint8Array([1, 2, 3]));
  complete();
  await pending;
  const draft = attachments.images.value[0];
  assert.equal(draft.status, 'ready');
  assert.equal(draft.url, image().url);
  assert.equal(draft.previewUrl, selectedPreviewUrl);
  assert.deepEqual(new Uint8Array(await (await readBlob(selectedPreviewUrl)).arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.deepEqual(attachments.readyImages(), [image()]);
  assert.ok(!saved.get('codex-mobile-image-drafts').includes('blob:'));
  assert.ok(!saved.get('codex-mobile-image-drafts').includes('previewUrl'));
  attachments.remove(draft.id);
  await assert.rejects(readBlob(selectedPreviewUrl), TypeError);
});

test('发送清稿只回收已发送图片的预览，剩余图片在卸载时回收', async (t) => {
  const readBlob = globalThis.fetch;
  let calls = 0;
  const { attachments, scope } = fixture(t, async () => Response.json(image(++calls === 1 ? 'a' : 'b')));
  await attachments.add([photo(), photo()]);
  const first = { ...attachments.images.value[0] };
  const second = { ...attachments.images.value[1] };
  attachments.clear('chat-a', [first.id]);
  await assert.rejects(readBlob(first.previewUrl), TypeError);
  assert.equal((await readBlob(second.previewUrl)).status, 200);
  scope.stop();
  await assert.rejects(readBlob(second.previewUrl), TypeError);
});

test('上传失败保留预览，连续重试只上传一次，切换对话不串附件，删除会取消未完成请求', async (t) => {
  let attempts = 0;
  let upload = Promise.withResolvers();
  let signal;
  const { attachments, key } = fixture(t, (_url, options) => {
    attempts++;
    if (attempts === 1) return Promise.resolve(Response.json({ message: '上传失败，请重试' }, { status: 503 }));
    signal = options.signal;
    return upload.promise.then(() => Response.json(image()));
  });
  await attachments.add([photo()]);
  assert.equal(attachments.images.value[0].status, 'error');
  assert.equal(attachments.hasErrors.value, true);
  assert.match(attachments.images.value[0].error, /上传失败/);
  const uploadId = attachments.images.value[0].id;
  const retry = attachments.retry(uploadId);
  const repeated = attachments.retry(uploadId);
  const attemptsWhilePending = attempts;
  assert.equal(attachments.uploading.value, true);
  key.value = 'chat-b';
  assert.equal(attachments.uploading.value, false);
  assert.equal(attachments.hasPendingUploads.value, true);
  upload.resolve();
  await Promise.all([retry, repeated]);
  assert.equal(attemptsWhilePending, 2);
  assert.equal(attempts, 2);
  assert.equal(attachments.images.value.length, 0);
  key.value = 'chat-a';
  assert.equal(attachments.images.value.length, 1);
  assert.deepEqual(attachments.readyImages(), [image()]);
  assert.equal(attachments.hasPendingUploads.value, false);
  upload = Promise.withResolvers();
  const pending = attachments.add([photo()]);
  const last = attachments.images.value.at(-1);
  attachments.remove(last.id);
  assert.equal(signal.aborted, true);
  upload.resolve();
  await pending;
  assert.equal(attachments.images.value.length, 1);
});

test('首张上传时移除待传的第二张，切稿后其余图片仍按原序上传并留在原稿', async t => {
  const readBlob = globalThis.fetch;
  const files = [photo(), photo(), photo(), photo()];
  const firstUpload = Promise.withResolvers();
  const uploads = [];
  const { attachments, key, saved } = fixture(t, async (_url, { body }) => {
    const letter = 'abcd'[files.indexOf(body)];
    uploads.push(letter);
    if (letter === 'a') await firstUpload.promise;
    return Response.json(image(letter));
  });

  const pending = attachments.add(files);
  assert.equal(attachments.images.value.length, 4);
  assert.deepEqual(uploads, ['a']);
  const [first, removed, third, fourth] = attachments.images.value;
  const keptPreviews = [first.previewUrl, third.previewUrl, fourth.previewUrl];
  const removedPreview = removed.previewUrl;
  assert.match(removedPreview, /^blob:/);
  assert.equal((await readBlob(removedPreview)).status, 200);
  attachments.remove(removed.id);
  await assert.rejects(readBlob(removedPreview), TypeError);
  key.value = 'chat-b';
  assert.deepEqual(uploads, ['a']);
  firstUpload.resolve();
  await pending;

  assert.deepEqual(uploads, ['a', 'c', 'd']);
  assert.deepEqual(attachments.images.value, []);
  key.value = 'chat-a';
  assert.deepEqual(attachments.images.value.map(entry => entry.previewUrl), keptPreviews);
  for (const url of keptPreviews) assert.equal((await readBlob(url)).status, 200);
  const expected = [image('a'), image('c'), image('d')];
  assert.deepEqual(attachments.readyImages(), expected);
  assert.deepEqual(JSON.parse(saved.get('codex-mobile-image-drafts')), { 'chat-a': expected });
});

test('退出时多份图片草稿只写一次空表，重新选图后标注仍同步保存', async t => {
  const readBlob = globalThis.fetch;
  let count = 0;
  const { attachments, key, saved } = fixture(t, async () => Response.json(image('abc'[count++])));
  await attachments.add([photo()]);
  const firstPreview = attachments.images.value[0].previewUrl;
  key.value = 'chat-b';
  await attachments.add([photo()]);
  const second = attachments.images.value[0];
  const readName = t.mock.fn(() => image('b').name);
  Object.defineProperty(second, 'name', { get: readName });
  const write = t.mock.method(localStorage, 'setItem');

  attachments.clearAll();
  assert.equal(readName.mock.callCount(), 0, '清第一份草稿时不重新序列化第二份');
  assert.deepEqual(write.mock.calls.map(call => call.arguments), [['codex-mobile-image-drafts', '{}']]);
  await assert.rejects(readBlob(firstPreview), TypeError);
  await assert.rejects(readBlob(second.previewUrl), TypeError);

  await attachments.add([photo()]);
  const notes = [{ x: 10, y: 20, text: '检查这里' }];
  attachments.images.value[0].notes = notes;
  assert.deepEqual(JSON.parse(saved.get('codex-mobile-image-drafts')), { 'chat-b': [{ ...image('c'), notes }] });
});

test('退出清理各稿选图提示和图片，取消后台重试、当前和后续上传', async t => {
  const signals = [];
  const pending = Promise.withResolvers();
  let calls = 0;
  const { attachments, key, saved } = fixture(t, async (_url, options) => {
    calls++;
    if (calls === 1) return Response.json(image());
    if (calls === 2) return Response.json({ message: '上传失败' }, { status: 503 });
    signals.push(options.signal);
    await pending.promise;
    return Response.json(image('b'));
  });
  await attachments.add([photo(), photo(), unsupported()]);
  const failed = attachments.images.value.find(entry => entry.status === 'error');
  assert.match(attachments.error.value, /PNG/);
  const retry = attachments.retry(failed.id);
  key.value = 'chat-b';
  const upload = attachments.add([photo(), photo()]);
  assert.equal(attachments.error.value, '');
  assert.equal(attachments.hasPendingUploads.value, true);
  attachments.clearAll();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
  assert.equal(attachments.hasPendingUploads.value, false);
  pending.resolve();
  await Promise.all([retry, upload]);
  assert.equal(calls, 4);
  assert.equal(attachments.images.value.length, 0);
  key.value = 'chat-a';
  assert.equal(attachments.images.value.length, 0);
  assert.equal(attachments.error.value, '');
  assert.equal(attachments.canReload.value, true);
  assert.equal(saved.get('codex-mobile-image-drafts'), '{}');
});

test('卸载取消当前图片上传后不会启动下一张', async (t) => {
  let calls = 0;
  let complete;
  let signal;
  const { attachments, scope } = fixture(t, (_url, options) => {
    calls++;
    signal = options.signal;
    return new Promise(resolve => { complete = () => resolve(Response.json(image())); });
  });
  const pending = attachments.add([photo(), photo()]);
  scope.stop();
  assert.equal(signal.aborted, true);
  complete();
  await pending;
  assert.equal(calls, 1);
});

test('新聊天的选图提示按项目隔离，同一草稿再次添加只清自己的提示，退出后不保留', async t => {
  let requests = 0;
  const { attachments, key, saved, open } = fixture(t, async () => {
    requests++;
    return Response.json(image());
  });
  key.value = 'new:project-a';
  await attachments.add([unsupported()]);
  assert.match(attachments.error.value, /PNG/);
  key.value = 'new:project-b';
  assert.equal(attachments.error.value, '');
  const large = photo();
  Object.defineProperty(large, 'size', { value: 20 * 1024 * 1024 + 1 });
  await attachments.add([large]);
  assert.match(attachments.error.value, /20 MB/);
  assert.equal(requests, 0);
  assert.equal(saved.size, 0);
  assert.equal(attachments.canReload.value, true);
  key.value = 'created-chat';
  assert.equal(attachments.error.value, '');
  key.value = 'new:project-a';
  assert.match(attachments.error.value, /PNG/);
  await attachments.add([photo()]);
  assert.equal(attachments.error.value, '');
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(saved.get('codex-mobile-image-drafts')), { 'new:project-a': [image()] });
  key.value = 'new:project-b';
  assert.match(attachments.error.value, /20 MB/);
  assert.equal(open().attachments.error.value, '');
  key.value = 'created-chat';
  attachments.clearAll();
  key.value = 'new:project-b';
  assert.equal(attachments.error.value, '');
});

test('达到图片上限只提示所在草稿，移除后再次添加保留未移除的图片和标注', async t => {
  const f = fixture(t, async () => Response.json(image('b')));
  const images = Array.from({ length: 20 }, (_, index) => {
    const id = index.toString(16).padStart(32, '0') + '.png';
    return { ...image(), id, url: '/api/images/' + id };
  });
  images[0].notes = [{ x: 5, y: 17, text: '保留标注' }];
  f.saved.set('codex-mobile-image-drafts', JSON.stringify({ 'chat-a': images }));
  const { attachments } = f.open();
  await attachments.add([photo()]);
  assert.match(attachments.error.value, /20 张/);
  assert.deepEqual(attachments.readyImages(), images);
  f.key.value = 'chat-b';
  assert.equal(attachments.error.value, '');
  f.key.value = 'chat-a';
  assert.match(attachments.error.value, /20 张/);
  attachments.remove(images.at(-1).id);
  await attachments.add([photo()]);
  assert.equal(attachments.error.value, '');
  assert.deepEqual(attachments.readyImages(), [...images.slice(0, -1), image('b')]);
});

test('发送回执只清已提交图片，混合选图的上传和提示仍属于原草稿', async t => {
  let calls = 0;
  const upload = Promise.withResolvers();
  const { attachments, key, saved } = fixture(t, async () => {
    calls++;
    return calls === 1 ? Response.json(image()) : upload.promise;
  });
  await attachments.add([photo()]);
  const submitted = attachments.readyImages().map(entry => entry.id);
  const pending = attachments.add([unsupported(), photo()]);
  assert.match(attachments.error.value, /PNG/);
  assert.equal(attachments.uploading.value, true);
  key.value = 'chat-b';
  attachments.clear('chat-a', submitted);
  assert.equal(attachments.error.value, '');
  assert.equal(attachments.canReload.value, false);
  upload.resolve(Response.json(image('b')));
  await pending;
  assert.equal(calls, 2, '不支持的类型不发请求');
  assert.equal(attachments.error.value, '');
  assert.deepEqual(attachments.readyImages(), []);
  key.value = 'chat-a';
  assert.deepEqual(attachments.readyImages(), [image('b')]);
  assert.equal(attachments.canReload.value, true);
  assert.match(attachments.error.value, /PNG/);
  assert.deepEqual(JSON.parse(saved.get('codex-mobile-image-drafts')), { 'chat-a': [image('b')] });
  attachments.clear();
  assert.equal(attachments.error.value, '');
});

test('旧图片预览失败核对404后标记需重选，刷新保留失效项，其他草稿不受影响', async t => {
  const calls = [];
  const f = fixture(t, async (url, options) => {
    calls.push({ url, method: options.method });
    if (options.method === 'HEAD') return Response.json({ message: '附件不存在' }, { status: 404 });
    return Response.json(image(calls.length === 1 ? 'a' : 'b'));
  });
  await f.attachments.add([photo()]);
  const original = f.attachments.images.value[0];
  f.key.value = 'other';
  await f.attachments.add([photo()]);
  const other = f.attachments.images.value[0];
  const readName = t.mock.fn(() => image('b').name);
  Object.defineProperty(other, 'name', { get: readName });
  f.key.value = 'chat-a';
  await f.attachments.checkPreview(image().id);
  assert.equal(f.attachments.hasErrors.value, true);
  assert.equal(readName.mock.callCount(), 1, '一次失效只序列化一次其他草稿');
  assert.equal(f.attachments.images.value[0], original);
  assert.equal(original.unavailable, true);
  assert.equal(JSON.parse(f.saved.get('codex-mobile-image-drafts'))['chat-a'][0].unavailable, true);
  assert.match(original.error, /移除后重新选择/);
  assert.deepEqual(f.attachments.readyImages(), []);
  assert.equal(calls.at(-1).method, 'HEAD');
  const notes = [{ x: 5, y: 10, text: '保留标注' }];
  other.notes = notes;
  f.scope.stop();
  const reopened = f.open().attachments;
  assert.equal(reopened.images.value[0].unavailable, true);
  assert.equal(reopened.hasErrors.value, true);
  f.key.value = 'other';
  assert.equal(reopened.hasErrors.value, false);
  assert.deepEqual(reopened.readyImages(), [{ ...image('b'), notes }]);
  f.key.value = 'chat-a';
  reopened.remove(image().id);
  assert.equal(reopened.images.value.length, 0);
});

test('后台预览迟到 404 只标记原图失效，前台选图提示与原稿失败图片的重试互不影响', async t => {
  const preview = Promise.withResolvers();
  let uploads = 0;
  const { attachments, key, open } = fixture(t, async (_url, options) => {
    if (options.method === 'HEAD') return preview.promise;
    uploads++;
    if (uploads === 2) return Response.json({ message: '上传失败' }, { status: 503 });
    return Response.json(image(uploads === 1 ? 'a' : 'b'));
  });
  await attachments.add([photo(), photo()]);
  const failedId = attachments.images.value[1].id;
  const checking = attachments.checkPreview(image().id);
  key.value = 'chat-b';
  await attachments.add([unsupported()]);
  const message = attachments.error.value;
  assert.match(message, /PNG/);
  preview.resolve(Response.json({ message: '附件不存在' }, { status: 404 }));
  await checking;
  assert.equal(attachments.error.value, message);
  assert.equal(attachments.hasErrors.value, false);
  assert.equal(attachments.images.value.length, 0);
  assert.equal(attachments.canReload.value, false, '另一张失败图片仍需保留本地文件');

  key.value = 'chat-a';
  assert.equal(attachments.error.value, '');
  const [missing, failed] = attachments.images.value;
  assert.equal(missing.unavailable, true);
  assert.equal(failed.id, failedId);
  assert.equal(failed.status, 'error');
  assert.ok(!failed.unavailable);
  await attachments.retry(missing.id);
  assert.equal(uploads, 2, '失效引用没有本地文件，不能发起上传');
  await attachments.retry(failedId);
  assert.equal(uploads, 3);
  assert.deepEqual(attachments.readyImages(), [image('b')]);
  assert.equal(attachments.hasErrors.value, true);
  assert.equal(attachments.canReload.value, true, '只剩可恢复的失效引用');
  const restored = open().attachments;
  assert.equal(restored.images.value[0].unavailable, true);
  assert.deepEqual(restored.readyImages(), [image('b')]);
  attachments.remove(missing.id);
  assert.equal(attachments.hasErrors.value, false);
  assert.deepEqual(attachments.readyImages(), [image('b')]);
  key.value = 'chat-b';
  assert.equal(attachments.error.value, message);
});

test('预览网络失败不误判文件失效，删除期间迟到404不复活草稿', async t => {
  let mode = 'upload', finish;
  const f = fixture(t, async () => {
    if (mode === 'upload') return Response.json(image());
    if (mode === 'offline') throw new Error('offline');
    return new Promise(resolve => { finish = resolve; });
  });
  await f.attachments.add([photo()]);
  mode = 'offline';
  await f.attachments.checkPreview(image().id);
  assert.equal(f.attachments.images.value[0].status, 'ready');
  mode = 'deferred';
  const pending = f.attachments.checkPreview(image().id);
  f.attachments.remove(image().id);
  finish(Response.json({ message: 'missing' }, { status: 404 }));
  await pending;
  assert.equal(f.attachments.images.value.length, 0);
});

test('跨聊天失败图片保留原File并阻止重载，重试成功后恢复全部上传引用', async t => {
  let calls = 0;
  let retryFile;
  const f = fixture(t, async (_url, options) => {
    calls++;
    if (calls === 1) return Response.json({ message: '模拟上传失败' }, { status: 503 });
    retryFile = options.body;
    return Response.json(image());
  });
  const selected = photo();
  await f.attachments.add([selected]);
  const localId = f.attachments.images.value[0].id;
  f.key.value = 'chat-b';
  assert.equal(f.attachments.hasErrors.value, false);
  assert.equal(f.attachments.hasPendingUploads.value, false);
  assert.equal(f.attachments.canReload.value, false, '失败图的File仍属于另一聊天');
  await f.attachments.add([unsupported()]);
  assert.match(f.attachments.error.value, /PNG/);
  f.key.value = 'chat-a';
  assert.equal(f.attachments.error.value, '', '另一草稿的格式提示不能遮住当前上传失败');
  assert.equal(f.attachments.hasErrors.value, true);
  assert.match(f.attachments.images.value[0].error, /模拟上传失败/);
  await f.attachments.retry(localId);
  assert.equal(f.attachments.hasErrors.value, false);
  f.key.value = 'chat-b';
  assert.match(f.attachments.error.value, /PNG/, '重试上传不清除另一草稿的选择提示');
  f.key.value = 'chat-a';
  assert.equal(retryFile, selected, '重试使用未丢失的原File');
  assert.equal(f.attachments.canReload.value, true);
  assert.equal(f.attachments.saveDrafts(), true);
  f.scope.stop();
  assert.deepEqual(f.open().attachments.readyImages(), [image()]);
  assert.equal(calls, 2);
});

test('全部聊天正在上传时保留页面，已持久化的失效引用允许重载且保留错误', async t => {
  let complete;
  const f = fixture(t, () => new Promise(resolve => { complete = resolve; }));
  const pending = f.attachments.add([photo()]);
  f.key.value = 'chat-b';
  assert.equal(f.attachments.canReload.value, false);
  complete(Response.json(image()));
  await pending;
  assert.equal(f.attachments.canReload.value, true);
  f.key.value = 'chat-a';
  globalThis.fetch = async () => Response.json({ message: '合成图片已失效' }, { status: 404 });
  await f.attachments.checkPreview(image().id);
  assert.equal(f.attachments.hasErrors.value, true);
  assert.equal(f.attachments.canReload.value, true);
  assert.equal(f.attachments.saveDrafts(), true);
  f.scope.stop();
  const reopened = f.open().attachments;
  assert.equal(reopened.images.value[0].unavailable, true);
  assert.equal(reopened.hasErrors.value, true);
  assert.equal(reopened.canReload.value, true);
});

test('图片草稿存储失败不能确认可重载，恢复存储后同一序列化入口保留各聊天引用', async t => {
  let count = 0;
  const f = fixture(t, async () => Response.json(image(++count === 1 ? 'a' : 'b')));
  const persist = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('合成存储配额不足'); };
  await f.attachments.add([photo()]);
  f.key.value = 'chat-b';
  await f.attachments.add([photo()]);
  assert.match(f.attachments.error.value, /保存图片草稿/);
  assert.equal(f.attachments.saveDrafts(), false);
  assert.deepEqual(f.attachments.readyImages(), [image('b')]);
  assert.deepEqual(f.attachments.readyImages('chat-a'), [image('a')]);
  f.key.value = 'new:project';
  assert.match(f.attachments.error.value, /保存图片草稿/);
  await f.attachments.add([unsupported()]);
  assert.match(f.attachments.error.value, /保存图片草稿/, '选图不能清掉全局存储失败');
  localStorage.setItem = persist;
  assert.equal(f.attachments.saveDrafts(), true);
  assert.match(f.attachments.error.value, /PNG/, '存储恢复后仍显示本草稿的选择提示');
  f.key.value = 'chat-b';
  assert.equal(f.attachments.error.value, '');
  assert.deepEqual(JSON.parse(f.saved.get('codex-mobile-image-drafts')), { 'chat-a': [image('a')], 'chat-b': [image('b')] });
  f.scope.stop();
  const reopened = f.open().attachments;
  assert.deepEqual(reopened.readyImages(), [image('b')]);
  assert.deepEqual(reopened.readyImages('chat-a'), [image('a')]);
});

test('图片标注按原图百分比保留，切换聊天不串图，移除图片一并移除标注', async t => {
  const { attachments, key, open } = fixture(t, async () => Response.json(image()));
  await attachments.add([photo()]);
  const notes = [{x: 12.3, y: 99, text: '请检查右边距'}];
  attachments.images.value[0].notes = notes;
  assert.deepEqual(attachments.readyImages()[0].notes, notes);
  key.value = 'another';
  assert.equal(attachments.images.value.length, 0);
  key.value = 'chat-a';
  const restored = open().attachments;
  assert.deepEqual(restored.readyImages()[0].notes, notes);
  restored.remove(image().id);
  assert.deepEqual(open().attachments.readyImages(), []);
});
