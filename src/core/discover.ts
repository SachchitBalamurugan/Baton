/**
 * First-run scan: where Claude Code and Codex keep their sessions on this machine, which
 * projects they worked in, whether each CLI is on PATH, and which folders look like places
 * you keep repos.
 *
 * Read-only and local. It lists folders and reads the head and tail of transcripts (the same
 * reads the sidebar already does). It never runs either CLI, never reads credential files and
 * never writes anything. Sessions inside WSL distros (\\wsl$\...) are not scanned: opening
 * those paths starts the distro.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listClaudeSessionsIn, dedupeSessions } from './claude';
import { listCodexSessionsIn } from './codex';
import { resolveExecutable } from './launch';
import { claudeRoots, codexRoots, homeDir, projectKey, uniqueDirs } from './paths';
import { listProjects, type Project } from './projects';
import { loadSettings } from './settings';
import type { AgentKind } from './types';
import { listDirs } from './util';

export { claudeRoots, codexRoots };

export interface FoundRoot {
  agent: AgentKind;
  path: string;
  /** Sessions found in this folder (a session copied into two folders counts in each). */
  sessions: number;
}

export interface AgentCheck {
  agent: AgentKind;
  /** Command Baton runs for this agent (from settings). */
  command: string;
  found: boolean;
  /** Where it was found on PATH. */
  path?: string;
  /** Copyable install command, for when it is missing. Baton never runs it. */
  install: string;
}

export interface SuggestedRoot {
  path: string;
  /** Child folders that hold a git repo (.git folder or file). */
  repos: number;
  /** Child folders looked at (capped). */
  folders: number;
}

export interface Discovery {
  roots: FoundRoot[];
  /** Distinct sessions per agent across all roots. */
  claudeSessions: number;
  codexSessions: number;
  /** Projects with at least one session, newest first. */
  projects: Project[];
  agents: { claude: AgentCheck; codex: AgentCheck };
  suggested: SuggestedRoot[];
  /** How long the scan took. */
  ms: number;
}

export const INSTALL_COMMANDS: Record<AgentKind, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
};

/** Folders under home where people tend to keep their code. */
export const CODE_FOLDERS = [
  'source/repos',
  'Projects',
  'projects',
  'dev',
  'code',
  'Code',
  'src',
  'repos',
  'git',
  'GitHub',
  'Documents/GitHub',
  'Documents/Projects',
  'workspace',
  'Developer',
];

/** Children looked at per suggested folder, so a huge folder can't slow the scan down. */
const MAX_CHILDREN = 400;

function hasGit(dir: string): boolean {
  try {
    fs.statSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Existing code folders under home with a count of the repos directly inside them. Folders
 * already in `exclude` (your project roots) are left out. One shallow listing per folder.
 */
export function suggestProjectRoots(exclude: string[] = [], home = homeDir()): SuggestedRoot[] {
  const skip = new Set(exclude.map((p) => projectKey(path.resolve(p))));
  const out: SuggestedRoot[] = [];
  for (const dir of uniqueDirs(CODE_FOLDERS.map((f) => path.join(home, ...f.split('/'))))) {
    if (skip.has(projectKey(dir))) continue;
    // Match the folder on disk too (Projects vs projects on a case-insensitive disk).
    let real = dir;
    try {
      real = fs.realpathSync.native(dir);
    } catch {
      /* keep dir */
    }
    if (skip.has(projectKey(real))) continue;
    const kids = listDirs(dir)
      .filter((d) => !path.basename(d).startsWith('.'))
      .slice(0, MAX_CHILDREN);
    if (!kids.length) continue;
    out.push({ path: dir, repos: kids.filter(hasGit).length, folders: kids.length });
  }
  return out.sort((a, b) => b.repos - a.repos || a.path.localeCompare(b.path));
}

function checkAgent(agent: AgentKind, command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): AgentCheck {
  // Only looks the command up on PATH; it is never started.
  const found = resolveExecutable(command, env, platform);
  return { agent, command, found: !!found, path: found || undefined, install: INSTALL_COMMANDS[agent] };
}

export interface DiscoverOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function discover(opts: DiscoverOptions = {}): Discovery {
  const t0 = Date.now();
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const settings = loadSettings();

  const roots: FoundRoot[] = [];
  const claude = claudeRoots().map((r) => {
    const list = listClaudeSessionsIn(r);
    roots.push({ agent: 'claude', path: r, sessions: list.length });
    return list;
  });
  const codex = codexRoots().map((r) => {
    const list = listCodexSessionsIn(r);
    roots.push({ agent: 'codex', path: r, sessions: list.length });
    return list;
  });

  const projects = listProjects()
    .filter((p) => p.claudeSessions + p.codexSessions > 0)
    .sort((a, b) => b.lastActive - a.lastActive || a.name.localeCompare(b.name));

  return {
    roots,
    claudeSessions: dedupeSessions(claude.flat()).length,
    codexSessions: dedupeSessions(codex.flat()).length,
    projects,
    agents: {
      claude: checkAgent('claude', settings.claudeCommand || 'claude', env, platform),
      codex: checkAgent('codex', settings.codexCommand || 'codex', env, platform),
    },
    suggested: suggestProjectRoots(settings.projectRoots),
    ms: Date.now() - t0,
  };
}
