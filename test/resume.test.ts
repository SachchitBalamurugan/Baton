import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { claudeArgsFromArgv, handleClaudeHook, keepClaudeFlags, mergeClaudeFlags, readLive, splitWindowsCommandLine } from '../src/core/live';
import { agentArgv, inShellSpec } from '../src/core/launch';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { addClaudeHooks } from '../src/cli/setup';
import { makeHome } from './helpers';

test('keeps the flags worth resuming with and drops session choices and prompts', () => {
  assert.deepEqual(
    keepClaudeFlags(['--model', 'opus', '--resume', 'abc', '-p', 'hi there', 'fix the bug', '--dangerously-skip-permissions', '--add-dir', 'a', 'b', '--permission-mode=plan']),
    ['--model', 'opus', '--dangerously-skip-permissions', '--add-dir', 'a', 'b', '--permission-mode', 'plan'],
  );
  assert.deepEqual(keepClaudeFlags(['--continue', '--session-id', 'x', 'hello']), []);
});

test('session flags win over settings flags', () => {
  assert.deepEqual(mergeClaudeFlags(['--model', 'sonnet', '--verbose'], ['--model', 'opus']), ['--verbose', '--model', 'opus']);
  const argv = agentArgv({ kind: 'claude', cwd: '/x', resumeId: 'abc', sessionArgs: ['--model', 'opus'] }, { ...DEFAULT_SETTINGS, claudeArgs: ['--model', 'sonnet'] });
  assert.deepEqual(argv.args, ['--model', 'opus', '--resume', 'abc']);
});

test('finds the Claude arguments in a process command line', () => {
  assert.deepEqual(claudeArgsFromArgv(['/usr/bin/node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', '--model', 'opus']), ['--model', 'opus']);
  assert.deepEqual(claudeArgsFromArgv(['C:\\Users\\me\\.local\\bin\\claude.exe', '--model', 'opus']), ['--model', 'opus']);
  assert.equal(claudeArgsFromArgv(['bash', '-c', 'node hook']), null);
  assert.deepEqual(splitWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" "C:\\a b\\cli.js" --model opus "say \\"hi\\""'), [
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\a b\\cli.js',
    '--model',
    'opus',
    'say "hi"',
  ]);
});

test('the hook records the running session for its tab and does nothing outside Baton', () => {
  const h = makeHome();
  try {
    const token = 'a'.repeat(32);
    const start = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'sess-1', cwd: h.project, source: 'startup' });
    handleClaudeHook(start, {}, () => ['--model', 'opus']);
    assert.equal(fs.existsSync(path.join(h.home, '.baton', 'live')), false, 'no token, no file');
    handleClaudeHook(start, { BATON_TAB_TOKEN: token }, () => ['--model', 'opus', 'a prompt']);
    let live = readLive(token)!;
    assert.equal(live.event, 'start');
    assert.equal(live.sessionId, 'sess-1');
    assert.equal(live.cwd, h.project);
    assert.deepEqual(live.args, ['--model', 'opus']);
    // /clear: end is skipped, start keeps the same process's flags without looking them up again.
    handleClaudeHook(JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-1', reason: 'clear' }), { BATON_TAB_TOKEN: token });
    handleClaudeHook(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'sess-2', cwd: h.project, source: 'clear' }), { BATON_TAB_TOKEN: token }, () => {
      throw new Error('should not look up flags again');
    });
    live = readLive(token)!;
    assert.equal(live.sessionId, 'sess-2');
    assert.deepEqual(live.args, ['--model', 'opus']);
    handleClaudeHook(JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-2', reason: 'prompt_input_exit' }), { BATON_TAB_TOKEN: token });
    assert.equal(readLive(token)!.event, 'end');
  } finally {
    h.cleanup();
  }
});

test('setup adds the hook once and keeps existing settings', () => {
  const cur = { model: 'opus', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };
  const a = addClaudeHooks(cur, 'node /x/baton/bin/baton.js hook claude');
  assert.equal(a.changed, true);
  const hooks = a.next.hooks as Record<string, unknown[]>;
  assert.equal(hooks.SessionStart.length, 2);
  assert.equal(hooks.SessionEnd.length, 1);
  assert.equal(a.next.model, 'opus');
  assert.equal(addClaudeHooks(a.next, 'node /x/baton/bin/baton.js hook claude').changed, false);
});

test('starts agents inside the shell so quitting leaves the prompt', { skip: process.platform === 'win32' && 'posix PATH lookup' }, () => {
  const h = makeHome();
  try {
    const bin = path.join(h.home, 'bin');
    fs.mkdirSync(bin);
    for (const f of ['claude', 'bash', 'pwsh']) {
      fs.writeFileSync(path.join(bin, f), '#!/bin/sh\n');
      fs.chmodSync(path.join(bin, f), 0o755);
    }
    const env = { PATH: bin, HOME: h.home };
    const argv = { command: 'claude', args: ['--resume', "it's"] };
    const sh = inShellSpec(argv, 'bash', 'linux', env)!;
    assert.equal(sh.file, path.join(bin, 'bash'));
    assert.deepEqual(sh.args, ['-c', `${path.join(bin, 'claude')} --resume 'it'\\''s'; exec ${path.join(bin, 'bash')}`]);
    const ps = inShellSpec(argv, 'pwsh', 'linux', env)!;
    const args = ps.args as string[];
    assert.deepEqual(args.slice(0, 3), ['-NoLogo', '-NoExit', '-EncodedCommand']);
    assert.equal(Buffer.from(args[3], 'base64').toString('utf16le'), `& '${path.join(bin, 'claude')}' '--resume' 'it''s'`);
    assert.equal(inShellSpec(argv, 'nu', 'linux', env), null, 'unknown shells start the agent directly');
    assert.equal(inShellSpec({ command: 'nope', args: [] }, 'bash', 'linux', env), null);
  } finally {
    h.cleanup();
  }
});
