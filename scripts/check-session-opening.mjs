/** Isolated HTTP/WebSocket/browser checks for windowed history and cached reopening.
 * Build first, then: node --import tsx scripts/check-session-opening.mjs
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-windowed-history-'));
const artifacts = resolve('artifacts/session-opening');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options);
  rpc.messages = Array.from({ length: 130 }, (_, timestamp) => ({ role: 'user', timestamp, content: `HISTORY_${timestamp} ${'历史内容 '.repeat(100)}` }));
  processes.push(rpc); return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve(process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web') });
const report = { checks: [], pageErrors: [] };
let browser, page;
const releases = [];
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); releases.push(release); return { promise, release }; };
const frames = async () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: 'History Alpha' });
  const b = await registry.create({ cwd: root, name: 'History Beta' });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  let fullReads = 0;
  let blockFull;
  let failFull = false;
  await page.route('**/api/sessions/*', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' || url.pathname !== `/api/sessions/${a.id}` || url.search) return route.continue();
    fullReads++;
    if (failFull) { failFull = false; return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'fixture history failure' }) }); }
    if (!blockFull) return route.continue();
    const block = blockFull; blockFull = undefined;
    const response = await route.fetch(); block.captured.release();
    await block.release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  const openingResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${a.id}`);
  await page.goto(`${origin}/?session=${a.id}`);
  const initial = await (await openingResponse).json();
  await page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
  assert.equal(initial.snapshot.state.messages.length, 30);
  assert.equal(initial.snapshot.state.history.remaining, 100);
  assert.equal(await page.locator('.message').count(), 30);
  assert.equal(fullReads, 0);
  await page.getByText('还有 100 条较早消息', { exact: true }).waitFor();
  check('Initial open transfers and renders only 30 recent messages; older history is not fetched in the background');

  const block = { captured: gate(), release: gate() }; blockFull = block;
  await page.locator('.conversation-scroll').evaluate(el => { el.scrollTop = 0; });
  const anchor = page.locator('[data-message-key]').first();
  const anchorKey = await anchor.getAttribute('data-message-key');
  const top = (await anchor.boundingBox()).y;
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await block.captured.promise;
  const during = { role: 'assistant', timestamp: 1001, content: [{ type: 'text', text: 'LIVE_DURING_HISTORY' }] };
  processes[0].messages.push(during);
  processes[0].nativeEvent({ type: 'message_end', message: during });
  await page.getByText('LIVE_DURING_HISTORY', { exact: true }).waitFor();
  block.release.release();
  await page.getByRole('button', { name: '加载更早消息', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('.history-loader button')?.disabled);
  await frames();
  assert.equal(await page.getByText('LIVE_DURING_HISTORY', { exact: true }).count(), 1);
  assert.equal(await page.locator('.message').count(), 90);
  const afterTop = await page.locator('[data-message-key]').evaluateAll((elements, key) => elements.find(el => el.dataset.messageKey === key)?.getBoundingClientRect().top, anchorKey);
  assert.ok(Math.abs(afterTop - top) <= 2, `History must preserve the reading anchor: ${top} -> ${afterTop}`);
  await page.getByRole('button', { name: '加载全部', exact: true }).click();
  await frames();
  assert.equal(await page.locator('.message').count(), 131);
  assert.equal(fullReads, 1);
  check('Older messages load once, preserve scroll position, and merge concurrent live output without duplication');

  await page.locator('#composer').fill('cached alpha draft');
  await page.locator('.session-item[title="History Beta"]').click();
  await page.locator('.workspace-title h1').filter({ hasText: 'History Beta' }).waitFor();
  const away = { role: 'assistant', timestamp: 1002, content: [{ type: 'text', text: 'LIVE_WHILE_AWAY' }] };
  processes[0].messages.push(away); processes[0].nativeEvent({ type: 'message_end', message: away });
  const cachedResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${a.id}`);
  await page.locator('.session-item[title="History Alpha"]').click();
  assert.equal((await (await cachedResponse).json()).snapshot.type, 'replay');
  await page.getByText('LIVE_WHILE_AWAY', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), 'cached alpha draft');
  assert.equal(fullReads, 1);
  check('Switching back validates the cached cursor and fetches only missed events, preserving the draft');

  await page.locator('.session-item[title="History Beta"]').click();
  await page.locator('.workspace-title h1').filter({ hasText: 'History Beta' }).waitFor();
  await registry.close(a.id);
  const restartedResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${a.id}`);
  await page.locator('.session-item[title="History Alpha"]').click();
  const restarted = await (await restartedResponse).json();
  assert.equal(restarted.snapshot.type, 'snapshot');
  assert.notEqual(restarted.snapshot.cursor.epoch, initial.snapshot.cursor.epoch);
  await page.getByText('还有 100 条较早消息', { exact: true }).waitFor();
  assert.equal(await page.getByText('LIVE_WHILE_AWAY', { exact: true }).count(), 0);
  check('A restarted native process invalidates the old cache and returns a fresh recent-history window');

  failFull = true;
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await page.getByText('fixture history failure', { exact: true }).waitFor();
  assert.equal(await page.locator('.message').count(), 30);
  const resetBlock = { captured: gate(), release: gate() }; blockFull = resetBlock;
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await resetBlock.captured.promise;
  const active = processes.at(-1);
  active.messages = [{ role: 'user', timestamp: 2000, content: 'AUTHORITATIVE_NEW_BRANCH' }];
  await registry.command(a.id, { type: 'get_messages' });
  await page.getByText('AUTHORITATIVE_NEW_BRANCH', { exact: true }).waitFor();
  resetBlock.release.release();
  await frames();
  assert.equal(await page.locator('.message').count(), 1);
  assert.equal(await page.locator('.history-loader').count(), 0);
  check('History errors preserve recent messages; a late history response cannot overwrite a native branch reset');
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
  console.error(error); process.exitCode = 1;
} finally {
  for (const release of releases) release();
  await browser?.close(); await registry.shutdown();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
