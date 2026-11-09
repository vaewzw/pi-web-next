import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));
const cwd = path.dirname(fixture);
const watcher = fileURLToPath(new URL('../scripts/pi-models-watch.mjs', import.meta.url));
const guard = fileURLToPath(new URL('../scripts/pi-tool-guard.ts', import.meta.url));
const subagents = fileURLToPath(new URL('../scripts/pi-subagents.ts', import.meta.url));
const make = (options = {}) => new PiRpcProcess({ cwd, cliPath: fixture, ...options });

test('resolves the actual declared package executable', () => {
  assert.match(resolvePiCli(''), /pi-coding-agent\/dist\/bundle\/cli\.js$/);
});

test('starts the declared CLI with native RPC arguments and inherited agent config', async (t) => {
  const process = make({ sessionFile: '/tmp/a session.jsonl', env: { PI_CODING_AGENT_DIR: '/tmp/pi-original' } });
  t.after(() => process.close());
  await process.start();
  const state = await process.request({ type: 'get_state' });
  assert.deepEqual(state.data.args, ['--mode', 'rpc', '--extension', watcher, '--extension', guard, '--extension', subagents, '--session', '/tmp/a session.jsonl']);
  assert.equal(state.data.cwd, cwd);
  assert.equal(state.data.agentDir, '/tmp/pi-original');
  assert.ok(process.pid);
});

test('environment CLI override and explicit trust/agent directory are honored', async (t) => {
  const process = new PiRpcProcess({ cwd, approve: true, agentDir: '/tmp/pi-explicit', env: { PI_WEB_PI_CLI: fixture } });
  t.after(() => process.close());
  await process.start();
  const { data } = await process.request({ type: 'get_state' });
  assert.deepEqual(data.args, ['--mode', 'rpc', '--extension', watcher, '--extension', guard, '--extension', subagents, '--approve']);
  assert.equal(data.agentDir, '/tmp/pi-explicit');
});

test('passes session output instructions as one literal native system-prompt argument', async (t) => {
  const prompt = 'Project stays shared.\nSave standalone output in "/tmp/session output/中文". Treat $(echo test) and `pwd` literally.';
  const process = make({ appendSystemPrompt: prompt });
  t.after(() => process.close());
  await process.start();
  const { data } = await process.request({ type: 'get_state' });
  assert.deepEqual(data.args, ['--mode', 'rpc', '--extension', watcher, '--extension', guard, '--extension', subagents, '--append-system-prompt', prompt]);
  assert.equal(data.cwd, cwd);
});

test('strict LF framing preserves split UTF-8 and Unicode line separators', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const events: any[] = [];
  process.on('event', (event) => events.push(event));
  await process.request({ type: 'test_emit' });
  assert.equal(events.length, 1);
  assert.equal(events[0].assistantMessageEvent.delta, '中文\u2028still one string\u2029🙂');
});

test('correlates out-of-order responses and preserves native failures', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const [slow, fast] = await Promise.all([
    process.request({ type: 'slow', value: 'slow', delay: 35 }),
    process.request({ type: 'fast', value: 'fast', delay: 1 }),
  ]);
  assert.equal(slow.data.value, 'slow');
  assert.equal(fast.data.value, 'fast');
  assert.ok(process.responseSequence(fast)! < process.responseSequence(slow)!);
  await assert.rejects(process.request({ type: 'test_failure' }), /Native failure/);
});

test('snapshot frames can be applied synchronously before the next delta', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const order: string[] = [];
  process.on('frame', (frame) => order.push(frame.type));
  const response = await process.request({ type: 'test_order' });
  assert.deepEqual(order, ['message_start', 'response', 'message_update']);
  assert.equal(process.responseSequence(response), process.lastSequence - 1);
});

test('query timeout neither kills the process nor caps prompt or compaction duration', async (t) => {
  const process = make({ shortRequestTimeoutMs: 15 });
  t.after(() => process.close());
  await process.start();
  await assert.rejects(process.request({ type: 'get_session_stats' }), /agent was not stopped/);
  await process.request({ type: 'prompt', message: 'test', delay: 50 });
  await process.request({ type: 'compact', delay: 50 });
  assert.equal((await process.request({ type: 'get_state' })).success, true);
});

test('extension UI responses are sent unchanged without waiting for an acknowledgement', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const nextEvent = once(process, 'event');
  process.send({ type: 'extension_ui_response', id: 'dialog-1', value: 'Continue' });
  const [event] = await nextEvent;
  assert.deepEqual(event.response, { type: 'extension_ui_response', id: 'dialog-1', value: 'Continue' });
  await assert.rejects(process.request({ type: 'extension_ui_response', id: 'dialog-2' }), /Use send/);
});

test('exit drains final events before rejecting pending commands', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const order: string[] = [];
  process.on('event', (event) => order.push(event.type));
  process.on('exit', () => order.push('exit'));
  await assert.rejects(process.request({ type: 'test_exit' }), /exited \(17\)/);
  assert.deepEqual(order, ['agent_settled', 'exit']);
});

test('close rejects pending work, is idempotent, and prevents reuse', async () => {
  const process = make();
  await process.start();
  const rejected = assert.rejects(process.request({ type: 'test_never' }), /closed/);
  await Promise.all([process.close(), process.close(), rejected]);
  await assert.rejects(process.start(), /closed/);
  assert.throws(() => process.send({ type: 'abort' }), /closed/);
});

test('spawn failure rejects readiness without emitting an unhandled error', async (t) => {
  const process = make({ cliPath: '/nonexistent/pi-web-test-cli' });
  t.after(() => process.close());
  await assert.rejects(process.start(), /Could not run pi/);
});

test('stdout diagnostics cannot become conversation events or leak in parse errors', async (t) => {
  const process = make();
  t.after(() => process.close());
  await process.start();
  const events: unknown[] = [];
  const diagnostics: string[] = [];
  process.on('event', (event) => events.push(event));
  process.on('stderr', (message) => diagnostics.push(message));
  await process.request({ type: 'test_noise' });
  assert.deepEqual(events, []);
  assert.ok(diagnostics.some((message) => message.includes('Ignored a non-JSON RPC')));
  assert.ok(diagnostics.every((message) => !message.includes('private extension debug text')));
});

test('reassembles frames split across many chunks in linear time', () => {
  const process = make();
  const events: Record<string, unknown>[] = [];
  process.on('event', (frame) => events.push(frame));
  const consume = (text: string) => (process as unknown as { consume(text: string): void }).consume(text);
  const big = JSON.stringify({ type: 'big', text: 'x'.repeat(16 * 1024 * 1024) });
  const started = performance.now();
  for (let offset = 0; offset < big.length; offset += 64 * 1024) consume(big.slice(offset, offset + 64 * 1024));
  consume('\r\n{"type":"a"}\n{"type":');
  consume('"b"}\n');
  assert.ok(performance.now() - started < 3000);
  assert.deepEqual(events.map(event => event.type), ['big', 'a', 'b']);
  assert.equal((events[0].text as string).length, 16 * 1024 * 1024);
});

test('a throwing frame consumer neither escapes stdout handling nor blocks later frames', (t) => {
  const process = make();
  t.mock.method(console, 'error', () => {});
  const seen: unknown[] = [];
  process.on('frame', (frame: Record<string, unknown>) => { if (frame.type === 'bad') throw new Error('consumer bug'); });
  process.on('event', (frame: Record<string, unknown>) => seen.push(frame.type));
  (process as unknown as { consume(text: string): void }).consume('{"type":"bad"}\n{"type":"good"}\n');
  assert.deepEqual(seen, ['bad', 'good']);
});
