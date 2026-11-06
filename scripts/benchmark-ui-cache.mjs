/** Synthetic Markdown update costs, not model or network latency. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createMarkdownBlocks as current } from '../web/markdown-blocks.ts';
import { createMarkdownBlocks as baseline } from '../artifacts/performance-2026-10-15/before/web/markdown-blocks.ts';
const paragraph = index => `Paragraph ${index}: **bold text**, *emphasis*, [a link](https://example.com/${index}), and some inline \`code\`. More text to represent a detailed technical reply.\n\n`;
const stats = values => {
  values.sort((a, b) => a - b);
  return { medianMs: values[Math.floor(values.length / 2)], p95Ms: values[Math.floor(values.length * .95)] };
};
const report = { description: 'Same-process synthetic Markdown planning; canonical HTML equality checked on every update; excludes DOM, network and model latency', cases: [] };
for (const count of [120, 600]) {
  const prefix = Array.from({ length: count }, (_, i) => paragraph(i)).join('');
  const samples = { before: [], after: [] };
  for (let round = 0; round < 6; round++) {
    const implementations = round % 2 ? [['after', current], ['before', baseline]] : [['before', baseline], ['after', current]];
    for (const [name, create] of implementations) {
      const renderer = create();
      renderer.update(prefix);
      for (let index = 0; index < 40; index++) {
        const text = prefix + 'streaming '.repeat(index + 1);
        const start = performance.now();
        const result = renderer.update(text);
        const elapsed = performance.now() - start;
        if (round) samples[name].push(elapsed);
        assert.equal(result.blocks.map(block => block.html).join(''), baseline().update(text).blocks.map(block => block.html).join(''));
      }
    }
  }
  report.cases.push({ chars: prefix.length, before: stats(samples.before), after: stats(samples.after) });
}
await mkdir('artifacts/performance-2026-10-15', { recursive: true });
await writeFile('artifacts/performance-2026-10-15/markdown-benchmark.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
