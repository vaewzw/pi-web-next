/** Build first, then: node --import tsx scripts/check-sidebar.mjs
 * PI_WEB_TEST_STATIC_DIR can target a candidate web build before publishing it.
 */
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
const artifacts = resolve('artifacts/sidebar');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve(process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web') });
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
  const other=join(root,'另一个项目'); await mkdir(other);
  const a=await registry.create({cwd:root,name:'首页设计'});
  const b=await registry.create({cwd:root,name:'表单交互'});
  const c=await registry.create({cwd:other,name:'接口文档'});
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.setDefaultTimeout(8000);
  page.on('pageerror',error=>report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${a.id}`);
  const project=page.getByRole('region',{name:`项目 ${root}`,exact:true});
  await project.waitFor();
  assert.equal(await project.locator('.conversation-row').count(),2);
  await project.locator('.project-toggle').click();
  assert.equal(await project.locator('.conversation-row').count(),0);
  await project.locator('.project-toggle').click();
  await page.getByRole('button',{name:'折叠所有项目',exact:true}).click();
  assert.equal(await page.locator('.conversation-row').count(),0);
  const search=page.getByRole('textbox',{name:'搜索会话与项目',exact:true});
  await search.fill('首页设计');
  await page.getByRole('button',{name:'删除会话 表单交互',exact:true}).waitFor({state:'detached'});
  await page.locator('.session-item[title="首页设计"]').waitFor();
  await search.fill('不会匹配的会话名称');
  await page.getByText('没有匹配的会话',{exact:true}).waitFor();
  await page.getByRole('button',{name:'清空搜索',exact:true}).click();
  assert.ok(await search.evaluate(element=>element===document.activeElement));
  await page.getByRole('region',{name:`项目 ${other}`,exact:true}).waitFor();
  await page.getByRole('button',{name:'展开所有项目',exact:true}).click();
  assert.equal(await page.locator('.conversation-row').count(),3);
  check('Bulk collapse, search through collapsed projects, empty results, and clear with focus restoration');
  const siblingDelete=page.getByRole('button',{name:'删除会话 表单交互',exact:true});
  await page.locator('.workspace').hover();
  assert.equal(await siblingDelete.evaluate(element=>getComputedStyle(element).opacity),'0');
  await page.locator('.session-item[title="表单交互"]').focus();
  await page.keyboard.press('Tab');
  assert.ok(await siblingDelete.evaluate(element=>element===document.activeElement && getComputedStyle(element).opacity==='1'));
  await page.keyboard.press('Enter');
  await page.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal((await registry.list()).length,3);
  await page.locator('.workspace-title h1').click();
  check('Desktop actions appear on keyboard focus and cancellation preserves sessions');
  await page.screenshot({path:join(artifacts,'desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'打开会话菜单'}).click();
  await page.locator('.sidebar').evaluate(el=>Promise.all(el.getAnimations().map(animation=>animation.finished)));
  await page.screenshot({path:join(artifacts,'mobile.png')});
  assert.ok(await page.getByRole('button',{name:'删除会话 表单交互',exact:true}).isVisible());
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    assert.ok(await page.locator('.session-list').evaluate(element=>element.scrollWidth<=element.clientWidth+1));
    for (const selector of ['.project-action','.conversation-delete','.sidebar-collapse']) {
      const boxes=await page.locator(selector).evaluateAll(elements=>elements.map(element=>({width:element.getBoundingClientRect().width,height:element.getBoundingClientRect().height,opacity:getComputedStyle(element).opacity})));
      assert.ok(boxes.every(box=>box.width>=44 && box.height>=44 && box.opacity==='1'),`${selector} must remain visible with 44px touch targets at ${width}px`);
    }
  }
  await page.getByRole('button',{name:'关闭会话菜单',exact:true}).last().click();
  assert.equal(await page.locator('.sidebar').isVisible(),false);
  check('320px and 390px drawer has no horizontal overflow, visible touch actions, and closes');
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('.session-item[title="表单交互"]').hover();
  await page.getByRole('button',{name:'删除会话 表单交互',exact:true}).click();
  await page.getByRole('button',{name:'确认删除',exact:true}).click();
  await page.getByRole('button',{name:'删除会话 表单交互',exact:true}).waitFor({state:'detached'});
  assert.equal(await page.locator('.session-item.selected').getAttribute('title'),'首页设计');
  assert.equal((await registry.list()).length,2);
  check('Project hierarchy collapses; mobile delete controls visible; deleting sibling preserves current conversation');
  await project.locator('.project-heading').hover();
  await page.getByRole('button',{name:`删除项目 ${root}`,exact:true}).click();
  await page.getByRole('button',{name:'删除 1 个会话',exact:true}).click();
  await project.waitFor({state:'detached'});
  assert.equal(await page.locator('.session-item.selected').count(),0);
  assert.equal((await registry.list())[0].id,c.id);
  assert.ok(await page.getByRole('button',{name:'删除会话 接口文档',exact:true}).isVisible());
  check('Deleting selected project clears active view and preserves the other project');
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
