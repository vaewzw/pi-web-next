import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
const cli = '/root/vibecoding/pi-web-next/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
async function run(label, args, env) {
  const t = performance.now();
  const c = spawn(process.execPath, [cli, ...args], { cwd: '/root/vibecoding/pi-web-next', env: { ...process.env, ...env }, stdio: ['pipe','pipe','pipe'] });
  let out = '';
  c.stdout.on('data', d => out += d);
  await new Promise(r => {
    c.stdout.on('data', () => { if (out.includes('"type":"response"')) r(); });
    c.on('close', r);
    c.stdin.write(JSON.stringify({ type: 'get_state', id: 'x' }) + '\n');
  });
  console.log(`${String(Math.round(performance.now() - t)).padStart(6)} ms  ${label}`);
  c.kill('SIGKILL');
}
// bare node baseline
const t0 = performance.now();
await new Promise(r => spawn(process.execPath, ['-e','0']).on('close', r));
console.log(`${String(Math.round(performance.now()-t0)).padStart(6)} ms  bare node -e 0`);
await run('pi rpc (normal)', ['--mode','rpc']);
await run('pi rpc (normal) again', ['--mode','rpc']);
