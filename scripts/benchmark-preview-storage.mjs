/** Isolated legacy migration/dedup benchmark; no native sessions or model calls. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PreviewStore } from '../server/previews.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'pi-preview-benchmark-'));
const directory = path.join(root, 'previews'); mkdirSync(directory);
const revisions = 30;
const image = Buffer.alloc(1024 * 1024, 123);
const css = 'body{color:red}\n'.repeat(500);
const diskBytes = directory => readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => {
  const file = path.join(directory, entry.name);
  return total + (entry.isDirectory() ? diskBytes(file) : statSync(file).size);
}, 0);
try {
  for (let i = 0; i < revisions; i++) {
    const id = `revision-${i}`;
    const info = { id, name: 'index.html', path: 'index.html', createdAt: '2026-10-02T00:00:00Z', url: `/preview/session/${id}/fixture-secret/index.html` };
    const files = { 'index.html': Buffer.from(`<link href="style.css"><img src="image.png"><h1>${i}</h1>`).toString('base64'), 'style.css': Buffer.from(css).toString('base64'), 'image.png': image.toString('base64') };
    writeFileSync(path.join(directory, `${id}.json`), JSON.stringify({ session: 'session', identity: 'native', secret: 'fixture-secret', info, files, order: i + 1, digest: 'legacy' }));
  }
  const beforeBytes = diskBytes(directory);
  const started = performance.now();
  const migrated = new PreviewStore(directory);
  const migrationMs = performance.now() - started;
  const afterBytes = diskBytes(directory);
  const manifests = readdirSync(directory).filter(name => name.endsWith('.json'));
  const manifestBytes = manifests.reduce((total, name) => total + statSync(path.join(directory, name)).size, 0);
  for (let i = 0; i < revisions; i++) {
    assert.match((await migrated.read('session', `revision-${i}`, 'fixture-secret', 'index.html')).bytes.toString(), new RegExp(`<h1>${i}</h1>`));
  }
  const reopenedAt = performance.now();
  const reopened = new PreviewStore(directory);
  const reopenMs = performance.now() - reopenedAt;
  assert.equal(reopened.list('session', 'native')[0].id, 'revision-29');
  assert.deepEqual((await reopened.read('session', 'revision-0', 'fixture-secret', 'image.png')).bytes, image);
  const uniqueResources = readdirSync(path.join(directory, 'blobs')).length;
  assert.equal(uniqueResources, revisions + 2);
  assert.ok(afterBytes < beforeBytes / 20);
  assert.ok(manifests.every(name => JSON.parse(readFileSync(path.join(directory, name), 'utf8')).version === 2));
  const report = { revisions, beforeBytes, afterBytes, savedPercent: +(100 * (1 - afterBytes / beforeBytes)).toFixed(2), uniqueResources, manifestBytes, migrationMs: +migrationMs.toFixed(2), reopenMs: +reopenMs.toFixed(2), oldLinksVerified: revisions };
  const output = path.resolve('artifacts/preview-storage'); mkdirSync(output, { recursive: true });
  writeFileSync(path.join(output, 'benchmark.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
