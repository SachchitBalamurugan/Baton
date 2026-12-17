/**
 * Sub-agents started inside a Claude Code or Codex session, read from the transcripts on disk.
 * Read-only: it lists folders and reads the end of transcript files, nothing else.
 *
 * Claude Code
 *   <root>/projects/<encoded cwd>/<sessionId>.jsonl, for every root in claudeRoots().
 *   - Start: an assistant line with a content item {type:'tool_use', name:'Task' or 'Agent', id,
 *     input:{description, prompt, subagent_type, run_in_background?}}.
 *   - End: a later user line with {type:'tool_result', tool_use_id:<id>, is_error?}. is_error
 *     means failed, anything else means done. Claude Code also puts a `toolUseResult` object on
 *     that line; its totalTokens / totalToolUseCount / agentId are used when present.
 *   - Background agents: when that tool_result says the agent was launched in the background
 *     (toolUseResult.status 'async_launched', or the text says "launched"/"running" "in the
 *     background"), the agent stays running. It ends when either
 *       a) a later line names its agent id with a status word (<status>completed</status>,
 *          "completed", "failed" and the like), or
 *       b) its own transcript (below) ends with a final assistant message (stop_reason end_turn,
 *          no tool_use in it).
 *   - Newer versions write each sub-agent's own transcript to
 *     <project dir>/<sessionId>/subagents/agent-<agentId>.jsonl. When it is there it gives the
 *     tool-use count and the token count (input + cache + output of its last message). It is
 *     matched by agent id, or by its first user message being the Task prompt. Nothing depends
 *     on it being there.
 *
 * Codex CLI (checked against the openai/codex source, codex-rs, Dec 2026)
 *   Rollouts: <codex home>/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl.
 *   - Start: response_item {type:'function_call', name:'spawn_agent', namespace?:'multi_agent_v1',
 *     arguments:'{"message", "agent_type"?, "task_name"?}', call_id}.
 *   - Its function_call_output (same call_id) holds {"agent_id","nickname"} (v1) or
 *     {"task_name","nickname"} (v2). An output that isn't such an object means the spawn failed.
 *   - Each spawned agent is its own thread with its own rollout file, whose session_meta has
 *     source.subagent.thread_spawn.parent_thread_id (and parent_thread_id) set to this session.
 *     When found, its last task_started / task_complete / turn_aborted event gives the status
 *     (task_complete = done, turn_aborted = failed), its last token_count gives tokens, and its
 *     function / custom tool / shell calls after its first task_started give the tool-use count.
 *   - Without the child file, the parent's later wait / wait_agent outputs ({status:{<id>: ...}}),
 *     close_agent calls and sub_agent_activity records give the end.
 *   Codex's collab_agent_* begin/end events are not written to rollouts, so they aren't used.
 *
 * Stale rule (both agents): an agent that would still be running, while neither the session's
 * transcript nor the agent's own file has changed for STALE_MS, is reported as done with
 * stale: true. That covers sessions that were killed mid-run.
 *
 * Big files: the first read of a file takes only its last INITIAL_TAIL bytes; later reads take
 * only the bytes added since. Files that didn't change (same size and mtime) are not read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { claudeRoots, codexRoots } from './paths';
import { listDirs, listFiles, parseJsonl, truncate } from './util';
import type { AgentKind } from './types';

export interface SubagentInfo {
  id: string;
  agent: 'claude' | 'codex';
  /** Sub-agent type or agent name, e.g. 'general-purpose', 'Explore'. */
  name: string;
  /** Short description, first ~120 characters. */
  task: string;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  endedAt?: number;
  tokens?: number;
  toolUses?: number;
  /** Ran in the background (Claude) or as its own thread (Codex). */
  background?: boolean;
  /** Reported done only because nothing was written for a long time (see the stale rule). */
  stale?: boolean;
}

export interface SessionSubagents {
  sessionId: string;
  agent: 'claude' | 'codex';
  subagents: SubagentInfo[];
  updatedAt: number;
}

export interface SubagentRequest {
  agent: AgentKind;
  sessionId: string;
  cwd: string;
}

export const INITIAL_TAIL = 8 * 1024 * 1024;
export const STALE_MS = 30 * 60 * 1000;
const TASK_LEN = 120;

/** Claude tool names that start a sub-agent. */
export const CLAUDE_AGENT_TOOLS = new Set(['Task', 'Agent']);
/** Codex function names that start a sub-agent (v1 and v2 multi-agent tools). */
export const CODEX_SPAWN_TOOLS = new Set(['spawn_agent']);
const CODEX_WAIT_TOOLS = new Set(['wait', 'wait_agent']);
const CODEX_CLOSE_TOOLS = new Set(['close_agent']);

// ---------------------------------------------------------------- incremental JSONL reading

interface Tail {
  size: number;
  mtime: number;
  offset: number;
  carry: string;
}

/**
 * New complete JSON lines since the last call. `reset` is true when the file was read from the
 * start of the window again (first read, or the file shrank), so the caller drops its state.
 */
function readNew(file: string, t: Tail | undefined): { tail: Tail; lines: any[]; reset: boolean; changed: boolean } | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (t && st.size === t.size && st.mtimeMs === t.mtime) return { tail: t, lines: [], reset: false, changed: false };
  let reset = false;
  let start: number;
  let carry = '';
  if (!t || st.size < t.offset) {
    reset = true;
    start = Math.max(0, st.size - INITIAL_TAIL);
  } else {
    start = t.offset;
    carry = t.carry;
  }
  let text = '';
  const len = st.size - start;
  if (len > 0) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, start);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  if (reset && start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
  text = carry + text;
  const cut = text.lastIndexOf('\n');
  const complete = cut >= 0 ? text.slice(0, cut + 1) : '';
  const rest = cut >= 0 ? text.slice(cut + 1) : text;
  return { tail: { size: st.size, mtime: st.mtimeMs, offset: st.size, carry: rest }, lines: parseJsonl(complete), reset, changed: true };
}

function ts(v: unknown): number {
  const n = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN;
  return Number.isNaN(n) ? 0 : n;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function shortTask(s: unknown): string {
  return typeof s === 'string' ? truncate(s, TASK_LEN) : '';
}

/** Tokens as Claude Code counts them: input, cache writes, cache reads and output of one message. */
function claudeMessageTokens(u: any): number {
  if (!u || typeof u !== 'object') return 0;
  return (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.output_tokens) || 0);
}

function stamp(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- Claude

interface ClaudeAgent extends SubagentInfo {
  prompt: string;
  agentId?: string;
  /** Launched in the background and not seen ending yet. */
  async?: boolean;
}

interface ClaudeState {
  tail?: Tail;
  agents: Map<string, ClaudeAgent>;
  lastWrite: number;
}

interface SubFileState {
  tail?: Tail;
  agentId?: string;
  firstPrompt?: string;
  toolIds: Set<string>;
  tokens?: number;
  /** The last assistant message ended the turn with no tool call. */
  finished: boolean;
  finishedAt?: number;
  lastWrite: number;
}

const claudeFiles = new Map<string, string>();
const claudeStates = new Map<string, ClaudeState>();
const subFiles = new Map<string, SubFileState>();

/** Claude Code's folder name for a project path. */
export function claudeProjectFolder(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** The session's transcript, looked up in the cwd's folder of each root first, then in every project folder. */
export function findClaudeTranscript(sessionId: string, cwd: string, roots: string[] = claudeRoots()): string | null {
  const known = claudeFiles.get(sessionId);
  if (known && fs.existsSync(known)) return known;
  const name = `${sessionId}.jsonl`;
  const candidates: string[] = [];
  if (cwd) for (const r of roots) candidates.push(path.join(r, 'projects', claudeProjectFolder(cwd), name));
  for (const r of roots) for (const d of listDirs(path.join(r, 'projects'))) candidates.push(path.join(d, name));
  let best: string | null = null;
  let bestM = -1;
  for (const c of candidates) {
    const m = stamp(c);
    if (m > bestM) {
      best = c;
      bestM = m;
    }
  }
  if (best && bestM > 0) claudeFiles.set(sessionId, best);
  return bestM > 0 ? best : null;
}

const BACKGROUND_RE = /\b(launched|running|started|is running|continues?)\b[^.\n]{0,40}\bin the background\b|\basync(hronous)? agent\b|\basync_launched\b/i;

function endWord(text: string): 'done' | 'failed' | null {
  const tag = text.match(/<status>\s*([a-z_]+)\s*<\/status>/i)?.[1]?.toLowerCase();
  const word = tag || text.match(/\b(completed|finished|succeeded|done|failed|errored|error|killed|cancell?ed|stopped)\b/i)?.[1]?.toLowerCase();
  if (!word) return null;
  if (/^(completed|finished|succeeded|done|success)$/.test(word)) return 'done';
  if (/^(failed|errored|error|killed|cancell?ed|stopped)$/.test(word)) return 'failed';
  return null;
}

function applyClaudeLine(st: ClaudeState, l: any) {
  const time = ts(l.timestamp);
  if (l.type === 'assistant' && !l.isSidechain && Array.isArray(l.message?.content)) {
    for (const p of l.message.content) {
      if (!p || p.type !== 'tool_use' || !CLAUDE_AGENT_TOOLS.has(p.name) || typeof p.id !== 'string') continue;
      if (st.agents.has(p.id)) continue;
      const inp = p.input || {};
      st.agents.set(p.id, {
        id: p.id,
        agent: 'claude',
        name: typeof inp.subagent_type === 'string' && inp.subagent_type ? inp.subagent_type : 'general-purpose',
        task: shortTask(inp.description) || shortTask(inp.prompt) || '(no description)',
        prompt: typeof inp.prompt === 'string' ? inp.prompt : '',
        status: 'running',
        startedAt: time,
        background: inp.run_in_background === true || undefined,
      });
    }
    return;
  }
  if (l.type !== 'user' || l.isSidechain) return;
  const content = l.message?.content;
  if (Array.isArray(content)) {
    for (const p of content) {
      if (!p || p.type !== 'tool_result') continue;
      const a = st.agents.get(p.tool_use_id);
      if (!a) continue;
      const r = l.toolUseResult && typeof l.toolUseResult === 'object' ? l.toolUseResult : {};
      const text = textOf(p.content);
      if (typeof r.agentId === 'string') a.agentId = r.agentId;
      if (typeof r.totalTokens === 'number') a.tokens = r.totalTokens;
      if (typeof r.totalToolUseCount === 'number') a.toolUses = r.totalToolUseCount;
      const launched = !p.is_error && (r.status === 'async_launched' || r.isAsync === true || BACKGROUND_RE.test(text));
      if (launched) {
        a.background = true;
        a.async = true;
        if (!a.agentId) a.agentId = text.match(/\bagent[_ ]?id\b[:= ]*["'`]?([\w-]{6,})/i)?.[1];
      } else {
        a.status = p.is_error ? 'failed' : 'done';
        a.endedAt = time || undefined;
        a.async = false;
      }
    }
  }
  // A later notice about a background agent (task notification, system reminder, plain text).
  const asyncs = [...st.agents.values()].filter((a) => a.async && a.agentId);
  if (!asyncs.length) return;
  const text = textOf(content);
  if (!text) return;
  for (const a of asyncs) {
    const i = text.indexOf(a.agentId!);
    if (i < 0) continue;
    const near = text.slice(Math.max(0, i - 300), i + 600);
    const end = endWord(near);
    if (!end) continue;
    a.status = end;
    a.endedAt = time || undefined;
    a.async = false;
  }
}

function readSubFile(file: string): SubFileState {
  let s = subFiles.get(file);
  const r = readNew(file, s?.tail);
  if (!s || r?.reset) {
    s = { toolIds: new Set(), finished: false, lastWrite: 0 };
    subFiles.set(file, s);
  }
  if (!r) return s;
  s.tail = r.tail;
  s.lastWrite = r.tail.mtime;
  for (const l of r.lines) {
    if (!s.agentId && typeof l.agentId === 'string') s.agentId = l.agentId;
    if (l.type === 'user' && s.firstPrompt == null) {
      const t = textOf(l.message?.content);
      if (t) s.firstPrompt = t;
    }
    if (l.type === 'user') {
      s.finished = false;
      continue;
    }
    if (l.type !== 'assistant' || !l.message) continue;
    const parts = Array.isArray(l.message.content) ? l.message.content : [];
    let tool = false;
    for (const p of parts) {
      if (p?.type === 'tool_use' && typeof p.id === 'string') {
        s.toolIds.add(p.id);
        tool = true;
      }
    }
    const tok = claudeMessageTokens(l.message.usage);
    if (tok) s.tokens = tok;
    s.finished = !tool && l.message.stop_reason === 'end_turn';
    if (s.finished) s.finishedAt = ts(l.timestamp) || undefined;
  }
  return s;
}

function claudeSubagentFiles(transcript: string): string[] {
  const dir = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents');
  return listFiles(dir, (n) => n.startsWith('agent-') && n.endsWith('.jsonl'));
}

/** Sub-agents of one Claude Code session, from its transcript file. */
export function claudeSubagentsFromFile(file: string, now = Date.now()): SubagentInfo[] {
  let st = claudeStates.get(file);
  const r = readNew(file, st?.tail);
  if (!st || r?.reset) {
    st = { agents: new Map(), lastWrite: 0 };
    claudeStates.set(file, st);
  }
  if (!r) return [];
  st.tail = r.tail;
  st.lastWrite = r.tail.mtime;
  for (const l of r.lines) applyClaudeLine(st, l);

  const subs = claudeSubagentFiles(file).map((f) => readSubFile(f));
  const used = new Set<SubFileState>();
  const out: SubagentInfo[] = [];
  for (const a of st.agents.values()) {
    let sub = subs.find((s) => !used.has(s) && a.agentId && s.agentId === a.agentId);
    if (!sub && a.prompt) sub = subs.find((s) => !used.has(s) && s.firstPrompt != null && s.firstPrompt.trim() === a.prompt.trim());
    if (sub) used.add(sub);
    const info: SubagentInfo = { id: a.id, agent: 'claude', name: a.name, task: a.task, status: a.status, startedAt: a.startedAt };
    if (a.endedAt) info.endedAt = a.endedAt;
    if (a.background) info.background = true;
    info.toolUses = a.toolUses ?? (sub ? sub.toolIds.size : undefined);
    info.tokens = a.tokens ?? sub?.tokens;
    if (info.toolUses == null) delete info.toolUses;
    if (info.tokens == null) delete info.tokens;
    if (a.async && a.status === 'running' && sub?.finished) {
      info.status = 'done';
      if (sub.finishedAt) info.endedAt = sub.finishedAt;
    }
    if (info.status === 'running' && now - Math.max(st.lastWrite, sub?.lastWrite || 0) > STALE_MS) {
      info.status = 'done';
      info.stale = true;
    }
    out.push(info);
  }
  return out;
}

// ---------------------------------------------------------------- Codex

interface CodexAgent extends SubagentInfo {
  callId: string;
  /** Thread id (v1 agent_id) or canonical task name (v2), from the spawn output. */
  ref?: string;
}

interface CodexState {
  tail?: Tail;
  agents: Map<string, CodexAgent>;
  /** Ends the parent saw, by agent ref, before or after the spawn output (wait / close / activity). */
  ends: Map<string, { status: 'done' | 'failed'; at: number }>;
  /** call_ids of wait / wait_agent calls, whose outputs carry agent statuses. */
  waits: Set<string>;
  startedAt: number;
  lastWrite: number;
}

interface ChildMeta {
  key: string;
  id?: string;
  parent?: string;
  nickname?: string;
  role?: string;
  path?: string;
  startedAt: number;
}

interface ChildState {
  tail?: Tail;
  status: 'running' | 'done' | 'failed';
  endedAt?: number;
  started: boolean;
  toolUses: number;
  tokens?: number;
  lastWrite: number;
}

const codexFiles = new Map<string, { file: string | null; at: number }>();
const codexStates = new Map<string, CodexState>();
const childMetas = new Map<string, ChildMeta>();
const childStates = new Map<string, ChildState>();

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** Rollout files under one Codex home, skipping date folders older than `since` (YYYY/MM/DD). */
function rolloutFiles(root: string, since?: string): string[] {
  const out: string[] = [];
  const base = path.join(root, 'sessions');
  out.push(...listFiles(base, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl')));
  for (const y of listDirs(base)) {
    const yn = path.basename(y);
    if (since && yn < since.slice(0, 4)) continue;
    for (const m of listDirs(y)) {
      const mn = `${yn}/${path.basename(m)}`;
      if (since && mn < since.slice(0, 7)) continue;
      out.push(...listFiles(m, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl')));
      for (const d of listDirs(m)) {
        if (since && `${mn}/${path.basename(d)}` < since) continue;
        out.push(...listFiles(d, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl')));
      }
    }
  }
  return out;
}

/** The rollout file of a Codex session (by the uuid at the end of its name). Misses are retried every 15 s. */
export function findCodexRollout(sessionId: string, roots: string[] = codexRoots(), now = Date.now()): string | null {
  const hit = codexFiles.get(sessionId);
  if (hit && hit.file && fs.existsSync(hit.file)) return hit.file;
  if (hit && !hit.file && now - hit.at < 15000) return null;
  const want = sessionId.toLowerCase();
  let file: string | null = null;
  for (const r of roots) {
    for (const f of rolloutFiles(r)) {
      if (f.match(UUID_RE)?.[1]?.toLowerCase() === want) {
        file = f;
        break;
      }
    }
    if (file) break;
  }
  codexFiles.set(sessionId, { file, at: now });
  return file;
}

function parseArgs(v: unknown): any {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return {};
  try {
    return JSON.parse(v) || {};
  } catch {
    return {};
  }
}

/** A function_call_output's output as an object, when it is JSON. */
function parseOutput(v: unknown): any {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as any;
    if (typeof o.content === 'string') return parseArgs(o.content);
    if (Array.isArray(o.content)) return parseArgs(textOf(o.content));
    return o;
  }
  if (Array.isArray(v)) return parseArgs(textOf(v));
  return parseArgs(v);
}

/** Codex AgentStatus as serialized: "running", "shutdown", {"completed": ...}, {"errored": ...}. */
function codexStatus(s: unknown): 'running' | 'done' | 'failed' | null {
  const k = typeof s === 'string' ? s : s && typeof s === 'object' ? Object.keys(s)[0] : '';
  if (k === 'completed' || k === 'shutdown' || k === 'not_found') return 'done';
  if (k === 'errored') return 'failed';
  if (k === 'running' || k === 'pending_init' || k === 'interrupted') return 'running';
  return null;
}

function codexEnd(st: CodexState, ref: unknown, status: 'done' | 'failed' | null, at: number) {
  if (typeof ref !== 'string' || !ref || !status) return;
  if (!st.ends.has(ref)) st.ends.set(ref, { status, at });
}

function applyCodexLine(st: CodexState, l: any) {
  const p = l.payload || {};
  const time = ts(l.timestamp);
  if (l.type === 'session_meta') {
    st.startedAt = ts(p.timestamp) || time || st.startedAt;
    return;
  }
  if (l.type === 'response_item' && p.type === 'function_call' && typeof p.name === 'string') {
    const args = parseArgs(p.arguments);
    if (CODEX_SPAWN_TOOLS.has(p.name) && typeof p.call_id === 'string' && !st.agents.has(p.call_id)) {
      const message = typeof args.message === 'string' ? args.message : textOf(args.items);
      st.agents.set(p.call_id, {
        id: p.call_id,
        callId: p.call_id,
        agent: 'codex',
        name: (typeof args.agent_type === 'string' && args.agent_type) || (typeof args.task_name === 'string' && args.task_name) || 'agent',
        task: shortTask(message) || shortTask(args.task_name) || '(no description)',
        status: 'running',
        startedAt: time,
        background: true,
      });
    } else if (CODEX_CLOSE_TOOLS.has(p.name)) {
      codexEnd(st, args.id ?? args.target ?? args.agent_id, 'done', time);
    }
    if (CODEX_WAIT_TOOLS.has(p.name) && typeof p.call_id === 'string') st.waits.add(p.call_id);
    return;
  }
  if (l.type === 'response_item' && p.type === 'function_call_output' && typeof p.call_id === 'string') {
    const out = parseOutput(p.output);
    const a = st.agents.get(p.call_id);
    if (a) {
      const ref = typeof out.agent_id === 'string' ? out.agent_id : typeof out.task_name === 'string' ? out.task_name : undefined;
      if (ref) {
        a.ref = ref;
        if (typeof out.nickname === 'string' && out.nickname && a.name === 'agent') a.name = out.nickname;
      } else {
        a.status = 'failed';
        a.endedAt = time || undefined;
      }
      return;
    }
    // wait / wait_agent (v1): {status: {<agent id>: AgentStatus}, timed_out}
    if (st.waits.has(p.call_id) && out && typeof out.status === 'object' && out.status && !Array.isArray(out.status)) {
      for (const [ref, s] of Object.entries(out.status)) {
        const c = codexStatus(s);
        if (c && c !== 'running') codexEnd(st, ref, c, time);
      }
    }
    return;
  }
  if (l.type === 'event_msg' && p.type === 'sub_agent_activity') {
    if (p.kind === 'completed') codexEnd(st, p.agent_thread_id, 'done', ts(p.occurred_at_ms) || time);
    return;
  }
  if (l.type === 'event_msg' && p.type === 'item_completed' && p.item && /sub_?agent_?activity/i.test(String(p.item.type)) && p.item.kind === 'completed') {
    codexEnd(st, p.item.agent_thread_id, 'done', time);
  }
}

/** First line of a rollout (session_meta), read cheaply and cached; it never changes. */
function childMeta(file: string): ChildMeta | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = childMetas.get(file);
  if (hit) return hit;
  let first = '';
  const fd = fs.openSync(file, 'r');
  try {
    let pos = 0;
    const chunk = Buffer.alloc(64 * 1024);
    while (pos < Math.min(st.size, 4 * 1024 * 1024)) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      first += chunk.subarray(0, n).toString('utf8');
      pos += n;
      if (first.includes('\n')) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  const nl = first.indexOf('\n');
  if (nl < 0) return null; // first line not written yet: look again next time
  const meta = parseJsonl(first.slice(0, nl))[0];
  const p = meta?.type === 'session_meta' ? meta.payload || {} : {};
  const spawn = p.source?.subagent?.thread_spawn || {};
  const parent = spawn.parent_thread_id || (p.forked_from_id ? undefined : p.parent_thread_id);
  const m: ChildMeta = {
    key: file,
    id: p.id,
    parent: typeof parent === 'string' ? parent : undefined,
    nickname: spawn.agent_nickname || p.agent_nickname,
    role: spawn.agent_role || spawn.agent_type || p.agent_role,
    path: spawn.agent_path || p.agent_path,
    startedAt: ts(p.timestamp) || ts(meta?.timestamp),
  };
  childMetas.set(file, m);
  return m;
}

function readChild(file: string): ChildState {
  let s = childStates.get(file);
  const r = readNew(file, s?.tail);
  if (!s || r?.reset) {
    s = { status: 'running', started: false, toolUses: 0, lastWrite: 0 };
    childStates.set(file, s);
  }
  if (!r) return s;
  s.tail = r.tail;
  s.lastWrite = r.tail.mtime;
  for (const l of r.lines) {
    const p = l.payload || {};
    if (l.type === 'event_msg') {
      if (p.type === 'task_started' || p.type === 'turn_started') {
        s.started = true;
        s.status = 'running';
        s.endedAt = undefined;
      } else if (p.type === 'task_complete' || p.type === 'turn_complete') {
        s.status = 'done';
        s.endedAt = ts(l.timestamp) || undefined;
      } else if (p.type === 'turn_aborted') {
        s.status = 'failed';
        s.endedAt = ts(l.timestamp) || undefined;
      } else if (p.type === 'token_count' && p.info?.total_token_usage) {
        const u = p.info.total_token_usage;
        s.tokens = Number(u.total_tokens) || (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) || s.tokens;
      }
    } else if (l.type === 'response_item' && s.started && (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call')) {
      s.toolUses++;
    }
  }
  return s;
}

/** Child rollouts of a Codex session: files whose session_meta names it as the parent. */
function codexChildren(sessionId: string, since: number, roots: string[]): { meta: ChildMeta; file: string }[] {
  const day = since ? new Date(since - 86400000) : undefined;
  const sinceDir = day ? `${day.getFullYear()}/${String(day.getMonth() + 1).padStart(2, '0')}/${String(day.getDate()).padStart(2, '0')}` : undefined;
  const out: { meta: ChildMeta; file: string }[] = [];
  for (const r of roots) {
    for (const f of rolloutFiles(r, sinceDir)) {
      const m = childMeta(f);
      if (m && m.parent === sessionId) out.push({ meta: m, file: f });
    }
  }
  return out;
}

/** Sub-agents of one Codex session, from its rollout file and its children's rollouts. */
export function codexSubagentsFromFile(file: string, sessionId: string, roots: string[] = codexRoots(), now = Date.now()): SubagentInfo[] {
  let st = codexStates.get(file);
  const r = readNew(file, st?.tail);
  if (!st || r?.reset) {
    st = { agents: new Map(), ends: new Map(), waits: new Set(), startedAt: 0, lastWrite: 0 };
    codexStates.set(file, st);
  }
  if (!r) return [];
  st.tail = r.tail;
  st.lastWrite = r.tail.mtime;
  for (const l of r.lines) applyCodexLine(st, l);
  const first = [...st.agents.values()].reduce((m, a) => (a.startedAt && (!m || a.startedAt < m) ? a.startedAt : m), 0);
  const children = st.agents.size || st.ends.size ? codexChildren(sessionId, st.startedAt || first || now, roots) : [];
  const used = new Set<string>();
  const out: SubagentInfo[] = [];
  for (const a of st.agents.values()) {
    const info: SubagentInfo = { id: a.id, agent: 'codex', name: a.name, task: a.task, status: a.status, startedAt: a.startedAt, background: true };
    if (a.endedAt) info.endedAt = a.endedAt;
    const child = a.ref ? children.find((c) => !used.has(c.file) && (c.meta.id === a.ref || c.meta.path === a.ref || (c.meta.path && c.meta.path.endsWith('/' + a.ref)))) : undefined;
    let lastWrite = st.lastWrite;
    if (child) {
      used.add(child.file);
      const cs = readChild(child.file);
      lastWrite = Math.max(lastWrite, cs.lastWrite);
      if (info.status !== 'failed') {
        info.status = cs.status;
        if (cs.endedAt) info.endedAt = cs.endedAt;
      }
      if (cs.started) info.toolUses = cs.toolUses;
      if (cs.tokens) info.tokens = cs.tokens;
      if (info.name === 'agent' && (child.meta.role || child.meta.nickname)) info.name = (child.meta.role || child.meta.nickname)!;
    } else if (a.ref && info.status === 'running') {
      const end = st.ends.get(a.ref);
      if (end) {
        info.status = end.status;
        info.endedAt = end.at || undefined;
      }
    }
    if (info.status === 'running' && now - lastWrite > STALE_MS) {
      info.status = 'done';
      info.stale = true;
    }
    out.push(info);
  }
  return out;
}

// ---------------------------------------------------------------- entry point

/** Sub-agents for each requested session. A session whose transcript isn't found comes back with none. */
export function listSubagents(req: SubagentRequest[], now = Date.now()): SessionSubagents[] {
  const out: SessionSubagents[] = [];
  let croots: string[] | null = null;
  let xroots: string[] | null = null;
  for (const q of req) {
    if (q.agent !== 'claude' && q.agent !== 'codex') continue;
    let subagents: SubagentInfo[] = [];
    let updatedAt = 0;
    try {
      if (q.agent === 'claude') {
        const f = findClaudeTranscript(q.sessionId, q.cwd, (croots ??= claudeRoots()));
        if (f) {
          subagents = claudeSubagentsFromFile(f, now);
          updatedAt = claudeStates.get(f)?.lastWrite || 0;
        }
      } else {
        xroots ??= codexRoots();
        const f = findCodexRollout(q.sessionId, xroots, now);
        if (f) {
          subagents = codexSubagentsFromFile(f, q.sessionId, xroots, now);
          updatedAt = codexStates.get(f)?.lastWrite || 0;
        }
      }
    } catch {
      subagents = [];
    }
    for (const s of subagents) if (s.endedAt) updatedAt = Math.max(updatedAt, s.endedAt);
    out.push({ sessionId: q.sessionId, agent: q.agent, subagents: subagents.sort((a, b) => a.startedAt - b.startedAt), updatedAt });
  }
  return out;
}

/** Forget every cached read (tests). */
export function resetSubagentCache(): void {
  claudeFiles.clear();
  claudeStates.clear();
  subFiles.clear();
  codexFiles.clear();
  codexStates.clear();
  childMetas.clear();
  childStates.clear();
}
