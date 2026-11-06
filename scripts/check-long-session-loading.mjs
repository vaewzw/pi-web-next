/** Isolated synthetic benchmark and regressions; no live sessions or models.
 * node --import tsx scripts/check-long-session-loading.mjs
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const project = resolve('.');
const artifacts = resolve(process.env.PI_WEB_ARTIFACTS || 'artifacts/long-session-loading-2026-10-18');
const before = resolve(artifacts, 'before');
await mkdir(artifacts, { recursive: true });
const report = { method: 'Synthetic single turn, production React, local Chromium, no network/CPU throttling. Before/after mount includes synchronous layout. WebSocket fallback payloads use the same isolated journal. No provider calls or production writes.', checks: [], browser: {}, snapshots: {}, errors: [] };
const check = name => { report.checks.push(name); console.log('PASS ' + name); };
const root = await mkdtemp(join(tmpdir(), 'pi-long-loading-'));
let registry, browser, server;
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Conversation } from './web/components/Conversation';
import { createSessionState } from './shared/session-state';
let root = createRoot(document.getElementById('root'));
const text = 'A **synthetic** paragraph with [link](https://example.invalid) and readable text.\\n\\n'.repeat(20);
const long = createSessionState([{role:'user',timestamp:1,content:'Long task'}, ...Array.from({length:360},(_,i)=>({role:'assistant',timestamp:i+2,content:[{type:'text',text:'PART_'+i+'\\n\\n'+text}]}))]);
const short = createSessionState([{role:'user',timestamp:1000,content:'SHORT_SESSION_ONLY'}]);
window.mount = () => {
  flushSync(()=>root.unmount()); root=createRoot(document.getElementById('root'));
  const start=performance.now();
  flushSync(()=>root.render(<Conversation key="long" sessionId="long" state={long}/>));
  document.querySelector('.conversation-scroll').getBoundingClientRect();
  return {ms:performance.now()-start, markdown:document.querySelectorAll('.markdown').length, nodes:document.querySelectorAll('*').length};
};
window.switchTo = (id) => flushSync(()=>root.render(<Conversation key={id} sessionId={id} state={id==='long'?long:short}/>));
`;
const styles = (await Promise.all((await readdir('dist/web/assets')).filter(name => name.endsWith('.css')).map(name => readFile(join('dist/web/assets', name), 'utf8')))).join('\n').replace(/@font-face\s*\{[^}]+\}/g, '');
try {
  registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, prewarmIdle: false, listNative: async () => [], processFactory: options => {
    const rpc = new MockPi(options);
    rpc.messages = Array.from({ length: 1200 }, (_, timestamp) => ({ role: timestamp % 2 ? 'assistant' : 'user', timestamp, content: timestamp % 2 ? [{ type: 'text', text: 'SYNTHETIC HISTORY '.repeat(500) }] : 'Question ' + timestamp }));
    return rpc;
  } });
  const session = await registry.create({ cwd: root });
  for (const [name, limit] of [['before', undefined], ['after', 30]]) {
    let snapshot;
    const start = performance.now();
    const detach = await registry.subscribe(session.id, { epoch: 'preview-fixture', sequence: 0 }, frame => { if (frame.type === 'snapshot') snapshot = frame; }, limit);
    detach();
    report.snapshots[name] = { bytes: Buffer.byteLength(JSON.stringify(snapshot)), messages: snapshot.state.messages.length, snapshotMs: performance.now() - start };
  }
  assert.equal(report.snapshots.after.messages, 30);
  assert.ok(report.snapshots.after.bytes < report.snapshots.before.bytes / 20);
  assert.equal((await registry.detail(session.id)).snapshot.state.messages.length, 1200);
  check('Cold-preview fallback transfers recent history and keeps complete authoritative history available');
  browser = await chromium.launch({ headless: true });
  // Force only the preview/live epoch boundary, using the real HTTP handler,
  // browser client, WebSocket transport and journal on temporary loopback ports.
  const opening = registry.opening.bind(registry);
  registry.opening = async (...args) => {
    const detail = await opening(...args);
    assert.equal(detail.snapshot.type, 'snapshot');
    return { ...detail, preview: true, snapshot: { ...detail.snapshot, cursor: { epoch: 'preview-fixture', sequence: 0 } } };
  };
  server = createWebServer(registry, { staticDir: resolve('dist/web') });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const integration = await browser.newPage();
  integration.on('pageerror', error => report.errors.push(error.message));
  const wire = [];
  integration.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    const frame = JSON.parse(String(payload));
    if (frame.type === 'snapshot') wire.push({ bytes: Buffer.byteLength(String(payload)), messages: frame.state.messages.length, remaining: frame.state.history?.remaining });
  }));
  await integration.goto(`http://127.0.0.1:${server.address().port}/?session=${session.id}`);
  await integration.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
  await integration.waitForFunction(() => document.querySelectorAll('.message').length === 30);
  assert.equal(wire.length, 1);
  assert.equal(wire[0].messages, 30);
  assert.equal(wire[0].remaining, 1170);
  report.coldOpeningWire = wire;
  check('Production browser preserves the 30-message HTTP window across a preview/live WebSocket epoch change');
  await integration.close();
  for (const version of ['before', 'after']) {
    const bundle = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: project }, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent', plugins: [{ name: 'saved-sources', setup(builder) {
      if (version !== 'before') return;
      builder.onLoad({ filter: /\.(ts|tsx)$/ }, async args => {
        if (args.path.includes('/node_modules/')) return;
        let contents;
        try { contents = await readFile(join(before, relative(project, args.path)), 'utf8'); } catch { return; }
        return { contents, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts', resolveDir: dirname(args.path) };
      });
    } }] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', error => report.errors.push(error.message));
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
    await page.addStyleTag({ content: styles + '\nhtml,body,#root{height:100%}.conversation-wrap{height:100%}' });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const samples = [];
    for (let i = 0; i < 3; i++) samples.push(await page.evaluate(() => window.mount()));
    report.browser[version] = { samples, medianMs: samples.map(s => s.ms).sort((a, b) => a - b)[1] };
    if (version === 'after') {
      assert.equal(samples.at(-1).markdown, 90);
      check('A 360-message single reply initially mounts only 90 Markdown blocks');
      await page.locator('.conversation-scroll').evaluate(el => { el.scrollTop = 0; });
      const anchor = await page.locator('[data-message-key]').first().evaluate(el => ({ key: el.dataset.messageKey, top: el.getBoundingClientRect().top }));
      await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
      const loaded = await page.locator('.markdown').count();
      assert.ok(loaded > 90 && loaded < 360);
      const top = await page.locator(`[data-message-key="${anchor.key}"]`).evaluate(el => el.getBoundingClientRect().top);
      assert.ok(Math.abs(top - anchor.top) < 3, 'Long-reply history anchor moved');
      check('Loading another portion of a long reply expands history and preserves its reading position');
      await page.getByRole('button', { name: '加载全部', exact: true }).click();
      assert.equal(await page.locator('.markdown').count(), 360);
      await page.getByText('Long task', { exact: true }).waitFor();
      assert.equal(await page.locator('.history-loader').count(), 0);
      check('Load all exposes all 360 reply blocks and the original prompt');
      await page.evaluate(() => window.switchTo('short'));
      await page.getByText('SHORT_SESSION_ONLY', { exact: true }).waitFor();
      await page.evaluate(() => window.switchTo('long'));
      assert.equal(await page.locator('.markdown').count(), 90);
      assert.equal(await page.getByText('SHORT_SESSION_ONLY', { exact: true }).count(), 0);
      check('Switching back resets expanded history and isolates session content');
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: join(artifacts, 'mobile.png') });
      check('Long single reply fits the mobile viewport');
    }
    await page.close();
  }
  assert.deepEqual(report.errors, []);
  console.log(JSON.stringify({ snapshots: report.snapshots, mountMedianMs: Object.fromEntries(Object.entries(report.browser).map(([key, value]) => [key, value.medianMs])) }, null, 2));
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1; console.error(error);
} finally {
  await browser?.close(); await registry?.shutdown();
  if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  await rm(root, { recursive: true, force: true });
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
