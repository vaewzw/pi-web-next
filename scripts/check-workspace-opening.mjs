/** Build first: node --import tsx scripts/check-workspace-opening.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-opening-browser-'));
const artifacts = resolve('artifacts/workspace-opening');
const report = { checks: [], pageErrors: [] };
const servers = [];
const gates = [];
let browser;
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); gates.push(release); return { promise, release }; };
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options);
  rpc.messages = [{ role: 'user', timestamp: 1, content: 'OPENING_HISTORY_READY' }];
  return rpc;
} });
const check = text => { report.checks.push(text); console.log(`PASS ${text}`); };
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function serve(token) {
  const server = createWebServer(registry, { staticDir: resolve('dist/web'), token });
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  return page;
}

try {
  await mkdir(artifacts, { recursive: true });
  const a = await registry.create({ cwd: root, name: 'Opening Alpha' });
  await registry.create({ cwd: root, name: 'Opening Beta' });
  const origin = await serve();
  browser = await chromium.launch({ headless: true });
  const page = await newPage();
  let listRequests = 0;
  let holdNext = true;
  let blocked = gate();
  let captured = gate();
  let delivered = gate();
  await page.route('**/api/sessions?*', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    listRequests++;
    if (!holdNext) return route.continue();
    holdNext = false;
    const waiting = blocked; const ready = captured; const done = delivered;
    const response = await route.fetch();
    ready.release();
    await waiting.promise;
    await route.fulfill({ response });
    done.release();
  });
  await page.goto(`${origin}/?session=${a.id}`);
  await captured.promise;
  await page.getByText('OPENING_HISTORY_READY', { exact: true }).waitFor();
  assert.equal(await page.locator('.workspace-loading').count(), 0);
  assert.equal(await page.getByRole('button', { name: '删除会话 Opening Beta', exact: true }).count(), 0);
  check('History renders while the initial sidebar response is still blocked');
  // Allow the old 220ms initial-search debounce to fire, if it regresses.
  await page.waitForTimeout(350);
  assert.equal(listRequests, 1);
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); document.dispatchEvent(new Event('visibilitychange')); });
  await frame(page);
  assert.equal(listRequests, 1);
  check('Initialization and concurrent visible-page refreshes issue only one list request');
  blocked.release();
  await delivered.promise;
  await page.getByRole('button', { name: '删除会话 Opening Beta', exact: true }).waitFor();

  // Capture an old list, delete a session, then deliver that old response last.
  blocked = gate(); captured = gate(); delivered = gate(); holdNext = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await captured.promise;
  await page.locator('.session-item[title="Opening Beta"]').hover();
  await page.getByRole('button', { name: '删除会话 Opening Beta', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await page.getByRole('button', { name: '删除会话 Opening Beta', exact: true }).waitFor({ state: 'detached' });
  const oldResponse = page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === '/api/sessions' && request.method() === 'GET');
  blocked.release();
  await delivered.promise;
  await oldResponse;
  await frame(page);
  assert.equal(await page.getByRole('button', { name: '删除会话 Opening Beta', exact: true }).count(), 0);
  assert.equal(await page.locator('.workspace-title h1').textContent(), 'Opening Alpha');
  check('A pre-deletion response cannot restore a deleted sidebar entry');

  const authOrigin = await serve('opening-fixture-token');
  const authPage = await newPage();
  let authLists = 0; let authDetails = 0;
  authPage.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'GET' && pathname === '/api/sessions') authLists++;
    if (request.method() === 'GET' && pathname === `/api/sessions/${a.id}`) authDetails++;
  });
  await authPage.goto(`${authOrigin}/?session=${a.id}`);
  await authPage.getByRole('heading', { name: '连接你的工作台', exact: true }).waitFor();
  assert.equal(authLists, 0); assert.equal(authDetails, 0);
  await authPage.locator('.auth-form input').fill('opening-fixture-token');
  await authPage.getByRole('button', { name: '连接工作台', exact: true }).click();
  await authPage.getByText('OPENING_HISTORY_READY', { exact: true }).waitFor();
  await authPage.getByRole('button', { name: '删除会话 Opening Alpha', exact: true }).waitFor();
  await authPage.waitForTimeout(350);
  assert.equal(authLists, 1); assert.equal(authDetails, 1);
  check('Authentication resumes the requested history with one list and one detail request');

  const retryPage = await newPage();
  let retryLists = 0;
  await retryPage.route('**/api/sessions?*', async route => {
    if (++retryLists === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture list unavailable' }) });
    return route.continue();
  });
  await retryPage.goto(`${origin}/?session=${a.id}`);
  await retryPage.getByText('OPENING_HISTORY_READY', { exact: true }).waitFor();
  await retryPage.getByText('fixture list unavailable', { exact: true }).waitFor();
  await retryPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await retryPage.getByRole('button', { name: '删除会话 Opening Alpha', exact: true }).waitFor();
  assert.equal(retryLists, 2);
  check('A failed sidebar request leaves history visible and a later refresh succeeds');
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  console.error(error); process.exitCode = 1;
} finally {
  for (const release of gates) release();
  await browser?.close();
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await registry.shutdown();
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
