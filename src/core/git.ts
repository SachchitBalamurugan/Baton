import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trimEnd();
  } catch {
    return null;
  }
}

export interface GitSnapshot {
  branch: string;
  status: string;
  diffStat: string;
  recentCommits: string;
}

export function gitSnapshot(cwd: string): GitSnapshot | null {
  const inside = git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return null;
  const cap = (s: string | null, n: number) => {
    const lines = (s || '').split('\n').filter(Boolean);
    return lines.length > n ? lines.slice(0, n).join('\n') + `\n… (${lines.length - n} more)` : lines.join('\n');
  };
  return {
    branch: git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || '?',
    status: cap(git(cwd, ['status', '--short']), 40),
    diffStat: cap(git(cwd, ['diff', 'HEAD', '--stat']), 30),
    recentCommits: cap(git(cwd, ['log', '--oneline', '-n', '5']), 5),
  };
}

/**
 * Keep generated files out of git without touching the project's .gitignore. Uses the common
 * git dir, because git reads info/exclude only from there (also for linked worktrees).
 */
export function excludeFromGit(cwd: string, pattern: string): void {
  const gitDir = git(cwd, ['rev-parse', '--git-common-dir']);
  if (!gitDir) return;
  const file = path.resolve(cwd, gitDir, 'info', 'exclude');
  let cur = '';
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {
    /* none yet */
  }
  if (cur.split(/\r?\n/).includes(pattern)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, (cur && !cur.endsWith('\n') ? '\n' : '') + pattern + '\n');
}

// ---------------------------------------------------------------- worktrees
//
// Isolated sessions: each task gets its own git worktree under <repo>/.baton/worktrees/<name>
// on a new branch baton/<name>, so several agents can work on one repo without touching
// each other's files.

/** Folder (relative to the main repo) that holds Baton's worktrees. */
export const WORKTREES_DIR = path.join('.baton', 'worktrees');
/** Optional file at the repo root listing untracked files (like .env) to copy into new worktrees. */
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';

/** Run git and throw its own message on failure (the helper above swallows errors). */
function gitOrThrow(cwd: string, args: string[], timeout = 60000): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trimEnd();
  } catch (e) {
    const err = e as { stderr?: string | Buffer; message: string; code?: string };
    if (err.code === 'ENOENT') throw new Error('Git was not found on PATH.');
    const msg = String(err.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || err.message;
    throw new Error(msg.replace(/^(fatal|error): /, ''));
  }
}

/** "Fix the login bug!" -> "fix-the-login-bug". Never empty. */
export function slugifyName(text: string, max = 40): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return s || 'task';
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  /** Short branch name (refs/heads/ stripped), if not detached. */
  branch?: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  /** The repo's main working tree (always listed first by git). */
  main: boolean;
  /** Made by Baton (lives under <main>/.baton/worktrees/). */
  baton: boolean;
  /** Baton worktree name (folder name), when baton is true. */
  name?: string;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(text: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) {
      cur = null;
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      cur = { path: path.resolve(val), detached: false, bare: false, locked: false, prunable: false, main: out.length === 0, baton: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') cur.locked = true;
    else if (key === 'prunable') cur.prunable = true;
  }
  const main = out[0];
  if (main) {
    const root = path.join(main.path, WORKTREES_DIR);
    for (const w of out) {
      if (w.main) continue;
      if (path.dirname(w.path) === root) {
        w.baton = true;
        w.name = path.basename(w.path);
      }
    }
  }
  return out;
}

/** Every worktree of the repo that `repo` belongs to (main one first). */
export function worktreeList(repo: string): WorktreeEntry[] {
  return parseWorktreeList(gitOrThrow(repo, ['worktree', 'list', '--porcelain']));
}

/** The main working tree of the repo `dir` is in (works from inside a linked worktree too). */
export function mainWorktree(dir: string): string {
  const main = worktreeList(dir)[0];
  if (!main || main.bare) throw new Error('Not a git repository with a working tree.');
  return main.path;
}

/** Lines of `git status --porcelain` for a folder. */
export function worktreeChanges(dir: string): string[] {
  return gitOrThrow(dir, ['status', '--porcelain', '--untracked-files=all']).split(/\r?\n/).filter(Boolean);
}

/** Parse .worktreeinclude: one gitignore-style glob per line, # comments. */
export function readIncludePatterns(repo: string): string[] {
  let text = '';
  try {
    text = fs.readFileSync(path.join(repo, WORKTREE_INCLUDE_FILE), 'utf8');
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
}

function escapeRe(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/**
 * Simple gitignore-style glob to a matcher for posix relative paths. `*` and `?` stay inside
 * one folder, `**` crosses folders. A pattern without a slash matches the name at any depth;
 * one with a slash is anchored at the repo root. A trailing slash matches folders only.
 */
export function globMatcher(pattern: string): { re: RegExp; dirOnly: boolean } {
  let p = pattern.replace(/\\/g, '/');
  const dirOnly = p.endsWith('/');
  p = p.replace(/\/+$/, '');
  const anchored = p.includes('/');
  p = p.replace(/^\//, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*' && p[i + 1] === '*') {
      i++;
      if (p[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += escapeRe(ch);
  }
  return { re: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}$`), dirOnly };
}

const SKIP_DIRS = new Set(['.git', '.baton', 'node_modules']);

/** Files and folders in `repo` matched by .worktreeinclude, as posix relative paths. */
export function includedPaths(repo: string, patterns = readIncludePatterns(repo), maxEntries = 50000): string[] {
  if (!patterns.length) return [];
  const matchers = patterns.map(globMatcher);
  const out: string[] = [];
  let seen = 0;
  const walk = (rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(repo, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (++seen > maxEntries) return;
      const r = rel ? `${rel}/${d.name}` : d.name;
      const isDir = d.isDirectory();
      const hit = matchers.some((m) => (!m.dirOnly || isDir) && m.re.test(r));
      if (hit) {
        out.push(r);
        continue; // a matched folder is copied whole
      }
      if (isDir && !SKIP_DIRS.has(d.name)) walk(r);
      else if (isDir && d.name === 'node_modules' && patterns.some((pt) => pt.replace(/^\//, '').startsWith('node_modules'))) walk(r);
    }
  };
  walk('');
  return out;
}

function copyInto(src: string, dest: string): void {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) copyInto(path.join(src, name), path.join(dest, name));
    return;
  }
  if (!st.isFile() || fs.existsSync(dest)) return; // tracked files are already there; never overwrite
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

export interface SetupResult {
  command: string;
  ok: boolean;
  code: number | null;
  /** Last part of the combined output (empty when the output went to the terminal). */
  output: string;
}

/** Run the worktreeSetup command in a new worktree. Never throws. */
export function runWorktreeSetup(cwd: string, command: string, opts: { inherit?: boolean; timeoutMs?: number } = {}): Promise<SetupResult> {
  return new Promise((resolve) => {
    let output = '';
    const keep = (d: Buffer) => {
      output = (output + d.toString('utf8')).slice(-8000);
    };
    let child;
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], env: { ...process.env, BATON_WORKTREE: cwd } });
    } catch (e) {
      resolve({ command, ok: false, code: null, output: (e as Error).message });
      return;
    }
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 10 * 60 * 1000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ command, ok: false, code: null, output: output + e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ command, ok: code === 0, code, output: output.trim() });
    });
  });
}

export interface WorktreeCreated {
  path: string;
  name: string;
  branch: string;
  /** The main repo it was made from. */
  repo: string;
  /** Paths copied because of .worktreeinclude (posix, relative). */
  copied: string[];
  setup?: SetupResult;
}

export interface WorktreeAddOptions {
  /** Shell command to run in the new folder (the worktreeSetup setting). Empty = none. */
  setup?: string;
  /** Show the setup command's output in this terminal instead of capturing it (CLI). */
  setupInherit?: boolean;
}

/**
 * Make a new worktree for a task: <main repo>/.baton/worktrees/<slug> on branch baton/<slug>,
 * from the current HEAD. The name is made unique if it is taken.
 */
export async function worktreeAdd(repo: string, name: string, opts: WorktreeAddOptions = {}): Promise<WorktreeCreated> {
  const main = mainWorktree(repo);
  if (git(main, ['rev-parse', '--verify', '--quiet', 'HEAD']) == null) {
    throw new Error('This repository has no commits yet. Make a first commit, then try again.');
  }
  const base = slugifyName(name);
  const root = path.join(main, WORKTREES_DIR);
  const taken = (n: string) => fs.existsSync(path.join(root, n)) || git(main, ['rev-parse', '--verify', '--quiet', `refs/heads/baton/${n}`]) != null;
  let slug = base;
  for (let i = 2; taken(slug); i++) slug = `${base}-${i}`;

  excludeFromGit(main, '.baton/worktrees/');
  fs.mkdirSync(root, { recursive: true });
  const dest = path.join(root, slug);
  const branch = `baton/${slug}`;
  gitOrThrow(main, ['worktree', 'add', dest, '-b', branch, 'HEAD']);

  const copied: string[] = [];
  for (const rel of includedPaths(main)) {
    try {
      copyInto(path.join(main, rel), path.join(dest, rel));
      copied.push(rel);
    } catch {
      /* unreadable file: skip it */
    }
  }

  const result: WorktreeCreated = { path: dest, name: slug, branch, repo: main, copied };
  const cmd = (opts.setup || '').trim();
  if (cmd) result.setup = await runWorktreeSetup(dest, cmd, { inherit: opts.setupInherit });
  return result;
}

/** Thrown when removing a worktree that has uncommitted work. */
export class WorktreeDirtyError extends Error {
  constructor(public changes: string[]) {
    super(`This worktree has ${changes.length} uncommitted change${changes.length === 1 ? '' : 's'}. Commit them first, or remove it anyway with force.`);
    this.name = 'WorktreeDirtyError';
  }
}

/**
 * Changes that count as work: everything in `git status` except untracked files that only
 * exist because .worktreeinclude copied them in.
 */
export function worktreeWork(dir: string, main?: string): string[] {
  const lines = worktreeChanges(dir);
  const matchers = readIncludePatterns(main || dir).map(globMatcher);
  if (!matchers.length) return lines;
  return lines.filter((l) => {
    if (!l.startsWith('??')) return true;
    const rel = l.slice(3).replace(/^"|"$/g, '').replace(/\/$/, '');
    const parts = rel.split('/');
    // Matched if the file or any folder above it matches a pattern.
    for (let i = parts.length; i > 0; i--) {
      const sub = parts.slice(0, i).join('/');
      const isDir = i < parts.length;
      if (matchers.some((m) => (!m.dirOnly || isDir) && m.re.test(sub))) return false;
    }
    return true;
  });
}

/**
 * Remove a worktree folder. Refuses when it has uncommitted work unless force is set.
 * The branch stays, so the work can still be merged or checked out later.
 */
export function worktreeRemove(wtPath: string, opts: { force?: boolean } = {}): { path: string; branch?: string } {
  const target = path.resolve(wtPath);
  const list = worktreeList(target);
  const entry = list.find((w) => samePath(w.path, target));
  if (!entry) throw new Error(`Not a worktree: ${target}`);
  if (entry.main) throw new Error('This is the main working tree, not a worktree. It cannot be removed.');
  const main = list[0].path;
  const work = fs.existsSync(target) ? worktreeWork(target, main) : [];
  if (work.length && !opts.force) throw new WorktreeDirtyError(work);
  // --force is also needed when the only leftovers are files copied in by .worktreeinclude.
  const needForce = !!opts.force || (fs.existsSync(target) && worktreeChanges(target).length > 0);
  gitOrThrow(main, ['worktree', 'remove', ...(needForce ? ['--force'] : []), target]);
  return { path: target, branch: entry.branch };
}

function real(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Same folder, allowing for symlinks and (on Windows) case. */
export function samePath(a: string, b: string): boolean {
  const x = real(a);
  const y = real(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/** Branch checked out in a folder, read straight from its .git files (no git process). */
export function readBranch(dir: string): string | undefined {
  try {
    let gitDir = path.join(dir, '.git');
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!m) return undefined;
      gitDir = path.resolve(dir, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return ref ? ref[1] : undefined;
  } catch {
    return undefined;
  }
}
