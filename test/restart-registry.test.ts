import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionRegistry } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

async function fixture(t: { after(fn: () => Promise<void>): void }, onRestart?: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-restart-'));
  const workspace = path.join(directory, 'project');
  await mkdir(workspace);
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ prewarmIdle: false, dataDir: path.join(directory, 'data'), listNative: async () => [], onRestart,
    restartEnv: { PI_WEB_RESTART_TEST: 'configured' }, restartInstruction: 'Request restart, finish your summary, then settle.',
    processFactory: options => { const process = new MockPi(options); processes.push(process); return process; },
  });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  return { registry, processes, workspace, directory };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 120; i++) { if (predicate()) return; await delay(50); }
  assert.fail('Timed out waiting for deferred restart');
}

test('restart permits an uncreated native transcript for an empty session', async t => {
  let restarted = false;
  const { registry, processes, workspace, directory } = await fixture(t, async () => { restarted = true; });
  await registry.create({ cwd: workspace });
  processes[0].native.sessionFile = path.join(directory, 'uncreated', 'empty.jsonl');
  registry.requestRestart();
  await until(() => restarted || registry.restartStatus().state === 'failed');
  assert.equal(registry.restartStatus().state, 'restarting');
  assert.equal(restarted, true);
});

test('restart rejects an unpersisted user-only native transcript', async t => {
  let restarted = false;
  const { registry, processes, workspace, directory } = await fixture(t, async () => { restarted = true; });
  await registry.create({ cwd: workspace });
  processes[0].native.sessionFile = path.join(directory, 'uncreated', 'user-only.jsonl');
  processes[0].messages = [{ role: 'user', content: 'cancelled before model reply', timestamp: 1 }];
  registry.requestRestart();
  await until(() => restarted || registry.restartStatus().state === 'failed');
  assert.equal(registry.restartStatus().state, 'failed');
  assert.match(registry.restartStatus().error!, /ENOENT/);
  assert.equal(restarted, false);
});

test('restart rejects a missing native transcript containing an assistant response', async t => {
  let restarted = false;
  const { registry, processes, workspace, directory } = await fixture(t, async () => { restarted = true; });
  await registry.create({ cwd: workspace });
  processes[0].native.sessionFile = path.join(directory, 'missing.jsonl');
  processes[0].messages = [{ role: 'assistant', content: [{ type: 'text', text: 'finished' }], timestamp: 1 }];
  registry.requestRestart();
  await until(() => restarted || registry.restartStatus().state === 'failed');
  assert.equal(registry.restartStatus().state, 'failed');
  assert.match(registry.restartStatus().error!, /ENOENT/);
  assert.equal(restarted, false);
});

test('restart request is immediate/idempotent and waits for every session to settle and final transcript persistence', async t => {
  let restarted = 0;
  const { registry, processes, workspace, directory } = await fixture(t, async () => {
    const index = JSON.parse(await readFile(path.join(directory, 'data', 'sessions.json'), 'utf8'));
    assert.equal(index.sessions[0].messageCount, 1);
    assert.equal(await readFile(transcript, 'utf8'), 'final response persisted');
    restarted++;
  });
  const a = await registry.create({ cwd: workspace });
  const b = await registry.create({ cwd: workspace });
  const transcript = path.join(directory, 'final.jsonl');
  await writeFile(transcript, 'final response persisted');
  processes[0].native.sessionFile = transcript;
  await registry.command(a.id, { type: 'prompt', message: 'deploy' });
  await registry.command(b.id, { type: 'prompt', message: 'other task' });
  assert.equal(registry.requestRestart().state, 'pending');
  assert.equal(registry.requestRestart().busySessions, 2);
  await delay(1400);
  assert.equal(restarted, 0);
  processes[0].messages = [{ role: 'assistant', timestamp: 123, content: [{ type: 'text', text: 'Completed.' }] }];
  processes[0].native.isStreaming = false;
  processes[0].nativeEvent({ type: 'agent_settled' });
  await delay(1400);
  assert.equal(restarted, 0);
  processes[1].native.isStreaming = false;
  processes[1].nativeEvent({ type: 'agent_settled' });
  await until(() => restarted === 1);
  assert.equal(registry.restartStatus().state, 'restarting');
  await assert.rejects(registry.command(a.id, { type: 'prompt', message: 'too late' }), /restarting/);
  assert.equal(registry.requestRestart().state, 'restarting');
  assert.equal(restarted, 1);
});

test('late new work resets idle grace and queued/native tool activity blocks restart', async t => {
  let restarted = false;
  const { registry, processes, workspace } = await fixture(t, async () => { restarted = true; });
  const { id } = await registry.create({ cwd: workspace });
  registry.requestRestart();
  await delay(650);
  await registry.command(id, { type: 'prompt', message: 'late task' });
  await delay(800);
  assert.equal(restarted, false);
  processes[0].native.isStreaming = false;
  processes[0].nativeEvent({ type: 'agent_settled' });
  processes[0].nativeEvent({ type: 'queue_update', steering: [], followUp: ['next'] });
  await delay(1400);
  assert.equal(restarted, false);
  processes[0].nativeEvent({ type: 'queue_update', steering: [], followUp: [] });
  processes[0].nativeEvent({ type: 'tool_execution_start', toolCallId: 'tool', toolName: 'bash', args: {} });
  await delay(1400);
  assert.equal(restarted, false);
  processes[0].nativeEvent({ type: 'tool_execution_end', toolCallId: 'tool', result: {}, isError: false });
  await until(() => restarted);
});

test('final native barrier seals new requests; restart failure unlocks work and permits retry', async t => {
  let attempts = 0;
  const { registry, processes, workspace } = await fixture(t, async () => { if (++attempts === 1) throw new Error('fixture restart failure'); });
  const { id } = await registry.create({ cwd: workspace });
  assert.match(processes[0].receivedOptions.appendSystemPrompt!, /finish your summary/);
  assert.equal(processes[0].receivedOptions.env!.PI_WEB_RESTART_TEST, 'configured');
  const original = processes[0].request.bind(processes[0]);
  let barrierSeen = false;
  processes[0].request = async command => {
    if (command.type === 'get_messages') {
      barrierSeen = true;
      await assert.rejects(registry.create({ cwd: workspace }), /restarting/);
    }
    return original(command);
  };
  registry.requestRestart();
  await until(() => registry.restartStatus().state === 'failed');
  assert.ok(barrierSeen);
  assert.match(registry.restartStatus().error!, /fixture/);
  await registry.command(id, { type: 'set_session_name', name: 'still usable' });
  registry.requestRestart();
  await until(() => attempts === 2);
  assert.equal(registry.restartStatus().state, 'restarting');
});

test('pending restart waits for in-flight commands even without busy events', async t => {
  let restarted = false;
  const { registry, processes, workspace } = await fixture(t, async () => { restarted = true; });
  const { id } = await registry.create({ cwd: workspace });
  const original = processes[0].request.bind(processes[0]);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  processes[0].request = async command => {
    if (command.type === 'bash') await blocked;
    return original(command);
  };
  const command = registry.command(id, { type: 'bash', command: 'fixture' });
  registry.requestRestart();
  await delay(1500);
  assert.equal(restarted, false);
  release();
  await command;
  await until(() => restarted);
});

test('unsupported restart is explicit and shutdown cancels pending timer', async t => {
  const unsupported = await fixture(t);
  assert.equal(unsupported.registry.restartStatus().supported, false);
  assert.throws(() => unsupported.registry.requestRestart(), /not configured/);
  let restarted = false;
  const { registry } = await fixture(t, async () => { restarted = true; });
  registry.requestRestart();
  await registry.shutdown();
  await delay(1500);
  assert.equal(restarted, false);
});

test('native activity arriving during the final persistence barrier cancels restart sealing', async t => {
  let restarted = false;
  const { registry, processes, workspace } = await fixture(t, async () => { restarted = true; });
  const { id } = await registry.create({ cwd: workspace });
  const original = processes[0].request.bind(processes[0]);
  let injected = false;
  processes[0].request = async command => {
    if (command.type === 'get_messages' && !injected) {
      injected = true;
      processes[0].native.isStreaming = true;
      processes[0].nativeEvent({ type: 'agent_start' });
    }
    return original(command);
  };
  registry.requestRestart();
  await until(() => injected);
  await delay(100);
  assert.equal(registry.restartStatus().state, 'pending');
  assert.equal(restarted, false);
  // The aborted barrier must unlock commands so the existing work can finish.
  await registry.command(id, { type: 'abort' });
  await until(() => restarted);
});
