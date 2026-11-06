import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createWebServer } from '../server/http.js';
import { SessionRegistry } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

test('restart helper capability is endpoint-scoped, same-origin protected, and returns while Pi is still working', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-restart-http-'));
  let restarted = 0;
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ dataDir: path.join(root, 'data'), defaultCwd: root, listNative: async () => [],
    onRestart: async () => { restarted++; }, processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
  const secret = 'fixture-only-restart-capability';
  const server = createWebServer(registry, { token: 'browser-password', restartToken: secret });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await registry.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const created = await registry.create({ cwd: root });
  await registry.command(created.id, { type: 'prompt', message: 'finish before restart' });
  const headers = { 'Content-Type': 'application/json', 'X-Pi-Web-Restart-Token': secret };
  assert.equal((await fetch(`${origin}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${origin}/api/restart`, { method: 'POST', headers: { ...headers, 'X-Pi-Web-Restart-Token': 'wrong' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${origin}/api/sessions`, { headers })).status, 401);
  assert.equal((await fetch(`${origin}/api/restart`, { headers })).status, 401);
  assert.equal((await fetch(`${origin}/api/restart`, { method: 'POST', headers: { ...headers, Origin: 'https://untrusted.test' }, body: '{}' })).status, 403);
  const result = await promisify(execFile)(process.execPath, [path.resolve('scripts/request-restart.mjs')], {
    env: { ...process.env, PI_WEB_RESTART_URL: `${origin}/api/restart`, PI_WEB_RESTART_TOKEN: secret }, timeout: 10_000,
  });
  assert.match(result.stdout, /已请求重启/);
  assert.ok(!result.stdout.includes(secret));
  assert.equal(registry.restartStatus().state, 'pending');
  assert.equal(restarted, 0);
  assert.equal(processes[0].closedCount, 0);
  assert.equal((await registry.detail(created.id)).snapshot.state.busy, true);
  const auth = await fetch(`${origin}/api/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'browser-password' }) });
  const cookie = auth.headers.get('set-cookie')!.split(';')[0];
  const status = await fetch(`${origin}/api/restart`, { headers: { Cookie: cookie } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).state, 'pending');
  assert.equal((await fetch(`${origin}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' })).status, 202);
});
