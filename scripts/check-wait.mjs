/** Built Registry/HTTP/WS -> built App/TurnTiming, with an isolated MockPi.
 * No upstream requests or production writes.
 * node --import tsx scripts/check-wait.mjs
 * PI_WEB_DIST: build root (default dist); PI_WEB_BROWSER_PATH: browser binary;
 * PI_WEB_WAIT_ARTIFACTS or PI_WEB_ARTIFACTS: optional report/screenshot directory.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { MockPi } from '../test/helpers/mock-pi.ts';

const dist = resolve(process.env.PI_WEB_DIST || 'dist');
const artifacts = resolve(process.env.PI_WEB_WAIT_ARTIFACTS || process.env.PI_WEB_ARTIFACTS || 'artifacts/wait');
await access(join(dist, 'web/index.html'));
const [{ SessionRegistry }, { createWebServer }] = await Promise.all([
  import(pathToFileURL(join(dist, 'server/session-registry.js')).href),
  import(pathToFileURL(join(dist, 'server/http.js')).href),
]);
const root = await mkdtemp(join(tmpdir(), 'pi-turn-timing-browser-'));
await mkdir(artifacts, { recursive: true });
const processes = [];
const dispatches = new Map();
const registry = new SessionRegistry({
  dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [],
  processFactory: options => {
    const rpc = new MockPi(options);
    const request = rpc.request.bind(rpc);
    rpc.request = command => {
      if (['prompt', 'steer', 'follow_up'].includes(command.type)) dispatches.set(command.message, performance.now());
      return request(command);
    };
    processes.push(rpc); return rpc;
  },
});
const server = createWebServer(registry, { staticDir: join(dist, 'web') });
const report = { checks: [], pageErrors: [], screenshots: [], measurements: {}, layouts: [], dist };
let browser, page, session, rpc;
// Native timestamps deliberately do not represent wall-clock elapsed time.
let nativeTimestamp = 1000;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const check = name => { report.checks.push(name); console.log('PASS ' + name); };
const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
const snapshot = async () => (await registry.detail(session.id)).snapshot.state;
const timing = async key => (await snapshot()).turnTimings[key];
const until = async (predicate, label) => {
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) { if (await predicate()) return; await sleep(25); }
  throw new Error('Timed out: ' + label);
};
const ui = () => page.locator('.turn-timing').evaluate(element => ({
  open: element.open, running: element.classList.contains('running'),
  label: element.querySelector('.turn-timing-label').textContent.trim(),
  value: element.querySelector('.turn-timing-value').textContent.trim(),
  status: element.querySelector('.turn-timing-state').textContent.trim(),
  stages: [...element.querySelectorAll('.turn-timing-stages > div')].map(row => ({
    label: row.querySelector('dt').textContent.trim(), value: row.querySelector('dd').textContent.trim(),
  })),
}));
function parseDuration(value) {
  const ms = /^(\d+) 毫秒$/.exec(value);
  if (ms) return Number(ms[1]);
  const seconds = /^([\d.]+) 秒$/.exec(value);
  if (seconds) return Number(seconds[1]) * 1000;
  const minutes = /^(\d+) 分 (\d+) 秒$/.exec(value);
  return minutes ? Number(minutes[1]) * 60000 + Number(minutes[2]) * 1000 : NaN;
}
function assertDuration(value, expected, label) {
  const parsed = parseDuration(value);
  assert.ok(Number.isFinite(parsed) && Math.abs(parsed - expected) <= 55, label + ': display ' + value + ', recorded ' + expected + ' ms');
}
function assertObserved(value, observedAt, dispatchedAt, label) {
  assert.ok(Number.isFinite(value), label + ' must be recorded');
  assert.ok(Math.abs(value - (observedAt - dispatchedAt)) < 40, label + ' must follow the native dispatch/event boundary');
}
function emit(event) { const at = performance.now(); rpc.nativeEvent(event); return at; }
function user(text) {
  const message = { role: 'user', timestamp: ++nativeTimestamp, content: [{ type: 'text', text }] };
  emit({ type: 'message_start', message }); emit({ type: 'message_end', message }); rpc.messages.push(message);
  return 'user:' + message.timestamp;
}
function assistant() {
  const message = { role: 'assistant', timestamp: ++nativeTimestamp, content: [], model: 'fixture' };
  emit({ type: 'message_start', message }); return message;
}
function delta(kind, text, contentIndex) {
  return emit({ type: 'message_update', assistantMessageEvent: { type: kind + '_delta', contentIndex, delta: text } });
}
function finishMessage(message, content) {
  const complete = { ...message, content, stopReason: 'stop' };
  emit({ type: 'message_end', message: complete }); rpc.messages.push(complete); return complete;
}
function settle() { rpc.native.isStreaming = false; return emit({ type: 'agent_settled' }); }
async function send(text) {
  await page.locator('#composer').fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(() => dispatches.has(text), 'browser prompt reaches native dispatch');
  return dispatches.get(text);
}
async function reconnect() {
  const before = await page.evaluate(() => window.waitCheckSockets.length);
  // An 'online' event no longer replaces a healthy socket (web/client.ts), so
  // simulate the network drop that precedes it: the live socket closes.
  await page.evaluate(() => { window.waitCheckSockets.at(-1).close(); window.dispatchEvent(new Event('online')); });
  await page.waitForFunction(before => window.waitCheckSockets.length > before && window.waitCheckSockets.at(-1).readyState === WebSocket.OPEN, before);
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'reconnected WebSocket');
  await frames();
}
async function screenshot(name) {
  await page.screenshot({ path: join(artifacts, name) }); report.screenshots.push(name);
}

try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  session = await registry.create({ cwd: root, name: '合成计时验证' }); rpc = processes[0];
  browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    window.waitCheckSockets = [];
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) { super(...args); window.waitCheckSockets.push(this); }
    };
  });
  page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(origin + '/?session=' + session.id);
  await page.locator('#composer').waitFor();
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'initial WebSocket');
  assert.equal(await page.locator('.turn-timing').count(), 0, 'no fabricated measurement before an observed input');

  const firstDispatch = await send('TIMING_FIXTURE_FIRST');
  const firstKey = user('TIMING_FIXTURE_FIRST');
  await page.locator('.turn-timing.running').waitFor();
  await page.locator('.turn-timing-summary').click();
  const pending = await ui();
  assert.equal(pending.value, '计时中');
  assert.deepEqual(pending.stages.map(stage => stage.value), ['等待中', '等待中', '计时中']);
  await sleep(180);
  const firstMessage = assistant();
  emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  delta('thinking', ' \n', 0);
  await frames();
  assert.equal((await timing(firstKey)).firstOutputMs, undefined);
  assert.equal((await ui()).value, '计时中');
  check('Native input starts an honest pending display; empty starts and whitespace invent neither output nor total time');

  const thoughtAt = delta('thinking', 'Synthetic reasoning', 0);
  await until(async () => (await ui()).stages[0].label.includes('思考'), 'first thinking measurement');
  const thought = await timing(firstKey);
  assert.equal(thought.firstOutputKind, 'thinking');
  assertObserved(thought.firstOutputMs, thoughtAt, firstDispatch, 'first thinking');
  assert.equal(thought.firstTextMs, undefined); assert.equal(thought.totalMs, undefined);
  assert.deepEqual((await snapshot()).wait, {}, 'thinking must not fill the first-body-text badge');
  assertDuration((await ui()).stages[0].value, thought.firstOutputMs, 'thinking display');
  assert.equal((await ui()).stages[1].value, '等待中');
  await sleep(180);
  assert.equal((await ui()).value, '计时中', 'an elapsed age is not a final total');
  check('First thinking is measured separately while first text and final total remain pending');

  await reconnect();
  assert.deepEqual(await timing(firstKey), thought);
  assertDuration((await ui()).stages[0].value, thought.firstOutputMs, 'thinking after reconnect');
  assert.equal((await ui()).value, '计时中');
  check('A real WebSocket reconnect preserves live stage measurements and never resets their baseline');

  const call = { type: 'toolCall', id: 'timing-tool', name: 'bash', arguments: { command: 'synthetic-only' } };
  emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: call.id, toolName: call.name } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 1, toolCall: call } });
  emit({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args: call.arguments });
  await sleep(180);
  emit({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, result: { content: [{ type: 'text', text: 'Synthetic tool result' }] }, isError: false });
  assert.equal((await timing(firstKey)).firstTextMs, undefined);
  const textAt = delta('text', 'Synthetic answer', 2);
  await until(async () => Number.isFinite(parseDuration((await ui()).stages[1].value)), 'first text measurement');
  const withText = await timing(firstKey);
  assertObserved(withText.firstTextMs, textAt, firstDispatch, 'first text');
  assert.ok(withText.firstTextMs > withText.firstOutputMs + 300);
  assert.equal(withText.firstOutputMs, thought.firstOutputMs);
  assert.equal(withText.totalMs, undefined);
  assert.equal((await snapshot()).wait['assistant:' + firstMessage.timestamp], withText.firstTextMs);
  assertDuration((await ui()).stages[1].value, withText.firstTextMs, 'first text display');
  const complete = finishMessage(firstMessage, [{ type: 'thinking', thinking: 'Synthetic reasoning' }, call, { type: 'text', text: 'Synthetic answer' }]);
  emit({ type: 'agent_end', messages: [complete] });
  await frames();
  assert.equal((await timing(firstKey)).totalMs, undefined);
  assert.equal((await ui()).value, '计时中');
  check('Tool work precedes first text; message_end and agent_end do not masquerade as settlement');

  await sleep(250);
  const settledAt = settle();
  await until(async () => !(await ui()).running && (await ui()).status === '已结束', 'native settlement displayed');
  const finished = await timing(firstKey);
  assert.equal(finished.endReason, 'settled');
  assertObserved(finished.totalMs, settledAt, firstDispatch, 'final total');
  assert.ok(finished.totalMs >= finished.firstTextMs + 230);
  const completedUi = await ui();
  assertDuration(completedUi.value, finished.totalMs, 'summary total');
  assertDuration(completedUi.stages[2].value, finished.totalMs, 'details total');
  assertDuration(completedUi.stages[0].value, finished.firstOutputMs, 'settled first thinking');
  assertDuration(completedUi.stages[1].value, finished.firstTextMs, 'settled first text');
  report.measurements.firstTurn = finished;
  await screenshot('desktop-timing.png');
  check('agent_settled records the dispatch-to-settlement total without changing either first-output milestone');

  await reconnect(); assert.deepEqual(await timing(firstKey), finished);
  assertDuration((await ui()).value, finished.totalMs, 'total after reconnect');
  await page.reload(); await page.locator('.turn-timing').waitFor(); await frames();
  const afterReload = await ui();
  await sleep(250);
  assert.deepEqual(await ui(), afterReload);
  assert.deepEqual(await timing(firstKey), finished);
  assert.equal(afterReload.running, false); assertDuration(afterReload.value, finished.totalMs, 'total after reload');
  check('Completed timings replay unchanged across reconnect and reload without a spurious live clock');

  const secondDispatch = await send('TIMING_FIXTURE_SECOND');
  const secondKey = user('TIMING_FIXTURE_SECOND');
  await until(async () => (await ui()).running && (await ui()).value === '计时中', 'new input pending');
  assert.deepEqual((await ui()).stages.map(stage => stage.value), ['等待中', '等待中', '计时中']);
  assert.equal((await timing(secondKey)).totalMs, undefined);
  assert.equal((await timing(firstKey)).totalMs, finished.totalMs);
  const secondMessage = assistant();
  await sleep(140);
  const directTextAt = delta('text', 'Direct synthetic answer', 0);
  await until(async () => (await ui()).stages[0].label.includes('正文'), 'direct first text');
  const direct = await timing(secondKey);
  assert.equal(direct.firstOutputKind, 'text'); assert.equal(direct.firstOutputMs, direct.firstTextMs);
  assertObserved(direct.firstTextMs, directTextAt, secondDispatch, 'direct first text');
  check('A new input clears the previous total; a text-only answer identifies its first output as body text');

  await registry.command(session.id, { type: 'follow_up', message: 'TIMING_FIXTURE_QUEUED' });
  const queuedDispatch = dispatches.get('TIMING_FIXTURE_QUEUED');
  await frames();
  assert.deepEqual(await timing(secondKey), direct, 'queued input cannot replace the currently active input');
  assert.equal(Object.keys((await snapshot()).turnTimings).length, 2);
  await sleep(200);
  finishMessage(secondMessage, [{ type: 'text', text: 'Direct synthetic answer' }]);
  const thirdKey = user('TIMING_FIXTURE_QUEUED');
  await until(async () => (await ui()).stages[0].value === '等待中', 'consumed queued input pending');
  const continued = await timing(secondKey);
  const third = await timing(thirdKey);
  assert.equal(continued.endReason, 'next_input');
  assert.ok(third.inputObservedMs >= 180, 'queued input keeps time spent awaiting consumption');
  assert.equal(third.totalMs, undefined); assert.equal((await ui()).value, '计时中');
  const thirdMessage = assistant();
  await sleep(100);
  const queuedTextAt = delta('text', 'Queued synthetic answer', 0);
  await until(async () => Number.isFinite(parseDuration((await ui()).stages[1].value)), 'queued first text');
  const queuedText = await timing(thirdKey);
  assertObserved(queuedText.firstTextMs, queuedTextAt, queuedDispatch, 'queued first text');
  finishMessage(thirdMessage, [{ type: 'text', text: 'Queued synthetic answer' }]);
  await sleep(100);
  const queuedSettledAt = settle();
  await until(async () => !(await ui()).running && (await ui()).status === '已结束', 'queued input settled');
  const queuedFinished = await timing(thirdKey);
  assertObserved(queuedFinished.totalMs, queuedSettledAt, queuedDispatch, 'queued final total');
  assertDuration((await ui()).value, queuedFinished.totalMs, 'queued total display');
  report.measurements.continuedTurn = continued; report.measurements.queuedTurn = queuedFinished;
  check('Queued follow-up uses its own dispatch clock, becomes latest only when consumed, and borrows no earlier total');

  for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 420 }]) {
    await page.setViewportSize(viewport); await frames();
    const summary = page.locator('.turn-timing-summary');
    const details = page.locator('.turn-timing');
    if (await details.evaluate(element => element.open)) await summary.click();
    const before = await page.locator('.composer').boundingBox();
    const closedSummary = await summary.boundingBox();
    assert.ok(closedSummary.x >= -1 && closedSummary.x + closedSummary.width <= viewport.width + 1, 'summary fits viewport width');
    assert.ok(closedSummary.y >= -1 && closedSummary.y + closedSummary.height <= viewport.height + 1, 'summary fits viewport height');
    await summary.focus(); await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.turn-timing').open);
    assert.equal(await page.locator('.turn-timing-details').isVisible(), true);
    await frames();
    const panel = await page.locator('.turn-timing-details').boundingBox();
    const after = await page.locator('.composer').boundingBox();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.ok(panel.x >= -1 && panel.x + panel.width <= viewport.width + 1, 'details fit viewport width');
    assert.ok(panel.y >= -1 && panel.y + panel.height <= viewport.height + 1, 'details fit short viewport height');
    assert.ok(Math.abs(after.height - before.height) < 1, 'opening details must not increase composer height');
    report.layouts.push({ viewport, summary: closedSummary, panel, composerBefore: before, composerAfter: after });
    await screenshot(viewport.width === 320 ? 'mobile-320-timing.png' : 'mobile-short-timing.png');
    await page.keyboard.press('Escape');
    assert.equal(await details.evaluate(element => element.open), false);
    assert.equal(await summary.evaluate(element => document.activeElement === element), true);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('.turn-timing').open);
    await page.mouse.click(1, 1);
    await page.waitForFunction(() => !document.querySelector('.turn-timing').open);
    await summary.click(); await page.waitForFunction(() => document.querySelector('.turn-timing').open);
    await page.mouse.click(1, 1);
    await page.waitForFunction(() => !document.querySelector('.turn-timing').open);
    check(viewport.width + '×' + viewport.height + ': summary/details fit, composer height stays fixed, keyboard and outside dismissal work');
  }
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1; console.error(error);
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
  await browser?.close(); await registry.shutdown();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: join(artifacts, 'report.json'), checks: report.checks.length, failure: report.failure?.message }));
}
