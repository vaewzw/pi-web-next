import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Dialog({ title, children, onClose, wide = false, className = '' }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose); close.current = onClose;
  // A dialog opened by a touch long-press receives the click that the finger's
  // release synthesizes, at the same spot, which is usually the backdrop. Ignore
  // backdrop clicks briefly so that release does not dismiss it immediately.
  const openedAt = useRef(0);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    openedAt.current = performance.now();
    ref.current?.showModal();
    return () => { ref.current?.close(); previous?.focus(); };
  }, []);
  return <dialog ref={ref} className={`dialog ${wide ? 'dialog-wide' : ''} ${className}`} onCancel={e => { e.preventDefault(); close.current(); }} onClick={e => { if (e.target === e.currentTarget && performance.now() - openedAt.current > 500) close.current(); }}>
    <div className="dialog-heading"><h2>{title}</h2><button className="icon-button" aria-label="关闭弹窗" onClick={onClose}><X size={19} /></button></div>
    <div className="dialog-content">{children}</div>
  </dialog>;
}
