// Synthetic production-React browser regression; no server or model calls.
// Optional --before loads the saved sources to demonstrate the original failure.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const before = process.argv.includes('--before');
const bundle = await build({
  entryPoints: [join(project, 'scripts/fixtures/rate-limit-recovery.tsx')],
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
  plugins: before ? [{ name: 'saved-sources', setup(builder) {
    builder.onLoad({ filter: /\.(ts|tsx)$/ }, async args => {
      const path = relative(project, args.path);
      if (!['web/components/Conversation.tsx', 'web/turn-index.ts'].includes(path)) return;
      return { contents: await readFile(join(project, 'artifacts/rate-limit-recovery/before', path), 'utf8'), loader: path.endsWith('.tsx') ? 'tsx' : 'ts', resolveDir: dirname(args.path) };
    });
  } }] : [],
});
const browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const user = timestamp => ({ role: 'user', timestamp, content: '继续' });
  const limited = timestamp => ({ role: 'assistant', timestamp, content: [], stopReason: 'error', errorMessage: '429 rate_limit_exceeded' });
  const start = timestamp => ({ type: 'message_start', message: { role: 'assistant', timestamp, content: [] } });
  const dispatch = event => page.evaluate(event => window.recoveryDispatch(event), event);
  const count = async (expected, reason) => assert.equal(await page.locator('.rate-limit-notice').count(), expected, reason);
  for (const delta of [
    { type: 'text_delta', contentIndex: 0, delta: '已恢复正文' },
    { type: 'thinking_delta', contentIndex: 0, delta: '已恢复思考' },
    { type: 'toolcall_start', contentIndex: 0, id: 'call', toolName: 'read' },
  ]) {
    await page.evaluate(messages => window.recoverySetup(messages), [user(1), limited(2)]);
    await count(1, 'initial 429 must be visible');
    await dispatch({ type: 'message_end', message: user(3) });
    await dispatch({ type: 'agent_start' });
    await dispatch(start(4));
    await count(1, 'empty retry must retain previous error');
    await dispatch({ type: 'message_update', assistantMessageEvent: delta });
    await count(0, `cross-turn ${delta.type} must clear the memoized historical notice`);
    assert.equal(await page.locator('.turn').count(), 2, 'manual continuation remains a separate visible turn');
    await page.evaluate(() => window.recoverySnapshot());
    await count(0, 'restored history must not resurrect resolved errors');
    await dispatch({ type: 'message_end', message: limited(5) });
    await count(1, 'a new error after resumed output must remain visible');
    await dispatch({ type: 'message_end', message: { ...limited(6), content: [{ type: 'text', text: 'partial response' }] } });
    await count(1, 'a partially failed response must retain its own error');
    await page.evaluate(() => window.recoverySnapshot());
    await count(1, 'restoring history must retain the latest failure');
  }
  await page.evaluate(messages => window.recoverySetup(messages), [user(1), limited(2)]);
  await dispatch(start(3));
  await dispatch({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '  ' } });
  await count(1, 'whitespace is not recovery');
  await dispatch({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'same-turn recovery' } });
  await count(0, 'same-turn automatic retry still clears the error');
  await page.evaluate(messages => window.recoverySetup(messages), [user(1), limited(2), { role: 'bashExecution', timestamp: 3, command: 'pwd', output: '' }]);
  await dispatch(start(4));
  await dispatch({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'recovered across tool group' } });
  await count(0, 'standalone tool messages do not block recovery');
  assert.deepEqual(errors, [], 'browser must not report runtime errors');
  console.log('PASS: cross-turn text/thinking/tools, empty retries, restored history, later failures, same-turn retries and separated reply groups');
} finally {
  await browser.close();
}
