/** Deterministic extension races using the native setter's documented order:
 * await auth → assign model → reset thinking → await model_select handlers.
 * Run with node --import tsx. No credentials, SDK modifications or API requests.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import modelsWatch from './pi-models-watch.mjs';
import { applyModelBudget } from './pi-model-budget.mjs';

const root = await mkdtemp(join(tmpdir(), 'pi-web-budget-races-'));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const checks = [];

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function within(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Extension selection did not settle within 2 seconds')), 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const model = (id, maxTokens = 8192) => ({ id, provider: 'fixture', reasoning: true, maxTokens, contextWindow: 262144 });

async function runtime(name, { initialThinking = 'low', beforeAuth, afterModelEvent } = {}) {
  const agentDir = join(root, name);
  await mkdir(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const a = model('a');
  const b = model('b');
  const c = model('c');
  const fresh = new Map([['a', model('a', 65536)], ['b', model('b', 32768)], ['c', model('c', 49152)]]);
  let current = a;
  let thinking = initialThinking;
  const handlers = new Map();
  const calls = [];
  const ctx = {
    get model() { return current; },
    isIdle: () => true,
    modelRegistry: {
      getError: () => undefined, refresh: async () => {}, find: (_provider, id) => fresh.get(id),
      // Isolate selection coordination from budget inference in these races.
      getRegisteredNativeProvider: () => ({}),
    },
  };
  const emit = async (event) => { await handlers.get(event.type)?.(event, ctx); };
  const setThinking = (level) => {
    const previousLevel = thinking;
    thinking = level;
    if (level !== previousLevel) void emit({ type: 'thinking_level_select', level, previousLevel });
  };
  const setModel = async (next) => {
    calls.push(next);
    await beforeAuth?.(next, calls);
    const previousModel = current;
    current = next;
    setThinking('high'); // Native model selection reapplies the configured default.
    if (previousModel.id !== next.id || previousModel.provider !== next.provider) {
      const event = { type: 'model_select', model: next, previousModel, source: 'set' };
      await emit(event);
      await afterModelEvent?.(event, calls);
    }
    return true;
  };
  modelsWatch({ on: (type, handler) => handlers.set(type, handler), setModel, setThinkingLevel: setThinking, getThinkingLevel: () => thinking });
  return {
    a, b, c, fresh, calls, setModel, setThinking,
    get selected() { return current; },
    get thinking() { return thinking; },
    start: () => emit({ type: 'session_start' }),
    flush: () => emit({ type: 'before_agent_start' }),
    stop: () => emit({ type: 'session_shutdown' }),
  };
}

try {
  // User model selection and its later thinking change must beat an older auth check.
  {
    const entered = deferred();
    const release = deferred();
    const fixture = await runtime('model-during-auth', { beforeAuth: async (next, calls) => {
      if (calls.length === 1) { entered.resolve(); await release.promise; }
    } });
    try {
      const started = fixture.start();
      await within(entered.promise);
      await within(fixture.setModel(fixture.b));
      fixture.setThinking('medium');
      release.resolve();
      await within(started);
      await within(fixture.flush());
      assert.equal(fixture.selected.id, 'b');
      assert.equal(fixture.selected.maxTokens, 32768, 'The newer model must receive its refreshed parameters');
      assert.equal(fixture.thinking, 'medium');
      checks.push('A newer model/thinking choice wins while old model auth awaits; no reentrant model_select deadlock');
    } finally { release.resolve(); await within(fixture.stop()); }
  }

  // A thinking-only RPC produces no model_select and still needs to survive the reset.
  {
    const entered = deferred();
    const release = deferred();
    const fixture = await runtime('thinking-during-auth', { beforeAuth: async (_next, calls) => {
      if (calls.length === 1) { entered.resolve(); await release.promise; }
    } });
    try {
      const started = fixture.start();
      await within(entered.promise);
      fixture.setThinking('minimal');
      release.resolve();
      await within(started);
      assert.equal(fixture.selected.maxTokens, 65536);
      assert.equal(fixture.thinking, 'minimal');
      assert.equal(fixture.calls.length, 1);
      checks.push('A thinking-only change during auth survives the native default reset');
    } finally { release.resolve(); await within(fixture.stop()); }
  }

  // Object identity alone cannot distinguish this user event from the native reset.
  {
    const authEntered = deferred();
    const authRelease = deferred();
    const modelEventEntered = deferred();
    const modelEventRelease = deferred();
    const fixture = await runtime('thinking-after-assignment', {
      beforeAuth: async (_next, calls) => {
        if (calls.length === 1) { authEntered.resolve(); await authRelease.promise; }
      },
      afterModelEvent: async (event) => {
        if (event.model.id === 'a') { modelEventEntered.resolve(); await modelEventRelease.promise; }
      },
    });
    try {
      const started = fixture.start();
      await within(authEntered.promise);
      await within(fixture.setModel(fixture.b));
      authRelease.resolve();
      await within(modelEventEntered.promise);
      fixture.setThinking('minimal');
      modelEventRelease.resolve();
      await within(started);
      await within(fixture.flush());
      assert.equal(fixture.selected.id, 'b');
      assert.equal(fixture.thinking, 'minimal');
      checks.push('A user thinking choice after assignment is distinct from our reset while another handler awaits');
    } finally { authRelease.resolve(); modelEventRelease.resolve(); await within(fixture.stop()); }
  }

  // Restoring B is also asynchronous; a still newer C must win over that restore.
  {
    const authEntered = deferred();
    const authRelease = deferred();
    const restoreEntered = deferred();
    const restoreRelease = deferred();
    const fixture = await runtime('newer-model-during-restore', { beforeAuth: async (next, calls) => {
      if (calls.length === 1) { authEntered.resolve(); await authRelease.promise; }
      if (next.id === 'b' && calls.filter(item => item.id === 'b').length === 2) {
        restoreEntered.resolve(); await restoreRelease.promise;
      }
    } });
    try {
      const started = fixture.start();
      await within(authEntered.promise);
      await within(fixture.setModel(fixture.b));
      authRelease.resolve();
      await within(restoreEntered.promise);
      await within(fixture.setModel(fixture.c));
      fixture.setThinking('low');
      restoreRelease.resolve();
      await within(started);
      await within(fixture.flush());
      assert.equal(fixture.selected.id, 'c');
      assert.equal(fixture.selected.maxTokens, 49152);
      assert.equal(fixture.thinking, 'low');
      checks.push('A still newer selection during restoration also wins and keeps its current metadata');
    } finally { authRelease.resolve(); restoreRelease.resolve(); await within(fixture.stop()); }
  }

  // Invalid writes retain the last valid policy; deletion deliberately removes it.
  {
    const agentDir = join(root, 'configuration-removal');
    await mkdir(agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const file = join(agentDir, 'models.json');
    const native = model('built-in-fixture', 16384);
    let current = native;
    const ctx = { get model() { return current; }, modelRegistry: {
      getError: () => undefined, find: () => native, getAll: () => [native],
    } };
    const pi = {
      getThinkingLevel: () => 'high', setThinkingLevel: () => {},
      setModel: async next => { current = next; return true; },
    };
    await writeFile(file, JSON.stringify({ providers: {
      fixture: { models: [{ id: native.id }] },
      reference: { models: [{ id: `org/${native.id}`, maxTokens: 65536 }] },
    } }));
    await applyModelBudget(pi, ctx, { refreshModel: true });
    assert.equal(current.maxTokens, 65536);
    await writeFile(file, '{ incomplete');
    current = native;
    await applyModelBudget(pi, ctx, { refreshModel: true });
    assert.equal(current.maxTokens, 65536, 'A partial file write must keep the last valid policy');
    await unlink(file);
    await applyModelBudget(pi, ctx, { refreshModel: true });
    assert.equal(current.maxTokens, 16384, 'Removing models.json must restore native model metadata');
    checks.push('Invalid writes retain cached policy; deleting models.json removes it');
  }

  console.log(JSON.stringify({ ok: true, offline: true, checks }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
} finally {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(root, { recursive: true, force: true });
}
