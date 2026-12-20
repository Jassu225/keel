// Run: node --import tsx --test lib/gitlink-guard.spec.ts
// The nested-repo guard (lib/gitlink-guard.sh; docs/codex-worktree-git-plan.md section 6), against real
// git in temp folders. The markers prove nothing ran: a nested repository's core.fsmonitor and a
// tree's core.hooksPath post-index-change each touch a file, and the controls show that plain git
// does run them there.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const LIB = join(fileURLToPath(new URL('.', import.meta.url)), 'gitlink-guard.sh')
const BASE = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-gitlink-')))
after(() => rmSync(BASE, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', '-c', 'advice.addEmbeddedRepo=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

// One bash function of the library, run under /bin/bash (3.2 on a Mac), the way the scripts do.
const lib = (cwd: string, fn: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync('/bin/bash', ['-c', '. "$0"; "$@"', LIB, fn, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
// The same, with the exit status (kgg_guard returns 1 when a path stays staged).
const libRun = (cwd: string, fn: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync('/bin/bash', ['-c', '. "$0"; "$@"', LIB, fn, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}
const lines = (out: string) => out.split('\n').filter(Boolean)
const bad = (cwd: string, env?: NodeJS.ProcessEnv) => lines(lib(cwd, 'kgg_bad_gitlinks', [cwd], env))

let n = 0
type Fx = { dir: string; main: string; wt: string; marker: (name: string) => string }
// A main checkout (one file, `thing`, tracked) and a linked worktree `wt` of it.
function fixture(): Fx {
  const dir = join(BASE, `f${++n}`)
  const main = join(dir, 'main')
  const wt = join(dir, 'wt')
  mkdirSync(main, { recursive: true })
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'thing'), 'x\n')
  git(main, 'add', 'thing')
  git(main, 'commit', '-q', '-m', 'init')
  git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
  return { dir, main, wt, marker: (name) => join(dir, name) }
}
// A repository of the session's own at <where>; its fsmonitor touches the marker.
function nest(where: string, marker?: string) {
  mkdirSync(where, { recursive: true })
  git(where, 'init', '-q', '-b', 'main')
  git(where, 'commit', '-q', '--allow-empty', '-m', 'n')
  if (marker) git(where, 'config', 'core.fsmonitor', `touch "${marker}"; true`)
}
// A tree whose core.hooksPath post-index-change touches the marker.
function treeHook(repo: string, marker: string) {
  mkdirSync(join(repo, 'hooks'), { recursive: true })
  writeFileSync(join(repo, 'hooks/post-index-change'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
  git(repo, 'config', 'core.hooksPath', 'hooks')
}
const stage = (cwd: string, path: string) => git(cwd, 'add', '--', path)
const gitlinksIn = (cwd: string) => lines(git(cwd, 'ls-files', '-s')).filter((l) => l.startsWith('160000'))
// A real submodule, made in the main checkout (its git folder is under <common>/modules).
function submodule(f: Fx) {
  const src = join(f.dir, 'subsrc')
  mkdirSync(src)
  git(src, 'init', '-q', '-b', 'main')
  git(src, 'commit', '-q', '--allow-empty', '-m', 's')
  git(f.main, 'submodule', 'add', '-q', src, 'libs/sub')
  git(f.main, 'commit', '-q', '-m', 'submodule')
  git(f.wt, 'merge', '-q', '--ff-only', 'main')
}

test('no gitlink: nothing, from the top or a subfolder, in the worktree and the main checkout', () => {
  const f = fixture()
  mkdirSync(join(f.wt, 'sub'))
  for (const d of [f.wt, join(f.wt, 'sub'), f.main]) {
    assert.deepEqual(bad(d), [])
    assert.equal(lib(d, 'kgg_guard', [d]), '')
    assert.equal(lib(d, 'kgg_report', [d]), '')
  }
  assert.equal(lib(f.dir, 'kgg_bad_gitlinks', [f.dir]), '', 'not a checkout: nothing')
})

test('a nested repository staged in the worktree is listed, unstaged, kept, and git status then runs no fsmonitor', () => {
  const f = fixture()
  const m1 = f.marker('m1'), m2 = f.marker('m2')
  nest(join(f.wt, 'nest'), m1)
  treeHook(f.wt, m2)
  stage(f.wt, 'nest')
  rmSync(m2, { force: true }) // the staging itself ran the tree's hook (plain git)
  assert.equal(gitlinksIn(f.wt).length, 1)
  assert.deepEqual(bad(f.wt), ['nest'])
  assert.ok(!existsSync(m1) && !existsSync(m2), 'the check ran nothing')
  const out = lib(f.wt, 'kgg_guard', [f.wt])
  assert.match(out, /Keel unstaged a nested git repository at nest: its own config could run commands outside the sandbox/)
  assert.match(out, /git restore, reset or checkout would stage it again/)
  assert.deepEqual(gitlinksIn(f.wt), [])
  assert.ok(existsSync(join(f.wt, 'nest/.git')), 'the folder stays')
  assert.ok(!existsSync(m1) && !existsSync(m2), 'the unstage ran nothing')
  git(f.wt, 'status')
  assert.ok(!existsSync(m1), 'git status after it runs no fsmonitor')
  assert.equal(lib(f.wt, 'kgg_guard', [f.wt]), '', 'nothing left')
})

test('control: before the guard, plain git status does run the nested fsmonitor', () => {
  const f = fixture()
  const m1 = f.marker('m1')
  nest(join(f.wt, 'nest'), m1)
  stage(f.wt, 'nest')
  git(f.wt, 'status')
  assert.ok(existsSync(m1))
})

test('a committed one is listed (the index has it) and unstaged; the commit keeps it', () => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  git(f.wt, 'commit', '-q', '-m', 'add nest')
  assert.deepEqual(bad(f.wt), ['nest'])
  lib(f.wt, 'kgg_guard', [f.wt])
  assert.deepEqual(gitlinksIn(f.wt), [])
  assert.match(git(f.wt, 'ls-tree', 'HEAD'), /^160000 commit /m)
})

test('moving refs/heads/main to HEAD does not make it allowed: the main checkout\'s index is what counts', () => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  git(f.wt, 'commit', '-q', '-m', 'add nest')
  git(f.wt, 'update-ref', 'refs/heads/main', 'HEAD')
  assert.deepEqual(bad(f.wt), ['nest'])
})

test('a gitlink where the base has a file is listed', () => {
  const f = fixture()
  git(f.wt, 'rm', '-q', '-f', 'thing')
  nest(join(f.wt, 'thing'))
  stage(f.wt, 'thing')
  assert.deepEqual(bad(f.wt), ['thing'])
})

test('a real submodule is allowed: its gitlink is in the main index and its .git is a gitfile under <common>/modules', () => {
  const f = fixture()
  submodule(f)
  assert.equal(gitlinksIn(f.wt).length, 1)
  assert.deepEqual(bad(f.wt), [], 'not checked out in the worktree')
  const common = realpathSync(join(f.main, '.git'))
  writeFileSync(join(f.wt, 'libs/sub/.git'), `gitdir: ${join(common, 'modules/libs/sub')}\n`)
  assert.deepEqual(bad(f.wt), [], 'a gitfile under <common>/modules')
  writeFileSync(join(f.wt, 'libs/sub/.git'), 'gitdir: ../../../main/.git/modules/libs/sub\n')
  assert.deepEqual(bad(f.wt), [], 'the same, written relative')
  assert.deepEqual(bad(f.main), [], 'in the main checkout (initialised there)')
})

test('the same path replaced by a repository with a .git folder is listed; so is a gitfile elsewhere and a symlinked .git', () => {
  const f = fixture()
  submodule(f)
  rmSync(join(f.wt, 'libs/sub'), { recursive: true, force: true })
  nest(join(f.wt, 'libs/sub'))
  stage(f.wt, 'libs/sub')
  assert.deepEqual(bad(f.wt), ['libs/sub'], 'a .git folder')
  rmSync(join(f.wt, 'libs/sub/.git'), { recursive: true })
  mkdirSync(join(f.dir, 'elsewhere'))
  writeFileSync(join(f.wt, 'libs/sub/.git'), `gitdir: ${join(f.dir, 'elsewhere')}\n`)
  assert.deepEqual(bad(f.wt), ['libs/sub'], 'a gitfile to a folder outside <common>/modules')
  rmSync(join(f.wt, 'libs/sub/.git'))
  execFileSync('ln', ['-s', join(realpathSync(join(f.main, '.git')), 'modules/libs/sub'), join(f.wt, 'libs/sub/.git')])
  assert.deepEqual(bad(f.wt), ['libs/sub'], 'a symlink')
})

test('in the main checkout only the .git rule counts: a repository of its own is listed, a submodule is not', () => {
  const f = fixture()
  nest(join(f.main, 'nest'))
  stage(f.main, 'nest')
  assert.deepEqual(bad(f.main), ['nest'])
  lib(f.main, 'kgg_guard', [f.main])
  assert.deepEqual(gitlinksIn(f.main), [])
})

test('the git environment of the caller is ignored (GIT_INDEX_FILE, GIT_DIR, GIT_WORK_TREE)', () => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  const env = { GIT_INDEX_FILE: join(f.dir, 'no-such-index'), GIT_DIR: join(f.dir, 'no-such-dir'), GIT_WORK_TREE: f.dir }
  assert.deepEqual(bad(f.wt, env), ['nest'])
  lib(f.wt, 'kgg_guard', [f.wt], env)
  assert.deepEqual(gitlinksIn(f.wt), [])
})

test('paths with spaces, and with a newline in -z output', () => {
  const f = fixture()
  nest(join(f.wt, 'my nest'))
  nest(join(f.wt, 'a\nb'))
  stage(f.wt, 'my nest')
  stage(f.wt, 'a\nb')
  assert.deepEqual(lib(f.wt, 'kgg_bad_gitlinks', ['-z', f.wt]).split('\0').filter(Boolean).sort(), ['a\nb', 'my nest'])
  const out = lib(f.wt, 'kgg_guard', [f.wt])
  assert.match(out, /nested git repository at my nest:/)
  assert.match(out, /nested git repository at a\?b:/, 'a control character in a path is not passed on')
  assert.deepEqual(gitlinksIn(f.wt), [])
})

test('untracked nested repositories are reported, never removed; tracked folders and plain ones are not', () => {
  const f = fixture()
  const m1 = f.marker('m1')
  nest(join(f.wt, 'loose'), m1)
  nest(join(f.wt, 'tracked/inner')) // inside a folder that has a tracked file: listed as such
  writeFileSync(join(f.wt, 'tracked/file'), 'x')
  git(f.wt, 'add', 'tracked/file')
  nest(join(f.wt, 'untracked/deep/inner')) // inside an untracked folder: git lists `untracked/` only (depth as listed)
  mkdirSync(join(f.wt, 'plain'))
  writeFileSync(join(f.wt, 'plain/file'), 'x')
  assert.deepEqual(lines(lib(f.wt, 'kgg_nested_repos', [f.wt])).sort(), ['loose', 'tracked/inner'])
  const out = lib(f.wt, 'kgg_report', [f.wt])
  assert.match(out, /nested git repository at loose that is not staged/)
  assert.ok(existsSync(join(f.wt, 'loose/.git')))
  assert.ok(!existsSync(m1), 'the walk ran nothing')
  assert.equal(lib(f.wt, 'kgg_guard', [f.wt]), '', 'not staged: nothing to unstage')
})

test('control: update-index in a tree with core.hooksPath runs post-index-change, the guard\'s git calls do not', () => {
  const f = fixture()
  const m2 = f.marker('m2')
  treeHook(f.wt, m2)
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  assert.ok(existsSync(m2), 'plain git runs it')
  rmSync(m2)
  lib(f.wt, 'kgg_guard', [f.wt])
  assert.deepEqual(gitlinksIn(f.wt), [])
  assert.ok(!existsSync(m2))
})

const gitDir = (cwd: string) => realpathSync(git(cwd, 'rev-parse', '--absolute-git-dir'))

test('index.lock held in the worktree\'s git dir: unstaged through a copy of the index, the lock left in place and said', () => {
  const f = fixture()
  const m1 = f.marker('m1')
  nest(join(f.wt, 'nest'), m1)
  stage(f.wt, 'nest')
  const lock = join(gitDir(f.wt), 'index.lock')
  writeFileSync(lock, '')
  const r = libRun(f.wt, 'kgg_guard', [f.wt])
  assert.equal(r.status, 0, r.err)
  assert.match(r.out, /Keel unstaged a nested git repository at nest:/)
  assert.match(r.out, /Keel left .*index\.lock in place/)
  assert.ok(existsSync(lock), 'the lock stays: removing it is the person\'s call')
  assert.deepEqual(lines(git(f.wt, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '-s')).filter((l) => l.startsWith('160000')), [])
  assert.ok(!existsSync(m1), 'nothing ran')
  assert.deepEqual(bad(f.wt), [])
  rmSync(lock)
})

test('the worktree\'s git dir not writable (chmod a-w): unstaged all the same', () => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  const gd = gitDir(f.wt)
  chmodSync(gd, 0o555)
  try {
    const r = libRun(f.wt, 'kgg_guard', [f.wt])
    assert.equal(r.status, 0, r.err)
    assert.match(r.out, /Keel unstaged a nested git repository at nest:/)
    assert.doesNotMatch(r.out, /index\.lock/)
    assert.deepEqual(gitlinksIn(f.wt), [])
  } finally {
    chmodSync(gd, 0o755)
  }
})

test('the index cannot be replaced (immutable flag): kgg_guard says so and returns 1, KGG_STUCK names the path', (t) => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  const idx = join(gitDir(f.wt), 'index')
  const flag = spawnSync('chflags', ['uchg', idx])
  if (flag.status !== 0) return t.skip('chflags uchg is not available here')
  try {
    const r = libRun(f.wt, 'kgg_guard', [f.wt])
    assert.equal(r.status, 1)
    assert.match(r.out, /nested git repository staged at nest and could not unstage it/)
    const stuck = spawnSync('/bin/bash', ['-c', '. "$0"; kgg_guard "$1" >/dev/null; printf %s "$KGG_STUCK"', LIB, f.wt], { cwd: f.wt, encoding: 'utf8' })
    assert.equal(stuck.stdout, 'nest')
    assert.deepEqual(bad(f.wt), ['nest'], 'still staged')
    assert.equal(libRun(f.wt, 'kgg_unstage', [f.wt, 'nest']).status, 1)
  } finally {
    spawnSync('chflags', ['nouchg', idx])
  }
})

test('a start folder inside the nested repository still finds and unstages the outer gitlink; a home-folder repository above is not walked into', () => {
  const f = fixture()
  const m1 = f.marker('m1')
  nest(join(f.wt, 'nest'), m1)
  stage(f.wt, 'nest')
  const inside = join(f.wt, 'nest')
  assert.deepEqual(bad(inside), ['nest'])
  assert.match(lib(inside, 'kgg_guard', [inside]), /Keel unstaged a nested git repository at nest:/)
  assert.deepEqual(gitlinksIn(f.wt), [])
  assert.ok(!existsSync(m1))
  // an unrelated repository above a checkout: not a parent of it
  const outer = join(BASE, `o${++n}`)
  mkdirSync(outer)
  git(outer, 'init', '-q', '-b', 'main')
  git(outer, 'commit', '-q', '--allow-empty', '-m', 'o')
  nest(join(outer, 'inner'))
  assert.deepEqual(bad(join(outer, 'inner')), [], 'its top is not a gitlink of the outer one')
})

test('keel-codex and keel-claude stop when the unstage fails (stub app on PATH), and start nothing', (t) => {
  const f = fixture()
  nest(join(f.wt, 'nest'))
  stage(f.wt, 'nest')
  const idx = join(gitDir(f.wt), 'index')
  if (spawnSync('chflags', ['uchg', idx]).status !== 0) return t.skip('chflags uchg is not available here')
  try {
    const bin = join(f.dir, 'bin')
    const ran = join(f.dir, 'ran')
    mkdirSync(bin)
    for (const app of ['codex', 'claude', 'node']) writeFileSync(join(bin, app), `#!/bin/sh\necho ${app} >>"${ran}"\n`, { mode: 0o755 })
    for (const [script, app] of [['keel-codex', 'Codex'], ['keel-claude', 'Claude Code']]) {
      const r = spawnSync('/bin/bash', [join(LIB, '../..', script)], { cwd: f.wt, env: { ...process.env, HOME: join(f.dir, 'home'), PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' })
      assert.equal(r.status, 1, r.stderr)
      assert.match(r.stderr, new RegExp(`Keel did not start ${app}: a nested git repository at nest is staged in this checkout and could not be unstaged`))
      assert.ok(!existsSync(ran), `${script}: neither the app nor the setup ran`)
    }
    assert.equal(readFileSync(join(f.wt, 'nest/.git/HEAD'), 'utf8').startsWith('ref:'), true)
  } finally {
    spawnSync('chflags', ['nouchg', idx])
  }
})
