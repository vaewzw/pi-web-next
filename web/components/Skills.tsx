import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Download, LoaderCircle, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import type { DiscoverableSkill, SkillEntry, SkillListing } from '../../shared/web-protocol';
import { api } from '../client';
import { Dialog } from './Dialog';

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const countLabel = (count: number) => count >= 10000 ? `${(count / 10000).toFixed(1)} 万` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);

export function SkillsPanel({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'installed' | 'discover'>('installed');
  const [listing, setListing] = useState<SkillListing | null>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState('');
  const [sourcePath, setSourcePath] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<DiscoverableSkill[] | null>(null);
  const [searching, setSearching] = useState(false);
  const debounce = useRef<ReturnType<typeof setTimeout>>();

  const load = useCallback(async () => {
    try { setListing(await api<SkillListing>('/api/skills')); setError(''); }
    catch (failure) { setError(errorText(failure)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // Debounced discovery search: the public index requires at least 2 characters.
  useEffect(() => {
    clearTimeout(debounce.current);
    const trimmed = query.trim();
    if (tab !== 'discover' || trimmed.length < 2) { setResults(null); setSearching(false); return; }
    setSearching(true);
    debounce.current = setTimeout(() => {
      void api<{ skills: DiscoverableSkill[] }>(`/api/skills/discover?q=${encodeURIComponent(trimmed)}`)
        .then(response => { setResults(response.skills); setError(''); })
        .catch(failure => setError(errorText(failure)))
        .finally(() => setSearching(false));
    }, 350);
    return () => clearTimeout(debounce.current);
  }, [query, tab]);

  const refreshAfterChange = async (promise: Promise<unknown>) => {
    try { await promise; await load(); } catch (failure) { setError(errorText(failure)); }
  };
  const toggle = (skill: SkillEntry) => {
    if (working) return;
    setWorking(skill.filePath);
    void refreshAfterChange(api<SkillListing>('/api/skills/toggle', { method: 'POST', json: { path: skill.filePath, enabled: !skill.enabled } }))
      .finally(() => setWorking(''));
  };
  const uninstall = (skill: SkillEntry) => {
    if (working) return;
    setWorking(`uninstall:${skill.name}`);
    void refreshAfterChange(api<SkillListing>(`/api/skills/installed?path=${encodeURIComponent(skill.filePath)}`, { method: 'DELETE' }))
      .finally(() => setWorking(''));
  };
  const addSource = async () => {
    if (working || !sourcePath.trim()) return;
    setWorking('add');
    await refreshAfterChange(api<SkillListing>('/api/skills/sources', { method: 'POST', json: { path: sourcePath.trim() } }));
    setSourcePath('');
    setWorking('');
  };
  const removeSource = (source: string) => {
    if (working) return;
    setWorking(`remove:${source}`);
    void refreshAfterChange(api<SkillListing>(`/api/skills/sources?path=${encodeURIComponent(source)}`, { method: 'DELETE' }))
      .finally(() => setWorking(''));
  };
  const install = (skill: DiscoverableSkill) => {
    if (working) return;
    setWorking(`install:${skill.id}`);
    void (async () => {
      try {
        await api<SkillListing>('/api/skills/install', { method: 'POST', json: { id: skill.id } });
        await load();
        setResults(previous => previous?.map(item => item.id === skill.id ? { ...item, installed: true } : item) ?? previous);
        setError('');
      } catch (failure) { setError(errorText(failure)); }
      finally { setWorking(''); }
    })();
  };

  return <Dialog title="技能管理" wide onClose={onClose}>
    <div className="tabs">
      <button className={tab === 'installed' ? 'active' : ''} onClick={() => setTab('installed')}>已装配</button>
      <button className={tab === 'discover' ? 'active' : ''} onClick={() => setTab('discover')}>发现技能</button>
    </div>
    {error && <p role="alert" className="inline-error"><AlertCircle size={16} />{error}</p>}
    {listing?.diagnostics.map((line, index) => <p key={index} className="inline-error"><AlertCircle size={15} />{line}</p>)}

    {tab === 'installed' && (!listing && !error
      ? <div className="skill-loading"><LoaderCircle className="spinning" size={17} /><span>正在读取技能列表…</span></div>
      : listing && <>
        <div className="skill-list">
          {listing.skills.map(skill => (
            <div className={`skill-item ${skill.enabled ? '' : 'off'}`} key={skill.filePath}>
              <div className="skill-info">
                <strong><Sparkles size={12} /> {skill.name}</strong>
                <small>{skill.description.split('\n')[0]}</small>
                <span className="skill-origin">{skill.source}{skill.scope === 'project' ? ' · 项目' : ''}{skill.commandAvailable ? '' : ' · 仅 /skill 命令'}</span>
                {skill.warning && <span className="skill-warning">{skill.warning}</span>}
              </div>
              <div className="skill-item-actions">
                {skill.removable && <button className="quiet-button" disabled={Boolean(working)} onClick={() => uninstall(skill)} aria-label={`卸载技能 ${skill.name}`} title="卸载本服务安装的技能">
                  {working === `uninstall:${skill.name}` ? <LoaderCircle className="spinning" size={13} /> : <><Trash2 size={13} />卸载</>}
                </button>}
                <button
                  className={`skill-toggle ${skill.enabled ? '' : 'off'}`}
                  disabled={Boolean(working)} role="switch" aria-checked={skill.enabled}
                  aria-label={`${skill.enabled ? '停用' : '启用'}技能 ${skill.name}`}
                  title={skill.enabled ? '点击停用该技能' : '点击启用该技能'}
                  onClick={() => toggle(skill)}>
                  {working === skill.filePath ? <LoaderCircle className="spinning" size={14} /> : skill.enabled ? '已启用' : '已停用'}
                </button>
              </div>
            </div>
          ))}
          {!listing.skills.length && <p className="skill-empty">还没有可用技能。切到「发现技能」搜索安装，或在下方装配本地来源。</p>}
        </div>
        <div className="skill-sources">
          <div className="skill-section-title">已装配的技能来源</div>
          {listing.sources.map(source => (
            <div className="skill-source-row" key={source.path}>
              <code>{source.label}</code>
              <small>{source.skillCount} 个技能</small>
              <button className="quiet-button" disabled={Boolean(working)} onClick={() => removeSource(source.path)} aria-label={`移除来源 ${source.label}`}>
                {working === `remove:${source.path}` ? <LoaderCircle className="spinning" size={13} /> : <><Trash2 size={13} />移除</>}
              </button>
            </div>
          ))}
          <div className="skill-add-row">
            <input
              value={sourcePath} spellCheck={false} placeholder="/path/to/skills 或 ~/skills 目录"
              aria-label="技能来源路径"
              onChange={e => setSourcePath(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void addSource(); } }} />
            <button className="primary" disabled={Boolean(working) || !sourcePath.trim()} onClick={() => void addSource()}>
              {working === 'add' ? <LoaderCircle className="spinning" size={14} /> : <Plus size={15} />}装配
            </button>
          </div>
        </div>
        <p className="skill-note">变更对之后启动的会话生效；已打开的会话需要关闭后重开才会应用新的技能配置。</p>
      </>)}

    {tab === 'discover' && <>
      <label className="search-field skill-discover-search"><Search size={16} /><input autoFocus value={query} placeholder="搜索公共技能目录（至少 2 个字符）" aria-label="搜索公共技能目录" onChange={e => setQuery(e.target.value)} /></label>
      {searching && <div className="skill-loading"><LoaderCircle className="spinning" size={16} /><span>正在搜索…</span></div>}
      {results && !results.length && !searching && <p className="skill-empty">没有匹配「{query.trim()}」的技能。</p>}
      <div className="skill-list">
        {(results ?? []).map(skill => (
          <div className="skill-item" key={skill.id}>
            <div className="skill-info">
              <strong><Sparkles size={12} /> {skill.name}</strong>
              <span className="skill-origin">{skill.source} · {countLabel(skill.installs)} 次安装</span>
            </div>
            <div className="skill-item-actions">
              {skill.installed
                ? <span className="skill-installed-badge" title="已在技能列表中">已安装</span>
                : <button className="primary skill-install-button" disabled={Boolean(working)} onClick={() => install(skill)}>
                    {working === `install:${skill.id}` ? <LoaderCircle className="spinning" size={14} /> : <><Download size={14} />安装</>}
                  </button>}
            </div>
          </div>
        ))}
      </div>
      <p className="skill-note">来源：skills.sh 公共目录与 GitHub 仓库。技能内容是指令文件，安装前请确认来源可信；新装的技能同样只对之后启动的会话生效。</p>
    </>}
  </Dialog>;
}
