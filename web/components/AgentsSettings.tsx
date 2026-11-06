import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { AlertCircle, Check, LoaderCircle, Play, Plus, Power, RotateCw, Save, Trash2 } from 'lucide-react';
import type { AgentsDocumentScope, AgentsProfile, AgentsProfileMutation, AgentsProfiles, SessionSummary } from '../../shared/web-protocol';
import { api, apiRead, ApiError } from '../client';
import './AgentsSettings.css';

export interface AgentsEditorStatus { dirty: boolean; saving: boolean }
interface ProfileDraft { id: string | null; name: string; content: string }
interface ReadPlan { selectedId?: string | null; draft?: ProfileDraft }
const IDLE: AgentsEditorStatus = { dirty: false, saving: false };
const MAX_BYTES = 256 * 1024;
const MAX_NAME_LENGTH = 80;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function newDraft(profiles: AgentsProfile[]): ProfileDraft {
  const names = new Set(profiles.map(profile => profile.name));
  let name = '自定义规则';
  for (let suffix = 2; names.has(name); suffix++) name = `自定义规则 ${suffix}`;
  return { id: null, name, content: '' };
}

function selectDraft(value: AgentsProfiles, preferredId?: string | null): ProfileDraft {
  if (preferredId === null) return newDraft(value.profiles);
  const profile = value.profiles.find(entry => entry.id === preferredId)
    ?? value.profiles.find(entry => entry.id === value.activeId) ?? value.profiles[0];
  return profile ? { ...profile } : newDraft(value.profiles);
}

export function AgentsSettings({ active, session, onStatusChange }: {
  active: boolean;
  session?: SessionSummary;
  onStatusChange: (status: AgentsEditorStatus) => void;
}) {
  const [scope, setScope] = useState<AgentsDocumentScope>('global');
  const [globalStatus, setGlobalStatus] = useState(IDLE);
  const [projectStatus, setProjectStatus] = useState(IDLE);
  const dirty = globalStatus.dirty || projectStatus.dirty;
  const saving = globalStatus.saving || projectStatus.saving;
  useEffect(() => { onStatusChange({ dirty, saving }); }, [dirty, saving, onStatusChange]);
  useEffect(() => {
    if (!dirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, saving]);

  const scopes: { value: AgentsDocumentScope; label: string; dirty: boolean }[] = [
    { value: 'global', label: '全局', dirty: globalStatus.dirty },
    { value: 'project', label: session ? '当前项目' : '默认项目', dirty: projectStatus.dirty },
  ];
  const scopeHint = scope === 'global' ? '所有项目都会加载'
    : session?.isolated ? '当前会话的旧工作副本，与全局约定叠加' : '此目录及子目录的会话加载，与全局约定叠加';
  return <section className="agents-settings" aria-label="AGENTS.md 配置">
    <div className="agents-scope-bar">
      <div className="agents-scope" role="group" aria-label="AGENTS.md 作用范围">
        {scopes.map(item => <button key={item.value} type="button" data-scope={item.value} aria-pressed={scope === item.value}
          disabled={saving} onClick={() => setScope(item.value)}>
          {item.label}{item.dirty && <span className="settings-unsaved">未保存</span>}
        </button>)}
      </div>
      <span className="agents-scope-hint muted">{scopeHint}</span>
    </div>
    {/* Keep both editors mounted so switching tabs or scopes preserves drafts. */}
    <AgentsProfilesEditor scope="global" sessionId={session?.id} active={active && scope === 'global'} onStatusChange={setGlobalStatus} />
    <AgentsProfilesEditor key={session?.id ?? 'default'} scope="project" sessionId={session?.id} active={active && scope === 'project'} onStatusChange={setProjectStatus} />
    <p className="agents-apply-hint muted">修改只对新会话生效；已有会话需通过“更多会话操作 → 关闭运行会话”后重新打开，刷新网页无效。</p>
  </section>;
}

function AgentsProfilesEditor({ scope, sessionId, active, onStatusChange }: {
  scope: AgentsDocumentScope;
  sessionId?: string;
  active: boolean;
  onStatusChange: (status: AgentsEditorStatus) => void;
}) {
  const [data, setData] = useState<AgentsProfiles | null>(null);
  const [draft, setDraft] = useState<ProfileDraft>(() => newDraft([]));
  const [baseline, setBaseline] = useState<ProfileDraft>(() => newDraft([]));
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const requested = useRef(false);
  const readPlan = useRef<ReadPlan>({});
  const savePending = useRef(false);
  const alive = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const dirty = data !== null && (draft.id !== baseline.id || draft.name !== baseline.name || draft.content !== baseline.content);
  const bytes = useMemo(() => new TextEncoder().encode(draft.content).byteLength, [draft.content]);
  const nameValid = draft.name.trim().length > 0 && draft.name.length <= MAX_NAME_LENGTH;
  const valid = nameValid && bytes <= MAX_BYTES;
  const selectedActive = draft.id !== null && draft.id === data?.activeId;
  const activeProfile = data?.profiles.find(profile => profile.id === data.activeId);
  const busy = loading || saving;
  const canSave = !!data && !busy && !conflict && valid && (draft.id === null || dirty);
  const endpoint = `/api/agents-profiles?scope=${scope}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`;

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { onStatusChange({ dirty, saving }); }, [dirty, saving, onStatusChange]);
  useEffect(() => {
    if (!active || requested.current) return;
    const controller = new AbortController();
    const plan = readPlan.current;
    setLoading(true); setError(''); setNotice('');
    void apiRead<AgentsProfiles>(endpoint, { signal: controller.signal, timeoutMs: 15_000 })
      .then(value => {
        if (controller.signal.aborted) return;
        requested.current = true;
        setData(value);
        if (plan.draft) {
          const kept = plan.draft;
          const savedProfile = value.profiles.find(profile => profile.id === kept.id);
          const removed = kept.id !== null && !savedProfile;
          setDraft({ ...kept, id: savedProfile?.id ?? null });
          setBaseline(savedProfile ? { ...savedProfile } : newDraft(value.profiles));
          setNotice(removed ? '原方案已被删除，草稿已保留为新方案，请保存。' : '已读取最新方案，当前草稿已保留；请确认内容后保存。');
        } else {
          const next = selectDraft(value, plan.selectedId);
          setDraft(next); setBaseline(next);
        }
        setConflict(false); setLoading(false);
      })
      .catch(failure => {
        if (controller.signal.aborted) return;
        requested.current = true;
        setError(`${errorText(failure)}${plan.draft ? ' 当前草稿已保留。' : ''}`);
        setLoading(false);
      });
    return () => controller.abort();
  }, [active, endpoint, attempt]);

  const reload = (preserveDraft = false) => {
    if (loading || savePending.current) return;
    if (!preserveDraft && dirty && !window.confirm('重新读取会放弃当前方案未保存的修改，继续吗？')) return;
    readPlan.current = { selectedId: data ? draft.id : undefined, ...(preserveDraft ? { draft: { ...draft } } : {}) };
    requested.current = false;
    setAttempt(value => value + 1);
  };
  const choose = (id: string | null) => {
    if (!data || busy) return;
    if (id === draft.id) { if (id === null) nameInput.current?.focus(); return; }
    if (dirty && !window.confirm('当前方案有未保存的修改，放弃后继续吗？')) return;
    const next = selectDraft(data, id);
    setDraft(next); setBaseline(next); setNotice('');
    if (!conflict) setError('');
    if (id === null) nameInput.current?.focus();
  };
  const post = (mutation: AgentsProfileMutation) => api<AgentsProfiles>(endpoint, {
    method: 'POST', json: mutation, timeoutMs: 20_000,
  });
  const commit = (value: AgentsProfiles, profile?: AgentsProfile) => {
    if (!alive.current) return;
    setData(value);
    if (profile) { setDraft({ ...profile }); setBaseline({ ...profile }); }
  };
  const perform = async (work: () => Promise<void>, failurePrefix: () => string = () => '') => {
    if (!data || loading || savePending.current || conflict) return;
    savePending.current = true; setSaving(true); setError(''); setNotice('');
    try { await work(); }
    catch (failure) {
      if (alive.current) {
        setConflict(failure instanceof ApiError && failure.status === 409);
        setError(`${failurePrefix()}${errorText(failure)} 当前草稿已保留。`);
      }
    } finally {
      savePending.current = false;
      if (alive.current) setSaving(false);
    }
  };
  const save = async (enable = false) => {
    if (!data || !valid || (draft.id !== null && !dirty && (!enable || selectedActive))) return;
    let savedBeforeActivation = false;
    await perform(async () => {
      let next = data;
      let savedProfile = next.profiles.find(profile => profile.id === draft.id);
      if (draft.id === null) {
        next = await post({ action: 'create', revision: next.revision, name: draft.name.trim(), content: draft.content, activate: enable });
        savedProfile = next.profiles.find(profile => !data.profiles.some(previous => previous.id === profile.id));
        commit(next, savedProfile);
      } else if (dirty) {
        next = await post({ action: 'update', revision: next.revision, id: draft.id, name: draft.name.trim(), content: draft.content });
        savedProfile = next.profiles.find(profile => profile.id === draft.id);
        commit(next, savedProfile);
        savedBeforeActivation = enable && next.activeId !== draft.id;
      }
      if (!savedProfile) throw new Error('无法找到已保存的方案，请重新读取。');
      if (enable && next.activeId !== savedProfile.id) {
        const savedId = savedProfile.id;
        next = await post({ action: 'activate', revision: next.revision, id: savedId });
        commit(next, next.profiles.find(profile => profile.id === savedId));
      }
      if (alive.current) setNotice(enable ? `已启用「${savedProfile.name}」` : next.activeId === savedProfile.id ? '已保存，AGENTS.md 已更新' : '已保存，尚未启用');
    }, () => savedBeforeActivation ? '方案已保存，但启用未完成。' : '');
  };
  const disable = async () => {
    if (!data?.activeId) return;
    await perform(async () => {
      const next = await post({ action: 'activate', revision: data.revision, id: null });
      commit(next);
      if (alive.current) setNotice('已停用，此范围不再加载自定义规则；方案仍保留');
    });
  };
  const remove = async () => {
    if (!data || draft.id === null || busy || conflict) return;
    const savedProfile = data.profiles.find(profile => profile.id === draft.id);
    if (!savedProfile) return;
    const warning = `${selectedActive ? '删除后此范围将不再加载自定义规则。' : ''}${dirty ? '当前未保存的修改也会丢失。' : ''}`;
    if (!window.confirm(`删除方案「${savedProfile.name}」？${warning}此操作无法撤销。`)) return;
    await perform(async () => {
      const next = await post({ action: 'delete', revision: data.revision, id: savedProfile.id });
      const nextDraft = selectDraft(next);
      if (alive.current) {
        setData(next); setDraft(nextDraft); setBaseline(nextDraft);
        setNotice(selectedActive ? '已删除，此范围的自定义规则已停用' : '已删除');
      }
    });
  };

  // Roving arrow-key focus across the profile chips.
  const moveFocus = (event: KeyboardEvent<HTMLUListElement>) => {
    const keys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
    items[next]?.focus();
  };
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';
  const listed: { id: string | null; name: string }[] = [
    ...(data?.profiles ?? []).map(profile => ({ id: profile.id, name: profile.id === draft.id ? draft.name.trim() || profile.name : profile.name })),
    ...(draft.id === null ? [{ id: null, name: draft.name.trim() || '新方案' }] : []),
  ];

  return <div className="agents-editor" hidden={!active} aria-busy={busy} onKeyDown={event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault(); event.stopPropagation();
      if (!event.nativeEvent.isComposing) void save();
    }
  }}>
    {data && <nav className="agents-profiles" aria-label="AGENTS.md 方案">
      <ul className="agents-profile-list" onKeyDown={moveFocus}>
        {listed.map(item => {
          const selected = item.id === draft.id;
          const isActive = item.id !== null && item.id === data.activeId;
          const unsaved = item.id === null || (selected && dirty);
          return <li key={item.id ?? 'new'}>
            <button type="button" data-profile-id={item.id ?? ''} aria-current={selected ? 'true' : undefined} disabled={busy && !selected}
              className={`agents-profile${selected ? ' selected' : ''}${item.id === null ? ' is-new' : ''}`} onClick={() => choose(item.id)}>
              {isActive && <span className="agents-profile-on"><Check size={13} /><span className="sr-only">已启用：</span></span>}
              <span className="agents-profile-name">{item.name}</span>
              {unsaved && <span className="agents-profile-dirty" title="未保存"><span className="sr-only">（未保存）</span></span>}
            </button>
          </li>;
        })}
        <li><button type="button" className="agents-profile agents-new" disabled={busy} onClick={() => choose(null)}><Plus size={14} />新建方案</button></li>
      </ul>
      <button type="button" className="agents-reload" aria-label="重新读取" title="重新读取" disabled={busy} onClick={() => reload()}><RotateCw size={14} /></button>
    </nav>}
    {data?.warning && <p className="agents-warning" role="status"><AlertCircle size={15} /><span>{data.warning}</span></p>}
    {loading && !data && <p className="agents-loading muted" role="status"><LoaderCircle className="spinning" size={16} />正在读取 AGENTS.md 方案…</p>}
    {error && <p className="inline-error" role="alert"><AlertCircle size={16} /><span>{error}</span></p>}
    {conflict && <div className="agents-conflict">
      <span>配置已在其他位置更改。读取最新配置后可继续保存当前草稿。</span>
      <button type="button" className="secondary" disabled={busy} onClick={() => reload(true)}><RotateCw size={15} />保留草稿，读取最新</button>
    </div>}
    {!data && !loading && <div className="agents-actions"><button type="button" className="secondary" onClick={() => reload()}><RotateCw size={15} />重新读取</button></div>}
    {data && <>
      <div className="agents-card">
        <div className="agents-card-head">
          <input ref={nameInput} className="agents-name" aria-label="AGENTS.md 方案名称" aria-invalid={!nameValid} value={draft.name} maxLength={MAX_NAME_LENGTH} disabled={busy}
            autoComplete="off" placeholder="方案名称" onChange={event => { setDraft(value => ({ ...value, name: event.target.value })); setNotice(''); }} />
          <span className={`agents-state${selectedActive ? ' is-active' : ''}`}>{selectedActive ? '已启用' : draft.id === null ? '新方案' : activeProfile ? '未启用' : '此范围未启用'}</span>
        </div>
        <textarea className="agents-content" aria-label="AGENTS.md 内容" aria-describedby={`agents-limit-${scope}`} aria-invalid={bytes > MAX_BYTES} value={draft.content} rows={12} disabled={busy}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder={'用 Markdown 写给 Pi 的长期约定，例如：\n请使用中文回复。\n修改代码后运行相关测试。'}
          onChange={event => { setDraft(value => ({ ...value, content: event.target.value })); setNotice(''); }} />
        <div className="agents-card-foot muted">
          <code className="agents-path" title="保存位置">{data.path}</code>
          <span id={`agents-limit-${scope}`} className={bytes > MAX_BYTES ? 'agents-too-large' : undefined}>{(bytes / 1024).toFixed(1)} / 256 KiB</span>
        </div>
      </div>
      {!nameValid && <p className="inline-error" role="alert">请输入 1 至 {MAX_NAME_LENGTH} 个字符的方案名称。</p>}
      {bytes > MAX_BYTES && <p className="inline-error" role="alert">内容超过 256 KiB，请缩短后保存。</p>}
      <div className="agents-actions">
        <span className="agents-status" role="status">
          {notice ? <span className="agents-saved"><Check size={13} />{notice}</span>
            : <span className={dirty || draft.id === null ? 'agents-dirty' : 'muted'}>{dirty || draft.id === null ? `未保存 · ${shortcut} 保存` : '已保存'}</span>}
        </span>
        <div className="agents-actions-group">
          {draft.id !== null && <button type="button" className="agents-delete" disabled={busy || conflict} onClick={() => void remove()}><Trash2 size={14} />删除方案</button>}
          {selectedActive && <button type="button" className="secondary" disabled={busy || conflict} onClick={() => void disable()}><Power size={14} />停用此方案</button>}
          <button type="button" className={selectedActive ? 'primary' : 'secondary'} disabled={!canSave} onClick={() => void save()}>
            {saving && selectedActive ? <LoaderCircle className="spinning" size={14} /> : <Save size={14} />}保存方案
          </button>
          {!selectedActive && <button type="button" className="primary" disabled={busy || conflict || !valid} onClick={() => void save(true)}>
            {saving ? <LoaderCircle className="spinning" size={14} /> : <Play size={14} />}{draft.id === null || dirty ? '保存并启用' : '启用此方案'}
          </button>}
        </div>
      </div>
    </>}
  </div>;
}
