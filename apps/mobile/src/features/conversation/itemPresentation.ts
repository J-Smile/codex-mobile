import type { ThreadItem, Turn } from '../../types';
import { addSubagentIds, isSubagentItem, subagentLabel } from './subagentPresentation.ts';

export function webCitationText(text: string) {
  if (!text.includes('\uE200')) return text;
  // 手机消息中的网页引用只有编号。流式分片可能停在标记中间。
  return text.replace(/\uE200cite((?:\uE202turn\d+[a-z]+\d+)+)\uE201/g, (_, refs: string) => {
    const count = new Set(refs.slice(1).split('\uE202')).size;
    return `〔${count} 处网页引用〕`;
  }).replace(/\uE200(?:c|ci|cit|cite(?:\uE202\w*)*)?$/, '');
}

export function browserCompletionTitle(text: string): string | undefined {
  const match = /^::browser-complete\{title=("(?:\\.|[^"\\])*")\}\s*$/.exec(text.trim());
  if (match) { try { return JSON.parse(match[1]!); } catch { return; } }
}

export function assistantMessageText(text: string) {
  const marker = '::browser-complete';
  const value = text.trim();
  // 浏览器完成标记是客户端事件，流式片段不作为 Markdown 正文露出。
  if (marker.startsWith(value)) return '';
  if (value.startsWith(marker + '{')) {
    if (!value.includes('}')) return '';
    const completion = browserCompletionTitle(value);
    if (completion !== undefined) return completion;
  }
  return webCitationText(text);
}

export function chatCreationRequestText(item: ThreadItem): string | undefined {
  if (item.type !== 'functionCallOutput' || !['create_thread', 'send_message_to_thread'].includes(item.name)
    || item.namespace !== 'codex_app' || typeof item.output !== 'string') return;
  const delegation = /^\s*<codex_delegation>\s*<source_thread_id>([^<>]+)<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/.exec(item.output);
  // 官方 delegation 按 XML 转义输入，只还原一层。
  if (delegation?.[1]?.trim() && delegation[2]?.trim()) return delegation[2].replace(/&(lt|gt|quot|apos|amp);/g,
    (_, entity: 'lt' | 'gt' | 'quot' | 'apos' | 'amp') => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[entity]);
}

export function questionReplyParts(text: string): { answers: { question?: string; answer: string }[]; text: string } {
  const reply = /^\s*\\?<send_user_message_question_reply>\\?\s*([\s\S]*?)\\?\s*\\?<\/send_user_message_question_reply>\\?([\s\S]*)$/.exec(text);
  if (reply) {
    try {
      // 复制回执可能丢失内部 ID 的引号转义，仅修复已知格式的展示副本。
      const body = reply[1]!.replace(/("questionItemId"\s*:\s*)"(\["request_user_input_async"\s*,\s*"call_[\w-]+"\s*,\s*\d+\])"(?=\s*[,}])/g,
        (_, prefix: string, id: string) => prefix + JSON.stringify(id));
      const answers = JSON.parse(body);
      if (Array.isArray(answers) && answers.length && answers.every(answer => typeof answer?.answer === 'string')) {
        return { answers: answers.map(answer => ({ question: typeof answer.question === 'string' ? answer.question : undefined, answer: answer.answer })), text: reply[2]!.trim() };
      }
    } catch { /* 无法识别的回复仍按原文展示。 */ }
  }
  return { answers: [], text };
}

export function questionReplyText(text: string) {
  const reply = questionReplyParts(text);
  return [...reply.answers.map(answer => [answer.question, answer.answer].filter(Boolean).join('\n')), reply.text].filter(Boolean).join('\n\n');
}

export function userMessageText(item: ThreadItem): string[] {
  const content = item.content || [];
  const hasImages = content.some((part: { type: string }) => ['localImage', 'image'].includes(part.type));
  return content.filter((part: { type: string }) => part.type === 'text' || part.type === 'inputText')
    .map((part: { text?: string }) => userMessageContent(part.text || '', hasImages).text);
}

export function userMessageContent(text: string, hasAttachments: boolean) {
  const envelope = hasAttachments && /^\s*# Files mentioned by the user:[\s\S]*?\r?\n## My request:\r?\n/.exec(text);
  if (!envelope) return { prefix: '', text };
  // 只处理已确认带附件的官方包装；正文里的代码及实体示例保持原文。
  return { prefix: envelope[0], text: text.slice(envelope[0].length).replace(/^(?:\s|&(?:amp;)?#(?:x20|32);)+/i, '').trimEnd() };
}

export function itemRunning(item: ThreadItem) {
  return item.status === 'inProgress' || item.status === 'running';
}

export function itemDeclined(item: ThreadItem) {
  return item.status === 'declined';
}

export function itemFailed(item: ThreadItem) {
  // 仅把明确的单条 rg/grep 搜索且没有错误输出的退出码 1 识别为无匹配。
  if (itemDeclined(item)) return false;
  const noMatch = item.type === 'commandExecution' && item.exitCode === 1
    && commandActionType(item) === 'search' && /^\s*(?:rg|grep)\s+[^;&|`\n]*$/.test(item.command || '')
    && !(item.aggregatedOutput || item.output || item.error);
  return !noMatch && (item.type === 'error' || item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0));
}

export function browserActivity(item: ThreadItem) {
  return ['cua_repl', 'browser'].includes(item.server) || /browser|cua_repl/.test(item.tool || '');
}

// 只有明确且同类的命令动作才概括为读取或搜索，混合脚本保留命令本身。
function commandActionType(item: ThreadItem): string | undefined {
  if (item.type !== 'commandExecution' || !item.commandActions?.length) return;
  const type = item.commandActions[0].type;
  return item.commandActions.every((action: { type: string }) => action.type === type) ? type : undefined;
}

export function activityIconKind(item: ThreadItem) {
  if (isSubagentItem(item) || browserActivity(item)) return 'connection';
  if (item.type === 'commandExecution') {
    const action = commandActionType(item);
    return action === 'read' ? 'read' : action === 'search' ? 'search' : action === 'listFiles' ? 'file' : 'command';
  }
  if (item.type === 'fileChange') return 'file';
  if (item.type === 'imageView') return 'image';
  if (item.type === 'webSearch') return 'search';
  return 'tool';
}

export function activityPrefix(item: ThreadItem) {
  if (item.type === 'error' || isSubagentItem(item)) return '';
  if (itemDeclined(item)) return '已拒绝';
  if (itemFailed(item)) return '未成功';
  const running = itemRunning(item);
  if (item.type === 'commandExecution') {
    const action = commandActionType(item);
    if (action === 'read') return running ? '正在读取' : '已读取';
    if (action === 'search') return running ? '正在搜索' : '已搜索';
    if (action === 'listFiles') return running ? '正在查看' : '已查看';
    return running ? '正在运行' : '已运行';
  }
  if (item.type === 'fileChange') return running ? '正在编辑' : '已编辑';
  if (browserActivity(item) && item.arguments?.title) return '';
  return running ? '正在使用' : item.status === 'completed' ? '已使用' : '';
}

export function lastRunningItem(items: ThreadItem[]) {
  for (let index = items.length - 1; index >= 0; index--) {
    if (itemRunning(items[index]!)) return items[index];
  }
}

export function runningActivityLabel(items: ThreadItem[]) {
  const running = lastRunningItem(items);
  if (running) return [activityPrefix(running), itemLabel(running)].filter(Boolean).join(' ');
  return items.at(-1)?.type === 'agentMessage' ? '正在回复' : '正在思考';
}

export type ConversationBlock = { id: string; type: 'message' | 'activity' | 'images'; items: ThreadItem[] };

export function isVisibleConversationItem(item: ThreadItem) {
  if (item.type === 'reasoning' || item.type === 'steered') return false;
  // 空进度和未收齐的客户端标记不占正文，也不拆开连续的执行记录。
  return item.type !== 'agentMessage' || !!assistantMessageText(item.text || '').trim();
}

export function conversationBlocks(items: ThreadItem[], previousBlocks: ConversationBlock[] = [], presentation?: 'thread' | 'process') {
  const blocks: ConversationBlock[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    // 增量合并会替换变化的记录。同位置的原回复已确认可见，无需再检查全文。
    const aligned = previousBlocks[blocks.length];
    if (item.type === 'agentMessage' && aligned && aligned.items[0] === item) {
      blocks.push(aligned);
      continue;
    }
    if (!isVisibleConversationItem(item)) continue;
    const type = presentation !== undefined && item.type === 'imageView' ? 'images' : (['userMessage', 'agentMessage', 'imageView', 'plan'].includes(item.type)
      || chatCreationRequestText(item) !== undefined) ? 'message' : 'activity';
    const previous = blocks.at(-1);
    const sameActivity = type === 'activity' && previous?.type === 'activity'
      && (presentation === undefined || itemRunning(item) === itemRunning(previous.items.at(-1)!));
    if (previous && (sameActivity || (type === 'images' && previous.type === 'images'))) {
      // 组尾追加时，已复用的旧组不能就地扩写。
      if (previous === previousBlocks[blocks.length - 1]) {
        blocks[blocks.length - 1] = { ...previous, items: [...previous.items, item] };
      } else previous.items.push(item);
      continue;
    }
    // 连续原项按引用核对。默认视图可混排运行状态，切换到正文或过程时仍须确认组内状态一致。
    if (type === 'activity' && aligned?.type === type && aligned.items.length > 1 && aligned.items[0] === item) {
      const running = presentation !== undefined && itemRunning(item);
      if (aligned.items.every((entry, offset) => entry === items[index + offset]
        && (offset === 0 || presentation === undefined || itemRunning(entry) === running))) {
        blocks.push(aligned);
        index += aligned.items.length - 1;
        continue;
      }
    }
    blocks.push({ id: item.id, type, items: [item] });
  }
  // 只追加正文时复用未变化的分组，避免重新渲染其摘要和已展开的工具列表。
  if (!previousBlocks.length) return blocks.length ? blocks : previousBlocks;
  let previousById: Map<string, ConversationBlock> | undefined;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    const aligned = previousBlocks[index];
    if (block === aligned) continue;
    // 正文追加通常只替换最后一项，插入或重排时才按标识查找。
    if (aligned && aligned.id !== block.id) previousById ??= new Map(previousBlocks.map(entry => [entry.id, entry]));
    const previous = previousById ? previousById.get(block.id) : aligned;
    if (previous?.type === block.type && previous.items.length === block.items.length
      && block.items.every((item, position) => item === previous.items[position])) blocks[index] = previous;
  }
  return blocks.length === previousBlocks.length && blocks.every((block, index) => block === previousBlocks[index])
    ? previousBlocks : blocks;
}

export function activitySummary(items: ThreadItem[]) {
  if (items.length === 1 && items[0]!.type === 'commandExecution') {
    return [activityPrefix(items[0]!), itemLabel(items[0]!)].join(' ');
  }
  const parts: string[] = [];
  const integrations = new Set<string>(), files = new Set<string>(), agents = new Set<string>();
  const actions = new Set<string>();
  let executions = 0, images = 0;
  for (const item of items) {
    if (item.type === 'commandExecution') {
      const action = commandActionType(item);
      if (action === 'read' || action === 'search' || action === 'listFiles') actions.add(action);
      else executions++;
    } else if (item.type === 'fileChange') {
      for (const change of item.changes || []) files.add(change.path);
    } else if (item.type === 'imageView') images++;
    else if (item.type === 'webSearch') actions.add(item.type);
    else if (isSubagentItem(item)) {
      addSubagentIds(item, agents);
    } else {
      if (item.type === 'agentMessage') actions.add(item.type);
      const source = item.server || item.namespace;
      if (source) integrations.add(source);
    }
  }
  for (const source of integrations) parts.push(source === 'cua_repl' ? '使用了电脑操作' : source === 'browser' ? '使用了浏览器' : '已使用 ' + source + ' 集成');
  if (actions.has('webSearch')) parts.push('已搜索网页');
  if (files.size) parts.push('编辑了 ' + files.size + ' 个文件');
  if (actions.has('read')) parts.push('已读取文件');
  if (actions.has('search')) parts.push('已搜索文件');
  if (actions.has('listFiles')) parts.push('已查看文件列表');
  if (executions) parts.push(executions === 1 ? '运行了命令' : '运行了 ' + executions + ' 个命令');
  if (images) parts.push('已查看 ' + images + ' 张图像');
  if (agents.size) parts.push('调用了 ' + agents.size + ' 个子智能体');
  if (!parts.length && actions.has('agentMessage')) return '查看执行过程';
  return parts.join(' · ') || (items.length === 1 ? itemLabel(items[0]!) : '执行了 ' + items.length + ' 项操作');
}

export interface FileChange {
  path: string;
  kind?: string | { type?: string };
  diff?: string | { text?: string };
  additions?: number;
  deletions?: number;
}

// 同一编辑的各行共享路径索引。摘要和详情各有自己的数组，换版时随数组一起替换。
const changesByPath = new WeakMap<FileChange[], Map<string, FileChange[]>>();

export function fileChangesForPath(changes: FileChange[] | undefined, path: string | undefined) {
  if (!changes?.length || path === undefined) return [];
  if (changes.length === 1) return changes[0].path === path ? changes : [];
  let index = changesByPath.get(changes);
  if (!index) {
    index = new Map<string, FileChange[]>();
    for (const change of changes) {
      const key = change.path;
      const entries = index.get(key);
      if (entries) entries.push(change);
      else index.set(key, [change]);
    }
    changesByPath.set(changes, index);
  }
  return index.get(path) || [];
}

export function fileChangeLabel(change: { kind?: { type?: string } | string }) {
  const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type;
  return kind === 'add' ? '已创建' : kind === 'delete' ? '已删除' : '已编辑';
}

export function turnDuration(turn: Turn) {
  if (turn.status !== 'completed') return '';
  const milliseconds = turn.durationMs ?? (turn.startedAt != null && turn.completedAt != null
    ? turn.completedAt - turn.startedAt : undefined);
  if (milliseconds == null || !Number.isFinite(milliseconds) || milliseconds < 0) return '';
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 1) return '用时不到 1 秒';
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), remaining = seconds % 60;
  return '用时 ' + [hours && `${hours} 小时`, minutes && `${minutes} 分钟`, remaining && `${remaining} 秒`].filter(Boolean).join(' ');
}

export function changePathLabel(path: string, cwd?: string) {
  const normalized = path.replaceAll('\\', '/');
  const directory = cwd?.replaceAll('\\', '/').replace(/\/$/, '');
  return directory && normalized.startsWith(directory + '/') ? normalized.slice(directory.length + 1) : normalized.split('/').slice(-2).join('/');
}

export function turnFileChanges(items: ThreadItem[]) {
  const files = new Map<string, { path: string; additions: number | undefined; deletions: number | undefined; items: ThreadItem[] }>();
  for (const item of items) {
    if (item.type !== 'fileChange' || item.status !== 'completed') continue;
    for (const change of item.changes || []) {
      let file = files.get(change.path);
      if (!file) {
        file = { path: change.path, additions: 0, deletions: 0, items: [] };
        files.set(change.path, file);
      }
      file.items.push(item);
      file.additions = typeof change.additions === 'number' && file.additions != null ? file.additions + change.additions : undefined;
      file.deletions = typeof change.deletions === 'number' && file.deletions != null ? file.deletions + change.deletions : undefined;
    }
  }
  return [...files.values()];
}

export function diffRows(text: string) {
  let oldLine: number | undefined, newLine: number | undefined;
  const lines = text.split('\n');
  // 新建文件可能只含添加行，没有统一差异的段头。
  if (lines.some(line => line.startsWith('+')) && lines.every(line => !line || (line.startsWith('+') && !line.startsWith('+++')))) newLine = 1;
  return lines.map(text => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); return { text, kind: 'hunk', number: undefined }; }
    if (/^(?:diff |index |--- |\+\+\+ |\\)/.test(text)) return { text, kind: 'meta', number: undefined };
    if (text.startsWith('+')) return { text, kind: 'added', number: newLine == null ? undefined : newLine++ };
    if (text.startsWith('-')) return { text, kind: 'removed', number: oldLine == null ? undefined : oldLine++ };
    if (text.startsWith(' ')) { if (oldLine != null) oldLine++; return { text, kind: 'context', number: newLine == null ? undefined : newLine++ }; }
    return { text, kind: 'meta', number: undefined };
  });
}

export function itemLabel(item: ThreadItem): string {
  if (chatCreationRequestText(item) !== undefined) return item.name === 'create_thread' ? '创建聊天请求' : '用户追加消息';
  if (isSubagentItem(item)) return subagentLabel(item);
  if (item.type === 'commandExecution') {
    const action = commandActionType(item);
    if (action === 'read') return item.commandActions.map((entry: { name?: string; path?: string }) => entry.name || entry.path || '文件').join('、');
    if (action === 'listFiles') return '文件列表';
    if (action === 'search') return item.commandActions.map((entry: { query?: string }) => entry.query || '文件内容').join('、');
    const command = String(item.command || '');
    let core = /(?:^|\s)-Command\s+([\s\S]+)$/i.exec(command)?.[1]?.trim() || command;
    if ((core[0] === '"' || core[0] === "'") && core.at(-1) === core[0]) core = core.slice(1, -1);
    return core.replace(/\s+/g, ' ').trim() || '执行命令';
  }
  if (typeof item.arguments?.title === 'string' && item.arguments.title.trim()) return item.arguments.title;
  if (item.type === 'fileChange') return (item.changes?.length || 0) + ' 个文件';
  const labels: Record<string, string> = {
    imageView: '查看图片',
    webSearch: '搜索网页', functionCallOutput: '工具返回',
    contextCompaction: '整理上下文', sleep: '等待任务',
    agentMessage: '正在整理回复', plan: '任务计划', error: '执行出错',
  };
  return labels[item.type] || item.tool || item.name || item.type;
}

export function presentedItem(item: ThreadItem, detail?: ThreadItem, version?: string) {
  if (!item.detailsAvailable || !detail || version !== item.detailVersion) return item;
  return item.deferredText ? { ...item, text: detail.text + item.deferredText.tail } : { ...item, ...detail };
}

export function navigationMessages(
  turns: Turn[], includeReplies: boolean, resolve?: (item: ThreadItem) => ThreadItem,
  questionTextByContent?: WeakMap<unknown[], string>,
) {
  const rows: { turnId: string; rowId: string; text: string; own: boolean }[] = [];
  for (const turn of turns) for (let item of turn.items) {
    const own = item.type === 'userMessage';
    if (!own && !includeReplies) continue;
    if (resolve && (item.deferredText || item.deferredBody)) item = resolve(item);
    let text: string | undefined;
    if (own) {
      const content = item.content;
      if (!content?.length) continue;
      text = questionTextByContent?.get(content);
      if (text === undefined) {
        text = userMessageText(item).map(questionReplyText).join('\n').trim();
        if (!text && content.some((part: { type: string }) => ['image', 'localImage'].includes(part.type))) text = '附件消息';
        questionTextByContent?.set(content, text);
      }
    } else {
      text = item.type === 'agentMessage' || item.type === 'plan' ? assistantMessageText(item.text || '').trim()
        : chatCreationRequestText(item);
    }
    if (text) rows.push({ turnId: turn.id, rowId: item.id, text, own });
  }
  return rows;
}
