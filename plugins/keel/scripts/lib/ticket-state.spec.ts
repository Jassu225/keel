// Run: node --import tsx --test lib/ticket-state.spec.ts
// keel-start-ticket's merge with an existing state, the auto block of --auto, and
// what an auto-mode session is launched with.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse, stringify } from 'yaml'

import { autoBlock, mergeWithExistingState, withAutoBlock, type TicketWorkflowState } from './ticket-state.js'
import { autoLaunch } from './worktree.js'

const base = (over: Partial<TicketWorkflowState> = {}): TicketWorkflowState => ({
  worktree_dir: null,
  ticket: {
    id: 'u', identifier: 'KAR-1', name: 'T', url: 'https://linear.app/x/issue/KAR-1', summary: null,
    dates: { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', due_date: null },
    priority: { value: null, name: 'None' }, status: null, labels: [], assignee: null, whoami: null, estimate: null, parent_project: null,
  },
  slack: { project_thread: null, release_thread: null },
  prs: [],
  phases: [{ number: 0, name: 'ticket-initialization', status: 'COMPLETED', started_at: null, ended_at: null }],
  ...over,
})

test('a restart keeps auto, with the phases and their sessions', () => {
  const existing = base({
    worktree_dir: '~/wt/kar-1',
    auto: { on: true, since: '2026-12-02T10:00:00.000Z', by: 'you' },
    phases: [{ number: 9, name: 'implementation-plan-creation', status: 'IN_PROGRESS', started_at: null, ended_at: null, session: 's-plan', iterations: [{ started_at: '2026-12-02T10:00:00.000Z', ended_at: null, session: 's-plan' }] }],
  })
  const merged = mergeWithExistingState(base(), existing)
  assert.deepEqual(merged.auto, existing.auto)
  assert.equal(merged.phases[0].session, 's-plan')
  assert.equal(merged.phases[0].iterations?.[0].session, 's-plan')
  // what an earlier --auto lifted survives too (turning auto off puts it back)
  const lifted = { on: true, since: '2026-12-02T10:00:00.000Z', by: 'you', lifted_ask: ['Bash(git commit:*)'] }
  assert.deepEqual(mergeWithExistingState(base(), base({ auto: lifted })).auto, lifted)
  // no auto before: none after
  assert.equal('auto' in mergeWithExistingState(base(), base()), false)
})

test('auto sits right after worktree_dir in what is written', () => {
  const state = withAutoBlock(base({ worktree_dir: '~/wt/kar-1' }), { on: true, since: '2026-12-02T10:00:00.000Z', by: 'keel-start-ticket' })
  assert.deepEqual(Object.keys(state).slice(0, 3), ['worktree_dir', 'auto', 'ticket'])
  assert.equal(parse(stringify(state)).auto.by, 'keel-start-ticket')
  // null leaves the state alone
  assert.equal(withAutoBlock(base(), null).auto, undefined)
})

test('--auto writes on, now, and $KEEL_AUTO_BY or keel-start-ticket', () => {
  const now = new Date('2026-12-02T10:00:00.000Z')
  assert.deepEqual(autoBlock({}, now), { on: true, since: '2026-12-02T10:00:00.000Z', by: 'keel-start-ticket' })
  assert.equal(autoBlock({ KEEL_AUTO_BY: 'B:master' }, now).by, 'B:master')
  assert.equal(autoBlock({ KEEL_AUTO_BY: '  ' }, now).by, 'keel-start-ticket')
})

test('an auto session launches with keel-browser and Remote Control; others as before', () => {
  assert.deepEqual(autoLaunch(true), { args: ['--local-plugin', 'keel-browser'], env: { KEEL_REMOTE_CONTROL: '1' } })
  assert.deepEqual(autoLaunch(false), { args: [], env: {} })
})
