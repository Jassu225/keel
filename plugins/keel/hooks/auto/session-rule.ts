// The plan-session rule: the plan (Phase 3) and the implementation (Phase 4) each get a session of
// their own (9 and 10 in a version 1 state.yaml: phaseNumbers). The pure decision; register.tsx holds the hooks that ask it.
//
//   plan       /keel:create_plan    refused in the session that ran Phase 1 or Phase 2
//   implement  /keel:implement-plan refused in the session that ran the plan (or one of its
//                                   iterations), unless it was skipped
//
// A phase with no `session` recorded (older units), no unit, or no session id never refuses on the
// record alone. The record is not all it goes on: the mod also watches state.yaml while the session
// runs and notes each phase whose status moved in this session (observePhases), so an agent that
// skipped the `session` bookkeeping is still caught.

import type { WorkflowUnit } from '../../types'
import { phaseNumbers } from '../statusline/workflow'

/** What the rule reads of a unit; without a version it is version 1. */
type RuleUnit = Pick<WorkflowUnit, 'phases'> & Partial<Pick<WorkflowUnit, 'version'>>

export type SessionRuleKind = 'plan' | 'implement'

/** What the mod saw of one session: each phase as of the last read, and the phases that moved while it ran. */
export type ObservedSession = {
  /** Which unit these readings are of (its identifier, else name): another unit starts a new baseline. */
  unit: string
  /** Phase number → status and iteration count at the last read. */
  last: Record<string, { status: string; iterations: number }>
  /** When this entry was last written (`$.clock.now()`), for keeping only the newest sessions. */
  seen: number
  /** Phase numbers whose status moved into IN_PROGRESS or COMPLETED, or that gained an iteration (the plan, the implementation), in this session. */
  ran: number[]
}

/**
 * Folds one read of the unit into what the session was seen to run. The first read of a session is its
 * baseline and marks nothing (a fresh session starting on COMPLETED or IN_PROGRESS phases ran none of
 * them); after that a phase that moves into IN_PROGRESS or COMPLETED, or an iterating phase that gains
 * an iteration, was worked by this session. A phase first seen later counts from NOT_STARTED.
 */
export function observePhases(
  before: ObservedSession | undefined,
  unit: RuleUnit & Partial<Pick<WorkflowUnit, 'identifier' | 'name'>>,
  now = 0,
): ObservedSession {
  const key = unit.identifier ?? unit.name ?? ''
  const prev = before && before.unit === key && before.last && Array.isArray(before.ran) ? before : undefined
  const last: ObservedSession['last'] = {}
  const ran = new Set(prev?.ran ?? [])
  const iterating = Object.values(phaseNumbers(unit.version))
  for (const p of unit.phases) {
    const now = { status: p.status as string, iterations: p.iterations.length }
    last[String(p.number)] = now
    if (!prev) continue
    const was = prev.last[String(p.number)] ?? { status: 'NOT_STARTED', iterations: 0 }
    const moved = was.status !== now.status && (now.status === 'IN_PROGRESS' || now.status === 'COMPLETED')
    const iterated = iterating.includes(p.number) && now.iterations > was.iterations
    if (moved || iterated) ran.add(p.number)
  }
  // A phase that left the file keeps its last reading: it is not news when it returns.
  for (const [n, v] of Object.entries(prev?.last ?? {})) if (!(n in last)) last[n] = v
  return { unit: key, seen: now, last, ran: [...ran].sort((a, b) => a - b) }
}

/** `keel:create_plan`, `/keel:create_plan` or `create_plan` → `plan`; likewise `implement-plan`; anything else null. */
export function ruleKindOf(name: string | undefined): SessionRuleKind | null {
  const bare = (name ?? '').trim().replace(/^\//, '').replace(/^keel:/, '')
  if (bare === 'create_plan' || bare === 'create-plan') return 'plan'
  if (bare === 'implement-plan') return 'implement'
  return null
}

/** How many sessions' readings the atom keeps: the newest by `seen`, the current one always. */
export const KEEP_SESSIONS = 5

/** An unchanged entry is written again (its `seen` renewed) only when this old, so the atom is not rewritten every tick. */
export const RENEW_MS = 3_600_000

export type ObservedSessions = Record<string, ObservedSession>

/**
 * The atom's next value after a read of the unit in session `id`, or null when nothing needs writing: the
 * session's entry (observePhases) with the sessions beyond the newest KEEP_SESSIONS dropped.
 */
export function recordObserved(
  all: ObservedSessions | null | undefined,
  id: string,
  unit: Parameters<typeof observePhases>[1],
  now: number,
): ObservedSessions | null {
  const sessions = all ?? {}
  const before = sessions[id]
  const next = observePhases(before, unit, now)
  const body = (o: ObservedSession | undefined) => JSON.stringify(o && { unit: o.unit, last: o.last, ran: o.ran })
  const isStale = before === undefined || !(now - before.seen < RENEW_MS)
  if (body(before) === body(next) && !isStale && Object.keys(sessions).length <= KEEP_SESSIONS) return null
  const merged = { ...sessions, [id]: body(before) === body(next) ? { ...next, seen: now } : next }
  const keep = Object.keys(merged)
    .filter(k => k !== id)
    .sort((a, b) => (merged[b]?.seen ?? 0) - (merged[a]?.seen ?? 0))
    .slice(0, KEEP_SESSIONS - 1)
  const out: ObservedSessions = { [id]: merged[id]! }
  for (const k of keep) out[k] = merged[k]!
  return out
}

/**
 * The phase this session already ran that bars the command, with the phase the command starts; null: allowed.
 * A phase counts as run when state.yaml records this session for it, or the mod saw it move in this session (`observed`).
 */
export function sessionConflict(
  unit: RuleUnit | null | undefined,
  sessionId: string | null | undefined,
  kind: SessionRuleKind,
  observed?: Pick<ObservedSession, 'ran'> | null,
): { ran: number; needs: number } | null {
  if (!unit || !sessionId) return null
  const phase = (n: number) => unit.phases.find(p => p.number === n)
  const { plan, implement } = phaseNumbers(unit.version)
  const seen = (n: number) => observed?.ran.includes(n) === true
  if (kind === 'plan') {
    for (const n of [1, 2]) if (phase(n)?.session === sessionId || seen(n)) return { ran: n, needs: plan }
    return null
  }
  const planned = phase(plan)
  if (!planned || planned.status === 'SKIPPED') return null
  if (planned.session === sessionId || planned.iterations.some(i => i.session === sessionId) || seen(plan)) return { ran: plan, needs: implement }
  return null
}

/** What a phase the rule names is, in either version: a plan has phases 1, 2, 3 of its own, so a bare number misleads. */
const RULE_PHASES: Record<number, string> = { 1: 'context', 2: 'research', 3: 'the plan', 4: 'the implementation', 9: 'the plan', 10: 'the implementation' }

/** The one line the model (and, for a typed command, the user) reads. */
export function conflictReason({ ran, needs }: { ran: number; needs: number }): string {
  return (
    `This session ran Phase ${ran} (${RULE_PHASES[ran]}); Phase ${needs} (${RULE_PHASES[needs]}) needs its own session. ` +
    'Outside auto-mode: ask the user to switch (keel session restart). In auto-mode: restart per keel-rules.'
  )
}

/** The refusal for `kind` in this session, or null when it may run. */
export function sessionRuleReason(
  unit: RuleUnit | null | undefined,
  sessionId: string | null | undefined,
  kind: SessionRuleKind,
  observed?: Pick<ObservedSession, 'ran'> | null,
): string | null {
  const conflict = sessionConflict(unit, sessionId, kind, observed)
  return conflict ? conflictReason(conflict) : null
}
