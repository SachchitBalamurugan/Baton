import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, Notification, screen, shell, type IpcMainInvokeEvent } from 'electron';
import { createHandoff } from '../core/handoff';
import { worktreeAdd, worktreeList, worktreeRemove, worktreeWork, WorktreeDirtyError } from '../core/git';
import {
  addMemory,
  globalMemoryFile,
  isLinked,
  ensureLinked,
  linkMemory,
  noteLinked,
  projectMemoryFile,
  readMemory,
  removeMemory,
  unlinkMemory,
} from '../core/memory';
import { batonDir, homeDir, projectKey } from '../core/paths';
import { hideProject, listProjects, pinProject, unpinProject, type Project } from '../core/projects';
import { findSession, listSessions } from '../core/sessions';
import { isAccelerator } from '../core/accel';
import { cleanSavedTab, loadSettings, loadState, saveSettings, saveState, settingsFile, type SavedTab, type Settings } from '../core/settings';
import type { AgentKind, SessionInfo, TabKind } from '../core/types';
import { allUsage, otherAgent, shouldOfferHandoff, usageHistory, type UsageHistory } from '../core/usage';
import { readJson, writeJson } from '../core/util';
import { keepClaudeFlags } from '../core/live';
import { dismissMessage, inboxStamp, readInbox } from '../core/inbox';
import type { HandoffResult, InitialState, MemoryConnectResult, MemoryStatus, SetupFinishResult, MemoryView, SessionQueryArgs, SpawnRequest, SpawnResult, UsagePayload, WorktreeCreateResult, WorktreeView } from '../preload/api';
import { PtyManager, type TabStateInfo } from './ptys';
import { alertText, isAlertWorthy, shouldAlert } from '../core/alerts';
import { discover, type Discovery } from '../core/discover';
import { listSubagents, type SessionSubagents, type SubagentRequest } from '../core/subagents';
import { memoryServerStatus, registerClaudeMemoryServerAsync, registerMemoryServer, setupAgents } from '../cli/setup';

const SMOKE = process.env.BATON_SMOKE === '1';
const KINDS = new Set<TabKind>(['claude', 'codex', 'shell']);
const AGENTS = new Set<AgentKind>(['claude', 'codex']);

let win: BrowserWindow | null = null;
let lastTabs: SavedTab[] | null = null;
let quitConfirmed = false;
let smokeSawOutput = false;
const consoleErrors: string[] = [];

// ---------- shared memory status ----------

let agentCache: { at: number; v: MemoryStatus['agents'] } | null = null;
/** Test mode pretends both agents are installed and connects them on the first Connect press. */
let smokeConnected = false;
function agentStatus(fresh = false): MemoryStatus['agents'] {
  if (SMOKE) {
    const v = { installed: true, connected: smokeConnected || process.env.BATON_SMOKE_MCP === '1' };
    return { claude: v, codex: v };
  }
  if (!fresh && agentCache && Date.now() - agentCache.at < 5000) return agentCache.v;
  const v = memoryServerStatus();
  agentCache = { at: Date.now(), v };
  return v;
}
function memoryStatus(projects: unknown): MemoryStatus {
  const linked: Record<string, boolean> = {};
  for (const p of Array.isArray(projects) ? projects.slice(0, 300) : []) {
    if (typeof p !== 'string' || p.length > 4096) continue;
    try {
      linked[p] = isLinked(path.resolve(p));
    } catch {
      linked[p] = false;
    }
  }
  return { agents: agentStatus(), linked, auto: loadSettings().memoryAutoLink !== false };
}
const autoRegistered = new Set<string>();
/**
 * Before an agent starts in a project: link the project's memory into CLAUDE.md and AGENTS.md
 * (so the agent loads it at startup) and, once per run, add Baton's memory server to that agent
 * if it is missing. Only when auto-link is on, and only inside a real project folder.
 */
function autoConnectMemory(kind: 'claude' | 'codex', project: unknown, cwd: string) {
  if (loadSettings().memoryAutoLink === false) return;
  try {
    const p = typeof project === 'string' && project ? path.resolve(project) : cwd;
    const rel = path.relative(p, cwd);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return; // the agent isn't inside that project
    ensureLinked(p);
  } catch {
    /* best effort: never stop the agent from starting */
  }
  if (SMOKE || autoRegistered.has(kind)) return;
  autoRegistered.add(kind);
  const st = agentStatus(true);
  if (!st[kind].installed || st[kind].connected) return;
  if (kind === 'codex') registerMemoryServer({ only: 'codex' });
  else void registerClaudeMemoryServerAsync().then(() => (agentCache = null));
  agentCache = null;
}

// ---------- validation ----------

function str(v: unknown, max = 4096): string {
  if (typeof v !== 'string' || v.length > max) throw new Error('bad argument');
  return v;
}
function optStr(v: unknown, max = 4096): string | undefined {
  return v == null || v === '' ? undefined : str(v, max);
}
function int(v: unknown, min = 0, max = 100000): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('bad number');
  return Math.min(max, Math.max(min, Math.round(v)));
}
function tabId(v: unknown): number {
  const n = int(v, 1, Number.MAX_SAFE_INTEGER);
  if (!ptys.has(n)) throw new Error(`no such tab ${n}`);
  return n;
}
function dir(v: unknown): string {
  const p = path.resolve(str(v));
  try {
    if (fs.statSync(p).isDirectory()) return p;
  } catch {
    /* fall through */
  }
  throw new Error(`Folder not found: ${p}`);
}
function sessionId(v: unknown): string | undefined {
  const s = optStr(v, 200);
  if (s && !/^[\w.-]+$/.test(s)) throw new Error('bad session id');
  return s;
}
function scope(v: unknown): 'project' | 'global' {
  if (v !== 'project' && v !== 'global') throw new Error('bad scope');
  return v;
}

function handle(channel: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(channel, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!win || e.sender !== win.webContents) throw new Error('unknown sender');
    return fn(...args);
  });
}

// ---------- cached queries (session parsing is synchronous; don't redo it on every click) ----------

const cache = new Map<string, { at: number; value: unknown }>();
function cached<T>(key: string, ttl: number, fn: () => T): T {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as T;
  const value = fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}
function invalidate() {
  cache.clear();
}

// ---------- PTYs ----------

function send(channel: string, ...args: unknown[]) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

const ptys = new PtyManager({
  data: (id, d) => {
    if (SMOKE && d.includes('baton-smoke-ok')) smokeSawOutput = true;
    send('pty:data', id, d);
  },
  exit: (id, code) => send('pty:exit', id, code),
  limit: (id, m) => send('limit', id, m),
  session: (id, sid) => send('session', id, sid),
  agent: (id, a) => send('agent', id, a),
  state: (id, st) => onTabState(id, st),
});

// ---------- needs input / done alerts ----------

/** Tab the renderer shows (0 = none). */
let activeTab = 0;
/** Last state per tab, to alert only on a change. */
const lastState = new Map<number, TabStateInfo['state']>();
/** Shown notifications, kept so their click handlers aren't garbage collected. */
const shown = new Set<Notification>();

function onTabState(id: number, st: TabStateInfo) {
  const prev = lastState.get(id) ?? null;
  lastState.set(id, st.state);
  send('tab:state', id, { state: st.state, note: st.note, reason: st.reason });
  updateBadge();
  if (isAlertWorthy(prev, st.state, st.reason)) alert(id, st);
}

function alert(id: number, st: TabStateInfo) {
  if (!win || win.isDestroyed() || (st.state !== 'blocked' && st.state !== 'done')) return;
  const focused = win.isFocused();
  if (!shouldAlert(loadSettings().notify, focused, activeTab === id)) return;
  const { title, body } = alertText(st.agent, st.state, st.cwd, st.note);
  if (SMOKE) console.log(`[smoke] alert: ${title}${body ? ` | ${body}` : ''}`);
  if (!focused) {
    try {
      win.flashFrame(true);
    } catch {
      /* not supported */
    }
  }
  if (!Notification.isSupported()) return;
  try {
    const n = new Notification({ title, body });
    shown.add(n);
    const forget = () => shown.delete(n);
    n.on('click', () => {
      forget();
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (ptys.has(id)) send('tab:focus', id);
    });
    n.on('close', forget);
    n.on('failed', forget);
    n.show();
    // Don't keep old ones around forever.
    setTimeout(forget, 10 * 60 * 1000).unref?.();
  } catch (e) {
    console.error('notification failed', e);
  }
}

function updateBadge() {
  const n = ptys.states().filter((s) => s.state === 'blocked').length;
  try {
    app.setBadgeCount(n); // macOS and some Linux docks; a no-op elsewhere
  } catch {
    /* not supported */
  }
}

// ---------- usage ----------

let usageTimer: NodeJS.Timeout | null = null;
function computeUsage(): UsagePayload {
  const u = allUsage();
  const s = loadSettings();
  return { ...u, offer: { claude: shouldOfferHandoff(u.claude, s), codex: shouldOfferHandoff(u.codex, s) }, at: Date.now() };
}
function pollUsage() {
  try {
    send('usage', computeUsage());
  } catch (e) {
    console.error('usage poll failed', e);
  }
}

// ---------- inbox (messages one agent left for the other with `baton tell`) ----------

let inboxTimer: NodeJS.Timeout | null = null;
let lastInboxStamp = '';
function pollInbox(force = false) {
  try {
    const stamp = inboxStamp();
    if (!force && stamp === lastInboxStamp) return;
    lastInboxStamp = stamp;
    send('inbox', readInbox());
  } catch (e) {
    console.error('inbox poll failed', e);
  }
}

// ---------- window bounds ----------

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}
const windowFile = () => path.join(batonDir(), 'window.json');

function loadBounds(): WindowState {
  const st = readJson<WindowState>(windowFile(), { width: 1400, height: 880 });
  const w = Math.max(640, st.width || 1400);
  const h = Math.max(420, st.height || 880);
  if (st.x != null && st.y != null) {
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return st.x! + 80 > a.x && st.x! < a.x + a.width - 80 && st.y! >= a.y - 10 && st.y! < a.y + a.height - 40;
    });
    if (visible) return { x: st.x, y: st.y, width: w, height: h, maximized: st.maximized };
  }
  return { width: w, height: h, maximized: st.maximized };
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  const b = win.getNormalBounds();
  try {
    writeJson(windowFile(), { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() });
  } catch {
    /* not fatal */
  }
}

function persistTabs() {
  if (lastTabs) {
    try {
      saveState({ tabs: lastTabs });
    } catch (e) {
      console.error('could not save tabs', e);
    }
  }
}

// ---------- window ----------

function createWindow() {
  const b = loadBounds();
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: 640,
    minHeight: 420,
    title: 'Baton',
    backgroundColor: '#161616',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win?.show());
  win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'index.html'));

  // A reload drops whatever output the page had queued, so flow control starts over.
  win.webContents.on('did-start-loading', () => ptys.resetFlow());
  win.webContents.on('console-message', (details) => {
    if (SMOKE && details.message.startsWith('[bench]')) console.log(details.message);
    if (details.level === 'error' || details.level === 'warning') {
      consoleErrors.push(`[${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})`);
    }
  });
  // Keep the page from navigating away or opening windows; links go to the browser.
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      openExternal(url);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type !== 'keyDown') return;
    const devtools = input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i');
    if (devtools) win?.webContents.toggleDevTools();
  });

  win.on('focus', () => {
    invalidate();
    try {
      win?.flashFrame(false);
    } catch {
      /* not supported */
    }
  });
  let boundsTimer: NodeJS.Timeout | null = null;
  const boundsSoon = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(saveBounds, 400);
  };
  win.on('resize', boundsSoon);
  win.on('move', boundsSoon);
  win.on('close', (e) => {
    saveBounds();
    persistTabs();
    if (quitConfirmed || SMOKE) return;
    const n = ptys.liveAgentCount();
    if (n > 0 && win) {
      const r = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['Quit', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        title: 'Quit Baton?',
        message: `${n} agent session${n === 1 ? ' is' : 's are'} still running.`,
        detail: 'They stop when Baton quits. Their tabs reopen and resume next time if "Restore tabs" is on.',
      });
      if (r === 1) {
        e.preventDefault();
        return;
      }
    }
    quitConfirmed = true;
  });
  win.on('closed', () => {
    win = null;
  });
}

function openExternal(url: string) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => undefined);
}

// ---------- IPC ----------

function registerIpc() {
  handle('init', (): InitialState => {
    const settings = loadSettings();
    let restore: SavedTab[] = [];
    if (settings.restoreTabs && (!SMOKE || /restore/.test(process.env.BATON_SMOKE_SCENE || ''))) {
      restore = (loadState().tabs || [])
        .map((t) => cleanSavedTab(t, { keepPane: (p) => fs.existsSync(p.cwd), cleanArgs: keepClaudeFlags }))
        .filter((t): t is SavedTab => !!t);
    }
    for (const p of cached('projects', 5000, listProjects)) {
      try {
        if (p.exists && isLinked(p.path)) noteLinked(p.path);
      } catch {
        /* unreadable folder */
      }
    }
    const scenes = SMOKE ? (process.env.BATON_SMOKE_SCENE || '').split(',') : [];
    // First run shows the setup screen. Smoke runs skip it unless they ask for the 'setup' scene.
    const showSetup = SMOKE ? scenes.includes('setup') : !loadState().setupDone;
    return { platform: process.platform, home: homeDir(), settings, restore, smoke: SMOKE, smokeScene: SMOKE ? process.env.BATON_SMOKE_SCENE || '' : '', version: app.getVersion(), showSetup };
  });

  // First-run setup. The scan only reads; nothing leaves the machine.
  handle('setup:scan', (): Discovery => discover());
  handle('setup:finish', (req: unknown): SetupFinishResult => {
    const r = (req && typeof req === 'object' ? req : {}) as { roots?: unknown; connect?: unknown };
    const chosen: string[] = [];
    for (const p of Array.isArray(r.roots) ? r.roots.slice(0, 50) : []) {
      try {
        chosen.push(dir(p));
      } catch {
        /* gone or not a folder: skip it */
      }
    }
    const current = loadSettings().projectRoots;
    const added = chosen.filter((p, i) => !current.some((c) => sameDir(c, p)) && chosen.findIndex((x) => sameDir(x, p)) === i);
    if (added.length) saveSettings({ projectRoots: [...current, ...added] });
    let connected = false;
    let notes: string[] = [];
    if (r.connect === true) {
      if (SMOKE) notes = ['Skipped connecting the agents in test mode.'];
      else {
        const steps = setupAgents();
        connected = steps.some((s) => s.done);
        notes = steps.filter((s) => !s.done && s.note).map((s) => `${s.agent === 'claude' ? 'Claude Code' : 'Codex'}: ${s.note}`);
      }
    }
    saveState({ setupDone: true });
    invalidate();
    return { added, connected, notes };
  });

  handle('projects:list', (): Project[] => cached('projects', 4000, listProjects));
  handle('sessions:list', (q: SessionQueryArgs): SessionInfo[] => {
    const query: SessionQueryArgs = {
      project: optStr(q?.project),
      agent: q?.agent && AGENTS.has(q.agent) ? q.agent : undefined,
      limit: q?.limit != null ? int(q.limit, 1, 500) : undefined,
      search: optStr(q?.search, 200),
    };
    return cached(`sessions:${JSON.stringify(query)}`, 4000, () => listSessions(query));
  });
  // Sub-agents of the open Claude and Codex tabs. Reads the end of their transcripts (cached by size and mtime).
  handle('subagents:list', (req: unknown): SessionSubagents[] => {
    const list: SubagentRequest[] = [];
    for (const r of Array.isArray(req) ? req.slice(0, 64) : []) {
      const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
      const id = sessionId(o.sessionId);
      if (!id || !AGENTS.has(o.agent as AgentKind)) continue;
      list.push({ agent: o.agent as AgentKind, sessionId: id, cwd: optStr(o.cwd) || '' });
    }
    return listSubagents(list);
  });
  handle('projects:pin', (p: unknown) => {
    pinProject(dir(p));
    invalidate();
  });
  handle('projects:unpin', (p: unknown) => {
    unpinProject(str(p));
    invalidate();
  });
  handle('projects:hide', (p: unknown) => {
    hideProject(str(p));
    invalidate();
  });
  handle('projects:openFolder', async () => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { title: 'Open folder', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    pinProject(r.filePaths[0]);
    invalidate();
    return path.resolve(r.filePaths[0]);
  });

  handle('pty:spawn', (req: SpawnRequest): SpawnResult => {
    if (!req || !KINDS.has(req.kind)) throw new Error('bad tab kind');
    const cwd = dir(req.cwd);
    const resumeId = req.kind === 'shell' ? undefined : sessionId(req.resumeId);
    const prompt = req.kind === 'shell' ? undefined : optStr(req.prompt, 100000);
    const args = req.kind === 'claude' && Array.isArray(req.args) ? keepClaudeFlags(req.args.filter((a): a is string => typeof a === 'string')).slice(0, 40) : undefined;
    if (req.kind !== 'shell') autoConnectMemory(req.kind, req.project, cwd);
    const r = ptys.spawn({ kind: req.kind, cwd, resumeId, prompt, args }, int(req.cols, 2, 1000), int(req.rows, 1, 500));
    invalidate();
    return { ...r, kind: req.kind, cwd };
  });
  handle('pty:restart', (id: unknown, cols: unknown, rows: unknown): SpawnResult | null => {
    const t = tabId(id);
    const r = ptys.restart(t, int(cols, 2, 1000), int(rows, 1, 500));
    const info = ptys.info(t);
    return r && info ? { tabId: t, kind: info.kind, cwd: info.cwd, ...r } : null;
  });
  handle('pty:kill', (id: unknown) => {
    if (typeof id === 'number' && ptys.has(id)) {
      ptys.kill(id);
      lastState.delete(id);
      updateBadge();
    }
  });
  ipcMain.on('tab:active', (e, id: unknown) => {
    if (!win || e.sender !== win.webContents) return;
    activeTab = typeof id === 'number' && Number.isSafeInteger(id) ? id : 0;
  });
  handle('pty:session', (id: unknown) => {
    const t = tabId(id);
    return ptys.discoverCodexSession(t);
  });
  ipcMain.on('pty:write', (e, id: unknown, data: unknown) => {
    if (!win || e.sender !== win.webContents) return;
    if (typeof id !== 'number' || typeof data !== 'string' || data.length > 4 * 1024 * 1024) return;
    ptys.write(id, data);
  });
  ipcMain.on('win:progress', (e, value: unknown, mode: unknown) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    const modes = ['none', 'normal', 'error', 'indeterminate', 'paused'] as const;
    const m = modes.find((x) => x === mode) || 'none';
    const v = typeof value === 'number' && Number.isFinite(value) ? Math.min(1, value) : -1;
    win.setProgressBar(m === 'none' ? -1 : m === 'indeterminate' ? 2 : Math.max(0, v), { mode: m });
  });
  ipcMain.on('pty:ack', (e, id: unknown, chars: unknown) => {
    if (!win || e.sender !== win.webContents) return;
    if (typeof id !== 'number' || typeof chars !== 'number' || !Number.isFinite(chars)) return;
    ptys.ack(id, chars);
  });
  ipcMain.on('pty:resize', (e, id: unknown, cols: unknown, rows: unknown) => {
    if (!win || e.sender !== win.webContents) return;
    if (typeof id !== 'number' || typeof cols !== 'number' || typeof rows !== 'number') return;
    ptys.resize(id, cols, rows);
  });

  handle('handoff', (id: unknown, reason: unknown): HandoffResult => {
    const t = tabId(id);
    const info = ptys.info(t)!;
    if (info.kind === 'shell') throw new Error('Hand off works from a Claude or Codex tab.');
    const from = info.kind;
    const to = otherAgent(from);
    const sid = info.kind === 'codex' ? ptys.discoverCodexSession(t) : info.sessionId;
    const found = sid ? findSession(sid) : null;
    const h = createHandoff({
      from,
      to,
      project: info.cwd,
      session: found || undefined,
      reason: optStr(reason, 500),
    });
    invalidate();
    return { from, to, cwd: info.cwd, prompt: h.prompt, relPath: h.relPath, file: h.file, sessionId: h.session?.id };
  });
  handle('usage', () => computeUsage());
  handle('usage:history', (opts: unknown): UsageHistory => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as { days?: unknown };
    const days = o.days != null ? int(o.days, 1, 90) : 14;
    return cached(`usage:history:${days}`, 15000, () => usageHistory({ days }));
  });

  // Isolated worktree sessions: one git worktree (and branch) per task.
  handle('worktree:create', async (req: unknown): Promise<WorktreeCreateResult> => {
    const r = (req || {}) as { repo?: unknown; name?: unknown };
    const repo = dir(r.repo);
    const name = str(r.name, 200).trim();
    if (!name) throw new Error('Give the task a short name.');
    const w = await worktreeAdd(repo, name, { setup: loadSettings().worktreeSetup });
    invalidate();
    return { path: w.path, name: w.name, branch: w.branch, repo: w.repo, copied: w.copied, setup: w.setup };
  });
  handle('worktree:list', (repo: unknown): WorktreeView[] => {
    const list = worktreeList(dir(repo));
    const main = list[0]?.path;
    return list.map((w) => {
      let changes: number | undefined;
      if (w.baton && fs.existsSync(w.path)) {
        try {
          changes = worktreeWork(w.path, main).length;
        } catch {
          /* unreadable: leave unknown */
        }
      }
      return { ...w, changes };
    });
  });
  handle('worktree:remove', (req: unknown) => {
    const r = (req || {}) as { path?: unknown; force?: unknown };
    try {
      const out = worktreeRemove(str(r.path), { force: r.force === true });
      invalidate();
      return out;
    } catch (e) {
      if (e instanceof WorktreeDirtyError) throw new Error(e.message);
      throw e;
    }
  });
  handle('inbox:list', () => readInbox());
  handle('inbox:done', (id: unknown) => {
    const ok = dismissMessage(str(id, 64));
    pollInbox(true);
    return ok;
  });

  handle('memory:get', (project: unknown): MemoryView => {
    const p = optStr(project);
    const hasProject = !!p && fs.existsSync(p);
    return {
      project: hasProject ? p : undefined,
      projectEntries: hasProject ? readMemory('project', p) : [],
      globalEntries: readMemory('global'),
      linked: hasProject ? isLinked(p!) : false,
      projectFile: hasProject ? projectMemoryFile(p!) : undefined,
      globalFile: globalMemoryFile(),
    };
  });
  handle('memory:add', (sc: unknown, text: unknown, project: unknown) => {
    const s = scope(sc);
    const t = str(text, 4000).trim();
    if (!t) return;
    addMemory({ scope: s, project: s === 'project' ? dir(project) : undefined, text: t, by: 'user' });
  });
  handle('memory:remove', (sc: unknown, id: unknown, project: unknown) => {
    const s = scope(sc);
    removeMemory(s, str(id, 64), s === 'project' ? dir(project) : undefined);
  });
  handle('memory:link', (project: unknown) => {
    const p = dir(project);
    linkMemory(p);
    noteLinked(p);
  });
  handle('memory:unlink', (project: unknown) => {
    unlinkMemory(dir(project));
  });
  handle('memory:status', (projects: unknown): MemoryStatus => memoryStatus(projects));
  handle('memory:connect', (project: unknown): MemoryConnectResult => {
    const notes: string[] = [];
    const before = agentStatus(true);
    const missing = (['claude', 'codex'] as const).filter((k) => before[k].installed && !before[k].connected);
    if (!SMOKE) {
      for (const k of missing) {
        for (const step of registerMemoryServer({ only: k })) {
          if (!step.done) notes.push(`${step.agent === 'claude' ? 'Claude Code' : 'Codex'}: ${step.note || 'could not add the memory server'}`);
        }
      }
    } else smokeConnected = true;
    const p = optStr(project);
    if (p) {
      const d = dir(p);
      linkMemory(d);
      noteLinked(d);
    }
    agentCache = null;
    return { status: memoryStatus(p ? [p] : []), notes };
  });

  handle('settings:get', () => loadSettings());
  handle('settings:save', (patch: unknown) => {
    const next = saveSettings(cleanSettings(patch));
    registerQuickKey(next.quickTerminalKey);
    invalidate();
    pollUsage();
    return next;
  });
  handle('settings:open', async () => {
    const f = settingsFile();
    if (!fs.existsSync(f)) saveSettings({});
    await shell.openPath(f);
  });
  handle('open:path', async (p: unknown) => {
    const target = path.resolve(str(p));
    const st = fs.statSync(target);
    // Folders and plain text only: never hand the OS something it might execute.
    if (st.isDirectory() || /\.(md|json|txt)$/i.test(target)) await shell.openPath(target);
    else throw new Error('Only folders and text files can be opened.');
  });

  ipcMain.on('state:tabs', (e, tabs: unknown) => {
    if (!win || e.sender !== win.webContents || !Array.isArray(tabs)) return;
    lastTabs = tabs
      .slice(0, 50)
      .map((t) => cleanSavedTab(t, { cleanArgs: keepClaudeFlags }))
      .filter((t): t is SavedTab => !!t);
  });
  handle('clipboard:read', () => clipboard.readText());
  handle('clipboard:write', (text: unknown) => clipboard.writeText(str(text, 16 * 1024 * 1024)));
  ipcMain.on('window:reload', (e) => {
    if (win && e.sender === win.webContents) {
      persistTabs();
      ptys.killAll();
      lastState.clear();
      updateBadge();
      win.webContents.reload();
    }
  });
}

function sameDir(a: string, b: string): boolean {
  return projectKey(path.resolve(a)) === projectKey(path.resolve(b));
}

function cleanSettings(raw: unknown): Partial<Settings> {
  if (!raw || typeof raw !== 'object') throw new Error('bad settings');
  const r = raw as Record<string, unknown>;
  const out: Partial<Settings> = {};
  const strings = ['shell', 'claudeCommand', 'codexCommand', 'fontFamily', 'worktreeSetup'] as const;
  for (const k of strings) if (typeof r[k] === 'string') (out as any)[k] = (r[k] as string).slice(0, 1000);
  const nums: [keyof Settings, number, number][] = [
    ['codexHandoffPercent', 1, 100],
    ['claudeHandoffPercent', 1, 100],
    ['claudeTokenBudget', 0, 1e12],
    ['fontSize', 8, 40],
  ];
  for (const [k, lo, hi] of nums) if (typeof r[k] === 'number' && Number.isFinite(r[k])) (out as any)[k] = Math.min(hi, Math.max(lo, r[k] as number));
  for (const k of ['claudeArgs', 'codexArgs', 'projectRoots'] as const) {
    if (Array.isArray(r[k])) (out as any)[k] = (r[k] as unknown[]).filter((x) => typeof x === 'string' && x.length < 2000).slice(0, 100);
  }
  if (r.handoffMode === 'off' || r.handoffMode === 'ask' || r.handoffMode === 'auto') out.handoffMode = r.handoffMode;
  if (typeof r.restoreTabs === 'boolean') out.restoreTabs = r.restoreTabs;
  if (typeof r.showLogo === 'boolean') out.showLogo = r.showLogo;
  if (typeof r.agentInShell === 'boolean') out.agentInShell = r.agentInShell;
  if (r.notify === 'unfocused' || r.notify === 'always' || r.notify === 'off') out.notify = r.notify;
  if (typeof r.gpu === 'boolean') out.gpu = r.gpu;
  if (typeof r.quickTerminalKey === 'string' && (r.quickTerminalKey === '' || isAccelerator(r.quickTerminalKey))) {
    out.quickTerminalKey = r.quickTerminalKey;
  }
  return out;
}

// ---------- quick terminal hotkey ----------

let quickKey = '';

/** Ghostty's quick terminal, Windows style: one global hotkey brings Baton to the front from
 *  anywhere and sends it away again. Returns false if another app already holds the key. */
function registerQuickKey(key: string): boolean {
  if (key === quickKey) return true;
  if (quickKey) globalShortcut.unregister(quickKey);
  quickKey = '';
  if (!key || !isAccelerator(key)) return true;
  try {
    if (!globalShortcut.register(key, toggleQuick)) return false;
  } catch {
    return false;
  }
  quickKey = key;
  return true;
}

function toggleQuick() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible() && win.isFocused() && !win.isMinimized()) {
    if (process.platform === 'darwin') app.hide();
    else win.minimize();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------- smoke test ----------

function runSmoke() {
  const shot = process.env.BATON_SMOKE_SHOT || path.join(process.cwd(), 'baton-smoke.png');
  const wait = Number(process.env.BATON_SMOKE_WAIT || 4500);
  win!.webContents.once('did-finish-load', () => {
    // BATON_SMOKE_RECORD=<dir> saves a frame every 80 ms, for recordings of animations.
    const rec = process.env.BATON_SMOKE_RECORD;
    if (rec) {
      fs.mkdirSync(rec, { recursive: true });
      let n = 0;
      const grab = async () => {
        if (!win || win.isDestroyed() || n >= 80) return;
        try {
          const img = await win.webContents.capturePage();
          if (!img.isEmpty()) fs.writeFileSync(path.join(rec, `f${String(n++).padStart(3, '0')}.png`), img.toPNG());
        } catch (e) {
          console.log(`[smoke] frame failed: ${(e as Error).message}`);
        }
        setTimeout(grab, 80);
      };
      grab();
    }
    setTimeout(async () => {
      try {
        const img = await win!.webContents.capturePage();
        fs.writeFileSync(shot, img.toPNG());
        console.log(`[smoke] screenshot: ${shot} (${img.getSize().width}x${img.getSize().height})`);
      } catch (e) {
        console.log(`[smoke] capture failed: ${(e as Error).message}`);
      }
      console.log(`[smoke] shell tab output seen: ${smokeSawOutput ? 'yes' : 'no'}`);
      console.log(`[smoke] renderer console errors/warnings: ${consoleErrors.length}`);
      for (const c of consoleErrors) console.log(`  ${c}`);
      ptys.killAll();
      app.exit(smokeSawOutput && !consoleErrors.some((c) => c.startsWith('[error]')) ? 0 : 1);
    }, wait);
  });
}

// ---------- app lifecycle ----------

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  // Windows shows notifications only for an app with an id (the installer sets the same one).
  if (process.platform === 'win32') app.setAppUserModelId('dev.baton.terminal');

  app.whenReady().then(() => {
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
    } else {
      // No menu: its default accelerators (Ctrl+W, Ctrl+R) would fight the terminal for keys.
      Menu.setApplicationMenu(null);
    }
    registerIpc();
    createWindow();
    if (!SMOKE) registerQuickKey(loadSettings().quickTerminalKey);
    if (SMOKE) runSmoke();
    usageTimer = setInterval(pollUsage, 30000);
    setTimeout(pollUsage, 1500);
    inboxTimer = setInterval(() => pollInbox(), 1500);
  });

  app.on('before-quit', () => {
    persistTabs();
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {
    if (usageTimer) clearInterval(usageTimer);
    if (inboxTimer) clearInterval(inboxTimer);
    ptys.killAll();
    app.quit();
  });
}
