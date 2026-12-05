import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from 'markdown-it';
import { cacheMarkdownInlines } from '../../apps/mobile/src/features/conversation/preview/markdownCache.ts';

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
