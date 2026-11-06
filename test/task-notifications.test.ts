import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskNoticeTracker, isServiceEntry, localTaskNoticeTracker, type TaskNotice } from '../server/task-notifications.js';

test('only native settlement finishes a task; retries and tool failures do not', () => {
  const notices: TaskNotice[] = [];
  const tracker = new TaskNoticeTracker(notice => notices.push(notice));
  tracker.observe('s', { type: 'agent_start' });
  tracker.observe('s', { type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
  tracker.observe('s', { type: 'agent_end', willRetry: true });
  tracker.observe('s', { type: 'tool_execution_end', isError: true });
  tracker.observe('s', { type: 'agent_start' });
  assert.deepEqual(notices.map(n => n.kind), ['started']);
  tracker.observe('s', { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  tracker.observe('s', { type: 'agent_settled' });
  tracker.observe('s', { type: 'agent_settled' });
  assert.deepEqual(notices, [{ sessionId: 's', provider: 'pi', kind: 'started' }, { sessionId: 's', provider: 'pi', kind: 'completed' }]);
});

test('failed final answers, process exits and user stops have distinct outcomes', () => {
  const notices: TaskNotice[] = [];
  const tracker = new TaskNoticeTracker(notice => notices.push(notice));
  for (const s of ['error', 'crash', 'stop', 'graceful', 'forced', 'aborted']) tracker.observe(s, { type: 'agent_start' });
  tracker.observe('error', { type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
  tracker.observe('error', { type: 'agent_settled' });
  tracker.observe('crash', { type: 'agent_settled', reason: 'process_exit' });
  tracker.observe('stop', { type: 'web_stopped' });
  tracker.requestStop('graceful');
  tracker.observe('graceful', { type: 'agent_settled' });
  tracker.requestStop('forced');
  tracker.observe('forced', { type: 'agent_settled', reason: 'process_exit' });
  tracker.observe('aborted', { type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } });
  tracker.observe('aborted', { type: 'agent_settled' });
  assert.deepEqual(notices.filter(n => n.kind !== 'started').map(n => n.kind), ['failed', 'failed', 'stopped', 'stopped', 'stopped', 'stopped']);
});

test('UI dialogs notify once without leaking their contents or treating status updates as approvals', () => {
  const notices: TaskNotice[] = [];
  const tracker = new TaskNoticeTracker(notice => notices.push(notice));
  const dialog = { type: 'extension_ui_request', method: 'confirm', id: 'a', title: 'private', message: 'secret' };
  tracker.observe('s', dialog);
  tracker.observe('s', dialog);
  tracker.observe('s', { ...dialog, id: 'b', method: 'setStatus' });
  assert.deepEqual(notices, [{ sessionId: 's', provider: 'pi', kind: 'attention' }]);
  assert.ok(!JSON.stringify(notices).includes('secret'));
});

test('a run reads as running again once its last dialog is answered', () => {
  const notices: TaskNotice[] = [];
  const tracker = new TaskNoticeTracker(notice => notices.push(notice));
  tracker.observe('s', { type: 'agent_start' });
  for (const id of ['a', 'b']) tracker.observe('s', { type: 'extension_ui_request', method: 'confirm', id });
  tracker.observe('s', { type: 'extension_ui_response', id: 'a' });
  tracker.observe('s', { type: 'extension_ui_response', id: 'a' });
  tracker.observe('s', { type: 'extension_ui_response', id: 'b' });
  tracker.observe('s', { type: 'agent_settled' });
  assert.deepEqual(notices.map(n => n.kind), ['started', 'attention', 'attention', 'started', 'completed']);
  // A dialog outside a tracked run (e.g. after a restart) never invents a running state.
  tracker.observe('idle', { type: 'extension_ui_request', method: 'confirm', id: 'c' });
  tracker.observe('idle', { type: 'extension_ui_response', id: 'c' });
  assert.deepEqual(notices.slice(5).map(n => n.kind), ['attention']);
});

test('progress reports a coarse phase and tool count, never content, and pauses while a dialog waits', () => {
  const notices: TaskNotice[] = [];
  const tracker = new TaskNoticeTracker(notice => notices.push(notice), id => (id === 's' ? '  重构登录模块 ' : ''));
  const delta = (type: string, extra = {}) => ({ type: 'message_update', assistantMessageEvent: { type, contentIndex: 0, delta: 'secret text', ...extra } });
  tracker.observe('s', { type: 'agent_start' });
  tracker.observe('s', delta('thinking_delta'));
  tracker.observe('s', delta('thinking_delta'));
  tracker.observe('s', { type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'secret command' } });
  tracker.observe('s', { type: 'tool_execution_start', toolCallId: 'b', toolName: 'read' });
  tracker.observe('s', { type: 'extension_ui_request', method: 'confirm', id: 'd' });
  tracker.observe('s', delta('text_delta'));
  tracker.observe('s', { type: 'extension_ui_response', id: 'd' });
  tracker.observe('s', delta('text_delta'));
  tracker.observe('s', { type: 'auto_compaction_start', reason: 'threshold' });
  tracker.observe('s', { type: 'agent_settled' });
  assert.deepEqual(notices.map(n => [n.kind, n.phase, n.tools]), [
    ['started', undefined, undefined], ['progress', 'thinking', 0], ['progress', 'tool', 1], ['progress', 'tool', 2],
    ['attention', undefined, undefined], ['started', undefined, undefined], ['progress', 'writing', 2], ['progress', 'compacting', 2],
    ['completed', undefined, undefined],
  ]);
  assert.ok(notices.every(n => n.title === '重构登录模块'));
  assert.ok(!JSON.stringify(notices).includes('secret'));
  // No title, or a failing lookup, simply leaves the field out.
  const untitled: TaskNotice[] = [];
  const failing = new TaskNoticeTracker(notice => untitled.push(notice), () => { throw new Error('gone'); });
  failing.observe('x', { type: 'agent_start' });
  assert.deepEqual(untitled, [{ sessionId: 'x', kind: 'started', provider: 'pi' }]);
});

test('only the web server entry point reaches the phone; tests and scripts never do', () => {
  assert.ok(isServiceEntry('/root/vibecoding/pi-web-next/dist/server/index.js'));
  assert.ok(isServiceEntry('/root/vibecoding/pi-web-next/server/index.ts'));
  for (const entry of ['/root/vibecoding/pi-web-next/scripts/check-tool-chain.mjs', '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/root/vibecoding/pi-web-next/test/http.test.ts', '']) assert.equal(isServiceEntry(entry), false);
  const saved = process.env.HUB_TASK_PRODUCER_MODULE;
  process.env.HUB_TASK_PRODUCER_MODULE = '/nonexistent/producer-must-not-load.cjs';
  try { assert.equal(localTaskNoticeTracker(undefined, '/root/vibecoding/pi-web-next/scripts/check-tool-chain.mjs'), undefined); }
  finally { if (saved === undefined) delete process.env.HUB_TASK_PRODUCER_MODULE; else process.env.HUB_TASK_PRODUCER_MODULE = saved; }
});
