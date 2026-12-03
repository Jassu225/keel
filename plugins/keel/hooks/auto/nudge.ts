// The auto-mode context nudge: the pure decisions. register.tsx holds the hooks.
//
// While the checkout's unit has `auto.on` in state.yaml, the first time the main
// conversation's context passes THRESHOLD_PERCENT in a session, the model gets
// a note: finish or wrap up, write the handoff, restart. It goes on a tool
// result (hidden from the person; the model reads it before its next step), or,
// if the session goes idle above the threshold before any tool result carried
// it, as one turn of its own after IDLE_MS.
//
// A restart starts a new session id, so a session still above the threshold
// under the same id has not restarted (a compaction keeps the id but drops the
// fill below it). Such a session is reminded: on the next tool result once the
// fill has grown STEP_PERCENT past the last note, and on every message the
// person sends (prompt.submit), where the note rides along as hidden context.
// (KAR-13450, 2026-12-03: the note came, the handoff was written, the turn
// ended waiting on a release, no restart ran, and nothing reminded it.)

/** Context fill (a whole percentage, as `$.session.usage().context.percent`) at which the note is due. */
export const THRESHOLD_PERCENT = 50

/** After a note, the fill must grow this many points before a tool result carries it again. */
export const STEP_PERCENT = 10

/** How long the session must stay idle before the backup submits the note as a turn. */
export const IDLE_MS = 30_000

const RESTART_ALWAYS =
  'Restart even when the next step waits on the user (a release, an answer, a review): the handoff alone does ' +
  'not count, and the fresh session does the waiting.'

export const NUDGE_NOTE =
  `Context is past ${THRESHOLD_PERCENT}% (auto-mode). If the phase is nearly done: finish it, mark it, write the handoff, ` +
  'then restart (`claude-keel-restart`, allowed under auto). Otherwise: wrap up the current step, write a ' +
  `handoff saying where in the phase you are, restart, and resume the same phase. ${RESTART_ALWAYS}`

/** The note again, in a session that was given it and has not restarted. */
export function repeatNote(percent: number, onPrompt: boolean): string {
  const now = onPrompt
    ? 'Answer this message (if it asks for more than a small step, do the step, then hand off the rest), then write or update the handoff and restart'
    : 'Wrap up the current step, write or update the handoff and restart'
  return (
    `Context is at ${Math.round(percent)}% (auto-mode) and this session has not restarted since the note to restart. ` +
    `${now} (\`claude-keel-restart\`, allowed under auto). ${RESTART_ALWAYS}`
  )
}

export type NudgeFacts = {
  /** The unit's `auto.on`; false or unknown when there is no unit. */
  autoOn: boolean | undefined
  /** Phase 1 (context) is in progress: it stays with the user, so no nudge (and no restart) then. */
  phaseOneOpen?: boolean
  /** The last measured context fill, a whole percentage; undefined before the first response. */
  percent: number | undefined
  /** This session's id. */
  sessionId: string
  /** The session id the note was last given in (the state atom), if any. */
  nudgedSession: string | null | undefined
  /** The fill when it was last given in that session; absent in an older atom (taken as THRESHOLD_PERCENT). */
  nudgedPercent?: number
}

/** Auto on, not in Phase 1, and the fill at or past the threshold. */
function overThreshold({ autoOn, phaseOneOpen, percent }: NudgeFacts): percent is number {
  if (autoOn !== true || phaseOneOpen === true) return false
  return percent !== undefined && Number.isFinite(percent) && percent >= THRESHOLD_PERCENT
}

/**
 * Whether a tool result should carry the note now: over the threshold, and either not yet given in
 * this session or given at a fill STEP_PERCENT points lower (no restart ran since).
 */
export function nudgeDue(facts: NudgeFacts): boolean {
  if (!overThreshold(facts)) return false
  if (facts.nudgedSession !== facts.sessionId) return true
  return facts.percent! >= (facts.nudgedPercent ?? THRESHOLD_PERCENT) + STEP_PERCENT
}

/** Whether a message the person sends should carry the note: over the threshold, whatever was given before. */
export function promptNudgeDue(facts: NudgeFacts): boolean {
  return overThreshold(facts)
}

/** The text for a due note: the first one in this session, or a reminder. */
export function noteFor(facts: NudgeFacts, onPrompt: boolean): string {
  return facts.nudgedSession === facts.sessionId ? repeatNote(facts.percent ?? THRESHOLD_PERCENT, onPrompt) : NUDGE_NOTE
}

/** Whether the idle backup should submit the note: the same test, and only while the session is idle. */
export function idleNudgeDue(facts: NudgeFacts, status: 'busy' | 'waiting' | 'idle'): boolean {
  return status === 'idle' && nudgeDue(facts)
}
