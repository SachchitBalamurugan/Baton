import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Settings } from './settings';
import type { TabKind } from './types';
import { mergeClaudeFlags } from './live';

export interface LaunchRequest {
  kind: TabKind;
  cwd: string;
  /** Resume this agent session instead of starting fresh. */
  resumeId?: string;
  /** First prompt for a new agent session. */
  prompt?: string;
  /** Claude only: fix the new session's id up front so Baton can track it. */
  sessionId?: string;
  /** Claude only: flags the session was last started with (kept by Baton's hook). */
  sessionArgs?: string[];
}

export interface Argv {
  command: string;
  args: string[];
}

/** The agent command line for a request, before any Windows wrapping. */
export function agentArgv(req: LaunchRequest, s: Settings, platform: NodeJS.Platform = process.platform, env = process.env): Argv {
  if (req.kind === 'claude') {
    const args = req.sessionArgs?.length ? mergeClaudeFlags(s.claudeArgs, req.sessionArgs) : [...s.claudeArgs];
    if (req.resumeId) args.push('--resume', req.resumeId);
    else if (req.sessionId) args.push('--session-id', req.sessionId);
    if (req.prompt) args.push(req.prompt);
    return { command: s.claudeCommand || 'claude', args };
  }
  if (req.kind === 'codex') {
    const args = req.resumeId ? ['resume', req.resumeId, ...s.codexArgs] : [...s.codexArgs];
    if (req.prompt) args.push(req.prompt);
    return { command: s.codexCommand || 'codex', args };
  }
  return { command: defaultShell(s, platform, env), args: [] };
}

export function newSessionId(): string {
  return crypto.randomUUID();
}

export function defaultShell(s: Settings, platform: NodeJS.Platform = process.platform, env = process.env): string {
  if (s.shell) return s.shell;
  if (platform === 'win32') {
    return resolveExecutable('pwsh', env, platform) || resolveExecutable('powershell', env, platform) || env.COMSPEC || 'cmd.exe';
  }
  return env.SHELL || '/bin/bash';
}

/** Find a command on PATH the way the OS would (PATHEXT on Windows). */
export function resolveExecutable(cmd: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const pathMod = isWin ? path.win32 : path.posix;
  const exts = isWin ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  const hasDir = cmd.includes('/') || (isWin && cmd.includes('\\'));
  const tryFile = (f: string): string | null => {
    const hasExt = isWin && /\.[a-z0-9]+$/i.test(f);
    for (const e of hasExt ? [''] : exts) {
      const p = f + e;
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* keep looking */
      }
    }
    return null;
  };
  if (hasDir || pathMod.isAbsolute(cmd)) return tryFile(cmd);
  const dirs = (env.PATH || env.Path || '').split(sep).filter(Boolean);
  if (isWin) {
    // Common install spots that are often missing from PATH in GUI-launched apps.
    const home = env.USERPROFILE || '';
    const appdata = env.APPDATA || '';
    dirs.push(pathMod.join(home, '.local', 'bin'), pathMod.join(appdata, 'npm'));
  } else {
    const home = env.HOME || '';
    dirs.push(path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), '/usr/local/bin', '/opt/homebrew/bin');
  }
  for (const d of dirs) {
    const hit = tryFile(pathMod.join(d, cmd));
    if (hit) return hit;
  }
  return null;
}

/** Quote one argument for a cmd.exe command line. */
export function cmdQuote(a: string): string {
  if (a === '') return '""';
  if (/^[\w\-.:\\/=@+,]+$/.test(a)) return a;
  return `"${a.replace(/"/g, '""')}"`;
}

export interface SpawnSpec {
  file: string;
  /** Array, or (Windows only) a raw command-line string passed through unchanged. */
  args: string[] | string;
  found: boolean;
}

/**
 * How to start a command under a pseudo-terminal. On Windows, npm installs agents as .cmd
 * shims, which ConPTY can't start directly, so those go through cmd.exe.
 */
export function spawnSpec(argv: Argv, platform: NodeJS.Platform = process.platform, env = process.env): SpawnSpec {
  const resolved = resolveExecutable(argv.command, env, platform);
  const file = resolved || argv.command;
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const line = [file, ...argv.args].map(cmdQuote).join(' ');
    return { file: env.COMSPEC || 'cmd.exe', args: `/d /s /c "${line}"`, found: true };
  }
  if (platform === 'win32' && /\.ps1$/i.test(file)) {
    return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...argv.args], found: true };
  }
  return { file, args: argv.args, found: !!resolved };
}

/** A one-line, copy-pasteable version of the command (for messages and handoff briefs). */
export function displayCommand(argv: Argv): string {
  return [argv.command, ...argv.args].map((a) => (/^[\w\-.:\\/=@+,]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
}

/** Quote one argument for PowerShell. */
export function psQuote(a: string): string {
  return `'${a.replace(/'/g, "''")}'`;
}

/** Quote one argument for a POSIX shell. */
export function shQuote(a: string): string {
  return /^[\w\-.:/=@+,]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

/**
 * Start an agent inside the user's shell, so that quitting the agent leaves the shell
 * prompt in the same folder (and same tab), the way a normal terminal behaves.
 * Returns null for a shell Baton doesn't know how to drive; the caller then starts the
 * agent directly.
 */
export function inShellSpec(argv: Argv, shell: string, platform: NodeJS.Platform = process.platform, env = process.env): SpawnSpec | null {
  const agent = resolveExecutable(argv.command, env, platform);
  if (!agent) return null;
  const shellPath = resolveExecutable(shell, env, platform) || shell;
  const base = shellPath.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.exe$/, '');
  if (base === 'pwsh' || base === 'powershell') {
    const script = `& ${[agent, ...argv.args].map(psQuote).join(' ')}`;
    return { file: shellPath, args: ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], found: true };
  }
  if (base === 'cmd' && platform === 'win32') {
    const line = [agent, ...argv.args].map(cmdQuote).join(' ');
    return { file: shellPath, args: `/d /s /k "${line}"`, found: true };
  }
  if (platform !== 'win32' && /^(bash|zsh|sh|dash|ksh|fish)$/.test(base)) {
    const line = [agent, ...argv.args].map(shQuote).join(' ');
    return { file: shellPath, args: ['-c', `${line}; exec ${shQuote(shellPath)}`], found: true };
  }
  return null;
}
