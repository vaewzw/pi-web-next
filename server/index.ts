import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWebServer } from './http.js';
import { SessionRegistry } from './session-registry.js';
import { reasoningOutputDefault } from '../shared/model-budget.js';
import { performancePolicy } from './performance-policy.js';
import { shellTimeoutDefault } from '../shared/tool-timeout.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), import.meta.url.includes('/dist/server/') ? '../..' : '..');
const host = process.env.HOST?.trim() || '127.0.0.1';
const port = Number(process.env.PORT || 5951);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');
// Reject a malformed default at startup instead of silently disabling the Pi extension.
reasoningOutputDefault(process.env.PI_WEB_DEFAULT_REASONING_OUTPUT_TOKENS);
shellTimeoutDefault(process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS);
const restartService = process.env.PI_WEB_RESTART_SERVICE?.trim();
if (restartService && !/^[a-zA-Z0-9_.@-]+\.service$/.test(restartService)) throw new Error('Invalid PI_WEB_RESTART_SERVICE.');
const restartToken = restartService ? randomBytes(32).toString('base64url') : undefined;
const restartHost = host === '::1' || host === '::' ? '[::1]' : '127.0.0.1';
const policy = performancePolicy(process.env.PI_WEB_PERFORMANCE_MODE?.trim() || 'balanced');
const registry = new SessionRegistry({
  ...policy,
  performanceMode: policy.mode,
  dataDir: process.env.PI_WEB_DATA_DIR || path.join(projectRoot, '.data'),
  defaultCwd: process.env.PI_WEB_DEFAULT_CWD || '/root/vibecoding',
  agentDir: process.env.PI_CODING_AGENT_DIR,
  // Spawning pi dominates session creation. A spare process is kept warm for the
  // likely next project unless this is explicitly disabled.
  ...(process.env.PI_WEB_PREWARM?.trim() ? (() => {
    const value = process.env.PI_WEB_PREWARM!.trim();
    if (['0', 'off', 'false'].includes(value.toLowerCase())) return { prewarmIdle: false, prewarmLimit: 0 };
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 0 || limit > 8) throw new Error('PI_WEB_PREWARM must be off, or an integer between 0 and 8.');
    return { prewarmLimit: limit, prewarmIdle: limit > 0 };
  })() : {}),
  ...(process.env.PI_WEB_SESSION_IDLE_TIMEOUT_MS ? (() => {
    const minutes = Number(process.env.PI_WEB_SESSION_IDLE_TIMEOUT_MS);
    if (!Number.isFinite(minutes) || minutes < 0) throw new Error('PI_WEB_SESSION_IDLE_TIMEOUT_MS must be a non-negative number of milliseconds.');
    return { idleTimeoutMs: minutes };
  })() : {}),
  ...(restartService ? {
    onRestart: async () => { await promisify(execFile)('/usr/bin/systemctl', ['--no-block', 'restart', restartService], { timeout: 10_000 }); },
    restartEnv: {
      PI_WEB_RESTART_URL: `http://${restartHost}:${port}/api/restart`,
      PI_WEB_RESTART_TOKEN: restartToken,
      PI_WEB_RESTART_HELPER: path.join(projectRoot, 'scripts', 'request-restart.mjs'),
    },
    restartInstruction: [
      'This Pi process runs inside the Pi Web Next service. Never directly stop, restart, or kill this service (including systemctl, service, kill, or delayed shell restarts): doing so kills your own task before its final reply.',
      'After building and validating an update that needs a service restart, run: node "$PI_WEB_RESTART_HELPER".',
      'The helper only requests a restart and returns immediately. After it returns, finish your checks and send the user your final summary. Do not wait or poll for the restart: it runs only after all sessions finish and their records are saved.',
      'If the helper fails, report the failure; do not replace it with a direct service restart.',
    ].join('\n'),
  } : {}),
});
const server = createWebServer(registry, {
  host, token: process.env.PI_WEB_TOKEN, restartToken, staticDir: path.join(projectRoot, 'dist/web'),
  allowedOrigins: process.env.PI_WEB_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean),
});
server.on('error', (error) => { console.error(`[pi-web] ${error.message}`); void registry.shutdown().finally(() => process.exit(1)); });
server.listen(port, host, () => console.log(`[pi-web] http://${host.includes(':') ? `[${host}]` : host}:${port}`));
let stopping = false;
const shutdown = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 8000);
  deadline.unref();
  server.close();
  server.closeAllConnections();
  await registry.shutdown();
  clearTimeout(deadline);
  process.exit(0);
};
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
