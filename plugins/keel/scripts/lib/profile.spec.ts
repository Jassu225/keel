// Run: node --import tsx --test lib/profile.spec.ts
// The effective profile of the new shape (docs/project-layers-contract.md, section 1):
// the entry's keelProfile with this Mac's overrides on top, and the settings with
// the plugins.* overrides. The two lookups of a project (new, legacy) are
// compared against the hooks' copy in lib/project-sh.spec.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { applyOverrides, effectiveSettings, findProfile } from './profile.js'
import type { KeelProfile, ProjectEntry } from './project.js'

function entry(more: Partial<ProjectEntry> = {}): ProjectEntry {
  return { id: 'p-abc123', name: 'p', roots: ['~/p'], remotes: [], board: true, backup: true, addedAt: '2026-12-14T00:00:00.000Z', ...more }
}

test('applyOverrides: worktree.dir and knowledge.path replace the profile\'s; nothing else does; the input is not changed', () => {
  const profile: KeelProfile = { worktree: { dir: '../a', ticket_names: true }, knowledge: { path: '~/kb' }, rules: ['p:a.md'] }
  const out = applyOverrides(profile, { 'worktree.dir': '~/wt', 'knowledge.path': '/kb2', 'rules': 'x', 'plugins.x.y': 'z' })
  assert.deepEqual(out, { worktree: { dir: '~/wt', ticket_names: true }, knowledge: { path: '/kb2' }, rules: ['p:a.md'] })
  assert.deepEqual(profile, { worktree: { dir: '../a', ticket_names: true }, knowledge: { path: '~/kb' }, rules: ['p:a.md'] })
  assert.deepEqual(applyOverrides({}, { 'worktree.dir': '/x' }), { worktree: { dir: '/x' } })
  assert.deepEqual(applyOverrides({ worktree: { dir: '../a' } }, { 'worktree.dir': '' }), { worktree: { dir: '../a' } }, 'an empty value is no override')
  assert.deepEqual(applyOverrides({ worktree: { dir: '../a' } }, { 'worktree.dir': 5 }), { worktree: { dir: '../a' } })
  for (const bad of [undefined, null, 'x', ['a']]) assert.deepEqual(applyOverrides({ rules: [] }, bad), { rules: [] })
})

test('effectiveSettings: plugins.<plugin>.<key…> overrides go into settings.plugins', () => {
  const e = entry({
    settings: { board: true, plugins: { 'ks-x': { memory: { dir: '~/git/mem', keep: 1 } } } },
    overrides: { 'plugins.ks-x.memory.dir': '~/other', 'plugins.new.a.b': 'c', 'worktree.dir': '/ignored', 'plugins.short': 'x', 'plugins..x': 'y' },
  })
  assert.deepEqual(effectiveSettings(e), {
    board: true,
    plugins: { 'ks-x': { memory: { dir: '~/other', keep: 1 } }, new: { a: { b: 'c' } } },
  })
  assert.deepEqual(e.settings, { board: true, plugins: { 'ks-x': { memory: { dir: '~/git/mem', keep: 1 } } } }, 'the entry is not changed')
  assert.deepEqual(effectiveSettings(entry()), {})
  assert.deepEqual(effectiveSettings(entry({ overrides: { 'plugins.a.b': 'c' } })), { plugins: { a: { b: 'c' } } })
})

test('findProfile: a keelProfile object is the profile (kind new, no folder or file); anything else falls to the legacy lookup', () => {
  const found = findProfile(entry({ keelProfile: { ticketPrefixes: ['P'] }, overrides: { 'worktree.dir': '/w' }, profile: '/does/not/matter' }))
  assert.deepEqual(found, { kind: 'new', profile: { ticketPrefixes: ['P'], worktree: { dir: '/w' } } })
  // a profile folder that does not exist: legacy finds nothing
  assert.equal(findProfile(entry({ profile: '/does/not/exist' })), null)
  assert.equal(findProfile(entry({ keelProfile: 'x' as unknown as KeelProfile })), null)
  assert.equal(findProfile(entry({ keelProfile: [] as unknown as KeelProfile })), null)
})
