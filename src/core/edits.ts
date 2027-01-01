import fs from 'node:fs';
import path from 'node:path';
import type { EditAttempt, EditChange, EditResult } from './types';

/*
 * Did an agent's edits reach the disk?
 *
 * The transcript says what the agent tried and, usually, what the tool answered. The answer can
 * be missing (the agent was stopped mid-edit), wrong about the present (someone changed the file
 * afterwards), or absent for a whole class of change (shell commands). So each edit is checked
 * against the file as it is now: is the new text there, is the old text still there, or neither.
 * Where the two sources don't settle it, the verdict is "unclear", never a guess.
 */

export type EditVerdict = 'landed' | 'not-landed' | 'unclear' | 'replaced';

export interface EditCheck {
  attempt: EditAttempt;
  /** Absolute path that was checked (the rename target for a Codex move). */
  path: string;
  verdict: EditVerdict;
  /** Plain-words reason, for the brief. Empty when it landed with nothing to add. */
  reason: string;
  /** For a change that didn't land: the old and new text, to redo it. */
  change?: EditChange;
}

export interface FileCheck {
  path: string;
  verdict: 'landed' | 'not-landed' | 'unclear';
  checks: EditCheck[];
}

// ---------------------------------------------------------------- transcript helpers

/** Short single-paragraph text of a tool answer (string or content-part array), without tool_use_error tags. */
export function resultText(content: unknown, max = 160): string {
  let s = '';
  if (typeof content === 'string') s = content;
  else if (Array.isArray(content)) s = content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join(' ');
  s = s.replace(/<\/?tool_use_error>/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Edit attempts from one Claude Code tool_use part, or [] if it isn't a file edit. */
export function claudeEditAttempts(part: any, ts?: string): EditAttempt[] {
  if (!part || part.type !== 'tool_use' || !EDIT_TOOLS.has(part.name)) return [];
  const inp = part.input || {};
  const base = { tool: part.name as string, ts, result: 'none' as EditResult, callId: typeof part.id === 'string' ? part.id : undefined };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (part.name === 'NotebookEdit') {
    if (!inp.notebook_path) return [];
    return [{ ...base, file: inp.notebook_path, op: 'notebook', notebook: { cellId: inp.cell_id || undefined, source: str(inp.new_source), mode: inp.edit_mode || 'replace' } }];
  }
  if (!inp.file_path) return [];
  if (part.name === 'Write') return [{ ...base, file: inp.file_path, op: 'write', content: str(inp.content) }];
  if (part.name === 'Edit') return [{ ...base, file: inp.file_path, op: 'edit', changes: [{ old: str(inp.old_string), new: str(inp.new_string) }] }];
  const edits = Array.isArray(inp.edits) ? inp.edits : [];
  return [{ ...base, file: inp.file_path, op: 'edit', changes: edits.map((e: any) => ({ old: str(e?.old_string), new: str(e?.new_string) })) }];
}

/** The `*** Begin Patch` … `*** End Patch` body inside a command or heredoc, or null. */
export function extractPatch(text: string): string | null {
  const i = text.indexOf('*** Begin Patch');
  if (i < 0) return null;
  const j = text.indexOf('*** End Patch', i);
  return j < 0 ? text.slice(i) : text.slice(i, j + '*** End Patch'.length);
}

/**
 * Edit attempts from a Codex apply_patch body: one per file. Update hunks become old/new blocks
 * (context plus removed lines, context plus added lines).
 */
export function patchAttempts(patch: string, ts?: string, callId?: string): EditAttempt[] {
  const out: EditAttempt[] = [];
  const base = { tool: 'apply_patch', ts, result: 'none' as EditResult, callId };
  let cur: EditAttempt | null = null;
  let oldL: string[] = [];
  let newL: string[] = [];
  let addL: string[] = [];
  const flushHunk = () => {
    if (cur && cur.op === 'edit' && (oldL.length || newL.length)) cur.changes!.push({ old: oldL.join('\n'), new: newL.join('\n') });
    oldL = [];
    newL = [];
  };
  const finish = () => {
    flushHunk();
    if (cur && cur.op === 'create') cur.content = addL.join('\n');
    addL = [];
    if (cur) out.push(cur);
    cur = null;
  };
  for (const raw of patch.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\*\*\* (Update|Add|Delete) File: (.+)$/))) {
      finish();
      const file = m[2].trim();
      if (m[1] === 'Update') cur = { ...base, file, op: 'edit', changes: [] };
      else if (m[1] === 'Add') cur = { ...base, file, op: 'create', content: '' };
      else cur = { ...base, file, op: 'delete' };
      continue;
    }
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) {
      if (line.startsWith('*** End Patch')) finish();
      continue;
    }
    if (!cur) continue;
    const c: EditAttempt = cur;
    if ((m = line.match(/^\*\*\* Move to: (.+)$/))) {
      c.moveTo = m[1].trim();
      continue;
    }
    if (line.startsWith('*** End of File')) continue;
    if (c.op === 'create') {
      if (line.startsWith('+')) addL.push(line.slice(1));
      continue;
    }
    if (c.op !== 'edit') continue;
    if (line.startsWith('@@')) {
      flushHunk();
      continue;
    }
    if (line.startsWith('+')) newL.push(line.slice(1));
    else if (line.startsWith('-')) oldL.push(line.slice(1));
    else {
      const ctx = line.startsWith(' ') ? line.slice(1) : line;
      oldL.push(ctx);
      newL.push(ctx);
    }
  }
  finish();
  // Context-only trailing blank lines carry no meaning; trim them so they don't skew the match.
  for (const a of out) for (const ch of a.changes || []) {
    ch.old = ch.old.replace(/\n+$/, '');
    ch.new = ch.new.replace(/\n+$/, '');
  }
  return out;
}

/** What a Codex tool output says about a patch: ok, error, or unknown (null). */
export function codexOutcome(output: unknown): { result: EditResult; text: string } | null {
  let text = '';
  let exit: number | undefined;
  let o: any = output;
  if (typeof o === 'string') {
    try {
      const j = JSON.parse(o);
      if (j && typeof j === 'object') o = j;
    } catch {
      /* plain text */
    }
  }
  if (typeof o === 'string') text = o;
  else if (o && typeof o === 'object') {
    text = typeof o.output === 'string' ? o.output : typeof o.content === 'string' ? o.content : '';
    const e = o.metadata?.exit_code ?? o.exit_code;
    if (typeof e === 'number') exit = e;
    if (typeof o.success === 'boolean') exit = o.success ? 0 : 1;
  }
  const short = resultText(text);
  if (exit !== undefined) return { result: exit === 0 ? 'ok' : 'error', text: short };
  if (/^\s*Success\b/i.test(text)) return { result: 'ok', text: short };
  if (/\b(error|failed|failure|invalid patch|verification failed|no such file|rejected|aborted)\b/i.test(text)) return { result: 'error', text: short };
  return null;
}

/** Record a tool answer on every attempt from that call (one Codex patch can touch several files). */
export function settleCall(attempts: EditAttempt[], callId: string | undefined, result: EditResult, text?: string): void {
  if (!callId) return;
  for (const a of attempts) {
    if (a.callId !== callId) continue;
    a.result = result;
    a.resultText = result === 'ok' ? undefined : text || undefined;
  }
}

// ---------------------------------------------------------------- checking against the disk

/** Line-based normal form: no CR, no trailing spaces. `both` also trims leading space (Codex matches that loosely). */
function norm(s: string, both = false): string {
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => (both ? l.trim() : l.replace(/\s+$/, '')))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

function contains(hay: string, needle: string): boolean {
  const n = norm(needle);
  if (!n) return false;
  if (norm(hay).includes(n)) return true;
  const nb = norm(needle, true);
  return !!nb && norm(hay, true).includes(nb);
}

function sameText(a: string, b: string): boolean {
  return norm(a) === norm(b) || norm(a, true) === norm(b, true);
}

/** Do two blocks share text? Used to tell that a later edit rewrote what an earlier one wrote. */
function overlaps(a: string, b: string): boolean {
  const na = norm(a, true);
  const nb = norm(b, true);
  if (!na || !nb) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const lines = (s: string) => new Set(s.split('\n').filter((l) => l.length >= 4));
  const la = lines(na);
  for (const l of lines(nb)) if (la.has(l)) return true;
  return false;
}

export interface CheckOptions {
  /** Folder relative paths are resolved against (the session's cwd, else the project). */
  baseDir: string;
  /** File reader, for tests. Returns null when the file isn't there. */
  read?: (file: string) => string | null;
}

function defaultRead(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function resolveIn(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(baseDir, p);
}

/** Why the transcript alone can't be trusted for this edit, in a few words. */
function said(a: EditAttempt): string {
  if (a.result === 'none') return 'no result was recorded, so it was probably cut off';
  if (a.result === 'error') return a.resultText ? `the tool reported an error ("${a.resultText}")` : 'the tool reported an error';
  if (a.result === 'unknown') return "the tool's answer doesn't say whether it worked";
  return 'the tool said it worked';
}

type ChangeState = 'new' | 'old' | 'both' | 'neither';

function changeState(content: string, ch: EditChange): ChangeState {
  const oldIn = !!norm(ch.old) && contains(content, ch.old);
  if (!norm(ch.new)) return oldIn ? 'old' : 'new'; // a pure deletion: landed if the old text is gone
  const newIn = contains(content, ch.new);
  if (newIn && (!oldIn || norm(ch.new, true).includes(norm(ch.old, true)))) return 'new';
  if (newIn && oldIn) return 'both';
  if (oldIn) return 'old';
  return 'neither';
}

/** Check every attempt, oldest first. Later attempts are used to explain text an earlier one wrote that is gone now. */
export function checkEdits(attempts: EditAttempt[], o: CheckOptions): EditCheck[] {
  const read = o.read || defaultRead;
  const cache = new Map<string, string | null>();
  const get = (p: string) => {
    if (!cache.has(p)) cache.set(p, read(p));
    return cache.get(p)!;
  };
  const paths = attempts.map((a) => resolveIn(o.baseDir, a.moveTo || a.file));
  const origin = attempts.map((a) => resolveIn(o.baseDir, a.file));
  /** Later attempts that touch the same file (by either name). */
  const later = (i: number) => attempts.map((a, j) => ({ a, j })).filter(({ j }) => j > i && (origin[j] === paths[i] || paths[j] === paths[i]));
  const rewroteText = (i: number, text: string) =>
    later(i).some(({ a }) => a.op === 'write' || a.op === 'delete' || a.op === 'create' || !!a.moveTo || (a.changes || []).some((c) => overlaps(c.old, text)));

  return attempts.map((a, i): EditCheck => {
    const p = paths[i];
    const content = get(p);
    const mk = (verdict: EditVerdict, reason = '', change?: EditChange): EditCheck => ({ attempt: a, path: p, verdict, reason, change });
    const laterAny = later(i).length > 0;

    if (a.op === 'delete') {
      if (content == null) return mk('landed');
      if (later(i).some(({ a: b }) => b.op === 'write' || b.op === 'create')) return mk('replaced', 'a later edit created the file again');
      return mk('not-landed', `${said(a)}, and the file is still there`);
    }

    if (content == null) {
      if (later(i).some(({ a: b }) => b.op === 'delete' || (!!b.moveTo && origin[attempts.indexOf(b)] === p))) return mk('replaced', 'a later edit deleted or moved the file');
      if (a.moveTo && get(origin[i]) != null) return mk('not-landed', `${said(a)}; it was meant to move the file to ${a.moveTo}, but only the old file exists`);
      if (a.op === 'write' || a.op === 'create') return mk('not-landed', `${said(a)}, and the file doesn't exist`);
      if (a.result === 'error') return mk('not-landed', `${said(a)}, and the file doesn't exist`);
      return mk('unclear', `${said(a)}, but the file doesn't exist now, so something deleted or moved it afterwards`);
    }

    if (a.op === 'write' || a.op === 'create') {
      const full = a.content || '';
      if (sameText(content, full)) return mk('landed', a.result === 'ok' ? '' : `${said(a)}, but the file has exactly what it wrote`);
      if (laterAny) return mk('replaced', 'a later edit changed the file again');
      if (a.result === 'error') return mk('not-landed', `${said(a)}, and the file doesn't have what it meant to write`);
      if (a.result === 'none') return mk('unclear', `${said(a)}, and the file doesn't match what it meant to write; it may be the old version or a later change`);
      return mk('unclear', `${said(a)}, but the file doesn't match what it wrote now, so something changed it afterwards`);
    }

    if (a.op === 'notebook') {
      const nb = a.notebook!;
      let cells: any[] | null = null;
      try {
        const j = JSON.parse(content);
        cells = Array.isArray(j?.cells) ? j.cells : null;
      } catch {
        cells = null;
      }
      if (!cells) return mk('unclear', `${said(a)}, and the notebook couldn't be read`);
      const src = (c: any) => (Array.isArray(c?.source) ? c.source.join('') : typeof c?.source === 'string' ? c.source : '');
      if (nb.mode === 'delete') {
        if (!nb.cellId) return mk('unclear', `${said(a)}; the edit doesn't name the cell, so it can't be checked`);
        return cells.some((c) => c?.id === nb.cellId) ? mk('not-landed', `${said(a)}, and the cell is still there`) : mk('landed');
      }
      if (norm(nb.source) && cells.some((c) => contains(src(c), nb.source))) return mk('landed');
      if (laterAny) return mk('replaced', 'a later edit changed the notebook again');
      if (a.result === 'error') return mk('not-landed', `${said(a)}, and no cell has the new text`);
      return mk('unclear', `${said(a)}, but no cell has the new text; the old text isn't recorded, so it can't say more`);
    }

    // Replace-text edits: Edit, MultiEdit, Codex Update File.
    const changes = a.changes || [];
    if (!changes.length) return mk('unclear', `${said(a)}; the edit has no text to check`);
    const states = changes.map((c) => changeState(content, c));
    const firstOf = (s: ChangeState) => changes[states.indexOf(s)];
    if (states.every((s) => s === 'new')) return mk('landed', a.result === 'ok' ? '' : `${said(a)}, but the new text is in the file`);
    if (states.every((s) => s === 'old')) return mk('not-landed', `${said(a)}, and the file still has the old text`, changes[0]);
    if (states.includes('both')) return mk('unclear', `${said(a)}, and the file has both the old and the new text`, firstOf('both'));
    const gone = changes.filter((_, k) => states[k] === 'neither');
    if (gone.length && gone.every((c) => rewroteText(i, c.new))) {
      return states.includes('old') ? mk('not-landed', `${said(a)}; part of it was changed by a later edit and part still has the old text`, firstOf('old')) : mk('replaced', 'a later edit changed this text again');
    }
    if (states.includes('old') && states.includes('new')) return mk('unclear', `${said(a)}; part of it is in the file and part still has the old text`, firstOf('old'));
    if (a.result === 'error') return mk('not-landed', `${said(a)}, and the new text isn't in the file`, gone[0] || changes[0]);
    if (a.result === 'none') return mk('unclear', `${said(a)}, and neither the old nor the new text is in the file, so something else changed it`, gone[0]);
    return mk('unclear', `${said(a)}, but neither the old nor the new text is in the file now, so something changed it afterwards`, gone[0]);
  });
}

/** One line per file: the worst verdict of its edits, with edits later replaced counting as fine. */
export function summarizeByFile(checks: EditCheck[]): FileCheck[] {
  const by = new Map<string, EditCheck[]>();
  for (const c of checks) {
    const list = by.get(c.path) || [];
    list.push(c);
    by.set(c.path, list);
  }
  const out: FileCheck[] = [];
  for (const [p, list] of by) {
    const v = list.some((c) => c.verdict === 'not-landed') ? 'not-landed' : list.some((c) => c.verdict === 'unclear') ? 'unclear' : 'landed';
    out.push({ path: p, verdict: v, checks: list });
  }
  return out;
}

// ---------------------------------------------------------------- the brief section

function hhmm(ts?: string): string {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? ` at ${d.toISOString().slice(11, 16)} UTC` : '';
}

function fenceLines(prefix: string, text: string, max = 6): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const shown = lines.slice(0, max).map((l) => `  ${prefix}${l}`.replace(/```/g, "'''"));
  if (lines.length > max) shown.push(`  ${prefix}… (${lines.length - max} more lines)`);
  return shown;
}

function opWord(a: EditAttempt): string {
  if (a.op === 'write') return 'write';
  if (a.op === 'create') return 'new file';
  if (a.op === 'delete') return 'delete';
  if (a.op === 'notebook') return 'notebook edit';
  return a.moveTo ? 'edit and rename' : 'edit';
}

export interface RenderOptions {
  agentName: string;
  /** Turns a checked path into what the brief shows (relative to the project where possible). */
  rel: (p: string) => string;
  hasGit: boolean;
  maxFiles?: number;
}

/** The brief section: which edits are on disk, which aren't, which can't be confirmed. */
export function renderEditCheck(files: FileCheck[], o: RenderOptions): string[] {
  const out: string[] = ['## Its edits, checked against the disk', ''];
  const total = files.reduce((n, f) => n + f.checks.length, 0);
  if (!files.length) {
    out.push(`No file edits were found in the ${o.agentName} transcript.`);
    out.push(o.hasGit ? 'Changes made through shell commands would still show in the git state below.' : 'This folder has no git, so changes made through shell commands leave no record here.');
    out.push('');
    return out;
  }
  out.push(
    `Baton compared each of the ${total} file edit${total === 1 ? '' : 's'} in the ${o.agentName} transcript with the files as they are now. ` +
      'Edits made through shell commands (sed, scripts, formatters) or by sub-agents are not in this list. ' +
      (o.hasGit ? 'The git state below shows every changed file.' : 'This folder has no git, so this check is the only record of what changed.'),
    '',
  );
  const max = o.maxFiles ?? 30;
  const landed = files.filter((f) => f.verdict === 'landed');
  const missing = files.filter((f) => f.verdict === 'not-landed');
  const unclear = files.filter((f) => f.verdict === 'unclear');

  if (missing.length) {
    out.push(`Not on disk (${missing.length} file${missing.length === 1 ? '' : 's'}). Redo these if they are still needed:`, '');
    for (const f of missing.slice(-max)) {
      for (const c of f.checks.filter((x) => x.verdict === 'not-landed')) {
        out.push(`- ${o.rel(f.path)}: ${opWord(c.attempt)}${hhmm(c.attempt.ts)}. ${cap(c.reason)}.`);
        if (c.change) out.push('  It meant to change:', '', '  ```diff', ...fenceLines('- ', c.change.old), ...fenceLines('+ ', c.change.new), '  ```', '');
      }
    }
    if (out[out.length - 1] !== '') out.push('');
  }
  if (unclear.length) {
    out.push(`Can't confirm (${unclear.length} file${unclear.length === 1 ? '' : 's'}). Look at these before relying on them:`, '');
    for (const f of unclear.slice(-max)) {
      for (const c of f.checks.filter((x) => x.verdict === 'unclear')) out.push(`- ${o.rel(f.path)}: ${opWord(c.attempt)}${hhmm(c.attempt.ts)}. ${cap(c.reason)}.`);
    }
    out.push('');
  }
  if (landed.length) {
    out.push(`On disk (${landed.length} file${landed.length === 1 ? '' : 's'}):`, '');
    for (const f of landed.slice(-max)) {
      const n = f.checks.length;
      const replaced = f.checks.filter((c) => c.verdict === 'replaced').length;
      const created = f.checks.some((c) => c.attempt.op === 'create' || (c.attempt.op === 'write' && c === f.checks[0]));
      const deleted = f.checks[f.checks.length - 1].attempt.op === 'delete';
      const notes: string[] = [];
      if (deleted) notes.push('deleted');
      else if (n > 1) notes.push(`${n} edits`);
      else if (created) notes.push(f.checks[0].attempt.op === 'create' ? 'created' : 'written');
      if (replaced) notes.push(replaced === 1 ? 'one was changed again by a later edit' : `${replaced} were changed again by later edits`);
      const odd = f.checks.find((c) => c.verdict === 'landed' && c.attempt.result !== 'ok');
      if (odd) notes.push(odd.attempt.result === 'none' ? 'one had no result in the transcript, but its text is in the file' : odd.attempt.result === 'error' ? 'one reported an error, but its text is in the file' : "one had an unclear answer, but its text is in the file");
      out.push(`- ${o.rel(f.path)}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    }
    out.push('');
  }
  if (files.length > max) out.push(`(${files.length} files in all; only the newest ${max} in each group are listed.)`, '');
  return out;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Short counts for a CLI line: "3 on disk, 1 not on disk, 1 can't confirm". */
export function editCheckCounts(files: FileCheck[]): string {
  const n = (v: FileCheck['verdict']) => files.filter((f) => f.verdict === v).length;
  const parts = [`${n('landed')} on disk`];
  if (n('not-landed')) parts.push(`${n('not-landed')} not on disk`);
  if (n('unclear')) parts.push(`${n('unclear')} can't confirm`);
  return parts.join(', ');
}
