import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PiRpcProcess } from '../server/rpc-process.js';
import { SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { safeModelErrorInfo } from '../shared/model-errors.js';
import type { JsonObject, SessionState } from '../shared/session-state.js';

const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const assistants = (state: SessionState): JsonObject[] => state.messages.map(entry => entry.message).filter(message => message.role === 'assistant');

test('native idle-timeout cause survives registry snapshots and cold reopen without contaminating a successful reply', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-error-registry-'));
  const workspace = path.join(directory, 'workspace');
  const agentDir = path.join(directory, 'agent');
  const registries = new Set<SessionRegistry>();
  const processes: PiRpcProcess[] = [];
  let mode: 'idle' | 'success' = 'idle';
  let requestCount = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requestCount++;
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404); response.end(); return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', model: 'fixture',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Local fixture text.' }, finish_reason: null }],
      }) + '\n\n');
      if (mode === 'success') {
        response.write('data: ' + JSON.stringify({
          id: 'fixture', object: 'chat.completion.chunk', model: 'fixture',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) + '\n\n');
        response.end('data: [DONE]\n\n');
      }
    });
  });
  t.after(async () => {
    await Promise.allSettled([...registries].map(registry => registry.shutdown()));
    await Promise.allSettled(processes.map(process => process.close()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([mkdir(workspace), mkdir(agentDir)]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'fixture', reasoning: false, contextWindow: 64000, maxTokens: 512 }],
  } } }));
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture', defaultModel: 'fixture', httpIdleTimeoutMs: 1000,
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } }, compaction: { enabled: false },
  }));
  // These native children can use only the isolated local provider and agent directory.
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])) as NodeJS.ProcessEnv;
  Object.assign(env, { PATH: process.env.PATH, TMPDIR: directory, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true', NO_PROXY: '127.0.0.1,localhost' });
  const options: RegistryOptions = {
    dataDir: path.join(directory, 'data'), defaultCwd: workspace, agentDir, env,
    prewarmIdle: false, prewarmLimit: 0, idleTimeoutMs: 60000, listNative: async () => [],
    processFactory: options => { const process = new PiRpcProcess(options); processes.push(process); return process; },
  };
  const registry = new SessionRegistry(options);
  registries.add(registry);
  const { id } = await registry.create({ cwd: workspace, model: { provider: 'fixture', modelId: 'fixture' } });

  const prompt = async (registry: SessionRegistry): Promise<JsonObject[]> => {
    const events: JsonObject[] = [];
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const detach = await registry.subscribe(id, undefined, frame => {
      if (frame.type !== 'event') return;
      events.push(frame.event);
      if (frame.event.type === 'agent_settled') settle();
    });
    try {
      const accepted = await registry.command(id, { type: 'prompt', message: 'Local registry fixture.' });
      assert.equal(accepted.success, true);
      await settled;
      return events;
    } finally { detach(); }
  };

  const failedEvents = await prompt(registry);
  const failedEnd = failedEvents.find(event => event.type === 'message_end' && object(event.message) && event.message.role === 'assistant');
  assert.ok(failedEnd && object(failedEnd.message));
  assert.equal(failedEnd.message.stopReason, 'error');
  const cause = safeModelErrorInfo(failedEnd.message.webError);
  assert.ok(cause);
  assert.equal(cause.kind, 'stream_idle_timeout');
  assert.equal(cause.code, 'UND_ERR_BODY_TIMEOUT');
  assert.equal(cause.phase, 'body');
  assert.equal(cause.source, 'transport');
  assert.ok(typeof cause.idleMs === 'number' && cause.idleMs > 0);
  assert.ok(!failedEvents.some(event => event.type === 'pi_web_http_failure'));
  const failedTimestamp = failedEnd.message.timestamp;
  assert.equal(typeof failedTimestamp, 'number');

  const live = await registry.detail(id);
  assert.deepEqual(assistants(live.snapshot.state)[0]?.webError, cause);
  // Exercise the authoritative native get_messages path as well as live journal state.
  await registry.command(id, { type: 'get_messages' });
  const hydrated = await registry.detail(id);
  assert.deepEqual(assistants(hydrated.snapshot.state)[0]?.webError, cause);
  const metadata = await registry.metadata(id);
  const transcript = metadata.session.sessionFile;
  assert.ok(transcript && transcript.startsWith(agentDir + path.sep));
  assert.doesNotMatch(await readFile(transcript, 'utf8'), /webError|UND_ERR_BODY_TIMEOUT|stream_idle_timeout/);

  // Closing the whole registry flushes the sidecar and discards in-memory diagnostics.
  await registry.shutdown();
  registries.delete(registry);
  const reopened = new SessionRegistry(options);
  registries.add(reopened);
  const opening = await reopened.opening(id, 1);
  assert.equal(opening.preview, true);
  assert.equal(opening.snapshot.type, 'snapshot');
  if (opening.snapshot.type !== 'snapshot') throw new Error('Expected the initial transcript preview.');
  assert.equal(opening.snapshot.state.messages.length, 1);
  assert.equal(opening.snapshot.state.history?.remaining, 1);
  assert.deepEqual(assistants(opening.snapshot.state)[0]?.webError, cause);
  const restored = await reopened.detail(id);
  assert.deepEqual(assistants(restored.snapshot.state)[0]?.webError, cause);
  assert.equal(processes.length, 2);
  assert.equal(processes[1].modelFailure(), undefined);

  mode = 'success';
  const successEvents = await prompt(reopened);
  const successEnd = successEvents.find(event => event.type === 'message_end' && object(event.message) && event.message.role === 'assistant');
  assert.ok(successEnd && object(successEnd.message));
  assert.equal(successEnd.message.stopReason, 'stop');
  assert.equal(successEnd.message.webError, undefined);
  assert.equal(successEnd.message.errorMessage, undefined);
  assert.equal(processes[1].modelFailure(), undefined);
  await reopened.command(id, { type: 'get_messages' });
  const afterSuccess = assistants((await reopened.detail(id)).snapshot.state);
  assert.equal(afterSuccess.length, 2);
  assert.equal(afterSuccess[0].timestamp, failedTimestamp);
  assert.deepEqual(afterSuccess[0].webError, cause);
  assert.equal(afterSuccess[1].stopReason, 'stop');
  assert.equal(afterSuccess[1].webError, undefined);
  assert.equal(requestCount, 2);
  assert.doesNotMatch(await readFile(transcript, 'utf8'), /webError|UND_ERR_BODY_TIMEOUT|stream_idle_timeout/);
});
