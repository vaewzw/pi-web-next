import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionState, reduceSessionEvent, type JsonObject, type SessionState } from '../shared/session-state.js';
import { createConversationIndex } from '../web/conversation-index.js';

const assistant = (timestamp: number, content: unknown[] = []): JsonObject => ({ role: 'assistant', timestamp, content });
const tool = (id: string) => ({ type: 'toolCall', id, name: 'read', arguments: {} });
const result = (timestamp: number, id: string): JsonObject => ({ role: 'toolResult', timestamp, toolCallId: id, content: [] });
const delta = (state: SessionState, type: string, data: JsonObject = {}) => reduceSessionEvent(state, {
  type: 'message_update', assistantMessageEvent: { type, contentIndex: 0, ...data },
});

test('conversation index deduplicates results and handles same-length replacements, switching, and compaction', () => {
  const index = createConversationIndex();
  const a = createSessionState([assistant(1, [tool('x')]), result(2, 'x'), result(3, 'orphan')]);
  assert.deepEqual(index.update(a.messages).map(e => e.key), ['assistant:1', 'toolResult:3:orphan']);
  assert.equal(index.indexOf('toolResult:2:x'), -1);
  assert.equal(index.indexOf('toolResult:3:orphan'), 1);
  assert.equal(index.update(a.messages), index.update(a.messages));
  const rewritten = createSessionState([assistant(1), result(2, 'x'), result(3, 'orphan')]);
  assert.equal(index.update(rewritten.messages).length, 3);
  assert.equal(index.update(a.messages).length, 2);
  assert.equal(index.update(createSessionState([assistant(9)]).messages).length, 1);
  assert.equal(index.indexOf('toolResult:3:orphan'), -1);
});

test('batched streaming updates only inspect active content and preserve old visible arrays', () => {
  const index = createConversationIndex();
  const history = Array.from({ length: 5000 }, (_, timestamp) => ({ role: 'user', timestamp, content: 'history' }));
  let state = reduceSessionEvent(createSessionState(history), { type: 'message_start', message: assistant(5001) });
  const oldVisible = index.update(state.messages);
  // Access guards turn an accidental full-history scan into an immediate error.
  for (const entry of state.messages.slice(0, -1)) {
    const message = entry.message;
    Object.defineProperty(entry, 'message', { get() { throw new Error('read historical message'); }, configurable: true });
    // Keys remain readable by the existing reducer's active-entry lookup.
    assert.equal(message.role, 'user');
  }
  state = delta(state, 'text_start');
  state = delta(state, 'text_delta', { delta: 'one' });
  state = delta(state, 'text_delta', { delta: 'two' });
  const nextVisible = index.update(state.messages);
  assert.notEqual(nextVisible, oldVisible);
  assert.equal(nextVisible[0], oldVisible[0]);
  assert.deepEqual(oldVisible.at(-1)?.message.content, []);
  assert.deepEqual(nextVisible.at(-1)?.message.content, [{ type: 'text', text: 'onetwo' }]);
  assert.equal(index.indexOf('assistant:5001'), 5000);
});

test('streaming tool IDs rebuild visibility and cross-message transitions invalidate the fast path', () => {
  const index = createConversationIndex();
  let state = reduceSessionEvent(createSessionState([result(1, 'x')]), { type: 'message_start', message: assistant(2) });
  assert.equal(index.update(state.messages).length, 2);
  state = delta(state, 'toolcall_start', { id: 'x', toolName: 'read' });
  assert.deepEqual(index.update(state.messages).map(e => e.key), ['assistant:2']);
  state = delta(state, 'toolcall_end', { toolCall: tool('different') });
  assert.equal(index.update(state.messages).length, 2);
  state = reduceSessionEvent(state, { type: 'message_end', message: assistant(2, [tool('x')]) });
  state = reduceSessionEvent(state, { type: 'message_start', message: assistant(3) });
  state = delta(state, 'text_delta', { delta: 'done' });
  assert.deepEqual(index.update(state.messages).map(e => e.key), ['assistant:2', 'assistant:3']);
});

test('same-length get_messages replacement between deltas cannot reuse stale history', () => {
  const index = createConversationIndex();
  let state = reduceSessionEvent(createSessionState([assistant(1, [tool('x')]), result(2, 'x')]), {
    type: 'message_start', message: assistant(3),
  });
  state = delta(state, 'text_delta', { delta: 'before' });
  assert.equal(index.update(state.messages).length, 2);
  state = reduceSessionEvent(state, {
    type: 'response', command: 'get_messages', success: true,
    data: { messages: [assistant(1), result(2, 'x')] },
  });
  state = delta(state, 'text_delta', { delta: 'after' });
  assert.equal(state.messages.length, 3);
  assert.equal(index.update(state.messages).length, 3);
  assert.equal(index.indexOf('toolResult:2:x'), 1);
});
