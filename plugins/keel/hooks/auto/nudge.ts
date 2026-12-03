// The auto-mode context nudge: the pure decisions. register.tsx holds the hooks.
//
// While the checkout's unit has `auto.on` in state.yaml, the first time the main
// conversation's context passes THRESHOLD_PERCENT in a session, the model gets
// one note: finish or wrap up, write the handoff, restart. It goes on a tool
// result (hidden from the person; the model reads it before its next step), or,
// if the session goes idle above the threshold before any tool result carried
// it, as one turn of its own after IDLE_MS. Once per session id.

/** Context fill (a whole percentage, as `$.session.usage().context.percent`) at which the note is due. */
export const THRESHOLD_PERCENT = 50

/** How long the session must stay idle before the backup submits the note as a turn. */
export const IDLE_MS = 30_000

export const NUDGE_NOTE =
  `Context is past ${THRESHOLD_PERCENT}% (auto-mode). If the phase is nearly done: finish it, mark it, write the handoff, ` +
  'then restart (`claude-keel-restart`, allowed under auto). Otherwise: wrap up the current step, write a ' +
  'handoff saying where in the phase you are, restart, and resume the same phase.'

export type NudgeFacts = {
  /** The unit's `auto.on`; false or unknown when there is no unit. */
  autoOn: boolean | undefined
  /** Phase 1 (context) is in progress: it stays with the user, so no nudge (and no restart) then. */
  phaseOneOpen?: boolean
  /** The last measured context fill, a whole percentage; undefined before the first response. */
  percent: number | undefined
  /** This session's id. */
  sessionId: string
  /** The session id the note was already given in (the state atom), if any. */
  nudgedSession: string | null | undefined
}

/** Whether the note is due now: auto on, context at or past the threshold, not yet given in this session. */
export function nudgeDue({ autoOn, phaseOneOpen, percent, sessionId, nudgedSession }: NudgeFacts): boolean {
  if (autoOn !== true || phaseOneOpen === true) return false
  if (percent === undefined || !Number.isFinite(percent) || percent < THRESHOLD_PERCENT) return false
  return nudgedSession !== sessionId
}

/** Whether the idle backup should submit the note: the same test, and only while the session is idle. */
export function idleNudgeDue(facts: NudgeFacts, status: 'busy' | 'waiting' | 'idle'): boolean {
  return status === 'idle' && nudgeDue(facts)
}
