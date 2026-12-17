import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchLimit, LimitWatcher, parseDuration } from '../src/core/detect';
import { agentArgv, cmdQuote, resolveExecutable, spawnSpec } from '../src/core/launch';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { handleMessage, TOOLS } from '../src/mcp/server';
import { parseArgs } from '../src/cli/index';
import { codexTomlBlock } from '../src/cli/setup';
import { makeHome } from './helpers';

const now = new Date(2026, 11, 16, 13, 0, 0);

test('detects Claude limit messages and reset times', () => {
  const a = matchLimit('claude', '\x1b[31m5-hour limit reached ∙ resets 3pm\x1b[0m', now)!;
  assert.equal(a.kind, 'hit');
  assert.equal(new Date(a.resetsAt!).getHours(), 15);
  const b = matchLimit('claude', 'Claude AI usage limit reached|1765900000', now)!;
  assert.equal(b.resetsAt, 1765900000000);
  const c = matchLimit('claude', "You've hit your limit · resets 11am (America/Los_Angeles)", now)!;
  assert.equal(c.kind, 'hit');
  assert.equal(new Date(c.resetsAt!).getDate(), 17, 'past times roll to tomorrow');
  assert.equal(matchLimit('claude', 'Approaching usage limit', now)?.kind, 'near');
  assert.equal(matchLimit('claude', 'We should add rate limiting to the API', now), null);
});

test('detects Codex limit messages', () => {
  const a = matchLimit('codex', "■ You've hit your usage limit. Upgrade to Pro or try again in 2 hours 13 minutes.", now)!;
  assert.equal(a.kind, 'hit');
  assert.equal(a.resetsAt! - now.getTime(), parseDuration('2 hours 13 minutes'));
  const n = matchLimit('codex', '⚠ Heads up, you have less than 10% of your 5h limit left.', now)!;
  assert.equal(n.kind, 'near');
  assert.equal(n.percent, 90);
});

test('LimitWatcher handles messages split across chunks, once', () => {
  const seen: string[] = [];
  const w = new LimitWatcher('codex', (m) => seen.push(m.kind));
  w.feed("■ You've hit your us");
  w.feed('age limit. Try again in 5 minutes.\r\n');
  w.feed('more output\r\n');
  assert.deepEqual(seen, ['hit']);
});

test('agent command lines', () => {
  assert.deepEqual(agentArgv({ kind: 'claude', cwd: '.', resumeId: 'abc' }, DEFAULT_SETTINGS).args, ['--resume', 'abc']);
  assert.deepEqual(agentArgv({ kind: 'claude', cwd: '.', sessionId: 'id1', prompt: 'hi there' }, DEFAULT_SETTINGS).args, ['--session-id', 'id1', 'hi there']);
  assert.deepEqual(agentArgv({ kind: 'codex', cwd: '.', resumeId: 'x' }, { ...DEFAULT_SETTINGS, codexArgs: ['--full-auto'] }).args, ['resume', 'x', '--full-auto']);
  assert.equal(agentArgv({ kind: 'shell', cwd: '.' }, { ...DEFAULT_SETTINGS, shell: 'pwsh.exe' }).command, 'pwsh.exe');
});

test('Windows: npm .cmd shims go through cmd.exe with safe quoting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-path-'));
  fs.writeFileSync(path.join(dir, 'claude.CMD'), '@echo off');
  const env = { PATH: dir, PATHEXT: '.EXE;.CMD', COMSPEC: 'C:\\Windows\\system32\\cmd.exe' };
  if (process.platform === 'win32') {
    const found = resolveExecutable('claude', env, 'win32');
    assert.ok(found && found.toLowerCase().endsWith('claude.cmd'));
  }
  // A full path works on any test machine; on Windows the bare name resolves the same way.
  const cmd = process.platform === 'win32' ? 'claude' : path.join(dir, 'claude.CMD');
  const spec = spawnSpec({ command: cmd, args: ['--resume', 'abc', 'read the brief at .baton/x.md'] }, 'win32', env);
  assert.equal(spec.file, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(typeof spec.args, 'string');
  assert.match(spec.args as string, /^\/d \/s \/c ""?[^"]*claude\.CMD"? --resume abc "read the brief at \.baton\/x\.md""$/i);
  assert.equal(cmdQuote('say "hi"'), '"say ""hi"""');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('MCP server: handshake, tool list, memory round trip', () => {
  const h = makeHome();
  const ctx = { project: h.project, client: 'agent' };
  const init = handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } } }, ctx);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(ctx.client, 'codex');
  assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);
  const list = handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
  assert.deepEqual(list.result.tools.map((t: any) => t.name), TOOLS.map((t) => t.name));
  const add = handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_add', arguments: { text: 'Use Postgres 16' } } }, ctx);
  assert.equal(JSON.parse(add.result.content[0].text).by, 'codex');
  const got = handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_list', arguments: {} } }, ctx);
  assert.match(got.result.content[0].text, /Use Postgres 16/);
  const bad = handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_add', arguments: {} } }, ctx);
  assert.equal(bad.result.isError, true);
  assert.equal(handleMessage({ jsonrpc: '2.0', id: 6, method: 'nope' }, ctx).error.code, -32601);
  h.cleanup();
});

test('CLI args and Codex config block', () => {
  assert.deepEqual(parseArgs(['sessions', '-a', 'codex', '--all', '-n', '5']), { _: ['sessions'], flags: { agent: 'codex', all: true, limit: '5' } });
  assert.deepEqual(parseArgs(['memory', 'add', 'x', '--global']).flags, { global: true });
  const block = codexTomlBlock({ command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\b\\baton.js', 'mcp'] });
  assert.match(block, /\[mcp_servers\.baton\]\ncommand = "C:\\\\Program Files\\\\nodejs\\\\node\.exe"\nargs = \["C:\\\\b\\\\baton\.js", "mcp"\]/);
});
