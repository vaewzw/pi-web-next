import { createRequire } from 'node:module';
import type { JsonObject } from '../shared/session-state.js';

export type TaskPhase = 'thinking' | 'tool' | 'writing' | 'compacting';
export interface TaskNotice {
  sessionId: string; kind: 'started' | 'progress' | 'completed' | 'failed' | 'attention' | 'stopped'; provider: 'pi';
  /** The session's sidebar name; the user chose to show it on the phone (2026-10-27). */
  title?: string; phase?: TaskPhase; tools?: number;
}
interface Run { failed: boolean; stopped: boolean; phase?: TaskPhase; sent?: TaskPhase; tools: Set<string>; sentTools: number }
/**
 * Native settlement (including retries), never a single model/tool boundary. Progress reports carry only a
 * coarse phase and a tool-call count; the producer throttles them. Message text and tool details never leave.
 */
export class TaskNoticeTracker {
  private runs = new Map<string, Run>();
  private dialogs = new Map<string, Set<string>>();
  constructor(private readonly publish: (notice: TaskNotice) => void, private readonly titleOf: (sessionId: string) => string = () => '') {}
  requestStop(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (run) run.stopped = true;
  }
  private notice(sessionId: string, kind: TaskNotice['kind'], extra: Partial<TaskNotice> = {}): void {
    let title = '';
    try { title = this.titleOf(sessionId).trim(); } catch { /* A title is optional. */ }
    this.publish({ sessionId, kind, provider: 'pi', ...(title ? { title } : {}), ...extra });
  }
  observe(sessionId: string, event: JsonObject): void {
    if (event.type === 'agent_start') {
      // Retries emit agent_start again inside one run; only the first one starts it.
      if (!this.runs.has(sessionId)) {
        this.runs.set(sessionId, { failed: false, stopped: false, tools: new Set(), sentTools: 0 });
        this.notice(sessionId, 'started');
      }
    }
    const run = this.runs.get(sessionId);
    if (run && event.type === 'message_end' && event.message && typeof event.message === 'object' && !Array.isArray(event.message)) {
      const message = event.message as JsonObject;
      if (message.role === 'assistant') {
        run.failed = message.stopReason === 'error';
        if (message.stopReason === 'aborted') run.stopped = true;
      }
    }
    if (event.type === 'extension_ui_request' && typeof event.id === 'string'
      && ['input', 'editor', 'select', 'confirm'].includes(String(event.method))) {
      const dialogs = this.dialogs.get(sessionId) ?? new Set<string>();
      this.dialogs.set(sessionId, dialogs);
      if (!dialogs.has(event.id)) {
        dialogs.add(event.id);
        this.notice(sessionId, 'attention');
      }
    }
    if (event.type === 'extension_ui_response' && typeof event.id === 'string') {
      const dialogs = this.dialogs.get(sessionId);
      // The last answered dialog resumes the run, so the phone shows it as running again.
      if (dialogs?.delete(event.id) && dialogs.size === 0 && run) {
        run.sent = undefined;
        this.notice(sessionId, 'started');
      }
    }
    if (event.type === 'agent_settled' || event.type === 'web_stopped') {
      this.runs.delete(sessionId);
      this.dialogs.delete(sessionId);
      if (run) this.notice(sessionId, event.type === 'web_stopped' || run.stopped ? 'stopped'
        : event.reason === 'process_exit' || run.failed ? 'failed' : 'completed');
      return;
    }
    if (run) this.progress(sessionId, run, event);
  }
  private progress(sessionId: string, run: Run, event: JsonObject): void {
    const delta = event.type === 'message_update' && event.assistantMessageEvent && typeof event.assistantMessageEvent === 'object'
      ? String((event.assistantMessageEvent as JsonObject).type) : '';
    if (event.type === 'tool_execution_start') run.tools.add(typeof event.toolCallId === 'string' ? event.toolCallId : `#${run.tools.size}`);
    const phase: TaskPhase | undefined = event.type === 'tool_execution_start' ? 'tool'
      : event.type === 'compaction_start' || event.type === 'auto_compaction_start' ? 'compacting'
        : delta.startsWith('thinking_') ? 'thinking' : delta.startsWith('text_') ? 'writing' : undefined;
    if (phase) run.phase = phase;
    // A waiting dialog is the phone's "待确认" state; progress must not replace it.
    if (!run.phase || this.dialogs.get(sessionId)?.size) return;
    if (run.phase === run.sent && run.tools.size === run.sentTools) return;
    run.sent = run.phase; run.sentTools = run.tools.size;
    this.notice(sessionId, 'progress', { phase: run.phase, tools: run.tools.size });
  }
}

/**
 * Only the web server itself may notify the phone. Tests and scripts run from an agent shell inherit
 * HUB_TASK_PRODUCER_MODULE from the service and would otherwise send their fixture runs as real tasks.
 */
export function isServiceEntry(entry = process.argv[1] ?? ''): boolean {
  return /[\\/]server[\\/]index\.(js|ts)$/.test(entry);
}

export function localTaskNoticeTracker(titleOf?: (sessionId: string) => string, entry?: string): TaskNoticeTracker | undefined {
  const modulePath = process.env.HUB_TASK_PRODUCER_MODULE;
  if (!modulePath || !isServiceEntry(entry)) return;
  try { return new TaskNoticeTracker(createRequire(import.meta.url)(modulePath)('pinext'), titleOf); }
  catch { console.error('[pi-web] Task notification integration unavailable.'); return; }
}
