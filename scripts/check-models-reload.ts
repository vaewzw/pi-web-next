/** Native RPC → loopback SSE: model edits update existing sessions and requests.
 * Run: node --import tsx scripts/check-models-reload.ts
 * Everything, including auth, lives in disposable fixture directories.
 */
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'pi-model-reload-'));
const agentDir = path.join(root, 'agent');
const cwd = path.join(root, 'workspace');
mkdirSync(agentDir);
mkdirSync(cwd);
const observations: { model: string; budget: number; effort: string; endpoint: string }[] = [];
const held: (() => void)[] = [];
const checks: string[] = [];
let rpc: PiRpcProcess | undefined;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate: () => Promise<boolean> | boolean, description: string) => {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(30);
  }
  throw new Error(`Timed out: ${description}`);
};
const write = (providers: Record<string, unknown>) => {
  const temporary = path.join(agentDir, 'models.json.tmp');
  writeFileSync(temporary, JSON.stringify({ providers }));
  renameSync(temporary, path.join(agentDir, 'models.json'));
};
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    const anthropic = req.url?.endsWith('/v1/messages');
    assert.ok(anthropic || req.url?.endsWith('/chat/completions'));
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      assert.ok(size <= 4 * 1024 * 1024);
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    observations.push({
      model: body.model, budget: body.max_tokens ?? body.max_completion_tokens,
      effort: body.reasoning_effort ?? `budget:${body.thinking?.budget_tokens}`, endpoint: req.url!,
    });
    if (anthropic) {
      assert.equal(body.model, 'canonical-m');
      assert.equal(req.headers['x-api-key'], 'fixture-only-no-real-credential');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const event = (type: string, fields: Record<string, unknown> = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      event('message_start', { message: {
        id: 'canonical-model-fixture', type: 'message', role: 'assistant', model: 'gateway/canonical-m',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 16, output_tokens: 0 },
      } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'PI_WEB_MODEL_RELOAD_OK' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } });
      event('message_stop');
      res.end();
      return;
    }
    const send = (response: ServerResponse, delta: unknown, finishReason: string | null = null) => response.write('data: ' + JSON.stringify({
      id: 'fixture-model-reload', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    send(res, { role: 'assistant', reasoning_content: 'Local fixture reasoning.' });
    const finish = () => {
      if (res.destroyed || res.writableEnded) return;
      send(res, { content: 'PI_WEB_MODEL_RELOAD_OK' });
      send(res, {}, 'stop');
      res.end('data: [DONE]\n\n');
    };
    const lastUser = body.messages.findLast((message: { role: string }) => message.role === 'user');
    if (JSON.stringify(lastUser?.content).includes('hold-model-reload-fixture')) held.push(finish);
    else finish();
  } catch (error) {
    if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
  }
});

// Do not inherit real provider credentials, proxy configuration or extensions.
const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])) as NodeJS.ProcessEnv;
Object.assign(env, { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PI_OFFLINE: 'true', PI_CODING_AGENT_DIR: agentDir, AWS_EC2_METADATA_DISABLED: 'true' });
const deadline = setTimeout(() => {
  if (rpc?.pid) { try { process.kill(rpc.pid, 'SIGKILL'); } catch { /* Already stopped. */ } }
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
  console.error('Model reload check exceeded its 40-second deadline.');
  process.exit(2);
}, 40_000);

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const provider = (id: string, maxTokens: number, updated = false) => ({
    name: `${id} fixture`, baseUrl: `http://127.0.0.1:${port}/${updated ? 'updated/' : ''}v1`,
    api: 'openai-completions', apiKey: 'fixture-only-no-real-credential',
    compat: { supportsReasoningEffort: true, supportsStore: false, supportsDeveloperRole: false },
    models: [{ id: `${id}-m`, name: `${id} fixture model`, reasoning: true, contextWindow: updated ? 262144 : 131072, maxTokens }],
  });
  write({ alpha: provider('alpha', 8192) });
  writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'alpha', defaultModel: 'alpha-m', defaultThinkingLevel: 'high',
    compaction: { enabled: false }, retry: { enabled: false },
  }));
  rpc = new PiRpcProcess({ cwd, agentDir, cliPath: resolvePiCli(''), env, startupTimeoutMs: 8000, shortRequestTimeoutMs: 4000 });
  let transport = rpc;
  const state = async () => (await transport.request({ type: 'get_state' })).data!;
  const models = async () => (await transport.request({ type: 'get_available_models' })).data!.models as { provider: string; id: string; maxTokens: number }[];
  const startTurn = (message: string) => {
    let listener: (event: { type: string }) => void;
    const settled = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { transport.off('event', listener); reject(new Error('Fixture turn did not settle.')); }, 8000);
      listener = event => {
        if (event.type !== 'agent_settled') return;
        clearTimeout(timer);
        transport.off('event', listener);
        resolve();
      };
      transport.on('event', listener);
    });
    const done = Promise.all([transport.request({ type: 'prompt', message }), settled]);
    void done.catch(() => {}); // Cleanup still runs if an intermediate assertion fails.
    return done;
  };
  const run = async (message: string) => {
    const before = observations.length;
    await startTurn(message);
    assert.equal(observations.length, before + 1, 'The successful fixture must make exactly one model request');
    return observations[before];
  };

  await transport.start();
  assert.equal((await state()).model.maxTokens, 8192);
  assert.equal((await state()).thinkingLevel, 'high');
  assert.equal((await run('Initial model reload fixture')).budget, 8192);

  await transport.request({ type: 'set_thinking_level', level: 'low' });
  write({ alpha: provider('alpha', 24576, true), beta: provider('beta', 12288) });
  await until(async () => (await models()).length === 2 && (await state()).model.maxTokens === 24576, 'idle selected model refreshed');
  assert.equal((await state()).model.contextWindow, 262144);
  assert.equal((await state()).thinkingLevel, 'low');
  const updated = await run('Reloaded model fixture');
  assert.equal(updated.budget, 24576);
  assert.equal(updated.effort, 'low');
  assert.equal(updated.endpoint, '/updated/v1/chat/completions');
  checks.push('Added providers and existing model limits, context and endpoint refresh without restarting; thinking remains low');

  const inFlight = startTurn('hold-model-reload-fixture');
  await until(() => held.length === 1, 'held request started');
  write({ alpha: provider('alpha', 49152, true), beta: provider('beta', 12288) });
  await until(async () => (await models()).find(model => model.provider === 'alpha')?.maxTokens === 49152, 'catalogue refresh during streaming');
  assert.equal((await state()).model.maxTokens, 24576, 'An in-flight model must keep its original configuration');
  assert.equal(observations.at(-1)!.budget, 24576);
  held.shift()!();
  await inFlight;
  await until(async () => (await state()).model.maxTokens === 49152, 'selected model refresh after settling');
  assert.equal((await state()).thinkingLevel, 'low');
  assert.equal((await run('After held model fixture')).budget, 49152);
  checks.push('Streaming keeps its original model; edits apply when the turn settles and reach the next HTTP request');

  write({ alpha: provider('alpha', 65536, true), beta: provider('beta', 12288) });
  await pause(30); // Deliver fs.watch while staying inside its 200 ms debounce.
  assert.equal((await run('Prompt during pending model reload')).budget, 65536);
  assert.equal((await state()).thinkingLevel, 'low');
  checks.push('A prompt arriving during the reload debounce waits for the current configuration');

  await transport.request({ type: 'set_model', provider: 'beta', modelId: 'beta-m' });
  assert.equal((await state()).model.maxTokens, 12288);
  await transport.request({ type: 'set_thinking_level', level: 'low' });
  write({ beta: provider('beta', 16384) });
  await until(async () => (await models()).length === 1 && (await state()).model.maxTokens === 16384, 'provider removal and selected beta reload');
  assert.deepEqual((await models()).map(model => `${model.provider}/${model.id}`), ['beta/beta-m']);
  assert.equal((await state()).model.provider, 'beta');
  assert.equal((await state()).thinkingLevel, 'low');
  assert.equal((await run('Selected second provider fixture')).budget, 16384);
  checks.push('Provider removal and updates of another selected provider preserve identity and thinking');

  write({ alpha: provider('alpha', 40960, true), beta: provider('beta', 32768) });
  await transport.request({ type: 'new_session' });
  assert.equal((await state()).model.provider, 'alpha');
  assert.equal((await state()).model.maxTokens, 40960);
  assert.equal((await run('New session after pending reload')).budget, 40960);
  checks.push('Session replacement disposes the old watcher and pending reload before loading the new session');

  // Anthropic records the returned canonical model name in assistant.model.
  // It deliberately does not exist in the registry, so uncorrected native
  // restoration falls back to the settings default (alpha), not this selection.
  const canonicalProvider = {
    api: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fixture-only-no-real-credential',
    models: [{ id: 'canonical-m', reasoning: true, contextWindow: 262144, maxTokens: 49152 }],
  };
  write({ alpha: provider('alpha', 40960, true), beta: provider('beta', 32768), canonical: canonicalProvider });
  await until(async () => (await models()).some(model => model.provider === 'canonical'), 'canonical-name fixture registered');
  await transport.request({ type: 'set_model', provider: 'canonical', modelId: 'canonical-m' });
  await transport.request({ type: 'set_thinking_level', level: 'low' });
  assert.equal((await run('Canonical response name before reopening')).budget, 49152);
  const lastAssistant = (await transport.request({ type: 'get_messages' })).data!.messages.findLast((message: { role: string }) => message.role === 'assistant');
  assert.equal(lastAssistant.model, 'gateway/canonical-m', 'The fixture must really persist the mismatched response name');
  assert.equal(lastAssistant.stopReason, 'stop');
  const sessionFile = (await state()).sessionFile;
  assert.equal(typeof sessionFile, 'string');
  await transport.close();
  rpc = new PiRpcProcess({ cwd, agentDir, sessionFile, cliPath: resolvePiCli(''), env, startupTimeoutMs: 8000, shortRequestTimeoutMs: 4000 });
  transport = rpc;
  await transport.start();
  const restored = await state();
  assert.equal(restored.model.provider, 'canonical', 'Reopening must honor the last explicit provider');
  assert.equal(restored.model.id, 'canonical-m', 'A gateway response alias must not replace the configured request id');
  assert.equal(restored.model.maxTokens, 49152);
  assert.equal(restored.thinkingLevel, 'low');
  assert.equal(restored.sessionFile, sessionFile);
  const continued = await run('Canonical response name after reopening');
  assert.equal(continued.model, 'canonical-m');
  assert.equal(continued.budget, 49152);
  assert.equal(continued.effort, 'budget:2048');
  checks.push('A persisted canonical response name cannot replace the explicit provider/model after reopening the same native transcript');

  console.log(JSON.stringify({ ok: true, offline: true, checks, requests: observations }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  for (const finish of held) finish();
  await rpc?.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
