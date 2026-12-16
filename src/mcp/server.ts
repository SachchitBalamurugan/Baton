import readline from 'node:readline';
import path from 'node:path';
import { addMemory, readMemory, removeMemory, searchMemory, type Scope } from '../core/memory';
import { createHandoff } from '../core/handoff';
import { listSessions } from '../core/sessions';
import { allUsage } from '../core/usage';
import type { AgentKind } from '../core/types';

/**
 * A tiny MCP server over stdio (newline-delimited JSON-RPC 2.0) so Claude Code and Codex
 * can read and write the same shared memory. No SDK dependency on purpose.
 */

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: any, ctx: Ctx): unknown;
}

interface Ctx {
  project: string;
  client: string;
}

const scopeProp = { type: 'string', enum: ['project', 'global'], description: 'project (default) or global' };

export const TOOLS: ToolDef[] = [
  {
    name: 'memory_list',
    description: 'List the shared memory that Claude Code and Codex both use for this project (and global facts). Read this at the start of a task.',
    inputSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['project', 'global', 'all'] } } },
    run: (a, ctx) => {
      const scope = a.scope || 'all';
      const proj = scope === 'global' ? [] : readMemory('project', ctx.project);
      const glob = scope === 'project' ? [] : readMemory('global');
      return { project: ctx.project, entries: [...proj, ...glob] };
    },
  },
  {
    name: 'memory_add',
    description:
      'Save one durable fact to shared memory (a decision, convention, gotcha, or where something lives) so the other agent and later sessions know it. One short line. Never store secrets.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, scope: scopeProp, tags: { type: 'array', items: { type: 'string' } } },
      required: ['text'],
    },
    run: (a, ctx) => {
      if (typeof a.text !== 'string' || !a.text.trim()) throw new Error('text is required');
      if (a.text.length > 1000) throw new Error('keep memory entries under 1000 characters');
      const scope: Scope = a.scope === 'global' ? 'global' : 'project';
      return addMemory({ scope, project: ctx.project, text: a.text, by: ctx.client, tags: Array.isArray(a.tags) ? a.tags.map(String) : [] });
    },
  },
  {
    name: 'memory_search',
    description: 'Search shared memory (project and global) by words.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: (a, ctx) => ({ entries: searchMemory(String(a.query || ''), ctx.project) }),
  },
  {
    name: 'memory_remove',
    description: 'Remove a shared memory entry that is wrong or out of date, by its id from memory_list.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, scope: scopeProp }, required: ['id'] },
    run: (a, ctx) => ({ removed: removeMemory(a.scope === 'global' ? 'global' : 'project', String(a.id), ctx.project) }),
  },
  {
    name: 'sessions_list',
    description: 'List recent Claude Code and Codex sessions in this project (newest first).',
    inputSchema: { type: 'object', properties: { agent: { type: 'string', enum: ['claude', 'codex'] }, limit: { type: 'number' } } },
    run: (a, ctx) =>
      listSessions({ project: ctx.project, agent: a.agent, limit: Math.min(Number(a.limit) || 10, 50) }).map((s) => ({
        agent: s.agent,
        id: s.id,
        title: s.title,
        updatedAt: new Date(s.updatedAt).toISOString(),
        branch: s.gitBranch,
      })),
  },
  {
    name: 'usage_status',
    description: 'How much of the Claude and Codex usage windows is used, so you can warn the user before running out.',
    inputSchema: { type: 'object', properties: {} },
    run: () => allUsage(),
  },
  {
    name: 'handoff_create',
    description:
      'Write a handoff brief (task, recent conversation, files changed, git state, memory) so the other agent can continue this work. Returns the file path and the prompt to start the other agent with.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string', enum: ['claude', 'codex'] }, reason: { type: 'string' } },
    },
    run: (a, ctx) => {
      const from: AgentKind = a.from === 'codex' || a.from === 'claude' ? a.from : /codex/i.test(ctx.client) ? 'codex' : 'claude';
      const to: AgentKind = from === 'claude' ? 'codex' : 'claude';
      const h = createHandoff({ from, to, project: ctx.project, reason: a.reason });
      return { file: h.file, relPath: h.relPath, prompt: h.prompt, startWith: to === 'codex' ? `codex "${h.prompt}"` : `claude "${h.prompt}"` };
    },
  },
];

export function handleMessage(msg: any, ctx: Ctx): any | null {
  const id = msg?.id;
  const isRequest = id !== undefined && id !== null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: isRequest ? id : null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return isRequest ? err(-32600, 'Invalid request') : null;
  switch (msg.method) {
    case 'initialize': {
      const want = msg.params?.protocolVersion;
      const name = msg.params?.clientInfo?.name;
      if (typeof name === 'string' && name) ctx.client = /codex/i.test(name) ? 'codex' : /claude/i.test(name) ? 'claude' : name;
      return ok({
        protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'baton', version: '0.1.0' },
        instructions:
          'Baton shared memory is shared between Claude Code and Codex. Call memory_list at the start of a task, and memory_add for lasting decisions or conventions. Use handoff_create if you are about to run out of usage.',
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return err(-32602, `Unknown tool: ${msg.params?.name}`);
      try {
        const result = tool.run(msg.params?.arguments || {}, ctx);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (e: any) {
        return ok({ content: [{ type: 'text', text: `Error: ${e?.message || e}` }], isError: true });
      }
    }
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return isRequest ? err(-32601, `Method not found: ${msg.method}`) : null;
  }
}

export function runMcpServer(project = process.env.BATON_PROJECT || process.cwd()): void {
  const ctx: Ctx = { project: path.resolve(project), client: 'agent' };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      const r = handleMessage(m, ctx);
      if (r) send(r);
    }
  });
  rl.on('close', () => process.exit(0));
}
