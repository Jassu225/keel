export interface SlackThread {
  channel_id: string;
  channel_name: string;
  ts: string;
  url: string | null;
}

/** @deprecated Legacy `slack.pr_review_threads[]` entries — new writes go to `PrEntry.review_thread` in the top-level `prs[]` array. */
export interface PrReviewThread {
  channel_id: string;
  channel_name: string;
  ts: string;
  url: string | null;
  pr_url: string | null;
}

/** A PR raised for this workflow. Written at PR-creation time; `review_thread` filled in when sent for review in Slack. */
export interface PrEntry {
  url: string;
  title: string | null;
  branch: string | null;
  target: string | null;
  created_at: string | null;
  review_thread: SlackThread | null;
}

export type PhaseStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED' | 'REVISITING' | 'INVALIDATED';

/**
 * The workflow version new state.yaml files are started in (top-level `version:`;
 * a file without it is version 1). WORKFLOW-VERSIONS.md says what each one is.
 *   1: phases 1, 2, 9 (plan), 10 (implementation)
 *   2: phases 1, 2, 3 (plan), 4 (implementation)
 */
export const WORKFLOW_VERSION = 2;

/** The plan's and the implementation's phase names: the same in every version, unlike their numbers. */
const PLAN = 'implementation-plan-creation';
const IMPLEMENT = 'implementation';

/**
 * The version of a parsed state.yaml. A file that lost its `version:` (an older
 * keel refreshed the ticket) is still known by its plan and implementation, when
 * they have only version 2's numbers: one entry at 9 or 10 makes it version 1,
 * whatever number a newer entry was given. The mod reads it the same way
 * (hooks/statusline/workflow.ts).
 */
export function workflowVersion(state: { version?: unknown; phases?: unknown } | null | undefined): number {
  const stated = Number(state?.version);
  if (stated) return stated;
  const phases = Array.isArray(state?.phases) ? (state.phases as ({ number?: unknown; name?: unknown } | null)[]) : [];
  const has = (plan: number, implement: number): boolean =>
    phases.some(p => (p?.name === PLAN && p.number === plan) || (p?.name === IMPLEMENT && p.number === implement));
  return has(3, 4) && !has(9, 10) ? 2 : 1;
}

/** Where the schema of that version is, under the scripts folder. */
export function schemaFile(kind: 'ticket' | 'unit', version: number): string {
  return `schemas/v${version}/${kind}-state.schema.json`;
}

export interface Phase {
  number: number;
  name: string;
  status: PhaseStatus;
  started_at: string | null;
  ended_at: string | null;
  /** Engaged minutes in this phase, all iterations together; written by `keel time --write`. */
  engaged_minutes?: number;
  /** The Claude session id that started the phase (written when the agent starts or resumes it; a resume overwrites it); absent = unknown, which never refuses anything. */
  session?: string;
  /** The sessions that worked on the phase, oldest first; written by `keel time --write` from the time log. `ended_at` null: still in it, or its end was never seen. */
  sessions?: { id: string; app?: string; started_at: string; ended_at: string | null }[];
  /** Who skipped the phase (status SKIPPED): the project's master, or the user. */
  skipped_by?: string;
  /** Each time the phase was redone because a later phase showed a problem in it. */
  revisits?: { reason: string; started_at: string | null; ended_at?: string | null }[];
  /** The plan and the implementation: one entry per run; the current iteration number is the array length. */
  iterations?: PhaseIteration[];
}

/** One run of an iterating phase (the plan or the implementation). */
export interface PhaseIteration {
  started_at: string | null;
  ended_at: string | null;
  /** The Claude session id that started this iteration; absent = unknown. */
  session?: string;
  /** The implementation: the knowledge-base substep's outcome (see /keel:project-manager). */
  docs?: Record<string, unknown>;
}

/** The state with `phases` as its last key: new phases are appended to the file's end (lib/state-time.ts). */
export function phasesLast<T extends { phases: Phase[] }>(state: T): T {
  const { phases, ...rest } = state;
  return { ...rest, phases } as T;
}

/** `auto:` in state.yaml: auto-mode for the unit. Absent = off. */
export interface AutoState {
  on: boolean;
  /** When it was last turned on or off (ISO 8601). */
  since: string;
  /** Who: `you` (/keel:auto), `keel-start-ticket`, `board`, or a peer name (device-run). */
  by: string;
  /** Retired (keel 2.5.0): auto no longer changes permission settings. Older files may still have it; keel-board drops it at the next change. */
  lifted_ask?: string[];
}

/** `time_spent:` in state.yaml: totals from the keel time log, written by `keel time --write`. */
export interface TimeSpent {
  engaged_minutes: number;
  idle_cutoff_minutes?: number;
  updated_at: string;
}

export interface SlackState {
  project_thread: SlackThread | null;
  pr_review_threads: PrReviewThread[];
  release_thread: SlackThread | null;
}
