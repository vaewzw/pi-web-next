import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { extract as tarExtract } from 'tar';
import {
  DefaultPackageManager, SettingsManager, loadSkills,
  type PathMetadata, type ResolvedResource,
} from '@earendil-works/pi-coding-agent';
import { HttpError } from './errors.js';
import type { DiscoverableSkill, SkillEntry, SkillListing, SkillSource } from '../shared/web-protocol.js';

const PATTERN_PREFIXES = new Set(['!', '+', '-']);
const SEARCH_ENDPOINT = 'https://skills.sh/api/search';
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const INSTALL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ARCHIVE_LIMIT = 80 * 1024 * 1024;
const EXTRACTED_LIMIT = 200 * 1024 * 1024;
const SKILL_FILE_LIMIT = 2000;
const SKILL_TOTAL_LIMIT = 40 * 1024 * 1024;
const SKILL_SINGLE_FILE_LIMIT = 20 * 1024 * 1024;

function posix(value: string): string { return value.split(path.sep).join('/').replace(/\/+$/, ''); }
/** The path a settings entry points at, without its pattern prefix. */
function entryTarget(entry: string): string {
  const stripped = PATTERN_PREFIXES.has(entry.slice(0, 1)) ? entry.slice(1) : entry;
  return posix(stripped.startsWith('./') ? stripped.slice(2) : stripped);
}
function isPattern(entry: string): boolean { return PATTERN_PREFIXES.has(entry.slice(0, 1)); }
function shorten(value: string): string {
  const home = os.homedir();
  return value === home || value.startsWith(`${home}/`) ? value.replace(home, '~') : value;
}

/** pi resolves a directory resource to its SKILL.md file; other paths stay. */
function skillFile(resourcePath: string): string {
  const candidate = path.join(resourcePath, 'SKILL.md');
  return resourcePath.endsWith('SKILL.md') ? resourcePath : candidate;
}

function defaultAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  return fromEnv ? fromEnv : path.join(os.homedir(), '.pi', 'agent');
}

export interface SkillStoreOptions {
  /** pi agent directory; defaults to the same one the spawned CLI uses. */
  agentDir?: string;
  /** Working directory for project-scope discovery. */
  cwd: string;
  /** Install bookkeeping: which skills this server installed and where from. */
  recordPath?: string;
  /** skills.sh-compatible search endpoint; overridable for tests. */
  discoverEndpoint?: string;
  /** Maps owner/repo/branch to a tar.gz URL; overridable for tests. */
  tarballUrl?: (owner: string, repo: string, branch: string) => string;
}

/**
 * Skill management for the server's pi installation. Reads and writes the very
 * settings pi itself consumes (`~/.pi/agent/settings.json` `skills` array), so
 * every toggle is respected equally by pi-web sessions and the native CLI. Pi
 * pattern semantics are preserved: plain entries include, `!` excludes, `+` and
 * `-` force include/exclude exact paths.
 */
export class SkillStore {
  private readonly agentDir: string;
  private readonly cwd: string;
  private readonly settings: SettingsManager;
  private readonly recordPath: string;
  private readonly discoverEndpoint: string;
  private readonly tarballUrl: (owner: string, repo: string, branch: string) => string;
  private proxyAgent?: ProxyAgent;

  constructor(options: SkillStoreOptions) {
    this.agentDir = options.agentDir ? path.resolve(options.agentDir) : defaultAgentDir();
    this.cwd = options.cwd;
    this.settings = SettingsManager.create(this.cwd, this.agentDir);
    this.recordPath = options.recordPath ?? path.join(this.agentDir, '.pi-web-skill-installs.json');
    this.discoverEndpoint = options.discoverEndpoint ?? SEARCH_ENDPOINT;
    this.tarballUrl = options.tarballUrl ?? ((owner, repo, branch) => `https://codeload.github.com/${owner}/${repo}/tar.gz/refs/heads/${branch}`);
  }

  private scopeEntries(scope: 'user' | 'project'): string[] {
    const settings = scope === 'user' ? this.settings.getGlobalSettings() : this.settings.getProjectSettings();
    return [...(settings.skills ?? [])];
  }

  private writeScope(scope: 'user' | 'project', entries: string[]): void {
    if (scope === 'user') this.settings.setSkillPaths(entries);
    else this.settings.setProjectSkillPaths(entries);
  }

  private expand(input: string): string {
    if (input === '~') return os.homedir();
    if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
    return path.isAbsolute(input) ? input : path.resolve(this.agentDir, input);
  }

  /** The authoritative enabled map, keyed by SKILL.md path. */
  private async resolved(): Promise<Map<string, ResolvedResource>> {
    const manager = new DefaultPackageManager({ cwd: this.cwd, agentDir: this.agentDir, settingsManager: this.settings });
    const map = new Map<string, ResolvedResource>();
    for (const resource of (await manager.resolve()).skills) map.set(skillFile(resource.path), resource);
    return map;
  }

  private sourceLabel(metadata: PathMetadata, skillFilePath: string, plainEntries: { raw: string; resolved: string }[]): string {
    if (metadata.source === 'local') {
      const match = plainEntries.find(({ resolved }) => skillFilePath === resolved || skillFilePath.startsWith(`${resolved}/`));
      if (match) return shorten(match.raw);
    }
    if (metadata.source === 'auto') {
      const baseDir = metadata.baseDir ? path.resolve(metadata.baseDir) : '';
      if (baseDir === this.agentDir) return 'pi 技能目录';
      if (baseDir === path.join(os.homedir(), '.agents')) return '~/.agents/skills';
      if (baseDir) return `${shorten(baseDir)}/skills`;
      return shorten(skillFilePath);
    }
    if (metadata.origin === 'package') return '扩展包';
    return metadata.source;
  }

  async list(): Promise<SkillListing> {
    await this.settings.reload();
    const resources = await this.resolved();
    const records = await this.readRecords();
    const managedRoot = path.join(this.agentDir, 'skills') + path.sep;
    const plainEntries = this.scopeEntries('user').concat(this.scopeEntries('project'))
      .filter(entry => !isPattern(entry))
      .map(raw => ({ raw, resolved: this.expand(raw) }));
    const loader = await loadSkills({
      cwd: this.cwd, agentDir: this.agentDir,
      skillPaths: [...resources.keys()], includeDefaults: false,
    });
    const loaded = new Map(loader.skills.map(skill => [skill.filePath, skill]));
    const skills: SkillEntry[] = [];
    for (const [skillFilePath, resource] of resources) {
      const skill = loaded.get(skillFilePath);
      const name = skill?.name ?? path.basename(path.dirname(skillFilePath));
      const recordKey = path.basename(path.dirname(skillFilePath));
      skills.push({
        name,
        description: skill?.description ?? '',
        filePath: skillFilePath,
        directory: path.dirname(skillFilePath),
        enabled: resource.enabled,
        scope: resource.metadata.scope === 'project' ? 'project' : 'user',
        source: this.sourceLabel(resource.metadata, skillFilePath, plainEntries),
        commandAvailable: skill?.disableModelInvocation !== true,
        ...(skillFilePath.startsWith(managedRoot) && records[recordKey] ? { removable: true } : {}),
        ...(skill ? {} : { warning: '无法解析 SKILL.md，请检查 frontmatter 的 name 与 description。' }),
      });
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    const sources: SkillSource[] = plainEntries
      .filter((entry, index, all) => all.findIndex(other => other.resolved === entry.resolved) === index)
      .map(entry => ({
        path: entry.raw,
        label: shorten(entry.raw),
        skillCount: skills.filter(skill => skill.filePath === entry.resolved || skill.filePath.startsWith(`${posix(entry.resolved)}/`)).length,
      }));
    return { skills, sources, diagnostics: loader.diagnostics.map(item => `${item.message}${item.path ? `：${item.path}` : ''}`) };
  }

  /** Enable or disable one listed skill by writing pi's own pattern syntax. */
  async toggle(filePath: string, enabled: boolean): Promise<SkillListing> {
    if (typeof filePath !== 'string' || !filePath.endsWith('SKILL.md')) throw new HttpError(400, '无效的技能路径。');
    await this.settings.reload();
    const target = (await this.resolved()).get(filePath);
    if (!target) throw new HttpError(404, '未发现该技能，请刷新列表。');
    const scope = target.metadata.scope === 'project' ? 'project' : 'user';
    const forms = [posix(path.dirname(filePath)), posix(filePath)];
    const entries = this.scopeEntries(scope).filter(entry => {
      // Remove our previous exact toggles for this skill; broad patterns the
      // user wrote by hand are left untouched and resolved by the oracle below.
      const exact = entry.startsWith('+') || entry.startsWith('-');
      return !(exact && forms.includes(entryTarget(entry)));
    });
    if (!enabled) entries.push(`-${forms[0]}`);
    this.writeScope(scope, entries);
    if ((await this.resolved()).get(filePath)?.enabled !== enabled) {
      if (!enabled) throw new HttpError(409, '无法停用该技能，请检查设置中的 skills 数组。');
      // A broad exclusion still wins: force-include the exact path.
      const forced = this.scopeEntries(scope);
      forced.push(`+${forms[0]}`);
      this.writeScope(scope, forced);
      if ((await this.resolved()).get(filePath)?.enabled !== enabled) {
        throw new HttpError(409, '该技能被更高优先级的排除规则（- 模式）禁用，请手动调整设置文件中的 skills 数组。');
      }
    }
    return this.list();
  }

  /** Equip a new skill source: a SKILL.md directory, a single .md file, or a folder of skill directories. */
  async addSource(input: string): Promise<SkillListing> {
    const raw = String(input ?? '').trim();
    if (!raw) throw new HttpError(400, '请提供技能目录或 SKILL.md 文件的路径。');
    await this.settings.reload();
    let target: string;
    try { target = await realpath(this.expand(raw)); }
    catch { throw new HttpError(400, '路径不存在。'); }
    const probe = await loadSkills({ cwd: this.cwd, agentDir: this.agentDir, skillPaths: [target], includeDefaults: false });
    if (!probe.skills.length) throw new HttpError(400, '该路径下没有可用技能：需要包含 SKILL.md 的目录，或由多个技能目录组成的文件夹。');
    const entries = this.scopeEntries('user');
    if (entries.some(entry => entryTarget(entry) === posix(target))) throw new HttpError(409, '该来源已经在技能列表中。');
    entries.push(target);
    this.settings.setSkillPaths(entries);
    return this.list();
  }

  /** Unequip a previously added source and its exact toggle patterns. */
  async removeSource(input: string): Promise<SkillListing> {
    const raw = String(input ?? '').trim();
    if (!raw) throw new HttpError(400, '请提供要移除的技能来源路径。');
    await this.settings.reload();
    const target = posix(this.expand(raw));
    const entries = this.scopeEntries('user');
    const kept = entries.filter(entry => {
      const normalized = entryTarget(entry);
      if (normalized === target && !entry.startsWith('!')) return false;
      if ((entry.startsWith('+') || entry.startsWith('-')) && normalized.startsWith(`${target}/`)) return false;
      return true;
    });
    if (kept.length === entries.length) throw new HttpError(404, '该来源不在技能列表中。');
    this.settings.setSkillPaths(kept);
    return this.list();
  }

  // ========== 发现与安装（skills.sh 目录） ==========

  private httpOptions(url: string): { dispatcher?: ProxyAgent } {
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
    if (!proxy) return {};
    try {
      const hostname = new URL(url).hostname;
      if (['localhost', '127.0.0.1', '::1'].includes(hostname)) return {};
    } catch { /* A malformed URL fails the fetch itself, not the proxy setup. */ }
    this.proxyAgent ??= new ProxyAgent(proxy);
    return { dispatcher: this.proxyAgent };
  }

  /** Parse "owner/repo/skillId" from the public directory. Throws on anything malformed. */
  private parseDiscoverableId(id: string): { owner: string; repo: string; skillId: string } {
    if (typeof id !== 'string') throw new HttpError(400, '无效的技能标识。');
    const parts = id.split('/');
    if (parts.length < 3) throw new HttpError(400, '无效的技能标识。');
    const [owner, repo, ...rest] = parts;
    if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo)) throw new HttpError(400, '无效的技能来源。');
    const skillId = rest.join('/');
    if (!skillId || skillId.length > 200 || skillId.includes('\\') || skillId.includes('\0')
      || skillId.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      throw new HttpError(400, '无效的技能路径。');
    }
    return { owner, repo, skillId };
  }

  async discover(query: string): Promise<{ skills: DiscoverableSkill[] }> {
    const trimmed = String(query ?? '').trim();
    if (trimmed.length < 2) throw new HttpError(400, '搜索词至少需要 2 个字符。');
    const response = await undiciFetch(`${this.discoverEndpoint}?q=${encodeURIComponent(trimmed)}&limit=25&offset=0`,
      { ...this.httpOptions(this.discoverEndpoint), signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json' } });
    if (!response.ok) throw new HttpError(502, `搜索服务返回 HTTP ${response.status}。`);
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new HttpError(502, '搜索服务返回了无效响应。'); }
    const entries = (payload as { skills?: unknown })?.skills;
    if (!Array.isArray(entries)) throw new HttpError(502, '搜索服务响应缺少技能列表。');
    const records = await this.readRecords();
    const installedIds = new Set(Object.values(records).map(record => record.id));
    let installedNames: Set<string> = new Set();
    try { installedNames = new Set((await this.list()).skills.map(skill => skill.name)); } catch { /* Listing failures must not block search. */ }
    const skills: DiscoverableSkill[] = [];
    for (const entry of entries) {
      const candidate = entry as { id?: unknown; name?: unknown; installs?: unknown; source?: unknown };
      if (typeof candidate.id !== 'string' || typeof candidate.name !== 'string') continue;
      let parsed: { owner: string; repo: string; skillId: string };
      try { parsed = this.parseDiscoverableId(candidate.id); } catch { continue; }
      const expected = `${parsed.owner}/${parsed.repo}`;
      if (candidate.source !== undefined && candidate.source !== expected) continue;
      skills.push({
        id: candidate.id,
        name: candidate.name,
        source: expected,
        installs: Number(candidate.installs ?? 0) || 0,
        installed: installedIds.has(candidate.id) || installedNames.has(candidate.name),
      });
    }
    return { skills };
  }

  private async readRecords(): Promise<Record<string, { id: string; repo: string; skillId: string; branch: string; installedAt: string }>> {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.recordPath, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed as Record<string, { id: string; repo: string; skillId: string; branch: string; installedAt: string }>;
    } catch { return {}; }
  }

  private async writeRecords(records: Record<string, unknown>): Promise<void> {
    mkdirSync(path.dirname(this.recordPath), { recursive: true });
    const temporary = `${this.recordPath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600 });
    renameSync(temporary, this.recordPath);
  }

  /** Find the skill directory inside an extracted repo, anchored on SKILL.md.
   *  Real codeload archives carry a single top-level repo directory; hostile or
   *  hand-built ones may not, so every candidate is searched from the root too. */
  private locateSkillDir(root: string, skillId: string): string | undefined {
    const bases = [root, ...readdirSyncDirs(root).map(directory => path.join(root, directory))];
    for (const base of bases) {
      const direct = path.join(base, skillId);
      if (hasSkillFile(direct)) return direct;
    }
    const wanted = path.basename(skillId);
    for (const base of bases) {
      const found = findDirByName(base, wanted, 0);
      if (found) return found;
    }
    for (const base of bases) if (hasSkillFile(base)) return base;
    return undefined;
  }

  /** Copy a skill directory with hard caps; never follows symlinks. */
  private async copySkillDir(source: string, target: string): Promise<void> {
    let files = 0;
    let bytes = 0;
    const walk = async (from: string, to: string): Promise<void> => {
      await mkdir(to, { recursive: true });
      for (const entry of await readdir(from, { withFileTypes: true })) {
        if (entry.name === '.' || entry.name === '..') continue;
        const fromPath = path.join(from, entry.name);
        const toPath = path.join(to, entry.name);
        if (entry.isDirectory()) await walk(fromPath, toPath);
        else if (entry.isFile()) {
          if (++files > SKILL_FILE_LIMIT) throw new HttpError(413, '技能文件数量超出限制。');
          const size = (await stat(fromPath)).size;
          if (size > SKILL_SINGLE_FILE_LIMIT) throw new HttpError(413, '技能文件超出大小限制。');
          bytes += size;
          if (bytes > SKILL_TOTAL_LIMIT) throw new HttpError(413, '技能总大小超出限制。');
          await cp(fromPath, toPath, { verbatimSymlinks: false });
        }
        // Symlinks and other specials are skipped: skill content is files only.
      }
    };
    await walk(source, target);
  }

  /** Install one skill from the public directory by cloning just its files into ~/.pi/agent/skills. */
  async install(id: string): Promise<SkillListing> {
    const target = this.parseDiscoverableId(id);
    await this.settings.reload();
    let archive: Buffer | undefined;
    let branch = '';
    for (const candidate of ['main', 'master']) {
      const url = this.tarballUrl(target.owner, target.repo, candidate);
      const response = await undiciFetch(url,
        { ...this.httpOptions(url), signal: AbortSignal.timeout(120_000) });
      if (response.status === 404 || response.status === 403) continue;
      if (!response.ok) throw new HttpError(502, `下载技能仓库失败（HTTP ${response.status}）。`);
      // Enforce the limit while downloading instead of buffering first.
      const tooLarge = () => new HttpError(413, '技能仓库超出大小限制。');
      if (Number(response.headers.get('content-length')) > ARCHIVE_LIMIT) { await response.body?.cancel(); throw tooLarge(); }
      const chunks: Buffer[] = [];
      let received = 0;
      if (response.body) for await (const chunk of response.body) {
        received += chunk.byteLength;
        // Throwing out of for-await cancels the body stream.
        if (received > ARCHIVE_LIMIT) throw tooLarge();
        chunks.push(Buffer.from(chunk));
      }
      archive = Buffer.concat(chunks);
      branch = candidate;
      break;
    }
    if (!archive) throw new HttpError(404, '技能仓库不存在或无法下载。');
    let plain: Buffer;
    // maxOutputLength stops a gzip bomb before it is fully inflated in memory.
    try { plain = gunzipSync(archive, { maxOutputLength: EXTRACTED_LIMIT }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError(413, '技能仓库解压后超出大小限制。');
      throw new HttpError(422, '技能仓库压缩包无效。');
    }

    const temp = await mkdtemp(path.join(os.tmpdir(), 'pi-skill-install-'));
    try {
      let files = 0;
      let bytes = 0;
      let rejected = false;
      const tarPath = path.join(temp, 'repo.tar');
      const extractRoot = path.join(temp, 'extract');
      await writeFile(tarPath, plain);
      await mkdir(extractRoot, { recursive: true });
      await new Promise<void>((resolve, reject) => tarExtract({
        file: tarPath, cwd: extractRoot, strict: true,
        filter: (entryPath: string, entry: { type?: string; size?: number }) => {
          if (rejected) return false;
          const type = String(entry?.type ?? 'File');
          if (type !== 'File' && type !== 'Directory') return false;
          const normalized = entryPath.split('\\').join('/');
          if (normalized.startsWith('/') || normalized.split('/').includes('..')) { rejected = true; return false; }
          if (type === 'File' && typeof entry.size === 'number') {
            if (entry.size > SKILL_SINGLE_FILE_LIMIT) { rejected = true; return false; }
            files++;
            bytes += entry.size;
            if (files > SKILL_FILE_LIMIT || bytes > EXTRACTED_LIMIT) { rejected = true; return false; }
          }
          return true;
        },
      }, error => (error ? reject(error instanceof HttpError ? error : new HttpError(422, '技能仓库包含不安全或无法解析的内容。')) : resolve())));
      if (rejected) throw new HttpError(422, '技能仓库包含不安全或超限的内容。');

      const skillDir = this.locateSkillDir(extractRoot, target.skillId);
      if (!skillDir) throw new HttpError(422, '仓库中未找到该技能（缺少 SKILL.md）。');
      const name = path.basename(skillDir);
      if (!INSTALL_NAME_PATTERN.test(name)) throw new HttpError(422, `技能目录名 ${name} 不可安装。`);
      const records = await this.readRecords();
      const destination = path.join(this.agentDir, 'skills', name);
      if (existsSync(destination) && records[name]?.id !== id) {
        throw new HttpError(409, `技能目录 ${name} 已存在，且不是本服务安装的同名技能。`);
      }
      await mkdir(path.join(this.agentDir, 'skills'), { recursive: true });
      await rm(destination, { recursive: true, force: true });
      await this.copySkillDir(skillDir, destination);
      records[name] = { id, repo: `${target.owner}/${target.repo}`, skillId: target.skillId, branch, installedAt: new Date().toISOString() };
      await this.writeRecords(records);
      return this.list();
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  /** Remove a skill this server installed. Never touches skills it did not install.
   *  Accepts the skill's SKILL.md path (what the browser has) or its directory name. */
  async uninstall(target: string): Promise<SkillListing> {
    if (typeof target !== 'string' || !target.trim()) throw new HttpError(400, '无效的技能标识。');
    let name = target.trim();
    if (name.endsWith('/SKILL.md')) name = path.basename(path.dirname(name));
    else if (name.includes('/')) throw new HttpError(400, '无效的技能标识。');
    if (!INSTALL_NAME_PATTERN.test(name)) throw new HttpError(400, '无效的技能名。');
    await this.settings.reload();
    const records = await this.readRecords();
    if (!records[name]) throw new HttpError(404, '该技能不是由本服务安装的，请手动删除其目录。');
    await rm(path.join(this.agentDir, 'skills', name), { recursive: true, force: true });
    delete records[name];
    await this.writeRecords(records);
    return this.list();
  }
}

function readdirSyncDirs(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch { return []; }
}

function hasSkillFile(directory: string): boolean {
  try { return statSync(path.join(directory, 'SKILL.md')).isFile(); } catch { return false; }
}

function findDirByName(root: string, wanted: string, depth: number): string | undefined {
  if (depth > 4) return undefined;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return undefined; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const candidate = path.join(root, entry.name);
    if (entry.name === wanted && hasSkillFile(candidate)) return candidate;
    const found = findDirByName(candidate, wanted, depth + 1);
    if (found) return found;
  }
  return undefined;
}
