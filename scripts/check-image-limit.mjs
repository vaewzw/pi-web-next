/** Native RPC -> loopback Responses API: enforce a 1 MiB gateway image limit.
 * Run: node --import tsx scripts/check-image-limit.mjs
 * Synthetic images and isolated config only; never contacts the real gateway. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRpcProcess, resolvePiCli } from '../server/rpc-process.ts';
import { LIMITED_IMAGE_PROVIDER, MAX_MODEL_IMAGE_BYTES } from './pi-image-limit.ts';
import { noisePng } from '../test/helpers/noise-image.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-web-image-limit-'));
const agentDir = join(root, 'agent'), cwd = join(root, 'workspace');
const upload = noisePng(), toolImage = noisePng(1800, 1400);
const requests = [], failures = [], events = [];
let rpc;
const collectImages = value => {
  if (Array.isArray(value)) return value.flatMap(collectImages);
  if (!value || typeof value !== 'object') return [];
  if (value.type === 'input_image') return [value.image_url];
  return Object.values(value).flatMap(collectImages);
};
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/v1/responses');
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const images = collectImages(body);
    const sizes = images.map(url => Buffer.byteLength(url.split(',')[1], 'base64'));
    requests.push({ sizes });
    assert.ok(sizes.length > 0);
    if (sizes.some(size => size > MAX_MODEL_IMAGE_BYTES)) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'model rejects images larger than 1048576 bytes' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const data = event => response.write(`data: ${JSON.stringify(event)}\n\n`);
    const base = { id: `resp_limit_${requests.length}`, object: 'response', model: body.model, created_at: 1 };
    const item = requests.length === 1
      ? { id: 'fc_image', type: 'function_call', call_id: 'call_read_image', name: 'read', arguments: JSON.stringify({ path: join(cwd, 'large.png') }), status: 'completed' }
      : { id: `msg_${requests.length}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'IMAGE_LIMIT_OK', annotations: [] }] };
    data({ type: 'response.created', response: { ...base, status: 'in_progress', output: [] } });
    data({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : { arguments: '' }) } });
    if (item.type === 'message') data({ type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: 'IMAGE_LIMIT_OK' });
    else data({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments });
    data({ type: 'response.output_item.done', output_index: 0, item });
    data({ type: 'response.completed', response: { ...base, status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } } });
    response.end();
  } catch (error) { failures.push(error.message); response.end(); }
});

async function prompt(command) {
  let timer, onEvent;
  const settled = new Promise((resolve, reject) => {
    onEvent = event => { if (event.type === 'agent_settled') resolve(); };
    rpc.on('event', onEvent);
    timer = setTimeout(() => reject(new Error('Image fixture did not settle within 30 seconds')), 30000);
  });
  try {
    await Promise.all([rpc.request(command), settled]);
    const messages = (await rpc.request({ type: 'get_messages' })).data.messages;
    assert.equal(messages.at(-1).stopReason, 'stop', messages.at(-1).errorMessage);
    assert.match(JSON.stringify(messages.at(-1).content), /IMAGE_LIMIT_OK/);
    return messages;
  } finally { clearTimeout(timer); rpc.off('event', onEvent); }
}

try {
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await writeFile(join(cwd, 'large.png'), toolImage);
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { [LIMITED_IMAGE_PROVIDER]: {
    api: 'openai-responses', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture-only',
    models: [{ id: 'gpt-6-astra', reasoning: false, input: ['text', 'image'], contextWindow: 32768, maxTokens: 256 }],
  } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: LIMITED_IMAGE_PROVIDER, defaultModel: 'gpt-6-astra', compaction: { enabled: false }, retry: { enabled: false } }));
  const env = Object.assign(Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), {
    PATH: process.env.PATH, TMPDIR: root, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true',
  });
  const start = async sessionFile => {
    rpc = new PiRpcProcess({ cwd, agentDir, sessionFile, cliPath: resolvePiCli(''), env, startupTimeoutMs: 15000 });
    rpc.on('event', event => events.push(event));
    await rpc.start();
  };
  await start();
  const messages = await prompt({ type: 'prompt', message: 'Read large.png and check the attached image.', images: [{ type: 'image', data: upload.toString('base64'), mimeType: 'image/png' }] });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].sizes.length, 1);
  assert.equal(requests[1].sizes.length, 2, 'tool image must reach the next request');
  const storedUpload = messages.find(message => message.role === 'user').content.find(part => part.type === 'image');
  assert.equal(storedUpload.data, upload.toString('base64'));
  const storedTool = messages.find(message => message.role === 'toolResult').content.find(part => part.type === 'image');
  assert.ok(Buffer.byteLength(storedTool.data, 'base64') > MAX_MODEL_IMAGE_BYTES, 'fixture must exercise tool-result compression');
  const state = (await rpc.request({ type: 'get_state' })).data;
  assert.ok(state.sessionFile);
  await rpc.close();
  await start(state.sessionFile);
  await prompt({ type: 'prompt', message: 'Continue using the images already in the history.' });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].sizes.length, 2);
  const persisted = (await readFile(state.sessionFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const persistedUpload = persisted.find(entry => entry.message?.role === 'user').message.content.find(part => part.type === 'image');
  assert.equal(persistedUpload.data, upload.toString('base64'));
  assert.equal(events.some(event => event.type === 'extension_error'), false);
  assert.deepEqual(failures, []);
  console.log(JSON.stringify({ ok: true, uploadBytes: upload.length, storedToolBytes: Buffer.byteLength(storedTool.data, 'base64'), requests, restoredHistory: true, originalPreserved: true }));
} finally {
  await rpc?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
