import fs from 'node:fs';
import path from 'node:path';
import { gitSnapshot, excludeFromGit } from './git';
import { checkEdits, renderEditCheck, summarizeByFile, type FileCheck } from './edits';
import { renderMemory } from './memory';
import { projectBatonDir, projectKey } from './paths';
import { listSessions, loadTranscript } from './sessions';
import type { AgentKind, SessionInfo, Transcript } from './types';
import { truncate } from './util';

export const AGENT_NAME: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };

export interface HandoffOptions {
  from: AgentKind;
  to: AgentKind;
  project: string;
  /** Session being handed off. Defaults to the newest `from` session in the project. */
  session?: SessionInfo | null;
  reason?: string;
  /** How many recent turns to include. */
  maxTurns?: number;
  now?: Date;
}

export interface Handoff {
  file: string;
  relPath: string;
  /** First prompt for the receiving agent. */
  prompt: string;
  brief: string;
  session: SessionInfo | null;
  /** The previous agent's edits, checked against the disk (empty without a transcript). */
  edits: FileCheck[];
}

function rel(project: string, f: string): string {
  const r = path.relative(project, f);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : f;
}

function clip(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? t.slice(0, n) + `\n… (${t.length - n} more characters)` : t;
}

/** The previous agent's edits, each checked against the files as they are now. */
export function checkTranscriptEdits(o: Pick<HandoffOptions, 'project'>, t: Transcript | null): FileCheck[] {
  if (!t || !t.edits.length) return [];
  return summarizeByFile(checkEdits(t.edits, { baseDir: t.cwd || o.project }));
}

export function buildBrief(o: HandoffOptions, t: Transcript | null, session: SessionInfo | null, files: FileCheck[] = checkTranscriptEdits(o, t)): string {
  const now = o.now || new Date();
  const g = gitSnapshot(o.project);
  const from = AGENT_NAME[o.from];
  const to = AGENT_NAME[o.to];
  const out: string[] = [];
  out.push(`# Handoff: ${from} to ${to}`, '');
  out.push(`- Project: ${o.project}`);
  out.push(`- Written: ${now.toISOString()}`);
  out.push(`- Reason: ${o.reason || `${from} is running low on usage`}`);
  if (session) {
    const resume = session.agent === 'claude' ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
    out.push(`- Previous session: ${from} ${session.id} (to go back later: \`${resume}\`)`);
  }
  out.push('');
  out.push(`You are taking over from ${from}, which stopped partway through. This brief is what it knew. Trust the files on disk over the transcript if they disagree.`, '');

  if (t && t.turns.length) {
    const users = t.turns.filter((x) => x.role === 'user');
    const firstUser = users[0];
    const lastUser = users[users.length - 1];
    const lastAssistant = [...t.turns].reverse().find((x) => x.role === 'assistant');
    if (firstUser) out.push('## Original task', '', clip(firstUser.text, 3000), '');
    out.push('## Where it stopped', '');
    if (lastUser && lastUser !== firstUser) out.push('Latest request from the user:', '', '> ' + clip(lastUser.text, 2000).replace(/\n/g, '\n> '), '');
    if (lastAssistant) out.push(`Last thing ${from} said:`, '', '> ' + clip(lastAssistant.text, 2500).replace(/\n/g, '\n> '), '');
    const max = o.maxTurns ?? 12;
    const recent = t.turns.slice(-max);
    out.push(`## Recent conversation (last ${recent.length} turns, oldest first)`, '');
    for (const turn of recent) {
      const who = turn.role === 'user' ? 'User' : from;
      out.push(`**${who}:** ${clip(turn.text, turn.role === 'user' ? 1200 : 900)}`, '');
    }
    out.push(...renderEditCheck(files, { agentName: from, rel: (f) => rel(o.project, f), hasGit: !!g }));
    if (t.commands.length) {
      out.push('## Commands it ran recently', '');
      for (const c of t.commands.slice(-12)) out.push('- `' + truncate(c, 160).replace(/`/g, "'") + '`');
      out.push('');
    }
  } else {
    out.push('## Conversation', '', `No ${from} transcript was found for this project, so this brief only has the repo state and shared memory.`, '');
  }

  if (g) {
    out.push('## Git state', '', `Branch: ${g.branch}`, '');
    out.push('Uncommitted changes (`git status --short`):', '', '```', g.status || '(clean)', '```', '');
    if (g.diffStat) out.push('Diff stat against HEAD:', '', '```', g.diffStat, '```', '');
    if (g.recentCommits) out.push('Recent commits:', '', '```', g.recentCommits, '```', '');
  }

  out.push('## Shared memory', '', renderMemory(o.project), '');
  out.push('## How to continue', '');
  out.push(g ? '1. Look at the real state first (`git status`, `git diff`, run the tests) before changing anything. Redo any edit listed as not on disk, and check the ones Baton couldn\'t confirm.' : '1. Look at the real state first (open the files above, run the tests) before changing anything. Redo any edit listed as not on disk, and check the ones Baton couldn\'t confirm.');
  out.push('2. Finish the latest user request above, then carry on with the original task.');
  out.push('3. Save lasting decisions to shared memory (`memory_add` tool on the `baton` MCP server, or `baton memory add "..."`).');
  out.push('4. Tell the user in one line that you picked up from ' + from + ' and what you are doing next.');
  return out.join('\n') + '\n';
}

/** Newest session of an agent in a project. */
export function latestSession(agent: AgentKind, project: string): SessionInfo | null {
  return listSessions({ agent, project, limit: 1 })[0] || null;
}

export function createHandoff(o: HandoffOptions): Handoff {
  const session = o.session === undefined ? latestSession(o.from, o.project) : o.session;
  const transcript = session && projectKey(session.cwd) === projectKey(o.project) ? loadTranscript(session) : session ? loadTranscript(session) : null;
  const edits = checkTranscriptEdits(o, transcript);
  const brief = buildBrief(o, transcript, session, edits);
  const now = o.now || new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const dir = path.join(projectBatonDir(o.project), 'handoffs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${stamp}-${o.from}-to-${o.to}.md`);
  fs.writeFileSync(file, brief);
  excludeFromGit(o.project, '.baton/handoffs/');
  const relPath = path.relative(o.project, file).split(path.sep).join('/');
  const prompt = `You are picking up work that ${AGENT_NAME[o.from]} started in this project. Read the handoff brief at ${relPath} first, then continue from where it stopped.`;
  return { file, relPath, prompt, brief, session, edits };
}
