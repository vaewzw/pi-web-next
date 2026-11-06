import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export interface WorkspaceInfo {
  directory: string;
  source: string;
  excluded: string[];
}

const validId = (value: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(value);

/** Keeps existing project copies readable; new sessions only allocate an output directory. */
export class WorkspaceStore {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = path.resolve(directory);
  }

  async prepareOutput(sessionId: string): Promise<string> {
    if (!validId(sessionId)) throw new Error('Invalid session output ID');
    const root = path.join(path.dirname(this.directory), 'outputs');
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory()) throw new Error('Session output ownership validation failed');
    const canonicalRoot = await realpath(root);
    const directory = path.join(root, sessionId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== path.join(canonicalRoot, sessionId)) {
      throw new Error('Session output ownership validation failed');
    }
    return path.join(canonicalRoot, sessionId);
  }

  async lookup(sessionId: string, expectedSource?: string): Promise<WorkspaceInfo | undefined> {
    if (!validId(sessionId)) throw new Error('Invalid session workspace ID');
    const container = path.join(this.directory, sessionId);
    const directory = path.join(container, 'workspace');
    const marker = path.join(container, 'manifest.json');
    try {
      const storeRoot = await realpath(this.directory);
      if (!(await lstat(container)).isDirectory() || !(await lstat(directory)).isDirectory() || !(await lstat(marker)).isFile()) throw new Error('Workspace ownership validation failed');
      if (await realpath(directory) !== path.join(storeRoot, sessionId, 'workspace')) throw new Error('Workspace ownership validation failed');
      const info = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>;
      if (info.version !== 1 || info.sessionId !== sessionId || typeof info.source !== 'string' || !path.isAbsolute(info.source) || !Array.isArray(info.excluded) || !info.excluded.every(value => typeof value === 'string')) throw new Error('Workspace ownership validation failed');
      if (expectedSource && path.resolve(expectedSource) !== info.source) throw new Error('Session workspace already belongs to a different project');
      return { directory, source: info.source, excluded: info.excluded as string[] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // A partially missing existing workspace must not be silently replaced.
        try { await lstat(container); } catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw missing; }
        throw new Error('Session workspace is incomplete; original project was left unchanged');
      }
      throw error;
    }
  }

}
