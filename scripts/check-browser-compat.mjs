/** Real HTTP (not a trustworthy localhost origin) browser compatibility checks.
 * Run after npm run build: node scripts/check-browser-compat.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startMockProvider, createFixtureEnvironment, FIXTURE_ANSWER } from './mock-provider.mjs';
for (const name of ['http_proxy','https_proxy','all_proxy','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']) delete process.env[name];
const project = resolve(fileURLToPath(new URL('..', import.meta.url)));
const artifacts = join(project, 'artifacts/browser-compat');
await mkdir(artifacts, { recursive: true });
const provider = await startMockProvider({ delay: 1 });
const fixture = await createFixtureEnvironment(provider.baseUrl);
const port = await new Promise(done => { const socket = createServer(); socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close(() => done(port)); }); });
const proxy = createHttpServer((req,res)=>{
  const upstream=httpRequest({hostname:'127.0.0.1',port,path:req.url,method:req.method,agent:false,headers:{...req.headers,host:`127.0.0.1:${port}`}},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res)});
  upstream.on('error',()=>{res.writeHead(502);res.end()});req.pipe(upstream);
});
proxy.on('upgrade',(req,socket,head)=>{
  const upstream=connect(port,'127.0.0.1',()=>{
    const headers={...req.headers,host:`127.0.0.1:${port}`};
    upstream.write(`GET ${req.url} HTTP/1.1\r\n`+Object.entries(headers).map(([k,v])=>`${k}: ${v}`).join('\r\n')+'\r\n\r\n');
    if(head.length)upstream.write(head);upstream.pipe(socket);socket.pipe(upstream);
  });upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy());socket.on('close',()=>upstream.destroy());
});
await new Promise(done=>proxy.listen(0,'127.0.0.1',done));
const origin = `http://pi-web-http.test:${proxy.address().port}`;
const server = spawn(process.execPath, ['dist/server/index.js'], { cwd: project, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PI_WEB_TOKEN: '', PI_WEB_ACCESS_TOKEN: '', PI_WEB_ALLOWED_ORIGINS: origin, PI_WEB_DATA_DIR: join(fixture.root, 'web-data'), PI_WEB_DEFAULT_CWD: fixture.cwd, PI_CODING_AGENT_DIR: fixture.agentDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '', browser, page;
server.stdout.on('data', data => { serverLog += data; });
server.stderr.on('data', data => { serverLog += data; });
const report = { checks: [], pageErrors: [] };
const check = text => { report.checks.push(text); console.log(`PASS ${text}`); };
const until = async (fn, description) => { const end = Date.now() + 30000; while (Date.now() < end) { if (await fn()) return; await new Promise(done => setTimeout(done, 100)); } throw Error(`Timed out: ${description}`); };
try {
  await until(async () => { if (server.exitCode !== null) throw Error(serverLog); try { return (await fetch(`http://127.0.0.1:${port}/api/bootstrap`)).ok; } catch { return false; } }, 'server start');
  browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP pi-web-http.test 127.0.0.1', '--no-proxy-server'], ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  page = await browser.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  page.on('response', r => { if(r.status()>=400) console.log('HTTP',r.status(),r.url()) });
  page.on('requestfailed',r=>console.log('REQUEST FAILED',r.url(),r.failure()?.errorText));
  page.on('console',m=>{if(m.type()==='error')console.log('CONSOLE',m.text())});
  const documentResponse=await page.goto(origin); if(!documentResponse.ok()) throw Error(`Document ${documentResponse.status()}: ${JSON.stringify(documentResponse.headers())} ${await documentResponse.text()}`);
  assert.deepEqual(await page.evaluate(() => ({ secure: isSecureContext, clipboard: typeof navigator.clipboard, uuid: typeof crypto.randomUUID })), { secure: false, clipboard: 'undefined', uuid: 'undefined' });
  check('Actual non-loopback HTTP origin has no secure clipboard or randomUUID');
  await page.locator('.new-session-button').click();
  await page.getByLabel('项目目录', { exact: false }).fill(fixture.cwd);
  await page.getByPlaceholder('这次准备做什么？').fill('HTTP 兼容验收');
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.locator('#composer').waitFor();
  await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'connection');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y5sAAAAASUVORK5CYII=', 'base64');
  await page.locator('input[type=file]').setInputFiles(['one', 'two'].map(name => ({ name: `${name}.png`, mimeType: 'image/png', buffer: png })));
  await until(async () => await page.locator('.attachments img').count() === 2, 'HTTP image attachments');
  await page.getByRole('button', { name: '移除 one.png', exact: true }).click();
  assert.equal(await page.locator('.attachments img').count(), 1);
  await page.getByRole('button', { name: '移除 two.png', exact: true }).click();
  check('HTTP image attachments receive distinct IDs and can be individually removed');
  // Old browsers missing crypto entirely still receive distinct local UI identities.
  await page.evaluate(() => Object.defineProperty(window, 'crypto', { configurable: true, value: undefined }));
  await page.locator('input[type=file]').setInputFiles(['legacy-one', 'legacy-two'].map(name => ({ name: `${name}.png`, mimeType: 'image/png', buffer: png })));
  await until(async () => await page.locator('.attachments img').count() === 2, 'legacy image attachments');
  await page.getByRole('button', { name: '移除 legacy-one.png', exact: true }).click();
  assert.equal(await page.locator('.attachments img').count(), 1);
  await page.getByRole('button', { name: '移除 legacy-two.png', exact: true }).click();
  check('Attachment fallback also works without browser crypto');
  await page.locator('#composer').fill('读取 FIXTURE.md');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.locator('.markdown').filter({ hasText: FIXTURE_ANSWER }).last().waitFor({ timeout: 30000 });
  const copy = page.getByRole('button', { name: '复制', exact: true }).last();
  await copy.click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  check('Real execCommand copy succeeds on HTTP with visible confirmation');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new DOMException('Denied', 'NotAllowedError'); } } }));
  await page.locator('button[title="复制回复"]').last().click();
  await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
  check('Denied modern clipboard permission falls back to legacy copy');
  const preserved = await page.evaluate(async () => {
    const composer = document.querySelector('#composer');
    composer.focus();
    const text = document.querySelector('.markdown p').firstChild;
    const selection = getSelection();
    selection.setBaseAndExtent(text, Math.min(8, text.length), text, 1);
    const before = { text: selection.toString(), anchor: selection.anchorOffset, focus: selection.focusOffset };
    document.querySelector('button[title="复制回复"]').click();
    await new Promise(done => setTimeout(done, 0));
    return { before, after: { text: selection.toString(), anchor: selection.anchorOffset, focus: selection.focusOffset }, focus: document.activeElement === composer };
  });
  assert.deepEqual(preserved.before, preserved.after);
  assert.equal(preserved.focus, true);
  check('Copy preserves focus and backward document selection');
  await page.locator('#composer').fill('preserve input selection');
  const inputSelection = await page.evaluate(async () => {
    getSelection().removeAllRanges();
    const composer = document.querySelector('#composer');
    composer.focus();
    composer.setSelectionRange(2, 8, 'backward');
    document.querySelector('button[title="复制回复"]').click();
    await new Promise(done => setTimeout(done, 0));
    return { start: composer.selectionStart, end: composer.selectionEnd, direction: composer.selectionDirection, focus: document.activeElement === composer };
  });
  assert.deepEqual(inputSelection, { start: 2, end: 8, direction: 'backward', focus: true });
  check('Copy preserves the composer input selection and its direction');
  await page.evaluate(() => { document.execCommand = () => false; getSelection().removeAllRanges(); });
  await page.locator('button[title="复制回复"]').last().click();
  const manual = page.getByLabel('手动复制回复');
  await manual.waitFor();
  assert.ok((await manual.inputValue()).includes(FIXTURE_ANSWER));
  await page.getByRole('button', { name: '全选文本', exact: true }).click();
  assert.equal(await manual.evaluate(element => element.selectionEnd - element.selectionStart), (await manual.inputValue()).length);
  await page.getByRole('status').filter({ hasText: '浏览器未允许自动复制' }).waitFor();
  check('Denied automatic copy exposes selectable text and a clear manual-copy instruction');
  await page.evaluate(() => { document.execCommand = () => { throw Error('denied'); }; });
  await page.locator('button[title="复制回复"]').last().click();
  await manual.waitFor();
  assert.equal(report.pageErrors.length, 0);
  await page.screenshot({ path: join(artifacts, 'http-manual-copy.png'), fullPage: true });
  check('Thrown clipboard failure also stays usable without page errors');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
  console.error(error);
  await page?.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  await browser?.close();
  if (server.exitCode === null && server.signalCode === null) { server.kill('SIGTERM'); await new Promise(done => { server.once('exit', done); setTimeout(() => { server.kill('SIGKILL'); done(); }, 5000).unref(); }); }
  proxy.closeAllConnections(); await new Promise(done=>proxy.close(done));
  await provider.close();
  await fixture.cleanup();
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(artifacts, 'server.log'), serverLog);
}
