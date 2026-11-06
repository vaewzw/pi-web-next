# Native browser fixture

The browser checks run the real pi CLI against a deterministic HTTP model server.
They do not fabricate pi RPC or WebSocket events. The native `read` and `bash`
tools execute in a temporary workspace. No real provider account or paid request
is used, and `~/.pi` is left untouched.

```sh
npm run build
npx playwright install chromium
node scripts/check-browser.mjs
```

Additional native extension dialogs and shell-command checks are available with
`node scripts/check-browser.mjs --supplement`. This mode writes to
`artifacts/browser-supplement/`, preserving the original baseline evidence.
It checks `!`/`!!` native bash mapping, stopping a long shell command, and a
user-level `/fixture-dialog` extension through select, confirm, input and editor,
including reconnect while an input dialog is pending.

Evidence is written to `artifacts/browser/report.json` and PNG screenshots.
Set `PI_WEB_BROWSER_PATH` to use an existing Chromium executable. Temporary
model configuration, auth, sessions and files are removed after the check.

For an interactive fixture, leave this process running:

```sh
node scripts/mock-provider.mjs --port 6101
```

The process prints an isolated `agentDir` and `cwd`. In a second terminal start
the app with those values:

```sh
PI_CODING_AGENT_DIR='<printed agentDir>' \
PI_WEB_DEFAULT_CWD='<printed cwd>' \
PI_WEB_DATA_DIR='/tmp/pi-web-manual-fixture-data' \
HOST=127.0.0.1 PORT=5952 node dist/server/index.js
```

Open `http://127.0.0.1:5952`. The isolated `models.json` contains
`pi-web-fixture/fixture-reasoning` and `pi-web-fixture/fixture-fast`, backed by
`http://127.0.0.1:6101/v1/chat/completions`. Its `auth.json` contains a dummy local
key only. The reasoning model is selected by its isolated `settings.json`.

Prompts normally call native `read` on `FIXTURE.md` and summarize its actual
result. Include `[bash]` to run a deterministic native `printf` command instead.
Include `slow` or `慢速` for extended thinking and text streams, useful for
selection, scroll, abort and reconnect checks. Include `[provider-error]` to
return a deterministic HTTP provider error. Ctrl+C removes the standalone
fixture's temporary agent directory and workspace.
