/**
 * The state.yaml `keel start` writes for a Linear ticket: its shape, how a
 * reopened ticket's old state is carried onto fresh Linear data, and the
 * auto-mode block (`--auto`; `/keel:auto` and keel-board write the same shape).
 */
import { workflowVersion, type AutoState, type Phase, type PrEntry, type SlackThread, type TimeSpent } from './workflow-types.js';

export interface TicketWorkflowState {
  /** The workflow version the ticket was started in (lib/workflow-types.ts); absent = 1. */
  version?: number;
  worktree_dir: string | null;
  /** Auto-mode; kept by a restart, set by --auto (and by /keel:auto and keel-board). */
  auto?: AutoState;
  /** The agent the ticket runs in (lib/agents.mjs); absent = Claude Code. Set at the ticket's start, never changed after (lockNote). */
  app?: string;
  ticket: {
    id: string;
    identifier: string;
    name: string;
    url: string;
    summary: string | null;
    dates: {
      created_at: string;
      updated_at: string;
      due_date: string | null;
    };
    priority: {
      value: number | null;
      name: string;
    };
    status: {
      id: string;
      name: string;
    } | null;
    labels: Array<{ id: string; name: string }>;
    assignee: {
      id: string;
      name: string;
    } | null;
    whoami: {
      id: string;
      name: string;
      username: string;
      email: string;
    } | null;
    estimate: number | null;
    parent_project: {
      id: string;
      name: string;
      url: string;
    } | null;
  };
  slack: {
    project_thread: SlackThread | null;
    release_thread: SlackThread | null;
  };
  prs: PrEntry[];
  phases: Phase[];
  time_spent?: TimeSpent;
}

/**
 * Carry the accumulated workflow forward onto freshly fetched ticket data.
 *
 * Linear owns the `ticket:` block -- a reopened ticket has a new status, and
 * may have picked up labels, an estimate or a different assignee since the
 * last run, so that half is always taken from `fresh`. Everything else is
 * history this script cannot re-derive, so it comes from `existing`.
 */
export function mergeWithExistingState(
  fresh: TicketWorkflowState,
  existing: TicketWorkflowState
): TicketWorkflowState {
  // A ticket finishes in the version it was started in: its phases keep their numbers.
  const { version: _fresh, ...rest } = fresh;
  const version = workflowVersion(existing);
  return {
    ...(version > 1 ? { version } : {}),
    ...rest,
    worktree_dir: existing.worktree_dir ?? fresh.worktree_dir,
    slack: {
      // `fresh.slack.project_thread` is already the existing thread when there
      // was one; it is only newly resolved when the old state had none.
      project_thread: fresh.slack.project_thread ?? existing.slack?.project_thread ?? null,
      release_thread: existing.slack?.release_thread ?? null
    },
    prs: existing.prs ?? [],
    phases: existing.phases?.length ? existing.phases : fresh.phases,
    // Time already spent survives a restart; `keel time --write` keeps it current.
    ...(existing.time_spent ? { time_spent: existing.time_spent } : {}),
    // Auto-mode survives a restart: it is the user's switch, not Linear's data.
    ...(existing.auto ? { auto: existing.auto } : {}),
    ...(existing.app ? { app: existing.app } : {})
  };
}

/**
 * The state with `auto` set, right after `worktree_dir` (the top of the file); `auto` null leaves the state as it is.
 */
export function withAutoBlock(state: TicketWorkflowState, auto: AutoState | null): TicketWorkflowState {
  if (!auto) return state;
  const { version, worktree_dir, auto: _old, ...rest } = state;
  return { ...(version === undefined ? {} : { version }), worktree_dir, auto, ...rest };
}

/** The block `--auto` writes: on, now, by $KEEL_AUTO_BY (a peer's name, from device-run) or keel-start-ticket (a stored value: keel-board reads it). */
export function autoBlock(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): AutoState {
  return { on: true, since: now.toISOString(), by: env.KEEL_AUTO_BY?.trim() || 'keel-start-ticket' };
}
