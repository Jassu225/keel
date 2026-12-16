export type PhaseStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'REVISITING'
  | 'COMPLETED'
  | 'SKIPPED'
  | 'INVALIDATED'

export type WorkflowPhase = {
  number: number
  name: string
  status: PhaseStatus
  /** The Claude session id that started the phase; null when state.yaml has none (older phases). */
  session: string | null
  /** The plan's and the implementation's iterations, each with the session that started it; empty for the rest. */
  iterations: { session: string | null }[]
}

/** state.yaml's top-level `auto:` block; absent there reads as off. */
export type AutoMode = {
  on: boolean
  /** ISO 8601, when it was last turned on or off; '' when absent. */
  since: string
  /** Who turned it: `you`, `keel-start-ticket`, `board` or a peer name; '' when absent. */
  by: string
}

/** The keel workflow unit (ticket or project) that owns this checkout. */
export type WorkflowUnit = {
  kind: 'ticket' | 'project'
  /** `KAR-123` for a ticket; projects have none. */
  identifier: string | null
  name: string
  url: string
  phases: WorkflowPhase[]
  /** The workflow version (WORKFLOW-VERSIONS.md): 1 numbers the plan 9 and the implementation 10, 2 numbers them 3 and 4. */
  version: number
  /** Auto-mode for the unit (state.yaml `auto:`); `on: false` when the file has none. */
  auto: AutoMode
}

/** The figures the statusline row shows besides the workflow, refreshed on a timer. */
export type StatusFacts = {
  limits: { kind: string; percentUsed: number; resetsAt?: string }[]
  /** The minute (epoch ms / 60000) the figures were read; reset countdowns count from it. */
  minute: number
}

/** A Slack thread recorded in state.yaml, by its label in the pane. */
export type ThreadLink = { label: string; channel: string | null; url: string | null }

/** Everything state.yaml records about the unit, for the project pane. */
export type ProjectInfo = {
  kind: 'ticket' | 'project'
  /** The sources the project names in its profile (linear, slack, vercel…): which parts the pane shows. */
  sources: string[]
  identifier: string | null
  name: string
  url: string
  status: string | null
  priority: string | null
  estimate: number | null
  /** Ticket assignee, or project lead. */
  owner: { role: 'Assignee' | 'Lead'; name: string } | null
  dueDate: string | null
  labels: string[]
  parentProject: { name: string; url: string | null } | null
  initiatives: string[]
  /** A project's phase tickets (PRD, prototype, TAD, plan) by label. */
  relatedTickets: { label: string; identifier: string; url: string }[]
  phases: {
    number: number
    label: string
    status: string
    startedAt: string | null
    endedAt: string | null
    iterations: number
    /** Each run (the phase itself, or each iteration): which phase the time log's events fell in. */
    runs: { startedAt: string; endedAt: string | null }[]
  }[]
  threads: ThreadLink[]
  prs: { url: string; number: string; branch: string | null; createdAt: string | null; reviewThread: ThreadLink | null }[]
  worktree: string | null
  /** state.yaml's directory: the unit's workflow folder. */
  workflowDir: string
}

/** The ticket's Linear state, fetched live while the project pane is open. */
export type LinearStatus = {
  name: string
  /** Linear's state type: triage, backlog, unstarted, started, completed, canceled. */
  type: string
  /** `#rrggbb`: the state's own color, else its type's default. */
  color: string
  /** The minute (epoch ms / 60000) it was fetched: a refetch in the same minute writes nothing. */
  checkedMinute: number
}

/** The newest Vercel preview deployment of a PR's branch. */
export type PreviewDeploy = {
  /** Vercel's deployment id (`dpl_…`). */
  id: string
  branch: string
  /** Vercel's state: QUEUED, INITIALIZING, BUILDING, READY, ERROR, CANCELED. */
  state: string
  /** This build's own https URL: a new one every push. */
  url: string | null
  /** The branch's https alias, the same for every build of the branch: what the preview links open. */
  branchUrl: string | null
  /** The deployment's page on vercel.com (build logs). */
  inspectorUrl: string | null
  sha: string | null
  /** Epoch ms the deployment was created. */
  createdAt: number
  checkedMinute: number
}

/**
 * The manual reload notice: the Keel plugins on disk differ from what this
 * session loaded, and the mod's own `/reload-plugins` gave up (it did not
 * take, it was refused, the store failed, or this session already tried it).
 */
export type ReloadNotice = {
  /** The target a reload would load: `keel@1.0.7,keel-board@0.3.0`. */
  target: string
  /** The changed plugins as the pill shows them: `keel 1.0.7, keel-board 0.3.0`. */
  label: string
}

declare module 'claude-code' {
  interface PluginState {
    keel: {
      workflowUnit: WorkflowUnit | null
      statusFacts: StatusFacts | null
      projectInfo: ProjectInfo | null
      linearStatus: LinearStatus | null
      /** Each PR branch's newest preview, by branch name; fetched while the project pane is open. */
      previewDeploys: Record<string, PreviewDeploy> | null
      /** Whether the project pane is open: the statusline's toggle reads `≡ less` then. */
      paneOpen: boolean
      /**
       * Minutes from the unit's time log: engaged per phase number (`-`: none in
       * progress — before the first phase, between phases), and engaged and agent
       * in all, overlaps counted once (so not the sum of the phases).
       */
      phaseTime: { byPhase: Record<string, number>; engaged: number; agent: number } | null
      /** Set when the Keel plugins should be reloaded by hand: a pill in the prompt hint row. */
      reloadNotice: ReloadNotice | null
      /**
       * The sessions (ids, the last 20) the auto-mode context nudge (hooks/auto) already gave its
       * note in: it goes once per session, and this outlives /reload-plugins. `sessionId`: before keel 2.19.
       */
      autoNudge: { sessionIds: string[]; sessionId?: string } | null
      /**
       * What the mod saw of each session (by session id) in state.yaml, for the plan-session rule
       * (hooks/auto/session-rule.ts): every phase's status and iteration count at the last read, and
       * `ran`, the phases that moved while that session ran. Outlives /reload-plugins. Only the
       * newest few sessions (by `seen`, when the entry was last written) are kept.
       */
      sessionPhases: Record<string, { unit: string; seen: number; last: Record<string, { status: string; iterations: number }>; ran: number[] }> | null
    }
  }
}
