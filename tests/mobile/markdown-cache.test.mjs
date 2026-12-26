import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { cacheMarkdownInlines } from '../../apps/mobile/src/features/conversation/preview/markdownCache.ts';

test('MdPreview 的全文行信息随续写变化时，已完成段落仍命中行内缓存', () => {
  const md = new MarkdownIt({ html: true, breaks: true, linkify: true });
  const reference = new MarkdownIt({ html: true, breaks: true, linkify: true });
  let parsed = 0;
  const inline = md.inline.parse.bind(md.inline);
  md.inline.parse = (...args) => { parsed++; return inline(...args); };
  cacheMarkdownInlines(md);
  const prefix = Array.from({ length: 80 }, (_, i) => `段落 ${i} ` + '**中文🙂** 和链接 https://example.test 。'.repeat(10)).join('\n\n');
  for (let i = 0; i < 16; i++) {
    const source = prefix + '\n\n' + '正在续写 '.repeat(i + 1);
    const environment = { srcLines: source.split('\n') };
    assert.equal(md.render(source, environment), reference.render(source, { srcLines: source.split('\n') }));
    assert.deepEqual(environment.srcLines, source.split('\n'), '围栏解析仍取得完整的原始行');
  }
  assert.equal(parsed, 80 + 16, '只解析首帧的 80 个段落及每帧变化的尾段');
});

test('正文续写复用未变段落，标题列表围栏、引用定义和更正保持原 Markdown 语义', () => {
  const md = new MarkdownIt({ html: true }), reference = new MarkdownIt({ html: true });
  let parsed = 0;
  const parse = md.inline.parse.bind(md.inline);
  md.inline.parse = (...args) => { parsed++; return parse(...args); };
  cacheMarkdownInlines(md);
  const paragraphs = Array.from({ length: 60 }, (_, i) => `段落${i} ` + '**中文🙂** 与 [引用][target]，'.repeat(12)).join('\n\n');
  for (const suffix of ['', '\n\n继续', '\n\n继续 **强调**', '\n\n[target]: https://example.test/a', '\n\n[target]: https://example.test/b', '\n\n```js\nconst a = 1;', '\n\n- 列表\n  - 内层\n\n<script>bad()</script>']) {
    const source = paragraphs + suffix;
    assert.equal(md.render(source), reference.render(source));
  }
  assert.ok(parsed < 60 * 6, `未变化段落不应每次解析：${parsed}`);
  const corrected = paragraphs.replace('段落0', '# 更正');
  assert.equal(md.render(corrected), reference.render(corrected));
});

test('重复段落只占一次额度，更正引用后同帧复用新结果且仍可缓存后文', () => {
  const md = new MarkdownIt(), reference = new MarkdownIt();
  const calls = [];
  const parse = md.inline.parse.bind(md.inline);
  md.inline.parse = (source, ...args) => { calls.push(source); return parse(source, ...args); };
  cacheMarkdownInlines(md);
  const paragraph = '甲'.repeat(1024) + '[链接][target]';
  const tail = '乙'.repeat(256);
  const content = Array(70).fill(paragraph).join('\n\n') + '\n\n' + tail;
  for (const path of ['a', 'b', 'b']) {
    const source = content + '\n\n[target]: https://example.test/' + path;
    assert.equal(md.render(source), reference.render(source));
  }
  assert.deepEqual(calls, [paragraph, tail, paragraph, tail]);
});

function inlineCallsAcrossTwoRenders(source) {
  const md = new MarkdownIt(), reference = new MarkdownIt();
  const calls = [];
  const parse = md.inline.parse.bind(md.inline);
  md.inline.parse = (text, ...args) => { calls.push(text[0]); return parse(text, ...args); };
  cacheMarkdownInlines(md);
  for (let i = 0; i < 2; i++) assert.equal(md.render(source), reference.render(source));
  return calls;
}

test('不同段落占满 128 KiB 后仍复用已有条目，超额段落每次重新解析', () => {
  const first = '甲'.repeat(32768), second = '乙'.repeat(32768);
  const source = [first, second, first, '丙'.repeat(128)].join('\n\n');
  assert.deepEqual(inlineCallsAcrossTwoRenders(source), ['甲', '乙', '丙', '丙']);
});

test('外层图片段落用完剩余额度时，嵌套说明不会额外占用行内缓存', () => {
  const description = '图'.repeat(256);
  const image = '![' + description + '](photo.png)';
  const prefix = '甲'.repeat(65536 - image.length);
  const source = [prefix, image, description].join('\n\n');
  assert.deepEqual(inlineCallsAcrossTwoRenders(source), ['甲', '!', '图', '图', '图']);
});

test('插件改写环境后释放未缓存段落的额度，后续段落仍可复用', () => {
  const md = new MarkdownIt();
  const calls = [];
  const parse = md.inline.parse.bind(md.inline);
  md.inline.parse = (source, parser, environment, tokens) => {
    calls.push(source[0]);
    if (source.startsWith('甲')) environment.changed = true;
    parse(source, parser, environment, tokens);
  };
  cacheMarkdownInlines(md);
  const source = '甲'.repeat(65536) + '\n\n' + '乙'.repeat(128);
  for (let i = 0; i < 2; i++) md.render(source, {});
  assert.deepEqual(calls, ['甲', '乙', '甲']);
});

test('插件环境副作用和下游 token 修改不会从缓存丢失或串到下一帧', () => {
  const create = () => {
    const md = new MarkdownIt();
    const parse = md.inline.parse.bind(md.inline);
    md.inline.parse = (source, parser, environment, tokens) => {
      environment.calls = (environment.calls || 0) + 1;
      parse(source, parser, environment, tokens);
    };
    return md;
  };
  const md = create(), reference = create();
  cacheMarkdownInlines(md);
  const source = '很长的 **段落**。'.repeat(50);
  for (let i = 0; i < 3; i++) {
    const environment = {}, expected = {};
    assert.equal(md.render(source, environment), reference.render(source, expected));
    assert.deepEqual(environment, expected);
  }
  const plain = new MarkdownIt();
  cacheMarkdownInlines(plain);
  const tokens = plain.parse(source, {});
  tokens[1].children[0].content = '不能污染缓存';
  assert.equal(plain.render(source), new MarkdownIt().render(source));
});
