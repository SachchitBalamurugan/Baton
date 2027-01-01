import fs from 'node:fs';
import path from 'node:path';
import { claudeRoots } from './paths';
import { listDirs, listFiles, parseJsonl, readHeadTail, readText, truncate } from './util';
import type { SessionInfo, Transcript, Turn } from './types';
import { matchLimit } from './detect';
import { claudeEditAttempts, resultText, settleCall } from './edits';

/** Text from a Claude message content (string or content-part array). Skips tool results. */
export function claudeText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p: any) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p: any) => p.text)
    .join('\n');
}

/** True for user lines that are real prompts, not tool results, slash-command plumbing or caveats. */
export function isRealUserLine(l: any): boolean {
  if (!l || l.type !== 'user' || l.isMeta || l.isSidechain) return false;
  const c = l.message?.content;
  if (Array.isArray(c) && c.some((p: any) => p?.type === 'tool_result')) return false;
  const t = claudeText(c).trim();
  if (!t) return false;
  if (/^<(command-|local-command|bash-|system-reminder)/.test(t)) return false;
  if (t.startsWith('Caveat: The messages below')) return false;
  if (t.startsWith('[Request interrupted')) return false;
  return true;
}

const cache = new Map<string, { key: string; info: SessionInfo | null }>();

export function readClaudeSession(file: string): SessionInfo | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const st = { size: stat.size, m: stat.mtimeMs };
  const key = `${st.size}:${st.m}`;
  const hit = cache.get(file);
  if (hit && hit.key === key) return hit.info;
  const { head, tail, size } = readHeadTail(file);

  const headLines = parseJsonl(head);
  const tailLines = parseJsonl(tail);
  const all = headLines.concat(tailLines);
  const withCwd = headLines.find((l) => typeof l.cwd === 'string') || tailLines.find((l) => typeof l.cwd === 'string');
  if (!withCwd) {
    cache.set(file, { key, info: null });
    return null;
  }
  const id = withCwd.sessionId || path.basename(file, '.jsonl');
  const firstUser = headLines.find(isRealUserLine);
  const firstPrompt = firstUser ? claudeText(firstUser.message.content).trim() : undefined;
  let title = '';
  for (const l of all) {
    if (l.type === 'custom-title' && typeof l.customTitle === 'string') title = l.customTitle;
  }
  if (!title) {
    for (const l of all) if (l.type === 'summary' && typeof l.summary === 'string') title = l.summary;
  }
  if (!title) title = firstPrompt ? truncate(firstPrompt, 80) : '(no prompt yet)';
  const stamps = all.map((l) => Date.parse(l.timestamp)).filter((n) => !Number.isNaN(n));
  const model = [...tailLines].reverse().find((l) => l.type === 'assistant' && l.message?.model)?.message?.model;
  const info: SessionInfo = {
    agent: 'claude',
    id,
    cwd: withCwd.cwd,
    title: truncate(title, 100),
    firstPrompt: firstPrompt ? truncate(firstPrompt, 400) : undefined,
    createdAt: stamps.length ? Math.min(...stamps) : st.m,
    updatedAt: Math.max(st.m, stamps.length ? Math.max(...stamps) : 0),
    file,
    sizeBytes: size,
    gitBranch: [...all].reverse().find((l) => l.gitBranch)?.gitBranch || undefined,
    model,
  };
  cache.set(file, { key, info });
  return info;
}

/** Transcript folders (<root>/projects/<folder>) across every Claude config folder, or one root. */
export function claudeProjectDirs(roots: string[] = claudeRoots()): string[] {
  return roots.flatMap((r) => listDirs(path.join(r, 'projects')));
}

/** Top-level sessions under one Claude config folder (subagent files skipped). */
export function listClaudeSessionsIn(root: string): SessionInfo[] {
  const out: SessionInfo[] = [];
  for (const dir of claudeProjectDirs([root])) {
    for (const f of listFiles(dir, (n) => n.endsWith('.jsonl') && !n.startsWith('agent-'))) {
      const s = readClaudeSession(f);
      if (s) out.push(s);
    }
  }
  return out;
}

/** Keep one session per id: the copy updated last. */
export function dedupeSessions(list: SessionInfo[]): SessionInfo[] {
  const byId = new Map<string, SessionInfo>();
  for (const s of list) {
    const prev = byId.get(s.id);
    if (!prev || s.updatedAt > prev.updatedAt) byId.set(s.id, s);
  }
  return [...byId.values()];
}

/**
 * Every Claude Code session on this machine (top-level transcripts only, not subagent files),
 * from every Claude config folder. A session copied into two folders shows once.
 */
export function listClaudeSessions(): SessionInfo[] {
  return dedupeSessions(claudeRoots().flatMap(listClaudeSessionsIn));
}

export function loadClaudeTranscript(file: string): Transcript {
  const lines = parseJsonl(readText(file) || '');
  const t: Transcript = { agent: 'claude', sessionId: '', cwd: '', turns: [], filesTouched: [], edits: [], commands: [], limitHits: [] };
  const seenAssistant = new Set<string>();
  for (const l of lines) {
    if (!t.cwd && l.cwd) t.cwd = l.cwd;
    if (!t.sessionId && l.sessionId) t.sessionId = l.sessionId;
    if (l.isSidechain) continue;
    if (l.type === 'user' && Array.isArray(l.message?.content)) {
      // Tool answers: record whether each edit worked.
      for (const p of l.message.content) {
        if (p?.type !== 'tool_result' || typeof p.tool_use_id !== 'string') continue;
        const text = resultText(p.content);
        const rejected = /doesn't want to (proceed|take this action)|tool use was rejected/i.test(text);
        settleCall(t.edits, p.tool_use_id, p.is_error ? 'error' : 'ok', rejected ? 'the user rejected it' : text);
      }
    }
    if (isRealUserLine(l)) {
      t.turns.push({ role: 'user', text: claudeText(l.message.content).trim(), ts: l.timestamp });
      continue;
    }
    if (l.type !== 'assistant' || !l.message) continue;
    const content = Array.isArray(l.message.content) ? l.message.content : [];
    for (const part of content) {
      if (part?.type === 'tool_use') {
        const inp = part.input || {};
        const tried = claudeEditAttempts(part, l.timestamp);
        if (tried.length) {
          // Claude logs a message once per content block; don't count the same call twice.
          const fresh = tried.filter((a) => !a.callId || !t.edits.some((e) => e.callId === a.callId));
          t.edits.push(...fresh);
          for (const a of tried) pushUnique(t.filesTouched, a.file);
        } else if (part.name === 'Bash' && typeof inp.command === 'string') {
          t.commands.push(truncate(inp.command, 200));
        }
      }
    }
    const text = claudeText(content).trim();
    if (!text) continue;
    const lim = matchLimit('claude', text);
    if (lim && (l.isApiErrorMessage || lim.kind === 'hit')) t.limitHits.push({ ts: l.timestamp, text: truncate(text, 200) });
    if (l.isApiErrorMessage) continue;
    // Claude logs one line per content block of the same message; merge consecutive text.
    const mid = l.message.id || l.uuid;
    const prev = t.turns[t.turns.length - 1];
    if (prev && prev.role === 'assistant' && mid && seenAssistant.has(mid)) prev.text += '\n' + text;
    else t.turns.push({ role: 'assistant', text, ts: l.timestamp });
    if (mid) seenAssistant.add(mid);
  }
  if (!t.sessionId) t.sessionId = path.basename(file, '.jsonl');
  return t;
}

function pushUnique(arr: string[], v: string) {
  const i = arr.indexOf(v);
  if (i >= 0) arr.splice(i, 1);
  arr.push(v);
}

/**
 * Claude token usage per assistant message (deduped), for the usage estimate. Pass a shared
 * `seen` set to also skip messages already counted in another file (a resumed session repeats them).
 */
export function claudeUsageEvents(file: string, seen: Set<string> = new Set()): { ts: number; tokens: number; output: number; key?: string }[] {
  const out: { ts: number; tokens: number; output: number; key?: string }[] = [];
  for (const l of parseJsonl(readText(file) || '')) {
    if (l.type !== 'assistant' || !l.message?.usage) continue;
    const k = `${l.message.id || ''}:${l.requestId || ''}`;
    if (k !== ':' && seen.has(k)) continue;
    seen.add(k);
    const u = l.message.usage;
    const ts = Date.parse(l.timestamp);
    if (Number.isNaN(ts)) continue;
    const output = u.output_tokens || 0;
    const tokens = (u.input_tokens || 0) + output + (u.cache_creation_input_tokens || 0);
    out.push({ ts, tokens, output, key: k !== ':' ? k : undefined });
  }
  return out;
}
