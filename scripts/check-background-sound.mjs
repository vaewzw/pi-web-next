/** Build first, then: node --import tsx scripts/check-background-sound.mjs
 *
 * Verifies the completion chime still fires while the tab is in the background.
 * Headless Chrome always reports a visible document, so the page installs a
 * faithful hidden-tab simulation: visibilityState flips to "hidden" and
 * requestAnimationFrame stops delivering frames, exactly like a backgrounded
 * tab. Audio is stubbed so we can count scheduled notes and drive resume()
 * denial. Two audio environments are covered:
 *   permissive - a hidden tab may resume audio, so the cue must be immediate;
 *   denying     - resume() fails while hidden, so the cue must be replayed on
 *                 return instead of being dropped.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { SessionRegistry } from '../server/session-registry.ts';
import { createWebServer } from '../server/http.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-sound-background-'));
const artifacts = resolve('artifacts/sound-background');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], observations: {}, pageErrors: [] };
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };

/** Hidden-tab simulation plus an instrumented AudioContext. */
const PROBE = `
  window.__tones = []; window.__resumes = 0; window.__denied = 0; window.__hidden = false;
  const pending = new Map(); let nextFrame = 0;
  const realRaf = window.requestAnimationFrame.bind(window);
  const realCancel = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => {
    if (!window.__hidden) return realRaf(callback);
    const handle = ++nextFrame; pending.set(handle, callback); return handle;
  };
  window.cancelAnimationFrame = handle => { pending.delete(handle); realCancel(handle); };
  window.__setHidden = value => {
    if (window.__hidden === value) return;
    window.__hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
    if (value) { if (window.__audioMode === 'denying' && window.__ctx) window.__ctx.state = 'suspended'; return; }
    const queued = [...pending.values()]; pending.clear();
    for (const callback of queued) realRaf(callback);
  };
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => window.__hidden ? 'hidden' : 'visible' });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => window.__hidden });
  window.__audioMode = 'permissive';
  class FakeContext {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = { kind: 'destination' }; window.__ctx = this; }
    resume() {
      if (window.__audioMode === 'denying' && window.__hidden) { window.__denied++; return Promise.reject(new Error('gesture required')); }
      this.state = 'running'; window.__resumes++; return Promise.resolve();
    }
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, connect: null };
      osc.connect = node => node;
      osc.start = () => window.__tones.push({ frequency: osc.frequency.value, at: performance.now() });
      osc.stop = () => {};
      return osc;
    }
    createGain() {
      const gain = { gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} } };
      gain.connect = node => node;
      return gain;
    }
  }
  Object.defineProperty(window, 'AudioContext', { value: FakeContext, configurable: true });
`;

let browser;
const finishRun = async (page, rpc, text) => {
  await page.locator('#composer').fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.busy-caption'));
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: Date.now(), content: [] } });
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '完成' } });
  rpc.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '完成' }] } });
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
};

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await registry.create({ cwd: root, name: '后台提示音' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(PROBE);
  const page = await context.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  await page.locator('#composer').waitFor();
  const tones = () => page.evaluate(() => window.__tones.length);
  const rpc = processes[0];
  const hidden = value => page.evaluate(next => window.__setHidden(next), value);

  await page.waitForTimeout(300);
  assert.equal(await tones(), 0, 'opening an idle session must stay silent');
  check('Idle session open stays silent');

  // The hidden tab must keep receiving live events; a frozen rAF is the whole point.
  const beforeHidden = await tones();
  await hidden(true);
  assert.equal(await page.evaluate(() => document.hidden), true, 'simulation must report a hidden document');
  await finishRun(page, rpc, '后台完成一次');
  await page.waitForTimeout(600);
  report.observations.hiddenPassiveTones = (await tones()) - beforeHidden;
  assert.equal(report.observations.hiddenPassiveTones, 2, 'a hidden tab must chime as soon as the run settles');
  check('Hidden tab chimes immediately when audio is allowed');

  // Regression: returning to the tab must not replay that completion.
  await hidden(false);
  await page.waitForTimeout(400);
  assert.equal((await tones()) - beforeHidden, 2, 'returning to the tab must not replay the chime');
  check('Returning to the tab does not replay the chime');

  // When audio is denied while hidden, the cue is remembered, not dropped.
  await page.evaluate(() => { window.__audioMode = 'denying'; window.__tones = []; });
  await hidden(true);
  await finishRun(page, rpc, '后台被拒绝播放');
  await page.waitForTimeout(600);
  const whileHidden = await tones();
  const denials = await page.evaluate(() => window.__denied);
  assert.ok(denials > 0, 'the denying environment must actually reject resume() while hidden');
  assert.equal(whileHidden, 0, 'a denied background tab cannot play audio');
  check('Denied background audio does not throw or play a partial cue');

  // The first gesture after returning must deliver the remembered completion.
  await hidden(false);
  await page.locator('#composer').click();
  await page.waitForFunction(() => window.__tones.length > 0, undefined, { timeout: 5000 });
  assert.equal(await tones(), 2, 'the pending completion plays exactly once after the tab returns');
  check('A completion hidden by audio denial plays on return');

  // Muting still suppresses everything, hidden or not.
  await page.locator('#composer').fill('');
  await page.evaluate(() => { window.__tones = []; });
  // The completion sound lives in Settings as a select (off or a chime style).
  await page.locator('.sidebar-footer').getByRole('button', { name: '设置' }).click();
  await page.locator('dialog[open]').getByRole('combobox', { name: '完成提示音' }).selectOption('off');
  await page.waitForFunction(() => localStorage.getItem('pi-web:completion-sound') === 'off');
  await page.keyboard.press('Escape');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  assert.equal(await tones(), 0, 'muting is silent; only enabling previews the sound');
  await hidden(true);
  await finishRun(page, rpc, '后台静音运行');
  await page.waitForTimeout(600);
  await hidden(false);
  await page.locator('#composer').click();
  await page.waitForTimeout(400);
  assert.equal(await tones(), 0, 'a muted tab must never chime, even after returning');
  check('Muting still suppresses background completion');

  report.observations.hiddenStateDelivered = await page.evaluate(() => !document.querySelector('.busy-caption'));
  assert.deepEqual(report.pageErrors, []);
  await page.screenshot({ path: join(artifacts, 'after-hidden-runs.png') });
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
  console.log('OBSERVATIONS', JSON.stringify(report.observations, null, 2));
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
