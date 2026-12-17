import fs from 'node:fs';
import path from 'node:path';
import { batonDir, homeDir, projectBatonDir, projectKey } from './paths';
import { readText, shortHash, writeFileAtomic } from './util';

/**
 * Shared memory is plain Markdown so people and agents can both read and edit it:
 *
 *   - The API uses cursor pagination, not offsets <!-- baton id=1a2b3c4d ts=2026-12-16T10:00:00Z by=claude tags=api -->
 *
 * Lines an agent or person adds by hand (without the comment) still count as entries.
 * Project memory: <project>/.baton/memory.md. Global memory: ~/.baton/memory/global.md.
 */
export interface MemoryEntry {
  id: string;
  text: string;
  scope: 'project' | 'global';
  ts?: string;
  by?: string;
  tags: string[];
}

export type Scope = 'project' | 'global';

const META = /\s*<!--\s*baton\s+([^>]*?)\s*-->\s*$/;

export function globalMemoryFile(): string {
  return path.join(batonDir(), 'memory', 'global.md');
}
export function projectMemoryFile(project: string): string {
  return path.join(projectBatonDir(project), 'memory.md');
}
export function memoryFile(scope: Scope, project?: string): string {
  if (scope === 'global') return globalMemoryFile();
  if (!project) throw new Error('project memory needs a project path');
  return projectMemoryFile(project);
}

const HEADER = (scope: Scope) =>
  scope === 'global'
    ? '# Baton shared memory (global)\n\nFacts every agent should know in every project. One fact per line.\n\n'
    : '# Baton shared memory (this project)\n\nShared by Claude Code and Codex. One fact per line; keep it short and current.\n\n';

export function parseMemory(text: string, scope: Scope): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!/^\s*[-*]\s+/.test(line)) continue;
    const m = META.exec(line);
    const body = line.replace(META, '').replace(/^\s*[-*]\s+/, '').trim();
    if (!body) continue;
    const meta: Record<string, string> = {};
    if (m) for (const kv of m[1].split(/\s+/)) {
      const i = kv.indexOf('=');
      if (i > 0) meta[kv.slice(0, i)] = kv.slice(i + 1);
    }
    out.push({
      id: meta.id || shortHash(body),
      text: body,
      scope,
      ts: meta.ts,
      by: meta.by,
      tags: meta.tags ? meta.tags.split(',').filter(Boolean) : [],
    });
  }
  return out;
}

export function readMemory(scope: Scope, project?: string): MemoryEntry[] {
  return parseMemory(readText(memoryFile(scope, project)) || '', scope);
}

function formatEntry(e: { id: string; text: string; ts: string; by: string; tags: string[] }): string {
  const tags = e.tags.length ? ` tags=${e.tags.join(',')}` : '';
  return `- ${e.text.replace(/\s*\n\s*/g, ' ')} <!-- baton id=${e.id} ts=${e.ts} by=${e.by}${tags} -->`;
}

export function addMemory(opts: { scope: Scope; project?: string; text: string; by?: string; tags?: string[] }): MemoryEntry {
  const file = memoryFile(opts.scope, opts.project);
  const text = opts.text.trim();
  if (!text) throw new Error('memory text is empty');
  const existing = readMemory(opts.scope, opts.project);
  const dupe = existing.find((e) => e.text.toLowerCase() === text.toLowerCase());
  if (dupe) return dupe;
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const entry = { id: shortHash(text + ts), text, ts, by: (opts.by || 'user').replace(/\s+/g, '-'), tags: (opts.tags || []).map((t) => t.replace(/[\s,]+/g, '-')) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const cur = readText(file);
  // Append keeps concurrent writers (two agents at once) from clobbering each other.
  const prefix = cur == null ? HEADER(opts.scope) : cur.endsWith('\n') || cur === '' ? '' : '\n';
  fs.appendFileSync(file, prefix + formatEntry(entry) + '\n');
  if (opts.scope === 'project' && opts.project) refreshAgentFiles(opts.project);
  else refreshAllLinkedSoon();
  return { ...entry, scope: opts.scope };
}

export function removeMemory(scope: Scope, id: string, project?: string): boolean {
  const file = memoryFile(scope, project);
  const text = readText(file);
  if (text == null) return false;
  let removed = false;
  const kept = text.split(/\r?\n/).filter((line) => {
    if (!/^\s*[-*]\s+/.test(line)) return true;
    const e = parseMemory(line, scope)[0];
    if (e && e.id === id) {
      removed = true;
      return false;
    }
    return true;
  });
  if (removed) {
    writeFileAtomic(file, kept.join('\n'));
    if (scope === 'project' && project) refreshAgentFiles(project);
  }
  return removed;
}

export function searchMemory(query: string, project?: string): MemoryEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = [...(project ? readMemory('project', project) : []), ...readMemory('global')];
  if (!words.length) return all;
  return all
    .map((e) => {
      const hay = `${e.text} ${e.tags.join(' ')}`.toLowerCase();
      const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.e);
}

/** Memory rendered as plain bullets for an agent's instructions file. */
export function renderMemory(project?: string): string {
  const proj = project ? readMemory('project', project) : [];
  const glob = readMemory('global');
  const lines: string[] = [];
  if (proj.length) lines.push('Project:', ...proj.map((e) => `- ${e.text}`));
  if (glob.length) lines.push(...(proj.length ? [''] : []), 'Global:', ...glob.map((e) => `- ${e.text}`));
  return lines.length ? lines.join('\n') : '(empty so far)';
}

// ---- Linking memory into CLAUDE.md and AGENTS.md -------------------------------------

export const BLOCK_START = '<!-- baton:memory:start -->';
export const BLOCK_END = '<!-- baton:memory:end -->';

const HOW_TO = [
  'This project uses Baton shared memory, shared between Claude Code and Codex.',
  'Add durable facts (decisions, conventions, gotchas) with the `memory_add` tool from the `baton` MCP server,',
  'or run `baton memory add "<fact>"`. Keep entries to one line. Do not store secrets.',
].join('\n');

function claudeBlock(): string {
  // Claude Code loads @-imports, so the file stays in sync without rewriting CLAUDE.md.
  return [BLOCK_START, '## Shared memory (Baton)', HOW_TO, '', '@.baton/memory.md', '@~/.baton/memory/global.md', BLOCK_END].join('\n');
}

function codexBlock(project: string): string {
  // Codex has no imports, so the memory is copied in and refreshed whenever it changes.
  return [BLOCK_START, '## Shared memory (Baton)', HOW_TO, 'The full list lives in .baton/memory.md. Current entries:', '', renderMemory(project), BLOCK_END].join('\n');
}

export function upsertBlock(existing: string | null, block: string): string {
  if (existing == null || existing.trim() === '') return block + '\n';
  const s = existing.indexOf(BLOCK_START);
  const e = existing.indexOf(BLOCK_END);
  if (s >= 0 && e > s) return existing.slice(0, s) + block + existing.slice(e + BLOCK_END.length);
  return existing.replace(/\s*$/, '\n\n') + block + '\n';
}

export function removeBlock(existing: string): string {
  const s = existing.indexOf(BLOCK_START);
  const e = existing.indexOf(BLOCK_END);
  if (s < 0 || e < s) return existing;
  return (existing.slice(0, s).replace(/\s*$/, '') + '\n' + existing.slice(e + BLOCK_END.length).replace(/^\s*/, '')).replace(/^\n$/, '');
}

export function isLinked(project: string): boolean {
  const a = readText(path.join(project, 'AGENTS.md'));
  const c = readText(path.join(project, 'CLAUDE.md'));
  return !!(a?.includes(BLOCK_START) || c?.includes(BLOCK_START));
}

/** Add (or refresh) the Baton block in the project's CLAUDE.md and AGENTS.md. */
export function linkMemory(project: string): { claudeMd: string; agentsMd: string } {
  const mem = projectMemoryFile(project);
  if (!fs.existsSync(mem)) {
    fs.mkdirSync(path.dirname(mem), { recursive: true });
    fs.writeFileSync(mem, HEADER('project'));
  }
  const g = globalMemoryFile();
  if (!fs.existsSync(g)) {
    fs.mkdirSync(path.dirname(g), { recursive: true });
    fs.writeFileSync(g, HEADER('global'));
  }
  const claudeMd = path.join(project, 'CLAUDE.md');
  const agentsMd = path.join(project, 'AGENTS.md');
  writeFileAtomic(claudeMd, upsertBlock(readText(claudeMd), claudeBlock()));
  writeFileAtomic(agentsMd, upsertBlock(readText(agentsMd), codexBlock(project)));
  return { claudeMd, agentsMd };
}

export function unlinkMemory(project: string): void {
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const f = path.join(project, name);
    const t = readText(f);
    if (t && t.includes(BLOCK_START)) writeFileAtomic(f, removeBlock(t));
  }
}

/** Keep AGENTS.md's copy current. Only touches files that already carry the Baton block. */
export function refreshAgentFiles(project: string): void {
  const agentsMd = path.join(project, 'AGENTS.md');
  const t = readText(agentsMd);
  if (t && t.includes(BLOCK_START)) writeFileAtomic(agentsMd, upsertBlock(t, codexBlock(project)));
}

let pending: NodeJS.Timeout | null = null;
const linkedProjects = new Set<string>();
/** Projects the running process knows are linked (for refreshing after a global memory change). */
export function noteLinked(project: string) {
  linkedProjects.add(project);
}
function refreshAllLinkedSoon() {
  if (pending || !linkedProjects.size) return;
  pending = setTimeout(() => {
    pending = null;
    for (const p of linkedProjects) refreshAgentFiles(p);
  }, 50);
  pending.unref?.();
}

/**
 * Folders Baton may link on its own when an agent starts there: a real folder that is not the
 * home folder, a drive root or Baton's own data folder. Linking adds a short block to the
 * folder's CLAUDE.md and AGENTS.md, so it should only happen in an actual project.
 */
export function canAutoLink(project: string, home = homeDir()): boolean {
  if (!project) return false;
  const p = path.resolve(project);
  if (path.dirname(p) === p) return false; // C:\ or /
  const same = (a: string, b: string) => projectKey(path.resolve(a)) === projectKey(path.resolve(b));
  if (same(p, home) || same(p, path.dirname(home)) || same(p, batonDir())) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Link a project if it isn't yet. Returns true when it is linked afterwards. */
export function ensureLinked(project: string): boolean {
  if (isLinked(project)) {
    noteLinked(project);
    return true;
  }
  if (!canAutoLink(project)) return false;
  linkMemory(project);
  noteLinked(project);
  return true;
}
