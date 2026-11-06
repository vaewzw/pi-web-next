/** Build first, then: node --import tsx scripts/check-more-menu.mjs
 * The header "..." action menu is a popover: once open, clicking anywhere else
 * on the page must dismiss it, and clicking inside must keep it usable.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-more-menu-'));
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await registry.create({ cwd: root, name: '菜单验证' });
  // Give the workspace a real conversation so neutral chrome exists to click on.
  const rpc = processes[0];
  const said = { role: 'user', timestamp: Date.now(), content: [{ type: 'text', text: '你好' }] };
  rpc.nativeEvent({ type: 'message_start', message: said });
  rpc.nativeEvent({ type: 'message_end', message: said });
  const reply = { role: 'assistant', timestamp: Date.now(), stopReason: 'stop', content: [{ type: 'text', text: '在的' }] };
  rpc.nativeEvent({ type: 'message_start', message: reply });
  rpc.nativeEvent({ type: 'message_end', message: reply });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  await page.locator('#composer').waitFor();

  const trigger = page.locator('.more-wrap > button');
  const menu = page.locator('.more-menu');

  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  check('Clicking the header menu button opens the action menu');

  // A click on neutral chrome (the workspace footer) must dismiss the popover.
  await page.locator('.workspace-footer').click({ position: { x: 12, y: 5 } });
  await menu.waitFor({ state: 'detached' });
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  check('Clicking elsewhere on the page closes the menu');

  // Clicking the header itself is also "outside" the popover.
  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  await page.locator('.workspace-title h1').click();
  await menu.waitFor({ state: 'detached' });
  check('Clicking another header control closes the menu');

  // Escape keeps working.
  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  check('Escape still closes the menu');

  // A click inside the popover must NOT dismiss it before the action runs.
  await trigger.click();
  await menu.waitFor({ state: 'visible' });
  await menu.locator('button', { hasText: '重命名会话' }).click();
  await page.locator('.dialog').waitFor({ state: 'visible' });
  assert.equal(await menu.count(), 0, 'choosing an action should close the menu too');
  check('Choosing an action runs it and closes the menu');

  assert.deepEqual(report.pageErrors, [], `page errors: ${report.pageErrors.join('; ')}`);
  check('No page errors');
  console.log(`\n${report.checks.length} checks passed`);
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true });
}
