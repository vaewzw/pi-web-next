import { useEffect, useState } from 'react';
import { Check, GitBranch, Search, AlertCircle, LoaderCircle, Download } from 'lucide-react';
import type { Capabilities, SessionSummary } from '../../shared/web-protocol';
import type { JsonObject, SessionState } from '../../shared/session-state';
import { supportsImageInput } from '../../shared/model-input';
import { Dialog } from './Dialog';
import { apiUrl } from '../client';
import { CHIME_STYLES, chimeTone, setChimeStyle, setChimeVolume } from '../browser-compat';
import { obj, str, pretty } from './Conversation';
import { FontSettings } from './FontSettings';
import { AgentsSettings, type AgentsEditorStatus } from './AgentsSettings';
import { PromptSettings } from './PromptSettings';

type SettingsTab = 'general' | 'prompts' | 'agents';
const settingsTabs: SettingsTab[] = ['general', 'prompts', 'agents'];

export type Command = (command: JsonObject) => Promise<JsonObject>;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
function ErrorLine({ error }: { error: string }) { return error ? <p role="alert" className="inline-error"><AlertCircle size={16} />{error}</p> : null; }

export function ModelPanel({ capabilities, state, command, onClose, onChanged, initialQuery = '' }: { capabilities: Capabilities; state: SessionState; command: Command; onClose: () => void; onChanged: () => void; initialQuery?: string }) {
  const [models, setModels] = useState(capabilities.models);
  const [query, setQuery] = useState(initialQuery);
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');
  const model = obj(state.native.model);
  useEffect(() => { let current = true; command({ type: 'get_available_models' }).then(response => { if (current && Array.isArray(obj(response.data).models)) setModels(obj(response.data).models as JsonObject[]); }).catch(e => current && setError(errorText(e))); return () => { current = false; }; }, []);
  return <Dialog title="选择模型" onClose={onClose}><label className="search-field"><Search size={16} /><input autoFocus placeholder="搜索模型或供应商" aria-label="搜索模型" value={query} onChange={e => setQuery(e.target.value)} /></label>
    <ErrorLine error={error} />
    {!models.length && <div className="configuration-help"><h3>还没有可用模型</h3><p>在服务器的 pi-web 项目目录运行 <code>npm run pi</code>，使用 <code>/login</code> 配置供应商，或设置对应的 API 密钥环境变量。完成后重新打开会话。</p></div>}
    <div className="model-list">{models.filter(item => `${item.name} ${item.id} ${item.provider} ${str(item.providerName)}`.toLowerCase().includes(query.toLowerCase())).map(item => {
      const id = `${item.provider}/${item.id}`;
      const selected = item.id === model.id && item.provider === model.provider;
      return <button key={id} className={`model-option ${selected ? 'selected' : ''}`} disabled={Boolean(working)} onClick={async () => { setWorking(id); setError(''); try { await command({ type: 'set_model', provider: item.provider, modelId: item.id }); onChanged(); onClose(); } catch (e) { setError(errorText(e)); } finally { setWorking(''); } }}>
        <span><strong>{str(item.name, str(item.id))}</strong><small>{str(item.providerName, str(item.provider))} · {str(item.id)} · {supportsImageInput(item) ? '支持图片' : '仅文本'}</small></span>{working === id ? <LoaderCircle className="spinning" size={17} /> : selected ? <Check size={17} /> : null}
      </button>;
    })}</div>
  </Dialog>;
}

interface TreeRow { entry: JsonObject; depth: number }
function flattenTree(nodes: unknown[], depth = 0): TreeRow[] {
  return nodes.flatMap(raw => { const node = obj(raw); return [{ entry: obj(node.entry), depth }, ...flattenTree(Array.isArray(node.children) ? node.children : [], depth + 1)]; });
}
function entryText(entry: JsonObject): string {
  const message = obj(entry.message);
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map(raw => str(obj(raw).text)).filter(Boolean).join(' ');
  return str(entry.summary) || str(entry.label) || str(entry.type);
}

export function SessionPanel({ session, command, tab = 'info', onClose, onChanged, onDraft }: { session: SessionSummary; command: Command; tab?: 'info' | 'tree' | 'fork'; onClose: () => void; onChanged: () => void; onDraft: (text: string) => void }) {
  const [activeTab, setActiveTab] = useState(tab);
  const [stats, setStats] = useState<JsonObject>({});
  const [rows, setRows] = useState<TreeRow[]>([]);
  const [forks, setForks] = useState<JsonObject[]>([]);
  const [leaf, setLeaf] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState('');
  useEffect(() => { let current = true; setLoading(true); setError(''); const type = activeTab === 'info' ? 'get_session_stats' : activeTab === 'tree' ? 'get_tree' : 'get_fork_messages';
    command({ type }).then(response => { if (!current) return; const data = obj(response.data); if (activeTab === 'info') setStats(data); else if (activeTab === 'tree') { setRows(flattenTree(Array.isArray(data.tree) ? data.tree : [])); setLeaf(str(data.leafId)); } else setForks(Array.isArray(data.messages) ? data.messages.map(obj) : []); }).catch(e => current && setError(errorText(e))).finally(() => current && setLoading(false)); return () => { current = false; };
  }, [activeTab]);
  const fork = async (entryId: string) => { setWorking(entryId); setError(''); try { const result = await command({ type: 'fork', entryId }); if (obj(result.data).cancelled === true) return; onDraft(str(obj(result.data).text)); onChanged(); onClose(); } catch (e) { setError(errorText(e)); } finally { setWorking(''); } };
  return <Dialog title="会话详情" onClose={onClose} wide><div className="tabs"><button className={activeTab === 'info' ? 'active' : ''} onClick={() => setActiveTab('info')}>用量与信息</button><button className={activeTab === 'tree' ? 'active' : ''} onClick={() => setActiveTab('tree')}>会话树</button><button className={activeTab === 'fork' ? 'active' : ''} onClick={() => setActiveTab('fork')}>创建分支</button></div><ErrorLine error={error} />
    {loading ? <div className="panel-loading"><LoaderCircle className="spinning" size={18} />读取会话信息</div> : activeTab === 'info' ? <><dl className="info-list"><dt>项目目录</dt><dd><code>{session.cwd}</code></dd><dt>工作目录</dt><dd><code>{session.workspaceCwd || session.cwd}</code>{session.isolated ? <small>保留旧会话副本，已有修改仍在此目录。</small> : <small>直接使用原项目，项目代码修改会共享。</small>}</dd>{session.outputCwd && <><dt>会话输出</dt><dd><code>{session.outputCwd}</code><small>独立网页等生成物的默认目录，按会话分开保存。</small></dd></>}{!!session.workspaceExcluded?.length && <><dt>未复制项目</dt><dd><details><summary>{session.workspaceExcluded.length} 项依赖、缓存或符号链接</summary><pre>{session.workspaceExcluded.join("\n")}</pre></details></dd></>}<dt>会话文件</dt><dd><code>{session.sessionFile || '尚未写入消息'}</code></dd><dt>会话 ID</dt><dd><code>{session.id}</code></dd></dl><div className="stats-grid">{[['消息', stats.totalMessages], ['输入 tokens', obj(stats.tokens).input], ['输出 tokens', obj(stats.tokens).output], ['费用 USD', stats.cost]].map(([label, value]) => <div key={String(label)}><span>{String(label)}</span><strong>{typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 5 }) : '—'}</strong></div>)}</div><details className="raw-details"><summary>完整原生统计</summary><pre>{pretty(stats)}</pre></details><a className="button secondary" href={apiUrl(`/api/sessions/${encodeURIComponent(session.id)}/export`).href} download><Download size={15} />导出会话 HTML</a></> : activeTab === 'tree' ? <><p className="muted panel-hint">显示原生会话树。可从任意用户消息创建分支，保留此前的上下文。</p><div className="tree-list">{rows.map(({ entry, depth }, index) => <div className={`tree-entry ${entry.id === leaf ? 'current' : ''}`} key={str(entry.id, String(index))} style={{ paddingInlineStart: `${Math.min(depth, 12) * 14 + 10}px` }}><GitBranch size={14} /><div><small>{str(obj(entry.message).role, str(entry.type))}{entry.id === leaf ? ' · 当前位置' : ''}</small><p>{entryText(entry) || '空消息'}</p></div>{obj(entry.message).role === 'user' && <button disabled={Boolean(working)} className="quiet-button" onClick={() => fork(str(entry.id))}>从此分支</button>}</div>)}</div>{!rows.length && <p className="muted">当前会话还没有记录。</p>}</> : <><p className="muted panel-hint">选择一条用户消息，回到发送前的上下文；原消息会放入输入框。</p><div className="fork-list">{forks.map(item => <button key={str(item.entryId)} disabled={Boolean(working)} onClick={() => fork(str(item.entryId))}><GitBranch size={16} /><span>{str(item.text)}</span></button>)}</div>{!forks.length && <p className="muted">还没有可以创建分支的用户消息。</p>}</>}
  </Dialog>;
}

/** Sound preferences are owned by App, which plays the completion cue. */
export interface SoundPreferences { on: boolean; style: string; volume: number }

export function SettingsPanel({ state, session, command, onClose, onChanged, initialTab = 'general', onSoundChange }: { state?: SessionState; session?: SessionSummary; command: Command; onClose: () => void; onChanged: () => void; initialTab?: SettingsTab; onSoundChange?: (change: Partial<SoundPreferences>) => void }) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [agentsStatus, setAgentsStatus] = useState<AgentsEditorStatus>({ dirty: false, saving: false });
  const [promptsDirty, setPromptsDirty] = useState(false);
  // An in-flight conversation opening must not replace the file being edited.
  const [agentsSession] = useState(session);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  // Browser-local sound preferences, not native session settings.
  const [soundOn, setSoundOn] = useState(() => { try { return localStorage.getItem('pi-web:completion-sound') !== 'off'; } catch { return true; } });
  const [soundVolume, setSoundVolume] = useState(() => {
    try {
      const stored = Number.parseInt(localStorage.getItem('pi-web:completion-sound-volume') ?? '', 10);
      return Number.isFinite(stored) ? Math.min(Math.max(stored, 0), 100) : 50;
    } catch { return 50; }
  });
  const [soundStyle, setSoundStyle] = useState(() => { try { return localStorage.getItem('pi-web:completion-sound-style') || 'chime'; } catch { return 'chime'; } });
  useEffect(() => { setChimeVolume(soundVolume / 100); }, [soundVolume]);
  useEffect(() => { setChimeStyle(soundStyle); }, [soundStyle]);
  const persist = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* Private storage may be unavailable. */ } };
  const change = async (value: JsonObject) => { setWorking(true); setError(''); try { await command(value); onChanged(); } catch (e) { setError(errorText(e)); } finally { setWorking(false); } };
  const close = () => {
    if (agentsStatus.saving) return;
    const unsaved = [agentsStatus.dirty ? 'AGENTS.md' : '', promptsDirty ? '提示词' : ''].filter(Boolean).join('、');
    if (unsaved && !window.confirm(`${unsaved} 有未保存的修改，确定放弃并关闭设置？`)) return;
    onClose();
  };
  return <Dialog title={state ? '会话设置' : '设置'} onClose={close} wide={tab === 'agents'} className="settings-panel">
    <div className="tabs settings-tabs" role="tablist" aria-label="设置分类" onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = settingsTabs.indexOf(tab);
      const next = event.key === 'Home' ? settingsTabs[0] : event.key === 'End' ? settingsTabs[settingsTabs.length - 1]
        : settingsTabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + settingsTabs.length) % settingsTabs.length];
      setTab(next); document.getElementById(`settings-tab-${next}`)?.focus();
    }}>
      <button id="settings-tab-general" type="button" role="tab" aria-selected={tab === 'general'} aria-controls="settings-general" tabIndex={tab === 'general' ? 0 : -1} className={tab === 'general' ? 'active' : ''} onClick={() => setTab('general')}>常规</button>
      <button id="settings-tab-prompts" type="button" role="tab" aria-label="常用提示词" aria-selected={tab === 'prompts'} aria-controls="settings-prompts" tabIndex={tab === 'prompts' ? 0 : -1} className={tab === 'prompts' ? 'active' : ''} onClick={() => setTab('prompts')}>常用提示词{promptsDirty && <span className="settings-unsaved">未保存</span>}</button>
      <button id="settings-tab-agents" type="button" role="tab" aria-label="AGENTS.md" aria-selected={tab === 'agents'} aria-controls="settings-agents" tabIndex={tab === 'agents' ? 0 : -1} className={tab === 'agents' ? 'active' : ''} onClick={() => setTab('agents')}>AGENTS.md{agentsStatus.dirty && <span className="settings-unsaved">未保存</span>}</button>
    </div>
    <div id="settings-general" role="tabpanel" aria-labelledby="settings-tab-general" hidden={tab !== 'general'}><ErrorLine error={error} /><FontSettings /><div className="settings-list">
    <label className="setting-sound"><span><strong>完成提示音</strong><small>模型响应完成时播放提示音。</small></span><div className="sound-controls"><select value={soundOn ? soundStyle : 'off'} aria-label="完成提示音" onChange={e => { const next = e.target.value; if (next === 'off') { setSoundOn(false); persist('pi-web:completion-sound', 'off'); onSoundChange?.({ on: false }); } else { setSoundOn(true); setSoundStyle(next); persist('pi-web:completion-sound', 'on'); persist('pi-web:completion-sound-style', next); onSoundChange?.({ on: true, style: next }); chimeTone(); } }}><option value="off">关闭</option>{CHIME_STYLES.map(style => <option key={style.id} value={style.id}>{style.label}</option>)}</select></div></label>
    {soundOn && <label className="setting-inline"><span><strong>提示音音量</strong><small>拖动调整，{soundVolume}%。</small></span><input type="range" className="sound-volume" min={0} max={100} step={5} value={soundVolume} aria-label={`提示音音量 ${soundVolume}%`} onChange={e => { const next = Number(e.target.value); setSoundVolume(next); persist('pi-web:completion-sound-volume', String(next)); onSoundChange?.({ volume: next }); }} onPointerUp={() => chimeTone()} onKeyUp={() => chimeTone()} /></label>}
    {state && <><label><span><strong>自动压缩上下文</strong><small>接近模型上下文窗口时由 pi 自动压缩。</small></span><input type="checkbox" disabled={working} checked={state.native.autoCompactionEnabled === true} onChange={e => change({ type: 'set_auto_compaction', enabled: e.target.checked })} /></label>
    <label><span><strong>介入消息</strong><small>下一次工具调用结束后处理。</small></span><select disabled={working} value={str(state.native.steeringMode, 'one-at-a-time')} onChange={e => change({ type: 'set_steering_mode', mode: e.target.value })}><option value="one-at-a-time">逐条处理</option><option value="all">一起处理</option></select></label>
    <label><span><strong>排队消息</strong><small>当前任务结束后处理。</small></span><select disabled={working} value={str(state.native.followUpMode, 'one-at-a-time')} onChange={e => change({ type: 'set_follow_up_mode', mode: e.target.value })}><option value="one-at-a-time">逐条处理</option><option value="all">一起处理</option></select></label>
    <label><span><strong>自动重试</strong><small>针对临时供应商错误；原生接口不返回当前设置。</small></span><select disabled={working} defaultValue="" onChange={e => e.target.value && change({ type: 'set_auto_retry', enabled: e.target.value === 'on' })}><option value="">设置…</option><option value="on">开启</option><option value="off">关闭</option></select></label>
    </>}
  </div><p className="panel-hint muted">登录、安装扩展及其他配置请在服务器的原生 pi CLI 中完成。</p></div>
    <div id="settings-prompts" role="tabpanel" aria-labelledby="settings-tab-prompts" hidden={tab !== 'prompts'}><PromptSettings onDirtyChange={setPromptsDirty} /></div>
    <div id="settings-agents" role="tabpanel" aria-labelledby="settings-tab-agents" hidden={tab !== 'agents'}><AgentsSettings active={tab === 'agents'} session={agentsSession} onStatusChange={setAgentsStatus} /></div>
  </Dialog>;
}

export function ExtensionDialog({ request, command }: { request: JsonObject; command: Command }) {
  const [value, setValue] = useState(str(request.prefill));
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const respond = async (response: JsonObject) => { setWorking(true); setError(''); try { await command({ type: 'extension_ui_response', id: request.id, ...response }); } catch (e) { setError(errorText(e)); setWorking(false); } };
  return <Dialog title={str(request.title, '扩展需要你的回复')} onClose={() => { if (!working) void respond({ cancelled: true }); }}><ErrorLine error={error} />
    {request.method === 'confirm' && <p className="extension-question">{str(request.message)}</p>}
    {request.method === 'select' && <div className="option-list">{Array.isArray(request.options) && request.options.filter((option): option is string => typeof option === 'string').map(option => <button key={option} disabled={working} onClick={() => respond({ value: option })}>{option}</button>)}</div>}
    {(request.method === 'input' || request.method === 'editor') && <form onSubmit={e => { e.preventDefault(); void respond({ value }); }}><label className="form-field"><span>{str(request.title)}</span>{request.method === 'editor' ? <textarea autoFocus rows={12} value={value} onChange={e => setValue(e.target.value)} /> : <input autoFocus placeholder={str(request.placeholder)} value={value} onChange={e => setValue(e.target.value)} />}</label><div className="dialog-actions"><button type="button" className="secondary" disabled={working} onClick={() => respond({ cancelled: true })}>取消</button><button className="primary" disabled={working}>提交回复</button></div></form>}
    {request.method === 'confirm' && <div className="dialog-actions"><button className="secondary" disabled={working} onClick={() => respond({ confirmed: false })}>否</button><button className="primary" disabled={working} onClick={() => respond({ confirmed: true })}>是，继续</button></div>}
    {request.method === 'select' && <div className="dialog-actions"><button className="secondary" disabled={working} onClick={() => respond({ cancelled: true })}>取消</button></div>}
  </Dialog>;
}
