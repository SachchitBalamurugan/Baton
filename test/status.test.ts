import test from 'node:test';
import assert from 'node:assert/strict';
import { handleClaudeHook, hookState, readLive } from '../src/core/live';
import { classifyCodexNotice, isUserInput, Osc9Parser } from '../src/core/osc';
import { alertText, isAlertWorthy, shouldAlert } from '../src/core/alerts';
import { addClaudeHooks, addCodexNotifyConfig } from '../src/cli/setup';
import { makeHome } from './helpers';

const token = 'b'.repeat(32);
const env = { BATON_TAB_TOKEN: token };
const hook = (o: Record<string, unknown>, at = 0) => handleClaudeHook(JSON.stringify({ session_id: 'sess-1', cwd: '/p', ...o }), env, () => ['--model', 'opus'], at);

test('the hook records needs input, working and done for its tab', () => {
  const h = makeHome();
  try {
    hook({ hook_event_name: 'SessionStart', source: 'startup' });
    assert.equal(readLive(token)!.state, undefined);
    hook({ hook_event_name: 'UserPromptSubmit', prompt: 'fix it' }, 1);
    assert.equal(readLive(token)!.state, 'working');
    hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, 2);
    let live = readLive(token)!;
    assert.equal(live.state, 'blocked');
    assert.equal(live.reason, 'permission_prompt');
    assert.equal(live.note, 'Claude needs your permission to use Bash');
    assert.equal(live.sessionId, 'sess-1');
    assert.deepEqual(live.args, ['--model', 'opus'], 'status hooks keep the session record');
    // Notifications that don't need you change nothing.
    hook({ hook_event_name: 'Notification', notification_type: 'auth_success', message: 'ok' }, 3);
    assert.equal(readLive(token)!.state, 'blocked');
    hook({ hook_event_name: 'Stop', stop_hook_active: false }, 4);
    live = readLive(token)!;
    assert.equal(live.state, 'done');
    assert.equal(live.note, undefined);
    hook({ hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }, 5);
    assert.equal(readLive(token)!.state, 'blocked');
    // A background hook that started earlier but finished later doesn't overwrite a newer state.
    hook({ hook_event_name: 'UserPromptSubmit', prompt: 'old' }, 4);
    assert.equal(readLive(token)!.state, 'blocked');
    hook({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, 6);
    live = readLive(token)!;
    assert.equal(live.event, 'end');
    assert.equal(live.state, undefined);
    // A new session starts with no state.
    hook({ hook_event_name: 'SessionStart', session_id: 'sess-2', source: 'startup' }, 7);
    assert.equal(readLive(token)!.state, undefined);
  } finally {
    h.cleanup();
  }
});

test('the hook stays out of the way outside Baton and for other events', () => {
  assert.equal(hookState({ hook_event_name: 'PreToolUse' }), null);
  assert.equal(hookState({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog' }), 'blocked');
  assert.equal(hookState({ hook_event_name: 'Notification' }), null);
  const h = makeHome();
  try {
    handleClaudeHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's' }), {}, () => null, 1);
    assert.equal(readLive(token), null);
  } finally {
    h.cleanup();
  }
});

test('finds OSC 9 notifications split across chunks without touching other sequences', () => {
  const p = new Osc9Parser();
  const stream = 'hello \x1b]0;title\x07 \x1b]9;Approval requested: npm test\x07 more \x1b]9;Agent turn complete\x1b\\ end';
  // Every possible split point, and one char at a time.
  for (let cut = 0; cut <= stream.length; cut++) {
    const q = new Osc9Parser();
    const got = [...q.feed(stream.slice(0, cut)), ...q.feed(stream.slice(cut))];
    assert.deepEqual(got, ['Approval requested: npm test', 'Agent turn complete'], `split at ${cut}`);
  }
  const bytes: string[] = [];
  for (const ch of stream) bytes.push(...p.feed(ch));
  assert.deepEqual(bytes, ['Approval requested: npm test', 'Agent turn complete']);
  // Progress (9;4) and current folder (9;9) from ConEmu / Windows Terminal aren't notifications.
  assert.deepEqual(p.feed('\x1b]9;4;1;50\x07\x1b]9;9;C:\\code\x1b\\\x1b]99;x\x07\x1b]8;;https://x\x07link\x1b]8;;\x07'), []);
  // An OSC cut short by another escape sequence is dropped, and the next one still works.
  assert.deepEqual(p.feed('\x1b]9;half\x1b[2J\x1b]9;whole\x07'), ['whole']);
  assert.deepEqual(p.feed('plain text with no escapes'), []);
});

test('tells Codex approvals from finished turns', () => {
  assert.equal(classifyCodexNotice('Approval requested: rm -rf build'), 'blocked');
  assert.equal(classifyCodexNotice('Codex wants to edit src/a.ts'), 'blocked');
  assert.equal(classifyCodexNotice('Agent turn complete'), 'done');
  assert.equal(classifyCodexNotice('Added the tests and they pass.'), 'done');
});

test('typing counts as input, terminal replies do not', () => {
  assert.equal(isUserInput('y'), true);
  assert.equal(isUserInput('\r'), true);
  assert.equal(isUserInput('\x1b[A'), true, 'arrow keys');
  assert.equal(isUserInput('\x1b[I'), false, 'focus in');
  assert.equal(isUserInput('\x1b[O'), false, 'focus out');
  assert.equal(isUserInput('\x1b[12;40R'), false, 'cursor position report');
  assert.equal(isUserInput('\x1b[?1;2c'), false, 'device attributes');
  assert.equal(isUserInput('\x1b]11;rgb:1616/1616/1616\x1b\\'), false, 'color reply');
});

test('alerts once per change and only when you are not looking', () => {
  assert.equal(isAlertWorthy(null, 'blocked'), true);
  assert.equal(isAlertWorthy('working', 'done'), true);
  assert.equal(isAlertWorthy('blocked', 'blocked'), false);
  assert.equal(isAlertWorthy('done', 'blocked', 'idle_prompt'), false, 'idle after done is not news');
  assert.equal(isAlertWorthy('done', 'blocked', 'permission_prompt'), true);
  assert.equal(isAlertWorthy('blocked', null), false);
  assert.equal(shouldAlert('unfocused', true, true), false);
  assert.equal(shouldAlert('unfocused', true, false), true);
  assert.equal(shouldAlert('unfocused', false, true), true);
  assert.equal(shouldAlert(undefined, false, true), true, 'default is unfocused');
  assert.equal(shouldAlert('always', true, true), true);
  assert.equal(shouldAlert('off', false, false), false);
  assert.deepEqual(alertText('claude', 'blocked', '/home/me/code/demo-app', 'Claude needs\nyour permission'), {
    title: 'Claude Code needs your input in demo-app',
    body: 'Claude needs your permission',
  });
  assert.equal(alertText('codex', 'done', '/x/api').title, 'Codex finished in api');
});

test('setup adds the status hooks once, in the background', () => {
  const a = addClaudeHooks({}, 'node /x/baton/bin/baton.js hook claude');
  const hooks = a.next.hooks as Record<string, { hooks: { command: string; async?: boolean }[] }[]>;
  for (const ev of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Notification', 'Stop']) assert.equal(hooks[ev].length, 1, ev);
  assert.equal(hooks.SessionStart[0].hooks[0].async, undefined);
  assert.equal(hooks.Stop[0].hooks[0].async, true);
  // An install from before the status hooks gets just the new ones.
  const old = { hooks: { SessionStart: hooks.SessionStart, SessionEnd: hooks.SessionEnd } };
  const b = addClaudeHooks(old, 'node /x/baton/bin/baton.js hook claude');
  assert.equal(b.changed, true);
  assert.equal((b.next.hooks as Record<string, unknown[]>).SessionStart.length, 1);
  assert.equal(addClaudeHooks(b.next, 'node /x/baton/bin/baton.js hook claude').changed, false);
});

test('setup turns on Codex notifications only where you have not set them', () => {
  const empty = addCodexNotifyConfig('');
  assert.equal(empty.next, '[tui]\nnotifications = true\nnotification_method = "osc9"\n');
  const withMcp = addCodexNotifyConfig('model = "gpt-5"\n\n[mcp_servers.baton]\ncommand = "node"\n');
  assert.equal(withMcp.next, 'model = "gpt-5"\n\n[mcp_servers.baton]\ncommand = "node"\n\n[tui]\nnotifications = true\nnotification_method = "osc9"\n');
  const partial = addCodexNotifyConfig('[tui]\nnotifications = ["approval-requested"]\n\n[x]\na = 1\n');
  assert.deepEqual(partial.added, ['notification_method = "osc9"']);
  assert.equal(partial.next, '[tui]\nnotification_method = "osc9"\nnotifications = ["approval-requested"]\n\n[x]\na = 1\n');
  assert.equal(addCodexNotifyConfig(partial.next).changed, false);
  assert.equal(addCodexNotifyConfig('[tui]\nnotifications = false\nnotification_method = "bel"\n').changed, false, 'your own choice stays');
  assert.equal(addCodexNotifyConfig('tui = { notifications = false }\n').changed, false);
  const dotted = addCodexNotifyConfig('tui.notifications = true\n[x]\na = 1\n');
  assert.equal(dotted.next, 'tui.notifications = true\ntui.notification_method = "osc9"\n[x]\na = 1\n', 'dotted keys stay dotted');
  assert.equal(addCodexNotifyConfig('a = 1\r\n').next, 'a = 1\r\n\r\n[tui]\r\nnotifications = true\r\nnotification_method = "osc9"\r\n');
});
