import path from 'node:path';
import { batonDir } from './paths';
import { readJson, writeJson } from './util';

export type HandoffMode = 'off' | 'ask' | 'auto';
/** When to show a desktop alert for a tab that needs input or finished: unfocused = only when you aren't looking at it. */
export type NotifyMode = 'unfocused' | 'always' | 'off';

export interface Settings {
  /** Shell for plain tabs. Empty = pwsh, then Windows PowerShell, then cmd (or $SHELL elsewhere). */
  shell: string;
  /** What to do when the agent in a tab runs out of usage. */
  handoffMode: HandoffMode;
  /** Offer a handoff once Codex reports this much of its 5-hour window used. */
  codexHandoffPercent: number;
  /** Offer a handoff once the Claude estimate reaches this percent (needs a budget, see below). */
  claudeHandoffPercent: number;
  /**
   * Tokens you can use in one Claude 5-hour window. Leave 0 and Baton learns it the
   * first time Claude Code tells you that you hit the limit.
   */
  claudeTokenBudget: number;
  /** Extra CLI flags, e.g. ["--dangerously-skip-permissions"] or ["--model","opus"]. */
  claudeArgs: string[];
  codexArgs: string[];
  /** Commands used to start each agent (change if they are not on PATH). */
  claudeCommand: string;
  codexCommand: string;
  fontFamily: string;
  fontSize: number;
  /** Folders whose sub-folders show up as projects even before you run an agent in them. */
  projectRoots: string[];
  /** Reopen last time's tabs (resuming their agent sessions) when Baton starts. */
  restoreTabs: boolean;
  /** Print the ghost logo at the top of each new tab. */
  showLogo: boolean;
  /** Run agents inside your shell, so quitting one leaves you at the prompt in the same folder. */
  agentInShell: boolean;
  /** Command to run in each new isolated worktree, e.g. "npm install". Empty = none. */
  worktreeSetup: string;
  /** Desktop alerts when an agent needs your input or finishes its turn. */
  notify: NotifyMode;
  /** Draw terminals with WebGL on the GPU. Falls back to the DOM renderer if WebGL fails. */
  gpu: boolean;
  /** Global hotkey that shows or hides Baton from anywhere, like a drop-down terminal. Empty = off. */
  quickTerminalKey: string;
}

export const DEFAULT_SETTINGS: Settings = {
  shell: '',
  handoffMode: 'ask',
  codexHandoffPercent: 95,
  claudeHandoffPercent: 95,
  claudeTokenBudget: 0,
  claudeArgs: [],
  codexArgs: [],
  claudeCommand: 'claude',
  codexCommand: 'codex',
  fontFamily: "'Cascadia Code', 'Cascadia Mono', Consolas, 'JetBrains Mono', monospace",
  fontSize: 14,
  projectRoots: [],
  restoreTabs: true,
  showLogo: true,
  agentInShell: true,
  worktreeSetup: '',
  notify: 'unfocused',
  gpu: true,
  quickTerminalKey: 'Control+Alt+`',
};

export function settingsFile(): string {
  return path.join(batonDir(), 'settings.json');
}

export function loadSettings(): Settings {
  return { ...DEFAULT_SETTINGS, ...readJson<Partial<Settings>>(settingsFile(), {}) };
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next = { ...loadSettings(), ...patch };
  writeJson(settingsFile(), next);
  return next;
}

/** Small mutable state Baton learns over time (separate from settings the user edits). */
export interface State {
  /** Claude tokens used in the 5h window at the moment a limit hit was seen (for calibration). */
  claudeLimitSamples: { at: number; tokens: number }[];
  /** Tabs open at last exit, for restore. */
  tabs: SavedTab[];
  /** The first-run setup screen was finished or skipped. */
  setupDone?: boolean;
}

export interface SavedTab {
  kind: 'claude' | 'codex' | 'shell';
  cwd: string;
  sessionId?: string;
  title?: string;
  /** Claude flags kept from the running session (e.g. --model opus). */
  args?: string[];
}

export function stateFile(): string {
  return path.join(batonDir(), 'state.json');
}

export function loadState(): State {
  return { claudeLimitSamples: [], tabs: [], ...readJson<Partial<State>>(stateFile(), {}) };
}

export function saveState(patch: Partial<State>): State {
  const next = { ...loadState(), ...patch };
  writeJson(stateFile(), next);
  return next;
}
