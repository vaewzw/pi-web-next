import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.js';

// This smoke test never sends a prompt and never loads real pi credentials or
// configuration. PI_OFFLINE disables native update/discovery network behavior.
const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'pi-web-native-smoke-'));
const workspace = path.join(temporaryRoot, 'workspace');
const agentDir = path.join(temporaryRoot, 'agent');
mkdirSync(workspace);
mkdirSync(agentDir);
const isolatedEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
isolatedEnv.PATH = process.env.PATH;
isolatedEnv.PI_OFFLINE = 'true';
isolatedEnv.PI_CODING_AGENT_DIR = agentDir;
isolatedEnv.AWS_EC2_METADATA_DISABLED = 'true';
const cliPath = resolvePiCli('');
let fileProcess: ReturnType<typeof spawn> | undefined;
let transport: PiRpcProcess | undefined;

const hardDeadline = setTimeout(() => {
  fileProcess?.kill('SIGKILL');
  if (transport?.pid) {
    try { process.kill(transport.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  }
  rmSync(temporaryRoot, { recursive: true, force: true });
  console.error(JSON.stringify({ ok: false, error: 'Native RPC smoke exceeded its 15-second deadline.' }));
  process.exit(2);
}, 15_000);

async function runFileDescriptorFallback(): Promise<Record<string, unknown>> {
  const inputPath = path.join(temporaryRoot, 'input.jsonl');
  const outputPath = path.join(temporaryRoot, 'output.jsonl');
  const errorPath = path.join(temporaryRoot, 'stderr.txt');
  writeFileSync(inputPath, [
    { id: 'smoke-state', type: 'get_state' },
    { id: 'smoke-commands', type: 'get_commands' },
  ].map((command) => JSON.stringify(command)).join('\n') + '\n');
  const descriptors = [openSync(inputPath, 'r'), openSync(outputPath, 'w'), openSync(errorPath, 'w')];
  let timedOut = false;
  let exit: { code: number | null; signal: NodeJS.Signals | null };
  try {
    fileProcess = spawn(process.execPath, [cliPath, '--mode', 'rpc', '--offline', '--no-session'], {
      cwd: workspace,
      env: isolatedEnv,
      stdio: descriptors,
    });
    const child = fileProcess;
    exit = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 4000);
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
      child.once('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
    });
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor);
  }
  const frames = readFileSync(outputPath, 'utf8').split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const state = frames.find((frame) => frame.id === 'smoke-state' && frame.success === true);
  const commands = frames.find((frame) => frame.id === 'smoke-commands' && frame.success === true);
  return {
    ok: Boolean(state && commands),
    timedOut,
    ...exit,
    successfulResponses: frames.filter((frame) => frame.type === 'response' && frame.success).map((frame) => frame.command),
    commandCount: commands?.data?.commands?.length ?? 0,
    stderrBytes: readFileSync(errorPath).byteLength,
  };
}

try {
  let transportResult: Record<string, unknown>;
  transport = new PiRpcProcess({ cwd: workspace, agentDir, cliPath, env: isolatedEnv, startupTimeoutMs: 4000, shortRequestTimeoutMs: 4000 });
  try {
    await transport.start();
    const state = await transport.request({ type: 'get_state' });
    const commands = await transport.request({ type: 'get_commands' });
    transportResult = { ok: true, isStreaming: state.data.isStreaming, commandCount: commands.data.commands.length };
  } catch (error) {
    transportResult = { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await transport.close();
  }
  const fileDescriptorResult = transportResult.ok ? undefined : await runFileDescriptorFallback();
  console.log(JSON.stringify({ offline: true, modelRequests: 0, transport: transportResult, fileDescriptorFallback: fileDescriptorResult }, null, 2));
  // A healthy CLI through file descriptors does not turn a broken live
  // transport into a pass. CI must distinguish those outcomes.
  process.exitCode = transportResult.ok ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 2;
} finally {
  clearTimeout(hardDeadline);
  fileProcess?.kill('SIGKILL');
  await transport?.close();
  rmSync(temporaryRoot, { recursive: true, force: true });
}
