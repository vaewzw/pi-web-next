import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionSummary } from '../shared/web-protocol.js';
import { staleSessions } from '../shared/session-cleanup.js';

const session = (id: string, messageCount: number, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, name: id, cwd: '/project', updatedAt: '2026-01-01T00:00:00.000Z', messageCount, busy: false, ...extra });

test('cleanup offers empty drafts and unanswered prompts but spares real conversations', () => {
  const stale = staleSessions([
    session('empty', 0),
    session('one-sided', 1),
    session('answered', 2),
    session('long', 40),
  ]);
  assert.deepEqual(stale.map(item => item.id), ['empty', 'one-sided']);
});

test('running and open conversations are never swept', () => {
  const all = [
    session('running', 1, { busy: true }),
    session('open', 0),
    session('plain', 1),
  ];
  assert.deepEqual(staleSessions(all, { openId: 'open' }).map(item => item.id), ['plain']);
});

test('an open conversation is matched by either its saved or runtime id', () => {
  const all = [session('saved', 0, { runtimeId: 'runtime' }), session('other', 0)];
  assert.deepEqual(staleSessions(all, { openId: 'runtime' }).map(item => item.id), ['other']);
  assert.deepEqual(staleSessions(all, { openId: 'saved' }).map(item => item.id), ['other']);
});
