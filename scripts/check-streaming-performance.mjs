/** Synthetic browser fixtures; no server, credentials, model calls or dist writes.
 * Compares the saved pre-change sources with current sources in the same browser.
 * node scripts/check-streaming-performance.mjs
 */
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = resolve(project, process.env.PI_WEB_PERF_OUTPUT ?? 'artifacts/performance-optimization-2026-10-09/frontend');
const before = resolve(project, process.env.PI_WEB_PERF_BEFORE ?? 'artifacts/performance-optimization-2026-10-09/before');
await mkdir(artifacts, { recursive: true });
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.floor(sorted.length * .95)], max: sorted.at(-1) };
};
const browser = await chromium.launch({ headless: true, ...(process.env.PI_WEB_BROWSER_PATH ? { executablePath: process.env.PI_WEB_BROWSER_PATH } : {}) });
const regressionsOnly = process.argv.includes('--regressions-only');
const report = { fixture: 'Synthetic data; production React; no CPU/network throttling; synchronous commit costs, not model latency', checks: [], errors: [], before: {}, after: {} };
const cssFiles = (await readdir(join(project, 'dist/web/assets'))).filter(file => file.endsWith('.css'));
const styles = (await Promise.all(cssFiles.map(file => readFile(join(project, 'dist/web/assets', file), 'utf8')))).join('\n').replace(/@font-face\s*\{[^}]+\}/g, '');
let page;
const check = name => { report.checks.push(name); console.log('PASS ' + name); };
const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
async function open(version) {
  const instrument = { name: 'audit-in-memory-sources', setup(builder) {
    builder.onLoad({ filter: /\.(ts|tsx)$/ }, async args => {
      if (args.path.includes('/node_modules/')) return;
      let source;
      if (version === 'before') {
        try { source = await readFile(join(before, relative(project, args.path)), 'utf8'); } catch {}
      }
      source ??= await readFile(args.path, 'utf8');
      if (args.path.endsWith('/Conversation.tsx')) {
        const replyAnchor = ['  const process: ReactNode[] = [];', '  const timeline = replyTimeline(entries, active);',
          '  const timeline = timelineIndex.current.update(entries, active);'].find(anchor => source.includes(anchor));
        source = source.replace(replyAnchor, '  window.auditCounts.reply++; window.auditReplyKeys.push(entries[0]?.key);\n' + replyAnchor);
        source = source.replace('  return <article className="turn"', '  window.auditCounts.turn++;\n  return <article className="turn"');
        source = source.replace('  const root = useRef<HTMLDetailsElement>(null);', '  window.auditCounts.process++;\n  const root = useRef<HTMLDetailsElement>(null);');
        const legacyMarkdown = !source.includes('      const started = performance.now();');
        source = source.replace(legacyMarkdown ? '      const html = marked.parse' : '      const started = performance.now();',
          legacyMarkdown ? '      const auditPaintStart = performance.now();\n      const html = marked.parse'
            : '      const auditPaintStart = performance.now();\n      const started = performance.now();');
        source = source.replace('      lastPaint.current = performance.now();', '      lastPaint.current = performance.now(); window.auditPaints.push(lastPaint.current - auditPaintStart);');
      }
      if (args.path.endsWith('/SidebarProjects.tsx')) source = source.replace('  const [collapsed, setCollapsed]', '  window.auditCounts.sidebar++;\n  const [collapsed, setCollapsed]');
      return { contents: source, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts', resolveDir: dirname(args.path) };
    });
  } };
  const bundle = await build({ entryPoints: [join(project, 'scripts/fixtures/streaming-view.tsx')], bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [instrument], logLevel: 'silent' });
  await page?.close();
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.errors.push(error.message));
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: styles + '\nhtml,body,#root{height:100%}.conversation-wrap{height:100%}body{font-family:Arial,sans-serif !important}' });
  await page.evaluate(() => {
    window.auditResetCounts = () => { window.auditCounts = { turn: 0, reply: 0, sidebar: 0, process: 0 }; window.auditPaints = []; window.auditReplyKeys = []; };
    window.auditResetCounts();
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
}
async function measure() {
  const result = { history: [], markdown: [] };
  for (const config of [{ count: 60, chars: 500, all: false }, { count: 1200, chars: 500, all: false }, { count: 1200, chars: 500, all: true }]) {
    const setup = await page.evaluate(config => window.auditSetup(config.count, config.chars, config.all), config);
    await frames();
    const measured = await page.evaluate(async () => {
      for (let index = 0; index < 5; index++) window.auditDelta();
      window.auditResetCounts();
      const samples = [];
      for (let index = 0; index < 30; index++) { samples.push(window.auditDelta()); await new Promise(done => setTimeout(done, 20)); }
      return { samples, counts: window.auditCounts };
    });
    result.history.push({ ...config, ...setup, counts: measured.counts, commitMs: stats(measured.samples.map(sample => sample.renderMs)), reducerMs: stats(measured.samples.map(sample => sample.reduced)) });
  }
  for (const chars of [0, 20000, 100000]) {
    const measured = await page.evaluate(async chars => {
      window.auditReset(); window.auditResetCounts();
      let text = 'A **synthetic** paragraph with [link](https://example.invalid).\n\n'.repeat(Math.ceil(chars / 62)).slice(0, chars);
      window.auditMarkdown(text);
      await new Promise(done => setTimeout(done, 20));
      const mutations = [];
      const firstDelta = performance.now();
      const observer = new MutationObserver(() => mutations.push(performance.now()));
      observer.observe(document.querySelector('.markdown'), { childList: true, subtree: true, characterData: true });
      for (let index = 0; index < 50; index++) { text += ' t'; window.auditMarkdown(text); await new Promise(done => setTimeout(done, 20)); }
      await new Promise(done => setTimeout(done, 250));
      observer.disconnect();
      return { firstDeltaDelayMs: mutations[0] - firstDelta, mutations: mutations.length, intervals: mutations.slice(1).map((value, index) => value - mutations[index]), paintMs: window.auditPaints.slice(1), finalMatches: document.querySelector('.markdown').innerHTML === window.auditCanonical(text) };
    }, chars);
    assert.equal(measured.finalMatches, true);
    result.markdown.push({ chars, firstDeltaDelayMs: measured.firstDeltaDelayMs, mutations: measured.mutations, paintMs: stats(measured.paintMs), intervalsMs: stats(measured.intervals) });
  }
  await page.evaluate(() => { window.auditSidebar(); window.auditResetCounts(); for (let index = 0; index < 30; index++) window.auditSidebarRender(); });
  result.sidebarRenders = await page.evaluate(() => window.auditCounts.sidebar);
  await page.evaluate(() => window.auditLongReply(120));
  await frames();
  result.longReply = await page.evaluate(() => {
    window.auditResetCounts();
    const samples = Array.from({ length: 30 }, () => window.auditDelta().renderMs);
    return { samples, processRenders: window.auditCounts.process };
  });
  result.longReply.commitMs = stats(result.longReply.samples);
  delete result.longReply.samples;
  return result;
}

try {
  if (!regressionsOnly) {
    await open('before'); report.before = await measure();
    await open('after'); report.after = await measure();
    const beforeLong = report.before.history.find(item => item.all);
    const afterLong = report.after.history.find(item => item.all);
    assert.equal(afterLong.counts.reply, 30);
    assert.equal(report.after.sidebarRenders, 0);
    assert.equal(report.after.longReply.processRenders, 0);
    assert.ok(process.env.PI_WEB_PERF_BEFORE ? afterLong.counts.reply <= beforeLong.counts.reply : afterLong.counts.reply < beforeLong.counts.reply);
    check('Streaming rerenders only the changed reply, and unchanged sidebar props skip the entire tree');
  } else await open('after');

  await page.evaluate(() => { window.auditReset(); window.auditMarkdown('First paragraph.\n\nChanging', false); window.auditStableParagraph = document.querySelector('.markdown p'); window.auditMarkdown('First paragraph.\n\nChanging tail', false); });
  assert.equal(await page.evaluate(() => window.auditStableParagraph === document.querySelector('.markdown p')), true);
  check('Appending Markdown retains the unchanged paragraph DOM');

  const canonical = await page.evaluate(() => {
    const fence = String.fromCharCode(96).repeat(3);
    const fixtures = [
      'Heading\n=======\n\n- first\n- second\n\n  another paragraph\n\n> quote\n> continued\n',
      '| A | B |\n|---|---|\n| one | two |\n\n' + fence + 'js\nconst html = "<div>";\n' + fence + '\n',
      '[late][ref]\n\nAn earlier paragraph.\n\n[ref]: https://example.com "title"\n',
      '<details><summary>Details</summary>\n\n**inside**\n\n</details>\n',
      'A <span>raw\n\nHTML</span> boundary.\n\n<img src=x onerror=alert(1)>\n',
      '<script>window.fixtureUnsafe=true</script><a href="javascript:alert(1)" style="color:red">unsafe</a>',
    ];
    let prefixes = 0;
    for (const fixture of fixtures) for (let length = 0; length <= fixture.length; length++) {
      const text = fixture.slice(0, length); window.auditMarkdown(text, false); prefixes++;
      if (document.querySelector('.markdown').innerHTML !== window.auditCanonical(text)) return { mismatch: length, prefixes };
    }
    return { prefixes, safe: !window.fixtureUnsafe && !document.querySelector('.markdown script, .markdown img, .markdown [onerror], .markdown [style], .markdown a[href^="javascript:"]') };
  });
  assert.equal(canonical.mismatch, undefined); assert.equal(canonical.safe, true);
  check('Incomplete Markdown, late references, raw HTML and sanitization match canonical output for ' + canonical.prefixes + ' prefixes');

  for (const backward of [false, true]) {
    await page.evaluate(backward => {
      window.auditReset(); window.auditMarkdown('SELECT_ME body', true);
      const text = document.querySelector('.markdown p').firstChild;
      getSelection().setBaseAndExtent(text, backward ? 9 : 0, text, backward ? 0 : 9);
      window.auditMarkdown('SELECT_ME body FINAL', false);
    }, backward);
    assert.deepEqual(await page.evaluate(() => ({ text: getSelection().toString(), anchor: getSelection().anchorOffset, focus: getSelection().focusOffset })), { text: 'SELECT_ME', anchor: backward ? 9 : 0, focus: backward ? 0 : 9 });
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.waitForFunction(() => document.querySelector('.markdown').textContent.includes('FINAL'));
  }
  check('Forward/backward selections survive streaming and completion; clearing them flushes final text');

  await page.evaluate(() => window.auditSetup(240, 700, false)); await frames();
  await page.locator('.conversation-scroll').evaluate(element => { element.scrollTop = 100; }); await frames();
  const anchor = await page.locator('.message').first().evaluate(element => ({ key: element.dataset.messageKey, top: element.getBoundingClientRect().top }));
  await page.evaluate(() => window.auditAppendTurns(20)); await frames();
  const afterAppend = await page.locator('[data-message-key="' + anchor.key + '"]').evaluate(element => element.getBoundingClientRect().top);
  assert.ok(Math.abs(afterAppend - anchor.top) < 3);
  await page.locator('.conversation-scroll').evaluate(element => { element.scrollTop = 0; }); await frames();
  const beforeLoad = await page.locator('[data-message-key="' + anchor.key + '"]').evaluate(element => element.getBoundingClientRect().top);
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click(); await frames();
  const afterLoad = await page.locator('[data-message-key="' + anchor.key + '"]').evaluate(element => element.getBoundingClientRect().top);
  assert.ok(Math.abs(afterLoad - beforeLoad) < 3, 'history anchor moved ' + (afterLoad - beforeLoad) + ' px');
  check('Reading position stays anchored while new turns arrive and earlier history loads');

  await page.evaluate(() => window.auditSetup(60, 500, false)); await frames();
  await page.evaluate(() => window.auditAppendTurns(100)); await frames();
  assert.ok(await page.locator('.message').count() <= 62);
  await page.getByRole('button', { name: '加载全部', exact: true }).click(); await frames();
  assert.ok(await page.locator('.message').count() > 200);
  check('Following the newest turns keeps a bounded window; loading all history remains available');

  await page.evaluate(() => window.auditSetup(60, 500, false)); await frames();
  await page.evaluate(() => {
    window.auditSelectedNode = document.querySelector('.markdown p').firstChild;
    getSelection().setBaseAndExtent(window.auditSelectedNode, 0, window.auditSelectedNode, 2);
    window.auditAppendTurns(40);
  });
  assert.equal(await page.evaluate(() => document.contains(window.auditSelectedNode) && getSelection().toString() === 'A '), true);
  await page.evaluate(() => getSelection().removeAllRanges());
  check('An active text selection prevents the following history window from evicting its message');

  await page.evaluate(() => window.auditTools()); await frames();
  assert.equal(await page.locator('.tool-content').count(), 0);
  await page.locator('[data-message-key="assistant:2"] .turn-process-tools > summary').click();
  await page.locator('[data-message-key="assistant:2"] .tool-record summary').click();
  await frames();
  await page.evaluate(() => { window.auditResetCounts(); window.auditDispatch({ type: 'tool_execution_update', toolCallId: 'tool-a', partialResult: { content: [{ type: 'text', text: 'SYNTHETIC_PROGRESS' }] } }); });
  await page.getByText('SYNTHETIC_PROGRESS', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => [...new Set(window.auditReplyKeys)]), ['assistant:2']);
  await page.evaluate(() => window.auditDispatch({ type: 'tool_execution_end', toolCallId: 'tool-a', result: { content: [{ type: 'text', text: 'SYNTHETIC_COMPLETE' }] }, isError: false }));
  await page.getByText('SYNTHETIC_COMPLETE', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-message-key="assistant:2"] .tool-state').textContent(), '完成');
  await frames();
  await page.evaluate(() => { window.auditResetCounts(); window.auditDispatch({ type: 'web_turn_timing', message: { role: 'assistant', timestamp: 4 }, waitMs: 1234 }); });
  await page.locator('[data-message-key="assistant:4"] .message-wait').waitFor();
  assert.deepEqual(await page.evaluate(() => [...new Set(window.auditReplyKeys)]), ['assistant:4']);
  check('Tool results stay lazy, progress/completion update the owning reply, and timing changes reach the correct turn');

  await page.evaluate(() => window.auditSidebar());
  await page.locator('.session-item').first().click();
  await page.locator('.project-action').first().click();
  assert.deepEqual(await page.evaluate(() => window.auditSidebarEvents), ['open', 'new']);
  check('Memoized sidebar actions remain functional');
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1; console.error(error);
} finally {
  await browser.close();
  const output = join(artifacts, regressionsOnly ? 'regression-report.json' : 'report.json');
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: output, before: report.before, after: report.after, checks: report.checks.length, failure: report.failure?.message }));
}
