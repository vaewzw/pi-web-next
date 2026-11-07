import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_FILE_BYTES, UPLOAD_ID, type UploadedFile } from '../shared/attachments.js';
import { HttpError } from './errors.js';

interface StoredUpload extends UploadedFile { sessionId: string }

export class UploadStore {
  constructor(private readonly root: string) {}

  async save(sessionId: string, filename: string, mimeType: string, chunks: AsyncIterable<Uint8Array>): Promise<UploadedFile> {
    const name = path.basename(filename.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '_');
    if (!name || name === '.' || name === '..' || Buffer.byteLength(name) > 240) throw new HttpError(400, '文件名无效或过长，请重命名后重试。');
    const id = randomUUID();
    const directory = path.join(this.root, id);
    const target = path.join(directory, 'files', name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      const handle = await open(target, 'wx', 0o600);
      let size = 0;
      try {
        for await (const chunk of chunks) {
          size += chunk.byteLength;
          if (size > MAX_FILE_BYTES) throw new HttpError(413, '单个文件不能超过 20 MB。');
          await handle.writeFile(chunk);
        }
      } finally { await handle.close(); }
      const file: UploadedFile = { id, name, size, mimeType: /^[\w.+-]+\/[\w.+-]+$/.test(mimeType) ? mimeType : 'application/octet-stream', path: target };
      await writeFile(path.join(directory, 'metadata.json'), JSON.stringify({ ...file, sessionId }), { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async get(id: string, sessionId?: string): Promise<UploadedFile> {
    if (!UPLOAD_ID.test(id)) throw new HttpError(404, '附件不存在。');
    const directory = path.join(this.root, id);
    try {
      const stored: StoredUpload = JSON.parse(await readFile(path.join(directory, 'metadata.json'), 'utf8'));
      if (sessionId !== undefined && stored.sessionId !== sessionId) throw new HttpError(400, '附件不属于当前会话，请重新上传。');
      const target = path.join(directory, 'files', path.basename(stored.name));
      const [resolved, info] = await Promise.all([realpath(target), stat(target)]);
      const root = await realpath(directory);
      if (!resolved.startsWith(root + path.sep) || !info.isFile()) throw new HttpError(404, '附件不存在。');
      return { id, name: stored.name, mimeType: stored.mimeType, size: info.size, path: target };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(404, '附件不存在或已被移除。');
    }
  }
}
