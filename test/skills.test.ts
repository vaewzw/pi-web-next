import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createServer, type Server } from 'node:http';
import { SessionRegistry } from '../server/session-registry.js';
import { createWebServer } from '../server/http.js';
import { SkillStore } from '../server/skills.js';
import type { SkillEntry, SkillListing } from '../shared/web-protocol.js';
import { MockPi } from './helpers/mock-pi.js';

const SKILL = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n说明正文。\n`;

interface Fixture {
  root: string;
  agentDir: string;
  projectDir: string;
  sourcesDir: string;
  extraDir: string;
  store: SkillStore;
  registry: SessionRegistry;
  server: Server;
  origin: string;
  cleanup: () => Promise<void>;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-skills-test-'));
  const agentDir = path.join(root, 'agent');
  const projectDir = path.join(root, 'project');
  const sourcesDir = path.join(root, 'sources');
  const extraDir = path.join(root, 'extra');
  for (const directory of [agentDir, projectDir, sourcesDir, extraDir]) await mkdir(directory, { recursive: true });

  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ skills: [sourcesDir] }, null, 2));
  // alpha: equipped through a settings source entry.
  await mkdir(path.join(sourcesDir, 'alpha'));
  await writeFile(path.join(sourcesDir, 'alpha', 'SKILL.md'), SKILL('alpha-skill', 'Alpha 技能的描述。'));
  // beta: auto-discovered from the agent skills directory.
  await mkdir(path.join(agentDir, 'skills', 'beta'), { recursive: true });
  await writeFile(path.join(agentDir, 'skills', 'beta', 'SKILL.md'), SKILL('beta-skill', 'Beta 技能的描述。'));
  // delta: disabled by a hand-written broad exclusion pattern.
  await mkdir(path.join(agentDir, 'skills', 'delta'), { recursive: true });
  await writeFile(path.join(agentDir, 'skills', 'delta', 'SKILL.md'), SKILL('delta-skill', '被 !delta 模式排除的技能。'));
  const settings = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(agentDir, 'settings.json'), 'utf8'));
  settings.skills.push('!delta');
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2));
  // gamma: lives in a not-yet-equipped directory.
  await mkdir(path.join(extraDir, 'gamma'));
  await writeFile(path.join(extraDir, 'gamma', 'SKILL.md'), SKILL('gamma-skill', '等待装配的技能。'));

  const store = new SkillStore({ agentDir, cwd: projectDir });
  const processes: MockPi[] = [];
  const registry = new SessionRegistry({
    dataDir: path.join(root, 'data'), defaultCwd: projectDir, agentDir,
    listNative: async () => [],
    processFactory: options => { const rpc = new MockPi(options); processes.push(rpc); return rpc; },
  });
  const server = createWebServer(registry, { staticDir: path.join(root, 'static'), host: '127.0.0.1' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const cleanup = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await registry.shutdown();
    await rm(root, { recursive: true, force: true });
  };
  t.after(cleanup);
  return { root, agentDir, projectDir, sourcesDir, extraDir, store, registry, server, origin, cleanup };
}

const byName = (listing: SkillListing, name: string): SkillEntry | undefined =>
  listing.skills.find(skill => skill.name === name);

const http = async <T>(origin: string, path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(`${origin}${path}`, init);
  const body = await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.error}`);
  return body as T;
};

test('list discovers equipped, auto-discovered and disabled skills with their sources', async t => {
  const { store } = await fixture(t);
  const listing = await store.list();
  const alpha = byName(listing, 'alpha-skill');
  const beta = byName(listing, 'beta-skill');
  const delta = byName(listing, 'delta-skill');
  assert.ok(alpha && alpha.enabled, 'equipped skill should be enabled');
  assert.ok(beta && beta.enabled, 'auto-discovered skill should be enabled');
  assert.ok(delta && !delta.enabled, 'the !delta pattern should disable the skill');
  assert.ok(beta.source.includes('pi 技能目录'), `beta source label: ${beta.source}`);
  assert.equal(listing.sources.length, 1);
  assert.equal(listing.sources[0].skillCount >= 1, true);
  assert.deepEqual(listing.skills.map(skill => skill.name).sort(), ['alpha-skill', 'beta-skill', 'delta-skill']);
});

test('toggle writes reversible patterns and a broad exclusion is overridden by force-include', async t => {
  const { store, agentDir } = await fixture(t);
  const before = await store.list();
  const alpha = byName(before, 'alpha-skill')!;
  const disabled = await store.toggle(alpha.filePath, false);
  assert.equal(byName(disabled, 'alpha-skill')!.enabled, false);
  const settings = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.ok(settings.skills.some((entry: string) => entry.startsWith('-') && entry.endsWith('alpha')), 'disable should write a - pattern');

  const enabled = await store.toggle(alpha.filePath, true);
  assert.equal(byName(enabled, 'alpha-skill')!.enabled, true);
  const restored = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.ok(!restored.skills.some((entry: string) => entry.startsWith('-')), 're-enable should remove the - pattern');

  // delta is disabled by the broad "!delta" pattern; enabling adds a + pattern.
  const delta = byName(enabled, 'delta-skill')!;
  const forced = await store.toggle(delta.filePath, true);
  assert.equal(byName(forced, 'delta-skill')!.enabled, true);
  const forcedSettings = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.ok(forcedSettings.skills.some((entry: string) => entry.startsWith('+') && entry.endsWith('delta')), 'force-include pattern should be written');

  // Disabling again must work even with the + pattern present (- wins in pi).
  const refrozen = await store.toggle(delta.filePath, false);
  assert.equal(byName(refrozen, 'delta-skill')!.enabled, false);
});

test('toggle rejects unknown skill paths', async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.toggle('/nowhere/SKILL.md', false), /未发现该技能/);
  await assert.rejects(store.toggle('/nowhere/whatever.md', false), /无效的技能路径/);
});

test('addSource equips a directory, rejects duplicates and invalid paths, removeSource undoes it', async t => {
  const { store, extraDir } = await fixture(t);
  const listing = await store.addSource(extraDir);
  assert.ok(byName(listing, 'gamma-skill')?.enabled, 'the new source should be equipped and enabled');
  assert.ok(listing.sources.some(source => source.path === extraDir), 'the source should be listed');
  await assert.rejects(store.addSource(extraDir), /已经在技能列表中/);
  await assert.rejects(store.addSource('/definitely/missing'), /路径不存在/);
  await assert.rejects(store.addSource(''), /请提供/);
  const removed = await store.removeSource(extraDir);
  assert.equal(byName(removed, 'gamma-skill'), undefined, 'removing the source should unequip its skills');
  await assert.rejects(store.removeSource(extraDir), /不在技能列表中/);
});

test('registry exposes the store and HTTP routes manage skills end to end', async t => {
  const { origin, extraDir, agentDir } = await fixture(t);
  assert.ok((await http<{ skills: { name: string }[] }>(origin, '/api/skills')).skills.length >= 3, 'GET /api/skills lists discovered skills');

  const before = await http<{ skills: { name: string; enabled: boolean; filePath: string }[] }>(origin, '/api/skills');
  const alpha = before.skills.find(skill => skill.name === 'alpha-skill')!;
  const disabled = await http<{ skills: { name: string; enabled: boolean }[] }>(origin, '/api/skills/toggle', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: alpha.filePath, enabled: false }),
  });
  assert.equal(disabled.skills.find(skill => skill.name === 'alpha-skill')!.enabled, false);

  const equipped = await http<{ skills: { name: string; enabled: boolean }[] }>(origin, '/api/skills/sources', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: extraDir }),
  });
  assert.equal(equipped.skills.find(skill => skill.name === 'gamma-skill')!.enabled, true);

  const removed = await http<{ skills: { name: string }[] }>(origin, `/api/skills/sources?path=${encodeURIComponent(extraDir)}`, { method: 'DELETE' });
  assert.equal(removed.skills.find(skill => skill.name === 'gamma-skill'), undefined);

  // The settings file that the native CLI also reads reflects the final state.
  const settings = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(agentDir, 'settings.json'), 'utf8'));
  assert.ok(settings.skills.some((entry: string) => entry.startsWith('-') && entry.endsWith('alpha')));
  assert.ok(!settings.skills.includes(extraDir), 'the removed source entry should be gone');
});
