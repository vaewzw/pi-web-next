import type { SessionMessage } from './session-state.js';

/** Provider rate limits (HTTP 429 / requests-per-minute). Other transient
 *  errors keep pi's native backoff retry. */
export function isRateLimitError(message: unknown): boolean {
  if (typeof message !== 'string' || !message) return false;
  return /\b429\b|rate[ _-]?limit|too many requests|requests[ -]per[ -]minute/i.test(message);
}

/** An assistant message that ended because the provider rate-limited it. */
export function isRateLimitedReply(entry: SessionMessage | undefined): boolean {
  const message = entry?.message;
  return !!message && message.role === 'assistant' && message.stopReason === 'error' && isRateLimitError(message.errorMessage);
}

