import { readFileSync } from 'node:fs';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as vue from 'vue';
import { webCitationText } from '../../apps/mobile/src/features/conversation/itemPresentation.ts';
import { useTextReveal } from '../../apps/mobile/src/features/conversation/useTextReveal.ts';
import { createMarkdownRenderScheduler } from '../../apps/mobile/src/features/conversation/preview/markdownRenderThrottle.ts';

export const previewSource = readFileSync(new URL('../../apps/mobile/src/features/conversation/preview/MarkdownPreview.vue', import.meta.url), 'utf8');

const { descriptor } = parse(previewSource);
const script = compileScript(descriptor, { id: 'markdown-preview' });
const template = compileTemplate({
  id: 'markdown-preview', filename: 'MarkdownPreview.vue', source: descriptor.template.content,
  compilerOptions: { bindingMetadata: script.bindings },
});
const compiled = ts.transpileModule(script.content + '\n' + template.code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const imports = {
  vue, '../useTextReveal': { useTextReveal },
  '../itemPresentation': { webCitationText },
  './markdownRenderThrottle': { createMarkdownRenderScheduler },
};
const loadPreview = new Function('require', 'module', 'exports', compiled);

export function preview(t, modelValue, attributes, loader = { markdownPreview: vue.shallowRef({}) }, onEmit) {
  const previewModule = { exports: {} };
  loadPreview(name => name === './markdownPreview' ? loader : imports[name] || {}, previewModule, previewModule.exports);
  const props = vue.shallowReactive({ modelValue, ...attributes });
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const emitted = [];
  const app = scope.run(() => previewModule.exports.default.setup(props, {
    expose() {},
    emit(name, ...args) {
      emitted.push([name, ...args]);
      onEmit?.(name, ...args);
    },
  }));
  const render = () => previewModule.exports.render({ $attrs: {} }, [], props, vue.proxyRefs(app));
  return { props, renderedValue: app.renderedValue, emitted, scope, render };
}
