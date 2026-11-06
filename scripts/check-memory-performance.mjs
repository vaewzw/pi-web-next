/** Build first. Isolated MockPi + real browser, no model calls.
 * node --import tsx scripts/check-memory-performance.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { performancePolicy } from '../server/performance-policy.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';
const root = await mkdtemp(join(tmpdir(), 'pi-high-memory-browser-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/memory-performance-2026-10-12');
const policy = performancePolicy('high-memory'), processes = [], report = { checks: [], pageErrors: [] };
const registry = new SessionRegistry({ ...policy, performanceMode: policy.mode, prewarmIdle: false, availableMemory: () => 8 * 1024 ** 3,
  dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
    const rpc = new MockPi(options); rpc.messages = [{ role: 'user', timestamp: 1, content: 'HISTORY_READY' }]; processes.push(rpc); return rpc;
  } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
let browser;
const check = text => { report.checks.push(text); console.log('PASS ' + text); };
try {
  await mkdir(artifacts, { recursive: true });
  const a = await registry.create({ cwd: root, name: 'Memory Alpha' }), b = await registry.create({ cwd: root, name: 'Memory Beta' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const origin = `http://127.0.0.1:${server.address().port}`;
  const boot = await (await fetch(origin + '/api/bootstrap')).json(); assert.deepEqual(boot.browserCache, policy.browserCache);
  check('Authenticated bootstrap advertises the high-memory browser budget');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(10000);
  page.on('pageerror', e => report.pageErrors.push(e.message));
  const title = name => page.locator('.workspace-title h1').filter({ hasText: name }).waitFor();
  const connected = () => page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
  const button = name => page.locator('.session-item').filter({ hasText: name });
  await page.goto(`${origin}/?session=${a.id}`); await title('Memory Alpha'); await connected();
  await page.locator('#composer').fill('preserve my draft');
  await button('Memory Beta').click(); await title('Memory Beta'); await connected();
  const reply = { role: 'assistant', timestamp: 200, content: [{ type: 'text', text: 'OUTPUT_WHILE_AWAY' }] };
  processes[0].messages.push(reply); processes[0].nativeEvent({ type: 'message_end', message: reply });
  const reopened = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${a.id}`);
  await button('Memory Alpha').click(); const opening = await (await reopened).json(); await title('Memory Alpha'); await connected();
  assert.equal(opening.snapshot.type, 'replay'); await page.getByText('OUTPUT_WHILE_AWAY', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), 'preserve my draft'); assert.equal(processes.filter(rpc => rpc.calls.some(call => call.type === 'get_messages')).length, 2);
  check('Warm switching replays missing events, preserves the draft, and does not restart Pi');
  await button('Memory Beta').click(); await title('Memory Beta'); await connected();
  const extra = { role: 'assistant', timestamp: 201, content: [{ type: 'text', text: 'OUTPUT_AFTER_EVICTION' }] };
  processes[0].messages.push(extra); processes[0].nativeEvent({ type: 'message_end', message: extra });
  registry.replayBudget.clear(); // Evict the missed event, NOT the authoritative state.
  const fallback = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${a.id}`);
  await button('Memory Alpha').click(); assert.equal((await (await fallback).json()).snapshot.type, 'snapshot'); await title('Memory Alpha'); await connected();
  await page.getByText('OUTPUT_AFTER_EVICTION', { exact: true }).waitFor();
  assert.equal(await page.getByText('OUTPUT_AFTER_EVICTION', { exact: true }).count(), 1);
  assert.equal(await page.getByText('OUTPUT_WHILE_AWAY', { exact: true }).count(), 1);
  check('Global replay eviction falls back to authoritative history without duplicates or lost output');
  await page.screenshot({ path: join(artifacts, 'desktop.png'), fullPage: true });
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobilePage = await mobile.newPage(); mobilePage.on('pageerror', e => report.pageErrors.push(e.message));
  await mobilePage.goto(`${origin}/?session=${a.id}`);
  await mobilePage.locator('#composer').waitFor(); await mobilePage.getByText('OUTPUT_AFTER_EVICTION', { exact: true }).waitFor();
  assert.ok(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await mobilePage.screenshot({ path: join(artifacts, 'mobile.png'), fullPage: true }); await mobile.close();
  check('390px touch browser loads history without horizontal overflow');
  report.stats = registry.performanceStats(); assert.deepEqual(report.pageErrors, []); report.ok = true;
} catch (error) { report.ok = false; report.error = String(error.stack ?? error); throw error; }
finally {
  await writeFile(join(artifacts, 'browser-report.json'), JSON.stringify(report, null, 2));
  await browser?.close(); server.closeAllConnections(); await registry.shutdown();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
}
