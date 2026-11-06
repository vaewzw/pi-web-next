import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PreviewStore } from '../server/previews.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work'); mkdirSync(cwd);
  const directory = path.join(root, 'previews');
  const store = new PreviewStore(directory);
  return { root, cwd, directory, store, blobs: path.join(directory, 'blobs') };
}
function read(store: PreviewStore, url: string) {
  const [, , session, artifact, secret, ...asset] = url.split('/');
  return store.read(session, artifact, secret, asset.join('/'));
}
function legacy(directory: string, id: string, session: string, files: Record<string, string>, order = 1, entry = 'index.html') {
  const info = { id, name: 'index.html', path: entry, createdAt: '2026-10-02T00:00:00Z', url: `/preview/${session}/${id}/legacy-secret/${entry}` };
  const data = { session, identity: `native-${session}`, secret: 'legacy-secret', info, files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, Buffer.from(value).toString('base64')])), digest: 'old-digest', order, ...(entry.startsWith('session-output/') ? { rootPrefix: 'session-output/' } : {}) };
  const json = JSON.stringify(data);
  writeFileSync(path.join(directory, `${id}.json`), json);
  return { info, json };
}

test('revisions and sessions share identical bytes while manifests stay small and old versions remain immutable', async t => {
  const { store, cwd, directory, blobs } = fixture(t);
  const image = Buffer.alloc(1024 * 1024, 123);
  writeFileSync(path.join(cwd, 'image.png'), image);
  const urls: string[] = [];
  for (let i = 0; i < 4; i++) {
    store.capture('a', 'native-a', cwd, 'index.html', `<img src="image.png"><h1>${i}</h1>`, true);
    urls.push(store.list('a', 'native-a')[0].url);
  }
  store.capture('b', 'native-b', cwd, 'index.html', '<img src="image.png"><h1>3</h1>', true);
  const b = store.list('b', 'native-b')[0];
  assert.equal(readdirSync(blobs).length, 5, 'one image and four HTML contents, shared across sessions');
  const manifests = readdirSync(directory).filter(name => name.endsWith('.json'));
  assert.equal(manifests.length, 5);
  for (const name of manifests) {
    const filename = path.join(directory, name);
    assert.ok(statSync(filename).size < 2000);
    const saved = JSON.parse(readFileSync(filename, 'utf8'));
    assert.equal(saved.version, 2);
    assert.match(saved.files['image.png'].hash, /^[a-f0-9]{64}$/);
  }
  store.capture('a', 'native-a', cwd, 'index.html', '<img src="image.png"><h1>3</h1>', true);
  assert.equal(readdirSync(directory).filter(name => name.endsWith('.json')).length, 5);
  for (let i = 0; i < urls.length; i++) assert.match((await read(store, urls[i]))!.bytes.toString(), new RegExp(`<h1>${i}</h1>`));
  assert.deepEqual((await read(store, b.url.replace('index.html', 'image.png')))!.bytes, image);
  assert.equal(await read(store, b.url.replace('/b/', '/a/')), undefined);
});

test('startup and listing need only manifests, and every asset is read from disk on demand', async t => {
  const { store, cwd, directory, blobs, root } = fixture(t);
  store.capture('a', 'native-a', cwd, 'index.html', '<h1>on demand</h1>');
  const info = store.list('a', 'native-a')[0];
  const held = path.join(root, 'held-blobs');
  renameSync(blobs, held);
  const reopened = new PreviewStore(directory);
  assert.deepEqual(reopened.list('a', 'native-a'), [info]);
  assert.equal(await read(reopened, info.url), undefined);
  rmSync(blobs, { recursive: true }); renameSync(held, blobs);
  assert.equal((await read(reopened, info.url))!.bytes.toString(), '<h1>on demand</h1>');
  const blob = path.join(blobs, readdirSync(blobs)[0]);
  const original = readFileSync(blob);
  writeFileSync(blob, Buffer.alloc(original.length, 0));
  assert.equal(await read(reopened, info.url), undefined, 'same-size corruption must not be served or hidden by a body cache');
  writeFileSync(blob, original);
  assert.ok(await read(reopened, info.url));
});

test('legacy migration preserves IDs, secrets, URLs, versions, output paths and edits across restart', async t => {
  const { cwd, directory, blobs } = fixture(t);
  const a = legacy(directory, 'old-a', 'a', { 'session-output/index.html': '<link href="/style.css"><h1>old</h1>', 'session-output/style.css': 'body{color:red}' }, 1, 'session-output/index.html');
  const b = legacy(directory, 'old-b', 'b', { 'index.html': '<h1>B</h1>', 'style.css': 'body{color:red}' });
  let store = new PreviewStore(directory);
  assert.deepEqual(store.list('a', 'native-a'), [a.info]);
  assert.deepEqual(store.list('b', 'native-b'), [b.info]);
  assert.equal(readdirSync(blobs).length, 3);
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'old-a.json'), 'utf8')).version, 2);
  assert.match((await read(store, a.info.url))!.bytes.toString(), /\/session-output\/style.css/);
  store = new PreviewStore(directory);
  const output = path.join(cwd, 'output'); mkdirSync(output);
  store.edit('a', 'native-a', cwd, path.join(output, 'index.html'), [{ oldText: '<h1>old</h1>', newText: '<h1>new</h1>' }], output);
  const updated = store.list('a', 'native-a')[0];
  assert.notEqual(updated.id, a.info.id);
  assert.match((await read(store, updated.url))!.bytes.toString(), /<h1>new/);
  assert.match((await read(store, a.info.url))!.bytes.toString(), /<h1>old/);
  assert.equal((await read(store, updated.url.replace('index.html', 'style.css')))!.bytes.toString(), 'body{color:red}');
  assert.deepEqual(new PreviewStore(directory).list('a', 'native-a'), [updated]);
});

test('failed legacy resource migration leaves the original manifest readable and can retry', async t => {
  const { directory, blobs, root } = fixture(t);
  const html = '<h1>preserve original</h1>';
  const old = legacy(directory, 'old-a', 'a', { 'index.html': html });
  const outside = path.join(root, 'outside'); writeFileSync(outside, 'DO NOT CHANGE');
  const digest = createHash('sha256').update(html).digest('hex');
  symlinkSync(outside, path.join(blobs, digest));
  const fallback = new PreviewStore(directory);
  assert.equal(readFileSync(path.join(directory, 'old-a.json'), 'utf8'), old.json);
  assert.equal((await read(fallback, old.info.url))!.bytes.toString(), html);
  assert.equal(readFileSync(outside, 'utf8'), 'DO NOT CHANGE');
  rmSync(path.join(blobs, digest));
  const migrated = new PreviewStore(directory);
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'old-a.json'), 'utf8')).version, 2);
  assert.equal((await read(migrated, old.info.url))!.bytes.toString(), html);
});

test('deletion revokes pending reads and retains blobs referenced by other sessions or pending captures', async t => {
  const { store, cwd, blobs } = fixture(t);
  store.capture('a', 'native-a', cwd, 'style.css', 'shared css');
  store.capture('a', 'native-a', cwd, 'index.html', '<link href="style.css">A');
  store.capture('b', 'native-b', cwd, 'style.css', 'shared css');
  const a = store.list('a', 'native-a')[0];
  const pending = read(store, a.url);
  store.removeSession('a');
  assert.equal(await pending, undefined);
  assert.equal(readdirSync(blobs).length, 1, 'pending capture in B still owns the shared CSS');
  store.capture('b', 'native-b', cwd, 'index.html', '<link href="style.css">B');
  const b = store.list('b', 'native-b')[0];
  assert.equal((await read(store, b.url.replace('index.html', 'style.css')))!.bytes.toString(), 'shared css');
  store.removeSession('b');
  assert.equal(await read(store, b.url), undefined);
  assert.deepEqual(readdirSync(blobs), []);
});

test('deleting one session after restart keeps resources shared by another snapshot', async t => {
  const { store, cwd, directory, blobs } = fixture(t);
  for (const id of ['a', 'b']) store.capture(id, `native-${id}`, cwd, 'index.html', '<h1>shared</h1>');
  const b = store.list('b', 'native-b')[0];
  const reopened = new PreviewStore(directory);
  reopened.removeSession('a');
  assert.equal(readdirSync(blobs).length, 1);
  assert.ok(await read(reopened, b.url));
  reopened.removeSession('b');
  assert.equal(readdirSync(blobs).length, 0);
});

test('blob symlinks and malformed hash references cannot read outside storage', async t => {
  const { store, cwd, directory, blobs, root } = fixture(t);
  store.capture('a', 'native-a', cwd, 'index.html', 'same');
  const info = store.list('a', 'native-a')[0];
  const blob = path.join(blobs, readdirSync(blobs)[0]);
  const outside = path.join(root, 'outside'); writeFileSync(outside, 'same');
  rmSync(blob); symlinkSync(outside, blob);
  assert.equal(await read(store, info.url), undefined);
  const filename = path.join(directory, `${info.id}.json`);
  const artifact = JSON.parse(readFileSync(filename, 'utf8'));
  artifact.files['index.html'].hash = '../../outside';
  writeFileSync(filename, JSON.stringify(artifact));
  const reopened = new PreviewStore(directory);
  assert.deepEqual(reopened.list('a', 'native-a'), []);
  assert.equal(await read(reopened, info.url), undefined);
  // Unknown manifests inhibit collection, so a recoverable artifact's resources survive.
  reopened.removeSession('unrelated');
  assert.equal(readdirSync(blobs).length, 1);
  assert.equal(readFileSync(outside, 'utf8'), 'same');
});

test('embedded data URLs stay in asset bodies rather than growing retained manifest metadata', async t => {
  const { store, cwd, directory } = fixture(t);
  const html = `<img src="data:image/png;base64,${'a'.repeat(100000)}"><link href="style.css?${'x'.repeat(100000)}">`;
  store.capture('a', 'native-a', cwd, 'style.css', 'body{}');
  store.capture('a', 'native-a', cwd, 'index.html', html);
  const info = store.list('a', 'native-a')[0];
  const manifest = readFileSync(path.join(directory, `${info.id}.json`), 'utf8');
  assert.ok(manifest.length < 2000);
  assert.deepEqual(JSON.parse(manifest).files['index.html'].references, ['style.css']);
  assert.equal((await read(store, info.url))!.bytes.toString(), html);
});
