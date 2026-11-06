import { memo, useMemo, useState } from 'react';
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, Folder, History, LoaderCircle, MessageSquare, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import type { SessionSummary } from '../../shared/web-protocol';
import { staleSessions } from '../../shared/session-cleanup';
import { api } from '../client';
import { Dialog } from './Dialog';

type DeleteTarget = { kind: 'session'; session: SessionSummary } | { kind: 'project'; cwd: string; sessions: SessionSummary[] };
export const SidebarProjects = memo(function SidebarProjects({ sessions, selectedId, loading, query, onOpen, onNew, onDeleted }: {
  sessions: SessionSummary[]; selectedId?: string; loading: boolean; query: string;
  onOpen: (session: SessionSummary) => void; onNew: (cwd: string) => void;
  onDeleted: (ids: string[]) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<DeleteTarget | null>(null);
  const [working, setWorking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState('');
  const [cleanup, setCleanup] = useState(false);
  // Candidates come from the whole list, not the filtered tree, so a collapsed
  // project or an active search never changes what cleanup would sweep.
  const stale = staleSessions(sessions, { openId: selectedId });
  const grouped = useMemo(() => {
    const result = new Map<string, SessionSummary[]>();
    for (const session of sessions) {
      const group = result.get(session.cwd);
      if (group) group.push(session);
      else result.set(session.cwd, [session]);
    }
    return result;
  }, [sessions]);
  const groups = Array.from(grouped.keys());
  const allCollapsed = groups.length > 0 && groups.every(cwd => collapsed.has(cwd));
  const removeStale = async () => {
    const ids = stale.map(item => item.runtimeId || item.id);
    if (!ids.length) return;
    setWorking(true); setError('');
    try {
      const response = await api<{ deletedIds: string[] }>('/api/sessions/delete', { method: 'POST', body: JSON.stringify({ ids }) });
      onDeleted(response.deletedIds); setCleanup(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setWorking(false); }
  };
  const prepareProject = async (cwd: string) => {
    setTarget({ kind: 'project', cwd, sessions: [] }); setPreparing(true); setError('');
    try {
      const response = await api<{ sessions: SessionSummary[] }>('/api/sessions');
      setTarget({ kind: 'project', cwd, sessions: response.sessions.filter(item => item.cwd === cwd) });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setPreparing(false); }
  };
  const remove = async () => {
    if (!target) return;
    setWorking(true); setError('');
    try {
      const path = target.kind === 'session' ? `/api/sessions/${encodeURIComponent(target.session.id)}` : `/api/projects?cwd=${encodeURIComponent(target.cwd)}`;
      const response = await api<{ deletedIds: string[] }>(path, { method: 'DELETE' });
      onDeleted(response.deletedIds); setTarget(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setWorking(false); }
  };
  return <>
    <div className="sidebar-section-label">
      <span>{query ? '搜索结果' : '项目'}<span className="sidebar-project-count">{groups.length}</span></span>
      <span className="sidebar-label-actions">
        {stale.length > 0 && <button className="sidebar-cleanup" aria-label={`永久删除 ${stale.length} 个空会话`} title={`永久删除 ${stale.length} 个只有一句话或没有内容的会话`} onClick={() => { setCleanup(true); setError(''); }}><Sparkles size={14} /><span>{stale.length}</span></button>}
        {query ? <span className="sidebar-result-count">{sessions.length} 个会话</span> : <button className="sidebar-collapse" disabled={!groups.length} aria-label={allCollapsed ? '展开所有项目' : '折叠所有项目'} title={allCollapsed ? '展开所有项目' : '折叠所有项目'} onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(groups))}>{allCollapsed ? <ChevronsUpDown size={15} /> : <ChevronsDownUp size={15} />}</button>}
      </span>
    </div>
    <div className="session-list">
      {loading && !sessions.length ? <div className="sidebar-loading" role="status"><LoaderCircle className="spinning" size={16} />读取会话</div> : !sessions.length ? <div className="sidebar-empty" role="status">{query ? <Search size={23} /> : <History size={23} />}<p>{query ? '没有匹配的会话' : '从一个新会话开始'}</p><span>{query ? '试试项目名或其他关键词。' : '会话按项目目录分组，保存在这里。'}</span></div> : groups.map((cwd, index) => {
        const items = grouped.get(cwd)!;
        const running = items.filter(item => item.busy).length;
        const expanded = !!query || !collapsed.has(cwd);
        const name = cwd.replace(/\/$/, '').split('/').pop() || cwd;
        return <section key={cwd} className="project-group" aria-label={`项目 ${cwd}`}>
          <div className="project-heading">
            <button className="project-toggle" disabled={!!query} aria-expanded={expanded} aria-controls={`project-conversations-${index}`} onClick={() => setCollapsed(previous => { const next = new Set(previous); if (next.has(cwd)) next.delete(cwd); else next.add(cwd); return next; })} title={cwd}>
              <ChevronDown size={12} className={expanded ? '' : 'collapsed'} /><Folder size={16} /><span>{name}</span><small aria-label={`${items.length} 个会话`}>{items.length}</small>
            </button>
            <button className="project-action" aria-label={`在 ${name} 中新建会话`} title="新建会话" onClick={() => onNew(cwd)}><Plus size={15} /></button>
            <button className="project-action delete-action" aria-label={`删除项目 ${cwd}`} title="删除项目会话" onClick={() => void prepareProject(cwd)}><Trash2 size={14} /></button>
          </div>
          <div className="project-details"><p className="project-path" title={cwd}>{cwd}</p>{running > 0 && <span className="project-running" title={`${running} 个会话运行中`}><span className="busy-dot" aria-hidden="true" />{running} 运行中</span>}</div>
          {expanded && <div className="project-conversations" id={`project-conversations-${index}`}>
            {items.map(item => { const selected = item.id === selectedId || item.runtimeId === selectedId; return <div key={item.runtimeId || item.id} className={`conversation-row ${selected ? 'selected' : ''} ${item.busy ? 'busy' : ''}`}>
              <button className={`session-item ${selected ? 'selected' : ''}`} aria-current={selected ? 'page' : undefined} onClick={() => onOpen(item)} title={`${item.name || '新会话'}${item.busy ? '（运行中）' : ''}`}><span className="session-item-title">{item.busy ? <LoaderCircle size={14} className="spinning session-busy-icon" aria-hidden="true" /> : <MessageSquare size={14} aria-hidden="true" />}<span>{item.name || '新会话'}</span></span><span className="session-item-meta">{item.busy ? <span className="session-running">运行中 · {item.messageCount} 条</span> : <span>{item.messageCount} 条消息</span>}<time dateTime={item.createdAt} title="创建日期">{item.createdAt ? new Date(item.createdAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '—'}</time></span></button>
              <button className="conversation-delete delete-action" aria-label={`删除会话 ${item.name || '新会话'}`} title="删除会话" onClick={() => { setTarget({ kind: 'session', session: item }); setError(''); }}><Trash2 size={14} /></button>
            </div>; })}
          </div>}
        </section>;
      })}
    </div>
    {target && <Dialog title={target.kind === 'project' ? '删除项目会话' : '删除会话'} onClose={() => { if (!working && !preparing) setTarget(null); }}>
      {target.kind === 'project' ? <><p className="delete-description">将永久删除以下项目的全部会话记录：</p><p className="delete-target">{target.cwd}</p><p className="delete-description">{preparing ? '正在核对会话数量…' : `共 ${target.sessions.length} 个会话，包括搜索结果中未显示的会话。`}项目目录和源文件不会删除。</p></> : <><p className="delete-description">将永久删除此会话及其网页预览：</p><p className="delete-target">{target.session.name || '新会话'}</p><p className="delete-description">其他会话和项目文件不受影响。</p></>}
      <p className="delete-hint">删除后无法恢复，工作台和 Pi 会话列表中都将不再出现。正在运行的会话需先停止。</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button className="secondary" disabled={working || preparing} onClick={() => setTarget(null)}>取消</button><button className="danger-button" disabled={working || preparing || (target.kind === 'project' && !target.sessions.length)} onClick={() => void remove()}>{working ? <LoaderCircle className="spinning" size={15} /> : <Trash2 size={15} />}{working ? '正在删除…' : target.kind === 'project' ? `删除 ${target.sessions.length} 个会话` : '确认删除'}</button></div>
    </Dialog>}
    {cleanup && <Dialog title="清理空会话" onClose={() => { if (!working) setCleanup(false); }}>
      <p className="delete-description">以下 {stale.length} 个会话没有内容，或只有一句话没有回复：</p>
      <ul className="cleanup-list">{stale.slice(0, 12).map(item => <li key={item.runtimeId || item.id}><span className="cleanup-name">{item.name || '新会话'}</span><span className="cleanup-meta">{item.messageCount} 条 · {item.cwd.replace(/\/$/, '').split('/').pop()}</span></li>)}</ul>
      {stale.length > 12 && <p className="delete-description">还有 {stale.length - 12} 个未列出。</p>}
      <p className="delete-hint">将永久删除这些会话及其网页预览，无法撤销。当前打开的会话和正在运行的会话都不在清理范围内。</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="secondary" disabled={working} onClick={() => setCleanup(false)}>取消</button>
        <button className="danger-button" disabled={working || !stale.length} onClick={() => void removeStale()}>{working ? <LoaderCircle className="spinning" size={15} /> : <Trash2 size={15} />}永久删除 {stale.length} 个</button>
      </div>
    </Dialog>}
  </>;
});
