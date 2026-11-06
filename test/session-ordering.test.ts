import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionManager, type SessionInfo } from '@earendil-works/pi-coding-agent';
import { SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

const older = '00000000-0000-4000-8000-000000000001';
const newer = '00000000-0000-4000-8000-000000000002';
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-session-order-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir);
  const registries: SessionRegistry[] = [];
  const processes: MockPi[] = [];
  t.after(async () => { for (const registry of registries) await registry.shutdown(); await rm(root, { recursive: true, force: true }); });
  const create = (options: Partial<RegistryOptions> = {}) => {
    const registry = new SessionRegistry({ dataDir, defaultCwd: root, listNative: async () => [], processFactory: options => {
      const rpc = new MockPi(options); processes.push(rpc); return rpc;
    }, ...options });
    registries.push(registry); return registry;
  };
  const index = path.join(dataDir, 'sessions.json');
  return { root, dataDir, index, create, processes };
}
function info(root: string, id: string, createdAt: string, updatedAt: string): SessionInfo {
  return { id, path: path.join(root, id + '.jsonl'), cwd: root, name: 'matching ' + id,
    created: new Date(createdAt), modified: new Date(updatedAt), messageCount: 1, firstMessage: 'history', allMessagesText: 'matching' };
}

test('native lists and search use creation time with stable ties regardless of scan order or activity', async t => {
  const { root, create } = await fixture(t);
  const a = info(root, 'a-old', '2020-01-01', '2026-09-30');
  const b = info(root, 'b-new', '2024-01-01', '2024-01-01');
  const c = info(root, 'c-new', '2024-01-01', '2025-01-01');
  let source = [a, c, b];
  const registry = create({ listNative: async () => source, sessionListCacheTtlMs: 0 });
  const expected = ['b-new', 'c-new', 'a-old'];
  assert.deepEqual((await registry.list()).map(item => item.id), expected);
  a.modified = new Date('2030-01-01'); a.messageCount = 100;
  source = [c, b, a];
  assert.deepEqual((await registry.list('matching')).map(item => item.id), expected);
  assert.equal((await registry.list()).at(-1)?.updatedAt, a.modified.toISOString());
});

test('managed creation order survives renaming, messages, busy activity and restart', async t => {
  const { root, index, create, processes } = await fixture(t);
  const createdAt = '2020-01-01T00:00:00.000Z';
  await writeFile(index, JSON.stringify({ version: 1, sessions: [
    { id: older, cwd: root, name: 'Older', createdAt, updatedAt: '2026-09-30T00:00:00.000Z', messageCount: 0 },
    { id: newer, cwd: root, name: 'Newer', createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z', messageCount: 0 },
  ] }));
  const registry = create();
  const expected = [newer, older];
  await registry.detail(older);
  await registry.command(older, { type: 'set_session_name', name: 'Renamed old session' });
  await registry.command(older, { type: 'prompt', message: 'fixture only' });
  processes[0].nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'complete' }] } });
  assert.deepEqual((await registry.list()).map(item => item.id), expected);
  assert.equal((await registry.list())[0].updatedAt, '2024-01-01T00:00:00.000Z');
  await registry.command(older, { type: 'abort' });
  await registry.shutdown();
  const reloaded = create();
  assert.deepEqual((await reloaded.list()).map(item => item.id), expected);
  assert.equal((await reloaded.list())[0].updatedAt, '2024-01-01T00:00:00.000Z');
});

test('legacy records migrate native headers once and freeze fallback dates when history is unavailable', async t => {
  const { root, index, create } = await fixture(t);
  const nativeFile = path.join(root, 'original.jsonl');
  const nativeDate = '2019-06-01T02:03:04.000Z';
  const fallbackDate = '2021-02-03T00:00:00.000Z';
  await writeFile(nativeFile, JSON.stringify({ type: 'session', version: 3, id: older, timestamp: nativeDate, cwd: root }) + '\n');
  await writeFile(index, JSON.stringify({ version: 1, sessions: [
    { id: older, cwd: root, name: 'Native legacy', sourceSessionFile: nativeFile, updatedAt: '2026-09-30T00:00:00.000Z', messageCount: 0 },
    { id: newer, cwd: root, name: 'No history legacy', updatedAt: fallbackDate, messageCount: 0 },
  ] }));
  const registry = create();
  const migrated = JSON.parse(await readFile(index, 'utf8')).sessions;
  assert.equal(migrated.find((item: { id: string }) => item.id === older).createdAt, nativeDate);
  assert.equal(migrated.find((item: { id: string }) => item.id === newer).createdAt, fallbackDate);
  await registry.command(newer, { type: 'prompt', message: 'change only activity' });
  await registry.command(newer, { type: 'abort' });
  await registry.shutdown();
  await rm(nativeFile);
  const reloaded = create();
  assert.deepEqual((await reloaded.list()).map(item => [item.id, item.createdAt]), [[newer, fallbackDate], [older, nativeDate]]);
});

test('restoring a native session keeps its own activity time instead of jumping to the top', async t => {
  const { root, index, create } = await fixture(t);
  const nativeDir = path.join(root, 'native'); await mkdir(nativeDir);
  const nativeFile = path.join(nativeDir, 'old.jsonl');
  const createdAt = '2018-03-04T05:06:07.000Z';
  await writeFile(nativeFile, JSON.stringify({ type: 'session', version: 3, id: older, timestamp: createdAt, cwd: root }) + '\n');
  const registry = create({ listNative: () => SessionManager.listAll(nativeDir) });
  assert.equal((await registry.list())[0].createdAt, createdAt);
  const before = Date.now();
  const fresh = await registry.create({ cwd: root, name: 'New session' });
  const freshDate = (await registry.detail(fresh.id)).session.createdAt!;
  assert.ok(Date.parse(freshDate) >= before && Date.parse(freshDate) <= Date.now());
  const restored = await registry.create({ cwd: root, sessionPath: nativeFile });
  assert.equal((await registry.detail(restored.id)).session.createdAt, createdAt);
  // Opening is not activity: the 2018 transcript stays below the fresh session.
  assert.deepEqual((await registry.list()).map(item => item.id), [fresh.id, restored.id]);
  assert.equal((await registry.create({ cwd: root, sessionPath: nativeFile })).id, restored.id);
  const persisted = JSON.parse(await readFile(index, 'utf8')).sessions;
  assert.equal(persisted.find((item: { id: string }) => item.id === fresh.id).createdAt, freshDate);
});
