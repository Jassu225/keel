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
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import yaml from 'yaml'

import { SCRIPTS_DIR } from './env.js'
import { listedPlugins, pluginOn, pluginsOn, resolvePromptRef, unappliedList } from './plugin-refs.js'
// @ts-expect-error a plain-Node module without types
import { pluginsOn as mjsPluginsOn } from './plugin-list.mjs'
import { profileFor } from './profile.js'
import { sourceRefusal } from './source-guard.js'
import { findByRoot, planAdd, planSetProfile, readRegistry, resolveProject, writeRegistry, type Registry } from './project.js'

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
  const cfg = join(home, '.keel', 'config')
  const file = join(cfg, 'projects.json')
  mkdirSync(cfg, { recursive: true })
  const profileDirs: string[] = []
  // keel-board, unless a test brings its own stub: one that cannot answer. Without it
  // keel-root would find this clone's real board/ beside the scripts.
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
  // linear, slack and grain count only while their plugin is installed (found) and switched on.
  const linear = fakePlugin(f, 'keel-linear', { 'README.md': 'x\n' })
  const slack = fakePlugin(f, 'keel-slack', { 'README.md': 'x\n' })
  switchOn(kar, 'keel-linear')
  const env = { ...linear.env, ...slack.env }
  const context = (cwd: string) => JSON.parse(f.run('project-context', [], { cwd, env }).out)
  assert.deepEqual(context(kar), { listed: true, id: karId, root: kar, sources: ['linear'] }, 'keel-slack found but not switched on')
  assert.deepEqual(context(wt), { listed: true, id: karId, root: kar, sources: ['linear'] })
  switchOn(kar, 'keel-linear', 'keel-slack')
  assert.deepEqual(context(kar), { listed: true, id: karId, root: kar, sources: ['linear', 'slack'] })
  assert.deepEqual(context(mine), { listed: true, id: mineId, root: mine, sources: [] }, 'on the list, no profile: no sources')
  assert.deepEqual(context(unlisted), { listed: false })
  assert.deepEqual(context(f.base), { listed: false })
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
  assert.deepEqual(lines.map((l) => JSON.parse(l).app), ['claude', undefined], 'the app is on a start or a prompt only')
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
  // A board that says the backup is on and records what it is asked to archive.
  const bin = join(f.base, 'board', 'bin')
  const calls = join(f.base, 'keel-board-calls')
  mkdirSync(bin, { recursive: true })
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
  const env = { KEEL_BOARD_DATA: data, KEEL_ROOT_KEEL_BOARD: join(f.base, 'board') }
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
  assert.equal(f.sh('ksp_flow_data_dir').out, join(f.home, '.keel', 'plugins', 'keel', 'data', 'board'))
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
  // Only the worktree's own task list: the rest of the checkout's settings.local.json
  // is not copied (a worktree session reads the checkout's file).
  const settings = JSON.parse(readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf8'))
  assert.deepEqual(settings, { env: { CLAUDE_CODE_TASK_LIST_ID: `${f.id(kar)}-me-kar-1-thing` } }, 'a new worktree: <project id>-<branch with / as ->')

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

/** A repo with a real origin (a bare one beside it) that moved on by a commit since the last fetch: `latest`. */
function behindOrigin(f: ReturnType<typeof fixture>, branch = 'main') {
  const origin = join(f.base, 'origin.git'), other = join(f.base, 'other')
  const dir = f.repo('work/app', origin)
  git(f.base, 'init', '-q', '--bare', '-b', branch, origin)
  if (branch !== 'main') git(dir, 'branch', '-m', branch)
  git(dir, 'push', '-q', '-u', 'origin', branch)
  git(f.base, 'clone', '-q', origin, other)
  git(other, 'commit', '-q', '--allow-empty', '-m', 'newer')
  git(other, 'push', '-q', 'origin', branch)
  f.add(dir)
  const at = (d: string, ref = 'HEAD') => git(d, 'rev-parse', ref).toString().trim()
  return { dir, origin, other, at, old: at(dir), latest: at(other), wt: (name: string) => join(f.base, 'work/app-worktree', name) }
}

test('create-worktree: a new branch starts from the latest main on origin, whatever the main checkout is on, and leaves that checkout alone', () => {
  const f = fixture()
  const r = behindOrigin(f)
  git(r.dir, 'checkout', '-q', '-b', 'something-else')
  const made = f.run('create-worktree', ['t-1'], { cwd: r.dir })
  assert.equal(made.status, 0, made.err)
  assert.equal(r.at(r.wt('t-1')), r.latest)
  assert.equal(r.at(r.dir), r.old, 'the main checkout did not move')
  assert.equal(r.at(r.dir, 'main'), r.old, 'nor did its main')
  assert.throws(() => git(r.wt('t-1'), 'rev-parse', '--abbrev-ref', '@{u}'), 'a push must not go to main')
  // A base that is named wins.
  const named = f.run('create-worktree', ['t-2', 'something-else'], { cwd: r.dir })
  assert.equal(named.status, 0, named.err)
  assert.equal(r.at(r.wt('t-2')), r.old)
  // The ticket's own branch on origin still comes first.
  git(r.other, 'checkout', '-q', '-b', 't-3')
  git(r.other, 'commit', '-q', '--allow-empty', '-m', 'work on t-3')
  git(r.other, 'push', '-q', 'origin', 't-3')
  const again = f.run('create-worktree', ['t-3'], { cwd: r.dir })
  assert.equal(again.status, 0, again.err)
  assert.equal(r.at(r.wt('t-3')), r.at(r.other))
})

test('create-worktree: commits on the local main that are not pushed come along; when origin moved on too, origin wins and it says so', () => {
  const f = fixture()
  const r = behindOrigin(f)
  git(r.dir, 'commit', '-q', '--allow-empty', '-m', 'mine')
  const split = f.run('create-worktree', ['t-1'], { cwd: r.dir })
  assert.equal(split.status, 0, split.err)
  assert.equal(r.at(r.wt('t-1')), r.latest)
  assert.match(split.err, /local main has commits that are not on origin/)
  git(r.dir, 'reset', '-q', '--hard', 'origin/main')
  git(r.dir, 'commit', '-q', '--allow-empty', '-m', 'mine')
  const ahead = f.run('create-worktree', ['t-2'], { cwd: r.dir })
  assert.equal(ahead.status, 0, ahead.err)
  assert.equal(r.at(r.wt('t-2')), r.at(r.dir))
})

test('create-worktree: origin out of reach, it starts from the last copy of main and says so; another default branch is followed', () => {
  const f = fixture()
  const r = behindOrigin(f)
  git(r.dir, 'checkout', '-q', '-b', 'something-else')
  git(r.dir, 'commit', '-q', '--allow-empty', '-m', 'not main')
  git(r.dir, 'remote', 'set-url', 'origin', join(f.base, 'gone.git'))
  const off = f.run('create-worktree', ['t-1'], { cwd: r.dir })
  assert.equal(off.status, 0, off.err)
  assert.equal(r.at(r.wt('t-1')), r.old)
  assert.match(off.err, /Could not fetch the latest main: starting from the copy of \d{4}-\d\d-\d\d/)

  const g = fixture()
  const d = behindOrigin(g, 'develop')
  git(d.dir, 'remote', 'set-head', 'origin', 'develop')
  const made = g.run('create-worktree', ['t-1'], { cwd: d.dir })
  assert.equal(made.status, 0, made.err)
  assert.equal(d.at(d.wt('t-1')), d.latest)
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
  // Any other name is Claude's default everywhere, with no copy of the checkout's
  // settings.local.json (a worktree session reads the checkout's).
  mkdirSync(join(kar, '.claude'), { recursive: true })
  writeFileSync(join(kar, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['x'] } }))
  const scratch = create(kar, 'scratch').out
  assert.equal(scratch, join(kar, '.claude', 'worktrees', 'scratch'))
  assert.equal(existsSync(join(scratch, '.claude', 'settings.local.json')), false)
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
  assert.match(inKar, /## Pull Requests/, 'the part for every session but a master')
  const master = sessionStart(f, karWt, { KEEL_MASTER_LAUNCH: 'x' })
  assert.match(master, /# Keel Plugin Rules/)
  assert.doesNotMatch(master, /## Pull Requests/, "a master in Codex doesn't get it")
  assert.match(inKar, /# Kar Rules\nAlways sum with MathUtils\./)
  assert.doesNotMatch(inKar, /NOT A RULES FILE/, 'only files inside the profile plugin')
  assert.match(inKar, /the Linear key is missing/)
  // A launcher already passed the Keel rules: the project's own are still the hook's to add.
  const launched = sessionStart(f, kar, { KEEL_RULES_APPENDED: '1' })
  assert.doesNotMatch(launched, /# Keel Plugin Rules|## Pull Requests/)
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
  assert.match(missing, /keel project plugins add ks-kar@karmasuite/)
  // Both switched on: nothing to say.
  settings({ 'keel@keel': true, 'ks-kar@karmasuite': true })
  assert.doesNotMatch(sessionStart(f, kar), /not switched on/)
  // The workflow plugin loaded another way (no setting to compare with): nothing is claimed.
  settings({})
  assert.doesNotMatch(sessionStart(f, kar), /not switched on/)
})

test('session start: no KarmaSuite text in the Keel rules', () => {
  const rules = ['keel-rules.md', 'keel-rules-ticket.md'].map((f) => readFileSync(join(SCRIPTS_DIR, '..', 'rules', f), 'utf8')).join('\n')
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

test('keel-claude: a ticket session gets the ticket part, and the auto-mode page while auto.on is set; a master gets neither', () => {
  const f = fixture()
  const mine = f.repo('mine')
  f.add(mine)
  f.imported()
  const wt = f.worktree(mine, 'abc-1-x')
  const dir = join(wt, 'workflow', 'me', 'tickets', 'abc-1')
  mkdirSync(dir, { recursive: true })
  const state = (auto: string) => writeFileSync(join(dir, 'state.yaml'), `version: 2\nticket:\n  identifier: ABC-1\n  url: https://example.com/ABC-1\nworktree_dir: ${wt}\n${auto}phases: []\n`)
  const prompt = (args: string[] = []) => {
    const out = launch(f, wt, {}, args)
    return readFileSync(out[out.indexOf('--append-system-prompt-file') + 1], 'utf8')
  }
  state('')
  const plain = prompt()
  assert.ok(plain.includes('# Keel Plugin Rules') && plain.includes('## Pull Requests'))
  assert.ok(!plain.includes('# Auto-mode page\n'))
  state('auto: { on: true, since: "2026-12-24T00:00:00Z", by: you }\n')
  assert.ok(prompt().includes('\n# Auto-mode page\n'), 'the flow form')
  state('auto:\n  on: true\n')
  assert.ok(prompt().includes('\n# Auto-mode page\n'), 'the block form')
  const master = prompt(['--local-plugin', 'keel-master'])
  assert.ok(master.includes('# Keel Plugin Rules'))
  assert.ok(!master.includes('## Pull Requests') && !master.includes('# Auto-mode page\n'))
  state('auto:\n  on: false\n')
  assert.ok(!prompt().includes('# Auto-mode page\n'))
})

test('keel-claude: --append-rules files join the Keel rules in one system-prompt file; alone outside a project', () => {
  const f = fixture()
  const mine = f.repo('mine')
  const unlisted = f.repo('unlisted')
  f.add(mine)
  f.imported()
  const extra = join(f.base, 'master-rules.md')
  writeFileSync(extra, 'MASTER ONLY RULE')
  const read = (args: string[]) => {
    const i = args.indexOf('--append-system-prompt-file')
    assert.ok(i >= 0, 'a system-prompt file is passed')
    assert.equal(args.filter((a) => a === '--append-system-prompt-file').length, 1, 'only one')
    assert.ok(!args.includes('--append-rules'), 'the option is keel-claude\'s own, never passed to claude')
    return readFileSync(args[i + 1], 'utf8')
  }
  const joined = read(launch(f, mine, {}, ['--append-rules', extra]))
  assert.ok(joined.includes('MASTER ONLY RULE'))
  assert.ok(joined.indexOf('MASTER ONLY RULE') > 0, 'after the Keel rules')
  // Outside a project on the list there are no Keel rules: the file is passed as it is.
  assert.equal(read(launch(f, unlisted, {}, ['--append-rules', extra])), 'MASTER ONLY RULE')
})

test('keel-claude: keel-master loads from Keel\'s copy through its link, else from the marketplace\'s; a project\'s own one always from its marketplace', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const put = (p: string, v: unknown) => {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(v))
  }
  const plug = (dir: string, name: string) => put(join(dir, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0' })
  const market = (name: string, plugin: string) => {
    const dir = join(f.home, '.claude', 'plugins', 'marketplaces', name)
    put(join(dir, '.claude-plugin', 'marketplace.json'), { name, plugins: [{ name: plugin, source: `./plugins/${plugin}` }] })
    plug(join(dir, 'plugins', plugin), plugin)
    return { dir, plugin: join(dir, 'plugins', plugin) }
  }
  const keel = market('keel', 'keel-master')
  const other = market('other', 'x-master')
  const known = (keelSource: string) =>
    put(join(f.home, '.claude', 'plugins', 'known_marketplaces.json'), {
      keel: { source: { source: keelSource }, installLocation: keel.dir },
      other: { source: { source: 'github' }, installLocation: other.dir },
    })
  known('github')
  put(join(f.home, '.claude', 'settings.json'), { enabledPlugins: { 'keel@keel': true } })
  const bin = join(f.base, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\nprintf \'%s\\n\' "$@" "master=$KEEL_ROOT_KEEL_MASTER"\n', { mode: 0o755 })
  const go = (more: Record<string, string> = {}) => {
    const r = f.run('keel-claude', ['--local-plugin', 'keel-master', '--local-plugin', 'x-master', 'hi'], { cwd: kar, env: { ...more, PATH: `${bin}:${process.env.PATH ?? ''}` } })
    assert.equal(r.status, 0, r.err)
    const out = r.out.split('\n')
    return { dirs: out.filter((_, i) => out[i - 1] === '--plugin-dir'), root: out.find((l) => l.startsWith('master='))?.slice(7), out: r.out }
  }

  // No copy yet: the marketplace's.
  const before = go()
  assert.deepEqual(before.dirs, [keel.plugin, other.plugin])
  assert.equal(before.root, keel.plugin)
  assert.match(before.out, /"keel-master@inline":true/)

  // Keel's copy: the link itself, for the session too, whatever the starting session had.
  const code = join(f.home, '.keel', 'plugins', 'keel-master', 'code')
  plug(join(code, '1.0.0'), 'keel-master')
  symlinkSync('1.0.0', join(code, 'current'))
  const copy = go({ KEEL_ROOT_KEEL_MASTER: '/elsewhere' })
  assert.deepEqual(copy.dirs, [join(code, 'current'), other.plugin])
  assert.equal(copy.root, join(code, 'current'))

  // A `keel` directory marketplace is not looked at; the dev marker's clone comes before the copy.
  known('directory')
  assert.deepEqual(go().dirs, [join(code, 'current'), other.plugin])
  known('github')
  const clone = join(f.base, 'clone')
  plug(join(clone, 'plugins', 'keel-master'), 'keel-master')
  put(join(f.cfg, 'dev.json'), { root: clone })
  assert.deepEqual(go().dirs, [join(clone, 'plugins', 'keel-master'), other.plugin])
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
  // The default folder (no KEEL_BOARD_DATA) is <home>/.keel/plugins/keel/data/board.
  const mac = join(f.home, '.keel', 'plugins', 'keel', 'data', 'board')
  mkdirSync(mac, { recursive: true })
  writeFileSync(join(f.home, '.keel', 'config', 'device.json'), JSON.stringify({ deviceCount: 3, label: 'C' }))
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

test("keel-claude: Claude Code's own task list is on; a value of the person's own stays", () => {
  const f = fixture()
  const mine = f.repo('mine')
  f.add(mine)
  f.imported()
  const bin = join(f.base, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/bash\necho "todo=${CLAUDE_CODE_ENABLE_TODO_TOOLS:-}"\n', { mode: 0o755 })
  const go = (value: string) => f.run('keel-claude', ['hi'], { cwd: mine, env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: value, PATH: `${bin}:${process.env.PATH ?? ''}` } }).out
  assert.match(go(''), /^todo=1$/m)
  assert.match(go('0'), /^todo=0$/m)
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
  assert.equal(c?.fix, 'keel setup apply')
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
  assert.match(c?.fix ?? '', /keel project add$/)

  writeFileSync(f.file, '{ not json')
  c = projects()
  assert.equal(c?.ok, false)
  assert.equal(c?.level, 'error')
  // A writer never goes over a broken list (it must be fixed or removed first).
  assert.throws(() => writeRegistry({ v: 1, projects: {} }, f.file), /not valid JSON/)
  assert.equal(readFileSync(f.file, 'utf8'), '{ not json')
  rmSync(f.file)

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
  assert.match(r.out, /The board's store could not be asked; the daemon realigns the id later \(keel project reid\)/)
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
  assert.match(r.out, new RegExp(`No unit prefix yet: "AGW" is taken \\(project other \\(${other}\\) uses it\\)\\. Set one: keel project prefix <up to 4 letters or digits>`))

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
  assert.match(again.err, /already a project .*keel project prefix ZZ/)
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
  writeFileSync(join(old, 'state.yaml'), 'unit:\n  identifier: "fix-the-login-page"\n  name: "Fix the login page"\n  source:\n    kind: prompt\nphases: []\n')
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
  assert.equal(first.version, 2, 'started in the newest workflow version')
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
    `This project has no unit prefix yet, and "MIN" is taken (project other (${other}) uses it). Ask the user for one (1 to 4 letters or digits, starting with a letter), then run: keel project prefix <P>`,
  )
  assert.equal(existsSync(join(mine, 'workflow')), false)
  assert.equal(existsSync(join(f.base, 'mine-worktree')), false)
  assert.equal(prefixOf(f, Object.keys(readRegistry(f.file).projects).find((i) => i !== other)), undefined)
  // The store's rows count as well.
  const g = unitProject()
  const viaStore = start(g.f, g.mine, ['Add a dark mode toggle'], stubFlow(g.f, '{}', 0, { list: '[{"uid":"third-cccccc","name":"Third","unitPrefix":"MIN"}]' }).env)
  assert.equal(viaStore.status, 1)
  assert.match(viaStore.err, /"MIN" is taken \(project Third \(third-cccccc\) uses it\)\. Ask the user for one/)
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
  assert.match(r.err, /"KAR" is taken \(it is a ticket key of this project \(KAR-123\)\)\. Ask the user for one .*then run: keel project prefix <P>/)
})

// ── 12. a profile of the new shape: keelProfile in the list (docs/project-layers-contract.md) ──

/** Gives the project of `dir` a keelProfile (and whatever else of the entry `more` holds). */
function setProfile(f: ReturnType<typeof fixture>, dir: string, keelProfile: unknown, more: Record<string, unknown> = {}) {
  const reg = readRegistry(f.file)
  Object.assign(reg.projects[f.id(dir)], { keelProfile, ...more })
  writeRegistry(reg, f.file)
}

/** A plugin folder keel-root finds through KEEL_ROOT_<NAME>; returns it and the env that names it. */
function fakePlugin(f: ReturnType<typeof fixture>, name: string, files: Record<string, string | { body: string; mode: number }>) {
  const dir = join(f.base, 'plugins', name)
  mkdirSync(dir, { recursive: true })
  for (const [rel, v] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), typeof v === 'string' ? v : v.body, typeof v === 'string' ? undefined : { mode: v.mode })
  }
  return { dir, env: { [`KEEL_ROOT_${name.toUpperCase().replace(/-/g, '_')}`]: dir } }
}

/** Switch plugins on in the project of `checkout` (added before): its shared list as this Mac applied it. */
function switchOn(checkout: string, ...names: string[]) {
  const file = join(dirname(checkout), 'home', '.keel', 'config', 'projects.json')
  const reg = readRegistry(file)
  const entry = findByRoot(reg, checkout, join(dirname(checkout), 'home'))
  assert.ok(entry, `switchOn: ${checkout} is not on the list yet`)
  Object.assign(entry, { keelPluginsApplied: names.map((n) => `${n}@mkt`) })
  writeRegistry(reg, file)
}

test('new shape: ksp_profile_kind/json/get read the entry\'s keelProfile, with the overrides on top; the legacy helpers stay legacy', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  git(kar, 'remote', 'add', 'origin', 'git@github.com:acme/kar.git')
  const legacy = workflowRepo(f, 'legacy')
  git(legacy, 'remote', 'add', 'origin', 'git@github.com:acme/legacy.git')
  const none = workflowRepo(f, 'none')
  f.add(kar)
  f.add(legacy)
  f.add(none)
  f.imported()
  // A legacy profile that names kar's remote exists too: the keelProfile wins, nothing of the file is read.
  const legacyDir = f.profile('ks-kar', { name: 'Old', project: { remotes: ['github.com/acme/kar', 'github.com/acme/legacy'] }, rules: ['old.md'], worktree: { dir: '../old' } })
  const profile = {
    ticketPrefixes: ['KAR'],
    worktree: { dir: '../kar-trees', ticket_names: true, copy: ['a'] },
    sources: [{ name: 'tracker', can: ['context'] }, { name: 'chat' }],
    knowledge: { path: '~/git/docs' },
  }
  setProfile(f, kar, profile, { overrides: { 'worktree.dir': '~/wt/kar', 'knowledge.path': '/kb', 'plugins.x.y': 'ignored here' } })
  const karWt = f.worktree(kar, 'kar-wt')

  for (const dir of [kar, karWt]) {
    assert.equal(f.sh(`ksp_profile_kind "${dir}"`).out, 'new')
    const json = JSON.parse(f.sh(`ksp_profile_json "${dir}"`).out)
    assert.deepEqual(json, { ...profile, worktree: { ...profile.worktree, dir: '~/wt/kar' }, knowledge: { path: '/kb' } })
    assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${dir}"`).out, '~/wt/kar')
    assert.equal(f.sh(`ksp_profile_get '.worktree.ticket_names' "${dir}"`).out, 'true')
    assert.equal(f.sh(`ksp_profile_get '[.sources[].name]' "${dir}"`).out, '["tracker","chat"]')
    assert.equal(f.sh(`ksp_profile_get '.rules' "${dir}"`).status, 1, 'the legacy file is not read')
    assert.equal(f.sh(`ksp_has_profile "${dir}"`).status, 0)
    // legacy only: no profile.json for this project
    assert.equal(f.sh(`ksp_profile_file "${dir}"`).out, join(legacyDir, 'profile.json'), 'ksp_profile_file still means the file lookup')
  }
  // the TypeScript twin answers the same
  const found = profileFor(kar, f.profileOpts())!
  assert.equal(found.kind, 'new')
  assert.deepEqual(found.profile, JSON.parse(f.sh(`ksp_profile_json "${kar}"`).out))
  assert.equal(found.file, undefined)

  // a project without a keelProfile: legacy, exactly as before
  assert.equal(f.sh(`ksp_profile_kind "${legacy}"`).out, 'legacy')
  assert.deepEqual(JSON.parse(f.sh(`ksp_profile_json "${legacy}"`).out), JSON.parse(readFileSync(join(legacyDir, 'profile.json'), 'utf8')))
  assert.equal(f.sh(`ksp_profile_get '.name' "${legacy}"`).out, 'Old')
  const legacyFound = profileFor(legacy, f.profileOpts())!
  assert.equal(legacyFound.kind, 'legacy')
  assert.equal(legacyFound.file, join(legacyDir, 'profile.json'))
  // no profile at all
  assert.equal(f.sh(`ksp_profile_kind "${none}"`).status, 1)
  assert.equal(f.sh(`ksp_profile_json "${none}"`).status, 1)
  assert.equal(f.sh(`ksp_has_profile "${none}"`).status, 1)
  assert.equal(profileFor(none, f.profileOpts()), null)

  // a keelProfile that is not an object is not a profile: the lookup is the legacy one
  setProfile(f, kar, 'nonsense', { overrides: {} })
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`).out, 'legacy')
  assert.equal(profileFor(kar, f.profileOpts())?.kind, 'legacy')
  // an empty object is a profile that says nothing
  setProfile(f, kar, {})
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`).out, 'new')
  assert.equal(f.sh(`ksp_profile_json "${kar}"`).out, '{}')
  assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${kar}"`).status, 1)
  // overrides on an empty profile build the object
  setProfile(f, kar, {}, { overrides: { 'worktree.dir': '/x' } })
  assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${kar}"`).out, '/x')
  assert.deepEqual(profileFor(kar, f.profileOpts())!.profile, { worktree: { dir: '/x' } })
})

test('new shape: ksp_plugin_on and ksp_ref_file answer as the TypeScript references do', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/a.md': '# A\n', 'rules/b.txt': 'x', 'top.md': 'top\n' })
  const off = fakePlugin(f, 'off', { 'a.md': 'off\n' })
  writeFileSync(join(f.base, 'outside.md'), 'secret')
  symlinkSync(join(f.base, 'outside.md'), join(rp.dir, 'leak.md'))
  symlinkSync(join(rp.dir, 'rules', 'a.md'), join(rp.dir, 'alias.md'))
  const env = { ...rp.env, ...off.env }
  switchOn(kar, 'rp', 'gone')
  // what Claude Code has on says nothing
  mkdirSync(join(f.home, '.claude'), { recursive: true })
  writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'user-one@mkt': true, 'off@mkt': true } }))
  const karWt = f.worktree(kar, 'kar-wt')

  for (const [name, want] of [['rp', true], ['gone', true], ['user-one', false], ['off', false], ['keel', true], ['unknown', false]] as const) {
    for (const dir of [kar, karWt]) assert.equal(f.sh(`ksp_plugin_on "${name}" "${dir}"`, { env }).status === 0, want, `ksp_plugin_on ${name} in ${dir}`)
    assert.equal(pluginOn(name, kar, { home: f.home, env: f.env() }), want, `pluginOn ${name}`)
  }

  const refs = [
    'rp:rules/a.md', 'rp:top.md', 'rp:alias.md', 'rp:leak.md', 'rp:rules/b.txt', 'rp:rules/missing.md', 'rp:rules', 'rp:../x.md', 'rp:rules/../top.md',
    'rp:/etc/hosts.md', 'off:a.md', 'gone:a.md', 'nocolon', ':a.md', 'rp:',
  ]
  const opts = { home: f.home, env: { ...f.env(), ...env } }
  for (const ref of refs) {
    for (const dir of [kar, karWt]) {
      const sh = f.sh(`ksp_ref_file "${ref}" "${dir}"`, { env })
      assert.equal(sh.status === 0 ? sh.out : null, resolvePromptRef(ref, kar, opts), `${ref} from ${dir}`)
    }
  }
  assert.equal(f.sh(`ksp_ref_file "rp:rules/a.md" "${kar}"`, { env }).out, join(rp.dir, 'rules', 'a.md'))
  assert.equal(f.sh(`ksp_ref_file "rp:alias.md" "${kar}"`, { env }).out, join(rp.dir, 'rules', 'a.md'), 'the real path')
  assert.equal(f.sh(`ksp_ref_file "rp:leak.md" "${kar}"`, { env }).status, 1)
  // not a project: nothing
  assert.equal(f.sh(`ksp_ref_file "rp:top.md" "${f.base}"`, { env }).status, 1)
})

test('new shape: keel-project profile --json prints kind, and dir and file only for a legacy profile', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  git(kar, 'remote', 'add', 'origin', 'git@github.com:acme/kar.git')
  const mine = workflowRepo(f, 'mine')
  const none = workflowRepo(f, 'none')
  f.add(kar)
  f.add(mine)
  f.add(none)
  f.imported()
  const dir = f.profile('ks-kar', { name: 'Kar', project: { remotes: ['github.com/acme/kar'] }, rules: ['r.md'] })

  const legacy = JSON.parse(f.run('keel-project', ['profile', '--json'], { cwd: kar }).out)
  assert.deepEqual(Object.keys(legacy).sort(), ['dir', 'file', 'kind', 'profile'])
  assert.equal(legacy.kind, 'legacy')
  assert.equal(legacy.dir, dir)
  assert.equal(legacy.file, join(dir, 'profile.json'))
  assert.deepEqual(legacy.profile.rules, ['r.md'])

  setProfile(f, kar, { rules: ['p:r.md'], worktree: { dir: 'x' } }, { overrides: { 'worktree.dir': 'y' } })
  const fresh = JSON.parse(f.run('keel-project', ['profile', '--json'], { cwd: kar }).out)
  assert.deepEqual(fresh, { kind: 'new', profile: { rules: ['p:r.md'], worktree: { dir: 'y' } } })
  const shown = f.run('keel-project', ['profile'], { cwd: kar })
  assert.equal(shown.status, 0, shown.err)
  assert.match(shown.out, /keelProfile of/)

  assert.deepEqual(JSON.parse(f.run('keel-project', ['profile', '--json'], { cwd: none }).out || '{}'), {})
})

test('new shape: project-context lists the sources of a keelProfile', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  setProfile(f, kar, { sources: [{ name: 'tracker', can: ['context'] }, { name: 'chat' }] })
  const r = f.run('project-context', [kar])
  assert.deepEqual(JSON.parse(r.out), { listed: true, id: f.id(kar), root: kar, sources: ['tracker', 'chat'] })
})

test('new shape, session start: each rules reference that resolves is loaded; one that does not is skipped with a note', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/kar.md': '# Kar Rules\nAlways sum with MathUtils.\n', 'rules/two.md': 'Second rule file.\n' })
  const off = fakePlugin(f, 'off', { 'rules/x.md': 'NOT SWITCHED ON\n' })
  switchOn(kar, 'rp')
  setProfile(f, kar, { rules: ['rp:rules/kar.md', 'off:rules/x.md', 'rp:rules/missing.md', 'rp:../outside.md', 'rp:rules/two.md'], sources: [{ name: 'linear' }] })
  const env = { ...rp.env, ...off.env }
  const r = f.run('ensure-setup.sh', [], { cwd: f.worktree(kar, 'kar-wt'), env, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: kar }) })
  assert.equal(r.status, 0, r.err)
  const ctx = JSON.parse(r.out).hookSpecificOutput.additionalContext as string
  assert.match(ctx, /# Keel Plugin Rules/)
  assert.match(ctx, /# Kar Rules\nAlways sum with MathUtils\./)
  assert.match(ctx, /Second rule file\./)
  assert.ok(ctx.indexOf('Kar Rules') < ctx.indexOf('Second rule file'), 'in the profile\'s order')
  assert.doesNotMatch(ctx, /NOT SWITCHED ON/)
  assert.match(r.err, /off:rules\/x\.md does not resolve/)
  assert.match(r.err, /rp:rules\/missing\.md does not resolve/)
  assert.match(r.err, /rp:\.\.\/outside\.md does not resolve/)
  assert.match(ctx, /the Linear key is missing/, 'a source of a keelProfile counts for the Linear key check')
  // The profile plugin note of the legacy shape does not apply: there is no profile plugin.
  assert.doesNotMatch(ctx, /is not switched on in this folder/)
})

test('new shape: create-worktree takes dir (~/ and the override), copy and nothing of before or setup', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  writeFileSync(join(kar, '.gitignore'), 'workflow/\nnotes/\nsmuggled\n.claude/\n')
  git(kar, 'commit', '-q', '-am', 'ignores')
  mkdirSync(join(kar, 'notes'))
  writeFileSync(join(kar, 'notes', 'n.md'), 'n\n')
  workflow(kar, 'KAR-1')
  // before/setup (or a copy leading out) can never be in a checked profile; if a hand
  // edit smuggles them in, create-worktree checks first and makes no worktree at all.
  setProfile(f, kar, { worktree: { dir: '~/new-trees', copy: ['notes', '../escape'], before: ['touch smuggled'], setup: ['touch smuggled'] } })
  const refused = f.run('create-worktree', ['kar-1'], { cwd: kar })
  assert.equal(refused.status, 1)
  assert.match(refused.err, /worktree\.before/)
  assert.equal(existsSync(join(kar, 'smuggled')), false)
  setProfile(f, kar, { worktree: { dir: '~/new-trees', copy: ['notes'] } })

  const where = f.run('create-worktree', ['--print-path', 'kar-1'], { cwd: kar })
  assert.equal(where.out, join(f.home, 'new-trees', 'kar-1'), '~/ is this Mac\'s home')
  const reg = readRegistry(f.file)
  reg.projects[f.id(kar)].overrides = { 'worktree.dir': join(f.base, 'override-trees') }
  writeRegistry(reg, f.file)
  assert.equal(f.run('create-worktree', ['--print-path', 'kar-1'], { cwd: kar }).out, join(f.base, 'override-trees', 'kar-1'), 'this Mac\'s override wins')

  const made = f.run('create-worktree', ['kar-1'], { cwd: kar })
  assert.equal(made.status, 0, made.err)
  const wt = join(f.base, 'override-trees', 'kar-1')
  assert.ok(existsSync(join(wt, 'notes', 'n.md')), 'copy')
  assert.equal(existsSync(join(kar, 'smuggled')), false)
  assert.equal(existsSync(join(wt, 'smuggled')), false)
})

test('new shape: worktree-create.sh reads ticket_names from the keelProfile', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const existing = f.worktree(kar, 'kar-7-some-ticket')
  const create = (name: string) => f.run('worktree-create.sh', [], { cwd: kar, input: JSON.stringify({ name, cwd: kar }) })
  assert.equal(create('KAR-7').out, join(kar, '.claude', 'worktrees', 'KAR-7'), 'a keelProfile without ticket_names: Claude\'s default')
  setProfile(f, kar, { worktree: { ticket_names: true } })
  assert.equal(create('KAR-7').out, existing)
})

test('new shape: keel-start runs a source\'s <plugin>:<command> as the plugin\'s declared file; nothing else', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const started = join(f.base, 'started')
  const rp = fakePlugin(f, 'rp', {
    'keel-plugin.json': JSON.stringify({ commands: { go: 'scripts/go', plain: 'scripts/plain' } }),
    'scripts/go': { body: `#!/bin/bash\necho "STARTED $* in $PWD" > "${started}"\n`, mode: 0o755 },
    'scripts/plain': { body: 'x', mode: 0o644 },
  })
  switchOn(kar, 'rp')
  const recognises = '^[A-Z]+-[0-9]+$'
  setProfile(f, kar, { sources: [{ name: 'tracker', recognises, start: 'rp:go' }] })
  const r = start(f, f.worktree(kar, 'kar-wt'), ['KAR-12'], rp.env)
  assert.equal(r.status, 0, r.err + r.out)
  assert.equal(readFileSync(started, 'utf8').trim(), `STARTED KAR-12 --no-launch in ${kar}`)

  // not executable, not declared, plugin not switched on: it stops, and starts nothing
  rmSync(started)
  for (const start_ of ['rp:plain', 'rp:undeclared', 'bare-command']) {
    setProfile(f, kar, { sources: [{ name: 'tracker', recognises, start: start_ }] })
    const bad = start(f, kar, ['KAR-12'], rp.env)
    assert.equal(bad.status, 1, start_)
    assert.match(bad.err, /does not resolve here/, start_)
  }
  setProfile(f, kar, { sources: [{ name: 'tracker', recognises, start: 'rp:go' }] })
  switchOn(kar)
  assert.equal(start(f, kar, ['KAR-12'], rp.env).status, 1)
  assert.equal(existsSync(started), false)
})

test('new shape: source guard and ticket prefixes read the keelProfile', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  switchOn(kar, 'keel-linear')
  setProfile(f, kar, { ticketPrefixes: ['KAR'], sources: [{ name: 'linear' }] })
  const opts = { file: f.file, home: f.home, env: f.env() }
  assert.equal(sourceRefusal('linear', kar, opts), null)
  assert.match(sourceRefusal('slack', kar, opts) ?? '', /does not use slack\. Its sources are: .*linear/)
  // the repository is called kar, so the rule's prefix is KAR: taken by the profile's ticketPrefixes
  const r = start(f, kar, ['Add a dark mode toggle'])
  assert.equal(r.status, 1)
  assert.match(r.err, /"KAR" is taken \(it is a ticket key of this project \(KAR-123\)\)/)
})

test('new shape: claude-keel-master appends master.rules references that resolve, and says about the rest', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/master.md': '# Master rules\n' })
  switchOn(kar, 'rp', 'keel', 'keel-board')
  setProfile(f, kar, { master: { plugins: [], rules: ['rp:rules/master.md', 'rp:rules/gone.md'] } })
  // keel and keel-board installed in the project, as the launcher requires
  const plugins = join(f.home, '.claude', 'plugins')
  mkdirSync(plugins, { recursive: true })
  writeFileSync(
    join(plugins, 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'keel@keel': [{ scope: 'local', projectPath: kar }], 'keel-board@keel': [{ scope: 'local', projectPath: kar }] } }),
  )
  const masterDir = join(f.base, 'data', 'master', f.id(kar))
  const r = f.run('claude-keel-master', ['--project', f.id(kar), '--dry-run', '--no-viewer'], { cwd: kar, env: { ...rp.env, KEEL_MASTER_DIR: masterDir } })
  assert.equal(r.status, 0, r.err + r.out)
  assert.match(r.out, new RegExp(`--append-rules ${join(rp.dir, 'rules', 'master.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(r.err, /master\.rules names rp:rules\/gone\.md, which does not resolve/)
  // keel-master's instructions go into the system prompt, before the project's own rules, and its module is told so.
  assert.match(r.out, /KEEL_MASTER_INSTRUCTED=1/)
  assert.match(r.out, /--append-rules \S+\/instructions\.md --append-rules \S+\/rules\/master\.md/)
  const text = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'codex-master.mjs'), 'instructions', kar], { cwd: kar, encoding: 'utf8', env: f.env({ ...rp.env, KEEL_MASTER_DIR: '/m', KEEL_MASTER_HANDOFFS: '/m/h', KEEL_MASTER_PROJECT: 'kar-1', KEEL_MASTER_PROJECT_NAME: 'kar', KEEL_MASTER_NAME: 'kar-master' }) })
  assert.match(text.stdout, /^# You are kar-master\n/)
  assert.doesNotMatch(text.stdout, /\{\{|This master runs in Codex/)
})

// ── 11. project layers, the write side (docs/project-layers-contract.md: sections 1, 5, 8) ──

/** keel-board's data folder for this fixture (named by KEEL_BOARD_DATA): the last good copy and projects-sync.json live there. */
function boardData(f: ReturnType<typeof fixture>) {
  const dir = join(f.base, 'bd')
  mkdirSync(dir, { recursive: true })
  return { dir, env: { KEEL_BOARD_DATA: dir } }
}

function putFile(dir: string, rel: string, body: string, mode = 0o644) {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body, { mode })
  chmodSync(join(dir, rel), mode)
}

test('a broken projects.json: hooks read keel-board\'s last good copy, the session says so, and writers refuse', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  setProfile(f, kar, { ticketPrefixes: ['KAR'] })
  const id = f.id(kar)
  const { dir, env } = boardData(f)
  const good = readFileSync(f.file, 'utf8')
  assert.equal(f.sh('ksp_registry_broken', { env }).status, 1, 'a list that parses is not broken')
  assert.equal(f.sh('ksp_registry_read', { env }).out, f.file)

  const bad = '{\n  "v": 1,\n  oops\n}\n'
  writeFileSync(f.file, bad)
  // No copy yet: the list cannot be read, so nothing is a project, and the session line says so.
  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).status, 1)
  assert.equal(f.sh('ksp_registry_read', { env }).out, f.file)
  const why = f.sh('ksp_registry_broken', { env })
  assert.equal(why.status, 0)
  assert.match(why.out, /parse error|line \d+/i, 'jq says where')
  const noCopy = sessionStart(f, kar, env)
  assert.match(noCopy, /project list .*projects\.json is not valid JSON/)
  assert.match(noCopy, /no last good copy/)
  assert.doesNotMatch(noCopy, /no project on the list yet/, 'not the misleading "run setup" line')

  // With the daemon's copy: the same answers as before it broke, and the session line says which copy is read.
  writeFileSync(join(dir, 'projects.last-good.json'), good)
  assert.equal(f.sh('ksp_registry_read', { env }).out, join(dir, 'projects.last-good.json'))
  assert.equal(f.sh(`ksp_project_root "${kar}"`, { env }).out, kar)
  assert.equal(f.sh(`ksp_project_id "${kar}"`, { env }).out, id)
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`, { env }).out, 'new')
  assert.equal(f.sh(`ksp_profile_get '.ticketPrefixes[0]' "${kar}"`, { env }).out, 'KAR')
  assert.equal(JSON.parse(f.run('project-context', [kar], { env }).out).listed, true)
  const withCopy = sessionStart(f, kar, env)
  assert.match(withCopy, /not valid JSON/)
  assert.match(withCopy, /last good copy is in use/)
  assert.match(withCopy, /# Keel Plugin Rules/, 'the project still gets its rules')

  // keel-project reads it too, with a note; every writer refuses, naming the file and the line, and nothing changes.
  const list = f.run('keel-project', ['list', '--json'], { cwd: kar, env })
  assert.equal(list.status, 0, list.err)
  assert.match(list.err, /last good copy/)
  assert.equal((JSON.parse(list.out) as unknown[]).length, 1)
  for (const [args, cwd] of [
    [['remove', id, '--yes'], kar],
    [['set', id, 'board', 'off'], kar],
    [['override', 'set', 'worktree.dir', '/x'], kar],
    [['profile', 'set', 'ticketPrefixes', '["X"]'], kar],
    [['sync-write'], kar],
  ] as [string[], string][]) {
    const w = f.run('keel-project', args, { cwd, env, input: JSON.stringify({ id, settings: {} }) })
    assert.equal(w.status, 2, `${args.join(' ')}: ${w.out}`)
    assert.match(w.err, /projects\.json is not valid JSON \(line 3, column \d+\)/, args.join(' '))
  }
  assert.equal(readFileSync(f.file, 'utf8'), bad, 'left as it was')
  assert.equal(existsSync(`${f.file}.lock`), false)
  // Fixed: the writers work again.
  writeFileSync(f.file, good)
  assert.equal(f.run('keel-project', ['override', 'set', 'worktree.dir', '/x'], { cwd: kar, env }).status, 0)
})

function legacyWorld(more: Record<string, unknown> = {}) {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  git(kar, 'remote', 'add', 'origin', 'git@github.com:acme/kar.git')
  f.add(kar)
  f.imported()
  const dir = f.profile('ks-kar', {
    name: 'Kar',
    project: { remotes: ['github.com/acme/kar'] },
    neon: { a: 1 },
    ticketPrefixes: ['KAR'],
    worktree: { dir: '../kar-trees', copy: ['.env'], before: ['true'], setup: ['true'] },
    rules: ['rules/kar.md'],
    sources: [{ name: 'linear', can: ['start'], recognises: '^KAR-[0-9]+$', start: 'keel-start-ticket', use: 'Use Linear.' }],
    master: { rules: ['rules/master.md'] },
    ...more,
  })
  putFile(dir, '.claude-plugin/plugin.json', JSON.stringify({ name: 'ks-kar' }))
  putFile(dir, 'rules/kar.md', '# Kar\n')
  putFile(dir, 'rules/master.md', '# Master\n')
  putFile(dir, 'rules/sources/linear.md', '# Linear\n')
  putFile(dir, 'keel-plugin.json', JSON.stringify({ events: { 'worktree-setup': { after: 'scripts/setup.sh' } } }))
  putFile(dir, 'scripts/setup.sh', '#!/bin/bash\n', 0o755)
  // linear is a valid source only while keel-linear is installed and switched on.
  const linear = fakePlugin(f, 'keel-linear', { 'README.md': 'x\n' })
  switchOn(kar, 'ks-kar', 'keel-linear')
  const env = { KEEL_ROOT_KS_KAR: dir, KEEL_ROOT_KEEL: join(SCRIPTS_DIR, '..'), ...linear.env }
  return { f, kar, dir, env }
}

const IMPORTED = {
  ticketPrefixes: ['KAR'],
  worktree: { dir: '../kar-trees', copy: ['.env'] },
  rules: ['ks-kar:rules/kar.md', 'ks-kar:rules/sources/linear.md'],
  sources: [{ name: 'linear', can: ['start'], recognises: '^KAR-[0-9]+$', start: 'keel:start-ticket' }],
  master: { rules: ['ks-kar:rules/master.md'] },
}

test('keel-project profile import: the legacy profile.json becomes the keelProfile, or is refused with every problem and nothing written', () => {
  const { f, kar, dir, env } = legacyWorld()
  const legacyText = readFileSync(join(dir, 'profile.json'), 'utf8')
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`, { env }).out, 'legacy')

  const dry = f.run('keel-project', ['profile', 'import', '--dry-run'], { cwd: kar, env })
  assert.equal(dry.status, 0, dry.err)
  assert.deepEqual(JSON.parse(dry.out), IMPORTED)
  assert.equal(readRegistry(f.file).projects[f.id(kar)].keelProfile, undefined, '--dry-run writes nothing')

  const done = f.run('keel-project', ['profile', 'import'], { cwd: kar, env })
  assert.equal(done.status, 0, done.err)
  assert.match(done.out, /Imported .*profile\.json as the keelProfile of/)
  assert.deepEqual(readRegistry(f.file).projects[f.id(kar)].keelProfile, IMPORTED)
  assert.equal(readFileSync(join(dir, 'profile.json'), 'utf8'), legacyText, 'the plugin\'s own file is not changed')
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`, { env }).out, 'new')
  assert.equal(JSON.parse(f.run('keel-project', ['profile', 'show', '--json'], { cwd: kar, env }).out).kind, 'new')
  // and the result passes the checks the other commands run
  assert.equal(f.run('keel-project', ['profile', 'check'], { cwd: kar, env }).status, 0)

  const again = f.run('keel-project', ['profile', 'import'], { cwd: kar, env })
  assert.equal(again.status, 1)
  assert.match(again.err, /has a keelProfile already/)

  // --from names the folder when the project has no legacy lookup of its own; --project works from anywhere.
  const w = legacyWorld()
  const sync = f.run('keel-project', ['profile', 'import', '--dry-run', '--from', dir, '--project', f.id(kar)], { cwd: f.base, env })
  assert.equal(sync.status, 1, 'a project with a keelProfile already')
  assert.deepEqual(JSON.parse(w.f.run('keel-project', ['profile', 'import', '--dry-run', '--from', w.dir, '--project', w.f.id(w.kar)], { cwd: w.f.base, env: w.env }).out), IMPORTED)
})

test('keel-project profile import: refuses a source `use` without its file, setup with no plugin to do it, a start no plugin declares, and a profile inside the project', () => {
  const noFile = legacyWorld()
  rmSync(join(noFile.dir, 'rules', 'sources', 'linear.md'))
  const r1 = noFile.f.run('keel-project', ['profile', 'import'], { cwd: noFile.kar, env: noFile.env })
  assert.equal(r1.status, 1)
  assert.match(r1.err, /sources\[0\]: has a `use` text, but ks-kar:rules\/sources\/linear\.md does not exist/)
  assert.match(r1.err, /ks-kar:rules\/sources\/linear\.md/)
  assert.equal(readRegistry(noFile.f.file).projects[noFile.f.id(noFile.kar)].keelProfile, undefined, 'nothing written')
  const dry = noFile.f.run('keel-project', ['profile', 'import', '--dry-run'], { cwd: noFile.kar, env: noFile.env })
  assert.equal(dry.status, 1, '--dry-run also exits 1 on problems')
  assert.ok(JSON.parse(dry.out), 'and still prints what it would write')

  const noEvents = legacyWorld()
  putFile(noEvents.dir, 'keel-plugin.json', JSON.stringify({}))
  const r2 = noEvents.f.run('keel-project', ['profile', 'import'], { cwd: noEvents.kar, env: noEvents.env })
  assert.equal(r2.status, 1)
  assert.match(r2.err, /no plugin switched on in this project declares events\.worktree-setup/)

  const noStart = legacyWorld({ sources: [{ name: 'linear', can: ['start'], start: 'some-tool', use: 'x' }] })
  const r3 = noStart.f.run('keel-project', ['profile', 'import'], { cwd: noStart.kar, env: noStart.env })
  assert.equal(r3.status, 1)
  assert.match(r3.err, /sources\[0\]\.start: no plugin switched on in this project declares a command "some-tool"/)

  const off = legacyWorld()
  switchOn(off.kar)
  const r4 = off.f.run('keel-project', ['profile', 'import'], { cwd: off.kar, env: off.env })
  assert.equal(r4.status, 1)
  assert.match(r4.err, /plugin ks-kar is not switched on in this project/)

  // A profile folder inside the project is never read.
  const inside = legacyWorld()
  const copy = join(inside.kar, 'my-profile')
  mkdirSync(copy)
  writeFileSync(join(copy, 'profile.json'), readFileSync(join(inside.dir, 'profile.json'), 'utf8'))
  const r5 = inside.f.run('keel-project', ['profile', 'import', '--from', copy], { cwd: inside.kar, env: inside.env })
  assert.equal(r5.status, 1)
  assert.match(r5.err, /inside the project itself/)
})

test('keel-project profile set, unset, check and show: refused when the result has a problem; a project on a profile.json is sent to import', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/a.md': '# A\n' })
  switchOn(kar, 'rp')
  const env = rp.env
  const id = f.id(kar)
  const cli = (args: string[], cwd = kar) => f.run('keel-project', args, { cwd, env })
  const profile = () => readRegistry(f.file).projects[id].keelProfile

  assert.equal(cli(['profile', 'show']).status, 1, 'no profile yet')
  assert.equal(cli(['profile', 'show', '--json']).out, '{}')
  assert.equal(cli(['profile', 'check', '--json']).out, JSON.stringify({ ok: true, problems: [] }), 'nothing to check is not a problem')
  const first = cli(['profile', 'set', 'ticketPrefixes', '["KAR"]'])
  assert.equal(first.status, 0, first.err)
  assert.deepEqual(profile(), { ticketPrefixes: ['KAR'] })
  assert.equal(cli(['profile', 'set', 'worktree.dir', '../trees']).status, 0, 'text that is not JSON is a string')
  assert.equal(cli(['profile', 'set', 'worktree.ticket_names', 'true']).status, 0)
  assert.equal(cli(['profile', 'set', 'rules', '["rp:rules/a.md"]']).status, 0)
  assert.deepEqual(profile(), { ticketPrefixes: ['KAR'], worktree: { dir: '../trees', ticket_names: true }, rules: ['rp:rules/a.md'] })

  // Refused: a reference that does not resolve, an escaping copy, an unknown field, a bad shape. Every problem is listed; nothing changes.
  const before = readFileSync(f.file, 'utf8')
  const gone = cli(['profile', 'set', 'rules', '["rp:rules/a.md","rp:rules/none.md","off:x.md"]'])
  assert.equal(gone.status, 1)
  assert.match(gone.err, /rules\[1\]: .*does not exist in plugin rp/)
  assert.match(gone.err, /rules\[2\]: plugin off is not switched on/)
  for (const [path, value, why] of [
    ['worktree.copy', '["../x"]', /worktree\.copy\[0\]/],
    ['neon', '{"a":1}', /neon: not a field of a profile/],
    ['worktree.before', '["x"]', /worktree\.before: not a field of a profile/],
    ['sources', '[{"name":"s","use":"t"}]', /sources\[0\]\.use: not a field of a profile/],
    ['ticketPrefixes', '7', /ticketPrefixes: must be a list of strings/],
  ] as const) {
    const r = cli(['profile', 'set', path, value])
    assert.equal(r.status, 1, `${path}: ${r.err}`)
    assert.match(r.err, why, path)
  }
  assert.equal(readFileSync(f.file, 'utf8'), before)

  // unset: allowed when what is left is good, refused when it is not (here: one bad entry stays whatever else is unset)
  assert.equal(cli(['profile', 'unset', 'worktree.ticket_names']).status, 0)
  assert.equal(cli(['profile', 'unset', 'worktree.ticket_names']).out.includes('nothing to do'), true)
  assert.equal(cli(['profile', 'unset', 'rules']).status, 0)
  assert.equal(profile()?.rules, undefined)
  assert.equal(cli(['profile', 'unset', 'ticketPrefixes.0']).status, 0, 'a list item')
  assert.deepEqual(profile()?.ticketPrefixes, [])

  // A profile that arrived with a problem (written by hand or by the store): check says so; edits that leave it are refused, edits that fix it are not.
  setProfile(f, kar, { rules: ['rp:rules/none.md'], ticketPrefixes: ['KAR'] })
  const check = cli(['profile', 'check'])
  assert.equal(check.status, 1)
  assert.match(check.out, /rules\[0\]: .*does not exist/)
  assert.deepEqual(JSON.parse(cli(['profile', 'check', '--json']).out).problems.length, 1)
  assert.equal(cli(['profile', 'set', 'ticketPrefixes', '["Z"]']).status, 1, 'the result still has a problem')
  assert.equal(cli(['profile', 'unset', 'rules']).status, 0, 'this one fixes it')
  assert.equal(cli(['profile', 'check']).status, 0)

  // --project from anywhere; the shown profile has the overrides on top
  assert.equal(cli(['override', 'set', 'worktree.dir', '/elsewhere']).status, 0)
  const shown = JSON.parse(cli(['profile', 'show', '--json', '--project', id], f.base).out)
  assert.equal(shown.kind, 'new')
  assert.equal(shown.profile.worktree.dir, '/elsewhere')
  assert.equal(cli(['profile', 'set', 'knowledge.path', '~/kb', '--project', 'nope-1'], f.base).status, 1)

  // A project still on a profile.json is not switched to the new shape by one field.
  const leg = legacyWorld()
  const set = leg.f.run('keel-project', ['profile', 'set', 'review.loop', 'greploop'], { cwd: leg.kar, env: leg.env })
  assert.notEqual(set.status, 0)
  assert.match(set.err, /still uses a profile\.json.*keel project profile import/)
  assert.equal(readRegistry(leg.f.file).projects[leg.f.id(leg.kar)].keelProfile, undefined)
})

test('keel-project profile replace: the whole profile from stdin, checked like set; a project on a profile.json is sent to import; unset prunes what it empties', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/a.md': '# A\n' })
  switchOn(kar, 'rp')
  const env = rp.env
  const id = f.id(kar)
  const replace = (body: string, args: string[] = [], cwd = kar) => f.run('keel-project', ['profile', 'replace', ...args], { cwd, env, input: body })
  const profile = () => readRegistry(f.file).projects[id].keelProfile

  setProfile(f, kar, { ticketPrefixes: ['OLD'], worktree: { dir: '../old' }, review: { loop: 'x' } })
  const next = { ticketPrefixes: ['KAR'], rules: ['rp:rules/a.md'] }
  const done = replace(JSON.stringify(next))
  assert.equal(done.status, 0, done.err)
  assert.deepEqual(profile(), next, 'the old keys are gone, not merged')
  assert.equal(existsSync(`${f.file}.lock`), false)
  assert.equal(replace('{}', ['--project', id], f.base).status, 0, '--project works from anywhere; an empty profile is a profile')
  assert.deepEqual(profile(), {})

  // Refused: every problem listed, nothing written.
  replace(JSON.stringify(next))
  const before = readFileSync(f.file, 'utf8')
  const bad = replace(JSON.stringify({ rules: ['rp:rules/none.md', 'off:x.md'], neon: { a: 1 }, ticketPrefixes: 7 }))
  assert.equal(bad.status, 1)
  assert.match(bad.err, /rules\[0\]: .*does not exist in plugin rp/)
  assert.match(bad.err, /rules\[1\]: plugin off is not switched on/)
  assert.match(bad.err, /neon: not a field of a profile/)
  assert.match(bad.err, /ticketPrefixes: must be a list of strings/)
  for (const body of ['not json', '[]', '"x"', '']) {
    const r = replace(body)
    assert.equal(r.status, 2, body)
    assert.match(r.err, /profile replace: /, body)
  }
  assert.equal(replace('{}', ['--project', 'nope-123'], f.base).status, 1)
  assert.equal(readFileSync(f.file, 'utf8'), before)

  // unset prunes the parent it leaves empty
  assert.equal(f.run('keel-project', ['profile', 'replace'], { cwd: kar, env, input: '{"review":{"loop":"x"},"ticketPrefixes":["KAR"]}' }).status, 0)
  assert.equal(f.run('keel-project', ['profile', 'unset', 'review.loop'], { cwd: kar, env }).status, 0)
  assert.deepEqual(profile(), { ticketPrefixes: ['KAR'] })

  // A project still on a profile.json is not switched to the new shape.
  const leg = legacyWorld()
  const r = leg.f.run('keel-project', ['profile', 'replace'], { cwd: leg.kar, env: leg.env, input: '{"review":{"loop":"greploop"}}' })
  assert.equal(r.status, 2)
  assert.match(r.err, /still uses a profile\.json.*keel project profile import/)
  assert.equal(readRegistry(leg.f.file).projects[leg.f.id(leg.kar)].keelProfile, undefined)
})

test('keel-project override: this Mac\'s keys only; set, list and unset; the hooks see them', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  setProfile(f, kar, { worktree: { dir: '../trees' }, knowledge: { path: '~/kb' } })
  const id = f.id(kar)
  const cli = (args: string[]) => f.run('keel-project', args, { cwd: kar })
  const overrides = () => readRegistry(f.file).projects[id].overrides

  assert.match(cli(['override', 'list']).out, /No overrides/)
  assert.equal(cli(['override', 'set', 'worktree.dir', '/wt']).status, 0)
  assert.equal(cli(['override', 'set', 'plugins.ks-x.memory.dir', '~/mem']).status, 0)
  assert.equal(cli(['override', 'set', 'knowledge.path', '/kb']).status, 0)
  assert.deepEqual(overrides(), { 'worktree.dir': '/wt', 'plugins.ks-x.memory.dir': '~/mem', 'knowledge.path': '/kb' })
  assert.deepEqual(JSON.parse(cli(['override', 'list', '--json']).out), overrides())
  assert.match(cli(['override', 'list']).out, /worktree\.dir = \/wt {3}\(the profile says \.\.\/trees\)/)
  assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${kar}"`).out, '/wt')
  assert.equal(f.sh(`ksp_profile_get '.knowledge.path' "${kar}"`).out, '/kb')
  assert.equal(JSON.parse(f.sh(`ksp_project_config_json "${kar}"`).out).plugins['ks-x'].memory.dir, '~/mem')

  for (const bad of ['rules', 'worktree.copy', 'plugins.x', 'settings.board', 'plugins..k']) {
    const r = cli(['override', 'set', bad, 'v'])
    assert.equal(r.status, 1, bad)
    assert.match(r.err, /is not a key of this Mac's overrides/)
    assert.equal(cli(['override', 'unset', bad]).status, 1, `unset ${bad}`)
  }
  assert.equal(cli(['override', 'set', 'worktree.dir', '']).status, 1, 'no empty value')
  assert.equal(cli(['override', 'unset', 'worktree.dir']).status, 0)
  assert.equal(cli(['override', 'unset', 'worktree.dir']).status, 0, 'unsetting what is not set is fine')
  assert.deepEqual(overrides(), { 'plugins.ks-x.memory.dir': '~/mem', 'knowledge.path': '/kb' })
  cli(['override', 'unset', 'plugins.ks-x.memory.dir'])
  cli(['override', 'unset', 'knowledge.path'])
  assert.equal(overrides(), undefined, 'the last one takes the field with it')
  assert.equal(f.sh(`ksp_profile_get '.worktree.dir' "${kar}"`).out, '../trees')
})

test('keel-project sync-write (internal): merges the named fields into one entry under the lock, never checks the profile, rejects what is not an object', async () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  const other = workflowRepo(f, 'other')
  f.add(kar)
  f.add(other)
  f.imported()
  const id = f.id(kar)
  const otherId = f.id(other)
  const before = readRegistry(f.file)
  const send = (body: unknown) => f.run('keel-project', ['sync-write'], { cwd: f.base, input: typeof body === 'string' ? body : JSON.stringify(body) })

  // A profile whose reference cannot resolve on this Mac is written as it is (it is the store's).
  const profile = { rules: ['nowhere:rules/x.md'], worktree: { dir: '../t' } }
  const ok = send({ id, keelProfile: profile, keelProfileUpdatedAt: '2026-12-14T09:12:03Z', keelProfileUpdatedBy: 'dev1', settings: { board: true, plugins: { p: { k: 1 } } } })
  assert.equal(ok.status, 0, ok.err)
  const written = JSON.parse(ok.out)
  assert.deepEqual(written.keelProfile, profile)
  const now = readRegistry(f.file)
  assert.deepEqual(now.projects[id].keelProfile, profile)
  assert.equal(now.projects[id].keelProfileUpdatedAt, '2026-12-14T09:12:03Z')
  assert.equal(now.projects[id].keelProfileUpdatedBy, 'dev1')
  assert.deepEqual(now.projects[id].settings, { board: true, plugins: { p: { k: 1 } } })
  assert.deepEqual(now.projects[id].roots, before.projects[id].roots, 'this Mac\'s own fields are not touched')
  assert.deepEqual(now.projects[otherId], before.projects[otherId], 'neither is another project')
  assert.equal(existsSync(`${f.file}.lock`), false)

  // Named fields replace; the rest stay.
  const again = send({ id, settings: { board: false } })
  assert.equal(again.status, 0, again.err)
  const after = readRegistry(f.file).projects[id]
  assert.deepEqual(after.settings, { board: false })
  assert.deepEqual(after.keelProfile, profile, 'a field not named is not touched')

  const snapshot = readFileSync(f.file, 'utf8')
  for (const [body, why] of [
    [{ id, keelProfile: [] }, /"keelProfile" must be a JSON object/],
    [{ id, keelProfile: 'x' }, /"keelProfile" must be a JSON object/],
    [{ id, settings: 5 }, /"settings" must be a JSON object/],
    [{ id, keelProfileUpdatedAt: 1 }, /must be a string/],
    [{ keelProfile: {} }, /"id" must be the project id/],
    [{ id: 'nope-123', settings: {} }, /No project nope-123/],
    ['not json', /not JSON/],
  ] as [unknown, RegExp][]) {
    const r = send(body)
    assert.equal(r.status, 2, JSON.stringify(body))
    assert.match(r.err, why)
  }
  assert.equal(readFileSync(f.file, 'utf8'), snapshot, 'a refused write changes nothing')

  // Six writers at once, different fields: the lock keeps every one of them.
  const run = (args: string[]) =>
    new Promise<number | null>((resolve) => {
      const p = execFile(join(SCRIPTS_DIR, 'keel-project'), args, { cwd: kar, env: f.env() }, () => undefined)
      p.on('close', (code) => resolve(code))
    })
  const codes = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => run(['override', 'set', `plugins.p.k${n}`, `v${n}`])))
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0])
  assert.deepEqual(
    readRegistry(f.file).projects[id].overrides,
    Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`plugins.p.k${n}`, `v${n}`])),
  )
  assert.equal(existsSync(`${f.file}.lock`), false)
})

/** Two plugins that log each worktree-setup event (who, which phase, where, whether the worktree existed) and the config on stdin. */
function eventWorld(scripts: Record<string, Record<string, string | { body: string; mode: number }>> = {}) {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const log = join(f.base, 'events.log')
  const wtPath = join(f.base, 'trees', 'kar-1')
  const script = (name: string, phase: string) =>
    `#!/bin/bash\necho "HDR ${name} ${phase} $PWD $KEEL_PLUGIN_ROOT $(test -e "$KEEL_TEST_WT" && echo wt-exists || echo wt-missing)" >> "$KEEL_TEST_LOG"\ncat >> "$KEEL_TEST_LOG"\n`
  const plugin = (name: string, manifest: object, extra: Record<string, string | { body: string; mode: number }> = {}) =>
    fakePlugin(f, name, {
      'keel-plugin.json': JSON.stringify(manifest),
      'scripts/b.sh': { body: script(name, 'before'), mode: 0o755 },
      'scripts/a.sh': { body: script(name, 'after'), mode: 0o755 },
      ...extra,
      ...(scripts[name] ?? {}),
    })
  const declares = { events: { 'worktree-setup': { before: 'scripts/b.sh', after: 'scripts/a.sh' } } }
  const zz = plugin('zz-p', declares)
  const aa = plugin('aa-p', declares)
  const mm = plugin('mm-p', {}) // switched on, declares nothing
  const off = plugin('off-p', declares) // declares, not switched on
  switchOn(kar, 'zz-p', 'aa-p', 'mm-p')
  setProfile(f, kar, { ticketPrefixes: ['KAR'], worktree: { dir: '../kar-trees', copy: ['notes'] } }, {
    settings: { board: true, plugins: { 'aa-p': { x: { y: 'from-settings' } } } },
    overrides: { 'worktree.dir': join(f.base, 'trees'), 'plugins.aa-p.x.z': 'from-override' },
  })
  const env = { ...zz.env, ...aa.env, ...mm.env, ...off.env, KEEL_TEST_LOG: log, KEEL_TEST_WT: wtPath }
  const events = () => {
    if (!existsSync(log)) return []
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    const out: { plugin: string; phase: string; cwd: string; root: string; wt: string; config: Record<string, any> }[] = []
    for (let i = 0; i < lines.length; i += 2) {
      const [, plugin, phase, cwd, root, wt] = lines[i].split(' ')
      out.push({ plugin, phase, cwd, root, wt, config: JSON.parse(lines[i + 1]) })
    }
    return out
  }
  return { f, kar, env, events, wtPath, zz, aa, mm, off }
}

test('create-worktree, new shape: every switched-on plugin\'s worktree-setup runs, in name order, before and after, with the merged config on stdin', () => {
  const w = eventWorld()
  const made = w.f.run('create-worktree', ['kar-1'], { cwd: w.kar, env: w.env })
  assert.equal(made.status, 0, made.err)
  assert.equal(made.out.split('\n').pop(), `WORKTREE_PATH=${w.wtPath}`)
  const ev = w.events()
  assert.deepEqual(
    ev.map((e) => `${e.plugin} ${e.phase}`),
    ['aa-p before', 'zz-p before', 'aa-p after', 'zz-p after'],
    'plugin-name order; mm-p declares nothing and off-p is not switched on',
  )
  // before: the main checkout, no worktree yet; after: the new worktree
  assert.deepEqual(ev.slice(0, 2).map((e) => [e.cwd, e.wt]), [[w.kar, 'wt-missing'], [w.kar, 'wt-missing']])
  assert.deepEqual(ev.slice(2).map((e) => [e.cwd, e.wt]), [[w.wtPath, 'wt-exists'], [w.wtPath, 'wt-exists']])
  assert.deepEqual(ev.map((e) => e.root), [w.aa.dir, w.zz.dir, w.aa.dir, w.zz.dir], 'KEEL_PLUGIN_ROOT is the plugin\'s folder')
  // the config: the effective profile (this Mac's worktree.dir on top), the settings, the plugin overrides, id/name/root
  const cfg = ev[0].config
  assert.deepEqual(cfg, {
    ticketPrefixes: ['KAR'],
    worktree: { dir: join(w.f.base, 'trees'), copy: ['notes'] },
    board: true,
    plugins: { 'aa-p': { x: { y: 'from-settings', z: 'from-override' } } },
    id: w.f.id(w.kar),
    name: 'kar',
    root: w.kar,
  })
  for (const e of ev) assert.deepEqual(e.config, cfg, 'the same object for every script')
  assert.ok(existsSync(join(w.wtPath, '.claude', 'settings.local.json')), 'the after event ran once the task list was in place')
})

test('create-worktree, new shape: a failing event stops it (before: no worktree; after: the worktree and its path stay); one that cannot be run is a failure, not a skip', () => {
  // a failing before: nothing is made, the later plugin never runs
  const b = eventWorld({ 'aa-p': { 'scripts/b.sh': { body: '#!/bin/bash\ncat >/dev/null\necho "HDR aa-p before-fails" >> "$KEEL_TEST_LOG"\nexit 3\n', mode: 0o755 } } })
  const rb = b.f.run('create-worktree', ['kar-1'], { cwd: b.kar, env: b.env })
  assert.equal(rb.status, 1)
  assert.match(rb.err, /worktree-setup before of plugin aa-p failed/)
  assert.equal(existsSync(b.wtPath), false, 'no worktree')
  assert.doesNotMatch(readFileSync(join(b.f.base, 'events.log'), 'utf8'), /zz-p/)
  assert.doesNotMatch(rb.out, /WORKTREE_PATH/)

  // a failing after: the worktree exists, its path was printed, and the later plugin's after did not run
  const a = eventWorld({ 'aa-p': { 'scripts/a.sh': { body: '#!/bin/bash\ncat >/dev/null\nexit 4\n', mode: 0o755 } } })
  const ra = a.f.run('create-worktree', ['kar-1'], { cwd: a.kar, env: a.env })
  assert.equal(ra.status, 1)
  assert.match(ra.err, /worktree-setup after of plugin aa-p failed/)
  assert.match(ra.out, new RegExp(`^WORKTREE_PATH=${a.wtPath}$`, 'm'))
  assert.ok(existsSync(a.wtPath))
  assert.deepEqual(a.events().map((e) => `${e.plugin} ${e.phase}`), ['aa-p before', 'zz-p before'])

  // declared but not runnable: not executable, a path with "..", a symlink out of the plugin, a missing file
  const cases: [string, Record<string, string | { body: string; mode: number }>, string, RegExp][] = [
    ['not executable', { 'scripts/b.sh': { body: '#!/bin/bash\n', mode: 0o644 } }, 'before', /is not executable/],
    ['a path with ..', {}, 'before', /must not contain "\.\."/],
    ['a symlink out', {}, 'before', /leads out of the plugin's folder/],
    ['a missing file', {}, 'before', /does not exist/],
  ]
  for (const [label, files, phase, why] of cases) {
    const w = eventWorld({ 'aa-p': files })
    const manifest = join(w.aa.dir, 'keel-plugin.json')
    if (label === 'a path with ..') writeFileSync(manifest, JSON.stringify({ events: { 'worktree-setup': { before: '../escape.sh' } } }))
    if (label === 'a symlink out') {
      rmSync(join(w.aa.dir, 'scripts', 'b.sh'))
      writeFileSync(join(w.f.base, 'outside.sh'), '#!/bin/bash\ntouch "$KEEL_TEST_LOG.outside"\n', { mode: 0o755 })
      symlinkSync(join(w.f.base, 'outside.sh'), join(w.aa.dir, 'scripts', 'b.sh'))
    }
    if (label === 'a missing file') rmSync(join(w.aa.dir, 'scripts', 'b.sh'))
    const r = w.f.run('create-worktree', ['kar-1'], { cwd: w.kar, env: w.env })
    assert.equal(r.status, 1, `${label}: ${r.err}`)
    assert.match(r.err, why, label)
    assert.match(r.err, new RegExp(`its worktree-setup ${phase} step cannot be run`), label)
    assert.equal(existsSync(w.wtPath), false, `${label}: no worktree`)
    assert.equal(existsSync(`${join(w.f.base, 'events.log')}.outside`), false, `${label}: the outside script did not run`)
  }
})

test('create-worktree, legacy profile: the inline before and setup run and the plugins\' events never do', () => {
  const { f, kar, mine } = withProfile({ worktree: { dir: '../kar-trees', before: ['echo before > "$KEEL_MAIN_DIR/legacy-before"'], setup: ['echo setup > legacy-setup'] } })
  writeFileSync(join(kar, '.gitignore'), 'workflow/\nlegacy-before\nlegacy-setup\n.claude/\n')
  git(kar, 'commit', '-q', '-am', 'ignore')
  const log = join(f.base, 'events.log')
  const p = fakePlugin(f, 'aa-p', {
    'keel-plugin.json': JSON.stringify({ events: { 'worktree-setup': { before: 'scripts/b.sh', after: 'scripts/a.sh' } } }),
    'scripts/b.sh': { body: '#!/bin/bash\necho before >> "$KEEL_TEST_LOG"\n', mode: 0o755 },
    'scripts/a.sh': { body: '#!/bin/bash\necho after >> "$KEEL_TEST_LOG"\n', mode: 0o755 },
  })
  switchOn(kar, 'aa-p')
  switchOn(mine, 'aa-p')
  assert.equal(f.sh(`ksp_profile_kind "${kar}"`).out, 'legacy')
  const made = f.run('create-worktree', ['kar-9'], { cwd: kar, env: { ...p.env, KEEL_TEST_LOG: log } })
  assert.equal(made.status, 0, made.err)
  assert.equal(readFileSync(join(kar, 'legacy-before'), 'utf8').trim(), 'before')
  assert.equal(readFileSync(join(f.base, 'kar-trees', 'kar-9', 'legacy-setup'), 'utf8').trim(), 'setup')
  assert.equal(existsSync(log), false, 'no event ran')
  // and a project with no profile at all runs none either
  assert.equal(f.sh(`ksp_profile_kind "${mine}"`).status, 1)
  const plain = f.run('create-worktree', ['mine-1'], { cwd: mine, env: { ...p.env, KEEL_TEST_LOG: log } })
  assert.equal(plain.status, 0, plain.err)
  assert.equal(existsSync(log), false)
})

test('the shared plugin list counts on a Mac only as that Mac applied it (keelPluginsApplied), in every twin; until then only keel is on, whatever Claude Code has on', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  mkdirSync(join(kar, '.claude'), { recursive: true })
  writeFileSync(join(kar, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'claude-only@mkt': true } }))
  const karWt = f.worktree(kar, 'kar-wt')
  const sh = (cmd: string) => f.sh(cmd, { env: f.env() })
  const ts = (name: string) => pluginOn(name, kar, { home: f.home, env: f.env() })
  const mjs = () => mjsPluginsOn(kar, { ...f.env(), HOME: f.home })
  // No list: only keel.
  assert.equal(sh(`ksp_plugins_on "${kar}"`).out, 'keel')
  assert.equal(ts('claude-only'), false)
  assert.deepEqual(mjs(), ['keel'])
  const unapplied = () => [sh(`ksp_list_unapplied "${karWt}"`), unappliedList(kar, { home: f.home, env: f.env() })] as const
  assert.equal(unapplied()[0].status, 1)
  assert.equal(unapplied()[1], null)
  // A shared list this Mac has not applied yet: nothing on by it, and the commands that would need it stop and say so.
  setProfile(f, kar, undefined, { settings: { agent: 'codex', keelPlugins: ['keel-linear@keel'] } })
  assert.equal(sh(`ksp_plugins_on "${kar}"`).out, 'keel')
  assert.match(unapplied()[1] ?? '', /not applied on this Mac yet.*Run `keel setup sync`/)
  assert.equal(unapplied()[0].out, unapplied()[1], 'both twins say the same')
  assert.equal(f.sh(`ksp_list_unapplied "${kar}"`, { env: { ...f.env(), KEEL_TRY: '1' } }).status, 1, 'nothing applies a list in try mode')
  const stopped = f.run('create-worktree', ['kar-9'], { cwd: kar })
  assert.equal(stopped.status, 1)
  assert.match(stopped.err + stopped.out, /Run `keel setup sync`/)
  const started = f.run('keel-start', ['Add a toggle', '--no-launch'], { cwd: kar })
  assert.equal(started.status, 1)
  assert.match(started.err, /Run `keel setup sync`/)
  assert.equal(existsSync(join(kar, 'workflow', 'me')), false, 'nothing was made')
  assert.equal(ts('keel-linear'), false)
  assert.equal(listedPlugins(kar, { home: f.home, env: f.env() }), null)
  // Applied: only what it names (keel always); a bad entry is skipped; the Claude Code switch no longer counts.
  setProfile(f, kar, undefined, { keelPluginsApplied: ['keel-linear@keel', 'ks-karmasuite@karmasuite', 'bare-name', '../evil@x', 42] })
  assert.equal(unapplied()[1], null)
  assert.equal(unapplied()[0].status, 1)
  for (const dir of [kar, karWt]) assert.equal(sh(`ksp_plugins_on "${dir}"`).out, ['bare-name', 'keel', 'keel-linear', 'ks-karmasuite'].join('\n'), dir)
  assert.deepEqual(pluginsOn(kar, { home: f.home, env: f.env() }), ['bare-name', 'keel', 'keel-linear', 'ks-karmasuite'])
  assert.deepEqual(mjs(), ['bare-name', 'keel', 'keel-linear', 'ks-karmasuite'], 'lib/plugin-list.mjs, the Node twin')
  assert.deepEqual(listedPlugins(kar, { home: f.home, env: f.env() }), ['keel-linear@keel', 'ks-karmasuite@karmasuite', 'bare-name'])
  for (const [name, want] of [['keel-linear', true], ['ks-karmasuite', true], ['keel', true], ['claude-only', false], ['evil', false]] as const) {
    assert.equal(sh(`ksp_plugin_on "${name}" "${karWt}"`).status === 0, want, `ksp_plugin_on ${name}`)
    assert.equal(ts(name), want, `pluginOn ${name}`)
  }
  // An empty applied list: only keel.
  setProfile(f, kar, undefined, { keelPluginsApplied: [] })
  assert.equal(sh(`ksp_plugins_on "${kar}"`).out, 'keel')
  assert.deepEqual(pluginsOn(kar, { home: f.home, env: f.env() }), ['keel'])
  assert.equal(sh(`ksp_plugin_on keel-linear "${kar}"`).status, 1)
  // Not a list (a string): as if nothing were applied.
  setProfile(f, kar, undefined, { keelPluginsApplied: 'keel-linear@keel' })
  assert.equal(sh(`ksp_plugins_on "${kar}"`).out, 'keel')
  assert.equal(listedPlugins(kar, { home: f.home, env: f.env() }), null)
})

test('events helpers: ksp_plugins_on lists them in name order; ksp_event_script says no (1) for nothing declared and refuses (2) one that cannot run', () => {
  const w = eventWorld()
  assert.equal(w.f.sh(`ksp_plugins_on "${w.kar}"`, { env: w.env }).out, ['aa-p', 'keel', 'mm-p', 'zz-p'].join('\n'))
  const s = (plugin: string, phase: string) => w.f.sh(`ksp_event_script ${plugin} worktree-setup ${phase} "${w.kar}"`, { env: w.env })
  assert.equal(s('aa-p', 'before').out, `${w.aa.dir}\t${join(w.aa.dir, 'scripts', 'b.sh')}`)
  assert.equal(s('mm-p', 'before').status, 1, 'declares nothing')
  assert.equal(s('keel', 'after').status, 1, 'keel declares no events')
  assert.equal(s('off-p', 'before').status, 1, 'not switched on')
  assert.equal(s('nobody', 'before').status, 1, 'not switched on')
  assert.equal(s('aa-p', 'during').status, 1, 'no such phase')
  // a keel-plugin.json that does not parse, or is not an object: 2
  const manifest = join(w.aa.dir, 'keel-plugin.json')
  const good = readFileSync(manifest, 'utf8')
  for (const bad of ['{ not json', '[]', '"x"']) {
    writeFileSync(manifest, bad)
    const r = s('aa-p', 'before')
    assert.equal(r.status, 2, bad)
    assert.match(r.err, /aa-p: keel-plugin\.json is not one JSON object/, bad)
  }
  writeFileSync(manifest, good)
  // a folder that cannot be entered: 2 (a file where the folder should be)
  const file = join(w.f.base, 'plugins', 'a-file')
  writeFileSync(file, 'x')
  switchOn(w.kar, 'zz-p', 'aa-p', 'mm-p', 'a-file')
  const notDir = w.f.sh(`ksp_event_script a-file worktree-setup before "${w.kar}"`, { env: { ...w.env, KEEL_ROOT_A_FILE: file } })
  // on the list, and a file where its folder should be: 2, a stop
  assert.equal(notDir.status, 2)
  assert.match(notDir.err, /a-file: /)
  // on the list, no folder anywhere: 2, a stop, never a silent skip
  switchOn(w.kar, 'zz-p', 'aa-p', 'mm-p', 'ghost-p')
  const ghost = w.f.sh(`ksp_event_script ghost-p worktree-setup before "${w.kar}"`, { env: w.env })
  assert.equal(ghost.status, 2)
  assert.match(ghost.err, /ghost-p: is on this project's shared plugin list, but its folder was not found/)
  switchOn(w.kar, 'zz-p', 'aa-p', 'mm-p')
  chmodSync(join(w.aa.dir, 'scripts', 'a.sh'), 0o644)
  assert.equal(s('aa-p', 'after').status, 2)
  assert.match(s('aa-p', 'after').err, /not executable/)
  // the same config the daemon's jobs get, with id/name/root added
  const cfg = JSON.parse(w.f.sh(`ksp_project_config_json "${w.kar}"`, { env: w.env }).out)
  assert.equal(cfg.plugins['aa-p'].x.z, 'from-override')
  assert.equal(w.f.sh(`ksp_project_config_json "${w.f.base}"`, { env: w.env }).status, 1, 'not a project')
})

test('_ksp_real_file reads ".." after a symlinked folder the way the kernel does: the printed path is physical, so a file outside the plugin is refused', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const rp = fakePlugin(f, 'rp', { 'rules/a.md': 'a\n' })
  switchOn(kar, 'rp')
  // rules2 -> <base>/outside/a/b, whose link.md is "../c.md" (= <base>/outside/a/c.md, outside the plugin);
  // a plain `cd` would read "rules2/.." as the plugin folder and call the file inside
  const outside = join(f.base, 'outside')
  mkdirSync(join(outside, 'a', 'b'), { recursive: true })
  writeFileSync(join(outside, 'a', 'c.md'), 'secret\n')
  symlinkSync('../c.md', join(outside, 'a', 'b', 'link.md'))
  symlinkSync(join(outside, 'a', 'b'), join(rp.dir, 'rules2'))
  const plain = f.sh(`_ksp_real_file "${join(rp.dir, 'rules2', 'link.md')}"`)
  assert.equal(plain.status, 0, plain.err)
  assert.equal(plain.out, join(outside, 'a', 'c.md'), 'physical')
  const ref = f.sh(`ksp_ref_file "rp:rules2/link.md" "${kar}"`, { env: rp.env })
  assert.equal(ref.status, 1, 'leads out of the plugin')
  assert.equal(f.sh(`ksp_ref_file "rp:rules/a.md" "${kar}"`, { env: rp.env }).out, join(rp.dir, 'rules', 'a.md'), 'an ordinary file still resolves')
})

test('ksp_master_plugin_declared: only a plugin switched on in the project that lists the name in its keel-plugin.json masterPlugins declares it', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const dp = fakePlugin(f, 'dp', { 'keel-plugin.json': JSON.stringify({ masterPlugins: ['wanted', 7] }) })
  const off = fakePlugin(f, 'offp', { 'keel-plugin.json': JSON.stringify({ masterPlugins: ['from-off'] }) })
  const bad = fakePlugin(f, 'badp', { 'keel-plugin.json': '{ nope' })
  switchOn(kar, 'dp', 'badp')
  const env = { ...dp.env, ...off.env, ...bad.env }
  const declared = (name: string) => f.sh(`ksp_master_plugin_declared "${name}" "${kar}"`, { env }).status
  assert.equal(declared('wanted'), 0)
  assert.equal(declared('stranger'), 1, 'declared by nobody')
  assert.equal(declared('from-off'), 1, 'declared only by a plugin that is not switched on')
  assert.equal(declared('7'), 1, 'only strings count')
  assert.equal(declared(''), 1)
  assert.equal(f.sh(`ksp_master_plugin_declared wanted "${f.base}"`, { env }).status, 1, 'not a project')
})

test('claude-keel-master: a keelProfile\'s master.plugins loads only what a plugin switched on declares in masterPlugins; a legacy profile is unchanged', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const dp = fakePlugin(f, 'dp', { 'keel-plugin.json': JSON.stringify({ masterPlugins: ['wanted'] }) })
  switchOn(kar, 'dp', 'keel', 'keel-board')
  setProfile(f, kar, { master: { plugins: ['wanted', 'stranger', 'keel-master'] } })
  const plugins = join(f.home, '.claude', 'plugins')
  mkdirSync(plugins, { recursive: true })
  writeFileSync(
    join(plugins, 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'keel@keel': [{ scope: 'local', projectPath: kar }], 'keel-board@keel': [{ scope: 'local', projectPath: kar }] } }),
  )
  const masterDir = join(f.base, 'data', 'master', f.id(kar))
  const r = f.run('claude-keel-master', ['--project', f.id(kar), '--dry-run', '--no-viewer'], { cwd: kar, env: { ...dp.env, KEEL_MASTER_DIR: masterDir } })
  assert.equal(r.status, 0, r.err + r.out)
  assert.match(r.out, /--local-plugin wanted/)
  assert.doesNotMatch(r.out, /--local-plugin stranger/)
  assert.match(r.err, /master\.plugins names stranger, which no plugin switched on in this project declares/)
  assert.doesNotMatch(r.err, /names wanted|names keel-master/)

  // A Codex master runs already: never a second one beside it. Its record gone, one starts.
  mkdirSync(masterDir, { recursive: true })
  const procStart = 'Mon Dec 1 10:00:00 2026'
  const bin = join(f.base, 'ps-bin') // ps is blocked in the Bash sandbox
  mkdirSync(bin)
  writeFileSync(join(bin, 'ps'), `#!/bin/bash\necho '${procStart}'\n`, { mode: 0o755 })
  const live = join(f.home, '.keel', 'plugins', 'keel', 'data', 'codex-sessions', 't1.live.json')
  mkdirSync(dirname(live), { recursive: true })
  writeFileSync(live, JSON.stringify({ sessionId: 't1', pid: process.pid, procStart, cwd: kar, status: 'idle' }))
  writeFileSync(join(masterDir, 'session.json'), JSON.stringify({ v: 1, app: 'codex', sessionId: 't1', pid: process.pid, cwd: kar, startedAt: '2026-12-01T00:00:00.000Z', handoff: null }))
  const again = () => f.run('claude-keel-master', ['--project', f.id(kar), '--dry-run'], { cwd: kar, env: { ...dp.env, KEEL_MASTER_DIR: masterDir, PATH: `${bin}:${process.env.PATH ?? ''}` } })
  const second = again()
  assert.equal(second.status, 1, second.out)
  assert.match(second.err, new RegExp(`a master is already running \\(pid ${process.pid}\\)`))
  rmSync(live)
  assert.equal(again().status, 0)

  // legacy: the plugin's own profile.json is trusted as it was (no masterPlugins needed)
  const { f: lf, kar: lkar } = withProfile({ master: { plugins: ['legacy-wanted'] } })
  switchOn(lkar, 'keel', 'keel-board')
  const lplugins = join(lf.home, '.claude', 'plugins')
  mkdirSync(lplugins, { recursive: true })
  writeFileSync(
    join(lplugins, 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'keel@keel': [{ scope: 'local', projectPath: lkar }], 'keel-board@keel': [{ scope: 'local', projectPath: lkar }] } }),
  )
  assert.equal(lf.sh(`ksp_profile_kind "${lkar}"`).out, 'legacy')
  const lr = lf.run('claude-keel-master', ['--project', lf.id(lkar), '--dry-run', '--no-viewer'], { cwd: lkar, env: { KEEL_MASTER_DIR: join(lf.base, 'data', 'master', lf.id(lkar)) } })
  assert.equal(lr.status, 0, lr.err + lr.out)
  assert.match(lr.out, /--local-plugin legacy-wanted/)
})

test('keel-project sync-write expectKeelProfile: written only while the entry\'s keelProfile is still the one compared; else exit 3 "stale" and nothing is written', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const id = f.id(kar)
  const send = (body: unknown) => f.run('keel-project', ['sync-write'], { cwd: f.base, input: JSON.stringify(body) })
  const profile = { ticketPrefixes: ['KAR'] }
  // the entry has none: expecting null ("absent") writes, expecting an object does not
  const stale = send({ id, keelProfile: profile, expectKeelProfile: { ticketPrefixes: ['OLD'] } })
  assert.equal(stale.status, 3, stale.err)
  assert.match(stale.err, /stale/)
  assert.equal(readRegistry(f.file).projects[id].keelProfile, undefined, 'nothing written')
  const first = send({ id, keelProfile: profile, expectKeelProfile: null })
  assert.equal(first.status, 0, first.err)
  assert.deepEqual(readRegistry(f.file).projects[id].keelProfile, profile)
  // it is there now: expecting null is stale, expecting a different object is stale, expecting the same one writes
  const snapshot = readFileSync(f.file, 'utf8')
  const next = { ticketPrefixes: ['KAR', 'KS'] }
  assert.equal(send({ id, keelProfile: next, expectKeelProfile: null }).status, 3)
  assert.equal(send({ id, keelProfile: next, expectKeelProfile: { ticketPrefixes: ['X'] } }).status, 3)
  assert.equal(readFileSync(f.file, 'utf8'), snapshot, 'a stale write changes nothing')
  const ok = send({ id, keelProfile: next, expectKeelProfile: { ticketPrefixes: ['KAR'] } })
  assert.equal(ok.status, 0, ok.err)
  assert.deepEqual(readRegistry(f.file).projects[id].keelProfile, next)
  // without it nothing is compared (as before)
  assert.equal(send({ id, keelProfile: profile }).status, 0)
  // a bad value is refused as a bad argument
  assert.equal(send({ id, expectKeelProfile: 'x' }).status, 2)
  assert.equal(existsSync(`${f.file}.lock`), false)
})

test('keel-project profile set|unset|replace: the references are checked before the lock (the stale-entry guard is sync-write\'s expectKeelProfile test above); problems still refuse with exit 1', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  setProfile(f, kar, { ticketPrefixes: ['KAR'] })
  const id = f.id(kar)
  const rp = fakePlugin(f, 'rp', { 'rules/a.md': 'a\n' })
  switchOn(kar, 'rp')
  const ok = f.run('keel-project', ['profile', 'set', 'rules', '["rp:rules/a.md"]'], { cwd: kar, env: rp.env })
  assert.equal(ok.status, 0, ok.err)
  assert.deepEqual(readRegistry(f.file).projects[id].keelProfile?.rules, ['rp:rules/a.md'])
  // problems are still refused with exit 1 and nothing written
  const refused = f.run('keel-project', ['profile', 'set', 'rules', '["rp:rules/gone.md"]'], { cwd: kar, env: rp.env })
  assert.equal(refused.status, 1)
  assert.deepEqual(readRegistry(f.file).projects[id].keelProfile?.rules, ['rp:rules/a.md'])
  // unset and replace go through the same path
  assert.equal(f.run('keel-project', ['profile', 'unset', 'rules'], { cwd: kar, env: rp.env }).status, 0)
  assert.equal(readRegistry(f.file).projects[id].keelProfile?.rules, undefined)
  const rep = f.run('keel-project', ['profile', 'replace'], { cwd: kar, env: rp.env, input: JSON.stringify({ ticketPrefixes: ['Z'] }) })
  assert.equal(rep.status, 0, rep.err)
  assert.deepEqual(readRegistry(f.file).projects[id].keelProfile, { ticketPrefixes: ['Z'] })
})

test('never silent: a project just joined here (no list, no profile) stops create-worktree until the sync brings them; not where no sync file was written, or its board is off', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const { dir, env } = boardData(f)
  assert.equal(f.sh(`ksp_sync_stops "${kar}"`, { env }).status, 1, 'no daemon has synced here: warn only')
  writeFileSync(join(dir, 'projects-sync.json'), JSON.stringify({ lastSyncAt: 'x', projects: {} }))
  assert.match(f.sh(`ksp_sync_stops "${kar}"`, { env }).out, /hasn't synced project settings yet/)
  assert.equal(f.run('create-worktree', ['kar-1'], { cwd: kar, env }).status, 1)
  assert.equal(existsSync(join(f.base, 'kar-worktree', 'kar-1')), false)
  const reg = JSON.parse(readFileSync(f.file, 'utf8'))
  reg.projects[f.id(kar)].board = false
  writeFileSync(f.file, JSON.stringify(reg))
  assert.equal(f.sh(`ksp_sync_stops "${kar}"`, { env }).status, 1, 'its board is off')
})

test('never silent: board on, no profile and this Mac not synced → create-worktree stops and the session says so; synced, or a profile, or board off → nothing', () => {
  const f = fixture()
  const kar = workflowRepo(f, 'kar')
  f.add(kar)
  f.imported()
  const { dir, env } = boardData(f)
  const message = "Keel: this Mac hasn't synced project settings yet; run `keel board start`."
  const id = f.id(kar)
  const make = (name: string) => f.run('create-worktree', [name], { cwd: kar, env })

  // the project's board is off: nothing to say
  const board = (on: boolean) => {
    const reg = JSON.parse(readFileSync(f.file, 'utf8'))
    reg.projects[id].board = on
    writeFileSync(f.file, JSON.stringify(reg))
  }
  board(false)
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).status, 1)
  assert.doesNotMatch(sessionStart(f, kar, env), /hasn't synced/)
  assert.equal(make('plain-1').status, 0, 'runs as today')

  board(true)
  // no projects-sync.json at all (a keel-board too old to write it, or not started): the session line says so and
  // create-worktree only warns on stderr and goes on, so an older keel-board never blocks making a worktree
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).out, message)
  assert.equal(f.sh(`ksp_sync_stops "${kar}"`, { env }).status, 1, 'the file is missing: nothing stops')
  assert.ok(sessionStart(f, kar, env).split('\n').includes(message), 'the line, as it is')
  const warned = make('kar-1')
  assert.equal(warned.status, 0, warned.err)
  assert.ok(warned.err.includes(message), warned.err)
  assert.match(warned.err, /projects-sync\.json is missing/)
  assert.equal(existsSync(join(f.base, 'kar-worktree', 'kar-1')), true, 'the worktree was made')

  // projects-sync.json exists (a newer daemon ran) and does not list the project: create-worktree stops with the same text before making anything
  writeFileSync(join(dir, 'projects-sync.json'), JSON.stringify({ lastSyncAt: 'x', projects: { 'other-1': { hasProfile: true, problems: [] } } }))
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).out, message)
  assert.equal(f.sh(`ksp_sync_stops "${kar}"`, { env }).out, message)
  const stopped = make('kar-5')
  assert.equal(stopped.status, 1)
  assert.ok(stopped.err.includes(message), stopped.err)
  assert.equal(existsSync(join(f.base, 'kar-worktree', 'kar-5')), false)
  assert.equal(f.run('create-worktree', ['--print-path', 'kar-5'], { cwd: kar, env }).status, 0, '--print-path makes nothing, so it is not stopped')
  // a sync file that is not JSON is the same
  writeFileSync(join(dir, 'projects-sync.json'), 'garbage')
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).out, message)
  assert.equal(make('kar-2').status, 1)

  // synced, and the project has no profile: a project may have none
  writeFileSync(join(dir, 'projects-sync.json'), JSON.stringify({ lastSyncAt: 'x', projects: { [id]: { hasProfile: false, problems: [] } } }))
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).status, 1)
  assert.doesNotMatch(sessionStart(f, kar, env), /hasn't synced/)
  const third = make('kar-3')
  assert.equal(third.status, 0, third.err)

  // not synced but the profile is there (an entry written by hand, or another Mac's): nothing
  rmSync(join(dir, 'projects-sync.json'))
  setProfile(f, kar, { ticketPrefixes: ['KAR'] })
  assert.equal(f.sh(`ksp_sync_missing "${kar}"`, { env }).status, 1)
  assert.doesNotMatch(sessionStart(f, kar, env), /hasn't synced/)
  assert.equal(make('kar-4').status, 0)
})
