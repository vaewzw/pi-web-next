/** Build first. Run: node scripts/benchmark-session-prewarm.mjs <baseline-dist>
 * Real Pi, no prompts/model generation. Shortened server TTL and accelerated
 * browser heartbeat simulate an active page outliving a prewarm's idle TTL. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { SessionRegistry } from '../dist/server/session-registry.js';
import { createWebServer } from '../dist/server/http.js';
import { PiRpcProcess } from '../dist/server/rpc-process.js';

if (!process.argv[2]) throw new Error('Provide the baseline dist directory');
const baseline = resolve(process.argv[2]);
const OldRegistry = (await import(pathToFileURL(join(baseline, 'server/session-registry.js')).href)).SessionRegistry;
const root = await mkdtemp(join(tmpdir(), 'pi-prewarm-native-'));
const artifacts = resolve('artifacts/session-prewarm'); await mkdir(artifacts, { recursive: true });
const preference = JSON.parse(await readFile(resolve('.data/preferences.json'), 'utf8')).model;
const report = { measuredAt: new Date().toISOString(), method: 'Real browser + real Pi, existing global config. No prompt/model generation. TTL shortened to 4000ms; browser clock advances 60000ms to trigger a visible-page keepalive; creation occurs 4200ms after initial prewarm allocation. Baseline and updated use their own built frontend and registry. Three sequential runs each, not production percentiles.', runs: [], pageErrors: [] };
const round = value => Math.round(value * 10) / 10;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const [label, Registry, web] of [['before', OldRegistry, join(baseline, 'web')], ['after', SessionRegistry, resolve('dist/web')]]) {
    for (let iteration = 1; iteration <= 3; iteration++) {
      const dataDir = join(root, `${label}-${iteration}`); await mkdir(dataDir);
      await writeFile(join(dataDir, 'preferences.json'), JSON.stringify({ model: preference }));
      const processes = [];
      const registry = new Registry({ dataDir, defaultCwd: '/root/vibecoding', listNative: async () => [],
        prewarmTtlMs: 4000, prewarmIdle: true, cliPath: undefined,
        env: { PI_CODING_AGENT_SESSION_DIR: join(root, 'native'), PI_WEB_TOKEN: undefined, PI_WEB_RESTART_TOKEN: undefined },
        processFactory: options => { const rpc = new PiRpcProcess(options); processes.push(rpc); return rpc; },
      });
      const server = createWebServer(registry, { staticDir: web });
      const page = await browser.newPage();
      page.on('pageerror', error => report.pageErrors.push(error.message));
      let startedAt; let creationRequestMs;
      page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/sessions')) startedAt = performance.now(); });
      page.on('response', response => { if (response.request().method() === 'POST' && response.url().endsWith('/api/sessions')) creationRequestMs = round(performance.now() - startedAt); });
      try {
        server.listen(0, '127.0.0.1'); await once(server, 'listening');
        await page.clock.install();
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        await page.locator('.new-session-button').waitFor();
        const first = registry.prewarmed.get('/root/vibecoding');
        assert.ok(first, 'bootstrap allocates a prewarm');
        await first.started;
        await delay(300);
        // In the updated page this sends its next keepalive; baseline has none.
        await page.clock.fastForward(60_000);
        await delay(Math.max(0, first.createdAt + 4200 - Date.now()));
        const warmAtSubmit = registry.prewarmed.has('/root/vibecoding');
        assert.equal(warmAtSubmit, label === 'after');
        const processCount = processes.length;
        await page.locator('.new-session-button').click();
        const dialog = page.getByRole('dialog'); await dialog.waitFor();
        const t = performance.now();
        await dialog.getByRole('button', { name: '创建会话', exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        await page.locator('textarea').waitFor();
        const row = { label, iteration, warmAtSubmit, creationRequestMs, clickToOpenMs: round(performance.now() - t), processesAllocatedAfterSubmit: processes.length - processCount };
        report.runs.push(row); console.log(JSON.stringify(row));
      } finally {
        await page.close(); await registry.shutdown();
        server.closeAllConnections(); await new Promise(done => server.close(done));
      }
    }
  }
  assert.deepEqual(report.pageErrors, []);
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  report.summary = Object.fromEntries(['before', 'after'].map(label => [label, {
    medianCreationRequestMs: median(report.runs.filter(run => run.label === label).map(run => run.creationRequestMs)),
    medianClickToOpenMs: median(report.runs.filter(run => run.label === label).map(run => run.clickToOpenMs)),
  }]));
  report.summary.requestReductionPercent = round(100 * (1 - report.summary.after.medianCreationRequestMs / report.summary.before.medianCreationRequestMs));
  console.log(JSON.stringify(report.summary, null, 2));
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'native-benchmark.json'), JSON.stringify(report, null, 2));
}
