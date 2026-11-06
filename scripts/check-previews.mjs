/** Build first, then: node --import tsx scripts/check-previews.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-preview-browser-'));
const artifacts = resolve('artifacts/previews');
await mkdir(artifacts, { recursive: true });
const processes = [];
// Prewarming would create extra mock processes, so processes[1] would not be session B's.
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], prewarmLimit: 0, processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
let call = 0;
async function write(rpc, path, content) {
  await writeFile(path, content);
  const toolCallId = `write-${++call}`;
  rpc.nativeEvent({ type: 'tool_execution_start', toolCallId, toolName: 'write', args: { path, content } });
  rpc.nativeEvent({ type: 'tool_execution_end', toolCallId, toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'Saved' }] } });
}
async function generate(rpc, outputCwd, label, color) {
  await write(rpc, join(outputCwd, 'style.css'), `h1 { color: ${color}; }`);
  await write(rpc, join(outputCwd, 'app.js'), `document.querySelector('#script').textContent = '${label} JavaScript'; try { parent.document.body.dataset.previewLeaked = 'yes'; } catch { document.body.dataset.isolated = 'yes'; }`);
  await write(rpc, join(outputCwd, 'index.html'), `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>${label} page</h1><p id="script"></p><script src="app.js"></script></body></html>`);
}
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: 'Preview session A' });
  const b = await registry.create({ cwd: root, name: 'Preview session B' });
  const outputA = (await registry.detail(a.id)).session.outputCwd;
  const outputB = (await registry.detail(b.id)).session.outputCwd;
  assert.ok(outputA); assert.ok(outputB); assert.notEqual(outputA, outputB);
  assert.equal((await registry.detail(a.id)).session.cwd, root);
  assert.equal((await registry.detail(b.id)).session.cwd, root);
  check('Sessions share the original project and have distinct output directories');
  await generate(processes[0], outputA, 'A', 'rgb(200, 0, 0)');
  const original = (await registry.previews(a.id)).previews[0];
  assert.ok(original);
  await generate(processes[1], outputB, 'B', 'rgb(0, 0, 200)');
  browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  async function open(session, label, color) {
    await page.goto(`${origin}/?session=${session.id}`);
    await page.getByRole('button', { name: '网页预览', exact: true }).click();
    const iframe = page.locator('iframe.preview-frame');
    await iframe.waitFor();
    const frame = page.frameLocator('iframe.preview-frame');
    await frame.getByText(`${label} JavaScript`, { exact: true }).waitFor();
    assert.equal(await frame.locator('h1').innerText(), `${label} page`);
    assert.equal(await frame.locator('h1').evaluate(el => getComputedStyle(el).color), color);
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await frame.locator('body').getAttribute('data-isolated'), 'yes');
    assert.equal(await page.locator('body').getAttribute('data-preview-leaked'), null);
    await page.screenshot({ path: join(artifacts, `session-${label}.png`) });
  }
  await open(a, 'A', 'rgb(200, 0, 0)');
  await open(b, 'B', 'rgb(0, 0, 200)');
  await open(a, 'A', 'rgb(200, 0, 0)');
  check('A → B → A previews retain each session HTML, CSS and JavaScript with identical filenames in separate output directories');
  check('Preview scripts execute in sandbox and cannot access parent document');
  await generate(processes[0], outputA, 'A2', 'rgb(0, 150, 0)');
  await open(a, 'A2', 'rgb(0, 150, 0)');
  assert.match(await (await fetch(origin + original.url)).text(), /A page/);
  assert.equal((await fetch(origin + original.url.replace(a.id, b.id))).status, 404);
  check('Regeneration updates current preview while old snapshot stays immutable; wrong-session URL returns 404');
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  let intercepted;
  const requested = new Promise(resolve => { intercepted = resolve; });
  await page.route(`**/api/sessions/${a.id}/previews`, async route => {
    const response = await route.fetch(); intercepted(); await delayed;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.getByRole('button', { name: '网页预览', exact: true }).click();
  await requested;
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.locator('.session-item').filter({ hasText: 'Preview session B' }).click();
  await page.getByRole('button', { name: '网页预览', exact: true }).click();
  release();
  await page.frameLocator('iframe.preview-frame').getByText('B JavaScript', { exact: true }).waitFor();
  assert.equal(await page.frameLocator('iframe.preview-frame').locator('h1').innerText(), 'B page');
  assert.match(await page.locator('.preview-session').innerText(), /Preview session B/);
  check('Delayed session A response cannot overwrite session B after an in-app switch');
  assert.deepEqual(report.pageErrors, []);
  check('No browser page errors');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
