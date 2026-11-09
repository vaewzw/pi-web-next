import { armChimeAudio, chimeTone, CHIME_STYLES, createAttachmentId, DEFAULT_CHIME_STYLE, primeChimeAudio, setChimeStyle, setChimeVolume } from './browser-compat';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowUp, Check, ChevronDown, Folder, GitBranch, History, Info, LoaderCircle, Menu, MessageSquare, MoreHorizontal, Paperclip, Plus, Search, Settings, Sparkles, Square, Terminal, WifiOff, X, AlertCircle, LogOut } from 'lucide-react';
import { api, apiRead, apiUrl, connectSession, ApiError } from './client';
import type { Bootstrap, Capabilities, SessionCreationProgress, SessionOpening, SessionMetadata, SessionSummary } from '../shared/web-protocol';
import { applyOpening, INITIAL_HISTORY_MESSAGES } from '../shared/session-history';
import { browserCacheLimits, createSessionCache } from './session-cache';
import { useSessionPrewarm } from './use-session-prewarm';
import { createSessionState, type JsonObject } from '../shared/session-state';
import { compareSessionActivity } from '../shared/session-order';
import { formatModelError } from '../shared/model-errors';
import { hasInlineModelError } from './model-error-notice';
import { supportsImageInput } from '../shared/model-input';
import { SubagentActionsContext } from './components/Subagents';
import { Conversation, obj, str } from './components/Conversation';
import { TurnTiming } from './components/TurnTiming';
import { Dialog } from './components/Dialog';
import { Previews } from './components/Previews';
import { SidebarProjects } from './components/SidebarProjects';
import { ThinkingPicker, thinkingLabel } from './components/ThinkingPicker';
import { PromptPicker } from './components/PromptPicker';
import { appendPromptShortcut } from './prompt-shortcuts';
import { ContextUsage } from './components/ContextUsage';
import { RestartNotice } from './components/RestartNotice';
import { SkillsPanel } from './components/Skills';
import { ExtensionDialog, ModelPanel, SessionPanel, SettingsPanel } from './components/Panels';
import { ReplyActionsContext, RETRY_PROMPT, type ReplyActions } from './reply-actions';

import { useAttachments } from './use-attachments';
import { AttachmentDrafts } from './components/Attachments';
import { splitAttachedFiles } from '../shared/attachments';

type Panel = 'new' | 'models' | 'info' | 'tree' | 'fork' | 'settings' | 'prompt-settings' | 'name' | 'skills' | null;
const builtinCommands = [
  ['compact', '压缩当前上下文'], ['new', '开始新的原生会话'], ['model', '选择模型'], ['thinking', '设置推理强度'],
  ['name', '重命名会话'], ['session', '查看会话用量'], ['resume', '恢复历史会话'], ['fork', '从消息创建分支'],
  ['tree', '浏览会话树'], ['export', '导出 HTML'], ['settings', '会话设置'],
].map(([name, description]) => ({ name, description }));
const cliOnly = new Set(['login', 'logout', 'theme', 'hotkeys', 'editor', 'changelog', 'quit', 'reload', 'copy']);
const coarsePointer = matchMedia('(pointer: coarse)');
const describeError = (error: unknown) => error instanceof Error ? error.message : String(error);
const projectName = (cwd: string) => cwd.replace(/\/$/, '').split('/').pop() || cwd || '工作区';
function readDraft(id: string) { try { return localStorage.getItem(`pi-web:draft:${id}`) || ''; } catch { return ''; } }
function writeDraft(id: string, text: string) { try { localStorage.setItem(`pi-web:draft:${id}`, text); } catch { /* Private storage may be unavailable. */ } }
/** Sound is a global browser preference, not a per-session native setting. */
function readSoundPref() { try { return localStorage.getItem('pi-web:completion-sound') !== 'off'; } catch { return true; } }
function writeSoundPref(on: boolean) { try { localStorage.setItem('pi-web:completion-sound', on ? 'on' : 'off'); } catch { /* Private storage may be unavailable. */ } }
/** Volume is stored as a 0-100 percentage; 50 is the long-standing default level. */
const SOUND_VOLUME_DEFAULT = 50;
function readSoundVolume() {
  try {
    const stored = Number.parseInt(localStorage.getItem('pi-web:completion-sound-volume') ?? '', 10);
    return Number.isFinite(stored) ? Math.min(Math.max(stored, 0), 100) : SOUND_VOLUME_DEFAULT;
  } catch { return SOUND_VOLUME_DEFAULT; }
}
function writeSoundVolume(volume: number) { try { localStorage.setItem('pi-web:completion-sound-volume', String(volume)); } catch { /* Private storage may be unavailable. */ } }
function readSoundStyle() { try { return localStorage.getItem('pi-web:completion-sound-style') || DEFAULT_CHIME_STYLE; } catch { return DEFAULT_CHIME_STYLE; } }
function writeSoundStyle(style: string) { try { localStorage.setItem('pi-web:completion-sound-style', style); } catch { /* Private storage may be unavailable. */ } }
type ModelPreference = { provider: string; modelId: string };
function modelPreference(value: unknown): ModelPreference | null {
  const model = obj(value);
  const provider = str(model.provider);
  const modelId = str(model.id);
  return provider && modelId ? { provider, modelId } : null;
}
function readLastModel(): ModelPreference | null {
  try {
    const value = JSON.parse(localStorage.getItem('pi-web:last-model') || 'null');
    return modelPreference({ provider: value?.provider, id: value?.modelId ?? value?.id });
  } catch { return null; }
}
function writeLastModel(value: ModelPreference) {
  try { localStorage.setItem('pi-web:last-model', JSON.stringify(value)); } catch { /* Private storage may be unavailable. */ }
}

export default function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [state, setState] = useState(createSessionState);
  const [capabilities, setCapabilities] = useState<Capabilities>({ models: [], commands: [], thinkingLevels: [] });
  const [query, setQuery] = useState(new URLSearchParams(location.search).get('q') || '');
  const [draft, setDraft] = useState('');
  const attachmentDraft = useAttachments(session?.id);
  const attachments = attachmentDraft.items;
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>('closed');
  const [loading, setLoading] = useState(true);
  const [loadingMessage, setLoadingMessage] = useState('正在连接工作台…');
  const [openingFailure, setOpeningFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<string[]>([]);
  const [stopNotice, setStopNotice] = useState<{ id: string; text: string } | null>(null);
  const [pendingBashSession, setPendingBashSession] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [auth, setAuth] = useState(false);
  const [token, setToken] = useState('');
  const [panel, setPanel] = useState<Panel>(null);
  const [newProject, setNewProject] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  useSessionPrewarm(session?.cwd || bootstrap?.defaultCwd || '',
    Boolean(bootstrap) && !bootstrap?.authRequired && !auth && panel !== 'new');
  const [sendMode, setSendMode] = useState<'steer' | 'followUp'>('steer');
  const [modelQuery, setModelQuery] = useState('');
  const [soundOn, setSoundOn] = useState(readSoundPref);
  const [soundVolume, setSoundVolume] = useState(readSoundVolume);
  const [soundStyle, setSoundStyle] = useState(readSoundStyle);
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandDismissed, setCommandDismissed] = useState(false);
  const [dismissedNotices, setDismissedNotices] = useState<string[]>([]);
  const [dismissedErrors, setDismissedErrors] = useState<JsonObject[]>([]);
  const [more, setMore] = useState(false);
  const socket = useRef<ReturnType<typeof connectSession> | null>(null);
  const selectedId = useRef<string | null>(null);
  const listGeneration = useRef(0);
  const listRevision = useRef(0);
  const listRequests = useRef(new Map<string, Promise<{ sessions: SessionSummary[] }>>());
  const requestedQuery = useRef(query);
  const initialization = useRef<Promise<void> | null>(null);
  const visibleQuery = useRef(query); visibleQuery.current = query;
  const backgroundBusy = sessions.some(item => item.busy);
  const pollingBusy = useRef(false); pollingBusy.current = state.busy || backgroundBusy;
  const openGeneration = useRef(0);
  const openingTarget = useRef<string | null>(null);
  const openingRequest = useRef<AbortController | null>(null);
  const bootstrapRequest = useRef<AbortController | null>(null);
  const stopRequests = useRef(new Set<string>());
  const mountGeneration = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const moreWrap = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const latestDraft = useRef(draft); latestDraft.current = draft;
  /** Only a session observed running may chime; opening a finished one must stay silent. */
  const chimedSession = useRef<string | null>(null);
  const editorValue = useRef<string | null>(null);
  const sessionId = session?.id;
  const [memoryCache] = useState(() => createSessionCache());
  const sessionCache = useRef(memoryCache);
  const currentMetadata = useRef({ session, capabilities });
  currentMetadata.current = { session, capabilities };
  /** refresh is declared after openSession; a ref lets a preview open call it. */
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const loadSessions = useCallback(async (search = '', fresh = false) => {
    if (fresh) { listRevision.current++; listRequests.current.clear(); }
    const revision = listRevision.current;
    const generation = ++listGeneration.current;
    let request = listRequests.current.get(search);
    if (!request) {
      request = api<{ sessions: SessionSummary[] }>(`/api/sessions?q=${encodeURIComponent(search)}`);
      listRequests.current.set(search, request);
      const pending = request;
      void pending.finally(() => { if (listRequests.current.get(search) === pending) listRequests.current.delete(search); }).catch(() => {});
    }
    try {
      const response = await request;
      if (revision === listRevision.current && generation === listGeneration.current && search === visibleQuery.current) setSessions([...response.sessions].sort(compareSessionActivity));
      return response.sessions;
    } catch (failure) {
      // An old request must not replace the current search or auth state.
      if (revision !== listRevision.current || generation !== listGeneration.current || search !== visibleQuery.current) return [];
      throw failure;
    }
  }, []);
  const updateSummary = useCallback((summary: SessionSummary) => {
    setSession(previous => previous?.id === summary.id ? summary : previous);
    setSessions(previous => {
      const existing = previous.findIndex(item => item.id === summary.id || item.runtimeId === summary.id || (!!summary.sessionFile && item.sessionFile === summary.sessionFile));
      if (visibleQuery.current) return existing < 0 ? previous : previous.map((item, index) => index === existing ? summary : item).sort(compareSessionActivity);
      const next = existing < 0 ? [...previous, summary] : previous.map((item, index) => index === existing ? summary : item);
      return next.sort(compareSessionActivity);
    });
  }, []);

  const openSession = useCallback(async (id: string) => {
    if (selectedId.current === id) {
      // Selecting the visible session must preserve its socket, draft and DOM.
      // It also cancels a pending switch away from this session.
      if (openingTarget.current !== null) { ++openGeneration.current; openingRequest.current?.abort(); openingTarget.current = null; setLoading(false); }
      setOpeningFailure(null);
      setDrawer(false); setMore(false); return;
    }
    if (openingTarget.current === id) return;
    const generation = ++openGeneration.current;
    openingRequest.current?.abort();
    const controller = new AbortController();
    openingRequest.current = controller;
    openingTarget.current = id;
    setError(''); setMore(false); setOpeningFailure(null);
    setLoadingMessage('正在读取会话记录，较长的会话可能需要一些时间…');
    // Fast opens keep the current conversation on screen instead of flashing a
    // skeleton; only a slow open shows the loading state.
    const skeleton = setTimeout(() => { if (generation === openGeneration.current) setLoading(true); }, 180);
    try {
      const cached = sessionCache.current.get(id);
      const params = new URLSearchParams({ limit: String(INITIAL_HISTORY_MESSAGES) });
      if (cached) { params.set('epoch', cached.snapshot.cursor.epoch); params.set('after', String(cached.snapshot.cursor.sequence)); }
      const opening = await apiRead<SessionOpening>(`/api/sessions/${encodeURIComponent(id)}?${params}`, {
        signal: controller.signal,
        onRetry: attempt => { if (generation === openGeneration.current) setLoadingMessage(`连接暂时不可用，正在重试打开会话（${attempt}/3）…`); },
      });
      if (generation !== openGeneration.current) return;
      const detail = applyOpening(opening, cached?.snapshot);
      const previous = currentMetadata.current;
      const snapshot = socket.current?.getSnapshot();
      if (previous.session && snapshot) sessionCache.current.set({ session: previous.session, capabilities: previous.capabilities, snapshot });
      socket.current?.close(); selectedId.current = detail.session.id;
      setSession(detail.session); setState(detail.snapshot.state); setCapabilities(detail.capabilities);
      const openedModel = opening.preview ? null : modelPreference(detail.snapshot.state.native.model);
      if (openedModel) writeLastModel(openedModel);
      // A transcript preview has no capabilities yet; load them once pi is up.
      let needsMetadata = opening.preview === true;
      setDraft(readDraft(detail.session.id)); setDismissedErrors([]); setDismissedNotices([]);
      editorValue.current = detail.snapshot.state.extension.editorText;
      setDrawer(false); setConnection('connecting');
      const url = new URL(location.href); url.searchParams.set('session', detail.session.id); history.replaceState(null, '', url);
      socket.current = connectSession(detail.session.id, {
        onState(next) { if (selectedId.current === detail.session.id) setState(next); },
        onStatus(status) {
          if (selectedId.current !== detail.session.id) return;
          setConnection(status);
          if (status === 'connected' && needsMetadata) { needsMetadata = false; void refreshRef.current(); }
        },
        onError(message) { if (selectedId.current === detail.session.id) setError(message); },
        onSession(summary) { if (selectedId.current === detail.session.id) updateSummary(summary); },
      }, detail.snapshot);
    } catch (e) { if (generation !== openGeneration.current || controller.signal.aborted) return; sessionCache.current.delete(id); setOpeningFailure(id); setError(describeError(e)); if (e instanceof ApiError && e.status === 401) setAuth(true); }
    finally { clearTimeout(skeleton); if (openingRequest.current === controller) openingRequest.current = null; if (generation === openGeneration.current) { openingTarget.current = null; setLoading(false); } }
  }, [updateSummary]);

  const refresh = useCallback(async () => {
    const id = selectedId.current;
    if (!id) return;
    try { const detail = await api<SessionMetadata>(`/api/sessions/${encodeURIComponent(id)}/metadata`); if (selectedId.current !== id) return; setCapabilities(detail.capabilities); updateSummary(detail.session); }
    catch (e) { setError(describeError(e)); }
  }, [updateSummary]);
  refreshRef.current = refresh;

  const command = useCallback(async (body: JsonObject): Promise<JsonObject> => {
    if (!sessionId) throw new Error('请先新建或打开一个会话。');
    const response = await api<JsonObject>(`/api/sessions/${encodeURIComponent(sessionId)}/command`, { method: 'POST', json: body });
    if (response.success === false) throw new Error(str(response.error, '原生命令执行失败。'));
    if (body.type === 'set_model') {
      const preference = modelPreference({ provider: body.provider, id: body.modelId });
      if (preference) writeLastModel(preference);
    }
    if (['set_session_name', 'new_session', 'switch_session', 'fork', 'clone'].includes(str(body.type))) {
      void loadSessions(visibleQuery.current, true).catch(failure => setError(describeError(failure)));
    }
    return response;
  }, [sessionId, loadSessions]);

  const subagentActions = useMemo(() => ({
    stop: (taskId: string) => command({ type: 'web_subagent_stop', taskId }),
    retry: (task: import('../shared/subagents').SubagentTask) => {
      const text = `请使用 subagent 重新执行以下任务，先检查已有修改再继续：\n${JSON.stringify({ tasks: [{ agent: task.agent, task: task.task }] }, null, 2)}`;
      setDraft(previous => previous.trim() ? previous + '\n\n' + text : text);
      composer.current?.focus();
    },
  }), [command]);

  const initialize = useCallback(() => {
    if (initialization.current) return initialization.current;
    const opening = openGeneration.current;
    const controller = new AbortController();
    bootstrapRequest.current = controller;
    const failed = (failure: unknown) => { if (failure instanceof ApiError && failure.status === 401) setAuth(true); else setError(describeError(failure)); };
    const pending = (async () => {
      setLoading(true); setError(''); setOpeningFailure(null); setLoadingMessage('正在连接工作台…');
      try {
        const boot = await apiRead<Bootstrap>('/api/bootstrap', {
          signal: controller.signal, timeoutMs: 15_000,
          onRetry: attempt => setLoadingMessage(`服务暂时不可用，正在重新连接（${attempt}/3）…`),
        }); setBootstrap(boot);
        if (boot.authRequired) { setAuth(true); return; }
        setAuth(false);
        const mobile = matchMedia('(pointer: coarse), (max-width: 768px)').matches;
        sessionCache.current.configure(browserCacheLimits(boot.browserCache, mobile, (navigator as Navigator & { deviceMemory?: number }).deviceMemory));
        requestedQuery.current = visibleQuery.current;
        const listing = loadSessions(visibleQuery.current, true);
        const id = new URLSearchParams(location.search).get('session');
        if (id && opening === openGeneration.current) {
          // The sidebar has its own lifetime; a slow scan must not hide history.
          void listing.catch(failed);
          await openSession(id);
        } else await listing;
      } catch (failure) { if (!controller.signal.aborted) { setOpeningFailure('bootstrap'); failed(failure); } }
      finally { if (bootstrapRequest.current === controller) bootstrapRequest.current = null; if (opening === openGeneration.current) setLoading(false); }
    })();
    initialization.current = pending;
    void pending.finally(() => { if (initialization.current === pending) initialization.current = null; }).catch(() => {});
    return pending;
  }, [loadSessions, openSession]);

  useEffect(() => {
    const generation = ++mountGeneration.current;
    void initialize();
    // StrictMode immediately remounts effects in development. Keep that one
    // shared initialization alive, but cancel work on an actual unmount.
    return () => queueMicrotask(() => { if (mountGeneration.current === generation) { openingRequest.current?.abort(); bootstrapRequest.current?.abort(); socket.current?.close(); } });
  }, [initialize]);
  // Writing localStorage synchronously on every keystroke stalls typing on slow
  // devices. Debounce, but flush on session switch and when the page is hidden.
  const pendingDraft = useRef<{ id: string; text: string } | null>(null);
  const flushDraft = useCallback(() => { const pending = pendingDraft.current; pendingDraft.current = null; if (pending) writeDraft(pending.id, pending.text); }, []);
  useEffect(() => {
    if (!sessionId) return;
    if (pendingDraft.current && pendingDraft.current.id !== sessionId) flushDraft();
    pendingDraft.current = { id: sessionId, text: draft };
    const timer = setTimeout(flushDraft, 400);
    return () => clearTimeout(timer);
  }, [sessionId, draft, flushDraft]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') flushDraft(); };
    document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', flushDraft);
    return () => { document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', flushDraft); flushDraft(); };
  }, [flushDraft]);
  useEffect(() => { if (auth) sessionCache.current.clear(); }, [auth]);
  useEffect(() => {
    if (auth || !bootstrap) return;
    let disposed = false; let timer: ReturnType<typeof setTimeout>;
    const schedule = () => { timer = setTimeout(poll, pollingBusy.current ? 3000 : 15000); };
    const poll = async () => {
      if (disposed) return;
      if (document.visibilityState === 'visible') {
        try { await loadSessions(visibleQuery.current); } catch (failure) { if (!disposed) setError(describeError(failure)); }
      }
      if (!disposed) schedule();
    };
    const visibility = () => { if (document.visibilityState === 'visible') { clearTimeout(timer); void poll(); } };
    schedule(); document.addEventListener('visibilitychange', visibility);
    return () => { disposed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); };
  }, [auth, bootstrap, loadSessions, state.busy, backgroundBusy]);
  useEffect(() => {
    if (auth || !bootstrap || query === requestedQuery.current) return;
    const timeout = setTimeout(() => { requestedQuery.current = query; void loadSessions(query).catch(e => { if (e instanceof ApiError && e.status === 401) setAuth(true); else setError(describeError(e)); }); const url = new URL(location.href); if (query) url.searchParams.set('q', query); else url.searchParams.delete('q'); history.replaceState(null, '', url); }, 220);
    return () => clearTimeout(timeout);
  }, [query, auth, bootstrap, loadSessions]);
  useEffect(() => {
    if (state.extension.editorText !== null && state.extension.editorText !== editorValue.current) { setDraft(state.extension.editorText); editorValue.current = state.extension.editorText; }
  }, [state.extension.editorText]);
  useEffect(() => { document.title = state.extension.title || (session ? `${session.name || '新会话'} · pi web` : 'pi web'); }, [state.extension.title, session]);
  // One chime per completed response, for the visible session only. Background
  // sessions finish silently so a sidebar poll can never produce a stray sound.
  useEffect(() => {
    if (!sessionId) { chimedSession.current = null; return; }
    if (state.busy) { chimedSession.current = sessionId; return; }
    if (chimedSession.current !== sessionId) return;
    chimedSession.current = null;
    if (soundOn) chimeTone();
  }, [sessionId, state.busy, soundOn]);
  // A hidden tab cannot be granted audio by a gesture, so unblock the context on
  // ordinary interaction and retry a completion that arrived while backgrounded.
  useEffect(() => {
    if (!soundOn) return;
    const disarm = armChimeAudio();
    const onVisible = () => { if (document.visibilityState === 'visible') primeChimeAudio(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { disarm(); document.removeEventListener('visibilitychange', onVisible); };
  }, [soundOn]);
  // Keep the audio layer in sync with the slider, including the first render so a
  // completion that arrives before any interaction already uses the saved volume.
  useEffect(() => { setChimeVolume(soundVolume / 100); }, [soundVolume]);
  useEffect(() => { setChimeStyle(soundStyle); }, [soundStyle]);
  // Collapsing to auto forces a second layout of the whole page. Appending can
  // only grow the text, so its current box already measures the new height.
  const sizedDraft = useRef<string | null>(null);
  useEffect(() => { const element = composer.current; if (element) { if (sizedDraft.current === null || !draft.startsWith(sizedDraft.current)) element.style.height = 'auto'; sizedDraft.current = draft; element.style.height = `${Math.min(element.scrollHeight, Math.max(145, Number.parseFloat(getComputedStyle(element).getPropertyValue('--composer-max-height')) || 180))}px`; } }, [draft]);
  useEffect(() => { setCommandIndex(0); setCommandDismissed(false); }, [draft]);
  useEffect(() => {
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing) return;
      // Skip the document query on ordinary typing.
      const shortcut = ((event.metaKey || event.ctrlKey) && (event.key.toLowerCase() === 'n' || event.key === 'k' || event.key === 'Enter')) || event.key === 'Escape';
      if (!shortcut || document.querySelector('dialog[open]')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') { event.preventDefault(); setPanel('new'); }
      if ((event.metaKey || event.ctrlKey) && event.key === 'k') { event.preventDefault(); setDrawer(true); requestAnimationFrame(() => searchInput.current?.focus()); }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { composer.current?.focus(); }
      if (event.key === 'Escape') { setDrawer(false); setMore(false); }
    };
    window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key);
  }, []);
  // The action menu is a popover, so a click anywhere outside it must dismiss it.
  useEffect(() => {
    if (!more) return;
    const outside = (event: globalThis.PointerEvent) => {
      if (!moreWrap.current?.contains(event.target as Node)) setMore(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [more]);

  const resume = useCallback(async (item: SessionSummary) => {
    if (selectedId.current && (item.id === selectedId.current || item.runtimeId === selectedId.current || (!!item.sessionFile && item.sessionFile === session?.sessionFile))) return openSession(selectedId.current);
    if (item.runtimeId) return openSession(item.runtimeId);
    if (!item.sessionFile) return openSession(item.id);
    const target = `file:${item.sessionFile}`;
    if (openingTarget.current === target) return;
    const generation = ++openGeneration.current;
    openingRequest.current?.abort();
    openingTarget.current = target;
    setLoading(true); setError(''); setOpeningFailure(null); setLoadingMessage('正在恢复会话记录…');
    try { const created = await api<{ id: string }>('/api/sessions', { method: 'POST', json: { cwd: item.cwd, sessionPath: item.sessionFile } }); void loadSessions(visibleQuery.current, true).catch(failure => setError(describeError(failure))); if (generation === openGeneration.current) await openSession(created.id); }
    catch (e) { if (generation === openGeneration.current) { setError(describeError(e)); setLoading(false); } }
    finally { if (generation === openGeneration.current) { openingTarget.current = null; setLoading(false); } }
  }, [session?.sessionFile, openSession, loadSessions]);

  const runCommand = async (body: JsonObject) => { try { const result = await command(body); void refresh(); return result; } catch (e) { setError(describeError(e)); return null; } };
  const showModels = (search = '') => { setModelQuery(search); setPanel('models'); };
  const showModelsRef = useRef(showModels); showModelsRef.current = showModels;
  const nativeModel = obj(state.native.model);
  const modelName = str(nativeModel.name, str(nativeModel.id));
  const levels = capabilities.thinkingLevels;
  const thinkingLevelMap = obj(nativeModel.thinkingLevelMap);
  const bashRunning = pendingBashSession === sessionId || Object.values(state.bash).some(item => item.status === 'running');
  const stopping = !!sessionId && stoppingIds.includes(sessionId);
  const stopTask = async () => {
    const id = selectedId.current;
    if (!id || stopRequests.current.has(id)) return;
    stopRequests.current.add(id); setStoppingIds(ids => [...ids, id]); setError(''); setStopNotice(null);
    try {
      type StopResult = { stopped: true; forced: boolean; queuedMessages?: { steering: string[]; followUp: string[] } };
      let result: StopResult;
      try {
        result = await api<StopResult>(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', json: {}, timeoutMs: 20_000 });
      } catch (failure) {
        // Static assets can update before a deferred service restart. Only a
        // missing new endpoint falls back; never replay an ambiguous failed stop.
        if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
        const responses = await Promise.all(['abort', 'abort_bash'].map(type => api<JsonObject>(
          `/api/sessions/${encodeURIComponent(id)}/command`, { method: 'POST', json: { type }, timeoutMs: 20_000 })));
        if (responses.some(response => response.success === false)) throw new Error('原生停止未成功，请稍后重试。');
        result = { stopped: true, forced: false };
      }
      const queued = [...(result.queuedMessages?.steering ?? []), ...(result.queuedMessages?.followUp ?? [])];
      if (queued.length) {
        flushDraft();
        const previous = selectedId.current === id ? latestDraft.current : readDraft(id);
        const recovered = [previous, ...queued].filter(Boolean).join('\n\n');
        writeDraft(id, recovered);
        if (selectedId.current === id) setDraft(recovered);
      }
      if (result.forced || queued.length) setStopNotice({ id, text: [
        result.forced ? '任务已停止，可继续发送消息。最后未完成的输出可能未保存。' : '任务已停止。',
        queued.length ? '停止时的排队消息已放回草稿。' : '',
      ].filter(Boolean).join('') });
      // The stream owns task state. Refreshing metadata here could restart a
      // process that the stop endpoint just had to terminate.
    } catch (failure) { if (selectedId.current === id) setError(`停止失败：${describeError(failure)} 可再次点击停止。`); }
    finally { stopRequests.current.delete(id); setStoppingIds(ids => ids.filter(value => value !== id)); }
  };
  const commands = [...builtinCommands, ...capabilities.commands.filter(item => !builtinCommands.some(known => known.name === item.name)).map(item => ({ name: str(item.name), description: str(item.description) }))];
  const commandMenu = !commandDismissed && /^\/[^\s]*$/.test(draft);
  const matchingCommands = commandMenu ? commands.filter(item => item.name.toLowerCase().includes(draft.slice(1).toLowerCase())).slice(0, 10) : [];
  const executeSlash = async (text: string): Promise<boolean> => {
    if (!text.startsWith('/')) return false;
    const [name, ...parts] = text.slice(1).split(/\s+/); const rest = parts.join(' ').trim();
    if (cliOnly.has(name)) throw new Error(`/${name} 需要在服务器的原生 pi CLI 中使用。此命令没有发送给模型。`);
    if (!commands.some(item => item.name === name)) throw new Error(`当前会话没有 /${name} 命令。输入 / 查看可用命令。`);
    switch (name) {
      case 'model': showModels(rest); return true;
      case 'thinking': {
        if (rest) {
          const level = levels.find(candidate => thinkingLabel(candidate, thinkingLevelMap) === rest)
            ?? (levels.includes(rest) ? rest : undefined);
          if (!level) throw new Error(`当前模型支持的推理档位：${levels.map(candidate => thinkingLabel(candidate, thinkingLevelMap)).join('、') || '暂无'}。`);
          await command({ type: 'set_thinking_level', level }); void refresh();
        } else { composer.current?.blur(); document.getElementById('thinking-level')?.click(); }
        return true;
      }
      case 'compact': await command({ type: 'compact', ...(rest ? { customInstructions: rest } : {}) }); return true;
      case 'new': { const response = await command({ type: 'new_session' }); if (obj(response.data).cancelled === true) throw new Error('扩展取消了新建会话。'); void refresh(); return true; }
      case 'name': if (rest) { await command({ type: 'set_session_name', name: rest }); void refresh(); } else setPanel('name'); return true;
      case 'session': setPanel('info'); return true;
      case 'tree': setPanel('tree'); return true;
      case 'fork': setPanel('fork'); return true;
      case 'settings': setPanel('settings'); return true;
      case 'resume': setDrawer(true); setQuery(rest); searchInput.current?.focus(); return true;
      case 'export': if (sessionId) { const anchor = document.createElement('a'); anchor.href = apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/export`).href; anchor.download = ''; anchor.click(); } return true;
      default: return false;
    }
  };

  // Latest values for the stable retry action below.
  const retryInput = useRef({ sessionId, sending, stopping, connected: connection === 'connected', busy: state.busy, model: Boolean(modelName) });
  retryInput.current = { sessionId, sending, stopping, connected: connection === 'connected', busy: state.busy, model: Boolean(modelName) };
  const retry = useCallback(async () => {
    const current = retryInput.current;
    if (!current.sessionId || current.sending || current.stopping || !current.connected || current.busy) return;
    if (soundOn) primeChimeAudio();
    setSending(true); setError('');
    try {
      if (!current.model) throw new Error('请先配置并选择一个模型。');
      await command({ type: 'prompt', message: RETRY_PROMPT });
      void loadSessions(visibleQuery.current).catch(failure => setError(describeError(failure)));
    } catch (e) { setError(describeError(e)); }
    finally { setSending(false); }
  }, [command, loadSessions, soundOn]);
  const replyAvailable = Boolean(sessionId) && !sending && !stopping && connection === 'connected' && !state.busy;
  const replyActions = useMemo<ReplyActions>(() => ({ retry: () => void retry(), chooseModel: () => showModelsRef.current(), available: replyAvailable }), [retry, replyAvailable]);

  const send = async () => {
    if (sending || stopping || attachmentDraft.blocked || !sessionId || connection !== 'connected' || (!draft.trim() && !attachments.length)) return;
    // Resume Web Audio while this send is still covered by a user gesture;
    // completion may arrive while this tab is in the background.
    if (soundOn) primeChimeAudio();
    const submitted = draft;
    const submittedSession = sessionId;
    const submittedListRevision = listRevision.current;
    setSending(true); setError('');
    try {
      if (/^!{1,2}\s*$/.test(submitted.trim())) throw new Error('在 ! 或 !! 后输入要执行的终端命令。');
      const shell = /^(!{1,2})\s*([\s\S]+)$/.exec(submitted.trim());
      if (shell) {
        if (attachments.length) throw new Error('终端命令不支持附件，请先移除附件。');
        setPendingBashSession(submittedSession);
        await command({ type: 'bash', command: shell[2], excludeFromContext: shell[1] === '!!' });
      }
      if (attachments.length && /^\//.test(submitted.trim())) throw new Error('请先发送附件，再单独执行斜杠命令。');
      const local = shell ? true : await executeSlash(submitted.trim());
      if (!local) {
        if (!modelName) throw new Error('请先配置并选择一个模型。');
        const images = attachments.filter(item => item.image).map(({ data, mimeType }) => ({ type: 'image', data, mimeType }));
        const attachmentIds = attachments.flatMap(item => item.uploaded ? [item.uploaded.id] : []);
        await command({ type: 'prompt', message: submitted, ...(images.length ? { images } : {}), ...(attachmentIds.length ? { attachmentIds } : {}), ...(state.busy ? { streamingBehavior: sendMode } : {}) });
      }
      attachmentDraft.clear(attachments.map(item => item.id));
      if (selectedId.current === submittedSession) {
        if (latestDraft.current === submitted) setDraft('');
      }
      void loadSessions(visibleQuery.current, submittedListRevision === listRevision.current).catch(failure => setError(describeError(failure)));
    } catch (e) { setError(describeError(e)); }
    finally { setPendingBashSession(previous => previous === submittedSession ? null : previous); setSending(false); composer.current?.focus(); }
  };

  const composerKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (commandMenu && matchingCommands.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setCommandIndex(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + matchingCommands.length) % matchingCommands.length); return; }
      if (event.key === 'Tab') { event.preventDefault(); setDraft(`/${matchingCommands[commandIndex]?.name || matchingCommands[0].name} `); return; }
      if (event.key === 'Escape') { setCommandDismissed(true); return; }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (commandMenu && matchingCommands.length && !commands.some(item => `/${item.name}` === draft)) { event.preventDefault(); setDraft(`/${matchingCommands[commandIndex]?.name || matchingCommands[0].name} `); return; }
      // Touch keyboards have no Shift: Enter inserts a newline there and the
      // send button sends. A tablet with a hardware keyboard can use Ctrl/Cmd+Enter.
      if (coarsePointer.matches && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault(); void send();
    }
  };

  const addFiles = (files: File[]) => {
    if (sending) return;
    const failure = attachmentDraft.add(files);
    setError(failure ?? '');
  };

  const handleDeleted = useCallback((ids: string[]) => {
    ++openGeneration.current; ++listGeneration.current;
    openingRequest.current?.abort();
    openingTarget.current = null;
    const deleted = new Set(ids);
    attachmentDraft.forget(ids);
    setSessions(previous => previous.filter(item => !deleted.has(item.id) && !deleted.has(item.runtimeId || '')));
    for (const id of deleted) { sessionCache.current.delete(id); try { localStorage.removeItem(`pi-web:draft:${id}`); } catch { /* Storage may be unavailable. */ } }
    setLoading(false);
    if (selectedId.current && deleted.has(selectedId.current)) {
      selectedId.current = null; socket.current?.close(); socket.current = null;
      setSession(null); setState(createSessionState()); setCapabilities({ models: [], commands: [], thinkingLevels: [] });
      setDraft(''); setPendingBashSession(null); setSending(false); setConnection('closed');
      setPanel(null); setMore(false); setError(''); setDismissedErrors([]); setDismissedNotices([]); editorValue.current = null;
      const url = new URL(location.href); url.searchParams.delete('session'); history.replaceState(null, '', url);
    }
    void loadSessions(visibleQuery.current, true).catch(failure => setError(describeError(failure)));
  }, [loadSessions]);
  const newProjectSession = useCallback((cwd: string) => { setNewProject(cwd); setPanel('new'); }, []);
  const loadConversationHistory = useCallback(() => socket.current?.loadHistory() ?? Promise.resolve(), []);
  const pendingUi = Object.values(state.pendingUi)[0];
  const notices = state.extension.notifications.filter(item => !dismissedNotices.includes(str(item.id))).slice(-3);
  const nativeErrors = state.errors.filter(error => !dismissedErrors.includes(error) && !hasInlineModelError(error, state.messages));
  const selectedProject = session?.cwd || bootstrap?.defaultCwd || '';
  const retryOpening = () => {
    const target = openingFailure ?? openingTarget.current;
    if (target === 'bootstrap') { void initialize(); return; }
    if (!target || target.startsWith('file:')) return;
    openingRequest.current?.abort(); openingTarget.current = null;
    void openSession(target);
  };

  if (auth) return <main className="auth-page"><form className="auth-form" onSubmit={async e => { e.preventDefault(); setSending(true); setError(''); try { await api('/api/auth', { method: 'POST', json: { token } }); setToken(''); setAuth(false); await initialize(); } catch (failure) { setError(describeError(failure)); } finally { setSending(false); } }}><div className="brand-mark">π</div><h1>连接你的工作台</h1><p>输入此 pi-web 服务的访问令牌。</p><label className="form-field"><span>访问令牌</span><input autoFocus type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="current-password" required /></label>{error && <p className="inline-error" role="alert">{error}</p>}<button className="primary" disabled={sending || !token}>{sending ? '正在连接…' : '连接工作台'}</button></form></main>;

  return <div className="app-shell">
    <a className="skip-link" href="#composer">跳到输入框</a>
    {drawer && <button className="drawer-backdrop" aria-label="关闭会话菜单" onClick={() => setDrawer(false)} />}
    <aside className={`sidebar ${drawer ? 'sidebar-open' : ''}`} aria-label="项目与会话">
      <div className="sidebar-brand"><span className="brand-mark">π</span><strong>pi web</strong><button className="icon-button mobile-only" aria-label="关闭会话菜单" onClick={() => setDrawer(false)}><X size={19} /></button><span className="brand-caption">工作台</span></div>
      <button className="new-session-button" onClick={() => setPanel('new')}><Plus size={17} /><span>新会话</span><span className="shortcut" aria-hidden="true">{/(Mac|iPhone|iPad)/.test(navigator.platform) ? '⌘ N' : 'Ctrl N'}</span></button>
      <div className="sidebar-search" role="search"><Search size={15} aria-hidden="true" /><input ref={searchInput} value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索会话与项目" aria-label="搜索会话与项目" />{query ? <button className="sidebar-search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => { setQuery(''); searchInput.current?.focus(); }}><X size={14} /></button> : <kbd aria-hidden="true">{/(Mac|iPhone|iPad)/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>}</div>
      <SidebarProjects sessions={sessions} selectedId={sessionId} loading={loading} query={query} onOpen={resume} onNew={newProjectSession} onDeleted={handleDeleted} />
      <footer className="sidebar-footer"><button onClick={() => setPanel('settings')}><Settings size={16} /><span>设置</span></button><span className="sidebar-version">pi {bootstrap?.cliVersion || ''}</span></footer>
    </aside>

    <main className="workspace">
      <header className="workspace-header"><button className="icon-button mobile-only" aria-label="打开会话菜单" onClick={() => setDrawer(true)}><Menu size={21} /></button><div className="workspace-title"><div className="project-breadcrumb"><Folder size={14} /><span title={selectedProject}>{projectName(selectedProject) || '工作区'}</span>{session?.isolated && <span className="workspace-isolation" title={`修改保存在独立副本：${session.workspaceCwd}`}>旧工作副本</span>}<span className="breadcrumb-slash">/</span></div><h1>{session?.name || (session ? '新会话' : 'pi web')}</h1></div>
        <div className="header-actions">{session && <>{!loading && <Previews key={JSON.stringify([session.id, session.sessionFile, state.native.sessionFile, state.native.sessionId])} sessionId={session.id} sessionName={session.name} busy={state.busy || bashRunning} />}<button className="icon-button" title="会话树" aria-label="会话树" onClick={() => setPanel('tree')}><GitBranch size={17} /></button><button className="icon-button" title="会话信息与用量" aria-label="会话信息与用量" onClick={() => setPanel('info')}><Info size={17} /></button><div className="more-wrap" ref={moreWrap}><button className="icon-button" aria-label="更多会话操作" aria-expanded={more} onClick={() => setMore(!more)}><MoreHorizontal size={21} /></button>{more && <div className="more-menu"><button onClick={() => { setPanel('name'); setMore(false); }}>重命名会话</button><button onClick={() => { setPanel('fork'); setMore(false); }}>从消息创建分支</button><button onClick={() => { void runCommand({ type: 'clone' }); setMore(false); }}>克隆当前会话</button><a href={apiUrl(`/api/sessions/${encodeURIComponent(session.id)}/export`).href} download>导出 HTML</a><button onClick={async () => { setMore(false); try { await api(`/api/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' }); socket.current?.close(); selectedId.current = null; setSession(null); setState(createSessionState()); const url = new URL(location.href); url.searchParams.delete('session'); history.replaceState(null, '', url); void loadSessions(visibleQuery.current, true).catch(failure => setError(describeError(failure))); } catch (e) { setError(describeError(e)); } }}><LogOut size={14} />关闭运行会话</button></div>}</div></>}</div>
      </header>
      <RestartNotice />

      {session && connection !== 'connected' && <div className="connection-banner" role="status"><WifiOff size={15} /><span>{connection === 'connecting' ? '正在连接会话…' : '连接中断，已有内容已保留。正在重新连接…'}</span><button onClick={() => socket.current?.reconnect()}>重连</button></div>}
      {(error || openingFailure || nativeErrors.length > 0) && <div className="error-banner" role="alert"><AlertCircle size={16} /><span>{error || (openingFailure ? '暂时无法打开会话，请重试。' : formatModelError(nativeErrors[0]))}</span>{openingFailure && !loading && <button onClick={retryOpening}>重试打开</button>}<button aria-label="关闭错误提示" onClick={() => { setError(''); setOpeningFailure(null); setDismissedErrors(state.errors); }}><X size={16} /></button></div>}
      {stopNotice && stopNotice.id === sessionId && <div className="notice-banner" role="status"><Info size={15} /><span>{stopNotice.text}</span><button aria-label="关闭停止提示" onClick={() => setStopNotice(null)}><X size={15} /></button></div>}
      {notices.map(notice => <div className={`notice-banner notice-${str(notice.notifyType, 'info')}`} key={str(notice.id)} role="status"><Info size={15} /><span>{str(notice.message)}</span><button aria-label="关闭通知" onClick={() => setDismissedNotices(ids => [...ids, str(notice.id)])}><X size={15} /></button></div>)}

      {loading ? <div className="workspace-loading" role="status"><div className="skeleton-line short" /><div className="skeleton-line" /><div className="skeleton-line medium" /><span><LoaderCircle className="spinning" size={16} />{loadingMessage}</span>{openingTarget.current && !openingTarget.current.startsWith('file:') && <button onClick={retryOpening}>重新尝试</button>}</div> : session && (state.messages.length || Object.keys(state.bash).length || state.busy || bashRunning) ? <ReplyActionsContext.Provider value={replyActions}><SubagentActionsContext.Provider value={subagentActions}><Conversation key={session.id} state={state} sessionId={session.id} onLoadHistory={loadConversationHistory} /></SubagentActionsContext.Provider></ReplyActionsContext.Provider> : <div className="empty-workspace"><div className="empty-content"><span className="empty-mark">π</span><div className="empty-eyebrow">{session ? projectName(session.cwd) : '你的本地编程工作台'}</div><h2>{session ? '从这里继续构建。' : '打开项目，开始工作。'}</h2><p>{session ? '描述你要完成的事。pi 可以读取文件、运行命令，并保留完整的会话上下文。' : '新建一个会话，或从左侧恢复历史记录。你的文件和工具都在原来的工作目录中。'}</p>{session ? <div className="empty-shortcuts"><button onClick={() => { setDraft('先查看项目结构，说明主要模块及开发命令。'); composer.current?.focus(); }}><Folder size={16} />了解这个项目</button><button onClick={() => { setDraft('检查当前未提交的变更，指出需要注意的问题。'); composer.current?.focus(); }}><GitBranch size={16} />检查当前变更</button></div> : <button className="primary" onClick={() => setPanel('new')}><Plus size={17} />新建会话</button>}{selectedProject && <div className="empty-path"><Terminal size={13} /><code>{selectedProject}</code></div>}</div></div>}

      {session && <div className="composer-area">
        {Object.entries(state.extension.widgets).filter(([, widget]) => widget.placement === 'aboveEditor').map(([key, widget]) => <pre className="extension-widget" key={key}>{widget.lines.join('\n')}</pre>)}
        {(state.queue.steering.length > 0 || state.queue.followUp.length > 0) && <div className="queue-preview">{state.queue.steering.map((text, index) => <div key={`s${index}`}><span>介入</span><p>{splitAttachedFiles(text).text || '文件附件'}</p></div>)}{state.queue.followUp.map((text, index) => <div key={`f${index}`}><span>排队</span><p>{splitAttachedFiles(text).text || '文件附件'}</p></div>)}</div>}
        {!modelName && <div className="model-configuration"><span>先在原生 pi CLI 中配置供应商，然后选择模型。</span><button onClick={() => showModels()}>选择模型</button></div>}
        <div className={`composer ${connection !== 'connected' ? 'composer-offline' : ''}`} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = sending ? 'none' : 'copy'; } }} onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)); } }}>
          {commandMenu && <div className="command-menu" role="listbox" aria-label="斜杠命令">{matchingCommands.length ? matchingCommands.map((item, index) => <button type="button" role="option" aria-selected={index === commandIndex} className={index === commandIndex ? 'active' : ''} key={item.name} onMouseDown={e => e.preventDefault()} onClick={() => { setDraft(`/${item.name} `); composer.current?.focus(); }}><code>/{item.name}</code><span>{item.description}</span></button>) : <p>没有匹配命令</p>}<div className="command-menu-hint">↑ ↓ 选择 · Tab 补全 · Enter 执行</div></div>}
          {attachments.some(item => item.image) && !supportsImageInput(nativeModel) && <div className="model-configuration" role="status"><span>当前模型未声明支持图片，发送会被阻止；草稿和附件会保留。</span><button onClick={() => showModels()}>选择支持图片的模型</button></div>}
          <AttachmentDrafts items={attachments} disabled={sending} onRemove={attachmentDraft.remove} onRetry={attachmentDraft.retry} />
          <label className="sr-only" htmlFor="composer">给 pi 的消息</label><textarea id="composer" aria-label="消息" ref={composer} value={draft} rows={2} placeholder={state.busy ? '补充指令，介入当前任务或加入队列…' : '告诉 pi 你想做什么，输入 / 查看命令'} onChange={e => setDraft(e.target.value)} onKeyDown={composerKey} onPaste={e => { const images = Array.from(e.clipboardData.files); if (images.length) { e.preventDefault(); void addFiles(images); } }} />
          <div className="composer-toolbar"><input type="file" ref={fileInput} aria-label="选择附件" multiple hidden disabled={sending} onChange={e => { addFiles(Array.from(e.target.files || [])); e.currentTarget.value = ''; }} /><button className="icon-button attachment-button" title="添加文件或图片（支持拖放）" aria-label="添加附件" disabled={sending} onClick={() => fileInput.current?.click()}><Paperclip size={18} /></button><button className="model-picker" aria-label="选择模型" onClick={() => showModels()} title="选择模型"><span>{modelName || '选择模型'}</span><ChevronDown size={13} /></button><ThinkingPicker key={`thinking:${session.id}`} value={str(state.native.thinkingLevel)} levels={levels} levelMap={thinkingLevelMap} disabled={state.busy} onChange={level => runCommand({ type: 'set_thinking_level', level })} /><button type="button" className="thinking-trigger skills-trigger" title="技能管理：查看、启停与装配技能" aria-label="技能管理" onClick={() => setPanel('skills')}><Sparkles size={14} /><span className="thinking-trigger-label">技能</span></button><PromptPicker key={`prompts:${session.id}`} onInsert={content => {
            setDraft(previous => appendPromptShortcut(previous, content));
            requestAnimationFrame(() => { const input = composer.current; if (input) { input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length); } });
          }} onManage={() => setPanel('prompt-settings')} /><div className="send-controls">{state.busy && <select aria-label="运行中消息处理方式" className="send-mode" value={sendMode} onChange={e => setSendMode(e.target.value as 'steer' | 'followUp')}><option value="steer">介入</option><option value="followUp">排队</option></select>}{(state.busy || bashRunning || stopping) && <button className="stop-button" title={stopping ? '正在停止…' : '停止当前任务'} aria-label={stopping ? '正在停止' : '停止当前任务'} disabled={stopping} onClick={() => void stopTask()}>{stopping ? <LoaderCircle className="spinning" size={13} /> : <Square size={13} />}</button>}<span className="send-hint">↵ 发送</span><button className="send-button" aria-label={state.busy ? sendMode === 'steer' ? '发送介入消息' : '加入队列' : '发送消息'} disabled={sending || stopping || attachmentDraft.blocked || connection !== 'connected' || (!draft.trim() && !attachments.length)} onClick={() => void send()}>{sending ? <LoaderCircle className="spinning" size={17} /> : <ArrowUp size={18} />}</button></div></div>
          <div className="composer-status">
        {!loading && <ContextUsage compact key={JSON.stringify([session.id, state.native.sessionId])} state={state} disabled={state.busy || bashRunning || sending || connection !== 'connected'} onCompact={() => runCommand({ type: 'compact' })} />}
        <TurnTiming key={session.id} state={state} />{stopping && <span role="status">正在停止…</span>}<span className="composer-key-hint">Shift + Enter 换行</span><span className="composer-extension-status" title={Object.values(state.extension.status).join(' · ')}>{Object.values(state.extension.status).join(' · ')}</span>{state.busy && <span className="busy-caption"><span className="busy-dot" />{state.activity.compaction ? '压缩中' : state.activity.retry ? '重试中' : '运行中'}</span>}
          </div>
        </div>
        {Object.entries(state.extension.widgets).filter(([, widget]) => widget.placement === 'belowEditor').map(([key, widget]) => <pre className="extension-widget" key={key}>{widget.lines.join('\n')}</pre>)}
      </div>}
      <footer className={`workspace-footer${session ? ' has-session' : ''}`}><span className="footer-path" title={selectedProject}><Folder size={12} /><span>{selectedProject || '未选择工作目录'}</span></span><span>{session ? `${session.messageCount} 条消息` : '本地工作区'}</span><span className="connection-indicator"><span className={`connection-dot ${connection === 'connected' ? 'connected' : ''}`} />{session ? connection === 'connected' ? '已连接' : '未连接' : 'pi CLI'}</span></footer>
    </main>

    {!pendingUi && panel === 'new' && <NewSession defaultCwd={newProject ?? (selectedProject || bootstrap?.defaultCwd || '')} model={readLastModel() ?? undefined} onClose={() => { setPanel(null); setNewProject(null); }} onCreated={async id => { setPanel(null); setNewProject(null); void loadSessions(visibleQuery.current, true).catch(failure => setError(describeError(failure))); await openSession(id); }} />}
    {!pendingUi && panel === 'models' && session && <ModelPanel key={session.id} capabilities={capabilities} state={state} command={command} onClose={() => setPanel(null)} onChanged={() => void refresh()} initialQuery={modelQuery} />}
    {!pendingUi && (panel === 'info' || panel === 'tree' || panel === 'fork') && session && <SessionPanel session={session} command={command} tab={panel} onClose={() => setPanel(null)} onChanged={() => void refresh()} onDraft={setDraft} />}
    {(panel === 'settings' || panel === 'prompt-settings') && <SettingsPanel key={panel} onSoundChange={change => { if (change.on !== undefined) setSoundOn(change.on); if (change.style !== undefined) setSoundStyle(change.style); if (change.volume !== undefined) setSoundVolume(change.volume); }} initialTab={panel === 'prompt-settings' ? 'prompts' : 'general'} state={session ? state : undefined} session={session ?? undefined} command={command} onClose={() => setPanel(null)} onChanged={() => void refresh()} />}
    {!pendingUi && panel === 'skills' && <SkillsPanel onClose={() => setPanel(null)} />}
    {!pendingUi && panel === 'name' && session && <NameSession value={session.name} onClose={() => setPanel(null)} onSave={async name => { await command({ type: 'set_session_name', name }); void refresh(); setPanel(null); }} />}
    {pendingUi && <ExtensionDialog key={str(pendingUi.id)} request={pendingUi} command={command} />}
  </div>;
}

function NewSession({ defaultCwd, model, onClose, onCreated }: { defaultCwd: string; model?: ModelPreference; onClose: () => void; onCreated: (id: string) => void }) {
  const [cwd, setCwd] = useState(defaultCwd); const [name, setName] = useState(''); const [trust, setTrust] = useState(false); const [working, setWorking] = useState(false); const [error, setError] = useState('');
  const [creationId, setCreationId] = useState<string | null>(null);
  const [stage, setStage] = useState<SessionCreationProgress['stage']>('validating');
  // The initial project warms immediately; edited paths remain debounced so
  // typing a directory does not spawn a process for every intermediate value.
  useSessionPrewarm(cwd, !working && !trust, cwd.trim() === defaultCwd.trim() ? 0 : 400);
  useEffect(() => {
    if (!creationId || !working) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const progress = await api<SessionCreationProgress>(`/api/session-creations/${encodeURIComponent(creationId)}`, { signal: controller.signal });
        if (!controller.signal.aborted) setStage(progress.stage);
      } catch { /* The POST may not yet be registered; its response owns errors. */ }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 700);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [creationId, working]);
  const progressLabels: Record<SessionCreationProgress['stage'], string> = {
    validating: '正在检查项目目录…', preparing: '正在准备会话输出目录…',
    starting: '正在启动 Pi…', initializing: '正在加载模型与会话设置…', ready: '会话已就绪，正在打开…', failed: '创建失败',
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (working) return;
    const id = `creation-${createAttachmentId()}`;
    setWorking(true); setError(''); setStage('validating'); setCreationId(id);
    try {
      const response = await api<{ id: string }>('/api/sessions', { method: 'POST', json: { creationId: id, cwd: cwd.trim(), ...(name.trim() ? { name: name.trim() } : {}), ...(trust ? { trustProject: true } : {}), ...(model ? { model } : {}) } });
      onCreated(response.id);
    } catch (e) { setError(describeError(e)); setWorking(false); }
  };
  return <Dialog title="新建会话" onClose={() => { if (!working) onClose(); }}><form onSubmit={submit}><label className="form-field"><span>项目目录</span><input autoFocus required disabled={working} value={cwd} onChange={e => setCwd(e.target.value)} placeholder="/path/to/project" spellCheck={false} /><small>直接使用项目目录，不复制文件。修改项目代码会写入原项目；新生成的独立网页默认保存在本会话输出目录。</small></label><label className="form-field"><span>会话名称 <small>可选</small></span><input disabled={working} value={name} onChange={e => setName(e.target.value)} placeholder="这次准备做什么？" /></label><label className="checkbox-field"><input type="checkbox" disabled={working} checked={trust} onChange={e => setTrust(e.target.checked)} /><span>信任此项目，允许加载其 pi 扩展</span></label>{error && <p className="inline-error" role="alert"><AlertCircle size={15} />{error}</p>}{working && <p className="creation-progress" role="status" aria-live="polite">{progressLabels[stage]}</p>}<div className="dialog-actions"><button type="button" className="secondary" disabled={working} onClick={onClose}>取消</button><button className="primary" disabled={working || !cwd.trim()}>{working ? <LoaderCircle className="spinning" size={15} /> : <Plus size={16} />}{working ? '正在创建' : '创建会话'}</button></div></form></Dialog>;
}

function NameSession({ value, onClose, onSave }: { value: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(value); const [working, setWorking] = useState(false); const [error, setError] = useState('');
  return <Dialog title="重命名会话" onClose={onClose}><form onSubmit={async e => { e.preventDefault(); setWorking(true); try { await onSave(name.trim()); } catch (failure) { setError(describeError(failure)); setWorking(false); } }}><label className="form-field"><span>会话名称</span><input autoFocus required value={name} onChange={e => setName(e.target.value)} /></label>{error && <p className="inline-error">{error}</p>}<div className="dialog-actions"><button type="button" className="secondary" onClick={onClose}>取消</button><button className="primary" disabled={working || !name.trim()}>保存名称</button></div></form></Dialog>;
}
