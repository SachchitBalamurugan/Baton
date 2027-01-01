import fs from 'node:fs';
import path from 'node:path';
import { codexRoots } from './paths';
import { dedupeSessions } from './claude';
import { listDirs, listFiles, parseJsonl, readHeadTail, readText, truncate } from './util';
import type { SessionInfo, Transcript } from './types';
import { matchLimit } from './detect';
import { codexOutcome, extractPatch, patchAttempts, settleCall } from './edits';

/** Codex rollout files: <codex home>/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl, in every Codex home (or the ones given). */
export function listCodexRolloutFiles(roots: string[] = codexRoots()): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    files.push(...listFiles(dir, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl')));
    if (depth < 4) for (const d of listDirs(dir)) walk(d, depth + 1);
  };
  for (const r of roots) walk(path.join(r, 'sessions'), 0);
  return files;
}

/** Wrapper lines Codex injects as "user" content that are not real prompts. */
export function isCodexInjected(text: string): boolean {
  const t = text.trim();
  return (
    !t ||
    t.startsWith('<environment_context>') ||
    t.startsWith('<user_instructions>') ||
    t.startsWith('<permissions') ||
    t.startsWith('# AGENTS.md') ||
    t.startsWith('<INSTRUCTIONS>')
  );
}

function codexUserText(l: any): string | null {
  if (l.type === 'event_msg' && l.payload?.type === 'user_message' && typeof l.payload.message === 'string') {
    return isCodexInjected(l.payload.message) ? null : l.payload.message;
  }
  return null;
}

const cache = new Map<string, { key: string; info: SessionInfo | null }>();

export function readCodexSession(file: string): SessionInfo | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const key = `${stat.size}:${stat.mtimeMs}`;
  const hit = cache.get(file);
  if (hit && hit.key === key) return hit.info;
  const { head, tail, size } = readHeadTail(file);
  const headLines = parseJsonl(head);
  const tailLines = parseJsonl(tail);
  const meta = headLines.find((l) => l.type === 'session_meta')?.payload || headLines[0]?.payload;
  const cwd = meta?.cwd || headLines.find((l) => l.payload?.cwd)?.payload?.cwd;
  if (!meta || !cwd) {
    cache.set(file, { key, info: null });
    return null;
  }
  const idFromName = path.basename(file, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1];
  const id = meta.id || idFromName || path.basename(file, '.jsonl');
  let firstPrompt: string | undefined;
  for (const l of headLines) {
    const t = codexUserText(l);
    if (t) {
      firstPrompt = t.trim();
      break;
    }
  }
  let title = '';
  for (const l of headLines.concat(tailLines)) {
    if (l.type === 'event_msg' && l.payload?.type === 'thread_name_updated' && l.payload.name) title = l.payload.name;
  }
  if (!title) title = firstPrompt ? truncate(firstPrompt, 80) : '(no prompt yet)';
  const stamps = headLines.concat(tailLines).map((l) => Date.parse(l.timestamp)).filter((n) => !Number.isNaN(n));
  const model = [...tailLines].reverse().find((l) => l.type === 'turn_context' && l.payload?.model)?.payload?.model;
  const info: SessionInfo = {
    agent: 'codex',
    id,
    cwd,
    title: truncate(title, 100),
    firstPrompt: firstPrompt ? truncate(firstPrompt, 400) : undefined,
    createdAt: Date.parse(meta.timestamp) || (stamps.length ? Math.min(...stamps) : stat.mtimeMs),
    updatedAt: Math.max(stat.mtimeMs, stamps.length ? Math.max(...stamps) : 0),
    file,
    sizeBytes: size,
    gitBranch: meta.git?.branch,
    model,
  };
  cache.set(file, { key, info });
  return info;
}

/** Codex sessions under one Codex home. */
export function listCodexSessionsIn(root: string): SessionInfo[] {
  const out: SessionInfo[] = [];
  for (const f of listCodexRolloutFiles([root])) {
    const s = readCodexSession(f);
    if (s) out.push(s);
  }
  return out;
}

/** Every Codex session in every Codex home. A session found twice shows once (the newer copy). */
export function listCodexSessions(): SessionInfo[] {
  return dedupeSessions(codexRoots().flatMap(listCodexSessionsIn));
}

/** Pull file paths out of an apply_patch body. */
export function patchFiles(patch: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(patch))) out.push(m[1].trim());
  return out;
}

export function loadCodexTranscript(file: string): Transcript {
  const lines = parseJsonl(readText(file) || '');
  const t: Transcript = { agent: 'codex', sessionId: '', cwd: '', turns: [], filesTouched: [], edits: [], commands: [], limitHits: [] };
  const touch = (f: string) => {
    const i = t.filesTouched.indexOf(f);
    if (i >= 0) t.filesTouched.splice(i, 1);
    t.filesTouched.push(f);
  };
  const fromEvent = new Set<string>();
  const addPatch = (patch: string, ts?: string, callId?: string) => {
    const tried = patchAttempts(patch, ts, callId);
    t.edits.push(...tried);
    for (const a of tried) touch(a.file);
    if (!tried.length) patchFiles(patch).forEach(touch);
  };
  for (const l of lines) {
    const p = l.payload || {};
    if (l.type === 'session_meta') {
      t.sessionId = p.id || t.sessionId;
      t.cwd = p.cwd || t.cwd;
      continue;
    }
    const u = codexUserText(l);
    if (u) {
      t.turns.push({ role: 'user', text: u.trim(), ts: l.timestamp });
      continue;
    }
    if (l.type === 'event_msg' && p.type === 'agent_message' && typeof p.message === 'string') {
      t.turns.push({ role: 'assistant', text: p.message.trim(), ts: l.timestamp });
      continue;
    }
    if (l.type === 'event_msg' && (p.type === 'error' || p.type === 'stream_error') && typeof p.message === 'string') {
      if (matchLimit('codex', p.message)) t.limitHits.push({ ts: l.timestamp, text: truncate(p.message, 200) });
      continue;
    }
    if (l.type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'local_shell_call') {
        let args: any = {};
        try {
          args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments || p.action || {};
        } catch {
          /* ignore */
        }
        const cmd = args.command;
        const cmdStr = Array.isArray(cmd) ? cmd.join('\n') : typeof cmd === 'string' ? cmd : typeof args.input === 'string' ? args.input : '';
        const patch = cmdStr ? extractPatch(cmdStr) : null;
        if (patch) addPatch(patch, l.timestamp, p.call_id || p.id);
        else if (cmdStr) t.commands.push(truncate((Array.isArray(cmd) ? cmd.join(' ') : cmdStr).replace(/^bash -lc /, ''), 200));
      } else if (p.type === 'custom_tool_call' && p.name === 'apply_patch' && typeof p.input === 'string') {
        addPatch(p.input, l.timestamp, p.call_id || p.id);
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        // Only settles calls that were patches; other outputs match no attempt.
        const r = codexOutcome(p.output);
        if (!fromEvent.has(p.call_id)) settleCall(t.edits, p.call_id, r ? r.result : 'unknown', r?.text);
      }
      continue;
    }
    if (l.type === 'event_msg' && p.type === 'patch_apply_end' && typeof p.success === 'boolean') {
      // Codex's own record of the patch, when present, beats reading the output text.
      settleCall(t.edits, p.call_id, p.success ? 'ok' : 'error', String(p.stderr || p.stdout || '').trim().slice(0, 160));
      if (p.call_id) fromEvent.add(p.call_id);
    }
  }
  if (!t.sessionId) t.sessionId = path.basename(file, '.jsonl');
  return t;
}

export interface CodexRateWindow {
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
}
export interface CodexRateLimits {
  primary?: CodexRateWindow;
  secondary?: CodexRateWindow;
  observedAt: number;
  file: string;
}

function toWindow(w: any, eventTs: number): CodexRateWindow | undefined {
  if (!w || typeof w.used_percent !== 'number') return undefined;
  let resetsAt: number | undefined;
  if (typeof w.resets_at === 'number') resetsAt = w.resets_at > 1e12 ? w.resets_at : w.resets_at * 1000;
  else if (typeof w.resets_in_seconds === 'number') resetsAt = eventTs + w.resets_in_seconds * 1000;
  return { usedPercent: w.used_percent, windowMinutes: w.window_minutes ?? w.window_mins, resetsAt };
}

/** Latest rate-limit snapshot Codex itself recorded (from token_count events). This is exact, not estimated. */
export function latestCodexRateLimits(maxFiles = 8): CodexRateLimits | null {
  const files = listCodexRolloutFiles()
    .map((f) => ({ f, m: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, maxFiles);
  let best: CodexRateLimits | null = null;
  for (const { f } of files) {
    const { tail } = readHeadTail(f, 256 * 1024);
    const lines = parseJsonl(tail);
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      const rl = l.payload?.rate_limits;
      if (l.type === 'event_msg' && l.payload?.type === 'token_count' && rl) {
        const ts = Date.parse(l.timestamp) || 0;
        if (!best || ts > best.observedAt) {
          best = { primary: toWindow(rl.primary, ts), secondary: toWindow(rl.secondary, ts), observedAt: ts, file: f };
        }
        break;
      }
    }
  }
  return best;
}

/** Non-cached tokens in a Codex usage record (cached input is left out, as Claude's cache reads are). */
function codexTokens(u: any): number {
  if (!u || typeof u !== 'object') return 0;
  const input = Number(u.input_tokens) || 0;
  const cached = Math.min(input, Number(u.cached_input_tokens) || 0);
  return Math.max(0, input - cached + (Number(u.output_tokens) || 0));
}

/**
 * Codex token usage per turn, from the token_count events in one rollout file. Codex logs a
 * running total, so each event counts what the total grew by. The first event counts only its
 * own turn, because a resumed session can start from an earlier total.
 */
export function codexUsageEvents(file: string): { ts: number; tokens: number }[] {
  const out: { ts: number; tokens: number }[] = [];
  let prev: number | null = null;
  for (const l of parseJsonl(readText(file) || '')) {
    if (l.type !== 'event_msg' || l.payload?.type !== 'token_count') continue;
    const info = l.payload.info;
    if (!info) continue;
    const ts = Date.parse(l.timestamp);
    if (Number.isNaN(ts)) continue;
    const total = info.total_token_usage ? codexTokens(info.total_token_usage) : null;
    let tokens: number;
    if (total == null) tokens = codexTokens(info.last_token_usage);
    else if (prev == null || total < prev) tokens = info.last_token_usage ? codexTokens(info.last_token_usage) : total;
    else tokens = total - prev;
    if (total != null) prev = total;
    if (tokens > 0) out.push({ ts, tokens });
  }
  return out;
}
