/** Offline native Pi -> bash helper -> authenticated HTTP -> final transcript -> restart callback. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionRegistry } from '../server/session-registry.ts';
import { PiRpcProcess } from '../server/rpc-process.ts';
import { createWebServer } from '../server/http.ts';
import { startMockProvider, createFixtureEnvironment } from './mock-provider.mjs';

const provider = await startMockProvider({ delay: 2 });
const fixture = await createFixtureEnvironment(provider.baseUrl);
const secret = randomBytes(32).toString('hex');
const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
Object.assign(env, { PATH: process.env.PATH, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true' });
const restartEnv = { PI_WEB_RESTART_TOKEN: secret, PI_WEB_RESTART_HELPER: path.resolve('scripts/request-restart.mjs') };
const events = [];
let restartCount = 0;
let callbackError;
let persistedMessages = 0;
const registry = new SessionRegistry({
  dataDir: path.join(fixture.root, 'data'), agentDir: fixture.agentDir, env, restartEnv,
  processFactory: options => {
    const native = new PiRpcProcess(options);
    native.on('event', frame => events.push({ type: frame.type, at: Date.now() }));
    return native;
  },
  onRestart: async () => {
    try {
      assert(events.some(event => event.type === 'agent_settled'), 'native agent must settle before callback');
      assert.equal(registry.restartStatus().busySessions, 0);
      const index = JSON.parse(await readFile(path.join(fixture.root, 'data', 'sessions.json'), 'utf8'));
      const transcript = await readFile(index.sessions[0].sessionFile, 'utf8');
      assert.match(transcript, /PI_WEB_RESTART_FINAL_SAVED/);
      const entries = transcript.trim().split('\n').map(line => JSON.parse(line));
      const final = entries.filter(entry => entry.type === 'message' && entry.message?.role === 'assistant').at(-1);
      assert(final.message.content.some(part => part.type === 'text' && part.text.includes('PI_WEB_RESTART_FINAL_SAVED')));
      persistedMessages = index.sessions[0].messageCount;
      assert(persistedMessages >= 4);
      restartCount++;
    } catch (error) { callbackError = error; throw error; }
  },
});
const server = createWebServer(registry, { token: 'fixture-browser-auth', restartToken: secret });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  restartEnv.PI_WEB_RESTART_URL = `http://127.0.0.1:${server.address().port}/api/restart`;
  const session = await registry.create({ cwd: fixture.cwd });
  await registry.command(session.id, { type: 'prompt', message: '[restart-helper] Complete checks, request restart and give a final summary.' });
  const deadline = Date.now() + 20000;
  while (!provider.requests.some(request => request.phase === 'answer') && Date.now() < deadline) await delay(30);
  assert(provider.requests.some(request => request.phase === 'answer'), 'helper must return so native Pi can request the final answer');
  assert.equal(registry.restartStatus().state, 'pending');
  assert.equal(restartCount, 0);
  await delay(1500);
  assert.equal(restartCount, 0, 'active model must block restart even beyond idle grace');
  while (!restartCount && !callbackError && Date.now() < deadline) await delay(50);
  if (callbackError) throw callbackError;
  assert.equal(restartCount, 1, `restart should run after settlement; status=${JSON.stringify(registry.restartStatus())}`);
  assert.equal(provider.requests.length, 2);
  assert(provider.requests[1].toolResults.some(result => result.includes('已请求重启')));
  const report = { ok: true, nativePi: true, localModelRequests: provider.requests.length, helperReturnedBeforeSummary: true, waitedBeyondIdleGraceWhileBusy: true, finalTranscriptPersisted: true, persistedMessages, restartCallbacks: restartCount, actualSystemctlCalls: 0 };
  await mkdir('artifacts/restart', { recursive: true });
  await writeFile('artifacts/restart/native-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await provider.close();
  await fixture.cleanup();
}
