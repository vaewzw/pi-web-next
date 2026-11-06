import { lastAssistantOutputIndex } from '../shared/generation-status.js';
import { modelErrorInfo, modelErrorSummary, nativeErrorText } from '../shared/model-errors.js';
import type { JsonObject, SessionMessage } from '../shared/session-state.js';

export interface ModelErrorGroup {
  key: string;
  message: JsonObject;
  count: number;
}

/** Project failures without changing native history. Different request IDs and
 * timings do not turn retries of the same provider failure into extra rows. */
export function replyErrorNotice(entries: SessionMessage[], recovered = false) {
  if (recovered) return null;
  const start = Math.max(0, lastAssistantOutputIndex(entries));
  const groups = new Map<string, ModelErrorGroup>();
  let failures = 0;
  let latest: JsonObject | undefined;
  let cancelled = false;
  for (let index = start; index < entries.length; index++) {
    const message = entries[index].message;
    const raw = nativeErrorText(message);
    if (message.role !== 'assistant' || !raw) continue;
    const info = modelErrorInfo(message);
    if (info.kind === 'cancelled') { cancelled = true; continue; }
    cancelled = false;
    failures++;
    latest = message;
    const key = JSON.stringify([message.provider, message.model, info.kind, info.status, info.code,
      info.kind === 'unknown' ? raw : null]);
    const previous = groups.get(key);
    groups.set(key, { key, message, count: (previous?.count ?? 0) + 1 });
  }
  if (!latest && !cancelled) return null;
  return { groups: [...groups.values()], failures, cancelled,
    summary: latest ? modelErrorSummary(latest) : '请求已取消',
    kind: latest ? modelErrorInfo(latest).kind : 'cancelled' };
}

/** Only suppress a generation banner when its exact error is already attached
 * to this prompt's assistant reply. Other command/extension errors stay visible. */
export function hasInlineModelError(error: JsonObject, entries: SessionMessage[]): boolean {
  if (error.type !== 'auto_retry_end' && !(error.type === 'response' && error.command === 'prompt')) return false;
  const raw = nativeErrorText(error);
  if (!raw) return false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index].message;
    if (message.role === 'user') break;
    if (message.role === 'assistant' && nativeErrorText(message) === raw) return true;
  }
  return false;
}
