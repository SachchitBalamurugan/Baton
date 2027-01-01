import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadClaudeTranscript } from '../src/core/claude';
import { loadCodexTranscript } from '../src/core/codex';
import { checkEdits, codexOutcome, patchAttempts, summarizeByFile, type FileCheck } from '../src/core/edits';
import { buildBrief, checkTranscriptEdits } from '../src/core/handoff';
import type { Transcript } from '../src/core/types';

// A throwaway home, so the brief's shared-memory section never reads the real ~/.baton.
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-edits-')));
process.env.BATON_TEST_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

let n = 0;
function newProject(): string {
  const dir = path.join(home, `proj${++n}`);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  return dir;
}
const iso = (m: number) => new Date(Date.UTC(2027, 0, 1, 10, m)).toISOString();

/** Claude Code transcript lines: tool calls from the assistant and tool answers from the "user". */
function claudeFile(project: string, lines: any[]): string {
  const f = path.join(project, '..', `claude-${n}.jsonl`);
  const full = [{ type: 'user', cwd: project, sessionId: `c${n}`, timestamp: iso(0), uuid: 'u0', message: { role: 'user', content: 'Fix the payments bug' } }, ...lines];
  fs.writeFileSync(f, full.map((l) => JSON.stringify({ cwd: project, sessionId: `c${n}`, ...l })).join('\n') + '\n');
  return f;
}
const call = (id: string, name: string, input: any, m: number) => ({
  type: 'assistant',
  timestamp: iso(m),
  uuid: `a-${id}`,
  message: { id: `msg-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const answer = (id: string, content: string, isError = false, m = 0) => ({
  type: 'user',
  timestamp: iso(m),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
});

function codexFile(project: string, lines: any[]): string {
  const f = path.join(project, '..', `codex-${n}.jsonl`);
  const full = [
    { timestamp: iso(0), type: 'session_meta', payload: { id: `x${n}`, timestamp: iso(0), cwd: project } },
    { timestamp: iso(0), type: 'event_msg', payload: { type: 'user_message', message: 'Fix the payments bug' } },
    ...lines,
  ];
  fs.writeFileSync(f, full.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return f;
}
const patchCall = (id: string, patch: string, m: number) => ({ timestamp: iso(m), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: id, input: patch } });
const patchOut = (id: string, output: string, m: number) => ({ timestamp: iso(m), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output } });

const files = (t: Transcript, project: string): FileCheck[] => checkTranscriptEdits({ project }, t);
const verdictOf = (fc: FileCheck[], name: string) => fc.find((f) => path.basename(f.path) === name)?.verdict;

test('Claude: an edit cut off before its result, with the old text still on disk, did not land', () => {
  const p = newProject();
  const file = path.join(p, 'src', 'pay.ts');
  fs.writeFileSync(file, 'const retries = 0;\nexport {};\n');
  const t = loadClaudeTranscript(claudeFile(p, [call('e1', 'Edit', { file_path: file, old_string: 'const retries = 0;', new_string: 'const retries = 3;' }, 1)]));
  assert.equal(t.edits.length, 1);
  assert.equal(t.edits[0].result, 'none');
  const fc = files(t, p);
  assert.equal(verdictOf(fc, 'pay.ts'), 'not-landed');
  assert.match(fc[0].checks[0].reason, /no result was recorded, so it was probably cut off, and the file still has the old text/);
});

test('Claude: a failed edit and a rejected edit did not land', () => {
  const p = newProject();
  const a = path.join(p, 'src', 'a.ts');
  const b = path.join(p, 'src', 'b.ts');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'two\n');
  const t = loadClaudeTranscript(
    claudeFile(p, [
      call('e1', 'Edit', { file_path: a, old_string: 'uno', new_string: 'ONE' }, 1),
      answer('e1', '<tool_use_error>String to replace not found in file.</tool_use_error>', true, 1),
      call('e2', 'Edit', { file_path: b, old_string: 'two', new_string: 'TWO' }, 2),
      answer('e2', "The user doesn't want to proceed with this tool use. The tool use was rejected.", true, 2),
    ]),
  );
  assert.deepEqual(t.edits.map((e) => e.result), ['error', 'error']);
  const fc = files(t, p);
  assert.equal(verdictOf(fc, 'a.ts'), 'not-landed');
  assert.match(fc[0].checks[0].reason, /String to replace not found/);
  assert.equal(verdictOf(fc, 'b.ts'), 'not-landed');
  assert.match(fc[1].checks[0].reason, /the user rejected it/);
});

test('Claude: an edit changed again by a later edit counts as replaced, and the file as on disk', () => {
  const p = newProject();
  const file = path.join(p, 'src', 'pay.ts');
  fs.writeFileSync(file, 'const retries = 5; // final\n');
  const t = loadClaudeTranscript(
    claudeFile(p, [
      call('e1', 'Edit', { file_path: file, old_string: 'const retries = 0;', new_string: 'const retries = 3;' }, 1),
      answer('e1', 'The file has been updated.', false, 1),
      call('e2', 'Edit', { file_path: file, old_string: 'const retries = 3;', new_string: 'const retries = 5; // final' }, 2),
      answer('e2', 'The file has been updated.', false, 2),
    ]),
  );
  const fc = files(t, p);
  assert.equal(fc.length, 1);
  assert.equal(fc[0].verdict, 'landed');
  assert.deepEqual(fc[0].checks.map((c) => c.verdict), ['replaced', 'landed']);
});

test('Claude: an edit someone changed afterwards cannot be confirmed', () => {
  const p = newProject();
  const file = path.join(p, 'src', 'pay.ts');
  fs.writeFileSync(file, 'const retries = 9;\n');
  const t = loadClaudeTranscript(
    claudeFile(p, [call('e1', 'Edit', { file_path: file, old_string: 'const retries = 0;', new_string: 'const retries = 3;' }, 1), answer('e1', 'ok', false, 1)]),
  );
  const fc = files(t, p);
  assert.equal(fc[0].verdict, 'unclear');
  assert.match(fc[0].checks[0].reason, /said it worked, but neither the old nor the new text/);
});

test('Claude: writes, MultiEdit, CRLF files and a deletion edit', () => {
  const p = newProject();
  const w1 = path.join(p, 'src', 'new.ts');
  const w2 = path.join(p, 'src', 'half.ts');
  const w3 = path.join(p, 'src', 'never.ts');
  const me = path.join(p, 'src', 'multi.ts');
  const crlf = path.join(p, 'src', 'win.ts');
  const del = path.join(p, 'src', 'del.ts');
  fs.writeFileSync(w1, 'export const a = 1;\n');
  fs.writeFileSync(w2, 'old contents\n');
  fs.writeFileSync(me, 'alpha = 2\nbeta = 1\n');
  fs.writeFileSync(crlf, 'line one\r\nline two\r\n');
  fs.writeFileSync(del, 'keep\n');
  const t = loadClaudeTranscript(
    claudeFile(p, [
      call('w1', 'Write', { file_path: w1, content: 'export const a = 1;\n' }, 1),
      answer('w1', 'File created', false, 1),
      call('w2', 'Write', { file_path: w2, content: 'brand new contents\n' }, 2),
      call('w3', 'Write', { file_path: w3, content: 'x' }, 3),
      answer('w3', 'EACCES: permission denied', true, 3),
      call('m1', 'MultiEdit', { file_path: me, edits: [{ old_string: 'alpha = 1', new_string: 'alpha = 2' }, { old_string: 'beta = 1', new_string: 'beta = 2' }] }, 4),
      answer('m1', 'ok', false, 4),
      call('c1', 'Edit', { file_path: crlf, old_string: 'line two', new_string: 'line two\nline three' }, 5),
      call('d1', 'Edit', { file_path: del, old_string: 'drop me\n', new_string: '' }, 6),
      answer('d1', 'ok', false, 6),
    ]),
  );
  fs.writeFileSync(crlf, 'line one\r\nline two\r\nline three\r\n');
  const fc = files(t, p);
  assert.equal(verdictOf(fc, 'new.ts'), 'landed');
  assert.equal(verdictOf(fc, 'half.ts'), 'unclear', 'a cut-off write over an existing file: old or new can not be told');
  assert.equal(verdictOf(fc, 'never.ts'), 'not-landed');
  assert.equal(verdictOf(fc, 'multi.ts'), 'unclear', 'half of a MultiEdit on disk is not called landed');
  assert.equal(verdictOf(fc, 'win.ts'), 'landed', 'CRLF on disk still matches an LF edit');
  assert.equal(verdictOf(fc, 'del.ts'), 'landed', 'the deleted text is gone');
});

test('Claude: the same tool call logged twice is one attempt', () => {
  const p = newProject();
  const file = path.join(p, 'src', 'x.ts');
  const c = call('e1', 'Write', { file_path: file, content: 'x' }, 1);
  const t = loadClaudeTranscript(claudeFile(p, [c, { ...c, uuid: 'again' }]));
  assert.equal(t.edits.length, 1);
});

test('Codex patch parsing: update hunks, add, delete, move', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/pay.ts',
    '*** Move to: src/payments.ts',
    '@@ function charge',
    ' function charge() {',
    '-  return retry(0);',
    '+  return retry(3);',
    ' }',
    '@@',
    '-// TODO',
    '+// done',
    '*** Add File: src/new.ts',
    '+export const x = 1;',
    '+export const y = 2;',
    '*** Delete File: src/old.ts',
    '*** End Patch',
  ].join('\n');
  const a = patchAttempts(patch, iso(1), 'c1');
  assert.deepEqual(a.map((x) => [x.op, x.file]), [['edit', 'src/pay.ts'], ['create', 'src/new.ts'], ['delete', 'src/old.ts']]);
  assert.equal(a[0].moveTo, 'src/payments.ts');
  assert.deepEqual(a[0].changes, [
    { old: 'function charge() {\n  return retry(0);\n}', new: 'function charge() {\n  return retry(3);\n}' },
    { old: '// TODO', new: '// done' },
  ]);
  assert.equal(a[1].content, 'export const x = 1;\nexport const y = 2;');
});

test('Codex tool output: exit codes, Success text and failures', () => {
  assert.equal(codexOutcome(JSON.stringify({ output: 'Success. Updated the following files:\nM a.ts\n', metadata: { exit_code: 0 } }))?.result, 'ok');
  assert.equal(codexOutcome(JSON.stringify({ output: 'boom', metadata: { exit_code: 1 } }))?.result, 'error');
  assert.equal(codexOutcome('Success. Updated the following files:\nM a.ts')?.result, 'ok');
  assert.equal(codexOutcome('apply_patch verification failed: Failed to find expected lines')?.result, 'error');
  assert.equal(codexOutcome('done'), null);
});

test('Codex: landed, failed, cut off, added, deleted and moved files', () => {
  const p = newProject();
  fs.writeFileSync(path.join(p, 'src', 'ok.ts'), 'a = 2\n');
  fs.writeFileSync(path.join(p, 'src', 'fail.ts'), 'b = 1\n');
  fs.writeFileSync(path.join(p, 'src', 'cut.ts'), 'c = 1\n');
  fs.writeFileSync(path.join(p, 'src', 'added.ts'), 'export const z = 1;\n');
  fs.writeFileSync(path.join(p, 'src', 'kept.ts'), 'still here\n');
  fs.writeFileSync(path.join(p, 'src', 'from.ts'), 'old home\n');
  const t = loadCodexTranscript(
    codexFile(p, [
      patchCall('p1', '*** Begin Patch\n*** Update File: src/ok.ts\n@@\n-a = 1\n+a = 2\n*** End Patch', 1),
      patchOut('p1', JSON.stringify({ output: 'Success.', metadata: { exit_code: 0 } }), 1),
      patchCall('p2', '*** Begin Patch\n*** Update File: src/fail.ts\n@@\n-b = 0\n+b = 2\n*** End Patch', 2),
      patchOut('p2', 'apply_patch verification failed: Failed to find expected lines', 2),
      patchCall('p3', '*** Begin Patch\n*** Update File: src/cut.ts\n@@\n-c = 1\n+c = 2\n*** End Patch', 3),
      patchCall('p4', '*** Begin Patch\n*** Add File: src/added.ts\n+export const z = 1;\n*** Delete File: src/kept.ts\n*** Update File: src/from.ts\n*** Move to: src/to.ts\n@@\n-old home\n+new home\n*** End Patch', 4),
      { timestamp: iso(4), type: 'event_msg', payload: { type: 'patch_apply_end', call_id: 'p4', success: true, stdout: '', stderr: '' } },
      patchOut('p4', 'something unreadable', 4),
    ]),
  );
  assert.deepEqual(t.filesTouched, ['src/ok.ts', 'src/fail.ts', 'src/cut.ts', 'src/added.ts', 'src/kept.ts', 'src/from.ts']);
  assert.equal(t.edits.find((e) => e.file === 'src/added.ts')?.result, 'ok', "Codex's own patch event wins over output text");
  const fc = files(t, p);
  assert.equal(verdictOf(fc, 'ok.ts'), 'landed');
  assert.equal(verdictOf(fc, 'fail.ts'), 'not-landed');
  assert.equal(verdictOf(fc, 'cut.ts'), 'not-landed');
  assert.match(fc.find((f) => f.path.endsWith('cut.ts'))!.checks[0].reason, /probably cut off/);
  assert.equal(verdictOf(fc, 'added.ts'), 'landed');
  assert.equal(verdictOf(fc, 'kept.ts'), 'not-landed', 'a delete whose file is still there did not land');
  assert.equal(verdictOf(fc, 'to.ts'), 'not-landed', 'a move whose target is missing did not land');
});

test('Codex: apply_patch through the shell, with a heredoc, is read too', () => {
  const p = newProject();
  fs.writeFileSync(path.join(p, 'src', 'sh.ts'), 'v = 2\n');
  const cmd = ['bash', '-lc', "apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: src/sh.ts\n@@\n-v = 1\n+v = 2\n*** End Patch\nEOF"];
  const t = loadCodexTranscript(
    codexFile(p, [
      { timestamp: iso(1), type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 's1', arguments: JSON.stringify({ command: cmd }) } },
      { timestamp: iso(1), type: 'response_item', payload: { type: 'function_call_output', call_id: 's1', output: JSON.stringify({ output: 'Done!', metadata: { exit_code: 0 } }) } },
    ]),
  );
  assert.equal(t.edits.length, 1);
  assert.equal(t.edits[0].result, 'ok');
  assert.equal(verdictOf(files(t, p), 'sh.ts'), 'landed');
  assert.equal(t.commands.length, 0, 'a patch is not listed as a command');
});

test('notebook edits are checked by cell text and cell id', () => {
  const p = newProject();
  const nb = path.join(p, 'a.ipynb');
  fs.writeFileSync(nb, JSON.stringify({ cells: [{ id: 'c1', cell_type: 'code', source: ['x = 1\n', 'print(x)'] }] }));
  const attempts = [
    { tool: 'NotebookEdit', file: nb, op: 'notebook' as const, notebook: { cellId: 'c1', source: 'x = 1\nprint(x)', mode: 'replace' }, result: 'ok' as const },
    { tool: 'NotebookEdit', file: nb, op: 'notebook' as const, notebook: { cellId: 'c1', source: '', mode: 'delete' }, result: 'none' as const },
  ];
  const checks = checkEdits(attempts, { baseDir: p });
  assert.equal(checks[0].verdict, 'landed');
  assert.equal(checks[1].verdict, 'not-landed');
});

test('brief section from a staged mid-edit stop, without git', () => {
  const p = newProject();
  const done = path.join(p, 'src', 'retry.ts');
  const cut = path.join(p, 'src', 'charge.ts');
  fs.writeFileSync(done, 'export const MAX_RETRIES = 3;\n');
  fs.writeFileSync(cut, 'export function charge() {\n  return send();\n}\n');
  const t = loadClaudeTranscript(
    claudeFile(p, [
      call('e1', 'Write', { file_path: done, content: 'export const MAX_RETRIES = 3;\n' }, 1),
      answer('e1', 'File created', false, 1),
      call('e2', 'Edit', { file_path: cut, old_string: '  return send();', new_string: '  return withRetry(send, MAX_RETRIES);' }, 2),
    ]),
  );
  const brief = buildBrief({ from: 'claude', to: 'codex', project: p, now: new Date(iso(5)) }, t, null);
  assert.match(brief, /## Its edits, checked against the disk/);
  assert.match(brief, /This folder has no git, so this check is the only record of what changed\./);
  assert.match(brief, /Not on disk \(1 file\)\. Redo these if they are still needed:\n\n- src[\\/]charge\.ts: edit at 10:02 UTC\. No result was recorded, so it was probably cut off, and the file still has the old text\./);
  assert.match(brief, /```diff\n  -   return send\(\);\n  \+   return withRetry\(send, MAX_RETRIES\);\n  ```/);
  assert.match(brief, /On disk \(1 file\):\n\n- src[\\/]retry\.ts \(written\)/);
  assert.doesNotMatch(brief, /## Git state/);
  assert.match(brief, /open the files above/);
  assert.doesNotMatch(brief, /—/, 'no em dashes');
});

test('brief section in a git repo, Codex to Claude', () => {
  const p = newProject();
  const g = (...args: string[]) => execFileSync('git', args, { cwd: p, stdio: 'ignore' });
  try {
    g('init', '-q');
  } catch {
    return; // no git on this machine
  }
  fs.writeFileSync(path.join(p, 'src', 'api.ts'), 'limit = 10\n');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const t = loadCodexTranscript(codexFile(p, [patchCall('p1', '*** Begin Patch\n*** Update File: src/api.ts\n@@\n-limit = 10\n+limit = 50\n*** End Patch', 1)]));
  const brief = buildBrief({ from: 'codex', to: 'claude', project: p, now: new Date(iso(5)) }, t, null);
  assert.match(brief, /Baton compared each of the 1 file edit in the Codex transcript/);
  assert.match(brief, /The git state below shows every changed file\./);
  assert.match(brief, /Not on disk \(1 file\)/);
  assert.match(brief, /## Git state/);
});

test('a transcript with no edits says so', () => {
  const p = newProject();
  const t = loadClaudeTranscript(claudeFile(p, []));
  const brief = buildBrief({ from: 'claude', to: 'codex', project: p }, t, null);
  assert.match(brief, /No file edits were found in the Claude Code transcript\./);
  assert.equal(summarizeByFile([]).length, 0);
});
