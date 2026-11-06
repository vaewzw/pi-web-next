import assert from 'node:assert/strict';
import test from 'node:test';
import { supportsImageInput } from '../shared/model-input.js';

test('image capability requires the native input array, not model names or API types', () => {
  for (const model of [undefined, null, {}, { id: 'gpt-6.1-sol', api: 'openai-responses' },
    { input: ['text'] }, { input: 'image' }, { input: { includes: () => true } }]) {
    assert.equal(supportsImageInput(model), false);
  }
  assert.equal(supportsImageInput({ input: ['text', 'image'] }), true);
});
