/** Built entrypoint smoke on temporary ports/config; never controls production.
 * node scripts/check-performance-startup.mjs */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { performancePolicy } from '../dist/server/performance-policy.js';
const root = await mkdtemp(join(tmpdir(), 'pi-policy-startup-')), results = [];
const agentDir = join(root, 'agent'); await mkdir(agentDir);
try {
  for (const mode of ['balanced', 'high-memory', 'invalid-mode']) {
    const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
    const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
    const child = spawn(process.execPath, ['dist/server/index.js'], { cwd: resolve('.'),
      env: { PATH: process.env.PATH, HOME: root, PI_OFFLINE: 'true', HOST: '127.0.0.1', PORT: String(port),
        PI_CODING_AGENT_DIR: agentDir, PI_WEB_DATA_DIR: join(root, mode), PI_WEB_DEFAULT_CWD: root,
        PI_WEB_PREWARM: 'off', PI_WEB_PERFORMANCE_MODE: mode }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = ''; child.stdout.on('data', c => output += c); child.stderr.on('data', c => errors += c);
    const exited = once(child, 'exit');
    try {
      if (mode === 'invalid-mode') {
        const [code] = await exited; assert.notEqual(code, 0); assert.match(errors, /PI_WEB_PERFORMANCE_MODE must be/);
        results.push({ mode, rejected: true }); continue;
      }
      const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Temporary smoke server did not start')), 10000);
        const done = () => { clearTimeout(timer); resolve(); };
        if (output.includes('[pi-web]')) done(); else child.stdout.on('data', () => { if (output.includes('[pi-web]')) done(); });
        child.on('exit', () => { clearTimeout(timer); reject(new Error('Temporary smoke server exited: ' + errors)); });
      });
      await ready;
      const origin = `http://127.0.0.1:${port}`;
      const stats = await (await fetch(origin + '/api/performance')).json();
      const boot = await (await fetch(origin + '/api/bootstrap')).json();
      assert.equal(stats.mode, mode); assert.equal(stats.processes.prewarmed, 0);
      const policy = performancePolicy(mode);
      assert.deepEqual(boot.browserCache, policy.browserCache);
      assert.equal(stats.transcriptCache.maxBytes, policy.transcriptCacheBytes);
      assert.equal(stats.transcriptCache.maxEntries, policy.transcriptCacheEntries);
      assert.equal(stats.transcriptCache.ttlMs, policy.transcriptCacheTtlMs);
      assert.equal(stats.processes.idleTimeoutMs, policy.idleTimeoutMs);
      assert.equal(stats.processes.prewarmTtlMs, policy.prewarmTtlMs);
      results.push({ mode, idleLimit: stats.processes.idleLimit, warmBudgetBytes: stats.processes.warmBudgetBytes, browserCache: boot.browserCache });
    } finally {
      // This child is our isolated smoke server, NOT Pi Web's production service.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
  }
  const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/memory-performance-2026-10-12'); await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'startup-report.json'), JSON.stringify({ ok: true, results }, null, 2));
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} finally { await rm(root, { recursive: true, force: true }); }
