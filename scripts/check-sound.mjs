/** Build first, then: node --import tsx scripts/check-sound.mjs
 * Verifies the completion chime is attached to a real run->settle transition in
 * a real browser. The AudioContext is stubbed before app code runs, so the check
 * counts actual scheduled notes instead of relying on audible output.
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

const root = await mkdtemp(join(tmpdir(), 'pi-sound-browser-'));
const artifacts = resolve('artifacts/sound');
await mkdir(artifacts, { recursive: true });
const processes = [];
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };

/** Records every oscillator scheduled, plus every resume() on a suspended context. */
const AUDIO_PROBE = `
  window.__tones = []; window.__resumes = 0;
  class FakeContext {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = { kind: 'destination' }; }
    resume() { this.state = 'running'; window.__resumes++; return Promise.resolve(); }
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, connect: null, start: null, stop: null };
      osc.connect = node => { osc.gain = node; return node; };
      osc.start = () => window.__tones.push({ frequency: osc.frequency.value });
      osc.stop = () => {};
      return osc;
    }
    createGain() {
      const gain = { gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: null };
      gain.connect = node => node;
      return gain;
    }
  }
  Object.defineProperty(window, 'AudioContext', { value: FakeContext, configurable: true });
`;

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await registry.create({ cwd: root, name: '提示音验证' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(AUDIO_PROBE);
  const page = await context.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  await page.locator('#composer').waitFor();

  const tones = () => page.evaluate(() => window.__tones.length);
  const resumes = () => page.evaluate(() => window.__resumes);

  // Opening an already-idle session is not a completion.
  await page.waitForTimeout(300);
  assert.equal(await tones(), 0, 'opening an idle session must stay silent');
  check('Idle session open plays no sound');

  // The completion sound lives in Settings as a select: off or a chime style.
  const openSettings = async () => { await page.locator('.sidebar-footer').getByRole('button', { name: '设置' }).click(); return page.locator('dialog[open]').getByRole('combobox', { name: '完成提示音' }); };
  const closeSettings = async () => { await page.keyboard.press('Escape'); await page.locator('dialog[open]').waitFor({ state: 'detached' }); };
  let sound = await openSettings();
  assert.notEqual(await sound.inputValue(), 'off');
  const style = await sound.inputValue();
  await page.screenshot({ path: join(artifacts, 'desktop-on.png') });
  await sound.selectOption('off');
  assert.equal(await tones(), 0, 'muting is silent; only enabling previews the sound');
  assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound')), 'off');
  await closeSettings();
  check('Turning the sound off in Settings is silent and persists the preference');

  // A completed run while muted must stay silent even though it settles.
  const rpc = processes[0];
  const before = await tones();
  await page.locator('#composer').fill('跑一次并静默结束');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.busy-caption'));
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: Date.now(), content: [] } });
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '完成' } });
  rpc.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '完成' }] } });
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
  await page.waitForFunction(() => !document.querySelector('.busy-caption'));
  await page.waitForTimeout(200);
  assert.equal(await tones(), before, 'a muted session must not chime on completion');
  check('Muted session completes without sound');

  // Re-enable; choosing a style previews it once so the choice is audible.
  sound = await openSettings();
  const beforePreview = await tones();
  await sound.selectOption(style);
  await page.waitForFunction(count => window.__tones.length > count, beforePreview);
  await page.waitForTimeout(150);
  const preview = await tones() - beforePreview;
  assert.ok(preview > 0, 'enabling the cue previews it');
  assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound')), 'on');
  await closeSettings();
  check('Turning the sound on in Settings previews the chime once');

  // A real run must chime exactly once more on completion.
  const beforeRun = await tones();
  await page.locator('#composer').fill('跑一次并响一声');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.busy-caption'));
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: Date.now(), content: [] } });
  rpc.nativeEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '完成' } });
  rpc.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '完成' }] } });
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
  await page.waitForFunction(() => !document.querySelector('.busy-caption'));
  await page.waitForTimeout(200);
  const afterRun = await tones();
  assert.equal(afterRun - beforeRun, preview, `one completion must schedule exactly one chime (${preview} notes), saw ${afterRun - beforeRun}`);
  assert.ok(await resumes() > 0, 'a suspended AudioContext must be resumed for the first sound');
  check('Completed run plays the chime exactly once');
  await page.screenshot({ path: join(artifacts, 'desktop-after-run.png') });

  // A reconnect replay of the same settled session must not chime again.
  const stable = await tones();
  // Force a real reconnect: 'online' alone no longer replaces a healthy socket.
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await page.context().setOffline(true); await page.waitForTimeout(300); await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(1200);
  assert.equal(await tones(), stable, 'reconnect replay must not re-trigger the chime');
  check('Reconnect does not replay the chime');

  // The preference is global and must survive a reload.
  await page.reload();
  await page.locator('#composer').waitFor();
  sound = await openSettings();
  assert.equal(await sound.inputValue(), style);
  await closeSettings();
  assert.equal(await tones(), 0, 'a reload must not chime for existing history');
  check('Preference persists and reload stays silent');
  assert.deepEqual(report.pageErrors, []);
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
