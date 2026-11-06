/**
 * Build the web UI, then run: node --import tsx scripts/check-agents-profiles.mjs
 * Uses real HTTP routes, isolated files, the native context loader and MockPi.
 * Never contacts a running pi-web service or calls a model.
 *
 * PI_WEB_AGENTS_PROFILES_BUILD_DIR selects the static web build.
 * PI_WEB_AGENTS_PROFILES_ARTIFACT_DIR selects a parent for unique run directories.
 * TMPDIR selects the temporary project/agent parent when /tmp is unavailable.
 * --opening-race-only runs only the delayed session-opening regression.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProjectContextFiles } from '@earendil-works/pi-coding-agent';
import { chromium, devices } from 'playwright';
import { createWebServer } from '../server/http.ts';
import { SessionRegistry } from '../server/session-registry.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const artifactsParent = resolve(process.env.PI_WEB_AGENTS_PROFILES_ARTIFACT_DIR || 'artifacts/agents-profiles');
await mkdir(artifactsParent, { recursive: true });
const artifacts = await mkdtemp(join(artifactsParent, 'run-'));
const root = await mkdtemp(join(tmpdir(), 'pi-agents-profiles-'));
const agentDir = join(root, 'isolated-agent');
const defaultCwd = join(root, '默认项目');
const sessionCwd = join(root, '当前会话项目-很长的目录名用于检查手机上的路径换行', '嵌套目录-继续检查超长路径');
await Promise.all([agentDir, defaultCwd, sessionCwd].map(directory => mkdir(directory, { recursive: true })));
const staticDir = resolve(process.env.PI_WEB_AGENTS_PROFILES_BUILD_DIR || process.env.PI_WEB_AGENTS_BUILD_DIR || process.env.PI_WEB_TEST_STATIC_DIR || 'dist/web');
const openingRaceOnly = process.argv.includes('--opening-race-only');
const processes = [];
const registry = new SessionRegistry({
  dataDir: join(root, 'data'), agentDir, defaultCwd,
  listNative: async () => [], prewarmLimit: 0, prewarmIdle: false, idleTimeoutMs: 0,
  processFactory: options => { const process = new MockPi(options); processes.push(process); return process; },
});
const server = createWebServer(registry, { staticDir });
// Exercise the same mount prefix as the Hub, including WebSocket upgrades.
const stripPrefix = request => { request.url = request.url.replace(/^\/pinext(?=\/)/, ''); };
server.prependListener('request', stripPrefix);
server.prependListener('upgrade', stripPrefix);
const report = {
  startedAt: new Date().toISOString(), staticDir, artifacts, scenario: openingRaceOnly ? 'opening-race' : 'all',
  checks: [], profileRequests: [], pageErrors: [], dialogs: [], viewports: [],
};
const requested = [];
let browser, page, origin;
const url = () => `${origin}/pinext/`;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const scopeGroup = () => page.getByRole('group', { name: 'AGENTS.md 作用范围', exact: true });
const profileList = () => page.locator('.agents-profiles:visible');
const profileItem = id => page.locator(`.agents-profiles:visible [data-profile-id="${id}"]`);
const nameInput = () => page.locator('input[aria-label="AGENTS.md 方案名称"]:visible');
const editor = () => page.locator('textarea[aria-label="AGENTS.md 内容"]:visible');
const button = name => page.getByRole('button', { name, exact: true });
const activePath = () => page.locator('code.agents-path:visible');
const watchPage = target => {
  target.setDefaultTimeout(15000);
  target.on('pageerror', error => report.pageErrors.push(error.message));
  target.on('request', request => requested.push(request.url()));
  target.on('response', response => {
    const address = new URL(response.url());
    if (!address.pathname.endsWith('/api/agents-profiles')) return;
    const request = response.request();
    report.profileRequests.push({
      source: 'browser', path: address.pathname,
      scope: address.searchParams.get('scope'), sessionId: address.searchParams.get('sessionId'),
      method: request.method(), action: request.method() === 'POST' ? request.postDataJSON()?.action : undefined,
      status: response.status(),
    });
  });
};
const profileResponse = (method, scope, action) => page.waitForResponse(response => {
  const address = new URL(response.url());
  const request = response.request();
  return address.pathname.endsWith('/api/agents-profiles') && address.searchParams.get('scope') === scope
    && request.method() === method && (!action || request.postDataJSON()?.action === action);
});
const settled = () => page.waitForFunction(() => ![...document.querySelectorAll('dialog[open] [aria-busy="true"]')]
  .some(element => element.getClientRects().length > 0));
const expectDraft = async (name, content) => {
  await nameInput().waitFor(); await editor().waitFor();
  await page.waitForFunction(expected => {
    const visible = selector => [...document.querySelectorAll(selector)].find(element => element.getClientRects().length > 0);
    const name = visible('input[aria-label="AGENTS.md 方案名称"]');
    const content = visible('textarea[aria-label="AGENTS.md 内容"]');
    return name && content && !name.disabled && !content.disabled && name.value === expected.name && content.value === expected.content;
  }, { name, content });
};
const expectSelected = id => page.waitForFunction(expected => [...document.querySelectorAll('.agents-profiles [aria-current="true"]')]
  .some(element => element.getClientRects().length > 0 && element.dataset.profileId === expected), id);
const fillDraft = async (name, content) => { await nameInput().fill(name); await editor().fill(content); };
const openSettings = async () => {
  if (!await page.locator('.sidebar-footer button').isVisible()) await button('打开会话菜单').click();
  await page.locator('.sidebar-footer button').click();
  await page.getByRole('tab', { name: 'AGENTS.md', exact: true }).click();
  await scopeGroup().waitFor();
  await settled();
};
const selectScope = async scope => { await scopeGroup().locator(`[data-scope="${scope}"]`).click(); await settled(); };
const closeSettings = async () => { await button('关闭弹窗').click(); await page.locator('dialog[open]').waitFor({ state: 'hidden' }); };
const withConfirm = async (action, accept) => {
  const pending = page.waitForEvent('dialog');
  await Promise.all([action(), (async () => {
    const dialog = await pending;
    assert.equal(dialog.type(), 'confirm');
    report.dialogs.push({ message: dialog.message(), accepted: accept });
    await (accept ? dialog.accept() : dialog.dismiss());
  })()]);
};
const apiProfiles = async (scope, sessionId, mutation) => {
  const query = new URLSearchParams({ scope, ...(sessionId ? { sessionId } : {}) });
  const address = `${url()}api/agents-profiles?${query}`;
  const response = await fetch(address, mutation ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mutation),
  } : {});
  report.profileRequests.push({
    source: 'fixture', path: new URL(address).pathname, scope, sessionId: sessionId ?? null,
    method: mutation ? 'POST' : 'GET', action: mutation?.action, status: response.status,
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
};
const mutate = async (scope, action, trigger, expectedStatus = 200) => {
  const pending = profileResponse('POST', scope, action);
  await trigger();
  const response = await pending;
  const body = await response.json();
  assert.equal(response.status(), expectedStatus, JSON.stringify(body));
  await settled();
  if (expectedStatus === 200) {
    assert.equal(body.scope, scope);
    assert.equal(typeof body.revision, 'string');
    assert.ok(Array.isArray(body.profiles));
  }
  return body;
};
const createProfile = async (scope, name, content, activate = false) => {
  await button('新建方案').click();
  await fillDraft(name, content);
  const saved = await mutate(scope, 'create', () => button(activate ? '保存并启用' : '保存方案').click());
  const profile = saved.profiles.find(item => item.name === name && item.content === content);
  assert.ok(profile, 'The new named profile must be persisted exactly');
  await expectSelected(profile.id);
  await expectDraft(name, content);
  return { saved, profile };
};
const selectProfile = async id => { await profileItem(id).click(); await expectSelected(id); };
const assertNative = async (path, content, cwd = defaultCwd) => {
  if (content === null) await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' });
  else assert.equal(await readFile(path, 'utf8'), content);
  const loaded = loadProjectContextFiles({ cwd, agentDir }).find(file => file.path === path);
  if (content === null) assert.equal(loaded, undefined, 'Disabled rules must disappear from the native context loader');
  else assert.equal(loaded?.content, content, 'The native context loader must see the selected profile');
};
const checkLayout = async (width, height) => {
  await page.setViewportSize({ width, height });
  const controls = [page.locator('dialog[open]'), page.locator('.dialog-content'), scopeGroup(), profileList(), nameInput(), editor()];
  const actions = ['新建方案', '保存方案', '保存并启用', '启用此方案', '停用此方案', '删除方案', '重新读取'];
  for (const name of actions) if (await button(name).isVisible()) controls.push(button(name));
  for (const control of controls) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1, `A profile control overflows ${width}px: ${JSON.stringify(box)}`);
  }
  const metrics = await page.evaluate(() => ({
    viewport: innerWidth, document: document.documentElement.scrollWidth,
    containers: [...document.querySelectorAll('dialog[open], dialog[open] .dialog-content')].map(element => ({
      name: element.className, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
    })),
  }));
  assert.equal(metrics.viewport, width);
  assert.ok(metrics.document <= width + 1, JSON.stringify(metrics));
  assert.ok(metrics.containers.every(item => item.scrollWidth <= item.clientWidth + 1), JSON.stringify(metrics));
  const viewport = { width, height, ...metrics, screenshot: `layout-${width}.png` };
  report.viewports.push(viewport);
  await page.locator('.dialog-content').evaluate(element => { element.scrollTop = 0; });
  await page.screenshot({ path: join(artifacts, viewport.screenshot) });
  if (width <= 390) {
    for (const name of actions) if (await button(name).isVisible()) {
      await button(name).scrollIntoViewIfNeeded();
      const box = await button(name).boundingBox();
      assert.ok(box && box.y >= -1 && box.y + box.height <= height + 1, `${name} is unreachable at ${width}px`);
    }
    viewport.actionsScreenshot = `layout-${width}-actions.png`;
    await page.screenshot({ path: join(artifacts, viewport.actionsScreenshot) });
  }
};
const checkOpeningRace = async (session, defaultProfile, sessionContent) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  page = await context.newPage(); watchPage(page);
  let releaseOpening;
  const held = new Promise(resolve => { releaseOpening = resolve; });
  const isOpening = request => request.method() === 'GET' && new URL(request.url()).pathname === `/pinext/api/sessions/${session.id}`;
  const holdOpening = async route => { if (isOpening(route.request())) await held; await route.continue(); };
  await page.route('**/api/sessions/**', holdOpening);
  try {
    const openingRequested = page.waitForRequest(isOpening);
    await page.goto(`${url()}?session=${encodeURIComponent(session.id)}`);
    await openingRequested;
    assert.equal(await page.locator('.header-actions [aria-label="更多会话操作"]').count(), 0);
    await openSettings(); await selectScope('project');
    await expectDraft(defaultProfile.name, defaultProfile.content);
    assert.equal(await activePath().innerText(), join(defaultCwd, 'AGENTS.md'));
    const draft = `${defaultProfile.content}\n会话异步打开后，这份草稿仍属于默认项目。\n`;
    await editor().fill(draft);
    const openingResponse = page.waitForResponse(response => isOpening(response.request()));
    releaseOpening();
    assert.equal((await openingResponse).status(), 200);
    await page.locator('.header-actions [aria-label="更多会话操作"]').waitFor({ state: 'attached' });
    await expectDraft(defaultProfile.name, draft);
    assert.equal(await activePath().innerText(), join(defaultCwd, 'AGENTS.md'));
    assert.match(await scopeGroup().locator('[aria-pressed="true"]').innerText(), /默认项目/);
    const saved = await mutate('project', 'update', () => button('保存方案').click());
    assert.equal(saved.path, join(defaultCwd, 'AGENTS.md'));
    await assertNative(saved.path, draft);
    await assertNative(join(sessionCwd, 'AGENTS.md'), sessionContent, sessionCwd);
    await page.screenshot({ path: join(artifacts, 'opening-race-keeps-default.png') });
    check('Settings opened during a delayed session request keep their original default-project profile, path and draft');
  } finally {
    releaseOpening();
    await page.unroute('**/api/sessions/**', holdOpening);
  }
};
const checkIsolation = sessionId => {
  assert.ok(report.profileRequests.length > 0);
  assert.ok(report.profileRequests.every(request => request.path === '/pinext/api/agents-profiles'));
  assert.ok(report.profileRequests.some(request => request.method === 'POST' && request.scope === 'project' && request.sessionId === sessionId));
  assert.ok(report.profileRequests.some(request => request.method === 'POST' && request.scope === 'project' && request.sessionId === null));
  assert.ok(requested.every(address => new URL(address).origin === origin));
  assert.ok(processes.length > 0);
  assert.ok(processes.every(process => process.receivedOptions.agentDir === agentDir && process.receivedOptions.cwd.startsWith(root + '/')));
  assert.ok(processes.every(process => !process.calls.some(command => command.type === 'prompt') && !process.sent.some(command => command.type === 'prompt')));
  assert.deepEqual(report.pageErrors, []);
  report.mockedProcesses = processes.length;
  check('All profile requests respect /pinext/; every session uses isolated MockPi, with no model prompts, external requests or page errors');
};

try {
  const index = await readFile(join(staticDir, 'index.html'));
  report.staticIndexSha256 = createHash('sha256').update(index).digest('hex');
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  report.origin = origin;
  browser = await chromium.launch({ headless: true });
  if (openingRaceOnly) {
    const emptyDefault = await apiProfiles('project');
    const savedDefault = await apiProfiles('project', undefined, {
      action: 'create', revision: emptyDefault.revision, name: '默认项目约定',
      content: '# 默认项目\n\n异步打开会话前的编辑目标。\n', activate: true,
    });
    const defaultProfile = savedDefault.profiles.find(item => item.id === savedDefault.activeId);
    assert.ok(defaultProfile);
    const session = await registry.create({ cwd: sessionCwd, name: '多方案异步打开验收' });
    const emptySession = await apiProfiles('project', session.id);
    const sessionContent = '# 当前会话项目\n\n不能被默认项目草稿覆盖。\n';
    await apiProfiles('project', session.id, {
      action: 'create', revision: emptySession.revision, name: '当前会话项目约定',
      content: sessionContent, activate: true,
    });
    await checkOpeningRace(session, defaultProfile, sessionContent);
    checkIsolation(session.id);
  } else {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    page = await context.newPage(); watchPage(page);
    const initial = await page.goto(url());
    assert.equal(initial.status(), 200);
    await openSettings(); await selectScope('global');
    const empty = await apiProfiles('global');
    assert.deepEqual(empty.profiles, []); assert.equal(empty.activeId, null);
    assert.equal(empty.path, join(agentDir, 'AGENTS.md'));
    await assertNative(empty.path, null);
    check('An empty global scope starts disabled and reading settings does not create AGENTS.md');

    const nameA = '开发约定 A';
    const contentA = '# 开发约定\n\n- 默认使用中文回复。\n- 修改后运行相关检查。\n\n保留 Markdown 和结尾换行。\n';
    const first = await createProfile('global', nameA, contentA);
    const idA = first.profile.id;
    assert.equal(first.saved.activeId, null); await assertNative(empty.path, null);
    const activatedA = await mutate('global', 'activate', () => button('启用此方案').click());
    assert.equal(activatedA.activeId, idA); await assertNative(empty.path, contentA);
    check('Saving a new named profile keeps it inactive; enabling it writes exact UTF-8 Markdown that native Pi loads');

    const nameB = '审查约定 B';
    const contentB = '# 审查约定\n\n- 先检查边界条件。\n- 列出实际验证结果。\n';
    const second = await createProfile('global', nameB, contentB);
    const idB = second.profile.id;
    assert.equal(second.saved.profiles.length, 2); assert.equal(second.saved.activeId, idA);
    await assertNative(empty.path, contentA);
    check('At least two independent profiles can be saved without replacing the enabled profile');

    await selectProfile(idA);
    const renamedA = '开发约定 A · 已重命名';
    const updatedA = `${contentA}\n活动方案修改后立即同步原生文件。\n`;
    await fillDraft(renamedA, updatedA);
    const editedA = await mutate('global', 'update', () => button('保存方案').click());
    assert.equal(editedA.profiles.find(item => item.id === idA)?.name, renamedA);
    assert.equal(editedA.activeId, idA); await assertNative(empty.path, updatedA);
    await selectProfile(idB); await expectDraft(nameB, contentB);
    const activatedB = await mutate('global', 'activate', () => button('启用此方案').click());
    assert.equal(activatedB.activeId, idB); await assertNative(empty.path, contentB);
    check('Renaming and saving an active profile updates its native file; switching activation replaces that file with the other profile');

    const disabled = await mutate('global', 'activate', () => button('停用此方案').click());
    assert.equal(disabled.activeId, null); assert.equal(disabled.profiles.length, 2);
    assert.equal(disabled.profiles.find(item => item.id === idA)?.content, updatedA);
    assert.equal(disabled.profiles.find(item => item.id === idB)?.content, contentB);
    await assertNative(empty.path, null);
    await page.screenshot({ path: join(artifacts, 'disabled-keeps-profiles.png') });
    await closeSettings(); await page.reload(); await openSettings();
    const persisted = await apiProfiles('global');
    assert.equal(persisted.activeId, null); assert.equal(persisted.profiles.length, 2);
    await assertNative(empty.path, null);
    await selectProfile(idB); await expectDraft(nameB, contentB);
    const reenabled = await mutate('global', 'activate', () => button('启用此方案').click());
    assert.equal(reenabled.activeId, idB); await assertNative(empty.path, contentB);
    check('Disabling removes AGENTS.md but preserves both profiles across a full reload, and either saved profile can be enabled again');

    const discarded = `${contentB}\n这一行是未保存的草稿。\n`;
    await editor().fill(discarded);
    await withConfirm(() => profileItem(idA).click(), false);
    await expectSelected(idB); await expectDraft(nameB, discarded);
    await withConfirm(() => profileItem(idA).click(), true);
    await expectSelected(idA); await expectDraft(renamedA, updatedA);
    await assertNative(empty.path, contentB);
    check('Cancelling a profile switch preserves the draft; accepting discards it without changing which profile is enabled');

    await button('新建方案').click();
    await fillDraft('不应被保存的新方案', '只用于验证关闭确认。\n');
    await withConfirm(() => button('关闭弹窗').click(), false);
    await expectDraft('不应被保存的新方案', '只用于验证关闭确认。\n');
    await withConfirm(() => button('关闭弹窗').click(), true);
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await openSettings(); await selectProfile(idB); await expectDraft(nameB, contentB);
    assert.equal((await apiProfiles('global')).profiles.length, 2);
    check('Closing settings confirms an unsaved new profile; cancelling keeps it and accepting leaves persisted profiles intact');

    await selectProfile(idA);
    const deletedA = await mutate('global', 'delete', () => withConfirm(() => button('删除方案').click(), true));
    assert.deepEqual(deletedA.profiles.map(item => item.id), [idB]);
    assert.equal(deletedA.activeId, idB); await assertNative(empty.path, contentB);
    await selectProfile(idB);
    check('Deleting an inactive profile preserves the enabled profile and its native file');

    const conflictName = '浏览器保留的审查方案';
    let finalGlobal = `${contentB}\n浏览器内尚未保存的修改。\n`;
    await fillDraft(conflictName, finalGlobal);
    const beforeExternal = await apiProfiles('global');
    const externalContent = '# 来自另一个编辑器的修改\n\n不能被旧 revision 静默覆盖。\n';
    await apiProfiles('global', undefined, { action: 'update', revision: beforeExternal.revision, id: idB, name: '另一页保存的名字', content: externalContent });
    await mutate('global', 'update', () => button('保存方案').click(), 409);
    await page.getByRole('alert').first().waitFor();
    await expectDraft(conflictName, finalGlobal); await assertNative(empty.path, externalContent);
    await page.screenshot({ path: join(artifacts, 'conflict-keeps-draft.png') });
    const refresh = profileResponse('GET', 'global');
    await button('保留草稿，读取最新').click();
    assert.equal((await refresh).status(), 200);
    await settled(); await expectDraft(conflictName, finalGlobal);
    const resolved = await mutate('global', 'update', () => editor().press('Control+s'));
    assert.equal(resolved.profiles.find(item => item.id === idB)?.name, conflictName);
    await assertNative(empty.path, finalGlobal);
    check('A concurrent update returns 409 and preserves the name/content draft; reading the latest revision retains the draft and Ctrl+S resolves the conflict');

    const globalDraft = `${finalGlobal}\n全局草稿在切换范围后仍保留。\n`;
    await editor().fill(globalDraft);
    await selectScope('project');
    const emptyProject = await apiProfiles('project');
    assert.equal(emptyProject.path, join(defaultCwd, 'AGENTS.md'));
    assert.deepEqual(emptyProject.profiles, []); assert.equal(emptyProject.activeId, null);
    const defaultName = '默认项目约定';
    const defaultContent = '# 默认项目\n\n- 使用本项目的构建命令。\n- 与全局方案独立保存。\n';
    await fillDraft(defaultName, defaultContent);
    await page.getByRole('tab', { name: '常规', exact: true }).click();
    await page.getByRole('tab', { name: 'AGENTS.md', exact: true }).click();
    await expectDraft(defaultName, defaultContent);
    await selectScope('global'); await expectDraft(conflictName, globalDraft);
    await mutate('global', 'update', () => button('保存方案').click());
    finalGlobal = globalDraft;
    await selectScope('project'); await expectDraft(defaultName, defaultContent);
    const savedDefault = await mutate('project', 'create', () => button('保存并启用').click());
    const defaultProfile = savedDefault.profiles.find(item => item.id === savedDefault.activeId);
    assert.ok(defaultProfile); assert.equal(defaultProfile.name, defaultName);
    await assertNative(savedDefault.path, defaultContent);
    await assertNative(empty.path, finalGlobal);
    check('Global and default-project scopes preserve independent drafts across tabs and scopes, and save independent active profiles');
    await closeSettings();

    const session = await registry.create({ cwd: sessionCwd, name: '多方案作用范围隔离验收' });
    await page.goto(`${url()}?session=${encodeURIComponent(session.id)}`);
    await button('更多会话操作').waitFor();
    await openSettings(); await selectScope('project');
    const sessionProfiles = await apiProfiles('project', session.id);
    assert.equal(sessionProfiles.path, join(sessionCwd, 'AGENTS.md'));
    assert.deepEqual(sessionProfiles.profiles, []);
    const sessionName = '当前项目方案 · 中文与手机路径验证 · 保留独立作用范围';
    const sessionContent = '# 当前会话项目\n\n- 使用当前会话自己的规则。\n- 手机页面的长路径必须正确换行。\n';
    const sessionCreated = await createProfile('project', sessionName, sessionContent, true);
    assert.equal(sessionCreated.saved.activeId, sessionCreated.profile.id);
    assert.equal(sessionCreated.saved.path, join(sessionCwd, 'AGENTS.md'));
    await assertNative(sessionCreated.saved.path, sessionContent, sessionCwd);
    await assertNative(emptyProject.path, defaultContent);
    await assertNative(empty.path, finalGlobal);
    check('A selected session saves and activates profiles at its own cwd, leaving global and default-project profiles unchanged');

    const temporary = await createProfile('project', '用于删除的活动方案', '# 临时活动规则\n', true);
    assert.equal(temporary.saved.activeId, temporary.profile.id);
    const deletedActive = await mutate('project', 'delete', () => withConfirm(() => button('删除方案').click(), true));
    assert.equal(deletedActive.activeId, null);
    assert.deepEqual(deletedActive.profiles.map(item => item.id), [sessionCreated.profile.id]);
    await assertNative(deletedActive.path, null, sessionCwd);
    await selectProfile(sessionCreated.profile.id);
    await mutate('project', 'activate', () => button('启用此方案').click());
    await assertNative(deletedActive.path, sessionContent, sessionCwd);
    check('Deleting the active profile disables the native file and retains the other profile, which can then be enabled');

    await checkLayout(1440, 1000); await closeSettings();
    const mobile = await browser.newContext({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    page = await mobile.newPage(); watchPage(page);
    await page.goto(`${url()}?session=${encodeURIComponent(session.id)}`);
    await button('更多会话操作').waitFor();
    await openSettings(); await selectScope('project');
    await expectDraft(sessionName, sessionContent);
    await checkLayout(390, 844); await checkLayout(320, 568);
    check('Desktop, 390px phone and 320px phone layouts keep long paths, profile names and all actions inside the viewport and reachable');

    await checkOpeningRace(session, defaultProfile, sessionContent);
    checkIsolation(session.id);
  }
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
  console.error(error); process.exitCode = 1;
} finally {
  await browser?.close();
  await registry.shutdown();
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  report.finishedAt = new Date().toISOString();
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(artifacts, 'report.md'), [
    '# AGENTS.md profiles browser verification', '',
    `Result: ${report.failure ? 'FAIL' : 'PASS'}`, '',
    ...report.checks.map(name => `- PASS: ${name}`), '',
    ...(report.failure ? [`Failure: ${report.failure.message}`, ''] : []),
    `Static build: ${staticDir}`, '',
    'The browser used an ephemeral local HTTP server, isolated project/agent/data directories, the native context loader and MockPi.',
    'No running application service or external model was used. Screenshots and request/layout measurements are in this directory.', '',
  ].join('\n'));
  console.log(`Artifacts: ${artifacts}`);
}
