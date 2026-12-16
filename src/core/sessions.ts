import { listClaudeSessions, loadClaudeTranscript } from './claude';
import { listCodexSessions, loadCodexTranscript } from './codex';
import { projectKey } from './paths';
import type { AgentKind, SessionInfo, Transcript } from './types';

export interface SessionQuery {
  project?: string;
  agent?: AgentKind;
  limit?: number;
  search?: string;
}

export function listSessions(q: SessionQuery = {}): SessionInfo[] {
  let all: SessionInfo[] = [];
  if (!q.agent || q.agent === 'claude') all = all.concat(listClaudeSessions());
  if (!q.agent || q.agent === 'codex') all = all.concat(listCodexSessions());
  if (q.project) {
    const k = projectKey(q.project);
    all = all.filter((s) => projectKey(s.cwd) === k);
  }
  if (q.search) {
    const needle = q.search.toLowerCase();
    all = all.filter((s) => `${s.title} ${s.firstPrompt || ''} ${s.cwd} ${s.id}`.toLowerCase().includes(needle));
  }
  all.sort((a, b) => b.updatedAt - a.updatedAt);
  return q.limit ? all.slice(0, q.limit) : all;
}

/** Find a session by full id or unique prefix. */
export function findSession(idOrPrefix: string): SessionInfo | null {
  const all = listSessions();
  const exact = all.find((s) => s.id === idOrPrefix);
  if (exact) return exact;
  const pre = all.filter((s) => s.id.startsWith(idOrPrefix));
  return pre.length === 1 ? pre[0] : null;
}

export function loadTranscript(s: SessionInfo): Transcript {
  return s.agent === 'claude' ? loadClaudeTranscript(s.file) : loadCodexTranscript(s.file);
}
