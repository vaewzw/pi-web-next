/** Build first; run: node --import tsx scripts/check-ultra-thinking.mjs
 * Browser → Web → real pi RPC → loopback Responses API. No real credentials.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-ultra-'));
const agentDir = join(root, 'agent');
const cwd = join(root, 'workspace');
const artifacts = resolve('artifacts/ultra-thinking');
await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(artifacts, { recursive: true })]);
const report = { checks: [], requests: [], pageErrors: [] };
const check = text => { report.checks.push(text); console.log(`PASS ${text}`); };
let registry, web, browser;
const provider = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/responses');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    report.requests.push({ model: body.model, effort: body.reasoning?.effort });
    const response = { id: `resp_${report.requests.length}`, object: 'response', model: body.model, created_at: 1 };
    const message = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'ULTRA_FIXTURE_OK', annotations: [] }] };
    let sequence = 0;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
    event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    event('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } });
    event('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: 'ULTRA_FIXTURE_OK' });
    event('response.output_item.done', { output_index: 0, item: message });
    event('response.completed', { response: { ...response, status: 'completed', output: [message],
      usage: { input_tokens: 16, output_tokens: 8, total_tokens: 24 } } });
    res.end();
  } catch (error) { res.writeHead(400); res.end(String(error)); }
});
const deadline = setTimeout(() => { console.error('Ultra check exceeded 55 seconds'); process.exit(2); }, 55_000);
try {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: 'openai-responses', apiKey: 'fixture-only',
    models: [
      { id: 'gpt-6-astra', reasoning: true, thinkingLevelMap: { max: 'ultra' }, contextWindow: 131072, maxTokens: 8192 },
      { id: 'standard-max', reasoning: true, thinkingLevelMap: { max: 'max' }, contextWindow: 131072, maxTokens: 8192 },
      { id: 'standard-high', reasoning: true, contextWindow: 131072, maxTokens: 8192 },
    ],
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
  const session = await registry.create({ cwd, name: 'Ultra 本地验证' });
  const origin = `http://127.0.0.1:${web.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  const trigger = page.locator('#thinking-level');
  const option = level => page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: new RegExp(`^${level}$`) }) });
  const waitLevel = level => page.waitForFunction(level => document.querySelector('.thinking-trigger-value')?.textContent === level, level, { timeout: 8000 });
  await trigger.click();
  assert.equal(await option('ultra').count(), 1);
  assert.equal(await option('max').count(), 0);
  await option('ultra').click();
  await waitLevel('ultra');
  assert.equal((await registry.detail(session.id)).snapshot.state.native.thinkingLevel, 'max');
  check('Menu shows ultra and selects native max');
  await page.locator('#composer').fill('Reply with ULTRA_FIXTURE_OK');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('ULTRA_FIXTURE_OK', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#thinking-level')?.disabled, null, { timeout: 8000 });
  assert.deepEqual(report.requests, [{ model: 'gpt-6-astra', effort: 'ultra' }]);
  check('Real pi Responses request sends reasoning.effort=ultra');
  await page.reload();
  await waitLevel('ultra');
  check('Refresh retains ultra');
  await trigger.click();
  await option('high').click();
  await waitLevel('high');
  await page.locator('#composer').fill('/thinking ultra');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await waitLevel('ultra');
  assert.equal(report.requests.length, 1);
  check('/thinking ultra selects max locally without sending a prompt');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await trigger.click();
    await option('ultra').scrollIntoViewIfNeeded();
    assert.equal(await option('ultra').getAttribute('aria-checked'), 'true');
    const box = await page.locator('#thinking-menu').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0);
    await page.screenshot({ path: join(artifacts, `${width}.png`) });
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate(e => document.activeElement === e), true);
  }
  check('Desktop and 390/320px menus fit; selected state and Escape focus work');
  for (const modelId of ['standard-max', 'standard-high', 'gpt-6-astra']) {
    await registry.command(session.id, { type: 'set_model', provider: 'fixture', modelId });
    await page.reload();
    await trigger.click();
    assert.equal(await option('ultra').count(), modelId === 'gpt-6-astra' ? 1 : 0);
    assert.equal(await option('max').count(), modelId === 'standard-max' ? 1 : 0);
    await page.keyboard.press('Escape');
  }
  await waitLevel('ultra');
  check('Model switches respect capabilities; ordinary max stays max; returning restores ultra');
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  console.error(error);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await browser?.close();
  await registry?.shutdown();
  if (web) { web.closeAllConnections(); await new Promise(resolve => web.close(resolve)); }
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
