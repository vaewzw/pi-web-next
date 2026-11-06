/** Read-only real-history capture; replay both builds under identical network
 * conditions through the production HTTP server and the actual Hub gzip relay.
 * No transcript content, credentials or screenshots are saved.
 * node --import tsx scripts/benchmark-opening-speed.mjs [managed-session-id]
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createWebServer } from '../server/http.ts';
import { windowSessionHistory } from '../shared/session-history.ts';
import { createSessionState } from '../shared/session-state.ts';

const id = process.argv[2] || 'a7415a04-86a0-4a3b-9483-a8e340351c16';
const get = async path => { const response = await fetch(`http://127.0.0.1:5951${path}`, { signal: AbortSignal.timeout(60000) }); assert.equal(response.status, 200); return response.json(); };
const detail = await get(`/api/sessions/${encodeURIComponent(id)}`);
assert.equal(detail.snapshot.state.busy, false, 'Capture an idle managed session');
const boot = await get('/api/bootstrap');
const other = { ...detail, session: { ...detail.session, id: 'benchmark-other', runtimeId: 'benchmark-other', name: 'benchmark-other', sessionFile: undefined }, snapshot: { type: 'snapshot', cursor: { epoch: 'benchmark-other', sequence: 0 }, state: createSessionState([{ role: 'user', timestamp: 0, content: 'benchmark other session' }]) } };
const pick = target => target === id ? detail : other;
const facade = {
  bootstrap: () => ({ ...boot, authRequired: false }), list: async () => [detail.session, other.session], detail: async target => pick(target),
  opening: async (target, limit, cursor) => {
    const full = pick(target);
    return { ...full, snapshot: cursor?.epoch === full.snapshot.cursor.epoch && cursor.sequence === full.snapshot.cursor.sequence
      ? { type: 'replay', cursor, events: [] }
      : { ...full.snapshot, state: windowSessionHistory(full.snapshot.state, limit) } };
  },
  previews: async () => ({ previews: [] }), restartStatus: () => ({ supported: false, state: 'idle', busySessions: 0 }),
  subscribe: async (target, cursor, listener) => {
    const full = pick(target);
    listener(cursor?.epoch === full.snapshot.cursor.epoch ? { type: 'replay', cursor: full.snapshot.cursor, events: [] } : full.snapshot);
    listener({ type: 'session', session: full.session }); return () => {};
  },
};
const python = [
  'import sys', 'from http.server import ThreadingHTTPServer', 'from urllib.parse import urlsplit',
  'sys.path.insert(0, sys.argv[1])', 'import server as hub',
  "app = {'host':'127.0.0.1','port':int(sys.argv[2]),'prefix':'/pinext','proxy_origin':True,'name':'opening benchmark'}",
  'class Relay(hub.Handler):', '    def do_GET(self):',
  "        sub = urlsplit(self.path).path[len('/pinext'):] or '/'",
  "        if self.headers.get('Upgrade', '').lower() == 'websocket': return self._proxy_ws(app, sub)",
  '        return self._proxy_http(app, sub)', '    do_HEAD = do_GET',
  '    def _should_inject(self, headers): return False', '    def log_message(self, *args): pass',
  "server = ThreadingHTTPServer(('127.0.0.1',0),Relay)", 'print(server.server_address[1],flush=True)', 'server.serve_forever()',
].join('\n');
const report = { measuredAt: new Date().toISOString(), sessionId: id, messages: detail.snapshot.state.messages.length,
  method: 'Same idle real-session snapshot, production HTTP handler and actual Hub gzip relay, 200 KB/s download and 80 ms latency. Sidebar/assets loaded before timing. Native process startup excluded. Warm = return from another session. Three runs per build.', runs: [], pageErrors: [] };
const browser = await chromium.launch({ headless: true });
try {
  for (const version of ['baseline', 'candidate']) {
    const backend = createWebServer(facade, { staticDir: resolve(`artifacts/session-opening/${version}-web`) });
    backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
    const proxy = spawn('python3', ['-u', '-c', python, resolve('../hub'), String(backend.address().port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; proxy.stderr.on('data', data => { stderr += data; });
    try {
      const port = await Promise.race([once(proxy.stdout, 'data').then(([data]) => Number(String(data).trim())), once(proxy, 'exit').then(() => { throw new Error(stderr.slice(-500)); })]);
      for (let round = 0; round < 3; round++) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
        try {
          const page = await context.newPage(); page.on('pageerror', error => report.pageErrors.push(error.message));
          await page.goto(`http://127.0.0.1:${port}/pinext/`);
          await page.locator('.session-item').first().waitFor();
          const cdp = await context.newCDPSession(page); await cdp.send('Network.enable');
          await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 80, downloadThroughput: 200000, uploadThroughput: 200000 });
          for (const kind of ['initial', 'return']) {
            if (kind === 'return') {
              await page.locator('.session-item[title="benchmark-other"]').click();
              await page.getByText('benchmark other session', { exact: true }).waitFor();
            }
            const responseReady = page.waitForResponse(response => new URL(response.url()).pathname === `/pinext/api/sessions/${id}`);
            const target = page.locator('.session-item').filter({ has: page.locator('.session-item-title > span', { hasText: detail.session.name }) });
            await target.evaluate(element => { window.openClickAt = performance.now(); element.click(); });
            const response = await responseReady; await response.finished();
            await page.locator('.workspace-loading').waitFor({ state: 'detached' });
            await page.locator('.conversation-scroll').waitFor();
            const visibleMs = await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(performance.now() - window.openClickAt))))));
            const sizes = await response.request().sizes();
            const payload = await response.json();
            const run = { version, round, kind, visibleMs, responseBytes: sizes.responseBodySize, encoding: response.headers()['content-encoding'] ?? null, payloadType: payload.snapshot.type, decodedBytes: Buffer.byteLength(JSON.stringify(payload)) };
            report.runs.push(run); console.log(JSON.stringify(run));
          }
        } finally { await context.close(); }
      }
    } finally {
      if (proxy.exitCode === null && proxy.signalCode === null) { const ended = once(proxy, 'exit'); proxy.kill('SIGTERM'); await ended; }
      backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    }
  }
  assert.deepEqual(report.pageErrors, []);
} finally {
  await browser.close(); await mkdir('artifacts/session-opening', { recursive: true });
  await writeFile('artifacts/session-opening/benchmark.json', JSON.stringify(report, null, 2));
}
