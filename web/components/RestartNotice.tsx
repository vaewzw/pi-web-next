import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, LoaderCircle, RotateCw, X } from 'lucide-react';
import { api } from '../client';

type RestartStatus = { supported: boolean; state: 'idle' | 'pending' | 'restarting' | 'failed'; busySessions: number; error?: string };

/** Global service state survives conversation switches. Session sockets reconnect independently. */
export function RestartNotice() {
  const [status, setStatus] = useState<RestartStatus | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [restored, setRestored] = useState(false);
  const waiting = useRef(false);
  const generation = useRef(0);
  const alive = useRef(true);

  function accept(next: RestartStatus) {
    if (next.state === 'pending' || next.state === 'restarting') {
      waiting.current = true; setRestored(false);
    } else if (next.state === 'idle' && waiting.current) {
      waiting.current = false; setRestored(true);
    } else if (next.state === 'failed') waiting.current = false;
    setStatus(next); setOffline(false);
  }

  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const poll = async () => {
      const current = generation.current;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 5000);
      try {
        const next = await api<RestartStatus>('/api/restart', { signal: controller.signal });
        if (!disposed && current === generation.current) accept(next);
      } catch {
        // A failed request is not evidence that the service restarted successfully.
        if (!disposed && current === generation.current && waiting.current) setOffline(true);
      } finally {
        clearTimeout(timeout);
        if (!disposed) timer = setTimeout(() => void poll(), waiting.current ? 2000 : 10000);
      }
    };
    void poll();
    return () => { disposed = true; alive.current = false; controller?.abort(); clearTimeout(timer); };
  }, [status?.state]);

  async function request() {
    if (requesting) return;
    ++generation.current; setRequesting(true); setError(''); setRestored(false);
    try {
      const next = await api<RestartStatus>('/api/restart', { method: 'POST', json: {} });
      if (alive.current) { ++generation.current; accept(next); }
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally { if (alive.current) setRequesting(false); }
  }

  if (!status?.supported) return null;
  const active = status.state === 'pending' || status.state === 'restarting';
  const failure = error || (status.state === 'failed' ? status.error || '服务重启失败，请重试。' : '');
  return <div className={`restart-notice${active ? ' restart-active' : ''}${failure ? ' restart-failed' : ''}`}>
    <div role={failure ? 'alert' : 'status'} className="restart-message">
      {failure ? <><AlertCircle size={15} /><span>{failure}</span></> : active ? <><LoaderCircle size={15} className="spinning" /><span>{offline ? '服务连接暂时断开，正在等待恢复…' : status.state === 'restarting' ? '正在重启服务，页面将自动重连…' : `更新待重启${status.busySessions > 0 ? ` · ${status.busySessions} 个会话运行中` : ''}。等待所有任务完成并保存记录后重启。`}</span></> : restored ? <><Check size={15} /><span>服务已恢复连接</span><button aria-label="关闭重启通知" onClick={() => setRestored(false)}><X size={14} /></button></> : null}
    </div>
    {!active && <button className="restart-request" disabled={requesting} onClick={() => void request()} title="等待所有会话任务完成、记录保存后重启服务"><RotateCw size={13} className={requesting ? 'spinning' : ''} />{requesting ? '正在提交…' : '请求重启'}</button>}
  </div>;
}
