import { Download, FileText, LoaderCircle, RotateCcw, X } from 'lucide-react';
import { formatFileSize, splitAttachedFiles } from '../../shared/attachments';
import { apiUrl } from '../client';
import type { DraftAttachment } from '../use-attachments';
import './attachments.css';

export function AttachmentDrafts({ items, disabled, onRemove, onRetry }: {
  items: DraftAttachment[]; disabled: boolean; onRemove(id: string): void; onRetry(id: string): void;
}) {
  if (!items.length) return null;
  return <div className="attachments attachment-list" aria-label="待发送附件">
    {items.map(item => <div className={`attachment-item attachment-${item.status}`} key={item.id}>
      {item.image && item.data ? <img className="attachment-thumbnail" src={`data:${item.mimeType};base64,${item.data}`} alt={item.name} /> : <FileText size={22} aria-hidden="true" />}
      <div className="attachment-details">
        <span className="attachment-name" title={item.name}>{item.name}</span>
        <span className="attachment-meta" role="status">{formatFileSize(item.size)} · {item.status === 'uploading' ? <><LoaderCircle className="spinning" size={12} />{item.image ? '读取中…' : '上传中…'}</> : item.status === 'error' ? '上传失败' : item.image ? '待发送' : '已上传'}</span>
        {item.error && <span className="attachment-error">{item.error}</span>}
      </div>
      {item.status === 'error' && <button type="button" className="attachment-action" aria-label={`重试上传 ${item.name}`} title="重试上传" disabled={disabled} onClick={() => onRetry(item.id)}><RotateCcw size={15} /></button>}
      <button type="button" className="attachment-action" aria-label={`移除 ${item.name}`} title="移除附件" disabled={disabled} onClick={() => onRemove(item.id)}><X size={16} /></button>
    </div>)}
  </div>;
}

export function UserText({ text }: { text: string }) {
  const parsed = splitAttachedFiles(text);
  return <>
    {parsed.text && <div className="user-text">{parsed.text}</div>}
    {parsed.files.length > 0 && <div className="message-attachments" aria-label="已发送附件">
      {parsed.files.map(file => <a className="message-file" key={file.id} href={apiUrl(`/api/uploads/${file.id}`).href} download={file.name} aria-label={`下载 ${file.name}`}>
        <FileText size={22} aria-hidden="true" /><span className="attachment-details"><span className="attachment-name" title={file.name}>{file.name}</span><span className="attachment-meta">{formatFileSize(file.size)} · 下载文件</span></span><Download size={16} aria-hidden="true" />
      </a>)}
    </div>}
  </>;
}
