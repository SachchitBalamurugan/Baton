import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { claudeDir, codexDir } from '../core/paths';
import { resolveExecutable } from '../core/launch';
import { readText, writeJson } from '../core/util';
import { installSlashCommands } from './slash';

export interface SetupStep {
  agent: 'claude' | 'codex';
  action: string;
  done: boolean;
  note?: string;
}

/** The command an agent should run to start Baton's MCP server. */
export function mcpCommand(): { command: string; args: string[] } {
  const bin = path.resolve(__dirname, '..', '..', '..', 'bin', 'baton.js');
  return { command: process.execPath.toLowerCase().includes('electron') ? 'node' : process.execPath, args: [bin, 'mcp'] };
}

export function tomlString(s: string): string {
  return JSON.stringify(s); // TOML basic strings use the same escapes as JSON for our purposes
}

export function codexTomlBlock(cmd = mcpCommand()): string {
  return `\n[mcp_servers.baton]\ncommand = ${tomlString(cmd.command)}\nargs = [${cmd.args.map(tomlString).join(', ')}]\n`;
}

/** Register Baton's memory server with Claude Code (user scope) and Codex (config.toml). */
export function setupAgents(opts: { dryRun?: boolean } = {}): SetupStep[] {
  const steps: SetupStep[] = [];
  const cmd = mcpCommand();

  const claude = resolveExecutable('claude');
  if (!claude) {
    steps.push({ agent: 'claude', action: 'skip', done: false, note: 'Claude Code not found on PATH' });
  } else {
    const args = ['mcp', 'add', '--scope', 'user', 'baton', '--', cmd.command, ...cmd.args];
    if (opts.dryRun) steps.push({ agent: 'claude', action: `claude ${args.join(' ')}`, done: false, note: 'dry run' });
    else {
      const isCmd = /\.(cmd|bat)$/i.test(claude);
      const r = spawnSync(claude, args, { encoding: 'utf8', shell: isCmd, windowsHide: true });
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      const already = /already exists/i.test(out);
      steps.push({ agent: 'claude', action: 'claude mcp add --scope user baton', done: r.status === 0 || already, note: already ? 'already registered' : out.split('\n')[0] });
    }
  }

  steps.push(setupClaudeHook(opts));

  const cfg = path.join(codexDir(), 'config.toml');
  const cur = readText(cfg) || '';
  if (/^\s*\[mcp_servers\.baton\]/m.test(cur)) {
    steps.push({ agent: 'codex', action: `edit ${cfg}`, done: true, note: 'already registered' });
  } else if (opts.dryRun) {
    steps.push({ agent: 'codex', action: `append to ${cfg}:${codexTomlBlock(cmd)}`, done: false, note: 'dry run' });
  } else {
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.appendFileSync(cfg, codexTomlBlock(cmd));
    steps.push({ agent: 'codex', action: `added [mcp_servers.baton] to ${cfg}`, done: true });
  }
  steps.push(setupCodexNotifications(opts));
  steps.push(...setupSlashCommands(opts));
  return steps;
}

/**
 * Codex's own settings for terminal notifications, added under [tui] only when you haven't
 * set them: Codex then prints an OSC 9 notification when it wants an approval or finishes a
 * turn, which is how Baton knows a Codex tab needs you.
 */
export function addCodexNotifyConfig(text: string): { next: string; changed: boolean; added: string[] } {
  const lines = text.split(/\r?\n/);
  const nl = /\r\n/.test(text) ? '\r\n' : '\n';
  // `tui = { ... }` or dotted `tui.x = ...` at the top level: the user manages it, leave it alone.
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const top = firstTable < 0 ? lines : lines.slice(0, firstTable);
  const topTui = top.filter((l) => /^\s*tui\s*(=|\.)/.test(l));
  const want: [string, string][] = [
    ['notifications', 'true'],
    ['notification_method', '"osc9"'],
  ];
  const header = lines.findIndex((l) => /^\s*\[\s*tui\s*\]\s*(#.*)?$/.test(l));
  if (topTui.some((l) => /^\s*tui\s*=/.test(l))) return { next: text, changed: false, added: [] };
  const hasTop = (k: string) => topTui.some((l) => new RegExp(`^\\s*tui\\.${k}\\s*=`).test(l));
  let end = lines.length;
  if (header >= 0) {
    end = lines.findIndex((l, i) => i > header && /^\s*\[/.test(l));
    if (end < 0) end = lines.length;
  }
  const section = header >= 0 ? lines.slice(header + 1, end) : [];
  const has = (k: string) => hasTop(k) || section.some((l) => new RegExp(`^\\s*${k}\\s*=`).test(l));
  const missing = want.filter(([k]) => !has(k));
  if (!missing.length) return { next: text, changed: false, added: [] };
  const add = missing.map(([k, v]) => `${k} = ${v}`);
  let next: string;
  if (header < 0 && topTui.length) {
    // TOML won't take a [tui] table after dotted tui.* keys, so add dotted keys next to them.
    const last = lines.lastIndexOf(topTui[topTui.length - 1]);
    const out = [...lines];
    out.splice(last + 1, 0, ...missing.map(([k, v]) => `tui.${k} = ${v}`));
    return { next: out.join(nl), changed: true, added: missing.map(([k, v]) => `tui.${k} = ${v}`) };
  }
  if (header >= 0) {
    const out = [...lines];
    out.splice(header + 1, 0, ...add);
    next = out.join(nl);
  } else {
    const body = text.length && !/\n$/.test(text) ? text + nl : text;
    next = `${body}${body.trim() ? nl : ''}[tui]${nl}${add.join(nl)}${nl}`;
  }
  return { next, changed: true, added: add };
}

export function setupCodexNotifications(opts: { dryRun?: boolean } = {}): SetupStep {
  const cfg = path.join(codexDir(), 'config.toml');
  const cur = readText(cfg) || '';
  const { next, changed, added } = addCodexNotifyConfig(cur);
  if (!changed) return { agent: 'codex', action: `notifications in ${cfg}`, done: true, note: 'already set' };
  if (opts.dryRun) return { agent: 'codex', action: `add to [tui] in ${cfg}: ${added.join(', ')}`, done: false, note: 'dry run' };
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, next);
  return { agent: 'codex', action: `added ${added.join(', ')} to [tui] in ${cfg}`, done: true };
}

/** Slash commands for talking to the other agent (see slash.ts). */
export function setupSlashCommands(opts: { dryRun?: boolean; baton?: string } = {}): SetupStep[] {
  return installSlashCommands(opts).map((s) => {
    const verb = { add: 'write', update: 'update', same: 'command', kept: 'command' }[s.status];
    const note =
      s.status === 'same'
        ? 'already installed'
        : s.status === 'kept'
          ? "that file isn't Baton's or you changed it, so I left it alone"
          : opts.dryRun
            ? 'dry run'
            : undefined;
    const action = s.status === 'add' || s.status === 'update' ? `${opts.dryRun ? verb : verb === 'write' ? 'wrote' : 'updated'} ${s.file} (${s.invoke})` : `${s.invoke} in ${s.file}`;
    return { agent: s.agent, action, done: s.done, note };
  });
}

/** The command Claude Code runs for Baton's session hook. Forward slashes work in every shell Claude uses. */
export function hookCommand(cmd = mcpCommand()): string {
  const q = (a: string) => (/^[\w\-.:/=@+,]+$/.test(a) ? a : JSON.stringify(a));
  return [cmd.command, cmd.args[0], 'hook', 'claude'].map((a) => q(a.replace(/\\/g, '/'))).join(' ');
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string; async?: boolean }[] };

/** Session hooks run in the foreground (Baton needs the session id right away); the status hooks run in the background so they never slow a turn down. */
export const CLAUDE_HOOK_EVENTS: { event: string; async: boolean }[] = [
  { event: 'SessionStart', async: false },
  { event: 'SessionEnd', async: false },
  { event: 'UserPromptSubmit', async: true },
  { event: 'Notification', async: true },
  { event: 'Stop', async: true },
];

/** Add Baton's hooks (session start/end, and the status hooks) to Claude Code's user settings (keeps everything else). */
export function addClaudeHooks(settings: Record<string, unknown>, command: string): { next: Record<string, unknown>; changed: boolean } {
  const hooks = { ...((settings.hooks as Record<string, HookEntry[]>) || {}) };
  let changed = false;
  for (const { event: ev, async } of CLAUDE_HOOK_EVENTS) {
    const list: HookEntry[] = Array.isArray(hooks[ev]) ? [...hooks[ev]] : [];
    const has = list.some((e) => (e.hooks || []).some((x) => typeof x.command === 'string' && /baton/i.test(x.command) && / hook claude\b/.test(x.command)));
    if (!has) {
      list.push({ hooks: [{ type: 'command', command, ...(async ? { async: true } : {}) }] });
      changed = true;
    }
    hooks[ev] = list;
  }
  return { next: { ...settings, hooks }, changed };
}

/** Install the hook that lets Baton bring a Claude session back in the same tab, with its flags. */
export function setupClaudeHook(opts: { dryRun?: boolean } = {}): SetupStep {
  const file = path.join(claudeDir(), 'settings.json');
  const text = readText(file);
  let cur: Record<string, unknown> = {};
  if (text != null && text.trim()) {
    try {
      cur = JSON.parse(text);
    } catch {
      return { agent: 'claude', action: `hook in ${file}`, done: false, note: "couldn't read that file as JSON, so I left it alone" };
    }
  }
  const command = hookCommand();
  const { next, changed } = addClaudeHooks(cur, command);
  if (!changed) return { agent: 'claude', action: `session and status hooks in ${file}`, done: true, note: 'already installed' };
  const events = CLAUDE_HOOK_EVENTS.map((e) => e.event).join(', ');
  if (opts.dryRun) return { agent: 'claude', action: `add ${events} hooks to ${file}: ${command}`, done: false, note: 'dry run' };
  if (text != null && !fs.existsSync(`${file}.baton-backup`)) fs.writeFileSync(`${file}.baton-backup`, text);
  writeJson(file, next);
  return { agent: 'claude', action: `added session and status hooks to ${file}`, done: true };
}
