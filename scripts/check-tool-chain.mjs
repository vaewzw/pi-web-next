/** Isolated MockPi → production HTTP/WebSocket/UI; no model or user data. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-tool-chain-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/tool-chain');
await mkdir(artifacts, { recursive: true });
let rpc, browser, page, timestamp = Date.now();
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), agentDir: join(root, 'agent'), defaultCwd: root,
  listNative: async () => [], prewarmIdle: false, prewarmLimit: 0, idleTimeoutMs: 0,
  processFactory: options => { rpc = new MockPi(options); processes.push(rpc); return rpc; },
});
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [], screenshots: [], measurements: {} };
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const until = async (predicate, description) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
  throw new Error(`Timed out: ${description}`);
};
const event = value => rpc.nativeEvent(value);
const complete = message => { event({ type: 'message_end', message }); rpc.messages.push(message); };
const start = () => { const message = { role: 'assistant', model: '工具链验收 · 模拟', timestamp: ++timestamp, content: [] }; event({ type: 'message_start', message }); return message; };
const update = (type, contentIndex, extra = {}) => event({ type: 'message_update', assistantMessageEvent: { type, contentIndex, ...extra } });
const text = (index, value) => { update('text_start', index); update('text_delta', index, { delta: value }); };
const settle = () => { rpc.native.isStreaming = false; event({ type: 'agent_settled' }); };
const reply = () => page.locator('.turn-reply').last();
// Flat tool-only segments expose the outer summary; mixed ones retain a chain.
const chain = () => reply().locator('.turn-process-tools, .turn-process:not(.turn-process-tools) .tool-chain').first();
const rawPreview = () => chain().locator('.tool-chain-preview').evaluate(element => {
  const copy = element.cloneNode(true); copy.querySelector('.tool-action')?.remove(); return copy.textContent;
});
const screenshot = async name => { await page.screenshot({ path: join(artifacts, name) }); report.screenshots.push(name); };
const prompt = async value => {
  // Stop may retire the process; observe the next prompt across replacements.
  const count = processes.flatMap(process => process.calls).filter(call => call.type === 'prompt').length;
  await page.locator('#composer').fill(value);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(() => processes.flatMap(process => process.calls).filter(call => call.type === 'prompt').length > count, 'browser prompt');
  const message = { role: 'user', timestamp: ++timestamp, content: value };
  event({ type: 'message_start', message }); complete(message);
};
const addCall = (message, index, id, name = 'read', args = { path: `web/components/file-${id}.tsx` }) => {
  const call = { type: 'toolCall', id, name, arguments: args };
  update('toolcall_start', index, { id, toolName: name });
  update('toolcall_end', index, { toolCall: call });
  message.content[index] = call;
  event({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  return call;
};
const finish = (call, failed = false) => {
  const content = [{ type: 'text', text: failed ? '文件不存在，请核对路径。' : `已读取 ${call.id}：保留这段输出用于选区验证。` }];
  event({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result: { content }, isError: failed });
  complete({ role: 'toolResult', timestamp: ++timestamp, toolCallId: call.id, toolName: call.name, content, isError: failed });
};

try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { id } = await registry.create({ cwd: root, name: '紧凑工具链验收' });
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
  await page.waitForFunction(() => document.querySelector('.connection-indicator')?.textContent.includes('已连接'));

  await prompt('检查配置、组件与测试文件，完成后汇总。');
  const first = start();
  update('thinking_start', 0); update('thinking_delta', 0, { delta: '先读取配置和相关组件，再运行测试。' });
  update('thinking_end', 0, { content: '先读取配置和相关组件，再运行测试。' });
  first.content[0] = { type: 'thinking', thinking: '先读取配置和相关组件，再运行测试。' };
  const calls = [];
  for (let i = 1; i <= 8; i++) calls.push(addCall(first, i, `batch-${i}`, i > 6 ? 'bash' : 'read', i > 6 ? { command: i === 8 ? 'npm run typecheck && npm test' : 'rg -n toolCall web test' } : { path: `web/components/Conversation-${i}.tsx` }));
  complete(first);
  await until(async () => (await chain().locator('.tool-chain-state').innerText()).includes('8 执行中'), 'parallel call count');
  for (const call of calls.slice(0, 7)) finish(call);
  await until(async () => (await chain().locator('.tool-chain-label').innerText()).includes('8'), 'eight calls merge');
  assert.equal(await reply().locator('.tool-chain').count(), 1);
  assert.equal(await reply().locator('.tool-record').count(), 0);
  assert.match(await chain().locator('.tool-chain-names').innerText(), /read ×6、bash ×2/);
  assert.equal(await rawPreview(), 'npm run typecheck && npm test');
  assert.match(await chain().locator('.tool-chain-state').innerText(), /执行中/);
  report.measurements.collapsedHeight = await chain().evaluate(element => element.getBoundingClientRect().height);
  assert.ok(report.measurements.collapsedHeight <= 36);
  await screenshot('desktop-collapsed.png');
  check('Eight consecutive calls occupy one 34px row, with tool counts and the actual running command');

  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await chain().scrollIntoViewIfNeeded();
    assert.ok(await chain().locator('summary').first().evaluate(element => element.getBoundingClientRect().height) >= 44);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.equal(await chain().locator('.tool-chain-state').isVisible(), true);
    const geometry = await chain().locator('.tool-chain-preview').evaluate(element => element.getBoundingClientRect().width);
    assert.ok(geometry > 50, `preview needs usable width at ${width}px: ${geometry}`);
    await screenshot(`mobile-${width}-collapsed.png`);
  }
  check('320px and 390px layouts retain count, command preview and status; touch targets are at least 44px');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await chain().locator('summary').first().focus(); await page.keyboard.press('Enter');
  await until(async () => (await chain().locator('.tool-record').count()) === 8, 'keyboard expands chain');
  assert.notEqual(await chain().locator('summary').first().evaluate(element => getComputedStyle(element).outlineStyle), 'none');
  await chain().locator('.tool-record').first().locator('summary').click();
  const output = chain().locator('.tool-record').first().locator('.tool-content pre').last();
  await output.waitFor();
  await screenshot('desktop-expanded.png');
  report.measurements.expandedHeight = await chain().evaluate(element => element.getBoundingClientRect().height);
  assert.ok(report.measurements.expandedHeight > report.measurements.collapsedHeight * 8);
  const selected = await output.evaluate(element => {
    window.auditOutput = element; window.auditChain = element.closest('.tool-chain');
    getSelection().setBaseAndExtent(element.firstChild, 20, element.firstChild, 5);
    return getSelection().toString();
  });
  finish(calls[7]);
  const second = start();
  const extra = addCall(second, 0, 'later', 'edit', { path: 'web/components/Conversation.tsx' });
  await until(async () => (await chain().locator('.tool-record').count()) === 9, 'cross-message call appends to inspected chain');
  assert.equal(await page.evaluate(() => document.querySelector('.tool-chain') === window.auditChain && document.querySelector('.tool-content pre:last-child') === window.auditOutput), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), selected);
  finish(extra);
  second.content = [extra]; complete(second);
  const final = start();
  const answer = '检查完成，组件与测试入口已确认。'; text(0, answer);
  final.content = [{ type: 'text', text: answer }]; final.stopReason = 'stop'; complete(final); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'settled');
  assert.equal(await chain().getAttribute('open'), '');
  assert.equal(await page.evaluate(() => getSelection().toString()), selected);
  assert.equal(await reply().locator('.markdown').innerText(), answer);
  const socketCount = await page.evaluate(() => window.auditSockets.length);
  await page.evaluate(() => window.auditSockets.at(-1).close(4000, 'tool-chain reconnect'));
  await until(async () => await page.evaluate(count => window.auditSockets.length > count && document.querySelector('.connection-indicator')?.textContent.includes('已连接'), socketCount), 'reconnect');
  assert.equal(await page.evaluate(() => document.querySelector('.tool-chain') === window.auditChain && getSelection().toString()), selected);
  await page.evaluate(() => getSelection().removeAllRanges());
  check('Inspection, selected output and chain DOM survive new model messages, completion and WebSocket reconnect');

  await prompt('失败时仍显示状态，停止后不要显示完成。');
  const failedMessage = start();
  const failed = addCall(failedMessage, 0, 'missing', 'read', { path: 'missing.json' });
  const running = addCall(failedMessage, 1, 'testing', 'bash', { command: 'npm test' });
  complete(failedMessage); finish(failed, true);
  await chain().locator('.tool-chain-failures').waitFor();
  assert.equal(await chain().locator('.tool-chain-failures').innerText(), '1 失败');
  assert.match(await chain().locator('.tool-chain-state').innerText(), /执行中/);
  assert.equal(await chain().locator('.tool-chain-icon').evaluate(element => getComputedStyle(element).color), 'rgb(40, 81, 59)', 'ongoing work keeps its live color while failures remain red separately');
  await page.setViewportSize({ width: 320, height: 844 });
  await chain().scrollIntoViewIfNeeded();
  assert.ok(await chain().locator('.tool-chain-preview').evaluate(element => element.getBoundingClientRect().width) > 30);
  await screenshot('mobile-failure-running.png');
  await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  await until(async () => await page.locator('.run-status').count() === 0, 'stop');
  assert.doesNotMatch(await chain().locator('.tool-chain-state').innerText(), /执行中/);
  assert.match(await chain().locator('.tool-chain-state').innerText(), /未完成/);
  assert.equal(await chain().locator('.tool-chain-failures').innerText(), '1 失败');
  await screenshot('mobile-stopped.png');
  await chain().locator(':scope > summary').click();
  await until(async () => await chain().locator('.tool-record').count() === 2, 'stopped records mount');
  assert.equal(await chain().locator('.spinning').count(), 0, 'stopped individual calls must not continue spinning');
  assert.deepEqual(await chain().locator('.tool-state').allTextContents(), ['失败', '未完成']);
  const failedProcess = reply().locator('.turn-process').first();
  await failedProcess.locator(':scope > summary').click();
  assert.equal(await failedProcess.locator('.tool-chain-failures').first().isVisible(), true, 'outer disclosure must not hide failure information');
  check('Failure count remains visible alongside live calls and after stopping; nested statuses agree even when the outer process is folded');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await prompt('接收工具参数时可展开详情。');
  const partialMessage = start();
  update('toolcall_start', 0, { id: '', toolName: 'read' });
  update('toolcall_delta', 0, { delta: '{"path":' });
  await chain().waitFor();
  await chain().locator('summary').first().click();
  await chain().locator('.tool-record > summary').click();
  await chain().locator('.tool-content').waitFor();
  await chain().evaluate(element => { window.auditPartialChain = element; window.auditPartialTool = element.querySelector('.tool-record'); });
  const partialCall = { type: 'toolCall', id: 'resolved-id', name: 'read', arguments: { path: 'package.json' } };
  update('toolcall_end', 0, { toolCall: partialCall });
  event({ type: 'tool_execution_start', toolCallId: partialCall.id, toolName: partialCall.name, args: partialCall.arguments });
  await until(async () => (await rawPreview()) === 'package.json', 'resolved arguments');
  assert.equal(await chain().evaluate(element => element === window.auditPartialChain && element.querySelector('.tool-record') === window.auditPartialTool && element.querySelector('.tool-record').open), true);
  finish(partialCall); partialMessage.content = [partialCall]; complete(partialMessage); settle();
  check('Resolving a partial call id keeps both chain and detail disclosure DOM/open state');

  await prompt('长路径、状态和展开行细节验证。');
  const polish = start();
  update('thinking_start', 0); update('thinking_delta', 0, { delta: '核对文件名与当前执行状态，保留清楚的摘要。' });
  await reply().locator('.thinking-live').waitFor();
  const liveThinkingColor = await reply().locator('.thinking-label').evaluate(element => getComputedStyle(element).color);
  assert.notEqual(liveThinkingColor, 'rgba(0, 0, 0, 0)', 'live thinking labels must not depend on animated transparent text');
  update('thinking_end', 0, { content: '核对文件名与当前执行状态，保留清楚的摘要。' });
  polish.content[0] = { type: 'thinking', thinking: '核对文件名与当前执行状态，保留清楚的摘要。' };
  const longName = addCall(polish, 1, 'long-name', 'workspace.external_provider.tools.inspect_configuration', { query: 'configuration' });
  const command = addCall(polish, 2, 'path-like-command', 'bash', { command: 'cat /root/vibecoding/pi-web-next/web/components/Conversation.tsx' });
  const longPath = '/root/vibecoding/pi-web-next/.data/outputs/ef29088d-c974-4620-b1b0-f6dcc90da162/project/web/components/Conversation.tsx';
  const pathCall = addCall(polish, 3, 'long-path', 'read', { path: longPath });
  finish(longName); finish(command); complete(polish);
  await until(async () => (await rawPreview()) === longPath, 'long path preview');
  assert.equal(await chain().locator('.tool-chain-preview').getAttribute('title'), longPath);
  assert.equal(await chain().locator('.tool-path-filename').textContent(), 'Conversation.tsx');
  report.measurements.polishWidths = [];
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await chain().scrollIntoViewIfNeeded();
    const geometry = await chain().evaluate(element => {
      const bounds = node => { const box = node.getBoundingClientRect(); return { x: box.x, right: box.right, width: box.width, height: box.height }; };
      return { summary: bounds(element.querySelector(':scope > summary')), preview: bounds(element.querySelector('.tool-chain-preview')),
        filename: bounds(element.querySelector('.tool-path-filename')), state: bounds(element.querySelector('.tool-chain-state')),
        prefixClipped: element.querySelector('.tool-path-prefix').scrollWidth > element.querySelector('.tool-path-prefix').clientWidth,
        filenameClipped: element.querySelector('.tool-path-filename').scrollWidth > element.querySelector('.tool-path-filename').clientWidth };
    });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.ok(geometry.preview.width > 50, `preview crowded at ${width}: ${JSON.stringify(geometry)}`);
    assert.ok(geometry.filename.right <= geometry.preview.right + 1);
    assert.ok(geometry.preview.right <= geometry.state.x + 1);
    assert.ok(geometry.summary.height >= (width <= 760 ? 44 : 34));
    assert.equal(geometry.prefixClipped, true);
    assert.equal(geometry.filenameClipped, false, `filename must remain intact at ${width}px`);
    report.measurements.polishWidths.push({ width, ...geometry });
    await screenshot(`polish-${width}-path.png`);
  }
  check('Long paths preserve filename priority and full original parameters across 320/390/768/1024/1440px');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await chain().locator(':scope > summary').click();
  const records = chain().locator('.tool-record');
  await until(async () => await records.count() === 3, 'polish detail records mount');
  assert.equal(await records.count(), 3);
  assert.equal(await records.nth(1).locator('.tool-path').count(), 0, 'commands are not reformatted as file paths');
  const nameGeometry = await records.first().locator('b').evaluate(element => ({ width: element.clientWidth, full: element.scrollWidth, title: element.title }));
  assert.ok(nameGeometry.full > nameGeometry.width);
  assert.equal(nameGeometry.title, 'workspace.external_provider.tools.inspect_configuration');
  await page.keyboard.press('Tab'); // Establish keyboard modality for focus-visible.
  for (const record of await records.all()) {
    assert.equal(await record.locator(':scope > summary > svg').count(), 1, 'one disclosure arrow, no duplicate decorative icons');
    await record.locator(':scope > summary').focus();
    assert.notEqual(await record.locator('summary').first().evaluate(element => getComputedStyle(element).outlineStyle), 'none');
  }
  await records.last().locator('summary').first().focus(); await page.keyboard.press('Enter');
  await records.last().locator('.tool-content').waitFor();
  assert.match(await records.last().locator('.tool-content pre').first().textContent(), /ef29088d-c974-4620-b1b0-f6dcc90da162/);
  const arrow = await records.last().locator('.tool-record-chevron').evaluate(element => getComputedStyle(element).transform);
  assert.notEqual(arrow, 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const target = records.first().locator(':scope > summary');
  // The pointer may have been resting on this row; let its 140ms hover fade finish.
  await page.mouse.move(0, 0); await page.waitForTimeout(160);
  const normalBackground = await target.evaluate(element => getComputedStyle(element).backgroundColor);
  await target.hover(); await page.waitForTimeout(160);
  assert.notEqual(await target.evaluate(element => getComputedStyle(element).backgroundColor), normalBackground);
  const box = await target.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.waitForTimeout(160);
  const activeBackground = await target.evaluate(element => getComputedStyle(element).backgroundColor);
  assert.notEqual(activeBackground, normalBackground);
  await page.mouse.move(0, 0); await page.mouse.up();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.ok(parseFloat(await records.last().locator('.tool-record-chevron').evaluate(element => getComputedStyle(element).transitionDuration)) <= 0.01);
  report.measurements.contrasts = await page.evaluate(() => {
    const channels = color => color.match(/[0-9.]+/g).slice(0, 3).map(Number);
    const luminance = rgb => rgb.map(value => { const v = value / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    return ['.tool-chain-preview', '.tool-chain-progress', '.tool-chain-count', '.thinking-label', '.thinking-meta', '.tool-record .tool-state'].map(selector => {
      const element = [...document.querySelectorAll(selector)].at(-1);
      let current = element, background;
      while (current) { const bg = getComputedStyle(current).backgroundColor; if (bg !== 'rgba(0, 0, 0, 0)') { background = bg; break; } current = current.parentElement; }
      const foreground = getComputedStyle(element).color;
      const a = luminance(channels(foreground)), b = luminance(channels(background));
      return { selector, foreground, background, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
    });
  });
  for (const color of report.measurements.contrasts) assert.ok(color.ratio >= 4.5, JSON.stringify(color));
  await screenshot('polish-desktop-details.png');
  await page.setViewportSize({ width: 390, height: 844 });
  await records.last().scrollIntoViewIfNeeded();
  assert.ok(await records.last().locator('summary').first().evaluate(element => element.getBoundingClientRect().height) >= 44);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
  await screenshot('polish-mobile-details.png');
  finish(pathCall); settle();
  check('Disclosure arrows, long custom names, readable contrast, hover/press, keyboard focus and reduced motion verified');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await prompt('纯工具过程只展开一次，后续思考仍保留详情。');
  const flatMessage = start();
  const flatCall = addCall(flatMessage, 0, 'flat-read', 'read', { path: 'web/components/Conversation.tsx' });
  complete(flatMessage); finish(flatCall);
  // WebSocket rendering is frame-coalesced. The previous reply also has a
  // preview, so waiting for that selector alone can inspect the old disclosure.
  await until(async () => await reply().getAttribute('data-message-key') === `assistant:${flatMessage.timestamp}`, 'new tool-only reply rendered');
  const flatProcess = reply().locator('.turn-process').first();
  await flatProcess.locator('.tool-chain-preview').waitFor();
  assert.equal(await flatProcess.getAttribute('open'), null);
  assert.equal(await flatProcess.locator('.tool-record').count(), 0);
  assert.match(await flatProcess.locator(':scope > summary').innerText(), /读取/);
  report.measurements.flatProcessHeight = await flatProcess.evaluate(element => element.getBoundingClientRect().height);
  assert.ok(report.measurements.flatProcessHeight <= 36, 'tool-only entire process is one bordered row');
  await flatProcess.locator(':scope > summary').focus(); await page.keyboard.press('Enter');
  await flatProcess.locator('.tool-record > summary').waitFor();
  assert.equal(await flatProcess.locator('.tool-chain > summary').isVisible(), false, 'no second tool-chain disclosure');
  await page.keyboard.press('Tab');
  assert.equal(await flatProcess.locator('.tool-record > summary').evaluate(element => document.activeElement === element), true, 'hidden inner summary is not a keyboard stop');
  await page.keyboard.press('Enter');
  const flatOutput = flatProcess.locator('.tool-content pre').last();
  await flatOutput.waitFor();
  const flatSelection = await flatOutput.evaluate(element => {
    window.flatOutput = element; window.flatRecord = element.closest('.tool-record'); window.flatRoot = element.closest('.turn-process');
    getSelection().setBaseAndExtent(element.firstChild, 20, element.firstChild, 5); return getSelection().toString();
  });
  const afterTools = start();
  update('thinking_start', 0); update('thinking_delta', 0, { delta: '根据工具结果继续核对配置。' });
  await reply().locator('.thinking-live').waitFor();
  assert.equal(await flatProcess.locator('.thinking').count(), 0, 'reasoning has a separate reply-level disclosure');
  assert.match(await flatProcess.locator(':scope > summary').innerText(), /读取文件/);
  assert.equal(await flatOutput.evaluate(element => element === window.flatOutput), true);
  assert.equal(await flatProcess.locator('.tool-record').evaluate(element => element === window.flatRecord && element.open), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), flatSelection);
  assert.equal(await flatProcess.locator('.tool-chain').getAttribute('open'), '');
  text(1, '纯工具与后续思考检查完成。');
  afterTools.content = [{ type: 'thinking', thinking: '根据工具结果继续核对配置。' }, { type: 'text', text: '纯工具与后续思考检查完成。' }];
  afterTools.stopReason = 'stop'; complete(afterTools); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'flat-to-mixed completion');
  assert.equal(await page.evaluate(() => getSelection().toString()), flatSelection);
  await page.evaluate(() => getSelection().removeAllRanges());
  await flatProcess.locator(':scope > summary').click();
  assert.equal(await flatProcess.locator('.tool-chain-count').innerText(), '× 1');
  assert.equal(await reply().locator('.thinking').count(), 1);
  await flatProcess.locator(':scope > summary').click();
  await screenshot('flat-to-mixed-inspected.png');
  check('Tool-only segment is a single 34px disclosure; one opening reveals records, and later reasoning preserves their DOM, open state and backward selection');

  await prompt('手动关闭纯工具后不要因思考而自动打开。');
  const closedMessage = start();
  const closedCall = addCall(closedMessage, 0, 'closed-read'); complete(closedMessage); finish(closedCall);
  const closedProcess = reply().locator('.turn-process').first();
  await until(async () => (await closedProcess.locator('.tool-chain-preview').textContent()).includes('file-closed-read.tsx'), 'fresh closed-process fixture');
  await closedProcess.locator(':scope > summary').click();
  await closedProcess.locator('.tool-record > summary').waitFor();
  await closedProcess.locator(':scope > summary').click();
  const closedNext = start();
  update('thinking_start', 0); update('thinking_delta', 0, { delta: '不会强行打开用户关闭的过程。' });
  await reply().locator('.thinking-live').waitFor();
  assert.equal(await reply().locator('.thinking[open]').count(), 0);
  assert.equal(await closedProcess.getAttribute('open'), null);
  closedNext.content = [{ type: 'thinking', thinking: '不会强行打开用户关闭的过程。' }]; complete(closedNext); settle();
  check('User-closed tool-only segment stays closed when a subsequent reasoning block arrives');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await prompt('未查看的工具段追加思考时，显示思考但不自动展开工具详情。');
  const untouchedTools = start();
  const untouchedCall = addCall(untouchedTools, 0, 'untouched-tool'); complete(untouchedTools); finish(untouchedCall);
  const untouchedProcess = reply().locator('.turn-process').first();
  await until(async () => (await untouchedProcess.locator('.tool-chain-preview').textContent()).includes('file-untouched-tool.tsx'), 'fresh untouched tool');
  assert.equal(await untouchedProcess.getAttribute('open'), null);
  const untouchedNext = start(); update('thinking_start', 0); update('thinking_delta', 0, { delta: '继续查看配置。' });
  await reply().locator('.thinking-live').waitFor();
  assert.equal(await untouchedProcess.getAttribute('open'), null);
  assert.equal(await reply().locator('.thinking[open]').count(), 0);
  assert.equal(await untouchedProcess.locator('.tool-record').count(), 0, 'reasoning must not auto-inspect the tool list');
  text(1, '配置检查完成。');
  untouchedNext.content = [{ type: 'thinking', thinking: '继续查看配置。' }, { type: 'text', text: '配置检查完成。' }]; complete(untouchedNext); settle();
  await until(async () => await untouchedProcess.getAttribute('open') === null, 'untouched mixed process folds at task completion');
  check('New reasoning uses its own collapsed row without opening untouched tools or mounting records');

  await prompt('包装工具摘要应显示并行读取，不更改参数。');
  const wrapperMessage = start();
  const originalArgs = { tool_uses: [1, 2, 3, 4].map(index => ({ recipient_name: 'functions.read', parameters: { path: `web/file-${index}.ts` } })) };
  const wrapperCall = addCall(wrapperMessage, 0, 'parallel-wrapper', 'multi_tool_use.parallel', originalArgs); complete(wrapperMessage);
  const wrapperProcess = reply().locator('.turn-process').first();
  await until(async () => (await wrapperProcess.locator('.tool-chain-preview').innerText()) === '并行读取 4 个文件', 'parallel semantic summary');
  assert.equal(await wrapperProcess.locator('.tool-chain-count').innerText(), '× 1', 'child requests do not inflate actual call count');
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 }); await wrapperProcess.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.ok(await wrapperProcess.locator('.tool-chain-preview').evaluate(element => element.getBoundingClientRect().width) >= 100);
    await screenshot(`parallel-${width}.png`);
  }
  await wrapperProcess.locator(':scope > summary').click();
  await wrapperProcess.locator('.tool-record > summary').click();
  await wrapperProcess.locator('.tool-content').waitFor();
  assert.deepEqual(JSON.parse(await wrapperProcess.locator('.tool-content pre').first().textContent()), originalArgs);
  finish(wrapperCall); settle();
  await until(async () => await page.locator('.run-status').count() === 0, 'wrapper settles');
  // Reload ensures persisted tool-only history still needs only one disclosure.
  await page.reload(); await page.locator('#composer').waitFor();
  const restored = reply().locator('.turn-process').first();
  await restored.locator(':scope > summary').waitFor();
  assert.equal(await restored.getAttribute('open'), null);
  await restored.locator(':scope > summary').click();
  await restored.locator('.tool-record > summary').waitFor();
  assert.equal(await restored.locator('.tool-chain > summary').isVisible(), false);
  check('Parallel wrapper describes its known requests across desktop/mobile widths, retains original arguments/count and restores one-disclosure history');

  await page.setViewportSize({ width: 1440, height: 1000 });
  await prompt('修改摘要只描述请求，未知工具继续使用回退显示。');
  const editing = start();
  const custom = addCall(editing, 0, 'unknown', 'workspace.custom', { arbitrary: 'opaque' });
  await until(async () => (await reply().locator('.tool-chain-preview').innerText()) === '查看参数与结果', 'unknown tool fallback');
  finish(custom);
  const editArgs = { path: 'web/components/Conversation.tsx', edits: [1, 2, 3].map(index => ({ oldText: `before-${index}`, newText: `after-${index}` })) };
  const editCall = addCall(editing, 1, 'three-edits', 'functions.edit', editArgs); complete(editing);
  await until(async () => (await reply().locator('.tool-chain-preview').innerText()).includes('修改 3 处'), 'edit semantic label');
  const editingProcess = reply().locator('.turn-process').first();
  await editingProcess.locator(':scope > summary').click();
  await editingProcess.locator('.tool-record').last().locator(':scope > summary').click();
  await editingProcess.locator('.tool-content').waitFor();
  assert.deepEqual(JSON.parse(await editingProcess.locator('.tool-content pre').first().textContent()), editArgs);
  assert.doesNotMatch(await editingProcess.locator('.tool-chain-preview').innerText(), /已修改|成功/);
  finish(editCall); settle(); await screenshot('edit-action.png');
  check('Edit labels report supplied edit counts without claiming success; unknown tools retain fallback and original arguments');

  assert.deepEqual(report.pageErrors, []);
  check('No browser exceptions; fixtures use no real models or user sessions');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error);
  try { await screenshot('failure.png'); } catch {}
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Browser evidence: ${artifacts}/report.json`);
}
