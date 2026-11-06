import type { SessionMessage } from '../shared/session-state.js';

/** One user prompt and everything the assistant produced for it. Consecutive
 *  assistant messages (thinking + tool calls + answer) collapse into a single
 *  reply block so a turn shows one header instead of one per native message. */
export interface ReplyGroup {
  key: string;
  /** True when the group is a run of consecutive assistant messages. */
  assistant: boolean;
  entries: SessionMessage[];
}

export interface Turn {
  key: string;
  user: SessionMessage | null;
  groups: ReplyGroup[];
}

/** Earlier reply groups recover even across a manually submitted continuation.
 * Pass only the changed prefix count to memoized rows, not the whole transcript. */
export function recoveredReplyGroups(turn: Turn, outputIndex: number, indexOf: (key: string) => number): number {
  let count = 0;
  for (const group of turn.groups) {
    const end = indexOf(group.entries[group.entries.length - 1].key);
    if (end < 0 || end >= outputIndex) break;
    count++;
  }
  return count;
}

function roleOf(entry: SessionMessage): string {
  return typeof entry.message.role === 'string' ? entry.message.role : '';
}

/** Group the visible transcript into turns. Messages before the first user
 *  prompt form their own leading turn so nothing is dropped. */
export function groupTurns(messages: SessionMessage[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  for (const entry of messages) {
    const role = roleOf(entry);
    if (role === 'user' || !current) {
      current = { key: entry.key, user: role === 'user' ? entry : null, groups: [] };
      turns.push(current);
      if (role === 'user') continue;
    }
    if (role === 'assistant') {
      const last = current.groups[current.groups.length - 1];
      if (last?.assistant) last.entries.push(entry);
      else current.groups.push({ key: entry.key, assistant: true, entries: [entry] });
    } else {
      current.groups.push({ key: entry.key, assistant: false, entries: [entry] });
    }
  }
  return turns;
}

function reuseTurn(next: Turn, previous: Turn | undefined): Turn {
  if (!previous) return next;
  const groups = new Map(previous.groups.map(group => [group.key, group]));
  next.groups = next.groups.map(group => {
    const old = groups.get(group.key);
    return old?.assistant === group.assistant && old.entries.length === group.entries.length
      && old.entries.every((entry, index) => entry === group.entries[index]) ? old : group;
  });
  return previous.user === next.user && previous.groups.length === next.groups.length
    && previous.groups.every((group, index) => group === next.groups[index]) ? previous : next;
}

/** Keep completed turns and reply groups referentially stable. Streaming only
 * regroups the changed turn and what follows it; reading earlier history or an
 * authoritative rewrite may rebuild the index, but still reuses unchanged rows.
 * Only the immediately preceding view is retained, with no cache of old states.
 */
export function createTurnIndex() {
  let previous: SessionMessage[] = [];
  let previousStart = 0;
  let turns: Turn[] = [];
  let starts: number[] = [];
  let positions: number[] = [];
  return {
    update(messages: SessionMessage[], start = 0): Turn[] {
      if (messages === previous && start === previousStart) return turns;
      const length = messages.length - start;
      const previousLength = previous.length - previousStart;
      let same = 0;
      while (same < Math.min(length, previousLength) && messages[start + same] === previous[previousStart + same]) same++;
      if (same === length && same === previousLength) {
        previous = messages; previousStart = start;
        return turns;
      }
      // Revisit the last existing turn on append: new assistant messages may
      // belong to its reply group, whereas a new user starts a separate turn.
      const keep = positions[Math.min(same, previousLength - 1)] ?? 0;
      const from = starts[keep] ?? 0;
      const old = new Map(turns.slice(keep).map(turn => [turn.key, turn]));
      const tail = groupTurns(messages.slice(start + from)).map(turn => reuseTurn(turn, old.get(turn.key)));
      turns = [...turns.slice(0, keep), ...tail];
      starts = starts.slice(0, keep);
      positions = positions.slice(0, from);
      let offset = from;
      for (let index = keep; index < turns.length; index++) {
        starts.push(offset);
        const size = (turns[index].user ? 1 : 0) + turns[index].groups.reduce((total, group) => total + group.entries.length, 0);
        for (let count = 0; count < size; count++) positions[offset++] = index;
      }
      previous = messages; previousStart = start;
      return turns;
    },
  };
}

/** Prefer the owning prompt, stopping at an optional history-window floor so
 * an unusually long turn cannot force an unbounded initial mount. */
export function turnStart(messages: SessionMessage[], index: number, floor = 0): number {
  let start = Math.max(0, index);
  while (start > Math.max(0, floor) && messages[start]?.message.role !== 'user') start--;
  return start;
}
