import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import imageFigures from 'markdown-it-image-figures';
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

test('流式表格续写和对齐更正复用未变单元格，撤回整行后再出现才重新解析', t => {
  const options = { html: true, breaks: true, linkify: true };
  const md = new MarkdownIt(options), reference = new MarkdownIt(options);
  const parse = t.mock.method(md.inline, 'parse');
  cacheMarkdownInlines(md);
  const cell = '**检查结果**'.repeat(20) + ' `甲|乙` https://example.test';
  const header = '| 内容 | 状态 |\n| :--- | ---: |';
  const partial = header + '\n| ' + cell.replace('|', '\\|') + ' | 进行';
  const complete = partial + '中 |';
  const aligned = complete.replace(':---', '---:');
  for (const [source, expectedParses] of [[partial, 1], [complete, 1], [aligned, 1], [header, 1], [complete, 2]]) {
    const html = md.render(source, { srcLines: source.split('\n') });
    assert.equal(html, reference.render(source));
    assert.equal(html.includes('<code>甲|乙</code>'), source !== header);
    assert.equal(parse.mock.calls.filter(call => call.arguments[0] === cell).length, expectedParses);
  }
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

test('两条回复交替续写相同段落，修改一条的引用定义不替换或淘汰另一条的缓存', t => {
  const first = new MarkdownIt(), second = new MarkdownIt(), reference = new MarkdownIt();
  const parses = [first, second].map(md => {
    const parse = t.mock.method(md.inline, 'parse');
    cacheMarkdownInlines(md);
    return parse;
  });
  const paragraph = '相同的正文和[引用][target]。'.repeat(12);
  function render(md, definition, tail) {
    const source = paragraph + '\n\n[target]: ' + definition + '\n\n' + tail;
    assert.equal(md.render(source, { srcLines: source.split('\n') }), reference.render(source));
  }

  render(first, '/a "甲"', '甲');
  render(second, '/b "乙"', '乙');
  render(first, '/a "更正"', '甲一');
  render(second, '/b "乙"', '乙一');
  render(first, '/a "更正"', '甲二');
  const counts = parses.map(parse => parse.mock.calls.filter(call => call.arguments[0] === paragraph).length);
  assert.deepEqual(counts, [2, 1], '只有第一条回复因标题更正重新解析相同段落');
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

test('表情长段按 UTF-16 恰好占满 128 KiB 时复用自身，超过上限后让后文复用', () => {
  const exact = '首段' + '🙂'.repeat(32767);
  const tail = '尾'.repeat(128);
  assert.deepEqual(inlineCallsAcrossTwoRenders(exact + '\n\n' + tail), ['首', '尾', '尾']);
  assert.deepEqual(inlineCallsAcrossTwoRenders(exact + '字\n\n' + tail), ['首', '尾', '首']);
});

test('外层图片段落用完剩余额度时，嵌套说明不会额外占用行内缓存', () => {
  const description = '图'.repeat(256);
  const image = '![' + description + '](photo.png)';
  const prefix = '甲'.repeat(65536 - image.length);
  const source = [prefix, image, description].join('\n\n');
  assert.deepEqual(inlineCallsAcrossTwoRenders(source), ['甲', '!', '图', '图', '图']);
});

test('图片说明和地址不受上一帧修改影响，引用只改标题、撤回和恢复均按当前定义排版', t => {
  const md = new MarkdownIt(), reference = new MarkdownIt();
  const parse = t.mock.method(md.inline, 'parse');
  cacheMarkdownInlines(md);
  const paragraph = '![' + '示意图'.repeat(60) + '][photo]\n\n';
  const original = '[photo]: photo.png "原题"';
  const source = paragraph + original;
  assert.equal(md.render(source), reference.render(source));
  const initialCalls = parse.mock.callCount();
  const image = md.parse(source, {})[1].children[0];
  image.attrs[image.attrIndex('src')][1] = 'changed.png';
  image.children[0].content = '仅本帧的说明';
  assert.equal(md.render(source), reference.render(source));
  assert.equal(parse.mock.callCount(), initialCalls, '同版直接复用，不能依赖重新解析消除污染');

  for (const definition of ['[photo]: photo.png "更正"', '', original]) {
    const updated = paragraph + definition;
    assert.equal(md.render(updated), reference.render(updated));
  }
});

test('独立图片改成标题再恢复时复用行内解析，图注仅在独立段落出现', t => {
  const md = new MarkdownIt({ linkify: true }), reference = new MarkdownIt({ linkify: true });
  const parse = t.mock.method(md.inline, 'parse');
  cacheMarkdownInlines(md);
  for (const parser of [md, reference]) parser.use(imageFigures, { figcaption: true, classes: 'md-zoom' });
  const caption = '**步骤说明**'.repeat(20) + ' example.com';
  const image = '![' + caption + '](steps.png "' + caption + '")';
  const withParagraph = image + '\n\n' + caption;
  for (const source of [image, image, withParagraph, '# ' + image, image]) {
    const html = md.render(source);
    assert.equal(html, reference.render(source));
    assert.equal(html.includes('<figcaption>'), source.startsWith(image));
    if (source === withParagraph) {
      assert.equal(html.match(/<a href=/g)?.length, 2, '相同文字只在图注和正文生成链接，图片说明仍为纯文本');
      assert.equal(parse.mock.calls.filter(call => call.arguments[0] === caption).length, 1, '图片说明、图注和正文共用一次行内解析');
    }
  }
  const inputs = parse.mock.calls.map(call => call.arguments[0]);
  assert.equal(inputs.filter(text => text === image).length, 1, '切换块类型时仍复用相同行内内容');
  assert.equal(inputs.filter(text => text === caption).length, 2, '标题不保留上一帧图注，恢复段落时重新解析图注');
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
