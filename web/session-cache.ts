import type { SessionDetail } from '../shared/web-protocol.js';

export interface SessionCacheLimits { bytes: number; entries: number; ttlMs: number }
export function browserCacheLimits(policy?: SessionCacheLimits, mobile = false, deviceMemory?: number): SessionCacheLimits {
  const conservative = mobile || (deviceMemory !== undefined && deviceMemory <= 4);
  const fallback = { bytes: 24 * 1024 * 1024, entries: 8, ttlMs: 5 * 60_000 };
  if (!policy || ![policy.bytes, policy.entries, policy.ttlMs].every(value => Number.isSafeInteger(value) && value > 0)) return fallback;
  return conservative ? { bytes: Math.min(policy.bytes, fallback.bytes), entries: Math.min(policy.entries, fallback.entries), ttlMs: Math.min(policy.ttlMs, fallback.ttlMs) } : policy;
}

/** Memory only: no transcripts in persistent browser storage. Cache entries
 * always go through server cursor validation before they become visible. */
export function createSessionCache(maxBytes = 24 * 1024 * 1024, maxEntries = 8, ttlMs = 5 * 60_000) {
  const entries = new Map<string, { detail: SessionDetail; bytes: number; expires: number }>();
  let bytes = 0;
  const remove = (id: string) => { bytes -= entries.get(id)?.bytes ?? 0; entries.delete(id); };
  const trim = () => { while (bytes > maxBytes || entries.size > maxEntries) remove(entries.keys().next().value!); };
  return {
    configure(limits: SessionCacheLimits) {
      if (![limits.bytes, limits.entries, limits.ttlMs].every(value => Number.isSafeInteger(value) && value > 0)) return;
      maxBytes = limits.bytes; maxEntries = limits.entries; ttlMs = limits.ttlMs;
      for (const entry of entries.values()) entry.expires = Math.min(entry.expires, Date.now() + ttlMs);
      trim();
    },
    get(id: string): SessionDetail | undefined {
      const entry = entries.get(id);
      if (!entry) return;
      if (entry.expires <= Date.now()) { remove(id); return; }
      entries.delete(id); entries.set(id, entry);
      return entry.detail;
    },
    set(detail: SessionDetail) {
      remove(detail.session.id);
      // One measurement on leaving a session, never on token updates. UTF-16
      // text storage is bounded conservatively along with the entry count.
      const size = JSON.stringify(detail).length * 2;
      if (size > maxBytes) return;
      entries.set(detail.session.id, { detail, bytes: size, expires: Date.now() + ttlMs }); bytes += size;
      trim();
    },
    delete: remove,
    clear() { entries.clear(); bytes = 0; },
  };
}
