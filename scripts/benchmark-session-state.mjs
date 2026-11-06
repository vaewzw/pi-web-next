// Run with: node --import tsx scripts/benchmark-session-state.mjs
// Compare control/turn events with the former full-snapshot copy strategy.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createSessionState, reduceSessionEvent } from '../shared/session-state.ts';
const messages = Array.from({ length: 300 }, (_, timestamp) => ({ role: 'assistant', timestamp, content: [{ type: 'text', text: `message ${timestamp}\n${'code and tool output\n'.repeat(500)}` }] }));
const initial = createSessionState(messages, { sessionId: 'benchmark' });
const events = [
  { type: 'agent_start' },
  { type: 'queue_update', steering: [], followUp: [] },
  { type: 'message_end', message: messages.at(-1) },
  { type: 'turn_end', message: messages.at(-1), toolResults: [] },
  { type: 'agent_settled' },
];
const iterations = 100;
function measure(fullCopy) {
  let state = initial;
  const started = performance.now();
  for (let round = 0; round < iterations; round++) for (const event of events) {
    state = reduceSessionEvent(fullCopy ? structuredClone(state) : state, event);
  }
  return { milliseconds: performance.now() - started, state };
}
measure(false);
const baseline = measure(true);
const optimized = measure(false);
assert.deepEqual(optimized.state, baseline.state);
console.log(JSON.stringify({ historyMessages: messages.length, historyBytes: Buffer.byteLength(JSON.stringify(initial)), events: iterations * events.length, fullCopyBaselineMs: +baseline.milliseconds.toFixed(2), selectiveCopyMs: +optimized.milliseconds.toFixed(2), speedup: +(baseline.milliseconds / optimized.milliseconds).toFixed(1), note: 'Reducer-only microbenchmark; excludes model, network and browser render time.' }, null, 2));
