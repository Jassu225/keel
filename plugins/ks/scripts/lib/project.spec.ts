// Run: node --import tsx --test lib/project.spec.ts
// lib/project.ts: one form for every remote address; a folder is a project only
// after `add`; worktrees belong to their main checkout; a second clone or another
// Mac's id joins the same project; the registry is never written over when broken.
// Every case uses real git in a throwaway folder.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  findByRemotes,
  mainRoot,
  newProjectId,
  normalizeRemote,
  planAdd,
  planImportLegacy,
  planRemove,
  readRegistry,
  remotesOf,
  resolveProject,
  tildePath,
  writeRegistry,
} from './project.js'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A throwaway "home" with helpers to make repositories in it. */
function fixture() {
  // realpath: git reports physical paths (macOS /tmp is a symlink)
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-project-')))
  const file = join(home, '.config', 'ks', 'projects.json')
  let n = 0
  return {
    home,
    file,
    opts: { file, home, rand: () => `rand${n++}`, now: () => new Date('2026-11-28T10:00:00Z') },
    /** A repository with one commit; `remotes` as name → url. */
    repo(rel: string, remotes: Record<string, string> = {}) {
      const dir = join(home, rel)
      mkdirSync(dir, { recursive: true })
      git(dir, 'init', '-q', '-b', 'main')
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first')
      for (const [name, url] of Object.entries(remotes)) git(dir, 'remote', 'add', name, url)
      return dir
    },
    worktree(repo: string, rel: string) {
      const dir = join(home, rel)
      git(repo, 'worktree', 'add', '-q', '-b', rel.replace(/\W+/g, '-'), dir)
      return dir
    },
    /** planAdd, then save, as the CLI does after the person's yes. */
    add(dir: string, more: Record<string, unknown> = {}) {
      const r = planAdd(dir, { ...this.opts, ...more })
      writeRegistry(r.registry, file)
      return r
    },
  }
}

test('normalizeRemote: ssh, https and scp forms of one repository are equal', () => {
  const want = 'github.com/karmasuite/ks'
  for (const url of [
    'git@github.com:karmasuite/ks.git',
    'git@github.com:KarmaSuite/KS.git',
    'https://github.com/karmasuite/ks',
    'https://github.com/karmasuite/ks.git/',
    'https://someone:token@github.com/karmasuite/ks.git',
    'ssh://git@github.com:22/karmasuite/ks.git',
    'github.com:karmasuite/ks',
  ]) {
    assert.equal(normalizeRemote(url), want, url)
  }
  assert.equal(normalizeRemote('git@gitlab.example.com:group/sub/project.git'), 'gitlab.example.com/group/sub/project')
})

test('normalizeRemote: a local path is not an address another Mac shares', () => {
  for (const url of ['/Users/me/repo', '../repo', './repo.git', 'file:///Users/me/repo', '', '   ', 'https://github.com/']) {
    assert.equal(normalizeRemote(url), null, JSON.stringify(url))
  }
})

test('newProjectId: readable start, random end, never one that is taken', () => {
  assert.equal(newProjectId('KarmaSuite', new Set(), () => 'abc234'), 'karmasuite-abc234')
  assert.equal(newProjectId('  My Repo!! ', new Set(), () => 'abc234'), 'my-repo-abc234')
  assert.equal(newProjectId('///', new Set(), () => 'abc234'), 'project-abc234')
  const ends = ['one', 'two']
  assert.equal(newProjectId('ks', new Set(['ks-one']), () => ends.shift()!), 'ks-two')
  assert.match(newProjectId('ks', new Set()), /^ks-[a-z2-7]{6}$/)
})

test('tildePath: only the home folder and what is in it', () => {
  assert.equal(tildePath('/Users/a/git/ks', '/Users/a'), '~/git/ks')
  assert.equal(tildePath('/Users/a', '/Users/a'), '~')
  assert.equal(tildePath('/Users/ab/x', '/Users/a'), '/Users/ab/x')
})

test('nothing is a project until it is added', () => {
  const f = fixture()
  const repo = f.repo('git/app', { origin: 'git@github.com:acme/app.git' })
  assert.equal(resolveProject(repo, f.opts), null)
  assert.deepEqual(readRegistry(f.file), { v: 1, projects: {} })
})

test('add: a new project, stored with ~/ and its remotes; planAdd alone writes nothing', () => {
  const f = fixture()
  const repo = f.repo('git/app', { origin: 'git@github.com:acme/app.git', mine: 'https://github.com/me/app' })
  const plan = planAdd(repo, f.opts)
  assert.equal(plan.outcome, 'added')
  assert.deepEqual(readRegistry(f.file).projects, {}, 'not written before the yes')

  const r = f.add(repo)
  assert.deepEqual(r.project, {
    id: 'app-rand1',
    name: 'app',
    roots: ['~/git/app'],
    remotes: ['github.com/acme/app', 'github.com/me/app'],
    board: true,
    backup: true,
    addedAt: '2026-11-28T10:00:00.000Z',
  })
  assert.deepEqual(JSON.parse(readFileSync(f.file, 'utf8')), { v: 1, projects: { 'app-rand1': r.project } })
  assert.equal(resolveProject(repo, f.opts)?.project.id, 'app-rand1')
})

test('add: --name, --no-board and --no-backup', () => {
  const f = fixture()
  const r = f.add(f.repo('git/app'), { name: 'The App', board: false, backup: false })
  assert.equal(r.project.name, 'The App')
  assert.equal(r.project.id, 'the-app-rand0')
  assert.equal(r.project.board, false)
  assert.equal(r.project.backup, false)
})

test('a worktree and a subfolder belong to the main checkout', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  f.add(repo)
  const wt = f.worktree(repo, 'git/app-worktree/abc-12')
  mkdirSync(join(wt, 'src', 'deep'), { recursive: true })

  assert.deepEqual(mainRoot(wt), { root: repo, commonDir: join(repo, '.git') })
  for (const dir of [wt, join(wt, 'src', 'deep'), repo]) {
    const r = resolveProject(dir, f.opts)
    assert.equal(r?.project.id, 'app-rand0', dir)
    assert.equal(r?.root, repo, dir)
  }
})

test('add from a worktree registers the main checkout, not the worktree', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  const wt = f.worktree(repo, 'git/wt/one')
  assert.deepEqual(f.add(wt).project.roots, ['~/git/app'])
})

test('add again: already; switches change only when asked', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  f.add(repo, { backup: false })
  const again = f.add(repo)
  assert.equal(again.outcome, 'already')
  assert.equal(again.project.backup, false, 'kept')
  assert.equal(f.add(repo, { backup: true }).project.backup, true)
  assert.equal(Object.keys(readRegistry(f.file).projects).length, 1)
})

test('add again picks up a remote added since', () => {
  const f = fixture()
  const repo = f.repo('git/app', { origin: 'git@github.com:acme/app.git' })
  f.add(repo)
  git(repo, 'remote', 'add', 'mine', 'git@github.com:me/app.git')
  assert.deepEqual(f.add(repo).project.remotes, ['github.com/acme/app', 'github.com/me/app'])
})

test('a second clone with a shared remote joins the same project', () => {
  const f = fixture()
  const a = f.repo('git/app', { origin: 'git@github.com:acme/app.git' })
  const b = f.repo('work/app-copy', { upstream: 'https://github.com/acme/app', origin: 'git@github.com:me/fork.git' })
  const first = f.add(a)
  const second = f.add(b)
  assert.equal(second.outcome, 'joined')
  assert.equal(second.project.id, first.project.id)
  assert.deepEqual(second.project.roots, ['~/git/app', '~/work/app-copy'])
  assert.deepEqual(second.project.remotes, ['github.com/acme/app', 'github.com/me/fork'])
  assert.equal(resolveProject(b, f.opts)?.project.id, first.project.id)
})

test('no shared remote: a separate project', () => {
  const f = fixture()
  f.add(f.repo('git/one', { origin: 'git@github.com:acme/one.git' }))
  const r = f.add(f.repo('git/two', { origin: 'git@github.com:acme/two.git' }))
  assert.equal(r.outcome, 'added')
  assert.equal(Object.keys(readRegistry(f.file).projects).length, 2)
})

test('--id: take the id another Mac gave the project, with or without a remote', () => {
  const f = fixture()
  const r = f.add(f.repo('git/notes'), { id: 'notes-k3f9x2' })
  assert.equal(r.outcome, 'added')
  assert.equal(r.project.id, 'notes-k3f9x2')
  const joined = f.add(f.repo('git/notes-2'), { id: 'notes-k3f9x2' })
  assert.equal(joined.outcome, 'joined')
  assert.deepEqual(joined.project.roots, ['~/git/notes', '~/git/notes-2'])
})

test('--id: refused when malformed, or when the folder is already another project', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  assert.throws(() => planAdd(repo, { ...f.opts, id: 'Bad Id' }), /not a project id/)
  f.add(repo)
  assert.throws(() => planAdd(repo, { ...f.opts, id: 'other-abc234' }), /already project app-rand0/)
})

test('remotes matching two projects: refused, the person says which', () => {
  const f = fixture()
  f.add(f.repo('git/one', { origin: 'git@github.com:acme/one.git' }))
  f.add(f.repo('git/two', { origin: 'git@github.com:acme/two.git' }))
  const both = f.repo('git/both', { a: 'git@github.com:acme/one.git', b: 'git@github.com:acme/two.git' })
  assert.throws(() => planAdd(both, f.opts), /more than one project \(one-rand0, two-rand1\)/)
  assert.equal(f.add(both, { id: 'two-rand1' }).outcome, 'joined')
})

test('not a repository, a bare repository, the home folder: refused', () => {
  const f = fixture()
  const plain = join(f.home, 'plain')
  mkdirSync(plain)
  assert.throws(() => planAdd(plain, f.opts), /Not inside a git repository/)

  const bare = join(f.home, 'bare.git')
  mkdirSync(bare)
  git(bare, 'init', '-q', '--bare')
  assert.equal(mainRoot(bare), null)
  assert.throws(() => planAdd(bare, f.opts), /Not inside a git repository/)

  git(f.home, 'init', '-q')
  assert.throws(() => planAdd(f.home, f.opts), /cannot be a project/)
})

test('remove: one folder of several, then the project with its last folder', () => {
  const f = fixture()
  const a = f.repo('git/app', { origin: 'git@github.com:acme/app.git' })
  const b = f.repo('work/app', { origin: 'git@github.com:acme/app.git' })
  f.add(a)
  f.add(b)

  const one = planRemove(b, undefined, f.opts)
  assert.equal(one.outcome, 'root')
  writeRegistry(one.registry, f.file)
  assert.equal(resolveProject(b, f.opts), null)
  assert.equal(resolveProject(a, f.opts)?.project.id, 'app-rand0')

  const last = planRemove(a, undefined, f.opts)
  assert.equal(last.outcome, 'project')
  writeRegistry(last.registry, f.file)
  assert.deepEqual(readRegistry(f.file).projects, {})
})

test('remove by id, and what is not there', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  f.add(repo)
  assert.throws(() => planRemove(repo, 'nope-abc234', f.opts), /No project nope-abc234/)
  const r = planRemove(f.home, 'app-rand0', f.opts)
  assert.equal(r.outcome, 'project')
  assert.deepEqual(r.registry.projects, {})
  assert.throws(() => planRemove(f.repo('git/other'), undefined, f.opts), /not a project on this Mac/)
})

test('a broken registry stops everything instead of being written over', () => {
  const f = fixture()
  const repo = f.repo('git/app')
  mkdirSync(join(f.home, '.config', 'ks'), { recursive: true })
  writeFileSync(f.file, '{ not json')
  assert.throws(() => readRegistry(f.file), /not valid JSON/)
  assert.throws(() => planAdd(repo, f.opts), /not valid JSON/)
  assert.throws(() => resolveProject(repo, f.opts), /not valid JSON/)
  writeFileSync(f.file, JSON.stringify({ projects: [] }))
  assert.throws(() => readRegistry(f.file), /not a KS project registry/)
  assert.equal(readFileSync(f.file, 'utf8'), JSON.stringify({ projects: [] }), 'left as it was')
})

test('a folder that moved away no longer resolves; the others still do', () => {
  const f = fixture()
  const a = f.repo('git/app')
  const b = f.repo('git/other')
  f.add(a)
  f.add(b)
  const reg = readRegistry(f.file)
  reg.projects['app-rand0'].roots = ['~/git/gone']
  writeRegistry(reg, f.file)
  assert.equal(resolveProject(a, f.opts), null)
  assert.equal(resolveProject(b, f.opts)?.project.id, 'other-rand1')
})

test('remotesOf and findByRemotes', () => {
  const f = fixture()
  const repo = f.repo('git/app', { origin: 'git@github.com:acme/app.git', local: '/tmp/somewhere' })
  assert.deepEqual(remotesOf(repo), ['github.com/acme/app'])
  f.add(repo)
  const reg = readRegistry(f.file)
  assert.equal(findByRemotes(reg, ['github.com/acme/app']).length, 1)
  assert.equal(findByRemotes(reg, ['github.com/acme/else']).length, 0)
  assert.equal(findByRemotes(reg, []).length, 0)
})

// ── The one-time import of the checkout the single-project setup named ───────

test('planImportLegacy: adds the folder with board and backup on, and marks the list', () => {
  const f = fixture()
  const kar = f.repo('kar', { origin: 'git@github.com:Acme/Kar.git' })
  const r = planImportLegacy(kar, f.opts)
  assert.equal(r.outcome, 'imported')
  assert.equal(r.project?.name, 'kar')
  assert.deepEqual(r.project?.roots, ['~/kar'])
  assert.deepEqual(r.project?.remotes, ['github.com/acme/kar'])
  assert.equal(r.project?.board, true)
  assert.equal(r.project?.backup, true)
  assert.equal(r.registry.legacyImported, '2026-11-28T10:00:00.000Z')
})

test('planImportLegacy: runs once, so a removed project stays removed', () => {
  const f = fixture()
  const kar = f.repo('kar')
  writeRegistry(planImportLegacy(kar, f.opts).registry, f.file)
  writeRegistry(planRemove(kar, undefined, f.opts).registry, f.file)
  const again = planImportLegacy(kar, f.opts)
  assert.equal(again.outcome, 'done')
  assert.deepEqual(again.registry.projects, {})
  // The mark survives every other change to the list.
  f.add(f.repo('mine'))
  assert.equal(readRegistry(f.file).legacyImported, '2026-11-28T10:00:00.000Z')
})

test('planImportLegacy: a folder already on the list is only marked; its switches are kept', () => {
  const f = fixture()
  const kar = f.repo('kar')
  f.add(kar, { board: false })
  const r = planImportLegacy(kar, f.opts)
  assert.equal(r.outcome, 'listed')
  assert.equal(r.project?.board, false)
  assert.ok(r.registry.legacyImported)
  assert.equal(Object.keys(r.registry.projects).length, 1)
})

test('planImportLegacy: a folder that is no repository throws and marks nothing', () => {
  const f = fixture()
  mkdirSync(join(f.home, 'plain'))
  assert.throws(() => planImportLegacy(join(f.home, 'plain'), f.opts), /Not inside a git repository/)
  assert.equal(readRegistry(f.file).legacyImported, undefined)
})

test('mainRoot: a repository whose git dir is kept elsewhere is its own folder, not the git dir', () => {
  const f = fixture()
  const sep = join(f.home, 'sep')
  mkdirSync(sep)
  git(f.home, 'init', '-q', '-b', 'main', `--separate-git-dir=${join(f.home, 'sep-git')}`, sep)
  assert.equal(mainRoot(sep)?.root, sep)
  const bare = join(f.home, 'bare.git')
  git(f.home, 'init', '-q', '--bare', bare)
  assert.equal(mainRoot(bare), null)
})
