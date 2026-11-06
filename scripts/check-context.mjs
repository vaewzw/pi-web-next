/** Build first, then: node --import tsx scripts/check-context.mjs */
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
// Expected strings follow the UI's token format (K units) instead of hard-coding it.
const re = text => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const root = await mkdtemp(join(tmpdir(), 'pi-context-browser-'));
const artifacts = resolve('artifacts/context');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options);
  rpc.native.sessionId = `native-context-${processes.length}`;
  rpc.native.autoCompactionEnabled = true;
  rpc.contextTokens = processes.length ? 87000 : 12000;
  rpc.messages = [{ role: 'user', content: 'Fixture conversation', timestamp: 1 }];
  processes.push(rpc);
  return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: '上下文 A' });
  await registry.create({ cwd: root, name: '上下文 B' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${a.id}`);
  const usage = page.locator('.context-usage');
  const waitTokens = async tokens => page.waitForFunction(expected => document.querySelector('.context-usage')?.textContent.includes(expected), tokens);
  await waitTokens(tokensK(12000));
  assert.match(await usage.innerText(), re(tokensK(100000)));
  assert.match(await usage.innerText(), /12(?:\.0)?%/);
  assert.doesNotMatch(await usage.innerText(), re(tokensK(9999999)));
  check('Current context estimate displays tokens, model window and percentage, not cumulative bill');

  await page.locator('.session-item[title="上下文 B"]').click();
  await waitTokens(tokensK(87000));
  processes[0].contextTokens = 24000;
  processes[0].nativeEvent({ type: 'agent_settled' });
  await registry.command(a.id, { type: 'get_session_stats' });
  assert.match(await usage.innerText(), re(tokensK(87000)));
  await page.locator('.session-item[title="上下文 A"]').click();
  await waitTokens(tokensK(24000));
  check('Switching sessions restores their own usage; background session updates do not leak');

  await usage.locator('summary').click();
  const compact = page.getByRole('button', { name: '压缩上下文', exact: true });
  const compactResponse = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${a.id}/command`) && response.request().postDataJSON()?.type === 'compact');
  await compact.click();
  assert.equal((await compactResponse).status(), 200);
  assert.ok(processes[0].calls.some(call => call.type === 'compact'));
  assert.ok(!processes[1].calls.some(call => call.type === 'compact'));
  check('Compression button targets only the selected session');

  processes[0].nativeEvent({ type: 'auto_compaction_start', reason: 'threshold' });
  await page.waitForFunction(() => document.querySelector('.context-usage')?.textContent.includes('压缩中'));
  assert.equal(await compact.isDisabled(), true);
  processes[0].contextTokens = null;
  processes[0].nativeEvent({ type: 'auto_compaction_end', result: { summary: 'Compacted fixture' }, aborted: false, willRetry: false });
  processes[0].nativeEvent({ type: 'agent_settled' });
  await page.waitForFunction(expected => !document.querySelector('.context-usage')?.textContent.includes(expected), tokensK(24000));
  assert.doesNotMatch(await usage.innerText(), /0(?:\.0)?%/);
  check('Compaction disables duplicate action and clears obsolete pre-compaction usage');

  processes[0].contextTokens = 91000;
  processes[0].nativeEvent({ type: 'agent_settled' });
  await waitTokens(tokensK(91000));
  await usage.evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
  const fill = await usage.locator('.context-meter').evaluate(element => element.firstElementChild.getBoundingClientRect().width / element.getBoundingClientRect().width);
  assert.ok(Math.abs(fill - 0.91) < 0.02, `Expected 91% progress fill, got ${fill}`);
  await page.screenshot({ path: join(artifacts, 'desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await usage.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390, JSON.stringify(bounds));
  const buttonBounds = await compact.boundingBox();
  assert.ok(buttonBounds && buttonBounds.x >= 0 && buttonBounds.x + buttonBounds.width <= 390, JSON.stringify(buttonBounds));
  await page.screenshot({ path: join(artifacts, 'mobile.png') });
  check('Expanded context details and compression button fit the mobile viewport');
  assert.deepEqual(report.pageErrors, []);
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
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
