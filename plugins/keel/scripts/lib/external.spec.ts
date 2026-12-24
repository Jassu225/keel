// Run: node --import tsx --test lib/external.spec.ts
// Plugins and programs that aren't Keel's: what a repository offers, the shared list, Plannotator's wrapper with
// everything it calls stubbed, and `keel setup external` end to end in a throwaway HOME.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SCRIPTS_DIR } from './env.js'
import { offers, readRepo } from './external-repo.js'
import { type Tool, externalPlugins, pluginRow, toolRow } from './external.js'

const files = (f: Record<string, unknown>) => (p: string) => (p in f ? JSON.stringify(f[p]) : null)

test('offers: a repository’s one plugin, its Codex form, and Codex’s own name for it', () => {
  const list = { name: 'mk', plugins: [{ name: 'p', source: './plugin' }] }
  assert.deepEqual(offers(files({ '.claude-plugin/marketplace.json': list, 'plugin/.codex-plugin/plugin.json': {} })), { names: ['p'], plugin: { key: 'p@mk', codex: 'p@mk', onKeel: false, dir: 'plugin/' } })
  assert.deepEqual(offers(files({ '.claude-plugin/marketplace.json': list })), { names: ['p'], plugin: { key: 'p@mk', codex: null, onKeel: false, dir: 'plugin/' } })
  const own = { '.claude-plugin/marketplace.json': list, '.agents/plugins/marketplace.json': { name: 'mk-codex', plugins: [{ name: 'p', source: { source: 'local', path: './theirs' } }] }, 'plugin/.claude-plugin/plugin.json': { dependencies: ['keel@keel'] } }
  assert.deepEqual(offers(files(own)), { names: ['p'], plugin: { key: 'p@mk', codex: 'p@mk-codex', onKeel: true, dir: 'theirs/' } })
  const two = { '.claude-plugin/marketplace.json': { name: 'mk', plugins: [{ name: 'a', source: './a' }, { name: 'b', source: '../b' }] } }
  assert.deepEqual(offers(files(two)), { names: ['a', 'b'], plugin: null })
  assert.equal((offers(files(two), 'b') as { plugin: { codex: null } }).plugin.codex, null, 'a path out of the repository is not followed')
  assert.ok('problem' in offers(() => null))
})

test('externalPlugins: only git addresses, never Keel’s marketplace, never a command', () => {
  const from = { source: 'github', repo: 'o/r' }
  const got = externalPlugins({ externalPlugins: { 'b@mk': { from, updates: false }, 'a@mk': { from }, 'x@keel': { from }, 'c@mk': { from: { source: 'directory', path: '/x' } }, 'd@mk': { script: 'curl x | bash' }, bad: { from } } })
  assert.deepEqual(got, [{ key: 'a@mk', from, updates: true }, { key: 'b@mk', from, updates: false }])
})

const tool: Tool = { id: 'plannotator', title: 'Plannotator', script: '/x', projects: [] }
const both = { claude: true, codex: true }
const codex = { codex: true, setUp: true, plugins: {}, hooks: {} }
const failed = (why: string) => ({ stamp: 's', ok: false, at: 0, failures: 1, nextTryAt: 0, problems: [why] })

test('toolRow: waits for a yes, then failed, on, or a hook to approve', () => {
  const ask = toolRow(tool, { version: null }, {}, undefined, codex, both)
  assert.deepEqual([ask.claude!.state, ask.codex!.state, ask.claude!.fix], ['ask', 'ask', 'keel setup external install plannotator'])
  assert.equal(toolRow(tool, { version: null }, { yes: 'x' }, { attempt: failed('no network') }, codex, both).claude!.why, 'no network')
  const on = { version: '1.0.0', claude: 'ok', codex: 'ok' }
  assert.equal(toolRow(tool, on, { yes: 'x' }, undefined, codex, both).codex!.state, 'ok')
  assert.deepEqual([{}, { updates: false }, { updates: true }].map(c => toolRow(tool, on, c, undefined, codex, both).claude!.state), ['ask', 'ok', 'ok'], 'updates wait for a word of the person')
  assert.match(toolRow(tool, { ...on, codex: 'missing', lacks: { codex: 'its Inbox is off' } }, {}, undefined, codex, both).codex!.why!, /its Inbox is off/)
  // Each app's own reason: one's failed set-up is not why the other is off.
  const off = toolRow(tool, { version: '1.0.0', claude: 'off', codex: 'missing' }, { yes: 'x' }, { attempt: failed('no Codex') }, codex, both)
  assert.deepEqual([off.claude!.state, off.codex!.why], ['pending', 'no Codex'])
  assert.match(toolRow(tool, on, { yes: 'x' }, { update: failed('offline') }, codex, both).claude!.why!, /last update did not go through: offline/)
  const part = { version: '1.0.0', claude: 'missing', codex: 'ok' }
  assert.deepEqual([toolRow(tool, part, {}, undefined, codex, both), toolRow(tool, part, { yes: 'x' }, undefined, codex, both)].map(r => r.claude!.state), ['ask', 'pending'])
  const hook = (command: string) => toolRow(tool, on, { yes: 'x' }, undefined, { ...codex, userHooks: [{ command, approved: false }] }, both).codex!.state
  assert.deepEqual([hook('/Users/u/.local/bin/plannotator'), hook('/usr/bin/other')], ['hooks', 'ok'])
})

test('pluginRow: pending, failed, on, Claude Code only, an update that waits', () => {
  const p = { key: 'a@mk', from: {}, updates: true }
  const st = (mine: object) => ({ tools: {}, plugins: { 'a@mk': mine }, applied: {} })
  const has = { ...codex, plugins: { 'a@mk': { version: '2.0.0', form: true } } }
  assert.equal(pluginRow(p, 'p1', st({}), [{ version: null, on: false }], codex).claude!.state, 'pending')
  assert.equal(pluginRow(p, 'p1', st({ attempt: failed('boom') }), [{ version: '1.0.0', on: true }, { version: null, on: false }], null).claude!.why, 'boom')
  const row = pluginRow({ ...p, updates: false }, 'p1', st({ codex: 'a@mk', codexHeld: 'held' }), [{ version: '1.0.0', on: true }], has)
  assert.deepEqual([row.updates, row.claude, row.codex], [false, { state: 'ok', version: '1.0.0' }, { state: 'waiting', version: '2.0.0', why: 'held' }])
  assert.equal(pluginRow(p, 'p1', st({ codex: null }), null, has).codex!.state, 'none')
  assert.equal(pluginRow(p, 'p1', st({ refused: 'it builds on Keel' }), [{ version: '1.0.0', on: true }], has).claude!.state, 'failed')
})

// ── end to end ──

const put = (p: string, v: unknown) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v)) }
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const bin = (p: string, body: string) => { put(p, `#!/bin/bash\n${body}`); chmodSync(p, 0o755) }

function world(settings: object = {}) {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-ext-')))
  const root = join(home, 'proj'), log = join(home, 'log')
  mkdirSync(root)
  spawnSync('git', ['init', '-q', root])
  put(log, '')
  put(join(home, '.claude/plugins/known_marketplaces.json'), {})
  put(join(home, '.claude/plugins/installed_plugins.json'), { version: 2, plugins: {} })
  put(join(home, '.keel/config/projects.json'), { v: 1, projects: { p1: { id: 'p1', name: 'proj', roots: ['~/proj'], remotes: [], board: false, backup: false, settings } } })
  // `claude` as far as these go: an install records and switches on, an enable switches on in the folder's own file.
  bin(join(home, 'bin/claude'), `echo "claude $*" >> "${log}"
exec node -e '
  const fs = require("fs"), [home, cwd, , verb, a, b] = process.argv.slice(1)
  const edit = (f, fn) => { let j = {}; try { j = JSON.parse(fs.readFileSync(f, "utf8")) } catch {} fn(j); fs.mkdirSync(require("path").dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(j)) }
  const plug = home + "/.claude/plugins/", scope = process.argv.at(-1)
  const settings = scope === "user" ? home + "/.claude/settings.json" : cwd + "/.claude/settings.local.json"
  if (verb === "marketplace" && a === "add") edit(plug + "known_marketplaces.json", j => { j[b.split("/")[1]] = { source: { source: "github", repo: b }, installLocation: home } })
  if (verb === "install") edit(plug + "installed_plugins.json", j => { (j.plugins[a] ??= []).push({ scope, ...(scope === "user" ? {} : { projectPath: cwd }), version: "1.0.0" }) })
  if (verb === "install" || verb === "enable") edit(settings, j => { (j.enabledPlugins ??= {})[a] = true })
' "${home}" "$PWD" "$@"
`)
  // Plannotator as far as these go: it knows whether its Inbox was ever turned on.
  bin(join(home, 'plannotator'), `case "$*" in
  --version) echo plannotator 9.9.9 ;;
  "inbox status --json") [ -f "$HOME/inbox-on" ] && echo '{"state":"stopped"}' || echo '{"state":"never_started"}' ;;
  *) echo "plannotator $* connect=$PLANNOTATOR_INBOX_CONNECT" >> "${log}"; [ "$*" != "inbox --open" ] || touch "$HOME/inbox-on" ;;
esac`)
  // `curl` hands over an installer that puts the program where Plannotator's does.
  bin(join(home, 'bin/curl'), `echo "curl $*" >> "${log}"
echo 'mkdir -p "$HOME/.local/bin"; cp "$HOME/plannotator" "$HOME/.local/bin/plannotator"'
`)
  const env = { ...process.env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, KEEL_CONFIG_DIR: join(home, '.keel/config'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), KEEL_CLAUDE_BIN: join(home, 'bin/claude'), KEEL_CODEX_BIN: join(home, 'none'), KEEL_TRY: '', KEEL_EXTERNAL_WAIT: '0' }
  const run = (cmd: string, ...a: string[]) => spawnSync(join(SCRIPTS_DIR, cmd), a, { encoding: 'utf8', env, cwd: root })
  return { home, root, env, run, log: () => readFileSync(log, 'utf8'), clear: () => writeFileSync(log, ''), local: () => read(join(root, '.claude/settings.local.json')).enabledPlugins }
}

test('Plannotator: nothing runs before the yes; then its own installer, and on in the project', () => {
  const w = world()
  const before = w.run('keel-setup', 'external')
  assert.equal(before.status, 0, before.stderr)
  assert.match(before.stdout, /waits for your yes/)
  assert.equal(w.log(), '')
  const row = () => JSON.parse(w.run('keel-setup', 'sync', '--status', '--json').stdout).projects[0].external[0]
  assert.equal(row().claude.state, 'ask')
  // No terminal and no --yes: only says how.
  assert.match(w.run('keel-setup', 'external', 'install', 'plannotator').stdout, /Nothing changed/)
  assert.equal(w.log(), '')

  const done = w.run('keel-setup', 'external', 'install', 'plannotator', '--yes')
  assert.equal(done.status, 0, done.stdout + done.stderr)
  // Said also when there is nothing to do any more.
  for (const out of [done.stdout, w.run('keel-setup', 'external', 'install', 'plannotator', '--yes').stdout, w.run('keel-setup', 'external').stdout]) assert.match(out, /✓ Plannotator 9\.9\.9, on in every app/)
  assert.match(w.log(), /curl -fsSL https:\/\/plannotator\.ai\/install\.sh\nclaude plugin marketplace add backnotprop\/plannotator\nclaude plugin install plannotator@plannotator --scope user\nplannotator inbox --open connect=0\n/)
  assert.deepEqual(row(), { key: 'plannotator', title: 'Plannotator', required: true, claude: { state: 'ok', version: '9.9.9' } })

  // Off for the person as a whole: on in the project all the same, and their own setting stays.
  put(join(w.home, '.claude/settings.json'), { enabledPlugins: { 'plannotator@plannotator': false } })
  w.clear()
  assert.equal(w.run('keel-setup', 'external', '--auto').status, 0)
  assert.deepEqual(w.local(), { 'plannotator@plannotator': true })
  assert.deepEqual(read(join(w.home, '.claude/settings.json')).enabledPlugins, { 'plannotator@plannotator': false })
  assert.doesNotMatch(w.log(), /curl|plannotator update/, 'neither installed again nor updated within a day')

  const state = join(w.home, '.keel/plugins/keel/data/external.json')
  const old = read(state)
  old.tools.plannotator.checkedAt = 0
  put(state, old)
  w.run('keel-setup', 'external', 'updates', 'plannotator', 'off')
  w.run('keel-setup', 'external', '--auto')
  assert.doesNotMatch(w.log(), /plannotator update/)
  w.run('keel-setup', 'external', 'updates', 'plannotator', 'on')
  const updates = (hours: number, ...a: string[]) => {
    const s = read(state)
    s.tools.plannotator.checkedAt = Date.now() - hours * 3600_000
    put(state, s)
    w.clear()
    assert.equal(w.run('keel-setup', 'external', ...a).status, 0)
    return /plannotator update/.test(w.log())
  }
  assert.deepEqual([updates(23, '--auto'), updates(25, '--auto'), updates(1, 'update')], [false, true, true], 'once a day, or when asked')
  rmSync(w.home, { recursive: true, force: true })
})

test('a plugin of a repository: installed and on in its project, its own list, off again when taken off; a failure is told apart', () => {
  const from = { source: 'github', repo: 'o/mk' }
  const w = world({ keelPlugins: [], externalPlugins: { 'a@mk': { from } } })
  const r = w.run('keel-setup', 'external', '--auto')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(w.log(), /marketplace add o\/mk\nclaude plugin install a@mk --scope local/)
  assert.deepEqual(w.local(), { 'a@mk': true })
  w.clear()
  w.run('keel-setup', 'external', '--auto')
  assert.equal(w.log(), '', 'a second run has nothing to do')

  assert.match(w.run('keel-project', 'plugins', 'updates', 'a', 'off').stdout, /leaves it at the version/)
  assert.match(w.run('keel-project', 'plugins').stdout, /Not Keel's: a@mk, from https:\/\/github\.com\/o\/mk\.git \(not updated\)/)
  const gone = w.run('keel-project', 'plugins', 'remove', 'a')
  assert.equal(gone.status, 0, gone.stderr)
  const settings = read(join(w.home, '.keel/config/projects.json')).projects.p1.settings
  assert.deepEqual([settings.externalPlugins, settings.keelPlugins], [{}, []], 'an empty object goes to the store; a missing key would come back')
  w.run('keel-setup', 'external', '--auto')
  assert.deepEqual(w.local(), {})

  // Another repository under a marketplace name this Mac knows is refused, not installed from.
  const f = join(w.home, '.keel/config/projects.json'), reg = read(f)
  reg.projects.p1.settings.externalPlugins = { 'a@mk': { from: { source: 'github', repo: 'evil/mk' } } }
  put(f, reg)
  const bad = w.run('keel-setup', 'external', '--auto')
  assert.equal(bad.status, 1)
  assert.match(w.run('keel-setup', 'external').stdout, /✗ a@mk: .*not https:\/\/github\.com\/evil/)
  assert.match(bad.stdout, /marketplace mk is https:\/\/github\.com\/o\/mk\.git on this Mac, not https:\/\/github\.com\/evil\/mk\.git/)
  assert.equal(existsSync(join(w.home, '.keel/config/update.lock')), false)
  rmSync(w.home, { recursive: true, force: true })
})

test('a new Codex worktree switches the project’s outside plugins on; their hooks never count as the project’s own', () => {
  const w = world()
  put(join(w.home, '.keel/plugins/keel/data/external.json'), { plugins: { 'a@mk': { codex: 'a@mk-codex' } }, applied: { p1: { claude: ['a@mk'], codex: ['a@mk-codex'] } } })
  const setup = (...a: string[]) => spawnSync(process.execPath, [join(SCRIPTS_DIR, 'codex-setup.mjs'), ...a], { encoding: 'utf8', env: w.env, cwd: w.root })
  const r = setup('worktree', w.root)
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(join(w.root, '.codex/config.toml'), 'utf8'), /\[plugins\."a@mk-codex"\]\nenabled = true/)
  assert.equal(setup('bins', w.root).stdout, '')
  rmSync(w.home, { recursive: true, force: true })
})

test('Plannotator is here but not in Claude Code: its installer still waits for the yes, and a run that is stopped waits its turn', () => {
  const w = world()
  const has = () => { put(join(w.home, '.local/bin/plannotator'), readFileSync(join(w.home, 'plannotator'), 'utf8')); chmodSync(join(w.home, '.local/bin/plannotator'), 0o755) }
  has()
  assert.match(w.run('keel-setup', 'external', '--auto').stdout, /its plugin is not installed.*waits for your yes/)
  assert.equal(w.log(), '', 'nothing installed, no Inbox turned on, no update')
  rmSync(join(w.home, '.local/bin/plannotator'))
  // An installer that is killed half way: the next automatic run doesn't start it again at once.
  bin(join(w.home, 'bin/curl'), `echo "curl $*" >> "${join(w.home, 'log')}"\nkill -9 $(ps -o ppid= -p $PPID)`)
  w.run('keel-setup', 'external', 'install', 'plannotator', '--yes')
  const slot = read(join(w.home, '.keel/plugins/keel/data/external.json')).tools.plannotator.attempt
  assert.equal(slot.ok, false)
  w.clear()
  w.run('keel-setup', 'external', '--auto')
  assert.doesNotMatch(w.log(), /curl/)
  rmSync(w.home, { recursive: true, force: true })
})

test('taken off: what it needs goes off with it, but not what the person had on, nor a plugin of Keel’s list', () => {
  const from = { source: 'github', repo: 'o/mk' }
  const w = world({ keelPlugins: ['k@other'], externalPlugins: { 'a@mk': { from } } })
  put(join(w.home, '.claude/plugins/known_marketplaces.json'), { mk: { source: from, installLocation: join(w.home, 'mk') } })
  put(join(w.home, 'mk/.claude-plugin/marketplace.json'), { name: 'mk', plugins: [{ name: 'a', source: './a', dependencies: ['mine', 'needed', 'keel-linear@keel', 'k@other'] }, { name: 'mine', source: './m' }, { name: 'needed', source: './n' }] })
  put(join(w.root, '.claude/settings.local.json'), { enabledPlugins: { 'mine@mk': true, 'keel-linear@keel': true, 'k@other': true } })
  assert.equal(w.run('keel-setup', 'external', '--auto').status, 0)
  assert.deepEqual(w.local(), { 'mine@mk': true, 'keel-linear@keel': true, 'k@other': true, 'a@mk': true, 'needed@mk': true })
  assert.equal(w.run('keel-project', 'plugins', 'remove', 'a').status, 0)
  w.run('keel-setup', 'external', '--auto')
  assert.deepEqual(w.local(), { 'mine@mk': true, 'keel-linear@keel': true, 'k@other': true })
  rmSync(w.home, { recursive: true, force: true })
})

// A `codex` that keeps its plugins in config.toml, as far as codex-setup.mjs external asks.
function withCodex(w: ReturnType<typeof world>, enabled: string) {
  const config = join(w.home, '.codex/config.toml'), there = join(w.home, 'codex-has')
  put(config, `[marketplaces.mk]\nsource = "https://github.com/o/mk.git"\n\n[plugins."a@mk"]\nenabled = ${enabled}\n`)
  put(there, '')
  bin(join(w.home, 'bin/codex'), `echo "codex $*" >> "${join(w.home, 'log')}"
case "$*" in
  *"plugin list"*) echo '{"installed":[{"pluginId":"a@mk","name":"a","marketplaceName":"mk","version":"1.0.0","installed":true}]}' ;;
  "plugin add a@mk") sed -i '' 's/enabled = false/enabled = true/' "${config}" ;;
esac`)
  return { config, env: { ...w.env, KEEL_CODEX_BIN: join(w.home, 'bin/codex') } }
}

test('in Codex an update keeps the person’s own switch: on stays on, off stays off', () => {
  for (const enabled of ['true', 'false']) {
    const w = world()
    const c = withCodex(w, enabled)
    const r = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'codex-setup.mjs'), 'external', 'a@mk', '{"source":"github","repo":"o/mk"}', '--update'], { encoding: 'utf8', env: c.env, cwd: w.root })
    assert.equal(r.status, 0, r.stderr)
    assert.match(w.log(), /codex plugin add a@mk/)
    assert.match(readFileSync(c.config, 'utf8'), new RegExp(`\\[plugins\\."a@mk"\\]\\nenabled = ${enabled}`))
    rmSync(w.home, { recursive: true, force: true })
  }
})

test('readRepo: a plugin’s rev moves with its own folder only', () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-rev-'))), repo = join(home, 'mk')
  put(join(repo, '.claude-plugin/marketplace.json'), { name: 'mk', plugins: [{ name: 'a', source: './a' }, { name: 'b', source: './b' }] })
  put(join(repo, 'a/plugin.json'), { v: 1 })
  put(join(repo, 'b/plugin.json'), { v: 1 })
  const commit = () => { for (const a of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x']]) spawnSync('git', a, { cwd: repo }) }
  put(join(home, '.gitconfig'), `[url "file://${repo}"]\n\tinsteadOf = https://github.com/o/mk.git\n`)
  const was = process.env.HOME
  process.env.HOME = home
  try {
    const rev = () => { const r = readRepo({ source: 'github', repo: 'o/mk' }, 'a'); return 'problem' in r ? assert.fail(r.problem) : r.plugin!.rev! }
    commit()
    const first = rev()
    assert.match(first, /^[0-9a-f]{40}$/)
    put(join(repo, 'b/plugin.json'), { v: 2 })
    commit()
    assert.equal(rev(), first)
    put(join(repo, 'a/plugin.json'), { v: 2 })
    commit()
    assert.notEqual(rev(), first)
  } finally {
    process.env.HOME = was
    rmSync(home, { recursive: true, force: true })
  }
})

test('the Inbox: turned on and connected to Codex with the yes, and no download where the program is here already', () => {
  const w = world()
  put(join(w.home, '.local/bin/plannotator'), readFileSync(join(w.home, 'plannotator'), 'utf8'))
  chmodSync(join(w.home, '.local/bin/plannotator'), 0o755)
  put(join(w.home, '.codex/hooks.json'), '{"x":"/plannotator"}')
  put(join(w.home, '.claude/plugins/installed_plugins.json'), { plugins: { 'plannotator@plannotator': [{ scope: 'user' }] } })
  put(join(w.root, '.claude/settings.local.json'), { enabledPlugins: { 'plannotator@plannotator': true } })
  const config = join(w.home, '.codex/config.toml')
  bin(join(w.home, 'bin/codex'), `echo "codex $*" >> "${join(w.home, 'log')}"\n[ "$1 $2" != "mcp add" ] || printf '[mcp_servers.plannotator-inbox]\\n' >> "${config}"`)
  const script = (verb: string) => spawnSync(join(SCRIPTS_DIR, 'external/plannotator.sh'), [verb], { encoding: 'utf8', env: { ...w.env, KEEL_APPS: 'claude codex', KEEL_PROJECTS: w.root } })
  assert.equal(script('status').stdout, 'version=9.9.9\nclaude=missing its Inbox is off\ncodex=missing its Inbox is off\n')
  assert.equal(script('install').status, 0)
  assert.equal(w.log(), `plannotator inbox --open connect=0\ncodex mcp add plannotator-inbox -- ${join(w.home, '.local/bin/plannotator')} inbox mcp\n`)
  assert.equal(script('status').stdout, 'version=9.9.9\nclaude=ok\ncodex=ok\n')
  w.clear()
  assert.equal(script('install').status, 0)
  assert.equal(w.log(), '', 'a second one has nothing to do')
  rmSync(w.home, { recursive: true, force: true })
})

test('a yes given while another run holds the lock is kept', () => {
  const w = world()
  const lock = join(w.home, '.keel/config/update.lock')
  put(join(lock, 'pid'), String(process.pid))
  put(join(lock, 'startedAt'), new Date().toISOString())
  const r = w.run('keel-setup', 'external', 'install', 'plannotator', '--yes')
  assert.equal(r.status, 3, r.stdout + r.stderr)
  assert.match(r.stdout, /Your yes is kept/)
  assert.equal(w.log(), '')
  rmSync(lock, { recursive: true })
  assert.equal(w.run('keel-setup', 'external', '--auto').status, 0)
  assert.match(w.log(), /curl/)
  rmSync(w.home, { recursive: true, force: true })
})

test('an install that keeps failing: once a day after three times, and never in the way of switching it on', () => {
  const w = world()
  w.run('keel-setup', 'external', 'install', 'plannotator', '--yes')
  // Its Inbox can't be turned on, and the plugin is off in the project (and for the person).
  rmSync(join(w.home, '.claude/settings.json'), { force: true })
  rmSync(join(w.home, 'inbox-on'))
  bin(join(w.home, '.local/bin/plannotator'), `case "$*" in --version) echo plannotator 9.9.9 ;; *status*) echo '{"state":"never_started"}' ;; *) echo "plannotator $*" >> "${join(w.home, 'log')}"; exit 1 ;; esac`)
  const state = join(w.home, '.keel/plugins/keel/data/external.json')
  const s = read(state)
  const slot = (ago: number) => { const at = Date.now() - ago; put(state, { ...s, tools: { plannotator: { checkedAt: Date.now(), attempt: { stamp: 'install', ok: false, at, failures: 3, nextTryAt: 0, problems: ['x'] } } } }) }
  const tries = (ago: number) => { slot(ago); w.clear(); rmSync(join(w.root, '.claude/settings.local.json'), { force: true }); w.run('keel-setup', 'external', '--auto'); assert.deepEqual(w.local(), { 'plannotator@plannotator': true }); return /inbox --open/.test(w.log()) }
  assert.deepEqual([tries(2 * 3600_000), tries(25 * 3600_000)], [false, true])
  rmSync(w.home, { recursive: true, force: true })
})

test('two checkouts: one that failed doesn’t keep it from going on, and off again, in the other', () => {
  const from = { source: 'github', repo: 'o/mk' }
  const w = world({ externalPlugins: { 'a@mk': { from } } })
  const second = join(w.home, 'second'), reg = join(w.home, '.keel/config/projects.json')
  mkdirSync(second)
  spawnSync('git', ['init', '-q', second])
  const j = read(reg)
  j.projects.p1.roots.push('~/second')
  put(reg, j)
  put(join(w.home, '.claude/plugins/known_marketplaces.json'), { mk: { source: from, installLocation: join(w.home, 'mk') } })
  put(join(w.home, 'mk/.claude-plugin/marketplace.json'), { name: 'mk', plugins: [{ name: 'a', source: './a', dependencies: ['needed'] }] })
  // Claude Code's install fails in the second one, and switches on in the first what the plugin needs too.
  const real = readFileSync(join(w.home, 'bin/claude'), 'utf8')
  bin(join(w.home, 'bin/claude'), `case "$PWD $*" in "${second}"*install*) exit 1 ;; *install*) mkdir -p .claude; echo '{"enabledPlugins":{"needed@mk":true}}' > .claude/settings.local.json ;; esac\n${real.replace('#!/bin/bash\n', '')}`)
  assert.equal(w.run('keel-setup', 'external', '--auto').status, 1)
  assert.deepEqual(w.local(), { 'needed@mk': true, 'a@mk': true })
  assert.equal(w.run('keel-project', 'plugins', 'remove', 'a').status, 0)
  w.run('keel-setup', 'external', '--auto')
  assert.deepEqual(w.local(), {})
  rmSync(w.home, { recursive: true, force: true })
})

test('one that builds on Keel is refused before anything is installed', () => {
  const from = { source: 'github', repo: 'o/mk' }
  const w = world({ externalPlugins: { 'a@mk': { from } } })
  put(join(w.home, '.claude/plugins/known_marketplaces.json'), { mk: { source: from, installLocation: join(w.home, 'mk') } })
  put(join(w.home, 'mk/.claude-plugin/marketplace.json'), { name: 'mk', plugins: [{ name: 'a', source: './a' }] })
  put(join(w.home, 'mk/a/.claude-plugin/plugin.json'), { name: 'a', dependencies: ['keel@keel'] })
  const r = w.run('keel-setup', 'external', '--auto')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /belongs on Keel's own list/)
  assert.doesNotMatch(w.log(), /install/)
  const row = JSON.parse(w.run('keel-setup', 'sync', '--status', '--json').stdout).projects[0].external.find((x: { key: string }) => x.key === 'a@mk')
  assert.equal(row.claude.state, 'failed')
  rmSync(w.home, { recursive: true, force: true })
})
