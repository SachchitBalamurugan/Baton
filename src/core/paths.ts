import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Home directory. BATON_TEST_HOME lets tests point everything at a fixture folder. */
export function homeDir(): string {
  return process.env.BATON_TEST_HOME || os.homedir();
}

/** Claude Code keeps its transcripts here (respects CLAUDE_CONFIG_DIR). */
export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homeDir(), '.claude');
}

/** Codex CLI keeps its rollouts here (respects CODEX_HOME). */
export function codexDir(): string {
  return process.env.CODEX_HOME || path.join(homeDir(), '.codex');
}

/** Baton's own data: settings, pinned projects, global memory, state. */
export function batonDir(): string {
  return process.env.BATON_HOME || path.join(homeDir(), '.baton');
}

/** Per-project Baton folder (shared memory + handoff briefs live here). */
export function projectBatonDir(project: string): string {
  return path.join(project, '.baton');
}

/** Normalise a project path so C:\Foo and c:/foo/ count as the same project on Windows. */
export function projectKey(p: string, platform: NodeJS.Platform = process.platform): string {
  let s = p.replace(/[\\/]+$/, '');
  if (platform === 'win32') s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}

/** True for Windows paths into a WSL distro. Reading them wakes the distro, so Baton never scans them. */
export function isWslPath(p: string): boolean {
  return /^[\\/]{2}wsl(\$|\.localhost)([\\/]|$)/i.test(p);
}

/** $XDG_CONFIG_HOME, or ~/.config. Tests (BATON_TEST_HOME) ignore the runner's own XDG_CONFIG_HOME. */
export function xdgConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && !process.env.BATON_TEST_HOME ? xdg : path.join(homeDir(), '.config');
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Existing folders from `candidates` that pass `keep`, each once. The same folder reached twice
 * (a symlink, or Projects and projects on a case-insensitive disk) counts once.
 */
export function uniqueDirs(candidates: (string | undefined)[], keep: (dir: string) => boolean = isDir): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    // WSL paths (\\wsl$\..., \\wsl.localhost\...) are skipped on purpose: touching them starts the distro.
    if (!c || isWslPath(c)) continue;
    const abs = path.resolve(c);
    if (!keep(abs)) continue;
    const keys: string[] = [];
    try {
      const st = fs.statSync(abs);
      if (st.ino) keys.push(`ino:${st.dev}:${st.ino}`);
      keys.push(projectKey(fs.realpathSync.native(abs)));
    } catch {
      keys.push(projectKey(abs));
    }
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    out.push(abs);
  }
  return out;
}

/**
 * Every Claude Code config folder on this machine that holds transcripts: CLAUDE_CONFIG_DIR,
 * ~/.claude and $XDG_CONFIG_HOME/claude (newer Claude Code versions can use the last one).
 * Only folders with a `projects` folder count. Sessions inside WSL distros are not found.
 */
export function claudeRoots(): string[] {
  return uniqueDirs(
    [process.env.CLAUDE_CONFIG_DIR, path.join(homeDir(), '.claude'), path.join(xdgConfigDir(), 'claude')],
    (d) => isDir(path.join(d, 'projects')),
  );
}

/** Every Codex home on this machine: CODEX_HOME and ~/.codex, if they exist. */
export function codexRoots(): string[] {
  return uniqueDirs([process.env.CODEX_HOME, path.join(homeDir(), '.codex')], isDir);
}
