import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionRegistry } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';
import { replyTimeline, compactThinkingTimeline } from '../web/reply-timeline.js';
import { createSessionState } from '../shared/session-state.js';
import { subagentDetails } from '../shared/subagents.js';
// @ts-expect-error Extension runtime helper is plain JavaScript.
import { AgentSlots } from '../scripts/subagent-runner.mjs';

const taskId = '01234567-89ab-cdef-0123-456789abcdef';
const task = { id: taskId, task: 'Inspect', agent: 'scout', label: '调查', status: 'running', model: 'fixture', thinkingLevel: 'high', output: '', thinking: '', turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, activity: [] };
const details = { kind: 'pi-web-subagents-v1', toolCallId: 'child-call', mode: 'parallel', tasks: [task] };

test('subagent records restore from native results and remain a visible timeline boundary', () => {
  const state = createSessionState([
    { role: 'assistant', timestamp: 1, content: [
      { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'a' } },
      { type: 'toolCall', id: 'child-call', name: 'subagent', arguments: { tasks: [{ agent: 'scout', task: 'Inspect' }] } },
      { type: 'thinking', thinking: 'wait' },
      { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'b' } },
    ] },
    { role: 'toolResult', timestamp: 2, toolName: 'subagent', toolCallId: 'child-call', content: [{ type: 'text', text: 'done' }], details, isError: true },
  ]);
  assert.deepEqual(subagentDetails((state.tools['child-call'].result as any).details), details);
  assert.equal(state.tools['child-call'].status, 'error');
  const segments = compactThinkingTimeline(replyTimeline(state.messages.filter(entry => entry.message.role === 'assistant')));
  assert.deepEqual(segments.map(segment => segment.kind), ['process', 'subagents', 'thinking', 'process']);
  assert.equal(subagentDetails({ kind: 'other', tasks: [] }), undefined);
  assert.equal(subagentDetails({ ...details, tasks: [{ ...task, activity: [null] }] }), undefined);
});

test('child cancellation validates ownership and dispatches an extension command without a user turn', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-subagent-registry-'));
  const cwd = path.join(directory, 'workspace'); await mkdir(cwd);
  let rpc!: MockPi;
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: cwd, listNative: async () => [], prewarmIdle: false,
    processFactory: options => { rpc = new MockPi(options); return rpc; } });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const session = await registry.create({ cwd });
  await assert.rejects(registry.command(session.id, { type: 'web_subagent_stop', taskId: '../other' }), /ID 无效/);
  await assert.rejects(registry.command(session.id, { type: 'web_subagent_stop', taskId }), /不属于当前会话/);
  rpc.nativeEvent({ type: 'response', command: 'get_commands', success: true, data: { commands: [{ name: 'web-subagent-stop', source: 'extension' }] } });
  rpc.nativeEvent({ type: 'agent_start' });
  rpc.nativeEvent({ type: 'tool_execution_start', toolCallId: 'child-call', toolName: 'subagent', args: {} });
  rpc.nativeEvent({ type: 'tool_execution_update', toolCallId: 'child-call', toolName: 'subagent', partialResult: { content: [], details } });
  const before = (await registry.detail(session.id)).snapshot.state.messages.length;
  await registry.command(session.id, { type: 'web_subagent_stop', taskId });
  assert.ok(rpc.calls.some(call => call.type === 'prompt' && call.message === `/web-subagent-stop ${taskId}`));
  assert.equal((await registry.detail(session.id)).snapshot.state.messages.length, before);
  rpc.nativeEvent({ type: 'tool_execution_end', toolCallId: 'child-call', toolName: 'subagent', result: { content: [], details: { ...details, tasks: [{ ...task, status: 'cancelled' }] } }, isError: true });
  await assert.rejects(registry.command(session.id, { type: 'web_subagent_stop', taskId }), /已结束/);
});

test('shared child slots skip cancelled queued jobs and never exceed concurrency', async () => {
  const slots = new AgentSlots(2);
  const signals = Array.from({ length: 5 }, () => new AbortController());
  assert.equal(await slots.acquire(signals[0].signal), true);
  assert.equal(await slots.acquire(signals[1].signal), true);
  const cancelled = slots.acquire(signals[2].signal);
  const next = slots.acquire(signals[3].signal);
  signals[2].abort(); assert.equal(await cancelled, false);
  assert.equal(slots.active, 2);
  slots.release(); assert.equal(await next, true); assert.equal(slots.active, 2);
  slots.release(); slots.release(); assert.equal(slots.active, 0);
  signals[4].abort(); assert.equal(await slots.acquire(signals[4].signal), false);
});
