import { createHash, type Hash } from 'node:crypto';
import { createReadStream, type BigIntStats } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { SessionInfo } from '@earendil-works/pi-coding-agent';

function missing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

/** Match native discovery: workspace subdirectories, plus the root for custom stores. */
export async function sessionDirectories(root: string, includeRoot = false): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return [
      ...(includeRoot ? [root] : []),
      ...entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => path.join(root, entry.name)),
    ];
  } catch (error) { if (missing(error)) return []; throw error; }
}

/** Read-only discovery projection for pi 0.84.3. This never opens a SessionManager
 * (which can migrate a transcript), and retains only list/search fields. Keep
 * native parity tests when upgrading pi: all branches count, only user/assistant
 * text is searchable, and activity comes from messages rather than file mtime. */
/** Running projection of one transcript. Folding is line-by-line, so an
 * append-only file can resume from the last complete line instead of
 * re-parsing everything already seen. */
interface InfoFold {
  header?: Record<string, unknown>; invalid: boolean; name?: string; messageCount: number;
  firstMessage: string; lastActivity?: number; texts: string[];
}
const emptyFold = (): InfoFold => ({ invalid: false, messageCount: 0, firstMessage: '', texts: [] });

/** Returns the text it appended to `fold.texts`, if any. */
function foldLine(fold: InfoFold, line: string): string | undefined {
  if (fold.invalid) return;
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return; }
  const entry = record(parsed);
  if (!entry) return;
  if (!fold.header) {
    if (entry.type !== 'session' || typeof entry.id !== 'string') { fold.invalid = true; return; }
    fold.header = entry;
    return;
  }
  if (entry.type === 'session_info') fold.name = typeof entry.name === 'string' ? entry.name.trim() || undefined : undefined;
  if (entry.type !== 'message') return;
  fold.messageCount++;
  const message = record(entry.message);
  if (!message || (message.role !== 'user' && message.role !== 'assistant') || !('content' in message)) return;
  const activity = typeof message.timestamp === 'number' ? message.timestamp : new Date(typeof entry.timestamp === 'string' ? entry.timestamp : NaN).getTime();
  if (Number.isFinite(activity)) fold.lastActivity = Math.max(fold.lastActivity ?? 0, activity);
  const content = message.content;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.map(record).filter(block => block?.type === 'text').map(block => block?.text).join(' ') : '';
  if (!text) return;
  fold.texts.push(text);
  if (!fold.firstMessage && message.role === 'user') fold.firstMessage = text;
  return text;
}

function foldInfo(file: string, fold: InfoFold): SessionInfo | null {
  const header = fold.header;
  if (fold.invalid || !header) return null;
  const created = new Date(typeof header.timestamp === 'string' ? header.timestamp : NaN);
  if (!Number.isFinite(created.getTime())) return null;
  return {
    path: file, id: header.id as string, cwd: typeof header.cwd === 'string' ? header.cwd : '', name: fold.name,
    parentSessionPath: typeof header.parentSession === 'string' ? header.parentSession : undefined,
    created, modified: fold.lastActivity !== undefined && fold.lastActivity > 0 ? new Date(fold.lastActivity) : created,
    messageCount: fold.messageCount, firstMessage: fold.firstMessage || '(no messages)', allMessagesText: fold.texts.join(' '),
  };
}

export async function readSessionInfo(file: string): Promise<SessionInfo | null> {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const fold = emptyFold();
  try {
    for await (const line of lines) {
      foldLine(fold, line);
      if (fold.invalid) return null;
    }
  } finally { lines.close(); input.destroy(); }
  return foldInfo(file, fold);
}

/** Resumable state: `offset` is just past the last complete line; `digest`
 * hashes bytes [0, offset). pi rewrites a transcript in place (same inode) for
 * migrations and label edits, so only a matching hash proves pure appends.
 * Hashing is a fraction of the JSON parsing it replaces. */
interface Resumable { fold: InfoFold; dev: bigint; ino: bigint; offset: number; digest: string }

/** Fold bytes [from, size) of `file` into `fold`. Complete lines are committed;
 * an unterminated last line is applied to the returned info only (pi may still
 * be writing it), and the commit offset stays at its start. */
async function foldTail(file: string, fold: InfoFold, from: number, hash: Hash): Promise<{ info: SessionInfo | null; offset: number; digest: string }> {
  const handle = await open(file, 'r');
  try {
    let offset = from, carry = Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let position = from; ;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const chunk = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let start = 0, newline: number;
      while ((newline = chunk.indexOf(10, start)) !== -1) {
        let end = newline;
        if (end > start && chunk[end - 1] === 13) end--;
        foldLine(fold, chunk.toString('utf8', start, end));
        start = newline + 1;
        if (fold.invalid) return { info: null, offset: 0, digest: '' };
      }
      hash.update(chunk.subarray(0, start));
      offset += start;
      carry = Buffer.from(chunk.subarray(start));
    }
    let info: SessionInfo | null;
    if (carry.length) {
      // Apply the partial line to a shallow copy; `texts` is restored afterwards.
      const partial = { ...fold };
      const added = foldLine(partial, carry.toString('utf8').replace(/\r$/, ''));
      info = foldInfo(file, partial);
      if (added !== undefined) fold.texts.pop();
    } else info = foldInfo(file, fold);
    return { info, offset, digest: hash.digest('hex') };
  } finally { await handle.close(); }
}

/** Hash of bytes [0, prior.offset) if they still match, ready to continue; else undefined. */
async function unchangedPrefix(file: string, prior: Resumable): Promise<Hash | undefined> {
  const hash = createHash('sha1');
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let position = 0; position < prior.offset;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, prior.offset - position), position);
      if (!bytesRead) return undefined;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally { await handle.close(); }
  return hash.copy().digest('hex') === prior.digest ? hash : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function fingerprint(stats: BigIntStats): string {
  // ctime and inode detect same-size rewrites/replacements even if mtime is preserved.
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

interface IndexedFile { fingerprint: string; info: SessionInfo | null; resume?: Resumable }

/** File-granularity index. Reconciliation only stats unchanged transcripts;
 * changed files are streamed once, without storing their JSONL or tool output.
 * Scans are serialized and committed atomically so an older scan cannot restore
 * removed files or overwrite a newer projection after registry invalidation. */
export class SessionFileIndex {
  private files = new Map<string, IndexedFile>();
  private pending: Promise<unknown> = Promise.resolve();

  /** A custom reader (tests, benchmarks) always reads whole files. The default
   * resumes append-only growth, which is how pi writes an active transcript. */
  constructor(private readonly readInfo?: (file: string) => Promise<SessionInfo | null>) {}

  private async read(file: string, stats: BigIntStats, previous: IndexedFile | undefined): Promise<{ info: SessionInfo | null; resume?: Resumable }> {
    if (this.readInfo) return { info: await this.readInfo(file) };
    const prior = previous?.resume;
    let fold = emptyFold(), from = 0, hash: Hash | undefined;
    if (prior && prior.dev === stats.dev && prior.ino === stats.ino && BigInt(prior.offset) <= stats.size
      && (hash = await unchangedPrefix(file, prior))) {
      // Copy: a failed read must not leave the cached fold half-advanced.
      fold = { ...prior.fold, texts: [...prior.fold.texts] };
      from = prior.offset;
    }
    const { info, offset, digest } = await foldTail(file, fold, from, hash ?? createHash('sha1'));
    return { info, resume: info ? { fold, dev: stats.dev, ino: stats.ino, offset, digest } : undefined };
  }

  refresh(directories: readonly string[]): Promise<SessionInfo[]> {
    const roots = [...new Set(directories.map(directory => path.resolve(directory)))];
    const work = this.pending.then(() => this.scan(roots));
    this.pending = work.catch(() => {});
    return work;
  }

  private async scan(directories: string[]): Promise<SessionInfo[]> {
    const paths = new Set<string>();
    for (const directory of directories) {
      try {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.endsWith('.jsonl') && (entry.isFile() || entry.isSymbolicLink())) paths.add(path.join(directory, entry.name));
        }
      } catch (error) { if (!missing(error)) throw error; }
    }
    const next = new Map<string, IndexedFile>();
    const sessions: SessionInfo[] = [];
    const remaining = paths.values();
    // Bound concurrent file descriptors and parsing across all workspace directories.
    const workers = Array.from({ length: Math.min(10, paths.size) }, async () => {
      for (const file of remaining) {
        try {
          const before = await stat(file, { bigint: true });
          if (!before.isFile()) continue;
          const key = fingerprint(before);
          const cached = this.files.get(file);
          if (cached?.fingerprint === key) {
            next.set(file, cached);
            if (cached.info) sessions.push(cached.info);
            continue;
          }
          const { info, resume } = await this.read(file, before, cached);
          const after = await stat(file, { bigint: true });
          // A writer may append/replace a transcript during the read. Its result
          // can be displayed now, but never mark it current for the newer file.
          // The resume point covers only complete lines, so it stays valid.
          if (fingerprint(after) === key) next.set(file, { fingerprint: key, info, resume });
          else if (resume) next.set(file, { fingerprint: '', info, resume });
          if (info) sessions.push(info);
        } catch (error) { if (!missing(error)) throw error; }
      }
    });
    // Let every reader settle before another scan can start, including failures.
    const results = await Promise.allSettled(workers);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
    this.files = next;
    return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime() || a.path.localeCompare(b.path));
  }
}
