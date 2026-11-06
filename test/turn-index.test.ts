import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionState, type JsonObject } from '../shared/session-state.js';
import { createTurnIndex, groupTurns, recoveredReplyGroups, turnStart } from '../web/turn-index.js';
import { lastAssistantOutputIndex } from '../shared/generation-status.js';

const user = (timestamp: number): JsonObject => ({ role: 'user', timestamp, content: `ask ${timestamp}` });
const assistant = (timestamp: number): JsonObject => ({ role: 'assistant', timestamp, content: [{ type: 'text', text: 'answer' }] });
const bash = (timestamp: number): JsonObject => ({ role: 'bashExecution', timestamp, command: 'ls', output: '' });

const messages = (raw: JsonObject[]) => createSessionState(raw).messages;

const limited = (timestamp: number): JsonObject => ({ role: 'assistant', timestamp, content: [], stopReason: 'error', errorMessage: '429 rate_limit_exceeded' });
const recoveryCounts = (raw: JsonObject[]) => {
  const all = messages(raw);
  const recoveredAt = lastAssistantOutputIndex(all);
  return groupTurns(all).map(turn => recoveredReplyGroups(turn, recoveredAt, key => all.findIndex(entry => entry.key === key)));
};

test('cross-turn errors recover only after actual assistant output, including restored history', () => {
  const prefix = [user(1), limited(2), user(3)];
  for (const content of [[], [{ type: 'text', text: '  ' }], [{ type: 'thinking', thinking: '' }]]) {
    assert.deepEqual(recoveryCounts([...prefix, { role: 'assistant', timestamp: 4, content }]), [0, 0]);
  }
  for (const content of [
    [{ type: 'text', text: 'resumed' }], [{ type: 'thinking', thinking: 'resumed' }],
    [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }], [{ type: 'image', data: 'fixture' }],
  ]) {
    assert.deepEqual(recoveryCounts([...prefix, { role: 'assistant', timestamp: 4, content }]), [1, 0]);
  }
});

test('new errors after resumed output remain current', () => {
  assert.deepEqual(recoveryCounts([user(1), limited(2), user(3), assistant(4), limited(5)]), [1, 0]);
  assert.deepEqual(recoveryCounts([user(1), limited(2), user(3), { ...assistant(4), stopReason: 'error', errorMessage: '429' }]), [1, 0]);
});

test('resumed output recovers earlier groups separated by standalone tool messages', () => {
  assert.deepEqual(recoveryCounts([user(1), limited(2), bash(3), assistant(4)]), [2]);
  assert.deepEqual(recoveryCounts([user(1), limited(2), bash(3), limited(4)]), [0]);
  const turn = groupTurns(messages([user(1), limited(2)]))[0];
  assert.equal(recoveredReplyGroups(turn, 10, () => -1), 0);
});

test('turns group consecutive assistant messages under one user prompt', () => {
  const turns = groupTurns(messages([user(1), assistant(2), assistant(3), assistant(4), user(5), assistant(6)]));
  assert.equal(turns.length, 2);
  assert.equal(turns[0].user?.key, 'user:1');
  assert.equal(turns[0].groups.length, 1);
  assert.equal(turns[0].groups[0].assistant, true);
  assert.deepEqual(turns[0].groups[0].entries.map(e => e.key), ['assistant:2', 'assistant:3', 'assistant:4']);
  assert.equal(turns[1].user?.key, 'user:5');
  assert.deepEqual(turns[1].groups[0].entries.map(e => e.key), ['assistant:6']);
});

test('non-assistant replies stay their own ungrouped block and leading messages are kept', () => {
  const turns = groupTurns(messages([bash(1), user(2), assistant(3), bash(4), assistant(5)]));
  assert.equal(turns.length, 2);
  // A leading non-user message becomes its own turn so nothing is dropped.
  assert.equal(turns[0].user, null);
  assert.equal(turns[0].groups[0].assistant, false);
  assert.equal(turns[0].groups[0].entries[0].key, 'bashExecution:1');
  assert.deepEqual(turns[1].groups.map(g => g.assistant), [true, false, true]);
  assert.deepEqual(turns[1].groups.map(g => g.entries[0].key), ['assistant:3', 'bashExecution:4', 'assistant:5']);
});

test('a history window never opens inside a turn', () => {
  const all = messages([user(1), assistant(2), assistant(3), user(4), assistant(5)]);
  assert.equal(turnStart(all, 0), 0);
  assert.equal(turnStart(all, 1), 0);
  assert.equal(turnStart(all, 3), 3);
  assert.equal(turnStart(all, 4), 3);
  assert.equal(turnStart(all, 99), 3);
  assert.equal(turnStart([], 0), 0);
});

test('long single turns respect the mount floor while ordinary turns keep their prompt', () => {
  const all = messages([user(1), ...Array.from({ length: 300 }, (_, index) => assistant(index + 2))]);
  assert.equal(turnStart(all, 241, 211), 211);
  assert.equal(turnStart(all, 241), 0, 'explicitly loading all history still includes the prompt');
  const normal = messages([user(1), assistant(2), user(3), assistant(4), assistant(5)]);
  assert.equal(turnStart(normal, 4, 1), 2);
  assert.equal(turnStart([], 0, 0), 0);
});

test('manual "继续" after a 429 remains visible and starts its own turn', () => {
  const limited = (timestamp: number): JsonObject => ({ role: 'assistant', timestamp, content: [], stopReason: 'error', errorMessage: '429 {"error":{"message":"group requests-per-minute limit exceeded","type":"rate_limit_exceeded"},"type":"error"}' });
  const resume = (timestamp: number): JsonObject => ({ role: 'user', timestamp, content: '继续' });
  const all = messages([user(1), limited(2), resume(3), limited(4), resume(5), assistant(6), user(7), assistant(8)]);
  const turns = groupTurns(all);
  assert.equal(turns.length, 4);
  assert.equal(turns[0].groups[0].entries.length, 1);
  assert.equal(turns[1].user?.key, 'user:3');
  assert.equal(turns[2].user?.key, 'user:5');
  assert.equal(turns[2].groups[0].entries[0].key, 'assistant:6');
  assert.equal(turnStart(all, 3), 2);
  assert.equal(turnStart(all, 4), 4);
  assert.equal(turnStart(all, 6), 6);
  // A "继续" the user types after a normal answer is still its own turn.
  assert.equal(groupTurns(messages([user(1), assistant(2), resume(3), assistant(4)])).length, 2);
});

test('streaming preserves completed turns and unrelated reply groups without rereading old content', () => {
  const index = createTurnIndex();
  const initial = messages([user(1), assistant(2), user(3), assistant(4), bash(5), assistant(6)]);
  const before = index.update(initial);
  const historical = before[0];
  const stableReply = before[1].groups[0];
  for (const entry of initial.slice(0, 2)) Object.defineProperty(entry, 'message', {
    get() { throw new Error('streaming reread a completed historical message'); },
  });
  const changed = [...initial.slice(0, -1), messages([assistant(6)])[0]];
  const after = index.update(changed);
  assert.equal(after[0], historical);
  assert.equal(after[1].groups[0], stableReply);
  assert.notEqual(after[1].groups.at(-1), before[1].groups.at(-1));
  assert.equal(before[1].groups.at(-1)?.entries[0], initial.at(-1));
  assert.equal(index.update([...changed]), after);
});

test('turn index handles appends, earlier history, rewrites and truncation like a fresh view', () => {
  const index = createTurnIndex();
  const all = messages([bash(1), user(2), assistant(3), assistant(4), user(5), assistant(6)]);
  const recent = index.update(all, 4);
  const expanded = index.update(all);
  assert.equal(expanded.at(-1), recent[0]);
  assert.deepEqual(expanded, groupTurns(all));
  let current = all;
  for (const next of [
    [...all, ...messages([assistant(7)])],
    [...all, ...messages([user(8), assistant(9)])],
    [...all.slice(0, 2), ...messages([assistant(3)]), ...all.slice(3)],
    all.slice(0, 4), all.slice(0, 2), [], messages([user(100), assistant(101)]),
  ]) {
    current = next;
    assert.deepEqual(index.update(current), groupTurns(current));
  }
});
