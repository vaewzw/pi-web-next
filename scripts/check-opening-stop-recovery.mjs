/** Isolated browser regressions; build first, then node --import tsx scripts/check-opening-stop-recovery.mjs. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-opening-stop-'));
const artifacts = resolve('artifacts/opening-stop-recovery');
const report = { checks: [], pageErrors: [] };
const processes = [];
const releases = [];
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); releases.push(release); return { promise, release }; };
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options); processes.push(rpc);
  rpc.messages = [{ role: 'user', timestamp: 1, content: 'RECOVERY_HISTORY_READY' }];
  return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const check = text => { report.checks.push(text); console.log(`PASS ${text}`); };
let browser;
try {
  await mkdir(artifacts, { recursive: true });
  const a = await registry.create({ cwd: root, name: 'Recovery Alpha' });
  const b = await registry.create({ cwd: root, name: 'Recovery Beta' });
  const c = await registry.create({ cwd: root, name: 'Recovery Gamma' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  const sessionButton = name => page.locator('.session-item').filter({ hasText: name });
  const title = name => page.locator('.workspace-title h1').filter({ hasText: name }).waitFor();
  const connected = () => page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
  let boots = 0; let details = 0;
  await page.route('**/api/bootstrap', route => ++boots === 1
    ? route.fulfill({ status: 503, json: { error: 'fixture restarting' } }) : route.continue());
  await page.route((url) => url.pathname === `/api/sessions/${a.id}`, route => ++details === 1
    ? route.fulfill({ status: 503, json: { error: 'fixture restarting' } }) : route.continue());
  await page.goto(`${origin}/?session=${a.id}`);
  await title('Recovery Alpha'); await connected();
  assert.equal(boots, 2); assert.equal(details, 2);
  assert.equal(await page.locator('.workspace-loading').count(), 0);
  check('Initial bootstrap and detail recover automatically after temporary 503 responses');
  await page.locator('#composer').fill('keep this draft');
  const blocked = gate(); const captured = gate();
  await page.route((url) => url.pathname === `/api/sessions/${b.id}`, async route => {
    captured.release(); await blocked.promise;
    await route.continue().catch(() => {});
  });
  const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === `/api/sessions/${b.id}`);
  await sessionButton('Recovery Beta').click(); await captured.promise;
  await page.getByText('正在读取会话记录，较长的会话可能需要一些时间…', { exact: true }).waitFor();
  await sessionButton('Recovery Gamma').click();
  await aborted; await title('Recovery Gamma'); await connected();
  blocked.release();
  await sessionButton('Recovery Alpha').click(); await title('Recovery Alpha');
  assert.equal(await page.locator('#composer').inputValue(), 'keep this draft');
  check('Switching away aborts an outstanding detail request and preserves the original draft');

  let failures = 0;
  await page.route((url) => url.pathname === `/api/sessions/${c.id}`, route => ++failures <= 3
    ? route.fulfill({ status: 503, json: { error: 'fixture still unavailable' } }) : route.continue());
  await sessionButton('Recovery Gamma').click();
  await page.getByRole('button', { name: '重试打开', exact: true }).waitFor();
  assert.equal(failures, 3);
  assert.equal(await page.locator('.workspace-loading').count(), 0);
  assert.equal(await page.locator('.workspace-title h1').textContent(), 'Recovery Alpha');
  await page.getByRole('button', { name: '重试打开', exact: true }).click();
  await title('Recovery Gamma'); await connected();
  assert.equal(failures, 4);
  check('Opening stops after three failures, keeps the existing session and offers manual recovery');

  const denied = await browser.newPage(); let deniedRequests = 0;
  denied.on('pageerror', error => report.pageErrors.push(error.message));
  await denied.route((url) => url.pathname === `/api/sessions/${a.id}`, route => {
    deniedRequests++; return route.fulfill({ status: 401, json: { error: 'fixture auth required' } });
  });
  await denied.goto(`${origin}/?session=${a.id}`);
  await denied.getByRole('heading', { name: '连接你的工作台', exact: true }).waitFor();
  await denied.waitForTimeout(900);
  assert.equal(deniedRequests, 1);
  await denied.close();
  check('Authentication failures are not retried');

  let stopCalls = 0; let metadataReads = 0;
  let stopGate = gate(); let stopCaptured = gate(); let response = { status: 503, json: { error: 'fixture stop unavailable' } };
  page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/metadata')) metadataReads++; });
  await page.route(`**/api/sessions/${c.id}/stop`, async route => {
    stopCalls++;
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), {});
    const waiting = stopGate; const result = response;
    stopCaptured.release(); await waiting.promise;
    await route.fulfill(result);
  });
  // Speculative prewarm processes can interleave with session creation; bind
  // the fixture to the actual session, never an incidental factory index.
  const rpc = registry.live.get(c.id).process;
  rpc.native.isStreaming = true;
  rpc.nativeEvent({ type: 'agent_start' });
  await page.getByRole('button', { name: '停止当前任务', exact: true }).waitFor();
  await page.locator('#composer').fill('draft written before stop');
  await page.locator('.stop-button').evaluate(button => { button.click(); button.click(); button.click(); });
  await stopCaptured.promise;
  const stopping = page.getByRole('button', { name: '正在停止', exact: true });
  assert.equal(await stopping.isDisabled(), true);
  await page.getByText('正在停止…', { exact: true }).waitFor();
  assert.equal(await page.locator('.send-button').isDisabled(), true);
  assert.equal(stopCalls, 1);
  stopGate.release();
  await page.getByText(/停止失败：.*fixture stop unavailable/).waitFor();
  assert.equal(await page.getByRole('button', { name: '停止当前任务', exact: true }).isEnabled(), true);
  assert.equal(stopCalls, 1);
  check('Stop immediately shows progress, rejects repeated clicks and allows retry after failure');

  stopGate = gate(); stopCaptured = gate();
  response = { status: 200, json: { stopped: true, forced: true, queuedMessages: { steering: ['queued steering'], followUp: ['queued follow up'] } } };
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  await stopCaptured.promise; stopGate.release();
  await page.getByText(/任务已停止，可继续发送消息。最后未完成的输出可能未保存。/).waitFor();
  assert.equal(stopCalls, 2);
  assert.equal(metadataReads, 0);
  assert.equal(await page.locator('#composer').inputValue(), 'draft written before stop\n\nqueued steering\n\nqueued follow up');
  assert.equal(await page.getByRole('button', { name: '停止当前任务', exact: true }).count(), 1, 'HTTP success alone must not fake an idle session');
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
  await page.locator('.stop-button').waitFor({ state: 'detached' });
  assert.equal(metadataReads, 0);
  assert.equal(rpc.native.thinkingLevel, 'high');
  check('Stop uses the dedicated endpoint, recovers queued messages, and waits for stream state without metadata refresh');
  await page.unroute(`**/api/sessions/${c.id}/stop`);
  await registry.command(c.id, { type: 'prompt', message: 'fixture only, no provider call' });
  const actualStop = page.waitForResponse(value => new URL(value.url()).pathname === `/api/sessions/${c.id}/stop`);
  const beforeStop = rpc.calls.length;
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  const actualResponse = await actualStop;
  assert.equal(actualResponse.status(), 200);
  assert.deepEqual(await actualResponse.json(), { stopped: true, forced: false, queuedMessages: { steering: [], followUp: [] } });
  await page.locator('.stop-button').waitFor({ state: 'detached' });
  assert.ok(rpc.calls.slice(beforeStop).some(call => call.type === 'abort'));
  assert.ok(rpc.calls.slice(beforeStop).some(call => call.type === 'abort_bash'));
  assert.equal(rpc.closedCount, 0);
  assert.equal(metadataReads, 0);
  check('The browser stop request passes real HTTP JSON validation and gracefully stops MockPi');
  await page.route(`**/api/sessions/${c.id}/stop`, route => route.fulfill({ status: 404, json: { error: 'old server during deferred restart' } }));
  await registry.command(c.id, { type: 'prompt', message: 'compatibility fixture' });
  const beforeFallback = rpc.calls.length;
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  await page.locator('.stop-button').waitFor({ state: 'detached' });
  assert.ok(rpc.calls.slice(beforeFallback).some(call => call.type === 'abort'));
  assert.ok(rpc.calls.slice(beforeFallback).some(call => call.type === 'abort_bash'));
  check('New assets keep stop usable when an older server is waiting for a safe restart');
  await page.screenshot({ path: join(artifacts, 'recovered.png'), fullPage: true });
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  console.error(error); process.exitCode = 1;
} finally {
  for (const release of releases) release();
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
