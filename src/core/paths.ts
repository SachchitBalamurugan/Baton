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
