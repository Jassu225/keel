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
const plan = (toml: string, folders: object[] = []) => m.planSandbox(toml, folders, { home: H })
const KB = [
  { path: `${H}/git/kb`, mode: 'write', why: 'kb' },
  { path: `${H}/git/kb/.git`, mode: 'write', why: 'kb' },
  { path: `${H}/git/kb/.git/hooks`, mode: 'read', why: 'kb' },
  { path: `${H}/git/kb/.git/config`, mode: 'read', why: 'kb' },
]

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

# Codex's own proxy: mine, Keel has no part in it
[permissions.mine.network.domains]
"github.com" = "allow"

[features]
network_proxy = true
`

test('the knowledge base: only the missing lines are added, every other byte stays, a deny entry is still there', () => {
  const r = plan(PERSON, KB)
  assert.equal(r.plain, true)
  assert.equal(r.add.length, 4)
  const expected = PERSON.replace(
    '"~/Documents" = "none"   # private\n',
    '"~/Documents" = "none"   # private\n"~/git/kb" = "write"\n"~/git/kb/.git" = "write"\n"~/git/kb/.git/hooks" = "read"\n"~/git/kb/.git/config" = "read"\n',
  )
  assert.equal(r.toml, expected)
  assert.ok(r.toml.includes('"~/.ssh" = "deny"'), 'the deny entry is untouched')
  assert.ok(r.toml.includes('# my Codex config, hands off'), 'comments stay')
  // Every original line is still there, in order.
  let at = 0
  for (const line of PERSON.split('\n')) { at = r.toml.split('\n').indexOf(line, at); assert.ok(at >= 0, `line kept: ${line}`); at++ }
})

test('a second run changes nothing', () => {
  const first = plan(PERSON, KB)
  const second = plan(first.toml, KB)
  assert.equal(second.toml, first.toml)
  assert.deepEqual(second.add, [])
  assert.deepEqual(second.kept, [])
})

test('an existing key with another value is left alone and reported; the same value in the absolute form counts as there', () => {
  const toml = PERSON.replace('"~/Documents" = "none"', '"~/Documents" = "none"\n"/home/me/git/kb" = "read"\n"~/git/kb/.git/hooks" = "read"')
  const r = plan(toml, KB)
  assert.deepEqual(r.kept, [{ key: '~/git/kb', have: 'read', want: 'write' }])
  assert.deepEqual(r.add.map((f: { path: string }) => f.path), [`${H}/git/kb/.git`, `${H}/git/kb/.git/config`], 'the hooks entry is there already')
  assert.equal(r.toml.match(/"~?\/?(home\/me\/)?git\/kb" /g)?.length, 1, 'the folder is not added a second time')
})

test('a profile with no filesystem table gets one after its last table, whatever its network part looks like', () => {
  const kb = '\n[permissions.p.filesystem]\n"~/git/kb" = "write"\n'
  const head = 'default_permissions = "p"\n\n[permissions.p]\nextends = ":workspace"\n'
  const added = (profile: string, rest = '') => assert.equal(plan(`${head}${profile}${rest}`, [KB[0]]).toml, `${head}${profile}${kb}${rest}`)
  added('')
  added('\n[permissions.p.network]\nenabled = true\n', '\n# something else\n[features]\ncode_mode = true\n')
  added('\n[permissions.p.network.domains]\n"a.com" = "allow"\n')
  added('\n[permissions.p.network]\ndomains = { "a.com" = "allow" }\n')
  added('network = { enabled = true }\n')
})

test('a profile Keel will not write: inline tables, dotted keys, no table, a built-in profile, no profile at all', () => {
  const cases: [string, string][] = [
    ['inline', `default_permissions = "p"\n[permissions.p]\nfilesystem = { "~/.ssh" = "deny" }\n`],
    ['dotted', `default_permissions = "p"\n[permissions.p]\nfilesystem."~/.ssh" = "deny"\n`],
    ['dotted at the top', `default_permissions = "p"\npermissions.p.filesystem."~/.ssh" = "deny"\n`],
    ['an inline entry', `default_permissions = "p"\n[permissions.p]\n[permissions.p.filesystem]\n"~/.ssh" = { access = "deny" }\n`],
    ['no table for the profile', `default_permissions = "p"\n[permissions.other]\n`],
    ['a built-in profile', `default_permissions = ":workspace"\n`],
    ['a profile inside [permissions]', `default_permissions = "p"\n[permissions]\np = { extends = ":workspace" }\n`],
  ]
  for (const [name, toml] of cases) {
    const r = plan(toml, KB)
    assert.equal(r.plain, false, name)
    assert.equal(r.toml, toml, `${name}: nothing written`)
    assert.ok(r.why, name)
  }
  const none = plan(`approval_policy = "on-request"\n`, KB)
  assert.equal(none.plain, false)
  assert.equal(none.none, true)
})

test('profileOf reads quoted keys and comments', () => {
  const q = m.profileOf(`default_permissions = 'my profile'\n[permissions."my profile"]\n[permissions."my profile".filesystem] # note\n"a" = "write"\n`)
  assert.equal(q.plain, true)
  assert.equal(q.name, 'my profile')
})

test('applySandbox: backup, write, and a config Codex cannot read is put back', () => {
  const home = tmp(), config = join(home, 'config.toml')
  writeFileSync(config, PERSON)
  const p = plan(PERSON, KB)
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

test('legacy sandbox: the knowledge base .git line does not stand for the main checkout .git', () => {
  const main = tmp()
  execFileSync('git', ['init', '-q', '-b', 'main', main])
  const dirs = new Set([join(main, '.git')])
  const kbLine = '"/home/me/git/kb/.git" = "write"\n'
  assert.equal(m.legacyGitWritable(`[permissions.p.filesystem]\n${kbLine}`, dirs, H), false)
  assert.equal(m.legacyGitWritable(`[permissions.p.filesystem]\n${kbLine}${JSON.stringify(join(main, '.git'))} = "write"\n`, dirs, H), true)
  assert.equal(m.legacyGitWritable(`[sandbox_workspace_write]\nwritable_roots = ["/x", ${JSON.stringify(join(main, '.git'))}]\n`, dirs, H), true)
  assert.equal(m.legacyGitWritable(`[sandbox_workspace_write]\nwritable_roots = ["/home/me/git/kb/.git"]\n`, dirs, H), false)
  assert.equal(m.legacyGitWritable('"~/main/.git" = "write"\n', new Set(['/home/me/main/.git']), H), true, '~/ form')
})

test('mainGitWritable: every one of the folders needs its own write entry; a writable root or a read entry does not count', () => {
  const f = ['objects', 'refs', 'logs'].map((n) => `/home/me/main/.git/${n}`)
  const head = 'default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n'
  const entries = (...n: string[]) => `${head}[permissions.p.filesystem]\n${n.map((x) => `"/home/me/main/.git/${x}" = "write"`).join('\n')}\n`
  assert.equal(m.mainGitWritable(entries('objects', 'refs', 'logs'), f, H), true)
  assert.equal(m.mainGitWritable(entries('objects', 'refs'), f, H), false, 'logs is missing')
  assert.equal(m.mainGitWritable(`${head}[permissions.p.filesystem]\n"~/main/.git/objects" = "write"\n"~/main/.git/refs" = "write"\n"$HOME/main/.git/logs" = "write"\n`, f, H), true, '~/ and $HOME/ forms')
  assert.equal(m.mainGitWritable(`${entries('objects', 'refs')}"/home/me/main/.git/logs" = "read"\n`, f, H), false, 'read is not write')
  assert.equal(m.mainGitWritable(`[sandbox_workspace_write]\nwritable_roots = ["/home/me/main/.git"]\n`, f, H), false, 'a writable root is not a profile entry')
  // Only the default profile's own filesystem table counts, not any line of the file.
  const lines = ['objects', 'refs', 'logs'].map((n) => `"/home/me/main/.git/${n}" = "write"`).join('\n')
  assert.equal(m.mainGitWritable(`${head}[permissions.other.filesystem]\n${lines}\n`, f, H), false, "another profile's table")
  assert.equal(m.mainGitWritable(`${head}[permissions.p.network.domains]\n${lines}\n`, f, H), false, 'another table of the profile')
  assert.equal(m.mainGitWritable(`${head}[permissions.p.filesystem]\n"/x" = "read"\n[projects."/y"]\n${lines}\n`, f, H), false, 'a project table')
  assert.equal(m.mainGitWritable(`default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\nfilesystem = { ${['objects', 'refs', 'logs'].map((n) => `"/home/me/main/.git/${n}" = "write"`).join(', ')} }\n`, f, H), false, 'an inline-table profile is not read')
  assert.equal(m.mainGitWritable(`default_permissions = ":workspace"\n[permissions.p.filesystem]\n${lines}\n`, f, H), false, 'a built-in default')
})

const gitIn = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const repo = (): string => { const d = tmp(); gitIn(d, 'init', '-q', '-b', 'main'); gitIn(d, 'commit', '-q', '--allow-empty', '-m', 'one'); return d }
/** The module reads the project list through KEEL_CONFIG_DIR at call time: a throwaway one for `body`. */
function withProjects<T>(projects: Record<string, { name: string; roots: string[] }>, body: () => T): T {
  const dir = tmp(), was = process.env.KEEL_CONFIG_DIR
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ v: 1, projects: Object.fromEntries(Object.entries(projects).map(([id, p]) => [id, { id, remotes: [], ...p }])) }))
  process.env.KEEL_CONFIG_DIR = dir
  try { return body() } finally { if (was === undefined) delete process.env.KEEL_CONFIG_DIR; else process.env.KEEL_CONFIG_DIR = was }
}

test('sandboxNeeds: objects, refs and logs of each main checkout, once per git common dir, never a glob; a project with no git dir is only mentioned', () => {
  const a = repo(), b = repo(), wtOfA = join(tmp(), 'wt'), plain = tmp()
  gitIn(a, 'worktree', 'add', '-q', '-b', 't', wtOfA)
  withProjects({ a: { name: 'A', roots: [a] }, a2: { name: 'A2', roots: [wtOfA] }, b: { name: 'B', roots: [b] }, p: { name: 'Plain', roots: [plain] } }, () => {
    const needs = m.sandboxNeeds()
    const want = (r: string) => ['objects', 'refs', 'logs'].map((n) => join(r, '.git', n))
    const gitFolders = needs.folders.filter((f: { path: string }) => /\/\.git\/[a-z]+$/.test(f.path))
    assert.deepEqual(gitFolders.map((f: { path: string }) => f.path).sort(), [...want(a), ...want(b)].sort(), 'each common dir once (A2 is a worktree of A)')
    for (const f of gitFolders) assert.equal(f.mode, 'write')
    assert.ok(gitFolders.some((f: { why: string }) => /^A's worktrees: git add and git commit write the objects and the branch there$/.test(f.why)))
    for (const f of needs.folders) assert.ok(!f.path.includes('*'), `no glob: ${f.path}`)
    for (const n of ['hooks', 'config', 'info', 'worktrees']) assert.ok(!needs.folders.some((f: { path: string }) => f.path === join(a, '.git', n)), `${n} stays as it is`)
    assert.equal(needs.skipped.length, 1)
    assert.match(needs.skipped[0], /^Plain: .* has no git common dir/)
  })
})

test('sandboxNeeds: a plugin\'s sandbox.write folders inside its own Keel folder, made when missing; anything else is a note', () => {
  const proj = tmp(), plugin = tmp()
  writeFileSync(join(plugin, 'keel-plugin.json'), JSON.stringify({ sandbox: { hosts: ['api.example.com'], write: ['data/waits', 'config/x/y', '../escape', 'data/../up', '/abs', 'other/z'] } }))
  const was = process.env.KEEL_ROOT_FAKE_WRITER
  process.env.KEEL_ROOT_FAKE_WRITER = plugin
  try {
    withProjects({ w: { name: 'W', roots: [proj], keelPluginsApplied: ['fake-writer@keel'] } }, () => {
      const needs = m.sandboxNeeds()
      const mine = needs.folders.filter((f: { why: string }) => /^fake-writer:/.test(f.why))
      const base = join(HOME, '.keel', 'plugins', 'fake-writer')
      assert.deepEqual(mine.map((f: { path: string }) => f.path).sort(), [join(base, 'config', 'x', 'y'), join(base, 'data', 'waits')])
      for (const f of mine) { assert.equal(f.mode, 'write'); assert.ok(existsSync(f.path), `made: ${f.path}`) }
      for (const bad of ['../escape', 'data/../up', '/abs', 'other/z']) assert.ok(needs.notes.some((n: string) => n.includes(`"${bad}" in sandbox.write`)), bad)
      assert.equal(needs.notes.length, 4, 'sandbox.hosts, retired, is ignored')
    })
  } finally { if (was === undefined) delete process.env.KEEL_ROOT_FAKE_WRITER; else process.env.KEEL_ROOT_FAKE_WRITER = was }
})

test('mainGitFolders: only the folders that exist; reftable too when the repository has one', () => {
  const d = tmp()
  mkdirSync(join(d, 'objects')); mkdirSync(join(d, 'refs'))
  assert.deepEqual(m.mainGitFolders(d, 'X').map((f: { path: string }) => f.path), [join(d, 'objects'), join(d, 'refs')])
  mkdirSync(join(d, 'logs')); mkdirSync(join(d, 'reftable'))
  assert.deepEqual(m.mainGitFolders(d, 'X').map((f: { path: string }) => f.path), ['objects', 'refs', 'logs', 'reftable'].map((n) => join(d, n)))
  assert.ok(m.mainGitFolders(d, 'X').every((f: { mode: string }) => f.mode === 'write'))
})

test('autoStops: under a permission profile the git stop stays until the profile has the three folders of every main checkout (a project each)', () => {
  const a = repo(), b = repo()
  const entries = (r: string) => ['objects', 'refs', 'logs'].map((n) => `${JSON.stringify(join(r, '.git', n))} = "write"`).join('\n')
  const cfg = (...roots: string[]) => `default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n[permissions.mine.filesystem]\n${roots.map(entries).join('\n')}\n`
  const gitStop = (c: string) => m.autoStops(c, join(tmp(), 'rules'), { staying: false }).filter((x: string) => /^git add and git commit/.test(x))
  withProjects({ a: { name: 'Alpha', roots: [a] }, b: { name: 'Beta', roots: [b] } }, () => {
    assert.equal(gitStop(cfg(a, b)).length, 0)
    const one = gitStop(cfg(a))
    assert.equal(one.length, 1, 'only one of two main checkouts is covered')
    assert.match(one[0], /lacks write for the objects, refs and logs folders of Beta\b/)
    assert.doesNotMatch(one[0], /Alpha/)
    assert.equal(gitStop(cfg()).length, 1)
    // The legacy sandbox (no profile) keeps its own rule and text: a writable root on a main checkout's .git clears it.
    const legacy = (c: string) => m.autoStops(c, join(tmp(), 'rules'), { staying: false }).filter((x: string) => /^git add and git commit in a worktree/.test(x))
    assert.equal(legacy('approval_policy = "on-request"\n').length, 1)
    assert.equal(legacy(`[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(join(a, '.git'))}]\n`).length, 0)
  })
})

test('autoStops: the git stop names the way out for the profile: keel setup codex, a profile of your own (built-in), or the lines by hand (not plain)', () => {
  const a = repo()
  const gitStop = (c: string) => m.autoStops(c, join(tmp(), 'rules'), { staying: false }).filter((x: string) => /^git add and git commit in a ticket worktree/.test(x))
  withProjects({ a: { name: 'Alpha', roots: [a] } }, () => {
    const plain = gitStop('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n')
    assert.equal(plain.length, 1)
    assert.match(plain[0], /keel setup codex \(its sandbox offer\) adds them$/)
    const builtin = gitStop('default_permissions = ":workspace"\n')
    assert.equal(builtin.length, 1)
    assert.match(builtin[0], /a built-in profile \(:workspace\) can't hold those entries, so a worktree gets none/)
    assert.match(builtin[0], /extends = ":workspace"/)
    assert.doesNotMatch(builtin[0], /keel setup codex \(its sandbox offer\)/)
    const inline = gitStop('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\nfilesystem = { "/x" = "read" }\n')
    assert.equal(inline.length, 1)
    assert.match(inline[0], /Keel can't write your profile, because its `filesystem` is an inline table or dotted keys\. Add by hand: in \[permissions\.mine\.filesystem\]: /)
    for (const n of ['objects', 'refs', 'logs']) assert.ok(inline[0].includes(`${JSON.stringify(join(a, '.git', n))} = "write"`), n)
    assert.doesNotMatch(inline[0], /keel setup codex \(its sandbox offer\)/)
  })
})

test('autoStops: the git add/commit stop says every command stays sandboxed only when profileDenies', () => {
  const a = repo()
  const gitStop = (c: string) => m.autoStops(c, join(tmp(), 'rules'), { staying: false, decision: () => 'prompt' }).filter((x: string) => /^git add and git commit in a ticket worktree/.test(x))
  withProjects({ a: { name: 'Alpha', roots: [a] } }, () => {
    const deny = gitStop('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n[permissions.mine.filesystem]\n"~/.ssh" = "deny"\n')
    assert.match(deny[0], /your permission profile has deny entries, or a shape Keel can't read so it assumes it does: either keeps every command sandboxed, one a rule allows too/)
    const free = gitStop('default_permissions = "mine"\n[permissions.mine]\nextends = ":workspace"\n')
    assert.doesNotMatch(free[0], /keeps every command sandboxed/)
    assert.match(free[0], /a rule allowing git takes plain `git -C <dir> add` and `git -C <dir> commit -m "…"` out of the sandbox, but a heredoc or `\$\(…\)` message, `cd x && git` or `VAR=x git` stays in, so the profile still needs the main checkouts' objects, refs and logs\)/)
    assert.match(free[0], /keel setup codex \(its sandbox offer\) adds them$/)
  })
})

test('profileName: a plain default_permissions string only', () => {
  assert.equal(m.profileName('default_permissions = "mine"\n'), 'mine')
  assert.equal(m.profileName("default_permissions = 'my profile'\n[permissions.x]\n"), 'my profile')
  assert.equal(m.profileName('default_permissions = ":workspace"\n'), null)
  assert.equal(m.profileName('approval_policy = "never"\n[profiles.x]\ndefault_permissions = "other"\n'), null, 'only the top-level key')
  assert.equal(m.profileName(''), null)
})

test("worktreeConfig: the permissions block (the worktree's own git dir, its commondir, gitdir and config.worktree read-only) only with a git dir and a profile", () => {
  const gd = '/r/main/.git/worktrees/t'
  const plain = m.worktreeConfig({ plugins: [] })
  assert.doesNotMatch(plain, /permissions/)
  assert.equal(m.worktreeConfig({ plugins: [], gitDir: gd }), plain, 'no profile: no block')
  assert.equal(m.worktreeConfig({ plugins: [], profile: 'mine' }), plain, 'no git dir: no block')
  const cfg = m.worktreeConfig({ plugins: [], gitDir: gd, profile: 'mine' })
  assert.ok(cfg.includes(`[permissions.mine.filesystem]\n"${gd}" = "write"\n"${gd}/commondir" = "read"\n"${gd}/gitdir" = "read"\n"${gd}/config.worktree" = "read"\n`), cfg)
  assert.ok(cfg.startsWith('# Written by Keel'), 'still Keel\'s file')
  assert.ok(m.worktreeConfig({ plugins: [], gitDir: gd, profile: 'my profile' }).includes('[permissions."my profile".filesystem]'))
})

test('profileDenies: true unless the profile is plain, extends ":workspace" and holds only write/allow/read entries (fails closed)', () => {
  const P = (body: string, top = '') => `${top}default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n${body}`
  const fs = (...l: string[]) => `[permissions.p.filesystem]\n${l.join('\n')}\n`
  assert.equal(m.profileDenies(P('')), false, 'extends a built-in, nothing else')
  assert.equal(m.profileDenies(`default_permissions = "p"\n[permissions.p]\n`), true, 'no extends: not the measured built-in')
  assert.equal(m.profileDenies(P(fs('"/a" = "write"', '"/b" = "write"'))), false, 'write entries only')
  assert.equal(m.profileDenies(P(`${fs('"/a" = "write"')}[permissions.p.network]\nenabled = true\nallow_local_binding = false\n[permissions.p.network.domains]\n"github.com" = "allow"\n`)), false, 'network booleans and allowed domains')
  assert.equal(m.profileDenies(P(fs('"/a" = "write"', '"/b/.git/hooks" = "read"'))), false, 'a read entry: measured, an allowed command still leaves the sandbox')
  assert.equal(m.profileDenies(P(fs('"/b/.git/hooks" = "read"', '"/b/.git/config" = "read"', '"/b/.git/config.worktree" = "read"'))), false, 'read entries only')
  assert.equal(m.profileDenies(P(fs('"~/.ssh" = "deny"'))), true, 'a deny entry')
  assert.equal(m.profileDenies(P(`[permissions.p.filesystem.":workspace_roots"]\n"**/.env" = "deny"\n`)), true, 'a deny glob in the workspace roots')
  assert.equal(m.profileDenies(P(fs('"~/Documents" = "none"'))), true, '"none"')
  assert.equal(m.profileDenies(P(`[permissions.p.network.domains]\n"evil.example" = "deny"\n`)), true, 'a network domain deny')
  assert.equal(m.profileDenies(P(fs('"/a" = "maybe"'))), true, 'an unknown string')
  assert.equal(m.profileDenies(P('', 'profile = "x"\n')), true, 'a top-level profile key')
  assert.equal(m.profileDenies(P(`[permissions.p.network]\nenabled = "yes"\n`)), true, 'a string where a boolean belongs')
  assert.equal(m.profileDenies(P(`[permissions.p.network]\nthings = [1]\n`)), true, 'an array')
  assert.equal(m.profileDenies(`default_permissions = "p"\n[permissions.p]\nextends = "other"\n`), true, 'extends a profile of the person')
  assert.equal(m.profileDenies(`default_permissions = "p"\n[permissions.p]\nextends = ":read-only"\n${fs('"/a" = "write"')}`), true, 'extends another built-in: not measured')
  assert.equal(m.profileDenies(`default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n${fs('"/a" = "write"')}`), false, 'extends :workspace')
  assert.equal(m.profileDenies(P('') + '[profiles.x]\ndefault_permissions = "q"\n'), true, 'a [profiles.x] table that sets default_permissions')
  assert.equal(m.profileDenies(P('') + '[profiles.x]\nmodel = "m"\n'), false, 'a [profiles.x] table that does not')
  assert.equal(m.profileDenies(P('', 'profiles.x.default_permissions = "q"\n')), true, 'dotted profiles key')
  assert.equal(m.profileDenies(P('') + '[[permissions.p.rules]]\na = 1\n'), true, 'an array table under permissions')
  assert.equal(m.profileDenies(`default_permissions = ":workspace"\n`), true, 'a built-in default_permissions: no table to read')
  assert.equal(m.profileDenies(`default_permissions = "p"\n[permissions.p]\nfilesystem = { "/a" = "write" }\n`), true, 'an inline table')
  assert.equal(m.profileDenies(`default_permissions = "p"\n`), true, 'a name with no table')
  assert.equal(m.profileDenies('approval_policy = "on-request"\n'), false, 'no profile: the legacy sandbox, an allowed command runs outside')
  assert.equal(m.profileDenies(''), false)
})

test('autoStops: push and gh stay questions under a profile with deny entries whatever the rules say, and only where no rule allows them without one', () => {
  const allowAll = (line: string) => (/^(git|gh) /.test(line) ? 'allow' : 'prompt')
  const noRule = () => 'prompt'
  const pushStop = (cfg: string, decision: (l: string) => string, staying = true) => m.autoStops(cfg, join(tmp(), 'rules'), { staying, decision }).filter((x: string) => /^git push|^gh pr/.test(x))
  const deny = 'default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n[permissions.p.filesystem]\n"~/.ssh" = "deny"\n'
  const free = 'default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n[permissions.p.network]\nenabled = true\n'
  const d = pushStop(deny, allowAll)
  assert.equal(d.length, 1, 'rules that allow git and gh do not lift it under a deny entry')
  assert.match(d[0], /^git push, gh pr create, gh pr comment, gh api \(your permission profile has deny entries, or a shape Keel can't read so it assumes it does: an allowed command stays in the sandbox then, where your GitHub sign-in can't be read, so each asks/)
  assert.equal(pushStop(deny, allowAll, false).length, 0, 'by design: only with staying')
  assert.equal(pushStop(free, allowAll).length, 0, 'no deny entry and rules that allow them: no stop')
  const none = pushStop(free, noRule)
  assert.equal(none.length, 1)
  assert.match(none[0], /^git push, gh pr create, gh pr comment, gh api \(they send data out with your credentials, so they stay questions in Codex/)
  assert.equal(pushStop('approval_policy = "on-request"\n', allowAll).length, 0, 'the legacy sandbox with rules that allow them')
  const some = pushStop(free, (l) => (/^gh /.test(l) ? 'allow' : 'prompt'))
  assert.match(some[0], /^git push \(they send data out/, 'only the lines no rule allows')
})

test('staysText: push/gh are named only while they would ask', () => {
  const allow = (l: string) => (/^(git|gh) /.test(l) ? 'allow' : 'prompt')
  const deny = 'default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n[permissions.p.filesystem]\n"~/.ssh" = "deny"\n'
  const free = 'default_permissions = "p"\n[permissions.p]\nextends = ":workspace"\n'
  assert.match(m.staysText(deny, allow), /^git push, gh pr create, gh pr comment, gh api \(your permission profile has deny entries, or a shape Keel can't read so it assumes it does: an allowed command stays in the sandbox then\) and the commands that write a file to a path/)
  assert.doesNotMatch(m.staysText(free, allow), /git push|gh /)
  assert.match(m.staysText(free, allow), /^the commands that write a file to a path .* stay questions in Codex/)
  assert.match(m.staysText(free, () => 'prompt'), /^git push, gh pr create, gh pr comment, gh api and the commands that write a file to a path/)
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
  # execpolicy check [--resolve-host-executables] [--rules <file>]… <program> <args…>: 'allow' only for git and gh with a rule of their own
  # that allows (enough for the push/gh questions), else 'prompt'; the rest of the rules files are not parsed.
  execpolicy) shift 2; rules=(); while [ "$1" = --resolve-host-executables ] || [ "$1" = --rules ]; do if [ "$1" = --rules ]; then rules+=("$2"); shift 2; else shift; fi; done
    dec=prompt; case "$1" in git|gh) for r in "\${rules[@]}"; do while read -r l; do case "$l" in 'prefix_rule(pattern=["'$1'"'*'decision="allow"'*) dec=allow ;; esac; done < "$r"; done ;; esac
    echo '{"decision":"'$dec'"}' ;;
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
  writeFileSync(join(cfg, 'projects.json'), JSON.stringify({ v: 1, projects: { app: { id: 'app', name: 'App', roots: [project], remotes: [], keelPluginsApplied: ['keel-linear@keel'], keelProfile: { knowledge: { path: '~/git/kb' } } } } }))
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

const PROFILE = `# mine\napproval_policy = "on-request"\ndefault_permissions = "mine"\n\n[permissions.mine]\nextends = ":workspace"\n\n[permissions.mine.filesystem]\n"~/.ssh" = "deny"\n\n[permissions.mine.network]\nenabled = true\n`

test('keel setup codex --sandbox adds the git folders of the main checkouts, the knowledge base and its .git, and no host; a second run changes nothing', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.run('setup', '--sandbox')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  const after = x.config()
  for (const line of before.split('\n')) assert.ok(after.split('\n').includes(line), `kept: ${line}`)
  for (const l of ['"~/git/kb" = "write"', '"~/git/kb/.git" = "write"', '"~/git/kb/.git/hooks" = "read"', '"~/git/kb/.git/config" = "read"', '"~/git/kb/.git/config.worktree" = "read"', '"~/work/app/.git/objects" = "write"', '"~/work/app/.git/refs" = "write"', '"~/work/app/.git/logs" = "write"']) assert.ok(after.includes(l), l)
  assert.ok(!after.split('\n').some((l) => /^"[^"]*\*[^"]*" = "write"/.test(l)), 'no glob with write')
  assert.ok(!after.includes('"~/work/app/.git" ') && !after.includes('/hooks" = "write"'), 'nothing else of the main .git becomes writable')
  assert.ok(!after.includes('domains') && !after.includes('linear.app') && !after.includes('git.example.org'), 'no host')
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
  assert.match(out.stdout, /~\/git\/kb = "write" {2}\(the knowledge base of App\)/)
  assert.doesNotMatch(out.stdout, /hosts|domains|network_proxy|linear\.app/)
  assert.match(out.stdout, /~\/git\/kb\/\.git\/hooks = "read"/)
  assert.match(out.stdout, /To do it: keel setup codex --sandbox/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /^codex:sandbox\twarn\t0\t.*lacks what Keel's commands need: .*~\/git\/kb = "write".*\tkeel setup codex/, line)
})

test('an inline-table profile: nothing written, the doctor prints the lines to add', () => {
  const x = mac(`default_permissions = "mine"\n[permissions.mine]\nfilesystem = { "~/.ssh" = "deny" }\n`)
  const before = x.config()
  const out = x.run('setup', '--sandbox')
  assert.equal(x.config(), before)
  assert.match(out.stdout, /Not done: Keel can't add what its commands need to your Codex permission profile, because its `filesystem` is an inline table/)
  const line = x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(line, /Add by hand: in \[permissions\.<profile>\.filesystem\]: "~\/work\/app\/\.git\/objects" = "write", .*"~\/git\/kb" = "write"/, line)
})

test('no permission profile: --sandbox makes one of the folders alone, every old line kept; without a yes nothing is written; the doctor says so', () => {
  const x = mac('# mine\napproval_policy = "on-request"\n')
  const before = x.config(), doctor = () => x.run('doctor').stdout.split('\n').find((l) => l.startsWith('codex:sandbox\t')) ?? ''
  assert.match(doctor(), /^codex:sandbox\tinfo\t0\t.*no permission profile.*\tkeel setup codex/)
  const asked = x.run('setup')
  assert.equal(x.config(), before)
  assert.match(asked.stdout, /Not done: make a Codex permission profile "keel"/)
  assert.match(asked.stdout, /not marked as trusted in Codex, a session could only read; with a default profile it can write there too/)
  const out = x.run('setup', '--sandbox')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  const after = x.config()
  let at = 0
  for (const line of before.split('\n')) { at = after.split('\n').indexOf(line, at); assert.ok(at >= 0, `line kept: ${line}`); at++ }
  const p = m.profileOf(after)
  assert.equal(p.plain, true)
  assert.equal(p.name, 'keel')
  assert.equal(m.profileDenies(after), false)
  assert.ok(after.indexOf('default_permissions') < after.indexOf('\n['), 'above every table')
  for (const l of ['extends = ":workspace"', '"~/git/kb" = "write"', '"~/work/app/.git/objects" = "write"']) assert.ok(after.split('\n').includes(l), l)
  assert.ok(!after.includes('.network'), 'the network is the person\'s')
  assert.match(doctor(), /^codex:sandbox\twarn\t1\t/)
  x.run('setup', '--sandbox')
  assert.equal(x.config(), after, 'a second run changes nothing')
})

test('no permission profile, but a sandbox of the person\'s own: nothing is offered or written, the doctor only informs', () => {
  for (const own of ['sandbox_mode = "workspace-write"\n', '[sandbox_workspace_write]\nnetwork_access = true\n', '[profiles.x]\nmodel = "m"\n', '[permissions.other]\nextends = ":workspace"\n']) {
    const x = mac(own), before = x.config()
    const out = x.run('setup', '--sandbox')
    assert.equal(x.config(), before, own)
    assert.doesNotMatch(out.stdout, /Not done: (add what|make a|Keel can't)/)
    assert.match(x.run('doctor').stdout, /(^|\n)codex:sandbox\tinfo\t1\t/, own)
  }
})

test('withProfile: an empty config, one of comments, one that starts with a table', () => {
  for (const toml of ['', '# only a comment\n', '[features]\na = true\n']) {
    const made = m.withProfile(toml).toml, p = m.profileOf(made)
    assert.equal(p.plain, true, toml)
    assert.equal(p.name, 'keel', toml)
  }
})

test('userHooksOf: what a plugin needs in the person\'s hooks file; what cannot be read is never "none"', () => {
  const of = (text: string | null) => { const d = tmp(); if (text !== null) writeFileSync(join(d, 'keel-plugin.json'), text); return m.userHooksOf(d) }
  const one = { event: 'PreToolUse', command: 'x', setup: 'do y' }
  assert.deepEqual(of(null), [])
  for (const none of [{}, { jobs: [] }, { userHooks: {} }, { userHooks: { other: [one] } }]) assert.deepEqual(of(JSON.stringify(none)), [], JSON.stringify(none))
  assert.deepEqual(of(JSON.stringify({ userHooks: { codex: [one] } })), [one])
  for (const bad of ['{', '[1', 'null', ...[{ userHooks: null }, { userHooks: [] }, { userHooks: { codex: {} } }, { userHooks: { codex: [{ ...one, command: '' }] } }, { userHooks: { codex: [{ event: 'x', command: 'y' }] } }].map((v) => JSON.stringify(v))]) assert.equal(of(bad), 'bad', bad)
})

test('userHooksProblem: missing, not approved, switched off, another event or a plugin\'s own hook of that name all count as not there', () => {
  const need = [{ event: 'PreToolUse', command: 'x', setup: 'do\n y' }], on = { command: 'x', eventName: 'preToolUse', trustStatus: 'trusted', enabled: true }
  const p = (...hooks: object[]) => m.userHooksProblem('acme', need, hooks)
  assert.equal(p(on), null)
  assert.equal(p({ ...on, eventName: 'pre_tool_use' }), null)
  assert.equal(p().fix, 'do y')
  for (const other of [{ ...on, eventName: 'stop' }, { ...on, pluginId: 'acme@m' }, { ...on, command: 'x y' }]) assert.match(p(other).text, /is not in/)
  assert.match(p({ ...on, trustStatus: 'untrusted' }).text, /until you approve it/)
  assert.match(p({ ...on, enabled: false }).text, /switched off/)
  assert.ok(m.userHooksProblem('acme', 'bad', [on]))
  assert.equal(m.userHooksProblem('acme', [], []), null)
})

test('a write Codex cannot read is rolled back and said so', () => {
  const x = mac(PROFILE)
  const before = x.config()
  const out = x.runWith({ STUB_BREAK_ON: 'git/kb' }, 'setup', '--sandbox')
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

/** A worktree of the mac's project, made the way a ticket's is. */
const linked = (x: { home: string }): { main: string; wt: string } => {
  const main = join(x.home, 'work', 'app'), wt = join(x.home, 'work', 'app-t1')
  gitIn(main, 'worktree', 'add', '-q', '-b', 't1', wt)
  return { main, wt }
}
const worktreeToml = (x: { run: (...a: string[]) => { status: number | null; stdout: string; stderr: string } }, dir: string): string => {
  const out = x.run('worktree', dir)
  assert.equal(out.status, 0, out.stdout + out.stderr)
  return readFileSync(join(dir, '.codex', 'config.toml'), 'utf8')
}

test("keel setup codex worktree: a linked worktree names its own git dir (realpath) in the person's profile; commondir, gitdir and config.worktree read-only", () => {
  const x = mac(PROFILE)
  const { wt } = linked(x)
  const own = realpathSync(gitIn(wt, 'rev-parse', '--absolute-git-dir').trim())
  assert.match(own, /\/\.git\/worktrees\/app-t1$/)
  const cfg = worktreeToml(x, wt)
  assert.ok(cfg.includes(`[permissions.mine.filesystem]\n"${own}" = "write"\n"${own}/commondir" = "read"\n"${own}/gitdir" = "read"\n"${own}/config.worktree" = "read"\n`), cfg)
  assert.equal(worktreeToml(x, wt), cfg, 'a second launch rewrites the same file')
})

test('keel setup codex worktree: no permissions block in the main checkout, without default_permissions or with a built-in profile; an inline-table profile and a name that needs quotes still get one', () => {
  const x = mac(PROFILE)
  assert.doesNotMatch(worktreeToml(x, join(x.home, 'work', 'app')), /permissions/, 'the main checkout itself')
  for (const [name, profile] of [['no profile', 'approval_policy = "on-request"\n'], ['a built-in profile', 'default_permissions = ":workspace"\n']] as const) {
    const y = mac(profile)
    assert.doesNotMatch(worktreeToml(y, linked(y).wt), /permissions/, name)
  }
  const inline = mac(`default_permissions = "mine"\n[permissions.mine]\nfilesystem = { "~/.ssh" = "deny" }\n`)
  assert.match(worktreeToml(inline, linked(inline).wt), /\[permissions\.mine\.filesystem\]\n"[^"]+\/\.git\/worktrees\/app-t1" = "write"/)
  const quoted = mac(`default_permissions = "my profile"\n[permissions."my profile"]\nextends = ":workspace"\n`)
  assert.match(worktreeToml(quoted, linked(quoted).wt), /\[permissions\."my profile"\.filesystem\]\n/)
})

const FREE = `# mine\napproval_policy = "on-request"\ndefault_permissions = "mine"\n\n[permissions.mine]\nextends = ":workspace"\n\n[permissions.mine.network]\nenabled = true\n`

test('doctor codex:auto: git push and gh are named for a profile with deny entries, and not for a deny-free one whose rules allow them', () => {
  const autoLine = (profile: string, rules: string | null) => {
    const x = mac(profile)
    const reg = join(x.home, '.keel', 'config', 'projects.json'), p = JSON.parse(readFileSync(reg, 'utf8'))
    p.projects.app.settings = { agent: 'codex' }
    writeFileSync(reg, JSON.stringify(p))
    if (rules) writeFileSync(join(x.codexHome, 'rules', 'mine.rules'), rules)
    const out = x.run('doctor').stdout
    return out.split('\n').find((l) => l.startsWith('codex:auto\t')) ?? `no codex:auto line in: ${out}`
  }
  const allow = 'prefix_rule(pattern=["git"], decision="allow")\nprefix_rule(pattern=["gh"], decision="allow")\n'
  const deny = autoLine(PROFILE, allow)
  assert.match(deny, /by design, git push, gh pr create, gh pr comment, gh api \(your permission profile has deny entries/, deny)
  const free = autoLine(FREE, allow)
  assert.match(free, /^codex:auto\t/, free)
  assert.match(free, /by design, the commands that write a file to a path/, free)
  assert.doesNotMatch(free, /git push|gh pr/, free)
  const none = autoLine(FREE, null)
  assert.match(none, /by design, git push, gh pr create, gh pr comment, gh api and the commands/, none)
})
