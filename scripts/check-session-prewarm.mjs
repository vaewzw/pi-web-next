/** Build first; run: node --import tsx scripts/check-session-prewarm.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

class ReadyPi extends MockPi {
  running = false;
  get usable() { return this.running && this.closedCount === 0; }
  async start() { this.running = true; await super.start(); }
}
const root = await mkdtemp(join(tmpdir(), 'pi-prewarm-browser-'));
const artifacts = resolve('artifacts/session-prewarm');
await mkdir(artifacts, { recursive: true });
const other = join(root, 'other'); await mkdir(other);
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root,
  listNative: async () => [], prewarmIdle: false, prewarmTtlMs: 120_000,
  processFactory: options => { const rpc = new ReadyPi(options); processes.push(rpc); return rpc; },
});
const server = createWebServer(registry, { staticDir: resolve('dist/web'), token: 'prewarm-fixture' });
const report = { checks: [], pageErrors: [], prewarmRequests: 0, deleteRequests: 0 };
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
let browser;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('/api/session-prewarm')) {
      if (request.method() === 'POST') report.prewarmRequests++;
      if (request.method() === 'DELETE') report.deleteRequests++;
    }
  });
  await page.clock.install();
  await page.goto(origin);
  await page.getByRole('heading', { name: '连接你的工作台' }).waitFor();
  await page.clock.fastForward(300_000);
  assert.equal(report.prewarmRequests, 0); assert.equal(processes.length, 0);
  check('Unauthenticated page never starts speculative Pi processes');

  const prewarmResponse = () => page.waitForResponse(response => response.url().endsWith('/api/session-prewarm') && response.request().method() === 'POST');
  let requested = prewarmResponse();
  await page.getByLabel('访问令牌').fill('prewarm-fixture');
  await page.getByRole('button', { name: '连接工作台', exact: true }).click();
  assert.equal((await requested).status(), 202);
  await page.waitForFunction(() => Boolean(document.querySelector('.new-session-button')));
  while (!processes[0]?.calls.some(call => call.type === 'get_state')) await new Promise(done => setImmediate(done));
  assert.equal(processes.length, 1);
  check('Visible authenticated workspace warms before opening the new-session form');

  for (let i = 0; i < 2; i++) {
    requested = prewarmResponse();
    await page.clock.fastForward(60_000);
    await requested;
  }
  assert.equal(processes.length, 1); assert.equal(processes[0].closedCount, 0);
  check('Minute keepalives reuse the same ready process, without spawning replacements');

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const beforeHidden = report.prewarmRequests;
  await page.clock.fastForward(180_000);
  assert.equal(report.prewarmRequests, beforeHidden);
  requested = prewarmResponse();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.fastForward(1);
  await requested;
  check('Hidden pages stop keepalives; returning visible warms immediately');

  await page.locator('.new-session-button').click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(report.deleteRequests, 0); assert.equal(processes[0].closedCount, 0);
  check('Cancelling a form never deletes the shared page/tab prewarm');

  requested = prewarmResponse();
  await page.locator('.new-session-button').click();
  await requested;
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
  const cwd = dialog.getByLabel('项目目录', { exact: false });
  await cwd.fill(other);
  const beforeEdit = report.prewarmRequests;
  await page.clock.fastForward(399);
  assert.equal(report.prewarmRequests, beforeEdit);
  requested = prewarmResponse();
  await page.clock.fastForward(1); await requested;
  assert.equal(processes.length, 2);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  check('Edited project paths retain 400ms debounce and the pool remains bounded');

  await page.locator('.new-session-button').click();
  await dialog.getByLabel('会话名称', { exact: false }).fill('预热复用测试');
  const finished = page.waitForResponse(response => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: '创建会话', exact: true }).click();
  assert.equal((await finished).status(), 201);
  await dialog.waitFor({ state: 'detached' });
  await page.locator('.workspace-title h1').filter({ hasText: '预热复用测试' }).waitFor();
  assert.equal(processes.length, 2);
  const sessions = await registry.list();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].outputCwd, processes[0].receivedOptions.env.PI_WEB_OUTPUT_DIR);
  assert.equal(processes[0].closedCount, 0); assert.equal(report.deleteRequests, 0);
  check('Creation adopts the original warmed process and preserves its output identity');
  await page.screenshot({ path: join(artifacts, 'created.png') });
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); await registry.shutdown();
  server.closeAllConnections(); await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'browser-report.json'), JSON.stringify(report, null, 2));
}
