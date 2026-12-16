import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeRoots, codexRoots, discover, suggestProjectRoots, INSTALL_COMMANDS } from '../src/core/discover';
import { listClaudeSessions } from '../src/core/claude';
import { listCodexSessions } from '../src/core/codex';
import { isWslPath } from '../src/core/paths';

// A fixture home with sessions spread over several Claude and Codex folders.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-discover-')));
process.env.BATON_TEST_HOME = home;
delete process.env.BATON_HOME;
const altClaude = path.join(home, 'alt-claude');
const altCodex = path.join(home, 'alt-codex');
process.env.CLAUDE_CONFIG_DIR = altClaude;
process.env.CODEX_HOME = altCodex;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const projA = path.join(home, 'code', 'alpha');
const projB = path.join(home, 'Projects', 'beta');
const projC = path.join(home, 'Projects', 'gamma');
for (const p of [projA, projB, projC]) fs.mkdirSync(p, { recursive: true });

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60000).toISOString();

function claudeSession(root: string, cwd: string, id: string, prompt: string, minutesAgo: number) {
  const dir = path.join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'user', cwd, sessionId: id, timestamp: iso(minutesAgo + 5), message: { role: 'user', content: prompt } },
    { type: 'assistant', cwd, sessionId: id, timestamp: iso(minutesAgo), message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ];
  const f = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  touch(f, minutesAgo);
}

/** Give a transcript the modified time of its last line, as a real one would have. */
function touch(f: string, minutesAgo: number) {
  const t = new Date(Date.now() - minutesAgo * 60000);
  fs.utimesSync(f, t, t);
}

function codexSession(root: string, cwd: string, id: string, prompt: string, minutesAgo: number) {
  const dir = path.join(root, 'sessions', '2026', '12', '16');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { timestamp: iso(minutesAgo + 5), type: 'session_meta', payload: { id, timestamp: iso(minutesAgo + 5), cwd } },
    { timestamp: iso(minutesAgo), type: 'event_msg', payload: { type: 'user_message', message: prompt } },
  ];
  const f = path.join(dir, `rollout-2026-12-16T10-00-00-${id}.jsonl`);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  touch(f, minutesAgo);
}

const C1 = '11111111-0000-0000-0000-000000000001';
const C2 = '11111111-0000-0000-0000-000000000002';
const C3 = '11111111-0000-0000-0000-000000000003';
const X1 = '0199aaaa-0000-7000-8000-000000000001';
const X2 = '0199aaaa-0000-7000-8000-000000000002';

// ~/.claude has C1; ~/.config/claude has a newer copy of C1 plus C2; CLAUDE_CONFIG_DIR has C3.
claudeSession(path.join(home, '.claude'), projA, C1, 'old copy', 120);
claudeSession(path.join(home, '.config', 'claude'), projA, C1, 'new copy', 10);
claudeSession(path.join(home, '.config', 'claude'), projB, C2, 'beta work', 60);
claudeSession(altClaude, projC, C3, 'gamma work', 30);
// A Claude-looking folder without projects/ is not a root.
fs.mkdirSync(path.join(home, '.config', 'not-claude'), { recursive: true });

// ~/.codex has X1; CODEX_HOME has X1 again and X2.
codexSession(path.join(home, '.codex'), projB, X1, 'codex beta', 90);
codexSession(altCodex, projB, X1, 'codex beta', 90);
codexSession(altCodex, projA, X2, 'codex alpha', 5);

// Code folders: Projects has two repos (a .git folder and a worktree-style .git file) and a
// plain folder; code has one repo; dev is empty; src is already a project root.
fs.mkdirSync(path.join(projB, '.git'));
fs.writeFileSync(path.join(projC, '.git'), 'gitdir: /elsewhere\n');
fs.mkdirSync(path.join(home, 'Projects', 'notes'));
fs.mkdirSync(path.join(projA, '.git'));
fs.mkdirSync(path.join(home, 'dev'));
fs.mkdirSync(path.join(home, 'src', 'thing', '.git'), { recursive: true });
fs.mkdirSync(path.join(home, '.baton'), { recursive: true });
fs.writeFileSync(
  path.join(home, '.baton', 'settings.json'),
  JSON.stringify({ projectRoots: [path.join(home, 'src')], codexCommand: 'baton-test-no-such-agent' }),
);

// A fake claude on PATH. It is only looked up, never run.
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
const fakeClaude = path.join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude');
fs.writeFileSync(fakeClaude, '');

test('finds every Claude and Codex folder, once each', () => {
  assert.deepEqual(claudeRoots(), [altClaude, path.join(home, '.claude'), path.join(home, '.config', 'claude')]);
  assert.deepEqual(codexRoots(), [altCodex, path.join(home, '.codex')]);
});

test('lists sessions from all roots, one per id, keeping the newest copy', () => {
  const claude = listClaudeSessions();
  assert.deepEqual(claude.map((s) => s.id).sort(), [C1, C2, C3]);
  assert.equal(claude.find((s) => s.id === C1)?.title, 'new copy');
  assert.deepEqual(listCodexSessions().map((s) => s.id).sort(), [X1, X2]);
});

test('discover reports roots, totals, projects and agents', () => {
  const d = discover({ env: { PATH: bin, PATHEXT: '.CMD', HOME: home }, platform: process.platform });
  assert.equal(d.claudeSessions, 3);
  assert.equal(d.codexSessions, 2);
  const count = (p: string) => d.roots.find((r) => r.path === p)?.sessions;
  assert.equal(count(path.join(home, '.claude')), 1);
  assert.equal(count(path.join(home, '.config', 'claude')), 2);
  assert.equal(count(altClaude), 1);
  assert.equal(count(path.join(home, '.codex')), 1);
  assert.equal(count(altCodex), 2);

  assert.deepEqual(d.projects.map((p) => p.path), [projA, projC, projB], 'newest first');
  const a = d.projects[0];
  assert.equal(a.claudeSessions, 1);
  assert.equal(a.codexSessions, 1);
  assert.equal(a.exists, true);

  assert.equal(d.agents.claude.found, true);
  assert.equal(d.agents.claude.path, fakeClaude);
  assert.equal(d.agents.codex.found, false);
  assert.equal(d.agents.codex.install, INSTALL_COMMANDS.codex);
  assert.equal(INSTALL_COMMANDS.claude, 'npm install -g @anthropic-ai/claude-code');
});

test('suggests code folders with repo counts, skipping configured and empty ones', () => {
  const d = discover({ env: { PATH: bin, HOME: home } });
  const byPath = new Map(d.suggested.map((s) => [s.path, s]));
  const projects = [...byPath.keys()].find((p) => p.toLowerCase() === path.join(home, 'projects').toLowerCase())!;
  assert.ok(projects, 'Projects is suggested');
  assert.equal(byPath.get(projects)?.repos, 2);
  assert.equal(byPath.get(projects)?.folders, 3);
  assert.equal(byPath.get(path.join(home, 'code'))?.repos, 1);
  assert.ok(!byPath.has(path.join(home, 'src')), 'already a project root');
  assert.ok(!byPath.has(path.join(home, 'dev')), 'empty folder');
  assert.equal(d.suggested[0].path, projects, 'most repos first');
  // Projects and projects on a case-insensitive disk are one folder.
  assert.equal(d.suggested.filter((s) => s.path.toLowerCase() === projects.toLowerCase()).length, 1);
});

test('excluding a folder by another spelling of its path still excludes it', () => {
  const s = suggestProjectRoots([path.join(home, 'code') + path.sep], home);
  assert.ok(!s.some((x) => x.path === path.join(home, 'code')));
});

test('never treats WSL paths as roots', () => {
  assert.equal(isWslPath('\\\\wsl$\\Ubuntu\\home\\me\\.claude'), true);
  assert.equal(isWslPath('//wsl.localhost/Ubuntu/home'), true);
  assert.equal(isWslPath('C:\\Users\\me\\.claude'), false);
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '\\\\wsl$\\Ubuntu\\home\\me\\.claude';
  try {
    assert.ok(!claudeRoots().some((r) => r.includes('wsl')));
  } finally {
    process.env.CLAUDE_CONFIG_DIR = prev;
  }
});
