// First-run setup screen: shows where Claude Code and Codex keep their sessions, the projects
// they worked in (with a way straight back into each), whether each CLI is installed, and a
// few choices. Nothing here installs anything or sends anything anywhere.

import type { AgentCheck, AgentKind, Discovery, Project, SuggestedRoot } from '../preload/api';
import { agentIcon } from './sidebar-views';
import { icon } from './icons';
import { toast } from './ui';
import { AGENT_NAME, api, clear, fmtAgo, h, shortPath } from './util';

/** What the setup screen needs from the app. */
export interface SetupHost {
  /** Open a new agent tab in a project. */
  openAgent(kind: AgentKind, cwd: string): void;
  /** Resume the newest session in a project. */
  resumeLast(cwd: string): void;
  /** Setup closed: show the Projects view with fresh data. */
  done(): void;
}

const TOP_PROJECTS = 8;

let overlay: HTMLElement | null = null;

const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function headline(d: Discovery): string {
  const n = d.projects.length;
  if (!d.claudeSessions && !d.codexSessions) return 'No Claude Code or Codex sessions on this computer yet';
  const parts: string[] = [];
  if (d.claudeSessions) parts.push(plural(d.claudeSessions, 'Claude Code session'));
  if (d.codexSessions) parts.push(plural(d.codexSessions, 'Codex session'));
  return `Found ${parts.join(' and ')} in ${plural(n, 'project')}`;
}

/** Show the setup screen (scans first). Calling it again while it is open does nothing. */
export async function openSetup(host: SetupHost): Promise<void> {
  if (overlay) return;
  const inner = h('div.setup-inner', null,
    h('div.setup-scan', null, h('span.setup-spinner'), 'Looking for your Claude Code and Codex sessions on this computer…'),
  );
  overlay = h('div.setup', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Set up Baton' }, inner);
  document.body.append(overlay);
  let d: Discovery;
  try {
    d = await api().setupScan();
  } catch (e) {
    clear(inner);
    inner.append(
      h('h1', null, 'Set up Baton'),
      h('p.lead', null, `The scan didn't finish: ${e instanceof Error ? e.message : String(e)}`),
      h('div.setup-foot', null, h('button.btn', { onclick: () => close(host) }, 'Close')),
    );
    return;
  }
  render(inner, d, host);
}

function close(host: SetupHost) {
  overlay?.remove();
  overlay = null;
  host.done();
}

function render(inner: HTMLElement, d: Discovery, host: SetupHost) {
  clear(inner);
  const suggestedBoxes = new Map<SuggestedRoot, HTMLInputElement>();
  const connectBox = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  let busy = false;

  /** Save the choices (or none, for Skip), close, then run `then`. */
  const leave = async (apply: boolean, then?: () => void) => {
    if (busy) return;
    busy = true;
    for (const b of inner.querySelectorAll<HTMLButtonElement>('button')) b.disabled = true;
    const roots = apply ? [...suggestedBoxes].filter(([, b]) => b.checked).map(([s]) => s.path) : [];
    const connect = apply && connectBox.checked;
    try {
      const r = await api().setupFinish({ roots, connect });
      const said: string[] = [];
      if (r.added.length) said.push(`Added ${plural(r.added.length, 'project folder')}.`);
      if (r.connected) said.push('Connected Baton to Claude Code and Codex.');
      if (said.length) toast(said.join(' '), { tone: 'ok', ms: 4000 });
      if (r.notes.length) toast(r.notes.join(' '), { tone: 'warn', ms: 8000 });
    } catch (e) {
      toast(`Couldn't save setup: ${e instanceof Error ? e.message : String(e)}`, { tone: 'error' });
    }
    close(host);
    then?.();
  };

  const roots = d.roots.length
    ? h('div.setup-roots', null,
        h('span.setup-roots-label', null, 'Read from'),
        ...d.roots.map((r) =>
          h('span.setup-root', { title: r.path }, agentIcon(r.agent, 13), shortPath(r.path), h('span.muted', null, ` · ${plural(r.sessions, 'session')}`)),
        ),
      )
    : h('p.muted', null, 'No ~/.claude or ~/.codex folder yet. Sessions show up here after you run either agent once.');

  inner.append(
    h('div.setup-eyebrow', null, icon('ghost', 18), 'Welcome to Baton'),
    h('h1', null, headline(d)),
    h('p.lead', null, 'Baton only read these folders on this computer. Nothing was sent anywhere.'),
    roots,
    h('div.setup-cols', null,
      h('section.setup-projects', null, h('h2', null, 'Pick up where you left off'), projectList(d.projects, host, leave)),
      h('div.setup-side', null,
        h('section', null, h('h2', null, 'Agents'), agentRow(d.agents.claude), agentRow(d.agents.codex)),
        folderSection(d.suggested, suggestedBoxes),
        h('section', null,
          h('h2', null, 'Shared memory and alerts'),
          h('label.check.setup-check', null, connectBox, h('span', null, 'Connect shared memory and alerts to Claude Code and Codex')),
          h('p.setup-help', null,
            "Adds Baton's memory server, a Claude Code hook, Codex notification settings and Baton's slash commands to each agent's own config, so both share one memory and Baton knows when a tab needs you."),
        ),
      ),
    ),
    h('div.setup-foot', null,
      h('span.setup-help', null, 'Opening a project here also saves these choices. Run setup again any time from the command palette.'),
      h('button.btn', { onclick: () => leave(false) }, 'Skip'),
      h('button.btn.btn-primary', { onclick: () => leave(true) }, 'Finish'),
    ),
  );
}

function projectList(projects: Project[], host: SetupHost, leave: (apply: boolean, then?: () => void) => void): HTMLElement {
  if (!projects.length) {
    return h('div.setup-empty', null,
      'No projects yet. Start Claude Code or Codex in a folder from Baton and it shows up here and in the Projects view.');
  }
  // Folders that still exist come first: a deleted folder can't be opened.
  const top = [...projects.filter((p) => p.exists), ...projects.filter((p) => !p.exists)].slice(0, TOP_PROJECTS);
  const list = h('div.recent-list.setup-list', null,
    ...top.map((p) => {
      const counts = [
        p.claudeSessions ? h('span.kind-claude-text', null, agentIcon('claude', 12), `Claude ${p.claudeSessions}`) : null,
        p.codexSessions ? h('span.kind-codex-text', null, agentIcon('codex', 12), `Codex ${p.codexSessions}`) : null,
      ];
      const off = !p.exists;
      return h('div.recent-row.setup-proj', { class: off ? 'missing' : '' },
        h('div.recent-main', null,
          h('div.setup-proj-line', null,
            h('span.recent-title', { title: p.path }, p.name),
            h('span.setup-ago', null, p.lastActive ? fmtAgo(p.lastActive) : ''),
          ),
          h('div.recent-meta', { title: p.path }, shortPath(p.path)),
          h('div.setup-counts', null, ...counts, off ? h('span.warn-text', null, 'folder missing') : null),
        ),
        h('div.setup-proj-actions', null,
          h('button.btn.btn-small.btn-primary', { disabled: off, title: 'Resume the newest session here', onclick: () => leave(true, () => host.resumeLast(p.path)) }, icon('play', 10), 'Resume last'),
          h('button.chip.kind-claude', { disabled: off, title: 'New Claude Code tab here', onclick: () => leave(true, () => host.openAgent('claude', p.path)) }, '+ Claude'),
          h('button.chip.kind-codex', { disabled: off, title: 'New Codex tab here', onclick: () => leave(true, () => host.openAgent('codex', p.path)) }, '+ Codex'),
        ),
      );
    }),
  );
  const more = projects.length - top.length;
  return h('div', null, list, more > 0 ? h('p.setup-more', null, `${plural(more, 'more project')} in the Projects view.`) : null);
}

function agentRow(a: AgentCheck): HTMLElement {
  const name = AGENT_NAME[a.agent];
  if (a.found) {
    return h('div.setup-agent', null,
      agentIcon(a.agent, 16),
      h('div.setup-agent-main', null,
        h('div', null, name, h('span.setup-ok', null, 'found')),
        h('div.setup-path', { title: a.path }, shortPath(a.path || a.command)),
      ),
    );
  }
  return h('div.setup-agent', null,
    agentIcon(a.agent, 16),
    h('div.setup-agent-main', null,
      h('div', null, name, h('span.warn-text.setup-miss', null, 'not found')),
      h('div.setup-help', null, `"${a.command}" isn't on PATH. To install it, run:`),
      h('div.setup-cmd', null,
        h('code', null, a.install),
        h('button.btn.btn-small', {
          onclick: () => api().clipboardWrite(a.install).then(() => toast('Copied', { ms: 1400 }), () => undefined),
        }, 'Copy'),
      ),
    ),
  );
}

function folderSection(suggested: SuggestedRoot[], boxes: Map<SuggestedRoot, HTMLInputElement>): HTMLElement {
  const sec = h('section', null,
    h('h2', null, 'Project folders'),
    h('p.setup-help', null, 'Show every folder inside these as a project, even before an agent has run there.'),
  );
  if (!suggested.length) {
    sec.append(h('p.muted.small', null, 'No usual code folders found under your home folder. Add any folder later with Open folder… or the projectRoots setting.'));
    return sec;
  }
  for (const s of suggested) {
    const box = h('input', { type: 'checkbox', checked: s.repos > 0 }) as HTMLInputElement;
    boxes.set(s, box);
    sec.append(
      h('label.check.setup-check', { title: s.path }, box,
        h('span.setup-folder', null, shortPath(s.path)),
        h('span.muted', null, s.repos ? plural(s.repos, 'repo') : plural(s.folders, 'folder')),
      ),
    );
  }
  return sec;
}
