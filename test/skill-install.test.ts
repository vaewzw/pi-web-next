import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { c as tarCreate } from 'tar';
import { SkillStore } from '../server/skills.js';

const SKILL = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n说明。\n`;

// A hand-rolled tar builder for entries the tar packer would refuse to create
// (path traversal), mirroring a hostile archive a server must never trust.
function tarEntry(name: string, content: string): Buffer[] {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  const body = Buffer.from(content, 'utf8');
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write(' '.repeat(8), 148, 8);
  header.write('0', 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const padding = Buffer.alloc((512 - body.length % 512) % 512);
  return [header, body, padding];
}

interface Fixture {
  root: string;
  agentDir: string;
  cwd: string;
  store: SkillStore;
  origin: string;
  cleanup: () => Promise<void>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-skill-install-test-'));
  const agentDir = path.join(root, 'agent');
  const cwd = path.join(root, 'project');
  await mkdir(path.join(agentDir, 'skills', 'local-skill'), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ skills: [] }));
  await writeFile(path.join(agentDir, 'skills', 'local-skill', 'SKILL.md'), SKILL('local-skill', '手工放置的本地技能。'));

  // Repository fixture: alpha at a documented subpath, beta only findable by name,
  // and a second repo providing the same skill name for the collision test.
  const repo = path.join(root, 'repo');
  await mkdir(path.join(repo, 'cool-repo-main', 'skills', 'alpha'), { recursive: true });
  await mkdir(path.join(repo, 'cool-repo-main', 'nested', 'deep', 'beta'), { recursive: true });
  await writeFile(path.join(repo, 'cool-repo-main', 'skills', 'alpha', 'SKILL.md'), SKILL('alpha-skill', 'Alpha 描述。'));
  await writeFile(path.join(repo, 'cool-repo-main', 'nested', 'deep', 'beta', 'SKILL.md'), SKILL('beta-skill', 'Beta 描述。'));
  await writeFile(path.join(repo, 'cool-repo-main', 'README.md'), 'readme');
  const repoMain = path.join(repo, 'cool-repo-main.tgz');
  await tarCreate({ gzip: true, cwd: repo, file: repoMain }, ['cool-repo-main']);

  const other = path.join(root, 'other');
  await mkdir(path.join(other, 'alpha-repo-main', 'skills', 'alpha'), { recursive: true });
  await writeFile(path.join(other, 'alpha-repo-main', 'skills', 'alpha', 'SKILL.md'), SKILL('alpha-skill', '同名但不同来源。'));
  const otherMain = path.join(other, 'alpha-repo-main.tgz');
  await tarCreate({ gzip: true, cwd: other, file: otherMain }, ['alpha-repo-main']);

  const hostile = Buffer.concat([
    ...tarEntry('evil-repo-main/skills/evil/SKILL.md', SKILL('evil-skill', '带路径穿越条目的仓库。')),
    ...tarEntry('../pi-skill-escape-probe.txt', 'should never be written'),
    Buffer.alloc(1024),
  ]);
  const hostileGz = gzipSync(hostile);

  const searchResponse = JSON.stringify({
    query: 'x', searchType: 'semantic',
    skills: [
      { id: 'acme/cool-repo/skills/alpha', name: 'alpha-skill', installs: 42, source: 'acme/cool-repo' },
      { id: 'acme/cool-repo/beta', name: 'beta-skill', installs: 7, source: 'acme/cool-repo' },
      { id: 'not-a-valid-id', name: 'broken-entry', installs: 1 },
      { id: 'acme/other-repo/skills/alpha', name: 'alpha-other', installs: 99, source: 'acme/other-repo' },
      { id: 'acme/evil-repo/skills/evil', name: 'evil-skill', installs: 3, source: 'acme/evil-repo' },
    ],
    count: 5,
  });
  const tarballs: Record<string, Buffer> = {
    'acme/cool-repo/main': await readFile(repoMain),
    'acme/cool-repo/master': await readFile(repoMain),
    'acme/other-repo/master': await readFile(otherMain),
    'acme/evil-repo/main': hostileGz,
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/search') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(searchResponse);
      return;
    }
    const match = /^\/tarball\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const bytes = tarballs[`${match[1]}/${match[2]}/${match[3]}`];
      if (!bytes) { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { 'Content-Type': 'application/gzip' });
      response.end(bytes);
      return;
    }
    response.writeHead(404); response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const store = new SkillStore({
    agentDir, cwd,
    recordPath: path.join(root, 'records.json'),
    discoverEndpoint: `${origin}/api/search`,
    tarballUrl: (owner, repo, branch) => `${origin}/tarball/${owner}/${repo}/${branch}`,
  });
  const cleanup = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  };
  t.after(cleanup);
  return { root, agentDir, cwd, store, origin, cleanup };
}

const names = (listing: { skills: { name: string }[] }) => listing.skills.map(skill => skill.name);

test('discover parses the public index, drops malformed entries and marks installed skills', async t => {
  const { store } = await fixture(t);
  const first = await store.discover('anything');
  assert.deepEqual(first.skills.map(skill => skill.name).sort(), ['alpha-other', 'alpha-skill', 'beta-skill', 'evil-skill']);
  assert.equal(first.skills.every(skill => !skill.installed), true);

  await store.install('acme/cool-repo/skills/alpha');
  const second = await store.discover('anything');
  const alpha = second.skills.find(skill => skill.id === 'acme/cool-repo/skills/alpha')!;
  assert.equal(alpha.installed, true);
  assert.equal(second.skills.find(skill => skill.id === 'acme/other-repo/skills/alpha')!.installed, false);
  await assert.rejects(store.discover('a'), /至少需要 2 个字符/);
});

test('install extracts the documented subpath, records provenance and shows the skill enabled', async t => {
  const { store, agentDir, root } = await fixture(t);
  const listing = await store.install('acme/cool-repo/skills/alpha');
  assert.ok(names(listing).includes('alpha-skill'));
  assert.equal(listing.skills.find(skill => skill.name === 'alpha-skill')!.enabled, true);
  assert.equal(listing.skills.find(skill => skill.name === 'alpha-skill')!.removable, true);

  const installed = await readFile(path.join(agentDir, 'skills', 'alpha', 'SKILL.md'), 'utf8');
  assert.match(installed, /name: alpha-skill/);
  const records = JSON.parse(await readFile(path.join(root, 'records.json'), 'utf8'));
  assert.equal(records.alpha.id, 'acme/cool-repo/skills/alpha');
  assert.equal(records.alpha.repo, 'acme/cool-repo');
  assert.equal(records.alpha.branch, 'main');

  // Local skills are listed but not removable.
  const local = listing.skills.find(skill => skill.name === 'local-skill')!;
  assert.equal(local.removable, undefined);
  assert.equal((await stat(path.join(agentDir, 'skills'))).isDirectory(), true);
});

test('install falls back to a name-based search and to the master branch when needed', async t => {
  const { store } = await fixture(t);
  // 'beta' has no direct directory: the finder must locate nested/deep/beta.
  const byName = await store.install('acme/cool-repo/beta');
  assert.ok(names(byName).includes('beta-skill'));
  // The other repo only exists on the master branch.
  const byBranch = await store.install('acme/other-repo/skills/alpha');
  assert.ok(names(byBranch).includes('alpha-skill'));
  await assert.rejects(store.install('acme/missing-repo/skills/x'), /不存在或无法下载/);
});

test('install refuses unsafe archives and never writes outside the extraction root', async t => {
  const { store, agentDir } = await fixture(t);
  await assert.rejects(store.install('acme/evil-repo/skills/evil'), /不安全/);
  assert.equal(existsSync(path.join(agentDir, 'skills', 'evil')), false);
  assert.equal(existsSync(path.join(os.tmpdir(), 'pi-skill-escape-probe.txt')), false);
});

test('reinstalling the same id updates in place; a foreign skill with the same name collides', async t => {
  const { store, agentDir } = await fixture(t);
  await store.install('acme/cool-repo/skills/alpha');
  await store.install('acme/cool-repo/skills/alpha'); // Same id: idempotent update.
  assert.match(await readFile(path.join(agentDir, 'skills', 'alpha', 'SKILL.md'), 'utf8'), /Alpha 描述。/);
  // Same directory name, different source id: refused rather than overwritten.
  await assert.rejects(store.install('acme/other-repo/skills/alpha'), /已存在/);
});

test('uninstall removes only skills installed by this server', async t => {
  const { store, agentDir } = await fixture(t);
  await store.install('acme/cool-repo/skills/alpha');
  const listing = await store.uninstall('alpha');
  assert.equal(listing.skills.some(skill => skill.name === 'alpha-skill'), false);
  assert.equal(existsSync(path.join(agentDir, 'skills', 'alpha')), false);
  await assert.rejects(store.uninstall('local-skill'), /不是由本服务安装的/);
  await assert.rejects(store.uninstall('never-installed'), /不是由本服务安装的/);
  await assert.rejects(store.uninstall('../escape'), /无效的技能标识/);
});

test('invalid directory ids are rejected before any network access', async t => {
  const { store, agentDir } = await fixture(t);
  await assert.rejects(store.install('two-parts'), /无效的技能标识/);
  await assert.rejects(store.install('ac.me/cool-repo/x'), /无效的技能来源/);
  await assert.rejects(store.install('acme/cool-repo/../escape'), /无效的技能路径/);
  await assert.rejects(store.install('acme/cool-repo/..'), /无效的技能路径/);
  await assert.rejects(store.install(''), /无效的技能标识/);
  // The browser removes installed skills by their SKILL.md path.
  await store.install('acme/cool-repo/skills/alpha');
  await assert.rejects(store.uninstall('../escape'), /无效的技能标识/);
  const listing = await store.uninstall(path.join(agentDir, 'skills', 'alpha', 'SKILL.md'));
  assert.equal(listing.skills.some(skill => skill.name === 'alpha-skill'), false);
});
