import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { copyToClipboard } from '../browser-compat';
import { messageUrl } from '../message-url';
import { Dialog } from './Dialog';

function linkTarget(target: EventTarget | null, container: HTMLElement) {
  if (!(target instanceof Element)) return null;
  const message = target.closest<HTMLElement>('.message');
  if (!message || !container.contains(message)) return null;
  if (target.closest('button, input, textarea, select, summary, pre, code, .thinking, .tool-record, .raw-details, .message-actions')) return null;
  const anchor = target.closest('a[href]');
  const url = anchor ? messageUrl(anchor.getAttribute('href') ?? '') : messageUrl(message.dataset.messageUrl ?? '');
  return url ? { url, message } : null;
}

/** One gesture handler per conversation; scrolling and extra fingers cancel
 * the hold without preventing normal taps, selection or browser panning. */
export function useMessageLinkMenu(sessionId: string) {
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const pending = useRef<{ pointerId: number; x: number; y: number; timer: number } | null>(null);
  const suppressed = useRef<{ message: HTMLElement; until: number } | null>(null);
  const cancel = () => { if (pending.current) window.clearTimeout(pending.current.timer); pending.current = null; };
  const open = (target: { url: string; message: HTMLElement }) => {
    cancel();
    suppressed.current = { message: target.message, until: performance.now() + 1000 };
    setCopied(false); setManual(false); setUrl(target.url);
  };
  useEffect(() => { setUrl(null); return cancel; }, [sessionId]);
  useEffect(() => { if (!url) suppressed.current = null; }, [url]);
  useEffect(() => {
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, []);

  return {
    cancel,
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      cancel();
      if (event.pointerType === 'mouse' || !event.isPrimary) return;
      const target = linkTarget(event.target, event.currentTarget);
      if (!target) return;
      pending.current = {
        pointerId: event.pointerId, x: event.clientX, y: event.clientY,
        timer: window.setTimeout(() => open(target), 500),
      };
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const hold = pending.current;
      if (hold && (hold.pointerId !== event.pointerId || Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 10)) cancel();
    },
    onContextMenu(event: MouseEvent<HTMLDivElement>) {
      const target = linkTarget(event.target, event.currentTarget);
      if (!target) return;
      event.preventDefault(); open(target);
    },
    onClickCapture(event: MouseEvent<HTMLDivElement>) {
      const hold = suppressed.current;
      if (hold && performance.now() < hold.until && event.target instanceof Node && hold.message.contains(event.target)) {
        event.preventDefault(); event.stopPropagation(); suppressed.current = null;
      }
    },
    // Suppression only targets the release click of the hold; once the menu
    // is gone, the next tap on a link must navigate normally.
    dialog: url && <Dialog title="链接操作" className="message-link-dialog" onClose={() => { suppressed.current = null; setUrl(null); }}>
      <p className="message-link-address">{url}</p>
      <div className="message-link-options">
        <a href={url} target="_blank" rel="noopener noreferrer" onClick={() => setUrl(null)}><ExternalLink size={18} /><span>跳转</span></a>
        <button onClick={async () => { const success = await copyToClipboard(url); setCopied(success); setManual(!success); }}>{copied ? <Check size={18} /> : <Copy size={18} />}<span>{copied ? '已复制' : '复制链接'}</span></button>
        <button className="message-link-cancel" onClick={() => setUrl(null)}>取消</button>
      </div>
      {manual && <div className="message-link-manual"><p role="status">请选中下方地址后复制。</p><input aria-label="手动复制链接" value={url} readOnly onFocus={event => event.currentTarget.select()} /></div>}
    </Dialog>,
  };
}
