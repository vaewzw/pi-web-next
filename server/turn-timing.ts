import { performance } from 'node:perf_hooks';
import { messageKey, type JsonObject, type SessionState, type TurnTiming } from '../shared/session-state.js';
import type { RpcCommand } from './rpc-process.js';

interface TimingRequest {
  started: number;
  text: string;
  queue?: 'steering' | 'followUp';
  timing: TurnTiming;
  userKey?: string;
  ignoredKeys?: Set<string>;
  assistant?: JsonObject;
}

const RESET_COMMANDS = new Set(['new_session', 'switch_session', 'fork', 'clone']);
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function userText(message: JsonObject): string {
  return typeof message.content === 'string' ? message.content : Array.isArray(message.content)
    ? message.content.filter(object).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : '';
}

/** Measures native RPC dispatch -> observed output/settlement with a monotonic
 * clock. HTTP upload, process startup and browser painting are outside this
 * boundary. Native timestamps alone cannot reconstruct these measurements.
 *
 * A queued request must not replace the currently running request's baseline.
 * Only its native user message associates it with subsequent model output.
 * Retry/compaction agent_end events are not completion; agent_settled is.
 */
export class TurnTimingTracker {
  private pending: TimingRequest[] = [];
  private active?: TimingRequest;
  private stopping = false;

  constructor(
    private readonly state: () => SessionState,
    private readonly emit: (event: JsonObject) => void,
    private readonly now = () => performance.now(),
    private readonly wallNow = () => Date.now(),
  ) {}

  dispatch(command: RpcCommand): TimingRequest | undefined {
    if (!['prompt', 'steer', 'follow_up'].includes(command.type) || typeof command.message !== 'string') return;
    const queue = command.type === 'steer' ? 'steering' : command.type === 'follow_up' ? 'followUp'
      : command.streamingBehavior === 'steer' ? 'steering' : command.streamingBehavior === 'followUp' ? 'followUp' : undefined;
    const request: TimingRequest = {
      started: this.now(), text: command.message, queue,
      timing: { source: 'rpc', rpcStartedAt: this.wallNow() },
    };
    this.pending.push(request);
    return request;
  }

  reject(request: TimingRequest | undefined): void {
    if (!request) return;
    this.pending = this.pending.filter(item => item !== request);
    if (this.active === request) this.active = undefined;
  }

  requestStop(): void {
    this.stopping = this.active !== undefined;
    this.pending = [];
  }

  cancelStop(): void { this.stopping = false; }

  reset(): void {
    this.active = undefined;
    this.pending = [];
    this.stopping = false;
  }

  finish(reason: NonNullable<TurnTiming['endReason']>): void {
    const active = this.active;
    this.active = undefined;
    if (active) {
      active.timing.totalMs = this.elapsed(active);
      active.timing.endReason = this.stopping ? 'stopped' : reason;
      this.publish(active);
    }
    if (reason === 'process_exit' || this.stopping) this.pending = [];
    this.stopping = false;
  }

  observe(frame: JsonObject): void {
    if (frame.type === 'response' && frame.success === true && RESET_COMMANDS.has(String(frame.command))
      && object(frame.data) && frame.data.cancelled === false) { this.reset(); return; }
    if (frame.type === 'response' && frame.success === true && frame.command === 'get_state' && object(frame.data)
      && typeof this.state().native.sessionId === 'string' && typeof frame.data.sessionId === 'string'
      && this.state().native.sessionId !== frame.data.sessionId) { this.reset(); return; }
    if (frame.type === 'agent_settled') {
      const state = this.state();
      // Stop may still have to dispose a process whose queue, compaction or
      // tools outlive abort. Match the registry's stop boundary in that case.
      if (this.stopping && (state.queue.steering.length > 0 || state.queue.followUp.length > 0
        || state.activity.compaction || state.activity.summarization || state.native.isCompacting === true
        || Object.values(state.tools).some(tool => tool.status === 'running')
        || Object.values(state.bash).some(task => task.status === 'running'))) return;
      this.finish('settled');
      return;
    }
    if (frame.type === 'message_start' && object(frame.message) && frame.message.role === 'user') {
      this.acceptUser(frame.message);
      return;
    }
    if (frame.type === 'message_update') {
      const delta = frame.assistantMessageEvent;
      if (!object(delta) || !Number.isInteger(delta.contentIndex) || Number(delta.contentIndex) < 0 || Number(delta.contentIndex) > 10000) return;
      const kind = delta.type === 'text_delta' || delta.type === 'text_end' ? 'text'
        : delta.type === 'thinking_delta' || delta.type === 'thinking_end' ? 'thinking' : undefined;
      const text = typeof delta.type === 'string' && delta.type.endsWith('_delta') ? delta.delta : delta.content;
      // Native 0.84.3 deltas have no message/partial. The preceding assistant
      // message_start supplies identity; empty starts and tool arguments do not.
      if (!kind || !nonempty(text)) return;
      const message = object(frame.message) ? frame.message : this.active?.assistant;
      if (message) this.output(message, kind);
      return;
    }
    if (['message_start', 'message_end', 'turn_end'].includes(String(frame.type)) && object(frame.message)) {
      this.message(frame.message, frame.type === 'message_start');
      if (frame.type === 'message_end' && this.active?.assistant && messageKey(frame.message) === messageKey(this.active.assistant)) this.active.assistant = undefined;
    } else if (frame.type === 'agent_end' && Array.isArray(frame.messages)) {
      // A transport may deliver a completed turn without intermediate output.
      // Ignore already-known user messages and earlier assistant messages from
      // the same agent run, including those before a consumed steering message.
      for (const message of frame.messages) if (object(message)) {
        if (message.role === 'user') this.acceptUser(message);
        else this.message(message, false);
      }
    }
  }

  private activate(request: TimingRequest): void {
    if (this.active !== request) this.finish('next_input');
    this.pending = this.pending.filter(item => item !== request);
    request.ignoredKeys = new Set(this.state().messages.map(entry => entry.key));
    this.active = request;
  }

  private acceptUser(message: JsonObject): void {
    const key = messageKey(message);
    if (!key || this.active?.userKey === key || this.state().messages.some(entry => entry.key === key)) return;
    const text = userText(message);
    let request = this.pending.find(item => item.text === text);
    if (!request && this.pending.length === 1) request = this.pending[0];
    // Extensions can transform input, so do not guess between several pending
    // requests when their text no longer identifies the consumed input.
    if (!request) { this.finish('next_input'); return; }
    this.activate(request);
    request.userKey = key;
    request.timing.inputObservedMs = this.elapsed(request);
    this.publish(request);
  }

  private candidate(message: JsonObject): TimingRequest | undefined {
    if (message.role !== 'assistant') return;
    const key = messageKey(message);
    if (!key) return;
    if (!this.active) {
      // Some extension/native fixtures emit an assistant response directly.
      // Keep the legacy assistant-keyed wait for that case, but never invent a
      // user association or claim that an unconsumed queued input was answered.
      const immediate = this.pending.filter(item => item.queue === undefined);
      if (immediate.length === 1) this.activate(immediate[0]);
    }
    if (!this.active || this.active.ignoredKeys?.has(key)) return;
    return this.active;
  }

  private message(message: JsonObject, starting: boolean): void {
    const request = this.candidate(message);
    if (!request) return;
    if (starting) request.assistant = { role: 'assistant', timestamp: message.timestamp };
    const content = message.content;
    if (nonempty(content)) this.output(message, 'text');
    else if (Array.isArray(content)) for (const block of content) if (object(block)) {
      if (block.type === 'text' && nonempty(block.text)) this.output(message, 'text');
      else if (block.type === 'thinking' && nonempty(block.thinking)) this.output(message, 'thinking');
    }
  }

  private output(message: JsonObject, kind: 'text' | 'thinking'): void {
    const request = this.candidate(message);
    if (!request) return;
    const firstOutput = request.timing.firstOutputMs === undefined;
    const firstText = kind === 'text' && request.timing.firstTextMs === undefined;
    if (!firstOutput && !firstText) return;
    const elapsed = this.elapsed(request);
    const key = messageKey(message)!;
    if (firstOutput) {
      request.timing.firstOutputMs = elapsed;
      request.timing.firstOutputKind = kind;
      request.timing.firstOutputMessageKey = key;
    }
    if (firstText) {
      request.timing.firstTextMs = elapsed;
      request.timing.firstTextMessageKey = key;
    }
    this.publish(request, firstText && !Object.hasOwn(this.state().wait, key)
      ? { message: { role: 'assistant', timestamp: message.timestamp }, waitMs: elapsed } : undefined);
  }

  private elapsed(request: TimingRequest): number { return Math.max(0, this.now() - request.started); }

  private publish(request: TimingRequest, legacy?: JsonObject): void {
    if (!request.userKey && !legacy) return;
    this.emit({ type: 'web_turn_timing',
      ...(request.userKey ? { userMessageKey: request.userKey, timing: { ...request.timing } } : {}), ...legacy });
  }
}
