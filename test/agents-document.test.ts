import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { loadProjectContextFiles, type SessionInfo } from '@earendil-works/pi-coding-agent';
import { AGENTS_DOCUMENT_MAX_BYTES } from '../server/agents-document.js';
import { createWebServer } from '../server/http.js';
import { HttpError, SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { WorkspaceStore } from '../server/workspaces.js';
import { MockPi } from './helpers/mock-pi.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

class ContextPi extends MockPi {
  starts = 0;
  contexts: { path: string; content: string }[] = [];
  override get usable() { return this.starts > 0 && this.closedCount === 0; }
  override async start(): Promise<void> {
    this.starts++;
    this.contexts = loadProjectContextFiles({ cwd: this.receivedOptions.cwd, agentDir: this.receivedOptions.agentDir! });
    await super.start();
  }
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-agents-document-'));
  const project = path.join(root, 'project');
  const agentDir = path.join(root, 'agent');
  const dataDir = path.join(root, 'data');
  await mkdir(project);
  const processes: ContextPi[] = [];
  const registries: SessionRegistry[] = [];
  const servers: Server[] = [];
  const releases: (() => void)[] = [];
  const registry = (options: RegistryOptions = {}) => {
    const instance = new SessionRegistry({
      dataDir, defaultCwd: project, agentDir, listNative: async () => [],
      prewarmIdle: false, prewarmLimit: 4, idleTimeoutMs: 0,
      processFactory: options => { const rpc = new ContextPi(options); processes.push(rpc); return rpc; },
      ...options,
    });
    registries.push(instance);
    return instance;
  };
  const http = async (instance: SessionRegistry, token?: string) => {
    const server = createWebServer(instance, { token });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  t.after(async () => {
    for (const release of releases) release();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    for (const instance of registries) await instance.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, project, agentDir, dataDir, processes, releases, registry, http };
}

const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected;
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) { if (predicate()) return; await immediate(); }
  assert.fail('AGENTS.md condition did not settle');
}

test('global and default-project instructions persist real UTF-8, preserve empty files, and never start Pi', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const absent = await registry.agentsDocument('global');
  assert.deepEqual(absent, { scope: 'global', path: path.join(f.agentDir, 'AGENTS.md'), content: '', exists: false, revision: null });
  await assert.rejects(stat(f.agentDir), { code: 'ENOENT' });
  const text = '\uFEFF# 团队规范 🚀\r\n\r\n使用中文回复，保留换行。\r\n';
  const global = await registry.saveAgentsDocument('global', undefined, { content: text, revision: null });
  assert.equal(global.exists, true);
  assert.match(global.revision!, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readFile(global.path), Buffer.from(text));
  assert.equal((await registry.agentsDocument('global')).content, text);
  const project = await registry.saveAgentsDocument('project', undefined, { content: '项目要求\n', revision: null });
  assert.equal(project.path, path.join(f.project, 'AGENTS.md'));
  const native = loadProjectContextFiles({ cwd: f.project, agentDir: f.agentDir });
  assert.equal(native.find(item => item.path === global.path)?.content, text.slice(1));
  assert.equal(native.find(item => item.path === project.path)?.content, '项目要求\n');
  const cleared = await registry.saveAgentsDocument('global', undefined, { content: '', revision: global.revision });
  assert.equal(cleared.exists, true);
  assert.notEqual(cleared.revision, null);
  assert.equal(await readFile(global.path, 'utf8'), '');
  assert.equal(await readFile(project.path, 'utf8'), '项目要求\n');
  assert.equal(f.processes.length, 0);
});

test('project scope uses legacy runtime copies and native session metadata without opening a session', async t => {
  const f = await fixture(t);
  const copy = path.join(f.dataDir, 'workspaces', 'old-copy', 'workspace');
  const nativeCwd = path.join(f.root, 'native-project');
  await mkdir(copy, { recursive: true });
  await mkdir(nativeCwd);
  await writeFile(path.join(f.project, 'AGENTS.md'), 'source remains unchanged');
  await writeFile(path.join(f.dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'old-copy', name: 'Existing copy', cwd: copy, projectCwd: f.project, workspaceId: 'old-copy',
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), messageCount: 0,
  }] }));
  const native: SessionInfo = {
    id: 'native-existing', cwd: nativeCwd, path: path.join(f.root, 'native.jsonl'),
    created: new Date(0), modified: new Date(0), messageCount: 0, firstMessage: '', allMessagesText: '',
  };
  const registry = f.registry({ listNative: async () => [native] });
  const document = await registry.agentsDocument('project', 'old-copy');
  assert.equal(document.path, path.join(copy, 'AGENTS.md'));
  await registry.saveAgentsDocument('project', 'old-copy', { content: 'copy instructions', revision: null });
  assert.equal(await readFile(path.join(copy, 'AGENTS.md'), 'utf8'), 'copy instructions');
  assert.equal(await readFile(path.join(f.project, 'AGENTS.md'), 'utf8'), 'source remains unchanged');
  assert.equal((await registry.agentsDocument('project', native.id)).path, path.join(nativeCwd, 'AGENTS.md'));
  await registry.saveAgentsDocument('project', native.id, { content: 'native instructions', revision: null });
  assert.equal(await readFile(path.join(nativeCwd, 'AGENTS.md'), 'utf8'), 'native instructions');
  assert.equal(f.processes.length, 0);
  await rm(copy, { recursive: true });
  await assert.rejects(registry.agentsDocument('project', 'old-copy'), status(400));
  assert.equal(await readFile(path.join(f.project, 'AGENTS.md'), 'utf8'), 'source remains unchanged');
});

test('global directory follows child environment while an explicit registry agentDir wins', async t => {
  const f = await fixture(t);
  const environmentDir = path.join(f.root, 'environment-agent');
  const inherited = f.registry({ agentDir: undefined, env: { PI_CODING_AGENT_DIR: environmentDir } });
  assert.equal((await inherited.agentsDocument('global')).path, path.join(environmentDir, 'AGENTS.md'));
  const explicit = f.registry({ env: { PI_CODING_AGENT_DIR: environmentDir } });
  assert.equal((await explicit.agentsDocument('global')).path, path.join(f.agentDir, 'AGENTS.md'));
  const relative = f.registry({ agentDir: undefined, env: { PI_CODING_AGENT_DIR: '.native-agent' } });
  assert.equal((await relative.agentsDocument('global')).path, path.join(f.project, '.native-agent', 'AGENTS.md'));
  const customHome = f.registry({ agentDir: undefined, env: { HOME: f.root, PI_CODING_AGENT_DIR: '~/custom-agent' } });
  assert.equal((await customHome.agentsDocument('global')).path, path.join(f.root, 'custom-agent', 'AGENTS.md'));
  const urlDirectory = path.join(f.root, 'url agent');
  const fileUrl = f.registry({ agentDir: undefined, env: { PI_CODING_AGENT_DIR: pathToFileURL(urlDirectory).href } });
  const fromUrl = await fileUrl.saveAgentsDocument('global', undefined, { content: 'file URL rules', revision: null });
  assert.equal(fromUrl.path, path.join(urlDirectory, 'AGENTS.md'));
  assert.equal(await readFile(fromUrl.path, 'utf8'), 'file URL rules');
  const clearedOverride = f.registry({ agentDir: '', env: { HOME: f.root, PI_CODING_AGENT_DIR: environmentDir } });
  assert.equal((await clearedOverride.agentsDocument('global')).path, path.join(f.root, '.pi', 'agent', 'AGENTS.md'));
});

test('native filename precedence is explained before creating or editing canonical AGENTS.md', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  await writeFile(path.join(f.project, 'CLAUDE.md'), 'legacy instructions');
  const absent = await registry.agentsDocument('project');
  assert.match(absent.warning!, /CLAUDE\.md/);
  assert.equal(loadProjectContextFiles({ cwd: f.project, agentDir: f.agentDir }).find(item => path.dirname(item.path) === f.project)?.path, path.join(f.project, 'CLAUDE.md'));
  const saved = await registry.saveAgentsDocument('project', undefined, { content: 'canonical instructions', revision: null });
  assert.equal(saved.warning, undefined);
  assert.equal(loadProjectContextFiles({ cwd: f.project, agentDir: f.agentDir }).find(item => path.dirname(item.path) === f.project)?.path, saved.path);
  await writeFile(path.join(f.project, 'AGENTS.override.md'), '');
  assert.match((await registry.agentsDocument('project')).warning!, /AGENTS\.override\.md.*忽略/);
  const override = loadProjectContextFiles({ cwd: f.project, agentDir: f.agentDir }).find(item => path.dirname(item.path) === f.project)!;
  assert.equal(override.path, path.join(f.project, 'AGENTS.override.md'));
  assert.equal(override.content, '');
  await registry.saveAgentsDocument('project', undefined, { content: 'updated canonical', revision: saved.revision });
  assert.equal(await readFile(override.path, 'utf8'), '');
});

test('stale and concurrent writes conflict; atomic replacement preserves permissions and leaves no temporary files', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const file = path.join(f.project, 'AGENTS.md');
  await writeFile(file, 'initial');
  await chmod(file, 0o640);
  const originalLink = path.join(f.project, 'original.md');
  await link(file, originalLink);
  const initial = await registry.agentsDocument('project');
  const updated = await registry.saveAgentsDocument('project', undefined, { content: 'updated', revision: initial.revision });
  assert.equal(await readFile(originalLink, 'utf8'), 'initial');
  assert.equal((await stat(file)).mode & 0o777, 0o640);
  assert.notEqual((await stat(file)).ino, (await stat(originalLink)).ino);
  await assert.rejects(registry.saveAgentsDocument('project', undefined, { content: 'stale tab', revision: initial.revision }), status(409));
  await writeFile(file, 'external edit');
  await assert.rejects(registry.saveAgentsDocument('project', undefined, { content: 'stale external', revision: updated.revision }), status(409));
  assert.equal(await readFile(file, 'utf8'), 'external edit');
  const current = await registry.agentsDocument('project');
  const concurrent = await Promise.allSettled(['tab one', 'tab two'].map(content => registry.saveAgentsDocument('project', undefined, { content, revision: current.revision })));
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = concurrent.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.ok(status(409)(rejected.reason));
  const winner = concurrent.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ content: string }>;
  assert.equal(await readFile(file, 'utf8'), winner.value.content);
  assert.ok(!(await readdir(f.project)).some(name => name.startsWith('.AGENTS.md.')));
  const global = await Promise.allSettled(['one', 'two'].map(content => registry.saveAgentsDocument('global', undefined, { content, revision: null })));
  assert.equal(global.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(status(409)((global.find(result => result.status === 'rejected') as PromiseRejectedResult).reason));
});

test('linked, nonregular, invalid UTF-8 and oversized files are rejected without corrupting their targets', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const file = path.join(f.project, 'AGENTS.md');
  const outside = path.join(f.root, 'outside.md');
  await writeFile(outside, 'must remain untouched');
  await symlink(outside, file);
  await assert.rejects(registry.agentsDocument('project'), error => status(409)(error) && /符号链接/.test((error as Error).message));
  await assert.rejects(registry.saveAgentsDocument('project', undefined, { content: 'overwrite', revision: null }), status(409));
  assert.ok((await lstat(file)).isSymbolicLink());
  assert.equal(await readFile(outside, 'utf8'), 'must remain untouched');
  await rm(file);
  await mkdir(file);
  await assert.rejects(registry.agentsDocument('project'), status(409));
  await rm(file, { recursive: true });
  await writeFile(file, Buffer.from([0xff, 0xfe]));
  await assert.rejects(registry.agentsDocument('project'), status(422));
  await assert.rejects(registry.saveAgentsDocument('project', undefined, { content: 'overwrite', revision: null }), status(422));
  assert.deepEqual(await readFile(file), Buffer.from([0xff, 0xfe]));
  await writeFile(file, Buffer.alloc(AGENTS_DOCUMENT_MAX_BYTES + 1));
  await assert.rejects(registry.agentsDocument('project'), status(413));
  await assert.rejects(registry.saveAgentsDocument('global', undefined, { content: '中'.repeat(90_000), revision: null }), status(413));
  await assert.rejects(registry.saveAgentsDocument('global', undefined, { content: '\uD800', revision: null }), status(400));
});

test('HTTP editor retains authentication/origin checks, validates its fixed scope and body, and reports conflicts', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const origin = await f.http(registry, 'agents-test-token');
  const endpoint = `${origin}/api/agents-document?scope=global`;
  const headers = { Authorization: 'Bearer agents-test-token', 'Content-Type': 'application/json' };
  const put = (body: unknown, url = endpoint, extraHeaders = headers) => fetch(url, { method: 'PUT', headers: extraHeaders, body: JSON.stringify(body) });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await put({ content: 'no', revision: null }, endpoint, { Authorization: '', 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await fetch(endpoint, { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await put({ content: 'no', revision: null }, endpoint, { ...headers, 'Sec-Fetch-Site': 'cross-site' } as typeof headers)).status, 403);
  for (const query of ['', 'scope=elsewhere', 'scope=project&path=/etc/passwd', 'scope=global&cwd=/tmp', 'scope=global&scope=project', 'scope=project&sessionId=', 'scope=project&sessionId=..%2Foutside', 'scope=project&sessionId=bad%00id', 'scope=global&sessionId=a&sessionId=b']) {
    const url = `${origin}/api/agents-document?${query}`;
    assert.equal((await fetch(url, { headers })).status, 400, query);
    assert.equal((await put({ content: 'invalid', revision: null }, url)).status, 400, query);
  }
  assert.equal((await fetch(`${endpoint}&sessionId=missing`, { headers })).status, 404);
  for (const body of [{ content: 'missing revision' }, { content: 42, revision: null }, { content: 'bad revision', revision: 'abc' }, { content: '', revision: null, path: '/tmp/other' }, [], null]) {
    assert.equal((await put(body)).status, 400);
  }
  assert.equal((await fetch(endpoint, { method: 'PUT', headers, body: '{broken' })).status, 400);
  assert.equal((await fetch(endpoint, { method: 'PUT', headers: { Authorization: headers.Authorization }, body: '{}' })).status, 415);
  assert.equal((await fetch(endpoint, { method: 'DELETE', headers })).status, 405);
  const response = await put({ content: '中文规则\n', revision: null });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const saved = await response.json();
  assert.equal(saved.path, path.join(f.agentDir, 'AGENTS.md'));
  assert.equal(await readFile(saved.path, 'utf8'), '中文规则\n');
  assert.equal((await put({ content: 'other tab', revision: null })).status, 409);
  assert.equal((await put({ content: '中'.repeat(90_000), revision: saved.revision })).status, 413);
  assert.equal(await readFile(saved.path, 'utf8'), '中文规则\n');
  assert.equal(f.processes.length, 0);
});

test('the 256 KiB content limit permits fully escaped JSON at the boundary', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const origin = await f.http(registry);
  const response = await fetch(`${origin}/api/agents-document?scope=project`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: `{"content":"${'\\u0061'.repeat(AGENTS_DOCUMENT_MAX_BYTES)}","revision":null}`,
  });
  assert.equal(response.status, 200);
  assert.equal((await readFile(path.join(f.project, 'AGENTS.md'))).length, AGENTS_DOCUMENT_MAX_BYTES);
});

test('saving invalidates inherited project prewarms and global prewarms while running sessions stay intact', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const nested = path.join(f.project, 'nested');
  const sibling = path.join(f.root, 'sibling');
  await mkdir(nested); await mkdir(sibling);
  const original = await registry.saveAgentsDocument('project', undefined, { content: 'old project rules', revision: null });
  const active = await registry.create({ cwd: f.project });
  await registry.command(active.id, { type: 'prompt', message: 'mock task' });
  const running = f.processes[0];
  await registry.prewarm(f.project); await registry.prewarm(nested); await registry.prewarm(sibling);
  await until(() => f.processes.length === 4 && f.processes.every(process => process.starts === 1));
  await registry.saveAgentsDocument('project', active.id, { content: 'new project rules', revision: original.revision });
  assert.equal(running.closedCount, 0);
  assert.equal(running.contexts.find(item => item.path === original.path)?.content, 'old project rules');
  assert.equal((await registry.detail(active.id)).snapshot.state.busy, true);
  assert.deepEqual(f.processes.slice(1).map(process => process.closedCount), [1, 1, 0]);
  const next = await registry.create({ cwd: f.project });
  const fresh = f.processes.at(-1)!;
  assert.equal(fresh.contexts.find(item => item.path === original.path)?.content, 'new project rules');
  await registry.saveAgentsDocument('global', undefined, { content: 'global rules', revision: null });
  assert.equal(f.processes[3].closedCount, 1);
  assert.equal(fresh.closedCount, 0);
  assert.equal(running.closedCount, 0);
  await registry.command(active.id, { type: 'abort' });
  await registry.close(active.id);
  await registry.detail(active.id);
  assert.equal(f.processes.at(-1)!.contexts.find(item => item.path === path.join(f.agentDir, 'AGENTS.md'))?.content, 'global rules');
  assert.equal((await registry.detail(next.id)).session.id, next.id);
});

test('editing a project that is also agentDir invalidates its global context in other project prewarms', async t => {
  const f = await fixture(t);
  const registry = f.registry({ agentDir: f.project });
  const other = path.join(f.root, 'other');
  await mkdir(other);
  const initial = await registry.saveAgentsDocument('project', undefined, { content: 'old global rules', revision: null });
  await registry.prewarm(other);
  await until(() => f.processes[0].starts === 1);
  assert.equal(f.processes[0].contexts.find(item => item.path === initial.path)?.content, 'old global rules');
  await registry.saveAgentsDocument('project', undefined, { content: 'new global rules', revision: initial.revision });
  assert.equal(f.processes[0].closedCount, 1);
  await registry.create({ cwd: other });
  assert.equal(f.processes[1].contexts.find(item => item.path === initial.path)?.content, 'new global rules');
});

test('a prewarm claimed during output preparation is discarded before the new session reads its context', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const preparation = gate();
  f.releases.push(preparation.resolve);
  const original = WorkspaceStore.prototype.prepareOutput;
  let calls = 0;
  t.mock.method(WorkspaceStore.prototype, 'prepareOutput', async function (this: WorkspaceStore, id: string) {
    calls++;
    await preparation.promise;
    return original.call(this, id);
  });
  await registry.prewarm(f.project);
  const creating = registry.create({ cwd: f.project });
  await until(() => calls === 2);
  assert.equal(f.processes[0].starts, 0);
  await registry.saveAgentsDocument('project', undefined, { content: 'rules saved while creating', revision: null });
  preparation.resolve();
  const created = await creating;
  assert.equal(f.processes[0].closedCount, 1);
  assert.equal(f.processes[0].starts, 0);
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[1].contexts.find(item => item.path === path.join(f.project, 'AGENTS.md'))?.content, 'rules saved while creating');
  await stat((await registry.detail(created.id)).session.outputCwd!);
});

test('pending saves delay new process startup and restart; sealed restart refuses editor mutations', async t => {
  const f = await fixture(t);
  let restarted = false;
  const registry = f.registry({ onRestart: async () => { restarted = true; } });
  const saving = gate();
  f.releases.push(saving.resolve);
  const internal = registry as unknown as { agentsDocumentLocation(scope: unknown, sessionId?: unknown): Promise<unknown> };
  const original = internal.agentsDocumentLocation.bind(registry);
  let entered = false;
  t.mock.method(internal, 'agentsDocumentLocation', async (scope: unknown, sessionId?: unknown) => {
    entered = true;
    await saving.promise;
    return original(scope, sessionId);
  });
  const save = registry.saveAgentsDocument('project', undefined, { content: 'saved before startup', revision: null });
  await until(() => entered);
  assert.deepEqual(await registry.prewarm(f.project), { prewarming: false });
  const creating = registry.create({ cwd: f.project });
  registry.requestRestart();
  await delay(1500);
  assert.equal(restarted, false);
  assert.equal(f.processes.length, 0);
  saving.resolve();
  const saved = await save;
  await creating;
  assert.equal(f.processes[0].contexts.find(item => item.path === saved.path)?.content, saved.content);
  for (let i = 0; i < 50 && !restarted; i++) await delay(50);
  assert.equal(restarted, true);
  await assert.rejects(registry.saveAgentsDocument('project', undefined, { content: 'too late', revision: saved.revision }), status(503));
  assert.equal(await readFile(saved.path, 'utf8'), saved.content);
});
