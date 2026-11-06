import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkspaceStore } from '../server/workspaces.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new WorkspaceStore(path.join(root, 'data', 'workspaces')) };
}

test('new sessions allocate independent empty outputs without traversing or copying project files', async t => {
  const { root, store } = await fixture(t);
  const project = path.join(root, 'project');
  await mkdir(project);
  const large = await open(path.join(project, 'huge.bin'), 'w');
  await large.truncate(2 ** 34);
  await large.close();
  await symlink('.', path.join(project, 'cycle'));
  const [a, b] = await Promise.all([store.prepareOutput('a'), store.prepareOutput('b')]);
  assert.notEqual(a, b);
  assert.deepEqual(await readdir(a), []);
  assert.deepEqual(await readdir(b), []);
  await writeFile(path.join(a, 'index.html'), 'A');
  await writeFile(path.join(b, 'index.html'), 'B');
  assert.equal(await readFile(path.join(a, 'index.html'), 'utf8'), 'A');
  assert.equal(await readFile(path.join(b, 'index.html'), 'utf8'), 'B');
  assert.notEqual((await lstat(path.join(a, 'index.html'))).ino, (await lstat(path.join(b, 'index.html'))).ino);
  assert.equal(await store.prepareOutput('a'), a);
  assert.equal((await lstat(path.join(project, 'huge.bin'))).size, 2 ** 34);
  await assert.rejects(lstat(store.directory), { code: 'ENOENT' });
});

test('output directories reject traversal and symbolic links', async t => {
  const { root, store } = await fixture(t);
  await assert.rejects(store.prepareOutput('../outside'), /Invalid/);
  await store.prepareOutput('a');
  await symlink(root, path.join(root, 'data', 'outputs', 'linked'));
  await assert.rejects(store.prepareOutput('linked'), /ownership/);
  await rm(path.join(root, 'data', 'outputs'), { recursive: true });
  await symlink(root, path.join(root, 'data', 'outputs'));
  await assert.rejects(store.prepareOutput('a'), /ownership/);
});

test('legacy v1 copies retain modifications and validate ownership without recopying', async t => {
  const { root, store } = await fixture(t);
  const source = path.join(root, 'project');
  const directory = path.join(store.directory, 'legacy', 'workspace');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'index.html'), 'existing session changes');
  const marker = path.join(store.directory, 'legacy', 'manifest.json');
  await writeFile(marker, JSON.stringify({ version: 1, sessionId: 'legacy', source, excluded: ['node_modules'] }));
  assert.deepEqual(await store.lookup('legacy', source), { directory, source, excluded: ['node_modules'] });
  assert.equal(await readFile(path.join(directory, 'index.html'), 'utf8'), 'existing session changes');
  await assert.rejects(store.lookup('legacy', root), /different project/);
  await assert.rejects(store.lookup('../legacy'), /Invalid/);
  await writeFile(marker, JSON.stringify({ version: 1, sessionId: 'different', source, excluded: [] }));
  await assert.rejects(store.lookup('legacy'), /ownership/);
});

test('missing legacy copies remain missing and partial copies raise errors', async t => {
  const { store } = await fixture(t);
  assert.equal(await store.lookup('missing'), undefined);
  await mkdir(path.join(store.directory, 'partial'), { recursive: true });
  await assert.rejects(store.lookup('partial'), /incomplete/);
  assert.equal(await store.lookup('missing'), undefined);
});
