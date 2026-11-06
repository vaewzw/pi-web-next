import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

export interface PreviewInfo { id: string; name: string; path: string; createdAt: string; url: string }
/** One targeted replacement, shaped like the native edit tool's `edits[]` entry. */
export interface PreviewEdit { oldText: string; newText: string }
/** The native edit tool sends `edits[]`; older callers sent a single
 * oldText/newText pair. Accept both so a shape change cannot silently stop
 * refreshes; returns nothing when the payload is unrecognizable. */
export function previewEdits(args: unknown): PreviewEdit[] {
  const result: PreviewEdit[] = [];
  if (!record(args)) return result;
  if (Array.isArray(args.edits)) for (const edit of args.edits) {
    if (record(edit) && typeof edit.oldText === 'string' && typeof edit.newText === 'string') result.push({ oldText: edit.oldText, newText: edit.newText });
  }
  if (!result.length && typeof args.oldText === 'string' && typeof args.newText === 'string') result.push({ oldText: args.oldText, newText: args.newText });
  return result;
}
interface Resource { hash: string; size: number; references?: string[] }
interface Artifact { version: 2; session: string; identity: string; secret: string; info: PreviewInfo; files: Record<string, Resource>; digest: string; order: number; rootPrefix?: string }
const EXTENSIONS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.webm', '.mp3', '.wav']);
const TEXT = new Set(['.html', '.htm', '.css', '.js', '.mjs']);
const OUTPUT_PREFIX = 'session-output/';
type PreviewWorkspace = boolean | string;
function capturedPath(cwd: string, filename: string, workspace: PreviewWorkspace): string | undefined {
  const absolute = path.resolve(cwd, filename);
  if (typeof workspace === 'string') {
    const output = path.relative(workspace, absolute).split(path.sep).join('/');
    if (allowed(output)) return OUTPUT_PREFIX + output;
    const outputSibling = path.relative(path.dirname(workspace), absolute);
    if (outputSibling && !outputSibling.startsWith('..' + path.sep) && outputSibling !== '..' && !path.isAbsolute(outputSibling)) return;
  }
  const relative = path.relative(cwd, absolute).split(path.sep).join('/');
  if (!allowed(relative) || (typeof workspace === 'string' && relative.startsWith(OUTPUT_PREFIX))) return;
  return relative;
}
function readWorkspace(cwd: string, name: string, workspace: PreviewWorkspace): Buffer | undefined {
  if (workspace === true) return readSafe(cwd, name);
  if (typeof workspace === 'string' && name.startsWith(OUTPUT_PREFIX)) return readSafe(workspace, name.slice(OUTPUT_PREFIX.length));
}
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_MANIFEST = 32 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[\w-]+$/;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
function allowed(relative: string): boolean {
  return relative !== '' && !path.isAbsolute(relative) && relative.split(/[\\/]/).every(p => p !== '..' && p !== '' && !p.startsWith('.') && !['node_modules', 'private', 'secrets'].includes(p)) && EXTENSIONS.has(path.extname(relative).toLowerCase());
}
function readSafe(root: string, relative: string): Buffer | undefined {
  if (!allowed(relative)) return;
  try {
    if (lstatSync(root).isSymbolicLink()) return;
    let current = root;
    for (const part of relative.split(path.sep)) { current = path.join(current, part); if (lstatSync(current).isSymbolicLink()) return; }
    const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size > MAX_FILE) return; return readFileSync(fd); } finally { closeSync(fd); }
  } catch { return; }
}
function references(source: string): string[] {
  const result: string[] = [];
  const regex = /(?:\b(?:src|href|poster)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^\s)'";]+)|(?:\bfrom\s*|\bimport\s*\(?\s*|@import\s*)["']([^"']+)["'])/gi;
  for (const match of source.matchAll(regex)) result.push(match[1] ?? match[2] ?? match[3]);
  return result;
}
function localReference(base: string, reference: string): string | undefined {
  if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(reference)) return;
  try { return path.posix.normalize(reference.startsWith('/') ? decodeURIComponent(reference.slice(1).split(/[?#]/)[0]) : path.posix.join(path.posix.dirname(base), decodeURIComponent(reference.split(/[?#]/)[0]))); } catch { return; }
}

function normalizeWithMap(text: string): { normalized: string; offsets: number[] } {
  const offsets: number[] = [];
  let normalized = '';
  let start = 0;
  for (const line of text.split('\n')) {
    const body = line.replace(/\r$/, '').trimEnd();
    if (normalized) { normalized += '\n'; offsets.push(start - 1); }
    for (let index = 0; index < body.length; index++) { normalized += body[index]; offsets.push(start + index); }
    start += line.length + 1;
  }
  return { normalized, offsets };
}
/** Offset of `needle` in `text`, tolerating the wrapped whitespace that the
 * native edit tool accepts. A miss must stay a miss: guessing would silently
 * publish the wrong bytes. */
function locate(text: string, needle: string): number {
  const exact = text.indexOf(needle);
  if (exact >= 0) return exact;
  const haystack = normalizeWithMap(text);
  const compact = normalizeWithMap(needle).normalized;
  const found = haystack.normalized.indexOf(compact);
  if (found < 0 || !compact) return -1;
  return haystack.offsets[found];
}
/** Native edits never overlap and all match the pre-edit text, so replay the
 * ranges as one splice instead of chaining replaces. */
function applyEdits(original: string, edits: readonly PreviewEdit[]): string | undefined {
  const ranges: { start: number; end: number; newText: string }[] = [];
  for (const edit of edits) {
    if (!record(edit) || typeof edit.oldText !== 'string' || typeof edit.newText !== 'string' || !edit.oldText) return;
    const start = locate(original, edit.oldText);
    if (start < 0) return;
    ranges.push({ start, end: start + edit.oldText.length, newText: edit.newText });
  }
  ranges.sort((left, right) => left.start - right.start);
  let result = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) return;
    result += original.slice(cursor, range.start) + range.newText;
    cursor = range.end;
  }
  return result + original.slice(cursor);
}
function readStored(root: string, name: string, limit: number): Buffer | undefined {
  try {
    if (!lstatSync(root).isDirectory()) return;
    const fd = openSync(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size > limit) return; return readFileSync(fd); }
    finally { closeSync(fd); }
  } catch { return; }
}
async function readStoredAsync(root: string, name: string, limit: number): Promise<Buffer | undefined> {
  try {
    if (!(await lstat(root)).isDirectory()) return;
    const handle = await open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const stat = await handle.stat(); if (!stat.isFile() || stat.size > limit) return; return await handle.readFile(); }
    finally { await handle.close(); }
  } catch { return; }
}
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function resource(name: string, bytes: Buffer): Resource {
  // Only dependency paths belong in metadata: data URLs or query strings may
  // themselves contain large embedded payloads.
  const dependencies = TEXT.has(path.extname(name).toLowerCase()) ? [...new Set(references(bytes.toString('utf8'))
    .filter(reference => { const local = localReference(name, reference); return local && allowed(local); })
    .map(reference => reference.split(/[?#]/)[0]))] : undefined;
  return { hash: hash(bytes), size: bytes.length, ...(dependencies ? { references: dependencies } : {}) };
}
function snapshotDigest(files: Record<string, Resource>): string {
  return hash(JSON.stringify(Object.keys(files).sort().map(name => [name, files[name].hash])));
}
/** Event-time, persistent snapshots. Reading a preview never reads a workspace. */
export class PreviewStore {
  private artifacts = new Map<string, Artifact>();
  private order = 0;
  private owned = new Map<string, Map<string, Resource>>();
  private readonly blobs: string;
  /** Legacy bodies are never retained. If migration cannot write, old URLs can
   * still read their original manifest on demand. */
  private legacy = new Set<string>();
  private canCollect = true;
  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error('Invalid preview directory.');
    this.blobs = path.join(directory, 'blobs');
    mkdirSync(this.blobs, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.blobs).isDirectory()) throw new Error('Invalid preview resource directory.');
    for (const file of readdirSync(directory)) {
      if (!/^[\w-]+\.json$/.test(file)) continue;
      const artifact = this.loadArtifact(file.slice(0, -5));
      if (artifact) this.artifacts.set(artifact.info.id, artifact);
      else this.canCollect = false; // Unknown/damaged manifests may still own blobs.
    }
    this.artifacts = new Map([...this.artifacts.entries()].sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0) || a.info.createdAt.localeCompare(b.info.createdAt)));
    for (const artifact of this.artifacts.values()) this.order = Math.max(this.order, artifact.order);
  }

  private writeAtomic(directory: string, name: string, bytes: Buffer | string): void {
    if (!lstatSync(directory).isDirectory()) throw new Error('Invalid preview storage directory.');
    const temporary = path.join(directory, `${name}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path.join(directory, name));
    } finally { rmSync(temporary, { force: true }); }
  }

  private putBlob(ref: Resource, bytes: Buffer): void {
    if (!lstatSync(this.blobs).isDirectory()) throw new Error('Invalid preview resource directory.');
    try {
      const existing = lstatSync(path.join(this.blobs, ref.hash));
      if (!existing.isFile()) throw new Error('Invalid preview resource file.');
      if (existing.size === ref.size) {
        const bytesOnDisk = readStored(this.blobs, ref.hash, MAX_FILE);
        if (bytesOnDisk && hash(bytesOnDisk) === ref.hash) return;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.writeAtomic(this.blobs, ref.hash, bytes);
  }

  private loadArtifact(id: string): Artifact | undefined {
    try {
      const encoded = readStored(this.directory, `${id}.json`, MAX_MANIFEST);
      if (!encoded) return;
      const raw: unknown = JSON.parse(encoded.toString('utf8'));
      if (!record(raw) || !record(raw.info) || !record(raw.files) || (raw.version !== undefined && raw.version !== 2)) return;
      const { session, identity, secret, info } = raw;
      if (typeof session !== 'string' || !ID.test(session) || typeof identity !== 'string' || !identity
        || typeof secret !== 'string' || !ID.test(secret) || info.id !== id || !ID.test(id)
        || typeof info.path !== 'string' || !allowed(info.path) || typeof info.createdAt !== 'string'
        || (raw.rootPrefix !== undefined && raw.rootPrefix !== OUTPUT_PREFIX)) return;
      const entries = Object.entries(raw.files);
      if (!entries.length || entries.length > 100) return;
      const files: Record<string, Resource> = Object.create(null);
      let size = 0;
      let migrated = true;
      for (const [name, value] of entries) {
        if (!allowed(name)) return;
        let ref: Resource;
        if (raw.version === 2) {
          if (!record(value) || typeof value.hash !== 'string' || !HASH.test(value.hash)
            || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_FILE
            || (value.references !== undefined && (!Array.isArray(value.references) || !value.references.every(item => typeof item === 'string')))) return;
          ref = value as unknown as Resource;
        } else {
          if (typeof value !== 'string') return;
          const bytes = Buffer.from(value, 'base64');
          if (bytes.length > MAX_FILE) return;
          ref = resource(name, bytes);
          // Publish the small manifest only after every resource has been saved.
          // Failure leaves the original legacy file intact and readable.
          try { this.putBlob(ref, bytes); } catch { migrated = false; }
        }
        size += ref.size;
        if (size > MAX_TOTAL) return;
        files[name] = ref;
      }
      if (!Object.hasOwn(files, info.path)) return;
      const artifact: Artifact = {
        version: 2, session, identity, secret, files, digest: snapshotDigest(files),
        order: typeof raw.order === 'number' && Number.isSafeInteger(raw.order) && raw.order >= 0 ? raw.order : 0,
        info: { id, name: typeof info.name === 'string' ? info.name : path.basename(info.path), path: info.path, createdAt: info.createdAt,
          url: `/preview/${session}/${id}/${secret}/${info.path.split('/').map(encodeURIComponent).join('/')}` },
        ...(raw.rootPrefix ? { rootPrefix: OUTPUT_PREFIX } : {}),
      };
      if (raw.version !== 2) {
        if (migrated) { try { this.writeAtomic(this.directory, `${id}.json`, JSON.stringify(artifact)); } catch { migrated = false; } }
        if (migrated) this.legacy.delete(id); else this.legacy.add(id);
      }
      return artifact;
    } catch { return; }
  }

  private key(session: string, identity: string): string { return JSON.stringify([session, identity]); }
  private ownedFiles(session: string, identity: string): Map<string, Resource> {
    const key = this.key(session, identity);
    let owned = this.owned.get(key);
    if (!owned) {
      owned = new Map();
      for (const artifact of this.artifacts.values()) if (artifact.session === session && artifact.identity === identity) {
        if (this.legacy.has(artifact.info.id)) {
          this.loadArtifact(artifact.info.id);
          if (this.legacy.has(artifact.info.id)) throw new Error('Unable to migrate preview resources.');
        }
        for (const [name, ref] of Object.entries(artifact.files)) owned.set(name, ref);
      }
      this.owned.set(key, owned);
    }
    return owned;
  }
  list(session: string, identity: string): PreviewInfo[] {
    const latest = new Map<string, PreviewInfo>();
    for (const artifact of this.artifacts.values()) if (artifact.session === session && artifact.identity === identity) latest.set(artifact.info.path, artifact.info);
    return [...latest.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  capture(session: string, identity: string, cwd: string, filename: string, content?: string, isolated: PreviewWorkspace = false): void {
    const relative = capturedPath(cwd, filename, isolated);
    if (!relative) return;
    const bytes = content !== undefined ? Buffer.from(content) : readWorkspace(cwd, relative, isolated);
    if (!bytes || bytes.length > MAX_FILE) return;
    const owned = this.ownedFiles(session, identity);
    const ref = resource(relative, bytes);
    this.putBlob(ref, bytes);
    owned.set(relative, ref);
    for (const [name] of owned) if (/\.html?$/i.test(name)) this.snapshot(session, identity, cwd, name, owned, isolated);
  }
  /** The native edit tool already wrote the file, so its bytes are the truth.
   * Replaying `edits` only covers paths this session may not read back. */
  edit(session: string, identity: string, cwd: string, filename: string, edits: readonly PreviewEdit[] | PreviewEdit, isolated: PreviewWorkspace = false): void {
    const relative = capturedPath(cwd, filename, isolated);
    if (!relative) return;
    const onDisk = readWorkspace(cwd, relative, isolated);
    let text = onDisk?.toString('utf8');
    if (text === undefined) {
      const previous = this.ownedFiles(session, identity).get(relative);
      const bytes = previous ? readStored(this.blobs, previous.hash, MAX_FILE) : undefined;
      const stored = bytes && previous && bytes.length === previous.size && hash(bytes) === previous.hash ? bytes.toString('utf8') : undefined;
      if (stored !== undefined) text = applyEdits(stored, Array.isArray(edits) ? edits : [edits]);
    }
    this.capture(session, identity, cwd, filename, text, isolated);
  }
  private snapshot(session: string, identity: string, cwd: string, entry: string, owned: Map<string, Resource>, isolated: PreviewWorkspace): void {
    const files: Record<string, Resource> = Object.create(null);
    const rootPrefix = typeof isolated === 'string' && entry.startsWith(OUTPUT_PREFIX) ? OUTPUT_PREFIX : '';
    const queue = [entry];
    let size = 0;
    while (queue.length && Object.keys(files).length < 100) {
      const name = queue.shift()!;
      if (Object.hasOwn(files, name) || !allowed(name)) continue;
      let ref = owned.get(name);
      if (!ref) {
        const bytes = readWorkspace(cwd, name, isolated);
        if (!bytes || size + bytes.length > MAX_TOTAL) continue;
        ref = resource(name, bytes);
        this.putBlob(ref, bytes);
      }
      if (size + ref.size > MAX_TOTAL) continue;
      size += ref.size;
      files[name] = ref;
      // Preserve dependencies now so another session cannot change them later.
      owned.set(name, ref);
      for (const reference of ref.references ?? []) { const local = localReference(rootPrefix ? name.slice(rootPrefix.length) : name, reference); if (local && allowed(local)) queue.push(rootPrefix + local); }
    }
    if (!Object.hasOwn(files, entry)) return;
    const digest = snapshotDigest(files);
    const previous = [...this.artifacts.values()].filter(a => a.session === session && a.identity === identity && a.info.path === entry).at(-1);
    if (previous?.digest === digest) return;
    const id = randomUUID(); const secret = randomBytes(24).toString('base64url');
    const info = { id, name: path.basename(entry), path: entry, createdAt: new Date().toISOString(), url: `/preview/${session}/${id}/${secret}/${entry.split('/').map(encodeURIComponent).join('/')}` };
    const artifact: Artifact = { version: 2, session, identity, secret, info, files, digest, order: ++this.order, ...(rootPrefix ? { rootPrefix } : {}) };
    this.writeAtomic(this.directory, `${id}.json`, JSON.stringify(artifact));
    this.artifacts.set(id, artifact);
  }
  removeSession(session: string): void {
    for (const [id, artifact] of this.artifacts) if (artifact.session === session) {
      rmSync(path.join(this.directory, `${id}.json`), { force: true });
      this.artifacts.delete(id);
      this.legacy.delete(id);
    }
    for (const key of this.owned.keys()) if (JSON.parse(key)[0] === session) this.owned.delete(key);
    if (this.canCollect && lstatSync(this.blobs).isDirectory()) {
      const used = new Set<string>();
      for (const artifact of this.artifacts.values()) for (const ref of Object.values(artifact.files)) used.add(ref.hash);
      for (const owned of this.owned.values()) for (const ref of owned.values()) used.add(ref.hash);
      for (const file of readdirSync(this.blobs)) if (HASH.test(file) && !used.has(file)) rmSync(path.join(this.blobs, file), { force: true });
    }
  }

  async read(session: string, id: string, secret: string, asset: string, prefix = ''): Promise<{ bytes: Buffer; extension: string } | undefined> {
    const artifact = this.artifacts.get(id);
    if (!artifact || artifact.session !== session || artifact.secret !== secret || !allowed(asset) || !Object.hasOwn(artifact.files, asset)) return;
    const ref = artifact.files[asset];
    let bytes: Buffer | undefined;
    if (this.legacy.has(id)) {
      const encoded = await readStoredAsync(this.directory, `${id}.json`, MAX_MANIFEST);
      try {
        const raw = encoded && JSON.parse(encoded.toString('utf8'));
        if (typeof raw?.files?.[asset] === 'string') bytes = Buffer.from(raw.files[asset], 'base64');
      } catch { return; }
    } else bytes = await readStoredAsync(this.blobs, ref.hash, MAX_FILE);
    if (!bytes || bytes.length !== ref.size || hash(bytes) !== ref.hash || this.artifacts.get(id) !== artifact) return;
    const extension = path.extname(asset).toLowerCase();
    if (TEXT.has(extension)) {
      const base = `${prefix}/preview/${session}/${id}/${secret}/${artifact.rootPrefix ?? ''}`;
      let text = bytes.toString('utf8');
      // Common root-relative static references stay inside this capability.
      text = text.replace(/((?:\b(?:src|href|poster)\s*=\s*["']|url\(\s*["']?|(?:\bfrom\s*|\bimport\s*\(?\s*|@import\s*)["']))\/(?!\/)/gi, `$1${base}`);
      bytes = Buffer.from(text);
    }
    return { bytes, extension };
  }
}
