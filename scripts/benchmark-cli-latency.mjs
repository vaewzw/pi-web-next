/** Isolated Pi / Claude Code / Pi Web benchmark. No production service changes.
 *
 * First validate both real CLIs against the deterministic loopback provider:
 *   node scripts/benchmark-cli-latency.mjs --mode mock --clients pi,claude
 * Include a separately built Web candidate, never the production listener:
 *   node scripts/benchmark-cli-latency.mjs --mode mock --web-dist /tmp/candidate/dist
 * Real requests require an explicit opt-in; default cap is 12 upstream calls:
 *   node scripts/benchmark-cli-latency.mjs --mode real --web-dist /tmp/candidate/dist
 *
 * The fixed case submits byte-equivalent model payloads through both protocol
 * adapters. The tool case preserves each CLI's actual system/context/tool schema
 * and only aligns endpoint, credential, model, effort, and output ceiling.
 * Their timings must not be interpreted as pure client overhead.
 */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BENCHMARK_SYSTEM, BENCHMARK_PROMPT, TOOL_PROMPT, FIXTURE_MARKER, createBenchmarkGateway, fixedPayload, round } from './benchmark-cli-provider.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const option = (name, fallback) => { const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1]; };
const mode = option('--mode', 'mock');
assert.ok(['mock', 'real'].includes(mode), '--mode must be mock or real');
const webDist = option('--web-dist', undefined);
const clients = option('--clients', webDist ? 'pi,claude,web' : 'pi,claude').split(',');
assert.ok(clients.length && clients.every(client => ['pi', 'claude', 'web'].includes(client)), 'Unknown client');
assert.ok(!clients.includes('web') || webDist, '--web-dist is required for an isolated Web run');
const scenarios = option('--scenarios', 'fixed,tool').split(',');
assert.ok(scenarios.every(scenario => ['fixed', 'tool'].includes(scenario)), 'Unknown scenario');
const effort = option('--effort', 'high');
assert.ok(['low', 'medium', 'high'].includes(effort), 'Invalid effort');
const maxTokens = Number(option('--max-tokens', '2048'));
assert.ok(Number.isInteger(maxTokens) && maxTokens >= 128 && maxTokens <= 4096, 'Output cap must be 128–4096');
const budget = Number(option('--max-requests', '12'));
assert.ok(Number.isInteger(budget) && budget > 0 && budget <= 12, 'Real request budget must be 1–12');
const label = option('--label', mode);
assert.match(label, /^[a-z0-9-]+$/);
const output = resolve(option('--out', join(repository, 'artifacts/performance-optimization-2026-10-09/cli-comparison')));
const piCli = join(repository, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const model = 'cline-pass/deepseek-v4.1-flash';
const provider = 'latency-benchmark';
const epochOrigin = Date.now() - performance.now();
const baseEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0', AWS_EC2_METADATA_DISABLED: 'true' };
const report = {
  measuredAt: new Date().toISOString(), mode, label,
  parameters: { model, effort, maxTokens, upstreamRequestBudget: mode === 'real' ? budget : 0, sharedCredential: true,
    gatewayRetries: 0, transport: 'HTTP SSE', upstreamConnectionTimeoutMs: 30000, upstreamHeadersAndIdleTimeoutMs: 120000,
    piClientRetry: { enabled: true, maxRetries: 1, baseDelayMs: 2000 }, claudeClientRetry: 'CLI default; all observed requests counted',
    fixedSystem: BENCHMARK_SYSTEM, fixedPrompt: BENCHMARK_PROMPT, toolPrompt: TOOL_PROMPT,
    toolFixture: 'BENCHMARK.txt in a temporary workspace; marker only',
    fixedCase: 'Identical final JSON payload and upstream headers for every client. Both clients receive the actual live SSE, translated incrementally for Claude.',
    toolCase: 'Original native system/context/tool schema retained; developer instruction role normalized to system. Thinking history is retained for Pi and omitted by the Anthropic adapter. Differences are fingerprinted.',
    toolGapDefinition: 'Previous model stream delivered by the gateway to next model request received. Includes tool execution, result processing, and request preparation; it is not tool-completion-to-request latency.',
    isolation: 'Temporary cwd and PI_CODING_AGENT_DIR / CLAUDE_CONFIG_DIR; no inherited credentials; discovery/plugins/hooks disabled; production files and listeners untouched.',
  },
  clock: 'Node monotonic clock for model/CLI/HTTP/WS timings. Browser DOM/frame timestamps use the local epoch clock; cross-clock uncertainty is about 1–2 ms.',
  limitations: [
    'Small sequential samples are diagnostics, not percentiles or a statistically controlled speed ranking.',
    'Native CLI prompt-to-request includes cold process startup. The Web page and native session are ready before submit; its startup is reported separately.',
    'Different real generations, caches, queues, and native tool schemas can change total model time even with the same endpoint, account, and model.',
    'Fixed cases run in the selected client order using one connection pool; later requests may benefit from warm connections and prompt caching. The tool-case order is rotated.',
    'Fixed-payload real requests measure the full transport path, not normal agent intelligence or full production context. Tool requests preserve agent-specific context.',
    'The deterministic mock isolates local streaming and tool round trips; its token counts are fixtures, not model performance.',
    'A second animation-frame callback approximates first painted answer text; this headless local browser excludes the production Hub, WAN, and a user device.',
  ], runs: [], checks: [],
};

async function credentialOptions() {
  if (mode !== 'real') return {};
  const models = JSON.parse(await readFile('/root/.pi/agent/models.json', 'utf8'));
  const configured = models.providers?.cline;
  assert.ok(configured?.baseUrl, 'Cline provider must be configured');
  let stored;
  try { stored = JSON.parse(await readFile('/root/.pi/agent/auth.json', 'utf8')).cline; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const credential = stored?.type === 'api_key' ? stored.key : configured.apiKey;
  assert.ok(typeof credential === 'string' && credential.length > 20 && !credential.startsWith('!') && !credential.includes('${'), 'Benchmark requires an existing literal Cline credential; command-based secrets are not executed');
  const url = new URL(configured.baseUrl);
  assert.ok(url.protocol === 'https:' && !url.username && !url.password && !url.search, 'Expected an HTTPS API base without URL credentials');
  report.parameters.upstream = url.origin + url.pathname;
  report.parameters.credentialSource = stored?.type === 'api_key' ? 'Pi stored cline API credential' : 'Pi cline models.json API credential';
  return { credential, baseUrl: configured.baseUrl };
}

async function prepareCase(root, sample, baseUrl) {
  const directory = join(root, sample.id); const agentDir = join(directory, 'pi'); const claudeDir = join(directory, 'claude');
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(claudeDir, { recursive: true })]);
  const settings = { defaultProvider: provider, defaultModel: model, defaultThinkingLevel: effort, httpIdleTimeoutMs: 120000,
    compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 2000, provider: { maxRetries: 0, timeoutMs: 120000 } }, packages: [] };
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { [provider]: {
    baseUrl, api: 'openai-completions', apiKey: 'benchmark-loopback-placeholder',
    models: [{ id: model, name: model, reasoning: true, input: ['text'], contextWindow: 1000000, maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true, maxTokensField: 'max_tokens' } }],
  } } }), { mode: 0o600 });
  await writeFile(join(agentDir, 'auth.json'), '{}', { mode: 0o600 });
  const claudeSettings = join(claudeDir, 'benchmark-settings.json');
  await writeFile(claudeSettings, JSON.stringify({ model, effortLevel: effort, disableAllHooks: true, permissions: { defaultMode: 'dontAsk' } }), { mode: 0o600 });
  const piArgs = ['--offline', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve',
    '--provider', provider, '--model', model, '--thinking', effort, '--system-prompt', BENCHMARK_SYSTEM,
    ...(sample.scenario === 'tool' ? ['--tools', 'read'] : ['--no-tools'])];
  const wrapper = join(directory, 'pi-benchmark-launch.mjs');
  // An isolated CLI shim supplies flags that the production RPC launcher does
  // not expose. It forwards signals to its own child; no production pid is used.
  await writeFile(wrapper, `import {spawn} from 'node:child_process';\nconst child=spawn(process.execPath,${JSON.stringify([piCli, ...piArgs])}.concat(process.argv.slice(2)),{stdio:'inherit',env:process.env});\nfor(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));\nchild.once('error',()=>process.exit(1));\nchild.once('exit',(code)=>process.exit(code??1));\n`);
  return { directory, agentDir, claudeDir, claudeSettings, piArgs, wrapper };
}

function consumeEvent(sample, frame, now = performance.now(), origin = 'client') {
  const event = frame.type === 'stream_event' ? frame.event : frame;
  sample.eventTypes.add(frame.type);
  const delta = event.type === 'message_update' ? event.assistantMessageEvent : event.type === 'content_block_delta' ? event.delta : undefined;
  const text = delta?.type === 'text_delta' ? delta.delta ?? delta.text : undefined;
  const thinking = delta?.type === 'thinking_delta' ? delta.delta ?? delta.thinking : undefined;
  if (text) {
    if (origin === 'rpc') sample.rpcFirstTextAt ??= now;
    else { sample.firstTextAt ??= now; sample.outputCharacters += text.length; }
  }
  if (thinking && origin !== 'rpc') sample.firstThinkingAt ??= now;
  const tools = origin === 'rpc' ? sample.rpcTools : sample.tools;
  if (event.type === 'tool_execution_start') tools.push({ id: event.toolCallId, name: event.toolName, startedAt: now });
  if (event.type === 'tool_execution_end') {
    const tool = tools.findLast(tool => tool.id === event.toolCallId);
    if (tool) { tool.endedAt = now; tool.isError = event.isError === true; }
  }
  if (origin === 'rpc') return;
  if (event.type === 'auto_retry_start') sample.retries.push({ attempt: event.attempt, delayMs: event.delayMs, at: now });
  const message = frame.type === 'assistant' ? frame.message : event.type === 'message_end' ? event.message : undefined;
  if (message?.role === 'assistant') {
    const content = Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('') : message.content ?? '';
    if (content.includes(sample.scenario === 'tool' ? FIXTURE_MARKER : 'BENCHMARK_OK')) sample.correct = true;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') sample.modelErrorCount++;
    if (frame.type === 'assistant') sample.nativeToolDeclarations += (message.content ?? []).filter(block => block.type === 'tool_use').length;
  }
  if (frame.type === 'result') {
    if (typeof frame.result === 'string' && frame.result.includes(sample.scenario === 'tool' ? FIXTURE_MARKER : 'BENCHMARK_OK')) sample.correct = true;
    sample.claudeResult = { subtype: frame.subtype, isError: frame.is_error === true, turns: frame.num_turns,
      durationMs: frame.duration_ms, durationApiMs: frame.duration_api_ms, outputTokens: frame.usage?.output_tokens };
    return true;
  }
  return event.type === 'agent_settled' || (event.type === 'agent_end' && event.willRetry !== true);
}

async function runNative(sample, environment, cwd, baseUrl) {
  const prompt = sample.scenario === 'tool' ? TOOL_PROMPT : BENCHMARK_PROMPT;
  const isPi = sample.client === 'pi';
  const executable = isPi ? process.execPath : option('--claude-bin', 'claude');
  const args = isPi ? [piCli, ...environment.piArgs, '--mode', 'rpc'] : [
    '--bare', '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--setting-sources', '', '--settings', environment.claudeSettings, '--strict-mcp-config', '--disable-slash-commands', '--no-chrome',
    '--model', model, '--effort', effort, '--system-prompt', BENCHMARK_SYSTEM, '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--tools', sample.scenario === 'tool' ? 'Read' : '', ...(sample.scenario === 'tool' ? ['--allowedTools', 'Read'] : []),
  ];
  const env = isPi ? { ...baseEnv, PI_CODING_AGENT_DIR: environment.agentDir } : {
    ...baseEnv, CLAUDE_CONFIG_DIR: environment.claudeDir, ANTHROPIC_BASE_URL: baseUrl.replace(/\/v1$/, ''), ANTHROPIC_API_KEY: 'benchmark-loopback-placeholder',
    ANTHROPIC_MODEL: model, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens), API_TIMEOUT_MS: '120000',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  };
  sample.launchedAt = performance.now();
  const child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const decoder = new StringDecoder('utf8');
  let lines = '';
  let finished = false;
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => { sample.exit = { code, signal }; resolveExit(); }));
  try {
    await new Promise(resolveDone => {
      const finish = () => { if (finished) return; finished = true; sample.completedAt = performance.now(); clearTimeout(timer); resolveDone(); };
      const timer = setTimeout(() => { sample.failure = 'client_deadline_180s'; child.kill('SIGKILL'); finish(); }, 180000);
      child.once('error', () => { sample.failure = 'client_launch_error'; finish(); });
      child.once('close', () => { if (!finished) sample.failure = 'client_exited_before_result'; finish(); });
      child.stderr.on('data', bytes => { sample.stderrBytes += bytes.length; });
      child.stdout.on('data', bytes => {
        lines += decoder.write(bytes);
        let newline;
        while ((newline = lines.indexOf('\n')) >= 0) {
          const line = lines.slice(0, newline); lines = lines.slice(newline + 1);
          let frame;
          try { frame = JSON.parse(line); } catch { sample.nonJsonLines++; continue; }
          if (consumeEvent(sample, frame)) finish();
        }
      });
      child.stdin.on('error', () => {});
      sample.promptSubmittedAt = performance.now();
      const input = isPi ? { id: 'benchmark-prompt', type: 'prompt', message: prompt } : { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '' };
      child.stdin.write(JSON.stringify(input) + '\n');
      if (!isPi) child.stdin.end();
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const hardKill = setTimeout(() => child.kill('SIGKILL'), 2000);
      await exited; clearTimeout(hardKill);
    } else await exited;
  }
}

async function runWeb(sample, environment, cwd) {
  const dist = resolve(webDist);
  const [{ SessionRegistry }, { createWebServer }, { PiRpcProcess }, { chromium }] = await Promise.all([
    import(pathToFileURL(join(dist, 'server/session-registry.js')).href), import(pathToFileURL(join(dist, 'server/http.js')).href),
    import(pathToFileURL(join(dist, 'server/rpc-process.js')).href), import('playwright'),
  ]);
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  Object.assign(env, baseEnv, { PI_CODING_AGENT_DIR: environment.agentDir });
  const registry = new SessionRegistry({ dataDir: join(environment.directory, 'web-data'), defaultCwd: cwd, agentDir: environment.agentDir,
    cliPath: environment.wrapper, env, prewarmIdle: false, listNative: async () => [],
    processFactory: options => { const rpc = new PiRpcProcess(options); rpc.on('event', event => consumeEvent(sample, event, performance.now(), 'rpc')); return rpc; },
  });
  const server = createWebServer(registry, { staticDir: join(dist, 'web') });
  let browser;
  sample.launchedAt = performance.now();
  try {
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const session = await registry.create({ cwd, name: `Latency ${sample.scenario}`, model: { provider, modelId: model } });
    browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) }); report.browserVersion = browser.version();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    page.on('pageerror', () => { sample.browserErrors++; });
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      try { const frame = JSON.parse(String(payload)); if (frame.type === 'event' && consumeEvent(sample, frame.event)) sample.completedAt ??= performance.now(); } catch { sample.nonJsonLines++; }
    }));
    await page.goto(`http://127.0.0.1:${server.address().port}/?session=${session.id}`);
    await page.locator('#composer').waitFor();
    await page.waitForFunction(() => document.querySelector('.connection-indicator')?.textContent?.includes('已连接'));
    sample.readyAt = performance.now();
    await page.evaluate(() => {
      window.__latencyBenchmark = { firstDomEpoch: null, firstFrameEpoch: null };
      const observer = new MutationObserver(() => {
        if (window.__latencyBenchmark.firstDomEpoch !== null) return;
        const text = [...document.querySelectorAll('.message-assistant > .message-body > .markdown')].map(element => element.textContent).join('');
        if (!text.trim()) return;
        window.__latencyBenchmark.firstDomEpoch = performance.timeOrigin + performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => { window.__latencyBenchmark.firstFrameEpoch = performance.timeOrigin + performance.now(); }));
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await page.locator('#composer').fill(sample.scenario === 'tool' ? TOOL_PROMPT : BENCHMARK_PROMPT);
    sample.promptSubmittedAt = performance.now();
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const deadline = performance.now() + 180000;
    while (!sample.completedAt && performance.now() < deadline) await delay(25);
    if (!sample.completedAt) { sample.failure = 'web_deadline_180s'; sample.completedAt = performance.now(); }
    await page.evaluate(() => new Promise(resolveFrame => requestAnimationFrame(() => requestAnimationFrame(resolveFrame))));
    const browserTimes = await page.evaluate(() => window.__latencyBenchmark);
    if (browserTimes.firstDomEpoch) sample.firstDomAt = browserTimes.firstDomEpoch - epochOrigin;
    if (browserTimes.firstFrameEpoch) sample.firstFrameAt = browserTimes.firstFrameEpoch - epochOrigin;
    const detail = await registry.detail(session.id);
    sample.webWait = detail.snapshot.state.wait;
    sample.webBusyAtEnd = detail.snapshot.state.busy;
  } finally {
    await browser?.close(); await registry.shutdown();
    server.closeAllConnections(); await new Promise(resolveClose => server.close(resolveClose));
  }
}

function publicRun(sample) {
  const relative = time => round(time === undefined ? NaN : time - sample.promptSubmittedAt);
  const firstModelText = sample.requests.find(request => request.firstTextAt !== undefined)?.firstTextAt;
  const lastRequest = sample.requests.at(-1);
  const observedTools = sample.client === 'web' ? sample.rpcTools : sample.tools;
  const requests = sample.requests.map(request => {
    const timing = {};
    for (const key of ['receivedAt', 'upstreamStartedAt', 'headersAt', 'firstBodyAt', 'firstEventAt', 'firstThinkingAt', 'firstTextAt', 'upstreamDoneAt', 'sentDoneAt', 'closedAt']) timing[key.replace(/At$/, 'Ms')] = relative(request[key]);
    const { receivedAt, upstreamStartedAt, headersAt, firstBodyAt, firstEventAt, firstThinkingAt, firstTextAt, upstreamDoneAt, sentDoneAt, closedAt, ...safe } = request;
    return { ...safe, timing, modelFirstTextMs: round(firstTextAt - upstreamStartedAt), modelTotalMs: round(upstreamDoneAt - upstreamStartedAt) };
  });
  return {
    id: sample.id, client: sample.client, scenario: sample.scenario, correct: sample.correct, failure: sample.failure ?? null,
    startupBeforeSubmitMs: round(sample.promptSubmittedAt - sample.launchedAt), coldStartIncluded: sample.client !== 'web',
    firstRequestMs: relative(sample.requests[0]?.receivedAt), firstThinkingMs: relative(sample.firstThinkingAt),
    firstTextMs: relative(sample.firstTextAt), firstDomMs: relative(sample.firstDomAt), firstFrameMs: relative(sample.firstFrameAt),
    totalMs: relative(sample.completedAt), textDeliveryOverheadMs: round(sample.firstTextAt - firstModelText),
    domDeliveryOverheadMs: round(sample.firstDomAt - firstModelText), frameDeliveryOverheadMs: round(sample.firstFrameAt - firstModelText),
    rpcDeliveryOverheadMs: round(sample.rpcFirstTextAt - firstModelText), completionDeliveryOverheadMs: round(sample.completedAt - lastRequest?.sentDoneAt),
    toolRoundtripGapsMs: sample.requests.slice(1).filter(request => request.incomingToolResults).map(request => round(request.receivedAt - sample.requests[request.index - 2]?.sentDoneAt)),
    nativeTools: observedTools.map(tool => ({ name: tool.name, startedMs: relative(tool.startedAt), durationMs: round(tool.endedAt - tool.startedAt), isError: tool.isError })),
    nativeToolsClock: sample.client === 'web' ? 'server receipt of native RPC events' : 'CLI stdout events; Claude exposes declarations but no execution boundaries',
    toolCompletionToNextRequestMs: observedTools.filter(tool => tool.endedAt !== undefined).map(tool => round(sample.requests.find(request => request.receivedAt >= tool.endedAt)?.receivedAt - tool.endedAt)),
    nativeToolDeclarations: sample.nativeToolDeclarations, nativeRetries: sample.retries.map(retry => ({ attempt: retry.attempt, delayMs: retry.delayMs, atMs: relative(retry.at) })),
    repeatedPayloads: sample.requests.filter((request, index) => sample.requests.slice(0, index).some(previous => previous.final.sha256 === request.final.sha256)).length,
    outputCharacters: sample.outputCharacters, modelErrorCount: sample.modelErrorCount, browserErrors: sample.browserErrors,
    stderrBytes: sample.stderrBytes, nonJsonLines: sample.nonJsonLines, eventTypes: [...sample.eventTypes].sort(),
    ...(sample.claudeResult ? { claudeResult: sample.claudeResult } : {}),
    ...(sample.webWait ? { webWait: sample.webWait, webBusyAtEnd: sample.webBusyAtEnd } : {}), requests,
  };
}

function markdown() {
  const number = value => value === null || value === undefined ? '—' : String(value);
  const rows = report.runs.map(run => `| ${run.client} | ${run.scenario} | ${run.correct ? 'yes' : 'no'} | ${run.requests.length} | ${number(run.firstTextMs)} | ${number(run.totalMs)} | ${number(run.textDeliveryOverheadMs)} | ${number(run.domDeliveryOverheadMs)} | ${run.requests.map(request => request.usage?.outputTokens ?? '—').join(' + ')} | ${run.requests.map(request => request.finishReason ?? request.error?.kind ?? '—').join(' → ')} |`).join('\n');
  return `# Isolated CLI comparison (${label})\n\nMeasured: ${report.measuredAt}. Mode: **${mode}**. Real upstream calls: **${report.realRequests ?? 0}**.\n\nEndpoint/account/model/effort/output cap are shared. The fixed case has identical final JSON; the tool case retains each native agent's system/context/tool schema and records the differences. Production services and account settings were not changed.\n\nThe gateway always requests \`${model}\`. Response model identifiers (${(report.returnedModels ?? []).join(', ') || 'not recorded'}) are upstream metadata; the gateway does not request or pin a fallback model.\n\n| Client | Case | Marker correct | Calls | Submit → first text ms | Submit → complete ms | Model text → client ms | Model text → DOM ms | Output tokens by call | Finish reason |\n|---|---|---|---|---|---|---|---|---|---|\n${rows}\n\nNative CLI submit timings include cold startup; Web startup occurs before submit and is recorded separately. Compare delivery overhead, model-request timings, and mock measurements for client overhead. Do not rank clients by these unmatched total durations. Tool gaps include tool execution, result processing, and preparing the next request; they are not tool-completion-to-request latency.\n\nParameters: model \`${model}\`, reasoning_effort \`${effort}\`, max_tokens \`${maxTokens}\`, shared upstream connection pool and request headers. No gateway retry. Pi allows one retry; Claude uses its default, with every actual request counted against the total cap.\n\nValidation:\n\n${report.checks.map(check => `- ${check}`).join('\n')}\n\nLimits:\n\n${report.limitations.map(limit => `- ${limit}`).join('\n')}\n\nMachine-readable payload fingerprints, usage, finish reasons, retries, and per-stage timings are in [${label}.json](./${label}.json). No credentials or transcript bodies are retained.\n`;
}

let root;
let gateway;
try {
  await mkdir(output, { recursive: true });
  root = await mkdtemp(join(tmpdir(), 'pi-cli-latency-'));
  const cwd = join(root, 'workspace'); await mkdir(cwd);
  await writeFile(join(cwd, 'BENCHMARK.txt'), FIXTURE_MARKER + '\n');
  const credentials = await credentialOptions();
  gateway = await createBenchmarkGateway({ real: mode === 'real', model, effort, maxTokens, budget, ...credentials });
  const piPackage = JSON.parse(await readFile(join(repository, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'));
  report.piVersion = piPackage.version;
  if (clients.includes('claude')) {
    const { stdout } = await promisify(execFile)(option('--claude-bin', 'claude'), ['--version'], { cwd, env: baseEnv, timeout: 15000 });
    report.claudeVersion = stdout.trim().match(/^[\w. -]+(?:\([^\n]*\))?$/)?.[0] ?? 'version unavailable';
  }
  if (webDist) report.webDist = resolve(webDist);
  await writeFile(join(output, 'fixed-payload.json'), JSON.stringify(fixedPayload({ model, effort, maxTokens }), null, 2) + '\n');
  for (const scenario of scenarios) {
    // Rotate the tool case to avoid giving one client both cold first requests.
    const order = scenario === 'tool' && clients.length > 1 ? [...clients.slice(1), clients[0]] : clients;
    for (const client of order) {
      const sample = { id: `${client}-${scenario}`, client, scenario, fixturePath: join(cwd, 'BENCHMARK.txt'), requests: [], tools: [], rpcTools: [], retries: [], eventTypes: new Set(),
        correct: false, nativeToolDeclarations: 0, outputCharacters: 0, modelErrorCount: 0, stderrBytes: 0, nonJsonLines: 0, browserErrors: 0 };
      const baseUrl = gateway.register(sample);
      const environment = await prepareCase(root, sample, baseUrl);
      try {
        if (client === 'web') await runWeb(sample, environment, cwd); else await runNative(sample, environment, cwd, baseUrl);
      } catch (error) {
        sample.failure = error?.name === 'TimeoutError' ? 'setup_or_browser_timeout' : 'client_benchmark_error';
        sample.completedAt ??= performance.now();
        // Error messages can contain CLI output; keep only a bounded class.
        sample.errorClass = ['Error', 'AssertionError', 'TimeoutError'].includes(error?.name) ? error.name : 'Error';
      }
      const safe = publicRun(sample); report.runs.push(safe);
      report.realRequests = gateway.realRequests;
      await writeFile(join(output, `${label}.json`), JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify({ client, scenario, correct: safe.correct, failure: safe.failure, requests: safe.requests.length, firstTextMs: safe.firstTextMs, totalMs: safe.totalMs, deliveryOverheadMs: safe.textDeliveryOverheadMs, realRequests: report.realRequests }));
    }
  }
  const fixedHashes = new Set(report.runs.filter(run => run.scenario === 'fixed').flatMap(run => run.requests.map(request => request.final.sha256)));
  if (scenarios.includes('fixed')) { assert.equal(fixedHashes.size, 1, 'Fixed upstream payload must be identical'); report.checks.push('Every fixed-case upstream request has the same SHA-256 payload fingerprint.'); }
  assert.ok(report.runs.flatMap(run => run.requests).every(request => request.final.effort === effort && request.final.maxTokens === maxTokens && request.final.model === model), 'Request parameters differ');
  report.checks.push('Every request uses the configured model, reasoning_effort, and max_tokens.');
  for (const run of report.runs.filter(run => run.scenario === 'tool')) {
    const toolCalls = run.requests.flatMap(request => request.toolCalls);
    if (run.correct && run.requests.some(request => request.fixtureReturned)) report.checks.push(`${run.client}: native file read returned the temporary fixture marker; tool schemas and context are fingerprinted.`);
    else run.validationFailure = 'No completed native fixture-read chain';
    assert.ok(toolCalls.every(name => ['read', 'Read'].includes(name)), 'Unexpected tool name');
  }
  if (mode === 'mock') {
    assert.ok(report.runs.every(run => run.correct && !run.failure && !run.validationFailure && run.browserErrors === 0), 'Mock client validation failed');
    report.checks.push('Deterministic mock succeeded through all selected real client implementations.');
  }
  if (report.runs.some(run => !run.correct || run.failure || run.validationFailure)) process.exitCode = 1;
} catch (error) {
  report.failure = { kind: error?.name === 'AssertionError' ? 'validation_failed' : 'benchmark_failed' };
  console.error(JSON.stringify(report.failure)); process.exitCode = 1;
} finally {
  report.realRequests = gateway?.realRequests ?? 0;
  report.returnedModels = [...new Set(report.runs.flatMap(run => run.requests.map(request => request.responseModel).filter(Boolean)))];
  await gateway?.close();
  if (root) await rm(root, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await writeFile(join(output, `${label}.json`), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(output, `${label}.md`), markdown());
}
