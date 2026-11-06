/**
 * Compatibility entry point for the AGENTS.md settings browser checks.
 * Named profiles replace the single-file editor; both commands use the same
 * checks, including --opening-race-only and the legacy build-path override.
 */
await import('./check-agents-profiles.mjs');
