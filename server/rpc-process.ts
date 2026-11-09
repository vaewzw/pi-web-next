import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeHttpFailure, type ModelHttpFailure } from '../shared/model-errors.js';

export interface RpcCommand {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface RpcResponse {
  type: 'response';
  id?: string;
  command: string;
  success: boolean;
  data?: any;
  error?: string;
  [key: string]: unknown;
}

export interface PiRpcProcessOptions {
  cwd: string;
  sessionFile?: string;
  /** Native Pi system-prompt addition; does not replace project instructions. */
  appendSystemPrompt?: string;
  /** Only set after the user explicitly trusts this project. */
  approve?: boolean;
  /** Omit to inherit the exact agent directory used by the CLI. */
  agentDir?: string;
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  shortRequestTimeoutMs?: number;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Resolve the installed package's declared bin without relying on PATH. */
export function resolvePiCli(override = process.env.PI_WEB_PI_CLI): string {
  if (override?.trim()) return override.trim();
  // This package exposes its main only under the ESM `import` condition.
  let directory = path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  while (true) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
      if (manifest.name === '@earendil-works/pi-coding-agent') {
        const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.pi;
        if (typeof bin !== 'string') throw new Error('The installed pi package does not declare a pi executable.');
        return path.resolve(directory, bin);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('Could not locate the installed pi package manifest.');
    directory = parent;
  }
}

function launchCommand(cli: string): { executable: string; args: string[] } {
  let actualPath = cli;
  try { actualPath = realpathSync(cli); } catch { /* Bare commands may be resolved through PATH. */ }
  return /\.[cm]?js$/i.test(actualPath)
    ? { executable: process.execPath, args: [actualPath] }
    : { executable: cli, args: [] };
}

function httpObserver(): string | undefined { return projectScript('pi-http-observer.mjs'); }
/** Extension that reloads pi's model registry when models.json/auth.json change on disk. */
function modelsWatcher(): string | undefined { return projectScript('pi-models-watch.mjs'); }
function toolsGuard(): string | undefined { return projectScript('pi-tool-guard.ts'); }

function projectScript(name: string): string | undefined {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = path.join(directory, 'scripts', name);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function timeoutFor(command: RpcCommand, duration: number): number | undefined {
  // Prompt acceptance may wait on an extension dialog. Bash, compaction and
  // session switching can also legitimately take arbitrarily long.
  return command.type.startsWith('get_') || ['abort', 'abort_retry', 'abort_bash'].includes(command.type)
    ? duration
    : undefined;
}

/**
 * A transport around the unmodified pi CLI. Web policy is loaded through native
 * extensions; providers, retries and stream events are not rewritten here.
 *
 * `event` receives (nativeEvent, sequence), in stdout order. `frame` receives
 * (nativeFrame, sequence) synchronously for both events and responses, so a
 * caller can apply a native snapshot at its exact position in that order.
 * `stderr` is emitted for diagnostics but is never printed or sent to clients.
 */
export class PiRpcProcess extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private decoder = new StringDecoder('utf8');
  // Partial stdout line as chunks: re-scanning a growing string for '\n'
  // on every chunk is quadratic for multi-megabyte frames.
  private partial: string[] = [];
  private pending = new Map<string, PendingRequest>();
  private nextRequest = 0;
  private sequence = 0;
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private terminalError?: Error;
  private closed = false;
  private readonly responseSequences = new WeakMap<RpcResponse, number>();
  private readonly diagnosticToken = randomBytes(24).toString('hex');
  private readonly httpFailures: ModelHttpFailure[] = [];
  private modelStartedAt = Number.POSITIVE_INFINITY;

  constructor(private readonly options: PiRpcProcessOptions) { super(); }

  get lastSequence(): number { return this.sequence; }
  get pid(): number | undefined { return this.child?.pid; }
  /** Match only the current native model attempt; a previous failed retry cannot taint a new one. */
  modelFailure(since = this.modelStartedAt): ModelHttpFailure | undefined {
    if (!Number.isFinite(since)) return undefined;
    for (let i = this.httpFailures.length - 1; i >= 0; i--) {
      const item = this.httpFailures[i];
      if (item.startedAt >= since && item.failedAt >= since) return { ...item };
    }
    return undefined;
  }
  /** True while this transport can still carry requests. `start()` memoizes its
   *  result, so a resolved start is not by itself proof that the child is alive:
   *  a reused process must be checked before it is handed to a session. */
  get usable(): boolean {
    if (this.closed || this.terminalError || !this.child) return false;
    return this.child.exitCode === null && this.child.signalCode === null && !this.child.stdin.destroyed;
  }

  /** A response's wire position remains stable even if more frames arrive. */
  responseSequence(response: RpcResponse): number | undefined {
    return this.responseSequences.get(response);
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('The pi process has been closed.'));
    return this.startPromise ??= this.launch();
  }

  private async launch(): Promise<void> {
    const env = { ...process.env, ...this.options.env };
    if (this.options.agentDir !== undefined) env.PI_CODING_AGENT_DIR = this.options.agentDir;
    const cli = resolvePiCli(this.options.cliPath ?? env.PI_WEB_PI_CLI);
    const launch = launchCommand(cli);
    const observer = launch.executable === process.execPath ? httpObserver() : undefined;
    if (observer) env.PI_WEB_HTTP_DIAGNOSTICS = this.diagnosticToken;
    const args = [...(observer ? ['--import', pathToFileURL(observer).href] : []), ...launch.args, '--mode', 'rpc'];
    const watcher = modelsWatcher();
    if (watcher) args.push('--extension', watcher);
    const guard = toolsGuard();
    if (guard) args.push('--extension', guard);
    const subagents = projectScript('pi-subagents.ts');
    if (subagents && env.PI_WEB_SUBAGENT !== '1') {
      args.push('--extension', subagents);
      env.PI_WEB_SUBAGENT_CLI = cli;
      env.PI_WEB_SCRIPTS_DIR = path.dirname(subagents);
    }
    if (this.options.sessionFile) args.push('--session', this.options.sessionFile);
    if (this.options.appendSystemPrompt) args.push('--append-system-prompt', this.options.appendSystemPrompt);
    if (this.options.approve === true) args.push('--approve');
    if (this.options.approve === false) args.push('--no-approve');
    const child = spawn(launch.executable, args, {
      cwd: this.options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.on('data', (chunk: Buffer) => this.consume(this.decoder.write(chunk)));
    child.stdout.on('end', () => this.consume(this.decoder.end()));
    child.stderr.on('data', (chunk: Buffer) => this.emit('stderr', chunk.toString('utf8')));
    child.on('error', (error) => this.fail(new Error(`Could not run pi: ${error.message}`)));
    child.stdin.on('error', (error) => this.fail(new Error(`The pi input stream failed: ${error.message}`)));
    // `close` follows stdout draining, so final messages precede the exit event.
    child.once('close', (code, signal) => {
      this.fail(new Error(`The pi process exited (${signal ?? code ?? 'unknown'}).`));
      this.emit('exit', { code, signal });
    });
    // A native response is the readiness signal; a fixed startup sleep races
    // resource loading, extension initialization and model discovery.
    try {
      await this.request({ type: 'get_state' }, this.options.startupTimeoutMs ?? 60_000);
    } catch (error) {
      // A timeout only rejects the probe. The child may still be loading and
      // remains owned by this transport until the caller explicitly closes it.
      throw error;
    }
  }

  request(command: RpcCommand, timeoutMs = timeoutFor(command, this.options.shortRequestTimeoutMs ?? 30_000)): Promise<RpcResponse> {
    if (command.type === 'extension_ui_response') {
      return Promise.reject(new Error('Use send() for extension_ui_response; pi does not acknowledge it.'));
    }
    const id = command.id ?? `pi-web-${++this.nextRequest}`;
    if (this.pending.has(id)) return Promise.reject(new Error(`A pi request with id ${id} is already pending.`));
    return new Promise((resolve, reject) => {
      const entry: PendingRequest = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Pi RPC ${command.type} timed out after ${timeoutMs} ms. The agent was not stopped.`));
        }, timeoutMs);
        entry.timer.unref();
      }
      this.pending.set(id, entry);
      try { this.send({ ...command, id }); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  send(command: RpcCommand): void {
    if (this.terminalError) throw this.terminalError;
    if (this.closed || !this.child || this.child.stdin.destroyed) throw new Error('The pi process is not running.');
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  private consume(text: string): void {
    let start = 0, end: number;
    while ((end = text.indexOf('\n', start)) !== -1) {
      let line = text.slice(start, end);
      start = end + 1;
      if (this.partial.length) { this.partial.push(line); line = this.partial.join(''); this.partial = []; }
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line);
        if (!frame || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.type !== 'string') {
          throw new Error('Invalid RPC frame');
        }
      } catch {
        // Extensions occasionally print diagnostic text to stdout. Do not
        // leak that text into browser messages or let it corrupt JSON framing.
        this.emit('stderr', '[pi-web] Ignored a non-JSON RPC output line.\n');
        continue;
      }
      if (frame.type === 'pi_web_http_failure') {
        if (frame.token === this.diagnosticToken && frame.pid === this.child?.pid) {
          const failure = safeHttpFailure(frame.failure);
          if (failure) {
            this.httpFailures.push(failure);
            if (this.httpFailures.length > 64) this.httpFailures.shift();
          }
        }
        continue;
      }
      if (frame.type === 'message_start' && frame.message && typeof frame.message === 'object'
        && (frame.message as Record<string, unknown>).role === 'assistant') {
        const timestamp = (frame.message as Record<string, unknown>).timestamp;
        this.modelStartedAt = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : Date.now();
      }
      const sequence = ++this.sequence;
      if (frame.type === 'response') {
        const response = frame as RpcResponse;
        this.responseSequences.set(response, sequence);
        // The synchronous frame hook lets consumers apply get_messages before
        // a subsequent delta in the same stdout chunk. Await alone cannot.
        this.emitSafely('frame', response, sequence);
        const entry = typeof response.id === 'string' ? this.pending.get(response.id) : undefined;
        if (!entry) continue;
        this.pending.delete(response.id!);
        clearTimeout(entry.timer);
        if (response.success) entry.resolve(response);
        else entry.reject(new Error(response.error ?? `Pi RPC ${response.command} failed.`));
      } else {
        this.emitSafely('frame', frame, sequence);
        this.emitSafely('event', frame, sequence);
      }
    }
    if (start < text.length) this.partial.push(text.slice(start));
  }

  /** A consumer throwing on one frame must not escape the stdout handler and
   * crash the process (and every other session); later frames still flow. */
  private emitSafely(name: 'frame' | 'event', frame: unknown, sequence: number): void {
    try { this.emit(name, frame, sequence); }
    catch (error) {
      console.error(`[pi-web] An RPC ${name} handler failed:`, error);
    }
  }

  private fail(error: Error): void {
    this.terminalError ??= error;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(this.terminalError);
    }
    this.pending.clear();
  }

  close(): Promise<void> {
    return this.closePromise ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    this.fail(new Error('The pi process was closed.'));
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), this.options.shutdownTimeoutMs ?? 1500);
      timer.unref();
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
}
