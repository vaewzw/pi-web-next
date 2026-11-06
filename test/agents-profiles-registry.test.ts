import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';
import type { AgentsDocumentScope, AgentsProfiles } from '../shared/web-protocol.js';
import { createWebServer } from '../server/http.js';
import { HttpError, SessionRegistry, type RegistryOptions } from '../server/session-registry.js';
import { WorkspaceStore } from '../server/workspaces.js';
import { MockPi } from './helpers/mock-pi.js';

class ProfileContextPi extends MockPi {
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-profile-registry-'));
  const project = path.join(root, 'project');
  const agentDir = path.join(root, 'agent');
  const dataDir = path.join(root, 'data');
  await mkdir(project); await mkdir(dataDir);
  const processes: ProfileContextPi[] = [];
  const registries: SessionRegistry[] = [];
  const servers: Server[] = [];
  const releases: (() => void)[] = [];
  const registry = (options: RegistryOptions = {}) => {
    const instance = new SessionRegistry({
      dataDir, defaultCwd: project, agentDir, listNative: async () => [],
      prewarmIdle: false, prewarmLimit: 4, idleTimeoutMs: 0,
      processFactory: options => { const rpc = new ProfileContextPi(options); processes.push(rpc); return rpc; },
      ...options,
    });
    registries.push(instance); return instance;
  };
  const http = async (instance: SessionRegistry, token?: string) => {
    const server = createWebServer(instance, { token }); servers.push(server);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  t.after(async () => {
    for (const release of releases) release();
    for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    for (const instance of registries) await instance.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, project, agentDir, dataDir, processes, releases, registry, http };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'Profile operation did not settle'); await delay(10); }
}

async function change(registry: SessionRegistry, scope: AgentsDocumentScope, body: Record<string, unknown>, sessionId?: string): Promise<AgentsProfiles> {
  const current = await registry.listAgentsProfiles(scope, sessionId);
  return registry.mutateAgentsProfiles(scope, sessionId, { ...body, revision: current.revision });
}

test('profiles HTTP API enforces auth, origin, fixed scope and optimistic versions, and interoperates with the file editor', async t => {
  const f = await fixture(t);
  const registry = f.registry();
  const origin = await f.http(registry, 'profile-test-token');
  const endpoint = `${origin}/api/agents-profiles?scope=global`;
  const headers = { Authorization: 'Bearer profile-test-token', 'Content-Type': 'application/json' };
  const post = (body: unknown, url = endpoint, extra: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await post({}, endpoint, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await post({}, endpoint, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  for (const query of ['', 'scope=bad', 'scope=global&path=/tmp/elsewhere', 'scope=project&cwd=/tmp', 'scope=global&scope=project', 'scope=project&sessionId=', 'scope=project&sessionId=..%2Foutside', 'scope=project&sessionId=a&sessionId=b']) {
    const url = `${origin}/api/agents-profiles?${query}`;
    assert.equal((await fetch(url, { headers })).status, 400, query);
    assert.equal((await post({}, url)).status, 400, query);
  }
  assert.equal((await fetch(`${endpoint}&sessionId=missing`, { headers })).status, 404);
  assert.equal((await fetch(endpoint, { method: 'PUT', headers, body: '{}' })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: '{broken' })).status, 400);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { Authorization: headers.Authorization }, body: '{}' })).status, 415);
  const emptyResponse = await fetch(endpoint, { headers });
  assert.equal(emptyResponse.status, 200);
  const empty = await emptyResponse.json() as AgentsProfiles;
  assert.equal(empty.activeId, null); assert.deepEqual(empty.profiles, []);
  await assert.rejects(stat(f.agentDir), { code: 'ENOENT' });
  for (const body of [[], null, {}, { action: 'activate', revision: empty.revision, id: null, path: '/tmp/other' }]) {
    assert.equal((await post(body)).status, 400);
  }
  const response = await post({ action: 'create', revision: empty.revision, name: '中文方案', content: '规则甲\n', activate: true });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const created = await response.json() as AgentsProfiles;
  assert.equal(created.path, path.join(f.agentDir, 'AGENTS.md'));
  assert.equal(created.profiles.find(profile => profile.id === created.activeId)?.content, '规则甲\n');
  assert.equal(await readFile(created.path, 'utf8'), '规则甲\n');
  assert.equal((await post({ action: 'activate', revision: empty.revision, id: null })).status, 409);
  const file = await registry.agentsDocument('global');
  await registry.saveAgentsDocument('global', undefined, { revision: file.revision, content: '旧接口写入的规则\n' });
  assert.equal((await post({ action: 'activate', revision: created.revision, id: null })).status, 409);
  const imported = await (await fetch(endpoint, { headers })).json() as AgentsProfiles;
  assert.ok(imported.profiles.some(profile => profile.content === '规则甲\n'));
  assert.equal(imported.profiles.find(profile => profile.id === imported.activeId)?.content, '旧接口写入的规则\n');
  assert.equal(f.processes.length, 0);
});

test('profile scopes target the default project, global directory and a legacy session copy without starting Pi', async t => {
  const f = await fixture(t);
  const copy = path.join(f.dataDir, 'workspaces', 'legacy', 'workspace');
  await mkdir(copy, { recursive: true });
  await writeFile(path.join(f.dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'legacy', cwd: copy, projectCwd: f.project, workspaceId: 'legacy', name: 'Existing copy',
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), messageCount: 0,
  }] }));
  const registry = f.registry();
  const global = await change(registry, 'global', { action: 'create', name: '全局', content: 'global', activate: true });
  const defaultProject = await change(registry, 'project', { action: 'create', name: '默认', content: 'default', activate: true });
  const copiedProject = await change(registry, 'project', { action: 'create', name: '副本', content: 'copy', activate: true }, 'legacy');
  assert.equal(global.path, path.join(f.agentDir, 'AGENTS.md'));
  assert.equal(defaultProject.path, path.join(f.project, 'AGENTS.md'));
  assert.equal(copiedProject.path, path.join(copy, 'AGENTS.md'));
  assert.equal((await registry.listAgentsProfiles('global', 'legacy')).activeId, global.activeId);
  await change(registry, 'project', { action: 'activate', id: null }, 'legacy');
  await assert.rejects(stat(copiedProject.path), { code: 'ENOENT' });
  assert.equal(await readFile(defaultProject.path, 'utf8'), 'default');
  assert.equal(await readFile(global.path, 'utf8'), 'global');
  assert.equal(f.processes.length, 0);
});

test('saving inactive profiles preserves prewarms; switching and disabling invalidate inherited prewarms while live contexts remain stable', async t => {
  const f = await fixture(t); const registry = f.registry();
  const nested = path.join(f.project, 'nested'); const other = path.join(f.root, 'other');
  await mkdir(nested); await mkdir(other);
  const first = await change(registry, 'project', { action: 'create', name: 'A', content: 'active A', activate: true });
  const second = await change(registry, 'project', { action: 'create', name: 'B', content: 'inactive B' });
  const secondId = second.profiles.find(profile => profile.name === 'B')!.id;
  const active = await registry.create({ cwd: f.project });
  await registry.command(active.id, { type: 'prompt', message: 'mock work' });
  const running = f.processes[0];
  await registry.prewarm(f.project); await registry.prewarm(nested); await registry.prewarm(other);
  await until(() => f.processes.length === 4 && f.processes.every(process => process.starts === 1));
  const revision = (await registry.agentsDocument('project')).revision;
  await change(registry, 'project', { action: 'update', id: secondId, name: 'B renamed', content: 'active B next' });
  assert.equal((await registry.agentsDocument('project')).revision, revision);
  assert.deepEqual(f.processes.map(process => process.closedCount), [0, 0, 0, 0]);
  await change(registry, 'project', { action: 'activate', id: secondId });
  assert.deepEqual(f.processes.map(process => process.closedCount), [0, 1, 1, 0]);
  assert.equal(running.contexts.find(file => file.path === first.path)?.content, 'active A');
  assert.equal((await registry.detail(active.id)).snapshot.state.busy, true);
  await registry.create({ cwd: f.project });
  assert.equal(f.processes.at(-1)!.contexts.find(file => file.path === first.path)?.content, 'active B next');
  await registry.prewarm(f.project);
  const spare = f.processes.at(-1)!;
  await until(() => spare.starts === 1);
  const disabled = await change(registry, 'project', { action: 'activate', id: null });
  assert.equal(disabled.activeId, null); assert.equal(disabled.profiles.length, 2);
  assert.equal(spare.closedCount, 1); assert.equal(running.closedCount, 0);
  await registry.create({ cwd: f.project });
  assert.equal(f.processes.at(-1)!.contexts.some(file => file.path === first.path), false);
  await registry.command(active.id, { type: 'abort' }); await registry.close(active.id); await registry.detail(active.id);
  assert.equal(f.processes.at(-1)!.contexts.some(file => file.path === first.path), false);
  await change(registry, 'global', { action: 'create', name: '全局', content: 'global rules', activate: true });
  assert.equal(f.processes[3].closedCount, 1, 'Global activation must invalidate unrelated project prewarms');
});

test('profile changes wait before session startup and safe restart and refuse mutations after sealing', async t => {
  const f = await fixture(t); let restarted = false;
  const registry = f.registry({ onRestart: async () => { restarted = true; } });
  const initial = await change(registry, 'project', { action: 'create', name: '方案', content: 'loaded after activation' });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); f.releases.push(release);
  const internal = registry as unknown as { agentsDocumentLocation(scope: unknown, sessionId?: unknown): Promise<unknown> };
  const original = internal.agentsDocumentLocation.bind(registry); let entered = false;
  t.mock.method(internal, 'agentsDocumentLocation', async (scope: unknown, sessionId?: unknown) => { entered = true; await gate; return original(scope, sessionId); });
  const activation = registry.mutateAgentsProfiles('project', undefined, { action: 'activate', revision: initial.revision, id: initial.profiles[0].id });
  await until(() => entered);
  assert.deepEqual(await registry.prewarm(f.project), { prewarming: false });
  const creating = registry.create({ cwd: f.project }); registry.requestRestart();
  await delay(1500); assert.equal(restarted, false); assert.equal(f.processes.length, 0);
  release(); await activation; await creating;
  assert.equal(f.processes[0].contexts.find(file => file.path === initial.path)?.content, 'loaded after activation');
  await until(() => restarted);
  await assert.rejects(registry.mutateAgentsProfiles('project', undefined, { action: 'activate', revision: initial.revision, id: null }), error => error instanceof HttpError && error.status === 503);
});

test('activating during workspace preparation discards a claimed process before it reads stale context', async t => {
  const f = await fixture(t); const registry = f.registry();
  const initial = await change(registry, 'project', { action: 'create', name: 'new', content: 'activated during creation' });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); f.releases.push(release);
  const original = WorkspaceStore.prototype.prepareOutput; let entered = 0;
  t.mock.method(WorkspaceStore.prototype, 'prepareOutput', async function (this: WorkspaceStore, id: string) {
    entered++; await gate; return original.call(this, id);
  });
  await registry.prewarm(f.project);
  const creating = registry.create({ cwd: f.project });
  await until(() => entered === 2);
  assert.equal(f.processes[0].starts, 0);
  await registry.mutateAgentsProfiles('project', undefined, { action: 'activate', revision: initial.revision, id: initial.profiles[0].id });
  release(); await creating;
  assert.equal(f.processes[0].closedCount, 1); assert.equal(f.processes[0].starts, 0);
  assert.equal(f.processes[1].contexts.find(file => file.path === initial.path)?.content, 'activated during creation');
});
