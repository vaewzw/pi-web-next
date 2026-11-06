import assert from 'node:assert/strict';
import test from 'node:test';
import { createBashTool, type ExtensionAPI, type CustomToolCallEvent } from '@earendil-works/pi-coding-agent';
import toolGuard from '../scripts/pi-tool-guard.js';
import { shellTimeoutDefault } from '../shared/tool-timeout.js';

function handlers(value?: string) {
  const previous = process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS;
  if (value === undefined) delete process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS;
  else process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS = value;
  const hooks = new Map<string, (event: any) => any>();
  try { toolGuard({ on: (name: string, callback: (event: any) => any) => hooks.set(name, callback) } as unknown as ExtensionAPI); }
  finally {
    if (previous === undefined) delete process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS;
    else process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS = previous;
  }
  return hooks;
}

test('shell timeout configuration rejects values that would silently disable timers', () => {
  assert.equal(shellTimeoutDefault(undefined), 300);
  assert.equal(shellTimeoutDefault(' 600 '), 600);
  assert.equal(shellTimeoutDefault('0.15'), 0.15);
  for (const value of ['off', 'OFF', 'false', '0']) assert.equal(shellTimeoutDefault(value), undefined);
  for (const value of ['NaN', 'Infinity', '-1', '1e5', '0x100', '2147484', '0.0']) {
    assert.throws(() => shellTimeoutDefault(value), /PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS/);
  }
});

test('guard defaults shell calls, preserves explicit long timeouts and leaves other tools alone', () => {
  const hook = handlers().get('tool_call')!;
  const event = (toolName: string, timeout?: number): CustomToolCallEvent => ({ type: 'tool_call', toolCallId: 'fixture', toolName, input: { command: 'fixture', ...(timeout === undefined ? {} : { timeout }) } });
  for (const name of ['bash', 'powershell']) {
    const missing = event(name); hook(missing); assert.equal(missing.input.timeout, 300);
    const explicit = event(name, 1200); hook(explicit); assert.equal(explicit.input.timeout, 1200);
  }
  const read = event('read'); hook(read); assert.equal(read.input.timeout, undefined);
  const disabled = event('bash'); handlers('off').get('tool_call')!(disabled); assert.equal(disabled.input.timeout, undefined);
});

test('native shell execution returns a timeout error and remains usable for the next command', async () => {
  const guard = handlers('0.15').get('tool_call')!;
  const event = { toolName: 'bash', input: { command: 'sleep 30' } };
  guard(event);
  const bash = createBashTool(process.cwd());
  await assert.rejects(bash.execute('timeout-fixture', event.input), /Command timed out after 0.15 seconds/);
  const next = { toolName: 'bash', input: { command: 'printf recovered', timeout: 2 } };
  guard(next);
  const result = await bash.execute('recovery-fixture', next.input);
  assert.deepEqual(result.content, [{ type: 'text', text: 'recovered' }]);
});

test('verification guidance preserves the assembled project prompt', () => {
  const prompt = handlers().get('before_agent_start')!({ systemPrompt: 'Original project instructions.' }).systemPrompt;
  assert.ok(prompt.startsWith('Original project instructions.\n'));
  assert.match(prompt, /300-second limit/);
  assert.match(prompt, /onerror/);
  assert.match(prompt, /finally/);
  assert.match(prompt, /XML comments must not contain --/);
});
