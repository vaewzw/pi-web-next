/** Smoothness profile: real built pi-web + unmodified pi CLI + local markdown stream.
 * node scripts/profile-smoothness.mjs [--cpu 4] [--web <other web build>] [--profile] [--autosize]
 * No real providers, credentials, ~/.pi files or production sessions are used.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createFixtureEnvironment } from './mock-provider.mjs';

const project = resolve(fileURLToPath(new URL('..', import.meta.url)));
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const cpu = Number(arg('--cpu', '4'));
const dist = resolve(project, arg('--dist', 'dist'));
const pause = ms => new Promise(done => setTimeout(done, ms));

const section = i => `## 第 ${i} 节：实现说明\n\n这一段说明模块的职责，包括 **状态管理**、\`client.ts\` 的事件合并以及[链接](https://example.com)。` +
  `渲染时需要保持选区与滚动位置稳定，避免长回复出现跳动。\n\n- 列表项一：处理增量事件\n- 列表项二：合并到状态\n- 列表项三：提交到界面\n\n` +
  '```ts\nexport function reduce(state: State, event: Event): State {\n  if (event.type === "delta") return { ...state, text: state.text + event.delta };\n  return state;\n}\n```\n\n' +
  '| 字段 | 含义 |\n| --- | --- |\n| busy | 是否运行 |\n| text | 正文 |\n\n';
const longAnswer = Array.from({ length: 40 }, (_, i) => section(i + 1)).join('');
const provider = createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const prompt = JSON.stringify(body.messages?.at(-1)?.content ?? '');
  const stream = prompt.includes('[stream]');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
  send({ role: 'assistant', content: '' });
  // Real providers send ~3-12 characters every 15-40 ms.
  for (const part of longAnswer.match(/.{1,6}/gs)) { send({ content: part }); if (stream) await pause(16); }
  send({}, 'stop');
  res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) + '\n\ndata: [DONE]\n\n');
  res.end();
});
await new Promise(done => provider.listen(0, '127.0.0.1', done));
const fixture = await createFixtureEnvironment(`http://127.0.0.1:${provider.address().port}/v1`);
const port = await new Promise(done => { const s = netServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); }); });
const origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [join(dist, 'server/index.js')], { cwd: project, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port),
  PI_WEB_TOKEN: '', PI_WEB_ACCESS_TOKEN: '', PI_WEB_RESTART_SERVICE: '', PI_WEB_PREWARM: 'off', PI_OFFLINE: 'true',
  HTTPS_PROXY: '', HTTP_PROXY: '', PI_WEB_DATA_DIR: join(fixture.root, 'web-data'), PI_WEB_DEFAULT_CWD: fixture.cwd, PI_CODING_AGENT_DIR: fixture.agentDir } , stdio: 'ignore' });
const until = async (test, what, timeout = 60000) => { const end = Date.now() + timeout; while (Date.now() < end) { try { if (await test()) return; } catch {} await pause(100); } throw new Error('timeout: ' + what); };
await until(async () => (await fetch(`${origin}/api/bootstrap`)).ok, 'boot');

const browser = await chromium.launch({ headless: true, args: ['--disable-features=LocalNetworkAccessChecks'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
const errors = []; page.on('pageerror', e => errors.push(e.message));
// --web serves another web build (e.g. unminified) through the same server.
const webOverride = arg('--web', '');
if (webOverride) await page.route(`${origin}/**`, async route => {
  const path = new URL(route.request().url()).pathname;
  if (path.startsWith('/api/')) return route.continue();
  const file = join(resolve(webOverride), path === '/' ? 'index.html' : path);
  try { await route.fulfill({ path: file }); } catch { await route.continue(); }
});
await page.goto(origin);
await page.locator('.new-session-button').click();
await page.getByLabel('项目目录', { exact: false }).fill(fixture.cwd);
await page.getByPlaceholder('这次准备做什么？').fill('流畅度测量');
await page.getByRole('button', { name: '创建会话', exact: true }).click();
await page.locator('#composer').waitFor().catch(async e => { console.log(await page.locator('body').innerText()); throw e; });
await until(async () => (await page.locator('.connection-indicator').innerText()).includes('已连接'), 'connected').catch(async e => { console.log(await page.locator('body').innerText()); throw e; });
const idle = () => until(async () => !(await page.locator('.stop-button').count()), 'settle', 120000);
const send = async text => { await page.locator('#composer').fill(text); await page.locator('.send-button').click(); await pause(300); };
// Seed history: each reply is ~14k characters of Markdown.
for (let i = 0; i < (process.argv.includes('--autosize') ? 0 : 8); i++) { await send(`历史问题 ${i}`); await idle(); }

if (process.argv.includes('--autosize')) {
  const h = () => page.locator('#composer').evaluate(e => e.getBoundingClientRect().height);
  const box = page.locator('#composer'); await box.click(); await box.fill('');
  const empty = await h();
  for (let i = 0; i < 8; i++) { await page.keyboard.type('第' + i + '行内容'); await page.keyboard.press('Shift+Enter'); }
  const grown = await h();
  for (let i = 0; i < 40; i++) await page.keyboard.press('Backspace');
  const shrunk = await h();
  await box.fill('一行'); const replaced = await h();
  await box.fill(Array(12).fill('长').join('\n')); const capped = await h();
  await box.fill(''); const cleared = await h();
  console.log(JSON.stringify({ autosize: { empty, grown, shrunk, replaced, capped, cleared } }));
  await browser.close(); server.kill('SIGTERM'); provider.close(); await fixture.cleanup(); process.exit(0);
}
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
const startProbeOnly = () => page.evaluate(() => {
  const p = window.__probe = { frames: [], long: [], events: [], last: performance.now(), run: true };
  const tick = t => { p.frames.push(t - p.last); p.last = t; if (p.run) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  p.lo = new PerformanceObserver(l => l.getEntries().forEach(e => p.long.push(e.duration))); p.lo.observe({ type: 'longtask' });
  p.eo = new PerformanceObserver(l => l.getEntries().forEach(e => { if (/key|input|pointer|click/.test(e.name)) p.events.push({ name: e.name, d: e.duration }); }));
  p.eo.observe({ type: 'event', durationThreshold: 16, buffered: false });
});
const profiling = process.argv.includes('--profile');
if (profiling) await cdp.send('Profiler.enable');
const startProbe = async () => { if (profiling) await cdp.send('Profiler.start'); await startProbeOnly(); };
const topSelf = profile => {
  const byId = new Map(profile.nodes.map(n => [n.id, n])); const self = new Map();
  const dt = profile.timeDeltas; let total = 0;
  profile.samples.forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const key = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`; self.set(key, (self.get(key) ?? 0) + (dt[i] ?? 0)); total += dt[i] ?? 0; });
  return [...self].filter(([k]) => !k.startsWith('(idle)') && !k.startsWith('(program)')).sort((a, b) => b[1] - a[1]).slice(0, 18).map(([k, v]) => `${(v / 1000).toFixed(0).padStart(5)}ms ${k}`).join('\n');
};
const stopProbe = async () => {
  const r = await page.evaluate(() => { const p = window.__probe; p.run = false; p.lo.disconnect(); p.eo.disconnect(); return { frames: p.frames.slice(2), long: p.long, events: p.events }; });
  if (profiling) console.log(topSelf((await cdp.send('Profiler.stop')).profile));
  return r;
};
const summarize = (name, r) => {
  const f = [...r.frames].sort((a, b) => a - b), q = x => f[Math.min(f.length - 1, Math.floor(f.length * x))] ?? 0;
  const keys = r.events.map(e => e.d).sort((a, b) => a - b);
  const out = { scenario: name, frames: f.length, frameP50: +q(.5).toFixed(1), frameP95: +q(.95).toFixed(1), frameMax: +(f.at(-1) ?? 0).toFixed(1),
    jank50: f.filter(x => x > 50).length, longTasks: r.long.length, longTaskTotal: Math.round(r.long.reduce((a, b) => a + b, 0)), longTaskMax: Math.round(Math.max(0, ...r.long)),
    slowEvents: keys.length, eventMax: Math.round(keys.at(-1) ?? 0) };
  console.log(JSON.stringify(out)); return out;
};
const results = [];

// 1. Idle typing with long history.
await page.locator('#composer').click();
await startProbe();
await page.keyboard.type('这是一段在长历史会话里输入的测试文字，用来测量按键延迟。abcdefghijklmnopqrstuvwxyz', { delay: 30 });
results.push(summarize('idle-typing', await stopProbe()));
await page.locator('#composer').fill('');

// 2. Scrolling through history.
await startProbe();
for (let i = 0; i < 40; i++) { await page.mouse.move(700, 500); await page.mouse.wheel(0, -400); await pause(30); }
for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 400); await pause(30); }
results.push(summarize('scroll-history', await stopProbe()));
await page.locator('.jump-latest').click().catch(() => {});

// 3. Streaming a long Markdown reply while pinned to the bottom.
await page.locator('#composer').fill('[stream] 长回复');
await startProbe();
await page.locator('.send-button').click();
// Sample the distance from the bottom while streaming; following must hold.
const gaps = [];
for (let i = 0; i < 12; i++) { await pause(500); gaps.push(await page.evaluate(() => { const e = document.querySelector('.conversation-scroll'); return Math.round(e.scrollHeight - e.clientHeight - e.scrollTop); })); }
results.push(summarize('streaming-pinned', await stopProbe()));
console.log(JSON.stringify({ bottomGapPx: gaps }));

// 4. Typing while the reply streams.
await page.locator('#composer').click();
await startProbe();
await page.keyboard.type('流式输出期间继续输入补充说明，检查输入框是否卡顿。abcdefghij', { delay: 30 });
results.push(summarize('streaming-typing', await stopProbe()));
await page.locator('#composer').fill('');
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
await idle();

console.log(JSON.stringify({ cpu, dist, errors }));
await browser.close(); server.kill('SIGTERM'); provider.close(); await fixture.cleanup();
