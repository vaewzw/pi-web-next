/** Synthetic serial tools through production HTTP/WebSocket/UI. No model calls.
 * Before rebuilding: node --import tsx scripts/check-cloudcli-tools.mjs --baseline
 * After rebuilding:  node --import tsx scripts/check-cloudcli-tools.mjs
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

const baseline = process.argv.includes('--baseline');
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || `artifacts/cloudcli-tools-2026-10-18/${baseline ? 'baseline' : 'final'}`);
await mkdir(artifacts, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'pi-cloudcli-tools-'));
const messages = [{ role: 'user', timestamp: 1, content: '检查项目配置与启动入口。' }];
for (let i = 0; i < 8; i++) {
  messages.push({ role: 'assistant', timestamp: i * 2 + 2, model: '工具展示验收 · 模拟', content: [
    { type: 'thinking', thinking: `读取第 ${i + 1} 个配置文件，核对依赖与启动配置。` },
    { type: 'toolCall', id: `read-${i}`, name: 'read', arguments: { path: `/project/config/file-${i}.ts` } },
  ] });
  messages.push({ role: 'toolResult', timestamp: i * 2 + 3, toolCallId: `read-${i}`, toolName: 'read', content: [{ type: 'text', text: `OUTPUT_${i} SELECT_ME\n${'Configuration detail.\n'.repeat(20)}` }] });
}
let rpc, browser, page;
const registry = new SessionRegistry({ dataDir: join(root, 'data'), agentDir: join(root, 'agent'), defaultCwd: root, prewarmIdle: false, prewarmLimit: 0, listNative: async () => [], processFactory: options => { rpc = new MockPi(options); rpc.messages = [...messages]; return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { baseline, checks: [], errors: [], measurements: {} };
const check = name => { report.checks.push(name); console.log('PASS ' + name); };
const event = value => rpc.nativeEvent(value);
const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const session = await registry.create({ cwd: root, name: '工具分组验收' });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.on('pageerror', error => report.errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?session=${session.id}`);
  await page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
  await frames();
  report.measurements.serialRows = await page.locator('.turn-process-tools').count();
  assert.equal(report.measurements.serialRows, baseline ? 8 : 1);
  assert.equal(await page.locator('.tool-record').count(), 0);
  await page.screenshot({ path: join(artifacts, 'desktop-collapsed.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(artifacts, 'mobile-collapsed.png') });
  if (!baseline) {
    const group = page.locator('.turn-process-tools').first();
    assert.match(await group.locator('.tool-chain-label').textContent(), /读取文件.*8/);
    assert.match(await group.locator('.tool-chain-preview').textContent(), /file-0.ts、file-1.ts.*另 6 项/);
    assert.equal(await page.locator('.thinking').count(), 1);
    check('Eight read calls separated by thinking occupy one collapsed group, with count and two file previews');
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 }); await frames();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width <= 390) assert.ok(await group.locator(':scope > summary').evaluate(el => el.getBoundingClientRect().height >= 44));
    }
    check('Compact summary fits 320/390/768/1440px, with 44px touch targets');
    await group.locator(':scope > summary').focus(); await page.keyboard.press('Enter');
    assert.equal(await group.locator('.tool-record').count(), 8);
    await group.locator('.tool-record').first().locator('summary').click();
    const output = group.locator('.tool-content pre').last();
    await output.waitFor();
    const selected = await output.evaluate(el => {
      window.savedOutput = el; window.savedGroup = el.closest('.turn-process-tools');
      getSelection().setBaseAndExtent(el.firstChild, 18, el.firstChild, 9); return getSelection().toString();
    });
    const next = { role: 'assistant', timestamp: 30, model: '工具展示验收 · 模拟', content: [] };
    rpc.native.isStreaming = true;
    event({ type: 'agent_start' }); event({ type: 'message_start', message: next });
    event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '继续检查一个配置文件。' } });
    await page.locator('.thinking-live').waitFor();
    const call = { type: 'toolCall', id: 'read-next', name: 'read', arguments: { path: '/project/config/last.ts' } };
    event({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: call.id, toolName: call.name } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall: call } });
    next.content = [{ type: 'thinking', thinking: '继续检查一个配置文件。' }, call];
    event({ type: 'message_end', message: next }); rpc.messages.push(next);
    event({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
    await page.waitForFunction(() => document.querySelector('.tool-chain-count')?.textContent.includes('9'));
    assert.equal(await page.locator('.turn-process-tools').count(), 1);
    assert.equal(await group.locator('.tool-record').count(), 9);
    assert.match(await group.locator('.tool-chain-state').innerText(), /执行中/);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.tool-content pre')].at(-1) === window.savedOutput && document.querySelector('.turn-process-tools') === window.savedGroup), true);
    assert.equal(await page.evaluate(() => getSelection().toString()), selected);
    check('Serial streaming extends the inspected group without remounting selected output');
    await page.evaluate(() => getSelection().removeAllRanges());
    event({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result: { content: [{ type: 'text', text: 'MISSING_CONFIGURATION' }] }, isError: true });
    await group.locator('.tool-chain-failures').waitFor();
    await group.locator(':scope > summary').click();
    rpc.native.isStreaming = false;
    event({ type: 'agent_settled' });
    await page.waitForFunction(() => !document.querySelector('.run-status'));
    assert.equal(await group.locator(':scope > summary .tool-chain-failures').innerText(), '1 失败');
    assert.equal(await group.locator('.spinning').count(), 0);
    check('Failures remain visible while the group is collapsed, with no stale running spinner after settling');
    await group.locator(':scope > summary').click();
    await group.locator('.tool-record').last().locator('summary').click();
    await page.getByText('MISSING_CONFIGURATION', { exact: true }).waitFor();
    await page.screenshot({ path: join(artifacts, 'desktop-expanded.png') });
    await page.reload();
    await page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
    assert.equal(await page.locator('.turn-process-tools').count(), 1);
    assert.equal(await page.locator('.tool-record').count(), 0);
    assert.equal(await page.locator('.tool-chain-failures').innerText(), '1 失败');
    check('Reload restores one compact group with failure status and lazy details');
  }
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error);
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections(); await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true }); await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
