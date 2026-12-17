import path from 'node:path';
import { batonDir } from './paths';
import { readJson, writeJson } from './util';
import { fromSaved, leaves, toSaved, type SavedNode } from './splits';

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
  /** Title bars on panes: only when a tab is split (auto), on every pane, or never. */
  paneHeaders: PaneHeaders;
  /** How bright panes without focus stay, in percent (100 = no dimming). */
  dimUnfocused: number;
  /** Mark panes that share a project's Baton memory with a matching color. */
  memoryMarkers: boolean;
  /** Link a project's shared memory on its own the first time Claude Code or Codex starts there. */
  memoryAutoLink: boolean;
  /** Accent color for focus rings, buttons and highlights. */
  accent: Accent;
}

export type PaneHeaders = 'auto' | 'always' | 'off';
export type Accent = 'purple' | 'blue' | 'pink' | 'teal' | 'orange';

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
  paneHeaders: 'auto',
  dimUnfocused: 70,
  memoryMarkers: true,
  memoryAutoLink: true,
  accent: 'purple',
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

/** One terminal pane: what to start in it, and the session to resume. */
export interface SavedPane {
  kind: 'claude' | 'codex' | 'shell';
  cwd: string;
  sessionId?: string;
  title?: string;
  /** Claude flags kept from the running session (e.g. --model opus). */
  args?: string[];
}

/**
 * A tab. The pane fields describe its focused pane, so a tab saved with splits still opens
 * as one pane in an older Baton, and a tab saved by an older Baton (no `split`) opens as one pane.
 */
export interface SavedTab extends SavedPane {
  /** Split panes in this tab, when there are two or more. */
  split?: SavedNode<SavedPane>;
  /** Which pane had focus, counted in reading order. */
  focus?: number;
}

const TAB_KINDS = new Set(['claude', 'codex', 'shell']);

/**
 * Check a tab read from state.json or sent by the window. `keepPane` can reject a pane (a folder
 * that is gone); `cleanArgs` filters Claude flags. Bad panes inside a split are dropped and the
 * split collapses around them. Returns null when nothing usable is left.
 */
export function cleanSavedTab(
  raw: unknown,
  opts: { keepPane?: (p: SavedPane) => boolean; cleanArgs?: (args: string[]) => string[] } = {},
): SavedTab | null {
  const pane = (r: unknown): SavedPane | null => {
    if (!r || typeof r !== 'object') return null;
    const t = r as Record<string, unknown>;
    if (typeof t.kind !== 'string' || !TAB_KINDS.has(t.kind) || typeof t.cwd !== 'string' || !t.cwd) return null;
    const kind = t.kind as SavedPane['kind'];
    const args = kind === 'claude' && Array.isArray(t.args) ? t.args.filter((a): a is string => typeof a === 'string') : undefined;
    const p: SavedPane = {
      kind,
      cwd: t.cwd,
      sessionId: typeof t.sessionId === 'string' && /^[\w.-]{1,200}$/.test(t.sessionId) ? t.sessionId : undefined,
      title: typeof t.title === 'string' ? t.title.slice(0, 200) : undefined,
      args: args ? (opts.cleanArgs ? opts.cleanArgs(args) : args).slice(0, 40) : undefined,
    };
    return opts.keepPane && !opts.keepPane(p) ? null : p;
  };
  const top = pane(raw);
  const r = raw as { split?: unknown; focus?: unknown } | null;
  const tree = r && typeof r === 'object' && r.split ? fromSaved<SavedPane, SavedPane>(r.split, pane, () => '') : null;
  if (tree && tree.kind === 'split') {
    const panes = leaves(tree);
    const focus = typeof r!.focus === 'number' && Number.isInteger(r!.focus) ? Math.min(panes.length - 1, Math.max(0, r!.focus)) : 0;
    return { ...panes[focus].pane, split: toSaved(tree, (p) => p), focus };
  }
  // One pane left of a split, or an old single tab.
  if (tree) return tree.pane;
  return top;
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
