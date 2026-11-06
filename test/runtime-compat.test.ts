import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOwn, cloneSessionValue } from '../shared/runtime-compat.js';
import { createSessionState, reduceSessionEvent, serializeState } from '../shared/session-state.js';
import { safeModelErrorInfo } from '../shared/model-errors.js';

function olderWebView(run: () => void) {
  const own = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!;
  const clone = Object.getOwnPropertyDescriptor(globalThis, 'structuredClone')!;
  try {
    Object.defineProperty(Object, 'hasOwn', { ...own, value: undefined });
    Object.defineProperty(globalThis, 'structuredClone', { ...clone, value: undefined });
    run();
  } finally {
    Object.defineProperty(Object, 'hasOwn', own);
    Object.defineProperty(globalThis, 'structuredClone', clone);
  }
}

test('own-property checks work without Object.hasOwn and reject inherited names', () => olderWebView(() => {
  const dictionary = Object.create(null);
  dictionary.constructor = 'own value';
  assert.equal(hasOwn(dictionary, 'constructor'), true);
  assert.equal(hasOwn({}, 'constructor'), false);
  assert.equal(hasOwn({}, '__proto__'), false);
}));

test('fallback clones nested session values without dropping undefined or special keys', () => olderWebView(() => {
  const shared = { text: '草稿', optional: undefined };
  const value = { messages: [shared], alias: shared, extra: JSON.parse('{"__proto__":{"polluted":true}}') };
  const cloned = cloneSessionValue(value);
  assert.deepEqual(cloned, value);
  assert.equal(cloned.messages[0], cloned.alias);
  assert.notEqual(cloned.alias, shared);
  cloned.alias.text = 'new';
  assert.equal(shared.text, '草稿');
  assert.equal(hasOwn(cloned.extra, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(cloned.extra), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
}));

test('opening tool history and applying streamed updates work in an older WebView', () => olderWebView(() => {
  let state = createSessionState([{ role: 'assistant', timestamp: 1, content: [
    { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'README.md' } },
  ] }]);
  state = reduceSessionEvent(state, { type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'README.md' } });
  state = reduceSessionEvent(state, { type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', result: { content: [{ type: 'text', text: 'file contents' }] }, isError: false });
  const snapshot = serializeState(state);
  assert.deepEqual(snapshot, state);
  assert.notEqual(snapshot.tools, state.tools);
  assert.equal(snapshot.tools['read-1'].status, 'complete');
}));

test('provider errors can be rendered without Object.hasOwn', () => olderWebView(() => {
  assert.equal(safeModelErrorInfo({ kind: 'authentication', source: 'native' })?.kind, 'authentication');
  assert.equal(safeModelErrorInfo({ kind: 'constructor', source: 'native' }), undefined);
}));

test('current browsers retain native structured cloning behavior', () => {
  const original = { date: new Date(0), map: new Map([['key', 1]]) };
  const clone = cloneSessionValue(original);
  assert.deepEqual(clone, original);
  assert.notEqual(clone.map, original.map);
});
