/**
 * The typed surface the renderer sees as `window.baton`. Types only: the preload and the
 * main process import these, the renderer imports them through esbuild (erased at build).
 */
import type { Project } from '../core/projects';
import type { MemoryEntry } from '../core/memory';
import type { Settings, SavedPane, SavedTab } from '../core/settings';
import type { AgentUsage, UsageHistory, UsageDay, UsageTopProject, UsageTopSession } from '../core/usage';
import type { LimitMatch } from '../core/detect';
import type { AgentKind, SessionInfo, TabKind } from '../core/types';
import type { InboxMessage } from '../core/inbox';
import type { Discovery, FoundRoot, AgentCheck, SuggestedRoot } from '../core/discover';

import type { WorktreeEntry, SetupResult } from '../core/git';
import type { SubagentInfo, SessionSubagents, SubagentRequest } from '../core/subagents';

export type { WorktreeEntry, SetupResult };
export type { SubagentInfo, SessionSubagents, SubagentRequest };
export type { Discovery, FoundRoot, AgentCheck, SuggestedRoot };
export type { Project, MemoryEntry, Settings, SavedPane, SavedTab, AgentUsage, LimitMatch, AgentKind, SessionInfo, TabKind, UsageHistory, UsageDay, UsageTopProject, UsageTopSession, InboxMessage };

export interface SpawnRequest {
  kind: TabKind;
  cwd: string;
  resumeId?: string;
  prompt?: string;
  /** Claude flags to keep (from the session's last run). */
  args?: string[];
  /** The project whose shared memory this agent reads (Baton links it first when auto-link is on). */
  project?: string;
  cols: number;
  rows: number;
}

export interface SpawnResult {
  tabId: number;
  kind: TabKind;
  cwd: string;
  sessionId?: string;
  /** Command line as the user would type it. */
  command: string;
  found: boolean;
}

export interface UsagePayload {
  claude: AgentUsage;
  codex: AgentUsage;
  /** shouldOfferHandoff per agent. */
  offer: { claude: boolean; codex: boolean };
  at: number;
}

export interface MemoryView {
  project?: string;
  projectEntries: MemoryEntry[];
  globalEntries: MemoryEntry[];
  linked: boolean;
  projectFile?: string;
  globalFile: string;
}

export interface AgentMemoryStatus {
  installed: boolean;
  connected: boolean;
}

/** Whether shared memory is wired up: per agent (the memory server) and per project (the link). */
export interface MemoryStatus {
  agents: { claude: AgentMemoryStatus; codex: AgentMemoryStatus };
  /** Project path (as asked) -> linked into its CLAUDE.md and AGENTS.md. */
  linked: Record<string, boolean>;
  auto: boolean;
}

export interface MemoryConnectResult {
  status: MemoryStatus;
  /** Problems worth telling the person, in plain words. */
  notes: string[];
}

export interface HandoffResult {
  to: AgentKind;
  from: AgentKind;
  cwd: string;
  prompt: string;
  relPath: string;
  file: string;
  sessionId?: string;
}

export interface WorktreeCreateResult {
  /** The new worktree folder; open the tab here. */
  path: string;
  name: string;
  branch: string;
  /** Main repo it was made from. */
  repo: string;
  /** Files copied in because of .worktreeinclude. */
  copied: string[];
  /** Result of the worktreeSetup command, when one is set. */
  setup?: SetupResult;
}

export interface WorktreeView extends WorktreeEntry {
  /** Uncommitted changes (Baton worktrees only). */
  changes?: number;
}

export interface InitialState {
  platform: string;
  home: string;
  settings: Settings;
  restore: SavedTab[];
  smoke: boolean;
  /** Smoke-test scenes to stage (comma separated), from BATON_SMOKE_SCENE. */
  smokeScene: string;
  version: string;
  /** Show the first-run setup screen (setup not finished yet, or the 'setup' smoke scene). */
  showSetup: boolean;
}

export interface SetupFinishResult {
  /** Folders added to projectRoots. */
  added: string[];
  /** Baton's memory server, hooks and slash commands were registered with at least one agent. */
  connected: boolean;
  /** Steps that didn't happen, in plain words. */
  notes: string[];
}

export interface SessionQueryArgs {
  project?: string;
  agent?: AgentKind;
  limit?: number;
  search?: string;
}

export interface BatonApi {
  init(): Promise<InitialState>;
  listProjects(): Promise<Project[]>;
  listSessions(q: SessionQueryArgs): Promise<SessionInfo[]>;
  pinProject(path: string): Promise<void>;
  unpinProject(path: string): Promise<void>;
  hideProject(path: string): Promise<void>;
  openFolder(): Promise<string | null>;

  spawn(req: SpawnRequest): Promise<SpawnResult>;
  restart(tabId: number, cols: number, rows: number): Promise<SpawnResult | null>;
  write(tabId: number, data: string): void;
  resize(tabId: number, cols: number, rows: number): void;
  /** Tell the main process xterm has parsed this many characters of a tab's output. */
  ack(tabId: number, chars: number): void;
  kill(tabId: number): Promise<void>;
  tabSession(tabId: number): Promise<string | undefined>;

  handoff(tabId: number, reason?: string): Promise<HandoffResult>;
  usage(): Promise<UsagePayload>;
  /** Tokens per day and the biggest users of the current 5-hour window. */
  usageHistory(opts?: { days?: number }): Promise<UsageHistory>;

  worktreeCreate(repo: string, name: string): Promise<WorktreeCreateResult>;
  worktreeList(repo: string): Promise<WorktreeView[]>;
  worktreeRemove(path: string, force?: boolean): Promise<{ path: string; branch?: string }>;
  /** Sub-agents Claude Code or Codex started inside these sessions, read from their transcripts. */
  subagents(req: SubagentRequest[]): Promise<SessionSubagents[]>;
  /** Messages agents left for each other (`baton tell`). */
  inbox(): Promise<InboxMessage[]>;
  /** Remove a message once the user sent or dismissed it. */
  inboxDone(id: string): Promise<boolean>;

  memory(project?: string): Promise<MemoryView>;
  memoryAdd(scope: 'project' | 'global', text: string, project?: string): Promise<void>;
  memoryRemove(scope: 'project' | 'global', id: string, project?: string): Promise<void>;
  memoryLink(project: string): Promise<void>;
  memoryUnlink(project: string): Promise<void>;
  memoryStatus(projects: string[]): Promise<MemoryStatus>;
  memoryConnect(project?: string): Promise<MemoryConnectResult>;

  /** First-run scan: session folders, projects, agents on PATH, folders that hold repos. Read-only. */
  setupScan(): Promise<Discovery>;
  /** Save the setup choices: add project roots, optionally connect Baton to both agents. */
  setupFinish(choice: { roots: string[]; connect: boolean }): Promise<SetupFinishResult>;

  getSettings(): Promise<Settings>;
  saveSettings(patch: Partial<Settings>): Promise<Settings>;
  openSettingsFile(): Promise<void>;
  openPath(p: string): Promise<void>;

  saveTabs(tabs: SavedTab[]): void;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
  /** Taskbar progress: value 0..1, or -1 with mode 'none' to clear. */
  setProgress(value: number, mode: 'none' | 'normal' | 'error' | 'indeterminate' | 'paused'): void;
  reload(): void;

  onData(cb: (tabId: number, data: string) => void): () => void;
  onExit(cb: (tabId: number, code: number) => void): () => void;
  onLimit(cb: (tabId: number, match: LimitMatch) => void): () => void;
  onUsage(cb: (u: UsagePayload) => void): () => void;
  onSession(cb: (tabId: number, sessionId: string) => void): () => void;
  onAgent(cb: (tabId: number, live: LiveTabAgent) => void): () => void;
  onInbox(cb: (messages: InboxMessage[]) => void): () => void;
  /** The agent in a tab needs input, finished, or went back to normal (state null). */
  onTabState(cb: (tabId: number, s: TabAgentState) => void): () => void;
  /** A desktop alert was clicked: show this tab. */
  onFocusTab(cb: (tabId: number) => void): () => void;
  /** Tell the main process which tab is on screen (0 = none), so it alerts only for the others. */
  setActiveTab(tabId: number): void;
}

/** What the Claude hook or Codex's OSC 9 notice last said about a tab. */
export interface TabAgentState {
  state: 'working' | 'blocked' | 'done' | null;
  note?: string;
  reason?: string;
}

/** A Claude session the hook saw running (or ending) in a tab. */
export interface LiveTabAgent {
  sessionId?: string;
  cwd?: string;
  args?: string[];
  running: boolean;
}
