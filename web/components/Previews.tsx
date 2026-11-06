import { useEffect, useState } from 'react';
import { Globe, LoaderCircle, RefreshCw } from 'lucide-react';
import { api } from '../client';
import { Dialog } from './Dialog';

interface Preview { id: string; name: string; path: string; createdAt: string; url: string }

/** Mounted with the web AND native session identity; no preview state is shared. */
export function Previews({ sessionId, sessionName, busy }: { sessionId: string; sessionName: string; busy: boolean }) {
  const [previews, setPreviews] = useState<Preview[]>([]);
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [frameVersion, setFrameVersion] = useState(0);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api<{ previews: Preview[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/previews`, { signal: controller.signal });
        if (disposed) return;
        setPreviews(result.previews);
        setSelectedId(previous => result.previews.some(item => item.id === previous) ? previous : result.previews[0]?.id || '');
        setError('');
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!disposed) { setLoading(false); timer = setTimeout(() => void load(), busy ? 4000 : 15000); }
      }
    };
    void load();
    return () => { disposed = true; controller.abort(); clearTimeout(timer); };
  }, [sessionId, busy, refresh]);

  const selected = previews.find(item => item.id === selectedId);
  const url = selected ? new URL(selected.url.replace(/^\//, ''), new URL('./', document.baseURI)).href : '';
  return <>
    <button className="preview-button" aria-label="网页预览" title="预览当前会话生成的网页" onClick={() => { setOpen(true); setRefresh(value => value + 1); }}>
      <Globe size={16} /><span className="preview-label">网页预览</span>{previews.length > 0 && <span className="preview-count">{previews.length}</span>}
    </button>
    {open && <Dialog title="网页预览" className="preview-dialog" onClose={() => setOpen(false)}>
      <div className="preview-session">当前会话：{sessionName || '新会话'}</div>
      <div className="preview-toolbar">
        <label className="preview-picker"><span className="sr-only">选择网页</span><select aria-label="选择网页" value={selectedId} disabled={!previews.length} onChange={event => { setSelectedId(event.target.value); setFrameVersion(0); }}>
          {!previews.length && <option value="">暂无网页</option>}
          {previews.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.createdAt).toLocaleString('zh-CN')}</option>)}
        </select></label>
        <button className="secondary" aria-label="刷新网页列表" disabled={loading} onClick={() => { setLoading(true); setRefresh(value => value + 1); }}><RefreshCw size={14} className={loading ? 'spinning' : ''} />刷新列表</button>
        {selected && <button className="secondary" aria-label="重新加载预览" onClick={() => setFrameVersion(value => value + 1)}><RefreshCw size={14} />重新加载</button>}
      </div>
      {error && <p className="inline-error" role="alert">{error}</p>}
      {selected ? <>
        <div className="preview-file" title={selected.path}>{selected.path}</div>
        <iframe key={`${selected.id}:${frameVersion}`} className="preview-frame" title={`网页预览：${selected.name}`} src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" />
      </> : <div className="preview-empty" role="status">{loading ? <><LoaderCircle className="spinning" size={19} /><p>正在读取当前会话的网页…</p></> : <><Globe size={28} /><p>当前会话还没有生成网页</p><small>让 pi 将网页保存为 HTML 文件，生成后即可在这里预览。</small></>}</div>}
    </Dialog>}
  </>;
}
