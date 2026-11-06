import { writeFileSync } from 'node:fs';
import { PiRpcProcess, type PiRpcProcessOptions, type RpcCommand, type RpcResponse } from '../../server/rpc-process.js';

export class MockPi extends PiRpcProcess {
  readonly calls: RpcCommand[] = [];
  readonly sent: RpcCommand[] = [];
  closedCount = 0;
  private next = 0;
  private stopped = false;
  /** Models the mock exposes. Tests may reassign to change the catalog. */
  models: Record<string, unknown>[] = [];
  readonly native: Record<string, any> = {
    sessionId: 'native-mock', isStreaming: false, isCompacting: false, thinkingLevel: 'medium', messageCount: 0,
    model: { provider: 'mock', id: 'reasoner', name: 'Reasoner', reasoning: true, contextWindow: 100000, headers: { Authorization: 'fixture-secret' }, apiKey: 'fixture-secret' },
  };
  messages: unknown[] = [];
  contextTokens: number | null = 0;

  constructor(readonly receivedOptions: PiRpcProcessOptions) {
    super(receivedOptions);
    this.models = [this.native.model, { provider: 'mock', id: 'plain', name: 'Plain', reasoning: false, contextWindow: 100000 }, { provider: 'mock', id: 'deep', name: 'Deep', reasoning: true, contextWindow: 100000 }];
  }

  override async start(): Promise<void> { await this.request({ type: 'get_state' }); }
  override async request(command: RpcCommand): Promise<RpcResponse> {
    this.calls.push(command);
    let data: unknown = {};
    switch (command.type) {
      case 'get_state': data = structuredClone(this.native); break;
      case 'get_session_stats': data = { sessionId: this.native.sessionId, tokens: { total: 9999999 }, contextUsage: { tokens: this.contextTokens, contextWindow: this.native.model.contextWindow, percent: this.contextTokens === null ? null : this.contextTokens / this.native.model.contextWindow * 100 } }; break;
      case 'get_messages': data = { messages: this.messages }; break;
      case 'get_available_models': data = { models: this.models }; break;
      case 'get_available_thinking_levels': data = { levels: this.native.model.reasoning ? ['off', 'low', 'medium', 'high'] : ['off'] }; break;
      case 'get_commands': data = { commands: [{ name: 'skill:review', description: 'Review a change', source: 'skill' }] }; break;
      case 'set_session_name': this.native.sessionName = command.name; break;
      case 'set_thinking_level': this.native.thinkingLevel = command.level; break;
      case 'new_session': this.native.sessionId = 'new-native-mock'; this.native.model = { ...this.models[0] }; this.messages = []; data = { cancelled: false }; break;
      case 'set_model': {
        const target = this.models.find((model) => model.provider === command.provider && model.id === command.modelId);
        if (!target) return { type: 'response', id: command.id ?? `mock-${++this.next}`, command: command.type, success: false, error: `Model not found: ${command.provider}/${command.modelId}` };
        this.native.model = { ...target };
        // Native setModel re-derives the thinking level from settings defaults.
        this.native.thinkingLevel = target.reasoning ? 'medium' : 'off';
        data = this.native.model;
        break;
      }
      case 'switch_session': this.native.sessionFile = command.sessionPath; this.native.sessionId = 'switched-mock'; this.messages = []; data = { cancelled: false }; break;
      case 'clone': this.native.sessionId = 'cloned-mock'; data = { cancelled: false }; break;
      case 'fork': this.native.sessionId = 'forked-mock'; delete this.native.sessionName; this.messages = []; data = { cancelled: false, text: 'Original prompt' }; break;
      case 'export_html': writeFileSync(String(command.outputPath), '<!doctype html><title>Native export</title>'); data = { path: command.outputPath }; break;
      case 'prompt': this.native.isStreaming = true; this.nativeEvent({ type: 'agent_start' }); break;
      case 'abort': this.native.isStreaming = false; this.nativeEvent({ type: 'agent_settled' }); break;
    }
    const response: RpcResponse = { type: 'response', id: command.id ?? `mock-${++this.next}`, command: command.type, success: true, data };
    this.emit('frame', response, this.next);
    return response;
  }
  nativeEvent(event: Record<string, unknown>): void { this.emit('frame', event, ++this.next); this.emit('event', event, this.next); }
  override send(command: RpcCommand): void { this.sent.push(command); }
  override async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.closedCount++;
    this.emit('exit', { code: 0, signal: null });
  }
}
