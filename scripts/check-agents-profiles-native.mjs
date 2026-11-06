/**
 * Run with: TMPDIR=<isolated writable directory> node --import tsx scripts/check-agents-profiles-native.mjs
 * Optional: PI_WEB_AGENTS_NATIVE_ARTIFACTS=<report directory>.
 * Uses source server modules, an ephemeral HTTP listener, and the real Pi CLI.
 * Only registered probe commands run; child HTTP access is blocked and counted.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';

const artifacts = path.resolve(process.env.PI_WEB_AGENTS_NATIVE_ARTIFACTS || 'artifacts/agents-profiles-native');
await mkdir(artifacts, { recursive: true });
const root = await mkdtemp(path.join(artifacts, 'fixture-'));
const agentDir = path.join(root, 'agent');
const cwd = path.join(root, 'project');
const probeDir = path.join(root, 'probe');
const childTmp = path.resolve(process.env.TMPDIR || path.join(root, 'tmp'));
const projectFile = path.join(cwd, 'AGENTS.md');
const globalFile = path.join(agentDir, 'AGENTS.md');
const guardFile = path.join(root, 'block-network.mjs');
const suffix = randomUUID();
const markers = { global: `PI_PROFILE_GLOBAL_${suffix}`, profileA: `PI_PROFILE_A_${suffix}`, profileB: `PI_PROFILE_B_${suffix}` };
const commandName = 'verify-agents-profiles';
const environment = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
Object.assign(environment, {
  PATH: process.env.PATH, HOME: root, TMPDIR: childTmp, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true',
  NODE_OPTIONS: `--import=${pathToFileURL(guardFile).href}`,
  PI_AGENTS_VERIFY_OUTPUT: probeDir,
});
const report = { startedAt: new Date().toISOString(), cli: resolvePiCli(''), offline: true, checks: [], httpRequests: [], networkAttempts: 0 };
const transports = [];
let registry;
let server;
let base;
const cancelled = new AbortController();
let rejectDeadline;
const exceeded = new Promise((_resolve, reject) => { rejectDeadline = reject; });
const deadline = setTimeout(() => {
  const error = new Error('Native AGENTS profiles probe exceeded its 60-second deadline.');
  cancelled.abort(error);
  for (const { transport } of transports) if (transport.pid) {
    try { process.kill(transport.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  }
  rejectDeadline(error);
}, 60_000);
const check = (name, sample) => {
  report.checks.push({ name, ...(sample ? { sample } : {}) });
  console.log(`PASS ${name}`);
};
const absent = file => assert.rejects(stat(file), { code: 'ENOENT' });

async function request(scope, operation) {
  cancelled.signal.throwIfAborted();
  const method = operation ? 'POST' : 'GET';
  const response = await fetch(`${base}/api/agents-profiles?scope=${scope}`, {
    method, ...(operation ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation) } : {}),
    signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(8000)]),
  });
  report.httpRequests.push({ method, scope, status: response.status });
  const result = await response.json();
  assert.equal(response.status, 200, `${method} ${scope}: ${result.error || response.status}`);
  assert.equal(result.path, scope === 'global' ? globalFile : projectFile);
  return result;
}

async function mutate(scope, operation) {
  const current = await request(scope);
  return request(scope, { ...operation, revision: current.revision });
}

async function capture(entry, flags, paths = { global: false, project: true }) {
  cancelled.signal.throwIfAborted();
  const response = await entry.transport.request({ type: 'prompt', message: `/${commandName}` }, 8000);
  assert.equal(response.success, true, 'The registered probe command must finish without invoking a model.');
  const sample = JSON.parse(await readFile(path.join(probeDir, `${entry.label}.json`), 'utf8'));
  assert.deepEqual(sample.flags, flags);
  assert.deepEqual(sample.paths, paths);
  assert.equal(sample.agentStarts, 0, 'No model turn may start.');
  const network = JSON.parse(await readFile(path.join(probeDir, `${entry.label}.network.json`), 'utf8'));
  assert.equal(network.attempts, 0, 'No child HTTP requests may be attempted.');
  return sample;
}

async function start(label, flags, paths) {
  cancelled.signal.throwIfAborted();
  const transport = new PiRpcProcess({
    cwd, agentDir, cliPath: report.cli, env: { ...environment, PI_AGENTS_VERIFY_LABEL: label },
    startupTimeoutMs: 12_000, shortRequestTimeoutMs: 8000, shutdownTimeoutMs: 2500,
  });
  const entry = { label, transport };
  transports.push(entry);
  await transport.start();
  const commands = await transport.request({ type: 'get_commands' });
  assert.equal(commands.success, true);
  assert.ok(commands.data.commands.some(command => command.name === commandName), 'The isolated .ts extension must be discovered.');
  return { entry, sample: await capture(entry, flags, paths) };
}

async function verify() {
  await Promise.all([path.join(agentDir, 'extensions'), cwd, probeDir, childTmp].map(directory => mkdir(directory, { recursive: true })));
  await writeFile(guardFile, `
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let attempts = 0;
const record = () => writeFileSync(join(process.env.PI_AGENTS_VERIFY_OUTPUT, process.env.PI_AGENTS_VERIFY_LABEL + '.network.json'), JSON.stringify({ attempts }));
const blocked = () => { attempts++; record(); throw new Error('HTTP is disabled in the isolated native profiles probe.'); };
globalThis.fetch = async () => blocked();
http.request = http.get = https.request = https.get = blocked;
syncBuiltinESMExports();
record();
`);
  // Native auto-discovery accepts .ts extension files; .mjs is not discovered.
  await writeFile(path.join(agentDir, 'extensions', 'verify-profiles.ts'), `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
export default function(pi) {
  let agentStarts = 0;
  const capture = (ctx) => {
    const prompt = ctx.getSystemPrompt();
    const markers = ${JSON.stringify(markers)};
    const paths = ${JSON.stringify({ global: globalFile, project: projectFile })};
    const result = {
      promptSha256: createHash('sha256').update(prompt).digest('hex'), agentStarts,
      flags: Object.fromEntries(Object.entries(markers).map(([key, value]) => [key, prompt.includes(value)])),
      paths: Object.fromEntries(Object.entries(paths).map(([key, value]) => [key, prompt.includes('<project_instructions path="' + value + '">')])),
    };
    writeFileSync(join(process.env.PI_AGENTS_VERIFY_OUTPUT, process.env.PI_AGENTS_VERIFY_LABEL + '.json'), JSON.stringify(result));
  };
  pi.on('session_start', (_event, ctx) => capture(ctx));
  pi.on('agent_start', (_event, ctx) => { agentStarts++; capture(ctx); });
  pi.registerCommand(${JSON.stringify(commandName)}, { description: 'Capture isolated context flags without a model request', handler: async (_args, ctx) => capture(ctx) });
}
`);
  registry = new SessionRegistry({
    dataDir: path.join(root, 'data'), defaultCwd: cwd, agentDir, env: environment,
    listNative: async () => [], prewarmLimit: 0, prewarmIdle: false, idleTimeoutMs: 0,
    processFactory: () => { throw new Error('The profiles HTTP API must not start a Pi session.'); },
  });
  server = createWebServer(registry);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;

  let profiles = await mutate('project', { action: 'create', name: 'Profile A', content: markers.profileA });
  const a = profiles.profiles[0].id;
  profiles = await mutate('project', { action: 'create', name: 'Profile B', content: markers.profileB });
  const b = profiles.profiles.find(profile => profile.id !== a).id;
  assert.equal(profiles.profiles.length, 2);
  assert.equal(profiles.activeId, null);
  await absent(projectFile);
  await absent(globalFile);
  assert.equal(transports.length, 0);
  check('Saving A and B as inactive profiles creates no native AGENTS.md or Pi process');

  await mutate('project', { action: 'activate', id: a });
  assert.equal(await readFile(projectFile, 'utf8'), markers.profileA);
  const first = await start('a-initial', { global: false, profileA: true, profileB: false });
  check('The real Pi system prompt includes active A and excludes inactive B', first.sample);

  await mutate('project', { action: 'activate', id: b });
  assert.equal(await readFile(projectFile, 'utf8'), markers.profileB);
  const retained = await capture(first.entry, { global: false, profileA: true, profileB: false });
  assert.equal(retained.promptSha256, first.sample.promptSha256);
  check('The already running Pi process retains A after switching the saved selection to B', retained);
  await first.entry.transport.close();
  const second = await start('b-restarted', { global: false, profileA: false, profileB: true });
  check('A new Pi process loads B and excludes A after the switch', second.sample);
  await second.entry.transport.close();

  profiles = await mutate('project', { action: 'activate', id: null });
  assert.equal(profiles.activeId, null);
  assert.deepEqual(new Set(profiles.profiles.map(profile => profile.id)), new Set([a, b]));
  await absent(projectFile);
  const disabled = await start('disabled', { global: false, profileA: false, profileB: false }, { global: false, project: false });
  check('Disabling removes both markers from a new Pi process and preserves both saved profiles', disabled.sample);
  await disabled.entry.transport.close();

  await mutate('project', { action: 'activate', id: a });
  const restored = await start('a-restored', { global: false, profileA: true, profileB: false });
  check('Re-enabling saved A restores its instructions in a new Pi process', restored.sample);
  await restored.entry.transport.close();

  await mutate('global', { action: 'create', name: 'Global profile', content: markers.global, activate: true });
  const layered = await start('global-and-project', { global: true, profileA: true, profileB: false }, { global: true, project: true });
  check('Global and project selections appear together under their actual native file paths', layered.sample);
  await layered.entry.transport.close();
}

try {
  await Promise.race([verify(), exceeded]);
} catch (error) {
  report.failure = { message: error instanceof Error ? error.message : String(error) };
  process.exitCode = 1;
  console.error(report.failure.message);
} finally {
  await Promise.allSettled(transports.map(({ transport }) => transport.close()));
  server?.closeAllConnections();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  try { await registry?.shutdown(); }
  catch (error) { report.failure ??= { message: `Cleanup: ${error instanceof Error ? error.message : String(error)}` }; }
  for (const { label } of transports) {
    try { report.networkAttempts += JSON.parse(await readFile(path.join(probeDir, `${label}.network.json`), 'utf8')).attempts; }
    catch { report.failure ??= { message: `Missing network guard result for ${label}.` }; }
  }
  if (report.networkAttempts) report.failure ??= { message: 'A child attempted a blocked HTTP request.' };
  await rm(root, { recursive: true, force: true });
  clearTimeout(deadline);
  report.finishedAt = new Date().toISOString();
  report.fixtureRemoved = true;
  report.result = report.failure ? 'FAIL' : 'PASS';
  if (report.failure) process.exitCode = 1;
  await writeFile(path.join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ result: report.result, checks: report.checks.length, networkAttempts: report.networkAttempts, fixtureRemoved: report.fixtureRemoved }));
}
