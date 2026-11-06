/** Build first, then: node --import tsx scripts/check-composer-session-switch.mjs
 * Isolated browser regression: creating/switching sessions must not accumulate
 * composer controls. MockPi never calls a real model or touches user sessions.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createWebServer } from '../server/http.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-composer-switch-'));
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/composer-session-switch');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({
  dataDir: join(root, 'data'), agentDir: join(root, 'agent'), defaultCwd: root,
  listNative: async () => [], prewarmLimit: 0, prewarmIdle: false, idleTimeoutMs: 0,
  processFactory: options => { const process = new MockPi(options); processes.push(process); return process; },
});
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], controlCounts: [], pageErrors: [] };
let browser, page;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const ready = async (id, name) => {
  await page.waitForFunction(({ id, name }) =>
    new URL(location.href).searchParams.get('session') === id &&
    document.querySelector('.workspace-title h1')?.textContent === name &&
    document.querySelector('.connection-indicator')?.textContent.includes('已连接'), { id, name });
  await page.locator('#composer').waitFor();
};
const controls = async label => {
  const counts = {
    label,
    composer: await page.locator('#composer').count(),
    thinking: await page.locator('#thinking-level').count(),
    thinkingPicker: await page.locator('.thinking-picker').count(),
    prompts: await page.getByRole('button', { name: '常用提示词', exact: true }).count(),
    skills: await page.getByRole('button', { name: '技能管理', exact: true }).count(),
    model: await page.getByRole('button', { name: '选择模型', exact: true }).count(),
  };
  report.controlCounts.push(counts);
  for (const [key, value] of Object.entries(counts)) {
    if (key !== 'label') assert.equal(value, 1, `${label}: ${key} must remain unique`);
  }
};
const createSession = async name => {
  if (!await page.locator('.new-session-button').isVisible()) {
    await page.getByRole('button', { name: '打开会话菜单', exact: true }).click();
  }
  await page.locator('.new-session-button').click();
  await page.getByPlaceholder('这次准备做什么？').fill(name);
  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions' && response.request().method() === 'POST');
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  const { id } = await (await response).json();
  assert.ok(id);
  await ready(id, name);
  await controls(`create ${name}`);
  return { id, name };
};
const switchSession = async session => {
  if (!await page.locator('.session-list').isVisible()) {
    await page.getByRole('button', { name: '打开会话菜单', exact: true }).click();
  }
  await page.locator('.session-item').filter({ hasText: session.name }).click();
  await ready(session.id, session.name);
  await controls(`switch ${session.name}`);
};
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const first = await createSession('Composer A');
  await page.locator('#composer').fill('A draft');
  await page.locator('#thinking-level').click();
  await page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: /^low$/ }) }).click();
  await page.waitForFunction(() => document.querySelector('.thinking-trigger-value')?.textContent === 'low');
  const second = await createSession('Composer B');
  assert.equal(await page.locator('.thinking-trigger-value').innerText(), 'high');
  await page.locator('#composer').fill('B draft');
  const third = await createSession('Composer C');
  check('Repeated creation in one mounted app keeps exactly one of each composer control');

  // Keep menus open while changing sessions: keyed controls must reset, rather
  // than leak the previous menu or leave orphaned trigger nodes behind.
  await page.locator('#thinking-level').click();
  await switchSession(first);
  assert.equal(await page.locator('#thinking-menu').count(), 0);
  assert.equal(await page.locator('.thinking-trigger-value').innerText(), 'low');
  assert.equal(await page.locator('#composer').inputValue(), 'A draft');
  await page.getByRole('button', { name: '常用提示词', exact: true }).click();
  await switchSession(second);
  assert.equal(await page.locator('.prompt-shortcut-popup').count(), 0);
  assert.equal(await page.locator('.thinking-trigger-value').innerText(), 'high');
  assert.equal(await page.locator('#composer').inputValue(), 'B draft');
  for (const session of [third, first, second, first, third]) await switchSession(session);
  check('Repeated sidebar switching preserves session settings/drafts and resets open menus without accumulating buttons');

  await page.setViewportSize({ width: 390, height: 844 });
  await controls('mobile viewport');
  const mobile = await createSession('Composer Mobile');
  for (const session of [first, second, mobile]) await switchSession(session);
  await page.locator('#thinking-level').click();
  await page.getByRole('menuitemradio').filter({ has: page.locator('code', { hasText: /^medium$/ }) }).click();
  await page.waitForFunction(() => document.querySelector('.thinking-trigger-value')?.textContent === 'medium');
  await page.getByRole('button', { name: '常用提示词', exact: true }).click();
  await page.getByRole('button', { name: '填入 了解项目', exact: true }).click();
  assert.ok((await page.locator('#composer').inputValue()).includes('先查看项目结构'));
  await controls('mobile controls usable');
  check('390px mobile creation/switching leaves thinking and prompt controls unique and functional');
  await page.screenshot({ path: join(artifacts, 'mobile.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(artifacts, 'desktop.png') });
  assert.deepEqual(report.pageErrors, []);
  assert.ok(processes.every(process => !process.calls.some(call => call.type === 'prompt') && !process.sent.some(call => call.type === 'prompt')));
  check('No page errors or real-model calls');
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1; console.error(error);
  try { await page?.screenshot({ path: join(artifacts, 'failure.png') }); } catch {}
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`Browser evidence: ${artifacts}/report.json`);
}
