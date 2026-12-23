// Run: node --import tsx --test lib/state-time.spec.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parse } from 'yaml'

import { problem } from '../state-check.mjs'
import * as workflow from '../../hooks/statusline/workflow.ts'
import { phaseSpans, withTimeSpent } from './state-time.js'
import { phaseSessions, summarize } from './time-tracking.js'
import type { TimeEvent } from './time-tracking.js'

// The mod's file may load as CommonJS here (phase-guard.ts has why).
const { parseState } = ((workflow as { default?: typeof workflow }).default ?? workflow)
const MIN = 60_000
const at = (m: number, event: string, phase: string): TimeEvent => ({ ts: m * MIN, event, session: 's1', phase })

const STATE = `# yaml-language-server: $schema=~/.claude/plugins/keel/scripts/ticket-state.schema.json

# Linear Ticket Information
ticket:
  identifier: "KAR-1"

# Phases tracking
phases:
  - number: 1
    name: "context-creation"
    status: "COMPLETED"
    started_at: "2026-10-07T06:22:18Z"
    ended_at: "2026-10-07T06:46:58Z"
  - number: 9
    name: "implementation-plan-creation"
    status: "IN_PROGRESS"
    iterations:
      - started_at: "2026-10-08T05:08:52.000Z"
        ended_at: null
`

const summary = summarize([at(0, 'UserPromptSubmit', '1'), at(10, 'Stop', '1'), at(12, 'UserPromptSubmit', '9'), at(20, 'Stop', '9')])

test('writes each phase and the total, leaving the rest of the file as it was', () => {
  const out = withTimeSpent(STATE, summary, '2026-10-09T06:00:00.000Z')
  assert.ok(out)
  // iterations stays its phase's last key, and phases the file's: what an agent appends lands in them.
  assert.equal(
    out,
    STATE.replace('    ended_at: "2026-10-07T06:46:58Z"\n', '    ended_at: "2026-10-07T06:46:58Z"\n    engaged_minutes: 12\n')
      .replace('    iterations:\n', '    engaged_minutes: 8\n    iterations:\n')
      .replace('\n# Phases tracking\n', 'time_spent:\n  engaged_minutes: 20\n  idle_cutoff_minutes: 10\n  updated_at: "2026-10-09T06:00:00.000Z"\n\n# Phases tracking\n'),
  )
})

test('KAR-13750: a phase appended to the end of a file with time_spent in it is a phase', () => {
  const old = STATE + '# Time spent (written by keel time --write)\ntime_spent:\n  engaged_minutes: 20\n  idle_cutoff_minutes: 10\n  updated_at: "2026-10-09T06:00:00.000Z"\n'
  const broken = old + '  - number: 10\n    name: "implementation"\n    status: "IN_PROGRESS"\n'
  assert.ok(problem(broken), 'what happened: the file no longer parsed')
  assert.equal(withTimeSpent(broken, summary, '2026-10-09T06:00:00.000Z'), null, 'and is never rewritten')
  const now = withTimeSpent(old, summary, '2026-10-09T06:00:00.000Z')
  assert.ok(now)
  assert.match(now, /# Time spent \(written by keel time --write\)\ntime_spent:/)
  const next = now + '  - number: 10\n    name: "implementation"\n    status: "IN_PROGRESS"\n'
  assert.equal(problem(next), null)
  assert.deepEqual(parse(next).phases.map((p: { number: number }) => p.number), [1, 9, 10])
  const iteration = parse(now + '      - started_at: "2026-10-10T05:00:00Z"\n        ended_at: null\n')
  assert.equal(iteration.phases[1].iterations.length, 2)
})

const ev = (m: number, event: string, session: string, phase?: string, app?: string): TimeEvent => ({ ts: m * MIN, event, session, ...(phase ? { phase } : {}), ...(app ? { app } : {}) })

test('phaseSessions: who worked on which phase, when, in which app', () => {
  const got = phaseSessions([
    ev(0, 'SessionStart', 'a', undefined, 'claude'), ev(1, 'UserPromptSubmit', 'a', '1', 'claude'), ev(5, 'Stop', 'a', '1'),
    ev(6, 'UserPromptSubmit', 'a', '2'), ev(9, 'Stop', 'a', '2'), ev(10, 'SessionEnd', 'a', '2'),
    ev(11, 'SessionStart', 'b', '2', 'codex'), ev(12, 'UserPromptSubmit', 'b', '2', 'codex'), ev(20, 'Stop', 'b', '2'),
    ev(30, 'Notification', 'c', '2'), // a window left waiting did no work
    ev(40, 'UserPromptSubmit', 'd', '3'), ev(45, 'Stop', 'd'), // the phase was completed in that turn
  ])
  assert.deepEqual(got, {
    1: [{ id: 'a', app: 'claude', start: 1 * MIN, end: 5 * MIN }],
    2: [{ id: 'a', app: 'claude', start: 6 * MIN, end: 9 * MIN }, { id: 'b', app: 'codex', start: 12 * MIN, end: null }],
    3: [{ id: 'd', app: null, start: 40 * MIN, end: 40 * MIN }],
  })
})

test("sessions: written on their phase, one line each; another Mac's stay; the same again writes nothing", () => {
  const log = { 9: [{ id: 'b', app: 'codex', start: Date.parse('2026-10-08T06:00:00Z'), end: null }] }
  const other = STATE.replace('    iterations:\n', '    sessions:\n      - { id: "x", app: claude, started_at: "2026-10-08T05:10:00Z", ended_at: "2026-10-08T05:50:00Z" }\n    iterations:\n')
  const out = withTimeSpent(other, summary, '2026-10-09T06:00:00.000Z', log)
  assert.ok(out)
  assert.match(out, /    sessions:\n      - \{ id: "x", app: claude, .*\}\n      - \{ id: "b", app: codex, started_at: "2026-10-08T06:00:00Z", ended_at: null \}\n/)
  assert.equal(withTimeSpent(out, summary, '2026-10-09T07:00:00.000Z', log), null)
  // The readers that scan lines still see the phase, not its sessions.
  assert.deepEqual(parseState(out)?.phases.map((p: { number: number; status: string; iterations: unknown[] }) => [p.number, p.status, p.iterations.length]), [[1, 'COMPLETED', 0], [9, 'IN_PROGRESS', 1]])
})

test('figures already there: nothing to write, whatever the time', () => {
  const once = withTimeSpent(STATE, summary, '2026-10-09T06:00:00.000Z')
  assert.ok(once)
  assert.equal(withTimeSpent(once, summary, '2026-10-09T07:00:00.000Z'), null)
})

test('a changed figure rewrites it and stamps the time again', () => {
  const once = withTimeSpent(STATE, summary, '2026-10-09T06:00:00.000Z')
  assert.ok(once)
  const more = summarize([at(0, 'UserPromptSubmit', '1'), at(10, 'Stop', '1'), at(12, 'UserPromptSubmit', '9'), at(30, 'Stop', '9')])
  const twice = withTimeSpent(once, more, '2026-10-09T07:00:00.000Z')
  assert.ok(twice)
  assert.match(twice, /engaged_minutes: 18\n/)
  assert.match(twice, /time_spent:\n {2}engaged_minutes: 30\n {2}idle_cutoff_minutes: 10\n {2}updated_at: "2026-10-09T07:00:00.000Z"\n/)
})

test('phaseSpans: a run per iteration, else the phase itself; no start, no run', () => {
  const spans = phaseSpans(`phases:
  - number: 1
    status: "COMPLETED"
    started_at: "2026-10-09T16:59:40.000Z"
    ended_at: "2026-10-09T18:15:44.000Z"
  - number: 9
    status: "REVISITING"
    iterations:
      - started_at: "2026-10-09T19:02:09.000Z"
        ended_at: "2026-10-09T19:45:08.000Z"
      - started_at: "2026-10-10T08:00:00.000Z"
        ended_at: null
  - number: 10
    status: "NOT_STARTED"
`)
  assert.deepEqual(spans, [
    { phase: '1', start: Date.parse('2026-10-09T16:59:40.000Z'), end: Date.parse('2026-10-09T18:15:44.000Z') },
    { phase: '9', start: Date.parse('2026-10-09T19:02:09.000Z'), end: Date.parse('2026-10-09T19:45:08.000Z') },
    { phase: '9', start: Date.parse('2026-10-10T08:00:00.000Z'), end: null },
  ])
  assert.deepEqual(phaseSpans('ticket: {}'), [])
})
