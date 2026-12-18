// Run: node --import tsx --test lib/ticket-state.spec.ts
// keel-start-ticket's merge with an existing state, the auto block of --auto, and
// what an auto-mode session is launched with.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse, stringify } from 'yaml'

import { SCRIPTS_DIR } from './env.js'
import { autoBlock, mergeWithExistingState, withAutoBlock, type TicketWorkflowState } from './ticket-state.js'
import { schemaFile, workflowVersion, WORKFLOW_VERSION } from './workflow-types.js'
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
  // an older file's retired lifted_ask is carried as it is (keel-board drops it at the next change)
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

test('an auto session launches with Remote Control; others as before', () => {
  assert.deepEqual(autoLaunch(true), { args: [], env: { KEEL_REMOTE_CONTROL: '1' } })
  assert.deepEqual(autoLaunch(false), { args: [], env: {} })
  assert.deepEqual(autoLaunch(true, 'claude'), { args: [], env: { KEEL_REMOTE_CONTROL: '1' } })
  assert.deepEqual(autoLaunch(true, 'codex'), { args: [], env: {} }, 'Remote Control is Claude Code\'s only')
})

test('a restart keeps the workflow version: a version 1 ticket never becomes version 2', () => {
  const at = (number: number, name: string) => ({ number, name, status: 'COMPLETED' as const, started_at: null, ended_at: null })
  const fresh = base({ version: WORKFLOW_VERSION })
  assert.equal('version' in mergeWithExistingState(fresh, base({ phases: [at(9, 'implementation-plan-creation')] })), false)
  assert.equal('version' in mergeWithExistingState(fresh, base()), false, 'started in version 1, no phase run yet')
  assert.equal(mergeWithExistingState(fresh, base({ version: 2 })).version, 2)
  // An older keel refreshed the ticket and dropped the key: told by the phases, and written back.
  assert.equal(mergeWithExistingState(fresh, base({ phases: [at(3, 'implementation-plan-creation')] })).version, 2)
  // The key stays first in the file, above worktree_dir, with auto set too.
  assert.deepEqual(Object.keys(withAutoBlock(base({ version: 2 }), autoBlock())).slice(0, 3), ['version', 'worktree_dir', 'auto'])
})

test('workflowVersion: the stated version, else the numbers of the plan and the implementation, else 1', () => {
  assert.equal(workflowVersion({ version: 2, phases: [] }), 2)
  assert.equal(workflowVersion({ phases: [{ number: 4, name: 'implementation' }] }), 2)
  assert.equal(workflowVersion({ phases: [{ number: 10, name: 'implementation' }] }), 1)
  assert.equal(workflowVersion({ phases: [{ number: 3, name: 'initial-prd-draft' }] }), 1, "version 1's project workflow")
  assert.equal(workflowVersion({ phases: [{ number: 9, name: 'implementation-plan-creation' }, { number: 4, name: 'implementation' }] }), 1, 'one 9 or 10 is enough for version 1')
  assert.equal(workflowVersion({ version: '2' }), 2, 'a quoted version')
  assert.equal(workflowVersion(null), 1)
})

test('every version has its schemas; version 2 requires version and stops at phase 4', () => {
  const read = (kind: 'ticket' | 'unit', v: number) => JSON.parse(readFileSync(join(SCRIPTS_DIR, schemaFile(kind, v)), 'utf8'))
  for (const kind of ['ticket', 'unit'] as const) {
    assert.ok(!read(kind, 1).required.includes('version'))
    assert.ok(read(kind, WORKFLOW_VERSION).required.includes('version'))
    assert.equal(read(kind, WORKFLOW_VERSION).properties.version.const, WORKFLOW_VERSION)
  }
  const phase = read('ticket', 2).$defs.phase.properties
  assert.equal(phase.number.maximum, 4)
  for (const v of [1, 2]) assert.ok(read('ticket', v).$defs.phase.properties.revisits && read('ticket', v).$defs.phase.properties.iterations.items.properties.docs)
})
