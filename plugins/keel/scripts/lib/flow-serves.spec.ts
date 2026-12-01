// Run: node --import tsx --test lib/flow-serves.spec.ts
// flowServes (lib/worktree.ts): the keel -> keel-board calls (card-owner, restore) are made only for a
// project the folder is in, that has its switch on, and that keel-board's daemon follows
// (its id is in <data dir>/tracked.json). findStoreProject (lib/flow-projects.ts):
// `keel-project add` asks keel-board's store for a project with the same remote.
// Real git in throwaway folders; nothing of this Mac's Keel setup is read.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { findStoreProject, type Runner } from './flow-projects.js'
import { planAdd, writeRegistry } from './project.js'
import { flowDataDir, flowServes, flowTrackedIds } from './worktree.js'

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-serves-')))
  const file = join(base, 'cfg', 'projects.json')
  const data = join(base, 'flow-data')
  const repo = (rel: string) => {
    const dir = join(base, rel)
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
    return dir
  }
  const add = (dir: string, more: Record<string, unknown> = {}) => {
    const r = planAdd(dir, { file, home: base, ...more })
    writeRegistry(r.registry, file)
    return r.project
  }
  const track = (...ids: string[]) => {
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'tracked.json'), JSON.stringify(Object.fromEntries(ids.map((id, i) => [`/c${i}/.git`, { id, name: id, root: `/c${i}`, backup: true }]))))
  }
  const serves = (cwd: string, what: 'board' | 'backup') => flowServes(cwd, what, { dataDir: data, resolve: { file, home: base } })
  return { base, file, data, repo, add, track, serves }
}

test('flowServes: a listed project, its switch on, and keel-board following it', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const wt = join(f.base, 'kar-wt')
  git(kar, 'worktree', 'add', '-q', '-b', 'wt', wt)
  const other = f.repo('other')
  const unlisted = f.repo('unlisted')
  const karId = f.add(kar).id
  const otherId = f.add(other).id

  // keel-board not set up here (no tracked.json): nothing is handed over.
  assert.equal(f.serves(kar, 'board'), false)
  f.track(karId)
  assert.equal(f.serves(kar, 'board'), true)
  assert.equal(f.serves(kar, 'backup'), true)
  assert.equal(f.serves(wt, 'board'), true, 'a worktree is its checkout\'s project')
  // No comparison with KEEL_PROJECT_ROOT_PATH any more: another listed project is served once keel-board follows it.
  assert.equal(f.serves(other, 'board'), false)
  f.track(karId, otherId)
  assert.equal(f.serves(other, 'board'), true)
  // A folder in no listed project is never served, followed ids or not.
  assert.equal(f.serves(unlisted, 'board'), false)
  assert.equal(f.serves(f.base, 'board'), false)
})

test('flowServes: the project\'s own switch decides board and backup separately', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const id = f.add(kar).id
  f.track(id)
  f.add(kar, { backup: false })
  assert.equal(f.serves(kar, 'board'), true)
  assert.equal(f.serves(kar, 'backup'), false)
  f.add(kar, { backup: true, board: false })
  assert.equal(f.serves(kar, 'board'), false)
  assert.equal(f.serves(kar, 'backup'), true)
})

test('flowServes: a broken registry or tracked.json serves nothing instead of throwing', () => {
  const f = fixture()
  const kar = f.repo('kar')
  const id = f.add(kar).id
  f.track(id)
  writeFileSync(join(f.data, 'tracked.json'), 'not json')
  assert.equal(f.serves(kar, 'board'), false)
  assert.equal(flowTrackedIds(f.data).size, 0)
  f.track(id)
  writeFileSync(f.file, '{')
  assert.equal(f.serves(kar, 'board'), false)
})

test('flowDataDir: KEEL_BOARD_DATA, else the per-Mac folder under the home folder', () => {
  assert.equal(flowDataDir({ KEEL_BOARD_DATA: '/x/data' }), '/x/data')
  assert.equal(flowDataDir({ HOME: '/h' }), '/h/.claude/plugins/data/keel-board/mac')
})

// ── asking the store ────────────────────────────────────────────────────────

/** A runner that plays keel-root and keel-board. */
function runner(flow: { status: number; stdout?: string; stderr?: string } | null, root: string | null = '/plugins/keel-board'): { run: Runner; calls: string[][] } {
  const calls: string[][] = []
  const run: Runner = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd.endsWith('keel-root')) return root === null ? { status: 1, stdout: '', stderr: 'not found' } : { status: 0, stdout: `${root}\n`, stderr: '' }
    return flow === null ? null : { status: flow.status, stdout: flow.stdout ?? '', stderr: flow.stderr ?? '' }
  }
  return { run, calls }
}

test('findStoreProject: the store\'s row (id and name), {} for none, unavailable when it cannot answer', () => {
  const remotes = ['github.com/acme/kar', 'gitlab.com/acme/kar']
  const row = runner({ status: 0, stdout: JSON.stringify({ uid: 'karmasuite-k3f9x2', name: 'KarmaSuite', remotes }) })
  assert.deepEqual(findStoreProject(remotes, row.run, '/s/keel-root'), { kind: 'row', id: 'karmasuite-k3f9x2', name: 'KarmaSuite' })
  assert.deepEqual(row.calls[1], ['/plugins/keel-board/bin/keel-board', 'projects', 'find', '--json', '--remote', 'github.com/acme/kar', '--remote', 'gitlab.com/acme/kar'])
  assert.deepEqual(findStoreProject(remotes, runner({ status: 0, stdout: '{}' }).run, '/s/keel-root'), { kind: 'none' })
  const down = findStoreProject(remotes, runner({ status: 2, stderr: "can't read the store (offline)" }).run, '/s/keel-root')
  assert.equal(down.kind, 'unavailable')
  assert.match(down.kind === 'unavailable' ? down.reason : '', /offline/)
  assert.equal(findStoreProject(remotes, runner({ status: 0, stdout: 'oops' }).run, '/s/keel-root').kind, 'unavailable')
  // A row whose id is not a valid id is not joined.
  assert.equal(findStoreProject(remotes, runner({ status: 0, stdout: JSON.stringify({ uid: 'Bad Id', name: 'x' }) }).run, '/s/keel-root').kind, 'unavailable')
})

test('findStoreProject: keel-board not set up, or no remote to ask by, asks nothing', () => {
  const none = runner({ status: 0, stdout: '{}' }, null)
  assert.deepEqual(findStoreProject(['github.com/a/b'], none.run, '/s/keel-root'), { kind: 'no-flow' })
  assert.equal(none.calls.length, 1, 'keel-root only')
  const noRemote = runner({ status: 0, stdout: '{}' })
  assert.deepEqual(findStoreProject([], noRemote.run, '/s/keel-root'), { kind: 'no-flow' })
  assert.equal(noRemote.calls.length, 0)
  assert.deepEqual(findStoreProject(['github.com/a/b'], runner(null).run, '/s/keel-root'), { kind: 'no-flow' })
})
