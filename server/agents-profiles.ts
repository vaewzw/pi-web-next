import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { AgentsDocument, AgentsDocumentScope, AgentsProfile, AgentsProfileMutation, AgentsProfiles } from '../shared/web-protocol.js';
import { AGENTS_DOCUMENT_MAX_BYTES, deleteAgentsDocument, readAgentsDocument, writeAgentsDocument } from './agents-document.js';
import { HttpError } from './errors.js';

export const AGENTS_PROFILES_MAX_COUNT = 50;
export const AGENTS_PROFILE_MAX_NAME_LENGTH = 80;
/** Bound the actual JSON on disk, including escaped characters. */
export const AGENTS_PROFILES_MAX_BYTES = 4 * 1024 * 1024;

interface Library {
  version: 1;
  path: string;
  profiles: AgentsProfile[];
  activeId: string | null;
}
interface LibrarySnapshot {
  library?: Library;
  revision: string | null;
}
interface Loaded {
  native: AgentsDocument;
  storageFile: string;
  stored: LibrarySnapshot;
  view: AgentsProfiles;
}

const operations = new Map<string, Promise<void>>();
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const conflict = () => new HttpError(409, 'AGENTS.md 或方案已在其他位置更改，请重新读取后再操作。');
const unsafeStorage = () => new HttpError(409, '方案存储不是普通文件或目录，请先检查服务器上的文件。');
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function validateName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, '方案名称必须是字符串。');
  const name = value.trim();
  if (!name || [...name].length > AGENTS_PROFILE_MAX_NAME_LENGTH || /[\u0000-\u001f\u007f-\u009f]/u.test(name)
    || Buffer.from(name, 'utf8').toString('utf8') !== name) throw new HttpError(400, '方案名称须为 1–80 个字符，不能包含控制字符。');
  return name;
}

function validateContent(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, '方案内容必须是字符串。');
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > AGENTS_DOCUMENT_MAX_BYTES) throw new HttpError(413, '每份方案不能超过 256 KiB。');
  if (bytes.toString('utf8') !== value) throw new HttpError(400, '方案内容必须是有效的 UTF-8 文本。');
  return value;
}

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new HttpError(400, '无效的方案 ID。');
  return value;
}

function mutation(body: unknown): AgentsProfileMutation {
  if (!object(body) || typeof body.action !== 'string') throw new HttpError(400, '缺少有效的方案操作。');
  const fields: Record<string, string[]> = {
    create: ['action', 'revision', 'name', 'content', 'activate'],
    update: ['action', 'revision', 'id', 'name', 'content'],
    delete: ['action', 'revision', 'id'],
    activate: ['action', 'revision', 'id'],
  };
  if (!Object.hasOwn(fields, body.action) || Object.keys(body).some(key => !fields[body.action as string].includes(key))) throw new HttpError(400, '无效的方案操作或请求字段。');
  if (typeof body.revision !== 'string' || !revisionPattern.test(body.revision)) throw new HttpError(400, '缺少或无效的方案版本，请重新读取。');
  const revision = body.revision;
  switch (body.action) {
    case 'create':
      if (body.activate !== undefined && typeof body.activate !== 'boolean') throw new HttpError(400, 'activate 必须为布尔值。');
      return { action: 'create', revision, name: validateName(body.name), content: validateContent(body.content), ...(body.activate === undefined ? {} : { activate: body.activate }) };
    case 'update': return { action: 'update', revision, id: validateId(body.id), name: validateName(body.name), content: validateContent(body.content) };
    case 'delete': return { action: 'delete', revision, id: validateId(body.id) };
    case 'activate': return { action: 'activate', revision, id: body.id === null ? null : validateId(body.id) };
    default: throw new HttpError(400, '无效的方案操作。');
  }
}

function stamp(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`;
}

function parseLibrary(bytes: Buffer, nativePath: string): Library {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (!object(value) || Object.keys(value).some(key => !['version', 'path', 'profiles', 'activeId'].includes(key))
      || value.version !== 1 || value.path !== nativePath || !Array.isArray(value.profiles)
      || value.profiles.length > AGENTS_PROFILES_MAX_COUNT) throw new Error();
    const profiles = value.profiles.map((item: unknown) => {
      if (!object(item) || Object.keys(item).some(key => !['id', 'name', 'content'].includes(key))) throw new Error();
      const profile = { id: validateId(item.id), name: validateName(item.name), content: validateContent(item.content) };
      if (profile.name !== item.name) throw new Error();
      return profile;
    });
    if (new Set(profiles.map(profile => profile.id)).size !== profiles.length) throw new Error();
    if (value.activeId !== null && (typeof value.activeId !== 'string' || !profiles.some(profile => profile.id === value.activeId))) throw new Error();
    return { version: 1, path: nativePath, profiles, activeId: value.activeId as string | null };
  } catch {
    throw new HttpError(422, '保存的方案文件格式无效，已保留原文件；请先修复该文件。');
  }
}

/** Use a bounded, no-follow snapshot for both reads and the final atomic CAS. */
function snapshot(file: string, nativePath: string): LibrarySnapshot {
  let initial: BigIntStats;
  try { initial = lstatSync(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: null };
    throw error;
  }
  if (!initial.isFile() || initial.isSymbolicLink()) throw unsafeStorage();
  if (initial.size > BigInt(AGENTS_PROFILES_MAX_BYTES)) throw new HttpError(413, '方案文件总大小不能超过 4 MiB。');
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw unsafeStorage();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw conflict();
    throw error;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || stamp(before) !== stamp(initial)) throw conflict();
    const buffer = Buffer.alloc(Number(initial.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd, { bigint: true });
    let current: BigIntStats;
    try { current = lstatSync(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw conflict();
      throw error;
    }
    if (!current.isFile() || current.isSymbolicLink()) throw unsafeStorage();
    if (stamp(before) !== stamp(after) || stamp(after) !== stamp(current) || BigInt(length) !== after.size) throw conflict();
    const bytes = buffer.subarray(0, length);
    return {
      library: parseLibrary(bytes, nativePath),
      revision: createHash('sha256').update(file).update(stamp(after)).update(bytes).digest('hex'),
    };
  } finally { closeSync(fd); }
}

/** Resolve existing parents without creating a directory during GET. */
async function storageRoot(directory: string): Promise<string> {
  try {
    const resolved = await realpath(directory);
    if (!(await stat(resolved)).isDirectory()) throw unsafeStorage();
    return resolved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const entry = await lstat(directory).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw unsafeStorage();
    const parent = path.dirname(directory);
    if (parent === directory) throw error;
    return path.join(await storageRoot(parent), path.basename(directory));
  }
}

function project(native: AgentsDocument, stored: LibrarySnapshot, storageFile: string): AgentsProfiles {
  const profiles = stored.library?.profiles.map(profile => ({ ...profile })) ?? [];
  const expected = stored.library?.activeId ?? null;
  let activeId: string | null = null;
  const warnings = native.warning ? [native.warning] : [];
  if (native.exists) {
    const matching = profiles.find(profile => profile.id === expected && profile.content === native.content)
      ?? profiles.find(profile => profile.content === native.content);
    if (matching) activeId = matching.id;
    else {
      // Stable for this physical file version; never replace a saved alternative.
      let id = `file-${hash(native.revision!)}`;
      for (let suffix = 1; profiles.some(profile => profile.id === id); suffix++) id = `file-${hash(`${native.revision}:${suffix}`)}`;
      const baseName = stored.library ? '本地文件内容' : '当前 AGENTS.md';
      let name = baseName;
      for (let suffix = 2; profiles.some(profile => profile.name === name); suffix++) name = `${baseName}（${suffix}）`;
      profiles.push({ id, name, content: native.content });
      activeId = id;
      warnings.push(stored.library
        ? '检测到本地修改的 AGENTS.md，当前文件内容已单独显示；原有方案仍保留。'
        : '检测到已有 AGENTS.md，当前内容已作为方案显示；操作后会一并保存。');
    }
    if (matching && stored.library && activeId !== expected) warnings.push('AGENTS.md 与上次启用的方案不同，已按当前文件内容显示。');
  } else if (expected !== null) warnings.push('AGENTS.md 当前不存在，尚未启用任何方案；已保存的方案仍保留。');
  return {
    scope: native.scope, path: native.path, profiles, activeId,
    revision: hash(JSON.stringify([native.path, storageFile, stored.revision, native.revision])),
    ...(warnings.length ? { warning: warnings.join('\n') } : {}),
  };
}

async function serialized<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = operations.get(file);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  operations.set(file, pending);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (operations.get(file) === pending) operations.delete(file);
  }
}

async function filesystemOperation<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw new HttpError(403, '无法访问方案文件，请检查文件与目录权限。');
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpError(507, '磁盘空间不足，无法保存方案。');
    if (code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP') throw unsafeStorage();
    throw new HttpError(500, '无法读取或保存方案，请检查本地文件。');
  }
}

/** Named alternatives share one library per canonical AGENTS.md path, even if
 * that directory is used under both the global and project scopes. */
export class AgentsProfileStore {
  private readonly directory: string;

  constructor(storageDirectory: string) { this.directory = path.resolve(storageDirectory); }

  private async load(scope: AgentsDocumentScope, directory: string, expectedPath?: string): Promise<Loaded> {
    const native = await readAgentsDocument(scope, directory);
    if (expectedPath && native.path !== expectedPath) throw conflict();
    const storageFile = path.join(await storageRoot(this.directory), `${hash(native.path)}.json`);
    const stored = snapshot(storageFile, native.path);
    return { native, storageFile, stored, view: project(native, stored, storageFile) };
  }

  read(scope: AgentsDocumentScope, directory: string): Promise<AgentsProfiles> {
    return filesystemOperation(async () => {
      if (scope !== 'global' && scope !== 'project') throw new HttpError(400, '无效的 AGENTS.md 作用范围。');
      const native = await readAgentsDocument(scope, directory);
      return serialized(native.path, async () => (await this.load(scope, directory, native.path)).view);
    });
  }

  mutate(scope: AgentsDocumentScope, directory: string, body: Record<string, unknown>, onCommit?: (file: string) => void): Promise<AgentsProfiles> {
    return filesystemOperation(async () => {
      if (scope !== 'global' && scope !== 'project') throw new HttpError(400, '无效的 AGENTS.md 作用范围。');
      const request = mutation(body);
      const native = await readAgentsDocument(scope, directory);
      return serialized(native.path, async () => {
        const current = await this.load(scope, directory, native.path);
        if (current.view.revision !== request.revision) throw conflict();
        // Import a displayed external/legacy file before replacing or disabling
        // it. Unrelated saved alternatives are never reconstructed from AGENTS.md.
        const next: Library = {
          version: 1, path: current.native.path,
          profiles: current.view.profiles.map(profile => ({ ...profile })), activeId: current.view.activeId,
        };
        if (request.action === 'create') {
          const profile = { id: randomUUID(), name: request.name, content: request.content };
          next.profiles.push(profile);
          if (request.activate) next.activeId = profile.id;
        } else if (request.action === 'activate' && request.id === null) next.activeId = null;
        else {
          const index = next.profiles.findIndex(profile => profile.id === request.id);
          if (index < 0) throw new HttpError(404, '方案不存在，请重新读取。');
          if (request.action === 'update') next.profiles[index] = { id: request.id, name: request.name, content: request.content };
          else if (request.action === 'activate') next.activeId = request.id;
          else {
            next.profiles.splice(index, 1);
            if (next.activeId === request.id) next.activeId = null;
          }
        }
        if (next.profiles.length > AGENTS_PROFILES_MAX_COUNT) throw new HttpError(413, '最多保存 50 份方案，请先删除不再需要的方案。');
        const bytes = Buffer.from(JSON.stringify(next), 'utf8');
        if (bytes.length > AGENTS_PROFILES_MAX_BYTES) throw new HttpError(413, '方案文件总大小不能超过 4 MiB，请缩短或删除不再需要的方案。');
        const saved = await this.save(current, bytes, scope, directory);
        const active = next.profiles.find(profile => profile.id === next.activeId);
        const root = path.dirname(current.native.path);
        let applied = current.native;
        // Metadata commits first. If the native CAS/fsync fails, every desired
        // profile is already durable and GET reconciles against the actual file.
        // A later request can retry without overwriting unseen external edits.
        if (active && (!current.native.exists || current.native.content !== active.content)) {
          applied = await writeAgentsDocument(scope, root, active.content, current.native.revision, onCommit);
        } else if (!active && current.native.exists) {
          applied = await deleteAgentsDocument(scope, root, current.native.revision, onCommit);
        }
        const result = await this.load(scope, directory, current.native.path);
        // Inactive edits also cover the native version. Do not acknowledge an
        // unseen external change just because this operation did not write it.
        if (result.stored.revision !== saved.revision || result.native.revision !== applied.revision
          || (active ? !result.native.exists || result.native.content !== active.content : result.native.exists)) throw conflict();
        return result.view;
      });
    });
  }

  private async save(current: Loaded, bytes: Buffer, scope: AgentsDocumentScope, directory: string): Promise<LibrarySnapshot> {
    const root = path.dirname(current.storageFile);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = path.join(root, `.${path.basename(current.storageFile)}.${randomUUID()}.tmp`);
    let handle;
    let ownsTemporary = false;
    try {
      handle = await open(temporary, 'wx', 0o600);
      ownsTemporary = true;
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      const native = await readAgentsDocument(scope, directory);
      if (native.path !== current.native.path || native.revision !== current.native.revision) throw conflict();
      if (realpathSync(root) !== root || snapshot(current.storageFile, native.path).revision !== current.stored.revision) throw conflict();
      if (current.stored.library) { renameSync(temporary, current.storageFile); ownsTemporary = false; }
      else {
        try { linkSync(temporary, current.storageFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict(); throw error; }
      }
      if (ownsTemporary) { unlinkSync(temporary); ownsTemporary = false; }
      const saved = snapshot(current.storageFile, native.path);
      if (JSON.stringify(saved.library) !== bytes.toString('utf8')) throw conflict();
      const directoryHandle = await open(root, 'r');
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      return saved;
    } finally {
      await handle?.close();
      if (ownsTemporary) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}
