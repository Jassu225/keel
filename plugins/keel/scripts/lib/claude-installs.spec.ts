// Run: node --import tsx --test lib/claude-installs.spec.ts
// Installs for the whole user in Claude Code (docs/app-neutral-setup-plan.md, "Step 7"): the planner with and
// without the marker, and the move end to end in a throwaway HOME with a fake `claude` that behaves as the real
// one does: `install --scope user` turns on the plugin and what it depends on even over `false`, a dependency's
// record is marked `auto`, an explicit install clears the mark. No Codex.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SCRIPTS_DIR } from './env.js'
import { type MacInput, type ProjectInput, installActions, mayTurnOn, switchActions, userKeys } from './plugin-sync-plan.js'

// ── planner ──

const manifests: Record<string, { dependencies?: string[] }> = {
  'keel@keel': {},
  'keel-browser@keel': { dependencies: ['keel'] },
  'keel-grain@keel': { dependencies: ['keel'] },
  'keel-master@keel': { dependencies: ['keel'] },
  'ks-suite@karmasuite': { dependencies: ['keel@keel', 'keel-grain@keel', 'ks-master@karmasuite', 'other@karmasuite'] },
  'ks-master@karmasuite': { dependencies: ['keel@keel'] },
  'other@karmasuite': {},
}
function mac(userScope: boolean, installed: string[] = []): MacInput {
  return {
    claude: { markets: new Set(['keel', 'karmasuite']), installedFor: (k) => installed.includes(k), installedKeys: () => installed, enabled: () => null, ...(userScope ? { userScope } : {}) },
    codex: null,
    keelPlugins: new Set(Object.keys(manifests).filter((k) => k.endsWith('@keel')).map((k) => k.replace(/@.*/, ''))),
    manifest: (n, m) => manifests[`${n}@${m}`] ?? null,
  }
}
const proj = (list: string[], over: Partial<ProjectInput> = {}): ProjectInput => ({ id: 'p1', roots: ['/r', '/s'], worktrees: [], list, markets: {}, keep: [], ...over })

test('planner: without the marker an install per checkout; with it, one for the user per plugin', () => {
  assert.deepEqual(installActions(proj(['keel-grain@keel']), mac(false, ['keel@keel'])).actions, [
    { app: 'claude', kind: 'install', key: 'keel-grain@keel', root: '/r' },
    { app: 'claude', kind: 'install', key: 'keel-grain@keel', root: '/s' },
  ])
  assert.deepEqual(installActions(proj(['keel-grain@keel']), mac(true, ['keel@keel'])).actions, [
    { app: 'claude', kind: 'install', key: 'keel-grain@keel', root: '/r', scope: 'user', mayOn: ['keel-grain@keel', 'keel@keel'] },
  ])
})

test('planner: what the move installs and may switch on leaves out keel-master, masterPlugins and others\' plugins', () => {
  const m = mac(true)
  assert.deepEqual(userKeys([proj(['ks-suite@karmasuite', 'other@karmasuite', 'keel-master@keel', 'ks-master@karmasuite'], { keep: ['ks-master'] })], m), {
    keys: ['keel@keel', 'ks-suite@karmasuite'],
    notes: ["other@karmasuite: it does not depend on keel, so Keel does not install it (it stays each Mac's own)"],
  })
  assert.deepEqual(mayTurnOn('ks-suite@karmasuite', m, ['ks-master']), ['keel-grain@keel', 'keel@keel', 'ks-suite@karmasuite'])
})

test('planner: a plugin for Codex only is never installed or on in Claude Code, and is in Codex', () => {
  const key = 'keel-grain@keel', list = [key, 'keel-browser@keel']
  for (const userScope of [false, true]) {
    const m: MacInput = { ...mac(userScope, ['keel@keel']), apps: (k) => (k === key ? ['codex'] : null), codex: { has: new Set(), hasManifest: () => true, worktrees: [] } }
    const installs = installActions(proj(list), m).actions.filter((a) => a.kind === 'install')
    assert.ok(!installs.some((a) => a.app === 'claude' && a.key === key))
    assert.ok(installs.some((a) => a.app === 'claude' && a.key === 'keel-browser@keel'))
    assert.ok(installs.some((a) => a.app === 'codex' && a.key === key))
    assert.deepEqual(userKeys([proj(list)], m).keys, ['keel@keel', 'keel-browser@keel'])
    // One an older Keel switched on there goes off.
    const on = { ...m, claude: { ...m.claude!, enabled: () => ({ 'keel@keel': true, 'keel-browser@keel': true, [key]: true }) } }
    assert.deepEqual(switchActions(proj(list, { roots: ['/r'] }), on).actions, [{ app: 'claude', kind: 'switch', file: '/r/.claude/settings.local.json', set: { [key]: false } }])
  }
})

// ── end to end ──

const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-cinst-')))
const put = (p: string, v: unknown) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2)) }
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

const PLUGINS: Record<string, string[]> = { keel: [], 'keel-browser': ['keel'], 'keel-grain': ['keel'], 'abundle': ['keel', 'keel-grain'] }

// The fake claude. `<home>/fail` names a key whose install fails (after it switched things on, as the worst case,
// and before its own record);
// `<home>/kill` names one after whose install the caller is killed (a stop between the install and the write).
const FAKE = `
const fs = require('fs'), path = require('path')
const home = process.env.HOME, cwd = process.cwd(), args = process.argv.slice(2)
fs.appendFileSync(path.join(home, 'claude.log'), args.join(' ') + '\\n')
if (args[0] !== 'plugin' || args[1] !== 'install') process.exit(0)
const key = args[2], scope = args[4] || 'user'
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const ip = path.join(home, '.claude/plugins/installed_plugins.json')
const sf = scope === 'user' ? path.join(home, '.claude/settings.json') : path.join(cwd, '.claude/settings.local.json')
const data = read(ip, { version: 2, plugins: {} }), settings = read(sf, {})
const deps = (k) => (read(path.join(home, 'market/plugins', k.split('@')[0], '.claude-plugin/plugin.json'), {}).dependencies || []).map((d) => d.split('@')[0] + '@keel')
const all = [key]; for (let i = 0; i < all.length; i++) for (const d of deps(all[i])) if (!all.includes(d)) all.push(d)
for (const k of all) {
  const list = (data.plugins[k] ||= [])
  let e = list.find((x) => x.scope === scope && (scope === 'user' || x.projectPath === cwd))
  if (!e) list.push((e = { scope, ...(scope === 'user' ? {} : { projectPath: cwd }), installPath: path.join(home, 'market/plugins', k.split('@')[0]), version: '1.0.0', ...(k === key ? {} : { auto: true }) }))
  if (k === key) delete e.auto
  ;(settings.enabledPlugins ||= {})[k] = true
}
const named = (f) => { try { return fs.readFileSync(path.join(home, f), 'utf8').trim() === key } catch { return false } }
if (named('fail')) delete data.plugins[key]
fs.mkdirSync(path.dirname(sf), { recursive: true })
fs.writeFileSync(sf, JSON.stringify(settings, null, 2))
fs.writeFileSync(ip, JSON.stringify(data))
if (named('kill')) { fs.rmSync(path.join(home, 'kill')); process.kill(process.ppid, 'SIGKILL') }
if (named('fail')) { console.error('boom'); process.exit(1) }
`

interface Opts { user?: unknown; records?: Record<string, unknown[]> | null; copy?: boolean }

function world(list: string[] | null, opts: Opts = {}) {
  const home = tmp()
  const root = join(home, 'proj')
  mkdirSync(root, { recursive: true })
  spawnSync('git', ['init', '-q', root])
  const market = join(home, 'market')
  put(join(market, '.claude-plugin/marketplace.json'), { name: 'keel', plugins: Object.keys(PLUGINS).map((n) => ({ name: n, source: `./plugins/${n}` })) })
  for (const [n, dependencies] of Object.entries(PLUGINS)) put(join(market, 'plugins', n, '.claude-plugin/plugin.json'), { name: n, version: '1.0.0', dependencies })
  put(join(home, '.claude/plugins/known_marketplaces.json'), { keel: { source: { source: 'git', url: 'https://github.com/Jassu225/keel.git' }, installLocation: market } })
  const local = (projectPath: string) => [{ scope: 'local', projectPath, installPath: join(market, 'plugins/keel'), version: '1.0.0' }]
  const records = opts.records === undefined ? { 'keel@keel': local(root) } : opts.records
  if (records) put(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: records })
  const settings = join(home, '.claude/settings.json')
  if (opts.user !== undefined) put(settings, opts.user)
  const local_ = join(root, '.claude/settings.local.json')
  put(local_, { env: { KEEP: '1' } })
  const registry = join(home, '.keel/config/projects.json')
  put(registry, { v: 1, projects: { p1: { id: 'p1', name: 'proj', roots: ['~/proj'], remotes: [], board: false, backup: false, ...(list ? { settings: { keelPlugins: list } } : {}) } } })
  if (opts.copy !== false) {
    const code = join(home, '.keel/plugins/keel/code')
    put(join(code, '1.0.0/.claude-plugin/plugin.json'), { name: 'keel', version: '1.0.0' })
    symlinkSync('1.0.0', join(code, 'current'))
  }
  put(join(home, 'fake.cjs'), FAKE)
  const stub = join(home, 'bin/claude')
  put(stub, `#!/bin/bash\nexec "${process.execPath}" "${join(home, 'fake.cjs')}" "$@"\n`)
  chmodSync(stub, 0o755)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, KEEL_CONFIG_DIR: join(home, '.keel/config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), KEEL_CLAUDE_BIN: stub, KEEL_CODEX_BIN: join(home, 'no-codex') }
  for (const k of Object.keys(env)) if (/^KEEL_(ROOT_|TRY|UPDATE_LOCK|PROJECT_ROOT)/.test(k)) delete env[k]
  const setup = (...a: string[]) => spawnSync(join(SCRIPTS_DIR, 'keel-setup'), a, { encoding: 'utf8', env, cwd: root })
  const marker = () => (existsSync(join(home, '.keel/config/apps.json')) ? read(join(home, '.keel/config/apps.json')).claude : undefined)
  const records_ = () => read(join(home, '.claude/plugins/installed_plugins.json')).plugins as Record<string, { scope: string; auto?: boolean; projectPath?: string }[]>
  const userOn = () => read(settings).enabledPlugins as Record<string, boolean>
  const log = () => (existsSync(join(home, 'claude.log')) ? readFileSync(join(home, 'claude.log'), 'utf8') : '')
  const editList = (next: string[]) => { const r = read(registry); r.projects.p1.settings = { keelPlugins: next }; writeFileSync(registry, JSON.stringify(r)) }
  return { home, root, env, setup, marker, records: records_, userOn, log, settings, local: local_, registry, editList }
}

const OTHER = { permissions: { deny: ['Bash(security *)'] }, enabledPlugins: { 'caveman@caveman': true } }

test('claude-installs: without --yes and without a terminal nothing changes; --dry-run says what it would do', () => {
  const w = world(['keel-browser@keel'], { user: OTHER })
  const before = [readFileSync(w.settings, 'utf8'), readFileSync(join(w.home, '.claude/plugins/installed_plugins.json'), 'utf8')]
  const dry = w.setup('claude-installs', '--dry-run')
  assert.equal(dry.status, 0, dry.stderr + dry.stdout)
  assert.match(dry.stdout, /would: Claude Code: install keel-browser@keel for the user/)
  assert.match(dry.stdout, /off for the user once installed: keel-browser@keel, keel@keel/)
  const ask = w.setup('claude-installs')
  assert.equal(ask.status, 0, ask.stderr + ask.stdout)
  assert.match(ask.stdout, /keel setup claude-installs --yes/)
  const json = w.setup('claude-installs', '--json')
  assert.equal(JSON.parse(json.stdout).state, 'needs-yes', json.stdout)
  assert.deepEqual([readFileSync(w.settings, 'utf8'), readFileSync(join(w.home, '.claude/plugins/installed_plugins.json'), 'utf8')], before)
  assert.equal(w.marker(), undefined)
  assert.equal(w.log(), '')
  assert.ok(!existsSync(join(w.home, '.keel/plugins/keel/data/claude-installs-backup')))
})

test('the move: backup, one user record each, off for the user, on in the project, other keys and local records kept; twice is nothing', () => {
  const w = world(['abundle@keel', 'keel-grain@keel'], { user: OTHER })
  const r = w.setup('claude-installs', '--yes')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(w.marker().installs, 'user')
  assert.ok(w.marker().since)
  assert.equal(w.marker().switchOff, undefined)
  const backups = join(w.home, '.keel/plugins/keel/data/claude-installs-backup')
  const [time] = readdirSync(backups)
  assert.deepEqual(read(join(backups, time, 'settings.json')), OTHER)
  assert.ok(read(join(backups, time, 'installed_plugins.json')).plugins['keel@keel'])
  for (const k of ['keel@keel', 'abundle@keel', 'keel-grain@keel']) {
    const user = w.records()[k].filter((e) => e.scope === 'user')
    assert.equal(user.length, 1, k)
    assert.ok(!user[0].auto, `${k}: asked for by name`)
  }
  assert.ok(w.records()['keel@keel'].some((e) => e.scope === 'local' && e.projectPath === w.root), 'the local record stays')
  assert.deepEqual(read(w.settings), { ...OTHER, enabledPlugins: { 'caveman@caveman': true, 'keel@keel': false, 'abundle@keel': false, 'keel-grain@keel': false } })
  const local = read(w.local)
  assert.deepEqual(local.env, { KEEP: '1' })
  assert.deepEqual(local.enabledPlugins, { 'abundle@keel': true, 'keel-grain@keel': true, 'keel@keel': true })
  assert.doesNotMatch(w.log(), /--scope local/)
  const calls = w.log()
  const again = w.setup('claude-installs', '--yes')
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /nothing to do/)
  assert.equal(w.setup('sync', '--json').status, 0)
  assert.equal(w.log(), calls)
  assert.equal(readdirSync(backups).length, 1)
})

test('the move: a failed install leaves it moving, with what was switched on off again; the next sync finishes it', () => {
  const w = world(['keel-browser@keel', 'keel-grain@keel'], { user: OTHER })
  put(join(w.home, 'fail'), 'keel-grain@keel')
  const r = w.setup('claude-installs', '--yes', '--json')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.claude.installs, 'moving')
  assert.match(out.claude.problems.join(' '), /keel-grain@keel.*boom/)
  assert.equal(w.marker().installs, 'moving')
  assert.equal(w.marker().switchOff, undefined)
  // The failed install had switched it on: off again.
  assert.equal(w.userOn()['keel-grain@keel'], false)
  assert.equal(w.userOn()['keel-browser@keel'], false)
  rmSync(join(w.home, 'fail'))
  const next = w.setup('sync', '--json')
  assert.equal(next.status, 0, next.stderr + next.stdout)
  assert.equal(w.marker().installs, 'user')
})

test('the move: a stop after the backup and marker, or with some installs done, is finished by the next run', () => {
  const marked = world(['keel-browser@keel'], { user: OTHER })
  put(join(marked.home, '.keel/config/apps.json'), { other: 1, claude: { installs: 'moving', since: '2026-01-01T00:00:00.000Z' } })
  const r = marked.setup('sync', '--json')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.deepEqual(marked.marker(), { installs: 'user', since: '2026-01-01T00:00:00.000Z' })
  assert.equal(read(join(marked.home, '.keel/config/apps.json')).other, 1)
  assert.equal(marked.userOn()['keel-browser@keel'], false)
  // Every record there, the marker not yet "user".
  put(join(marked.home, '.keel/config/apps.json'), { claude: { installs: 'moving', since: 'x' } })
  const calls = marked.log()
  assert.equal(marked.setup('sync', '--json').status, 0)
  assert.equal(marked.marker().installs, 'user')
  assert.equal(marked.log(), calls, 'no install again')
})

test('a stop between an install and the write is repaired by the next --if-changed run, which touches nothing else', () => {
  const w = world(['keel-browser@keel'], { user: { ...OTHER, enabledPlugins: { 'caveman@caveman': true, 'keel-grain@keel': true } } })
  // Sync once so the lists match what is applied: --if-changed then has nothing to do but the note.
  put(join(w.home, 'kill'), 'keel-browser@keel')
  const r = w.setup('claude-installs', '--yes')
  assert.notEqual(r.status, 0)
  assert.deepEqual(w.marker().switchOff, ['keel-browser@keel', 'keel@keel'], 'noted before the install')
  assert.equal(w.userOn()['keel-browser@keel'], true, 'left on by the stop')
  const reg = read(w.registry)
  reg.projects.p1.keelPluginsApplied = ['keel-browser@keel']
  writeFileSync(w.registry, JSON.stringify(reg))
  const calls = w.log()
  const fixed = w.setup('sync', '--if-changed', '--json', '--project', w.root)
  assert.equal(fixed.status, 0, fixed.stderr)
  assert.deepEqual(JSON.parse(fixed.stdout), { state: 'ok', projects: [] })
  assert.equal(w.userOn()['keel-browser@keel'], false)
  assert.equal(w.userOn()['keel-grain@keel'], true, "the person's")
  assert.equal(w.userOn()['caveman@caveman'], true)
  assert.equal(w.marker().switchOff, undefined)
  assert.equal(w.log(), calls)
  // Also from a folder that is in no listed project.
  put(join(w.home, '.keel/config/apps.json'), { claude: { installs: 'user', switchOff: ['keel@keel'] } })
  put(w.settings, { enabledPlugins: { 'keel@keel': true } })
  mkdirSync(join(w.home, 'elsewhere'))
  assert.equal(w.setup('sync', '--if-changed', '--project', join(w.home, 'elsewhere')).status, 0)
  assert.equal(w.userOn()['keel@keel'], false)
})

test("a plugin the person switched on for the user survives the move, a sync and a later install; no note, no write", () => {
  const w = world(['keel-browser@keel'], { user: { enabledPlugins: { 'keel@keel': true } } })
  assert.equal(w.setup('claude-installs', '--yes').status, 0)
  assert.equal(w.userOn()['keel@keel'], true)
  assert.equal(w.userOn()['keel-browser@keel'], false)
  w.editList(['keel-browser@keel', 'keel-grain@keel'])
  const later = w.setup('sync', '--json')
  assert.equal(later.status, 0, later.stderr + later.stdout)
  assert.match(w.log(), /install keel-grain@keel --scope user/)
  assert.equal(w.userOn()['keel@keel'], true)
  assert.equal(w.userOn()['keel-grain@keel'], false)
  // Switched on by the person afterwards, compact JSON as they wrote it: byte for byte the same.
  const text = '{"enabledPlugins":{"keel-browser@keel":true,"keel@keel":true}}'
  writeFileSync(w.settings, text)
  assert.equal(w.setup('sync', '--if-changed').status, 0)
  assert.equal(w.setup('sync').status, 0)
  assert.equal(readFileSync(w.settings, 'utf8'), text)
  const doctor = w.setup('doctor', '--json')
  const checks = (JSON.parse(doctor.stdout) as { checks: { id: string; ok: boolean; level: string; message: string }[] }).checks
  assert.match(checks.find((c) => c.id === 'claude:user-on')?.message ?? '', /keel-browser@keel, keel@keel/)
  assert.equal(checks.find((c) => c.id === 'claude:installs')?.ok, true)
})

test('the doctor names a user record no list names, with the uninstall command; sync does not uninstall', () => {
  const w = world(['keel-browser@keel', 'keel-grain@keel'], {})
  assert.equal(w.setup('claude-installs', '--yes').status, 0)
  w.editList(['keel-browser@keel'])
  assert.equal(w.setup('sync').status, 0)
  assert.ok(w.records()['keel-grain@keel'].some((e) => e.scope === 'user'))
  const checks = (JSON.parse(w.setup('doctor', '--json').stdout) as { checks: { id: string; fix?: string }[] }).checks
  assert.equal(checks.find((c) => c.id === 'claude:unlisted:keel-grain@keel')?.fix, 'claude plugin uninstall keel-grain@keel --scope user --keep-data')
  assert.ok(!checks.some((c) => c.id === 'claude:unlisted:keel-browser@keel' || c.id === 'claude:unlisted:keel@keel'))
})

test('settings.json that is not JSON: refused, nothing changed, and a note is kept until it can be finished', () => {
  const w = world(['keel-browser@keel'], { user: '{ not json' })
  const r = w.setup('claude-installs', '--yes')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout + r.stderr, /not a JSON object.*Nothing was changed/)
  assert.equal(w.marker(), undefined)
  assert.equal(w.log(), '')
  assert.equal(readFileSync(w.settings, 'utf8'), '{ not json')
  put(join(w.home, '.keel/config/apps.json'), { claude: { installs: 'user', switchOff: ['keel@keel'] } })
  const s = w.setup('sync', '--json')
  assert.deepEqual(w.marker().switchOff, ['keel@keel'])
  assert.equal(readFileSync(w.settings, 'utf8'), '{ not json')
  assert.doesNotMatch(w.log(), /install/)
  assert.match(s.stderr, /was not put back/)
})

test('a Mac where Keel does not run from its own copy: refused, and sync installs per project', () => {
  const w = world(['keel-browser@keel'], { copy: false, records: null })
  const r = w.setup('claude-installs', '--yes')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout + r.stderr, /own copy/)
  assert.equal(w.marker(), undefined)
  const s = w.setup('sync')
  assert.equal(s.status, 0, s.stderr + s.stdout)
  assert.match(w.log(), /install keel-browser@keel --scope local/)
  assert.equal(w.marker(), undefined)
})

test('where Claude Code has no record of a tracked plugin, sync says yes itself', () => {
  const w = world(['keel-browser@keel'], { records: { 'caveman@caveman': [{ scope: 'user', installPath: '/x' }] } })
  const r = w.setup('sync')
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(w.marker().installs, 'user')
  assert.doesNotMatch(w.log(), /--scope local/)
  assert.equal(w.userOn()['keel@keel'], false)
  assert.equal(read(w.local).enabledPlugins['keel-browser@keel'], true)
})

test('with a record of a tracked plugin, sync starts no move', () => {
  const w = world(['keel-browser@keel'])
  assert.equal(w.setup('sync').status, 0)
  assert.equal(w.marker(), undefined)
  assert.match(w.log(), /--scope local/)
  assert.ok(!existsSync(w.settings))
})

// ── the readers that change once a Mac has moved ──

const user = (installPath: string) => [{ scope: 'user', installPath, version: '1.0.0' }]
const moved = () => {
  const w = world(['keel-browser@keel'], { user: { enabledPlugins: { 'keel@keel': false, 'keel-browser@keel': false } } })
  const ip = join(w.home, '.claude/plugins/installed_plugins.json')
  put(ip, { version: 2, plugins: { 'keel@keel': user(join(w.home, 'market/plugins/keel')), 'keel-browser@keel': user(join(w.home, 'market/plugins/keel-browser')) } })
  return w
}

test('claude-keel-master switches a plugin on in the project\'s local file, never for the user', () => {
  const w = moved()
  const run = () => spawnSync(join(SCRIPTS_DIR, 'claude-keel-master'), ['--project', 'p1', '--dry-run', '--no-viewer'], { encoding: 'utf8', env: { ...w.env, KEEL_MASTER_DIR: join(w.home, 'data/master/p1') }, cwd: w.root })
  const r = run()
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /would switch on keel@keel \(local scope\)/)
  assert.doesNotMatch(r.stdout, /keel-board@keel|keel-browser@keel/, 'a master needs keel only: no install of keel-board is asked for')
  // Without keel's own record it refuses.
  put(join(w.home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: {} })
  const no = run()
  assert.equal(no.status, 1, no.stderr + no.stdout)
  assert.match(no.stderr, /keel not installed[\s\S]*missing: keel@keel/)
})

test('keel-claude in a worktree without its own switches reads the main checkout\'s', () => {
  const w = moved()
  spawnSync('git', ['-C', w.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'])
  const wt = join(w.home, 'proj-wt')
  assert.equal(spawnSync('git', ['-C', w.root, 'worktree', 'add', '-q', '-b', 'side', wt]).status, 0)
  put(w.local, { enabledPlugins: { 'keel@keel': true } })
  const r = spawnSync(join(SCRIPTS_DIR, 'keel-claude'), ['hello'], { encoding: 'utf8', env: { ...w.env, PATH: `${join(w.home, 'bin')}:${process.env.PATH ?? ''}` }, cwd: wt })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const call = w.log().split('\n').find((l) => l.includes('hello')) ?? ''
  assert.ok(call, w.log())
  assert.doesNotMatch(call, /--plugin-dir/, 'installed and switched on: plain claude, not the old clone launch')
})

test('apply --dev on a moved Mac: installed for the user, switched off there, on in the checkout', () => {
  const w = world(null, { user: OTHER, records: {} })
  put(join(w.home, '.keel/config/apps.json'), { claude: { installs: 'user' } })
  const r = spawnSync(process.execPath, ['--import', join(SCRIPTS_DIR, 'node_modules/tsx/dist/loader.mjs'), join(SCRIPTS_DIR, 'plugin-sync.ts'), '--dev-install', w.root, 'keel@keel', 'keel-browser@keel'], { encoding: 'utf8', env: w.env, cwd: w.root })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(w.log(), /install keel@keel --scope user[\s\S]*install keel-browser@keel --scope user/)
  assert.deepEqual(w.userOn(), { 'caveman@caveman': true, 'keel@keel': false, 'keel-browser@keel': false })
  assert.deepEqual(read(w.local).enabledPlugins, { 'keel@keel': true, 'keel-browser@keel': true })
})

test('the doctor warns about a listed project with no plugin list', () => {
  const w = world(null)
  const checks = (JSON.parse(w.setup('doctor', '--json').stdout) as { checks: { id: string; level: string; ok: boolean; fix?: string }[] }).checks
  const c = checks.find((x) => x.id === 'plugins:list:p1')
  assert.equal(c?.level, 'warn')
  assert.match(c?.fix ?? '', /keel project plugins seed/)
  assert.match(checks.find((x) => x.id === 'claude:installs')?.message ?? '', /per checkout/)
})
