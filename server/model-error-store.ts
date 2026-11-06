import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyModelError, nativeErrorText, safeModelErrorInfo, type ModelErrorInfo, type ModelHttpFailure } from '../shared/model-errors.js';
import { messageKey, type JsonObject } from '../shared/session-state.js';

const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const LIMIT = 128;

/** Small, content-free sidecar so an identified failure keeps its cause after native transcript hydration. */
export class ModelErrorStore {
  private readonly sessions = new Map<string, Map<string, ModelErrorInfo>>();
  private readonly writes = new Map<string, Promise<void>>();
  constructor(private readonly directory: string) {}

  private file(id: string): string { return path.join(this.directory, createHash('sha256').update(id).digest('hex') + '.json'); }
  private load(id: string): Map<string, ModelErrorInfo> {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    const entries = new Map<string, ModelErrorInfo>();
    try {
      const saved: unknown = JSON.parse(readFileSync(this.file(id), 'utf8'));
      if (object(saved) && saved.version === 1 && Array.isArray(saved.entries)) for (const row of saved.entries.slice(-LIMIT)) {
        if (!Array.isArray(row) || typeof row[0] !== 'string' || row[0].length > 256) continue;
        const info = safeModelErrorInfo(row[1]);
        if (info) entries.set(row[0], info);
      }
    } catch { /* Missing/corrupt optional diagnostics must not prevent a session from opening. */ }
    this.sessions.set(id, entries);
    return entries;
  }

  private save(id: string): void {
    const prior = this.writes.get(id) ?? Promise.resolve();
    const pending = prior.catch(() => {}).then(async () => {
      const entries = this.sessions.get(id);
      if (!entries) return;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const file = this.file(id);
      const temporary = file + '.tmp';
      await writeFile(temporary, JSON.stringify({ version: 1, entries: [...entries] }), { mode: 0o600 });
      await rename(temporary, file);
    });
    this.writes.set(id, pending);
    // Native generation continues if diagnostics storage is unavailable.
    void pending.catch(() => {}).finally(() => { if (this.writes.get(id) === pending) this.writes.delete(id); });
  }

  private message(id: string, value: unknown, live: boolean, getFailure: (since?: number) => ModelHttpFailure | undefined): unknown {
    if (!object(value) || value.role !== 'assistant' || !['error', 'aborted'].includes(String(value.stopReason))) return value;
    const key = messageKey(value);
    if (!key) return value;
    const entries = this.load(id);
    let info = entries.get(key);
    if (live) {
      const transport = typeof value.timestamp === 'number' ? getFailure(value.timestamp) : undefined;
      info = classifyModelError(value, transport);
      entries.delete(key); entries.set(key, info);
      while (entries.size > LIMIT) entries.delete(entries.keys().next().value!);
      this.save(id);
    }
    return info ? { ...value, webError: info } : value;
  }

  enrich(id: string, frame: JsonObject, getFailure: (since?: number) => ModelHttpFailure | undefined): JsonObject {
    const live = frame.type === 'message_end';
    if (object(frame.message)) frame.message = this.message(id, frame.message, live, getFailure);
    if (Array.isArray(frame.messages)) frame.messages = frame.messages.map(value => this.message(id, value, false, getFailure));
    if (frame.type === 'response' && frame.command === 'get_messages' && object(frame.data) && Array.isArray(frame.data.messages)) {
      frame.data.messages = frame.data.messages.map(value => this.message(id, value, false, getFailure));
    }
    if (['auto_retry_start', 'auto_retry_end'].includes(String(frame.type)) && nativeErrorText(frame)) {
      frame.webError = classifyModelError(frame, getFailure());
    }
    return frame;
  }

  async remove(id: string): Promise<void> {
    await this.writes.get(id)?.catch(() => {});
    this.sessions.delete(id);
    await unlink(this.file(id)).catch(() => {});
  }

  async flush(): Promise<void> { await Promise.allSettled([...this.writes.values()]); }
}
