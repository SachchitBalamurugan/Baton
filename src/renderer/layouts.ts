// Layout chooser, the slot picker on each pane's title bar, and colors for the shared memory marker.
import type { AgentKind, SessionInfo, Settings, TabKind } from '../preload/api';
import { LAYOUT_PRESETS, PRESET_NAMES, PRESET_SLOTS, layout, presetTree, type LayoutPreset } from '../core/splits';
import { icon } from './icons';
import { modal } from './ui';
import { AGENT_NAME, baseName, fmtAgo, h } from './util';

export const ACCENTS: Record<Settings['accent'], string> = {
  purple: '#b77fe8',
  blue: '#7fa7ff',
  pink: '#f07fc6',
  teal: '#5fd4c4',
  orange: '#ff9a5a',
};

/** Apply the look settings: accent color and how much unfocused panes dim. */
export function applyLook(s: Settings) {
  const root = document.documentElement.style;
  root.setProperty('--accent', ACCENTS[s.accent] || ACCENTS.purple);
  const dim = Number.isFinite(s.dimUnfocused) ? Math.min(100, Math.max(30, s.dimUnfocused)) : 70;
  root.setProperty('--dim-unfocused', String(dim / 100));
  document.body.classList.toggle('no-mem-markers', s.memoryMarkers === false);
}

// ---------------------------------------------------------------- memory marker colors

const MEM_COLORS = ['#5fd4c4', '#f0b35f', '#f07fc6', '#7fa7ff', '#9be07a', '#c79bff'];

/** A stable color for a project folder, so every pane in that project gets the same one. */
export function memoryColor(project: string): string {
  let x = 0;
  for (const ch of project.toLowerCase()) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return MEM_COLORS[x % MEM_COLORS.length];
}

// ---------------------------------------------------------------- layout chooser

/** A small drawing of a preset: one box per slot, placed like the real panes. */
export function presetDiagram(p: LayoutPreset, highlight = -1): HTMLElement {
  const box = h('span.lay-diagram');
  const slots = Array.from({ length: PRESET_SLOTS[p] }, (_, i) => ({ id: String(i), pane: i }));
  for (const r of layout(presetTree(p, slots))) {
    const cell = h('span.lay-cell', { class: r.pane === highlight ? 'on' : '' });
    cell.style.left = `${r.rect.x * 100}%`;
    cell.style.top = `${r.rect.y * 100}%`;
    cell.style.width = `${r.rect.w * 100}%`;
    cell.style.height = `${r.rect.h * 100}%`;
    box.append(cell);
  }
  return box;
}

export function openLayoutPicker(opts: { current: LayoutPreset | null; panes: number; onPick: (p: LayoutPreset) => void; onClose?: () => void }) {
  let m: { close(): void } | null = null;
  const pick = (p: LayoutPreset) => {
    m?.close();
    opts.onPick(p);
  };
  const items = LAYOUT_PRESETS.map((p, i) => {
    const n = PRESET_SLOTS[p];
    const note =
      n > opts.panes ? `adds ${n - opts.panes} pane${n - opts.panes === 1 ? '' : 's'}` : n < opts.panes ? `moves ${opts.panes - n} to own tab${opts.panes - n === 1 ? '' : 's'}` : 'rearranges these';
    return h(
      'button.lay-item',
      { class: p === opts.current ? 'current' : '', title: `${PRESET_NAMES[p]} (${i + 1})`, onclick: () => pick(p) },
      presetDiagram(p),
      h('span.lay-name', null, PRESET_NAMES[p]),
      h('span.lay-note', null, p === opts.current ? 'current' : note),
      h('kbd', null, String(i + 1)),
    );
  });
  const box = h(
    'div.lay-picker',
    null,
    h('div.modal-head', null, h('h3', null, 'Layout'), h('span.lay-hint', null, 'Up to 4 terminals in one tab')),
    h('div.lay-grid', null, ...items),
    h(
      'p.lay-help',
      null,
      'New slots take your other open tabs first, then a new shell. Use ',
      h('b', null, '⇄'),
      " on a pane's title bar to put any Claude, Codex or shell session in it, or drag a title bar onto another pane to move it.",
    ),
  );
  const onKey = (e: KeyboardEvent) => {
    const i = Number(e.key) - 1;
    if (i >= 0 && i < LAYOUT_PRESETS.length) {
      e.preventDefault();
      pick(LAYOUT_PRESETS[i]);
    }
  };
  document.addEventListener('keydown', onKey, true);
  m = modal(box, {
    cls: 'modal-layout',
    top: true,
    onClose: () => {
      document.removeEventListener('keydown', onKey, true);
      opts.onClose?.();
    },
  });
  (items[Math.max(0, LAYOUT_PRESETS.indexOf(opts.current as LayoutPreset))] as HTMLElement).focus();
}

// ---------------------------------------------------------------- slot picker

export interface SlotTab {
  key: number;
  kind: TabKind;
  label: string;
  detail: string;
}

export function openSlotPicker(opts: {
  slotLabel: string;
  project: string;
  tabs: SlotTab[];
  sessions: Promise<SessionInfo[]>;
  onTab: (key: number) => void;
  onNew: (kind: TabKind) => void;
  onSession: (s: SessionInfo) => void;
  onClose?: () => void;
}) {
  let m: { close(): void } | null = null;
  const run = (fn: () => void) => () => {
    m?.close();
    fn();
  };
  const kindIcon = (k: TabKind) => (k === 'shell' ? h('span.slot-shell', null, '>_') : icon(k as AgentKind, 14, 'agent-icon'));
  const row = (k: TabKind, label: string, detail: string, onclick: () => void) =>
    h('button.slot-row', { onclick }, kindIcon(k), h('span.slot-label', null, label), h('span.slot-detail', null, detail));
  const sessionsEl = h('div.slot-list', null, h('div.slot-empty', null, 'Loading recent sessions…'));
  const box = h(
    'div.slot-picker',
    null,
    h('div.modal-head', null, h('h3', null, `Put in ${opts.slotLabel}`), h('span.lay-hint', null, baseName(opts.project))),
    h('div.slot-sec', null, 'New'),
    h(
      'div.slot-new',
      null,
      h('button.chip.kind-claude', { onclick: run(() => opts.onNew('claude')) }, 'Claude Code'),
      h('button.chip.kind-codex', { onclick: run(() => opts.onNew('codex')) }, 'Codex'),
      h('button.chip', { onclick: run(() => opts.onNew('shell')) }, 'Shell'),
    ),
    opts.tabs.length ? h('div.slot-sec', null, 'Open tabs') : null,
    opts.tabs.length ? h('div.slot-list', null, ...opts.tabs.map((t) => row(t.kind, t.label, t.detail, run(() => opts.onTab(t.key))))) : null,
    h('div.slot-sec', null, 'Resume a session'),
    sessionsEl,
    h('p.lay-help', null, 'What was in this slot moves to its own tab. Nothing is closed.'),
  );
  m = modal(box, { cls: 'modal-slot', top: true, onClose: opts.onClose });
  opts.sessions.then(
    (list) => {
      sessionsEl.replaceChildren(
        ...(list.length
          ? list.slice(0, 12).map((s) => row(s.agent, s.title || '(untitled)', `${AGENT_NAME[s.agent]} · ${baseName(s.cwd)} · ${fmtAgo(s.updatedAt)}`, run(() => opts.onSession(s))))
          : [h('div.slot-empty', null, 'No past sessions in this project yet.')]),
      );
    },
    () => sessionsEl.replaceChildren(h('div.slot-empty', null, "Couldn't read past sessions.")),
  );
}
