import assert from 'node:assert/strict';
import test from 'node:test';
import { tokensK } from '../web/token-format.js';

test('token counts render as K units matching the configured window', () => {
  // A 256K window must read back as the number the user configured.
  assert.equal(tokensK(262144), '256K');
  assert.equal(tokensK(131072), '128K');
  assert.equal(tokensK(1048576), '1,024K');
  assert.equal(tokensK(1000000), '977K');
});

test('small counts keep one decimal and large ones drop it', () => {
  assert.equal(tokensK(1024), '1K');
  assert.equal(tokensK(1536), '1.5K');
  assert.equal(tokensK(45000), '43.9K');
  assert.equal(tokensK(102400), '100K');
  assert.equal(tokensK(150000), '146K');
});

test('degenerate counts stay readable instead of showing 0K or NaN', () => {
  assert.equal(tokensK(0), '0K');
  assert.equal(tokensK(-5), '0K');
  assert.equal(tokensK(Number.NaN), '0K');
  assert.equal(tokensK(50), '<0.1K');
});
