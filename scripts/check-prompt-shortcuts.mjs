/** Build first, then: node --import tsx scripts/check-prompt-shortcuts.mjs
 * Uses an isolated HTTP server, browser storage and MockPi; never calls a model. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createWebServer } from '../server/http.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-prompt-shortcuts-'));
const artifacts = resolve('artifacts/prompt-shortcuts');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), agentDir: join(root, 'agent'), defaultCwd: root,
  listNative: async () => [], prewarmLimit: 0, prewarmIdle: false, idleTimeoutMs: 0,
  processFactory: options => { const process = new MockPi(options); processes.push(process); return process; },
});
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const stripPrefix = request => { request.url = request.url.replace(/^\/pinext(?=\/)/, ''); };
server.prependListener('request', stripPrefix); server.prependListener('upgrade', stripPrefix);
const report = { checks: [], pageErrors: [], layouts: [], screenshots: [] };
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const stored = page => page.evaluate(() => JSON.parse(localStorage.getItem('pi-web:prompt-shortcuts')));
let browser, page;
const screenshot = async name => { await page.screenshot({ path: join(artifacts, name) }); report.screenshots.push(name); };
const openSettings = async () => {
  if (!await page.locator('.sidebar-footer button').isVisible()) await page.getByRole('button', { name: '打开会话菜单', exact: true }).click();
  await page.locator('.sidebar-footer button').click();
  await page.getByRole('tab', { name: '常用提示词', exact: true }).click();
};
const closeSettings = async () => {
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  // On mobile the existing sidebar stays open after its settings modal closes.
  if (await page.locator('.drawer-backdrop').isVisible()) await page.keyboard.press('Escape');
};
const fillPrompt = async (title, content) => {
  await page.getByRole('textbox', { name: '提示词名称', exact: true }).fill(title);
  await page.getByRole('textbox', { name: '提示词内容', exact: true }).fill(content);
};
const expectList = async (expected, target = page) => {
  await target.waitForFunction(titles => {
    const actual = [...document.querySelectorAll('.prompt-settings-copy strong')].map(element => element.textContent);
    return JSON.stringify(actual) === JSON.stringify(titles);
  }, expected);
};
const withConfirm = async (action, accept) => {
  const pending = page.waitForEvent('dialog');
  await Promise.all([action(), (async () => { const dialog = await pending; assert.equal(dialog.type(), 'confirm'); await (accept ? dialog.accept() : dialog.dismiss()); })()]);
};
const insideViewport = async locator => {
  const box = await locator.boundingBox(), viewport = page.viewportSize();
  assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
    `Control outside viewport: ${JSON.stringify({ box, viewport })}`);
};
const openPicker = async () => { await page.getByRole('button', { name: '常用提示词', exact: true }).click(); await page.getByRole('dialog', { name: '选择常用提示词', exact: true }).waitFor(); };
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`, url = `${origin}/pinext/`;
  const session = await registry.create({ cwd: root, name: '常用提示词验收' });
  const second = await registry.create({ cwd: root, name: '第二个会话' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', locale: 'zh-CN' });
  page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  const requests = []; page.on('request', request => requests.push(request.url()));
  await page.goto(url);
  await openSettings(); await expectList(['了解项目', '检查变更', '运行测试']);
  check('Settings are available without an open session and include three useful defaults');
  await page.getByRole('button', { name: '新增提示词', exact: true }).click();
  await fillPrompt(' ', ' ');
  await page.getByRole('button', { name: '保存提示词', exact: true }).click();
  assert.match(await page.locator('.prompt-settings [role="alert"]').innerText(), /请输入提示词名称/);
  await fillPrompt('海边动画', ' ');
  await page.getByRole('button', { name: '保存提示词', exact: true }).click();
  assert.match(await page.locator('.prompt-settings [role="alert"]').innerText(), /请输入提示词内容/);
  await fillPrompt('海边动画', '用 SVG 画一只鹈鹕骑自行车。\n\n保留动画暂停与速度控制。\n');
  await page.getByRole('tab', { name: '常规', exact: true }).click();
  await page.getByRole('tab', { name: '常用提示词', exact: true }).click();
  assert.equal(await page.getByLabel('提示词名称', { exact: true }).inputValue(), '海边动画');
  await withConfirm(() => page.getByRole('button', { name: '关闭弹窗', exact: true }).click(), false);
  assert.equal(await page.locator('dialog[open]').count(), 1);
  await page.getByRole('button', { name: '保存提示词', exact: true }).click();
  await expectList(['了解项目', '检查变更', '运行测试', '海边动画']);
  assert.equal((await stored(page)).at(-1).content, '用 SVG 画一只鹈鹕骑自行车。\n\n保留动画暂停与速度控制。\n');
  check('Add and save multiline Chinese snippets; tab switches preserve drafts and closing warns before discarding');
  await page.getByRole('button', { name: '编辑 海边动画', exact: true }).click();
  await fillPrompt('海边动画', '更新内容\n第二行\n');
  await page.getByRole('button', { name: '保存提示词', exact: true }).click();
  await page.getByRole('button', { name: '上移 海边动画', exact: true }).click();
  await expectList(['了解项目', '检查变更', '海边动画', '运行测试']);
  await withConfirm(() => page.getByRole('button', { name: '删除 运行测试', exact: true }).click(), false);
  await expectList(['了解项目', '检查变更', '海边动画', '运行测试']);
  await withConfirm(() => page.getByRole('button', { name: '删除 运行测试', exact: true }).click(), true);
  await expectList(['了解项目', '检查变更', '海边动画']);
  await screenshot('desktop-settings.png');
  await closeSettings(); await page.reload(); await openSettings(); await expectList(['了解项目', '检查变更', '海边动画']);
  check('Editing, ordering and confirmed deletion persist across reopening settings and a full reload');
  // A second tab edits the shared list while the first has a pending edit.
  await page.getByRole('button', { name: '编辑 海边动画', exact: true }).click();
  await fillPrompt('本页草稿', '不能静默覆盖另一标签页');
  const other = await context.newPage(); other.on('pageerror', error => report.pageErrors.push(error.message));
  await other.goto(url);
  await other.locator('.sidebar-footer button').click(); await other.getByRole('tab', { name: '常用提示词', exact: true }).click();
  await other.getByRole('button', { name: '编辑 海边动画', exact: true }).click();
  await other.getByLabel('提示词名称', { exact: true }).fill('另一标签页');
  await other.getByRole('button', { name: '保存提示词', exact: true }).click();
  await expectList(['了解项目', '检查变更', '另一标签页']);
  assert.equal(await page.getByLabel('提示词名称', { exact: true }).inputValue(), '本页草稿');
  await page.getByRole('button', { name: '保存提示词', exact: true }).click();
  assert.match(await page.locator('.prompt-settings [role="alert"]').innerText(), /其他标签页/);
  await withConfirm(() => page.getByRole('button', { name: '取消编辑', exact: true }).click(), true);
  await other.close(); await closeSettings();
  check('Same-origin tabs synchronize; a conflicting edit preserves the draft and refuses to overwrite newer changes');
  await page.goto(`${url}?session=${session.id}`); await page.locator('#composer').waitFor();
  await page.waitForFunction(() => document.querySelector('.connection-indicator')?.textContent.includes('已连接'));
  const areaHeight = await page.locator('.composer-area').evaluate(element => element.getBoundingClientRect().height);
  await openPicker();
  assert.equal(await page.locator('.composer-area').evaluate(element => element.getBoundingClientRect().height), areaHeight);
  assert.equal(await page.getByLabel('搜索常用提示词', { exact: true }).evaluate(element => element === document.activeElement), true);
  await page.getByLabel('搜索常用提示词', { exact: true }).fill('第二行');
  await page.getByRole('button', { name: '填入 另一标签页', exact: true }).click();
  assert.equal(await page.locator('#composer').inputValue(), '更新内容\n第二行\n');
  assert.equal(await page.locator('#composer').evaluate(element => element === document.activeElement), true);
  assert.ok(processes.every(process => !process.calls.some(call => call.type === 'prompt') && !process.sent.some(call => call.type === 'prompt')));
  await page.locator('#composer').fill('已有草稿');
  await openPicker(); await page.getByRole('button', { name: '填入 了解项目', exact: true }).click();
  assert.equal(await page.locator('#composer').inputValue(), '已有草稿\n\n先查看项目结构，说明主要模块及开发命令。');
  check('Picker search matches content, fills without sending, appends without overwriting and returns focus to composer');
  await openPicker(); await page.getByLabel('搜索常用提示词', { exact: true }).fill('不存在的关键词');
  assert.match(await page.locator('.prompt-shortcut-empty').innerText(), /没有匹配/);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: '常用提示词', exact: true }).evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
  assert.equal(await page.getByRole('button', { name: '填入 了解项目', exact: true }).evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('End');
  assert.equal(await page.getByRole('button', { name: '管理常用提示词', exact: true }).evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('tab', { name: '常用提示词', exact: true }).getAttribute('aria-selected'), 'true');
  await closeSettings(); await openPicker(); await page.locator('.workspace-header').click();
  assert.equal(await page.locator('.prompt-shortcut-popup').count(), 0);
  check('Keyboard navigation, Escape focus return, click-away dismissal and direct settings entry work');
  await page.goto(`${url}?session=${second.id}`); await page.locator('#composer').waitFor();
  await openPicker(); assert.equal(await page.locator('.prompt-shortcut-option').count(), 3); await page.keyboard.press('Escape');
  check('All sessions share the same prompt list while their message drafts remain separate');
  for (const [width, height] of [[1440,1000],[768,844],[390,844],[320,844],[390,420]]) {
    await page.setViewportSize({ width, height });
    await openPicker();
    for (const selector of ['.prompt-shortcut-trigger', '.prompt-shortcut-popup', '.send-button', '.model-picker']) await insideViewport(page.locator(selector));
    const metrics = await page.evaluate(() => ({ width:innerWidth, scrollWidth:document.documentElement.scrollWidth,
      menu:document.querySelector('.prompt-shortcut-popup').clientWidth, menuScroll:document.querySelector('.prompt-shortcut-popup').scrollWidth }));
    assert.ok(metrics.scrollWidth <= width && metrics.menuScroll <= metrics.menu + 1);
    report.layouts.push({ width, height, ...metrics });
    await screenshot(`picker-${width}x${height}.png`);
    await page.keyboard.press('Escape');
    await openSettings(); await page.getByRole('button', { name: '新增提示词', exact: true }).click();
    await fillPrompt('长名称用于检查窄屏的显示'.repeat(3), '多行内容\n'.repeat(20));
    await page.getByRole('button', { name: '保存提示词', exact: true }).scrollIntoViewIfNeeded();
    await insideViewport(page.getByRole('button', { name: '保存提示词', exact: true }));
    assert.ok(await page.locator('.dialog-content').evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await screenshot(`editor-${width}x${height}.png`);
    await withConfirm(() => page.getByRole('button', { name: '取消编辑', exact: true }).click(), true);
    await closeSettings();
  }
  check('Desktop, 768px, 390px, 320px and short 390×420 layouts keep picker, editor and send controls usable without horizontal overflow');
  await page.setViewportSize({ width:1440, height:1000 });
  await page.reload(); await page.locator('#composer').waitFor();
  await openSettings();
  for (const title of ['了解项目', '检查变更', '另一标签页']) await withConfirm(() => page.getByRole('button', { name:`删除 ${title}`, exact:true }).click(), true);
  assert.deepEqual(await stored(page), []);
  await closeSettings(); await page.reload(); await page.locator('#composer').waitFor(); await openPicker();
  assert.match(await page.locator('.prompt-shortcut-empty').innerText(), /还没有/);
  await page.getByRole('button', { name:'管理常用提示词', exact:true }).click();
  await expectList([]);
  check('Deleting all prompts preserves an intentionally empty list after reload and exposes a settings recovery action');
  await closeSettings();
  const denied = await browser.newContext({ viewport:{width:390,height:844} });
  await denied.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key,value) { if(key === 'pi-web:prompt-shortcuts') throw new DOMException('Blocked','SecurityError'); return original.call(this,key,value); };
  });
  page = await denied.newPage(); page.setDefaultTimeout(10000); page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${url}?session=${session.id}`); await page.locator('#composer').waitFor();
  await openPicker(); await page.getByRole('button', { name:'管理常用提示词', exact:true }).click();
  await page.getByRole('button', { name:'新增提示词', exact:true }).click(); await fillPrompt('临时提示词','存储受限时仍可使用');
  await page.getByRole('button', { name:'保存提示词', exact:true }).click();
  assert.match(await page.locator('.prompt-settings [role="status"]').innerText(), /仅在当前页面/);
  await closeSettings(); await openPicker(); await page.getByRole('button', { name:'填入 临时提示词', exact:true }).click();
  assert.equal(await page.locator('#composer').inputValue(),'存储受限时仍可使用');
  check('Blocked persistent storage reports the limitation and still supports temporary prompt editing and insertion');
  assert.deepEqual(report.pageErrors, []);
  assert.ok(requests.every(address => new URL(address).origin === origin));
  assert.ok(processes.every(process => process.receivedOptions.agentDir === join(root,'agent') && !process.calls.some(call=>call.type==='prompt') && !process.sent.some(call=>call.type==='prompt')));
  check('No page errors, external requests, real-model calls or modifications to native agent configuration');
} catch(error) {
  report.failure = { message:error.message, stack:error.stack }; process.exitCode = 1; console.error(error);
  try { await screenshot('failure.png'); } catch {}
} finally {
  await browser?.close(); await registry.shutdown(); server.closeAllConnections();
  await new Promise(resolve => server.close(resolve)); await rm(root,{recursive:true,force:true});
  await writeFile(join(artifacts,'report.json'),JSON.stringify(report,null,2));
}
