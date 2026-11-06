/** Synthetic, isolated file-index benchmark. No native processes or model calls. */
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { readSessionInfo, SessionFileIndex } from '../server/session-file-index.ts';

const root = await mkdtemp(path.join(os.tmpdir(), 'pi-index-benchmark-'));
const count = 200;
const report = { sessions: count, messagesPerSession: 100, samples: [] };
let reads = 0;
let bytes = 0;
const index = new SessionFileIndex(async file => {
  reads++;
  const size = (await stat(file)).size;
  bytes += size;
  return readSessionInfo(file);
});
const sorted = sessions => [...sessions].sort((a, b) => a.path.localeCompare(b.path));
async function measure(label, baseline) {
  const started = performance.now();
  const native = await SessionManager.listAll(root);
  const nativeMs = performance.now() - started;
  reads = 0; bytes = 0;
  const indexedAt = performance.now();
  const indexed = await index.refresh([root]);
  const indexMs = performance.now() - indexedAt;
  assert.deepEqual(sorted(indexed), sorted(native));
  report.samples.push({ label, nativeMs: +nativeMs.toFixed(2), indexMs: +indexMs.toFixed(2), nativeReads: count, indexReads: reads, indexBytes: bytes });
  assert.equal(reads, baseline);
}
try {
  const text = 'Synthetic conversation content for an isolated indexing benchmark. '.repeat(8);
  for (let i = 0; i < count; i++) {
    const entries = [{ type: 'session', version: 3, id: `s${i}`, cwd: '/synthetic', timestamp: '2026-10-01T00:00:00Z' }];
    for (let j = 0; j < 100; j++) entries.push({ type: 'message', message: { role: j % 2 ? 'assistant' : 'user', timestamp: 1000 + j, content: `${i}/${j} ${text}` } });
    await writeFile(path.join(root, `${i}.jsonl`), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  }
  await measure('cold', count);
  for (let i = 0; i < 3; i++) await measure(`unchanged-${i + 1}`, 0);
  await appendFile(path.join(root, '0.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', timestamp: 2000, content: 'one changed file' } }) + '\n');
  await measure('one-file-changed', 1);
  const output = path.resolve('artifacts/session-index');
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'benchmark.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally { await rm(root, { recursive: true, force: true }); }
