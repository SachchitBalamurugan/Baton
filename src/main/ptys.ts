import fs from 'node:fs';
import path from 'node:path';
import { claudeDir } from '../core/paths';
import { listDirs } from '../core/util';
import { LimitWatcher, type LimitMatch } from '../core/detect';
import { agentArgv, displayCommand, newSessionId, spawnSpec, type LaunchRequest } from '../core/launch';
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
}

export interface TabSpec {
  kind: TabKind;
  cwd: string;
  resumeId?: string;
  prompt?: string;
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
  discoverTimers: NodeJS.Timeout[];
  alive: boolean;
}

/** Claude writes <config>/projects/<folder>/<id>.jsonl once the first message is sent. */
function claudeSessionExists(id: string): boolean {
  if (!/^[\w-]+$/.test(id)) return false;
  return listDirs(path.join(claudeDir(), 'projects')).some((d) => fs.existsSync(path.join(d, `${id}.jsonl`)));
}

const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };
const FLUSH_MS = 8;
const MAX_BUFFER = 1 << 20;

export class PtyManager {
  private tabs = new Map<number, Tab>();
  private nextId = 1;

  constructor(private ev: PtyEvents) {}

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
      discoverTimers: [],
      alive: false,
    };
    this.tabs.set(tab.id, tab);
    const r = this.start(tab, { ...spec }, cols, rows);
    return { tabId: tab.id, ...r };
  }

  /** Start the tab's process again; agents resume their session when it is known. */
  restart(tabId: number, cols: number, rows: number): { sessionId?: string; command: string; found: boolean } | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;
    this.stopProcess(tab);
    tab.startedAt = Date.now();
    return this.start(tab, { kind: tab.kind, cwd: tab.cwd, resumeId: tab.sessionId }, cols, rows);
  }

  private start(tab: Tab, spec: TabSpec, cols: number, rows: number): { sessionId?: string; command: string; found: boolean } {
    const settings = loadSettings();
    const req: LaunchRequest = { kind: spec.kind, cwd: spec.cwd, resumeId: spec.resumeId, prompt: spec.prompt };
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
    const sp = spawnSpec(argv);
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
        this.queue(tab, d);
      });
      proc.onExit(({ exitCode }) => {
        if (tab.proc !== proc) return;
        this.flush(tab);
        tab.alive = false;
        tab.proc = null;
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
    if (tab.buf.length > MAX_BUFFER) {
      this.flush(tab);
      return;
    }
    if (!tab.flushTimer) tab.flushTimer = setTimeout(() => this.flush(tab), FLUSH_MS);
  }

  private flush(tab: Tab) {
    if (tab.flushTimer) clearTimeout(tab.flushTimer);
    tab.flushTimer = null;
    if (!tab.buf) return;
    const out = tab.buf;
    tab.buf = '';
    this.ev.data(tab.id, out);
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
    if (t?.proc && t.alive) t.proc.write(data);
  }

  resize(tabId: number, cols: number, rows: number) {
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
    this.tabs.delete(tabId);
  }

  killAll() {
    for (const id of [...this.tabs.keys()]) this.kill(id);
  }
}
