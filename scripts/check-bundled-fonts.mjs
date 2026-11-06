/** Build first. Verifies actual web-font rendering in mobile Chromium, without a model. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, devices } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-bundled-fonts-'));
const artifacts = resolve('artifacts/bundled-fonts');
const staticDir = resolve(process.env.PI_WEB_FONT_BUILD_DIR || 'dist/web');
await mkdir(artifacts, { recursive: true });
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], prewarmLimit: 0 });
const server = createWebServer(registry, { staticDir });
// Match the Hub's /pinext/ mount and prefix stripping, using isolated local data.
server.prependListener('request', request => { request.url = request.url.replace(/^\/pinext(?=\/)/, ''); });
const report = { checks: [], errors: [], rendered: [], transfers: [], browser: 'Chromium Android emulation' };
const check = name => { report.checks.push(name); console.log('PASS', name); };
let browser;
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/pinext/`;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  const requested = [];
  page.on('request', request => requested.push(request.url()));
  page.on('response', response => {
    if (response.request().resourceType() === 'font') report.transfers.push({ url: new URL(response.url()).pathname, status: response.status(), mime: response.headers()['content-type'], bytes: Number(response.headers()['content-length']) });
  });
  const openSettings = async () => {
    await page.getByRole('button', { name: '打开会话菜单' }).click();
    await page.locator('.sidebar-footer button').click();
    await page.locator('#ui-font').waitFor();
  };
  const ready = async () => {
    await page.getByRole('status').filter({ hasText: '内置字体已就绪' }).waitFor({ timeout: 15000 }).catch(async error => {
      console.error('Font status:', await page.locator('.font-settings').innerText());
      throw error;
    });
  };
  await page.goto(url); await openSettings();
  assert.equal(report.transfers.length, 0);
  assert.ok(!requested.some(value => /\.woff2/.test(value)));
  assert.equal(requested.filter(value => /\.css/.test(value)).length, 1);
  check('System defaults load neither bundled font files nor font stylesheets');
  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
  const renderedFonts = async selector => {
    const { root: document } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: document.nodeId, selector });
    return (await cdp.send('CSS.getPlatformFontsForNode', { nodeId })).fonts;
  };
  for (const [id, expected] of [['noto-sans', /Noto Sans/], ['serif', /Noto Serif/], ['kai', /LXGW WenKai/]]) {
    await page.locator('#ui-font').selectOption(id); await ready();
    await page.evaluate(() => document.fonts.ready);
    const fonts = await renderedFonts('.font-preview p');
    assert.ok(fonts.some(font => font.isCustomFont && expected.test(font.familyName) && font.glyphCount > 0), JSON.stringify(fonts));
    report.rendered.push({ id, fonts });
    // Exercise the 600 weight used for message headings and emphasized text.
    await page.locator('.font-preview p').evaluate(element => { element.style.fontWeight = '600'; });
    await page.evaluate(() => document.fonts.ready);
    const bold = await renderedFonts('.font-preview p');
    assert.ok(bold.some(font => font.isCustomFont && expected.test(font.familyName)));
    await page.locator('.font-preview p').evaluate(element => { element.style.fontWeight = ''; });
    check(`${id}: mobile preview actually renders downloaded regular and emphasized fonts`);
  }
  for (const [id, expected] of [['jetbrains', /JetBrains Mono/], ['fira', /Fira Code/]]) {
    await page.locator('#code-font').selectOption(id); await ready();
    const fonts = await renderedFonts('.font-preview code');
    assert.ok(fonts.some(font => font.isCustomFont && expected.test(font.familyName)), JSON.stringify(fonts));
    report.rendered.push({ id, fonts });
    check(`${id}: code uses the downloaded font`);
  }
  await page.reload(); await openSettings(); await ready();
  assert.equal(await page.locator('#ui-font').inputValue(), 'kai');
  assert.equal(await page.locator('#code-font').inputValue(), 'fira');
  assert.ok((await renderedFonts('.font-preview p')).some(font => font.isCustomFont && /LXGW WenKai/.test(font.familyName)));
  check('Saved choices load their font assets again after reload, under /pinext/');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const selector of ['#ui-font', '#code-font', '.font-preview']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${selector} overflows at ${width}`);
    }
    assert.ok(await page.locator('.dialog-content').evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await page.screenshot({ path: join(artifacts, `mobile-${width}.png`) });
  }
  await page.getByRole('button', { name: '恢复默认字体' }).click();
  assert.equal(await page.locator('#ui-font').inputValue(), 'system');
  assert.equal(await page.locator('#code-font').inputValue(), 'system');
  check('Controls fit 320px and 390px screens and restore defaults');
  assert.ok(requested.every(value => new URL(value).origin === origin));
  assert.ok(report.transfers.every(value => value.status === 200 && value.mime === 'font/woff2' && value.url.startsWith('/pinext/assets/')));
  const manifest = JSON.parse(await readFile('web/assets/fonts/manifest.json', 'utf8'));
  for (const font of manifest) {
    const slug = font.package.split('/')[1];
    const loaded = new Set(report.transfers.filter(value => value.url.includes(slug)).map(value => value.url));
    assert.ok(loaded.size > 0 && loaded.size < font.fontFiles, `${slug} should load only needed subsets`);
  }
  const blocked = await browser.newContext({ ...devices['Pixel 7'] });
  await blocked.route('**/*.woff2', route => route.abort());
  const failedPage = await blocked.newPage();
  failedPage.on('pageerror', error => report.errors.push(error.message));
  await failedPage.goto(url);
  await failedPage.getByRole('button', { name: '打开会话菜单' }).click();
  await failedPage.locator('.sidebar-footer button').click();
  await failedPage.locator('#ui-font').selectOption('noto-sans');
  await failedPage.getByRole('status').filter({ hasText: '字体暂未加载成功' }).waitFor();
  await failedPage.getByRole('button', { name: '恢复默认字体' }).click();
  await blocked.close();
  check('Font download failures show a fallback notice and keep settings usable');
  assert.deepEqual(report.errors, []);
  check('Fonts are served locally with correct MIME types; only needed character subsets download');
  const files = await readdir(staticDir, { recursive: true });
  report.buildBytes = (await Promise.all(files.map(async file => { const info = await stat(join(staticDir, file)); return info.isFile() ? info.size : 0; }))).reduce((a, b) => a + b, 0);
  report.fontBytes = manifest.reduce((sum, font) => sum + font.fontBytes, 0);
  report.uniqueDownloadedFontBytes = [...new Map(report.transfers.map(item => [item.url, item])).values()].reduce((sum, item) => sum + item.bytes, 0);
} catch (error) {
  report.failure = error.stack; console.error(error); process.exitCode = 1;
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
