import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyModelError, formatModelError, safeHttpFailure, type ModelHttpFailure } from '../shared/model-errors.js';
import { ModelErrorStore } from '../server/model-error-store.js';
import { PiRpcProcess } from '../server/rpc-process.js';

const failure = (code?: string, extra: Partial<ModelHttpFailure> = {}): ModelHttpFailure => ({
  requestId: 1, startedAt: 1000, failedAt: 21000, elapsedMs: 20000, idleMs: 19000,
  phase: 'body', ...(code ? { code } : {}), ...extra,
});

test('ambiguous native errors stay ambiguous; actual transport causes identify the failed phase', () => {
  assert.equal(classifyModelError('Request timed out.').kind, 'timeout_unknown');
  assert.equal(classifyModelError('terminated').kind, 'stream_interrupted');
  assert.equal(classifyModelError('Request timed out.', failure('UND_ERR_CONNECT_TIMEOUT', { phase: 'connect' })).kind, 'connect_timeout');
  assert.equal(classifyModelError('Request timed out.', failure('UND_ERR_HEADERS_TIMEOUT', { phase: 'headers' })).kind, 'response_timeout');
  const idle = classifyModelError('terminated', failure('UND_ERR_BODY_TIMEOUT'));
  assert.equal(idle.kind, 'stream_idle_timeout');
  assert.match(formatModelError({ errorMessage: 'terminated', webError: idle }), /停顿超时.*19 秒/);
  assert.equal(classifyModelError('429 Too many requests').kind, 'rate_limit');
  assert.equal(classifyModelError('provider error', failure(undefined, { status: 401 })).kind, 'authentication');
  assert.equal(classifyModelError('provider error', failure(undefined, { status: 503 })).kind, 'provider_error');
  assert.equal(classifyModelError({ stopReason: 'aborted', errorMessage: 'Aborted' }, failure('ABORT_ERR')).kind, 'cancelled');
  assert.equal(classifyModelError('Request timed out.', failure('ABORT_ERR')).kind, 'timeout_unknown');
  assert.equal(classifyModelError('fetch failed', failure('ENOTFOUND', { phase: 'connect' })).kind, 'dns_error');
});

test('transport projections never retain native error text, URLs, headers, stack, or arbitrary codes', () => {
  const safe = safeHttpFailure({ ...failure('UND_ERR_SOCKET'), headers: { authorization: 'secret' },
    url: 'https://secret.invalid/?token=secret', message: 'private body', stack: 'private trace' });
  assert.deepEqual(safe, failure('UND_ERR_SOCKET'));
  assert.equal(safeHttpFailure({ ...failure(), code: 'secret-key-or-error-text' })?.code, undefined);
  assert.equal(safeHttpFailure({ ...failure(), phase: 'secret' }), undefined);
  assert.equal(safeHttpFailure({ ...failure(), elapsedMs: NaN }), undefined);
});

test('failure causes survive transcript hydration without storing message content, and are removable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-error-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ModelErrorStore(root);
  const message = { role: 'assistant', timestamp: 1000, stopReason: 'error', errorMessage: 'terminated', content: [{ type: 'text', text: 'private body' }] };
  const projected = store.enrich('session', { type: 'message_end', message }, () => failure('UND_ERR_BODY_TIMEOUT'));
  assert.equal((projected.message as any).webError.kind, 'stream_idle_timeout');
  assert.equal('webError' in message, false);
  await store.flush();
  const files = await readdir(root);
  const stored = await readFile(path.join(root, files[0]), 'utf8');
  assert.doesNotMatch(stored, /private body|terminated|errorMessage|content/);
  const reopened = new ModelErrorStore(root);
  const snapshot = reopened.enrich('session', { type: 'response', command: 'get_messages', data: { messages: [message] } }, () => undefined);
  assert.equal((snapshot.data as any).messages[0].webError.kind, 'stream_idle_timeout');
  await reopened.remove('session');
  assert.deepEqual(await readdir(root), []);
});

test('real Pi HTTP observer identifies an idle stream error before message_end and ignores it on the next successful attempt', { timeout: 25000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-http-observer-'));
  const agentDir = path.join(root, 'agent');
  await mkdir(agentDir);
  let mode: 'idle' | 'rate-limit' | 'success' = 'idle';
  let requestCount = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requestCount++;
      if (mode === 'rate-limit') { response.writeHead(429, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'fixture throttled' } })); return; }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture text' }, finish_reason: null }] }) + '\n\n');
      if (mode === 'success') {
        response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        response.end('data: [DONE]\n\n');
      }
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'fixture', reasoning: false, contextWindow: 64000, maxTokens: 512 }],
  } } }));
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture',
    httpIdleTimeoutMs: 1000, retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } }, compaction: { enabled: false } }));
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])) as NodeJS.ProcessEnv;
  Object.assign(env, { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true', NO_PROXY: '127.0.0.1,localhost' });
  const rpc = new PiRpcProcess({ cwd: root, agentDir, env });
  t.after(async () => { await rpc.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  await rpc.start();
  const run = async () => {
    let result: { message: any; diagnostic?: ModelHttpFailure } | undefined;
    const finished = new Promise<void>(resolve => {
      const onFrame = (frame: any) => {
        if (frame.type === 'message_end' && frame.message.role === 'assistant') result = { message: frame.message, diagnostic: rpc.modelFailure(frame.message.timestamp) };
        if (frame.type === 'agent_settled') { rpc.off('frame', onFrame); resolve(); }
      };
      rpc.on('frame', onFrame);
    });
    await rpc.request({ type: 'prompt', message: 'Local observer fixture.' });
    await finished;
    assert.ok(result);
    return result;
  };
  const idle = await run();
  assert.equal(idle.message.stopReason, 'error');
  assert.equal(idle.diagnostic?.code, 'UND_ERR_BODY_TIMEOUT', JSON.stringify({ diagnostic: idle.diagnostic, messageTimestamp: idle.message.timestamp, failures: (rpc as any).httpFailures, error: idle.message.errorMessage }));
  assert.equal(classifyModelError(idle.message, idle.diagnostic).kind, 'stream_idle_timeout');
  mode = 'rate-limit';
  const limited = await run();
  assert.equal(limited.diagnostic?.status, 429);
  assert.equal(classifyModelError(limited.message, limited.diagnostic).kind, 'rate_limit');
  mode = 'success';
  const success = await run();
  assert.equal(success.message.stopReason, 'stop');
  assert.equal(success.diagnostic, undefined);
  assert.equal(requestCount, 3);
});
