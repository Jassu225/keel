import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { KEEP_SESSIONS, RENEW_MS, conflictReason, observePhases, recordObserved, ruleKindOf, sessionConflict, sessionRuleReason } from './session-rule'
import { parseState } from '../statusline/workflow'

const phase = (number: number, session: string | null, status = 'COMPLETED', iterations: (string | null)[] = []) => ({
  number,
  name: '',
  status: status as 'COMPLETED',
  session,
  iterations: iterations.map(s => ({ session: s })),
})

const unit = { phases: [phase(1, 'ctx'), phase(2, 'research'), phase(9, 'plan', 'COMPLETED', ['plan', 'plan-2'])] }

test('command names: with or without the plugin prefix and slash, and only the two', () => {
  expect(ruleKindOf('keel:create_plan')).toBe('plan')
  expect(ruleKindOf('/keel:create_plan')).toBe('plan')
  expect(ruleKindOf('create_plan')).toBe('plan')
  expect(ruleKindOf('keel:implement-plan')).toBe('implement')
  expect(ruleKindOf('implement-plan')).toBe('implement')
  expect(ruleKindOf('keel:research_codebase')).toBe(null)
  expect(ruleKindOf('other:create_plan')).toBe(null)
  expect(ruleKindOf(undefined)).toBe(null)
})

test('plan is refused in the session that ran Phase 1 or Phase 2', () => {
  expect(sessionConflict(unit, 'ctx', 'plan')).toEqual({ ran: 1, needs: 9 })
  expect(sessionConflict(unit, 'research', 'plan')).toEqual({ ran: 2, needs: 9 })
  expect(sessionConflict(unit, 'fresh', 'plan')).toBe(null)
  // The planning session itself may run plan again (a resume, another iteration).
  expect(sessionConflict(unit, 'plan', 'plan')).toBe(null)
})

test('implement is refused in the session of Phase 9 or any of its iterations, unless Phase 9 was skipped', () => {
  expect(sessionConflict(unit, 'plan', 'implement')).toEqual({ ran: 9, needs: 10 })
  expect(sessionConflict(unit, 'plan-2', 'implement')).toEqual({ ran: 9, needs: 10 })
  expect(sessionConflict(unit, 'fresh', 'implement')).toBe(null)
  expect(sessionConflict(unit, 'ctx', 'implement')).toBe(null)
  const skipped = { phases: [phase(9, 'plan', 'SKIPPED', ['plan'])] }
  expect(sessionConflict(skipped, 'plan', 'implement')).toBe(null)
})

test('a missing session, phase, unit or session id never refuses', () => {
  expect(sessionConflict({ phases: [phase(1, null), phase(2, null)] }, 'ctx', 'plan')).toBe(null)
  expect(sessionConflict({ phases: [phase(9, null, 'COMPLETED', [null])] }, 'x', 'implement')).toBe(null)
  expect(sessionConflict({ phases: [] }, 'x', 'implement')).toBe(null)
  expect(sessionConflict(null, 'ctx', 'plan')).toBe(null)
  expect(sessionConflict(undefined, 'ctx', 'implement')).toBe(null)
  expect(sessionConflict(unit, '', 'plan')).toBe(null)
  expect(sessionConflict(unit, undefined, 'plan')).toBe(null)
})

test('the reason names the phase, the one that needs its own session, and both ways out', () => {
  expect(sessionRuleReason(unit, 'research', 'plan')).toBe(
    'This session ran Phase 2 (research); Phase 9 (the plan) needs its own session. Outside auto-mode: ask the user to switch (keel session restart). In auto-mode: restart per keel-rules.',
  )
  expect(conflictReason({ ran: 9, needs: 10 })).toContain('This session ran Phase 9 (the plan); Phase 10 (the implementation) needs its own session.')
  expect(sessionRuleReason(unit, 'fresh', 'plan')).toBe(null)
})

// ---- The hooks, through the module ----

const ROOT = '/home/u/wt/x'
const STATE = `${ROOT}/workflow/u/units/x/state.yaml`

const yaml = (p9: string): string => `worktree_dir: "${ROOT}"
unit:
  identifier: "x"
  name: "X"
  url: null
phases:
  - number: 1
    name: "user-context-generation"
    status: "COMPLETED"
    session: "ctx"
  - number: 2
    name: "codebase-research"
    status: "COMPLETED"
    session: "research"
  - number: 9
    name: "implementation-plan-creation"
    status: "${p9}"
    session: "plan"
    iterations:
      - started_at: "2026-12-02T10:00:00.000Z"
        session: "plan"
`

function checkout(on: On, id: () => string, state: () => string = () => yaml('COMPLETED'), mtime: () => number = () => 1): void {
  mock.env(on, { HOME: '/home/u' })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('process.run', (_$, e) => {
    const argv = e.argv.join(' ')
    const stdout = e.argv[0]?.endsWith('/scripts/project-context')
      ? JSON.stringify({ listed: true, root: ROOT, sources: [] })
      : argv.startsWith('git rev-parse --show-toplevel')
        ? ROOT
        : argv.startsWith('grep ') && argv.includes(`worktree_dir: "${ROOT}"`)
          ? `${STATE}\n`
          : ''
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: 1, mtimeMs: mtime(), isLink: false } }))
  on('fs.read', (_$, e) => ({ value: e.path === STATE ? state() : '' }))
  on('session.start', () => ({ cwd: ROOT }))
  on('session.id', () => ({ value: id() }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 5 }, rateLimits: [] } }))
  on('tool.call', () => ({ result: {} }))
  on('session.state', (_$, e) => ({ status: e.status }))
  on('prompt.submit', (_$, e) => ({ text: e.text }))
}

test('the Skill tool: denied in the session that ran the earlier phase, allowed in a fresh one', async ($, on) => {
  mock.clock(on)
  let id = 'research'
  checkout(on, () => id)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  const denied = await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })
  expect(denied.deny).toContain('This session ran Phase 2 (research); Phase 9 (the plan) needs its own session.')
  // Another skill, and the other command in a session that did not run Phase 9, pass.
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:research_codebase' })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()

  id = 'plan'
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toContain('Phase 10 (the implementation) needs its own session')
  id = 'brand-new'
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })).deny).toBeUndefined()
})

test('the Skill tool: implement is allowed in the planning session when Phase 9 was skipped', async ($, on) => {
  mock.clock(on)
  checkout(on, () => 'plan', () => yaml('SKIPPED'))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()
})

test('a typed command is dropped with the reason; other prompts and commands enter', async ($, on) => {
  mock.clock(on)
  checkout(on, () => 'ctx')
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  const typed = (name: string) => $.prompt.submit({ text: `/${name}`, command: { name, args: '' } } as never)
  const dropped = await typed('keel:create_plan')
  expect(dropped.drop).toContain('This session ran Phase 1 (context); Phase 9 (the plan) needs its own session.')
  expect((await typed('keel:research_codebase')).drop).toBeUndefined()
  expect((await $.prompt.submit({ text: 'create_plan please' } as never)).drop).toBeUndefined()
})

// ---- Observed phases: the rule without `session` in state.yaml ----

const ph = (number: number, status: string, iterations = 0) => ({
  number,
  name: '',
  status: status as 'COMPLETED',
  session: null,
  iterations: Array.from({ length: iterations }, () => ({ session: null })),
})

test('observePhases: the first read is a baseline and marks nothing', () => {
  const seen = observePhases(undefined, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'IN_PROGRESS'), ph(9, 'NOT_STARTED')] })
  expect(seen.ran).toEqual([])
  expect(seen.last['2']).toEqual({ status: 'IN_PROGRESS', iterations: 0 })
})

test('observePhases: a move into IN_PROGRESS or COMPLETED, or a new iteration on 9/10, marks the phase', () => {
  const base = observePhases(undefined, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'IN_PROGRESS'), ph(9, 'NOT_STARTED'), ph(10, 'NOT_STARTED')] })
  // 2 completes; 9 starts (it was not started); 1 is unchanged.
  const a = observePhases(base, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'COMPLETED'), ph(9, 'IN_PROGRESS', 1), ph(10, 'NOT_STARTED')] })
  expect(a.ran).toEqual([2, 9])
  // A skip is not running the phase; a second iteration on 10 is.
  const b = observePhases(a, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'COMPLETED'), ph(9, 'SKIPPED', 1), ph(10, 'IN_PROGRESS', 1)] })
  expect(b.ran).toEqual([2, 9, 10])
  const c = observePhases(base, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'IN_PROGRESS'), ph(9, 'SKIPPED')] })
  expect(c.ran).toEqual([])
  const d = observePhases(
    observePhases(undefined, { identifier: 'x', name: 'X', phases: [ph(9, 'IN_PROGRESS', 1)] }),
    { identifier: 'x', name: 'X', phases: [ph(9, 'IN_PROGRESS', 2)] },
  )
  expect(d.ran).toEqual([9])
})

test('observePhases: a phase first seen later counts from NOT_STARTED; another unit starts a new baseline', () => {
  const base = observePhases(undefined, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED')] })
  expect(observePhases(base, { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED'), ph(2, 'IN_PROGRESS')] }).ran).toEqual([2])
  expect(observePhases(base, { identifier: 'y', name: 'Y', phases: [ph(1, 'COMPLETED'), ph(2, 'IN_PROGRESS')] }).ran).toEqual([])
})

test('sessionConflict: an observed phase refuses like a recorded session; a skipped Phase 9 never does', () => {
  const none = { phases: [ph(1, 'COMPLETED'), ph(2, 'COMPLETED'), ph(9, 'COMPLETED')] }
  expect(sessionConflict(none, 'me', 'plan', { ran: [] })).toBe(null)
  expect(sessionConflict(none, 'me', 'plan', { ran: [2] })).toEqual({ ran: 2, needs: 9 })
  expect(sessionConflict(none, 'me', 'plan', { ran: [9] })).toBe(null)
  expect(sessionConflict(none, 'me', 'implement', { ran: [9] })).toEqual({ ran: 9, needs: 10 })
  expect(sessionConflict(none, 'me', 'implement', { ran: [1, 2] })).toBe(null)
  expect(sessionConflict({ phases: [ph(9, 'SKIPPED')] }, 'me', 'implement', { ran: [9] })).toBe(null)
})

/** The unit with no `session` fields at all: the agent skipped that bookkeeping. */
const bare = (statuses: Record<number, string>): string => `worktree_dir: "${ROOT}"
unit:
  identifier: "x"
  name: "X"
  url: null
phases:
${Object.entries(statuses)
  .map(([n, st]) => `  - number: ${n}\n    name: "p${n}"\n    status: "${st}"`)
  .join('\n')}
`

/** A session that only watches state.yaml move, with a clock that ticks the mod's re-read. */
async function watched($: Parameters<TestBody>[0], on: On, first: Record<number, string>) {
  const clock = mock.clock(on)
  let statuses = first
  let mtime = 1
  checkout(on, () => 'me', () => bare(statuses), () => mtime)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  return {
    clock,
    move: (next: Record<number, string>) => {
      statuses = next
      mtime += 1
    },
  }
}

test('no session field: a fresh session on COMPLETED phases may plan', async ($, on) => {
  await watched($, on, { 1: 'COMPLETED', 2: 'COMPLETED', 9: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })).deny).toBeUndefined()
})

test('no session field: a session that saw Phase 2 go IN_PROGRESS to COMPLETED may not plan', async ($, on) => {
  const w = await watched($, on, { 1: 'COMPLETED', 2: 'IN_PROGRESS', 9: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })).deny).toBeUndefined()
  w.move({ 1: 'COMPLETED', 2: 'COMPLETED', 9: 'NOT_STARTED' })
  // The re-read right before deciding folds the change in first (no tick needed).
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })).deny).toContain('This session ran Phase 2 (research); Phase 9 (the plan) needs its own session.')
})

test('no session field: the tick folds a change in even if it moves back before the command', async ($, on) => {
  const w = await watched($, on, { 1: 'IN_PROGRESS', 2: 'NOT_STARTED', 9: 'NOT_STARTED' })
  w.move({ 1: 'COMPLETED', 2: 'NOT_STARTED', 9: 'NOT_STARTED' })
  await w.clock.advance(6000)
  w.move({ 1: 'REVISITING', 2: 'NOT_STARTED', 9: 'NOT_STARTED' })
  expect((await $.prompt.submit({ text: '/keel:create_plan', command: { name: 'keel:create_plan', args: '' } } as never)).drop).toContain('Phase 1')
})

test('no session field: a session that saw Phase 9 complete may not implement; a skipped Phase 9 may', async ($, on) => {
  const w = await watched($, on, { 1: 'COMPLETED', 2: 'COMPLETED', 9: 'IN_PROGRESS', 10: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()
  w.move({ 1: 'COMPLETED', 2: 'COMPLETED', 9: 'COMPLETED', 10: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toContain('This session ran Phase 9 (the plan); Phase 10 (the implementation) needs its own session.')
  w.move({ 1: 'COMPLETED', 2: 'COMPLETED', 9: 'SKIPPED', 10: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()
})

test('no session field: a session that started on COMPLETED Phase 9 may implement', async ($, on) => {
  await watched($, on, { 1: 'COMPLETED', 2: 'COMPLETED', 9: 'COMPLETED', 10: 'NOT_STARTED' })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:implement-plan' })).deny).toBeUndefined()
})

test('what a session ran outlives a reload: it is in the state atom, not the module', async ($, on) => {
  mock.clock(on)
  // What an earlier copy of the module stored for this session: it watched Phase 2 complete.
  const stored = { me: { unit: 'x', last: { '1': { status: 'COMPLETED', iterations: 0 }, '2': { status: 'COMPLETED', iterations: 0 } }, ran: [2] } }
  checkout(on, () => 'me', () => bare({ 1: 'COMPLETED', 2: 'COMPLETED', 9: 'NOT_STARTED' }))
  on('state.get', ($$, e, next) => (e.key === 'sessionPhases' ? { value: { value: stored, version: 1 } } : next(e)))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect((await $.tool.call({ tool: 'Skill', skill: 'keel:create_plan' })).deny).toContain('This session ran Phase 2 (research)')
})

// ---- The atom keeps only the newest few sessions ----

test('recordObserved keeps the newest sessions by last write, and always the current one', () => {
  const u = { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED')] }
  let all = null as ReturnType<typeof recordObserved>
  // Eight sessions in turn, each a minute after the last.
  for (let i = 1; i <= 8; i++) all = recordObserved(all, `s${i}`, u, i * 60_000) ?? all
  expect(Object.keys(all!).sort()).toEqual(['s4', 's5', 's6', 's7', 's8'])
  expect(Object.keys(all!)).toHaveLength(KEEP_SESSIONS)

  // The current session is kept even when it is the oldest one (an old session resumed).
  const resumed = recordObserved(all, 's1', u, 9 * 60_000)!
  expect(Object.keys(resumed).sort()).toEqual(['s1', 's5', 's6', 's7', 's8'])
})

test('recordObserved writes nothing for an unchanged read, renews a stale entry, and trims an oversized atom', () => {
  const u = { identifier: 'x', name: 'X', phases: [ph(1, 'COMPLETED')] }
  const all = recordObserved(null, 's1', u, 1000)!
  expect(recordObserved(all, 's1', u, 2000)).toBe(null)
  const renewed = recordObserved(all, 's1', u, 1000 + RENEW_MS + 1)!
  expect(renewed.s1?.seen).toBe(1000 + RENEW_MS + 1)
  expect(renewed.s1?.ran).toEqual([])

  // What an older module copy left: more entries than are kept.
  const big = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`o${i}`, { ...all.s1!, seen: i }]))
  const trimmed = recordObserved({ ...big, s1: all.s1! }, 's1', u, 2000)!
  expect(Object.keys(trimmed)).toHaveLength(KEEP_SESSIONS)
  expect(trimmed.s1).toBeDefined()
  expect(trimmed.o8).toBeDefined()
})

test('a change in the current session is recorded and kept when the atom is full', () => {
  const before = { identifier: 'x', name: 'X', phases: [ph(2, 'IN_PROGRESS')] }
  const after = { identifier: 'x', name: 'X', phases: [ph(2, 'COMPLETED')] }
  let all = null as ReturnType<typeof recordObserved>
  for (let i = 1; i <= 5; i++) all = recordObserved(all, `other${i}`, before, i * 1000) ?? all
  all = recordObserved(all, 'me', before, 6000)!
  expect(Object.keys(all)).toHaveLength(KEEP_SESSIONS)
  expect(all.other1).toBeUndefined()
  all = recordObserved(all, 'me', after, 9000)!
  expect(all.me?.ran).toEqual([2])
  expect(Object.keys(all)).toHaveLength(KEEP_SESSIONS)
})

test('workflow version 2: the same rule on phases 3 and 4', () => {
  const v2 = { version: 2, phases: [phase(1, 'ctx'), phase(2, 'research'), phase(3, 'plan', 'COMPLETED', ['plan', 'plan-2'])] }
  expect(sessionConflict(v2, 'research', 'plan')).toEqual({ ran: 2, needs: 3 })
  expect(sessionConflict(v2, 'plan-2', 'implement')).toEqual({ ran: 3, needs: 4 })
  expect(sessionConflict(v2, 'x', 'implement', { ran: [3] })).toEqual({ ran: 3, needs: 4 })
  expect(sessionConflict({ ...v2, phases: [phase(3, 'plan', 'SKIPPED')] }, 'plan', 'implement')).toBe(null)
  const before = observePhases(undefined, { version: 2, identifier: 'x', phases: [phase(3, null, 'IN_PROGRESS', [null])] })
  expect(observePhases(before, { version: 2, identifier: 'x', phases: [phase(3, null, 'IN_PROGRESS', [null, null])] }).ran).toEqual([3])
})
