import fs from 'node:fs';
import path from 'node:path';
import { readBranch, WORKTREES_DIR } from './git';
import { batonDir, projectKey } from './paths';
import { listSessions } from './sessions';
import { loadSettings } from './settings';
import { listDirs, readJson, writeJson } from './util';

export interface Project {
  path: string;
  name: string;
  lastActive: number;
  claudeSessions: number;
  codexSessions: number;
  pinned: boolean;
  exists: boolean;
  /** For an isolated Baton worktree (<repo>/.baton/worktrees/<name>): the repo it belongs to. */
  parent?: string;
  /** For a Baton worktree: the branch checked out in it (usually baton/<name>). */
  branch?: string;
}

/** If `p` is a Baton worktree folder, the repo it was made from. */
export function worktreeParent(p: string): string | undefined {
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  if (parts.length < 4) return undefined;
  const n = parts.length;
  if (parts[n - 3] !== '.baton' || parts[n - 2] !== 'worktrees' || !parts[n - 1]) return undefined;
  return clean.slice(0, clean.length - parts[n - 1].length - '/.baton/worktrees/'.length) || undefined;
}

interface ProjectsFile {
  pinned: string[];
  hidden: string[];
}

function file() {
  return path.join(batonDir(), 'projects.json');
}
function load(): ProjectsFile {
  return { pinned: [], hidden: [], ...readJson<Partial<ProjectsFile>>(file(), {}) };
}

export function pinProject(p: string): void {
  const f = load();
  const k = projectKey(p);
  if (!f.pinned.some((x) => projectKey(x) === k)) f.pinned.push(path.resolve(p));
  f.hidden = f.hidden.filter((x) => projectKey(x) !== k);
  writeJson(file(), f);
}

export function unpinProject(p: string): void {
  const f = load();
  const k = projectKey(p);
  f.pinned = f.pinned.filter((x) => projectKey(x) !== k);
  writeJson(file(), f);
}

/** Hide from the sidebar (sessions are untouched). */
export function hideProject(p: string): void {
  const f = load();
  const k = projectKey(p);
  f.pinned = f.pinned.filter((x) => projectKey(x) !== k);
  if (!f.hidden.some((x) => projectKey(x) === k)) f.hidden.push(p);
  writeJson(file(), f);
}

/** Every project: pinned ones, folders any agent has worked in, and sub-folders of your project roots. */
export function listProjects(): Project[] {
  const f = load();
  const hidden = new Set(f.hidden.map((h) => projectKey(h)));
  const pinned = new Set(f.pinned.map((h) => projectKey(h)));
  const map = new Map<string, Project>();
  const get = (p: string): Project => {
    const k = projectKey(p);
    let pr = map.get(k);
    if (!pr) {
      pr = {
        path: p,
        name: path.basename(p.replace(/[\\/]+$/, '')) || p,
        lastActive: 0,
        claudeSessions: 0,
        codexSessions: 0,
        pinned: pinned.has(k),
        exists: fs.existsSync(p),
      };
      map.set(k, pr);
    }
    return pr;
  };
  for (const s of listSessions()) {
    const pr = get(s.cwd);
    pr.lastActive = Math.max(pr.lastActive, s.updatedAt);
    if (s.agent === 'claude') pr.claudeSessions++;
    else pr.codexSessions++;
  }
  for (const p of f.pinned) get(p);
  for (const root of loadSettings().projectRoots) {
    for (const d of listDirs(root)) if (!path.basename(d).startsWith('.')) get(d);
  }
  // Isolated worktrees show up as their own projects (agents keep their sessions apart),
  // even before an agent has run in them.
  for (const pr of [...map.values()]) {
    if (!pr.exists || worktreeParent(pr.path)) continue;
    for (const d of listDirs(path.join(pr.path, WORKTREES_DIR))) get(d);
  }
  for (const pr of map.values()) {
    const parent = worktreeParent(pr.path);
    if (!parent) continue;
    pr.parent = parent;
    const branch = pr.exists ? readBranch(pr.path) : undefined;
    if (branch) pr.branch = branch;
  }
  return [...map.entries()]
    .filter(([k]) => !hidden.has(k))
    .map(([, v]) => v)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive || a.name.localeCompare(b.name));
}
