// Run: node --import tsx --test lib/optional-plugins.spec.ts
// Keel's optional plugins: the table covers the marketplace, and adding or removing one keeps the profile's sources in step.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SCRIPTS_DIR } from './env.js'
import { OPTIONAL_PLUGINS, withSource, withoutSource } from './optional-plugins.js'
import { NEVER_LISTED } from './plugin-list-edit.js'
import { checkProfile } from './profile-check.js'
import { SOURCE_PLUGINS } from './plugin-refs.js'

const put = (p: string, v: unknown) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(v)) }

test('every plugin of the marketplace is offered or never listed; each source is the one its plugin serves', () => {
  const market = JSON.parse(readFileSync(join(SCRIPTS_DIR, '../../../.claude-plugin/marketplace.json'), 'utf8')) as { plugins: { name: string }[] }
  assert.deepEqual(OPTIONAL_PLUGINS.map((p) => p.key).sort(), market.plugins.map((p) => p.name).filter((n) => !NEVER_LISTED.has(n)).map((n) => `${n}@keel`).sort())
  assert.deepEqual(Object.fromEntries(OPTIONAL_PLUGINS.filter((p) => p.source).map((p) => [p.source!.name, p.key])), Object.fromEntries(Object.entries(SOURCE_PLUGINS).map(([s, p]) => [s, `${p}@keel`])))
  assert.ok(OPTIONAL_PLUGINS.every((p) => !p.source === !p.account), 'a source says whose account it uses')
  assert.deepEqual(checkProfile({ sources: OPTIONAL_PLUGINS.flatMap((p) => p.source ?? []) }, { resolveRefs: false }), [])
})

test('withSource / withoutSource: the project’s own entry stays as written', () => {
  const s = { name: 'slack', can: ['context'] }
  assert.deepEqual(withSource(undefined, s), { sources: [s] })
  assert.deepEqual(withSource({ rules: ['a:b.md'], sources: [{ name: 'linear' }] }, s), { rules: ['a:b.md'], sources: [{ name: 'linear' }, s] })
  assert.equal(withSource({ sources: [{ name: 'slack', can: ['updates'] }] }, s), null)
  assert.deepEqual(withoutSource({ sources: [{ name: 'linear' }, s] }, 'slack'), { sources: [{ name: 'linear' }] })
  assert.equal(withoutSource({ rules: [] }, 'slack'), null)
})

test('keel project plugins add / remove: list, source and steps in one go, before this Mac has the plugin', () => {
  const tmp = () => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-opt-')))
  const home = tmp(), root = tmp(), file = join(home, '.keel/config/projects.json')
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  put(file, { v: 1, projects: { p1: { id: 'p1', name: 'p1', remotes: [], roots: [root] } } })
  put(join(root, '.claude/settings.local.json'), { enabledPlugins: { 'keel-browser@keel': true } })
  const env = { ...process.env, HOME: home, KEEL_CONFIG_DIR: join(home, '.keel/config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_BOARD_DATA: join(home, 'board'), KEEL_SECURITY_BIN: '/usr/bin/false', LINEAR_API_KEY: '' }
  const kp = (...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-project'), a, { cwd: root, env, encoding: 'utf8' })
  const entry = () => JSON.parse(readFileSync(file, 'utf8')).projects.p1

  const add = kp('plugins', 'add', 'keel-linear@keel')
  assert.equal(add.status, 0, add.stderr)
  assert.match(add.stdout, /linear is one of the project's sources now/)
  assert.match(add.stdout, /one Linear account each Mac is signed in to/)
  assert.match(add.stdout, /keel config secret linear\.LINEAR_API_KEY/)
  assert.deepEqual(entry().settings.keelPlugins, ['keel-browser@keel', 'keel-linear@keel'], 'what was on stays on')
  assert.deepEqual(entry().keelProfile.sources.map((s: { name: string }) => s.name), ['linear'])
  // Not installed here yet: the profile is good all the same, or keel-board would refuse to share it.
  assert.equal(kp('profile', 'check').status, 0, kp('profile', 'check').stdout)

  assert.equal(kp('plugins', 'add', 'keel-linear@keel').status, 0)
  assert.equal(entry().keelProfile.sources.length, 1, 'once')
  assert.equal(JSON.parse(kp('plugins', '--json').stdout).optional.length, OPTIONAL_PLUGINS.length)

  assert.equal(kp('plugins', 'remove', 'keel-linear').status, 0)
  assert.deepEqual([entry().settings.keelPlugins, entry().keelProfile], [['keel-browser@keel'], { sources: [] }])
})
