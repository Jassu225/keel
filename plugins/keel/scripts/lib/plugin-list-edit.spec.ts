// Run: node --import tsx --test lib/plugin-list-edit.spec.ts
// The shared plugin list's pure part (lib/plugin-list-edit.ts) and `keel project plugins` end to end, in a throwaway HOME.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { dependsOnKeel, inKeel, keyProblem, neededBy, seedFromClaude, withDependencies, withPlugin, withoutPlugin } from './plugin-list-edit.js'
import { SCRIPTS_DIR } from './env.js'

const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-plist-')))
const put = (p: string, v: unknown) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)) }

test('keyProblem and dependsOnKeel', () => {
  assert.equal(keyProblem('keel-linear@keel'), null)
  assert.equal(keyProblem('ks-karmasuite@karmasuite'), null)
  assert.match(keyProblem('keel@keel')!, /always on/)
  assert.match(keyProblem('keel-master@keel')!, /launcher/)
  for (const bad of ['bare', '@x', 'a@', 'a@b@c', '../x@y']) assert.match(keyProblem(bad)!, /not <plugin>@<marketplace>/, bad)
  assert.equal(dependsOnKeel({ dependencies: ['keel@keel'] }), true)
  assert.equal(dependsOnKeel({ dependencies: ['keel'] }), true)
  assert.equal(dependsOnKeel({ dependencies: ['other@keel'] }), false)
  assert.equal(dependsOnKeel({}), false)
})

test('keel-board is part of keel: refused in one line, never seeded or added as a dependency', () => {
  assert.equal(keyProblem('keel-board@keel'), 'keel-board is part of keel now: there is nothing to add')
  assert.deepEqual([inKeel('keel-board@keel'), inKeel('keel-board@other'), inKeel('keel-browser@keel')], [true, false, false])
  // An older manifest still naming it brings nothing onto a list, and nothing needs it.
  const old = () => ({ dependencies: ['keel', 'keel-board'] })
  assert.deepEqual(withDependencies(['keel-messaging@keel'], old, () => true), { list: ['keel-messaging@keel'], added: [] })
})

test('withPlugin / withoutPlugin: one entry per plugin name, sorted', () => {
  assert.deepEqual(withPlugin(['b@keel', 'a@x'], 'a@y'), ['a@y', 'b@keel'])
  assert.deepEqual(withoutPlugin(['b@keel', 'a@x'], 'a'), ['b@keel'])
  assert.deepEqual(withoutPlugin(['b@keel'], 'b@other'), [], 'by name, whatever the marketplace')
})

test('seedFromClaude: project-scope switches only, Keel tracked plugins only, the marketplace source recorded', () => {
  const home = tmp(), root = tmp(), plugins = tmp()
  put(join(root, '.claude', 'settings.json'), { enabledPlugins: { 'keel-slack@keel': true, 'keel-grain@keel': true } })
  put(join(root, '.claude', 'settings.local.json'), { enabledPlugins: { 'keel@keel': true, 'keel-board@keel': true, 'keel-grain@keel': false, 'ks-karmasuite@karmasuite': true, 'neon@other': true, 'lost@karmasuite': true, 'keel-master@keel': true, 'nokey': true } })
  put(join(home, '.claude', 'settings.json'), { enabledPlugins: { 'caveman@caveman': true } })
  put(join(home, '.claude', 'plugins', 'known_marketplaces.json'), { karmasuite: { source: { source: 'git', url: 'git@github.com:example/ks.git' } } })
  put(join(plugins, 'ks-karmasuite', '.claude-plugin', 'plugin.json'), { name: 'ks-karmasuite', dependencies: ['keel@keel'] })
  put(join(plugins, 'neon', '.claude-plugin', 'plugin.json'), { name: 'neon' })
  const pluginRoot = (n: string) => (['ks-karmasuite', 'neon'].includes(n) ? join(plugins, n) : null)
  const seed = seedFromClaude(root, { home, env: {}, pluginRoot })
  assert.deepEqual(seed.plugins, ['keel-slack@keel', 'ks-karmasuite@karmasuite'], 'settings.local.json wins (grain off); keel and keel-master never; caveman (user scope) never')
  assert.deepEqual(seed.marketplaces, { karmasuite: { source: 'git', url: 'git@github.com:example/ks.git' } })
  const why = Object.fromEntries(seed.skipped.map((s) => [s.key, s.why]))
  assert.match(why['neon@other'], /does not depend on keel/)
  assert.match(why['lost@karmasuite'], /folder was not found/)
  assert.match(why.nokey, /not <plugin>@<marketplace>/)
})

test('keel project plugins: seed once, add, remove, list --json; the marketplace map follows the list', () => {
  const home = tmp(), cfg = join(home, '.keel', 'config'), root = tmp()
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  put(join(cfg, 'projects.json'), { v: 1, projects: { p1: { id: 'p1', name: 'p1', remotes: [], roots: [root], settings: { agent: 'codex' } } } })
  put(join(root, '.claude', 'settings.local.json'), { enabledPlugins: { 'keel-linear@keel': true } })
  put(join(home, '.claude', 'plugins', 'known_marketplaces.json'), { karmasuite: { source: { source: 'github', repo: 'example/ks' } } })
  const env = { ...process.env, HOME: home, KEEL_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_BOARD_DATA: join(home, 'board') }
  const kp = (...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-project'), ['plugins', ...a], { cwd: root, env, encoding: 'utf8' })
  const listed = () => JSON.parse(kp('--json').stdout)
  assert.equal(listed().plugins, null)
  assert.match(kp().stdout, /Shared list of p1: none yet/)
  const seeded = kp('seed')
  assert.equal(seeded.status, 0, seeded.stderr)
  assert.deepEqual(listed().plugins, ['keel-linear@keel'])
  assert.equal(kp('seed').status, 1, 'once only')
  assert.equal(kp('add', 'ks-karmasuite@karmasuite').status, 0)
  const l = listed()
  assert.deepEqual(l.plugins, ['keel-linear@keel', 'ks-karmasuite@karmasuite'])
  assert.deepEqual(l.marketplaces, { karmasuite: { source: 'github', repo: 'example/ks' } })
  assert.equal(l.applied, null, 'nothing applied on this Mac yet')
  assert.deepEqual(l.on, [], 'so only keel is on here')
  assert.match(kp().stdout, /Applied on this Mac: not yet, so only keel is on here/)
  assert.equal(kp('add', 'x@nowhere').status, 1, 'a marketplace nobody knows')
  // --from names a new marketplace; a different repository for one the list has is refused, the same one is fine.
  assert.equal(kp('add', 'x@nowhere', '--from', '-u@host:/x').status, 1)
  assert.equal(kp('add', 'x@nowhere', '--from', 'https://github.com/example/nowhere').status, 0)
  assert.deepEqual(listed().marketplaces.nowhere, { source: 'git', url: 'https://github.com/example/nowhere' })
  assert.match(kp('add', 'y@nowhere', '--from', 'else/where').stderr, /already; every Mac follows that one/)
  assert.equal(kp('add', 'y@nowhere', '--from', 'example/nowhere').status, 0)
  assert.equal(kp('remove', 'y').status, 0)
  assert.equal(kp('remove', 'x').status, 0)
  assert.equal(kp('add', 'keel@keel').status, 1)
  assert.equal(kp('remove', 'ks-karmasuite').status, 0)
  assert.deepEqual(listed().marketplaces, {}, 'no plugin of karmasuite left: its source goes too')
  assert.equal(kp('remove', 'ks-karmasuite').status, 1)
  // What a person takes off is remembered (keel-board never puts it back by itself), until it is added again.
  const off = () => JSON.parse(readFileSync(join(cfg, 'projects.json'), 'utf8')).projects.p1.settings.keelPluginsOff
  assert.deepEqual(off(), ['ks-karmasuite@karmasuite', 'x@nowhere', 'y@nowhere'])
  assert.equal(kp('add', 'x@nowhere', '--from', 'https://github.com/example/nowhere').status, 0)
  assert.deepEqual(off(), ['ks-karmasuite@karmasuite', 'y@nowhere'])
  assert.equal(kp('remove', 'x').status, 0)
  const entry = JSON.parse(readFileSync(join(cfg, 'projects.json'), 'utf8')).projects.p1
  assert.equal(entry.settings.agent, 'codex', 'other settings kept')
  // A list from before the merge: its keel-board entry stays through other edits (an older Mac needs it), can't be added, can be removed.
  const file = join(cfg, 'projects.json')
  const reg = JSON.parse(readFileSync(file, 'utf8'))
  reg.projects.p1.settings.keelPlugins.push('keel-board@keel')
  put(file, reg)
  const board = kp('add', 'keel-board@keel')
  assert.equal(board.status, 1)
  assert.match(board.stderr, /^keel project: keel-board is part of keel now: there is nothing to add\n$/)
  assert.equal(kp('add', 'keel-slack@keel').status, 0)
  assert.ok(listed().plugins.includes('keel-board@keel'))
  assert.equal(kp('remove', 'keel-slack').status, 0)
  assert.equal(kp('remove', 'keel-board').status, 0)
  assert.ok(!listed().plugins.includes('keel-board@keel'))
})

test("keel project add: a new project's list starts with what Claude Code has on there, shown before the yes; nothing on: no list; a known id: the list comes from the board", () => {
  const home = tmp(), cfg = join(home, '.keel', 'config')
  const repo = (enabled?: Record<string, boolean>) => {
    const root = tmp()
    execFileSync('git', ['init', '-q', '-b', 'main', root])
    if (enabled) put(join(root, '.claude', 'settings.local.json'), { enabledPlugins: enabled })
    return root
  }
  // No keel-board on this PATH answers, so no store is asked.
  const env = { ...process.env, HOME: home, KEEL_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_BOARD_DATA: join(home, 'board'), KEEL_ROOT_KEEL_BOARD: '', PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
  const add = (cwd: string, ...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-project'), ['add', ...a], { cwd, env, encoding: 'utf8' })
  const entries = () => Object.values(JSON.parse(readFileSync(join(cfg, 'projects.json'), 'utf8')).projects) as { id: string; settings?: { keelPlugins?: string[] }; keelPluginsApplied?: string[] }[]

  const one = add(repo({ 'keel@keel': true, 'keel-linear@keel': true, 'keel-grain@keel': false, 'neon@other': true }), '--prefix', 'ONE', '--yes')
  assert.equal(one.status, 0, one.stderr)
  assert.match(one.stdout, /these Keel plugins are on, beside keel \(its shared plugin list\): keel-linear@keel/)
  assert.match(one.stdout, /left out: neon@other/)
  assert.match(one.stdout, /keel setup sync/)
  assert.deepEqual(entries()[0].settings?.keelPlugins, ['keel-linear@keel'])
  assert.equal(entries()[0].keelPluginsApplied, undefined, 'only keel setup sync says it is applied')

  const two = add(repo({ 'keel@keel': true }), '--prefix', 'TWO', '--yes')
  assert.equal(two.status, 0, two.stderr)
  assert.match(two.stdout, /none yet \(keel project plugins add/)
  assert.equal(entries()[1].settings, undefined, 'nothing on: no list to apply')

  const three = add(repo({ 'keel-linear@keel': true }), '--id', 'from-elsewhere', '--prefix', 'THR', '--yes')
  assert.equal(three.status, 0, three.stderr)
  assert.equal(entries().find((e) => e.id === 'from-elsewhere')?.settings, undefined)
  assert.match(three.stdout, /once keel-board has brought the list to this Mac/)
})

test('withDependencies / neededBy: a bundle brings its tracked dependencies; keel never; one it needs can\'t go', () => {
  const m: Record<string, unknown> = {
    'ks-suite@karmasuite': { dependencies: ['keel@keel', 'keel-grain@keel', 'ks-karmasuite', 'plannotator@plannotator'] },
    'ks-karmasuite@karmasuite': { dependencies: ['keel@keel'] },
    'keel-grain@keel': { dependencies: ['keel'] },
  }
  const tracked = (k: string) => k.endsWith('@keel') || k === 'ks-karmasuite@karmasuite'
  const r = withDependencies(['ks-suite@karmasuite'], (k) => m[k] ?? null, tracked)
  assert.deepEqual(r.list, ['keel-grain@keel', 'ks-karmasuite@karmasuite', 'ks-suite@karmasuite'])
  assert.deepEqual(r.added.sort(), ['keel-grain@keel', 'ks-karmasuite@karmasuite'])
  assert.deepEqual(neededBy(r.list, 'keel-grain', (k) => m[k] ?? null), ['ks-suite@karmasuite'])
  assert.deepEqual(neededBy(r.list, 'ks-suite', (k) => m[k] ?? null), [])
})
