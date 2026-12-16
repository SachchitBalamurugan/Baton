import path from 'node:path';
import type { AgentState } from './live';
import type { NotifyMode } from './settings';
import type { AgentKind } from './types';

const AGENT_TITLE: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };

/** Whether a tab moving from `prev` to `next` is worth a desktop alert. */
export function isAlertWorthy(prev: AgentState | null, next: AgentState | null, reason?: string): boolean {
  if (next !== 'blocked' && next !== 'done') return false;
  if (next === prev) return false;
  // Claude says it is idle about a minute after a turn ends; the "finished" alert already covered that.
  if (next === 'blocked' && reason === 'idle_prompt' && prev === 'done') return false;
  return true;
}

/** unfocused: alert when Baton is in the background or the tab isn't the one on screen. */
export function shouldAlert(mode: unknown, windowFocused: boolean, tabIsActive: boolean): boolean {
  const m: NotifyMode = mode === 'always' || mode === 'off' ? mode : 'unfocused';
  if (m === 'off') return false;
  if (m === 'always') return true;
  return !windowFocused || !tabIsActive;
}

export function alertText(agent: AgentKind, state: 'blocked' | 'done', cwd: string, note?: string): { title: string; body: string } {
  const project = path.basename(cwd) || cwd;
  const name = AGENT_TITLE[agent];
  const title = state === 'blocked' ? `${name} needs your input in ${project}` : `${name} finished in ${project}`;
  return { title, body: (note || '').replace(/\s+/g, ' ').trim().slice(0, 180) };
}
