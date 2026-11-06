/** Run: node --import tsx scripts/check-creation-performance.mjs */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SessionRegistry } from '../server/session-registry.ts';
import { MockPi } from '../test/helpers/mock-pi.ts';

const root = await mkdtemp(join(tmpdir(), 'pi-creation-performance-'));
const artifactDirectory = resolve('artifacts/creation-performance');
const report = {
  measuredAt: new Date().toISOString(),
  method: 'Isolated registry with MockPi; preparation includes validation, index persistence and output directory allocation before process construction. No model calls. Timings are observations, not pass thresholds.',
  checks: [],
  measurements: [],
};
const check = name => { report.checks.push(name); console.log(`PASS ${name}`); };
const registries = [];
const rounded = value => Math.round(value * 100) / 100;

try {
  const small = join(root, 'small');
  const large = join(root, 'large');
  await mkdir(small);
  await mkdir(large);
  await writeFile(join(small, 'README.md'), 'Small project\n');
  const sparsePath = join(large, 'large-source.bin');
  const sparse = await open(sparsePath, 'w');
  const logicalBytes = 2 * 1024 ** 3 + 17;
  try { await sparse.truncate(logicalBytes); } finally { await sparse.close(); }
  // Include a broad source tree without spending gigabytes of disk space.
  const directoryCount = 512;
  for (let offset = 0; offset < directoryCount; offset += 32) {
    await Promise.all(Array.from({ length: 32 }, async (_, index) => {
      const directory = join(large, `module-${offset + index}`, 'src');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'index.js'), 'export const fixture = true;\n');
    }));
  }
  const sourceBefore = await stat(sparsePath);

  for (const [name, project] of [['small', small], ['large', large]]) {
    const dataDir = join(root, `${name}-registry`);
    let startedAt;
    let preparedAt;
    let launchedOptions;
    const registry = new SessionRegistry({
      prewarmLimit: 0,
      dataDir, defaultCwd: project, listNative: async () => [],
      processFactory: options => {
        preparedAt = performance.now();
        launchedOptions = options;
        return new MockPi(options);
      },
    });
    registries.push(registry);
    const outputs = new Set();
    for (let iteration = 0; iteration < 5; iteration++) {
      startedAt = performance.now();
      const { id } = await registry.create({ cwd: project, name: `${name} ${iteration}` });
      const finishedAt = performance.now();
      const { session } = await registry.detail(id);
      assert.equal(launchedOptions.cwd, project);
      assert.equal(session.cwd, project);
      assert.equal(session.workspaceCwd, project);
      assert.equal(session.isolated, false);
      assert.ok(session.outputCwd);
      assert.equal(outputs.has(session.outputCwd), false);
      outputs.add(session.outputCwd);
      assert.deepEqual(await readdir(session.outputCwd), []);
      assert.ok(launchedOptions.appendSystemPrompt.includes(session.outputCwd));
      report.measurements.push({ project: name, iteration: iteration + 1, preparationMs: rounded(preparedAt - startedAt), mockCreateMs: rounded(finishedAt - startedAt) });
    }
    await assert.rejects(stat(join(dataDir, 'workspaces')), { code: 'ENOENT' });
    assert.equal((await readdir(join(dataDir, 'outputs'))).length, 5);
    check(`${name}: five shared-project sessions have distinct empty outputs and create no workspace copies`);
  }

  const sourceAfter = await stat(sparsePath);
  assert.equal(sourceAfter.size, logicalBytes);
  assert.equal(sourceAfter.ino, sourceBefore.ino);
  assert.equal(sourceAfter.mtimeMs, sourceBefore.mtimeMs);
  assert.equal((await readdir(large)).length, directoryCount + 1);
  check('Large project source is unchanged, including its greater-than-2-GiB sparse file and 512 module directories');
  report.fixture = { largeLogicalBytes: logicalBytes, largeAllocatedBytes: sourceAfter.blocks * 512, moduleDirectories: directoryCount };
  report.summary = Object.fromEntries(['small', 'large'].map(project => {
    const runs = report.measurements.filter(run => run.project === project);
    const median = key => [...runs].sort((a, b) => a[key] - b[key])[Math.floor(runs.length / 2)][key];
    return [project, { medianPreparationMs: median('preparationMs'), medianMockCreateMs: median('mockCreateMs') }];
  }));
  await mkdir(artifactDirectory, { recursive: true });
  await writeFile(join(artifactDirectory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report.summary, null, 2));
} finally {
  await Promise.all(registries.map(registry => registry.shutdown()));
  await rm(root, { recursive: true, force: true });
}
