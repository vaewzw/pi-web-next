import { messageStreamVersion, type SessionMessage } from '../shared/session-state.js';

function toolIds(entry: SessionMessage): Set<string> {
  const ids = new Set<string>();
  if (Array.isArray(entry.message.content)) for (const block of entry.message.content) {
    if (block && typeof block === 'object' && block.type === 'toolCall' && typeof block.id === 'string' && block.id) ids.add(block.id);
  }
  return ids;
}

function sameIds(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every(id => right.has(id));
}

/** Per-conversation derived view. Only a reducer-proven streaming change can
 * reuse the index: arbitrary snapshots, same-length rewrites, and session
 * switches always rebuild. No old transcripts are retained in a cache chain. */
export function createConversationIndex() {
  let previous: SessionMessage[] | undefined;
  let visible: SessionMessage[] = [];
  let positions: number[] = [];
  let keyPositions = new Map<string, number>();

  return {
    indexOf(key: string): number { return keyPositions.get(key) ?? -1; },
    update(messages: SessionMessage[]): SessionMessage[] {
      if (messages === previous) return visible;
      const before = previous && messageStreamVersion(previous);
      const after = messageStreamVersion(messages);
      if (previous && before && after && before.token === after.token && messages.length === previous.length) {
        const index = after.index;
        const oldEntry = previous[index];
        const entry = messages[index];
        // A changed tool ID can also affect a result elsewhere in history.
        // Only that structural change needs a new visibility pass.
        if (entry.key === oldEntry.key && entry.message.role === oldEntry.message.role && entry.message.toolCallId === oldEntry.message.toolCallId
          && sameIds(toolIds(entry), toolIds(oldEntry))) {
          const position = positions[index];
          if (position >= 0) {
            visible = visible.slice();
            visible[position] = entry;
          }
          previous = messages;
          return visible;
        }
      }

      const seen = new Set<string>();
      for (const entry of messages) for (const id of toolIds(entry)) seen.add(id);
      const next: SessionMessage[] = [];
      keyPositions = new Map();
      positions = messages.map(entry => {
        if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string' && seen.has(entry.message.toolCallId)) return -1;
        next.push(entry);
        if (!keyPositions.has(entry.key)) keyPositions.set(entry.key, next.length - 1);
        return next.length - 1;
      });
      previous = messages;
      visible = next;
      return visible;
    },
  };
}
