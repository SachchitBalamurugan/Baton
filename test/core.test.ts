import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome } from './helpers';
import { listSessions, findSession, loadTranscript } from '../src/core/sessions';
import { listProjects, pinProject } from '../src/core/projects';
import { latestCodexRateLimits } from '../src/core/codex';
import { codexUsage, claudeUsage, activeBlock } from '../src/core/usage';
import { createHandoff } from '../src/core/handoff';
import { addMemory, readMemory, removeMemory, linkMemory, unlinkMemory, upsertBlock, BLOCK_START, searchMemory, isLinked } from '../src/core/memory';
import { DEFAULT_SETTINGS } from '../src/core/settings';

const h = makeHome();
test.after(() => h.cleanup());

test('finds Claude and Codex sessions for a project', () => {
  const all = listSessions({ project: h.project });
  assert.equal(all.length, 2, 'subagent transcript is ignored');
  const claude = all.find((s) => s.agent === 'claude')!;
  assert.equal(claude.id, h.claudeId);
  assert.equal(claude.title, 'Login page with forgot password');
  assert.equal(claude.firstPrompt, 'Add a login page with email and password');
  assert.equal(claude.gitBranch, 'main');
  const codex = all.find((s) => s.agent === 'codex')!;
  assert.equal(codex.id, h.codexId);
  assert.equal(codex.title, 'Write the REST API for todos', 'skips injected environment context');
  assert.equal(codex.gitBranch, 'feature/api');
  assert.equal(codex.model, 'gpt-test');
  assert.equal(findSession(h.codexId.slice(0, 8))?.id, h.codexId);
});

test('lists the project with session counts and pins new folders', () => {
  const extra = path.join(h.home, 'code', 'empty');
  fs.mkdirSync(extra, { recursive: true });
  pinProject(extra);
  const ps = listProjects();
  const demo = ps.find((p) => p.path === h.project)!;
  assert.equal(demo.claudeSessions, 1);
  assert.equal(demo.codexSessions, 1);
  assert.equal(ps[0].path, extra, 'pinned first');
});

test('extracts transcripts with files and commands', () => {
  const claude = loadTranscript(listSessions({ agent: 'claude' })[0]);
  assert.deepEqual(claude.turns.filter((t) => t.role === 'user').map((t) => t.text), ['Add a login page with email and password', 'Now add a forgot-password link']);
  assert.ok(claude.filesTouched[0].endsWith(path.join('src', 'login.tsx')));
  assert.deepEqual(claude.commands, ['npm test']);
  assert.equal(claude.limitHits.length, 1);
  const codex = loadTranscript(listSessions({ agent: 'codex' })[0]);
  assert.deepEqual(codex.filesTouched, ['api/todos.ts']);
  assert.deepEqual(codex.commands, ['ls -la']);
  assert.equal(codex.turns.at(-1)?.text, 'Added api/todos.ts with GET and POST.');
});

test('reads Codex rate limits exactly', () => {
  const rl = latestCodexRateLimits()!;
  assert.equal(rl.primary?.usedPercent, 63.5);
  assert.equal(rl.secondary?.usedPercent, 20);
  const u = codexUsage();
  assert.equal(u.exact, true);
  assert.equal(Math.round(u.percent!), 64);
  assert.match(u.summary, /Codex 64%, week 20%/);
});

test('Claude usage: limit message in the current window means limited', () => {
  const u = claudeUsage(Date.now(), DEFAULT_SETTINGS, { claudeLimitSamples: [], tabs: [] });
  assert.equal(u.limited, true);
  assert.equal(u.percent, 100);
});

test('Claude 5-hour blocks start on the hour and reset after 5h', () => {
  const H = 3600000;
  const base = Date.UTC(2026, 0, 1, 10, 20);
  const b = activeBlock([{ ts: base, tokens: 10 }, { ts: base + H, tokens: 5 }], base + 2 * H)!;
  assert.equal(b.start, Date.UTC(2026, 0, 1, 10));
  assert.equal(b.tokens, 15);
  assert.equal(activeBlock([{ ts: base, tokens: 10 }], base + 6 * H), null);
  const b2 = activeBlock([{ ts: base, tokens: 10 }, { ts: base + 5 * H, tokens: 7 }], base + 5 * H + 1)!;
  assert.equal(b2.tokens, 7);
});

test('shared memory: add, dedupe, search, remove, hand edits', () => {
  const a = addMemory({ scope: 'project', project: h.project, text: 'API uses cursor pagination', by: 'claude', tags: ['api'] });
  const again = addMemory({ scope: 'project', project: h.project, text: 'api uses cursor pagination', by: 'codex' });
  assert.equal(again.id, a.id, 'duplicate ignored');
  addMemory({ scope: 'global', text: 'Prefer pnpm over npm', by: 'user' });
  fs.appendFileSync(path.join(h.project, '.baton', 'memory.md'), '- Tests run with vitest\n');
  const proj = readMemory('project', h.project);
  assert.deepEqual(proj.map((e) => e.text), ['API uses cursor pagination', 'Tests run with vitest']);
  assert.equal(proj[0].by, 'claude');
  assert.deepEqual(proj[0].tags, ['api']);
  assert.equal(searchMemory('pagination', h.project)[0].id, a.id);
  assert.equal(searchMemory('pnpm', h.project)[0].scope, 'global');
  assert.ok(removeMemory('project', proj[1].id, h.project));
  assert.equal(readMemory('project', h.project).length, 1);
});

test('linking memory writes CLAUDE.md import and AGENTS.md copy, idempotently', () => {
  fs.writeFileSync(path.join(h.project, 'AGENTS.md'), '# Team rules\n\nUse tabs.\n');
  linkMemory(h.project);
  linkMemory(h.project);
  const claudeMd = fs.readFileSync(path.join(h.project, 'CLAUDE.md'), 'utf8');
  const agentsMd = fs.readFileSync(path.join(h.project, 'AGENTS.md'), 'utf8');
  assert.equal(claudeMd.split(BLOCK_START).length, 2);
  assert.match(claudeMd, /@\.baton\/memory\.md/);
  assert.match(agentsMd, /^# Team rules/);
  assert.match(agentsMd, /API uses cursor pagination/);
  assert.equal(agentsMd.split(BLOCK_START).length, 2);
  addMemory({ scope: 'project', project: h.project, text: 'Deploys go through GitHub Actions' });
  assert.match(fs.readFileSync(path.join(h.project, 'AGENTS.md'), 'utf8'), /Deploys go through GitHub Actions/, 'AGENTS.md copy refreshed');
  assert.ok(isLinked(h.project));
  unlinkMemory(h.project);
  assert.equal(fs.readFileSync(path.join(h.project, 'AGENTS.md'), 'utf8').trim(), '# Team rules\n\nUse tabs.');
  assert.ok(!isLinked(h.project));
});

test('upsertBlock replaces in place', () => {
  const a = upsertBlock('x\n', `${BLOCK_START}\none\n<!-- baton:memory:end -->`);
  const b = upsertBlock(a, `${BLOCK_START}\ntwo\n<!-- baton:memory:end -->`);
  assert.match(b, /two/);
  assert.doesNotMatch(b, /one/);
});

test('handoff brief carries task, stopping point, files, memory', () => {
  const hand = createHandoff({ from: 'claude', to: 'codex', project: h.project, reason: 'Claude hit its 5-hour limit', now: new Date('2026-12-16T12:00:00Z') });
  assert.ok(fs.existsSync(hand.file));
  assert.equal(hand.relPath, '.baton/handoffs/2026-12-16T12-00-00Z-claude-to-codex.md');
  assert.match(hand.brief, /# Handoff: Claude Code to Codex/);
  assert.match(hand.brief, /## Original task\n\nAdd a login page/);
  assert.match(hand.brief, /Latest request from the user:\n\n> Now add a forgot-password link/);
  assert.match(hand.brief, /- src[\\/]login\.tsx/);
  assert.match(hand.brief, /claude --resume 11111111/);
  assert.match(hand.brief, /API uses cursor pagination/);
  assert.match(hand.prompt, /\.baton\/handoffs\/.*claude-to-codex\.md/);
  assert.doesNotMatch(hand.prompt, /["%]/, 'prompt is safe to pass on a Windows command line');
});
