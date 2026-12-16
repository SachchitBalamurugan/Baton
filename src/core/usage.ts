import fs from 'node:fs';
import path from 'node:path';
import { claudeDir } from './paths';
import { claudeText, claudeUsageEvents } from './claude';
import { latestCodexRateLimits } from './codex';
import { matchLimit } from './detect';
import { loadSettings, loadState, saveState, type Settings, type State } from './settings';
import { listDirs, listFiles, readText } from './util';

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
