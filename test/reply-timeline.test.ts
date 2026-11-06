import assert from 'node:assert/strict';
import test from 'node:test';
import { compactThinkingTimeline, createReplyTimeline, isBlockStreaming, latestThought, reasoningSteps, replyTimeline } from '../web/reply-timeline.js';
import type { JsonObject, SessionMessage } from '../shared/session-state.js';

function entry(key: string, content: unknown, status: SessionMessage['status'] = 'complete'): SessionMessage {
  return { key, message: { role: 'assistant', content }, status, completedBlocks: {}, partialArguments: {} };
}

test('thinking collects once while tools and answers retain order and source keys', () => {
  const entries = [entry('a', [thinking('first'), text('progress'), tool('one')]),
    entry('b', [thinking('second'), tool('two'), text('final'), thinking('third')], 'streaming')];
  const display = compactThinkingTimeline(replyTimeline(entries));
  assert.deepEqual(display.map(segment => [segment.kind, segment.blocks.map(item => item.key)]), [
    ['thinking', ['a:0', 'b:0', 'b:3']], ['answer', ['a:1']], ['process', ['a:2', 'b:1']], ['answer', ['b:2']],
  ]);
  assert.equal(display[0].key, 'thinking:a:0');
  assert.equal(display[0].blocks.at(-1)?.streaming, true);
  const settled = compactThinkingTimeline(replyTimeline(entries, false));
  assert.deepEqual(settled.map(segment => segment.key), display.map(segment => segment.key));
  assert.ok(settled.every(segment => segment.blocks.every(item => !item.streaming)));
});

test('hidden thinking between serial calls creates one stable tool run across native messages', () => {
  const first = entry('a', [thinking('inspect'), tool('one')]);
  const before = compactThinkingTimeline(replyTimeline([first]));
  const entries = [first, entry('b', [thinking('continue'), tool('two')]), entry('c', [thinking('verify'), tool('three')])];
  const after = compactThinkingTimeline(replyTimeline(entries));
  assert.deepEqual(after.map(segment => segment.kind), ['thinking', 'process']);
  assert.equal(after[1].key, before[1].key);
  assert.deepEqual(after[1].blocks.map(item => item.block.id), ['one', 'two', 'three']);
  assert.deepEqual(after[0].blocks.map(item => item.block.thinking), ['inspect', 'continue', 'verify']);
  assert.deepEqual(entries[0], first);
  const withAnswer = compactThinkingTimeline(replyTimeline([...entries, entry('d', [text('progress'), thinking('next'), tool('four')])]));
  assert.deepEqual(withAnswer.map(segment => segment.kind), ['thinking', 'process', 'answer', 'process']);
});

test('collecting later thinking never moves or reparents earlier tools or answers', () => {
  const initial = [entry('a', [tool('one'), thinking('first'), text('progress')])];
  const before = compactThinkingTimeline(replyTimeline(initial));
  const during = compactThinkingTimeline(replyTimeline([...initial, entry('b', [thinking('second'), tool('two')])]));
  assert.deepEqual(during.slice(0, 3).map(segment => segment.key), before.map(segment => segment.key));
  assert.deepEqual(during.map(segment => segment.kind), ['process', 'thinking', 'answer', 'process']);
  assert.equal(during[1].blocks.length, 2);
  assert.deepEqual(compactThinkingTimeline(replyTimeline([entry('empty', null)])), []);
});

test('live timeline reuses historical segments and invalidates partial args and active transitions', () => {
  const index = createReplyTimeline();
  const first = entry('old', [{ type: 'thinking', thinking: 'done' }, { type: 'text', text: 'progress' }]);
  const live = entry('live', [{ type: 'toolCall', id: 'call', name: 'read' }], 'streaming');
  const initial = index.update([first, live]);
  const changed = { ...live, partialArguments: { 0: '{"path":' } };
  const entries = [first, changed];
  const next = index.update(entries);
  assert.equal(next[0], initial[0]);
  assert.equal(next[1], initial[1]);
  assert.notEqual(next[2], initial[2]);
  assert.deepEqual(next, replyTimeline(entries));
  assert.equal(index.update(entries), next);
  assert.deepEqual(index.update(entries, false), replyTimeline(entries, false));
  assert.deepEqual(index.update([entry('replacement', 'rewritten')]), replyTimeline([entry('replacement', 'rewritten')]));
});
const thinking = (text = 'think'): JsonObject => ({ type: 'thinking', thinking: text });
const text = (value = 'answer'): JsonObject => ({ type: 'text', text: value });
const tool = (id = 'call'): JsonObject => ({ type: 'toolCall', id, name: 'read', arguments: {} });

test('reply segments preserve thinking, text, tool, thinking and final answer order', () => {
  const segments = replyTimeline([
    entry('a', [thinking(), text('progress'), tool()]),
    entry('b', [thinking('next'), text('final')], 'streaming'),
  ]);
  assert.deepEqual(segments.map(segment => [segment.kind, segment.blocks.map(item => item.block.type)]), [
    ['process', ['thinking']], ['answer', ['text']], ['process', ['toolCall', 'thinking']], ['answer', ['text']],
  ]);
  assert.deepEqual(segments.flatMap(segment => segment.blocks.map(item => item.key)), ['a:0', 'a:1', 'a:2', 'b:0', 'b:1']);
  assert.deepEqual(segments.flatMap(segment => segment.blocks.map(item => item.streaming)), [false, false, false, false, true]);
});

test('new phases and completion do not change existing segment or block keys', () => {
  const initial = entry('a', [thinking(), text('progress')], 'streaming');
  const before = replyTimeline([initial]);
  const continued = entry('b', [tool(''), thinking('next')], 'streaming');
  const during = replyTimeline([initial, continued]);
  const completed = replyTimeline([
    { ...initial, status: 'complete' },
    { ...continued, status: 'complete', message: { role: 'assistant', content: [tool('resolved-id'), thinking('next'), text('final')] } },
  ], false);
  assert.deepEqual(during.slice(0, 2).map(segment => segment.key), before.map(segment => segment.key));
  assert.deepEqual(completed.slice(0, 3).map(segment => segment.key), during.map(segment => segment.key));
  assert.deepEqual(completed[2].blocks.map(item => item.key), ['b:0', 'b:1']);
  assert.ok(completed.every(segment => segment.blocks.every(item => !item.streaming)));
});

test('adjacent process blocks merge across native messages but never cross an answer', () => {
  const segments = replyTimeline([entry('a', [thinking()]), entry('b', [tool(), text(), thinking()]), entry('c', [tool('two')])]);
  assert.deepEqual(segments.map(segment => segment.blocks.map(item => item.key)), [['a:0', 'b:0'], ['b:1'], ['b:2', 'c:0']]);
});

test('string content, images and unknown process blocks keep their source order', () => {
  const segments = replyTimeline([entry('a', 'first'), entry('b', [
    { type: 'image', data: 'fixture' }, { type: 'custom', value: 'opaque' }, text('last'),
  ])]);
  assert.deepEqual(segments.map(segment => segment.kind), ['answer', 'process', 'answer']);
  assert.deepEqual(segments.flatMap(segment => segment.blocks.map(item => item.block.type)), ['text', 'image', 'custom', 'text']);
});

test('later blocks end thinking liveness even without a thinking_end event', () => {
  const current = entry('a', [thinking(), text()], 'streaming');
  assert.equal(isBlockStreaming(current, 0), false);
  assert.equal(isBlockStreaming(current, 1), true);
  current.completedBlocks[1] = true;
  assert.equal(isBlockStreaming(current, 1), false);
  assert.equal(isBlockStreaming({ ...current, status: 'complete' }, 0), false);
});

test('settled or stopped turns and previous messages cannot remain live', () => {
  const first = entry('a', [thinking()], 'streaming');
  const second = entry('b', [thinking('next')], 'streaming');
  assert.equal(isBlockStreaming(first, 0, false), false);
  assert.equal(replyTimeline([first, second])[0].blocks[0].streaming, false);
  assert.equal(replyTimeline([first, second])[0].blocks[1].streaming, true);
  assert.ok(replyTimeline([first, second], false)[0].blocks.every(item => !item.streaming));
});

test('snapshot null placeholders and malformed blocks are ignored without losing indices', () => {
  const current = entry('a', [thinking(), null, 'invalid', {}, text()], 'streaming');
  assert.deepEqual(replyTimeline([current]).flatMap(segment => segment.blocks.map(item => item.key)), ['a:0', 'a:4']);
  assert.equal(isBlockStreaming(current, 0), false);
  assert.equal(isBlockStreaming(current, 4), true);
  assert.deepEqual(replyTimeline([entry('empty', null)]), []);
});

test('reasoning steps keep the calls each thought led to; answers end a step', () => {
  const steps = reasoningSteps(replyTimeline([
    entry('a', [thinking('inspect'), tool('one'), tool('two')]),
    entry('b', [thinking('verify'), text('progress'), tool('three')]),
    entry('c', [tool('four'), thinking('wrap up')]),
  ]));
  assert.deepEqual(steps.map(step => [step.block.block.thinking, step.calls.map(call => call.block.id)]),
    [['inspect', ['one', 'two']], ['verify', []], ['wrap up', []]]);
});

test('latest thought covers the running tools but not a started answer or an earlier turn', () => {
  const user = (key: string): SessionMessage => ({ ...entry(key, 'question'), message: { role: 'user', content: 'question' } });
  const result: SessionMessage = { ...entry('r', []), message: { role: 'toolResult', content: [] } };
  assert.equal(latestThought([user('u'), entry('a', [thinking('read config'), tool('one')]), result]), 'read config');
  assert.equal(latestThought([user('u'), entry('a', [thinking('first')]), entry('b', [thinking('second'), tool('two')], 'streaming')]), 'second');
  assert.equal(latestThought([user('u'), entry('a', [thinking('plan'), text('final answer')], 'streaming')]), '');
  assert.equal(latestThought([entry('a', [thinking('old turn')]), user('u'), entry('b', [], 'streaming')]), '');
  assert.equal(latestThought([user('u'), entry('a', [thinking('  ')])]), '');
});
