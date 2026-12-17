import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INITIAL_TAIL, STALE_MS, listSubagents, resetSubagentCache, type SessionSubagents } from '../src/core/subagents';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-subagents-')));
process.env.BATON_TEST_HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
delete process.env.BATON_HOME;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const project = path.join(home, 'code', 'demo');
fs.mkdirSync(project, { recursive: true });
const cdir = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
const t0 = Date.now() - 10 * 60000;
const iso = (m: number) => new Date(t0 + m * 60000).toISOString();
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

let n = 0;
const sid = () => `aaaaaaaa-0000-4000-8000-${String(++n).padStart(12, '0')}`;

function claudeSession(lines: unknown[], id = sid()): { id: string; file: string } {
  fs.mkdirSync(cdir, { recursive: true });
  const file = path.join(cdir, `${id}.jsonl`);
  fs.writeFileSync(file, jsonl(lines));
  return { id, file };
}

const user = (id: string, m: number, content: unknown, extra: object = {}) => ({ type: 'user', cwd: project, sessionId: id, timestamp: iso(m), message: { role: 'user', content }, ...extra });
const assistant = (id: string, m: number, content: unknown[], extra: object = {}) => ({ type: 'assistant', cwd: project, sessionId: id, timestamp: iso(m), message: { id: `msg${m}`, role: 'assistant', content, ...extra } });
const task = (tid: string, input: object, name = 'Task') => ({ type: 'tool_use', id: tid, name, input });
const result = (tid: string, content: string, isError = false) => ({ type: 'tool_result', tool_use_id: tid, content, ...(isError ? { is_error: true } : {}) });

function one(agent: 'claude' | 'codex', sessionId: string): SessionSubagents {
  const [r] = listSubagents([{ agent, sessionId, cwd: project }]);
  return r;
}

test('claude: a running sub-agent', () => {
  const id = sid();
  claudeSession([
    user(id, 0, 'Look around the repo'),
    assistant(id, 1, [task('toolu_run', { description: 'Find the auth code', prompt: 'Search for login handlers', subagent_type: 'Explore' })]),
  ], id);
  const r = one('claude', id);
  assert.equal(r.agent, 'claude');
  assert.equal(r.subagents.length, 1);
  const a = r.subagents[0];
  assert.equal(a.status, 'running');
  assert.equal(a.name, 'Explore');
  assert.equal(a.task, 'Find the auth code');
  assert.equal(a.startedAt, Date.parse(iso(1)));
  assert.equal(a.endedAt, undefined);
});

test('claude: done and failed, with Agent as the tool name and toolUseResult numbers', () => {
  const id = sid();
  claudeSession([
    user(id, 0, 'Do two things'),
    assistant(id, 1, [task('toolu_ok', { description: 'Write tests', prompt: 'p1' }, 'Agent')]),
    user(id, 3, [result('toolu_ok', 'All tests written')], { toolUseResult: { status: 'completed', totalTokens: 4321, totalToolUseCount: 7 } }),
    assistant(id, 4, [task('toolu_bad', { description: 'Deploy', prompt: 'p2', subagent_type: 'deployer' })]),
    user(id, 5, [result('toolu_bad', 'Agent type deployer not found', true)]),
  ], id);
  const [ok, bad] = one('claude', id).subagents;
  assert.equal(ok.status, 'done');
  assert.equal(ok.name, 'general-purpose');
  assert.equal(ok.tokens, 4321);
  assert.equal(ok.toolUses, 7);
  assert.equal(ok.endedAt, Date.parse(iso(3)));
  assert.equal(bad.status, 'failed');
  assert.equal(bad.name, 'deployer');
});

test('claude: several in parallel, finishing out of order', () => {
  const id = sid();
  claudeSession([
    user(id, 0, 'Fan out'),
    assistant(id, 1, [
      task('toolu_a', { description: 'Part A', prompt: 'a' }),
      task('toolu_b', { description: 'Part B', prompt: 'b' }),
      task('toolu_c', { description: 'Part C', prompt: 'c' }),
    ]),
    user(id, 2, [result('toolu_b', 'B done')]),
    user(id, 3, [result('toolu_a', 'A done'), result('toolu_c', 'C broke', true)]),
  ], id);
  const subs = one('claude', id).subagents;
  assert.deepEqual(subs.map((s) => [s.task, s.status]), [['Part A', 'done'], ['Part B', 'done'], ['Part C', 'failed']]);
});

test('claude: a long task description is cut to about 120 characters', () => {
  const id = sid();
  claudeSession([user(id, 0, 'x'), assistant(id, 1, [task('toolu_long', { prompt: 'word '.repeat(100) })])], id);
  const [a] = one('claude', id).subagents;
  assert.ok(a.task.length <= 120);
  assert.ok(a.task.startsWith('word word'));
});

test('claude: a background agent stays running until a later notice ends it', () => {
  const id = sid();
  const { file } = claudeSession([
    user(id, 0, 'Run the slow check in the background'),
    assistant(id, 1, [task('toolu_bg', { description: 'Slow check', prompt: 'check everything', run_in_background: true })]),
    user(id, 2, [result('toolu_bg', 'Async agent launched in the background with agentId: agent7f3a. You will be notified when it completes.')], {
      toolUseResult: { status: 'async_launched', agentId: 'agent7f3a' },
    }),
  ], id);
  let [a] = one('claude', id).subagents;
  assert.equal(a.status, 'running');
  assert.equal(a.background, true);
  fs.appendFileSync(file, jsonl([user(id, 6, '<task-notification><task-id>agent7f3a</task-id><status>completed</status><summary>ok</summary></task-notification>')]));
  [a] = one('claude', id).subagents;
  assert.equal(a.status, 'done');
  assert.equal(a.endedAt, Date.parse(iso(6)));
});

test('claude: a sub-agent transcript gives tool uses, tokens and the end of a background agent', () => {
  const id = sid();
  const { file } = claudeSession([
    user(id, 0, 'Explore'),
    assistant(id, 1, [task('toolu_sub', { description: 'Map the code', prompt: 'Map every module', subagent_type: 'Explore' })]),
    assistant(id, 1, [task('toolu_bg2', { description: 'Watch logs', prompt: 'Tail the logs', run_in_background: true })]),
    user(id, 2, [result('toolu_bg2', 'Launched in the background.')], { toolUseResult: { status: 'async_launched' } }),
  ], id);
  const subdir = path.join(path.dirname(file), id, 'subagents');
  fs.mkdirSync(subdir, { recursive: true });
  const sub = (aid: string, lines: unknown[]) => fs.writeFileSync(path.join(subdir, `agent-${aid}.jsonl`), jsonl(lines.map((l: any) => ({ ...l, isSidechain: true, agentId: aid }))));
  sub('a1', [
    user(id, 1, 'Map every module'),
    assistant(id, 2, [{ type: 'tool_use', id: 's1', name: 'Glob', input: {} }, { type: 'tool_use', id: 's2', name: 'Grep', input: {} }], { usage: { input_tokens: 10, output_tokens: 5 } }),
    user(id, 2, [result('s1', 'x'), result('s2', 'y')]),
    assistant(id, 3, [{ type: 'tool_use', id: 's3', name: 'Read', input: {} }], { usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 20 } }),
  ]);
  sub('b2', [
    user(id, 2, 'Tail the logs'),
    assistant(id, 3, [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], { usage: { input_tokens: 1, output_tokens: 1 } }),
    user(id, 3, [result('t1', 'log')]),
    assistant(id, 4, [{ type: 'text', text: 'Nothing odd.' }], { stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 30 } }),
  ]);
  const [mapper, watcher] = one('claude', id).subagents;
  assert.equal(mapper.status, 'running');
  assert.equal(mapper.toolUses, 3);
  assert.equal(mapper.tokens, 1070);
  assert.equal(watcher.status, 'done');
  assert.equal(watcher.endedAt, Date.parse(iso(4)));
  assert.equal(watcher.toolUses, 1);
  assert.equal(watcher.tokens, 230);
});

test('claude: appends are read incrementally and a shrunk file is read again', () => {
  const id = sid();
  const { file } = claudeSession([user(id, 0, 'go'), assistant(id, 1, [task('toolu_i', { description: 'Inc', prompt: 'i' })])], id);
  assert.equal(one('claude', id).subagents[0].status, 'running');
  // Same size and mtime: nothing new read, same answer.
  assert.equal(one('claude', id).subagents[0].status, 'running');
  fs.appendFileSync(file, jsonl([user(id, 2, [result('toolu_i', 'done')])]));
  assert.equal(one('claude', id).subagents[0].status, 'done');
  // Rewritten shorter (e.g. a new session reusing the file): parsed from scratch.
  fs.writeFileSync(file, jsonl([user(id, 0, 'go')]));
  assert.equal(one('claude', id).subagents.length, 0);
});

test('claude: only the tail of a big file is read the first time', () => {
  const id = sid();
  const pad = user(id, 0, 'x'.repeat(64 * 1024));
  const lines: unknown[] = [assistant(id, 0, [task('toolu_old', { description: 'Old one', prompt: 'o' })])];
  for (let i = 0; i < Math.ceil(INITIAL_TAIL / (64 * 1024)) + 2; i++) lines.push(pad);
  lines.push(assistant(id, 1, [task('toolu_new', { description: 'New one', prompt: 'n' })]));
  claudeSession(lines, id);
  assert.deepEqual(one('claude', id).subagents.map((s) => s.task), ['New one']);
});

test('claude: a running agent in a transcript untouched for a long time is reported stale', () => {
  const id = sid();
  const { file } = claudeSession([user(id, 0, 'x'), assistant(id, 1, [task('toolu_stale', { description: 'Lost', prompt: 'l' })])], id);
  const old = new Date(Date.now() - STALE_MS - 60000);
  fs.utimesSync(file, old, old);
  const [a] = one('claude', id).subagents;
  assert.equal(a.status, 'done');
  assert.equal(a.stale, true);
});

test('claude: a transcript under another root is found too', () => {
  const id = sid();
  const xdg = path.join(home, '.config', 'claude', 'projects', 'some-other-folder');
  fs.mkdirSync(xdg, { recursive: true });
  fs.writeFileSync(path.join(xdg, `${id}.jsonl`), jsonl([user(id, 0, 'x'), assistant(id, 1, [task('toolu_x', { description: 'Elsewhere', prompt: 'e' })])]));
  resetSubagentCache();
  assert.equal(one('claude', id).subagents[0]?.task, 'Elsewhere');
});

test('unknown sessions come back empty', () => {
  const r = listSubagents([
    { agent: 'claude', sessionId: 'ffffffff-0000-4000-8000-000000000000', cwd: project },
    { agent: 'codex', sessionId: 'ffffffff-1111-4000-8000-000000000000', cwd: project },
  ]);
  assert.equal(r.length, 2);
  assert.deepEqual(r.map((s) => s.subagents.length), [0, 0]);
  assert.equal(r[1].agent, 'codex');
});

// ---------------------------------------------------------------- Codex

const d = new Date();
const xdir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
const rollout = (id: string, lines: unknown[]) => {
  fs.mkdirSync(xdir, { recursive: true });
  const f = path.join(xdir, `rollout-2026-12-17T10-00-00-${id}.jsonl`);
  fs.writeFileSync(f, jsonl(lines));
  return f;
};
const meta = (id: string, extra: object = {}) => ({ timestamp: iso(0), type: 'session_meta', payload: { id, timestamp: iso(0), cwd: project, originator: 'codex_cli_rs', ...extra } });
const call = (m: number, name: string, args: object, callId: string, ns?: string) => ({ timestamp: iso(m), type: 'response_item', payload: { type: 'function_call', name, ...(ns ? { namespace: ns } : {}), arguments: JSON.stringify(args), call_id: callId } });
const output = (m: number, callId: string, out: unknown) => ({ timestamp: iso(m), type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: typeof out === 'string' ? out : JSON.stringify(out) } });
const ev = (m: number, payload: object) => ({ timestamp: iso(m), type: 'event_msg', payload });

test('codex: spawn_agent with child rollouts (running, done, failed)', () => {
  const parent = '0199a000-0000-7000-8000-000000000001';
  const kids = ['0199a000-0000-7000-8000-0000000000c1', '0199a000-0000-7000-8000-0000000000c2', '0199a000-0000-7000-8000-0000000000c3'];
  rollout(parent, [
    meta(parent),
    ev(0, { type: 'user_message', message: 'Split the work' }),
    call(1, 'spawn_agent', { message: 'Write unit tests for the parser', agent_type: 'worker' }, 'call_1', 'multi_agent_v1'),
    output(1, 'call_1', { agent_id: kids[0], nickname: 'Robie' }),
    call(1, 'spawn_agent', { message: 'Explore the build scripts', agent_type: 'explorer' }, 'call_2'),
    output(1, 'call_2', { agent_id: kids[1], nickname: 'Kepler' }),
    call(2, 'spawn_agent', { message: 'Try the risky refactor' }, 'call_3'),
    output(2, 'call_3', { agent_id: kids[2], nickname: 'Ada' }),
    call(2, 'spawn_agent', { message: 'One too many' }, 'call_4'),
    output(2, 'call_4', 'collab spawn failed: agent thread limit reached'),
  ]);
  const spawn = (id: string) => ({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_nickname: 'n', agent_role: 'r' } } });
  rollout(kids[0], [
    meta(kids[0], { source: spawn(kids[0]), parent_thread_id: parent }),
    ev(1, { type: 'task_started' }),
    call(2, 'shell', { command: ['ls'] }, 'k1'),
    { timestamp: iso(2), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' } },
    ev(3, { type: 'token_count', info: { total_token_usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 } } }),
  ]);
  rollout(kids[1], [meta(kids[1], { source: spawn(kids[1]) }), ev(1, { type: 'task_started' }), ev(4, { type: 'task_complete', last_agent_message: 'done' })]);
  rollout(kids[2], [meta(kids[2], { source: spawn(kids[2]) }), ev(1, { type: 'task_started' }), ev(5, { type: 'turn_aborted', reason: 'interrupted' })]);
  // Another session's child must not show up here.
  rollout('0199a000-0000-7000-8000-0000000000d9', [meta('0199a000-0000-7000-8000-0000000000d9', { source: { subagent: { thread_spawn: { parent_thread_id: 'someone-else', depth: 1 } } } })]);

  const r = one('codex', parent);
  assert.equal(r.agent, 'codex');
  assert.deepEqual(r.subagents.map((s) => [s.name, s.status]), [['worker', 'running'], ['explorer', 'done'], ['Ada', 'failed'], ['agent', 'failed']]);
  const [w, e] = r.subagents;
  assert.equal(w.task, 'Write unit tests for the parser');
  assert.equal(w.toolUses, 2);
  assert.equal(w.tokens, 1000);
  assert.equal(e.endedAt, Date.parse(iso(4)));
});

test('codex: without child files, wait and close outputs end the agents', () => {
  const parent = '0199b000-0000-7000-8000-000000000001';
  rollout(parent, [
    meta(parent),
    call(1, 'spawn_agent', { message: 'Check the docs', agent_type: 'explorer' }, 'c1'),
    output(1, 'c1', { agent_id: 'thread-x', nickname: 'X' }),
    call(1, 'spawn_agent', { message: 'Fix the bug', task_name: 'fix_bug' }, 'c2'),
    output(1, 'c2', { task_name: '/root/fix_bug', nickname: 'Y' }),
    call(1, 'spawn_agent', { message: 'Still going' }, 'c3'),
    output(1, 'c3', { agent_id: 'thread-z', nickname: 'Zed' }),
    call(2, 'wait', { ids: ['thread-x'] }, 'w1'),
    output(3, 'w1', { status: { 'thread-x': { completed: 'Docs are fine' } }, timed_out: false }),
    call(4, 'close_agent', { id: '/root/fix_bug' }, 'x1'),
    output(4, 'x1', { status: 'running' }),
  ]);
  const subs = one('codex', parent).subagents;
  assert.deepEqual(subs.map((s) => [s.name, s.status]), [['explorer', 'done'], ['fix_bug', 'done'], ['Zed', 'running']]);
  assert.equal(subs[0].endedAt, Date.parse(iso(3)));
});
