import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Brain, Check, ChevronDown } from 'lucide-react';

const descriptions: Record<string, [string, string]> = {
  off: ['关闭', '直接回答，不启用额外推理'],
  minimal: ['极低', '少量推理，快速处理简单问题'],
  low: ['低', '轻量推理，适合日常问答'],
  medium: ['中', '兼顾响应速度与推理深度'],
  high: ['高', '深入分析，适合编程与复杂任务'],
  xhigh: ['极高', '更充分地推敲，响应可能更慢'],
};

export function ThinkingPicker({ value, levels, disabled, onChange }: {
  value: string;
  levels: string[];
  disabled: boolean;
  onChange: (level: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const unavailable = disabled || !levels.length || pending;

  useEffect(() => { if (unavailable) setOpen(false); }, [unavailable]);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (!trigger.current || !menu.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const width = menu.current.getBoundingClientRect().width;
      menu.current.style.left = `${Math.max(16, Math.min(anchor.right - width, window.innerWidth - width - 16))}px`;
      menu.current.style.bottom = `${window.innerHeight - anchor.top + 10}px`;
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const selected = menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    (selected || menu.current?.querySelector<HTMLButtonElement>('button'))?.focus();
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  const close = () => { setOpen(false); trigger.current?.focus(); };
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === 'Tab') { close(); return; }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const options = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button') || []);
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
  };
  const choose = async (level: string) => {
    close();
    if (level === value) return;
    setPending(true);
    try { await onChange(level); } finally { setPending(false); }
  };

  return <div className="thinking-picker" ref={root}>
    <button id="thinking-level" ref={trigger} className="thinking-trigger" aria-label="思考强度"
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? 'thinking-menu' : undefined}
      title={unavailable ? '当前无法调整推理强度' : `推理强度：${value || '未设置'}`}
      disabled={unavailable} onClick={() => setOpen(previous => !previous)}
      onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); } }}>
      <Brain size={14} /><span className="thinking-trigger-label">推理</span>
      <span className="thinking-trigger-value">{value || '—'}</span><ChevronDown size={12} />
    </button>
    {open && <div id="thinking-menu" className="thinking-menu" ref={menu} role="menu" aria-label="推理强度" onKeyDown={navigate}>
      <div className="thinking-menu-heading"><Brain size={15} /><strong>推理强度</strong></div>
      <p className="thinking-menu-hint">选择适合当前任务的思考深度</p>
      {levels.map(level => <button type="button" key={level} role="menuitemradio" aria-checked={level === value}
        tabIndex={-1} className="thinking-option" onClick={() => void choose(level)}>
        <span className="thinking-option-copy"><span className="thinking-option-title">{descriptions[level]?.[0] || level}<code>{level}</code></span>
          <span className="thinking-option-description">{descriptions[level]?.[1] || `使用 ${level} 推理强度`}</span></span>
        {level === value && <Check size={16} aria-hidden="true" />}
      </button>)}
    </div>}
  </div>;
}
