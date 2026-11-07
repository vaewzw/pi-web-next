export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
export const UPLOAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface UploadedFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  path: string;
}

// Keep references in native message text so history, forks and restarts retain
// both the model-readable filesystem paths and the browser's download links.
const START = '\n\n[pi-web-attachments v1]\n';
const END = '\n[/pi-web-attachments]';
export function attachFiles(message: string, files: UploadedFile[]): string {
  if (!files.length) return message;
  return message + START + JSON.stringify({ files }) + '\nThese files were uploaded by the user. Use their paths to read or inspect them as needed.' + END;
}

export function splitAttachedFiles(message: string): { text: string; files: UploadedFile[] } {
  const start = message.lastIndexOf(START);
  if (start < 0 || !message.endsWith(END)) return { text: message, files: [] };
  try {
    const line = message.slice(start + START.length).split('\n', 1)[0];
    const { files } = JSON.parse(line);
    if (!Array.isArray(files) || !files.length || files.length > MAX_ATTACHMENTS || !files.every(file =>
      file && typeof file.id === 'string' && UPLOAD_ID.test(file.id) && typeof file.name === 'string' &&
      typeof file.path === 'string' && typeof file.mimeType === 'string' && Number.isSafeInteger(file.size) && file.size >= 0
    )) return { text: message, files: [] };
    return { text: message.slice(0, start), files };
  } catch { return { text: message, files: [] }; }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
