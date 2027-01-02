// lib/agents.ts — the agents a ticket can run in: the one list the board reads.
//
// An agent is an id (`app` in a ticket's state.yaml, `agent` in the project's shared settings
// and in this Mac's override). Another agent is one more entry here and a logo in
// components/icons.tsx. A missing value is Claude Code; one this version doesn't know is shown by its
// id, never as Claude Code (keel's own list is plugins/keel/scripts/lib/agents.mjs, which decides what
// a start uses; this one only names and shows them).
import type { WorkUnitDoc } from './types';

export interface AgentInfo {
  id: string;
  /** What the board calls it. */
  name: string;
  /** The program that starts it, looked up on this Mac's PATH (lib/agentsServer.ts). */
  binary: string;
  /** Counts on a Mac only once it was set up there (keel setup <id>): its program alone doesn't. */
  isOptIn?: boolean;
}

export const AGENTS: readonly AgentInfo[] = [
  { id: 'claude', name: 'Claude Code', binary: 'claude' },
  { id: 'codex', name: 'Codex', binary: 'codex' },
  { id: 'grok', name: 'Grok Build', binary: 'grok', isOptIn: true },
];

/** The agents a project's master can run in (keel's claude-keel-master). */
export const MASTER_APPS: readonly string[] = ['claude', 'codex'];

/** The agents a picker offers: an opt-in one only where it is set up here, or already chosen. */
export const offeredAgents = (installed: Record<string, boolean>, ...chosen: (string | null | undefined)[]): AgentInfo[] =>
  AGENTS.filter((a) => !a.isOptIn || installed[a.id] === true || chosen.includes(a.id));

export const DEFAULT_AGENT = 'claude';

/** The id as stored, when it is one of the list's; anything else is Claude Code: for a picker, which needs one of its choices. */
export function agentId(v: unknown): string {
  return typeof v === 'string' && AGENTS.some((a) => a.id === v) ? v : DEFAULT_AGENT;
}

/** The list's entry for an id: Claude Code's when there is none, its own id as the name when this version doesn't know it. */
export function agentInfo(v: unknown): AgentInfo {
  if (typeof v === 'string' && v && !AGENTS.some((a) => a.id === v)) return { id: v, name: v, binary: v };
  const id = agentId(v);
  return AGENTS.find((a) => a.id === id) as AgentInfo;
}

/** The agent of a ticket: the top-level `app` of its state.yaml, which the card keeps whole as `state`. */
export function agentOf(unit: Pick<WorkUnitDoc, 'state'> | null | undefined): AgentInfo {
  return agentInfo(unit?.state?.app);
}
