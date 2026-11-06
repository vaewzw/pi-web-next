/** Native RPC + loopback provider: a hung shell times out, its child is killed,
 * and the agent executes another command and finishes. No real credentials. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-web-tool-guard-'));
const agentDir = join(root, 'agent');
const cwd = join(root, 'workspace');
const childFile = join(cwd, 'child.pid');
const requests = [];
const failures = [];
let rpc, timer;
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/chat/completions');
    let text = ''; for await (const chunk of request) text += chunk;
    const body = JSON.parse(text); requests.push(body);
    const index = requests.length;
    assert.ok(index <= 3);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => response.write('data: ' + JSON.stringify({
      id: 'guard-fixture', object: 'chat.completion.chunk', created: 1, model: 'guard-fixture',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant', content: '' });
    if (index < 3) {
      const args = index === 1
        ? { command: `sleep 30 & child=$!; printf '%s' "$child" > '${childFile}'; wait` }
        : { command: 'sleep 0.35; printf GUARD_RECOVERED', timeout: 2 };
      send({ tool_calls: [{ index: 0, id: `call_guard_${index}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify(args) } }] });
      send({}, 'tool_calls');
    } else { send({ content: 'GUARD_OK' }); send({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  } catch (error) { failures.push(error.message); response.end(); }
});

try {
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { 'guard-fixture': {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture-only',
    compat: { supportsDeveloperRole: false, supportsStore: false },
    models: [{ id: 'guard-fixture', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096 }],
  } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'guard-fixture', defaultModel: 'guard-fixture', compaction: { enabled: false }, retry: { enabled: false },
  }));
  const env = Object.assign(Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), {
    PATH: process.env.PATH, TMPDIR: root, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true',
    PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS: '0.2',
  });
  rpc = new PiRpcProcess({ cwd, agentDir, cliPath: resolvePiCli(''), env, startupTimeoutMs: 8000 });
  const events = []; rpc.on('event', event => events.push(event));
  await rpc.start();
  const settled = new Promise((resolve, reject) => {
    rpc.on('event', event => { if (event.type === 'agent_settled') resolve(); });
    timer = setTimeout(() => reject(new Error('Native tool guard fixture did not settle within 12 seconds.')), 12000);
  });
  await Promise.all([rpc.request({ type: 'prompt', message: 'Exercise the fixture tools and finish.' }), settled]);
  clearTimeout(timer);
  const messages = (await rpc.request({ type: 'get_messages' })).data.messages;
  const results = messages.filter(message => message.role === 'toolResult');
  assert.equal(results.length, 2);
  assert.equal(results[0].isError, true);
  assert.match(JSON.stringify(results[0].content), /timed out after 0.2 seconds/);
  assert.match(JSON.stringify(results[1].content), /GUARD_RECOVERED/);
  assert.equal(results[1].isError, false);
  assert.match(JSON.stringify(messages.at(-1).content), /GUARD_OK/);
  assert.match(JSON.stringify(requests[0].messages), /0.2-second limit/);
  assert.match(JSON.stringify(requests[1].messages), /timed out after 0.2 seconds/);
  assert.deepEqual(failures, []);
  assert.equal(events.some(event => event.type === 'extension_error'), false);
  const pid = (await readFile(childFile, 'utf8')).trim();
  let childState;
  try { childState = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1]?.[0]; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  assert.ok(childState === undefined || childState === 'Z', `Timed-out child ${pid} is still running (${childState}).`);
  console.log(JSON.stringify({ ok: true, requests: requests.length, defaultTimeout: 0.2, explicitTimeout: 2, childTerminated: true, recovered: true }));
} finally {
  clearTimeout(timer);
  await rpc?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
