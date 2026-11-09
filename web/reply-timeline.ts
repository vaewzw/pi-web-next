import type { JsonObject, SessionMessage } from '../shared/session-state.js';

export interface ReplyBlock {
  key: string;
  entry: SessionMessage;
  index: number;
  block: JsonObject;
  streaming: boolean;
}
export interface ReplySegment {
  key: string;
  kind: 'process' | 'answer' | 'subagents';
  blocks: ReplyBlock[];
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A later block has started a new phase, even if a provider omitted the
 * previous thinking_end. A settled/stopped turn cannot still be thinking. */
export function isBlockStreaming(entry: SessionMessage, index: number, active = true): boolean {
  if (!active || entry.status !== 'streaming' || entry.completedBlocks[index]) return false;
  const content = entry.message.content;
  if (!Array.isArray(content)) return typeof content === 'string' && index === 0;
  for (let next = index + 1; next < content.length; next++) {
    if (object(content[next]) && typeof content[next].type === 'string') return false;
  }
  return object(content[index]) && typeof content[index].type === 'string';
}

/** Keep native message/block order. Only adjacent process blocks share a
 * disclosure; neither new phases nor completion may reparent existing text. */
export function replyTimeline(entries: SessionMessage[], active = true): ReplySegment[] {
  const segments: ReplySegment[] = [];
  for (const [entryIndex, entry] of entries.entries()) {
    const content = entry.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    blocks.forEach((block, index) => {
      if (!object(block) || typeof block.type !== 'string' || !block.type) return;
      const kind = block.type === 'toolCall' && block.name === 'subagent' ? 'subagents' : block.type === 'text' || block.type === 'image' ? 'answer' : 'process';
      const key = `${entry.key}:${index}`;
      const item: ReplyBlock = { key, entry, index, block,
        streaming: entryIndex === entries.length - 1 && isBlockStreaming(entry, index, active) };
      const last = segments[segments.length - 1];
      if (last?.kind === kind) last.blocks.push(item);
      else segments.push({ key, kind, blocks: [item] });
    });
  }
  return segments;
}

/** One disclosure per reply, anchored to the first thinking block. Only
 * reasoning is collected: answers/tools retain source order and stable keys.
 * Hidden reasoning does not break a tool run. Answers/images still form hard
 * boundaries, and the first tool's source key keeps inspected DOM stable. */
export function compactThinkingTimeline(timeline: ReplySegment[]): (ReplySegment | { key: string; kind: 'thinking'; blocks: ReplyBlock[] })[] {
  const result: (ReplySegment | { key: string; kind: 'thinking'; blocks: ReplyBlock[] })[] = [];
  let thinking: { key: string; kind: 'thinking'; blocks: ReplyBlock[] } | undefined;
  let current: ReplySegment | undefined;
  for (const segment of timeline) {
    current = undefined;
    for (const item of segment.blocks) {
      if (item.block.type === 'thinking') {
        if (!thinking) {
          thinking = { key: `thinking:${item.key}`, kind: 'thinking', blocks: [] };
          result.push(thinking);
        }
        thinking.blocks.push(item);
      } else {
        if (!current) {
          current = { key: item.key, kind: segment.kind, blocks: [] };
          result.push(current);
        }
        current.blocks.push(item);
      }
    }
  }
  return result;
}

/** Pair each reasoning block with the tool calls it led to, i.e. the calls
 * after it and before the next reasoning or answer block. Collected reasoning
 * otherwise reads as one undifferentiated blob detached from its actions. */
export function reasoningSteps(timeline: ReplySegment[]): { block: ReplyBlock; calls: ReplyBlock[] }[] {
  const steps: { block: ReplyBlock; calls: ReplyBlock[] }[] = [];
  let current: { block: ReplyBlock; calls: ReplyBlock[] } | undefined;
  for (const segment of timeline) for (const item of segment.blocks) {
    if (item.block.type === 'thinking') { current = { block: item, calls: [] }; steps.push(current); }
    else if (item.block.type === 'toolCall') current?.calls.push(item);
    else current = undefined;
  }
  return steps;
}

/** The current turn's most recent reasoning, for the live status line at the
 * bottom of the conversation. Answer text after it means the model has moved
 * on; tool calls after it do not, since that reasoning explains them. */
export function latestThought(entries: SessionMessage[]): string {
  for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex--) {
    const message = entries[entryIndex].message;
    if (message.role === 'user') return '';
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') { if (content.trim()) return ''; continue; }
    if (!Array.isArray(content)) continue;
    for (let index = content.length - 1; index >= 0; index--) {
      const block = content[index];
      if (!object(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) return '';
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) return block.thinking;
    }
  }
  return '';
}

/** Retain settled segments within a live reply. Entry identity is required:
 * partial arguments and completion metadata may change without block changes.
 * Only the previous projection is held, so old streaming states are released. */
export function createReplyTimeline() {
  let previous: ReplySegment[] = [];
  let previousEntries: SessionMessage[] | undefined;
  let previousActive: boolean | undefined;
  return {
    update(entries: SessionMessage[], active = true): ReplySegment[] {
      if (entries === previousEntries && active === previousActive) return previous;
      const old = new Map(previous.map(segment => [segment.key, segment]));
      const next = replyTimeline(entries, active).map(segment => {
        const candidate = old.get(segment.key);
        return candidate?.kind === segment.kind && candidate.blocks.length === segment.blocks.length
          && candidate.blocks.every((block, index) => {
            const item = segment.blocks[index];
            return block.entry === item.entry && block.index === item.index && block.streaming === item.streaming;
          }) ? candidate : segment;
      });
      previousEntries = entries; previousActive = active; previous = next;
      return next;
    },
  };
}
