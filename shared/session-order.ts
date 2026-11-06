import type { SessionSummary } from './web-protocol.js';

/**
 * Fixed order: newest-created sessions first. Creation time never changes, so
 * running, opening, or messaging a session does not move it in the list.
 * Session file / ID provides a stable tie-breaker.
 */
export function compareSessionActivity(a: SessionSummary, b: SessionSummary): number {
  const created = (session: SessionSummary) => Date.parse(session.createdAt ?? '') || 0;
  return created(b) - created(a) || (a.sessionFile || a.id).localeCompare(b.sessionFile || b.id);
}
