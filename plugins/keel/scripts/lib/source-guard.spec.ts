// Run: node --import tsx --test lib/source-guard.spec.ts
// lib/source-guard.ts: `slack`, `linear` and `grain` (and keel-start-ticket) run
// only where the project names them as a source. The tokens are per Mac, so in
// another project this check, not a written rule, is what keeps a session from
// posting to the wrong workspace. Real git, a throwaway home and config folder.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'
import { planAdd, writeRegistry } from './project.js'
import { OUTSIDE_PROFILE_FLAG, sourceNames, sourceRefusal } from './source-guard.js'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** kar: on the list, its profile names slack and linear. mine: on the list, no profile. other: on the list, a profile with another source. loose: not on the list. */
function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-source-guard-')))
  const home = join(base, 'home')
  const cfg = join(home, '.config', 'keel')
  const file = join(cfg, 'projects.json')
  mkdirSync(cfg, { recursive: true })
  const repo = (name: string, remote?: string) => {
    const dir = join(base, name)
    mkdirSync(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
    if (remote) git(dir, 'remote', 'add', 'origin', remote)
    return dir
  }
  const profile = (name: string, body: Record<string, unknown>) => {
    const dir = join(base, 'profiles', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'profile.json'), JSON.stringify(body))
    return dir
  }
  const kar = repo('kar', 'git@github.com:acme/kar.git')
  const mine = repo('mine')
  const other = repo('other', 'git@github.com:acme/other.git')
  const loose = repo('loose', 'git@github.com:acme/kar.git')
  for (const dir of [kar, mine, other]) writeRegistry(planAdd(dir, { file, home }).registry, file)
  // kar switches on the plugins of the sources it names (linear and slack count only while they are on).
  mkdirSync(join(kar, '.claude'), { recursive: true })
  writeFileSync(join(kar, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-slack@keel': true, 'keel-linear@keel': true } }))
  const karProfile = profile('ks-kar', {
    project: { remotes: ['github.com/acme/kar'] },
    sources: [{ name: 'slack', use: 'chat', can: ['context'] }, 'linear'],
  })
  const otherProfile = profile('ks-other', {
    project: { remotes: ['github.com/acme/other'] },
    sources: [{ name: 'teams', use: 'another chat tool', can: ['context'] }],
  })
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    KEEL_CONFIG_DIR: cfg,
    KEEL_PROFILE_PATH: `${karProfile}:${otherProfile}`,
    KSC_LEGACY_FILES: '',
    KEEL_SECURITY_BIN: '/usr/bin/false',
  }
  /** Runs a CLI's source as its wrapper does, from `cwd`. */
  // A script of keel's scripts/, or `guard:<source>`: lib/guard-fixture.ts standing in for that source's CLI.
  const cli = (script: string, cwd: string, args: string[]) => {
    const guard = script.startsWith('guard:') ? script.slice('guard:'.length) : null
    const r = spawnSync(
      'node',
      ['--import', join(SCRIPTS_DIR, 'node_modules', 'tsx', 'dist', 'loader.mjs'), join(SCRIPTS_DIR, guard ? 'lib/guard-fixture.ts' : script), ...args],
      { cwd: SCRIPTS_DIR, env: { ...env, KEEL_ORIGINAL_DIR: cwd, ...(guard ? { GUARD_SOURCE: guard } : {}) }, encoding: 'utf8', timeout: 60_000 },
    )
    return { status: r.status, out: r.stdout, err: r.stderr }
  }
  return { base, home, file, kar, mine, other, loose, karProfile, env, opts: { file, home, env }, cli }
}

test('sourceNames: a name, or an entry with a name', () => {
  assert.deepEqual(sourceNames(['linear', { name: 'slack', use: 'x' }, { backlog: 'docs/b.md' }, 7, null]), ['linear', 'slack'])
  assert.deepEqual(sourceNames(undefined), [])
})

test('sourceRefusal: only what the project names; anything outside the list', () => {
  const f = fixture()
  // The project's profile names it.
  assert.equal(sourceRefusal('slack', f.kar, f.opts), null)
  assert.equal(sourceRefusal('linear', f.kar, f.opts), null)
  assert.match(sourceRefusal('grain', f.kar, f.opts) ?? '', /does not use grain\. Its sources are: its backlog file, what you say, slack, linear\./)
  // A worktree of it is the same project.
  git(f.kar, 'worktree', 'add', '-q', '-b', 'wt', join(f.base, 'kar-wt'))
  assert.equal(sourceRefusal('slack', join(f.base, 'kar-wt'), f.opts), null)
  // Named, but its plugin is not switched on in the project: not a source.
  writeFileSync(join(f.kar, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-linear@keel': true } }))
  assert.match(sourceRefusal('slack', f.kar, f.opts) ?? '', /names slack in its profile, but the keel-slack plugin is not switched on there/)
  assert.match(sourceRefusal('grain', f.kar, f.opts) ?? '', /does not use grain\. Its sources are: its backlog file, what you say, linear\./)
  assert.equal(sourceRefusal('linear', f.kar, f.opts), null)
  writeFileSync(join(f.kar, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-slack@keel': true, 'keel-linear@keel': true } }))
  // On the list with no profile, and with a profile that names other sources.
  for (const dir of [f.mine, f.other]) {
    for (const source of ['slack', 'linear', 'grain']) {
      const refusal = sourceRefusal(source, dir, f.opts)
      assert.match(refusal ?? '', new RegExp(`does not use ${source}`), `${source} in ${dir}`)
      assert.match(refusal ?? '', new RegExp(OUTSIDE_PROFILE_FLAG))
    }
  }
  assert.match(sourceRefusal('slack', f.other, f.opts) ?? '', /what you say, teams\./)
  // Not on the list (even with a remote some profile names), and not a repository: as before.
  for (const dir of [f.loose, f.base]) {
    for (const source of ['slack', 'linear', 'grain']) assert.equal(sourceRefusal(source, dir, f.opts), null)
  }
  // A list that cannot be read does not block a tool.
  writeFileSync(f.file, '{ not json')
  assert.equal(sourceRefusal('slack', f.mine, f.opts), null)
})

test('the CLIs refuse before they do anything, in a project that does not name them', () => {
  const f = fixture()
  for (const [script, source, args] of [
    ['guard:slack', 'slack', ['message', 'send', 'C0123456789', 'hello']],
    ['guard:linear', 'linear', ['issue', 'get', 'ABC-1']],
    ['guard:grain', 'grain', ['recording', 'list']],
    ['keel-start-ticket.ts', 'linear', ['ABC-1', '--no-launch']],
  ] as const) {
    const refused = f.cli(script, f.mine, [...args])
    assert.equal(refused.status, 2, `${script}: ${refused.err}`)
    assert.match(refused.err, new RegExp(`^${source}: this project \\(mine-[a-z0-9]+\\) does not use ${source}\\.`))
    assert.equal(refused.out, '')
    // Help is always there.
    assert.doesNotMatch(f.cli(script, f.mine, ['--help']).err, /does not use/)
  }
})

test('the CLIs run where the project names them, outside the list, and with the flag', () => {
  const f = fixture()
  // Past the guard the stand-in exits 3: the guard let the command through.
  const passed = (r: { status: number | null; out: string; err: string }) => {
    assert.doesNotMatch(r.err + r.out, /does not use/)
    assert.notEqual(r.status, 2, r.err)
  }
  passed(f.cli('guard:slack', f.kar, ['channel', 'list']))
  passed(f.cli('guard:linear', f.kar, ['issue', 'get', 'ABC-1']))
  passed(f.cli('guard:slack', f.loose, ['channel', 'list']))
  passed(f.cli('guard:slack', f.base, ['channel', 'list']))
  // A deliberate one-off; the flag is taken out before the CLI reads its arguments.
  const once = f.cli('guard:slack', f.mine, ['channel', 'list', OUTSIDE_PROFILE_FLAG])
  passed(once)
  assert.doesNotMatch(once.err, /unknown option/)
})
