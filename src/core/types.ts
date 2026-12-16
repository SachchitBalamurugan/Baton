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
  /** Commands the agent ran, newest last. */
  commands: string[];
  /** Usage-limit messages found in the transcript. */
  limitHits: { ts?: string; text: string }[];
}
