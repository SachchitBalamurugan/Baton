import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome } from './helpers';
import { canAutoLink, ensureLinked, isLinked } from '../src/core/memory';
import { hasClaudeMemoryServer, hasCodexMemoryServer, memoryServerStatus } from '../src/cli/setup';
import { DEFAULT_SETTINGS } from '../src/core/settings';

test('auto-link only touches real project folders', () => {
  const h = makeHome();
  try {
    assert.equal(canAutoLink(h.project, h.home), true);
    assert.equal(canAutoLink(h.home, h.home), false, 'never the home folder');
    assert.equal(canAutoLink(path.dirname(h.home), h.home), false, 'never the folder above home');
    assert.equal(canAutoLink(path.parse(h.home).root, h.home), false, 'never a drive root');
    assert.equal(canAutoLink(path.join(h.home, 'missing'), h.home), false, 'never a folder that is not there');
    assert.equal(canAutoLink('', h.home), false);
  } finally {
    h.cleanup();
  }
});

test('ensureLinked links once and leaves an existing link alone', () => {
  const h = makeHome();
  try {
    assert.equal(isLinked(h.project), false);
    assert.equal(ensureLinked(h.project), true);
    assert.equal(isLinked(h.project), true);
    const claudeMd = fs.readFileSync(path.join(h.project, 'CLAUDE.md'), 'utf8');
    assert.equal(ensureLinked(h.project), true);
    assert.equal(fs.readFileSync(path.join(h.project, 'CLAUDE.md'), 'utf8'), claudeMd, 'second call changes nothing');
    assert.equal(ensureLinked(h.home), false, 'home is never linked on its own');
    assert.equal(fs.existsSync(path.join(h.home, 'CLAUDE.md')), false);
  } finally {
    h.cleanup();
  }
});

test('auto-connect is on by default', () => {
  assert.equal(DEFAULT_SETTINGS.memoryAutoLink, true);
});

test('detects the memory server in Codex config.toml', () => {
  assert.equal(hasCodexMemoryServer('[mcp_servers.baton]\ncommand = "node"\n'), true);
  assert.equal(hasCodexMemoryServer('model = "x"\n\n  [mcp_servers.baton]\n'), true);
  assert.equal(hasCodexMemoryServer('[mcp_servers.other]\n# [mcp_servers.baton]\n'), false);
  assert.equal(hasCodexMemoryServer(''), false);
});

test('detects the memory server in Claude Code .claude.json', () => {
  const h = makeHome();
  try {
    const f = path.join(h.home, '.claude.json');
    assert.equal(hasClaudeMemoryServer(), false);
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { other: {} } }));
    assert.equal(hasClaudeMemoryServer(), false);
    fs.writeFileSync(f, JSON.stringify({ projects: {}, mcpServers: { baton: { command: 'node', args: ['baton.js', 'mcp'] } } }));
    assert.equal(hasClaudeMemoryServer(), true);
    fs.writeFileSync(f, '{"mcpServers": {"baton": {"command": "node"}}, broken');
    assert.equal(hasClaudeMemoryServer(), true, 'still found in a file that does not parse');
  } finally {
    h.cleanup();
  }
});

test('memory status reports each agent', () => {
  const h = makeHome();
  try {
    fs.mkdirSync(path.join(h.home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(h.home, '.codex', 'config.toml'), '[mcp_servers.baton]\ncommand = "node"\n');
    const st = memoryServerStatus();
    assert.equal(st.codex.connected, true);
    assert.equal(st.claude.connected, false);
    assert.equal(typeof st.claude.installed, 'boolean');
  } finally {
    h.cleanup();
  }
});

test('inside the app, the memory server runs on Baton itself as Node', async () => {
  const { claudeMcpArgs, codexTomlBlock, hookCommand } = await import('../src/cli/setup');
  const cmd = { command: 'C:\\Users\\Jo Smith\\AppData\\Local\\Programs\\Baton\\Baton.exe', args: ['C:\\b\\baton.js', 'mcp'], env: { ELECTRON_RUN_AS_NODE: '1' } };
  assert.deepEqual(claudeMcpArgs(cmd), ['mcp', 'add', '--scope', 'user', '-e', 'ELECTRON_RUN_AS_NODE=1', 'baton', '--', cmd.command, 'C:\\b\\baton.js', 'mcp']);
  assert.match(codexTomlBlock(cmd), /\nenv = \{ ELECTRON_RUN_AS_NODE = "1" \}\n/);
  assert.match(hookCommand(cmd), /^ELECTRON_RUN_AS_NODE=1 "C:\/Users\/Jo Smith\/.*Baton\.exe" C:\/b\/baton\.js hook claude$/);
  const plain = { command: '/usr/bin/node', args: ['/b/baton.js', 'mcp'] };
  assert.equal(codexTomlBlock(plain).includes('env ='), false);
  assert.equal(claudeMcpArgs(plain).includes('-e'), false);
});
