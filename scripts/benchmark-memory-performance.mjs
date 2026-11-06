/** Synthetic, isolated and offline. No production transcripts or model calls.
 * node --expose-gc --import tsx scripts/benchmark-memory-performance.mjs */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { TranscriptCache, readTranscriptProjection } from '../server/transcript-cache.ts';
import { performancePolicy } from '../server/performance-policy.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-memory-benchmark-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/memory-performance-2026-10-12');
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  const file = join(root, 'synthetic.jsonl');
  const entries = [{ type: 'session', version: 3, id: 'memory-benchmark', timestamp: '2026-10-12T00:00:00Z', cwd: root },
    { type: 'model_change', id: 'model', parentId: null, provider: 'fixture', modelId: 'offline' }];
  for (let i = 0; i < 600; i++) entries.push({ type: 'message', id: `m${i}`, parentId: i ? `m${i - 1}` : 'model',
    message: { role: i % 2 ? 'assistant' : 'user', timestamp: i + 1, content: [{ type: 'text', text: 'synthetic-history '.repeat(600) }], provider: 'fixture', model: 'offline' } });
  const source = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'; await writeFile(file, source);
  // JIT warmup is excluded from both measurements.
  readTranscriptProjection(file);
  const cold = [], hot = [];
  for (let i = 0; i < 5; i++) { const t = performance.now(); readTranscriptProjection(file); cold.push(performance.now() - t); }
  const high = performancePolicy('high-memory'), cache = new TranscriptCache(high.transcriptCacheBytes, high.transcriptCacheEntries);
  global.gc?.(); const before = process.memoryUsage().heapUsed;
  const priming = performance.now(); cache.read(file); const firstReadMs = performance.now() - priming;
  global.gc?.(); const retainedHeapDeltaBytes = process.memoryUsage().heapUsed - before;
  for (let i = 0; i < 30; i++) { const t = performance.now(); const projection = cache.read(file); assert.equal(projection.context.messages.length, 600); hot.push(performance.now() - t); }
  await appendFile(file, JSON.stringify({ type: 'message', id: 'external', parentId: 'm599', message: { role: 'user', timestamp: 1000, content: 'external append' } }) + '\n');
  assert.equal(cache.read(file).context.messages.length, 601);
  const report = { fixture: '600 synthetic messages, local file; parsing only, NOT model latency or end-to-end opening speed',
    sourceBytes: Buffer.byteLength(source), uncachedProjectionMedianMs: median(cold), cachedProjectionMedianMs: median(hot),
    firstCacheReadMs: firstReadMs, retainedHeapDeltaBytes, gcAvailable: Boolean(global.gc), cache: cache.stats(), externalAppendInvalidated: true };
  await mkdir(artifacts, { recursive: true }); await writeFile(join(artifacts, 'benchmark.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await rm(root, { recursive: true, force: true }); }
