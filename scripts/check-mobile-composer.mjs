/** Build first, then: node --import tsx scripts/check-mobile-composer.mjs [--baseline] */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';
import { tokensK } from '../web/token-format.ts';

const baseline = process.argv.includes('--baseline');
const root = await mkdtemp(join(tmpdir(), 'pi-mobile-composer-'));
const artifacts = resolve('artifacts/mobile-composer');
await mkdir(artifacts, { recursive: true });
let rpc;
// Prewarm would create extra mock processes and overwrite `rpc`, leaving the
// assertions pointed at a process the session never used.
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], prewarmLimit: 0, processFactory: options => {
  rpc = new MockPi(options);
  rpc.native.autoCompactionEnabled = true;
  rpc.contextTokens = 12000;
  rpc.messages = [{ role: 'user', content: 'Mobile composer fixture', timestamp: Date.now() }];
  return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], sizes: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const session = await registry.create({ cwd: root, name: '手机输入框' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?session=${session.id}`);
  const usage = page.locator('.context-usage');
  await page.waitForFunction(expected => document.querySelector('.context-usage')?.textContent.includes(expected), tokensK(12000));
  const insideViewport = async locator => {
    const box = await locator.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1, JSON.stringify({ box, viewport }));
  };
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    report.sizes.push(await page.evaluate(() => ({ width: innerWidth, area: document.querySelector('.composer-area').getBoundingClientRect().height, composer: document.querySelector('.composer').getBoundingClientRect().height, footer: document.querySelector('.workspace-footer')?.getBoundingClientRect().height ?? 0 })));
    if (!baseline) {
      assert.equal(await page.locator('.composer .composer-status .context-usage').count(), 1);
      assert.equal(await page.locator('.workspace-footer').isVisible(), false);
      for (const selector of ['.model-picker', '#thinking-level', '.send-button']) await insideViewport(page.locator(selector));
      await usage.locator('summary').click();
      const heightBefore = report.sizes.at(-1).area;
      assert.equal(await page.locator('.composer-area').evaluate(el => el.getBoundingClientRect().height), heightBefore);
      await insideViewport(usage.locator('.context-details'));
      assert.ok((await usage.locator('.context-details').innerText()).includes(tokensK(12000)));
      assert.ok((await usage.locator('.context-details').innerText()).includes(tokensK(100000)));
      await page.keyboard.press('Escape');
      assert.equal(await usage.getAttribute('open'), null);
      check(`${width}px: controls fit, context stays inside composer and opens without increasing height`);
    }
    await page.screenshot({ path: join(artifacts, `${baseline ? 'baseline' : 'mobile'}-${width}.png`) });
  }
  if (!baseline) {
    // The completion sound moved from the composer into Settings (a select).
    await page.getByRole('button', { name: '打开会话菜单' }).click();
    await page.locator('.sidebar-footer').getByRole('button', { name: '设置' }).click();
    const sound = page.locator('dialog[open]').getByRole('combobox', { name: '完成提示音' });
    await insideViewport(sound);
    await sound.selectOption('off');
    assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound')), 'off');
    const style = await sound.locator('option').nth(1).getAttribute('value');
    await sound.selectOption(style);
    assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound')), 'on');
    assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound-style')), style);
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' }).catch(() => {});
    // Settings was opened from the drawer, which stays open behind the dialog.
    await page.keyboard.press('Escape');
    await page.locator('.drawer-backdrop').waitFor({ state: 'detached' });
    check('Completion sound setting fits the phone settings dialog and persists');
    await usage.locator('summary').click();
    const response = page.waitForResponse(r => r.url().endsWith(`/api/sessions/${session.id}/command`) && r.request().postDataJSON()?.type === 'compact');
    await page.getByRole('button', { name: '压缩上下文', exact: true }).click();
    assert.equal((await response).status(), 200);
    assert.ok(rpc.calls.some(call => call.type === 'compact'));
    check('Compact action still reaches the current session');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 420 });
    await usage.locator('summary').click();
    await insideViewport(usage.locator('.context-details'));
    await insideViewport(page.getByRole('button', { name: '压缩上下文', exact: true }));
    await page.screenshot({ path: join(artifacts, 'mobile-low-height.png') });
    check('Context popover and compact action remain visible in a 390x420 viewport');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 320, height: 844 });
    // The elapsed-time control (.turn-timing) starts from a real prompt dispatch.
    await page.locator('#composer').fill('运行中布局');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    // Timing starts when pi echoes the consumed user input (MockPi only emits agent_start).
    await page.waitForFunction(() => document.querySelector('#composer').value === '');
    const echoed = { role: 'user', timestamp: Date.now(), content: [{ type: 'text', text: '运行中布局' }] };
    rpc.nativeEvent({ type: 'message_start', message: echoed }); rpc.nativeEvent({ type: 'message_end', message: echoed });
    await page.locator('.turn-timing.running').waitFor();
    assert.equal(await page.locator('.composer .composer-status .turn-timing').count(), 1);
    for (const selector of ['.turn-timing', '.send-mode', '.stop-button', '.send-button', '.model-picker', '#thinking-level']) { const control = page.locator(selector); if (await control.isVisible()) await insideViewport(control); }
    await page.screenshot({ path: join(artifacts, 'mobile-running.png') });
    rpc.native.isStreaming = false;
    rpc.nativeEvent({ type: 'agent_settled' });
    check('320px running composer keeps elapsed time and send/stop controls inside the viewport');
    await page.setViewportSize({ width: 1440, height: 1000 });
    assert.equal(await page.locator('.workspace-footer').isVisible(), true);
    await usage.locator('summary').click();
    await insideViewport(usage.locator('.context-details'));
    await page.screenshot({ path: join(artifacts, 'desktop.png') });
    check('Desktop retains workspace footer and accessible context details');
    // Regression: an over-long model name must ellipsize instead of wrapping the composer toolbar onto a second row.
    rpc.models.push({ provider: 'mock', id: 'verbose', name: 'mock/anthropic-claude-sonnet-4.5-extended-thinking-preview-2026-with-a-very-long-name', reasoning: false, contextWindow: 100000 });
    await registry.command(session.id, { type: 'set_model', provider: 'mock', modelId: 'verbose' });
    await page.waitForFunction(() => document.querySelector('.model-picker span')?.textContent?.includes('very-long-name'));
    for (const width of [320, 390, 430, 560, 760]) {
      await page.setViewportSize({ width, height: 844 });
      const layout = await page.evaluate(() => {
        const toolbar = document.querySelector('.composer-toolbar');
        const picker = document.querySelector('.model-picker');
        const label = picker.querySelector('span');
        const controls = [...toolbar.children].filter(el => el.offsetParent !== null);
        return { toolbarHeight: toolbar.getBoundingClientRect().height, pickerTop: picker.getBoundingClientRect().top, lastTop: controls.at(-1).getBoundingClientRect().top, truncated: label.scrollWidth > Math.ceil(label.getBoundingClientRect().width) };
      });
      assert.ok(layout.toolbarHeight <= 60, `composer toolbar wrapped onto a second row at ${width}px: ${JSON.stringify(layout)}`);
      assert.ok(Math.abs(layout.pickerTop - layout.lastTop) <= 20, `model button did not stay on the toolbar row at ${width}px: ${JSON.stringify(layout)}`);
      assert.ok(layout.truncated, `long model name was not ellipsized at ${width}px: ${JSON.stringify(layout)}`);
      await insideViewport(page.locator('.send-button'));
      check(`${width}px: long model name ellipsizes without wrapping the composer toolbar`);
    }
    assert.deepEqual(report.pageErrors, []);
  }
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, baseline ? 'baseline.json' : 'report.json'), JSON.stringify(report, null, 2));
}
