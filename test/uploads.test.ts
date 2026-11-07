import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWebServer } from '../server/http.js';
import { SessionRegistry } from '../server/session-registry.js';
import { UploadStore } from '../server/uploads.js';
import { MAX_FILE_BYTES, splitAttachedFiles } from '../shared/attachments.js';
import { MockPi } from './helpers/mock-pi.js';

test('uploaded files survive storage reload, reach native prompts and download with original bytes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-upload-test-'));
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ dataDir: root, defaultCwd: root, prewarmIdle: false, prewarmLimit: 0, listNative: async () => [], processFactory: options => {
    const process = new MockPi(options); processes.push(process); return process;
  } });
  const server = createWebServer(registry, { token: 'upload-test' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { await registry.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });
  const { id } = await registry.create({ cwd: root });
  const headers = { Authorization: 'Bearer upload-test', 'Content-Type': 'application/octet-stream' };
  const endpoint = `${base}/api/sessions/${id}/uploads?name=${encodeURIComponent('报告 <a> "中文".pdf')}`;
  const bytes = Buffer.from([0, 255, 1, 10, 13, 128]);
  assert.equal((await fetch(endpoint, { method: 'POST', body: bytes })).status, 401);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: bytes })).status, 403);
  const response = await fetch(endpoint, { method: 'POST', headers, body: bytes });
  assert.equal(response.status, 201);
  const file = await response.json();
  assert.equal(file.name, '报告 <a> "中文".pdf');
  assert.equal(file.size, bytes.length);
  assert.deepEqual(await readFile(file.path), bytes);
  assert.deepEqual(await new UploadStore(path.join(root, 'uploads')).get(file.id), file);
  const downloadUrl = `${base}/api/uploads/${file.id}`;
  assert.equal((await fetch(downloadUrl)).status, 401);
  const download = await fetch(downloadUrl, { headers });
  assert.match(download.headers.get('content-disposition')!, /^attachment;.*filename\*=UTF-8''/);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal((await fetch(downloadUrl, { method: 'HEAD', headers })).headers.get('content-length'), String(bytes.length));
  const command = (body: unknown, session = id) => fetch(`${base}/api/sessions/${session}/command`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const type of ['prompt', 'steer', 'follow_up']) {
    const sent = await command({ type, message: '请分析文件', attachmentIds: [file.id] });
    assert.equal(sent.status, 200);
    const native = processes[0].calls.filter(call => call.type === type).at(-1)!;
    assert.equal(native.attachmentIds, undefined);
    const parsed = splitAttachedFiles(String(native.message));
    assert.equal(parsed.text, '请分析文件');
    assert.deepEqual(parsed.files, [file]);
  }
  const second = await registry.create({ cwd: root });
  assert.equal((await command({ type: 'prompt', message: '', attachmentIds: [file.id] }, second.id)).status, 400);
  for (const ids of [['../../secret'], [file.id].concat(Array(8).fill(file.id)), 'invalid']) {
    assert.ok((await command({ type: 'prompt', message: '', attachmentIds: ids })).status >= 400);
  }
  assert.equal((await fetch(`${base}/api/uploads/not-an-id`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/api/sessions/missing/uploads?name=x`, { method: 'POST', headers, body: 'x' })).status, 404);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: Buffer.alloc(MAX_FILE_BYTES + 1) })).status, 413);
  assert.equal((await fetch(`${base}/api/sessions/${id}/uploads?name=..`, { method: 'POST', headers, body: 'x' })).status, 400);
  const empty = await fetch(`${base}/api/sessions/${id}/uploads?name=empty.txt`, { method: 'POST', headers, body: '' });
  assert.equal(empty.status, 201);
  assert.equal((await empty.json()).size, 0);
});

test('streaming upload limits clean partial files and interrupted streams; filenames cannot escape storage', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-upload-stream-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new UploadStore(root);
  async function* oversized() { yield Buffer.alloc(MAX_FILE_BYTES); yield Buffer.alloc(1); }
  await assert.rejects(store.save('session', 'large.zip', '', oversized()), /20 MB/);
  assert.deepEqual(await readdir(root), []);
  async function* interrupted() { yield Buffer.from('partial'); throw new Error('Disconnected'); }
  await assert.rejects(store.save('session', 'partial.txt', '', interrupted()), /Disconnected/);
  assert.deepEqual(await readdir(root), []);
  async function* source() { yield Buffer.from('safe'); }
  const file = await store.save('session', '../../outside.txt', 'text/html\r\nX-Test: yes', source());
  assert.equal(file.name, 'outside.txt');
  assert.ok(file.path.startsWith(root + path.sep));
  assert.equal(file.mimeType, 'application/octet-stream');
  assert.deepEqual(splitAttachedFiles('ordinary text [pi-web-attachments v1]'), { text: 'ordinary text [pi-web-attachments v1]', files: [] });
});
