// The sidebar's Claude, Codex and Usage views, and the pieces the Projects view shares with them.
import type { AgentKind, AgentUsage, SessionInfo, Settings, UsageHistory, UsagePayload } from '../preload/api';
import { icon } from './icons';
import type { OpenSession } from './subagents-view';
import { toast } from './ui';
import { AGENT_NAME, AGENT_SHORT, api, baseName, clear, fmtAgo, h } from './util';

export type SidebarView = 'projects' | 'claude' | 'codex' | 'agents' | 'usage';
export const SIDEBAR_VIEWS: SidebarView[] = ['projects', 'claude', 'codex', 'agents', 'usage'];

export interface ViewHost {
  usage(): UsagePayload | null;
  settings(): Settings;
  applySettings(s: Settings): void;
  currentProject(): string;
  projectName(p: string): string;
  newTab(kind: AgentKind, cwd: string): void;
  resumeSession(s: SessionInfo): void;
  resumeLast(project: string): void;
  isOpen(sessionId: string): boolean;
  showView(v: SidebarView): void;
  /** Open Claude and Codex panes (shell panes too; the Agents view skips them). */
  openSessions(): OpenSession[];
  /** Show the pane with this key. */
  focusTab(key: number): void;
  /** The Agents view is on screen. */
  agentsVisible(): boolean;
}

// ---------------------------------------------------------------- formatting

export function agentIcon(agent: AgentKind, size = 14): HTMLSpanElement {
  const i = icon(agent, size, 'agent-icon');
  i.title = AGENT_NAME[agent];
  return i;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

export function fmtIn(ms: number): string {
  if (ms < 60000) return 'in under a minute';
  const m = Math.round(ms / 60000);
  if (m < 60) return `in ${m}m`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `in ${hr}h ${m % 60}m`;
  return `in ${Math.floor(hr / 24)}d ${hr % 24}h`;
}

/** "3:40 PM (in 1h 12m)", with the weekday when it is more than a day away. */
export function fmtReset(at: number, now = Date.now()): string {
  const d = new Date(at);
  const when = at - now > 20 * 3600000 ? d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${when} (${fmtIn(Math.max(0, at - now))})`;
}

export function fmtPercent(u: AgentUsage): string {
  if (u.percent == null) return '';
  return `${u.exact ? '' : '~'}${Math.round(u.percent)}%`;
}

function bar(percent: number | undefined, agent: AgentKind, cls = ''): HTMLElement {
  const pct = percent == null ? 0 : Math.min(100, Math.max(percent > 0 ? 2 : 0, percent));
  return h('div.ubar', { class: `kind-${agent}${cls ? ' ' + cls : ''}${percent == null ? ' unknown' : ''}` }, h('span.ubar-fill', { style: `width:${pct}%` }));
}

// ---------------------------------------------------------------- session rows

export function sessionRow(s: SessionInfo, opts: { open: boolean; showProject?: boolean; onClick: () => void }): HTMLElement {
  return h(
    'div.sess',
    {
      class: opts.open ? 'open' : '',
      title: `${s.title}\n${AGENT_NAME[s.agent]} session ${s.id}\n${s.cwd}${s.model ? `\nModel: ${s.model}` : ''}\nClick to ${opts.open ? 'show its tab' : 'resume in a new tab'}`,
      onclick: opts.onClick,
    },
    agentIcon(s.agent, 15),
    h('span.sess-title', null, s.title || '(untitled)'),
    h(
      'span.sess-meta',
      null,
      opts.showProject ? h('span.sess-proj', null, baseName(s.cwd)) : null,
      opts.showProject ? ' · ' : '',
      fmtAgo(s.updatedAt),
      s.gitBranch ? h('span.branch', null, s.gitBranch) : null,
      opts.open ? h('span.open-tag', null, 'open') : null,
    ),
  );
}

/** Today, Yesterday, This week (last 7 days), Older. */
export function groupByAge(list: SessionInfo[], now = Date.now()): [string, SessionInfo[]][] {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const today = d.getTime();
  const yesterday = new Date(d).setDate(d.getDate() - 1);
  const week = new Date(d).setDate(d.getDate() - 6);
  const groups: [string, SessionInfo[]][] = [['Today', []], ['Yesterday', []], ['This week', []], ['Older', []]];
  for (const s of list) {
    const t = s.updatedAt;
    groups[t >= today ? 0 : t >= yesterday ? 1 : t >= week ? 2 : 3][1].push(s);
  }
  return groups.filter(([, l]) => l.length);
}

// ---------------------------------------------------------------- Claude / Codex views

/** Head of the Claude or Codex view: name, a New tab button and a small usage meter. */
export function agentHead(agent: AgentKind, host: ViewHost, count: number | null): HTMLElement {
  const cwd = host.currentProject();
  const u = host.usage()?.[agent];
  const meterText = !u ? 'Usage: loading' : u.percent != null ? `${fmtPercent(u)} used` : u.tokens ? `${fmtTokens(u.tokens)} tokens` : 'No usage data yet';
  return h('div.agent-head', { class: `kind-${agent}` },
    h('div.agent-title', null,
      agentIcon(agent, 24),
      h('div.agent-name', null,
        h('div', null, AGENT_NAME[agent]),
        h('div.agent-sub', null, count == null ? 'Loading sessions' : `${count} past session${count === 1 ? '' : 's'}`),
      ),
    ),
    h('button.btn.btn-primary.agent-new', {
      class: `kind-${agent}`,
      title: `Start ${AGENT_NAME[agent]} in ${cwd}`,
      onclick: () => host.newTab(agent, cwd),
    }, icon('plus', 14), `New ${AGENT_SHORT[agent]} tab`, h('span.agent-where', null, `in ${host.projectName(cwd)}`)),
    h('button.mini-meter', { class: `kind-${agent}${host.usage()?.offer[agent] ? ' hot' : ''}`, title: 'Open the Usage view', onclick: () => host.showView('usage') },
      h('span.mini-meter-text', null, meterText),
      u?.resetsAt ? h('span.mini-meter-reset', null, `resets ${fmtReset(u.resetsAt).replace(/ \(.*\)$/, '')}`) : null,
      bar(u?.percent, agent),
    ),
  );
}

export function renderAgentList(box: HTMLElement, agent: AgentKind, sessions: SessionInfo[] | null, search: string, host: ViewHost) {
  if (!sessions) {
    box.append(h('div.sb-empty', null, 'Loading…'));
    return;
  }
  const q = search.toLowerCase();
  const list = q ? sessions.filter((s) => `${s.title} ${s.firstPrompt || ''} ${s.cwd} ${s.id} ${s.gitBranch || ''}`.toLowerCase().includes(q)) : sessions;
  if (!list.length) {
    box.append(h('div.sb-empty', null, q ? `No ${AGENT_SHORT[agent]} sessions match.` : `No ${AGENT_NAME[agent]} sessions on this machine yet.`));
    return;
  }
  for (const [label, group] of groupByAge(list)) {
    box.append(h('div.sb-section', null, label, h('span.count', null, String(group.length))));
    for (const s of group) box.append(sessionRow(s, { open: host.isOpen(s.id), showProject: true, onClick: () => host.resumeSession(s) }));
  }
}

// ---------------------------------------------------------------- Usage view

type Mode = Settings['handoffMode'];
const MODES: [Mode, string][] = [
  ['off', 'Off'],
  ['ask', 'Ask me'],
  ['auto', 'Automatic'],
];

/**
 * Built once and kept: usage events and refreshes only redraw the cards and the history, so
 * whatever the user is typing in the Handoff form stays put.
 */
export class UsageView {
  readonly el: HTMLElement;
  private cards: HTMLElement;
  private history: HTMLElement;
  private windowBox: HTMLElement;
  private dirty = false;
  private mode: Mode = 'ask';
  private modeBtns = new Map<Mode, HTMLButtonElement>();
  private claudePct: HTMLInputElement;
  private codexPct: HTMLInputElement;
  private budget: HTMLInputElement;
  private note: HTMLElement;
  private hist: UsageHistory | null = null;
  private loading = false;

  constructor(private host: ViewHost) {
    this.cards = h('div.ucards');
    this.history = h('div.usec');
    this.windowBox = h('div.usec');
    const num = (min: number, max: number) => {
      const i = h('input.input.num', { type: 'number', min: String(min), max: String(max), spellcheck: false });
      i.addEventListener('input', () => this.markDirty());
      return i;
    };
    this.claudePct = num(1, 100);
    this.codexPct = num(1, 100);
    this.budget = num(0, 1e12);
    this.note = h('span.form-note');
    const seg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Handoff mode' });
    for (const [m, label] of MODES) {
      const b = h('button.seg-btn', {
        type: 'button',
        role: 'radio',
        onclick: () => {
          this.mode = m;
          this.paintMode();
          this.markDirty();
        },
      }, label);
      this.modeBtns.set(m, b);
      seg.append(b);
    }
    const field = (label: string, control: HTMLElement, help?: string) =>
      h('label.field', null, h('span.field-label', null, label), control, help ? h('span.field-help', null, help) : null);
    const pct = (input: HTMLInputElement) => h('div.input-suffix', null, input, h('span', null, '%'));
    const form = h('form.usec.handoff-form', {
      novalidate: true,
      onsubmit: (e: Event) => {
        e.preventDefault();
        this.save();
      },
    },
      h('div.usec-head', null, h('h4', null, 'Handoff'), this.note),
      h('p.usec-help', null, 'When an agent gets close to its limit, Baton can hand the work to the other one.'),
      seg,
      h('div.two', null,
        field('Claude at', pct(this.claudePct)),
        field('Codex at', pct(this.codexPct)),
      ),
      field('Claude token budget (5h)', this.budget, '0 = learn it from the first limit hit.'),
      h('div.row-end', null,
        h('button.btn.btn-small', { type: 'button', onclick: () => ((this.dirty = false), this.syncForm(true)) }, 'Reset'),
        h('button.btn.btn-small.btn-primary', { type: 'submit' }, 'Save'),
      ),
    );
    this.el = h('div.usage-view', null, this.cards, form, this.history, this.windowBox);
    this.syncForm(true);
    this.renderCards();
    this.renderHistory();
  }

  private markDirty() {
    this.dirty = true;
    this.note.textContent = 'Not saved';
    this.note.className = 'form-note dirty';
  }

  private paintMode() {
    for (const [m, b] of this.modeBtns) {
      b.classList.toggle('on', m === this.mode);
      b.setAttribute('aria-checked', String(m === this.mode));
    }
  }

  /** Put the saved settings into the form, unless the user has unsaved changes. */
  syncForm(force = false) {
    if (this.dirty && !force) return;
    const s = this.host.settings();
    this.mode = s.handoffMode;
    this.paintMode();
    this.claudePct.value = String(s.claudeHandoffPercent);
    this.codexPct.value = String(s.codexHandoffPercent);
    this.budget.value = String(s.claudeTokenBudget);
    if (force) {
      this.note.textContent = '';
      this.note.className = 'form-note';
    }
  }

  private async save() {
    const s = this.host.settings();
    const clampPct = (v: string, d: number) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) && n >= 1 ? Math.min(100, n) : d;
    };
    const patch: Partial<Settings> = {
      handoffMode: this.mode,
      claudeHandoffPercent: clampPct(this.claudePct.value, s.claudeHandoffPercent),
      codexHandoffPercent: clampPct(this.codexPct.value, s.codexHandoffPercent),
      claudeTokenBudget: Math.max(0, Math.round(Number(this.budget.value) || 0)),
    };
    try {
      const next = await api().saveSettings(patch);
      this.dirty = false;
      this.host.applySettings(next);
      this.syncForm(true);
      this.note.textContent = 'Saved';
      this.note.className = 'form-note ok';
    } catch (e) {
      toast(`Couldn't save: ${(e as Error).message}`, { tone: 'error' });
    }
  }

  /** Redraw the two agent cards from the latest usage payload. */
  renderCards() {
    clear(this.cards);
    const u = this.host.usage();
    for (const agent of ['claude', 'codex'] as const) this.cards.append(this.card(agent, u));
  }

  private card(agent: AgentKind, payload: UsagePayload | null): HTMLElement {
    const u = payload?.[agent];
    const s = this.host.settings();
    const now = Date.now();
    const threshold = agent === 'claude' ? s.claudeHandoffPercent : s.codexHandoffPercent;
    const head = h('div.ucard-head', null,
      agentIcon(agent, 20),
      h('span.ucard-name', null, AGENT_NAME[agent]),
      u ? h('span.tag', { class: u.exact ? 'exact' : 'est', title: u.exact ? 'Reported by the agent itself' : 'Worked out by Baton' }, u.exact ? 'Exact' : 'Estimate') : null,
      u?.limited ? h('span.tag.hot', null, 'Limit reached') : null,
    );
    const card = h('div.ucard', { class: `kind-${agent}${payload?.offer[agent] ? ' hot' : ''}`, title: u?.detail || '' }, head);
    if (!u) {
      card.append(h('div.ucard-line.muted', null, 'Loading…'));
      return card;
    }
    let big: string;
    let unit = '';
    if (u.percent != null) big = fmtPercent(u);
    else if (agent === 'claude' && u.tokens) {
      big = fmtTokens(u.tokens);
      unit = 'tokens';
    } else big = 'No data';
    const barEl = bar(u.percent, agent);
    if (u.percent != null && threshold < 100) barEl.append(h('span.ubar-mark', { style: `left:${threshold}%`, title: `Handoff at ${threshold}%` }));
    card.append(
      h('div.ucard-big', { class: u.percent == null && !unit ? 'none' : '' }, big, unit ? h('span.ucard-unit', null, unit) : null, h('span.ucard-unit', null, u.percent != null ? 'of 5h window' : '')),
      barEl,
      h('div.ucard-line', null, u.resetsAt && u.resetsAt > now ? `Resets ${fmtReset(u.resetsAt, now)}` : agent === 'claude' ? 'No active 5h window' : 'No reset time reported'),
    );
    if (agent === 'claude') {
      const tokens = u.tokens || 0;
      card.append(
        h('div.ucard-line', null,
          u.budget ? `${fmtTokens(tokens)} of ${fmtTokens(u.budget)} tokens` : `${fmtTokens(tokens)} tokens, no budget yet`,
          h('span.muted', null, u.budget ? (s.claudeTokenBudget ? ' (your budget)' : ' (learned)') : ''),
        ),
      );
    } else if (u.weekPercent != null) {
      card.append(
        h('div.ucard-week', null,
          h('div.ucard-line', null, `This week ${Math.round(u.weekPercent)}%`),
          bar(u.weekPercent, agent, 'thin'),
          u.weekResetsAt && u.weekResetsAt > now ? h('div.ucard-line', null, `Week resets ${fmtReset(u.weekResetsAt, now)}`) : null,
        ),
      );
    }
    const foot = u.exact
      ? agent === 'codex' && u.since
        ? `Exact, from Codex's own report ${fmtAgo(u.since, now)}`
        : 'Exact, reported by the agent'
      : u.budget
        ? 'Estimated by Baton from your transcripts'
        : 'Estimated. Set a budget below, or Baton learns it at your first limit hit.';
    card.append(h('div.ucard-foot', null, foot));
    return card;
  }

  /** Reload the history (the main process caches it for a few seconds). */
  async refreshHistory() {
    if (this.loading) return;
    this.loading = true;
    try {
      this.hist = await api().usageHistory({ days: 14 });
    } catch (e) {
      console.warn('usage history failed', e);
    } finally {
      this.loading = false;
    }
    this.renderHistory();
  }

  private renderHistory() {
    clear(this.history);
    clear(this.windowBox);
    const hist = this.hist;
    this.history.append(
      h('div.usec-head', null, h('h4', null, 'Last 14 days'),
        hist ? h('span.legend', null,
          h('span.lg.kind-claude', null, h('i'), `Claude ${fmtTokens(hist.totals.claude)}`),
          h('span.lg.kind-codex', null, h('i'), `Codex ${fmtTokens(hist.totals.codex)}`),
        ) : null,
      ),
    );
    if (!hist) {
      this.history.append(h('div.sb-empty', null, 'Loading…'));
      this.windowBox.append(h('div.usec-head', null, h('h4', null, 'This window')));
      return;
    }
    const max = Math.max(1, ...hist.days.map((d) => Math.max(d.claude, d.codex)));
    const chart = h('div.hchart');
    hist.days.forEach((d, i) => {
      const date = new Date(d.start);
      const label = i === hist.days.length - 1 ? 'Today' : date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      const ht = (n: number) => `height:${n ? Math.max(2, (n / max) * 100) : 0}%`;
      chart.append(
        h('div.hcol', { title: `${label}\nClaude ${fmtTokens(d.claude)} tokens\nCodex ${fmtTokens(d.codex)} tokens` },
          h('div.hbars', null, h('span.hbar.kind-claude', { style: ht(d.claude) }), h('span.hbar.kind-codex', { style: ht(d.codex) })),
          h('div.hlabel', { class: i === hist.days.length - 1 ? 'today' : '' }, i % 2 === (hist.days.length - 1) % 2 ? String(date.getDate()) : ''),
        ),
      );
    });
    this.history.append(chart, h('div.hscale', null, `Tallest bar ${fmtTokens(max)} tokens. Cache reads are not counted.`));

    const w = hist.window;
    const starts = [w.claude?.start, w.codex.start].filter((x): x is number => x != null);
    const since = starts.length ? Math.min(...starts) : Date.now();
    this.windowBox.append(
      h('div.usec-head', null, h('h4', null, 'This window'), h('span.muted.small', null, `since ${new Date(since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)),
    );
    if (!hist.topProjects.length) {
      this.windowBox.append(h('div.sb-empty', null, 'No tokens used in this 5-hour window yet.'));
      return;
    }
    const top = Math.max(1, ...hist.topProjects.map((p) => p.tokens));
    this.windowBox.append(h('div.usub', null, 'Projects'));
    for (const p of hist.topProjects) {
      this.windowBox.append(
        h('button.urow', { title: `${p.path}\nClaude ${fmtTokens(p.claude)} · Codex ${fmtTokens(p.codex)}\nClick to resume the last session here`, onclick: () => this.host.resumeLast(p.path) },
          h('span.urow-name', null, p.name),
          h('span.urow-tokens', null, fmtTokens(p.tokens)),
          h('span.stack', null,
            h('span.kind-claude', { style: `width:${(p.claude / top) * 100}%` }),
            h('span.kind-codex', { style: `width:${(p.codex / top) * 100}%` }),
          ),
        ),
      );
    }
    this.windowBox.append(h('div.usub', null, 'Sessions'));
    for (const t of hist.topSessions) {
      const s = t.session;
      this.windowBox.append(
        h('button.urow.urow-sess', { title: `${s.title}\n${s.cwd}\nClick to resume`, onclick: () => this.host.resumeSession(s) },
          agentIcon(s.agent, 14),
          h('span.urow-name', null, s.title || '(untitled)'),
          h('span.urow-tokens', null, fmtTokens(t.tokens)),
          h('span.urow-meta', null, `${baseName(s.cwd)} · ${fmtAgo(s.updatedAt)}`),
        ),
      );
    }
  }
}
