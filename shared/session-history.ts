import { reduceSessionEvent, type SessionState } from './session-state.js';
import type { Cursor, SessionDetail, SessionOpening } from './web-protocol.js';

export const INITIAL_HISTORY_MESSAGES = 30;

/** Select before cloning/serializing. Keep tool calls paired with their results,
 * plus every running tool, and leave the authoritative history untouched. */
export function windowSessionHistory(state: SessionState, limit: number): SessionState {
  const calls = new Map<string, number>();
  state.messages.forEach((entry, index) => {
    if (Array.isArray(entry.message.content)) for (const block of entry.message.content) {
      if (block?.type === 'toolCall' && typeof block.id === 'string') calls.set(block.id, index);
    }
  });
  const visible = state.messages.flatMap((entry, index) =>
    entry.message.role === 'toolResult' && calls.has(String(entry.message.toolCallId)) ? [] : [index]);
  if (visible.length <= limit) return state;
  let start = visible[visible.length - limit];
  for (let index = state.messages.length - 1; index >= start; index--) {
    const entry = state.messages[index];
    if (entry.message.role === 'toolResult') start = Math.min(start, calls.get(String(entry.message.toolCallId)) ?? start);
  }
  const remaining = visible.filter(index => index < start).length;
  if (!remaining) return state;
  const messages = state.messages.slice(start);
  const keys = new Set(messages.map(entry => entry.key));
  const needed = new Set<string>();
  for (const [id, index] of calls) if (index >= start) needed.add(id);
  for (const entry of messages) if (typeof entry.message.toolCallId === 'string') needed.add(entry.message.toolCallId);
  return {
    ...state, messages, history: { remaining },
    tools: Object.fromEntries(Object.entries(state.tools).filter(([id, tool]) => needed.has(id) || tool.status === 'running')),
    wait: Object.fromEntries(Object.entries(state.wait).filter(([key]) => keys.has(key))),
    turnTimings: Object.fromEntries(Object.entries(state.turnTimings ?? {}).filter(([key, timing]) => keys.has(key)
      || (timing.firstOutputMessageKey !== undefined && keys.has(timing.firstOutputMessageKey))
      || (timing.firstTextMessageKey !== undefined && keys.has(timing.firstTextMessageKey)))),
  };
}

export type HistorySnapshot = SessionDetail['snapshot'];
export type HistoryEvent = { sequence: number; event: Parameters<typeof reduceSessionEvent>[1] };

/** The server validates cached cursors; missing/expired cursors return a snapshot. */
export function applyOpening(opening: SessionOpening, cached?: HistorySnapshot): SessionDetail {
  if (opening.snapshot.type === 'snapshot') return { ...opening, snapshot: opening.snapshot };
  const replay = opening.snapshot;
  if (!cached || cached.cursor.epoch !== replay.cursor.epoch) throw new Error('会话缓存已失效，请重新打开。');
  let state = cached.state;
  let sequence = cached.cursor.sequence;
  for (const entry of replay.events) {
    if (entry.sequence !== sequence + 1) throw new Error('会话更新不连续，请重新打开。');
    state = reduceSessionEvent(state, entry.event); sequence = entry.sequence;
  }
  if (sequence !== replay.cursor.sequence) throw new Error('会话更新不完整，请重新打开。');
  return { ...opening, snapshot: { type: 'snapshot', state, cursor: replay.cursor } };
}

/** Full history arrives while live events continue. Replay only events newer
 * than its capture cursor, so loading older messages cannot roll back a turn. */
export function mergeHistorySnapshot(full: HistorySnapshot, current: Cursor, events: HistoryEvent[]): HistorySnapshot | null {
  if (full.cursor.epoch !== current.epoch) return null;
  if (full.cursor.sequence >= current.sequence) return full;
  let sequence = full.cursor.sequence;
  let state = full.state;
  for (const entry of events) {
    if (entry.sequence <= sequence) continue;
    if (entry.sequence !== sequence + 1) return null;
    state = reduceSessionEvent(state, entry.event); sequence = entry.sequence;
  }
  return sequence === current.sequence ? { ...full, state, cursor: { ...current } } : null;
}
