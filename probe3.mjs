import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { mkdtemp, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePiCli } from './server/rpc-process.ts';
const cli = resolvePiCli();
async function boot(label, env) {
  const times = [];
  for (let i=0;i<2;i++){
    const t = performance.now();
    const child = spawn(process.execPath, [cli, '--mode','rpc'], { cwd:'/root/vibecoding/pi-web-next', env:{...process.env,...env}, stdio:['pipe','pipe','pipe'] });
    let buf='';
    const ready = new Promise(res => child.stdout.on('data', d=>{buf+=d; if(buf.includes('"response"')) res();}));
    child.stdin.write(JSON.stringify({type:'get_state',id:'x'})+'\n');
    await ready; times.push(Math.round(performance.now()-t)); child.kill('SIGKILL');
  }
  console.log(String(times.join('/')).padStart(10), 'ms ', label);
}
async function dir(settings){
  const d = await mkdtemp(join(tmpdir(),'ad-'));
  await copyFile('/root/.pi/agent/auth.json', join(d,'auth.json')).catch(()=>{});
  await copyFile('/root/.pi/agent/models.json', join(d,'models.json')).catch(()=>{});
  await writeFile(join(d,'settings.json'), JSON.stringify(settings));
  return d;
}
const base = { defaultProvider:'x666me', defaultModel:'moonshotai/kimi-k3' };
await boot('bare', { PI_CODING_AGENT_DIR: await dir(base) });
await boot('+skills', { PI_CODING_AGENT_DIR: await dir({...base, skills:['~/.cc-switch/skills']}) });
await boot('+packages(pi-subagents)', { PI_CODING_AGENT_DIR: await dir({...base, packages:['npm:pi-subagents']}) });
await boot('+both', { PI_CODING_AGENT_DIR: await dir({...base, skills:['~/.cc-switch/skills'], packages:['npm:pi-subagents']}) });
// measure pure module import cost of pi dist
const t=performance.now();
await import(cli);
