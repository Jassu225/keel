// The auto-mode context nudge: the pure decisions. register.tsx holds the hooks.
//
// While the checkout's unit has `auto.on` in state.yaml, the first time the main
// conversation's context passes THRESHOLD_PERCENT in a session, the model gets
// a note: at the nearest stopping point, and at the latest before it ends its
// turn, write the handoff and restart, even when the next step waits on the
// user. It goes on a tool result (hidden from the person; the model reads it
// before its next step), or, if the session goes idle above the threshold
// before any tool result carried it, as one turn of its own after IDLE_MS.
//
// A restart starts a new session id, so a session still above the threshold
// under the same id has not restarted (a compaction keeps the id but drops the
// fill below it). Such a session gets:
// - at its stop: when it ends a turn after the note without restarting, one
//   turn of its own after IDLE_MS saying it stopped past the limit, restart now
//   (once per session);
// - while it works on: the note again on a tool result each STEP_PERCENT points.
// The person's own messages never carry it.
// (KAR-13450, 2026-12-03: the note came, the handoff was written, the turn
// ended waiting on a release, no restart ran, and nothing reminded it.)

/** Context fill (a whole percentage, as `$.session.usage().context.percent`) at which the note is due. */
export const THRESHOLD_PERCENT = 50

/** After a note, the fill must grow this many points before a tool result carries it again. */
export const STEP_PERCENT = 10

/** How long the session must stay idle before a note is submitted as a turn. */
export const IDLE_MS = 30_000

const RESTART = '`keel session restart`, allowed under auto'

const NO_MATTER =
  'Do it even when the next step waits on the user (a release, an answer, a review): never end a turn past the ' +
  'limit without restarting. The handoff alone does not count; the fresh session does the waiting.'

export const NUDGE_NOTE =
  `Context is past ${THRESHOLD_PERCENT}% (auto-mode). At the nearest stopping point, and at the latest before you end ` +
  'your turn: if the phase is nearly done, finish it, mark it, write the handoff; otherwise wrap up the current step ' +
  `and write a handoff saying where in the phase you are. Then restart (${RESTART}) and resume in the new session. ` +
  NO_MATTER

/** The note again on a tool result, in a session that was given it and has not restarted. */
export function repeatNote(percent: number): string {
  return (
    `Context is at ${Math.round(percent)}% (auto-mode) and this session has not restarted since the note. ` +
    `Stop at the nearest point, write or update the handoff and restart (${RESTART}). ${NO_MATTER}`
  )
}

/** The note at the stop: the session ended a turn past the limit without restarting. */
export function stopNote(percent: number): string {
  return (
    `You ended your turn with context at ${Math.round(percent)}% (auto-mode) without restarting. Write or update the ` +
    `handoff now and restart (${RESTART}), whatever you are waiting for: the fresh session does the waiting.`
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
  /** The stop note was already given in that session. */
  stopReminded?: boolean
}

/** Auto on, not in Phase 1, and the fill at or past the threshold. */
function overThreshold({ autoOn, phaseOneOpen, percent }: NudgeFacts): boolean {
  if (autoOn !== true || phaseOneOpen === true) return false
  return percent !== undefined && Number.isFinite(percent) && percent >= THRESHOLD_PERCENT
}

const given = (facts: NudgeFacts): boolean => facts.nudgedSession === facts.sessionId

/**
 * Whether a tool result should carry the note now: over the threshold, and either not yet given in
 * this session or given at a fill STEP_PERCENT points lower (no restart ran since).
 */
export function nudgeDue(facts: NudgeFacts): boolean {
  if (!overThreshold(facts)) return false
  if (!given(facts)) return true
  return facts.percent! >= (facts.nudgedPercent ?? THRESHOLD_PERCENT) + STEP_PERCENT
}

/**
 * Whether an idle session should get a note as a turn: over the threshold and idle, and either the
 * note was never given here (no tool result carried it), or it was and the session stopped without
 * restarting (the stop note, once per session).
 */
export function idleNudgeDue(facts: NudgeFacts, status: 'busy' | 'waiting' | 'idle'): boolean {
  if (status !== 'idle' || !overThreshold(facts)) return false
  return !given(facts) || facts.stopReminded !== true
}

/** The text for a due note: the first in this session, else the stop note (idle) or a reminder (tool result). */
export function noteFor(facts: NudgeFacts, atStop: boolean): string {
  if (!given(facts)) return NUDGE_NOTE
  const percent = facts.percent ?? THRESHOLD_PERCENT
  return atStop ? stopNote(percent) : repeatNote(percent)
}
