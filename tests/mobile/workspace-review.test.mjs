import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { compileScript, parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as presentation from '../../apps/mobile/src/features/conversation/itemPresentation.ts';

const source = readFileSync(new URL('../../apps/mobile/src/features/conversation/WorkspaceReview.vue', import.meta.url), 'utf8');
const script = compileScript(parse(source).descriptor, { id: 'workspace-review', inlineTemplate: true });
const compiled = ts.transpileModule(script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const require = createRequire(import.meta.url);
const component = { exports: {} };
new Function('require', 'module', 'exports', compiled)(
  name => name === './itemPresentation' ? presentation : require(name), component, component.exports,
);

function review(items, status = 'completed', live = true) {
  return renderToString(createSSRApp(component.exports.default, {
    turns: [{ id: 'turn', status, items }], pending: [], live,
  }));
}

const command = { id: 'cmd', type: 'commandExecution', command: 'check' };

test('拒绝、失败和完成保留各自的状态，缺少退出码时不推断结果', async () => {
  const declined = await review([{ ...command, status: 'declined' }]);
  assert.match(declined, /已拒绝/);
  assert.doesNotMatch(declined, /未记录退出码|class="failed"/);
  const failed = await review([{ ...command, status: 'failed' }]);
  assert.match(failed, /class="failed">失败/);
  assert.doesNotMatch(failed, /未记录退出码/);
  assert.match(await review([{ ...command, status: 'completed', exitCode: 0 }]), /已完成 · 退出码 0/);
  assert.match(await review([{ ...command, status: 'completed' }]), /已完成 · 未记录退出码/);
  assert.doesNotMatch(await review([command]), /已完成 ·|失败|已拒绝/);
});

test('明确失败优先于搜索无匹配推断，保留真实退出码', async () => {
  const search = { ...command, command: 'rg example', commandActions: [{ type: 'search' }], exitCode: 1 };
  const noMatch = await review([{ ...search, status: 'completed' }]);
  assert.match(noMatch, /退出码 1/);
  assert.doesNotMatch(noMatch, /class="failed"/);
  assert.match(await review([{ ...search, status: 'failed' }]), /class="failed">失败 · 退出码 1/);
  assert.match(await review([{ ...command, status: 'completed', exitCode: 2 }]), /class="failed">失败 · 退出码 2/);
});

test('命令仍在运行时结合连接和轮次状态显示待同步', async () => {
  const items = [{ ...command, status: 'inProgress' }];
  assert.match(await review(items, 'inProgress'), /运行中/);
  assert.match(await review(items, 'inProgress', false), /待同步/);
  assert.match(await review(items, 'completed'), /待同步/);
});

test('成功编辑后同路径的拒绝删除不覆盖原记录，也不增加删除行数', async () => {
  const path = '/fixture/src/example.ts';
  const edit = { id: 'edit', type: 'fileChange', status: 'completed',
    changes: [{ path, kind: 'update', additions: 4, deletions: 1 }] };
  const remove = { id: 'remove', type: 'fileChange', status: 'declined',
    changes: [{ path, kind: 'delete', additions: 0, deletions: 90 }] };
  const html = await review([edit, remove, { ...command, status: 'declined' },
    { ...command, id: 'verify', status: 'completed', exitCode: 0 }]);
  assert.match(html, /命令与验证 · 2/);
  assert.match(html, /本轮编辑记录 · 1/);
  assert.match(html, /src\/example\.ts/);
  assert.match(html, /lines-added">\+4<\/span>.*lines-removed">−1<\/span>/s);
  assert.doesNotMatch(html, /已删除/);
  assert.deepEqual(presentation.turnFileChanges([edit, remove])[0].items, [edit]);
  assert.match(await review([remove]), /暂无已完成的文件改动/);
});
