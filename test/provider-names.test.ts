import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { browserFrame, providerNamesFrom } from '../server/session-registry.js';

test('model projections carry provider display names from models.json', async (t) => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), 'pi-provider-names-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({
    providers: { a0be24591ba6690b001b1ab61def2d06: { name: '百倍免费' }, plain: { baseUrl: 'x' } },
  }));
  const names = providerNamesFrom(agentDir);

  const listed = browserFrame({
    type: 'response', command: 'get_available_models', success: true,
    data: { models: [{ id: 'm1', provider: 'a0be24591ba6690b001b1ab61def2d06', apiKey: 'secret' }, { id: 'm2', provider: 'plain' }] },
  }, names);
  const models = (listed.data as { models: Record<string, unknown>[] }).models;
  assert.equal(models[0].providerName, '百倍免费');
  assert.equal(models[0].apiKey, undefined);
  assert.equal('providerName' in models[1], false);

  const state = browserFrame({ type: 'response', command: 'get_state', success: true, data: { model: { id: 'm1', provider: 'a0be24591ba6690b001b1ab61def2d06' } } }, names);
  assert.equal((state.data as { model: Record<string, unknown> }).model.providerName, '百倍免费');
});

test('missing models.json falls back to provider ids', async (t) => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), 'pi-provider-names-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  assert.equal(providerNamesFrom(agentDir)('anything'), undefined);
});
