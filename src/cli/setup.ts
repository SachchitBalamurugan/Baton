import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { codexDir } from '../core/paths';
import { resolveExecutable } from '../core/launch';
import { readText } from '../core/util';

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
  return steps;
}
