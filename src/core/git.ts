import { execFileSync } from 'node:child_process';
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

/** Keep generated handoff briefs out of git without touching the project's .gitignore. */
export function excludeFromGit(cwd: string, pattern: string): void {
  const gitDir = git(cwd, ['rev-parse', '--git-dir']);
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
