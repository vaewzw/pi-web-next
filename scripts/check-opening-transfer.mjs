/** Read-only capture, isolated replay: node --import tsx scripts/check-opening-transfer.mjs 'session name' */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createWebServer } from '../server/http.ts';
const name = process.argv[2];
if (!name) throw new Error('Specify the existing session to capture read-only.');
const config = await readFile('deploy/hub.env', 'utf8');
let token = config.split('\n').find(line => line.startsWith('PI_WEB_TOKEN='))?.slice(13).trim();
if (token && [34, 39].includes(token.charCodeAt(0)) && token[0] === token.at(-1)) token = token.slice(1, -1);
const headers = token ? { Authorization: 'Bearer ' + token } : {};
async function get(path) {
  const response = await fetch('http://127.0.0.1:5951' + path, { headers, signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, 200); return response.json();
}
const summary = (await get('/api/sessions')).sessions.find(session => session.name === name);
assert.ok(summary?.runtimeId, 'Expected an existing managed session with that exact name.');
const detail = await get('/api/sessions/' + encodeURIComponent(summary.runtimeId));
assert.equal(detail.snapshot.state.busy, false, 'Replay requires an idle captured session.');
const boot = await get('/api/bootstrap');
const facade = {
  bootstrap: () => ({ ...boot, authRequired: false }), list: async () => [detail.session], detail: async () => detail, opening: async () => detail,
  previews: async () => ({ previews: [] }), restartStatus: () => ({ supported: false, state: 'idle', busySessions: 0 }),
  subscribe: async (_id, _cursor, listener) => {
    listener({ type: 'replay', cursor: detail.snapshot.cursor, events: [] });
    listener({ type: 'session', session: detail.session }); return () => {};
  },
};
// Reuse the actual Hub relay on an ephemeral port, without changing its deployment.
const python = [
  'import sys', 'from http.server import ThreadingHTTPServer', 'from urllib.parse import urlsplit',
  'sys.path.insert(0, sys.argv[1])', 'import server as hub',
  "app = {'host': '127.0.0.1', 'port': int(sys.argv[2]), 'prefix': '/pinext', 'proxy_origin': True, 'name': 'opening replay'}",
  'class Relay(hub.Handler):', '    def do_GET(self):',
  "        sub = urlsplit(self.path).path[len('/pinext'):] or '/'",
  "        if self.headers.get('Upgrade', '').lower() == 'websocket':", '            return self._proxy_ws(app, sub)',
  '        return self._proxy_http(app, sub)', '    do_HEAD = do_GET',
  '    def _should_inject(self, headers):', '        return False',
  '    def log_message(self, *args):', '        pass',
  "server = ThreadingHTTPServer(('127.0.0.1', 0), Relay)", 'print(server.server_address[1], flush=True)', 'server.serve_forever()',
].join('\n');
const report = { measuredAt: new Date().toISOString(), name,
  method: 'Same idle real-session snapshot captured read-only, replayed via production createWebServer and actual Hub relay code on temporary loopback ports. 400 kbit/s download and 120 ms latency after sidebar readiness. Native startup excluded. No transcript contents or credentials saved.', runs: [], errors: [] };
const browser = await chromium.launch({ headless: true });
try {
  for (const fixed of [false, true]) {
    const backend = createWebServer(facade, { staticDir: resolve('dist/web') });
    if (!fixed) backend.prependListener('request', (_request, response) => {
      const writeHead = response.writeHead.bind(response);
      response.writeHead = (status, headers) => {
        const old = { ...headers };
        if (String(old['Content-Type']).startsWith('application/json')) delete old['Content-Length'];
        return writeHead(status, old);
      };
    });
    backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
    const proxy = spawn('python3', ['-u', '-c', python, resolve('../hub'), String(backend.address().port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; proxy.stderr.on('data', chunk => { stderr += chunk; });
    let context;
    try {
      const port = await Promise.race([
        once(proxy.stdout, 'data').then(([data]) => Number(String(data).trim())),
        once(proxy, 'exit').then(() => { throw new Error('Proxy stopped: ' + stderr.slice(-500)); }),
      ]);
      assert.ok(Number.isInteger(port) && port > 0);
      context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const page = await context.newPage(); page.on('pageerror', error => report.errors.push(error.message));
      await page.goto('http://127.0.0.1:' + port + '/pinext/', { waitUntil: 'domcontentloaded' });
      const button = page.locator('.session-item'); await button.waitFor();
      const cdp = await context.newCDPSession(page); await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 120, downloadThroughput: 50000, uploadThroughput: 50000 });
      const nextDetail = page.waitForResponse(response => new URL(response.url()).pathname === '/pinext/api/sessions/' + summary.runtimeId);
      await button.evaluate(element => { window.openClickAt = performance.now(); element.click(); });
      const response = await nextDetail; await response.finished();
      await page.waitForSelector('.conversation-scroll', { timeout: 60000 });
      const historyVisibleMs = await page.evaluate(() => Math.round(performance.now() - window.openClickAt));
      await page.locator('.connection-indicator').filter({ hasText: '已连接' }).waitFor();
      const connectedMs = await page.evaluate(() => Math.round(performance.now() - window.openClickAt));
      const timing = response.request().timing(); const sizes = await response.request().sizes();
      assert.deepEqual(await response.json(), detail);
      assert.equal(response.headers()['content-encoding'], fixed ? 'gzip' : undefined);
      report.runs.push({ fixed, historyVisibleMs, connectedMs, detailMs: Math.round(timing.responseEnd), ttfbMs: Math.round(timing.responseStart), bodyBytes: sizes.responseBodySize, encoding: response.headers()['content-encoding'] ?? null });
      console.log(JSON.stringify(report.runs.at(-1)));
    } finally {
      await context?.close();
      if (proxy.exitCode === null && proxy.signalCode === null) {
        const stopped = once(proxy, 'exit'); proxy.kill('SIGTERM'); await stopped;
      }
      backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    }
  }
  assert.deepEqual(report.errors, []);
} finally {
  await browser.close(); await mkdir('artifacts/opening-diagnosis', { recursive: true });
  await writeFile('artifacts/opening-diagnosis/transfer-comparison.json', JSON.stringify(report, null, 2) + '\n');
}
