/** Loopback-only protocol adapter for the isolated CLI latency benchmark.
 * Real credentials stay in this process. Only request fingerprints and timings
 * are retained; CLI settings, model output, and tool results are not logged.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent, fetch as upstreamFetch } from 'undici';

export const BENCHMARK_SYSTEM = 'You are participating in a latency benchmark. Follow the user request exactly. Be concise.';
export const BENCHMARK_PROMPT = 'Return exactly BENCHMARK_OK, with no explanation.';
export const TOOL_PROMPT = 'Read only BENCHMARK.txt using the available file-reading tool. Return exactly the one marker in that file, with no explanation.';
export const FIXTURE_MARKER = 'BENCHMARK_FILE_OK';
export const round = value => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
const textOf = value => typeof value === 'string' ? value : Array.isArray(value)
  ? value.map(block => block?.type === 'text' ? block.text ?? '' : '').join('') : '';
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, sorted(value[key])])) : value;
export const fingerprint = value => createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
export function summarizePayload(body) {
  const messages = body.messages ?? [];
  const instructions = messages.filter(message => ['system', 'developer'].includes(message.role));
  const conversation = messages.filter(message => !['system', 'developer'].includes(message.role));
  const tools = body.tools ?? [];
  return {
    sha256: fingerprint(body), bytes: Buffer.byteLength(JSON.stringify(body)), keys: Object.keys(body).sort(),
    model: body.model, effort: body.reasoning_effort ?? null,
    maxTokens: body.max_tokens ?? body.max_completion_tokens ?? null,
    messageCount: messages.length, roles: messages.map(message => message.role),
    systemSha256: fingerprint(instructions), systemBytes: Buffer.byteLength(JSON.stringify(instructions)),
    contextSha256: fingerprint(conversation), contextBytes: Buffer.byteLength(JSON.stringify(conversation)),
    toolsSha256: fingerprint(tools), toolsBytes: Buffer.byteLength(JSON.stringify(tools)),
    toolNames: tools.map(tool => tool.function?.name ?? tool.name),
  };
}

export function anthropicToOpenAI(payload) {
  const messages = [];
  const system = textOf(payload.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of payload.messages ?? []) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    const content = textOf(message.content);
    const calls = (message.content ?? []).filter(block => block.type === 'tool_use').map(block => ({
      id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
    }));
    const results = (message.content ?? []).filter(block => block.type === 'tool_result').map(block => ({
      role: 'tool', tool_call_id: block.tool_use_id, content: textOf(block.content) || '(empty tool result)',
    }));
    if (message.role === 'assistant') {
      if (content || calls.length) messages.push({ role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      messages.push(...results);
      if (content || !results.length) messages.push({ role: message.role, content });
    }
  }
  const tools = (payload.tools ?? []).filter(tool => tool.input_schema && tool.name).map(tool => ({
    type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema },
  }));
  return { model: payload.model, messages, tools, max_tokens: payload.max_tokens, stream: payload.stream };
}

export function fixedPayload({ model, effort, maxTokens }) {
  return {
    model, messages: [{ role: 'system', content: BENCHMARK_SYSTEM }, { role: 'user', content: BENCHMARK_PROMPT }],
    reasoning_effort: effort, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true },
  };
}
export function normalizePayload(body, scenario, options) {
  if (scenario === 'fixed') return fixedPayload(options);
  const messages = (body.messages ?? []).map(message => message.role === 'developer' ? { ...message, role: 'system' } : message);
  return {
    model: options.model, messages, reasoning_effort: options.effort, max_tokens: options.maxTokens,
    stream: true, stream_options: { include_usage: true },
    ...(body.tools?.length ? { tools: body.tools, tool_choice: 'auto' } : {}),
  };
}

function safeError(error) {
  const allowed = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);
  const code = error?.cause?.code ?? error?.code;
  return { kind: error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'deadline_or_client_abort' : 'network_or_protocol_error', ...(allowed.has(code) ? { code } : {}) };
}
function usageOf(usage) {
  if (!usage) return null;
  return {
    inputTokens: usage.prompt_tokens ?? null, outputTokens: usage.completion_tokens ?? null,
    reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? null,
    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0,
  };
}

function anthropicWriter(res, model) {
  let index = 0;
  let block = null;
  let started = false;
  const send = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const start = () => {
    if (started) return;
    started = true;
    send('message_start', { message: { id: 'msg_benchmark', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const closeBlock = () => {
    if (!block) return;
    send('content_block_stop', { index: block.index });
    block = null;
  };
  const open = (key, contentBlock) => {
    start();
    if (block?.key === key) return block.index;
    closeBlock();
    block = { key, index: index++ };
    send('content_block_start', { index: block.index, content_block: contentBlock });
    return block.index;
  };
  return {
    start,
    chunk(chunk) {
      for (const choice of chunk.choices ?? []) {
        const delta = choice.delta ?? {};
        const thinking = delta.reasoning_content ?? delta.reasoning;
        if (thinking) send('content_block_delta', { index: open('thinking', { type: 'thinking', thinking: '', signature: '' }), delta: { type: 'thinking_delta', thinking } });
        if (delta.content) send('content_block_delta', { index: open('text', { type: 'text', text: '' }), delta: { type: 'text_delta', text: delta.content } });
        for (const call of delta.tool_calls ?? []) {
          const key = `tool-${call.index ?? 0}`;
          if (block?.key !== key) {
            assert.ok(call.id && call.function?.name, 'A tool stream must identify its call before its arguments.');
            open(key, { type: 'tool_use', id: call.id, name: call.function.name, input: {} });
          }
          if (call.function?.arguments) send('content_block_delta', { index: block.index, delta: { type: 'input_json_delta', partial_json: call.function.arguments } });
        }
      }
    },
    end(finish, usage) {
      start(); closeBlock();
      const stopReason = finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';
      const cacheRead = usage?.cacheReadTokens ?? 0;
      send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: {
        input_tokens: Math.max(0, (usage?.inputTokens ?? 0) - cacheRead), output_tokens: usage?.outputTokens ?? 0, cache_read_input_tokens: cacheRead,
      } });
      send('message_stop', {});
      res.end();
    },
    error() { send('error', { error: { type: 'api_error', message: 'Benchmark upstream failed; see sanitized metrics.' } }); res.end(); },
  };
}

async function* mockChunks(body, sample) {
  const chunk = (delta, finish_reason = null) => ({ id: 'chatcmpl_benchmark', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }] });
  await delay(80);
  yield chunk({ role: 'assistant', content: '' });
  await delay(40);
  yield chunk({ reasoning_content: 'Checking the short benchmark request.' });
  await delay(70);
  const result = body.messages.some(message => message.role === 'tool');
  if (sample.scenario === 'tool' && !result) {
    const nativeName = body.tools?.find(tool => ['read', 'Read'].includes(tool.function?.name))?.function.name;
    assert.ok(nativeName, 'Read tool must be the only required native tool.');
    const args = nativeName === 'Read' ? { file_path: sample.fixturePath } : { path: sample.fixturePath };
    yield chunk({ tool_calls: [{ index: 0, id: 'call_benchmark_read', type: 'function', function: { name: nativeName, arguments: '' } }] });
    for (const part of JSON.stringify(args).match(/.{1,16}/gs) ?? []) {
      await delay(12);
      yield chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] });
    }
    yield chunk({}, 'tool_calls');
  } else {
    if (sample.scenario === 'tool') assert.ok(body.messages.some(message => message.role === 'tool' && textOf(message.content).includes(FIXTURE_MARKER)), 'The real native tool must return the fixture marker.');
    const answer = sample.scenario === 'tool' ? FIXTURE_MARKER : 'BENCHMARK_OK';
    for (const part of answer.match(/.{1,4}/gs) ?? []) { yield chunk({ content: part }); await delay(25); }
    yield chunk({}, 'stop');
  }
  yield { id: 'chatcmpl_benchmark', object: 'chat.completion.chunk', model: body.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 8 } } };
}

async function* parseSSE(response, row) {
  let pending = '';
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    row.firstBodyAt ??= performance.now();
    pending += decoder.decode(bytes, { stream: true });
    if (pending.length > 2 * 1024 * 1024) throw new Error('Oversized SSE event');
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const event = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { row.sawDone = true; continue; }
      const chunk = JSON.parse(data);
      if (chunk.error) throw new Error('Upstream SSE error');
      yield chunk;
    }
  }
  pending += decoder.decode();
  if (pending.trim()) throw new Error('Truncated SSE event');
}

export async function createBenchmarkGateway(options) {
  const cases = new Map();
  const dispatcher = new Agent({ connect: { timeout: 30_000 }, headersTimeout: 120_000, bodyTimeout: 120_000 });
  let realRequests = 0;
  const server = createServer(async (req, res) => {
    const match = /^\/case\/([a-z0-9-]+)\/v1\/(chat\/completions|messages(?:\/count_tokens)?)$/.exec(new URL(req.url, 'http://127.0.0.1').pathname);
    const sample = match && cases.get(match[1]);
    if (!sample || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const protocol = match[2].startsWith('messages') ? 'anthropic' : 'openai';
    let writer;
    let row;
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    const timer = setTimeout(() => controller.abort(), 150_000);
    try {
      const buffers = []; let length = 0;
      for await (const chunk of req) { length += chunk.length; if (length > 4 * 1024 * 1024) throw new Error('Oversized benchmark request'); buffers.push(chunk); }
      const incoming = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      if (match[2].endsWith('/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 100 })); return; }
      const translated = protocol === 'anthropic' ? anthropicToOpenAI(incoming) : incoming;
      const body = normalizePayload(translated, sample.scenario, options);
      row = { index: sample.requests.length + 1, protocol, receivedAt: performance.now(), incoming: summarizePayload(translated), final: summarizePayload(body), rawInputEffort: incoming.output_config?.effort ?? incoming.reasoning_effort ?? null,
        rawInputThinkingType: incoming.thinking?.type ?? null, incomingToolResults: translated.messages.filter(message => message.role === 'tool').length,
        fixtureReturned: translated.messages.some(message => message.role === 'tool' && textOf(message.content).includes(FIXTURE_MARKER)), outputCharacters: 0, thinkingCharacters: 0, toolCalls: [], usage: null, finishReason: null };
      sample.requests.push(row);
      let chunks;
      if (options.real) {
        if (realRequests >= options.budget) { row.error = { kind: 'request_budget_exhausted' }; res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Benchmark request budget exhausted.' } })); return; }
        realRequests++; row.realRequestNumber = realRequests;
        row.upstreamStartedAt = performance.now();
        const upstream = await upstreamFetch(`${options.baseUrl.replace(/\/$/, '')}/chat/completions`, { method: 'POST', dispatcher, signal: controller.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${options.credential}`, 'user-agent': 'pi-web-latency-benchmark/1' }, body: JSON.stringify(body) });
        row.headersAt = performance.now(); row.httpStatus = upstream.status;
        if (!upstream.ok) { await upstream.body?.cancel(); row.error = { kind: 'upstream_http', status: upstream.status }; res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'api_error', message: `Benchmark upstream HTTP ${upstream.status}.` } })); return; }
        chunks = parseSSE(upstream, row);
      } else {
        row.upstreamStartedAt = performance.now(); row.headersAt = performance.now(); row.httpStatus = 200;
        chunks = mockChunks(body, sample);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.flushHeaders();
      if (protocol === 'anthropic') { writer = anthropicWriter(res, body.model); writer.start(); }
      for await (const chunk of chunks) {
        const now = performance.now(); row.firstEventAt ??= now; row.responseModel = chunk.model ?? row.responseModel;
        if (chunk.usage) row.usage = usageOf(chunk.usage);
        for (const choice of chunk.choices ?? []) {
          if (choice.finish_reason) row.finishReason = choice.finish_reason;
          const delta = choice.delta ?? {};
          if (delta.content) { row.firstTextAt ??= now; row.outputCharacters += delta.content.length; }
          const thinking = delta.reasoning_content ?? delta.reasoning;
          if (thinking) { row.firstThinkingAt ??= now; row.thinkingCharacters += thinking.length; }
          for (const call of delta.tool_calls ?? []) if (call.function?.name) row.toolCalls.push(call.function.name);
        }
        if (writer) writer.chunk(chunk); else res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      row.upstreamDoneAt = performance.now();
      if (!row.finishReason) throw new Error('No finish reason');
      if (writer) writer.end(row.finishReason, row.usage); else res.end('data: [DONE]\n\n');
      row.sentDoneAt = performance.now();
    } catch (error) {
      if (row) row.error = safeError(error);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'api_error', message: 'Benchmark transport failed; see sanitized metrics.' } }));
      else if (!res.destroyed) { if (writer) writer.error(); else res.end('data: {"error":{"message":"Benchmark transport failed"}}\n\n'); }
    } finally { clearTimeout(timer); if (row) row.closedAt = performance.now(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    register(sample) { assert.ok(!cases.has(sample.id)); cases.set(sample.id, sample); return `${origin}/case/${sample.id}/v1`; },
    get realRequests() { return realRequests; },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await dispatcher.close(); },
  };
}
