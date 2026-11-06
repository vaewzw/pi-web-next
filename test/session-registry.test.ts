import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { StreamFrame } from '../shared/web-protocol.js';
import { SessionRegistry } from '../server/session-registry.js';
import { EventJournal } from '../server/event-journal.js';
import { MockPi } from './helpers/mock-pi.js';
import { reduceSessionEvent } from '../shared/session-state.js';

async function setup(t: { after(fn: () => Promise<void>): void }) {  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-registry-test-'));
  const workspace = path.join(directory, 'workspace');
  await mkdir(workspace);
  const processes: MockPi[] = [];
  const options = {
    // These assertions count session processes, not speculative pool entries.
    prewarmIdle: false,
    dataDir: path.join(directory, 'data'), defaultCwd: workspace, listNative: async () => [],
    processFactory: (options: ConstructorParameters<typeof MockPi>[0]) => { const process = new MockPi(options); processes.push(process); return process; },
  };
  const registry = new SessionRegistry(options);
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  return { registry, workspace, processes, options, directory };
}

test('uses native capabilities, strips private model fields, and preserves SDK model objects', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Native session', trustProject: false });
  const detail = await registry.detail(id);
  assert.equal(detail.session.name, 'Native session');
  assert.equal(processes[0].receivedOptions.approve, undefined);
  assert.equal(detail.capabilities.models[0].id, 'reasoner');
  assert.equal(detail.capabilities.models[0].headers, undefined);
  assert.equal((detail.snapshot.state.native.model as any).apiKey, undefined);
  assert.equal(processes[0].native.model.apiKey, 'fixture-secret');
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  const changed = await registry.detail(id);
  assert.deepEqual(changed.capabilities.thinkingLevels, ['off']);
  assert.equal((changed.snapshot.state.native.model as any).id, 'plain');
});

test('image prompts and queued inputs fail before native dispatch for non-vision models', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const rpc = processes[0];
  const images = [{ type: 'image', mimeType: 'image/png', data: 'fixture-base64' }];
  for (const input of [undefined, ['text']]) {
    rpc.native.model.input = input;
    for (const type of ['prompt', 'steer', 'follow_up']) {
      const before = rpc.calls.length;
      await assert.rejects(registry.command(id, { type, message: 'Keep this draft', images }),
        (error: any) => error.status === 400 && /消息尚未发送/.test(error.message));
      assert.deepEqual(rpc.calls.slice(before).map(call => call.type), ['get_state']);
    }
  }
  assert.equal((await registry.detail(id)).snapshot.state.busy, false);
  await assert.rejects(registry.command(id, { type: 'prompt', message: '', images: 'invalid' }), /images 数组/);
  // Ordinary text prompts, including an empty images array, are unaffected.
  assert.equal((await registry.command(id, { type: 'prompt', message: 'text only', images: [] })).success, true);
});

test('image guard uses fresh native state and forwards all image bytes unchanged', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const rpc = processes[0];
  const images = [{ type: 'image', mimeType: 'image/jpeg', data: 'original-base64-unchanged' }];
  // The Web snapshot still has the old capability; the process has hot-reloaded.
  rpc.native.model = { ...rpc.native.model, input: ['text', 'image'] };
  for (const type of ['prompt', 'steer', 'follow_up']) {
    const command = { type, message: 'Look at this', images, streamingBehavior: 'followUp' };
    const before = rpc.calls.length;
    assert.equal((await registry.command(id, command)).success, true);
    assert.deepEqual(rpc.calls.slice(before), [{ type: 'get_state' }, command]);
  }
  // Another tab/config can revoke vision while the browser retains the old state.
  rpc.native.model = { ...rpc.native.model, input: ['text'] };
  await assert.rejects(registry.command(id, { type: 'prompt', message: '', images }), /未声明支持图片/);
});

test('stopping during image preflight prevents a late prompt from starting a new task', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const rpc = processes[0];
  rpc.native.model.input = ['text', 'image'];
  const nativeRequest = rpc.request.bind(rpc);
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let gated = false;
  rpc.request = async command => {
    if (command.type === 'get_state' && !gated) { gated = true; entered(); await gate; }
    return nativeRequest(command);
  };
  const sending = registry.command(id, { type: 'prompt', message: 'image', images: [{ type: 'image' }] });
  const rejected = assert.rejects(sending, /随停止操作取消/);
  await reached;
  await registry.stop(id);
  release();
  await rejected;
  assert.equal(rpc.calls.some(call => call.type === 'prompt'), false);
});

test('metadata refreshes native settings without cloning or fetching conversation history', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Before' });
  const second = await registry.create({ cwd: workspace, name: 'Other conversation' });
  const rpc = processes[0];
  rpc.native.sessionName = 'Updated by Pi';
  rpc.native.model.reasoning = false;
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'x'.repeat(100_000) }] } });
  const callStart = rpc.calls.length;
  const snapshot = t.mock.method(EventJournal.prototype, 'snapshot', () => { throw new Error('Metadata must not clone history'); });
  const metadata = await registry.metadata(id);
  assert.equal(metadata.session.name, 'Updated by Pi');
  assert.deepEqual(metadata.capabilities.thinkingLevels, ['off']);
  assert.deepEqual(Object.keys(metadata).sort(), ['capabilities', 'session']);
  assert.ok(JSON.stringify(metadata).length < 5000);
  assert.equal(metadata.capabilities.models[0].headers, undefined);
  assert.equal(rpc.calls.slice(callStart).some(call => call.type === 'get_messages'), false);
  assert.equal((await registry.metadata(second.id)).session.name, 'Other conversation');
  metadata.capabilities.thinkingLevels.push('invalid');
  assert.deepEqual((await registry.metadata(id)).capabilities.thinkingLevels, ['off']);
  assert.equal(snapshot.mock.callCount(), 0);
  snapshot.mock.restore();
  await assert.rejects(registry.metadata('missing'), /Session not found/);
});

test('disconnect preserves a running task and reconnect replays ordered deltas', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, undefined, (frame) => frames.push(frame));
  assert.equal(frames[0].type, 'snapshot');
  const cursor = (frames[0] as Extract<StreamFrame, { type: 'snapshot' }>).cursor;
  detach();
  await registry.command(id, { type: 'prompt', message: 'fixture only' });
  processes[0].nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 1, content: [] } });
  processes[0].nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'kept while disconnected' } });
  assert.equal(processes[0].closedCount, 0);
  const replay: StreamFrame[] = [];
  const detachAgain = await registry.subscribe(id, cursor, (frame) => replay.push(frame));
  assert.equal(replay[0].type, 'replay');
  assert.ok((replay[0] as Extract<StreamFrame, { type: 'replay' }>).events.some(({ event }) => event.type === 'message_update'));
  const detail = await registry.detail(id);
  assert.equal(detail.snapshot.state.busy, true);
  assert.equal((detail.snapshot.state.messages[0].message.content as any[])[0].text, 'kept while disconnected');
  detachAgain();
});

test('extension replies and native timeout remove pending dialogs without duplicate native answers', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  process.nativeEvent({ type: 'extension_ui_request', id: 'dialog', method: 'confirm', title: 'Continue?', message: 'Confirm' });
  const answer = await registry.command(id, { type: 'extension_ui_response', id: 'dialog', confirmed: true });
  assert.deepEqual(answer.data, { webAcknowledged: true });
  assert.equal((await registry.detail(id)).snapshot.state.pendingUi.dialog, undefined);
  assert.deepEqual(process.sent, [{ type: 'extension_ui_response', id: 'dialog', confirmed: true }]);
  process.nativeEvent({ type: 'extension_ui_request', id: 'timeout', method: 'input', title: 'Name', timeout: 10 });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await registry.detail(id)).snapshot.state.pendingUi.timeout, undefined);
  assert.equal(process.sent.length, 1);
  await assert.rejects(registry.command(id, { type: 'extension_ui_response', id: 'timeout', value: 'late' }), /already closed/);
});

test('lightweight index restores an empty named workspace without transcript rewriting', async (t) => {
  const { registry, workspace, options } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Unsent draft', trustProject: true });
  await registry.shutdown();
  const restored = new SessionRegistry(options);
  assert.equal((await restored.list())[0].name, 'Unsent draft');
  const detail = await restored.detail(id);
  assert.equal(detail.session.cwd, workspace);
  assert.equal(detail.session.name, 'Unsent draft');
  const exported = await restored.exportHtml(id);
  assert.match(exported.html.toString(), /Native export/);
  await restored.close(id);
  assert.equal((await restored.list()).length, 1);
  await restored.shutdown();
});

test('failed process creation cleans live and newly persisted index entries', async (t) => {
  const { directory, workspace } = await setup(t);
  const registry = new SessionRegistry({
    dataDir: path.join(directory, 'failed'), listNative: async () => [],
    processFactory: (options) => {
      const process = new MockPi(options);
      process.start = async () => { throw new Error('fixture startup failed'); };
      return process;
    },
  });
  await assert.rejects(registry.create({ cwd: workspace }), /startup failed/);
  assert.deepEqual(await registry.list(), []);
  await registry.shutdown();
});

test('a native switch reserves its target so simultaneous resume cannot start a second writer', async (t) => {
  const { registry, workspace, processes, directory } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const target = path.join(directory, 'switch-target.jsonl');
  await writeFile(target, JSON.stringify({ type: 'session', version: 3, id: '00000000-0000-4000-8000-000000000001', timestamp: new Date().toISOString(), cwd: workspace }) + '\n');
  const process = processes[0];
  const nativeRequest = process.request.bind(process);
  let release!: () => void;
  let reached!: () => void;
  const entered = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  process.request = async (command) => {
    if (command.type === 'switch_session') { reached(); await gate; }
    return nativeRequest(command);
  };
  const switching = registry.command(id, { type: 'switch_session', sessionPath: target });
  await entered;
  const resuming = registry.create({ cwd: workspace, sessionPath: target });
  release();
  assert.equal((await switching).success, true);
  assert.equal((await resuming).id, id);
  assert.equal(processes.length, 1);
});

test('subscribers receive a fresh epoch when a closed process is reopened', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, undefined, (frame) => frames.push(frame));
  const first = frames[0] as Extract<StreamFrame, { type: 'snapshot' }>;
  await registry.close(id);
  await registry.detail(id);
  const snapshots = frames.filter((frame): frame is Extract<StreamFrame, { type: 'snapshot' }> => frame.type === 'snapshot');
  assert.equal(processes.length, 2);
  assert.equal(snapshots.length, 2);
  assert.notEqual(first.cursor.epoch, snapshots[1].cursor.epoch);
  detach();
});

test('cancelled native fork and clone preserve the selected session and history', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Keep this session' });
  const process = processes[0];
  process.messages = [{ role: 'user', timestamp: 1, content: 'Original prompt' }];
  await registry.command(id, { type: 'get_messages' });
  const before = await registry.detail(id);
  const nativeRequest = process.request.bind(process);
  process.request = async (command) => {
    if (command.type === 'fork' || command.type === 'clone') {
      const response = { type: 'response' as const, command: command.type, success: true, data: { cancelled: true } };
      process.emit('frame', response);
      return response;
    }
    return nativeRequest(command);
  };
  for (const type of ['fork', 'clone']) {
    const result = await registry.command(id, { type, entryId: 'entry-1' });
    assert.equal(result.data.cancelled, true);
    const after = await registry.detail(id);
    assert.deepEqual(after.snapshot.state.messages, before.snapshot.state.messages);
    assert.equal(after.snapshot.state.native.sessionId, before.snapshot.state.native.sessionId);
    assert.equal(after.session.name, 'Keep this session');
  }
});

test('successful clone hydrates native history and tools, while fork restores the native empty branch', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Cloned native name' });
  const process = processes[0];
  process.messages = [
    { role: 'user', timestamp: 1, content: 'Original prompt' },
    { role: 'assistant', timestamp: 2, content: [{ type: 'toolCall', id: 'read-call', name: 'read', arguments: { path: 'README.md' } }] },
    { role: 'toolResult', timestamp: 3, toolCallId: 'read-call', toolName: 'read', content: [{ type: 'text', text: 'Native tool output' }], isError: false },
  ];
  await registry.command(id, { type: 'get_messages' });
  const clone = await registry.command(id, { type: 'clone' });
  assert.equal(clone.data.cancelled, false);
  const cloned = await registry.detail(id);
  assert.equal(cloned.snapshot.state.native.sessionId, 'cloned-mock');
  assert.equal(cloned.snapshot.state.messages.length, 3);
  assert.equal(cloned.session.name, 'Cloned native name');
  assert.equal(cloned.session.cwd, workspace);
  assert.equal((cloned.snapshot.state.tools['read-call'].result as any).content[0].text, 'Native tool output');
  assert.deepEqual(cloned.snapshot.state.tools['read-call'].args, { path: 'README.md' });
  const fork = await registry.command(id, { type: 'fork', entryId: 'user-entry' });
  assert.equal(fork.data.cancelled, false);
  assert.equal(fork.data.text, 'Original prompt');
  const forked = await registry.detail(id);
  assert.equal(forked.snapshot.state.native.sessionId, 'forked-mock');
  assert.deepEqual(forked.snapshot.state.messages, []);
  assert.deepEqual(forked.snapshot.state.tools, {});
  // An unnamed fork has no messages yet, so it has no title either.
  assert.equal(forked.session.name, '');
  assert.equal(forked.session.cwd, workspace);
});

test('an idle session with no browser attached releases its pi process', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-reap-'));
  const workspace = path.join(directory, 'workspace'); await mkdir(workspace);
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({
    dataDir: path.join(directory, 'data'), defaultCwd: workspace, listNative: async () => [], idleTimeoutMs: 30,
    processFactory: (options) => { const process = new MockPi(options); processes.push(process); return process; },
    prewarmIdle: false,
  });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const idle = await registry.create({ cwd: workspace });
  const watched = await registry.create({ cwd: workspace });
  const detach = await registry.subscribe(watched.id, undefined, () => {});
  await new Promise((resolve) => setTimeout(resolve, 120));
  // Nobody is listening to the first one, so its process is stopped.
  assert.equal(processes[0].closedCount, 1);
  // The second still has a browser attached and keeps running.
  assert.equal(processes[1].closedCount, 0);
  // Reopening resumes the same conversation from its transcript.
  await registry.detail(idle.id);
  assert.equal(processes.length, 3);
  assert.deepEqual((await registry.metadata(watched.id)).session.id, watched.id);
  detach();
});

test('an idle session is never reaped while it is working', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-idle-busy-'));
  const workspace = path.join(directory, 'workspace'); await mkdir(workspace);
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({
    dataDir: path.join(directory, 'data'), defaultCwd: workspace, listNative: async () => [], idleTimeoutMs: 30,
    processFactory: (options) => { const process = new MockPi(options); processes.push(process); return process; },
  });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const { id } = await registry.create({ cwd: workspace });
  // A prompt with no browser attached still counts as work in progress.
  await registry.command(id, { type: 'prompt', message: 'long running' });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(processes[0].closedCount, 0);
  await registry.command(id, { type: 'abort' });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(processes[0].closedCount, 1);
});

test('resuming a transcript never publishes the pre-restore model', async (t) => {
  const { registry, workspace, directory, processes } = await setup(t);
  const nativeDirectory = path.join(directory, 'native-flash'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendModelChange('mock', 'deep');
  native.appendMessage({ role: 'user', timestamp: 1, content: 'hello' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'hi' }], api: 'openai-completions', provider: 'mock', model: 'deep', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const opened = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
  // A browser that stays connected while the pi process restarts.
  const seen: StreamFrame[] = [];
  const detach = await registry.subscribe(opened.id, undefined, (frame) => seen.push(frame));
  seen.length = 0;
  await registry.close(opened.id);
  await registry.detail(opened.id);
  // pi starts on its configured default (reasoner) and is then corrected; the
  // correction must be the first thing a browser can observe.
  assert.equal(processes[processes.length - 1].calls.some(call => call.type === 'set_model' && call.modelId === 'deep'), true);
  const published = JSON.stringify(seen);
  assert.equal(published.includes('reasoner'), false);
  assert.equal(published.includes('deep'), true);
  detach();
});

test('unnamed sessions are titled from the first user message, not the project folder', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  // No explicit name: nothing is pushed to pi and the sidebar shows a placeholder.
  assert.equal((await registry.detail(id)).session.name, '');
  assert.equal(processes[0].calls.some(call => call.type === 'set_session_name'), false);
  processes[0].messages = [
    { role: 'user', timestamp: 1, content: [{ type: 'text', text: '  帮我优化左侧\n会话名称的默认显示逻辑，不要再用项目目录名作为标题了，太难区分，最好直接用第一条消息的内容  ' }] },
    { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'ok' }] },
  ];
  await registry.command(id, { type: 'get_messages' });
  const titled = (await registry.detail(id)).session.name;
  assert.equal(titled.startsWith('帮我优化左侧 会话名称'), true);
  assert.equal(titled.endsWith('…'), true);
  assert.ok(titled.length <= 41);
  // An explicit rename wins over the derived title.
  await registry.command(id, { type: 'set_session_name', name: 'Sidebar names' });
  assert.equal((await registry.detail(id)).session.name, 'Sidebar names');
});

test('a name the user chose is kept even when it repeats the project folder', async (t) => {
  const { registry, workspace, options } = await setup(t);
  // Deliberate names are stored with a flag, so the folder-name heuristic that
  // exists for legacy records must not hide them.
  const named = await registry.create({ cwd: workspace, name: path.basename(workspace) });
  assert.equal((await registry.detail(named.id)).session.name, path.basename(workspace));
  await registry.shutdown();
  // Records written before the flag existed are still treated as unnamed.
  await writeFile(path.join(options.dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'legacy-folder-name', cwd: workspace, name: path.basename(workspace),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 0,
  }] }));
  const reloaded = new SessionRegistry(options);
  assert.equal((await reloaded.detail('legacy-folder-name')).session.name, '');
  await reloaded.shutdown();
});

test('native offline session resumes once, keeps history, and exports without a model request', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-native-registry-'));
  const workspace = path.join(directory, 'workspace');
  const agentDir = path.join(directory, 'agent');
  const nativeDirectory = path.join(agentDir, 'sessions', 'fixture-workspace');
  await mkdir(workspace, { recursive: true });
  await mkdir(nativeDirectory, { recursive: true });
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'Stored fixture question' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'Stored fixture response' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  native.appendSessionInfo('Native history');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
  env.PATH = process.env.PATH; env.TMPDIR = directory; env.PI_OFFLINE = 'true'; env.AWS_EC2_METADATA_DISABLED = 'true';
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: workspace, agentDir, env });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const listed = await registry.list('fixture response');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'Native history');
  const [a, b] = await Promise.all([
    registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! }),
    registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! }),
  ]);
  assert.equal(a.id, b.id);
  const detail = await registry.detail(a.id);
  assert.equal(detail.snapshot.state.messages.length, 2);
  assert.equal(detail.session.name, 'Native history');
  assert.equal(detail.snapshot.state.busy, false);
  const exported = await registry.exportHtml(a.id);
  const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(exported.html.toString())?.[1];
  assert.ok(encoded, 'Native HTML embeds its session data.');
  assert.ok(Buffer.from(encoded, 'base64').toString().includes('Stored fixture response'));
  assert.equal((await registry.list()).length, 1);
});

test('preview ownership survives native file discovery, rejects failed writes, and clears on native reset', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const a = await registry.create({ cwd: workspace, name: 'Preview A' });
  const b = await registry.create({ cwd: workspace, name: 'Preview B' });
  const write = (process: MockPi, call: string, content: string, isError = false) => {
    process.nativeEvent({ type: 'tool_execution_start', toolCallId: call, toolName: 'write', args: { path: 'index.html', content } });
    process.nativeEvent({ type: 'tool_execution_end', toolCallId: call, toolName: 'write', result: { content: [] }, isError });
  };
  write(processes[0], 'a-write', '<h1>A</h1>');
  write(processes[1], 'b-write', '<h1>B</h1>');
  const previewA = (await registry.previews(a.id)).previews[0];
  const previewB = (await registry.previews(b.id)).previews[0];
  assert.ok(previewA); assert.ok(previewB); assert.notEqual(previewA.id, previewB.id);
  const read = (url: string) => { const [, , session, artifact, secret, ...asset] = url.split('/'); return registry.previewAsset(session, artifact, secret, asset.join('/')); };
  assert.match((await read(previewA.url))!.bytes.toString(), /<h1>A/);
  assert.match((await read(previewB.url))!.bytes.toString(), /<h1>B/);
  assert.equal(await read(previewA.url.replace(a.id, b.id)), undefined);
  write(processes[0], 'failed-write', '<h1>FAILED</h1>', true);
  assert.equal((await registry.previews(a.id)).previews[0].id, previewA.id);
  processes[0].nativeEvent({ type: 'response', command: 'get_state', success: true, data: { sessionFile: '/tmp/new-native-preview.jsonl' } });
  assert.equal((await registry.previews(a.id)).previews[0].id, previewA.id);
  await registry.command(a.id, { type: 'fork', entryId: 'fixture' });
  assert.equal((await registry.previews(a.id)).previews.length, 0);
  assert.equal((await registry.previews(b.id)).previews[0].id, previewB.id);
});

test('RPC timing starts after cold startup, records native deltas immediately and survives reconnect', async t => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  await registry.close(id);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const start = MockPi.prototype.start;
  t.mock.method(MockPi.prototype, 'start', async function (this: MockPi) { now = 5000; await start.call(this); });
  await registry.command(id, { type: 'prompt', message: 'timed request' });
  const rpc = processes[1];
  now = 5010;
  rpc.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 1, content: 'timed request' } });
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 2, content: [] } });
  const opening = await registry.detail(id);
  now = 5100;
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'working' } });
  const thinking = await registry.detail(id);
  assert.equal(thinking.snapshot.state.turnTimings['user:1'].firstOutputMs, 100, 'cold startup is outside the native dispatch boundary');
  assert.deepEqual(thinking.snapshot.state.wait, {});
  now = 5200;
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'answer' } });
  const text = await registry.detail(id);
  assert.equal(text.snapshot.state.wait['assistant:2'], 200, 'first text is recorded before message_end');
  assert.equal(text.snapshot.state.turnTimings['user:1'].firstTextMs, 200);
  now = 6000;
  rpc.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'answer' }] } });
  rpc.nativeEvent({ type: 'agent_end', messages: [] });
  assert.equal((await registry.detail(id)).snapshot.state.turnTimings['user:1'].totalMs, undefined);
  now = 6500; rpc.nativeEvent({ type: 'agent_settled' });
  const finished = await registry.detail(id);
  assert.equal(finished.snapshot.state.turnTimings['user:1'].totalMs, 1500);
  assert.equal(finished.snapshot.state.turnTimings['user:1'].endReason, 'settled');
  assert.equal(finished.snapshot.state.wait['assistant:2'], 200);
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(id, opening.snapshot.cursor, frame => frames.push(frame));
  detach();
  assert.equal(frames[0].type, 'replay');
  if (frames[0].type !== 'replay') return;
  const replayed = frames[0].events.reduce((state, entry) => reduceSessionEvent(state, entry.event), opening.snapshot.state);
  assert.deepEqual(replayed.turnTimings, finished.snapshot.state.turnTimings);
  assert.deepEqual(replayed.wait, finished.snapshot.state.wait);
});

test('prompt-to-first-body-text latency is measured once per turn and replayed, not re-timed', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  assert.deepEqual((await registry.detail(id)).snapshot.state.wait, {});
  await registry.command(id, { type: 'prompt', message: 'fixture' });
  // Native streams the user message first, which is what the live counter uses.
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 1, content: 'fixture' } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 2, content: [] } });
  process.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'done' } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'done' }] } });
  const first = await registry.detail(id);
  const key = first.snapshot.state.messages.find((entry) => entry.message.role === 'assistant')!.key;
  const measured = first.snapshot.state.wait[key];
  assert.ok(typeof measured === 'number' && measured >= 50, `expected >=50ms, got ${measured}`);
  process.nativeEvent({ type: 'agent_settled' });
  // An assistant message with no text or tool call is not an answer.
  await registry.command(id, { type: 'prompt', message: 'empty' });
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 3, content: 'empty' } });
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 4, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 4, content: [] } });
  process.nativeEvent({ type: 'agent_settled' });
  const second = await registry.detail(id);
  assert.deepEqual(Object.keys(second.snapshot.state.wait), [key], 'an empty assistant message must not record a measurement');
  // A later prompt must not overwrite the earlier turn's number.
  await registry.command(id, { type: 'prompt', message: 'again' });
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 5, content: 'again' } });
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 6, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 6, content: [{ type: 'text', text: 'second' }] } });
  const third = await registry.detail(id);
  assert.equal(third.snapshot.state.wait[key], measured, 'the earlier measurement stays frozen');
  assert.equal(Object.keys(third.snapshot.state.wait).length, 2);
});

test('thinking and tool calls do not count as an answer for the wait measurement', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'work first' });
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 1, content: 'work first' } });
  // Thinking only: the reader still has nothing to read.
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 2, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: [{ type: 'thinking', thinking: 'let me look' }] } });
  process.nativeEvent({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'true' } });
  process.nativeEvent({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [] }, isError: false });
  const during = await registry.detail(id);
  assert.deepEqual(during.snapshot.state.wait, {}, 'thinking and tool calls must not record a measurement');
  await new Promise((resolve) => setTimeout(resolve, 60));
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 3, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 3, content: [{ type: 'text', text: 'here is the answer' }] } });
  const after = await registry.detail(id);
  const key = after.snapshot.state.messages.find((entry) => entry.message.role === 'assistant'
    && Array.isArray(entry.message.content) && entry.message.content.some((raw) => typeof raw === 'object' && raw !== null && (raw as any).type === 'text'))!.key;
  const measured = after.snapshot.state.wait[key];
  assert.ok(typeof measured === 'number' && measured >= 50, `the wait must span the silent work, got ${measured}`);
});

test('switching through a non-reasoning model restores the session thinking intent', async (t) => {
  const { registry, workspace } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Round trip' });
  const level = async () => (await registry.detail(id)).snapshot.state.native.thinkingLevel;
  assert.equal(await level(), 'high');
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  assert.equal(await level(), 'off');
  // Picking the only available level on a non-reasoning model is not an intent.
  await registry.command(id, { type: 'set_thinking_level', level: 'off' });
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'reasoner' });
  assert.equal(await level(), 'high');
  // An explicit choice on a reasoning model survives the same round trip.
  await registry.command(id, { type: 'set_thinking_level', level: 'low' });
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'deep' });
  assert.equal(await level(), 'low');
});

test('new sessions default to high while reopening and cloning preserve explicit thinking choices', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace, name: 'Thinking defaults' });
  assert.equal((await registry.detail(id)).snapshot.state.native.thinkingLevel, 'high');
  await registry.command(id, { type: 'set_thinking_level', level: 'low' });
  assert.equal((await registry.detail(id)).snapshot.state.native.thinkingLevel, 'low');
  await registry.command(id, { type: 'clone' });
  assert.equal((await registry.detail(id)).snapshot.state.native.thinkingLevel, 'low');
  await registry.command(id, { type: 'new_session' });
  assert.equal((await registry.detail(id)).snapshot.state.native.thinkingLevel, 'high');
  assert.equal(processes[0].calls.filter(call => call.type === 'set_thinking_level' && call.level === 'high').length, 2);
});

test('new sessions stay on high thinking after inheriting a preferred model', async (t) => {
  const { registry, workspace } = await setup(t);
  const first = await registry.create({ cwd: workspace, name: 'First' });
  await registry.command(first.id, { type: 'set_model', provider: 'mock', modelId: 'deep' });
  // Native set_model resets thinking; the default must be applied after the switch.
  const second = await registry.create({ cwd: workspace, name: 'Second' });
  const state = (await registry.detail(second.id)).snapshot.state.native as any;
  assert.equal(state.model.id, 'deep');
  assert.equal(state.thinkingLevel, 'high');
  await registry.command(second.id, { type: 'new_session' });
  const reset = (await registry.detail(second.id)).snapshot.state.native as any;
  assert.equal(reset.model.id, 'deep');
  assert.equal(reset.thinkingLevel, 'high');
});

test('new sessions inherit the last user-selected model, across sessions and /new', async (t) => {
  const { registry, workspace, directory } = await setup(t);
  const first = await registry.create({ cwd: workspace, name: 'First' });
  assert.equal(((await registry.detail(first.id)).snapshot.state.native.model as any).id, 'reasoner');
  // A user-selected model becomes the durable preference.
  await registry.command(first.id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  assert.equal(((await registry.detail(first.id)).snapshot.state.native.model as any).id, 'plain');
  // A later session created without an explicit model inherits it.
  const second = await registry.create({ cwd: workspace, name: 'Second' });
  assert.equal(((await registry.detail(second.id)).snapshot.state.native.model as any).id, 'plain');
  // /new resets the native session but must re-apply the same preference.
  await registry.command(second.id, { type: 'new_session' });
  assert.equal(((await registry.detail(second.id)).snapshot.state.native.model as any).id, 'plain');
  // The server preference is authoritative for new sessions: a stale browser
  // hint must not override the model chosen most recently anywhere.
  const stale = await registry.create({ cwd: workspace, name: 'Stale client', model: { provider: 'mock', modelId: 'reasoner' } });
  assert.equal(((await registry.detail(stale.id)).snapshot.state.native.model as any).id, 'plain');
  // The preference survives a server restart, independent of any browser.
  const reopened = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: workspace, listNative: async () => [], processFactory: (options) => new MockPi(options) });
  const third = await reopened.create({ cwd: workspace, name: 'Third' });
  assert.equal(((await reopened.detail(third.id)).snapshot.state.native.model as any).id, 'plain');
  await reopened.shutdown();
});

test('an unavailable preferred model falls back to the native default instead of failing', async (t) => {
  const { registry, workspace, directory } = await setup(t);
  // An explicit model that is no longer configured must not fail creation.
  const { id } = await registry.create({ cwd: workspace, model: { provider: 'missing', modelId: 'gone' } });
  assert.equal(((await registry.detail(id)).snapshot.state.native.model as any).id, 'reasoner');
  // A persisted preference for a removed model must also silently fall back.
  const dataDir = path.join(directory, 'persisted');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'preferences.json'), JSON.stringify({ model: { provider: 'missing', modelId: 'gone' } }));
  const other = new SessionRegistry({ dataDir, defaultCwd: workspace, listNative: async () => [], processFactory: (options) => new MockPi(options) });
  const fresh = await other.create({ cwd: workspace });
  assert.equal(((await other.detail(fresh.id)).snapshot.state.native.model as any).id, 'reasoner');
  await other.shutdown();
});

test('resuming a transcript restores its selected model when the API reported a different model id', async (t) => {
  const { registry, workspace, directory, processes } = await setup(t);
  const nativeDirectory = path.join(directory, 'native'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendModelChange('mock', 'deep');
  native.appendThinkingLevelChange('high');
  native.appendMessage({ role: 'user', timestamp: 1, content: 'hello' });
  // Upstream proxies may answer with an id that is not configured anywhere.
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'hi' }], api: 'openai-completions', provider: 'mock', model: 'deep[1m]', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  // The mock starts on its default model, like pi falling back to settings.
  const opened = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
  const state = (await registry.detail(opened.id)).snapshot.state.native;
  assert.equal((state.model as any).id, 'deep');
  assert.equal(state.thinkingLevel, 'high');
  // The repair re-selects the model natively, so the next resume needs no repair.
  assert.equal(processes[processes.length - 1].calls.some(call => call.type === 'set_model' && call.modelId === 'deep'), true);
});

test('opening a transcript does not move it ahead of more recent conversations', async (t) => {
  const { registry, workspace, directory } = await setup(t);
  const nativeDirectory = path.join(directory, 'native'); await mkdir(nativeDirectory);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const transcript = (at: number) => {
    const native = SessionManager.create(workspace, nativeDirectory);
    native.appendMessage({ role: 'user', timestamp: at, content: 'hello' });
    native.appendMessage({ role: 'assistant', timestamp: at + 1, content: [{ type: 'text', text: 'hi' }], api: 'openai-completions', provider: 'mock', model: 'reasoner', stopReason: 'stop', usage });
    return native.getSessionFile()!;
  };
  const older = transcript(Date.parse('2026-01-01T00:00:00Z'));
  // Ordering is by creation time; keep the two headers in distinct milliseconds.
  await new Promise(resolve => setTimeout(resolve, 5));
  const newer = transcript(Date.parse('2026-02-01T00:00:00Z'));
  const recent = await registry.create({ cwd: workspace, sessionPath: newer });
  // Clicking the older conversation afterwards must not reorder the sidebar.
  const clicked = await registry.create({ cwd: workspace, sessionPath: older });
  await registry.detail(clicked.id);
  const order = (await registry.list()).map(item => item.id).filter(id => id === recent.id || id === clicked.id);
  assert.deepEqual(order, [recent.id, clicked.id]);
});

test('opening an existing native session keeps its own model rather than the preference', async (t) => {
  const { registry, workspace, processes, directory } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  await registry.command(id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  const nativeDirectory = path.join(directory, 'native'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'existing' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'answer' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const opened = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
  // The opened transcript retains pi's model for that file; the preference is not forced onto it.
  assert.equal(((await registry.detail(opened.id)).snapshot.state.native.model as any).id, 'reasoner');
  assert.equal(processes[processes.length - 1].calls.some(call => call.type === 'set_model'), false);
});

test('the model a message was last sent with becomes the default for new sessions', async (t) => {
  const { registry, workspace, directory } = await setup(t);
  const first = await registry.create({ cwd: workspace });
  await registry.command(first.id, { type: 'set_model', provider: 'mock', modelId: 'plain' });
  // An opened transcript keeps its own model (reasoner) rather than the preference.
  const nativeDirectory = path.join(directory, 'native-used'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'existing' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'answer' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const opened = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
  assert.equal(((await registry.detail(opened.id)).snapshot.state.native.model as any).id, 'reasoner');
  // Chatting there makes reasoner the most recently used model.
  await registry.command(opened.id, { type: 'prompt', message: 'continue' });
  const next = await registry.create({ cwd: workspace });
  assert.equal(((await registry.detail(next.id)).snapshot.state.native.model as any).id, 'reasoner');
});

test('a server without a preference file adopts the most recent transcript model', async (t) => {
  const { registry, workspace, directory } = await setup(t);
  const nativeDirectory = path.join(directory, 'native'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'hello' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'hi' }], api: 'openai-completions', provider: 'legacy', model: 'legacy-model', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  native.appendModelChange('legacy', 'legacy-model');
  const dataDir = path.join(directory, 'migrated');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'sessions.json'), JSON.stringify({
    version: 1,
    sessions: [{ id: 'legacy-session', cwd: workspace, name: 'Legacy', sessionFile: native.getSessionFile(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messageCount: 2 }],
    deletedPaths: [],
  }));
  const process = new MockPi({ cwd: workspace });
  process.models = [process.native.model, { provider: 'legacy', id: 'legacy-model', name: 'Legacy Model', reasoning: false, contextWindow: 100000 }];
  const migrated = new SessionRegistry({ dataDir, defaultCwd: workspace, listNative: async () => [], processFactory: () => process });
  const created = await migrated.create({ cwd: workspace });
  assert.equal(((await migrated.detail(created.id)).snapshot.state.native.model as any).id, 'legacy-model');
  await migrated.shutdown();
  assert.ok(registry);
});

test('a turn that never produces text records no measurement and leaves no baseline', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'silent turn' });
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 1, content: 'silent turn' } });
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 2, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: [{ type: 'thinking', thinking: 'thinking only' }] } });
  process.nativeEvent({ type: 'agent_end', messages: [{ role: 'assistant', timestamp: 2, content: [{ type: 'thinking', thinking: 'thinking only' }] }] });
  process.nativeEvent({ type: 'agent_settled' });
  const silent = await registry.detail(id);
  assert.deepEqual(silent.snapshot.state.wait, {}, 'a turn with no answer text must not record a measurement');
  // The unmeasured baseline must be discarded, not carried into the next turn.
  await new Promise((resolve) => setTimeout(resolve, 80));
  await registry.command(id, { type: 'prompt', message: 'real turn' });
  process.nativeEvent({ type: 'message_start', message: { role: 'user', timestamp: 3, content: 'real turn' } });
  process.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 4, content: [] } });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 4, content: [{ type: 'text', text: 'answered' }] } });
  const real = await registry.detail(id);
  const key = real.snapshot.state.messages.find((entry) => entry.message.role === 'assistant'
    && Array.isArray(entry.message.content) && entry.message.content.some((raw) => typeof raw === 'object' && raw !== null && (raw as any).type === 'text'))!.key;
  const measured = real.snapshot.state.wait[key];
  assert.ok(typeof measured === 'number' && measured < 60, `a fresh turn must not inherit the previous turn's elapsed time, got ${measured}`);
});

test('deletion revokes only target previews and preserves workspace and other conversations', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const a = await registry.create({ cwd: workspace, name: 'delete A' });
  const b = await registry.create({ cwd: workspace, name: 'keep B' });
  await writeFile(path.join(workspace, 'index.html'), '<h1>source</h1>');
  processes[0].nativeEvent({ type: 'tool_execution_start', toolCallId: 'preview', toolName: 'write', args: { path: 'index.html', content: '<h1>A</h1>' } });
  processes[0].nativeEvent({ type: 'tool_execution_end', toolCallId: 'preview', toolName: 'write', isError: false, result: { content: [] } });
  const url = (await registry.previews(a.id)).previews[0].url;
  const [, , session, artifact, secret, asset] = url.split('/');
  assert.ok(await registry.previewAsset(session, artifact, secret, asset));
  assert.deepEqual((await registry.deleteSession(a.id)).deletedIds, [a.id]);
  assert.equal(await registry.previewAsset(session, artifact, secret, asset), undefined);
  await assert.rejects(registry.detail(a.id), /Session not found/);
  assert.deepEqual((await registry.list()).map(item => item.id), [b.id]);
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(path.join(workspace, 'index.html'), 'utf8'), '<h1>source</h1>');
});

test('project deletion rejects a running conversation without deleting idle siblings', async (t) => {
  const { registry, workspace } = await setup(t);
  const a = await registry.create({ cwd: workspace });
  const b = await registry.create({ cwd: workspace });
  await registry.command(b.id, { type: 'prompt', message: 'running' });
  await assert.rejects(registry.deleteProject(workspace), /请先停止/);
  assert.equal((await registry.list()).length, 2);
  await registry.command(b.id, { type: 'abort' });
  const result = await registry.deleteProject(workspace);
  assert.deepEqual(new Set(result.deletedIds), new Set([a.id, b.id]));
  assert.equal((await registry.list()).length, 0);
});

test('deleted native conversations stay deleted after a registry restart', async (t) => {
  const { directory, workspace } = await setup(t);
  const nativeDirectory = path.join(directory, 'offline'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'offline record' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'saved' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const transcript = native.getSessionFile();
  assert.equal(existsSync(transcript!), true, 'the fixture transcript is really on disk');
  const options = { dataDir: path.join(directory, 'deleted-native'), defaultCwd: workspace, listNative: () => SessionManager.listAll(nativeDirectory) };
  const registry = new SessionRegistry(options);
  const listed = await registry.list(); assert.equal(listed.length, 1);
  await registry.deleteSession(listed[0].id); await registry.shutdown();
  // Permanent: the transcript itself is gone, so even a native re-scan stays clean.
  assert.equal(existsSync(transcript!), false);
  const reopened = new SessionRegistry(options);
  assert.equal((await reopened.list()).length, 0);
  await reopened.shutdown();
});

test('projects native current context separately for sessions and refreshes at message and compaction boundaries', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const first = await registry.create({ cwd: workspace });
  const second = await registry.create({ cwd: workspace });
  processes[0].contextTokens = 24000;
  processes[1].contextTokens = 7000;
  // Opening history returns its current snapshot immediately. An explicit
  // metadata refresh (or the subsequent stream event) supplies newer stats.
  await registry.metadata(first.id);
  await registry.metadata(second.id);
  assert.equal((await registry.detail(first.id)).snapshot.state.contextUsage?.tokens, 24000);
  assert.equal((await registry.detail(second.id)).snapshot.state.contextUsage?.tokens, 7000);
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(first.id, undefined, frame => frames.push(frame));
  processes[0].contextTokens = 32000;
  processes[0].nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 123, content: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(frames.some(frame => frame.type === 'event' && frame.event.type === 'context_usage' && (frame.event.usage as any)?.tokens === 32000));
  processes[0].contextTokens = null;
  processes[0].nativeEvent({ type: 'compaction_start' });
  processes[0].nativeEvent({ type: 'compaction_end' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await registry.detail(first.id)).snapshot.state.contextUsage?.tokens, null);
  assert.equal((await registry.detail(second.id)).snapshot.state.contextUsage?.tokens, 7000);
  detach();
});

test('real native RPC reports latest context usage and unknown usage after saved compaction', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-native-context-'));
  const workspace = path.join(directory, 'workspace');
  const agentDir = path.join(directory, 'agent');
  await mkdir(workspace, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'offline-fixture',
    models: [{ id: 'fixture', name: 'Offline context fixture', contextWindow: 100000, maxTokens: 8192 }],
  } } }));
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture' }));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  env.PATH = process.env.PATH; env.TMPDIR = directory; env.PI_OFFLINE = 'true'; env.AWS_EC2_METADATA_DISABLED = 'true';
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: workspace, agentDir, env });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  for (const compacted of [false, true]) {
    const native = SessionManager.create(workspace, path.join(agentDir, compacted ? 'compacted' : 'full'));
    const first = native.appendMessage({ role: 'user', timestamp: 1, content: 'Stored question' });
    for (const timestamp of [2, 3]) native.appendMessage({ role: 'assistant', timestamp, content: [{ type: 'text', text: 'Stored answer' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 40, totalTokens: 460, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    if (compacted) native.appendCompaction('Earlier work summarized.', first, 460);
    const session = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
    const detail = await registry.detail(session.id);
    assert.equal(detail.snapshot.state.native.autoCompactionEnabled, true);
    assert.equal(detail.snapshot.state.contextUsage?.contextWindow, 100000);
    assert.equal(detail.snapshot.state.contextUsage?.tokens, compacted ? null : 460);
    assert.equal(detail.snapshot.state.contextUsage?.percent, compacted ? null : 0.45999999999999996);
    if (compacted) {
      // Already-compacted history fails before any provider call, but native
      // manual compaction must still announce its lifecycle to every client.
      const frames: StreamFrame[] = [];
      const detach = await registry.subscribe(session.id, undefined, frame => frames.push(frame));
      const response = await registry.command(session.id, { type: 'compact' });
      assert.equal(response.success, false);
      assert.ok(frames.some(frame => frame.type === 'event' && frame.event.type === 'compaction_start' && frame.event.reason === 'manual'));
      assert.ok(frames.some(frame => frame.type === 'event' && frame.event.type === 'compaction_end' && frame.event.reason === 'manual'));
      assert.equal((await registry.detail(session.id)).snapshot.state.activity.compaction, false);
      detach();
    }
  }
});

test('creation progress tracks real work, remains per request, and waits for native readiness', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const firstId = 'creation-progress-first';
  const secondId = 'creation-progress-second';
  const store = (registry as any).workspaces;
  const originalCopy = store.prepareOutput.bind(store);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let copying!: () => void;
  const reachedCopy = new Promise<void>(resolve => { copying = resolve; });
  let first = true;
  store.prepareOutput = async (...args: unknown[]) => {
    if (first) {
      first = false;
      assert.equal(registry.creationProgress(firstId).stage, 'preparing');
      copying();
      await blocked;
    }
    return originalCopy(...args);
  };
  let settled = false;
  const pending = registry.create({ cwd: workspace, creationId: firstId, name: 'One' }).finally(() => { settled = true; });
  assert.equal(registry.creationProgress(firstId).stage, 'validating');
  await reachedCopy;
  await assert.rejects(registry.create({ cwd: workspace, creationId: firstId }), /already used/);
  await registry.create({ cwd: workspace, creationId: secondId });
  assert.equal(registry.creationProgress(secondId).stage, 'ready');
  assert.equal(registry.creationProgress(firstId).stage, 'preparing');
  assert.equal(settled, false);
  release();
  await pending;
  assert.equal(registry.creationProgress(firstId).stage, 'ready');
  assert.equal(processes[1].calls.filter(call => call.type === 'set_session_name').length, 1);
  assert.equal(processes[1].calls.filter(call => call.type === 'get_session_stats').length, 1);
});

test('invalid creation requests fail with isolated progress and validated IDs', async (t) => {
  const { registry, workspace } = await setup(t);
  await assert.rejects(registry.create({ cwd: workspace, creationId: '../invalid' }), /Invalid creation ID/);
  await assert.rejects(registry.create({ cwd: '/missing-pi-web-project', creationId: 'creation-failure-test' }));
  assert.equal(registry.creationProgress('creation-failure-test').stage, 'failed');
  assert.throws(() => registry.creationProgress('unknown-creation-id'), /not found/);
});

test('opening an idle transcript returns its history at once while pi starts in the background', async (t) => {
  const { registry, workspace, directory, processes } = await setup(t);
  const nativeDirectory = path.join(directory, 'native-preview'); await mkdir(nativeDirectory);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'preview question' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'preview answer' }], api: 'openai-completions', provider: 'mock', model: 'reasoner', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const opened = await registry.create({ cwd: workspace, sessionPath: native.getSessionFile()! });
  await registry.close(opened.id);
  const started = processes.length;
  const opening = await registry.opening(opened.id, 60);
  assert.equal(opening.preview, true);
  assert.equal(opening.snapshot.type, 'snapshot');
  assert.deepEqual(opening.snapshot.type === 'snapshot' && opening.snapshot.state.messages.map(entry => String(entry.message.role)), ['user', 'assistant']);
  // The stream waits for startup and replaces the preview with the live journal.
  const frames: StreamFrame[] = [];
  const detach = await registry.subscribe(opened.id, opening.snapshot.cursor, frame => frames.push(frame));
  // pi was started once, in the background, by the opening request.
  assert.equal(processes.length, started + 1);
  assert.equal(frames[0].type, 'snapshot');
  assert.notEqual((frames[0] as { cursor: { epoch: string } }).cursor.epoch, opening.snapshot.cursor.epoch);
  // Once running, opening uses the live journal again.
  assert.equal((await registry.opening(opened.id, 60)).preview, undefined);
  detach();
});

const RATE_LIMIT_ERROR = '429 {"error":{"message":"group requests-per-minute limit exceeded","type":"rate_limit_exceeded"},"type":"error"}';
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const continues = (process: MockPi) => process.calls.filter((command) => command.type === 'prompt' && command.message === '继续').length;

test('a rate-limited retry keeps native backoff and never sends an automatic prompt', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'build it' });
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 2, content: [], stopReason: 'error', errorMessage: RATE_LIMIT_ERROR } });
  process.nativeEvent({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: RATE_LIMIT_ERROR }], willRetry: true });
  process.nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: RATE_LIMIT_ERROR });
  await tick();
  assert.equal(process.calls.filter((command) => command.type === 'abort_retry').length, 0, 'pi backoff retry is preserved');
  assert.equal(continues(process), 0, 'nothing is sent before the run settles');
  process.nativeEvent({ type: 'auto_retry_end', success: true, attempt: 1 });
  process.nativeEvent({ type: 'agent_settled' });
  await tick();
  assert.equal(continues(process), 0);
});

test('rate limit with auto-retry disabled does not send a continuation', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'build it' });
  process.nativeEvent({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: RATE_LIMIT_ERROR }], willRetry: false });
  process.nativeEvent({ type: 'agent_settled' });
  await tick();
  assert.equal(continues(process), 0);
  assert.equal(process.calls.filter((command) => command.type === 'abort_retry').length, 0);
});

test('a user stop during a rate-limit retry does not send a continuation', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'build it' });
  process.nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: RATE_LIMIT_ERROR });
  await registry.stop(id);
  process.nativeEvent({ type: 'agent_settled' });
  await tick();
  assert.equal(continues(process), 0);
});

test('other transient errors keep pi native retry', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'build it' });
  process.nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded_error: Overloaded' });
  process.nativeEvent({ type: 'agent_settled' });
  await tick();
  assert.equal(process.calls.filter((command) => command.type === 'abort_retry').length, 0);
  assert.equal(continues(process), 0);
});

test('repeated rate limits never inject continuation prompts', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const { id } = await registry.create({ cwd: workspace });
  const process = processes[0];
  await registry.command(id, { type: 'prompt', message: 'build it' });
  for (let round = 0; round < 7; round++) {
    process.nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: RATE_LIMIT_ERROR });
    process.nativeEvent({ type: 'agent_settled' });
    await tick();
  }
  assert.equal(continues(process), 0);
  assert.equal(process.calls.filter((command) => command.type === 'abort_retry').length, 0);
  // A successful response must not enable automatic continuations either.
  process.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 9, content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } });
  process.nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: RATE_LIMIT_ERROR });
  process.nativeEvent({ type: 'agent_settled' });
  await tick();
  assert.equal(continues(process), 0);
});

test('bulk delete removes only the listed conversations and refuses an empty request', async (t) => {
  const { registry, workspace } = await setup(t);
  const keep = await registry.create({ cwd: workspace, name: 'Real work' });
  const first = await registry.create({ cwd: workspace, name: 'Draft one' });
  const second = await registry.create({ cwd: workspace, name: 'Draft two' });

  await assert.rejects(registry.deleteSessions([]), /at least one conversation id/i);
  await assert.rejects(registry.deleteSessions(['missing-id']), /not found/i);

  const { deletedIds } = await registry.deleteSessions([first.id, second.id, first.id]);
  assert.deepEqual([...new Set(deletedIds)].sort(), [first.id, second.id].sort(), 'duplicate ids collapse into one deletion');
  assert.deepEqual((await registry.list()).map(item => item.id), [keep.id]);
});

test('permanent delete removes the transcript file and refuses running conversations', async (t) => {
  const { registry, workspace, processes } = await setup(t);
  const busy = await registry.create({ cwd: workspace, name: 'Working' });
  await registry.command(busy.id, { type: 'prompt', message: 'go' });
  processes[0].nativeEvent({ type: 'agent_start' });
  await tick();
  await assert.rejects(() => registry.deleteSession(busy.id), /先停止正在运行的对话/);
});

test('deleting a conversation erases its native transcript instead of hiding it', async (t) => {
  const { directory } = await setup(t);
  const nativeDirectory = path.join(directory, 'native'); await mkdir(nativeDirectory);
  const workspace = path.join(directory, 'transcripts'); await mkdir(workspace);
  const native = SessionManager.create(workspace, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'only line' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'ok' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const transcript = native.getSessionFile();
  assert.equal(typeof transcript, 'string');
  assert.equal(existsSync(transcript!), true, 'the fixture transcript is really on disk');

  const dataDir = path.join(directory, 'permanent-data');
  await mkdir(dataDir, { recursive: true });
  const createdAt = new Date().toISOString();
  await writeFile(path.join(dataDir, 'sessions.json'), JSON.stringify({
    version: 1,
    sessions: [{ id: 'saved-draft', cwd: workspace, name: 'Draft', sessionFile: transcript, createdAt, updatedAt: createdAt, messageCount: 2 }],
    deletedPaths: [],
  }));
  const process = new MockPi({ cwd: workspace });
  const local = new SessionRegistry({ dataDir, defaultCwd: workspace, listNative: async () => [], processFactory: () => process });
  assert.equal((await local.list()).length, 1);

  await local.deleteSession('saved-draft');
  assert.equal(existsSync(transcript!), false, 'the file is gone, so a rebuilt index cannot bring it back');
  assert.deepEqual(await local.list(), []);
  await local.shutdown();
});
