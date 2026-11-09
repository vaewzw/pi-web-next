import { randomUUID } from 'node:crypto';
import { localTaskNoticeTracker } from './task-notifications.js';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, open, readFile, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR_NAME, getAgentDir, SessionManager, VERSION, type SessionInfo } from '@earendil-works/pi-coding-agent';
import { createSessionState, reduceSessionEvent, type JsonObject, type SessionState } from '../shared/session-state.js';
import type { AgentsDocument, AgentsDocumentScope, AgentsProfiles, Bootstrap, Capabilities, RestartStatus, SessionCreationProgress, Cursor, SessionDetail, SessionOpening, SessionMetadata, SessionSummary, StreamFrame } from '../shared/web-protocol.js';
import { windowSessionHistory } from '../shared/session-history.js';
import { compareSessionActivity } from '../shared/session-order.js';
import { IMAGE_INPUT_ERROR, supportsImageInput } from '../shared/model-input.js';
import { PreviewStore, previewEdits } from './previews.js';
import { WorkspaceStore } from './workspaces.js';
import { EventJournal, ReplayBudget } from './event-journal.js';
import { TranscriptCache } from './transcript-cache.js';
import { availableMemory, processRss } from './process-memory.js';
import { SessionFileIndex, sessionDirectories } from './session-file-index.js';
import { SkillStore } from './skills.js';
import { HttpError } from './errors.js';
import { PiRpcProcess, type PiRpcProcessOptions, type RpcCommand, type RpcResponse } from './rpc-process.js';
import { TurnTimingTracker } from './turn-timing.js';
import { ModelErrorStore } from './model-error-store.js';
import { readAgentsDocument, writeAgentsDocument } from './agents-document.js';
import { AgentsProfileStore } from './agents-profiles.js';
import { UploadStore } from './uploads.js';
import { attachFiles, MAX_ATTACHMENTS, splitAttachedFiles } from '../shared/attachments.js';

export { HttpError } from './errors.js';

interface SavedSession {
  id: string;
  cwd: string;
  name: string;
  sessionFile?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  trustProject?: true;
  previewIdentity?: string;
  projectCwd?: string;
  workspaceId?: string;
  sourceSessionFile?: string;
  workspaceExcluded?: string[];
  /** Auto title from the first user message, used when there is no explicit name. */
  title?: string;
  /** The name was chosen deliberately, so it is shown even when it matches the
   *  project folder name. Legacy records have no flag and keep the heuristic. */
  nameExplicit?: true;
}

interface LiveSession {
  saved: SavedSession;
  process: PiRpcProcess;
  state: SessionState;
  journal: EventJournal<SessionState, JsonObject>;
  capabilities: Capabilities;
  listeners: Set<(frame: StreamFrame) => void>;
  dialogs: Map<string, NodeJS.Timeout>;
  refresh?: Promise<void>;
  dead: boolean;
  summarySignature: string;
  epoch: string;
  /** While the pi process is still starting, nothing it reports is final: the
   *  resumed model and thinking level are corrected afterwards. Suppressing
   *  those frames keeps a reconnecting browser from briefly showing the wrong
   *  model. One snapshot is broadcast once startup settles. */
  hydrating: boolean;
  /** Last time a browser asked for this session; the idle reaper uses it. */
  lastUsedAt: number;
  timing: TurnTimingTracker;
  /** Thinking level the user wants for this session. pi resets thinking on
   *  every model switch and clamps it to `off` for non-reasoning models, so
   *  without this a round trip through such a model would lose the choice. */
  thinkingIntent?: string;
  /** A user stop may dispose an unresponsive RPC process without hiding its last snapshot. */
  manuallyStopped?: boolean;

}

export interface RegistryOptions {
  dataDir?: string;
  defaultCwd?: string;
  agentDir?: string;
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  processFactory?: (options: PiRpcProcessOptions) => PiRpcProcess;
  listNative?: () => Promise<SessionInfo[]>;
  /** Interval between file reconciliations; unchanged transcripts stay indexed. */
  sessionListCacheTtlMs?: number;
  /** Stop a pi process that has no browser attached and has been idle this long.
   *  Zero or negative disables reaping. */
  idleTimeoutMs?: number;
  /** LRU caps apply only to unwatched, settled processes, never active work. */
  idleSessionLimit?: number;
  warmProcessBudgetBytes?: number;
  minAvailableMemoryBytes?: number;
  processRss?: (pid: number | undefined) => number;
  availableMemory?: () => number;
  transcriptCacheBytes?: number;
  transcriptCacheEntries?: number;
  transcriptCacheTtlMs?: number;
  journalLimits?: { events: number; bytes: number };
  journalTotalBytes?: number;
  browserCache?: { bytes: number; entries: number; ttlMs: number };
  performanceMode?: string;
  stopGraceMs?: number;
  /** Idle lifetime since the last browser request; visible pages renew it. */
  prewarmTtlMs?: number;
  /** Maximum number of prewarmed pi processes held at once. */
  prewarmLimit?: number;
  /** Keep one process warm for the likely next project without a browser asking. */
  prewarmIdle?: boolean;
  onRestart?: () => Promise<void>;
  restartEnv?: NodeJS.ProcessEnv;
  restartInstruction?: string;
}

type CreationStage = SessionCreationProgress['stage'];
type CreationReporter = (stage: CreationStage) => void;

/** A pi process with no browser attached is expensive to keep: every session is
 *  a separate Node process holding its own model and history. */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
/** A prewarmed process costs a full pi process while it waits to be claimed.
 *  This bounds that cost when a browser opens the dialog and walks away. */
export const DEFAULT_PREWARM_TTL_MS = 10 * 60_000;
export const DEFAULT_PREWARM_LIMIT = 2;

/** A pi process started before its session exists. Spawning pi dominates session
 *  creation (seconds, against milliseconds for all of this server's own work), so
 *  it is started while the user is still filling in the new-session form.
 *
 *  The session id is allocated here rather than at claim time: the id determines
 *  the output directory, which is part of the appended system prompt and of the
 *  environment, so a process can only be adopted by the session whose id it was
 *  launched with. */
interface PrewarmedProcess {
  id: string;
  cwd: string;
  process: PiRpcProcess;
  /** Resolves when pi has answered its readiness probe. Claiming does not wait
   *  for it: an in-flight spawn is still worth adopting. */
  started: Promise<void>;
  /** Includes output preparation before the child has been spawned. */
  starting: boolean;
  failed: boolean;
  claimed: boolean;
  createdAt: number;
  expiry: NodeJS.Timeout;
  onExit: () => void;
}

export interface ModelPreference { provider: string; modelId: string }
export interface StopResult {
  stopped: true;
  forced: boolean;
  queuedMessages: { steering: string[]; followUp: string[] };
}

export interface CreateSessionInput {
  creationId?: string;
  cwd: string;
  name?: string;
  sessionPath?: string;
  trustProject?: boolean;
  model?: ModelPreference;
}

const COMMANDS = new Set([
  'prompt', 'steer', 'follow_up', 'abort', 'new_session', 'get_state', 'set_model', 'cycle_model',
  'get_available_models', 'set_thinking_level', 'cycle_thinking_level', 'get_available_thinking_levels',
  'set_steering_mode', 'set_follow_up_mode', 'compact', 'set_auto_compaction', 'set_auto_retry',
  'abort_retry', 'bash', 'abort_bash', 'get_session_stats', 'export_html', 'switch_session', 'fork',
  'clone', 'get_fork_messages', 'get_entries', 'get_tree', 'get_last_assistant_text', 'set_session_name',
  'get_messages', 'get_commands', 'extension_ui_response', 'web_subagent_stop',
]);
const READ_CAPABILITIES = new Set(['get_available_models', 'get_commands', 'get_available_thinking_levels']);
const RESET_COMMANDS = new Set(['new_session', 'switch_session', 'fork', 'clone']);
const MODEL_COMMANDS = new Set(['set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level']);
const MODEL_FIELDS = ['id', 'name', 'provider', 'api', 'reasoning', 'input', 'cost', 'contextWindow', 'maxTokens', 'thinkingLevels', 'thinkingLevelMap'];

function modelPreference(value: unknown): ModelPreference | undefined {
  if (!object(value)) return undefined;
  const { provider, modelId } = value;
  return typeof provider === 'string' && provider && typeof modelId === 'string' && modelId ? { provider, modelId } : undefined;
}
function object(value: unknown): value is JsonObject { return value !== null && typeof value === 'object' && !Array.isArray(value); }
/** Single-line, length-limited title derived from free text. */
function clipTitle(text: string): string {
  const attached = splitAttachedFiles(text);
  const line = (attached.text || attached.files.map(file => file.name).join('、')).replace(/\s+/g, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}
/** Title from the first user message's text content, if any. */
function titleFromMessages(messages: { message: JsonObject }[]): string {
  for (const { message } of messages) {
    if (message.role !== 'user') continue;
    const content = message.content;
    const text = typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter(object).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text as string).join(' ') : '';
    const title = clipTitle(text);
    if (title) return title;
  }
  return '';
}
/** A name the user typed is always meaningful, even when it repeats the project
 *  folder name. Older records have no such flag: they named every session after
 *  its folder, so a bare folder name there carries no information and is treated
 *  as "unnamed". */
function explicitName(name: string | undefined, cwd: string, chosen = false): string {
  const trimmed = name?.trim() ?? '';
  if (!trimmed || (!chosen && (trimmed === 'New session' || trimmed === path.basename(cwd)))) return '';
  return trimmed;
}
function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}
/** One-time legacy migration: read only the JSONL header, never full history. */
function sessionCreatedAt(file: unknown): string | undefined {
  if (typeof file !== 'string') return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(16 * 1024);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, size).toString('utf8').split(String.fromCharCode(10), 1)[0];
    const header: unknown = JSON.parse(line);
    return object(header) && header.type === 'session' ? timestamp(header.timestamp) : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function absolutePath(value: string): string {
  return path.resolve(value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
}
export type ProviderNames = (provider: string) => string | undefined;

const providerNameCache = new Map<string, { mtimeMs: number; names: Map<string, string> }>();
/** Display names from `<agentDir>/models.json` (`providers.<id>.name`), re-read only when the file changes. */
export function providerNamesFrom(agentDir: string): ProviderNames {
  const file = path.join(agentDir, 'models.json');
  let names = new Map<string, string>();
  try {
    const mtimeMs = statSync(file).mtimeMs;
    const cached = providerNameCache.get(file);
    if (cached && cached.mtimeMs === mtimeMs) names = cached.names;
    else {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const providers = object(parsed) && object(parsed.providers) ? parsed.providers : {};
      for (const [id, config] of Object.entries(providers)) {
        if (object(config) && typeof config.name === 'string' && config.name.trim()) names.set(id, config.name.trim());
      }
      providerNameCache.set(file, { mtimeMs, names });
    }
  } catch { /* missing or malformed models.json: fall back to provider ids */ }
  return (provider) => names.get(provider);
}

function safeModel(value: unknown, providerNames?: ProviderNames): JsonObject {
  if (!object(value)) return {};
  const model = Object.fromEntries(MODEL_FIELDS.filter((key) => Object.hasOwn(value, key)).map((key) => [key, structuredClone(value[key])]));
  const providerName = typeof model.provider === 'string' ? providerNames?.(model.provider) : undefined;
  return providerName ? { ...model, providerName } : model;
}

/** Copy only the browser-facing model projection; pi's own model is untouched. */
export function browserFrame(frame: JsonObject, providerNames?: ProviderNames): JsonObject {
  const copy = structuredClone(frame);
  if (copy.type !== 'response' || !object(copy.data)) return copy;
  if (copy.command === 'set_model') copy.data = safeModel(copy.data, providerNames);
  else if (copy.command === 'get_available_models' && Array.isArray(copy.data.models)) copy.data.models = copy.data.models.map((model) => safeModel(model, providerNames));
  else if ((copy.command === 'get_state' || copy.command === 'cycle_model') && object(copy.data.model)) copy.data.model = safeModel(copy.data.model, providerNames);
  return copy;
}

export class SessionRegistry {
  // Same name the sidebar shows; called lazily, after the constructor has filled `saved`.
  private readonly taskNotices = localTaskNoticeTracker((id) => {
    const saved = this.saved.get(id);
    return saved ? explicitName(saved.name, saved.cwd, saved.nameExplicit === true) || saved.title || '' : '';
  });
  readonly defaultCwd: string;
  private readonly dataDir: string;
  readonly uploads: UploadStore;
  private readonly indexPath: string;
  private readonly preferencesPath: string;
  private readonly previewStore: PreviewStore;
  private readonly modelErrors: ModelErrorStore;
  private readonly workspaces: WorkspaceStore;
  /** Global skill management for this server's pi installation. */
  readonly skills: SkillStore;
  private readonly saved = new Map<string, SavedSession>();
  private readonly live = new Map<string, LiveSession>();
  private readonly starting = new Map<string, Promise<LiveSession>>();
  private readonly stopRequests = new Map<string, Promise<StopResult>>();
  private readonly stopRevisions = new Map<string, number>();
  private readonly openingPaths = new Map<string, Promise<{ id: string }>>();
  private readonly subscriptions = new Map<string, Set<(frame: StreamFrame) => void>>();
  private readonly deletedPaths = new Set<string>();
  private readonly deleting = new Set<string>();
  private readonly deletingProjects = new Set<string>();
  private readonly creations = new Map<string, SessionCreationProgress>();
  /** Prewarmed processes by canonical project directory. */
  private readonly prewarmed = new Map<string, PrewarmedProcess>();
  /** A claimed prewarmed process, waiting for `startSession` to adopt it. */
  private readonly adopted = new Map<string, PrewarmedProcess>();
  /** New processes wait for file saves before loading their native context. */
  private readonly agentsDocumentUpdates = new Set<Promise<unknown>>();
  private readonly agentsProfileStore: AgentsProfileStore;
  private sessionListCache?: { sessions: SessionInfo[]; expiresAt: number };
  private sessionListScan?: { version: number; promise: Promise<SessionInfo[]> };
  private sessionListVersion = 0;
  private readonly sessionFiles = new SessionFileIndex();
  private readonly transcriptCache: TranscriptCache;
  private readonly replayBudget: ReplayBudget;
  private readonly idleSessionLimit: number;
  private readonly warmProcessBudgetBytes: number;
  private stopping = false;
  private saveTimer?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  private restartState: RestartStatus['state'] = 'idle';
  private restartError?: string;
  private idleSince?: number;
  private restartSealed = false;
  private inFlight = 0;
  private reapTimer?: NodeJS.Timeout;
  private readonly idleTimeoutMs: number;
  private readonly prewarmTtlMs: number;
  private readonly prewarmLimit: number;
  private readonly prewarmIdle: boolean;
  /** Last model a browser actually selected. Kept on the server so every new
   *  session and every browser inherits it, not just the one that chose it. */
  private lastModel?: ModelPreference;
  /** Project of the most recent creation. A browser that opens the app is far
   *  more likely to start another session here than anywhere else. */
  private lastProject?: string;


  constructor(private readonly options: RegistryOptions = {}) {
    this.options = { ...options, ...(options.agentDir ? { agentDir: absolutePath(options.agentDir) } : {}) };
    this.defaultCwd = absolutePath(options.defaultCwd ?? process.env.PI_WEB_DEFAULT_CWD ?? '/root/vibecoding');
    this.dataDir = absolutePath(options.dataDir ?? process.env.PI_WEB_DATA_DIR ?? '.data');
    this.uploads = new UploadStore(path.join(this.dataDir, 'uploads'));
    this.indexPath = path.join(this.dataDir, 'sessions.json');
    this.preferencesPath = path.join(this.dataDir, 'preferences.json');
    this.previewStore = new PreviewStore(path.join(this.dataDir, 'previews'));
    this.modelErrors = new ModelErrorStore(path.join(this.dataDir, 'model-errors'));
    this.workspaces = new WorkspaceStore(path.join(this.dataDir, 'workspaces'));
    this.skills = new SkillStore({ agentDir: this.options.agentDir, cwd: this.defaultCwd, recordPath: path.join(this.dataDir, 'skill-installs.json') });
    this.agentsProfileStore = new AgentsProfileStore(path.join(this.dataDir, 'agents-profiles'));
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.transcriptCache = new TranscriptCache(options.transcriptCacheBytes, options.transcriptCacheEntries, options.transcriptCacheTtlMs);
    this.replayBudget = new ReplayBudget(options.journalTotalBytes ?? 32 * 1024 * 1024);
    this.idleSessionLimit = options.idleSessionLimit ?? Infinity;
    this.warmProcessBudgetBytes = options.warmProcessBudgetBytes ?? Infinity;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.prewarmTtlMs = options.prewarmTtlMs ?? DEFAULT_PREWARM_TTL_MS;
    this.prewarmLimit = Math.max(0, options.prewarmLimit ?? DEFAULT_PREWARM_LIMIT);
    this.prewarmIdle = (options.prewarmIdle ?? true) && this.prewarmLimit > 0;
    if (this.idleTimeoutMs > 0 || this.idleSessionLimit < Infinity || this.warmProcessBudgetBytes < Infinity || options.minAvailableMemoryBytes) {
      const interval = this.idleTimeoutMs > 0 ? Math.max(5, Math.min(this.idleTimeoutMs / 2, 30_000)) : 30_000;
      this.reapTimer = setInterval(() => this.reapIdleSessions(), interval);
      this.reapTimer.unref();
    }
    if (existsSync(this.preferencesPath)) {
      try {
        const stored: unknown = JSON.parse(readFileSync(this.preferencesPath, 'utf8'));
        this.lastModel = object(stored) ? modelPreference(stored.model) : undefined;
      } catch { /* A corrupt preference file falls back to the native default. */ }
    }
    if (existsSync(this.indexPath)) {
      const index: unknown = JSON.parse(readFileSync(this.indexPath, 'utf8'));
      if (!object(index) || index.version !== 1 || !Array.isArray(index.sessions)) throw new Error('Unsupported pi-web session index.');
      if (Array.isArray(index.deletedPaths)) for (const value of index.deletedPaths) if (typeof value === 'string') this.deletedPaths.add(value);
      let migratedCreationDates = false;
      for (const item of index.sessions) {
        if (!object(item) || typeof item.id !== 'string' || typeof item.cwd !== 'string' || typeof item.name !== 'string') continue;
        if (typeof item.sessionFile === 'string' && this.deletedPaths.has(item.sessionFile)) continue;
        const persistedCreation = timestamp(item.createdAt);
        const createdAt = persistedCreation ?? sessionCreatedAt(item.sourceSessionFile) ?? sessionCreatedAt(item.sessionFile)
          ?? timestamp(item.updatedAt) ?? new Date(0).toISOString();
        if (!persistedCreation) migratedCreationDates = true;
        this.saved.set(item.id, {
          id: item.id, cwd: item.cwd, name: item.name,
          ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
          ...(item.nameExplicit === true ? { nameExplicit: true as const } : {}),
          createdAt,
          projectCwd: typeof item.projectCwd === 'string' ? item.projectCwd : undefined,
          workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : undefined,
          sourceSessionFile: typeof item.sourceSessionFile === 'string' ? item.sourceSessionFile : undefined,
          workspaceExcluded: Array.isArray(item.workspaceExcluded) ? item.workspaceExcluded.filter((v): v is string => typeof v === 'string') : [],
          previewIdentity: typeof item.previewIdentity === 'string' ? item.previewIdentity : randomUUID(),
          sessionFile: typeof item.sessionFile === 'string' ? item.sessionFile : undefined,
          updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
          messageCount: typeof item.messageCount === 'number' ? item.messageCount : 0,
          ...(item.trustProject === true ? { trustProject: true } : {}),
        });
      }
      if (migratedCreationDates) this.saveNow();
    }
  }

  restartStatus(): RestartStatus {
    return {
      supported: Boolean(this.options.onRestart), state: this.restartState,
      busySessions: new Set([...this.live.values()].filter(live => this.restartBusy(live)).map(live => live.saved.id).concat([...this.starting.keys()])).size,
      ...(this.restartError ? { error: this.restartError } : {}),
    };
  }

  requestRestart(): RestartStatus {
    if (!this.options.onRestart) throw new HttpError(503, 'Deferred restart is not configured.');
    if (this.stopping) throw new HttpError(503, 'The server is shutting down.');
    if (this.restartState === 'pending' || this.restartState === 'restarting') return this.restartStatus();
    this.restartState = 'pending';
    this.restartError = undefined;
    this.idleSince = undefined;
    // An idle spare process would only be orphaned by the service restart.
    this.disposeAllPrewarmed();
    this.scheduleRestartCheck();
    return this.restartStatus();
  }

  private async trackWork<T>(operation: () => Promise<T>, changesActivity = true): Promise<T> {
    if (this.stopping || this.restartSealed) throw new HttpError(503, 'The server is restarting. Retry after reconnecting.');
    this.inFlight++;
    if (changesActivity) this.idleSince = undefined;
    try { return await operation(); }
    finally { this.inFlight--; }
  }

  private restartBusy(live: LiveSession): boolean {
    if (live.dead) return false;
    const state = live.state;
    return state.busy || Object.values(state.activity).some(Boolean)
      || state.native.isStreaming === true || state.native.isCompacting === true
      || Number(state.native.pendingMessageCount ?? 0) > 0
      || state.queue.steering.length > 0 || state.queue.followUp.length > 0
      || Object.keys(state.pendingUi).length > 0
      || Object.values(state.tools).some(tool => tool.status === 'running')
      || Object.values(state.bash).some(task => task.status === 'running');
  }

  private restartIdle(): boolean {
    return !this.inFlight && !this.starting.size && !this.openingPaths.size
      && !this.deleting.size && !this.deletingProjects.size
      && ![...this.live.values()].some(live => this.restartBusy(live));
  }

  private scheduleRestartCheck(): void {
    if (this.stopping || this.restartState !== 'pending' || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.checkRestart();
    }, 250);
    this.restartTimer.unref();
  }

  private async checkRestart(): Promise<void> {
    if (this.stopping || this.restartState !== 'pending') return;
    if (!this.restartIdle()) this.idleSince = undefined;
    else if (this.idleSince === undefined) this.idleSince = Date.now();
    else if (Date.now() - this.idleSince >= 1000) {
      // Seal synchronously before the first await: no prompt, new process or
      // file mutation can slip between idle detection and native persistence.
      this.restartSealed = true;
      try {
        for (const live of this.live.values()) {
          if (live.dead) continue;
          await live.refresh;
          const messages = await live.process.request({ type: 'get_messages' });
          const state = await live.process.request({ type: 'get_state' });
          if (!messages.success || !state.success) throw new Error('无法确认 Pi 会话已保存。');
        }
        if (this.stopping) return;
        if (!this.restartIdle() || this.idleSince === undefined) {
          this.restartSealed = false;
          this.idleSince = undefined;
          this.scheduleRestartCheck();
          return;
        }
        await this.modelErrors.flush();
        this.saveNow();
        // Native agent_settled follows its transcript writes. Sync the files
        // after the RPC barrier so the final response survives service exit.
        const files = new Map<string, boolean>([[this.indexPath, false]]);
        for (const live of this.live.values()) {
          const file = live.saved.sessionFile;
          if (!file) continue;
          // Pi allocates the path before creating the transcript. Only a truly
          // empty session can safely omit it: even user-only content must not
          // be lost when the native writer has not persisted it yet.
          const optional = live.state.messages.length === 0 && live.saved.messageCount === 0;
          files.set(file, (files.get(file) ?? true) && optional);
        }
        const directories = new Set<string>();
        for (const [file, optional] of files) {
          const handle = await open(file, 'r').catch(error => {
            if (optional && error.code === 'ENOENT') return undefined;
            if (error.code === 'ENOENT' && file !== this.indexPath) throw new Error(`会话记录尚未持久化或已丢失，已取消重启以保留当前内容：${error.message}`);
            throw error;
          });
          if (!handle) continue;
          try { await handle.sync(); } finally { await handle.close(); }
          directories.add(path.dirname(file));
        }
        for (const directory of directories) {
          const handle = await open(directory, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
        if (this.stopping) return;
        if (!this.restartIdle() || this.idleSince === undefined) {
          this.restartSealed = false;
          this.idleSince = undefined;
          this.scheduleRestartCheck();
          return;
        }
        this.restartState = 'restarting';
        await this.options.onRestart!();
        return;
      } catch (error) {
        this.restartState = 'failed';
        this.restartError = error instanceof Error ? error.message : String(error);
        this.restartSealed = false;
        return;
      }
    }
    this.scheduleRestartCheck();
  }

  bootstrap(authRequired: boolean): Bootstrap {
    // A browser that just loaded the app is about to need a pi process. Start
    // one for the project it will most likely choose, without blocking this
    // response and without doing it for an unauthenticated caller.
    if (!authRequired && this.prewarmIdle) void this.prewarm(this.lastProject ?? this.defaultCwd).catch(() => {});
    return { version: '0.1.0', cliVersion: VERSION, defaultCwd: this.defaultCwd, authRequired,
      ...(!authRequired && this.options.browserCache ? { browserCache: this.options.browserCache } : {}) };
  }

  /** Resolve settings from metadata alone: opening this editor must not start Pi. */
  private async agentsDocumentLocation(scope: unknown, sessionId?: unknown): Promise<{ scope: AgentsDocumentScope; directory: string }> {
    if (scope !== 'global' && scope !== 'project') throw new HttpError(400, 'AGENTS.md scope 必须为 global 或 project。');
    let cwd = this.defaultCwd;
    if (sessionId !== undefined) {
      if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(sessionId)) throw new HttpError(400, '无效的会话 ID。');
      if (this.deleting.has(sessionId)) throw new HttpError(409, 'This conversation is being deleted.');
      let saved = this.saved.get(sessionId);
      if (!saved) {
        const native = (await this.sessionListIndex()).find(item => item.id === sessionId && !this.deletedPaths.has(item.path));
        if (!native) throw new HttpError(404, 'Session not found.');
        saved = [...this.saved.values()].find(item => item.sessionFile === native.path || item.sourceSessionFile === native.path);
        cwd = saved?.cwd ?? native.cwd;
      } else cwd = saved.cwd;
      if (saved && (this.deleting.has(saved.id) || this.deletingProjects.has(saved.projectCwd ?? saved.cwd))) throw new HttpError(409, 'This project is being removed.');
    }
    if (scope === 'project') {
      const directory = await this.resolveProject(cwd);
      if (this.deletingProjects.has(directory)) throw new HttpError(409, 'This project is being removed.');
      return { scope, directory };
    }
    return { scope, directory: this.nativeAgentDirectory(cwd) };
  }

  /** Match PiRpcProcess's effective environment, including relative paths. */
  private nativeAgentDirectory(cwd: string): string {
    const environment = { ...process.env, ...this.options.env, ...this.options.restartEnv };
    if (this.options.agentDir !== undefined) environment.PI_CODING_AGENT_DIR = this.options.agentDir;
    const home = environment.HOME || os.homedir();
    const configured = environment.PI_CODING_AGENT_DIR || path.join(home, CONFIG_DIR_NAME, 'agent');
    let expanded = configured === '~' ? home : configured.startsWith('~/') ? path.join(home, configured.slice(2)) : configured;
    if (expanded.startsWith('file://')) {
      try { expanded = fileURLToPath(expanded); }
      catch { throw new HttpError(400, 'Pi 的 agentDir 文件 URL 无效，请检查服务配置。'); }
    }
    return path.resolve(cwd, expanded);
  }

  agentsDocument(scope: unknown, sessionId?: unknown): Promise<AgentsDocument> {
    return this.trackWork(async () => {
      const location = await this.agentsDocumentLocation(scope, sessionId);
      return readAgentsDocument(location.scope, location.directory);
    }, false);
  }

  saveAgentsDocument(scope: unknown, sessionId: unknown, body: Record<string, unknown>): Promise<AgentsDocument> {
    const pending = this.trackWork(async () => {
      if (Object.keys(body).some(key => key !== 'content' && key !== 'revision')) throw new HttpError(400, 'AGENTS.md 保存请求只能包含 content 和 revision。');
      const location = await this.agentsDocumentLocation(scope, sessionId);
      return writeAgentsDocument(location.scope, location.directory, body.content, body.revision, file => {
        // Invalidate immediately after the atomic commit, even if a later fsync
        // or response fails. Running sessions retain their existing context.
        this.invalidateAgentsPrewarms(location.scope, path.dirname(file));
      });
    });
    this.agentsDocumentUpdates.add(pending);
    void pending.finally(() => this.agentsDocumentUpdates.delete(pending)).catch(() => {});
    return pending;
  }

  listAgentsProfiles(scope: unknown, sessionId?: unknown): Promise<AgentsProfiles> {
    return this.trackWork(async () => {
      const location = await this.agentsDocumentLocation(scope, sessionId);
      return this.agentsProfileStore.read(location.scope, location.directory);
    }, false);
  }

  mutateAgentsProfiles(scope: unknown, sessionId: unknown, body: Record<string, unknown>): Promise<AgentsProfiles> {
    const pending = this.trackWork(async () => {
      const location = await this.agentsDocumentLocation(scope, sessionId);
      return this.agentsProfileStore.mutate(location.scope, location.directory, body, file => {
        this.invalidateAgentsPrewarms(location.scope, path.dirname(file));
      });
    });
    // Profile activation, editing, and disabling share the same startup and
    // shutdown barrier as the legacy single-file editor.
    this.agentsDocumentUpdates.add(pending);
    void pending.finally(() => this.agentsDocumentUpdates.delete(pending)).catch(() => {});
    return pending;
  }

  private async waitForAgentsDocumentUpdates(): Promise<void> {
    while (this.agentsDocumentUpdates.size) await Promise.allSettled([...this.agentsDocumentUpdates]);
  }

  private invalidateAgentsPrewarms(scope: AgentsDocumentScope, directory: string): void {
    const affected = (cwd: string): boolean => {
      const relative = path.relative(directory, cwd);
      if (scope === 'global' || relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) return true;
      // A project can itself be Pi's agent directory, in which case its file is
      // also global context for sessions in unrelated working directories.
      try { return realpathSync(this.nativeAgentDirectory(cwd)) === directory; }
      catch { return false; }
    };
    for (const project of [...this.prewarmed.keys()]) if (affected(project)) this.disposePrewarm(project);
    for (const [id, entry] of this.adopted) {
      if (!affected(entry.cwd)) continue;
      this.adopted.delete(id);
      entry.failed = true;
      void entry.process.close().catch(() => {});
    }
  }

  private saveNow(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const temporary = `${this.indexPath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, sessions: [...this.saved.values()], deletedPaths: [...this.deletedPaths] }, null, 2), { mode: 0o600 });
    renameSync(temporary, this.indexPath);
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      // A timer callback has no caller to report to; a full disk or a
      // permission change must not take every live session down with it.
      try { this.saveNow(); }
      catch (error) {
        console.error(`[pi-web] Could not save the session index: ${error instanceof Error ? error.message : String(error)}`);
        this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.scheduleSave(); }, 5000);
        this.saveTimer.unref();
      }
    }, 150);
    this.saveTimer.unref();
  }

  private summary(saved: SavedSession): SessionSummary {
    const live = this.live.get(saved.id);
    return {
      id: saved.id, runtimeId: saved.id, name: explicitName(saved.name, saved.cwd, saved.nameExplicit === true) || saved.title || '', cwd: saved.projectCwd ?? saved.cwd,
      workspaceCwd: saved.cwd, isolated: Boolean(saved.workspaceId), workspaceExcluded: saved.workspaceExcluded ?? [],
      ...(!saved.workspaceId ? { outputCwd: this.outputDirectory(saved) } : {}),
      ...(saved.sessionFile ? { sessionFile: saved.sessionFile } : {}), createdAt: saved.createdAt, updatedAt: saved.updatedAt,
      messageCount: saved.messageCount, busy: live?.state.busy ?? false,
    };
  }

  private invalidateSessionList(): void {
    this.sessionListVersion++;
    this.sessionListCache = undefined;
  }

  private async scanSessionList(): Promise<SessionInfo[]> {
    // Keep the injected source for isolated integrations; production discovery
    // reconciles file metadata and reads only changed transcripts.
    const native = this.options.listNative ? [...await this.options.listNative()] : [];
    const directories = this.options.listNative ? [] : await sessionDirectories(
      path.join(this.options.agentDir ?? getAgentDir(), 'sessions'), Boolean(this.options.agentDir),
    );
    const managedDirectories = [...new Set([...this.saved.values()].map(item => item.sessionFile)
      .filter((file): file is string => Boolean(file?.startsWith(path.join(this.dataDir, 'transcripts') + path.sep)))
      .map(file => path.dirname(file)))];
    native.push(...await this.sessionFiles.refresh([...directories, ...managedDirectories]));
    return native;
  }

  private async sessionListIndex(): Promise<SessionInfo[]> {
    if (this.sessionListCache && Date.now() < this.sessionListCache.expiresAt) return this.sessionListCache.sessions;
    const version = this.sessionListVersion;
    let scan = this.sessionListScan;
    if (!scan || scan.version !== version) {
      scan = { version, promise: this.scanSessionList() };
      this.sessionListScan = scan;
    }
    try {
      const sessions = await scan.promise;
      // A mutation may finish while disk reads are pending. Neither cache nor
      // waiting callers may reuse that pre-mutation index.
      if (version !== this.sessionListVersion) return this.sessionListIndex();
      if (this.sessionListScan === scan) {
        this.sessionListCache = { sessions, expiresAt: Date.now() + Math.max(0, this.options.sessionListCacheTtlMs ?? 5000) };
      }
      return sessions;
    } catch (error) {
      if (version !== this.sessionListVersion) return this.sessionListIndex();
      throw error;
    } finally {
      if (this.sessionListScan === scan) this.sessionListScan = undefined;
    }
  }

  async list(query = ''): Promise<SessionSummary[]> {
    const native = await this.sessionListIndex();
    const byPath = new Map<string, SavedSession>();
    for (const item of this.saved.values()) {
      if (item.sessionFile) byPath.set(item.sessionFile, item);
      if (item.sourceSessionFile) byPath.set(item.sourceSessionFile, item);
    }
    const results = new Map<string, SessionSummary>();
    const searchable = new Map<string, string>();
    for (const session of native) {
      if (this.deletedPaths.has(session.path)) continue;
      const saved = byPath.get(session.path);
      const summary: SessionSummary = saved ? this.summary(saved) : {
        id: session.id, name: explicitName(session.name, session.cwd) || clipTitle(session.firstMessage),
        cwd: await this.projectDirectory(session.cwd), workspaceCwd: session.cwd, isolated: false, sessionFile: session.path, createdAt: session.created.toISOString(), updatedAt: session.modified.toISOString(), messageCount: session.messageCount, busy: false,
      };
      // The transcript's last message time is the real activity clock. Earlier
      // builds bumped updatedAt whenever a session was merely opened; repair
      // that so clicking a conversation never reorders the sidebar.
      if (saved && session.messageCount > 0 && !this.live.get(saved.id)?.state.busy) {
        const modified = session.modified.toISOString();
        if (saved.updatedAt !== modified) { saved.updatedAt = modified; this.scheduleSave(); }
        summary.updatedAt = modified;
      }
      if (saved && !this.live.has(saved.id)) {
        summary.messageCount = session.messageCount;
        summary.updatedAt = session.modified > new Date(summary.updatedAt) ? session.modified.toISOString() : summary.updatedAt;
        const name = explicitName(session.name, saved.cwd, saved.nameExplicit === true) || saved.title || clipTitle(session.firstMessage);
        if (name) summary.name = name;
      }
      results.set(summary.id, summary);
      searchable.set(summary.id, session.allMessagesText);
    }
    for (const item of this.saved.values()) if (!results.has(item.id)) results.set(item.id, this.summary(item));
    const needle = query.trim().toLocaleLowerCase();
    return [...results.values()]
      .filter((item) => !needle || `${item.name}\n${item.cwd}\n${searchable.get(item.id) ?? ''}`.toLocaleLowerCase().includes(needle))
      .sort(compareSessionActivity);
  }

  creationProgress(id: string): SessionCreationProgress {
    const progress = this.creations.get(id);
    if (!progress) throw new HttpError(404, 'Creation progress not found.');
    return { ...progress };
  }

  async create(input: CreateSessionInput): Promise<{ id: string }> {
    return this.trackWork(() => this.createWork(input), true);
  }

  private async createWork(input: CreateSessionInput): Promise<{ id: string }> {
    const id = input.creationId;
    if (id === undefined) return this.createUntracked(input);
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(id)) throw new HttpError(400, 'Invalid creation ID.');
    if (this.creations.has(id)) throw new HttpError(409, 'Creation ID already used.');
    if (this.creations.size >= 1000) throw new HttpError(429, 'Too many session creation requests.');
    this.creations.set(id, { stage: 'validating' });
    const report: CreationReporter = stage => { this.creations.set(id, { stage }); };
    try {
      const result = await this.createUntracked(input, report);
      report('ready');
      return result;
    } catch (error) { report('failed'); throw error; }
    finally { setTimeout(() => this.creations.delete(id), 60_000).unref(); }
  }

  private async createUntracked(input: CreateSessionInput, report?: CreationReporter): Promise<{ id: string }> {
    if (this.stopping) throw new HttpError(503, 'The server is shutting down.');
    if (typeof input.cwd !== 'string' || !input.cwd.trim()) throw new HttpError(400, 'A workspace directory is required.');
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200)) throw new HttpError(400, 'Session name must contain 1–200 characters.');
    if (input.trustProject !== undefined && typeof input.trustProject !== 'boolean') throw new HttpError(400, 'Invalid project trust choice.');
    if (input.model !== undefined && (!object(input.model) || typeof input.model.provider !== 'string' || !input.model.provider || typeof input.model.modelId !== 'string' || !input.model.modelId)) throw new HttpError(400, 'Invalid model preference.');
    let sessionFile: string | undefined;
    if (input.sessionPath !== undefined) {
      if (typeof input.sessionPath !== 'string' || !input.sessionPath.endsWith('.jsonl')) throw new HttpError(400, 'Choose a native .jsonl session file.');
      try { sessionFile = await realpath(absolutePath(input.sessionPath)); }
      catch { throw new HttpError(404, 'The session file was not found.'); }
      const existing = this.openingPaths.get(sessionFile);
      if (existing) return existing;
      const opening = this.createResolved(input, sessionFile, report);
      this.openingPaths.set(sessionFile, opening);
      try { return await opening; } finally { this.openingPaths.delete(sessionFile); }
    }
    return this.createResolved(input, undefined, report);
  }

  private async createResolved(input: CreateSessionInput, sessionFile?: string, report?: CreationReporter): Promise<{ id: string }> {
    let cwd: string;
    let createdAt = new Date().toISOString();
    // Opening a transcript is not activity; keep its last-message time so the
    // sidebar order does not change just because it was clicked.
    let updatedAt = createdAt;
    try {
      cwd = await realpath(absolutePath(input.cwd));
      if (!(await stat(cwd)).isDirectory()) throw new Error();
    } catch { throw new HttpError(400, 'The workspace directory does not exist.'); }
    if (this.deletingProjects.has(cwd)) throw new HttpError(409, 'This project is being removed.');
    if (sessionFile && this.deletedPaths.has(sessionFile)) throw new HttpError(410, 'This conversation was deleted from the workspace.');
    if (sessionFile) {
      const existing = [...this.saved.values()].find((item) => item.sessionFile === sessionFile || item.sourceSessionFile === sessionFile);
      if (existing) { await this.ensure(existing.id, report); return { id: existing.id }; }
      const native = (await SessionManager.listAll(path.dirname(sessionFile))).find((item) => item.path === sessionFile);
      if (!native) throw new HttpError(400, 'This is not a readable native pi session.');
      createdAt = native.created.toISOString();
      updatedAt = native.modified.toISOString();
      if (native.cwd) {
        try { cwd = await realpath(native.cwd); }
        catch { throw new HttpError(400, 'The original session workspace no longer exists.'); }
      }
    }
    const projectCwd = await this.projectDirectory(cwd);
    if (this.deletingProjects.has(projectCwd)) throw new HttpError(409, 'This project is being removed.');
    // A process prewarmed for this project was launched under a pre-allocated
    // session id; adopting it means this session must keep that id, because the
    // id determines the output directory baked into pi's system prompt.
    const prewarmed = sessionFile ? undefined : this.claimPrewarm(cwd, input);
    const saved: SavedSession = {
      id: prewarmed?.id ?? randomUUID(), previewIdentity: randomUUID(), cwd, projectCwd, name: input.name?.trim() ?? '',
      sessionFile, createdAt, updatedAt, messageCount: 0,
      ...(input.name?.trim() ? { nameExplicit: true as const } : {}),
      ...(input.trustProject === true ? { trustProject: true } : {}),
    };
    this.saved.set(saved.id, saved);
    if (prewarmed) this.adopted.set(saved.id, prewarmed);
    this.invalidateSessionList();
    this.saveNow();
    try {
      const live = await this.ensure(saved.id, report);
      // Opening an existing transcript keeps its own model. Only brand-new
      // native sessions inherit the last selected model, and a preference that
      // is no longer configured must not fail an otherwise valid creation —
      // the native default is a safe fallback.
      if (!sessionFile) {
        if (!this.lastModel) await this.seedModelPreference();
        const preferred = this.lastModel ?? modelPreference(input.model);
        if (preferred) await this.applyModel(live, preferred);
        // set_model resets thinking to pi's default; restore the high default.
        await this.applyDefaultThinking(live);
      }
      if (input.name && sessionFile) await this.command(saved.id, { type: 'set_session_name', name: input.name.trim() });
      this.updateSummary(live);
      this.saveNow();
      // Keep the next creation in this project fast too.
      this.lastProject = cwd;
      if (this.prewarmIdle) this.startPrewarm(cwd);
      return { id: saved.id };
    } catch (error) {
      const orphan = this.adopted.get(saved.id);
      if (orphan) { this.adopted.delete(saved.id); void orphan.process.close().catch(() => {}); }
      this.saved.delete(saved.id);
      this.invalidateSessionList();
      this.saveNow();
      throw error;
    }
  }

  /** Exact launch arguments for a session's pi process. A prewarmed process may
   *  only be adopted when its own options are identical, so this is the single
   *  definition used both when prewarming and when starting for real. */
  private processOptions(saved: Pick<SavedSession, 'id' | 'cwd' | 'workspaceId' | 'sessionFile' | 'trustProject'>): PiRpcProcessOptions {
    const outputDirectory = path.join(this.dataDir, 'outputs', saved.id);
    return {
      cwd: saved.cwd, agentDir: this.options.agentDir, cliPath: this.options.cliPath,
      env: { ...this.options.env, ...this.options.restartEnv, PI_WEB_TOKEN: undefined, PI_WEB_OUTPUT_DIR: saved.workspaceId ? saved.cwd : outputDirectory },
      appendSystemPrompt: [...(!saved.workspaceId ? [
        'Web workspace: the current working directory is the original project. Changes to existing project files apply directly to that project.',
        `For new standalone webpages, demos, and other generated deliverables, use this session's output directory: ${JSON.stringify(outputDirectory)}.`,
        'Keep each standalone webpage and its assets together in that directory. Do not use other sessions’ output directories. When the user explicitly requests editing project files, edit the original project instead.',
        'Use the write/edit tools for previewable HTML and text assets so the web UI can capture the result. PI_WEB_OUTPUT_DIR also contains the output directory path.',
      ] : []), ...(this.options.restartInstruction ? [this.options.restartInstruction] : [])].join('\n'),
      ...(saved.sessionFile && existsSync(saved.sessionFile) ? { sessionFile: saved.sessionFile } : {}),
      ...(saved.trustProject ? { approve: true } : {}),
    };
  }

  /** Resolve a browser-supplied project directory exactly as session creation does. */
  private async resolveProject(value: unknown): Promise<string> {
    if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'A workspace directory is required.');
    try {
      const cwd = await realpath(absolutePath(value));
      if (!(await stat(cwd)).isDirectory()) throw new Error();
      return cwd;
    } catch { throw new HttpError(400, 'The workspace directory does not exist.'); }
  }

  /** Start pi for a project before any session asks for it. Returns as soon as
   *  the spawn is under way; the caller is not made to wait for readiness. */
  async prewarm(cwd: string): Promise<{ prewarming: boolean }> {
    if (this.prewarmLimit === 0) return { prewarming: false };
    const project = await this.resolveProject(cwd);
    return { prewarming: this.startPrewarm(project) };
  }

  /** Drop a prewarmed process the browser no longer expects to use. */
  async releasePrewarm(cwd: string): Promise<{ released: boolean }> {
    let project: string;
    try { project = await realpath(absolutePath(typeof cwd === 'string' ? cwd : '')); }
    catch { return { released: false }; }
    const entry = this.prewarmed.get(project);
    if (!entry) return { released: false };
    this.disposePrewarm(project);
    return { released: true };
  }

  private startPrewarm(project: string): boolean {
    if (this.stopping || this.restartSealed || this.restartState === 'pending' || this.agentsDocumentUpdates.size) return false;
    if (this.deletingProjects.has(project)) return false;
    this.reapIdleSessions();
    if (this.memoryPressure()) return false;
    const existing = this.prewarmed.get(project);
    // Preparation may not have spawned a child yet. Keep that in-flight entry
    // too, otherwise simultaneous browser requests replace a healthy prewarm.
    if (existing && !existing.failed && (existing.process.usable || existing.starting)) {
      this.renewPrewarm(project, existing);
      return true;
    }
    if (existing) this.disposePrewarm(project);
    while (this.prewarmed.size >= this.prewarmLimit) {
      const oldest = [...this.prewarmed.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      this.disposePrewarm(oldest[0]);
    }
    // Reserve a conservative 256 MiB before starting a spare; real sessions
    // always take priority and are not refused by this speculative budget.
    if (this.warmProcessBytes() + 256 * 1024 * 1024 > this.warmProcessBudgetBytes) return false;
    const id = randomUUID();
    const options = this.processOptions({ id, cwd: project });
    const rpc = this.options.processFactory?.(options) ?? new PiRpcProcess(options);
    const entry = {
      id, cwd: project, process: rpc, starting: true, failed: false, claimed: false, createdAt: Date.now(),
    } as PrewarmedProcess;
    this.renewPrewarm(project, entry);
    entry.onExit = () => { entry.failed = true; };
    // The output directory must exist before pi runs in it, exactly as for a
    // real session start. Failing that is a failed prewarm, never an error
    // surfaced to the browser.
    entry.started = this.workspaces.prepareOutput(id).then(async () => {
      await this.waitForAgentsDocumentUpdates();
      if (entry.failed) throw new Error('The prewarmed process was disposed before starting.');
      await rpc.start();
    }).then(() => {
      entry.starting = false;
    }).catch(error => {
      entry.starting = false;
      entry.failed = true;
      throw error;
    });
    rpc.on('exit', entry.onExit);
    void entry.started.catch(() => {});
    this.prewarmed.set(project, entry);
    return true;
  }

  private renewPrewarm(project: string, entry: PrewarmedProcess): void {
    clearTimeout(entry.expiry);
    entry.expiry = setTimeout(() => this.disposePrewarm(project, entry), this.prewarmTtlMs);
    entry.expiry.unref();
  }

  /** `target` guards against a stale expiry timer disposing a newer entry. */
  private disposePrewarm(project: string, target?: PrewarmedProcess): void {
    const entry = this.prewarmed.get(project);
    if (!entry || (target && entry !== target)) return;
    this.prewarmed.delete(project);
    clearTimeout(entry.expiry);
    entry.process.off('exit', entry.onExit);
    if (entry.claimed) return;
    entry.failed = true;
    void entry.process.close().catch(() => {});
    // Nothing ever ran in this directory: it was created for a session that
    // will not exist. Leaving it behind would accumulate empty directories.
    // Preparation may still be creating it. Remove after readiness settles so
    // an expired entry cannot recreate an orphan directory behind the cleanup.
    void entry.started.catch(() => {}).then(() =>
      rm(path.join(this.dataDir, 'outputs', entry.id), { recursive: true, force: true })
    ).catch(() => {});
  }

  private disposeAllPrewarmed(): void {
    for (const project of [...this.prewarmed.keys()]) this.disposePrewarm(project);
  }

  /** Take over a prewarmed process for a brand-new session in the same project.
   *  A trusted project or an existing transcript changes pi's launch arguments,
   *  so those creations always spawn their own process. */
  private claimPrewarm(project: string, input: CreateSessionInput): PrewarmedProcess | undefined {
    if (input.trustProject === true || input.sessionPath !== undefined || this.agentsDocumentUpdates.size) return undefined;
    const entry = this.prewarmed.get(project);
    if (!entry || entry.failed || entry.claimed) return undefined;
    entry.claimed = true;
    this.disposePrewarm(project, entry);
    return entry;
  }

  private ensure(id: string, report?: CreationReporter): Promise<LiveSession> {
    if (this.stopping || this.restartSealed) return Promise.reject(new HttpError(503, 'The server is shutting down.'));
    if (this.deleting.has(id)) return Promise.reject(new HttpError(409, 'This conversation is being deleted.'));
    const starting = this.starting.get(id);
    if (starting) return starting;
    const live = this.live.get(id);
    if (live && !live.dead) { live.lastUsedAt = Date.now(); return Promise.resolve(live); }
    const saved = this.saved.get(id);
    if (!saved) return Promise.reject(new HttpError(404, 'Session not found.'));
    const promise = this.startSession(saved, report);
    this.starting.set(id, promise);
    void promise.finally(() => this.starting.delete(id)).catch(() => {});
    return promise;
  }

  private async projectDirectory(cwd: string): Promise<string> {
    const known = [...this.saved.values()].find(item => item.cwd === cwd && item.projectCwd);
    if (known?.projectCwd) return known.projectCwd;
    const relative = path.relative(this.workspaces.directory, cwd).split(path.sep);
    if (relative.length === 2 && relative[1] === 'workspace' && relative[0] !== '..') {
      const workspace = await this.workspaces.lookup(relative[0]);
      if (workspace && workspace.source !== cwd) return this.projectDirectory(workspace.source);
    }
    return cwd;
  }

  private outputDirectory(saved: SavedSession): string {
    return path.join(this.dataDir, 'outputs', saved.id);
  }

  private async prepareWorkspace(saved: SavedSession): Promise<void> {
    try {
      if (saved.workspaceId) {
        // Existing copies can contain user edits. Keep using them in place.
        const existing = await this.workspaces.lookup(saved.workspaceId);
        if (!existing || existing.directory !== saved.cwd) throw new Error('会话旧工作副本缺失，未改用原项目目录。');
      } else {
        // No source enumeration, dependency scan, copy, or transcript migration.
        await this.workspaces.prepareOutput(saved.id);
      }
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : '无法准备会话目录。');
    }
  }

  private async startSession(saved: SavedSession, report?: CreationReporter): Promise<LiveSession> {
    report?.('preparing');
    await this.prepareWorkspace(saved);
    await this.waitForAgentsDocumentUpdates();
    if (this.stopping || this.restartSealed) throw new HttpError(503, 'The server is shutting down.');
    report?.('starting');
    const processOptions = this.processOptions(saved);
    if (saved.sessionFile && !existsSync(saved.sessionFile) && saved.messageCount > 0) throw new HttpError(404, 'The session transcript no longer exists.');
    const adopted = this.adopted.get(saved.id);
    this.adopted.delete(saved.id);
    // A process that died between being claimed and being started is unusable;
    // its memoized start() would resolve without a running child.
    const reusable = adopted && !adopted.failed && (adopted.process.usable || adopted.starting)
      && JSON.stringify(this.processOptions({ id: adopted.id, cwd: adopted.cwd })) === JSON.stringify(processOptions)
      ? adopted : undefined;
    if (adopted && !reusable) void adopted.process.close().catch(() => {});
    const rpc = reusable?.process ?? this.options.processFactory?.(processOptions) ?? new PiRpcProcess(processOptions);
    const live = {
      saved, process: rpc, state: createSessionState(), capabilities: { models: [], commands: [], thinkingLevels: [] },
      listeners: this.subscriptions.get(saved.id) ?? new Set(), dialogs: new Map(), dead: false, summarySignature: '',
    } as unknown as LiveSession;
    live.journal = new EventJournal(live.state, (state, event) => live.state = reduceSessionEvent(state, event), this.options.journalLimits, this.replayBudget);
    live.timing = new TurnTimingTracker(() => live.state, event => this.append(live, event));
    live.epoch = live.journal.snapshot().cursor.epoch;
    live.hydrating = true;
    live.lastUsedAt = Date.now();
    this.subscriptions.set(saved.id, live.listeners);
    // Existing browser subscribers survive an explicit process restart. The
    // new epoch begins with an empty baseline, followed by native hydration.
    this.broadcast(live, live.journal.snapshot());
    rpc.on('frame', (frame: JsonObject) => this.onFrame(live, frame));
    rpc.on('exit', () => {
      live.journal.clearReplay();
      live.dead = true;
      live.hydrating = false;
      // A reaped or replaced process must not touch state now owned by a newer
      // one, nor announce an exit for a session that is running again.
      if (this.live.get(saved.id) !== live) return;
      live.timing.finish('process_exit');
      for (const timer of live.dialogs.values()) clearTimeout(timer);
      live.dialogs.clear();
      for (const id of Object.keys(live.state.pendingUi)) this.append(live, { type: 'extension_ui_response', id, cancelled: true });
      this.append(live, { type: 'agent_settled', web: true, reason: 'process_exit' });
      if (!live.manuallyStopped) this.broadcast(live, { type: 'error', error: 'The pi process has stopped. Reopen this session to resume.' });
      this.updateSummary(live);
      live.journal.clearReplay();
      if (!live.manuallyStopped) this.live.delete(saved.id);
    });
    // stderr is deliberately not exposed to browsers or printed: providers and
    // extensions may include authentication details in diagnostic output.
    this.live.set(saved.id, live);
    try {
      if (reusable) await reusable.started;
      else await rpc.start();
      report?.('initializing');
      if (!processOptions.sessionFile && saved.name) await rpc.request({ type: 'set_session_name', name: saved.name });
      await rpc.request({ type: 'get_messages' });
      await this.refresh(live, true);
      if (!processOptions.sessionFile) await this.applyDefaultThinking(live);
      else await this.restoreTranscriptModel(live, processOptions.sessionFile);
      this.updateSummary(live);
      // Startup is settled: release the withheld frames as one snapshot.
      live.hydrating = false;
      this.broadcast(live, live.journal.snapshot());
      this.broadcast(live, { type: 'session', session: this.summary(saved) });
      return live;
    } catch (error) {
      live.hydrating = false;
      await rpc.close();
      if (this.live.get(saved.id) === live && !live.manuallyStopped) this.live.delete(saved.id);
      throw error;
    }
  }

  private providerNames(): ProviderNames {
    return providerNamesFrom(this.options.agentDir ?? getAgentDir());
  }

  private onFrame(live: LiveSession, raw: JsonObject): void {
    if (live.dead || this.live.get(live.saved.id) !== live) return;
    if (raw.type !== 'response') this.idleSince = undefined;
    // Provider display names only apply to model data inside responses; avoid a
    // models.json stat per streamed token.
    const frame = this.modelErrors.enrich(live.saved.id, browserFrame(raw, raw.type === 'response' ? this.providerNames() : undefined),
      since => live.process.modelFailure(since));
    // Invalidate at persisted history boundaries, never on individual deltas.
    if (['message_end', 'agent_end', 'agent_settled', 'compaction_end', 'auto_compaction_end'].includes(String(frame.type))) this.invalidateSessionList();
    live.timing.observe(frame);
    if (frame.type === 'response' && frame.success === true && object(frame.data)) {
      if (frame.command === 'get_session_stats') {
        this.append(live, { type: 'context_usage', sessionId: frame.data.sessionId, usage: frame.data.contextUsage ?? null });
      }
      if (RESET_COMMANDS.has(String(frame.command)) && frame.data.cancelled === false) {
        live.saved.sessionFile = undefined;
        live.saved.previewIdentity = randomUUID();
        live.saved.name = '';
        live.saved.nameExplicit = undefined;
        live.saved.title = undefined;
        live.saved.updatedAt = new Date().toISOString();
      }
      if (frame.command === 'get_available_models') live.capabilities.models = Array.isArray(frame.data.models) ? frame.data.models as JsonObject[] : [];
      else if (frame.command === 'get_commands') live.capabilities.commands = Array.isArray(frame.data.commands) ? frame.data.commands as JsonObject[] : [];
      else if (frame.command === 'get_available_thinking_levels') live.capabilities.thinkingLevels = Array.isArray(frame.data.levels) ? frame.data.levels.filter((level): level is string => typeof level === 'string') : [];
    }
    // Large capability and tree reads are HTTP results, not token-stream events.
    if (frame.type === 'response' && (READ_CAPABILITIES.has(String(frame.command)) || ['get_entries', 'get_tree', 'get_fork_messages', 'export_html', 'get_session_stats'].includes(String(frame.command)))) return;
    this.append(live, frame);
    if (frame.type === 'tool_execution_end' && frame.isError !== true && typeof frame.toolCallId === 'string') {
      const tool = live.state.tools[frame.toolCallId];
      if (tool && object(tool.args)) {
        const identity = this.previewIdentity(live.saved);
        try {
          if (typeof tool.args.path === 'string') {
            if (tool.toolName === 'write' && typeof tool.args.content === 'string') this.previewStore.capture(live.saved.id, identity, live.saved.cwd, tool.args.path, tool.args.content, live.saved.workspaceId ? true : this.outputDirectory(live.saved));
            else if (tool.toolName === 'edit') this.previewStore.edit(live.saved.id, identity, live.saved.cwd, tool.args.path, previewEdits(tool.args), live.saved.workspaceId ? true : this.outputDirectory(live.saved));
          }
        } catch { /* Preview failures must never interrupt the native agent. */ }
      }
    }
    if (frame.type === 'extension_ui_request' && typeof frame.id === 'string' && typeof frame.timeout === 'number' && frame.timeout >= 0 && Object.hasOwn(live.state.pendingUi, frame.id)) {
      const id = frame.id;
      clearTimeout(live.dialogs.get(id));
      const timer = setTimeout(() => {
        live.dialogs.delete(id);
        // Pi owns the timeout and its default answer. Only clear the browser's
        // pending dialog; do not send a second answer to the already-resolved UI.
        this.append(live, { type: 'extension_ui_response', id, cancelled: true });
      }, Math.min(frame.timeout, 2_147_483_647));
      timer.unref();
      live.dialogs.set(id, timer);
    }
    if (frame.type === 'agent_settled' && !live.dead) queueMicrotask(() => {
      void this.refresh(live, false).catch(() => {});
    });
    // These are message boundaries, not token deltas. Pi alone estimates the
    // active branch, including cache usage and its latest compaction boundary.
    if (['message_end', 'turn_end', 'compaction_end', 'auto_compaction_end'].includes(String(frame.type)) && !live.dead) queueMicrotask(() => {
      if (!live.dead) void live.process.request({ type: 'get_session_stats' }).catch(() => {});
    });
  }

  private append(live: LiveSession, event: JsonObject): void {
    const added = live.journal.append(event);
    if (!live.hydrating) this.taskNotices?.observe(live.saved.id, event);
    this.broadcast(live, { type: 'event', ...added, epoch: live.epoch });
    // A token delta cannot change name, title, file or message count, and the
    // last-active clock is refreshed at the next message boundary. Skipping it
    // saves a summary serialization per token.
    if (event.type !== 'message_update') this.updateSummary(live);
  }

  private updateSummary(live: LiveSession): void {
    const native = live.state.native;
    const saved = live.saved;
    if (typeof native.sessionName === 'string' && native.sessionName.trim()) saved.name = native.sessionName;
    if (!saved.title) { const title = titleFromMessages(live.state.messages); if (title) saved.title = title; }
    if (typeof native.sessionFile === 'string') saved.sessionFile = native.sessionFile;
    const count = live.state.messages.length;
    saved.messageCount = count;
    // Only real turns count as activity. Hydrating a reopened session changes
    // the message count (0 -> N) without anything new happening.
    if (live.state.busy) saved.updatedAt = new Date().toISOString();
    const summary = this.summary(saved);
    // Avoid a second sidebar frame for every text delta merely because the
    // last-active clock advanced; lifecycle/name/count changes update it.
    const signature = JSON.stringify({ ...summary, updatedAt: '' });
    if (signature !== live.summarySignature) {
      live.summarySignature = signature;
      this.invalidateSessionList();
      this.broadcast(live, { type: 'session', session: summary });
      this.scheduleSave();
    }
  }

  private broadcast(live: LiveSession, frame: StreamFrame): void {
    // A process that is still starting reports pi's configured default model
    // before the resumed one is known. Those frames are journaled for exact
    // cursors but withheld from browsers until one authoritative snapshot.
    if (live.hydrating) return;
    for (const listener of live.listeners) {
      try { listener(frame); } catch { live.listeners.delete(listener); }
    }
  }

  private refresh(live: LiveSession, all: boolean): Promise<void> {
    if (live.refresh) return live.refresh.then(() => all ? this.refresh(live, true) : undefined);
    const promise = (async () => {
      await live.process.request({ type: 'get_state' });
      await live.process.request({ type: 'get_session_stats' });
      await live.process.request({ type: 'get_available_thinking_levels' });
      if (all) await Promise.all([
        live.process.request({ type: 'get_available_models' }), live.process.request({ type: 'get_commands' }),
      ]);
    })();
    live.refresh = promise;
    void promise.finally(() => { if (live.refresh === promise) live.refresh = undefined; }).catch(() => {});
    return promise;
  }

  async detail(id: string): Promise<SessionDetail> {
    return this.trackWork(() => this.detailWork(id), false);
  }

  async opening(id: string, limit: number, cursor?: Cursor): Promise<SessionOpening> {
    return this.trackWork(async () => {
      const stopped = this.live.get(id);
      const preview = stopped?.manuallyStopped ? undefined : this.transcriptPreview(id, limit);
      if (preview) return preview;
      const live = stopped?.manuallyStopped ? stopped : await this.ensure(id);
      if (!live.dead) void this.refresh(live, false).catch(() => {});
      return {
        session: this.summary(live.saved), capabilities: structuredClone(live.capabilities),
        snapshot: live.journal.catchUp(cursor, state => windowSessionHistory(state, limit)),
      };
    }, false);
  }

  /** Restarting pi for an idle session takes seconds. Its transcript is already
   *  on disk, so show that immediately while pi starts in the background. The
   *  preview epoch never matches a live journal: the stream subscription waits
   *  for startup and replaces this with the authoritative snapshot. */
  private transcriptPreview(id: string, limit: number): SessionOpening | undefined {
    const current = this.live.get(id);
    if ((current && !current.dead) || this.starting.has(id) || this.stopping || this.restartSealed || this.deleting.has(id)) return;
    const saved = this.saved.get(id);
    if (!saved?.sessionFile || !existsSync(saved.sessionFile)) return;
    let state: SessionState;
    try {
      const { context } = this.transcriptCache.read(saved.sessionFile);
      // Enrichment must never mutate the cached native context.
      const preview = { messages: structuredClone(context.messages) as unknown[] };
      this.modelErrors.enrich(saved.id, preview, () => undefined);
      state = createSessionState(preview.messages, {
        sessionFile: saved.sessionFile, thinkingLevel: context.thinkingLevel,
        ...(context.model ? { model: { provider: context.model.provider, id: context.model.modelId } } : {}),
      });
    } catch { return; }
    void this.ensure(id).catch(() => { /* The stream subscription reports startup failures. */ });
    return {
      session: this.summary(saved), capabilities: { models: [], commands: [], thinkingLevels: [] }, preview: true,
      snapshot: { type: 'snapshot', cursor: { epoch: `preview-${randomUUID()}`, sequence: 0 }, state: windowSessionHistory(state, limit) },
    };
  }

  async metadata(id: string): Promise<SessionMetadata> {
    return this.trackWork(async () => {
      const stopped = this.live.get(id);
      const live = stopped?.manuallyStopped ? stopped : await this.ensure(id);
      if (!live.dead) await this.refresh(live, false);
      return { session: this.summary(live.saved), capabilities: structuredClone(live.capabilities) };
    }, false);
  }

  private async detailWork(id: string): Promise<SessionDetail> {
    const stopped = this.live.get(id);
    const live = stopped?.manuallyStopped ? stopped : await this.ensure(id);
    // The journal is already authoritative. Slow auxiliary RPC reads must not
    // prevent opening history or reaching the stop button during a live task.
    if (!live.dead) void this.refresh(live, false).catch(() => {});
    return { session: this.summary(live.saved), snapshot: live.journal.snapshot(), capabilities: structuredClone(live.capabilities) };
  }

  stop(id: string): Promise<StopResult> {
    const pending = this.stopRequests.get(id);
    if (pending) return pending;
    this.stopRevisions.set(id, (this.stopRevisions.get(id) ?? 0) + 1);
    const work = this.trackWork(() => this.stopWork(id));
    this.stopRequests.set(id, work);
    void work.finally(() => { if (this.stopRequests.get(id) === work) this.stopRequests.delete(id); }).catch(() => {});
    return work;
  }

  private async stopWork(id: string): Promise<StopResult> {
    if (!this.saved.has(id)) throw new HttpError(404, 'Session not found.');
    const live = this.live.get(id);
    const queuedMessages = structuredClone(live?.state.queue ?? { steering: [], followUp: [] });
    // Stopping an idle/reaped session must never start a new native process.
    if (!live || live.dead) return { stopped: true, forced: false, queuedMessages };
    live.timing.requestStop();
    this.taskNotices?.requestStop(id);
    for (const dialog of Object.keys(live.state.pendingUi)) {
      const response = { type: 'extension_ui_response', id: dialog, cancelled: true };
      try { live.process.send(response); } catch { /* Disposal below also cancels dialogs. */ }
      clearTimeout(live.dialogs.get(dialog)); live.dialogs.delete(dialog);
      this.append(live, response);
    }
    const requiresDisposal = live.state.activity.compaction || live.state.activity.summarization
      || live.state.native.isCompacting === true || queuedMessages.steering.length > 0 || queuedMessages.followUp.length > 0;
    // RPC has no cancel-compaction or clear-queue command. Avoid waiting five
    // seconds while pi starts consuming follow-ups the user just asked to stop.
    const grace = Math.min(this.options.stopGraceMs ?? 5000, requiresDisposal ? 250 : Infinity);
    let timer: NodeJS.Timeout | undefined;
    let observe: (() => void) | undefined;
    const settled = new Promise<boolean>(resolve => {
      observe = () => { if (!requiresDisposal && !this.restartBusy(live)) resolve(true); };
      live.process.on('frame', observe);
      timer = setTimeout(() => resolve(false), grace);
    });
    // Both commands are needed: !bash has a separate abort controller. Pi's
    // generic abort does not cancel compaction, summaries or queued follow-ups.
    const aborts = Promise.allSettled([
      live.process.request({ type: 'abort' }, grace),
      live.process.request({ type: 'abort_bash' }, grace),
    ]);
    void aborts.then(() => observe?.());
    let graceful: boolean;
    try { graceful = await settled; }
    finally { clearTimeout(timer); if (observe) live.process.off('frame', observe); }
    if (graceful) return { stopped: true, forced: false, queuedMessages };
    // An explicit stop authorizes ending this session's process, never the web
    // service. Give native abort a chance to persist message_end before SIGTERM.
    live.manuallyStopped = true;
    await live.process.close();
    live.dead = true;
    live.hydrating = false;
    live.timing.finish('stopped');
    this.append(live, { type: 'web_stopped' });
    this.updateSummary(live);
    this.saveNow();
    return { stopped: true, forced: true, queuedMessages };
  }

  async upload(id: string, name: string, mimeType: string, chunks: AsyncIterable<Uint8Array>) {
    return this.trackWork(async () => {
      if (!this.saved.has(id)) throw new HttpError(404, 'Session not found.');
      if (this.deleting.has(id)) throw new HttpError(409, 'This conversation is being deleted.');
      return this.uploads.save(id, name, mimeType, chunks);
    }, true);
  }

  async command(id: string, command: RpcCommand): Promise<RpcResponse> {
    return this.trackWork(() => this.commandWork(id, command), !String(command?.type).startsWith('get_'));
  }

  private async commandWork(id: string, command: RpcCommand): Promise<RpcResponse> {
    if (!object(command) || typeof command.type !== 'string' || !COMMANDS.has(command.type)) throw new HttpError(400, 'Unknown pi RPC command.');
    if (this.stopRequests.has(id)) throw new HttpError(409, '当前任务正在停止，请稍后重试。');
    const stopRevision = this.stopRevisions.get(id) ?? 0;
    const live = await this.ensure(id);
    if (this.stopRequests.has(id) || stopRevision !== (this.stopRevisions.get(id) ?? 0)) throw new HttpError(409, '请求已随停止操作取消，请重新发送。');
    if (command.type === 'web_subagent_stop') {
      if (typeof command.taskId !== 'string' || !/^[a-f0-9-]{36}$/.test(command.taskId)) throw new HttpError(400, '子代理任务 ID 无效。');
      const task = Object.values(live.state.tools).flatMap(tool => {
        const details = object(tool.result) ? tool.result.details : undefined;
        return tool.status === 'running' && object(details) && details.kind === 'pi-web-subagents-v1' && Array.isArray(details.tasks) ? details.tasks : [];
      }).find(task => object(task) && task.id === command.taskId);
      if (!live.state.busy || !object(task) || !['queued', 'running'].includes(String(task.status))) throw new HttpError(409, '子代理已结束或不属于当前会话。');
      if (!live.capabilities.commands.some(item => item.name === 'web-subagent-stop' && item.source === 'extension')) throw new HttpError(409, '当前会话尚未加载子代理扩展，请重新打开会话。');
      // Extension commands execute immediately even while the parent's tool is running.
      // Bypass normal prompt timing: stopping a child is not a new user turn.
      return live.process.request({ type: 'prompt', message: `/web-subagent-stop ${command.taskId}` }, 5000);
    }
    if (command.type === 'extension_ui_response') {
      if (typeof command.id !== 'string' || !Object.hasOwn(live.state.pendingUi, command.id)) throw new HttpError(409, 'This extension dialog has already closed.');
      if (command.cancelled !== true && typeof command.value !== 'string' && typeof command.confirmed !== 'boolean') throw new HttpError(400, 'Invalid extension dialog response.');
      live.process.send(command);
      clearTimeout(live.dialogs.get(command.id));
      live.dialogs.delete(command.id);
      this.append(live, command);
      return { type: 'response', command: command.type, id: command.id, success: true, data: { webAcknowledged: true } };
    }
    if (command.type === 'switch_session') {
      if (typeof command.sessionPath !== 'string') throw new HttpError(400, 'A native session path is required.');
      const target = await realpath(absolutePath(command.sessionPath)).catch(() => { throw new HttpError(404, 'Session file not found.'); });
      if ([...this.saved.values()].some((other) => other.id !== id && other.sessionFile === target)) throw new HttpError(409, 'That session is already registered. Reopen it from the session list.');
      if (this.openingPaths.has(target)) throw new HttpError(409, 'That session is already being opened.');
      let resolveOpening!: (value: { id: string }) => void;
      let rejectOpening!: (error: unknown) => void;
      const reservation = new Promise<{ id: string }>((resolve, reject) => { resolveOpening = resolve; rejectOpening = reject; });
      void reservation.catch(() => {});
      this.openingPaths.set(target, reservation);
      try {
        const forked = SessionManager.forkFrom(target, live.saved.cwd, path.join(this.dataDir, 'transcripts', live.saved.id));
        const isolatedTarget = forked.getSessionFile();
        if (!isolatedTarget) throw new HttpError(409, '无法将历史记录关联到当前工作目录。');
        const response = await this.executeNative(live, { ...command, sessionPath: isolatedTarget });
        if (response.success && response.data?.cancelled === false) { live.saved.sourceSessionFile = target; this.saveNow(); resolveOpening({ id }); }
        else rejectOpening(new HttpError(409, response.error || 'The session switch was cancelled.'));
        return response;
      } catch (error) { rejectOpening(error); throw error; }
      finally { if (this.openingPaths.get(target) === reservation) this.openingPaths.delete(target); }
    }
    if (['prompt', 'steer', 'follow_up'].includes(command.type) && command.images !== undefined) {
      if (!Array.isArray(command.images)) throw new HttpError(400, '图片附件必须使用 images 数组。');
      if (command.images.length) {
        // Ask the native process, not cached browser/catalogue metadata: another
        // tab or the model watcher may have changed the selected capability.
        const response = await live.process.request({ type: 'get_state' });
        if (this.stopRequests.has(id) || stopRevision !== (this.stopRevisions.get(id) ?? 0)) throw new HttpError(409, '请求已随停止操作取消，请重新发送。');
        if (!supportsImageInput(response.data?.model)) throw new HttpError(400, IMAGE_INPUT_ERROR);
      }
    }
    if (command.attachmentIds !== undefined) {
      const { attachmentIds, ...native } = command;
      if (!['prompt', 'steer', 'follow_up'].includes(command.type) || !Array.isArray(attachmentIds)
        || attachmentIds.length > MAX_ATTACHMENTS || !attachmentIds.every(value => typeof value === 'string')) {
        throw new HttpError(400, '文件附件参数无效。');
      }
      const files = await Promise.all(attachmentIds.map(fileId => this.uploads.get(fileId, id)));
      if (this.stopRequests.has(id) || stopRevision !== (this.stopRevisions.get(id) ?? 0)) throw new HttpError(409, '请求已随停止操作取消，请重新发送。');
      command = { ...native, message: attachFiles(typeof command.message === 'string' ? command.message : '', files) } as RpcCommand;
    }
    // A message the user sends is new intent: give it a fresh continue budget.
    return this.executeNative(live, command);
  }

  /** New sessions default to high reasoning. Idempotent so it can be re-run
   *  after a model switch, which makes pi reset the level to its configured default. */
  private async applyDefaultThinking(live: LiveSession): Promise<void> {
    live.thinkingIntent = 'high';
    if (!live.capabilities.thinkingLevels.includes('high')) return;
    if (live.state.native.thinkingLevel === 'high') return;
    await live.process.request({ type: 'set_thinking_level', level: 'high' });
    await live.process.request({ type: 'get_state' });
  }

  /** Best-effort native model switch. A model that is no longer configured
   *  (or has no auth) leaves the session on the native default instead of
   *  turning session creation or /new into a failure. */
  private async applyModel(live: LiveSession, preference: ModelPreference): Promise<boolean> {
    const current = live.state.native.model;
    if (object(current) && current.provider === preference.provider && current.id === preference.modelId) { this.rememberModel(preference); return true; }
    let response: RpcResponse;
    try { response = await live.process.request({ type: 'set_model', provider: preference.provider, modelId: preference.modelId }); }
    catch { return false; }
    if (!response.success) return false;
    this.rememberModel(preference);
    await this.refresh(live, true);
    this.updateSummary(live);
    this.scheduleSave();
    return true;
  }

  private rememberModel(preference: ModelPreference): void {
    if (this.lastModel?.provider === preference.provider && this.lastModel.modelId === preference.modelId) return;
    this.lastModel = preference;
    try { writeFileSync(this.preferencesPath, JSON.stringify({ model: preference }, null, 2), { mode: 0o600 }); }
    catch { /* Preference persistence must never break a session operation. */ }
  }

  /** One-time migration: on a server that predates the preference file, adopt the
   *  model of the most recently used transcript so the very next new session
   *  matches the last session instead of pi's configured default. */
  private async seedModelPreference(): Promise<void> {
    if (this.lastModel) return;
    let recent: SavedSession | undefined;
    for (const saved of this.saved.values()) {
      const file = saved.sessionFile;
      if (!file) continue;
      if (!recent || Date.parse(saved.updatedAt) > Date.parse(recent.updatedAt)) recent = saved;
    }
    if (!recent?.sessionFile) return;
    let tail: ModelPreference | undefined;
    try {
      for (const line of (await readFile(recent.sessionFile, 'utf8')).split('\n')) {
        if (!line.includes('"model_change"')) continue;
        try {
          const entry: unknown = JSON.parse(line);
          if (object(entry) && entry.type === 'model_change') tail = modelPreference({ provider: entry.provider, modelId: entry.modelId }) ?? tail;
        } catch { /* Ignore malformed trailing lines. */ }
      }
    } catch { return; }
    if (tail) this.rememberModel(tail);
  }

  /** Pi restores a resumed session's model from the last assistant message,
   *  which records the id the upstream API echoed back (e.g. "claude-opus-5.5[1m]")
   *  rather than the configured id. When that id is not configured, pi silently
   *  falls back to the settings default. Re-select the model the transcript
   *  actually used: the last explicit model_change on the active branch, or an
   *  assistant model only when it resolves to a configured model. This is a
   *  repair of the session's own model, not a new user preference. */
  private async restoreTranscriptModel(live: LiveSession, sessionFile: string): Promise<void> {
    let projection;
    try { projection = this.transcriptCache.read(sessionFile); } catch { return; }
    const configured = (provider: unknown, id: unknown) => live.capabilities.models.some(model => model.provider === provider && model.id === id);
    let target: ModelPreference | undefined;
    const thinking = projection.thinking;
    for (const model of projection.models) {
      if (!model.assistant || configured(model.provider, model.modelId)) target = modelPreference(model) ?? target;
    }
    if (!target || !configured(target.provider, target.modelId)) return;
    const current = live.state.native.model;
    if (object(current) && current.provider === target.provider && current.id === target.modelId) return;
    let response: RpcResponse;
    try { response = await live.process.request({ type: 'set_model', provider: target.provider, modelId: target.modelId }); }
    catch { return; }
    if (!response.success) return;
    await this.refresh(live, false);
    // pi's set_model recomputes thinking; keep the level the transcript recorded.
    if (thinking && thinking !== 'off') live.thinkingIntent = thinking;
    if (thinking && live.capabilities.thinkingLevels.includes(thinking) && live.state.native.thinkingLevel !== thinking) {
      await live.process.request({ type: 'set_thinking_level', level: thinking });
      await live.process.request({ type: 'get_state' });
    }
  }

  /** Re-apply the session's thinking intent after a model switch, as far as
   *  the new model supports it. A non-reasoning model stays at its native level
   *  but keeps the intent, so switching back restores it. */
  private async restoreThinking(live: LiveSession): Promise<void> {
    const intent = live.thinkingIntent ?? 'high';
    if (!live.capabilities.thinkingLevels.includes(intent)) return;
    if (live.state.native.thinkingLevel === intent) return;
    await live.process.request({ type: 'set_thinking_level', level: intent });
    await live.process.request({ type: 'get_state' });
  }

  private async executeNative(live: LiveSession, command: RpcCommand): Promise<RpcResponse> {
    // Sessions opened from a transcript have no recorded intent yet; adopt the
    // level in effect before pi's model switch resets it.
    if ((command.type === 'set_model' || command.type === 'cycle_model') && live.thinkingIntent === undefined) {
      const current = live.state.native.thinkingLevel;
      if (typeof current === 'string' && current !== 'off') live.thinkingIntent = current;
    }
    // Start only at native dispatch: ensure/startup and HTTP upload are outside
    // these server-owned timings. A queued request keeps its own baseline.
    const timingRequest = live.timing.dispatch(command);
    if (command.type === 'abort') live.timing.requestStop();
    let response: RpcResponse;
    try { response = await live.process.request(command); }
    catch (error) {
      live.timing.reject(timingRequest);
      if (command.type === 'abort') live.timing.cancelStop();
      // Return the RPC shape consistently. A native failure already reached the
      // frame reducer; transport failures are surfaced to the request as well.
      return { type: 'response', command: command.type, ...(command.id ? { id: command.id } : {}), success: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!response.success) {
      live.timing.reject(timingRequest);
      if (command.type === 'abort') live.timing.cancelStop();
    }
    if (RESET_COMMANDS.has(command.type) && response.data?.cancelled === false) {
      this.invalidateSessionList();
      for (const timer of live.dialogs.values()) clearTimeout(timer);
      live.dialogs.clear();
      await live.process.request({ type: 'get_messages' });
      await this.refresh(live, true);
      // A brand-new native session starts from pi's configured default. Re-apply
      // the last model the user chose so /new matches a freshly created session.
      if (command.type === 'new_session') {
        if (this.lastModel) await this.applyModel(live, this.lastModel);
        await this.applyDefaultThinking(live);
      }
      const sessionFile = live.state.native.sessionFile;
      if (typeof sessionFile === 'string') {
        const entry = (await SessionManager.listAll(path.dirname(sessionFile))).find((item) => item.path === sessionFile);
        if (entry?.cwd && entry.cwd !== live.saved.cwd) throw new HttpError(409, '原生会话目录与当前工作目录不一致。');
      }
    } else if (MODEL_COMMANDS.has(command.type) || command.type === 'set_session_name') {
      if (command.type === 'set_session_name') {
        this.invalidateSessionList();
        // A name the user typed is deliberate, even if it repeats the folder.
        if (response.success) live.saved.nameExplicit = typeof command.name === 'string' && command.name.trim() ? true : undefined;
      }
      // A non-reasoning model only offers "off"; choosing it there is not an intent.
      const reasoningModel = live.capabilities.thinkingLevels.some((level) => level !== 'off');
      if (command.type === 'set_thinking_level' && response.success && typeof command.level === 'string' && reasoningModel) live.thinkingIntent = command.level;
      // Only a user-selected model is a durable preference. Cycling and
      // thinking changes stay scoped to the current session.
      if (command.type === 'set_model' && response.success) {
        const chosen = modelPreference({ provider: command.provider, modelId: command.modelId });
        if (chosen) this.rememberModel(chosen);
      }
      await this.refresh(live, MODEL_COMMANDS.has(command.type));
      if (command.type === 'cycle_thinking_level' && response.success && reasoningModel && typeof live.state.native.thinkingLevel === 'string') live.thinkingIntent = live.state.native.thinkingLevel;
      if ((command.type === 'set_model' || command.type === 'cycle_model') && response.success) await this.restoreThinking(live);
    } else if ((command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up') && response.success) {
      // The model a message was actually sent with is the "last used" model,
      // however it was selected (explicit pick, cycling, opened transcript or
      // pi's default). New sessions inherit it.
      const used = live.state.native.model;
      const chosen = object(used) ? modelPreference({ provider: used.provider, modelId: used.id }) : undefined;
      if (chosen) this.rememberModel(chosen);
    } else if (command.type === 'compact') {
      this.invalidateSessionList();
      await live.process.request({ type: 'get_messages' });
      await this.refresh(live, false);
    } else if (command.type === 'set_auto_compaction') await this.refresh(live, false);
    this.updateSummary(live);
    this.scheduleSave();
    return browserFrame(response, this.providerNames()) as RpcResponse;
  }

  async subscribe(id: string, cursor: Cursor | undefined, listener: (frame: StreamFrame) => void, historyLimit?: number): Promise<() => void> {
    const stopped = this.live.get(id);
    const live = stopped?.manuallyStopped ? stopped : await this.ensure(id);
    live.lastUsedAt = Date.now();
    // No await between catch-up capture and listener attachment. A native frame
    // is either in catch-up or arrives after attachment, never in between.
    // A cold transcript preview has its own epoch. Replacing it with the full
    // journal would immediately undo HTTP's recent-history window. Apply the
    // same window before cloning a fallback snapshot; replay stays unchanged.
    const catchUp = live.journal.catchUp(cursor, historyLimit === undefined ? undefined : state => windowSessionHistory(state, historyLimit));
    listener(catchUp);
    listener({ type: 'session', session: this.summary(live.saved) });
    live.listeners.add(listener);
    return () => {
      live.listeners.delete(listener);
      live.lastUsedAt = Date.now();
      this.reapIdleSessions();
    };
  }

  private running(id: string): boolean {
    const live = this.live.get(id);
    return Boolean(live && (live.state.busy || Object.values(live.state.bash).some(task => task.status === 'running')));
  }

  async deleteSession(id: string): Promise<{ deletedIds: string[] }> {
    return this.trackWork(() => this.deleteSessionWork(id), true);
  }

  private async deleteSessionWork(id: string): Promise<{ deletedIds: string[] }> {
    if (this.deleting.has(id)) throw new HttpError(409, 'This conversation is being deleted.');
    this.invalidateSessionList();
    const summary = (await this.list()).find(item => item.id === id || item.runtimeId === id);
    if (!summary) throw new HttpError(404, 'Conversation not found.');
    if (this.deletingProjects.has(summary.cwd)) throw new HttpError(409, 'This project is being removed.');
    return this.deleteRecords([summary]);
  }

  /** Delete several conversations in one pass, used by the cleanup dialog. */
  async deleteSessions(ids: string[]): Promise<{ deletedIds: string[] }> {
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'At least one conversation id is required.');
    if (ids.length > 500) throw new HttpError(413, '一次最多删除 500 个会话。');
    return this.trackWork(async () => {
      this.invalidateSessionList();
      const sessions = await this.list();
      const records = ids
        .map(id => sessions.find(item => item.id === id || item.runtimeId === id))
        .filter((item): item is SessionSummary => !!item);
      const unique = [...new Map(records.map(item => [item.runtimeId || item.id, item])).values()];
      if (!unique.length) throw new HttpError(404, 'Conversation not found.');
      if (unique.some(item => this.deletingProjects.has(item.cwd))) throw new HttpError(409, 'This project is being removed.');
      return await this.deleteRecords(unique);
    }, true);
  }

  async deleteProject(cwd: string): Promise<{ deletedIds: string[] }> {
    return this.trackWork(() => this.deleteProjectWork(cwd), true);
  }

  private async deleteProjectWork(cwd: string): Promise<{ deletedIds: string[] }> {
    if (!cwd || !path.isAbsolute(cwd)) throw new HttpError(400, 'A project directory is required.');
    if (this.deletingProjects.has(cwd)) throw new HttpError(409, 'This project is being removed.');
    this.deletingProjects.add(cwd);
    try {
      // Destructive operations must also discover recent external CLI sessions.
      this.invalidateSessionList();
      const records = (await this.list()).filter(item => item.cwd === cwd);
      if (!records.length) throw new HttpError(404, 'Project not found.');
      return await this.deleteRecords(records);
    } finally { this.deletingProjects.delete(cwd); }
  }

  /** Transcripts are deleted for real: a hidden-but-present file would come
   *  back the moment the pi-web index is rebuilt. Anything another session
   *  still points at is left alone, so a fork never destroys its origin. */
  private async removeTranscripts(paths: Iterable<string>, removedIds: Set<string>): Promise<void> {
    const candidates = new Set<string>();
    for (const value of paths) if (typeof value === 'string' && path.isAbsolute(value) && value.endsWith('.jsonl')) candidates.add(value);
    if (!candidates.size) return;
    for (const saved of this.saved.values()) {
      if (removedIds.has(saved.id)) continue;
      if (saved.sessionFile) candidates.delete(saved.sessionFile);
      if (saved.sourceSessionFile) candidates.delete(saved.sourceSessionFile);
    }
    await Promise.all([...candidates].map(async (target) => {
      this.transcriptCache.delete(target);
      try { await rm(target, { force: true }); } catch { /* Keep the record hidden even when the file cannot be removed. */ }
    }));
  }

  private async deleteRecords(records: SessionSummary[]): Promise<{ deletedIds: string[] }> {
    const ids = records.map(item => item.runtimeId || item.id);
    if (ids.some(id => this.deleting.has(id))) throw new HttpError(409, 'A conversation is already being deleted.');
    for (const id of ids) this.deleting.add(id);
    try {
      await Promise.all(ids.map(id => this.starting.get(id)?.catch(() => {})));
      if (ids.some(id => this.running(id))) throw new HttpError(409, '请先停止正在运行的对话，再删除。');
      const transcripts = new Set<string>();
      // All targets are checked before touching any record in a project.
      for (const record of records) {
        const id = record.runtimeId || record.id;
        const saved = this.saved.get(id);
        const transcript = saved?.sessionFile || record.sessionFile;
        if (transcript) { this.deletedPaths.add(transcript); transcripts.add(transcript); }
        if (saved?.sourceSessionFile) { this.deletedPaths.add(saved.sourceSessionFile); transcripts.add(saved.sourceSessionFile); }
        if (saved) await this.close(id);
        this.saved.delete(id);
        this.subscriptions.delete(id);
        this.previewStore.removeSession(id);
        await this.modelErrors.remove(id);
      }
      // The index is written first: if the file removal fails, the conversation
      // stays hidden instead of silently reappearing.
      this.invalidateSessionList();
      this.saveNow();
      await this.removeTranscripts(transcripts, new Set(records.map(item => item.id)));
      this.invalidateSessionList();
      return { deletedIds: [...new Set(records.flatMap(item => [item.id, ...(item.runtimeId ? [item.runtimeId] : [])]))] };
    } finally { for (const id of ids) this.deleting.delete(id); }
  }

  async close(id: string): Promise<void> {
    return this.trackWork(() => this.closeWork(id));
  }

  private async closeWork(id: string): Promise<void> {
    if (!this.saved.has(id)) throw new HttpError(404, 'Session not found.');
    const starting = this.starting.get(id);
    if (starting) await starting.catch(() => {});
    const live = this.live.get(id);
    if (live) {
      live.dead = true;
      live.hydrating = false;
      // Detach before closing so the exit frame is not broadcast as an
      // unexpected crash to a browser that closed this session on purpose.
      this.live.delete(id);
      live.journal.clearReplay();
      await live.process.close();
    }
    this.invalidateSessionList();
    this.saveNow();
  }

  private previewIdentity(saved: SavedSession): string { return saved.previewIdentity ?? saved.id; }

  private memoryPressure(): boolean {
    return Boolean(this.options.minAvailableMemoryBytes && (this.options.availableMemory ?? availableMemory)() < this.options.minAvailableMemoryBytes);
  }

  private idleCandidates(): LiveSession[] {
    return [...this.live.values()].filter(live => !live.dead && !live.listeners.size && !live.hydrating
      && !this.starting.has(live.saved.id) && !this.deleting.has(live.saved.id)
      && !this.deletingProjects.has(live.saved.cwd) && !this.restartBusy(live))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  }

  private warmProcessBytes(): number {
    const rss = this.options.processRss ?? processRss;
    return [...this.idleCandidates().map(live => live.process), ...[...this.prewarmed.values()].map(entry => entry.process)]
      .reduce((bytes, process) => bytes + rss(process.pid), 0);
  }

  private retireIdle(live: LiveSession): void {
    live.dead = true;
    live.journal.clearReplay();
    if (this.live.get(live.saved.id) === live) this.live.delete(live.saved.id);
    void live.process.close().catch(() => {});
  }

  /** Time, LRU count and RSS caps bound speculative memory. A short grace period
   * lets an HTTP opening attach its WebSocket. Watched/busy/hydrating sessions
   * are never killed to satisfy a cache budget. */
  private reapIdleSessions(): void {
    if (this.stopping || this.restartSealed || this.restartState === 'pending') return;
    this.transcriptCache.prune();
    const now = Date.now();
    for (const live of this.live.values()) if (!live.dead && this.restartBusy(live)) live.lastUsedAt = now;
    for (const live of this.idleCandidates()) if (this.idleTimeoutMs > 0 && now - live.lastUsedAt >= this.idleTimeoutMs) this.retireIdle(live);
    const pressure = this.memoryPressure();
    if (pressure) { this.transcriptCache.clear(); this.replayBudget.clear(); }
    const candidates = this.idleCandidates();
    let bytes = this.warmProcessBudgetBytes < Infinity || pressure ? this.warmProcessBytes() : 0;
    const rss = this.options.processRss ?? processRss;
    // Discard unclaimed spares before useful existing conversations.
    for (const [project, entry] of [...this.prewarmed].sort((a, b) => a[1].createdAt - b[1].createdAt)) {
      if (!pressure && bytes <= this.warmProcessBudgetBytes) break;
      bytes -= rss(entry.process.pid); this.disposePrewarm(project, entry);
    }
    let count = candidates.length;
    for (const live of candidates) {
      if (!pressure && count <= this.idleSessionLimit && bytes <= this.warmProcessBudgetBytes) break;
      if (now - live.lastUsedAt < 5000) continue;
      bytes -= rss(live.process.pid); count--; this.retireIdle(live);
    }
  }

  /** Authenticated diagnostics contain counts/budgets only, never transcripts. */
  performanceStats() {
    return { mode: this.options.performanceMode ?? 'balanced', transcriptCache: this.transcriptCache.stats(),
      replay: this.replayBudget.stats(), processes: { live: this.live.size, idle: this.idleCandidates().length,
        prewarmed: this.prewarmed.size, estimatedWarmRssBytes: this.warmProcessBytes(), idleLimit: Number.isFinite(this.idleSessionLimit) ? this.idleSessionLimit : null,
        warmBudgetBytes: Number.isFinite(this.warmProcessBudgetBytes) ? this.warmProcessBudgetBytes : null,
        idleTimeoutMs: this.idleTimeoutMs, prewarmLimit: this.prewarmLimit, prewarmTtlMs: this.prewarmTtlMs }, memoryPressure: this.memoryPressure() };
  }

  async previews(id: string) {
    const stopped = this.live.get(id);
    const live = stopped?.manuallyStopped ? stopped : await this.ensure(id);
    return { previews: this.previewStore.list(id, this.previewIdentity(live.saved)) };
  }

  async previewAsset(session: string, id: string, secret: string, asset: string, prefix = '') {
    if (!this.saved.has(session) || this.deleting.has(session)) return undefined;
    const result = await this.previewStore.read(session, id, secret, asset, prefix);
    return this.saved.has(session) && !this.deleting.has(session) ? result : undefined;
  }

  async exportHtml(id: string): Promise<{ html: Buffer; filename: string }> {
    return this.trackWork(() => this.exportHtmlWork(id), true);
  }

  private async exportHtmlWork(id: string): Promise<{ html: Buffer; filename: string }> {
    const live = await this.ensure(id);
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'pi-web-export-'));
    const outputPath = path.join(temporary, 'conversation.html');
    try {
      await live.process.request({ type: 'export_html', outputPath });
      const html = await readFile(outputPath);
      return { html, filename: 'pi-conversation.html' };
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    clearInterval(this.reapTimer);
    this.disposeAllPrewarmed();
    await Promise.allSettled([...this.agentsDocumentUpdates]);
    await Promise.allSettled([...this.live.values()].map((live) => live.process.close()));
    await Promise.allSettled([...this.starting.values()]);
    await Promise.allSettled([...this.live.keys()].map((id) => this.closeWork(id)));
    await this.modelErrors.flush();
    this.transcriptCache.clear();
    this.replayBudget.clear();
    this.saveNow();
  }
}
