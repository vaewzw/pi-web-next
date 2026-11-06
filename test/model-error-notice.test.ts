import assert from 'node:assert/strict';
import test from 'node:test';
import { replyErrorNotice, hasInlineModelError } from '../web/model-error-notice.js';
import { modelErrorSummary } from '../shared/model-errors.js';
import { createSessionState, type SessionMessage } from '../shared/session-state.js';
import { retryStatus } from '../shared/generation-status.js';

const entry = (message: Record<string, unknown>): SessionMessage => ({
  key: String(message.timestamp ?? 1), status: 'complete', partialArguments: {}, completedBlocks: {},
  message: { role: 'assistant', provider: 'provider-a', model: 'fixture', content: [], stopReason: 'error', ...message },
});

test('retries merge despite request IDs and timings; latest details and native history are retained', () => {
  const messages = [1, 2, 3].map(timestamp => entry({ timestamp,
    errorMessage: `429 {"error":"TPM limit exceeded","request_id":"request-${timestamp}"}`,
    webError: { kind: 'rate_limit', source: 'transport', status: 429, elapsedMs: timestamp * 1000 },
  }));
  const before = structuredClone(messages);
  const notice = replyErrorNotice(messages)!;
  assert.equal(notice.failures, 3);
  assert.equal(notice.groups.length, 1);
  assert.equal(notice.groups[0].count, 3);
  assert.match(String(notice.groups[0].message.errorMessage), /request-3/);
  assert.equal(notice.summary, '模型服务限流（HTTP 429）');
  assert.deepEqual(messages, before);
  assert.deepEqual(replyErrorNotice(structuredClone(messages)), notice);
});

test('different providers, failure kinds, and unknown errors retain separate detail groups', () => {
  const messages = [entry({ errorMessage: 'Request timed out.' }),
    entry({ errorMessage: 'Request timed out.', provider: 'provider-b' }),
    entry({ errorMessage: '503 unavailable' }),
    entry({ errorMessage: 'First unusual provider failure' }),
    entry({ errorMessage: 'Second unusual provider failure' })];
  const notice = replyErrorNotice(messages)!;
  assert.equal(notice.groups.length, 5);
  assert.equal(notice.failures, 5);
  assert.equal(notice.summary, '模型请求失败');
  assert.equal(modelErrorSummary({ errorMessage: 'x'.repeat(10000) }).length, 6);
});

test('empty retries keep failures; resumed output clears them; partial failing output remains visible', () => {
  const failed = entry({ errorMessage: 'Request timed out.' });
  const empty: SessionMessage = { ...entry({ stopReason: undefined }), status: 'streaming' };
  assert.equal(replyErrorNotice([failed, empty])?.failures, 1);
  for (const content of ['answer', [{ type: 'thinking', thinking: 'working' }], [{ type: 'toolCall', name: 'read' }]]) {
    const output = entry({ content, stopReason: 'stop' });
    assert.equal(replyErrorNotice([failed, output]), null);
    assert.equal(replyErrorNotice([failed, output, failed])?.failures, 1);
  }
  assert.equal(replyErrorNotice([failed], true), null);
  assert.equal(replyErrorNotice([entry({ content: 'partial', errorMessage: 'Request timed out.' })])?.failures, 1);
});

test('cancellation is a single neutral state, not another failed attempt', () => {
  const cancelled = entry({ stopReason: 'aborted', errorMessage: 'Request aborted' });
  const notice = replyErrorNotice([entry({ errorMessage: 'Request timed out.' }), cancelled])!;
  assert.equal(notice.failures, 1);
  assert.equal(notice.cancelled, true);
  assert.equal(notice.groups.length, 1);
  assert.equal(replyErrorNotice([cancelled])?.failures, 0);
});

test('only matching generation banners from the current prompt are suppressed', () => {
  const failed = entry({ errorMessage: 'Request timed out.' });
  const retry = { type: 'auto_retry_end', finalError: 'Request timed out.' };
  assert.equal(hasInlineModelError(retry, [failed]), true);
  assert.equal(hasInlineModelError({ type: 'response', command: 'prompt', error: 'Request timed out.' }, [failed]), true);
  assert.equal(hasInlineModelError({ type: 'response', command: 'compact', error: 'Request timed out.' }, [failed]), false);
  assert.equal(hasInlineModelError({ ...retry, finalError: 'Different error' }, [failed]), false);
  assert.equal(hasInlineModelError(retry, [failed, entry({ role: 'user', content: 'new prompt' })]), false);
  assert.equal(hasInlineModelError(retry, []), false);
});

test('retry progress keeps attempt and delay without repeating the provider payload', () => {
  const state = createSessionState();
  state.retry = { attempt: 2, maxAttempts: 5, delayMs: 8000, errorMessage: '429 ' + 'provider payload'.repeat(100) };
  assert.equal(retryStatus(state), '等待自动重试（第 2/5 次），本次间隔 8 秒');
  state.activeMessageKey = 'assistant:1';
  assert.equal(retryStatus(state), '正在重新请求模型（第 2/5 次）');
});
