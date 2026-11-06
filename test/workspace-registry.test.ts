import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { SessionRegistry } from '../server/session-registry.js';
import { MockPi } from './helpers/mock-pi.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-workspace-registry-'));
  const project = path.join(root, 'project');
  await mkdir(project);
  await writeFile(path.join(project, 'index.html'), '<h1>source</h1>');
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  env.PATH = process.env.PATH;
  env.TMPDIR = os.tmpdir();
  env.PI_OFFLINE = 'true';
  env.AWS_EC2_METADATA_DISABLED = 'true';
  const options = { dataDir: path.join(root, 'data'), defaultCwd: project, agentDir: path.join(root, 'agent'), env };
  const registries: SessionRegistry[] = [];
  const open = () => { const registry = new SessionRegistry(options); registries.push(registry); return registry; };
  t.after(async () => {
    for (const registry of registries) await registry.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return { root, project, options, open, registries };
}

test('native output environment keeps generated files per session while sharing project cwd', { timeout: 120_000 }, async t => {
  const { project, open } = await fixture(t);
  const registry = open();
  const [a, b] = await Promise.all([registry.create({ cwd: project }), registry.create({ cwd: project })]);
  const [detailA, detailB] = await Promise.all([registry.detail(a.id), registry.detail(b.id)]);
  const copyA = detailA.session.outputCwd!;
  const copyB = detailB.session.outputCwd!;
  assert.equal(detailA.session.isolated, false);
  assert.equal(detailA.session.workspaceCwd, project);
  assert.notEqual(copyA, project);
  assert.notEqual(copyA, copyB);
  const writes = await Promise.all([
    registry.command(a.id, { type: 'bash', command: "printf '%s' '<h1>A</h1>' > \"$PI_WEB_OUTPUT_DIR/index.html\"" }),
    registry.command(b.id, { type: 'bash', command: "printf '%s' '<h1>B</h1>' > \"$PI_WEB_OUTPUT_DIR/index.html\"" }),
  ]);
  for (const result of writes) assert.equal(result.data.exitCode, 0);
  assert.equal(await readFile(path.join(copyA, 'index.html'), 'utf8'), '<h1>A</h1>');
  assert.equal(await readFile(path.join(copyB, 'index.html'), 'utf8'), '<h1>B</h1>');
  assert.equal(await readFile(path.join(project, 'index.html'), 'utf8'), '<h1>source</h1>');
  await registry.close(a.id);
  assert.equal((await registry.detail(a.id)).session.outputCwd, copyA);
  await registry.shutdown();
  const restored = open();
  const listed = await restored.list();
  assert.equal(listed.length, 2);
  assert.ok(listed.every(session => session.cwd === project && !session.isolated));
  assert.equal((await restored.detail(a.id)).session.outputCwd, copyA);
  const read = await restored.command(a.id, { type: 'bash', command: 'cat "$PI_WEB_OUTPUT_DIR/index.html"' });
  assert.match(read.data.output, /<h1>A<\/h1>/);

});

test('legacy shared sessions keep their original cwd and history without copying', { timeout: 120_000 }, async t => {
  const { project, options, open, root } = await fixture(t);
  const nativeDirectory = path.join(root, 'native');
  await mkdir(nativeDirectory);
  const native = SessionManager.create(project, nativeDirectory);
  native.appendMessage({ role: 'user', timestamp: 1, content: 'Keep this history' });
  native.appendMessage({ role: 'assistant', timestamp: 2, content: [{ type: 'text', text: 'Saved answer' }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const originalFile = native.getSessionFile()!;
  const originalTranscript = await readFile(originalFile, 'utf8');
  await mkdir(options.dataDir);
  await writeFile(path.join(options.dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ id: 'legacy', cwd: project, name: 'Legacy', sessionFile: originalFile, updatedAt: new Date().toISOString(), messageCount: 2 }] }));
  const registry = open();
  const detail = await registry.detail('legacy');
  assert.equal(detail.session.cwd, project);
  assert.equal(detail.session.isolated, false);
  assert.equal(detail.session.workspaceCwd, project);
  assert.equal(detail.session.sessionFile, originalFile);
  assert.equal(detail.snapshot.state.messages.length, 2);
  const bash = await registry.command('legacy', { type: 'bash', command: "printf '%s' 'legacy private' > \"$PI_WEB_OUTPUT_DIR/index.html\"" });
  assert.equal(bash.data.exitCode, 0);
  assert.equal(await readFile(path.join(detail.session.outputCwd!, 'index.html'), 'utf8'), 'legacy private');
  assert.equal(await readFile(path.join(project, 'index.html'), 'utf8'), '<h1>source</h1>');
  assert.ok((await readFile(originalFile, 'utf8')).startsWith(originalTranscript));
  await registry.shutdown();
  const restored = open();
  assert.equal((await restored.detail('legacy')).session.workspaceCwd, detail.session.workspaceCwd);
  assert.equal((await restored.list()).length, 1);
  assert.ok((await readFile(originalFile, 'utf8')).startsWith(originalTranscript));
});

test('preview dependency capture reads its own output directory even when source and sibling differ', async t => {
  const { options, project, registries } = await fixture(t);
  await writeFile(path.join(project, 'style.css'), 'source initial');
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({ ...options, listNative: async () => [], processFactory: options => {
    const process = new MockPi(options); processes.push(process); return process;
  } });
  registries.push(registry);
  const a = await registry.create({ cwd: project });
  const b = await registry.create({ cwd: project });
  const aDir = (await registry.detail(a.id)).session.outputCwd!;
  const bDir = (await registry.detail(b.id)).session.outputCwd!;
  await writeFile(path.join(aDir, 'style.css'), 'body{color:red}');
  await writeFile(path.join(bDir, 'style.css'), 'body{color:blue}');
  await writeFile(path.join(project, 'style.css'), 'body{color:green}');
  for (const [index, process] of processes.entries()) {
    process.nativeEvent({ type: 'tool_execution_start', toolCallId: 'html', toolName: 'write', args: { path: path.join(index === 0 ? aDir : bDir, 'index.html'), content: '<link href="style.css"><h1>preview</h1>' } });
    process.nativeEvent({ type: 'tool_execution_end', toolCallId: 'html', toolName: 'write', result: { content: [] }, isError: false });
  }
  for (const [session, color] of [[a, 'red'], [b, 'blue']] as const) {
    const preview = (await registry.previews(session.id)).previews[0];
    const [, , id, artifact, secret] = preview.url.split('/');
    const css = await registry.previewAsset(id, artifact, secret, 'session-output/style.css');
    assert.equal(css?.bytes.toString(), `body{color:${color}}`);
  }
});

test('existing v1 workspace sessions preserve modified files and fail if their copy disappears', async t => {
  const { project, options, root, registries } = await fixture(t);
  const directory = path.join(options.dataDir, 'workspaces', 'old-copy', 'workspace');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'index.html'), 'important existing changes');
  await writeFile(path.join(path.dirname(directory), 'manifest.json'), JSON.stringify({ version: 1, sessionId: 'old-copy', source: project, excluded: [] }));
  await writeFile(path.join(options.dataDir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{ id: 'old-copy', name: 'Existing copy', cwd: directory, projectCwd: project, workspaceId: 'old-copy', updatedAt: new Date().toISOString(), messageCount: 0 }] }));
  const registry = new SessionRegistry({ ...options, listNative: async () => [], processFactory: options => new MockPi(options) });
  registries.push(registry);
  const detail = await registry.detail('old-copy');
  assert.equal(detail.session.cwd, project);
  assert.equal(detail.session.workspaceCwd, directory);
  assert.equal(detail.session.isolated, true);
  assert.equal(detail.session.outputCwd, undefined);
  assert.equal(await readFile(path.join(directory, 'index.html'), 'utf8'), 'important existing changes');
  assert.equal(await readFile(path.join(project, 'index.html'), 'utf8'), '<h1>source</h1>');
  await registry.close('old-copy');
  await rm(directory, { recursive: true });
  await assert.rejects(registry.detail('old-copy'), /incomplete|缺失/);
});
