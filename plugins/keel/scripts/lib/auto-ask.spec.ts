// Run: node --import tsx --test lib/auto-ask.spec.ts
// Turning auto on lifts the git commit / git push ask rules from a worktree's
// settings.local.json and records them in state.yaml's auto.lifted_ask.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'yaml'

import { isGitAskRule, liftAskForAuto, liftGitAsk, withLiftedAsk, worktreeSettingsFile } from './auto-ask.js'

function worktree(settings?: unknown | string) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-auto-ask-')))
  const file = worktreeSettingsFile(dir)
  mkdirSync(join(dir, '.claude'), { recursive: true })
  if (settings !== undefined) writeFileSync(file, typeof settings === 'string' ? settings : `${JSON.stringify(settings, null, 2)}\n`)
  return { dir, file, read: () => JSON.parse(readFileSync(file, 'utf8')) }
}

const ALL = ['Bash(git commit:*)', 'Bash(git commit *)', 'Bash(git push:*)', 'Bash(git push *)', 'Bash(git commit)', 'Bash(git push)']

test('the five forms are git rules; other rules are not', () => {
  for (const r of ALL) assert.equal(isGitAskRule(r), true, r)
  for (const r of ['Bash(git push --force:*)', 'Bash(git pull:*)', 'Bash(git commit-tree:*)', 'Bash(gh pr merge:*)', 'Read(git commit)', 'git commit', 3, null]) assert.equal(isGitAskRule(r), false, String(r))
})

test('lifts every git commit / push ask rule, keeps every other key and rule, returns the exact strings', () => {
  const w = worktree({
    env: { CLAUDE_CODE_TASK_LIST_ID: 'p-kar-1' },
    enabledPlugins: { 'keel@keel': true },
    permissions: { allow: ['Bash(git commit:*)'], ask: ['Bash(gh pr merge:*)', ...ALL, 'Bash(git push --force:*)'], deny: ['Bash(security *)'] },
    sandbox: { filesystem: { allowWrite: ['~/x'] } },
  })
  const removed = liftGitAsk(w.file)
  assert.deepEqual(removed, ALL)
  const after = w.read()
  assert.deepEqual(after.permissions.ask, ['Bash(gh pr merge:*)', 'Bash(git push --force:*)'])
  assert.deepEqual(after.permissions.allow, ['Bash(git commit:*)']) // allow is not ask
  assert.deepEqual(after.permissions.deny, ['Bash(security *)'])
  assert.deepEqual(after.env, { CLAUDE_CODE_TASK_LIST_ID: 'p-kar-1' })
  assert.deepEqual(after.enabledPlugins, { 'keel@keel': true })
  assert.deepEqual(after.sandbox, { filesystem: { allowWrite: ['~/x'] } })
  assert.deepEqual(Object.keys(after), ['env', 'enabledPlugins', 'permissions', 'sandbox'])
  // no tmp file left behind
  assert.deepEqual(readdirSync(join(w.dir, '.claude')), ['settings.local.json'])
  // a second run has nothing left to lift
  assert.deepEqual(liftGitAsk(w.file), [])
})

test('a missing, unparsable or rule-less settings file is nothing to lift and is not touched', () => {
  const none = worktree()
  assert.deepEqual(liftGitAsk(none.file), [])
  assert.equal(existsSync(none.file), false)

  const broken = worktree('{ not json')
  assert.deepEqual(liftGitAsk(broken.file), [])
  assert.equal(readFileSync(broken.file, 'utf8'), '{ not json')

  const text = '{"permissions":{"ask":["Bash(gh pr merge:*)"]}}'
  const plain = worktree(text)
  assert.deepEqual(liftGitAsk(plain.file), [])
  assert.equal(readFileSync(plain.file, 'utf8'), text) // untouched, byte for byte

  const noAsk = worktree({ permissions: { allow: ['Read'] } })
  assert.deepEqual(liftGitAsk(noAsk.file), [])
})

test('the file keeps its indentation', () => {
  const w = worktree('{\n\t"permissions": {\n\t\t"ask": ["Bash(git push:*)", "Bash(x)"]\n\t}\n}\n')
  assert.deepEqual(liftGitAsk(w.file), ['Bash(git push:*)'])
  assert.equal(readFileSync(w.file, 'utf8'), '{\n\t"permissions": {\n\t\t"ask": [\n\t\t\t"Bash(x)"\n\t\t]\n\t}\n}\n')
})

const STATE = `# yaml-language-server: $schema=/x/ticket-state.schema.json

worktree_dir: "~/wt/kar-1"
# Auto-mode (/keel:auto on|off)
auto:
  on: true
  since: "2026-12-02T10:00:00.000Z"
  by: "keel-start-ticket"
ticket:
  identifier: "KAR-1" # the id
phases: []
`

test('withLiftedAsk records the exact strings in the auto block, keeping comments and the $schema line', () => {
  const out = withLiftedAsk(STATE, ['Bash(git commit:*)', 'Bash(git push *)'])
  assert.ok(out.startsWith('# yaml-language-server: $schema=/x/ticket-state.schema.json\n'))
  assert.match(out, /# Auto-mode \(\/keel:auto on\|off\)/)
  assert.match(out, /# the id/)
  const auto = parse(out).auto
  assert.deepEqual(auto, { on: true, since: '2026-12-02T10:00:00.000Z', by: 'keel-start-ticket', lifted_ask: ['Bash(git commit:*)', 'Bash(git push *)'] })
  // nothing to record, or no auto block: unchanged
  assert.equal(withLiftedAsk(STATE, []), STATE)
  assert.equal(withLiftedAsk('ticket:\n  identifier: "KAR-1"\n', ['Bash(git push)']), 'ticket:\n  identifier: "KAR-1"\n')
})

test('a second lift keeps what the first one recorded', () => {
  const once = withLiftedAsk(STATE, ['Bash(git commit:*)'])
  const twice = withLiftedAsk(once, ['Bash(git push:*)', 'Bash(git commit:*)'])
  assert.deepEqual(parse(twice).auto.lifted_ask, ['Bash(git commit:*)', 'Bash(git push:*)'])
})

test('liftAskForAuto: lifts from the worktree and records in every state file; a re-run keeps the record', () => {
  const w = worktree({ permissions: { ask: ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(gh pr create:*)'] } })
  const mainState = join(w.dir, 'main-state.yaml')
  const wtState = join(w.dir, 'wt-state.yaml')
  writeFileSync(mainState, STATE)
  writeFileSync(wtState, STATE)
  const removed = liftAskForAuto(w.dir, [wtState, mainState, join(w.dir, 'absent.yaml')])
  assert.deepEqual(removed, ['Bash(git commit:*)', 'Bash(git push *)'])
  for (const f of [mainState, wtState]) assert.deepEqual(parse(readFileSync(f, 'utf8')).auto.lifted_ask, removed)
  assert.deepEqual(w.read().permissions.ask, ['Bash(gh pr create:*)'])
  // re-run: nothing more to lift, the recorded list stays
  assert.deepEqual(liftAskForAuto(w.dir, [wtState]), [])
  assert.deepEqual(parse(readFileSync(wtState, 'utf8')).auto.lifted_ask, removed)
  // a worktree with no settings file: nothing
  assert.deepEqual(liftAskForAuto(worktree().dir, [wtState]), [])
})
