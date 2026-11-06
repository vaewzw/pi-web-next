import assert from 'node:assert/strict';
import test from 'node:test';
import { EventJournal } from '../server/event-journal.js';

const create = (limits?: { events: number; bytes: number }) => new EventJournal(
  { text: '' }, (state, event: { delta: string }) => ({ text: state.text + event.delta }), limits,
);

test('reconnect applies only deltas after an atomic snapshot cursor', () => {
  const journal = create();
  journal.append({ delta: '你好' });
  const first = journal.snapshot();
  journal.append({ delta: '，' });
  journal.append({ delta: 'pi' });
  const resume = journal.catchUp(first.cursor);
  assert.equal(resume.type, 'replay');
  if (resume.type !== 'replay') return;
  assert.deepEqual(resume.events.map((entry) => entry.sequence), [2, 3]);
  assert.equal(first.state.text + resume.events.map((entry) => entry.event.delta).join(''), '你好，pi');
  assert.equal(journal.snapshot().state.text, '你好，pi');
  assert.deepEqual(journal.catchUp(resume.cursor), { type: 'replay', cursor: resume.cursor, events: [] });
});

test('expired or foreign cursors fall back to complete current state', () => {
  const journal = create({ events: 2, bytes: 1024 });
  const old = journal.snapshot();
  journal.append({ delta: 'a' });
  journal.append({ delta: 'b' });
  journal.append({ delta: 'c' });
  assert.equal(journal.catchUp(old.cursor).type, 'snapshot');
  assert.equal(journal.catchUp({ ...old.cursor, sequence: 1 }).type, 'replay');
  assert.equal(journal.catchUp(create().snapshot().cursor).type, 'snapshot');
  assert.equal(journal.catchUp({ ...old.cursor, sequence: 99 }).type, 'snapshot');
  assert.equal(journal.catchUp({ ...old.cursor, sequence: NaN }).type, 'snapshot');
  assert.equal(journal.snapshot().state.text, 'abc');
});

test('large tool payload evicts replay data without dropping the live snapshot', () => {
  const journal = create({ events: 20, bytes: 32 });
  const old = journal.snapshot();
  journal.append({ delta: '工具结果'.repeat(100) });
  const resume = journal.catchUp(old.cursor);
  assert.equal(resume.type, 'snapshot');
  if (resume.type === 'snapshot') assert.equal(resume.state.text, '工具结果'.repeat(100));
});

test('returned state and events cannot mutate journal history', () => {
  const journal = create();
  const old = journal.snapshot();
  const incoming = { delta: 'original' };
  const emitted = journal.append(incoming);
  incoming.delta = 'changed';
  emitted.event.delta = 'changed';
  const snapshot = journal.snapshot();
  snapshot.state.text = 'changed';
  const resume = journal.catchUp(old.cursor);
  assert.equal(resume.type, 'replay');
  if (resume.type !== 'replay') return;
  assert.equal(resume.events[0].event.delta, 'original');
  resume.events[0].event.delta = 'changed';
  assert.equal(journal.snapshot().state.text, 'original');
});

test('native baseline replacement invalidates old cursors, even at the previous head', () => {
  const journal = create();
  journal.append({ delta: 'before compaction' });
  const before = journal.snapshot();
  journal.replaceState({ text: 'native summary' });
  assert.equal(journal.catchUp(before.cursor).type, 'snapshot');
  journal.append({ delta: ' and continuation' });
  assert.equal(journal.catchUp(before.cursor).type, 'snapshot');
  assert.equal(journal.snapshot().state.text, 'native summary and continuation');
});

test('a reducer failure does not consume a sequence or corrupt prior history', () => {
  const journal = new EventJournal(0, (state, value: number) => {
    if (value < 0) throw new Error('Invalid event');
    return state + value;
  });
  journal.append(2);
  assert.throws(() => journal.append(-1), /Invalid event/);
  assert.equal(journal.append(3).sequence, 2);
  assert.equal(journal.snapshot().state, 5);
});
