import assert from 'node:assert/strict';
import test from 'node:test';
import { processItems, toolBrief, toolChainSummary, toolPreview, toolPreviewDetail, splitToolPath } from '../web/tool-chain.js';
import { replyTimeline } from '../web/reply-timeline.js';
import type { JsonObject, SessionMessage, ToolExecution } from '../shared/session-state.js';

const call = (id: string, name = 'read', args: JsonObject = {}) => ({ type: 'toolCall', id, name, arguments: args });
const entry = (key: string, content: JsonObject[]): SessionMessage => ({ key, message: { role: 'assistant', content }, status: 'complete', partialArguments: {}, completedBlocks: {} });
const blocks = (content: JsonObject[]) => replyTimeline([entry('a', content)])[0].blocks;
const execution = (id: string, status: ToolExecution['status']): ToolExecution => ({ toolCallId: id, toolName: 'read', args: {}, result: null, status });

test('only consecutive tool calls merge, including across model messages', () => {
  const timeline = replyTimeline([
    entry('a', [{ type: 'thinking', thinking: 'first' }, call('one'), call('two')]),
    entry('b', [call('three'), { type: 'thinking', thinking: 'next' }, call('four'), { type: 'custom' }, call('five'), { type: 'text', text: 'progress' }, call('six')]),
  ]);
  assert.deepEqual(processItems(timeline[0].blocks).map(item => [item.kind, item.blocks.map(block => block.key)]), [
    ['block', ['a:0']], ['tools', ['a:1', 'a:2', 'b:0']], ['block', ['b:1']], ['tools', ['b:2']], ['block', ['b:3']], ['tools', ['b:4']],
  ]);
  assert.deepEqual(processItems(timeline[2].blocks).map(item => item.blocks.map(block => block.key)), [['b:6']]);
});

test('streaming ids and appended calls do not change a chain key', () => {
  const before = processItems(blocks([call('')]));
  const after = processItems(blocks([call('resolved'), call('next')]));
  assert.equal(before[0].key, after[0].key);
  assert.equal(after.length, 1);
  assert.equal(after[0].blocks.length, 2);
});

test('summary counts names and prioritizes the executing call, not the last queued one', () => {
  const current = blocks([call('done'), call('running', 'bash', { command: 'npm test' }), call('waiting', 'read', { path: 'queued.md' })]);
  const summary = toolChainSummary(current, { done: execution('done', 'complete'), running: { ...execution('running', 'running'), toolName: 'bash', args: { command: 'npm test' } } });
  assert.deepEqual(summary.names, [{ name: 'read', count: 2 }, { name: 'bash', count: 1 }]);
  assert.equal(summary.complete, 1);
  assert.equal(summary.running, 1);
  assert.equal(summary.pending, 1);
  assert.equal(summary.preview, 'npm test');
});

test('failure counts remain visible alongside running calls and after completion', () => {
  const current = blocks([call('failed', 'read'), call('running', 'bash')]);
  const tools = { failed: execution('failed', 'error'), running: execution('running', 'running') };
  assert.equal(toolChainSummary(current, tools).errors, 1);
  tools.running = execution('running', 'complete');
  const result = toolChainSummary(current, tools);
  assert.equal(result.errors, 1);
  assert.equal(result.running, 0);
  assert.equal(result.complete, 1);
  assert.equal(result.pending, 0);
});

test('same-tool runs use action labels and show only two completed file previews', () => {
  const current = blocks(Array.from({ length: 8 }, (_, index) => call(String(index), 'read', { path: `/project/file-${index}.ts` })));
  const tools = Object.fromEntries(current.map(item => [String(item.block.id), { ...execution(String(item.block.id), 'complete'), args: item.block.arguments }]));
  const summary = toolChainSummary(current, tools);
  assert.equal(summary.label, '读取文件');
  assert.deepEqual(summary.filePreview, { paths: ['/project/file-0.ts', '/project/file-1.ts'], more: 6 });
  tools['7'] = { ...tools['7'], status: 'running' };
  assert.equal(toolChainSummary(current, tools).filePreview, undefined);
  assert.equal(toolChainSummary(current, tools).preview, '/project/file-7.ts');
  tools['7'] = { ...tools['7'], status: 'error' };
  assert.equal(toolChainSummary(current, tools).filePreview, undefined);
  assert.equal(toolChainSummary(current, tools).errors, 1);
  assert.equal(toolChainSummary(blocks([call('one', 'functions.edit')]), {}).label, '修改文件');
  assert.equal(toolChainSummary(blocks([call('one', 'custom-tool')]), {}).label, 'custom-tool');
  assert.equal(toolChainSummary(blocks([call('one', 'multi_tool_use.parallel')]), {}).label, '并行调用');
  assert.equal(toolChainSummary(blocks([call('one', 'read'), call('two', 'bash')]), {}).label, '工具');
});

test('unknown or partial arguments and unusual tool names are safe', () => {
  assert.equal(toolPreview(call('partial'), undefined, '{"path":'), '接收参数…');
  assert.equal(toolPreview({ arguments: null }), '查看参数与结果');
  assert.equal(toolPreview(call('query', 'search', { query: 'configuration' })), 'configuration');
  const summary = toolChainSummary(blocks([call('one', '__proto__'), call('two', '__proto__')]), {});
  assert.deepEqual(summary.names, [{ name: '__proto__', count: 2 }]);
  assert.equal(summary.pending, 2);
  assert.equal(toolChainSummary([], {}).preview, '');
});

test('path presentation preserves the original POSIX/Windows path and directory tail', () => {
  for (const [path, prefix, filename] of [
    ['/root/project/web/Conversation.tsx', '/root/project/web/', 'Conversation.tsx'],
    ['web/components/', 'web/', 'components/'],
    ['C:\\project\\web\\Conversation.tsx', 'C:\\project\\web\\', 'Conversation.tsx'],
    ['../配置/文件.json', '../配置/', '文件.json'],
  ]) {
    const split = splitToolPath(path);
    assert.deepEqual(split, { prefix, filename });
    assert.equal(split!.prefix + split!.filename, path);
  }
  for (const path of ['', '/', '\\', 'package.json', 'C:']) assert.equal(splitToolPath(path), null);
});

test('only known path arguments receive filename-priority presentation', () => {
  assert.deepEqual(toolPreviewDetail(call('path', 'read', { path: 'web/Conversation.tsx' })), { text: 'web/Conversation.tsx', isPath: true, action: '读取' });
  assert.deepEqual(toolPreviewDetail(call('command', 'bash', { command: 'cat web/Conversation.tsx' })), { text: 'cat web/Conversation.tsx', isPath: false, action: '运行' });
  assert.deepEqual(toolPreviewDetail(call('search', 'search', { query: '/api/search' })), { text: '/api/search', isPath: false, action: '' });
  assert.equal(toolChainSummary(blocks([call('path', 'read', { path: 'web/a.tsx' })]), {}).previewIsPath, true);
  assert.equal(toolChainSummary([], {}).previewIsPath, false);
});

test('tool briefs name the action and its target without placeholders', () => {
  assert.equal(toolBrief({ name: 'read', arguments: { path: 'src/a.ts' } }), '读取 src/a.ts');
  assert.equal(toolBrief({ name: 'bash', arguments: { command: 'npm test\nnpm run build' } }), '运行 npm test');
  assert.equal(toolBrief({ name: 'web_search', arguments: { query: 'pi rpc' } }), 'web_search pi rpc');
  assert.equal(toolBrief({ name: 'read', arguments: {} }), 'read');
  assert.equal(toolBrief({ name: 'multi_tool_use.parallel', arguments: { tool_uses: [
    { recipient_name: 'functions.read', parameters: { path: 'a' } }, { recipient_name: 'functions.read', parameters: { path: 'b' } }] } }), '并行读取 2 个文件');
});
