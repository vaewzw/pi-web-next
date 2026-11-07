/** Verify configured GPT-6 Astra max effort through browser → real pi RPC → strict local Responses API.
 * Build first, then: node --import tsx scripts/check-max-thinking.mjs
 * Copies only model metadata; never uses live provider URLs or credentials.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';

const config = JSON.parse(await readFile(join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent'), 'models.json'), 'utf8'));
const models = Object.values(config.providers).flatMap(provider => (provider.models || [])
  .filter(model => model.id === 'gpt-6-astra' && (model.api || provider.api) === 'openai-responses')
  .map(model => ({ id: model.id, reasoning: model.reasoning, thinkingLevelMap: model.thinkingLevelMap })));
assert.ok(models.length, 'Expected configured GPT-6 Astra models');
for (const model of models) assert.equal(model.thinkingLevelMap?.max, 'max');
console.log(`PASS ${models.length} configured GPT-6 Astra models map max to max`);
const root = await mkdtemp(join(tmpdir(), 'pi-max-'));
const agentDir = join(root, 'agent');
const cwd = join(root, 'workspace');
await Promise.all([mkdir(agentDir), mkdir(cwd)]);
const requests = [];
let registry, web, browser;
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/responses');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const effort = body.reasoning?.effort;
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_value', param: 'reasoning.effort', message: `Invalid value: '${effort}'` } }));
      return;
    }
    requests.push({ model: body.model, effort });
    const response = { id: `resp_${requests.length}`, object: 'response', model: body.model, created_at: 1 };
    const message = { id: 'msg_max', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'MAX_FIXTURE_OK', annotations: [] }] };
    let sequence = 0;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
    event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } });
    event('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: 'MAX_FIXTURE_OK' });
    event('response.output_item.done', { output_index: 0, item: message });
    event('response.completed', { response: { ...response, status: 'completed', output: [message],
      usage: { input_tokens: 16, output_tokens: 8, total_tokens: 24 } } });
    res.end();
  } catch (error) { res.writeHead(400); res.end(String(error)); }
});
const deadline = setTimeout(() => { console.error('Max check exceeded 55 seconds'); process.exit(2); }, 55_000);
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  const rejected = await fetch(`${baseUrl}/responses`, { method: 'POST', body: JSON.stringify({ reasoning: { effort: 'ultra' } }), signal: AbortSignal.timeout(5000) });
  assert.equal(rejected.status, 400);
  await rejected.text();
  console.log('PASS strict provider rejects ultra with HTTP 400');
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl, api: 'openai-responses', apiKey: 'fixture-only', models: [models[0]],
  } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'gpt-6-astra',
    defaultThinkingLevel: 'high', compaction: { enabled: false }, retry: { enabled: false } }));
  const env = Object.assign(Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), {
    PATH: process.env.PATH, TMPDIR: root, PI_OFFLINE: 'true', PI_CODING_AGENT_DIR: agentDir, AWS_EC2_METADATA_DISABLED: 'true',
  });
  registry = new SessionRegistry({ agentDir, env, dataDir: join(root, 'data'), defaultCwd: cwd, listNative: async () => [], prewarmIdle: false });
  web = createWebServer(registry, { staticDir: resolve('dist/web') });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const session = await registry.create({ cwd, name: 'Max regression check' });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${web.address().port}/?session=${session.id}`);
  await page.locator('#thinking-level').click();
  const option = level => page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: new RegExp(`^${level}$`) }) });
  assert.equal(await option('ultra').count(), 0);
  await option('max').click();
  await page.waitForFunction(() => document.querySelector('.thinking-trigger-value')?.textContent === 'max', null, { timeout: 8000 });
  await page.locator('#composer').fill('Reply with MAX_FIXTURE_OK');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('MAX_FIXTURE_OK', { exact: true }).waitFor();
  assert.deepEqual(requests, [{ model: 'gpt-6-astra', effort: 'max' }]);
  console.log('PASS browser max selection sends reasoning.effort=max through real pi RPC and receives reply');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.thinking-trigger-value')?.textContent === 'max', null, { timeout: 8000 });
  console.log('PASS refresh retains max');
} finally {
  await browser?.close();
  await registry?.shutdown();
  if (web) { web.closeAllConnections(); await new Promise(resolve => web.close(resolve)); }
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
  await rm(root, { recursive: true, force: true });
  clearTimeout(deadline);
}
