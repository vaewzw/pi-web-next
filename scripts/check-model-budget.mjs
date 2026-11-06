/** Real pi RPC → loopback SSE regression check. Run with node --import tsx.
 * Exercises the Web's automatically loaded extension and native API adapters.
 * All configuration and credentials are disposable fixtures; no real API is used.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.ts';

const providerId = 'pi-web-budget-fixture';
const referenceProviderId = 'pi-web-budget-reference';
const apiKey = 'fixture-only-no-real-credential';
const prompt = 'Reply with PI_WEB_MODEL_BUDGET_OK. Do not use tools.';
const answer = 'PI_WEB_MODEL_BUDGET_OK';
const reasoning = 'Fixture reasoning; the high effort setting is preserved.';
const inferredMaxTokens = 65536;
const defaultContextWindow = 202752;
const fixtures = [
  { name: 'explicit-cap', api: 'openai-completions', budgetField: 'max_tokens', explicitMaxTokens: 131072 },
  { name: 'completions-max-tokens', api: 'openai-completions', budgetField: 'max_tokens' },
  { name: 'completions-max-completion-tokens', api: 'openai-completions', budgetField: 'max_completion_tokens' },
  { name: 'responses', api: 'openai-responses', budgetField: 'max_output_tokens' },
  { name: 'anthropic', api: 'anthropic-messages', budgetField: 'max_tokens' },
  {
    name: 'google', api: 'google-generative-ai', budgetField: 'generationConfig.maxOutputTokens',
    // This isolated model name makes the native Google adapter express high as HIGH.
    modelId: 'gemini-3-pro-fixture-high-reasoning',
  },
  { name: 'remaining-context', api: 'openai-completions', budgetField: 'max_completion_tokens', contextWindow: 32768 },
];
const root = await mkdtemp(join(tmpdir(), 'pi-web-model-budget-'));
const results = [];
const receivedRequests = [];
let transport;
let server;
let activeFixture;

// PiRpcProcess merges env into process.env. Unset every inherited variable,
// including credentials, proxy settings and NODE_OPTIONS, before allowing these.
function isolatedEnv(agentDir) {
  return Object.assign(Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined])), {
    PATH: process.env.PATH,
    TMPDIR: root,
    PI_OFFLINE: 'true',
    PI_CODING_AGENT_DIR: agentDir,
    AWS_EC2_METADATA_DISABLED: 'true',
  });
}

function sendSse(res, data, event) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function streamCompletions(res, modelId) {
  const chunk = (delta, finishReason = null) => sendSse(res, {
    id: 'chatcmpl-budget-fixture', object: 'chat.completion.chunk', created: 1, model: modelId,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  chunk({ role: 'assistant', content: '' });
  chunk({ reasoning_content: reasoning });
  chunk({ content: answer });
  chunk({}, 'stop');
  res.end('data: [DONE]\n\n');
}

function streamResponses(res, modelId) {
  let sequence = 0;
  const event = (type, fields) => sendSse(res, { type, sequence_number: sequence++, ...fields }, type);
  const response = { id: 'resp_budget_fixture', object: 'response', model: modelId, created_at: 1 };
  const thought = { id: 'rs_budget_fixture', type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] };
  const message = {
    id: 'msg_budget_fixture', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }],
  };
  event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
  event('response.output_item.added', { output_index: 0, item: { ...thought, summary: [] } });
  event('response.reasoning_summary_text.delta', { output_index: 0, item_id: thought.id, summary_index: 0, delta: reasoning });
  event('response.output_item.done', { output_index: 0, item: thought });
  event('response.output_item.added', { output_index: 1, item: { ...message, status: 'in_progress', content: [] } });
  event('response.output_text.delta', { output_index: 1, item_id: message.id, content_index: 0, delta: answer });
  event('response.output_item.done', { output_index: 1, item: message });
  event('response.completed', { response: {
    ...response, status: 'completed', output: [thought, message],
    usage: { input_tokens: 16, output_tokens: 24, total_tokens: 40, output_tokens_details: { reasoning_tokens: 12 } },
  } });
  res.end();
}

function streamAnthropic(res, modelId) {
  const event = (type, fields = {}) => sendSse(res, { type, ...fields }, type);
  event('message_start', { message: {
    id: 'msg_budget_fixture', type: 'message', role: 'assistant', model: modelId, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 16, output_tokens: 0 },
  } });
  event('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: reasoning } });
  event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } });
  event('content_block_stop', { index: 0 });
  event('content_block_start', { index: 1, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: answer } });
  event('content_block_stop', { index: 1 });
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 24 } });
  event('message_stop');
  res.end();
}

function streamGoogle(res) {
  const chunk = (parts, finishReason) => sendSse(res, {
    responseId: 'google_budget_fixture',
    candidates: [{ index: 0, content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
  });
  chunk([{ text: reasoning, thought: true }]);
  chunk([{ text: answer }]);
  chunk([], 'STOP');
  res.end();
}

function requestPath(fixture, modelId) {
  switch (fixture.api) {
    case 'openai-completions': return `/${fixture.name}/v1/chat/completions`;
    case 'openai-responses': return `/${fixture.name}/v1/responses`;
    case 'anthropic-messages': return `/${fixture.name}/v1/messages`;
    case 'google-generative-ai': return `/${fixture.name}/v1beta/models/${modelId}:streamGenerateContent`;
    default: throw new Error(`No fixture transport for ${fixture.api}`);
  }
}

function verifyPayload(fixture, payload, url, modelId, maxTokens, contextWindow) {
  const budgetFields = ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'generationConfig.maxOutputTokens'];
  const fieldValue = (field) => field.split('.').reduce((value, key) => value?.[key], payload);
  assert.deepEqual(budgetFields.filter((field) => fieldValue(field) !== undefined), [fixture.budgetField],
    'Exactly the native API output-token budget field must be sent');
  const outputBudget = fieldValue(fixture.budgetField);
  if (fixture.name === 'remaining-context') {
    assert.ok(Number.isInteger(outputBudget) && outputBudget > 1024, 'Clamped output budget must leave room for an answer');
    assert.ok(outputBudget < maxTokens, 'Native context clamping must reduce the model output limit');
    assert.ok(outputBudget <= contextWindow - 4096 - Math.ceil(prompt.length / 4),
      'Output must fit the remaining context, including the native safety margin and input');
  } else {
    assert.equal(outputBudget, maxTokens, 'The model output limit must reach the provider unchanged');
  }

  let reasoningSetting;
  let userMessages;
  if (fixture.api === 'google-generative-ai') {
    assert.equal(url.searchParams.get('alt'), 'sse', 'Google must retain native SSE streaming');
    assert.equal(payload.generationConfig.thinkingConfig.includeThoughts, true);
    reasoningSetting = payload.generationConfig.thinkingConfig.thinkingLevel;
    assert.equal(reasoningSetting, 'HIGH', 'Google high thinking must be preserved');
    userMessages = payload.contents.filter((message) => message.role === 'user').map((message) => message.parts);
  } else {
    assert.equal(payload.model, modelId);
    assert.equal(payload.stream, true, 'Pi must retain native SSE streaming');
    if (fixture.api === 'anthropic-messages') {
      assert.equal(payload.thinking.type, 'enabled');
      reasoningSetting = payload.thinking.budget_tokens;
      assert.equal(reasoningSetting, 16384, 'Anthropic high thinking budget must be preserved');
      assert.ok(reasoningSetting <= outputBudget - 1024, 'Anthropic thinking must leave room for an answer');
    } else {
      reasoningSetting = fixture.api === 'openai-responses' ? payload.reasoning.effort : payload.reasoning_effort;
      assert.equal(reasoningSetting, 'high', 'The output budget must not lower thinking effort');
    }
    userMessages = (payload.messages ?? payload.input).filter((message) => message.role === 'user').map((message) => message.content);
  }
  assert.ok(userMessages.some((content) => (
    typeof content === 'string' ? content : content.map((block) => block.text ?? '').join('')
  ) === prompt), 'The provider must receive the fixed fixture prompt');
  return { outputBudget, reasoningSetting };
}

async function runFixture(fixture, origin) {
  const agentDir = join(root, fixture.name, 'agent');
  const cwd = join(root, fixture.name, 'workspace');
  const modelId = fixture.modelId ?? 'fixture-high-reasoning';
  const contextWindow = fixture.contextWindow ?? defaultContextWindow;
  const maxTokens = fixture.explicitMaxTokens ?? inferredMaxTokens;
  const baseUrl = `${origin}/${fixture.name}${fixture.api === 'anthropic-messages' ? '' : fixture.api === 'google-generative-ai' ? '/v1beta' : '/v1'}`;
  const events = [];
  const requests = [];
  const fixtureErrors = [];
  activeFixture = { ...fixture, modelId, requests, fixtureErrors };
  await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
  const models = { providers: {
    [referenceProviderId]: {
      api: 'openai-completions', baseUrl: `${origin}/reference-unused/v1`, apiKey,
      models: [{ id: `org/${modelId}`, reasoning: true, contextWindow: defaultContextWindow, maxTokens: inferredMaxTokens }],
    },
    [providerId]: {
      api: fixture.api, baseUrl, apiKey,
      ...(fixture.api === 'openai-completions' ? { compat: {
        supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true,
        maxTokensField: fixture.budgetField,
      } } : {}),
      models: [{
        id: modelId, name: 'Isolated budget fixture', reasoning: true, contextWindow,
        ...(fixture.explicitMaxTokens !== undefined ? { maxTokens: fixture.explicitMaxTokens } : {}),
      }],
    },
  } };
  await Promise.all([
    writeFile(join(agentDir, 'models.json'), JSON.stringify(models)),
    writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: providerId, defaultModel: modelId, defaultThinkingLevel: 'high',
      compaction: { enabled: false }, retry: { enabled: false },
    })),
  ]);
  transport = new PiRpcProcess({ cwd, agentDir, cliPath: resolvePiCli(''), env: isolatedEnv(agentDir), startupTimeoutMs: 8000, shortRequestTimeoutMs: 4000 });
  transport.on('event', (event) => events.push(event));
  try {
    await transport.start();
    const state = (await transport.request({ type: 'get_state' })).data;
    assert.equal(state.model.provider, providerId);
    assert.equal(state.model.id, modelId);
    assert.equal(state.model.maxTokens, maxTokens, fixture.explicitMaxTokens !== undefined
      ? 'Explicit output limits must never be overwritten'
      : 'The loaded extension must fill an omitted limit from the same namespaced model');
    assert.equal(state.model.contextWindow, contextWindow);
    assert.equal(state.thinkingLevel, 'high');

    let onEvent;
    let turnTimer;
    const completion = new Promise((resolve, reject) => {
      onEvent = (event) => { if (event.type === 'agent_end') resolve(event); };
      transport.on('event', onEvent);
      turnTimer = setTimeout(() => reject(new Error('Native fixture turn did not finish within 8 seconds.')), 8000);
    });
    try {
      await Promise.all([transport.request({ type: 'prompt', message: prompt }), completion]);
    } finally {
      clearTimeout(turnTimer);
      transport.off('event', onEvent);
    }

    assert.deepEqual(fixtureErrors, [], 'Loopback provider must accept every native request');
    const messages = (await transport.request({ type: 'get_messages' })).data.messages;
    const assistant = messages.findLast((message) => message.role === 'assistant');
    assert.ok(assistant, 'Native pi must persist the assistant response');
    assert.equal(assistant.stopReason, 'stop', assistant.errorMessage ?? 'The native turn must complete successfully');
    assert.equal(requests.length, 1, 'A successful fixture turn must make exactly one request');
    const { body: payload, url } = requests[0];
    const budget = verifyPayload(fixture, payload, url, modelId, maxTokens, contextWindow);
    assert.equal(assistant.content.filter((block) => block.type === 'text').map((block) => block.text).join(''), answer);
    for (const type of ['thinking_delta', 'text_delta']) {
      assert.ok(events.some((event) => event.type === 'message_update' && event.assistantMessageEvent?.type === type),
        `Response must arrive as a native ${type}`);
    }
    assert.equal(events.some((event) => event.type === 'auto_retry_start'), false, 'Budget correction must not add a retry');
    assert.equal((await transport.request({ type: 'get_state' })).data.thinkingLevel, 'high');
    return {
      ok: true, name: fixture.name, api: fixture.api, modelRequests: requests.length,
      thinkingLevel: state.thinkingLevel, stream: true, contextWindow, modelMaxTokens: maxTokens,
      budgetField: fixture.budgetField, ...budget, stopReason: assistant.stopReason, answer,
    };
  } finally {
    await transport.close();
    transport = undefined;
    activeFixture = undefined;
  }
}

const deadline = setTimeout(() => {
  if (transport?.pid) {
    try { process.kill(transport.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  }
  server?.closeAllConnections();
  console.error(JSON.stringify({ ok: false, error: 'Model budget checks exceeded their 90-second deadline.', cases: results }));
  // The forced exit is a last resort; ordinary errors use the awaited cleanup below.
  rm(root, { recursive: true, force: true }).finally(() => process.exit(2));
}, 90_000);

try {
  server = createServer(async (req, res) => {
    const fixture = activeFixture;
    receivedRequests.push({ method: req.method, url: req.url });
    try {
      assert.ok(fixture, 'Requests must belong to the active isolated fixture');
      const url = new URL(req.url, 'http://127.0.0.1');
      assert.equal(req.method, 'POST');
      assert.equal(url.pathname, requestPath(fixture, fixture.modelId));
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        assert.ok(bytes <= 4 * 1024 * 1024, 'Fixture request exceeds 4 MiB');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fixture.requests.push({ body, url });
      if (fixture.api === 'anthropic-messages') assert.equal(req.headers['x-api-key'], apiKey);
      else if (fixture.api === 'google-generative-ai') assert.equal(req.headers['x-goog-api-key'], apiKey);
      else assert.equal(req.headers.authorization, `Bearer ${apiKey}`);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      switch (fixture.api) {
        case 'openai-completions': streamCompletions(res, fixture.modelId); break;
        case 'openai-responses': streamResponses(res, fixture.modelId); break;
        case 'anthropic-messages': streamAnthropic(res, fixture.modelId); break;
        case 'google-generative-ai': streamGoogle(res); break;
        default: throw new Error(`No fixture response for ${fixture.api}`);
      }
    } catch (error) {
      fixture?.fixtureErrors.push(error.message);
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Do not skip a failed API: exercise every case and report each failure.
  for (const fixture of fixtures) {
    try {
      results.push(await runFixture(fixture, origin));
    } catch (error) {
      results.push({ ok: false, name: fixture.name, api: fixture.api, error: error.message });
    }
  }
  const ok = results.every((result) => result.ok) && receivedRequests.length === fixtures.length;
  console.log(JSON.stringify({ ok, offline: true, modelRequests: receivedRequests.length, cases: results }, null, 2));
  if (!ok) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message, cases: results }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await transport?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await rm(root, { recursive: true, force: true });
}
