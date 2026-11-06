import assert from "node:assert/strict";
import test from "node:test";
import { createSessionState, reduceSessionEvent, serializeState, type JsonObject, type SessionState } from "../shared/session-state.js";

const assistant = (timestamp = 10, content: unknown[] = []): JsonObject => ({
  role: "assistant", timestamp, content, provider: "anthropic", model: "claude-sonnet-4-6", stopReason: "pending",
});
const messageEvent = (type: string, message: unknown) => ({ type, message });
const delta = (type: string, contentIndex: number, data: JsonObject = {}) => ({
  type: "message_update", usage: { input: 24, output: 3 }, assistantMessageEvent: { type, contentIndex, ...data },
});
const apply = (events: unknown[], state = createSessionState()) => events.reduce<SessionState>(reduceSessionEvent, state);
const block = (state: SessionState, index: number): JsonObject => (state.messages[0].message.content as JsonObject[])[index];
const ui = (id: string, method: string, data: JsonObject = {}) => ({ type: "extension_ui_request", id, method, ...data });

test('resumed thinking, text, and tool output clear generation errors but preserve operation failures', () => {
  const retryError = { type: 'auto_retry_end', success: false, finalError: '429' };
  const promptError = { type: 'response', command: 'prompt', success: false, error: 'Request timed out' };
  const operationError = { type: 'response', command: 'set_model', success: false, error: 'Invalid model' };
  const extensionError = { type: 'extension_error', error: 'Extension failed' };
  const failed = apply([retryError, promptError, operationError, extensionError]);
  for (const output of [delta('thinking_delta', 0, { delta: 'Let me check' }), delta('text_delta', 0, { delta: 'Recovered' }), delta('toolcall_start', 0, { id: 'call', toolName: 'read' })]) {
    let state = apply([{ type: 'agent_start' }, messageEvent('message_start', assistant()), delta('thinking_start', 1)], failed);
    assert.deepEqual(state.errors, failed.errors, 'empty starts are not recovery');
    state = reduceSessionEvent(state, output);
    assert.deepEqual(state.errors, [operationError, extensionError]);
    assert.equal(failed.errors.length, 4, 'previous state remains immutable');
    state = reduceSessionEvent(state, retryError);
    assert.equal(state.errors.at(-1)?.finalError, '429', 'a new failure is still visible');
  }
});

test('completion-only recovery clears generation errors without letting history replay clear later failures', () => {
  const error = { type: 'auto_retry_end', success: false, finalError: 'Request timed out' };
  const recovered = { ...assistant(20, [{ type: 'text', text: 'Recovered' }]), stopReason: 'stop' };
  let state = apply([error, messageEvent('message_end', recovered)]);
  assert.deepEqual(state.errors, []);
  state = apply([error, messageEvent('message_end', recovered)], state);
  assert.deepEqual(state.errors, [error]);
  state = reduceSessionEvent(state, { type: 'response', command: 'get_messages', success: true, data: { messages: [recovered] } });
  assert.deepEqual(state.errors, [error]);
});

test("initial native messages retain stable keys and snapshots never share references", () => {
  const message = { role: "user", timestamp: 1, content: "hello" };
  const native = { sessionId: "session-a", model: { id: "sonnet" }, isStreaming: false };
  const state = createSessionState([message, message, null, { role: "bad" }], native);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].key, "user:1");
  assert.equal(state.busy, false);
  const snapshot = serializeState(state);
  snapshot.messages[0].message.content = "changed";
  (snapshot.native.model as JsonObject).id = "changed";
  assert.equal(state.messages[0].message.content, "hello");
  assert.equal((state.native.model as JsonObject).id, "sonnet");
  assert.equal(message.content, "hello");
  assert.deepEqual(JSON.parse(JSON.stringify(state)), structuredClone(state));
});

test("assembles text and thinking by contentIndex without cumulative message snapshots", () => {
  const start = messageEvent("message_start", assistant());
  const state = apply([
    start, delta("thinking_start", 0), delta("thinking_delta", 0, { delta: "先检查" }),
    delta("text_start", 1), delta("text_delta", 1, { delta: "ha" }),
    start, // Replay must preserve already assembled blocks.
    delta("text_start", 1), delta("text_delta", 1, { delta: "ha" }),
    delta("thinking_delta", 0, { delta: "接口" }),
    delta("thinking_end", 0, { content: "先检查接口" }),
    delta("text_end", 1, { content: "haha" }),
    delta("text_end", 1, { content: "haha" }),
  ]);
  assert.deepEqual(block(state, 0), { type: "thinking", thinking: "先检查接口" });
  assert.deepEqual(block(state, 1), { type: "text", text: "haha" });
  assert.deepEqual(state.messages[0].message.usage, { input: 24, output: 3 });
  assert.equal(state.messages.length, 1);
  // Equal deltas are legitimate tokens; sequence deduplication is the transport's job.
  assert.equal(block(state, 1).text, "haha");
});

test("buffers incomplete and nested tool argument JSON, then accepts authoritative toolcall_end", () => {
  let state = apply([
    messageEvent("message_start", assistant()),
    delta("toolcall_start", 0, { id: "call-1", toolName: "write" }),
    delta("toolcall_delta", 0, { delta: '{"path":"src/' }),
  ]);
  assert.equal(state.messages[0].partialArguments[0], '{"path":"src/');
  assert.deepEqual(block(state, 0).arguments, {});
  state = reduceSessionEvent(state, delta("toolcall_delta", 0, { delta: 'a.ts","options":{"tabs":false}}' }));
  assert.deepEqual(block(state, 0).arguments, { path: "src/a.ts", options: { tabs: false } });
  const toolCall = { type: "toolCall", id: "call-1", name: "write", arguments: { path: "src/a.ts", content: "final" } };
  state = reduceSessionEvent(state, delta("toolcall_end", 0, { toolCall }));
  assert.deepEqual(block(state, 0), toolCall);
  assert.deepEqual(state.messages[0].partialArguments, {});
  assert.deepEqual(reduceSessionEvent(state, delta("toolcall_end", 0, { toolCall })), state);
});

test("message_end replaces partial content and repeated completion paths never append twice", () => {
  const final = { ...assistant(), content: [{ type: "thinking", thinking: "分析", thinkingSignature: "signed" }, { type: "text", text: "完成" }], stopReason: "stop" };
  const toolResult = { role: "toolResult", timestamp: 11, toolCallId: "call-1", content: [{ type: "text", text: "ok" }] };
  const state = apply([
    messageEvent("message_start", assistant()), delta("text_delta", 0, { delta: "partial" }),
    messageEvent("message_end", final), messageEvent("message_end", final),
    { type: "turn_end", message: final, toolResults: [toolResult] },
    { type: "agent_end", messages: [final, toolResult], willRetry: false },
    delta("text_delta", 0, { delta: "late duplicate" }),
  ]);
  assert.equal(state.messages.length, 2);
  assert.deepEqual(state.messages[0].message, final);
  assert.equal(state.messages[0].status, "complete");
  assert.equal(state.activeMessageKey, null);
  const collision = createSessionState([toolResult, { ...toolResult, toolCallId: "call-2" }]);
  assert.equal(collision.messages.length, 2);
});

test("tool progress is a cumulative replacement, correlated independently from assistant content", () => {
  const start = { type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "npm test" } };
  const update = (text: string) => ({ type: "tool_execution_update", toolCallId: "tool-1", partialResult: { content: [{ type: "text", text }] } });
  let state = apply([start, update("a"), update("ab"), update("ab")]);
  assert.deepEqual(state.tools["tool-1"].result, { content: [{ type: "text", text: "ab" }] });
  const end = { type: "tool_execution_end", toolCallId: "tool-1", result: { content: [{ type: "text", text: "failed" }], details: { exitCode: 1 } }, isError: true };
  state = reduceSessionEvent(state, end);
  assert.equal(state.tools["tool-1"].status, "error");
  assert.deepEqual(state.tools["tool-1"].args, { command: "npm test" });
  assert.deepEqual(apply([start, update("stale"), end], state), state);
});

test("agent_end and retry completion stay busy until agent_settled, including get_state gaps", () => {
  let state = apply([
    { type: "agent_start" }, { type: "agent_end", messages: [], willRetry: false },
    { type: "response", command: "get_state", success: true, data: { sessionId: "a", isStreaming: false, isCompacting: false } },
  ]);
  assert.equal(state.busy, true);
  state = apply([
    { type: "auto_retry_start", attempt: 1, delayMs: 2000, errorMessage: "overloaded" },
    { type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded" },
  ], state);
  assert.equal(state.busy, true);
  assert.equal(state.errors.length, 1);
  state = reduceSessionEvent(state, { type: "agent_settled" });
  assert.equal(state.busy, false);
  assert.equal(state.native.isStreaming, false);
  assert.deepEqual(reduceSessionEvent(state, { type: "agent_settled" }), state);
});

test("manual compaction, overflow continuation and summarization retries have separate busy lifetimes", () => {
  let state = reduceSessionEvent(createSessionState(), { type: "compaction_start", reason: "manual" });
  assert.equal(state.busy, true);
  state = apply([{ type: "summarization_retry_scheduled", attempt: 1 }, { type: "compaction_end", reason: "manual", result: {}, willRetry: false }], state);
  assert.equal(state.busy, true);
  state = reduceSessionEvent(state, { type: "summarization_retry_finished" });
  assert.equal(state.busy, false);
  state = apply([{ type: "compaction_start", reason: "overflow" }, { type: "compaction_end", reason: "overflow", result: {}, willRetry: true }], state);
  assert.equal(state.busy, true);
  assert.equal(reduceSessionEvent(state, { type: "agent_settled" }).busy, false);
});

test("queue snapshots replace contents and queued continuation does not settle an active run", () => {
  let state = apply([
    { type: "agent_start" }, { type: "queue_update", steering: ["check errors"], followUp: ["summarize"] },
    { type: "agent_end", messages: [] },
  ]);
  assert.equal(state.busy, true);
  assert.equal(state.native.pendingMessageCount, 2);
  state = apply([{ type: "queue_update", steering: [], followUp: ["summarize"] }, { type: "queue_update", steering: [], followUp: ["summarize"] }], state);
  assert.deepEqual(state.queue, { steering: [], followUp: ["summarize"] });
  assert.equal(state.native.pendingMessageCount, 1);
  state = apply([{ type: "queue_update", steering: [], followUp: [] }, { type: "agent_settled" }], state);
  assert.equal(state.busy, false);
});

test("all extension dialogs survive a serialized reconnect and resolved requests stay resolved", () => {
  const requests = [
    ui("select", "select", { title: "Model", options: ["one", "two"] }),
    ui("confirm", "confirm", { title: "Run?", message: "Proceed" }),
    ui("input", "input", { title: "Name", placeholder: "name", timeout: 1000 }),
    ui("editor", "editor", { title: "Edit", prefill: "existing\ntext" }),
  ];
  let state = apply(requests);
  assert.equal(Object.keys(state.pendingUi).length, 4);
  assert.equal(state.busy, true);
  state = JSON.parse(JSON.stringify(serializeState(state))) as SessionState;
  state = apply([
    { type: "response", command: "get_state", success: true, data: { sessionId: "a", isStreaming: false } },
    { type: "response", command: "get_messages", success: true, data: { messages: [] } },
  ], state);
  assert.equal(Object.keys(state.pendingUi).length, 4);
  state = apply([
    { type: "extension_ui_response", id: "select", value: "two" },
    { type: "extension_ui_response", id: "confirm", confirmed: false },
    { type: "extension_ui_response", id: "input", cancelled: true },
    { type: "extension_ui_response", id: "editor", value: "edited" },
    ...requests,
  ], state);
  assert.deepEqual(state.pendingUi, {});
  assert.equal(state.busy, false);
  assert.equal(state.resolvedUiIds.length, 4);
});

test("fire-and-forget UI is visible but does not create pending dialogs or block the run", () => {
  const notify = ui("notice", "notify", { message: "Saved", notifyType: "info" });
  let state = apply([
    notify, notify, ui("status", "setStatus", { statusKey: "git", statusText: "main" }),
    ui("widget", "setWidget", { widgetKey: "plan", widgetLines: ["Read", "Write"], widgetPlacement: "belowEditor" }),
    ui("title", "setTitle", { title: "Project" }), ui("editor", "set_editor_text", { text: "Try again" }),
  ]);
  assert.equal(state.busy, false);
  assert.deepEqual(state.pendingUi, {});
  assert.equal(state.extension.notifications.length, 1);
  assert.deepEqual(state.extension.status, { git: "main" });
  assert.deepEqual(state.extension.widgets.plan, { lines: ["Read", "Write"], placement: "belowEditor" });
  assert.equal(state.extension.title, "Project");
  assert.equal(state.extension.editorText, "Try again");
  state = apply([ui("clear-status", "setStatus", { statusKey: "git" }), ui("clear-widget", "setWidget", { widgetKey: "plan" })], state);
  assert.deepEqual(state.extension.status, {});
  assert.deepEqual(state.extension.widgets, {});
});

test("new or switched sessions discard old messages, queues, tools and extension state; cancellation preserves it", () => {
  const old = apply([
    { type: "agent_start" }, messageEvent("message_end", assistant()),
    { type: "queue_update", steering: ["next"], followUp: [] },
    ui("confirm", "confirm", { title: "Continue", message: "Continue?" }),
  ], createSessionState([], { sessionId: "old", sessionFile: "/old", model: { id: "sonnet" } }));
  for (const command of ["new_session", "switch_session", "fork", "clone"]) {
    const cancelled = reduceSessionEvent(old, { type: "response", command, success: true, data: { cancelled: true } });
    assert.deepEqual(cancelled, old);
    const reset = reduceSessionEvent(old, { type: "response", command, success: true, data: { cancelled: false } });
    assert.equal(reset.messages.length, 0);
    assert.deepEqual(reset.pendingUi, {});
    assert.equal(reset.busy, false);
    assert.equal(reset.native.sessionId, undefined);
    assert.equal(reset.native.pendingMessageCount, 0);
  }
  const changed = reduceSessionEvent(old, { type: "response", command: "get_state", success: true, data: { sessionId: "new", isStreaming: false } });
  assert.equal(changed.messages.length, 0);
  assert.equal(changed.native.sessionId, "new");
});

test("native hydration preserves a live partial message omitted from get_messages", () => {
  let state = apply([messageEvent("message_start", assistant()), delta("text_delta", 0, { delta: "in progress" })]);
  state = reduceSessionEvent(state, { type: "response", command: "get_messages", success: true, data: { messages: [{ role: "user", timestamp: 1, content: "request" }] } });
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages[1].status, "streaming");
  assert.equal(state.activeMessageKey, state.messages[1].key);
});

test("malformed JSON-shaped events are ignored and extension keys cannot pollute object prototypes", () => {
  const state = createSessionState();
  for (const event of [null, 1, [], {}, { type: "message_start", message: { role: "assistant" } }, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: -1, delta: "oops" } }, ui("bad", "select", { title: "bad", options: 5 }), { type: "queue_update", steering: "bad" }]) {
    assert.doesNotThrow(() => reduceSessionEvent(state, event));
  }
  const next = apply([ui("__proto__", "input", { title: "valid" }), ui("status", "setStatus", { statusKey: "__proto__", statusText: "data" })]);
  assert.equal(Object.hasOwn(next.pendingUi, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(next.pendingUi), Object.prototype);
  assert.equal(Object.hasOwn(serializeState(next).extension.status, "__proto__"), true);
});

test("event bursts do not mutate inputs and an entirely replayed completed run is idempotent", () => {
  const start = messageEvent("message_start", assistant());
  const final = { ...assistant(), content: [{ type: "text", text: "done" }], stopReason: "stop" };
  const events = [{ type: "agent_start" }, start, delta("text_start", 0), delta("text_delta", 0, { delta: "done" }), messageEvent("message_end", final), { type: "agent_end", messages: [final] }, { type: "agent_settled" }];
  const before = structuredClone(events);
  const initial = createSessionState();
  const result = apply(events, initial);
  assert.deepEqual(events, before);
  assert.equal(initial.messages.length, 0);
  assert.deepEqual(apply(events, result), result);
});

test("direct bash output keeps streamed output even when the native final result is truncated", () => {
  const state = apply([
    { type: "bash_execution_update", id: "bash-1", delta: "first\n" },
    { type: "bash_execution_update", id: "bash-1", delta: "last\n" },
    { type: "response", command: "bash", id: "bash-1", success: true, data: { output: "last\n", truncated: true } },
  ]);
  assert.equal(state.bash["bash-1"].output, "first\nlast\n");
  assert.equal(state.bash["bash-1"].status, "complete");
});

test("token and tool progress share long immutable history instead of copying all prior bytes", () => {
  const history = Array.from({ length: 240 }, (_, timestamp) => assistant(timestamp, [{ type: "text", text: `entry ${timestamp}: ${"code and output\n".repeat(200)}` }]));
  let before = createSessionState(history);
  before = apply([
    { type: "tool_execution_end", toolCallId: "old-tool", result: { content: [{ type: "text", text: "long output\n".repeat(5000) }] }, isError: false },
    { type: "tool_execution_start", toolCallId: "running-tool", toolName: "bash", args: { command: "npm test" } },
    messageEvent("message_start", assistant(500, [{ type: "thinking", thinking: "already complete" }, { type: "text", text: "Hello" }])),
  ], before);
  const lastIndex = before.messages.length - 1;
  const oldActive = before.messages[lastIndex];
  const oldBlocks = oldActive.message.content as JsonObject[];
  const next = reduceSessionEvent(before, delta("text_delta", 1, { delta: " world" }));
  for (let index = 0; index < history.length; index++) assert.strictEqual(next.messages[index], before.messages[index]);
  assert.notStrictEqual(next.messages, before.messages);
  assert.notStrictEqual(next.messages[lastIndex], oldActive);
  assert.strictEqual((next.messages[lastIndex].message.content as JsonObject[])[0], oldBlocks[0]);
  assert.equal(oldBlocks[1].text, "Hello");
  assert.equal((next.messages[lastIndex].message.content as JsonObject[])[1].text, "Hello world");
  assert.strictEqual(next.tools, before.tools);
  assert.strictEqual(next.extension, before.extension);
  const progress = reduceSessionEvent(next, { type: "tool_execution_update", toolCallId: "running-tool", partialResult: { content: [{ type: "text", text: "tests pass" }] } });
  assert.strictEqual(progress.messages, next.messages);
  assert.strictEqual(progress.tools["old-tool"], next.tools["old-tool"]);
  assert.notStrictEqual(progress.tools["running-tool"], next.tools["running-tool"]);
  assert.strictEqual(progress.tools["running-tool"].args, next.tools["running-tool"].args);
  assert.equal(next.tools["running-tool"].result, null);
  assert.deepEqual(progress.tools["running-tool"].result, { content: [{ type: "text", text: "tests pass" }] });
});

test("content index gaps remain fillable after JSON snapshot recovery", () => {
  let state = apply([messageEvent("message_start", assistant()), delta("text_delta", 2, { delta: "third" })]);
  assert.deepEqual(state.messages[0].message.content, [null, null, { type: "text", text: "third" }]);
  state = JSON.parse(JSON.stringify(state)) as SessionState;
  state = reduceSessionEvent(state, delta("thinking_delta", 0, { delta: "first" }));
  assert.deepEqual(block(state, 0), { type: "thinking", thinking: "first" });
  assert.deepEqual(block(state, 2), { type: "text", text: "third" });
});

test('native context usage belongs to one session and clears across resets and compaction', () => {
  let state = createSessionState([], { sessionId: 'one', model: { id: 'm', contextWindow: 1000 } });
  const usage = { type: 'context_usage', sessionId: 'one', usage: { tokens: 200, contextWindow: 1000, percent: 20 } };
  state = reduceSessionEvent(state, usage);
  assert.deepEqual(state.contextUsage, { tokens: 200, contextWindow: 1000, percent: 20, source: 'native-estimate' });
  assert.equal(reduceSessionEvent(state, { ...usage, sessionId: 'other' }).contextUsage?.tokens, 200);
  state = reduceSessionEvent(state, { type: 'compaction_start' });
  assert.equal(state.contextUsage?.tokens, null);
  state = reduceSessionEvent(state, { ...usage, usage: { tokens: null, contextWindow: 1000, percent: null } });
  assert.equal(state.contextUsage?.percent, null);
  state = reduceSessionEvent(state, { type: 'response', command: 'new_session', success: true, data: { cancelled: false } });
  assert.equal(state.contextUsage, null);
  assert.equal(reduceSessionEvent(state, usage).contextUsage, null);
});

test('model changes invalidate context window and malformed usage never becomes zero', () => {
  const initial = createSessionState([], { sessionId: 'one', model: { id: 'old', contextWindow: 1000 } });
  const state = reduceSessionEvent(initial, { type: 'context_usage', sessionId: 'one', usage: { tokens: 200, contextWindow: 1000 } });
  const changed = reduceSessionEvent(state, { type: 'response', command: 'get_state', success: true, data: { sessionId: 'one', model: { id: 'new', contextWindow: 2000 } } });
  assert.equal(changed.contextUsage, null);
  const invalid = reduceSessionEvent(state, { type: 'context_usage', sessionId: 'one', usage: { tokens: -1, contextWindow: 1000 } });
  assert.equal(invalid.contextUsage?.tokens, null);
  assert.equal(invalid.contextUsage?.percent, null);
});

test('context refresh shares immutable history without changing the prior state', () => {
  const initial = createSessionState([{ role: 'user', timestamp: 1, content: 'history'.repeat(10000) }], { sessionId: 'one' });
  const state = reduceSessionEvent(initial, { type: 'context_usage', sessionId: 'one', usage: { tokens: 200, contextWindow: 1000 } });
  assert.notEqual(state, initial);
  assert.equal(state.messages, initial.messages);
  assert.equal(state.tools, initial.tools);
  assert.equal(state.native, initial.native);
  assert.equal(initial.contextUsage, null);
  const next = reduceSessionEvent(state, { type: 'context_usage', sessionId: 'one', usage: { tokens: 300, contextWindow: 1000 } });
  assert.equal(state.contextUsage?.tokens, 200);
  assert.equal(next.contextUsage?.tokens, 300);
  assert.equal(next.messages, initial.messages);
});

test('first-output timing preserves earlier snapshots and shares transcript', () => {
  const initial = createSessionState([assistant(10)]);
  Object.freeze(initial.wait);
  const state = reduceSessionEvent(initial, { type: 'web_turn_timing', message: assistant(10), waitMs: 1250 });
  assert.deepEqual(initial.wait, {});
  assert.deepEqual(state.wait, { 'assistant:10': 1250 });
  assert.strictEqual(state.messages, initial.messages);
  Object.freeze(state.wait);
  const next = reduceSessionEvent(state, { type: 'web_turn_timing', message: assistant(20), waitMs: 2500 });
  assert.deepEqual(state.wait, { 'assistant:10': 1250 });
  assert.deepEqual(next.wait, { 'assistant:10': 1250, 'assistant:20': 2500 });
});

test('timing stages accept old caches, reject malformed metrics, and keep first observations immutable', () => {
  const oldCache = createSessionState([assistant(10)]);
  delete (oldCache as Partial<typeof oldCache>).turnTimings;
  const initial = reduceSessionEvent(oldCache, { type: 'web_turn_timing', userMessageKey: 'user:1',
    timing: { source: 'rpc', rpcStartedAt: 1000, inputObservedMs: 5, firstOutputMs: 20, firstOutputKind: 'thinking', firstOutputMessageKey: 'assistant:10', extra: 'must not persist' } });
  Object.freeze(initial.turnTimings); Object.freeze(initial.turnTimings['user:1']); Object.freeze(initial.wait);
  const finished = reduceSessionEvent(initial, { type: 'web_turn_timing', userMessageKey: 'user:1', message: assistant(10), waitMs: 100,
    timing: { source: 'rpc', rpcStartedAt: 1000, firstOutputMs: 80, firstTextMs: 100, firstTextMessageKey: 'assistant:10', totalMs: 900, endReason: 'settled' } });
  assert.equal(initial.turnTimings['user:1'].totalMs, undefined);
  assert.equal(finished.turnTimings['user:1'].firstOutputMs, 20);
  assert.equal(finished.turnTimings['user:1'].firstTextMs, 100);
  assert.equal(finished.turnTimings['user:1'].totalMs, 900);
  assert.equal((finished.turnTimings['user:1'] as any).extra, undefined);
  assert.equal(finished.messages, initial.messages);
  assert.equal(finished.tools, initial.tools);
  const stale = reduceSessionEvent(finished, { type: 'web_turn_timing', userMessageKey: 'user:1', message: assistant(10), waitMs: 500,
    timing: { source: 'rpc', rpcStartedAt: 1000, firstOutputMs: 50 } });
  assert.deepEqual(stale.turnTimings, finished.turnTimings);
  assert.equal(stale.wait['assistant:10'], 100);
  for (const timing of [
    { source: 'rpc', rpcStartedAt: -1 }, { source: 'rpc', rpcStartedAt: 1000, firstTextMs: NaN },
    { source: 'rpc', rpcStartedAt: 1000, totalMs: -1 }, { source: 'rpc', rpcStartedAt: 1000, firstOutputKind: 'tool' },
    { source: 'rpc', rpcStartedAt: 1000, firstOutputMessageKey: 'user:2' }, { source: 'rpc', rpcStartedAt: 1000, endReason: 'message_end' },
  ]) {
    const invalid = reduceSessionEvent(stale, { type: 'web_turn_timing', userMessageKey: 'user:2', timing });
    assert.equal(invalid.turnTimings['user:2'], undefined);
  }
  const userOutput = reduceSessionEvent(stale, { type: 'web_turn_timing', message: { role: 'user', timestamp: 2 }, waitMs: 1 });
  assert.equal(userOutput.wait['user:2'], undefined);
});

test('turn boundaries and control events share history and never mutate frozen snapshots', () => {
  const freeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  };
  const history = assistant(1, [{ type: 'text', text: 'unchanged history'.repeat(10000) }]);
  const final = assistant(10, [{ type: 'text', text: 'finished' }]);
  const toolResult = { role: 'toolResult', timestamp: 11, toolCallId: 't', toolName: 'bash', content: [{ type: 'text', text: 'output' }] };
  const events: JsonObject[] = [
    { type: 'agent_start' }, messageEvent('message_start', assistant()),
    delta('text_delta', 0, { delta: 'finished' }), messageEvent('message_end', final),
    { type: 'tool_execution_start', toolCallId: 't', toolName: 'bash', args: { command: 'ls' } },
    { type: 'tool_execution_update', toolCallId: 't', partialResult: { content: [] } },
    { type: 'tool_execution_end', toolCallId: 't', result: { content: [] } },
    { type: 'turn_end', message: final, toolResults: [toolResult] },
    { type: 'agent_end', messages: [final, toolResult] },
    { type: 'queue_update', steering: ['queued'], followUp: ['later'] },
    ui('n', 'notify', { message: 'notice' }),
    ui('s', 'setStatus', { statusKey: '__proto__', statusText: 'working' }),
    ui('s2', 'setStatus', { statusKey: '__proto__', statusText: null }),
    ui('w', 'setWidget', { widgetKey: 'w', widgetLines: ['hello'] }),
    ui('w2', 'setWidget', { widgetKey: 'w', widgetLines: null }),
    ui('title', 'setTitle', { title: 'title' }), ui('editor', 'set_editor_text', { text: 'draft' }),
    ui('dialog', 'confirm', { title: 'Continue', message: 'Continue?' }),
    { type: 'extension_ui_response', id: 'dialog', confirmed: true },
    { type: 'extension_error', error: 'failed' },
    { type: 'compaction_start' }, { type: 'compaction_end', errorMessage: 'failed' },
    { type: 'auto_retry_start' }, { type: 'auto_retry_end', success: false, finalError: 'failed' },
    { type: 'summarization_retry_scheduled' }, { type: 'summarization_retry_finished' },
    { type: 'bash_execution_update', id: 'b', delta: 'hello' },
    { type: 'response', command: 'bash', id: 'b', success: true, data: { output: 'hello' } },
    { type: 'response', command: 'set_model', success: true, data: { id: 'm', contextWindow: 1000 } },
    { type: 'response', command: 'cycle_model', success: true, data: { model: { id: 'm2' }, thinkingLevel: 'high' } },
    { type: 'response', command: 'cycle_thinking_level', success: true, data: { level: 'low' } },
    { type: 'response', command: 'get_state', success: true, data: { sessionId: 'one', isStreaming: false } },
    { type: 'response', command: 'unknown', success: false, error: 'failed' },
    { type: 'agent_settled' },
  ];
  let state = createSessionState([history], { sessionId: 'one' });
  const originalHistory = state.messages[0];
  for (const event of events) {
    freeze(state);
    freeze(event);
    state = reduceSessionEvent(state, event);
    assert.strictEqual(state.messages[0], originalHistory, String(event.type));
  }
  assert.equal(state.messages[2].message.role, 'toolResult');
  assert.equal(state.tools.t.status, 'complete');
  assert.equal(state.busy, false);
  assert.equal(state.bash.b.output, 'hello');
  assert.equal(state.extension.notifications.length, 1);
  assert.equal(state.pendingUi.dialog, undefined);
  assert.equal(state.errors.length, 4);
  // A native refresh may replace the transcript, but must not mutate the old
  // tool dictionary or discard a streaming assistant absent from that refresh.
  state = reduceSessionEvent(state, messageEvent('message_start', assistant(99)));
  const active = state.messages.at(-1);
  freeze(state);
  const refreshed = reduceSessionEvent(state, { type: 'response', command: 'get_messages', success: true, data: { messages: [history, toolResult] } });
  assert.strictEqual(refreshed.messages.at(-1), active);
  assert.equal(state.messages.length, 4);
  assert.equal(refreshed.messages.length, 3);
});

test("rebuilding a long transcript keeps the last copy of a key and resolves tool arguments", () => {
  const messages: JsonObject[] = [];
  for (let i = 0; i < 3000; i++) {
    messages.push(assistant(i * 2, [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `f${i}` } }]));
    messages.push({ role: "toolResult", timestamp: i * 2 + 1, toolCallId: `call-${i}`, toolName: "read", content: [] });
  }
  messages.push({ ...assistant(0, [{ type: "text", text: "replaced" }]) });
  const started = performance.now();
  const state = createSessionState(messages);
  assert.ok(performance.now() - started < 1000);
  assert.equal(state.messages.length, 6000);
  assert.deepEqual(state.messages[0].message.content, [{ type: "text", text: "replaced" }]);
  assert.deepEqual(state.tools["call-2999"].args, { path: "f2999" });
  const rebuilt = reduceSessionEvent(state, { type: "response", command: "get_messages", success: true, data: { messages } });
  assert.equal(rebuilt.messages.length, 6000);
  assert.deepEqual(rebuilt.tools["call-0"].args, { path: "f0" });
});
