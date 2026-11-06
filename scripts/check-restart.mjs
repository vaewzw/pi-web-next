/** Build first, then: node --import tsx scripts/check-restart.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-restart-browser-'));
const artifacts = resolve('artifacts/restart');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options); processes.push(rpc); return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: '重启测试 A' });
  await registry.create({ cwd: root, name: '重启测试 B' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  let status = { supported: true, state: 'idle', busySessions: 0 };
  let offline = false;
  let posts = 0;
  let release;
  await page.route('**/api/restart', async route => {
    if (route.request().method() === 'POST') {
      posts++;
      await new Promise(resolve => { release = resolve; });
      status = { supported: true, state: 'pending', busySessions: 2 };
    } else if (offline) { await route.fulfill({ status: 503, json: { error: 'Unavailable' } }); return; }
    await route.fulfill({ json: status });
  });
  await page.goto(`${origin}/?session=${a.id}`);
  const notice = page.locator('.restart-notice');
  const request = page.getByRole('button', { name: '请求重启', exact: true });
  await request.click();
  await page.getByRole('button', { name: '正在提交…', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '正在提交…', exact: true }).isDisabled(), true);
  await page.waitForFunction(() => document.querySelector('.workspace-title h1')?.textContent === '重启测试 A');
  while (!release) await new Promise(resolve => setTimeout(resolve, 10));
  release();
  await notice.getByText(/2 个会话运行中/).waitFor();
  assert.equal(posts, 1);
  check('Restart submission prevents duplicate clicks and displays waiting across all sessions');
  await page.locator('.session-item[title="重启测试 B"]').click();
  await page.locator('.workspace-title h1').filter({ hasText: '重启测试 B' }).waitFor();
  assert.match(await notice.innerText(), /2 个会话运行中/);
  assert.ok(processes.every(rpc => !rpc.calls.some(call => call.type === 'abort')));
  check('Restart notice survives session switching without aborting any task');
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await notice.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  await page.screenshot({ path: join(artifacts, 'mobile-pending.png') });
  check('Pending restart banner fits mobile viewport');
  status = { supported: true, state: 'restarting', busySessions: 0 };
  await notice.getByText('正在重启服务，页面将自动重连…').waitFor();
  offline = true;
  await notice.getByText('服务连接暂时断开，正在等待恢复…').waitFor();
  assert.doesNotMatch(await notice.innerText(), /服务已恢复连接/);
  check('Network outage is shown as reconnecting, never as success');
  offline = false; status = { supported: true, state: 'idle', busySessions: 0 };
  await notice.getByText('服务已恢复连接').waitFor();
  check('Successful idle response after restart confirms restored service connection');
  status = { supported: true, state: 'failed', busySessions: 0, error: 'Fixture permission denied' };
  await notice.getByRole('alert').filter({ hasText: 'Fixture permission denied' }).waitFor({ timeout: 15000 });
  assert.equal(await request.isEnabled(), true);
  check('Restart failure retains backend error and enables retry');
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error);
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
