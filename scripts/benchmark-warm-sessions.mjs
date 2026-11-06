/** Real native Pi, isolated config, no prompts/model calls.
 * node --import tsx scripts/benchmark-warm-sessions.mjs */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SessionRegistry } from '../server/session-registry.ts';
import { performancePolicy } from '../server/performance-policy.ts';
const root = await mkdtemp(join(tmpdir(), 'pi-warm-native-benchmark-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/memory-performance-2026-10-12');
const agentDir = join(root, 'agent'), workspace = join(root, 'workspace'); await mkdir(agentDir); await mkdir(workspace);
const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
env.PATH = process.env.PATH; env.PI_OFFLINE = 'true'; env.AWS_EC2_METADATA_DISABLED = 'true'; env.TMPDIR = root;
await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: 'http://127.0.0.1:1', api: 'openai-completions', apiKey: 'offline-fixture', models: [{ id: 'offline', name: 'Offline', contextWindow: 100000, maxTokens: 8192 }] } } }));
await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'offline' }));
const high = performancePolicy('high-memory');
const registry = new SessionRegistry({ ...high, performanceMode: high.mode, prewarmIdle: false, prewarmLimit: 0,
  dataDir: join(root, 'data'), defaultCwd: workspace, agentDir, env, listNative: async () => [] });
const median = samples => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
try {
  const { id } = await registry.create({ cwd: workspace });
  const cold = [], warm = [];
  for (let i = 0; i < 3; i++) {
    await registry.close(id);
    const start = performance.now(); await registry.metadata(id); cold.push(performance.now() - start);
  }
  const process = registry.live.get(id).process;
  // Simulate 20 minutes without a browser: high-memory should retain it.
  registry.live.get(id).lastUsedAt -= 20 * 60000; registry.reapIdleSessions();
  assert.equal(registry.live.get(id)?.process, process);
  for (let i = 0; i < 10; i++) { const start = performance.now(); await registry.metadata(id); warm.push(performance.now() - start); }
  assert.equal(registry.live.get(id)?.process, process);
  const report = { fixture: 'Isolated native Pi 0.84.3, empty session; metadata readiness includes native state refresh. No browser/network rendering and NO model calls.',
    modelRequests: 0, simulatedIdleMinutes: 20, retainedSameProcess: true, coldSamplesMs: cold, warmSamplesMs: warm,
    coldMedianMs: median(cold), warmMedianMs: median(warm), stats: registry.performanceStats() };
  await mkdir(artifacts, { recursive: true }); await writeFile(join(artifacts, 'native-warm-benchmark.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await registry.shutdown(); await rm(root, { recursive: true, force: true }); }
