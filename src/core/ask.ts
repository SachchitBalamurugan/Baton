import { spawn } from 'node:child_process';
import { AGENT_NAME } from './handoff';
import { renderMemory } from './memory';
import { spawnSpec, type Argv } from './launch';
import type { Settings } from './settings';
import type { AgentKind } from './types';

/** Set in the environment of an agent that `baton ask` started, so it can't ask back in a loop. */
export const ASK_ENV = 'BATON_ASK_DEPTH';

/**
 * The command that runs the other agent once, non-interactively. The question goes in on
 * stdin, not on the command line, so quotes and new lines survive cmd.exe on Windows.
 * Both run read-only: Codex in its read-only sandbox, Claude in plan mode.
 */
export function askArgv(to: AgentKind, s: Pick<Settings, 'claudeCommand' | 'codexCommand'>): Argv {
  if (to === 'codex') {
    return { command: s.codexCommand || 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'] };
  }
  return { command: s.claudeCommand || 'claude', args: ['-p', '--permission-mode', 'plan'] };
}

/** What the other agent is told before the question. */
export function askPrompt(o: { from: AgentKind | 'user'; to: AgentKind; cwd: string; question: string; memory?: string }): string {
  const who = o.from === 'user' ? 'The user' : AGENT_NAME[o.from];
  const memory = o.memory ?? renderMemory(o.cwd);
  return [
    `[Baton ask] ${who} is working in this folder (${o.cwd}) and asked you a question through Baton.`,
    'Answer it directly and briefly, so the answer can be pasted back. Look at the files if you need to, but do not change anything.',
    'Shared memory for this project (from .baton/memory.md and ~/.baton/memory/global.md):',
    '',
    memory,
    '',
    'Question:',
    '',
    o.question.trim(),
    '',
  ].join('\n');
}

export interface AskResult {
  code: number;
  /** The other agent's answer (its stdout). */
  answer: string;
  /** The tail of its stderr, for when it fails. */
  errors: string;
}

/** Run the other agent on one question and collect its answer. */
export function runAsk(o: {
  to: AgentKind;
  from: AgentKind | 'user';
  cwd: string;
  question: string;
  settings: Pick<Settings, 'claudeCommand' | 'codexCommand'>;
  timeoutMs?: number;
  onOutput?: (chunk: string) => void;
}): Promise<AskResult> {
  const depth = Number(process.env[ASK_ENV] || 0);
  if (depth >= 1) {
    return Promise.resolve({ code: 3, answer: '', errors: 'This agent was itself started by `baton ask`, so it cannot ask again (that would loop).' });
  }
  const argv = askArgv(o.to, o.settings);
  const spec = spawnSpec(argv);
  if (!spec.found) {
    const key = o.to === 'claude' ? 'claudeCommand' : 'codexCommand';
    return Promise.resolve({ code: 127, answer: '', errors: `Couldn't find \`${argv.command}\` on PATH. Install ${AGENT_NAME[o.to]} or set ${key} in Baton's settings.` });
  }
  const verbatim = typeof spec.args === 'string';
  const child = spawn(spec.file, verbatim ? [spec.args as string] : (spec.args as string[]), {
    cwd: o.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsVerbatimArguments: verbatim,
    windowsHide: true,
    env: { ...process.env, [ASK_ENV]: String(depth + 1) },
  });
  let answer = '';
  let errors = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    answer += d;
    o.onOutput?.(d);
  });
  child.stderr.on('data', (d: string) => {
    errors = (errors + d).slice(-4000);
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(askPrompt({ from: o.from, to: o.to, cwd: o.cwd, question: o.question }));
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: AskResult) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const timer = o.timeoutMs
      ? setTimeout(() => {
          child.kill();
          finish({ code: 124, answer, errors: `${errors}\nStopped waiting after ${Math.round(o.timeoutMs! / 60000)} minutes.` });
        }, o.timeoutMs)
      : null;
    child.on('error', (e) => finish({ code: 1, answer, errors: e.message }));
    child.on('close', (code) => finish({ code: code ?? 0, answer, errors }));
  });
}
