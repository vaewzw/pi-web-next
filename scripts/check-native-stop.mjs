/** Reproduce native pi 0.84.3 stop boundaries using only a loopback model.
 * Run: node --import tsx scripts/check-native-stop.mjs
 * No real credentials, project files, or production sessions are used.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.ts';
import { createFixtureEnvironment, FIXTURE_MODEL } from './mock-provider.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, label, timeout = 8000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(25);
  }
  throw new Error(`Timed out: ${label}`);
};
const textOf = content => typeof content === 'string' ? content :
  Array.isArray(content) ? content.map(block => block.text ?? '').join('') : '';
const checks = [];
const check = (name, details = {}) => { checks.push({ name, ...details }); console.log(`PASS ${name} ${JSON.stringify(details)}`); };
const requests = [];
let mode = 'complete';
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.model, FIXTURE_MODEL);
    const entry = { mode, prompt: textOf(body.messages.findLast(message => message.role === 'user')?.content), closed: false };
    requests.push(entry);
    res.once('close', () => { entry.closed = true; });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({
      id: `stop-fixture-${requests.length}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      model: FIXTURE_MODEL, choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    chunk({ role: 'assistant', content: '' });
    chunk({ content: mode === 'complete' ? 'SAVED_SEED '.repeat(300) : 'STOP_FIXTURE_PARTIAL' });
    if (mode === 'complete') {
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    }
  } catch (error) {
    if (!res.headersSent) res.writeHead(400);
    res.end(JSON.stringify({ error: { message: String(error.message) } }));
  }
});
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
const fixture = await createFixtureEnvironment(`http://127.0.0.1:${provider.address().port}/v1`);
await writeFile(join(fixture.agentDir, 'settings.json'), JSON.stringify({
  defaultProvider: 'pi-web-fixture', defaultModel: FIXTURE_MODEL, defaultThinkingLevel: 'high',
  compaction: { enabled: false, keepRecentTokens: 32, reserveTokens: 1024 }, retry: { enabled: false },
}));
const isolatedEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
Object.assign(isolatedEnv, { PATH: process.env.PATH, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true' });
const processes = [];
const launch = async sessionFile => {
  const rpc = new PiRpcProcess({ cwd: fixture.cwd, agentDir: fixture.agentDir, cliPath: resolvePiCli(''),
    sessionFile, env: isolatedEnv, startupTimeoutMs: 8000, shortRequestTimeoutMs: 2000, shutdownTimeoutMs: 1500 });
  rpc.events = [];
  rpc.on('event', event => rpc.events.push(event));
  rpc.on('exit', exit => { rpc.exit = exit; });
  processes.push(rpc);
  await rpc.start();
  return rpc;
};
const state = async rpc => (await rpc.request({ type: 'get_state' })).data;
const messagesOnDisk = async file => {
  let contents;
  try { contents = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return contents.split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(entry => entry.type === 'message').map(entry => entry.message);
};
const seed = async rpc => {
  mode = 'complete';
  await rpc.request({ type: 'prompt', message: 'Seed a completed transcript for stop verification.' });
  await until(async () => !(await state(rpc)).isStreaming, 'seed settles');
};
const startStalled = async (rpc, label) => {
  mode = 'stall';
  const before = rpc.events.length;
  await rpc.request({ type: 'prompt', message: label });
  await until(() => rpc.events.slice(before).some(event => event.type === 'message_update'
    && event.assistantMessageEvent?.type === 'text_delta'), 'partial stream reaches real pi');
};
const closeGracefully = async rpc => {
  const started = Date.now();
  await rpc.close();
  assert.deepEqual(rpc.exit, { code: 143, signal: null }, 'native SIGTERM handler exits, without SIGKILL fallback');
  return Date.now() - started;
};
const watchdog = setTimeout(() => {
  for (const rpc of processes) if (!rpc.exit && rpc.pid) { try { process.kill(rpc.pid, 'SIGKILL'); } catch {} }
  console.error('Native stop verification exceeded its 60-second deadline.');
  process.exit(2);
}, 60000);

try {
  const compactRpc = await launch();
  await seed(compactRpc);
  await seed(compactRpc);
  const compactFile = (await state(compactRpc)).sessionFile;
  const savedBefore = await messagesOnDisk(compactFile);
  mode = 'stall';
  const requestStart = requests.length;
  const compactResult = compactRpc.request({ type: 'compact' }).then(value => ({ value }), error => ({ error: error.message }));
  await until(() => requests.length > requestStart && compactRpc.events.some(event => event.type === 'compaction_start'), 'manual compaction request starts');
  const aborted = await compactRpc.request({ type: 'abort' });
  assert.equal(aborted.success, true);
  assert.equal((await state(compactRpc)).isCompacting, true);
  assert.equal(requests[requestStart].closed, false);
  check('Native abort reports success while manual compaction keeps running');
  const compactCloseMs = await closeGracefully(compactRpc);
  assert.ok((await compactResult).error);
  await until(() => requests[requestStart].closed, 'compaction connection closes');
  assert.deepEqual(await messagesOnDisk(compactFile), savedBefore);
  const resumed = await launch(compactFile);
  assert.equal((await state(resumed)).isCompacting, false);
  assert.equal((await resumed.request({ type: 'get_messages' })).data.messages.length, savedBefore.length);
  await closeGracefully(resumed);
  check('SIGTERM stops compaction and preserves the completed transcript for reopen', { closeMs: compactCloseMs });

  const queueRpc = await launch();
  await seed(queueRpc);
  const queueFile = (await state(queueRpc)).sessionFile;
  await startStalled(queueRpc, 'STOP_FIRST_REQUEST');
  await queueRpc.request({ type: 'follow_up', message: 'STOP_QUEUED_FOLLOWUP' });
  assert.equal((await state(queueRpc)).pendingMessageCount, 1);
  const queueStart = requests.length;
  const abortResult = queueRpc.request({ type: 'abort' }, 5000).then(value => ({ value }), error => ({ error: error.message }));
  await until(() => requests.slice(queueStart).some(entry => entry.prompt === 'STOP_QUEUED_FOLLOWUP'), 'queued follow-up starts after abort');
  assert.equal((await state(queueRpc)).isStreaming, true);
  check('Native abort leaves follow-up queued and starts another model request');
  const queueCloseMs = await closeGracefully(queueRpc);
  assert.ok((await abortResult).error);
  await until(() => requests.at(-1).closed, 'continued request is closed');
  const queueMessages = await messagesOnDisk(queueFile);
  assert.ok(queueMessages.some(message => message.role === 'assistant' && message.stopReason === 'aborted'
    && textOf(message.content).includes('STOP_FIXTURE_PARTIAL')));
  check('SIGTERM ends the queued continuation; prior aborted partial was saved', { closeMs: queueCloseMs });

  const normalRpc = await launch();
  await seed(normalRpc);
  const normalFile = (await state(normalRpc)).sessionFile;
  await startStalled(normalRpc, 'STOP_NORMAL_ABORT');
  assert.equal((await normalRpc.request({ type: 'abort' })).success, true);
  const normalMessages = await messagesOnDisk(normalFile);
  assert.ok(normalMessages.some(message => message.role === 'assistant' && message.stopReason === 'aborted'
    && textOf(message.content).includes('STOP_FIXTURE_PARTIAL')));
  await closeGracefully(normalRpc);
  check('Normal abort persists streamed partial text before process close');

  const directRpc = await launch();
  await seed(directRpc);
  const directFile = (await state(directRpc)).sessionFile;
  await startStalled(directRpc, 'STOP_DIRECT_CLOSE');
  await closeGracefully(directRpc);
  const directMessages = await messagesOnDisk(directFile);
  assert.equal(directMessages.some(message => textOf(message.content).includes('STOP_FIXTURE_PARTIAL')), false);
  check('Direct SIGTERM cannot guarantee saving an unfinished partial response', { partialSaved: false });

  const bashRpc = await launch();
  const bashResult = bashRpc.request({ type: 'bash', command: 'node -e \'require("node:fs").writeFileSync("stop-fixture-child.pid",String(process.pid));setInterval(()=>{},1000)\'' })
    .then(value => ({ value }), error => ({ error: error.message }));
  let childPid;
  await until(async () => { try { childPid = Number(await readFile(join(fixture.cwd, 'stop-fixture-child.pid'), 'utf8')); return childPid > 0; } catch { return false; } }, 'native bash child starts');
  process.kill(childPid, 0);
  await closeGracefully(bashRpc);
  await bashResult;
  await until(async () => {
    try { const status = await readFile(`/proc/${childPid}/stat`, 'utf8'); return /\) [ZX] /.test(status); }
    // The process can exit between open and read of its /proc entry (ESRCH).
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return true; throw error; }
  }, 'tracked bash child terminates');
  check('SIGTERM also terminates the tracked native bash process group');
  console.log(JSON.stringify({ ok: true, nativeVersion: '0.84.3', modelRequests: requests.length, realProviderRequests: 0, checks }, null, 2));
} finally {
  clearTimeout(watchdog);
  await Promise.allSettled(processes.map(rpc => rpc.close()));
  await new Promise(resolve => { provider.closeAllConnections(); provider.close(resolve); });
  await fixture.cleanup();
}
