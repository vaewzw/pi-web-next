/** Browser → web → real parent/child Pi RPC → local fixture. No paid requests or real credentials. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-subagents-'));
const agentDir = join(root, 'agent'), cwd = join(root, 'workspace');
const artifacts = resolve('artifacts/subagents');
await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(artifacts, { recursive: true })]);
const checks = [], requests = [], failures = [], held = new Set();
let registry, web, browser;
const check = text => { checks.push(text); console.log('PASS', text); };
const until = async (predicate, description) => {
  const end = Date.now() + 15000;
  while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Timed out: ' + description);
};
const provider = createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const parent = body.tools.some(tool => tool.function.name === 'subagent');
    const user = body.messages.findLast(message => message.role === 'user');
    const prompt = typeof user.content === 'string' ? user.content : user.content.map(b => b.text || '').join('');
    const tools = body.messages.filter(message => message.role === 'tool');
    requests.push({ parent, prompt, tools: body.tools.map(tool => tool.function.name), effort: body.reasoning_effort, model: body.model });
    assert.equal(body.model, 'fixture'); assert.equal(body.reasoning_effort, 'high');
    if (!parent) assert.ok(!body.tools.some(tool => tool.function.name === 'subagent'));
    if (!parent && prompt.startsWith('FAIL')) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'FIXTURE_CHILD_FAILURE' } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null, usage) => res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) }) + '\n\n');
    send({ role: 'assistant', content: '' });
    const call = (name, args) => { send({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }); send({}, 'tool_calls'); res.end('data: [DONE]\n\n'); };
    if (parent && !tools.length) {
      const tasks = prompt === 'P_SHELL_STOP' ? [{ agent: 'worker', task: 'SHELL_HOLD' }]
        : prompt === 'P_CANCEL_ALL' ? Array.from({ length: 6 }, (_, i) => ({ agent: 'worker', task: `HOLD ${i}` }))
        : prompt === 'P_CHAIN' ? [{ agent: 'scout', task: 'CHAIN_FIRST' }, { agent: 'reviewer', task: 'CHAIN_SECOND {previous}' }]
        : prompt === 'P_CHAIN_FAIL' ? [{ agent: 'scout', task: 'FAIL chain' }, { agent: 'worker', task: 'MUST_NOT_START' }]
        : [{ agent: 'scout', task: 'ALPHA 调查项目结构并返回证据' }, { agent: 'worker', task: 'HOLD 单独取消此任务' }, { agent: 'reviewer', task: 'FAIL 审查错误反馈' }];
      call('subagent', { tasks, mode: prompt.startsWith('P_CHAIN') ? 'chain' : 'parallel' }); return;
    }
    if (!parent && prompt === 'SHELL_HOLD' && !tools.length) {
      call('bash', { command: `sleep 60 & child=$!; printf '%s' "$child" > '${join(cwd, 'child.pid')}'; wait`, timeout: 90 }); return;
    }
    if (!parent && prompt.startsWith('HOLD')) {
      send({ content: '正在处理独立子任务。' }); held.add(res); res.on('close', () => held.delete(res)); return;
    }
    if (!parent && prompt.startsWith('ALPHA') && !tools.length) { call('read', { path: 'README.md' }); return; }
    if (!parent && prompt.startsWith('CHAIN_SECOND')) assert.match(prompt, /CHILD_RESULT CHAIN_FIRST/);
    send({ content: parent ? 'PARENT_DONE' : `CHILD_RESULT ${prompt}` });
    send({}, 'stop', { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 });
    res.end('data: [DONE]\n\n');
  } catch (error) { failures.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end(String(error)); }
});
const deadline = setTimeout(() => { console.error('Subagent fixture exceeded deadline'); process.exit(2); }, 110000);
try {
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  await writeFile(join(cwd, 'README.md'), 'Local subagent fixture only.');
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { api: 'openai-completions', apiKey: 'fixture-only', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, compat: { supportsDeveloperRole: false, supportsStore: false }, models: [{ id: 'fixture', reasoning: true, contextWindow: 131072, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }] } } }));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture', defaultThinkingLevel: 'high', retry: { enabled: false }, compaction: { enabled: false } }));
  const env = Object.assign(Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), { PATH: process.env.PATH, TMPDIR: root, PI_OFFLINE: 'true', AWS_EC2_METADATA_DISABLED: 'true' });
  registry = new SessionRegistry({ agentDir, env, dataDir: join(root, 'data'), defaultCwd: cwd, listNative: async () => [], prewarmIdle: false });
  web = createWebServer(registry, { staticDir: resolve('dist/web') });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${web.address().port}`;
  const session = await registry.create({ cwd, name: '子代理本地验收' });
  assert.ok((await registry.metadata(session.id)).capabilities.commands.some(c => c.name === 'web-subagent-stop'), 'Extension must load');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(10000);
  page.on('pageerror', error => failures.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  await page.locator('#composer').fill('P_PARALLEL');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.subagent-task').length === 3, null, { timeout: 15000 });
  await until(() => held.size === 1, 'Child hold request');
  await page.waitForFunction(() => document.querySelector('.subagent-complete') && document.querySelector('.subagent-error.subagent-task'), null, { timeout: 15000 });
  const scout = page.locator('.subagent-task').first();
  await scout.locator('.subagent-detail > summary').click();
  await scout.getByText('CHILD_RESULT ALPHA 调查项目结构并返回证据', { exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '停止执行子代理', exact: true }).click();
  await page.waitForFunction(() => !!document.querySelector('.subagent-cancelled'), null, { timeout: 15000 });
  await page.getByText('PARENT_DONE', { exact: true }).waitFor();
  await until(() => held.size === 0, 'Cancelled child closes HTTP request');
  const detail = await registry.detail(session.id);
  const result = Object.values(detail.snapshot.state.tools).find(tool => tool.toolName === 'subagent');
  assert.deepEqual(result.result.details.tasks.map(task => task.status), ['complete', 'cancelled', 'error']);
  assert.equal(result.status, 'error');
  assert.ok(result.result.details.tasks[0].activity.some(item => item.name === 'read' && item.status === 'complete'));
  const transcript = (await registry.command(session.id, { type: 'get_messages' })).data.messages;
  assert.ok(transcript.find(message => message.toolName === 'subagent').usage.totalTokens > 0);
  const stats = (await registry.command(session.id, { type: 'get_session_stats' })).data;
  assert.ok(stats.tokens.total >= 60);
  assert.ok(requests.filter(r => !r.parent && r.prompt.startsWith('ALPHA')).every(r => !r.tools.includes('bash') && !r.tools.includes('write')));
  check('Real children inherit model/thinking; inspect tools are restricted; progress, partial failure, usage and individual cancel work');
  await page.reload();
  await page.locator('.subagent-detail > summary').first().click();
  await page.getByText('CHILD_RESULT ALPHA 调查项目结构并返回证据', { exact: true }).waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.locator('.subagent-group').scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    const box = await page.locator('.subagent-group').boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width);
    await page.screenshot({ path: join(artifacts, `${width}.png`) });
  }
  await page.locator('#composer').fill('保留我的草稿');
  await page.getByRole('button', { name: '重新委派执行子代理', exact: true }).click();
  assert.match(await page.locator('#composer').inputValue(), /^保留我的草稿[\s\S]*HOLD 单独取消此任务/);
  assert.equal(await page.locator('#composer').evaluate(el => el === document.activeElement), true);
  check('Refresh retains results; desktop/mobile layouts fit; retry fills draft without sending');
  await registry.close(session.id);
  const restored = await registry.detail(session.id);
  assert.deepEqual(Object.values(restored.snapshot.state.tools).find(t => t.toolName === 'subagent').result.details.tasks.map(t => t.status), ['complete', 'cancelled', 'error']);
  check('Native transcript restores child results after parent process reopens');
  for (const prompt of ['P_CHAIN', 'P_CHAIN_FAIL', 'P_CANCEL_ALL', 'P_SHELL_STOP']) {
    const s = await registry.create({ cwd, name: prompt });
    const start = requests.length;
    await registry.command(s.id, { type: 'prompt', message: prompt });
    if (prompt === 'P_SHELL_STOP') {
      let pid;
      await until(async () => {
        try { pid = (await readFile(join(cwd, 'child.pid'), 'utf8')).trim(); return Boolean(pid); } catch { return false; }
      }, 'Child shell started');
      await registry.stop(s.id);
      await until(async () => {
        try { return (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1]?.[0] === 'Z'; }
        catch (error) { if (error.code === 'ENOENT') return true; throw error; }
      }, 'Child shell descendants terminated');
      check('Parent stop terminates the child agent’s active shell descendants');
    } else if (prompt === 'P_CANCEL_ALL') {
      await until(() => held.size === 4, 'Four active children, two queued');
      await registry.stop(s.id);
      await until(() => held.size === 0, 'Parent stop closes all children');
      assert.equal(requests.slice(start).filter(r => !r.parent).length, 4);
      const cancelled = Object.values((await registry.detail(s.id)).snapshot.state.tools).find(t => t.toolName === 'subagent');
      assert.ok(cancelled.result.details.tasks.every(t => t.status === 'cancelled'));
      check('Concurrency is capped at four; parent stop cancels active and queued work');
    } else {
      await until(async () => {
        const d = await registry.detail(s.id);
        return !d.snapshot.state.busy && Object.values(d.snapshot.state.tools).some(t => t.toolName === 'subagent');
      }, prompt);
      const d = await registry.detail(s.id);
      const tasks = Object.values(d.snapshot.state.tools).find(t => t.toolName === 'subagent').result.details.tasks;
      assert.deepEqual(tasks.map(t => t.status), prompt === 'P_CHAIN' ? ['complete', 'complete'] : ['error', 'skipped']);
      check(prompt === 'P_CHAIN' ? 'Chain passes previous output to the next isolated agent' : 'Failed chain skips remaining steps');
    }
    await registry.close(s.id);
  }
  assert.ok(!requests.some(r => r.prompt === 'MUST_NOT_START'));
  assert.deepEqual(failures, []);
} catch (error) { failures.push(error.stack || String(error)); console.error(error); process.exitCode = 1; }
finally {
  await browser?.close(); await registry?.shutdown();
  if (web) { web.closeAllConnections(); await new Promise(resolve => web.close(resolve)); }
  provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  await writeFile(join(artifacts, 'report.json'), JSON.stringify({ checks, failures, requests }, null, 2));
  await rm(root, { recursive: true, force: true }); clearTimeout(deadline);
}
