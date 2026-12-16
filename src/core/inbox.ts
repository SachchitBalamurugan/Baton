import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { batonDir, projectKey } from './paths';
import type { AgentKind } from './types';
import { parseJsonl, readText, writeFileAtomic } from './util';

/**
 * A small mailbox between agents: one JSON line per message in ~/.baton/inbox/<agent>.jsonl.
 * `baton tell codex "..."` writes here; the Baton app shows each message as a banner on a
 * Codex tab in the same folder, and types it in only when the user clicks.
 */
export interface InboxMessage {
  id: string;
  to: AgentKind;
  from: AgentKind | 'user';
  /** message: text for the other agent. handoff: a handoff brief to open. */
  kind: 'message' | 'handoff';
  text: string;
  /** Folder the sender was working in. */
  cwd: string;
  /** ISO time it was sent. */
  at: string;
  /** Handoff only: the brief, relative to cwd, and the prompt that starts the other agent on it. */
  brief?: string;
  briefFile?: string;
  prompt?: string;
}

export const AGENTS: AgentKind[] = ['claude', 'codex'];
const MAX_TEXT = 20000;

export function inboxDir(): string {
  return path.join(batonDir(), 'inbox');
}

export function inboxFile(agent: AgentKind): string {
  return path.join(inboxDir(), `${agent}.jsonl`);
}

function isMessage(m: any): m is InboxMessage {
  return (
    !!m &&
    typeof m.id === 'string' &&
    (m.to === 'claude' || m.to === 'codex') &&
    typeof m.text === 'string' &&
    typeof m.cwd === 'string' &&
    (m.kind === 'message' || m.kind === 'handoff')
  );
}

/** Leave a message for an agent. */
export function tell(o: Omit<InboxMessage, 'id' | 'at' | 'kind' | 'from'> & { kind?: InboxMessage['kind']; from?: InboxMessage['from']; now?: Date }): InboxMessage {
  const text = o.text.trim();
  if (!text) throw new Error('The message is empty.');
  if (text.length > MAX_TEXT) throw new Error(`Keep messages under ${MAX_TEXT} characters.`);
  const msg: InboxMessage = {
    id: crypto.randomBytes(6).toString('hex'),
    to: o.to,
    from: o.from || (o.to === 'claude' ? 'codex' : 'claude'),
    kind: o.kind || 'message',
    text,
    cwd: path.resolve(o.cwd),
    at: (o.now || new Date()).toISOString(),
  };
  if (o.brief) msg.brief = o.brief;
  if (o.briefFile) msg.briefFile = o.briefFile;
  if (o.prompt) msg.prompt = o.prompt;
  const file = inboxFile(o.to);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // One appended line per message, so two writers at once don't clobber each other.
  fs.appendFileSync(file, JSON.stringify(msg) + '\n');
  return msg;
}

/** True when `dir` is `project` or inside it. */
export function inProject(dir: string, project: string): boolean {
  const a = projectKey(path.resolve(dir));
  const b = projectKey(path.resolve(project));
  if (a === b) return true;
  const rel = path.relative(b, a);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Pending messages, oldest first. With `cwd`, only those sent from that folder (or below it). */
export function readInbox(agent?: AgentKind, cwd?: string): InboxMessage[] {
  const out: InboxMessage[] = [];
  for (const a of agent ? [agent] : AGENTS) {
    for (const m of parseJsonl(readText(inboxFile(a)) || '')) {
      if (isMessage(m) && m.to === a && (!cwd || inProject(m.cwd, cwd))) out.push(m);
    }
  }
  return out.sort((x, y) => x.at.localeCompare(y.at));
}

/** Remove messages that match. Returns what was removed. */
export function removeFromInbox(match: (m: InboxMessage) => boolean, agent?: AgentKind): InboxMessage[] {
  const removed: InboxMessage[] = [];
  for (const a of agent ? [agent] : AGENTS) {
    const file = inboxFile(a);
    const text = readText(file);
    if (text == null) continue;
    const keep: string[] = [];
    let changed = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = parseJsonl(line)[0];
      if (isMessage(m) && match(m)) {
        removed.push(m);
        changed = true;
      } else keep.push(line);
    }
    if (changed) writeFileAtomic(file, keep.length ? keep.join('\n') + '\n' : '');
  }
  return removed;
}

/** Read and clear an agent's pending messages (for `baton inbox`). */
export function takeInbox(agent?: AgentKind, cwd?: string): InboxMessage[] {
  return removeFromInbox((m) => !cwd || inProject(m.cwd, cwd), agent).sort((x, y) => x.at.localeCompare(y.at));
}

export function dismissMessage(id: string): boolean {
  return removeFromInbox((m) => m.id === id).length > 0;
}

/** A cheap fingerprint of the inbox files, so a watcher only re-reads them when they change. */
export function inboxStamp(): string {
  return AGENTS.map((a) => {
    try {
      const st = fs.statSync(inboxFile(a));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '-';
    }
  }).join('|');
}
