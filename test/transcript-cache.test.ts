import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm, rename, stat, utimes, appendFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TranscriptCache, readTranscriptProjection, type TranscriptProjection } from '../server/transcript-cache.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-transcript-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'session.jsonl'); await writeFile(file, 'original');
  let loads = 0;
  const load = (): TranscriptProjection => { loads++; return { context: { messages: [], thinkingLevel: 'high', model: null }, models: [] }; };
  return { file, directory, load, loads: () => loads };
}

test('transcript cache hits without reparsing, expires and evicts by LRU/byte budget', async t => {
  const f = await fixture(t); let now = 1000; t.mock.method(Date, 'now', () => now);
  const cache = new TranscriptCache(2000, 2, 100, f.load);
  cache.read(f.file); cache.read(f.file); assert.equal(f.loads(), 1);
  const b = path.join(f.directory, 'b'), c = path.join(f.directory, 'c'); await writeFile(b, 'b'); await writeFile(c, 'c');
  cache.read(b); cache.read(f.file); cache.read(c); cache.read(b); assert.equal(f.loads(), 4);
  now += 100; cache.prune(); assert.equal(cache.stats().entries, 0);
  cache.read(f.file); assert.equal(f.loads(), 5); cache.clear(); assert.equal(cache.stats().estimatedBytes, 0);
  const tiny = new TranscriptCache(1, 2, 100, f.load); tiny.read(f.file); assert.equal(tiny.stats().entries, 0);
});

test('append, same-size rewrite, inode replacement and deletion cannot reuse a stale projection', async t => {
  const f = await fixture(t); const cache = new TranscriptCache(10000, 4, 60000, f.load);
  cache.read(f.file);
  await appendFile(f.file, '\n'); cache.read(f.file); assert.equal(f.loads(), 2);
  // Coarse filesystem ctime (one kernel tick) cannot distinguish a same-size
  // rewrite in the same tick; let the clock advance as real edits would.
  await new Promise(resolve => setTimeout(resolve, 25));
  const original = await stat(f.file); await writeFile(f.file, 'rewritten'); await utimes(f.file, original.atime, original.mtime);
  cache.read(f.file); assert.equal(f.loads(), 3);
  const replacement = path.join(f.directory, 'replacement'); await writeFile(replacement, 'rewritten'); await utimes(replacement, original.atime, original.mtime); await rename(replacement, f.file);
  cache.read(f.file); assert.equal(f.loads(), 4);
  await rm(f.file); assert.throws(() => cache.read(f.file)); assert.equal(cache.stats().entries, 0);
});

test('a file changing during parsing is never stored as current', async t => {
  const f = await fixture(t);
  const cache = new TranscriptCache(10000, 4, 60000, file => { const result = f.load(); appendFileSync(file, '.'); return result; });
  cache.read(f.file); cache.read(f.file); assert.equal(f.loads(), 2); assert.equal(cache.stats().entries, 0);
});

test('unchanged hot transcripts renew their idle TTL while unused entries expire', async t => {
  const f = await fixture(t); let now = 1000; t.mock.method(Date, 'now', () => now);
  const cache = new TranscriptCache(10000, 4, 100, f.load);
  const idle = path.join(f.directory, 'idle'); await writeFile(idle, 'idle');
  cache.read(f.file); cache.read(idle);
  now += 80; cache.read(f.file);
  now += 80; cache.prune();
  assert.equal(cache.stats().entries, 1);
  cache.read(f.file); assert.equal(f.loads(), 2);
  now += 100; cache.read(f.file);
  assert.equal(f.loads(), 3);
  assert.deepEqual(cache.stats().missReasons, { absent: 2, changed: 0, expired: 1 });
  assert.equal(cache.stats().evictions.expired, 1);
});

test('diagnostics distinguish changed files, oversized entries and budget eviction without exposing contents', async t => {
  const f = await fixture(t), cache = new TranscriptCache(10000, 1, 60000, f.load);
  const b = path.join(f.directory, 'b'); await writeFile(b, 'b');
  cache.read(f.file); await appendFile(f.file, '.'); cache.read(f.file); cache.read(b);
  assert.deepEqual(cache.stats().missReasons, { absent: 2, changed: 1, expired: 0 });
  assert.equal(cache.stats().evictions.budget, 1);
  const stats = cache.stats(); stats.missReasons.absent = 99;
  assert.equal(cache.stats().missReasons.absent, 2);
  assert.ok(!JSON.stringify(cache.stats()).includes(f.directory));
  const tiny = new TranscriptCache(1, 1, 100, f.load); tiny.read(f.file);
  assert.equal(tiny.stats().skipped.oversized, 1);
  const changing = new TranscriptCache(10000, 1, 100, file => { appendFileSync(file, '.'); return f.load(); });
  changing.read(f.file); assert.equal(changing.stats().skipped.changedDuringRead, 1);
});

test('native context and model repair select the active branch, not a discarded branch', async t => {
  const f = await fixture(t);
  const header = { type: 'session', version: 3, id: 'cache-fixture', timestamp: '2026-10-12T00:00:00Z', cwd: f.directory };
  const entries = [header,
    { type: 'model_change', id: 'model', parentId: null, provider: 'mock', modelId: 'reasoner' },
    { type: 'thinking_level_change', id: 'thinking', parentId: 'model', thinkingLevel: 'high' },
    { type: 'message', id: 'user', parentId: 'thinking', message: { role: 'user', timestamp: 1, content: 'question' } },
    { type: 'model_change', id: 'discarded', parentId: 'user', provider: 'mock', modelId: 'discarded-model' },
    { type: 'message', id: 'answer', parentId: 'user', message: { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'answer' }], provider: 'mock', model: 'echoed-model' } },
  ];
  await writeFile(f.file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const projection = readTranscriptProjection(f.file);
  assert.equal(projection.thinking, 'high');
  assert.deepEqual(projection.models, [{ provider: 'mock', modelId: 'reasoner' }, { provider: 'mock', modelId: 'echoed-model', assistant: true }]);
  assert.equal(projection.context.messages.length, 2);
  const cache = new TranscriptCache(); const first = cache.read(f.file); const second = cache.read(f.file);
  assert.equal(first, second); assert.equal(cache.stats().hits, 1);
});
