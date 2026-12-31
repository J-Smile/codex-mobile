import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { computed, ref } from 'vue';
import { ApiError } from '../../apps/mobile/src/api.ts';
import { readConversationLink } from '../../apps/mobile/src/features/conversation/links.ts';
import { bindRelayDesktop } from '../../apps/mobile/src/transport.ts';

const source = readFileSync(new URL('../../apps/mobile/src/App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
const ast = ts.createSourceFile('App.ts', source, ts.ScriptTarget.Latest, true);
const methods = new Set(['initializeConnection', 'enterApp', 'login', 'takeConnectionKey', 'connectScanned', 'catalogMetadata', 'tryApplyStartupProjectLink', 'chooseFilter']);
const compiled = ts.transpileModule(ast.statements.filter(node => ts.isFunctionDeclaration(node) && methods.has(node.name?.text))
  .map(node => node.getText(ast)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const mainAst = ts.createSourceFile('main.ts', readFileSync(new URL('../../apps/mobile/src/main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const mainCompiled = ts.transpileModule(mainAst.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(mainAst)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  transformers: { before: [context => root => {
    const visit = node => ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      ? ts.factory.updateCallExpression(node, ts.factory.createIdentifier('loadModule'), node.typeArguments, node.arguments)
      : ts.visitEachChild(node, visit, context);
    return ts.visitNode(root, visit);
  }] },
}).outputText;

function bootstrap(url, session, cloud = false, secure = true) {
  const page = Promise.withResolvers(), mounted = Promise.withResolvers();
  const calls = [], imports = [], failures = [];
  const bindings = {
    desktopClient: false,
    readLoginConfig: async () => undefined,
    restoreLoginDestination() {},
    history: { state: {}, replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: { documentElement: { dataset: { theme: 'light' }, toggleAttribute() {}, classList: { toggle() {} } } }, location: new URL(url),
    relayMode: () => cloud, navigator: { serviceWorker: {} },
    readAccount() { calls.push('/relay/account'); return session; },
    request(path) { calls.push(path); return session; },
    loadModule(name) {
      imports.push(name);
      return name === 'vue' ? Promise.resolve({
        ref, onScopeDispose() {}, h: (Page, props) => ({ Page, props }),
        createApp: root => ({ mount: target => mounted.resolve({ ...root.setup()(), target }) }),
      }) : page.promise;
    },
    window: { isSecureContext: secure, addEventListener() {}, dispatchEvent: event => failures.push(event.type) }, Event,
  };
  const initialSession = new Function(...Object.keys(bindings), mainCompiled + '\nreturn initialSession;')(...Object.values(bindings));
  return { initialSession, calls, imports, failures, showPage: () => page.resolve({ default: { name: 'FixturePage' } }), mounted: mounted.promise };
}

function fixture(url = 'https://fixture.invalid/', respond = async () => ({ ok: true }), operations = Promise.resolve()) {
  const location = new URL(url), calls = [], addresses = [], linkErrors = [];
  let refreshes = 0;
  const state = {
    capabilities: ref({}), error: ref(''), operationsReady: ref(false),
    authenticated: ref(false), booting: ref(true), loggingIn: ref(false), loginKey: ref(''),
    loginError: ref(''), loginFailureStatus: ref(null), scanOpen: ref(true), startupProjectLink: ref(),
    selectedId: ref(''), selectedProjectId: ref(''), selectedThread: ref(null), projects: ref([]), navigationOpen: ref(true),
    filterProjectId: ref(''), filterOpen: ref(false),
  };
  const openProjects = [], newChats = [];
  const bindings = {
    loadOperations: async () => { await operations; state.operationsReady.value = true; },
    ...state, location, ApiError, props: {}, readConversationLink, showConversationLinkError: message => linkErrors.push(message),
    listVisible: computed(() => state.navigationOpen.value),
    history: { state: {}, replaceState(_state, _title, next) { addresses.push(next); location.href = new URL(next, location).href; } },
    request(url, init = {}) {
      const call = { url, method: init.method || 'GET', ...(init.body ? { body: JSON.parse(init.body) } : {}) };
      calls.push(call); return respond(call);
    },
    refreshCatalog: async () => { refreshes++; }, threadProjectId: thread => thread.projectId,
    updateAddress() {}, startNewChat: (...args) => newChats.push(args),
    openProject: projectId => { openProjects.push(projectId); state.selectedProjectId.value = projectId; },
  };
  const actions = new Function(...Object.keys(bindings), compiled + '\nreturn { initializeConnection, enterApp, login, takeConnectionKey, connectScanned, catalogMetadata, chooseFilter };')(...Object.values(bindings));
  return { ...state, ...actions, calls, addresses, location, linkErrors, openProjects, newChats, get refreshes() { return refreshes; } };
}

test('云网页并行读取一次账号和页面，不在配对前访问桌面 API', async () => {
  const account = Promise.resolve({ id: 'test', desktops: [] });
  const boot = bootstrap('https://fixture.invalid/', account, true);
  assert.deepEqual(boot.calls, ['/relay/account']);
  await new Promise(setImmediate);
  assert.deepEqual(boot.imports, ['vue', './features/relay/RelayHome.vue']);
  boot.showPage();
  assert.equal((await boot.mounted).props.initialAccount, account);
  assert.deepEqual(bootstrap('http://fixture.invalid/', undefined, true, false).calls, []);
});

test('会话初始化期间地址换成旧账号通知时，从当前目录开始且不读取同编号正文', async t => {
  t.after(bindRelayDesktop('current', 'B', async () => {}));
  const f = fixture('https://fixture.invalid/?desktop=B');
  const session = Promise.withResolvers();
  const entering = f.initializeConnection(session.promise);
  f.location.hash = '#thread=same-id&account=former';
  session.resolve({ capabilities: {} });
  await entering;
  assert.match(f.linkErrors[0], /另一个账号/);
  assert.equal(f.selectedId.value, '');
  assert.equal(f.navigationOpen.value, true);
  assert.equal(f.operationsReady.value, true);
  assert.equal(f.refreshes, 1);
  assert.deepEqual(f.calls, []);
});

test('首次连接复用预取会话，聊天和目录无需等待未决操作', async () => {
  const session = Promise.withResolvers();
  const operations = Promise.withResolvers();
  const boot = bootstrap('https://fixture.invalid/?thread=chat&project=project', session.promise);
  assert.deepEqual(boot.calls, ['/api/session']);
  await new Promise(setImmediate);
  assert.deepEqual(boot.imports, ['vue', './App.vue']);
  boot.showPage();
  const mounted = await boot.mounted;
  assert.equal(mounted.props.initialSession, session.promise);
  assert.equal(mounted.target, '#app');
  const f = fixture('https://fixture.invalid/?thread=chat&project=project', undefined, operations.promise);
  f.operationsReady.value = true;
  const entering = f.initializeConnection(mounted.props.initialSession);
  assert.deepEqual(f.calls, []);
  assert.equal(f.authenticated.value, false);
  session.resolve({ ok: true });
  await Promise.resolve();
  assert.equal(f.authenticated.value, true);
  assert.equal(f.selectedId.value, 'chat');
  assert.equal(f.selectedProjectId.value, 'project');
  assert.equal(f.refreshes, 0, '直达聊天不订阅隐藏列表');
  assert.deepEqual(f.calls, [{ url: '/api/projects', method: 'GET' }], '归属元信息不等待未决操作');
  assert.equal(f.operationsReady.value, false);
  operations.resolve();
  await entering;
  assert.equal(f.operationsReady.value, true);
  assert.equal(f.booting.value, false);
  assert.deepEqual(boot.failures, []);
});

async function startDirectChat() {
  const pending = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?thread=chat', () => pending.promise);
  const entering = f.enterApp(Promise.resolve({ capabilities: { send: true } }));
  await Promise.resolve();
  assert.deepEqual(f.calls, [{ url: '/api/projects', method: 'GET' }]);
  return { f, pending, entering };
}

test('直达聊天返回目录后，启动请求迟到不能覆盖新空目录、能力或当前错误', async () => {
  for (const failed of [false, true]) {
    const { f, pending, entering } = await startDirectChat();
    f.navigationOpen.value = true;
    f.location.search = '';
    const current = { create: true, native: true, modelSelection: true, catalogEvents: true };
    f.catalogMetadata([], current);
    f.error.value = '当前操作失败';
    if (failed) pending.reject(new ApiError('旧项目读取失败', 503));
    else pending.resolve({ projects: [{ projectId: 'old' }], capabilities: { create: false, catalogEvents: false } });
    await entering;
    assert.deepEqual(f.projects.value, []);
    assert.deepEqual(f.capabilities.value, { send: true, ...current });
    assert.equal(f.error.value, '当前操作失败');
  }
});

test('目录事件降级确认后，迟到启动项目不能覆盖可用项目或目录能力', async () => {
  const pending = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?thread=chat', () => pending.promise);
  const entering = f.enterApp(Promise.resolve({ capabilities: {
    send: true, create: true, native: true, modelSelection: true, catalogEvents: true,
  } }));
  await Promise.resolve();
  f.navigationOpen.value = true;
  f.location.search = '';
  const detected = { create: false, native: false, modelSelection: false, catalogEvents: false };
  // 对应 useThreadCatalog 在 scope-error/409 后探测 /api/session 的 metadata(undefined, features)。
  f.catalogMetadata(undefined, detected);
  pending.resolve({ projects: [{ projectId: 'A' }], capabilities: { create: true, native: true, modelSelection: true, catalogEvents: true } });
  await entering;
  assert.deepEqual(f.projects.value, [{ projectId: 'A' }]);
  assert.deepEqual(f.capabilities.value, { send: true, ...detected });
  f.catalogMetadata([{ projectId: 'B' }], { create: true, native: true, modelSelection: true, catalogEvents: false });
  assert.deepEqual(f.projects.value, [{ projectId: 'B' }]);
  assert.deepEqual(f.capabilities.value, { send: true, create: true, native: true, modelSelection: true, catalogEvents: false });
});

test('打开目录但尚未接收项目时，聊天快照和地址变化不影响预取', async () => {
  const { f, pending, entering } = await startDirectChat();
  f.navigationOpen.value = true;
  f.location.search = '';
  f.capabilities.value = { send: false };
  pending.resolve({ projects: [{ projectId: 'first' }], capabilities: { create: true, send: true } });
  await entering;
  assert.deepEqual(f.projects.value, [{ projectId: 'first' }]);
  assert.equal(f.capabilities.value.create, true);
  assert.equal(f.capabilities.value.send, false);
  f.catalogMetadata([{ projectId: 'next' }], { create: false });
  assert.deepEqual(f.projects.value, [{ projectId: 'next' }]);
  assert.equal(f.capabilities.value.create, false);
});

test('项目链接在目录首帧早于操作账本时保留目标，待两者就绪后进入项目', async () => {
  const operations = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?project=P');
  const entering = f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }), operations.promise);
  await Promise.resolve();
  f.catalogMetadata([{ projectId: 'P' }], { catalogEvents: true });
  assert.deepEqual(f.openProjects, []);
  operations.resolve();
  await entering;
  assert.deepEqual(f.openProjects, ['P']);
  assert.equal(f.selectedProjectId.value, 'P');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.newChats, []);
});

test('项目链接在操作账本早于目录首帧时等待项目元数据后进入目标', async () => {
  const operations = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?project=P');
  const entering = f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }), operations.promise);
  await Promise.resolve();
  operations.resolve();
  await entering;
  assert.deepEqual(f.openProjects, []);
  f.catalogMetadata([{ projectId: 'P' }], { catalogEvents: true });
  assert.deepEqual(f.openProjects, ['P']);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.newChats, []);
});

test('用户主动改选项目后，迟到的链接目标不抢回筛选范围', async () => {
  const operations = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?project=P');
  const entering = f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }), operations.promise);
  await Promise.resolve();
  f.chooseFilter('Q');
  f.catalogMetadata([{ projectId: 'P' }, { projectId: 'Q' }], { catalogEvents: true });
  operations.resolve();
  await entering;
  assert.deepEqual(f.openProjects, []);
  assert.equal(f.filterProjectId.value, 'Q');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.newChats, []);
});

test('启动地址改变后取消待处理项目链接，不再进入原项目', async () => {
  const operations = Promise.withResolvers();
  const f = fixture('https://fixture.invalid/?project=P');
  const entering = f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }), operations.promise);
  await Promise.resolve();
  f.location.href = 'https://fixture.invalid/';
  f.catalogMetadata([{ projectId: 'P' }], { catalogEvents: true });
  operations.resolve();
  await entering;
  assert.deepEqual(f.openProjects, []);
  assert.deepEqual(f.newChats, []);
  assert.deepEqual(f.calls, []);
});

test('无效项目链接在目录确认后不伪造筛选，也不触发创建或发送', async () => {
  const f = fixture('https://fixture.invalid/?project=missing');
  await f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }));
  f.catalogMetadata([{ projectId: 'P' }], { catalogEvents: true });
  assert.deepEqual(f.openProjects, []);
  f.catalogMetadata([{ projectId: 'missing' }], { catalogEvents: true });
  assert.deepEqual(f.openProjects, []);
  assert.equal(f.filterProjectId.value, '');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.newChats, []);
});

test('未分配项目链接在操作账本完成后进入未分配范围', async () => {
  const f = fixture('https://fixture.invalid/?project=other');
  await f.enterApp(Promise.resolve({ capabilities: { catalogEvents: true } }));
  assert.deepEqual(f.openProjects, ['other']);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.newChats, []);
});

test('新建项目链接只进入既有选择流程，目录回包不会额外创建或发送', async () => {
  const f = fixture('https://fixture.invalid/?project=P&new=1');
  await f.enterApp(Promise.resolve({ capabilities: { create: true, catalogEvents: true } }));
  assert.deepEqual(f.newChats, [['P', true]]);
  f.catalogMetadata([{ projectId: 'P' }], { create: true, catalogEvents: true });
  assert.deepEqual(f.newChats, [['P', true]]);
  assert.deepEqual(f.openProjects, []);
  assert.deepEqual(f.calls, []);
});

test('启动项目读取失败只提示给仍有效的会话', async () => {
  for (const authenticated of [true, false]) {
    const { f, pending, entering } = await startDirectChat();
    f.authenticated.value = authenticated;
    pending.reject(new ApiError('项目读取失败', 503));
    await entering;
    assert.equal(f.error.value, authenticated ? '项目读取失败' : '');
  }
});

test('预取的 401 和网络失败进入原登录分支，重试发起新会话校验', async () => {
  for (const failure of [new ApiError('尚未配对', 401), new ApiError('电脑连接服务不可用', 0)]) {
    const boot = bootstrap('https://fixture.invalid/', Promise.reject(failure));
    boot.showPage();
    const mounted = await boot.mounted;
    const f = fixture();
    await f.initializeConnection(mounted.props.initialSession);
    assert.equal(f.authenticated.value, false);
    assert.equal(f.booting.value, false);
    assert.equal(f.refreshes, 0);
    assert.equal(f.loginError.value, failure.status === 401 ? '' : failure.message);
    assert.equal(f.loginFailureStatus.value, failure.status === 401 ? null : 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(boot.failures, []);
    await f.initializeConnection();
    assert.deepEqual(f.calls, [{ url: '/api/session', method: 'GET' }]);
    assert.equal(f.authenticated.value, true);
    assert.equal(f.loginError.value, '');
    assert.equal(f.loginFailureStatus.value, null);
    assert.equal(f.refreshes, 1);
  }
});

test('带连接密钥的启动不预取旧会话，登录成功后使用新会话校验', async () => {
  const key = 'fixture-key-'.padEnd(32, 'x');
  const url = 'https://fixture.invalid/?thread=chat#key=' + key;
  const boot = bootstrap(url, Promise.resolve({ stale: true }));
  assert.deepEqual(boot.calls, []);
  assert.equal(boot.initialSession, undefined);
  boot.showPage();
  const mounted = await boot.mounted;
  const login = Promise.withResolvers();
  const f = fixture(url, call => call.url === '/api/login' ? login.promise : Promise.resolve({ ok: true }));
  assert.equal(f.takeConnectionKey(), true);
  assert.equal(f.location.hash, '');
  const entering = f.initializeConnection(mounted.props.initialSession);
  assert.deepEqual(f.calls, [{ url: '/api/login', method: 'POST', body: { accessKey: key } }]);
  assert.equal(f.authenticated.value, false);
  login.resolve({ ok: true });
  await entering;
  assert.deepEqual(f.calls[1], { url: '/api/session', method: 'GET' });
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].url, '/api/projects');
  assert.equal(f.authenticated.value, true);
  assert.equal(f.selectedId.value, 'chat');
  assert.equal(f.loginKey.value, '');
});

test('首次预取失败后，手动登录和扫码都重新校验登录后的会话', async () => {
  for (const method of ['login', 'scan']) {
    const f = fixture();
    await f.initializeConnection(Promise.reject(new ApiError('尚未配对', 401)));
    const key = 'fixture-key-'.padEnd(32, 'x');
    if (method === 'login') { f.loginKey.value = key; await f.login(); }
    else await f.connectScanned(key);
    assert.deepEqual(f.calls, [
      { url: '/api/login', method: 'POST', body: { accessKey: key } },
      { url: '/api/session', method: 'GET' },
    ]);
    assert.equal(f.authenticated.value, true);
    assert.equal(f.refreshes, 1);
    if (method === 'scan') {
      assert.equal(f.selectedId.value, '');
      assert.equal(f.scanOpen.value, false);
      assert.equal(f.location.hash, '');
    }
  }
});
