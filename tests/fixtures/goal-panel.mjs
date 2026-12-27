import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import * as goals from '../../apps/mobile/src/features/goals/goals.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/goals/GoalPanel.vue', import.meta.url), 'utf8');
const { descriptor } = parse(source);
const id = 'goal-panel-test';
const script = compileScript(descriptor, { id });
const template = compileTemplate({
  id, filename: 'GoalPanel.vue', source: descriptor.template.content, compilerOptions: { bindingMetadata: script.bindings },
});
const compiled = ts.transpileModule(script.content + '\n' + template.code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
export const goal = (status = 'active', changes = {}) => ({ threadId: 'chat', objective: '完成手机目标', status, tokenBudget: 5000,
  tokensUsed: 1234, timeUsedSeconds: 65, createdAt: 100, updatedAt: 200, ...changes });
export const settled = async () => { await vue.nextTick(); await setImmediate(); await vue.nextTick(); };

export function goalPanelFixture(t, responder, overrides = {}, listeners = {}) {
  const props = vue.reactive({ open: true, draftKey: 'chat', threadId: 'chat', ...overrides });
  const calls = [], events = [], cleanup = [];
  const module = { exports: {} };
  const observers = new Map();
  new Function('require', 'module', 'exports', 'ResizeObserver', compiled)(name => {
    if (name === '../../components/NativeSheet.vue') return { __esModule: true, default: {} };
    if (name === '@element-plus/icons-vue') return {
      Close: 'close-icon', Refresh: 'refresh-icon', EditPen: 'edit-icon', Loading: 'loading-icon', VideoPause: 'pause-icon', VideoPlay: 'play-icon',
    };
    if (name === 'vue') return { ...vue, useId: () => 'goal-test', onBeforeUnmount: callback => cleanup.push(callback) };
    if (name === './goals') return goals;
    if (name === '../../api') return {
      threadUrl: (id, action) => '/api/threads/' + encodeURIComponent(id) + '/' + action,
      request: async (url, options = {}) => { calls.push({ url, ...options }); return responder(url, options, calls.length); },
    };
    return {};
  }, module, module.exports, class {
    constructor(notify) { this.notify = notify; }
    observe(panel) { this.panel = panel; observers.set(panel, this.notify); }
    disconnect() { observers.delete(this.panel); }
  });
  const scope = vue.effectScope();
  const app = scope.run(() => module.exports.default.setup(props, {
    expose() {},
    emit(name, ...args) {
      events.push([name, ...args]);
      listeners[name]?.(...args);
    },
  }));
  t.after(() => { cleanup.forEach(callback => callback()); scope.stop(); });
  const renderPanel = () => module.exports.render({}, [], props, vue.proxyRefs(app)).children.default()[0];
  return { props, app, calls, events, renderPanel, observers };
}
