/** Build first: node --import tsx scripts/check-file-upload.mjs */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createWebServer } from '../server/http.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';
import { splitAttachedFiles } from '../shared/attachments.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-file-upload-browser-'));
const artifacts = resolve('artifacts/file-upload');
await mkdir(artifacts, { recursive: true });
const processes = [];
class UploadPi extends MockPi {
  async request(command) {
    const response = await super.request(command);
    if (command.type === 'prompt') {
      const message = { role: 'user', timestamp: Date.now(), content: [{ type: 'text', text: command.message }, ...(command.images || [])] };
      this.messages.push(message);
      this.nativeEvent({ type: 'message_end', message });
      this.native.isStreaming = false;
      this.nativeEvent({ type: 'agent_settled' });
    }
    return response;
  }
}
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, prewarmIdle: false, prewarmLimit: 0,
  listNative: async () => [], processFactory: options => { const pi = new UploadPi(options); pi.native.model.input = ['text', 'image']; processes.push(pi); return pi; } });
const server = createWebServer(registry);
const report = { checks: [], layouts: [], pageErrors: [], visualReview: 'Screenshots captured; this model cannot inspect image pixels. Layout and computed styles checked in Chromium.' };
const check = text => { report.checks.push(text); console.log('PASS', text); };
let browser, page, releaseUpload;
try {
  const first = await registry.create({ cwd: root, name: '上传验收 A' });
  const second = await registry.create({ cwd: root, name: '上传验收 B' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${first.id}`);
  const ready = async id => page.waitForFunction(id => new URL(location.href).searchParams.get('session') === id && document.querySelector('.connection-indicator')?.textContent.includes('已连接'), id);
  await ready(first.id);
  const choose = file => page.locator('input[type=file]').setInputFiles(file);
  const file = { name: '需求说明-中文.txt', mimeType: 'text/plain', buffer: Buffer.from('上传验收：字节内容保持一致。\nsecond line') };
  let failOnce = true;
  const gate = new Promise(resolve => { releaseUpload = resolve; });
  await page.route('**/uploads?*', async route => {
    if (failOnce) { failOnce = false; await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '测试网络中断，请重试。' }) }); }
    else { await gate; await route.continue(); }
  });
  await choose(file);
  await page.getByRole('button', { name: `重试上传 ${file.name}` }).waitFor();
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true);
  await page.locator('#composer').fill('分析这份文档');
  await page.getByRole('button', { name: `重试上传 ${file.name}` }).click();
  await page.locator('.attachment-uploading').waitFor();
  await page.locator('#composer').press('Enter');
  assert.equal(processes[0].calls.filter(call => call.type === 'prompt').length, 0);
  check('Failure stays visible with retry; uploading blocks both Enter and send');

  await page.locator('.session-item').filter({ hasText: '上传验收 B' }).click(); await ready(second.id);
  assert.equal(await page.locator('.attachment-item').count(), 0);
  releaseUpload();
  await page.locator('.session-item').filter({ hasText: '上传验收 A' }).click(); await ready(first.id);
  await page.locator('.attachment-ready').waitFor();
  assert.equal(await page.locator('#composer').inputValue(), '分析这份文档');
  await page.unroute('**/uploads?*');
  check('In-flight uploads and attachment drafts remain associated with their original session');
  const image = { name: '没有MIME的截图.png', mimeType: '', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y5sAAAAASUVORK5CYII=', 'base64') };
  await choose(image);
  await page.locator('.attachments img').waitFor();
  assert.equal(await page.locator('.attachments img').getAttribute('alt'), image.name);
  const longName = '很长的文件名'.repeat(10) + '.pdf';
  await choose({ name: longName, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-fixture') });
  await page.waitForFunction(() => document.querySelectorAll('.attachment-ready').length === 3);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    const layout = await page.evaluate(() => ({ width: innerWidth, pageWidth: document.documentElement.scrollWidth,
      cards: [...document.querySelectorAll('.attachment-item')].map(element => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, right: rect.right, height: rect.height };
      }),
      actions: [...document.querySelectorAll('.attachment-action')].map(element => ({ width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, position: getComputedStyle(element).position })),
      text: [...document.querySelectorAll('.attachment-name,.attachment-meta')].slice(0, 2).map(element => ({ color: getComputedStyle(element).color, fontSize: getComputedStyle(element).fontSize })) }));
    report.layouts.push(layout);
    assert.equal(layout.pageWidth <= width, true);
    assert.ok(layout.cards.every(card => card.right <= width && card.height >= 64));
    assert.ok(layout.actions.every(action => action.position === 'static'));
    if (width < 760) assert.ok(layout.actions.every(action => action.width >= 44 && action.height >= 44));
    await page.screenshot({ path: join(artifacts, `draft-${width}.png`) });
  }
  check('Mixed files/images, missing image MIME and long names fit desktop and 390/320px mobile with 44px actions');
  await page.getByRole('button', { name: `移除 ${longName}`, exact: true }).click();
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const link = page.getByRole('link', { name: `下载 ${file.name}`, exact: true });
  await link.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.attachment-item').length === 0);
  const native = processes[0].calls.filter(call => call.type === 'prompt').at(-1);
  const parsed = splitAttachedFiles(native.message);
  assert.equal(parsed.text, '分析这份文档');
  assert.equal(parsed.files.length, 1);
  assert.deepEqual(await readFile(parsed.files[0].path), file.buffer);
  assert.equal(native.images[0].mimeType, 'image/png');
  assert.equal(await page.locator('.message-user').innerText().then(text => text.includes('[pi-web-attachments')), false);
  const downloadEvent = page.waitForEvent('download');
  await link.click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), file.name);
  assert.deepEqual(await readFile(await download.path()), file.buffer);
  await page.reload(); await ready(first.id); await link.waitFor();
  assert.equal(await page.locator('.message-user .message-image').count(), 1);
  check('Send reaches Pi with readable paths and image bytes; messages show downloadable files after reload');
  await page.screenshot({ path: join(artifacts, 'sent-mobile.png') });

  await page.locator('.composer').evaluate(element => {
    const transfer = new DataTransfer(); transfer.items.add(new File(['drop-content'], '拖放.json', { type: 'application/json' }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await page.locator('.attachment-ready').waitFor();
  await page.locator('#composer').fill('/new');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByText('请先发送附件，再单独执行斜杠命令。').waitFor();
  assert.equal(await page.locator('.attachment-ready').count(), 1);
  await page.locator('#composer').fill('');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.getByRole('link', { name: '下载 拖放.json', exact: true }).waitFor();
  check('Drag/drop and file-only sending work; slash commands cannot silently discard attachments');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(artifacts, 'sent-desktop.png') });
  assert.deepEqual(report.pageErrors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; console.error(error);
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
} finally {
  releaseUpload?.(); await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
