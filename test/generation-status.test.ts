import assert from 'node:assert/strict';
import test from 'node:test';
import { generationNotice, hasAssistantOutput, retryStatus, lastAssistantOutputIndex, replyGenerationNotice, hasOnlyThinking } from '../shared/generation-status.js';
import { createSessionState, reduceSessionEvent, type SessionMessage } from '../shared/session-state.js';

function response(stopReason: string, content: unknown, status: SessionMessage['status'] = 'complete'): SessionMessage {
  return { key: 'assistant:1', status, message: { role: 'assistant', stopReason, content }, partialArguments: {}, completedBlocks: {} };
}

test('output exhaustion is visible even when all output was reasoning', () => {
  assert.match(generationNotice(response('length', [{ type: 'thinking', thinking: '分析' }]))!, /没有生成正文/);
  assert.match(generationNotice(response('length', [{ type: 'text', text: '部分答案' }]))!, /内容可能不完整/);
  assert.match(generationNotice(response('length', '部分答案'))!, /内容可能不完整/);
  assert.match(generationNotice(response('length', [{ type: 'toolCall', name: 'write' }]))!, /内容可能不完整/);
});

test('empty terminal success is explained without mistaking tools or active work for a failure', () => {
  assert.match(generationNotice(response('stop', [{ type: 'thinking', thinking: '分析' }]))!, /只返回了思考内容/);
  for (const reason of ['toolUse', 'error', 'aborted']) assert.equal(generationNotice(response(reason, [])), null);
  assert.equal(generationNotice(response('length', [], 'streaming')), null);
  assert.equal(generationNotice(response('stop', [{ type: 'toolCall' }])), null);
  assert.equal(generationNotice(response('stop', [{ type: 'text', text: '答案' }])), null);
});

test('retry status distinguishes backoff from a running retry and survives snapshot restoration', () => {
  let state = reduceSessionEvent(createSessionState(), { type: 'auto_retry_start', attempt: 3, maxAttempts: 5, delayMs: 8000 });
  assert.match(retryStatus(state), /第 3\/5 次.*间隔 8 秒/);
  state = reduceSessionEvent(state, { type: 'message_start', message: { role: 'assistant', timestamp: 1, content: [] } });
  assert.match(retryStatus(state), /正在重新请求模型.*第 3\/5 次/);
  assert.equal(retryStatus(structuredClone(state)), retryStatus(state));
  assert.doesNotMatch(retryStatus(createSessionState()), /undefined|NaN/);
});

test('reply errors remain until real output resumes, including reasoning and tools', () => {
  const failed = response('error', []);
  failed.message.errorMessage = '429 / Request timed out';
  const emptyRetry = response('', [{ type: 'thinking', thinking: '' }], 'streaming');
  assert.equal(lastAssistantOutputIndex([failed, emptyRetry]), -1);
  for (const content of [[{ type: 'thinking', thinking: '分析中' }], [{ type: 'text', text: '答案' }], [{ type: 'toolCall', name: 'read' }], '答案']) {
    const recovered = response('', content, 'streaming');
    assert.equal(lastAssistantOutputIndex([failed, emptyRetry, recovered]), 2);
    assert.equal(lastAssistantOutputIndex(structuredClone([failed, response('stop', content)])), 1);
    // A later error remains visible even if an earlier attempt had output.
    assert.equal(lastAssistantOutputIndex([failed, recovered, failed]), 1);
  }
  // Partial output in the failing message cannot hide that message's own error.
  assert.equal(lastAssistantOutputIndex([response('error', 'partial')]), 0);
});

test('reply notice uses all response content and only the final generation status', () => {
  const empty = response('stop', []);
  const thinking = response('stop', [{ type: 'thinking', thinking: '可见的模型思考' }]);
  const text = response('stop', [{ type: 'text', text: '实际答复' }]);
  assert.match(replyGenerationNotice([empty])!, /暂未收到可展示的回复/);
  assert.match(replyGenerationNotice([thinking, empty])!, /只返回了思考内容/);
  assert.equal(hasOnlyThinking([thinking, empty]), true);
  assert.equal(hasOnlyThinking([thinking, text]), false);
  assert.equal(hasOnlyThinking([empty]), false);
  assert.equal(replyGenerationNotice([text, empty]), null);
  assert.equal(replyGenerationNotice([empty, text]), null);
  assert.equal(replyGenerationNotice([thinking, response('', [], 'streaming')]), null);
  assert.equal(replyGenerationNotice([response('stop', [{ type: 'image', data: 'image' }])]), null);
  assert.equal(replyGenerationNotice([response('length', []), text]), null);
  assert.match(replyGenerationNotice([text, response('length', [])])!, /内容可能不完整/);
});

test('output detection treats exactly the characters String#trim removes as blank', () => {
  for (let code = 0; code < 0x10000; code++) {
    const char = String.fromCharCode(code);
    const expected = Boolean(char.trim());
    assert.equal(hasAssistantOutput({ role: 'assistant', content: [{ type: 'text', text: ` ${char} ` }] }), expected, `U+${code.toString(16)}`);
    assert.equal(hasAssistantOutput({ role: 'assistant', content: char }), expected, `string U+${code.toString(16)}`);
  }
});
