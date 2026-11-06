/** Offline comparison against the saved baseline. No production sessions or model calls.
 * node --expose-gc --import tsx scripts/benchmark-memory-retention.mjs */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { TranscriptCache } from '../server/transcript-cache.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { performancePolicy } from '../server/performance-policy.ts';

const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/memory-performance-2026-10-19');
const baseline = resolve(process.argv[2] || join(artifacts, 'before/dist'));
const { TranscriptCache: OldCache } = await import(pathToFileURL(join(baseline, 'server/transcript-cache.js')).href);
const { SessionRegistry: OldRegistry } = await import(pathToFileURL(join(baseline, 'server/session-registry.js')).href);
const { performancePolicy: oldPolicy } = await import(pathToFileURL(join(baseline, 'server/performance-policy.js')).href);
const root = await mkdtemp(join(tmpdir(), 'pi-memory-retention-'));
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const report = { measuredAt: new Date().toISOString(), modelRequests: 0,
  method: 'Sequential isolated baseline/updated runs. 24 synthetic transcripts, then native Pi metadata after simulated 70-minute browser absence. Cache timings exclude initial population; native timings exclude browser/network rendering.',
  transcripts: [], native: [] };
try {
  const files = [];
  for (let i = 0; i < 24; i++) {
    const file = join(root, `synthetic-${i}.jsonl`);
    const entries = [{ type: 'session', version: 3, id: `retention-${i}`, timestamp: '2026-10-19T00:00:00Z', cwd: root }];
    for (let j = 0; j < 300; j++) entries.push({ type: 'message', id: `m${j}`, parentId: j ? `m${j - 1}` : null,
      message: { role: j % 2 ? 'assistant' : 'user', timestamp: j + 1,
        content: [{ type: 'text', text: 'synthetic-history '.repeat(600) }], provider: 'fixture', model: 'offline' } });
    await writeFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'); files.push(file);
  }
  for (const [label, Cache, policy] of [['before', OldCache, oldPolicy('high-memory')], ['after', TranscriptCache, performancePolicy('high-memory')]]) {
    global.gc?.(); const beforeHeap = process.memoryUsage().heapUsed;
    const cache = new Cache(policy.transcriptCacheBytes, policy.transcriptCacheEntries, policy.transcriptCacheTtlMs);
    for (const file of files) cache.read(file);
    const initial = cache.stats(), samples = [];
    global.gc?.(); const retainedHeapBytes = process.memoryUsage().heapUsed - beforeHeap;
    for (const file of files) {
      const start = performance.now(); assert.equal(cache.read(file).context.messages.length, 300);
      samples.push(performance.now() - start);
    }
    const final = cache.stats();
    const result = { label, files: files.length, retainedEntries: initial.entries, retainedHeapBytes,
      repeatHits: final.hits - initial.hits, repeatMisses: final.misses - initial.misses,
      repeatMedianMs: median(samples), repeatTotalMs: samples.reduce((a, b) => a + b, 0), stats: final };
    report.transcripts.push(result); console.log(JSON.stringify(result)); cache.clear();
  }
  assert.equal(report.transcripts[1].repeatHits, files.length);

  const agentDir = join(root, 'agent'), workspace = join(root, 'workspace'); await mkdir(agentDir); await mkdir(workspace);
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:1', api: 'openai-completions', apiKey: 'offline-fixture',
    models: [{ id: 'offline', name: 'Offline', contextWindow: 100000, maxTokens: 8192 }] } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'offline' }));
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  Object.assign(env, { PATH: process.env.PATH, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true', TMPDIR: root });
  for (const [label, Registry, policy] of [['before', OldRegistry, oldPolicy('high-memory')], ['after', SessionRegistry, performancePolicy('high-memory')]]) {
    const registry = new Registry({ ...policy, performanceMode: policy.mode, prewarmIdle: false, prewarmLimit: 0,
      dataDir: join(root, label), defaultCwd: workspace, agentDir, env, listNative: async () => [],
      availableMemory: () => 8 * 1024 ** 3 });
    try {
      const { id } = await registry.create({ cwd: workspace }), samples = [], retained = [];
      for (let i = 0; i < 3; i++) {
        const previous = registry.live.get(id).process;
        registry.live.get(id).lastUsedAt -= 70 * 60000; registry.reapIdleSessions();
        retained.push(registry.live.get(id)?.process === previous);
        const start = performance.now(); await registry.metadata(id); samples.push(performance.now() - start);
      }
      const result = { label, simulatedAbsenceMinutes: 70, retainedSameProcess: retained,
        samplesMs: samples, medianMs: median(samples), stats: registry.performanceStats() };
      assert.ok(retained.every(value => value === (label === 'after')));
      report.native.push(result); console.log(JSON.stringify(result));
    } finally { await registry.shutdown(); }
  }
  report.ok = true;
} catch (error) { report.ok = false; report.error = String(error.stack || error); throw error; }
finally {
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'retention-benchmark.json'), JSON.stringify(report, null, 2) + '\n');
  await rm(root, { recursive: true, force: true });
}
