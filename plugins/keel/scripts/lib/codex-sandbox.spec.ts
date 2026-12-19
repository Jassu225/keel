// Run: node --import tsx --test lib/codex-sandbox.spec.ts
// What `keel setup codex` adds to a person's Codex permission profile (docs/codex-sandbox-fixes-plan.md, section 3):
// the TOML editing on fixtures, the write with its backup and rollback, the offer itself with a stub `codex`, and that
// `update` (which keel-board's daemon runs unattended) never touches the profile. Throwaway HOME and CODEX_HOME; no real Codex.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..')
const SETUP = join(SCRIPTS, 'codex-setup.mjs')
const KEEL = join(SCRIPTS, '..')
const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-sandbox-')))

// The module reads HOME and CODEX_HOME once, when it loads.
const HOME = tmp()
process.env.HOME = HOME
process.env.CODEX_HOME = join(HOME, '.codex')
mkdirSync(process.env.CODEX_HOME, { recursive: true })
const m = await import('../codex-setup.mjs')

const H = '/home/me'
const plan = (toml: string, folders: object[] = [], hosts: object[] = []) => m.planSandbox(toml, { folders, hosts }, { home: H })
const KB = [
  { path: `${H}/git/kb`, mode: 'write', why: 'kb' },
  { path: `${H}/git/kb/.git`, mode: 'write', why: 'kb' },
  { path: `${H}/git/kb/.git/hooks`, mode: 'read', why: 'kb' },
  { path: `${H}/git/kb/.git/config`, mode: 'read', why: 'kb' },
]
const hosts = (...h: string[]) => h.map((host) => ({ host, from: ['x'] }))

const PERSON = `# my Codex config, hands off
model = "gpt-5"   # a trailing comment
approval_policy = "on-request"
default_permissions = "mine"

[permissions.mine]
extends = ":workspace"      # read everywhere

# keep these out of reach
[permissions.mine.filesystem]
"~/.ssh" = "deny"
"~/Documents" = "none"   # private

[permissions.mine.filesystem.":workspace_roots"]
"**/.env" = "deny"

[permissions.mine.network]
enabled = true

[permissions.mine.network.domains]
# only what I use
"github.com" = "allow"
"firestore.googleapis.com" = "allow"

[features]
network_proxy = true
`

test('hosts and the knowledge base: only the missing lines are added, every other byte stays, a deny entry is still there', () => {
  const r = plan(PERSON, KB, hosts('firestore.googleapis.com', 'storage.googleapis.com', 'api.linear.app'))
  assert.equal(r.plain, true)
  assert.deepEqual(r.add.hosts.map((h: { host: string }) => h.host), ['storage.googleapis.com', 'api.linear.app'])
  assert.equal(r.add.fs.length, 4)
  const expected = PERSON.replace(
    '"~/Documents" = "none"   # private\n',
    '"~/Documents" = "none"   # private\n"~/git/kb" = "write"\n"~/git/kb/.git" = "write"\n"~/git/kb/.git/hooks" = "read"\n"~/git/kb/.git/config" = "read"\n',
  ).replace('"firestore.googleapis.com" = "allow"\n', '"firestore.googleapis.com" = "allow"\n"storage.googleapis.com" = "allow"\n"api.linear.app" = "allow"\n')
  assert.equal(r.toml, expected)
  assert.ok(r.toml.includes('"~/.ssh" = "deny"'), 'the deny entry is untouched')
  assert.ok(r.toml.includes('# my Codex config, hands off'), 'comments stay')
  // Every original line is still there, in order.
  let at = 0
  for (const line of PERSON.split('\n')) { at = r.toml.split('\n').indexOf(line, at); assert.ok(at >= 0, `line kept: ${line}`); at++ }
})

test('a second run changes nothing', () => {
  const first = plan(PERSON, KB, hosts('storage.googleapis.com'))
  const second = plan(first.toml, KB, hosts('storage.googleapis.com'))
  assert.equal(second.toml, first.toml)
  assert.deepEqual(second.add, { fs: [], hosts: [] })
  assert.deepEqual(second.kept, [])
})

test('an existing key with another value is left alone and reported; the same value in the absolute form counts as there', () => {
  const toml = PERSON.replace('"~/Documents" = "none"', '"~/Documents" = "none"\n"/home/me/git/kb" = "read"\n"~/git/kb/.git/hooks" = "read"')
    .replace('"github.com" = "allow"', '"github.com" = "allow"\n"api.linear.app" = "deny"')
  const r = plan(toml, KB, hosts('api.linear.app'))
  assert.deepEqual(r.kept, [
    { table: 'filesystem', key: '~/git/kb', have: 'read', want: 'write' },
    { table: 'network.domains', key: 'api.linear.app', have: 'deny', want: 'allow' },
  ])
  assert.deepEqual(r.add.fs.map((f: { path: string }) => f.path), [`${H}/git/kb/.git`, `${H}/git/kb/.git/config`], 'the hooks entry is there already')
  assert.equal(r.toml.match(/api\.linear\.app/g)?.length, 1)
  assert.equal(r.toml.match(/"~?\/?(home\/me\/)?git\/kb" /g)?.length, 1, 'the folder is not added a second time')
})

test('a profile with no filesystem or domains table gets them after its last table; no network table means no hosts', () => {
  const toml = `default_permissions = "p"\n\n[permissions.p]\nextends = ":workspace"\n\n[permissions.p.network]\nenabled = true\n\n# something else\n[features]\ncode_mode = true\n`
  const r = plan(toml, [KB[0]], hosts('slack.com'))
  assert.equal(r.toml, `default_permissions = "p"\n\n[permissions.p]\nextends = ":workspace"\n\n[permissions.p.network]\nenabled = true\n\n[permissions.p.filesystem]\n"~/git/kb" = "write"\n\n[permissions.p.network.domains]\n"slack.com" = "allow"\n\n# something else\n[features]\ncode_mode = true\n`)
  const bare = plan(`default_permissions = "p"\n\n[permissions.p]\nextends = ":workspace"\n`, [KB[0]], hosts('slack.com'))
  assert.equal(bare.toml, `default_permissions = "p"\n\n[permissions.p]\nextends = ":workspace"\n\n[permissions.p.filesystem]\n"~/git/kb" = "write"\n`)
  assert.deepEqual(bare.skipped.map((h: { host: string }) => h.host), ['slack.com'])
  assert.deepEqual(bare.add.hosts, [])
})

test('the new tables of a profile whose domains table is its last come out in the right order', () => {
  const toml = `default_permissions = "p"\n[permissions.p]\n[permissions.p.network.domains]\n"a.com" = "allow"\n`
  const r = plan(toml, [KB[0]], hosts('slack.com'))
  assert.equal(r.toml, `default_permissions = "p"\n[permissions.p]\n[permissions.p.network.domains]\n"a.com" = "allow"\n"slack.com" = "allow"\n\n[permissions.p.filesystem]\n"~/git/kb" = "write"\n`)
})

test('a profile Keel will not write: inline tables, dotted keys, no table, a built-in profile, no profile at all', () => {
  const cases: [string, string][] = [
    ['inline', `default_permissions = "p"\n[permissions.p]\nfilesystem = { "~/.ssh" = "deny" }\n`],
    ['dotted', `default_permissions = "p"\n[permissions.p]\nfilesystem."~/.ssh" = "deny"\n`],
    ['dotted at the top', `default_permissions = "p"\npermissions.p.filesystem."~/.ssh" = "deny"\n`],
    ['an inline table of domains', `default_permissions = "p"\n[permissions.p]\n[permissions.p.network]\ndomains = { "a.com" = "allow" }\n`],
    ['an inline entry', `default_permissions = "p"\n[permissions.p]\n[permissions.p.filesystem]\n"~/.ssh" = { access = "deny" }\n`],
    ['no table for the profile', `default_permissions = "p"\n[permissions.other]\n`],
    ['a built-in profile', `default_permissions = ":workspace"\n`],
    ['a profile inside [permissions]', `default_permissions = "p"\n[permissions]\np = { extends = ":workspace" }\n`],
  ]
  for (const [name, toml] of cases) {
    const r = plan(toml, KB, hosts('slack.com'))
    assert.equal(r.plain, false, name)
    assert.equal(r.toml, toml, `${name}: nothing written`)
    assert.ok(r.why, name)
  }
  const none = plan(`approval_policy = "on-request"\n`, KB)
  assert.equal(none.plain, false)
  assert.equal(none.none, true)
})

test('remoteHost and validHost: https, ssh and scp forms; plain host names only', () => {
  assert.equal(m.remoteHost('https://github.com/org/kb.git'), 'github.com')
  assert.equal(m.remoteHost('https://user@GitHub.com:443/org/kb.git'), 'github.com')
  assert.equal(m.remoteHost('ssh://git@git.example.org:2222/org/kb.git'), 'git.example.org')
  assert.equal(m.remoteHost('git@github.com:org/kb.git'), 'github.com')
  assert.equal(m.remoteHost('/Users/me/remote.git'), null)
  assert.equal(m.remoteHost(null), null)
  for (const ok of ['api.linear.app', 'slack.com', 'localhost']) assert.equal(m.validHost(ok), true, ok)
  for (const bad of ['*.slack.com', 'Slack.com', 'a b.com', 'https://slack.com', 'slack.com:443', '.slack.com', 'a..b', '', 7]) assert.equal(m.validHost(bad), false, String(bad))
})

test('profileOf and networkProxyOn read quoted keys and comments', () => {
  assert.equal(m.networkProxyOn(PERSON), true)
  assert.equal(m.networkProxyOn(PERSON.replace('network_proxy = true', 'network_proxy = false')), false)
  assert.equal(m.networkProxyOn('features.network_proxy = true\n'), true)
  const q = m.profileOf(`default_permissions = 'my profile'\n[permissions."my profile"]\n[permissions."my profile".filesystem] # note\n"a" = "write"\n`)
  assert.equal(q.plain, true)
  assert.equal(q.name, 'my profile')
})

test('applySandbox: backup, write, and a config Codex cannot read is put back', () => {
  const home = tmp(), config = join(home, 'config.toml')
  writeFileSync(config, PERSON)
  const p = plan(PERSON, KB, hosts('storage.googleapis.com'))
  const ok = m.applySandbox(p, { config, check: () => null, now: new Date('2026-12-19T07:08:09.123Z') })
  assert.equal(ok.ok, true)
  assert.equal(readFileSync(config, 'utf8'), p.toml)
  assert.equal(ok.backup, `${config}.keel-bak-20261219-070809`)
  assert.equal(readFileSync(ok.backup, 'utf8'), PERSON)
  // A later write keeps the earlier backup.
  writeFileSync(config, `${PERSON}# edited\n`)
  const later = m.applySandbox(plan(`${PERSON}# edited\n`, KB), { config, check: () => null, now: new Date('2026-12-20T01:02:03Z') })
  assert.equal(later.backup, `${config}.keel-bak-20261220-010203`)
  assert.equal(readFileSync(ok.backup, 'utf8'), PERSON)
  writeFileSync(config, PERSON)

  writeFileSync(config, PERSON)
  const bad = m.applySandbox(p, { config, check: () => 'invalid type at line 22' })
  assert.equal(bad.ok, false)
  assert.equal(bad.broken, 'invalid type at line 22')
  assert.equal(readFileSync(config, 'utf8'), PERSON, 'put back as it was')
})

test('autoStops: the knowledge base .git line does not stand for the main checkout .git', () => {
  const main = tmp()
  execFileSync('git', ['init', '-q', '-b', 'main', main])
  const dirs = new Set([join(main, '.git')])
  const kbLine = '"/home/me/git/kb/.git" = "write"\n'
  assert.equal(m.mainGitWritable(`[permissions.p.filesystem]\n${kbLine}`, dirs, H), false)
  assert.equal(m.mainGitWritable(`[permissions.p.filesystem]\n${kbLine}${JSON.stringify(join(main, '.git'))} = "write"\n`, dirs, H), true)
  assert.equal(m.mainGitWritable(`[sandbox_workspace_write]\nwritable_roots = ["/x", ${JSON.stringify(join(main, '.git'))}]\n`, dirs, H), true)
  assert.equal(m.mainGitWritable(`[sandbox_workspace_write]\nwritable_roots = ["/home/me/git/kb/.git"]\n`, dirs, H), false)
  assert.equal(m.mainGitWritable('"~/main/.git" = "write"\n', new Set(['/home/me/main/.git']), H), true, '~/ form')
})

// ── the whole offer, with a stub codex ──

const stubCodex = (dir: string): string => {
  const version = JSON.parse(readFileSync(join(KEEL, '.claude-plugin', 'plugin.json'), 'utf8')).version
  const file = join(dir, 'codex')
  writeFileSync(file, `#!/bin/bash
case "$1" in
  --version) echo "codex-cli 0.0.0" ;;
  features) if [ -n "$STUB_BREAK_ON" ] && grep -q "$STUB_BREAK_ON" "$CODEX_HOME/config.toml" 2>/dev/null; then echo "Error loading configuration: bad value in config.toml" >&2; exit 1; fi ;;
  plugin) [ "$2" = list ] && echo '{"installed":[{"name":"keel","marketplaceName":"keel","version":"${version}"}],"available":[]}' ;;
  app-server) exit 0 ;;
esac
exit 0
`)
  chmodSync(file, 0o755)
  return file
}

/** A Mac with a Codex set up for Keel (the stub reports everything current), one listed project with a knowledge base and keel-linear on. */
function mac(profile: string) {
  const home = tmp(), codexHome = join(home, '.codex'), cfg = join(home, '.keel', 'config')
  mkdirSync(join(codexHome, 'rules'), { recursive: true })
  mkdirSync(cfg, { recursive: true })
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const project = join(home, 'work', 'app'), kb = join(home, 'git', 'kb')
  mkdirSync(join(project, '.claude'), { recursive: true })
  mkdirSync(kb, { recursive: true })
  git(project, 'init', '-q', '-b', 'main'); git(project, 'commit', '-q', '--allow-empty', '-m', 'one')
  git(kb, 'init', '-q', '-b', 'main'); git(kb, 'remote', 'add', 'origin', 'git@git.example.org:org/kb.git')
  writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-linear@keel': true } }))
  writeFileSync(join(cfg, 'projects.json'), JSON.stringify({ v: 1, projects: { app: { id: 'app', name: 'App', roots: [project], remotes: [], keelProfile: { knowledge: { path: '~/git/kb' } } } } }))
  writeFileSync(join(codexHome, 'hooks.json'), readFileSync(join(KEEL, 'codex', 'hooks.json')))
  writeFileSync(join(codexHome, 'rules', 'keel.rules'), m.renderRules(readFileSync(join(KEEL, 'codex', 'keel.rules'), 'utf8'), home))
  const clone = realpathSync(join(KEEL, '..', '..'))
  writeFileSync(join(codexHome, 'config.toml'), `${profile}\n[marketplaces.keel]\nsource = ${JSON.stringify(clone)}\n`)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), CODEX_HOME: codexHome, KEEL_CODEX_BIN: stubCodex(home),
    KEEL_ROOT_KEEL_LINEAR: join(KEEL, '..', 'keel-linear'), KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '',
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [SETUP, ...args], { encoding: 'utf8', env, cwd: project, input: '', timeout: 120_000 })
  const config = () => readFileSync(join(codexHome, 'config.toml'), 'utf8')
  return { home, codexHome, env, run, config, runWith: (extra: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, [SETUP, ...args], { encoding: 'utf8', env: { ...env, ...extra }, cwd: project, input: '', timeout: 120_000 }) }
}

const PROFILE = `# mine\napproval_policy = "on-request"\ndefault_permissions = "mine"\n\n[permissions.mine]\nextends = ":workspace"\n\n[permissions.mine.filesystem]\n"~/.ssh" = "deny"\n\n[permissions.mine.network]\nenabled = true\n\n[permissions.mine.network.domains]\n"github.com" = "allow"\n\n[features]\nnetwork_proxy = true\n`

test('keel setup codex --sandbox adds the hosts of the plugins switched on, the knowledge base remote, its folders and .git; a second run changes nothing', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.run('setup', '--sandbox')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  const after = x.config()
  for (const line of before.split('\n')) assert.ok(after.split('\n').includes(line), `kept: ${line}`)
  for (const l of ['"api.linear.app" = "allow"', '"uploads.linear.app" = "allow"', '"git.example.org" = "allow"', '"~/git/kb" = "write"', '"~/git/kb/.git" = "write"', '"~/git/kb/.git/hooks" = "read"', '"~/git/kb/.git/config" = "read"']) assert.ok(after.includes(l), l)
  assert.ok(!after.includes('slack.com'), 'a plugin that is not switched on adds no host')
  const baks = readdirSync(x.codexHome).filter((n) => /^config\.toml\.keel-bak-\d{8}-\d{6}$/.test(n))
  assert.equal(baks.length, 1, baks.join(','))
  assert.equal(readFileSync(join(x.codexHome, baks[0]), 'utf8'), before)
  assert.match(out.stdout, /a copy of the old file: .*config\.toml\.keel-bak-\d{8}-\d{6}/)
  assert.match(out.stdout, /done: added /)
  const again = x.run('setup', '--sandbox')
  assert.equal(x.config(), after)
  assert.doesNotMatch(again.stdout, /done: added/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /^codex:sandbox\twarn\t1\t/, line)
})

test('keel setup codex without --sandbox and without a terminal: says what it would add, writes nothing; the doctor names it', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.run('setup')
  assert.equal(x.config(), before)
  assert.match(out.stdout, /Not done: add what Keel's commands need to your Codex permission profile "mine"/)
  assert.match(out.stdout, /api\.linear\.app {2}\(keel-linear\)/)
  assert.match(out.stdout, /git\.example\.org {2}\(the knowledge base's remote \(App\)\)/)
  assert.match(out.stdout, /~\/git\/kb\/\.git\/hooks = "read"/)
  assert.match(out.stdout, /To do it: keel setup codex --sandbox/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /^codex:sandbox\twarn\t0\t.*lacks what Keel's commands need: .*api\.linear\.app.*\tkeel setup codex/, line)
})

test('an inline-table profile: nothing written, the doctor prints the lines to add', () => {
  const x = mac(`default_permissions = "mine"\n[permissions.mine]\nfilesystem = { "~/.ssh" = "deny" }\n`)
  const before = x.config()
  const out = x.run('setup', '--sandbox')
  assert.equal(x.config(), before)
  assert.match(out.stdout, /Not done: Keel can't add what its commands need to your Codex permission profile, because its `filesystem` or `network` is an inline table/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /Add by hand: in \[permissions\.<profile>\.filesystem\]: "~\/git\/kb" = "write"/, line)
})

test('no default_permissions: nothing is offered or written, the doctor only informs', () => {
  const x = mac('approval_policy = "on-request"\n')
  const before = x.config()
  const out = x.run('setup', '--sandbox')
  assert.equal(x.config(), before)
  assert.doesNotMatch(out.stdout, /Not done: (add what|Keel can't)/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /^codex:sandbox\tinfo\t1\t/, line)
})

test('a write Codex cannot read is rolled back and said so', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.runWith({ STUB_BREAK_ON: 'api.linear.app' }, 'setup', '--sandbox')
  assert.equal(out.status, 1, out.stdout + out.stderr)
  assert.equal(x.config(), before, 'put back')
  assert.match(out.stdout, /Codex can't read .*config\.toml with those lines \(Error loading configuration: bad value in config\.toml\), so it was put back as it was/)
})

test('update (the unattended run) never touches the permission profile', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.run('update')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.equal(x.config(), before)
  assert.ok(!readdirSync(x.codexHome).some((n) => n.startsWith('config.toml.keel-bak')))
})

test("keel setup codex worktree: the knowledge base from the profile's nested knowledge.path is a writable root", () => {
  const x = mac(PROFILE)
  const wt = join(x.home, 'work', 'app')
  const out = x.run('worktree', wt)
  assert.equal(out.status, 0, out.stdout + out.stderr)
  const cfg = readFileSync(join(wt, '.codex', 'config.toml'), 'utf8')
  assert.match(cfg, new RegExp(`writable_roots = \\[${JSON.stringify(join(x.home, 'git', 'kb')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`), cfg)
})
