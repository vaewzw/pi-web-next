import assert from 'node:assert/strict';
import test from 'node:test';
import { performancePolicy } from '../server/performance-policy.js';
import { EventJournal, ReplayBudget } from '../server/event-journal.js';
import { browserCacheLimits, createSessionCache } from '../web/session-cache.js';
import { createSessionState } from '../shared/session-state.js';
import type { SessionDetail } from '../shared/web-protocol.js';

const journal = (budget?: ReplayBudget) => new EventJournal(0, (s, e: number) => s + e, { events: 8192, bytes: 1024 * 1024 }, budget);

test('high-memory is opt-in, validates mode, and coordinates both ends of the cache', () => {
  const high = performancePolicy('high-memory'), balanced = performancePolicy();
  assert.equal(balanced.mode, 'balanced'); assert.equal(high.idleTimeoutMs, 120 * 60000);
  assert.equal(high.idleSessionLimit, 12); assert.equal(high.prewarmLimit, 4);
  assert.equal(high.browserCache.ttlMs, 20 * 60000); assert.throws(() => performancePolicy('unbounded'));
  assert.deepEqual(browserCacheLimits(high.browserCache), high.browserCache);
  assert.deepEqual(browserCacheLimits(high.browserCache, true), balanced.browserCache);
  assert.deepEqual(browserCacheLimits(high.browserCache, false, 4), balanced.browserCache);
  assert.deepEqual(browserCacheLimits(), balanced.browserCache);
});

test('shared replay budget evicts the oldest journal but never its authoritative state', () => {
  const budget = new ReplayBudget(400), a = journal(budget), b = journal(budget);
  const oldA = a.snapshot(), oldB = b.snapshot(); a.append(1); a.append(2); b.append(3);
  assert.equal(a.catchUp(oldA.cursor).type, 'snapshot'); assert.equal(a.snapshot().state, 3);
  assert.equal(b.catchUp(oldB.cursor).type, 'replay'); assert.ok(budget.stats().estimatedBytes <= 400);
  const head = b.snapshot().cursor; budget.clear(); assert.equal(b.snapshot().state, 3);
  assert.equal(b.catchUp(oldB.cursor).type, 'snapshot'); assert.equal(b.catchUp(head).type, 'replay');
  assert.equal(budget.stats().estimatedBytes, 0);
});

test('replay deque survives repeated wrap/compaction and releases baseline/exit budgets', () => {
  const budget = new ReplayBudget(100000), j = new EventJournal(0, (s, e: number) => s + e, { events: 3, bytes: 10000 }, budget);
  const initial = j.snapshot();
  for (let i = 0; i < 10000; i++) j.append(1);
  const cursor = j.snapshot().cursor;
  const recent = j.catchUp({ ...cursor, sequence: cursor.sequence - 3 });
  assert.equal(recent.type, 'replay'); if (recent.type === 'replay') assert.deepEqual(recent.events.map(e => e.sequence), [9998, 9999, 10000]);
  assert.equal(j.catchUp(initial.cursor).type, 'snapshot'); assert.equal(j.snapshot().state, 10000);
  j.replaceState(5); assert.equal(budget.stats().journals, 0); assert.equal(j.catchUp(cursor).type, 'snapshot');
  j.append(1); j.clearReplay(); assert.equal(j.snapshot().state, 6); assert.equal(budget.stats().journals, 0);
});

test('browser cache can adopt server budgets and shrink without losing validation semantics', () => {
  const detail = (id: string): SessionDetail => ({ session: { id, name: '', cwd: '/', updatedAt: '', messageCount: 0, busy: false }, capabilities: { models: [], commands: [], thinkingLevels: [] }, snapshot: { type: 'snapshot', cursor: { epoch: id, sequence: 0 }, state: createSessionState() } });
  const cache = createSessionCache(100000, 2); cache.configure({ bytes: 100000, entries: 4, ttlMs: 10000 });
  for (const id of ['a', 'b', 'c', 'd']) cache.set(detail(id));
  assert.ok(cache.get('a')); cache.configure({ bytes: 100000, entries: 2, ttlMs: 10000 });
  assert.equal(cache.get('b'), undefined); assert.equal(cache.get('c'), undefined); assert.ok(cache.get('d')); assert.ok(cache.get('a'));
  cache.configure({ bytes: 1, entries: 2, ttlMs: 10000 }); assert.equal(cache.get('a'), undefined);
});
