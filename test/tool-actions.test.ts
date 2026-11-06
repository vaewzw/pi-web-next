import assert from 'node:assert/strict';
import test from 'node:test';
import { toolAction, toolPreviewDetail } from '../web/tool-chain.js';
import type { JsonObject, ToolExecution } from '../shared/session-state.js';
const call = (name: string, args: JsonObject = {}) => ({ name, arguments: args });

test('known native and functions tools describe requests, not successful outcomes', () => {
  for (const name of ['read', 'functions.read']) assert.equal(toolAction(call(name, { path: 'file.ts' })), '读取');
  assert.equal(toolAction(call('write', { path: 'file.ts', content: 'text' })), '写入');
  assert.equal(toolAction(call('functions.edit', { path: 'file.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] })), '修改 2 处');
  assert.equal(toolAction(call('edit', { path: 'file.ts', oldText: 'a', newText: 'b' })), '修改');
  assert.equal(toolAction(call('bash', { command: 'npm test' })), '运行');
  assert.equal(toolPreviewDetail(call('read', { path: 'web/file.ts' })).text, 'web/file.ts');
});

test('parallel wrappers describe only supplied known child shapes without inventing executions', () => {
  const children = [1, 2, 3, 4].map(index => ({ recipient_name: 'functions.read', parameters: { path: `file-${index}.ts` } }));
  assert.deepEqual(toolPreviewDetail(call('multi_tool_use.parallel', { tool_uses: children })), { text: '并行读取 4 个文件', isPath: false, action: '' });
  children[1].recipient_name = 'functions.bash';
  assert.equal(toolAction(call('multi_tool_use.parallel', { tool_uses: children })), '并行调用 4 个工具');
  assert.equal(toolAction(call('multi_tool_use.parallel', { tool_uses: [{ recipient_name: 'functions.read' }] })), '并行调用 1 个工具');
  assert.equal(toolAction(call('multi_tool_use.parallel', { tool_uses: [null, false, {}] })), '并行调用 3 个工具');
  for (const tool_uses of [undefined, [], 'bad', {}]) assert.equal(toolPreviewDetail(call('multi_tool_use.parallel', { tool_uses })).text, '查看参数与结果');
});

test('custom names and ambiguous schemas fall back; execution arguments take precedence', () => {
  for (const name of ['company.read', 'malicious.functions.read', 'parallel', 'search']) assert.equal(toolAction(call(name, { path: 'a.ts' })), '');
  assert.equal(toolAction(call('read', { path: 123 })), '');
  assert.equal(toolAction(call('edit', { path: 'a.ts', edits: 'bad' })), '修改');
  const execution: ToolExecution = { toolCallId: 'a', toolName: 'bash', status: 'error', args: { command: 'false' }, result: null };
  assert.deepEqual(toolPreviewDetail(call('bash', { command: 'true' }), execution), { text: 'false', isPath: false, action: '运行' });
  assert.deepEqual(toolPreviewDetail(call('read'), undefined, '{"path":'), { text: '接收参数…', isPath: false, action: '' });
});
