import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionState, reduceSessionEvent, type SessionState, type JsonObject } from '../shared/session-state.js';
import { applyOpening, mergeHistorySnapshot, windowSessionHistory } from '../shared/session-history.js';
import { EventJournal } from '../server/event-journal.js';
import { createSessionCache } from '../web/session-cache.js';
import type { SessionDetail } from '../shared/web-protocol.js';

function history() {
  const messages = Array.from({ length: 100 }, (_, timestamp) => ({ role: 'user', timestamp, content: `history-${timestamp}` }));
  return createSessionState(messages);
}

test('initial history window keeps exact recent messages and paired tools without mutating the full state', () => {
  let state = history();
  state = reduceSessionEvent(state, { type: 'message_end', message: { role: 'assistant', timestamp: 101, content: [{ type: 'toolCall', id: 'recent', name: 'read', arguments: { path: 'file' } }] } });
  state = reduceSessionEvent(state, { type: 'message_end', message: { role: 'toolResult', timestamp: 102, toolCallId: 'recent', toolName: 'read', content: [{ type: 'text', text: 'complete output' }] } });
  state.tools.old = { toolCallId: 'old', toolName: 'read', args: {}, result: 'old output'.repeat(10000), status: 'complete' };
  state.tools.running = { toolCallId: 'running', toolName: 'bash', args: {}, result: '', status: 'running' };
  state.wait[state.messages[0].key] = 5;
  state.wait[state.messages.at(-2)!.key] = 25;
  state.turnTimings['user:0'] = { source: 'rpc', rpcStartedAt: 1000, firstTextMs: 5, firstTextMessageKey: 'assistant:old' };
  state.turnTimings['user:90'] = { source: 'rpc', rpcStartedAt: 2000, firstTextMs: 25, firstTextMessageKey: 'assistant:101' };
  const before = structuredClone(state);
  const window = windowSessionHistory(state, 10);
  assert.equal(window.history?.remaining, 91);
  assert.deepEqual(window.messages, state.messages.slice(91));
  assert.deepEqual(window.tools.recent, state.tools.recent);
  assert.deepEqual(window.tools.running, state.tools.running);
  assert.equal(window.tools.old, undefined);
  assert.deepEqual(Object.values(window.wait), [25]);
  assert.deepEqual(Object.keys(window.turnTimings), ['user:90'], 'retain timings for visible assistant messages even if their user message is outside the window');
  assert.deepEqual(state, before);
  assert.ok(JSON.stringify(window).length < JSON.stringify(state).length / 20);
  assert.equal(windowSessionHistory(state, 200), state);
});

test('out-of-order tool completion retains its earlier call and standalone results stay visible', () => {
  let state = createSessionState([{ role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id: 'tool', name: 'read', arguments: {} }] }]);
  for (let timestamp = 2; timestamp < 15; timestamp++) state = reduceSessionEvent(state, { type: 'message_end', message: { role: 'user', timestamp, content: 'message' } });
  state = reduceSessionEvent(state, { type: 'message_end', message: { role: 'toolResult', timestamp: 20, toolCallId: 'tool', content: 'late result' } });
  assert.equal(windowSessionHistory(state, 3), state);
  const standalone = createSessionState([{ role: 'user', timestamp: 1, content: 'old' }, { role: 'toolResult', timestamp: 2, toolCallId: 'external', content: 'standalone' }]);
  assert.equal(windowSessionHistory(standalone, 1).messages[0].message.content, 'standalone');
});

test('native history replacement and branch reset clear the browser-only history marker', () => {
  const partial = windowSessionHistory(history(), 10);
  const full = reduceSessionEvent(partial, { type: 'response', command: 'get_messages', success: true, data: { messages: [{ role: 'user', timestamp: 1000, content: 'replacement' }] } });
  assert.equal(full.history, undefined);
  assert.equal(full.messages.length, 1);
  assert.equal(partial.history?.remaining, 90);
  assert.equal(reduceSessionEvent(partial, { type: 'response', command: 'new_session', success: true, data: { cancelled: false } }).history, undefined);
});

test('cursor-validated cached windows replay deltas, expired cursors replace them with a new window', () => {
  const journal = new EventJournal<SessionState, JsonObject>(history(), reduceSessionEvent, { events: 2, bytes: 1000000 });
  const initial = journal.snapshot(state => windowSessionHistory(state, 10));
  initial.state.messages[0].message.content = 'caller mutation';
  assert.notEqual(journal.snapshot().state.messages[90].message.content, 'caller mutation');
  const cached = journal.snapshot(state => windowSessionHistory(state, 10));
  journal.append({ type: 'message_end', message: { role: 'user', timestamp: 101, content: 'new while away' } });
  const metadata = { session: { id: 'a', cwd: '/', name: 'a', updatedAt: '', messageCount: 100, busy: false }, capabilities: { models: [], commands: [], thinkingLevels: [] } };
  const update = { ...metadata, snapshot: journal.catchUp(cached.cursor) };
  assert.equal(update.snapshot.type, 'replay');
  const opened = applyOpening(update, cached);
  assert.equal(opened.snapshot.state.messages.at(-1)!.message.content, 'new while away');
  assert.equal(opened.snapshot.state.history?.remaining, 90);
  assert.throws(() => applyOpening(update));
  journal.append({ type: 'agent_start' }); journal.append({ type: 'agent_settled' });
  const fallback = journal.catchUp(cached.cursor, state => windowSessionHistory(state, 10));
  assert.equal(fallback.type, 'snapshot');
  assert.equal(applyOpening({ ...metadata, snapshot: fallback }, cached).snapshot.state.history?.remaining, 91);
});

test('loading full history rebases concurrent live messages and rejects gaps or old process epochs', () => {
  const journal = new EventJournal(history(), reduceSessionEvent);
  const full = journal.snapshot();
  const event = journal.append({ type: 'message_end', message: { role: 'assistant', timestamp: 101, content: [{ type: 'text', text: 'new live answer' }] } });
  const current = journal.snapshot();
  assert.deepEqual(mergeHistorySnapshot(full, current.cursor, [event]), current);
  assert.equal(mergeHistorySnapshot(full, current.cursor, []), null);
  assert.equal(mergeHistorySnapshot(full, { epoch: 'new-process', sequence: 0 }, [event]), null);
  assert.deepEqual(mergeHistorySnapshot(current, full.cursor, []), current);
  assert.equal(full.state.messages.length, 100);
});

test('session snapshot cache evicts by size and recency, expires, and can purge deleted/authenticated data', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const cache = createSessionCache(20000, 2, 100);
  const detail = (id: string): SessionDetail => ({ session: { id, name: id, cwd: '/', updatedAt: '', messageCount: 0, busy: false }, capabilities: { models: [], commands: [], thinkingLevels: [] }, snapshot: { type: 'snapshot', cursor: { epoch: id, sequence: 0 }, state: createSessionState() } });
  cache.set(detail('a')); cache.set(detail('b')); cache.get('a'); cache.set(detail('c'));
  assert.equal(cache.get('b'), undefined);
  assert.ok(cache.get('a'));
  cache.delete('a'); assert.equal(cache.get('a'), undefined);
  now += 100; assert.equal(cache.get('c'), undefined);
  const large = detail('large'); large.snapshot.state = history(); cache.set(large);
  assert.equal(cache.get('large'), undefined);
  cache.set(detail('a')); cache.clear(); assert.equal(cache.get('a'), undefined);
});
