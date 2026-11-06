/** Browser regression: MockPi native events → real HTTP/WS → production UI.
 * Build first, then run: node --import tsx scripts/check-generation-status.mjs
 * PI_WEB_TEST_STATIC_DIR optionally points at a separately built web directory.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const staticDir = resolve(process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web');
await access(join(staticDir, 'index.html'));
const root = await mkdtemp(join(tmpdir(), 'pi-generation-status-'));
const artifacts = resolve('artifacts/generation-status');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({
  dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [],
  prewarmIdle: false, prewarmLimit: 0,
  processFactory: options => {
    const rpc = new MockPi(options);
    processes.push(rpc);
    return rpc;
  },
});
const server = createWebServer(registry, { staticDir });
const report = { checks: [], screenshots: [], pageErrors: [], staticDir };
let browser;
let page;
let timestamp = Date.now();
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const screenshot = async name => {
  await page.screenshot({ path: join(artifacts, name), fullPage: true });
  report.screenshots.push(name);
};
const until = async (predicate, description) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${description}`);
};
function message(rpc, value) {
  rpc.nativeEvent({ type: 'message_start', message: value });
  rpc.nativeEvent({ type: 'message_end', message: value });
  rpc.messages.push(value);
}
function finish(rpc, content, stopReason) {
  const value = { role: 'assistant', timestamp: ++timestamp, model: 'fixture', content, stopReason };
  message(rpc, value);
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
}
async function prompt(rpc, text) {
  const start = rpc.calls.length;
  await page.locator('#composer').fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(() => rpc.calls.slice(start).some(call => call.type === 'prompt' && call.message === text), 'browser prompt reaches pi');
  message(rpc, { role: 'user', timestamp: ++timestamp, content: [{ type: 'text', text }] });
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(origin);

  // Create twice through the same UI used in production: model selection must
  // not silently return newly created sessions to the mock's native medium.
  const ids = [];
  for (const name of ['默认强度验证', '生成状态验证']) {
    await page.locator('.new-session-button').click();
    await page.getByLabel('项目目录', { exact: false }).fill(root);
    await page.getByPlaceholder('这次准备做什么？').fill(name);
    const response = page.waitForResponse(value => value.url() === `${origin}/api/sessions` && value.request().method() === 'POST');
    await page.getByRole('button', { name: '创建会话', exact: true }).click();
    const created = await (await response).json();
    ids.push(created.id);
    await page.locator('#composer').waitFor();
    await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'session WebSocket connected');
    assert.equal((await registry.detail(created.id)).snapshot.state.native.thinkingLevel, 'high');
  }
  assert.equal(processes.length, 2);
  assert.ok(processes.every(rpc => rpc.native.thinkingLevel === 'high'));
  assert.ok(processes.flatMap(rpc => rpc.calls).filter(call => call.type === 'set_thinking_level').every(call => call.level === 'high'));
  check('Both sessions created in the browser retain high thinking effort');
  const rpc = processes[1];

  await prompt(rpc, '仅思考便耗尽额度');
  finish(rpc, [{ type: 'thinking', thinking: '这是一段未产出正文的推理。' }], 'length');
  const notice = page.locator('.generation-notice');
  await notice.filter({ hasText: '模型没有生成正文' }).waitFor();
  assert.match(await notice.first().innerText(), /输出额度已耗尽.*思考也占用输出额度/);
  check('Thinking-only length termination visibly explains the exhausted output budget');

  await prompt(rpc, '部分正文后耗尽额度');
  finish(rpc, [{ type: 'text', text: '这是尚未完成的回答。' }], 'length');
  await notice.filter({ hasText: '内容可能不完整' }).waitFor();
  assert.match(await notice.last().innerText(), /达到本次输出上限.*继续/);
  await screenshot('desktop-output-limit.png');
  check('Partial answers terminated by length show an incomplete-answer notice');

  const beforeTool = await notice.count();
  await prompt(rpc, '正常调用工具');
  finish(rpc, [{ type: 'toolCall', id: 'fixture-read', name: 'read', arguments: { path: 'FIXTURE.md' } }], 'toolUse');
  await page.locator('.message-assistant').last().locator('.turn-process-tools > summary').waitFor();
  assert.equal(await page.locator('.message-assistant').last().locator('.generation-notice').count(), 0);
  assert.equal(await notice.count(), beforeTool);
  check('Normal toolUse completion does not show a generation warning');

  await prompt(rpc, '失败后的自动重试');
  for (let attempt = 1; attempt <= 3; attempt++) message(rpc, {
    role: 'assistant', timestamp: ++timestamp, provider: 'fixture-provider', model: 'fixture', content: [], stopReason: 'error',
    errorMessage: `Request timed out. (request-id: timeout-${attempt})`,
  });
  const errorNotice = page.locator('.model-error-notice');
  await until(async () => (await errorNotice.locator('summary').innerText()).includes('3 次失败'), 'three failures merge into one notice');
  assert.equal(await errorNotice.count(), 1);
  assert.equal(await errorNotice.getAttribute('open'), null);
  assert.doesNotMatch(await errorNotice.innerText(), /request-id/);
  await errorNotice.locator('summary').focus();
  await page.keyboard.press('Enter');
  await until(() => errorNotice.evaluate(element => element.open), 'keyboard opens error details');
  assert.match(await errorNotice.innerText(), /timeout-3/);
  assert.equal(await errorNotice.locator('.model-error-group').count(), 1);
  await page.keyboard.press('Enter');
  check('Three timeout attempts collapse into one row with keyboard-accessible latest details');
  rpc.nativeEvent({ type: 'auto_retry_start', attempt: 3, maxAttempts: 5, delayMs: 8000, errorMessage: 'fixture connection timeout' });
  const runStatus = page.locator('.run-status');
  await until(async () => /等待自动重试.*第 3\/5 次.*间隔 8 秒/.test(await runStatus.innerText()), 'retry attempt and backoff displayed');
  assert.doesNotMatch(await runStatus.innerText(), /timeout|上次失败/);
  await screenshot('desktop-retry-wait.png');
  check('Retry backoff shows attempt 3/5 and the 8-second interval');

  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: ++timestamp, model: 'fixture', content: [] } });
  await until(async () => /正在重新请求模型.*第 3\/5 次/.test(await runStatus.innerText()), 'active retry displayed');
  assert.doesNotMatch(await runStatus.innerText(), /等待自动重试|间隔 8 秒/);
  check('Assistant message_start changes retry status to requesting the model');

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'Mobile document must not overflow horizontally');
  const input = await page.locator('#composer').boundingBox();
  assert.ok(input && input.width > 200 && input.x >= 0 && input.x + input.width <= 390);
  await screenshot('mobile-retry.png');
  check('390px mobile layout fits the viewport with output notices and retry status');

  const beforeStop = rpc.calls.length;
  const stopResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${ids[1]}/stop` && response.request().method() === 'POST');
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  const stopped = await stopResponse;
  assert.equal(stopped.status(), 200);
  assert.equal((await stopped.json()).stopped, true);
  await until(() => rpc.calls.slice(beforeStop).some(call => call.type === 'abort'), 'stop reaches pi as abort');
  assert.ok(rpc.calls.slice(beforeStop).some(call => call.type === 'abort_bash'));
  assert.equal(rpc.calls.slice(beforeStop).some(call => call.type === 'abort_retry'), false);
  await until(async () => !(await registry.detail(ids[1])).snapshot.state.busy, 'abort settles session');
  await until(async () => await page.locator('.stop-button').count() === 0, 'stop button clears');
  check('Stop during an active retry uses the stop endpoint and cancels both agent and standalone bash');

  const finalError = 'Request timed out. (request-id: timeout-3)';
  rpc.nativeEvent({ type: 'auto_retry_end', success: false, finalError });
  await until(async () => (await registry.detail(ids[1])).snapshot.state.errors.some(error => error.finalError === finalError), 'terminal failure recorded');
  await page.reload();
  await page.locator('#composer').waitFor();
  await errorNotice.waitFor();
  assert.equal(await errorNotice.count(), 1);
  assert.equal(await page.locator('.error-banner').count(), 0);
  assert.match(await errorNotice.locator('summary').innerText(), /3 次失败/);
  check('Reload preserves grouped failures and suppresses the duplicate terminal-error banner');

  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width < 500 ? 844 : 1000 });
    const size = await errorNotice.locator('summary').boundingBox();
    assert.ok(size && size.height <= 44 && size.x >= 0 && size.x + size.width <= width, `compact notice fits ${width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await screenshot(`errors-collapsed-${width}.png`);
  }
  await errorNotice.locator('summary').click();
  await screenshot('errors-expanded-desktop.png');
  check('Error summary stays one row at 320px, 390px and desktop widths');

  await prompt(rpc, '重试恢复正常答复');
  finish(rpc, [{ type: 'text', text: '现在可以正常对话了。' }], 'stop');
  await until(async () => await errorNotice.count() === 0, 'real output clears historical failures');
  assert.equal(await page.locator('.error-banner').count(), 0);
  check('Successful output removes historical error notices without hiding the answer');

  assert.equal(rpc.native.thinkingLevel, 'high');
  assert.deepEqual(report.pageErrors, []);
  check('Thinking remains high after all scenarios; no uncaught browser errors');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  await screenshot('failure.png').catch(() => {});
  process.exitCode = 1;
  console.error(error);
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Browser evidence: ${join(artifacts, 'report.json')}`);
}
