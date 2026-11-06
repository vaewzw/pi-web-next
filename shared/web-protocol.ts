import type { SessionState, JsonObject } from './session-state.js';

export interface SessionSummary {
  id: string;
  runtimeId?: string;
  name: string;
  cwd: string;
  workspaceCwd?: string;
  outputCwd?: string;
  isolated?: boolean;
  workspaceExcluded?: string[];
  sessionFile?: string;
  /** Stable creation time; optional for compatibility with older clients. */
  createdAt?: string;
  updatedAt: string;
  messageCount: number;
  busy: boolean;
}
export interface Cursor { epoch: string; sequence: number }
export interface Capabilities {
  models: JsonObject[];
  commands: JsonObject[];
  thinkingLevels: string[];
}
export interface SessionMetadata {
  session: SessionSummary;
  capabilities: Capabilities;
}
export interface SessionDetail extends SessionMetadata {
  snapshot: { type: 'snapshot'; state: SessionState; cursor: Cursor };
}
export interface SessionOpening extends SessionMetadata {
  /** History read from the transcript while pi is still starting; capabilities arrive later. */
  preview?: boolean;
  snapshot: SessionDetail['snapshot'] | { type: 'replay'; events: { sequence: number; event: JsonObject }[]; cursor: Cursor };
}
export interface Bootstrap {
  version: string; cliVersion: string; defaultCwd: string; authRequired: boolean;
  /** Optional for older servers. Mobile clients cap these values locally. */
  browserCache?: { bytes: number; entries: number; ttlMs: number };
}

export type AgentsDocumentScope = 'global' | 'project';
export interface AgentsDocument {
  scope: AgentsDocumentScope;
  /** Actual AGENTS.md path used by this Pi installation or session workspace. */
  path: string;
  content: string;
  exists: boolean;
  /** Opaque version for optimistic concurrency; null means the file is absent. */
  revision: string | null;
  /** Native filename precedence can keep this file from being loaded. */
  warning?: string;
}

export interface AgentsProfile {
  id: string;
  name: string;
  content: string;
}

/** Named alternatives for one native AGENTS.md location. Only the selected
 * profile is written to that file; the others remain saved in the web data. */
export interface AgentsProfiles {
  scope: AgentsDocumentScope;
  path: string;
  profiles: AgentsProfile[];
  /** null disables the profiles at this location without discarding them. */
  activeId: string | null;
  /** Covers both the saved profiles and the current native file. */
  revision: string;
  warning?: string;
}

export type AgentsProfileMutation =
  | { action: 'create'; revision: string; name: string; content: string; activate?: boolean }
  | { action: 'update'; revision: string; id: string; name: string; content: string }
  | { action: 'delete'; revision: string; id: string }
  | { action: 'activate'; revision: string; id: string | null };

export type StreamFrame =
  | { type: 'snapshot'; state: SessionState; cursor: Cursor }
  | { type: 'replay'; events: { sequence: number; event: JsonObject }[]; cursor: Cursor }
  | { type: 'event'; event: JsonObject; sequence: number; epoch: string }
  | { type: 'session'; session: SessionSummary }
  | { type: 'error'; error: string }
  // Browsers cannot observe WebSocket ping frames; this lets a client detect a
  // half-open connection (sleeping phone, NAT timeout) and reconnect.
  | { type: 'heartbeat' };

export interface SessionCreationProgress {
  stage: 'validating' | 'preparing' | 'starting' | 'initializing' | 'ready' | 'failed';
}

/** One skill discovered by the server's pi installation. Enabled state is the
 *  same one pi itself computes, so the web toggle and the CLI never disagree. */
export interface SkillEntry {
  name: string;
  description: string;
  /** Path of the SKILL.md file; the stable key for toggling. */
  filePath: string;
  directory: string;
  enabled: boolean;
  scope: 'user' | 'project';
  /** Human label of where this skill was discovered from. */
  source: string;
  /** False when the skill opted out of model invocation (/skill:name only). */
  commandAvailable: boolean;
  /** True when this server installed the skill and can uninstall it. */
  removable?: boolean;
  warning?: string;
}

/** A plain path entry in the settings `skills` array — an equipped source. */
export interface SkillSource {
  /** Path exactly as stored in settings. */
  path: string;
  /** Display form (~ for the home directory). */
  label: string;
  skillCount: number;
}

export interface SkillListing {
  skills: SkillEntry[];
  sources: SkillSource[];
  /** Validation warnings from the skill loader, shown verbatim in the panel. */
  diagnostics: string[];
}

/** One skill from the public skills.sh directory. */
export interface DiscoverableSkill {
  /** Directory id: "owner/repo/skillId". */
  id: string;
  name: string;
  /** "owner/repo" on GitHub. */
  source: string;
  installs: number;
  installed: boolean;
}

export interface RestartStatus {
  supported: boolean;
  state: 'idle' | 'pending' | 'restarting' | 'failed';
  busySessions: number;
  error?: string;
}
