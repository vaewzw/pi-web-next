import { useEffect, useReducer, useRef } from 'react';
import { api } from './client';
import { createAttachmentId } from './browser-compat';
import { MAX_ATTACHMENTS, MAX_FILE_BYTES, type UploadedFile } from '../shared/attachments';

export interface DraftAttachment {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
  image: boolean;
  status: 'uploading' | 'ready' | 'error';
  data?: string;
  uploaded?: UploadedFile;
  error?: string;
}

function imageType(file: File): string | undefined {
  if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return file.type;
  if (file.type && file.type !== 'application/octet-stream') return undefined;
  const extension = file.name.split('.').pop()?.toLowerCase();
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' } as Record<string, string>)[extension || ''];
}

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const timer = setTimeout(() => { reader.abort(); reject(new Error('读取图片超时，请重试。')); }, 30_000);
    reader.onerror = () => { clearTimeout(timer); reject(new Error('无法读取图片，请重试。')); };
    reader.onabort = () => { clearTimeout(timer); reject(new Error('图片读取已中断，请重试。')); };
    reader.onload = () => { clearTimeout(timer); resolve(String(reader.result).split(',')[1]); };
    reader.readAsDataURL(file);
  });
}

/** Pending operations keep their original session and update only their own item. */
export function useAttachments(sessionId: string | undefined) {
  const drafts = useRef(new Map<string, DraftAttachment[]>());
  const requests = useRef(new Map<string, AbortController>());
  const [, render] = useReducer(value => value + 1, 0);
  useEffect(() => () => { for (const request of requests.current.values()) request.abort(); }, []);
  const items = sessionId ? drafts.current.get(sessionId) ?? [] : [];
  const update = (session: string, change: (previous: DraftAttachment[]) => DraftAttachment[]) => {
    const next = change(drafts.current.get(session) ?? []);
    if (next.length) drafts.current.set(session, next); else drafts.current.delete(session);
    render();
  };
  const load = async (session: string, item: DraftAttachment) => {
    const controller = new AbortController();
    requests.current.set(item.id, controller);
    update(session, previous => previous.map(value => value.id === item.id ? { ...value, status: 'uploading', error: undefined } : value));
    try {
      const result = item.image ? { data: await readImage(item.file) } : {
        uploaded: await api<UploadedFile>(`/api/sessions/${encodeURIComponent(session)}/uploads?name=${encodeURIComponent(item.name)}`, {
          method: 'POST', body: item.file, headers: { 'Content-Type': item.mimeType }, signal: controller.signal, timeoutMs: 120_000,
        }),
      };
      update(session, previous => previous.map(value => value.id === item.id ? { ...value, ...result, status: 'ready' } : value));
    } catch (error) {
      if (!controller.signal.aborted) update(session, previous => previous.map(value => value.id === item.id
        ? { ...value, status: 'error', error: error instanceof Error ? error.message : '上传失败，请重试。' } : value));
    } finally { requests.current.delete(item.id); }
  };
  return {
    items,
    blocked: items.some(item => item.status !== 'ready'),
    add(files: File[]): string | undefined {
      if (!sessionId || !files.length) return;
      const previous = drafts.current.get(sessionId) ?? [];
      if (previous.length + files.length > MAX_ATTACHMENTS) return '每条消息最多添加 8 个附件。';
      const next: DraftAttachment[] = files.map(file => ({ id: createAttachmentId(), file, name: file.name, size: file.size,
        mimeType: imageType(file) ?? (file.type || 'application/octet-stream'), image: Boolean(imageType(file)), status: 'uploading' }));
      if (next.some(item => item.size > (item.image ? 8 * 1024 * 1024 : MAX_FILE_BYTES))) return '单个文件不能超过 20 MB，单张图片不能超过 8 MB。';
      const images = [...previous, ...next].filter(item => item.image);
      if (images.length > 4) return '每条消息最多附加 4 张图片。';
      if (images.reduce((sum, item) => sum + item.size, 0) > 16 * 1024 * 1024) return '一条消息的图片总大小不能超过 16 MB。';
      update(sessionId, current => [...current, ...next]);
      for (const item of next) void load(sessionId, item);
    },
    retry(id: string) {
      const item = items.find(value => value.id === id);
      if (sessionId && item?.status === 'error') void load(sessionId, item);
    },
    remove(id: string) {
      requests.current.get(id)?.abort();
      if (sessionId) update(sessionId, previous => previous.filter(item => item.id !== id));
    },
    clear(ids: string[]) {
      const removed = new Set(ids);
      if (sessionId) update(sessionId, previous => previous.filter(item => !removed.has(item.id)));
    },
    forget(ids: string[]) {
      for (const id of ids) {
        for (const item of drafts.current.get(id) ?? []) requests.current.get(item.id)?.abort();
        drafts.current.delete(id);
      }
      render();
    },
  };
}
