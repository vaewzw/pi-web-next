import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MessageSquareText, Search, Settings } from 'lucide-react';
import { usePromptShortcuts } from '../prompt-preferences';
import './PromptShortcuts.css';

export function PromptPicker({ onInsert, onManage }: { onInsert: (content: string) => void; onManage: () => void }) {
  const { prompts } = usePromptShortcuts();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const filtered = prompts.filter(prompt => `${prompt.title}\n${prompt.content}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (!trigger.current || !popup.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const width = popup.current.getBoundingClientRect().width;
      popup.current.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12))}px`;
      popup.current.style.bottom = `${window.innerHeight - anchor.top + 8}px`;
      popup.current.style.maxHeight = `${Math.max(80, Math.min(440, anchor.top - 20))}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    return () => { window.removeEventListener('resize', position); window.visualViewport?.removeEventListener('resize', position); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    search.current?.focus({ preventScroll: true });
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('focusin', outside); };
  }, [open]);
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  const choose = (content: string) => { setOpen(false); onInsert(content); };
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    const inSearch = event.target === search.current;
    if (inSearch && event.key === 'Enter') { event.preventDefault(); if (filtered[0]) choose(filtered[0].content); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (inSearch && ['Home', 'End'].includes(event.key))) return;
    event.preventDefault();
    const buttons = [...(popup.current?.querySelectorAll<HTMLButtonElement>('button') || [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : inSearch ? event.key === 'ArrowDown' ? 0 : buttons.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  return <div className="prompt-shortcuts" ref={root}>
    <button type="button" className="icon-button prompt-shortcut-trigger" ref={trigger} title="常用提示词" aria-label="常用提示词" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? 'prompt-shortcut-popup' : undefined}
      onClick={() => { setQuery(''); setOpen(previous => !previous); }} onKeyDown={event => { if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); setQuery(''); setOpen(true); } }}>
      <MessageSquareText size={17} aria-hidden="true" />
    </button>
    {open && <div id="prompt-shortcut-popup" className="prompt-shortcut-popup" role="dialog" aria-label="选择常用提示词" ref={popup} onKeyDown={navigate}>
      <label className="search-field"><Search size={15} /><input ref={search} aria-label="搜索常用提示词" placeholder="搜索名称或内容" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <p className="prompt-shortcut-hint">填入后再发送；已有草稿时追加。</p>
      <div className="prompt-shortcut-options">{filtered.map(prompt => <button type="button" className="prompt-shortcut-option" key={prompt.id} aria-label={`填入 ${prompt.title}`} onClick={() => choose(prompt.content)}><strong>{prompt.title}</strong><span>{prompt.content}</span></button>)}</div>
      {!filtered.length && <p className="prompt-shortcut-empty">{prompts.length ? '没有匹配的提示词，请换个关键词。' : '还没有常用提示词，可在设置中添加。'}</p>}
      <button type="button" className="prompt-shortcut-manage" onClick={() => { close(); onManage(); }}><Settings size={14} />管理常用提示词</button>
    </div>}
  </div>;
}
