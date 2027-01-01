export type AgentKind = 'claude' | 'codex';
export type TabKind = AgentKind | 'shell';

export interface SessionInfo {
  agent: AgentKind;
  id: string;
  /** Working directory the session ran in (its project). */
  cwd: string;
  /** Short human title: the agent's own summary, or the first prompt. */
  title: string;
  /** First real user prompt, if found. */
  firstPrompt?: string;
  createdAt: number;
  updatedAt: number;
  file: string;
  sizeBytes: number;
  gitBranch?: string;
  model?: string;
}

export interface Turn {
  role: 'user' | 'assistant';
  text: string;
  ts?: string;
}

export interface Transcript {
  agent: AgentKind;
  sessionId: string;
  cwd: string;
  turns: Turn[];
  /** Files the agent edited or created, newest last. */
  filesTouched: string[];
  /** Every file edit the agent tried, in order, with what the transcript says came of it. */
  edits: EditAttempt[];
  /** Commands the agent ran, newest last. */
  commands: string[];
  /** Usage-limit messages found in the transcript. */
  limitHits: { ts?: string; text: string }[];
}

/**
 * What the transcript recorded for one edit: the tool said it worked, said it failed, said
 * nothing (cut off), or answered in a way that doesn't say either.
 */
export type EditResult = 'ok' | 'error' | 'none' | 'unknown';

/** One replaced block of text: what was there before, and what the agent meant to put there. */
export interface EditChange {
  old: string;
  new: string;
}

/** One file edit the agent tried, from its transcript. */
export interface EditAttempt {
  /** Tool name as the transcript has it (Edit, Write, MultiEdit, NotebookEdit, apply_patch). */
  tool: string;
  /** Path as the agent wrote it (absolute for Claude Code, usually relative for Codex). */
  file: string;
  ts?: string;
  /** edit: replace blocks. write: whole file. create: new file. delete: remove it. notebook: one cell. */
  op: 'edit' | 'write' | 'create' | 'delete' | 'notebook';
  changes?: EditChange[];
  /** Whole-file content for write and create. */
  content?: string;
  /** Codex patches can rename the file they update. */
  moveTo?: string;
  notebook?: { cellId?: string; source: string; mode: string };
  result: EditResult;
  /** Short text of the tool's answer, kept when it failed. */
  resultText?: string;
  /** Tool call id, used to match the answer to the call. */
  callId?: string;
}
