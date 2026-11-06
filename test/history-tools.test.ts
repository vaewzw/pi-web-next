import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionState, reduceSessionEvent } from '../shared/session-state.js';

test('native history restores collapsed tool output and arguments without live execution events', () => {
  const messages = [
    { role: 'assistant', timestamp: 100, content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'README.md' } }] },
    { role: 'toolResult', timestamp: 101, toolCallId: 'read-1', toolName: 'read', content: [{ type: 'text', text: 'Saved tool result' }], isError: false },
  ];
  const state = createSessionState(messages);
  assert.equal(state.tools['read-1'].status, 'complete');
  assert.deepEqual(state.tools['read-1'].args, { path: 'README.md' });
  assert.deepEqual(state.tools['read-1'].result, { content: [{ type: 'text', text: 'Saved tool result' }] });
  const hydrated = reduceSessionEvent(createSessionState(), { type: 'response', command: 'get_messages', success: true, data: { messages } });
  assert.deepEqual(hydrated.tools, state.tools);
});

test('historical tool errors stay visible after restarting the web process', () => {
  const state = createSessionState([{ role: 'toolResult', timestamp: 101, toolCallId: '__proto__', toolName: 'bash', content: [{ type: 'text', text: 'Process exited 1' }], isError: true }]);
  assert.equal(state.tools['__proto__'].status, 'error');
  assert.equal(Object.getPrototypeOf(state.tools), Object.prototype);
});
