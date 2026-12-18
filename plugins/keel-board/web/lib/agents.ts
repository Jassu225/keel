// lib/agents.ts — the agents a ticket can run in: the one list the board reads.
//
// An agent is an id (`app` in a ticket's state.yaml, `agent` in the project's shared settings
// and in this Mac's override). A third agent is one more entry here and a logo in
// components/icons.tsx. An unknown or missing value counts as Claude Code (keel's own list is
// plugins/keel/scripts, which decides what a start uses; this one only names and shows them).
import type { WorkUnitDoc } from './types';

export interface AgentInfo {
  id: string;
  /** What the board calls it. */
  name: string;
  /** The program that starts it, looked up on this Mac's PATH (lib/agentsServer.ts). */
  binary: string;
}

export const AGENTS: readonly AgentInfo[] = [
  { id: 'claude', name: 'Claude Code', binary: 'claude' },
  { id: 'codex', name: 'Codex', binary: 'codex' },
];

export const DEFAULT_AGENT = 'claude';

/** The id as stored, when it is one of the list's; anything else (absent, a newer agent, junk) is Claude Code. */
export function agentId(v: unknown): string {
  return typeof v === 'string' && AGENTS.some((a) => a.id === v) ? v : DEFAULT_AGENT;
}

/** The list's entry for an id (an unknown id is Claude Code's). */
export function agentInfo(v: unknown): AgentInfo {
  const id = agentId(v);
  return AGENTS.find((a) => a.id === id) as AgentInfo;
}

/** The agent of a ticket: the top-level `app` of its state.yaml, which the card keeps whole as `state`. */
export function agentOf(unit: Pick<WorkUnitDoc, 'state'> | null | undefined): AgentInfo {
  return agentInfo(unit?.state?.app);
}

export const AUTO_REFUSAL = "Auto-mode isn't available for a Codex ticket yet.";

/** Why auto-mode can't be switched on for this ticket, or null (twin of src/lib/auto-state.ts autoRefusal). */
export function autoRefusal(unit: Pick<WorkUnitDoc, 'state'> | null | undefined): string | null {
  return agentOf(unit).id === 'codex' ? AUTO_REFUSAL : null;
}
