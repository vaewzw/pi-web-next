import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type Server } from 'node:http';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket, { type ClientOptions } from 'ws';
import { createWebServer } from '../server/http.js';
import { SessionRegistry } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

async function setup(t: { after(fn: () => Promise<void>): void }, token?: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pi-http-test-'));
  const staticDir = path.join(directory, 'web');
  await mkdir(staticDir);
  await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>pi test</title>');
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ dataDir: path.join(directory, 'data'), defaultCwd: directory, listNative: async () => [], processFactory: (options) => { const process = new MockPi(options); processes.push(process); return process; } });
  const server = createWebServer(registry, { token, staticDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await registry.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  return { server, registry, origin, directory, processes };
}

test('static cache validates changed files and keeps fingerprinted assets immutable', async t => {
  const { origin, directory } = await setup(t);
  const first = await fetch(origin);
  const etag = first.headers.get('etag')!;
  assert.ok(etag);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const cached = await fetch(origin, { headers: { 'If-None-Match': `"other", ${etag}` } });
  assert.equal(cached.status, 304);
  assert.equal(await cached.text(), '');
  await writeFile(path.join(directory, 'web/index.html'), '<title>updated document</title>');
  const updated = await fetch(origin, { headers: { 'If-None-Match': etag } });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get('etag'), etag);
  assert.match(await updated.text(), /updated document/);
  await mkdir(path.join(directory, 'web/assets'));
  await writeFile(path.join(directory, 'web/assets/index-Abcd1234.js'), 'export {};');
  const asset = await fetch(`${origin}/assets/index-Abcd1234.js`, { method: 'HEAD' });
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await asset.text(), '');
  assert.equal((await fetch(`${origin}/assets/missing-Abcd1234.js`, { headers: { 'If-None-Match': '*' } })).status, 404);
});

test('bootstrap and static app are public; authentication is cookie-based and private APIs require it', async (t) => {
  const { origin, directory } = await setup(t, 'fixture-token');
  const bootstrap = await (await fetch(`${origin}/api/bootstrap`)).json();
  assert.equal(bootstrap.authRequired, true);
  assert.equal(bootstrap.agentDir, undefined);
  assert.equal((await fetch(`${origin}/`)).status, 200);
  assert.equal((await fetch(`${origin}/api/sessions`)).status, 401);
  assert.equal((await fetch(`${origin}/api/performance`)).status, 401);
  assert.equal((await fetch(`${origin}/api/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ token: 'wrong' }) })).status, 401);
  const authenticated = await fetch(`${origin}/api/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ token: 'fixture-token' }) });
  const cookieHeader = authenticated.headers.get('set-cookie')!;
  assert.match(cookieHeader, /HttpOnly/); assert.match(cookieHeader, /SameSite=Strict/);
  assert.ok(!cookieHeader.includes('fixture-token'));
  const cookie = cookieHeader.split(';')[0];
  const created = await fetch(`${origin}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie }, body: JSON.stringify({ cwd: directory, name: 'From HTTP' }) });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await fetch(`${origin}/api/sessions/${id}/metadata`)).status, 401);
  assert.equal((await fetch(`${origin}/api/sessions/${id}/metadata`, { headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
  const metadataResponse = await fetch(`${origin}/api/sessions/${id}/metadata`, { headers: { Cookie: cookie } });
  assert.equal(metadataResponse.status, 200);
  const metadata = await metadataResponse.json();
  assert.equal(metadata.session.name, 'From HTTP');
  assert.deepEqual(Object.keys(metadata).sort(), ['capabilities', 'session']);
  assert.ok(metadata.capabilities.thinkingLevels.includes('high'));
  const detail = await (await fetch(`${origin}/api/sessions/${id}`, { headers: { Cookie: cookie } })).json();
  assert.equal(detail.session.name, 'From HTTP');
  assert.equal((await (await fetch(`${origin}/api/bootstrap`, { headers: { Cookie: cookie } })).json()).authRequired, false);
  const diagnostics = await (await fetch(`${origin}/api/performance`, { headers: { Cookie: cookie } })).json();
  assert.equal(diagnostics.processes.live, 1);
  assert.ok(diagnostics.replay.estimatedBytes > 0);
  assert.equal(JSON.stringify(diagnostics).includes('fixture-token'), false);
  assert.equal(JSON.stringify(diagnostics).includes('From HTTP'), false);
  const exported = await fetch(`${origin}/api/sessions/${id}/export`, { headers: { Cookie: cookie } });
  assert.match(exported.headers.get('content-disposition')!, /^attachment/);
  assert.match(await exported.text(), /Native export/);
});

test('prewarming and release require authentication and do not register a conversation', async t => {
  const { origin, directory, registry } = await setup(t, 'fixture-token');
  const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: directory }) };
  assert.equal((await fetch(`${origin}/api/session-prewarm`, options)).status, 401);
  assert.equal((await fetch(`${origin}/api/session-prewarm`, {
    ...options, headers: { ...options.headers, Authorization: 'Bearer fixture-token' },
  })).status, 202);
  assert.deepEqual(await registry.list(), []);
  const release = `${origin}/api/session-prewarm?cwd=${encodeURIComponent(directory)}`;
  assert.equal((await fetch(release, { method: 'DELETE' })).status, 401);
  const released = await fetch(release, { method: 'DELETE', headers: { Authorization: 'Bearer fixture-token' } });
  assert.equal(released.status, 200);
  assert.deepEqual(await released.json(), { released: true });
});

test('JSON history declares its exact UTF-8 size for proxy compression without changing content', async (t) => {
  const { origin, directory, registry, processes } = await setup(t);
  const { id } = await registry.create({ cwd: directory, name: '中文会话 🚀' });
  const message = { role: 'user', timestamp: 1, content: '历史内容，保留完整数据 🚀'.repeat(4000) };
  processes[0].messages = [message];
  await registry.command(id, { type: 'get_messages' });
  const response = await fetch(`${origin}/api/sessions/${id}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  assert.equal(response.headers.get('transfer-encoding'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = JSON.parse(bytes.toString('utf8'));
  assert.equal(body.session.name, '中文会话 🚀');
  assert.equal(body.snapshot.state.messages[0].message.content, message.content);
  // UTF-16 string length would truncate Chinese/emoji payloads in the proxy.
  assert.ok(bytes.length > bytes.toString('utf8').length);
});

test('windowed opening validates limits, returns cursor deltas, and leaves full history available', async t => {
  const { origin, directory, registry, processes } = await setup(t);
  const { id } = await registry.create({ cwd: directory });
  processes[0].messages = Array.from({ length: 80 }, (_, timestamp) => ({ role: 'user', timestamp, content: `entry ${timestamp}` }));
  await registry.command(id, { type: 'get_messages' });
  for (const limit of ['0', '-1', '201', 'NaN', '1.5', '']) assert.equal((await fetch(`${origin}/api/sessions/${id}?limit=${limit}`)).status, 400);
  const window = await (await fetch(`${origin}/api/sessions/${id}?limit=30`)).json();
  assert.equal(window.snapshot.type, 'snapshot');
  assert.equal(window.snapshot.state.history.remaining, 50);
  assert.equal(window.snapshot.state.messages[0].message.content, 'entry 50');
  const cursor = window.snapshot.cursor;
  processes[0].nativeEvent({ type: 'message_end', message: { role: 'user', timestamp: 81, content: 'missed while away' } });
  const update = await (await fetch(`${origin}/api/sessions/${id}?limit=30&epoch=${cursor.epoch}&after=${cursor.sequence}`)).json();
  assert.equal(update.snapshot.type, 'replay');
  assert.ok(update.snapshot.events.some((entry: any) => entry.event.message?.content === 'missed while away'));
  const full = await (await fetch(`${origin}/api/sessions/${id}`)).json();
  assert.equal(full.snapshot.state.messages.length, 81);
  assert.equal(full.snapshot.state.history, undefined);
  assert.equal((await fetch(`${origin}/api/sessions/missing?limit=30`)).status, 404);
});

test('local mode blocks cross-origin, DNS-rebinding, unsafe JSON, and tokens in URLs', async (t) => {
  const { origin, server } = await setup(t);
  assert.equal((await fetch(`${origin}/api/sessions`, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${origin}/api/sessions`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(`${origin}/api/sessions?token=unsafe`)).status, 400);
  assert.equal((await fetch(`${origin}/api/sessions`, { method: 'POST', body: '{}' })).status, 415);
  const rebound = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(`${origin}/api/bootstrap`, { headers: { Host: 'evil.example', Origin: 'http://evil.example' } }, (response) => { response.resume(); resolve(response.statusCode!); });
    request.on('error', reject); request.end();
  });
  assert.equal(rebound, 403);
  assert.throws(() => createWebServer({} as SessionRegistry, { host: '0.0.0.0' }), /PI_WEB_TOKEN/);
  assert.ok(server instanceof Object);
});

test('stop endpoint requires authentication and cancels both native agent and direct bash', async t => {
  const { origin, directory, registry, processes } = await setup(t, 'stop-fixture-token');
  const { id } = await registry.create({ cwd: directory });
  const endpoint = `${origin}/api/sessions/${id}/stop`;
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  assert.equal((await fetch(endpoint, init)).status, 401);
  const headers = { ...init.headers, Authorization: 'Bearer stop-fixture-token' };
  assert.equal((await fetch(endpoint, { ...init, headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  await registry.command(id, { type: 'prompt', message: 'fixture' });
  const response = await fetch(endpoint, { ...init, headers });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).stopped, true);
  assert.ok(processes[0].calls.some(call => call.type === 'abort'));
  assert.ok(processes[0].calls.some(call => call.type === 'abort_bash'));
  assert.equal((await registry.detail(id)).snapshot.state.busy, false);
});

test('WebSocket sends catch-up then native events, and disconnection leaves the agent running', async (t) => {
  const { origin, directory, registry, processes } = await setup(t);
  const { id } = await registry.create({ cwd: directory });
  const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/api/events?session=${id}`, { origin });
  const frames: any[] = [];
  socket.on('message', (data) => frames.push(JSON.parse(String(data))));
  await once(socket, 'open');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(frames[0].type, 'snapshot');
  const cursor = frames[0].cursor;
  socket.close(); await once(socket, 'close');
  await registry.command(id, { type: 'prompt', message: 'fixture only' });
  assert.equal(processes[0].closedCount, 0);
  const reconnected = new WebSocket(`${origin.replace('http:', 'ws:')}/api/events?session=${id}&epoch=${cursor.epoch}&after=${cursor.sequence}`, { origin });
  const replay = once(reconnected, 'message');
  const [raw] = await replay;
  assert.equal(JSON.parse(String(raw)).type, 'replay');
  reconnected.close(); await once(reconnected, 'close');
  assert.equal(processes[0].closedCount, 0);
});

test('WebSocket fallback windows cold-preview and expired cursors before cloning, retaining full-history access', async t => {
  const { origin, directory, registry, processes } = await setup(t);
  const { id } = await registry.create({ cwd: directory });
  const rpc = processes[0];
  rpc.messages = Array.from({ length: 300 }, (_, timestamp) => ({ role: 'user', timestamp, content: `history ${timestamp}` }));
  await registry.command(id, { type: 'get_messages' });
  const receive = async (query: string) => {
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/api/events?session=${id}${query}`, { origin });
    t.after(() => { socket.terminate(); });
    const [raw] = await once(socket, 'message');
    socket.close(); await once(socket, 'close');
    return JSON.parse(String(raw));
  };
  for (const query of ['&limit=30&epoch=preview-fixture&after=0', '&limit=30', '&limit=30&epoch=expired&after=0']) {
    const frame = await receive(query);
    assert.equal(frame.type, 'snapshot');
    assert.equal(frame.state.messages.length, 30);
    assert.equal(frame.state.history.remaining, 270);
    assert.equal(frame.state.messages[0].message.content, 'history 270');
  }
  const full = await receive('');
  assert.equal(full.state.messages.length, 300, 'legacy subscribers retain full snapshots');
  const replay = await receive(`&limit=30&epoch=${full.cursor.epoch}&after=${full.cursor.sequence}`);
  assert.equal(replay.type, 'replay');
  assert.deepEqual(replay.events, []);
  assert.equal((await registry.detail(id)).snapshot.state.messages.length, 300, 'authoritative history stays complete');
  for (const limit of ['0', '201', 'NaN', '1.5', '']) {
    const status = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/api/events?session=${id}&limit=${limit}`, { origin });
      socket.on('unexpected-response', (_request, response) => { response.resume(); socket.terminate(); resolve(response.statusCode!); });
      socket.on('error', () => {});
      socket.on('open', () => { socket.terminate(); reject(new Error('Invalid limit was accepted')); });
    });
    assert.equal(status, 400);
  }
});

test('WebSocket upgrades require a matching origin and authenticated cookie', async (t) => {
  const { origin } = await setup(t, 'fixture-token');
  async function rejection(options: ClientOptions): Promise<number> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/api/events?session=unknown`, options);
      socket.on('unexpected-response', (_request, response) => { response.resume(); socket.terminate(); resolve(response.statusCode!); });
      socket.on('error', () => {});
      socket.on('open', () => { socket.close(); reject(new Error('Unexpected successful connection')); });
    });
  }
  assert.equal(await rejection({ origin: 'https://evil.example' }), 403);
  assert.equal(await rejection({ origin }), 401);
  assert.equal(await rejection({ headers: { Authorization: 'Bearer fixture-token' } }), 403);
});

test('a client resetting a rejected WebSocket upgrade cannot crash the server', async (t) => {
  const { origin } = await setup(t, 'fixture-token');
  const { port } = new URL(origin);
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(error);
  process.on('uncaughtException', onError);
  t.after(() => { process.off('uncaughtException', onError); });
  for (let attempt = 0; attempt < 20; attempt++) {
    const socket = connect(Number(port), '127.0.0.1');
    await once(socket, 'connect');
    socket.write('GET /api/events?session=x HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n'
      + 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    socket.resetAndDestroy();
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(errors, []);
  assert.equal((await fetch(origin)).status, 200);
});

test('malformed percent-encoding in a session route is a client error, not a server error', async (t) => {
  const { origin } = await setup(t);
  const cookie = (await fetch(`${origin}/api/bootstrap`)).headers.get('set-cookie')?.split(';')[0] ?? '';
  const response = await fetch(`${origin}/api/sessions/%E0%A4%A`, { headers: { cookie } });
  assert.equal(response.status, 400);
});
