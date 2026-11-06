import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as immediate } from 'node:timers/promises';
import { SessionRegistry } from '../server/session-registry.js';
import { WorkspaceStore } from '../server/workspaces.js';
import { MockPi } from './helpers/mock-pi.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
class WarmPi extends MockPi {
  running = false;
  starts = 0;
  failStart = false;
  ready = gate();
  private starting?: Promise<void>;
  override get usable() { return this.running && this.closedCount === 0; }
  override start(): Promise<void> {
    return this.starting ??= (async () => {
      this.starts++;
      this.running = true;
      await this.ready.promise;
      if (this.failStart) throw new Error('Fixture prewarm failed');
      await super.start();
    })();
  }
}
async function fixture(t: { after(fn: () => Promise<void>): void }, limit = 2, onRestart?: () => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-prewarm-test-'));
  const cwd = path.join(root, 'project');
  await mkdir(cwd);
  const processes: WarmPi[] = [];
  const registry = new SessionRegistry({ dataDir: path.join(root, 'data'), defaultCwd: cwd,
    listNative: async () => [], prewarmIdle: false, prewarmLimit: limit, prewarmTtlMs: 1000, onRestart,
    processFactory: options => { const rpc = new WarmPi(options); processes.push(rpc); return rpc; },
  });
  t.after(async () => {
    for (const rpc of processes) rpc.ready.resolve();
    await registry.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { registry, root, cwd, processes };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 2000; i++) { if (predicate()) return; await immediate(); }
  assert.fail('Prewarm condition did not settle');
}

test('simultaneous prewarm requests retain one process while output preparation is pending', async t => {
  const { registry, cwd, processes } = await fixture(t);
  const preparation = gate();
  const original = WorkspaceStore.prototype.prepareOutput;
  t.mock.method(WorkspaceStore.prototype, 'prepareOutput', async function (this: WorkspaceStore, id: string) {
    await preparation.promise;
    return original.call(this, id);
  });
  t.after(async () => { preparation.resolve(); });
  await Promise.all([registry.prewarm(cwd), registry.prewarm(cwd), registry.prewarm(cwd)]);
  assert.equal(processes.length, 1);
  assert.equal(processes[0].starts, 0);
  preparation.resolve();
  await until(() => processes[0].starts === 1);
  processes[0].ready.resolve();
  await registry.create({ cwd });
  assert.equal(processes.length, 1);
});

test('creation adopts a prewarm before its output preparation has spawned the child', async t => {
  const { registry, cwd, processes } = await fixture(t);
  const preparation = gate();
  const original = WorkspaceStore.prototype.prepareOutput;
  let calls = 0;
  t.mock.method(WorkspaceStore.prototype, 'prepareOutput', async function (this: WorkspaceStore, id: string) {
    if (++calls === 1) await preparation.promise;
    return original.call(this, id);
  });
  t.after(async () => { preparation.resolve(); });
  await registry.prewarm(cwd);
  let settled = false;
  const creating = registry.create({ cwd }).finally(() => { settled = true; });
  await until(() => calls === 2);
  await immediate();
  assert.equal(processes.length, 1);
  assert.equal(processes[0].starts, 0);
  assert.equal(settled, false);
  preparation.resolve();
  processes[0].ready.resolve();
  const { id } = await creating;
  assert.equal(processes.length, 1);
  assert.equal(processes[0].starts, 1);
  assert.equal((await registry.detail(id)).session.outputCwd, processes[0].receivedOptions.env?.PI_WEB_OUTPUT_DIR);
});

test('visible-page keepalive renews idle TTL; without requests the process and empty output expire', async t => {
  const { registry, cwd, processes } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await registry.prewarm(cwd);
  await until(() => processes[0].starts === 1);
  processes[0].ready.resolve();
  await immediate();
  const output = String(processes[0].receivedOptions.env?.PI_WEB_OUTPUT_DIR);
  t.mock.timers.tick(700);
  await registry.prewarm(cwd);
  t.mock.timers.tick(700);
  assert.equal(processes.length, 1);
  assert.equal(processes[0].closedCount, 0);
  await stat(output);
  t.mock.timers.tick(301);
  assert.equal(processes[0].closedCount, 1);
  // Disposal removes only the unclaimed output, asynchronously.
  for (let i = 0; i < 2000; i++) {
    if (!(await readdir(path.dirname(output))).includes(path.basename(output))) break;
    await immediate();
  }
  await assert.rejects(stat(output), { code: 'ENOENT' });
  assert.deepEqual(await registry.list(), []);
});

test('claim cancels the expiry timer and cleanup cannot dispose a claimed session', async t => {
  const { registry, cwd, processes } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await registry.prewarm(cwd);
  processes[0].ready.resolve();
  const { id } = await registry.create({ cwd, name: 'Warm session' });
  assert.equal(processes.length, 1);
  t.mock.timers.tick(2000);
  assert.equal(processes[0].closedCount, 0);
  const detail = await registry.detail(id);
  assert.equal(detail.session.name, 'Warm session');
  assert.equal(detail.snapshot.state.native.thinkingLevel, 'high');
  await stat(detail.session.outputCwd!);
  assert.deepEqual(await registry.releasePrewarm(cwd), { released: false });
});

test('dead and failed prewarms are replaced, never adopted', async t => {
  const { registry, cwd, processes } = await fixture(t);
  await registry.prewarm(cwd);
  await until(() => processes[0].starts === 1);
  processes[0].failStart = true;
  processes[0].ready.resolve();
  // Let the rejected readiness promise reach the registry catch handler.
  await immediate();
  assert.equal(processes[0].calls.length, 0);
  await registry.prewarm(cwd);
  assert.equal(processes.length, 2);
  assert.equal(processes[0].closedCount, 1);
  await processes[1].close();
  await registry.prewarm(cwd);
  assert.equal(processes.length, 3);
  processes[2].ready.resolve();
  await registry.create({ cwd });
  assert.equal(processes.length, 3);
});

test('trustProject preserves launch semantics and never adopts a normal prewarm', async t => {
  const { registry, cwd, processes } = await fixture(t);
  await registry.prewarm(cwd);
  processes[0].ready.resolve();
  const creating = registry.create({ cwd, trustProject: true });
  await until(() => processes.length === 2);
  assert.equal(processes[1].receivedOptions.approve, true);
  processes[1].ready.resolve();
  await creating;
  const another = await registry.create({ cwd });
  assert.equal(processes.length, 2);
  assert.equal((await registry.detail(another.id)).session.outputCwd, processes[0].receivedOptions.env?.PI_WEB_OUTPUT_DIR);
});

test('pool stays bounded across projects and explicit release only affects that project', async t => {
  const { registry, root, cwd, processes } = await fixture(t);
  const b = path.join(root, 'b'); const c = path.join(root, 'c');
  await mkdir(b); await mkdir(c);
  await registry.prewarm(cwd); await registry.prewarm(b); await registry.prewarm(c);
  assert.equal(processes.length, 3);
  assert.equal(processes[0].closedCount, 1);
  assert.equal(processes[1].closedCount, 0);
  assert.equal(processes[2].closedCount, 0);
  assert.deepEqual(await registry.releasePrewarm(b), { released: true });
  assert.equal(processes[1].closedCount, 1);
  assert.equal(processes[2].closedCount, 0);
});

test('pending restart refuses new prewarms even when visible pages send keepalives', async t => {
  const { registry, cwd, processes } = await fixture(t, 2, async () => {});
  assert.equal(registry.requestRestart().state, 'pending');
  assert.deepEqual(await registry.prewarm(cwd), { prewarming: false });
  assert.equal(processes.length, 0);
});

test('disabled prewarm and a shut-down registry cannot launch speculative processes', async t => {
  const disabled = await fixture(t, 0);
  assert.deepEqual(await disabled.registry.prewarm(disabled.cwd), { prewarming: false });
  assert.equal(disabled.processes.length, 0);
  const enabled = await fixture(t);
  await enabled.registry.shutdown();
  assert.deepEqual(await enabled.registry.prewarm(enabled.cwd), { prewarming: false });
  assert.equal(enabled.processes.length, 0);
});
