# pi CLI compatibility

The execution boundary is the installed, unmodified pi CLI in native RPC mode.
The server resolves the package's declared `bin.pi` (currently
`dist/bundle/cli.js` in `@earendil-works/pi-coding-agent` 0.84.3), or an explicit
`PI_WEB_PI_CLI`. It launches that executable with `--mode rpc`, the selected
working directory, and optionally an existing `--session` file.

The web app does not patch the SDK, wrap model streaming, inject system prompts,
replace tools, remap providers, add generation timeouts, or send automatic
"continue" messages. A Web-owned extension uses the public `setModel` API to fill
missing custom-model output budgets and synchronize the selected model after a
configuration reload, preserving the user's thinking level. Explicit model limits
and native context-headroom checks remain authoritative; see
[output-budget policy](output-budget-2026-10-11.md). Authentication, retry budgets,
context files, skills, extensions, compaction and session persistence remain pi's
responsibility. The process inherits the CLI environment, including an existing
`PI_CODING_AGENT_DIR`. An explicit web configuration may select another agent
directory; that is a user choice rather than an automatic migration.

CloudCLI informed the transport architecture: an agent process belongs to a
server session rather than a browser connection, events have sequence numbers,
and reconnecting clients obtain a current snapshot and resume live events.
CloudCLI provider implementations are not used to reconstruct pi's behavior.

## Native protocol rules

- JSONL is split on LF only, with optional trailing CR removed. `StringDecoder`
  preserves UTF-8 characters across chunks. Unicode U+2028 and U+2029 remain
  inside JSON strings.
- Requests are correlated by `id`. Native failure responses reject the request.
  Unsolicited events are forwarded unchanged and in stdout order.
- `message_update` contains deltas indexed by `contentIndex`, not a cumulative
  message snapshot. `message_end.message` is authoritative. Tool update
  `partialResult` already contains accumulated output and replaces earlier output.
- `agent_end` can precede retries, compaction or queued continuations. Only
  `agent_settled` means that no automatic continuation remains.
- Short read requests and abort acknowledgements have transport timeouts.
  Prompt acceptance, bash, compaction, model changes and extension commands do
  not have an application timeout. A transport timeout rejects only that
  request and never kills an agent task.
- Browser disconnection must not call `close()`. Explicit server shutdown or
  session disposal owns process termination. Exit is reported after stdout
  drains, and outstanding requests reject rather than hanging.

### Explicit web stop

The browser stop button calls the web-owned `POST /api/sessions/:id/stop` endpoint.
It cancels extension dialogs and sends native `abort` plus `abort_bash`. Pi 0.84.3
does not expose cancellation for compaction, branch summaries, or queued messages
through RPC `abort`. For those states the web stop disposes this session's process
after a short cancellation grace; other unresponsive work gets up to five seconds.
Native SIGTERM handles tracked bash children; the transport retains its existing
SIGKILL fallback. This never restarts or kills the whole web service.

Completed native messages remain on disk. Native termination does not guarantee
that an unfinished streaming message is persisted, so the UI says so and retains
its last visible snapshot. The web-owned `web_stopped` event settles that snapshot;
it is not fabricated native model output. Pending messages are returned to the
browser draft. Viewing the stopped snapshot does not restart the agent; a new
command can resume from the native transcript. No automatic continuation is sent.

## Snapshot and event ordering

Attach event listeners before `start()`. `start()` waits for a real `get_state`
response, not a fixed startup delay. Before accepting a first prompt, load
`get_messages`, `get_state`, commands, models and thinking levels.

The transport emits `frame(nativeFrame, sequence)` synchronously for every
parsed frame and `event(nativeEvent, sequence)` for unsolicited events. Apply a
`get_messages` snapshot in the `frame` listener at its response position, then
apply subsequent deltas in order. Awaiting `request()` alone is not an ordering
barrier: one stdout chunk can contain a response followed immediately by a
delta before the awaiting continuation executes. `responseSequence(response)`
returns the response's stable wire position for a journal/replay implementation.

Keep a server-side conversation reducer, the current in-flight assistant
message, queue state, and pending extension dialogs. Build reconnect snapshots
from this state; native `get_messages` alone may omit an in-flight message.
Replay only events newer than the snapshot cursor. Do not replay deltas already
represented by the snapshot. Resynchronize completed native history with
`get_messages` at settled boundaries. For complete pre-compaction history and
branches, use `get_entries` / `get_tree`, not only `get_messages`.

## Known RPC versus interactive CLI boundaries

1. Built-in TUI commands such as `/settings` and `/hotkeys` do not run through
   `prompt`. The UI maps supported built-ins to their native RPC commands.
   `get_commands` supplies extension commands, prompt templates and skills.
2. Implement extension UI `select`, `confirm`, `input`, and `editor` requests
   with matching `extension_ui_response` ids. These responses have no RPC
   acknowledgement and use `send()`. Retain pending dialogs over reconnects.
   `notify`, `setStatus`, `setWidget`, `setTitle`, and `set_editor_text` are
   fire-and-forget display updates.
3. Native RPC does not implement TUI `custom()` views, custom terminal headers,
   footers or editor components. It cannot reproduce arbitrary terminal-only
   extensions without a separate terminal UI.
4. On initial RPC startup, untrusted project `.pi` settings and executable
   resources do not receive the interactive CLI trust dialog. Existing native
   trust decisions still apply. Only pass `--approve` after an explicit project
   trust choice; never enable it globally to hide this difference.
5. Resuming the same session in multiple writers can conflict. The web server
   must prevent duplicate active writers for a session and should not claim
   concurrent CLI editing is synchronized automatically.
6. SDK upgrades can change the native RPC protocol. Pin the tested version and
   run transport and event-reducer checks before upgrading it.
7. Ordinary extension dialogs raised during an initialized RPC session are
   supported. In pi 0.84.3, initial `runRpcMode()` first awaits
   `rebindSession()` / `bindExtensions()` and the extension `session_start`
   handlers, then attaches its stdin reader. An extension that awaits
   `ctx.ui.confirm()`, `input()`, `select()`, or `editor()` inside that initial
   startup handler can therefore wait before RPC is able to receive its answer.
   This native initialization limitation is not solved by the web UI; the SDK
   remains unchanged. Avoid claiming arbitrary startup-interactive extensions
   are equivalent to their TUI behavior.

## Validation

`test/rpc-process.test.ts` exercises a fake CLI subprocess, without contacting a
model: native arguments/config inheritance, split UTF-8 and Unicode separators,
out-of-order responses, failures, snapshot ordering, short-query timeouts,
uncapped long commands, extension UI replies, process exit and shutdown.
These tests validate transport behavior. They do not claim live-provider or
arbitrary extension compatibility.

### Native offline smoke: 2026-09-30

Run `node --import tsx scripts/check-native-rpc.ts`. The script creates and
removes its own temporary workspace and agent directory, clears inherited
configuration/authentication environment variables, sets `PI_OFFLINE=true`,
and sends only `get_state` and `get_commands`. It does not send a prompt or
make a model request. Every probe has a four-second timeout, with an overall
15-second hard deadline and explicit exit codes (0 passes live transport,
1 fails live transport, 2 fails the smoke setup/deadline).

In the earlier restricted execution environment, the live `PiRpcProcess` probe failed with the
exact error `The pi process exited (0).` The process exited before replying.
A diagnostic fallback using the same unmodified native CLI with ordinary
files as stdin/stdout returned both successful native responses, exited 0,
produced zero stderr bytes, and did not time out. The script correctly exited
1 overall: healthy CLI file-descriptor I/O is not a passing live transport.

The issue is reproducible independently of pi: a spawned Node subprocess
using `console.log` with piped stdout produces no output here, while the same
subprocess with inherited stdout or `fs.writeSync(1, ...)` works. Node's
socket-backed standard-stream wrappers are therefore an unresolved limitation
of this environment. The fake test CLI uses descriptor I/O so the transport
tests can execute; production code does not patch or replace pi's standard
streams. Rerun the native smoke in the deployment environment before claiming
end-to-end RPC readiness. No live-provider parity was tested.

### Validation after execution restrictions were lifted

With ordinary local process and socket permissions enabled later in the same
session, the unmodified native RPC smoke passed. The backend integration test
also passed using an isolated agent directory and a transcript created by the
native `SessionManager`: concurrent resume returned one runtime, `get_messages`
restored both stored messages, the native name and cwd survived, and native
`export_html` contained the expected session data. These checks made no model
request and did not use user credentials.

The backend's initial 12 integration tests passed in that environment, including
actual HTTP/WebSocket authentication, origin checks, reconnect replay, and the
native session test. When restrictions were subsequently restored, a fresh
server listen failed with `EPERM`; this does not invalidate the earlier recorded
run and is not worked around by changing pi. Final clone/fork checks use a mock
native transport to verify response ordering, `cancelled` handling, historical
tool hydration, and name/cwd preservation; they do not claim additional native
subprocess execution under the restored restrictions.
