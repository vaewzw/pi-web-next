import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { resolvePiCli } from './server/rpc-process.ts';
const cli = resolvePiCli();
async function boot(label, env) {
  const t = performance.now();
  const child = spawn(process.execPath, [cli, '--mode', 'rpc'], { cwd: '/root/vibecoding/pi-web-next', env: { ...process.env, ...env }, stdio: ['pipe','pipe','pipe'] });
  let buf = '';
  const ready = new Promise(res => child.stdout.on('data', d => { buf += d; if (buf.includes('"response"')) res(); }));
  child.stdin.write(JSON.stringify({ type: 'get_state', id: 'x' }) + '\n');
  await ready;
  console.log(String(Math.round(performance.now() - t)).padStart(6), 'ms ', label);
  child.kill('SIGKILL');
}
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// clean agent dir (no packages, no skills, no auth -> may fail; copy auth+models)
const d = await mkdtemp(join(tmpdir(), 'agentdir-'));
const { copyFile } = await import('node:fs/promises');
await copyFile('/root/.pi/agent/auth.json', join(d, 'auth.json')).catch(()=>{});
await copyFile('/root/.pi/agent/models.json', join(d, 'models.json')).catch(()=>{});
await writeFile(join(d,'settings.json'), JSON.stringify({ defaultProvider:'x666me', defaultModel:'moonshotai/kimi-k3' }));
await boot('real agent dir (warm)', {});
await boot('clean agent dir: no packages/skills', { PI_CODING_AGENT_DIR: d });
await boot('real agent dir again', {});
