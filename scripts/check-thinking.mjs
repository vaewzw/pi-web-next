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
const artifacts = resolve('artifacts/thinking');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
let call = 0;
async function write(rpc, path, content) {
  await writeFile(join(root, path), content);
  const toolCallId = `write-${++call}`;
  rpc.nativeEvent({ type: 'tool_execution_start', toolCallId, toolName: 'write', args: { path, content } });
  rpc.nativeEvent({ type: 'tool_execution_end', toolCallId, toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'Saved' }] } });
}
async function generate(rpc, label, color) {
  await write(rpc, 'style.css', `h1 { color: ${color}; }`);
  await write(rpc, 'app.js', `document.querySelector('#script').textContent = '${label} JavaScript'; try { parent.document.body.dataset.previewLeaked = 'yes'; } catch { document.body.dataset.isolated = 'yes'; }`);
  await write(rpc, 'index.html', `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>${label} page</h1><p id="script"></p><script src="app.js"></script></body></html>`);
}
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = await registry.create({ cwd: root, name: '推理强度样式验证' });
  assert.equal((await registry.detail(a.id)).snapshot.state.native.thinkingLevel, 'high');
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage({ viewport: {width:1440,height:1000} });
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${a.id}`);
  const trigger=page.locator('#thinking-level');
  await trigger.waitFor();
  assert.match(await trigger.innerText(), /high/);
  await trigger.click();
  const high=page.getByRole('menuitemradio').filter({has:page.locator('code',{hasText:/^high$/})});
  assert.equal(await high.getAttribute('aria-checked'),'true');
  await page.screenshot({path:join(artifacts,'desktop.png')});
  const settingsReads = [];
  page.on('request', request => { if (request.method() === 'GET' && request.url().includes(`/api/sessions/${a.id}`)) settingsReads.push(request.url()); });
  const metadataResponse = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${a.id}/metadata`));
  await page.getByRole('menuitemradio').filter({has:page.locator('code',{hasText:/^low$/})}).click();
  const metadata = await (await metadataResponse).json();
  assert.equal(Object.hasOwn(metadata, 'snapshot'), false);
  assert.equal(settingsReads.some(url => new URL(url).pathname === `/api/sessions/${a.id}`), false);
  check('Changing thinking level refreshes metadata without downloading conversation history');
  await page.waitForFunction(()=>document.querySelector('#thinking-level')?.textContent.includes('low'));
  assert.equal((await registry.detail(a.id)).snapshot.state.native.thinkingLevel,'low');
  check('New session high default and selecting low updates native state');
  await trigger.click(); await page.keyboard.press('Escape');
  assert.equal(await trigger.getAttribute('aria-expanded'),'false');
  assert.equal(await trigger.evaluate(e=>document.activeElement===e),true);
  check('Escape closes menu and returns focus');
  await page.setViewportSize({width:390,height:844});
  await trigger.click();
  const box=await page.locator('#thinking-menu').boundingBox();
  assert.ok(box && box.x>=0 && box.x+box.width<=390,JSON.stringify(box));
  await page.screenshot({path:join(artifacts,'mobile.png')});
  await page.getByRole('menuitemradio').filter({has:page.locator('code',{hasText:/^high$/})}).click();
  await page.waitForFunction(()=>document.querySelector('#thinking-level')?.textContent.includes('high'));
  check('Mobile menu stays in viewport and selects high');
  assert.deepEqual(report.pageErrors,[]);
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
