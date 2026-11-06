import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { SessionInfo } from '@earendil-works/pi-coding-agent';
import { SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

function info(id: string, cwd: string, text = 'needle in the transcript'): SessionInfo {
  return { id, path: path.join(cwd, `${id}.jsonl`), cwd, name: id, created: new Date(1), modified: new Date(2), messageCount: 2, firstMessage: 'question', allMessagesText: text };
}

async function fixture(t: TestContext, options: Pick<RegistryOptions, 'listNative' | 'sessionListCacheTtlMs'>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-list-cache-test-'));
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ ...options, defaultCwd: root, dataDir: path.join(root, 'data'), processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
  t.after(async () => { await registry.shutdown(); await rm(root, { recursive: true, force: true }); });
  return { registry, root, processes };
}

test('list coalesces concurrent queries and reuses the full-text index without sharing summaries', async t => {
  let scans = 0;
  let release!: (sessions: SessionInfo[]) => void;
  const pending = new Promise<SessionInfo[]>(resolve => { release = resolve; });
  const { registry, root } = await fixture(t, { listNative: () => { scans++; return pending; } });
  const all = registry.list();
  const match = registry.list('needle');
  const absent = registry.list('absent');
  assert.equal(scans, 1);
  release([info('native', root)]);
  const [a, b, c] = await Promise.all([all, match, absent]);
  assert.equal(a.length, 1); assert.equal(b.length, 1); assert.equal(c.length, 0);
  a[0].name = 'mutated by caller';
  assert.equal((await registry.list())[0].name, 'native');
  assert.equal(scans, 1);
});

test('TTL observes external CLI changes after expiry and zero TTL disables reuse', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let scans = 0;
  let source: SessionInfo[] = [];
  const { registry, root } = await fixture(t, { sessionListCacheTtlMs: 20, listNative: async () => { scans++; return source; } });
  assert.deepEqual(await registry.list(), []);
  source = [info('external', root)];
  now += 19;
  assert.deepEqual(await registry.list(), []);
  now++;
  assert.equal((await registry.list())[0].id, 'external');
  assert.equal(scans, 2);
  let uncachedScans = 0;
  const uncached = await fixture(t, { sessionListCacheTtlMs: 0, listNative: async () => { uncachedScans++; return []; } });
  await uncached.registry.list(); await uncached.registry.list();
  assert.equal(uncachedScans, 2);
});

test('a failed shared scan is retried rather than cached', async t => {
  let scans = 0;
  const { registry } = await fixture(t, { listNative: async () => { if (++scans === 1) throw new Error('temporary scan failure'); return []; } });
  const failed = await Promise.allSettled([registry.list(), registry.list('needle')]);
  assert.ok(failed.every(result => result.status === 'rejected'));
  assert.equal(scans, 1);
  assert.deepEqual(await registry.list(), []);
  assert.equal(scans, 2);
});

test('create, rename and delete invalidate an otherwise fresh index', async t => {
  let scans = 0;
  const { registry, root } = await fixture(t, { listNative: async () => { scans++; return []; } });
  await registry.list();
  const { id } = await registry.create({ cwd: root, name: 'before' });
  assert.equal((await registry.list())[0].name, 'before');
  assert.equal(scans, 2);
  await registry.command(id, { type: 'set_session_name', name: 'after' });
  assert.equal((await registry.list('after'))[0].id, id);
  assert.deepEqual(await registry.list('before'), []);
  assert.equal(scans, 3);
  await registry.deleteSession(id);
  assert.deepEqual(await registry.list(), []);
  assert.ok(scans > 3);
});

test('old scans cannot overwrite a mutation or return their obsolete index to waiters', async t => {
  let scans = 0;
  let release!: (sessions: SessionInfo[]) => void;
  const pending = new Promise<SessionInfo[]>(resolve => { release = resolve; });
  let current: SessionInfo[] = [];
  const { registry, root } = await fixture(t, { listNative: async () => ++scans === 1 ? pending : current });
  const oldList = registry.list();
  const created = await registry.create({ cwd: root, name: 'created during scan' });
  current = [info('current', root)];
  assert.deepEqual(new Set((await registry.list()).map(item => item.id)), new Set(['current', created.id]));
  release([info('obsolete', root)]);
  assert.deepEqual(new Set((await oldList).map(item => item.id)), new Set(['current', created.id]));
  assert.equal(scans, 2);
  assert.deepEqual(await registry.list('obsolete'), []);
});

test('completed messages refresh full-text search and live activity stays current', async t => {
  let scans = 0;
  let source: SessionInfo[] = [];
  const { registry, root, processes } = await fixture(t, { listNative: async () => { scans++; return source; } });
  const { id } = await registry.create({ cwd: root });
  source = [info('external', root, 'earlier text')];
  await registry.list();
  source = [info('external', root, 'new searchable answer')];
  assert.deepEqual(await registry.list('searchable'), []);
  await registry.command(id, { type: 'prompt', message: 'fixture' });
  assert.equal((await registry.list()).find(item => item.id === id)?.busy, true);
  processes[0].nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 3, content: [{ type: 'text', text: 'new searchable answer' }] } });
  assert.equal((await registry.list('searchable'))[0].id, 'external');
  await registry.command(id, { type: 'abort' });
  assert.equal((await registry.list()).find(item => item.id === id)?.busy, false);
  assert.ok(scans >= 3);
});

test('project deletion discovers externally created sessions even during cache lifetime', async t => {
  let source: SessionInfo[] = [];
  const { registry, root } = await fixture(t, { listNative: async () => source });
  assert.deepEqual(await registry.list(), []);
  source = [info('external', root)];
  assert.deepEqual((await registry.deleteProject(root)).deletedIds, ['external']);
  assert.deepEqual(await registry.list(), []);
});
