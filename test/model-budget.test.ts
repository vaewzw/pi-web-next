import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetDefinitions, parseBudgetDefinitions, reasoningOutputDefault, resolveOutputBudget, type BudgetModel } from '../shared/model-budget.js';

const model: BudgetModel = { provider: 'target', id: 'reasoner-v2', maxTokens: 16384, reasoning: true };
const config = (target: Record<string, unknown> = {}, reference: Record<string, unknown> = {}) => budgetDefinitions({ providers: {
  target: { models: [{ id: model.id, ...target }] },
  reference: { models: [{ id: 'vendor/reasoner-v2', maxTokens: 131072, ...reference }] },
} });

test('missing custom limits inherit the same model across provider namespaces', () => {
  assert.deepEqual(resolveOutputBudget(model, config(), []), { maxTokens: 131072, source: 'peer' });
  assert.deepEqual(resolveOutputBudget({ ...model, id: 'route/reasoner-v2' }, config({ id: 'route/reasoner-v2' }), []),
    { maxTokens: 131072, source: 'peer' });
});

test('explicit limits, including a small 16K limit and modelOverrides, always win', () => {
  assert.deepEqual(resolveOutputBudget(model, config({ maxTokens: 16384 }), []), { maxTokens: 16384, source: 'configured' });
  const definitions = budgetDefinitions({ providers: {
    target: { models: [{ id: model.id }], modelOverrides: { [model.id]: { maxTokens: 8192 } } },
    reference: { models: [{ id: model.id, maxTokens: 131072 }] },
  } });
  assert.deepEqual(resolveOutputBudget({ ...model, maxTokens: 8192 }, definitions, []), { maxTokens: 8192, source: 'configured' });
});

test('duplicate custom model IDs follow native last-definition-wins precedence', () => {
  const definitions = budgetDefinitions({ providers: { target: { models: [
    { id: model.id }, { id: model.id, maxTokens: 8192 },
  ] } } });
  assert.deepEqual(resolveOutputBudget({ ...model, maxTokens: 8192 }, definitions, []), { maxTokens: 8192, source: 'configured' });
  const removedLimit = budgetDefinitions({ providers: { target: { models: [
    { id: model.id, maxTokens: 8192 }, { id: model.id },
  ] } } });
  assert.deepEqual(resolveOutputBudget(model, removedLimit, []), { maxTokens: 65536, source: 'default' });
});

test('native models retain their limits; absent custom limits cannot contaminate the catalog', () => {
  assert.deepEqual(resolveOutputBudget(model, [], [{ ...model, provider: 'reference', maxTokens: 131072 }]),
    { maxTokens: 16384, source: 'native' });
  const definitions = config({}, { maxTokens: undefined });
  assert.deepEqual(resolveOutputBudget(model, definitions, [{ ...model, provider: 'reference', id: 'vendor/reasoner-v2' }]),
    { maxTokens: 65536, source: 'default' });
  assert.deepEqual(resolveOutputBudget(model, definitions, [{ ...model, provider: 'native-provider', id: 'vendor/reasoner-v2', maxTokens: 98304 }]),
    { maxTokens: 98304, source: 'catalog' });
});

test('model versions, case, latest aliases and route variants are never guessed', () => {
  for (const id of ['reasoner-v1', 'reasoner-v2:batch', 'reasoner-v2:free', 'reasoner-latest', '~reasoner-v2', 'Reasoner-v2']) {
    assert.deepEqual(resolveOutputBudget(model, config({}, { id }), []), { maxTokens: 65536, source: 'default' });
  }
  assert.deepEqual(resolveOutputBudget({ ...model, id: 'reasoner-v2:batch' }, config({ id: 'reasoner-v2:batch' }, { id: 'vendor/reasoner-v2:batch' }), []),
    { maxTokens: 131072, source: 'peer' });
});

test('ambiguous metadata uses the smaller limit and explicit peers precede catalog defaults', () => {
  const definitions = [...config(), { provider: 'other', id: model.id, custom: true, explicit: true, maxTokens: 65536 }];
  const catalog = [{ ...model, provider: 'native-provider', maxTokens: 4096 }];
  assert.deepEqual(resolveOutputBudget(model, definitions, catalog), { maxTokens: 65536, source: 'peer' });
  assert.deepEqual(resolveOutputBudget(model, config({}, { maxTokens: undefined }), [...catalog, { ...model, provider: 'another', maxTokens: 131072 }]),
    { maxTokens: 4096, source: 'catalog' });
});

test('unknown reasoning defaults are configurable and can be disabled without changing plain models', () => {
  const definitions = config({}, { maxTokens: undefined });
  assert.equal(reasoningOutputDefault(), 65536);
  assert.equal(reasoningOutputDefault(' 32768 '), 32768);
  assert.deepEqual(resolveOutputBudget(model, definitions, [], reasoningOutputDefault('32768')), { maxTokens: 32768, source: 'default' });
  for (const value of ['off', 'false', '0', 'OFF']) {
    assert.deepEqual(resolveOutputBudget(model, definitions, [], reasoningOutputDefault(value)), { maxTokens: 16384, source: 'native' });
  }
  assert.deepEqual(resolveOutputBudget({ ...model, reasoning: false }, definitions, []), { maxTokens: 16384, source: 'native' });
  for (const value of ['-1', '1.2', 'NaN', 'Infinity', '1e5', '9007199254740992', '0x10000']) {
    assert.throws(() => reasoningOutputDefault(value), /positive integer/);
  }
});

test('BOM and commented native config parse without retaining secrets or corrupting quoted URLs', () => {
  const definitions = parseBudgetDefinitions('\uFEFF' + `{
    // Shared config edited by the native CLI.
    "providers": { "target": {
      "baseUrl": "https://fixture.invalid/v1//literal", "apiKey": "fixture-secret",
      "headers": { "Authorization": "fixture-header" },
      "models": [{ "id": "reasoner-v2", /* deliberately absent cap */ "name": "escaped \\\"quote" }],
      "modelOverrides": { "another": { "maxTokens": 32768 } }
    } }
  }`);
  assert.deepEqual(definitions, [
    { provider: 'target', id: model.id, custom: true, explicit: false },
    { provider: 'target', id: 'another', custom: false, explicit: true, maxTokens: 32768 },
  ]);
  assert.doesNotMatch(JSON.stringify(definitions), /secret|header|baseUrl|Authorization/);
  assert.throws(() => parseBudgetDefinitions('{ /* incomplete'), SyntaxError);
});

test('inference leaves context, adapter capabilities and model objects untouched', () => {
  const current = { ...model, contextWindow: 24576, api: 'anthropic-messages', compat: { fixture: true } };
  const before = structuredClone(current);
  const definitions = config();
  const catalog = [{ ...model, provider: 'native', maxTokens: 65536 }];
  const snapshot = structuredClone({ definitions, catalog });
  assert.equal(resolveOutputBudget(current, definitions, catalog).maxTokens, 131072);
  assert.deepEqual(current, before);
  assert.deepEqual({ definitions, catalog }, snapshot);
  // The native adapter applies remaining-context headroom, after this model metadata policy.
});
