import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PreviewStore, previewEdits } from '../server/previews.js';

test('preview snapshots isolate sessions sharing filenames, persist, and bind capabilities', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'work'); mkdirSync(cwd);
    const directory = path.join(root, 'snapshots');
    let store = new PreviewStore(directory);
    const read = (url: string) => { const [, , session, artifact, secret, ...asset] = url.split('/'); return store.read(session, artifact, secret, asset.join('/')); };
    store.capture('a', 'native-a', cwd, 'style.css', 'body{color:red}');
    store.capture('a', 'native-a', cwd, 'index.html', '<link href="/style.css"><h1>A</h1>');
    const a = store.list('a', 'native-a')[0];
    writeFileSync(path.join(cwd, 'index.html'), '<h1>B</h1>');
    store.capture('b', 'native-b', cwd, 'style.css', 'body{color:blue}');
    store.capture('b', 'native-b', cwd, 'index.html', '<link href="style.css"><h1>B</h1>');
    assert.match((await read(a.url))!.bytes.toString(), /<h1>A<\/h1>/);
    assert.match((await read(a.url.replace('index.html', 'style.css')))!.bytes.toString(), /red/);
    assert.equal(await read(a.url.replace('/a/', '/b/')), undefined);
    assert.equal(await read(a.url.replace('/index.html', '/../index.html')), undefined);
    assert.equal(await read(a.url.replace('/index.html', '/.env')), undefined);
    assert.equal(store.list('a', 'new-native').length, 0);
    store = new PreviewStore(directory);
    assert.equal(store.list('a', 'native-a')[0].id, a.id);
    assert.match((await read(a.url))!.bytes.toString(), /<h1>A<\/h1>/);
    store.capture('a', 'native-a', cwd, 'style.css', 'body{color:green}');
    const updated = store.list('a', 'native-a')[0];
    assert.notEqual(updated.id, a.id);
    assert.match((await read(updated.url.replace('index.html', 'style.css')))!.bytes.toString(), /green/);
    assert.match((await read(a.url.replace('index.html', 'style.css')))!.bytes.toString(), /red/);
    store = new PreviewStore(directory);
    assert.equal(store.list('a', 'native-a')[0].id, updated.id);
    assert.equal(store.list('b', 'native-b').length, 1);
    const [, , session, artifact, secret] = updated.url.split('/');
    assert.match((await store.read(session, artifact, secret, 'index.html', '/pinext'))!.bytes.toString(), /href="\/pinext\/preview\//);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('preview snapshots refuse escaping paths, symlinks, and unreferenced workspace files', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'work'); mkdirSync(cwd);
    writeFileSync(path.join(root, 'private.js'), 'secret');
    symlinkSync(path.join(root, 'private.js'), path.join(cwd, 'linked.js'));
    writeFileSync(path.join(cwd, 'unrelated.js'), 'unrelated');
    const store = new PreviewStore(path.join(root, 'snapshots'));
    store.capture('a', 'native', cwd, '../escape.html', 'escape');
    assert.equal(store.list('a', 'native').length, 0);
    store.capture('a', 'native', cwd, 'index.html', '<script src="linked.js"></script><script src="../private.js"></script>');
    const info = store.list('a', 'native')[0];
    const [, , session, artifact, secret] = info.url.split('/');
    for (const asset of ['linked.js', '../private.js', 'unrelated.js', '__proto__', 'constructor']) assert.equal(await store.read(session, artifact, secret, asset), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('shared projects only read disk dependencies from their own output directory', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'project'); mkdirSync(cwd);
    const a = path.join(cwd, 'outputs', 'a'); const b = path.join(cwd, 'outputs', 'b');
    mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
    writeFileSync(path.join(cwd, 'style.css'), 'SHARED');
    writeFileSync(path.join(a, 'style.css'), 'OWN');
    writeFileSync(path.join(b, 'style.css'), 'OTHER');
    const directory = path.join(root, 'snapshots');
    let store = new PreviewStore(directory);
    store.capture('a', 'native', cwd, 'index.html', '<link href="style.css">PROJECT', a);
    store.capture('a', 'native', cwd, path.join(a, 'index.html'), '<link href="/style.css"><script src="../b/style.css"></script>OUTPUT', a);
    store.capture('a', 'native', cwd, path.join(b, 'index.html'), 'WRONG', a);
    const entries = store.list('a', 'native');
    assert.equal(entries.length, 2);
    const project = entries.find(e => e.path === 'index.html')!;
    const output = entries.find(e => e.path === 'session-output/index.html')!;
    const read = (url: string) => { const [, , session, artifact, secret, ...asset] = url.split('/'); return store.read(session, artifact, secret, asset.join('/')); };
    assert.equal(await read(project.url.replace('index.html', 'style.css')), undefined);
    assert.equal(await read(output.url.replace('index.html', '../b/style.css')), undefined);
    assert.equal((await read(output.url.replace('index.html', 'style.css')))!.bytes.toString(), 'OWN');
    assert.match((await read(output.url))!.bytes.toString(), /\/session-output\/style.css/);
    store = new PreviewStore(directory);
    store.edit('a', 'native', cwd, path.join(a, 'index.html'), [{ oldText: 'OUTPUT', newText: 'EDITED' }], a);
    const edited = store.list('a', 'native').find(e => e.path === output.path)!;
    assert.match((await read(edited.url))!.bytes.toString(), /EDITED/);
    assert.match((await read(output.url))!.bytes.toString(), /OUTPUT/);
    assert.equal(store.list('b', 'native').length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('output previews accept absolute files outside the project and reject symbolic links', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'project'); mkdirSync(cwd);
    const output = path.join(root, 'outputs', 'a'); mkdirSync(output, { recursive: true });
    writeFileSync(path.join(cwd, 'private.js'), 'SECRET');
    symlinkSync(path.join(cwd, 'private.js'), path.join(output, 'linked.js'));
    writeFileSync(path.join(output, 'index.html'), '<script src="linked.js"></script>OWN');
    const store = new PreviewStore(path.join(root, 'snapshots'));
    store.capture('a', 'native', cwd, path.join(output, 'index.html'), undefined, output);
    const info = store.list('a', 'native')[0];
    assert.equal(info.path, 'session-output/index.html');
    const [, , session, artifact, secret] = info.url.split('/');
    assert.equal(await store.read(session, artifact, secret, 'session-output/linked.js'), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('edit replays the native edits[] payload, including multi-block and fuzzy matches', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'work'); mkdirSync(cwd);
    const output = path.join(root, 'outputs', 'a'); mkdirSync(output, { recursive: true });
    const file = path.join(output, 'index.html');
    let store = new PreviewStore(path.join(root, 'snapshots'));
    const read = (url: string) => { const [, , session, artifact, secret, ...asset] = url.split('/'); return store.read(session, artifact, secret, asset.join('/')); };
    const current = () => store.list('a', 'native').filter(entry => entry.name === 'index.html').at(0)!;
    writeFileSync(file, '<h1>one</h1>\n<p>two</p>\n<footer>three</footer>\n');
    store.capture('a', 'native', cwd, file, undefined, output);
    const first = current();
    // The native tool rewrites the whole file, then reports independent ranges
    // that all match the *pre-edit* text.
    writeFileSync(file, '<h1>ONE</h1>\n<p>two</p>\n<footer>THREE</footer>\n');
    store.edit('a', 'native', cwd, file, [{ oldText: '<h1>one</h1>', newText: '<h1>ONE</h1>' }, { oldText: '<footer>three</footer>', newText: '<footer>THREE</footer>' }], output);
    const second = current();
    assert.notEqual(second.id, first.id);
    assert.match((await read(second.url))!.bytes.toString(), /<h1>ONE<\/h1>[\s\S]*<footer>THREE<\/footer>/);
    assert.match((await read(first.url))!.bytes.toString(), /<h1>one<\/h1>/, 'the previous snapshot stays immutable');

    // A workspace this session cannot read back replays the patch against its
    // own snapshot instead, tolerating wrapped indentation and CRLF.
    const crlfFile = path.join(output, 'crlf.html');
    writeFileSync(crlfFile, '<ul>\r\n  <li>a</li>\r\n</ul>\r\n');
    store.capture('a', 'native', cwd, crlfFile, undefined, output);
    const byName = (name: string) => store.list('a', 'native').filter(entry => entry.name === name).at(0)!;
    const crlf = byName('crlf.html');
    rmSync(crlfFile, { force: true });
    store.edit('a', 'native', cwd, crlfFile, { oldText: '<li>a</li>', newText: '<li>b</li>' }, output);
    const after = byName('crlf.html');
    assert.notEqual(after.id, crlf.id);
    assert.match((await read(after.url))!.bytes.toString(), /<li>b<\/li>/, 'wrapped text is located');
    assert.match((await read(after.url))!.bytes.toString(), /\r\n/, 'line endings survive');

    // A miss publishes nothing instead of guessing.
    store.edit('a', 'native', cwd, crlfFile, [{ oldText: '<li>missing</li>', newText: 'x' }], output);
    assert.equal(byName('crlf.html').id, after.id);
    store = new PreviewStore(path.join(root, 'snapshots'));
    assert.equal(store.list('a', 'native').find(entry => entry.name === 'crlf.html')!.id, after.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('tool args normalize from the native edits[] shape and from a legacy pair', () => {
  assert.deepEqual(previewEdits({ path: 'a.html', edits: [{ oldText: 'x', newText: 'y' }] }), [{ oldText: 'x', newText: 'y' }]);
  assert.deepEqual(previewEdits({ path: 'a.html', oldText: 'x', newText: 'y' }), [{ oldText: 'x', newText: 'y' }]);
  assert.deepEqual(previewEdits({ path: 'a.html', edits: [{ oldText: 'x' }, { oldText: 'x', newText: 'y' }] }), [{ oldText: 'x', newText: 'y' }]);
  for (const args of [undefined, null, 'text', 42, {}, { edits: [] }, { edits: 'x' }]) assert.deepEqual(previewEdits(args), []);
});

test('edit falls back to the stored snapshot when the workspace is unreadable', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-'));
  try {
    const cwd = path.join(root, 'work'); mkdirSync(cwd);
    const store = new PreviewStore(path.join(root, 'snapshots'));
    const read = (url: string) => { const [, , session, artifact, secret, ...asset] = url.split('/'); return store.read(session, artifact, secret, asset.join('/')); };
    store.capture('a', 'native', cwd, 'index.html', 'alpha beta gamma');
    assert.equal(store.list('a', 'native').length, 1);
    // No file on disk: replay against the blob the snapshot already owns.
    store.edit('a', 'native', cwd, 'index.html', [{ oldText: 'beta', newText: 'BETA' }]);
    assert.match((await read(store.list('a', 'native')[0].url))!.bytes.toString(), /alpha BETA gamma/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
