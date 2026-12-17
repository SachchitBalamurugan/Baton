// Makes a fake home folder for the Agents view smoke scene: one Claude Code session with three
// sub-agents (two running, one done) and one Codex session with two spawned agents, plus fake
// `claude` and `codex` commands that only print a line, so no real agent ever starts.
//   node scripts/smoke-subagents-home.mjs /tmp/subhome
//   xvfb-run -a env HOME=/tmp/subhome BATON_SMOKE=1 BATON_SMOKE_SCENE=view-agents \
//     BATON_SMOKE_SHOT=/tmp/subagents.png BATON_SMOKE_WAIT=3500 npx electron . --no-sandbox
// Writes only inside the folder it is given.
import fs from 'node:fs';
import path from 'node:path';

const home = path.resolve(process.argv[2] || '');
if (!process.argv[2] || home === path.parse(home).root) {
  console.error('usage: node scripts/smoke-subagents-home.mjs <empty folder>');
  process.exit(1);
}
fs.rmSync(home, { recursive: true, force: true });
fs.mkdirSync(home, { recursive: true });

const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString();
const write = (f, lines) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};

const cwd = path.join(home, 'Projects', 'checkout-service');
fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });

// ---------------------------------------------------------------- Claude Code
const cid = 'c0ffee00-1111-4222-8333-444455556666';
const cdir = path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
const base = { cwd, sessionId: cid, gitBranch: 'main' };
const user = (min, content, extra = {}) => ({ type: 'user', ...base, timestamp: iso(min), message: { role: 'user', content }, ...extra });
const asst = (min, content, extra = {}) => ({ type: 'assistant', ...base, timestamp: iso(min), message: { id: `m${min}`, role: 'assistant', content, ...extra } });
const task = (id, description, subagent_type, prompt) => ({ type: 'tool_use', id, name: 'Task', input: { description, subagent_type, prompt } });
write(path.join(cdir, `${cid}.jsonl`), [
  user(14, 'Speed up checkout: find the slow queries, fix them and add tests'),
  asst(13.5, [{ type: 'text', text: 'I will split this up.' }]),
  asst(13, [task('toolu_map', 'Map the checkout request path', 'Explore', 'Trace a checkout request from the API route to the database and list every query.')]),
  user(9, [{ type: 'tool_result', tool_use_id: 'toolu_map', content: 'Found 14 queries; 3 run inside a loop.' }], {
    toolUseResult: { status: 'completed', totalTokens: 48210, totalToolUseCount: 23 },
  }),
  asst(8, [
    task('toolu_fix', 'Batch the cart item lookups into one query', 'general-purpose', 'Replace the per-item lookups in cart.ts with one batched query.'),
    task('toolu_test', 'Write load tests for checkout', 'test-writer', 'Add a load test that runs 200 checkouts and reports p95 latency.'),
  ]),
]);
// Sub-agent transcripts for the two running ones (newer Claude Code versions write these).
const subdir = path.join(cdir, cid, 'subagents');
const sub = (agentId, prompt, tools, tokens) => {
  const lines = [{ type: 'user', ...base, isSidechain: true, agentId, timestamp: iso(8), message: { role: 'user', content: prompt } }];
  for (let i = 0; i < tools; i++) {
    lines.push({
      type: 'assistant', ...base, isSidechain: true, agentId, timestamp: iso(7 - i * 0.3),
      message: { id: `${agentId}-${i}`, role: 'assistant', content: [{ type: 'tool_use', id: `${agentId}-t${i}`, name: i % 2 ? 'Read' : 'Grep', input: {} }], usage: { input_tokens: 200, cache_read_input_tokens: tokens - 260, output_tokens: 60 } },
    });
    lines.push({ type: 'user', ...base, isSidechain: true, agentId, timestamp: iso(7 - i * 0.3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${agentId}-t${i}`, content: 'ok' }] } });
  }
  write(path.join(subdir, `agent-${agentId}.jsonl`), lines);
};
sub('a1f0', 'Replace the per-item lookups in cart.ts with one batched query.', 9, 31400);
sub('b2e1', 'Add a load test that runs 200 checkouts and reports p95 latency.', 4, 12800);

// ---------------------------------------------------------------- Codex
const d = new Date(now);
const day = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
const xid = '0199c0de-0000-7000-8000-00000000a001';
const kids = ['0199c0de-0000-7000-8000-00000000b001', '0199c0de-0000-7000-8000-00000000b002'];
const meta = (id, extra = {}) => ({ timestamp: iso(12), type: 'session_meta', payload: { id, timestamp: iso(12), cwd, originator: 'codex_cli_rs', git: { branch: 'main' }, ...extra } });
const ev = (min, payload) => ({ timestamp: iso(min), type: 'event_msg', payload });
const call = (min, name, args, call_id) => ({ timestamp: iso(min), type: 'response_item', payload: { type: 'function_call', name, arguments: JSON.stringify(args), call_id } });
const out = (min, call_id, o) => ({ timestamp: iso(min), type: 'response_item', payload: { type: 'function_call_output', call_id, output: JSON.stringify(o) } });
const rollout = (id, lines) => write(path.join(day, `rollout-2026-12-17T10-00-00-${id}.jsonl`), lines);
rollout(xid, [
  meta(xid),
  ev(12, { type: 'user_message', message: 'Review the payment webhook handler and document it' }),
  call(11, 'spawn_agent', { message: 'Review webhook signature checks in payments/webhook.ts', agent_type: 'explorer' }, 'call_a'),
  out(11, 'call_a', { agent_id: kids[0], nickname: 'Kepler' }),
  call(10, 'spawn_agent', { message: 'Write docs/webhooks.md from the handler code', agent_type: 'worker' }, 'call_b'),
  out(10, 'call_b', { agent_id: kids[1], nickname: 'Ada' }),
]);
const spawn = { subagent: { thread_spawn: { parent_thread_id: xid, depth: 1 } } };
const call2 = (min, n) => ({ timestamp: iso(min), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["rg","verify"]}', call_id: `k${n}` } });
rollout(kids[0], [meta(kids[0], { source: spawn, parent_thread_id: xid }), ev(11, { type: 'task_started' }), call2(10, 1), call2(9, 2), call2(8, 3), call2(6, 4), call2(5, 5),
  ev(2, { type: 'token_count', info: { total_token_usage: { input_tokens: 20500, output_tokens: 1500, total_tokens: 22000 } } })]);
rollout(kids[1], [meta(kids[1], { source: spawn, parent_thread_id: xid }), ev(10, { type: 'task_started' }), call2(9, 6), call2(8, 7),
  ev(7, { type: 'token_count', info: { total_token_usage: { input_tokens: 8000, output_tokens: 900, total_tokens: 8900 } } }), ev(6.5, { type: 'task_complete' })]);

// Codex lists each spawned thread as a session too; keep the parent the newest so the scene resumes it.
const older = new Date(now - 60000);
for (const k of kids) fs.utimesSync(path.join(day, `rollout-2026-12-17T10-00-00-${k}.jsonl`), older, older);

// ---------------------------------------------------------------- fake agents and settings
const bin = path.join(home, 'bin');
fs.mkdirSync(bin, { recursive: true });
const fake = path.join(bin, 'fake-agent');
fs.writeFileSync(fake, '#!/bin/sh\nprintf "(smoke test) pretend agent: %s\\r\\n" "$*"\nexec sleep 600\n');
fs.chmodSync(fake, 0o755);
fs.mkdirSync(path.join(home, '.baton'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.baton', 'settings.json'),
  JSON.stringify({ gpu: false, showLogo: false, agentInShell: false, restoreTabs: false, claudeCommand: fake, codexCommand: fake }, null, 2),
);
console.log(`fixture home ready: ${home}`);
