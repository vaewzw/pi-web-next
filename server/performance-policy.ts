const MiB = 1024 * 1024;

/** Opt-in at deployment: small machines keep the original lifecycle defaults. */
export function performancePolicy(mode = 'balanced') {
  if (mode !== 'balanced' && mode !== 'high-memory') throw new Error('PI_WEB_PERFORMANCE_MODE must be balanced or high-memory.');
  const high = mode === 'high-memory';
  return {
    mode,
    idleTimeoutMs: (high ? 120 : 15) * 60_000,
    idleSessionLimit: high ? 12 : 2,
    warmProcessBudgetBytes: (high ? 2048 : 512) * MiB,
    minAvailableMemoryBytes: 1024 * MiB,
    prewarmLimit: high ? 4 : 2,
    prewarmTtlMs: (high ? 30 : 10) * 60_000,
    transcriptCacheBytes: (high ? 512 : 16) * MiB,
    transcriptCacheEntries: high ? 64 : 4,
    transcriptCacheTtlMs: (high ? 60 : 20) * 60_000,
    journalLimits: { events: high ? 8192 : 2048, bytes: (high ? 32 : 8) * MiB },
    journalTotalBytes: (high ? 128 : 32) * MiB,
    browserCache: { bytes: (high ? 64 : 24) * MiB, entries: high ? 16 : 8, ttlMs: (high ? 20 : 5) * 60_000 },
  };
}
