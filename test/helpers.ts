import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A throwaway home folder with fake Claude Code and Codex transcripts. */
export function makeHome(): { home: string; project: string; claudeId: string; codexId: string; cleanup(): void } {
  // Long path form: Windows temp dirs can come back as 8.3 short names (RUNNER~1), which git expands.
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-test-')));
  const project = path.join(home, 'code', 'demo-app');
  fs.mkdirSync(project, { recursive: true });
  process.env.BATON_TEST_HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  delete process.env.BATON_HOME;

  const claudeId = '11111111-2222-3333-4444-555555555555';
  const cdir = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(cdir, { recursive: true });
  const t0 = Date.now() - 60 * 60 * 1000;
  const iso = (m: number) => new Date(t0 + m * 60000).toISOString();
  const claudeLines = [
    { type: 'user', cwd: project, sessionId: claudeId, gitBranch: 'main', timestamp: iso(0), uuid: 'u1', message: { role: 'user', content: 'Add a login page with email and password' } },
    { type: 'user', cwd: project, sessionId: claudeId, timestamp: iso(0), isMeta: true, message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    {
      type: 'assistant', cwd: project, sessionId: claudeId, timestamp: iso(1), uuid: 'a1', requestId: 'r1',
      message: { id: 'm1', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'I will create src/login.tsx.' }], usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 } },
    },
    {
      type: 'assistant', cwd: project, sessionId: claudeId, timestamp: iso(1), uuid: 'a2', requestId: 'r1',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: { file_path: path.join(project, 'src', 'login.tsx'), content: 'x' } }], usage: { input_tokens: 1000, output_tokens: 200 } },
    },
    { type: 'user', cwd: project, sessionId: claudeId, timestamp: iso(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    {
      type: 'assistant', cwd: project, sessionId: claudeId, timestamp: iso(3), uuid: 'a3', requestId: 'r2',
      message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 500, output_tokens: 50 } },
    },
    { type: 'user', cwd: project, sessionId: claudeId, timestamp: iso(4), uuid: 'u2', message: { role: 'user', content: 'Now add a forgot-password link' } },
    {
      type: 'assistant', cwd: project, sessionId: claudeId, timestamp: iso(5), uuid: 'a4', isApiErrorMessage: true,
      message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: '5-hour limit reached ∙ resets 3pm' }] },
    },
    { type: 'summary', summary: 'Login page with forgot password', leafUuid: 'a4' },
  ];
  fs.writeFileSync(path.join(cdir, `${claudeId}.jsonl`), claudeLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // Subagent transcripts must be ignored.
  fs.writeFileSync(path.join(cdir, `agent-abc.jsonl`), JSON.stringify({ type: 'user', cwd: project, sessionId: 'sub', message: { content: 'x' } }) + '\n');

  const codexId = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee';
  const d = new Date();
  const xdir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(xdir, { recursive: true });
  const now = Date.now();
  const x = (m: number) => new Date(now - (30 - m) * 60000).toISOString();
  const codexLines = [
    { timestamp: x(0), type: 'session_meta', payload: { id: codexId, timestamp: x(0), cwd: project, originator: 'codex_cli_rs', git: { branch: 'feature/api' } } },
    { timestamp: x(0), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { timestamp: x(0), type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>\n  <cwd>x</cwd>\n</environment_context>' } },
    { timestamp: x(1), type: 'event_msg', payload: { type: 'user_message', message: 'Write the REST API for todos' } },
    { timestamp: x(2), type: 'turn_context', payload: { model: 'gpt-test' } },
    { timestamp: x(3), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls -la'] }) } },
    { timestamp: x(4), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: api/todos.ts\n+x\n*** End Patch' } },
    { timestamp: x(5), type: 'event_msg', payload: { type: 'agent_message', message: 'Added api/todos.ts with GET and POST.' } },
    { timestamp: x(6), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 63.5, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 20, window_minutes: 10080, resets_in_seconds: 400000 } } } },
  ];
  fs.writeFileSync(path.join(xdir, `rollout-2026-12-16T10-00-00-${codexId}.jsonl`), codexLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  return { home, project, claudeId, codexId, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}
