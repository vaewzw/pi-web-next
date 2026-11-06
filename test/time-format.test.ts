import assert from 'node:assert/strict';
import test from 'node:test';
import { messageTime } from '../web/time-format.js';

test('message times add the day when it is not today and the year when it is not this year', () => {
  const now = new Date(2026, 9, 25, 9, 30);
  assert.equal(messageTime(new Date(2026, 9, 25, 0, 5).getTime(), now).label, '00:05');
  assert.equal(messageTime(new Date(2026, 9, 24, 23, 59).getTime(), now).label, '10/24 23:59');
  assert.equal(messageTime(new Date(2025, 9, 25, 14, 5).getTime(), now).label, '2025/10/25 14:05');
  const full = messageTime(new Date(2026, 0, 2, 3, 4, 5).getTime(), now);
  assert.equal(full.title, '2026/1/2 03:04:05');
  assert.equal(full.iso, new Date(2026, 0, 2, 3, 4, 5).toISOString());
});
