import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionRegistry } from '../server/session-registry.js';
import type { RpcCommand, RpcResponse } from '../server/rpc-process.js';
import type { StreamFrame } from '../shared/web-protocol.js';
import { MockPi } from './helpers/mock-pi.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-stop-registry-'));
  const workspace = path.join(directory, 'workspace');
  await mkdir(workspace);
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: workspace,
    listNative: async () => [], stopGraceMs: 25, prewarmIdle: false,
    processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; },
  });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const { id } = await registry.create({ cwd: workspace });
  return { registry, processes, id, rpc: processes[0] };
}

function acknowledge(rpc: MockPi, command: RpcCommand): RpcResponse {
  rpc.calls.push(command);
  const response: RpcResponse = { type: 'response', command: command.type, success: true };
  rpc.nativeEvent(response);
  return response;
}

function keepCompacting(rpc: MockPi) {
  const request = rpc.request.bind(rpc);
  rpc.request = async command => command.type === 'abort' ? acknowledge(rpc, command) : request(command);
  rpc.native.isCompacting = true;
  rpc.nativeEvent({ type: 'compaction_start', reason: 'manual' });
}

function addHistory(rpc: MockPi) {
  const complete = { role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'Completed earlier answer.' }], stopReason: 'stop' };
  rpc.messages.push(complete);
  rpc.nativeEvent({ type: 'message_start', message: complete });
  rpc.nativeEvent({ type: 'message_end', message: complete });
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 2, content: [] } });
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial answer remains visible.' } });
}

test('stop cancels dialogs and both independent native agent and user bash tasks', async t => {
  const { registry, id, rpc } = await fixture(t);
  await registry.command(id, { type: 'prompt', message: 'work' });
  rpc.nativeEvent({ type: 'bash_execution_update', id: 'user-shell', delta: 'shell running' });
  rpc.nativeEvent({ type: 'extension_ui_request', id: 'confirm-stop', method: 'confirm', title: 'Continue?', message: 'Pending extension confirmation', timeout: 1000 });
  const request = rpc.request.bind(rpc);
  rpc.request = async command => {
    if (command.type === 'abort_bash') {
      rpc.nativeEvent({ type: 'response', id: 'user-shell', command: 'bash', success: true, data: { output: 'shell stopped', cancelled: true } });
    }
    return request(command);
  };
  const start = rpc.calls.length;
  const result = await registry.stop(id);
  assert.deepEqual(result, { stopped: true, forced: false, queuedMessages: { steering: [], followUp: [] } });
  assert.deepEqual(rpc.sent, [{ type: 'extension_ui_response', id: 'confirm-stop', cancelled: true }]);
  assert.equal(rpc.calls.slice(start).filter(command => command.type === 'abort').length, 1);
  assert.equal(rpc.calls.slice(start).filter(command => command.type === 'abort_bash').length, 1);
  assert.equal(rpc.closedCount, 0);
  const { snapshot } = await registry.detail(id);
  assert.equal(snapshot.state.busy, false);
  assert.deepEqual(snapshot.state.pendingUi, {});
  assert.notEqual(snapshot.state.bash['user-shell'].status, 'running');
  assert.equal(snapshot.state.native.thinkingLevel, 'high');
});

test('successful native abort cannot mask ongoing compaction; fallback keeps history and clears all work', async t => {
  const { registry, id, rpc } = await fixture(t);
  addHistory(rpc);
  keepCompacting(rpc);
  rpc.nativeEvent({ type: 'tool_execution_start', toolCallId: 'active-tool', toolName: 'bash', args: {} });
  rpc.nativeEvent({ type: 'bash_execution_update', id: 'active-bash', delta: 'existing output' });
  rpc.nativeEvent({ type: 'queue_update', steering: ['queued intervention'], followUp: ['queued follow-up'] });
  rpc.native.pendingMessageCount = 2;
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, undefined, frame => frames.push(frame));
  const before = await registry.detail(id);
  const result = await registry.stop(id);
  assert.equal(result.forced, true);
  assert.equal(rpc.closedCount, 1);
  assert.deepEqual(result.queuedMessages, { steering: ['queued intervention'], followUp: ['queued follow-up'] });
  const { snapshot, session } = await registry.detail(id);
  assert.equal(snapshot.state.busy, false);
  assert.equal(session.busy, false);
  assert.deepEqual(snapshot.state.activity, { agent: false, compaction: false, retry: false, summarization: false });
  assert.equal(snapshot.state.native.pendingMessageCount, 0);
  assert.equal(snapshot.state.native.isCompacting, false);
  assert.equal(snapshot.state.native.isStreaming, false);
  assert.deepEqual(snapshot.state.queue, { steering: [], followUp: [] });
  assert.equal(snapshot.state.tools['active-tool'].status, 'error');
  assert.equal(snapshot.state.bash['active-bash'].status, 'error');
  assert.deepEqual(snapshot.state.messages[0], before.snapshot.state.messages[0]);
  assert.deepEqual(snapshot.state.messages[1].message.content, before.snapshot.state.messages[1].message.content);
  assert.equal(snapshot.state.messages[1].message.stopReason, 'aborted');
  assert.equal(snapshot.state.messages[1].status, 'complete');
  assert.equal(snapshot.state.native.thinkingLevel, 'high');
  assert.equal(frames.some(frame => frame.type === 'error'), false, 'intentional stop must not look like a process crash');
  detach();
});

test('stalled aborts are bounded, duplicate stops share work, and commands cannot race the stop', async t => {
  const { registry, id, rpc, processes } = await fixture(t);
  await registry.command(id, { type: 'prompt', message: 'stalled work' });
  const request = rpc.request.bind(rpc);
  rpc.request = async command => {
    if (command.type === 'abort') { rpc.calls.push(command); return new Promise<RpcResponse>(() => {}); }
    return request(command);
  };
  const first = registry.stop(id);
  const second = registry.stop(id);
  assert.equal(first, second);
  await assert.rejects(registry.command(id, { type: 'prompt', message: 'racing prompt' }), /正在停止/);
  const result = await Promise.race([first, delay(500).then(() => { throw new Error('Stop exceeded its grace period'); })]);
  assert.equal(result.forced, true);
  assert.equal(rpc.closedCount, 1);
  assert.equal(rpc.calls.filter(command => command.type === 'abort').length, 1);
  assert.equal(rpc.calls.some(command => command.type === 'prompt' && command.message === 'racing prompt'), false);
  assert.deepEqual(await registry.stop(id), { stopped: true, forced: false, queuedMessages: { steering: [], followUp: [] } });
  assert.equal(processes.length, 1);
});

test('an agent settle event with queued messages is not accepted as a completed stop', async t => {
  const { registry, id, rpc } = await fixture(t);
  await registry.command(id, { type: 'prompt', message: 'current task' });
  rpc.nativeEvent({ type: 'queue_update', steering: [], followUp: ['must not run after stop'] });
  // MockPi emits agent_settled for abort, but preserves the pending native queue.
  // The transport acknowledgement and idle agent event do not prove full stop.
  const result = await registry.stop(id);
  assert.equal(result.forced, true);
  assert.deepEqual(result.queuedMessages, { steering: [], followUp: ['must not run after stop'] });
  assert.equal(rpc.closedCount, 1);
  const stopped = await registry.detail(id);
  assert.equal(stopped.snapshot.state.busy, false);
  assert.deepEqual(stopped.snapshot.state.queue, { steering: [], followUp: [] });
});

test('stopped snapshots support detail, metadata and subscriptions without restarting; a new prompt resumes', async t => {
  const { registry, id, rpc, processes } = await fixture(t);
  addHistory(rpc);
  keepCompacting(rpc);
  await registry.stop(id);
  const callCount = rpc.calls.length;
  const first = await registry.detail(id);
  const metadata = await registry.metadata(id);
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, undefined, frame => frames.push(frame));
  assert.equal(processes.length, 1);
  assert.equal(rpc.calls.length, callCount);
  assert.equal(metadata.session.id, id);
  assert.equal(first.snapshot.state.messages.length, 2);
  assert.equal(frames[0].type, 'snapshot');
  assert.equal((frames[0] as Extract<StreamFrame, { type: 'snapshot' }>).state.messages.length, 2);
  await registry.command(id, { type: 'prompt', message: 'resume explicitly' });
  assert.equal(processes.length, 2);
  assert.equal(processes[1].calls.filter(command => command.type === 'prompt').length, 1);
  assert.equal((await registry.detail(id)).snapshot.state.busy, true);
  assert.ok(frames.some(frame => frame.type === 'snapshot' && frame.cursor.epoch !== first.snapshot.cursor.epoch));
  detach();
});

test('stopping an unloaded session never creates a native process and unknown ids fail', async t => {
  const { registry, id, rpc, processes } = await fixture(t);
  await registry.close(id);
  const callCount = rpc.calls.length;
  assert.deepEqual(await registry.stop(id), { stopped: true, forced: false, queuedMessages: { steering: [], followUp: [] } });
  assert.equal(processes.length, 1);
  assert.equal(rpc.calls.length, callCount);
  await assert.rejects(registry.stop('unknown-stop-id'), /Session not found/);
  assert.equal(processes.length, 1);
});

test('cached detail opens while auxiliary state RPC is pending and a later failure preserves the snapshot', async t => {
  const { registry, id, rpc } = await fixture(t);
  addHistory(rpc);
  await registry.metadata(id); // Finish any refresh triggered by preceding events.
  const request = rpc.request.bind(rpc);
  let rejectState!: (error: Error) => void;
  let reads = 0;
  const pending = new Promise<RpcResponse>((_resolve, reject) => { rejectState = reject; });
  rpc.request = async command => {
    if (command.type === 'get_state') { reads++; return pending; }
    return request(command);
  };
  const detail = await Promise.race([registry.detail(id), delay(250).then(() => { throw new Error('History waited for get_state'); })]);
  assert.equal(reads, 1);
  assert.equal(detail.snapshot.state.messages.length, 2);
  assert.deepEqual(detail.snapshot.state.messages[1].message.content, [{ type: 'text', text: 'Partial answer remains visible.' }]);
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, undefined, frame => frames.push(frame));
  assert.equal(frames[0].type, 'snapshot');
  rejectState(new Error('get_state fixture timeout'));
  await delay(0);
  rpc.request = request;
  const after = await registry.detail(id);
  assert.deepEqual(after.snapshot.state.messages, detail.snapshot.state.messages);
  assert.equal(frames.some(frame => frame.type === 'error'), false);
  detach();
});

test('frames arriving from a disposed process cannot revive a stopped snapshot', async t => {
  const { registry, id, rpc } = await fixture(t);
  addHistory(rpc);
  keepCompacting(rpc);
  await registry.stop(id);
  const before = await registry.detail(id);
  rpc.nativeEvent({ type: 'response', command: 'get_state', success: true,
    data: { ...rpc.native, isStreaming: true, isCompacting: true } });
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 99, content: [] } });
  rpc.nativeEvent({ type: 'response', command: 'get_session_stats', success: false, error: 'late disposed RPC failure' });
  const after = await registry.detail(id);
  assert.equal(after.snapshot.state.busy, false);
  assert.deepEqual(after.snapshot.state.messages, before.snapshot.state.messages);
  assert.deepEqual(after.snapshot.state.errors, before.snapshot.state.errors);
});
