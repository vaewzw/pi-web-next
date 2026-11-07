/** Browser → Web → unmodified native Pi → loopback API image regression.
 * Run after npm run build: node --import tsx scripts/check-image-input.mjs
 * Disposable agent config; never reads real provider credentials or calls real models.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { resolvePiCli } from '../server/rpc-process.ts';
import { splitAttachedFiles } from '../shared/attachments.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-web-image-input-'));
const artifacts = new URL('../artifacts/image-input/', import.meta.url);
await mkdir(artifacts, { recursive: true });
const requests = [], checks = [], pageErrors = [];
const check = text => { checks.push(text); console.log(`PASS ${text}`); };
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y5sAAAAASUVORK5CYII=' };
let provider, registry, web, browser, page;
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => { if (!server) return resolve(); server.closeAllConnections(); server.close(resolve); });
const until = async (fn, description) => {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error(`Timed out: ${description}`);
};
try {
  provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, body });
    const answer = `IMAGE_INPUT_OK_${requests.length}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const data = event => res.write(`data: ${JSON.stringify(event)}\n\n`);
    if (req.url === '/v1/responses') {
      const response = { id: `resp_image_${requests.length}`, object: 'response', model: body.model, created_at: 1 };
      const message = { id: 'msg_image', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] };
      data({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } });
      data({ type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } });
      data({ type: 'response.output_text.delta', output_index: 0, item_id: message.id, content_index: 0, delta: answer });
      data({ type: 'response.output_item.done', output_index: 0, item: message });
      data({ type: 'response.completed', response: { ...response, status: 'completed', output: [message], usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 } } });
    } else {
      const chunk = (delta, finish_reason = null) => data({ id: 'chat_image', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }] });
      chunk({ role: 'assistant', content: answer }); chunk({}, 'stop');
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });
  const upstream = await listen(provider);
  const agentDir = join(root, 'agent'), cwd = join(root, 'workspace');
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: upstream + '/v1', api: 'openai-responses', apiKey: 'fixture-only',
    models: [
      { id: 'text-only', name: 'Text fixture', maxTokens: 256 },
      { id: 'vision-responses', name: 'Vision responses fixture', input: ['text', 'image'], maxTokens: 256 },
      { id: 'vision-chat', name: 'Vision chat fixture', api: 'openai-completions', input: ['text', 'image'], maxTokens: 256 },
    ],
  } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'text-only', compaction: { enabled: false }, retry: { enabled: false } }));
  const env = Object.assign(Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), { PATH: process.env.PATH, PI_OFFLINE: 'true', HOME: root });
  registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: cwd, agentDir, cliPath: resolvePiCli(''), env, prewarmIdle: false, prewarmLimit: 0 });
  web = createWebServer(registry);
  const origin = await listen(web);
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin);
  await page.locator('.new-session-button').click();
  await page.getByLabel('项目目录', { exact: false }).fill(cwd);
  await page.getByPlaceholder('这次准备做什么？').fill('图片上传验收');
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.locator('#composer').waitFor();
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'WebSocket ready');
  const id = new URL(page.url()).searchParams.get('session');
  assert.ok(id);
  const upload = () => page.locator('input[type=file]').setInputFiles({ name: 'probe.png', mimeType: image.mimeType, buffer: Buffer.from(image.data, 'base64') });
  await upload();
  await page.getByRole('status').filter({ hasText: '当前模型未声明支持图片' }).waitFor();
  await page.locator('#composer').fill('保留这条图片草稿');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('当前模型未声明支持图片输入，消息尚未发送。', { exact: false }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), '保留这条图片草稿');
  assert.equal(await page.locator('.attachments img').count(), 1);
  assert.equal(requests.length, 0);
  check('Text-only model is rejected before upstream; browser retains draft and image');
  await page.screenshot({ path: new URL('blocked-desktop.png', artifacts).pathname });

  for (const type of ['prompt', 'steer', 'follow_up']) {
    const response = await fetch(`${origin}/api/sessions/${id}/command`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type, message: 'bypass browser', images: [image] }) });
    assert.equal(response.status, 400, type);
    assert.match((await response.json()).error, /消息尚未发送/);
  }
  assert.equal(requests.length, 0);
  check('Direct API prompt, steer, and follow_up cannot silently drop images');

  await page.getByRole('button', { name: '选择支持图片的模型', exact: true }).click();
  const visionButton = page.locator('.model-option').filter({ hasText: 'Vision responses fixture' });
  assert.match(await visionButton.innerText(), /支持图片/);
  assert.match(await page.locator('.model-option').filter({ hasText: 'Text fixture' }).innerText(), /仅文本/);
  await visionButton.click();
  await until(async () => await page.getByRole('status').filter({ hasText: '当前模型未声明支持图片' }).count() === 0, 'vision selected');
  assert.equal(await page.locator('.attachments img').count(), 1);
  await page.locator('#composer').fill(''); // Images-only prompts must work too.
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('IMAGE_INPUT_OK_1', { exact: true }).waitFor();
  const responses = requests[0];
  assert.equal(responses.url, '/v1/responses');
  const user = responses.body.input.findLast(item => item.role === 'user');
  assert.equal(user.content.find(block => block.type === 'input_image').image_url, `data:${image.mimeType};base64,${image.data}`);
  assert.equal(JSON.stringify(responses.body).includes('image omitted'), false);
  assert.equal(await page.locator('.attachments img').count(), 0);
  check('Image-only browser message reaches native Responses input_image with identical bytes');

  await page.reload();
  await page.locator('#composer').waitFor();
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'reconnected');
  await page.locator('.message-user .message-image').waitFor();
  assert.equal(await page.locator('.message-user .message-image').getAttribute('src'), `data:${image.mimeType};base64,${image.data}`);
  check('Uploaded image remains in native history after browser reload');

  await page.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.locator('.model-option').filter({ hasText: 'Vision chat fixture' }).click();
  await upload();
  await page.locator('#composer').fill('检查第二张图片');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('IMAGE_INPUT_OK_2', { exact: true }).waitFor();
  const chat = requests[1];
  assert.equal(chat.url, '/v1/chat/completions');
  const lastUser = chat.body.messages.findLast(item => item.role === 'user');
  assert.equal(lastUser.content.find(block => block.type === 'image_url').image_url.url, `data:${image.mimeType};base64,${image.data}`);
  assert.equal(lastUser.content.filter(block => block.type === 'text').map(block => block.text).join(''), '检查第二张图片', JSON.stringify(lastUser.content));
  check('Text + image reaches native Chat Completions image_url with identical bytes');
  await page.screenshot({ path: new URL('success-desktop.png', artifacts).pathname });

  await page.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.locator('.model-option').filter({ hasText: 'Text fixture' }).click();
  await upload();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('status').filter({ hasText: '当前模型未声明支持图片' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: new URL('blocked-mobile.png', artifacts).pathname });
  await page.getByRole('button', { name: '移除 probe.png', exact: true }).click();
  await page.locator('#composer').fill('text only still works');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('IMAGE_INPUT_OK_3', { exact: true }).waitFor();
  check('Mobile capability warning fits; text-only requests still work after removing image');

  const configFile = join(agentDir, 'models.json');
  const updated = JSON.parse(await readFile(configFile, 'utf8'));
  updated.providers.fixture.models[0].input = ['text', 'image'];
  await writeFile(configFile, JSON.stringify(updated));
  await until(async () => {
    const state = await registry.command(id, { type: 'get_state' });
    return state.data.model.input.includes('image');
  }, 'native watcher applies new input capability');
  await upload();
  await page.locator('#composer').fill('image after config reload');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('IMAGE_INPUT_OK_4', { exact: true }).waitFor();
  const reloadedUser = requests[3].body.input.findLast(item => item.role === 'user');
  assert.equal(reloadedUser.content.find(block => block.type === 'input_image').image_url, `data:${image.mimeType};base64,${image.data}`);
  check('models.json input capability hot-reloads into the selected native model without restarting session');

  for (const message of ['请查看上传的文件', '']) {
    const filename = '原生文件验收.txt';
    const contents = 'Native file upload bytes: 中文内容。';
    await page.locator('input[type=file]').setInputFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(contents) });
    await page.locator('.attachment-ready').waitFor();
    await page.locator('#composer').fill(message);
    const requestCount = requests.length;
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByText(`IMAGE_INPUT_OK_${requestCount + 1}`, { exact: true }).waitFor();
    const latestUser = requests.at(-1).body.input.findLast(item => item.role === 'user');
    const text = latestUser.content.filter(block => block.type === 'input_text').map(block => block.text).join('');
    const attached = splitAttachedFiles(text);
    assert.equal(attached.text, message);
    assert.equal(attached.files[0].name, filename);
    assert.equal(await readFile(attached.files[0].path, 'utf8'), contents);
    await page.reload();
    await page.locator('#composer').waitFor();
    await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'file history reconnected');
    await page.getByRole('link', { name: `下载 ${filename}`, exact: true }).last().waitFor();
  }
  check('Files with text and file-only prompts reach unmodified native Pi and the provider; native history restores download cards');
  assert.deepEqual(pageErrors, []);
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  checks.push(`FAIL ${error.message}`);
  await page?.screenshot({ path: new URL('failure.png', artifacts).pathname }).catch(() => {});
} finally {
  await browser?.close();
  await registry?.shutdown();
  await close(web);
  await close(provider);
  await rm(root, { recursive: true, force: true });
  await writeFile(new URL('report.json', artifacts), JSON.stringify({ checks, pageErrors, upstreamRequests: requests.length }, null, 2));
}
