import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { focusedMenuItemVisible } from './menu-focus.mjs';

// 本地模拟复用真实构建页面；HTTP、SSE、存储和附件仅使用合成资料。
const webRoot = path.resolve('dist/mobile');
const output = path.resolve(process.argv[2] || 'test-results/browser');
fs.mkdirSync(output, { recursive: true });
const syntheticImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf8kAAAAASUVORK5CYII=', 'base64');
const imageId = 'b'.repeat(32) + '.png';
const savedId = 'saved-operation-0001';
const source = { id: 'fixture-chat', title: '隔离来源聊天', status: 'idle' };
const batchTarget = { id: 'fixture-second-chat', title: '隔离第二目标聊天', status: 'idle' };
const batchOperationIds = {
  unknown: 'saved-operation-1001',
  dispatching: 'saved-operation-1002',
  missing: 'saved-operation-1003',
};
const longHookCommand = 'fixture-1 ' + 'x'.repeat(4096);
const project = { projectId: 'fixture-project', label: '隔离项目', path: '/fixture/project' };
const referencedChat = { id: 'fixture-reference-chat', title: '参考 [聊天]', cwd: project.path, status: 'idle' };
const referencedFile = { id: '/fixture/project/UI [review].vue', kind: 'file', label: 'UI [review].vue',
  description: 'UI [review].vue', mention: '[UI \\[review\\].vue](</fixture/project/UI [review].vue>)' };
const capabilities = {
  native: true, readLive: true, send: true, create: true, images: true,
  imageReferences: true, modelSelection: true, interactions: false,
  interrupt: false, queue: false, catalog: false, settings: false, goals: false,
};
const cases = [
  { name: 'normal-text', ids: ['SEND-003'], enabled: true },
  { name: 'native-message-handoff', ids: ['SEND-003', 'OPS-002'], messageHandoff: true },
  { name: 'normal-image-only', ids: ['SEND-004'], image: true, enabled: true },
  { name: 'accepted-receipt-lost', ids: ['OPS-002'], local: true, terminal: 'accepted', image: true, enabled: true },
  { name: 'not-dispatched-receipt-lost', ids: ['OPS-003'], local: true, terminal: 'not-dispatched', enabled: true },
  { name: 'missing-record', ids: ['OPS-005'], local: true, enabled: false },
  { name: 'other-chat-pending', ids: ['OPS-009'], local: true, other: true, enabled: true },
  { name: 'operations-read-failed', ids: ['OPS-005'], operationFailure: true, enabled: false },
  { name: 'question-disabled', ids: ['INTERACT-005'], question: 'shared', enabled: true },
  { name: 'unknown-not-replayed', ids: ['OPS-004'], local: true, terminal: 'unknown', enabled: false },
  { name: 'closed-unknown-allows-new-intent', ids: ['OPS-006'], local: true, terminal: 'unknown', closed: true, enabled: true },
  { name: 'old-server-keeps-draft', ids: ['OPS-005'], local: true, oldServer: true, enabled: false },
  { name: 'expired-image-draft', ids: ['SEND-006'], restoredImage: true, enabled: false },
  { name: 'unknown-close-in-chat', ids: ['OPS-004', 'OPS-006'], local: true, terminal: 'unknown', closeUnknown: true, enabled: false },
  { name: 'native-question-read-only', ids: ['INTERACT-001', 'INTERACT-005'], question: 'async-message', readonlyQuestion: true, enabled: true },
  { name: 'native-question-open-desktop', ids: ['CONTROL-007', 'INTERACT-005'], question: 'async-message', readonlyQuestion: true, desktopNavigation: true, enabled: true },
];
let scenario;
const calls = [];
const results = [];
const pageErrors = [];

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const json = (value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(value));
  };
  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const input = request.headers['content-type']?.includes('application/json') && bytes.length ? JSON.parse(bytes) : null;
    calls.push({ scenario: scenario.name, viewport: scenario.width, method: request.method,
      path: url.pathname, query: url.search, input, contract: request.headers['x-codex-mobile-contract'] });
    const currentCapabilities = { ...capabilities, desktopNavigation: !!scenario.desktopNavigation, contextReferences: !!scenario.references || !!scenario.desktopChat,
      ...(scenario.workbench ? { workbench: true, workbenchDispatch: true } : {}),
      ...(scenario.composerMenu ? { settings: true } : {}),
      ...(scenario.historyOnly ? { native: false, readLive: false, send: false, create: false, images: false, modelSelection: false } : {}) };
    if (url.pathname === '/api/session') return json({ capabilities: currentCapabilities });
    if (scenario.workbench && url.pathname === '/api/workbench') {
      if (scenario.denyWorkbench === request.method) {
        scenario.denyWorkbench = undefined;
        return json({ message: '对话不可访问。' }, 403);
      }
      if (request.method === 'GET') return json({ group: scenario.group ?? null });
      if (input?.action === 'create') {
        // 用户在另一端已启用并记录了一条依据和任务，本端只可重新读取。
        scenario.group = {
          id: 'group-1', threadId: source.id, enabled: true, revision: 3, handoffs: [],
          sources: [{ id: 's1', threadId: source.id, turnId: 'desktop-turn', itemId: 'desktop-user', text: '检查项目首页的构建结果。' }],
          tasks: [{ id: 't1', title: '另一端登记的首页核对', scope: '项目首页', acceptance: '核对结果与版本', attempts: [
            { id: 'a1', threadId: 'fixture-worker', sourceIds: ['s1'] },
          ] }],
        };
        return json({ message: '协作记录已由另一端更新。' }, 409);
      }
      if (input?.action === 'setEnabled' && scenario.group) {
        scenario.group.enabled = input.enabled;
        scenario.group.revision++;
        return json({ group: scenario.group });
      }
      if (input?.action === 'dispatch' && scenario.group) {
        scenario.group.tasks[0].attempts[0].dispatch = {
          requestId: 'fixture-dispatch', leaderThreadId: source.id, projectId: project.projectId, phase: 'unknown',
        };
        scenario.group.revision += 2;
        return json({ group: scenario.group });
      }
      if (input?.action === 'collect' && scenario.group) {
        const attempt = scenario.group.tasks[0].attempts[0];
        if (scenario.takeover) {
          Object.assign(attempt.dispatch, { phase: 'failed', turnId: 'limited-turn', stop: {
            turnLimit: true, latest: true, completedAt: 1800000000, lastCompleted: { kind: 'fileChange', id: 'checked-edit' }, pending: null,
          } });
          scenario.group.revision++;
          const group = structuredClone(scenario.group);
          group.tasks[0].attempts[0].dispatch.candidates = [referencedChat.id];
          return json({ group });
        }
        attempt.dispatch.phase = 'completed';
        attempt.result = '首页通过合成检查';
        attempt.evidence = '隔离样例';
        attempt.unverified = '尚未实机验证';
        scenario.group.revision++;
        return json({ group: scenario.group });
      }
      if (input?.action === 'takeover' && scenario.takeover) {
        if (scenario.rejectTakeover) {
          scenario.rejectTakeover = false;
          return json({ message: '请先核对原操作回执。' }, 400);
        }
        scenario.group.tasks[0].attempts.push({
          id: 'a2', threadId: input.targetThreadId, sourceIds: ['s1'], continuedFrom: input.attemptId,
        });
        scenario.group.revision++;
        return json({ group: scenario.group });
      }
      if (input?.action === 'handoff' && scenario.group) {
        scenario.group.handoffs.push({ from: input.threadId, to: input.targetThreadId, sourceIds: input.sourceIds });
        scenario.group.threadId = input.targetThreadId;
        scenario.group.revision++;
        return json({ group: scenario.group });
      }
      return json({ message: '未预期的协作操作。' }, 400);
    }
    if (scenario.workbench && url.pathname === '/api/thread-catalog') return json({ threads: [source, referencedChat], nextCursor: null });
    if (scenario.desktopChat && url.pathname.startsWith('/api/usage')) return json({ message: '合成用量暂不可用，请重试。' }, 503);
    if (url.pathname === '/api/update-settings') {
      if (scenario.idleRead) await scenario.idleRead.promise;
      return json({
        version: scenario.version || '0.3.28', mode: 'automatic',
        update: scenario.update || { phase: 'idle', message: '' },
      });
    }
    if (url.pathname === '/api/update' && scenario.updateReceived) {
      // 直接返回 HTTP 408 可能触发浏览器重发。记下请求后不回包，等页面主动中止。
      scenario.updateReceived.resolve();
      return;
    }
    if (url.pathname === '/api/update') return json({ accepted: true });
    if (url.pathname === '/api/operations') {
      if (scenario.operationFailure) return json({ message: '隔离网络失败' }, 503);
      if (scenario.pendingBatch && url.searchParams.has('ids')) {
        const entries = scenario.pendingBatch.entries;
        const ids = url.searchParams.get('ids').split(',');
        return json({ operations: [], results: ids.map(id => {
          const entry = entries.find(value => value.id === id);
          if (!entry || entry.phase === 'missing') return { id, phase: 'missing' };
          return { id, kind: entry.kind, target: entry.target, phase: entry.phase, closed: scenario.closedOperationIds?.includes(id) || false };
        }) });
      }
      const value = { operations: [] };
      if (scenario.closeUnknown) value.operations.push({ id: 'saved-operation-0002', target: 'other-chat', kind: 'message', phase: 'unknown' });
      if (url.searchParams.has('ids') && !scenario.oldServer) {
        value.results = url.searchParams.get('ids').split(',').map(id => scenario.terminal
          ? { id, kind: scenario.restoreCreation ? 'create' : 'message', target: scenario.restoreCreation ? 'new:' + project.projectId : scenario.other ? 'other-chat' : source.id,
            phase: scenario.terminal, closed: !!scenario.closed,
            receipt: scenario.terminal === 'accepted' ? scenario.restoreCreation
              ? { threadId: 'fixture-created', firstTurnAccepted: false } : { status: 'accepted' } : null }
          : { id, phase: 'missing' });
      }
      return json(value);
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/operations/')) {
      const operationId = decodeURIComponent(url.pathname.slice('/api/operations/'.length));
      if (scenario.pendingBatch) {
        if (operationId !== batchOperationIds.unknown) return json({ message: '合成测试中仅允许结束服务端 unknown' }, 404);
        scenario.closedOperationIds.push(operationId);
        return json({ closed: true });
      }
      if (operationId !== savedId) return json({ message: '未找到待确认操作' }, 404);
      if (scenario.closeFailure) return json({ message: '当前聊天结束等待失败' }, 503);
      scenario.closed = true;
      return json({ closed: true });
    }
    if (url.pathname === '/api/projects') {
      if (scenario.pendingCreation && !url.search) currentCapabilities.create = scenario.create;
      return json({ projects: scenario.desktopChat || url.searchParams.has('threadId') ? [project, ...(scenario.desktopHistory ? [{ projectId: 'older-project', label: '较早项目', path: '/fixture/older' }] : [])] : [], capabilities: currentCapabilities });
    }
    if (url.pathname === '/api/context') {
      if (scenario.contextFailure) return json({ message: '隔离文件查询暂时失败' }, 503);
      return json({ mode: 'references', plugins: [], browserTabs: [],
        files: url.searchParams.get('query')?.toLowerCase().includes('review') ? [referencedFile] : [],
        pluginMessage: '当前连接未开放插件上下文。', browserMessage: '当前连接未开放浏览器上下文。' });
    }
    if (url.pathname === '/api/thread-catalog' && url.searchParams.get('projectId') === 'older-project') return json({ threads: Array.from({ length: 6 }, (_, index) => ({ id: 'past-' + index, title: '较早项目聊天 ' + index, projectId: 'older-project', updatedAt: 100 - index })), nextCursor: null });
    if (url.pathname === '/api/thread-catalog') return json({ threads: scenario.pendingBatch ? [source, batchTarget] : scenario.references ? [source, referencedChat] : [source], nextCursor: null });
    if (url.pathname === '/api/threads') {
      if (request.method === 'GET' && scenario.desktopHistory && url.searchParams.get('cursor') === 'desktop-history') return json({ threads: Array.from({ length: 6 }, (_, index) => ({ id: 'past-' + index, title: '较早项目聊天 ' + index, projectId: 'older-project', updatedAt: 100 - index })), nextCursor: null });
      if (request.method === 'GET') return json({ threads: scenario.pendingBatch ? [source, batchTarget] : scenario.desktopChat ? [
        { ...source, projectId: project.projectId, cwd: project.path },
        { ...referencedChat, projectId: project.projectId, pinnedIndex: 1, status: scenario.catalogStatus || 'idle', isUnread: !!scenario.catalogUnread },
      ] : scenario.references ? [source, referencedChat] : [source], nextCursor: scenario.desktopHistory ? 'desktop-history' : null });
      scenario.createdInputs.push(input);
      return scenario.rejectCreation
        ? json({ message: '连接协议已更新，请保留草稿后刷新页面。', outcome: 'not-dispatched' }, 426)
        : json({ threadId: 'fixture-created', firstTurnAccepted: !scenario.failedCreation });
    }
    if (url.pathname === '/api/model-options') return json({
      composerModel: url.searchParams.has('threadId') ? undefined : scenario.composerModel,
      ...(!url.searchParams.has('preview') ? { recentModels: ['gpt-6.1-sol'], efforts: ['low', 'high'] } : {}),
      ...(scenario.currentModel ? { models: [{ model: 'gpt-6.2-sol', efforts: ['low', 'high', 'xhigh'] }] } : {}),
      ...(scenario.officialModel ? { models: Array.from({length: 31}, (_, i) => ({ model: 'gpt-sample-' + i, efforts: ['low', 'high'] })) } : {}),
    });
    if (url.pathname === '/api/images' && request.method === 'POST') return json({
      id: imageId, name: 'synthetic.png', size: syntheticImage.length, type: 'image/png', url: '/api/images/' + imageId,
    });
    if (url.pathname.startsWith('/api/images/')) {
      if (scenario.restoredImage) return json({ message: '合成图片引用已失效' }, 404);
      response.setHeader('content-type', 'image/png');
      return response.end(syntheticImage);
    }
    if (scenario.desktopChat && url.pathname.endsWith('/attachment')) {
      if (url.searchParams.get('preview') === 'file') { response.setHeader('content-type', 'text/plain'); return response.end('export const fixture = true;'); }
      response.setHeader('content-type', 'image/png');
      return response.end(syntheticImage);
    }
    if (scenario.desktopChat && url.pathname.endsWith('/item')) return json({ item: { id: url.searchParams.get('itemId'), type: 'fileChange', status: 'completed', changes: [{ path: '/fixture/project/src/main.ts', diff: '@@ -1 +1 @@\n-old\n+new', kind: { type: 'update' } }] } });
    if (url.pathname.endsWith('/events')) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (scenario.draftCheckpoint && url.searchParams.get('scope') === 'thread') {
        scenario.draftStream = response;
        response.write(': 等待用户续写\n\n');
        return;
      }
      const thread = url.pathname.includes('fixture-created')
        ? { id: 'fixture-created', title: '已创建隔离聊天', projectId: project.projectId }
        : scenario.desktopChat ? { ...source, projectId: project.projectId, cwd: project.path }
        : scenario.currentModel ? { ...source, model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' } : source;
      // 原生轮询只返回异步问题，共享请求随完整快照返回。
      const interactions = scenario.question ? [{
        id: 'question', kind: 'questions', turnId: 'question-turn', title: '隔离测试问题', replySupported: !scenario.readonlyQuestion,
        ...(scenario.question === 'async-message' ? { source: 'async-message' } : {}),
        skipSupported: scenario.question === 'shared', questions: [{ id: 'choice', question: '选择测试项', header: '测试', options: [{ label: '继续', description: '合成选项说明' }] }],
      }] : [];
      const turns = scenario.desktopChat ? [{
        id: 'desktop-turn', status: 'completed', durationMs: 82000, items: [
          { id: 'desktop-user', type: 'userMessage', content: [{ type: 'text', text: '检查项目首页的构建结果。' }] },
          { id: 'desktop-progress', type: 'agentMessage', phase: 'commentary', text: '正在核对合成项目的构建记录。' },
          { id: 'desktop-command', type: 'commandExecution', command: 'npm run build', status: 'completed', aggregatedOutput: '合成构建成功' },
          { id: 'desktop-image', type: 'imageView', path: '/fixture/check.png' },
          { id: 'desktop-image-2', type: 'imageView', path: '/fixture/second.png' },
          { id: 'desktop-files', type: 'fileChange', status: 'completed', detailsAvailable: true, detailVersion: 'v1', changes: [
            { path: '/fixture/project/src/main.ts', additions: 3, deletions: 1 },
            { path: '/fixture/project/src/ui.css', additions: 2, deletions: 0 },
            { path: '/fixture/project/README.md', additions: 1, deletions: 1 },
            { path: '/fixture/project/config.json', additions: 4, deletions: 0 },
          ] },
          { id: 'desktop-answer', type: 'agentMessage', phase: 'final_answer', text: '项目已完成构建。下一步可以从左侧切换到另一条对话，继续检查其任务进度。' },
        ],
      }] : scenario.composerMenu || scenario.stickyCode ? [{
        id: 'fixture-code-turn', status: 'completed', items: [{
          id: 'fixture-code', type: 'agentMessage',
          text: [...Array.from({ length: 36 }, (_, index) => '代码块之前的合成正文 ' + (index + 1)),
            scenario.stickyCode
              ? ['```powershell', ...Array.from({ length: 50 }, (_, index) => 'Write-Output "合成代码行 ' + (index + 1) + '"'), '```'].join('\n')
              : '```bash\nprintf "composer menu"\n```',
            ...Array.from({ length: 36 }, (_, index) => '代码块之后的合成正文 ' + (index + 1))].join('\n\n'),
        }],
      }] : scenario.connectionRecovery ? [{ id: 'recovery-turn', status: 'completed', items: [
        { id: 'recovery-answer', type: 'agentMessage', text: '连接恢复时保留的完整正文。' },
      ] }] : scenario.conversationFind ? Array.from({ length: 32 }, (_, index) => ({
        id: 'find-turn-' + index, status: 'completed', items: [
          { id: 'find-q-' + index, type: 'userMessage', content: [{ type: 'text', text: '查找样例 提问 ' + index }] },
          { id: 'find-a-' + index, type: 'agentMessage', text: '查找样例 回复 ' + index },
        ],
      })) : [];
      const snapshot = { thread, turns, nextCursor: null, connection: scenario.historyOnly ? 'history' : 'live',
        checkpoint: scenario.draftCheckpoint,
        capabilities: { ...currentCapabilities, ...(scenario.failedCreation && thread.id === 'fixture-created' ? { send: false } : {}) },
        ...(scenario.question === 'shared' ? {} : { syncMode: 'desktop-poll' }),
        firstTurnPending: !!(scenario.restoreCreation || scenario.failedCreation) && thread.id === 'fixture-created', interactions };
      response.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
      if (scenario.messageHandoff) scenario.publishMessages = items => response.write('event: snapshot\ndata: ' + JSON.stringify({
        ...snapshot, turns: [{ id: 'handoff-turn', status: 'completed', items }],
      }) + '\n\n');
      if (scenario.desktopChat || scenario.composerMenu || scenario.lateHooks || (scenario.conversationFind && scenario.desktopLayout)) {
        scenario.desktopStream = response;
        scenario.desktopSnapshot = snapshot;
      }
      if (scenario.connectionRecovery) {
        scenario.recoveryStream = response;
        scenario.recoverySnapshot = snapshot;
        scenario.recoveryConnections = (scenario.recoveryConnections || 0) + 1;
        const heartbeat = setInterval(() => response.write('event: heartbeat\ndata: {}\n\n'), 250);
        response.on('close', () => clearInterval(heartbeat));
      }
      if ((scenario.restoreCreation || scenario.failedCreation) && thread.id === 'fixture-created') {
        scenario.createdStream = response;
        scenario.createdSnapshot = snapshot;
      }
      return;
    }
    if (scenario.hookFailures?.delete(url.pathname)) return json({ message: '合成请求失败' }, 503);
    if (url.pathname.endsWith('/open')) return scenario.desktopNavigation ? json({ ok: true }) : json({ message: '未开放桌面导航' }, 503);
    if (url.pathname.endsWith('/hooks')) {
      const sources = [{ label: '合成项目配置', path: '/fixture/project/.codex/hooks.json', config: { hooks: { SessionStart: [] } } }];
      if (scenario.lateHooks) {
        await scenario.lateHooks.promise;
        for (let i = 1; i <= 16; i++) sources.push({
          label: i <= 2 ? '同名项目配置' : '合成项目的长路径配置来源 '.repeat(3) + i,
          path: '/fixture/' + i + '/.codex/hooks.json',
          config: { hooks: { SessionStart: [{ command: i === 1 ? scenario.firstHookCommand : 'fixture-' + i }] } },
        });
      }
      return json({ mode: 'read-only', pendingReview: null, sources, issues: [] });
    }
    if (url.pathname.endsWith('/history')) return json({ thread: source, turns: [], nextCursor: null });
    if (url.pathname.endsWith('/messages')) {
      if (scenario.messageHandoff) {
        scenario.receiveMessage({ id: input.requestId, accept: () => json({ accepted: true }) });
        return;
      }
      if (scenario.failedCreation) {
        scenario.finishMessage = () => json({ accepted: true });
        return;
      }
      return json({ accepted: true });
    }
    return json({});
  }
  if (scenario.webVersion && url.pathname === '/version.json') return json({ version: scenario.webVersion });
  if (scenario.webVersion && url.pathname === `/assets/upgrade-probe-${scenario.webVersion}.js`) {
    scenario.releaseUpgradeAsset = (status = 200) => {
      response.writeHead(status, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      response.end('export const prepared = true;');
    };
    if (!scenario.holdUpgradeAsset) scenario.releaseUpgradeAsset();
    return;
  }
  const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(webRoot + path.sep)) { response.writeHead(403); return response.end(); }
  try {
    response.setHeader('content-type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream');
    if (url.pathname === '/' && scenario.webUpgrade) {
      const html = fs.readFileSync(file, 'utf8');
      return response.end(scenario.webVersion ? html.replace(/(<meta name="app-version" content=")[^"]+/, '$1' + scenario.webVersion) : html);
    }
    if (url.pathname === '/sw.js' && scenario.webVersion) {
      response.setHeader('cache-control', 'no-store');
      return response.end(fs.readFileSync(file, 'utf8')
        .replace(/const buildVersion = [^;]+;/, `const buildVersion = '${scenario.webVersion}';`)
        .replace(/const buildAssets = (\[[^;]+\]);/, (_, assets) =>
          `const buildAssets = ${JSON.stringify([...JSON.parse(assets), `/assets/upgrade-probe-${scenario.webVersion}.js`])};`));
    }
    response.end(fs.readFileSync(file));
  } catch { response.writeHead(404); response.end(); }
});
const browser = await chromium.launch({ headless: true });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;

async function pageFor(viewport, engine = browser) {
  const context = await engine.newContext({ viewport, hasTouch: scenario.hasTouch ?? true, isMobile: viewport.width < 900,
    serviceWorkers: scenario.webUpgrade ? 'allow' : 'block', reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  if (scenario.pendingBatch) await context.addInitScript(({ entries, current }) => {
    localStorage.setItem('codex-mobile-pending-v2', JSON.stringify(entries.map(({ target, id }) => [target, { requestId: id }])));
    sessionStorage.setItem('codex-mobile-drafts', JSON.stringify({ [current]: '恢复时保留的新草稿' }));
  }, { entries: scenario.pendingBatch.entries, current: 'new:' + project.projectId });
  else if (scenario.local) await context.addInitScript(({ target, requestId, current, once }) => {
    if (once && sessionStorage.getItem('fixture-initialized')) return;
    if (once) sessionStorage.setItem('fixture-initialized', 'true');
    localStorage.setItem('codex-mobile-pending-v2', JSON.stringify([[target, { requestId }]]));
    sessionStorage.setItem('codex-mobile-drafts', JSON.stringify({ [current]: '恢复时保留的新草稿' }));
  }, { target: scenario.restoreCreation ? 'new:' + project.projectId : scenario.other ? 'other-chat' : source.id,
    requestId: savedId, current: scenario.restoreCreation ? 'new:' + project.projectId : source.id, once: !!scenario.webUpgrade });
  if (scenario.restoredImage) await context.addInitScript(({ target, id, size }) => {
    localStorage.setItem('codex-mobile-image-drafts', JSON.stringify({ [target]: [{
      id, name: 'expired.png', url: '/api/images/' + id, size, type: 'image/png',
    }] }));
  }, { target: source.id, id: imageId, size: syntheticImage.length });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => pageErrors.push({ scenario: scenario.name, width: viewport.width, message: error.message }));
  return { context, page };
}

async function verifyForegroundDraft(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  const send = page.locator('.composer .send-button:enabled');
  if (scenario.hasTouch) await input.tap();
  await input.fill('原稿');
  await input.press('End');
  await send.waitFor();
  if (scenario.hasTouch) {
    await page.setViewportSize({ width: scenario.width, height: scenario.width === 402 ? 420 : 240 });
    await page.locator('.composer-region.keyboard-open').waitFor();
  }
  const start = calls.length;
  const [check] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).searchParams.get('scope') === 'thread'),
    page.evaluate(() => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }
      delete document.hidden;
      window.dispatchEvent(new Event('pageshow'));
      window.dispatchEvent(new Event('focus'));
    }),
  ]);
  const params = new URL(check.url()).searchParams;
  assert.equal(params.get('threadId'), source.id);
  assert.equal(params.get('checkpoint'), scenario.draftCheckpoint);
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true);
  await page.keyboard.insertText('，继续写');
  await page.keyboard.press('Enter');
  if (scenario.hasTouch) await page.keyboard.insertText('第二行');
  const expected = scenario.hasTouch ? '原稿，继续写\n第二行' : '原稿，继续写';
  assert.equal(await input.innerText(), expected);
  scenario.draftStream.write('event: ready\ndata: ' + JSON.stringify({ connection: 'live', checkpoint: scenario.draftCheckpoint }) + '\n\n');
  await send.waitFor();
  assert.equal(await input.evaluate(field => field === document.activeElement), true);
  const messages = () => calls.slice(start).filter(call => call.method === 'POST' && call.path.endsWith('/messages'));
  assert.deepEqual(messages(), []);

  if (scenario.hasTouch) {
    assert.ok(await input.evaluate(field => {
      const rect = field.getBoundingClientRect();
      return field.closest('.composer-region.keyboard-open')
        && field.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }), '恢复发送后键盘仍展开，输入框中心未被遮挡');
    // 直接轻点当前坐标，避免定位器自动滚动掩盖短屏遮挡。
    const box = await send.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box && box.width >= 44 && box.height >= 44, '发送按钮触控范围至少为 44×44');
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
      '回前台续写后发送按钮完整留在键盘上方');
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  } else await page.keyboard.press('Enter');
  // 气泡出现时编辑器已暂时腾空，发送结束后再核对实际投递。
  await page.waitForFunction(() => document.querySelector('.composer-input')?.innerText === ''
    && document.querySelector('.send-button:not([aria-busy=true])'));
  const checks = calls.slice(start).filter(call => call.path === '/api/operations' || call.path === '/api/threads/' + source.id + '/events'
    || (call.path === '/api/events' && new URLSearchParams(call.query).get('scope') === 'thread'));
  assert.deepEqual(checks.map(call => call.path), ['/api/events']);
  assert.deepEqual(messages().map(call => [call.path, call.input.prompt]),
    [['/api/threads/' + source.id + '/messages', expected]]);
}

async function verifyConnectionRecovery(page) {
  await page.clock.install();
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.waitFor();
  await page.waitForFunction(() => document.querySelector('.navigation-connection')?.textContent.includes('已连接电脑'));
  const draft = await input.innerText();
  const pending = await page.evaluate(() => localStorage.getItem('codex-mobile-pending-v2'));
  const fail = async () => {
    // 先在连接正常时走完一次定期检查，避免自动补订阅抢在手动恢复场景的提示之前。
    await page.clock.fastForward(5_000);
    scenario.recoveryStream.write('event: desktop-error\ndata: {"message":"合成聊天同步失败"}\n\n');
    scenario.recoveryStream.write('event: snapshot\ndata: ' + JSON.stringify({ ...scenario.recoverySnapshot,
      connection: 'history', syncError: '合成聊天同步失败', capabilities: { ...capabilities, send: false },
    }) + '\n\n');
    await page.waitForFunction(() => document.querySelector('.navigation-connection')?.textContent.includes('连接待恢复'));
    const alert = page.getByRole('alert').filter({ hasText: '合成聊天同步失败' });
    assert.equal(await alert.isVisible(), false, '短暂断线不闪错误提示');
    await page.clock.fastForward(1_500);
    await alert.waitFor();
    await page.getByText('连接恢复时保留的完整正文。', { exact: true }).waitFor();
  };
  const recovered = async expected => {
    await page.getByRole('alert').filter({ hasText: '合成聊天同步失败' }).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.navigation-connection')?.textContent.includes('已连接电脑'));
    assert.equal(scenario.recoveryConnections, expected);
    assert.equal(await input.innerText(), draft);
    assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-pending-v2')), pending);
    assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true, 'unknown仍需核对，重连不能解除投递保护');
  };
  await fail();
  const retry = page.getByRole('button', { name: '重新连接', exact: true });
  const bounds = await retry.boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize().height, '真实容器中重连入口完整可见');
  await page.screenshot({ path: path.join(output, `connection-error-${scenario.width}.png`) });
  await retry.click();
  await recovered(2);
  await fail();
  await page.getByRole('button', { name: '关闭提示', exact: true }).click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('focus'));
    delete document.hidden;
  });
  await recovered(3);
  await fail();
  await page.getByRole('button', { name: '返回项目与聊天' }).click();
  await page.locator('.browser-thread').filter({ has: page.getByText(source.title, { exact: true }) }).click();
  await recovered(4);
  await fail();
  await page.reload();
  await input.waitFor();
  await recovered(5);
  await fail();
  await page.clock.fastForward(5_000);
  await recovered(6);
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.deepEqual(writes, [], '所有恢复只读，不重发unknown或创建聊天');
}

async function verifyWorkbench(page) {
  const start = calls.length;
  await page.goto(origin + '/?thread=' + source.id);
  await page.locator('.user-message').filter({ hasText: '检查项目首页的构建结果。' }).waitFor();
  const draft = page.getByRole('textbox', { name: '消息内容' });
  await draft.fill('协作前保留的草稿');
  assert.ok(!calls.slice(start).some(call => call.path === '/api/workbench'), '普通聊天不预取协作记录');
  if (!scenario.desktopLayout) await page.getByRole('button', { name: '对话更多操作' }).click();
  await page.getByRole('menuitem', { name: '协作工作台', exact: true }).click();
  const panel = page.locator('.workbench');
  await panel.getByRole('button', { name: '启用协作', exact: true }).click();
  const otherTask = panel.locator('summary').filter({ hasText: '另一端登记的首页核对' });
  await otherTask.waitFor();
  await panel.getByRole('alert').filter({ hasText: '已刷新' }).waitFor();
  await panel.getByRole('button', { name: '停用协作' }).click();
  await panel.getByRole('button', { name: '重新启用协作' }).waitFor();
  assert.ok(await otherTask.isVisible(), '停用后仍可查阅已有任务');
  await panel.getByRole('button', { name: '重新启用协作' }).click();
  await otherTask.click();
  const dispatch = panel.getByRole('button', { name: '派发任务', exact: true });
  await dispatch.click();
  assert.ok(await dispatch.isDisabled(), '发送前须单独确认这一版');
  await panel.locator('form summary').filter({ hasText: '依据' }).click();
  const form = await panel.locator('form').innerText();
  assert.match(form, /fixture-worker/);
  assert.match(form, /检查项目首页的构建结果/);
  await panel.getByRole('checkbox', { name: /确认发送本版任务/ }).check();
  await dispatch.click();
  await panel.getByText(/未确认是否送达/).waitFor();
  assert.equal(await dispatch.count(), 0, '未知结果不能再次派发');
  await panel.getByRole('button', { name: '核对进度与结果' }).click();
  await panel.getByRole('button', { name: '验收交付' }).waitFor();
  assert.match(await otherTask.innerText(), /待验收/);
  assert.match(await panel.locator('.task .delivery').innerText(), /首页通过合成检查/);
  await panel.getByRole('button', { name: '更换主对话' }).click();
  await panel.getByRole('searchbox').fill('参考');
  await panel.getByRole('combobox').selectOption(referencedChat.id);
  const confirm = panel.getByRole('button', { name: '确认换主' });
  await panel.getByRole('checkbox', { name: /我已核对/ }).check();
  assert.ok(await confirm.isDisabled(), '尚未核对原文和未决任务不能换主');
  await panel.getByRole('checkbox', { name: /检查项目首页的构建结果/ }).check();
  assert.ok(await confirm.isDisabled(), '未决任务必须单独确认');
  await panel.getByRole('checkbox', { name: /另一端登记的首页核对/ }).check();
  const denied = panel.getByRole('alert').filter({ hasText: '对话不可访问' });
  const reread = panel.getByRole('button', { name: '重新读取记录' });
  scenario.denyWorkbench = 'POST';
  await confirm.click();
  await denied.waitFor();
  assert.ok(await denied.evaluate(element => document.activeElement === element));
  assert.equal(await panel.locator('form').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /另一端登记的首页核对|检查项目首页的构建结果/);
  await reread.click();
  await confirm.waitFor();
  assert.equal(await panel.getByRole('combobox').inputValue(), referencedChat.id);
  await confirm.click();
  await panel.getByRole('status').getByRole('link').filter({ hasText: referencedChat.id }).waitFor();
  assert.equal(await panel.getByRole('button', { name: /启用协作|停用协作|登记任务|更换主对话/ }).count(), 0);
  assert.ok(await otherTask.isVisible());
  const refresh = panel.getByRole('button', { name: '刷新工作台' });
  const close = panel.getByRole('button', { name: '关闭协作工作台' });
  const url = origin + '/api/workbench?threadId=' + source.id;
  for (const next of [refresh, close]) {
    // 第二次在等待中移焦，同时模拟另一端更新了记录。
    const resume = Promise.withResolvers();
    await page.route(url, async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    await refresh.focus();
    const [pending] = await Promise.all([page.waitForRequest(url), page.keyboard.press('Enter')]);
    try {
      assert.ok(await refresh.isDisabled());
      assert.ok(await refresh.evaluate(button => button === document.activeElement));
      await page.keyboard.press('Enter');
      await refresh.evaluate(button => button.click());
      if (next === close) {
        scenario.group.revision++;
        await close.focus();
      }
    } finally {
      resume.resolve();
    }
    await pending.response();
    await page.locator('.workbench[aria-busy=false]').waitFor();
    assert.ok(await next.evaluate(button => button === document.activeElement));
  }
  scenario.denyWorkbench = 'GET';
  await refresh.click();
  await denied.waitFor();
  assert.equal(await otherTask.count(), 0);
  assert.equal(await panel.getByRole('link').count(), 0);
  await reread.click();
  await otherTask.waitFor();
  assert.equal(await panel.getByRole('button', { name: '登记任务' }).count(), 0);
  assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1), '工作台内容不横向溢出');
  await close.click();
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await draft.innerText(), '协作前保留的草稿');
  const actions = calls.slice(start).filter(call => call.path === '/api/workbench');
  assert.deepEqual(actions.map(call => call.method === 'GET' ? call.query : call.input), [
    '?threadId=' + source.id,
    { threadId: source.id, revision: 0, action: 'create' },
    '?threadId=' + source.id,
    { threadId: source.id, revision: 3, action: 'setEnabled', enabled: false },
    { threadId: source.id, revision: 4, action: 'setEnabled', enabled: true },
    { threadId: source.id, revision: 5, action: 'dispatch', taskId: 't1', attemptId: 'a1', confirm: 'send-task' },
    { threadId: source.id, revision: 7, action: 'collect', taskId: 't1', attemptId: 'a1' },
    { threadId: source.id, revision: 8, action: 'handoff', targetThreadId: referencedChat.id, sourceIds: ['s1'] },
    '?threadId=' + source.id,
    { threadId: source.id, revision: 8, action: 'handoff', targetThreadId: referencedChat.id, sourceIds: ['s1'] },
    '?threadId=' + source.id,
    '?threadId=' + source.id,
    '?threadId=' + source.id,
    '?threadId=' + source.id,
  ], '冲突后只刷新，下一次手动操作使用最新版本');
  assert.ok(actions.every(call => call.contract === '2'));
  assert.ok(!calls.slice(start).some(call => call.method !== 'GET' && call.path.startsWith('/api/threads')),
    '工作台操作不能创建或发送聊天');
}

async function verifyTakeover(page) {
  const start = calls.length;
  scenario.group = {
    id: 'group', threadId: source.id, enabled: true, revision: 6, supportsTakeover: true, handoffs: [],
    sources: [{ id: 's1', threadId: source.id, turnId: 'turn-source', itemId: 'user-source', text: '原始私有内容' }],
    tasks: [{ id: 't1', title: '核对首页', scope: '首页布局', acceptance: '无横向溢出', attempts: [
      { id: 'a1', threadId: 'fixture-worker', sourceIds: ['s1'], dispatch: {
        requestId: 'request-1', leaderThreadId: source.id, projectId: project.projectId, phase: 'accepted',
      } },
    ] }],
  };
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => { window.copiedDraft = text; } },
  }));
  await page.goto(origin + '/?thread=' + source.id);
  await page.locator('.user-message').filter({ hasText: '检查项目首页的构建结果。' }).waitFor();
  if (!scenario.desktopLayout) await page.getByRole('button', { name: '对话更多操作' }).click();
  await page.getByRole('menuitem', { name: '协作工作台', exact: true }).click();
  const panel = page.locator('.workbench');
  const button = name => panel.getByRole('button', { name, exact: true });
  const summary = panel.locator('.task > summary');
  await summary.click();
  await button('核对进度与结果').click();
  await button('查看交接草稿').waitFor();
  assert.match(await summary.innerText(), /对话已达轮次上限/);
  assert.match(await panel.innerText(), /checked-edit/);
  await button('查看交接草稿').click();
  const draft = panel.getByRole('textbox', { name: '交接草稿' });
  const material = await draft.inputValue();
  assert.equal(material.match(/^### \d\./gm).length, 5);
  assert.doesNotMatch(material, /原始私有内容/);
  await draft.fill(material + '\n手动补充');
  await button('复制交接草稿').click();
  assert.equal(await page.evaluate(() => window.copiedDraft), material + '\n手动补充');
  await button('取消').click();
  await button('查看交接草稿').click();
  const picker = panel.getByRole('combobox');
  const confirm = button('确认接手');
  assert.equal(await picker.inputValue(), '');
  assert.match(await picker.textContent(), /引用过原对话/);
  await picker.selectOption(referencedChat.id);
  assert.ok(await confirm.isDisabled());
  assert.ok((await panel.getByRole('link').filter({ hasText: referencedChat.id }).getAttribute('href')).includes(referencedChat.id));
  const check = panel.getByRole('checkbox', { name: /唯一接手人/ });
  await check.check();
  await draft.fill(material + '\n保留待核对的操作');
  await button('关闭协作工作台').click();
  await panel.waitFor({ state: 'hidden' });
  if (!scenario.desktopLayout) await page.getByRole('button', { name: '对话更多操作' }).click();
  await page.getByRole('menuitem', { name: '协作工作台', exact: true }).click();
  assert.equal(await draft.inputValue(), material + '\n保留待核对的操作');
  assert.ok(!await check.isChecked());
  assert.ok(await confirm.isDisabled());
  await panel.getByRole('searchbox').fill('参考');
  await picker.selectOption(referencedChat.id);
  assert.ok(calls.slice(start).some(call => call.path === '/api/thread-catalog'
    && new URLSearchParams(call.query).get('projectId') === project.projectId));
  await check.check();
  scenario.rejectTakeover = true;
  await confirm.click();
  await panel.getByRole('alert').filter({ hasText: '请先核对原操作回执' }).waitFor();
  assert.ok(await confirm.isDisabled());
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await check.check();
  await confirm.click();
  await button('登记交付').waitFor();
  assert.match(await summary.innerText(), /第 2 版 · 已接手/);
  assert.equal(await button('派发任务').count(), 0);
  await panel.locator('.version > summary').first().click();
  assert.match(await panel.innerText(), /limited-turn/);
  assert.match(await panel.innerText(), /查看接手对话/);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const writes = calls.slice(start).filter(call => call.path === '/api/workbench' && call.method === 'POST');
  const takeover = { action: 'takeover', taskId: 't1', attemptId: 'a1', revision: 7, threadId: source.id,
    targetThreadId: referencedChat.id, confirm: 'existing-worker' };
  assert.deepEqual(writes.map(call => call.input), [
    { action: 'collect', taskId: 't1', attemptId: 'a1', revision: 6, threadId: source.id }, takeover, takeover,
  ]);
  assert.ok(!calls.slice(start).some(call => call.method !== 'GET' && call.path.startsWith('/api/threads')));
}

async function verifyConversationFind(page) {
  await page.goto(origin + '/?thread=' + source.id);
  await page.locator('[data-history-row="find-a-31"]').waitFor();
  const trigger = page.getByRole('button', { name: scenario.desktopLayout ? '筛选我的提问' : '对话更多操作', exact: true });
  await trigger.click();
  if (scenario.desktopLayout) {
    await page.getByRole('button', { name: '全部正文', exact: true }).click();
  } else {
    assert.equal(await page.getByRole('menuitem', { name: '协作工作台' }).count(), 0, '旧版电脑未声明支持时隐藏工作台');
    await page.getByRole('menuitem', { name: '查找当前对话', exact: true }).click();
  }
  const search = page.getByRole('searchbox', { name: '搜索对话内容' });
  const list = page.locator('.find-results');
  const current = list.locator('.match-current');
  await current.filter({ hasText: '回复 31' }).waitFor();
  for (const scope of ['全部正文', '我的提问']) {
    assert.ok(await list.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop > element.firstElementChild.offsetHeight;
    }), '先将高亮行滚出视野，保持键盘选择不变');
    if (scope === '全部正文') {
      await search.fill('查找样例');
      await current.locator('mark').waitFor();
    } else {
      await page.getByRole('button', { name: scope, exact: true }).click();
      await current.filter({ hasText: '提问 31' }).waitFor();
    }
    assert.ok(await list.evaluate(element => element.scrollTop <= 1), scope + '首条命中应回到可视区');
  }
  await search.press('ArrowDown');
  const selected = page.getByRole('listbox', { name: '对话查找结果' }).getByRole('option', { selected: true });
  await selected.filter({ hasText: '提问 30' }).waitFor();
  assert.ok(await search.evaluate(element => element === document.activeElement), '移动高亮时保留查找框焦点');
  assert.equal(await search.getAttribute('aria-activedescendant'), await selected.getAttribute('id'));
  assert.equal(await current.getAttribute('id'), await selected.getAttribute('id'));
  await search.press('ArrowUp');
  await search.press('Enter');
  await page.locator('[data-history-row="find-q-31"].reading-hit').waitFor();
  assert.ok(await trigger.evaluate(element => element === document.activeElement), '定位后回到原查找入口');
  const back = page.getByRole('button', { name: '回到刚才' });
  if (scenario.desktopLayout) {
    const snapshot = scenario.desktopSnapshot;
    scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify({ ...snapshot, turns: [...snapshot.turns, {
      id: 'find-turn-32', status: 'completed', items: [
        { id: 'find-q-32', type: 'userMessage', content: [{ type: 'text', text: '查找样例 提问 32' }] },
      ],
    }] }) + '\n\n');
    await page.getByRole('button', { name: '定位提问 查找样例 提问 32', exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await selected.filter({ hasText: '提问 30' }).waitFor();
    assert.equal(await search.getAttribute('aria-activedescendant'), await selected.getAttribute('id'));
    await search.press('Escape');
    assert.ok(await trigger.evaluate(element => element === document.activeElement), '重开后退出仍回到提问导航');
    await page.locator('[data-history-row="find-q-31"].reading-hit').waitFor();
    const tick = page.getByRole('button', { name: '定位提问 查找样例 提问 30', exact: true });
    await tick.click();
    await page.locator('[data-history-row="find-q-30"].reading-hit').waitFor();
    assert.equal(await tick.getAttribute('aria-current'), 'location');
    const scroller = page.locator('.conversation-scroll');
    const position = await scroller.evaluate(element => element.scrollTop);
    await back.press('Control+f');
    await search.waitFor();
    assert.equal(await back.count(), 0, '查找期间隐藏返回按钮');
    await search.press('Escape');
    assert.ok(await back.evaluate(element => document.activeElement === element), '从回到刚才打开查找，退出后仍能用键盘返回');
    assert.equal(await scroller.evaluate(element => element.scrollTop), position);
    assert.equal(await tick.getAttribute('aria-current'), 'location');
    await page.keyboard.press('Enter');
    await page.locator('.rail-tick[aria-current="location"][aria-label="定位提问 查找样例 提问 32"]').waitFor();
  } else await back.click();
  await page.locator('.reading-hit').waitFor({ state: 'detached' });
}

async function verifyHistoryReturn(page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '搜索聊天', exact: true }).click();
  const query = page.getByRole('searchbox', { name: '搜索聊天', exact: true });
  await query.fill('隔离');
  const row = page.getByRole('dialog', { name: '搜索聊天', exact: true }).locator('.browser-thread').filter({ has: page.getByText(source.title, { exact: true }) });
  await row.click();
  const back = page.getByRole('button', { name: '返回项目与聊天' });
  await back.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('thread'), source.id);
  await page.goBack();
  await row.waitFor();
  assert.equal(await query.inputValue(), '隔离');
  assert.equal(new URL(page.url()).searchParams.has('thread'), false);
  await page.goForward();
  await back.click();
  await row.waitFor();
  assert.equal(await query.inputValue(), '隔离');
  await row.click();
  await page.waitForURL(url => url.searchParams.get('thread') === source.id);
  await page.reload();
  await back.click();
  await page.getByRole('button', { name: '搜索聊天', exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has('thread'), false);
}

async function verifyChatMenuResize(page, trigger, size) {
  const actions = page.getByRole('menu', { name: '对话操作' });
  const target = await actions.getByRole('menuitem', { disabled: false }).last().elementHandle();
  await page.keyboard.press('End');
  assert.ok(await target.evaluate(focusedMenuItemVisible), '缩窗前最后一个可用对话操作已聚焦且可点击');
  await page.setViewportSize(size);
  await page.waitForFunction(height => {
    const panel = document.querySelector('#chat-options');
    const topbar = panel.closest('.chat-topbar');
    return panel.clientHeight < height && panel.scrollTop > 0
      && panel.closest('.chat-pane').style.getPropertyValue('--chat-top') === Math.ceil(topbar.getBoundingClientRect().height) + 'px';
  }, size.height);
  await page.waitForFunction(focusedMenuItemVisible, target);

  // 将末项贴近菜单下沿，避免缩窗后的居中留白恰好容纳整条错误提示。
  const before = await target.evaluate(button => {
    const panel = button.closest('#chat-options');
    const bounds = panel.getBoundingClientRect();
    panel.scrollTop += button.getBoundingClientRect().bottom - bounds.bottom + panel.clientTop;
    return { top: bounds.top, height: panel.clientHeight };
  });
  assert.ok(await target.evaluate(focusedMenuItemVisible), '顶栏变化前末项在菜单底部完整可见');
  // 先走完定期连接检查，在下一次自动重连前用同一订阅恢复。
  await page.clock.fastForward(5_000);
  const stream = scenario.desktopStream;
  stream.write('event: desktop-error\ndata: {"message":"合成聊天同步失败"}\n\n');
  await page.locator('.header-status.disconnected').waitFor({ state: 'attached' });
  await page.clock.fastForward(1_500);
  const alert = page.locator('.chat-topbar').getByRole('alert').filter({ hasText: '合成聊天同步失败' });
  await alert.waitFor();
  await page.waitForFunction(({ top, height }) => {
    const panel = document.querySelector('#chat-options');
    return panel.getBoundingClientRect().top > top && panel.clientHeight < height;
  }, before);
  await page.waitForFunction(focusedMenuItemVisible, target);

  const snapshot = scenario.desktopSnapshot;
  stream.write('event: snapshot\ndata: ' + JSON.stringify({
    ...snapshot, capabilities: { ...snapshot.capabilities, desktopNavigation: true },
  }) + '\n\n');
  await alert.waitFor({ state: 'detached' });
  await page.waitForFunction(({ top, height }) => {
    const panel = document.querySelector('#chat-options');
    return panel.getBoundingClientRect().top === top && panel.clientHeight === height;
  }, before);
  await page.waitForFunction(focusedMenuItemVisible, target);
  assert.ok(scenario.desktopStream === stream, '错误消失时仍使用原聊天订阅');
  const openDesktop = actions.getByRole('menuitem', { name: '在电脑上打开' });
  await page.keyboard.press('End');
  assert.ok(await openDesktop.evaluate(focusedMenuItemVisible), '恢复连接后可键盘到达新增的可用操作');
  stream.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
  await page.waitForFunction(menu => menu === document.activeElement, await actions.elementHandle());
  assert.ok(await openDesktop.isDisabled(), '撤权后焦点留在对话操作菜单');
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(focusedMenuItemVisible, target);
  await page.keyboard.press('Escape');
  await page.locator('#chat-options').waitFor({ state: 'hidden' });
  assert.ok(await trigger.evaluate(button => button === document.activeElement), '错误恢复后关闭对话菜单回到原入口');
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
}

async function verifyShortMenuSwitch(page, chatTrigger) {
  const plus = page.locator('.composer-plus');
  const menu = page.locator('#composer-menu');
  const panel = page.locator('#chat-options');
  const backdrop = page.locator('.composer-menu-backdrop');
  const firstAction = page.getByRole('menu', { name: '对话操作' }).getByRole('menuitem', { disabled: false }).first();
  // 直接点入口中心，避免自动重试等到遮罩退场后才点击。
  async function pressCenter(button) {
    const box = await button.boundingBox();
    assert.ok(box, '菜单入口应可见');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    if (scenario.desktopChat || scenario.hasTouch === false) await page.mouse.click(x, y);
    else await page.touchscreen.tap(x, y);
  }

  await page.keyboard.press('Enter');
  await page.waitForFunction(focusedMenuItemVisible, await firstAction.elementHandle());
  await pressCenter(plus);
  const photo = menu.getByRole('menuitem', { name: '添加照片' });
  await page.waitForFunction(focusedMenuItemVisible, await photo.elementHandle());
  assert.equal(await chatTrigger.getAttribute('aria-expanded'), 'false');
  assert.equal(await plus.getAttribute('aria-expanded'), 'true');
  assert.equal(await backdrop.count(), 1, '切到加号菜单时只有一层遮罩');

  await pressCenter(chatTrigger);
  await menu.waitFor({ state: 'detached' });
  assert.equal(await plus.getAttribute('aria-expanded'), 'false');
  assert.equal(await chatTrigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await backdrop.count(), 1, '切回对话菜单时只有一层遮罩');
  if (scenario.desktopChat) {
    assert.ok(await panel.evaluate(el => el === document.activeElement && el.scrollTop === 0), '桌面鼠标切回后从面板顶部阅读');
  } else {
    await page.waitForFunction(focusedMenuItemVisible, await firstAction.elementHandle());
  }
  // 不等退场结束，直接从当前焦点重开，避免自动定位入口掩盖回焦失败。
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.waitForFunction(focusedMenuItemVisible, await firstAction.elementHandle());
  assert.equal(await chatTrigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await backdrop.count(), 1, '短窗连续关闭重开后只保留一层遮罩');
  await page.keyboard.press('Escape');
  await backdrop.waitFor({ state: 'detached' });
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await chatTrigger.getAttribute('aria-expanded'), 'false');
  assert.ok(await chatTrigger.evaluate(button => button === document.activeElement), '切换后退出回到最后使用的入口');
}

async function checkMenuWithLongError(page, focusedAction) {
  // 只模拟顶栏占位，避免断线重连改变菜单的可用操作。
  const banner = await page.locator('.chat-topbar').evaluateHandle(topbar => {
    const error = document.createElement('div');
    error.className = 'error-banner';
    error.appendChild(document.createElement('span')).textContent = '合成错误提示'.repeat(40);
    const retry = error.appendChild(document.createElement('button'));
    retry.className = 'text-button';
    retry.textContent = '重新连接';
    const close = error.appendChild(document.createElement('button'));
    close.className = 'icon-button';
    close.setAttribute('aria-label', '关闭提示');
    return topbar.appendChild(error);
  });
  await page.waitForFunction(error => {
    const pane = error.closest('.chat-pane');
    const height = Math.ceil(error.parentElement.getBoundingClientRect().height);
    return pane.style.getPropertyValue('--chat-top') === height + 'px' && pane.querySelector('#composer-menu')?.clientHeight === 60;
  }, banner);
  await page.waitForFunction(focusedMenuItemVisible, focusedAction);
  assert.ok(await banner.evaluate(error => {
    const text = error.querySelector('span');
    text.scrollTop = text.scrollHeight;
    return getComputedStyle(text).overflowY === 'auto' && text.scrollTop > 0 && [...error.querySelectorAll('button')].every(button => {
      const box = button.getBoundingClientRect();
      return box.height >= 44 && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
  }), '长错误可以独立滚动，重连和关闭按钮仍完整可点');
  assert.ok(await page.locator('#composer-menu').evaluate(panel => {
    const rect = panel.getBoundingClientRect();
    return rect.top >= document.querySelector('.chat-topbar').getBoundingClientRect().bottom
      && rect.bottom <= document.querySelector('.composer-toolbar').getBoundingClientRect().top - 4;
  }), '210px 高时菜单避开错误顶栏并与工具行留出间隔');
  return banner;
}

async function verifyComposerMenuRevocation(page, menu) {
  const snapshot = scenario.desktopSnapshot;
  const stream = scenario.desktopStream;
  stream.write('event: snapshot\ndata: ' + JSON.stringify({
    ...snapshot, capabilities: { ...snapshot.capabilities, delegation: true },
  }) + '\n\n');
  const delegate = menu.getByRole('menuitem', { name: '交给子智能体' });
  await delegate.focus();
  await page.waitForFunction(focusedMenuItemVisible, await delegate.elementHandle());
  stream.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
  await delegate.waitFor({ state: 'detached' });
  assert.ok(await menu.evaluate(el => el === document.activeElement), '委派项移除后焦点留在加号菜单');

  stream.write('event: snapshot\ndata: ' + JSON.stringify({
    ...snapshot, capabilities: { ...snapshot.capabilities, delegation: true },
  }) + '\n\n');
  await delegate.waitFor();
  const input = page.getByRole('textbox', { name: '消息内容' });
  await delegate.focus();
  await input.focus();
  stream.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
  await delegate.waitFor({ state: 'detached' });
  assert.ok(await input.evaluate(el => el === document.activeElement), '撤权前已移焦到输入框时不抢回菜单焦点');
  await menu.focus();
  await page.keyboard.press('Home');
  assert.ok(await menu.getByRole('menuitem', { name: '添加照片' }).evaluate(focusedMenuItemVisible), '撤权后可从菜单根回到首项');
}

async function verifyComposerMenu(page) {
  const initial = page.viewportSize();
  const mouseOnly = scenario.hasTouch === false;
  const resizeMenus = scenario.width === 402 || mouseOnly;
  if (resizeMenus) await page.clock.install();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('打开菜单时保留草稿');
  const trigger = page.getByRole('button', { name: '更多操作', exact: true });
  await trigger.click();
  const addPhoto = page.getByRole('menuitem', { name: '添加照片' });
  const menu = page.locator('#composer-menu');
  const codeHeader = page.locator('.md-editor-code-head');
  await codeHeader.waitFor({ state: 'attached' });
  const photoBounds = await addPhoto.boundingBox();
  const point = { x: photoBounds.x + photoBounds.width / 2, y: photoBounds.y + photoBounds.height / 2 };
  await codeHeader.evaluate((header, point) => {
    const scroller = header.closest('.conversation-scroll');
    const codeBlock = header.closest('.md-editor-code');
    scroller.scrollTop += codeBlock.getBoundingClientRect().top + header.offsetHeight / 2 - point.y;
  }, point);
  const layers = await page.evaluate(point => {
    const elements = document.elementsFromPoint(point.x, point.y);
    return { includesHeader: elements.some(element => element.closest('.md-editor-code-head')),
      menuOnTop: !!elements[0]?.closest('#composer-menu') };
  }, point);
  assert.ok(layers.includesHeader, '测试点必须实际与代码块标题重叠');
  assert.ok(layers.menuOnTop, '重叠处的点击必须由添加内容菜单接收');
  if (!mouseOnly) await page.screenshot({ path: path.join(output, 'composer-menu-open-' + scenario.width + '.png') });
  const plan = menu.getByRole('menuitemradio', { name: '规划', disabled: false });
  await plan.waitFor();
  assert.ok(await addPhoto.evaluate(focusedMenuItemVisible), '打开菜单后首个操作须聚焦在完整可见、可点击的菜单项上');
  if (scenario.width === 874) {
    assert.ok(await plan.evaluate(button => button.getBoundingClientRect().bottom >
      button.closest('[role="menu"]').getBoundingClientRect().bottom), '短横屏应有需要滚动才能看到的可用项');
  }
  for (const [key, item] of [['End', plan], ['ArrowDown', addPhoto], ['ArrowUp', plan], ['Home', addPhoto]]) {
    await page.keyboard.press(key);
    assert.ok(await item.evaluate(focusedMenuItemVisible), key + ' 后焦点须落在完整可见、可点击的菜单项上');
    if (key === 'End' && resizeMenus) {
      assert.equal(await menu.evaluate(element => element.scrollTop), 0, '缩窗前完整显示菜单');
      await page.setViewportSize(mouseOnly ? { width: 960, height: 320 } : { width: 874, height: 402 });
      await page.waitForFunction(() => document.querySelector('#composer-menu')?.scrollTop > 0);
      assert.ok(await plan.evaluate(focusedMenuItemVisible), '缩窗或转横屏后原焦点项仍完整可见且中心可点击');
      await page.setViewportSize({ width: mouseOnly ? 960 : 568, height: 210 });
      await page.waitForFunction(() => document.querySelector('#composer-menu')?.clientHeight === 60);
      await page.waitForFunction(focusedMenuItemVisible, await plan.elementHandle());
      assert.ok(await menu.evaluate(panel => {
        const box = panel.getBoundingClientRect();
        const header = document.querySelector('.chat-topbar').getBoundingClientRect();
        const toolbar = panel.closest('.composer').querySelector('.composer-toolbar').getBoundingClientRect();
        return box.top >= header.bottom && box.bottom <= toolbar.top - 4;
      }), '极短窗菜单避开顶栏和工具行');
      const banner = await checkMenuWithLongError(page, await plan.elementHandle());
      for (const [key, item] of [['Home', addPhoto], ['End', plan]]) {
        await page.keyboard.press(key);
        assert.ok(await item.evaluate(focusedMenuItemVisible), key + ' 后极短窗菜单项完整可见且可点击');
      }
      if (!mouseOnly) {
        await page.setViewportSize({ width: 568, height: 240 });
        const safeArea = await page.addStyleTag({ content: ':root { --safe-bottom: 21px; }' });
        await page.waitForFunction(() => {
          const menu = document.querySelector('#composer-menu').getBoundingClientRect();
          const toolbar = document.querySelector('.composer-toolbar').getBoundingClientRect();
          return innerHeight === 240 && toolbar.bottom <= innerHeight - 21
            && menu.top >= document.querySelector('.chat-topbar').getBoundingClientRect().bottom
            && menu.bottom <= toolbar.top - 4;
        });
        assert.ok(await plan.evaluate(focusedMenuItemVisible), '长错误与底部安全区同时存在时保留原操作');
        await safeArea.evaluate(element => element.remove());
      }
      await banner.evaluate(element => element.remove());
      assert.equal(await page.locator('.composer-region').evaluate(region => getComputedStyle(region).paddingBottom), '12px');
      await page.setViewportSize(initial);
      await page.waitForFunction(() => document.querySelector('#composer-menu')?.scrollTop === 0);
      assert.ok(await plan.evaluate(focusedMenuItemVisible), '恢复高度后保留同一焦点项');
    }
  }
  if (resizeMenus) await verifyComposerMenuRevocation(page, menu);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  assert.ok(await trigger.evaluate(button => button === document.activeElement), '退出后焦点回到原入口');
  await page.keyboard.press('Enter');
  await addPhoto.waitFor();
  if (mouseOnly) {
    const backdrop = page.locator('.composer-menu-backdrop');
    assert.equal(await page.evaluate(() => matchMedia('(any-pointer: coarse)').matches), false, '使用纯键鼠环境');
    assert.equal(await page.locator('.desktop-workspace').count(), 0, '窄窗网页使用单栏布局');
    assert.ok(await addPhoto.evaluate(focusedMenuItemVisible), '键盘重开后首项聚焦且可点击');
    await backdrop.click();
    await menu.waitFor({ state: 'detached' });
    await backdrop.waitFor({ state: 'detached' });
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.ok(await trigger.evaluate(button => button === document.activeElement), '点击遮罩关闭加号菜单后焦点回到入口');
    assert.equal(await input.innerText(), '打开菜单时保留草稿');

    await trigger.click();
    await addPhoto.waitFor();
    // 点击输入框会冒泡关闭菜单，单独移焦才能验证菜单外的 Escape。
    await input.focus();
    await page.setViewportSize({ width: 960, height: 320 });
    await page.waitForFunction(() => {
      const panel = document.querySelector('#composer-menu');
      return panel && panel.scrollHeight > panel.clientHeight;
    });
    assert.ok(await input.evaluate(field => field === document.activeElement), '菜单高度变化不抢回已移走的焦点');
    assert.ok(await page.getByRole('button', { name: '收起更多操作', exact: true }).isVisible());
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    await backdrop.waitFor({ state: 'detached' });
    assert.ok(await input.evaluate(field => field === document.activeElement), '菜单外退出不抢走输入焦点');
    await page.setViewportSize({ width: 960, height: 480 });
    await page.waitForFunction(() => document.querySelector('.app-shell').clientHeight === 480);
    assert.ok(await input.evaluate(field => field === document.activeElement), '菜单外退出后调整窗口仍保留输入焦点');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  } else {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), addPhoto.click()]);
    await picker.setFiles([]);
  }
  if (resizeMenus) {
    await menu.waitFor({ state: 'detached' });
    const chatTrigger = page.getByRole('button', { name: '对话更多操作' });
    await chatTrigger.press('Enter');
    await verifyChatMenuResize(page, chatTrigger, { width: mouseOnly ? 960 : 568, height: 240 });
    if (mouseOnly) await page.emulateMedia({ reducedMotion: 'no-preference' });
    await verifyShortMenuSwitch(page, chatTrigger);
    await page.setViewportSize(initial);
    await page.waitForFunction(() => document.querySelector('.app-shell').clientHeight === innerHeight);
    assert.ok(await chatTrigger.evaluate(button => button === document.activeElement), '恢复窗口尺寸后保留入口焦点');
    if (mouseOnly) {
      await page.keyboard.press('Enter');
      await page.getByRole('menu', { name: '对话操作' }).waitFor();
      await input.focus();
      await page.setViewportSize({ width: 960, height: 240 });
      await page.waitForFunction(() => {
        const panel = document.querySelector('#chat-options');
        return panel.clientHeight > 0 && panel.scrollHeight > panel.clientHeight;
      });
      assert.ok(await input.evaluate(field => field === document.activeElement), '对话菜单缩窗不抢回已移走的焦点');
      await page.keyboard.press('Escape');
      await page.locator('.composer-menu-backdrop').waitFor({ state: 'detached' });
      await page.locator('#chat-options').waitFor({ state: 'hidden' });
      await page.setViewportSize(initial);
      await page.waitForFunction(() => document.querySelector('.app-shell').clientHeight === innerHeight);
      assert.ok(await input.evaluate(field => field === document.activeElement), '对话菜单外退出和还原窗口后保留输入焦点');
    }
  }
  assert.equal(await input.innerText(), '打开菜单时保留草稿');
}

async function verifyStickyCode(page) {
  await page.emulateMedia({ colorScheme: scenario.width === 874 ? 'light' : 'dark' });
  await page.goto(origin + '/?thread=' + source.id);
  const header = page.locator('.md-editor-code-head');
  const code = page.locator('.md-editor-code pre');
  await header.waitFor({ state: 'attached' });
  if (!await code.isVisible()) await header.click({ position: { x: 16, y: 16 } });
  await code.waitFor({ state: 'visible' });
  const geometry = await header.evaluate(async head => {
    const scroller = head.closest('.conversation-scroll');
    const block = head.closest('.md-editor-code');
    const topbar = document.querySelector('.chat-topbar');
    scroller.scrollTop += block.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 120;
    await new Promise(requestAnimationFrame);
    return {
      topbarBottom: topbar.getBoundingClientRect().bottom,
      headerTop: head.getBoundingClientRect().top,
      blockTop: block.getBoundingClientRect().top,
    };
  });
  assert.ok(geometry.blockTop < geometry.topbarBottom - 100, '已将展开的代码块滚过顶栏');
  assert.ok(Math.abs(geometry.headerTop - geometry.topbarBottom) < 1,
    '粘性代码标题须贴住顶栏，禁止正文从上方露出：' + JSON.stringify(geometry));
  await page.screenshot({ path: path.join(output, 'sticky-code-webkit-pinned-' + scenario.width + '.png') });
  await header.click({ position: { x: 16, y: 16 } });
  await code.waitFor({ state: 'hidden' });
}

async function verifyOfficialModel(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const settings = page.getByRole('button', { name: '模型与思考强度', exact: true });
  await settings.click();
  const sheet = page.locator('dialog[open].sheet-ready');
  await sheet.locator('#chat-model:not(:disabled)').waitFor();
  assert.equal(await sheet.locator('#chat-channel, #chat-channel-key').count(), 0);
  await sheet.getByRole('searchbox', {name:'模型'}).fill('sample-27');
  const list = sheet.getByRole('group', { name:'可用模型' });
  assert.equal(await list.getByRole('button').count(), 1);
  await list.getByRole('button').click();
  await sheet.getByRole('button', { name: '用于下次发送' }).click();
  await sheet.waitFor({ state: 'hidden' });
  await page.getByRole('textbox', { name: '消息内容' }).fill('核对模型');
  const [sent] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/messages') && response.request().method() === 'POST'),
    page.getByRole('button', { name: '发送消息', exact: true }).click(),
  ]);
  const payload = sent.request().postDataJSON();
  assert.equal(payload.model, 'gpt-sample-27');
  assert.ok(!Object.keys(payload).some(key => /channel/i.test(key)));
  assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/channel')).length, 0);
}

async function verifyCurrentModel(page) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin + '/?thread=' + source.id);
  const settings = page.getByRole('button', { name: '模型与思考强度', exact: true });
  await settings.click();
  const model = page.getByLabel('模型', { exact: true });
  const effort = page.getByLabel('思考强度', { exact: true });
  const modelChoice = await model.locator('option:checked').textContent();
  const effortChoice = await effort.locator('option:checked').textContent();
  assert.deepEqual([modelChoice, effortChoice], ['6.2 Sol（当前对话）', '极高（当前）']);
  assert.deepEqual([await model.inputValue(), await effort.inputValue()], ['', '']);
  const dialog = page.locator('dialog[open].sheet-ready');
  await dialog.screenshot({ path: path.join(output, 'current-model-open-' + scenario.width + '.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '用于下次发送', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('textbox', { name: '消息内容' }).fill('沿用当前模型和思考强度');
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/threads/' + source.id + '/messages' && response.request().method() === 'POST'),
    page.getByRole('button', { name: '发送消息', exact: true }).click(),
  ]);
  assert.ok(response.ok());
  const message = response.request().postDataJSON();
  assert.equal(message.model, undefined);
  assert.equal(message.thinking, undefined);
}

async function verifyMessageHandoff(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  const receipt = page.locator('.composer-support .sr-only[role=status]').filter({ hasText: '电脑已接收消息' });
  const official = page.locator('.user-bubble');
  async function send() {
    const message = new Promise(resolve => { scenario.receiveMessage = resolve; });
    await input.fill('同一段输入');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    return message;
  }
  await input.waitFor();
  const room = () => page.locator('.conversation-scroll').evaluate(node => node.clientHeight);
  const before = await room();
  const first = await send();
  await page.locator('.send-button[aria-busy=true]').waitFor();
  await official.getByText('同一段输入', { exact: true }).first().waitFor();
  assert.equal(await room(), before, '发送中不挤压正文');
  first.accept();
  await receipt.waitFor({ state: 'attached' });
  assert.equal(await official.count(), 1);
  assert.equal(await room(), before, '电脑已接收时不增加回执行');
  const firstItem = { id: 'official-delegation', type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread',
    output: '<codex_delegation><source_thread_id>fixture-chat</source_thread_id><input>同一段输入</input></codex_delegation>' };
  scenario.publishMessages([firstItem]);
  await page.locator('.chat-creation-request').waitFor();
  assert.equal(await official.count(), 1, '正式回显和待发气泡只显示一条');
  assert.equal(await receipt.count(), 1, '同文只能合并展示，不能确认投递');
  assert.equal(await room(), before);
  const second = await send();
  assert.notEqual(first.id, second.id);
  scenario.publishMessages([firstItem, { id: 'official-second', type: 'userMessage', clientId: second.id,
    content: [{ type: 'text', text: '同一段输入' }] }]);
  await page.locator('.message-arrival').waitFor({ state: 'detached' });
  second.accept();
  await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
  assert.equal(await official.count(), 2);
  assert.equal(await receipt.count(), 0, '正式输入已出现，迟到的回执不应重新挂上提示');
  const third = await send();
  await input.fill('等待期间写的新内容');
  await input.fill('同一段输入');
  third.accept();
  await receipt.waitFor({ state: 'attached' });
  assert.equal(await input.innerText(), '同一段输入', '旧回执只清理原草稿，后来重新输入的同文仍待发送');
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/messages'));
  assert.deepEqual(writes.map(call => call.input.requestId), [first.id, second.id, third.id]);
}

async function uploadDraftImage(page) {
  await page.getByLabel('选择发送的图片').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: syntheticImage });
  // 上传完成会替换缩略图的 ID，等临时节点退场后再检查唯一的正式图片。
  await page.waitForFunction(() => document.querySelectorAll('.composer-attachments img').length === 1
    && !document.querySelector('.composer-attachments :is(.image-state, .image-failed, .attachment-leave-active)'));
  await page.locator('.composer-attachments img').waitFor();
}

async function verifySubmission(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.waitFor();
  if (scenario.local) assert.equal(await input.innerText(), '恢复时保留的新草稿', '恢复旧回执不能清除当前草稿');
  if (scenario.question) {
    if (scenario.readonlyQuestion) {
      await page.getByText('选择测试项', { exact: true }).waitFor();
      await page.getByRole('listitem').filter({ hasText: '继续：合成选项说明' }).waitFor();
      assert.equal(await page.locator('.interaction-submit').count(), 0);
      const openDesktop = page.getByRole('button', { name: '在电脑上打开', exact: true });
      assert.equal(await openDesktop.count(), scenario.desktopNavigation ? 1 : 0);
      if (scenario.desktopNavigation) {
        await input.fill('打开桌面不清草稿');
        await openDesktop.click();
        await page.getByText('电脑已接受打开对话的请求。', { exact: true }).waitFor();
        assert.equal(await input.innerText(), '打开桌面不清草稿');
        const opens = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/open'));
        assert.equal(opens.length, 1);
        assert.equal(opens[0].path, '/api/threads/' + source.id + '/open');
        assert.equal(opens[0].contract, '2');
      }
    } else {
      await page.locator('.interaction-submit').waitFor();
      assert.equal(await page.locator('.interaction-submit').isDisabled(), true);
      assert.doesNotMatch(await page.locator('.interaction-status').innerText(), /重新连接后即可回复/);
    }
    assert.equal(await page.locator('.composer-dock').evaluate(element => element.inert), false, '不可回复卡片不能锁住普通输入');
  }
  if (scenario.image) {
    await input.fill('');
    await uploadDraftImage(page);
  } else await input.fill('固定回归测试文字');
  if (scenario.restoredImage) {
    const expired = page.getByText('已失效', { exact: true });
    await expired.waitFor();
    assert.match(await expired.getAttribute('title'), /移除后重新选择/);
  }
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  await page.waitForFunction(expected => document.querySelector('[aria-label="发送消息"]')?.disabled === !expected, scenario.enabled);
  if (scenario.enabled) {
    await send.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
    if (scenario.image) await page.locator('.composer-attachments').waitFor({ state: 'hidden' });
  } else {
    await input.press('Control+Enter');
    assert.equal(await input.innerText(), '固定回归测试文字');
  }
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/messages'));
  assert.equal(writes.length, scenario.enabled ? 1 : 0);
  if (writes.length) {
    assert.equal(writes[0].contract, '2');
    assert.deepEqual(writes[0].input.images, scenario.image ? [imageId] : []);
    assert.equal(writes[0].input.prompt, scenario.image ? '' : '固定回归测试文字');
  }
  if (scenario.local) assert.ok(calls.some(call => call.scenario === scenario.name && call.viewport === scenario.width
    && call.path === '/api/operations' && new URLSearchParams(call.query).get('ids') === savedId));
  if (scenario.operationFailure) {
    const checkUrl = origin + '/api/operations';
    const checkpoint = calls.length;
    for (const area of ['.composer-region', '.navigation-pane']) {
      const region = page.locator(area);
      const retry = region.getByRole('button', { name: '重新核对', exact: true });
      const failure = region.getByText(/操作状态暂时无法核对/);
      await failure.waitFor();
      await retry.focus();
      await Promise.all([page.waitForResponse(checkUrl), page.keyboard.down('Enter')]);
      await failure.waitFor();
      assert.ok(await retry.isEnabled(), '核对失败后原入口恢复可用');
      assert.ok(await retry.evaluate(button => button === document.activeElement), '核对失败后原入口保持焦点');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');

      // 松开再按可重试。等待时再按或点击都不能多读，主动移焦后不抢回焦点。
      const next = area === '.composer-region' ? input : region.locator('.navigation-search-launch');
      const resume = Promise.withResolvers();
      await page.route(checkUrl, async route => {
        await resume.promise;
        await route.continue();
      }, { times: 1 });
      const [pending] = await Promise.all([page.waitForRequest(checkUrl), page.keyboard.press('Enter')]);
      try {
        assert.equal(await retry.getAttribute('aria-disabled'), 'true');
        assert.ok(await retry.evaluate(button => button === document.activeElement));
        await page.keyboard.press('Enter');
        await retry.evaluate(button => button.click());
        await next.focus();
      } finally {
        resume.resolve();
      }
      await pending.response();
      await failure.waitFor();
      assert.ok(await retry.isEnabled(), '主动移焦后再次失败仍可重试');
      assert.ok(await next.evaluate(element => element === document.activeElement));
      if (area === '.composer-region') {
        assert.equal(await input.innerText(), '固定回归测试文字');
        assert.equal(await send.isDisabled(), true);
        await page.getByRole('button', { name: '返回项目与聊天' }).click();
      }
    }
    const checks = calls.slice(checkpoint).filter(call => call.path.startsWith('/api/operations') || call.path.endsWith('/messages'));
    assert.deepEqual(checks.map(call => [call.method, call.path, call.query]), Array(4).fill(['GET', '/api/operations', '']));
  }
  if (scenario.restoredImage) {
    assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'HEAD').length, 1);
    await page.getByRole('button', { name: '移除图片：expired.png' }).click();
    assert.equal(await input.innerText(), '固定回归测试文字');
    await send.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
    const recovered = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/messages'));
    assert.equal(recovered.length, 1);
    assert.deepEqual(recovered[0].input.images, []);
  }
  if (scenario.closeUnknown) {
    const composer = page.locator('.composer-region');
    const retry = composer.getByRole('button', { name: '重新核对', exact: true });
    const close = composer.getByRole('button', { name: '已核对，结束等待', exact: true });
    for (const button of [retry, close]) {
      await button.scrollIntoViewIfNeeded();
      await button.click({ trial: true });
    }
    const bounds = [];
    for (const button of [retry, close]) {
      const geometry = await button.evaluate(element => {
        const box = element.getBoundingClientRect();
        const clip = { top: 0, right: innerWidth, bottom: innerHeight, left: 0 };
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor);
          const rect = ancestor.getBoundingClientRect();
          if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
            clip.left = Math.max(clip.left, rect.left); clip.right = Math.min(clip.right, rect.right);
          }
          if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
            clip.top = Math.max(clip.top, rect.top); clip.bottom = Math.min(clip.bottom, rect.bottom);
          }
        }
        return { box: box.toJSON(), clip, label: element.textContent };
      });
      const { box, clip, label } = geometry;
      assert.ok(box.width >= 44 && box.height >= 44, `${label}触控范围至少44px`);
      assert.ok(box.left >= clip.left - 0.5 && box.right <= clip.right + 0.5
        && box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5, `${label}完整位于视口和祖先可见区域`);
      bounds.push(box);
    }
    if (Math.abs(bounds[0].top - bounds[1].top) < 1) {
      assert.ok(bounds[1].left - bounds[0].right >= 8, '同行核对操作间距至少8px');
    } else assert.ok(bounds[1].top - bounds[0].bottom >= 4, '换行核对操作间距至少4px');
    await page.screenshot({ path: path.join(output, `${scenario.name}-controls-${scenario.width}.png`), animations: 'disabled' });
    // 首次核对尚未返回，按住 Enter 不重复读取，点击仍可接管。
    const checkpoint = calls.length;
    const checkUrl = origin + '/api/operations?ids=' + savedId;
    const resume = Promise.withResolvers();
    await page.route(checkUrl, async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    await retry.focus();
    const [first] = await Promise.all([page.waitForRequest(checkUrl), page.keyboard.down('Enter')]);
    try {
      assert.ok(await retry.evaluate(button => document.activeElement === button));
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      await Promise.all([page.waitForResponse(checkUrl), retry.click()]);
    } finally {
      resume.resolve();
    }
    await first.response();
    await Promise.all([page.waitForResponse(checkUrl), retry.press('Enter')]);
    const reads = calls.slice(checkpoint).filter(call => call.path === '/api/operations');
    assert.deepEqual(reads.map(call => [call.method, call.query]), Array(3).fill(['GET', '?ids=' + savedId]));
    assert.equal(await send.isDisabled(), true, '再次核对unknown不能自动释放');
    page.once('dialog', dialog => dialog.dismiss());
    await composer.getByRole('button', { name: '已核对，结束等待', exact: true }).click();
    assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST').length, 0);
    scenario.closeFailure = true;
    page.once('dialog', dialog => dialog.accept());
    await close.click();
    await composer.getByText('当前聊天结束等待失败', { exact: true }).waitFor();
    const rows = page.locator('[aria-label="待确认的操作"] > div');
    const current = rows.filter({ hasText: savedId.slice(-8) });
    assert.equal(await rows.count(), 2);
    assert.match(await current.textContent(), /当前聊天结束等待失败/);
    assert.doesNotMatch(await rows.filter({ hasNotText: savedId.slice(-8) }).textContent(), /结束等待失败/);
    assert.equal(await page.locator('.navigation-notice').filter({ hasText: '当前聊天结束等待失败' }).count(), 0);
    assert.equal(await send.isDisabled(), true);
    assert.equal(await input.innerText(), '固定回归测试文字');
    scenario.closeFailure = false;
    page.once('dialog', dialog => dialog.accept());
    await close.click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="发送消息"]').disabled);
    assert.equal(await current.count(), 0);
    assert.equal(await rows.count(), 1);
    assert.equal(await input.innerText(), '固定回归测试文字');
    const beforeSend = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
    assert.deepEqual(beforeSend.map(call => [call.path, call.input]), Array(2).fill(['/api/operations/' + savedId, { confirm: 'close-unknown' }]));
    await send.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
    const afterSend = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/messages'));
    assert.equal(afterSend.length, 1);
    assert.notEqual(afterSend[0].input.requestId, savedId);
  }
}

async function verifyProjectPickerFocus(page) {
  const picker = page.locator('dialog[open][aria-labelledby="project-picker-title"]');
  const title = picker.getByRole('heading');
  const button = name => picker.getByRole('button', { name, exact: true });
  const close = button('关闭新建选择');
  const search = picker.getByRole('searchbox', { name: '查找项目' });
  const sourceButton = picker.getByRole('button', { name: source.title, exact: true, disabled: false });
  const projectButton = button(project.label);
  const change = button('改选来源聊天');
  const reload = button('重新读取');
  const fail = route => route.fulfill({ status: 503, json: { message: '隔离读取失败' } });
  const focused = async target => assert.ok(await target.evaluate(el => el === document.activeElement), String(target));
  async function tabTo(...targets) {
    for (const target of targets) {
      await page.keyboard.press('Tab');
      await focused(target);
    }
  }

  async function checkHeldEnter(trigger, dismiss) {
    await trigger.focus();
    await page.keyboard.down('Enter');
    await picker.locator('.native-sheet-handle:focus').waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.ok(await picker.locator('.native-sheet-panel').evaluate(panel =>
      !panel.inert && !!panel.querySelector('.native-sheet-handle:focus')), '持续按 Enter 不会误关新建选择');

    await dismiss.focus();
    await page.keyboard.down('Enter');
    await picker.waitFor({ state: 'hidden' });
    await focused(trigger);
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.equal(await picker.count(), 0, '持续按 Enter 不会从回焦入口重开新建选择');
    await focused(trigger);
  }

  const handle = button('关闭面板');
  await page.goto(origin + '/?thread=' + source.id);
  await checkHeldEnter(page.locator('.chat-header').getByRole('button', { name: '新建聊天', exact: true, disabled: false }), close);
  if (page.viewportSize().width >= 1000) {
    await page.goto(origin);
    await checkHeldEnter(page.locator('.desktop-start-chat:enabled'), handle);
  }
  // 仅首页目录为空，打开选择器后仍读取原有的隔离来源聊天。
  await page.route(origin + '/api/threads', route => route.fulfill({ json: { threads: [], nextCursor: null } }), { times: 1 });
  await page.goto(origin);
  await checkHeldEnter(page.locator('.browser-state').getByRole('button', { name: '新聊天' }), close);
  await checkHeldEnter(page.locator('.navigation-create:enabled'), handle);
  const projectsUrl = origin + '/api/projects?threadId=' + source.id;
  await page.route(origin + '/api/threads', fail, { times: 1 });
  await page.keyboard.press('Enter');
  const retry = button('重试');
  await retry.waitFor();
  await retry.focus();
  const ready = Promise.withResolvers();
  await page.route(origin + '/api/threads', async route => {
    await ready.promise;
    await route.fulfill({ json: { threads: [], nextCursor: null } });
  }, { times: 1 });
  try {
    await page.keyboard.press('Enter');
    await picker.getByText('正在读取官方项目…').waitFor();
    await focused(title);
    await tabTo(close);
  } finally {
    ready.resolve();
  }
  await picker.getByText('当前电脑暂无可用聊天', { exact: false }).waitFor();
  await focused(close);
  assert.equal(await sourceButton.count(), 0);
  assert.equal(await projectButton.count(), 0);
  await page.route(projectsUrl, fail, { times: 1 });
  await reload.focus();
  await page.keyboard.press('Enter');
  await change.waitFor();
  await focused(title);
  await tabTo(close, reload, change);

  // 来源失效后可手动改选，正常打开和重试均不要求先选聊天。
  await page.keyboard.press('Enter');
  await sourceButton.waitFor();
  await focused(title);
  await tabTo(close, sourceButton);
  await page.route(projectsUrl, fail, { times: 1 });
  await page.keyboard.press('Enter');
  await reload.waitFor();
  await focused(title);
  await tabTo(close, reload);
  await page.keyboard.press('Enter');
  await projectButton.waitFor();
  await focused(title);
  await tabTo(close, search, projectButton);
  await page.keyboard.press('Enter');
  await picker.waitFor({ state: 'hidden' });
  await page.locator('.composer-input:focus').waitFor();
  assert.equal(scenario.createdInputs.length, 0);
}

async function verifyCreation(page) {
  if (page.viewportSize().width === 402) await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(origin);
  await page.getByRole('button', { name: '新聊天', exact: true }).click();
  await page.locator('dialog[open]').getByRole('button', { name: project.label }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  const input = page.getByRole('textbox', { name: '消息内容' });
  await page.waitForFunction(() => {
    const chat = document.querySelector('.chat-pane');
    const shell = document.querySelector('.app-shell');
    return !chat.inert && Math.abs(chat.getBoundingClientRect().left - shell.getBoundingClientRect().left) <= 2
      && document.activeElement === chat.querySelector('.composer-input');
  });
  await page.locator('.model-button .model-name').filter({ hasText: '桌面默认' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '模型与思考强度' }).count(), 0);
  await page.getByLabel('选择发送的图片').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: syntheticImage });
  await input.fill('新建发送隔离验证');
  const send = page.getByRole('button', { name: '创建对话并发送' });
  await send.click();
  await page.getByRole('alert').filter({ hasText: '连接协议已更新' }).waitFor();
  assert.equal(await input.innerText(), '新建发送隔离验证');
  // 上传成功时缩略图会从临时 ID 切到正式 ID，待旧节点离场后核对数量。
  await page.locator('.composer-attachments .attachment-leave-active').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.composer-attachments img').count(), 1);
  scenario.rejectCreation = false;
  await send.click();
  await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).waitFor();
  assert.equal(scenario.createdInputs.length, 2);
  for (const submitted of scenario.createdInputs) {
    assert.equal(submitted.sourceThreadId, source.id);
    assert.equal(submitted.projectId, project.projectId);
    assert.equal('model' in submitted, false);
    assert.equal('thinking' in submitted, false);
    assert.deepEqual(submitted.images, [imageId]);
  }
  assert.notEqual(scenario.createdInputs[0].requestId, scenario.createdInputs[1].requestId);
  await input.fill('已结束聊天追加验证');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
  await page.locator('.composer-attachments').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /访问权限：/ }).click();
  await page.getByText('手机沿用当前对话的桌面权限。当前连接不支持修改权限，请在桌面调整。').waitFor();
  assert.equal(await page.locator('dialog[open] input[type=radio]').count(), 0);
  await page.getByRole('button', { name: '知道了', exact: true }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  const options = page.getByRole('button', { name: '模型与思考强度', exact: true });
  assert.ok((await options.boundingBox()).height >= 44);
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.equal(writes.filter(call => call.path === '/api/threads').length, 2);
  assert.equal(writes.filter(call => call.path.endsWith('/messages')).length, 1);
  assert.ok(writes.every(call => call.contract === '2'));
}

async function openUpgrade(page) {
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  if (!await settings.isVisible()) {
    await page.getByRole('button', { name: '打开设置' }).click();
    await settings.waitFor();
  }
  await settings.getByRole('button', { name: /在线升级/ }).click();
  const sheet = page.getByRole('dialog', { name: '在线升级', exact: true });
  await sheet.getByRole('heading', { name: '在线升级', exact: true }).waitFor();
  await settings.waitFor({ state: 'hidden' });
  return sheet;
}

async function verifyUpgradeTimeout(page, result) {
  await page.clock.install();
  const reopenBeforeIdle = scenario.upgradeTimeout === 'before-idle';
  await page.goto(reopenBeforeIdle ? origin + '/?thread=' + source.id : origin);
  if (reopenBeforeIdle) await page.getByRole('button', { name: '返回项目与聊天' }).click();
  const start = calls.length;
  const requests = () => calls.slice(start).filter(call => call.path === '/api/update' || call.path === '/api/update-settings')
    .map(call => call.method + ' ' + call.path);
  const read = 'GET /api/update-settings';
  const submit = 'POST /api/update';
  const sheet = await openUpgrade(page);
  const upgrade = sheet.getByRole('button', { name: '立即升级', exact: true });
  const waiting = page.locator('.navigation-notice').filter({ hasText: '正在请求电脑准备升级…' });
  const unconfirmed = '未能确认电脑已收到升级请求，请重试。';
  const listUnconfirmed = page.locator('.navigation-notice').and(page.getByText(unconfirmed, { exact: true }));
  await upgrade.waitFor();
  // 服务端收到提交后再推进页面的请求超时，首次回读仍由面板重开顺序控制。
  scenario.updateReceived = Promise.withResolvers();
  scenario.idleRead = Promise.withResolvers();
  try {
    await Promise.all([
      page.waitForEvent('requestfailed', request => request.url() === origin + '/api/update' && request.method() === 'POST'),
      page.waitForRequest(origin + '/api/update-settings'),
      scenario.updateReceived.promise.then(() => page.clock.fastForward(10_000)),
      upgrade.evaluate(button => { button.click(); button.click(); }),
    ]);
    await sheet.waitFor({ state: 'hidden' });
    await waiting.waitFor();
    if (reopenBeforeIdle) {
      await openUpgrade(page);
      assert.equal(await sheet.getByRole('button', { name: '正在后台升级…' }).isDisabled(), true);
    }
  } finally {
    delete scenario.updateReceived;
    scenario.idleRead.resolve();
    delete scenario.idleRead;
  }
  const beforeRetry = [read, submit, read];
  if (reopenBeforeIdle) {
    await sheet.getByRole('alert').filter({ hasText: unconfirmed }).waitFor();
  } else {
    await waiting.waitFor({ state: 'hidden' });
    result.listUnconfirmedVisible = await listUnconfirmed.isVisible();
    if (scenario.upgradeTimeout === 'late-progress') {
      // 只用重开时读到的进度核对防重，不再提交或启动轮询。
      result.lateProgress = [];
      for (const update of [
        { phase: 'queued', message: '电脑正在准备升级。' },
        { phase: 'checking', message: '正在检查版本并准备更新…' },
      ]) {
        scenario.update = update;
        await openUpgrade(page);
        await sheet.getByText('v0.3.28', { exact: true }).waitFor();
        result.lateProgress.push({
          phase: update.phase, progressVisible: await sheet.getByText(update.message, { exact: true }).isVisible(),
          retryEnabled: await upgrade.isVisible() && await upgrade.isEnabled(),
        });
        assert.equal(await sheet.getByRole('button', { name: '正在后台升级…', exact: true }).isDisabled(), true);
        assert.equal(await sheet.getByText(unconfirmed, { exact: true }).count(), 0);
        await sheet.getByRole('button', { name: '关闭在线升级' }).click();
        await sheet.waitFor({ state: 'hidden' });
        assert.equal(await listUnconfirmed.count(), 0);
      }
      assert.deepEqual(requests(), [read, submit, read, read, read], '迟到进度下两次重开只读，不能自动重发');
      assert.equal(result.listUnconfirmedVisible, true);
      for (const state of result.lateProgress) {
        assert.equal(state.progressVisible, true, state.phase + ' 应显示电脑返回的进度');
        assert.equal(state.retryEnabled, false, state.phase + ' 处理中不能重复提交');
      }
      return;
    }
    await openUpgrade(page);
    await sheet.getByText('v0.3.28', { exact: true }).waitFor();
    result.reopenedUnconfirmedVisible = await sheet.getByText(unconfirmed, { exact: true }).isVisible();
    assert.equal(result.listUnconfirmedVisible, true);
    assert.equal(result.reopenedUnconfirmedVisible, true);
    beforeRetry.push(read);
  }
  assert.equal(await sheet.getByText('升级已中断，请重试。', { exact: true }).count(), 0);
  assert.equal(await upgrade.isEnabled(), true);
  assert.deepEqual(requests(), beforeRetry, '在途重开复用回读，结束后重开只重新读取版本');
  scenario.update = { phase: 'current', message: '当前已是最新正式版本。' };
  await upgrade.click();
  await sheet.waitFor({ state: 'hidden' });
  await page.locator('.navigation-notice').filter({ hasText: scenario.update.message }).waitFor();
  assert.deepEqual(requests(), [...beforeRetry, submit, read], '手动重试只增加一次提交和一次回读');
  assert.equal(await listUnconfirmed.count(), 0);
}

async function verifyUpgrade(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('升级期间保留的合成草稿');
  await page.getByRole('button', { name: '返回项目与聊天' }).click();
  const initialSheet = await openUpgrade(page);
  assert.equal(await initialSheet.locator('input, form, #update-source-content').count(), 0);
  assert.doesNotMatch(await initialSheet.innerText(), /token|更新来源|Repository/);
  await page.screenshot({ path: path.join(output, 'mobile-public-update-' + scenario.width + '.png') });
  scenario.update = { phase: 'checking', stage: 'downloading', message: '正在下载安装包：1.0 MiB / 2.0 MiB（50%）',
    downloadedBytes: 1048576, totalBytes: 2097152 };
  await page.getByRole('button', { name: '立即升级', exact: true }).click();
  await page.getByRole('dialog', { name: '在线升级', exact: true }).waitFor({ state: 'hidden' });
  await page.getByText(scenario.update.message, { exact: true }).first().waitFor();
  await openUpgrade(page);
  const background = page.getByRole('button', { name: '正在后台升级…', exact: true });
  assert.equal(await background.isDisabled(), true, '升级期间不能重复提交');
  const sheet = page.getByRole('dialog', { name: '在线升级', exact: true });
  for (const update of [
    { phase: 'checking', stage: 'downloading', message: '正在下载安装包：已下载 1.5 MiB', downloadedBytes: 1572864, totalBytes: null },
    { phase: 'checking', stage: 'verifying', message: '正在校验安装包…' },
    { phase: 'checking', stage: 'extracting', message: '正在解压安装包…' },
    { phase: 'ready', message: '更新已通过校验，正在准备切换…' },
    { phase: 'applying', message: '正在切换到新版本…' },
  ]) {
    scenario.update = update;
    await sheet.getByText(update.message, { exact: true }).waitFor();
    assert.equal(await background.isDisabled(), true);
    if (update.totalBytes === null) assert.doesNotMatch(await sheet.getByRole('status').innerText(), /%/);
  }
  scenario.version = '0.3.29';
  scenario.update = { phase: 'current', message: '已更新' };
  await page.getByRole('button', { name: '立即升级', exact: true }).waitFor();
  await page.getByRole('button', { name: '关闭在线升级' }).click();
  await sheet.waitFor({ state: 'hidden' });
  await page.getByText('已更新到 v0.3.29。', { exact: true }).first().waitFor();
  await page.locator('.navigation-pane .thread-button').filter({ hasText: source.title }).first().click();
  assert.equal(await input.innerText(), '升级期间保留的合成草稿');
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/api/update');
  assert.equal(writes[0].contract, '2');
}

async function openSavedCreationDraft(page) {
  await page.locator('.navigation-pane').getByRole('button', { name: '新聊天', exact: true }).click();
  await page.locator('dialog[open]').getByRole('button', { name: project.label }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.waitFor();
  assert.equal(await input.innerText(), '恢复时保留的新草稿');
  assert.equal(await page.getByRole('button', { name: '创建对话并发送' }).isDisabled(), true);
  return input;
}

async function verifyRevokedCreation(page) {
  const start = calls.length;
  await page.goto(origin);
  await page.getByRole('region', { name: '待确认的操作' }).waitFor();
  const input = await openSavedCreationDraft(page);
  const composer = page.locator('.composer-region');
  const draft = '撤回创建权限后继续编辑';
  const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem('codex-mobile-pending-v2')));
  const original = [['new:' + project.projectId, { requestId: savedId }]];
  // 选来源时的带参请求不更新能力。每次都等目录刷新后再检查原草稿。
  async function refreshCreationCapability(create) {
    if (scenario.desktopLayout) await page.getByRole('button', { name: '收起对话列表' }).click();
    scenario.create = create;
    await page.getByRole('button', { name: scenario.desktopLayout ? '展开对话列表' : '返回项目与聊天' }).click();
    await page.locator(create ? '.navigation-create:enabled' : '.navigation-create:disabled').waitFor();
    if (scenario.desktopLayout) return;
    if (scenario.width >= 900) {
      if (scenario.terminal === 'unknown') {
        // 浏览器前进要再次检查创建权限。返回列表后横滚才会复用内存中的草稿。
        await page.goForward();
        await page.locator('.navigation-pane').getByText('请先在桌面新建聊天。', { exact: true }).waitFor();
        assert.ok(await page.locator('.chat-pane').evaluate(pane => pane.inert));
        assert.equal(await page.locator('dialog[open]').count(), 0);
        assert.deepEqual(await pending(), original);
        await page.goBack();
        assert.equal(new URL(page.url()).searchParams.has('new'), false);
      }
      await page.locator('.navigation-toolbar').hover();
      await page.mouse.wheel(await page.locator('.app-shell').evaluate(shell => shell.clientWidth), 0);
    } else await page.locator('.chat-pane').scrollIntoViewIfNeeded();
    await page.locator('.chat-pane:not([inert])').waitFor();
    const params = new URL(page.url()).searchParams;
    assert.equal(params.get('new'), '1');
    assert.equal(params.get('project'), project.projectId);
  }
  await refreshCreationCapability(false);
  const readOnly = composer.getByText('当前仅供阅读，草稿会保留。', { exact: true });
  await readOnly.waitFor();
  const waiting = composer.getByText('本聊天有一笔操作等待确认，草稿已保留。', { exact: true });
  await waiting.waitFor();
  assert.equal(await input.innerText(), '恢复时保留的新草稿');
  await input.fill(draft);
  if (scenario.width >= 900) await input.press('Enter');
  const create = composer.getByRole('button', { name: '创建对话并发送' });
  assert.equal(await create.isDisabled(), true);

  const retry = composer.getByRole('button', { name: '重新核对', exact: true });
  const close = composer.getByRole('button', { name: '已核对，结束等待', exact: true });
  async function recheck() {
    const checkpoint = calls.length;
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/operations'),
      retry.click(),
    ]);
    if (scenario.operationFailure) await composer.getByText(/操作状态暂时无法核对/).waitFor();
    else await waiting.waitFor();
    const reads = calls.slice(checkpoint).filter(call => call.path === '/api/operations');
    assert.deepEqual(reads.map(call => [call.method, call.query]), [['GET', '?ids=' + savedId]]);
    assert.deepEqual(await pending(), original);
    assert.equal(await input.innerText(), draft);
    assert.equal(await create.isDisabled(), true);
  }
  await recheck();
  const writes = () => calls.slice(start).filter(call => call.method === 'POST').map(call => [call.path, call.input]);
  if (scenario.terminal === 'dispatching') {
    // 恢复创建能力不能释放原操作。能力尚未返回时仍可核对，但不应提示只读。
    await refreshCreationCapability(true);
    assert.equal(await readOnly.count(), 0);
    assert.equal(await create.isDisabled(), true);
    if (scenario.width >= 900) await input.press('Enter');
    await refreshCreationCapability(undefined);
    assert.equal(await readOnly.count(), 0);
    scenario.operationFailure = true;
    await recheck();
    scenario.operationFailure = false;
    await recheck();
    assert.equal(await close.count(), 0);
    assert.equal(await retry.isVisible(), true);
  } else {
    page.once('dialog', dialog => dialog.dismiss());
    await close.click();
    assert.deepEqual(await pending(), original);
    assert.deepEqual(writes(), []);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([
      page.waitForResponse(origin + '/api/operations'),
      close.click(),
    ]);
    await retry.waitFor({ state: 'hidden' });
    assert.deepEqual(await pending(), []);
  }
  assert.deepEqual(writes(), scenario.terminal === 'unknown'
    ? [['/api/operations/' + savedId, { confirm: 'close-unknown' }]] : []);
  assert.equal(await create.isDisabled(), true);
  assert.equal(await input.innerText(), draft);
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem('codex-mobile-drafts'))[key], 'new:' + project.projectId), draft);
}

async function verifyRevokedCreationBatch(page) {
  const start = calls.length;
  await page.goto(origin);
  const region = page.getByRole('region', { name: '待确认的操作' });
  await region.waitFor();
  const rows = region.locator(':scope > div');
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="待确认的操作"] > div').length === 3);
  const entries = scenario.pendingBatch.entries;
  const ids = entries.map(entry => entry.id);
  const rowTexts = await rows.allTextContents();
  assert.equal(rowTexts.length, 3);
  for (const id of ids) assert.ok(rowTexts.some(text => text.includes(id.slice(-8))), '列表逐一显示操作编号 ' + id);
  assert.ok(rowTexts.some(text => text.includes('新建聊天') && text.includes(batchOperationIds.unknown.slice(-8))), '列表显示 new:项目目标');
  assert.ok(rowTexts.some(text => text.includes(source.title) && text.includes(batchOperationIds.dispatching.slice(-8))), '列表显示第一个聊天目标');
  assert.ok(rowTexts.some(text => text.includes(batchTarget.title) && text.includes(batchOperationIds.missing.slice(-8))), '列表显示第二个聊天目标');
  const firstBatchRead = calls.slice(start).find(call => call.method === 'GET' && call.path === '/api/operations' && call.query.includes('ids='));
  assert.ok(firstBatchRead, '启动核对使用带编号的批量查询');
  assert.equal(new URLSearchParams(firstBatchRead.query).get('ids'), ids.join(','));

  const input = await openSavedCreationDraft(page);
  const composer = page.locator('.composer-region');
  const draft = '三个目标撤回后继续编辑';
  const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem('codex-mobile-pending-v2')));
  const original = [['new:' + project.projectId, { requestId: batchOperationIds.unknown }],
    [source.id, { requestId: batchOperationIds.dispatching }],
    [batchTarget.id, { requestId: batchOperationIds.missing }]];
  assert.deepEqual(await pending(), original);

  async function refreshCreationCapability(create) {
    if (scenario.desktopLayout) await page.getByRole('button', { name: '收起对话列表' }).click();
    scenario.create = create;
    await page.getByRole('button', { name: scenario.desktopLayout ? '展开对话列表' : '返回项目与聊天' }).click();
    await page.locator(create ? '.navigation-create:enabled' : '.navigation-create:disabled').waitFor();
    if (scenario.desktopLayout) return;
    if (scenario.width >= 900) {
      if (scenario.terminal === 'unknown') {
        await page.goForward();
        await page.locator('.navigation-pane').getByText('请先在桌面新建聊天。', { exact: true }).waitFor();
        assert.ok(await page.locator('.chat-pane').evaluate(pane => pane.inert));
        assert.equal(await page.locator('dialog[open]').count(), 0);
        assert.deepEqual(await pending(), original);
        await page.goBack();
        assert.equal(new URL(page.url()).searchParams.has('new'), false);
      }
    }
    await returnToDraft();
  }

  async function returnToDraft() {
    if (scenario.width >= 900) {
      await page.locator('.navigation-toolbar').hover();
      await page.mouse.wheel(await page.locator('.app-shell').evaluate(shell => shell.clientWidth), 0);
    } else await page.locator('.chat-pane').scrollIntoViewIfNeeded();
    await page.locator('.chat-pane:not([inert])').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('new'), '1');
    assert.equal(new URL(page.url()).searchParams.get('project'), project.projectId);
  }

  await refreshCreationCapability(false);
  const readOnly = composer.getByText('当前仅供阅读，草稿会保留。', { exact: true });
  await readOnly.waitFor();
  const waiting = composer.getByText('本聊天有一笔操作等待确认，草稿已保留。', { exact: true });
  await waiting.waitFor();
  await input.fill(draft);
  if (scenario.width >= 900) await input.press('Enter');
  const create = composer.getByRole('button', { name: '创建对话并发送' });
  assert.equal(await create.isDisabled(), true);
  const composerText = await composer.innerText();
  assert.doesNotMatch(composerText, new RegExp(ids.slice(1).map(id => id.slice(-8)).join('|')),
    '输入区只显示当前新建目标，不混入其他操作编号');

  const retry = composer.getByRole('button', { name: '重新核对', exact: true });
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/operations'),
    retry.click(),
  ]);
  const retryRead = calls.slice(start).filter(call => call.method === 'GET' && call.path === '/api/operations' && call.query.includes('ids=')).at(-1);
  assert.equal(new URLSearchParams(retryRead.query).get('ids'), ids.join(','), '手动核对仍携带固定三条编号');
  await waiting.waitFor();
  assert.deepEqual(await pending(), original);
  assert.equal(await input.innerText(), draft);

  if (!scenario.desktopLayout) {
    await page.getByRole('button', { name: '返回项目与聊天' }).click();
    await page.locator('.navigation-pane:not([inert])').waitFor();
  }
  const dispatchingRow = rows.filter({ hasText: batchOperationIds.dispatching.slice(-8) });
  assert.equal(await dispatchingRow.getByRole('button').isDisabled(), true, 'dispatching 不允许结案');
  const unknownRow = rows.filter({ hasText: batchOperationIds.unknown.slice(-8) });
  const missingRow = rows.filter({ hasText: batchOperationIds.missing.slice(-8) });

  page.once('dialog', dialog => dialog.dismiss());
  await unknownRow.getByRole('button', { name: '已核对，结束等待', exact: true }).click();
  assert.equal(calls.slice(start).filter(call => call.method === 'POST' && call.path === '/api/operations/' + batchOperationIds.unknown).length, 0,
    '取消结案不写服务端');

  page.once('dialog', dialog => dialog.accept());
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/operations'),
    missingRow.getByRole('button', { name: '已核对，结束等待', exact: true }).click(),
  ]);
  await missingRow.waitFor({ state: 'detached' });
  assert.equal(calls.slice(start).filter(call => call.method === 'POST' && call.path === '/api/operations/' + batchOperationIds.missing).length, 0,
    '本地 missing 只清理本地编号');
  assert.deepEqual(await pending(), [
    ['new:' + project.projectId, { requestId: batchOperationIds.unknown }],
    [source.id, { requestId: batchOperationIds.dispatching }],
  ]);
  const remainingBatchRead = calls.slice(start).filter(call => call.method === 'GET' && call.path === '/api/operations' && call.query.includes('ids=')).at(-1);
  assert.equal(new URLSearchParams(remainingBatchRead.query).get('ids'), [batchOperationIds.unknown, batchOperationIds.dispatching].join(','),
    '清理本地 missing 后只核对剩余两个原编号');

  page.once('dialog', dialog => dialog.accept());
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/operations/' + batchOperationIds.unknown),
    unknownRow.getByRole('button', { name: '已核对，结束等待', exact: true }).click(),
  ]);
  await unknownRow.waitFor({ state: 'detached' });
  assert.equal(calls.slice(start).filter(call => call.method === 'POST' && call.path === '/api/operations/' + batchOperationIds.unknown).length, 1,
    '服务端 unknown 只按原编号结案一次');
  assert.deepEqual(await pending(), [[source.id, { requestId: batchOperationIds.dispatching }]]);
  assert.equal(await rows.count(), 1);
  const remainingText = await rows.first().innerText();
  assert.match(remainingText, /ion-1002/);
  assert.doesNotMatch(remainingText, /ion-1001|ion-1003/);
  assert.deepEqual(scenario.createdInputs, [], '剩余目标不自动创建');
  assert.equal(calls.slice(start).filter(call => call.method === 'POST' && call.path.endsWith('/messages')).length, 0, '剩余目标不自动发消息');
  if (!scenario.desktopLayout) await returnToDraft();
  assert.equal(await input.innerText(), draft, '结案操作不串改当前输入');
}

async function verifyRecoveredCreation(page) {
  await page.goto(origin);
  await page.locator('[aria-label="已创建的聊天"]').getByRole('button', { name: '查看原聊天' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).count(), 0, '恢复回执不能抢导航');
  const input = await openSavedCreationDraft(page);
  await page.locator('.composer-region').getByRole('button', { name: '查看原聊天', exact: true }).click();
  await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).waitFor();
  await input.fill('首轮确认后的新意图');
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  assert.equal(await send.isDisabled(), true, '首轮未接受仍禁止追加');
  assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST').length, 0);
  await page.getByRole('button', { name: '新建聊天', exact: true }).click();
  await page.locator('dialog[open]').getByRole('button', { name: project.label }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  assert.equal(await input.innerText(), '恢复时保留的新草稿');
  assert.equal(await page.getByRole('button', { name: '创建对话并发送' }).isDisabled(), true, '查看过原聊天但首轮未确认，返回同项目仍不能再次创建');
  const beforeConfirm = await page.evaluate(() => JSON.parse(localStorage.getItem('codex-mobile-pending-v2')));
  assert.deepEqual(beforeConfirm, [['new:' + project.projectId, { requestId: savedId }]]);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/threads/fixture-created/events'),
    page.locator('.composer-region').getByRole('button', { name: '查看原聊天', exact: true }).click(),
  ]);
  await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).waitFor();
  assert.equal(await input.innerText(), '首轮确认后的新意图');
  assert.equal(await send.isDisabled(), true);
  scenario.createdStream.write('event: snapshot\ndata: ' + JSON.stringify({ ...scenario.createdSnapshot, firstTurnPending: false }) + '\n\n');
  await page.waitForFunction(() => !document.querySelector('[aria-label="发送消息"]').disabled);
  await send.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === ''
    && document.querySelector('.send-button:not([aria-busy=true])'));
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/api/threads/fixture-created/messages');
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('codex-mobile-drafts')));
  assert.equal(saved['new:' + project.projectId], '恢复时保留的新草稿');
  const pending = await page.evaluate(() => JSON.parse(localStorage.getItem('codex-mobile-pending-v2')));
  assert.deepEqual(pending, []);
}

async function verifyHooks(page) {
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.fill('查看钩子保留原草稿');
  if (scenario.historyOnly) {
    await page.getByText('当前仅供阅读，草稿会保留。', { exact: true }).waitFor();
    assert.equal(await page.locator('.navigation-notice').filter({ hasText: '本机历史阅读模式' }).count(), 0);
    assert.ok(await page.locator('.navigation-create').isDisabled());
  }
  const review = page.getByRole('menuitem', { name: '审核钩子', exact: true });
  if (scenario.desktopLayout) await review.press('Enter');
  else {
    await page.getByRole('button', { name: '对话更多操作' }).click();
    await review.click();
  }
  const sheet = page.getByRole('dialog', { name: '审核钩子', exact: true });
  const open = sheet.getByRole('button', { name: '在电脑审阅', exact: true });
  const navigate = scenario.hookFailures ? sheet.getByRole('button', { name: '重试打开电脑上的对话', exact: true }) : open;
  if (scenario.lateHooks) {
    const close = sheet.getByRole('button', { name: '关闭审核钩子' });
    try {
      await sheet.getByText('正在读取 Hooks 配置…', { exact: true }).waitFor();
      await open.press('Enter');
      await sheet.getByRole('status').filter({ hasText: '电脑已接受打开对话的请求' }).waitFor();
      if (scenario.moveFocus) await close.focus();
    } finally { scenario.lateHooks.resolve(); }
    await sheet.locator('summary').nth(16).waitFor();
    assert.equal(await sheet.locator('details pre').count(), 0, '首次加载 17 个来源时不生成折叠的命令详情');
    // 先读边界，再点击其他控件，以免 Playwright 自动滚动掩盖被挤出视口的按钮。
    const target = scenario.moveFocus ? close : open;
    assert.ok(await target.evaluate(button => {
      const container = button.closest('.native-sheet-content');
      const bounds = container.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return container.scrollHeight > container.clientHeight && button === document.activeElement
        && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
    }), '长配置迟到后保留当前焦点，按钮完整可见');
    const duplicates = sheet.locator('details').filter({ hasText: '同名项目配置' });
    assert.equal(await duplicates.count(), 2);
    let readingPosition;
    for (const index of [1, 2]) {
      const row = duplicates.nth(index - 1);
      const summary = row.locator('summary');
      const sourcePath = '/fixture/' + index + '/.codex/hooks.json';
      assert.ok(await summary.getByText(sourcePath, { exact: true }).isVisible(), '折叠时也能按路径区分同名来源');
      await summary.press('Enter');
      const config = row.locator('pre');
      await config.waitFor();
      assert.equal(await sheet.locator('details pre').count(), index, '只渲染曾经展开过的来源');
      assert.ok(await summary.evaluate(el => el === document.activeElement));
      assert.equal(await config.evaluate(el => document.getElementById(el.getAttribute('aria-describedby'))?.textContent), sourcePath);
      assert.equal(JSON.parse(await config.innerText()).hooks.SessionStart[0].command, index === 1 ? longHookCommand : 'fixture-2');
      await page.keyboard.press('Tab');
      assert.ok(await config.evaluate(el => el === document.activeElement), 'Tab 进入当前来源的配置');
      if (index === 1) {
        assert.ok(await config.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '连续长命令换行，不产生横向滚动');
        readingPosition = await config.evaluate(el => {
          el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
          return el.scrollTop;
        });
        assert.ok(readingPosition > 0, '长命令在配置区内独立滚动');
      }
      await page.keyboard.press('Shift+Tab');
      assert.ok(await summary.evaluate(el => el === document.activeElement), 'Shift+Tab 返回同一摘要');
      await page.keyboard.press('Space');
      await config.waitFor({ state: 'hidden' });
    }
    const firstSource = duplicates.first();
    await firstSource.locator('summary').press('Enter');
    const reopened = firstSource.locator('pre');
    await reopened.waitFor();
    assert.equal(await reopened.evaluate(el => el.scrollTop), readingPosition, '查看同名来源后再展开，保留原命令阅读位置');
    await (scenario.moveFocus ? reopened : open).focus();
    const snapshot = scenario.desktopSnapshot;
    scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify({
      ...snapshot, capabilities: { ...snapshot.capabilities, desktopNavigation: false },
    }) + '\n\n');
    await open.waitFor({ state: 'detached' });
    const retainedFocus = scenario.moveFocus ? reopened : close;
    assert.ok(await retainedFocus.evaluate(el => el === document.activeElement), '撤回导航仅在原按钮持焦时回到关闭按钮');
    scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
    await open.waitFor();
    assert.ok(await retainedFocus.evaluate(el => el === document.activeElement), '恢复导航不抢焦点');
    assert.equal(await sheet.locator('details pre').count(), 2, '重复展开和导航变化不额外渲染其余来源');
    assert.equal(await reopened.evaluate(el => el.scrollTop), readingPosition, '能力变化不重置展开的命令');
    assert.equal(await sheet.getByText(/电脑已接受打开对话的请求/).count(), 0, '恢复导航不沿用旧成功提示');
    const shortcutUrl = page.url();
    const retainedConfiguration = await reopened.innerText();
    const shortcutStart = calls.length;
    for (const [target, label] of [[reopened, '配置正文'], [open, '在电脑审阅按钮']]) {
      for (const shortcut of ['Control+k', 'Meta+k']) {
        await target.focus();
        await page.keyboard.press(shortcut);
        assert.equal(await page.locator('dialog[open][aria-labelledby="global-search-title"]').count(), 0,
          `${label}持焦时 ${shortcut} 不打开聊天搜索`);
        assert.ok(await sheet.isVisible(), `${label}持焦时 ${shortcut} 保持审核打开`);
        assert.ok(await target.evaluate(element => element === document.activeElement),
          `${label}持焦时 ${shortcut} 保留焦点`);
        assert.equal(await firstSource.getAttribute('open'), '', `${label}持焦时 ${shortcut} 保留配置展开`);
        assert.equal(await reopened.innerText(), retainedConfiguration, `${label}持焦时 ${shortcut} 保留配置内容`);
        assert.equal(await reopened.evaluate(element => element.scrollTop), readingPosition,
          `${label}持焦时 ${shortcut} 保留配置阅读位置`);
        assert.equal(page.url(), shortcutUrl, `${label}持焦时 ${shortcut} 不发生导航`);
      }
    }
    assert.equal(calls.slice(shortcutStart).filter(call => /\/(hooks|open)$/.test(call.path)).length, 0,
      '审核详情内快捷键不重复读取配置或发起桌面导航');
    await firstSource.locator('summary').press('Space');
    await reopened.waitFor({ state: 'hidden' });
  }
  const keyboardRetry = scenario.hookFailures && !scenario.hasTouch;
  async function activateHookButton(button, result, focusedButton) {
    if (keyboardRetry) {
      await button.focus();
      await page.keyboard.down('Enter');
    } else await button.click();
    await result.waitFor();
    if (!keyboardRetry) return;
    assert.ok(await focusedButton.evaluate(el => el === document.activeElement), '回执到达时焦点位于预期按钮');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.ok(await focusedButton.evaluate(el => el === document.activeElement), '按住 Enter 不误关审核面板或再次导航');
  }
  const projectConfig = sheet.getByText('合成项目配置', { exact: true });
  if (scenario.hookFailures) {
    const read = sheet.getByRole('button', { name: '重新读取配置', exact: true });
    await read.waitFor();
    await activateHookButton(open, navigate, navigate);
    for (const [control, action] of [[read, '读取钩子配置'], [navigate, '在电脑上打开对话']]) {
      const alert = sheet.getByRole('alert').filter({ hasText: action });
      assert.ok((await alert.innerText()).includes('合成请求失败'));
      assert.equal(await control.getAttribute('aria-describedby'), await alert.getAttribute('id'));
    }
    const close = sheet.getByRole('button', { name: '关闭审核钩子' });
    await activateHookButton(read, projectConfig, close);
    await read.waitFor({ state: 'detached' });
    assert.ok(await close.evaluate(button => button === document.activeElement));
  } else await projectConfig.waitFor();
  assert.equal(await sheet.getByRole('alert').count(), scenario.hookFailures ? 1 : 0);
  await sheet.locator('summary').first().click();
  await sheet.getByText('/fixture/project/.codex/hooks.json', { exact: true }).waitFor();
  assert.equal(await navigate.count(), scenario.desktopNavigation ? 1 : 0);
  if (scenario.desktopNavigation && !scenario.lateHooks) {
    const viewport = page.viewportSize();
    if (scenario.desktopLayout) {
      const panel = page.locator('#chat-options');
      const config = await sheet.locator('details[open] pre').elementHandle();
      const original = await config.textContent();
      await page.keyboard.press('Tab');
      assert.ok(await config.evaluate(el => el === document.activeElement), 'Tab 进入已展开的项目配置');
      const checkpoint = calls.length;
      for (const [width, state] of [[1179, 'hidden'], [1180, 'visible']]) {
        await page.setViewportSize({ ...viewport, width });
        await panel.waitFor({ state });
        assert.ok(await config.evaluate(el => el === document.activeElement && el.closest('details').open),
          `${width}px 时原配置保持展开且焦点未移走`);
        assert.equal(await config.textContent(), original, `${width}px 时保留原配置内容`);
      }
      await page.setViewportSize(viewport);
      assert.equal(calls.slice(checkpoint).filter(call => /\/(hooks|open)$/.test(call.path)).length, 0,
        '跨分栏断点不重读钩子或发起桌面导航');
    }
    await navigate.scrollIntoViewIfNeeded();
    await navigate.click({ trial: true });
    const before = await navigate.boundingBox();
    assert.ok(before.y >= 0 && before.y + before.height <= viewport.height, '滚动后桌面审阅按钮完整位于可视区');
    const scroll = await sheet.locator('.native-sheet-content').evaluate(element => ({
      top: element.scrollTop, height: element.clientHeight, content: element.scrollHeight,
    }));
    if (viewport.height < 450) {
      assert.ok(scroll.content > scroll.height && scroll.top > 0, '横屏长配置使用面板滚动到达桌面审阅按钮');
      await page.screenshot({ path: path.join(output, `${scenario.name}-navigation-reachable-${scenario.width}.png`), animations: 'disabled' });
    }
    await activateHookButton(navigate, sheet.getByRole('status').filter({ hasText: '电脑已接受打开对话的请求' }), open);
    assert.equal(await sheet.getByRole('alert').count(), 0);
    assert.ok(await sheet.locator('details').evaluate(source => source.open), '重试打开电脑不应折叠已展开的配置');
    await open.scrollIntoViewIfNeeded();
    await open.click({ trial: true });
    const after = await open.boundingBox();
    assert.ok(after.y >= 0 && after.y + after.height <= viewport.height, '导航成功提示出现后按钮仍可滚动到达');
  }
  await page.screenshot({ path: path.join(output, `${scenario.name}-panel-${scenario.width}.png`), animations: 'disabled' });
  if (scenario.desktopLayout) await page.keyboard.press('Escape');
  else await sheet.getByRole('button', { name: '关闭审核钩子' }).click();
  await sheet.waitFor({ state: 'hidden' });
  if (scenario.desktopLayout) {
    assert.ok(await review.isVisible(), '退出审核时桌面对话面板保持展开');
    assert.ok(await input.evaluate(el => el === document.activeElement), '关闭审核后可直接继续编辑消息');
  }
  if (scenario.lateHooks) {
    scenario.firstHookCommand = 'fixture-1-updated';
    await page.getByRole('button', { name: '对话更多操作' }).click();
    await review.click();
    await sheet.locator('summary').nth(16).waitFor();
    assert.equal(await sheet.locator('details[open], details pre').count(), 0, '完整关闭后重开不沿用上次的详情');
    const updated = sheet.locator('details').filter({ hasText: '/fixture/1/.codex/hooks.json' });
    await updated.locator('summary').press('Enter');
    const config = updated.locator('pre');
    await config.waitFor();
    assert.equal(JSON.parse(await config.innerText()).hooks.SessionStart[0].command, scenario.firstHookCommand);
    assert.equal(await sheet.locator('details pre').count(), 1);
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
  }
  assert.equal(await input.innerText(), '查看钩子保留原草稿');
  const actual = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width);
  const expected = scenario.hookFailures ? ['hooks', 'open', 'hooks', 'open'] : scenario.desktopNavigation ? ['hooks', 'open'] : ['hooks'];
  if (scenario.lateHooks) expected.push('hooks');
  assert.deepEqual(actual.filter(call => /\/(hooks|open)$/.test(call.path)).map(call => call.path.split('/').pop()), expected);
  const writes = actual.filter(call => call.method === 'POST');
  assert.equal(writes.length, expected.filter(action => action === 'open').length);
  for (const write of writes) {
    assert.equal(write.path, '/api/threads/' + source.id + '/open');
    assert.equal(write.contract, '2');
  }
}

async function verifyFailedFirstTurn(page) {
  scenario.composerModel = { model: 'gpt-6.3-astra', reasoningEffort: 'high' };
  await page.goto(origin);
  await page.getByRole('button', { name: '新聊天', exact: true }).click();
  await page.locator('dialog[open]').getByRole('button', { name: project.label }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  const input = page.getByRole('textbox', { name: '消息内容' });
  await page.locator('.model-button .model-name').filter({ hasText: '6.3 Astra' }).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.locator('.model-button .model-effort').filter({ hasText: '高' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '模型与思考强度' }).count(), 0);
  await input.fill('桌面默认模型的首次请求');
  await page.getByRole('button', { name: '创建对话并发送', exact: true }).click();
  await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).waitFor();
  assert.equal(scenario.createdInputs.length, 1);
  assert.equal(scenario.createdInputs[0].model, undefined, '未选择模型时不替换桌面默认');
  assert.equal(scenario.createdInputs[0].thinking, undefined);
  await input.fill('核对首轮期间保留的新草稿');
  const options = page.getByRole('button', { name: '模型与思考强度', exact: true });
  await options.click();
  await page.locator('#chat-model').selectOption('gpt-6.1-sol');
  await page.locator('#chat-effort').selectOption('high');
  await page.getByRole('button', { name: '用于下次发送', exact: true }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true, '未收到首轮状态前仍等待');
  const failure = '模型代理返回 404：合成默认模型不可用';
  scenario.createdStream.write('event: snapshot\ndata: ' + JSON.stringify({
    ...scenario.createdSnapshot, firstTurnPending: false,
    capabilities: { ...scenario.createdSnapshot.capabilities, send: true },
    thread: { ...scenario.createdSnapshot.thread, status: 'idle', model: 'fixture-unavailable-model' },
    turns: [{ id: 'fixture-first-turn', status: 'failed', startedAt: 1_795_622_400,
      error: { message: failure }, items: [] }],
  }) + '\n\n');
  await page.locator('.turn-failure').getByText(failure, { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="发送消息"]')?.disabled === false);
  assert.equal(await input.innerText(), '核对首轮期间保留的新草稿', 'failed确认只释放首轮等待，不清当前聊天的新草稿');
  assert.equal(await options.getAttribute('title'), 'gpt-6.1-sol');
  assert.match(await options.innerText(), /高/, '首轮失败不清下一次的显式模型选择');
  assert.equal(await page.getByText('正在核对新聊天首轮，请稍候。', { exact: true }).count(), 0);
  assert.equal(await page.getByText('已找到创建的聊天，正在核对官方首轮状态；草稿已保留。', { exact: true }).count(), 0, '首轮failed已确认后不能残留核对中的提示');
  await page.screenshot({ path: path.join(output, `${scenario.name}-failure-confirmed-${scenario.width}.png`), animations: 'disabled' });
  await input.fill('');
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true, '空输入不能伪装继续失败轮次');
  assert.equal(await page.getByRole('button', { name: '继续任务', exact: true }).count(), 0);
  await input.press('Control+Enter');
  assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path.endsWith('/messages')).length, 0);
  await input.fill('使用显式模型恢复当前聊天');
  const received = page.waitForRequest(request => request.method() === 'POST'
    && new URL(request.url()).pathname === '/api/threads/fixture-created/messages');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const submitted = (await received).postDataJSON();
  assert.equal(submitted.prompt, '使用显式模型恢复当前聊天');
  assert.equal(submitted.model, 'gpt-6.1-sol');
  assert.equal(submitted.thinking, 'high');
  assert.equal(submitted.mode, 'now');
  await input.fill('发送期间继续编辑的新草稿');
  assert.equal(await page.getByRole('button', { name: '发送中', exact: true }).isDisabled(), true);
  scenario.finishMessage();
  await page.waitForFunction(() => document.querySelector('[aria-label="发送消息"]')?.disabled === false);
  assert.equal(await input.innerText(), '发送期间继续编辑的新草稿', '迟到接受回执不清后续编辑');
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.equal(writes.filter(call => call.path === '/api/threads').length, 1, '首轮failed不得再次create');
  const messages = writes.filter(call => call.path.endsWith('/messages'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].path, '/api/threads/fixture-created/messages');
  assert.equal(messages[0].contract, '2');
  assert.ok(!writes.some(call => /\/(resume|settings)$/.test(call.path)), '新消息不触发异常续接或写全局模型配置');
}

async function verifyContextReferences(page) {
  if (scenario.referenceCreation) {
    await page.goto(origin);
    await page.getByRole('button', { name: '新聊天', exact: true }).click();
    await page.locator('dialog[open]').getByRole('button', { name: project.label }).click();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  } else await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  const body = '核对引用与原草稿。\n\n[普通文档](https://example.test/manual)\n保留换行。';
  await input.fill(body);
  const target = scenario.referenceCreation ? 'new:' + project.projectId : source.id;
  const expectedMentions = [];
  const editorBefore = await input.evaluate(element => ({
    html: element.innerHTML,
    lines: [...element.childNodes].map(node => node.textContent || ''),
    blankLines: [...element.children].filter(node => !node.textContent).map(node => ({
      height: node.getBoundingClientRect().height, lineHeight: Number.parseFloat(getComputedStyle(node).lineHeight),
    })),
  }));
  assert.deepEqual(editorBefore.lines, body.split('\n'), '真实编辑器保留正文行及其中的空行');
  assert.equal(editorBefore.blankLines.length, 1);
  assert.ok(editorBefore.blankLines.every(line => Math.abs(line.height - line.lineHeight) < 1), '空行只占一个可见行高');
  async function verifyDraft() {
    const expected = expectedMentions.length ? expectedMentions.join('\n') + '\n\n' + body : body;
    assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem('codex-mobile-drafts'))[key], target), expected,
      '添加或移除引用不改真实草稿正文、换行和普通Markdown链接');
    assert.equal(await input.innerHTML(), editorBefore.html, '引用操作不修改正文的可见DOM');
  }
  await verifyDraft();
  await uploadDraftImage(page);
  const model = page.getByRole('button', { name: '模型与思考强度', exact: true });
  if (scenario.referenceCreation) {
    assert.equal(await model.count(), 0);
  } else {
    await model.click();
    await page.locator('#chat-model').selectOption('gpt-6.1-sol');
    await page.locator('#chat-effort').selectOption('high');
    await page.getByRole('button', { name: '用于下次发送', exact: true }).click();
  }
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });

  async function selectReference(query, label) {
    await page.getByRole('button', { name: '更多操作', exact: true }).click();
    const entry = page.getByRole('menuitem', { name: '添加上下文', exact: true });
    assert.equal(await entry.isDisabled(), false, 'catalog=false时普通文件聊天引用仍可单独开放');
    // 点击重试的 inline: end 会带动外层横向分页。等菜单定位后，只在菜单内滚动。
    const item = await entry.elementHandle();
    await item.waitForElementState('stable');
    assert.ok(await item.evaluate(button => {
      const menu = button.closest('#composer-menu');
      const { offsetTop, offsetHeight } = button;
      if (offsetTop < menu.scrollTop || offsetTop + offsetHeight > menu.scrollTop + menu.clientHeight) {
        if (!['auto', 'scroll'].includes(getComputedStyle(menu).overflowY)) return false;
        menu.scrollTop = offsetTop - (menu.clientHeight - offsetHeight) / 2;
      }
      const bounds = menu.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return rect.height >= 44 && rect.top >= Math.max(0, bounds.top) && rect.bottom <= Math.min(innerHeight, bounds.bottom)
        && rect.left >= Math.max(0, bounds.left) && rect.right <= Math.min(innerWidth, bounds.right)
        && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }), '添加上下文在菜单内完整可见，中心可点按');
    await entry.click({ scroll: 'none' });
    const sheet = page.getByRole('dialog', { name: '添加上下文', exact: true });
    await sheet.getByRole('textbox', { name: /搜索.*文件.*聊天/ }).fill(query);
    if (scenario.contextFailure) await sheet.getByRole('alert').filter({ hasText: '隔离文件查询暂时失败' }).waitFor();
    else await sheet.getByText('文件和聊天会作为文字引用加入消息，由当前聊天读取。', { exact: true }).waitFor();
    assert.equal(await sheet.getByRole('heading', { name: '插件', exact: true }).count(), 0);
    assert.equal(await sheet.getByRole('heading', { name: '标签页', exact: true }).count(), 0);
    await sheet.locator('.context-result').filter({ hasText: label }).click();
    await sheet.waitFor({ state: 'hidden' });
    const mention = label === referencedFile.label ? referencedFile.mention : '[参考 \\[聊天\\]](codex://threads/fixture-reference-chat)';
    if (!expectedMentions.includes(mention)) expectedMentions.push(mention);
    await verifyDraft();
  }

  await selectReference('参考', referencedChat.title);
  scenario.contextFailure = false;
  await selectReference('review', referencedFile.label);
  await selectReference('review', referencedFile.label);
  assert.equal(await page.locator('.composer-context').count(), 2, '重复选择同一引用不重复插入');
  await page.getByRole('button', { name: '移除 ' + referencedFile.label, exact: true }).click();
  expectedMentions.splice(expectedMentions.indexOf(referencedFile.mention), 1);
  assert.equal(await page.locator('.composer-context').count(), 1);
  await verifyDraft();
  assert.equal(await page.locator('.composer-attachments img').count(), 1);
  await selectReference('review', referencedFile.label);
  if (!scenario.referenceCreation) {
    assert.equal(await model.getAttribute('title'), 'gpt-6.1-sol');
    assert.match(await model.innerText(), /高/);
  }
  const expectedPrompt = '[参考 \\[聊天\\]](codex://threads/fixture-reference-chat)\n' + referencedFile.mention + '\n\n' + body;
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem('codex-mobile-drafts'))[key], target), expectedPrompt,
    '文字引用沿用原草稿格式与持久化入口');
  const contextCalls = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.path === '/api/context');
  assert.ok(contextCalls.length >= 4);
  for (const call of contextCalls) {
    const params = new URLSearchParams(call.query);
    if (scenario.referenceCreation) {
      assert.equal(params.get('projectId'), project.projectId);
      assert.equal(params.get('sourceThreadId'), source.id);
      assert.equal(params.has('threadId'), false);
    } else {
      assert.equal(params.get('threadId'), source.id);
      assert.equal(params.has('projectId'), false);
      assert.equal(params.has('sourceThreadId'), false);
    }
  }
  assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST'
    && (call.path === '/api/threads' || call.path.endsWith('/messages'))).length, 0, '添加引用只编辑草稿，不自动投递');
  await page.screenshot({ path: path.join(output, `${scenario.name}-draft-${scenario.width}.png`), animations: 'disabled' });
  await page.getByRole('button', { name: scenario.referenceCreation ? '创建对话并发送' : '发送消息', exact: true }).click();
  if (scenario.referenceCreation) await page.getByRole('heading', { name: '已创建隔离聊天', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST'
    && (call.path === '/api/threads' || call.path.endsWith('/messages')));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, scenario.referenceCreation ? '/api/threads' : '/api/threads/' + source.id + '/messages');
  assert.equal(writes[0].input.prompt, expectedPrompt);
  assert.deepEqual(writes[0].input.images, [imageId], '文件聊天引用仅存在于正文，不冒充图片附件');
  assert.equal(writes[0].input.model, scenario.referenceCreation ? undefined : 'gpt-6.1-sol');
  assert.equal(writes[0].input.thinking, scenario.referenceCreation ? undefined : 'high');
  assert.equal(writes[0].contract, '2');
  if (scenario.referenceCreation) {
    assert.equal(writes[0].input.sourceThreadId, source.id);
    assert.equal(writes[0].input.projectId, project.projectId);
  }
  assert.equal(await page.locator('.composer-context').count(), 0);
  await page.locator('.composer-attachments').waitFor({ state: 'hidden' });
}

async function verifyWebUpgrade(page) {
  let navigations = 0;
  page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++; });
  await page.goto(origin + '/?thread=' + source.id);
  const input = page.getByRole('textbox', { name: '消息内容' });
  await input.waitFor();
  await page.getByText('选择测试项', { exact: true }).waitFor();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const workerRegistration = await page.evaluateHandle(() => navigator.serviceWorker.getRegistration());
  const options = page.getByRole('button', { name: '模型与思考强度', exact: true });
  await options.click();
  await page.locator('#chat-model').selectOption('gpt-6.1-sol');
  await page.locator('#chat-effort').selectOption('high');
  await page.getByRole('button', { name: '用于下次发送', exact: true }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  await uploadDraftImage(page);
  await input.fill('网页升级必须保留的新草稿');
  const pendingBefore = await page.evaluate(() => localStorage.getItem('codex-mobile-pending-v2'));
  const draftsBefore = await page.evaluate(() => ({
    text: sessionStorage.getItem('codex-mobile-drafts'),
    model: sessionStorage.getItem('codex-mobile-model-drafts'),
    images: localStorage.getItem('codex-mobile-image-drafts'),
  }));
  assert.equal(JSON.parse(draftsBefore.text)[source.id], '网页升级必须保留的新草稿');
  assert.deepEqual(JSON.parse(draftsBefore.model)[source.id], { model: 'gpt-6.1-sol', thinking: 'high' });
  assert.deepEqual(JSON.parse(draftsBefore.images)[source.id], [{
    id: imageId, name: 'synthetic.png', url: '/api/images/' + imageId, size: syntheticImage.length, type: 'image/png',
  }]);
  const postsBefore = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.deepEqual(postsBefore.map(call => call.path), ['/api/images'], '更新前只有用户选择图片的上传请求');
  const initialLoads = navigations;
  scenario.webVersion = 'synthetic-upgraded-build';
  scenario.holdUpgradeAsset = true;
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/version.json'),
    page.evaluate(() => window.dispatchEvent(new Event('online'))),
  ]);
  assert.equal(navigations, initialLoads, '输入聚焦时不可自动刷新');
  await page.waitForFunction(registration => registration.installing?.state === 'installing', workerRegistration);
  await input.blur();
  // 服务端刻意阻塞一个真实预缓存请求；失焦也不能绕过安装阶段。
  const deadline = Date.now() + 10000;
  while (!scenario.releaseUpgradeAsset && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(scenario.releaseUpgradeAsset, '新 Worker 应当请求新构建资源');
  await page.waitForTimeout(100);
  assert.equal(navigations, initialLoads, '资源安装未完成时不刷新');
  scenario.releaseUpgradeAsset(503);
  await page.waitForFunction(registration => !registration.installing, workerRegistration);
  await input.focus();
  await input.blur();
  await page.waitForTimeout(100);
  assert.equal(navigations, initialLoads, '资源安装失败后失焦不能刷新');
  assert.equal(await input.innerText(), '网页升级必须保留的新草稿');
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-pending-v2')), pendingBefore);
  assert.equal(await page.evaluate(() => caches.has('codex-mobile-shell-v2-synthetic-upgraded-build')), false, '失败候选缓存应回收');
  scenario.holdUpgradeAsset = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.querySelector('meta[name="app-version"]').content === 'synthetic-upgraded-build');
  await input.waitFor();
  await page.getByText('选择测试项', { exact: true }).waitFor();
  assert.equal(await input.innerText(), '网页升级必须保留的新草稿');
  assert.equal(await options.getAttribute('title'), 'gpt-6.1-sol');
  assert.match(await options.innerText(), /高/);
  assert.equal(await page.locator('.composer-attachments img').count(), 1);
  assert.match(await page.locator('.composer-attachments img').getAttribute('src'), new RegExp(imageId.replace('.', '\\.')));
  assert.equal(await page.evaluate(() => localStorage.getItem('codex-mobile-pending-v2')), pendingBefore);
  assert.deepEqual(await page.evaluate(() => ({
    text: sessionStorage.getItem('codex-mobile-drafts'),
    model: sessionStorage.getItem('codex-mobile-model-drafts'),
    images: localStorage.getItem('codex-mobile-image-drafts'),
  })), draftsBefore, '同一次安全刷新后文字、模型强度和图片引用草稿逐字保留');
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true, '升级保留真实 unknown 的发送保护');
  assert.equal(navigations, initialLoads + 1, '只读卡片不阻塞安全刷新，且只刷新一次');
  const writes = calls.filter(call => call.scenario === scenario.name && call.viewport === scenario.width && call.method === 'POST');
  assert.deepEqual(writes.map(call => call.path), ['/api/images'], '仅选择图片时上传一次；重载不能重发图片或消息');
  assert.deepEqual(writes, postsBefore, '检查版本与刷新过程中不能增加任何POST');
  const viewport = page.viewportSize();
  const send = await page.getByRole('button', { name: '发送消息', exact: true }).boundingBox();
  assert.ok(send.y >= 0 && send.y + send.height <= viewport.height, '待确认提示、只读问题和图片并存时发送按钮完整留在可视区');
  const model = await options.boundingBox();
  assert.ok(model.y >= 0 && model.y + model.height <= viewport.height, '模型选择不能被辅助信息挤出可视区');
  const retry = page.locator('.composer-region').getByRole('button', { name: '重新核对', exact: true });
  await retry.scrollIntoViewIfNeeded();
  await retry.click({ trial: true });
  const retryBounds = await retry.boundingBox();
  assert.ok(retryBounds.y >= 0 && retryBounds.y + retryBounds.height <= viewport.height, '辅助状态仍可滚动到达并核对');
}

async function verifyFilePopover(page, viewport, reopenedItemId) {
  const compact = page.locator('.composer-support .file-summary-compact');
  await compact.waitFor();
  assert.match(await compact.innerText(), /4 个文件已更改.*\+10.*−2/s);
  const composer = await page.locator('form.composer').boundingBox();
  const detailReads = () => calls
    .filter(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path.endsWith('/item'))
    .map(call => {
      const query = new URLSearchParams(call.query);
      return [query.get('itemId'), query.get('version')];
    });
  const original = ['desktop-files', 'v1'];
  const running = ['desktop-running-files', 'v1'];
  // 审阅可能已打开新一轮的同路径文件，详情按记录和版本与紧凑摘要共享。
  const beforeReads = reopenedItemId ? [original, running] : [original];
  assert.deepEqual(detailReads(), beforeReads, '审阅只读取已打开记录的详情');
  await compact.focus();
  await compact.press('Enter');
  const popup = page.getByRole('dialog', { name: '本轮文件改动列表' });
  await popup.waitFor();
  assert.equal(await popup.locator('.file-summary-entry').count(), 4, '浮层列出全部文件');
  assert.deepEqual(detailReads(), beforeReads, '仅展开列表不读取文件详情');
  assert.equal(await popup.evaluate(element => getComputedStyle(element).colorScheme), await page.locator('html').evaluate(element => getComputedStyle(element).colorScheme), '浮层跟随当前主题配色');
  assert.equal(await popup.evaluate(element => getComputedStyle(element).scrollbarWidth), 'none', '桌面文件浮层隐藏滚动条');
  assert.deepEqual(await page.locator('form.composer').boundingBox(), composer, '浮层不挤压输入框');
  const bounds = await popup.boundingBox(), anchor = await compact.boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= anchor.y - 7, '列表完整浮在摘要上方');
  assert.ok(bounds.x >= 12 && bounds.x + bounds.width <= viewport.width - 12, '窄屏左右不溢出');
  await page.waitForFunction(() => document.querySelector('.file-summary-popover') === document.activeElement);
  await page.screenshot({ path: path.join(output, scenario.name + '-files-' + viewport.width + '.png') });
  await popup.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  await page.locator('.file-summary-popover[role="dialog"]').waitFor({ state: 'detached' });
  assert.equal(await compact.evaluate(element => element === document.activeElement), true, 'Escape 返回入口焦点');
  await compact.click();
  await popup.locator('.file-summary-entry > summary').first().click();
  await popup.locator('.diff-output').waitFor();
  assert.deepEqual(detailReads(), [original, running], '新一轮详情只读一次，审阅已读时直接复用');
  const attachmentReads = () => calls.filter(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path.endsWith('/attachment') && call.query.includes('preview=file')).length;
  const beforePreview = attachmentReads();
  await popup.getByRole('button', { name: 'main.ts', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'main.ts', exact: true });
  await preview.getByText('export const fixture = true;', { exact: true }).waitFor();
  assert.equal(attachmentReads(), beforePreview + 1, '运行态浮层使用同一文件预览链路且只读取一次');
  await preview.getByRole('button', { name: '关闭预览' }).click();
  await preview.waitFor({ state: 'detached' });
  if (!await popup.isVisible()) await compact.click();
  await popup.locator('.file-summary-entry > summary').first().click();
  await page.getByRole('textbox', { name: '消息内容' }).click();
  await popup.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.file-summary-compact')?.getAttribute('aria-expanded') === 'false');
  await compact.click();
  await popup.waitFor();
  assert.equal(await popup.locator('.file-summary-entry[open], .tool-card').count(), 0);
  assert.deepEqual(detailReads(), [original, running], '关闭预览并重开摘要不重复读取');
  await compact.click();
  await popup.waitFor({ state: 'hidden' });
}

const viewports = [{ width: 402, height: 874 }, { width: 874, height: 402 }, { width: 1280, height: 900 }];
const webkitBrowser = await webkit.launch({ headless: true });
try {
  for (const [viewport, colorScheme] of [[{ width: 880, height: 580 }, 'dark'], [{ width: 1440, height: 900 }, 'light'], [{ width: 2048, height: 1064 }, 'light']]) {
    const native = viewport.width === 880;
    scenario = { name: 'desktop-chat-workspace', width: viewport.width, desktopChat: true };
    const context = await browser.newContext({ viewport, colorScheme, serviceWorkers: 'block', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on('pageerror', error => pageErrors.push({ scenario: scenario.name, width: viewport.width, message: error.message }));
    const result = { scenario: scenario.name, ids: ['UI-009', 'UI-010', 'UI-035', 'UI-037', 'UI-042', 'UI-047', 'UI-048', 'SEND-003'], viewport, status: 'passed' };
    try {
      if (native) {
        await page.addInitScript(() => { window.isTauri = true; });
        const images = [imageId, 'c'.repeat(32) + '.png'].map((id, index) => ({
          id, name: index ? 'second.png' : 'first.png', url: '/api/images/' + id, size: syntheticImage.length, type: 'image/png',
        }));
        await page.addInitScript(drafts => localStorage.setItem('codex-mobile-image-drafts', JSON.stringify(drafts)),
          { [source.id]: images });
      }
      if (viewport.width === 1440) await page.clock.install();
      await page.goto(origin);
      assert.equal(new URL(page.url()).search, '');
      const welcome = page.locator('.desktop-empty');
      await welcome.getByRole('heading', { name: 'Codex Mobile', exact: true }).waitFor();
      await welcome.getByRole('button', { name: '新聊天', exact: true, disabled: false }).waitFor();
      await welcome.locator('.empty-brand').evaluate(image => image.decode());
      const sidebarHeader = page.getByRole('complementary', { name: '聊天列表' }).locator('.navigation-header');
      await sidebarHeader.getByRole('button', { name: '新聊天', exact: true }).waitFor();
      assert.equal(await sidebarHeader.locator('img').count(), 0);
      assert.equal(await sidebarHeader.getByText('Codex Mobile', { exact: true }).count(), 0);
      const row = page.locator('.navigation-pane .thread-button').filter({ hasText: source.title }).first();
      await row.click();
      const input = page.getByRole('textbox', { name: '消息内容' });
      await input.waitFor();
      await page.getByText('项目已完成构建。下一步可以从左侧切换到另一条对话，继续检查其任务进度。', { exact: true }).waitFor();
      const actions = page.getByRole('menu', { name: '对话操作' });
      const title = await page.locator('.chat-header h1').boundingBox();
      const projectLabel = await page.locator('.chat-header .cwd-label').boundingBox();
      assert.ok(projectLabel.x + projectLabel.width < title.x && Math.abs(projectLabel.y - title.y) <= 1, '项目与标题同一行');
      assert.ok(await page.locator('.composer .permission-control svg').isVisible(), '窄窗隐藏权限文字时仍有图标');
      for (const selector of ['.chat-header', '.composer-toolbar']) {
        const bounds = await page.locator(selector).boundingBox();
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1, selector + ' 完整留在工作区内');
      }
      if (viewport.width === 880) {
        const attachments = page.locator('.composer-attachments');
        const images = attachments.locator('img');
        await images.nth(1).waitFor();
        const longDraft = '短窗多图草稿'.repeat(80);
        await input.fill(longDraft);
        assert.ok(await images.evaluateAll(elements => elements.every(image => {
          const box = image.getBoundingClientRect();
          return box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
        })), '长草稿下两张图片都在窗口内');
        const trigger = page.getByRole('button', { name: '更多操作', exact: true });
        await trigger.click();
        const menu = page.locator('#composer-menu');
        await menu.waitFor();
        const geometry = await menu.evaluate(panel => {
          const rect = panel.getBoundingClientRect();
          const toolbar = document.querySelector('.composer-toolbar').getBoundingClientRect();
          const topbar = document.querySelector('.chat-topbar').getBoundingClientRect();
          const visible = [...panel.querySelectorAll('button:not(:disabled)')].filter(button => {
            const box = button.getBoundingClientRect();
            return box.top >= rect.top - 1 && box.bottom <= rect.bottom + 1
              && button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
          });
          return { top: rect.top, topbarBottom: topbar.bottom, gap: toolbar.top - rect.bottom,
            toolbarBottom: toolbar.bottom, visible: visible.length };
        });
        assert.ok(geometry.top >= geometry.topbarBottom - 1 && geometry.toolbarBottom <= viewport.height + 1,
          '多图和长草稿下菜单避开顶栏，工具栏留在工作区');
        assert.ok(geometry.gap >= -1 && geometry.gap <= 12, '短窗菜单贴近工具栏上缘');
        assert.ok(geometry.visible >= 2, '至少两个可用操作完整可见且中心可点击');
        const enabled = menu.locator('button:enabled');
        assert.ok(await enabled.first().evaluate(focusedMenuItemVisible), '短窗打开菜单后首个可用操作聚焦且完整可见');
        await page.keyboard.press('End');
        assert.ok(await enabled.last().evaluate(focusedMenuItemVisible), '短窗按 End 后最后一个可用操作聚焦且完整可见');
        const focusedAction = await enabled.last().elementHandle();
        await page.setViewportSize({ width: viewport.width, height: 210 });
        await page.waitForFunction(() => document.querySelector('#composer-menu')?.scrollTop > 0);
        await page.waitForFunction(focusedMenuItemVisible, focusedAction);
        const banner = await checkMenuWithLongError(page, focusedAction);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
        assert.ok(await trigger.evaluate(button => button === document.activeElement), '缩窗后关闭加号菜单回到原入口');
        await page.keyboard.press('Enter');
        await page.waitForFunction(focusedMenuItemVisible, await enabled.first().elementHandle());
        assert.ok(await menu.evaluate(panel => panel.scrollTop > 0 && panel.clientHeight === 60),
          '极短窗重新打开时分组标题随菜单滚动，为首项留出完整高度');
        for (const [key, item] of [['End', enabled.last()], ['Home', enabled.first()]]) {
          await page.keyboard.press(key);
          assert.ok(await item.evaluate(focusedMenuItemVisible), key + ' 后极短窗加号菜单焦点项完整可见且中心可点击');
        }
        const collapse = page.getByRole('button', { name: '收起更多操作', exact: true });
        await collapse.focus();
        await banner.evaluate(element => element.remove());
        await page.waitForFunction(() => document.querySelector('#composer-menu')?.clientHeight > 60);
        assert.ok(await collapse.evaluate(button => button === document.activeElement), '移焦后顶栏恢复不能把焦点抢回菜单');
        await enabled.last().focus();
        await page.setViewportSize(viewport);
        assert.ok(await enabled.last().evaluate(focusedMenuItemVisible), '还原窗口后保留用户选择的焦点项');
        await verifyComposerMenuRevocation(page, menu);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
        assert.ok(await trigger.evaluate(button => button === document.activeElement));
        assert.equal(await input.innerText(), longDraft, '关闭菜单保留长草稿');
        assert.equal(await images.count(), 2, '关闭菜单保留两张图片');
        const first = attachments.getByRole('button', { name: '移除图片：first.png', exact: true });
        await first.click();
        await first.waitFor({ state: 'detached' });
        assert.equal(await images.count(), 1);
        await attachments.getByRole('button', { name: '移除图片：second.png', exact: true }).click();
        await attachments.waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(threadId => JSON.parse(localStorage.getItem('codex-mobile-image-drafts') || '{}')[threadId], source.id),
          undefined, '清理图片后删除当前聊天的草稿附件记录');
        await input.fill('');
      }
      const permissions = page.locator('.composer .permission-control');
      await permissions.click();
      const permissionPanel = page.locator('.composer-popover').filter({ hasText: '访问权限' });
      await page.waitForFunction(() => document.querySelector('.composer .permission-control')?.getAttribute('aria-expanded') === 'true');
      await permissionPanel.waitFor();
      const left = await permissions.boundingBox(), panelBounds = await permissionPanel.boundingBox();
      assert.ok(panelBounds.y + panelBounds.height <= left.y && Math.abs(panelBounds.x - left.x) < 2);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      await page.keyboard.press('Escape');
      await permissionPanel.waitFor({ state: 'hidden' });
      await input.press('ArrowUp');
      assert.equal(await input.innerText(), '检查项目首页的构建结果。');
      await input.press('ArrowDown');
      assert.equal(await input.innerText(), '');
      await input.pressSequentially('@review');
      const results = page.getByRole('listbox', { name: '上下文候选' });
      await results.getByRole('option').filter({ hasText: referencedFile.label }).waitFor();
      assert.equal(await input.evaluate(element => element === document.activeElement), true);
      await input.press('Tab');
      await page.locator('.composer-context').getByText(referencedFile.label, { exact: true }).waitFor();
      assert.equal(await input.innerText(), '');
      if (viewport.width === 880) {
        await page.setViewportSize({ width: 320, height: 270 });
        scenario.references = true;
        await page.keyboard.insertText('请检查 。');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.insertText('@参考');
        const option = results.getByRole('option', { selected: true }).filter({ hasText: referencedChat.title });
        await option.waitFor();
        assert.ok(await option.evaluate(item => {
          const box = item.getBoundingClientRect();
          const list = item.closest('[role="listbox"]').getBoundingClientRect();
          return box.top >= Math.max(list.top, document.querySelector('.chat-topbar').getBoundingClientRect().bottom) - 1
            && box.bottom <= list.bottom + 1 && item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }), '窄短窗已有引用时，键盘高亮的候选完整露在顶栏下方且中心可点击');
        await page.keyboard.press('Enter');
        await results.waitFor({ state: 'detached' });
        scenario.references = false;
        const removeChat = page.getByRole('button', { name: '移除 ' + referencedChat.title, exact: true });
        await removeChat.waitFor();
        assert.ok(await input.evaluate(field => {
          const box = field.getBoundingClientRect();
          return field === document.activeElement && !field.hasAttribute('aria-activedescendant')
            && field.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }), '确认引用后候选消失，正文仍持焦且未被标签遮挡');
        await page.keyboard.insertText('原稿');
        assert.equal(await input.innerText(), '请检查 原稿。', '从触发词起点继续输入，保留光标后的正文');
        await removeChat.click();
        await input.fill('');
        await page.setViewportSize(viewport);
      }
      await page.locator('.composer-context button').click();
      await input.pressSequentially('/model');
      await page.getByRole('listbox', { name: '输入命令' }).waitFor();
      await input.press('Enter');
      const conversationSettings = page.getByRole('dialog', { name: '模型与思考强度', exact: true });
      await conversationSettings.waitFor();
      assert.equal(await input.innerText(), '');
      await page.keyboard.press('Escape');
      await conversationSettings.waitFor({ state: 'hidden' });
      const picker = page.getByRole('button', { name: '模型与思考强度', exact: true });
      assert.equal(await conversationSettings.count(), 0);
      await picker.click();
      const effort = conversationSettings.getByRole('slider', { name: '思考强度', disabled: false });
      await effort.waitFor();
      await effort.press('End');
      assert.equal(await effort.getAttribute('aria-valuetext'), '高');
      // 选项返回后会增加来源行。等浮层和入口都稳定，再在同一帧读取位置。
      const settingsPanel = await conversationSettings.elementHandle(), settingsAnchor = await picker.elementHandle();
      await Promise.all([settingsPanel.waitForElementState('stable'), settingsAnchor.waitForElementState('stable')]);
      const [popover, trigger] = await settingsPanel.evaluate((panel, button) =>
        [panel, button].map(element => element.getBoundingClientRect().toJSON()), settingsAnchor);
      const settingsPlacement = JSON.stringify({ popover, trigger });
      assert.ok(popover.y + popover.height <= trigger.y && Math.abs(popover.x + popover.width - trigger.x - trigger.width) < 2,
        '浮层应在入口上方并与其右缘对齐 ' + settingsPlacement);
      if (viewport.width === 880) {
        assert.ok(Math.abs(trigger.top - popover.bottom - 8) < 2 && popover.top >= 12 && popover.left >= 12
          && popover.right <= viewport.width - 12 && popover.bottom <= viewport.height - 12,
          '窄窗浮层应距入口 8px 且保留 12px 窗口边距 ' + settingsPlacement);
      }
      assert.equal(await page.locator('dialog[open]').count(), 0, '模型选择不打开居中模态框');
      await conversationSettings.getByRole('button', { name: '完成', exact: true }).click();
      assert.match(await picker.getAttribute('title'), /高/);
      await picker.click();
      await effort.waitFor();
      assert.equal(await effort.getAttribute('aria-valuetext'), '高');
      await page.locator('#chat-model').click();
      await page.getByRole('option', { name: '输入模型 ID…' }).waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.activeElement?.id === 'chat-model');
      await page.getByRole('button', { name: '关闭模型设置' }).click();
      await page.locator('#chat-model').waitFor({ state: 'hidden' });
      if (viewport.width === 1440) {
        await actions.getByRole('menuitem', { name: '对话设置', exact: true }).click();
        await conversationSettings.waitFor();
        assert.equal(await page.getByRole('dialog', { name: '设置', exact: true }).count(), 0, '对话设置不打开工作区全局设置');
        assert.equal(await conversationSettings.locator('#chat-channel-key').count(), 0);
        assert.doesNotMatch(await conversationSettings.innerText(), /API Key|主用|备用|渠道/);
        await conversationSettings.getByRole('button', { name: '关闭模型设置' }).click();
        await conversationSettings.waitFor({ state: 'hidden' });
      }
      if (viewport.width >= 1180) {
        await actions.waitFor();
        const panel = await page.locator('#chat-options').boundingBox();
        const form = await page.locator('form.composer').boundingBox();
        assert.ok(form.x + form.width < panel.x && panel.x + panel.width <= viewport.width, '常驻面板与输入区分栏');
        assert.ok(Math.abs(panel.x + panel.width - viewport.width) <= 1 && Math.abs(panel.y + panel.height - viewport.height) <= 1, '常驻面板贴靠右侧和底部');
        assert.equal(await page.getByRole('button', { name: '关闭菜单' }).count(), 0);
        await page.getByRole('button', { name: '收起对话面板' }).click();
        await actions.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '展开对话面板' }).click();
        await actions.waitFor();
      }
      if (viewport.width === 1440) {
        await input.focus();
        await page.keyboard.press('Control+f');
        const search = page.getByRole('searchbox', {name:'搜索对话内容'});
        await search.fill('项目首页');
        await search.press('Enter');
        await page.locator('[data-history-row="desktop-user"].reading-hit').waitFor();
        assert.ok(await input.evaluate(element => element === document.activeElement), '快捷键定位后回到原输入框');
        await page.getByRole('button', {name:'回到刚才'}).click();
        await page.locator('.reading-hit').waitFor({state:'detached'});
        await input.fill('已有草稿');
        await page.locator('[data-history-row="desktop-user"]').getByRole('button', {name:'引用到草稿'}).click();
        assert.match(await input.innerText(), /已有草稿[\s\S]*检查项目首页/);
        await page.getByRole('button', {name:'查看来源 · 消息'}).click();
        await page.getByRole('button', {name:'回到刚才'}).click();
        const draft = '缩放窗口后仍保留这份草稿';
        async function verifyPanelDraft(expected, message) {
          const saved = await page.evaluate(id => JSON.parse(sessionStorage.getItem('codex-mobile-drafts'))[id], source.id);
          assert.equal(saved, expected, message + '，保存的草稿须逐字一致');
          assert.equal(await input.textContent(), expected, message + '，编辑框正文须逐字一致');
        }
        // 引用末尾有两个真实换行。先用键盘清空并核实，再输入缩窗用的单行草稿。
        await verifyPanelDraft('已有草稿\n\n> 消息 · 轮次 desktop-turn · 记录 desktop-user\n> 检查项目首页的构建结果。\n\n', '替换前保留引用和末尾空行');
        await input.press('ControlOrMeta+a');
        await page.keyboard.press('Backspace');
        await verifyPanelDraft('', '全选删除后草稿已清空');
        await page.keyboard.insertText(draft);
        await verifyPanelDraft(draft, '缩窗前已写入草稿');
        const navigation = actions.getByRole('menuitem', { name: '在电脑上打开' });
        const setDesktopNavigation = async enabled => {
          const snapshot = scenario.desktopSnapshot;
          scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify({
            ...snapshot, capabilities: { ...snapshot.capabilities, desktopNavigation: enabled },
          }) + '\n\n');
          await actions.getByRole('menuitem', { name: '在电脑上打开', disabled: !enabled }).waitFor();
        };
        await setDesktopNavigation(true);
        await navigation.focus();
        assert.ok(await navigation.evaluate(focusedMenuItemVisible), '常驻面板中桌面导航可聚焦并点击');
        const focusedNavigation = await navigation.elementHandle();
        await page.setViewportSize({ width: viewport.width, height: 210 });
        await page.waitForFunction(focusedMenuItemVisible, focusedNavigation);
        await page.keyboard.press('Home');
        assert.ok(await actions.getByRole('menuitem', { name: '对话设置' }).evaluate(focusedMenuItemVisible), '短窗常驻面板按 Home 显示首项');
        await page.keyboard.press('End');
        assert.ok(await navigation.evaluate(focusedMenuItemVisible), '短窗常驻面板按 End 后末项完整可见且可点击');
        const dockedPanel = page.locator('#chat-options');
        // 操作栏移焦到编辑器会改变面板可滚动范围，以开始编辑后的读处核对撤权和恢复。
        await input.click();
        const panelScroll = await dockedPanel.evaluate(panel => panel.scrollTop);
        assert.ok(panelScroll > 0, '常驻面板已滚动到下方操作');
        await setDesktopNavigation(false);
        assert.ok(await input.evaluate(el => el === document.activeElement), '移焦后撤权不打断草稿编辑');
        assert.equal(await dockedPanel.evaluate(panel => panel.scrollTop), panelScroll, '编辑时撤权保留常驻面板阅读位置');
        await setDesktopNavigation(true);
        assert.ok(await input.evaluate(el => el === document.activeElement), '恢复导航不抢输入框焦点');
        assert.equal(await dockedPanel.evaluate(panel => panel.scrollTop), panelScroll, '恢复导航不重置常驻面板阅读位置');
        const panelHeight = await dockedPanel.evaluate(panel => panel.clientHeight);
        await page.setViewportSize({ width: viewport.width, height: 190 });
        await page.waitForFunction(height => document.querySelector('#chat-options').clientHeight < height, panelHeight);
        assert.ok(await input.evaluate(el => el === document.activeElement), '继续缩窗时焦点留在草稿');
        assert.equal(await dockedPanel.evaluate(panel => panel.scrollTop), panelScroll, '编辑时缩窗保留常驻面板阅读位置');
        await verifyPanelDraft(draft, '恢复导航后保留草稿');
        await page.setViewportSize(viewport);

        await navigation.focus();
        await setDesktopNavigation(false);
        assert.ok(await actions.evaluate(el => el === document.activeElement), '常驻面板仅在撤权项仍持焦时接管焦点');
        await page.keyboard.press('Home');
        assert.ok(await actions.getByRole('menuitem', { name: '对话设置' }).evaluate(focusedMenuItemVisible), '从菜单根可回到首个可用操作');
        await page.setViewportSize({ width: 1179, height: viewport.height });
        await actions.waitFor({ state: 'hidden' });
        const trigger = page.getByRole('button', { name: '对话更多操作' });
        const manageChat = actions.getByRole('menuitem', { name: '管理聊天' });
        assert.equal(await trigger.evaluate(el => document.activeElement === el), true);
        await trigger.press('Enter');
        await actions.waitFor();
        await page.keyboard.press('ArrowDown');
        assert.equal(await manageChat.evaluate(el => document.activeElement === el), true);
        await verifyChatMenuResize(page, trigger, { width: 1179, height: 210 });
        await verifyShortMenuSwitch(page, trigger);
        await page.setViewportSize(viewport);
        await actions.waitFor();
        await verifyPanelDraft(draft, '恢复常驻面板后保留草稿');
        await page.setViewportSize({ width: 1179, height: 210 });
        await actions.waitFor({ state: 'hidden' });
        await trigger.press('Enter');
        await actions.waitFor();
        const enabled = actions.getByRole('menuitem', { disabled: false });
        assert.ok(await enabled.first().evaluate(focusedMenuItemVisible), '短窗键盘打开对话菜单后首个可用项聚焦、完整可见且中心可点击');
        assert.ok(await enabled.last().evaluate(button => {
          const panel = button.closest('#chat-options').getBoundingClientRect();
          return button.getBoundingClientRect().bottom > panel.bottom + 1;
        }), '短窗对话菜单的最后一个可用项需要滚动才能完整显示');
        for (const [key, item] of [['End', enabled.last()], ['Home', enabled.first()]]) {
          await page.keyboard.press(key);
          assert.ok(await item.evaluate(focusedMenuItemVisible), key + ' 后对话菜单目标项聚焦、完整可见且中心可点击');
        }
        await page.keyboard.press('Escape');
        await actions.waitFor({ state: 'hidden' });
        assert.ok(await trigger.evaluate(button => button === document.activeElement), '短窗 Escape 后焦点回到对话更多操作');
        await verifyPanelDraft(draft, '关闭短窗对话菜单后保留草稿');

        // 用当前焦点重开菜单，避免 locator.press 自动回焦掩盖缩放时的焦点丢失。
        const backdrop = page.locator('.composer-menu-backdrop');
        await page.keyboard.press('Enter');
        await backdrop.waitFor();
        await page.keyboard.press('ArrowDown');
        assert.ok(await manageChat.evaluate(focusedMenuItemVisible), '短窗重开后管理聊天可用');
        await page.setViewportSize({ width: 1180, height: 210 });
        const collapsePanel = page.getByRole('button', { name: '收起对话面板' });
        await collapsePanel.waitFor();
        await backdrop.waitFor({ state: 'detached' });
        await page.waitForFunction(focusedMenuItemVisible, await manageChat.elementHandle());
        await page.setViewportSize({ width: 1180, height: viewport.height });
        assert.ok(await manageChat.evaluate(focusedMenuItemVisible), '菜单转为常驻面板时保留当前操作焦点且无遮挡');
        assert.equal(await collapsePanel.getAttribute('aria-expanded'), 'true');

        await page.keyboard.press('Escape');
        const expandPanel = page.getByRole('button', { name: '展开对话面板' });
        await actions.waitFor({ state: 'hidden' });
        assert.ok(await expandPanel.evaluate(button => button === document.activeElement), '从常驻面板按 Escape 收起并回到展开入口');
        assert.equal(await expandPanel.getAttribute('aria-expanded'), 'false');
        await page.setViewportSize({ width: 1179, height: viewport.height });
        await trigger.waitFor();
        assert.ok(await trigger.evaluate(button => button === document.activeElement), '收起状态缩窄后焦点留在同一入口');
        await page.keyboard.press('Enter');
        await backdrop.waitFor();
        assert.ok(await enabled.first().evaluate(focusedMenuItemVisible), '常驻面板已收起时仍能打开窄窗菜单');
        await page.setViewportSize({ width: 1180, height: viewport.height });
        await expandPanel.waitFor();
        await actions.waitFor({ state: 'hidden' });
        await backdrop.waitFor({ state: 'detached' });
        assert.ok(await expandPanel.evaluate(button => button === document.activeElement), '恢复已收起的宽窗布局时回焦到可用入口');
        assert.equal(await expandPanel.getAttribute('aria-expanded'), 'false');
        await verifyPanelDraft(draft, '来回跨过分栏宽度时保留输入');
        const multiline = '检查'.repeat(49);
        await input.fill(multiline);
        await expandPanel.click();
        await page.waitForFunction(() => {
          const editor = document.querySelector('.composer-input');
          return editor.clientHeight + 1 >= Math.min(editor.scrollHeight, parseFloat(getComputedStyle(editor).maxHeight));
        });
        await verifyPanelDraft(multiline, '分栏变窄后显示换行的草稿');
        await input.click();
        await page.setViewportSize({ width: 1179, height: viewport.height });
        await actions.waitFor({ state: 'hidden' });
        assert.ok(await input.evaluate(el => el === document.activeElement), '编辑时自动收起常驻面板不抢焦点');
        await page.setViewportSize(viewport);
        await actions.waitFor();
        assert.ok(await input.evaluate(el => el === document.activeElement), '恢复常驻面板后仍可继续输入');
        await verifyPanelDraft(multiline, '跨分栏宽度保留换行草稿');
        await input.fill('');
      }
      const unopenedRows = page.locator('.navigation-pane .thread-button').filter({ hasText: referencedChat.title });
      assert.equal(await unopenedRows.count(), 1, '同一聊天只展示一次');
      assert.equal(await unopenedRows.locator('.thread-executing').count(), 0);
      scenario.catalogStatus = 'active';
      await unopenedRows.locator('.thread-executing').first().waitFor({ state: 'attached', timeout: 5_000 });
      assert.equal(await unopenedRows.locator('.thread-executing').count(), 1, '未打开聊天自动发现运行状态');
      scenario.catalogStatus = 'idle';
      scenario.catalogUnread = true;
      await unopenedRows.and(page.locator('[aria-description="有未读回复"]')).waitFor({ state: 'attached', timeout: 5_000 });
      assert.equal(await unopenedRows.locator('.thread-executing').count(), 0);
      assert.equal(await unopenedRows.locator('.thread-unread').count(), 0, '桌面未读聊天不显示蓝点');
      assert.equal(await unopenedRows.locator('.browser-thread-detail').isVisible(), false, '空闲未读行不占用标题空间');
      assert.equal(calls.some(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path === '/api/threads/' + referencedChat.id + '/events'), false, '刷新目录不点击或订阅未打开聊天');
      await page.locator('.turn-duration').getByText('用时 1 分钟 22 秒', { exact: true }).waitFor();
      await page.getByText('正在核对合成项目的构建记录。', { exact: true }).waitFor();
      const imageToggle = page.getByRole('button', { name: '已查看 2 张图像', exact: true });
      await imageToggle.waitFor();
      const gallery = page.locator('.image-group-grid .result-image');
      assert.equal(await gallery.count(), 2);
      const firstImage = await gallery.first().boundingBox(), secondImage = await gallery.nth(1).boundingBox();
      assert.equal(firstImage.height, 80);
      assert.ok(firstImage.width <= 160);
      assert.equal(firstImage.y, secondImage.y, '图片横向排列为小缩略图');
      await imageToggle.focus();
      await page.keyboard.down('Enter');
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.ok(await imageToggle.evaluate(button => document.activeElement === button));
      assert.equal(await imageToggle.getAttribute('aria-expanded'), 'false', '按住 Enter 收起图片组后不会再次展开');
      await gallery.first().waitFor({ state: 'detached' });
      await page.keyboard.press('Enter');
      assert.equal(await imageToggle.getAttribute('aria-expanded'), 'true', '松开再按可重新查看图片');
      await gallery.nth(1).waitFor();
      assert.equal(await page.locator('.tool-card').count(), 1, '单个命令直接显示具体摘要');
      assert.equal(await page.locator('.tool-card .tool-body').count(), 0, '命令输出仍按需展开');
      const fileSummary = page.getByRole('region', { name: '本轮文件改动' });
      await fileSummary.getByText('已编辑 4 个文件', { exact: true }).waitFor();
      assert.equal(await fileSummary.locator('.file-summary-entry').count(), 3);
      assert.match(await fileSummary.locator('.file-summary-heading').innerText(), /\+10.*−2/s);
      assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path.endsWith('/item')).length, 0, '未展开文件时不读取详情');
      await fileSummary.locator('.file-summary-entry > summary').first().click();
      await fileSummary.locator('.diff-output').getByText('@@ -1 +1 @@\n-old\n+new', { exact: true }).waitFor();
      await page.screenshot({ path: path.join(output, 'desktop-diff-' + viewport.width + '.png') });
      assert.equal(calls.filter(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path.endsWith('/item')).length, 1);
      await fileSummary.locator('.file-summary-entry > summary').first().click();
      await fileSummary.getByRole('button', { name: '再显示 1 个文件' }).click();
      assert.equal(await fileSummary.locator('.file-summary-entry').count(), 4);
      if (viewport.width === 1440) {
        const review = page.getByRole('region', {name:'任务审阅'});
        await review.getByText('命令与验证', {exact:false}).click();
        await review.getByText('未记录退出码').waitFor();
        await review.getByRole('button', {name:/main\.ts/}).click();
        const sheet = page.getByRole('dialog', {name:'本轮编辑记录'});
        await sheet.getByRole('button', {name:'批注原第 1 行'}).click();
        await sheet.getByRole('textbox', {name:'行批注'}).fill('保留原始值');
        await sheet.getByRole('button', {name:'加入草稿'}).click();
        await sheet.waitFor({state:'hidden'});
        assert.match(await input.innerText(), /main\.ts · 原第 1 行[\s\S]*desktop-turn[\s\S]*-old[\s\S]*保留原始值/);
        await page.locator('.quote-source').click();
        await sheet.locator('.quoted-line').filter({ hasText:'-old' }).waitFor();
        await sheet.getByRole('button', {name:'返回审阅摘要'}).click();
        await sheet.waitFor({state:'hidden'});
        await input.fill('');
      }
      await fileSummary.getByRole('button', { name: '收起文件' }).click();
      const activeTurn = { id: 'desktop-active-turn', status: 'inProgress', items: [
        { ...scenario.desktopSnapshot.turns[0].items.find(item => item.type === 'fileChange'), id: 'desktop-running-files' },
        { id: 'active-progress', type: 'agentMessage', phase: 'commentary', text: '正在检查下一轮构建。' },
        { id: 'previous-command', type: 'commandExecution', command: 'npm run build', status: 'completed' },
        { id: 'active-image', type: 'imageView', path: '/fixture/check.png' },
        { id: 'current-command', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
      ] };
      const publishActive = () => scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify({ ...scenario.desktopSnapshot,
        turns: [...scenario.desktopSnapshot.turns, activeTurn],
      }) + '\n\n');
      const review = page.getByRole('region', { name: '任务审阅' });
      const reviewRow = review.getByRole('button', { name: /main\.ts/ });
      const reviewSheet = page.locator('dialog[open][aria-labelledby="review-file-heading"]');
      const fileLink = reviewSheet.locator('button.file-preview-link');
      const previewItemId = button => new URL(button.dataset.filePreview, location.origin).searchParams.get('itemId');
      let originalRow, originalLink;
      if (viewport.width === 1440) {
        originalRow = await reviewRow.elementHandle();
        await reviewRow.press('Enter');
        originalLink = await fileLink.elementHandle();
        await originalLink.click();
        await page.locator('dialog.file-preview[open] pre').filter({ hasText: 'export const fixture = true;' }).waitFor();
      }
      publishActive();
      const activeProcess = page.locator('.turn').last();
      await activeProcess.getByText('正在检查下一轮构建。', { exact: true }).waitFor();
      if (viewport.width === 1440) {
        await page.getByRole('button', { name: '关闭预览', exact: true }).click();
        await page.waitForFunction(button => document.activeElement === button, originalLink);
        assert.equal(await originalLink.evaluate(previewItemId), 'desktop-files', '预览关闭后仍回到原轮的编辑记录');
        await reviewSheet.getByRole('button', { name: '返回审阅摘要' }).click();
        await reviewSheet.waitFor({ state: 'detached' });

        // 摘要随最新轮更新，只记录原节点和关闭后的实际焦点，不指定回焦策略。
        result.reviewFocus = await reviewRow.evaluate((row, original) => {
          const focused = document.activeElement;
          return {
            reused: row === original, focusedOriginal: focused === original, focusedCurrent: focused === row,
            target: focused?.getAttribute('aria-label') || focused?.id || focused?.title || focused?.tagName,
          };
        }, originalRow);
        if (result.reviewFocus.focusedCurrent) {
          await page.keyboard.press('Enter');
          result.reviewFocus.reopenedItemId = await fileLink.evaluate(previewItemId);
          assert.equal(result.reviewFocus.reopenedItemId, 'desktop-running-files', '最新轮摘要应打开该轮的同路径记录');
          await reviewSheet.getByRole('button', { name: '返回审阅摘要' }).click();
          await reviewSheet.waitFor({ state: 'detached' });
        }
        const previousTurn = review.getByRole('button', { name: '审阅上一轮' });
        const nextTurn = review.getByRole('button', { name: '审阅下一轮' });
        async function reachReviewBoundary(button, reverse, key) {
          await button.focus();
          await page.keyboard.down('Enter');
          await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
          assert.ok(await button.evaluate(node => document.activeElement === node), '翻到首尾后焦点留在原按钮');
          assert.equal(await button.getAttribute('aria-disabled'), 'true', '长按 Enter 不反向切轮');
          await page.keyboard.press(key);
          assert.ok(await reverse.evaluate(node => document.activeElement === node), '可用键盘转到反向按钮');
        }
        await reachReviewBoundary(previousTurn, nextTurn, 'Tab');
        await review.getByText('命令与验证', { exact: false }).click();
        await page.getByRole('button', { name: '收起对话面板' }).click();
        await page.getByRole('button', { name: '展开对话面板' }).click();
        await review.getByText('前 1 轮').waitFor();
        await review.getByText('未记录退出码').waitFor();
        await reachReviewBoundary(nextTurn, previousTurn, 'Shift+Tab');
      }
      await activeProcess.locator('.tool-title.execution-sheen').waitFor();
      assert.equal(await activeProcess.locator(':scope > .activity-group.activity-running > .activity-toggle').count(), 0, '运行时去掉重复的顶部状态');
      assert.equal(await activeProcess.locator('.tool-card').count(), 2, '单条已完成命令直接显示摘要，当前运行项独立显示');
      assert.equal(await activeProcess.locator('.tool-card[data-expanded="true"]').count(), 0, '命令输出默认收起');
      assert.equal(await activeProcess.locator('.activity-running > .activity-toggle').count(), 0, '正在运行的工具直接展示，避免重复执行摘要');
      assert.match(await activeProcess.locator('.tool-card > summary').last().innerText(), /npm test/);
      const runningTitle = activeProcess.locator('.tool-title.execution-sheen');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      assert.match(await runningTitle.innerText(), /正在运行.*npm test/);
      assert.equal(await runningTitle.evaluate(element => getComputedStyle(element).animationName), 'execution-sheen');
      assert.equal(await activeProcess.locator(':scope > .activity-toggle .thinking-dots').count(), 0);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await runningTitle.evaluate(element => getComputedStyle(element).animationName), 'none');
      assert.notEqual(await runningTitle.evaluate(element => getComputedStyle(element).color), 'rgba(0, 0, 0, 0)');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.screenshot({ path: path.join(output, 'desktop-active-' + viewport.width + '.png') });
      await verifyFilePopover(page, viewport, result.reviewFocus?.reopenedItemId);
      const edits = activeTurn.items.find(item => item.type === 'fileChange');
      const originalChanges = edits.changes;
      edits.changes = [...originalChanges, ...Array.from({ length: 16 }, (_, index) => ({ path: '/fixture/project/src/section-' + index + '.ts', additions: 1, deletions: 0 }))];
      publishActive();
      const compact = page.locator('.composer-support .file-summary-compact');
      await compact.getByText('20 个文件已更改', { exact: true }).waitFor();
      await compact.click();
      const fileList = page.getByRole('dialog', { name: '本轮文件改动列表' });
      assert.equal(await fileList.locator('.file-summary-entry').count(), 20);
      assert.equal(await fileList.evaluate(element => element.scrollHeight > element.clientHeight), true, '隐藏滚动条后仍可滚动');
      await fileList.locator('.file-summary-entry').last().scrollIntoViewIfNeeded();
      assert.ok((await fileList.locator('.file-summary-entry').last().boundingBox()).y < viewport.height, '最后一项可见');
      await compact.click();
      edits.changes = originalChanges; publishActive();
      await page.locator('.composer-support .file-summary-compact').click();
      activeTurn.status = 'completed';
      activeTurn.items.at(-1).status = 'completed';
      publishActive();
      await page.getByRole('dialog', { name: '本轮文件改动列表' }).waitFor({ state: 'detached' });
      await activeProcess.locator('.agent-progress').waitFor();
      assert.equal(await activeProcess.locator(':scope > .activity-group .tool-card[data-expanded="true"]').count(), 0, '完成后保留进度正文且工具输出默认收起');
      assert.equal(await page.locator('.execution-sheen').count(), 0, '完成后不保留扫光');
      activeTurn.status = 'failed';
      activeTurn.items.at(-1).status = 'failed';
      activeTurn.error = { message: 'exceeded retry limit, last status: 429 Too Many Requests' };
      publishActive();
      const failure = page.locator('.turn-failure');
      await failure.waitFor();
      assert.equal(await failure.innerText(), '请求受限（429）');
      activeTurn.error = { message: '第 429 行命令失败' };
      publishActive();
      await failure.getByText(activeTurn.error.message, { exact: true }).waitFor();
      assert.equal(await failure.innerText(), activeTurn.error.message, '普通错误中的行号不能被当作限流');
      assert.equal(await failure.locator('svg').count(), 1);
      assert.equal(await failure.evaluate(element => getComputedStyle(element).borderTopWidth), '1px');
      const failedTitle = activeProcess.locator('.tool-title.failed');
      await failedTitle.waitFor();
      await page.mouse.move(0, 0);
      assert.match(await failedTitle.innerText(), /未成功.*npm test/);
      assert.equal(await failedTitle.evaluate(element => getComputedStyle(element).color), await activeProcess.locator('.tool-title').first().evaluate(element => getComputedStyle(element).color), '失败命令使用中性文字色');
      assert.equal(await page.locator('.turn-time').count(), 0, '桌面不在连续轮次间插入居中时间分割');
      await page.screenshot({ path: path.join(output, 'desktop-result-' + viewport.width + '.png') });
      activeTurn.status = 'completed'; delete activeTurn.error; publishActive();
      await failure.waitFor({ state: 'detached' });
      await input.fill('');
      const placeholder = await input.evaluate(element => ({
        color: getComputedStyle(element, '::before').color,
        muted: getComputedStyle(element).getPropertyValue('--muted').trim(),
      }));
      const resolvedMuted = await input.evaluate(element => {
        const sample = document.createElement('span'); sample.style.color = 'var(--muted)'; element.append(sample);
        const color = getComputedStyle(sample).color; sample.remove(); return color;
      });
      assert.notEqual(placeholder.color, resolvedMuted, '真实空输入状态采用更轻的占位颜色');
      assert.equal(await page.locator('.chat-pane').evaluate(element => getComputedStyle(element).borderTopLeftRadius), '12px');
      const createChat = sidebarHeader.getByRole('button', { name: '新聊天', exact: true });
      const searchChat = sidebarHeader.getByRole('button', { name: '搜索聊天', exact: true });
      const collapseSidebar = sidebarHeader.getByRole('button', { name: '收起对话列表', exact: true });
      const createBox = await createChat.boundingBox();
      const searchBox = await searchChat.boundingBox();
      const collapseBox = await collapseSidebar.boundingBox();
      assert.ok(createBox.x + createBox.width <= searchBox.x && searchBox.x + searchBox.width <= collapseBox.x);
      assert.ok(Math.abs(createBox.y - searchBox.y) <= 1 && Math.abs(searchBox.y - collapseBox.y) <= 1, '三个侧栏操作保持同一行');
      const chatHeader = await page.locator('.chat-header').boundingBox();
      assert.ok(Math.abs(searchBox.y + searchBox.height / 2 - chatHeader.y - chatHeader.height / 2) <= 1, '侧栏操作与聊天标题垂直居中对齐');
      await createChat.press('Tab');
      assert.ok(await searchChat.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Tab');
      assert.ok(await collapseSidebar.evaluate(el => el === document.activeElement));
      assert.equal(await page.locator('.navigation-footer .navigation-device').innerText(), native ? '本机' : '当前电脑');
      assert.equal(await page.locator('.chat-header .chat-host').innerText(), native ? '本机' : '当前电脑');
      assert.equal(await page.locator('.chat-header .cwd-label').innerText(), project.label);
      assert.equal(await row.getAttribute('aria-current'), 'true');
      const nav = await page.locator('.navigation-pane').boundingBox();
      const chat = await page.locator('.chat-pane').boundingBox();
      const compose = await input.boundingBox();
      assert.ok(nav.x + nav.width <= chat.x && compose.x >= chat.x && compose.y + compose.height <= viewport.height);
      assert.equal(await row.evaluate(el => el.closest('.catalog-row').getBoundingClientRect().height), 32, '桌面单行目录与虚拟行高一致');
      assert.equal((await row.boundingBox()).height, 30);
      await row.hover();
      assert.equal(await row.locator('time, .browser-thread-copy small > span').count(), 0);
      assert.equal(await page.locator('.navigation-pane .catalog-manage').count(), 0);
      assert.equal(await page.locator('.project-heading').count(), 0, '统一列表不再渲染项目预览树');
      const projectFilter = page.locator('.project-filter');
      await projectFilter.focus();
      await page.keyboard.down('Enter');
      const projectDialog = page.getByRole('dialog', { name: '选择项目', exact: true });
      await projectDialog.getByText(project.label, { exact: true }).waitFor();
      await projectDialog.locator('.native-sheet-handle:focus').waitFor();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(await projectFilter.getAttribute('aria-expanded'), 'true', '按住 Enter 打开筛选不会触发刚聚焦的关闭抓手');
      await page.keyboard.press('Escape');
      await projectDialog.waitFor({ state: 'hidden' });
      await page.locator('.project-filter:focus').waitFor();

      await page.keyboard.press('Enter');
      await projectDialog.getByRole('searchbox', { name: '查找项目' }).fill(project.label);
      await projectDialog.getByRole('button', { name: project.label }).focus();
      await page.keyboard.down('Enter');
      await projectDialog.waitFor({ state: 'hidden' });
      await page.locator('.project-filter:focus').waitFor();
      await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
      assert.equal(await projectFilter.innerText(), project.label, '选择后显示所选项目');
      assert.equal(await projectFilter.getAttribute('aria-expanded'), 'false', '选完项目继续按住 Enter 不会重开筛选');
      await page.keyboard.press('Enter');
      await projectDialog.getByRole('button', { name: '全部项目', exact: true }).click();
      await projectDialog.waitFor({ state: 'hidden' });
      await input.fill('收起侧栏后保留的草稿');
      await collapseSidebar.click();
      assert.equal(await page.locator('.navigation-pane').isVisible(), false);
      assert.equal(await input.innerText(), '收起侧栏后保留的草稿');
      const expandedChat = await page.locator('.chat-pane').boundingBox();
      assert.ok(expandedChat.width > chat.width, '收起列表后聊天区使用释放的空间');
      const expandSidebar = page.getByRole('button', { name: '展开对话列表', exact: true });
      assert.ok(await expandSidebar.evaluate(el => el === document.activeElement));
      await expandSidebar.click();
      assert.equal(await page.locator('.navigation-pane').isVisible(), true);
      assert.ok(await collapseSidebar.evaluate(el => el === document.activeElement));
      for (const [target, visible] of [[expandSidebar, false], [collapseSidebar, true]]) {
        await page.keyboard.down('Enter');
        await target.waitFor();
        assert.ok(await target.evaluate(el => el === document.activeElement));
        await page.keyboard.down('Enter');
        await page.keyboard.up('Enter');
        assert.equal(await page.locator('.navigation-pane').isVisible(), visible, '按住 Enter 不反向切换对话列表');
        assert.ok(await target.evaluate(el => el === document.activeElement));
        assert.equal(await input.innerText(), '收起侧栏后保留的草稿');
      }
      if (native) {
        assert.equal(await page.getByRole('button', { name: '打开设置', exact: true }).getAttribute('aria-haspopup'), null);
        await page.getByRole('button', { name: '切换电脑', exact: true }).waitFor();
      } else {
        const address = page.url();
        await input.focus();
        for (const width of [999, 1000, 1179, 1180, viewport.width]) {
          await page.setViewportSize({ width, height: viewport.height });
          // 侧栏和右侧面板分别监听 1000px 和 1180px，两处都要等到本次布局生效。
          await page.getByRole('button', { name: width >= 1180 ? '收起对话面板' : '对话更多操作', exact: true }).waitFor();
          await page.waitForFunction(w => {
            const shell = document.querySelector('.app-shell');
            const pane = shell.querySelector('.chat-pane').getBoundingClientRect();
            return shell.classList.contains('desktop-workspace') === (w >= 1000)
              && !document.documentElement.hasAttribute('data-desktop-client')
              && pane.left >= -1 && pane.right <= innerWidth + 1 && pane.width > 0;
          }, width);
          assert.equal(page.url(), address);
          assert.equal(await input.innerText(), '收起侧栏后保留的草稿');
          assert.ok(await input.evaluate(el => document.activeElement === el));
          assert.equal(await page.getByRole('button', { name: '收起对话面板', exact: true }).count(), width >= 1180 ? 1 : 0);
        }
        const settings = page.getByRole('dialog');
        const closeSettings = settings.getByRole('button', { name: '关闭设置', exact: true });
        for (const name of ['打开设置', '当前电脑连接设置']) {
          const trigger = page.getByRole('button', { name, exact: true });
          if (name === '打开设置') await trigger.press('Space');
          else await trigger.click();
          await closeSettings.waitFor();
          await closeSettings.focus();
          await page.keyboard.down('Enter');
          await settings.waitFor({ state: 'hidden' });
          assert.ok(await trigger.evaluate(button => button === document.activeElement), '退出设置后回焦到' + name);
          await page.keyboard.down('Enter');
          await page.keyboard.up('Enter');
          assert.equal(await page.locator('dialog[open]').count(), 0, '按住 Enter 关闭后不从' + name + '重开');
        }
        await page.keyboard.press('Enter');
        await settings.getByRole('heading', { name: '设置', exact: true }).waitFor();
        const appearance = settings.getByRole('combobox', { name: '外观', exact: true });
        await appearance.selectOption(colorScheme === 'dark' ? 'light' : 'dark');
        assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme === 'dark' ? 'light' : 'dark');
        await page.screenshot({ path: path.join(output, 'desktop-settings-' + viewport.width + '.png') });
        await appearance.selectOption('dopamine');
        assert.equal(await page.locator('html').getAttribute('data-theme'), 'dopamine');
        assert.equal(await page.locator('meta[name="color-scheme"]').getAttribute('content'), 'light');
        await appearance.selectOption('system');
        assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
        await closeSettings.click();
        await settings.waitFor({ state: 'hidden' });
        assert.equal(await input.innerText(), '收起侧栏后保留的草稿');
      }
      const body = await page.locator('.conversation').boundingBox();
      const composerBox = await page.locator('form.composer').boundingBox();
      const gutter = await page.locator('.conversation').evaluate(element => parseFloat(getComputedStyle(element).paddingLeft));
      assert.ok(Math.abs(body.x + gutter - composerBox.x) <= 2, '聊天正文和输入框左边缘对齐');
      assert.ok(composerBox.y + composerBox.height <= viewport.height, '输入框整体留在窗口内');
      await input.fill('桌面键盘发送回归');
      const writes = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/messages'));
      await input.press('Enter');
      const request = await writes;
      assert.match(request.url(), new RegExp('/threads/' + source.id + '/messages$'));
      assert.equal(request.postDataJSON().prompt, '桌面键盘发送回归');
      await page.waitForFunction(() => document.querySelector('[aria-label="消息内容"]').textContent === '');
      await searchChat.click();
      await page.getByRole('searchbox').waitFor();
      assert.equal(await input.isVisible(), true);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Codex Token 用量', exact: true }).click();
      await page.locator('.usage-pane').waitFor({ state: 'visible' });
      await page.locator('.usage-pane').getByText('合成用量暂不可用，请重试。', { exact: true }).waitFor();
      await page.locator('.usage-pane').getByRole('button', { name: /返回/ }).first().click();
      await input.waitFor({ state: 'visible' });
      const returnedChat = await page.locator('.chat-pane').boundingBox();
      assert.ok(returnedChat.x >= nav.width && returnedChat.x + returnedChat.width <= viewport.width + 1, '从用量页返回后双栏仍完整可见');
      await page.screenshot({ path: path.join(output, 'desktop-chat-' + viewport.width + '.png') });
      scenario.desktopHistory = true;
      await page.reload();
      await input.waitFor();
      await page.locator('.project-filter').click();
      await page.getByRole('dialog', { name: '选择项目', exact: true }).getByRole('button').filter({ hasText: '较早项目' }).click();
      const olderProject = page.locator('.navigation-pane .browser-list');
      await olderProject.getByText('较早项目聊天 5', { exact: true }).waitFor();
      assert.equal(await olderProject.locator('.browser-thread').count(), 6, '项目范围显示全部六条聊天，不截为五条预览');
      assert.equal(await input.innerText(), '', '筛选侧栏不改变已打开聊天的草稿');
      assert.ok(calls.some(call => call.scenario === scenario.name && call.viewport === viewport.width && call.path === '/api/thread-catalog' && call.query === '?projectId=older-project'), '筛选读取选中项目的真实目录');
    } catch (error) {
      result.status = 'failed';
      result.error = error.stack || String(error);
      console.error(result.error);
    } finally {
      results.push(result);
      await context.close();
    }
  }
  for (const [viewport, colorScheme] of [[{ width: 402, height: 874 }, 'light'], [{ width: 874, height: 402 }, 'dark']]) {
    scenario = { name: 'mobile-execution-details', width: viewport.width, desktopChat: true };
    const context = await browser.newContext({ viewport, colorScheme, serviceWorkers: 'block', isMobile: true, hasTouch: true, reducedMotion: 'no-preference', permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    page.on('pageerror', error => pageErrors.push({ scenario: scenario.name, width: viewport.width, message: error.message }));
    const result = { scenario: scenario.name, ids: ['UI-018', 'UI-019', 'UI-020', 'UI-021'], viewport, status: 'passed' };
    try {
      await page.goto(origin + '/?thread=' + source.id);
      await page.getByRole('textbox', { name: '消息内容' }).waitFor();
      const finished = page.locator('.turn').first();
      await finished.getByText('用时 1 分钟 22 秒', { exact: true }).waitFor();
      const files = finished.getByRole('region', { name: '本轮文件改动' });
      assert.equal(await files.locator('.file-summary-entry').count(), 3);
      await files.locator('.file-summary-entry > summary').first().click();
      await files.locator('.diff-added').waitFor();
      assert.equal(await files.locator('.diff-added').getAttribute('data-line'), '1');
      assert.equal(await files.locator('.diff-removed').getAttribute('data-line'), '1');
      assert.equal(await files.locator('.diff-output code').textContent(), '@@ -1 +1 @@\n-old\n+new');
      await files.getByRole('button', { name: '复制文件改动', exact: true }).click();
      const copiedDiff = await page.evaluate(() => navigator.clipboard.readText());
      assert.deepEqual(copiedDiff.split(/\r?\n/), ['@@ -1 +1 @@', '-old', '+new']);
      await page.screenshot({ path: path.join(output, 'mobile-diff-' + viewport.width + '.png') });
      await files.locator('.file-summary-entry > summary').first().click();
      const turn = { id: 'mobile-running', status: 'inProgress', items: [
        { id: 'mobile-progress', type: 'agentMessage', phase: 'commentary', text: '核对手机端执行区。' },
        ...Array.from({ length: 3 }, (_, index) => [
          { id: 'mobile-done-' + index, type: 'commandExecution', command: 'node fixture-' + index, status: 'completed' },
          { id: 'mobile-blank-' + index, type: 'agentMessage', phase: 'commentary', text: index === 1 ? ' \n ' : '' },
        ]).flat(),
        { ...scenario.desktopSnapshot.turns[0].items.find(item => item.type === 'fileChange'), id: 'mobile-files' },
        { id: 'mobile-command', type: 'commandExecution', command: 'npm run build', status: 'inProgress' },
      ] };
      const publish = (connection = 'live') => scenario.desktopStream.write('event: snapshot\ndata: ' + JSON.stringify({ ...scenario.desktopSnapshot, connection, turns: [...scenario.desktopSnapshot.turns, turn] }) + '\n\n');
      publish();
      const active = page.locator('.turn').last();
      const current = active.locator('.tool-title.execution-sheen');
      await current.waitFor();
      assert.equal(await active.locator('[id^="md-mobile-blank-"]').count(), 0, '空进度不挂载 Markdown 或撑高布局');
      const completedSummary = active.getByRole('button', { name: /运行了 3 个命令/ });
      await completedSummary.waitFor();
      assert.equal(await completedSummary.getAttribute('aria-expanded'), 'false');
      const processHeight = await active.evaluate(element => element.getBoundingClientRect().height);
      assert.ok(processHeight < 220, '进度、完成摘要与当前命令应紧凑呈现，实际高度 ' + processHeight);
      assert.match(await current.innerText(), /npm run build/);
      assert.equal(await active.locator('.activity-running > .activity-toggle').count(), 0);
      assert.equal(await current.evaluate(element => getComputedStyle(element).animationName), 'execution-sheen');
      const compact = page.locator('.composer-support .file-summary-compact');
      assert.equal(await compact.count(), 0, '手机端不显示文件改动胶囊');
      assert.equal(await page.locator('.file-summary-popover').count(), 0, '手机端不挂载文件浮层');
      await page.screenshot({ path: path.join(output, 'mobile-running-' + viewport.width + '.png') });
      publish('history');
      await active.getByText('等待同步', { exact: true }).waitFor();
      assert.equal(await active.locator('.execution-sheen').count(), 0);
      publish();
      await current.waitFor();
      turn.items.at(-1).status = 'completed'; publish();
      await active.getByText('处理中', { exact: true }).waitFor();
      assert.equal(await active.locator('.activity-running > .activity-toggle').count(), 0);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await active.locator('.working-indicator > span').evaluate(element => getComputedStyle(element).animationName), 'none');
      turn.status = 'completed'; turn.durationMs = 2400; publish();
      await compact.waitFor({ state: 'detached' });
      await page.getByRole('dialog', { name: '本轮文件改动列表' }).waitFor({ state: 'detached' });
      await active.getByText('用时 2 秒', { exact: true }).waitFor();
      await active.locator('.working-indicator').waitFor({ state: 'detached' });
      assert.equal(await active.locator('.execution-sheen').count(), 0);
      assert.equal(await active.locator('.file-summary-entry').count(), 3);
      await active.scrollIntoViewIfNeeded();
      assert.equal(await page.locator('.chat-pane').evaluate(element => element.scrollWidth > element.clientWidth + 1), false);
      await page.screenshot({ path: path.join(output, 'mobile-details-' + viewport.width + '.png') });
    } catch (error) {
      result.status = 'failed'; result.error = error.stack || String(error); console.error(result.error);
    } finally { results.push(result); await context.close(); }
  }
  for (const viewport of viewports) {
    const pendingCreations = ['unknown', 'dispatching', 'missing'].flatMap(phase =>
      (viewport.width >= 900 ? [false, true] : [false]).map(desktopLayout => ({
        name: 'creation-revoked-' + phase + (desktopLayout ? '-desktop' : ''), ids: ['SEND-002', 'OPS-004', 'OPS-005', 'OPS-006'],
        local: true, restoreCreation: true, pendingCreation: true, create: true, desktopLayout, hasTouch: viewport.width < 900,
        terminal: phase === 'missing' ? undefined : phase,
      })));
    const pendingBatchCreations = (viewport.width >= 900 ? [false, true] : [false]).map(desktopLayout => ({
      name: 'creation-revoked-batch' + (desktopLayout ? '-desktop' : ''),
      ids: ['SEND-002', 'OPS-004', 'OPS-005', 'OPS-006'],
      restoreCreation: true, pendingCreation: true, create: true, desktopLayout, hasTouch: viewport.width < 900,
      terminal: 'unknown',
      pendingBatch: { entries: [
        { id: batchOperationIds.unknown, kind: 'create', target: 'new:' + project.projectId, phase: 'unknown' },
        { id: batchOperationIds.dispatching, kind: 'message', target: source.id, phase: 'dispatching' },
        { id: batchOperationIds.missing, kind: 'message', target: batchTarget.id, phase: 'missing' },
      ] },
    }));
    for (const item of [...cases,
      ...pendingCreations,
      ...pendingBatchCreations,
      { name: 'project-picker-keyboard', ids: ['SEND-001', 'UI-005'], projectPicker: true },
      { name: 'create-image-model-retry', ids: ['SEND-001', 'SEND-002', 'SEND-004', 'SEND-009', 'CONTROL-004'], creation: true },
      { name: 'upgrade-progress-keeps-draft', ids: ['UPDATE-002', 'UPDATE-003', 'UPDATE-006'], upgrade: true },
      { name: 'upgrade-timeout-reopen-before-idle', ids: ['UPDATE-006'], upgradeTimeout: 'before-idle' },
      { name: 'upgrade-timeout-reopen-after-idle', ids: ['UPDATE-006'], upgradeTimeout: 'after-idle' },
      { name: 'upgrade-timeout-late-progress', ids: ['UPDATE-006'], upgradeTimeout: 'late-progress' },
      { name: 'recovered-creation-in-chat', ids: ['OPS-002', 'SEND-002'], restoreCreation: true, terminal: 'accepted', local: true },
      { name: 'native-hooks-read-only', ids: ['CONTROL-008'], hooks: true },
      { name: 'history-hooks-read-only', ids: ['CONTROL-008', 'UI-048'], hooks: true, historyOnly: true },
      { name: 'native-hooks-open-desktop', ids: ['CONTROL-007', 'CONTROL-008'], hooks: true, desktopNavigation: true },
      { name: 'native-hooks-late-config', ids: ['CONTROL-007', 'CONTROL-008'], hooks: true, desktopNavigation: true,
        lateHooks: Promise.withResolvers(), firstHookCommand: longHookCommand, moveFocus: viewport.width === 402 },
      ...(viewport.width >= 1180 ? [false, true] : [false]).map(desktopLayout => ({
        name: desktopLayout ? 'desktop-hooks-retry-separately' : 'native-hooks-retry-separately',
        ids: ['CONTROL-007', 'CONTROL-008'], hooks: true, desktopNavigation: true, desktopLayout,
        hasTouch: viewport.width < 900, hookFailures: new Set(['/api/threads/' + source.id + '/hooks', '/api/threads/' + source.id + '/open']),
      })),
      { name: 'created-first-turn-failed-explicit-model', ids: ['SEND-002', 'SEND-007', 'SEND-009', 'SEND-010', 'CONTROL-002'], failedCreation: true },
      { name: 'web-upgrade-keeps-unknown-and-readonly-question', ids: ['UPDATE-007', 'UPDATE-009', 'OPS-004', 'INTERACT-005'], webUpgrade: true, local: true, terminal: 'unknown', question: 'async-message', readonlyQuestion: true },
      { name: 'context-references-existing-chat', ids: ['CONTROL-009', 'CONTROL-010', 'SEND-003', 'SEND-004', 'SEND-009'], references: true, contextFailure: true },
      { name: 'context-references-new-chat', ids: ['CONTROL-009', 'CONTROL-010', 'SEND-002', 'SEND-004', 'SEND-009'], references: true, referenceCreation: true },
      { name: 'conversation-find-return', ids: [], conversationFind: true, hasTouch: viewport.width < 900 },
      { name: 'workbench-conflict', ids: [], workbench: true, desktopChat: true, hasTouch: viewport.width < 900 },
      { name: 'workbench-takeover', ids: [], workbench: true, takeover: true, desktopChat: true,
        desktopLayout: viewport.width >= 1000, hasTouch: viewport.width < 900 },
      ...(viewport.width >= 1180 ? [false, true].map(webkit => ({
        name: webkit ? 'webkit-desktop-workbench-conflict' : 'desktop-workbench-conflict',
        ids: [], workbench: true, desktopChat: true, desktopLayout: true, hasTouch: false, webkit,
      })) : []),
      ...(viewport.width >= 900 ? [{ name: 'desktop-conversation-rail', ids: [], conversationFind: true, desktopLayout: true, hasTouch: false }] : []),
      { name: 'history-back-to-filtered-list', ids: ['RELAY-008'], historyReturn: true },
      { name: viewport.width < 900 ? 'foreground-draft-tap' : 'foreground-draft-enter',
        ids: ['SEND-003'], draftCheckpoint: 'draft:1', hasTouch: viewport.width < 900 },
      { name: 'connection-recovery-preserves-unknown', ids: ['READ-003', 'READ-006', 'OPS-004'], connectionRecovery: true, historyReturn: true, local: true, terminal: 'unknown' },
      { name: 'composer-menu-over-markdown', ids: ['UI-005'], composerMenu: true },
      ...(viewport.width >= 900 ? [{ name: 'composer-menu-pc-focus', ids: ['UI-005'], composerMenu: true, hasTouch: false }] : []),
      { name: 'sticky-code-webkit', ids: ['UI-008'], stickyCode: true },
      { name: 'current-model-in-settings', ids: ['SEND-009', 'UI-006'], currentModel: true },
      { name: 'official-model-without-routing', ids: ['CONTROL-033'], officialModel: true },
    ]) {
      // 单栏的返回、底部面板和短窗操作走窄浏览器，侧栏和右侧面板走原宽度。两种都使用普通网址。
      const size = viewport.width >= 1000 && !item.desktopLayout && !item.projectPicker && !item.draftCheckpoint
        ? { width: 960, height: viewport.height } : viewport;
      scenario = { ...item, width: size.width, rejectCreation: !item.failedCreation && !item.referenceCreation, createdInputs: [], closedOperationIds: [] };
      const { context, page } = await pageFor(size, item.stickyCode || item.webkit ? webkitBrowser : browser);
      const result = { scenario: item.name, ids: [...item.ids, 'UI-001'], viewport: size, status: 'passed' };
      try {
        if (item.draftCheckpoint) await verifyForegroundDraft(page);
        else if (item.connectionRecovery) await verifyConnectionRecovery(page);
        else if (item.conversationFind) await verifyConversationFind(page);
        else if (item.takeover) await verifyTakeover(page);
        else if (item.workbench) await verifyWorkbench(page);
        else if (item.historyReturn) await verifyHistoryReturn(page);
        else if (item.composerMenu) await verifyComposerMenu(page);
        else if (item.stickyCode) await verifyStickyCode(page);
        else if (item.currentModel) await verifyCurrentModel(page);
        else if (item.officialModel) await verifyOfficialModel(page);
        else if (item.webUpgrade) await verifyWebUpgrade(page);
        else if (item.references) await verifyContextReferences(page);
        else if (item.projectPicker) await verifyProjectPickerFocus(page);
        else if (item.creation) await verifyCreation(page);
        else if (item.upgradeTimeout) await verifyUpgradeTimeout(page, result);
        else if (item.upgrade) await verifyUpgrade(page);
        else if (item.pendingBatch) await verifyRevokedCreationBatch(page);
        else if (item.pendingCreation) await verifyRevokedCreation(page);
        else if (item.restoreCreation) await verifyRecoveredCreation(page);
        else if (item.hooks) await verifyHooks(page);
        else if (item.failedCreation) await verifyFailedFirstTurn(page);
        else if (item.messageHandoff) await verifyMessageHandoff(page);
        else await verifySubmission(page);
      } catch (error) {
        result.status = 'failed';
        result.error = error.stack || String(error);
        console.error(`${item.name} ${size.width}: ${result.error}`);
      } finally {
        await page.screenshot({ path: path.join(output, `${item.name}-${size.width}.png`) });
        results.push(result);
        await context.close();
      }
      console.log(`${result.status}: ${item.name} ${size.width}x${viewport.height}`);
    }
  }
} finally {
  const report = { environment: 'Docker Chromium and WebKit; synthetic localhost HTTP/SSE only', results, pageErrors, calls };
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  await webkitBrowser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
await import('./chat-list.mjs');
await import('./desktop-update.mjs');
await import('./usage-streaming.mjs');
await import('./service-worker-update.mjs');
await import('./reply-layout.mjs');
await import('./managed-controls.mjs');
await import('./relay-removal.mjs');
await import('./account-login.mjs');
assert.deepEqual(pageErrors, [], '页面执行不能产生未处理异常');
assert.equal(results.filter(result => result.status === 'failed').length, 0, '浏览器回归存在失败，查看 report.json 与截图');
console.log(`Docker browser regression: ${results.length} passed; artifacts: ${output}`);
