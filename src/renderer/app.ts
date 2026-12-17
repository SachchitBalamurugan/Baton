import type {
  MemoryStatus,
  AgentKind,
  InboxMessage,
  InitialState,
  LimitMatch,
  LiveTabAgent,
  Project,
  SavedPane,
  SavedTab,
  SessionInfo,
  Settings,
  TabAgentState,
  TabKind,
  UsagePayload,
} from '../preload/api';
import { openPalette, openSettings, renderMemory, toggleMemory, memoryOpen, type Action, type Ctx } from './panels';
import { TermView } from './term';
import { anyModalOpen, confirmDialog, promptDialog, toast } from './ui';
import { AGENT_NAME, AGENT_SHORT, api, baseName, clear, fmtAgo, h, sameDir, setHome, shortPath, truncate } from './util';
import { introFits, logoText, playIntro, type IntroHandle } from './logo';
import { ghostAnimation } from './ghost-anim';
import { icon } from './icons';
import { openSetup, type SetupHost } from './setup';
import {
  dividers as splitDividers,
  equalize,
  fromSaved,
  layout as splitLayout,
  leaf,
  leaves,
  mapPanes,
  nearest,
  remove as removeLeaf,
  replace as replaceLeaf,
  resize as resizeSplit,
  setRatio,
  sibling,
  split as splitTree,
  toSaved,
  move as moveLeaf,
  presetOf,
  presetTree,
  screenOrder,
  swap as swapLeaves,
  LAYOUT_PRESETS,
  PRESET_NAMES,
  PRESET_SLOTS,
  type LayoutPreset,
  type Dir,
  type Direction,
  type Divider,
  type LeafRect,
  type Node as SplitNode,
} from '../core/splits';
import {
  SIDEBAR_VIEWS,
  UsageView,
  agentHead,
  agentIcon,
  fmtPercent,
  renderAgentList,
  sessionRow as viewSessionRow,
  type SidebarView,
  type ViewHost,
} from './sidebar-views';
import { AgentsView, onSubagentsChanged, runningSubagents } from './subagents-view';
import { applyLook, memoryColor, openLayoutPicker, openSlotPicker, presetDiagram } from './layouts';

const LOGO_SUBTITLE: Record<TabKind, string> = {
  claude: 'Claude Code, with shared memory and handoff to Codex',
  codex: 'Codex, with shared memory and handoff to Claude Code',
  shell: 'Claude Code and Codex, one terminal',
};

// ---------------------------------------------------------------- state

/**
 * One terminal pane: a TermView and its PTY. (Called Tab for history: before split panes, every
 * pane was a tab.) The tab in the tab bar is a Group, which holds a split tree of these.
 */
interface Tab {
  key: number;
  /** The tab this pane is in, and this pane's leaf id in its split tree. */
  group: Group;
  leafId: string;
  id: number;
  kind: TabKind;
  cwd: string;
  sessionId?: string;
  title: string;
  fixedTitle?: string;
  view: TermView;
  exited: boolean;
  exitCode?: number;
  lastOutput: number;
  lastInput: number;
  limit: LimitMatch | null;
  autoHandedOff: boolean;
  usageBannerShown: boolean;
  status: Status;
  el: HTMLDivElement | null;
  /** Claude flags kept for resume. */
  args?: string[];
  /** What Baton's Claude hook says is running in this tab (if the hook is installed). */
  live?: LiveTabAgent;
  /** Needs input / done, from the Claude hook or Codex's OSC 9 notice. Cleared when you type. */
  agentState?: TabAgentState;
  /** The twirling ghost is playing; output waits in introBuf until it settles. */
  intro?: IntroHandle | null;
  /** OSC 9;4 progress, if the program in the tab reports one. */
  progress?: { state: number; percent: number } | null;
  introBuf?: string[];
  /** Title bar shown when the tab is split (or always, per settings). */
  head?: PaneHead;
}
type Status = 'starting' | 'working' | 'idle' | 'blocked' | 'done' | 'limit' | 'exited';

/** One tab in the tab bar: a split tree of panes, Ghostty style. */
interface Group {
  key: number;
  tree: SplitNode<Tab>;
  /** The pane with keyboard focus. The tab's label and status come from it. */
  focus: Tab;
  /** A pane blown up to fill the whole tab (Ctrl+Shift+Enter), or null. */
  zoomed: Tab | null;
  dividerEls: HTMLElement[];
}

const S = {
  init: null as unknown as InitialState,
  settings: null as unknown as Settings,
  /** Every pane in every tab. */
  tabs: [] as Tab[],
  /** The tabs in the tab bar, in order. */
  groups: [] as Group[],
  /** The focused pane of the tab on screen. */
  active: null as Tab | null,
  projects: [] as Project[],
  selected: null as string | null,
  expanded: new Set<string>(),
  sessionsByProject: new Map<string, SessionInfo[]>(),
  search: '',
  searchSessions: [] as SessionInfo[],
  usage: null as UsagePayload | null,
  /** Shared memory: is each agent wired to Baton's memory server, and which projects are linked. */
  mem: null as MemoryStatus | null,
  sidebarHidden: localStorage.getItem('sidebarHidden') === '1',
  sidebarWidth: Number(localStorage.getItem('sidebarWidth')) || 340,
};
let nextKey = 1;
let nextLeaf = 1;
const newLeafId = () => `p${nextLeaf++}`;
const byId = new Map<number, Tab>();
// Output or exits that arrive before spawn() resolves (e.g. "couldn't find claude").
const early = new Map<number, { data: string[]; exit?: number }>();

const $ = (id: string) => document.getElementById(id)!;
const el = {
  sidebar: $('sidebar'),
  resizer: $('sb-resizer'),
  tabbar: $('tabbar'),
  panes: $('panes'),
  welcome: $('welcome'),
  memory: $('memory'),
  status: $('statusbar'),
};

// ---------------------------------------------------------------- helpers

function currentProject(): string {
  return S.active?.cwd || S.selected || S.init.home;
}

function projectName(p: string): string {
  return S.projects.find((x) => sameDir(x.path, p))?.name || baseName(p);
}

function tabLabel(t: Tab): string {
  if (t.fixedTitle) return truncate(t.fixedTitle, 34);
  const kind: TabKind = t.kind === 'shell' && t.live?.running ? 'claude' : t.kind;
  return `${projectName(t.live?.running && t.live.cwd ? t.live.cwd : t.cwd)} · ${AGENT_SHORT[kind]}`;
}

function resumeCommand(kind: AgentKind, id: string): string {
  return kind === 'claude' ? `${S.settings.claudeCommand || 'claude'} --resume ${id}` : `${S.settings.codexCommand || 'codex'} resume ${id}`;
}

/** What to reopen for a pane: the Claude session running in it if there is one, else the pane as it started. */
function savedTab(t: Tab): SavedPane {
  const live = t.live;
  if (live?.running && live.sessionId) {
    return { kind: 'claude', cwd: live.cwd || t.cwd, sessionId: live.sessionId, title: t.fixedTitle, args: live.args };
  }
  // The hook saw Claude quit: what's left in the tab is the shell.
  if (live && !live.running && t.kind === 'claude') return { kind: 'shell', cwd: live.cwd || t.cwd, title: t.fixedTitle };
  return { kind: t.kind, cwd: t.cwd, sessionId: t.sessionId, title: t.fixedTitle, args: t.kind === 'claude' ? t.args : undefined };
}

/** Panes of a tab in reading order. */
function groupPanes(g: Group): Tab[] {
  return leaves(g.tree).map((l) => l.pane);
}

/** Every pane, tab by tab, in reading order. */
function orderedPanes(): Tab[] {
  return S.groups.flatMap(groupPanes);
}

/** A tab with one pane saves as before; a split tab also saves its tree and which pane had focus. */
function savedGroup(g: Group): SavedTab {
  const panes = groupPanes(g);
  const top: SavedTab = savedTab(g.focus);
  if (panes.length < 2) return top;
  return { ...top, split: toSaved(g.tree, savedTab), focus: Math.max(0, panes.indexOf(g.focus)) };
}

function persistTabs() {
  api().saveTabs(S.groups.map(savedGroup));
}

// ---------------------------------------------------------------- tabs

interface OpenOpts {
  kind: TabKind;
  cwd: string;
  resumeId?: string;
  prompt?: string;
  title?: string;
  activate?: boolean;
  args?: string[];
  /** Open as a new pane beside this one, in its tab, instead of as a new tab. */
  beside?: { pane: Tab; dir: Dir; side?: 'before' | 'after' };
}

/** Make a pane (view and bookkeeping) without placing it or starting its process. */
function createPane(o: OpenOpts, leafId = newLeafId()): Tab {
  const view = new TermView(el.panes, { family: S.settings.fontFamily, size: S.settings.fontSize, gpu: S.settings.gpu !== false }, {
    onInput: (d) => onInput(tab, d),
    onResize: (c, r) => {
      if (tab.id && !tab.exited) api().resize(tab.id, c, r);
    },
    isAppKey: (e) => !!binding(e),
    onCopied: (n) => toast(`Copied ${n} character${n === 1 ? '' : 's'}`, { ms: 1400 }),
    onProgress: (state, percent) => setProgress(tab, state, percent),
  });
  const tab: Tab = {
    key: nextKey++,
    group: null as unknown as Group,
    leafId,
    id: 0,
    kind: o.kind,
    cwd: o.cwd,
    sessionId: o.resumeId,
    title: '',
    fixedTitle: o.title,
    view,
    exited: false,
    lastOutput: 0,
    lastInput: 0,
    limit: null,
    autoHandedOff: false,
    usageBannerShown: false,
    status: 'starting',
    el: null,
    args: o.args,
  };
  tab.title = tabLabel(tab);
  // Clicking a pane focuses it.
  view.pane.addEventListener('mousedown', () => S.active !== tab && S.tabs.includes(tab) && activate(tab), true);
  S.tabs.push(tab);
  return tab;
}

function newGroup(tree: SplitNode<Tab>, focus: Tab): Group {
  const g: Group = { key: nextKey++, tree, focus, zoomed: null, dividerEls: [] };
  for (const p of groupPanes(g)) p.group = g;
  S.groups.push(g);
  return g;
}

/** Lay out a tab that is not on screen, so its panes know their size, then hide it again. */
function sizeHidden(g: Group) {
  layoutGroup(g);
  hideGroup(g);
}

/** Print the logo and start the process in a pane that is already laid out. */
async function startPane(tab: Tab, o: OpenOpts, animateIntro: boolean) {
  const view = tab.view;
  if (S.settings.showLogo !== false) {
    if (introFits(view.cols, view.rows)) {
      // Twirl once in the pane you are looking at, then settle into the header. Background panes
      // and reduced motion get the last frame straight away.
      const animate = animateIntro && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      tab.introBuf = [];
      tab.intro = playIntro((s) => view.write(s), view.cols, LOGO_SUBTITLE[o.kind], animate, () => {
        tab.intro = null;
        const held = tab.introBuf || [];
        tab.introBuf = [];
        for (const d of held) writeOutput(tab, d);
      });
    } else view.write(logoText(view.cols, LOGO_SUBTITLE[o.kind]));
  }
  try {
    const r = await api().spawn({ kind: o.kind, cwd: o.cwd, resumeId: o.resumeId, prompt: o.prompt, args: o.args, project: o.kind === 'shell' ? undefined : projectFor(o.cwd), cols: view.cols, rows: view.rows });
    if (o.kind !== 'shell') setTimeout(refreshMem, 400);
    tab.id = r.tabId;
    tab.sessionId = r.sessionId || tab.sessionId;
    byId.set(r.tabId, tab);
    if (S.active === tab) api().setActiveTab(tab.id);
    const pending = early.get(r.tabId);
    if (pending) {
      early.delete(r.tabId);
      for (const d of pending.data) onData(r.tabId, d);
      if (pending.exit != null) onExit(r.tabId, pending.exit);
    }
  } catch (e) {
    tab.exited = true;
    tab.exitCode = -1;
    view.write(`\x1b[31m${errMsg(e)}\x1b[0m\r\n`);
  }
  updateStatuses();
  renderTabs();
  renderStatus();
  persistTabs();
  if (S.tabs.length === 1) renderWelcome();
  deliverInbox();
}

async function openTab(o: OpenOpts): Promise<Tab | null> {
  if (o.resumeId) {
    const open = S.tabs.find((t) => t.sessionId === o.resumeId);
    if (open) {
      activate(open);
      return open;
    }
  }
  const tab = createPane(o);
  const from = o.beside && S.tabs.includes(o.beside.pane) ? o.beside : null;
  const activateIt = o.activate !== false || !S.active;
  let g: Group;
  if (from) {
    g = from.pane.group;
    g.tree = splitTree(g.tree, from.pane.leafId, from.dir, leaf(tab.leafId, tab), from.side);
    g.zoomed = null;
    tab.group = g;
  } else g = newGroup(leaf(tab.leafId, tab), tab);
  if (activateIt) activate(tab);
  else if (S.active?.group === g) layoutGroup(g);
  else sizeHidden(g);
  renderTabs();
  await startPane(tab, o, activateIt);
  return tab;
}

/** Reopen a tab saved with split panes, each pane resuming its own session. */
async function openSavedSplit(r: SavedTab, activateIt: boolean) {
  const opts = (p: SavedPane): OpenOpts => ({
    kind: p.kind,
    cwd: p.cwd,
    resumeId: p.kind === 'shell' ? undefined : p.sessionId,
    title: p.title,
    args: p.args,
  });
  const saved = fromSaved<SavedPane, SavedPane>(r.split, (p) => (p && typeof p === 'object' ? (p as SavedPane) : null), newLeafId);
  if (!saved || saved.kind === 'leaf') return openTab({ ...opts(saved ? saved.pane : r), activate: activateIt });
  const tree = mapPanes(saved, (p, id) => createPane(opts(p), id));
  const panes = leaves(tree).map((l) => l.pane);
  const g = newGroup(tree, panes[Math.min(panes.length - 1, Math.max(0, r.focus || 0))]);
  if (activateIt || !S.active) activate(g.focus);
  else sizeHidden(g);
  renderTabs();
  const all = leaves(saved).map((l) => opts(l.pane));
  for (let i = 0; i < panes.length; i++) await startPane(panes[i], all[i], false);
}

function errMsg(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---------------------------------------------------------------- split panes

const pct = (n: number) => `${+(n * 100).toFixed(4)}%`;

/** The panes of a tab that are on screen, with their rectangles (0..1 of the tab). */
function visiblePanes(g: Group): LeafRect<Tab>[] {
  if (g.zoomed && S.tabs.includes(g.zoomed)) return [{ id: g.zoomed.leafId, pane: g.zoomed, rect: { x: 0, y: 0, w: 1, h: 1 } }];
  return splitLayout(g.tree);
}

/** Place and show a tab's panes and dividers. Panes fit themselves when their size changes. */
function layoutGroup(g: Group) {
  const shown = visiblePanes(g);
  const on = new Set(shown.map((l) => l.pane));
  // Hide first, so panes going off screen can give their GPU slot to ones coming on.
  for (const p of groupPanes(g)) if (!on.has(p)) p.view.hide();
  const multi = shown.length > 1;
  for (const { pane, rect } of shown) {
    const box = pane.view.pane;
    const w = pct(rect.w);
    const ht = pct(rect.h);
    // The twirling ghost draws frames for one size: settle it before the pane changes size.
    if (pane.intro && box.style.width && (box.style.width !== w || box.style.height !== ht)) pane.intro.finish();
    box.style.left = pct(rect.x);
    box.style.top = pct(rect.y);
    box.style.width = w;
    box.style.height = ht;
    box.classList.toggle('edge-l', rect.x > 1e-6);
    box.classList.toggle('edge-t', rect.y > 1e-6);
    box.classList.toggle('unfocused', multi && pane !== g.focus);
    if (pane.view.visible) pane.view.retryGpu();
    else pane.view.show();
  }
  renderDividers(g, g.zoomed ? [] : splitDividers(g.tree));
  updateHeads(g);
}

function hideGroup(g: Group) {
  for (const p of groupPanes(g)) p.view.hide();
  for (const d of g.dividerEls) d.remove();
  g.dividerEls = [];
}

function renderDividers(g: Group, list: Divider[]) {
  for (const d of g.dividerEls) d.remove();
  g.dividerEls = list.map((d) => {
    const node = h('div.split-divider', { class: d.dir === 'h' ? 'dv-h' : 'dv-v', title: 'Drag to resize. Double-click to make panes equal.' });
    if (d.dir === 'h') {
      node.style.left = `calc(${pct(d.at)} - 3px)`;
      node.style.top = pct(d.area.y);
      node.style.height = pct(d.area.h);
    } else {
      node.style.top = `calc(${pct(d.at)} - 3px)`;
      node.style.left = pct(d.area.x);
      node.style.width = pct(d.area.w);
    }
    node.addEventListener('mousedown', (e) => dragDivider(e, g, d));
    node.addEventListener('dblclick', () => equalizePanes(g));
    el.panes.append(node);
    return node;
  });
}

function dragDivider(e: MouseEvent, g: Group, d: Divider) {
  if (e.button !== 0) return;
  e.preventDefault();
  const box = el.panes.getBoundingClientRect();
  const move = (ev: MouseEvent) => {
    const r =
      d.dir === 'h'
        ? ((ev.clientX - box.left) / box.width - d.area.x) / d.area.w
        : ((ev.clientY - box.top) / box.height - d.area.y) / d.area.h;
    g.tree = setRatio(g.tree, d.path, r);
    layoutGroup(g);
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.classList.remove('resizing', 'resizing-v');
    persistTabs();
    S.active?.view.focus();
  };
  document.body.classList.add('resizing');
  if (d.dir === 'v') document.body.classList.add('resizing-v');
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

/** Split the focused pane, starting a new pane of `kind` in the same folder. */
function splitPane(dir: Dir, kind: TabKind = 'shell') {
  const t = S.active;
  if (!t) return newTab(kind);
  return openTab({ kind, cwd: tabDir(t), beside: { pane: t, dir } });
}

/** From Claude, open Codex to the right in the same folder, and the reverse. From a shell, open Claude. */
function openOtherAgentBeside() {
  const t = S.active;
  if (!t) return newTab('claude');
  const running: TabKind = t.live ? (t.live.running ? 'claude' : t.kind === 'codex' ? 'codex' : 'shell') : t.kind;
  const to: AgentKind = running === 'claude' ? 'codex' : 'claude';
  return openTab({ kind: to, cwd: tabDir(t), beside: { pane: t, dir: 'h' } });
}

function focusDir(d: Direction) {
  const t = S.active;
  if (!t) return;
  const id = nearest(t.group.tree, t.leafId, d);
  const next = id ? groupPanes(t.group).find((p) => p.leafId === id) : undefined;
  if (next) activate(next);
}

function toggleZoom() {
  const t = S.active;
  if (!t) return;
  const g = t.group;
  if (groupPanes(g).length < 2) {
    g.zoomed = null;
    return toast('Zoom works once the tab has more than one pane.', { ms: 2000 });
  }
  g.zoomed = g.zoomed === t ? null : t;
  layoutGroup(g);
  renderTabs();
  t.view.focus();
}

function equalizePanes(g: Group | undefined = S.active?.group) {
  if (!g) return;
  g.tree = equalize(g.tree);
  if (S.active?.group === g) layoutGroup(g);
  persistTabs();
}

function resizePane(dir: Dir, delta: number) {
  const t = S.active;
  if (!t || t.group.zoomed) return;
  const g = t.group;
  g.tree = resizeSplit(g.tree, t.leafId, dir, delta);
  layoutGroup(g);
  persistTabs();
}

// ---------------------------------------------------------------- focus and closing

function activate(tab: Tab | null) {
  const g = tab?.group || null;
  const prev = S.active?.group;
  if (prev && prev !== g) hideGroup(prev);
  S.active = tab;
  api().setActiveTab(tab?.id || 0);
  if (tab && g) {
    g.focus = tab;
    // Moving to another pane leaves zoom, as in Ghostty.
    if (g.zoomed && g.zoomed !== tab) g.zoomed = null;
    layoutGroup(g);
    requestAnimationFrame(() => tab.view.focus());
  }
  el.welcome.classList.toggle('hidden', S.tabs.length > 0);
  renderTabs();
  renderStatus();
  syncTaskbarProgress();
  if (memoryOpen()) renderMemory(ctx);
  maybeUsageBanner();
}

/** Stop a pane's process and drop its view. Does not touch its tab's tree. */
function disposePane(tab: Tab) {
  const idx = S.tabs.indexOf(tab);
  if (idx >= 0) S.tabs.splice(idx, 1);
  if (tab.progress) {
    tab.progress = null;
    syncTaskbarProgress();
  }
  if (tab.id) {
    byId.delete(tab.id);
    api().kill(tab.id);
  }
  tab.view.dispose();
}

/** Close one pane. The last pane in a tab closes the tab. */
async function closeTab(tab: Tab | null, force = false) {
  if (!tab || !S.tabs.includes(tab)) return;
  const g = tab.group;
  const many = groupPanes(g).length > 1;
  if (!force && tab.kind !== 'shell' && !tab.exited) {
    const what = many ? 'pane' : 'tab';
    const ok = await confirmDialog(
      `Close ${AGENT_NAME[tab.kind]} ${what}?`,
      `${AGENT_NAME[tab.kind]} is still running in ${shortPath(tab.cwd)}. Closing the ${what} stops it. You can resume the session later from the sidebar.`,
      `Close ${what}`,
      true,
    );
    if (!ok || !S.tabs.includes(tab)) return;
  }
  // Focus moves to the pane that grows into the space, the closest one if several do.
  let heir: Tab | undefined;
  const sib = sibling(g.tree, tab.leafId);
  if (sib) {
    const near = new Set((['left', 'up', 'right', 'down'] as const).map((d) => nearest(g.tree, tab.leafId, d)));
    const heirs = leaves(sib);
    heir = (heirs.find((l) => near.has(l.id)) || heirs[0]).pane;
  }
  disposePane(tab);
  const tree = removeLeaf(g.tree, tab.leafId);
  if (tree) {
    g.tree = tree;
    if (g.zoomed === tab) g.zoomed = null;
    if (g.focus === tab && heir) g.focus = heir;
    if (S.active === tab) activate(g.focus);
    else if (S.active?.group === g) layoutGroup(g);
  } else {
    const gi = S.groups.indexOf(g);
    if (gi >= 0) S.groups.splice(gi, 1);
    hideGroup(g);
    if (S.active === tab) {
      S.active = null;
      const next = S.groups[Math.min(gi, S.groups.length - 1)];
      activate(next ? next.focus : null);
    }
  }
  if (!S.tabs.length) renderWelcome();
  renderTabs();
  renderStatus();
  persistTabs();
  deliverInbox();
}

/** Close a tab and every pane in it, asking once if an agent is still running in any of them. */
async function closeGroup(g: Group | undefined) {
  if (!g) return;
  const panes = groupPanes(g);
  if (panes.length === 1) return closeTab(panes[0]);
  const running = panes.filter((p) => p.kind !== 'shell' && !p.exited);
  if (running.length) {
    const names = [...new Set(running.map((p) => AGENT_NAME[p.kind]))].join(' and ');
    const ok = await confirmDialog(
      `Close this tab and its ${panes.length} panes?`,
      `${names} ${running.length === 1 ? 'is' : 'are'} still running here. Closing the tab stops ${running.length === 1 ? 'it' : 'them'}. You can resume sessions later from the sidebar.`,
      'Close tab',
      true,
    );
    if (!ok) return;
  }
  for (const p of panes) await closeTab(p, true);
}

// ---------------------------------------------------------------- pane title bars, slots and layouts

interface PaneHead {
  el: HTMLDivElement;
  icon: HTMLElement;
  title: HTMLElement;
  sid: HTMLElement;
  mem: HTMLButtonElement;
  subs: HTMLButtonElement;
  zoom: HTMLButtonElement;
}

/** The pane being dragged by its title bar or by its tab in the tab bar. */
let dragPane: Tab | null = null;

const kindName = (k: TabKind) => (k === 'shell' ? 'Shell' : AGENT_NAME[k]);

/** The project whose Baton memory an agent in this pane reads: the deepest known project around it. */
function memoryProject(t: Tab): string {
  return projectFor(tabDir(t));
}
function projectFor(cwd: string): string {
  let best = '';
  for (const p of S.projects) if (insideDir(cwd, p.path) && p.path.length > best.length) best = p.path;
  return best || cwd;
}

// ---------------------------------------------------------------- shared memory status

/** The project the memory controls act on: the focused pane's project, else the selected one. Never the home folder. */
function memCurrent(): string {
  const p = S.active ? memoryProject(S.active) : S.selected || '';
  return p && !sameDir(p, S.init.home) ? p : '';
}
function memLinked(project: string): boolean {
  const l = S.mem?.linked;
  if (!l || !project) return false;
  if (project in l) return l[project];
  for (const k of Object.keys(l)) if (sameDir(k, project)) return l[k];
  return false;
}
/** An agent in this project reads and saves the shared memory: the project is linked and the agent has Baton's memory server. */
function memConnected(kind: TabKind, project: string): boolean {
  if (kind === 'shell' || !S.mem) return false;
  return memLinked(project) && S.mem.agents[kind].connected;
}
/** Everything set for this project: linked, and every installed agent has the memory server. */
function memReady(project: string): boolean {
  if (!S.mem || !memLinked(project)) return false;
  return (['claude', 'codex'] as const).every((k) => !S.mem!.agents[k].installed || S.mem!.agents[k].connected);
}
let memBusy = false;
async function refreshMem() {
  if (memBusy) return;
  memBusy = true;
  try {
    const want = new Set<string>();
    for (const t of S.tabs) if (t.kind !== 'shell' || t.live?.running) want.add(memoryProject(t));
    want.add(currentProject());
    for (const p of S.projects.slice(0, 200)) want.add(p.path);
    const next = await api().memoryStatus([...want].filter(Boolean));
    const changed = JSON.stringify(next) !== JSON.stringify(S.mem);
    S.mem = next;
    if (changed) {
      if (S.active) updateHeads(S.active.group);
      renderStatus();
      renderSidebar();
      if (memoryOpen()) renderMemory(ctx);
    }
  } catch {
    /* keep the last known status */
  } finally {
    memBusy = false;
  }
}
/** One click: give both agents Baton's memory server and link this project. */
async function connectMemory(project: string) {
  try {
    const r = await api().memoryConnect(project || undefined);
    S.mem = { ...r.status, linked: { ...(S.mem?.linked || {}), ...r.status.linked } };
    if (S.active) updateHeads(S.active.group);
    renderStatus();
    renderSidebar();
    if (memoryOpen()) renderMemory(ctx);
    const running = S.tabs.some((t) => t.kind !== 'shell' && t.id && sameDir(memoryProject(t), project));
    if (r.notes.length) toast(`Linked ${baseName(project)}, but: ${r.notes.join('; ')}`, { tone: 'warn', ms: 8000 });
    else toast(`Claude Code and Codex now share memory in ${baseName(project)}.${running ? ' Agents already open pick it up when you restart them.' : ''}`, { tone: 'ok', ms: 5000 });
    refreshMem();
  } catch (e) {
    toast(`Couldn't connect memory: ${(e as Error).message}`, { tone: 'error' });
  }
}

function hasAgent(t: Tab): boolean {
  return t.kind !== 'shell' || !!t.live?.running;
}

function paneHead(t: Tab): PaneHead {
  const btn = (label: string, tip: string, fn: () => void) =>
    h('button.ph-btn', {
      title: tip,
      draggable: false,
      onclick: (e: Event) => {
        e.stopPropagation();
        fn();
      },
    }, label);
  const head: PaneHead = {
    el: h('div.pane-head'),
    icon: h('span.ph-icon'),
    title: h('span.ph-title'),
    sid: h('span.ph-sid'),
    mem: h('button.ph-mem', {
      draggable: false,
      onclick: (e: Event) => {
        e.stopPropagation();
        const proj = memoryProject(t);
        if (memConnected(t.live?.running ? 'claude' : t.kind, proj)) toggleMemory(ctx, true);
        else connectMemory(proj);
      },
    }),
    subs: h('button.ph-subs', { title: 'Show sub-agents', onclick: (e: Event) => (e.stopPropagation(), setView('agents')) }),
    zoom: btn('⤢', 'Zoom this pane (Ctrl+Shift+Enter)', () => {
      if (S.active !== t) activate(t);
      toggleZoom();
    }),
  };
  head.el.draggable = true;
  head.el.title = 'Drag onto another pane to swap, or onto its edge to place it beside';
  head.el.append(
    head.icon,
    head.title,
    head.sid,
    head.mem,
    head.subs,
    h('span.ph-gap'),
    btn('⇄', 'Put another session in this pane', () => pickForSlot(t)),
    head.zoom,
    btn('×', 'Close pane (Ctrl+Shift+W)', () => closeTab(t)),
  );
  head.el.addEventListener('dblclick', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    if (S.active !== t) activate(t);
    toggleZoom();
  });
  head.el.addEventListener('dragstart', (e) => startPaneDrag(e, t));
  head.el.addEventListener('dragend', endPaneDrag);
  t.view.pane.prepend(head.el);
  wireDrop(t);
  return head;
}

/** Fill in each pane's title bar: what runs there, whether it shares memory, its sub-agents. */
function updateHeads(g: Group) {
  const panes = groupPanes(g);
  const mode = S.settings.paneHeaders || 'auto';
  const show = mode === 'always' || (mode === 'auto' && panes.length > 1);
  // Only panes whose agent really reads the project's memory count as connected.
  const projects = new Map<Tab, string>();
  const connected = new Map<string, Tab[]>();
  for (const p of panes) {
    if (!hasAgent(p)) continue;
    const key = memoryProject(p);
    projects.set(p, key);
    if (memConnected(p.live?.running ? 'claude' : p.kind, key)) connected.set(key, [...(connected.get(key) || []), p]);
  }
  for (const p of panes) {
    const box = p.view.pane;
    const proj = projects.get(p);
    const peers = proj ? connected.get(proj) || [] : [];
    const isOn = !!proj && peers.includes(p);
    const shared = isOn && peers.length > 1;
    box.classList.toggle('mem-shared', shared);
    box.classList.toggle('mem-on', isOn);
    if (isOn) box.style.setProperty('--mem', memoryColor(proj!));
    else box.style.removeProperty('--mem');
    if (!show) {
      box.classList.remove('has-head');
      if (p.head) p.head.el.hidden = true;
      continue;
    }
    const hd = (p.head ||= paneHead(p));
    hd.el.hidden = false;
    box.classList.add('has-head');
    const kind: TabKind = p.live?.running ? 'claude' : p.kind;
    hd.icon.replaceChildren(kind === 'shell' ? h('span.ph-prompt', null, '>_') : icon(kind, 13));
    const where = proj || tabDir(p);
    hd.title.textContent = `${kindName(kind)} · ${baseName(where) || where}`;
    hd.title.title = shortPath(tabDir(p));
    const sid = p.live?.sessionId || p.sessionId;
    hd.sid.textContent = sid ? sid.slice(0, 8) : '';
    hd.sid.title = sid ? `Session ${sid}` : '';
    hd.mem.hidden = !proj || !S.mem;
    hd.mem.classList.toggle('on', isOn);
    hd.mem.classList.toggle('shared', shared);
    if (proj && S.mem) {
      const file = `${shortPath(proj)}/.baton/memory.md`;
      if (shared) {
        const others = peers.filter((x) => x !== p);
        const otherKinds = [...new Set(others.map((x) => (x.live?.running ? 'claude' : x.kind) as TabKind))];
        const names = otherKinds.length === 1 && others.length === 1 ? kindName(otherKinds[0]) : `${others.length} panes`;
        hd.mem.replaceChildren(h('span.mem-dot'), `shared with ${names}`);
        hd.mem.title = `Connected: this ${kindName(kind)} and ${others.map((x) => kindName((x.live?.running ? 'claude' : x.kind) as TabKind)).join(', ')} read and save the same memory (${file}). Click to open it.`;
      } else if (isOn) {
        hd.mem.replaceChildren(h('span.mem-dot'), 'memory on');
        hd.mem.title = `Connected: ${kindName(kind)} reads and saves ${file}. Open Claude Code or Codex in this project and they share it. Click to open it.`;
      } else {
        hd.mem.replaceChildren('+ Connect memory');
        hd.mem.title = `Let Claude Code and Codex share memory in ${baseName(proj)}: adds Baton's memory server to both and a short block to CLAUDE.md and AGENTS.md.`;
      }
    }
    const subs = sid && hasAgent(p) ? runningSubagents(sid) : 0;
    hd.subs.hidden = !subs;
    if (subs) hd.subs.textContent = `${subs} sub-agent${subs === 1 ? '' : 's'}`;
    hd.zoom.textContent = g.zoomed === p ? '⤡' : '⤢';
  }
}

onSubagentsChanged(() => S.active && updateHeads(S.active.group));

function startPaneDrag(e: DragEvent, t: Tab) {
  dragPane = t;
  e.dataTransfer?.setData('text/x-baton-pane', String(t.key));
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  document.body.classList.add('pane-dragging');
}

function endPaneDrag() {
  dragPane = null;
  document.body.classList.remove('pane-dragging');
  for (const d of document.querySelectorAll('.drop-hint')) d.remove();
}

type Zone = 'center' | 'left' | 'right' | 'top' | 'bottom';

function dropZone(box: HTMLElement, e: DragEvent): Zone {
  const r = box.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  if (x > 0.3 && x < 0.7 && y > 0.3 && y < 0.7) return 'center';
  const d = { left: x, right: 1 - x, top: y, bottom: 1 - y };
  return (Object.keys(d) as Zone[]).reduce((a, b) => ((d as any)[a] <= (d as any)[b] ? a : b));
}

function wireDrop(t: Tab) {
  const box = t.view.pane;
  let hint: HTMLElement | null = null;
  const clear = () => {
    hint?.remove();
    hint = null;
  };
  box.addEventListener('dragover', (e) => {
    if (!dragPane || dragPane === t || !S.tabs.includes(dragPane)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const z = dropZone(box, e);
    if (!hint) box.append((hint = h('div.drop-hint')));
    hint.className = `drop-hint z-${z}`;
    hint.textContent = z === 'center' ? (dragPane.group === t.group ? 'Swap' : 'Show here') : '';
  });
  box.addEventListener('dragleave', (e) => {
    if (!box.contains(e.relatedTarget as Node)) clear();
  });
  box.addEventListener('drop', (e) => {
    const src = dragPane;
    clear();
    if (!src || src === t || !S.tabs.includes(src)) return;
    e.preventDefault();
    const z = dropZone(box, e);
    endPaneDrag();
    dropPane(src, t, z);
  });
}

function dropPane(src: Tab, target: Tab, z: Zone) {
  const g = target.group;
  if (z === 'center') replaceSlot(target, src);
  else {
    const dir: Dir = z === 'left' || z === 'right' ? 'h' : 'v';
    const side = z === 'left' || z === 'top' ? 'before' : 'after';
    if (src.group === g) g.tree = moveLeaf(g.tree, src.leafId, target.leafId, dir, side);
    else {
      detachPane(src);
      attachBeside(src, target, dir, side);
    }
  }
  g.zoomed = null;
  activate(src);
  renderTabs();
  persistTabs();
}

/** Take a pane out of its tab's tree. A tab left empty goes away; its pane keeps running. */
function detachPane(t: Tab) {
  const g = t.group;
  const tree = removeLeaf(g.tree, t.leafId);
  if (tree) {
    g.tree = tree;
    if (g.zoomed === t) g.zoomed = null;
    if (g.focus === t) g.focus = leaves(tree)[0].pane;
    if (S.active?.group === g && S.active !== t) layoutGroup(g);
  } else {
    const gi = S.groups.indexOf(g);
    if (gi >= 0) S.groups.splice(gi, 1);
    for (const d of g.dividerEls) d.remove();
    g.dividerEls = [];
  }
}

function attachBeside(t: Tab, target: Tab, dir: Dir, side: 'before' | 'after' = 'after') {
  const g = target.group;
  g.tree = splitTree(g.tree, target.leafId, dir, leaf(t.leafId, t), side);
  t.group = g;
}

/** Move a pane to a tab of its own, hidden behind the current one. Nothing is closed. */
function toOwnTab(t: Tab) {
  detachPane(t);
  newGroup(leaf(t.leafId, t), t);
  t.view.hide();
  if (t.head) t.head.el.hidden = true;
  t.view.pane.classList.remove('has-head', 'mem-shared', 'mem-on', 'unfocused');
}

/** Show `src` in `target`'s slot. Within one tab the two swap; otherwise `target` moves to its own tab. */
function replaceSlot(target: Tab, src: Tab) {
  const g = target.group;
  if (src.group === g) {
    g.tree = swapLeaves(g.tree, src.leafId, target.leafId);
    return;
  }
  detachPane(src);
  attachBeside(src, target, 'h');
  toOwnTab(target);
}

function slotLabel(t: Tab): string {
  const order = screenOrder(t.group.tree);
  const i = order.findIndex((l) => l.pane === t);
  return order.length > 1 ? `slot ${i + 1}` : 'this pane';
}

/** ⇄ on a pane: pick an open tab, a new agent or shell, or a past session to show there. */
function pickForSlot(t: Tab) {
  if (!S.tabs.includes(t)) return;
  const project = memoryProject(t);
  const finish = (n: Tab | null) => {
    if (!n) return;
    activate(n);
    renderTabs();
    persistTabs();
  };
  openSlotPicker({
    slotLabel: slotLabel(t),
    project,
    tabs: orderedPanes()
      .filter((p) => p !== t)
      .map((p) => ({ key: p.key, kind: p.kind, label: tabLabel(p), detail: `${kindName(p.kind)} · ${shortPath(tabDir(p))}${p.group === t.group ? ' · in this view' : ''}` })),
    sessions: api().listSessions({ project, limit: 20 }).catch(() => []),
    onTab: (key) => {
      const src = S.tabs.find((p) => p.key === key);
      if (!src || !S.tabs.includes(t)) return;
      replaceSlot(t, src);
      finish(src);
    },
    onNew: async (kind) => {
      const n = await openTab({ kind, cwd: tabDir(t), beside: { pane: t, dir: 'h' }, activate: false });
      if (n && S.tabs.includes(t)) toOwnTab(t);
      finish(n);
    },
    onSession: async (s) => {
      const open = S.tabs.find((p) => p.sessionId === s.id);
      if (open) {
        if (open !== t) replaceSlot(t, open);
        return finish(open);
      }
      const n = await openTab({ kind: s.agent, cwd: s.cwd, resumeId: s.id, title: s.title, beside: { pane: t, dir: 'h' }, activate: false });
      if (n && S.tabs.includes(t)) toOwnTab(t);
      finish(n);
    },
  });
}

function chooseLayout() {
  const g = S.active?.group;
  if (!g) return newTab('shell');
  openLayoutPicker({ current: presetOf(g.tree), panes: groupPanes(g).length, onPick: (p) => applyLayout(g, p) });
}

/**
 * Arrange a tab as a preset. Panes already there keep their reading order. Extra panes move to
 * their own tabs; missing slots take other one-pane tabs first, then new shells.
 */
async function applyLayout(g: Group, preset: LayoutPreset) {
  if (!S.groups.includes(g)) return;
  const want = PRESET_SLOTS[preset];
  let items = screenOrder(g.tree);
  if (items.length > want) {
    // Keep the first panes in reading order, and always the focused one.
    const keep = items.slice(0, want).map((l) => l.pane);
    if (!keep.includes(g.focus)) keep[want - 1] = g.focus;
    for (const l of items) if (!keep.includes(l.pane)) toOwnTab(l.pane);
    items = screenOrder(g.tree);
  }
  // Fill from other tabs that hold one pane, nearest first.
  for (const other of [...S.groups]) {
    if (items.length >= want) break;
    if (other === g || groupPanes(other).length !== 1) continue;
    const p = other.focus;
    detachPane(p);
    attachBeside(p, items[items.length - 1].pane, 'h');
    items = screenOrder(g.tree);
  }
  while (items.length < want) {
    const n = await openTab({ kind: 'shell', cwd: tabDir(g.focus), beside: { pane: items[items.length - 1].pane, dir: 'h' }, activate: false });
    if (!n) break;
    items = screenOrder(g.tree);
  }
  if (items.length !== want) return;
  g.tree = presetTree(preset, items);
  for (const l of items) l.pane.group = g;
  g.zoomed = null;
  activate(groupPanes(g).includes(g.focus) ? g.focus : items[0].pane);
  renderTabs();
  persistTabs();
}

function cycle(delta: number) {
  const n = S.groups.length;
  if (!n) return;
  const i = S.active ? S.groups.indexOf(S.active.group) : 0;
  activate(S.groups[(i + delta + n) % n].focus);
}

function onInput(tab: Tab, d: string) {
  tab.intro?.finish();
  if (tab.exited) {
    if (d.includes('\r')) restartTab(tab);
    return;
  }
  if (!tab.id) return;
  tab.lastInput = Date.now();
  api().write(tab.id, d);
}

async function restartTab(tab: Tab) {
  if (!tab.id) {
    // Spawn never succeeded (bad folder etc.): start over with a fresh pane in the same place.
    const g = tab.group;
    const o: OpenOpts = { kind: tab.kind, cwd: tab.cwd, resumeId: tab.sessionId, title: tab.fixedTitle, args: tab.args };
    const fresh = createPane(o, tab.leafId);
    fresh.group = g;
    g.tree = replaceLeaf(g.tree, tab.leafId, fresh);
    if (g.focus === tab) g.focus = fresh;
    if (g.zoomed === tab) g.zoomed = fresh;
    const wasActive = S.active === tab;
    disposePane(tab);
    if (wasActive) activate(fresh);
    else if (S.active?.group === g) layoutGroup(g);
    else sizeHidden(g);
    renderTabs();
    await startPane(fresh, o, false);
    return;
  }
  tab.view.write('\r\n');
  tab.exited = false;
  tab.limit = null;
  tab.autoHandedOff = false;
  tab.usageBannerShown = false;
  clear(tab.view.banners);
  try {
    const r = await api().restart(tab.id, tab.view.cols, tab.view.rows);
    if (r?.sessionId) tab.sessionId = r.sessionId;
  } catch (e) {
    tab.exited = true;
    tab.view.write(`\x1b[31m${errMsg(e)}\x1b[0m\r\n`);
  }
  updateStatuses();
  persistTabs();
}

function onData(id: number, d: string) {
  const tab = byId.get(id);
  if (!tab) {
    const e = early.get(id) || { data: [] };
    e.data.push(d);
    early.set(id, e);
    return;
  }
  if (tab.intro) tab.introBuf!.push(d);
  else writeOutput(tab, d);
  // Echo of what was just typed isn't "working".
  if (Date.now() - tab.lastInput > 250) tab.lastOutput = Date.now();
}

function writeOutput(tab: Tab, d: string) {
  const probe = benchProbe;
  tab.view.write(d, () => {
    api().ack(tab.id, d.length);
    probe?.(tab.id, d);
  });
}

function onExit(id: number, code: number) {
  const tab = byId.get(id);
  if (!tab) {
    const e = early.get(id) || { data: [] };
    e.exit = code;
    early.set(id, e);
    return;
  }
  tab.intro?.finish();
  if (tab.progress) {
    tab.progress = null;
    syncTaskbarProgress();
  }
  tab.exited = true;
  tab.exitCode = code;
  const codeStr = code === -1 ? 'did not start' : `exited with code ${code}`;
  tab.view.write(`\r\n\x1b[90m[${codeStr}. Press Enter to restart, Ctrl+Shift+W to close]\x1b[0m\r\n`);
  updateStatuses();
}

function computeStatus(t: Tab, now: number): Status {
  if (t.exited) return 'exited';
  if (t.limit?.kind === 'hit') return 'limit';
  if (!t.id) return 'starting';
  // What the agent itself reported beats guessing from output.
  const st = t.agentState?.state;
  if (st === 'blocked' || st === 'done') return st;
  return now - t.lastOutput < 2000 ? 'working' : 'idle';
}

/** Show the next pane that needs input, after the one on screen. */
function nextBlocked() {
  const order = orderedPanes();
  const list = order.filter((t) => t.status === 'blocked');
  if (!list.length) return toast('No tab needs input right now.', { ms: 2000 });
  const i = S.active ? order.indexOf(S.active) : -1;
  const after = list.find((t) => order.indexOf(t) > i) || list[0];
  activate(after);
}

function onTabState(id: number, s: TabAgentState) {
  const t = byId.get(id);
  if (!t) return;
  t.agentState = s.state ? s : undefined;
  updateStatuses();
}

function updateStatuses() {
  const now = Date.now();
  let changed = false;
  for (const t of S.tabs) {
    const st = computeStatus(t, now);
    if (st !== t.status) {
      t.status = st;
      changed = true;
    }
  }
  if (changed) renderTabs();
}

const STATUS_TEXT: Record<Status, string> = {
  starting: 'starting',
  working: 'working',
  idle: 'idle',
  blocked: 'Needs input',
  done: 'done',
  limit: 'limit',
  exited: 'exited',
};

const PROGRESS_MODE = ['none', 'normal', 'error', 'indeterminate', 'paused'] as const;

function setProgress(tab: Tab, state: number, percent: number) {
  const next = state === 0 ? null : { state, percent: Math.round(percent) };
  const cur = tab.progress;
  if ((!cur && !next) || (cur && next && cur.state === next.state && cur.percent === next.percent)) return;
  tab.progress = next;
  renderTabs();
  syncTaskbarProgress();
}

/** The taskbar button shows the active tab's progress, or else the furthest-behind running one. */
function syncTaskbarProgress() {
  const withProgress = S.tabs.filter((t) => t.progress && !t.exited);
  const pick = S.active?.progress ? S.active : withProgress.sort((a, b) => a.progress!.percent - b.progress!.percent)[0];
  const p = pick?.progress;
  api().setProgress(p ? p.percent / 100 : -1, p ? PROGRESS_MODE[p.state] : 'none');
}

function renderTabs() {
  clear(el.tabbar);
  const list = h('div.tabs');
  S.groups.forEach((g, i) => {
    const panes = groupPanes(g);
    for (const p of panes) p.title = tabLabel(p);
    // Label and status come from the focused pane, but a pane that needs input anywhere in the tab shows.
    const t = g.focus;
    const status: Status = t.status !== 'blocked' && panes.some((p) => p.status === 'blocked') ? 'blocked' : t.status;
    const blocked = status === 'blocked' ? panes.find((p) => p.status === 'blocked') : undefined;
    const tip = [
      t.fixedTitle || t.title,
      blocked ? `Needs your input${blocked.agentState?.note ? `: ${truncate(blocked.agentState.note, 120)}` : ''}` : '',
      status === 'done' ? 'Finished its turn' : '',
      `${AGENT_NAME[t.kind]} in ${t.cwd}`,
      t.sessionId ? `Session ${t.sessionId}` : '',
      panes.length > 1 ? `${panes.length} panes${g.zoomed ? ', one zoomed (Ctrl+Shift+Enter)' : ''}: ${panes.map((p) => AGENT_SHORT[p.kind]).join(', ')}` : '',
      i < 9 ? `Ctrl+${i + 1}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const node = h(
      'div.tab',
      {
        class: `kind-${t.kind} st-${status}${S.active?.group === g ? ' active' : ''}`,
        title: tip,
        onmousedown: (e: MouseEvent) => {
          if (e.button === 1) {
            e.preventDefault();
            closeGroup(g);
          } else if (e.button === 0) activate(g.focus);
        },
      },
      h('span.dot'),
      h('span.tab-title', null, t.title),
      panes.length > 1 ? h('span.tab-panes', { class: g.zoomed ? 'zoomed' : '' }, String(panes.length)) : null,
      t.progress
        ? h('span.tab-progress', {
            class: `pg-${PROGRESS_MODE[t.progress.state]}`,
            style: t.progress.state === 3 ? '' : `width:${Math.max(2, t.progress.percent)}%`,
          })
        : null,
      status === 'idle' || status === 'starting' ? null : h('span.tab-status', null, STATUS_TEXT[status]),
      h(
        'button.tab-close',
        {
          title: panes.length > 1 ? 'Close the tab and its panes' : 'Close (Ctrl+Shift+W)',
          onmousedown: (e: MouseEvent) => e.stopPropagation(),
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            closeGroup(g);
          },
        },
        '×',
      ),
    );
    for (const p of panes) p.el = node;
    // Drag a tab onto a pane to show it in that slot.
    node.draggable = true;
    node.addEventListener('dragstart', (e) => startPaneDrag(e, g.focus));
    node.addEventListener('dragend', endPaneDrag);
    list.append(node);
  });
  const waiting = S.tabs.filter((t) => t.status === 'blocked').length;
  const add = h('div.tab-new', null,
    waiting
      ? h('button.chip.needs-chip', { title: 'Show the next tab that needs your input', onclick: nextBlocked }, `${waiting} need${waiting === 1 ? 's' : ''} input`)
      : null,
    S.active
      ? h('button.icon-btn.lay-btn', { title: 'Layout: up to 4 terminals in this tab (Ctrl+Shift+L)', onclick: () => chooseLayout() }, presetDiagram(presetOf(S.active.group.tree) || 'grid4'))
      : null,
    h('button.icon-btn', { title: 'New shell tab (Ctrl+Shift+T)', onclick: () => newTab('shell') }, '+'),
    h('button.chip.kind-claude', { title: 'New Claude Code tab', onclick: () => newTab('claude') }, 'Claude'),
    h('button.chip.kind-codex', { title: 'New Codex tab', onclick: () => newTab('codex') }, 'Codex'),
  );
  el.tabbar.append(list, add);
  const act = list.querySelector('.tab.active') as HTMLElement | null;
  act?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (S.active) updateHeads(S.active.group);
}

function newTab(kind: TabKind, cwd = currentProject()) {
  return openTab({ kind, cwd });
}

// ---------------------------------------------------------------- isolated worktrees

/** Is folder `c` the folder `p` or inside it? */
function insideDir(c: string, p: string): boolean {
  const n = (s: string) => {
    let t = s.replace(/[\\/]+$/, '');
    if (/^[a-zA-Z]:/.test(t) || t.includes('\\')) t = t.replace(/\//g, '\\').toLowerCase();
    return t;
  };
  const a = n(c);
  const b = n(p);
  return a === b || a.startsWith(b + '/') || a.startsWith(b + '\\');
}

async function newIsolatedTab(kind: AgentKind) {
  const repo = currentProject();
  const name = await promptDialog(
    `New isolated ${AGENT_NAME[kind]} tab`,
    `Makes a git worktree on its own branch, so this agent can't overwrite work in ${shortPath(repo)} or in other tabs.`,
    { placeholder: 'Short task name, like fix login bug', okLabel: 'Create' },
  );
  if (!name) return;
  if (S.settings.worktreeSetup) toast(`Setting up the worktree (${S.settings.worktreeSetup})…`, { ms: 4000 });
  try {
    const w = await api().worktreeCreate(repo, name);
    await openTab({ kind, cwd: w.path });
    refreshSidebar();
    const copied = w.copied.length ? `, copied ${w.copied.length} file${w.copied.length === 1 ? '' : 's'} from .worktreeinclude` : '';
    toast(`Working in ${w.name} on branch ${w.branch}${copied}.`, { tone: 'ok', ms: 5000 });
    if (w.setup && !w.setup.ok) toast(`The setup command failed: ${w.setup.command}. The worktree is ready anyway.`, { tone: 'warn', ms: 9000 });
  } catch (e) {
    toast(`Couldn't make a worktree: ${errMsg(e)}`, { tone: 'error', ms: 8000 });
  }
}

async function archiveWorktree() {
  const cwd = currentProject();
  let list;
  try {
    list = await api().worktreeList(cwd);
  } catch (e) {
    return toast(`This folder is not in a git repository: ${errMsg(e)}`, { tone: 'warn' });
  }
  const w = list.find((x) => x.baton && insideDir(cwd, x.path));
  if (!w) return toast('This tab is not in an isolated worktree.', { tone: 'warn' });
  const tabs = S.tabs.filter((t) => insideDir(t.cwd, w.path));
  const changes = w.changes || 0;
  const branch = w.branch ? ` The branch ${w.branch} stays, so you can merge it or check it out later.` : '';
  const tabNote = tabs.length ? ` ${tabs.length} tab${tabs.length === 1 ? '' : 's'} open in it will close.` : '';
  const body = changes
    ? `${w.name} has ${changes} uncommitted change${changes === 1 ? '' : 's'}. Archiving deletes ${changes === 1 ? 'it' : 'them'} for good.${branch}${tabNote}`
    : `Removes the folder ${shortPath(w.path)}.${branch}${tabNote}`;
  const ok = await confirmDialog('Archive this worktree?', body, changes ? 'Archive anyway' : 'Archive', changes > 0);
  if (!ok) return;
  for (const t of tabs) await closeTab(t, true);
  if (tabs.length) await new Promise((r) => setTimeout(r, 400)); // let the processes let go of the folder
  try {
    await api().worktreeRemove(w.path, changes > 0);
    if (S.selected && insideDir(S.selected, w.path)) S.selected = list[0]?.path || null;
    refreshSidebar();
    toast(`Archived ${w.name}.${w.branch ? ` Branch ${w.branch} is kept.` : ''}`, { tone: 'ok', ms: 5000 });
  } catch (e) {
    toast(`Couldn't archive: ${errMsg(e)}`, { tone: 'error', ms: 8000 });
  }
}

// ---------------------------------------------------------------- banners & handoff

interface BannerAction {
  label: string;
  primary?: boolean;
  /** Leave the banner up after this button is clicked. */
  keep?: boolean;
  run: () => void;
}

function showBanner(tab: Tab, key: string, tone: 'hit' | 'soft', text: string, actions: BannerAction[], onDismiss?: () => void) {
  if (tab.view.banners.querySelector(`[data-key="${CSS.escape(key)}"]`)) return;
  const b = h('div.banner', { class: `tone-${tone}`, 'data-key': key }, h('span.banner-text', null, text));
  for (const a of actions) {
    b.append(h('button.btn.btn-small', { class: a.primary ? 'btn-primary' : '', onclick: () => (a.keep || b.remove(), a.run(), tab.view.fit()) }, a.label));
  }
  b.append(h('button.icon-btn', { title: 'Dismiss', onclick: () => (b.remove(), onDismiss?.(), tab.view.fit()) }, '×'));
  tab.view.banners.append(b);
  tab.view.fit();
}

async function handoff(tab: Tab | null = S.active, reason?: string) {
  if (!tab) return toast('Open a Claude or Codex tab to hand off.');
  if (tab.kind === 'shell') return toast('Hand off works from a Claude or Codex tab.', { tone: 'warn' });
  if (!tab.id) return toast('This tab has not started yet.', { tone: 'warn' });
  const to: AgentKind = tab.kind === 'claude' ? 'codex' : 'claude';
  try {
    const r = await api().handoff(tab.id, reason);
    clear(tab.view.banners);
    tab.view.fit();
    await openTab({ kind: r.to, cwd: r.cwd, prompt: r.prompt });
    toast(`Handed off to ${AGENT_SHORT[r.to]}. Brief saved to ${r.relPath}`, {
      tone: 'ok',
      ms: 8000,
      action: { label: 'Open brief', run: () => api().openPath(r.file) },
    });
  } catch (e) {
    toast(`Hand off to ${AGENT_SHORT[to]} failed: ${errMsg(e)}`, { tone: 'error', ms: 8000 });
  }
}

function onLimit(id: number, m: LimitMatch) {
  const tab = byId.get(id);
  if (!tab || tab.kind === 'shell') return;
  const name = AGENT_NAME[m.agent];
  const other = AGENT_SHORT[m.agent === 'claude' ? 'codex' : 'claude'];
  const reset = m.resetsAt
    ? ` (resets ${new Date(m.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})`
    : m.resetText
      ? ` (resets ${m.resetText})`
      : '';
  const mode = S.settings.handoffMode;
  if (m.kind === 'hit') {
    tab.limit = m;
    updateStatuses();
    if (mode === 'auto') {
      if (!tab.autoHandedOff) {
        tab.autoHandedOff = true;
        toast(`${name} hit its usage limit${reset}. Handing off to ${other}…`, { tone: 'warn' });
        handoff(tab, `${name} hit its usage limit${reset}`);
      }
    } else if (mode === 'ask') {
      tab.view.banners.querySelector('[data-key="usage"]')?.remove();
      tab.usageBannerShown = true;
      showBanner(tab, `hit:${m.text}`, 'hit', `${name} hit its usage limit${reset}. Hand off to ${other}?`, [
        { label: 'Hand off', primary: true, run: () => handoff(tab, `${name} hit its usage limit${reset}`) },
        { label: 'Dismiss', run: () => undefined },
      ]);
    }
    if (tab !== S.active) toast(`${name} in "${tab.title}" hit its usage limit${reset}.`, { tone: 'warn', action: { label: 'Show', run: () => activate(tab) } });
  } else if (mode !== 'off') {
    const pct = m.percent != null ? ` (${Math.round(m.percent)}% used)` : '';
    showBanner(tab, `near:${m.text}`, 'soft', `${name} is close to its usage limit${pct}${reset}. Hand off to ${other} now?`, [
      { label: 'Hand off', run: () => handoff(tab, `${name} was close to its usage limit${pct}`) },
    ]);
  }
}

function maybeUsageBanner() {
  const t = S.active;
  const u = S.usage;
  if (!t || !u || t.kind === 'shell' || t.exited || t.usageBannerShown || S.settings.handoffMode === 'off') return;
  if (!u.offer[t.kind]) return;
  t.usageBannerShown = true;
  if (t.limit || t.view.banners.querySelector('[data-key^="hit:"],[data-key^="near:"]')) return;
  const usage = u[t.kind];
  const name = AGENT_NAME[t.kind];
  const other = AGENT_SHORT[t.kind === 'claude' ? 'codex' : 'claude'];
  const what = usage.limited ? 'is out of usage' : `is at ${usage.summary.replace(/^\w+:?\s*/, '')} of its usage window`;
  showBanner(t, 'usage', 'soft', `${name} ${what}. Hand off to ${other}?`, [
    { label: 'Hand off', run: () => handoff(t, `${name} ${what}`) },
  ]);
}


// ---------------------------------------------------------------- inbox (baton tell / handoff --offer)

let inbox: InboxMessage[] = [];
/** Message id -> tab its banner is on. */
const inboxShown = new Map<string, Tab>();

/** Which agent is running in a tab right now, as far as Baton can tell. */
function tabAgent(t: Tab): AgentKind | null {
  if (t.exited || !t.id) return null;
  if (t.live) return t.live.running ? 'claude' : t.kind === 'codex' ? 'codex' : null;
  return t.kind === 'shell' ? null : t.kind;
}

function tabDir(t: Tab): string {
  return t.live?.running && t.live.cwd ? t.live.cwd : t.cwd;
}

/** Same folder, or one inside the other (an agent may run from a subfolder of the project). */
function sameProject(a: string, b: string): boolean {
  if (sameDir(a, b)) return true;
  const n = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() + '/';
  const x = n(a);
  const y = n(b);
  return x.startsWith(y) || y.startsWith(x);
}

/** Type text into an agent's prompt and press Enter, as a paste so new lines don't submit early. */
function sendToTab(t: Tab, text: string) {
  activate(t);
  t.view.term.paste(text);
  setTimeout(() => t.id && !t.exited && api().write(t.id, '\r'), 150);
  t.view.focus();
}

function inboxDone(id: string) {
  inboxShown.delete(id);
  api().inboxDone(id).catch(() => undefined);
}

function deliverInbox(messages: InboxMessage[] = inbox) {
  inbox = messages;
  const pending = new Set(messages.map((m) => m.id));
  for (const [id, t] of [...inboxShown]) {
    // Read with `baton inbox`, or handled elsewhere: take the banner down.
    if (!pending.has(id) || !S.tabs.includes(t)) {
      t.view.banners.querySelector(`[data-key="${CSS.escape('inbox:' + id)}"]`)?.remove();
      t.view.fit();
      inboxShown.delete(id);
    }
  }
  for (const m of messages) {
    if (inboxShown.has(m.id)) continue;
    const here = S.tabs.filter((t) => tabAgent(t) && sameProject(tabDir(t), m.cwd));
    const pick = (a: AgentKind) => (S.active && here.includes(S.active) && tabAgent(S.active) === a ? S.active : here.find((t) => tabAgent(t) === a));
    const recv = pick(m.to);
    const from = m.from === 'user' ? 'You' : AGENT_NAME[m.from];
    const to = AGENT_SHORT[m.to];
    let target: Tab | undefined;
    if (m.kind === 'handoff') {
      target = recv || (m.from !== 'user' ? pick(m.from) : undefined) || here[0];
      if (!target) continue;
      const actions: BannerAction[] = [];
      const openNew = () => {
        inboxDone(m.id);
        openTab({ kind: m.to, cwd: m.cwd, prompt: m.prompt });
      };
      if (recv && m.prompt) {
        const r = recv;
        actions.push({ label: `Send to ${to}`, primary: true, run: () => (inboxDone(m.id), sendToTab(r, m.prompt!)) });
        actions.push({ label: `New ${to} tab`, run: openNew });
      } else actions.push({ label: `Open ${to} with brief`, primary: true, run: openNew });
      if (m.briefFile) actions.push({ label: 'Open brief', keep: true, run: () => api().openPath(m.briefFile!).catch((e) => toast(errMsg(e), { tone: 'error' })) });
      showBanner(target, `inbox:${m.id}`, 'soft', `${from} handed off to ${AGENT_NAME[m.to]}: ${truncate(m.brief || m.text, 80)}`, actions, () => inboxDone(m.id));
    } else {
      if (!recv) continue; // waits until a tab of that agent is open in this folder
      target = recv;
      const r = recv;
      showBanner(
        r,
        `inbox:${m.id}`,
        'soft',
        `${from} left a message for ${to}: ${truncate(m.text, 160)}`,
        [{ label: `Send to ${to}`, primary: true, run: () => (inboxDone(m.id), sendToTab(r, `Message from ${from} (via Baton): ${m.text}`)) }],
        () => inboxDone(m.id),
      );
    }
    inboxShown.set(m.id, target);
    if (target !== S.active) {
      const t = target;
      toast(`${from} left ${m.kind === 'handoff' ? 'a handoff' : 'a message'} for ${to} in "${t.title}".`, { action: { label: 'Show', run: () => activate(t) } });
    }
  }
}

// ---------------------------------------------------------------- sidebar

type ProjectFilter = 'all' | 'claude' | 'codex' | 'pinned';
const FILTERS: [ProjectFilter, string][] = [
  ['all', 'All'],
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['pinned', 'Pinned'],
];

function savedView(): SidebarView {
  const v = localStorage.getItem('sidebarView') as SidebarView | null;
  return v && SIDEBAR_VIEWS.includes(v) ? v : 'projects';
}
function savedFilter(): ProjectFilter {
  const f = localStorage.getItem('projectFilter') as ProjectFilter | null;
  return f && FILTERS.some(([k]) => k === f) ? f : 'all';
}

const SB = {
  view: savedView(),
  filter: savedFilter(),
  agentSessions: { claude: null, codex: null } as Record<AgentKind, SessionInfo[] | null>,
};

async function loadViewData() {
  const v = SB.view;
  if (v === 'claude' || v === 'codex') {
    try {
      SB.agentSessions[v] = await api().listSessions({ agent: v, limit: 300 });
    } catch (e) {
      console.warn('sessions failed', e);
    }
  } else if (v === 'usage') {
    await usageView?.refreshHistory();
  } else if (v === 'agents') {
    await agentsView?.poke();
  }
}

async function refreshSidebar() {
  try {
    S.projects = await api().listProjects();
    const want = new Set(S.expanded);
    await Promise.all(
      [...want].map(async (p) => {
        S.sessionsByProject.set(p, await api().listSessions({ project: p, limit: 40 }));
      }),
    );
    S.searchSessions = S.search && SB.view === 'projects' ? await api().listSessions({ search: S.search, limit: 30 }) : [];
    await loadViewData();
  } catch (e) {
    console.warn('refresh failed', e);
  }
  renderSidebar();
  if (!S.tabs.length) renderWelcome();
  renderTabs();
}

let searchInput: HTMLInputElement;
let sbList: HTMLDivElement;
let sbHead: HTMLDivElement;
let sbSearch: HTMLDivElement;
let rail: HTMLElement;
let usageView: UsageView | null = null;
let agentsView: AgentsView | null = null;

const viewHost: ViewHost = {
  usage: () => S.usage,
  settings: () => S.settings,
  applySettings: (s) => ctx.applySettings(s),
  currentProject,
  projectName,
  newTab: (kind, cwd) => openTab({ kind, cwd }),
  resumeSession: (s) => resumeSession(s),
  resumeLast: (p) => resumeLast(p),
  isOpen: (id) => S.tabs.some((t) => t.sessionId === id),
  showView: (v) => setView(v),
  openSessions: () =>
    S.tabs.map((t) => {
      const claudeInShell = t.kind === 'shell' && !!t.live?.running;
      return {
        key: t.key,
        kind: claudeInShell ? 'claude' : t.kind,
        sessionId: (t.live?.running && t.live.sessionId) || (claudeInShell ? undefined : t.sessionId),
        cwd: tabDir(t),
        title: tabLabel(t),
      };
    }),
  focusTab: (key) => {
    const t = S.tabs.find((x) => x.key === key);
    if (t) activate(t);
  },
  agentsVisible: () => SB.view === 'agents' && !S.sidebarHidden && !document.hidden,
};

const SEARCH_HINT: Record<SidebarView, string> = {
  projects: 'Search projects and sessions',
  claude: 'Search Claude sessions',
  codex: 'Search Codex sessions',
  agents: '',
  usage: '',
};

function railButton(view: SidebarView | 'settings', ic: string, label: string, title: string, onclick: () => void, kind = ''): HTMLElement {
  return h('button.rail-btn', { class: kind ? `kind-${kind}` : '', 'data-view': view, title, 'aria-label': label, onclick },
    icon(ic, 20),
    h('span.rail-label', null, label),
    kind ? h('span.rail-meter', null, h('span')) : null,
  );
}

function buildSidebar() {
  searchInput = h('input.sb-search', { placeholder: SEARCH_HINT[SB.view], spellcheck: false, type: 'search' });
  let t = 0;
  searchInput.addEventListener('input', () => {
    S.search = searchInput.value.trim();
    renderSidebar();
    if (SB.view !== 'projects') return;
    clearTimeout(t);
    t = window.setTimeout(async () => {
      S.searchSessions = S.search ? await api().listSessions({ search: S.search, limit: 30 }) : [];
      renderSidebar();
    }, 180);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      searchInput.value = '';
      S.search = '';
      renderSidebar();
      S.active?.view.focus();
    }
  });
  rail = h('nav.rail', { 'aria-label': 'Sidebar views' },
    h('button.rail-btn.rail-brand', { title: 'Baton: show projects', 'aria-label': 'Baton', onclick: () => setView('projects') }, icon('ghost', 26), h('span.rail-label', null, 'Baton')),
    h('div.rail-sep'),
    railButton('projects', 'projects', 'Projects', 'Projects', () => setView('projects')),
    railButton('claude', 'claude', 'Claude', 'Claude Code sessions and usage', () => setView('claude'), 'claude'),
    railButton('codex', 'codex', 'Codex', 'Codex sessions and usage', () => setView('codex'), 'codex'),
    railButton('agents', 'agents', 'Agents', 'Sub-agents running in your open tabs', () => setView('agents')),
    railButton('usage', 'usage', 'Usage', 'Usage, history and handoff', () => setView('usage')),
    h('div.rail-spacer'),
    railButton('settings', 'settings', 'Settings', 'Settings (Ctrl+,)', () => openSettings(ctx)),
  );
  sbHead = h('div.sb-head');
  sbSearch = h('div.sb-searchwrap', null, searchInput);
  sbList = h('div.sb-list');
  el.sidebar.append(rail, h('div.sb-panel', null, sbHead, sbSearch, sbList));
  agentsView = new AgentsView(viewHost);
  agentsView.start(rail.querySelector<HTMLElement>('.rail-btn[data-view="agents"]'));
  // Drag to resize.
  el.resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = S.sidebarWidth;
    const move = (ev: MouseEvent) => {
      S.sidebarWidth = Math.min(620, Math.max(260, startW + ev.clientX - startX));
      applySidebar();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      localStorage.setItem('sidebarWidth', String(S.sidebarWidth));
      document.body.classList.remove('resizing');
    };
    document.body.classList.add('resizing');
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  applySidebar();
}

function applySidebar() {
  document.documentElement.style.setProperty('--sidebar-w', `${Math.max(260, S.sidebarWidth)}px`);
  document.body.classList.toggle('sidebar-hidden', S.sidebarHidden);
}

function toggleSidebar() {
  S.sidebarHidden = !S.sidebarHidden;
  localStorage.setItem('sidebarHidden', S.sidebarHidden ? '1' : '0');
  applySidebar();
  if (!S.sidebarHidden && SB.view !== 'usage') searchInput.focus();
}

/** Switch the sidebar to a view (and show the sidebar if it was hidden). */
function setView(v: SidebarView) {
  const changed = v !== SB.view;
  SB.view = v;
  localStorage.setItem('sidebarView', v);
  if (S.sidebarHidden) toggleSidebar();
  if (changed) {
    searchInput.value = '';
    S.search = '';
    S.searchSessions = [];
    sbList.scrollTop = 0;
  }
  renderSidebar();
  loadViewData().then(renderSidebar);
}

async function openFolder() {
  const p = await api().openFolder();
  if (!p) return;
  S.selected = p;
  S.expanded.add(p);
  if (SB.view !== 'projects') setView('projects');
  await refreshSidebar();
  toast(`Pinned ${shortPath(p)}`, { tone: 'ok', ms: 2500 });
}

async function selectProject(p: string, toggle = true) {
  const was = S.expanded.has(p);
  S.selected = p;
  if (toggle && was) S.expanded.delete(p);
  else S.expanded.add(p);
  renderSidebar();
  renderStatus();
  if (S.expanded.has(p)) {
    S.sessionsByProject.set(p, await api().listSessions({ project: p, limit: 40 }));
    renderSidebar();
  }
  if (memoryOpen()) renderMemory(ctx);
}

/** Resume the newest session (either agent) in a project. */
async function resumeLast(p: string) {
  try {
    const [s] = await api().listSessions({ project: p, limit: 1 });
    if (!s) return toast(`No sessions in ${baseName(p)} yet.`);
    resumeSession(s);
  } catch (e) {
    toast(`Couldn't resume: ${errMsg(e)}`, { tone: 'error' });
  }
}

function sessionRow(s: SessionInfo, showProject = false): HTMLElement {
  return viewSessionRow(s, { open: S.tabs.some((t) => t.sessionId === s.id), showProject, onClick: () => resumeSession(s) });
}

function renderRail() {
  for (const b of rail.querySelectorAll<HTMLElement>('.rail-btn[data-view]')) {
    const on = b.dataset.view === SB.view;
    b.classList.toggle('on', on);
    if (b.dataset.view !== 'settings') b.setAttribute('aria-pressed', String(on));
  }
  for (const agent of ['claude', 'codex'] as const) {
    const b = rail.querySelector<HTMLElement>(`.rail-btn[data-view="${agent}"]`);
    const u = S.usage?.[agent];
    if (!b) continue;
    const fill = b.querySelector<HTMLElement>('.rail-meter > span')!;
    fill.style.width = `${u?.percent == null ? 0 : Math.min(100, Math.max(4, u.percent))}%`;
    b.classList.toggle('hot', !!S.usage?.offer[agent]);
    b.title = `${AGENT_NAME[agent]} sessions and usage${u?.percent != null ? `\n${fmtPercent(u)} of the 5h window used` : ''}`;
  }
}

function renderSidebar() {
  if (!sbList) return;
  renderRail();
  const view = SB.view;
  document.body.dataset.sbView = view;
  searchInput.placeholder = SEARCH_HINT[view];
  sbSearch.classList.toggle('hidden', view === 'usage' || view === 'agents');
  const scroll = sbList.scrollTop;
  clear(sbHead);
  sbHead.className = `sb-head${view === 'claude' || view === 'codex' ? ' agent' : ''}`;
  if (view === 'usage') {
    sbHead.append(
      h('div.sb-title', null, icon('usage', 18), 'Usage'),
      h('button.btn.btn-small', { title: 'Read usage again', onclick: () => (api().usage().then(onUsage, () => undefined), usageView?.refreshHistory()) }, 'Refresh'),
    );
    if (!usageView) usageView = new UsageView(viewHost);
    else usageView.syncForm();
    if (sbList.firstChild !== usageView.el || sbList.childNodes.length !== 1) {
      clear(sbList);
      sbList.append(usageView.el);
    }
    usageView.renderCards();
    return;
  }
  if (view === 'agents' && agentsView) {
    sbHead.append(...agentsView.head());
    agentsView.render();
    if (sbList.firstChild !== agentsView.el || sbList.childNodes.length !== 1) {
      clear(sbList);
      sbList.append(agentsView.el);
    }
    sbList.scrollTop = scroll;
    return;
  }
  clear(sbList);
  if (view === 'claude' || view === 'codex') {
    const list = SB.agentSessions[view];
    sbHead.append(agentHead(view, viewHost, list ? list.length : null));
    renderAgentList(sbList, view, list, S.search, viewHost);
    sbList.scrollTop = scroll;
    return;
  }
  renderProjects(scroll);
}

function renderProjects(scroll: number) {
  sbHead.append(
    h('div.sb-title', null, icon('projects', 18), 'Projects', h('span.count', null, String(S.projects.length))),
    h('button.btn.btn-small', { title: 'Add any folder as a pinned project', onclick: openFolder }, 'Open folder…'),
  );
  const q = S.search.toLowerCase();
  const matchesFilter = (p: Project, f: ProjectFilter) =>
    f === 'all' || (f === 'claude' ? p.claudeSessions > 0 : f === 'codex' ? p.codexSessions > 0 : p.pinned);
  const searched = q ? S.projects.filter((p) => `${p.name} ${p.path}`.toLowerCase().includes(q)) : S.projects;
  const projects = searched
    .filter((p) => matchesFilter(p, SB.filter))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActive - a.lastActive || a.name.localeCompare(b.name));
  const chips = h('div.filters', { role: 'radiogroup', 'aria-label': 'Filter projects' },
    ...FILTERS.map(([f, label]) =>
      h('button.fchip', {
        class: `${SB.filter === f ? 'on' : ''} f-${f}`,
        role: 'radio',
        'aria-checked': String(SB.filter === f),
        onclick: () => {
          SB.filter = f;
          localStorage.setItem('projectFilter', f);
          renderSidebar();
        },
      },
      f === 'claude' || f === 'codex' ? agentIcon(f, 12) : null,
      label,
      h('span.fcount', null, String(searched.filter((p) => matchesFilter(p, f)).length))),
    ),
  );
  sbList.append(chips);
  sbList.append(h('div.sb-section', null, q || SB.filter !== 'all' ? 'Matching projects' : 'Recent projects', h('span.count', null, String(projects.length))));
  if (!projects.length) {
    sbList.append(
      h('div.sb-empty', null,
        q ? 'No projects match.'
          : SB.filter === 'pinned' ? 'Nothing pinned yet. Pin a project to keep it at the top.'
          : SB.filter !== 'all' ? `No ${AGENT_SHORT[SB.filter]} projects yet.`
          : 'No projects yet. Run Claude Code or Codex in a folder, or use Open folder… to add one.'),
    );
  }
  for (const p of projects) {
    const selected = S.selected != null && sameDir(S.selected, p.path);
    const expanded = S.expanded.has(p.path);
    const hasSessions = p.claudeSessions + p.codexSessions > 0;
    const act = (label: string, title: string, fn: () => void, cls = '') =>
      h(`button.chip${cls ? '.' + cls : ''}` as 'button', {
        title,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          fn();
        },
      }, label);
    const row = h(
      'div.proj',
      { class: `${selected ? 'selected' : ''} ${expanded ? 'expanded' : ''} ${p.exists ? '' : 'missing'}`, onclick: () => selectProject(p.path) },
      h('div.proj-line', null,
        h('span.caret', null, expanded ? '▾' : '▸'),
        h('span.proj-name', null, p.name),
        p.pinned ? h('span.pin', { title: 'Pinned' }, '•') : null,
        memReady(p.path) ? projMemBadge(p.path) : null,
        h('span.proj-ago', null, p.lastActive ? fmtAgo(p.lastActive) : ''),
      ),
      h('div.proj-path', { title: p.path }, shortPath(p.path)),
      h('div.proj-meta', null,
        h('span.ac.kind-claude-text', { title: `${p.claudeSessions} Claude Code session${p.claudeSessions === 1 ? '' : 's'}` }, agentIcon('claude', 13), `Claude ${p.claudeSessions}`),
        h('span.ac.kind-codex-text', { title: `${p.codexSessions} Codex session${p.codexSessions === 1 ? '' : 's'}` }, agentIcon('codex', 13), `Codex ${p.codexSessions}`),
        p.exists ? null : h('span.warn-text', null, 'folder missing'),
        hasSessions
          ? h('button.chip.resume-chip', {
              title: 'Resume the newest session in this project',
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                resumeLast(p.path);
              },
            }, icon('play', 10), 'Resume last')
          : null,
      ),
      h('div.proj-actions', null,
        act('+ Claude', 'New Claude Code tab here', () => openTab({ kind: 'claude', cwd: p.path }), 'kind-claude'),
        act('+ Codex', 'New Codex tab here', () => openTab({ kind: 'codex', cwd: p.path }), 'kind-codex'),
        act('+ Shell', 'New shell tab here', () => openTab({ kind: 'shell', cwd: p.path })),
        act(p.pinned ? 'Unpin' : 'Pin', p.pinned ? 'Unpin project' : 'Pin to the top', async () => {
          if (p.pinned) await api().unpinProject(p.path);
          else await api().pinProject(p.path);
          refreshSidebar();
        }),
        act('Hide', 'Hide from the sidebar (sessions are kept)', async () => {
          await api().hideProject(p.path);
          S.expanded.delete(p.path);
          refreshSidebar();
          toast(`Hid ${p.name}. Pin it again with Open folder…`, { ms: 3000 });
        }),
      ),
    );
    sbList.append(row);
    if (expanded) {
      const sess = S.sessionsByProject.get(p.path);
      const box = h('div.sess-list');
      if (!sess) box.append(h('div.sb-empty', null, 'Loading…'));
      else if (!sess.length) box.append(h('div.sb-empty', null, 'No sessions yet. Start one with + Claude or + Codex.'));
      else for (const s of sess) box.append(sessionRow(s));
      sbList.append(box);
    }
  }
  if (q) {
    sbList.append(h('div.sb-section', null, 'Sessions', h('span.count', null, String(S.searchSessions.length))));
    if (!S.searchSessions.length) sbList.append(h('div.sb-empty', null, 'No sessions match.'));
    for (const s of S.searchSessions) sbList.append(sessionRow(s, true));
  }
  sbList.scrollTop = scroll;
}

function resumeSession(s: SessionInfo) {
  const open = S.tabs.find((t) => t.sessionId === s.id);
  if (open) return activate(open);
  S.selected = s.cwd;
  openTab({ kind: s.agent, cwd: s.cwd, resumeId: s.id, title: s.title });
}

// ---------------------------------------------------------------- welcome

async function renderWelcome() {
  if (S.tabs.length) {
    el.welcome.classList.add('hidden');
    return;
  }
  el.welcome.classList.remove('hidden');
  let recent: SessionInfo[] = [];
  try {
    recent = await api().listSessions({ limit: 10 });
  } catch {
    /* empty list */
  }
  if (S.tabs.length) return;
  clear(el.welcome);
  const cwd = currentProject();
  const shortcuts: [string, string][] = [
    ['Ctrl+Shift+O', 'Go to anything'],
    ['Ctrl+Shift+P', 'Commands'],
    ['Ctrl+Shift+T', 'New shell tab'],
    ['Ctrl+Shift+A', 'Other agent beside this one'],
    ['Ctrl+Shift+H', 'Hand off to the other agent'],
    ['Ctrl+Shift+M', 'Shared memory'],
    ['Ctrl+Shift+B', 'Toggle sidebar'],
    ['Ctrl+Tab', 'Next tab'],
    ['Ctrl+,', 'Settings'],
  ];
  el.welcome.append(
    h('div.welcome-inner', null,
      S.settings.showLogo !== false ? ghostAnimation() : null,
      h('h1', null, 'Baton'),
      h('p.lead', null, 'Claude Code and Codex side by side. One shared memory, and a handoff when one runs out of usage.'),
      h('div.welcome-actions', null,
        h('button.btn.btn-primary.kind-claude', { onclick: () => openTab({ kind: 'claude', cwd }) }, 'New Claude Code'),
        h('button.btn.btn-primary.kind-codex', { onclick: () => openTab({ kind: 'codex', cwd }) }, 'New Codex'),
        h('button.btn', { onclick: () => openTab({ kind: 'shell', cwd }) }, 'New shell'),
        h('button.btn', { onclick: openFolder }, 'Open folder…'),
        h('span.welcome-cwd', { title: cwd }, `in ${shortPath(cwd)}`),
      ),
      h('div.welcome-cols', null,
        h('section.recent', null,
          h('h2', null, 'Recent sessions'),
          recent.length
            ? h('div.recent-list', null, ...recent.map((s) =>
                h('div.recent-row', null,
                  agentIcon(s.agent, 16),
                  h('div.recent-main', null,
                    h('div.recent-title', { title: s.title }, s.title || '(untitled)'),
                    h('div.recent-meta', null, `${baseName(s.cwd)} · ${fmtAgo(s.updatedAt)}${s.gitBranch ? ` · ${s.gitBranch}` : ''}`),
                  ),
                  h('button.btn.btn-resume', { onclick: () => resumeSession(s) }, 'Resume'),
                ),
              ))
            : h('p.muted', null, 'No Claude Code or Codex sessions found on this machine yet.'),
        ),
        h('section.keys', null,
          h('h2', null, 'Keys'),
          h('table.keytable', null, ...shortcuts.map(([k, d]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, d)))),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------- status bar

let usageEls: { claude: HTMLElement; codex: HTMLElement } | null = null;

function meter(agent: AgentKind): HTMLElement {
  return h('button.meter', { class: `kind-${agent}`, onclick: () => setView('usage') }, h('span.meter-label', null, `${AGENT_SHORT[agent]} …`), h('span.meter-bar', null, h('span.meter-fill')));
}

function renderStatus() {
  if (!usageEls) {
    usageEls = { claude: meter('claude'), codex: meter('codex') };
  }
  clear(el.status);
  const proj = currentProject();
  const t = S.active;
  const left = h('div.sb-left', null,
    h('button.status-item', { title: `${proj}\nClick to open the folder`, onclick: () => api().openPath(proj) }, shortPath(proj)),
  );
  if (t) {
    const label = t.kind === 'shell' ? 'Shell' : `${AGENT_SHORT[t.kind]} ${t.sessionId ? t.sessionId.slice(0, 8) : '(session pending)'}`;
    left.append(
      h('button.status-item', {
        class: `kind-${t.kind}-text`,
        title: t.kind !== 'shell' && t.sessionId ? `Session ${t.sessionId}\nClick to copy the resume command` : t.kind === 'shell' ? 'Shell tab' : 'Codex picks its session id once you send the first message',
        onclick: async () => {
          if (t.kind === 'shell') return;
          if (!t.sessionId && t.id && t.kind === 'codex') t.sessionId = (await api().tabSession(t.id)) || undefined;
          if (!t.sessionId) return toast('No session id yet. Send a message first.');
          const cmd = resumeCommand(t.kind, t.sessionId);
          await api().clipboardWrite(cmd);
          toast(`Copied: ${cmd} (run it in ${shortPath(t.cwd)})`, { ms: 3500 });
        },
      }, label),
    );
  }
  const right = h('div.sb-right', null,
    usageEls.claude,
    usageEls.codex,
    memoryStatusButton(),
    h('button.status-btn.handoff-btn', {
      title: 'Hand this tab off to the other agent (Ctrl+Shift+H)',
      disabled: !t || t.kind === 'shell',
      onclick: () => handoff(),
    }, 'Hand off'),
    h('button.status-btn', { title: 'Settings (Ctrl+,)', onclick: () => openSettings(ctx) }, 'Settings'),
  );
  el.status.append(left, right);
  renderUsage();
}

function projMemBadge(path: string): HTMLElement {
  const b = h('span.proj-mem', { title: 'Claude Code and Codex share memory here' }, h('span.mem-dot'), 'memory');
  b.style.setProperty('--mem', memoryColor(path));
  return b;
}

/** Status bar: shows whether this project's memory is shared, and connects it in one click when it isn't. */
function memoryStatusButton(): HTMLElement {
  const proj = memCurrent();
  if (!S.mem || !proj) return h('button.status-btn', { title: 'Shared memory (Ctrl+Shift+M)', onclick: () => toggleMemory(ctx) }, 'Memory');
  if (memReady(proj)) {
    const b = h('button.status-btn.mem-status.on', {
      title: `Claude Code and Codex share memory in ${baseName(proj)} (${shortPath(proj)}/.baton/memory.md). Click to see it (Ctrl+Shift+M).`,
      onclick: () => toggleMemory(ctx),
    }, h('span.mem-dot'), 'Memory shared');
    b.style.setProperty('--mem', memoryColor(proj));
    return b;
  }
  return h('button.status-btn.mem-status.off', {
    title: `Claude Code and Codex don't share memory in ${baseName(proj)} yet. Click to connect them.`,
    onclick: async () => {
      await connectMemory(proj);
      toggleMemory(ctx, true);
    },
  }, '+ Connect memory');
}

function renderUsage() {
  if (!usageEls || !S.usage) return;
  for (const agent of ['claude', 'codex'] as const) {
    const u = S.usage[agent];
    const node = usageEls[agent];
    const pct = u.percent;
    node.classList.toggle('hot', S.usage.offer[agent]);
    node.classList.toggle('unknown', pct == null);
    (node.querySelector('.meter-label') as HTMLElement).textContent = u.summary;
    (node.querySelector('.meter-fill') as HTMLElement).style.width = `${pct == null ? 0 : Math.min(100, Math.max(2, pct))}%`;
    const reset = u.resetsAt ? `\nResets ${new Date(u.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
    node.title = `${u.summary}${reset}\n${u.detail}\n${u.exact ? 'Exact: reported by the agent.' : 'Estimated by Baton.'}\nClick for usage details.`;
  }
}

function onUsage(u: UsagePayload) {
  S.usage = u;
  renderUsage();
  if (rail) renderRail();
  if (SB.view === 'usage' && usageView) {
    usageView.renderCards();
    usageView.refreshHistory();
  } else if (SB.view === 'claude' || SB.view === 'codex') renderSidebar();
  maybeUsageBanner();
}

// ---------------------------------------------------------------- keys & actions

const isMacPlatform = () => S.init?.platform === 'darwin';

function keyId(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (e.ctrlKey || (isMacPlatform() && e.metaKey)) mods.push('ctrl');
  if (e.shiftKey) mods.push('shift');
  if (e.altKey) mods.push('alt');
  let k: string;
  if (e.code.startsWith('Key')) k = e.code.slice(3).toLowerCase();
  else if (e.code.startsWith('Digit')) k = e.code.slice(5);
  else if (e.code === 'Comma') k = ',';
  else k = e.key.toLowerCase();
  return [...mods, k].join('+');
}

const ACTIONS: Action[] = [
  { id: 'new-claude', label: 'New Claude Code tab', keys: '', run: () => newTab('claude') },
  { id: 'new-codex', label: 'New Codex tab', keys: '', run: () => newTab('codex') },
  { id: 'new-claude-isolated', label: 'New isolated Claude tab…', keys: '', run: () => newIsolatedTab('claude') },
  { id: 'new-codex-isolated', label: 'New isolated Codex tab…', keys: '', run: () => newIsolatedTab('codex') },
  { id: 'archive-worktree', label: 'Archive this worktree', keys: '', run: () => archiveWorktree() },
  { id: 'new-shell', label: 'New shell tab', keys: 'Ctrl+Shift+T', run: () => newTab('shell') },
  { id: 'handoff', label: 'Hand off to the other agent', keys: 'Ctrl+Shift+H', run: () => handoff() },
  { id: 'memory', label: 'Toggle shared memory', keys: 'Ctrl+Shift+M', run: () => toggleMemory(ctx) },
  { id: 'settings', label: 'Settings', keys: 'Ctrl+,', run: () => openSettings(ctx) },
  { id: 'settings-json', label: 'Open settings.json', keys: '', run: () => api().openSettingsFile() },
  { id: 'open-folder', label: 'Open folder…', keys: '', run: () => openFolder() },
  { id: 'layout', label: 'Layout: choose how panes are arranged', keys: 'Ctrl+Shift+L', run: () => chooseLayout() },
  ...LAYOUT_PRESETS.map((p) => ({ id: `layout-${p}`, label: `Layout: ${PRESET_NAMES[p]}`, keys: '', run: () => S.active && applyLayout(S.active.group, p) })),
  { id: 'slot', label: 'Put another session in this pane', keys: '', run: () => S.active && pickForSlot(S.active) },
  { id: 'sidebar', label: 'Toggle sidebar', keys: 'Ctrl+Shift+B', run: () => toggleSidebar() },
  { id: 'view-projects', label: 'Show projects', keys: '', run: () => setView('projects') },
  { id: 'view-claude', label: 'Show Claude sessions', keys: '', run: () => setView('claude') },
  { id: 'view-codex', label: 'Show Codex sessions', keys: '', run: () => setView('codex') },
  { id: 'view-agents', label: 'Show sub-agents in open tabs', keys: '', run: () => setView('agents') },
  { id: 'view-usage', label: 'Show usage and handoff settings', keys: '', run: () => setView('usage') },
  { id: 'next-blocked', label: 'Go to the next tab that needs input', keys: '', run: () => nextBlocked() },
  { id: 'zoom-in', label: 'Bigger text in this tab', keys: 'Ctrl+=', run: () => S.active?.view.zoom(1) },
  { id: 'zoom-out', label: 'Smaller text in this tab', keys: 'Ctrl+-', run: () => S.active?.view.zoom(-1) },
  { id: 'zoom-reset', label: 'Reset text size in this tab', keys: 'Ctrl+0', run: () => S.active?.view.zoom(0) },
  { id: 'find', label: 'Find in terminal', keys: 'Ctrl+Shift+F', run: () => S.active?.view.openFind() },
  { id: 'split-right', label: 'Split pane right', keys: 'Ctrl+Shift+D', run: () => splitPane('h') },
  { id: 'split-down', label: 'Split pane down', keys: 'Ctrl+Shift+E', run: () => splitPane('v') },
  { id: 'agent-beside', label: 'Open the other agent beside this one', keys: 'Ctrl+Shift+A', run: () => openOtherAgentBeside() },
  { id: 'split-claude', label: 'Split right with Claude Code', keys: '', run: () => splitPane('h', 'claude') },
  { id: 'split-codex', label: 'Split right with Codex', keys: '', run: () => splitPane('h', 'codex') },
  { id: 'pane-zoom', label: 'Zoom pane (toggle)', keys: 'Ctrl+Shift+Enter', run: () => toggleZoom() },
  { id: 'pane-equalize', label: 'Make panes equal size', keys: '', run: () => equalizePanes() },
  { id: 'focus-left', label: 'Focus pane to the left', keys: 'Ctrl+Alt+Left', run: () => focusDir('left') },
  { id: 'focus-right', label: 'Focus pane to the right', keys: 'Ctrl+Alt+Right', run: () => focusDir('right') },
  { id: 'focus-up', label: 'Focus pane above', keys: 'Ctrl+Alt+Up', run: () => focusDir('up') },
  { id: 'focus-down', label: 'Focus pane below', keys: 'Ctrl+Alt+Down', run: () => focusDir('down') },
  { id: 'close-pane', label: 'Close pane', keys: 'Ctrl+Shift+W', run: () => closeTab(S.active) },
  { id: 'close-tab', label: 'Close tab and all its panes', keys: '', run: () => closeGroup(S.active?.group) },
  { id: 'restart-tab', label: 'Restart tab', keys: '', run: () => S.active && (S.active.exited ? restartTab(S.active) : toast('The tab is still running.')) },
  { id: 'refresh', label: 'Refresh projects and sessions', keys: '', run: () => refreshSidebar() },
  { id: 'reveal', label: 'Open project folder', keys: '', run: () => api().openPath(currentProject()) },
  { id: 'reload', label: 'Reload window', keys: '', run: () => api().reload() },
  { id: 'setup', label: 'Run setup again', keys: '', run: () => openSetup(setupHost) },
];

const setupHost: SetupHost = {
  openAgent: (kind, cwd) => ((S.selected = cwd), openTab({ kind, cwd })),
  resumeLast,
  done: () => (setView('projects'), api().getSettings().then((st) => ctx.applySettings(st), () => refreshSidebar())),
};

const KEYS: Record<string, () => void> = {
  'ctrl+shift+b': toggleSidebar,
  'ctrl+shift+t': () => newTab('shell'),
  'ctrl+shift+w': () => closeTab(S.active),
  'ctrl+shift+d': () => splitPane('h'),
  'ctrl+shift+e': () => splitPane('v'),
  'ctrl+shift+a': () => openOtherAgentBeside(),
  'ctrl+shift+enter': toggleZoom,
  'ctrl+shift+l': () => chooseLayout(),
  'ctrl+alt+arrowleft': () => focusDir('left'),
  'ctrl+alt+arrowright': () => focusDir('right'),
  'ctrl+alt+arrowup': () => focusDir('up'),
  'ctrl+alt+arrowdown': () => focusDir('down'),
  'ctrl+shift+alt+arrowleft': () => resizePane('h', -0.05),
  'ctrl+shift+alt+arrowright': () => resizePane('h', 0.05),
  'ctrl+shift+alt+arrowup': () => resizePane('v', -0.05),
  'ctrl+shift+alt+arrowdown': () => resizePane('v', 0.05),
  'ctrl+tab': () => cycle(1),
  'ctrl+shift+tab': () => cycle(-1),
  'ctrl+pagedown': () => cycle(1),
  'ctrl+pageup': () => cycle(-1),
  'ctrl+shift+h': () => handoff(),
  'ctrl+shift+m': () => toggleMemory(ctx),
  'ctrl+shift+p': () => openPalette(ctx, '>'),
  'ctrl+shift+o': () => openPalette(ctx, ''),
  'ctrl+,': () => openSettings(ctx),
  'ctrl+shift+f': () => S.active?.view.openFind(),
  'ctrl+=': () => S.active?.view.zoom(1),
  'ctrl+shift++': () => S.active?.view.zoom(1),
  'ctrl++': () => S.active?.view.zoom(1),
  'ctrl+-': () => S.active?.view.zoom(-1),
  'ctrl+0': () => S.active?.view.zoom(0),
};
for (let i = 1; i <= 9; i++) {
  KEYS[`ctrl+${i}`] = () => {
    const g = i === 9 ? S.groups[S.groups.length - 1] : S.groups[i - 1];
    if (g) activate(g.focus);
  };
}

function binding(e: KeyboardEvent): (() => void) | undefined {
  if (e.type !== 'keydown') return undefined;
  return KEYS[keyId(e)];
}

window.addEventListener(
  'keydown',
  (e) => {
    const fn = binding(e);
    if (!fn) return;
    if (anyModalOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    fn();
  },
  true,
);

// ---------------------------------------------------------------- context for panels

const ctx: Ctx = {
  currentProject,
  settings: () => S.settings,
  applySettings(s: Settings) {
    const fontChanged = s.fontFamily !== S.settings.fontFamily || s.fontSize !== S.settings.fontSize;
    const gpuChanged = (s.gpu !== false) !== (S.settings.gpu !== false);
    S.settings = s;
    applyLook(s);
    if (S.active) layoutGroup(S.active.group);
    if (fontChanged) for (const t of S.tabs) t.view.setFont(s.fontFamily, s.fontSize);
    if (gpuChanged) for (const t of S.tabs) t.view.setGpu(s.gpu !== false);
    refreshSidebar();
    api().usage().then(onUsage, () => undefined);
  },
  actions: () => ACTIONS,
  projects: () => S.projects,
  openProject: (p: string) => {
    selectProject(p, false);
    openTab({ kind: 'shell', cwd: p });
  },
  resumeSession,
  focusTerminal: () => S.active?.view.focus(),
  memoryEl: el.memory,
  memoryProject: () => memCurrent(),
  memoryStatus: () => S.mem,
  connectMemory: (p: string) => connectMemory(p),
  refreshMemory: () => refreshMem(),
  onLayout: () => {
    const g = S.active?.group;
    if (g) for (const l of visiblePanes(g)) l.pane.view.fit();
  },
};

// ---------------------------------------------------------------- boot

async function boot() {
  S.init = await api().init();
  S.settings = S.init.settings;
  applyLook(S.settings);
  setHome(S.init.home);
  document.body.classList.add(`os-${S.init.platform}`);

  api().onData(onData);
  api().onExit(onExit);
  api().onLimit(onLimit);
  api().onUsage(onUsage);
  api().onSession((id, sid) => {
    const t = byId.get(id);
    if (!t) return;
    t.sessionId = sid;
    persistTabs();
    if (t === S.active) renderStatus();
  });
  api().onTabState(onTabState);
  api().onFocusTab((id) => {
    const t = byId.get(id);
    if (t) activate(t);
  });
  api().onAgent((id, live) => {
    const t = byId.get(id);
    if (!t) return;
    t.live = live;
    if (live.args) t.args = live.args;
    persistTabs();
    renderTabs();
    deliverInbox();
  });
  api().onInbox(deliverInbox);

  buildSidebar();
  renderStatus();
  renderTabs();
  await refreshSidebar();
  await refreshMem();
  if (S.projects[0] && !S.selected) {
    S.selected = S.projects[0].path;
    S.expanded.add(S.projects[0].path);
    refreshSidebar();
  }
  renderStatus();

  const restore = S.init.restore;
  if (restore.length) {
    for (let i = 0; i < restore.length; i++) {
      const r = restore[i];
      if (r.split) await openSavedSplit(r, i === 0);
      else await openTab({ kind: r.kind, cwd: r.cwd, resumeId: r.kind === 'shell' ? undefined : r.sessionId, title: r.title, args: r.args, activate: i === 0 });
    }
  } else if (S.init.smoke) {
    await smokeScene(S.init.smokeScene.split(',').filter(Boolean));
  } else {
    renderWelcome();
  }

  if (S.init.showSetup) openSetup(setupHost);
  api().usage().then(onUsage, () => undefined);
  api().inbox().then(deliverInbox, () => undefined);
  setInterval(updateStatuses, 1000);
  setInterval(refreshSidebar, 10000);
  setInterval(refreshMem, 10000);
  window.addEventListener('focus', () => (refreshSidebar(), refreshMem()));
  window.addEventListener('beforeunload', persistTabs);
}

// ---------------------------------------------------------------- benchmark (smoke scene "bench")

/** Called after xterm has parsed each chunk, only while the benchmark runs. */
let benchProbe: ((tabId: number, data: string) => void) | null = null;

/**
 * Measures typing echo latency and how long a 1.5 million line flood takes to render,
 * plus the longest gap between animation frames while it runs (how frozen the UI gets).
 */
async function runBench(cwd: string) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const tab = await openTab({ kind: 'shell', cwd });
  if (!tab?.id) return;
  await sleep(3500);
  const id = tab.id;

  const echo: number[] = [];
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      benchProbe = (tid, d) => {
        if (tid === id && d.includes('x')) {
          echo.push(performance.now() - t0);
          clearTimeout(timer);
          resolve();
        }
      };
      api().write(id, 'x');
    });
    benchProbe = null;
    await sleep(30);
  }
  api().write(id, '\x15');
  await sleep(300);

  let frames = 0;
  let maxGap = 0;
  let last = performance.now();
  let running = true;
  const frame = (now: number) => {
    frames++;
    maxGap = Math.max(maxGap, now - last);
    last = now;
    if (running) requestAnimationFrame(frame);
  };
  const t0 = performance.now();
  let bytes = 0;
  const done = new Promise<number>((resolve) => {
    benchProbe = (tid, d) => {
      if (tid !== id) return;
      bytes += d.length;
      if (d.includes('BENCH-2')) resolve(performance.now() - t0);
    };
  });
  requestAnimationFrame((now) => {
    last = now;
    requestAnimationFrame(frame);
  });
  api().write(id, 'seq 1 1500000; echo BENCH-$((1+1))\r');
  const floodMs = await Promise.race([done, sleep(120000).then(() => -1)]);
  running = false;
  benchProbe = null;
  echo.sort((a, b) => a - b);
  const pct = (p: number) => +echo[Math.min(echo.length - 1, Math.floor(p * echo.length))].toFixed(1);
  console.log('[bench] ' + JSON.stringify({
    renderer: S.settings.gpu === false ? 'dom' : tab.view.rendererName(),
    echoMedianMs: pct(0.5),
    echoP90Ms: pct(0.9),
    floodMs: Math.round(floodMs),
    floodMB: +(bytes / 1e6).toFixed(1),
    fps: Math.round((frames * 1000) / Math.max(1, floodMs)),
    maxFrameGapMs: Math.round(maxGap),
  }));
}

/** Stages UI states for the headless smoke test (BATON_SMOKE=1). */
async function smokeScene(scenes: string[]) {
  const cwd = S.selected || S.init.home;
  const view = scenes.find((x) => x.startsWith('view-'))?.slice(5) as SidebarView | undefined;
  if (view && SIDEBAR_VIEWS.includes(view)) setView(view);
  if (scenes.includes('sidebar-end')) setTimeout(() => (sbList.scrollTop = sbList.scrollHeight), 2500);
  if (scenes.includes('welcome')) {
    renderWelcome();
    return;
  }
  if (scenes.includes('progress')) {
    const t = await openTab({ kind: 'shell', cwd: S.init.home });
    await new Promise((r) => setTimeout(r, 2500));
    if (t?.id) api().write(t.id, "printf '\\033]9;4;1;60\\007'\r");
    return;
  }
  if (scenes.includes('split')) {
    // Two shell panes side by side, and a third below on the right.
    const home = S.init.home;
    const left = await openTab({ kind: 'shell', cwd: home });
    const right = left ? await openTab({ kind: 'shell', cwd: home, beside: { pane: left, dir: 'h' } }) : null;
    const below = right ? await openTab({ kind: 'shell', cwd: home, beside: { pane: right, dir: 'v' } }) : null;
    if (left) activate(left);
    const say = (t: Tab | null, text: string) => t?.id && api().write(t.id, text);
    setTimeout(() => {
      say(left, 'echo left; echo baton-smoke-ok\r');
      say(right, 'echo right top\r');
      say(below, 'echo right bottom\r');
    }, 900);
    return;
  }
  if (scenes.includes('grid')) {
    // Four slots in one view: Claude and Codex sharing one project's memory, plus two other projects.
    const dirs = [...S.projects.map((p) => p.path), cwd, cwd, cwd];
    const a = await openTab({ kind: 'claude', cwd: dirs[0] });
    if (!a) return;
    await openTab({ kind: 'codex', cwd: dirs[0], beside: { pane: a, dir: 'h' }, activate: false });
    await openTab({ kind: 'claude', cwd: dirs[1], activate: false });
    await openTab({ kind: 'shell', cwd: dirs[2], activate: false });
    activate(a);
    await applyLayout(a.group, 'grid4');
    if (scenes.includes('picker')) setTimeout(chooseLayout, 2500);
    if (scenes.includes('slot')) setTimeout(() => S.active && pickForSlot(S.active), 2500);
    if (scenes.includes('connect')) setTimeout(() => connectMemory(memCurrent()), 2000);
    if (scenes.includes('memory')) setTimeout(() => toggleMemory(ctx, true), scenes.includes('connect') ? 3200 : 1800);
    return;
  }
  if (scenes.includes('pair')) {
    // Claude Code on the left and Codex beside it, in the selected project.
    const left = await openTab({ kind: 'claude', cwd });
    if (left) await openTab({ kind: 'codex', cwd, beside: { pane: left, dir: 'h' }, activate: false });
    if (left) activate(left);
    return;
  }
  if (scenes.includes('intro')) {
    await openTab({ kind: 'shell', cwd });
    return;
  }
  if (scenes.includes('bench')) {
    await runBench(S.init.home);
    return;
  }
  if (scenes.includes('missing')) await openTab({ kind: 'codex', cwd });
  if (scenes.includes('blocked')) {
    // The smoke test's fake agents report "needs input" through the real hook and OSC 9.
    await openTab({ kind: 'claude', cwd });
    await openTab({ kind: 'codex', cwd });
    const answered = await openTab({ kind: 'codex', cwd, prompt: 'smoke-done' });
    // Typing in a tab clears its state.
    if (scenes.includes('answer')) setTimeout(() => answered?.id && api().write(answered.id, 'y'), 3000);
  }
  if (scenes.includes('agents')) {
    await openTab({ kind: 'codex', cwd });
    await openTab({ kind: 'claude', cwd });
  }
  const watchAgents = view === 'agents' || scenes.includes('subagents');
  if (watchAgents) {
    // Resume the newest Claude Code and Codex sessions, so the Agents view reads real transcripts.
    // Only with a stand-in command given by path (scripts/smoke-subagents-home.mjs writes one), so a
    // smoke run never starts the real CLI.
    for (const agent of ['claude', 'codex'] as const) {
      if (!/[\\/]/.test(agent === 'claude' ? S.settings.claudeCommand : S.settings.codexCommand)) continue;
      const [s] = await api().listSessions({ agent, limit: 1 });
      if (s) await openTab({ kind: agent, cwd: s.cwd, resumeId: s.id, activate: agent === 'claude' });
    }
    agentsView?.poke();
    if (scenes.includes('side')) {
      // The two sessions side by side, each title bar counting its running sub-agents.
      if (S.active) await applyLayout(S.active.group, 'cols2');
      setTimeout(() => agentsView?.poke(), 1500);
      return;
    }
  }
  const t = await openTab({ kind: 'shell', cwd: S.init.home, activate: !scenes.includes('agents') && !scenes.includes('missing') && !watchAgents });
  if (scenes.includes('blocked') && t) activate(t);
  setTimeout(() => t?.id && api().write(t.id, 'echo baton-smoke-ok\r'), 900);
  if (scenes.includes('memory')) setTimeout(() => toggleMemory(ctx, true), 600);
  if (scenes.includes('palette')) setTimeout(() => openPalette(ctx, ''), 1500);
  if (scenes.includes('settings')) setTimeout(() => openSettings(ctx), 1500);
}

boot().catch((e) => {
  console.error('Baton failed to start', e);
  document.body.append(h('pre.fatal', null, `Baton failed to start:\n${e?.stack || e}`));
});
