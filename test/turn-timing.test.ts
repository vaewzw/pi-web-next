import assert from 'node:assert/strict';
import test from 'node:test';
import { EventJournal } from '../server/event-journal.js';
import { TurnTimingTracker } from '../server/turn-timing.js';
import { createSessionState, reduceSessionEvent, type JsonObject } from '../shared/session-state.js';

const user = (timestamp: number, text: string) => ({ role: 'user', timestamp, content: [{ type: 'text', text }] });
const assistant = (timestamp: number, content: JsonObject[] = [], stopReason = 'stop') => ({ role: 'assistant', timestamp, content, stopReason });
const text = (value: string) => ({ type: 'text', text: value });
const thinking = (value: string) => ({ type: 'thinking', thinking: value });
const start = (message: JsonObject) => ({ type: 'message_start', message });
const end = (message: JsonObject) => ({ type: 'message_end', message });
const delta = (kind: 'text' | 'thinking', value: string, contentIndex = 0) => ({ type: 'message_update', assistantMessageEvent: { type: `${kind}_delta`, contentIndex, delta: value } });

function fixture() {
  let time = 0;
  let wall = 1_700_000_000_000;
  let state = createSessionState();
  const events: JsonObject[] = [];
  const journal = new EventJournal(state, (previous, event: JsonObject) => state = reduceSessionEvent(previous, event));
  const tracker = new TurnTimingTracker(() => state, event => { events.push(event); journal.append(event); }, () => time, () => wall);
  return {
    tracker, journal, events,
    get state() { return state; },
    at(value: number) { time = value; },
    wallAt(value: number) { wall = value; },
    native(event: JsonObject) { tracker.observe(event); journal.append(event); },
    prompt(value = 'request') { return tracker.dispatch({ type: 'prompt', message: value }); },
  };
}

test('native deltas freeze first thinking and first body text before completion, with replayable stages', () => {
  const f = fixture();
  f.at(10); f.prompt();
  f.at(20); f.native(start(user(1, 'request')));
  f.native(end(user(1, 'request')));
  f.at(40); f.native(start(assistant(2)));
  f.native({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
  f.at(70); f.native(delta('thinking', ' \n'));
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, undefined);
  f.at(100); f.native(delta('thinking', 'working'));
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, 90);
  assert.equal(f.state.turnTimings['user:1'].firstOutputKind, 'thinking');
  assert.deepEqual(f.state.wait, {});
  const duringThinking = f.journal.snapshot();
  f.at(300); f.native(delta('text', 'answer', 1));
  assert.equal(f.state.wait['assistant:2'], 290);
  assert.equal(f.state.turnTimings['user:1'].firstTextMs, 290);
  assert.equal(f.state.turnTimings['user:1'].totalMs, undefined);
  assert.equal(duringThinking.state.turnTimings['user:1'].firstTextMs, undefined);
  f.at(2000); f.native(end(assistant(2, [thinking('working'), text('answer')])));
  f.at(2100); f.native({ type: 'agent_end', messages: [assistant(2, [thinking('working'), text('answer')])] });
  assert.equal(f.state.turnTimings['user:1'].totalMs, undefined, 'agent_end may still lead to retry or compaction');
  f.at(2300); f.native({ type: 'agent_settled' });
  assert.deepEqual(f.state.turnTimings['user:1'], {
    source: 'rpc', rpcStartedAt: 1_700_000_000_000, inputObservedMs: 10,
    firstOutputMs: 90, firstOutputKind: 'thinking', firstOutputMessageKey: 'assistant:2',
    firstTextMs: 290, firstTextMessageKey: 'assistant:2', totalMs: 2290, endReason: 'settled',
  });
  assert.equal(f.state.wait['assistant:2'], 290, 'message_end must not turn first-text latency into generation duration');
  const replay = f.journal.catchUp(duringThinking.cursor);
  assert.equal(replay.type, 'replay');
  if (replay.type !== 'replay') return;
  const reconnected = replay.events.reduce((state, entry) => reduceSessionEvent(state, entry.event), duringThinking.state);
  assert.deepEqual(reconnected, f.journal.snapshot().state);
  const completed = reconnected.turnTimings['user:1'];
  const older = reduceSessionEvent(reconnected, f.events[0]);
  assert.deepEqual(older.turnTimings['user:1'], completed, 'a replayed earlier stage cannot roll back a completed timing');
});

test('user messages, tools, empty starts, whitespace and malformed deltas are not model output', () => {
  const f = fixture(); f.prompt();
  f.native(start(user(1, 'request')));
  f.native(start(assistant(2, [{ type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'file' } }])));
  f.at(100);
  f.native({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1, content: 'not a delta' } });
  f.native(delta('text', '\n  ', 1));
  f.native(delta('thinking', ' ', 2));
  f.native(delta('text', 'invalid index', -1));
  f.native({ type: 'message_update', message: user(1, 'request'), assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'user content' } });
  f.native({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: 'tool argument' } });
  f.native({ type: 'tool_execution_start', toolCallId: 'call', toolName: 'read', args: { path: 'file' } });
  f.native({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', result: { content: [text('tool output')] }, isError: false });
  f.native(end({ role: 'toolResult', timestamp: 3, toolCallId: 'call', content: [text('tool output')] }));
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, undefined);
  assert.deepEqual(f.state.wait, {});
  f.at(250); f.native({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: 'end-only answer' } });
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, 250);
  assert.equal(f.state.turnTimings['user:1'].firstTextMs, 250);
  assert.equal(f.state.wait['assistant:2'], 250);
});

test('completion-only and immediate responses are observed without inventing zero waits for silent turns', () => {
  const f = fixture(); f.prompt();
  f.at(300); f.native({ type: 'agent_end', messages: [user(1, 'request'), assistant(2, [text('instant answer')])] });
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, 300);
  assert.equal(f.state.wait['assistant:2'], 300);
  f.native({ type: 'agent_settled' });
  assert.equal(f.state.turnTimings['user:1'].totalMs, 300);
  f.at(1000); f.prompt('silent'); f.native(start(user(3, 'silent')));
  f.at(1300); f.native(end(assistant(4)));
  f.native({ type: 'agent_settled' });
  assert.equal(f.state.turnTimings['user:3'].totalMs, 300);
  assert.equal(f.state.turnTimings['user:3'].firstOutputMs, undefined);
  assert.equal(f.state.turnTimings['user:3'].firstTextMs, undefined);
  assert.equal(f.state.wait['assistant:4'], undefined);
  f.at(2000); f.prompt('new'); f.native(start(user(5, 'new')));
  f.at(2010); f.native(end(assistant(6, [text('finished without start')])));
  assert.equal(f.state.wait['assistant:6'], 10);
});

test('agent retries and post-response compaction retain the original dispatch baseline until settled', () => {
  const f = fixture(); f.prompt(); f.native(start(user(1, 'request')));
  f.native(start(assistant(2)));
  f.at(100); f.native(delta('thinking', 'working'));
  f.at(400); f.native(end(assistant(2, [thinking('working')], 'error')));
  f.native({ type: 'agent_end', willRetry: true, messages: [assistant(2, [thinking('working')], 'error')] });
  f.native({ type: 'auto_retry_start', delayMs: 2000, attempt: 1 });
  f.at(2400); f.native({ type: 'agent_start' });
  f.native(start(user(1, 'request')));
  f.native(start(assistant(3)));
  f.at(2500); f.native(delta('text', 'recovered'));
  assert.equal(f.state.turnTimings['user:1'].firstOutputMs, 100);
  assert.equal(f.state.wait['assistant:3'], 2500);
  f.native(end(assistant(3, [text('recovered')])));
  f.native({ type: 'agent_end', messages: [assistant(3, [text('recovered')])] });
  f.native({ type: 'compaction_start' });
  assert.equal(f.state.turnTimings['user:1'].totalMs, undefined);
  f.at(3000); f.native({ type: 'compaction_end' }); f.native({ type: 'agent_settled' });
  assert.equal(f.state.turnTimings['user:1'].totalMs, 3000);
});

test('queued follow-up and steering inputs do not steal the active wait and are timed when consumed', () => {
  const f = fixture(); f.prompt('original'); f.native(start(user(1, 'original'))); f.native(start(assistant(2)));
  f.at(100); f.native(delta('thinking', 'working'));
  f.at(500); f.tracker.dispatch({ type: 'follow_up', message: 'follow-up' });
  f.at(550); f.tracker.dispatch({ type: 'prompt', message: 'steering', streamingBehavior: 'steer' });
  f.native({ type: 'queue_update', steering: ['steering'], followUp: ['follow-up'] });
  f.at(700); f.native(delta('text', 'original answer', 1));
  assert.equal(f.state.wait['assistant:2'], 700, 'queuing input must not reset the active request to 550 ms');
  f.native(end(assistant(2, [text('original answer')])));
  f.at(1000); f.native(start(user(3, 'steering'))); f.native(start(assistant(4)));
  assert.equal(f.state.turnTimings['user:1'].endReason, 'next_input');
  assert.equal(f.state.turnTimings['user:3'].inputObservedMs, 450);
  f.at(1100); f.native(delta('thinking', 'steering work'));
  f.native({ type: 'agent_end', messages: [user(1, 'original'), assistant(2, [text('original answer')]), user(3, 'steering'), assistant(4, [thinking('steering work')])] });
  assert.equal(f.state.turnTimings['user:3'].firstTextMs, undefined, 'the prior answer in cumulative agent_end is not this input’s answer');
  f.at(1200); f.native(end(assistant(4, [text('steering answer')])));
  assert.equal(f.state.wait['assistant:4'], 650);
  f.at(1300); f.native(start(user(5, 'follow-up'))); f.native(start(assistant(6)));
  f.at(1500); f.native(delta('text', 'follow-up answer'));
  f.at(1600); f.native({ type: 'agent_settled' });
  assert.equal(f.state.wait['assistant:6'], 1000);
  assert.equal(f.state.turnTimings['user:5'].inputObservedMs, 800);
  assert.equal(f.state.turnTimings['user:5'].totalMs, 1100);
  assert.equal(f.state.turnTimings['user:5'].endReason, 'settled');
});

test('rejected requests cannot erase an active baseline, and later unconsumed queued inputs are not answered', () => {
  const f = fixture(); f.prompt(); f.native(start(user(1, 'request'))); f.native(start(assistant(2)));
  f.at(100); const rejected = f.tracker.dispatch({ type: 'follow_up', message: 'rejected' });
  f.tracker.reject(rejected);
  f.at(300); f.native(delta('text', 'active answer'));
  assert.equal(f.state.wait['assistant:2'], 300);
  f.at(400); f.tracker.dispatch({ type: 'follow_up', message: 'queued' });
  f.at(500); f.native({ type: 'agent_settled' });
  f.native(start(assistant(3, [text('unsolicited late output')])));
  assert.equal(f.state.wait['assistant:3'], undefined);
  f.at(1000); f.native(start(user(4, 'queued'))); f.native(start(assistant(5)));
  f.at(1100); f.native(delta('text', 'queued answer'));
  assert.equal(f.state.wait['assistant:5'], 700);
});

test('stop and process exit close only the current timing and discard unconsumed inputs', () => {
  for (const exit of [false, true]) {
    const f = fixture(); f.prompt(); f.native(start(user(1, 'request'))); f.native(start(assistant(2)));
    f.at(100); f.tracker.dispatch({ type: 'steer', message: 'unconsumed' });
    if (!exit) f.tracker.requestStop();
    f.at(200);
    if (exit) f.tracker.finish('process_exit'); else f.native({ type: 'agent_settled' });
    assert.equal(f.state.turnTimings['user:1'].totalMs, 200);
    assert.equal(f.state.turnTimings['user:1'].endReason, exit ? 'process_exit' : 'stopped');
    f.native(start(user(3, 'unconsumed'))); f.native(end(assistant(4, [text('late output')])));
    assert.deepEqual(f.state.wait, {});
    f.tracker.requestStop(); // An idle stop must not mark the next request stopped.
    f.at(1000); f.prompt('fresh'); f.native(start(user(5, 'fresh'))); f.native(start(assistant(6)));
    f.at(1100); f.native(delta('text', 'fresh answer')); f.native({ type: 'agent_settled' });
    assert.equal(f.state.wait['assistant:6'], 100);
    assert.equal(f.state.turnTimings['user:5'].endReason, 'settled');
  }
});

test('a forced stop with unfinished native work waits for process disposal before freezing total time', () => {
  const f = fixture(); f.prompt(); f.native(start(user(1, 'request'))); f.native(start(assistant(2)));
  f.native({ type: 'queue_update', steering: ['queued'], followUp: [] });
  f.at(100); f.tracker.requestStop();
  f.at(200); f.native({ type: 'agent_settled' });
  assert.equal(f.state.turnTimings['user:1'].totalMs, undefined);
  f.at(500); f.tracker.finish('process_exit');
  assert.equal(f.state.turnTimings['user:1'].totalMs, 500);
  assert.equal(f.state.turnTimings['user:1'].endReason, 'stopped');
});

test('accepted session resets clear timing state and pending requests, while cancelled resets preserve the live turn', () => {
  for (const command of ['new_session', 'switch_session', 'fork', 'clone']) {
    const f = fixture(); f.prompt(); f.native(start(user(1, 'request'))); f.native(start(assistant(2)));
    f.at(100); f.native(delta('thinking', 'working'));
    f.native({ type: 'response', command, success: true, data: { cancelled: true } });
    f.at(200); f.native(delta('text', 'answer', 1));
    assert.equal(f.state.wait['assistant:2'], 200);
    f.tracker.dispatch({ type: 'follow_up', message: 'discarded' });
    f.native({ type: 'response', command, success: true, data: { cancelled: false } });
    assert.deepEqual(f.state.turnTimings, {});
    assert.deepEqual(f.state.wait, {});
    f.at(300); f.native(start(user(3, 'discarded'))); f.native(end(assistant(4, [text('late')])));
    assert.deepEqual(f.state.wait, {});
    f.at(1000); const rejected = f.prompt('bad'); f.tracker.reject(rejected);
    f.at(2000); f.prompt('good'); f.native(start(user(5, 'good')));
    f.at(2010); f.native(end(assistant(6, [text('good')])));
    assert.equal(f.state.wait['assistant:6'], 10);
  }
});

test('native session identity changes invalidate the tracker and wall-clock corrections do not distort durations', () => {
  const f = fixture();
  f.native({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'one' } });
  f.prompt(); f.native(start(user(1, 'request'))); f.native(start(assistant(2)));
  f.wallAt(1); f.at(250); f.native(delta('text', 'answer'));
  assert.equal(f.state.wait['assistant:2'], 250);
  assert.equal(f.state.turnTimings['user:1'].rpcStartedAt, 1_700_000_000_000);
  f.native({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'two' } });
  f.at(300); f.native(end(assistant(3, [text('not attributable')])));
  assert.deepEqual(f.state.turnTimings, {});
  assert.deepEqual(f.state.wait, {});
});
