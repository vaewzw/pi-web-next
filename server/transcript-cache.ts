import { statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';

type Context = ReturnType<ReturnType<typeof SessionManager.open>['buildSessionContext']>;
interface ModelChoice { provider: unknown; modelId: unknown; assistant?: boolean }
export interface TranscriptProjection { context: Context; models: ModelChoice[]; thinking?: string }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const fingerprint = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

/** Preserve native context construction. Model repair retains only a compact
 * branch projection, never a second copy of tool results or attachment data. */
export function readTranscriptProjection(file: string): TranscriptProjection {
  const manager = SessionManager.open(file);
  const context = manager.buildSessionContext();
  const entries = new Map<string, { parentId?: string; model?: ModelChoice; thinking?: string }>();
  const leaf = manager.getLeafId() ?? undefined;
  // Reuse native parsing for model repair too: one file read, not two.
  for (const parsed of manager.getEntries()) {
    const entry = parsed as unknown as Record<string, unknown>;
    if (typeof entry.id !== 'string') continue;
    let model: ModelChoice | undefined;
    if (entry.type === 'model_change') model = { provider: entry.provider, modelId: entry.modelId };
    else if (entry.type === 'message' && record(entry.message) && entry.message.role === 'assistant') model = { provider: entry.message.provider, modelId: entry.message.model, assistant: true };
    entries.set(entry.id, { parentId: typeof entry.parentId === 'string' ? entry.parentId : undefined, model,
      thinking: entry.type === 'thinking_level_change' && typeof entry.thinkingLevel === 'string' ? entry.thinkingLevel : undefined });
  }
  const branch: NonNullable<ReturnType<typeof entries.get>>[] = [], seen = new Set<string>();
  for (let id = leaf; id && !seen.has(id);) {
    seen.add(id); const entry = entries.get(id); if (!entry) break;
    branch.push(entry); id = entry.parentId;
  }
  const models: ModelChoice[] = []; let thinking: string | undefined;
  for (const entry of branch.reverse()) { if (entry.model) models.push(entry.model); if (entry.thinking !== undefined) thinking = entry.thinking; }
  return { context, models, thinking };
}

/** Private immutable-by-contract values. Callers clone messages before enriching
 * or projecting them. Metadata is checked on EVERY hit (including inode/ctime),
 * so a CLI append, branch change or same-size replacement cannot reuse old data. */
export class TranscriptCache {
  private entries = new Map<string, { key: string; value: TranscriptProjection; bytes: number; expires: number }>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private missReasons = { absent: 0, changed: 0, expired: 0 };
  private skipped = { oversized: 0, changedDuringRead: 0, disabled: 0 };
  private evictions = { budget: 0, expired: 0 };
  constructor(private readonly maxBytes = 16 * 1024 * 1024, private readonly maxEntries = 4,
    private readonly ttlMs = 20 * 60_000, private readonly load = readTranscriptProjection) {}

  read(file: string): TranscriptProjection {
    const name = path.resolve(file);
    let before: BigIntStats;
    try { before = statSync(name, { bigint: true }); } catch (error) { this.delete(name); throw error; }
    if (!before.isFile()) { this.delete(name); throw new Error('Transcript is not a regular file.'); }
    const key = fingerprint(before), cached = this.entries.get(name), now = Date.now();
    if (cached && cached.key === key && cached.expires > now) {
      this.hits++; cached.expires = now + this.ttlMs;
      this.entries.delete(name); this.entries.set(name, cached); return cached.value;
    }
    this.missReasons[!cached ? 'absent' : cached.key !== key ? 'changed' : 'expired']++;
    this.delete(name); this.misses++;
    this.prune();
    const value = this.load(name);
    // Native migration or a concurrent writer can change the file during load.
    // The preview can still be shown, but never certify it for the newer file.
    if (this.maxBytes <= 0 || this.maxEntries <= 0 || this.ttlMs <= 0) { this.skipped.disabled++; return value; }
    if (fingerprint(statSync(name, { bigint: true })) !== key) { this.skipped.changedDuringRead++; return value; }
    const bytes = JSON.stringify(value).length * 2 + 512;
    if (bytes > this.maxBytes) { this.skipped.oversized++; return value; }
    this.entries.set(name, { key, value, bytes, expires: Date.now() + this.ttlMs }); this.bytes += bytes;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
      this.evictions.budget++; this.delete(this.entries.keys().next().value!);
    }
    return value;
  }
  delete(file: string) { const name = path.resolve(file); this.bytes -= this.entries.get(name)?.bytes ?? 0; this.entries.delete(name); }
  clear() { this.entries.clear(); this.bytes = 0; }
  prune() {
    const now = Date.now();
    for (const [name, entry] of this.entries) if (entry.expires <= now) { this.evictions.expired++; this.delete(name); }
  }
  stats() {
    return { entries: this.entries.size, estimatedBytes: this.bytes, maxBytes: this.maxBytes, maxEntries: this.maxEntries,
      ttlMs: this.ttlMs, hits: this.hits, misses: this.misses,
      missReasons: { ...this.missReasons }, skipped: { ...this.skipped }, evictions: { ...this.evictions } };
  }
}
