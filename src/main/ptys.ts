import fs from 'node:fs';
import path from 'node:path';
import { claudeDir } from '../core/paths';
import { listDirs } from '../core/util';
import { LimitWatcher, type LimitMatch } from '../core/detect';
import crypto from 'node:crypto';
import { agentArgv, defaultShell, displayCommand, inShellSpec, newSessionId, spawnSpec, type LaunchRequest } from '../core/launch';
import { readLive, removeLive, type AgentState, type LiveAgent } from '../core/live';
import { classifyCodexNotice, isUserInput, Osc9Parser } from '../core/osc';
import { listSessions } from '../core/sessions';
import { loadSettings } from '../core/settings';
import type { AgentKind, TabKind } from '../core/types';
import { recordClaudeLimitHit } from '../core/usage';

// Loaded lazily so a broken native build shows up as an error in the tab, not a dead app.
type PtyModule = typeof import('@lydell/node-pty');
type IPty = import('@lydell/node-pty').IPty;
let ptyMod: PtyModule | null = null;
function pty(): PtyModule {
  if (!ptyMod) ptyMod = require('@lydell/node-pty') as PtyModule;
  return ptyMod;
}

export interface PtyEvents {
  data(tabId: number, data: string): void;
  exit(tabId: number, code: number): void;
  limit(tabId: number, match: LimitMatch): void;
  session(tabId: number, sessionId: string): void;
  /** What Baton's Claude hook last said about the Claude session in this tab (null = none running). */
  agent(tabId: number, live: { sessionId?: string; cwd?: string; args?: string[]; running: boolean }): void;
  /** The agent in this tab changed state (null = nothing to report, e.g. after you typed). */
  state(tabId: number, s: TabStateInfo): void;
}

export interface TabStateInfo {
  state: AgentState | null;
  /** Which agent reported it. */
  agent: AgentKind;
  cwd: string;
  /** Notification type or Codex's notice, for the alert text. */
  reason?: string;
  note?: string;
}

export interface TabSpec {
  kind: TabKind;
  cwd: string;
  resumeId?: string;
  prompt?: string;
  /** Claude flags to start with (kept from the last run of this session). */
  args?: string[];
}

interface Tab {
  id: number;
  kind: TabKind;
  cwd: string;
  sessionId?: string;
  startedAt: number;
  proc: IPty | null;
  watcher: LimitWatcher | null;
  buf: string;
  flushTimer: NodeJS.Timeout | null;
  /** When output last went to the window, for sending the first chunk after a pause at once. */
  lastFlush: number;
  /** Characters sent to the window that xterm hasn't reported as parsed yet. */
  unacked: number;
  /** The process is paused because the window is behind. */
  paused: boolean;
  pausedAt: number;
  discoverTimers: NodeJS.Timeout[];
  alive: boolean;
  /** Claude flags kept for resume. */
  args?: string[];
  /** Per-run token the Claude hook uses to report back (env BATON_TAB_TOKEN). */
  token: string;
  liveAt: number;
  /** Last state the Claude hook or a Codex OSC 9 notice reported. */
  state: AgentState | null;
  /** Watches Codex output for OSC 9 notifications. */
  osc: Osc9Parser | null;
}

/** Claude writes <config>/projects/<folder>/<id>.jsonl once the first message is sent. */
function claudeSessionExists(id: string): boolean {
  if (!/^[\w-]+$/.test(id)) return false;
  return listDirs(path.join(claudeDir(), 'projects')).some((d) => fs.existsSync(path.join(d, `${id}.jsonl`)));
}

const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };
const FLUSH_MS = 8;
const MAX_BUFFER = 1 << 20;
/** Reads smaller than this go out at once, as in Ghostty's termio (small reads are interactive). */
const SMALL_READ = 1024;
/** Keep only the newest size during a window drag, like Ghostty's 25 ms resize coalescing. */
const RESIZE_MS = 25;
/**
 * Flow control, the way fast terminals keep a flood (cat of a huge log, a runaway build)
 * from burying keystrokes: stop reading from the process when the window is this far
 * behind, and start again once it has caught up to LOW_WATER.
 */
const HIGH_WATER = 4 << 20;
const LOW_WATER = 1 << 20;
/** Resume anyway if the window stops acknowledging (it reloaded or crashed). */
const PAUSE_LIMIT_MS = 3000;

export class PtyManager {
  private tabs = new Map<number, Tab>();
  private nextId = 1;
  private liveTimer: NodeJS.Timeout | null = null;

  constructor(private ev: PtyEvents) {}

  /** Pick up what Baton's Claude hook wrote for each running tab. */
  private pollLive() {
    for (const tab of this.tabs.values()) {
      if (!tab.alive) continue;
      let live: LiveAgent | null = null;
      try {
        live = readLive(tab.token);
      } catch {
        live = null;
      }
      if (!live || live.at <= tab.liveAt) continue;
      tab.liveAt = live.at;
      if (live.event === 'start' && live.args) tab.args = live.args;
      if (tab.kind === 'claude' && live.event === 'start' && live.sessionId && live.sessionId !== tab.sessionId) {
        tab.sessionId = live.sessionId;
        this.ev.session(tab.id, live.sessionId);
      }
      this.ev.agent(tab.id, { sessionId: live.sessionId, cwd: live.cwd, args: live.args ?? tab.args, running: live.event === 'start' });
      const st = live.event === 'start' ? live.state || null : null;
      if (st !== tab.state) this.setState(tab, { state: st, agent: 'claude', cwd: live.cwd || tab.cwd, reason: live.reason, note: live.note });
    }
  }

  private setState(tab: Tab, info: TabStateInfo) {
    tab.state = info.state;
    this.ev.state(tab.id, info);
  }

  /** Current state of every tab that has one. */
  states(): { tabId: number; state: AgentState }[] {
    const out: { tabId: number; state: AgentState }[] = [];
    for (const t of this.tabs.values()) if (t.state) out.push({ tabId: t.id, state: t.state });
    return out;
  }

  private ensureLivePolling() {
    if (this.liveTimer) return;
    this.liveTimer = setInterval(() => this.pollLive(), 1500);
    this.liveTimer.unref?.();
  }

  has(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  info(tabId: number): { kind: TabKind; cwd: string; sessionId?: string; alive: boolean } | null {
    const t = this.tabs.get(tabId);
    return t ? { kind: t.kind, cwd: t.cwd, sessionId: t.sessionId, alive: t.alive } : null;
  }

  liveAgentCount(): number {
    let n = 0;
    for (const t of this.tabs.values()) if (t.alive && t.kind !== 'shell') n++;
    return n;
  }

  spawn(spec: TabSpec, cols: number, rows: number): { tabId: number; sessionId?: string; command: string; found: boolean } {
    const tab: Tab = {
      id: this.nextId++,
      kind: spec.kind,
      cwd: spec.cwd,
      sessionId: spec.resumeId,
      startedAt: Date.now(),
      proc: null,
      watcher: null,
      buf: '',
      flushTimer: null,
      lastFlush: 0,
      unacked: 0,
      paused: false,
      pausedAt: 0,
      discoverTimers: [],
      alive: false,
      args: spec.kind === 'claude' ? spec.args : undefined,
      token: '',
      liveAt: 0,
      state: null,
      osc: null,
    };
    this.tabs.set(tab.id, tab);
    this.ensureLivePolling();
    const r = this.start(tab, { ...spec }, cols, rows);
    return { tabId: tab.id, ...r };
  }

  /** Start the tab's process again; agents resume their session when it is known. */
  restart(tabId: number, cols: number, rows: number): { sessionId?: string; command: string; found: boolean } | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;
    this.stopProcess(tab);
    tab.startedAt = Date.now();
    return this.start(tab, { kind: tab.kind, cwd: tab.cwd, resumeId: tab.sessionId, args: tab.args }, cols, rows);
  }

  private start(tab: Tab, spec: TabSpec, cols: number, rows: number): { sessionId?: string; command: string; found: boolean } {
    const settings = loadSettings();
    const req: LaunchRequest = { kind: spec.kind, cwd: spec.cwd, resumeId: spec.resumeId, prompt: spec.prompt, sessionArgs: spec.kind === 'claude' ? spec.args : undefined };
    if (spec.kind === 'claude' && spec.resumeId && !claudeSessionExists(spec.resumeId)) {
      // Nothing was ever said in that session, so there is nothing to resume: start it fresh under the same id.
      req.resumeId = undefined;
      req.sessionId = spec.resumeId;
    } else if (spec.kind === 'claude' && !spec.resumeId) {
      req.sessionId = newSessionId();
      tab.sessionId = req.sessionId;
    }
    if (spec.kind === 'codex' && !spec.resumeId) tab.sessionId = undefined;
    const argv = agentArgv(req, settings);
    const command = displayCommand(argv);
    let sp = spawnSpec(argv);
    if (sp.found && spec.kind !== 'shell' && settings.agentInShell !== false) {
      // Quitting the agent then leaves you at your shell's prompt in the same folder.
      sp = inShellSpec(argv, defaultShell(settings)) || sp;
    }
    if (!sp.found) {
      const what = spec.kind === 'shell' ? 'the shell' : AGENT_LABEL[spec.kind];
      const key = spec.kind === 'claude' ? 'claudeCommand' : spec.kind === 'codex' ? 'codexCommand' : 'shell';
      const install = spec.kind === 'shell' ? '' : ` Install ${what} or`;
      this.emitNow(
        tab,
        `\r\n\x1b[31mCouldn't find \`${argv.command}\` on PATH.\x1b[0m${install} set ${key} in settings (Ctrl+,).\r\n`,
      );
      tab.alive = false;
      setTimeout(() => this.ev.exit(tab.id, -1), 0);
      return { sessionId: tab.sessionId, command, found: false };
    }
    try {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v != null) env[k] = v;
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.ELECTRON_NO_ATTACH_CONSOLE;
      env.BATON = '1';
      env.BATON_TAB_KIND = spec.kind;
      env.COLORTERM = 'truecolor';
      env.TERM_PROGRAM = 'Baton';
      if (tab.token) removeLive(tab.token);
      tab.token = crypto.randomBytes(16).toString('hex');
      tab.liveAt = 0;
      if (tab.state) this.setState(tab, { state: null, agent: tab.kind === 'codex' ? 'codex' : 'claude', cwd: tab.cwd });
      tab.osc = spec.kind === 'codex' ? new Osc9Parser() : null;
      env.BATON_TAB_TOKEN = tab.token;
      const proc = pty().spawn(sp.file, sp.args, {
        name: 'xterm-256color',
        cols: Math.max(2, cols | 0),
        rows: Math.max(1, rows | 0),
        cwd: spec.cwd,
        env,
        useConpty: process.platform === 'win32' ? true : undefined,
        // Start ConPTY below what is already on screen (the logo, or the last run's output) instead of at the top left.
        conptyInheritCursor: process.platform === 'win32' ? true : undefined,
      } as Parameters<PtyModule['spawn']>[2]);
      tab.proc = proc;
      tab.alive = true;
      tab.watcher =
        spec.kind === 'shell'
          ? null
          : new LimitWatcher(spec.kind, (m) => {
              if (m.agent === 'claude' && m.kind === 'hit') {
                try {
                  recordClaudeLimitHit();
                } catch {
                  /* calibration is best effort */
                }
              }
              this.ev.limit(tab.id, m);
            });
      proc.onData((d) => {
        if (this.tabs.get(tab.id) !== tab || tab.proc !== proc) return;
        tab.watcher?.feed(d);
        if (tab.osc) {
          for (const text of tab.osc.feed(d)) this.setState(tab, { state: classifyCodexNotice(text), agent: 'codex', cwd: tab.cwd, note: text.slice(0, 300) });
        }
        this.queue(tab, d);
      });
      proc.onExit(({ exitCode }) => {
        if (tab.proc !== proc) return;
        this.flush(tab);
        tab.alive = false;
        tab.proc = null;
        if (tab.state) this.setState(tab, { state: null, agent: tab.kind === 'codex' ? 'codex' : 'claude', cwd: tab.cwd });
        this.ev.exit(tab.id, exitCode);
      });
      if (spec.kind === 'codex' && !tab.sessionId) this.scheduleDiscovery(tab);
    } catch (e) {
      tab.alive = false;
      this.emitNow(tab, `\r\n\x1b[31mCouldn't start ${command}: ${(e as Error).message}\x1b[0m\r\n`);
      setTimeout(() => this.ev.exit(tab.id, -1), 0);
      return { sessionId: tab.sessionId, command, found: true };
    }
    return { sessionId: tab.sessionId, command, found: true };
  }

  private emitNow(tab: Tab, s: string) {
    this.queue(tab, s);
    this.flush(tab);
  }

  private queue(tab: Tab, d: string) {
    tab.buf += d;
    // The first output after a quiet spell (usually the echo of a keystroke) goes out at once;
    // only a steady stream waits for the timer, so floods are batched and typing isn't.
    // Small reads are interactive (an echo, a spinner frame, a prompt redraw) and go out at once too,
    // unless one just went out: then they ride the next batch so a flood of tiny reads stays batched.
    const since = Date.now() - tab.lastFlush;
    const small = d.length < SMALL_READ && tab.buf.length < SMALL_READ && since >= 2;
    if (tab.buf.length > MAX_BUFFER || (!tab.flushTimer && (since >= FLUSH_MS || small))) {
      this.flush(tab);
      return;
    }
    if (!tab.flushTimer) tab.flushTimer = setTimeout(() => this.flush(tab), FLUSH_MS);
  }

  /** The window parsed `chars` characters of this tab's output. */
  ack(tabId: number, chars: number) {
    const t = this.tabs.get(tabId);
    if (!t) return;
    t.unacked = Math.max(0, t.unacked - chars);
    if (t.paused && t.unacked <= LOW_WATER) this.resumeReading(t);
  }

  /** The window reloaded: nothing it had queued will be acknowledged. */
  resetFlow() {
    for (const t of this.tabs.values()) {
      t.unacked = 0;
      if (t.paused) this.resumeReading(t);
    }
  }

  private resumeReading(t: Tab) {
    t.paused = false;
    try {
      t.proc?.resume();
    } catch {
      /* process gone */
    }
  }

  private flush(tab: Tab) {
    if (tab.flushTimer) clearTimeout(tab.flushTimer);
    tab.flushTimer = null;
    if (!tab.buf) return;
    const out = tab.buf;
    tab.buf = '';
    tab.lastFlush = Date.now();
    tab.unacked += out.length;
    this.ev.data(tab.id, out);
    if (tab.paused && Date.now() - tab.pausedAt > PAUSE_LIMIT_MS) this.resumeReading(tab);
    else if (!tab.paused && tab.unacked > HIGH_WATER && tab.proc) {
      tab.paused = true;
      tab.pausedAt = Date.now();
      try {
        tab.proc.pause();
      } catch {
        tab.paused = false;
      }
      // If acks never come, don't leave the process stuck.
      setTimeout(() => {
        if (tab.paused && Date.now() - tab.pausedAt >= PAUSE_LIMIT_MS) this.resumeReading(tab);
      }, PAUSE_LIMIT_MS + 50);
    }
  }

  /** Codex picks its own session id; look for the rollout it creates in this folder. */
  private scheduleDiscovery(tab: Tab) {
    for (const t of tab.discoverTimers) clearTimeout(t);
    tab.discoverTimers = [5000, 20000, 60000, 180000].map((ms) =>
      setTimeout(() => {
        if (!tab.sessionId && tab.alive) this.discoverCodexSession(tab.id);
      }, ms),
    );
  }

  discoverCodexSession(tabId: number): string | undefined {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.kind !== 'codex') return tab?.sessionId;
    if (tab.sessionId) return tab.sessionId;
    try {
      const taken = new Set([...this.tabs.values()].filter((t) => t !== tab && t.sessionId).map((t) => t.sessionId));
      const cand = listSessions({ agent: 'codex', project: tab.cwd, limit: 3 }).find(
        (s) => s.createdAt >= tab.startedAt - 2000 && !taken.has(s.id),
      );
      if (cand) {
        tab.sessionId = cand.id;
        for (const t of tab.discoverTimers) clearTimeout(t);
        tab.discoverTimers = [];
        this.ev.session(tab.id, cand.id);
      }
    } catch {
      /* try again later */
    }
    return tab.sessionId;
  }

  write(tabId: number, data: string) {
    const t = this.tabs.get(tabId);
    if (!t?.proc || !t.alive) return;
    // Typing in the tab answers "needs input" and acknowledges "done".
    if ((t.state === 'blocked' || t.state === 'done') && isUserInput(data)) {
      this.setState(t, { state: null, agent: t.kind === 'codex' ? 'codex' : 'claude', cwd: t.cwd });
    }
    t.proc.write(data);
  }

  private resizeTimers = new Map<number, { timer: ReturnType<typeof setTimeout>; cols: number; rows: number }>();

  /** Apply the newest size once the window has held still for RESIZE_MS, so a drag doesn't make
   *  Claude Code or Codex redraw on every pixel. The first resize after a pause goes through at once. */
  resize(tabId: number, cols: number, rows: number) {
    const pending = this.resizeTimers.get(tabId);
    if (pending) {
      pending.cols = cols;
      pending.rows = rows;
      return;
    }
    this.applyResize(tabId, cols, rows);
    const entry = {
      cols,
      rows,
      timer: setTimeout(() => {
        this.resizeTimers.delete(tabId);
        if (entry.cols !== cols || entry.rows !== rows) this.resize(tabId, entry.cols, entry.rows);
      }, RESIZE_MS),
    };
    this.resizeTimers.set(tabId, entry);
  }

  private applyResize(tabId: number, cols: number, rows: number) {
    const t = this.tabs.get(tabId);
    if (!t?.proc || !t.alive) return;
    try {
      t.proc.resize(Math.max(2, cols | 0), Math.max(1, rows | 0));
    } catch {
      /* process may be exiting */
    }
  }

  private stopProcess(tab: Tab) {
    for (const t of tab.discoverTimers) clearTimeout(t);
    tab.discoverTimers = [];
    const p = tab.proc;
    tab.proc = null;
    tab.alive = false;
    tab.watcher = null;
    if (p) {
      try {
        p.kill();
      } catch {
        /* already gone */
      }
    }
  }

  kill(tabId: number) {
    const t = this.tabs.get(tabId);
    if (!t) return;
    this.stopProcess(t);
    if (t.flushTimer) clearTimeout(t.flushTimer);
    if (t.token) removeLive(t.token);
    this.tabs.delete(tabId);
  }

  killAll() {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    for (const id of [...this.tabs.keys()]) this.kill(id);
  }
}
