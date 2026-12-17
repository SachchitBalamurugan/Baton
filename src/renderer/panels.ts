import type { MemoryEntry, MemoryStatus, Project, SessionInfo, Settings } from '../preload/api';
import { modal, toast } from './ui';
import { AGENT_BADGE, api, baseName, clear, fmtAgo, fuzzyScore, h, shortPath } from './util';

export interface Action {
  id: string;
  label: string;
  keys: string;
  run: () => void;
}

export interface Ctx {
  currentProject(): string;
  settings(): Settings;
  applySettings(s: Settings): void;
  actions(): Action[];
  projects(): Project[];
  openProject(p: string): void;
  resumeSession(s: SessionInfo): void;
  focusTerminal(): void;
  memoryEl: HTMLElement;
  onLayout(): void;
  /** Project the memory drawer and status bar talk about ('' = none). */
  memoryProject(): string;
  memoryStatus(): MemoryStatus | null;
  connectMemory(project: string): Promise<void>;
  refreshMemory(): void;
}

// ---------------------------------------------------------------- memory drawer

let memOpen = false;
export function memoryOpen() {
  return memOpen;
}

export function toggleMemory(ctx: Ctx, force?: boolean) {
  memOpen = force ?? !memOpen;
  ctx.memoryEl.classList.toggle('hidden', !memOpen);
  document.body.classList.toggle('memory-open', memOpen);
  if (memOpen) renderMemory(ctx, true);
  else ctx.focusTerminal();
  requestAnimationFrame(() => ctx.onLayout());
}

function entryTime(e: MemoryEntry): string {
  const t = e.ts ? Date.parse(e.ts) : NaN;
  return Number.isFinite(t) ? fmtAgo(t) : '';
}

export async function renderMemory(ctx: Ctx, focusInput = false) {
  const project = ctx.memoryProject() || ctx.currentProject();
  let view;
  try {
    view = await api().memory(project);
  } catch (e) {
    clear(ctx.memoryEl);
    ctx.memoryEl.append(h('div.sb-empty', null, `Couldn't read memory: ${(e as Error).message}`));
    return;
  }
  const root = ctx.memoryEl;
  clear(root);

  const list = (scope: 'project' | 'global', entries: MemoryEntry[]) => {
    const box = h('div.mem-list');
    if (!entries.length) box.append(h('div.sb-empty', null, scope === 'project' ? 'Nothing saved for this project yet.' : 'No global notes yet.'));
    for (const e of entries) {
      box.append(
        h('div.mem-entry', null,
          h('div.mem-text', null, e.text),
          h('div.mem-meta', null,
            [e.by, entryTime(e), e.tags.length ? e.tags.map((t) => `#${t}`).join(' ') : ''].filter(Boolean).join(' · '),
            h('button.icon-btn.mem-del', {
              title: 'Delete',
              onclick: async () => {
                await api().memoryRemove(scope, e.id, scope === 'project' ? view!.project : undefined);
                renderMemory(ctx);
              },
            }, '×'),
          ),
        ),
      );
    }
    return box;
  };

  const input = h('textarea.mem-input', { placeholder: 'Add a note both agents should know (Enter to save, Shift+Enter for a new line)', rows: 2 });
  const scopeSel = h('select.mem-scope', null,
    h('option', { value: 'project', disabled: !view.project }, 'Project'),
    h('option', { value: 'global' }, 'Global'),
  );
  scopeSel.value = view.project ? 'project' : 'global';
  const add = async () => {
    const text = input.value.trim();
    if (!text) return;
    const scope = scopeSel.value === 'global' ? 'global' : 'project';
    try {
      await api().memoryAdd(scope, text, scope === 'project' ? view!.project : undefined);
      input.value = '';
      renderMemory(ctx, true);
    } catch (e) {
      toast(`Couldn't save: ${(e as Error).message}`, { tone: 'error' });
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      add();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      toggleMemory(ctx, false);
    }
  });

  const link = view.project ? connectionCard(ctx, view.project, view.linked) : null;

  root.append(
    h('div.drawer-head', null,
      h('h3', null, 'Shared memory'),
      h('button.icon-btn', { title: 'Close (Ctrl+Shift+M)', onclick: () => toggleMemory(ctx, false) }, '×'),
    ),
    h('div.drawer-body', null,
      h('div.mem-section', null,
        h('div.mem-section-head', null,
          h('span', null, 'Project'),
          h('span.muted.small', { title: view.project || '' }, view.project ? baseName(view.project) : 'no project'),
          view.projectFile ? h('button.link-btn', { onclick: () => api().openPath(view!.projectFile!).catch(() => toast('No memory file yet.')) }, 'Open file') : null,
        ),
        link,
        list('project', view.projectEntries),
      ),
      h('div.mem-section', null,
        h('div.mem-section-head', null,
          h('span', null, 'Global'),
          h('span.muted.small', null, 'every project'),
          h('button.link-btn', { onclick: () => api().openPath(view!.globalFile).catch(() => toast('No global memory file yet.')) }, 'Open file'),
        ),
        list('global', view.globalEntries),
      ),
    ),
    h('div.drawer-foot', null, input, h('div.row-end', null, scopeSel, h('button.btn.btn-primary.btn-small', { onclick: add }, 'Add'))),
  );
  if (focusInput) input.focus();
}

/** The "is memory hooked up?" card at the top of the drawer: one line per piece, one button. */
function connectionCard(ctx: Ctx, project: string, linked: boolean): HTMLElement {
  const st = ctx.memoryStatus();
  type Row = { ok: boolean; label: string; note: string; skip?: boolean };
  const agentRow = (name: string, a?: { installed: boolean; connected: boolean }): Row => {
    if (!a) return { ok: false, label: name, note: 'checking…' };
    if (!a.installed) return { ok: false, label: name, note: 'not installed', skip: true };
    return a.connected ? { ok: true, label: name, note: 'reads and writes memory' } : { ok: false, label: name, note: 'not set up yet' };
  };
  const rows: Row[] = [
    agentRow('Claude Code', st?.agents.claude),
    agentRow('Codex', st?.agents.codex),
    linked
      ? { ok: true, label: baseName(project), note: 'linked in CLAUDE.md and AGENTS.md' }
      : { ok: false, label: baseName(project), note: 'not linked yet' },
  ];
  const ready = rows.every((r) => r.ok || r.skip) && rows.some((r) => r.ok && r.label !== baseName(project));
  const card = h('div.mem-conn', { class: ready ? 'on' : 'off' });
  card.append(
    h('div.mem-conn-head', null,
      h('span.mem-dot'),
      h('span.mem-conn-title', null, ready ? 'Connected' : 'Not connected yet'),
      h('span.muted.small', null, ready ? 'Both agents share this memory.' : 'One click sets up everything below.'),
    ),
  );
  const list = h('div.mem-conn-rows');
  for (const r of rows) {
    list.append(
      h('div.mem-conn-row', { class: r.ok ? 'ok' : r.skip ? 'skip' : 'todo' },
        h('span.mem-conn-mark', null, r.ok ? '✓' : r.skip ? '–' : '○'),
        h('span.mem-conn-label', null, r.label),
        h('span.muted.small', null, r.note),
      ),
    );
  }
  card.append(list);
  const actions = h('div.mem-conn-actions');
  if (!ready) {
    const btn = h('button.btn.btn-primary.btn-small', {
      onclick: async () => {
        btn.disabled = true;
        btn.textContent = 'Connecting…';
        await ctx.connectMemory(project);
        renderMemory(ctx);
      },
    }, 'Connect memory');
    actions.append(btn);
  }
  if (linked) {
    actions.append(
      h('button.link-btn', {
        title: 'Removes the Baton block from CLAUDE.md and AGENTS.md in this project',
        onclick: async () => {
          await api().memoryUnlink(project);
          toast('Disconnected. The Baton block is gone from CLAUDE.md and AGENTS.md.', { ms: 3500 });
          ctx.refreshMemory();
          renderMemory(ctx);
        },
      }, 'Disconnect this project'),
    );
  }
  card.append(actions);
  return card;
}

// ---------------------------------------------------------------- settings

export async function openSettings(ctx: Ctx) {
  const s = await api().getSettings();
  const field = (label: string, control: HTMLElement, help?: string) =>
    h('label.field', null, h('span.field-label', null, label), control, help ? h('span.field-help', null, help) : null);
  const text = (v: string, ph = '') => h('input.input', { value: v, placeholder: ph, spellcheck: false });
  const num = (v: number, min: number, max: number) => h('input.input.num', { type: 'number', value: String(v), min: String(min), max: String(max) });

  const mode = h('select.input', null, ...(['off', 'ask', 'auto'] as const).map((m) => h('option', { value: m }, m === 'off' ? 'Off' : m === 'ask' ? 'Ask me' : 'Automatic')));
  mode.value = s.handoffMode;
  const claudePct = num(s.claudeHandoffPercent, 1, 100);
  const codexPct = num(s.codexHandoffPercent, 1, 100);
  const budget = num(s.claudeTokenBudget, 0, 1e12);
  const claudeCmd = text(s.claudeCommand, 'claude');
  const codexCmd = text(s.codexCommand, 'codex');
  const claudeArgs = text(s.claudeArgs.join(' '), 'e.g. --model opus');
  const codexArgs = text(s.codexArgs.join(' '), 'e.g. --model gpt-5-codex');
  const shell = text(s.shell, 'default');
  const fontFamily = text(s.fontFamily);
  const fontSize = num(s.fontSize, 8, 40);
  const restore = h('input', { type: 'checkbox', checked: s.restoreTabs });
  const logo = h('input', { type: 'checkbox', checked: s.showLogo !== false });
  const inShell = h('input', { type: 'checkbox', checked: s.agentInShell !== false });
  const gpu = h('input', { type: 'checkbox', checked: s.gpu !== false });
  const quickKey = text(s.quickTerminalKey ?? '', 'e.g. Control+Alt+`');
  const notifyLabels: Record<Settings['notify'], string> = {
    unfocused: "When I'm not looking at that tab",
    always: 'Always',
    off: 'Off',
  };
  const notify = h('select.input', null, ...(['unfocused', 'always', 'off'] as const).map((m) => h('option', { value: m }, notifyLabels[m])));
  notify.value = s.notify === 'always' || s.notify === 'off' ? s.notify : 'unfocused';
  const roots = h('textarea.input', { rows: 3, spellcheck: false, placeholder: 'One folder per line' });
  roots.value = s.projectRoots.join('\n');
  const wtSetup = text(s.worktreeSetup || '', 'e.g. npm install');
  const select = <T extends string>(value: T, opts: [T, string][]) => {
    const el = h('select.input', null, ...opts.map(([v, l]) => h('option', { value: v }, l)));
    el.value = value;
    return el;
  };
  const heads = select(s.paneHeaders || 'auto', [
    ['auto', 'When a tab has more than one pane'],
    ['always', 'Always'],
    ['off', 'Never'],
  ]);
  const accent = select(s.accent || 'purple', [
    ['purple', 'Purple'],
    ['blue', 'Blue'],
    ['pink', 'Pink'],
    ['teal', 'Teal'],
    ['orange', 'Orange'],
  ]);
  const dim = num(s.dimUnfocused ?? 70, 30, 100);
  const memMarks = h('input', { type: 'checkbox', checked: s.memoryMarkers !== false });
  const memAuto = h('input', { type: 'checkbox', checked: s.memoryAutoLink !== false });

  const splitArgs = (v: string) => v.match(/"[^"]*"|'[^']*'|\S+/g)?.map((a) => a.replace(/^(["'])(.*)\1$/, '$2')) || [];

  const save = async () => {
    const patch: Partial<Settings> = {
      handoffMode: mode.value as Settings['handoffMode'],
      claudeHandoffPercent: Number(claudePct.value) || s.claudeHandoffPercent,
      codexHandoffPercent: Number(codexPct.value) || s.codexHandoffPercent,
      claudeTokenBudget: Math.max(0, Number(budget.value) || 0),
      claudeCommand: claudeCmd.value.trim() || 'claude',
      codexCommand: codexCmd.value.trim() || 'codex',
      claudeArgs: splitArgs(claudeArgs.value),
      codexArgs: splitArgs(codexArgs.value),
      shell: shell.value.trim(),
      fontFamily: fontFamily.value.trim() || s.fontFamily,
      fontSize: Number(fontSize.value) || s.fontSize,
      restoreTabs: restore.checked,
      showLogo: logo.checked,
      agentInShell: inShell.checked,
      gpu: gpu.checked,
      quickTerminalKey: quickKey.value.trim(),
      notify: notify.value as Settings['notify'],
      projectRoots: roots.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean),
      worktreeSetup: wtSetup.value.trim(),
      paneHeaders: heads.value as Settings['paneHeaders'],
      accent: accent.value as Settings['accent'],
      dimUnfocused: Math.min(100, Math.max(30, Number(dim.value) || 70)),
      memoryMarkers: memMarks.checked,
      memoryAutoLink: memAuto.checked,
    };
    try {
      const next = await api().saveSettings(patch);
      ctx.applySettings(next);
      m.close();
      toast('Settings saved.', { tone: 'ok', ms: 2000 });
    } catch (e) {
      toast(`Couldn't save settings: ${(e as Error).message}`, { tone: 'error' });
    }
  };

  const form = h('form.settings', { onsubmit: (e: Event) => (e.preventDefault(), save()) },
    h('div.modal-head', null, h('h3', null, 'Settings'), h('button.link-btn', { type: 'button', onclick: () => api().openSettingsFile() }, 'Open settings.json')),
    h('div.settings-grid', null,
      h('div.group', null,
        h('h4', null, 'Handoff'),
        field('When an agent runs out of usage', mode, 'Ask shows a banner. Automatic opens the other agent with a handoff brief.'),
        h('div.two', null, field('Claude threshold %', claudePct), field('Codex threshold %', codexPct)),
        field('Claude token budget (5h window)', budget, '0 = learn it the first time Claude hits its limit.'),
      ),
      h('div.group', null,
        h('h4', null, 'Agents'),
        h('div.two', null, field('Claude command', claudeCmd), field('Codex command', codexCmd)),
        field('Claude extra args', claudeArgs),
        field('Codex extra args', codexArgs),
        field('Shell for plain tabs', shell, 'Empty = pwsh, then PowerShell, then cmd ($SHELL elsewhere).'),
        field('Desktop alerts', notify, 'When an agent needs your input or finishes its turn. Needs the hooks from baton setup.'),
      ),
      h('div.group', null,
        h('h4', null, 'Terminal'),
        field('Font family', fontFamily),
        field('Font size', fontSize),
        h('label.check', null, restore, h('span', null, 'Reopen tabs (and resume their sessions) on start')),
        h('label.check', null, logo, h('span', null, 'Show the ghost logo in new tabs')),
        h('label.check', null, inShell, h('span', null, 'Run agents inside your shell, so quitting one leaves you at the prompt')),
        h('label.check', null, gpu, h('span', null, 'Draw terminals on the GPU (WebGL), falls back if the GPU fails')),
        field('Show or hide Baton from anywhere', quickKey, 'A global hotkey, like Control+Alt+`. Empty = off.'),
      ),
      h('div.group', null,
        h('h4', null, 'Layout and look'),
        field('Pane title bars', heads, 'Shows what runs in each pane, with buttons to swap, zoom and close.'),
        h('div.two', null, field('Accent color', accent), field('Unfocused pane brightness %', dim)),
        h('label.check', null, memMarks, h('span', null, 'Mark panes that share the same project memory')),
        h('label.check', null, memAuto, h('span', null, 'Connect memory on its own when I start Claude Code or Codex in a project')),
      ),
      h('div.group', null,
        h('h4', null, 'Projects'),
        field('Project roots', roots, 'Sub-folders of these show up as projects.'),
        field('Isolated worktree setup command', wtSetup, 'Runs in each new worktree, for example npm install. Empty = none.'),
      ),
    ),
    h('div.row-end', null, h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'), h('button.btn.btn-primary', { type: 'submit' }, 'Save')),
  );
  const m = modal(form, { cls: 'modal-wide', onClose: () => ctx.focusTerminal() });
  (mode as HTMLElement).focus();
}

// ---------------------------------------------------------------- palette

interface Item {
  label: string;
  detail?: string;
  badge?: string;
  badgeCls?: string;
  keys?: string;
  group: 'Action' | 'Project' | 'Session';
  run: () => void;
}

let sessionsCache: { at: number; list: SessionInfo[] } | null = null;

export async function openPalette(ctx: Ctx, prefix: '' | '>') {
  const input = h('input.palette-input', { spellcheck: false, placeholder: prefix ? 'Type a command' : 'Go to a project, session or command (> for commands only)' });
  input.value = prefix;
  const listEl = h('div.palette-list');
  const box = h('div.palette', null, input, listEl);
  const m = modal(box, { cls: 'modal-palette', top: true, onClose: () => ctx.focusTerminal() });

  const actionItems: Item[] = ctx.actions().map((a) => ({ label: a.label, keys: a.keys, group: 'Action', run: a.run }));
  const projectItems = (): Item[] =>
    ctx.projects().map((p) => ({
      label: p.name,
      detail: shortPath(p.path),
      group: 'Project',
      badge: p.pinned ? 'PIN' : undefined,
      run: () => ctx.openProject(p.path),
    }));
  let sessions: SessionInfo[] = sessionsCache && Date.now() - sessionsCache.at < 15000 ? sessionsCache.list : [];
  const sessionItems = (): Item[] =>
    sessions.map((s) => ({
      label: s.title || '(untitled)',
      detail: `${baseName(s.cwd)} · ${fmtAgo(s.updatedAt)}${s.gitBranch ? ` · ${s.gitBranch}` : ''}`,
      badge: AGENT_BADGE[s.agent],
      badgeCls: `kind-${s.agent}`,
      group: 'Session',
      run: () => ctx.resumeSession(s),
    }));

  let shown: Item[] = [];
  let sel = 0;

  const render = () => {
    const raw = input.value;
    const cmdOnly = raw.startsWith('>');
    const q = (cmdOnly ? raw.slice(1) : raw).trim();
    const pool = cmdOnly ? actionItems : [...actionItems, ...projectItems(), ...sessionItems()];
    if (!q) {
      shown = cmdOnly ? pool : [...projectItems().slice(0, 6), ...sessionItems().slice(0, 8), ...actionItems];
    } else {
      const weight = { Action: 20, Project: 10, Session: 0 };
      shown = pool
        .map((it) => ({ it, sc: Math.max(fuzzyScore(q, it.label), fuzzyScore(q, `${it.label} ${it.detail || ''}`) - 30) }))
        .filter((x) => x.sc >= 0)
        .sort((a, b) => b.sc + weight[b.it.group] - (a.sc + weight[a.it.group]))
        .slice(0, 60)
        .map((x) => x.it);
    }
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    clear(listEl);
    if (!shown.length) listEl.append(h('div.palette-empty', null, 'No matches'));
    let lastGroup = '';
    shown.forEach((it, i) => {
      if (!q && it.group !== lastGroup) {
        listEl.append(h('div.palette-group', null, it.group === 'Action' ? 'Commands' : `${it.group === 'Project' ? 'Projects' : 'Recent sessions'}`));
        lastGroup = it.group;
      }
      const row = h(
        'div.palette-row',
        {
          class: i === sel ? 'sel' : '',
          onmousemove: () => {
            if (sel !== i) {
              sel = i;
              highlight();
            }
          },
          onclick: () => choose(i),
        },
        it.badge ? h('span.badge', { class: it.badgeCls || 'kind-neutral' }, it.badge) : h('span.badge.kind-neutral', null, it.group === 'Action' ? '>' : 'DIR'),
        h('span.palette-label', null, it.label),
        it.detail ? h('span.palette-detail', null, it.detail) : null,
        it.keys ? h('kbd', null, it.keys) : null,
      );
      row.dataset.i = String(i);
      listEl.append(row);
    });
  };
  const highlight = () => {
    listEl.querySelectorAll('.palette-row').forEach((r) => r.classList.toggle('sel', Number((r as HTMLElement).dataset.i) === sel));
    (listEl.querySelector('.palette-row.sel') as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
  };
  const choose = (i: number) => {
    const it = shown[i];
    if (!it) return;
    m.close();
    setTimeout(() => it.run(), 0);
  };
  input.addEventListener('input', () => {
    sel = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      sel = Math.min(shown.length - 1, sel + 1);
      highlight();
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      sel = Math.max(0, sel - 1);
      highlight();
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      sel = Math.min(shown.length - 1, sel + 8);
      highlight();
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      sel = Math.max(0, sel - 8);
      highlight();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(sel);
    }
  });
  render();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  if (!sessions.length) {
    try {
      sessions = await api().listSessions({ limit: 300 });
      sessionsCache = { at: Date.now(), list: sessions };
      if (document.contains(input)) render();
    } catch {
      /* palette still works without sessions */
    }
  }
}

