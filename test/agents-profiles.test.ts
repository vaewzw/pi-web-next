import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentsProfileStore, AGENTS_PROFILE_MAX_NAME_LENGTH, AGENTS_PROFILES_MAX_BYTES, AGENTS_PROFILES_MAX_COUNT } from '../server/agents-profiles.js';
import { AGENTS_DOCUMENT_MAX_BYTES, deleteAgentsDocument, readAgentsDocument, writeAgentsDocument } from '../server/agents-document.js';
import { HttpError } from '../server/errors.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-agents-profiles-'));
  const project = path.join(root, 'project');
  const storage = path.join(root, 'data', 'agents-profiles');
  await mkdir(project);
  const store = new AgentsProfileStore(storage);
  t.after(() => rm(root, { recursive: true, force: true }));
  const libraryFile = async () => path.join(storage, (await readdir(storage)).find(name => name.endsWith('.json'))!);
  return { root, project, storage, store, libraryFile, file: path.join(project, 'AGENTS.md') };
}

const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected;
const absent = (file: string) => assert.rejects(stat(file), { code: 'ENOENT' });

test('reading absent profiles has no side effects and creating an inactive profile does not create AGENTS.md', async t => {
  const f = await fixture(t);
  const agentDir = path.join(f.root, 'missing-agent');
  const initial = await f.store.read('global', agentDir);
  assert.deepEqual(initial.profiles, []);
  assert.equal(initial.activeId, null);
  assert.equal(initial.path, path.join(agentDir, 'AGENTS.md'));
  assert.match(initial.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.store.read('global', agentDir), initial);
  await absent(agentDir);
  await absent(f.storage);
  let commits = 0;
  const created = await f.store.mutate('global', agentDir, {
    action: 'create', revision: initial.revision, name: '  开发规范  ', content: '\uFEFF# 中文 🚀\r\n保留换行。\r\n',
  }, () => { commits++; });
  assert.equal(created.profiles.length, 1);
  assert.equal(created.profiles[0].name, '开发规范');
  assert.equal(created.profiles[0].content, '\uFEFF# 中文 🚀\r\n保留换行。\r\n');
  assert.equal(created.activeId, null);
  assert.notEqual(created.revision, initial.revision);
  assert.equal(commits, 0);
  await absent(agentDir);
  assert.deepEqual(await new AgentsProfileStore(f.storage).read('global', agentDir), created);
  assert.equal((await stat(await f.libraryFile())).mode & 0o777, 0o600);
});

test('named profiles switch, disable, and re-enable without losing alternatives', async t => {
  const f = await fixture(t);
  const commits: string[] = [];
  const committed = (file: string) => commits.push(file);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '开发', content: '开发规则', activate: true }, committed);
  const development = state.profiles[0].id;
  assert.equal(state.activeId, development);
  assert.equal(await readFile(f.file, 'utf8'), '开发规则');
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '审查', content: '审查规则' }, committed);
  const review = state.profiles[1].id;
  assert.equal(state.activeId, development);
  assert.equal(commits.length, 1);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: review }, committed);
  assert.equal(await readFile(f.file, 'utf8'), '审查规则');
  assert.equal(state.activeId, review);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null }, committed);
  assert.equal(state.activeId, null);
  assert.equal(state.profiles.length, 2);
  await absent(f.file);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: development }, committed);
  assert.equal(state.activeId, development);
  assert.equal(await readFile(f.file, 'utf8'), '开发规则');
  assert.deepEqual(commits, Array(4).fill(f.file));
  assert.deepEqual(await new AgentsProfileStore(f.storage).read('project', f.project), state);
  assert.deepEqual((await readdir(f.storage)).filter(name => name.endsWith('.tmp')), []);
});

test('inactive edits and active renames leave the native file untouched; editing or deleting the active profile applies', async t => {
  const f = await fixture(t);
  let commits = 0;
  const committed = () => { commits++; };
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '使用中', content: '原规则', activate: true }, committed);
  const active = state.activeId!;
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '备用', content: '备用规则' }, committed);
  const inactive = state.profiles.find(profile => profile.id !== active)!.id;
  const before = await readAgentsDocument('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'update', revision: state.revision, id: inactive, name: '备用新名称', content: '备用新规则' }, committed);
  state = await f.store.mutate('project', f.project, { action: 'update', revision: state.revision, id: active, name: '使用中新名称', content: '原规则' }, committed);
  assert.equal((await readAgentsDocument('project', f.project)).revision, before.revision);
  assert.equal(commits, 1);
  state = await f.store.mutate('project', f.project, { action: 'delete', revision: state.revision, id: inactive }, committed);
  assert.equal((await readAgentsDocument('project', f.project)).revision, before.revision);
  state = await f.store.mutate('project', f.project, { action: 'update', revision: state.revision, id: active, name: '使用中新名称', content: '新的原生规则' }, committed);
  assert.equal(await readFile(f.file, 'utf8'), '新的原生规则');
  assert.equal(commits, 2);
  state = await f.store.mutate('project', f.project, { action: 'delete', revision: state.revision, id: active }, committed);
  assert.deepEqual(state.profiles, []);
  assert.equal(state.activeId, null);
  assert.equal(commits, 3);
  await absent(f.file);
});

test('an empty active profile is a real empty file and disabling never removes native fallback files', async t => {
  const f = await fixture(t);
  for (const name of ['AGENTS.override.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) await writeFile(path.join(f.project, name), `keep ${name}`);
  let state = await f.store.read('project', f.project);
  assert.match(state.warning!, /AGENTS\.override\.md/);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '空白', content: '', activate: true });
  assert.ok(state.activeId);
  assert.equal(await readFile(f.file, 'utf8'), '');
  assert.match(state.warning!, /AGENTS\.override\.md/);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null });
  assert.equal(state.activeId, null);
  await absent(f.file);
  for (const name of ['AGENTS.override.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) assert.equal(await readFile(path.join(f.project, name), 'utf8'), `keep ${name}`);
});

test('legacy native files are displayed without writes and retained when disabled or replaced', async t => {
  const f = await fixture(t);
  const original = '# Existing conventions\n中文';
  await writeFile(f.file, original);
  const before = await readAgentsDocument('project', f.project);
  let state = await f.store.read('project', f.project);
  assert.equal(state.profiles.length, 1);
  assert.equal(state.profiles[0].content, original);
  assert.equal(state.activeId, state.profiles[0].id);
  assert.deepEqual(await f.store.read('project', f.project), state);
  await absent(f.storage);
  assert.equal((await readAgentsDocument('project', f.project)).revision, before.revision);
  const imported = state.activeId;
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null });
  await absent(f.file);
  assert.equal(state.profiles[0].id, imported);
  assert.equal(state.profiles[0].content, original);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: imported });
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '新方案', content: 'new', activate: true });
  assert.equal(await readFile(f.file, 'utf8'), 'new');
  assert.ok(state.profiles.some(profile => profile.id === imported && profile.content === original));
});

test('external edits and legacy API writes invalidate the revision while preserving saved profiles and current content', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: '保存的规则', content: 'saved', activate: true });
  const savedId = state.activeId!;
  const native = await readAgentsDocument('project', f.project);
  await writeAgentsDocument('project', f.project, 'externally edited', native.revision);
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null }), status(409));
  assert.equal(await readFile(f.file, 'utf8'), 'externally edited');
  state = await f.store.read('project', f.project);
  assert.equal(state.profiles.length, 2);
  assert.equal(state.profiles.find(profile => profile.id === savedId)!.content, 'saved');
  const external = state.profiles.find(profile => profile.id === state.activeId)!;
  assert.equal(external.content, 'externally edited');
  assert.match(state.warning!, /本地修改/);
  state = await f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: savedId });
  assert.equal(await readFile(f.file, 'utf8'), 'saved');
  assert.ok(state.profiles.some(profile => profile.id === external.id && profile.content === external.content));
  await rm(f.file);
  await assert.rejects(f.store.mutate('project', f.project, { action: 'delete', revision: state.revision, id: savedId }), status(409));
  state = await f.store.read('project', f.project);
  assert.equal(state.activeId, null);
  assert.equal(state.profiles.length, 2);
});

test('canonical project/global and directory aliases share a library and concurrent stale writes conflict', async t => {
  const f = await fixture(t);
  const alias = path.join(f.root, 'project-alias');
  await symlink(f.project, alias);
  const project = await f.store.read('project', f.project);
  const global = await f.store.read('global', alias);
  assert.equal(global.path, project.path);
  assert.equal(global.revision, project.revision);
  const otherStore = new AgentsProfileStore(f.storage);
  const results = await Promise.allSettled([
    f.store.mutate('project', f.project, { action: 'create', revision: project.revision, name: 'A', content: 'A' }),
    otherStore.mutate('global', alias, { action: 'create', revision: global.revision, name: 'B', content: 'B' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.status, 409);
  const refreshed = await f.store.read('global', alias);
  assert.equal(refreshed.profiles.length, 1);
  assert.equal((await readdir(f.storage)).filter(name => name.endsWith('.json')).length, 1);
  const storageAlias = path.join(f.root, 'storage-alias');
  await symlink(f.storage, storageAlias);
  assert.deepEqual(await new AgentsProfileStore(storageAlias).read('global', alias), refreshed);
});

test('external library edits conflict and malformed libraries are preserved without changing AGENTS.md', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'native rules', activate: true });
  const libraryFile = await f.libraryFile();
  const data = JSON.parse(await readFile(libraryFile, 'utf8'));
  data.profiles[0].name = 'renamed outside';
  await writeFile(libraryFile, JSON.stringify(data));
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null }), status(409));
  state = await f.store.read('project', f.project);
  assert.equal(state.profiles[0].name, 'renamed outside');
  await writeFile(libraryFile, '{broken');
  await assert.rejects(f.store.read('project', f.project), status(422));
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null }), status(422));
  assert.equal(await readFile(libraryFile, 'utf8'), '{broken');
  assert.equal(await readFile(f.file, 'utf8'), 'native rules');
});

test('a native conflict after metadata commit retains the desired profiles and exposes the actual external file', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'A', activate: true });
  const first = state.activeId!;
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'B', content: 'B' });
  const second = state.profiles.find(profile => profile.id !== first)!.id;
  const internal = f.store as unknown as { save(...args: unknown[]): Promise<unknown> };
  const save = internal.save.bind(f.store);
  t.mock.method(internal, 'save', async (...args: unknown[]) => {
    const saved = await save(...args);
    await writeFile(f.file, 'external write during commit');
    return saved;
  });
  let commits = 0;
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: second }, () => { commits++; }), status(409));
  assert.equal(commits, 0);
  const recovered = await new AgentsProfileStore(f.storage).read('project', f.project);
  assert.equal(await readFile(f.file, 'utf8'), 'external write during commit');
  assert.equal(recovered.profiles.length, 3);
  assert.equal(recovered.profiles.find(profile => profile.id === first)!.content, 'A');
  assert.equal(recovered.profiles.find(profile => profile.id === second)!.content, 'B');
  assert.equal(recovered.profiles.find(profile => profile.id === recovered.activeId)!.content, 'external write during commit');
});

test('an inactive edit reports an external native change during its commit without overwriting that file', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'A', activate: true });
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'B', content: 'B' });
  const inactive = state.profiles.find(profile => profile.id !== state.activeId)!.id;
  const internal = f.store as unknown as { save(...args: unknown[]): Promise<unknown> };
  const save = internal.save.bind(f.store);
  t.mock.method(internal, 'save', async (...args: unknown[]) => {
    const saved = await save(...args);
    await writeFile(f.file, 'external');
    return saved;
  });
  let commits = 0;
  await assert.rejects(f.store.mutate('project', f.project, { action: 'update', revision: state.revision, id: inactive, name: 'B revised', content: 'B revised' }, () => { commits++; }), status(409));
  assert.equal(commits, 0);
  assert.equal(await readFile(f.file, 'utf8'), 'external');
  const recovered = await new AgentsProfileStore(f.storage).read('project', f.project);
  assert.equal(recovered.profiles.find(profile => profile.id === inactive)!.content, 'B revised');
  assert.equal(recovered.profiles.find(profile => profile.id === recovered.activeId)!.content, 'external');
});

test('a storage failure after committing an active edit preserves both the new draft and actual old contents', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'before failure', activate: true });
  const id = state.activeId!;
  const internal = f.store as unknown as { save(...args: unknown[]): Promise<unknown> };
  const save = internal.save.bind(f.store);
  t.mock.method(internal, 'save', async (...args: unknown[]) => {
    await save(...args);
    throw Object.assign(new Error('simulated sync failure'), { code: 'ENOSPC' });
  });
  await assert.rejects(f.store.mutate('project', f.project, { action: 'update', revision: state.revision, id, name: 'A', content: 'saved draft after failure' }), status(507));
  const recovered = await new AgentsProfileStore(f.storage).read('project', f.project);
  assert.equal(recovered.profiles.find(profile => profile.id === id)!.content, 'saved draft after failure');
  assert.equal(recovered.profiles.find(profile => profile.id === recovered.activeId)!.content, 'before failure');
  assert.equal(await readFile(f.file, 'utf8'), 'before failure');
});

test('symlinked native and library files are refused and their targets remain unchanged', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside');
  await writeFile(outside, 'keep outside');
  let state = await f.store.read('project', f.project);
  await symlink(outside, f.file);
  await assert.rejects(f.store.read('project', f.project), status(409));
  await assert.rejects(f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'A', activate: true }), status(409));
  assert.equal(await readFile(outside, 'utf8'), 'keep outside');
  await rm(f.file);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'A', content: 'A', activate: true });
  const libraryFile = await f.libraryFile();
  await rm(libraryFile);
  await symlink(outside, libraryFile);
  await assert.rejects(f.store.read('project', f.project), status(409));
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: state.revision, id: null }), status(409));
  assert.equal(await readFile(outside, 'utf8'), 'keep outside');
  assert.equal(await readFile(f.file, 'utf8'), 'A');
  const brokenStorage = path.join(f.root, 'broken-storage');
  await symlink(path.join(f.root, 'not-present'), brokenStorage);
  await assert.rejects(new AgentsProfileStore(brokenStorage).read('project', f.project), status(409));
});

test('mutations strictly validate fields, sizes and IDs and never turn profile names into filesystem paths', async t => {
  const f = await fixture(t);
  const initial = await f.store.read('project', f.project);
  const base = { action: 'create', revision: initial.revision, name: 'A', content: 'A' };
  for (const change of [
    { action: 'unknown' }, { action: '__proto__' }, { revision: null }, { revision: 'not-a-revision' },
    { name: '' }, { name: '  ' }, { name: 'bad\nname' }, { name: '\ud800' }, { name: 'a'.repeat(AGENTS_PROFILE_MAX_NAME_LENGTH + 1) },
    { content: 1 }, { content: '\ud800' }, { activate: 'yes' }, { path: '/tmp/untrusted' },
  ]) await assert.rejects(f.store.mutate('project', f.project, { ...base, ...change }), status(400));
  await assert.rejects(f.store.mutate('project', f.project, { ...base, content: 'a'.repeat(AGENTS_DOCUMENT_MAX_BYTES + 1) }), status(413));
  for (const id of ['../escape', '', {}, undefined]) await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: initial.revision, id }), status(400));
  await assert.rejects(f.store.mutate('project', f.project, { action: 'activate', revision: initial.revision, id: 'missing-id' }), status(404));
  await absent(f.storage);
  const created = await f.store.mutate('project', f.project, { ...base, name: '../../outside.json', content: 'x'.repeat(AGENTS_DOCUMENT_MAX_BYTES) });
  assert.equal(created.profiles[0].name, '../../outside.json');
  assert.match(path.basename(await f.libraryFile()), /^[a-f0-9]{64}\.json$/);
  await absent(path.join(f.root, 'outside.json'));
  await absent(f.file);
});

test('profile count and aggregate JSON limits reject additions without discarding saved contents', async t => {
  const f = await fixture(t);
  let state = await f.store.read('project', f.project);
  state = await f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'seed', content: '' });
  const libraryFile = await f.libraryFile();
  const library = JSON.parse(await readFile(libraryFile, 'utf8'));
  library.profiles = Array.from({ length: AGENTS_PROFILES_MAX_COUNT }, (_, index) => ({ id: `id-${index}`, name: `name-${index}`, content: '' }));
  await writeFile(libraryFile, JSON.stringify(library));
  state = await f.store.read('project', f.project);
  await assert.rejects(f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'too many', content: '' }), status(413));
  assert.equal((await f.store.read('project', f.project)).profiles.length, AGENTS_PROFILES_MAX_COUNT);
  library.profiles = Array.from({ length: 15 }, (_, index) => ({ id: `large-${index}`, name: `name-${index}`, content: 'x'.repeat(AGENTS_DOCUMENT_MAX_BYTES) }));
  await writeFile(libraryFile, JSON.stringify(library));
  assert.ok((await stat(libraryFile)).size < AGENTS_PROFILES_MAX_BYTES);
  state = await f.store.read('project', f.project);
  await assert.rejects(f.store.mutate('project', f.project, { action: 'create', revision: state.revision, name: 'too large', content: 'x'.repeat(AGENTS_DOCUMENT_MAX_BYTES) }), status(413));
  assert.equal((await f.store.read('project', f.project)).profiles.length, 15);
  await absent(f.file);
});

test('CAS deletion shares the native write queue and neither follows links nor removes a fallback', async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'initial');
  await writeFile(path.join(f.project, 'CLAUDE.md'), 'fallback');
  const before = await readAgentsDocument('project', f.project);
  const results = await Promise.allSettled([
    deleteAgentsDocument('project', f.project, before.revision),
    writeAgentsDocument('project', f.project, 'concurrent write', before.revision),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.status, 409);
  const current = await readAgentsDocument('project', f.project);
  const deleted = await deleteAgentsDocument('project', f.project, current.revision);
  assert.equal(deleted.exists, false);
  assert.match(deleted.warning!, /CLAUDE\.md/);
  assert.equal(await readFile(path.join(f.project, 'CLAUDE.md'), 'utf8'), 'fallback');
  await symlink(path.join(f.project, 'CLAUDE.md'), f.file);
  await assert.rejects(deleteAgentsDocument('project', f.project, null), status(409));
  assert.equal(await readFile(path.join(f.project, 'CLAUDE.md'), 'utf8'), 'fallback');
});
