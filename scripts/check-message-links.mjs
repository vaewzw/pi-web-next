/** Real touch input -> URL message menu -> new-tab navigation, with isolated
 * RPC fixtures and intercepted destinations (no external browsing).
 * Build first: node --import tsx scripts/check-message-links.mjs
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

const root = await mkdtemp(join(tmpdir(), 'pi-message-links-'));
const artifacts = resolve('artifacts/message-links');
await mkdir(artifacts, { recursive: true });
const url = 'https://link-destination.test/path?q=one#section';
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options);
  rpc.messages = [
    { role: 'user', timestamp: 1, content: url },
    { role: 'assistant', timestamp: 2, content: [{ type: 'text', text: '[文档](https://link-destination.test/docs) 和 [示例](https://link-destination.test/demo)' }] },
    { role: 'user', timestamp: 3, content: '普通文字保持可选择复制' },
    { role: 'user', timestamp: 4, content: 'javascript:alert(1)' },
  ];
  return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve(process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web') });
const report = { checks: [], pageErrors: [] };
let browser, page;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await registry.create({ cwd: root, name: '链接操作验收' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await context.route('https://link-destination.test/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Jump destination</title><p>DESTINATION_OK</p>' }));
  page = await context.newPage(); page.setDefaultTimeout(8000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  const address = page.locator('.user-text').filter({ hasText: url });
  await address.waitFor();
  await page.locator('.conversation-scroll').evaluate(el => { el.scrollTop = 0; });
  const cdp = await context.newCDPSession(page);
  const point = async locator => { await locator.scrollIntoViewIfNeeded(); const box = await locator.boundingBox(); return { x: box.x + Math.min(35, box.width / 2), y: box.y + Math.min(12, box.height / 2) }; };
  const touch = async (type, location) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: location ? [{ ...location, id: 1 }] : [] });
  const hold = async locator => {
    await touch('touchStart', await point(locator));
    await page.locator('.message-link-dialog[open]').waitFor();
    await touch('touchEnd');
  };
  await hold(address);
  assert.equal(await page.getByRole('link', { name: '跳转', exact: true }).getAttribute('href'), url);
  await page.getByRole('button', { name: '复制链接', exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, 'mobile-menu.png') });
  const opened = page.waitForEvent('popup');
  await page.getByRole('link', { name: '跳转', exact: true }).click();
  const destination = await opened; await destination.waitForLoadState();
  assert.equal(destination.url(), url);
  assert.equal(await destination.evaluate(() => window.opener), null);
  assert.equal(page.url(), `${origin}/?session=${session.id}`);
  await destination.close();
  check('A real mobile long press opens Jump/Copy/Cancel; Jump opens the exact URL in an isolated new tab');

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await hold(address);
  await page.getByRole('button', { name: '复制链接', exact: true }).click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await page.locator('.message-link-dialog').count(), 0);
  check('Copy uses the exact address and Cancel closes the menu');

  const here = await point(address);
  await touch('touchStart', here); await touch('touchEnd');
  await page.waitForTimeout(600);
  assert.equal(await page.locator('.message-link-dialog').count(), 0);
  await touch('touchStart', here);
  await touch('touchMove', { x: here.x + 25, y: here.y + 25 }); await touch('touchEnd');
  await page.waitForTimeout(600);
  assert.equal(await page.locator('.message-link-dialog').count(), 0);
  await touch('touchStart', here); await touch('touchCancel');
  await page.waitForTimeout(600);
  assert.equal(await page.locator('.message-link-dialog').count(), 0);
  check('Short taps, movement and cancelled touches do not open the long-press menu');

  const docs = page.getByRole('link', { name: '文档', exact: true });
  await hold(docs);
  assert.equal(await page.getByRole('link', { name: '跳转', exact: true }).getAttribute('href'), 'https://link-destination.test/docs');
  await page.keyboard.press('Escape');
  const shortTap = page.waitForEvent('popup');
  await page.getByRole('link', { name: '示例', exact: true }).tap();
  const example = await shortTap; await example.waitForLoadState();
  assert.equal(example.url(), 'https://link-destination.test/demo'); await example.close();
  check('Holding a Markdown link selects that target; normal taps still navigate');

  const ordinary = page.locator('.user-text').filter({ hasText: '普通文字保持可选择复制' });
  assert.notEqual(await ordinary.evaluate(el => getComputedStyle(el).userSelect), 'none');
  await ordinary.dispatchEvent('contextmenu');
  await page.locator('.user-text').filter({ hasText: 'javascript:alert(1)' }).dispatchEvent('contextmenu');
  assert.equal(await page.locator('.message-link-dialog').count(), 0);
  check('Ordinary messages keep text selection; executable schemes have no Jump action');

  await page.setViewportSize({ width: 320, height: 568 });
  await hold(address);
  const menu = await page.locator('.message-link-dialog').boundingBox();
  assert.ok(menu.x >= 0 && menu.y >= 0 && menu.x + menu.width <= 320 && menu.y + menu.height <= 568);
  await page.screenshot({ path: join(artifacts, 'small-mobile-menu.png') });
  await page.keyboard.press('Escape');
  check('The action sheet fits a 320px phone and dismisses with Escape');

  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  desktop.on('pageerror', error => report.pageErrors.push(error.message));
  await desktop.goto(`${origin}/?session=${session.id}`);
  const desktopUrl = desktop.locator('.message-url');
  await desktopUrl.click({ button: 'right' });
  await desktop.getByRole('link', { name: '跳转', exact: true }).waitFor();
  await desktop.keyboard.press('Escape');
  await desktopUrl.focus();
  await desktop.keyboard.press('Shift+F10');
  await desktop.getByRole('link', { name: '跳转', exact: true }).waitFor();
  await desktop.keyboard.press('Escape'); await desktop.close();
  check('Desktop right-click and keyboard context-menu key expose the same action');
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
  console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); await registry.shutdown();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
