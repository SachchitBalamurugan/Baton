// The sidebar's Agents view: the sub-agents Claude Code and Codex started inside each open tab,
// read from their transcripts by the main process. Also keeps a running count per session that
// other parts of the UI (pane headers, the rail badge) can read.
import type { AgentKind, SessionSubagents, SubagentInfo, TabKind } from '../preload/api';
import { icon } from './icons';
import { AGENT_NAME, api, baseName, clear, h } from './util';

/** An open Claude or Codex pane, as the Agents view needs it. */
export interface OpenSession {
  key: number;
  kind: TabKind;
  sessionId?: string;
  cwd: string;
  title: string;
}

/** What the Agents view needs from the app. */
export interface AgentsHost {
  openSessions(): OpenSession[];
  focusTab(key: number): void;
  /** The Agents view is on screen. */
  agentsVisible(): boolean;
}

// ---------------------------------------------------------------- shared running counts

const running = new Map<string, number>();
const listeners = new Set<() => void>();
let latest: SessionSubagents[] = [];

/** Sub-agents still running in a session (0 when unknown). */
export function runningSubagents(sessionId: string): number {
  return running.get(sessionId) || 0;
}

/** Called after every poll that changed a running count. Returns an unsubscribe function. */
export function onSubagentsChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function totalRunning(): number {
  let n = 0;
  for (const v of running.values()) n += v;
  return n;
}

function store(list: SessionSubagents[]) {
  latest = list;
  const next = new Map<string, number>();
  for (const s of list) {
    const n = s.subagents.filter((a) => a.status === 'running').length;
    if (n) next.set(s.sessionId, n);
  }
  let changed = next.size !== running.size;
  for (const [k, v] of next) if (running.get(k) !== v) changed = true;
  running.clear();
  for (const [k, v] of next) running.set(k, v);
  if (changed) for (const cb of listeners) cb();
}

// ---------------------------------------------------------------- formatting

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const hr = Math.floor(m / 60);
  return `${hr}h ${String(m % 60).padStart(2, '0')}m`;
}

function fmtTok(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

function elapsedOf(a: SubagentInfo, now: number): number {
  return (a.status === 'running' ? now : a.endedAt || now) - a.startedAt;
}

const STATUS_TEXT: Record<SubagentInfo['status'], string> = { running: 'Running', done: 'Done', failed: 'Failed' };
/** Finished sub-agents shown per session before the rest fold into one line. */
const MAX_FINISHED = 6;

// ---------------------------------------------------------------- the view

export class AgentsView {
  readonly el: HTMLElement;
  private timer = 0;
  private tick = 0;
  private busy = false;
  private badge: HTMLElement | null = null;
  private headEls: HTMLElement[];
  private countEl: HTMLElement;

  constructor(private host: AgentsHost) {
    this.el = h('div.sa-view');
    this.countEl = h('span.count.sa-count.hidden');
    this.headEls = [
      h('div.sb-title', null, icon('agents', 18), 'Agents', this.countEl),
      h('button.btn.btn-small', { title: 'Read the transcripts again', onclick: () => this.poke() }, 'Refresh'),
    ];
    this.render();
  }

  /** Put a running count on the rail button and start polling. */
  start(railButton: HTMLElement | null) {
    if (railButton) {
      this.badge = h('span.sa-badge.hidden');
      railButton.append(this.badge);
    }
    window.addEventListener('focus', () => this.poke());
    this.loop();
    // Elapsed times tick every second while the view is on screen.
    this.tick = window.setInterval(() => {
      if (this.host.agentsVisible()) this.paintElapsed();
    }, 1000);
  }

  /** Poll now (the view was just opened, or the window got focus). */
  poke(): Promise<void> {
    clearTimeout(this.timer);
    return this.loop();
  }

  private async loop() {
    await this.refresh();
    // 2 s while the view is on screen and the window has focus; 5 s otherwise, for the badge.
    const fast = this.host.agentsVisible() && document.hasFocus();
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.loop(), fast ? 2000 : 5000);
  }

  async refresh() {
    if (this.busy) return;
    this.busy = true;
    try {
      const req = this.host
        .openSessions()
        .filter((s): s is OpenSession & { kind: AgentKind; sessionId: string } => (s.kind === 'claude' || s.kind === 'codex') && !!s.sessionId)
        .map((s) => ({ agent: s.kind, sessionId: s.sessionId, cwd: s.cwd }));
      store(req.length ? await api().subagents(req) : []);
    } catch (e) {
      console.warn('sub-agents failed', e);
    } finally {
      this.busy = false;
    }
    this.paintBadge();
    if (this.host.agentsVisible()) this.render();
  }

  private paintBadge() {
    const n = totalRunning();
    this.countEl.textContent = `${n} running`;
    this.countEl.classList.toggle('hidden', n === 0);
    if (!this.badge) return;
    this.badge.textContent = n > 99 ? '99+' : String(n);
    this.badge.classList.toggle('hidden', n === 0);
    this.badge.title = `${n} sub-agent${n === 1 ? '' : 's'} running`;
  }

  /** Header for the sidebar (title with the running count, Refresh). The same elements every time. */
  head(): HTMLElement[] {
    return this.headEls;
  }

  render() {
    clear(this.el);
    const sessions = this.host.openSessions().filter((s) => s.kind === 'claude' || s.kind === 'codex');
    const byId = new Map(latest.map((s) => [s.sessionId, s]));
    const now = Date.now();
    let any = false;
    for (const s of sessions) {
      const found = s.sessionId ? byId.get(s.sessionId) : undefined;
      const subs = found?.subagents || [];
      if (subs.length) any = true;
      this.el.append(this.sessionBlock(s, subs, now));
    }
    if (!any) {
      this.el.append(
        h('div.sa-empty', null,
          h('div.sa-empty-title', null, 'No sub-agents yet. When Claude Code or Codex starts one, it shows up here.'),
          sessions.length ? null : h('div.sa-empty-hint', null, 'Open a Claude or Codex tab to watch its sub-agents.'),
        ),
      );
    }
  }

  private sessionBlock(s: OpenSession, subs: SubagentInfo[], now: number): HTMLElement {
    const agent = s.kind as AgentKind;
    const live = subs.filter((a) => a.status === 'running');
    const done = subs.filter((a) => a.status !== 'running').sort((a, b) => (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt));
    const meta = !s.sessionId ? 'starting' : !subs.length ? 'none yet' : live.length ? `${live.length} running` : `${subs.length} finished`;
    const row = h('button.sa-session', {
      class: `kind-${agent}${live.length ? ' busy' : ''}`,
      title: `${AGENT_NAME[agent]} in ${s.cwd}${s.sessionId ? `\nSession ${s.sessionId}` : ''}\nClick to show this tab`,
      onclick: () => this.host.focusTab(s.key),
    },
      icon(agent, 15, 'agent-icon'),
      h('span.sa-session-title', null, s.title || baseName(s.cwd)),
      h('span.sa-session-meta', null, meta),
    );
    const box = h('div.sa-block', null, row);
    if (!subs.length) return box;
    const list = h('div.sa-list');
    for (const a of live) list.append(this.agentRow(a, now));
    for (const a of done.slice(0, MAX_FINISHED)) list.append(this.agentRow(a, now));
    if (done.length > MAX_FINISHED) list.append(h('div.sa-more', null, `and ${done.length - MAX_FINISHED} earlier`));
    box.append(list);
    return box;
  }

  private agentRow(a: SubagentInfo, now: number): HTMLElement {
    const status = a.stale ? 'stopped' : a.status;
    const label = a.stale ? 'Stopped (no result written)' : STATUS_TEXT[a.status];
    const bits: (HTMLElement | string)[] = [
      h('span.sa-name', null, a.name),
      h('span.sa-elapsed', { 'data-start': String(a.startedAt), 'data-end': a.status === 'running' ? '' : String(a.endedAt || '') }, a.startedAt ? fmtElapsed(elapsedOf(a, now)) : ''),
    ];
    if (a.toolUses != null) bits.push(h('span', null, `${a.toolUses} tool${a.toolUses === 1 ? '' : 's'}`));
    if (a.tokens != null) bits.push(h('span', null, `${fmtTok(a.tokens)} tokens`));
    if (a.background && a.agent === 'claude') bits.push(h('span.sa-bg', null, 'background'));
    return h('div.sa-agent', { class: `st-${status}`, title: `${label}: ${a.name}\n${a.task}` },
      h('span.sa-dot', { 'aria-label': label }),
      h('div.sa-main', null,
        h('div.sa-task', null, a.task),
        h('div.sa-meta', null, ...bits),
      ),
    );
  }

  /** Update elapsed times in place, without rebuilding the list. */
  private paintElapsed() {
    const now = Date.now();
    for (const e of this.el.querySelectorAll<HTMLElement>('.sa-elapsed')) {
      const start = Number(e.dataset.start);
      if (!start || e.dataset.end) continue;
      e.textContent = fmtElapsed(now - start);
    }
  }
}
