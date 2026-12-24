// The auto-mode context nudge: the pure decisions. register.tsx holds the hooks.
//
// While the checkout's unit has `auto.on` in state.yaml, the first time the main
// conversation's context passes THRESHOLD_PERCENT in a session, the model gets
// one note: at the nearest stopping point, and at the latest before it ends its
// turn, write the handoff and restart, even when the next step waits on the
// user. It goes on a tool result (hidden from the person; the model reads it
// before its next step), or, if the session goes idle above the threshold
// before any tool result carried it, as one turn of its own after IDLE_MS.
//
// Once per session, never again: no reminder as the context grows, none when the
// session stops without restarting (the user's choice, 2026-12-16; both existed
// before, for KAR-13450's session that ended its turn without restarting). A
// restart or a /clear is a new session id, so that session can get its own.
//
// Switched off in Claude Code since keel 2.53.3 (the user's choice, 2026-12-24: its sessions work
// well past this fill), unless the session's environment has KEEL_CLAUDE_NUDGE=1 (register.tsx).
//
// Codex runs the same rule from its hooks (scripts/keel-hook, scripts/auto-nudge.ts): the hook reads
// THRESHOLD_PERCENT below with sed, so keep that line's form, and the note comes from here.

/** Context fill (a whole percentage, as `$.session.usage().context.percent`) at which the note is due. */
export const THRESHOLD_PERCENT = 50

/** How long the session must stay idle before the note is submitted as a turn. */
export const IDLE_MS = 30_000

export const NUDGE_NOTE =
  `Context is past ${THRESHOLD_PERCENT}% (auto-mode). At the nearest stopping point, and at the latest before you end ` +
  'your turn: if the phase is nearly done, finish it and mark it; otherwise wrap up the current step. Stop what your ' +
  'shells left running (`keel session restart --stop-shells`), write the handoff (where in the phase you are, and what ' +
  'was running), then restart (`keel session restart`, allowed under auto) and resume in the new session. ' +
  'Do it even when the next step waits on the user (a release, an answer, a review): never end a turn past the ' +
  'limit without restarting. The handoff alone does not count; the fresh session does the waiting. ' +
  'This note comes once.'

export type NudgeFacts = {
  /** The unit's `auto.on`; false or unknown when there is no unit. */
  autoOn: boolean | undefined
  /** Phase 1 (context) is in progress: it stays with the user, so no nudge (and no restart) then. */
  phaseOneOpen?: boolean
  /** The last measured context fill, a whole percentage; undefined before the first response. */
  percent: number | undefined
  /** This session's id. */
  sessionId: string
  /** The note was already given in this session. */
  given: boolean
}

/** Whether the note is due: auto on, not in Phase 1, the fill at or past the threshold, not yet given in this session. */
export function nudgeDue({ autoOn, phaseOneOpen, percent, given }: NudgeFacts): boolean {
  if (autoOn !== true || phaseOneOpen === true || given) return false
  return percent !== undefined && Number.isFinite(percent) && percent >= THRESHOLD_PERCENT
}

/** Whether an idle session should get the note as a turn: due, and no tool result carried it. */
export function idleNudgeDue(facts: NudgeFacts, status: 'busy' | 'waiting' | 'idle'): boolean {
  return status === 'idle' && nudgeDue(facts)
}
