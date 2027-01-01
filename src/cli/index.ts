import path from 'node:path';
import { spawn } from 'node:child_process';
import { listProjects, pinProject } from '../core/projects';
import { findSession, listSessions } from '../core/sessions';
import { addMemory, isLinked, linkMemory, projectMemoryFile, globalMemoryFile, readMemory, removeMemory, searchMemory, unlinkMemory } from '../core/memory';
import { allUsage, otherAgent, type AgentUsage } from '../core/usage';
import { createHandoff, latestSession, AGENT_NAME } from '../core/handoff';
import { editCheckCounts } from '../core/edits';
import { agentArgv, displayCommand, newSessionId, spawnSpec, type LaunchRequest } from '../core/launch';
import { loadSettings, settingsFile } from '../core/settings';
import { fmtAgo, truncate } from '../core/util';
import type { AgentKind, TabKind } from '../core/types';
import { runMcpServer } from '../mcp/server';
import { setupAgents } from './setup';
import { handleClaudeHook, readStdin } from '../core/live';
import { mainWorktree, worktreeAdd, worktreeList, worktreeRemove, WorktreeDirtyError, WORKTREES_DIR } from '../core/git';
import { readInbox, takeInbox, tell, type InboxMessage } from '../core/inbox';
import { runAsk } from '../core/ask';

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c('2');
const bold = c('1');
const orange = c('38;5;209');
const green = c('38;5;111');
const red = c('31');
const badge = (a: AgentKind) => (a === 'claude' ? orange('CC') : green('CX'));

interface Parsed {
  _: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): Parsed {
  const out: Parsed = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) out.flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && VALUE_FLAGS.has(k)) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else if (/^-[a-z]$/i.test(a)) {
      const k = SHORT[a[1]] || a[1];
      if (VALUE_FLAGS.has(k) && i + 1 < argv.length) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}
const VALUE_FLAGS = new Set(['agent', 'limit', 'from', 'to', 'reason', 'tag', 'project', 'scope', 'by', 'timeout']);
const SHORT: Record<string, string> = { n: 'limit', a: 'agent', g: 'global', p: 'project', j: 'json' };

const HELP = `${bold('baton')}: one terminal for Claude Code and Codex

${bold('App')}
  baton                      open the Baton desktop app
${bold('Projects and sessions')}
  baton projects             list projects (folders any agent has worked in, plus pinned ones)
  baton pin [dir]            pin a folder as a project
  baton sessions [dir]       list sessions for a project (default: this folder). --all for every project, -a claude|codex, -n 20
  baton resume <id>          resume a Claude or Codex session by id (a unique prefix is enough), in its own folder
  baton last [claude|codex]  resume the newest session in this folder
  baton new claude|codex|shell [dir] [prompt...]
${bold('Shared memory')} (one memory, read by both agents)
  baton memory               show project + global memory
  baton memory add <text>    add a fact (--global for every project, --tag x)
  baton memory rm <id>       remove a fact
  baton memory search <q>
  baton memory link          add a short block to CLAUDE.md and AGENTS.md so both agents load it
  baton memory unlink
${bold('Usage and handoff')}
  baton usage                how much of each agent's usage window is gone (exact for Codex, estimated for Claude)
  baton handoff [--from claude] [--reason ...] [--no-start] [--offer]
                             write a handoff brief and start the other agent on it
                             (--offer: inside Baton, also offer it on a tab with a button)
${bold('Talking between agents')} (the slash commands use these)
  baton ask claude|codex <question>
                             run the other agent once in this folder, read-only, and print
                             its answer (uses that agent's usage). --timeout 8 (minutes), --stdin
  baton tell claude|codex <message>
                             leave a message for that agent's Baton tab in this folder
  baton inbox [claude|codex] print and clear messages left for an agent here (--all, --keep)
${bold('Parallel work')} (one git worktree and branch per task, under .baton/worktrees)
  baton worktree new <name> [--agent claude|codex]
                             make an isolated worktree on branch baton/<name> and start the agent there
  baton worktree list        list this repo's worktrees
  baton worktree rm <name> [--force]
                             remove a worktree folder (keeps its branch; refuses uncommitted work without --force)
${bold('Agent integration')}
  baton setup [--dry-run]    register Baton's memory server with Claude Code and Codex,
                             install the hook that brings Claude back in the same tab, and
                             add the slash commands (/ask-codex, /prompts:ask-claude, ...)
  baton mcp                  run the MCP server on stdio (agents start this themselves)

Add --json to projects, sessions, memory, usage and inbox for machine-readable output.`;

function agentArg(v: string | undefined, usage: string): AgentKind {
  if (v === 'claude' || v === 'codex') return v;
  throw new Error(usage);
}

function fromArg(v: unknown, to: AgentKind): AgentKind | 'user' {
  if (v === 'claude' || v === 'codex' || v === 'user') return v;
  return otherAgent(to);
}

export function formatInbox(m: InboxMessage, showFolder = false): string {
  const from = m.from === 'user' ? 'You' : AGENT_NAME[m.from];
  const head = `${bold(`From ${from}`)} to ${AGENT_NAME[m.to]}  ${dim(fmtAgo(Date.parse(m.at)))}${showFolder ? dim('  ' + m.cwd) : ''}`;
  const body = m.kind === 'handoff' && m.prompt ? `${m.text}\n${m.prompt}` : m.text;
  return `${head}\n${body.replace(/^/gm, '  ')}\n`;
}

function print(o: unknown, json: boolean, human: () => void) {
  if (json) console.log(JSON.stringify(o, null, 2));
  else human();
}

function bar(u: AgentUsage): string {
  if (u.percent == null) return dim('[ no estimate ]');
  const w = 20;
  const n = Math.round((Math.min(100, u.percent) / 100) * w);
  const fill = '#'.repeat(n) + '-'.repeat(w - n);
  const col = u.percent >= 90 ? red : u.percent >= 70 ? orange : green;
  return `[${col(fill)}] ${Math.round(u.percent)}%`;
}

/** Run a command in this terminal, attached to the user's keyboard. */
export function runAttached(req: LaunchRequest): Promise<number> {
  const s = loadSettings();
  const argv = agentArgv(req, s);
  const spec = spawnSpec(argv);
  if (!spec.found) {
    console.error(red(`Couldn't find \`${argv.command}\` on PATH.`) + ` Install it or set ${req.kind}Command in ${settingsFile()}.`);
    return Promise.resolve(127);
  }
  console.error(dim(`> ${displayCommand(argv)}   (in ${req.cwd})`));
  const verbatim = typeof spec.args === 'string';
  const child = spawn(spec.file, verbatim ? [spec.args as string] : (spec.args as string[]), {
    cwd: req.cwd,
    stdio: 'inherit',
    windowsVerbatimArguments: verbatim,
    env: { ...process.env, BATON: '1', BATON_TAB_KIND: req.kind },
  });
  return new Promise((resolve) => {
    child.on('exit', (code) => resolve(code ?? 0));
    child.on('error', (e) => {
      console.error(red(e.message));
      resolve(1);
    });
  });
}

async function launchApp(): Promise<number> {
  let electronPath: string;
  try {
    electronPath = require('electron') as unknown as string;
  } catch {
    console.error('The desktop app needs Electron. Run `npm install` in the Baton folder, or use the installer from GitHub Releases.');
    return 1;
  }
  const root = path.resolve(__dirname, '..', '..', '..');
  const child = spawn(electronPath, [root], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const p = parseArgs(argv);
  const json = !!p.flags.json;
  const [cmd, ...rest] = p._;
  const cwd = path.resolve(String(p.flags.project || process.cwd()));

  switch (cmd) {
    case undefined:
    case 'app':
      if (p.flags.help || p.flags.h) {
        console.log(HELP);
        return 0;
      }
      return launchApp();
    case 'help':
      console.log(HELP);
      return 0;

    case 'projects': {
      const list = listProjects();
      print(list, json, () => {
        if (!list.length) console.log('No projects yet. Run an agent in a folder, or `baton pin <dir>`.');
        for (const pr of list) {
          const counts = `${orange(String(pr.claudeSessions))} claude, ${green(String(pr.codexSessions))} codex`;
          console.log(`${pr.pinned ? '*' : ' '} ${bold(pr.name.padEnd(28))} ${counts.padEnd(tty ? 50 : 24)} ${dim(pr.lastActive ? fmtAgo(pr.lastActive) : '')}  ${dim(pr.path)}`);
        }
      });
      return 0;
    }

    case 'pin': {
      const dir = path.resolve(rest[0] || cwd);
      pinProject(dir);
      console.log(`Pinned ${dir}`);
      return 0;
    }

    case 'sessions':
    case 'ls': {
      const project = p.flags.all ? undefined : path.resolve(rest[0] || cwd);
      const agent = p.flags.agent === 'claude' || p.flags.agent === 'codex' ? (p.flags.agent as AgentKind) : undefined;
      const list = listSessions({ project, agent, limit: Number(p.flags.limit) || 20, search: rest[1] });
      print(list, json, () => {
        if (!list.length) console.log(`No sessions${project ? ` in ${project}` : ''}. Try --all.`);
        for (const s of list) {
          const where = project ? '' : dim('  ' + path.basename(s.cwd));
          console.log(`${badge(s.agent)} ${s.id.slice(0, 8)}  ${truncate(s.title, 70).padEnd(70)} ${dim(fmtAgo(s.updatedAt).padStart(8))}${s.gitBranch ? dim('  ' + s.gitBranch) : ''}${where}`);
        }
        if (list.length) console.log(dim('\nResume with: baton resume <id>'));
      });
      return 0;
    }

    case 'resume': {
      if (!rest[0]) throw new Error('Usage: baton resume <session id or prefix>');
      const s = findSession(rest[0]);
      if (!s) throw new Error(`No unique session matches "${rest[0]}". Run \`baton sessions --all\`.`);
      return runAttached({ kind: s.agent, cwd: s.cwd, resumeId: s.id });
    }

    case 'last': {
      const agent = rest[0] === 'claude' || rest[0] === 'codex' ? (rest[0] as AgentKind) : undefined;
      const s = listSessions({ project: cwd, agent, limit: 1 })[0];
      if (!s) throw new Error(`No ${agent ? AGENT_NAME[agent] + ' ' : ''}sessions in ${cwd}.`);
      return runAttached({ kind: s.agent, cwd: s.cwd, resumeId: s.id });
    }

    case 'new': {
      const kind = rest[0] as TabKind;
      if (!['claude', 'codex', 'shell'].includes(kind)) throw new Error('Usage: baton new claude|codex|shell [dir] [prompt...]');
      const dir = rest[1] ? path.resolve(rest[1]) : cwd;
      const prompt = rest.slice(2).join(' ') || undefined;
      return runAttached({ kind, cwd: dir, prompt, sessionId: kind === 'claude' ? newSessionId() : undefined });
    }

    case 'memory':
    case 'mem': {
      const sub = rest[0] || 'list';
      const scope = p.flags.global ? 'global' : 'project';
      if (sub === 'list' || sub === 'show') {
        const proj = readMemory('project', cwd);
        const glob = readMemory('global');
        print({ project: proj, global: glob, linked: isLinked(cwd) }, json, () => {
          console.log(bold(`Project memory`) + dim(`  ${projectMemoryFile(cwd)}${isLinked(cwd) ? '  (linked to CLAUDE.md + AGENTS.md)' : ''}`));
          if (!proj.length) console.log(dim('  (empty)'));
          for (const e of proj) console.log(`  ${dim(e.id)}  ${e.text}${e.by ? dim('  by ' + e.by) : ''}`);
          console.log(bold('\nGlobal memory') + dim(`  ${globalMemoryFile()}`));
          if (!glob.length) console.log(dim('  (empty)'));
          for (const e of glob) console.log(`  ${dim(e.id)}  ${e.text}${e.by ? dim('  by ' + e.by) : ''}`);
        });
        return 0;
      }
      if (sub === 'add') {
        const text = rest.slice(1).join(' ');
        const tags = typeof p.flags.tag === 'string' ? p.flags.tag.split(',') : [];
        const by = typeof p.flags.by === 'string' ? p.flags.by : 'user';
        const e = addMemory({ scope, project: cwd, text, by, tags });
        console.log(`Saved ${dim(e.id)} to ${scope} memory.`);
        return 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const ok = removeMemory(scope, rest[1] || '', cwd);
        console.log(ok ? 'Removed.' : `No ${scope} memory entry with id ${rest[1]}.`);
        return ok ? 0 : 1;
      }
      if (sub === 'search') {
        const hits = searchMemory(rest.slice(1).join(' '), cwd);
        print(hits, json, () => hits.forEach((e) => console.log(`${dim(e.scope.padEnd(7))} ${dim(e.id)}  ${e.text}`)));
        return 0;
      }
      if (sub === 'link') {
        const r = linkMemory(cwd);
        console.log(`Linked shared memory into ${r.claudeMd} and ${r.agentsMd}.`);
        return 0;
      }
      if (sub === 'unlink') {
        unlinkMemory(cwd);
        console.log('Removed the Baton block from CLAUDE.md and AGENTS.md.');
        return 0;
      }
      if (sub === 'path') {
        console.log(scope === 'global' ? globalMemoryFile() : projectMemoryFile(cwd));
        return 0;
      }
      throw new Error(`Unknown memory command "${sub}". See \`baton help\`.`);
    }

    case 'usage': {
      const u = allUsage();
      print(u, json, () => {
        for (const x of [u.claude, u.codex]) {
          const name = x.agent === 'claude' ? orange('Claude Code') : green('Codex      ');
          const reset = x.resetsAt ? dim(` resets ${new Date(x.resetsAt).toLocaleTimeString()}`) : '';
          console.log(`${name} ${bar(x)} ${x.exact ? dim('(reported)') : dim('(estimate)')}${reset}`);
          console.log(dim(`            ${x.detail}`));
        }
      });
      return 0;
    }

    case 'handoff': {
      let from = p.flags.from as AgentKind | undefined;
      if (from !== 'claude' && from !== 'codex') {
        // Default: hand off from whichever agent worked here most recently.
        const newest = listSessions({ project: cwd, limit: 1 })[0];
        from = newest ? newest.agent : 'claude';
      }
      const to = (p.flags.to === 'claude' || p.flags.to === 'codex' ? p.flags.to : otherAgent(from)) as AgentKind;
      const h = createHandoff({ from, to, project: cwd, session: latestSession(from, cwd), reason: typeof p.flags.reason === 'string' ? p.flags.reason : undefined });
      console.log(`Handoff brief written to ${bold(h.relPath)}${h.session ? dim(` (from ${AGENT_NAME[from]} session ${h.session.id.slice(0, 8)})`) : ''}`);
      if (h.edits.length) console.log(dim(`Its edits, checked against the disk: ${editCheckCounts(h.edits)} (details in the brief)`));
      if (p.flags['no-start']) {
        console.log(`Start ${AGENT_NAME[to]} with:\n  ${displayCommand(agentArgv({ kind: to, cwd, prompt: h.prompt }, loadSettings()))}`);
        if (p.flags.offer && process.env.BATON === '1') {
          // Running in a Baton tab: the app offers a button to open the other agent on the brief.
          tell({ to, from, kind: 'handoff', cwd, text: `${AGENT_NAME[from]} wrote a handoff brief for ${AGENT_NAME[to]}: ${h.relPath}`, brief: h.relPath, briefFile: h.file, prompt: h.prompt });
          console.log(`Baton will offer to open ${AGENT_NAME[to]} with the brief.`);
        }
        return 0;
      }
      return runAttached({ kind: to, cwd, prompt: h.prompt, sessionId: to === 'claude' ? newSessionId() : undefined });
    }

    case 'worktree':
    case 'wt': {
      const sub = rest[0] || 'list';
      if (sub === 'new' || sub === 'add') {
        const name = rest.slice(1).join(' ').trim();
        if (!name) throw new Error('Usage: baton worktree new <name> [--agent claude|codex]');
        const agent = p.flags.agent;
        if (agent !== undefined && agent !== 'claude' && agent !== 'codex') throw new Error('--agent must be claude or codex.');
        const setup = loadSettings().worktreeSetup;
        if (setup) console.error(dim(`> ${setup}   (setup, from worktreeSetup)`));
        const w = await worktreeAdd(cwd, name, { setup, setupInherit: true });
        if (json) {
          console.log(JSON.stringify(w, null, 2));
        } else {
          console.log(`Made ${bold(w.name)} on branch ${bold(w.branch)}`);
          console.log(dim(`  ${w.path}`));
          if (w.copied.length) console.log(dim(`  copied from .worktreeinclude: ${w.copied.join(', ')}`));
          if (w.setup && !w.setup.ok) console.log(red(`  setup command failed (exit ${w.setup.code ?? '?'}); the worktree is ready anyway`));
        }
        if (agent === 'claude' || agent === 'codex') return runAttached({ kind: agent, cwd: w.path, sessionId: agent === 'claude' ? newSessionId() : undefined });
        if (!json) console.log(dim(`\nStart an agent there with: baton new claude ${w.path}`));
        return 0;
      }
      if (sub === 'list' || sub === 'ls') {
        const list = worktreeList(cwd);
        print(list, json, () => {
          for (const w of list) {
            const tag = w.main ? dim('main ') : w.baton ? orange('baton') : dim('other');
            const label = w.main ? path.basename(w.path) : w.name || path.basename(w.path);
            console.log(`${tag} ${bold(label.padEnd(28))} ${(w.branch || (w.detached ? '(detached)' : '')).padEnd(30)} ${dim(w.path)}`);
          }
          if (list.length <= 1) console.log(dim('\nNo extra worktrees. Make one with: baton worktree new <name>'));
        });
        return 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const arg = rest[1];
        if (!arg) throw new Error('Usage: baton worktree rm <name> [--force]');
        const byName = path.join(mainWorktree(cwd), WORKTREES_DIR, arg);
        const target = /[\\/]/.test(arg) ? path.resolve(arg) : byName;
        try {
          const r = worktreeRemove(target, { force: !!p.flags.force });
          console.log(`Removed ${r.path}${r.branch ? dim(`  (branch ${r.branch} is kept)`) : ''}`);
          return 0;
        } catch (e) {
          if (e instanceof WorktreeDirtyError) {
            console.error(red(e.message));
            for (const l of e.changes.slice(0, 15)) console.error(dim(`  ${l}`));
            return 1;
          }
          throw e;
        }
      }
      throw new Error(`Unknown worktree command "${sub}". Use new, list or rm.`);
    }

    case 'ask': {
      const to = agentArg(rest[0], 'Usage: baton ask claude|codex <question>');
      let question = rest.slice(1).join(' ');
      if (p.flags.stdin) question = (question ? question + '\n\n' : '') + (await readStdin());
      if (!question.trim()) throw new Error(`Usage: baton ask ${to} <question>`);
      const from = fromArg(p.flags.from, to);
      // Under the 10 minutes an agent's shell tool waits at most, so the answer (or the reason) gets back.
      const minutes = Number(p.flags.timeout) > 0 ? Number(p.flags.timeout) : 8;
      console.error(dim(`Asking ${AGENT_NAME[to]} in ${cwd} (read-only, uses ${AGENT_NAME[to]}'s usage)...`));
      let wrote = false;
      const r = await runAsk({
        to,
        from,
        cwd,
        question,
        settings: loadSettings(),
        timeoutMs: minutes * 60000,
        onOutput: (d) => {
          wrote = true;
          process.stdout.write(d);
        },
      });
      if (wrote && !r.answer.endsWith('\n')) process.stdout.write('\n');
      if (r.code !== 0) {
        console.error(red(`${AGENT_NAME[to]} didn't answer (exit ${r.code}).`));
        if (r.errors.trim()) console.error(r.errors.trim().split('\n').slice(-15).join('\n'));
      } else if (!r.answer.trim()) console.error(dim(`${AGENT_NAME[to]} finished without an answer.`));
      return r.code;
    }

    case 'tell': {
      const to = agentArg(rest[0], 'Usage: baton tell claude|codex <message>');
      let text = rest.slice(1).join(' ');
      if (p.flags.stdin) text = (text ? text + '\n\n' : '') + (await readStdin());
      const m = tell({ to, from: fromArg(p.flags.from, to), cwd, text });
      print(m, json, () => {
        console.log(`Left a message for ${AGENT_NAME[to]} ${dim(m.id)}.`);
        console.log(dim(`Baton shows it on a ${AGENT_NAME[to]} tab in this folder, with a button to send it. Or run \`baton inbox ${to}\` there.`));
      });
      return 0;
    }

    case 'inbox': {
      const agent = rest[0] ? agentArg(rest[0], 'Usage: baton inbox [claude|codex]') : undefined;
      const where = p.flags.all ? undefined : cwd;
      const list = p.flags.keep ? readInbox(agent, where) : takeInbox(agent, where);
      print(list, json, () => {
        if (!list.length) {
          console.log(`No messages${agent ? ` for ${AGENT_NAME[agent]}` : ''}${where ? ' in this folder' : ''}.`);
          return;
        }
        for (const m of list) console.log(formatInbox(m, !where));
      });
      return 0;
    }

    case 'setup': {
      const steps = setupAgents({ dryRun: !!p.flags['dry-run'] });
      for (const s of steps) console.log(`${s.done ? green('ok  ') : dim('--  ')}${s.agent.padEnd(7)} ${s.action}${s.note ? dim('  ' + s.note) : ''}`);
      return steps.every((s) => s.done || s.note === 'dry run') ? 0 : 1;
    }

    case 'hook':
      // Run by Claude Code on its session, prompt, notification and stop events. Must stay silent and never fail the session.
      if (rest[0] === 'claude') {
        try {
          handleClaudeHook(await readStdin());
        } catch {
          /* best effort */
        }
      }
      return 0;

    case 'mcp':
      runMcpServer(typeof p.flags.project === 'string' ? p.flags.project : undefined);
      return new Promise<number>(() => {
        /* runs until stdin closes */
      });

    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      return 2;
  }
}
