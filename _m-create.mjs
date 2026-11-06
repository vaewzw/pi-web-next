import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PiRpcProcess } from '/root/vibecoding/pi-web-next/server/rpc-process.ts';

const cwd = process.cwd();
const t = [];
const mark = (n, s) => t.push([n, Math.round(performance.now() - s)]);

let s = performance.now();
const rpc = new PiRpcProcess({ cwd });
await rpc.start();
mark('spawn+get_state(start)', s);

for (const cmd of [{type:'get_messages'},{type:'get_state'},{type:'get_session_stats'},{type:'get_available_thinking_levels'},{type:'get_available_models'},{type:'get_commands'}]) {
  s = performance.now(); await rpc.request(cmd); mark(cmd.type, s);
}
s = performance.now(); await rpc.request({type:'set_thinking_level', level:'high'}); mark('set_thinking_level', s);
const models = (await rpc.request({type:'get_available_models'})).data?.models ?? [];
const m = models[0];
if (m) { s = performance.now(); await rpc.request({type:'set_model', provider:m.provider, modelId:m.id}); mark('set_model', s); }
await rpc.close();
console.log(t.map(([n,v]) => `${String(v).padStart(6)} ms  ${n}`).join('\n'));
console.log('models:', models.length);
