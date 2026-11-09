/** Native Pi subprocess runner. No provider SDK, credentials or model routing are reimplemented. */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { realpathSync } from 'node:fs';

export const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
export function addUsage(target, source) {
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']) target[key] += Number(source?.[key]) || 0;
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) target.cost[key] += Number(source?.cost?.[key]) || 0;
}
const cap = (text, limit = 24000) => text.length > limit ? text.slice(0, limit) + '\n[内容已截断]' : text;

/** A shared, abort-aware limit covers separate simultaneous tool calls too. */
export class AgentSlots {
  active = 0;
  waiting = [];
  constructor(limit = 4) { this.limit = limit; }
  async acquire(signal) {
    if (signal.aborted) return false;
    if (this.active < this.limit) { this.active++; return true; }
    return new Promise(resolve => {
      const item = { resolve, signal, cancel: () => {
        this.waiting = this.waiting.filter(next => next !== item); resolve(false);
      } };
      this.waiting.push(item);
      signal.addEventListener('abort', item.cancel, { once: true });
    });
  }
  release() {
    const next = this.waiting.shift();
    if (next) { next.signal.removeEventListener('abort', next.cancel); next.resolve(true); }
    else this.active--;
  }
}

export async function runChild({ cli, args, cwd, env, task, result, signal, update, onProcess }) {
  if (signal.aborted) { result.status = 'cancelled'; result.finishedAt = Date.now(); update(); return; }
  result.status = 'running'; result.startedAt = Date.now(); update();
  await new Promise(resolve => {
    let executable = cli;
    try { executable = realpathSync(cli); } catch { /* PATH-resolved binary */ }
    const script = /\.[cm]?js$/i.test(executable);
    const child = spawn(script ? process.execPath : executable, script ? [executable, ...args] : args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    onProcess?.(child);
    const decoder = new StringDecoder('utf8');
    let buffer = '', stderr = '', shutdown = false, settled = false, sawAssistant = false;
    let forceTimer, killTimer;
    const startupTimer = setTimeout(() => fail('子代理启动超时（60 秒）'), 60000);
    const send = value => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(value) + '\n'); };
    const kill = sig => {
      if (!child.pid) return;
      try { if (process.platform !== 'win32') process.kill(-child.pid, sig); else child.kill(sig); } catch { /* already closed */ }
    };
    const finish = () => {
      if (shutdown) return;
      shutdown = true; clearTimeout(startupTimer);
      // stdin EOF asks native RPC to tear down its session and extensions.
      child.stdin.end();
      forceTimer = setTimeout(() => kill('SIGTERM'), 1000);
      killTimer = setTimeout(() => kill('SIGKILL'), 2000);
    };
    const fail = message => { result.status = 'error'; result.error = cap(message, 4000); finish(); };
    const cancel = () => {
      result.status = 'cancelled'; update();
      send({ type: 'abort', id: 'abort-child' });
      send({ type: 'abort_bash', id: 'abort-child-bash' });
      finish();
    };
    const activity = entry => {
      result.activity.push(entry);
      if (result.activity.length > 40) { result.activity.shift(); result.activityTruncated = true; }
    };
    const consume = line => {
      if (!line.trim()) return;
      let event; try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'response' && event.id === 'ready') {
        clearTimeout(startupTimer);
        if (event.success === false) return fail(event.error || '子代理启动失败');
        if (signal.aborted) return cancel();
        send({ type: 'prompt', id: 'task', message: task });
      }
      if (event.type === 'response' && event.id === 'task' && event.success === false) fail(event.error || '子任务被拒绝');
      if (event.type === 'message_start' && event.message?.role === 'assistant') {
        result.output = ''; result.thinking = '';
      }
      if (event.type === 'message_update') {
        const delta = event.assistantMessageEvent;
        if (delta?.type === 'text_delta') result.output = cap(result.output + delta.delta);
        if (delta?.type === 'thinking_delta') result.thinking = cap(result.thinking + delta.delta, 6000);
        update();
      }
      if (event.type === 'tool_execution_start') {
        activity({ id: event.toolCallId, name: event.toolName, status: 'running', args: cap(JSON.stringify(event.args ?? {}), 2000) }); update();
      }
      if (event.type === 'tool_execution_end') {
        const item = result.activity.find(item => item.id === event.toolCallId);
        if (item) { item.status = event.isError ? 'error' : 'complete'; item.output = cap((event.result?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n'), 4000); }
        update();
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        sawAssistant = true;
        const message = event.message;
        result.turns++;
        addUsage(result.usage, message.usage);
        result.output = cap((message.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n'));
        if (['error', 'aborted'].includes(message.stopReason)) result.error = cap(message.errorMessage || message.stopReason, 4000);
        else delete result.error;
        result.stopReason = message.stopReason;
        update();
      }
      if (event.type === 'message_end' && event.message?.role === 'toolResult') addUsage(result.usage, event.message.usage);
      if (event.type === 'agent_settled') { settled = true; finish(); }
    };
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk);
      let end; while ((end = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); consume(line); }
      if (buffer.length > 16 * 1024 * 1024) fail('子代理事件超出大小限制');
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.stdin.on('error', error => { if (!shutdown) fail(error.message); });
    child.on('error', error => { result.error = error.message; result.status = 'error'; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(startupTimer); clearTimeout(forceTimer); clearTimeout(killTimer);
      signal.removeEventListener('abort', cancel);
      buffer += decoder.end(); if (buffer.trim()) consume(buffer);
      if (signal.aborted) result.status = 'cancelled';
      else if (result.status !== 'error') {
        result.status = settled && sawAssistant && !result.error && result.stopReason === 'stop' ? 'complete' : 'error';
        if (result.status === 'error' && !result.error) result.error = cap(stderr || (result.stopReason === 'length' ? '子代理达到输出上限，任务未完成' : `子代理未正常完成 (${exitSignal || code})`), 4000);
      }
      for (const item of result.activity) if (item.status === 'running') item.status = 'interrupted';
      result.finishedAt = Date.now(); update(); resolve();
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel(); else send({ type: 'get_state', id: 'ready' });
  });
}
