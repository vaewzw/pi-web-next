/** Build first, then: node --import tsx scripts/check-long-conversation.mjs.
 * Isolated local RPC fixture: measures browser rendering, not provider/model speed.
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

const root = await mkdtemp(join(tmpdir(), 'pi-long-browser-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/long-conversation');
await mkdir(artifacts, { recursive: true });
const bigOutput = 'TOOL_OUTPUT_FIXTURE '.repeat(80000);
const messages = Array.from({ length: 1200 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user', timestamp: i + 1,
  content: i % 2 ? [{ type: 'text', text: `History ${i + 1}\n\nA paragraph with **Markdown**, [a link](https://example.com), and a stable selection.` }] : `Question ${i + 1}`,
}));
messages.push({ role: 'assistant', timestamp: 1201, content: [{ type: 'toolCall', id: 'large-output', name: 'bash', arguments: { command: 'fixture' } }] });
messages.push({ role: 'toolResult', timestamp: 1202, toolCallId: 'large-output', toolName: 'bash', content: [{ type: 'text', text: bigOutput }], isError: false });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => {
  const rpc = new MockPi(options);
  rpc.native.sessionId = `native-long-${processes.length}`;
  rpc.messages = processes.length ? [{ role: 'user', timestamp: 1, content: 'SESSION_B_ONLY' }] : messages;
  processes.push(rpc);
  return rpc;
} });
const server = createWebServer(registry, { staticDir: resolve(process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web') });
const report = { checks: [], pageErrors: [], metrics: {} };
let browser, page;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: '长会话 A' });
  await registry.create({ cwd: root, name: '短会话 B' });
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  const started = performance.now();
  await page.goto(`${origin}/?session=${a.id}`);
  await page.locator('.history-loader').waitFor();
  await frames();
  report.metrics.initialRenderMs = Math.round(performance.now() - started);
  report.metrics.initialMessages = await page.locator('.message').count();
  assert.ok(report.metrics.initialMessages <= 80, `Unbounded initial messages: ${report.metrics.initialMessages}`);
  assert.equal(await page.locator('.conversation-content').evaluate(el => el.textContent.includes('TOOL_OUTPUT_FIXTURE')), false);
  check('1202 native messages initially mount a bounded recent history; closed large tool output stays unmounted');

  const chain = page.locator('.tool-chain').filter({ hasText: 'fixture' });
  const tool = page.locator('.tool-record').filter({ hasText: 'fixture' });
  const flatProcess = page.locator('.turn-process-tools').filter({ hasText: 'fixture' });
  const process = await flatProcess.count() ? flatProcess : (await chain.count() ? chain : tool).locator('xpath=ancestor::details[contains(@class,"turn-process")]');
  if (await process.getAttribute('open') === null) await process.locator(':scope > summary').click();
  if (await chain.count() && !(await flatProcess.count())) await chain.locator(':scope > summary').click();
  await tool.locator('summary').first().click();
  await page.waitForFunction(() => document.querySelector('.tool-content')?.textContent.includes('TOOL_OUTPUT_FIXTURE'));
  assert.equal(await tool.locator('.tool-content pre').last().textContent(), bigOutput);
  await tool.locator('summary').first().click();
  check('Opening a large tool result exposes its complete content');

  await page.locator('.conversation-scroll').evaluate(el => { el.scrollTop = 0; });
  await frames();
  const anchor = await page.locator('.message').first().evaluate(el => ({ key: el.dataset.messageKey, top: el.getBoundingClientRect().top }));
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.history-loader button')?.disabled);
  await frames();
  const anchorAfter = await page.locator(`[data-message-key="${anchor.key}"]`).evaluate(el => el.getBoundingClientRect().top);
  assert.ok(Math.abs(anchorAfter - anchor.top) < 3, `History anchor moved ${anchorAfter - anchor.top}px`);
  assert.ok(await page.locator('.message').count() > report.metrics.initialMessages);
  check('Loading earlier messages preserves the previously visible message position');

  const stream = { role: 'assistant', timestamp: 2000, content: [{ type: 'text', text: 'SELECT_ME stream begins' }], model: 'mock' };
  processes[0].nativeEvent({ type: 'agent_start' });
  processes[0].nativeEvent({ type: 'message_start', message: stream });
  const live = page.locator('[data-message-key="assistant:2000"] .markdown').last();
  await live.waitFor();
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await live.evaluate(el => {
    const text = el.querySelector('p').firstChild;
    getSelection().setBaseAndExtent(text, 9, text, 0);
  });
  for (let i = 0; i < 80; i++) processes[0].nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ` chunk-${i}` } });
  const final = { ...stream, content: [{ type: 'text', text: stream.content[0].text + Array.from({ length: 80 }, (_, i) => ` chunk-${i}`).join('') + ' FINAL_COMPLETE' }] };
  processes[0].messages.push(final);
  processes[0].nativeEvent({ type: 'message_end', message: final });
  processes[0].nativeEvent({ type: 'agent_end', messages: [final] });
  processes[0].nativeEvent({ type: 'agent_settled' });
  await page.waitForFunction(() => !document.querySelector('.run-status'));
  assert.equal(await page.evaluate(() => getSelection().toString()), 'SELECT_ME');
  assert.equal(await page.evaluate(() => getSelection().anchorOffset), 9);
  assert.equal(await page.evaluate(() => getSelection().focusOffset), 0);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.waitForFunction(() => [...document.querySelectorAll('[data-message-key="assistant:2000"] .markdown')].at(-1)?.textContent.includes('FINAL_COMPLETE'));
  assert.equal((await live.textContent()).trim(), final.content[0].text);
  check('Streaming preserves backward text selection and flushes the full final reply after selection clears');

  const reasoning = { role: 'assistant', timestamp: 2001, model: 'mock', content: [{ type: 'thinking', thinking: 'SELECT_ME ' + 'LARGE_THINKING '.repeat(80000) }] };
  processes[0].nativeEvent({ type: 'agent_start' });
  processes[0].nativeEvent({ type: 'message_start', message: reasoning });
  const thinking = page.locator('[data-message-key="assistant:2001"] .thinking');
  await thinking.waitFor();
  assert.equal(await thinking.locator('pre').count(), 0);
  processes[0].nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: ' CLOSED_DELTA' } });
  await frames();
  assert.equal(await thinking.locator('pre').count(), 0);
  assert.equal(await thinking.locator('.thinking-label').textContent(), '正在思考');
  assert.match(await thinking.getAttribute('class'), /thinking-live/);
  check('Unopened million-character reasoning creates no text node, including during streaming');
  await thinking.locator('summary').click();
  const reasoningText = thinking.locator('pre');
  await reasoningText.waitFor();
  const expandedText = reasoning.content[0].thinking + ' CLOSED_DELTA';
  assert.equal(await reasoningText.textContent(), expandedText);
  await reasoningText.evaluate(el => { window.__reasoningNode = el; });
  await thinking.locator('summary').click();
  await frames();
  await thinking.locator('summary').click();
  assert.equal(await reasoningText.evaluate(el => window.__reasoningNode === el), true);
  processes[0].nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: ' OPEN_DELTA' } });
  await page.waitForFunction(() => document.querySelector('.thinking pre')?.textContent.endsWith('OPEN_DELTA'));
  await reasoningText.evaluate(el => getSelection().setBaseAndExtent(el.firstChild, 9, el.firstChild, 0));
  const finalReasoning = expandedText + ' OPEN_DELTA FINAL_REASONING';
  processes[0].nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: finalReasoning } });
  await page.waitForFunction(() => !document.querySelector('.thinking-live'));
  assert.equal(await page.evaluate(() => getSelection().toString()), 'SELECT_ME');
  assert.equal(await page.evaluate(() => getSelection().anchorOffset), 9);
  assert.equal(await page.evaluate(() => getSelection().focusOffset), 0);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.waitForFunction(() => document.querySelector('.thinking pre')?.textContent.endsWith('FINAL_REASONING'));
  assert.equal(await reasoningText.textContent(), finalReasoning);
  const reasoningFinal = { ...reasoning, content: [{ type: 'thinking', thinking: finalReasoning }] };
  processes[0].messages.push(reasoningFinal);
  processes[0].nativeEvent({ type: 'message_end', message: reasoningFinal });
  processes[0].nativeEvent({ type: 'agent_end', messages: [reasoningFinal] });
  processes[0].nativeEvent({ type: 'agent_settled' });
  await thinking.locator('summary').click();
  check('Inspected reasoning keeps its DOM on reopen, streams fully, preserves backward selection and marks completion');

  await page.locator('.session-item[title="短会话 B"]').click();
  await page.getByText('SESSION_B_ONLY', { exact: true }).waitFor();
  assert.equal(await page.locator('.message').count(), 1);
  assert.equal(await page.locator('.history-loader').count(), 0);
  await page.locator('.session-item[title="长会话 A"]').click();
  await page.locator('.markdown').filter({ hasText: 'FINAL_COMPLETE' }).last().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.message').length <= 80);
  assert.ok(await page.locator('.message').count() <= 80);
  assert.equal(await page.getByText('SESSION_B_ONLY', { exact: true }).count(), 0);
  check('Switching sessions resets visible history and never mixes messages');
  await page.setViewportSize({ width: 390, height: 844 });
  await frames();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(artifacts, 'mobile.png') });
  assert.deepEqual(report.pageErrors, []);
  check('Long conversation remains within mobile width without JavaScript errors');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
