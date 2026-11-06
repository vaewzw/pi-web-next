import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { access, lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { AgentsDocument, AgentsDocumentScope } from '../shared/web-protocol.js';
import { HttpError } from './errors.js';

export const AGENTS_DOCUMENT_MAX_BYTES = 256 * 1024;
const writes = new Map<string, Promise<void>>();
const conflict = () => new HttpError(409, 'AGENTS.md 已在其他标签页或本地更改，请重新加载后再保存。');
const linkedFile = () => new HttpError(409, 'AGENTS.md 是符号链接，无法在设置中编辑。请先在本地处理该链接。');

interface Snapshot {
  content: string;
  exists: boolean;
  revision: string | null;
  mode: number;
}

function stamp(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.mode}`;
}

/** Bounded synchronous inspection also lets the final version check and rename
 * run together without another request on this server changing the file. */
function snapshot(file: string): Snapshot {
  let initial: BigIntStats;
  try { initial = lstatSync(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: '', exists: false, revision: null, mode: 0o600 };
    throw error;
  }
  if (initial.isSymbolicLink()) throw linkedFile();
  if (!initial.isFile()) throw new HttpError(409, 'AGENTS.md 不是普通文件，无法在设置中编辑。');
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw linkedFile();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw conflict();
    throw error;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || stamp(before) !== stamp(initial)) throw conflict();
    if (before.size > BigInt(AGENTS_DOCUMENT_MAX_BYTES)) throw new HttpError(413, 'AGENTS.md 不能超过 256 KiB。');
    const buffer = Buffer.alloc(AGENTS_DOCUMENT_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length > AGENTS_DOCUMENT_MAX_BYTES) throw new HttpError(413, 'AGENTS.md 不能超过 256 KiB。');
    const after = fstatSync(fd, { bigint: true });
    let current: BigIntStats;
    try { current = lstatSync(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw conflict();
      throw error;
    }
    if (current.isSymbolicLink()) throw linkedFile();
    if (stamp(before) !== stamp(after) || stamp(after) !== stamp(current)) throw conflict();
    const bytes = buffer.subarray(0, length);
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new HttpError(422, 'AGENTS.md 不是有效的 UTF-8 文本，请先在本地转换编码。'); }
    return {
      content, exists: true, mode: Number(after.mode & 0o777n),
      revision: createHash('sha256').update(file).update(stamp(after)).update(bytes).digest('hex'),
    };
  } finally { closeSync(fd); }
}

/** Canonicalize existing parents without creating the global agent directory on
 * a read. A configured directory symlink is resolved; AGENTS.md links are refused. */
async function canonicalDirectory(directory: string): Promise<string> {
  const absolute = path.resolve(directory);
  try {
    const resolved = await realpath(absolute);
    if (!(await stat(resolved)).isDirectory()) throw new HttpError(409, 'AGENTS.md 所在路径不是目录。');
    return resolved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const entry = await lstat(absolute).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw new HttpError(409, 'AGENTS.md 所在目录是失效的符号链接，请先在本地处理。');
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalDirectory(parent), path.basename(absolute));
  }
}

async function precedenceWarning(directory: string, exists: boolean): Promise<string | undefined> {
  async function readable(name: string): Promise<boolean> {
    const candidate = path.join(directory, name);
    try {
      if (!(await stat(candidate)).isFile()) return false;
      await access(candidate, constants.R_OK);
      return true;
    } catch { return false; }
  }
  if (await readable('AGENTS.override.md')) return '同目录的 AGENTS.override.md 优先级更高，Pi 会读取它并忽略此 AGENTS.md。';
  if (!exists) {
    for (const name of ['AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']) {
      if (await readable(name)) return `Pi 当前读取同目录的 ${name}；创建 AGENTS.md 后会优先读取新文件。`;
    }
  }
  return undefined;
}

function document(scope: AgentsDocumentScope, file: string, value: Snapshot, warning?: string): AgentsDocument {
  return { scope, path: file, content: value.content, exists: value.exists, revision: value.revision, ...(warning ? { warning } : {}) };
}

async function filesystemOperation<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw new HttpError(403, '无法访问 AGENTS.md，请检查文件与目录权限。');
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new HttpError(507, '磁盘空间不足，无法保存 AGENTS.md。');
    if (code === 'ENOTDIR' || code === 'EISDIR') throw new HttpError(409, 'AGENTS.md 的文件或目录类型已更改，请重新加载。');
    if (code === 'ELOOP') throw linkedFile();
    throw new HttpError(500, '无法读取或保存 AGENTS.md，请检查本地文件。');
  }
}

export function readAgentsDocument(scope: AgentsDocumentScope, directory: string): Promise<AgentsDocument> {
  return filesystemOperation(async () => {
    const root = await canonicalDirectory(directory);
    const file = path.join(root, 'AGENTS.md');
    const current = snapshot(file);
    return document(scope, file, current, await precedenceWarning(root, current.exists));
  });
}

/** Every server-side writer shares a per-file queue, including multiple registry
 * instances. A stale editor must reload; it can never opt out of the comparison. */
async function serialized<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = writes.get(file);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  writes.set(file, pending);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (writes.get(file) === pending) writes.delete(file);
  }
}

export function writeAgentsDocument(
  scope: AgentsDocumentScope, directory: string, content: unknown, revision: unknown, onCommit?: (file: string) => void,
): Promise<AgentsDocument> {
  return filesystemOperation(async () => {
    if (typeof content !== 'string') throw new HttpError(400, 'AGENTS.md 内容必须是字符串。');
    if (revision !== null && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) throw new HttpError(400, '缺少或无效的 AGENTS.md 版本，请重新加载。');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > AGENTS_DOCUMENT_MAX_BYTES) throw new HttpError(413, 'AGENTS.md 不能超过 256 KiB。');
    if (bytes.toString('utf8') !== content) throw new HttpError(400, 'AGENTS.md 内容必须是有效的 UTF-8 文本。');
    const root = await canonicalDirectory(directory);
    const file = path.join(root, 'AGENTS.md');
    return serialized(file, async () => {
      const before = snapshot(file);
      if (before.revision !== revision) throw conflict();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const temporary = path.join(root, `.AGENTS.md.${randomUUID()}.tmp`);
      let handle;
      let ownsTemporary = false;
      try {
        handle = await open(temporary, 'wx', before.mode);
        ownsTemporary = true;
        await handle.writeFile(bytes);
        await handle.chmod(before.mode);
        await handle.sync();
        await handle.close();
        handle = undefined;
        // Check again after the asynchronous write, immediately before publish.
        // Creating via link is exclusive even if an external editor creates the
        // absent file concurrently; existing files are replaced atomically.
        if (realpathSync(root) !== root || snapshot(file).revision !== revision) throw conflict();
        if (before.exists) { renameSync(temporary, file); ownsTemporary = false; }
        else {
          try { linkSync(temporary, file); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict(); throw error; }
        }
        onCommit?.(file);
        if (ownsTemporary) { unlinkSync(temporary); ownsTemporary = false; }
        const saved = snapshot(file);
        const directoryHandle = await open(root, 'r');
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
        return document(scope, file, saved, await precedenceWarning(root, true));
      } finally {
        await handle?.close();
        if (ownsTemporary) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    });
  });
}

/** Remove only the canonical file, using the same queue and version check as
 * writes. An empty AGENTS.md would still shadow native fallback filenames. */
export function deleteAgentsDocument(
  scope: AgentsDocumentScope, directory: string, revision: unknown, onCommit?: (file: string) => void,
): Promise<AgentsDocument> {
  return filesystemOperation(async () => {
    if (revision !== null && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) throw new HttpError(400, '缺少或无效的 AGENTS.md 版本，请重新加载。');
    const root = await canonicalDirectory(directory);
    const file = path.join(root, 'AGENTS.md');
    return serialized(file, async () => {
      const before = snapshot(file);
      if (before.revision !== revision) throw conflict();
      if (before.exists) {
        if (realpathSync(root) !== root || snapshot(file).revision !== revision) throw conflict();
        unlinkSync(file);
        onCommit?.(file);
        const directoryHandle = await open(root, 'r');
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      }
      const current = snapshot(file);
      return document(scope, file, current, await precedenceWarning(root, current.exists));
    });
  });
}
