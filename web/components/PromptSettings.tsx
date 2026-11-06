import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { createAttachmentId } from '../browser-compat';
import { setPromptShortcuts, usePromptShortcuts } from '../prompt-preferences';
import { MAX_PROMPTS, MAX_PROMPT_TITLE, MAX_PROMPT_CONTENT, movePromptShortcut, validatePromptShortcuts, type PromptShortcut } from '../prompt-shortcuts';
import './PromptShortcuts.css';

type Editor = { id: string; title: string; content: string; original: PromptShortcut | null };
export function PromptSettings({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const { prompts, persistent } = usePromptShortcuts();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [error, setError] = useState('');
  const titleInput = useRef<HTMLInputElement>(null);
  const dirty = editor !== null && (editor.original
    ? editor.title !== editor.original.title || editor.content !== editor.original.content
    : Boolean(editor.title || editor.content));
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { if (editor) titleInput.current?.focus(); }, [editor?.id]);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);
  const mayDiscard = () => !dirty || window.confirm('提示词有未保存的修改，确定放弃？');
  const edit = (prompt?: PromptShortcut) => {
    if (!mayDiscard()) return;
    setError('');
    setEditor(prompt ? { ...prompt, original: { ...prompt } } : { id: createAttachmentId(), title: '', content: '', original: null });
  };
  const persist = (next: readonly PromptShortcut[]) => {
    try { setPromptShortcuts(next); setError(''); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return false; }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    const prompt = { id: editor.id, title: editor.title.trim(), content: editor.content };
    const invalid = validatePromptShortcuts([prompt]);
    if (invalid) { setError(invalid); return; }
    if (editor.original) {
      const latest = prompts.find(item => item.id === editor.id);
      if (!latest || latest.title !== editor.original.title || latest.content !== editor.original.content) {
        setError('这条提示词已在其他标签页修改或删除。请复制当前内容，取消编辑后重新打开，避免覆盖其他修改。'); return;
      }
    }
    const next = editor.original ? prompts.map(item => item.id === editor.id ? prompt : item) : [...prompts, prompt];
    if (persist(next)) setEditor(null);
  };
  const remove = (prompt: PromptShortcut) => {
    if (!window.confirm(`确定删除提示词“${prompt.title}”${editor?.id === prompt.id && dirty ? '并放弃其未保存修改' : ''}？`)) return;
    if (persist(prompts.filter(item => item.id !== prompt.id)) && editor?.id === prompt.id) setEditor(null);
  };
  return <section className="prompt-settings" aria-labelledby="prompt-settings-title">
    <div className="prompt-settings-heading"><h3 id="prompt-settings-title">常用提示词</h3><button type="button" className="secondary" disabled={prompts.length >= MAX_PROMPTS} onClick={() => edit()}><Plus size={15} />新增提示词</button></div>
    <p className="prompt-settings-hint">在输入框下方快捷选择，填入后再发送。保存在当前浏览器，所有会话共用，不跨设备同步。</p>
    {!persistent && <p className="inline-error" role="status">浏览器未允许保存；更改仅在当前页面有效，刷新后可能丢失。</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {prompts.length ? <ul className="prompt-settings-list" aria-label="已保存的常用提示词">{prompts.map((prompt, index) => <li key={prompt.id} className={`prompt-settings-item${editor?.id === prompt.id ? ' editing' : ''}`}>
      <div className="prompt-settings-copy"><strong>{prompt.title}</strong><p>{prompt.content}</p></div>
      <div className="prompt-settings-actions">
        <button type="button" className="icon-button" aria-label={`上移 ${prompt.title}`} title="上移" disabled={index === 0} onClick={() => persist(movePromptShortcut(prompts, prompt.id, -1))}><ArrowUp size={15} /></button>
        <button type="button" className="icon-button" aria-label={`下移 ${prompt.title}`} title="下移" disabled={index === prompts.length - 1} onClick={() => persist(movePromptShortcut(prompts, prompt.id, 1))}><ArrowDown size={15} /></button>
        <button type="button" className="icon-button" aria-label={`编辑 ${prompt.title}`} title="编辑" onClick={() => edit(prompt)}><Pencil size={15} /></button>
        <button type="button" className="icon-button prompt-delete" aria-label={`删除 ${prompt.title}`} title="删除" onClick={() => remove(prompt)}><Trash2 size={15} /></button>
      </div>
    </li>)}</ul> : <p className="prompt-settings-empty">还没有常用提示词。添加一条经常使用的指令，就能在输入框下方快捷填入。</p>}
    {prompts.length >= MAX_PROMPTS && <p className="prompt-settings-hint">已达到 {MAX_PROMPTS} 条上限，请编辑或删除已有提示词。</p>}
    {editor && <form className="prompt-editor" onSubmit={save}>
      <h4>{editor.original ? '编辑提示词' : '新增提示词'}</h4>
      <label className="form-field"><span>提示词名称</span><input ref={titleInput} aria-label="提示词名称" maxLength={MAX_PROMPT_TITLE} value={editor.title} onChange={event => { setEditor({ ...editor, title: event.target.value }); setError(''); }} placeholder="例如：检查代码" /></label>
      <label className="form-field"><span>提示词内容</span><textarea aria-label="提示词内容" rows={6} maxLength={MAX_PROMPT_CONTENT} value={editor.content} onChange={event => { setEditor({ ...editor, content: event.target.value }); setError(''); }} placeholder="输入要快捷填入的完整指令，支持多行。" /><small>最多 {MAX_PROMPT_CONTENT.toLocaleString()} 个字符，保留换行与格式。</small></label>
      <div className="dialog-actions"><button type="button" className="secondary" onClick={() => { if (mayDiscard()) { setEditor(null); setError(''); } }}>取消编辑</button><button type="submit" className="primary" disabled={!dirty}>保存提示词</button></div>
    </form>}
  </section>;
}
