import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { batonDir } from './paths';
import { readJson, writeJson } from './util';

/**
 * What a Claude Code session running inside a Baton tab reported about itself through
 * Baton's SessionStart / SessionEnd hook. Baton uses it to bring the same conversation
 * back, with the same flags, in the same tab after a restart.
 */
export interface LiveAgent {
  v: 1;
  agent: 'claude';
  event: 'start' | 'end';
  sessionId?: string;
  cwd?: string;
  /** Flags worth keeping on resume, e.g. ["--model", "opus"]. Missing = unknown. */
  args?: string[];
  at: number;
  /** What the agent is doing, from the UserPromptSubmit / Notification / Stop hooks. */
  state?: AgentState;
  /** When the hook that set `state` started (orders hooks that run in the background). */
  stateAt?: number;
  /** Notification type that set `state` (e.g. permission_prompt). */
  reason?: string;
  /** Short text to show with the state (the notification message). */
  note?: string;
}

/** working: a turn is running. blocked: the agent waits on you. done: the turn finished. */
export type AgentState = 'working' | 'blocked' | 'done';
export const AGENT_STATES: readonly AgentState[] = ['working', 'blocked', 'done'];

/** Claude Code notification types that mean it is waiting on you. */
const BLOCKING_NOTIFICATIONS = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);

export const TOKEN_RE = /^[a-f0-9]{16,64}$/;

export function liveDir(): string {
  return path.join(batonDir(), 'live');
}

export function liveFile(token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error('bad tab token');
  return path.join(liveDir(), `${token}.json`);
}

export function readLive(token: string): LiveAgent | null {
  const v = readJson<Partial<LiveAgent> | null>(liveFile(token), null);
  if (!v || v.v !== 1 || v.agent !== 'claude' || (v.event !== 'start' && v.event !== 'end')) return null;
  return {
    v: 1,
    agent: 'claude',
    event: v.event,
    sessionId: typeof v.sessionId === 'string' && /^[\w.-]{1,200}$/.test(v.sessionId) ? v.sessionId : undefined,
    cwd: typeof v.cwd === 'string' ? v.cwd : undefined,
    args: Array.isArray(v.args) ? keepClaudeFlags(v.args.filter((a): a is string => typeof a === 'string')) : undefined,
    at: typeof v.at === 'number' ? v.at : 0,
    state: AGENT_STATES.includes(v.state as AgentState) ? v.state : undefined,
    stateAt: typeof v.stateAt === 'number' ? v.stateAt : undefined,
    reason: typeof v.reason === 'string' && /^[\w-]{1,60}$/.test(v.reason) ? v.reason : undefined,
    note: typeof v.note === 'string' ? v.note.slice(0, 300) : undefined,
  };
}

export function removeLive(token: string): void {
  try {
    fs.unlinkSync(liveFile(token));
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------- flags

/** Flags that take one value. */
const VALUE_FLAGS = new Set([
  '--model',
  '--permission-mode',
  '--fallback-model',
  '--agent',
  '--settings',
  '--mcp-config',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
]);
/** Flags that take one or more values (until the next flag). */
const MULTI_FLAGS = new Set(['--add-dir']);
/** On/off flags. */
const BOOL_FLAGS = new Set(['--dangerously-skip-permissions', '--verbose', '--strict-mcp-config']);

/**
 * The part of a Claude Code command line that should survive a resume: model, permission
 * mode, extra folders and the like. Session choice (--resume, --continue, --session-id),
 * one-shot mode (-p) and prompts are dropped, since Baton supplies its own --resume.
 */
export function keepClaudeFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (BOOL_FLAGS.has(name) && eq < 0) {
      out.push(a);
    } else if (VALUE_FLAGS.has(name)) {
      if (eq > 0) out.push(name, a.slice(eq + 1));
      else if (i + 1 < args.length && !args[i + 1].startsWith('-')) out.push(a, args[++i]);
    } else if (MULTI_FLAGS.has(name)) {
      const vals: string[] = eq > 0 ? [a.slice(eq + 1)] : [];
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) vals.push(args[++i]);
      if (vals.length) out.push(name, ...vals);
    }
  }
  return out;
}

/** Split argv into [flag, ...values] groups (anything before the first flag is its own group). */
function flagGroups(args: string[]): string[][] {
  const groups: string[][] = [];
  for (const a of args) {
    if (a.startsWith('-') || !groups.length) groups.push([a]);
    else groups[groups.length - 1].push(a);
  }
  return groups;
}

/** Flags from the session win; settings flags fill in whatever the session did not set. */
export function mergeClaudeFlags(fromSettings: string[], fromSession: string[]): string[] {
  const name = (g: string[]) => g[0].split('=')[0];
  const sess = flagGroups(fromSession);
  const have = new Set(sess.map(name));
  const rest = flagGroups(fromSettings).filter((g) => !have.has(name(g)));
  return [...rest.flat(), ...sess.flat()];
}

/** Arguments after the Claude Code program itself in a full process command line. */
export function claudeArgsFromArgv(argv: string[]): string[] | null {
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i].replace(/\\/g, '/');
    const base = t.split('/').pop()!.toLowerCase();
    if (/^claude(\.exe|\.cmd)?$/i.test(base) || (/claude-code\//i.test(t) && /\.(c|m)?js$/i.test(base))) return argv.slice(i + 1);
  }
  return null;
}

/** Split a Windows command line the way the C runtime does. */
export function splitWindowsCommandLine(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  let started = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      let n = 0;
      while (s[i] === '\\') {
        n++;
        i++;
      }
      if (s[i] === '"') {
        cur += '\\'.repeat(Math.floor(n / 2));
        if (n % 2) cur += '"';
        else inQ = !inQ;
      } else {
        cur += '\\'.repeat(n);
        i--;
      }
      started = true;
    } else if (ch === '"') {
      if (inQ && s[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQ = !inQ;
      started = true;
    } else if ((ch === ' ' || ch === '\t') && !inQ) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** Command lines of this process's ancestors, nearest first (best effort, may be empty). */
export function ancestorCommandLines(startPid = process.ppid, depth = 6, platform: NodeJS.Platform = process.platform): string[][] {
  const out: string[][] = [];
  try {
    if (platform === 'linux') {
      let pid = startPid;
      for (let i = 0; i < depth && pid > 1; i++) {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        out.push(cmd);
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      }
    } else if (platform === 'win32') {
      const script =
        `$p=${startPid | 0}; for($i=0;$i -lt ${depth | 0};$i++){ $w=Get-CimInstance Win32_Process -Filter "ProcessId=$p"; ` +
        'if(-not $w){break}; [Console]::Out.WriteLine([string]$w.CommandLine); $p=$w.ParentProcessId }';
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      for (const line of (r.stdout || '').split(/\r?\n/)) if (line.trim()) out.push(splitWindowsCommandLine(line.trim()));
    } else {
      let pid = startPid;
      for (let i = 0; i < depth && pid > 1; i++) {
        const r = spawnSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
        const m = /^\s*(\d+)\s+(.*)$/.exec((r.stdout || '').trim());
        if (!m) break;
        out.push(m[2].split(/\s+/));
        pid = Number(m[1]);
      }
    }
  } catch {
    /* best effort */
  }
  return out;
}

// ---------------------------------------------------------------- hook

interface HookInput {
  session_id?: unknown;
  cwd?: unknown;
  hook_event_name?: unknown;
  source?: unknown;
  reason?: unknown;
  notification_type?: unknown;
  message?: unknown;
}

/** When this process started: hooks that run in the background can finish out of order. */
function processStart(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * `baton hook claude`: Claude Code runs this on SessionStart, SessionEnd, UserPromptSubmit,
 * Notification and Stop. Outside a Baton tab it does nothing. It never prints, because
 * SessionStart and UserPromptSubmit output becomes part of Claude's context.
 */
export function handleClaudeHook(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
  findArgs: () => string[] | null = defaultFindArgs,
  startedAt: number = processStart(),
): void {
  const token = env.BATON_TAB_TOKEN || '';
  if (!TOKEN_RE.test(token)) return;
  let h: HookInput;
  try {
    h = JSON.parse(input) as HookInput;
  } catch {
    return;
  }
  const event = h.hook_event_name;
  const sessionId = typeof h.session_id === 'string' && /^[\w.-]{1,200}$/.test(h.session_id) ? h.session_id : undefined;
  const cwd = typeof h.cwd === 'string' ? h.cwd : undefined;
  const prev = readLive(token);
  const at = Math.max(Date.now(), (prev?.at || 0) + 1);
  if (event === 'SessionEnd') {
    // /clear ends one session and starts the next in the same process; SessionStart follows.
    if (h.reason === 'clear') return;
    const rec: Partial<LiveAgent> = { ...(prev || {}), v: 1, agent: 'claude', event: 'end', sessionId: sessionId || prev?.sessionId, at };
    delete rec.state;
    delete rec.stateAt;
    delete rec.reason;
    delete rec.note;
    writeJson(liveFile(token), rec);
    return;
  }
  const state = hookState(h);
  if (state) {
    // A hook that started later already wrote a newer state.
    if (prev?.stateAt && prev.stateAt > startedAt) return;
    const base: LiveAgent = prev && prev.event === 'start' ? prev : { v: 1, agent: 'claude', event: 'start', sessionId, cwd, at };
    const rec: LiveAgent = { ...base, at, state, stateAt: startedAt, reason: undefined, note: undefined };
    if (!rec.sessionId && sessionId) rec.sessionId = sessionId;
    if (state === 'blocked') {
      rec.reason = typeof h.notification_type === 'string' ? h.notification_type : undefined;
      rec.note = typeof h.message === 'string' ? h.message.replace(/\s+/g, ' ').trim().slice(0, 300) : undefined;
    }
    writeJson(liveFile(token), rec);
    return;
  }
  if (event !== 'SessionStart' || !sessionId) return;
  // After /clear or /compact it is the same process with the same flags.
  const sameProcess = (h.source === 'clear' || h.source === 'compact') && prev?.args;
  let args = sameProcess ? prev!.args : undefined;
  if (!args) {
    const found = findArgs();
    if (found) args = keepClaudeFlags(found);
  }
  const rec: LiveAgent = { v: 1, agent: 'claude', event: 'start', sessionId, cwd, args, at };
  writeJson(liveFile(token), rec);
}

/** The state a UserPromptSubmit / Notification / Stop hook reports, or null for other events. */
export function hookState(h: { hook_event_name?: unknown; notification_type?: unknown }): AgentState | null {
  switch (h.hook_event_name) {
    case 'UserPromptSubmit':
      return 'working';
    case 'Stop':
      return 'done';
    case 'Notification':
      return typeof h.notification_type === 'string' && BLOCKING_NOTIFICATIONS.has(h.notification_type) ? 'blocked' : null;
    default:
      return null;
  }
}

function defaultFindArgs(): string[] | null {
  for (const argv of ancestorCommandLines()) {
    const a = claudeArgsFromArgv(argv);
    if (a) return a;
  }
  return null;
}

export function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let s = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', () => resolve(s));
  });
}
