/** MockPi events → real HTTP/WebSocket → production UI. No model credentials
 * or user sessions. Build first: node --import tsx scripts/check-reply-timeline.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-reply-timeline-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/reply-timeline');
await mkdir(artifacts, { recursive: true });
let rpc, browser, page, timestamp = Date.now();
const registry = new SessionRegistry({ dataDir: join(root, 'data'), agentDir: join(root, 'agent'), defaultCwd: root,
  listNative: async () => [], prewarmIdle: false, prewarmLimit: 0, idleTimeoutMs: 0,
  processFactory: options => { rpc = new MockPi(options); return rpc; },
});
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [], screenshots: [] };
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const until = async (predicate, description) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw new Error(`Timed out: ${description}`);
};
const event = value => rpc.nativeEvent(value);
const complete = message => { event({ type: 'message_end', message }); rpc.messages.push(message); };
const start = () => { const message = { role: 'assistant', model: 'Timeline fixture', timestamp: ++timestamp, content: [] }; event({ type: 'message_start', message }); return message; };
const update = (type, contentIndex, extra = {}) => event({ type: 'message_update', assistantMessageEvent: { type, contentIndex, ...extra } });
const thinking = (index, value) => { update('thinking_start', index); update('thinking_delta', index, { delta: value }); };
const text = (index, value) => { update('text_start', index); update('text_delta', index, { delta: value }); };
const settle = () => { rpc.native.isStreaming = false; event({ type: 'agent_settled' }); };
const reply = () => page.locator('.turn-reply').last();
const order = () => reply().locator(':scope > .message-body').evaluate(element => [...element.children]
  .filter(child => child.matches('.thinking,.turn-process,.markdown')).map(child => child.matches('.thinking') ? 'thinking' : child.matches('.turn-process') ? 'process' : 'answer'));
const screenshot = async name => { await page.screenshot({ path: join(artifacts, name) }); report.screenshots.push(name); };
const selection = () => page.evaluate(() => ({ text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset }));
const prompt = async value => {
  const count = rpc.calls.length;
  await page.locator('#composer').fill(value);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(() => rpc.calls.slice(count).some(call => call.type === 'prompt'), 'browser prompt');
  const message = { role: 'user', timestamp: ++timestamp, content: value };
  event({ type: 'message_start', message }); complete(message);
};

try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { id } = await registry.create({ cwd: root, name: '时间线验收' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    window.auditSockets = [];
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket { constructor(...args) { super(...args); window.auditSockets.push(this); } };
  });
  page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?session=${id}`);
  await page.locator('#composer').waitFor();
  await page.waitForFunction(() => document.querySelector('.connection-indicator')?.textContent.includes('已连接'));

  await prompt('按顺序检查项目，并报告进展。');
  const first = start();
  thinking(0, '先检查目录结构，再确认需要读取的文件。');
  await reply().locator('.thinking-live').waitFor();
  assert.deepEqual(await order(), ['thinking']);
  assert.equal(await reply().locator('.thinking[open]').count(), 0);
  assert.equal(await reply().locator('.thinking-preview,.thinking-text').count(), 0, 'collapsed thinking does not mount or preview its text');
  // Deliberately omit thinking_end: text_start must still end its live label.
  const progress = '已确认目录结构。接下来读取配置文件，再检查测试入口。';
  text(1, progress);
  await reply().locator('.markdown').filter({ hasText: progress }).waitFor();
  assert.equal(await reply().locator('.thinking-live').count(), 0);
  assert.deepEqual(await order(), ['thinking', 'answer']);
  await reply().locator('.markdown').evaluate(element => { window.auditAnswer = element; });
  update('text_end', 1, { content: progress });
  update('toolcall_start', 2, { id: '', toolName: 'read' });
  await reply().locator('.turn-process-tools').waitFor();
  assert.equal(await reply().locator('.tool-record').count(), 0, 'tool records mount only when the chain is inspected');
  await reply().locator('.turn-process-tools > summary').click();
  await reply().locator('.tool-record').waitFor();
  await reply().locator('.tool-record').evaluate(element => { window.auditTool = element; });
  const call = { type: 'toolCall', id: 'timeline-read', name: 'read', arguments: { path: 'package.json' } };
  update('toolcall_end', 2, { toolCall: call });
  first.content = [{ type: 'thinking', thinking: '先检查目录结构，再确认需要读取的文件。' }, { type: 'text', text: progress }, call];
  complete(first);
  event({ type: 'tool_execution_start', toolCallId: call.id, toolName: 'read', args: call.arguments });
  await until(async () => (await reply().locator('.tool-state').innerText()) === '执行中', 'tool starts');
  assert.equal(await reply().locator('.turn-process[open]').count(), 1, 'message_end is not turn completion');
  assert.deepEqual(await order(), ['thinking', 'answer', 'process']);
  assert.equal(await page.evaluate(() => document.querySelector('.tool-record') === window.auditTool), true);
  check('One collapsed thinking row has no outer process card; text and tools keep source order and phase liveness');
  await screenshot('desktop-tool-running.png');

  event({ type: 'tool_execution_end', toolCallId: call.id, toolName: 'read', result: { content: [{ type: 'text', text: 'fixture configuration' }] }, isError: false });
  const second = start();
  let reasoning = '配置已经读取，现在核对启动命令和测试入口，避免遗漏执行所需的依赖。'.repeat(15);
  thinking(0, reasoning);
  await reply().locator('.thinking-live').waitFor();
  assert.deepEqual(await order(), ['thinking', 'answer', 'process']);
  assert.equal(await reply().locator('.thinking').count(), 1, 'later thinking reuses the original disclosure');
  assert.equal(await reply().locator('.thinking[open]').count(), 0, 'later thinking does not auto-open the disclosure');
  assert.equal(await page.evaluate(() => document.querySelector('.tool-record') === window.auditTool), true);
  assert.equal(await reply().locator('.thinking-live').count(), 1);
  await reply().locator('.thinking').last().locator('summary').click();
  const reasoningText = reply().locator('.thinking-text').last();
  await reasoningText.waitFor();
  assert.equal(await reply().locator('.thinking-step').count(), 2, 'each model message keeps its own reasoning step');
  assert.equal(await reply().locator('.thinking-next').count(), 0, 'progress text, not reasoning, preceded the read call');
  const select = async reverse => reasoningText.evaluate((element, reverse) => {
    const node = element.firstChild; getSelection().setBaseAndExtent(node, reverse ? 25 : 3, node, reverse ? 3 : 25);
    return { text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset };
  }, reverse);
  const forward = await select(false);
  update('thinking_delta', 0, { delta: '正在核对目录。' }); reasoning += '正在核对目录。';
  await page.waitForTimeout(100);
  assert.deepEqual(await selection(), forward);
  const backward = await select(true);
  await page.locator('.conversation-scroll').evaluate(element => { element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 120); });
  const readingScroll = await page.locator('.conversation-scroll').evaluate(element => element.scrollTop);
  update('thinking_delta', 0, { delta: '入口已确认。' }); reasoning += '入口已确认。';
  await page.waitForTimeout(100);
  assert.deepEqual(await selection(), backward);
  await reasoningText.evaluate(element => { window.auditReasoning = element; });
  const answer = '检查完成：启动命令和测试入口均已确认。你可以运行项目现有的开发脚本继续工作。';
  update('thinking_end', 0, { content: reasoning });
  text(1, answer);
  await reply().locator('.markdown').filter({ hasText: answer }).waitFor();
  assert.deepEqual(await order(), ['thinking', 'answer', 'process', 'answer']);
  assert.deepEqual(await selection(), backward);
  assert.equal(await reply().locator('.thinking-live').count(), 0);
  second.content = [{ type: 'thinking', thinking: reasoning }, { type: 'text', text: answer }];
  second.stopReason = 'stop'; complete(second); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'turn settles');
  assert.deepEqual(await selection(), backward);
  assert.ok(Math.abs(await page.locator('.conversation-scroll').evaluate(element => element.scrollTop) - readingScroll) <= 1, 'completion must preserve the selected reading position');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.thinking-text')[1] === window.auditReasoning && document.querySelector('.markdown') === window.auditAnswer), true);
  assert.equal(await reply().locator('.thinking[open]').count(), 1);
  assert.equal(await reply().locator('.turn-process[open]').count(), 1, 'selection prevents automatic folding');
  assert.equal(await reply().locator('.thinking').count(), 1);
  assert.match(await reply().locator('.thinking-panel').textContent(), /^先检查目录结构[\s\S]*配置已经读取/);
  const socketCount = await page.evaluate(() => window.auditSockets.length);
  await page.evaluate(() => window.auditSockets.at(-1).close(4000, 'timeline reconnect test'));
  await until(async () => await page.evaluate(count => window.auditSockets.length > count && document.querySelector('.connection-indicator')?.textContent.includes('已连接'), socketCount), 'reconnect');
  assert.deepEqual(await selection(), backward);
  assert.deepEqual(await order(), ['thinking', 'answer', 'process', 'answer']);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.thinking-text')[1] === window.auditReasoning && document.querySelector('.markdown') === window.auditAnswer), true);
  await page.evaluate(() => getSelection().removeAllRanges());
  await screenshot('desktop-completed-inspected.png');
  check('Repeated reasoning appends to one disclosure; forward/backward selections and DOM survive phases, completion and genuine reconnect');

  await prompt('无需展开过程，完成后只读回答。');
  const untouched = start(); thinking(0, '确认设置。'); text(1, '设置检查完成。');
  await reply().locator('.markdown').filter({ hasText: '设置检查完成。' }).waitFor();
  assert.equal(await reply().locator('.thinking[open]').count(), 0);
  untouched.content = [{ type: 'thinking', thinking: '确认设置。' }, { type: 'text', text: '设置检查完成。' }];
  untouched.stopReason = 'stop'; complete(untouched); settle();
  await until(async () => await reply().locator('.turn-process[open]').count() === 0, 'untouched process folds only after turn completion');
  assert.equal(await reply().locator('.markdown').isVisible(), true);
  await reply().locator('.thinking > summary').focus(); await page.keyboard.press('Enter');
  await reply().locator('.thinking-text').waitFor();
  assert.equal(await reply().locator('.turn-process').count(), 0, 'no redundant process wrapper');
  check('Completed untouched thinking stays collapsed; a single keyboard action opens full reasoning');

  await prompt('阅读正文时不要收起上面的过程。');
  const readingReply = start(); thinking(0, '确认阅读位置。'); text(1, '这段正文正在被阅读，完成后不应改变位置。');
  await reply().locator('.markdown').filter({ hasText: '这段正文正在被阅读' }).waitFor();
  await reply().locator('.thinking > summary').click();
  await reply().locator('.thinking-text').waitFor();
  await reply().locator('.markdown').click();
  readingReply.content = [{ type: 'thinking', thinking: '确认阅读位置。' }, { type: 'text', text: '这段正文正在被阅读，完成后不应改变位置。' }];
  readingReply.stopReason = 'stop'; complete(readingReply); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'reading reply settles');
  assert.equal(await reply().locator('.thinking[open]').count(), 1);
  check('Interacting with answer text protects the entire reply from completion-time folding');

  await prompt('工具失败时保留现场。');
  const failed = start();
  const failedCall = { type: 'toolCall', id: 'timeline-failed', name: 'read', arguments: { path: 'missing.json' } };
  update('toolcall_start', 0, { id: failedCall.id, toolName: 'read' });
  update('toolcall_end', 0, { toolCall: failedCall });
  text(1, '读取失败，请确认文件路径。');
  event({ type: 'tool_execution_start', toolCallId: failedCall.id, toolName: 'read' });
  event({ type: 'tool_execution_end', toolCallId: failedCall.id, toolName: 'read', result: { content: [{ type: 'text', text: 'fixture missing file' }] }, isError: true });
  failed.content = [failedCall, { type: 'text', text: '读取失败，请确认文件路径。' }]; failed.stopReason = 'stop'; complete(failed); settle();
  await reply().locator('.turn-process-tools.tool-chain-error').waitFor();
  assert.equal(await reply().locator('.turn-process-tools > summary .tool-chain-failures').innerText(), '1 失败');
  await reply().locator('.turn-process-tools > summary').click();
  await reply().locator('.tool-error').waitFor();
  assert.equal(await reply().locator('.turn-process[open]').count(), 1);
  check('Failed tools stay visible after completion rather than disappearing into a folded process');

  await prompt('仅有思考时也要能阅读。');
  const only = start(); thinking(0, '这里只返回思考，需要继续获取完整答复。');
  only.content = [{ type: 'thinking', thinking: '这里只返回思考，需要继续获取完整答复。' }];
  only.stopReason = 'stop'; complete(only); settle();
  await reply().locator('.thinking-text').waitFor();
  assert.equal(await reply().locator('.thinking[open]').count(), 1);
  assert.equal(await reply().locator('.turn-process').count(), 0);
  await reply().locator('.generation-notice').waitFor();
  check('Thinking-only completion stays readable with a continuation notice');

  await prompt('连续多次思考也只显示一个入口。');
  const repeated = [];
  for (let index = 0; index < 8; index++) {
    const message = start(); repeated.push(message);
    thinking(0, `第 ${index + 1} 次检查：保留所有思考原文。`);
    text(1, `已完成第 ${index + 1} 项检查。`);
    message.content = [{ type: 'thinking', thinking: `第 ${index + 1} 次检查：保留所有思考原文。` }, { type: 'text', text: `已完成第 ${index + 1} 项检查。` }];
    complete(message);
  }
  await until(async () => await reply().locator('.markdown').count() === 8, 'eight model messages');
  assert.equal(await reply().locator('.thinking').count(), 1);
  assert.equal(await reply().locator('.thinking[open],.thinking-text,.turn-process').count(), 0);
  assert.equal(await reply().locator('.thinking-meta').textContent(), '8 段');
  await reply().locator('.thinking > summary').evaluate(element => { window.repeatedDisclosure = element.parentElement; });
  await screenshot('desktop-eight-thoughts.png');
  await reply().locator('.thinking > summary').click();
  const collected = reply().locator('.thinking-text').first(); await collected.waitFor();
  assert.deepEqual(await reply().locator('.thinking-text').allTextContents(), repeated.map(message => message.content[0].thinking));
  const picked = await collected.evaluate(element => {
    window.repeatedText = element;
    getSelection().setBaseAndExtent(element.firstChild, 15, element.firstChild, 2);
    return getSelection().toString();
  });
  const ninth = start(); thinking(0, '第 9 次检查：选字时不要更换文本节点。');
  await until(async () => await reply().locator('.thinking-meta').textContent() === '9 段', 'ninth thought appended');
  assert.equal(await collected.evaluate(element => element === window.repeatedText), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), picked);
  await page.evaluate(() => getSelection().removeAllRanges());
  await until(async () => (await reply().locator('.thinking-text').last().textContent()).includes('第 9 次检查'), 'ninth step streams');
  await reply().locator('.thinking > summary').click();
  text(1, '所有检查已完成。');
  ninth.content = [{ type: 'thinking', thinking: '第 9 次检查：选字时不要更换文本节点。' }, { type: 'text', text: '所有检查已完成。' }];
  complete(ninth); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'repeated fixture settles');
  assert.equal(await reply().locator('.thinking').evaluate(element => element === window.repeatedDisclosure && !element.open), true);
  await page.reload(); await page.locator('#composer').waitFor();
  await reply().locator('.thinking > summary').waitFor();
  assert.equal(await reply().locator('.thinking').count(), 1);
  assert.equal(await reply().locator('.thinking-meta').textContent(), '9 段');
  assert.equal(await reply().locator('.thinking[open],.thinking-text').count(), 0);
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await reply().locator('.thinking').scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    if (width <= 390) assert.ok(await reply().locator('.thinking > summary').evaluate(element => element.getBoundingClientRect().height) >= 44);
    await screenshot(`compact-${width}.png`);
  }
  check('Nine thoughts across model messages share one stable row; selection, manual closing, page reload and 320/390/768px are protected');

  await prompt('长任务中底部要能看到当前想法。');
  const working = start(); thinking(0, '先确认测试命令。\n需要运行完整测试，看看失败在哪里');
  const runCall = { type: 'toolCall', id: 'timeline-bash', name: 'bash', arguments: { command: 'npm test' } };
  update('toolcall_start', 1, { id: runCall.id, toolName: 'bash' }); update('toolcall_end', 1, { toolCall: runCall });
  working.content = [{ type: 'thinking', thinking: '先确认测试命令。\n需要运行完整测试，看看失败在哪里' }, runCall]; complete(working);
  event({ type: 'tool_execution_start', toolCallId: runCall.id, toolName: 'bash', args: runCall.arguments });
  const runThought = page.locator('.run-status .run-thought');
  await until(async () => await runThought.count() === 1 && await runThought.textContent() === '需要运行完整测试，看看失败在哪里', 'live edge shows the latest reasoning line while tools run');
  assert.equal(await page.locator('.run-status [role="status"]').textContent(), 'pi 正在工作', 'reasoning is not inside the announced status');
  assert.equal(await reply().locator('.thinking[open]').count(), 0, 'the collected row stays collapsed');
  await screenshot('desktop-live-thought.png');
  event({ type: 'tool_execution_end', toolCallId: runCall.id, toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });
  const finishing = start(); text(0, '测试全部通过。');
  await reply().locator('.markdown').filter({ hasText: '测试全部通过。' }).waitFor();
  assert.equal(await runThought.count(), 0, 'answer text supersedes the reasoning line');
  finishing.content = [{ type: 'text', text: '测试全部通过。' }]; finishing.stopReason = 'stop'; complete(finishing); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'live-thought fixture settles');
  await reply().locator('.thinking > summary').click();
  assert.equal(await reply().locator('.thinking-next').textContent(), '运行 npm test');
  check('While tools run, the bottom status shows the latest reasoning line; expanded reasoning names the call each step led to');

  await page.setViewportSize({ width: 390, height: 844 });
  await prompt('在手机上显示进展并停止。');
  const stopped = start(); text(0, '先报告已完成的检查。'); thinking(1, '继续检查尚未确认的配置。');
  await reply().locator('.thinking-live').waitFor();
  assert.deepEqual(await order(), ['answer', 'thinking']);
  assert.equal(await reply().locator('.thinking > summary').evaluate(element => element.getBoundingClientRect().height >= 44), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
  await screenshot('mobile-running.png');
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  await until(async () => await reply().locator('.thinking-live').count() === 0, 'stop clears live thinking even without message_end');
  assert.equal(await reply().locator('.thinking').count(), 1);
  assert.deepEqual(await order(), ['answer', 'thinking']);
  await screenshot('mobile-stopped.png');
  check('390px viewport remains readable; stopping clears thinking status and preserves partial output without message_end');

  assert.deepEqual(report.pageErrors, []);
  check('No uncaught browser errors; all execution is isolated MockPi, not a real model');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error);
  try { await screenshot('failure.png'); } catch {}
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Browser evidence: ${artifacts}/report.json`);
}
