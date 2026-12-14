// Run: node --import tsx --test lib/project.spec.ts
// lib/project.ts: one form for every remote address; a folder is a project only
// after `add`; worktrees belong to their main checkout; a second clone or another
// Mac's id joins the same project; the registry is never written over when broken.
// Every case uses real git in a throwaway folder.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  BrokenRegistryError,
  findByRemotes,
  flowDataDir,
  lastGoodPath,
  mainRoot,
  newProjectId,
  normalizeRemote,
  planAdd,
  planImportLegacy,
  planReid,
  planRemove,
  planSet,
  planSetPrefix,
  readRegistry,
  readRegistryDetailed,
  remotesOf,
  resolveProject,
  tildePath,
  updateProject,
  withRegistryLock,
  writeRegistry,
} from './project.js'
import { findLog, listLogs, moveProjectLogs, projectLogFile, renameSessionCache } from './time-log-files.js'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A throwaway "home" with helpers to make repositories in it. */
function fixture() {
  // realpath: git reports physical paths (macOS /tmp is a symlink)
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-project-')))
  const file = join(home, '.config', 'keel', 'projects.json')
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
  mkdirSync(join(f.home, '.config', 'keel'), { recursive: true })
  writeFileSync(f.file, '{ not json')
  assert.throws(() => readRegistry(f.file), /not valid JSON/)
  assert.throws(() => planAdd(repo, f.opts), /not valid JSON/)
  assert.throws(() => resolveProject(repo, f.opts), /not valid JSON/)
  writeFileSync(f.file, JSON.stringify({ projects: [] }))
  assert.throws(() => readRegistry(f.file), /not a KarmaSuite project registry/)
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

// ── reid and set (docs/ks-flow-multi-project-spec.md D2) ────────────────────

test('reid: the entry takes the new id, key and id field, in its place in the list', () => {
  const f = fixture()
  const a = f.add(f.repo('a', { origin: 'git@github.com:acme/a.git' })).project
  const b = f.add(f.repo('b', { origin: 'git@github.com:acme/b.git' })).project
  const c = f.add(f.repo('c')).project
  const r = planReid(b.id, 'shared-id', f.opts)
  assert.equal(r.outcome, 'renamed')
  assert.equal(r.project.id, 'shared-id')
  assert.deepEqual(Object.keys(r.registry.projects), [a.id, 'shared-id', c.id])
  assert.equal(r.registry.projects['shared-id'].name, b.name)
  assert.deepEqual(r.registry.projects['shared-id'].roots, b.roots)
  assert.equal(readRegistry(f.file).projects[b.id].id, b.id, 'planReid alone writes nothing')
  writeRegistry(r.registry, f.file)
  assert.equal(resolveProject(join(f.home, 'b'), f.opts)?.project.id, 'shared-id')
})

test('reid: refused for a malformed new id or an old id that is not there', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project
  assert.throws(() => planReid(a.id, 'Bad Id', f.opts), /not a project id/)
  assert.throws(() => planReid(a.id, 'a', f.opts), /not a project id/)
  assert.throws(() => planReid('nope-123', 'other-id', f.opts), /No project nope-123/)
  assert.throws(() => planReid('nope-123', '../x', f.opts), /not a project id/)
})

test('reid: already done (old gone, new there, or the same id) is not an error and changes nothing', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project
  const done = planReid('gone-id1', a.id, f.opts)
  assert.equal(done.outcome, 'already')
  assert.deepEqual(done.registry, readRegistry(f.file))
  assert.equal(planReid(a.id, a.id, f.opts).outcome, 'already')
})

test('reid: onto an id this Mac has with the same remotes merges the roots and keeps the earliest addedAt', () => {
  const f = fixture()
  const one = f.add(f.repo('one', { origin: 'git@github.com:acme/x.git' }), { now: () => new Date('2026-11-20T10:00:00Z'), id: 'same-id' })
  const two = f.add(f.repo('home2/two', { origin: 'https://github.com/acme/x' }), { id: 'second-id' })
  assert.equal(one.project.id, 'same-id')
  assert.equal(two.project.id, 'second-id')
  // add by remote joins the first; make the second a separate entry the way two Macs' ids would be
  const reg = readRegistry(f.file)
  assert.equal(Object.keys(reg.projects).length, 2)
  const r = planReid('second-id', 'same-id', f.opts)
  assert.equal(r.outcome, 'merged')
  assert.deepEqual(Object.keys(r.registry.projects), ['same-id'])
  assert.equal(r.registry.projects['same-id'].roots.length, 2)
  assert.equal(r.registry.projects['same-id'].addedAt, '2026-11-20T10:00:00.000Z')
  // The other way round: the entry being renamed is the older one; its addedAt wins.
  const back = planReid('same-id', 'second-id', f.opts)
  assert.equal(back.outcome, 'merged')
  assert.equal(back.registry.projects['second-id'].addedAt, '2026-11-20T10:00:00.000Z')
  assert.equal(back.registry.projects['second-id'].roots.length, 2)
})

test('reid: onto an id this Mac has with other remotes is refused', () => {
  const f = fixture()
  f.add(f.repo('one', { origin: 'git@github.com:acme/x.git' }), { id: 'same-id' })
  f.add(f.repo('two', { origin: 'git@github.com:acme/y.git' }), { id: 'other-id' })
  assert.throws(() => planReid('other-id', 'same-id', f.opts), /other remotes/)
  assert.equal(Object.keys(readRegistry(f.file).projects).length, 2)
})

test('reid: two projects with no remote at all are not taken to be one', () => {
  const f = fixture()
  f.add(f.repo('one'), { id: 'one-id1' })
  f.add(f.repo('two'), { id: 'two-id2' })
  assert.throws(() => planReid('two-id2', 'one-id1', f.opts), /other remotes/)
})

test('set: board and backup, on and off, only for a project that is there', () => {
  const f = fixture()
  const p = f.add(f.repo('a')).project
  assert.equal(p.board, true)
  const off = planSet(p.id, 'board', 'off', f.opts)
  assert.equal(off.project.board, false)
  assert.equal(off.project.backup, true)
  writeRegistry(off.registry, f.file)
  assert.equal(readRegistry(f.file).projects[p.id].board, false)
  const on = planSet(p.id, 'board', 'on', f.opts)
  assert.equal(on.project.board, true)
  assert.equal(planSet(p.id, 'backup', 'off', f.opts).project.backup, false)
  assert.throws(() => planSet(p.id, 'colour', 'on', f.opts), /not a switch/)
  assert.throws(() => planSet(p.id, 'board', 'maybe', f.opts), /not on or off/)
  assert.throws(() => planSet('nope-123', 'board', 'off', f.opts), /No project nope-123/)
})

// ── time logs: where they are, and how reid moves them (D9) ─────────────────

function logs() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-time-')))
  const put = (rel: string, body = '{"ts":1}\n') => {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  return { dir, put }
}

test('time logs: the project folder first, then the old name; a unit in several projects is ambiguous without a project', () => {
  const { dir, put } = logs()
  put('proj-a/KAR-1.jsonl')
  put('proj-b/KAR-1.jsonl')
  put('proj-b/KAR-2.jsonl')
  put('KAR-3.jsonl')
  put('.sessions/abc', 'x')
  assert.deepEqual(
    listLogs(dir).map((e) => `${e.projectId ?? '-'}/${e.unit}`).sort(),
    ['-/KAR-3', 'proj-a/KAR-1', 'proj-b/KAR-1', 'proj-b/KAR-2'],
  )
  const own = findLog(dir, 'KAR-1', 'proj-a')
  assert.equal(own.kind === 'found' && own.entry.file, projectLogFile(dir, 'proj-a', 'KAR-1'))
  assert.equal(findLog(dir, 'KAR-1', null).kind, 'ambiguous')
  const only = findLog(dir, 'KAR-2', null)
  assert.equal(only.kind === 'found' && only.entry.projectId, 'proj-b')
  // In a project that has no log for it, but another project does: that one.
  const other = findLog(dir, 'KAR-2', 'proj-a')
  assert.equal(other.kind === 'found' && other.entry.projectId, 'proj-b')
  // The old flat file counts as this project's own.
  const old = findLog(dir, 'KAR-3', 'proj-a')
  assert.equal(old.kind === 'found' && old.entry.projectId, null)
  assert.equal(findLog(dir, 'KAR-9', 'proj-a').kind, 'none')
  assert.equal(findLog(join(dir, 'missing'), 'KAR-1', null).kind, 'none')
})

test('moveProjectLogs: the folder is renamed when the new one is not there', () => {
  const { dir, put } = logs()
  put('old-id/KAR-1.jsonl', 'one\n')
  const r = moveProjectLogs(dir, 'old-id', 'new-id')
  assert.equal(r.how, 'renamed')
  assert.equal(existsSync(join(dir, 'old-id')), false)
  assert.equal(readFileSync(join(dir, 'new-id', 'KAR-1.jsonl'), 'utf8'), 'one\n')
  assert.equal(moveProjectLogs(dir, 'old-id', 'new-id').how, 'none', 'run again: nothing to do')
})

test('moveProjectLogs: into an existing folder file by file, never over a file', () => {
  const { dir, put } = logs()
  put('old-id/KAR-1.jsonl', 'old one\n')
  put('old-id/KAR-2.jsonl', 'old two\n')
  put('new-id/KAR-1.jsonl', 'new one\n')
  const r = moveProjectLogs(dir, 'old-id', 'new-id')
  assert.equal(r.how, 'merged')
  assert.deepEqual(r.moved, ['KAR-2.jsonl'])
  assert.deepEqual(r.kept, ['KAR-1.jsonl'])
  assert.equal(readFileSync(join(dir, 'new-id', 'KAR-1.jsonl'), 'utf8'), 'new one\n')
  assert.equal(readFileSync(join(dir, 'new-id', 'KAR-2.jsonl'), 'utf8'), 'old two\n')
  assert.equal(readFileSync(join(dir, 'old-id', 'KAR-1.jsonl'), 'utf8'), 'old one\n', 'the one that could not move stays')
  // Without a clash the old folder goes.
  put('a-id/X-1.jsonl')
  put('b-id/Y-1.jsonl')
  moveProjectLogs(dir, 'a-id', 'b-id')
  assert.deepEqual(readdirSync(join(dir, 'b-id')).sort(), ['X-1.jsonl', 'Y-1.jsonl'])
  assert.equal(existsSync(join(dir, 'a-id')), false)
})

test('renameSessionCache: lines naming the old project id get the new one, others stay', () => {
  const { dir, put } = logs()
  put('.sessions/s1', 'ABC-1\t/wf/ABC-1/state.yaml\told-id\n')
  put('.sessions/s2', 'ABC-2\t/wf/ABC-2/state.yaml\tother-id\n')
  put('.sessions/s3', 'ABC-3\t/wf/ABC-3/state.yaml\n') // from before projects: no id
  put('.sessions/s4', 'ABC-4\t/wf/old-id/state.yaml\told-id') // no final newline
  assert.equal(renameSessionCache(dir, 'old-id', 'new-id'), 2)
  const read = (n: string) => readFileSync(join(dir, '.sessions', n), 'utf8')
  assert.equal(read('s1'), 'ABC-1\t/wf/ABC-1/state.yaml\tnew-id\n')
  assert.equal(read('s2'), 'ABC-2\t/wf/ABC-2/state.yaml\tother-id\n')
  assert.equal(read('s3'), 'ABC-3\t/wf/ABC-3/state.yaml\n')
  assert.equal(read('s4'), 'ABC-4\t/wf/old-id/state.yaml\tnew-id', 'only the id column')
  assert.deepEqual(readdirSync(join(dir, '.sessions')).sort(), ['s1', 's2', 's3', 's4'], 'no temp file left')
  assert.equal(renameSessionCache(dir, 'old-id', 'new-id'), 0, 'again: nothing to do')
  assert.equal(renameSessionCache(join(dir, 'missing'), 'old-id', 'new-id'), 0)
})

test('planAdd: a unit prefix given for a new project is kept on its entry; a second add leaves it alone', () => {
  const f = fixture()
  const a = f.repo('agent-works')
  const added = f.add(a, { unitPrefix: 'AGW' })
  assert.equal(added.outcome, 'added')
  assert.equal(added.project.unitPrefix, 'AGW')
  assert.equal(readRegistry(f.file).projects[added.project.id].unitPrefix, 'AGW')
  const again = f.add(a, { unitPrefix: 'ZZZ' })
  assert.equal(again.outcome, 'already')
  assert.equal(readRegistry(f.file).projects[added.project.id].unitPrefix, 'AGW', 'not replaced: keel-project prefix does that')
  const none = f.add(f.repo('plain'))
  assert.equal('unitPrefix' in readRegistry(f.file).projects[none.project.id], false)
})

test('planSetPrefix: sets it by folder or by id; refuses a bad prefix, another project\'s prefix, an unknown project', () => {
  const f = fixture()
  const a = f.repo('a')
  const b = f.repo('b')
  const idA = f.add(a).project.id
  const idB = f.add(b, { unitPrefix: 'BEE' }).project.id

  const set = planSetPrefix(a, 'AGW', undefined, f.opts)
  assert.equal(set.changed, true)
  assert.equal(set.registry.projects[idA].unitPrefix, 'AGW')
  writeRegistry(set.registry, f.file)
  assert.equal(readRegistry(f.file).projects[idA].unitPrefix, 'AGW')
  assert.equal(planSetPrefix(a, 'AGW', undefined, f.opts).changed, false, 'the same again')
  assert.equal(planSetPrefix(b, 'X1', idA, f.opts).registry.projects[idA].unitPrefix, 'X1', 'by id, from another folder')

  for (const bad of ['', 'ABCDE', '1AB', 'a-b', 'agw']) assert.throws(() => planSetPrefix(a, bad, undefined, f.opts), /not a unit prefix/, bad)
  assert.throws(() => planSetPrefix(a, 'BEE', undefined, f.opts), new RegExp(`already used by project ${idB}`))
  assert.throws(() => planSetPrefix(a, 'ZZ', 'nope-123', f.opts), /No project nope-123/)
  assert.throws(() => planSetPrefix(f.home, 'ZZ', undefined, f.opts), /not a project on this Mac/)
})

// ── the write protocol and the broken-file fallback (docs/project-layers-contract.md, section 1) ──

test('writeRegistry writes only what the caller changed since it read: two stale readers both keep their fields', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project.id
  const b = f.add(f.repo('b')).project.id
  const first = readRegistry(f.file)
  const second = readRegistry(f.file)
  // One reader sets a profile on a, the other a switch on b and a new project; both were read before either wrote.
  first.projects[a].keelProfile = { ticketPrefixes: ['KAR'] }
  first.projects[a].keelProfileUpdatedAt = '2026-12-14T09:00:00Z'
  second.projects[b].board = false
  second.projects.c = { id: 'c', name: 'c', roots: ['~/c'], remotes: [], board: true, backup: true, addedAt: 'x' }
  writeRegistry(first, f.file)
  writeRegistry(second, f.file)
  const now = readRegistry(f.file)
  assert.deepEqual(now.projects[a].keelProfile, { ticketPrefixes: ['KAR'] }, 'the first write survived the second')
  assert.equal(now.projects[a].keelProfileUpdatedAt, '2026-12-14T09:00:00Z')
  assert.equal(now.projects[b].board, false)
  assert.ok(now.projects.c, 'the new project')
  // The registry the second caller holds is what was written, so a third write from it changes nothing else.
  assert.deepEqual(second, now)
  second.projects[b].backup = false
  writeRegistry(second, f.file)
  assert.equal(readRegistry(f.file).projects[a].keelProfile?.ticketPrefixes?.[0], 'KAR')

  // A field a caller removed goes; one it left alone is whatever the file has now.
  const third = readRegistry(f.file)
  const fourth = readRegistry(f.file)
  delete third.projects[a].keelProfile
  fourth.projects[a].unitPrefix = 'AA'
  writeRegistry(third, f.file)
  writeRegistry(fourth, f.file)
  const end = readRegistry(f.file).projects[a]
  assert.equal(end.keelProfile, undefined, 'removed by the first')
  assert.equal(end.unitPrefix, 'AA', 'set by the second')

  // A project one caller removed stays removed, and one another caller added is kept.
  const gone = readRegistry(f.file)
  const adds = readRegistry(f.file)
  delete gone.projects[b]
  adds.projects.d = { id: 'd', name: 'd', roots: ['~/d'], remotes: [], board: true, backup: true, addedAt: 'x' }
  writeRegistry(gone, f.file)
  writeRegistry(adds, f.file)
  assert.deepEqual(Object.keys(readRegistry(f.file).projects).sort(), [a, 'c', 'd'].sort())

  // A registry made from nothing is written whole (there is nothing it read).
  writeRegistry({ v: 1, projects: {} }, f.file)
  assert.deepEqual(readRegistry(f.file).projects, {})
})

test('updateProject: one entry read, changed and written under the lock; nothing else touched; an error writes nothing and lets go of the lock', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project.id
  const b = f.add(f.repo('b')).project.id
  const out = updateProject(a, (e) => {
    e.settings = { board: true }
  }, f.file)
  assert.deepEqual(out.settings, { board: true })
  assert.deepEqual(readRegistry(f.file).projects[a].settings, { board: true })
  assert.equal(readRegistry(f.file).projects[b].settings, undefined)
  assert.equal(updateProject(a, (e) => ({ ...e, name: 'renamed' }), f.file).name, 'renamed', 'a returned entry replaces it')
  assert.throws(() => updateProject('nope-123', () => {}, f.file), /No project nope-123/)
  const before = readFileSync(f.file, 'utf8')
  assert.throws(
    () =>
      updateProject(a, (e) => {
        e.name = 'half'
        throw new Error('refused')
      }, f.file),
    /refused/,
  )
  assert.equal(readFileSync(f.file, 'utf8'), before)
  assert.equal(existsSync(`${f.file}.lock`), false, 'released when the change threw')
  assert.deepEqual(readdirSync(join(f.home, '.config', 'keel')), ['projects.json'], 'no temp file or lock left')
})

test('the lock: a fresh one is waited for and then refused, a stale one is broken, and it is released when the body throws', () => {
  const f = fixture()
  f.add(f.repo('a'))
  const lock = `${f.file}.lock`
  mkdirSync(lock)
  const started = Date.now()
  assert.throws(() => withRegistryLock(f.file, () => 'x', { waitMs: 150 }), /locked by another writer/)
  assert.ok(Date.now() - started >= 140, 'it waited')
  assert.ok(existsSync(lock), 'a lock that is not ours is left alone')
  assert.throws(() => updateProject('x', () => {}, f.file, { waitMs: 50 }), /locked by another writer/, 'updateProject waits on it too')

  // Older than 30 s: whoever held it died; it is broken and the write goes through.
  const old = new Date(Date.now() - 31_000)
  utimesSync(lock, old, old)
  assert.equal(withRegistryLock(f.file, () => 'ran'), 'ran')
  assert.equal(existsSync(lock), false)
  assert.deepEqual(readdirSync(join(f.home, '.config', 'keel')), ['projects.json'], 'the broken lock left nothing behind')

  assert.throws(() => withRegistryLock(f.file, () => { throw new Error('boom') }), /boom/)
  assert.equal(existsSync(lock), false, 'released after a throw')
})

test('the lock carries an owner token and is released only when the token is still ours', () => {
  const f = fixture()
  f.add(f.repo('a'))
  const lock = `${f.file}.lock`
  withRegistryLock(f.file, () => {
    const token = readFileSync(join(lock, 'owner'), 'utf8').trim()
    assert.match(token, new RegExp(`^${process.pid}-[0-9a-f]{16}$`), 'pid and a random part')
  })
  assert.equal(existsSync(lock), false)

  // Our lock was broken as stale and another writer made a fresh one: we must not remove it.
  withRegistryLock(f.file, () => {
    rmSync(lock, { recursive: true })
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), 'other-writer-1234\n')
  })
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8').trim(), 'other-writer-1234', "someone else's lock is left alone")
  rmSync(lock, { recursive: true })

  // Two tokens differ.
  const seen: string[] = []
  for (let i = 0; i < 2; i++) withRegistryLock(f.file, () => seen.push(readFileSync(join(lock, 'owner'), 'utf8').trim()))
  assert.notEqual(seen[0], seen[1])
})

test('the lock: a stale lock with an owner is broken and leaves nothing behind; a fresh one is never broken', () => {
  const f = fixture()
  f.add(f.repo('a'))
  const lock = `${f.file}.lock`
  // A stale lock with an owner: broken, the write goes through, nothing is left over.
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), 'dead-writer-1\n')
  const old = new Date(Date.now() - 31_000)
  utimesSync(lock, old, old)
  assert.equal(withRegistryLock(f.file, () => 'ran'), 'ran')
  assert.deepEqual(readdirSync(join(f.home, '.config', 'keel')), ['projects.json'])

  // A lock that is fresh is never broken, whatever the wait: the writer gives up instead.
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), 'live-writer-1\n')
  assert.throws(() => withRegistryLock(f.file, () => 'x', { waitMs: 100, staleMs: 60_000 }), /locked by another writer/)
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8').trim(), 'live-writer-1')
  rmSync(lock, { recursive: true })
})

test('writeRegistry: a project another writer removed is not brought back as a partial entry; the change is dropped and reported', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project.id
  const b = f.add(f.repo('b')).project.id
  const mine = readRegistry(f.file)
  const remover = readRegistry(f.file)
  mine.projects[a].unitPrefix = 'AA'
  mine.projects[b].board = false
  delete remover.projects[a]
  assert.deepEqual(writeRegistry(remover, f.file), [])
  assert.deepEqual(writeRegistry(mine, f.file), [a], 'the changed entry that is gone is reported')
  const now = readRegistry(f.file)
  assert.equal(now.projects[a], undefined, 'not resurrected')
  assert.equal(now.projects[b].board, false, 'the rest of the change is written')
  assert.deepEqual(Object.keys(mine.projects), [b], 'the caller holds what was written')

  // One that was removed and that this caller did not change stays gone, with nothing reported.
  const c = f.add(f.repo('c')).project.id
  const reader = readRegistry(f.file)
  const gone = readRegistry(f.file)
  delete gone.projects[c]
  reader.projects[b].backup = false
  writeRegistry(gone, f.file)
  assert.deepEqual(writeRegistry(reader, f.file), [])
  assert.equal(readRegistry(f.file).projects[c], undefined)
})

test('a writer refuses a broken file, naming it and the line; the file is left as it is', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project.id
  const reg = readRegistry(f.file)
  writeFileSync(f.file, '{\n  "v": 1,\n  "projects": {\n    oops\n  }\n}\n')
  const before = readFileSync(f.file, 'utf8')
  for (const write of [() => writeRegistry(reg, f.file), () => updateProject(a, () => {}, f.file)]) {
    try {
      write()
      assert.fail('should have refused')
    } catch (e) {
      assert.ok(e instanceof BrokenRegistryError)
      assert.equal(e.file, f.file)
      assert.equal(e.line, 4)
      assert.match(e.message, new RegExp(`${f.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not valid JSON \\(line 4, column \\d+\\)`))
    }
  }
  assert.equal(readFileSync(f.file, 'utf8'), before)
  assert.equal(existsSync(`${f.file}.lock`), false)
})

test('a broken file is read from the daemon\'s last good copy; a writer still refuses; no copy, or a bad one, throws', () => {
  const f = fixture()
  const a = f.add(f.repo('a')).project.id
  const lastGood = join(f.home, 'data', 'projects.last-good.json')
  mkdirSync(join(f.home, 'data'))
  writeFileSync(lastGood, readFileSync(f.file, 'utf8'))
  writeFileSync(f.file, '{ not json')

  const read = readRegistryDetailed(f.file, { lastGood })
  assert.equal(read.source, 'last-good')
  assert.equal(read.lastGood, lastGood)
  assert.match(read.problem ?? '', /not valid JSON/)
  assert.ok(read.registry.projects[a])
  assert.ok(readRegistry(f.file, { lastGood }).projects[a])
  // What was read from the copy is never written back.
  assert.throws(() => writeRegistry(read.registry, f.file), /not valid JSON/)
  assert.equal(readFileSync(f.file, 'utf8'), '{ not json')

  // No copy, a null copy, a copy that is no registry: the file's own problem.
  assert.throws(() => readRegistry(f.file, { lastGood: null }), /not valid JSON/)
  assert.throws(() => readRegistry(f.file, { lastGood: join(f.home, 'data', 'none.json') }), /not valid JSON/)
  writeFileSync(lastGood, '{ also not json')
  assert.throws(() => readRegistry(f.file, { lastGood }), /projects\.json is not valid JSON/)
  // A file that parses is read as it is, copy or not; a missing one is empty.
  writeFileSync(f.file, JSON.stringify({ v: 1, projects: {} }))
  assert.equal(readRegistryDetailed(f.file, { lastGood }).source, 'file')
  assert.equal(readRegistryDetailed(join(f.home, 'nope.json'), { lastGood }).source, 'missing')
})

test('the last good copy lives in keel-board\'s data folder, which is the per-Mac one unless KEEL_BOARD_DATA says', () => {
  assert.equal(flowDataDir({ HOME: '/h' }), '/h/.claude/plugins/data/keel-board/mac')
  assert.equal(lastGoodPath({ HOME: '/h' }), '/h/.claude/plugins/data/keel-board/mac/projects.last-good.json')
  assert.equal(lastGoodPath({ HOME: '/h', KEEL_BOARD_DATA: '/d' }), '/d/projects.last-good.json')
  assert.equal(lastGoodPath({ HOME: '/h', KEEL_TRY: '1' }), '/h/.claude/plugins/data/keel-board/try/projects.last-good.json')
})
