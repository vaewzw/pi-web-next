import type { SessionSummary } from './web-protocol.js';

/** A conversation nobody really started: an empty draft, or a single message
 *  with no reply. Two messages mean a question and an answer, which is real
 *  work and never a cleanup candidate. */
export const STALE_MESSAGE_LIMIT = 1;

export interface StaleOptions {
  /** The conversation on screen is never swept; the user may be typing in it. */
  openId?: string;
}

export function isStaleSession(item: SessionSummary, options: StaleOptions = {}): boolean {
  if (item.busy) return false;
  if (item.messageCount > STALE_MESSAGE_LIMIT) return false;
  const open = options.openId;
  return !open || (item.id !== open && item.runtimeId !== open);
}

/** Cleanup candidates in sidebar order, so the dialog list matches the tree. */
export function staleSessions(sessions: SessionSummary[], options: StaleOptions = {}): SessionSummary[] {
  return sessions.filter(item => isStaleSession(item, options));
}
