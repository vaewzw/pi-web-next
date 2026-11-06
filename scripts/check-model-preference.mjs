import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startMockProvider, createFixtureEnvironment, FIXTURE_PROVIDER } from './mock-provider.mjs';

const provider = await startMockProvider();
const fixture = await createFixtureEnvironment(provider.baseUrl);
const port = await new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['dist/server/index.js'], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PI_WEB_TOKEN: '', PI_WEB_ACCESS_TOKEN: '', PI_WEB_DATA_DIR: join(fixture.root, 'web-data'), PI_WEB_DEFAULT_CWD: fixture.cwd, PI_CODING_AGENT_DIR: fixture.agentDir }, stdio: 'pipe' });
let browser;
const until = async fn => { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out'); };
try {
  await until(async () => { try { return (await fetch(`${origin}/api/bootstrap`)).ok; } catch { return false; } });
  browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
  const page = await browser.newPage();
  await page.goto(origin);
  const create = async () => {
    await page.locator('.new-session-button').click();
    const response = page.waitForResponse(r => r.url() === `${origin}/api/sessions` && r.request().method() === 'POST');
    await page.getByRole('button', { name: '创建会话', exact: true }).click();
    const id = (await (await response).json()).id;
    await until(async () => new URL(page.url()).searchParams.get('session') === id && (await page.locator('.connection-indicator').innerText()).includes('已连接'));
    return id;
  };
  await create();
  await page.locator('.model-picker').click();
  await page.locator('.model-option').filter({ hasText: 'fixture-fast' }).click();
  await until(async () => (await page.locator('.model-picker').innerText()).includes('快速模型'));
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('pi-web:last-model'))), { provider: FIXTURE_PROVIDER, modelId: 'fixture-fast' });
  const verify = async id => {
    const detail = await (await fetch(`${origin}/api/sessions/${id}`)).json();
    assert.equal(detail.snapshot.state.native.model.id, 'fixture-fast');
    assert.equal(detail.snapshot.state.native.model.provider, FIXTURE_PROVIDER);
    console.log(`PASS new session ${id} uses fixture-fast (native state)`);
  };
  await verify(await create());
  await page.reload();
  await page.locator('#composer').waitFor();
  await verify(await create());
  await page.locator('#composer').fill('/new');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await until(async () => await page.locator('#composer').inputValue() === '');
  await verify(new URL(page.url()).searchParams.get('session'));
  console.log('PASS preference survives reload and /new');
  // The preference is server-side, so a fresh browser context (no localStorage)
  // must still inherit it. This is the regression the browser-only storage missed.
  await page.evaluate(() => localStorage.clear());
  await verify(await create());
  console.log('PASS preference survives cleared browser storage');
} finally {
  await browser?.close();
  server.kill('SIGTERM'); // Only our isolated fixture server, never the live service.
  await provider.close();
  await fixture.cleanup();
}
