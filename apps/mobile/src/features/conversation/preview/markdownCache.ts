import type MarkdownIt from 'markdown-it';
import type { Token } from 'markdown-it';

const maxInlineBytes = 128 * 1024;

// 复用当前消息未变段落的行内解析。块结构仍由原解析器处理，引用定义变化会使缓存失效。
export function cacheMarkdownInlines(md: MarkdownIt) {
  type Entry = { environment: string; tokens: Token[] };
  let previous = new Map<string, Entry>();
  let current = new Map<string, Entry>();
  let bytes = 0;
  const parse = md.parse.bind(md);
  const inline = md.inline.parse.bind(md.inline);
  function context(environment: Record<string, unknown>) {
    // MdPreview 的 srcLines 每次追加都会变化，仅围栏块规则使用它，不参与行内解析。
    const { srcLines, ...inlineEnvironment } = environment;
    return JSON.stringify(inlineEnvironment);
  }
  function copy(tokens: Token[]): Token[] {
    return tokens.map(token => {
      const clone = Object.assign(Object.create(Object.getPrototypeOf(token)), token) as Token;
      clone.attrs = token.attrs?.map(pair => [...pair]) ?? null;
      clone.map = token.map ? [...token.map] : null;
      clone.children = token.children ? copy(token.children) : null;
      clone.meta = token.meta == null ? token.meta : structuredClone(token.meta);
      return clone;
    });
  }
  md.parse = (source, environment) => {
    current = new Map();
    bytes = 0;
    const result = parse(source, environment);
    previous = current;
    return result;
  };
  md.inline.parse = (source, parser, environment, tokens) => {
    // 128 KiB 按本次排版实际保留的不同段落计，同一段重复出现只占一个条目。
    const size = source.length * 2;
    if (source.length < 128 || size > maxInlineBytes) return inline(source, parser, environment, tokens);
    const existing = current.get(source);
    // 图片说明会递归进入行内解析，先为外层段落预留额度。
    const additionalBytes = existing ? 0 : size;
    if (bytes + additionalBytes > maxInlineBytes) return inline(source, parser, environment, tokens);
    bytes += additionalBytes;
    const signature = context(environment);
    const cached = existing ?? previous.get(source);
    if (cached?.environment === signature) {
      tokens.push(...copy(cached.tokens));
      if (existing) return;
      current.set(source, cached);
    } else {
      inline(source, parser, environment, tokens);
      // 脚注等会写入解析环境，必须重新执行这些规则，不能只复用输出。
      if (context(environment) !== signature) {
        bytes -= additionalBytes;
        return;
      }
      current.set(source, { environment: signature, tokens: copy(tokens) });
    }
  };
}
