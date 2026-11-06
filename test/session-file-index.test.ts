import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { readSessionInfo, SessionFileIndex, sessionDirectories } from '../server/session-file-index.js';
import { SessionRegistry } from '../server/session-registry.js';

const header = (id: string, cwd = '/fixture') => ({ type: 'session', version: 3, id, cwd, timestamp: '2026-10-01T00:00:00.000Z' });
const message = (text: string, timestamp = 1) => ({ type: 'message', id: `m${timestamp}`, parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role: 'user', timestamp, content: text } });
const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
const transcript = (id: string, text = id, cwd = '/fixture') => jsonl(header(id, cwd), message(text));

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-file-index-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reads: string[] = [];
  const index = new SessionFileIndex(async file => { reads.push(file); return readSessionInfo(file); });
  return { root, reads, index, file: (name: string) => path.join(root, `${name}.jsonl`) };
}

test('unchanged files are never reread; append, add and delete update only affected entries', async t => {
  const { root, file, reads, index } = await fixture(t);
  await writeFile(file('a'), transcript('a'));
  await writeFile(file('b'), transcript('b'));
  assert.equal((await index.refresh([root])).length, 2);
  assert.equal(reads.length, 2);
  await index.refresh([root]); await index.refresh([root, root]);
  assert.equal(reads.length, 2);
  await appendFile(file('a'), jsonl(message('new 中文 answer', 3)));
  const updated = await index.refresh([root]);
  assert.equal(reads.length, 3);
  assert.equal(reads[2], file('a'));
  assert.equal(updated.find(item => item.id === 'a')?.allMessagesText, 'a new 中文 answer');
  assert.equal(updated.find(item => item.id === 'a')?.messageCount, 2);
  await writeFile(file('c'), transcript('c'));
  await rm(file('b'));
  assert.deepEqual(new Set((await index.refresh([root])).map(item => item.id)), new Set(['a', 'c']));
  assert.equal(reads.length, 4);
  await rm(root, { recursive: true });
  assert.deepEqual(await index.refresh([root]), []);
});

test('same-size edits with restored mtime, atomic replacement and truncation invalidate cached text', async t => {
  const { root, file, reads, index } = await fixture(t);
  await writeFile(file('a'), transcript('a', 'first'));
  const times = await stat(file('a'));
  await index.refresh([root]);
  // Coarse filesystem ctime (one kernel tick) cannot distinguish a same-size
  // rewrite in the same tick; let the clock advance as real edits would.
  await new Promise(resolve => setTimeout(resolve, 25));
  await writeFile(file('a'), transcript('a', 'other'));
  await utimes(file('a'), times.atime, times.mtime);
  assert.equal((await index.refresh([root]))[0].allMessagesText, 'other');
  await writeFile(file('replacement'), transcript('a', 'third'));
  await utimes(file('replacement'), times.atime, times.mtime);
  await rename(file('replacement'), file('a'));
  assert.equal((await index.refresh([root]))[0].allMessagesText, 'third');
  await writeFile(file('a'), jsonl(header('a')));
  assert.equal((await index.refresh([root]))[0].messageCount, 0);
  assert.equal(reads.length, 4);
});

test('discovery fields match native pi across branches, names, tools, malformed lines and final lines', async t => {
  const { root, file, index } = await fixture(t);
  const entries = [
    header('native-parity'),
    message('first 中文 🚀 question', 10),
    { type: 'session_info', name: ' Earlier name ' },
    { type: 'message', timestamp: '2026-10-02T00:00:00Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text: 'answer' }, { type: 'toolCall', id: 'call', name: 'read', arguments: {} }] } },
    { type: 'message', message: { role: 'toolResult', timestamp: 9999999999999, content: [{ type: 'text', text: 'tool-only text' }] } },
    { type: 'message', parentId: 'different-branch', message: { role: 'user', content: [{ type: 'text', text: 'branch question' }, { type: 'image', data: 'ignored' }] } },
    { type: 'compaction', summary: 'compaction-only text' },
    { type: 'session_info', name: ' ' },
  ];
  const original = '\nnot-json\n' + jsonl(...entries) + JSON.stringify(message('last without newline', 20));
  await writeFile(file('parity'), original);
  await writeFile(file('empty'), jsonl(header('empty')));
  await writeFile(file('bad'), 'broken\n' + jsonl(message('not a session')));
  const indexed = await index.refresh([root]);
  const native = await SessionManager.listAll(root);
  const sorted = (items: typeof native) => items.sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(sorted(indexed), sorted(native));
  assert.equal(indexed.find(item => item.id === 'native-parity')?.name, undefined);
  assert.equal(await readFile(file('parity'), 'utf8'), original, 'discovery must not rewrite native files');
});

test('partial final JSON and split UTF-8 recover when the writer completes them', async t => {
  const { root, file, index, reads } = await fixture(t);
  const tail = Buffer.from(JSON.stringify(message('中文 🚀 complete', 2)));
  const split = tail.indexOf(Buffer.from('🚀')) + 2;
  await writeFile(file('a'), Buffer.concat([Buffer.from(jsonl(header('a'))), tail.subarray(0, split)]));
  assert.equal((await index.refresh([root]))[0].messageCount, 0);
  await appendFile(file('a'), tail.subarray(split));
  assert.equal((await index.refresh([root]))[0].allMessagesText, '中文 🚀 complete');
  assert.equal(reads.length, 2);
});

test('changes during a read are not cached under the newer file fingerprint', async t => {
  const { root, file } = await fixture(t);
  await writeFile(file('a'), transcript('a'));
  let reads = 0;
  const index = new SessionFileIndex(async filePath => {
    const info = await readSessionInfo(filePath);
    if (++reads === 1) await appendFile(filePath, jsonl(message('arrived during scan', 2)));
    return info;
  });
  assert.equal((await index.refresh([root]))[0].messageCount, 1);
  assert.equal((await index.refresh([root]))[0].messageCount, 2);
  await index.refresh([root]);
  assert.equal(reads, 2);
});

test('a failed scan can retry and cannot commit a partial index', async t => {
  const { root, file } = await fixture(t);
  await writeFile(file('a'), transcript('a'));
  await writeFile(file('b'), transcript('b'));
  let fail = true;
  const reads: string[] = [];
  const index = new SessionFileIndex(async filePath => {
    reads.push(filePath);
    if (filePath === file('b') && fail) throw Object.assign(new Error('temporary read failure'), { code: 'EIO' });
    return readSessionInfo(filePath);
  });
  await assert.rejects(index.refresh([root]), /temporary read failure/);
  fail = false;
  assert.equal((await index.refresh([root])).length, 2);
  assert.equal(reads.filter(item => item === file('a')).length, 2);
  await index.refresh([root]);
  assert.equal(reads.length, 4);
});

test('overlapping reconciliations serialize, observe removals and bound active readers', async t => {
  const { root, file } = await fixture(t);
  await Promise.all(Array.from({ length: 25 }, (_, i) => writeFile(file(String(i)), transcript(String(i)))));
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { reached = resolve; });
  let active = 0; let peak = 0; let reads = 0;
  const index = new SessionFileIndex(async filePath => {
    active++; reads++; peak = Math.max(peak, active);
    if (reads === 10) reached();
    await gate;
    try { return await readSessionInfo(filePath); } finally { active--; }
  });
  const first = index.refresh([root]);
  await entered;
  await rm(file('0'));
  const second = index.refresh([root]);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.length, 24); assert.equal(b.length, 24);
  assert.equal(peak, 10); assert.equal(reads, 25);
});

test('directory discovery handles new projects, custom-root files, symlinks and removed directories', async t => {
  const { root, index } = await fixture(t);
  await writeFile(path.join(root, 'root.jsonl'), transcript('root'));
  assert.deepEqual(await sessionDirectories(root), []);
  assert.equal((await index.refresh(await sessionDirectories(root, true))).length, 1);
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(path.join(workspace, 'child.jsonl'), transcript('child'));
  const linked = path.join(root, 'linked');
  await symlink(workspace, linked);
  assert.deepEqual(new Set(await sessionDirectories(root)), new Set([workspace, linked]));
  assert.deepEqual(new Set((await index.refresh(await sessionDirectories(root))).map(item => item.id)), new Set(['child']));
  await rm(workspace, { recursive: true });
  assert.deepEqual(await index.refresh(await sessionDirectories(root)), []);
});

test('registry discovers external changes, keeps full-text search and deletes newly discovered project sessions', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-index-registry-test-'));
  const agentDir = path.join(root, 'agent');
  const sessions = path.join(agentDir, 'sessions');
  const workspace = path.join(sessions, 'workspace');
  await mkdir(workspace, { recursive: true });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const registry = new SessionRegistry({ dataDir: path.join(root, 'data'), agentDir, defaultCwd: root, sessionListCacheTtlMs: 1000 });
  t.after(async () => { await registry.shutdown(); await rm(root, { recursive: true, force: true }); });
  const first = path.join(workspace, 'first.jsonl');
  await writeFile(first, transcript('first', 'Earlier question', root));
  assert.equal((await registry.list())[0].id, 'first');
  await appendFile(first, jsonl(message('EXTERNAL 中文 answer', 2)));
  assert.deepEqual(await registry.list('external'), []);
  now += 1000;
  assert.equal((await registry.list('external 中文'))[0].messageCount, 2);
  await writeFile(path.join(sessions, 'root.jsonl'), transcript('root', 'root question', root));
  assert.deepEqual(new Set((await registry.deleteProject(root)).deletedIds), new Set(['first', 'root']));
  assert.deepEqual(await registry.list(), []);
  now += 1000;
  assert.deepEqual(await registry.list(), [], 'deleted sessions stay hidden once the cached index expires');
  assert.equal(existsSync(first), false, 'permanent delete removes the transcript instead of only hiding it');
});

test('registry uses the native environment directory and also indexes managed transcripts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-default-index-test-'));
  const agentDir = path.join(root, 'agent');
  const nativeRoot = path.join(agentDir, 'sessions');
  const project = path.join(nativeRoot, 'project');
  const dataDir = path.join(root, 'data');
  const managed = path.join(dataDir, 'transcripts', 'project');
  await mkdir(project, { recursive: true }); await mkdir(managed, { recursive: true });
  await writeFile(path.join(project, 'native.jsonl'), transcript('native', 'native answer', root));
  await writeFile(path.join(nativeRoot, 'ignored.jsonl'), transcript('ignored', 'default root is not a workspace', root));
  const managedFile = path.join(managed, 'managed.jsonl');
  await writeFile(managedFile, transcript('managed', 'managed answer', root));
  await writeFile(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'saved-managed', cwd: root, name: 'managed', sessionFile: managedFile,
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', messageCount: 1,
  }] }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let registry: SessionRegistry | undefined;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await registry?.shutdown(); await rm(root, { recursive: true, force: true });
  });
  registry = new SessionRegistry({ dataDir, defaultCwd: root });
  assert.deepEqual(new Set((await registry.list()).map(item => item.id)), new Set(['native', 'saved-managed']));
  assert.equal((await registry.list('managed answer'))[0].id, 'saved-managed');
});

test('the default incremental index matches a full read through appends, partial lines and rewrites', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-file-index-incremental-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 's.jsonl');
  const index = new SessionFileIndex();
  const assistant = (text: string, timestamp: number) => ({ type: 'message', id: `a${timestamp}`, parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role: 'assistant', timestamp, content: [{ type: 'text', text }] } });
  const same = async (label: string) => {
    const [incremental] = await index.refresh([root]);
    assert.deepEqual(incremental ?? null, await readSessionInfo(file), label);
  };
  // Distinct mtimes so every step is a visible change even on coarse clocks.
  let tick = 0;
  const touch = async () => { tick++; await utimes(file, new Date(2026, 0, 1, 0, 0, tick), new Date(2026, 0, 1, 0, 0, tick)); };
  await writeFile(file, transcript('s', 'first 中文')); await touch(); await same('initial');
  await appendFile(file, jsonl(assistant('second', 2), { type: 'session_info', name: ' Named ' })); await touch(); await same('append');
  const partial = JSON.stringify(message('partial user line', 3));
  await appendFile(file, partial.slice(0, 20)); await touch(); await same('unterminated garbage tail');
  await appendFile(file, partial.slice(20)); await touch(); await same('unterminated complete line');
  await appendFile(file, '\r\n' + JSON.stringify(assistant('crlf', 4)) + '\r\n'); await touch(); await same('CRLF lines');
  await appendFile(file, 'not json\n\n'); await touch(); await same('noise lines');
  // Rewrite earlier content in place, keeping the size: the guard must notice.
  const text = await readFile(file, 'utf8');
  await writeFile(file, text.replace('first 中文', 'FIRST 中文')); await touch(); await same('same-size rewrite of folded content');
  await writeFile(file, transcript('s', 'shorter')); await touch(); await same('truncation');
  await writeFile(path.join(root, 'r.tmp'), transcript('s', 'replaced') + jsonl(assistant('x', 5)));
  await rename(path.join(root, 'r.tmp'), file); await touch(); await same('atomic replacement');
  await writeFile(file, jsonl({ type: 'message', id: 'x' }) + jsonl(header('late'))); await touch(); await same('missing header');
});
