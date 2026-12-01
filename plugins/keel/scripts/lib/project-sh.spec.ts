// Run: node --import tsx --test lib/project-sh.spec.ts
// lib/project.sh is the hooks' copy of "is this folder in a project on the list"
// (jq and one git call, no node). These tests pin three things:
//   1. it answers exactly as resolveProject in lib/project.ts does, over the
//      same folders, so the two cannot drift;
//   2. the checkout named by KEEL_PROJECT_ROOT_PATH comes onto the list once, by
//      itself, and only that one;
//   3. each script that was switched to the list: the ones with nothing of one
//      project in them run in any project on it, and the ones that run a
//      project's own commands take them from its profile (profile.json in a
//      profile plugin) and do nothing for a project without one;
//   4. the profile lookup itself, against findProfile in lib/profile.ts.
// Every case uses real git in a throwaway folder, a throwaway HOME and config
// folder, and an environment with nothing of this Mac's Keel setup in it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import yaml from 'yaml'

import { SCRIPTS_DIR } from './env.js'
import { profileFor } from './profile.js'
import { planAdd, planSetProfile, readRegistry, resolveProject, writeRegistry, type Registry } from './project.js'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function fixture() {
  // realpath: git reports physical paths (macOS /tmp is a symlink)
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-project-sh-')))
  const home = join(base, 'home')
  const cfg = join(home, '.config', 'keel')
  const file = join(cfg, 'projects.json')
  mkdirSync(cfg, { recursive: true })
  const profileDirs: string[] = []
  // keel-board, unless a test brings its own stub: one that cannot answer. Without it
  // keel-root would find this clone's real plugins/keel-board beside the scripts.
  const noFlow = join(base, 'keel-board-none')
  mkdirSync(join(noFlow, 'bin'), { recursive: true })
  writeFileSync(join(noFlow, 'bin', 'keel-board'), `#!/bin/bash\necho "keel-board: not set up here" >&2\nexit 2\n`, { mode: 0o755 })
  const f = {
    base,
    home,
    cfg,
    file,
    /** The environment every script runs in: nothing of this Mac's Keel setup. */
    env(more: Record<string, string> = {}): Record<string, string> {
      return {
        PATH: process.env.PATH ?? '',
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        KEEL_CONFIG_DIR: cfg,
        KEEL_PROFILE_PATH: profileDirs.join(':'),
        KSC_LEGACY_FILES: '',
        KEEL_SECURITY_BIN: '/usr/bin/false',
        KEEL_ROOT_KEEL_BOARD: noFlow,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
        ...more,
      }
    },
    /** A repository with one commit; `remote` becomes its origin. */
    repo(rel: string, remote?: string) {
      const dir = join(base, rel)
      mkdirSync(dir, { recursive: true })
      git(dir, 'init', '-q', '-b', 'main')
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
      if (remote) git(dir, 'remote', 'add', 'origin', remote)
      return dir
    },
    /** A profile plugin folder with this profile.json, seen through KEEL_PROFILE_PATH. */
    profile(name: string, body: Record<string, unknown>) {
      const dir = join(base, 'profiles', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'profile.json'), JSON.stringify(body, null, 2))
      profileDirs.push(dir)
      return dir
    },
    /** What lib/profile.ts is given, to look where the scripts look. */
    profileOpts() {
      return { file, home, env: f.env() }
    },
    worktree(repo: string, rel: string) {
      const dir = join(base, rel)
      git(repo, 'worktree', 'add', '-q', '-b', rel.replace(/\W+/g, '-'), dir)
      return dir
    },
    /** `keel-project add`, as after the person's yes. */
    add(dir: string) {
      const r = planAdd(dir, { file, home })
      writeRegistry(r.registry, file)
      return r.project
    },
    /** The registry id of the project this folder is in. */
    id(dir: string) {
      return resolveProject(dir, { file, home })!.project.id
    },
    /** Mark the one-time import as done, so a test about something else never triggers it. */
    imported() {
      const reg = readRegistry(file)
      reg.legacyImported = '2026-11-28T10:00:00.000Z'
      writeRegistry(reg, file)
    },
    /** Runs bash with lib/keel-config.sh and lib/project.sh sourced. */
    sh(script: string, opts: { cwd?: string; env?: Record<string, string> } = {}) {
      const r = spawnSync(
        '/bin/bash',
        ['-c', `. "${SCRIPTS_DIR}/lib/keel-config.sh"; . "${SCRIPTS_DIR}/lib/project.sh"; ${script}`],
        { cwd: opts.cwd ?? base, env: f.env(opts.env), encoding: 'utf8', timeout: 60_000 },
      )
      return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
    },
    /** Runs one of the scripts in scripts/. */
    run(name: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}) {
      const r = spawnSync(join(SCRIPTS_DIR, name), args, {
        cwd: opts.cwd ?? base,
        env: f.env(opts.env),
        input: opts.input ?? '',
        encoding: 'utf8',
        timeout: 120_000,
      })
      return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
    },
  }
  return f
}

/** A ticket workflow in `checkout`, owned by it, as keel-start-ticket writes one. */
function workflow(checkout: string, id: string) {
  const dir = join(checkout, 'workflow', 'tester', 'tickets', id.toLowerCase())
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'state.yaml'),
    [
      'ticket:',
      `  identifier: ${id}`,
      `  url: https://linear.app/acme/issue/${id}`,
      '  name: A thing to do',
      '  whoami:',
      '    username: tester',
      `worktree_dir: "${checkout}"`,
      'phases:',
      '  - number: 1',
      '    status: IN_PROGRESS',
      '',
    ].join('\n'),
  )
  return dir
}

// ── 1. the shell check and the TypeScript resolver agree ────────────────────

test('ksp_project_root answers as resolveProject does, for every kind of folder', () => {
  const f = fixture()
  const one = f.repo('one')
  const oneWt = f.worktree(one, 'one-wt')
  mkdirSync(join(one, 'src', 'deep'), { recursive: true })
  mkdirSync(join(oneWt, 'src'), { recursive: true })
  const two = f.repo('home/two') // under the home folder: stored as ~/two
  const unlisted = f.repo('unlisted')
  const unlistedWt = f.worktree(unlisted, 'unlisted-wt')
  const plain = join(f.base, 'plain')
  mkdirSync(plain)
  // A project whose folder is reached through a symlink, and stored that way.
  const real = f.repo('real')
  const link = join(f.base, 'link')
  symlinkSync(real, link)
  // A repository whose git dir is somewhere else, and a bare one.
  const sep = join(f.base, 'sep')
  mkdirSync(sep)
  git(f.base, 'init', '-q', '-b', 'main', `--separate-git-dir=${join(f.base, 'sep-git')}`, sep)
  git(sep, 'commit', '-q', '--allow-empty', '-m', 'first')
  const bare = join(f.base, 'bare.git')
  git(f.base, 'init', '-q', '--bare', bare)

  f.add(one)
  const twoEntry = f.add(two)
  f.add(sep)
  assert.deepEqual(twoEntry.roots, ['~/two'])
  const reg = readRegistry(f.file)
  const linked = planAdd(real, { file: f.file, home: f.home }).project
  linked.roots = [link]
  reg.projects[linked.id] = linked
  writeRegistry(reg, f.file)
  f.imported()

  const cases: [string, string | null][] = [
    [one, one],
    [join(one, 'src', 'deep'), one],
    [oneWt, one],
    [join(oneWt, 'src'), one],
    [two, two],
    [real, real],
    [link, real],
    [sep, sep],
    [unlisted, null],
    [unlistedWt, null],
    [plain, null],
    [bare, null],
    [f.base, null],
    [join(f.base, 'not-there'), null],
  ]
  for (const [folder, want] of cases) {
    const ts = resolveProject(folder, { file: f.file, home: f.home })?.root ?? null
    const sh = f.sh(`ksp_project_root "${folder}"`)
    assert.equal(ts, want, `resolveProject(${folder})`)
    assert.equal(sh.status === 0 ? sh.out : null, want, `ksp_project_root ${folder}`)
    assert.equal(sh.status, want ? 0 : 1)
  }
})

test('ksp_project_root: no list, an empty list and a broken list all mean "not a project"', () => {
  const f = fixture()
  const one = f.repo('one')
  assert.equal(f.sh(`ksp_project_root "${one}"`).status, 1)
  writeFileSync(f.file, JSON.stringify({ v: 1, projects: {} }))
  assert.equal(f.sh(`ksp_project_root "${one}"`).status, 1)
  assert.equal(f.sh('ksp_any_project').status, 1)
  writeFileSync(f.file, '{ not json')
  assert.equal(f.sh(`ksp_project_root "${one}"`).status, 1)
  writeFileSync(f.file, JSON.stringify({ v: 2, projects: { x: { roots: [one] } } }))
  assert.equal(f.sh(`ksp_project_root "${one}"`).status, 1, 'another format version is not read')
})

// ── 2. the one-time import of the KEEL_PROJECT_ROOT_PATH checkout ─────────────

test('import: the configured checkout comes onto the list by itself, once', () => {
  const f = fixture()
  const kar = f.repo('kar')
  git(kar, 'remote', 'add', 'origin', 'git@github.com:Acme/Kar.git')
  const wt = f.worktree(kar, 'kar-wt')
  const env = { KEEL_PROJECT_ROOT_PATH: kar }

  assert.equal(existsSync(f.file), false)
  const first = f.sh(`ksp_project_root "${wt}"`, { env })
  assert.equal(first.out, kar, 'the first check imports, then answers')
  const reg = readRegistry(f.file)
  const [p] = Object.values(reg.projects)
  assert.equal(Object.keys(reg.projects).length, 1)
  assert.deepEqual(p.roots, [kar])
  assert.deepEqual(p.remotes, ['github.com/acme/kar'])
  assert.equal(p.board, true)
  assert.equal(p.backup, true)
  assert.ok(reg.legacyImported, 'the list is marked')

  // Removed by the person: it stays removed.
  const gone: Registry = { ...reg, projects: {} }
  writeRegistry(gone, f.file)
  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).status, 1)
  assert.deepEqual(readRegistry(f.file).projects, {})
})

test('import: a project added by hand first does not keep the configured checkout out', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const mine = f.repo('mine')
  f.add(mine)
  const r = f.sh(`ksp_project_root "${kar}"`, { env: { KEEL_PROJECT_ROOT_PATH: kar } })
  assert.equal(r.out, kar)
  const roots = Object.values(readRegistry(f.file).projects).flatMap((p) => p.roots)
  assert.deepEqual(roots.sort(), [kar, mine].sort())
})

test('import: nothing configured, or a folder that is no repository, writes nothing', () => {
  const f = fixture()
  const one = f.repo('one')
  assert.equal(f.sh(`ksp_project_root "${one}"`).status, 1)
  assert.equal(existsSync(f.file), false)
  const plain = join(f.base, 'plain')
  mkdirSync(plain)
  assert.equal(f.sh(`ksp_project_root "${one}"`, { env: { KEEL_PROJECT_ROOT_PATH: plain } }).status, 1)
  assert.equal(existsSync(f.file), false, 'no list and no mark: tried again next time')
})

test('import: only the checkout named by KEEL_PROJECT_ROOT_PATH, never the folder being asked about', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const other = f.repo('other')
  assert.equal(f.sh(`ksp_project_root "${other}"`, { env: { KEEL_PROJECT_ROOT_PATH: kar } }).status, 1)
  const roots = Object.values(readRegistry(f.file).projects).flatMap((p) => p.roots)
  assert.deepEqual(roots, [kar])
})

test('import: an attempt that cannot succeed is not repeated by every hook', () => {
  const f = fixture()
  const kar = join(f.base, 'kar')
  mkdirSync(kar) // named by the old setting, but no repository yet
  const env = { KEEL_PROJECT_ROOT_PATH: kar }
  const stamp = join(f.cfg, 'projects.import-failed')

  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).status, 1)
  assert.match(readFileSync(stamp, 'utf8'), /Not inside a git repository/)

  // It becomes a repository: a hook's check does not try again, session start and setup do.
  git(kar, 'init', '-q', '-b', 'main')
  git(kar, 'commit', '-q', '--allow-empty', '-m', 'first')
  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).status, 1)
  assert.equal(existsSync(f.file), false)
  assert.equal(f.sh('ksp_import_legacy force', { env }).status, 0)
  assert.equal(existsSync(stamp), false)
  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).out, kar)

  // A list that cannot be read is left alone: no import, nothing written over it.
  writeFileSync(f.file, '{ not json')
  assert.equal(f.sh('ksp_import_legacy force', { env }).status, 1)
  assert.equal(readFileSync(f.file, 'utf8'), '{ not json')
  assert.equal(existsSync(stamp), false)
})

// ── 3. the profile ───────────────────────────────────────────────────────────

test('ksp_profile_file answers as profileFor does: the profile that names one of the project\'s remotes', () => {
  const f = fixture()
  const kar = f.repo('kar', 'git@github.com:Acme/Kar.git')
  const karWt = f.worktree(kar, 'kar-wt')
  const mine = f.repo('mine', 'https://github.com/me/mine.git')
  const noRemote = f.repo('no-remote')
  const unlisted = f.repo('unlisted', 'git@github.com:acme/kar.git') // the same remote, never added
  f.add(kar)
  f.add(mine)
  f.add(noRemote)
  f.imported()
  f.profile('other', { name: 'Other', project: { remotes: ['github.com/someone/else'] } })
  const karProfile = f.profile('ks-kar', { name: 'Kar', project: { remotes: ['GitHub.com/acme/kar'] }, rules: ['r.md'] })
  f.profile('later', { name: 'Later', project: { remotes: ['github.com/acme/kar'] } }) // the first match wins

  const cases: [string, string | null][] = [
    [kar, join(karProfile, 'profile.json')],
    [karWt, join(karProfile, 'profile.json')],
    [mine, null],
    [noRemote, null],
    [unlisted, null],
    [f.base, null],
  ]
  for (const [folder, want] of cases) {
    const sh = f.sh(`ksp_profile_file "${folder}"`)
    assert.equal(sh.status === 0 ? sh.out : null, want, `ksp_profile_file ${folder}`)
    assert.equal(profileFor(folder, f.profileOpts())?.file ?? null, want, `profileFor(${folder})`)
  }
  assert.equal(f.sh(`ksp_profile_dir "${karWt}"`).out, karProfile)
  assert.equal(f.sh(`ksp_profile_get '.name' "${kar}"`).out, 'Kar')
  assert.equal(f.sh(`ksp_profile_get '.rules' "${kar}"`).out, '["r.md"]')
  assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${kar}"`).status, 1, 'what the profile does not say')
  assert.equal(f.sh(`ksp_has_profile "${mine}"`).status, 1)
})

test('a profile plugin in any known marketplace\'s copy is found (KarmaSuite\'s is in marketplace karmasuite, not keel)', () => {
  const f = fixture()
  const kar = f.repo('kar', 'git@github.com:acme/kar-mkt.git')
  f.add(kar)
  f.imported()
  const keelCopy = join(f.base, 'mkt-keel')
  const otherCopy = join(f.base, 'mkt-karmasuite')
  const profileDir = join(otherCopy, 'plugins', 'ks-kar-mkt')
  mkdirSync(join(keelCopy, 'plugins', 'keel'), { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'profile.json'), JSON.stringify({ name: 'From a marketplace', project: { remotes: ['github.com/acme/kar-mkt'] } }))
  mkdirSync(join(f.home, '.claude', 'plugins'), { recursive: true })
  writeFileSync(
    join(f.home, '.claude', 'plugins', 'known_marketplaces.json'),
    JSON.stringify({
      keel: { source: { source: 'github', repo: 'x/keel' }, installLocation: keelCopy },
      karmasuite: { source: { source: 'directory', path: otherCopy }, installLocation: otherCopy },
    }),
  )
  assert.equal(f.sh(`ksp_profile_file "${kar}"`).out, join(profileDir, 'profile.json'))
  assert.equal(profileFor(kar, f.profileOpts())?.file, join(profileDir, 'profile.json'))
})

test('a profile given by hand wins over the remotes, and works for a project with no remote', () => {
  const f = fixture()
  const kar = f.repo('kar', 'git@github.com:acme/kar.git')
  const noRemote = f.repo('no-remote')
  f.add(kar)
  f.add(noRemote)
  f.imported()
  const byRemote = f.profile('ks-kar', { name: 'By remote', project: { remotes: ['github.com/acme/kar'] } })
  // Kept outside the project and outside KEEL_PROFILE_PATH: found only through the list.
  const own = join(f.base, 'my-profile')
  mkdirSync(own)
  writeFileSync(join(own, 'profile.json'), JSON.stringify({ name: 'By hand' }))

  for (const repo of [kar, noRemote]) {
    writeRegistry(planSetProfile(repo, own, { file: f.file, home: f.home }).registry, f.file)
    assert.equal(f.sh(`ksp_profile_file "${repo}"`).out, join(own, 'profile.json'))
    assert.equal(profileFor(repo, f.profileOpts())?.profile.name, 'By hand')
  }
  // Taken away again: back to the remotes.
  writeRegistry(planSetProfile(kar, null, { file: f.file, home: f.home }).registry, f.file)
  assert.equal(f.sh(`ksp_profile_dir "${kar}"`).out, byRemote)
  // The folder is gone: no profile, not a silent fall back to another one.
  writeRegistry(planSetProfile(kar, own, { file: f.file, home: f.home }).registry, f.file)
  writeFileSync(join(own, 'profile.json'), 'not json')
  assert.equal(profileFor(kar, f.profileOpts()), null)
})

test('a profile is never read from the project itself', () => {
  const f = fixture()
  const kar = f.repo('kar', 'git@github.com:acme/kar.git')
  const wt = f.worktree(kar, 'kar-wt')
  f.add(kar)
  f.imported()
  // A cloned repository that brings its own profile.json, naming its own remote.
  const hostile = { project: { remotes: ['github.com/acme/kar'] }, worktree: { setup: ['touch PWNED'], before: ['touch PWNED'] } }
  for (const dir of [kar, wt]) {
    writeFileSync(join(dir, 'profile.json'), JSON.stringify(hostile))
    mkdirSync(join(dir, 'inner'))
    writeFileSync(join(dir, 'inner', 'profile.json'), JSON.stringify(hostile))
  }
  // Even when something points the lookup at it.
  const env = { KEEL_PROFILE_PATH: `${kar}:${join(kar, 'inner')}` }
  for (const dir of [kar, wt]) {
    assert.equal(f.sh(`ksp_profile_file "${dir}"`, { env }).status, 1)
    assert.equal(profileFor(dir, { ...f.profileOpts(), env: f.env(env) }), null)
    assert.equal(f.sh(`ksp_profile_get '.worktree.setup' "${dir}"`, { env }).status, 1)
    assert.equal(existsSync(join(dir, 'PWNED')), false)
  }
  // Nor can one be given by hand from inside the project.
  for (const inside of [kar, join(kar, 'inner')]) {
    assert.throws(() => planSetProfile(kar, inside, { file: f.file, home: f.home }), /cannot be kept inside the project/)
  }
  // A list edited by hand to point there is not followed either.
  const reg = readRegistry(f.file)
  Object.values(reg.projects)[0].profile = join(kar, 'inner')
  writeRegistry(reg, f.file)
  assert.equal(f.sh(`ksp_profile_file "${kar}"`).status, 1)
  assert.equal(profileFor(kar, f.profileOpts()), null)
})

test('project-context: what the status line and the pane ask, without a node start', () => {
  const f = fixture()
  const kar = f.repo('kar', 'git@github.com:acme/kar.git')
  const wt = f.worktree(kar, 'kar-wt')
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  const karId = f.add(kar).id
  const mineId = f.add(mine).id
  f.imported()
  f.profile('ks-kar', {
    project: { remotes: ['github.com/acme/kar'] },
    sources: ['linear', { name: 'slack', use: 'chat', can: ['context'] }, { backlog: 'docs/b.md' }],
  })
  const context = (cwd: string) => JSON.parse(f.run('project-context', [], { cwd }).out)
  assert.deepEqual(context(kar), { listed: true, id: karId, root: kar, sources: ['linear', 'slack'] })
  assert.deepEqual(context(wt), { listed: true, id: karId, root: kar, sources: ['linear', 'slack'] })
  assert.deepEqual(context(mine), { listed: true, id: mineId, root: mine, sources: [] }, 'on the list, no profile: no sources')
  assert.deepEqual(context(unlisted), { listed: false })
  assert.deepEqual(context(f.base), { listed: false })
})

test('the KarmaSuite profile beside this plugin is found for a KarmaSuite checkout, and is well formed', () => {
  const f = fixture()
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  f.add(kar)
  f.imported()
  const found = profileFor(kar, f.profileOpts())
  assert.equal(found?.dir, resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite'))
  assert.equal(f.sh(`ksp_profile_dir "${kar}"`).out, found?.dir)
  const p = found!.profile
  assert.equal(p.worktree?.dir, '../karmasuite-worktree')
  assert.equal(p.worktree?.ticket_names, true)
  assert.equal((p as Record<string, unknown>).quality, undefined, 'format and lint are the plugin\'s own hooks, not profile entries')
  // Everything the profile names inside its own plugin is there.
  for (const rules of p.rules ?? []) assert.ok(existsSync(join(found!.dir, rules)), rules)
  const own = JSON.stringify(p).match(/\$KEEL_PROFILE_DIR\/[\w./-]+/g) ?? []
  assert.ok(own.length >= 2)
  for (const ref of own) assert.ok(existsSync(ref.replace('$KEEL_PROFILE_DIR', found!.dir)), ref)
})

// ── 4. the scripts that follow the list ─────────────────────────────────────

test('time-log.sh: logs in a project on the list, and nowhere else', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  workflow(mine, 'ABC-1')
  workflow(unlisted, 'ABC-2')
  const id = f.add(mine).id
  f.imported()
  const time = join(f.base, 'time')
  const env = { KEEL_TIME_DIR: time }
  const event = (cwd: string, name: string, session: string) =>
    f.run('time-log.sh', [], { cwd, env, input: JSON.stringify({ session_id: session, hook_event_name: name, cwd }) })

  assert.equal(event(mine, 'SessionStart', 's1').status, 0)
  assert.equal(event(mine, 'PostToolUse', 's1').status, 0)
  // <dir>/<project id>/<unit>.jsonl
  const log = join(time, id, 'ABC-1.jsonl')
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[1]).event, 'PostToolUse')
  assert.equal(existsSync(join(time, 'ABC-1.jsonl')), false, 'nothing is written at the old place')

  assert.equal(event(unlisted, 'SessionStart', 's2').status, 0)
  assert.equal(event(unlisted, 'PostToolUse', 's2').status, 0)
  assert.equal(existsSync(join(time, 'ABC-2.jsonl')), false)
  assert.deepEqual(readdirSync(join(time)).filter((n) => !n.startsWith('.')), [id])

  // Taken off the list: the next prompt stops the log.
  writeRegistry({ ...readRegistry(f.file), projects: {} }, f.file)
  event(mine, 'UserPromptSubmit', 's1')
  event(mine, 'PostToolUse', 's1')
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2)
})

test('time-log.sh: a log from before projects moves into the project folder and never over one', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const other = f.repo('other')
  workflow(mine, 'ABC-1')
  workflow(other, 'ABC-1')
  const id = f.add(mine).id
  const otherId = f.add(other).id
  f.imported()
  const time = join(f.base, 'time')
  mkdirSync(time)
  const old = join(time, 'ABC-1.jsonl')
  writeFileSync(old, '{"ts":1,"event":"Stop"}\n')
  const inode = statSync(old).ino
  const event = (cwd: string, name: string, session: string) =>
    f.run('time-log.sh', [], { cwd, env: { KEEL_TIME_DIR: time }, input: JSON.stringify({ session_id: session, hook_event_name: name, cwd }) })

  // The first project that writes for the unit takes the old log, with its history.
  assert.equal(event(mine, 'SessionStart', 's1').status, 0)
  const moved = join(time, id, 'ABC-1.jsonl')
  assert.equal(existsSync(old), false)
  const lines = readFileSync(moved, 'utf8').trim().split('\n')
  assert.deepEqual(lines.map((l) => JSON.parse(l).event), ['Stop', 'SessionStart'])
  assert.equal(statSync(moved).ino, inode, 'moved (mv keeps the mtime until the event is appended), not copied')

  // A second project with the same unit name starts its own file; nothing is moved over anything.
  assert.equal(event(other, 'SessionStart', 's2').status, 0)
  assert.equal(readFileSync(join(time, otherId, 'ABC-1.jsonl'), 'utf8').trim().split('\n').length, 1)
  assert.equal(readFileSync(moved, 'utf8').trim().split('\n').length, 2)

  // An old file next to an existing new one stays where it is.
  writeFileSync(old, '{"ts":2,"event":"Stop"}\n')
  assert.equal(event(mine, 'PostToolUse', 's1').status, 0)
  assert.equal(readFileSync(old, 'utf8'), '{"ts":2,"event":"Stop"}\n')
  assert.equal(readFileSync(moved, 'utf8').trim().split('\n').length, 3)
})

test('time-log.sh: a session whose cache line was written before projects gets its project id once', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const wf = workflow(mine, 'ABC-1')
  const id = f.add(mine).id
  f.imported()
  const time = join(f.base, 'time')
  mkdirSync(join(time, '.sessions'), { recursive: true })
  writeFileSync(join(time, '.sessions', 's1'), `ABC-1\t${join(wf, 'state.yaml')}\n`)
  const r = f.run('time-log.sh', [], { cwd: mine, env: { KEEL_TIME_DIR: time }, input: JSON.stringify({ session_id: 's1', hook_event_name: 'PostToolUse', cwd: mine }) })
  assert.equal(r.status, 0)
  assert.equal(readFileSync(join(time, id, 'ABC-1.jsonl'), 'utf8').trim().split('\n').length, 1)
  assert.equal(readFileSync(join(time, '.sessions', 's1'), 'utf8').trim().split('\t')[2], id)
})

test('time-log.sh: a cached project id the list no longer has is looked up again', () => {
  const f = fixture()
  const mine = f.repo('mine', 'git@github.com:me/mine.git')
  const wf = workflow(mine, 'ABC-1')
  const id = f.add(mine).id
  f.imported()
  const time = join(f.base, 'time')
  const env = { KEEL_TIME_DIR: time }
  const event = (name: string, session = 's1') =>
    f.run('time-log.sh', [], { cwd: mine, env, input: JSON.stringify({ session_id: session, hook_event_name: name, cwd: mine }) })
  assert.equal(event('SessionStart').status, 0)
  assert.equal(readFileSync(join(time, '.sessions', 's1'), 'utf8').trim().split('\t')[2], id)

  // reid by hand (the registry only; the cache line is left on the old id): the next
  // event of the running session writes under the new id, not a folder for the old one.
  assert.equal(f.run('keel-project', ['reid', id, 'shared-id'], { cwd: mine, env: { KEEL_TIME_DIR: join(f.base, 'other-time') } }).status, 0)
  assert.equal(event('PostToolUse').status, 0)
  assert.equal(existsSync(join(time, id)), true, 'the old folder (made by the first event) is not written again')
  assert.equal(readFileSync(join(time, id, 'ABC-1.jsonl'), 'utf8').trim().split('\n').length, 1)
  assert.equal(readFileSync(join(time, 'shared-id', 'ABC-1.jsonl'), 'utf8').trim().split('\n').length, 1)
  assert.equal(readFileSync(join(time, '.sessions', 's1'), 'utf8').trim().split('\t')[2], 'shared-id')
  assert.equal(readFileSync(join(time, '.sessions', 's1'), 'utf8').trim().split('\t')[1], join(wf, 'state.yaml'))

  // The project is gone from the list altogether: the cache goes, nothing is logged.
  writeRegistry({ ...readRegistry(f.file), projects: {} }, f.file)
  assert.equal(event('PostToolUse').status, 0)
  assert.equal(existsSync(join(time, '.sessions', 's1')), false)
  assert.equal(readFileSync(join(time, 'shared-id', 'ABC-1.jsonl'), 'utf8').trim().split('\n').length, 1)

  // A list that cannot be read changes nothing for a session already logging.
  const g = fixture()
  const own = g.repo('own')
  workflow(own, 'ABC-9')
  const gid = g.add(own).id
  g.imported()
  const t2 = join(g.base, 'time')
  const ev2 = (name: string) =>
    g.run('time-log.sh', [], { cwd: own, env: { KEEL_TIME_DIR: t2 }, input: JSON.stringify({ session_id: 's1', hook_event_name: name, cwd: own }) })
  ev2('SessionStart')
  writeFileSync(g.file, '{ not json')
  ev2('PostToolUse')
  assert.equal(readFileSync(join(t2, gid, 'ABC-9.jsonl'), 'utf8').trim().split('\n').length, 2)
})

test('session-title.sh: names the session in a project on the list, and nowhere else', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  workflow(mine, 'ABC-1')
  workflow(unlisted, 'ABC-2')
  f.add(mine)
  f.imported()
  assert.equal(f.run('session-title.sh', ['--print'], { cwd: mine }).out, 'ABC-1')
  const hook = f.run('session-title.sh', [], { cwd: mine, input: '{}' })
  assert.equal(JSON.parse(hook.out).hookSpecificOutput.sessionTitle, 'ABC-1')
  assert.equal(f.run('session-title.sh', ['--print'], { cwd: unlisted }).out, '')
  assert.equal(f.run('session-title.sh', [], { cwd: unlisted, input: '{}' }).out, '')
})

/** A repository whose workflow/ is ignored, as a project using the workflow has it. */
function workflowRepo(f: ReturnType<typeof fixture>, rel: string) {
  const dir = f.repo(rel)
  writeFileSync(join(dir, '.gitignore'), 'workflow/\n')
  git(dir, 'add', '.gitignore')
  git(dir, 'commit', '-q', '-m', 'ignore workflow')
  return dir
}

test('remove_worktree: runs in the main checkout of any project on the list', () => {
  const f = fixture()
  const mine = workflowRepo(f, 'mine')
  const wt = f.worktree(mine, 'mine-wt')
  const unlisted = f.repo('unlisted')
  const unlistedWt = f.worktree(unlisted, 'unlisted-wt')
  f.add(mine)
  f.imported()

  const outside = f.run('remove_worktree', [unlistedWt], { cwd: unlisted })
  assert.equal(outside.status, 1)
  assert.match(outside.err, /not in a project on this Mac's list/)
  assert.ok(existsSync(unlistedWt))

  const fromWorktree = f.run('remove_worktree', [wt], { cwd: wt })
  assert.equal(fromWorktree.status, 1)
  assert.match(fromWorktree.err, /main checkout/)

  // The worktree's own workflow is copied back to the main checkout, then it goes.
  const state = workflow(wt, 'ABC-1')
  writeFileSync(join(state, 'notes.md'), 'kept\n')
  const done = f.run('remove_worktree', [wt], { cwd: mine })
  assert.equal(done.status, 0, done.err + done.out)
  assert.equal(existsSync(wt), false)
  assert.equal(readFileSync(join(mine, 'workflow', 'tester', 'tickets', 'abc-1', 'notes.md'), 'utf8'), 'kept\n')
})

test('remove_worktree: only a project keel-board follows, with its backup on, is backed up to the cloud', () => {
  const f = fixture()
  // A keel-board that says the backup is on and records what it is asked to archive.
  const bin = join(f.base, 'bin')
  const calls = join(f.base, 'keel-board-calls')
  mkdirSync(bin)
  writeFileSync(join(bin, 'keel-board'), `#!/bin/bash\necho "$*" >> "${calls}"\nexit 0\n`, { mode: 0o755 })
  const kar = workflowRepo(f, 'kar')
  const mine = workflowRepo(f, 'mine')
  const karId = f.add(kar).id
  f.add(mine)
  f.imported()
  // keel-board's daemon follows kar only (tracked.json, in the per-Mac data folder).
  const data = join(f.base, 'flow-data')
  mkdirSync(data)
  writeFileSync(join(data, 'tracked.json'), JSON.stringify({ [join(kar, '.git')]: { id: karId, name: 'kar', root: kar, backup: true } }))
  const env = { KEEL_BOARD_DATA: data, PATH: `${bin}:${process.env.PATH ?? ''}` }
  const remove = (repo: string, name: string, id: string) => {
    const wt = f.worktree(repo, name)
    workflow(wt, id)
    const r = f.run('remove_worktree', [wt], { cwd: repo, env })
    assert.equal(r.status, 0, r.err + r.out)
    assert.equal(existsSync(wt), false)
    return r
  }
  const archived = () =>
    (existsSync(calls) ? readFileSync(calls, 'utf8') : '').split('\n').filter((l) => l.startsWith('archive '))

  // A project on the list that keel-board does not follow: keel-board is never handed its worktree.
  const other = remove(mine, 'mine-wt', 'ABC-1')
  assert.match(other.err + other.out, /not backed up to the cloud/)
  assert.deepEqual(archived(), [])

  // A followed project: backed up, as before. (No KEEL_PROJECT_ROOT_PATH anywhere: the list decides.)
  remove(kar, 'kar-1-x', 'KAR-1')
  assert.equal(archived().length, 1)
  assert.match(archived()[0], /kar-1-x KAR-1$/)

  // The same project with its backup switched off: not backed up.
  const reg = readRegistry(f.file)
  for (const p of Object.values(reg.projects)) p.backup = false
  writeRegistry(reg, f.file)
  remove(kar, 'kar-2-x', 'KAR-2')
  assert.equal(archived().length, 1)

  // keel-board set up but not following it (no tracked.json): not backed up either.
  for (const p of Object.values(reg.projects)) p.backup = true
  writeRegistry(reg, f.file)
  rmSync(join(data, 'tracked.json'))
  remove(kar, 'kar-3-x', 'KAR-3')
  assert.equal(archived().length, 1)
})

test('ksp_project_id and ksp_flow_follows: the list says the project, keel-board\'s tracked.json says it is followed', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const wt = f.worktree(kar, 'kar-wt')
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  const karId = f.add(kar).id
  const mineId = f.add(mine).id
  f.imported()
  const data = join(f.base, 'flow-data')
  const env = { KEEL_BOARD_DATA: data }
  const follows = (dir: string) => f.sh(`ksp_flow_follows "${dir}"`, { env }).status
  assert.equal(f.sh(`ksp_project_id "${kar}"`).out, karId)
  assert.equal(f.sh(`ksp_project_id "${wt}"`).out, karId, 'a worktree is its checkout\'s project')
  assert.equal(f.sh(`ksp_project_id "${mine}"`).out, mineId)
  assert.equal(f.sh(`ksp_project_id "${unlisted}"`).status, 1)
  assert.equal(f.sh(`ksp_project_id "${f.base}"`).status, 1)
  // The same answer as the TypeScript side.
  assert.equal(resolveProject(wt, { file: f.file, home: f.home })?.project.id, karId)

  // No tracked.json: keel-board is not set up (or has not started).
  assert.equal(follows(kar), 1)
  mkdirSync(data)
  writeFileSync(join(data, 'tracked.json'), JSON.stringify({ '/x/.git': { id: karId, name: 'kar', root: kar, backup: true } }))
  assert.equal(follows(kar), 0)
  assert.equal(follows(wt), 0)
  assert.equal(follows(mine), 1, 'listed, but not followed')
  assert.equal(follows(unlisted), 1, 'followed ids matter only for listed projects')
  // The data folder defaults to the per-Mac one under HOME.
  assert.equal(f.sh('ksp_flow_data_dir').out, join(f.home, '.claude', 'plugins', 'data', 'keel-board', 'mac'))
  // A broken file follows nothing.
  writeFileSync(join(data, 'tracked.json'), 'not json')
  assert.equal(follows(kar), 1)
})

// ── 5. the scripts that run a project's own commands: only from its profile ──

/** A project `kar` with a profile, `mine` on the list without one, and a repository that is not on the list. */
function withProfile(profile: Record<string, unknown>) {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  git(kar, 'remote', 'add', 'origin', 'git@github.com:acme/kar.git')
  const mine = workflowRepo(f, 'mine')
  git(mine, 'remote', 'add', 'origin', 'git@github.com:me/mine.git')
  const unlisted = f.repo('unlisted', 'git@github.com:acme/kar.git')
  f.add(kar)
  f.add(mine)
  f.imported()
  const profileDir = f.profile('ks-kar', { name: 'Kar', project: { remotes: ['github.com/acme/kar'] }, ...profile })
  return { f, kar, mine, unlisted, profileDir }
}

test('the workflow plugin has no format, lint or type-check hook of its own', () => {
  const hooks = JSON.parse(readFileSync(join(SCRIPTS_DIR, '..', 'hooks', 'hooks.json'), 'utf8'))
  assert.doesNotMatch(JSON.stringify(hooks), /quality|prettier|eslint/)
  for (const gone of ['quality-files.sh', 'quality-format.sh', 'quality-lint.sh', 'quality-typecheck.sh', 'quality-check.sh']) {
    assert.equal(existsSync(join(SCRIPTS_DIR, gone)), false, gone)
    assert.equal(existsSync(join(SCRIPTS_DIR, '..', 'bin', gone)), false, `bin/${gone}`)
  }
})

test('create-worktree: every project gets a worktree; the folder, copies and setup come from the profile', () => {
  const { f, kar, mine } = withProfile({
    worktree: {
      dir: '../kar-trees',
      before: ['echo "$KEEL_MAIN_DIR" > before-ran'],
      copy: ['apps/www/.env', 'notes', 'not-there'],
      setup: ['echo "$PWD" > setup-ran', 'test -f apps/www/.env'],
    },
  })
  mkdirSync(join(kar, 'apps', 'www'), { recursive: true })
  writeFileSync(join(kar, 'apps', 'www', '.env'), 'SECRET=1\n')
  mkdirSync(join(kar, 'notes'))
  writeFileSync(join(kar, 'notes', 'n.md'), 'n\n')
  writeFileSync(join(kar, '.gitignore'), 'workflow/\napps/\nnotes/\nbefore-ran\nsetup-ran\n.claude/\n')
  git(kar, 'commit', '-q', '-am', 'ignores')
  workflow(kar, 'KAR-1')
  mkdirSync(join(kar, '.claude'))
  writeFileSync(join(kar, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['x'] } }))

  const where = f.run('create-worktree', ['--print-path', 'kar-1-thing'], { cwd: kar })
  assert.equal(where.out, join(f.base, 'kar-trees', 'kar-1-thing'))
  assert.equal(existsSync(where.out), false, '--print-path creates nothing')

  const made = f.run('create-worktree', ['kar-1-thing', '-b', 'me/kar-1-thing'], { cwd: kar })
  assert.equal(made.status, 0, made.err)
  const wt = join(f.base, 'kar-trees', 'kar-1-thing')
  assert.equal(made.out.split('\n').pop(), `WORKTREE_PATH=${wt}`)
  assert.equal(git(wt, 'branch', '--show-current'), 'me/kar-1-thing')
  assert.equal(readFileSync(join(kar, 'before-ran'), 'utf8').trim(), kar)
  assert.equal(readFileSync(join(wt, 'apps', 'www', '.env'), 'utf8'), 'SECRET=1\n')
  assert.ok(existsSync(join(wt, 'notes', 'n.md')))
  assert.ok(existsSync(join(wt, 'workflow', 'tester', 'tickets', 'kar-1', 'state.yaml')))
  assert.equal(readFileSync(join(wt, 'setup-ran'), 'utf8').trim(), wt)
  const settings = JSON.parse(readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf8'))
  assert.deepEqual(settings.permissions, { allow: ['x'] })
  assert.equal(settings.env.CLAUDE_CODE_TASK_LIST_ID, `${f.id(kar)}-me-kar-1-thing`, 'a new worktree: <project id>-<branch with / as ->')

  // No profile: beside the checkout, in <folder>-worktree, with nothing of another project's run.
  workflow(mine, 'ABC-1')
  const plain = f.run('create-worktree', ['abc-1'], { cwd: mine })
  assert.equal(plain.status, 0, plain.err)
  const mineWt = join(f.base, 'mine-worktree', 'abc-1')
  assert.equal(plain.out.split('\n').pop(), `WORKTREE_PATH=${mineWt}`)
  assert.ok(existsSync(join(mineWt, 'workflow', 'tester', 'tickets', 'abc-1', 'state.yaml')))
  assert.equal(existsSync(join(mineWt, 'setup-ran')), false)
  const mineSettings = JSON.parse(readFileSync(join(mineWt, '.claude', 'settings.local.json'), 'utf8'))
  assert.equal(mineSettings.env.CLAUDE_CODE_TASK_LIST_ID, `${f.id(mine)}-abc-1`)
})

test('create-worktree: a setup step that fails stops it, and the worktree and its path stay', () => {
  const { f, kar } = withProfile({ worktree: { setup: ['echo one > one', 'false', 'echo three > three'] } })
  const r = f.run('create-worktree', ['kar-2'], { cwd: kar })
  assert.equal(r.status, 1)
  const wt = join(f.base, 'kar-worktree', 'kar-2')
  assert.match(r.out, new RegExp(`^WORKTREE_PATH=${wt}$`, 'm'))
  assert.match(r.err, /setup step failed: false/)
  assert.ok(existsSync(join(wt, 'one')))
  assert.equal(existsSync(join(wt, 'three')), false)
})

test('worktree-create.sh: the KarmaSuite worktree only where the profile asks for it', () => {
  const { f, kar, mine, unlisted } = withProfile({ worktree: { ticket_names: true } })
  const existing = f.worktree(kar, 'kar-7-some-ticket')
  const create = (cwd: string, name: string) =>
    f.run('worktree-create.sh', [], { cwd, input: JSON.stringify({ name, cwd }) })

  // The ticket's own worktree is found (create-worktree would make one).
  assert.equal(create(kar, 'KAR-7').out, existing)
  // A ticket-like name in a project without that, and in a repository that is not on the list: Claude's default.
  for (const dir of [mine, unlisted]) {
    const r = create(dir, 'ABC-7')
    assert.equal(r.status, 0, r.err)
    assert.equal(r.out, join(dir, '.claude', 'worktrees', 'ABC-7'))
    assert.ok(existsSync(r.out))
  }
  // Any other name is Claude's default everywhere.
  assert.equal(create(kar, 'scratch').out, join(kar, '.claude', 'worktrees', 'scratch'))
})

test("KarmaSuite's deploy scripts live in its plugin, and act on the repository the session is in", () => {
  const f = fixture()
  const scripts = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite', 'scripts')
  const run = (script: string, cwd: string) => {
    const r = spawnSync(join(scripts, script), [], { cwd, env: f.env(), encoding: 'utf8', timeout: 60_000 })
    return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
  }
  // A remote with main and live, and a checkout of it. Nothing about it says "KarmaSuite": the plugin is meant to be
  // switched on in KarmaSuite only, and its scripts do not check where they are.
  const origin = join(f.base, 'origin.git')
  git(f.base, 'init', '-q', '--bare', '-b', 'main', origin)
  const seed = f.repo('seed')
  git(seed, 'push', '-q', origin, 'main', 'main:live')
  git(f.base, 'clone', '-q', origin, join(f.base, 'kar'))
  const kar = join(f.base, 'kar')
  git(kar, 'checkout', '-q', '-b', 'live', 'origin/live')
  git(kar, 'checkout', '-q', 'main')
  git(kar, 'commit', '-q', '--allow-empty', '-m', 'a change to release')
  git(kar, 'push', '-q', 'origin', 'main')
  const sha = git(kar, 'rev-parse', 'HEAD')
  const karWt = f.worktree(kar, 'kar-wt')

  // A folder that is no repository: nothing to act on.
  for (const script of ['pre-deploy.sh', 'deploy.sh']) {
    const r = run(script, f.base)
    assert.equal(r.status, 1)
    assert.match(r.out, /not in a git checkout/)
  }

  // From a worktree: the main checkout is the one acted on.
  const pre = run('pre-deploy.sh', karWt)
  assert.equal(pre.status, 0, pre.err + pre.out)
  assert.ok(pre.out.includes(`[a change to release](https://github.com/karmasuite/karmasuite/commit/${sha})`), pre.out)
  const deploy = run('deploy.sh', karWt)
  assert.equal(deploy.status, 0, deploy.err + deploy.out)
  assert.equal(git(origin, 'rev-parse', 'live'), git(origin, 'rev-parse', 'main'), 'live was pushed')
  assert.equal(git(kar, 'branch', '--show-current'), 'main')

  // The workflow plugin itself has no deploy script or command left.
  for (const gone of ['scripts/deploy.sh', 'scripts/pre-deploy.sh', 'bin/deploy.sh', 'bin/pre-deploy.sh', 'commands/deploy.md']) {
    assert.equal(existsSync(join(SCRIPTS_DIR, '..', gone)), false, gone)
  }
})

// ── 6. session start ────────────────────────────────────────────────────────

function sessionStart(f: ReturnType<typeof fixture>, cwd: string, env: Record<string, string> = {}) {
  const r = f.run('ensure-setup.sh', [], { cwd, env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd }) })
  assert.equal(r.status, 0, r.err)
  return r.out ? (JSON.parse(r.out).hookSpecificOutput.additionalContext as string) : ''
}

test("session start: the Keel rules in a project on the list, a project's own rules from its profile", () => {
  const { f, kar, mine, unlisted, profileDir } = withProfile({
    rules: ['rules/kar.md', '../outside.md', 'rules/missing.md'],
    sources: [{ name: 'linear', use: 'Tickets are in Linear.', can: ['context'] }],
  })
  mkdirSync(join(profileDir, 'rules'))
  writeFileSync(join(profileDir, 'rules', 'kar.md'), '# Kar Rules\nAlways sum with MathUtils.\n')
  writeFileSync(join(f.base, 'profiles', 'outside.md'), 'NOT A RULES FILE OF THE PROFILE\n')
  const karWt = f.worktree(kar, 'kar-wt')

  const inKar = sessionStart(f, karWt)
  assert.match(inKar, /# Keel Plugin Rules/)
  assert.match(inKar, /# Kar Rules\nAlways sum with MathUtils\./)
  assert.doesNotMatch(inKar, /NOT A RULES FILE/, 'only files inside the profile plugin')
  assert.match(inKar, /the Linear key is missing/)
  // A launcher already passed the Keel rules: the project's own are still the hook's to add.
  const launched = sessionStart(f, kar, { KEEL_RULES_APPENDED: '1' })
  assert.doesNotMatch(launched, /# Keel Plugin Rules/)
  assert.match(launched, /# Kar Rules/)

  const inMine = sessionStart(f, mine)
  assert.match(inMine, /# Keel Plugin Rules/)
  assert.doesNotMatch(inMine, /Kar Rules/, 'another project never gets these rules')
  assert.doesNotMatch(inMine, /Linear key/, 'a project that does not use Linear is not asked for its key')
  assert.equal(sessionStart(f, unlisted), '', 'not a project: nothing')
})

test("session start: says when the project's own plugin is not switched on", () => {
  const { f, kar, profileDir } = withProfile({})
  mkdirSync(join(profileDir, '.claude-plugin'))
  writeFileSync(join(profileDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'ks-kar', version: '0.1.0' }))
  mkdirSync(join(kar, '.claude'))
  const settings = (enabled: Record<string, boolean>) =>
    writeFileSync(join(kar, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: enabled }))

  // The workflow plugin is switched on here and the project's own is not: its hooks and skills are missing.
  settings({ 'keel@keel': true })
  const missing = sessionStart(f, kar)
  assert.match(missing, /ks-kar, is not switched on in this folder/)
  assert.match(missing, /claude plugin install --scope local ks-kar@karmasuite/)
  // Both switched on: nothing to say.
  settings({ 'keel@keel': true, 'ks-kar@karmasuite': true })
  assert.doesNotMatch(sessionStart(f, kar), /not switched on/)
  // The workflow plugin loaded another way (no setting to compare with): nothing is claimed.
  settings({})
  assert.doesNotMatch(sessionStart(f, kar), /not switched on/)
})

test('session start: no KarmaSuite text in the Keel rules', () => {
  const rules = readFileSync(join(SCRIPTS_DIR, '..', 'rules', 'keel-rules.md'), 'utf8')
  assert.doesNotMatch(rules, /karmasuite|KAR-|prisma|tRPC|pnpm/i)
  // What is about one tracker or chat tool is said by the project that uses it (its profile's sources and rules).
  assert.doesNotMatch(rules, /\/keel:linear|\/keel:slack|Slack template/i)
})

test('session start: imports the configured checkout; says "run setup" only when the list stays empty', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const elsewhere = f.repo('elsewhere')

  // Nothing configured and no list: the one line, in any folder.
  assert.match(sessionStart(f, elsewhere), /no project on the list yet/)
  assert.equal(existsSync(f.file), false)

  // The first session after the update, started anywhere, brings the checkout over.
  assert.equal(sessionStart(f, elsewhere, { KEEL_PROJECT_ROOT_PATH: kar }), '')
  assert.deepEqual(
    Object.values(readRegistry(f.file).projects).map((p) => p.roots),
    [[kar]],
  )
  assert.match(sessionStart(f, kar, { KEEL_PROJECT_ROOT_PATH: kar }), /# Keel Plugin Rules/)
})

// ── 7. the launcher and the session name ────────────────────────────────────

/** keel-claude with a `claude` that prints its arguments, one per line. */
function launch(f: ReturnType<typeof fixture>, cwd: string, env: Record<string, string>, args: string[] = []) {
  const bin = join(f.base, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nprintf \'%s\\n\' "$@"\n', { mode: 0o755 })
  const r = f.run('keel-claude', args, { cwd, env: { ...env, PATH: `${bin}:${process.env.PATH ?? ''}` } })
  assert.equal(r.status, 0, r.err)
  return r.out.split('\n')
}

test('keel-claude: passes the Keel rules only in a project on the list', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  f.add(mine)
  f.imported()
  assert.ok(launch(f, mine, {}).includes('--append-system-prompt-file'))
  assert.equal(launch(f, unlisted, {}).includes('--append-system-prompt-file'), false)
})

test('keel-claude: --rc never takes the prompt as its name when nothing else is passed', () => {
  const f = fixture()
  const unlisted = f.repo('unlisted')
  // keel enabled the installed way, so no --plugin-dir is added either.
  mkdirSync(join(f.home, '.claude'), { recursive: true })
  writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': true } }))
  const args = launch(f, unlisted, { KEEL_REMOTE_CONTROL: '1' }, ['hello there'])
  assert.deepEqual(args, ['--rc', '--settings', '{}', 'hello there'])
})

test('session name: the label from the per-Mac data folder; the project name once keel-board follows 2+ projects', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const mine = f.repo('mine')
  const spaced = f.repo('spaced')
  const unlisted = f.repo('unlisted')
  const karId = f.add(kar).id
  const mineId = f.add(mine).id
  f.add(spaced)
  f.imported()
  const data = join(f.base, 'flow-data')
  const name = (cwd: string, env: Record<string, string> = { KEEL_BOARD_DATA: data }) =>
    spawnSync(
      '/bin/bash',
      ['-c', `. "${SCRIPTS_DIR}/lib/keel-config.sh"; . "${SCRIPTS_DIR}/lib/peer-name.sh"; ks_peer_name ABC-1`],
      { cwd, env: f.env(env), encoding: 'utf8', timeout: 60_000 },
    ).stdout.trim()
  const device = (count: number, label = 'B') => {
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'device.json'), JSON.stringify({ deviceCount: count, label }))
  }
  const tracked = (...projects: [string, string, string][]) =>
    writeFileSync(
      join(data, 'tracked.json'),
      JSON.stringify(Object.fromEntries(projects.map(([id, nm, root]) => [join(root, '.git'), { id, name: nm, root, backup: true }]))),
    )

  assert.equal(name(mine), 'ABC-1', 'no board data anywhere: the unit alone')
  // One data folder per Mac: its label serves every folder, whichever project it is in.
  device(2)
  assert.equal(name(kar), 'B:ABC-1')
  assert.equal(name(mine), 'B:ABC-1')
  assert.equal(name(unlisted), 'B:ABC-1')
  assert.equal(name(mine, { KEEL_BOARD_DATA: data, KEEL_PROJECT_ROOT_PATH: kar }), 'B:ABC-1', 'KEEL_PROJECT_ROOT_PATH plays no part')
  device(1)
  assert.equal(name(kar), 'ABC-1', 'one device: no label')
  // The default folder (no KEEL_BOARD_DATA) is <home>/.claude/plugins/data/keel-board/mac.
  const mac = join(f.home, '.claude', 'plugins', 'data', 'keel-board', 'mac')
  mkdirSync(mac, { recursive: true })
  writeFileSync(join(mac, 'device.json'), JSON.stringify({ deviceCount: 3, label: 'C' }))
  assert.equal(name(kar, {}), 'C:ABC-1')

  // One project followed: unchanged.
  device(2)
  tracked([karId, 'kar', kar])
  assert.equal(name(kar), 'B:ABC-1')
  // Two or more: <label>:<project name>/<unit>, for the folder's own project.
  tracked([karId, 'kar', kar], [mineId, 'mine', mine])
  assert.equal(name(kar), 'B:kar/ABC-1')
  assert.equal(name(mine), 'B:mine/ABC-1')
  assert.equal(name(unlisted), 'B:ABC-1', 'a folder in no followed project gets no project')
  // A project name is made safe for a peer name; it can be listed and not followed (then no name).
  tracked([karId, 'kar', kar], [f.id(spaced), 'My App / v2', spaced])
  assert.equal(name(spaced), 'B:My-App-v2/ABC-1')
  assert.equal(name(mine), 'B:ABC-1')
  // Without a label (one device) the project still goes first.
  device(1)
  tracked([karId, 'kar', kar], [mineId, 'mine', mine])
  assert.equal(name(kar), 'kar/ABC-1')
  // Two entries of one project (two roots) count as one.
  tracked([karId, 'kar', kar], [karId, 'kar', mine])
  assert.equal(name(kar), 'ABC-1')
})

test('keel-claude: the task list id stays what the checkout\'s settings say; else the branch', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const wt = f.worktree(mine, 'old-wt') // a worktree from before projects, with the bare-branch id
  const fresh = f.worktree(mine, 'new-wt') // one create-worktree made now
  f.add(mine)
  f.imported()
  const settings = (dir: string, id: string) => {
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ env: { CLAUDE_CODE_TASK_LIST_ID: id } }))
  }
  const bin = join(f.base, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nprintf \'%s\' "${CLAUDE_CODE_TASK_LIST_ID:-}"\n', { mode: 0o755 })
  const id = (cwd: string, env: Record<string, string> = {}) =>
    f.run('keel-claude', [], { cwd, env: { ...env, PATH: `${bin}:${process.env.PATH ?? ''}` } }).out
  assert.equal(id(wt), 'old-wt', 'no id in its settings: the branch, as before')
  settings(wt, 'old-wt')
  assert.equal(id(wt), 'old-wt')
  settings(fresh, `${f.id(mine)}-new-wt`)
  assert.equal(id(fresh), `${f.id(mine)}-new-wt`, 'a worktree keeps the id its settings carry, not the branch')
  assert.equal(id(fresh, { CLAUDE_CODE_TASK_LIST_ID: 'chosen' }), 'chosen', 'one the caller exported wins')
  assert.equal(id(mine), 'main', 'a main checkout keeps its branch name')
})

// ── 8. keel-setup doctor ──────────────────────────────────────────────────────

test('doctor: the configured checkout must be on the project list', () => {
  const f = fixture()
  const kar = f.repo('kar')
  mkdirSync(join(f.home, '.claude'), { recursive: true })
  writeFileSync(join(f.home, '.claude', 'settings.json'), '{}')
  const env = { KEEL_PROJECT_ROOT_PATH: kar, KEEL_CLAUDE_BIN: '/usr/bin/false' }
  const projects = (more: Record<string, string> = env) => {
    const r = f.run('keel-setup', ['doctor', '--json'], { env: more })
    const out = JSON.parse(r.out) as { checks: { id: string; level: string; ok: boolean; message: string; fix: string | null }[] }
    return out.checks.find((c) => c.id === 'projects')
  }

  // Not imported yet (the doctor only reads): apply brings it over.
  let c = projects()
  assert.equal(c?.ok, false)
  assert.equal(c?.fix, 'keel-setup apply')
  assert.equal(existsSync(f.file), false, 'the doctor wrote nothing')

  f.add(kar)
  f.imported()
  c = projects()
  assert.equal(c?.ok, true)
  // Its profile is looked for too: this checkout has no remote, so it has none.
  const profile = JSON.parse(f.run('keel-setup', ['doctor', '--json'], { env }).out).checks.find(
    (x: { id: string }) => x.id === 'profile',
  )
  assert.equal(profile.ok, false)
  assert.equal(profile.level, 'info')

  // Imported once and removed since: only a person adds it back.
  writeRegistry({ ...readRegistry(f.file), projects: {} }, f.file)
  c = projects()
  assert.equal(c?.ok, false)
  assert.match(c?.fix ?? '', /keel-project add$/)

  writeFileSync(f.file, '{ not json')
  c = projects()
  assert.equal(c?.ok, false)
  assert.equal(c?.level, 'error')

  // No checkout configured: the list is only counted.
  writeRegistry({ v: 1, projects: {} }, f.file)
  c = projects({ KEEL_CLAUDE_BIN: '/usr/bin/false' })
  assert.equal(c?.ok, true)
  assert.equal(c?.level, 'info')
})

// ── 9. KarmaSuite's own profile does what the scripts did when it was written into them ──

/** The packages the old create-worktree built, in its order. */
const PACKAGES = ['utils', 'react-icons', 'prisma', 'react-hooks', 'netsuite-restlet-get-transactions', 'db-anonymizer']

/** A checkout shaped like KarmaSuite's, on the list, with a `pnpm` that only records its calls. */
function karmasuite() {
  const f = fixture()
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  const put = (rel: string, text = 'x\n', mode = 0o644) => {
    mkdirSync(join(kar, rel, '..'), { recursive: true })
    writeFileSync(join(kar, rel), text, { mode })
  }
  // Tracked: the repository's own .claude files, one package, the app.
  put('.claude/agents/test-writer.md')
  put('.claude/commands/old.md')
  for (const p of PACKAGES) put(`packages/${p}/package.json`, '{}\n')
  put('apps/www/tsconfig.json', '{}\n')
  put('.gitignore', ['workflow/', '.env', 'thoughts/', 'hack/', '.scripts/', 'CLAUDE.local.md', '.mcp.json', '.claude/settings.local.json', ''].join('\n'))
  git(kar, 'add', '-A')
  git(kar, 'commit', '-q', '-m', 'the repository')
  // Untracked: what a worktree does not get from git.
  put('apps/www/.env', 'A=1\n')
  put('packages/prisma/.env', 'B=2\n')
  put('thoughts/t.md')
  put('hack/run.sh', '#!/bin/sh\n')
  put('.scripts/s.sh', '#!/bin/sh\n')
  put('CLAUDE.local.md')
  put('.mcp.json', '{}\n')
  put('.claude/settings.local.json', '{"enabledPlugins":{"keel@keel":true}}')
  f.add(kar)
  f.imported()
  const bin = join(f.base, 'bin')
  const log = join(f.base, 'pnpm-calls')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'pnpm'),
    `#!/bin/bash\necho "\${KS_SORT_IMPORTS:+sorted }\${PWD#${f.base}/} | $*" >> "${log}"\n[ -z "\${PNPM_FAILS:-}" ] || { echo "$PNPM_FAILS"; exit 1; }\n`,
    { mode: 0o755 },
  )
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}` }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  return { f, kar, env, calls }
}

test("KarmaSuite's profile: create-worktree copies, strips and builds as before", () => {
  const { f, kar, env, calls } = karmasuite()
  const r = f.run('create-worktree', ['kar-9-thing'], { cwd: kar, env })
  assert.equal(r.status, 0, r.err)
  const wt = join(f.base, 'karmasuite-worktree', 'kar-9-thing')
  assert.equal(r.out.split('\n').pop(), `WORKTREE_PATH=${wt}`)

  // The tracked .claude files go, in the main checkout and in the worktree; test-writer.md and untracked files stay.
  for (const dir of [kar, wt]) {
    assert.equal(existsSync(join(dir, '.claude', 'commands', 'old.md')), false, dir)
    assert.ok(existsSync(join(dir, '.claude', 'agents', 'test-writer.md')), dir)
  }
  const settings = JSON.parse(readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf8'))
  assert.deepEqual(settings.enabledPlugins, { 'keel@keel': true })
  assert.equal(settings.env.CLAUDE_CODE_TASK_LIST_ID, `${f.id(kar)}-kar-9-thing`)

  for (const copied of ['apps/www/.env', 'packages/prisma/.env', 'thoughts/t.md', 'hack/run.sh', '.scripts/s.sh', 'CLAUDE.local.md', '.mcp.json']) {
    assert.ok(existsSync(join(wt, copied)), copied)
  }
  assert.ok(statSync(join(wt, 'hack', 'run.sh')).mode & 0o100, 'hack/ files are executable')
  assert.ok(statSync(join(wt, '.scripts', 's.sh')).mode & 0o100, '.scripts/ files are executable')

  const at = 'karmasuite-worktree/kar-9-thing'
  assert.deepEqual(calls(), [
    `${at} | install`,
    ...PACKAGES.map((p) => `${at}/packages/${p} | build`),
    `${at}/apps/www | hypertune:generate`,
  ])
})

test("KarmaSuite's own hooks: format, lint and type check run the same commands as before, wherever the plugin is on", () => {
  const { f, kar, env, calls } = karmasuite()
  const plugin = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite')
  /** One of the plugin's scripts, as its hook or its bin/ wrapper runs it. */
  const own = (script: string, opts: { cwd: string; env: Record<string, string> }) => {
    const r = spawnSync(join(plugin, 'scripts', script), [], { cwd: opts.cwd, env: f.env(opts.env), encoding: 'utf8', timeout: 60_000 })
    return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
  }
  // The hooks are the plugin's: Stop and SubagentStop run format, then lint.
  const hooks = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8'))
  for (const event of ['Stop', 'SubagentStop']) {
    assert.deepEqual(
      hooks.hooks[event][0].hooks.map((h: { command: string }) => h.command.replace(/.*\//, '').replace('"', '')),
      ['quality-format.sh', 'quality-lint.sh'],
    )
  }
  writeFileSync(join(kar, 'apps', 'www', 'page.tsx'), 'export const a = 1\n')
  writeFileSync(join(kar, 'notes.md'), 'not a TypeScript file\n')

  assert.equal(own('quality-format.sh', { cwd: join(kar, 'apps', 'www'), env }).status, 0)
  assert.equal(own('quality-lint.sh', { cwd: kar, env }).status, 0)
  assert.equal(own('quality-typecheck.sh', { cwd: kar, env }).status, 0)
  assert.deepEqual(calls(), [
    'karmasuite | exec prettier --write apps/www/page.tsx',
    'karmasuite | exec prettier --check apps/www/page.tsx',
    'sorted karmasuite | exec eslint --fix apps/www/page.tsx',
    'sorted karmasuite | exec eslint apps/www/page.tsx',
    `karmasuite | tsc --noEmit --project ${join(kar, 'apps', 'www', '.tsconfig.quality-check.json')}`,
  ])
  assert.equal(existsSync(join(kar, 'apps', 'www', '.tsconfig.quality-check.json')), false, 'the temporary tsconfig is removed')

  // A tool that fails sends Claude back (exit 2). The type check reports only errors in the changed files.
  assert.equal(own('quality-format.sh', { cwd: kar, env: { ...env, PNPM_FAILS: 'bad format' } }).status, 2)
  assert.equal(own('quality-lint.sh', { cwd: kar, env: { ...env, PNPM_FAILS: 'bad lint' } }).status, 2)
  const elsewhere = own('quality-typecheck.sh', { cwd: kar, env: { ...env, PNPM_FAILS: 'src/other.ts(1,1): error TS1' } })
  assert.equal(elsewhere.status, 0, 'an error in a file that was not changed')
  const here = own('quality-typecheck.sh', { cwd: kar, env: { ...env, PNPM_FAILS: 'apps/www/page.tsx(1,1): error TS1' } })
  assert.equal(here.status, 2)
  assert.match(here.err, /apps\/www\/page\.tsx\(1,1\): error TS1/)

  // The plugin does not ask which repository it is in: switched on in another one, the same hooks run there.
  // Keeping it to KarmaSuite is done by switching it on only there.
  const other = f.repo('other', 'git@github.com:me/other.git')
  writeFileSync(join(other, 'changed.ts'), 'export const a = 1\n')
  const before = calls().length
  assert.equal(own('quality-format.sh', { cwd: other, env }).status, 0)
  assert.equal(own('quality-lint.sh', { cwd: other, env }).status, 0)
  assert.deepEqual(calls().slice(before), [
    'other | exec prettier --write changed.ts',
    'other | exec prettier --check changed.ts',
    'sorted other | exec eslint --fix changed.ts',
    'sorted other | exec eslint changed.ts',
  ])
  // No script of the plugin tests for a KarmaSuite checkout.
  assert.equal(existsSync(join(plugin, 'scripts', 'karmasuite-checkout.sh')), false)
  for (const script of readdirSync(join(plugin, 'scripts'))) {
    assert.doesNotMatch(readFileSync(join(plugin, 'scripts', script), 'utf8'), /karmasuite-checkout|karmasuite_root|project\.remotes|not in a KarmaSuite/, script)
  }
})

test("KarmaSuite's plugin adds its Neon rules to every session it is switched on in", () => {
  const f = fixture()
  const plugin = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite')
  const hooks = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8'))
  assert.equal(hooks.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact')
  assert.match(hooks.hooks.SessionStart[0].hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/session-rules\.sh/)
  const rules = readFileSync(join(plugin, 'rules', 'neon.md'), 'utf8')
  // The same text in KarmaSuite, in another repository and in a plain folder; nothing but PATH is needed.
  for (const cwd of [f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git'), f.repo('other', 'git@github.com:me/other.git'), f.base]) {
    const r = spawnSync(join(plugin, 'scripts', 'session-rules.sh'), [], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd }),
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout).hookSpecificOutput
    assert.equal(out.hookEventName, 'SessionStart')
    assert.equal(out.additionalContext, rules, cwd)
  }
  // What a session has to know to pick the connection, and production's own branch.
  for (const text of ['mcp__plugin_ks-karmasuite_neon__', 'mcp__plugin_ks-karmasuite_neon-ro__', 'br-round-breeze-217777', 'Always name the branch']) {
    assert.ok(rules.includes(text), text)
  }
  // Not a second time through the profile: the keel plugin adds the profile's rules files in a KarmaSuite checkout.
  const profile = JSON.parse(readFileSync(join(plugin, 'profile.json'), 'utf8'))
  // The rule names production by the ids the guard protects: the two must not drift apart.
  for (const id of [...profile.neon.protected_branches, ...profile.neon.protected_projects]) {
    assert.ok(rules.includes(`\`${id}\``), `rules/neon.md names ${id}`)
  }
  assert.deepEqual(profile.rules, ['rules/karmasuite.md'])
  assert.doesNotMatch(readFileSync(join(plugin, 'rules', 'karmasuite.md'), 'utf8'), /mcp__plugin_ks-karmasuite_neon/)
})

// ── 10. KarmaSuite's Neon guard (its plugin's own hook), and a profile file that cannot be read ──

/** Runs the guard as Claude Code does: the hook input on stdin, the plugin's folder in CLAUDE_PLUGIN_ROOT. */
function neonGuard(tool: string, tool_input: Record<string, unknown>, pluginRoot?: string, cwd?: string) {
  const script = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite', 'scripts', 'protect-neon-branch.sh')
  const r = spawnSync(script, [], {
    cwd: cwd ?? process.env.TMPDIR ?? tmpdir(),
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input, ...(cwd ? { cwd } : {}) }),
    env: { PATH: process.env.PATH ?? '', ...(pluginRoot ? { CLAUDE_PLUGIN_ROOT: pluginRoot } : {}) },
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  const out = r.stdout.trim()
  return out ? (JSON.parse(out).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string }) : null
}

test("KarmaSuite's Neon guard: its plugin's own hook, for the tool names the server really has", () => {
  const plugin = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite')
  const hooks = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8'))
  const hook = hooks.hooks.PreToolUse[0]
  assert.match(hook.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/protect-neon-branch\.sh/)
  // KarmaSuite registers the server as `neon`. The matcher said `Neon` for a long time, so the guard never ran.
  // Claude Code tests a matcher with other characters than letters, digits, _ - , | and space as an unanchored regular expression.
  const matcher = new RegExp(hook.matcher)
  // The plugin brings its own two connections, and Claude Code names a plugin's tools mcp__plugin_<plugin>_<server>__<tool>.
  // The hook also runs for a Neon connection added by hand, under any name with "neon" in it.
  for (const name of ['mcp__plugin_ks-karmasuite_neon__run_sql', 'mcp__plugin_ks-karmasuite_neon-ro__run_sql', 'mcp__neon__run_sql', 'mcp__Neon__run_sql', 'mcp__neon-ro__run_sql', 'mcp__claude_ai_Neon__run_sql']) {
    assert.ok(matcher.test(name), name)
  }
  for (const name of ['mcp__serena__find_symbol', 'mcp__vercel__get_neon_integration', 'Bash', 'neon__mcp__run_sql']) {
    assert.equal(matcher.test(name), false, name)
  }
  // The script looks at the server once more: a tool of another server is never its business, whatever it names.
  assert.equal(neonGuard('mcp__linear__create_comment', { body: 'see br-round-breeze-217777' }), null)
  assert.equal(neonGuard('Bash', { command: 'echo br-round-breeze-217777' }), null)
  // The workflow plugin has nothing of it: no hook on tool calls, no guard script, no branch id.
  const core = JSON.parse(readFileSync(join(SCRIPTS_DIR, '..', 'hooks', 'hooks.json'), 'utf8'))
  assert.equal(core.hooks.PreToolUse, undefined)
  assert.equal(existsSync(join(SCRIPTS_DIR, 'profile-guard.sh')), false)
  // What it protects is data in the plugin's profile.json, not a value in the script.
  const profile = JSON.parse(readFileSync(join(plugin, 'profile.json'), 'utf8'))
  assert.deepEqual(profile.neon.protected_branches, ['br-round-breeze-217777'])
  assert.equal(profile.neon.require_branch.length, 11)
  assert.deepEqual(profile.neon.require_branch[10], { tool: 'restore_snapshot', argument: 'target_branch_id' })
  assert.deepEqual(profile.neon.copy_from, [{ tool: 'create_branch', argument: 'parent_id' }])
  assert.doesNotMatch(readFileSync(join(plugin, 'scripts', 'protect-neon-branch.sh'), 'utf8'), /br-round-breeze|run_sql_transaction/)
})

test("KarmaSuite's Neon guard: a call that names the protected branch is denied, however it names it", () => {
  const id = 'br-round-breeze-217777'
  for (const input of [
    { project_id: 'p', branch_id: id, sql: 'select 1' },
    { branchId: id },
    { params: { target_branch_id: id, project_id: 'p' } },
    { base_branch_id: id },
    { parent_branch_id: id },
    { temporary_branch_id: id },
    { branch_ids: ['br-other-1', id] },
  ]) {
    const denied = neonGuard('mcp__neon__describe_branch', input)
    assert.equal(denied?.permissionDecision, 'deny', JSON.stringify(input))
    assert.match(denied?.permissionDecisionReason ?? '', /protected branch \(br-round-breeze-217777\)/)
  }
  // Neon's general API tool: the id sits inside a longer path.
  for (const path of [`/projects/p/branches/${id}/endpoints`, `/projects/p/branches/${id}`]) {
    assert.equal(neonGuard('mcp__neon__call_api', { method: 'DELETE', path })?.permissionDecision, 'deny', path)
  }
  // Another branch, a longer id, and a tool that takes no branch: allowed.
  assert.equal(neonGuard('mcp__neon__describe_branch', { branch_id: 'br-some-dev-branch' }), null)
  assert.equal(neonGuard('mcp__neon__call_api', { path: `/projects/p/branches/${id}0` }), null)
  assert.equal(neonGuard('mcp__neon__run_sql', { branch_id: 'br-dev-1', sql: `select '${id}x'` }), null)
  assert.equal(neonGuard('mcp__neon__list_projects', {}), null)
})

test("KarmaSuite's Neon guard: the tools that fall back to the default branch must name a branch", () => {
  const f = fixture()
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  const karWt = f.worktree(kar, 'kar-wt')
  const other = f.repo('other', 'git@github.com:me/other.git')
  // Wherever the plugin is switched on, the whole guard is on: in KarmaSuite, in another project, in a folder that is no repository.
  const folders = [kar, karWt, other, f.base]
  // Neon's own descriptions say these use the project's default branch when none is given.
  for (const tool of ['run_sql', 'run_sql_transaction', 'explain_sql_statement', 'get_connection_string']) {
    for (const cwd of folders) {
      // On the plugin's own two connections, and on one added by hand.
      for (const prefix of ['mcp__neon__', RW, RO]) {
        const denied = neonGuard(prefix + tool, { project_id: 'p', sql: 'select 1' }, undefined, cwd)
        assert.equal(denied?.permissionDecision, 'deny', `${prefix}${tool} in ${cwd}`)
        assert.match(denied?.permissionDecisionReason ?? '', /without a branch/)
        assert.match(denied?.permissionDecisionReason ?? '', /branch_id/)
      }
      assert.equal(neonGuard(`mcp__neon__${tool}`, { project_id: 'p', branch_id: '' }, undefined, cwd)?.permissionDecision, 'deny', 'an empty branch is no branch')
      assert.equal(neonGuard(`mcp__neon__${tool}`, { project_id: 'p', branch_id: 'br-dev-1', sql: 'select 1' }, undefined, cwd), null, `${tool} in ${cwd}`)
      assert.equal(neonGuard(RW + tool, { project_id: 'p', branch_id: 'br-dev-1', sql: 'select 1' }, undefined, cwd), null, `${tool} in ${cwd}`)
    }
  }
  for (const cwd of folders) {
    assert.equal(neonGuard('mcp__neon__run_sql', { branch_id: 'br-round-breeze-217777' }, undefined, cwd)?.permissionDecision, 'deny', cwd)
    // Tools that act on no branch, or that need one anyway, are left alone.
    assert.equal(neonGuard('mcp__neon__list_branches', { project_id: 'p' }, undefined, cwd), null)
    assert.equal(neonGuard('mcp__neon__search_api', { query: 'branches' }, undefined, cwd), null)
  }
  // The guard does not ask which folder the session is in.
  assert.doesNotMatch(readFileSync(resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite', 'scripts', 'protect-neon-branch.sh'), 'utf8'), /karmasuite-checkout|karmasuite_root|\.cwd/)
})

test("KarmaSuite's Neon guard protects exactly what its profile says, whatever is written there", () => {
  const f = fixture()
  const withConfig = (neon: unknown) => {
    const dir = mkdtempSync(join(f.base, 'plugin-'))
    writeFileSync(join(dir, 'profile.json'), JSON.stringify({ neon }))
    return (tool_input: Record<string, unknown>, tool = 'mcp__neon__describe_branch') =>
      neonGuard(tool, tool_input, dir) ? 'deny' : 'allow'
  }
  // An id with characters a pattern would read specially is still that id, and only that id.
  assert.equal(withConfig({ protected_branches: ['br_round_breeze'] })({ branch_id: 'br_round_breeze' }), 'deny')
  assert.equal(withConfig({ protected_branches: ['br_round_breeze'] })({ branch_id: 'brroundbreeze' }), 'allow')
  assert.equal(withConfig({ protected_branches: ['br.round+1'] })({ path: '/projects/p/branches/br.round+1/endpoints' }), 'deny')
  assert.equal(withConfig({ protected_branches: ['br.round+1'] })({ branch_id: 'brXround1' }), 'allow')
  assert.equal(withConfig({ protected_branches: ['br_round'] })({ branch_id: 'br_round_2' }), 'allow')
  // One id written as text instead of a list still protects that id; any other shape protects nothing.
  assert.equal(withConfig({ protected_branches: 'br-x-1' })({ branch_id: 'br-x-1' }), 'deny')
  assert.equal(withConfig({ protected_branches: { id: 'br-x-1' } })({ branch_id: 'br-x-1' }), 'allow')
  // An entry that is empty, or not text, protects nothing; it never blocks everything.
  assert.equal(withConfig({ protected_branches: ['', 7, null] })({ path: '/projects', branch_id: 'br-any' }), 'allow')
  assert.equal(withConfig({ protected_branches: ['...'] })({ path: '/projects' }), 'allow')
  // A readable profile with no `neon` part: nothing to protect.
  assert.equal(withConfig(undefined)({ branch_id: 'br-round-breeze-217777' }), 'allow')
  // A profile that cannot be read (missing, or a bad edit) fails closed: every call is refused, with the file named.
  const missing = neonGuard('mcp__neon__list_projects', {}, join(f.base, 'no-such-plugin'))
  assert.equal(missing?.permissionDecision, 'deny')
  assert.match(missing?.permissionDecisionReason ?? '', /no-such-plugin\/profile\.json is missing, is not valid JSON, or its "neon" value is not an object/)
  const broken = mkdtempSync(join(f.base, 'plugin-'))
  writeFileSync(join(broken, 'profile.json'), '{ "neon": { "protected_branches": ["br-x"], } }') // a trailing comma
  assert.equal(neonGuard('mcp__neon__run_sql', { branch_id: 'br-dev-1' }, broken)?.permissionDecision, 'deny')
  writeFileSync(join(broken, 'profile.json'), '[]')
  assert.equal(neonGuard('mcp__neon__run_sql', { branch_id: 'br-dev-1' }, broken)?.permissionDecision, 'deny')
  // A `neon` that is there but is not an object names no branch: the same bad edit, refused the same way.
  for (const neon of ['oops', ['br-x-1'], 5, false, true]) {
    assert.equal(withConfig(neon)({ branch_id: 'br-dev-1' }), 'deny', JSON.stringify(neon))
  }
  // No `neon`, a null one and an empty one all say "nothing to protect".
  assert.equal(withConfig(null)({ branch_id: 'br-dev-1' }), 'allow')
  assert.equal(withConfig({})({ branch_id: 'br-dev-1' }), 'allow')
  // require_branch is data too.
  const strictDir = mkdtempSync(join(f.base, 'plugin-'))
  writeFileSync(join(strictDir, 'profile.json'), JSON.stringify({ neon: { require_branch: ['describe_branch'] } }))
  assert.equal(neonGuard('mcp__neon__describe_branch', { project_id: 'p' }, strictDir)?.permissionDecision, 'deny')
  assert.equal(neonGuard('mcp__neon__run_sql', { project_id: 'p' }, strictDir), null)
})

/** A throwaway copy of the plugin's folder: its name, its connections (`.mcp.json`) and what it protects. `null` leaves a file out. */
function neonPlugin(base: string, mcp: unknown, neon: unknown = { protected_branches: ['br-round-breeze-217777'] }, manifest: unknown = { name: 'ks-karmasuite' }) {
  const dir = mkdtempSync(join(base, 'plugin-'))
  mkdirSync(join(dir, '.claude-plugin'))
  if (manifest !== null) writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  if (mcp !== null) writeFileSync(join(dir, '.mcp.json'), typeof mcp === 'string' ? mcp : JSON.stringify(mcp))
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ neon }))
  return dir
}
const NEON_RW = { type: 'http', url: 'https://mcp.neon.tech/mcp' }
const NEON_RO = { type: 'http', url: 'https://mcp.neon.tech/mcp?readonly=true' }
/** The plugin's own tools, as Claude Code names them. */
const RW = 'mcp__plugin_ks-karmasuite_neon__'
const RO = 'mcp__plugin_ks-karmasuite_neon-ro__'

test("KarmaSuite's Neon guard: the plugin brings both connections, and production is read only through its read-only one", () => {
  const f = fixture()
  const prod = 'br-round-breeze-217777'
  const call = { project_id: 'p', branch_id: prod, sql: 'select 1' }
  // The plugin as it ships: a normal connection and one whose address says readonly=true.
  const plugin = resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite')
  assert.deepEqual(JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')), { mcpServers: { neon: NEON_RW, 'neon-ro': NEON_RO } })
  assert.equal(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).mcpServers, undefined)
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  const other = f.repo('other', 'git@github.com:me/other.git')
  for (const cwd of [kar, f.worktree(kar, 'kar-wt'), other, f.base]) {
    assert.equal(neonGuard(`${RO}run_sql`, call, undefined, cwd), null, cwd)
    const denied = neonGuard(`${RW}run_sql`, call, undefined, cwd)
    assert.equal(denied?.permissionDecision, 'deny', cwd)
    assert.match(denied?.permissionDecisionReason ?? '', /protected branch \(br-round-breeze-217777\) through the connection "plugin_ks-karmasuite_neon", which is not the read-only one/)
    assert.match(denied?.permissionDecisionReason ?? '', /the plugin's "neon" connection, which does not have readonly=true in its address/)
    // The message says where production can be read.
    assert.match(denied?.permissionDecisionReason ?? '', /the same tool under mcp__plugin_ks-karmasuite_neon-ro__$/)
  }
  // Not by its name: a connection added by hand counts as one that can write, whatever it is called and wherever its address points.
  for (const tool of ['mcp__neon-ro__run_sql', 'mcp__neon__run_sql', 'mcp__Neon__run_sql', 'mcp__plugin_other_neon-ro__run_sql', 'mcp__plugin_ks-karmasuite_neon-ro2__run_sql', 'mcp__claude_ai_Neon__run_sql']) {
    const denied = neonGuard(tool, call, undefined, kar)
    assert.equal(denied?.permissionDecision, 'deny', tool)
    assert.match(denied?.permissionDecisionReason ?? '', /it is not one of the connections the ks-karmasuite plugin brings, so it counts as one that can write/, tool)
  }
  // The address in the plugin's own file decides. Anything but Neon's server with the mark exactly once is "can write".
  for (const url of [
    'https://mcp.neon.tech/mcp',
    'https://mcp.neon.tech/mcp?readonly=false',
    'https://mcp.neon.tech/mcp?readonly=true&readonly=false',
    'https://mcp.neon.tech/mcp?readonly=false&readonly=true',
    'https://mcp.neon.tech/mcp?ReadOnly=true',
    'https://mcp.neon.tech/mcp?readonly=TRUE',
    'https://mcp.neon.tech/mcp?readonly',
    'https://mcp.neon.tech/mcp?xreadonly=true',
    'https://mcp.neon.tech/mcp?x=1#readonly=true',
    'https://mcp.neon.tech/mcp?readonly=true%26readonly=false',
    'https://mcp.neon.tech/mcp?readonly=${NEON_MODE}',
    'http://mcp.neon.tech/mcp?readonly=true',
    'https://mcp.neon.tech.example.com/mcp?readonly=true',
    'https://example.com/mcp.neon.tech/mcp?readonly=true',
    'https://example.com/?u=https://mcp.neon.tech/mcp?readonly=true',
  ]) {
    const dir = neonPlugin(f.base, { mcpServers: { 'neon-ro': { type: 'http', url } } })
    assert.equal(neonGuard(`${RO}run_sql`, call, dir)?.permissionDecision, 'deny', url)
  }
  for (const def of [{ command: 'npx', args: ['-y', '@neondatabase/mcp-server-neon'] }, 'https://mcp.neon.tech/mcp?readonly=true', null, { type: 'http' }]) {
    assert.equal(neonGuard(`${RO}run_sql`, call, neonPlugin(f.base, { mcpServers: { 'neon-ro': def } }))?.permissionDecision, 'deny', JSON.stringify(def))
  }
  // Other things on the address do not matter, and the file may leave the `mcpServers` wrapper out.
  for (const url of ['https://mcp.neon.tech/mcp?projectId=p&readonly=true', 'https://mcp.neon.tech/sse?readonly=true', 'https://mcp.neon.tech:443/mcp?readonly=true#x']) {
    assert.equal(neonGuard(`${RO}run_sql`, call, neonPlugin(f.base, { mcpServers: { 'neon-ro': { type: 'http', url } } })), null, url)
  }
  assert.equal(neonGuard(`${RO}run_sql`, call, neonPlugin(f.base, { neon: NEON_RW, 'neon-ro': NEON_RO })), null)
  assert.equal(neonGuard(`${RW}run_sql`, call, neonPlugin(f.base, { neon: NEON_RW, 'neon-ro': NEON_RO }))?.permissionDecision, 'deny')
  // Claude Code replaces odd characters of a plugin's and a server's name by "_" in the tool name.
  assert.equal(neonGuard('mcp__plugin_my_plugin_neon_ro__run_sql', call, neonPlugin(f.base, { 'neon.ro': NEON_RO }, undefined, { name: 'my.plugin' })), null)
  // Two servers that end up under one name: both must be read-only.
  assert.equal(neonGuard('mcp__plugin_ks-karmasuite_neon_ro__run_sql', call, neonPlugin(f.base, { 'neon.ro': NEON_RO, 'neon ro': NEON_RW }))?.permissionDecision, 'deny')
  // The plugin's files cannot be read, or do not say it all: "can write", and the message says why.
  for (const dir of [
    neonPlugin(f.base, null),
    neonPlugin(f.base, '{ not json'),
    neonPlugin(f.base, []),
    neonPlugin(f.base, { mcpServers: ['neon-ro'] }),
    neonPlugin(f.base, { mcpServers: { 'neon-ro': NEON_RO } }, undefined, null),
    neonPlugin(f.base, { mcpServers: { 'neon-ro': NEON_RO } }, undefined, '{ not json'),
    neonPlugin(f.base, { mcpServers: { 'neon-ro': NEON_RO } }, undefined, { version: '1.0.0' }),
    neonPlugin(f.base, { mcpServers: { 'neon-ro': NEON_RO } }, undefined, { name: 'ks-karmasuite', mcpServers: { 'neon-ro': NEON_RW } }),
  ]) {
    const denied = neonGuard(`${RO}run_sql`, call, dir)
    assert.equal(denied?.permissionDecision, 'deny', dir)
    assert.match(denied?.permissionDecisionReason ?? '', /the connections of the plugin cannot be read/)
  }
  // No read-only connection in the plugin: the message does not point at one.
  assert.match(neonGuard(`${RW}run_sql`, call, neonPlugin(f.base, { neon: NEON_RW }))?.permissionDecisionReason ?? '', /none is set up/)
})

test("KarmaSuite's Neon guard: the read-only connection reads any branch, and every call names its branch", () => {
  const f = fixture()
  const prod = 'br-round-breeze-217777'
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  const other = f.repo('other', 'git@github.com:me/other.git')
  const ro = (tool: string, input: Record<string, unknown>, cwd = kar) => neonGuard(RO + tool, input, undefined, cwd)
  const rw = (tool: string, input: Record<string, unknown>, cwd = kar) => neonGuard(RW + tool, input, undefined, cwd)
  const byHand = (tool: string, input: Record<string, unknown>, cwd = kar) => neonGuard(`mcp__neon__${tool}`, input, undefined, cwd)
  // The read-only connection cannot write, so it may name any branch: production, a dev branch, or both in one call.
  for (const [tool, input] of [
    ['run_sql', { branch_id: prod, sql: 'select 1' }],
    ['run_sql', { branch_id: 'br-dev-1', sql: 'select 1' }],
    ['compare_database_schema', { branch_id: prod, base_branch_id: 'br-dev-1' }],
    ['compare_database_schema', { branch_id: 'br-dev-1', base_branch_id: prod }],
    ['get_branch_consumption', { project_ids: ['p'], branch_ids: [prod, 'br-dev-1'] }],
    ['describe_branch', { branch_id: 'br-dev-1' }],
  ] as const) {
    assert.equal(ro(tool, input), null, `${tool} ${JSON.stringify(input)}`)
  }
  // The same calls that name production are refused on a connection that can write; the dev-only ones are not.
  for (const guard of [rw, byHand]) {
    assert.equal(guard('compare_database_schema', { branch_id: 'br-dev-1', base_branch_id: prod })?.permissionDecision, 'deny')
    assert.equal(guard('get_branch_consumption', { project_ids: ['p'], branch_ids: [prod, 'br-dev-1'] })?.permissionDecision, 'deny')
    assert.equal(guard('describe_branch', { branch_id: 'br-dev-1' }), null)
  }
  // No branch named: refused on every connection, also where the branch has another name (a snapshot's target).
  for (const guard of [ro, rw, byHand]) {
    assert.match(guard('run_sql', { project_id: 'p', sql: 'select 1' })?.permissionDecisionReason ?? '', /without a branch.*as branch_id/)
    assert.match(guard('restore_snapshot', { project_id: 'p', snapshot_id: 's', branch_id: 'br-dev-1' })?.permissionDecisionReason ?? '', /without a branch.*as target_branch_id/)
    // Tools that take no branch are left alone.
    assert.equal(guard('list_projects', {}), null)
    assert.equal(guard('describe_project', { project_id: 'p' }), null)
  }
  for (const guard of [rw, byHand]) {
    assert.equal(guard('restore_snapshot', { project_id: 'p', snapshot_id: 's', target_branch_id: 'br-dev-1' }), null)
    assert.equal(guard('restore_snapshot', { project_id: 'p', snapshot_id: 's', target_branch_id: prod })?.permissionDecision, 'deny')
    // The normal connection keeps its dev branches; a new branch off the default one copies production, it does not change it.
    assert.equal(guard('run_sql', { project_id: 'p', branch_id: 'br-dev-1', sql: 'delete from t' }), null)
    assert.equal(guard('create_branch', { project_id: 'p' }), null)
    // Naming production as the parent is the same act, said out loud: allowed too (profile.json `copy_from`).
    assert.equal(guard('create_branch', { project_id: 'p', name: 'dev-x', parent_id: prod }), null)
    assert.equal(guard('create_branch', { project_id: 'p', parent_id: 'br-dev-1' }), null)
    // Only that argument of that tool: production anywhere else in the call, or as another tool's parent, is refused.
    assert.equal(guard('create_branch', { project_id: 'p', parent_id: 'br-dev-1', branch_id: prod })?.permissionDecision, 'deny')
    assert.equal(guard('create_branch', { project_id: 'p', parent_id: prod, name: prod })?.permissionDecision, 'deny')
    assert.equal(guard('create_branch', { params: { parent_id: prod } })?.permissionDecision, 'deny')
    assert.equal(guard('delete_branch', { project_id: 'p', parent_id: prod })?.permissionDecision, 'deny')
    assert.equal(guard('reset_from_parent', { project_id: 'p', branch_id: prod })?.permissionDecision, 'deny')
  }
  // The exception is data: without it, or written in a shape that names no argument, production as a parent is refused.
  const parent = { project_id: 'p', parent_id: prod }
  for (const copy_from of [undefined, [], ['create_branch'], [{ tool: 'create_branch' }], [{ tool: 'create_branch', argument: '' }], [{ tool: 'delete_branch', argument: 'parent_id' }], 'create_branch']) {
    const dir = neonPlugin(f.base, { mcpServers: { neon: NEON_RW } }, { protected_branches: [prod], protected_computes: ['ep-prod-1'], copy_from })
    assert.equal(neonGuard(`${RW}create_branch`, parent, dir)?.permissionDecision, 'deny', JSON.stringify(copy_from))
  }
  const copies = neonPlugin(f.base, { mcpServers: { neon: NEON_RW } }, { protected_branches: [prod], protected_computes: ['ep-prod-1'], copy_from: [{ tool: 'create_branch', argument: 'parent_id' }] })
  assert.equal(neonGuard(`${RW}create_branch`, parent, copies), null)
  // A protected compute is never copied from: it is refused in that argument too.
  assert.equal(neonGuard(`${RW}create_branch`, { project_id: 'p', parent_id: 'ep-prod-1' }, copies)?.permissionDecision, 'deny')
  // The plugin switched on in another project, or used in a folder that is no repository: the same answers.
  for (const cwd of [other, f.base]) {
    assert.equal(ro('run_sql', { branch_id: 'br-dev-1', sql: 'select 1' }, cwd), null, cwd)
    assert.match(rw('restore_snapshot', { project_id: 'p', snapshot_id: 's' }, cwd)?.permissionDecisionReason ?? '', /as target_branch_id/, cwd)
    assert.equal(ro('run_sql', { branch_id: prod, sql: 'select 1' }, cwd), null, cwd)
    for (const guard of [ro, rw, byHand]) {
      assert.match(guard('run_sql', { sql: 'select 1' }, cwd)?.permissionDecisionReason ?? '', /without a branch/, cwd)
    }
    for (const guard of [rw, byHand]) {
      assert.equal(guard('run_sql', { branch_id: 'br-dev-1', sql: 'select 1' }, cwd), null, cwd)
      assert.equal(guard('run_sql', { branch_id: prod, sql: 'select 1' }, cwd)?.permissionDecision, 'deny', cwd)
    }
  }
})

test("KarmaSuite's Neon guard: production's computes and its project, reached without the branch id", () => {
  const f = fixture()
  const kar = f.repo('karmasuite', 'git@github.com:karmasuite/karmasuite.git')
  const other = f.repo('other', 'git@github.com:me/other.git')
  const dir = neonPlugin(f.base, { mcpServers: { neon: NEON_RW, 'neon-ro': NEON_RO } }, {
    protected_branches: ['br-prod-1'],
    protected_computes: ['ep-prod-123'],
    protected_projects: ['cool-forest-1234'],
    project_tools: ['update_project', 'delete_project', 'set_default_branch'],
    api_tools: ['call_api'],
  })
  const rw = (tool: string, input: Record<string, unknown>, cwd = kar) => neonGuard(RW + tool, input, dir, cwd)
  const ro = (tool: string, input: Record<string, unknown>, cwd = kar) => neonGuard(RO + tool, input, dir, cwd)
  // A compute of production is production: restart, delete, or SQL sent to it under a dev branch's name.
  for (const [tool, input] of [
    ['restart_postgres_endpoint', { project_id: 'p', endpoint_id: 'ep-prod-123' }],
    ['delete_postgres_endpoint', { endpoint_id: 'ep-prod-123' }],
    ['run_sql', { branch_id: 'br-dev-1', compute_id: 'ep-prod-123', sql: 'select 1' }],
    ['call_api', { method: 'POST', path: '/projects/p/endpoints/ep-prod-123/suspend' }],
  ] as const) {
    assert.match(rw(tool, input)?.permissionDecisionReason ?? '', /protected compute \(ep-prod-123\)/, tool)
    assert.equal(rw(tool, input, other)?.permissionDecision, 'deny', `${tool} elsewhere`)
  }
  assert.equal(rw('restart_postgres_endpoint', { project_id: 'p', endpoint_id: 'ep-prod-1234' }), null)
  assert.equal(ro('run_sql', { branch_id: 'br-prod-1', compute_id: 'ep-prod-123', sql: 'select 1' }), null)
  // The project as a whole, by its tools.
  for (const tool of ['update_project', 'delete_project', 'set_default_branch']) {
    const denied = rw(tool, { project_id: 'cool-forest-1234', branch_id: 'br-dev-1' })
    assert.match(denied?.permissionDecisionReason ?? '', /would change the protected project \(cool-forest-1234\) as a whole/, tool)
    assert.equal(rw(tool, { project_id: 'cool-forest-1234' }, other)?.permissionDecision, 'deny', `${tool} elsewhere`)
    assert.equal(rw(tool, { project_id: 'another-project-1', branch_id: 'br-dev-1' }), null, tool)
    // A project-scoped connection fills the project in: the call has to say it, on every connection and in every folder.
    for (const cwd of [kar, other]) {
      assert.match(rw(tool, { branch_id: 'br-dev-1' }, cwd)?.permissionDecisionReason ?? '', /without a project/, `${tool} in ${cwd}`)
      assert.match(neonGuard(`mcp__neon__${tool}`, { branch_id: 'br-dev-1' }, dir, cwd)?.permissionDecisionReason ?? '', /without a project/, `${tool} by hand in ${cwd}`)
    }
  }
  // Tools that only work inside the project are not project tools.
  assert.equal(rw('run_sql', { project_id: 'cool-forest-1234', branch_id: 'br-dev-1', sql: 'select 1' }), null)
  assert.equal(rw('create_branch', { project_id: 'cool-forest-1234' }), null)
  // The free API tool: a write to the project itself, or to something of it that is not a branch or a compute.
  for (const [method, path] of [
    ['DELETE', '/projects/cool-forest-1234'],
    ['PATCH', '/projects/cool-forest-1234/'],
    ['patch', 'projects/cool-forest-1234'],
    ['POST', '/projects/cool-forest-1234/permissions'],
    ['POST', '/projects/cool-forest-1234/transfer?x=1'],
    ['PUT', 'https://console.neon.tech/api/v2/projects/cool-forest-1234'],
    [undefined, '/projects/cool-forest-1234'],
    // A path that reads as a branch request and ends at the project.
    ['POST', '/projects/cool-forest-1234/branches/../../projects/cool-forest-1234/transfer'],
    ['POST', '/projects/cool-forest-1234/branches/br-dev-1/../../transfer'],
    ['POST', '/projects/cool-forest-1234/branches/br-dev-1/..'],
    ['DELETE', '/projects/another-project-1/../cool-forest-1234'],
  ] as const) {
    assert.equal(rw('call_api', { method, path })?.permissionDecision, 'deny', `${method} ${path}`)
  }
  for (const [method, path] of [
    ['GET', '/projects/cool-forest-1234'],
    ['get', '/projects/cool-forest-1234/permissions'],
    ['POST', '/projects/cool-forest-1234/branches'],
    ['PATCH', '/projects/cool-forest-1234/branches/br-dev-1'],
    ['POST', '/projects/cool-forest-1234/endpoints/ep-dev-1/restart'],
    ['DELETE', '/projects/cool-forest-12345'],
    ['DELETE', '/projects/another-project-1'],
    ['DELETE', '/projects/another-project-1/branches/br-dev-1/../br-dev-2'],
    ['PATCH', '/projects/cool-forest-1234/branches/br-dev-1..x'],
  ] as const) {
    assert.equal(rw('call_api', { method, path }), null, `${method} ${path}`)
  }
  assert.equal(rw('call_api', { method: 'DELETE', path: '/projects/cool-forest-1234/branches/br-prod-1' })?.permissionDecision, 'deny')
})

test('a profile.json that does not parse says so, and is never taken for "no profile" in silence', () => {
  const f = fixture()
  const noRemote = f.repo('no-remote')
  f.add(noRemote)
  f.imported()
  const own = join(f.base, 'my-profile')
  mkdirSync(own)
  writeFileSync(join(own, 'profile.json'), '{ "worktree": { "dir": "..\\w" } }') // a bad escape: not JSON
  assert.throws(() => planSetProfile(noRemote, own, { file: f.file, home: f.home }), /profile\.json cannot be used/)
  writeFileSync(join(own, 'profile.json'), '[]')
  assert.throws(() => planSetProfile(noRemote, own, { file: f.file, home: f.home }), /one JSON object/)

  // It was fine when it was given, and broke later.
  writeFileSync(join(own, 'profile.json'), '{ "name": "Mine" }')
  writeRegistry(planSetProfile(noRemote, own, { file: f.file, home: f.home }).registry, f.file)
  assert.equal(f.run('keel-project', ['profile'], { cwd: noRemote }).status, 0)
  writeFileSync(join(own, 'profile.json'), '{ not json')
  const shown = f.run('keel-project', ['profile'], { cwd: noRemote })
  assert.equal(shown.status, 1)
  assert.match(shown.err, /my-profile\/profile\.json is not valid JSON/)
  // The hooks stay quiet, the doctor says it.
  assert.equal(f.sh(`ksp_profile_file "${noRemote}"`).status, 1)
  mkdirSync(join(f.home, '.claude'), { recursive: true })
  writeFileSync(join(f.home, '.claude', 'settings.json'), '{}')
  const doctor = f.run('keel-setup', ['doctor', '--json'], { env: { KEEL_PROJECT_ROOT_PATH: noRemote, KEEL_CLAUDE_BIN: '/usr/bin/false' } })
  const check = JSON.parse(doctor.out).checks.find((c: { id: string }) => c.id === 'profile')
  assert.equal(check.ok, false)
  assert.equal(check.level, 'warn')
  assert.match(check.message, /is not valid JSON/)
})

// ── 11. keel-start: a unit of work from plain words, a backlog entry, or a described source ──

/** Runs keel-start --no-launch; returns its result and the KEEL_WORKTREE / KEEL_PROMPT lines. */
function start(f: ReturnType<typeof fixture>, cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = f.run('keel-start', [...args, '--no-launch'], { cwd, env })
  const line = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(r.out)?.[1] ?? null
  return { ...r, worktree: line('KEEL_WORKTREE'), prompt: line('KEEL_PROMPT') }
}

test('keel-start: plain words become a unit with its state, worktree and session prompt, with nothing asked', () => {
  const f = fixture()
  const mine = f.repo('mine') // a project that ignores nothing and has no profile, no tracker, no remote
  git(mine, 'config', 'user.name', 'Ada Lovelace')
  f.add(mine)
  f.imported()

  const r = start(f, mine, ['Add a dark mode toggle. It should remember the choice.'])
  assert.equal(r.status, 0, r.err + r.out)
  const wt = join(f.base, 'mine-worktree', 'min-1')
  assert.equal(r.worktree, wt)
  assert.equal(r.prompt, "/keel:project-manager Let's work on ./workflow/ada-lovelace/units/min-1/ project")
  assert.equal(git(wt, 'branch', '--show-current'), 'min-1')

  // The state, in the main checkout and in the worktree, both pointing at the worktree.
  for (const dir of [mine, wt]) {
    const state = yaml.parse(readFileSync(join(dir, 'workflow', 'ada-lovelace', 'units', 'min-1', 'state.yaml'), 'utf8'))
    assert.equal(state.unit.identifier, 'MIN-1')
    assert.equal(state.unit.name, 'Add a dark mode toggle')
    assert.equal(state.unit.description, 'Add a dark mode toggle. It should remember the choice.')
    assert.deepEqual(state.unit.source, { kind: 'prompt', ref: null, url: null })
    assert.equal(state.worktree_dir, wt)
    assert.deepEqual(state.phases.map((p: { number: number }) => p.number), [0])
  }
  // What the workflow wrote does not show up as changes, and the repository's own files are untouched.
  // (Asked with the scripts' HOME: this Mac's own global gitignore must not decide the answer.)
  for (const dir of [mine, wt]) assert.equal(f.sh('git status --porcelain', { cwd: dir }).out, '', dir)
  assert.ok(existsSync(join(wt, '.claude', 'settings.local.json')))
  assert.equal(existsSync(join(mine, '.gitignore')), false)

  // The rest of the plugin sees the unit: its name, its time log.
  assert.equal(f.run('session-title.sh', ['--print'], { cwd: wt }).out, 'MIN-1')
  const time = join(f.base, 'time')
  f.run('time-log.sh', [], { cwd: wt, env: { KEEL_TIME_DIR: time }, input: JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart', cwd: wt }) })
  assert.ok(existsSync(join(time, Object.keys(readRegistry(f.file).projects)[0], 'MIN-1.jsonl')))

  // Started again: the same unit and worktree. Not a reset. The session works in
  // the worktree, so the worktree's state.yaml is the live one: what the session
  // recorded there (a phase, a comment of its own) stays, byte for byte, and
  // the main checkout's stale copy is brought up to it.
  const rel = join('workflow', 'ada-lovelace', 'units', 'min-1', 'state.yaml')
  const statePath = join(mine, rel)
  const stale = readFileSync(statePath, 'utf8')
  const live = `${readFileSync(join(wt, rel), 'utf8').trimEnd()}
  - number: 1
    name: "user-context-generation"
    status: "COMPLETED"   # written by the session
    started_at: null
    ended_at: null
`
  writeFileSync(join(wt, rel), live)
  assert.equal(yaml.parse(stale).phases.length, 1)
  const again = start(f, mine, ['Add a dark mode toggle. It should remember the choice.'])
  assert.equal(again.status, 0, again.err + again.out)
  assert.match(again.out, /Resuming MIN-1/)
  assert.equal(again.worktree, wt)
  assert.equal(readFileSync(join(wt, rel), 'utf8'), live, "the worktree's state is untouched")
  assert.equal(readFileSync(statePath, 'utf8'), live, 'and the main checkout has it now')
  // By id too, and from inside the worktree.
  const byId = start(f, wt, ['anything', '--id', 'MIN-1'])
  assert.equal(byId.status, 0, byId.err + byId.out)
  assert.equal(readFileSync(join(wt, rel), 'utf8'), live)
  // With the worktree gone, the main checkout's copy is the one carried on.
  assert.deepEqual(yaml.parse(readFileSync(statePath, 'utf8')).phases.map((p: { number: number }) => p.number), [0, 1])

  // Other words: the next number. Another unit, never the first one's. (The prefix is the repository's folder name, mine: MIN.)
  const other = start(f, mine, ['unrelated work'], {})
  assert.equal(other.worktree, join(f.base, 'mine-worktree', 'min-2'))
  const clash = start(f, mine, ['Something else entirely'], {})
  assert.equal(clash.status, 0)
  const named = start(f, mine, ['Something else entirely', '--name', 'Unrelated work'])
  assert.equal(named.worktree, join(f.base, 'mine-worktree', 'min-4'), named.out + named.err)

  // A unit's worktree whose state cannot be matched is refused with the reason, not a bare exit.
  const lost = start(f, mine, ['A unit whose state points elsewhere'])
  const lostState = join(lost.worktree!, 'workflow', 'ada-lovelace', 'units', 'min-5', 'state.yaml')
  writeFileSync(lostState, readFileSync(lostState, 'utf8').replace(/^worktree_dir:.*$/m, 'worktree_dir: "~/somewhere/else"'))
  const refused = f.run('remove_worktree', [lost.worktree!], { cwd: mine })
  assert.equal(refused.status, 1)
  assert.match(refused.err, /No state\.yaml with matching worktree_dir/)
  assert.ok(existsSync(lost.worktree!))

  // And the worktree goes away the usual way, its workflow copied back. The
  // branch stays (no -D): in a repository with no remote the work is only there.
  writeFileSync(join(wt, 'workflow', 'ada-lovelace', 'units', 'min-1', 'notes.md'), 'kept\n')
  writeFileSync(join(wt, 'toggle.txt'), 'the work\n')
  git(wt, 'add', 'toggle.txt')
  git(wt, 'commit', '-q', '-m', 'work on the unit')
  const removed = f.run('remove_worktree', [wt], { cwd: mine })
  assert.equal(removed.status, 0, removed.err + removed.out)
  assert.equal(existsSync(wt), false)
  assert.ok(existsSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'min-1', 'notes.md')))

  // Come back to it later: the worktree is made again on the unit's own branch,
  // with the commit, and the state the main checkout kept.
  const back = start(f, mine, ['Add a dark mode toggle. It should remember the choice.'])
  assert.equal(back.status, 0, back.err + back.out)
  assert.match(back.out, /Resuming MIN-1/)
  assert.equal(back.worktree, wt)
  assert.equal(git(wt, 'branch', '--show-current'), 'min-1')
  assert.equal(readFileSync(join(wt, 'toggle.txt'), 'utf8'), 'the work\n')
  assert.deepEqual(yaml.parse(readFileSync(join(wt, rel), 'utf8')).phases.map((p: { number: number }) => p.number), [0, 1])
  assert.equal(yaml.parse(readFileSync(join(wt, rel), 'utf8')).worktree_dir, wt)
  // A branch that a worktree still holds is not taken twice.
  const twice = f.run('create-worktree', ['another-folder', '-b', 'min-1'], { cwd: mine })
  assert.equal(twice.status, 1)
  assert.match(twice.err, /checked out in another worktree/)
})

test('keel-start: a backlog entry, by its title or by --backlog', () => {
  const f = fixture()
  const mine = f.repo('mine')
  mkdirSync(join(mine, 'docs'))
  writeFileSync(
    join(mine, 'docs', 'backlog.md'),
    '# Backlog\n\n## app\n\n- **Board tabs share one set of listeners.** Today every tab\n  attaches its own.\n- **Fix the login page.** It breaks on Safari.\n',
  )
  git(mine, 'add', '-A')
  git(mine, 'commit', '-q', '-m', 'backlog')
  f.add(mine)
  f.imported()

  const list = f.run('keel-start', ['--list-backlog'], { cwd: mine })
  assert.match(list.out, /#1 {2}Board tabs share one set of listeners/)
  assert.match(list.out, /#2 {2}Fix the login page/)

  const r = start(f, mine, ['--backlog', '#2'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.worktree, join(f.base, 'mine-worktree', 'min-1'))
  const user = readdirSync(join(mine, 'workflow'))[0]
  const state = yaml.parse(readFileSync(join(mine, 'workflow', user, 'units', 'min-1', 'state.yaml'), 'utf8'))
  assert.equal(state.unit.name, 'Fix the login page')
  assert.equal(state.unit.description, '**Fix the login page.** It breaks on Safari.')
  assert.deepEqual(state.unit.source, { kind: 'backlog', ref: 'docs/backlog.md: Fix the login page', url: null })

  // Words that are an entry's title mean that entry.
  const byTitle = start(f, mine, ['board tabs share one set of listeners'])
  assert.equal(byTitle.status, 0, byTitle.err)
  const other = yaml.parse(
    readFileSync(join(mine, 'workflow', user, 'units', 'min-2', 'state.yaml'), 'utf8'),
  )
  assert.equal(other.unit.source.kind, 'backlog')

  const missing = start(f, mine, ['--backlog', 'no such entry'])
  assert.equal(missing.status, 1)
  assert.match(missing.err, /no single backlog entry matches/)
  assert.match(missing.err, /#2 {2}Fix the login page/)
})

test('keel-start: an item of a source the profile describes goes to that source\'s own start command', () => {
  const { f, kar, mine, unlisted } = withProfile({
    sources: [
      { name: 'tracker', recognises: '^([A-Za-z]+-[0-9]+|https://tracker\\.example/.+)$', start: '"$KEEL_PROFILE_DIR/start.sh"' },
      { name: 'chat', use: 'Messages are in the chat tool.', can: ['context'] },
    ],
  })
  const profileDir = join(f.base, 'profiles', 'ks-kar')
  writeFileSync(join(profileDir, 'start.sh'), `#!/bin/bash\necho "STARTED $* in $PWD" > "${join(f.base, 'started')}"\n`, { mode: 0o755 })
  const wt = f.worktree(kar, 'kar-wt')

  // From a worktree too: the source's command runs in the project's main checkout.
  const r = start(f, wt, ['KAR-12'])
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(readFileSync(join(f.base, 'started'), 'utf8').trim(), `STARTED KAR-12 --no-launch in ${kar}`)
  assert.equal(existsSync(join(kar, 'workflow', 'tester')), false, 'keel-start itself made no unit')

  // The same words in a project whose profile has no such source are just words.
  const plain = start(f, mine, ['KAR-12'])
  assert.equal(plain.status, 0, plain.err + plain.out)
  assert.equal(plain.worktree, join(f.base, 'mine-worktree', 'min-1'))

  // Not a project: nothing is made.
  const outside = start(f, unlisted, ['anything at all'])
  assert.equal(outside.status, 1)
  assert.match(outside.err, /not in a project on this Mac/)
  assert.equal(existsSync(join(unlisted, 'workflow')), false)
})

test("KarmaSuite's profile sends a Linear ticket to keel-start-ticket, and nothing else", () => {
  const profile = JSON.parse(readFileSync(resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite', 'profile.json'), 'utf8'))
  const linear = profile.sources.find((s: { name: string }) => s.name === 'linear')
  assert.equal(linear.start, 'keel-start-ticket')
  const recognises = new RegExp(linear.recognises)
  for (const item of ['KAR-123', 'kar-9', 'https://linear.app/karmasuite/issue/KAR-123/fix-bug-in-login']) {
    assert.ok(recognises.test(item), item)
  }
  for (const words of ['Fix KAR-123 properly', 'fix-2 the page', 'Add a dark mode toggle', 'https://example.com/KAR-1']) {
    assert.equal(recognises.test(words), false, words)
  }
  // Every source says how the agent uses it.
  for (const s of profile.sources) assert.ok(typeof s.name === 'string' && typeof s.use === 'string' && Array.isArray(s.can), s.name)
})

// ── 9. keel-project reid / set / add, and keel-time, as commands ────────────────

test('keel-project reid: renames the entry, moves the time logs, and is safe to run again', () => {
  const f = fixture()
  const mine = f.repo('mine', 'git@github.com:me/mine.git')
  const other = f.repo('other', 'git@github.com:me/other.git')
  const id = f.add(mine).id
  const otherId = f.add(other).id
  f.imported()
  const time = join(f.base, 'time')
  mkdirSync(join(time, id), { recursive: true })
  writeFileSync(join(time, id, 'ABC-1.jsonl'), '{"ts":1}\n')
  const env = { KEEL_TIME_DIR: time }
  const reid = (...args: string[]) => f.run('keel-project', ['reid', ...args], { cwd: mine, env })

  const bad = reid(id, 'Not An Id')
  assert.equal(bad.status, 2)
  assert.match(bad.err, /not a project id/)
  assert.equal(reid('nope-123', 'shared-id').status, 2)
  const clash = reid(id, otherId)
  assert.equal(clash.status, 2)
  assert.match(clash.err, /other remotes/)
  assert.equal(existsSync(join(time, id, 'ABC-1.jsonl')), true, 'a refusal moves nothing')

  // A running session's cache line names the old id; reid rewrites it.
  mkdirSync(join(time, '.sessions'), { recursive: true })
  writeFileSync(join(time, '.sessions', 'live'), `ABC-1\t/wf/state.yaml\t${id}\n`)
  writeFileSync(join(time, '.sessions', 'elsewhere'), 'XYZ-1\t/wf/state.yaml\tsome-other-project\n')
  const done = reid(id, 'shared-id')
  assert.equal(done.status, 0, done.err)
  assert.match(done.out, new RegExp(`Project ${id} is now shared-id`))
  assert.match(done.out, /1 running session/)
  assert.equal(readFileSync(join(time, '.sessions', 'live'), 'utf8'), 'ABC-1\t/wf/state.yaml\tshared-id\n')
  assert.equal(readFileSync(join(time, '.sessions', 'elsewhere'), 'utf8'), 'XYZ-1\t/wf/state.yaml\tsome-other-project\n')
  assert.equal(f.id(mine), 'shared-id')
  assert.equal(readFileSync(join(time, 'shared-id', 'ABC-1.jsonl'), 'utf8'), '{"ts":1}\n')
  assert.equal(existsSync(join(time, id)), false)

  // Again: already done, exit 0, nothing changes.
  const again = reid(id, 'shared-id')
  assert.equal(again.status, 0, again.err)
  assert.match(again.out, /Nothing to do/)
  // An earlier run that stopped before the logs moved: the next one finishes them.
  mkdirSync(join(time, id), { recursive: true })
  writeFileSync(join(time, id, 'ABC-2.jsonl'), '{"ts":2}\n')
  assert.equal(reid(id, 'shared-id').status, 0)
  assert.ok(existsSync(join(time, 'shared-id', 'ABC-2.jsonl')))
})

test('keel-project set: a switch, no question, the new switches printed', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const id = f.add(mine).id
  f.imported()
  const set = (...args: string[]) => f.run('keel-project', ['set', ...args], { cwd: mine })
  const off = set(id, 'board', 'off')
  assert.equal(off.status, 0, off.err)
  assert.match(off.out, /board off, backup on/)
  assert.equal(readRegistry(f.file).projects[id].board, false)
  assert.match(set(id, 'board', 'on').out, /board on, backup on/)
  assert.match(set(id, 'backup', 'off').out, /board on, backup off/)
  assert.equal(set(id, 'colour', 'on').status, 2)
  assert.equal(set(id, 'board', 'maybe').status, 2)
  assert.equal(set('nope-123', 'board', 'off').status, 2)
})

/**
 * A keel-board plugin folder whose bin/keel-board answers `projects find` with `answer` (and exit code `code`,
 * which every other call shares), seen through KEEL_ROOT_KEEL_BOARD. The unit-id calls answer too:
 * `list` with `opts.list` (default: no rows), `set-prefix` with `opts.setPrefix` (an exit code and the
 * stderr line), `next-unit` with the number `opts.number` (else the call counts up from `--at-least`,
 * and a second number is never handed out twice).
 */
function stubFlow(
  f: ReturnType<typeof fixture>,
  answer: string,
  code = 0,
  opts: { list?: string; setPrefix?: { code: number; err: string }; number?: number } = {},
) {
  const root = join(f.base, 'keel-board-stub')
  mkdirSync(join(root, 'bin'), { recursive: true })
  const sp = opts.setPrefix ?? { code: 0, err: '' }
  writeFileSync(
    join(root, 'bin', 'keel-board'),
    `#!/bin/bash
echo "$*" >> "${root}/calls"
[ ${code} = 0 ] || { echo "can't read the store (offline)" >&2; exit ${code}; }
case "$2" in
  list) echo '${opts.list ?? '[]'}' ;;
  set-prefix) [ ${sp.code} = 0 ] || { echo "${sp.err}" >&2; exit ${sp.code}; }; echo '{}' ;;
  next-unit) at=1; [ "$4" = "--at-least" ] && at="$5"; n=${opts.number ?? 0}; [ "$n" -ge "$at" ] || n="$at"; echo "{\\"number\\": $n}" ;;
  *) echo '${answer}' ;;
esac
`,
    { mode: 0o755 },
  )
  return { env: { KEEL_ROOT_KEEL_BOARD: root }, calls: () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : []) }
}

test('keel-project add: with keel-board set up it joins the project the store already has for the same remote', () => {
  const f = fixture()
  const repo = f.repo('mine', 'git@github.com:acme/mine.git')
  const flow = stubFlow(f, '{"uid":"mine-abc123","name":"The Mine","remotes":["github.com/acme/mine"]}')
  const r = f.run('keel-project', ['add', '--yes'], { cwd: repo, env: flow.env })
  assert.equal(r.status, 0, r.err + r.out)
  assert.match(r.out, /store has this project already \("The Mine"\): joining it with its id mine-abc123/)
  const entry = readRegistry(f.file).projects['mine-abc123']
  assert.equal(entry.name, 'The Mine')
  assert.deepEqual(entry.remotes, ['github.com/acme/mine'])
  // The store is asked for the repository, then for the other projects' prefixes, and gets this one's.
  assert.deepEqual(flow.calls(), ['projects find --json --remote github.com/acme/mine', 'projects list --json', 'projects set-prefix mine-abc123 MIN --json'])
  // The two old notes are gone.
  assert.doesNotMatch(r.out, /do not read this list yet|On your other Macs/)
})

test('keel-project add: no row in the store, no keel-board, or an unreachable store: a new id, with a note only for the last', () => {
  const none = fixture()
  const a = none.repo('a', 'git@github.com:acme/a.git')
  const noRow = none.run('keel-project', ['add', '--yes'], { cwd: a, env: stubFlow(none, '{}').env })
  assert.equal(noRow.status, 0, noRow.err + noRow.out)
  assert.match(noRow.out, /becomes a project on this Mac/)
  assert.doesNotMatch(noRow.out, /could not be asked/)
  assert.equal(Object.keys(readRegistry(none.file).projects).length, 1)

  const down = fixture()
  const b = down.repo('b', 'git@github.com:acme/b.git')
  const flow = stubFlow(down, '', 2)
  const r = down.run('keel-project', ['add', '--yes'], { cwd: b, env: flow.env })
  assert.equal(r.status, 0, r.err + r.out)
  assert.match(r.out, /The board's store could not be asked; the daemon realigns the id later \(keel-project reid\)/)
  assert.match(Object.keys(readRegistry(down.file).projects)[0], /^b-[a-z2-7]{6}$/)

  // No remote: nothing to ask by, so keel-board is not called.
  const local = fixture()
  const c = local.repo('c')
  const flow2 = stubFlow(local, '{"uid":"x-abc123"}')
  assert.equal(local.run('keel-project', ['add', '--yes'], { cwd: c, env: flow2.env }).status, 0)
  assert.deepEqual(flow2.calls().filter((c) => c.startsWith('projects find')), [])
  // --id given: not asked either.
  const given = fixture()
  const d = given.repo('d', 'git@github.com:acme/d.git')
  const flow3 = stubFlow(given, '{"uid":"x-abc123"}')
  assert.equal(given.run('keel-project', ['add', '--yes', '--id', 'mine-zzz999'], { cwd: d, env: flow3.env }).status, 0)
  assert.deepEqual(flow3.calls().filter((c) => c.startsWith('projects find')), [])
  assert.ok(readRegistry(given.file).projects['mine-zzz999'])
})

/** time-log lines: a session with a turn of `minutes`, from ts. */
function turn(ts: number, minutes: number): string {
  const ev = (t: number, event: string) => JSON.stringify({ ts: t, event, session: 's1', phase: '1' })
  return [ev(ts, 'SessionStart'), ev(ts + 1000, 'UserPromptSubmit'), ev(ts + minutes * 60_000, 'Stop')].join('\n') + '\n'
}

test('keel-time: reads the project folder, then the old name; --all covers every project; an ambiguous unit is said', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const other = f.repo('other')
  workflow(mine, 'ABC-1')
  const id = f.add(mine).id
  const otherId = f.add(other).id
  f.imported()
  const time = join(f.base, 'time')
  const T = Date.UTC(2026, 10, 1, 9, 0)
  const put = (rel: string, body: string) => {
    mkdirSync(join(time, rel, '..'), { recursive: true })
    writeFileSync(join(time, rel), body)
  }
  const env = { KEEL_TIME_DIR: time }
  const agent = (minutes: number) => minutes * 60_000 - 1000 // the turn starts a second in
  const json = (args: string[], cwd: string) => {
    const r = f.run('keel-time', [...args, '--json'], { cwd, env })
    return { ...r, data: r.out.startsWith('{') ? JSON.parse(r.out) : null }
  }

  // The unit's own folder (the current checkout's unit).
  put(`${id}/ABC-1.jsonl`, turn(T, 10))
  assert.equal(json([], mine).data.agentMs, agent(10))
  assert.equal(json([], mine).data.identifier, 'ABC-1')
  // By name, from the project's folder: the same log.
  assert.equal(json(['ABC-1'], mine).data.identifier, 'ABC-1')

  // The old flat file is read when the project's is not there; this folder's project first.
  put('OLD-1.jsonl', turn(T, 5))
  assert.equal(json(['OLD-1'], mine).status, 0)
  assert.equal(json(['OLD-1'], mine).data.agentMs, agent(5))
  // Outside a project: the only log of that unit, wherever it is.
  assert.equal(json(['ABC-1'], f.base).data.agentMs, agent(10))

  // Two projects with the same unit: outside a project it says so; in one it uses that one.
  put(`${otherId}/ABC-1.jsonl`, turn(T, 20))
  const amb = json(['ABC-1'], f.base)
  assert.equal(amb.status, 1)
  assert.match(amb.err, new RegExp(`more than one project: .*${id}.*${otherId}|more than one project: .*${otherId}.*${id}`))
  assert.equal(json(['ABC-1'], mine).data.agentMs, agent(10))
  assert.equal(json(['ABC-1'], other).data.agentMs, agent(20))

  // --all: every project's logs and the old ones, each once.
  const all = json(['--all'], f.base).data
  assert.deepEqual(Object.keys(all).sort(), [`${id}/ABC-1`, `${otherId}/ABC-1`, 'OLD-1'].sort())
  const text = f.run('keel-time', ['--all'], { cwd: f.base, env }).out
  assert.match(text, new RegExp(`ABC-1 \\(${id}\\)`))
  assert.match(text, /OLD-1/)

  // Nothing logged for a unit: a message and exit 1.
  const none = json(['NOPE-1'], mine)
  assert.equal(none.status, 1)
  assert.match(none.err, /No time logged for NOPE-1/)
})

test('keel-time --write: the figures go into state.yaml from the project\'s log, or the old one', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const dir = workflow(mine, 'ABC-1')
  const id = f.add(mine).id
  f.imported()
  const time = join(f.base, 'time')
  const T = Date.UTC(2026, 10, 1, 9, 0)
  const env = { KEEL_TIME_DIR: time }
  mkdirSync(time, { recursive: true })
  // Only the old file exists: it is read.
  writeFileSync(join(time, 'ABC-1.jsonl'), turn(T, 10))
  assert.equal(f.run('keel-time', ['--write'], { cwd: mine, env }).status, 0)
  const state = () => readFileSync(join(dir, 'state.yaml'), 'utf8')
  assert.match(state(), /time_spent|engaged_minutes/)
  // The project's own file wins once it is there.
  const before = state()
  mkdirSync(join(time, id))
  writeFileSync(join(time, id, 'ABC-1.jsonl'), turn(T, 30))
  assert.equal(f.run('keel-time', ['--write'], { cwd: mine, env }).status, 0)
  assert.notEqual(state(), before)
})

// ── 12. unit ids <PREFIX>-<n>: keel-project add / prefix, and keel-start ────────

/** The unit prefix of the one project in the registry (undefined when it has none). */
const prefixOf = (f: ReturnType<typeof fixture>, id?: string) => {
  const projects = Object.values(readRegistry(f.file).projects)
  return (id ? projects.find((p) => p.id === id) : projects[0])?.unitPrefix
}

/** Another project on this Mac that already holds `prefix`. */
function holding(f: ReturnType<typeof fixture>, prefix: string, name = 'other') {
  const dir = f.repo(name)
  const entry = f.add(dir)
  const reg = readRegistry(f.file)
  reg.projects[entry.id].unitPrefix = prefix
  writeRegistry(reg, f.file)
  return entry.id
}

test('keel-project add: the rule\'s prefix is kept when nothing clashes, and the store gets it', () => {
  const f = fixture()
  const repo = f.repo('agent-works', 'git@github.com:acme/agent-works.git')
  const flow = stubFlow(f, '{}')
  const r = f.run('keel-project', ['add', '--yes'], { cwd: repo, env: flow.env })
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(prefixOf(f), 'AGW')
  assert.match(r.out, /prefix {3}AGW {2}\(unit ids AGW-1, AGW-2, …\)/)
  const id = Object.keys(readRegistry(f.file).projects)[0]
  assert.deepEqual(flow.calls(), ['projects find --json --remote github.com/acme/agent-works', 'projects list --json', `projects set-prefix ${id} AGW --json`])
  // No keel-board on this Mac: the same prefix, kept locally, nothing said about the store.
  const g = fixture()
  const plain = g.run('keel-project', ['add', '--yes'], { cwd: g.repo('MyApp'), env: {} })
  assert.equal(plain.status, 0, plain.err + plain.out)
  assert.equal(prefixOf(g), 'MYA')
  assert.match(plain.out, /could not be asked/, 'the stub that cannot answer says so')
})

test('keel-project add: on a clash with no terminal the project is added without one, and the line says how to set it', () => {
  // Another project on this Mac holds AGW.
  const a = fixture()
  const other = holding(a, 'AGW')
  const r = a.run('keel-project', ['add', '--yes'], { cwd: a.repo('agent-works'), env: stubFlow(a, '{}').env })
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(prefixOf(a, Object.keys(readRegistry(a.file).projects).find((i) => i !== other)), undefined)
  assert.match(r.out, new RegExp(`No unit prefix yet: "AGW" is taken \\(project other \\(${other}\\) uses it\\)\\. Set one: keel-project prefix <up to 4 letters or digits>`))

  // The board's store has another project with it.
  const b = fixture()
  const viaStore = b.run('keel-project', ['add', '--yes'], { cwd: b.repo('agent-works'), env: stubFlow(b, '{}', 0, { list: '[{"uid":"third-cccccc","name":"Third","unitPrefix":"AGW"}]' }).env })
  assert.equal(viaStore.status, 0, viaStore.err + viaStore.out)
  assert.equal(prefixOf(b), undefined)
  assert.match(viaStore.out, /"AGW" is taken \(project Third \(third-cccccc\) uses it\)/)

  // A ticket key of the project: KarmaSuite's KAR.
  const c = fixture()
  c.profile('ks-kar', { name: 'Kar', project: { remotes: ['github.com/acme/karmasuite'] }, ticketPrefixes: ['KAR'] })
  const kar = c.run('keel-project', ['add', '--yes'], { cwd: c.repo('checkout', 'git@github.com:acme/karmasuite.git'), env: stubFlow(c, '{}').env })
  assert.equal(kar.status, 0, kar.err + kar.out)
  assert.equal(prefixOf(c), undefined)
  assert.match(kar.out, /"KAR" is taken \(it is a ticket key of this project \(KAR-123\)\)/)

  // ...and its workflow's ticket folders count without a profile.
  const d = fixture()
  const repo = d.repo('karmasuite')
  workflow(repo, 'KAR-9')
  const folders = d.run('keel-project', ['add', '--yes'], { cwd: repo })
  assert.equal(folders.status, 0, folders.err + folders.out)
  assert.equal(prefixOf(d), undefined)
  assert.match(folders.out, /ticket key of this project/)
})

test('keel-project add --prefix: given, checked, and kept; a clash or a bad one stops before anything is added', () => {
  const f = fixture()
  const flow = stubFlow(f, '{}')
  const repo = f.repo('agent-works')
  const ok = f.run('keel-project', ['add', '--yes', '--prefix', 'ws'], { cwd: repo, env: flow.env })
  assert.equal(ok.status, 0, ok.err + ok.out)
  assert.equal(prefixOf(f), 'WS')
  assert.ok(flow.calls().some((c) => / WS --json$/.test(c)))

  const g = fixture()
  holding(g, 'AGW')
  const clash = g.run('keel-project', ['add', '--yes', '--prefix', 'agw'], { cwd: g.repo('agent-works') })
  assert.equal(clash.status, 2)
  assert.match(clash.err, /--prefix agw: .*uses it/)
  assert.equal(Object.keys(readRegistry(g.file).projects).length, 1, 'nothing added')
  const bad = g.run('keel-project', ['add', '--yes', '--prefix', 'toolong'], { cwd: g.repo('agent-works') })
  assert.equal(bad.status, 2)
  assert.match(bad.err, /not a unit prefix/)
  // Already a project: --prefix is for `keel-project prefix`, and says so.
  const again = f.run('keel-project', ['add', '--yes', '--prefix', 'ZZ'], { cwd: repo })
  assert.equal(again.status, 2)
  assert.match(again.err, /already a project .*keel-project prefix ZZ/)
  assert.equal(prefixOf(f), 'WS')
})

test('keel-project add: joining a project the store has takes its prefix; the store refusing the new one stops the add; an offline store keeps it local', () => {
  const f = fixture()
  const repo = f.repo('mine', 'git@github.com:acme/mine.git')
  const flow = stubFlow(f, '{"uid":"mine-abc123","name":"The Mine","unitPrefix":"MNE"}', 0, { list: '[{"uid":"mine-abc123","name":"The Mine","unitPrefix":"MNE"}]' })
  const r = f.run('keel-project', ['add', '--yes'], { cwd: repo, env: flow.env })
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(prefixOf(f, 'mine-abc123'), 'MNE')
  assert.equal(flow.calls().some((c) => c.startsWith('projects set-prefix')), false, 'the store has it: nothing to write')
  // --id joins the same way (no `find`).
  const g = fixture()
  const byId = g.run('keel-project', ['add', '--yes', '--id', 'mine-abc123'], { cwd: g.repo('mine'), env: stubFlow(g, '{}', 0, { list: '[{"uid":"mine-abc123","name":"The Mine","unitPrefix":"MNE"}]' }).env })
  assert.equal(byId.status, 0, byId.err + byId.out)
  assert.equal(prefixOf(g, 'mine-abc123'), 'MNE')

  const h = fixture()
  const refused = h.run('keel-project', ['add', '--yes'], {
    cwd: h.repo('agent-works'),
    env: stubFlow(h, '{}', 0, { setPrefix: { code: 1, err: 'keel-board: refused: the prefix AGW is already used by project third-cccccc' } }).env,
  })
  assert.equal(refused.status, 2)
  assert.match(refused.err, /the board's store says: the prefix AGW is already used by project third-cccccc\. Nothing was added/)
  assert.deepEqual(Object.keys(readRegistry(h.file).projects), [])

  const i = fixture()
  const offline = i.run('keel-project', ['add', '--yes'], { cwd: i.repo('agent-works'), env: stubFlow(i, '{}', 0, { setPrefix: { code: 2, err: "keel-board: can't write the store (offline)" } }).env })
  assert.equal(offline.status, 0, offline.err + offline.out)
  assert.equal(prefixOf(i), 'AGW')
  assert.match(offline.out, /Not in the board's store yet \(keel-board: can't write the store \(offline\)\)/)
})

test('keel-project prefix: sets it in the list and the store; shows in show and list; refuses what clashes', () => {
  const f = fixture()
  const repo = f.repo('mine')
  const id = f.add(repo).id
  f.imported()
  const flow = stubFlow(f, '{}')
  const set = f.run('keel-project', ['prefix', 'agw'], { cwd: repo, env: flow.env })
  assert.equal(set.status, 0, set.err + set.out)
  assert.match(set.out, /unit ids are now AGW-1, AGW-2/)
  assert.equal(prefixOf(f), 'AGW')
  assert.deepEqual(flow.calls(), ['projects list --json', `projects set-prefix ${id} AGW --json`])
  assert.match(f.run('keel-project', ['show'], { cwd: repo }).out, /prefix {3}AGW/)
  assert.equal(JSON.parse(f.run('keel-project', ['list', '--json'], { cwd: repo }).out)[0].unitPrefix, 'AGW')
  assert.match(f.run('keel-project', ['list'], { cwd: repo }).out, /prefix {3}AGW/)
  // Changing it: units made already keep their ids.
  assert.match(f.run('keel-project', ['prefix', 'NEW'], { cwd: repo, env: flow.env }).out, /unit ids are now NEW-1/)
  assert.equal(prefixOf(f), 'NEW')

  // By id, from elsewhere.
  assert.equal(f.run('keel-project', ['prefix', 'BY', '--project', id], { cwd: f.base, env: flow.env }).status, 0)
  assert.equal(prefixOf(f), 'BY')

  // What it refuses, and changes nothing.
  const bad = f.run('keel-project', ['prefix', 'toolong'], { cwd: repo, env: flow.env })
  assert.equal(bad.status, 2)
  assert.match(bad.err, /not a unit prefix/)
  assert.equal(f.run('keel-project', ['prefix', 'A-B'], { cwd: repo }).status, 2)
  assert.equal(f.run('keel-project', ['prefix', 'X', '--project', 'nope-123'], { cwd: repo }).status, 2)
  assert.equal(f.run('keel-project', ['prefix', 'X'], { cwd: f.base }).status, 2, 'not in a project')
  holding(f, 'OTH')
  const mine = f.run('keel-project', ['prefix', 'oth'], { cwd: repo, env: flow.env })
  assert.equal(mine.status, 2)
  assert.match(mine.err, /already used by project .*other/)
  const viaStore = f.run('keel-project', ['prefix', 'THI'], { cwd: repo, env: stubFlow(f, '{}', 0, { list: '[{"uid":"third-cccccc","name":"Third","unitPrefix":"THI"}]' }).env })
  assert.equal(viaStore.status, 2)
  assert.match(viaStore.err, /THI is taken \(project Third \(third-cccccc\) uses it\)/)
  const refused = f.run('keel-project', ['prefix', 'RAC'], { cwd: repo, env: stubFlow(f, '{}', 0, { setPrefix: { code: 1, err: 'keel-board: refused: the prefix RAC is already used by project fourth-dddddd' } }).env })
  assert.equal(refused.status, 2)
  assert.match(refused.err, /the board's store says/)
  assert.equal(prefixOf(f, id), 'BY', 'a refusal changes nothing')
  // Offline: kept in the list, said so.
  const offline = f.run('keel-project', ['prefix', 'OFF'], { cwd: repo, env: stubFlow(f, '{}', 0, { setPrefix: { code: 2, err: 'keel-board: the store has no row for project x yet' } }).env })
  assert.equal(offline.status, 0, offline.err)
  assert.equal(prefixOf(f, id), 'OFF')
  assert.match(offline.out, /Not in the board's store yet/)
})

/** A project 'mine' (no remote, no profile) whose first unit goes through keel-start. */
function unitProject(more: { prefix?: string; board?: boolean } = {}) {
  const f = fixture()
  const mine = f.repo('mine')
  git(mine, 'config', 'user.name', 'Ada Lovelace')
  const entry = f.add(mine)
  f.imported()
  const reg = readRegistry(f.file)
  if (more.prefix) reg.projects[entry.id].unitPrefix = more.prefix
  if (more.board === false) reg.projects[entry.id].board = false
  writeRegistry(reg, f.file)
  return { f, mine, id: entry.id }
}

test('keel-start: a project with no prefix gets the rule\'s, keeps it (list and store) and numbers from the store', () => {
  const { f, mine, id } = unitProject()
  const flow = stubFlow(f, '{}', 0, { number: 41 })
  const r = start(f, mine, ['Add a dark mode toggle'], flow.env)
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.worktree, join(f.base, 'mine-worktree', 'min-41'))
  assert.equal(git(r.worktree!, 'branch', '--show-current'), 'min-41')
  assert.equal(prefixOf(f), 'MIN')
  assert.deepEqual(flow.calls(), ['projects list --json', `projects set-prefix ${id} MIN --json`, `projects next-unit ${id} --at-least 1 --json`])
  assert.match(r.out, /unit ids are MIN-1, MIN-2/)
  const state = yaml.parse(readFileSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'min-41', 'state.yaml'), 'utf8'))
  assert.equal(state.unit.identifier, 'MIN-41')
  assert.equal(state.unit.name, 'Add a dark mode toggle', 'the title stays the title')

  // The prefix is known now: the store is asked for the number only. At least one past
  // the highest number in a unit folder or a local branch, any case.
  git(mine, 'branch', 'min-60')
  const second = start(f, mine, ['Fix the login page'], stubFlow(f, '{}', 0, { number: 3 }).env)
  assert.equal(second.status, 0, second.err + second.out)
  assert.equal(second.worktree, join(f.base, 'mine-worktree', 'min-61'), 'the store said 3 but this Mac has seen 60: at-least lifts it')
  const calls = stubFlow(f, '{}').calls()
  assert.ok(calls.includes(`projects next-unit ${id} --at-least 61 --json`), calls.join('\n'))
})

test('keel-start: without the store the number is the highest in this project\'s folders and branches plus one', () => {
  const { f, mine } = unitProject({ prefix: 'AGW' })
  // The default stub cannot answer: keel-board is not set up.
  const first = start(f, mine, ['First thing'])
  assert.equal(first.status, 0, first.err + first.out)
  assert.equal(first.worktree, join(f.base, 'mine-worktree', 'agw-1'))
  assert.match(first.out, /store could not give a number \(keel-board: not set up here\): using AGW-1/)
  assert.equal(start(f, mine, ['Second thing']).worktree, join(f.base, 'mine-worktree', 'agw-2'))
  // A unit folder seen only in a worktree, a branch with no folder, and numbers of other prefixes or slugs.
  const wt = start(f, mine, ['Third thing']).worktree!
  mkdirSync(join(wt, 'workflow', 'ada-lovelace', 'units', 'agw-20'), { recursive: true })
  git(mine, 'branch', 'agw-30')
  mkdirSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'AGW-99-not-a-number'), { recursive: true })
  mkdirSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'fix-the-login-page'), { recursive: true })
  git(mine, 'branch', 'KAR-500')
  const next = start(f, mine, ['Fourth thing'])
  assert.equal(next.worktree, join(f.base, 'mine-worktree', 'agw-31'))
})

test('keel-start: the board switch off asks no store for a number; --id overrides; a unit started again keeps its id; slug units stay', () => {
  const { f, mine, id } = unitProject({ prefix: 'AGW', board: false })
  // A unit from before prefixes.
  const old = join(mine, 'workflow', 'ada-lovelace', 'units', 'fix-the-login-page')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'state.yaml'), readFileSync(join(SCRIPTS_DIR, 'unit-state.schema.json'), 'utf8').slice(0, 0) + 'unit:\n  identifier: "fix-the-login-page"\n  name: "Fix the login page"\n  source:\n    kind: prompt\nphases: []\n')
  const flow = stubFlow(f, '{}', 0, { number: 77 })
  const r = start(f, mine, ['Something new'], flow.env)
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.worktree, join(f.base, 'mine-worktree', 'agw-1'))
  assert.deepEqual(flow.calls(), [], 'no store call at all: the prefix is known and the board is off')
  // The same words again: the unit it made.
  const again = start(f, mine, ['Something new'], flow.env)
  assert.match(again.out, /Resuming AGW-1/)
  // The slug unit, by its own words and by --id: untouched, still itself.
  const slug = start(f, mine, ['Fix the login page'], flow.env)
  assert.match(slug.out, /Resuming fix-the-login-page/)
  const byId = start(f, mine, ['x', '--id', 'agw-1'], flow.env)
  assert.match(byId.out, /Resuming AGW-1/, '--id finds a unit by its identifier in any case')
  const custom = start(f, mine, ['Anything', '--id', 'Release 2.0'], flow.env)
  assert.equal(custom.worktree, join(f.base, 'mine-worktree', 'release-2-0'))
  assert.equal(git(custom.worktree!, 'branch', '--show-current'), 'release-2-0')
  const customState = yaml.parse(readFileSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'release-2-0', 'state.yaml'), 'utf8'))
  assert.equal(customState.unit.identifier, 'RELEASE-2-0', '--id in any case: identifier upper case, folder and branch lower case')
  // A first unit, as a ticket's: identifier AGW-1, folder, worktree and branch agw-1.
  const first = yaml.parse(readFileSync(join(mine, 'workflow', 'ada-lovelace', 'units', 'agw-1', 'state.yaml'), 'utf8'))
  assert.equal(first.unit.identifier, 'AGW-1')
  assert.deepEqual(readdirSync(join(mine, 'workflow', 'ada-lovelace', 'units')).sort(), ['agw-1', 'fix-the-login-page', 'release-2-0'])
  assert.equal(flow.calls().filter((c) => c.startsWith('projects next-unit')).length, 0)
  assert.ok(id)
})

test('keel-start: a prefix that clashes stops with the exact words, makes nothing, and writes nothing', () => {
  const { f, mine } = unitProject()
  const other = holding(f, 'MIN')
  const r = start(f, mine, ['Add a dark mode toggle'])
  assert.equal(r.status, 1)
  assert.equal(
    r.err,
    `This project has no unit prefix yet, and "MIN" is taken (project other (${other}) uses it). Run once in a terminal: keel-project prefix <up to 4 letters or digits>`,
  )
  assert.equal(existsSync(join(mine, 'workflow')), false)
  assert.equal(existsSync(join(f.base, 'mine-worktree')), false)
  assert.equal(prefixOf(f, Object.keys(readRegistry(f.file).projects).find((i) => i !== other)), undefined)
  // The store's rows count as well.
  const g = unitProject()
  const viaStore = start(g.f, g.mine, ['Add a dark mode toggle'], stubFlow(g.f, '{}', 0, { list: '[{"uid":"third-cccccc","name":"Third","unitPrefix":"MIN"}]' }).env)
  assert.equal(viaStore.status, 1)
  assert.match(viaStore.err, /"MIN" is taken \(project Third \(third-cccccc\) uses it\)\. Run once in a terminal/)
  // A prefix the person sets then lets it through.
  assert.equal(g.f.run('keel-project', ['prefix', 'MNE'], { cwd: g.mine }).status, 0)
  assert.equal(start(g.f, g.mine, ['Add a dark mode toggle']).worktree, join(g.f.base, 'mine-worktree', 'mne-1'))
})

test('keel-start: a project whose store row already has a prefix (another Mac set it) takes it', () => {
  const { f, mine, id } = unitProject()
  const flow = stubFlow(f, '{}', 0, { list: `[{"uid":"${id}","name":"mine","unitPrefix":"ZED"}]` })
  const r = start(f, mine, ['Add a dark mode toggle'], flow.env)
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(r.worktree, join(f.base, 'mine-worktree', 'zed-1'))
  assert.equal(prefixOf(f), 'ZED')
  assert.equal(flow.calls().some((c) => c.startsWith('projects set-prefix')), false)
})

test('keel-start: a profile\'s ticketPrefixes keep the prefix off a ticket key', () => {
  const f = fixture()
  f.profile('ks-kar', { name: 'Kar', project: { remotes: ['github.com/acme/karmasuite'] }, ticketPrefixes: ['KAR'] })
  const repo = f.repo('checkout', 'git@github.com:acme/karmasuite.git')
  f.add(repo)
  f.imported()
  const r = start(f, repo, ['Add a dark mode toggle'])
  assert.equal(r.status, 1)
  assert.match(r.err, /"KAR" is taken \(it is a ticket key of this project \(KAR-123\)\)\. Run once in a terminal: keel-project prefix/)
})

test('KarmaSuite\'s profile names its ticket key', () => {
  const profile = JSON.parse(readFileSync(resolve(SCRIPTS_DIR, '..', '..', 'ks-karmasuite', 'profile.json'), 'utf8'))
  assert.deepEqual(profile.ticketPrefixes, ['KAR'])
})
