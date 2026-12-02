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

export type PhaseStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED';

export interface Phase {
  number: number;
  name: string;
  status: PhaseStatus;
  started_at: string | null;
  ended_at: string | null;
  /** Engaged minutes in this phase, all iterations together; written by `keel-time --write`. */
  engaged_minutes?: number;
  /** The Claude session id that started the phase (written when the agent starts or resumes it; a resume overwrites it); absent = unknown, which never refuses anything. */
  session?: string;
  /** Who skipped the phase (status SKIPPED): the project's master, or the user. */
  skipped_by?: string;
  /** Phases 9 and 10: one entry per run; the current iteration number is the array length. */
  iterations?: PhaseIteration[];
}

/** One run of an iterating phase (9 or 10). */
export interface PhaseIteration {
  started_at: string | null;
  ended_at: string | null;
  /** The Claude session id that started this iteration; absent = unknown. */
  session?: string;
  /** Phase 10: the ks-docs substep's outcome (see /keel:project-manager). */
  docs?: Record<string, unknown>;
}

/** `auto:` in state.yaml: auto-mode for the unit. Absent = off. */
export interface AutoState {
  on: boolean;
  /** When it was last turned on or off (ISO 8601). */
  since: string;
  /** Who: `you` (/keel:auto), `keel-start-ticket`, `board`, or a peer name (device-run). */
  by: string;
  /** The exact `permissions.ask` rules (`Bash(git commit:*)`, …) turning auto on lifted from the worktree's settings.local.json; turning it off puts them back. */
  lifted_ask?: string[];
}

/** `time_spent:` in state.yaml: totals from the keel time log, written by `keel-time --write`. */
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
