import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { IDLE_MS, NUDGE_NOTE, STEP_PERCENT, THRESHOLD_PERCENT, idleNudgeDue, noteFor, nudgeDue, stopNote } from './nudge'
import { parseState } from '../statusline/workflow'

const facts = { autoOn: true, percent: 55, sessionId: 's1', nudgedSession: null } as const

test('the threshold is 50% and the note says so', () => {
  expect(THRESHOLD_PERCENT).toBe(50)
  expect(NUDGE_NOTE).toContain('Context is past 50% (auto-mode)')
  expect(NUDGE_NOTE).toContain('keel session restart')
})

test('due when the fill reaches the threshold, not below it', () => {
  expect(nudgeDue({ ...facts, percent: 49 })).toBe(false)
  expect(nudgeDue({ ...facts, percent: 49.9 })).toBe(false)
  expect(nudgeDue({ ...facts, percent: 50 })).toBe(true)
  expect(nudgeDue({ ...facts, percent: 90 })).toBe(true)
  // No response measured yet: nothing to compare.
  expect(nudgeDue({ ...facts, percent: undefined })).toBe(false)
  expect(nudgeDue({ ...facts, percent: Number.NaN })).toBe(false)
})

test('never during Phase 1: it stays with the user', () => {
  expect(nudgeDue({ ...facts, phaseOneOpen: true })).toBe(false)
  expect(idleNudgeDue({ ...facts, phaseOneOpen: true }, 'idle')).toBe(false)
  expect(nudgeDue({ ...facts, phaseOneOpen: false })).toBe(true)
})

test('a session already nudged is reminded on a tool result only 10 points further on; a new one at once', () => {
  expect(STEP_PERCENT).toBe(10)
  expect(nudgeDue({ ...facts, nudgedSession: 's1', nudgedPercent: 52 })).toBe(false)
  expect(nudgeDue({ ...facts, percent: 61, nudgedSession: 's1', nudgedPercent: 52 })).toBe(false)
  expect(nudgeDue({ ...facts, percent: 62, nudgedSession: 's1', nudgedPercent: 52 })).toBe(true)
  // an atom from before the fill was kept: taken as given at the threshold
  expect(nudgeDue({ ...facts, percent: 59, nudgedSession: 's1' })).toBe(false)
  expect(nudgeDue({ ...facts, percent: 60, nudgedSession: 's1' })).toBe(true)
  expect(nudgeDue({ ...facts, nudgedSession: 'older-session', nudgedPercent: 90 })).toBe(true)
})

test('the note: restart at the nearest stop, before ending a turn, even while waiting on the user', () => {
  expect(NUDGE_NOTE).toContain('At the nearest stopping point, and at the latest before you end your turn')
  expect(NUDGE_NOTE).toContain('even when the next step waits on the user')
  expect(NUDGE_NOTE).toContain('never end a turn past the limit without restarting')
  expect(noteFor({ ...facts, nudgedSession: null }, false)).toBe(NUDGE_NOTE)
  expect(noteFor({ ...facts, nudgedSession: null }, true)).toBe(NUDGE_NOTE)
  const again = noteFor({ ...facts, percent: 63.4, nudgedSession: 's1', nudgedPercent: 52 }, false)
  expect(again).toContain('Context is at 63% (auto-mode) and this session has not restarted since the note')
  expect(again).toContain('keel session restart')
  const atStop = noteFor({ ...facts, percent: 57, nudgedSession: 's1' }, true)
  expect(atStop).toBe(stopNote(57))
  expect(atStop).toContain('You ended your turn with context at 57% (auto-mode) without restarting')
  expect(atStop).toContain('whatever you are waiting for')
})

test('auto off, or no unit: never', () => {
  expect(nudgeDue({ ...facts, autoOn: false })).toBe(false)
  expect(nudgeDue({ ...facts, autoOn: undefined })).toBe(false)
})

test('the idle backup asks the same, and only while idle', () => {
  expect(idleNudgeDue(facts, 'idle')).toBe(true)
  expect(idleNudgeDue(facts, 'busy')).toBe(false)
  expect(idleNudgeDue(facts, 'waiting')).toBe(false)
  // given, then a stop without a restart: the stop note, once
  expect(idleNudgeDue({ ...facts, nudgedSession: 's1', nudgedPercent: 55 }, 'idle')).toBe(true)
  expect(idleNudgeDue({ ...facts, nudgedSession: 's1', nudgedPercent: 55, stopReminded: true }, 'idle')).toBe(false)
  expect(idleNudgeDue({ ...facts, nudgedSession: 's1', percent: 30 }, 'idle')).toBe(false)
  expect(idleNudgeDue({ ...facts, autoOn: false }, 'idle')).toBe(false)
  expect(idleNudgeDue({ ...facts, percent: 10 }, 'idle')).toBe(false)
})

test('state.yaml: auto block and the sessions that started phases and iterations', () => {
  const text = `worktree_dir: "~/wt/x"
auto:
  on: true
  since: "2026-12-02T10:00:00.000Z"
  by: "keel-start-ticket"
unit:
  identifier: "x"
  name: "X"
  url: null
phases:
  - number: 1
    name: "user-context-generation"
    status: "COMPLETED"
    session: "aaa-111"
  - number: 9
    name: "implementation-plan-creation"
    status: "IN_PROGRESS"
    session: "bbb-222"
    iterations:
      - started_at: "2026-12-02T10:00:00.000Z"
        session: "bbb-222"
      - started_at: "2026-12-02T11:00:00.000Z"
        docs:
          session: "not-an-iteration-field"
      - session: "ccc-333"
        started_at: "2026-12-02T12:00:00.000Z"
    note: "after"
  - number: 10
    name: "implementation"
    status: "NOT_STARTED"
`
  const unit = parseState(text)
  expect(unit?.auto).toEqual({ on: true, since: '2026-12-02T10:00:00.000Z', by: 'keel-start-ticket' })
  expect(unit?.phases.map(p => p.session)).toEqual(['aaa-111', 'bbb-222', null])
  expect(unit?.phases[1]?.iterations).toEqual([{ session: 'bbb-222' }, { session: null }, { session: 'ccc-333' }])
  expect(unit?.phases[0]?.iterations).toEqual([])
})

test('state.yaml without an auto block reads as off', () => {
  const unit = parseState('unit:\n  identifier: "x"\n  name: "X"\n  url: null\nphases:\n  - number: 1\n    status: "IN_PROGRESS"\n')
  expect(unit?.auto).toEqual({ on: false, since: '', by: '' })
  expect(unit?.phases[0]?.session).toBe(null)
})

// ---- The hooks, through the module as a session runs it ----

const ROOT = '/home/u/wt/x'
const STATE = `${ROOT}/workflow/u/units/x/state.yaml`

const yamlOf = (auto: boolean): string => `worktree_dir: "${ROOT}"
${auto ? 'auto:\n  on: true\n  since: "2026-12-02T10:00:00.000Z"\n  by: "you"\n' : ''}unit:
  identifier: "x"
  name: "X"
  url: null
phases:
  - number: 1
    name: "user-context-generation"
    status: "COMPLETED"
  - number: 2
    name: "codebase-research"
    status: "IN_PROGRESS"
`

/** Answers git, grep, the file system and the session's figures beneath the plugin; the percent is read at each call. */
function session(on: On, opts: { auto: boolean; percent: () => number | undefined; id?: () => string }): { prompts: string[]; contexts: Array<string[] | undefined> } {
  const prompts: string[] = []
  const contexts: Array<string[] | undefined> = []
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
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: 1, mtimeMs: 1, isLink: false } }))
  on('fs.read', (_$, e) => ({ value: e.path === STATE ? yamlOf(opts.auto) : '' }))
  on('session.start', () => ({ cwd: ROOT }))
  on('session.id', () => ({ value: opts.id ? opts.id() : 's1' }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 1_000_000, percent: opts.percent() }, rateLimits: [] },
  }))
  on('tool.call', () => ({ result: {} }))
  on('session.state', (_$, e) => ({ status: e.status }))
  on('prompt.submit', (_$, e) => {
    prompts.push(e.text)
    contexts.push(e.context)
    return { text: e.text }
  })
  return { prompts, contexts }
}

test('auto on: the first tool result past the threshold carries the note; a reminder 10 points on', async ($, on) => {
  mock.clock(on)
  let percent: number | undefined = 25
  const { prompts } = session(on, { auto: true, percent: () => percent })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  percent = 51
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  percent = 60
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  percent = 61
  const again = (await $.tool.call({ tool: 'Bash', command: 'ls' })).context
  expect(again?.length).toBe(1)
  expect(again?.[0]).toContain('Context is at 61% (auto-mode) and this session has not restarted')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  expect(prompts).toEqual([])
})

test('a subagent call does not take the note', async ($, on) => {
  mock.clock(on)
  session(on, { auto: true, percent: () => 80 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })).context).toBeUndefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
})

test('auto off: no note on a tool result, none at idle', async ($, on) => {
  const clock = mock.clock(on)
  const { prompts } = session(on, { auto: false, percent: () => 90 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  await $.session.state({ status: 'idle' })
  await clock.advance(IDLE_MS + 1000)
  expect(prompts).toEqual([])
})

test('a new session id (a /clear) is nudged again', async ($, on) => {
  mock.clock(on)
  let id = 's1'
  session(on, { auto: true, percent: () => 50, id: () => id })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
  id = 's2'
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
})

test('idle above the threshold without the note: it is submitted as a turn; a second stop gets the stop note; then nothing', async ($, on) => {
  const clock = mock.clock(on)
  const { prompts } = session(on, { auto: true, percent: () => 55 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await clock.advance(IDLE_MS - 1000)
  expect(prompts).toEqual([])
  await clock.advance(2000)
  expect(prompts).toEqual([NUDGE_NOTE])

  // It ended its turn again without restarting: the stop note, once.
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await clock.advance(IDLE_MS + 1000)
  expect(prompts).toEqual([NUDGE_NOTE, stopNote(55)])
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await clock.advance(IDLE_MS + 1000)
  expect(prompts).toEqual([NUDGE_NOTE, stopNote(55)])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBeUndefined()
})

test('a tool result carried the note, the turn ended without a restart: the stop note at idle; going busy cancels the wait', async ($, on) => {
  const clock = mock.clock(on)
  const { prompts } = session(on, { auto: true, percent: () => 55 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  await $.session.state({ status: 'idle' })
  await $.session.state({ status: 'busy' })
  await clock.advance(IDLE_MS + 1000)
  expect(prompts).toEqual([])

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
  await $.session.state({ status: 'idle' })
  await clock.advance(IDLE_MS + 1000)
  expect(prompts).toEqual([stopNote(55)])
})

test('the messages the person sends never carry the note', async ($, on) => {
  mock.clock(on)
  const { contexts } = session(on, { auto: true, percent: () => 70 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([NUDGE_NOTE])
  await $.prompt.submit({ text: 'the PR is released' })
  expect(contexts).toEqual([undefined])
})
