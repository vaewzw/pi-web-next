/** Build first, then: node --import tsx scripts/check-sound-volume.mjs
 * Verifies the completion chime volume slider actually changes the scheduled
 * peak gain, persists across reloads, and stays silent at zero. The AudioContext
 * is stubbed before app code runs so the check reads real scheduled gain values
 * instead of relying on audible output.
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

const root = await mkdtemp(join(tmpdir(), 'pi-sound-volume-'));
const artifacts = resolve('artifacts/sound-volume');
await mkdir(artifacts, { recursive: true });
let rpc;
const registry = new SessionRegistry({ dataDir: join(root, 'data'), defaultCwd: root, listNative: async () => [], prewarmLimit: 0, processFactory: options => { rpc = new MockPi(options); return rpc; } });
const server = createWebServer(registry, { staticDir: resolve('dist/web') });
const report = { checks: [], peaks: [], pageErrors: [] };
let browser;
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };

/** Records the peak gain of every scheduled note, in schedule order. */
const AUDIO_PROBE = `
  window.__peaks = [];
  class FakeContext {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = { kind: 'destination' }; }
    resume() { this.state = 'running'; return Promise.resolve(); }
    createOscillator() {
      const osc = { type: '', frequency: { value: 0 }, gainNode: null, connect: null, start: null, stop: null };
      osc.connect = node => { osc.gainNode = node; return node; };
      osc.start = () => window.__peaks.push(osc.gainNode ? osc.gainNode.__peak : null);
      osc.stop = () => {};
      return osc;
    }
    createGain() {
      const gain = { __peak: null, connect: node => node };
      gain.gain = { setValueAtTime: () => {}, linearRampToValueAtTime: value => { gain.__peak = value; }, exponentialRampToValueAtTime: () => {} };
      return gain;
    }
  }
  Object.defineProperty(window, 'AudioContext', { value: FakeContext, configurable: true });
`;

const runToCompletion = async page => {
  await page.locator('#composer').fill('跑一次');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.busy-caption'));
  rpc.nativeEvent({ type: 'message_start', message: { role: 'assistant', timestamp: Date.now(), content: [] } });
  rpc.nativeEvent({ type: 'message_end', message: { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '完成' }] } });
  rpc.native.isStreaming = false;
  rpc.nativeEvent({ type: 'agent_settled' });
  await page.waitForFunction(() => !document.querySelector('.busy-caption'));
  await page.waitForTimeout(200);
};

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await registry.create({ cwd: root, name: '提示音音量' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(AUDIO_PROBE);
  const page = await context.newPage();
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${session.id}`);
  await page.locator('#composer').waitFor();

  const peaks = () => page.evaluate(() => window.__peaks.slice());
  const reset = () => page.evaluate(() => { window.__peaks.length = 0; });
  // Sound controls live in Settings: a select (off / chime style) and the volume slider.
  const dialog = page.locator('dialog[open]');
  const slider = dialog.getByRole('slider', { name: /提示音音量/ });
  const soundSelect = dialog.getByRole('combobox', { name: '完成提示音' });
  const openSettings = async () => { if (!await dialog.count()) await page.locator('.sidebar-footer').getByRole('button', { name: '设置' }).click(); await soundSelect.waitFor(); };
  const closeSettings = async () => { if (await dialog.count()) { await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' }); } };
  /** Set the volume in Settings, then close it so the next run is a plain completion. */
  const setVolume = async value => { await openSettings(); await slider.fill(value); await page.waitForFunction(v => document.querySelector('.sound-volume')?.value === v, value); await closeSettings(); };
  await openSettings();

  // The slider is shown while the cue is on, at the default 50%.
  assert.equal(await slider.count(), 1, 'the volume slider must be present when the cue is on');
  assert.equal(await slider.inputValue(), '50');
  await page.screenshot({ path: join(artifacts, 'desktop-default.png') });
  await closeSettings();
  check('Volume slider is visible with a 50% default');

  // Default volume must reproduce the original 0.05 peak gain exactly.
  await reset();
  await runToCompletion(page);
  const defaultPeaks = await peaks();
  report.peaks.push({ volume: 50, peaks: defaultPeaks });
  assert.equal(defaultPeaks.length, 2, 'one completion schedules two notes');
  for (const peak of defaultPeaks) assert.ok(Math.abs(peak - 0.05) < 1e-9, `50% must keep the original 0.05 gain, saw ${peak}`);
  check('Default volume keeps the original chime gain');

  // Raising the volume raises the scheduled gain for the next completion.
  await setVolume('100');
  assert.equal(await page.evaluate(() => localStorage.getItem('pi-web:completion-sound-volume')), '100');
  await reset();
  await runToCompletion(page);
  const loudPeaks = await peaks();
  report.peaks.push({ volume: 100, peaks: loudPeaks });
  assert.equal(loudPeaks.length, 2);
  for (const peak of loudPeaks) assert.ok(Math.abs(peak - 0.4) < 1e-9, `100% must reach the 0.4 ceiling, saw ${peak}`);
  check('Raising the volume raises the scheduled gain');

  // The top half must stay monotonic between the midpoint and the ceiling.
  const curve = [];
  for (const value of ['60', '70', '80', '90']) {
    await setVolume(value);
    await reset();
    await runToCompletion(page);
    const sample = await peaks();
    assert.equal(sample.length, 2, `${value}% must still schedule two notes`);
    curve.push({ volume: Number(value), peak: sample[0] });
  }
  report.peaks.push({ curve });
  const ladder = [0.05, ...curve.map(entry => entry.peak), 0.4];
  for (let index = 1; index < ladder.length; index++) assert.ok(ladder[index] > ladder[index - 1] * 1.1, `the upper half must keep getting louder: ${JSON.stringify(ladder)}`);
  check('Upper half rises monotonically from the familiar level to the ceiling');

  // Lowering it quietens the cue without muting it.
  await setVolume('20');
  await reset();
  await runToCompletion(page);
  const quietPeaks = await peaks();
  report.peaks.push({ volume: 20, peaks: quietPeaks });
  assert.equal(quietPeaks.length, 2);
  for (const peak of quietPeaks) assert.ok(Math.abs(peak - 0.02) < 1e-9, `20% must scale the gain down, saw ${peak}`);
  check('Lowering the volume quietens the chime');

  // Zero is silent but must not break later completions.
  await setVolume('0');
  await reset();
  await runToCompletion(page);
  assert.deepEqual(await peaks(), [], 'zero volume must schedule no notes');
  check('Zero volume plays nothing');

  // The level is a global preference and must survive a reload.
  await setVolume('75');
  await page.reload();
  await page.locator('#composer').waitFor();
  await openSettings();
  assert.equal(await slider.inputValue(), '75');
  await closeSettings();
  assert.deepEqual(await peaks(), [], 'a reload must not chime for existing history');
  await reset();
  await runToCompletion(page);
  const restoredPeaks = await peaks();
  report.peaks.push({ volume: 75, peaks: restoredPeaks, afterReload: true });
  const expected75 = 0.05 * Math.sqrt(8);
  for (const peak of restoredPeaks) assert.ok(Math.abs(peak - expected75) < 1e-9, `a restored 75% must be used for the first chime, expected ${expected75}, saw ${peak}`);
  check('Volume persists across reloads and applies to the first chime');

  // Muting hides the slider; re-enabling restores the saved level.
  await openSettings();
  const style = await soundSelect.inputValue();
  await soundSelect.selectOption('off');
  assert.equal(await slider.count(), 0, 'a muted cue hides the volume slider');
  await soundSelect.selectOption(style);
  assert.equal(await slider.inputValue(), '75');
  check('Muting hides the slider and re-enabling restores the level');

  // Mobile layout must keep both controls reachable inside the viewport.
  await page.setViewportSize({ width: 320, height: 844 });
  for (const control of [soundSelect, slider]) {
    await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    assert.ok(box && box.x >= -1 && box.x + box.width <= 321, `sound control must stay inside a 320px viewport: ${JSON.stringify(box)}`);
  }
  await page.screenshot({ path: join(artifacts, 'mobile-320.png') });
  await closeSettings();
  const toolbar = await page.locator('.composer-toolbar').evaluate(el => el.getBoundingClientRect().height);
  assert.ok(toolbar <= 60, `composer toolbar wrapped at 320px: ${toolbar}`);
  check('Sound select and slider fit a 320px settings dialog; the composer toolbar does not wrap');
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
