import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome } from './helpers';
import { usageHistory } from '../src/core/usage';
import { codexUsageEvents } from '../src/core/codex';
import { claudeUsageEvents } from '../src/core/claude';

const h = makeHome();
test.after(() => h.cleanup());

const DAY = 24 * 3600 * 1000;
const now = Date.now();
const claudeDir = path.join(h.home, '.claude', 'projects', h.project.replace(/[^a-zA-Z0-9]/g, '-'));
const other = path.join(h.home, 'code', 'other-app');
fs.mkdirSync(other, { recursive: true });

function writeJsonl(file: string, lines: unknown[], mtime?: number) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// A resumed Claude session repeats message m1/r1 from the fixture: it must not count twice.
const mainFile = path.join(claudeDir, `${h.claudeId}.jsonl`);
fs.utimesSync(mainFile, (now - 55 * 60000) / 1000, (now - 55 * 60000) / 1000);
const resumedId = '99999999-2222-3333-4444-555555555555';
writeJsonl(path.join(claudeDir, `${resumedId}.jsonl`), [
  { type: 'user', cwd: h.project, sessionId: resumedId, timestamp: new Date(now - 50 * 60000).toISOString(), message: { role: 'user', content: 'Keep going' } },
  {
    type: 'assistant', cwd: h.project, sessionId: resumedId, timestamp: new Date(now - 59 * 60000).toISOString(), requestId: 'r1',
    message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'repeat' }], usage: { input_tokens: 1000, output_tokens: 200 } },
  },
  {
    type: 'assistant', cwd: h.project, sessionId: resumedId, timestamp: new Date(now - 49 * 60000).toISOString(), requestId: 'r9',
    message: { id: 'm9', role: 'assistant', content: [{ type: 'text', text: 'new' }], usage: { input_tokens: 300, output_tokens: 100, cache_creation_input_tokens: 100, cache_read_input_tokens: 9000 } },
  },
]);

// An older Claude session three days ago, in another project.
const oldTs = now - 3 * DAY;
const oldId = '77777777-2222-3333-4444-555555555555';
const oldDir = path.join(h.home, '.claude', 'projects', other.replace(/[^a-zA-Z0-9]/g, '-'));
writeJsonl(path.join(oldDir, `${oldId}.jsonl`), [
  { type: 'user', cwd: other, sessionId: oldId, timestamp: new Date(oldTs).toISOString(), message: { role: 'user', content: 'Old work' } },
  {
    type: 'assistant', cwd: other, sessionId: oldId, timestamp: new Date(oldTs + 60000).toISOString(), requestId: 'ro',
    message: { id: 'mo', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 4000, output_tokens: 1000 } },
  },
], oldTs + 60000);

// Too old for a 14 day history.
const ancientId = '66666666-2222-3333-4444-555555555555';
writeJsonl(path.join(oldDir, `${ancientId}.jsonl`), [
  { type: 'user', cwd: other, sessionId: ancientId, timestamp: new Date(now - 30 * DAY).toISOString(), message: { role: 'user', content: 'Ancient' } },
  {
    type: 'assistant', cwd: other, sessionId: ancientId, timestamp: new Date(now - 30 * DAY).toISOString(), requestId: 'ra',
    message: { id: 'ma', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 99999, output_tokens: 1 } },
  },
], now - 30 * DAY);

// A Codex session in the other project with running token totals.
const codexId = '0199bbbb-bbbb-7ccc-8ddd-eeeeeeeeeeee';
const usage = (input: number, cached: number, output: number) => ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output });
const ct = (m: number) => new Date(now - m * 60000).toISOString();
const xfile = path.join(h.home, '.codex', 'sessions', '2026', '01', '01', `rollout-2026-01-01T10-00-00-${codexId}.jsonl`);
writeJsonl(xfile, [
  { timestamp: ct(20), type: 'session_meta', payload: { id: codexId, timestamp: ct(20), cwd: other } },
  { timestamp: ct(19), type: 'event_msg', payload: { type: 'user_message', message: 'Speed up the build' } },
  // A resumed session starts from an earlier total: only this turn counts (3000 - 1000 + 500).
  { timestamp: ct(15), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(90000, 1000, 9000), last_token_usage: usage(3000, 1000, 500) } } },
  // Then the total grows by 2000 - 500 + 400 = 1900.
  { timestamp: ct(10), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(92000, 1500, 9400), last_token_usage: usage(2000, 500, 400) } } },
  // Same total again: nothing new.
  { timestamp: ct(9), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(92000, 1500, 9400), last_token_usage: usage(2000, 500, 400) } } },
]);

test('Codex usage events count what the running total grew by', () => {
  const ev = codexUsageEvents(xfile);
  assert.deepEqual(ev.map((e) => e.tokens), [2500, 1900]);
});

test('Claude usage events can skip messages seen in another file', () => {
  const seen = new Set<string>();
  const first = claudeUsageEvents(path.join(claudeDir, `${h.claudeId}.jsonl`), seen);
  assert.deepEqual(first.map((e) => e.tokens), [1200, 550]);
  const second = claudeUsageEvents(path.join(claudeDir, `${resumedId}.jsonl`), seen);
  assert.deepEqual(second.map((e) => e.tokens), [500], 'm1/r1 is not counted again');
});

test('usage history adds up tokens per day and per agent', () => {
  const hist = usageHistory({ days: 14, now });
  assert.equal(hist.days.length, 14);
  assert.equal(hist.days[13].day, localDay(now), 'today is last');
  assert.ok(hist.days.every((d, i) => i === 0 || d.start > hist.days[i - 1].start), 'oldest first');
  // 1200 + 550 from the fixture, 500 new in the resumed file, 5000 three days ago. The 30 day old file is left out.
  assert.equal(hist.totals.claude, 1200 + 550 + 500 + 5000);
  assert.equal(hist.totals.codex, 2500 + 1900);
  const old = hist.days.find((d) => d.day === localDay(oldTs + 60000))!;
  assert.equal(old.claude, 5000);
  const sum = (k: 'claude' | 'codex') => hist.days.reduce((n, d) => n + d[k], 0);
  assert.equal(sum('claude'), hist.totals.claude);
  assert.equal(sum('codex'), hist.totals.codex);
  assert.equal(usageHistory({ days: 3, now }).days.length, 3);
});

test('usage history ranks projects and sessions in the current window', () => {
  const hist = usageHistory({ days: 14, now });
  assert.ok(hist.window.claude, 'Claude has an active block');
  assert.equal(hist.window.claude!.tokens, 1200 + 550 + 500);
  assert.equal(hist.window.codex.tokens, 4400);
  assert.ok(hist.window.codex.end > now, 'Codex window ends at its reported reset');

  assert.deepEqual(hist.topSessions.map((s) => [s.session.agent, s.session.id, s.tokens]), [
    ['codex', codexId, 4400],
    ['claude', h.claudeId, 1750],
    ['claude', resumedId, 500],
  ]);
  assert.equal(hist.topSessions[0].session.cwd, other);
  assert.equal(hist.topSessions[0].session.title, 'Speed up the build');

  assert.deepEqual(hist.topProjects.map((p) => [p.name, p.tokens, p.claude, p.codex]), [
    ['other-app', 4400, 0, 4400],
    ['demo-app', 2250, 2250, 0],
  ]);
});
