import type { ThreadItem, Turn } from '../../types';
import { isSubagentItem, subagentLabel, subagents } from './subagentPresentation.ts';

export function webCitationText(text: string) {
  if (!text.includes('\uE200')) return text;
  // 手机消息中的网页引用只有编号。流式分片可能停在标记中间。
  return text.replace(/\uE200cite((?:\uE202turn\d+[a-z]+\d+)+)\uE201/g, (_, refs: string) => {
    const count = new Set(refs.slice(1).split('\uE202')).size;
    return `〔${count} 处网页引用〕`;
  }).replace(/\uE200(?:c|ci|cit|cite(?:\uE202\w*)*)?$/, '');
}

export function assistantMessageText(text: string) {
  const marker = '::browser-complete';
  const value = text.trim();
  // 浏览器完成标记是客户端事件，流式片段不作为 Markdown 正文露出。
  if (/^::browser-complete\{title="(?:\\.|[^"\\])*"\}\s*$/.test(value)) return '浏览器操作已结束。';
  if (marker.startsWith(value) || (value.startsWith(marker + '{') && !value.includes('}'))) return '';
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

export function questionReplyText(text: string) {
  const reply = /^\s*\\?<send_user_message_question_reply>\\?\s*([\s\S]*?)\\?\s*\\?<\/send_user_message_question_reply>\\?([\s\S]*)$/.exec(text);
  if (reply) {
    try {
      // 复制回执可能丢失内部 ID 的引号转义，仅修复已知格式的展示副本。
      const body = reply[1]!.replace(/("questionItemId"\s*:\s*)"(\["request_user_input_async"\s*,\s*"call_[\w-]+"\s*,\s*\d+\])"(?=\s*[,}])/g,
        (_, prefix: string, id: string) => prefix + JSON.stringify(id));
      const answers = JSON.parse(body);
      if (Array.isArray(answers) && answers.length && answers.every(answer => typeof answer?.answer === 'string')) {
        const answerText = answers.map(answer => answers.length > 1 && typeof answer.question === 'string'
          ? answer.question + '\n' + answer.answer : answer.answer).join('\n\n');
        return [answerText, reply[2]!.trim()].filter(Boolean).join('\n\n');
      }
    } catch { /* 无法识别的回复仍按原文展示。 */ }
  }
  return text;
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

export function itemFailed(item: ThreadItem) {
  return item.type === 'error' || item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
}

export function browserActivity(item: ThreadItem) {
  return ['cua_repl', 'browser'].includes(item.server) || /browser|cua_repl/.test(item.tool || '');
}

export function runningActivityLabel(items: ThreadItem[]) {
  const running = [...items].reverse().find(itemRunning);
  if (running?.type === 'commandExecution') return '正在运行命令';
  if (running?.type === 'fileChange') return '正在修改文件';
  if (running && browserActivity(running)) return '正在操作浏览器';
  if (running?.type === 'webSearch') return '正在搜索网页';
  if (running) return '正在执行操作';
  return items.at(-1)?.type === 'agentMessage' ? '正在回复' : '正在思考';
}

export type ConversationBlock = { id: string; type: 'message' | 'activity' | 'images'; items: ThreadItem[] };

export function conversationBlocks(items: ThreadItem[], previousBlocks: ConversationBlock[] = [], presentation?: 'thread' | 'process') {
  const blocks: ConversationBlock[] = [];
  for (const item of items) {
    if (['reasoning', 'steered'].includes(item.type)) continue;
    // 空进度和未收齐的客户端标记不占正文，也不拆开连续的执行记录。
    if (item.type === 'agentMessage' && !assistantMessageText(item.text || '').trim()) continue;
    const progress = presentation === 'thread' && (item.type === 'imageView' || (item.type === 'agentMessage' && item.phase === 'commentary'));
    const type = presentation === 'process' && item.type === 'imageView' ? 'images' : !progress && (['userMessage', 'agentMessage', 'imageView', 'plan'].includes(item.type)
      || chatCreationRequestText(item) !== undefined) ? 'message' : 'activity';
    const previous = blocks.at(-1);
    const sameActivity = type === 'activity' && previous?.type === 'activity'
      && (presentation !== 'process' || itemRunning(item) === itemRunning(previous.items.at(-1)!));
    if (sameActivity || (type === 'images' && previous?.type === 'images')) previous!.items.push(item);
    else blocks.push({ id: item.id, type, items: [item] });
  }
  // 只追加正文时复用未变化的分组，避免重新渲染其摘要和已展开的工具列表。
  const previousById = new Map(previousBlocks.map(block => [block.id, block]));
  const result = blocks.map(block => {
    const previous = previousById.get(block.id);
    return previous?.type === block.type && previous.items.length === block.items.length
      && block.items.every((item, index) => item === previous.items[index]) ? previous : block;
  });
  return result.length === previousBlocks.length && result.every((block, index) => block === previousBlocks[index])
    ? previousBlocks : result;
}

export function activitySummary(items: ThreadItem[]) {
  const parts: string[] = [];
  if (items.some(browserActivity)) parts.push('使用了浏览器');
  const files = new Set(items.filter((item) => item.type === 'fileChange').flatMap((item) => (item.changes || []).map((change: any) => change.path)));
  if (files.size) parts.push('编辑了 ' + files.size + ' 个文件');
  const commands = items.filter((item) => item.type === 'commandExecution').length;
  if (commands) parts.push('运行了 ' + commands + ' 个命令');
  const agents = new Set(items.flatMap((item) => subagents(item).map((agent) => agent.id)));
  if (agents.size) parts.push('调用了 ' + agents.size + ' 个子智能体');
  if (!parts.length && items.some(item => item.type === 'imageView' || item.type === 'agentMessage')) return '查看执行过程';
  return parts.join(' · ') || (items.length === 1 ? itemLabel(items[0]!) : '执行了 ' + items.length + ' 项操作');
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
    const action = item.commandActions?.[0];
    if (action?.type === 'read') return '读取 ' + action.name;
    if (action?.type === 'listFiles') return '查看文件列表';
    if (action?.type === 'search') return '搜索 ' + (action.query || '文件内容');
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
