// Run: node --import tsx --test lib/profile-check.spec.ts
// The checks on a profile of the new shape (docs/project-layers-contract.md, section 4).
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { checkProfile, sourcePluginProblem } from './profile-check.js'

const ok = { resolveRefs: false }

test('a good profile has no problems; so has an empty one', () => {
  assert.deepEqual(checkProfile({}, ok), [])
  assert.deepEqual(
    checkProfile(
      {
        ticketPrefixes: ['KAR'],
        worktree: { dir: '~/wt/x', ticket_names: true, copy: ['apps/www/.env', 'thoughts', '.mcp.json'] },
        rules: ['some-plugin:rules/a.md'],
        sources: [
          { name: 'tracker', can: ['start', 'context'], recognises: '^[A-Z]+-[0-9]+$', start: 'keel:start-ticket' },
          { name: 'chat', can: ['context'] },
        ],
        master: { plugins: ['x-master'], rules: ['some-plugin:rules/master.md'] },
        review: { loop: 'greploop', rerequest: '@bot' },
        knowledge: { path: '~/git/docs' },
      },
      ok,
    ),
    [],
  )
})

test('the profile must be one object', () => {
  for (const bad of [null, [], 'x', 5, undefined]) assert.equal(checkProfile(bad, ok).length, 1, String(bad))
})

test('unknown keys are problems that name the field, and say where moved fields went', () => {
  const problems = checkProfile(
    {
      name: 'x',
      project: { remotes: [] },
      neon: {},
      colour: 'red',
      worktree: { before: ['a'], setup: ['b'], other: 1 },
      sources: [{ name: 'a', use: 'text', what: 1 }],
      master: { x: 1 },
      review: { y: 1 },
      knowledge: { z: 1 },
    },
    ok,
  )
  const keys = ['name', 'project', 'neon', 'colour', 'worktree.before', 'worktree.setup', 'worktree.other', 'sources[0].use', 'sources[0].what', 'master.x', 'review.y', 'knowledge.z']
  for (const k of keys) assert.ok(problems.some((p) => p.startsWith(`${k}:`)), `${k} in ${JSON.stringify(problems)}`)
  assert.equal(problems.length, keys.length)
  assert.match(problems.find((p) => p.startsWith('worktree.setup'))!, /events\.worktree-setup/)
  assert.match(problems.find((p) => p.startsWith('sources[0].use'))!, /rules/)
})

test('wrong types', () => {
  const problems = checkProfile(
    {
      ticketPrefixes: 'KAR',
      worktree: { dir: 5, ticket_names: 'yes', copy: 'x' },
      rules: [1],
      sources: [{ name: '' }, 'linear', { name: 'a', can: 'x', recognises: '(' }],
      master: { plugins: [3], rules: 'x' },
      review: { loop: 5, rerequest: [] },
      knowledge: { path: '' },
    },
    ok,
  )
  for (const k of ['ticketPrefixes', 'worktree.dir', 'worktree.ticket_names', 'worktree.copy', 'rules', 'sources[0].name', 'sources[1]', 'sources[2].can', 'sources[2].recognises', 'master.plugins', 'master.rules', 'review.loop', 'review.rerequest', 'knowledge.path']) {
    assert.ok(problems.some((p) => p.startsWith(`${k}:`)), `${k} in ${JSON.stringify(problems)}`)
  }
  for (const bad of [{ worktree: 'x' }, { sources: 'x' }, { master: [] }, { review: 'x' }, { knowledge: 5 }]) {
    assert.equal(checkProfile(bad, ok).length, 1, JSON.stringify(bad))
  }
})

test('worktree.copy: relative, inside the checkout', () => {
  const problems = checkProfile({ worktree: { copy: ['fine/x', '../up', 'a/../b', '/abs', '~/home', '~x', ''] } }, ok)
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    ['worktree.copy[1]', 'worktree.copy[2]', 'worktree.copy[3]', 'worktree.copy[4]', 'worktree.copy[5]', 'worktree.copy[6]'],
  )
  assert.deepEqual(checkProfile({ worktree: { copy: ['..hidden', 'a..b'] } }, ok), [], 'only a ".." segment is a problem')
})

test('rules, master.rules and sources[].start: the reference forms', () => {
  const problems = checkProfile(
    { rules: ['no-colon.md', 'p:ok.md'], master: { rules: ['/abs/path.md'] }, sources: [{ name: 'a', start: 'start-ticket' }] },
    ok,
  )
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    ['rules[0]', 'sources[0].start', 'master.rules[0]'],
  )
})

/** The project's shared plugin list as this Mac applied it; returns the Keel config folder. */
function applied(base: string, root: string, keys: string[]): string {
  const cfg = join(base, 'cfg')
  mkdirSync(cfg, { recursive: true })
  writeFileSync(join(cfg, 'projects.json'), JSON.stringify({ v: 1, projects: { p: { id: 'p', name: 'p', roots: [root], remotes: [], keelPluginsApplied: keys } } }))
  return cfg
}

test('resolveRefs: each reference must resolve; without it they are not looked up', () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-profile-check-')))
  const root = join(base, 'project')
  const pluginDir = join(base, 'plugins', 'rp')
  mkdirSync(join(root, '.claude'), { recursive: true })
  mkdirSync(join(pluginDir, 'rules'), { recursive: true })
  writeFileSync(join(pluginDir, 'rules', 'a.md'), 'a')
  writeFileSync(join(pluginDir, 'go'), '#!/bin/bash\n')
  chmodSync(join(pluginDir, 'go'), 0o755)
  writeFileSync(join(pluginDir, 'keel-plugin.json'), JSON.stringify({ commands: { go: 'go' } }))
  const cfg = applied(base, root, ['rp@mkt'])
  const refs = { home: join(base, 'home'), env: { KEEL_CONFIG_DIR: cfg } as NodeJS.ProcessEnv, pluginRoot: (n: string) => (n === 'rp' ? pluginDir : null) }
  const profile = {
    rules: ['rp:rules/a.md', 'rp:rules/missing.md', 'off:rules/a.md'],
    master: { rules: ['rp:rules/a.md', 'rp:nothing.md'] },
    sources: [
      { name: 'one', start: 'rp:go' },
      { name: 'two', start: 'rp:undeclared' },
    ],
  }
  assert.deepEqual(checkProfile(profile, { root, resolveRefs: false }, refs), [])
  const problems = checkProfile(profile, { root, resolveRefs: true }, refs)
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    ['rules[1]', 'rules[2]', 'sources[1].start', 'master.rules[1]'],
  )
  // Without a root there is nothing to resolve against: the forms are still checked.
  assert.deepEqual(checkProfile(profile, { resolveRefs: true }, refs), [])
})

test('resolveRefs: master.plugins entries must be declared in the "masterPlugins" of a plugin switched on in the project (a profile may come from the store)', () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-profile-check-mp-')))
  const root = join(base, 'project')
  const declaring = join(base, 'plugins', 'dp')
  const off = join(base, 'plugins', 'offp')
  const plain = join(base, 'plugins', 'plain')
  mkdirSync(join(root, '.claude'), { recursive: true })
  for (const dir of [declaring, off, plain]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(declaring, 'keel-plugin.json'), JSON.stringify({ masterPlugins: ['wanted', 'also', 7, ''] }))
  writeFileSync(join(off, 'keel-plugin.json'), JSON.stringify({ masterPlugins: ['from-off'] }))
  writeFileSync(join(plain, 'keel-plugin.json'), '{ not json')
  const cfg = applied(base, root, ['dp@mkt', 'plain@mkt'])
  const folders: Record<string, string> = { dp: declaring, offp: off, plain }
  const refs = { home: join(base, 'home'), env: { KEEL_CONFIG_DIR: cfg } as NodeJS.ProcessEnv, pluginRoot: (n: string) => folders[n] ?? null }
  const profile = { master: { plugins: ['wanted', 'stranger', 'from-off', 'keel-master', 'also'] } }
  assert.deepEqual(checkProfile(profile, { root, resolveRefs: false }, refs), [], 'not looked up without resolveRefs')
  const problems = checkProfile(profile, { root, resolveRefs: true }, refs)
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    ['master.plugins[1]', 'master.plugins[2]'],
    'declared ones and keel-master pass; one nobody declares, and one only a plugin that is not switched on declares, do not',
  )
  assert.match(problems[0], /"stranger" is not declared in the "masterPlugins"/)
  assert.deepEqual(checkProfile({ master: { plugins: [] } }, { root, resolveRefs: true }, refs), [])
})

test('resolveRefs: linear, slack and grain are valid sources only while their Keel plugin is installed and switched on in the project', () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-profile-check-src-')))
  const root = join(base, 'project')
  mkdirSync(join(root, '.claude'), { recursive: true })
  const folders: Record<string, string> = {}
  for (const n of ['keel-linear', 'keel-slack']) {
    folders[n] = join(base, 'plugins', n)
    mkdirSync(folders[n], { recursive: true })
  }
  // keel-linear installed and on; keel-slack installed but off; keel-grain not installed (on the list).
  const cfg = applied(base, root, ['keel-linear@keel', 'keel-grain@keel'])
  const refs = { home: join(base, 'home'), env: { KEEL_CONFIG_DIR: cfg } as NodeJS.ProcessEnv, pluginRoot: (n: string) => folders[n] ?? null }
  const profile = { sources: [{ name: 'linear' }, { name: 'slack' }, { name: 'grain' }, { name: 'vercel' }] }
  assert.deepEqual(checkProfile(profile, { root, resolveRefs: false }, refs), [], 'not looked up without resolveRefs')
  const problems = checkProfile(profile, { root, resolveRefs: true }, refs)
  assert.deepEqual(problems.map((p) => p.split(':')[0]), ['sources[1]', 'sources[2]'], 'linear passes; vercel has no Keel plugin')
  assert.match(problems[0], /slack needs the keel-slack plugin switched on in this project/)
  assert.match(problems[1], /grain needs the keel-grain plugin, which is not installed/)
  assert.equal(sourcePluginProblem('vercel', root, refs), null)
})
