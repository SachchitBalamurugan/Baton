import fs from 'node:fs';
import path from 'node:path';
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
  return [...map.entries()]
    .filter(([k]) => !hidden.has(k))
    .map(([, v]) => v)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive || a.name.localeCompare(b.name));
}
