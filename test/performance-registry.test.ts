import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';
import { performancePolicy } from '../server/performance-policy.js';
import type { StreamFrame } from '../shared/web-protocol.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';

async function setup(t: { after(fn: () => Promise<void>): void }, extra: RegistryOptions = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-performance-registry-')), workspace = path.join(directory, 'workspace'); await mkdir(workspace);
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: workspace, prewarmIdle: false,
    idleTimeoutMs: 45 * 60000, listNative: async () => [], availableMemory: () => 8 * 1024 ** 3,
    processRss: () => 256 * 1024 ** 2, ...extra,
    processFactory: options => { const p = new MockPi(options); processes.push(p); return p; } });
  t.after(async () => { await registry.shutdown(); await rm(directory, { recursive: true, force: true }); });
  const reap = () => (registry as unknown as { reapIdleSessions(): void }).reapIdleSessions();
  return { registry, workspace, processes, directory, reap };
}

test('warm session count evicts LRU, not a recently used or watched session', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const f = await setup(t, { idleSessionLimit: 2 });
  const a = await f.registry.create({ cwd: f.workspace }); now += 1000;
  await f.registry.create({ cwd: f.workspace }); now += 1000;
  const c = await f.registry.create({ cwd: f.workspace });
  await f.registry.metadata(a.id); // a becomes MRU, b is now oldest.
  now += 6000; f.reap();
  assert.equal(f.processes[0].closedCount, 0); assert.equal(f.processes[1].closedCount, 1); assert.equal(f.processes[2].closedCount, 0);
  await f.registry.detail(c.id); assert.equal(f.processes.length, 3);
  const detach = await f.registry.subscribe(a.id, undefined, () => {});
  assert.equal(f.registry.performanceStats().processes.idle, 1); detach();
});

test('opening grace prevents budget eviction before a WebSocket attaches', async t => {
  const f = await setup(t, { idleSessionLimit: 0 }); const session = await f.registry.create({ cwd: f.workspace });
  f.reap(); assert.equal(f.processes[0].closedCount, 0);
  const detach = await f.registry.subscribe(session.id, undefined, () => {}); f.reap(); assert.equal(f.processes[0].closedCount, 0); detach();
});

test('high-memory retains a settled session across a 70-minute absence and expires it after two hours', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const policy = performancePolicy('high-memory');
  const f = await setup(t, { ...policy, performanceMode: policy.mode, prewarmIdle: false });
  const { id } = await f.registry.create({ cwd: f.workspace });
  now += 70 * 60000; f.reap();
  await f.registry.metadata(id);
  assert.equal(f.processes.length, 1); assert.equal(f.processes[0].closedCount, 0);
  now += 121 * 60000; f.reap();
  assert.equal(f.processes[0].closedCount, 1);
  await f.registry.metadata(id); assert.equal(f.processes.length, 2);
});

test('high-memory keeps a requested project warm beyond ten minutes and expires it after thirty', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const policy = performancePolicy('high-memory');
  const f = await setup(t, { ...policy, prewarmIdle: false });
  await f.registry.prewarm(f.workspace);
  t.mock.timers.tick(11 * 60000);
  assert.equal(f.registry.performanceStats().processes.prewarmed, 1);
  t.mock.timers.tick(20 * 60000);
  assert.equal(f.registry.performanceStats().processes.prewarmed, 0);
});

test('warm RSS budget discards spares before useful existing sessions', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const f = await setup(t, { warmProcessBudgetBytes: 768 * 1024 ** 2, prewarmLimit: 2 });
  await f.registry.create({ cwd: f.workspace });
  const other = path.join(f.directory, 'other'); await mkdir(other);
  assert.equal((await f.registry.prewarm(other)).prewarming, true);
  await f.registry.create({ cwd: f.workspace }); await f.registry.create({ cwd: f.workspace });
  now += 6000; f.reap();
  assert.equal(f.registry.performanceStats().processes.prewarmed, 0);
  assert.equal(f.processes[1].closedCount, 1); // The spare, not one of the three sessions.
  assert.equal(f.processes[0].closedCount, 0); assert.equal(f.processes[2].closedCount, 0); assert.equal(f.processes[3].closedCount, 0);
  assert.equal((await f.registry.prewarm(other)).prewarming, false);
});

test('memory pressure releases caches/unwatched idle processes but never active work or dialogs', async t => {
  let now = Date.now(), available = 8 * 1024 ** 3; t.mock.method(Date, 'now', () => now);
  const f = await setup(t, { minAvailableMemoryBytes: 1024 ** 3, availableMemory: () => available });
  const sessions = []; for (let i = 0; i < 6; i++) sessions.push(await f.registry.create({ cwd: f.workspace }));
  const detach = await f.registry.subscribe(sessions[0].id, undefined, () => {});
  await f.registry.command(sessions[1].id, { type: 'prompt', message: 'work' });
  f.processes[2].nativeEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 60000 });
  f.processes[3].nativeEvent({ type: 'extension_ui_request', id: 'dialog', method: 'confirm', title: 'confirm', message: 'Continue?' });
  f.processes[4].nativeEvent({ type: 'compaction_start', reason: 'manual' });
  assert.ok(f.registry.performanceStats().replay.estimatedBytes > 0);
  now += 6000; available = 100 * 1024 ** 2; f.reap();
  assert.deepEqual(f.processes.map(p => p.closedCount), [0, 0, 0, 0, 0, 1]);
  assert.equal(f.registry.performanceStats().replay.estimatedBytes, 0);
  assert.equal(f.registry.performanceStats().memoryPressure, true);
  assert.equal((await f.registry.prewarm(f.workspace)).prewarming, false);
  const catchup: StreamFrame[] = []; const detachAgain = await f.registry.subscribe(sessions[0].id, undefined, frame => catchup.push(frame));
  assert.equal(catchup[0].type, 'snapshot'); detachAgain(); detach();
});

test('cold opening reuses native context, isolates caller mutations, and invalidates external appends', async t => {
  const f = await setup(t);
  const native = SessionManager.create(f.workspace, path.join(f.directory, 'native'));
  native.appendMessage({ role: 'user', timestamp: 1, content: 'original cached question' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'cached answer' }], api: 'openai-completions', provider: 'mock', model: 'reasoner', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const { id } = await f.registry.create({ cwd: f.workspace, sessionPath: native.getSessionFile()! });
  await f.registry.close(id);
  const first = await f.registry.opening(id, 60);
  assert.equal(first.preview, true);
  assert.equal(first.snapshot.type, 'snapshot');
  if (first.snapshot.type === 'snapshot') first.snapshot.state.messages[0].message.content = 'caller mutation';
  await f.registry.detail(id); await f.registry.close(id);
  const second = await f.registry.opening(id, 60);
  assert.equal(second.snapshot.type, 'snapshot');
  if (second.snapshot.type === 'snapshot') assert.equal(second.snapshot.state.messages[0].message.content, 'original cached question');
  assert.ok(f.registry.performanceStats().transcriptCache.hits >= 2);
  await f.registry.detail(id); await f.registry.close(id);
  const misses = f.registry.performanceStats().transcriptCache.misses;
  native.appendMessage({ role: 'user', timestamp: 3, content: 'external CLI append' });
  const third = await f.registry.opening(id, 60);
  if (third.snapshot.type === 'snapshot') assert.equal(third.snapshot.state.messages.at(-1)?.message.content, 'external CLI append');
  assert.equal(f.registry.performanceStats().transcriptCache.misses, misses + 1);
  await f.registry.detail(id);
});

test('bootstrap advertises cache policy only after authentication; closing releases shared replay ownership', async t => {
  const high = performancePolicy('high-memory'), f = await setup(t, { ...high, performanceMode: high.mode, prewarmIdle: false });
  assert.equal(f.registry.bootstrap(true).browserCache, undefined);
  assert.deepEqual(f.registry.bootstrap(false).browserCache, high.browserCache);
  const { id } = await f.registry.create({ cwd: f.workspace }); assert.ok(f.registry.performanceStats().replay.journals > 0);
  await f.registry.close(id); assert.equal(f.registry.performanceStats().replay.journals, 0);
});
