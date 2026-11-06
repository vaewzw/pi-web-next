/** Browser projection of the unmodified pi RPC protocol (0.84.3).
 * Transport sequence numbers belong outside this reducer: two equal deltas may
 * be two real tokens. Start/end events and cumulative snapshots are idempotent.
 */
import { hasAssistantOutput } from './generation-status.js';
import { hasOwn, cloneSessionValue } from './runtime-compat.js';

export type JsonObject = Record<string, unknown>;

/** Pi's current context estimate, never the session's cumulative token bill. */
export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  source: "native-estimate";
}

export interface SessionMessage {
  key: string;
  message: JsonObject;
  status: "streaming" | "complete";
  /** Raw JSON is useful before a tool argument object can be parsed. */
  partialArguments: Record<string, string>;
  completedBlocks: Record<string, boolean>;
}

/** Local-only proof that two immutable transcript arrays differ at one index.
 * A token survives skipped/batched streaming renders without retaining earlier
 * arrays. Snapshots and other transcript changes deliberately have no token. */
interface MessageStreamVersion { token: object; index: number }
const messageStreamVersions = new WeakMap<SessionMessage[], MessageStreamVersion>();
export function messageStreamVersion(messages: SessionMessage[]): MessageStreamVersion | undefined {
  return messageStreamVersions.get(messages);
}

export interface ToolExecution {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result: unknown;
  status: "running" | "complete" | "error";
}

/** Server-observed native timings, in milliseconds from RPC dispatch. These
 * exclude HTTP upload, cold process startup and browser rendering. Durations
 * use a monotonic clock; rpcStartedAt is a wall clock only for live readouts. */
export interface TurnTiming {
  source: "rpc";
  rpcStartedAt: number;
  /** Includes native preflight and, for queued input, time waiting to be consumed. */
  inputObservedMs?: number;
  firstOutputMs?: number;
  firstOutputKind?: "thinking" | "text";
  firstOutputMessageKey?: string;
  firstTextMs?: number;
  firstTextMessageKey?: string;
  totalMs?: number;
  /** Only settled denotes completion of the native run (including retries and
   * compaction). next_input means a steering/follow-up input took over first. */
  endReason?: "settled" | "next_input" | "stopped" | "process_exit";
}

export interface SessionState {
  /** Browser history window only; the server's authoritative state stays complete. */
  history?: { remaining: number };
  native: JsonObject;
  contextUsage: ContextUsage | null;
  messages: SessionMessage[];
  tools: Record<string, ToolExecution>;
  pendingUi: Record<string, JsonObject>;
  busy: boolean;
  errors: JsonObject[];
  queue: { steering: string[]; followUp: string[] };
  extension: {
    status: Record<string, string>;
    widgets: Record<string, { lines: string[]; placement: string }>;
    notifications: JsonObject[];
    title: string | null;
    editorText: string | null;
  };
  activity: { agent: boolean; compaction: boolean; retry: boolean; summarization: boolean };
  activeMessageKey: string | null;
  /** Serializable tombstones prevent an answered dialog from reopening on replay. */
  resolvedUiIds: string[];
  seenNotificationIds: string[];
  /** Assistant key -> RPC-dispatch-to-first-body-text ms; legacy UI projection. */
  wait: Record<string, number>;
  /** Native user message key -> stages observed live, preserved by replay. */
  turnTimings: Record<string, TurnTiming>;
  retry: JsonObject | null;
  compaction: JsonObject | null;
  bash: Record<string, { output: string; status: "running" | "complete" | "error"; result?: unknown }>;
}

function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Accept only JSON-shaped input, without retaining references to RPC events. */
function jsonCopy(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => jsonCopy(item) ?? null);
  if (record(value)) {
    const entries = Object.entries(value).flatMap(([key, item]) => {
      const copied = jsonCopy(item);
      return copied === undefined ? [] : [[key, copied]];
    });
    return Object.fromEntries(entries);
  }
  return undefined;
}

function objectCopy(value: unknown): JsonObject {
  return record(value) ? jsonCopy(value) as JsonObject : {};
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function messageKey(message: JsonObject): string | null {
  if (typeof message.role !== "string") return null;
  const timestamp = message.timestamp;
  if (!(typeof timestamp === "number" && Number.isFinite(timestamp)) && typeof timestamp !== "string") return null;
  // Tool results can share a millisecond; native toolCallId disambiguates them.
  return `${message.role}:${String(timestamp)}${typeof message.toolCallId === "string" ? `:${message.toolCallId}` : ""}`;
}

/** Lookups for rebuilding a transcript from scratch. Without them every
 * message scans all earlier ones, which is quadratic for long sessions. */
interface RebuildIndex { keys: Map<string, number>; calls: Map<string, unknown> }

function indexToolCalls(index: RebuildIndex, message: JsonObject): void {
  if (!Array.isArray(message.content)) return;
  for (const item of message.content) if (record(item) && item.type === "toolCall" && typeof item.id === "string") index.calls.set(item.id, item.arguments);
}

/** Replace state.messages with a complete native transcript. */
function rebuildMessages(state: SessionState, messages: unknown[]): void {
  state.messages = [];
  const index: RebuildIndex = { keys: new Map(), calls: new Map() };
  for (const message of messages) putMessage(state, message, true, index);
}

function putMessage(state: SessionState, value: unknown, complete: boolean, rebuild?: RebuildIndex): SessionMessage | undefined {
  if (!record(value)) return;
  const key = messageKey(value);
  if (!key) return;
  if (complete && value.role === "toolResult" && typeof value.toolCallId === "string") {
    const existingTool = hasOwn(state.tools, value.toolCallId) ? state.tools[value.toolCallId] : undefined;
    let args: unknown = existingTool?.args ?? {};
    if (!existingTool && rebuild) {
      if (rebuild.calls.has(value.toolCallId)) args = jsonCopy(rebuild.calls.get(value.toolCallId)) ?? {};
    } else if (!existingTool) {
      for (const prior of state.messages) {
        if (!Array.isArray(prior.message.content)) continue;
        const call = prior.message.content.find((item) => record(item) && item.type === "toolCall" && item.id === value.toolCallId);
        if (record(call)) args = jsonCopy(call.arguments) ?? {};
      }
    }
    dictionarySet(state.tools, value.toolCallId, {
      toolCallId: value.toolCallId,
      toolName: typeof value.toolName === "string" ? value.toolName : existingTool?.toolName ?? "tool",
      args,
      result: objectCopy({ content: value.content, details: value.details }),
      status: value.isError === true ? "error" : "complete",
    });
  }
  // Live events concern the newest messages; keys are unique, so searching
  // from the end finds the same entry without scanning the transcript.
  let index = rebuild ? rebuild.keys.get(key) ?? -1 : state.messages.length - 1;
  if (!rebuild) while (index >= 0 && state.messages[index].key !== key) index--;
  if (index >= 0) {
    // Replace only this entry: past entries are shared with earlier states.
    if (complete) state.messages[index] = {
      key, message: objectCopy(value), status: "complete", partialArguments: {}, completedBlocks: {},
    };
    if (rebuild) indexToolCalls(rebuild, state.messages[index].message);
    // Replayed message_start must never erase content assembled since the start.
    return state.messages[index];
  }
  const entry: SessionMessage = {
    key, message: objectCopy(value), status: complete ? "complete" : "streaming",
    partialArguments: {}, completedBlocks: {},
  };
  if (rebuild) { rebuild.keys.set(key, state.messages.length); indexToolCalls(rebuild, entry.message); }
  state.messages.push(entry);
  return entry;
}

function finishState(state: SessionState): SessionState {
  state.busy = Object.values(state.activity).some(Boolean) || Object.keys(state.pendingUi).length > 0;
  return state;
}

export function createSessionState(messages: unknown[] = [], nativeState: unknown = {}): SessionState {
  const native = objectCopy(nativeState);
  const state: SessionState = {
    native, contextUsage: null, messages: [], tools: {}, pendingUi: {}, busy: false, errors: [],
    queue: { steering: [], followUp: [] },
    extension: { status: {}, widgets: {}, notifications: [], title: null, editorText: null },
    activity: { agent: native.isStreaming === true, compaction: native.isCompacting === true, retry: false, summarization: false },
    activeMessageKey: null, resolvedUiIds: [], seenNotificationIds: [], retry: null, compaction: null, bash: {}, wait: {}, turnTimings: {},
  };
  if (Array.isArray(messages)) rebuildMessages(state, messages);
  return finishState(state);
}

export function serializeState(state: SessionState): SessionState {
  return cloneSessionValue(state);
}

/** Copy only branches an event can mutate. Completed transcript and tool output
 * stay shared, including at turn boundaries and during status/queue refreshes.
 * Incoming payloads are still detached with objectCopy at the write boundary.
 */
function copyForEvent(previous: SessionState, event: JsonObject): SessionState {
  // Context updates replace only this small projection; finishState updates
  // the top-level busy flag. Keep the entire immutable transcript shared.
  if (event.type === "context_usage") return { ...previous };
  if (event.type === "message_update") {
    // The streaming message is almost always last; search from the end so a
    // delta does not scan the whole transcript.
    let index = previous.messages.length - 1;
    while (index >= 0 && previous.messages[index].key !== previous.activeMessageKey) index--;
    const state = { ...previous, native: { ...previous.native }, activity: { ...previous.activity }, messages: [...previous.messages] };
    if (index < 0) return state;
    const priorVersion = messageStreamVersions.get(previous.messages);
    const version = priorVersion?.index === index ? priorVersion : { token: {}, index };
    messageStreamVersions.set(previous.messages, version);
    messageStreamVersions.set(state.messages, version);
    const original = previous.messages[index];
    const message = { ...original.message };
    if (Array.isArray(original.message.content)) {
      const content = [...original.message.content];
      const delta = event.assistantMessageEvent;
      if (record(delta) && typeof delta.contentIndex === "number" && Number.isInteger(delta.contentIndex)
        && delta.contentIndex >= 0 && delta.contentIndex <= 10000 && record(content[delta.contentIndex])) {
        content[delta.contentIndex] = { ...content[delta.contentIndex] };
      }
      message.content = content;
    }
    state.messages[index] = {
      ...original, message, partialArguments: { ...original.partialArguments }, completedBlocks: { ...original.completedBlocks },
    };
    return state;
  }
  if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
    const state = { ...previous, native: { ...previous.native }, activity: { ...previous.activity }, tools: { ...previous.tools } };
    if (typeof event.toolCallId === "string" && hasOwn(state.tools, event.toolCallId)) {
      dictionarySet(state.tools, event.toolCallId, { ...state.tools[event.toolCallId] });
    }
    return state;
  }
  const state = { ...previous, native: { ...previous.native }, activity: { ...previous.activity } };
  switch (event.type) {
    case "web_stopped":
      state.messages = previous.messages.map(entry => entry.status === "streaming"
        ? { ...entry, status: "complete", message: { ...entry.message, stopReason: "aborted" } } : entry);
      state.tools = Object.fromEntries(Object.entries(previous.tools).map(([id, tool]) => [id,
        tool.status === "running" ? { ...tool, status: "error" } : tool]));
      state.bash = Object.fromEntries(Object.entries(previous.bash).map(([id, task]) => [id,
        task.status === "running" ? { ...task, status: "error" } : task]));
      state.queue = { steering: [], followUp: [] };
      state.pendingUi = {};
      break;
    case "message_start":
    case "message_end":
    case "turn_end":
    case "agent_end":
      state.messages = [...previous.messages];
      state.tools = { ...previous.tools };
      break;
    case "response":
      if (event.command === "get_messages") state.tools = { ...previous.tools };
      if (event.command === "bash") state.bash = { ...previous.bash };
      break;
    case "queue_update": state.queue = { ...previous.queue }; break;
    case "web_turn_timing":
      state.wait = { ...previous.wait };
      state.turnTimings = { ...previous.turnTimings };
      break;
    case "extension_ui_request":
      state.pendingUi = { ...previous.pendingUi };
      state.seenNotificationIds = [...previous.seenNotificationIds];
      state.extension = {
        ...previous.extension,
        status: { ...previous.extension.status },
        widgets: { ...previous.extension.widgets },
        notifications: [...previous.extension.notifications],
      };
      break;
    case "extension_ui_response":
      state.pendingUi = { ...previous.pendingUi };
      state.resolvedUiIds = [...previous.resolvedUiIds];
      break;
    case "bash_execution_update": state.bash = { ...previous.bash }; break;
  }
  return state;
}

function addError(state: SessionState, error: JsonObject): void {
  const clean = objectCopy(error);
  const signature = JSON.stringify(clean);
  if (!state.errors.some((previous) => JSON.stringify(previous) === signature)) state.errors = [...state.errors, clean];
}

function clearGenerationErrors(state: SessionState): void {
  if (state.errors.length === 0) return;
  state.errors = state.errors.filter(error => error.type !== 'auto_retry_end'
    && !(error.type === 'response' && error.command === 'prompt'));
}

function clearErrorsForNewOutput(state: SessionState, message: unknown): void {
  if (!record(message) || message.stopReason === 'error' || message.stopReason === 'aborted' || !hasAssistantOutput(message)) return;
  const existing = state.messages.find(entry => entry.key === messageKey(message));
  // Replayed completed messages cannot resolve a later failure.
  if (!existing || existing.status === 'streaming') clearGenerationErrors(state);
}

function updateMessage(state: SessionState, event: JsonObject): void {
  const delta = event.assistantMessageEvent;
  if (!record(delta) || typeof delta.type !== "string") return;
  // The streaming message is the newest one; avoid scanning the transcript per delta.
  let entry: SessionMessage | undefined;
  for (let i = state.messages.length - 1; i >= 0 && !entry; i--) if (state.messages[i].key === state.activeMessageKey) entry = state.messages[i];
  if (!entry || entry.status === "complete" || entry.message.role !== "assistant") return;
  const index = delta.contentIndex;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 10000) return;
  const match = /^(text|thinking|toolcall)_(start|delta|end)$/.exec(delta.type);
  if (!match) return;
  const [, kind, phase] = match;
  if (phase === "delta" && typeof delta.delta !== "string") return;
  if (phase === "end" && (kind === "toolcall"
    ? !record(delta.toolCall) || delta.toolCall.type !== "toolCall"
    : typeof delta.content !== "string")) return;
  if (entry.completedBlocks[index]) return;
  if (!Array.isArray(entry.message.content)) entry.message.content = [];
  const content = entry.message.content as unknown[];
  const blockType = kind === "toolcall" ? "toolCall" : kind;
  if (content[index] != null && (!record(content[index]) || content[index].type !== blockType)) return;
  const block: JsonObject = record(content[index]) ? content[index] : kind === "toolcall"
    ? { type: "toolCall", id: "", name: "", arguments: {} }
    : { type: kind, [kind]: "" };
  // Explicit null placeholders survive JSON snapshot round trips unchanged.
  while (content.length < index) content.push(null);
  content[index] = block;
  if (record(event.usage)) entry.message.usage = objectCopy(event.usage);
  if (kind === "toolcall") {
    if (phase === "start") {
      if (typeof delta.id === "string") block.id = delta.id;
      if (typeof delta.toolName === "string") block.name = delta.toolName;
    } else if (phase === "delta" && typeof delta.delta === "string") {
      const raw = (entry.partialArguments[index] ?? "") + delta.delta;
      entry.partialArguments[index] = raw;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (record(parsed)) block.arguments = parsed;
      } catch { /* Incomplete JSON is expected until toolcall_end. */ }
    } else if (phase === "end" && record(delta.toolCall) && delta.toolCall.type === "toolCall") {
      content[index] = objectCopy(delta.toolCall);
      delete entry.partialArguments[index];
      entry.completedBlocks[index] = true;
    }
  } else if (phase === "delta" && typeof delta.delta === "string") {
    block[kind] = (typeof block[kind] === "string" ? block[kind] : "") + delta.delta;
  } else if (phase === "end" && typeof delta.content === "string") {
    block[kind] = delta.content;
    entry.completedBlocks[index] = true;
  }
  if (state.errors.length && hasAssistantOutput(entry.message)) clearGenerationErrors(state);
}

function updateTool(state: SessionState, event: JsonObject): void {
  const id = event.toolCallId;
  if (typeof id !== "string" || !id) return;
  const previous = hasOwn(state.tools, id) ? state.tools[id] : undefined;
  if (previous && previous.status !== "running" && event.type !== "tool_execution_end") return;
  const tool: ToolExecution = previous ?? { toolCallId: id, toolName: "", args: {}, result: null, status: "running" };
  if (typeof event.toolName === "string") tool.toolName = event.toolName;
  if (record(event.args)) tool.args = objectCopy(event.args);
  if (event.type === "tool_execution_update" && record(event.partialResult)) {
    // Native partialResult is cumulative, never append it to the preceding output.
    tool.result = objectCopy(event.partialResult);
  } else if (event.type === "tool_execution_end") {
    if (record(event.result)) tool.result = objectCopy(event.result);
    tool.status = event.isError === true ? "error" : "complete";
  }
  Object.defineProperty(state.tools, id, { value: tool, enumerable: true, writable: true, configurable: true });
}

function dictionarySet<T>(dictionary: Record<string, T>, key: string, value: T): void {
  // Extension-owned names such as __proto__ are data, never object setters.
  Object.defineProperty(dictionary, key, { value, enumerable: true, writable: true, configurable: true });
}

function extensionRequest(state: SessionState, event: JsonObject): void {
  const { id, method } = event;
  if (typeof id !== "string" || !id || typeof method !== "string") return;
  if (["select", "confirm", "input", "editor"].includes(method)) {
    if (typeof event.title !== "string" || state.resolvedUiIds.includes(id)) return;
    if (method === "select" && !strings(event.options)) return;
    if (method === "confirm" && typeof event.message !== "string") return;
    dictionarySet(state.pendingUi, id, objectCopy(event));
  } else if (method === "notify" && typeof event.message === "string") {
    if (state.seenNotificationIds.includes(id)) return;
    state.seenNotificationIds.push(id);
    state.extension.notifications.push(objectCopy(event));
  } else if (method === "setStatus" && typeof event.statusKey === "string") {
    if (event.statusText === undefined || event.statusText === null) delete state.extension.status[event.statusKey];
    else if (typeof event.statusText === "string") dictionarySet(state.extension.status, event.statusKey, event.statusText);
  } else if (method === "setWidget" && typeof event.widgetKey === "string") {
    if (event.widgetLines === undefined || event.widgetLines === null) delete state.extension.widgets[event.widgetKey];
    else if (strings(event.widgetLines)) dictionarySet(state.extension.widgets, event.widgetKey, {
      lines: [...event.widgetLines], placement: event.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
    });
  } else if (method === "setTitle" && typeof event.title === "string") state.extension.title = event.title;
  else if (method === "set_editor_text" && typeof event.text === "string") state.extension.editorText = event.text;
}

function receiveResponse(state: SessionState, event: JsonObject): SessionState {
  const data = event.data;
  if (event.success === false) {
    if (typeof event.error === "string") addError(state, event);
    return state;
  }
  if (event.success !== true) return state;
  if (["new_session", "switch_session", "fork", "clone"].includes(String(event.command))) {
    if (!record(data) || data.cancelled !== false) return state;
    const native = { ...state.native, isStreaming: false, isCompacting: false, messageCount: 0, pendingMessageCount: 0 };
    for (const key of ["sessionId", "sessionFile", "sessionName"]) delete native[key as keyof typeof native];
    return createSessionState([], native);
  }
  if (event.command === "get_state" && record(data)) {
    if (typeof state.native.sessionId === "string" && typeof data.sessionId === "string" && data.sessionId !== state.native.sessionId) {
      return createSessionState([], data);
    }
    const previousModel = state.native.model;
    const nextModel = data.model;
    if (!record(previousModel) || !record(nextModel) || ["id", "provider", "contextWindow"].some(key => previousModel[key] !== nextModel[key])) state.contextUsage = null;
    state.native = objectCopy(data);
    // get_state.isStreaming can already be false between agent_end and retry.
    // Only agent_settled releases the session-level run latch.
    state.activity.agent ||= data.isStreaming === true;
    state.activity.compaction ||= data.isCompacting === true;
  } else if (event.command === "get_messages" && record(data) && Array.isArray(data.messages)) {
    delete state.history;
    const active = state.messages.find((item) => item.key === state.activeMessageKey && item.status === "streaming");
    rebuildMessages(state, data.messages);
    if (active && !state.messages.some((item) => item.key === active.key)) state.messages.push(active);
  } else if (event.command === "set_model" && record(data)) { state.native.model = objectCopy(data); state.contextUsage = null; }
  else if (event.command === "cycle_model" && record(data)) {
    if (record(data.model)) state.native.model = objectCopy(data.model);
    state.contextUsage = null;
    if (typeof data.thinkingLevel === "string") state.native.thinkingLevel = data.thinkingLevel;
  } else if (event.command === "cycle_thinking_level" && record(data) && typeof data.level === "string") {
    state.native.thinkingLevel = data.level;
  } else if (event.command === "bash" && record(data)) {
    const id = typeof event.id === "string" ? event.id : "unidentified";
    const previous = hasOwn(state.bash, id) ? state.bash[id] : undefined;
    dictionarySet(state.bash, id, { output: previous?.output ?? (typeof data.output === "string" ? data.output : ""), status: "complete", result: objectCopy(data) });
  }
  return state;
}

export function reduceSessionEvent(previous: SessionState, value: unknown): SessionState {
  if (!record(value) || typeof value.type !== "string") return previous;
  const event = value;
  let state = copyForEvent(previous, event);
  switch (event.type) {
    case "context_usage": {
      // Delayed responses from an old native conversation must not repaint a new one.
      if (event.sessionId !== state.native.sessionId) break;
      const usage = event.usage;
      state.contextUsage = record(usage) && typeof usage.contextWindow === "number" && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0
        ? {
          tokens: typeof usage.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens >= 0 ? usage.tokens : null,
          contextWindow: usage.contextWindow,
          percent: typeof usage.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens >= 0 ? usage.tokens / usage.contextWindow * 100 : null,
          source: "native-estimate",
        } : null;
      break;
    }
    case "response": state = receiveResponse(state, event); break;
    case "agent_start":
      state.activity.agent = true;
      state.native.isStreaming = true;
      break;
    case "agent_end":
      if (Array.isArray(event.messages)) for (const message of event.messages) putMessage(state, message, true);
      if (event.willRetry === true) state.activity.retry = true;
      // Deliberately do not release busy here; pi may still continue automatically.
      break;
    case "web_stopped":
      state.native.pendingMessageCount = 0;
      // All native work has ended because this session's process has exited.
      // Keep the already displayed partial content without claiming it was saved.
      state.retry = null;
      state.compaction = null;
      state.activity = { agent: false, compaction: false, retry: false, summarization: false };
      state.native.isStreaming = false;
      state.native.isCompacting = false;
      state.activeMessageKey = null;
      break;
    case "agent_settled":
      state.activity = { agent: false, compaction: false, retry: false, summarization: false };
      state.native.isStreaming = false;
      state.native.isCompacting = false;
      state.activeMessageKey = null;
      break;
    case "message_start": {
      clearErrorsForNewOutput(state, event.message);
      const entry = putMessage(state, event.message, false);
      if (entry?.message.role === "assistant" && entry.status === "streaming") state.activeMessageKey = entry.key;
      break;
    }
    case "message_update": updateMessage(state, event); break;
    case "message_end": {
      clearErrorsForNewOutput(state, event.message);
      const entry = putMessage(state, event.message, true);
      if (entry?.key === state.activeMessageKey) state.activeMessageKey = null;
      break;
    }
    case "turn_end":
      clearErrorsForNewOutput(state, event.message);
      putMessage(state, event.message, true);
      if (Array.isArray(event.toolResults)) for (const message of event.toolResults) putMessage(state, message, true);
      break;
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": updateTool(state, event); break;
    case "queue_update":
      if (strings(event.steering)) state.queue.steering = [...event.steering];
      if (strings(event.followUp)) state.queue.followUp = [...event.followUp];
      state.native.pendingMessageCount = state.queue.steering.length + state.queue.followUp.length;
      break;
    case "compaction_start":
    case "auto_compaction_start":
      if (state.contextUsage) state.contextUsage = { ...state.contextUsage, tokens: null, percent: null };
      state.activity.compaction = true;
      state.native.isCompacting = true;
      state.compaction = objectCopy(event);
      break;
    case "compaction_end":
    case "auto_compaction_end":
      state.activity.compaction = false;
      state.native.isCompacting = false;
      state.compaction = objectCopy(event);
      if (event.willRetry === true) state.activity.agent = true;
      if (typeof event.errorMessage === "string") addError(state, event);
      break;
    case "auto_retry_start":
      state.activity.retry = true;
      state.activity.agent = true;
      state.retry = objectCopy(event);
      break;
    case "auto_retry_end":
      state.activity.retry = false;
      state.retry = objectCopy(event);
      // A cancelled retry was stopped on purpose (user stop, or the registry
      // replacing a rate-limit retry with "继续"), so it is not a failure.
      if (event.success === false && typeof event.finalError === "string" && event.finalError !== "Retry cancelled") addError(state, event);
      break;
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start": state.activity.summarization = true; break;
    case "summarization_retry_finished": state.activity.summarization = false; break;
    case "extension_ui_request": extensionRequest(state, event); break;
    // The registry measures prompt-to-first-output itself and journals the
    // result, so a reconnect replays the same number instead of re-timing it.
    case "web_turn_timing": {
      const key = record(event.message) ? messageKey(event.message) : null;
      const waitMs = event.waitMs;
      if (key && event.message && (event.message as JsonObject).role === "assistant" && !hasOwn(state.wait, key)
        && typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs >= 0) dictionarySet(state.wait, key, waitMs);
      const userKey = event.userMessageKey;
      const timing = event.timing;
      if (typeof userKey === "string" && userKey.startsWith("user:") && record(timing) && timing.source === "rpc"
        && typeof timing.rpcStartedAt === "number" && Number.isFinite(timing.rpcStartedAt) && timing.rpcStartedAt >= 0
        && ["inputObservedMs", "firstOutputMs", "firstTextMs", "totalMs"].every(field => timing[field] === undefined
          || (typeof timing[field] === "number" && Number.isFinite(timing[field]) && timing[field] >= 0))
        && (timing.firstOutputKind === undefined || ["thinking", "text"].includes(String(timing.firstOutputKind)))
        && ["firstOutputMessageKey", "firstTextMessageKey"].every(field => timing[field] === undefined
          || (typeof timing[field] === "string" && timing[field].startsWith("assistant:")))
        && (timing.endReason === undefined || ["settled", "next_input", "stopped", "process_exit"].includes(String(timing.endReason)))) {
        const copied = Object.fromEntries(["source", "rpcStartedAt", "inputObservedMs", "firstOutputMs", "firstOutputKind",
          "firstOutputMessageKey", "firstTextMs", "firstTextMessageKey", "totalMs", "endReason"]
          .filter(field => timing[field] !== undefined).map(field => [field, timing[field]])) as unknown as TurnTiming;
        // First observations stay frozen, including if an older stage is replayed.
        dictionarySet(state.turnTimings, userKey, { ...copied, ...state.turnTimings[userKey] });
      }
      break;
    }
    // The registry also reduces outbound UI responses after writing them to pi.
    case "extension_ui_response":
      if (typeof event.id === "string" && (typeof event.value === "string" || typeof event.confirmed === "boolean" || event.cancelled === true)) {
        delete state.pendingUi[event.id];
        if (!state.resolvedUiIds.includes(event.id)) state.resolvedUiIds.push(event.id);
      }
      break;
    case "extension_error": if (typeof event.error === "string") addError(state, event); break;
    case "bash_execution_update": {
      if (typeof event.delta !== "string") break;
      const id = typeof event.id === "string" ? event.id : "unidentified";
      const current = hasOwn(state.bash, id) ? state.bash[id] : undefined;
      if (current?.status === "complete" || current?.status === "error") break;
      dictionarySet(state.bash, id, { output: (current?.output ?? "") + event.delta, status: "running" });
      break;
    }
  }
  return finishState(state);
}
