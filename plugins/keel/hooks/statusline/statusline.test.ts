import { expect, mock, test } from 'claude-code/testing'
import type { On, RenderElement } from 'claude-code'

import { COLORS, formatReset, limitViews, roundHalfEven, usageColor } from './usage'
import { newlyCompleted, parseState, progress } from './workflow'

const ROOT = '/home/u/karmasuite-worktree/jaswanth/kar-13147-map-employee'
const STATE = `${ROOT}/workflow/jaswanth/tickets/kar-13147/state.yaml`

const ticketYaml = (planStatus: string): string => `# yaml-language-server: $schema=/x/ticket-state.schema.json

# Git worktree directory (updated after worktree creation)
worktree_dir: "~/karmasuite-worktree/jaswanth/kar-13147-map-employee"
ticket:
  id: "807574e1"
  identifier: "KAR-13147"
  name: "Map employee fails to assign expenses to the correct BC"
  url: "https://linear.app/karmasuite/issue/KAR-13147/map-employee"
  summary: "Steps:
    name: not a field
    url: not a field"
  status:
    id: "s1"
    name: "In Progress"
slack:
  project_thread:
    url: "https://karmasuite.slack.com/archives/C1/p1"
prs:
  - url: "https://github.com/karmasuite/karmasuite/pull/6321"
    branch: "jaswanth/kar-13147-map-employee"

# Phases tracking
phases:
  - number: 0
    name: "ticket-initialization"
    status: "COMPLETED"
  - number: 1
    name: "context-creation"
    status: "COMPLETED"
  - number: 2
    name: "codebase-research"
    status: "COMPLETED"
  - number: 9
    name: "implementation-plan-creation"
    status: "${planStatus}"
    iterations:
      - started_at: "2026-07-09T13:34:39.000Z"
`

const projectYaml = `worktree_dir: "~/wt/basic-improve"
project:
  id: "58127529"
  name: "[Basic] Improve message"
  url: "https://linear.app/karmasuite/project/basic-improve"
  prd_ticket_id: "KAR-11270"
slack:
  release_thread: null
prs: []
phases:
  - number: 1
    name: "context-creation"
    status: "COMPLETED"
`

test('parses a ticket state.yaml, ignoring look-alike keys in the summary', () => {
  const unit = parseState(ticketYaml('IN_PROGRESS'))
  expect(unit).toEqual({
    kind: 'ticket',
    identifier: 'KAR-13147',
    name: 'Map employee fails to assign expenses to the correct BC',
    url: 'https://linear.app/karmasuite/issue/KAR-13147/map-employee',
    phases: [
      { number: 0, name: 'ticket-initialization', status: 'COMPLETED', session: null, iterations: [] },
      { number: 1, name: 'context-creation', status: 'COMPLETED', session: null, iterations: [] },
      { number: 2, name: 'codebase-research', status: 'COMPLETED', session: null, iterations: [] },
      { number: 9, name: 'implementation-plan-creation', status: 'IN_PROGRESS', session: null, iterations: [{ session: null }] },
    ],
    version: 1,
    auto: { on: false, since: '', by: '' },
  })
})

test('a trailing YAML comment is not part of a value: auto.on, a phase status and a quoted value', () => {
  const unit = parseState(`version: 2
unit:
  identifier: T-1
  name: "A # B" # kept inside the quotes
  url: https://example.com/x#frag
auto:
  on: true # why
  by: you # who
phases:
  - name: context-creation
    status: IN_PROGRESS # now
    number: 1 # first
`)
  expect(unit?.auto).toEqual({ on: true, since: '', by: 'you' })
  expect(unit?.phases).toEqual([{ number: 1, name: 'context-creation', status: 'IN_PROGRESS', session: null, iterations: [] }])
  expect(unit?.name).toBe('A # B')
  expect(unit?.url).toBe('https://example.com/x#frag')
  // A quoted value that ends in a quote and holds ` #` is kept whole (no comment is cut from it).
  expect(parseState('unit:\n  identifier: T-1\n  name: "Fix \\"Export\\" #2 button"\n')?.name).toBe('Fix \\"Export\\" #2 button')
})

test('parses a project state.yaml: no identifier, all ten phases', () => {
  const unit = parseState(projectYaml)
  expect(unit?.kind).toBe('project')
  expect(unit?.identifier).toBe(null)
  expect(unit?.url).toBe('https://linear.app/karmasuite/project/basic-improve')
  expect(progress(unit!).cells.map(c => c.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(progress(unit!).next?.number).toBe(2)
  expect(progress(unit!).isSessionBoundary).toBe(true)
})

test('progress: active phase, then the next one at a session boundary', () => {
  const working = progress(parseState(ticketYaml('IN_PROGRESS'))!)
  expect(working.active?.label).toBe('Plan')
  expect(working.next).toBe(null)

  const planned = progress(parseState(ticketYaml('COMPLETED'))!)
  expect(planned.active).toBe(null)
  expect(planned.next?.number).toBe(10)
  expect(planned.isSessionBoundary).toBe(true)
})

test('newlyCompleted reports only transitions', () => {
  const before = parseState(ticketYaml('IN_PROGRESS'))!.phases
  const after = parseState(ticketYaml('COMPLETED'))!.phases
  expect(newlyCompleted(before, after).map(p => p.number)).toEqual([9])
  expect(newlyCompleted(after, after)).toEqual([])
})

test('reset countdowns read as the shell statusline prints them', () => {
  const now = Date.parse('2026-10-07T12:00:00Z')
  expect(formatReset(now + (4 * 3600 + 31 * 60) * 1000 + 500, now)).toBe('4h 31m')
  expect(formatReset(now + (86400 + 19 * 3600 + 21 * 60) * 1000, now)).toBe('1d 19h 21m')
  expect(formatReset(now - 1, now)).toBe('now')
})

test('usage color follows projected usage at reset, raw percent early in a window', () => {
  const now = Date.parse('2026-10-07T12:00:00Z')
  const week = 7 * 86400
  // 60% used with 74% of the week gone: on pace for 81% → yellow.
  const reset = now + Math.round(week * 0.26) * 1000
  expect(usageColor(60, reset, week, now)).toEqual({ color: COLORS.yellow, budget: 74 })
  // 5% into the window: too early to project, 10% raw → green.
  expect(usageColor(10, now + Math.round(18000 * 0.95) * 1000, 18000, now)).toEqual({ color: COLORS.green, budget: null })
  expect(usageColor(85, null, 18000, now).color).toBe(COLORS.red)
})

test('percentages round half to even, like the shell statusline printf', () => {
  expect(roundHalfEven(10.5)).toBe(10)
  expect(roundHalfEven(11.5)).toBe(12)
  expect(roundHalfEven(79.5)).toBe(80)
  expect(roundHalfEven(10.4)).toBe(10)
  expect(roundHalfEven(10.6)).toBe(11)
  expect(roundHalfEven(0)).toBe(0)
  // 50.5% rounds to 50 → yellow at the raw threshold, as the shell prints and colors it.
  expect(usageColor(50.5, null, 18000, 0)).toEqual({ color: COLORS.yellow, budget: null })
  // 79.5% rounds to 80 → red at the raw threshold.
  expect(usageColor(79.5, null, 18000, 0).color).toBe(COLORS.red)
  const now = Date.parse('2026-10-07T12:00:00Z')
  expect(limitViews([{ kind: 'five_hour', percentUsed: 12.5 }], now).map(v => v.text)).toEqual(['5h: 12%'])
})

test('an unparsable reset time falls back to the raw percentage with no countdown', () => {
  const now = Date.parse('2026-10-07T12:00:00Z')
  const views = limitViews([{ kind: 'seven_day', percentUsed: 85, resetsAt: 'not-a-date' }], now)
  expect(views).toEqual([{ kind: 'seven_day', text: '7d: 85%', color: COLORS.red, reset: '' }])
  expect(usageColor(30, Number.NaN, 18000, now)).toEqual({ color: COLORS.green, budget: null })
})

test('limitViews shows five-hour then seven-day', () => {
  const now = Date.parse('2026-10-07T12:00:00Z')
  const views = limitViews(
    [
      { kind: 'seven_day', percentUsed: 60, resetsAt: new Date(now + Math.round(7 * 86400 * 0.26) * 1000).toISOString() },
      { kind: 'five_hour', percentUsed: 10 },
    ],
    now,
  )
  expect(views.map(v => [v.text, v.reset])).toEqual([
    ['5h: 10%', ''],
    ['7d: 60%/74%', '(1d 19h 40m)'],
  ])
})

test('the seven-day window shows its elapsed share from the start; five hours waits for 10%', () => {
  const now = Date.parse('2026-10-07T12:00:00Z')
  const week = 7 * 86400
  const at = (window: number, share: number) => new Date(now + Math.round(window * (1 - share)) * 1000).toISOString()
  const views = limitViews(
    [
      { kind: 'five_hour', percentUsed: 4, resetsAt: at(18000, 0.05) },
      { kind: 'seven_day', percentUsed: 4, resetsAt: at(week, 0.03) },
    ],
    now,
  )
  expect(views.map(v => v.text)).toEqual(['5h: 4%', '7d: 4%/3%'])
  // 4% used with 3% gone: on pace for 133% → red, from the start of the week.
  expect(views[1]?.color).toBe(COLORS.red)
  // The first hour of the week: /0%, and already colored by pace (1% in one hour is on course for 168%).
  expect(usageColor(1, now + (week - 3600) * 1000, week, now, 0)).toEqual({ color: COLORS.red, budget: 0 })
  expect(usageColor(0, now + (week - 3600) * 1000, week, now, 0)).toEqual({ color: COLORS.green, budget: 0 })
  expect(limitViews([{ kind: 'seven_day', percentUsed: 4, resetsAt: at(week, 0.001) }], now)[0]?.text).toBe('7d: 4%/0%')
})

/** The session's start, answered beneath the plugin as the engine would. */
function start(on: On, cwd: string): void {
  on('session.start', () => ({ cwd }))
}

/** Answers git, grep, the file system and the session's figures beneath the plugin. */
function checkout(on: On, yaml: () => string, mtime: () => number, isWorkflowCheckout = true, isListed = true): void {
  mock.env(on, { HOME: '/home/u' })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('process.run', (_$, e) => {
    const argv = e.argv.join(' ')
    const stdout = e.argv[0]?.endsWith('/scripts/project-context')
      ? JSON.stringify(isListed ? { listed: true, root: ROOT, sources: ['linear', 'slack', 'vercel'] } : { listed: false })
      : !isWorkflowCheckout
      ? ''
      : argv.startsWith('git rev-parse --show-toplevel')
      ? ROOT
      : argv.startsWith('git rev-parse --abbrev-ref HEAD')
        ? 'jaswanth/kar-13147-map-employee'
        : argv.startsWith('grep ') && argv.includes('worktree_dir: "~/karmasuite-worktree/jaswanth/kar-13147-map-employee"')
          ? `${STATE}\n`
          : ''
    return { value: { exitCode: stdout ? 0 : 1, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: 1, mtimeMs: mtime(), isLink: false } }))
  on('fs.read', (_$, e) => ({ value: e.path === STATE ? yaml() : '' }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: 110_400, window: 1_000_000, percent: 11 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 10 }],
    },
  }))
}

/** The engine's own hint line, beneath the plugin: what next(e) draws. */
function engineHint(on: On): void {
  on('ui.render', { component: 'PromptHint' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return h(Text, {}, 'bypass permissions on') as RenderElement
  })
}

const HINT = {
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: 'bypass permissions on' },
} as const

test('hint line carries the engine line, then the ticket and phase pills and the limits', async ($, on) => {
  const clock = mock.clock(on)
  let yaml = ticketYaml('IN_PROGRESS')
  let mtime = 1
  checkout(on, () => yaml, () => mtime)
  engineHint(on)
  start(on, ROOT)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'keel', surface, ...HINT })
    // The static half (session, context, branch) is scripts/statusline's, not drawn here.
    expect(await ui.find({ type: 'Text', text: '110k/1000k (11%)' })).toBeUndefined()
    expect(await ui.find({ type: 'Link', text: 'KAR-13147 ↗' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Plan phase' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '● IN PROGRESS' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '5h: 10%' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'bypass permissions on' })).toBeDefined()
    // Auto-mode is off: no badge.
    expect(await ui.find({ type: 'Text', text: 'AUTO' })).toBeUndefined()
    await ui.unmount()
  }

  yaml = ticketYaml('COMPLETED')
  mtime = 2
  await clock.advance(6000)

  let ui = await $.ui.mount({ plugin: 'keel', surface: 'terminal', ...HINT })
  expect(await ui.find({ type: 'Text', text: 'Implement phase' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '◎ NEXT · NEW SESSION' })).toBeDefined()
  await ui.unmount()

  // Auto-mode turned on: the AUTO badge beside the ticket pill.
  yaml = 'auto:\n  on: true\n  since: "2026-12-02T10:31:00Z"\n  by: board\n' + ticketYaml('COMPLETED')
  mtime = 3
  await clock.advance(6000)
  ui = await $.ui.mount({ plugin: 'keel', surface: 'terminal', ...HINT })
  expect(await ui.find({ type: 'Text', text: 'AUTO' })).toBeDefined()
  await ui.unmount()

  // The flow form (`auto: { on: true }`, as the rules show it) is read as on too.
  yaml = 'auto: { on: true, since: "2026-12-02T10:31:00Z", by: board }\n' + ticketYaml('COMPLETED')
  mtime = 4
  await clock.advance(6000)
  ui = await $.ui.mount({ plugin: 'keel', surface: 'terminal', ...HINT })
  expect(await ui.find({ type: 'Text', text: 'AUTO' })).toBeDefined()
  await ui.unmount()
})

test('outside a keel workflow checkout the hint line has no workflow pills', async ($, on) => {
  mock.clock(on)
  checkout(on, () => '', () => 1, false)
  engineHint(on)
  start(on, '/tmp')
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ plugin: 'keel', surface: 'terminal', ...HINT })
  expect(await ui.find({ type: 'Link' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '5h: 10%' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'bypass permissions on' })).toBeDefined()
  await ui.unmount()
})

test('in a folder that is not a project on the list the hint line has no workflow pills, even with a workflow there', async ($, on) => {
  mock.clock(on)
  checkout(on, () => ticketYaml('IN_PROGRESS'), () => 1, true, false)
  engineHint(on)
  start(on, ROOT)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ plugin: 'keel', surface: 'terminal', ...HINT })
  expect(await ui.find({ type: 'Link' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Plan phase' })).toBeUndefined()
  // What is not about a project stays: the engine's line and the usage limits.
  expect(await ui.find({ type: 'Text', text: '5h: 10%' })).toBeDefined()
  await ui.unmount()
})

test('a unit that did not come from Linear (unit:, written by keel-start) reads as a ticket with no link', () => {
  const unit = parseState(`# yaml-language-server: $schema=/x/unit-state.schema.json

# Git worktree directory (updated after worktree creation)
worktree_dir: "~/code/app-worktree/fix-the-login-page"

# The unit of work, and where it came from
unit:
  identifier: "fix-the-login-page"
  name: "Fix the login page"
  url: null
  description: "Fix the login page.
    name: not a field"
  source:
    kind: "backlog"
    ref: "docs/backlog.md: Fix the login page"
    url: null

# Phases tracking
phases:
  - number: 0
    name: "unit-initialization"
    status: "COMPLETED"
  - number: 1
    name: "user-context-generation"
    status: "IN_PROGRESS"
`)
  expect(unit?.kind).toBe('ticket')
  expect(unit?.identifier).toBe('fix-the-login-page')
  expect(unit?.name).toBe('Fix the login page')
  expect(unit?.url).toBe('')
  expect(unit?.phases.map(p => [p.number, p.status])).toEqual([
    [0, 'COMPLETED'],
    [1, 'IN_PROGRESS'],
  ])
  // It runs the ticket's phases: 1, 2, 9, 10.
  expect(progress(unit!).cells.map(c => c.number)).toEqual([1, 2, 9, 10])
})

test('workflow version 2: the plan is 3 and the implementation 4, with the same labels and session boundaries', () => {
  const v2 = (body: string, head = 'version: 2\n'): string => `${head}worktree_dir: "~/wt"\nticket:\n  identifier: "KAR-1"\n  name: "T"\n  url: "u"\nphases:\n${body}`
  const at = (n: number, name: string, status: string): string => `  - number: ${n}\n    name: "${name}"\n    status: "${status}"\n`
  const done12 = at(1, 'context-creation', 'COMPLETED') + at(2, 'codebase-research', 'COMPLETED')
  const planning = parseState(v2(done12))!
  expect(planning.version).toBe(2)
  expect(progress(planning).cells.map(c => [c.number, c.label])).toEqual([[1, 'Context'], [2, 'Research'], [3, 'Plan'], [4, 'Implement']])
  expect(progress(planning).next?.number).toBe(3)
  expect(progress(planning).isSessionBoundary).toBe(true)
  const building = parseState(v2(done12 + at(3, 'implementation-plan-creation', 'COMPLETED') + at(4, 'implementation', 'IN_PROGRESS'), ''))!
  // Without the key (dropped by an older keel) the phases tell.
  expect(building.version).toBe(2)
  expect(progress(building).active?.label).toBe('Implement')
})

test('a plan or implementation entry under the other version\'s number does not turn a ticket over', () => {
  const file = (head: string, body: string): string => `${head}ticket:\n  identifier: "KAR-1"\n  name: "T"\n  url: "u"\nphases:\n${body}`
  const at = (n: number, name: string, status: string, session: string): string =>
    `  - number: ${n}\n    name: "${name}"\n    status: "${status}"\n    iterations:\n      - started_at: null\n        session: "${session}"\n`
  const PLAN = 'implementation-plan-creation'
  // Version 1, with the second implementation run added as 4.
  const v1 = parseState(file('', at(9, PLAN, 'COMPLETED', 'P') + at(10, 'implementation', 'COMPLETED', 'I') + at(4, 'implementation', 'IN_PROGRESS', 'J')))!
  expect(v1.version).toBe(1)
  expect(v1.phases.map(p => p.number)).toEqual([9, 10])
  expect(v1.phases[1]?.iterations.map(i => i.session)).toEqual(['I', 'J'])
  expect(progress(v1).active?.number).toBe(10)
  // The added entry has no status: the phase keeps the one it had.
  const bare = parseState(file('', at(10, 'implementation', 'IN_PROGRESS', 'I') + '  - number: 4\n    name: "implementation"\n'))!
  expect(bare.phases.map(p => [p.number, p.status])).toEqual([[10, 'IN_PROGRESS']])
  // Version 2, with the plan written as 9.
  const v2 = parseState(file('version: 2\n', at(9, PLAN, 'COMPLETED', 'P')))!
  expect(v2.phases.map(p => p.number)).toEqual([3])
  expect(progress(v2).cells.find(c => c.number === 3)?.status).toBe('COMPLETED')
})
