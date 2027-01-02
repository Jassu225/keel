// Run: npm test (node:test). Can a session of this agent run in auto-mode here (lib/auto-ready.mjs): the verdict from
// facts, then the command with a made-up project, settings and keel-board.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide } from './auto-ready.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const device = (over: object = {}) => ({ label: 'B', self: false, masterProjects: ['p1'], projectPlugins: { p1: ['keel', 'keel-messaging'] }, ...over })
const facts = (over: object = {}) => ({ app: 'codex', project: 'p1', messagingHere: true, devices: { devices: [device()] }, ...over })

test('Claude Code is ready whatever else is true', () => {
  assert.deepEqual(decide({ app: 'claude', project: null, messagingHere: false, devices: null }), { ok: true, warnings: [] })
})

test('Claude Code needs keel-messaging too when the running master is in Codex', () => {
  const inCodex = (over: object = {}) => ({ devices: [device({ masters: { p1: { session: { app: 'codex' } } }, ...over })] })
  const claude = (over: object = {}) => decide(facts({ app: 'claude', devices: inCodex(), ...over })) as { ok: boolean; reason?: string }
  assert.deepEqual(claude(), { ok: true, warnings: [] })
  const r = claude({ messagingHere: false })
  assert.equal(r.ok, false)
  assert.match(r.reason!, /Claude Code reaches it through keel-messaging.*master runs in Codex/s)
  assert.doesNotMatch(r.reason!, /--app claude/, 'that is what was asked for')
  assert.equal(claude({ devices: inCodex({ projectPlugins: { p1: ['keel'] } }) }).ok, false)
  assert.equal(claude({ messagingHere: false, devices: { devices: [device({ masters: { p1: { session: { app: 'claude' } } } })] } }).ok, true)
})

test('Codex needs keel-messaging here and on the master\'s Mac, in the project', () => {
  assert.deepEqual(decide(facts()), { ok: true, warnings: [] })
  const no = (over: object, re: RegExp) => {
    const r = decide(facts(over)) as { ok: false; reason: string }
    assert.equal(r.ok, false)
    assert.match(r.reason, /^Auto-mode in Codex needs a route to the project's master/)
    assert.match(r.reason, re)
    assert.match(r.reason, /--app claude/, 'the other way out is said')
  }
  no({ project: null }, /isn't in a project/)
  no({ messagingHere: false }, /keel-messaging, which isn't switched on in this project/)
  no({ devices: null }, /device list isn't readable/)
  no({ devices: { devices: [device({ masterProjects: ['other'] })] } }, /no master Mac/)
  no({ devices: { devices: [device({ projectPlugins: { p1: ['keel'] } })] } }, /isn't switched on in this project on B/)
  no({ devices: { devices: [device({ projectPlugins: undefined })] } }, /has not published which plugins/)
  no({ devices: { devices: [device({ projectPlugins: { other: ['keel-messaging'] } })] } }, /isn't switched on in this project on B|has not published/)
})

test('without Claude Code on this Mac, it is not offered as the other way out', () => {
  const r = decide(facts({ messagingHere: false, claudeHere: false })) as { reason: string }
  assert.match(r.reason, /then try again\.$/)
})

test('the master on this Mac: its own settings were checked, nothing is published about them', () => {
  assert.equal(decide(facts({ devices: { devices: [device({ self: true, projectPlugins: undefined })] } })).ok, true)
})

test('without the Inbox tool in Codex it is ready, with a warning', () => {
  const r = decide(facts({ inboxMcp: false })) as { ok: true; warnings: string[] }
  assert.equal(r.ok, true)
  assert.match(r.warnings[0], /no Plannotator Inbox tool/)
  assert.deepEqual((decide(facts({ inboxMcp: true })) as { warnings: string[] }).warnings, [])
})

// ── the command ──
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-auto-ready-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), repo = join(T, 'repo'), board = join(T, 'board')
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
mkdirSync(repo, { recursive: true })
const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, KEEL_ROOT_KEEL_BOARD: board, CODEX_HOME: join(home, '.codex') }
for (const a of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']]) execFileSync('git', a, { cwd: repo, env })
const list = (...keelPluginsApplied: string[]) => put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, projects: { 'trial-abc': { id: 'trial-abc', name: 'trial', roots: [repo], remotes: [], keelPluginsApplied } } }))
list()
const devices = (d: object) => put(join(board, 'bin/keel-board'), `#!/bin/bash\n[ "$1 $2 $3" = "devices --json --cache" ] || exit 2\ncat <<'JSON'\n${JSON.stringify({ source: 'cache', devices: [d] })}\nJSON\n`, 0o755)
const ready = (...a: string[]) => spawnSync(join(SCRIPTS, 'keel'), ['auto-ready', repo, ...a], { env, encoding: 'utf8' })

test('keel auto-ready: Claude Code yes; Codex only with keel-messaging on both sides', () => {
  assert.equal(ready().status, 0, 'a folder with no ticket is Claude Code')
  assert.equal(ready('--app', 'claude').status, 0)
  assert.equal(ready('--app', 'nope').status, 2)
  const refused = ready('--app', 'codex')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /keel-messaging, which isn't switched on in this project/)

  list('keel-messaging@keel')
  devices({ label: 'B', self: false, masterProjects: ['trial-abc'], projectPlugins: { 'trial-abc': ['keel'] } })
  assert.match(ready('--app', 'codex').stderr, /isn't switched on in this project on B/)

  devices({ label: 'B', self: false, masterProjects: ['trial-abc'], projectPlugins: { 'trial-abc': ['keel', 'keel-messaging'] } })
  const ok = ready('--app', 'codex')
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stderr, /no Plannotator Inbox tool/, 'no config.toml here: said, not refused')

  put(join(home, '.codex/config.toml'), '[mcp_servers.plannotator-inbox]\ncommand = "plannotator"\n')
  assert.equal(ready('--app', 'codex').stderr, '')
})

test('keel auto-ready: the ticket of the folder says the agent', () => {
  put(join(repo, 'workflow/me/units/t-1/state.yaml'), `version: 2\nworktree_dir: "${repo}"\napp: codex\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nphases: []\n`)
  devices({ label: 'B', self: false, masterProjects: ['trial-abc'], projectPlugins: { 'trial-abc': ['keel'] } })
  assert.equal(ready().status, 1)
})

test('an app auto-mode does not work in is refused whatever else holds', () => {
  const ready = { project: 'p', messagingHere: true, devices: { devices: [{ self: true, masterProjects: ['p'], projectPlugins: { p: ['keel-messaging'] } }] } }
  assert.equal(decide({ app: 'codex', ...ready }).ok, true)
  for (const app of ['grok', 'gemini']) {
    const r = decide({ app, ...ready })
    assert.equal(r.ok, false)
    assert.match(r.ok ? '' : r.reason, /Auto-mode doesn't work in/)
  }
})
