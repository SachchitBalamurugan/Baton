import type { AgentKind } from './types';
import { stripAnsi } from './util';

export interface LimitMatch {
  agent: AgentKind;
  /** hit = the agent stopped; near = a warning that the limit is close. */
  kind: 'hit' | 'near';
  text: string;
  /** Percent used when the message says so (near warnings). */
  percent?: number;
  /** Raw reset phrase, e.g. "3pm" or "in 2 hours 13 minutes". */
  resetText?: string;
  /** Parsed reset time when we can work it out. */
  resetsAt?: number;
}

// Phrases the CLIs print. Kept specific on purpose so normal code output doesn't trigger a handoff.
const CLAUDE_HIT = [
  /Claude(?: AI)? usage limit reached/i,
  /\b(?:5-hour|weekly|session|Opus|Sonnet) limit reached\b/i,
  /You['’]ve (?:hit|reached) your (?:usage |session |weekly )?limit/i,
  /usage limit reached\s*[|∙·]/i,
];
const CLAUDE_NEAR = [
  /Approaching (?:usage|5-hour|weekly|session|Opus) limit/i,
  /You['’]ve used (\d{1,3})% of your (?:session|weekly|5-hour|usage) limit/i,
];
const CODEX_HIT = [/You['’]ve hit your usage limit/i, /usage limit (?:has been )?(?:reached|exceeded)/i];
const CODEX_NEAR = [
  /less than (\d{1,3})% of your (?:5h|weekly|daily) limit left/i,
  /you['’]ve used over (\d{1,3})% of your (?:5h|weekly|daily) limit/i,
];

export function matchLimit(agent: AgentKind, raw: string, now = new Date()): LimitMatch | null {
  const text = stripAnsi(raw);
  const hit = agent === 'claude' ? CLAUDE_HIT : CODEX_HIT;
  const near = agent === 'claude' ? CLAUDE_NEAR : CODEX_NEAR;
  for (const re of hit) {
    const m = re.exec(text);
    if (m) return withReset({ agent, kind: 'hit', text: lineAround(text, m.index) }, text, now);
  }
  for (const re of near) {
    const m = re.exec(text);
    if (m) {
      let percent = m[1] ? Number(m[1]) : undefined;
      if (percent != null && /less than/i.test(m[0])) percent = 100 - percent;
      return withReset({ agent, kind: 'near', text: lineAround(text, m.index), percent }, text, now);
    }
  }
  return null;
}

function lineAround(text: string, idx: number): string {
  const start = text.lastIndexOf('\n', idx) + 1;
  let end = text.indexOf('\n', idx);
  if (end < 0) end = text.length;
  return text.slice(start, end).trim().slice(0, 240);
}

function withReset(m: LimitMatch, text: string, now: Date): LimitMatch {
  const epoch = /limit reached\|(\d{10,13})/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    m.resetsAt = n > 1e12 ? n : n * 1000;
    m.resetText = new Date(m.resetsAt).toLocaleTimeString();
    return m;
  }
  const rel = /try again in ((?:\d+\s*(?:days?|d|hours?|h|hrs?|minutes?|mins?|m|seconds?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (rel) {
    m.resetText = `in ${rel[1].trim().replace(/[,\s]+$/, '')}`;
    m.resetsAt = now.getTime() + parseDuration(rel[1]);
    return m;
  }
  const clock = /(?:resets?|try again)(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(text);
  if (clock) {
    let h = Number(clock[1]);
    const min = clock[2] ? Number(clock[2]) : 0;
    const ap = clock[3]?.toLowerCase().replace(/\./g, '');
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h < 24 && min < 60) {
      const d = new Date(now);
      d.setHours(h, min, 0, 0);
      if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
      m.resetsAt = d.getTime();
      m.resetText = clock[0].replace(/^(?:resets?|try again)(?: at)?\s+/i, '');
    }
  }
  return m;
}

export function parseDuration(s: string): number {
  let ms = 0;
  const re = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|s)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith('d')) ms += n * 86400000;
    else if (u.startsWith('h')) ms += n * 3600000;
    else if (u.startsWith('m')) ms += n * 60000;
    else ms += n * 1000;
  }
  return ms;
}

/**
 * Watches a live terminal stream for limit messages. Keeps a small rolling window
 * (messages can arrive split across chunks) and reports each distinct message once.
 */
export class LimitWatcher {
  private buf = '';
  private reported = new Set<string>();
  constructor(private agent: AgentKind, private onMatch: (m: LimitMatch) => void, private windowSize = 4000) {}

  feed(chunk: string): void {
    this.buf = (this.buf + stripAnsi(chunk)).slice(-this.windowSize);
    const m = matchLimit(this.agent, this.buf);
    if (!m) return;
    const key = `${m.kind}:${m.text}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    // Drop what we've matched so the same message isn't seen again on the next chunk.
    this.buf = '';
    this.onMatch(m);
  }
}
