import fs from 'node:fs';
import path from 'node:path';
import { claudeDir } from './paths';
import { claudeText, claudeUsageEvents, readClaudeSession } from './claude';
import { codexUsageEvents, latestCodexRateLimits, listCodexRolloutFiles, readCodexSession } from './codex';
import { matchLimit } from './detect';
import { loadSettings, loadState, saveState, type Settings, type State } from './settings';
import { listDirs, listFiles, readText } from './util';
import { projectKey } from './paths';
import type { AgentKind, SessionInfo } from './types';

export interface AgentUsage {
  agent: 'claude' | 'codex';
  /** 0-100 when known. */
  percent?: number;
  /** true = reported by the agent itself; false = Baton's estimate. */
  exact: boolean;
  resetsAt?: number;
  /** One line for the status bar. */
  summary: string;
  /** Longer explanation (how the number was worked out). */
  detail: string;
  limited: boolean;
  /** Codex: weekly window. */
  weekPercent?: number;
  weekResetsAt?: number;
  /** Claude: tokens used in this 5-hour window, and the budget they are measured against (0 = not known yet). */
  tokens?: number;
  budget?: number;
  /** When the agent last reported (Codex) or when the window started (Claude). */
  since?: number;
}

const HOUR = 3600000;
const WINDOW = 5 * HOUR;

export function codexUsage(now = Date.now()): AgentUsage {
  const rl = latestCodexRateLimits();
  if (!rl || !rl.primary) {
    return { agent: 'codex', exact: false, summary: 'Codex: no data yet', detail: 'No Codex session has reported rate limits on this machine yet.', limited: false };
  }
  const p = rl.primary;
  const reset = p.resetsAt && p.resetsAt <= now;
  const percent = reset ? 0 : p.usedPercent;
  const week = rl.secondary && !(rl.secondary.resetsAt && rl.secondary.resetsAt <= now) ? rl.secondary.usedPercent : undefined;
  const weekStr = week != null ? `, week ${Math.round(week)}%` : '';
  const shown = Math.max(percent, week != null && week >= 100 ? 100 : 0);
  return {
    agent: 'codex',
    percent: shown,
    exact: true,
    resetsAt: reset ? undefined : p.resetsAt,
    weekPercent: week,
    weekResetsAt: week != null ? rl.secondary?.resetsAt : undefined,
    since: rl.observedAt,
    summary: `Codex ${Math.round(percent)}%${weekStr}`,
    detail:
      `From Codex's own rate-limit report at ${new Date(rl.observedAt).toLocaleString()}. ` +
      (reset ? 'That window has since reset.' : p.resetsAt ? `5-hour window resets ${new Date(p.resetsAt).toLocaleTimeString()}.` : ''),
    limited: shown >= 100,
  };
}

/** Group usage events into Claude's 5-hour blocks (a block starts on the hour of its first message). */
export function activeBlock(events: { ts: number; tokens: number }[], now = Date.now()): { start: number; end: number; tokens: number } | null {
  const ev = [...events].sort((a, b) => a.ts - b.ts);
  let start = -1;
  let tokens = 0;
  for (const e of ev) {
    if (start < 0 || e.ts >= start + WINDOW) {
      start = Math.floor(e.ts / HOUR) * HOUR;
      tokens = 0;
    }
    tokens += e.tokens;
  }
  if (start < 0 || now >= start + WINDOW) return null;
  return { start, end: start + WINDOW, tokens };
}

function recentClaudeFiles(since: number): string[] {
  const out: string[] = [];
  for (const dir of listDirs(path.join(claudeDir(), 'projects'))) {
    for (const f of listFiles(dir, (n) => n.endsWith('.jsonl'))) {
      try {
        if (fs.statSync(f).mtimeMs >= since) out.push(f);
      } catch {
        /* gone */
      }
    }
  }
  return out;
}

export function claudeBudget(s: Settings, st: State): number {
  if (s.claudeTokenBudget > 0) return s.claudeTokenBudget;
  const samples = st.claudeLimitSamples.map((x) => x.tokens).filter((n) => n > 0).sort((a, b) => a - b);
  return samples.length ? samples[Math.floor(samples.length / 2)] : 0;
}

export function claudeUsage(now = Date.now(), s: Settings = loadSettings(), st: State = loadState()): AgentUsage {
  const files = recentClaudeFiles(now - WINDOW - HOUR);
  const events = files.flatMap((f) => claudeUsageEvents(f));
  const block = activeBlock(events, now);
  // A limit message in the current block means Claude is stopped, whatever the estimate says.
  let hit: { resetsAt?: number } | null = null;
  if (block) {
    for (const f of files) {
      const text = readText(f) || '';
      for (const line of text.split('\n')) {
        if (!line.includes('limit')) continue;
        let l: any;
        try {
          l = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = Date.parse(l.timestamp);
        if (l.type !== 'assistant' || !ts || ts < block.start) continue;
        const said = claudeText(l.message?.content).trim();
        // Only the CLI's own short limit notice counts, not an assistant reply that mentions limits.
        if (!l.isApiErrorMessage && said.length > 400) continue;
        const m = matchLimit('claude', said, new Date(ts));
        if (m?.kind === 'hit') hit = { resetsAt: m.resetsAt };
      }
    }
  }
  const budget = claudeBudget(s, st);
  const tokens = block?.tokens || 0;
  if (hit) {
    return {
      agent: 'claude',
      percent: 100,
      exact: true,
      resetsAt: hit.resetsAt || block?.end,
      tokens,
      budget,
      since: block?.start,
      summary: 'Claude: limit reached',
      detail: 'Claude Code reported that the usage limit was reached in this 5-hour window.',
      limited: true,
    };
  }
  const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}k`);
  if (!block) {
    return { agent: 'claude', percent: budget ? 0 : undefined, exact: false, tokens: 0, budget, summary: 'Claude: idle', detail: 'No Claude Code activity in the last 5 hours.', limited: false };
  }
  const percent = budget ? Math.min(100, (tokens / budget) * 100) : undefined;
  return {
    agent: 'claude',
    percent,
    exact: false,
    resetsAt: block.end,
    tokens,
    budget,
    since: block.start,
    summary: percent != null ? `Claude ~${Math.round(percent)}%` : `Claude ${k(tokens)} tok`,
    detail:
      `Estimate: ${k(tokens)} tokens used since ${new Date(block.start).toLocaleTimeString()} (window ends ${new Date(block.end).toLocaleTimeString()}). ` +
      (budget
        ? `Budget ${k(budget)} ${s.claudeTokenBudget ? 'from your settings' : 'learned from your last limit hit'}.`
        : 'No budget yet: Baton learns it the first time Claude hits its limit, or set claudeTokenBudget in settings.'),
    limited: false,
  };
}

/** Remember how many tokens had been used when Claude hit its limit, to calibrate the estimate. */
export function recordClaudeLimitHit(now = Date.now()): void {
  const events = recentClaudeFiles(now - WINDOW - HOUR).flatMap((f) => claudeUsageEvents(f));
  const block = activeBlock(events, now);
  if (!block || block.tokens <= 0) return;
  const st = loadState();
  const samples = [...st.claudeLimitSamples, { at: now, tokens: block.tokens }].slice(-10);
  saveState({ claudeLimitSamples: samples });
}

export function allUsage(): { claude: AgentUsage; codex: AgentUsage } {
  return { claude: claudeUsage(), codex: codexUsage() };
}

/** Which agent to hand off to, given who is running low. */
export function otherAgent(a: 'claude' | 'codex'): 'claude' | 'codex' {
  return a === 'claude' ? 'codex' : 'claude';
}

export function shouldOfferHandoff(u: AgentUsage, s: Settings = loadSettings()): boolean {
  if (u.limited) return true;
  if (u.percent == null) return false;
  return u.percent >= (u.agent === 'claude' ? s.claudeHandoffPercent : s.codexHandoffPercent);
}

// ---------------------------------------------------------------- history

export interface UsageDay {
  /** Local date, YYYY-MM-DD. */
  day: string;
  /** Local midnight that starts the day. */
  start: number;
  claude: number;
  codex: number;
}

export interface UsageWindow {
  start: number;
  end: number;
  tokens: number;
}

export interface UsageTopProject {
  path: string;
  name: string;
  tokens: number;
  claude: number;
  codex: number;
}

export interface UsageTopSession {
  session: SessionInfo;
  tokens: number;
}

export interface UsageHistory {
  /** Oldest first, one entry per local day, today last. */
  days: UsageDay[];
  totals: { claude: number; codex: number };
  /** The current 5-hour window per agent (null when Claude has no active block). */
  window: { claude: UsageWindow | null; codex: UsageWindow };
  /** Most tokens in the current window, biggest first. */
  topProjects: UsageTopProject[];
  topSessions: UsageTopSession[];
  at: number;
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function filesSince(files: string[], since: number): { f: string; m: number; size: number }[] {
  const out: { f: string; m: number; size: number }[] = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      if (st.mtimeMs >= since) out.push({ f, m: st.mtimeMs, size: st.size });
    } catch {
      /* gone */
    }
  }
  // Oldest first, so messages a resumed session repeats count for the session that made them.
  return out.sort((a, b) => a.m - b.m);
}

const eventCache = new Map<string, { key: string; events: { ts: number; tokens: number; key?: string }[] }>();
function cachedEvents(x: { f: string; m: number; size: number }, read: (f: string) => { ts: number; tokens: number; key?: string }[]) {
  const key = `${x.size}:${x.m}`;
  const hit = eventCache.get(x.f);
  if (hit && hit.key === key) return hit.events;
  const events = read(x.f);
  eventCache.set(x.f, { key, events });
  return events;
}

/**
 * Tokens per day for the last `days` days, and which projects and sessions used the most in the
 * current 5-hour window. Claude tokens are input + output + cache writes per assistant message,
 * de-duplicated across files. Codex tokens are non-cached input + output from its token_count events.
 */
export function usageHistory(opts: { days?: number; now?: number; top?: number } = {}): UsageHistory {
  const now = opts.now ?? Date.now();
  const nDays = Math.max(1, Math.min(90, Math.floor(opts.days ?? 14)));
  const top = opts.top ?? 6;

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days: UsageDay[] = [];
  for (let i = nDays - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    days.push({ day: dayKey(d), start: d.getTime(), claude: 0, codex: 0 });
  }
  const since = days[0].start;
  const dayIndex = (ts: number): number => {
    if (ts < since || ts > now) return -1;
    for (let i = days.length - 1; i >= 0; i--) if (ts >= days[i].start) return i;
    return -1;
  };

  // Claude: every transcript touched since the first day, subagent files included.
  const claudeFiles: string[] = [];
  for (const dir of listDirs(path.join(claudeDir(), 'projects'))) claudeFiles.push(...listFiles(dir, (n) => n.endsWith('.jsonl')));
  // Each file is parsed once per change; messages repeated in another file (a resumed session) count once.
  const seen = new Set<string>();
  const claudeByFile = filesSince(claudeFiles, since).map((x) => ({
    f: x.f,
    events: cachedEvents(x, claudeUsageEvents).filter((e) => {
      if (!e.key) return true;
      if (seen.has(e.key)) return false;
      seen.add(e.key);
      return true;
    }),
  }));
  const claudeBlock = activeBlock(claudeByFile.flatMap((x) => x.events), now);

  // Codex: its 5-hour window is the one it reported, else the last 5 hours.
  const rl = latestCodexRateLimits();
  const p = rl?.primary;
  const codexEnd = p?.resetsAt && p.resetsAt > now ? p.resetsAt : now;
  const codexStart = codexEnd === now ? now - WINDOW : codexEnd - (p?.windowMinutes ? p.windowMinutes * 60000 : WINDOW);
  const codexByFile = filesSince(listCodexRolloutFiles(), since).map((x) => ({ f: x.f, events: cachedEvents(x, codexUsageEvents) }));

  const sessions = new Map<string, UsageTopSession>();
  const projects = new Map<string, UsageTopProject>();
  const window = { claude: claudeBlock ? { ...claudeBlock, tokens: 0 } : null, codex: { start: codexStart, end: codexEnd, tokens: 0 } };
  const totals = { claude: 0, codex: 0 };

  const add = (agent: AgentKind, file: string, events: { ts: number; tokens: number }[], win: UsageWindow | null) => {
    let inWindow = 0;
    for (const e of events) {
      const i = dayIndex(e.ts);
      if (i >= 0) {
        days[i][agent] += e.tokens;
        totals[agent] += e.tokens;
      }
      if (win && e.ts >= win.start && e.ts < win.end && e.ts <= now) inWindow += e.tokens;
    }
    if (!win || inWindow <= 0) return;
    win.tokens += inWindow;
    const info = agent === 'claude' ? readClaudeSession(file) : readCodexSession(file);
    if (!info) return;
    const sk = `${agent}:${info.id}`;
    const isSub = agent === 'claude' && path.basename(file).startsWith('agent-');
    const prev = sessions.get(sk);
    if (prev) {
      prev.tokens += inWindow;
      // Keep the main transcript's title, not a subagent's.
      if (!isSub && path.basename(prev.session.file).startsWith('agent-')) prev.session = info;
    } else sessions.set(sk, { session: info, tokens: inWindow });
    const pk = projectKey(info.cwd);
    let pr = projects.get(pk);
    if (!pr) {
      pr = { path: info.cwd, name: path.basename(info.cwd.replace(/[\\/]+$/, '')) || info.cwd, tokens: 0, claude: 0, codex: 0 };
      projects.set(pk, pr);
    }
    pr.tokens += inWindow;
    pr[agent] += inWindow;
  };
  for (const x of claudeByFile) add('claude', x.f, x.events, window.claude);
  for (const x of codexByFile) add('codex', x.f, x.events, window.codex);

  return {
    days,
    totals,
    window,
    topProjects: [...projects.values()].sort((a, b) => b.tokens - a.tokens).slice(0, top),
    topSessions: [...sessions.values()].sort((a, b) => b.tokens - a.tokens).slice(0, top),
    at: now,
  };
}
