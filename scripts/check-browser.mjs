/** Real browser -> pi-web -> unmodified pi CLI -> local HTTP model fixture.
 * Run after npm run build: node scripts/check-browser.mjs
 * No real provider credentials, accounts, ~/.pi files or workspaces are used.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, writeFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockProvider, createFixtureEnvironment, FIXTURE_PROVIDER, FIXTURE_MODEL, FIXTURE_TEXT, FIXTURE_ANSWER } from './mock-provider.mjs';

const project = resolve(fileURLToPath(new URL('..', import.meta.url)));
const build = resolve(process.env.PI_WEB_DIST || join(project, 'dist'));
const supplement = process.argv.includes('--supplement');
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || join(project, 'artifacts', supplement ? 'browser-supplement' : 'browser'));
await mkdir(artifacts, { recursive: true });
await access(join(build, 'server/index.js')).catch(() => { throw new Error('Build the server and web app first: npm run build'); });
let playwright;
try { playwright = await import('playwright'); }
catch { playwright = await import('/usr/local/lib/node_modules/@cloudcli-ai/cloudcli/node_modules/playwright-core/index.mjs'); }
const provider = await startMockProvider({ delay: 40 });
const fixture = await createFixtureEnvironment(provider.baseUrl);
const report = { browser: '', fixture: { provider: FIXTURE_PROVIDER, model: FIXTURE_MODEL }, checks: [], screenshots: [], pageErrors: [], nativeEventTypes: [], requests: [] };
const port = await new Promise((done, reject) => { const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => { const value = socket.address().port; socket.close(() => done(value)); }); });
const origin = `http://127.0.0.1:${port}`;
let server, browser, context, page, serverLog = '', sessionId;
const frames = [];
const commands = [];
const stops = [];
const until = async (test, description, timeout = 20000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await test()) return; await new Promise(done => setTimeout(done, 50)); }
  throw new Error(`Timed out: ${description}`);
};
const check = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(`PASS ${name}`); };
const snapshot = async () => {
  const response = await fetch(`${origin}/api/sessions/${encodeURIComponent(sessionId)}`);
  assert.equal(response.status, 200);
  return response.json();
};
const startServer = async () => {
  server = spawn(process.execPath, [join(build, 'server/index.js')], { cwd: project, env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), PI_WEB_TOKEN: '', PI_WEB_ACCESS_TOKEN: '',
    PI_WEB_RESTART_SERVICE: '', PI_WEB_PREWARM: 'off', PI_OFFLINE: 'true',
    PI_WEB_DATA_DIR: join(fixture.root, 'web-data'), PI_WEB_DEFAULT_CWD: fixture.cwd, PI_CODING_AGENT_DIR: fixture.agentDir,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', data => { serverLog += data; });
  server.stderr.on('data', data => { serverLog += data; });
  await until(async () => { if (server.exitCode !== null) throw new Error(`Server exited: ${serverLog}`); try { return (await fetch(`${origin}/api/bootstrap`)).ok; } catch { return false; } }, 'server boot');
};
const stopServer = async () => {
  if (!server || server.exitCode !== null) return;
  const child = server;
  child.kill('SIGTERM');
  await until(() => child.exitCode !== null || child.signalCode !== null, 'server shutdown', 10000).catch(() => child.kill('SIGKILL'));
};
const screenshot = async (name) => { await page.screenshot({ path: join(artifacts, name), fullPage: true }); report.screenshots.push(name); };
const send = async (text) => {
  await page.locator('#composer').fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
};
const settled = () => until(async () => !(await snapshot()).snapshot.state.busy, 'native agent_settled', 35000);
const messageCount = async () => (await snapshot()).snapshot.state.messages.length;
const thinkingDeltas = () => frames.filter(frame => frame.type === 'event' && frame.event?.assistantMessageEvent?.type === 'thinking_delta').length;
/** Open the first tool chain. A tool-only process is itself the chain
 *  (details.turn-process-tools); a mixed process nests a .tool-chain. */
const openFirstToolChain = async (scope = page) => {
  const chain = scope.locator('.turn-process-tools, .turn-process:not(.turn-process-tools) .tool-chain').first();
  await chain.waitFor();
  const outer = chain.locator('xpath=ancestor-or-self::details[contains(@class,"turn-process")][1]');
  if (await outer.getAttribute('open') === null) await outer.locator(':scope > summary').click();
  if (await chain.getAttribute('open') === null) await chain.locator(':scope > summary').click();
};
const inspectLastThinking = async () => {
  const thinking = page.locator('.thinking').last();
  await thinking.waitFor({ state: 'attached' });
  // Since the 2026-10-15 timeline change, a reply's thinking is one row of its
  // own; it is only nested in a process section in older layouts.
  const process = thinking.locator('xpath=ancestor::details[contains(@class,"turn-process")]');
  if (await process.count()) {
    // Fast completion can fold the process before automation reaches its child.
    // Focus the outer summary first to protect inspection from a background fold.
    await process.locator(':scope > summary').focus();
    if (await process.getAttribute('open') === null) await process.locator(':scope > summary').click();
  }
  if (await thinking.getAttribute('open') === null) await thinking.locator(':scope > summary').click();
};

try {
  await startServer();
  browser = await playwright.chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  // This only remembers and closes real browser sockets; no frames are fabricated.
  await context.addInitScript(() => {
    window.__checkSockets = [];
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) { super(...args); window.__checkSockets.push(this); }
    };
  });
  page = await context.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/stop')) stops.push(request.url());
    if (request.method() !== 'POST' || !new URL(request.url()).pathname.endsWith('/command')) return;
    try { commands.push(request.postDataJSON()); } catch {}
  });
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => { try { frames.push(JSON.parse(String(payload))); } catch {} }));
  await page.goto(origin);
  await page.locator('.new-session-button').click();
  await page.getByLabel('项目目录', { exact: false }).fill(fixture.cwd);
  await page.getByPlaceholder('这次准备做什么？').fill('原生链路浏览器验收');
  const creation = page.waitForResponse(response => response.url() === `${origin}/api/sessions` && response.request().method() === 'POST');
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  sessionId = (await (await creation).json()).id;
  assert.ok(sessionId);
  await page.locator('#composer').waitFor();
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'live session connection');
  check('Create a real pi session through browser UI');

  if (supplement) {
    const requestCount = provider.requests.length;
    await send("!printf 'PI_WEB_DIRECT_BASH_OK\\n'");
    await until(async () => Object.values((await snapshot()).snapshot.state.bash).some(value => value.output.includes('PI_WEB_DIRECT_BASH_OK')), 'direct native bash output');
    assert.ok(commands.some(command => command.type === 'bash' && command.excludeFromContext === false && command.command.includes('PI_WEB_DIRECT_BASH_OK')));
    assert.equal(provider.requests.length, requestCount);
    check('! shell input executes native bash without a model request');

    await send("!!printf 'PI_WEB_LONG_BASH_START\\n'; sleep 15; printf 'PI_WEB_LONG_BASH_END\\n'");
    await until(async () => Object.values((await snapshot()).snapshot.state.bash).some(value => value.output.includes('PI_WEB_LONG_BASH_START') && value.status === 'running'), 'long native bash running');
    await page.getByRole('button', { name: '停止当前任务' }).click();
    await until(async () => Object.values((await snapshot()).snapshot.state.bash).every(value => value.status !== 'running'), 'abort_bash releases shell');
    assert.ok(commands.some(command => command.type === 'bash' && command.excludeFromContext === true));
    assert.equal(stops.length, 1);
    assert.ok(!Object.values((await snapshot()).snapshot.state.bash).some(value => value.output.includes('PI_WEB_LONG_BASH_END')));
    assert.equal(provider.requests.length, requestCount);
    check('!! excludes shell context and the stop endpoint cancels native bash');

    await send('/fixture-dialog');
    await page.getByRole('heading', { name: '验收：选择', exact: true }).waitFor();
    await page.getByRole('button', { name: '继续验收', exact: true }).click();
    await page.getByRole('heading', { name: '验收：确认', exact: true }).waitFor();
    await page.getByRole('button', { name: '是，继续', exact: true }).click();
    await page.getByRole('heading', { name: '验收：输入', exact: true }).waitFor();
    const socketsBefore = await page.evaluate(() => window.__checkSockets.length);
    await page.evaluate(() => window.__checkSockets.at(-1).close(4000, 'extension dialog reconnect check'));
    await until(async () => await page.evaluate(count => window.__checkSockets.length > count, socketsBefore), 'dialog transport reconnect');
    await page.getByLabel('验收：输入', { exact: true }).fill('fixture-input');
    await page.getByRole('button', { name: '提交回复', exact: true }).click();
    await page.getByRole('heading', { name: '验收：编辑', exact: true }).waitFor();
    await page.getByLabel('验收：编辑', { exact: true }).fill('fixture-editor\n第二行');
    await page.getByRole('button', { name: '提交回复', exact: true }).click();
    await page.getByText('FIXTURE_DIALOGS_OK', { exact: false }).waitFor();
    assert.ok(commands.some(command => command.type === 'extension_ui_response' && command.value === 'fixture-input'));
    assert.ok(commands.some(command => command.type === 'extension_ui_response' && command.value === 'fixture-editor\n第二行'));
    assert.equal(provider.requests.length, requestCount);
    check('Native extension select/confirm/input/editor respond, including input after reconnect');
    await screenshot('native-extension-dialogs.png');
  }

  await page.locator('#thinking-level').click();
  await page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: /^low$/ }) }).click();
  await until(async () => (await snapshot()).snapshot.state.native.thinkingLevel === 'low', 'thinking setting');
  await page.locator('.model-picker').click();
  await page.locator('.model-option').filter({ hasText: 'fixture-fast' }).click();
  await until(async () => (await snapshot()).snapshot.state.native.model.id === 'fixture-fast', 'fast model selected');
  await page.locator('.model-picker').click();
  await page.locator('.model-option').filter({ hasText: FIXTURE_MODEL }).click();
  await until(async () => (await snapshot()).snapshot.state.native.model.id === FIXTURE_MODEL, 'reasoning model selected');
  await page.locator('#thinking-level').click();
  await page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: /^high$/ }) }).click();
  await until(async () => (await snapshot()).snapshot.state.native.thinkingLevel === 'high', 'high thinking selected');
  check('Model and thinking controls send native RPC settings');

  await send('读取 FIXTURE.md，说明原生会话恢复的结果。');
  await inspectLastThinking();
  await page.locator('.markdown').filter({ hasText: FIXTURE_ANSWER }).last().waitFor({ timeout: 20000 });
  await settled();
  await openFirstToolChain();
  await page.locator('.tool-record summary').filter({ hasText: 'read' }).first().click();
  await page.locator('.tool-content').filter({ hasText: FIXTURE_TEXT }).first().waitFor();
  assert.ok(provider.requests.some(request => request.phase === 'answer' && request.toolResults.some(result => result.includes(FIXTURE_TEXT))));
  assert.ok(frames.some(frame => frame.event?.type === 'tool_execution_end'));
  check('Native pi thinking, streamed text and real read execution through local SSE', { providerRequests: provider.requests.length });
  await screenshot('desktop-native-session.png');

  const thinkingBefore = await page.locator('.thinking').count();
  await send('慢速输出，验证选区和断线后继续。');
  await until(() => provider.requests.filter(request => request.prompt.includes('慢速')).length > 0, 'slow model request');
  await until(async () => await page.locator('.thinking').count() > thinkingBefore, 'new thinking block rendered');
  await inspectLastThinking();
  // Inspection mounts the text asynchronously. Scope the wait to the new
  // block so the previous turn's already long text cannot satisfy it early.
  const streamedThinking = page.locator('.thinking').last().locator('.thinking-text').last();
  await until(async () => (await streamedThinking.textContent()).length >= 35, 'selectable streamed thinking');
  const forward = await streamedThinking.evaluate(element => {
    const text = element.firstChild;
    const selection = getSelection();
    selection.setBaseAndExtent(text, 3, text, 25);
    return { text: selection.toString(), anchor: selection.anchorOffset, focus: selection.focusOffset };
  });
  assert.ok(forward.text.length > 0);
  const forwardBefore = thinkingDeltas();
  await until(() => thinkingDeltas() >= forwardBefore + 4, 'thinking increments under forward selection');
  assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset })), forward);
  await page.locator('.conversation-scroll').evaluate(element => { element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 120); });
  const readingScroll = await page.locator('.conversation-scroll').evaluate(element => element.scrollTop);
  const selected = await streamedThinking.evaluate(element => {
    const text = element.firstChild;
    const selection = getSelection();
    selection.setBaseAndExtent(text, 25, text, 3);
    return { text: selection.toString(), anchor: selection.anchorOffset, focus: selection.focusOffset };
  });
  assert.ok(selected.text.length > 0, 'selection must contain visible streamed thinking');
  const before = thinkingDeltas();
  await until(() => thinkingDeltas() >= before + 4, 'thinking increments under selection');
  assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset })), selected);
  assert.ok(Math.abs(await page.locator('.conversation-scroll').evaluate(element => element.scrollTop) - readingScroll) <= 1, 'streaming must preserve the selected reading position');
  const socketCount = await page.evaluate(() => window.__checkSockets.length);
  await page.evaluate(() => window.__checkSockets.at(-1).close(4000, 'browser check disconnect'));
  await until(async () => await page.evaluate(count => window.__checkSockets.length > count, socketCount), 'WebSocket reconnect');
  await settled();
  assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset })), selected);
  assert.equal(await page.locator('.thinking').last().getAttribute('open'), '');
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.locator('.markdown').filter({ hasText: '慢速输出用于验证' }).last().waitFor();
  assert.equal(provider.requests.filter(request => request.prompt.includes('慢速') && request.phase === 'tool').length, 1, 'reconnect must not duplicate the prompt');
  check('Forward/backward selections and reading position survive increments; selection survives completion and genuine WebSocket reconnect');
  await screenshot('desktop-reconnected.png');

  await send('slow 请生成可中断的输出。');
  await page.getByRole('button', { name: '停止当前任务' }).waitFor();
  await until(() => provider.requests.some(request => request.prompt.startsWith('slow')), 'abortable request started');
  await page.getByRole('button', { name: '停止当前任务' }).click();
  await settled();
  assert.ok(!provider.requests.some(request => request.prompt.startsWith('slow') && request.phase === 'answer'));
  check('Stop button aborts the native agent without continuing tools');

  await send('[provider-error] 验证模型出错时的可见反馈。');
  await page.locator('.inline-error').filter({ hasText: 'fixture-provider-error' }).last().waitFor();
  await settled();
  check('Native provider error is visible and releases the running state');

  const countBeforeRestart = await messageCount();
  const url = page.url();
  await stopServer();
  await startServer();
  await page.goto(url);
  await page.locator('#composer').waitFor();
  await page.locator('.markdown').filter({ hasText: FIXTURE_ANSWER }).first().waitFor();
  assert.equal(await messageCount(), countBeforeRestart);
  // Restored completed replies now start with untouched process segments folded.
  await openFirstToolChain();
  await page.locator('.tool-record summary').filter({ hasText: 'read' }).first().click();
  await page.locator('.tool-content').filter({ hasText: FIXTURE_TEXT }).first().waitFor();
  check('Server restart restores native messages and tool results from persisted session');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#composer').fill('手机草稿：继续检查会话');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'mobile page must not overflow horizontally');
  const input = await page.locator('#composer').boundingBox();
  assert.ok(input && input.width > 200 && input.x >= 0 && input.x + input.width <= 390);
  await page.getByRole('button', { name: '打开会话菜单' }).click();
  await page.locator('.sidebar.sidebar-open').waitFor();
  await screenshot('mobile-sessions.png');
  await page.locator('.sidebar .icon-button[aria-label="关闭会话菜单"]').click();
  await screenshot('mobile-conversation.png');
  await page.reload();
  await until(async () => await page.locator('#composer').inputValue() === '手机草稿：继续检查会话', 'mobile draft restoration');
  check('390px mobile layout, session drawer and draft restoration');
  assert.equal(report.pageErrors.length, 0, 'browser must not throw uncaught errors');
  check('No browser page errors');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  if (page) await screenshot('failure.png').catch(() => {});
  process.exitCode = 1;
  console.error(error);
} finally {
  report.nativeEventTypes = [...new Set(frames.filter(frame => frame.type === 'event').map(frame => frame.event.type))];
  report.requests = provider.requests;
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(artifacts, 'server.log'), serverLog);
  await browser?.close();
  await stopServer();
  await provider.close();
  await fixture.cleanup();
  console.log(`Browser evidence: ${artifacts}/report.json`);
}
