import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeHome } from './helpers';
import { dismissMessage, inboxFile, inboxStamp, inProject, readInbox, takeInbox, tell } from '../src/core/inbox';
import { ASK_ENV, askArgv, askPrompt, runAsk } from '../src/core/ask';
import { spawnSpec } from '../src/core/launch';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { commandFile, fileOwner, installSlashCommands, renderCommand, slashCommands } from '../src/cli/slash';
import { setupSlashCommands } from '../src/cli/setup';
import { parseArgs } from '../src/cli/index';

const h = makeHome();
test.after(() => h.cleanup());

// ---------- inbox ----------

test('tell appends a message with folder and time, and inbox reads it back', () => {
  const m = tell({ to: 'codex', cwd: h.project, text: '  Check the "api" tests\nthen run lint  ' });
  assert.equal(m.from, 'claude', 'defaults to the other agent');
  assert.equal(m.kind, 'message');
  assert.equal(m.cwd, path.resolve(h.project));
  assert.ok(Date.parse(m.at) > 0);
  assert.equal(m.text, 'Check the "api" tests\nthen run lint');
  const line = fs.readFileSync(inboxFile('codex'), 'utf8').trim();
  assert.equal(JSON.parse(line).id, m.id);
  assert.deepEqual(readInbox('codex').map((x) => x.id), [m.id]);
  assert.equal(readInbox('claude').length, 0);
  assert.throws(() => tell({ to: 'claude', cwd: h.project, text: '   ' }), /empty/);
  takeInbox();
});

test('inbox filters by folder, and take clears only what it returns', () => {
  const other = path.join(h.home, 'code', 'other');
  fs.mkdirSync(other, { recursive: true });
  const a = tell({ to: 'claude', cwd: h.project, text: 'one', now: new Date('2026-12-16T10:00:00Z') });
  const b = tell({ to: 'claude', cwd: path.join(h.project, 'src'), text: 'two', now: new Date('2026-12-16T10:01:00Z') });
  const c = tell({ to: 'claude', cwd: other, text: 'elsewhere' });
  const d = tell({ to: 'codex', cwd: h.project, text: 'for codex' });
  assert.ok(inProject(path.join(h.project, 'src'), h.project));
  assert.ok(!inProject(other, h.project));
  assert.ok(!inProject(h.project + '-old', h.project), 'a sibling with the same prefix is not inside');

  assert.deepEqual(readInbox('claude', h.project).map((x) => x.text), ['one', 'two']);
  const taken = takeInbox('claude', h.project);
  assert.deepEqual(taken.map((x) => x.id), [a.id, b.id]);
  assert.deepEqual(readInbox('claude').map((x) => x.id), [c.id], 'other folders stay');
  assert.deepEqual(readInbox('codex').map((x) => x.id), [d.id], 'other agent stays');
  assert.equal(takeInbox('claude', h.project).length, 0);

  const before = inboxStamp();
  assert.ok(dismissMessage(c.id));
  assert.ok(!dismissMessage(c.id));
  assert.notEqual(inboxStamp(), before);
  assert.equal(readInbox().length, 1);
  takeInbox();
  assert.equal(readInbox().length, 0);
});

test('inbox skips broken lines and keeps handoff details', () => {
  fs.appendFileSync(inboxFile('codex'), 'not json\n{"id":1}\n');
  const m = tell({ to: 'codex', from: 'claude', kind: 'handoff', cwd: h.project, text: 'brief ready', brief: '.baton/handoffs/x.md', prompt: 'Read it' });
  const got = readInbox('codex');
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, 'handoff');
  assert.equal(got[0].brief, '.baton/handoffs/x.md');
  assert.equal(got[0].prompt, 'Read it');
  assert.ok(dismissMessage(m.id));
  assert.equal(fs.readFileSync(inboxFile('codex'), 'utf8').trim(), 'not json\n{"id":1}', 'lines it cannot read are left as they were');
});

// ---------- baton ask ----------

test('ask runs the other agent read-only and keeps the question off the command line', () => {
  const codex = askArgv('codex', DEFAULT_SETTINGS);
  assert.deepEqual(codex, { command: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'] });
  const claude = askArgv('claude', { ...DEFAULT_SETTINGS, claudeCommand: 'C:\\tools\\claude.cmd' });
  assert.deepEqual(claude, { command: 'C:\\tools\\claude.cmd', args: ['-p', '--permission-mode', 'plan'] });
  // On Windows a .cmd shim goes through cmd.exe; with the question on stdin nothing needs escaping.
  const win = spawnSpec(claude, 'win32', { COMSPEC: 'cmd.exe', PATH: '' });
  assert.equal(win.file, 'cmd.exe');
  assert.equal(win.args, '/d /s /c "C:\\tools\\claude.cmd -p --permission-mode plan"');
});

test('ask prompt names the asker, points at shared memory and carries the question', () => {
  const p = askPrompt({ from: 'claude', to: 'codex', cwd: h.project, question: '  Why does `npm test` fail?\nIt says "boom".  ', memory: '- Use pnpm' });
  assert.match(p, /^\[Baton ask\] Claude Code is working in this folder/);
  assert.ok(p.includes(h.project));
  assert.match(p, /\.baton\/memory\.md/);
  assert.match(p, /do not change anything/);
  assert.ok(p.includes('- Use pnpm'));
  assert.ok(p.trimEnd().endsWith('Why does `npm test` fail?\nIt says "boom".'));
  assert.match(askPrompt({ from: 'user', to: 'claude', cwd: h.project, question: 'q', memory: '' }), /The user is working/);
});

test('an agent started by baton ask cannot ask again', async () => {
  process.env[ASK_ENV] = '1';
  try {
    const r = await runAsk({ to: 'codex', from: 'claude', cwd: h.project, question: 'q', settings: DEFAULT_SETTINGS });
    assert.equal(r.code, 3);
    assert.match(r.errors, /loop/);
  } finally {
    delete process.env[ASK_ENV];
  }
});

test('ask reports a missing agent without starting anything', async () => {
  const r = await runAsk({ to: 'codex', from: 'claude', cwd: h.project, question: 'q', settings: { ...DEFAULT_SETTINGS, codexCommand: path.join(h.home, 'no-such-codex') } });
  assert.equal(r.code, 127);
  assert.match(r.errors, /Couldn't find/);
});

test('ask and tell take their flags', () => {
  const p = parseArgs(['ask', 'codex', 'why is it slow?', '--timeout', '3', '--from', 'user']);
  assert.deepEqual(p._, ['ask', 'codex', 'why is it slow?']);
  assert.equal(p.flags.timeout, '3');
  assert.equal(p.flags.from, 'user');
  assert.equal(parseArgs(['memory', 'add', '--by', 'codex', 'x']).flags.by, 'codex');
});

// ---------- slash command files ----------

test('slash commands cover both agents with matching names', () => {
  const list = slashCommands('baton');
  const names = (a: string) => list.filter((c) => c.agent === a).map((c) => c.invoke).sort();
  assert.deepEqual(names('claude'), ['/ask-codex', '/handoff-to-codex', '/inbox', '/share', '/tell-codex']);
  assert.deepEqual(names('codex'), ['/prompts:ask-claude', '/prompts:handoff-to-claude', '/prompts:inbox', '/prompts:share', '/prompts:tell-claude']);
  for (const c of list) {
    const text = renderCommand(c);
    assert.ok(text.startsWith('---\ndescription: '), 'frontmatter comes first');
    assert.ok(!/\u2014/.test(text), 'no em dashes');
    // Codex reads $UPPERCASE words as named arguments, so only $ARGUMENTS may appear.
    assert.deepEqual([...text.matchAll(/\$[A-Z0-9_]+/g)].map((m) => m[0]).filter((x) => x !== '$ARGUMENTS'), []);
    if (c.agent === 'claude') assert.match(text, /^allowed-tools: Bash\(baton /m);
    else assert.doesNotMatch(text, /allowed-tools/);
  }
  const ask = list.find((c) => c.name === 'ask-codex')!;
  assert.match(renderCommand(ask), /baton ask codex "<question>"/);
  assert.match(renderCommand(ask), /\$ARGUMENTS/);
});

test('installer writes missing files, updates its own, and never overwrites yours', () => {
  const dry = installSlashCommands({ dryRun: true, baton: 'baton' });
  assert.equal(dry.length, 10);
  assert.ok(dry.every((s) => s.status === 'add' && !s.done));
  assert.ok(!fs.existsSync(path.join(h.home, '.claude', 'commands')), 'dry run writes nothing');

  const first = installSlashCommands({ baton: 'baton' });
  assert.ok(first.every((s) => s.status === 'add' && s.done));
  const claudeAsk = path.join(h.home, '.claude', 'commands', 'ask-codex.md');
  const codexAsk = path.join(h.home, '.codex', 'prompts', 'ask-claude.md');
  assert.ok(fs.existsSync(claudeAsk));
  assert.ok(fs.existsSync(codexAsk));
  assert.equal(fileOwner(fs.readFileSync(claudeAsk, 'utf8')), 'ours');

  assert.ok(installSlashCommands({ baton: 'baton' }).every((s) => s.status === 'same'));

  // You edit one, and you already had your own /share: both are left alone.
  const share = commandFile(slashCommands().find((c) => c.agent === 'claude' && c.name === 'share')!);
  fs.appendFileSync(claudeAsk, '\nAlso ask about tests.\n');
  fs.writeFileSync(share, 'my own share command\n');
  assert.equal(fileOwner(fs.readFileSync(claudeAsk, 'utf8')), 'theirs');
  assert.equal(fileOwner('my own share command\n'), 'theirs');
  assert.equal(fileOwner(null), 'missing');

  // A new Baton version (different command text) updates only untouched files.
  const next = installSlashCommands({ baton: 'node /opt/baton/bin/baton.js' });
  const by = (f: string) => next.find((s) => s.file === f)!.status;
  assert.equal(by(claudeAsk), 'kept');
  assert.equal(by(share), 'kept');
  assert.equal(by(codexAsk), 'update');
  assert.match(fs.readFileSync(claudeAsk, 'utf8'), /Also ask about tests/);
  assert.equal(fs.readFileSync(share, 'utf8'), 'my own share command\n');
  assert.match(fs.readFileSync(codexAsk, 'utf8'), /node \/opt\/baton\/bin\/baton\.js ask claude/);

  // Windows line endings (an editor saved it) still count as untouched.
  const crlf = fs.readFileSync(codexAsk, 'utf8').replace(/\n/g, '\r\n');
  fs.writeFileSync(codexAsk, crlf);
  assert.equal(fileOwner(crlf), 'ours');
});

test('setup lists the command files it would write', () => {
  fs.rmSync(path.join(h.home, '.codex', 'prompts'), { recursive: true, force: true });
  const steps = setupSlashCommands({ dryRun: true, baton: 'baton' });
  const codex = steps.filter((s) => s.agent === 'codex');
  assert.equal(codex.length, 5);
  assert.ok(codex.every((s) => s.note === 'dry run' && /^write .*prompts.*\(\/prompts:/.test(s.action)));
  assert.ok(steps.some((s) => s.agent === 'claude' && /left it alone/.test(s.note || '')));
  assert.ok(!fs.existsSync(path.join(h.home, '.codex', 'prompts')));
});
